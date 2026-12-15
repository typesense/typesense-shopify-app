import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import type { Page } from "./page";

const STOREFRONT_API_VERSION = "2026-07";

export interface Prices {
  readonly price: number;
  // the lowest and highest of the product's variants
  readonly min: number;
  readonly max: number;
  // the prices shopify strikes through, none where the merchant set none
  readonly compareAt?: number;
  readonly compareAtMin?: number;
  readonly compareAtMax?: number;
}

export class PricesFailed extends Error {
  override readonly name = "PricesFailed";
}

export type PricesOutcome =
  | { readonly ok: true; readonly learnt: boolean }
  | { readonly ok: false; readonly error: PricesFailed };

export interface PriceSource {
  // whether the shopper pays in a currency other than the store's, which the index's prices are not in
  readonly local: boolean;
  // undefined until shopify answers, null where it has no price
  readonly of: (product: StorefrontProduct) => Prices | null | undefined;
  // asks shopify for the prices not known yet, and waits for those already asked for
  readonly load: (products: ReadonlyArray<StorefrontProduct>, signal?: AbortSignal) => Promise<PricesOutcome>;
}

// fixed prices, adjustments and rounding included, checked against the product page on the dev store on 2026-11-17
const QUERY = `query typesensePrices($ids: [ID!]!, $country: CountryCode!) @inContext(country: $country) {
  nodes(ids: $ids) {
    ... on ProductVariant {
      price { amount }
      compareAtPrice { amount }
      product {
        priceRange { minVariantPrice { amount } maxVariantPrice { amount } }
        compareAtPriceRange { minVariantPrice { amount } maxVariantPrice { amount } }
      }
    }
  }
}`;

// the answer as it may arrive, each field checked before use
interface Money {
  readonly amount?: unknown;
}

interface PriceRange {
  readonly minVariantPrice?: Money;
  readonly maxVariantPrice?: Money;
}

interface PriceNode {
  readonly price?: Money;
  readonly compareAtPrice?: Money | null;
  readonly product?: { readonly priceRange?: PriceRange; readonly compareAtPriceRange?: PriceRange };
}

interface PricesBody {
  readonly data?: { readonly nodes?: unknown };
}

const amountOf = (money: Money | null | undefined): number =>
  typeof money?.amount === "string" ? Number(money.amount) : Number.NaN;

// shopify's docs leave out what the compare-at range holds when no variant has a compare-at price, and 0 strikes
// nothing
const orNone = (amount: number): number | undefined => (amount > 0 ? amount : undefined);

// null for a variant the online store does not sell, undefined for an answer that is not a variant's prices
const pricesOf = (node: PriceNode | null | undefined): Prices | null | undefined => {
  if (node === null) {
    return null;
  }
  const amounts = {
    price: amountOf(node?.price),
    min: amountOf(node?.product?.priceRange?.minVariantPrice),
    max: amountOf(node?.product?.priceRange?.maxVariantPrice),
    // shopify answers null for a variant without one
    compareAt: node?.compareAtPrice === null ? 0 : amountOf(node?.compareAtPrice),
    compareAtMin: amountOf(node?.product?.compareAtPriceRange?.minVariantPrice),
    compareAtMax: amountOf(node?.product?.compareAtPriceRange?.maxVariantPrice),
  };
  if (!Object.values(amounts).every(Number.isFinite)) {
    return undefined;
  }
  const { compareAt, compareAtMin, compareAtMax, ...prices } = amounts;
  return {
    ...prices,
    compareAt: orNone(compareAt),
    compareAtMin: orNone(compareAtMin),
    compareAtMax: orNone(compareAtMax),
  };
};

const failed = (message: string, cause?: unknown): PricesOutcome => ({
  ok: false,
  error: new PricesFailed(message, { cause }),
});

export const priceSource = ({
  country,
  currency,
  base_currency,
}: Pick<Page, "country" | "currency" | "base_currency">): PriceSource => {
  if (currency === base_currency) {
    return {
      local: false,
      of: (product) => ({
        price: product.price,
        min: product.variants_min_price,
        max: product.variants_max_price,
        compareAt: product.compare_at_price,
        compareAtMin: product.variants_compare_at_price_min,
        compareAtMax: product.variants_compare_at_price_max,
      }),
      load: () => Promise.resolve({ ok: true, learnt: false }),
    };
  }
  const known = new Map<string, Prices | null>();
  const asking = new Map<string, Promise<PricesOutcome>>();

  const ask = async (ids: ReadonlyArray<string>, signal: AbortSignal | undefined): Promise<PricesOutcome> => {
    let response: Response;
    try {
      // the store's own domain lets a password store's visitor through with the password they gave
      response = await fetch(`/api/${STOREFRONT_API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: QUERY,
          variables: { ids: ids.map((id) => `gid://shopify/ProductVariant/${id}`), country },
        }),
        signal,
      });
    } catch (cause) {
      return failed("the storefront api did not answer", cause);
    }
    let body: PricesBody | null;
    try {
      body = await response.json();
    } catch (cause) {
      return failed(`the storefront api answered ${response.status} with an unreadable body`, cause);
    }
    const nodes = body?.data?.nodes;
    if (!response.ok || !Array.isArray(nodes)) {
      return failed(`the storefront api answered ${response.status} with no prices`, body);
    }
    const read = ids.map((_, index) => pricesOf(nodes[index]));
    if (read.includes(undefined)) {
      return failed("the storefront api answered prices it should not have", body);
    }
    ids.forEach((id, index) => known.set(id, read[index] ?? null));
    return { ok: true, learnt: true };
  };

  return {
    local: true,
    of: (product) => known.get(product.id),
    load: async (products, signal) => {
      const wanted = [...new Set(products.map((product) => product.id))].filter((id) => !known.has(id));
      const others = new Set(wanted.flatMap((id) => asking.get(id) ?? []));
      const fresh = wanted.filter((id) => !asking.has(id));
      const own =
        fresh.length === 0
          ? null
          : ask(fresh, signal).finally(() => {
              for (const id of fresh) {
                asking.delete(id);
              }
            });
      if (own !== null) {
        for (const id of fresh) {
          asking.set(id, own);
        }
      }
      // a request another caller started tells that caller of its failure
      await Promise.all(others);
      const outcome = own === null ? null : await own;
      return outcome?.ok === false ? outcome : { ok: true, learnt: wanted.some((id) => known.has(id)) };
    },
  };
};
