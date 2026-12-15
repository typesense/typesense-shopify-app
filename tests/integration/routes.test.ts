import { createHmac, randomUUID } from "node:crypto";
import { Session } from "@shopify/shopify-app-react-router/server";
import type { ActionFunctionArgs } from "react-router";
import { Errors } from "typesense";
import Collection from "typesense/lib/Typesense/Collection";
import Documents from "typesense/lib/Typesense/Documents";
import Health from "typesense/lib/Typesense/Health";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type App, createApp } from "@server/app";
import type { ToolConfig } from "@server/config/toolConfig";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { Redacted } from "@server/lib/redacted";
import { ShopifyAuthError } from "@server/shopify/errors";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { replaceBoosts } from "@server/sync/boostSet";
import { replaceRemoved } from "@server/sync/removedProducts";
import { groupBoosts, productBoosts } from "@server/sync/build/boosts";
import { schemaFor } from "@server/sync/fullReindex";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { ADMIN_KEY_ACTIONS, adminKeyCollectionsPattern } from "@server/typesense/naming";
import { action as statusAction, loader as statusLoader } from "../../app/routes/app._index";
import { action as webhookAction } from "../../app/routes/webhooks.$topic";
import type * as ShopifyServer from "../../app/shopify.server";
import { authenticate, sessionStorage } from "../../app/shopify.server";
import { capturedLogger, type LogEntry, testConfig } from "../support/app";
import { collectionLine, productLine, variantLine } from "../support/bulk";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { notInstalled } from "../support/tasks";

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

// an admin session needs a session token from shopify
vi.mock("../../app/shopify.server", async (importOriginal) => {
  const actual = await importOriginal<typeof ShopifyServer>();
  const admin = vi.fn<typeof actual.authenticate.admin>(async () => JSON.parse("{}"));
  return { ...actual, authenticate: { ...actual.authenticate, admin } };
});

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
  onlineStore: true,
  // unknown is shopify failing to answer
  install: "installed" as "installed" | "uninstalled" | "unknown",
  // the install check waits for it
  installCheck: Promise.resolve(),
};

let exportsStarted = 0;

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
  typesenseShopDetails: async () => {
    await store.installCheck;
    return {
      installed: shopDetailsResponse(shopifyShopId).typesenseShopDetails,
      uninstalled: notInstalled(),
      unknown: new ShopifyAuthError({ status: 503, message: "Service Unavailable", tokenRejected: false }),
    }[store.install];
  },
  typesenseMetafieldDefinitions: { metafieldDefinitions: { pageInfo: page, nodes: [] } },
  typesensePublications: () => ({
    publications: {
      pageInfo: page,
      nodes: store.onlineStore
        ? [{ id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } }]
        : [],
    },
  }),
  typesenseProductIds: { products: { pageInfo: page, nodes: [] } },
  typesenseCollectionIds: { collections: { pageInfo: page, nodes: [] } },
  typesenseProductByHandle: (variables: Record<string, unknown>) => {
    const id = String(variables.handle).replace("product-", "");
    return { productByIdentifier: store.products.has(id) ? { id: `gid://shopify/Product/${id}` } : null };
  },
  typesenseBulkRunning: { bulkOperations: { nodes: [] } },
  typesenseBulkRun: () => {
    exportsStarted += 1;
    const gid = `gid://shopify/BulkOperation/${exportsStarted}`;
    return { bulkOperationRunQuery: { bulkOperation: { id: gid, status: "CREATED" }, userErrors: [] } };
  },
  // an export never finishes, so a build runs until it is cancelled
  typesenseBulkStatus: { bulkOperation: { status: "RUNNING", errorCode: null, objectCount: "0", url: null } },
  typesenseBulkCancel: (variables: Record<string, unknown>) => ({
    bulkOperationCancel: { bulkOperation: { id: String(variables.id), status: "CANCELING" }, userErrors: [] },
  }),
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
    await cluster.client
      .collections()
      .create(schemaFor(resource, physical, defaultIndexSettings, { primaryLocale: "en", metafields: [] }));
    await cluster.client.aliases().upsert(`${ns}_${resource}`, { collection_name: physical });
  }
  const { log, entries } = capturedLogger();
  const app = createApp({
    config: testConfig(SHOP, ts, overrides),
    admin: fakeShopifyAdmin(responsesFor(id), {
      typesenseBestSelling: { products: { pageInfo: page, nodes: [] } },
    }),
    fetch,
    log,
    now: Date.now,
  });
  shop = { id, ns, app, entries };
  shared.app = app;
};

