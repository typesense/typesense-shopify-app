import { Panic, Result } from "better-result";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { createLogger, silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createBulk } from "@server/shopify/bulk";
import { createCatalog } from "@server/shopify/catalog";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { createShopDetails } from "@server/shopify/shopDetails";
import { type Builds, createBuilds } from "@server/state/builds";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { createDeleteLog } from "@server/sync/deleteLog";
import { createFullReindex, schemaFor } from "@server/sync/fullReindex";
import { createIndexer, type Indexer } from "@server/sync/indexer";
import { createReconcile } from "@server/sync/reconcile";
import { createRefetch } from "@server/sync/refetch";
import { schemaHash } from "@server/sync/schema/hash";
import { createWriter } from "@server/sync/write";
import type { RefetchResource, SyncResource } from "@server/tasks/contracts";
import { createTasks } from "@server/tasks/tasks";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { TypesenseRequestError } from "@server/typesense/errors";
import { fixedNamespace } from "@server/typesense/namespace";
import { ADMIN_KEY_ACTIONS, adminKeyCollectionsPattern } from "@server/typesense/naming";
import Alias from "typesense/lib/Typesense/Alias";
import Aliases from "typesense/lib/Typesense/Aliases";
import Documents from "typesense/lib/Typesense/Documents";
import {
  articleLine,
  collectionLine,
  type JsonlServer,
  pageLine,
  productLine,
  startJsonlServer,
  syntheticProductsJsonl,
  variantLine,
} from "../support/bulk";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { idleTaskDeps } from "../support/tasks";

const SHOP_ID = "880001";
const NS = `s${SHOP_ID}`;
const PRODUCTS = 30;
const VARIANTS = 3;
const page = { hasNextPage: false, endCursor: null };

let ts: TypesenseHandle;
let files: JsonlServer;
let cluster: TypesenseCluster;
let onBulkRun: (kind: string) => Promise<void> = async () => undefined;
let onBulkStatus: (gid: string) => Promise<string> = async () => "COMPLETED";
let productsFile = "products";
const operations = new Map<string, string>();
const cancelled: Array<string> = [];
let queued: Array<[RefetchResource, ReadonlyArray<string>]> = [];
// products as shopify answers a refetch after an edit, by numeric id
const edited = new Map<string, unknown>();
const productIdQueries: Array<unknown> = [];
// the storefront api's best-selling order, a page of product ids per entry. null answers with no data
let bestSelling: ReadonlyArray<ReadonlyArray<number>> | null = [];
// reads of the order that answer with no data before the rest answer bestSelling
let bestSellingFailures = 0;
// the store's metafield definitions, as the admin api lists them for each owner type
let definitions: ReadonlyArray<Record<string, unknown> & { readonly ownerType: string }> = [];
// metaobjects by gid, as nodes(ids:) answers them
const metaobjects = new Map<string, unknown>();

const FABRIC = "gid://shopify/MetaobjectDefinition/5";
const LINEN = "gid://shopify/Metaobject/21";

const definitionNode = (ownerType: string, key: string, type: string, name = key) => ({
  ownerType,
  namespace: "custom",
  key,
  name,
  type: { name: type },
  validations: type.endsWith("metaobject_reference") ? [{ name: "metaobject_definition_id", value: FABRIC }] : [],
});

// the selection asks for each definition through an alias named for its place in the sorted list
const MATERIAL = definitionNode("PRODUCT", "material", "single_line_text_field");
const FABRICS = definitionNode("PRODUCT", "fabric", "list.metaobject_reference");
const FINISH = definitionNode("PRODUCTVARIANT", "finish", "single_line_text_field");

const gids = (variables: Record<string, unknown>): ReadonlyArray<string> =>
  Array.isArray(variables.ids) ? variables.ids.map(String) : [];

const numeric = (gid: unknown) => String(gid).split("/").pop() ?? "";

const refetchNode = (
  id: number,
  edit: { readonly title: string; readonly price: string; readonly updatedAt: string },
) => ({
  ...productLine(id),
  title: edit.title,
  updatedAt: edit.updatedAt,
  variants: {
    pageInfo: page,
    nodes: [1, 2, 3].map((index) => {
      const { __parentId: _, ...variant } = variantLine(id, index);
      const price = index === 1 ? edit.price : variant.price;
      return { ...variant, price, updatedAt: edit.updatedAt, media: { nodes: [] } };
    }),
  },
  media: { nodes: [] },
  collections: { pageInfo: page, nodes: [{ id: "gid://shopify/Collection/501", handle: "winter" }] },
});

const cancelledKinds = () => cancelled.map((gid) => operations.get(gid));

const responses: FakeResponses = {
  ...shopDetailsResponse(SHOP_ID),
  typesensePublications: {
    publications: {
      pageInfo: page,
      nodes: [
        { id: "gid://shopify/Publication/9", catalog: { apps: { nodes: [{ handle: "pos" }] } } },
        { id: "gid://shopify/Publication/1", catalog: { apps: { nodes: [{ handle: "online_store" }] } } },
      ],
    },
  },
  typesenseCollectionIds: {
    collections: {
      pageInfo: page,
      nodes: [
        { id: "gid://shopify/Collection/501", sortOrder: "MANUAL" },
        { id: "gid://shopify/Collection/502", sortOrder: "BEST_SELLING" },
      ],
    },
  },
  typesenseCollectionProducts: {
    collection: {
      sortOrder: "MANUAL",
      products: { pageInfo: page, nodes: [5, 1, 2].map((id) => ({ id: `gid://shopify/Product/${id}` })) },
    },
  },
  typesenseProductIds: (variables: Record<string, unknown>) => {
    productIdQueries.push(variables.query);
    return {
      products: { pageInfo: page, nodes: [...edited.keys()].map((id) => ({ id: `gid://shopify/Product/${id}` })) },
    };
  },
  typesenseProductsRefetch: (variables: Record<string, unknown>) => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => edited.get(numeric(gid)) ?? null),
  }),
  // the reconcile after an articles build finds nothing new
  typesenseArticleIds: { articles: { pageInfo: page, nodes: [] } },
  typesenseBlogIds: { blogs: { pageInfo: page, nodes: [] } },
  typesenseMetafieldDefinitions: (variables: Record<string, unknown>) => ({
    metafieldDefinitions: {
      pageInfo: page,
      nodes: definitions.filter((d) => d.ownerType === variables.ownerType).map(({ ownerType: _, ...node }) => node),
    },
  }),
  typesenseMetaobjectDefinitionTypes: (variables: Record<string, unknown>) => ({
    nodes: gids(variables).map((id) => ({ id, type: "fabric" })),
  }),
  typesenseMetaobjects: (variables: Record<string, unknown>) => ({
    nodes: gids(variables).map((id) => metaobjects.get(id) ?? null),
  }),
  typesenseTaxonomyValues: (variables: Record<string, unknown>) => ({ nodes: gids(variables).map(() => null) }),
  typesenseBulkRunning: { bulkOperations: { nodes: [] } },
  typesenseBulkRun: async (variables: Record<string, unknown>) => {
    const query = String(variables.query);
    // the products query names collections too, so it is matched first
    const kind = ["products", "collections", "articles", "pages"].find((k) => query.includes(`${k} {`)) ?? "?";
    const gid = `gid://shopify/BulkOperation/${operations.size + 1}`;
    operations.set(gid, kind);
    await onBulkRun(kind);
    return { bulkOperationRunQuery: { bulkOperation: { id: gid, status: "CREATED" }, userErrors: [] } };
  },
  typesenseBulkCancel: (variables: Record<string, unknown>) => {
    const gid = String(variables.id);
    cancelled.push(gid);
    return { bulkOperationCancel: { bulkOperation: { id: gid, status: "CANCELING" }, userErrors: [] } };
  },
  typesenseBulkStatus: async (variables: Record<string, unknown>) => {
    const gid = String(variables.id);
    const status = await onBulkStatus(gid);
    const kind = operations.get(gid);
    return {
      bulkOperation: {
        status,
        errorCode: status === "FAILED" ? "INTERNAL_SERVER_ERROR" : null,
        objectCount: "0",
        url: status === "COMPLETED" ? files.url(kind === "products" ? productsFile : (kind ?? "?")) : null,
      },
    };
  },
};

const storefrontResponses: FakeResponses = {
  typesenseBestSelling: (variables: Record<string, unknown>) => {
    if (bestSellingFailures > 0) {
      bestSellingFailures -= 1;
      return null;
    }
    if (bestSelling === null) {
      return null;
    }
    const at = variables.after === null ? 0 : Number(variables.after);
    return {
      products: {
        pageInfo: { hasNextPage: at + 1 < bestSelling.length, endCursor: String(at + 1) },
        nodes: (bestSelling[at] ?? []).map((id) => ({ id: `gid://shopify/Product/${id}` })),
      },
    };
  },
};

