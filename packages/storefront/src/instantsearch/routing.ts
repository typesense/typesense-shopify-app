import type { IndexUiState, UiState } from "instantsearch.js";

// the url parameters the results page owns, each with its values in order
export type Route = Readonly<Record<string, ReadonlyArray<string>>>;

type Address = Pick<Location, "href" | "search">;

export interface RouteParams {
  readonly indexName: string;
  // whether the page takes a query from the url
  readonly query: boolean;
  // a refinement list's attribute and the url parameter that holds its values
  readonly lists: ReadonlyArray<{ readonly attribute: string; readonly param: string }>;
  // a slider's attribute and the parameter its bounds go under as gte and lte
  readonly ranges: ReadonlyArray<{ readonly attribute: string; readonly param: string }>;
  // a sort order's sort_by value and its index name in the adapter
  readonly sorts: ReadonlyArray<{ readonly key: string; readonly indexName: string }>;
}

// shopify's own search and filter parameters, which also filter the theme's own results
const QUERY = "q";
const PAGE = "page";
const SORT = "sort_by";
const PRODUCT_PARAMS: Readonly<Record<string, string>> = { tags: "filter.p.tag", price: "filter.v.price" };

export const fieldParam = (field: string): string => PRODUCT_PARAMS[field] ?? `filter.p.${field}`;

export const optionParam = (key: string): string => `filter.v.option.${key}`;

const ownedParams = ({ query, lists, ranges }: RouteParams): ReadonlyArray<string> => [
  ...(query ? [QUERY] : []),
  PAGE,
  SORT,
  ...lists.map((list) => list.param),
  ...ranges.flatMap(({ param }) => [`${param}.gte`, `${param}.lte`]),
];

export const stateToRoute = (params: RouteParams, uiState: UiState): Route => {
  const state: IndexUiState = uiState[params.indexName] ?? {};
  const route: Record<string, ReadonlyArray<string>> = {};
  if (params.query && state.query !== undefined && state.query !== "") {
    route[QUERY] = [state.query];
  }
  if (state.page !== undefined && state.page > 1) {
    route[PAGE] = [String(state.page)];
  }
  const sort = params.sorts.find((s) => s.indexName === state.sortBy);
  if (sort !== undefined) {
    route[SORT] = [sort.key];
  }
  for (const { attribute, param } of params.lists) {
    const values = state.refinementList?.[attribute] ?? [];
    if (values.length > 0) {
      route[param] = values;
    }
  }
  for (const { attribute, param } of params.ranges) {
    const [min = "", max = ""] = state.range?.[attribute]?.split(":") ?? [];
    if (min !== "") {
      route[`${param}.gte`] = [min];
    }
    if (max !== "") {
      route[`${param}.lte`] = [max];
    }
  }
  return route;
};

export const routeToState = (params: RouteParams, route: Route): UiState => {
  const [query] = route[QUERY] ?? [];
  const page = Number(route[PAGE]?.[0]);
  const sort = params.sorts.find((s) => s.key === route[SORT]?.[0]);
  const lists = params.lists.flatMap(({ attribute, param }): ReadonlyArray<[string, Array<string>]> => {
    const values = route[param] ?? [];
    return values.length === 0 ? [] : [[attribute, [...values]]];
  });
  const ranges = params.ranges.flatMap(({ attribute, param }) => {
    const [min = ""] = route[`${param}.gte`] ?? [];
    const [max = ""] = route[`${param}.lte`] ?? [];
    return min === "" && max === "" ? [] : [[attribute, `${min}:${max}`] as const];
  });
  return {
    [params.indexName]: {
      ...(query === undefined ? {} : { query }),
      ...(Number.isInteger(page) && page > 1 ? { page } : {}),
      ...(sort === undefined ? {} : { sortBy: sort.indexName }),
      ...(lists.length === 0 ? {} : { refinementList: Object.fromEntries(lists) }),
      ...(ranges.length === 0 ? {} : { range: Object.fromEntries(ranges) }),
    },
  };
};

export const parseURL = (params: RouteParams, location: Address): Route => {
  const search = new URLSearchParams(location.search);
  return Object.fromEntries(
    ownedParams(params).flatMap((name) => {
      const values = search.getAll(name);
      return values.length === 0 ? [] : [[name, values] as const];
    }),
  );
};

// parameters the results page does not own stay as they are, such as options[prefix] from the theme's form. the url
// is absolute as the router compares it with location.href before it writes
export const createURL = (params: RouteParams, route: Route, location: Address): string => {
  const url = new URL(location.href);
  for (const name of ownedParams(params)) {
    url.searchParams.delete(name);
  }
  for (const [name, values] of Object.entries(route)) {
    for (const value of values) {
      url.searchParams.append(name, value);
    }
  }
  return url.href;
};
