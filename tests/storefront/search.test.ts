import type {
  StorefrontArticle,
  StorefrontCollection,
  StorefrontPage,
  StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { search, searchesFor } from "../../packages/storefront/src/search";
import { testConfig } from "./support";

interface Call {
  readonly url: URL;
  readonly init: RequestInit | undefined;
}

const stubFetch = (
  respond: (url: URL, index: number, init: RequestInit | undefined) => Response | Promise<Response>,
): ReadonlyArray<Call> => {
  const calls: Array<Call> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    calls.push({ url, init });
    return respond(url, calls.length - 1, init);
  });
  return calls;
};

// a node that takes the connection and never answers, until the request is aborted
const hang = (init: RequestInit | undefined) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

// a body that never ends, until the request is aborted
const stalled = (init: RequestInit | undefined) =>
  new ReadableStream({
    start: (controller) => {
      init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
    },
  });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const product: StorefrontProduct = {
  id: "11",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  product_type: "Jackets",
  price: 120,
  variants_min_price: 120,
  variants_max_price: 135,
  product_available: true,
};

const collection: StorefrontCollection = { id: "7", handle: "jackets", title: "Jackets" };

const page: StorefrontPage = { id: "5", handle: "jacket-care", title: "Jacket care" };

const article: StorefrontArticle = {
  id: "3",
  handle: "how-we-test-our-jackets",
  title: "How we test our jackets",
  blog: { handle: "journal" },
};

const answered = {
  results: [
    {
      found: 1,
      grouped_hits: [
        {
          group_key: ["1"],
          hits: [{ document: product, highlight: { title: { value: "Alpine <mark>Jack</mark>et" } } }],
        },
      ],
    },
    { found: 1, hits: [{ document: collection, highlight: { title: { snippet: "<mark>Jack</mark>ets" } } }] },
    { found: 1, hits: [{ document: page, highlight: { title: { value: "<mark>Jack</mark>et care" } } }] },
    {
      found: 1,
      hits: [{ document: article, highlight: { title: { value: "How we test our <mark>jack</mark>ets" } } }],
    },
  ],
};

