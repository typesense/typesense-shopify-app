import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createCatalog } from "@server/shopify/catalog";
import { type FakeResponses, fakeShopifyAdmin } from "@server/shopify/fakeAdmin";
import { createBuilds } from "@server/state/builds";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { schemaFor } from "@server/sync/fullReindex";
import type { ReconcileRunning } from "@server/sync/reconcile";
import { createSyncStatus } from "@server/sync/status";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { fixedNamespace } from "@server/typesense/namespace";
import { startTypesense, type TypesenseHandle } from "../support/containers";

const draft: { readonly id: string; readonly handle: string } = JSON.parse(
  readFileSync(new URL("../fixtures/products/draft.json", import.meta.url), "utf8"),
);

const page = { hasNextPage: false, endCursor: null };

const numeric = (gid: unknown) => String(gid).split("/").pop() ?? "";

// products in shopify by id
const shop = new Map<string, unknown>([["1001", draft]]);

const responses: FakeResponses = {
  typesenseMetafieldDefinitions: { metafieldDefinitions: { pageInfo: page, nodes: [] } },
  typesensePublications: {
    publications: {
      pageInfo: page,
      nodes: [{ id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } }],
    },
  },
  typesenseProductByHandle: (variables: Record<string, unknown>) => ({
    productByIdentifier: variables.handle === draft.handle ? { id: draft.id } : null,
  }),
  typesenseProductsRefetch: (variables: Record<string, unknown>) => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => shop.get(numeric(gid)) ?? null),
  }),
};

const storedVariant = (id: string, productId: string, extra: Record<string, unknown> = {}) => ({
  id,
  product_id: productId,
  title: "Alpine Jacket",
  handle: `p-${productId}`,
  product_type: "",
  vendor: "",
  tags: [],
  body_html_safe: "",
  price: 1,
  price_range: "0:10",
  variants_count: 1,
  variants_min_price: 1,
  variants_max_price: 1,
  options: {},
  option_names: [],
  requires_shipping: true,
  taxable: true,
  inventory_quantity: 0,
  inventory_policy: "deny",
  inventory_available: false,
  product_available: false,
  seo_hidden: false,
  variants_inventory_count: 0,
  position: 1,
  created_at: 0,
  product_created_at: 0,
  updated_at: 0,
  popularity: 0,
  recently_ordered_count: 0,
  ...extra,
});

let ts: TypesenseHandle;
let cluster: TypesenseCluster;
let shops = 0;

interface Options {
  readonly running?: ReadonlyArray<ReconcileRunning>;
  readonly settings?: Partial<IndexSettings>;
}

// a namespace of its own with a products build of three variants and no collections build
const setup = async ({ running = [], settings = {} }: Options = {}) => {
  shops += 1;
  const ns = `s88000${shops}`;
  const physical = `${ns}_products__1`;
  await cluster.client
    .collections()
    .create(schemaFor("products", physical, defaultIndexSettings, { primaryLocale: "en", metafields: [] }));
  await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: physical });
  await cluster.client
    .collections(physical)
    .documents()
    .import(
      [
        storedVariant("2002", "1001", { position: 2, variant_title: "Large", sku: "AJ-L" }),
        storedVariant("2001", "1001", { position: 1, variant_title: null }),
        storedVariant("3001", "1002", { title: "Deleted in Shopify" }),
      ],
      { action: "upsert" },
    );
  const admin = fakeShopifyAdmin(responses);
  const namespace = fixedNamespace(ns);
  const store = createStateStore({ cluster, namespace, now: Date.now, log: silentLogger });
  const builds = createBuilds({ store, now: Date.now });
  const status = createSyncStatus({
    cluster,
    namespace,
    settings: { ...defaultIndexSettings, ...settings },
    builds,
    store,
    reconcile: { running: () => running },
    catalog: createCatalog({ admin, settings: { idsPerRequest: 50 } }),
    debouncers: {
      products: { pending: () => 2 },
      collections: { pending: () => 1 },
      inventory_items: { pending: () => 3 },
    },
    now: Date.now,
  });
  const calls = (operation: string) => admin.calls.filter((c) => c.operation === operation);
  return { ns, status, store, builds, calls };
};

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
});

