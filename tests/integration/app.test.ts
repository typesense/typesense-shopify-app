import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "@server/app";
import { NumericId } from "@server/domain/ids";
import { Redacted } from "@server/lib/redacted";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { listKeys } from "@server/typesense/keys";
import { capturedLogger, testConfig } from "../support/app";
import {
  collectionLine,
  type JsonlServer,
  productLine,
  startJsonlServer,
  syntheticProductsJsonl,
  variantLine,
} from "../support/bulk";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { notInstalled } from "../support/tasks";

const SHOP_ID = "880007001";
const SHOP = "app-test.myshopify.com";
const page = { hasNextPage: false, endCursor: null };

let ts: TypesenseHandle;
let files: JsonlServer;
let cluster: TypesenseCluster;

const operations = new Map<string, string>();

const unset = () => undefined;

const lines = (records: ReadonlyArray<unknown>) => records.map((r) => JSON.stringify(r) + "\n").join("");

// the store's metafield definitions, as the admin api lists them for each owner type
let definitions: ReadonlyArray<Record<string, unknown> & { readonly ownerType: string }> = [];

const storefrontResponses: FakeResponses = {
  typesenseBestSelling: { products: { pageInfo: page, nodes: [] } },
};

const responses: FakeResponses = {
  ...shopDetailsResponse(SHOP_ID),
  typesenseMetafieldDefinitions: (variables: Record<string, unknown>) => ({
    metafieldDefinitions: {
      pageInfo: page,
      nodes: definitions.filter((d) => d.ownerType === variables.ownerType).map(({ ownerType: _, ...node }) => node),
    },
  }),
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
    let installation: string | null = "gid://shopify/AppInstallation/1";
    const { log, entries } = capturedLogger();
    const admin = fakeShopifyAdmin(
      {
        ...responses,
        typesenseShopDetails: () =>
          installation === null
            ? notInstalled()
            : {
                ...shopDetailsResponse(shopifyShopId).typesenseShopDetails,
                currentAppInstallation: { id: installation },
              },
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
    // the startup steps publish, and the products build publishes again once it swaps
    await vi.waitFor(() => expect(owners()).toEqual(["AppInstallation/1", "AppInstallation/1"]));

    installation = null;
    const uninstall = () => app.tasks.run("lifecycle.uninstall", { shopifyShopId: NumericId.parse(shopifyShopId) });
    (await uninstall()).unwrap();
    expect(await searchKeys()).toEqual([]);
    installation = "gid://shopify/AppInstallation/2";

    await app.runStartupSteps();
    await built();
    expect(await searchKeys()).toHaveLength(1);
    await vi.waitFor(() =>
      expect(owners()).toEqual(["AppInstallation/1", "AppInstallation/1", "AppInstallation/2", "AppInstallation/2"]),
    );
    // shopify sends the first uninstall again
    (await uninstall()).unwrap();
    expect(await searchKeys()).toHaveLength(1);
    await built();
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
    let reads = 0;
    const admin = fakeShopifyAdmin(
      {
        ...responses,
        // the start reads the shop, and the uninstall finds the app gone
        typesenseShopDetails: async () => {
          reads += 1;
          if (reads > 1) {
            return notInstalled();
          }
          await held;
          return shopDetailsResponse(shopifyShopId).typesenseShopDetails;
        },
      },
      storefrontResponses,
    );
    // configured, the namespace needs no shop details, which fail once the uninstall finds the app gone
    const config = testConfig(SHOP, ts, { namespace: `s${shopifyShopId}` });
    const app = createApp({ config, admin, fetch, log, now: Date.now });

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

  it("rebuilds products with a new metafield definition's field and publishes its filter once the rebuild swaps", async () => {
    const shopifyShopId = "880007006";
    const admin = fakeShopifyAdmin({ ...responses, ...shopDetailsResponse(shopifyShopId) }, storefrontResponses);
    const { log, entries } = capturedLogger();
    const app = createApp({ config: testConfig(SHOP, ts), admin, fetch, log, now: Date.now });
    const publishes = () => admin.calls.filter((call) => call.operation === "typesenseStorefrontConfigSet");
    const published = () => publishes().length;
    const filtersPublished = () =>
      publishes().map((call) => {
        const metafields = Array.isArray(call.variables.metafields) ? call.variables.metafields : [];
        const filters = metafields.find((m: { key?: unknown }) => m.key === "metafield_filters");
        return JSON.parse(String(filters?.value ?? "null"));
      });
    const alias = `s${shopifyShopId}_products`;
    const built = async () => (await app.status.overview()).unwrap().resources[0]?.lastFinished?.status;
    try {
      await app.start();
      await vi.waitFor(async () => expect(await built()).toBe("DONE"), { timeout: 20_000, interval: 100 });
      await vi.waitFor(() => expect(published()).toBe(2));
      expect(filtersPublished()).toEqual([{}, {}]);

      definitions = [
        {
          ownerType: "PRODUCT",
          namespace: "custom",
          key: "material",
          name: "Material",
          type: { name: "single_line_text_field" },
          validations: [],
        },
      ];
      files.set("products", lines([{ ...productLine(1), mf0: { value: "Cotton" } }, variantLine(1, 1)]));
      const body = JSON.stringify({ namespace: "custom", key: "material", owner_type: "Product" });
      const checks = () => entries.filter((e) => e.msg === "task finished" && e.task === "sync.definitions").length;
      const checkedBefore = checks();
      // an app creating a definition and changing it at once, and the delete of another
      for (const [topic, webhookId] of [
        ["METAFIELD_DEFINITIONS_CREATE", "d1"],
        ["METAFIELD_DEFINITIONS_UPDATE", "d2"],
        ["METAFIELD_DEFINITIONS_DELETE", "d3"],
      ] as const) {
        expect((await app.webhooks.receive({ topic, webhookId, body })).unwrap()).toBe("handled");
      }

      await vi.waitFor(
        async () => {
          const fields = (await cluster.client.collections(alias).retrieve()).fields.map((f) => f.name);
          expect(fields).toContain("p.m.custom.material");
          const docs = (await cluster.client.collections(alias).documents().export()).split("\n");
          expect(docs.map((line) => JSON.parse(line).p)).toEqual([{ m: { custom: { material: ["Cotton"] } } }]);
        },
        { timeout: 20_000, interval: 100 },
      );
      await vi.waitFor(() =>
        expect(filtersPublished().at(-1)).toEqual({
          "filter.p.m.custom.material": { field: "p.m.custom.material", kind: "text", label: "Material" },
        }),
      );
      // one check for the three deliveries, and one after the rebuild swaps
      expect(checks() - checkedBefore).toBe(2);
    } finally {
      definitions = [];
      files.set("products", syntheticProductsJsonl({ products: 2, variantsPerProduct: 2 }));
      await app.stop();
    }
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
