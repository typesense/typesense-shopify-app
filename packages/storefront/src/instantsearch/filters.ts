import {
  OPTION_FILTER_PREFIX,
  STANDARD_FILTERS,
  optionKey,
  relevanceSort,
  type Facet,
  type SoldOut,
  type StorefrontMetafields,
} from "@typesense-shopify/storefront-config";
import type { LiquidFilter, ResultsPage, Swatch } from "./page";
import { SAME, fieldParam, optionParam, type ValueCodec } from "./routing";

export interface Filter {
  readonly attribute: string;
  readonly title: string;
  readonly type: Facet["type"] | "conjunctive";
  readonly param: string;
  // whether its values differ between a product's variants
  readonly variant: boolean;
  // search & discovery's values in the merchant's order, null for a published facet
  readonly values: ReadonlyArray<FilterValue> | null;
  // a published facet's values read the same in the url and the index
  readonly codec?: ValueCodec;
  // whether shopify gives its values in the shopper's language, while the index holds the default language's
  readonly translatable?: boolean;
  // whether its values are true and false, which liquid gives as 1 and 0
  readonly booleans?: boolean;
  // whether its values show as swatches
  readonly swatches?: boolean;
  // whether the title is the app's own, from the locale files, rather than the store's words or shopify's
  readonly ownTitle?: boolean;
}

export interface FilterValue {
  // as typesense's facet value
  readonly value: string;
  readonly label: string;
  readonly swatch?: Swatch | null;
}

// liquid gives availability as 1 and 0, and true and false read the same
const BOOLEANS: ReadonlyMap<string, string> = new Map([
  ["1", "true"],
  ["0", "false"],
  ["true", "true"],
  ["false", "false"],
]);

// a value group's members are not in liquid and its own value matches nothing in the index
const GROUP = "gid://shopify/FilterSettingGroup/";

const STANDARD: ReadonlyMap<string, string> = new Map(Object.entries(STANDARD_FILTERS));

// the field a search & discovery filter filters, null for one the index does not serve
const liquidField = (
  param: string,
  metafieldFilters: StorefrontMetafields["metafield_filters"] | null,
): string | null => {
  const standard = STANDARD.get(param);
  if (standard !== undefined) {
    return standard;
  }
  if (param.startsWith(OPTION_FILTER_PREFIX)) {
    return `options.${optionKey(param.slice(OPTION_FILTER_PREFIX.length))}`;
  }
  return metafieldFilters?.[param]?.field ?? null;
};

// a filter on a field the index lacks would fail the whole search
export const liquidFilters = (
  filters: ReadonlyArray<LiquidFilter>,
  metafieldFilters: StorefrontMetafields["metafield_filters"] | null,
): ReadonlyArray<Filter> =>
  filters.flatMap((filter): ReadonlyArray<Filter> => {
    const attribute = liquidField(filter.param_name, metafieldFilters);
    if (attribute === null) {
      return [];
    }
    const booleans =
      attribute === STANDARD_FILTERS["filter.v.availability"] ||
      metafieldFilters?.[filter.param_name]?.kind === "boolean";
    const toIndex = (url: string): string | null =>
      url.startsWith(GROUP) ? null : booleans ? (BOOLEANS.get(url) ?? null) : url;
    const urls = new Map<string, string>();
    const values = filter.values.flatMap(({ value, label, swatch }) => {
      const indexed = toIndex(value);
      if (indexed === null) {
        return [];
      }
      urls.set(indexed, value);
      return [{ value: indexed, label, swatch }];
    });
    const toUrl = (value: string): string => urls.get(value) ?? (booleans ? (value === "true" ? "1" : "0") : value);
    return [
      {
        attribute,
        title: filter.label,
        type: filter.type === "price_range" ? "slider" : filter.operator === "AND" ? "conjunctive" : "disjunctive",
        param: filter.param_name,
        variant: filter.param_name.startsWith("filter.v."),
        values,
        codec: { toIndex, toUrl },
        booleans,
        swatches: filter.presentation === "swatch",
        translatable:
          filter.param_name.startsWith(OPTION_FILTER_PREFIX) ||
          attribute === STANDARD_FILTERS["filter.p.product_type"] ||
          metafieldFilters?.[filter.param_name]?.kind === "text",
      },
    ];
  });

