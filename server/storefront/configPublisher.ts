import {
  CONTENT_HITS_PER_PAGE,
  STOREFRONT_CONFIG_VERSION,
  type Facet,
  type MetafieldFilter,
  type SortOrder,
  type StorefrontConfig,
  type StorefrontMetafields,
  type StorefrontNode,
} from "@typesense-shopify/storefront-config";
import { Result } from "better-result";
import { z } from "zod";
import type { IndexSettings } from "../domain/indexSettings";
import { filterField, indexedMetafields, type MetafieldDefinition } from "../domain/metafields";
import type { Logger } from "../lib/log";
import type { Redacted } from "../lib/redacted";
import type { ShopifyAdmin, ShopifyAdminError } from "../shopify/admin";
import type { Catalog } from "../shopify/catalog";
import type { ShopDetails } from "../shopify/shopDetails";
import type { ProductDocument } from "../sync/build/products";
import { metafieldFieldTypes } from "../sync/schema/products";
import { absentOnNotFound, type TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { SearchKeys, SearchKeysError } from "../typesense/keys";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { StorefrontConfigRejected } from "./errors";

export const METAFIELD_NAMESPACE = "storefront";

// sales and stock figures stay out of the responses. filters can still probe them
export const EXCLUDED_FIELDS: ReadonlyArray<string> = [
  "recently_ordered_count",
  "inventory_quantity",
  "variants_inventory_count",
  "locations_inventory",
];

// the fields algolia's shopify app searches apart from its metafields, with the title weighted highest
const PRODUCT_FIELDS: ReadonlyArray<readonly [keyof ProductDocument, number]> = [
  ["title", 8],
  ["variant_title", 6],
  ["vendor", 5],
  ["product_type", 5],
  ["tags", 4],
  ["handle", 3],
  ["sku", 3],
  ["barcode", 3],
  ["body_html_safe", 1],
];

export const PRODUCTS_QUERY: StorefrontConfig["query"] = {
  query_by: PRODUCT_FIELDS.map(([field]) => field),
  query_by_weights: PRODUCT_FIELDS.map(([, weight]) => weight),
};

export const AUTOCOMPLETE: StorefrontConfig["autocomplete"] = {
  min_chars: 1,
  hits_per_page: { products: 6, collections: 3, pages: CONTENT_HITS_PER_PAGE, articles: CONTENT_HITS_PER_PAGE },
};

// dawn and horizon both page their search results by 24. 10 values is algolia's facet limit
export const INSTANT_SEARCH: StorefrontConfig["instant_search"] = {
  hits_per_page: { products: 24 },
  default_facet_limit: 10,
};

type ProductField = keyof ProductDocument;

const fieldFacet = (name: ProductField, type: "disjunctive" | "slider"): Facet => ({ source: "field", name, type });

// lists combine their values with or, as shopify's own filters do. the slider filters the variant's price
export const FACETS: ReadonlyArray<Facet> = [
  fieldFacet("vendor", "disjunctive"),
  fieldFacet("product_type", "disjunctive"),
  fieldFacet("tags", "disjunctive"),
  fieldFacet("price", "slider"),
  { source: "option", name: "options", type: "disjunctive" },
];

const sortOrder = (key: string, field: ProductField, direction: SortOrder["direction"]): SortOrder => ({
  key,
  field,
  direction,
});

// keyed by shopify's sort_by values. a product sorts by its lowest price both ways as on shopify, and newest is the
// publish date, as in algolia's shopify app
export const SORT_ORDERS: ReadonlyArray<SortOrder> = [
  sortOrder("price-ascending", "variants_min_price", "asc"),
  sortOrder("price-descending", "variants_min_price", "desc"),
  sortOrder("created-descending", "published_at", "desc"),
];

const SetConfig = `#graphql
  mutation typesenseStorefrontConfigSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message }
    }
  }`;

const SetConfigResult = z.object({
  metafieldsSet: z.object({
    userErrors: z.array(z.object({ field: z.array(z.string()).nullable(), message: z.string() })),
  }),
});

export interface StorefrontNodes {
  readonly nodes: ReadonlyArray<StorefrontNode>;
  readonly nearestNode: StorefrontNode | undefined;
}

export type ConfigPublishError = SearchKeysError | ShopifyAdminError | TypesenseRequestError | StorefrontConfigRejected;

// a filter on a field the live index lacks, or has with another type, fails the whole search. a definition added or
// retyped since the last build waits for the rebuild, which publishes again once it swaps
export const metafieldFilters = (
  definitions: ReadonlyArray<MetafieldDefinition>,
  indexed: ReadonlyMap<string, string>,
): Readonly<Record<string, MetafieldFilter>> => {
  const declared = metafieldFieldTypes(definitions);
  return Object.fromEntries(
    indexedMetafields(definitions).flatMap((metafield) => {
      const field = filterField(metafield);
      return indexed.get(field) === declared.get(field)
        ? [[`filter.${metafield.path}`, { field, kind: metafield.kind, label: metafield.name }] as const]
        : [];
    }),
  );
};

export interface ConfigPublisher {
  publish(): Promise<Result<void, ConfigPublishError>>;
}

export interface ConfigPublisherDeps {
  readonly admin: ShopifyAdmin;
  readonly catalog: Pick<Catalog, "metafieldDefinitions">;
  readonly cluster: TypesenseCluster;
  readonly keys: SearchKeys;
  readonly namespace: ShopNamespace;
  readonly shopDetails: ShopDetails;
  readonly settings: Pick<IndexSettings, "collections" | "pages" | "articles">;
  readonly storefront: StorefrontNodes;
  readonly log: Logger;
}

export const createConfigPublisher = ({
  admin,
  catalog,
  cluster,
  keys,
  namespace,
  shopDetails,
  settings,
  storefront,
  log,
}: ConfigPublisherDeps): ConfigPublisher => {
  // an hmac of the parameters. the same parent gives the same key, and no expiry protects a key every page shows
  const scopedKey = (parent: Redacted): string =>
    cluster.client.keys().generateScopedSearchKey(parent.value(), { exclude_fields: EXCLUDED_FIELDS.join(",") });

  const configFor = (ns: string, parent: Redacted): StorefrontConfig => ({
    version: STOREFRONT_CONFIG_VERSION,
    connection: {
      nodes: storefront.nodes,
      ...(storefront.nearestNode !== undefined ? { nearest_node: storefront.nearestNode } : {}),
      search_api_key: scopedKey(parent),
    },
    collections: {
      products: resourceName(ns, "products"),
      collections: resourceName(ns, "collections"),
      pages: resourceName(ns, "pages"),
      articles: resourceName(ns, "articles"),
    },
    index: { products: true, collections: settings.collections, pages: settings.pages, articles: settings.articles },
    show_products: true,
    presets: {
      search: resourceName(ns, "search"),
      autocomplete: resourceName(ns, "autocomplete"),
      collection_page: resourceName(ns, "collection_page"),
    },
    query: PRODUCTS_QUERY,
    autocomplete: AUTOCOMPLETE,
    instant_search: INSTANT_SEARCH,
  });

  const write = (ownerId: string, values: StorefrontMetafields): Promise<Result<void, ConfigPublishError>> =>
    admin
      .graphql(SetConfig, {
        variables: {
          metafields: Object.entries(values).map(([key, value]) => ({
            ownerId,
            namespace: METAFIELD_NAMESPACE,
            key,
            type: "json",
            value: JSON.stringify(value),
          })),
        },
        schema: SetConfigResult,
      })
      .then(
        Result.andThen(({ metafieldsSet: { userErrors } }) =>
          userErrors.length === 0
            ? Result.ok(undefined)
            : Result.err(new StorefrontConfigRejected({ message: userErrors.map((e) => e.message).join("; ") })),
        ),
      );

  // each field's type, none before the first build
  const indexedFields = (ns: string): Promise<Result<ReadonlyMap<string, string>, TypesenseRequestError>> =>
    cluster
      .request("collections.retrieve", (c) => c.collections(resourceName(ns, "products")).retrieve())
      .then((result) =>
        absentOnNotFound(result).map((found) => new Map(found?.fields.map((f) => [f.name, f.type]) ?? [])),
      );

  return {
    publish: () =>
      Result.allAsync([keys.parent(), namespace.get(), shopDetails.get(), catalog.metafieldDefinitions()] as const)
        .then(
          Result.andThenAsync(([parent, ns, shop, definitions]) =>
            indexedFields(ns).then(
              Result.andThenAsync((indexed: ReadonlyMap<string, string>) =>
                write(shop.appInstallationGid, {
                  config: configFor(ns, parent.value),
                  facets: FACETS,
                  sort_orders: SORT_ORDERS,
                  metafield_filters: metafieldFilters(definitions, indexed),
                }),
              ),
            ),
          ),
        )
        .then(Result.tap(() => log.info("storefront config published"))),
  };
};
