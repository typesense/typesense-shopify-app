import { Result } from "better-result";
import { z } from "zod";
import type { Node } from "@server/domain/connection";
import { createLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { type BuildState, type RefetchState, stateIds } from "@server/state/documents";
import { createStateStore, type StateStoreError } from "@server/state/stateStore";
import { searchable } from "@server/sync/fullReindex";
import { exportWhere, filterIn } from "@server/sync/write";
import { absentOnNotFound, createCluster } from "@server/typesense/cluster";
import type { TypesenseRequestError } from "@server/typesense/errors";
import { fixedNamespace } from "@server/typesense/namespace";
import { resourceName } from "@server/typesense/naming";
import type { DecodeFailed } from "@server/lib/errors";
import type { ReconcileMode, SyncResource } from "@server/tasks/contracts";

export const ContentDoc = z.object({ id: z.string(), title: z.string() });
export type ContentDoc = z.infer<typeof ContentDoc>;

export type ContentResource = "articles" | "pages";

export const ProductDoc = z.object({
  id: z.string(),
  product_id: z.string(),
  title: z.string(),
  inventory_quantity: z.number(),
  inventory_available: z.boolean(),
  product_available: z.boolean(),
  seo_hidden: z.boolean(),
});
export type ProductDoc = z.infer<typeof ProductDoc>;

const RankedDoc = z.object({ product_id: z.string(), best_selling_rank: z.number().optional() });

// the metafield fields, as far as the products schema declares them
export const MetafieldDoc = z.object({ id: z.string(), p: z.unknown().optional(), v: z.unknown().optional() });
export type MetafieldDoc = z.infer<typeof MetafieldDoc>;

export interface LatestBuild extends BuildState {
  readonly buildId: string;
}

export interface TypesenseIndex {
  readonly namespace: string;
  readonly productsAlias: string;
  readonly metaCollection: string;
  healthy(): Promise<Result<boolean, TypesenseRequestError>>;
  // the products alias and the meta collection, both made by the app's first start
  built(): Promise<Result<boolean, TypesenseRequestError>>;
  productDocs(productId: string): Promise<Result<ReadonlyArray<ProductDoc>, TypesenseRequestError | DecodeFailed>>;
  metafieldDocs(productId: string): Promise<Result<ReadonlyArray<MetafieldDoc>, TypesenseRequestError | DecodeFailed>>;
  // the field names of the collection the products alias points at
  productFields(): Promise<Result<ReadonlyArray<string>, TypesenseRequestError>>;
  // each product's rank as its variants carry it, null when they carry none
  bestSellingRanks(
    productIds: ReadonlyArray<string>,
  ): Promise<Result<ReadonlyMap<string, number | null>, TypesenseRequestError | DecodeFailed>>;
  setBestSellingRanks(ranks: ReadonlyMap<string, number>): Promise<Result<void, TypesenseRequestError>>;
  refetchRecord(): Promise<Result<RefetchState | null, StateStoreError>>;
  // when the last finished run of a resource and mode started, null before the first
  reconcileStartedAt(resource: SyncResource, mode: ReconcileMode): Promise<Result<string | null, StateStoreError>>;
  latestBuild(resource: string): Promise<Result<LatestBuild | null, StateStoreError>>;
  contentDocs(
    resource: ContentResource,
    ids: ReadonlyArray<string>,
  ): Promise<Result<ReadonlyArray<ContentDoc>, TypesenseRequestError | DecodeFailed>>;
  // documents as the app would have written them on an earlier run
  seedContent(
    resource: ContentResource,
    docs: ReadonlyArray<Record<string, unknown>>,
  ): Promise<Result<void, TypesenseRequestError>>;
}

// what the app wrote to the cluster, read the way the app reads it
export const readIndex = (nodes: ReadonlyArray<Node>, apiKey: string, namespace: string): TypesenseIndex => {
  const cluster = createCluster({ nodes, nearestNode: null, apiKey: new Redacted(apiKey) });
  const store = createStateStore({
    cluster,
    namespace: fixedNamespace(namespace),
    now: Date.now,
    log: createLogger({ level: "warn", now: Date.now }),
  });
  const productsAlias = resourceName(namespace, "products");
  const metaCollection = resourceName(namespace, "meta");

  const productDocs: TypesenseIndex["productDocs"] = async (productId) => {
    const docs: Array<ProductDoc> = [];
    const read = await exportWhere(
      cluster,
      productsAlias,
      {
        filterBy: filterIn("product_id", [productId]),
        includeFields: "id,product_id,title,inventory_quantity,inventory_available,product_available,seo_hidden",
        schema: ProductDoc,
      },
      (doc) => {
        docs.push(doc);
      },
    );
    return read.map(() => docs.toSorted((a, b) => a.id.localeCompare(b.id)));
  };

  const metafieldDocs: TypesenseIndex["metafieldDocs"] = async (productId) => {
    const docs: Array<MetafieldDoc> = [];
    const read = await exportWhere(
      cluster,
      productsAlias,
      { filterBy: filterIn("product_id", [productId]), includeFields: "id,p,v", schema: MetafieldDoc },
      (doc) => {
        docs.push(doc);
      },
    );
    return read.map(() => docs.toSorted((a, b) => a.id.localeCompare(b.id)));
  };

  return {
    namespace,
    productsAlias,
    metaCollection,
    metafieldDocs,
    productFields: () =>
      cluster
        .request("collections.retrieve", (c) => c.collections(productsAlias).retrieve())
        .then(Result.map((collection) => collection.fields.map((f) => f.name))),
    healthy: () => cluster.request("health.retrieve", (c) => c.health.retrieve()).then(Result.map((h) => h.ok)),
    built: async () => {
      const alias = await searchable(cluster, productsAlias);
      if (alias.isErr() || !alias.value) {
        return alias;
      }
      const meta = await cluster.request("collections.retrieve", (c) => c.collections(metaCollection).retrieve());
      return absentOnNotFound(meta).map((found) => found !== null);
    },
    productDocs,
    bestSellingRanks: async (productIds) => {
      const ranks = new Map<string, number | null>();
      const read = await exportWhere(
        cluster,
        productsAlias,
        {
          filterBy: filterIn("product_id", productIds),
          includeFields: "product_id,best_selling_rank",
          schema: RankedDoc,
        },
        (doc) => {
          ranks.set(doc.product_id, doc.best_selling_rank ?? null);
        },
      );
      return read.map(() => ranks);
    },
    setBestSellingRanks: async (ranks) => {
      for (const [productId, rank] of ranks) {
        const updated = await cluster.request("collections.documents.update", (c) =>
          c
            .collections(productsAlias)
            .documents()
            .update({ best_selling_rank: rank }, { filter_by: filterIn("product_id", [productId]) }),
        );
        if (updated.isErr()) {
          return updated;
        }
      }
      return Result.ok(undefined);
    },
    refetchRecord: () => store.get("refetch", stateIds.refetch("products")),
    reconcileStartedAt: (resource, mode) =>
      store
        .get("reconcile", stateIds.reconcile(resource, mode))
        .then(Result.map((state) => state?.lastStartedAt ?? null)),
    // build ids are start times in milliseconds
    latestBuild: (resource) =>
      store.list("build").then(
        Result.map((entries) =>
          entries
            .filter(({ id }) => id.startsWith(`build:${resource}:`))
            .map(({ id, data }): LatestBuild => ({ ...data, buildId: id.slice(id.lastIndexOf(":") + 1) }))
            .reduce<LatestBuild | null>(
              (newest, build) => (newest === null || Number(build.buildId) > Number(newest.buildId) ? build : newest),
              null,
            ),
        ),
      ),
    contentDocs: async (resource, ids) => {
      const docs: Array<ContentDoc> = [];
      const read = await exportWhere(
        cluster,
        resourceName(namespace, resource),
        { filterBy: filterIn("id", ids), includeFields: "id,title", schema: ContentDoc },
        (doc) => {
          docs.push(doc);
        },
      );
      return read.map(() => docs.toSorted((a, b) => a.id.localeCompare(b.id)));
    },
    seedContent: (resource, docs) =>
      cluster
        .request("collections.documents.import", (c) =>
          c
            .collections(resourceName(namespace, resource))
            .documents()
            .import([...docs], { action: "upsert" }),
        )
        .then(Result.map(() => undefined)),
  };
};
