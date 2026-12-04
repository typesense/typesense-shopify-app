import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { createShopifyAdmin } from "@server/shopify/admin";
import { fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { createShopDetails } from "@server/shopify/shopDetails";
import { createShopNamespace } from "@server/typesense/namespace";

interface Calls {
  tokens: Array<string>;
  queries: Array<string | null>;
  storefront: Array<string | null>;
}

type Reply = (call: number, signal?: AbortSignal | null) => Response | Promise<Response>;

const ok = () => Response.json({ data: { shop: { name: "x" } } });

const harness = (graphql: Reply, token: Reply = () => Response.json({ access_token: "", expires_in: 86399 })) => {
  const calls: Calls = { tokens: [], queries: [], storefront: [] };
  let issued = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/admin/oauth/access_token") {
      calls.tokens.push(init?.body instanceof URLSearchParams ? init.body.toString() : "");
      issued += 1;
      const reply = await token(issued, init?.signal);
      // a 200 json reply stands for an issued token
      if (reply.status !== 200 || reply.headers.get("content-type") !== "application/json") {
        return reply;
      }
      return Response.json({ access_token: `token-${issued}`, scope: "read_products", expires_in: 86399 });
    }
    if (url.pathname === "/api/2026-07/graphql.json") {
      calls.storefront.push(new Headers(init?.headers).get("shopify-storefront-private-token"));
      return graphql(calls.queries.length + calls.storefront.length);
    }
    expect(url.pathname).toBe("/admin/api/2026-07/graphql.json");
    calls.queries.push(new Headers(init?.headers).get("x-shopify-access-token"));
    return graphql(calls.queries.length);
  };
  const admin = createShopifyAdmin({
    config: { shop: "test.myshopify.com", shopifyApiKey: "test-client-id", shopifyApiSecret: new Redacted("secret") },
    fetch,
    now: () => Date.now(),
    log: silentLogger,
  });
  return { calls, admin };
};

const Shop = z.object({ shop: z.object({ name: z.string() }) });

const internal = () =>
  Response.json({ errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] });

// a body that breaks after its headers
const cutOff = () =>
  new ReadableStream({
    start: (controller) => controller.error(new Error("socket hang up")),
  });

const query = (admin: ReturnType<typeof harness>["admin"]) =>
  admin.graphql("query { shop { name } }", { schema: Shop });

