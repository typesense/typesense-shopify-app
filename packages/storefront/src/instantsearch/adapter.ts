import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import TypesenseInstantSearchAdapter from "typesense-instantsearch-adapter";
import type { DocumentSchema, SearchResponseFacetCountSchema } from "typesense/lib/Typesense/Documents";
import type SearchClient from "typesense/lib/Typesense/SearchClient";
import { enableAnalytics, resultsKind, type SearchKind, tabUserId, USER_ID } from "../analytics";
import { PRODUCT_FIELDS } from "../search";
import type { CollectionPage } from "./page";

// a config an older server wrote names no preset for collection pages
export const resultsPreset = (config: StorefrontConfig, collection: CollectionPage | null): string =>
  collection === null ? config.presets.search : (config.presets.collection_page ?? config.presets.search);

// one hit per product as in the autocomplete. facet counts then count products
const grouped = (config: StorefrontConfig) => (config.show_products ? { group_by: "product_id", group_limit: 1 } : {});

// the adapter's search client is typesense's, which sends the key in the query string and the body as text/plain. a
// refinement on a field it is not told about splits at the value's last colon, which a metaobject's gid holds
const adapterOptions = (
  config: StorefrontConfig,
  listFields: Array<string>,
  parentFields: ReadonlyArray<string>,
  preset: string,
) => ({
  facetableFieldsWithSpecialCharacters: listFields,
  server: {
    cacheSearchResultsForSeconds: 0,
    apiKey: config.connection.search_api_key,
    nodes: [...config.connection.nodes],
    ...(config.connection.nearest_node === undefined ? {} : { nearestNode: config.connection.nearest_node }),
  },
  additionalSearchParameters: {
    preset,
    query_by: config.query.query_by.join(","),
    query_by_weights: config.query.query_by_weights.join(","),
    include_fields: Object.keys(PRODUCT_FIELDS).join(","),
    highlight_fields: "title",
    highlight_full_fields: "title",
    ...grouped(config),
    ...(parentFields.length === 0 ? {} : { facet_return_parent: parentFields.join(",") }),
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
  readonly searches: ReadonlyArray<{
    readonly q?: string;
    readonly filter_by?: string;
    readonly enable_analytics?: boolean;
  }>;
}

// who a search is for, and each query's kind for the results page. a search that names its own analytics flag keeps it
export interface Tracking {
  readonly user: string;
  readonly kind: (q: string) => SearchKind;
}

// a facet value's parent in typesense's answer, the metaobject, taxonomy value or category the value is the id of
export interface FacetParent {
  readonly name?: string;
  readonly color?: string;
}

export type FacetParentOf = (attribute: string, value: string) => FacetParent | undefined;

interface FacetedAnswer {
  readonly results?: ReadonlyArray<{
    readonly facet_counts?: ReadonlyArray<{
      readonly field_name: string;
      readonly counts: SearchResponseFacetCountSchema<DocumentSchema>["counts"];
    }>;
  }>;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// each value's parent as the latest answer to give one had it, by field
const recordParents = (parents: Map<string, Map<string, FacetParent>>, answer: FacetedAnswer): void => {
  for (const result of answer.results ?? []) {
    for (const facet of result.facet_counts ?? []) {
      for (const { value, parent } of facet.counts) {
        if (parent !== undefined) {
          const values = parents.get(facet.field_name) ?? new Map<string, FacetParent>();
          values.set(value, { name: text(parent["name"]), color: text(parent["color"]) });
          parents.set(facet.field_name, values);
        }
      }
    }
  }
};

// a search's answer for two minutes, keyed on the search without its analytics flag and without the tab's id. the
// answer does not depend on either, and the flag is set on the first search of a query, which counts it, so a
// shopper who goes back to a page the tab showed sends nothing and adds no count
const CACHE_MS = 120_000;

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, sorted(Reflect.get(value, key))]),
        )
      : value;

