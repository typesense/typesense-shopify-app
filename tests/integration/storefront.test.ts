import { readFileSync } from "node:fs";
import {
  SEARCHABLE_FILTER,
  searchableFilter,
  type SoldOut,
  type StorefrontMetafields,
} from "@typesense-shopify/storefront-config";
import { afterAll, afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Node } from "@server/domain/connection";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { type FakeResponse, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import {
  metafieldSelection,
  normalizeProduct,
  rawFromRefetch,
  RefetchProduct,
  withBestSellingRank,
} from "@server/shopify/normalize";
import { createCatalog } from "@server/shopify/catalog";
import { createShopDetails } from "@server/shopify/shopDetails";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { createConfigPublisher, type StorefrontNodes } from "@server/storefront/configPublisher";
import { groupBoosts, productBoosts } from "@server/sync/build/boosts";
import type { ArticleDocument, CollectionDocument, PageDocument } from "@server/sync/build/content";
import { buildProductDocuments } from "@server/sync/build/products";
import { replaceBoosts } from "@server/sync/boostSet";
import { articlesSchema, collectionsSchema, pagesSchema } from "@server/sync/schema/content";
import { productsSchema } from "@server/sync/schema/products";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { createSearchKeys } from "@server/typesense/keys";
import { fixedNamespace } from "@server/typesense/namespace";
import { createAdapter, optionNames } from "../../packages/storefront/src/instantsearch/adapter";
import { collectionFilter, collectionSort } from "../../packages/storefront/src/instantsearch/collection";
import { filtersFor, relevanceIndexName, sortIndexName } from "../../packages/storefront/src/instantsearch/filters";
import { OPTION_LISTS, withSortTag } from "../../packages/storefront/src/instantsearch/results";
import { search } from "../../packages/storefront/src/search";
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

afterEach(() => {
  vi.restoreAllMocks();
});

const Metafields = z.object({
  metafields: z.array(
    z.object({ ownerId: z.string(), namespace: z.string(), key: z.string(), type: z.string(), value: z.string() }),
  ),
});

const accepted = { metafieldsSet: { userErrors: [] } };

// the part of instantsearch's results the tests read
const AdaptedResults = z.object({
  results: z.array(
    z.object({
      nbHits: z.number(),
      hits: z.array(z.object({ handle: z.string(), price: z.number() })),
      facets: z.record(z.string(), z.record(z.string(), z.number())),
      facets_stats: z.object({ price: z.object({ min: z.number(), max: z.number() }) }),
    }),
  ),
});

// searches as the results page does
const searcherFor = (config: StorefrontMetafields["config"], facets: ReadonlyArray<string>) => {
  const { searchClient } = createAdapter(config);
  return async (params: Record<string, unknown>, indexName = config.collections.products) => {
    const requests = [{ indexName, params: { query: "", facets, hitsPerPage: 24, maxValuesPerFacet: 10, ...params } }];
    // the adapter types its client as algolia's composition client too, which no request list satisfies
    const answered: unknown = await Reflect.apply(searchClient.search, searchClient, [requests]);
    const [result] = AdaptedResults.parse(answered).results;
    assert(result !== undefined, "no result");
    return result;
  };
};

// one shop per test, the cluster is shared
const definitionNode = (ownerType: string, namespace: string, key: string, name: string, type: string) => ({
  ownerType,
  namespace,
  key,
  name,
  type: { name: type },
  validations: [],
});

const publisherFor = (
  shopifyShopId: string,
  {
    setConfig = accepted,
    collections = true,
    pages = false,
    articles = false,
    storefront,
    definitions = [],
  }: {
    readonly setConfig?: FakeResponse;
    readonly collections?: boolean;
    readonly pages?: boolean;
    readonly articles?: boolean;
    readonly storefront?: StorefrontNodes;
    readonly definitions?: ReadonlyArray<ReturnType<typeof definitionNode>>;
  } = {},
) => {
  const ns = `s${shopifyShopId}`;
  const namespace = fixedNamespace(ns);
  const admin = fakeShopifyAdmin({
    ...shopDetailsResponse(shopifyShopId),
    typesenseStorefrontConfigSet: setConfig,
    typesenseMetafieldDefinitions: (variables: Record<string, unknown>) => ({
      metafieldDefinitions: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: definitions.filter((d) => d.ownerType === variables.ownerType).map(({ ownerType: _, ...node }) => node),
      },
    }),
    typesenseMetaobjectDefinitionTypes: { nodes: [] },
  });
  const shopDetails = createShopDetails({ admin });
  const store = createStateStore({ cluster, namespace, now: Date.now, log: silentLogger });
  const keys = createSearchKeys({ cluster, store, namespace, log: silentLogger });
  const publisher = createConfigPublisher({
    admin,
    catalog: createCatalog({ admin, settings: { idsPerRequest: 50 } }),
    cluster,
    keys,
    namespace,
    shopDetails,
    settings: { ...defaultIndexSettings, collections, pages, articles },
    storefront: storefront ?? { nodes: ts.nodes, nearestNode: undefined },
    log: silentLogger,
  });
  const published = () =>
    admin.calls
      .filter((call) => call.operation === "typesenseStorefrontConfigSet")
      .map((call) => Metafields.parse(call.variables).metafields);
  const metafield = <K extends keyof StorefrontMetafields>(index: number, key: K): StorefrontMetafields[K] => {
    const written = published()[index]?.find((m) => m.key === key);
    expect(written).toBeDefined();
    return JSON.parse(written?.value ?? "null");
  };
  const config = (index: number) => metafield(index, "config");
  return { ns, publisher, store, published, metafield, config };
};

const seedProducts = async (ns: string) => {
  const physical = `${ns}_products__1`;
  await cluster.client
    .collections()
    .create({ name: physical, enable_nested_fields: true, fields: [{ name: ".*", type: "auto" }] });
  await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: physical });
  await cluster.client
    .collections(physical)
    .documents()
    .create({
      id: "1",
      title: "Slim jean",
      price: 20,
      recently_ordered_count: 12,
      inventory_quantity: 3,
      variants_inventory_count: 9,
      locations_inventory: { "7": 3 },
    });
};

// each document's compare-at price by its id
const compareAtPrices = (documents: ReadonlyArray<{ readonly id: string; readonly compare_at_price?: number }>) =>
  Object.fromEntries(documents.map((document) => [document.id, document.compare_at_price]));

const productInput = (fixture: string) =>
  normalizeProduct(
    rawFromRefetch(
      RefetchProduct.parse(
        JSON.parse(readFileSync(new URL(`../fixtures/products/${fixture}.json`, import.meta.url), "utf8")),
      ),
      metafieldSelection([]),
    ).unwrap(),
  );