const signal = () => new AbortController().signal;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("storefront search", () => {
  it("asks for products grouped by product, sold-out ones last and those seo.hidden hides left out, for collections, and for pages and blog posts by their titles in one multi_search", () => {
    expect(searchesFor(testConfig(), "jack", "last")).toEqual({
      searches: [
        {
          collection: "s1_products",
          q: "jack",
          preset: "s1_autocomplete",
          query_by: "title,vendor",
          query_by_weights: "2,1",
          per_page: 6,
          filter_by: "seo_hidden:false",
          sort_by: "product_available:desc,_text_match:desc,best_selling_rank:asc",
          include_fields:
            "id,handle,title,vendor,product_type,price,compare_at_price,variants_min_price,variants_max_price," +
            "variants_compare_at_price_min,variants_compare_at_price_max,image,product_image,product_available",
          highlight_fields: "title",
          highlight_full_fields: "title",
          group_by: "product_id",
          group_limit: 1,
          enable_analytics: true,
        },
        {
          collection: "s1_collections",
          q: "jack",
          query_by: "title,handle,body_html_safe",
          per_page: 3,
          include_fields: "id,handle,title",
          highlight_fields: "title",
          highlight_full_fields: "title",
        },
        {
          collection: "s1_pages",
          q: "jack",
          query_by: "title",
          per_page: 2,
          include_fields: "id,handle,title",
          highlight_fields: "title",
          highlight_full_fields: "title",
        },
        {
          collection: "s1_articles",
          q: "jack",
          query_by: "title",
          per_page: 2,
          include_fields: "id,handle,title,blog.handle",
          highlight_fields: "title",
          highlight_full_fields: "title",
        },
      ],
    });
  });

  it("hides sold-out products, or keeps them in place, best sellers first among equal matches", () => {
    const [hidden] = searchesFor(testConfig(), "jack", "hide").searches;
    expect(hidden).toMatchObject({
      filter_by: "seo_hidden:false && product_available:true",
      sort_by: "_text_match:desc,best_selling_rank:asc",
    });
    const [mixed] = searchesFor(testConfig(), "jack", "show").searches;
    expect(mixed).toMatchObject({ filter_by: "seo_hidden:false", sort_by: "_text_match:desc,best_selling_rank:asc" });
  });

  it("asks for variants and leaves collections, pages and blog posts out when the config says so", () => {
    const { searches } = searchesFor(
      testConfig({
        show_products: false,
        index: { products: true, collections: false, pages: false, articles: false },
      }),
      "jack",
      "last",
    );
    expect(searches).toHaveLength(1);
    expect(searches[0]).not.toHaveProperty("group_by");
    expect(searches[0]).not.toHaveProperty("group_limit");
  });

  it("leaves pages and blog posts out of a config from a server that predates them", () => {
    const config = testConfig();
    const { pages: _pages, articles: _articles, ...aliases } = config.collections;
    const { pages: _pagesIndexed, articles: _articlesIndexed, ...indexed } = config.index;
    const { pages: _pageRows, articles: _articleRows, ...rows } = config.autocomplete.hits_per_page;
    const older = {
      ...config,
      collections: aliases,
      index: indexed,
      autocomplete: { ...config.autocomplete, hits_per_page: rows },
    };
    expect(searchesFor(older, "jack", "last").searches).toEqual([
      expect.objectContaining({ collection: "s1_products" }),
      expect.objectContaining({ collection: "s1_collections" }),
    ]);
  });

  it("sends the tab's id in the query string, and asks Typesense to count only the products search", async () => {
    const calls = stubFetch(() => json(answered));
    await search(testConfig(), "jack", "last", signal(), "tab-b");
    expect(calls[0]?.url.searchParams.get("x-typesense-user-id")).toBe("tab-b");
    const sent = calls[0]?.init?.body;
    assert(typeof sent === "string", "the body is text");
    const body = z.object({ searches: z.array(z.record(z.string(), z.unknown())) }).parse(JSON.parse(sent));
    expect(body.searches.map((params) => params["enable_analytics"])).toEqual([true, undefined, undefined, undefined]);
    expect(body.searches.map((params) => params["x-typesense-user-id"])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("sends the key in the query string and the body as text", async () => {
    const calls = stubFetch(() => json(answered));
    await search(testConfig(), "jack", "last", signal());
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(`${call?.url.origin}${call?.url.pathname}`).toBe("https://a.example.com/multi_search");
    expect(call?.url.searchParams.get("x-typesense-api-key")).toBe("scoped+key/=");
    expect(call?.url.searchParams.get("x-typesense-user-id")).toMatch(/^[0-9a-f]{24}$/);
    expect(call?.init?.method).toBe("POST");
    expect(call?.init?.headers).toBeUndefined();
    expect(call?.init?.body).toBe(JSON.stringify(searchesFor(testConfig(), "jack", "last")));
  });

  it("reads grouped and plain hits with their highlighted titles", async () => {
    stubFetch(() => json(answered));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(outcome).toEqual({
      ok: true,
      results: {
        products: [{ document: product, title: "Alpine <mark>Jack</mark>et" }],
        collections: [{ document: collection, title: "<mark>Jack</mark>ets" }],
        pages: [{ document: page, title: "<mark>Jack</mark>et care" }],
        articles: [{ document: article, title: "How we test our <mark>jack</mark>ets" }],
      },
    });
  });

  it("reads each answer as the section it was asked for when the config leaves sections out", async () => {
    const [products, , , articles] = answered.results;
    stubFetch(() => json({ results: [products, articles] }));
    const config = testConfig({ index: { products: true, collections: false, pages: false, articles: true } });
    const outcome = await search(config, "jack", "last", signal());
    expect(outcome.ok && outcome.results).toEqual({
      products: [{ document: product, title: "Alpine <mark>Jack</mark>et" }],
      collections: [],
      pages: [],
      articles: [{ document: article, title: "How we test our <mark>jack</mark>ets" }],
    });
  });

  it("keeps the title of a hit that matched on another field", async () => {
    stubFetch(() =>
      json({
        results: [
          { found: 1, hits: [{ document: product, highlight: {} }] },
          { found: 0, hits: [] },
          { found: 0, hits: [] },
          { found: 0, hits: [] },
        ],
      }),
    );
    const outcome = await search(testConfig(), "summit", "last", signal());
    expect(outcome.ok && outcome.results.products).toEqual([{ document: product, title: "Alpine Jacket" }]);
  });

  it("tries the nearest node first", async () => {
    const calls = stubFetch(() => json(answered));
    const nearest = { host: "near.example.com", port: 8108, protocol: "http" } as const;
    const config = testConfig();
    await search({ ...config, connection: { ...config.connection, nearest_node: nearest } }, "jack", "last", signal());
    expect(calls.map((call) => call.url.origin)).toEqual(["http://near.example.com:8108"]);
  });

  it("hands the request to the next node when one does not answer", async () => {
    const calls = stubFetch((_, index) => (index === 0 ? Promise.reject(new TypeError("failed")) : json(answered)));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(outcome.ok).toBe(true);
    expect(calls.map((call) => call.url.origin + call.url.pathname)).toEqual([
      "https://a.example.com/multi_search",
      "https://b.example.com/ts/multi_search",
    ]);
  });

  it("hands the request to the next node when one answers 5xx", async () => {
    const calls = stubFetch((_, index) => (index === 0 ? json({ message: "busy" }, 503) : json(answered)));
    expect((await search(testConfig(), "jack", "last", signal())).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("gives a node 5 seconds to answer, then hands the request to the next", async () => {
    vi.useFakeTimers();
    const calls = stubFetch((_, index, init) => (index === 0 ? hang(init) : json(answered)));
    const outcome = search(testConfig(), "jack", "last", signal());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect((await outcome).ok).toBe(true);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives a node 5 seconds to send its body, then hands the request to the next", async () => {
    vi.useFakeTimers();
    const calls = stubFetch((_, index, init) => (index === 0 ? new Response(stalled(init)) : json(answered)));
    const outcome = search(testConfig(), "jack", "last", signal());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(2);
    expect((await outcome).ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives every node its own 5 seconds", async () => {
    vi.useFakeTimers();
    const calls = stubFetch((_, _index, init) => hang(init));
    let settled = false;
    const outcome = search(testConfig(), "jack", "last", signal()).then((done) => {
      settled = true;
      return done;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.init?.signal?.aborted).toBe(false);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const failed = await outcome;
    expect(!failed.ok && failed.error.message).toBe(
      "typesense at https://b.example.com:443/ts/multi_search did not answer",
    );
  });

  it("aborts an error answer it does not read before it tries the next node", async () => {
    const calls = stubFetch((_, index, init) =>
      index === 0 ? new Response(stalled(init), { status: 503 }) : json(answered),
    );
    expect((await search(testConfig(), "jack", "last", signal())).ok).toBe(true);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("aborts the node it is waiting on when the search is aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const calls = stubFetch((_, _index, init) => hang(init));
    const outcome = search(testConfig(), "jack", "last", controller.signal);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(calls).toHaveLength(2);
    controller.abort();
    expect((await outcome).ok).toBe(false);
    expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops at a node that refuses the request", async () => {
    const calls = stubFetch(() => json({ message: "Forbidden" }, 401));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(!outcome.ok && outcome.error.message).toBe(
      "typesense at https://a.example.com:443/multi_search answered 401",
    );
    expect(calls).toHaveLength(1);
  });

  it("fails when no node answers", async () => {
    stubFetch(() => Promise.reject(new TypeError("failed")));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(!outcome.ok && outcome.error.message).toBe(
      "typesense at https://b.example.com:443/ts/multi_search did not answer",
    );
  });

  it("stops when the search is aborted", async () => {
    const controller = new AbortController();
    const calls = stubFetch(() => {
      controller.abort();
      return Promise.reject(new DOMException("aborted", "AbortError"));
    });
    const outcome = await search(testConfig(), "jack", "last", controller.signal);
    expect(outcome.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("stops when the search is aborted as a node answers 5xx", async () => {
    const controller = new AbortController();
    const calls = stubFetch(() => {
      controller.abort();
      return json({ message: "busy" }, 503);
    });
    expect((await search(testConfig(), "jack", "last", controller.signal)).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("fails when typesense refuses the products search", async () => {
    stubFetch(() => json({ results: [{ code: 400, error: "Bad query." }, ...answered.results.slice(1)] }));
    const refused = await search(testConfig(), "jack", "last", signal());
    expect(!refused.ok && refused.error.message).toBe("typesense answered 400 Bad query.");
  });

  // a section turned on in the config file has no collection until its first build
  it("leaves out a section whose search typesense refuses, keeps the rest and logs why", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubFetch(() =>
      json({ results: [answered.results[0], { code: 404, error: "Not found." }, ...answered.results.slice(2)] }),
    );
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(outcome.ok && outcome.results).toEqual({
      products: [{ document: product, title: "Alpine <mark>Jack</mark>et" }],
      collections: [],
      pages: [{ document: page, title: "<mark>Jack</mark>et care" }],
      articles: [{ document: article, title: "How we test our <mark>jack</mark>ets" }],
    });
    expect(logged.mock.calls.map(([error]) => (error instanceof Error ? error.message : error))).toEqual([
      "typesense answered 404 Not found. for collections",
    ]);
  });

  it("fails when the body cannot be read", async () => {
    stubFetch(() => new Response("<html>", { status: 200 }));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(!outcome.ok && outcome.error.message).toBe(
      "typesense at https://a.example.com:443/multi_search answered with an unreadable body",
    );
  });

  it("fails when the body does not answer every search", async () => {
    for (const results of [[], {}, answered.results.slice(0, 3)]) {
      stubFetch(() => json({ results }));
      const outcome = await search(testConfig(), "jack", "last", signal());
      expect(!outcome.ok && outcome.error.message).toBe(
        "typesense at https://a.example.com:443/multi_search answered with an unreadable body",
      );
    }
  });
});
