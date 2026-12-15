import {
  optionKey,
  type StorefrontFilterFields,
  type StorefrontProduct,
  type StorefrontSortFields,
} from "@typesense-shopify/storefront-config";
import { isIndexingModeAvailable, UNAVAILABLE_INDEXING_MODE } from "../../domain/indexSettings";
import { priceBucketFor } from "../../domain/priceRange";
import type { ProductInput, ShopifyProductInput, VariantInput, WeightUnit } from "../../shopify/normalize";
import { stripHtml } from "./html";
import { type MetafieldContext, type MetafieldDocumentFields, metafieldDocumentFields } from "./metafields";
import { namedTagFields, parseTags, type NamedTagFieldsOrNone } from "./namedTags";
import type { ProductSettings } from "./settings";

export interface ShopContext {
  readonly shopCurrency: string;
  readonly primaryLocale: string;
  readonly now: number;
}

export interface BuildContext extends ShopContext, MetafieldContext {}

export const HIDDEN_MARKER = "[hidden]";

const DEFAULT_VARIANT_TITLE = "Default Title";

interface ProductDocumentFields
  extends StorefrontProduct,
    StorefrontFilterFields,
    StorefrontSortFields,
    MetafieldDocumentFields {
  readonly id: string;
  readonly product_id: string;
  readonly title: string;
  readonly variant_title: string | null;
  readonly handle: string;
  readonly product_type: string;
  readonly vendor: string;
  readonly tags: ReadonlyArray<string>;
  readonly sku?: string;
  readonly barcode?: string;
  readonly body_html_safe: string;
  readonly price: number;
  readonly compare_at_price?: number;
  readonly price_ratio?: number;
  readonly price_range: string;
  readonly variants_count: number;
  readonly variants_min_price: number;
  readonly variants_max_price: number;
  readonly variants_compare_at_price_min?: number;
  readonly variants_compare_at_price_max?: number;
  readonly option1?: string;
  readonly option2?: string;
  readonly option3?: string;
  readonly options: Readonly<Record<string, string>>;
  readonly option_names: ReadonlyArray<string>;
  readonly requires_shipping: boolean;
  readonly taxable: boolean;
  readonly grams?: number;
  readonly weight?: string;
  readonly image?: string;
  readonly product_image?: string;
  readonly inventory_quantity: number;
  readonly inventory_policy: "deny" | "continue";
  readonly inventory_available: boolean;
  readonly variants_inventory_count: number;
  readonly position: number;
  readonly template_suffix?: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly product_updated_at: number;
  readonly published_at?: number;
  readonly collections?: ReadonlyArray<string>;
  readonly category?: ProductCategory;
  readonly popularity: number;
}

export type ProductDocument = ProductDocumentFields & NamedTagFieldsOrNone;

export const epochSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

export const hasIgnoredTag = (tags: ReadonlyArray<string>, ignore: ReadonlyArray<string>): boolean => {
  const wanted = new Set(ignore.map((t) => t.trim().toLowerCase()));
  return tags.some((t) => wanted.has(t.trim().toLowerCase()));
};

// shopify's search leaves the item out when seo.hidden is 1, whatever the metafield's type
export const isSeoHidden = (value: string | null): boolean => value !== null && Number(value) === 1;

// every rule that keeps the product out of the index, empty when it is indexed
export const visibilityProblems = (
  input: ShopifyProductInput,
  settings: ProductSettings,
  now: number,
): ReadonlyArray<string> => [
  ...(input.status === "ACTIVE" ? [] : [`status is ${input.status.toLowerCase()}`]),
  ...(input.onlineStorePublished ? [] : ["not published to the Online Store"]),
  ...(input.isGiftCard ? ["gift cards are never indexed"] : []),
  ...(input.publishedAt === null || Date.parse(input.publishedAt) <= now ? [] : [`publishes at ${input.publishedAt}`]),
  ...(hasIgnoredTag(input.tags, settings.ignoreTags) ? ["has an ignore tag"] : []),
  ...(input.title.includes(HIDDEN_MARKER) ? [`title contains ${HIDDEN_MARKER}`] : []),
  ...(input.variants.every((v) => v.title.includes(HIDDEN_MARKER)) ? [`every variant title contains ${HIDDEN_MARKER}`] : []),
];

export const isProductVisible = (input: ShopifyProductInput, settings: ProductSettings, now: number): boolean =>
  visibilityProblems(input, settings, now).length === 0;

const gramsPer: Record<WeightUnit, number> = {
  GRAMS: 1,
  KILOGRAMS: 1000,
  OUNCES: 28.349523125,
  POUNDS: 453.59237,
};

const unitLabel: Record<WeightUnit, string> = {
  GRAMS: "g",
  KILOGRAMS: "kg",
  OUNCES: "oz",
  POUNDS: "lb",
};

const isDefaultVariant = (input: ProductInput, variant: VariantInput): boolean =>
  input.variants.length === 1 &&
  (variant.title === DEFAULT_VARIANT_TITLE ||
    variant.selectedOptions.every((o) => o.value === DEFAULT_VARIANT_TITLE));

// each level holds the path from the root down to it
type ProductCategory = Readonly<Record<`lvl${number}`, string>> & {
  readonly id: string;
  readonly name: string;
};

const categoryFields = (category: ProductInput["category"]): ProductCategory | undefined => {
  if (category === null) {
    return undefined;
  }
  const parts = [...category.ancestors, category.fullName.split(" > ").pop() ?? category.fullName]
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const levels: Record<`lvl${number}`, string> = {};
  parts.forEach((_, i) => {
    levels[`lvl${i}`] = parts.slice(0, i + 1).join(" > ");
  });
  return { ...levels, id: category.id, name: category.name };
};