const jackets: CollectionDocument = {
  id: "7",
  title: "Jackets",
  handle: "jackets",
  body_html: "",
  body_html_safe: "Coats and shells",
  image: "https://cdn.example.com/jackets.jpg",
  products_count: 1,
  sort_order: "BEST_SELLING",
  updated_at: 1_790_000_000,
};

const jacketCare: PageDocument = {
  id: "5",
  title: "Jacket care",
  handle: "jacket-care",
  body_html: "",
  body_html_safe: "Wash cold",
  created_at: 1_790_000_000,
  updated_at: 1_790_000_000,
};

const testingJackets: ArticleDocument = {
  id: "3",
  title: "How we test our jackets",
  handle: "how-we-test-our-jackets",
  body_html: "",
  body_html_safe: "In the rain",
  tags: [],
  blog: { id: "2", title: "Journal", handle: "journal", commentable: false, created_at: 1_790_000_000 },
  created_at: 1_790_000_000,
  updated_at: 1_790_000_000,
};

// the catalog as the full reindex builds it, with the schemas and documents it writes
const seedCatalog = async (
  ns: string,
  {
    collections = true,
    content = false,
    products: fixtures = ["multi-variant"],
  }: { collections?: boolean; content?: boolean; products?: ReadonlyArray<string> } = {},
) => {
  const ctx = {
    shopCurrency: "USD",
    primaryLocale: "en",
    now: Date.parse("2026-09-25T12:00:00Z"),
    metafields: [],
    metaobjects: new Map(),
  };
  const products = `${ns}_products__1`;
  await cluster.client.collections().create(productsSchema(products, defaultIndexSettings, ctx));
  await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: products });
  const documents = fixtures.flatMap((fixture) =>
    buildProductDocuments(withBestSellingRank(productInput(fixture), null), defaultIndexSettings, ctx),
  );
  await cluster.client
    .collections(products)
    .documents()
    .import([...documents], { action: "create" });
  if (collections) {
    const physical = `${ns}_collections__1`;
    await cluster.client.collections().create(collectionsSchema(physical, ctx));
    await cluster.client.aliases().upsert(`${ns}_collections`, { collection_name: physical });
    await cluster.client.collections(physical).documents().create(jackets);
  }
  if (content) {
    await cluster.client.collections().create(pagesSchema(`${ns}_pages__1`, ctx));
    await cluster.client.aliases().upsert(`${ns}_pages`, { collection_name: `${ns}_pages__1` });
    await cluster.client.collections(`${ns}_pages__1`).documents().create(jacketCare);
    await cluster.client.collections().create(articlesSchema(`${ns}_articles__1`, ctx));
    await cluster.client.aliases().upsert(`${ns}_articles`, { collection_name: `${ns}_articles__1` });
    await cluster.client.collections(`${ns}_articles__1`).documents().create(testingJackets);
  }
  return documents;
};

const searchAs = (key: string, collection: string, params: Record<string, string> = {}) =>
  createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(key) }).request(
    "collections.documents.search",
    (c) =>
      c
        .collections(collection)
        .documents()
        .search({ q: "jean", query_by: "title", ...params }),
  );

