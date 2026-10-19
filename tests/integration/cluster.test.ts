import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redacted } from "@server/lib/redacted";
import { absentOnNotFound, createCluster, ignoreNotFound, type TypesenseCluster } from "@server/typesense/cluster";
import { startTypesense, type TypesenseHandle } from "../support/containers";

let ts: TypesenseHandle;
let cluster: TypesenseCluster;

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
});

afterAll(async () => {
  await ts?.stop();
});

describe("typesense cluster", () => {
  it("returns what the client answers", async () => {
    const debug = await cluster.request("debug.retrieve", (c) => c.debug.retrieve());
    expect(debug.isOk() && debug.value.version).toMatch(/^30\./);
  });

  it("turns a rejection into an error with its operation and status", async () => {
    const missing = await cluster.request("collections.retrieve", (c) => c.collections("nope").retrieve());
    expect(missing.isErr() && missing.error).toMatchObject({ operation: "collections.retrieve", status: 404 });
    const create = () =>
      cluster.request("collections.create", (c) =>
        c.collections().create({ name: "t_conflict", fields: [{ name: "title", type: "string" }] }),
      );
    expect((await create()).isOk()).toBe(true);
    const again = await create();
    expect(again.isErr() && again.error.status).toBe(409);
  });

  it("reads a 404 as absent on a lookup and as done on a delete, and nothing else", async () => {
    const lookup = await cluster
      .request("collections.retrieve", (c) => c.collections("nope").retrieve())
      .then(absentOnNotFound);
    expect(lookup.unwrap()).toBeNull();
    const deleted = await cluster
      .request("collections.delete", (c) => c.collections("nope").delete())
      .then(ignoreNotFound);
    expect(deleted.isOk()).toBe(true);
    const unauthorized = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted("wrong") });
    const rejected = await unauthorized
      .request("collections.retrieve", (c) => c.collections("nope").retrieve())
      .then(absentOnNotFound);
    expect(rejected.isErr() && rejected.error.status).toBe(401);
  });
});
