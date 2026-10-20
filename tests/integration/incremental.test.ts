import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createCatalog } from "@server/shopify/catalog";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { RefetchProduct } from "@server/shopify/normalize";
import { createShopDetails } from "@server/shopify/shopDetails";
import { schemaFor } from "@server/sync/fullReindex";
import { createIndexer } from "@server/sync/indexer";
import { createRefetch } from "@server/sync/refetch";
import { createWriter } from "@server/sync/write";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { fixedNamespace } from "@server/typesense/namespace";
import { collectionLine } from "../support/bulk";
import Documents from "typesense/lib/Typesense/Documents";
import { startTypesense, type TypesenseHandle } from "../support/containers";

const SHOP_ID = "880002";
const NS = `s${SHOP_ID}`;
const PRODUCTS = `${NS}_products`;
const COLLECTIONS = `${NS}_collections`;
const page = { hasNextPage: false, endCursor: null };

const fixture = RefetchProduct.parse(
  JSON.parse(readFileSync(new URL("../fixtures/products/multi-variant.json", import.meta.url), "utf8")),
);

const productNode = (id: string, extra: Partial<RefetchProduct> = {}): RefetchProduct => ({
  ...fixture,
  id: `gid://shopify/Product/${id}`,
  variants: {
    ...fixture.variants,
    nodes: fixture.variants.nodes.map((v, i) => ({
      ...v,
      id: `gid://shopify/ProductVariant/${Number(id) * 10 + i + 1}`,
    })),
  },
  ...extra,
});

const shop = {
  products: new Map<string, unknown>(),
  collections: new Map<string, unknown>(),
  members: new Map<string, { sortOrder: string; ids: ReadonlyArray<string> }>(),
  hold: null as Promise<void> | null,
};

const numeric = (gid: unknown) => String(gid).split("/").pop() ?? "";

const nodesFrom =
  (known: ReadonlyMap<string, unknown>) =>
  (variables: Record<string, unknown>): unknown => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => known.get(numeric(gid)) ?? null),
  });

const responses: FakeResponses = {
  ...shopDetailsResponse(SHOP_ID),
  typesensePublications: {
    publications: {
      pageInfo: page,
      nodes: [{ id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } }],
    },
  },
  typesenseProductsRefetch: async (variables: Record<string, unknown>) => {
    const answer = nodesFrom(shop.products)(variables);
    const hold = shop.hold;
    shop.hold = null;
    await hold;
    return answer;
  },
  typesenseCollectionsRefetch: nodesFrom(shop.collections),
  typesenseCollectionProducts: (variables: Record<string, unknown>) => {
    const members = shop.members.get(numeric(variables.id));
    return {
      collection:
        members === undefined
          ? null
          : {
              sortOrder: members.sortOrder,
              products: { pageInfo: page, nodes: members.ids.map((id) => ({ id: `gid://shopify/Product/${id}` })) },
            },
    };
  },
};

let ts: TypesenseHandle;
let cluster: TypesenseCluster;

const services = ({ namespace = NS, idsPerRequest = 50 } = {}) => {
  const admin = fakeShopifyAdmin(responses);
  const ns = fixedNamespace(namespace);
  const refetch = createRefetch({
    cluster,
    namespace: ns,
    shopDetails: createShopDetails({ admin }),
    settings: defaultIndexSettings,
    catalog: createCatalog({ admin, settings: { idsPerRequest } }),
    writer: createWriter({
      cluster,
      settings: { documentsPerRequest: 1000, timeoutSeconds: 60, retrySeconds: 0 },
      now: Date.now,
    }),
    indexer: createIndexer({ cluster, namespace: ns, queueRefetch: () => undefined }),
    log: silentLogger,
    now: Date.now,
  });
  const calls = (operation: string) => admin.calls.filter((c) => c.operation === operation);
  return { refetch, calls };
};

const docsIn = async (collection: string): Promise<Array<Record<string, unknown>>> =>
  (await cluster.client.collections(collection).documents().export())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): Record<string, unknown> => JSON.parse(line))
    .toSorted((a, b) => String(a.id).localeCompare(String(b.id)));

