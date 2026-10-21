import { createHmac, randomUUID } from "node:crypto";
import { Session } from "@shopify/shopify-app-react-router/server";
import type { ActionFunctionArgs } from "react-router";
import { Errors } from "typesense";
import Documents from "typesense/lib/Typesense/Documents";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type App, createApp } from "@server/app";
import type { ToolConfig } from "@server/config/toolConfig";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { Redacted } from "@server/lib/redacted";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { schemaFor } from "@server/sync/fullReindex";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { action as webhookAction } from "../../app/routes/webhooks.$topic";
import { sessionStorage } from "../../app/shopify.server";
import { capturedLogger, type LogEntry, testConfig } from "../support/app";
import { collectionLine, productLine, variantLine } from "../support/bulk";
import { startTypesense, type TypesenseHandle } from "../support/containers";

const shared = vi.hoisted((): { app: App | undefined } => {
  process.env.SHOPIFY_API_KEY = "route-test-key";
  process.env.SHOPIFY_API_SECRET = "route-test-secret";
  process.env.SHOPIFY_APP_URL = "https://app.example.com";
  return { app: undefined };
});

// the routes run on the test's app instead of the one the config file describes
vi.mock("../../app/services.server", () => ({
  get app() {
    return shared.app;
  },
}));

const SHOP = "route-test.myshopify.com";
const APP_URL = "https://app.example.com";
const page = { hasNextPage: false, endCursor: null };

let ts: TypesenseHandle;
let cluster: TypesenseCluster;
let shops = 0;

// shopify's side of the store, by numeric id
const store = {
  products: new Map<string, unknown>(),
  collections: new Map<string, unknown>(),
  // inventory item to the product of its variant
  inventoryItems: new Map<string, string>(),
};

interface TestShop {
  readonly id: string;
  readonly ns: string;
  readonly app: App;
  readonly entries: ReadonlyArray<LogEntry>;
}

let shop: TestShop;

const numeric = (gid: unknown) => String(gid).split("/").pop() ?? "";

const idsOf = (variables: Record<string, unknown>): ReadonlyArray<unknown> =>
  Array.isArray(variables.ids) ? variables.ids : [];

const productNode = (id: number) => ({
  ...productLine(id),
  variants: {
    pageInfo: page,
    nodes: [1, 2].map((index) => {
      const { __parentId: _, ...variant } = variantLine(id, index);
      return { ...variant, media: { nodes: [] } };
    }),
  },
  media: { nodes: [] },
  collections: { pageInfo: page, nodes: [] },
});

const responsesFor = (shopifyShopId: string): FakeResponses => ({
  ...shopDetailsResponse(shopifyShopId),
  typesensePublications: {
    publications: {
      pageInfo: page,
      nodes: [{ id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } }],
    },
  },
  typesenseProductsRefetch: (variables: Record<string, unknown>) => ({
    nodes: idsOf(variables).map((gid) => store.products.get(numeric(gid)) ?? null),
  }),
  typesenseCollectionsRefetch: (variables: Record<string, unknown>) => ({
    nodes: idsOf(variables).map((gid) => store.collections.get(numeric(gid)) ?? null),
  }),
  typesenseCollectionProducts: { collection: { sortOrder: "MANUAL", products: { pageInfo: page, nodes: [] } } },
  typesenseInventoryItemProducts: (variables: Record<string, unknown>) => ({
    nodes: idsOf(variables).map((gid) => {
      const product = store.inventoryItems.get(numeric(gid));
      return product === undefined
        ? null
        : { variants: { pageInfo: page, nodes: [{ product: { id: `gid://shopify/Product/${product}` } }] } };
    }),
  }),
});

const storedVariant = (id: string, productId: string, extra: Record<string, unknown> = {}) => ({
  id,
  product_id: productId,
  title: "Old",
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
  variants_inventory_count: 0,
  position: 1,
  created_at: 0,
  updated_at: 0,
  popularity: 0,
  recently_ordered_count: 0,
  ...extra,
});

const storedCollection = (id: string) => ({
  id,
  title: "Old",
  handle: `c-${id}`,
  body_html: "",
  body_html_safe: "",
  products_count: 1,
  sort_order: "MANUAL",
  updated_at: 0,
});