// runs a query to completion while the fake clock moves past every retry wait
const settle = async <T>(promise: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(60_000);
  return promise;
};

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shopify admin", () => {
  it("asks for a client credentials token once and reuses it", async () => {
    const { calls, admin } = harness(ok);
    const results = await Promise.all([query(admin), query(admin), query(admin)]);
    expect(results.every((r) => r.isOk() && r.value.shop.name === "x")).toBe(true);
    expect(calls.tokens).toHaveLength(1);
    expect(calls.tokens[0]).toContain("grant_type=client_credentials");
    expect(calls.tokens[0]).toContain("client_id=test-client-id");
    expect(calls.tokens[0]).toContain("client_secret=secret");
    expect(calls.queries).toEqual(["token-1", "token-1", "token-1"]);
  });

  it("sends storefront api queries with the same token as a private storefront token", async () => {
    const { calls, admin } = harness(ok);
    await query(admin);
    const result = await admin.storefront("query { shop { name } }", { schema: Shop });
    expect(result.isOk() && result.value.shop.name).toBe("x");
    expect(calls.tokens).toHaveLength(1);
    expect(calls.storefront).toEqual(["token-1"]);
  });

  it("drops a token the storefront api rejects and retries with a new one", async () => {
    const { calls, admin } = harness((call) => (call === 1 ? new Response("no", { status: 401 }) : ok()));
    const result = await settle(admin.storefront("query { shop { name } }", { schema: Shop }));
    expect(result.isOk()).toBe(true);
    expect(calls.storefront).toEqual(["token-1", "token-2"]);
  });

  it("refreshes the token five minutes before it expires", async () => {
    const { calls, admin } = harness(ok);
    await query(admin);
    vi.setSystemTime(23 * 60 * 60 * 1000);
    await query(admin);
    expect(calls.tokens).toHaveLength(1);
    vi.setSystemTime((23 * 60 + 56) * 60 * 1000);
    await query(admin);
    expect(calls.tokens).toHaveLength(2);
    expect(calls.queries.at(-1)).toBe("token-2");
  });

  it("drops a rejected token and retries with a new one", async () => {
    const { calls, admin } = harness((call) => (call === 1 ? new Response("no", { status: 401 }) : ok()));
    const result = await settle(query(admin));
    expect(result.isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(2);
    expect(calls.queries).toEqual(["token-1", "token-2"]);
  });

  it("does not retry rejected app credentials", async () => {
    const { calls, admin } = harness(ok, () => new Response("invalid client", { status: 400 }));
    const result = await settle(query(admin));
    expect(result.isErr() && result.error._tag).toBe("ShopifyAuthError");
    expect(result.isErr() && result.error.message).toBe("invalid client");
    expect(calls.tokens).toHaveLength(1);
    expect(calls.queries).toHaveLength(0);
  });

  it("asks for one fresh token per query when every token is rejected", async () => {
    const { calls, admin } = harness(() => new Response("no", { status: 401 }));
    const result = await settle(query(admin));
    expect(result.isErr() && result.error._tag).toBe("ShopifyAuthError");
    expect(calls.tokens).toHaveLength(2);
    expect(calls.queries).toHaveLength(2);
  });

  it("asks for nothing when the signal aborted before the query", async () => {
    const { calls, admin } = harness(ok);
    const result = await admin.graphql("query { shop { name } }", { schema: Shop, signal: AbortSignal.abort() });
    expect(result.isErr() && result.error.message).toBe("aborted");
    expect(calls.tokens).toHaveLength(0);
    expect(calls.queries).toHaveLength(0);
  });

  it("retries a token answer that is cut off", async () => {
    const { calls, admin } = harness(ok, (call) => (call === 1 ? new Response(cutOff()) : Response.json({})));
    expect((await settle(query(admin))).isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(2);
    expect(calls.queries).toEqual(["token-2"]);
  });

  it("does not retry a token answer that is a whole page but not json", async () => {
    const { calls, admin } = harness(
      ok,
      () => new Response("<html>log in</html>", { headers: { "content-type": "text/html" } }),
    );
    const result = await settle(query(admin));
    expect(result.isErr() && result.error).toMatchObject({ _tag: "ShopifyAuthError", status: 200 });
    expect(calls.tokens).toHaveLength(1);
  });

  it("does not retry a token request the shop answers with 401", async () => {
    const { calls, admin } = harness(ok, () => new Response("unauthorized", { status: 401 }));
    const result = await settle(query(admin));
    expect(result.isErr() && result.error._tag).toBe("ShopifyAuthError");
    expect(calls.tokens).toHaveLength(1);
  });

  it("keeps a fresh token when a request with the old one is rejected late", async () => {
    const box: { release?: () => void } = {};
    const late = new Promise<Response>((resolve) => {
      box.release = () => resolve(new Response("no", { status: 401 }));
    });
    // a holds token-1 and is answered late, b is rejected at once and refreshes to token-2
    const { calls, admin } = harness((call) =>
      call === 1 ? late : call === 2 ? new Response("no", { status: 401 }) : ok(),
    );
    const a = query(admin);
    await vi.advanceTimersByTimeAsync(0);
    const b = settle(query(admin));
    expect((await b).isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(2);
    box.release?.();
    expect((await settle(a)).isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(2);
    expect(calls.queries).toEqual(["token-1", "token-1", "token-2", "token-2"]);
  });

  it("retries 503 and 429 replies", async () => {
    const replies = [() => new Response("busy", { status: 503 }), () => new Response("slow down", { status: 429 }), ok];
    const { calls, admin } = harness((call) => replies[call - 1]?.() ?? ok());
    const result = await settle(query(admin));
    expect(result.isOk()).toBe(true);
    expect(calls.queries).toHaveLength(3);
  });

  it("retries THROTTLED and 429 responses", async () => {
    const replies = [
      () => Response.json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }),
      () => new Response("slow down", { status: 429 }),
      ok,
    ];
    const { calls, admin } = harness((call) => replies[call - 1]?.() ?? ok());
    const result = await settle(query(admin));
    expect(result.isOk()).toBe(true);
    expect(calls.queries).toHaveLength(3);
  });

  // shopify answers an internal error in a 200 in most cases, in place of a 500
  it("retries an INTERNAL_SERVER_ERROR answered with 200", async () => {
    const { calls, admin } = harness((call) => (call === 1 ? internal() : ok()));
    const result = await settle(admin.storefront("query { shop { name } }", { schema: Shop }));
    expect(result.isOk()).toBe(true);
    expect(calls.storefront).toHaveLength(2);
  });

  it("retries a 200 that is cut off or is not json, and gives it no status", async () => {
    const replies = [
      () => new Response(cutOff(), { headers: { "content-type": "application/json" } }),
      () => new Response("<html>maintenance</html>", { headers: { "content-type": "text/html" } }),
    ];
    const { calls, admin } = harness((call) => replies[call % 2]?.() ?? ok());
    const result = await settle(query(admin));
    expect(result.isErr() && result.error).toMatchObject({ _tag: "ShopifyGraphqlError", status: null });
    expect(calls.queries).toHaveLength(6);
  });

  it("gives up after five retries", async () => {
    const { calls, admin } = harness(() => new Response("down", { status: 502 }));
    const result = await settle(query(admin));
    expect(result.isErr() && result.error).toMatchObject({ _tag: "ShopifyGraphqlError", status: 502 });
    expect(calls.queries).toHaveLength(6);
  });

  it("does not retry graphql errors, client errors or data that does not decode", async () => {
    const graphqlError = harness(() => Response.json({ errors: [{ message: "Field 'nope' doesn't exist" }] }));
    const failed = await settle(query(graphqlError.admin));
    expect(failed.isErr() && failed.error.message).toBe("Field 'nope' doesn't exist");
    expect(graphqlError.calls.queries).toHaveLength(1);

    const notFound = harness(() => new Response("missing", { status: 404 }));
    expect((await settle(query(notFound.admin))).isErr()).toBe(true);
    expect(notFound.calls.queries).toHaveLength(1);

    const invalid = harness(() => Response.json({ data: { shop: { name: 1 } } }));
    const decoded = await settle(query(invalid.admin));
    expect(decoded.isErr() && decoded.error._tag).toBe("DecodeFailed");
    expect(decoded.isErr() && decoded.error.message).toContain("shop.name");
    expect(invalid.calls.queries).toHaveLength(1);
  });

  it("stops retrying once the signal aborts", async () => {
    const { calls, admin } = harness(() => new Response("down", { status: 502 }));
    const controller = new AbortController();
    const result = admin.graphql("query { shop { name } }", { schema: Shop, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await settle(result)).isErr()).toBe(true);
    expect(calls.queries).toHaveLength(1);
  });
});

