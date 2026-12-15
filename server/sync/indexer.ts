import { Result } from "better-result";
import { z } from "zod";
import type { DecodeFailed } from "../lib/errors";
import type { ShopifyAdminError } from "../shopify/admin";
import type { RefetchResource } from "../tasks/contracts";
import type { TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { recordRemoved } from "./removedProducts";
import { deleteByFilter, exportWhere, filterIn } from "./write";

export type IndexerError = TypesenseRequestError | DecodeFailed | ShopifyAdminError;

export type QueueRefetch = (resource: RefetchResource, ids: ReadonlyArray<string>) => void;

export interface Indexer {
  // hiddenAt holds the newest updatedAt in seconds a refetch saw of each product it removes. the record of removed
  // products keeps it, and for a products/delete the time of the call
  removeProducts(
    productIds: ReadonlyArray<string>,
    hiddenAt?: ReadonlyMap<string, number>,
  ): Promise<Result<number, IndexerError>>;
  removeCollection(collectionId: string): Promise<Result<void, IndexerError>>;
  productsInCollection(collectionId: string): Promise<Result<ReadonlyArray<string>, IndexerError>>;
}

export interface IndexerDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly queueRefetch: QueueRefetch;
  readonly now: () => number;
}

const ProductIdOnly = z.object({ product_id: z.string() });

const NOT_HIDDEN: ReadonlyMap<string, number> = new Map();

export const createIndexer = ({ cluster, namespace, queueRefetch, now }: IndexerDeps): Indexer => {
  const alias = (resource: "products" | "collections") =>
    namespace.get().then(Result.map((ns) => resourceName(ns, resource)));

  const productsInCollection: Indexer["productsInCollection"] = async (collectionId) => {
    const ids = new Set<string>();
    const read = await alias("products").then(
      Result.andThenAsync((products) =>
        exportWhere(
          cluster,
          products,
          { filterBy: filterIn("collection_ids", [collectionId]), includeFields: "product_id", schema: ProductIdOnly },
          (doc) => ids.add(doc.product_id),
        ),
      ),
    );
    return read.map(() => [...ids]);
  };

  return {
    // refetch passes the products each batch lost, usually none. the record is written first, and a refetch that finds
    // the documents gone finds it
    removeProducts: async (productIds, hiddenAt = NOT_HIDDEN) => {
      if (productIds.length === 0) {
        return Result.ok(0);
      }
      const ns = await namespace.get();
      if (ns.isErr()) {
        return ns;
      }
      const learnedAt = Math.floor(now() / 1000);
      const recorded = await recordRemoved(
        cluster,
        resourceName(ns.value, "removed"),
        new Map(productIds.map((id) => [id, hiddenAt.get(id) ?? learnedAt])),
      );
      if (recorded.isErr()) {
        return recorded;
      }
      return deleteByFilter(cluster, resourceName(ns.value, "products"), filterIn("product_id", productIds));
    },

    // array fields cannot be patched by filter. the products that listed the collection are refetched instead
    removeCollection: (collectionId) =>
      alias("collections")
        .then(
          Result.andThenAsync((collections) => deleteByFilter(cluster, collections, filterIn("id", [collectionId]))),
        )
        .then(Result.andThenAsync(() => productsInCollection(collectionId)))
        .then(
          Result.map((products) => {
            if (products.length > 0) {
              queueRefetch("products", products);
            }
          }),
        ),

    productsInCollection,
  };
};
