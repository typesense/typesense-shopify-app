import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "@server/app";
import { NumericId } from "@server/domain/ids";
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

const storefrontResponses: FakeResponses = {
  typesenseBestSelling: { products: { pageInfo: page, nodes: [] } },
};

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
    const admin = fakeShopifyAdmin(responses, storefrontResponses);
    const app = createApp({
      config: testConfig(SHOP, ts),
      admin,
      fetch,
      log,
      now: Date.now,
    });

    await app.start();
    expect((await listKeys(cluster)).unwrap().map((key) => key.description)).toContain(
      `typesense-shopify:s${SHOP_ID}:search`,
    );
    await vi.waitFor(() =>
      expect(admin.calls.filter((call) => call.operation === "typesenseStorefrontConfigSet")).toHaveLength(1),
    );
    await vi.waitFor(
      async () => {
        const { resources } = (await app.status.overview()).unwrap();
        expect(resources.map((r) => [r.resource, r.lastFinished?.status, r.collection?.documents])).toEqual([
          ["products", "DONE", 4],
          ["collections", "DONE", 1],
          ["articles", undefined, undefined],
          ["pages", undefined, undefined],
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
    let answered = false;
    const { log, entries } = capturedLogger();
    const admin = fakeShopifyAdmin(
      {
        ...responses,
        // the first step reads the shop
        typesenseShopDetails: async () => {
          await held;
          answered = true;
          return shopDetailsResponse(shopifyShopId).typesenseShopDetails;
        },
      },
      storefrontResponses,
    );
    const app = createApp({ config: testConfig(SHOP, ts), admin, fetch, log, now: Date.now });

    const started = app.start();
    await vi.waitFor(() => expect(admin.calls.map((call) => call.operation)).toContain("typesenseShopDetails"));
    setTimeout(release, 100);
    await app.stop();
    expect(answered).toBe(true);
    await started;
    expect((await listKeys(cluster)).unwrap().map((key) => key.description)).not.toContain(
      `typesense-shopify:s${shopifyShopId}:search`,
    );
    expect(entries.filter((entry) => entry.level === "error").map((entry) => entry.msg)).toEqual([]);
  });

  it("runs the startup steps again after a reinstall, and publishes to the new app installation", async () => {
    const shopifyShopId = "880007003";
    let installation = "gid://shopify/AppInstallation/1";
    const { log, entries } = capturedLogger();
    const admin = fakeShopifyAdmin(
      {
        ...responses,
        typesenseShopDetails: () => ({
          ...shopDetailsResponse(shopifyShopId).typesenseShopDetails,
          currentAppInstallation: { id: installation },
        }),
      },
      storefrontResponses,
    );
    const app = createApp({ config: testConfig(SHOP, ts), admin, fetch, log, now: Date.now });
    const owners = () =>
      admin.calls
        .filter((call) => call.operation === "typesenseStorefrontConfigSet")
        .map((call) => JSON.stringify(call.variables.metafields).match(/AppInstallation\/\d+/)?.[0]);
    const built = () =>
      vi.waitFor(
        async () => {
          const { resources } = (await app.status.overview()).unwrap();
          expect(resources.map((r) => [r.resource, r.collection?.documents])).toEqual([
            ["products", 4],
            ["collections", 1],
            ["articles", undefined],
            ["pages", undefined],
          ]);
        },
        { timeout: 20_000, interval: 100 },
      );
    const searchKeys = async () =>
      (await listKeys(cluster))
        .unwrap()
        .filter((key) => key.description === `typesense-shopify:s${shopifyShopId}:search`);

    await app.start();
    await built();
    await vi.waitFor(() => expect(owners()).toEqual(["AppInstallation/1"]));

    (await app.tasks.run("lifecycle.uninstall", { shopifyShopId: NumericId.parse(shopifyShopId) })).unwrap();
    expect(await searchKeys()).toEqual([]);
    installation = "gid://shopify/AppInstallation/2";

    await app.runStartupSteps();
    await built();
    expect(await searchKeys()).toHaveLength(1);
    await vi.waitFor(() => expect(owners()).toEqual(["AppInstallation/1", "AppInstallation/2"]));
    await app.stop();
    expect(entries.filter((entry) => entry.level === "error").map((entry) => entry.msg)).toEqual([]);
  });

  it("removes the store's data only once a startup run in progress is done", async () => {
    const shopifyShopId = "880007004";
    let release: () => void = unset;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { log, entries } = capturedLogger();
    const admin = fakeShopifyAdmin(
      {
        ...responses,
        typesenseShopDetails: async () => {
          await held;
          return shopDetailsResponse(shopifyShopId).typesenseShopDetails;
        },
      },
      storefrontResponses,
    );
    const app = createApp({ config: testConfig(SHOP, ts), admin, fetch, log, now: Date.now });

    const started = app.start();
    await vi.waitFor(() => expect(admin.calls.map((call) => call.operation)).toContain("typesenseShopDetails"));
    const uninstall = app.tasks.run("lifecycle.uninstall", { shopifyShopId: NumericId.parse(shopifyShopId) });
    setTimeout(release, 100);
    (await uninstall).unwrap();
    await started;

    const collections = (await cluster.request("collections.retrieve", (c) => c.collections().retrieve())).unwrap();
    expect(collections.map((c) => c.name).filter((name) => name.startsWith(`s${shopifyShopId}_`))).toEqual([]);
    expect((await listKeys(cluster)).unwrap().map((key) => key.description)).not.toContain(
      `typesense-shopify:s${shopifyShopId}:search`,
    );
    expect(entries.filter((entry) => entry.level === "error").map((entry) => entry.step)).toEqual(["probe"]);
    await app.stop();
  });

  it("reads the indexing settings from the config file", async () => {
    const app = createApp({
      config: testConfig(SHOP, ts, { seeds: { indexing: { collections: false, pages: true } } }),
      admin: fakeShopifyAdmin(responses, storefrontResponses),
      fetch,
      log: capturedLogger().log,
      now: Date.now,
    });
    const { resources } = (await app.status.overview()).unwrap();
    expect(resources.map((r) => [r.resource, r.enabled])).toEqual([
      ["products", true],
      ["collections", false],
      ["articles", false],
      ["pages", true],
    ]);
    expect(app.actions.reindex(["collections"])).toEqual([{ resource: "collections", outcome: "disabled" }]);
    await app.stop();
  });
});