describe("storefront config", () => {
  it("publishes a scoped key that searches the store's aliases without sales and stock figures", async () => {
    const shop = publisherFor("990201");
    await seedProducts(shop.ns);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const ownerId = "gid://shopify/AppInstallation/1";
    expect(shop.published()[0]?.map(({ value: _value, ...rest }) => rest)).toEqual([
      { ownerId, namespace: "storefront", key: "config", type: "json" },
      { ownerId, namespace: "storefront", key: "facets", type: "json" },
      { ownerId, namespace: "storefront", key: "sort_orders", type: "json" },
      { ownerId, namespace: "storefront", key: "metafield_filters", type: "json" },
    ]);
    const config = shop.config(0);
    expect(config).toEqual({
      version: 1,
      connection: { nodes: ts.nodes, search_api_key: config.connection.search_api_key },
      collections: {
        products: `${shop.ns}_products`,
        collections: `${shop.ns}_collections`,
        pages: `${shop.ns}_pages`,
        articles: `${shop.ns}_articles`,
      },
      index: { products: true, collections: true, pages: false, articles: false },
      show_products: true,
      presets: {
        search: `${shop.ns}_search`,
        autocomplete: `${shop.ns}_autocomplete`,
        collection_page: `${shop.ns}_collection_page`,
      },
      query: {
        query_by: [
          "title",
          "variant_title",
          "vendor",
          "product_type",
          "tags",
          "handle",
          "sku",
          "barcode",
          "body_html_safe",
        ],
        query_by_weights: [8, 6, 5, 5, 4, 3, 3, 3, 1],
      },
      autocomplete: { min_chars: 1, hits_per_page: { products: 6, collections: 3, pages: 2, articles: 2 } },
      instant_search: { hits_per_page: { products: 24 }, default_facet_limit: 10 },
    });
    expect(shop.metafield(0, "facets")).toEqual([
      { source: "field", name: "vendor", type: "disjunctive" },
      { source: "field", name: "product_type", type: "disjunctive" },
      { source: "field", name: "tags", type: "disjunctive" },
      { source: "field", name: "price", type: "slider" },
      { source: "option", name: "options", type: "disjunctive" },
    ]);
    expect(shop.metafield(0, "sort_orders")).toEqual([
      { key: "price-ascending", field: "variants_min_price", direction: "asc" },
      { key: "price-descending", field: "variants_min_price", direction: "desc" },
      { key: "created-descending", field: "published_at", direction: "desc" },
    ]);

    const key = config.connection.search_api_key;
    const found = (await searchAs(key, `${shop.ns}_products`)).unwrap();
    expect(found.hits?.map((hit) => hit.document)).toEqual([{ id: "1", title: "Slim jean", price: 20 }]);
    // the key's exclusions replace the request's
    const asked = await searchAs(key, `${shop.ns}_products`, {
      include_fields: "title,recently_ordered_count,inventory_quantity",
      exclude_fields: "",
    });
    expect(asked.unwrap().hits?.map((hit) => hit.document)).toEqual([{ title: "Slim jean" }]);
    const meta = await searchAs(key, `${shop.ns}_meta`);
    expect(meta.isErr() && meta.error.status).toBe(401);
  });

  it("publishes the same key until the parent key is minted again", async () => {
    const shop = publisherFor("990202");
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const [first, second] = [shop.config(0), shop.config(1)];
    expect(second.connection.search_api_key).toBe(first.connection.search_api_key);

    const removed = await shop.store.remove(stateIds.key);
    expect(removed.isOk()).toBe(true);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.config(2).connection.search_api_key).not.toBe(first.connection.search_api_key);
  });

  it("publishes the storefront's nodes and whether collections, pages and blog posts are searched", async () => {
    const nodes: ReadonlyArray<Node> = [{ host: "search.example.com", port: 443, protocol: "https", path: "/ts" }];
    const nearestNode: Node = { host: "near.example.com", port: 443, protocol: "https" };
    const shop = publisherFor("990203", { collections: false, pages: true, storefront: { nodes, nearestNode } });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const { connection, index } = shop.config(0);
    expect(connection.nodes).toEqual(nodes);
    expect(connection.nearest_node).toEqual(nearestNode);
    expect(index).toEqual({ products: true, collections: false, pages: true, articles: false });
  });

  it("publishes the filter parameter of each metafield the products index has, with its field, kind and current name", async () => {
    const material = definitionNode("PRODUCT", "custom", "material", "Material", "single_line_text_field");
    const color = definitionNode("PRODUCT", "shopify", "color-pattern", "Color", "list.metaobject_reference");
    const finish = definitionNode("PRODUCTVARIANT", "custom", "finish", "Finish", "boolean");
    const shop = publisherFor("990211", {
      definitions: [
        { ...material, name: "Fabric content" },
        color,
        finish,
        definitionNode("PRODUCT", "custom", "care", "Care", "single_line_text_field"),
      ],
    });
    const built = [material, color, finish].map(({ ownerType, namespace, key, name, type }) => ({
      ownerType: ownerType === "PRODUCT" ? ("PRODUCT" as const) : ("PRODUCTVARIANT" as const),
      namespace,
      key,
      name,
      type: type.name,
      metaobjectType: null,
    }));
    const physical = `${shop.ns}_products__1`;
    await cluster.client
      .collections()
      .create(productsSchema(physical, defaultIndexSettings, { primaryLocale: "en", metafields: built }));
    await cluster.client.aliases().upsert(`${shop.ns}_products`, { collection_name: physical });

    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.metafield(0, "metafield_filters")).toEqual({
      "filter.p.m.custom.material": { field: "p.m.custom.material", kind: "text", label: "Fabric content" },
      "filter.v.m.custom.finish": { field: "v.m.custom.finish", kind: "boolean", label: "Finish" },
      "filter.v.t.shopify.color-pattern": { field: "v.t.shopify.color-pattern.id", kind: "taxonomy", label: "Color" },
    });
  });

  // a filter of the new kind on the old field fails the whole search
  it("leaves out a metafield filter whose definition changed type until the rebuild swaps", async () => {
    const weight = definitionNode("PRODUCT", "custom", "weight", "Weight", "number_integer");
    const care = definitionNode("PRODUCT", "custom", "care", "Care", "single_line_text_field");
    const shop = publisherFor("990213", {
      definitions: [{ ...weight, type: { name: "single_line_text_field" } }, care],
    });
    const built = [weight, care].map(({ namespace, key, name, type }) => ({
      ownerType: "PRODUCT" as const,
      namespace,
      key,
      name,
      type: type.name,
      metaobjectType: null,
    }));
    const physical = `${shop.ns}_products__1`;
    await cluster.client
      .collections()
      .create(productsSchema(physical, defaultIndexSettings, { primaryLocale: "en", metafields: built }));
    await cluster.client.aliases().upsert(`${shop.ns}_products`, { collection_name: physical });

    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.metafield(0, "metafield_filters")).toEqual({
      "filter.p.m.custom.care": { field: "p.m.custom.care", kind: "text", label: "Care" },
    });
  });

  it("publishes no metafield filter before the products index is built", async () => {
    const shop = publisherFor("990212", {
      definitions: [definitionNode("PRODUCT", "custom", "material", "Material", "single_line_text_field")],
    });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.metafield(0, "metafield_filters")).toEqual({});
  });

  it("lets the storefront search products once each, collections, pages and blog posts with the published config", async () => {
    const shop = publisherFor("990205", { pages: true, articles: true });
    const documents = await seedCatalog(shop.ns, { content: true });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);

    // the preset is not created until relevance settings exist, and typesense ignores it
    const outcome = await search(config, "jack", "last", new AbortController().signal);
    assert(outcome.ok, "search failed");
    const [first] = documents;
    const shown = documents.find((document) => document.id === outcome.results.products[0]?.document.id);
    expect(outcome.results.products).toEqual([
      {
        document: {
          id: expect.any(String),
          handle: "alpine-jacket",
          title: "Alpine Jacket",
          vendor: "Summit",
          product_type: "Jackets",
          price: expect.any(Number),
          compare_at_price: shown?.compare_at_price,
          variants_min_price: first?.variants_min_price,
          variants_max_price: first?.variants_max_price,
          variants_compare_at_price_min: 120,
          variants_compare_at_price_max: 150,
          image: expect.any(String),
          product_image: first?.product_image,
          product_available: true,
        },
        title: "Alpine <mark>Jack</mark>et",
      },
    ]);
    expect(outcome.results.collections).toEqual([
      { document: { id: "7", handle: "jackets", title: "Jackets" }, title: "<mark>Jack</mark>ets" },
    ]);
    expect(outcome.results.pages).toEqual([
      { document: { id: "5", handle: "jacket-care", title: "Jacket care" }, title: "<mark>Jack</mark>et care" },
    ]);
    expect(outcome.results.articles).toEqual([
      {
        document: {
          id: "3",
          handle: "how-we-test-our-jackets",
          title: "How we test our jackets",
          blog: { handle: "journal" },
        },
        title: "How we test our <mark>jack</mark>ets",
      },
    ]);

    const variants = await search({ ...config, show_products: false }, "jack", "last", new AbortController().signal);
    assert(variants.ok, "search failed");
    expect(variants.results.products.map((hit) => hit.document.id).toSorted()).toEqual(
      documents.map((document) => document.id).toSorted(),
    );
    // the fixture's variants at 120 and 99.50 have compare-at prices of 150 and 120, the other two none
    expect(compareAtPrices(variants.results.products.map((hit) => hit.document))).toEqual({ "2001": 150, "2003": 120 });
  });

  it("lets the results page facet, filter and sort the catalog with the published metafields", async () => {
    const shop = publisherFor("990207");
    await seedCatalog(shop.ns, { products: ["multi-variant", "single-default-variant"] });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);

    const names = await optionNames(createAdapter(config).typesenseClient, config, OPTION_LISTS, SEARCHABLE_FILTER);
    expect(names.toSorted()).toEqual(["Color", "Size"]);
    const facets = filtersFor(shop.metafield(0, "facets"), names, {}).map((filter) => filter.attribute);
    expect(facets).toEqual([
      "vendor",
      "product_type",
      "tags",
      "price",
      ...names.map((name) => `options.${name.toLowerCase()}`),
    ]);

    const indexName = config.collections.products;
    const searchWith = searcherFor(config, facets);

    // one hit per product, and counts of products
    const all = await searchWith({});
    expect(all.nbHits).toBe(2);
    expect(all.facets["vendor"]).toEqual({ Summit: 2 });
    expect(all.facets["options.color"]).toEqual({ Black: 1, Blue: 1 });
    expect(all.facets_stats.price).toEqual({ min: 25, max: 120 });

    const blue = await searchWith({ facetFilters: [["options.color:Blue"]] });
    expect(blue.hits.map((hit) => [hit.handle, hit.price])).toEqual([["alpine-jacket", 99.5]]);
    const ranged = await searchWith({ numericFilters: ["price>=50", "price<=110"] });
    expect(ranged.hits.map((hit) => hit.handle)).toEqual(["alpine-jacket"]);

    const sorted = await Promise.all(
      shop
        .metafield(0, "sort_orders")
        .map((order) => searchWith({}, sortIndexName(indexName, `${order.field}:${order.direction}`))),
    );
    expect(sorted.map((result) => result.hits.map((hit) => hit.handle))).toEqual([
      ["canvas-tote", "alpine-jacket"],
      ["alpine-jacket", "canvas-tote"],
      [expect.any(String), expect.any(String)],
    ]);
  });

  // shopify sorts a product by its lowest price both ways, checked on the dev store on 2026-11-12
  it("sorts the results page by each product's lowest price", async () => {
    const shop = publisherFor("990214");
    const documents = await seedCatalog(shop.ns, { products: ["multi-variant", "single-default-variant"] });
    const jacket = documents.find((document) => document.handle === "alpine-jacket");
    expect([jacket?.variants_min_price, jacket?.variants_max_price]).toEqual([99.5, 120]);
    // between the jacket's lowest and highest prices
    for (const document of documents.filter((d) => d.handle === "canvas-tote")) {
      await cluster.client
        .collections(`${shop.ns}_products`)
        .documents(document.id)
        .update({ price: 110, variants_min_price: 110, variants_max_price: 110 });
    }
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const searchWith = searcherFor(config, ["price"]);
    const sorted = async (key: string) => {
      const order = shop.metafield(0, "sort_orders").find((candidate) => candidate.key === key);
      assert(order !== undefined, `no ${key} sort`);
      const found = await searchWith(
        {},
        sortIndexName(config.collections.products, `${order.field}:${order.direction}`),
      );
      return found.hits.map((hit) => hit.handle);
    };
    expect(await sorted("price-ascending")).toEqual(["alpine-jacket", "canvas-tote"]);
    expect(await sorted("price-descending")).toEqual(["canvas-tote", "alpine-jacket"]);
  });

  // shopify lists sold-out products last when it ranks by relevance, in its search and its predictive search, checked
  // on the dev store on 2026-11-13
  it("lists a sold-out product last by relevance or hides it, in the autocomplete and on the results page", async () => {
    const shop = publisherFor("990218");
    const documents = await seedCatalog(shop.ns, { products: ["multi-variant", "single-default-variant"] });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const suggested = async (soldOut: SoldOut) => {
      const outcome = await search(config, "summit", soldOut, new AbortController().signal);
      assert(outcome.ok, "search failed");
      return outcome.results.products.map((hit) => hit.document.handle);
    };
    const searchWith = searcherFor(config, ["vendor", "price"]);
    const results = (soldOut: SoldOut) =>
      searchWith(
        { query: "summit", filters: searchableFilter(soldOut) },
        relevanceIndexName(config.collections.products, soldOut),
      );

    const [first, second] = await suggested("show");
    assert(first !== undefined && second !== undefined, "both products match");
    expect((await results("show")).hits.map((hit) => hit.handle)).toEqual([first, second]);
    // the product typesense ranks first runs out
    for (const document of documents.filter((d) => d.handle === first)) {
      await cluster.client
        .collections(`${shop.ns}_products`)
        .documents(document.id)
        .update({ inventory_available: false, product_available: false });
    }

    expect(await suggested("show")).toEqual([first, second]);
    expect(await suggested("last")).toEqual([second, first]);
    expect(await suggested("hide")).toEqual([second]);
    expect((await results("show")).hits.map((hit) => hit.handle)).toEqual([first, second]);
    expect((await results("last")).hits.map((hit) => hit.handle)).toEqual([second, first]);
    const hidden = await results("hide");
    expect(hidden.hits.map((hit) => hit.handle)).toEqual([second]);
    expect([hidden.nbHits, hidden.facets["vendor"]]).toEqual([1, { Summit: 1 }]);
  });

  it("lists best sellers first among equal matches and unranked products last, in the autocomplete and on the results page", async () => {
    const shop = publisherFor("990221");
    const products = `${shop.ns}_products`;
    const unranked = await seedCatalog(shop.ns);
    // copies of the unranked product, added after it with rank 1 before rank 3. typesense breaks ties newest first
    const copies = [1, 3].flatMap((rank) =>
      unranked.map((document) => ({
        ...document,
        id: `${rank}${document.id}`,
        product_id: `${rank}${document.product_id}`,
        handle: `ranked-${rank}`,
        best_selling_rank: rank,
      })),
    );
    await cluster.client.collections(products).documents().import(copies, { action: "create" });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);

    const matched = await cluster.client
      .collections(products)
      .documents()
      .search({ q: "summit", query_by: config.query.query_by.join(","), group_by: "product_id", group_limit: 1 });
    const scores = matched.grouped_hits?.map((group) => group.hits[0]?.text_match_info?.score);
    expect(scores).toHaveLength(3);
    expect(new Set(scores).size).toBe(1);

    const searchWith = searcherFor(config, ["vendor", "price"]);
    for (const soldOut of ["last", "hide", "show"] as const) {
      const suggested = await search(config, "summit", soldOut, new AbortController().signal);
      assert(suggested.ok, "search failed");
      expect(suggested.results.products.map((hit) => hit.document.handle)).toEqual([
        "ranked-1",
        "ranked-3",
        "alpine-jacket",
      ]);
      const results = await searchWith(
        { query: "summit", filters: searchableFilter(soldOut) },
        relevanceIndexName(products, soldOut),
      );
      expect(results.hits.map((hit) => hit.handle)).toEqual(["ranked-1", "ranked-3", "alpine-jacket"]);
    }
  });

  // shopify kept a product whose only navy variant was sold out in place under a navy filter, checked on the dev store
  // on 2026-11-13
  it("keeps a product with a variant that can be sold, under a filter only its sold-out variant matches", async () => {
    const shop = publisherFor("990219");
    const documents = await seedCatalog(shop.ns);
    expect(documents.find((d) => d.options["color"] === "Black" && d.options["size"] === "M")).toMatchObject({
      inventory_available: false,
      product_available: true,
    });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const found = await searcherFor(config, ["vendor", "price"])(
      { filters: searchableFilter("hide"), facetFilters: [["options.color:Black"], ["options.size:M"]] },
      relevanceIndexName(config.collections.products, "last"),
    );
    expect(found.hits.map((hit) => hit.handle)).toEqual(["alpine-jacket"]);
  });

  // the ids search & discovery's category filter carries, checked on the dev store on 2026-11-13. the field splits on
  // hyphens and an ancestor's id is a prefix of its children's
  it("filters products by their category's taxonomy id and names each id through its facet's parent", async () => {
    const shop = publisherFor("990215");
    const products = `${shop.ns}_products`;
    const documents = await seedCatalog(shop.ns, { collections: false, products: ["taxonomy-three-levels"] });
    await cluster.client
      .collections(products)
      .documents()
      .import(
        documents.map((document) => ({
          ...document,
          id: `9${document.id}`,
          product_id: "1003",
          category: {
            lvl0: "Sporting Goods",
            lvl1: "Sporting Goods > Outdoor Recreation",
            id: "sg-4",
            name: "Outdoor Recreation",
          },
        })),
        { action: "create" },
      );
    const grouped = (params: Record<string, string>) =>
      cluster.client
        .collections(products)
        .documents()
        .search({ q: "*", group_by: "product_id", group_limit: 1, ...params });
    const matching = async (id: string) =>
      (await grouped({ filter_by: `category.id:=[${id}]` })).grouped_hits?.map((group) => group.group_key);
    expect(await matching("sg-4-17")).toEqual([["1001"]]);
    expect(await matching("sg-4")).toEqual([["1003"]]);
    const all = await grouped({ facet_by: "category.id", facet_return_parent: "category.id" });
    const counts = all.facet_counts?.find((facet) => facet.field_name === "category.id")?.counts ?? [];
    const named = counts.map((count) => [count.value, count.count, count.parent?.["name"]]);
    expect(named.toSorted(([a], [b]) => String(a).localeCompare(String(b)))).toEqual([
      ["sg-4", 1, "Outdoor Recreation"],
      ["sg-4-17", 1, "Winter Sports"],
    ]);
  });

  // instantsearch escapes a value that starts with a hyphen, and the adapter keeps the backslash, which typesense cannot
  // read as a number
  it("filters on a negative number, as instantsearch escapes it", async () => {
    const shop = publisherFor("990216");
    const documents = await seedCatalog(shop.ns, { products: ["multi-variant", "single-default-variant"] });
    for (const document of documents) {
      await cluster.client
        .collections(`${shop.ns}_products`)
        .documents(document.id)
        .update({ named_numbers: { rating: document.handle === "canvas-tote" ? -10 : -1_000_000 } });
    }
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const cold = await searcherFor(shop.config(0), ["named_numbers.rating", "price"])({
      facetFilters: [["named_numbers.rating:\\-10"]],
    });
    expect(cold.hits.map((hit) => hit.handle)).toEqual(["canvas-tote"]);
    // typesense can give a float facet value in exponent notation
    const colder = await searcherFor(shop.config(0), ["named_numbers.rating", "price"])({
      facetFilters: [["named_numbers.rating:\\-1e+06"]],
    });
    expect(colder.hits.map((hit) => hit.handle)).toEqual(["alpine-jacket"]);
  });

  it("filters on a value that holds a colon, as structured tags do", async () => {
    const shop = publisherFor("990210");
    const documents = await seedCatalog(shop.ns, { products: ["multi-variant", "single-default-variant"] });
    for (const document of documents) {
      await cluster.client
        .collections(`${shop.ns}_products`)
        .documents(document.id)
        .update({ tags: [document.handle === "canvas-tote" ? "size:small" : "size:large"] });
    }
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const facets = filtersFor(shop.metafield(0, "facets"), [], {}).map((filter) => filter.attribute);

    // the adapter splits the refinement at its last colon, typesense reads the field up to the first
    const small = await searcherFor(config, facets)({ facetFilters: [["tags:size:small"]] });
    expect(small.hits.map((hit) => hit.handle)).toEqual(["canvas-tote"]);
  });

  it("ranks the option names by the products search shows that have them", async () => {
    const shop = publisherFor("990209");
    const physical = `${shop.ns}_products__1`;
    await cluster.client.collections().create({
      name: physical,
      fields: [
        { name: "product_id", type: "string", facet: true },
        { name: "option_names", type: "string[]", facet: true },
        { name: "seo_hidden", type: "bool" },
      ],
    });
    await cluster.client.aliases().upsert(`${shop.ns}_products`, { collection_name: physical });
    // one product with three sizes, two products with a color, three hidden by seo.hidden with a material
    await cluster.client
      .collections(physical)
      .documents()
      .import(
        [
          ...["1", "2", "3"].map((id) => ({ id, product_id: "a", option_names: ["Size"], seo_hidden: false })),
          { id: "4", product_id: "b", option_names: ["Color"], seo_hidden: false },
          { id: "5", product_id: "c", option_names: ["Color"], seo_hidden: false },
          ...["d", "e", "f"].map((id) => ({ id, product_id: id, option_names: ["Material"], seo_hidden: true })),
        ],
        { action: "create" },
      );
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    expect(await optionNames(createAdapter(config).typesenseClient, config, 1, SEARCHABLE_FILTER)).toEqual(["Color"]);
  });

  it("finds no option names in a catalog whose products have no options", async () => {
    const shop = publisherFor("990208");
    await seedCatalog(shop.ns, { products: ["single-default-variant"] });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const adapter = createAdapter(config);
    expect(await optionNames(adapter.typesenseClient, config, OPTION_LISTS, SEARCHABLE_FILTER)).toEqual([]);
  });

  // the config file can turn a section on before its first build makes the alias
  it("lets the storefront list products when another searched alias is missing, and logs typesense's answer", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shop = publisherFor("990206", { pages: true });
    await seedCatalog(shop.ns, { collections: false });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const outcome = await search(shop.config(0), "jack", "last", new AbortController().signal);
    assert(outcome.ok, "search failed");
    expect(outcome.results.products.map((hit) => hit.document.handle)).toEqual(["alpine-jacket"]);
    expect(outcome.results.collections).toEqual([]);
    expect(outcome.results.pages).toEqual([]);
    expect(logged.mock.calls.map(([error]) => (error instanceof Error ? error.message : error))).toEqual([
      "typesense answered 404 Collection not found for collections",
      "typesense answered 404 Collection not found for pages",
    ]);
  });

  it("gives the storefront typesense's answer when the products alias is missing", async () => {
    const shop = publisherFor("990220");
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const outcome = await search(shop.config(0), "jack", "last", new AbortController().signal);
    expect(!outcome.ok && outcome.error.message).toBe("typesense answered 404 Collection not found");
  });

  it("reports the user errors when shopify refuses the config", async () => {
    const shop = publisherFor("990204", {
      setConfig: {
        metafieldsSet: { userErrors: [{ field: ["metafields", "0", "value"], message: "Value is too big" }] },
      },
    });
    const published = await shop.publisher.publish();
    expect(published.isErr() && published.error._tag).toBe("StorefrontConfigRejected");
    expect(published.isErr() && published.error.message).toBe("Value is too big");
  });
});

