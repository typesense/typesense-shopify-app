import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import TypesenseInstantSearchAdapter from "typesense-instantsearch-adapter";
import type SearchClient from "typesense/lib/Typesense/SearchClient";
import { PRODUCT_FIELDS } from "../search";

// one hit per product as in the autocomplete. facet counts then count products
const grouped = (config: StorefrontConfig) => (config.show_products ? { group_by: "product_id", group_limit: 1 } : {});

// the adapter's search client is typesense's, which sends the key in the query string and the body as text/plain
const adapterOptions = (config: StorefrontConfig) => ({
  server: {
    apiKey: config.connection.search_api_key,
    nodes: [...config.connection.nodes],
    ...(config.connection.nearest_node === undefined ? {} : { nearestNode: config.connection.nearest_node }),
  },
  additionalSearchParameters: {
    preset: config.presets.search,
    query_by: config.query.query_by.join(","),
    query_by_weights: config.query.query_by_weights.join(","),
    include_fields: Object.keys(PRODUCT_FIELDS).join(","),
    highlight_fields: "title",
    highlight_full_fields: "title",
    ...grouped(config),
  },
});

export const createAdapter = (config: StorefrontConfig): TypesenseInstantSearchAdapter =>
  new TypesenseInstantSearchAdapter(adapterOptions(config));

// the option names of the products the page shows, the most common first
export const optionNames = async (
  client: SearchClient,
  config: StorefrontConfig,
  limit: number,
  filterBy: string | null,
): Promise<ReadonlyArray<string>> => {
  const {
    results: [result],
  } = await client.multiSearch.perform<[{ readonly option_names: ReadonlyArray<string> }]>({
    searches: [
      {
        collection: config.collections.products,
        q: "*",
        facet_by: "option_names",
        ...(filterBy === null ? {} : { filter_by: filterBy }),
        max_facet_values: limit,
        per_page: 0,
        ...grouped(config),
      },
    ],
  });
  if (result === undefined || "error" in result) {
    throw new Error(`typesense answered ${JSON.stringify(result)}`);
  }
  return result.facet_counts?.find((facet) => facet.field_name === "option_names")?.counts.map((c) => c.value) ?? [];
};