// each test has its own shop id, so its own namespace and app
const setup = async (overrides: Partial<ToolConfig> = {}) => {
  shops += 1;
  const id = String(880_006_000 + shops);
  const ns = `s${id}`;
  for (const resource of ["products", "collections"] as const) {
    const physical = `${ns}_${resource}__1`;
    await cluster.client.collections().create(schemaFor(resource, physical, defaultIndexSettings, "en"));
    await cluster.client.aliases().upsert(`${ns}_${resource}`, { collection_name: physical });
  }
  const { log, entries } = capturedLogger();
  const app = createApp({
    config: testConfig(SHOP, ts, overrides),
    admin: fakeShopifyAdmin(responsesFor(id)),
    fetch,
    log,
    now: Date.now,
  });
  shop = { id, ns, app, entries };
  shared.app = app;
};

const docsIn = async (collection: string): Promise<Array<Record<string, unknown>>> =>
  (await cluster.client.collections(collection).documents().export())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): Record<string, unknown> => JSON.parse(line))
    .toSorted((a, b) => String(a.id).localeCompare(String(b.id)));

const collectionNames = async () => (await cluster.client.collections().retrieve()).map((c) => c.name);

const idsIn = async (collection: string) => (await docsIn(collection)).map((doc) => doc.id);

const seed = (collection: string, docs: Array<Record<string, unknown>>) =>
  cluster.client.collections(collection).documents().import(docs, { action: "upsert" });

const args = (request: Request): ActionFunctionArgs => ({
  request,
  url: new URL(request.url),
  pattern: "",
  params: {},
  context: {},
});

const signed = (body: string) =>
  createHmac("sha256", process.env.SHOPIFY_API_SECRET ?? "")
    .update(body)
    .digest("base64");