interface Options {
  readonly namespace?: string;
  readonly settings?: Partial<IndexSettings>;
  readonly documentsPerRequest?: number;
  readonly indexer?: (indexer: Indexer) => Indexer;
  readonly builds?: (builds: Builds) => Builds;
  // the reindex's own requests, the other services keep the bootstrap key
  readonly cluster?: TypesenseCluster;
}

const services = (options: Options = {}) => {
  const admin = fakeShopifyAdmin(responses, storefrontResponses);
  const namespace = fixedNamespace(options.namespace ?? NS);
  const store = createStateStore({ cluster, namespace, now: Date.now, log: silentLogger });
  const builds = createBuilds({ store, now: Date.now });
  const deleteLog = createDeleteLog();
  const indexer = createIndexer({
    cluster,
    namespace,
    queueRefetch: (resource, ids) => queued.push([resource, ids]),
    now: Date.now,
  });
  const errors: Array<string> = [];
  const lines: Array<Record<string, unknown>> = [];
  const log = createLogger({
    level: "info",
    now: Date.now,
    write: (line) => {
      const entry: Record<string, unknown> = JSON.parse(line);
      lines.push(entry);
      if (entry.level === "error") {
        errors.push(String(entry.msg));
      }
    },
  });
  const shopDetails = createShopDetails({ admin });
  const settings = { ...defaultIndexSettings, ...options.settings };
  const catalog = createCatalog({ admin, settings: { idsPerRequest: 50 } });
  const bulk = createBulk({ admin, fetch, log: silentLogger, settings: { pollSeconds: 1 } });
  const writer = createWriter({
    cluster,
    settings: { documentsPerRequest: options.documentsPerRequest ?? 1000, timeoutSeconds: 60, retrySeconds: 0 },
    now: Date.now,
  });
  const reindex = createFullReindex({
    cluster: options.cluster ?? cluster,
    namespace,
    shopDetails,
    settings,
    store,
    builds: options.builds?.(builds) ?? builds,
    deleteLog,
    catalog,
    bulk,
    writer,
    indexer: options.indexer?.(indexer) ?? indexer,
    log,
    now: Date.now,
  });
  const refetch = createRefetch({
    cluster,
    namespace,
    shopDetails,
    settings,
    catalog,
    writer,
    indexer,
    log: silentLogger,
    now: Date.now,
  });
  const reconcile = createReconcile({
    cluster,
    namespace,
    settings,
    contentIntervalMinutes: 15,
    catalog,
    bulk,
    refetch,
    store,
    log: silentLogger,
    now: Date.now,
  });
  const tasks = createTasks({ ...idleTaskDeps(store), fullReindex: reindex, refetch, reconcile, builds, store });
  return { reindex, refetch, reconcile, tasks, admin, builds, store, deleteLog, indexer, errors, lines };
};

let app: ReturnType<typeof services>;

const docsIn = async (collection: string): Promise<Array<Record<string, unknown>>> =>
  (await cluster.client.collections(collection).documents().export())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): Record<string, unknown> => JSON.parse(line));

const fieldsIn = async (collection: string, field: string) =>
  (await docsIn(collection)).map((d) => String(d[field])).toSorted((a, b) => a.localeCompare(b));

const aliasTarget = (alias: string) =>
  cluster.client
    .aliases(alias)
    .retrieve()
    .then(
      (found) => found.collection_name,
      () => null,
    );

const collectionNames = async () => (await cluster.client.collections().retrieve()).map((c) => c.name);

// each rule's term and the products it boosts
const boostRules = async (set: string) =>
  (await cluster.client.curationSets(set).items().retrieve())
    .map((item) => [item.rule.query ?? "", item.sort_by?.match(/product_id:\[([^\]]*)\]/)?.[1]] as const)
    .toSorted(([a], [b]) => a.localeCompare(b));

// the cluster, running hook once a named request has answered
const hooked = (hook: (operation: string) => Promise<void>): TypesenseCluster => ({
  client: cluster.client,
  request: async (operation, f) => {
    const answered = await cluster.request(operation, f);
    await hook(operation);
    return answered;
  },
});

const linkThenDelete = async (alias: string, kept: string, gone: string) => {
  for (const name of [kept, gone]) {
    await cluster.client.synonymSets(name).upsert({ items: [] });
    await cluster.client.curationSets(name).upsert({ items: [] });
  }
  await cluster.client.collections(alias).update({ synonym_sets: [gone, kept], curation_sets: [kept, gone] });
  await cluster.client.synonymSets(gone).delete();
  await cluster.client.curationSets(gone).delete();
};

const latest = async (resource: string) => (await app.builds.recent(resource)).unwrap()[0];

const lines = (records: ReadonlyArray<unknown>) => records.map((r) => JSON.stringify(r) + "\n").join("");

const cancelAfterProgress = (builds: Builds): Builds => ({
  ...builds,
  addProgress: (buildId, written, failed) =>
    builds.addProgress(buildId, written, failed).then(async (result) => {
      (await builds.cancel("products")).unwrap();
      return result;
    }),
});

const cancelWhileSwapping = (builds: Builds): Builds => ({
  ...builds,
  setStatus: (buildId, status, error) =>
    builds.setStatus(buildId, status, error).then(async (result) => {
      if (status === "SWAPPING") {
        (await builds.cancel("products")).unwrap();
      }
      return result;
    }),
});

beforeAll(async () => {
  [ts, files] = await Promise.all([startTypesense(), startJsonlServer()]);
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  files.set(
    "products",
    syntheticProductsJsonl({
      products: PRODUCTS,
      variantsPerProduct: VARIANTS,
      collections: [{ id: "gid://shopify/Collection/501", handle: "winter" }],
    }),
  );
  files.set(
    "products-many",
    syntheticProductsJsonl({ products: 150, variantsPerProduct: 1, firstId: 1000 }) +
      lines([
        { ...productLine(2000), status: "BOGUS" },
        variantLine(2000, 1),
        productLine(2001),
        { ...variantLine(2001, 1), createdAt: "not a date" },
      ]),
  );
  files.set(
    "products-hidden",
    lines([
      productLine(1),
      variantLine(1, 1),
      ...Array.from({ length: 300 }, (_, i) => [
        { ...productLine(i + 2), status: "DRAFT" },
        variantLine(i + 2, 1),
      ]).flat(),
    ]),
  );
  files.set(
    "collections",
    lines([collectionLine("501", "winter", "MANUAL", 3), collectionLine("502", "best", "BEST_SELLING", 0)]),
  );
  files.set(
    "articles",
    lines([
      articleLine("601"),
      articleLine("602", { isPublished: false }),
      articleLine("603", { isPublished: false, publishedAt: "2099-01-01T00:00:00Z" }),
      articleLine("604", { tags: ["typesense-ignore"] }),
      { ...articleLine("605"), blog: null },
    ]),
  );
  files.set("pages", lines([pageLine("801"), pageLine("802", { title: "Draft [hidden]" })]));
  files.set(
    "products-metafields",
    lines([
      {
        ...productLine(1),
        mf0: { value: JSON.stringify([LINEN, "gid://shopify/Metaobject/99"]) },
        mf1: { value: "Cotton" },
      },
      { ...variantLine(1, 1), mf0: { value: "Matte" } },
      { ...variantLine(1, 2), mf0: null },
      { ...productLine(2), mf0: null, mf1: null },
      { ...variantLine(2, 1), mf0: null },
    ]),
  );
  files.set(
    "products-two-definitions",
    lines([{ ...productLine(1), mf0: { value: "Cotton" }, mf1: { value: "Soft" } }, variantLine(1, 1)]),
  );
  files.set(
    "products-sale",
    lines([productLine(1), variantLine(1, 1), { ...productLine(2), tags: ["synthetic", "Sale"] }, variantLine(2, 1)]),
  );
  files.set(
    "products-boosted",
    lines([
      { ...productLine(1), searchBoosts: { value: JSON.stringify(["Snowboard", "t-shirt"]) } },
      variantLine(1, 1),
      { ...productLine(2), searchBoosts: { value: JSON.stringify(["snowboard"]) } },
      variantLine(2, 1),
      { ...productLine(3), status: "DRAFT", searchBoosts: { value: JSON.stringify(["snowboard"]) } },
      variantLine(3, 1),
      productLine(4),
      variantLine(4, 1),
    ]),
  );
  files.set(
    "products-boosted-later",
    lines([
      { ...productLine(1), searchBoosts: { value: JSON.stringify(["Snowboard"]) } },
      variantLine(1, 1),
      productLine(2),
      variantLine(2, 1),
    ]),
  );
  app = services();
});

