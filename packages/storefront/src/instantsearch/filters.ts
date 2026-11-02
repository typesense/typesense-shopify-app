import { optionKey, type Facet } from "@typesense-shopify/storefront-config";
import { fieldParam, optionParam } from "./routing";

export interface Filter {
  readonly attribute: string;
  readonly title: string;
  readonly type: Facet["type"];
  readonly param: string;
  // whether its values differ between a product's variants
  readonly variant: boolean;
}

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
        },
      ];
    }
    return names.map((name) => ({
      attribute: `${facet.name}.${optionKey(name)}`,
      title: name,
      type: facet.type,
      param: optionParam(optionKey(name)),
      variant: true,
    }));
  });
  // names that differ only in case share a field
  return filters.filter((filter, index) => filters.findIndex((f) => f.attribute === filter.attribute) === index);
};

export const sortIndexName = (indexName: string, field: string, direction: string): string =>
  `${indexName}/sort/${field}:${direction}`;
