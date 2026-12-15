import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { createDebouncer } from "@server/lib/debouncer";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createBulk } from "@server/shopify/bulk";
import { createCatalog, PUBLISHED } from "@server/shopify/catalog";
import { type FakeResponses, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { SEARCHABLE_FILTER, searchableFilter } from "@typesense-shopify/storefront-config";
import { RefetchProduct } from "@server/shopify/normalize";
import { createShopDetails } from "@server/shopify/shopDetails";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { schemaFor } from "@server/sync/fullReindex";
import { createIndexer } from "@server/sync/indexer";
import { createReconcile } from "@server/sync/reconcile";
import { createRefetch } from "@server/sync/refetch";
import { createWriter } from "@server/sync/write";
import { ReconcileMode, SYNC_RESOURCES } from "@server/tasks/contracts";
import { createTasks } from "@server/tasks/tasks";
import { createCluster, ignoreNotFound, type TypesenseCluster } from "@server/typesense/cluster";
import { fixedNamespace } from "@server/typesense/namespace";
import { articleLine, collectionLine, type JsonlServer, pageLine, startJsonlServer } from "../support/bulk";
import { collectionSort } from "../../packages/storefront/src/instantsearch/collection";
import Documents from "typesense/lib/Typesense/Documents";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { idleTaskDeps } from "../support/tasks";

const SHOP_ID = "880002";
const NS = `s${SHOP_ID}`;
const PRODUCTS = `${NS}_products`;
const COLLECTIONS = `${NS}_collections`;
const ARTICLES = `${NS}_articles`;
const PAGES = `${NS}_pages`;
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

const oneVariantStocked = (id: string, quantity: number): RefetchProduct => {
  const base = productNode(id);
  const nodes = base.variants.nodes.map((v, i) => ({
    ...v,
    inventoryQuantity: i === 2 ? quantity : 0,
    inventoryPolicy: "DENY" as const,
    inventoryItem: { ...v.inventoryItem, tracked: true },
  }));
  return { ...base, variants: { ...base.variants, nodes } };
};

const shop = {
  products: new Map<string, unknown>(),
  collections: new Map<string, unknown>(),
  members: new Map<string, { sortOrder: string; ids: ReadonlyArray<string> }>(),
  // the products of the variants that reference each inventory item
  inventoryItems: new Map<string, ReadonlyArray<string>>(),
  articles: new Map<string, ContentNode>(),
  pages: new Map<string, ContentNode>(),
  // what an updated_at query answers
  changedContent: new Set<string>(),
  changedBlogs: new Set<string>(),
  contentQueries: [] as Array<unknown>,
  hold: null as Promise<void> | null,
  listHold: null as Promise<void> | null,
  bulkHold: null as Promise<void> | null,
  productQueries: [] as Array<unknown>,
  collectionQueries: [] as Array<unknown>,
  // the storefront api's best-selling order, null answers with no data
  bestSelling: [] as Array<string> | null,
  // metafield definitions as the admin api lists them for each owner type
  definitions: [] as Array<Record<string, unknown> & { readonly ownerType: string }>,
  // metaobjects by gid
  metaobjects: new Map<string, unknown>(),
  // the metaobjects an updated_at query lists, by type
  changedMetaobjects: new Map<string, ReadonlyArray<string>>(),
  metaobjectQueries: [] as Array<Record<string, unknown>>,
  // what references each metaobject, by gid
  referencers: new Map<string, ReadonlyArray<unknown>>(),
  // products an updated_at query leaves out
  unchangedProducts: new Set<string>(),
};

const definitionNode = (ownerType: string, key: string, type: string) => ({
  ownerType,
  namespace: "custom",
  key,
  name: key,
  type: { name: type },
  validations: type.endsWith("metaobject_reference")
    ? [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/5" }]
    : [],
});

const gids = (variables: Record<string, unknown>): ReadonlyArray<string> =>
  Array.isArray(variables.ids) ? variables.ids.map(String) : [];

const unset = () => undefined;

const held = (): [Promise<void>, () => void] => {
  let release: () => void = unset;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return [hold, release];
};

const numeric = (gid: unknown) => String(gid).split("/").pop() ?? "";

const nodesFrom =
  (known: ReadonlyMap<string, unknown>) =>
  (variables: Record<string, unknown>): unknown => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => known.get(numeric(gid)) ?? null),
  });

interface ContentNode {
  readonly isPublished: boolean;
  readonly blog?: { readonly id: string };
}

const contentQueryMatches = (id: string, node: ContentNode, query: unknown): boolean => {
  if (query === PUBLISHED) {
    return node.isPublished;
  }
  const blog = /^blog_id:(\d+)$/.exec(String(query))?.[1];
  return blog === undefined ? shop.changedContent.has(id) : node.blog?.id === `gid://shopify/Blog/${blog}`;
};

