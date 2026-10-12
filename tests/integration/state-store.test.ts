import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createStateStore } from "@server/state/stateStore";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { TypesenseRequestError } from "@server/typesense/errors";
import { fixedNamespace } from "@server/typesense/namespace";
import { startTypesense, type TypesenseHandle } from "../support/containers";

let ts: TypesenseHandle;

const realCluster = (): TypesenseCluster =>
  createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });

// the first collection lookup fails as if the cluster were unreachable
const flakyCluster = (): TypesenseCluster => {
  const cluster = realCluster();
  let failed = false;
  return {
    ...cluster,
    request: (operation, f) => {
      if (operation !== "collections.get" || failed) {
        return cluster.request(operation, f);
      }
      failed = true;
      return Promise.resolve(
        Result.err(new TypesenseRequestError({ operation, status: null, message: "connect ECONNREFUSED" })),
      );
    },
  };
};

const storeFor = (ns: string, cluster: TypesenseCluster = realCluster()) =>
  createStateStore({ cluster, namespace: fixedNamespace(ns), now: Date.now, log: silentLogger });

beforeAll(async () => {
  ts = await startTypesense();
});

afterAll(async () => {
  await ts?.stop();
});

describe("state store", () => {
  it("creates the state collection once the cluster is reachable again", async () => {
    const store = storeFor("s880001", flakyCluster());
    const failed = await store.put("schema", "schema:products", { schemaHash: "a" });
    expect(failed.isErr() && failed.error.message).toMatch(/ECONNREFUSED/);

    expect((await store.put("schema", "schema:products", { schemaHash: "b" })).isOk()).toBe(true);
    const stored = await store.get("schema", "schema:products");
    expect(stored.isOk() && stored.value).toEqual({ schemaHash: "b" });
  });

  it("creates the state collection only once for concurrent first calls", async () => {
    const cluster = realCluster();
    let creates = 0;
    const counting: TypesenseCluster = {
      ...cluster,
      request: (operation, f) => {
        if (operation === "collections.create") {
          creates += 1;
        }
        return cluster.request(operation, f);
      },
    };
    const store = storeFor("s880002", counting);
    const names = await Promise.all(Array.from({ length: 5 }, () => store.collection()));
    expect(new Set(names.map((n) => n.unwrap()))).toEqual(new Set(["s880002_meta"]));
    expect(creates).toBe(1);
  });

  it("recreates the state collection when it disappears underneath", async () => {
    const store = storeFor("s880003");
    expect((await store.put("schema", "schema:products", { schemaHash: "a" })).isOk()).toBe(true);
    const deleted = await realCluster().request("collections.delete", (c) => c.collections("s880003_meta").delete());
    expect(deleted.isOk()).toBe(true);

    expect((await store.put("schema", "schema:products", { schemaHash: "b" })).isOk()).toBe(true);
    const entries = await store.list("schema");
    expect(entries.isOk() && entries.value.map((e) => e.data)).toEqual([{ schemaHash: "b" }]);
    const collection = await realCluster().request("collections.get", (c) => c.collections("s880003_meta").retrieve());
    expect(collection.isOk()).toBe(true);
  });

  it("lists one kind, reads a document that fails its schema as missing, and removes", async () => {
    const store = storeFor("s880004");
    await store.put("schema", "schema:products", { schemaHash: "a" });
    await store.put("schema", "schema:collections", { schemaHash: "c" });
    await store.put("webhook", "webhook:products/update", { lastReceivedAt: "2026-10-12T00:00:00Z" });
    await realCluster().request("documents.upsert", (c) =>
      c
        .collections("s880004_meta")
        .documents()
        .upsert({ id: "schema:broken", kind: "schema", data: { schemaHash: 1 }, updated_at: 1 }),
    );

    const listed = await store.list("schema");
    expect(listed.isOk() && listed.value.map((e) => e.id).toSorted()).toEqual([
      "schema:collections",
      "schema:products",
    ]);
    const broken = await store.get("schema", "schema:broken");
    expect(broken.isOk() && broken.value).toBeNull();
    const missing = await store.get("schema", "schema:nope");
    expect(missing.isOk() && missing.value).toBeNull();

    expect((await store.remove("schema:products")).isOk()).toBe(true);
    expect((await store.remove("schema:products")).isOk()).toBe(true);
    const after = await store.get("schema", "schema:products");
    expect(after.isOk() && after.value).toBeNull();
  });
});
