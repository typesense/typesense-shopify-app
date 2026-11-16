import type { StorefrontCollection, StorefrontProduct } from "@typesense-shopify/storefront-config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { search, searchesFor } from "../../packages/storefront/src/search";
import { testConfig } from "./support";

interface Call {
  readonly url: URL;
  readonly init: RequestInit | undefined;
}

const stubFetch = (respond: (url: URL, index: number) => Response | Promise<Response>): ReadonlyArray<Call> => {
  const calls: Array<Call> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    calls.push({ url, init });
    return respond(url, calls.length - 1);
  });
  return calls;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const product: StorefrontProduct = {
  id: "11",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  price: 120,
  variants_min_price: 120,
  variants_max_price: 135,
};

const collection: StorefrontCollection = { id: "7", handle: "jackets", title: "Jackets" };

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
  ],
};

const signal = () => new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storefront search", () => {
  it("asks for products grouped by product, sold-out ones last and those seo.hidden hides left out, and for collections in one multi_search", () => {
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
          sort_by: "product_available:desc,_text_match:desc,recently_ordered_count:desc",
          include_fields: "id,handle,title,vendor,price,variants_min_price,variants_max_price,image,product_image",
          highlight_fields: "title",
          highlight_full_fields: "title",
          group_by: "product_id",
          group_limit: 1,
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
      ],
    });
  });

  it("hides sold-out products, or leaves them in typesense's order, as the app embed says", () => {
    const [hidden] = searchesFor(testConfig(), "jack", "hide").searches;
    expect(hidden).toMatchObject({ filter_by: "seo_hidden:false && product_available:true" });
    expect(hidden).not.toHaveProperty("sort_by");
    const [mixed] = searchesFor(testConfig(), "jack", "show").searches;
    expect(mixed).toMatchObject({ filter_by: "seo_hidden:false" });
    expect(mixed).not.toHaveProperty("sort_by");
  });

  it("asks for variants and leaves collections out when the config says so", () => {
    const { searches } = searchesFor(
      testConfig({ show_products: false, index: { products: true, collections: false } }),
      "jack",
      "last",
    );
    expect(searches).toHaveLength(1);
    expect(searches[0]).not.toHaveProperty("group_by");
    expect(searches[0]).not.toHaveProperty("group_limit");
  });

  it("sends the key in the query string and the body as text", async () => {
    const calls = stubFetch(() => json(answered));
    await search(testConfig(), "jack", "last", signal());
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url.href).toBe("https://a.example.com/multi_search?x-typesense-api-key=scoped%2Bkey%2F%3D");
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
      },
    });
  });

  it("keeps the title of a hit that matched on another field", async () => {
    stubFetch(() =>
      json({
        results: [
          { found: 1, hits: [{ document: product, highlight: {} }] },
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

  it("fails when typesense refuses one of the searches", async () => {
    stubFetch(() => json({ results: [answered.results[0], { code: 404, error: "Not found." }] }));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(!outcome.ok && outcome.error.message).toBe("typesense answered 404 Not found.");
    stubFetch(() => json({ results: [{ code: 400, error: "Bad query." }, answered.results[1]] }));
    const refused = await search(testConfig(), "jack", "last", signal());
    expect(!refused.ok && refused.error.message).toBe("typesense answered 400 Bad query.");
  });

  it("fails when the body cannot be read", async () => {
    stubFetch(() => new Response("<html>", { status: 200 }));
    const outcome = await search(testConfig(), "jack", "last", signal());
    expect(!outcome.ok && outcome.error.message).toBe(
      "typesense at https://a.example.com:443/multi_search answered with an unreadable body",
    );
  });
});