const seed = (collection: string, docs: Array<Record<string, unknown>>) =>
  cluster.client.collections(collection).documents().import(docs, { action: "upsert" });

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

const storedCollection = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: "Old",
  handle: `c-${id}`,
  body_html: "",
  body_html_safe: "",
  products_count: 1,
  sort_order: "MANUAL",
  updated_at: 0,
  ...extra,
});

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  for (const resource of ["products", "collections"] as const) {
    const physical = `${NS}_${resource}__1`;
    await cluster.client.collections().create(schemaFor(resource, physical, defaultIndexSettings, "en"));
    await cluster.client.aliases().upsert(`${NS}_${resource}`, { collection_name: physical });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await ts?.stop();
});

beforeEach(async () => {
  shop.products.clear();
  shop.collections.clear();
  shop.members.clear();
  shop.hold = null;
  for (const collection of [PRODUCTS, COLLECTIONS]) {
    await cluster.client.collections(collection).documents().delete({ filter_by: "updated_at:>=0" });
  }
});

describe("product refetch", () => {
  it("replaces the variants, drops the ones that are gone and places the product in its manual collection", async () => {
    await seed(COLLECTIONS, [storedCollection("501")]);
    await seed(PRODUCTS, [storedVariant("10011", "1001"), storedVariant("10019", "1001")]);
    shop.products.set("1001", productNode("1001"));
    shop.members.set("501", { sortOrder: "MANUAL", ids: ["2", "1001"] });

    const report = (await services().refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 4, failed: 0, deleted: 1, stale: 0 });
    const docs = await docsIn(PRODUCTS);
    expect(docs.map((d) => d.id)).toEqual(["10011", "10012", "10013", "10014"]);
    expect(docs[0]).toMatchObject({
      title: fixture.title,
      collection_ids: ["501", "502"],
      collection_positions: { "501": 2 },
    });
  });

  it("leaves a newer stored document alone", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001", { updated_at: 2_000_000_000 })]);
    shop.products.set("1001", productNode("1001"));

    const report = (await services().refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 3, stale: 1, deleted: 0 });
    expect((await docsIn(PRODUCTS)).find((d) => d.id === "10011")?.title).toBe("Old");
  });

  it("removes a product shopify no longer returns and one that is no longer visible", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001"), storedVariant("20011", "2001")]);
    shop.products.set("2001", productNode("2001", { status: "DRAFT" }));

    const report = (await services().refetch.products(["1001", "2001"])).unwrap();
    expect(report).toMatchObject({ written: 0, deleted: 2 });
    expect(await docsIn(PRODUCTS)).toEqual([]);
  });

  it("does nothing before the products are built", async () => {
    shop.products.set("1001", productNode("1001"));
    const app = services({ namespace: "s990001" });

    const report = (await app.refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 0, deleted: 0 });
    expect(app.calls("typesenseProductsRefetch")).toEqual([]);
  });

  it("starts a product refetch only after a running collection refetch has written", async () => {
    let release: (() => void) | undefined;
    shop.hold = new Promise((resolve) => {
      release = resolve;
    });
    shop.collections.set("502", collectionLine("502", "sale", "BEST_SELLING", 1));
    shop.members.set("502", { sortOrder: "BEST_SELLING", ids: ["1001"] });
    shop.products.set("1001", productNode("1001", { status: "DRAFT" }));
    const app = services();
    const older = app.refetch.collections(["502"]);
    await vi.waitFor(() => expect(app.calls("typesenseProductsRefetch")).toHaveLength(1));

    shop.products.set("1001", productNode("1001"));
    const newer = app.refetch.products(["1001"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(app.calls("typesenseProductsRefetch")).toHaveLength(1);

    release?.();
    expect((await older).unwrap()).toMatchObject({ written: 1 });
    expect((await newer).unwrap()).toMatchObject({ written: 4 });
    expect((await docsIn(PRODUCTS)).map((d) => d.id)).toEqual(["10011", "10012", "10013", "10014"]);
  });
});