const handleOf = (title: string) => title.toLowerCase().replaceAll(" ", "-");

describe("search & discovery boosts", () => {
  interface Listed {
    readonly product: string;
    readonly title: string;
    readonly rank: number;
    readonly price: number;
    readonly type?: string;
    readonly tags?: ReadonlyArray<string>;
    readonly soldOut?: boolean;
    readonly boosts?: ReadonlyArray<string>;
  }

  const COLLECTION = 841;

  // equal text matches for snowboard and for t-shirt, ranked as best sellers
  const LISTED: ReadonlyArray<Listed> = [
    { product: "301", title: "Oxygen Snowboard", rank: 1, price: 30 },
    { product: "302", title: "Videographer Snowboard", rank: 2, price: 50, tags: ["oxygen"], boosts: ["Snowboard"] },
    { product: "303", title: "Liquid Snowboard", rank: 3, price: 40, boosts: ["snowboard"] },
    { product: "304", title: "Spare Snowboard", rank: 4, price: 20, soldOut: true },
    { product: "311", title: "Basic Tee", rank: 11, price: 15, type: "T-Shirt" },
    { product: "312", title: "Translated Tee", rank: 12, price: 25, type: "T-Shirt", boosts: ["t-shirt"] },
    { product: "313", title: "Striped Tee", rank: 13, price: 20, type: "T-Shirt" },
    { product: "321", title: "Cafe Cup", rank: 21, price: 10, type: "Mugs" },
    { product: "322", title: "Cafe Mug", rank: 22, price: 12, type: "Mugs", boosts: ["Café"] },
    { product: "331", title: "Run Sock", rank: 31, price: 8, type: "Socks" },
    { product: "332", title: "Run Shoe", rank: 32, price: 90, type: "Socks", boosts: ["running"] },
  ];

  // the catalog as a rebuild leaves it, the merchant's sets first and the app's boosts last
  const boostedShop = async (
    shopifyShopId: string,
    merchantSets: ReadonlyArray<string> = [],
    listedFor: (listed: Listed) => Listed = (listed) => listed,
    primaryLocale = "en",
  ) => {
    const catalog = LISTED.map(listedFor);
    const shop = publisherFor(shopifyShopId, { collections: false });
    const ctx = {
      shopCurrency: "USD",
      primaryLocale,
      now: Date.parse("2026-09-25T12:00:00Z"),
      metafields: [],
      metaobjects: new Map(),
    };
    const physical = `${shop.ns}_products__1`;
    await cluster.client.collections().create(productsSchema(physical, defaultIndexSettings, ctx));
    await cluster.client.aliases().upsert(`${shop.ns}_products`, { collection_name: physical });
    const [base] = buildProductDocuments(
      withBestSellingRank(productInput("single-default-variant"), null),
      defaultIndexSettings,
      ctx,
    );
    assert(base !== undefined, "the fixture is indexed");
    const documents = catalog.map((listed) => ({
      ...base,
      id: `${listed.product}1`,
      product_id: listed.product,
      title: listed.title,
      handle: handleOf(listed.title),
      product_type: listed.type ?? "Snowboards",
      tags: [...(listed.tags ?? [])],
      price: listed.price,
      variants_min_price: listed.price,
      variants_max_price: listed.price,
      best_selling_rank: listed.rank,
      product_available: listed.soldOut !== true,
      inventory_available: listed.soldOut !== true,
      collection_ids: [String(COLLECTION)],
    }));
    await cluster.client.collections(physical).documents().import(documents, { action: "create" });
    const boosts = `${shop.ns}_boosts`;
    const boosted = groupBoosts(
      catalog.map((listed) =>
        productBoosts({
          id: listed.product,
          searchBoosts: listed.boosts === undefined ? null : JSON.stringify(listed.boosts),
        }),
      ),
    );
    (await replaceBoosts(cluster, boosts, boosted)).unwrap();
    await cluster.client.collections(physical).update({ curation_sets: [...merchantSets, boosts] });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const config = shop.config(0);
    const suggested = async (q: string, soldOut: SoldOut = "last") => {
      const outcome = await search(config, q, soldOut, new AbortController().signal);
      assert(outcome.ok, "search failed");
      return outcome.results.products.map((hit) => hit.document.handle);
    };
    const { searchClient } = createAdapter(config);
    const products = config.collections.products;
    const handles = async (client: typeof searchClient, indexName: string, params: Record<string, unknown>) => {
      const answered: unknown = await Reflect.apply(client.search, client, [[{ indexName, params }]]);
      const [result] = z
        .object({ results: z.array(z.object({ hits: z.array(z.object({ handle: z.string() })) })) })
        .parse(answered).results;
      assert(result !== undefined, "no result");
      return result.hits.map((hit) => hit.handle);
    };
    // searches as the results page does, under relevance or another sort
    const listed = (q: string, soldOut: SoldOut = "last", sort: string | null = null) => {
      const relevance = relevanceIndexName(products, soldOut);
      return handles(
        withSortTag(searchClient, products, relevance),
        sort === null ? relevance : sortIndexName(products, sort),
        {
          query: q,
          filters: searchableFilter(soldOut),
          hitsPerPage: 24,
        },
      );
    };
    // a collection page sends no query and no curation tag
    const collectionPage = (value: string) => {
      const sort = collectionSort(value, null);
      assert(sort !== null, "a sort the index serves");
      return handles(searchClient, sortIndexName(products, sort), {
        query: "",
        filters: collectionFilter(COLLECTION),
        hitsPerPage: 24,
      });
    };
    return { ns: shop.ns, physical, suggested, listed, collectionPage };
  };

  const [oxygen, videographer, liquid, spare, basic, translated, striped, cup, mug, sock, shoe] = LISTED.map((l) =>
    handleOf(l.title),
  );

  it("boosts the products for a query typesense matches to their term, as shopify matched them", async () => {
    const shop = await boostedShop("990301");
    const boosted = [videographer, liquid, oxygen, spare];
    const plain = [oxygen, videographer, liquid, spare];
    const tees = [translated, basic, striped];
    const plainTees = [basic, translated, striped];

    for (const q of ["snowboard", "Snowboard", "SNOWBOARD", "snowboards", " snowboard "]) {
      expect([q, await shop.suggested(q)]).toEqual([q, boosted]);
      expect([q, await shop.listed(q)]).toEqual([q, boosted]);
    }
    // a prefix, a misspelling and a longer query get no boost
    for (const q of ["snow", "snowb", "snowbaord"]) {
      expect([q, await shop.suggested(q)]).toEqual([q, plain]);
    }
    expect(await shop.suggested("oxygen snowboard")).toEqual([oxygen, videographer]);
    for (const q of ["t-shirt", "T-SHIRT", "t shirt", "t-shirts"]) {
      expect([q, await shop.suggested(q)]).toEqual([q, tees]);
      expect([q, await shop.listed(q)]).toEqual([q, tees]);
    }
    expect(await shop.suggested("tshirt")).toEqual(plainTees);
    // accents fold, and the english stemmer goes past plurals
    for (const q of ["cafe", "café", "cafes"]) {
      expect([q, await shop.suggested(q)]).toEqual([q, [mug, cup]]);
    }
    expect(await shop.suggested("run")).toEqual([shoe, sock]);
  });

  // typesense drops ten modifier letters, ʹ ʺ ʻ ʼ ʽ ˆ ˈ ˊ ˋ ˍ, and keeps every other letter and number
  it("leaves a collection page in its sort when a term holds no letter or number typesense keeps", async () => {
    const shop = await boostedShop("990306", [], (listed) =>
      listed.product === "301"
        ? {
            ...listed,
            boosts: ["&", "+", "#", "!!", "’", "!!!", "ʹ", "ʺ", "ʻ", "ʼ", "ʽ", "ˆ", "ˈ", "ˊ", "ˋ", "ˍ", "ʻʼ", "ʼ!"],
          }
        : listed,
    );
    const unboosted = await boostedShop("990307", [], ({ boosts: _boosts, ...listed }) => listed);
    for (const sort of ["price-ascending", "created-descending", "title-ascending"]) {
      expect([sort, await shop.collectionPage(sort)]).toEqual([sort, await unboosted.collectionPage(sort)]);
    }
    expect(await shop.listed("snowboard")).toEqual([videographer, liquid, oxygen, spare]);
  });

  // each term with the searches that boost its product and those that don't, from runs on typesense 30.2 on 2026-12-14
  const SPELLINGS: ReadonlyArray<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> = [
    ["İstanbul", ["istanbul", "İstanbul", "ISTANBUL", "Istanbul", "ıstanbul"], []],
    ["Crème", ["crème", "CRÈME", "creme", "Creme"], ["cre\u0300me"]],
    ["Łódź", ["łódź", "ŁÓDŹ", "lodz"], []],
    ["Ŋoma", ["ŋoma"], ["ŊOMA", "noma"]],
    ["Straße", ["straße", "STRASSE", "strasse"], ["STRAẞE"]],
    ["Șosea", ["șosea", "ȘOSEA", "sosea"], []],
    ["Ｓｌｅｄ", ["ｓｌｅｄ", "sled", "SLED"], []],
    ["Phở", ["phở", "Phở", "PHở"], ["PHỞ", "pho", "pho\u031b\u0309", "ph\u01a1\u0309"]],
    ["Việt Nam", ["việt nam", "Việt NAM"], ["VIỆT NAM", "viet nam"]],
    ["Əla", ["əla"], ["ƏLA", "ela"]],
    ["Παπούτσια", ["παπούτσια"], ["Παπούτσια", "ΠΑΠΟΎΤΣΙΑ", "παπουτσια"]],
    ["Сноуборд", ["сноуборд"], ["Сноуборд", "СНОУБОРД"]],
    ["Սարեր", ["սարեր"], ["Սարեր", "ՍԱՐԵՐ"]],
    ["\u091c\u093c\u093e\u0930\u093e", ["\u091c\u093c\u093e\u0930\u093e"], ["\u095b\u093e\u0930\u093e"]],
  ];

  it("folds case and accents where typesense does, and boosts other letters typed in lowercase with their accents", async () => {
    const searches = SPELLINGS.flatMap(([, boosting, plain]) => [...boosting, ...plain]);
    const shop = await boostedShop("990308", [], ({ boosts: _boosts, ...listed }) =>
      listed.title.endsWith("Snowboard")
        ? {
            ...listed,
            tags: [...(listed.tags ?? []), ...searches],
            ...(listed.product === "303" ? { boosts: SPELLINGS.map(([term]) => term) } : {}),
          }
        : listed,
    );
    const boosted = [liquid, oxygen, videographer, spare];
    const plain = [oxygen, videographer, liquid, spare];
    for (const [term, boosting, others] of SPELLINGS) {
      for (const q of boosting) {
        expect([term, q, await shop.suggested(q)]).toEqual([term, q, boosted]);
        expect([term, q, await shop.listed(q)]).toEqual([term, q, boosted]);
      }
      for (const q of others) {
        expect([term, q, await shop.suggested(q)]).toEqual([term, q, plain]);
      }
    }
  });

  // nfc would rewrite each of these terms
  it("boosts a search typed as the merchant typed the term", async () => {
    const terms = ["\uf914", "\u0958\u093f\u0932\u093e", "\ufb2a\u05dc\u05d5\u05dd", "Cre\u0300me"];
    const shop = await boostedShop("990309", [], ({ boosts: _boosts, ...listed }) =>
      listed.title.endsWith("Snowboard")
        ? { ...listed, tags: terms, ...(listed.product === "303" ? { boosts: terms } : {}) }
        : listed,
    );
    for (const q of terms) {
      expect([q, (await shop.suggested(q))[0], (await shop.listed(q))[0]]).toEqual([q, liquid, liquid]);
    }
  });

  it("boosts a term typed with its accents apart for the searches its composed form gets", async () => {
    const searches: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ["Cre\u0300me", ["cre\u0300me", "cr\u00e8me", "CR\u00c8ME", "creme", "Creme"]],
      ["I\u0307stanbul", ["I\u0307stanbul", "\u0130stanbul", "istanbul", "ISTANBUL", "\u0131stanbul"]],
    ];
    const shop = await boostedShop("990310", [], ({ boosts: _boosts, ...listed }) =>
      listed.title.endsWith("Snowboard")
        ? {
            ...listed,
            tags: searches.flatMap(([, qs]) => qs),
            ...(listed.product === "303" ? { boosts: searches.map(([term]) => term) } : {}),
          }
        : listed,
    );
    for (const [term, qs] of searches) {
      for (const q of qs) {
        expect([term, q, (await shop.suggested(q))[0], (await shop.listed(q))[0]]).toEqual([term, q, liquid, liquid]);
      }
    }
  });

  it("boosts every product boosted for one word, typed whole for one and apart for the other", async () => {
    const shop = await boostedShop("990311", [], ({ boosts: _boosts, ...listed }) =>
      listed.title.endsWith("Snowboard")
        ? {
            ...listed,
            tags: ["Se\u00f1orita"],
            ...(listed.product === "302" ? { boosts: ["Se\u00f1orita"] } : {}),
            ...(listed.product === "303" ? { boosts: ["Sen\u0303orita"] } : {}),
          }
        : listed,
    );
    for (const q of ["se\u00f1orita", "sen\u0303orita", "senorita"]) {
      expect([q, await shop.suggested(q)]).toEqual([q, [videographer, liquid, oxygen, spare]]);
      expect([q, await shop.listed(q)]).toEqual([q, [videographer, liquid, oxygen, spare]]);
    }
  });

  // a title typed with its accents apart and a search typed whole, and the reverse, from runs on typesense 30.2. ko
  // decomposes the title field
  const FORMS: ReadonlyArray<readonly [string, string, boolean]> = [
    ["en", "Ph\u1edf", false],
    ["en", "Se\u00f1orita", true],
    ["ko", "Ph\u1edf", true],
  ];

  it("finds a title typed in the other form depending on the letters and the store's language", async () => {
    let shopId = 990320;
    for (const [locale, word, found] of FORMS) {
      for (const [stored, sent] of [
        ["NFC", "NFD"],
        ["NFD", "NFC"],
      ] as const) {
        const title = `${word.normalize(stored)} Bowl`;
        const shop = await boostedShop(
          String(shopId++),
          [],
          ({ boosts: _boosts, ...listed }) => (listed.product === "303" ? { ...listed, title } : listed),
          locale,
        );
        const q = word.normalize(sent);
        const row = [locale, word, stored];
        expect([...row, (await shop.suggested(q)).includes(handleOf(title))]).toEqual([...row, found]);
        expect([...row, (await shop.listed(q)).includes(handleOf(title))]).toEqual([...row, found]);
      }
    }
  });

  it("boosts the products of one of two terms that stem alike but are written apart", async () => {
    const shop = await boostedShop("990305", [], (listed) =>
      listed.product === "303" ? { ...listed, boosts: ["snowboards"] } : listed,
    );
    for (const q of ["snowboard", "snowboards"]) {
      const [first, ...rest] = await shop.suggested(q);
      expect([q, rest]).toEqual([q, [oxygen, first === videographer ? liquid : videographer, spare]]);
    }
  });

  it("lists two products boosted for one term in relevance order, and a sold-out one with the others", async () => {
    const shop = await boostedShop("990302");
    await cluster.client
      .collections(shop.physical)
      .documents("3021")
      .update({ product_available: false, inventory_available: false });

    // under show in place the rule's sort still lists sold-out products last
    for (const soldOut of ["last", "show"] as const) {
      expect(await shop.suggested("snowboard", soldOut)).toEqual([liquid, oxygen, videographer, spare]);
      expect(await shop.listed("snowboard", soldOut)).toEqual([liquid, oxygen, videographer, spare]);
    }
    expect(await shop.suggested("snowboard", "hide")).toEqual([liquid, oxygen]);
    expect(await shop.listed("snowboard", "hide")).toEqual([liquid, oxygen]);
  });

  it("boosts nothing on the results page under another sort, where only the merchant's rules tagged for it apply", async () => {
    await cluster.client.curationSets("m990303").upsert({
      items: [
        { id: "tees-first", rule: { query: "snowboard", match: "exact" }, includes: [{ id: "3111", position: 1 }] },
        {
          id: "sorted-tee-first",
          rule: { query: "snowboard", match: "exact", tags: ["s990303_sorted"] },
          includes: [{ id: "3131", position: 1 }],
        },
      ],
    });
    const shop = await boostedShop("990303", ["m990303"]);

    // price sorts keep sold-out products in place
    expect(await shop.listed("snowboard", "last", "variants_min_price:asc")).toEqual([
      striped,
      spare,
      oxygen,
      liquid,
      videographer,
    ]);
    expect(await shop.listed("snowboard", "last", "variants_min_price:desc")).toEqual([
      striped,
      videographer,
      liquid,
      oxygen,
      spare,
    ]);
    expect(await shop.listed("snowboard")).toEqual([basic, oxygen, videographer, liquid, spare]);
  });

  it("applies the merchant's rules for the query before the boost, which a rule that stops processing turns off", async () => {
    await cluster.client.curationSets("m990304").upsert({
      items: [
        {
          id: "tee-first",
          rule: { query: "snowboard", match: "exact" },
          includes: [{ id: "3111", position: 1 }],
          stop_processing: false,
        },
      ],
    });
    const shop = await boostedShop("990304", ["m990304"]);
    expect(await shop.suggested("snowboard")).toEqual([basic, videographer, liquid, oxygen, spare]);
    expect(await shop.listed("snowboard")).toEqual([basic, videographer, liquid, oxygen, spare]);

    await cluster.client.curationSets("m990304").upsert({
      items: [
        { id: "tee-first", rule: { query: "snowboard", match: "exact" }, includes: [{ id: "3111", position: 1 }] },
      ],
    });
    expect(await shop.suggested("snowboard")).toEqual([basic, oxygen, videographer, liquid, spare]);
  });
});
