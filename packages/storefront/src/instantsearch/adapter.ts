import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import TypesenseInstantSearchAdapter from "typesense-instantsearch-adapter";
import type SearchClient from "typesense/lib/Typesense/SearchClient";
import { PRODUCT_FIELDS } from "../search";

// one hit per product as in the autocomplete. facet counts then count products
const grouped = (config: StorefrontConfig) => (config.show_products ? { group_by: "product_id", group_limit: 1 } : {});

// the adapter's search client is typesense's, which sends the key in the query string and the body as text/plain. a
// refinement on a field it is not told about splits at the value's last colon, which a metaobject's gid holds
const adapterOptions = (config: StorefrontConfig, listFields: ReadonlyArray<string>) => ({
  facetableFieldsWithSpecialCharacters: [...listFields],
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

// instantsearch escapes a value that starts with a hyphen, and typesense-instantsearch-adapter 3.0.2 keeps the backslash
// inside the backticks it writes. typesense takes no number in backticks and fails the search, and a number goes
// without them as the adapter writes a positive one
const ESCAPED = /`\\-([^`]*)`/g;

// typesense can give a float facet value in exponent notation
const NUMBER = /^\d+(\.\d+)?(e[+-]?\d+)?$/i;

const plainHyphen = (_: string, rest: string): string => (NUMBER.test(rest) ? `-${rest}` : `\`-${rest}\``);

interface FilteredSearches {
  readonly searches: ReadonlyArray<{ readonly filter_by?: string }>;
}

// the client's overloads take no one wrapper, and the adapter calls the method through the object
const plainHyphens = (client: SearchClient): void => {
  const { multiSearch } = client;
  const perform = multiSearch.perform.bind(multiSearch);
  Reflect.set(multiSearch, "perform", (requests: FilteredSearches, ...rest: ReadonlyArray<unknown>): unknown =>
    Reflect.apply(perform, undefined, [
      {
        ...requests,
        searches: requests.searches.map((search) =>
          search.filter_by === undefined
            ? search
            : { ...search, filter_by: search.filter_by.replace(ESCAPED, plainHyphen) },
        ),
      },
      ...rest,
    ]),
  );
};

export const createAdapter = (
  config: StorefrontConfig,
  listFields: ReadonlyArray<string> = [],
): TypesenseInstantSearchAdapter => {
  const adapter = new TypesenseInstantSearchAdapter(adapterOptions(config, listFields));
  plainHyphens(adapter.typesenseClient);
  return adapter;
};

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

// typesense's default limit_multi_searches
const MULTI_SEARCH_LIMIT = 50;

export type Held =
  | { readonly ok: true; readonly held: ReadonlyMap<string, ReadonlySet<string>> }
  | { readonly ok: false; readonly error: unknown };

// which of the wanted values the products the page shows hold, by attribute. a facet would count a product's other
// values of a list field too, and each value is searched on its own
export const heldValues = async (
  client: SearchClient,
  config: StorefrontConfig,
  wanted: ReadonlyMap<string, ReadonlyArray<string>>,
  filterBy: string | null,
): Promise<Held> => {
  // typesense takes at most this many searches in one request, and a backtick would end the value in a filter. a value
  // past them counts as not held
  const asked = [...wanted]
    .flatMap(([attribute, values]) => values.map((value) => ({ attribute, value })))
    .filter(({ value }) => !value.includes("`"))
    .slice(0, MULTI_SEARCH_LIMIT);
  if (asked.length === 0) {
    return { ok: true, held: new Map() };
  }
  try {
    const { results } = await client.multiSearch.perform<Array<Record<string, unknown>>>({
      searches: asked.map(({ attribute, value }) => ({
        collection: config.collections.products,
        q: "*",
        filter_by: [...(filterBy === null ? [] : [filterBy]), `${attribute}:=[\`${value}\`]`].join(" && "),
        per_page: 0,
      })),
    });
    const held = new Map<string, Set<string>>();
    for (const [i, { attribute, value }] of asked.entries()) {
      const result = results[i];
      if (result === undefined || "error" in result) {
        return { ok: false, error: result };
      }
      if (result.found > 0) {
        held.set(attribute, (held.get(attribute) ?? new Set()).add(value));
      }
    }
    return { ok: true, held };
  } catch (error) {
    return { ok: false, error };
  }
};
