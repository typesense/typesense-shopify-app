import {
  relevanceSort,
  searchableFilter,
  type SoldOut,
  type StorefrontCollection,
  type StorefrontConfig,
  type StorefrontNode,
  type StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import type { SearchResponse } from "typesense/lib/Typesense/Documents";

export class SearchFailed extends Error {
  override readonly name = "SearchFailed";
}

export interface Hit<T> {
  readonly document: T;
  // the title with <mark> around the matched tokens
  readonly title: string;
}

export interface Results {
  readonly products: ReadonlyArray<Hit<StorefrontProduct>>;
  readonly collections: ReadonlyArray<Hit<StorefrontCollection>>;
}

// better-result would take a third of the bundle's budget
export type SearchOutcome =
  | { readonly ok: true; readonly results: Results }
  | { readonly ok: false; readonly error: SearchFailed };

export const PRODUCT_FIELDS: Record<keyof StorefrontProduct, true> = {
  id: true,
  handle: true,
  title: true,
  vendor: true,
  price: true,
  variants_min_price: true,
  variants_max_price: true,
  image: true,
  product_image: true,
};

const COLLECTION_FIELDS: Record<keyof StorefrontCollection, true> = { id: true, handle: true, title: true };

// the collection fields algolia's shopify app searches. without weights typesense ranks them in this order
const COLLECTIONS_QUERY_BY = "title,handle,body_html_safe";

const highlighted = { highlight_fields: "title", highlight_full_fields: "title" };

const sortedBy = (sort: string | null) => (sort === null ? {} : { sort_by: sort });

export const searchesFor = (config: StorefrontConfig, q: string, soldOut: SoldOut) => ({
  searches: [
    {
      collection: config.collections.products,
      q,
      preset: config.presets.autocomplete,
      query_by: config.query.query_by.join(","),
      query_by_weights: config.query.query_by_weights.join(","),
      per_page: config.autocomplete.hits_per_page.products,
      filter_by: searchableFilter(soldOut),
      ...sortedBy(relevanceSort(soldOut)),
      include_fields: Object.keys(PRODUCT_FIELDS).join(","),
      ...highlighted,
      ...(config.show_products ? { group_by: "product_id", group_limit: 1 } : {}),
    },
    ...(config.index.collections
      ? [
          {
            collection: config.collections.collections,
            q,
            query_by: COLLECTIONS_QUERY_BY,
            per_page: config.autocomplete.hits_per_page.collections,
            include_fields: Object.keys(COLLECTION_FIELDS).join(","),
            ...highlighted,
          },
        ]
      : []),
  ],
});

type SearchResult<T extends StorefrontProduct | StorefrontCollection> =
  | SearchResponse<T>
  | { readonly code: number; readonly error: string };

interface MultiSearchBody {
  readonly results: readonly [SearchResult<StorefrontProduct>, SearchResult<StorefrontCollection>?];
}

const hitsOf = <T extends StorefrontProduct | StorefrontCollection>(result: SearchResponse<T>): ReadonlyArray<Hit<T>> =>
  (result.grouped_hits?.flatMap((group) => group.hits) ?? result.hits ?? []).map((hit) => ({
    document: hit.document,
    title: hit.highlight.title?.value ?? hit.highlight.title?.snippet ?? hit.document.title,
  }));

const failed = (message: string, cause?: unknown): SearchOutcome => ({
  ok: false,
  error: new SearchFailed(message, { cause }),
});

const outcomeOf = ({ results: [products, collections] }: MultiSearchBody): SearchOutcome => {
  if ("error" in products) {
    return failed(`typesense answered ${products.code} ${products.error}`);
  }
  if (collections !== undefined && "error" in collections) {
    return failed(`typesense answered ${collections.code} ${collections.error}`);
  }
  return {
    ok: true,
    results: { products: hitsOf(products), collections: collections === undefined ? [] : hitsOf(collections) },
  };
};

const urlOf = (node: StorefrontNode): string => `${node.protocol}://${node.host}:${node.port}${node.path ?? ""}`;

// as typesense's search client does, the key goes in the query string and the body as text/plain, which spares the
// browser a cors preflight. the nearest node is tried first, and a node that does not answer or answers 5xx hands the
// request to the next one
export const search = async (
  config: StorefrontConfig,
  q: string,
  soldOut: SoldOut,
  signal: AbortSignal,
): Promise<SearchOutcome> => {
  const { nodes, nearest_node, search_api_key } = config.connection;
  const query = new URLSearchParams({ "x-typesense-api-key": search_api_key });
  const body = JSON.stringify(searchesFor(config, q, soldOut));
  let outcome = failed("no typesense node");
  for (const node of nearest_node === undefined ? nodes : [nearest_node, ...nodes]) {
    const url = `${urlOf(node)}/multi_search`;
    let response: Response;
    try {
      response = await fetch(`${url}?${query}`, { method: "POST", body, signal });
    } catch (cause) {
      outcome = failed(`typesense at ${url} did not answer`, cause);
      if (signal.aborted) {
        return outcome;
      }
      continue;
    }
    if (!response.ok) {
      outcome = failed(`typesense at ${url} answered ${response.status}`);
      if (response.status < 500) {
        return outcome;
      }
      continue;
    }
    try {
      const answered: MultiSearchBody = await response.json();
      return outcomeOf(answered);
    } catch (cause) {
      return failed(`typesense at ${url} answered with an unreadable body`, cause);
    }
  }
  return outcome;
};
