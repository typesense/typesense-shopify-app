import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import { vi } from "vitest";
import type { CollectionPage, ResultsPage, PluralForms } from "../../packages/storefront/src/instantsearch/page";
import type { Page } from "../../packages/storefront/src/page";

export const testConfig = (overrides: Partial<StorefrontConfig> = {}): StorefrontConfig => ({
  version: 1,
  connection: {
    nodes: [
      { host: "a.example.com", port: 443, protocol: "https" },
      { host: "b.example.com", port: 443, protocol: "https", path: "/ts" },
    ],
    search_api_key: "scoped+key/=",
  },
  collections: { products: "s1_products", collections: "s1_collections", pages: "s1_pages", articles: "s1_articles" },
  index: { products: true, collections: true, pages: true, articles: true },
  show_products: true,
  presets: { search: "s1_search", autocomplete: "s1_autocomplete", collection_page: "s1_collection_page" },
  query: { query_by: ["title", "vendor"], query_by_weights: [2, 1] },
  autocomplete: { min_chars: 1, hits_per_page: { products: 6, collections: 3, pages: 2, articles: 2 } },
  instant_search: { hits_per_page: { products: 24 }, default_facet_limit: 10 },
  ...overrides,
});

export const testPage = (overrides: Partial<Page> = {}): Page => ({
  config: testConfig(),
  input_selector: 'form[action$="/search"] input[name="q"]',
  money_format: "${{amount}}",
  country: "US",
  currency: "USD",
  base_currency: "USD",
  root_url: "/",
  sold_out: "last",
  strings: {
    language: "en",
    label: "Search suggestions",
    collections: "Collections",
    products: "Products",
    pages: "Pages",
    articles: "Blog posts",
    see_all: "See all results for “[terms]”",
    no_results: "No results for “[terms]”",
  },
  ...overrides,
});

// as the english locale file writes the forms english does not use
const english = (one: string, other: string): PluralForms => ({
  zero: other,
  one,
  two: other,
  few: other,
  many: other,
  other,
});

export const testResultsPage = (overrides: Partial<ResultsPage> = {}): ResultsPage => ({
  facets: [
    { source: "field", name: "vendor", type: "disjunctive" },
    { source: "option", name: "options", type: "disjunctive" },
    { source: "field", name: "price", type: "slider" },
  ],
  sort_orders: [{ key: "price-ascending", field: "variants_min_price", direction: "asc" }],
  filter_source: "search_discovery",
  filters: [],
  search_filters: [],
  metafield_filters: {},
  empty_values: "last",
  primary_locale: true,
  collection: null,
  design_mode: false,
  strings: {
    language: "en",
    placeholder: "Search",
    filters: "Filters",
    filters_count: "Filters ([count])",
    close: "Close",
    show_results: english("Show [count] result", "Show [count] results"),
    clear: "Clear all",
    sort_by: "Sort by",
    relevance: "Relevance",
    count: english("[count] result", "[count] results"),
    no_results: "No results for “[terms]”",
    collection_empty: "No products found",
    error: "Search is not available right now.",
    show_more: "Show more",
    show_less: "Show less",
    in_stock: "In stock",
    out_of_stock: "Out of stock",
    sold_out: "Sold out",
    yes: "Yes",
    no: "No",
    from_price: "From [price]",
    regular_price: "Regular price",
    facets: { vendor: "Vendor", price: "Price", availability: "Availability", category: "Category" },
    sort_orders: { "price-ascending": "Price, low to high" },
  },
  ...overrides,
});

// a collection page's own part, with the sort options dawn's theme lists and shopify's names for them
export const testCollection = (overrides: Partial<CollectionPage> = {}): CollectionPage => ({
  id: 501,
  description: "",
  all_products_count: 120,
  default_sort_by: "best-selling",
  sort_options: [
    { value: "manual", name: "Featured" },
    { value: "most-relevant", name: "Most relevant" },
    { value: "best-selling", name: "Best selling" },
    { value: "title-ascending", name: "Alphabetically, A-Z" },
    { value: "price-ascending", name: "Price, low to high" },
    { value: "price-descending", name: "Price, high to low" },
    { value: "created-descending", name: "Date, new to old" },
  ],
  ...overrides,
});

interface CompareAtAmounts {
  readonly compareAt?: string | null;
  readonly compareAtMin?: string;
  readonly compareAtMax?: string;
}

// a variant as the storefront api answers it, its amounts as decimal strings. shopify's docs leave out what the
// compare-at range holds when no variant has a compare-at price
export const priceNode = (
  price: string,
  min = price,
  max = price,
  { compareAt = null, compareAtMin = "0.0", compareAtMax = "0.0" }: CompareAtAmounts = {},
) => ({
  price: { amount: price },
  compareAtPrice: compareAt === null ? null : { amount: compareAt },
  product: {
    priceRange: { minVariantPrice: { amount: min }, maxVariantPrice: { amount: max } },
    compareAtPriceRange: { minVariantPrice: { amount: compareAtMin }, maxVariantPrice: { amount: compareAtMax } },
  },
});

// a market in its own currency, as the dev store's germany sets fixed prices and rounds converted ones
export const germany = (overrides: Partial<Page> = {}): Page =>
  testPage({
    money_format: "€{{amount_with_comma_separator}}",
    country: "DE",
    currency: "EUR",
    base_currency: "USD",
    ...overrides,
  });

interface HeldPrices {
  readonly variables: unknown;
  readonly answer: (body: unknown, status?: number) => void;
}

// each storefront api request waits for the test to answer it
export const heldPrices = (): ReadonlyArray<HeldPrices> => {
  const held: Array<HeldPrices> = [];
  vi.stubGlobal(
    "fetch",
    (_: string, init: RequestInit & { readonly body: string }) =>
      new Promise<Response>((resolve) => {
        held.push({
          variables: JSON.parse(init.body).variables,
          answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        });
      }),
  );
  return held;
};