const setupWithReadmeKey = async () => {
  const value = `readme-${randomUUID()}`;
  await cluster.client.keys().create({
    value,
    description: "the admin key the readme defines",
    actions: [...ADMIN_KEY_ACTIONS],
    collections: [adminKeyCollectionsPattern(`s${880_006_000 + shops + 1}`)],
  });
  await setup({ typesenseAdminApiKey: new Redacted(value) });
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

// the product's search & discovery boost terms as shopify has them now, and its products/update
const boosted = (id: number, terms: ReadonlyArray<string> | null) => {
  store.products.set(String(id), {
    ...productNode(id),
    searchBoosts: terms === null ? null : { value: JSON.stringify(terms) },
  });
  return receive(delivery("products/update", { id }));
};

// product 11 as shopify reads it at a time, with its boost terms and the variants it still has
const readAt = (
  updatedAt: string,
  terms: ReadonlyArray<string>,
  variants: ReadonlyArray<number>,
  variantsAt: string | null = null,
) => ({
  ...productNode(11),
  updatedAt,
  searchBoosts: { value: JSON.stringify(terms) },
  variants: {
    pageInfo: page,
    nodes: variants.map((index) => {
      const { __parentId: _, ...variant } = variantLine(11, index);
      return { ...variant, ...(variantsAt === null ? {} : { updatedAt: variantsAt }), media: { nodes: [] } };
    }),
  },
});

const at = (iso: string) => Date.parse(iso) / 1000;

const product11 = async () =>
  (await docsIn(`${shop.ns}_products`)).map((doc) => [doc.id, doc.title, doc.product_updated_at]);

const rulesIn = async (set: string) =>
  (await cluster.client.curationSets(set).items().retrieve()).map((item) => [
    item.rule.query,
    item.sort_by?.match(/product_id:\[([^\]]*)\]/)?.[1],
  ]);

const unset = () => undefined;

const settledWithin = { timeout: 5_000, interval: 50 };

const refetched = (times: number) =>
  vi.waitFor(
    () => expect(shop.entries.filter((entry) => entry.msg === "products refetched")).toHaveLength(times),
    settledWithin,
  );

const errors = () => shop.entries.filter((entry) => entry.level === "error").map((entry) => entry.msg);

