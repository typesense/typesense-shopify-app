import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "@server/app";
import { Redacted } from "@server/lib/redacted";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { listKeys } from "@server/typesense/keys";
import { capturedLogger, testConfig } from "../support/app";
import { collectionLine, type JsonlServer, startJsonlServer, syntheticProductsJsonl } from "../support/bulk";
import { startTypesense, type TypesenseHandle } from "../support/containers";

const SHOP_ID = "880007001";
const SHOP = "app-test.myshopify.com";
const page = { hasNextPage: false, endCursor: null };

let ts: TypesenseHandle;
let files: JsonlServer;
let cluster: TypesenseCluster;

const operations = new Map<string, string>();

const unset = () => undefined;

const lines = (records: ReadonlyArray<unknown>) => records.map((r) => JSON.stringify(r) + "\n").join("");

const responses: FakeResponses = {
  ...shopDetailsResponse(SHOP_ID),
  typesensePublications: {
    publications: {
      pageInfo: page,
      nodes: [{ id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } }],
    },
  },
  typesenseCollectionProducts: { collection: { sortOrder: "MANUAL", products: { pageInfo: page, nodes: [] } } },
  typesenseProductIds: { products: { pageInfo: page, nodes: [] } },
  typesenseCollectionIds: { collections: { pageInfo: page, nodes: [] } },
  typesenseBulkRunning: { bulkOperations: { nodes: [] } },
  typesenseStorefrontConfigSet: { metafieldsSet: { userErrors: [] } },
  typesenseBulkRun: (variables: Record<string, unknown>) => {
    const kind = String(variables.query).includes("products {") ? "products" : "collections";
    const gid = `gid://shopify/BulkOperation/${operations.size + 1}`;
    operations.set(gid, kind);
    return { bulkOperationRunQuery: { bulkOperation: { id: gid, status: "CREATED" }, userErrors: [] } };
  },
  typesenseBulkStatus: (variables: Record<string, unknown>) => ({
    bulkOperation: {
      status: "COMPLETED",
      errorCode: null,
      objectCount: "0",
      url: files.url(operations.get(String(variables.id)) ?? "missing"),
    },
  }),
};

beforeAll(async () => {
  [ts, files] = await Promise.all([startTypesense(), startJsonlServer()]);
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  files.set("products", syntheticProductsJsonl({ products: 2, variantsPerProduct: 2 }));
  files.set("collections", lines([collectionLine("501", "winter", "MANUAL", 2)]));
});

afterAll(async () => {
  await Promise.all([ts?.stop(), files?.close()]);
});

describe("app", () => {
  it("mints the search key, publishes the storefront config and builds each missing alias at start, and starts nothing once stopped", async () => {
    const { log, entries } = capturedLogger();
    const admin = fakeShopifyAdmin(responses);
    const app = createApp({
      config: testConfig(SHOP, ts),
      admin,
      fetch,
      log,
      now: Date.now,
    });

    await app.start();
    expect((await listKeys(cluster)).unwrap().map((key) => key.description)).toContain(`shop:${SHOP_ID}:search`);
    await vi.waitFor(() =>
      expect(admin.calls.filter((call) => call.operation === "typesenseStorefrontConfigSet")).toHaveLength(1),
    );
    await vi.waitFor(
      async () => {
        const { resources } = (await app.status.overview()).unwrap();
        expect(resources.map((r) => [r.resource, r.lastFinished?.status, r.collection?.documents])).toEqual([
          ["products", "DONE", 4],
          ["collections", "DONE", 1],
        ]);
      },
      { timeout: 20_000, interval: 100 },
    );

    await app.stop();
    const refused = await app.tasks.run("connection.probe", {});
    expect(refused.isErr() && refused.error.message).toBe("not started, tasks are stopped");
    expect(entries.filter((entry) => entry.level === "error").map((entry) => entry.msg)).toEqual([]);
  });

  it("waits for the startup step it stops during, and runs none after it", async () => {
    const shopifyShopId = "880007002";
    let release: () => void = unset;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { log, entries } = capturedLogger();
    const app = createApp({
      config: testConfig(SHOP, ts),
      admin: fakeShopifyAdmin({
        ...responses,
        // the search key waits for the shop's id
        typesenseShopDetails: async () => {
          await held;
          return shopDetailsResponse(shopifyShopId).typesenseShopDetails;
        },
      }),
      fetch,
      log,
      now: Date.now,
    });

    const started = app.start();
    setTimeout(release, 100);
    await app.stop();
    expect((await listKeys(cluster)).unwrap().map((key) => key.description)).toContain(`shop:${shopifyShopId}:search`);
    await started;
    expect(entries.filter((entry) => entry.level === "error").map((entry) => entry.msg)).toEqual([]);
  });

  it("reads the indexing settings from the config file", async () => {
    const app = createApp({
      config: testConfig(SHOP, ts, { seeds: { indexing: { collections: false } } }),
      admin: fakeShopifyAdmin(responses),
      fetch,
      log: capturedLogger().log,
      now: Date.now,
    });
    const { resources } = (await app.status.overview()).unwrap();
    expect(resources.map((r) => [r.resource, r.enabled])).toEqual([
      ["products", true],
      ["collections", false],
    ]);
    expect(app.actions.reindex(["collections"])).toEqual([{ resource: "collections", outcome: "disabled" }]);
    await app.stop();
  });
});
