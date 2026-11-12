import { Result } from "better-result";
import { z } from "zod";
import { gidToId, isGid } from "../domain/ids";
import type { IndexSettings } from "../domain/indexSettings";
import type { Debouncer } from "../lib/debouncer";
import type { DecodeFailed } from "../lib/errors";
import type { ShopifyAdminError } from "../shopify/admin";
import type { Catalog, Refetched } from "../shopify/catalog";
import type { OnlineStoreNotFound } from "../shopify/errors";
import { metafieldSelection, type ShopifyProductInput } from "../shopify/normalize";
import type { BuildRecord, Builds } from "../state/builds";
import { isActiveBuild, stateIds } from "../state/documents";
import type { StateEntry, StateStore, StateStoreError } from "../state/stateStore";
import { ReconcileMode, type RefetchResource, SYNC_RESOURCES, type SyncResource } from "../tasks/contracts";
import { absentOnNotFound, type TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { isSeoHidden, visibilityProblems } from "./build/products";
import { resourceEnabled } from "./fullReindex";
import type { Reconcile } from "./reconcile";
import { exportWhere, filterIn } from "./write";

export interface ReconcileStatus {
  readonly mode: ReconcileMode;
  readonly lastStartedAt: string | null;
  readonly lastFinishedAt: string | null;
  readonly runningSince: string | null;
}

export interface IndexedCollection {
  // the collection the alias points at
  readonly name: string;
  readonly documents: number;
}

export interface ResourceStatus {
  readonly resource: SyncResource;
  readonly enabled: boolean;
  readonly alias: string;
  // null until a build swaps the alias
  readonly collection: IndexedCollection | null;
  readonly active: BuildRecord | null;
  readonly phase: string | null;
  readonly lastFinished: BuildRecord | null;
  readonly reconciles: ReadonlyArray<ReconcileStatus>;
  // ids waiting for the next refetch window
  readonly waiting: number;
}

export interface WebhookStatus {
  readonly topic: string;
  readonly lastReceivedAt: string;
}

export interface SyncOverview {
  readonly resources: ReadonlyArray<ResourceStatus>;
  // every kept build, newest first
  readonly builds: ReadonlyArray<BuildRecord>;
  readonly webhooks: ReadonlyArray<WebhookStatus>;
}

export const LookupDocument = z.object({
  id: z.string(),
  title: z.string(),
  variant_title: z.string().optional(),
  sku: z.string().optional(),
  price: z.number(),
  inventory_available: z.boolean(),
  position: z.number(),
  updated_at: z.number(),
});
export type LookupDocument = z.infer<typeof LookupDocument>;

const LOOKUP_FIELDS = Object.keys(LookupDocument.shape).join(",");

const IndexedProduct = z.object({ product_id: z.string() });
type IndexedProduct = z.infer<typeof IndexedProduct>;

export interface ProductLookup {
  readonly query: string;
  readonly productId: string | null;
  readonly title: string | null;
  readonly inShopify: boolean;
  // why the product is kept out of the index, empty when it belongs there
  readonly problems: ReadonlyArray<string>;
  // indexed for collection pages, left out of search
  readonly hiddenFromSearch: boolean;
  // in variant order
  readonly documents: ReadonlyArray<LookupDocument>;
}

export type OverviewError = ShopifyAdminError | TypesenseRequestError | StateStoreError;

export type LookupError = ShopifyAdminError | OnlineStoreNotFound | TypesenseRequestError | DecodeFailed;

export interface SyncStatus {
  overview(): Promise<Result<SyncOverview, OverviewError>>;
  // a product id, a product gid, a handle or a storefront path
  lookupProduct(query: string): Promise<Result<ProductLookup, LookupError>>;
}

export interface SyncStatusDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly settings: IndexSettings;
  readonly builds: Pick<Builds, "active" | "recent">;
  readonly store: Pick<StateStore, "list">;
  readonly reconcile: Pick<Reconcile, "running">;
  readonly catalog: Pick<Catalog, "productIdByHandle" | "onlineStorePublicationId" | "refetchProducts">;
  readonly debouncers: { readonly [R in RefetchResource]: Pick<Debouncer, "pending"> };
  readonly now: () => number;
}