const listed = (known: ReadonlyMap<string, ContentNode>, kind: string, query: unknown) =>
  [...known]
    .filter(([id, node]) => contentQueryMatches(id, node, query))
    .map(([id]) => ({ id: `gid://shopify/${kind}/${id}` }));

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
  typesenseMetafieldDefinitions: (variables: Record<string, unknown>) => ({
    metafieldDefinitions: {
      pageInfo: page,
      nodes: shop.definitions
        .filter((d) => d.ownerType === variables.ownerType)
        .map(({ ownerType: _, ...node }) => node),
    },
  }),
  typesenseMetaobjectDefinitionTypes: (variables: Record<string, unknown>) => ({
    nodes: gids(variables).map((id) => ({ id, type: "fabric" })),
  }),
  typesenseMetaobjects: (variables: Record<string, unknown>) => ({
    nodes: gids(variables).map((id) => shop.metaobjects.get(id) ?? null),
  }),
  typesenseTaxonomyValues: (variables: Record<string, unknown>) => ({ nodes: gids(variables).map(() => null) }),
  typesenseMetaobjectIds: (variables: Record<string, unknown>) => {
    shop.metaobjectQueries.push({ type: variables.type, query: variables.query });
    const ids = shop.changedMetaobjects.get(String(variables.type)) ?? [];
    return { metaobjects: { pageInfo: page, nodes: ids.map((id) => ({ id })) } };
  },
  typesenseMetaobjectReferencers: (variables: Record<string, unknown>) => ({
    metaobject: {
      referencedBy: {
        pageInfo: page,
        nodes: (shop.referencers.get(String(variables.id)) ?? []).map((referencer) => ({ referencer })),
      },
    },
  }),
  typesenseCollectionsRefetch: nodesFrom(shop.collections),
  typesenseArticlesRefetch: nodesFrom(shop.articles),
  typesensePagesRefetch: nodesFrom(shop.pages),
  // an updated_at query answers every id here, the published one only the published
  typesenseArticleIds: (variables: Record<string, unknown>) => {
    shop.contentQueries.push(variables.query);
    return { articles: { pageInfo: page, nodes: listed(shop.articles, "Article", variables.query) } };
  },
  typesenseBlogIds: (variables: Record<string, unknown>) => {
    shop.contentQueries.push(variables.query);
    return {
      blogs: { pageInfo: page, nodes: [...shop.changedBlogs].map((id) => ({ id: `gid://shopify/Blog/${id}` })) },
    };
  },
  typesensePageIds: (variables: Record<string, unknown>) => {
    shop.contentQueries.push(variables.query);
    return { pages: { pageInfo: page, nodes: listed(shop.pages, "Page", variables.query) } };
  },
  typesenseInventoryItemProducts: (variables: Record<string, unknown>) => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => {
      const owners = shop.inventoryItems.get(numeric(gid));
      return owners === undefined
        ? null
        : {
            variants: {
              pageInfo: page,
              nodes: owners.map((id) => ({ product: { id: `gid://shopify/Product/${id}` } })),
            },
          };
    }),
  }),
  typesenseProductIds: async (variables: Record<string, unknown>) => {
    shop.productQueries.push(variables.query);
    const hold = shop.listHold;
    shop.listHold = null;
    await hold;
    return {
      products: {
        pageInfo: page,
        nodes: [...shop.products.keys()]
          .filter((id) => !shop.unchangedProducts.has(id))
          .map((id) => ({ id: `gid://shopify/Product/${id}` })),
      },
    };
  },
  typesenseCollectionIds: (variables: Record<string, unknown>) => {
    shop.collectionQueries.push(variables.query);
    return {
      collections: {
        pageInfo: page,
        nodes: [...shop.collections.keys()].map((id) => ({
          id: `gid://shopify/Collection/${id}`,
          sortOrder: "MANUAL",
        })),
      },
    };
  },
  typesenseBulkRunning: { bulkOperations: { nodes: [] } },
  typesenseBulkRun: {
    bulkOperationRunQuery: {
      bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "CREATED" },
      userErrors: [],
    },
  },
  typesenseBulkStatus: async () => {
    await shop.bulkHold;
    return {
      bulkOperation: { status: "COMPLETED", errorCode: null, objectCount: "0", url: files.url("product-ids") },
    };
  },
  typesenseBulkCancel: { bulkOperationCancel: { userErrors: [] } },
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

const storefrontResponses: FakeResponses = {
  typesenseBestSelling: () =>
    shop.bestSelling === null
      ? null
      : { products: { pageInfo: page, nodes: shop.bestSelling.map((id) => ({ id: `gid://shopify/Product/${id}` })) } },
};

let ts: TypesenseHandle;
let files: JsonlServer;
let cluster: TypesenseCluster;

interface Options {
  readonly namespace?: string;
  readonly idsPerRequest?: number;
  readonly settings?: Partial<IndexSettings>;
}

const services = ({ namespace = NS, idsPerRequest = 50, settings: overrides = {} }: Options = {}) => {
  const admin = fakeShopifyAdmin(responses, storefrontResponses);
  const ns = fixedNamespace(namespace);
  const settings = { ...defaultIndexSettings, ...overrides };
  const catalog = createCatalog({ admin, settings: { idsPerRequest } });
  const writer = createWriter({
    cluster,
    settings: { documentsPerRequest: 1000, timeoutSeconds: 60, retrySeconds: 0 },
    now: Date.now,
  });
  const refetch = createRefetch({
    cluster,
    namespace: ns,
    shopDetails: createShopDetails({ admin }),
    settings,
    catalog,
    writer,
    indexer: createIndexer({ cluster, namespace: ns, queueRefetch: () => undefined, now: Date.now }),
    log: silentLogger,
    now: Date.now,
  });
  const store = createStateStore({ cluster, namespace: ns, now: Date.now, log: silentLogger });
  const reconcile = createReconcile({
    cluster,
    namespace: ns,
    settings,
    contentIntervalMinutes: 15,
    catalog,
    bulk: createBulk({ admin, fetch, log: silentLogger, settings: { pollSeconds: 1 } }),
    refetch,
    store,
    log: silentLogger,
    now: Date.now,
  });
  const calls = (operation: string) => admin.calls.filter((c) => c.operation === operation);
  return { writer, refetch, reconcile, store, calls };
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

const productsWhere = async (filterBy: string) => {
  const found = await cluster.client
    .collections<{ id: string; product_id: string }>(PRODUCTS)
    .documents()
    .search({ q: "*", filter_by: filterBy });
  return [...new Set(found.hits?.map((h) => h.document.product_id))].toSorted();
};

const storedArticle = (id: string) => ({
  id,
  title: "Old",
  handle: `a-${id}`,
  body_html: "",
  body_html_safe: "",
  tags: [],
  blog: { id: "71", title: "Journal", handle: "journal" },
  created_at: 0,
  updated_at: 0,
});

const storedPage = (id: string) => ({
  id,
  title: "Old",
  handle: `p-${id}`,
  body_html: "",
  body_html_safe: "",
  created_at: 0,
  updated_at: 0,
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
  [ts, files] = await Promise.all([startTypesense(), startJsonlServer()]);
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  for (const resource of SYNC_RESOURCES) {
    const physical = `${NS}_${resource}__1`;
    await cluster.client
      .collections()
      .create(schemaFor(resource, physical, defaultIndexSettings, { primaryLocale: "en", metafields: [] }));
    await cluster.client.aliases().upsert(`${NS}_${resource}`, { collection_name: physical });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await Promise.all([ts?.stop(), files?.close()]);
});

beforeEach(async () => {
  shop.products.clear();
  shop.collections.clear();
  shop.members.clear();
  shop.inventoryItems.clear();
  shop.articles.clear();
  shop.pages.clear();
  shop.changedContent.clear();
  shop.changedBlogs.clear();
  shop.contentQueries = [];
  shop.hold = null;
  shop.listHold = null;
  shop.bulkHold = null;
  shop.productQueries = [];
  shop.collectionQueries = [];
  shop.bestSelling = [];
  shop.definitions = [];
  shop.metaobjects.clear();
  shop.changedMetaobjects.clear();
  shop.metaobjectQueries = [];
  shop.referencers.clear();
  shop.unchangedProducts.clear();
  files.set("product-ids", "");
  for (const collection of [PRODUCTS, COLLECTIONS, ARTICLES, PAGES]) {
    await cluster.client.collections(collection).documents().delete({ filter_by: "updated_at:>=0" });
  }
  // a product one test removes would be late in the next, which reads the same fixture
  (
    await cluster.request("collections.delete", (c) => c.collections(`${NS}_removed`).delete()).then(ignoreNotFound)
  ).unwrap();
  const store = createStateStore({ cluster, namespace: fixedNamespace(NS), now: Date.now, log: silentLogger });
  for (const resource of SYNC_RESOURCES) {
    for (const mode of ReconcileMode.options) {
      (await store.remove(stateIds.reconcile(resource, mode))).unwrap();
    }
  }
});

// a products collection built from the definitions given, in a namespace of its own
const builtWith = async (ns: string, definitions: ReadonlyArray<ReturnType<typeof definitionNode>>) => {
  const physical = `${ns}_products__1`;
  const metafields = definitions.map(({ ownerType, namespace, key, name, type }) => ({
    ownerType: ownerType === "PRODUCT" ? ("PRODUCT" as const) : ("PRODUCTVARIANT" as const),
    namespace,
    key,
    name,
    type: type.name,
    metaobjectType: null,
  }));
  await cluster.client
    .collections()
    .create(schemaFor("products", physical, defaultIndexSettings, { primaryLocale: "en", metafields }));
  await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: physical });
  return `${ns}_products`;
};

