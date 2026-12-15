import { NAMESPACE_PATTERN } from "../domain/connection";

export const BUILD_SEPARATOR = "__";

export const defaultNamespace = (shopifyShopId: string): string => `s${shopifyShopId}`;

export const isValidNamespace = (ns: string): boolean => NAMESPACE_PATTERN.test(ns) && !ns.includes(BUILD_SEPARATOR);

// every per shop resource is <ns>_<suffix>, grouped by what it is in typesense
export const ALIASES = ["products", "collections", "articles", "pages"] as const;
export type Alias = (typeof ALIASES)[number];
export const COLLECTIONS = ["queries", "nohits", "meta", "removed"] as const;
export const PRESETS = ["search", "autocomplete", "collection_page", "search_a", "search_b"] as const;
export const SETS = ["synonyms", "stopwords", "curation", "boosts"] as const;
export const ANALYTICS_RULES = ["popular_queries", "nohits_queries", "clicks", "conversions", "log"] as const;

export type Resource =
  | (typeof ALIASES)[number]
  | (typeof COLLECTIONS)[number]
  | (typeof PRESETS)[number]
  | (typeof SETS)[number]
  | (typeof ANALYTICS_RULES)[number];

export const resourceName = <Ns extends string, R extends Resource>(ns: Ns, resource: R): `${Ns}_${R}` =>
  `${ns}_${resource}`;

// content the storefront searches, never <ns>_meta
const SEARCHABLE: ReadonlyArray<Resource> = [...ALIASES, "queries"];

const localeToken = (locale: string): string => locale.toLowerCase().replaceAll("-", "_");

export const productsMarketAlias = (ns: string, marketId: string, locale: string): string =>
  `${resourceName(ns, "products")}_m${marketId}_${localeToken(locale)}`;

export const physicalName = (alias: string, buildId: string): string => `${alias}${BUILD_SEPARATOR}${buildId}`;

export const parsePhysicalName = (name: string): { readonly alias: string; readonly buildId: string } | null => {
  const index = name.indexOf(BUILD_SEPARATOR);
  if (index <= 0) {
    return null;
  }
  const alias = name.slice(0, index);
  const buildId = name.slice(index + BUILD_SEPARATOR.length);
  if (buildId.length === 0 || buildId.includes(BUILD_SEPARATOR)) {
    return null;
  }
  return { alias, buildId };
};

export const isPhysicalOf = (name: string, alias: string): boolean =>
  name.startsWith(`${alias}${BUILD_SEPARATOR}`) && parsePhysicalName(name) !== null;

// per namespace, so two deployments on one shop keep their own keys
export const searchKeyDescription = (ns: string): string => `typesense-shopify:${ns}:search`;

// recommended for the admin key the developer supplies
export const adminKeyCollectionsPattern = (ns: string): string => `^${ns}_.*`;

// searchable resources and their physical collections
export const searchKeyCollectionsPattern = (ns: string): string =>
  `^${ns}_(${SEARCHABLE.join("|")})(${BUILD_SEPARATOR}.*)?$`;

export const belongsToShop = (name: string, ns: string): boolean => name.startsWith(`${ns}_`);

// only the actions this release calls. a release that calls another adds it
export const ADMIN_KEY_ACTIONS: ReadonlyArray<string> = [
  "collections:*",
  "documents:*",
  "aliases:*",
  "synonym_sets:list",
  "curation_sets:list",
  "curation_sets:upsert",
  "curation_sets:delete",
  "curation_sets/items:get",
  "curation_sets/items:upsert",
  "curation_sets/items:delete",
  "keys:create",
  "keys:delete",
  "keys:list",
  "keys:get",
  "debug:list",
];

export const SEARCH_KEY_ACTIONS: ReadonlyArray<string> = ["documents:search"];

const actionCovered = (granted: ReadonlyArray<string>, action: string): boolean => {
  const resource = action.slice(0, action.lastIndexOf(":"));
  return granted.includes("*") || granted.includes(action) || granted.includes(`${resource}:*`);
};

const collectionCovered = (patterns: ReadonlyArray<string>, name: string): boolean =>
  patterns.some((p) => {
    if (p === "*") {
      return true;
    }
    try {
      return new RegExp(`^(?:${p})$`).test(name);
    } catch {
      return p === name;
    }
  });

// a build id is a time in milliseconds, so the key is checked against a physical collection named like a real one
const SAMPLE_BUILD_ID = "1767225600000";

// what an api key lacks compared with the admin key the tool needs for this namespace and what it indexes
export const missingAdminAccess = (
  key: { readonly actions: ReadonlyArray<string>; readonly collections: ReadonlyArray<string> },
  namespace: string,
  indexed: ReadonlyArray<Alias>,
): ReadonlyArray<string> => [
  ...ADMIN_KEY_ACTIONS.filter((a) => !actionCovered(key.actions, a)),
  ...[
    ...indexed.flatMap((alias) => [
      resourceName(namespace, alias),
      physicalName(resourceName(namespace, alias), SAMPLE_BUILD_ID),
      ...(alias === "products" ? [resourceName(namespace, "removed")] : []),
    ]),
    resourceName(namespace, "meta"),
  ]
    .filter((name) => !collectionCovered(key.collections, name))
    .map((name) => `collection ${name}`),
];