// the client's overloads take no one wrapper, and the adapter calls the method through the object
const wrapSearches = (
  client: SearchClient,
  parents: Map<string, Map<string, FacetParent>>,
  tracking: Tracking,
): void => {
  const { multiSearch } = client;
  const perform = multiSearch.perform.bind(multiSearch);
  const answers = new Map<string, { readonly at: number; readonly answer: FacetedAnswer }>();
  Reflect.set(
    multiSearch,
    "perform",
    async (requests: FilteredSearches, common?: object, ...rest: ReadonlyArray<unknown>): Promise<unknown> => {
      const searches = requests.searches.map((search) =>
        search.filter_by === undefined
          ? search
          : { ...search, filter_by: search.filter_by.replace(ESCAPED, plainHyphen) },
      );
      // the kind is read for every search, a hit included, so the query is counted once in the tab
      const flagged = searches.map((search) =>
        search.enable_analytics === undefined
          ? { enable_analytics: enableAnalytics(tracking.kind(search.q ?? "*")), ...search }
          : search,
      );
      const sharedParams = Object.entries(common ?? {}).filter(([name]) => name !== USER_ID);
      const key = JSON.stringify(sorted({ searches, sharedParams: Object.fromEntries(sharedParams) }));
      const known = answers.get(key);
      if (known !== undefined && Date.now() - known.at < CACHE_MS) {
        recordParents(parents, known.answer);
        return known.answer;
      }
      const answer: FacetedAnswer = await Reflect.apply(perform, undefined, [
        { ...requests, searches: flagged },
        { [USER_ID]: tracking.user, ...common },
        ...rest,
      ]);
      answers.set(key, { at: Date.now(), answer });
      recordParents(parents, answer);
      return answer;
    },
  );
};

const tabTracking = (): Tracking => {
  const user = tabUserId();
  return { user, kind: resultsKind(user) };
};

// the adapter, the parent typesense gave each value of the parent fields, and a call that names the list fields whose
// values keep their colons
export const createAdapter = (
  config: StorefrontConfig,
  parentFields: ReadonlyArray<string> = [],
  preset: string = config.presets.search,
  tracking: Tracking = tabTracking(),
): TypesenseInstantSearchAdapter & {
  readonly facetParent: FacetParentOf;
  readonly keepColons: (fields: ReadonlyArray<string>) => void;
} => {
  // the adapter reads this list on every search, and the results page fills it once it knows its filters
  const listFields: Array<string> = [];
  const adapter = new TypesenseInstantSearchAdapter(adapterOptions(config, listFields, parentFields, preset));
  const parents = new Map<string, Map<string, FacetParent>>();
  wrapSearches(adapter.typesenseClient, parents, tracking);
  return Object.assign(adapter, {
    facetParent: (attribute: string, value: string) => parents.get(attribute)?.get(value),
    keepColons: (fields: ReadonlyArray<string>) => {
      listFields.push(...fields.filter((field) => !listFields.includes(field)));
    },
  });
};

// the option names of the products filterBy matches, the most common first
export const optionNames = async (
  client: SearchClient,
  config: StorefrontConfig,
  limit: number,
  filterBy: string | null,
  user: string = tabUserId(),
): Promise<ReadonlyArray<string>> => {
  const {
    results: [result],
  } = await client.multiSearch.perform<[{ readonly option_names: ReadonlyArray<string> }]>(
    {
      searches: [
        {
          collection: config.collections.products,
          q: "*",
          facet_by: "option_names",
          ...(filterBy === null ? {} : { filter_by: filterBy }),
          max_facet_values: limit,
          per_page: 0,
          ...grouped(config),
          enable_analytics: enableAnalytics("probe"),
        },
      ],
    },
    { [USER_ID]: user },
  );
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

// which of the wanted values the products filterBy matches hold, by attribute. a facet would count a product's other
// values of a list field too, and each value is searched on its own
export const heldValues = async (
  client: SearchClient,
  config: StorefrontConfig,
  wanted: ReadonlyMap<string, ReadonlyArray<string>>,
  filterBy: string | null,
  user: string = tabUserId(),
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
    const { results } = await client.multiSearch.perform<Array<Record<string, unknown>>>(
      {
        searches: asked.map(({ attribute, value }) => ({
          collection: config.collections.products,
          q: "*",
          filter_by: [...(filterBy === null ? [] : [filterBy]), `${attribute}:=[\`${value}\`]`].join(" && "),
          per_page: 0,
          enable_analytics: enableAnalytics("probe"),
        })),
      },
      { [USER_ID]: user },
    );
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