const swatch = (value: string) => [{ key: "swatch", type: "color", value, reference: null }];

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

  it("writes the values of the metafield definitions shopify lists when the refetch starts", async () => {
    shop.definitions = [
      definitionNode("PRODUCT", "material", "single_line_text_field"),
      definitionNode("PRODUCTVARIANT", "finish", "single_line_text_field"),
    ];
    const base = productNode("1001");
    // each definition is selected through an alias named for its place in the sorted list
    shop.products.set("1001", {
      ...base,
      mf0: { value: "Cotton" },
      variants: {
        ...base.variants,
        nodes: base.variants.nodes.map((v, i) => ({ ...v, mf0: i === 0 ? { value: "Matte" } : null })),
      },
    });
    expect((await services().refetch.products(["1001"])).unwrap()).toMatchObject({ written: 4, failed: 0 });
    const product = { m: { custom: { material: ["Cotton"] } } };
    expect((await docsIn(PRODUCTS)).map((d) => [d.id, d.p, d.v])).toEqual([
      ["10011", product, { m: { custom: { finish: ["Matte"] } } }],
      ["10012", product, undefined],
      ["10013", product, undefined],
      ["10014", product, undefined],
    ]);
  });

  it("writes none of a product's documents when the index holds a newer one", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001", { updated_at: 2_000_000_000 })]);
    shop.products.set("1001", productNode("1001"));

    const report = (await services().refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 0, stale: 4, deleted: 0 });
    expect((await docsIn(PRODUCTS)).map((d) => [d.id, d.title])).toEqual([["10011", "Old"]]);
  });

  it("removes a product shopify no longer returns and one that is no longer visible", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001"), storedVariant("20011", "2001")]);
    shop.products.set("2001", productNode("2001", { status: "DRAFT" }));

    const report = (await services().refetch.products(["1001", "2001"])).unwrap();
    expect(report).toMatchObject({ written: 0, deleted: 2 });
    expect(await docsIn(PRODUCTS)).toEqual([]);
  });

  it("marks a product hidden from search with seo.hidden, and searchable again once the value is removed", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001")]);
    const flags = async () => (await docsIn(PRODUCTS)).map((d) => [d.id, d.seo_hidden]);
    shop.products.set("1001", productNode("1001", { seoHidden: { value: "1" } }));
    expect((await services().refetch.products(["1001"])).unwrap()).toMatchObject({ written: 4, deleted: 0 });
    expect(await flags()).toEqual([
      ["10011", true],
      ["10012", true],
      ["10013", true],
      ["10014", true],
    ]);
    expect(await productsWhere(SEARCHABLE_FILTER)).toEqual([]);

    shop.products.set("1001", productNode("1001", { seoHidden: null }));
    expect((await services().refetch.products(["1001"])).unwrap()).toMatchObject({ written: 4, deleted: 0 });
    expect(await flags()).toEqual([
      ["10011", false],
      ["10012", false],
      ["10013", false],
      ["10014", false],
    ]);
    expect(await productsWhere(SEARCHABLE_FILTER)).toEqual(["1001"]);
  });

  it("marks every variant of a product sold out once none can be sold, and available again once one restocks", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001")]);
    shop.inventoryItems.set("71", ["1001"]);
    const flags = async () => (await docsIn(PRODUCTS)).map((d) => [d.id, d.inventory_available, d.product_available]);

    shop.products.set("1001", oneVariantStocked("1001", 0));
    expect((await services().refetch.inventoryItems(["71"])).unwrap()).toMatchObject({ written: 4, deleted: 0 });
    expect(await flags()).toEqual([
      ["10011", false, false],
      ["10012", false, false],
      ["10013", false, false],
      ["10014", false, false],
    ]);
    expect(await productsWhere(searchableFilter("hide"))).toEqual([]);

    shop.products.set("1001", oneVariantStocked("1001", 2));
    expect((await services().refetch.inventoryItems(["71"])).unwrap()).toMatchObject({ written: 4, deleted: 0 });
    expect(await flags()).toEqual([
      ["10011", false, true],
      ["10012", false, true],
      ["10013", true, true],
      ["10014", false, true],
    ]);
    expect(await productsWhere(searchableFilter("hide"))).toEqual(["1001"]);
  });

  it("keeps a product's best-selling rank on every variant, and gives a product new to the index none", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001", { best_selling_rank: 4 })]);
    shop.products.set("1001", productNode("1001"));
    shop.products.set("2001", productNode("2001"));

    expect((await services().refetch.products(["1001", "2001"])).unwrap()).toMatchObject({ written: 8, deleted: 0 });
    const ranks = (await docsIn(PRODUCTS)).map((d) => [d.id, d.best_selling_rank]);
    expect(ranks).toEqual([
      ["10011", 4],
      ["10012", 4],
      ["10013", 4],
      ["10014", 4],
      ["20011", undefined],
      ["20012", undefined],
      ["20013", undefined],
      ["20014", undefined],
    ]);
  });

  it("does nothing before the products are built", async () => {
    shop.products.set("1001", productNode("1001"));
    shop.inventoryItems.set("71", ["1001"]);
    const app = services({ namespace: "s990001" });

    const report = (await app.refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 0, deleted: 0 });
    expect((await app.refetch.inventoryItems(["71"])).unwrap()).toMatchObject({ written: 0, deleted: 0 });
    expect(app.calls("typesenseProductsRefetch")).toEqual([]);
    expect(app.calls("typesenseInventoryItemProducts")).toEqual([]);
  });

  it("refetches once each product whose variants reference the inventory items", async () => {
    shop.products.set("1001", productNode("1001"));
    shop.products.set("1002", productNode("1002"));
    shop.inventoryItems.set("71", ["1001"]);
    shop.inventoryItems.set("72", ["1001", "1002"]);
    const app = services();

    const report = (await app.refetch.inventoryItems(["71", "72", "79"])).unwrap();
    expect(report).toMatchObject({ written: 8, failed: 0, deleted: 0 });
    expect(refetchedIds(app.calls("typesenseProductsRefetch"))).toEqual([["1001", "1002"]]);
    expect(new Set((await docsIn(PRODUCTS)).map((d) => d.product_id))).toEqual(new Set(["1001", "1002"]));
  });

  it("starts a product refetch only after a running collection refetch has written", async () => {
    const [hold, release] = held();
    shop.hold = hold;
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

    release();
    expect((await older).unwrap()).toMatchObject({ written: 1 });
    expect((await newer).unwrap()).toMatchObject({ written: 4 });
    expect((await docsIn(PRODUCTS)).map((d) => d.id)).toEqual(["10011", "10012", "10013", "10014"]);
  });

  it("filters integer, decimal and boolean metafields by their typed values, a whole decimal included", async () => {
    const definitions = [
      definitionNode("PRODUCT", "organic", "boolean"),
      definitionNode("PRODUCT", "weight", "number_integer"),
      definitionNode("PRODUCT", "width", "number_decimal"),
    ];
    shop.definitions = definitions;
    const alias = await builtWith("s3numbers", definitions);
    shop.products.set("1001", {
      ...productNode("1001"),
      mf0: { value: "true" },
      mf1: { value: "450" },
      mf2: { value: "10.0" },
    });
    shop.products.set("1002", {
      ...productNode("1002"),
      mf0: { value: "false" },
      mf1: { value: "120" },
      mf2: { value: "10.5" },
    });
    const report = (await services({ namespace: "s3numbers" }).refetch.products(["1001", "1002"])).unwrap();
    expect(report).toMatchObject({ written: 8, failed: 0 });
    const where = async (filterBy: string) => {
      const found = await cluster.client
        .collections<{ product_id: string }>(alias)
        .documents()
        .search({ q: "*", filter_by: filterBy, group_by: "product_id" });
      return (found.grouped_hits ?? []).map((g) => g.group_key.join()).toSorted();
    };
    expect(await where("p.m.custom.width:=10")).toEqual(["1001"]);
    expect(await where("p.m.custom.width:>10")).toEqual(["1002"]);
    expect(await where("p.m.custom.weight:>=400")).toEqual(["1001"]);
    expect(await where("p.m.custom.organic:false")).toEqual(["1002"]);
  });

  it("facets a metaobject field by id with product counts, and returns each value's name and swatch", async () => {
    const linen = "gid://shopify/Metaobject/21";
    const wool = "gid://shopify/Metaobject/22";
    const fabric = definitionNode("PRODUCT", "fabric", "list.metaobject_reference");
    shop.definitions = [fabric];
    const alias = await builtWith("s3facets", [fabric]);
    shop.metaobjects.set(linen, { id: linen, type: "fabric", displayName: "Linen", fields: swatch("#c8b99a") });
    shop.metaobjects.set(wool, { id: wool, type: "fabric", displayName: "Wool", fields: [] });
    shop.products.set("1001", { ...productNode("1001"), mf0: { value: JSON.stringify([linen, wool]) } });
    shop.products.set("1002", { ...productNode("1002"), mf0: { value: JSON.stringify([linen]) } });
    (await services({ namespace: "s3facets" }).refetch.products(["1001", "1002"])).unwrap();

    const field = "p.m.custom.fabric.id";
    const found = await cluster.client.collections(alias).documents().search({
      q: "*",
      group_by: "product_id",
      facet_by: field,
      facet_return_parent: field,
    });
    expect(found.facet_counts?.[0]?.counts.map((c) => [c.value, c.count, c.parent]).toSorted()).toEqual([
      [linen, 2, { id: linen, name: "Linen", color: "#c8b99a" }],
      [wool, 1, { id: wool, name: "Wool" }],
    ]);
    const woollen = await cluster.client
      .collections<{ product_id: string }>(alias)
      .documents()
      .search({ q: "*", filter_by: `${field}:=[\`${wool}\`]`, group_by: "product_id" });
    expect(woollen.grouped_hits?.map((g) => g.group_key)).toEqual([["1001"]]);
  });

  it("fails a document whose value no longer fits its indexed field's type, rather than dropping the value", async () => {
    const alias = await builtWith("s3typed", [definitionNode("PRODUCT", "weight", "number_integer")]);
    // the definition became text since the build, and the rebuild has not swapped yet
    shop.definitions = [definitionNode("PRODUCT", "weight", "single_line_text_field")];
    shop.products.set("1001", { ...productNode("1001"), mf0: { value: "heavy" } });

    const report = (await services({ namespace: "s3typed" }).refetch.products(["1001"])).unwrap();
    expect(report).toMatchObject({ written: 0, failed: 4 });
    expect(report.failures[0]).toMatch(/p\.m\.custom\.weight/);
    expect(await docsIn(alias)).toEqual([]);
  });

  // json carries a whole number as an integer, which an auto field would have typed int64
  it("filters a decimal named number refetched after a whole one by its decimals", async () => {
    const { refetch } = services({ settings: { namedTags: true } });
    shop.products.set("1001", productNode("1001", { tags: ["price:number:200", "gift:boolean:true", "fit:slim"] }));
    shop.products.set(
      "1002",
      productNode("1002", { tags: ["price:number:199.90", "gift:boolean:false", "fit:regular"] }),
    );
    (await refetch.products(["1001"])).unwrap();
    (await refetch.products(["1002"])).unwrap();
    expect(await productsWhere("named_numbers.price:>199.5")).toEqual(["1001", "1002"]);
    expect(await productsWhere("named_numbers.price:<200")).toEqual(["1002"]);
    expect(await productsWhere("named_booleans.gift:false")).toEqual(["1002"]);
    expect(await productsWhere("named_tags.fit:=regular")).toEqual(["1002"]);
  });
});

