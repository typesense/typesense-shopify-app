import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Redacted } from "@server/lib/redacted";
import { ShopifyGraphqlError } from "@server/shopify/errors";
import { createIndexer, type Indexer } from "@server/sync/indexer";
import { deleteByFilter, exportWhere } from "@server/sync/write";
import type { RefetchResource } from "@server/tasks/contracts";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { fixedNamespace } from "@server/typesense/namespace";
import { startTypesense, type TypesenseHandle } from "../support/containers";

let ts: TypesenseHandle;
let cluster: TypesenseCluster;
let indexer: Indexer;
let queued: Array<[RefetchResource, ReadonlyArray<string>]>;

const product = (id: string, productId: string, collectionIds: ReadonlyArray<string>) => ({
  id,
  product_id: productId,
  collection_ids: [...collectionIds],
});

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  indexer = createIndexer({
    cluster,
    namespace: fixedNamespace("t"),
    queueRefetch: (resource, ids) => queued.push([resource, ids]),
    now: Date.now,
  });
});

beforeEach(async () => {
  queued = [];
  for (const name of ["t_products__1", "t_products__2", "t_collections__1"]) {
    await cluster.client
      .collections(name)
      .delete()
      .catch(() => undefined);
  }
  await cluster.client.collections().create({
    name: "t_products__1",
    fields: [
      { name: "product_id", type: "string" },
      { name: "collection_ids", type: "string[]" },
    ],
  });
  await cluster.client.collections().create({ name: "t_collections__1", fields: [{ name: "title", type: "string" }] });
  await cluster.client.aliases().upsert("t_products", { collection_name: "t_products__1" });
  await cluster.client.aliases().upsert("t_collections", { collection_name: "t_collections__1" });
  await cluster.client
    .collections("t_products")
    .documents()
    .import([
      product("p1-a", "p1", ["c1"]),
      product("p1-b", "p1", ["c1"]),
      product("p2", "p2", ["c1", "c2"]),
      product("p3", "p3", []),
    ]);
  await cluster.client
    .collections("t_collections")
    .documents()
    .import([
      { id: "c1", title: "summer" },
      { id: "c2", title: "winter" },
    ]);
});

afterAll(async () => {
  await ts?.stop();
});

const productIds = async () =>
  (await cluster.client.collections<{ id: string }>("t_products").documents().search({ q: "*", per_page: 250 })).hits
    ?.map((h) => h.document.id)
    .toSorted();

describe("removing products", () => {
  it("deletes every document of the products through the alias", async () => {
    expect((await indexer.removeProducts(["p1", "p3"])).unwrap()).toBe(3);
    expect(await productIds()).toEqual(["p2"]);
  });

  it("sends nothing for no ids", async () => {
    const unreachable = createIndexer({
      cluster,
      namespace: {
        get: () =>
          Promise.resolve(
            Result.err(new ShopifyGraphqlError({ status: 503, message: "unavailable", transient: false })),
          ),
      },
      queueRefetch: () => undefined,
      now: Date.now,
    });
    expect((await unreachable.removeProducts([])).unwrap()).toBe(0);
    expect((await unreachable.removeProducts(["p1"])).isErr()).toBe(true);
  });

  it("reads a missing alias as nothing to delete", async () => {
    await cluster.client.aliases("t_products").delete();
    expect((await indexer.removeProducts(["p1"])).unwrap()).toBe(0);
  });
});

describe("removing a collection", () => {
  it("deletes the collection and queues a refetch of each product that listed it", async () => {
    expect((await indexer.removeCollection("c1")).isOk()).toBe(true);
    await expect(cluster.client.collections("t_collections").documents("c1").retrieve()).rejects.toThrow(
      "Could not find a document with id: c1",
    );
    expect(queued.map(([resource, ids]) => [resource, ids.toSorted()])).toEqual([["products", ["p1", "p2"]]]);
  });

  it("queues nothing when no product listed it", async () => {
    expect((await indexer.removeCollection("c9")).isOk()).toBe(true);
    expect(queued).toEqual([]);
  });

  it("queues nothing and fails when the products cannot be read", async () => {
    await cluster.client.collections().create({
      name: "t_products__2",
      fields: [
        { name: "product_id", type: "int64" },
        { name: "collection_ids", type: "string[]" },
      ],
    });
    await cluster.client
      .collections("t_products__2")
      .documents()
      .create({ id: "n", product_id: 1, collection_ids: ["c2"] });
    await cluster.client.aliases().upsert("t_products", { collection_name: "t_products__2" });
    const result = await indexer.removeCollection("c2");
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
    expect(queued).toEqual([]);
  });
});

describe("products in a collection", () => {
  it("lists each product once", async () => {
    expect((await indexer.productsInCollection("c1")).unwrap().toSorted()).toEqual(["p1", "p2"]);
    expect((await indexer.productsInCollection("c2")).unwrap()).toEqual(["p2"]);
  });

  it("reads a missing alias as empty", async () => {
    await cluster.client.aliases("t_products").delete();
    expect((await indexer.productsInCollection("c1")).unwrap()).toEqual([]);
  });
});

describe("exporting by filter", () => {
  it("visits every line of an export larger than one read", async () => {
    const docs = Array.from({ length: 3000 }, (_, i) => product(`big${i}`, `big${i}`, ["c3"]));
    await cluster.client.collections("t_products").documents().import(docs);
    const seen: Array<string> = [];
    const count = await exportWhere(
      cluster,
      "t_products",
      { filterBy: "collection_ids:=[`c3`]", includeFields: "product_id", schema: z.object({ product_id: z.string() }) },
      (doc) => seen.push(doc.product_id),
    );
    expect(count.unwrap()).toBe(3000);
    expect(new Set(seen).size).toBe(3000);
  });

  it("fails on a line that does not match the schema", async () => {
    const result = await exportWhere(
      cluster,
      "t_products",
      { filterBy: "product_id:=`p3`", includeFields: "product_id", schema: z.object({ title: z.string() }) },
      () => undefined,
    );
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
  });

  it("fails on a filter typesense rejects", async () => {
    const result = await exportWhere(
      cluster,
      "t_products",
      { filterBy: "missing_field:=x", includeFields: "product_id", schema: z.object({}) },
      () => undefined,
    );
    expect(result.isErr() && result.error._tag === "TypesenseRequestError" && result.error.status).toBe(400);
  });
});

describe("deleting by filter", () => {
  it("fails on a filter typesense rejects", async () => {
    const result = await deleteByFilter(cluster, "t_products", "missing_field:=x");
    expect(result.isErr() && result.error.status).toBe(400);
  });
});
