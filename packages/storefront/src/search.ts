import {
  CONTENT_HITS_PER_PAGE,
  relevanceSort,
  searchableFilter,
  type SoldOut,
  type StorefrontArticle,
  type StorefrontCollection,
  type StorefrontConfig,
  type StorefrontNode,
  type StorefrontPage,
  type StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import { enableAnalytics, tabUserId, USER_ID } from "./analytics";
import type { SearchResponse } from "typesense/lib/Typesense/Documents";
import type { MultiSearchRequestSchema, MultiSearchRequestWithPresetSchema } from "typesense/lib/Typesense/Types";

export class SearchFailed extends Error {
  override readonly name = "SearchFailed";
}

export interface Hit<T> {
  readonly document: T;
  // the title with <mark> around the matched tokens
  readonly title: string;
}

// what each section of the autocomplete lists
interface Documents {
  readonly products: StorefrontProduct;
  readonly collections: StorefrontCollection;
  readonly pages: StorefrontPage;
  readonly articles: StorefrontArticle;
}

type Section = keyof Documents;

export type Results = { readonly [S in Section]: ReadonlyArray<Hit<Documents[S]>> };

// better-result would take a third of the bundle's budget
export type SearchOutcome =
  | { readonly ok: true; readonly results: Results }
  | { readonly ok: false; readonly error: SearchFailed };

export const PRODUCT_FIELDS: Record<keyof StorefrontProduct, true> = {
  id: true,
  handle: true,
  title: true,
  vendor: true,
  product_type: true,
  price: true,
  compare_at_price: true,
  variants_min_price: true,
  variants_max_price: true,
  variants_compare_at_price_min: true,
  variants_compare_at_price_max: true,
  image: true,
  product_image: true,
  product_available: true,
};

const COLLECTION_FIELDS: Record<keyof StorefrontCollection, true> = { id: true, handle: true, title: true };

const PAGE_FIELDS: Record<keyof StorefrontPage, true> = { id: true, handle: true, title: true };

// typesense returns only the named fields of a nested object
const ARTICLE_FIELDS: Record<
  Exclude<keyof StorefrontArticle, "blog"> | `blog.${keyof StorefrontArticle["blog"]}`,
  true
> = { id: true, handle: true, title: true, "blog.handle": true };

// the collection fields algolia's shopify app searches. without weights typesense ranks them in this order
const COLLECTIONS_QUERY_BY = "title,handle,body_html_safe";

const highlighted = { highlight_fields: "title", highlight_full_fields: "title" };

// a search the config asks for, with the section its answer fills
type SectionSearch = readonly [
  Section,
  MultiSearchRequestSchema<Documents[Section], string> | MultiSearchRequestWithPresetSchema<Documents[Section], string>,
];

// shopify's predictive search matches pages and blog posts by their titles, and every row then shows the words it
// matched. a config an older server wrote has no keys for them, and they stay out
const byTitle = (
  section: "pages" | "articles",
  { collections, index, autocomplete }: StorefrontConfig,
  q: string,
  fields: Readonly<Record<string, true>>,
): ReadonlyArray<SectionSearch> => {
  const collection = collections[section];
  return index[section] && collection !== undefined
    ? [
        [
          section,
          {
            collection,
            q,
            query_by: "title",
            per_page: autocomplete.hits_per_page[section] ?? CONTENT_HITS_PER_PAGE,
            include_fields: Object.keys(fields).join(","),
            ...highlighted,
          },
        ],
      ]
    : [];
};

const searchSections = (config: StorefrontConfig, q: string, soldOut: SoldOut): ReadonlyArray<SectionSearch> => [
  [
    "products",
    {
      collection: config.collections.products,
      q,
      preset: config.presets.autocomplete,
      query_by: config.query.query_by.join(","),
      query_by_weights: config.query.query_by_weights.join(","),
      per_page: config.autocomplete.hits_per_page.products,
      filter_by: searchableFilter(soldOut),
      sort_by: relevanceSort(soldOut),
      include_fields: Object.keys(PRODUCT_FIELDS).join(","),
      ...highlighted,
      ...(config.show_products ? { group_by: "product_id", group_limit: 1 } : {}),
      // typing counts once on the typesense side, however many keystrokes it takes
      enable_analytics: enableAnalytics("autocomplete"),
    },
  ],
  ...(config.index.collections
    ? [
        [
          "collections",
          {
            collection: config.collections.collections,
            q,
            query_by: COLLECTIONS_QUERY_BY,
            per_page: config.autocomplete.hits_per_page.collections,
            include_fields: Object.keys(COLLECTION_FIELDS).join(","),
            ...highlighted,
          },
        ] as const,
      ]
    : []),
  ...byTitle("pages", config, q, PAGE_FIELDS),
  ...byTitle("articles", config, q, ARTICLE_FIELDS),
];

export const searchesFor = (config: StorefrontConfig, q: string, soldOut: SoldOut) => ({
  searches: searchSections(config, q, soldOut).map(([, params]) => params),
});

type SearchResult<T extends Documents[Section]> = SearchResponse<T> | { readonly code: number; readonly error: string };

type Answers = { readonly [S in Section]?: SearchResult<Documents[S]> };

const hitsOf = <T extends Documents[Section]>(answer: SearchResult<T> | undefined): ReadonlyArray<Hit<T>> =>
  answer === undefined || "error" in answer
    ? []
    : (answer.grouped_hits?.flatMap((group) => group.hits) ?? answer.hits ?? []).map((hit) => ({
        document: hit.document,
        title: hit.highlight.title?.value ?? hit.highlight.title?.snippet ?? hit.document.title,
      }));

const failed = (message: string, cause?: unknown): SearchOutcome => ({
  ok: false,
  error: new SearchFailed(message, { cause }),
});

const refusal = ({ code, error }: { readonly code?: number; readonly error?: string }): string =>
  `typesense answered ${code} ${error}`;

// only a refused products search fails the list. another section's refusal leaves that section out, as for one the
// config file turned on before its first build
const outcomeOf = (answers: Answers): SearchOutcome => {
  const { products } = answers;
  if (products !== undefined && "error" in products) {
    return failed(refusal(products));
  }
  for (const [section, answer] of Object.entries(answers)) {
    if (answer !== undefined && "error" in answer) {
      console.error(new SearchFailed(`${refusal(answer)} for ${section}`));
    }
  }
  return {
    ok: true,
    results: {
      products: hitsOf(answers.products),
      collections: hitsOf(answers.collections),
      pages: hitsOf(answers.pages),
      articles: hitsOf(answers.articles),
    },
  };
};

const urlOf = (node: StorefrontNode): string => `${node.protocol}://${node.host}:${node.port}${node.path ?? ""}`;

// typesense's search client gives a node as long on the results page
const NODE_TIMEOUT_MS = 5_000;

// as typesense's search client does, the key and the tab's id go in the query string and the body as text/plain, which
// spares the browser a cors preflight. the nearest node is tried first, and a node that does not answer within 5
// seconds or answers 5xx hands the request to the next one
export const search = async (
  config: StorefrontConfig,
  q: string,
  soldOut: SoldOut,
  signal: AbortSignal,
  user: string = tabUserId(),
): Promise<SearchOutcome> => {
  const { nodes, nearest_node, search_api_key } = config.connection;
  const query = new URLSearchParams({ "x-typesense-api-key": search_api_key, [USER_ID]: user });
  const sent = searchSections(config, q, soldOut);
  const body = JSON.stringify({ searches: sent.map(([, params]) => params) });
  let outcome = failed("no typesense node");
  for (const node of nearest_node === undefined ? nodes : [nearest_node, ...nodes]) {
    if (signal.aborted) {
      return outcome;
    }
    const url = `${urlOf(node)}/multi_search`;
    // AbortSignal.any would join the two, and safari has it only from 17.4
    const attempt = new AbortController();
    const abort = () => attempt.abort();
    const timer = setTimeout(abort, NODE_TIMEOUT_MS);
    signal.addEventListener("abort", abort, { once: true });
    try {
      let response: Response;
      try {
        response = await fetch(`${url}?${query}`, { method: "POST", body, signal: attempt.signal });
      } catch (cause) {
        outcome = failed(`typesense at ${url} did not answer`, cause);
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
        const { results }: { readonly results: unknown } = await response.json();
        if (!Array.isArray(results) || results.length !== sent.length) {
          return failed(`typesense at ${url} answered with an unreadable body`);
        }
        // typesense answers the searches in the order they were sent
        const answers: Answers = Object.fromEntries(sent.map(([section], index) => [section, results[index]]));
        return outcomeOf(answers);
      } catch (cause) {
        if (attempt.signal.aborted) {
          outcome = failed(`typesense at ${url} did not answer`, cause);
          continue;
        }
        return failed(`typesense at ${url} answered with an unreadable body`, cause);
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      // an error answer's body is left unread and would keep its connection open
      attempt.abort();
    }
  }
  return outcome;
};