describe("collection refetch", () => {
  it("upserts the collection and refetches the products that joined or left it", async () => {
    await seed(PRODUCTS, [storedVariant("30011", "3001", { collection_ids: ["502"], collections: ["sale"] })]);
    shop.collections.set("502", collectionLine("502", "sale", "BEST_SELLING", 1));
    shop.members.set("502", { sortOrder: "BEST_SELLING", ids: ["1001"] });
    shop.products.set("1001", productNode("1001"));

    const report = (await services().refetch.collections(["502"])).unwrap();
    expect(report).toMatchObject({ written: 5, deleted: 1, stale: 0 });
    expect((await docsIn(COLLECTIONS)).map((d) => [d.id, d.sort_order])).toEqual([["502", "BEST_SELLING"]]);
    expect([...new Set((await docsIn(PRODUCTS)).map((d) => d.product_id))]).toEqual(["1001"]);
  });

  it("deletes a collection that is no longer published", async () => {
    await seed(COLLECTIONS, [storedCollection("503")]);
    shop.collections.set("503", { ...collectionLine("503", "old", "MANUAL", 1), onlineStorePublished: false });
    shop.members.set("503", { sortOrder: "MANUAL", ids: [] });

    const report = (await services().refetch.collections(["503"])).unwrap();
    expect(report.deleted).toBe(1);
    expect(await docsIn(COLLECTIONS)).toEqual([]);
  });

  it("deletes a collection shopify no longer has and refetches the products that listed it", async () => {
    await seed(COLLECTIONS, [storedCollection("505")]);
    await seed(PRODUCTS, [storedVariant("30011", "3001", { collection_ids: ["505"], collections: ["gone"] })]);
    shop.products.set("3001", productNode("3001"));

    const report = (await services().refetch.collections(["505"])).unwrap();
    expect(report).toMatchObject({ written: 4, deleted: 1, stale: 0 });
    expect(await docsIn(COLLECTIONS)).toEqual([]);
    const products = await docsIn(PRODUCTS);
    expect(products.map((d) => d.id)).toEqual(["30011", "30012", "30013", "30014"]);
    expect(products.every((d) => Array.isArray(d.collection_ids) && !d.collection_ids.includes("505"))).toBe(true);
  });

  it("leaves a newer stored collection alone", async () => {
    await seed(COLLECTIONS, [storedCollection("504", { title: "Kept", updated_at: 2_000_000_000 })]);
    shop.collections.set("504", collectionLine("504", "kept", "BEST_SELLING", 1));
    shop.members.set("504", { sortOrder: "BEST_SELLING", ids: [] });

    const report = (await services().refetch.collections(["504"])).unwrap();
    expect(report).toMatchObject({ written: 0, stale: 1 });
    expect((await docsIn(COLLECTIONS))[0]?.title).toBe("Kept");
  });

  it("reads a manual collection's members once across batches of its products", async () => {
    shop.collections.set("501", collectionLine("501", "winter", "MANUAL", 3));
    shop.members.set("501", { sortOrder: "MANUAL", ids: ["1001", "1002", "1003"] });
    for (const id of ["1001", "1002", "1003"]) {
      shop.products.set(id, productNode(id));
    }
    const app = services({ idsPerRequest: 1 });
    const imports = vi.spyOn(Documents.prototype, "import");

    const report = (await app.refetch.collections(["501"])).unwrap();
    expect(report).toMatchObject({ written: 13, failed: 0 });
    expect(imports).toHaveBeenCalledTimes(4);
    expect(app.calls("typesenseCollectionProducts").map((c) => c.variables.id)).toEqual([
      "gid://shopify/Collection/501",
    ]);
    const positions = new Map((await docsIn(PRODUCTS)).map((d) => [d.product_id, d.collection_positions]));
    expect(Object.fromEntries(positions)).toEqual({
      "1001": { "501": 1 },
      "1002": { "501": 2 },
      "1003": { "501": 3 },
    });
  });
});
