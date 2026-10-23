import {
  STOREFRONT_CONFIG_VERSION,
  type StorefrontConfig,
  type StorefrontNode,
} from "@typesense-shopify/storefront-config";
import { Result } from "better-result";
import { z } from "zod";
import type { IndexSettings } from "../domain/indexSettings";
import type { Logger } from "../lib/log";
import type { Redacted } from "../lib/redacted";
import type { ShopifyAdmin, ShopifyAdminError } from "../shopify/admin";
import type { ShopDetails } from "../shopify/shopDetails";
import type { ProductDocument } from "../sync/build/products";
import type { TypesenseCluster } from "../typesense/cluster";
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

// the fields algolia's shopify app searches, with the title weighted highest. meta.* waits for metafields, typesense
// refuses a wildcard that matches no field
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
  hits_per_page: { products: 6, collections: 3 },
};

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

export type ConfigPublishError = SearchKeysError | ShopifyAdminError | StorefrontConfigRejected;

export interface ConfigPublisher {
  publish(): Promise<Result<void, ConfigPublishError>>;
}

export interface ConfigPublisherDeps {
  readonly admin: ShopifyAdmin;
  readonly cluster: TypesenseCluster;
  readonly keys: SearchKeys;
  readonly namespace: ShopNamespace;
  readonly shopDetails: ShopDetails;
  readonly settings: Pick<IndexSettings, "collections">;
  readonly storefront: StorefrontNodes;
  readonly log: Logger;
}

export const createConfigPublisher = ({
  admin,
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
    collections: { products: resourceName(ns, "products"), collections: resourceName(ns, "collections") },
    index: { products: true, collections: settings.collections },
    show_products: true,
    presets: { autocomplete: resourceName(ns, "autocomplete") },
    query: PRODUCTS_QUERY,
    autocomplete: AUTOCOMPLETE,
  });

  const write = (ownerId: string, config: StorefrontConfig): Promise<Result<void, ConfigPublishError>> =>
    admin
      .graphql(SetConfig, {
        variables: {
          metafields: [
            { ownerId, namespace: METAFIELD_NAMESPACE, key: "config", type: "json", value: JSON.stringify(config) },
          ],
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

  return {
    publish: () =>
      Result.allAsync([keys.parent(), namespace.get(), shopDetails.get()] as const)
        .then(Result.andThenAsync(([parent, ns, shop]) => write(shop.appInstallationGid, configFor(ns, parent.value))))
        .then(Result.tap(() => log.info("storefront config published"))),
  };
};
