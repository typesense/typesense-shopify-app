import {
  OPTION_FILTER_PREFIX,
  STANDARD_FILTERS,
  optionKey,
  type Facet,
  type StorefrontMetafields,
} from "@typesense-shopify/storefront-config";
import type { LiquidFilter, ResultsPage } from "./page";
import { fieldParam, optionParam, type ValueCodec } from "./routing";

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
}

export interface FilterValue {
  // as typesense's facet value
  readonly value: string;
  readonly label: string;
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
    const values = filter.values.flatMap(({ value, label }) => {
      const indexed = toIndex(value);
      if (indexed === null) {
        return [];
      }
      urls.set(indexed, value);
      return [{ value: indexed, label }];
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
        translatable:
          filter.param_name.startsWith(OPTION_FILTER_PREFIX) ||
          attribute === STANDARD_FILTERS["filter.p.product_type"] ||
          metafieldFilters?.[filter.param_name]?.kind === "text",
      },
    ];
  });

// the fields of search & discovery's lists, which the adapter must know to keep a value's colons
export const listFields = (results: Pick<ResultsPage, "filters" | "metafield_filters">): ReadonlyArray<string> =>
  liquidFilters(results.filters, results.metafield_filters)
    .filter((filter) => filter.type !== "slider")
    .map((filter) => filter.attribute);

const VARIANT_FIELDS: ReadonlySet<string> = new Set(["price"]);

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
          type: facet.type,
          param: fieldParam(facet.name),
          variant: VARIANT_FIELDS.has(facet.name),
          values: null,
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
    }));
  });
  // names that differ only in case share a field
  return filters.filter((filter, index) => filters.findIndex((f) => f.attribute === filter.attribute) === index);
};

export const sortIndexName = (indexName: string, sortBy: string): string => `${indexName}/sort/${sortBy}`;
