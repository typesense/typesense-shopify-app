import { describe, expect, it } from "vitest";
import {
  createURL,
  fieldParam,
  optionParam,
  parseURL,
  routeToState,
  stateToRoute,
  type RouteParams,
} from "../../packages/storefront/src/instantsearch/routing";

const params: RouteParams = {
  indexName: "s1_products",
  query: true,
  lists: [
    { attribute: "vendor", param: fieldParam("vendor") },
    { attribute: "tags", param: fieldParam("tags") },
    { attribute: "options.color", param: optionParam("color") },
  ],
  ranges: [{ attribute: "price", param: fieldParam("price") }],
  sorts: [{ key: "price-ascending", indexName: "s1_products/sort/price:asc" }],
};

const at = (url: string) => new URL(url, "https://shop.example.com");

describe("results page routing", () => {
  // instantsearch escapes a value that starts with a hyphen, which shopify's url and the index hold as it is
  it("writes and reads a value that starts with a hyphen as shopify has it", () => {
    const route = stateToRoute(params, { s1_products: { refinementList: { tags: ["\\-sale"] } } });
    expect(route).toEqual({ "filter.p.tag": ["-sale"] });
    expect(routeToState(params, route)).toEqual({ s1_products: { refinementList: { tags: ["\\-sale"] } } });
  });

  it("writes the state with shopify's search and filter parameters", () => {
    const route = stateToRoute(params, {
      s1_products: {
        query: "snow board",
        page: 3,
        sortBy: "s1_products/sort/price:asc",
        refinementList: { vendor: ["Summit", "Peak, Inc."], tags: ["sale"], "options.color": ["Ice"] },
        range: { price: "10:250" },
      },
    });
    expect(createURL(params, route, at("/search"))).toBe(
      "https://shop.example.com/search?q=snow+board&page=3&sort_by=price-ascending&filter.p.vendor=Summit&filter.p.vendor=Peak%2C+Inc." +
        "&filter.p.tag=sale&filter.v.option.color=Ice&filter.v.price.gte=10&filter.v.price.lte=250",
    );
  });

  it("reads the state back from the url", () => {
    const url =
      "/search?q=snow&page=2&sort_by=price-ascending&filter.p.vendor=Summit&filter.p.vendor=Peak" +
      "&filter.v.option.color=Ice&filter.v.price.lte=250";
    expect(routeToState(params, parseURL(params, at(url)))).toEqual({
      s1_products: {
        query: "snow",
        page: 2,
        sortBy: "s1_products/sort/price:asc",
        refinementList: { vendor: ["Summit", "Peak"], "options.color": ["Ice"] },
        range: { price: ":250" },
      },
    });
  });

  it("leaves out the first page, relevance and bounds that are not set", () => {
    const route = stateToRoute(params, {
      s1_products: {
        query: "",
        page: 1,
        sortBy: "s1_products",
        refinementList: { vendor: [] },
        range: { price: "10:" },
      },
    });
    expect(route).toEqual({ "filter.v.price.gte": ["10"] });
  });

  it("ignores a page, a sort or a filter it does not know", () => {
    const url = "/search?page=two&sort_by=best-selling&filter.p.material=wool&filter.v.option.size=M";
    expect(routeToState(params, parseURL(params, at(url)))).toEqual({ s1_products: {} });
  });

  it("leaves a query to the url on a page that searches nothing", () => {
    const collection: RouteParams = { ...params, query: false };
    const location = at("/collections/coats?q=snow&filter.p.vendor=Summit");
    expect(routeToState(collection, parseURL(collection, location))).toEqual({
      s1_products: { refinementList: { vendor: ["Summit"] } },
    });
    const route = stateToRoute(collection, { s1_products: { query: "snow", refinementList: { vendor: ["Peak"] } } });
    expect(createURL(collection, route, location)).toBe(
      "https://shop.example.com/collections/coats?q=snow&filter.p.vendor=Peak",
    );
  });

  it("keeps the parameters it does not own, such as the theme form's", () => {
    const location = at("/search?q=old&options%5Bprefix%5D=last&type=product&filter.p.vendor=Old#top");
    expect(createURL(params, { q: ["new"] }, location)).toBe(
      "https://shop.example.com/search?options%5Bprefix%5D=last&type=product&q=new#top",
    );
  });
});