// inventory item ids are refetched through their products
const WAITING_IN: { readonly [R in SyncResource]: ReadonlyArray<RefetchResource> } = {
  products: ["products", "inventory_items"],
  collections: ["collections"],
  articles: [],
  pages: [],
};

const WEBHOOK_PREFIX = stateIds.webhook("");

const notFound = (query: string): ProductLookup => ({
  query,
  productId: null,
  title: null,
  inShopify: false,
  problems: [],
  hiddenFromSearch: false,
  documents: [],
});

export type LookupTarget = { readonly id: string } | { readonly handle: string };

export const lookupTarget = (query: string): LookupTarget => {
  const trimmed = query.trim();
  if (isGid(trimmed)) {
    return { id: gidToId(trimmed) };
  }
  return /^[0-9]+$/.test(trimmed) ? { id: trimmed } : { handle: trimmed.replace(/^\/?products\//, "") };
};

// read from the build record alone: the export gid is recorded once the export starts,
// and the first imported batch moves the counters
export const buildPhase = (
  build: Pick<BuildRecord, "status" | "bulkOperationGid" | "docsWritten" | "docsFailed">,
): string | null => {
  if (build.status !== "RUNNING") {
    return null;
  }
  if (build.docsWritten + build.docsFailed > 0) {
    return "Writing documents";
  }
  return build.bulkOperationGid === undefined ? "Reading from Shopify" : "Exporting from Shopify";
};

// through the alias, which answers with its target's name
const indexedCollection = (
  cluster: TypesenseCluster,
  alias: string,
): Promise<Result<IndexedCollection | null, TypesenseRequestError>> =>
  cluster
    .request("collections.retrieve", (c) => c.collections(alias).retrieve())
    .then((result) =>
      absentOnNotFound(result).map((found) =>
        found === null ? null : { name: found.name, documents: found.num_documents },
      ),
    );

export const createSyncStatus = ({
  cluster,
  namespace,
  settings,
  builds,
  store,
  reconcile,
  catalog,
  debouncers,
  now,
}: SyncStatusDeps): SyncStatus => {
  const reconcileStatus = (
    resource: SyncResource,
    bookmarks: ReadonlyArray<StateEntry<"reconcile">>,
  ): ReadonlyArray<ReconcileStatus> =>
    ReconcileMode.options.map((mode) => {
      const id = stateIds.reconcile(resource, mode);
      const bookmark = bookmarks.find((entry) => entry.id === id)?.data;
      return {
        mode,
        lastStartedAt: bookmark?.lastStartedAt ?? null,
        lastFinishedAt: bookmark?.lastFinishedAt ?? null,
        runningSince: reconcile.running().find((r) => r.resource === resource && r.mode === mode)?.startedAt ?? null,
      };
    });

  const resourceStatus = (
    resource: SyncResource,
    alias: string,
    collection: IndexedCollection | null,
    recent: ReadonlyArray<BuildRecord>,
    bookmarks: ReadonlyArray<StateEntry<"reconcile">>,
  ): ResourceStatus => {
    const active = builds.active().find((b) => b.resource === resource) ?? null;
    return {
      resource,
      enabled: resourceEnabled(settings, resource),
      alias,
      collection,
      active,
      phase: active === null ? null : buildPhase(active),
      lastFinished: recent.find((b) => b.resource === resource && !isActiveBuild(b.status)) ?? null,
      reconciles: reconcileStatus(resource, bookmarks),
      waiting: WAITING_IN[resource].reduce((sum, r) => sum + debouncers[r].pending(), 0),
    };
  };

  const indexed = (ns: string) =>
    Result.allAsync(
      SYNC_RESOURCES.map((resource) => {
        const alias = resourceName(ns, resource);
        return indexedCollection(cluster, alias).then(Result.map((collection) => ({ resource, alias, collection })));
      }),
    );

  const read = (ns: string) =>
    Result.allAsync([indexed(ns), builds.recent(), store.list("reconcile"), store.list("webhook")] as const).then(
      Result.map(([collections, recent, bookmarks, webhooks]): SyncOverview => ({
        resources: collections.map(({ resource, alias, collection }) =>
          resourceStatus(resource, alias, collection, recent, bookmarks),
        ),
        builds: recent,
        webhooks: webhooks
          .map((entry) => ({ topic: entry.id.slice(WEBHOOK_PREFIX.length), lastReceivedAt: entry.data.lastReceivedAt }))
          .toSorted((a, b) => a.topic.localeCompare(b.topic)),
      })),
    );

  // null when the product is deleted. visibility reads no metafield
  const shopifyProduct = (
    productId: string,
  ): Promise<Result<ShopifyProductInput | null, ShopifyAdminError | OnlineStoreNotFound>> =>
    catalog
      .onlineStorePublicationId()
      .then(
        Result.andThenAsync((publicationId: string) =>
          catalog.refetchProducts(publicationId, [productId], metafieldSelection([])),
        ),
      )
      .then(Result.map((refetched: ReadonlyArray<Refetched<ShopifyProductInput>>) => refetched[0]?.input ?? null));

  const exportProducts = <S extends z.ZodType>(
    filterBy: string,
    includeFields: string,
    schema: S,
  ): Promise<Result<ReadonlyArray<z.output<S>>, LookupError>> =>
    namespace.get().then(
      Result.andThenAsync(async (ns: string) => {
        const documents: Array<z.output<S>> = [];
        const exported = await exportWhere(
          cluster,
          resourceName(ns, "products"),
          { filterBy, includeFields, schema },
          (doc) => {
            documents.push(doc);
          },
        );
        return exported.map(() => documents);
      }),
    );

  const indexedDocuments = (productId: string) =>
    exportProducts(filterIn("product_id", [productId]), LOOKUP_FIELDS, LookupDocument).then(
      Result.map((documents: ReadonlyArray<LookupDocument>) => documents.toSorted((a, b) => a.position - b.position)),
    );

  // a product deleted or renamed in shopify can still be indexed under the handle
  const indexedProductId = (handle: string) =>
    exportProducts(filterIn("handle", [handle]), "product_id", IndexedProduct).then(
      Result.map((documents: ReadonlyArray<IndexedProduct>) => documents[0]?.product_id ?? null),
    );

  const productIdOf = (target: LookupTarget): Promise<Result<string | null, LookupError>> =>
    "id" in target
      ? Promise.resolve(Result.ok(target.id))
      : catalog
          .productIdByHandle(target.handle)
          .then(
            Result.andThenAsync((id: string | null) =>
              id === null ? indexedProductId(target.handle) : Promise.resolve(Result.ok(id)),
            ),
          );

  const inspect = (query: string, productId: string) =>
    Result.allAsync([shopifyProduct(productId), indexedDocuments(productId)] as const).then(
      Result.map(([input, documents]): ProductLookup => ({
        query,
        productId,
        title: input?.title ?? null,
        inShopify: input !== null,
        problems: input === null ? [] : visibilityProblems(input, settings, now()),
        hiddenFromSearch: input !== null && isSeoHidden(input.seoHidden),
        documents,
      })),
    );

  return {
    overview: () => namespace.get().then(Result.andThenAsync(read)),
    lookupProduct: (query) =>
      productIdOf(lookupTarget(query)).then(
        Result.andThenAsync((id: string | null) =>
          id === null ? Promise.resolve(Result.ok(notFound(query))) : inspect(query, id),
        ),
      ),
  };
};