const canSell = (variant: VariantInput): boolean =>
  variant.inventoryQuantity > 0 || variant.inventoryPolicy === "CONTINUE" || !variant.inventoryItem.tracked;

const min = (values: ReadonlyArray<number>): number | undefined =>
  values.length === 0 ? undefined : Math.min(...values);
const max = (values: ReadonlyArray<number>): number | undefined =>
  values.length === 0 ? undefined : Math.max(...values);

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export const buildProductDocuments = (
  input: ProductInput,
  settings: ProductSettings,
  ctx: BuildContext,
): ReadonlyArray<ProductDocument> => {
  // unreachable, the settings store never hands out a mode that is not available
  if (!isIndexingModeAvailable(settings.indexingMode)) {
    throw new Error(UNAVAILABLE_INDEXING_MODE);
  }
  if (!isProductVisible(input, settings, ctx.now)) {
    return [];
  }
  const variants = input.variants.filter((v) => !v.title.includes(HIDDEN_MARKER));

  const tags = settings.namedTags ? parseTags(input.tags) : { plain: input.tags, named: [] };
  const prices = variants.map((v) => v.price);
  const compareAtPrices = variants.flatMap((v) => (v.compareAtPrice === null ? [] : [v.compareAtPrice]));
  const minPrice = min(prices) ?? 0;
  const inventoryCount = variants.reduce((sum, v) => sum + v.inventoryQuantity, 0);
  const productImage = input.featuredImage?.url ?? input.images[0]?.url;
  const optionNames = [...input.options]
    .sort((a, b) => a.position - b.position)
    .map((o) => o.name)
    .filter((name) => !(name === "Title" && input.variants.length === 1));
  const category = categoryFields(input.category);
  const metafieldsOf = metafieldDocumentFields(ctx)(input);
  const collectionFields = settings.collections
    ? {
        collections: input.collections.map((c) => c.handle),
        collection_ids: input.collections.map((c) => c.id),
        collection_positions: Object.fromEntries(
          input.collections.flatMap((c) => (c.position === null ? [] : [[c.id, c.position] as const])),
        ),
      }
    : {};
  const shared = {
    product_id: input.id,
    title: input.title,
    handle: input.handle,
    product_type: input.productType,
    vendor: input.vendor,
    tags: [...tags.plain],
    body_html_safe: stripHtml(input.descriptionHtml),
    price_range: priceBucketFor(minPrice).key,
    variants_count: variants.length,
    variants_min_price: minPrice,
    variants_max_price: max(prices) ?? 0,
    ...(compareAtPrices.length > 0
      ? {
          variants_compare_at_price_min: min(compareAtPrices),
          variants_compare_at_price_max: max(compareAtPrices),
        }
      : {}),
    option_names: optionNames,
    variants_inventory_count: inventoryCount,
    // a hidden variant shopify still sells does not count, as results show only indexed variants
    product_available: variants.some(canSell),
    ...(input.templateSuffix !== null ? { template_suffix: input.templateSuffix } : {}),
    product_created_at: epochSeconds(input.createdAt),
    product_updated_at: epochSeconds(input.updatedAt),
    ...(input.publishedAt !== null ? { published_at: epochSeconds(input.publishedAt) } : {}),
    ...(productImage !== undefined ? { product_image: productImage } : {}),
    ...(category !== undefined ? { category } : {}),
    ...collectionFields,
    ...(input.bestSellingRank !== null ? { best_selling_rank: input.bestSellingRank } : {}),
    seo_hidden: isSeoHidden(input.seoHidden),
    // the default sort field is required, order counts replace the 0 once they are tracked
    recently_ordered_count: 0,
    popularity: 0,
  };

  return variants.map((variant): ProductDocument => {
    const isDefault = isDefaultVariant(input, variant);
    const selected = isDefault ? [] : variant.selectedOptions;
    const options = Object.fromEntries(selected.map((o) => [optionKey(o.name), o.value]));
    const positional = Object.fromEntries(selected.slice(0, 3).map((o, i) => [`option${i + 1}`, o.value]));
    const named: NamedTagFieldsOrNone = settings.namedTags ? namedTagFields(tags.named, variant.selectedOptions) : {};
    const weight = variant.inventoryItem.measurement?.weight ?? null;
    const compareAt = variant.compareAtPrice;
    const image = variant.image?.url ?? productImage;
    return {
      id: variant.id,
      ...shared,
      variant_title: isDefault ? null : variant.title,
      ...named,
      ...(variant.sku !== null ? { sku: variant.sku } : {}),
      ...(variant.barcode !== null ? { barcode: variant.barcode } : {}),
      price: variant.price,
      ...(compareAt !== null ? { compare_at_price: compareAt } : {}),
      ...(compareAt !== null && compareAt > 0 && variant.price > 0
        ? { price_ratio: round(compareAt / variant.price, 4) }
        : {}),
      ...positional,
      options,
      requires_shipping: variant.inventoryItem.requiresShipping,
      taxable: variant.taxable,
      ...(weight !== null
        ? {
            grams: Math.round(weight.value * gramsPer[weight.unit]),
            weight: `${weight.value} ${unitLabel[weight.unit]}`,
          }
        : {}),
      ...(image !== undefined ? { image } : {}),
      inventory_quantity: variant.inventoryQuantity,
      inventory_policy: variant.inventoryPolicy === "CONTINUE" ? "continue" : "deny",
      inventory_available: canSell(variant),
      position: variant.position,
      ...metafieldsOf(variant),
      created_at: epochSeconds(variant.createdAt),
      updated_at: epochSeconds(variant.updatedAt),
    };
  });
};