// the store's list with each filter only the first query's list has, after the one before it there. shopify leaves a
// true or false filter out of the store's list, and empties the store's list past 5,000 products
export const withQueryFilters = (
  store: ReadonlyArray<LiquidFilter>,
  query: ReadonlyArray<LiquidFilter>,
): ReadonlyArray<LiquidFilter> => {
  const merged = [...store];
  let at = 0;
  for (const filter of query) {
    const known = merged.findIndex((f) => f.param_name === filter.param_name);
    if (known === -1) {
      merged.splice(at, 0, filter);
      at += 1;
    } else {
      at = known + 1;
    }
  }
  return merged;
};

// the fields typesense names each value of through facet_return_parent, the category and the metaobject and taxonomy
// metafields. a merchant metaobject's parent also holds its color
export const parentFields = (results: Pick<ResultsPage, "metafield_filters">): ReadonlyArray<string> => [
  STANDARD_FILTERS["filter.p.t.category"],
  ...Object.values(results.metafield_filters ?? {})
    .filter((filter) => filter.kind === "metaobject" || filter.kind === "taxonomy")
    .map((filter) => filter.field),
];

const VARIANT_FIELDS: ReadonlySet<string> = new Set(["price"]);

// shopify translates a product type, and the index holds the default language's
const TRANSLATABLE_FIELDS: ReadonlySet<string> = new Set(["product_type"]);

// an option facet becomes a list for each option name, titled with the name as the merchant wrote it
export const filtersFor = (
  facets: ReadonlyArray<Facet>,
  names: ReadonlyArray<string>,
  labels: Readonly<Record<string, string>>,
): ReadonlyArray<Filter> => {
  const filters = facets.flatMap((facet): ReadonlyArray<Filter> => {
    if (facet.source === "field") {
      return [
        {
          attribute: facet.name,
          title: labels[facet.name] ?? facet.name,
          ownTitle: labels[facet.name] !== undefined,
          type: facet.type,
          param: fieldParam(facet.name),
          variant: VARIANT_FIELDS.has(facet.name),
          values: null,
          ...(TRANSLATABLE_FIELDS.has(facet.name) ? { codec: SAME, translatable: true } : {}),
        },
      ];
    }
    return names.map((name) => ({
      attribute: `${facet.name}.${optionKey(name)}`,
      title: name,
      type: facet.type,
      param: optionParam(optionKey(name)),
      variant: true,
      values: null,
      codec: SAME,
      translatable: true,
    }));
  });
  // names that differ only in case share a field
  return filters.filter((filter, index) => filters.findIndex((f) => f.attribute === filter.attribute) === index);
};

// a search engine setting the index holds, which no shopper filters by
const SEO_HIDDEN = "filter.p.m.seo.hidden";

// the app's own set, the published facets then availability, category and every metafield the index serves, each
// under shopify's parameter
export const ownFilters = (
  results: Pick<ResultsPage, "facets" | "metafield_filters" | "strings">,
  names: ReadonlyArray<string>,
): ReadonlyArray<Filter> => {
  const { facets: labels } = results.strings;
  const titled = [
    { label: labels.availability, param_name: "filter.v.availability" },
    { label: labels.category, param_name: "filter.p.t.category" },
  ];
  const lists = [
    ...titled,
    ...Object.entries(results.metafield_filters ?? {})
      .filter(([param_name]) => param_name !== SEO_HIDDEN)
      .map(([param_name, { label }]) => ({ label, param_name })),
  ].map((list): LiquidFilter => ({ ...list, type: "list", operator: "OR", presentation: "text", values: [] }));
  return [
    ...filtersFor(results.facets, names, labels),
    ...liquidFilters(lists, results.metafield_filters).map((filter) => ({
      ...filter,
      values: null,
      // the index holds a merchant metaobject's color, as search & discovery shows it
      swatches: results.metafield_filters?.[filter.param]?.kind === "metaobject",
      ownTitle: titled.some((list) => list.param_name === filter.param),
    })),
  ];
};

export const sortIndexName = (indexName: string, sortBy: string): string => `${indexName}/sort/${sortBy}`;

// the search page's relevance, typesense's own order unless sold-out products go last
export const relevanceIndexName = (indexName: string, soldOut: SoldOut): string => {
  const sort = relevanceSort(soldOut);
  return sort === null ? indexName : sortIndexName(indexName, sort);
};
