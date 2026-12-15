import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAdapter, heldValues, optionNames } from "../../packages/storefront/src/instantsearch/adapter";
import { resultsKind, type SearchKind } from "../../packages/storefront/src/analytics";
import { search } from "../../packages/storefront/src/search";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { Redacted } from "@server/lib/redacted";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { testConfig } from "../storefront/support";

// the storefront's request builders against a real typesense with search analytics on. the rule and its destination
// use the names the app's layout gives them, on the products alias the storefront searches
const NS = "shop";
const ALIAS = `${NS}_products`;
const QUERIES = `${NS}_queries`;

let ts: TypesenseHandle;
let cluster: TypesenseCluster;
let base: string;

const Row = z.object({ q: z.string(), count: z.number() });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const signal = () => new AbortController().signal;

// the destination's counts, read after the analytics flush
const counts = async (): Promise<Record<string, number>> => {
  const answered = await cluster.client
    .collections(QUERIES)
    .documents()
    .search({ q: "*", query_by: "q", per_page: 250 });
  return Object.fromEntries(
    answered.hits?.map((hit) => {
      const { q, count } = Row.parse(hit.document);
      return [q, count];
    }) ?? [],
  );
};

// typesense writes the rule's counts on a flush, and the test flushes after each step it counts
const flushed = async (): Promise<Record<string, number>> => {
  const response = await fetch(`${base}/analytics/flush`, {
    method: "POST",
    headers: { "X-TYPESENSE-API-KEY": ts.apiKey },
  });
  expect(response.status).toBe(200);
  await sleep(2500);
  return counts();
};

// the storefront's config, pointed at the container and at its products alias
let config: StorefrontConfig;
const configFor = (): StorefrontConfig =>
  testConfig({
    connection: { nodes: ts.nodes, nearest_node: undefined, search_api_key: ts.apiKey },
    collections: {
      products: ALIAS,
      collections: `${NS}_collections`,
      pages: `${NS}_pages`,
      articles: `${NS}_articles`,
    },
    index: { products: true, collections: false, pages: false, articles: false },
    presets: { search: `${NS}_search`, autocomplete: `${NS}_autocomplete`, collection_page: `${NS}_collection_page` },
    show_products: true,
  });

const products = [
  { id: "1", product_id: "1", title: "Classic Jacket", vendor: "Summit", product_type: "Jackets" },
  { id: "2", product_id: "2", title: "Leather Boots", vendor: "Stomp", product_type: "Footwear" },
  { id: "3", product_id: "3", title: "Wool Hat", vendor: "Knit Co", product_type: "Accessories" },
  { id: "4", product_id: "4", title: "Paper Lantern", vendor: "Glow", product_type: "Home" },
].map((product) => ({
  ...product,
  handle: product.title.toLowerCase().replaceAll(" ", "-"),
  seo_hidden: false,
  product_available: true,
  best_selling_rank: 1,
}));

beforeAll(async () => {
  ts = await startTypesense({ analytics: true });
  config = configFor();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
  const { host, port, protocol } = ts.nodes[0] ?? { host: "localhost", port: 8108, protocol: "http" };
  base = `${protocol}://${host}:${port}`;
  const admin = { "X-TYPESENSE-API-KEY": ts.apiKey, "content-type": "application/json" };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: admin, body: JSON.stringify(body) });
  const put = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "PUT", headers: admin, body: JSON.stringify(body) });

  await cluster.client.collections().create({
    name: `${ALIAS}__1`,
    fields: [
      { name: "title", type: "string" },
      { name: "vendor", type: "string", facet: true },
      { name: "product_type", type: "string", facet: true },
      { name: "product_id", type: "string", facet: true },
      { name: "handle", type: "string", optional: true },
      { name: "seo_hidden", type: "bool" },
      { name: "product_available", type: "bool" },
      { name: "best_selling_rank", type: "int32", optional: true },
      { name: "option_names", type: "string[]", facet: true, optional: true },
    ],
  });
  await cluster.client.aliases().upsert(ALIAS, { collection_name: `${ALIAS}__1` });
  await cluster.client.collections(`${ALIAS}__1`).documents().import(products, { action: "create" });
  await cluster.client.collections().create({
    name: QUERIES,
    fields: [
      { name: "q", type: "string" },
      { name: "count", type: "int32" },
    ],
  });
  for (const preset of [config.presets.search, config.presets.autocomplete]) {
    await put(`/presets/${preset}`, { value: { prioritize_exact_match: true } });
  }
  const rule = await post("/analytics/rules", [
    {
      name: `${NS}_popular_queries`,
      type: "popular_queries",
      collection: ALIAS,
      event_type: "search",
      params: { destination_collection: QUERIES, limit: 1000 },
    },
  ]);
  if (rule.status !== 200) {
    throw new Error(`typesense refused the analytics rule with ${rule.status}`);
  }
});

afterAll(async () => {
  await ts?.stop();
});

// the results page's searches, through the adapter the page builds
const resultsPage = (user: string) => {
  const adapter = createAdapter(config, [], config.presets.search, { user, kind: resultsKind(user) });
  const run = (query: string, params: Record<string, unknown> = {}) =>
    Reflect.apply(adapter.searchClient.search, adapter.searchClient, [
      [{ indexName: ALIAS, params: { query, hitsPerPage: 24, ...params } }],
    ]);
  return { run };
};

// a collection page's searches: the adapter counts none of them
const collectionKind = (): SearchKind => "collection";

const collectionPage = (user: string) => {
  const adapter = createAdapter(config, [], config.presets.search, { user, kind: collectionKind });
  return (query: string) =>
    Reflect.apply(adapter.searchClient.search, adapter.searchClient, [
      [{ indexName: ALIAS, params: { query, hitsPerPage: 24 } }],
    ]);
};

describe("search analytics", () => {
  it("counts a keystroke burst to jacket once", async () => {
    for (const q of ["j", "ja", "jac", "jack", "jacke", "jacket"]) {
      expect((await search(config, q, "last", signal(), "burst-user")).ok).toBe(true);
      await sleep(250);
    }
    const counted = await flushed();
    expect(counted["jacket"]).toBe(1);
    expect(counted["jack"]).toBeUndefined();
  });

  it("adds nothing for a results page's refinement or page change, and counts the first search", async () => {
    const page = resultsPage("results-user");
    await page.run("boots");
    const first = (await flushed())["boots"];
    await page.run("boots", { facetFilters: [["vendor:Stomp"]] });
    await page.run("boots", { page: 1 });
    expect((await flushed())["boots"]).toBe(first);
    expect(first).toBe(1);
  });

  it("adds nothing for a collection page's searches", async () => {
    const run = collectionPage("collection-user");
    await run("lantern");
    expect((await flushed())["lantern"]).toBeUndefined();
  });

  it("adds nothing for the option and held-value probes or the results page with no query", async () => {
    const adapter = createAdapter(config, [], config.presets.search, {
      user: "probe-user",
      kind: resultsKind("probe-user"),
    });
    await optionNames(adapter.typesenseClient, config, 5, null, "probe-user");
    await heldValues(adapter.typesenseClient, config, new Map([["vendor", ["Summit"]]]), null, "probe-user");
    await resultsPage("probe-user").run("");
    expect((await flushed())["*"]).toBeUndefined();
  });

  it("counts two shoppers behind one ip as two queries", async () => {
    const answers = await Promise.all([
      search(config, "hat", "last", signal(), "ip-user-a"),
      search(config, "hat", "last", signal(), "ip-user-b"),
    ]);
    expect(answers.every((answer) => answer.ok)).toBe(true);
    expect((await flushed())["hat"]).toBe(2);
  });
});