const delivery = (
  topic: string,
  payload: unknown,
  { webhookId = randomUUID(), hmac = "" }: { readonly webhookId?: string; readonly hmac?: string } = {},
) => {
  // a string is sent as it is, so a test can write numbers json.stringify cannot
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Request(`${APP_URL}/webhooks/${topic.replace("/", "-")}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": topic,
      "x-shopify-hmac-sha256": hmac === "" ? signed(body) : hmac,
      "x-shopify-shop-domain": SHOP,
      "x-shopify-webhook-id": webhookId,
      "x-shopify-api-version": "2026-07",
    },
    body,
  });
};

const receive = (request: Request) => webhookAction(args(request));

const settledWithin = { timeout: 5_000, interval: 50 };

const errors = () => shop.entries.filter((entry) => entry.level === "error").map((entry) => entry.msg);

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
});

afterAll(async () => {
  await ts?.stop();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shop.app.stop();
  store.products.clear();
  store.collections.clear();
  store.inventoryItems.clear();
  const prefix = `${shop.ns}_`;
  const { aliases } = await cluster.client.aliases().retrieve();
  for (const alias of aliases.filter((a) => a.name.startsWith(prefix))) {
    await cluster.client.aliases(alias.name).delete();
  }
  for (const collection of await cluster.client.collections().retrieve()) {
    if (collection.name.startsWith(prefix)) {
      await cluster.client.collections(collection.name).delete();
    }
  }
});

describe("webhook route", () => {
  it("rejects a bad signature", async () => {
    await setup();
    const request = delivery("products/update", { id: 11 }, { hmac: "nope" });
    await expect(receive(request)).rejects.toMatchObject({ status: 401 });
    expect(errors()).toEqual([]);
  });

  it("refetches what each delivery names once its window closes", async () => {
    // long enough to see the ids wait
    await setup({ refetch: { idsPerRequest: 50, quietSeconds: 0.5, maxWaitSeconds: 1 } });
    store.products.set("11", productNode(11));
    store.products.set("12", productNode(12));
    store.products.set("13", productNode(13));
    store.collections.set("501", collectionLine("501", "winter", "BEST_SELLING", 1));
    store.inventoryItems.set("1201", "12");

    const deliveries: ReadonlyArray<readonly [string, unknown]> = [
      ["products/update", { id: 11 }],
      ["products/update", { id: 13 }],
      ["collections/update", { id: 501 }],
      ["inventory_levels/update", { inventory_item_id: 1201, location_id: 1, available: 3 }],
    ];
    for (const [topic, payload] of deliveries) {
      expect((await receive(delivery(topic, payload))).status).toBe(200);
    }
    const waiting = (await shop.app.status.overview()).unwrap().resources.map((r) => [r.resource, r.waiting]);
    expect(waiting).toEqual([
      ["products", 3],
      ["collections", 1],
    ]);

    await vi.waitFor(async () => {
      expect(await idsIn(`${shop.ns}_products`)).toEqual(["1101", "1102", "1201", "1202", "1301", "1302"]);
      expect(await idsIn(`${shop.ns}_collections`)).toEqual(["501"]);
    }, settledWithin);
    expect(errors()).toEqual([]);
  });

  it("removes a deleted collection and refetches the products that listed it", async () => {
    await setup();
    await seed(`${shop.ns}_collections`, [storedCollection("505")]);
    await seed(`${shop.ns}_products`, [storedVariant("3101", "31", { collection_ids: ["505"], collections: ["Old"] })]);
    store.products.set("31", productNode(31));

    expect((await receive(delivery("collections/delete", { id: 505 }))).status).toBe(200);
    expect(await idsIn(`${shop.ns}_collections`)).toEqual([]);

    await vi.waitFor(async () => {
      const docs = await docsIn(`${shop.ns}_products`);
      expect(docs.map((doc) => [doc.id, doc.title])).toEqual([
        ["3101", "Product 31"],
        ["3102", "Product 31"],
      ]);
      expect(docs.flatMap((doc) => (Array.isArray(doc.collection_ids) ? doc.collection_ids : []))).toEqual([]);
    }, settledWithin);
    expect(errors()).toEqual([]);
  });

  it("deletes a product whose id is past 2^53", async () => {
    await setup();
    await seed(`${shop.ns}_products`, [storedVariant("1", "9007199254740993"), storedVariant("2", "9007199254740992")]);

    expect((await receive(delivery("products/delete", '{"id":9007199254740993}'))).status).toBe(200);
    expect(await idsIn(`${shop.ns}_products`)).toEqual(["2"]);
    expect(errors()).toEqual([]);
  });

  it("answers 500 when a delete fails, and handles the delivery shopify sends again", async () => {
    await setup();
    await seed(`${shop.ns}_products`, [storedVariant("4101", "41"), storedVariant("4102", "41")]);
    vi.spyOn(Documents.prototype, "delete").mockRejectedValueOnce(
      new Errors.ServerError("Request failed with HTTP code 503 | Server said: Not Ready or Lagging", undefined, 503),
    );

    const failed = await receive(delivery("products/delete", { id: 41 }, { webhookId: "delete-41" }));
    expect(failed.status).toBe(500);
    expect(await idsIn(`${shop.ns}_products`)).toEqual(["4101", "4102"]);
    expect(shop.entries.map((entry) => entry.msg)).toContain("webhook failed, shopify sends it again");

    const resent = await receive(delivery("products/delete", { id: 41 }, { webhookId: "delete-41" }));
    expect(resent.status).toBe(200);
    expect(await idsIn(`${shop.ns}_products`)).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it("removes the store's data and its sessions on uninstall, and drops the ids waiting", async () => {
    await setup({ refetch: { idsPerRequest: 50, quietSeconds: 1, maxWaitSeconds: 2 } });
    await sessionStorage.storeSession(
      new Session({ id: `offline_${SHOP}`, shop: SHOP, state: "", isOnline: false, accessToken: "token" }),
    );
    store.products.set("11", productNode(11));
    expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
    // the delivery's record is written before the uninstall arrives
    await vi.waitFor(async () => expect(await collectionNames()).toContain(`${shop.ns}_meta`), settledWithin);

    const response = await receive(delivery("app/uninstalled", { id: Number(shop.id), domain: SHOP }));
    expect(response.status).toBe(200);
    expect(await sessionStorage.findSessionsByShop(SHOP)).toEqual([]);
    const ours = async () => (await collectionNames()).filter((name) => name.startsWith(`${shop.ns}_`));
    expect(await ours()).toEqual([]);
    // past the window, whose refetch record would recreate the meta collection
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await ours()).toEqual([]);
    expect(errors()).toEqual([]);
  });
});
