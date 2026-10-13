import { Result } from "better-result";
import { z } from "zod";
import type { DecodeFailed } from "../lib/errors";
import type { ShopifyAdminError } from "../shopify/admin";
import type { RefetchResource } from "../tasks/contracts";
import type { TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { deleteByFilter, exportWhere, filterIn } from "./write";

export type IndexerError = TypesenseRequestError | DecodeFailed | ShopifyAdminError;

export type QueueRefetch = (resource: RefetchResource, ids: ReadonlyArray<string>) => void;

export interface Indexer {
  removeProducts(productIds: ReadonlyArray<string>): Promise<Result<number, IndexerError>>;
  removeCollection(collectionId: string): Promise<Result<void, IndexerError>>;
  productsInCollection(collectionId: string): Promise<Result<ReadonlyArray<string>, IndexerError>>;
}

export interface IndexerDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly queueRefetch: QueueRefetch;
}

const ProductIdOnly = z.object({ product_id: z.string() });

export const createIndexer = ({ cluster, namespace, queueRefetch }: IndexerDeps): Indexer => {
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
    // refetch passes the products each batch lost, usually none
    removeProducts: async (productIds) =>
      productIds.length === 0
        ? Result.ok(0)
        : alias("products").then(
            Result.andThenAsync((products) => deleteByFilter(cluster, products, filterIn("product_id", productIds))),
          ),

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