// product 11 as shopify reads it, its products/update and the test's nth refetch
const refetchAs = async (times: number, product: object) => {
  store.products.set("11", product);
  expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
  await refetched(times);
};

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
  store.onlineStore = true;
  store.install = "installed";
  store.installCheck = Promise.resolve();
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
      ["articles", 0],
      ["pages", 0],
    ]);

    await vi.waitFor(async () => {
      expect(await idsIn(`${shop.ns}_products`)).toEqual(["1101", "1102", "1201", "1202", "1301", "1302"]);
      expect(await idsIn(`${shop.ns}_collections`)).toEqual(["501"]);
    }, settledWithin);
    expect(errors()).toEqual([]);
  });

  // saving a boost in search & discovery moved the product's updatedAt, and deleting it deleted the metafield, checked
  // on the dev store on 2026-12-11
  it("writes a product's search & discovery boosts to the app's set from its products/update, and deletes a rule no product keeps", async () => {
    await setupWithReadmeKey();
    const { ns } = shop;
    // as the first products build leaves it
    (await replaceBoosts(cluster, `${ns}_boosts`, new Map())).unwrap();
    const rules = async () =>
      (await cluster.client.curationSets(`${ns}_boosts`).items().retrieve())
        .map((item) => [item.rule.query ?? "", item.sort_by?.match(/product_id:\[([^\]]*)\]/)?.[1]] as const)
        .toSorted(([a], [b]) => a.localeCompare(b));

    expect((await boosted(11, ["Snowboard"])).status).toBe(200);
    expect((await boosted(12, ["snowboard", "t-shirt"])).status).toBe(200);
    await vi.waitFor(
      async () =>
        expect(await rules()).toEqual([
          ["snowboard", "11,12"],
          ["t shirt", "12"],
        ]),
      settledWithin,
    );

    expect((await boosted(12, null)).status).toBe(200);
    await vi.waitFor(async () => expect(await rules()).toEqual([["snowboard", "11"]]), settledWithin);

    expect((await boosted(11, ["T-Shirt"])).status).toBe(200);
    await vi.waitFor(async () => expect(await rules()).toEqual([["t shirt", "11"]]), settledWithin);
    expect(errors()).toEqual([]);
  });

  it("leaves a product's boosts as they are when a refetch reads it older than the index has it", async () => {
    await setup();
    const set = `${shop.ns}_boosts`;
    (
      await replaceBoosts(cluster, set, groupBoosts([productBoosts({ id: "11", searchBoosts: '["snowboard"]' })]))
    ).unwrap();
    const newer = Date.parse("2100-01-01T00:00:00Z") / 1000;
    await seed(`${shop.ns}_products`, [
      storedVariant("1101", "11", { title: "Newer", updated_at: newer }),
      storedVariant("1102", "11", { title: "Newer", updated_at: newer }),
    ]);

    expect((await boosted(11, ["ski"])).status).toBe(200);
    await vi.waitFor(
      () => expect(shop.entries.some((entry) => entry.msg === "products refetched")).toBe(true),
      settledWithin,
    );
    expect((await docsIn(`${shop.ns}_products`)).map((doc) => [doc.id, doc.title])).toEqual([
      ["1101", "Newer"],
      ["1102", "Newer"],
    ]);
    const rules = (await cluster.client.curationSets(set).items().retrieve()).map((item) => [
      item.rule.query,
      item.sort_by?.match(/product_id:\[([^\]]*)\]/)?.[1],
    ]);
    expect(rules).toEqual([["snowboard", "11"]]);
    expect(errors()).toEqual([]);
  });

  it("leaves a product's boosts as they are when a late read lists a variant the index has since dropped", async () => {
    await setup();
    const set = `${shop.ns}_boosts`;
    (
      await replaceBoosts(cluster, set, groupBoosts([productBoosts({ id: "11", searchBoosts: '["snowboard"]' })]))
    ).unwrap();
    const newer = Date.parse("2100-01-01T00:00:00Z") / 1000;
    await seed(`${shop.ns}_products`, [storedVariant("1101", "11", { title: "Newer", updated_at: newer })]);

    expect((await boosted(11, ["ski"])).status).toBe(200);
    await vi.waitFor(
      () => expect(shop.entries.some((entry) => entry.msg === "products refetched")).toBe(true),
      settledWithin,
    );
    expect(await rulesIn(set)).toEqual([["snowboard", "11"]]);
    expect(errors()).toEqual([]);
  });

  describe("a read from before a boost edit, which moves the product's updatedAt and not its variants'", () => {
    it("leaves the product's boosts and documents as the newer read wrote them, however often the late read comes", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      store.products.set("11", readAt("2026-12-14T10:00:00Z", ["snowboard"], [1, 2]));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(1);
      expect(await rulesIn(set)).toEqual([["snowboard", "11"]]);

      store.products.set("11", { ...readAt("2026-12-14T09:00:00Z", ["ski"], [1, 2]), title: "Before" });
      for (const times of [2, 3]) {
        expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
        await refetched(times);
        expect(await rulesIn(set)).toEqual([["snowboard", "11"]]);
        expect(await product11()).toEqual([
          ["1101", "Product 11", at("2026-12-14T10:00:00Z")],
          ["1102", "Product 11", at("2026-12-14T10:00:00Z")],
        ]);
      }
      expect(errors()).toEqual([]);
    });

    it("leaves the boosts to a second late read that is newer than the first", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      store.products.set("11", readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(1);

      for (const [times, read] of [
        [2, readAt("2026-12-14T09:00:00Z", ["ski"], [1, 2])],
        [3, readAt("2026-12-14T10:00:00Z", ["boots"], [1, 2])],
      ] as const) {
        store.products.set("11", read);
        expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
        await refetched(times);
        expect(await rulesIn(set)).toEqual([["snowboard", "11"]]);
      }
      expect(errors()).toEqual([]);
    });

    it("follows a newer read that comes after a late one", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      for (const [times, read] of [
        [1, readAt("2026-12-14T10:00:00Z", ["snowboard"], [1, 2])],
        [2, readAt("2026-12-14T09:00:00Z", ["ski"], [1, 2])],
        [3, { ...readAt("2026-12-14T11:00:00Z", ["boots"], [1, 2]), title: "After" }],
      ] as const) {
        store.products.set("11", read);
        expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
        await refetched(times);
      }
      expect(await rulesIn(set)).toEqual([["boots", "11"]]);
      expect(await product11()).toEqual([
        ["1101", "After", at("2026-12-14T11:00:00Z")],
        ["1102", "After", at("2026-12-14T11:00:00Z")],
      ]);
      expect(errors()).toEqual([]);
    });

    it("leaves the boosts when the late read still lists a variant the newer read deleted", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      store.products.set("11", readAt("2026-12-14T10:00:00Z", ["snowboard"], [1], "2026-12-14T10:00:00Z"));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(1);

      store.products.set("11", readAt("2026-12-14T09:00:00Z", ["ski"], [1, 2], "2026-12-14T09:00:00Z"));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(2);
      expect(await rulesIn(set)).toEqual([["snowboard", "11"]]);
      expect(await idsIn(`${shop.ns}_products`)).toEqual(["1101"]);
      expect(errors()).toEqual([]);
    });

    it("follows a read of the same moment, as a second edit within one second writes", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      store.products.set("11", readAt("2026-12-14T10:00:00Z", ["snowboard"], [1, 2]));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(1);

      store.products.set("11", readAt("2026-12-14T10:00:00Z", ["ski"], [1, 2]));
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(2);
      expect(await rulesIn(set)).toEqual([["ski", "11"]]);
      expect(errors()).toEqual([]);
    });
  });

  describe("a read that finds the product hidden", () => {
    for (const [label, hidden] of [
      ["a draft", { status: "DRAFT" }],
      ["unpublished", { onlineStorePublished: false }],
    ] as const) {
      it(`leaves the documents and the boosts when a late read finds the product ${label}, and so does a later late read`, async () => {
        await setup();
        const set = `${shop.ns}_boosts`;
        (await replaceBoosts(cluster, set, new Map())).unwrap();
        const newest = [
          ["1101", "Product 11", at("2026-12-14T12:00:00Z")],
          ["1102", "Product 11", at("2026-12-14T12:00:00Z")],
        ];
        await refetchAs(1, readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
        await refetchAs(2, { ...readAt("2026-12-14T09:00:00Z", ["snowboard"], [1, 2]), ...hidden });
        expect([await product11(), await rulesIn(set)]).toEqual([newest, [["snowboard", "11"]]]);
        await refetchAs(3, { ...readAt("2026-12-14T10:00:00Z", ["boots"], [1, 2]), title: "Before" });
        expect([await product11(), await rulesIn(set)]).toEqual([newest, [["snowboard", "11"]]]);
        expect(errors()).toEqual([]);
      });

      it(`keeps a product the newest read found ${label} out of the index and the boosts, when a late read finds it shown`, async () => {
        await setupWithReadmeKey();
        const set = `${shop.ns}_boosts`;
        (await replaceBoosts(cluster, set, new Map())).unwrap();
        await refetchAs(1, readAt("2026-12-14T10:00:00Z", ["snowboard"], [1, 2]));
        await refetchAs(2, { ...readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]), ...hidden });
        expect([await product11(), await rulesIn(set)]).toEqual([[], []]);
        await refetchAs(3, { ...readAt("2026-12-14T09:00:00Z", ["ski"], [1, 2]), title: "Before" });
        expect([await product11(), await rulesIn(set)]).toEqual([[], []]);
        expect(errors()).toEqual([]);
      });
    }

    // shopify can still answer a refetch sent before the delete with the product
    it("keeps a deleted product out of the index when a late read finds it, and its boosts as the delete left them", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      await refetchAs(1, readAt("2026-06-01T10:00:00Z", ["snowboard"], [1, 2]));
      expect((await receive(delivery("products/delete", { id: 11 }))).status).toBe(200);
      expect(await product11()).toEqual([]);
      await refetchAs(2, { ...readAt("2026-06-01T10:00:00Z", ["ski"], [1, 2]), title: "Before" });
      expect([await product11(), await rulesIn(set)]).toEqual([[], [["snowboard", "11"]]]);
      expect(errors()).toEqual([]);
    });

    it("shows the product again on a read from the moment it was hidden or later", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      await refetchAs(1, { ...readAt("2026-12-14T11:00:00Z", ["snowboard"], [1, 2]), status: "DRAFT" });
      await refetchAs(2, { ...readAt("2026-12-14T11:00:00Z", ["boots"], [1, 2]), title: "Shown" });
      expect([await product11(), await rulesIn(set)]).toEqual([
        [
          ["1101", "Shown", at("2026-12-14T11:00:00Z")],
          ["1102", "Shown", at("2026-12-14T11:00:00Z")],
        ],
        [["boots", "11"]],
      ]);
      await refetchAs(3, { ...readAt("2026-12-14T12:00:00Z", ["boots"], [1, 2]), onlineStorePublished: false });
      await refetchAs(4, { ...readAt("2026-12-14T13:00:00Z", ["wax"], [1]), title: "Again" });
      expect([await product11(), await rulesIn(set)]).toEqual([
        [["1101", "Again", at("2026-12-14T13:00:00Z")]],
        [["wax", "11"]],
      ]);
      expect(errors()).toEqual([]);
    });

    it("keeps a hidden product out while a products build rewrites the record, when a late read finds it shown", async () => {
      await setup();
      await refetchAs(1, readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
      await refetchAs(2, { ...readAt("2026-12-14T13:00:00Z", ["snowboard"], [1, 2]), status: "DRAFT" });
      expect(await product11()).toEqual([]);
      // enough products hidden that the rewrite takes a while
      const record = new Map([["11", at("2026-12-14T13:00:00Z")]]);
      for (let i = 0; i < 60_000; i++) {
        record.set(String(900_000 + i), at("2026-12-14T13:00:00Z"));
      }
      const rewrite = { done: false };
      const rewritten = replaceRemoved(cluster, `${shop.ns}_removed`, record).finally(() => {
        rewrite.done = true;
      });
      store.products.set("11", readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
      const shown: Array<unknown> = [];
      let reads = 0;
      while (!rewrite.done) {
        (await shop.app.tasks.run("sync.refetch", { resource: "products", ids: ["11"] })).unwrap();
        reads += 1;
        shown.push(...(await product11()));
      }
      (await rewritten).unwrap();
      expect([reads > 0, shown, await product11()]).toEqual([true, [], []]);
      expect(errors()).toEqual([]);
    }, 60_000);

    // a read sent before the product's create can answer null for it
    it("indexes a product again on its next read, after one read answered null for it", async () => {
      await setup();
      const set = `${shop.ns}_boosts`;
      (await replaceBoosts(cluster, set, new Map())).unwrap();
      const shown = [
        ["1101", "Product 11", at("2026-12-14T12:00:00Z")],
        ["1102", "Product 11", at("2026-12-14T12:00:00Z")],
      ];
      await refetchAs(1, readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
      store.products.delete("11");
      expect((await receive(delivery("products/update", { id: 11 }))).status).toBe(200);
      await refetched(2);
      expect([await product11(), await rulesIn(set)]).toEqual([[], []]);
      await refetchAs(3, readAt("2026-12-14T12:00:00Z", ["snowboard"], [1, 2]));
      expect([await product11(), await rulesIn(set)]).toEqual([shown, [["snowboard", "11"]]]);
      expect(errors()).toEqual([]);
    });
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

    store.install = "uninstalled";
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

  it("keeps the data of a store installed again when its uninstall arrives late, and drops its sessions", async () => {
    await setup();
    await sessionStorage.storeSession(
      new Session({ id: `offline_${SHOP}`, shop: SHOP, state: "", isOnline: false, accessToken: "token" }),
    );
    const response = await receive(delivery("app/uninstalled", { id: Number(shop.id), domain: SHOP }));
    expect(response.status).toBe(200);
    expect(await sessionStorage.findSessionsByShop(SHOP)).toEqual([]);
    expect((await collectionNames()).filter((name) => name.startsWith(`${shop.ns}_`)).toSorted()).toEqual([
      `${shop.ns}_collections__1`,
      `${shop.ns}_products__1`,
    ]);
    expect(shop.entries.map((entry) => entry.msg)).toContain("store data kept, the app is installed");
    expect(errors()).toEqual([]);
  });

  it("drops the sessions before an uninstall's check and again after it, and keeps the data when the check fails", async () => {
    await setup();
    const signIn = () =>
      sessionStorage.storeSession(
        new Session({ id: `offline_${SHOP}`, shop: SHOP, state: "", isOnline: false, accessToken: "token" }),
      );
    await signIn();
    let answer: () => void = unset;
    store.installCheck = new Promise((resolve) => {
      answer = resolve;
    });
    store.install = "unknown";
    const response = receive(delivery("app/uninstalled", { id: Number(shop.id), domain: SHOP }));
    try {
      // an admin page load during the check finds no session and runs afterAuth
      await vi.waitFor(async () => expect(await sessionStorage.findSessionsByShop(SHOP)).toEqual([]), settledWithin);
      await signIn();
    } finally {
      answer();
    }
    expect((await response).status).toBe(500);
    expect(await sessionStorage.findSessionsByShop(SHOP)).toEqual([]);
    expect((await collectionNames()).filter((name) => name.startsWith(`${shop.ns}_`)).toSorted()).toEqual([
      `${shop.ns}_collections__1`,
      `${shop.ns}_products__1`,
    ]);
    expect(shop.entries.map((entry) => entry.msg)).toContain("store data kept, the install could not be checked");
  });
});

const load = () => statusLoader(args(new Request(`${APP_URL}/app`)));

const submit = (fields: Record<string, string>) =>
  statusAction(args(new Request(`${APP_URL}/app?index`, { method: "POST", body: new URLSearchParams(fields) })));

const notice = (text: string, ok = true) => ({ kind: "notice", ok, text });

const overviewOf = async () => {
  const { overview } = await load();
  if (!overview.ok) {
    throw new Error(overview.error);
  }
  return overview.value;
};

const resourceOf = async (resource: string) => {
  const found = (await overviewOf()).resources.find((r) => r.resource === resource);
  if (found === undefined) {
    throw new Error(`no ${resource} in the overview`);
  }
  return found;
};

const lagging = () =>
  new Errors.ServerError("Request failed with HTTP code 503 | Server said: Not Ready or Lagging", undefined, 503);

describe("status route", () => {
  it("loads the cluster, the indexes and the builds", async () => {
    await setup();
    const request = new Request(`${APP_URL}/app`);
    const data = await statusLoader(args(request));
    expect(authenticate.admin).toHaveBeenLastCalledWith(request);
    expect(data.nodes).toEqual(ts.nodes.map((node) => `http://${node.host}:${node.port}`));
    expect(data.cluster).toEqual({
      state: "healthy",
      version: expect.any(String),
      lastProbeAt: expect.any(String),
      lastError: null,
    });
    expect(data.problems).toEqual([]);
    expect(data.contentIntervalMinutes).toBe(15);
    const { resources, builds, webhooks } = await overviewOf();
    expect(resources.map((r) => [r.resource, r.enabled, r.collection, r.active])).toEqual([
      ["products", true, { name: `${shop.ns}_products__1`, documents: 0 }, null],
      ["collections", true, { name: `${shop.ns}_collections__1`, documents: 0 }, null],
      ["articles", false, null, null],
      ["pages", false, null, null],
    ]);
    expect(builds).toEqual([]);
    expect(webhooks).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it("answers nothing before the admin session is checked", async () => {
    await setup();
    const refused = new Response(null, { status: 401 });
    vi.mocked(authenticate.admin).mockRejectedValueOnce(refused);
    await expect(load()).rejects.toBe(refused);
    expect(shop.app.clusterStatus.snapshot().lastProbeAt).toBeNull();
    vi.mocked(authenticate.admin).mockRejectedValueOnce(refused);
    await expect(submit({ intent: "reindex", resource: "all" })).rejects.toBe(refused);
    expect((await overviewOf()).resources.map((r) => r.active)).toEqual([null, null, null, null]);
    expect(errors()).toEqual([]);
  });

  it("says when the cluster does not answer and when a node has not caught up", async () => {
    await setup();
    expect((await load()).cluster.state).toBe("healthy");

    // the snapshot keeps the health of the last probe that answered
    const health = vi
      .spyOn(Health.prototype, "retrieve")
      .mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:9"));
    const down = await load();
    expect(down.cluster).toEqual({
      state: "error",
      version: null,
      lastProbeAt: expect.any(String),
      lastError: expect.stringContaining("ECONNREFUSED"),
    });
    expect(down.problems).toEqual([expect.stringMatching(/^Node http:\/\/.+ is unreachable: /)]);

    health.mockRejectedValue(lagging());
    const behind = await load();
    expect(behind.cluster).toMatchObject({ state: "not_ready", version: expect.any(String), lastError: null });
    expect(behind.problems).toEqual([expect.stringMatching(/^Node http:\/\/.+ is not ready: /)]);
    expect(errors()).toEqual(["task failed"]);
  });

  it("says why the indexes could not be read", async () => {
    await setup();
    vi.spyOn(Collection.prototype, "retrieve").mockRejectedValue(lagging());
    const { overview } = await load();
    expect(overview).toEqual({ ok: false, error: expect.stringMatching(/^The cluster answered 503: /) });
    // the drift check reads the same aliases
    expect(errors()).toEqual(["task failed"]);
  });

  it("reindexes, and skips a resource that is turned off", async () => {
    await setup({ seeds: { indexing: { collections: false } } });
    expect(await submit({ intent: "reindex", resource: "collections" })).toEqual(
      notice("Reindex: collections turned off."),
    );
    expect(await submit({ intent: "reconcile", resource: "collections", mode: "updated_at" })).toEqual(
      notice("Nothing to reconcile."),
    );
    expect(await submit({ intent: "reindex", resource: "all" })).toEqual(
      notice("Reindex: products started, collections turned off, blog posts turned off, pages turned off."),
    );

    await vi.waitFor(async () => {
      const { resources } = await overviewOf();
      expect(resources.map((r) => [r.resource, r.active?.reason ?? null])).toEqual([
        ["products", "manual"],
        ["collections", null],
        ["articles", null],
        ["pages", null],
      ]);
    }, settledWithin);
    expect(errors()).toEqual([]);
  });

  it("reconciles a resource in the mode asked for", async () => {
    await setup();
    expect(await submit({ intent: "reconcile", resource: "collections", mode: "id_diff" })).toEqual(
      notice("Reconciling collections."),
    );
    await vi.waitFor(async () => {
      const { reconciles } = await resourceOf("collections");
      expect(reconciles.map((r) => [r.mode, r.lastFinishedAt === null])).toEqual([
        ["updated_at", true],
        ["id_diff", false],
      ]);
    }, settledWithin);
    expect((await resourceOf("products")).reconciles.map((r) => r.lastFinishedAt)).toEqual([null, null]);
    expect(errors()).toEqual([]);
  });

  it("cancels one resource's build or every build, and says when none runs", async () => {
    await setup();
    expect(await submit({ intent: "cancel", resource: "all" })).toEqual(notice("No build was running."));
    expect(await submit({ intent: "cancel", resource: "products" })).toEqual(notice("No build was running."));

    expect(await submit({ intent: "reindex", resource: "all" })).toEqual(
      notice("Reindex: products started, collections started, blog posts turned off, pages turned off."),
    );
    const builds = async () =>
      (await overviewOf()).resources.map((r) => [r.resource, r.active?.status ?? null, r.lastFinished?.status ?? null]);
    const off = [
      ["articles", null, null],
      ["pages", null, null],
    ];
    await vi.waitFor(
      async () =>
        expect(await builds()).toEqual([["products", "RUNNING", null], ["collections", "RUNNING", null], ...off]),
      settledWithin,
    );

    // the build writes its cancel itself, so a failed record write is no failure to show
    vi.spyOn(Documents.prototype, "upsert").mockRejectedValueOnce(lagging());
    expect(await submit({ intent: "cancel", resource: "products" })).toEqual(
      notice("Cancelling. The build stops within a few seconds."),
    );
    await vi.waitFor(
      async () =>
        expect(await builds()).toEqual([["products", null, "CANCELLED"], ["collections", "RUNNING", null], ...off]),
      settledWithin,
    );

    expect(await submit({ intent: "cancel", resource: "all" })).toEqual(
      notice("Cancelling. The build stops within a few seconds."),
    );
    await vi.waitFor(
      async () =>
        expect(await builds()).toEqual([["products", null, "CANCELLED"], ["collections", null, "CANCELLED"], ...off]),
      settledWithin,
    );
    expect((await overviewOf()).resources.map((r) => r.collection?.name)).toEqual([
      `${shop.ns}_products__1`,
      `${shop.ns}_collections__1`,
      undefined,
      undefined,
    ]);
    expect(errors()).toEqual([]);
  });

  it("looks up a product, and says why it cannot", async () => {
    await setup();
    store.products.set("11", productNode(11));
    await seed(`${shop.ns}_products`, [
      storedVariant("1101", "11", { handle: "product-11", title: "Product 11", sku: "SKU-11-1" }),
    ]);
    expect(await submit({ intent: "lookup", query: "  " })).toEqual(notice("Enter a product handle or id.", false));

    store.onlineStore = false;
    expect(await submit({ intent: "lookup", query: "11" })).toEqual(
      notice("The Online Store channel was not found: no publication belongs to the online store channel", false),
    );

    store.onlineStore = true;
    expect(await submit({ intent: "lookup", query: " product-11 " })).toEqual({
      kind: "lookup",
      lookup: {
        query: "product-11",
        productId: "11",
        title: "Product 11",
        inShopify: true,
        problems: [],
        hiddenFromSearch: false,
        documents: [
          {
            id: "1101",
            title: "Product 11",
            sku: "SKU-11-1",
            price: 1,
            inventory_available: false,
            position: 1,
            updated_at: 0,
          },
        ],
      },
    });
    expect(errors()).toEqual([]);
  });

  it("rejects an unknown intent, resource or mode", async () => {
    await setup();
    const unavailable = notice("That action is not available.", false);
    expect(await submit({ intent: "explode" })).toEqual(unavailable);
    expect(await submit({ intent: "reindex", resource: "orders" })).toEqual(unavailable);
    expect(await submit({ intent: "reindex" })).toEqual(unavailable);
    expect(await submit({ intent: "reconcile", resource: "products" })).toEqual(unavailable);
    expect(await submit({ intent: "remove-data" })).toEqual(unavailable);
    expect((await overviewOf()).builds).toEqual([]);
    expect(errors()).toEqual([]);
  });
});
