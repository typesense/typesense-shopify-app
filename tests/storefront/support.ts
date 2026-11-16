import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import type { CollectionPage, ResultsPage } from "../../packages/storefront/src/instantsearch/page";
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
  collections: { products: "s1_products", collections: "s1_collections" },
  index: { products: true, collections: true },
  show_products: true,
  presets: { search: "s1_search", autocomplete: "s1_autocomplete" },
  query: { query_by: ["title", "vendor"], query_by_weights: [2, 1] },
  autocomplete: { min_chars: 1, hits_per_page: { products: 6, collections: 3 } },
  instant_search: { hits_per_page: { products: 24 }, default_facet_limit: 10 },
  ...overrides,
});

export const testPage = (overrides: Partial<Page> = {}): Page => ({
  config: testConfig(),
  input_selector: 'form[action$="/search"] input[name="q"]',
  money_format: "${{amount}}",
  root_url: "/",
  sold_out: "last",
  strings: {
    label: "Search suggestions",
    collections: "Collections",
    products: "Products",
    see_all: "See all results for “[terms]”",
    no_results: "No results for “[terms]”",
  },
  ...overrides,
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
    placeholder: "Search",
    filters: "Filters",
    close: "Close",
    show_results_one: "Show 1 result",
    show_results_other: "Show [count] results",
    clear: "Clear all",
    sort_by: "Sort by",
    relevance: "Relevance",
    count_one: "1 result",
    count_other: "[count] results",
    no_results: "No results for “[terms]”",
    collection_empty: "No products found",
    error: "Search is not available right now.",
    show_more: "Show more",
    show_less: "Show less",
    in_stock: "In stock",
    out_of_stock: "Out of stock",
    yes: "Yes",
    no: "No",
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