describe("shopify admin token request", () => {
  it("lets an aborted caller stop waiting while others share the token request", async () => {
    let answer: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { calls, admin } = harness(ok, async () => {
      await pending;
      return Response.json({});
    });
    const controller = new AbortController();
    const aborting = admin.graphql("query { shop { name } }", { schema: Shop, signal: controller.signal });
    const waiting = query(admin);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await aborting).isErr()).toBe(true);
    // a caller after the abort joins the same request instead of starting another
    const later = query(admin);
    answer?.();
    expect((await waiting).isOk()).toBe(true);
    expect((await later).isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(1);
    expect(calls.queries).toEqual(["token-1", "token-1"]);
  });

  it("gives up on a token request with no answer after 2 min and asks again", async () => {
    // the fake clock does not drive AbortSignal.timeout
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const { calls, admin } = harness(ok, (call, signal) =>
      call === 1
        ? new Promise<Response>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          })
        : Response.json({}),
    );
    const result = query(admin);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(calls.tokens).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await result).isOk()).toBe(true);
    expect(calls.tokens).toHaveLength(2);
  });
});

describe("shop details", () => {
  it("shares the first read and keeps it until refreshed", async () => {
    const admin = fakeShopifyAdmin(shopDetailsResponse("123"));
    const details = createShopDetails({ admin });
    const [a, b] = await Promise.all([details.get(), details.get()]);
    expect(a.isOk() && a.value).toEqual({
      shopifyShopId: "123",
      name: "Test shop",
      currencyCode: "USD",
      primaryLocale: "en",
      appInstallationGid: "gid://shopify/AppInstallation/1",
    });
    expect(b.isOk() && b.value.shopifyShopId).toBe("123");
    expect(admin.calls).toHaveLength(1);
    await details.refresh();
    expect(admin.calls).toHaveLength(2);
  });

  it("gives each refresh its own request and lets reads wait for it", async () => {
    // each request answers with the currency the shop had when it was sent
    const currencies = ["USD", "GBP", "EUR"];
    const admin = fakeShopifyAdmin({
      typesenseShopDetails: () => {
        const response = shopDetailsResponse("1").typesenseShopDetails;
        return { ...response, shop: { ...response.shop, currencyCode: currencies[admin.calls.length - 1] } };
      },
    });
    const details = createShopDetails({ admin });
    await details.get();
    const first = details.refresh();
    const second = details.refresh();
    const read = details.get();
    expect((await first).unwrap().currencyCode).toBe("GBP");
    expect((await second).unwrap().currencyCode).toBe("EUR");
    expect((await read).unwrap().currencyCode).toBe("EUR");
    expect(admin.calls).toHaveLength(3);
  });

  it("reads again after a failed first read", async () => {
    let calls = 0;
    const admin = fakeShopifyAdmin({
      typesenseShopDetails: () => {
        calls += 1;
        return calls === 1 ? { shop: null } : shopDetailsResponse("9").typesenseShopDetails;
      },
    });
    const details = createShopDetails({ admin });
    expect((await details.get()).isErr()).toBe(true);
    expect((await details.get()).isOk()).toBe(true);
  });

  it("rejects a shop id that is not a gid", async () => {
    const response = shopDetailsResponse("1");
    const admin = fakeShopifyAdmin({
      typesenseShopDetails: { ...response.typesenseShopDetails, shop: { id: "1", name: "x", currencyCode: "USD" } },
    });
    const result = await createShopDetails({ admin }).get();
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
  });

  it("names the namespace after the shop unless the config sets one", async () => {
    const shopDetails = createShopDetails({ admin: fakeShopifyAdmin(shopDetailsResponse("42")) });
    const derived = await createShopNamespace({ configured: undefined, shopDetails }).get();
    expect(derived.isOk() && derived.value).toBe("s42");
    const configured = await createShopNamespace({ configured: "mystore", shopDetails }).get();
    expect(configured.isOk() && configured.value).toBe("mystore");
  });
});
