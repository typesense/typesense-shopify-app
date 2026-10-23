import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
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
  presets: { autocomplete: "s1_autocomplete" },
  query: { query_by: ["title", "vendor"], query_by_weights: [2, 1] },
  autocomplete: { min_chars: 1, hits_per_page: { products: 6, collections: 3 } },
  ...overrides,
});

export const testPage = (overrides: Partial<Page> = {}): Page => ({
  config: testConfig(),
  input_selector: 'form[action$="/search"] input[name="q"]',
  money_format: "${{amount}}",
  root_url: "/",
  strings: {
    label: "Search suggestions",
    collections: "Collections",
    products: "Products",
    see_all: "See all results for “[terms]”",
    no_results: "No results for “[terms]”",
  },
  ...overrides,
});