afterAll(async () => {
  await ts?.stop();
});

describe("overview", () => {
  it("reads each resource through its alias before anything ran", async () => {
    const { ns, status } = await setup();
    const overview = (await status.overview()).unwrap();
    expect(overview).toEqual({
      resources: [
        {
          resource: "products",
          enabled: true,
          alias: `${ns}_products`,
          collection: { name: `${ns}_products__1`, documents: 3 },
          active: null,
          phase: null,
          lastFinished: null,
          reconciles: [
            { mode: "updated_at", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
            { mode: "id_diff", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
          ],
          // product ids and inventory item ids
          waiting: 5,
        },
        {
          resource: "collections",
          enabled: true,
          alias: `${ns}_collections`,
          collection: null,
          active: null,
          phase: null,
          lastFinished: null,
          reconciles: [
            { mode: "updated_at", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
            { mode: "id_diff", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
          ],
          waiting: 1,
        },
        ...(["articles", "pages"] as const).map((resource) => ({
          resource,
          enabled: false,
          alias: `${ns}_${resource}`,
          collection: null,
          active: null,
          phase: null,
          lastFinished: null,
          reconciles: [
            { mode: "updated_at", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
            { mode: "id_diff", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
          ],
          // no webhook adds ids for content
          waiting: 0,
        })),
      ],
      builds: [],
      webhooks: [],
    });
  });

  it("says a resource is off", async () => {
    const { status } = await setup({ settings: { collections: false, articles: true } });
    const overview = (await status.overview()).unwrap();
    expect(overview.resources.map((r) => [r.resource, r.enabled])).toEqual([
      ["products", true],
      ["collections", false],
      ["articles", true],
      ["pages", false],
    ]);
  });

  it("follows the alias to the collection a rebuild swapped in", async () => {
    const { ns, status } = await setup();
    const rebuilt = `${ns}_products__2`;
    await cluster.client
      .collections()
      .create(schemaFor("products", rebuilt, defaultIndexSettings, { primaryLocale: "en", metafields: [] }));
    await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: rebuilt });
    const products = (await status.overview()).unwrap().resources[0];
    expect(products?.collection).toEqual({ name: rebuilt, documents: 0 });
  });

  it("shows the running build, the last finished one, every kept build, reconciles and webhooks", async () => {
    const running: ReadonlyArray<ReconcileRunning> = [
      { resource: "products", mode: "id_diff", startedAt: "2026-10-21T04:00:00.000Z" },
    ];
    const { status, store, builds } = await setup({ running });
    const done = (await builds.reserve("products", "startup", (id) => `x__${id}`)).unwrap();
    (await builds.markRunning(done.buildId)).unwrap();
    (await builds.setStatus(done.buildId, "DONE")).unwrap();
    const current = (await builds.reserve("products", "manual", (id) => `x__${id}`)).unwrap();
    (await builds.markRunning(current.buildId)).unwrap();
    (await builds.setBulkOperation(current.buildId, "gid://shopify/BulkOperation/7")).unwrap();
    const bookmark = { lastStartedAt: "2026-10-21T03:30:00.000Z", lastFinishedAt: "2026-10-21T03:31:00.000Z" };
    (await store.put("reconcile", stateIds.reconcile("products", "updated_at"), bookmark)).unwrap();
    (await store.put("reconcile", stateIds.reconcile("collections", "id_diff"), bookmark)).unwrap();
    (
      await store.put("webhook", stateIds.webhook("PRODUCTS_UPDATE"), { lastReceivedAt: "2026-10-21T10:00:00Z" })
    ).unwrap();
    (
      await store.put("webhook", stateIds.webhook("COLLECTIONS_CREATE"), { lastReceivedAt: "2026-10-21T09:00:00Z" })
    ).unwrap();

    const overview = (await status.overview()).unwrap();
    const [products, collections] = overview.resources;
    expect(products?.active).toMatchObject({ id: current.buildId, status: "RUNNING", reason: "manual" });
    expect(products?.phase).toBe("Exporting from Shopify");
    expect(products?.lastFinished).toMatchObject({ id: done.buildId, status: "DONE", reason: "startup" });
    expect(products?.reconciles).toEqual([
      { mode: "updated_at", ...bookmark, runningSince: null },
      { mode: "id_diff", lastStartedAt: null, lastFinishedAt: null, runningSince: "2026-10-21T04:00:00.000Z" },
    ]);
    expect(collections?.reconciles).toEqual([
      { mode: "updated_at", lastStartedAt: null, lastFinishedAt: null, runningSince: null },
      { mode: "id_diff", ...bookmark, runningSince: null },
    ]);
    expect(collections?.active).toBeNull();
    expect(overview.builds.map((b) => [b.id, b.status])).toEqual([
      [current.buildId, "RUNNING"],
      [done.buildId, "DONE"],
    ]);
    expect(overview.webhooks).toEqual([
      { topic: "COLLECTIONS_CREATE", lastReceivedAt: "2026-10-21T09:00:00Z" },
      { topic: "PRODUCTS_UPDATE", lastReceivedAt: "2026-10-21T10:00:00Z" },
    ]);
  });
});

describe("product lookup", () => {
  it("explains why a product found by its handle is not indexed and lists its documents in variant order", async () => {
    const { status } = await setup();
    const lookup = (await status.lookupProduct(`/products/${draft.handle}`)).unwrap();
    expect(lookup).toEqual({
      query: `/products/${draft.handle}`,
      productId: "1001",
      title: "Alpine Jacket",
      inShopify: true,
      problems: ["status is draft"],
      hiddenFromSearch: false,
      documents: [
        {
          id: "2001",
          title: "Alpine Jacket",
          price: 1,
          inventory_available: false,
          position: 1,
          updated_at: 0,
        },
        {
          id: "2002",
          title: "Alpine Jacket",
          variant_title: "Large",
          sku: "AJ-L",
          price: 1,
          inventory_available: false,
          position: 2,
          updated_at: 0,
        },
      ],
    });
  });

  it("shows the documents left behind by a product deleted in shopify", async () => {
    const { status } = await setup();
    for (const query of ["1002", "gid://shopify/Product/1002"]) {
      const lookup = (await status.lookupProduct(query)).unwrap();
      expect(lookup).toMatchObject({ productId: "1002", title: null, inShopify: false, problems: [] });
      expect(lookup.documents.map((d) => d.id)).toEqual(["3001"]);
    }
  });

  it("finds a product deleted or renamed in shopify by the handle its documents still carry", async () => {
    const { ns, status } = await setup();
    shop.set("1003", { ...draft, id: "gid://shopify/Product/1003", handle: "new-name", title: "Renamed" });
    await cluster.client
      .collections(`${ns}_products`)
      .documents()
      .import([storedVariant("4001", "1003", { handle: "old-name" })], { action: "upsert" });
    const deleted = (await status.lookupProduct("p-1002")).unwrap();
    expect(deleted).toMatchObject({ productId: "1002", inShopify: false, problems: [] });
    expect(deleted.documents.map((d) => d.id)).toEqual(["3001"]);
    const renamed = (await status.lookupProduct("old-name")).unwrap();
    expect(renamed).toMatchObject({ productId: "1003", title: "Renamed", inShopify: true });
    expect(renamed.documents.map((d) => d.id)).toEqual(["4001"]);
  });

  it("says an indexed product is left out of search when seo.hidden hides it", async () => {
    const { status } = await setup();
    shop.set("1004", { ...draft, id: "gid://shopify/Product/1004", status: "ACTIVE", seoHidden: { value: "1" } });
    const lookup = (await status.lookupProduct("1004")).unwrap();
    expect(lookup).toMatchObject({ productId: "1004", inShopify: true, problems: [], hiddenFromSearch: true });
  });

  it("stops at a handle no product has", async () => {
    const { status, calls } = await setup();
    expect((await status.lookupProduct("no-such-handle")).unwrap()).toEqual({
      query: "no-such-handle",
      productId: null,
      title: null,
      inShopify: false,
      problems: [],
      hiddenFromSearch: false,
      documents: [],
    });
    expect(calls("typesenseProductsRefetch")).toEqual([]);
  });
});