const ranks = async () => (await docsIn(PRODUCTS)).map((d) => [d.id, d.best_selling_rank, d.title]);

describe("best-selling refresh", () => {
  it("writes each product's new place in the order and drops the rank of a product the order no longer lists", async () => {
    await seed(PRODUCTS, [
      storedVariant("10011", "1001", { best_selling_rank: 1 }),
      storedVariant("10012", "1001", { best_selling_rank: 1 }),
      storedVariant("20011", "2001", { best_selling_rank: 2 }),
      storedVariant("30011", "3001", { best_selling_rank: 3 }),
      storedVariant("40011", "4001"),
      storedVariant("50011", "5001", { best_selling_rank: 4 }),
    ]);
    shop.bestSelling = ["2001", "1001", "4001", "5001"];

    const report = (await services().refetch.bestSellingRanks()).unwrap();
    expect(report).toMatchObject({ ranked: 4, written: 5, failed: 0 });
    expect(await ranks()).toEqual([
      ["10011", 2, "Old"],
      ["10012", 2, "Old"],
      ["20011", 1, "Old"],
      ["30011", undefined, "Old"],
      ["40011", 3, "Old"],
      ["50011", 4, "Old"],
    ]);
  });

  it("writes the ranks of more products than one write takes", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => String(3001 + i));
    await seed(
      PRODUCTS,
      ids.flatMap((id) => [storedVariant(`${id}1`, id), storedVariant(`${id}2`, id)]),
    );
    shop.bestSelling = ids.toReversed();

    const report = (await services().refetch.bestSellingRanks()).unwrap();
    expect(report).toMatchObject({ ranked: 250, written: 500, failed: 0 });
    const stored = new Map((await docsIn(PRODUCTS)).map((d) => [d.id, d.best_selling_rank]));
    expect([stored.get("32501"), stored.get("32502"), stored.get("30011"), stored.get("30012")]).toEqual([
      1, 1, 250, 250,
    ]);
  });

  it("returns the error and writes nothing when the order cannot be read", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001", { best_selling_rank: 1 })]);
    shop.bestSelling = null;
    const refreshed = await services().refetch.bestSellingRanks();
    expect(refreshed.isErr() && refreshed.error._tag).toBe("DecodeFailed");
    expect(await ranks()).toEqual([["10011", 1, "Old"]]);
  });

  it("does nothing before the products are built", async () => {
    shop.bestSelling = ["1001"];
    const app = services({ namespace: "s990002" });
    expect((await app.refetch.bestSellingRanks()).unwrap()).toMatchObject({ ranked: 0, written: 0 });
    expect(app.calls("typesenseBestSelling")).toEqual([]);
  });

  // a refetch writes back the rank it read, and a refresh in between would be undone
  it("reads the order only after a running refetch has written", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001", { best_selling_rank: 2 })]);
    const [hold, release] = held();
    shop.hold = hold;
    shop.products.set("1001", productNode("1001"));
    shop.bestSelling = ["1001"];
    const app = services();
    const refetched = app.refetch.products(["1001"]);
    await vi.waitFor(() => expect(app.calls("typesenseProductsRefetch")).toHaveLength(1));

    const refreshed = app.refetch.bestSellingRanks();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(app.calls("typesenseBestSelling")).toEqual([]);

    release();
    expect((await refetched).unwrap()).toMatchObject({ written: 4 });
    expect((await refreshed).unwrap()).toMatchObject({ ranked: 1, written: 4 });
    expect((await ranks()).map(([id, rank]) => [id, rank])).toEqual([
      ["10011", 1],
      ["10012", 1],
      ["10013", 1],
      ["10014", 1],
    ]);
  });
});

