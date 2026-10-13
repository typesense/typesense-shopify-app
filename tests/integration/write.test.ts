import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redacted } from "@server/lib/redacted";
import { createWriter, type Writer } from "@server/sync/write";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { startTypesense, type TypesenseHandle } from "../support/containers";

let ts: TypesenseHandle;
let cluster: TypesenseCluster;
let writer: Writer;

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  writer = createWriter({
    cluster,
    settings: { documentsPerRequest: 200, timeoutSeconds: 60, retrySeconds: 0 },
    now: Date.now,
  });
  await cluster.client.collections().create({
    name: "w_products",
    fields: [
      { name: "title", type: "string" },
      { name: "price", type: "float", optional: true },
    ],
  });
});

afterAll(async () => {
  await ts?.stop();
});

describe("importing into typesense", () => {
  // coerce_or_drop drops a value only from an optional field. a required one rejects the document
  it("writes valid documents, drops a mistyped optional value and counts a rejected document", async () => {
    const report = await writer.importDocuments("w_products", [
      { id: "1", title: "shirt", price: 10 },
      { id: "2", title: "hat", price: "not a number" },
      { id: "3", price: 5 },
    ]);
    expect(report.unwrap()).toEqual({
      written: 2,
      failed: 1,
      failures: [expect.stringMatching(/^3: .*title/)],
    });
    const hat = await cluster.client.collections("w_products").documents("2").retrieve();
    expect(hat).toEqual({ id: "2", title: "hat" });
  });

  it("imports more than one request", async () => {
    const docs = Array.from({ length: 450 }, (_, i) => ({ id: `b${i}`, title: "x", price: i }));
    expect((await writer.importDocuments("w_products", docs)).unwrap()).toMatchObject({ written: 450, failed: 0 });
  });

  it("answers a missing collection with a 404 that is not retried", async () => {
    const result = await writer.importDocuments("w_missing", [{ id: "1", title: "x", price: 1 }]);
    expect(result.isErr() && result.error._tag === "TypesenseRequestError" && result.error.status).toBe(404);
  });
});