afterEach(() => {
  vi.restoreAllMocks();
  onBulkRun = async () => undefined;
  onBulkStatus = async () => "COMPLETED";
  productsFile = "products";
  cancelled.length = 0;
  queued = [];
  edited.clear();
  productIdQueries.length = 0;
  bestSelling = [];
  bestSellingFailures = 0;
  definitions = [];
  metaobjects.clear();
});

afterAll(async () => {
  await Promise.all([ts?.stop(), files?.close()]);
});

describe("full reindex", () => {
  it("builds products behind the alias and replays a delete received during the build", async () => {
    onBulkRun = async (kind) => {
      if (kind === "products") {
        app.deleteLog.record("products", "3");
        await app.indexer.removeProducts(["3"]);
      }
    };
    const outcome = (await app.reindex.run("products", "startup")).unwrap();
    expect(outcome?.report).toMatchObject({ written: PRODUCTS * VARIANTS, failed: 0 });

    expect(await aliasTarget(`${NS}_products`)).toBe(`${NS}_products__${outcome?.buildId}`);
    const docs = await docsIn(`${NS}_products`);
    expect(docs).toHaveLength((PRODUCTS - 1) * VARIANTS);
    expect(docs.some((d) => d.product_id === "3")).toBe(false);
    expect(docs.find((d) => d.id === "101")).toMatchObject({
      product_id: "1",
      recently_ordered_count: 0,
      collection_ids: ["501"],
      collection_positions: { "501": 2 },
      image: "https://cdn.example.com/1-1.jpg",
      category: { lvl1: "Sporting Goods > Winter Sports" },
    });
    expect(docs.find((d) => d.id === "401")?.collection_positions).toEqual({});

    const build = await latest("products");
    expect(build).toMatchObject({
      id: outcome?.buildId,
      status: "DONE",
      docsWritten: PRODUCTS * VARIANTS,
      docsFailed: 0,
      bulkOperationGid: expect.any(String),
    });
    expect(build?.error).toBeUndefined();
    expect(app.builds.active()).toEqual([]);
    const hash = (await app.store.get("schema", stateIds.schema("products"))).unwrap();
    expect(hash?.schemaHash).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome?.startedAt).toBe(build?.startedAt);
  });

  it("ranks each product by its place in the storefront api's best-selling order, over every page", async () => {
    bestSelling = [[7, 1], [2]];
    const fresh = services();
    (await fresh.reindex.run("products", "manual")).unwrap();
    const ranks = new Map((await docsIn(`${NS}_products`)).map((d) => [d.id, d.best_selling_rank]));
    expect([ranks.get("701"), ranks.get("101"), ranks.get("103"), ranks.get("201"), ranks.get("401")]).toEqual([
      1,
      2,
      2,
      3,
      undefined,
    ]);
    const asked = fresh.admin.calls.filter((c) => c.operation === "typesenseBestSelling");
    expect(asked.map((c) => c.variables.after)).toEqual([null, "1"]);
  });

  it("builds each metafield definition's values into the products, with a metaobject's name and swatch", async () => {
    definitions = [MATERIAL, FABRICS, FINISH];
    metaobjects.set(LINEN, {
      id: LINEN,
      type: "fabric",
      displayName: "Linen",
      fields: [{ key: "swatch", type: "color", value: "#c8b99a", reference: null }],
    });
    productsFile = "products-metafields";
    const outcome = (await app.reindex.run("products", "manual")).unwrap();
    expect(outcome?.report).toMatchObject({ written: 3, failed: 0 });

    const product = {
      m: { custom: { material: ["Cotton"], fabric: [{ id: LINEN, name: "Linen", color: "#c8b99a" }] } },
    };
    const docs = new Map((await docsIn(`${NS}_products`)).map((d) => [d.id, d]));
    expect(docs.get("101")).toMatchObject({ p: product, v: { m: { custom: { finish: ["Matte"] } } } });
    expect(docs.get("102")).toMatchObject({ p: product });
    expect(docs.get("102")).not.toHaveProperty("v");
    expect(docs.get("201")).not.toHaveProperty("p");
    const fields = (await cluster.client.collections(`${NS}_products`).retrieve()).fields.map((f) => f.name);
    expect(fields).toEqual(
      expect.arrayContaining([
        "p.m.custom.material",
        "p.m.custom.fabric.id",
        "p.m.custom.fabric.name",
        "v.m.custom.finish",
      ]),
    );
    expect(app.admin.calls.filter((c) => c.operation === "typesenseMetaobjects").map((c) => c.variables)).toEqual([
      { ids: [LINEN, "gid://shopify/Metaobject/99"] },
    ]);
  });

  it("rebuilds products after a definition is added or changes type, and not after one is renamed", async () => {
    definitions = [MATERIAL, FABRICS, FINISH];
    productsFile = "products-metafields";
    const built = services({ namespace: "definitions" });
    (await built.reindex.run("products", "manual")).unwrap();
    expect((await built.reindex.drift()).unwrap()).toEqual([]);

    definitions = [{ ...MATERIAL, name: "Fabric content" }, FABRICS, FINISH];
    expect((await built.reindex.drift()).unwrap()).toEqual([]);
    definitions = [MATERIAL, FABRICS, FINISH, definitionNode("PRODUCT", "care", "single_line_text_field")];
    expect((await built.reindex.drift()).unwrap()).toEqual([{ resource: "products", reason: "schema_change" }]);
    definitions = [definitionNode("PRODUCT", "material", "number_integer"), FABRICS, FINISH];
    expect((await built.reindex.drift()).unwrap()).toEqual([{ resource: "products", reason: "schema_change" }]);
  });

  // the build swaps with the definitions it read at its start, and the drift check skips a resource while it builds
  it("rebuilds products again when a definition is added while a products build runs", async () => {
    const texture = definitionNode("PRODUCT", "texture", "single_line_text_field");
    definitions = [MATERIAL];
    productsFile = "products-two-definitions";
    const racing = services({ namespace: "definitions-race" });
    onBulkRun = async (kind) => {
      if (kind === "products") {
        definitions = [MATERIAL, texture];
      }
    };
    expect((await racing.tasks.run("sync.full-reindex", { resource: "products", reason: "manual" })).isOk()).toBe(true);
    await vi.waitFor(
      async () => {
        const recent = (await racing.builds.recent("products")).unwrap();
        expect(recent.map((b) => [b.reason, b.status, b.docsFailed])).toEqual([
          ["schema_change", "DONE", 0],
          ["manual", "DONE", 0],
        ]);
      },
      { timeout: 20_000, interval: 100 },
    );
    expect((await docsIn("definitions-race_products")).map((d) => d.p)).toEqual([
      { m: { custom: { material: ["Cotton"], texture: ["Soft"] } } },
    ]);
  });

  it("builds products without ranks when the best-selling order cannot be read", async () => {
    bestSelling = null;
    const outcome = (await app.reindex.run("products", "manual")).unwrap();
    expect(outcome?.report).toMatchObject({ written: PRODUCTS * VARIANTS, failed: 0 });
    expect((await docsIn(`${NS}_products`)).some((d) => "best_selling_rank" in d)).toBe(false);
  });

  it("ranks the new index with the order read after the swap when the build could not read it", async () => {
    bestSelling = [[7, 1], [2]];
    bestSellingFailures = 1;
    expect((await app.tasks.run("sync.full-reindex", { resource: "products", reason: "manual" })).isOk()).toBe(true);
    const startedAt = (await latest("products"))?.startedAt ?? "";
    // the refresh and the reconcile run in the background once the build task has finished
    await vi.waitFor(
      async () => {
        const bookmark = (await app.store.get("reconcile", stateIds.reconcile("products", "updated_at"))).unwrap();
        expect(app.reconcile.running()).toEqual([]);
        expect(Date.parse(bookmark?.lastStartedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(startedAt));
        const ranks = new Map((await docsIn(`${NS}_products`)).map((d) => [d.id, d.best_selling_rank]));
        expect([ranks.get("701"), ranks.get("101"), ranks.get("201"), ranks.get("401")]).toEqual([1, 2, 3, undefined]);
      },
      { timeout: 10_000, interval: 100 },
    );
  });

  it("fills every import request but the last and counts the documents that were not written", async () => {
    productsFile = "products-many";
    const imports = vi.spyOn(Documents.prototype, "import");
    const outcome = (await services({ documentsPerRequest: 40 }).reindex.run("products", "manual")).unwrap();
    expect(imports.mock.calls.map(([docs]) => (Array.isArray(docs) ? docs.length : 0))).toEqual([40, 40, 40, 31]);
    const failures = [expect.stringMatching(/^gid:\/\/shopify\/Product\/2000: /), expect.stringMatching(/^200101: /)];
    expect(outcome?.report).toEqual({ written: 150, failed: 2, failures });
    const build = await latest("products");
    expect(build).toMatchObject({ status: "DONE", docsWritten: 150, docsFailed: 2 });
    expect(build?.error?.split("\n")).toEqual(failures);
  });

  it("stops reading the staged export after an abort, even when no request is due", async () => {
    productsFile = "products-hidden";
    const progress: Array<[number, number]> = [];
    const cancelling = services({
      documentsPerRequest: 1,
      builds: (builds) => ({
        ...builds,
        addProgress: (buildId, written, failed) => {
          progress.push([written, failed]);
          return builds.addProgress(buildId, written, failed).then(async (result) => {
            (await builds.cancel("products")).unwrap();
            return result;
          });
        },
      }),
    });
    const result = await cancelling.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("BuildCancelled");
    // a build that read on to the end would report progress again from its last flush
    expect(progress).toEqual([[1, 0]]);
  });

  it("reports a built resource whose stored schema hash no longer matches", async () => {
    expect((await app.reindex.drift()).unwrap()).toEqual([]);
    const stored = (await app.store.get("schema", stateIds.schema("products"))).unwrap();
    await app.store.put("schema", stateIds.schema("products"), { schemaHash: "outdated" });
    expect((await app.reindex.drift()).unwrap()).toEqual([{ resource: "products", reason: "schema_change" }]);
    if (stored !== null) {
      await app.store.put("schema", stateIds.schema("products"), stored);
    }
  });

  it("reports products and articles built with settings their documents depend on that have changed since", async () => {
    const namespace = "drifted";
    const built = services({ namespace, settings: { articles: true } });
    (await built.reindex.run("products", "manual")).unwrap();
    (await built.reindex.run("articles", "manual")).unwrap();
    expect((await built.reindex.drift()).unwrap()).toEqual([]);

    const unchanged = services({
      namespace,
      settings: { articles: true, ignoreTags: ["Algolia-Ignore ", "typesense-ignore", "algolia-ignore"], b2b: true },
    });
    expect((await unchanged.reindex.drift()).unwrap()).toEqual([]);

    const changed = services({ namespace, settings: { articles: true, ignoreTags: ["typesense-ignore", "news"] } });
    expect((await changed.reindex.drift()).unwrap()).toEqual([
      { resource: "products", reason: "settings_change" },
      { resource: "articles", reason: "settings_change" },
    ]);
  });

  it("rebuilds after a probe finds changed settings and leaves out what they now ignore", async () => {
    const namespace = "resettled";
    productsFile = "products-sale";
    const built = services({ namespace, settings: { articles: true } });
    (await built.reindex.run("products", "manual")).unwrap();
    (await built.reindex.run("articles", "manual")).unwrap();
    expect(
      (await docsIn(`${namespace}_products`)).map((d) => String(d.id)).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["101", "201"]);
    expect((await docsIn(`${namespace}_articles`)).map((d) => d.id)).toEqual(["601"]);

    const changed = services({
      namespace,
      settings: { articles: true, ignoreTags: ["typesense-ignore", "sale", "news"] },
    });
    (await changed.tasks.run("connection.probe", {})).unwrap();
    await vi.waitFor(
      async () => {
        for (const resource of ["products", "articles"]) {
          expect((await changed.builds.recent(resource)).unwrap()[0]).toMatchObject({
            reason: "settings_change",
            status: "DONE",
          });
        }
        expect(changed.reconcile.running()).toEqual([]);
      },
      { timeout: 10_000, interval: 100 },
    );
    expect((await docsIn(`${namespace}_products`)).map((d) => d.id)).toEqual(["101"]);
    expect(await docsIn(`${namespace}_articles`)).toEqual([]);
    expect((await changed.reindex.drift()).unwrap()).toEqual([]);
  });

  it("leaves a resource out while its build runs, since that build records the current settings", async () => {
    const namespace = "rebuilding";
    (await services({ namespace }).reindex.run("products", "manual")).unwrap();
    const changed = services({ namespace, settings: { ignoreTags: ["typesense-ignore", "sale"] } });
    let during: unknown;
    onBulkRun = async (kind) => {
      if (kind === "products") {
        during = (await changed.reindex.drift()).unwrap();
      }
    };
    (await changed.reindex.run("products", "manual")).unwrap();
    expect(during).toEqual([]);
    expect((await changed.reindex.drift()).unwrap()).toEqual([]);
  });

  it("reads an index built before settings were recorded as built with none", async () => {
    const built = services({ namespace: "unrecorded", settings: { articles: true } });
    for (const resource of ["products", "collections", "articles"] as const) {
      (await built.reindex.run(resource, "manual")).unwrap();
      const stored = (await built.store.get("schema", stateIds.schema(resource))).unwrap();
      await built.store.put("schema", stateIds.schema(resource), { schemaHash: stored?.schemaHash ?? "" });
    }
    expect((await built.reindex.drift()).unwrap()).toEqual([
      { resource: "products", reason: "settings_change" },
      { resource: "articles", reason: "settings_change" },
    ]);
  });

  it("swaps the alias on the next build and drops the previous collection", async () => {
    const before = await aliasTarget(`${NS}_products`);
    const outcome = (await app.reindex.run("products", "manual")).unwrap();
    const after = await aliasTarget(`${NS}_products`);
    expect(after).toBe(`${NS}_products__${outcome?.buildId}`);
    const names = await collectionNames();
    expect(names.filter((n) => n.startsWith(`${NS}_products__`))).toEqual([after]);
    expect(names).not.toContain(before);
  });

  it("carries an edit made during a build over with the reconcile the build submits", async () => {
    onBulkRun = async (kind) => {
      if (kind === "products") {
        edited.set(
          "4",
          refetchNode(4, { title: "Product 4 renamed", price: "99.00", updatedAt: new Date().toISOString() }),
        );
      }
    };
    expect((await app.tasks.run("sync.full-reindex", { resource: "products", reason: "manual" })).isOk()).toBe(true);
    const build = await latest("products");
    expect(build?.status).toBe("DONE");
    const startedAt = build?.startedAt ?? "";
    // the reconcile runs in the background once the build task has finished
    await vi.waitFor(
      async () => {
        const bookmark = (await app.store.get("reconcile", stateIds.reconcile("products", "updated_at"))).unwrap();
        expect(app.reconcile.running()).toEqual([]);
        expect(Date.parse(bookmark?.lastStartedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(startedAt));
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(productIdQueries).toEqual([`updated_at:>='${startedAt.slice(0, 19)}Z'`]);

    const docs = await docsIn(`${NS}_products`);
    expect(docs).toHaveLength(PRODUCTS * VARIANTS);
    const variants = docs
      .filter((d) => d.product_id === "4")
      .toSorted((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(variants.map((d) => [d.id, d.title, d.price])).toEqual([
      ["401", "Product 4 renamed", 99],
      ["402", "Product 4 renamed", 12],
      ["403", "Product 4 renamed", 13],
    ]);
    expect(docs.find((d) => d.id === "501")?.title).toBe("Product 5");
  });

  it("builds the collections that are published and not empty", async () => {
    (await app.reindex.run("collections", "manual")).unwrap();
    expect((await docsIn(`${NS}_collections`)).map((d) => d.id)).toEqual(["501"]);
  });

  it("replays a collection deleted during the build and refetches the products that listed it", async () => {
    onBulkRun = async (kind) => {
      if (kind === "collections") {
        app.deleteLog.record("collections", "501");
        (await app.indexer.removeCollection("501")).unwrap();
      }
    };
    (await app.reindex.run("collections", "manual")).unwrap();
    expect(await docsIn(`${NS}_collections`)).toEqual([]);
    const listed = Array.from({ length: PRODUCTS }, (_, i) => String(i + 1));
    expect(queued.map(([resource, ids]) => [resource, ids.toSorted()])).toEqual([
      ["products", listed.toSorted()],
      ["products", listed.toSorted()],
    ]);
  });

  it("builds the articles and pages the online store shows and counts a record that does not decode", async () => {
    const content = services({ settings: { articles: true, pages: true } });
    expect((await content.reindex.missingAliases()).unwrap()).toEqual(expect.arrayContaining(["articles", "pages"]));
    const articles = (await content.reindex.run("articles", "manual")).unwrap();
    expect(articles?.report).toMatchObject({ written: 1, failed: 1 });
    expect(articles?.report.failures[0]).toContain("gid://shopify/Article/605");
    expect(await docsIn(`${NS}_articles`)).toEqual([
      expect.objectContaining({ id: "601", blog: expect.objectContaining({ id: "71", handle: "journal" }) }),
    ]);
    (await content.reindex.run("pages", "manual")).unwrap();
    expect((await docsIn(`${NS}_pages`)).map((d) => d.id)).toEqual(["801"]);
    const missing = (await content.reindex.missingAliases()).unwrap();
    expect(missing).not.toContain("articles");
    expect(missing).not.toContain("pages");
    expect((await content.reindex.drift()).unwrap()).toEqual([]);
  });

  it("skips a resource that is not indexed", async () => {
    const before = await collectionNames();
    const skipping = services({ settings: { collections: false } });
    expect((await skipping.reindex.run("collections", "manual")).unwrap()).toBeNull();
    expect(await collectionNames()).toEqual(before);
    expect((await skipping.reindex.missingAliases()).unwrap()).toEqual([]);
  });

  it("builds nothing for a missing index that another build has made since", async () => {
    const live = await aliasTarget(`${NS}_products`);
    const newest = (await latest("products"))?.id;
    expect(live).not.toBeNull();
    expect((await app.reindex.run("products", "startup")).unwrap()).toBeNull();
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
    expect((await latest("products"))?.id).toBe(newest);
  });

  it("builds nothing for a missing index while another build of it runs", async () => {
    const during: Array<Awaited<ReturnType<typeof app.reindex.run>>> = [];
    onBulkStatus = async () => {
      if (during.length === 0) {
        during.push(await app.reindex.run("products", "startup"));
      }
      return "COMPLETED";
    };
    (await app.reindex.run("products", "manual")).unwrap();
    expect(during.map((result) => result.isOk() && result.value)).toEqual([null]);
  });

  it("rebuilds at a retry of a first build whose steps after the swap failed", async () => {
    await cluster.client.aliases(`${NS}_products`).delete();
    const lagging = new TypesenseRequestError({
      operation: "collections.documents.delete",
      status: 503,
      message: "Not Ready or Lagging",
    });
    const failing = services({
      indexer: (indexer) => ({ ...indexer, removeProducts: () => Promise.resolve(Result.err(lagging)) }),
    });
    onBulkRun = async (kind) => {
      if (kind === "products") {
        failing.deleteLog.record("products", "7");
      }
    };
    const first = await failing.reindex.run("products", "startup");
    expect(first.isErr() && first.error._tag).toBe("BuildFinishFailed");
    onBulkRun = async () => undefined;
    const retried = (await app.reindex.run("products", "startup")).unwrap();
    expect(retried).not.toBeNull();
    expect(await aliasTarget(`${NS}_products`)).toBe(`${NS}_products__${retried?.buildId}`);
    expect((await latest("products"))?.error).toBeUndefined();
  });

  it("reads no manual collection order for products when collections are not indexed", async () => {
    const without = services({ settings: { collections: false } });
    (await without.reindex.run("products", "manual")).unwrap();
    expect(without.admin.calls.map((c) => c.operation)).not.toContain("typesenseCollectionIds");
    expect((await docsIn(`${NS}_products`)).find((d) => d.id === "101")?.collection_ids).toBeUndefined();
  });

  it("marks builds left by a stopped process failed and drops the collections no alias points at", async () => {
    const orphan = `${NS}_collections__1`;
    await cluster.client.collections().create({ name: orphan, fields: [{ name: "title", type: "string" }] });
    await app.store.put("build", stateIds.build("collections", "1"), {
      resource: "collections",
      status: "RUNNING",
      reason: "manual",
      physicalName: orphan,
      docsWritten: 0,
      docsFailed: 0,
    });
    const live = await aliasTarget(`${NS}_products`);
    const liveId = live?.split("__")[1] ?? "";
    const liveBuild = (await app.builds.recent("products")).unwrap().find((b) => b.id === liveId);
    if (live === null || liveBuild === undefined) {
      throw new Error("the products build is missing");
    }
    const { id: _, ...state } = liveBuild;
    await app.store.put("build", stateIds.build("products", liveId), { ...state, status: "SWAPPING" });

    expect((await app.reindex.recoverAbandoned()).unwrap()).toBe(2);
    const names = await collectionNames();
    expect(names).not.toContain(orphan);
    expect(names).toContain(live);
    const recent = (await app.builds.recent()).unwrap();
    for (const id of ["1", liveId]) {
      expect(recent.find((b) => b.id === id)).toMatchObject({ status: "FAILED", error: "process restarted" });
    }
    expect((await app.builds.abandoned()).unwrap()).toEqual([]);
  });

  it("refuses a second build of a resource and drops the collection of a cancelled one", async () => {
    const live = await aliasTarget(`${NS}_products`);
    const refused: Array<Awaited<ReturnType<typeof app.reindex.run>>> = [];
    onBulkStatus = async () => {
      if (refused.length === 0) {
        refused.push(await app.reindex.run("products", "manual"));
        (await app.builds.cancel("products")).unwrap();
      }
      return "RUNNING";
    };
    const result = await app.reindex.run("products", "manual");
    expect(refused.map((r) => r.isErr() && r.error._tag)).toEqual(["BuildInProgress"]);
    expect(result.isErr() && result.error._tag).toBe("BuildCancelled");
    expect(cancelledKinds()).toEqual(["products"]);
    expect((await latest("products"))?.status).toBe("CANCELLED");
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([live]);
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
  });

  it("cancels a products export the build was cancelled while starting", async () => {
    onBulkRun = async (kind) => {
      if (kind === "products") {
        (await app.builds.cancel("products")).unwrap();
      }
    };
    const result = await app.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("BuildCancelled");
    expect(cancelledKinds()).toEqual(["products"]);
    expect((await latest("products"))?.status).toBe("CANCELLED");
  });

  it("cancels the build when the caller aborts", async () => {
    const live = await aliasTarget(`${NS}_products`);
    const controller = new AbortController();
    onBulkStatus = async () => {
      if (controller.signal.aborted) {
        return "COMPLETED";
      }
      controller.abort();
      return "RUNNING";
    };
    const result = await app.reindex.run("products", "manual", { signal: controller.signal });
    expect(result.isErr() && result.error._tag).toBe("BuildCancelled");
    expect(cancelledKinds()).toEqual(["products"]);
    expect((await latest("products"))?.status).toBe("CANCELLED");
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([live]);
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
  });

  it("fails a build whose export failed, drops its collection and leaves the alias", async () => {
    const live = await aliasTarget(`${NS}_products`);
    const failing = services();
    onBulkStatus = async () => "FAILED";
    const result = await failing.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("BulkOperationFailed");
    expect(await latest("products")).toMatchObject({ status: "FAILED", error: "INTERNAL_SERVER_ERROR" });
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([live]);
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
    expect(failing.errors).toEqual(["full reindex failed"]);
  });

  it.each([
    ["after the last import request", cancelAfterProgress],
    ["while the build is marked swapping", cancelWhileSwapping],
  ])("stops at the swap when cancelled %s", async (_, wrap) => {
    const live = await aliasTarget(`${NS}_products`);
    const cancelling = services({ builds: wrap });
    const result = await cancelling.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("BuildCancelled");
    expect((await latest("products"))?.status).toBe("CANCELLED");
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([live]);
    expect(cancelling.errors).toEqual([]);
  });

  it("records a build cancelled after its swap as done", async () => {
    const late = services({
      builds: (builds) => ({
        ...builds,
        setStatus: async (buildId, status, error) => {
          if (status === "DONE") {
            (await builds.cancel("products")).unwrap();
          }
          return builds.setStatus(buildId, status, error);
        },
      }),
    });
    const outcome = (await late.reindex.run("products", "manual")).unwrap();
    expect(await latest("products")).toMatchObject({ id: outcome?.buildId, status: "DONE" });
    expect(await aliasTarget(`${NS}_products`)).toBe(`${NS}_products__${outcome?.buildId}`);
  });

  it("records a step that failed after the swap on the live build and returns it with the start time", async () => {
    const before = await aliasTarget(`${NS}_products`);
    const lagging = new TypesenseRequestError({
      operation: "collections.documents.delete",
      status: 503,
      message: "Not Ready or Lagging",
    });
    const failing = services({
      indexer: (indexer) => ({ ...indexer, removeProducts: () => Promise.resolve(Result.err(lagging)) }),
    });
    onBulkRun = async (kind) => {
      if (kind === "products") {
        failing.deleteLog.record("products", "7");
      }
    };
    const result = await failing.reindex.run("products", "manual");
    const build = await latest("products");
    if (!result.isErr() || result.error._tag !== "BuildFinishFailed") {
      throw new Error(`expected a failure after the swap, got ${JSON.stringify(result)}`);
    }
    expect(result.error).toMatchObject({ buildId: build?.id, resource: "products", startedAt: build?.startedAt });
    expect(result.error.retryable).toBe(true);
    expect(build).toMatchObject({ status: "DONE", error: "delete replay failed: Not Ready or Lagging" });
    const after = `${NS}_products__${build?.id}`;
    expect(await aliasTarget(`${NS}_products`)).toBe(after);
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([after]);
    expect(before).not.toBe(after);
    expect((await failing.store.get("schema", stateIds.schema("products"))).unwrap()?.schemaHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(failing.errors).toEqual(["delete replay failed after the swap"]);
  });

  it("lets go of the lock, the delete tracking and the new collection when the build throws", async () => {
    let thrown = false;
    const throwing = services({
      builds: (builds) => ({
        ...builds,
        markRunning: (buildId) => {
          if (!thrown) {
            thrown = true;
            throw new Error("broken invariant");
          }
          return builds.markRunning(buildId);
        },
      }),
    });
    // better-result reports a throwing callback as a panic that keeps the thrown error
    const panic = await throwing.reindex.run("products", "manual").then(
      () => null,
      (error: unknown) => error,
    );
    expect(Panic.is(panic) && panic.cause).toEqual(new Error("broken invariant"));
    const failed = await latest("products");
    expect(failed).toMatchObject({ status: "FAILED", error: "the build stopped on an unexpected error" });
    expect(throwing.builds.active()).toEqual([]);
    expect(await collectionNames()).not.toContain(`${NS}_products__${failed?.id}`);
    expect((await throwing.reindex.run("products", "manual")).isOk()).toBe(true);
  });

  it("lets go of the lock when the build throws before its collection exists", async () => {
    const unavailable = services({ settings: { indexingMode: "PRODUCT" } });
    await expect(unavailable.reindex.run("products", "manual")).rejects.toThrow("product level indexing");
    expect(unavailable.builds.active()).toEqual([]);
    expect(await latest("products")).toMatchObject({
      status: "FAILED",
      error: "the build stopped on an unexpected error",
    });
  });

  it("finishes a build whose swap took effect without an answer", async () => {
    vi.spyOn(Aliases.prototype, "upsert").mockImplementationOnce(async (name, mapping) => {
      await cluster.client.aliases().upsert(name, mapping);
      throw new Error("socket hang up");
    });
    const lost = services();
    onBulkRun = async (kind) => {
      if (kind === "products") {
        lost.deleteLog.record("products", "7");
      }
    };
    const outcome = (await lost.reindex.run("products", "manual")).unwrap();
    const physical = `${NS}_products__${outcome?.buildId}`;
    expect(await latest("products")).toMatchObject({ id: outcome?.buildId, status: "DONE" });
    expect(await aliasTarget(`${NS}_products`)).toBe(physical);
    expect((await docsIn(`${NS}_products`)).some((d) => d.product_id === "7")).toBe(false);
    expect((await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`))).toEqual([physical]);
    expect(lost.errors).toEqual([]);
  });

  it("keeps the new collection when the outcome of the swap cannot be read", async () => {
    vi.spyOn(Aliases.prototype, "upsert").mockImplementationOnce(async (name, mapping) => {
      await cluster.client.aliases().upsert(name, mapping);
      throw new Error("socket hang up");
    });
    vi.spyOn(Alias.prototype, "retrieve").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const unknown = services();
    const result = await unknown.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("TypesenseRequestError");
    const build = await latest("products");
    expect(build).toMatchObject({ status: "FAILED", error: "socket hang up" });
    const physical = `${NS}_products__${build?.id}`;
    expect(await aliasTarget(`${NS}_products`)).toBe(physical);
    expect(await collectionNames()).toContain(physical);
    expect(unknown.errors).toEqual(["build collection kept", "full reindex failed"]);
  });

  it("keeps the new collection after a swap that failed without taking effect", async () => {
    const live = await aliasTarget(`${NS}_products`);
    vi.spyOn(Aliases.prototype, "upsert").mockRejectedValueOnce(new Error("timeout of 10000ms exceeded"));
    const timedOut = services();
    const result = await timedOut.reindex.run("products", "manual");
    expect(result.isErr() && result.error._tag).toBe("TypesenseRequestError");
    const build = await latest("products");
    expect(build).toMatchObject({ status: "FAILED", error: "timeout of 10000ms exceeded" });
    expect(await aliasTarget(`${NS}_products`)).toBe(live);
    expect(await collectionNames()).toContain(`${NS}_products__${build?.id}`);
    expect(timedOut.errors).toEqual(["build collection kept", "full reindex failed"]);
  });

  it("keeps the live collection when the build throws after its swap", async () => {
    const throwing = services({
      indexer: (indexer) => ({
        ...indexer,
        removeProducts: () => {
          throw new Error("broken invariant");
        },
      }),
    });
    onBulkRun = async (kind) => {
      if (kind === "products") {
        throwing.deleteLog.record("products", "9");
      }
    };
    await expect(throwing.reindex.run("products", "manual")).rejects.toThrow("broken invariant");
    const build = await latest("products");
    expect(build).toMatchObject({ status: "FAILED", error: "the build stopped on an unexpected error" });
    const physical = `${NS}_products__${build?.id}`;
    expect(await aliasTarget(`${NS}_products`)).toBe(physical);
    expect(await collectionNames()).toContain(physical);
    expect(throwing.builds.active()).toEqual([]);
  });

  it("drops at boot every collection no build needs, never the live one or a running build's", async () => {
    const products = async () => (await collectionNames()).filter((n) => n.startsWith(`${NS}_products__`));
    const live = await aliasTarget(`${NS}_products`);
    expect((await products()).length).toBeGreaterThan(1);
    const during: Array<Set<string>> = [];
    onBulkStatus = async () => {
      if (during.length === 0) {
        (await app.reindex.recoverAbandoned()).unwrap();
        during.push(new Set(await products()));
      }
      return "COMPLETED";
    };
    const outcome = (await app.reindex.run("products", "manual")).unwrap();
    expect(during).toEqual([new Set([live, `${NS}_products__${outcome?.buildId}`])]);
  });

  it("builds every resource under a new namespace from scratch", async () => {
    const other = services({ namespace: "renamed" });
    expect((await other.reindex.missingAliases()).unwrap()).toEqual(["products", "collections"]);
    const outcome = (await other.reindex.run("products", "startup")).unwrap();
    const physical = `renamed_products__${outcome?.buildId}`;
    expect(await aliasTarget("renamed_products")).toBe(physical);
    expect(await aliasTarget(`${NS}_products`)).not.toBeNull();
    expect((await other.reindex.missingAliases()).unwrap()).toEqual(["collections"]);

    await cluster.client.collections(physical).delete();
    expect((await other.reindex.missingAliases()).unwrap()).toEqual(["products", "collections"]);
  });

  // the word in every title of the resource, and one of its documents
  it.each<[SyncResource, string, string]>([
    ["products", "product", "101"],
    ["collections", "collection", "501"],
    ["articles", "article", "601"],
    ["pages", "page", "801"],
  ])("keeps the synonym and curation sets of the live %s collection on the next build", async (resource, word, id) => {
    const tuned = services({ namespace: "tuned", settings: { articles: true, pages: true } });
    const alias = `tuned_${resource}`;
    const first = (await tuned.reindex.run(resource, "startup")).unwrap();
    const live = `${alias}__${first?.buildId}`;
    const boosts = resource === "products" ? ["tuned_boosts"] : [];
    expect(await cluster.client.collections(live).retrieve()).toMatchObject({
      synonym_sets: [],
      curation_sets: boosts,
    });

    const sets = { synonym_sets: [`${alias}_synonyms`], curation_sets: [`${alias}_curation`] };
    // a synonym applies only to fields of its locale, and the title has the shop's
    await cluster.client
      .synonymSets(`${alias}_synonyms`)
      .upsert({ items: [{ id: "zephyr", root: "zephyr", synonyms: [word], locale: "en" }] });
    await cluster.client.curationSets(`${alias}_curation`).upsert({
      items: [{ id: "featured", rule: { query: "featured", match: "exact" }, includes: [{ id, position: 1 }] }],
    });
    await cluster.client.collections(live).update(sets);

    const next = (await tuned.reindex.run(resource, "manual")).unwrap();
    expect(await aliasTarget(alias)).toBe(`${alias}__${next?.buildId}`);
    const rebuilt = await cluster.client.collections(alias).retrieve();
    expect(rebuilt).toMatchObject({ ...sets, curation_sets: [...sets.curation_sets, ...boosts] });
    expect(rebuilt.num_documents).toBeGreaterThan(0);
    const search = (q: string) =>
      cluster.client.collections<{ id: string }>(alias).documents().search({ q, query_by: "title" });
    expect((await search("zephyr")).found).toBe(rebuilt.num_documents);
    expect((await search("featured")).hits?.map((hit) => [hit.document.id, hit.curated])).toEqual([[id, true]]);
  });

  it("leaves the deleted sets the live collection still lists off the next build", async () => {
    const tuned = services({ namespace: "tuned", settings: { articles: true, pages: true } });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    const live = (await cluster.client.aliases("tuned_pages").retrieve()).collection_name;
    for (const name of ["tuned_kept", "tuned_gone"]) {
      await cluster.client.synonymSets(name).upsert({ items: [] });
      await cluster.client.curationSets(name).upsert({ items: [] });
    }
    await cluster.client
      .collections(live)
      .update({ synonym_sets: ["tuned_gone", "tuned_kept"], curation_sets: ["tuned_kept", "tuned_gone"] });
    // typesense keeps a deleted set attached
    await cluster.client.synonymSets("tuned_gone").delete();
    await cluster.client.curationSets("tuned_gone").delete();

    const next = (await tuned.reindex.run("pages", "manual")).unwrap();
    expect(await aliasTarget("tuned_pages")).toBe(`tuned_pages__${next?.buildId}`);
    expect(await cluster.client.collections("tuned_pages").retrieve()).toMatchObject({
      synonym_sets: ["tuned_kept"],
      curation_sets: ["tuned_kept"],
    });
    expect(tuned.lines.filter((line) => line.msg === "deleted set left off the new collection")).toEqual([
      expect.objectContaining({ level: "info", field: "synonym_sets", name: "tuned_gone" }),
      expect.objectContaining({ level: "info", field: "curation_sets", name: "tuned_gone" }),
    ]);
  });

  it("needs the right to list sets only once the live collection has some, and checks it before the export", async () => {
    const value = "plain-admin";
    await cluster.client.keys().create({
      value,
      description: "the admin key before sets were carried over",
      actions: ["collections:*", "documents:*", "aliases:*"],
      collections: ["^plain_.*"],
    });
    const limited = services({
      namespace: "plain",
      settings: { pages: true },
      cluster: createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(value) }),
    });
    (await limited.reindex.run("pages", "startup")).unwrap();
    const live = `plain_pages__${(await limited.reindex.run("pages", "manual")).unwrap()?.buildId}`;
    expect(await aliasTarget("plain_pages")).toBe(live);

    await cluster.client.synonymSets("plain_synonyms").upsert({ items: [] });
    await cluster.client.collections(live).update({ synonym_sets: ["plain_synonyms"] });
    const exports = operations.size;
    const result = await limited.reindex.run("pages", "manual");
    expect(result.isErr() && result.error).toMatchObject({ _tag: "TypesenseRequestError", status: 401 });
    expect(operations.size).toBe(exports);
    expect(await aliasTarget("plain_pages")).toBe(live);
    expect((await collectionNames()).filter((n) => n.startsWith("plain_pages__"))).toEqual([live]);
  });

  it("unlinks the deleted sets of a live collection at the cluster check, and its search works again", async () => {
    const tuned = services({ namespace: "unlinked", settings: { pages: true } });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    await linkThenDelete("unlinked_pages", "unlinked_kept", "unlinked_gone");
    const search = () => cluster.client.collections("unlinked_pages").documents().search({ q: "*" });
    // typesense fails every search of a collection that lists a deleted synonym set
    await expect(search()).rejects.toMatchObject({ httpStatus: 404 });

    (await tuned.tasks.run("connection.probe", {})).unwrap();
    expect(await cluster.client.collections("unlinked_pages").retrieve()).toMatchObject({
      synonym_sets: ["unlinked_kept"],
      curation_sets: ["unlinked_kept"],
    });
    expect((await search()).found).toBeGreaterThan(0);
    expect(tuned.lines.filter((line) => line.msg === "deleted set unlinked from the live collection")).toEqual([
      expect.objectContaining({ level: "warn", resource: "pages", field: "synonym_sets", name: "unlinked_gone" }),
      expect.objectContaining({ level: "warn", resource: "pages", field: "curation_sets", name: "unlinked_gone" }),
    ]);
  });

  // a status page load can start a cluster check while the hourly one runs
  it("unlinks each deleted set once when two cluster checks run at once", async () => {
    const tuned = services({ namespace: "overlap", settings: { pages: true } });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    await linkThenDelete("overlap_pages", "overlap_kept", "overlap_gone");
    const probes = await Promise.all([
      tuned.tasks.run("connection.probe", {}),
      tuned.tasks.run("connection.probe", {}),
    ]);
    expect(probes.map((probe) => (probe.isOk() ? "ok" : probe.error.message))).toEqual(["ok", "ok"]);
    expect(await cluster.client.collections("overlap_pages").retrieve()).toMatchObject({
      synonym_sets: ["overlap_kept"],
      curation_sets: ["overlap_kept"],
    });
    expect(tuned.lines.filter((line) => line.msg === "deleted set unlinked from the live collection")).toEqual([
      expect.objectContaining({ field: "synonym_sets", name: "overlap_gone" }),
      expect.objectContaining({ field: "curation_sets", name: "overlap_gone" }),
    ]);
  });

  it("unlinks the deleted sets of a live collection whose build runs, and the build leaves them off", async () => {
    const tuned = services({ namespace: "unlinking", settings: { pages: true } });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    await linkThenDelete("unlinking_pages", "unlinking_kept", "unlinking_gone");
    const search = () => cluster.client.collections("unlinking_pages").documents().search({ q: "*" });
    let during: unknown;
    onBulkRun = async (kind) => {
      if (kind === "pages") {
        (await tuned.tasks.run("connection.probe", {})).unwrap();
        during = await search().catch((error: unknown) => error);
      }
    };
    (await tuned.reindex.run("pages", "manual")).unwrap();
    expect(during).toMatchObject({ found: (await search()).found });
    expect(await cluster.client.collections("unlinking_pages").retrieve()).toMatchObject({
      synonym_sets: ["unlinking_kept"],
      curation_sets: ["unlinking_kept"],
    });
  });

  it("keeps a set listed on a live collection while the cluster check reads its sets, and logs only what it took off", async () => {
    let listing = false;
    const tuned = services({
      namespace: "listing",
      settings: { pages: true },
      cluster: hooked(async (operation) => {
        if (listing && operation === "synonymSets.retrieve") {
          listing = false;
          await cluster.client.synonymSets("listing_fresh").upsert({ items: [] });
          await cluster.client.collections("listing_pages").update({ synonym_sets: ["listing_kept", "listing_fresh"] });
        }
      }),
    });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    await linkThenDelete("listing_pages", "listing_kept", "listing_gone");
    listing = true;
    (await tuned.reindex.unlinkDeletedSets()).unwrap();
    expect(await cluster.client.collections("listing_pages").retrieve()).toMatchObject({
      synonym_sets: ["listing_kept", "listing_fresh"],
      curation_sets: ["listing_kept"],
    });
    expect(tuned.lines.filter((line) => line.msg === "deleted set unlinked from the live collection")).toEqual([
      expect.objectContaining({ field: "curation_sets", name: "listing_gone" }),
    ]);
  });

  it("leaves a live collection that a build replaces during the cluster check to that build", async () => {
    let replacing = false;
    const tuned = services({
      namespace: "replaced",
      settings: { pages: true },
      cluster: hooked(async (operation) => {
        if (replacing && operation === "synonymSets.retrieve") {
          replacing = false;
          (await replacer.reindex.run("pages", "manual")).unwrap();
        }
      }),
    });
    const replacer = services({ namespace: "replaced", settings: { pages: true } });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    const live = await aliasTarget("replaced_pages");
    await linkThenDelete("replaced_pages", "replaced_kept", "replaced_gone");
    replacing = true;
    (await tuned.reindex.unlinkDeletedSets()).unwrap();
    expect(await aliasTarget("replaced_pages")).not.toBe(live);
    expect(await cluster.client.collections("replaced_pages").retrieve()).toMatchObject({
      synonym_sets: ["replaced_kept"],
      curation_sets: ["replaced_kept"],
    });
    expect(tuned.lines.filter((line) => line.msg === "deleted set unlinked from the live collection")).toEqual([]);
  });

  it("unlinks a kept set deleted between the cluster check's reads and its update", async () => {
    let deleting = false;
    const tuned = services({
      namespace: "lapsed",
      settings: { pages: true },
      cluster: hooked(async (operation) => {
        if (deleting && operation === "synonymSets.retrieve") {
          deleting = false;
          await cluster.client.synonymSets("lapsed_kept").delete();
        }
      }),
    });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    await linkThenDelete("lapsed_pages", "lapsed_kept", "lapsed_gone");
    deleting = true;
    (await tuned.tasks.run("connection.probe", {})).unwrap();
    expect(await cluster.client.collections("lapsed_pages").retrieve()).toMatchObject({
      synonym_sets: [],
      curation_sets: ["lapsed_kept"],
    });
    expect((await cluster.client.collections("lapsed_pages").documents().search({ q: "*" })).found).toBeGreaterThan(0);
    expect(tuned.lines.filter((line) => line.msg === "deleted set unlinked from the live collection")).toEqual([
      expect.objectContaining({ level: "warn", field: "synonym_sets", name: "lapsed_gone" }),
      expect.objectContaining({ level: "warn", field: "synonym_sets", name: "lapsed_kept" }),
      expect.objectContaining({ level: "warn", field: "curation_sets", name: "lapsed_gone" }),
    ]);
  });

  it("unlinks the deleted synonym sets of every index when the key cannot list curation sets", async () => {
    const built = services({ namespace: "partly", settings: { pages: true } });
    (await built.reindex.run("products", "startup")).unwrap();
    (await built.reindex.run("pages", "startup")).unwrap();
    await cluster.client.curationSets("partly_rules").upsert({ items: [] });
    await cluster.client.collections("partly_products").update({ curation_sets: ["partly_rules"] });
    await linkThenDelete("partly_pages", "partly_kept", "partly_gone");
    const value = "partly-admin";
    await cluster.client.keys().create({
      value,
      description: "an admin key that cannot list curation sets",
      actions: ["collections:*", "documents:*", "aliases:*", "synonym_sets:list"],
      collections: ["^partly_.*"],
    });
    const limited = services({
      namespace: "partly",
      settings: { pages: true },
      cluster: createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(value) }),
    });
    const unlinked = await limited.reindex.unlinkDeletedSets();
    expect(unlinked.isErr() && unlinked.error).toMatchObject({ operation: "curationSets.retrieve", status: 401 });
    expect(await cluster.client.collections("partly_pages").retrieve()).toMatchObject({
      synonym_sets: ["partly_kept"],
      curation_sets: ["partly_kept", "partly_gone"],
    });
    expect((await cluster.client.collections("partly_pages").documents().search({ q: "*" })).found).toBeGreaterThan(0);
  });

  it("writes the products' search & discovery boosts to the app's set before the swap and lists it after the merchant's sets", async () => {
    const boosted = services({ namespace: "boosted" });
    productsFile = "products-boosted";
    const first = (await boosted.reindex.run("products", "startup")).unwrap();
    const live = `boosted_products__${first?.buildId}`;
    expect((await cluster.client.collections(live).retrieve()).curation_sets).toEqual(["boosted_boosts"]);
    expect(await boostRules("boosted_boosts")).toEqual([
      ["snowboard", "1,2"],
      ["t shirt", "1"],
    ]);

    // the merchant listed the app's set first
    await cluster.client.curationSets("boosted_merchant").upsert({ items: [] });
    await cluster.client.collections(live).update({ curation_sets: ["boosted_boosts", "boosted_merchant"] });
    productsFile = "products-boosted-later";
    const next = (await boosted.reindex.run("products", "manual")).unwrap();
    expect(await cluster.client.collections("boosted_products").retrieve()).toMatchObject({
      name: `boosted_products__${next?.buildId}`,
      curation_sets: ["boosted_merchant", "boosted_boosts"],
    });
    expect(await boostRules("boosted_boosts")).toEqual([["snowboard", "1"]]);
  });

  it("keeps out a product the export hides or a delete during the build removes, when a later read is older", async () => {
    const hidden = services({ namespace: "hidden" });
    // a product deleted before the export, which lists it no more
    (await hidden.indexer.removeProducts(["99"])).unwrap();
    onBulkRun = async (kind) => {
      if (kind === "products") {
        hidden.deleteLog.record("products", "4");
        (await hidden.indexer.removeProducts(["4"])).unwrap();
      }
    };
    productsFile = "products-boosted";
    (await hidden.reindex.run("products", "manual")).unwrap();
    expect(await fieldsIn("hidden_products", "product_id")).toEqual(["1", "2"]);
    expect(await fieldsIn("hidden_removed", "id")).toEqual(["3", "4"]);

    // reads from before the export and before the delete
    for (const id of [3, 4]) {
      edited.set(String(id), refetchNode(id, { title: "Before", price: "1.00", updatedAt: "2026-08-01T00:00:00Z" }));
    }
    expect((await hidden.refetch.products(["3", "4"])).unwrap()).toMatchObject({ written: 0, stale: 6 });
    expect(await fieldsIn("hidden_products", "product_id")).toEqual(["1", "2"]);
  });

  it("rebuilds a products index built before the app's boosts, and lists their set on it", async () => {
    const older = services({ namespace: "older" });
    productsFile = "products-boosted";
    const first = (await older.reindex.run("products", "startup")).unwrap();
    // as the release before boosts left it, with no set and the schema hash of a collection that lists none
    await cluster.client.collections(`older_products__${first?.buildId}`).update({ curation_sets: [] });
    await cluster.client.curationSets("older_boosts").delete();
    const stored = (await older.store.get("schema", stateIds.schema("products"))).unwrap();
    await older.store.put("schema", stateIds.schema("products"), {
      ...stored,
      schemaHash: schemaHash(
        schemaFor("products", "older_products", defaultIndexSettings, { primaryLocale: "en", metafields: [] }),
      ),
    });

    expect((await older.reindex.drift()).unwrap()).toEqual([{ resource: "products", reason: "schema_change" }]);
    (await older.reindex.run("products", "schema_change")).unwrap();
    expect((await cluster.client.collections("older_products").retrieve()).curation_sets).toEqual(["older_boosts"]);
    expect(await boostRules("older_boosts")).toEqual([
      ["snowboard", "1,2"],
      ["t shirt", "1"],
    ]);
    expect((await older.reindex.drift()).unwrap()).toEqual([]);
  });

  it("builds products and carries the boost set over with a key that holds only the admin key's actions", async () => {
    const value = "keyed-admin";
    await cluster.client.keys().create({
      value,
      description: "the admin key the readme defines",
      actions: [...ADMIN_KEY_ACTIONS],
      collections: [adminKeyCollectionsPattern("keyed")],
    });
    const keyed = services({
      namespace: "keyed",
      cluster: createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(value) }),
    });
    productsFile = "products-boosted";
    (await keyed.reindex.run("products", "startup")).unwrap();
    productsFile = "products-boosted-later";
    (await keyed.reindex.run("products", "manual")).unwrap();
    expect((await cluster.client.collections("keyed_products").retrieve()).curation_sets).toEqual(["keyed_boosts"]);
    expect(await boostRules("keyed_boosts")).toEqual([["snowboard", "1"]]);
  });

  it("fails a products build before the export with an admin key from before the boost set", async () => {
    const value = "unboosted-admin";
    await cluster.client.keys().create({
      value,
      description: "the admin key before boosts",
      actions: ["collections:*", "documents:*", "aliases:*", "synonym_sets:list", "curation_sets:list"],
      collections: ["^unboosted_.*"],
    });
    const older = services({
      namespace: "unboosted",
      cluster: createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(value) }),
    });
    const exports = operations.size;
    const result = await older.reindex.run("products", "startup");
    expect(result.isErr() && result.error).toMatchObject({ _tag: "TypesenseRequestError", status: 401 });
    expect(operations.size).toBe(exports);
    expect(await aliasTarget("unboosted_products")).toBeNull();
  });

  it("reads the sets again when one is deleted between the carry's read and its link", async () => {
    let building = false;
    let listings = 0;
    let links = 0;
    const tuned = services({
      namespace: "vanished",
      settings: { pages: true },
      cluster: hooked(async (operation) => {
        if (building && operation === "collections.update") {
          links += 1;
        }
        // the first listing is the check at the build's start, the second the carry's
        if (building && operation === "synonymSets.retrieve" && ++listings === 2) {
          await cluster.client.synonymSets("vanished_late").delete();
        }
      }),
    });
    (await tuned.reindex.run("pages", "startup")).unwrap();
    for (const name of ["vanished_kept", "vanished_early", "vanished_late"]) {
      await cluster.client.synonymSets(name).upsert({ items: [] });
    }
    await cluster.client
      .collections("vanished_pages")
      .update({ synonym_sets: ["vanished_kept", "vanished_early", "vanished_late"] });
    await cluster.client.synonymSets("vanished_early").delete();
    building = true;
    const next = (await tuned.reindex.run("pages", "manual")).unwrap();
    expect(links).toBe(2);
    expect(await aliasTarget("vanished_pages")).toBe(`vanished_pages__${next?.buildId}`);
    expect((await cluster.client.collections("vanished_pages").retrieve()).synonym_sets).toEqual(["vanished_kept"]);
    expect(
      tuned.lines.filter((line) => line.msg === "deleted set left off the new collection").map((line) => line.name),
    ).toEqual(["vanished_early", "vanished_late"]);
  });
});
