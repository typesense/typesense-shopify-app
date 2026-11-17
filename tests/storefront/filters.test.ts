import type { Facet } from "@typesense-shopify/storefront-config";
import { describe, expect, it } from "vitest";
import { filtersFor } from "../../packages/storefront/src/instantsearch/filters";
import { SAME } from "../../packages/storefront/src/instantsearch/routing";

const facets: ReadonlyArray<Facet> = [
  { source: "field", name: "vendor", type: "disjunctive" },
  { source: "option", name: "options", type: "disjunctive" },
  { source: "field", name: "price", type: "slider" },
];

describe("results page filters", () => {
  it("lists the fields with their labels and an option facet once for each option name", () => {
    expect(filtersFor(facets, ["Color", "Shoe size"], { vendor: "Brand" })).toEqual([
      {
        attribute: "vendor",
        title: "Brand",
        ownTitle: true,
        type: "disjunctive",
        param: "filter.p.vendor",
        variant: false,
        values: null,
      },
      {
        attribute: "options.color",
        title: "Color",
        type: "disjunctive",
        param: "filter.v.option.color",
        variant: true,
        values: null,
        codec: SAME,
        translatable: true,
      },
      {
        attribute: "options.shoe size",
        title: "Shoe size",
        type: "disjunctive",
        param: "filter.v.option.shoe size",
        variant: true,
        values: null,
        codec: SAME,
        translatable: true,
      },
      {
        attribute: "price",
        title: "price",
        ownTitle: false,
        type: "slider",
        param: "filter.v.price",
        variant: true,
        values: null,
      },
    ]);
  });

  it("shows no option lists for a catalog without options", () => {
    expect(filtersFor(facets, [], {}).map((filter) => filter.attribute)).toEqual(["vendor", "price"]);
  });

  it("keeps one list for option names that share a field", () => {
    expect(filtersFor(facets, ["Color", "color", "Col.or"], {}).map((filter) => filter.title)).toEqual([
      "vendor",
      "Color",
      "Col.or",
      "price",
    ]);
  });
});