// a collection's products, one per product, in a collection page's order
const sorted = async (value: string, collection: { id: number; manual: boolean }) => {
  const sortBy = collectionSort(value, collection.manual ? collection.id : null);
  if (sortBy === null) {
    throw new Error(`no sort for ${value}`);
  }
  const found = await cluster.client
    .collections<{ product_id: string }>(PRODUCTS)
    .documents()
    .search({
      q: "*",
      filter_by: `collection_ids:=[${collection.id}]`,
      group_by: "product_id",
      group_limit: 1,
      sort_by: sortBy,
    });
  return (found.grouped_hits ?? []).map((g) => g.group_key.join()).join(" ");
};

// the products of a dev store check on 2026-11-12, with the orders the theme showed for each sort
describe("collection page sorts", () => {
  const MANUAL = 501;
  const SMART = 502;
  const product = (
    key: string,
    title: string,
    created: number,
    prices: ReadonlyArray<number>,
    position: number,
    rank?: number,
  ) =>
    prices.map((price, i) =>
      storedVariant(`${key}${i}`, key, {
        title,
        price,
        variants_min_price: Math.min(...prices),
        variants_max_price: Math.max(...prices),
        product_created_at: created,
        // a variant added later is no newer a product
        created_at: created + i * 100,
        collection_ids: [String(MANUAL), String(SMART)],
        collection_positions: { [MANUAL]: position },
        ...(rank === undefined ? {} : { best_selling_rank: rank }),
      }),
    );

  beforeEach(async () => {
    await seed(PRODUCTS, [
      ...product("a", "Alpha", 1, [50, 50], 3, 2),
      ...product("b", "Bravo", 2, [10, 100], 5),
      ...product("c", "Charlie", 3, [30], 4, 1),
      ...product("d", "Delta", 4, [30], 2),
      ...product("e", "Delta", 5, [70], 1),
      ...product("f", "Delta", 6, [30], 6),
    ]);
  });

  it("orders a collection sorted manually as the theme does, ties in its manual order and reversed when descending", async () => {
    const manual = { id: MANUAL, manual: true };
    expect(await sorted("manual", manual)).toBe("e d a c b f");
    expect(await sorted("title-ascending", manual)).toBe("a b c e d f");
    expect(await sorted("title-descending", manual)).toBe("f d e c b a");
    expect(await sorted("price-ascending", manual)).toBe("b d c f a e");
    expect(await sorted("price-descending", manual)).toBe("e a f c d b");
    expect(await sorted("created-ascending", manual)).toBe("a b c d e f");
    expect(await sorted("created-descending", manual)).toBe("f e d c b a");
    // the products without a rank follow the ranked ones, the last to join first
    expect(await sorted("best-selling", manual)).toBe("c a f b d e");
    expect(await sorted("most-relevant", manual)).toBe("c a f b d e");
  });

  it("breaks ties on another collection by creation", async () => {
    const smart = { id: SMART, manual: false };
    expect(await sorted("price-ascending", smart)).toBe("b c d f a e");
    expect(await sorted("price-descending", smart)).toBe("e a f d c b");
    expect(await sorted("best-selling", smart)).toBe("c a f e d b");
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

describe("import", () => {
  it("keeps a document whose named tag does not fit its type and drops the field", async () => {
    const { writer } = services();
    const first = await writer.importDocuments(PRODUCTS, [
      storedVariant("10011", "1001", { named_numbers: { weight: 2.5 }, named_tags: { family: "dark" } }),
    ]);
    const second = await writer.importDocuments(PRODUCTS, [
      storedVariant("10021", "1002", { named_numbers: { weight: "heavy" }, named_tags: { family: "light" } }),
    ]);
    expect([first.unwrap(), second.unwrap()]).toEqual([
      { written: 1, failed: 0, failures: [] },
      { written: 1, failed: 0, failures: [] },
    ]);
    expect((await docsIn(PRODUCTS)).map((d) => d.id)).toEqual(["10011", "10021"]);
    expect(await productsWhere("named_numbers.weight:>0")).toEqual(["1001"]);
    expect(await productsWhere("named_tags.family:=light")).toEqual(["1002"]);
  });
});

describe("refetch record", () => {
  it("refetches a burst of updates once, counts each debounced refetch and leaves reconcile refetches out", async () => {
    shop.products.set("1001", productNode("1001"));
    shop.products.set("1002", productNode("1002"));
    const { refetch, reconcile, store, calls } = services();
    const tasks = createTasks({ ...idleTaskDeps(store), refetch, reconcile });
    const window = createDebouncer({
      quietMs: 100,
      maxWaitMs: 1_000,
      handler: (ids) => tasks.run("sync.refetch", { resource: "products", ids }),
      now: Date.now,
    });
    const record = async () => (await store.get("refetch", stateIds.refetch("products"))).unwrap();
    const runs = (await record())?.runs ?? 0;
    const counted = (expected: number) =>
      vi.waitFor(async () => expect((await record())?.runs).toBe(expected), { timeout: 5_000, interval: 50 });

    for (let update = 0; update < 50; update += 1) {
      window.add(["1001"]);
    }
    await counted(runs + 1);
    window.add(["1001"]);
    window.add(["1002"]);
    await counted(runs + 2);
    expect(calls("typesenseProductsRefetch")).toHaveLength(2);
    const after = await record();
    expect(after).toMatchObject({ lastIds: ["1001", "1002"] });
    expect(Number.isNaN(Date.parse(after?.lastFinishedAt ?? ""))).toBe(false);
    expect(new Set((await docsIn(PRODUCTS)).map((d) => d.product_id))).toEqual(new Set(["1001", "1002"]));

    const reconciled = await tasks.run("sync.reconcile", {
      resource: "products",
      since: "2026-09-01T00:00:00Z",
      mode: "updated_at",
    });
    expect(reconciled.isOk()).toBe(true);
    expect(shop.productQueries).toEqual(["updated_at:>='2026-09-01T00:00:00Z'"]);
    expect(await record()).toEqual(after);
  });
});

const productIdLines = (ids: ReadonlyArray<string>) =>
  ids.map((id) => `${JSON.stringify({ id: `gid://shopify/Product/${id}` })}\n`).join("");

const refetchedIds = (calls: ReadonlyArray<{ readonly variables: Record<string, unknown> }>) =>
  calls.map((c) => (Array.isArray(c.variables.ids) ? c.variables.ids.map(numeric) : []));

describe("reconcile", () => {
  it("asks shopify for products updated since the given time, then since the last run", async () => {
    shop.products.set("1001", productNode("1001"));
    const app = services();

    const first = (await app.reconcile.run("products", "2026-09-01T00:00:00Z", "updated_at")).unwrap();
    expect(first).toMatchObject({
      resource: "products",
      mode: "updated_at",
      since: "2026-09-01T00:00:00Z",
      written: 4,
    });
    expect(shop.productQueries).toEqual(["updated_at:>='2026-09-01T00:00:00Z'"]);

    const bookmark = (await app.store.get("reconcile", stateIds.reconcile("products", "updated_at"))).unwrap();
    const lastStartedAt = Date.parse(bookmark?.lastStartedAt ?? "");
    const second = (await app.reconcile.run("products", null, "updated_at")).unwrap();
    expect(Date.parse(second?.since ?? "")).toBe(Math.floor((lastStartedAt - 60_000) / 1000) * 1000);
  });

  // a rename or a new swatch moves only the metaobject, shopify sends no product webhook for it
  it("refetches the products and variants that reference a metaobject updated since the given time", async () => {
    const linen = "gid://shopify/Metaobject/21";
    shop.definitions = [definitionNode("PRODUCT", "fabric", "list.metaobject_reference")];
    shop.metaobjects.set(linen, { id: linen, type: "fabric", displayName: "Linen renamed", fields: [] });
    shop.changedMetaobjects.set("fabric", [linen]);
    shop.referencers.set(linen, [
      { __typename: "Product", id: "gid://shopify/Product/1001" },
      { __typename: "ProductVariant", product: { id: "gid://shopify/Product/2001" } },
      { __typename: "Collection" },
    ]);
    shop.products.set("1001", { ...productNode("1001"), mf0: { value: JSON.stringify([linen]) } });
    shop.products.set("2001", { ...productNode("2001"), mf0: null });
    shop.unchangedProducts.add("1001");
    shop.unchangedProducts.add("2001");

    const report = (await services().reconcile.run("products", "2026-09-01T00:00:00Z", "updated_at")).unwrap();
    expect(report).toMatchObject({ written: 8, failed: 0 });
    expect(shop.metaobjectQueries).toEqual([{ type: "fabric", query: "updated_at:>='2026-09-01T00:00:00Z'" }]);
    const fabrics = new Map((await docsIn(PRODUCTS)).map((d) => [d.id, d.p]));
    expect(fabrics.get("10011")).toEqual({ m: { custom: { fabric: [{ id: linen, name: "Linen renamed" }] } } });
    expect(fabrics.get("20011")).toBeUndefined();
    expect(fabrics.has("20011")).toBe(true);
  });

  it("asks shopify for collections updated since the given time", async () => {
    shop.collections.set("502", collectionLine("502", "sale", "BEST_SELLING", 1));
    shop.members.set("502", { sortOrder: "BEST_SELLING", ids: [] });

    const report = (await services().reconcile.run("collections", "2026-09-01T00:00:00Z", "updated_at")).unwrap();
    expect(report).toMatchObject({ resource: "collections", written: 1 });
    expect(shop.collectionQueries).toEqual(["updated_at:>='2026-09-01T00:00:00Z'"]);
    expect((await docsIn(COLLECTIONS)).map((d) => d.id)).toEqual(["502"]);
  });

  it("deletes products shopify no longer has and fetches the ones the index misses", async () => {
    await seed(PRODUCTS, [storedVariant("20011", "2001"), storedVariant("10011", "1001")]);
    shop.products.set("1001", productNode("1001"));
    shop.products.set("5005", productNode("5005"));
    files.set("product-ids", productIdLines(["1001", "5005"]));
    const app = services();

    const report = (await app.reconcile.run("products", null, "id_diff")).unwrap();
    expect(report).toMatchObject({ since: null, deleted: 1, written: 4 });
    expect([...new Set((await docsIn(PRODUCTS)).map((d) => d.product_id))]).toEqual(["1001", "5005"]);
    expect(refetchedIds(app.calls("typesenseProductsRefetch"))).toEqual([["5005", "2001"]]);
  });

  it("refetches an indexed product missing from shopify's ids instead of deleting it", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001")]);
    shop.products.set("1001", productNode("1001"));

    const report = (await services().reconcile.run("products", null, "id_diff")).unwrap();
    expect(report).toMatchObject({ deleted: 0, written: 4 });
    expect((await docsIn(PRODUCTS)).map((d) => d.id)).toEqual(["10011", "10012", "10013", "10014"]);
  });

  it("deletes a collection shopify no longer has, refetches its products and adds the one the index misses", async () => {
    await seed(COLLECTIONS, [storedCollection("505")]);
    await seed(PRODUCTS, [storedVariant("30011", "3001", { collection_ids: ["505"], collections: ["gone"] })]);
    shop.products.set("3001", productNode("3001"));
    shop.collections.set("502", collectionLine("502", "sale", "BEST_SELLING", 1));
    shop.members.set("502", { sortOrder: "BEST_SELLING", ids: [] });

    const report = (await services().reconcile.run("collections", null, "id_diff")).unwrap();
    expect(report).toMatchObject({ written: 5, deleted: 1 });
    expect((await docsIn(COLLECTIONS)).map((d) => d.id)).toEqual(["502"]);
    const products = await docsIn(PRODUCTS);
    expect(products.map((d) => d.id)).toEqual(["30011", "30012", "30013", "30014"]);
    expect(products.every((d) => Array.isArray(d.collection_ids) && !d.collection_ids.includes("505"))).toBe(true);
  });

  it("lets a debounced refetch run between reconcile pages", async () => {
    for (const id of ["1001", "1002", "3001"]) {
      shop.products.set(id, productNode(id));
    }
    const [hold, release] = held();
    shop.hold = hold;
    const app = services({ idsPerRequest: 1 });
    const reconciled = app.reconcile.run("products", "2026-09-01T00:00:00Z", "updated_at");
    await vi.waitFor(() => expect(app.calls("typesenseProductsRefetch")).toHaveLength(1));

    const debounced = app.refetch.products(["3001"]);
    release();
    expect((await reconciled).unwrap()).toMatchObject({ written: 12 });
    expect((await debounced).unwrap()).toMatchObject({ written: 4 });
    expect(refetchedIds(app.calls("typesenseProductsRefetch"))).toEqual([["1001"], ["3001"], ["1002"], ["3001"]]);
  });

  it("shows a run in progress until it finishes", async () => {
    shop.products.set("1001", productNode("1001"));
    const [hold, release] = held();
    shop.listHold = hold;
    const app = services();
    const result = app.reconcile.run("products", "2026-09-01T00:00:00Z", "updated_at");
    await vi.waitFor(() => expect(app.calls("typesenseProductIds")).toHaveLength(1));

    const [current] = app.reconcile.running();
    expect(current).toMatchObject({ resource: "products", mode: "updated_at" });
    expect(Number.isNaN(Date.parse(current?.startedAt ?? ""))).toBe(false);
    release();
    expect((await result).unwrap()).toMatchObject({ written: 4 });
    expect(app.reconcile.running()).toEqual([]);
  });

  it("clears the run in progress and keeps the bookmark when it is aborted", async () => {
    shop.products.set("1001", productNode("1001"));
    const [hold] = held();
    shop.listHold = hold;
    const app = services();
    const controller = new AbortController();
    const result = app.reconcile.run("products", null, "updated_at", { signal: controller.signal });
    await vi.waitFor(() => expect(app.calls("typesenseProductIds")).toHaveLength(1));
    expect(app.reconcile.running()).toHaveLength(1);

    controller.abort();
    expect((await result).isErr()).toBe(true);
    expect(app.reconcile.running()).toEqual([]);
    expect((await app.store.get("reconcile", stateIds.reconcile("products", "updated_at"))).unwrap()).toBeNull();
    expect(app.calls("typesenseProductsRefetch")).toEqual([]);
  });

  it("stops between pages when aborted", async () => {
    for (const id of ["1001", "1002"]) {
      shop.products.set(id, productNode(id));
    }
    const [hold, release] = held();
    shop.hold = hold;
    const app = services({ idsPerRequest: 1 });
    const controller = new AbortController();
    const result = app.reconcile.run("products", null, "updated_at", { signal: controller.signal });
    await vi.waitFor(() => expect(app.calls("typesenseProductsRefetch")).toHaveLength(1));

    controller.abort();
    release();
    expect((await result).isErr()).toBe(true);
    expect(app.calls("typesenseProductsRefetch")).toHaveLength(1);
    expect((await app.store.get("reconcile", stateIds.reconcile("products", "updated_at"))).unwrap()).toBeNull();
  });

  it("stops waiting for shopify's ids when aborted", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001")]);
    const [hold] = held();
    shop.bulkHold = hold;
    const app = services();
    const controller = new AbortController();
    const result = app.reconcile.run("products", null, "id_diff", { signal: controller.signal });
    await vi.waitFor(() => expect(app.calls("typesenseBulkStatus")).toHaveLength(1));

    controller.abort();
    expect((await result).isErr()).toBe(true);
    expect(app.calls("typesenseProductsRefetch")).toEqual([]);
    expect((await docsIn(PRODUCTS)).map((d) => d.id)).toEqual(["10011"]);
  });

  it("fails on a bulk line that is not a product id and refetches nothing", async () => {
    await seed(PRODUCTS, [storedVariant("10011", "1001")]);
    files.set("product-ids", `${productIdLines(["1001"])}{"id":"gid://shopify/Collection/1002"}\n`);
    const app = services();

    const result = await app.reconcile.run("products", null, "id_diff");
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
    expect(app.calls("typesenseProductsRefetch")).toEqual([]);
  });

  it("writes the blog posts updated since a time and deletes one that is no longer published", async () => {
    await seed(ARTICLES, [storedArticle("601"), storedArticle("602")]);
    shop.articles.set("601", articleLine("601", { title: "Edited" }));
    shop.articles.set("602", articleLine("602", { isPublished: false }));
    shop.changedContent = new Set(["601", "602"]);
    const app = services({ settings: { articles: true } });

    const report = (await app.reconcile.run("articles", "2026-09-01T00:00:00Z", "updated_at")).unwrap();
    expect(report).toMatchObject({ resource: "articles", written: 1, deleted: 1 });
    expect(shop.contentQueries).toEqual(["updated_at:>='2026-09-01T00:00:00Z'", "updated_at:>='2026-09-01T00:00:00Z'"]);
    expect((await docsIn(ARTICLES)).map((d) => [d.id, d.title])).toEqual([["601", "Edited"]]);
  });

  it("refetches every article of a blog edited since a time, which the articles' own times miss", async () => {
    await seed(ARTICLES, [storedArticle("601"), storedArticle("603")]);
    const renamed = { ...articleLine("601").blog, title: "Notes", handle: "notes" };
    shop.articles.set("601", articleLine("601", { blog: renamed }));
    shop.articles.set("603", articleLine("603", { blog: { ...renamed, id: "gid://shopify/Blog/72" } }));
    shop.changedBlogs = new Set(["71"]);
    const app = services({ settings: { articles: true } });

    const report = (await app.reconcile.run("articles", "2026-09-01T00:00:00Z", "updated_at")).unwrap();
    expect(report).toMatchObject({ written: 1, deleted: 0 });
    expect(shop.contentQueries).toEqual([
      "updated_at:>='2026-09-01T00:00:00Z'",
      "updated_at:>='2026-09-01T00:00:00Z'",
      "blog_id:71",
    ]);
    expect(await docsIn(ARTICLES)).toEqual([
      expect.objectContaining({ id: "601", blog: expect.objectContaining({ title: "Notes", handle: "notes" }) }),
      expect.objectContaining({ id: "603", blog: expect.objectContaining({ title: "Journal" }) }),
    ]);
  });

  it("deletes a blog post and a page hidden with seo.hidden since a time, and writes them once it is removed", async () => {
    await seed(ARTICLES, [storedArticle("601")]);
    await seed(PAGES, [storedPage("801")]);
    shop.articles.set("601", articleLine("601", { seoHidden: { value: "1" } }));
    shop.pages.set("801", pageLine("801", { seoHidden: { value: "1" } }));
    shop.changedContent = new Set(["601", "801"]);
    const app = services({ settings: { articles: true, pages: true } });
    const reconciled = async (expected: { written: number; deleted: number }) => {
      for (const resource of ["articles", "pages"] as const) {
        const report = (await app.reconcile.run(resource, "2026-09-01T00:00:00Z", "updated_at")).unwrap();
        expect(report).toMatchObject({ resource, ...expected });
      }
    };

    await reconciled({ written: 0, deleted: 1 });
    expect(await docsIn(ARTICLES)).toEqual([]);
    expect(await docsIn(PAGES)).toEqual([]);

    shop.articles.set("601", articleLine("601", { seoHidden: null }));
    shop.pages.set("801", pageLine("801", { seoHidden: null }));
    await reconciled({ written: 1, deleted: 0 });
    expect((await docsIn(ARTICLES)).map((d) => d.id)).toEqual(["601"]);
    expect((await docsIn(PAGES)).map((d) => d.id)).toEqual(["801"]);
  });

  it("compares published pages with the index: deletes the gone and the unpublished, adds the missing", async () => {
    await seed(PAGES, [storedPage("801"), storedPage("802"), storedPage("804")]);
    shop.pages.set("802", pageLine("802", { isPublished: false }));
    shop.pages.set("803", pageLine("803"));
    shop.pages.set("804", pageLine("804"));
    const app = services({ settings: { pages: true } });

    const report = (await app.reconcile.run("pages", null, "id_diff")).unwrap();
    expect(report).toMatchObject({ resource: "pages", since: null, written: 1, deleted: 2 });
    expect(shop.contentQueries).toEqual([PUBLISHED]);
    expect(refetchedIds(app.calls("typesensePagesRefetch"))).toEqual([["803", "801", "802"]]);
    expect((await docsIn(PAGES)).map((d) => d.id)).toEqual(["803", "804"]);
  });

  it("skips a resource that is not indexed", async () => {
    const app = services({ settings: { collections: false } });

    expect((await app.reconcile.run("collections", null, "id_diff")).unwrap()).toBeNull();
    expect(app.calls("typesenseCollectionIds")).toEqual([]);
  });

  it("does nothing before the resource is built", async () => {
    const app = services({ namespace: "s990001" });

    expect((await app.reconcile.run("products", null, "id_diff")).unwrap()).toBeNull();
    expect(app.calls("typesenseBulkRun")).toEqual([]);
  });
});
