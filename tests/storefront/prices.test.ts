import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { priceSource } from "../../packages/storefront/src/prices";
import { germany, heldPrices, priceNode as node, testPage } from "./support";

// the price requests send their query as json text
type PriceRequest = RequestInit & { readonly body: string };

interface Call {
  readonly url: URL;
  readonly init: PriceRequest;
}

const stubFetch = (respond: (index: number) => Response | Promise<Response>): ReadonlyArray<Call> => {
  const calls: Array<Call> = [];
  vi.stubGlobal("fetch", async (input: string, init: PriceRequest): Promise<Response> => {
    calls.push({ url: new URL(input, window.location.href), init });
    return respond(calls.length - 1);
  });
  return calls;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const variablesOf = (call: Call | undefined) => JSON.parse(call?.init.body ?? "{}").variables;

const product = (id: string, price: number, min = price, max = price): StorefrontProduct => ({
  id,
  handle: `product-${id}`,
  title: `Product ${id}`,
  vendor: "Summit",
  product_type: "Jackets",
  price,
  variants_min_price: min,
  variants_max_price: max,
  product_available: true,
});

const signal = () => new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("prices", () => {
  it("asks the storefront api on the store's own domain for the prices in the shopper's country, in another currency", async () => {
    const calls = stubFetch(() => json({ data: { nodes: [node("19.5", "19.5", "162.95"), node("101.95")] } }));
    const prices = priceSource(germany());
    const fixed = product("11", 66, 66, 176);
    const converted = product("12", 110);
    expect(prices.local).toBe(true);
    expect(prices.of(fixed)).toBeUndefined();

    expect(await prices.load([fixed, converted], signal())).toEqual({ ok: true, learnt: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.href).toBe(new URL("/api/2026-07/graphql.json", window.location.href).href);
    expect(calls[0]?.init.method).toBe("POST");
    expect(variablesOf(calls[0])).toEqual({
      ids: ["gid://shopify/ProductVariant/11", "gid://shopify/ProductVariant/12"],
      country: "DE",
    });
    expect(prices.of(fixed)).toEqual({ price: 19.5, min: 19.5, max: 162.95 });
    expect(prices.of(converted)).toEqual({ price: 101.95, min: 101.95, max: 101.95 });
  });

  it("asks the storefront api for the variant's compare-at price and its product's, in another currency", async () => {
    const calls = stubFetch(() =>
      json({
        data: {
          nodes: [
            node("89.5", "89.5", "107.95", { compareAt: "120.0", compareAtMin: "119.9", compareAtMax: "130.0" }),
            node("19.5", "19.5", "19.5", { compareAt: null, compareAtMin: "0.0", compareAtMax: "0.0" }),
          ],
        },
      }),
    );
    const prices = priceSource(germany());
    const sale = product("11", 99.5, 99.5, 120);
    const full = product("12", 22);
    await prices.load([sale, full], signal());
    const { query } = JSON.parse(calls[0]?.init.body ?? "{}");
    expect(query).toContain("compareAtPrice { amount }");
    expect(query).toContain("compareAtPriceRange { minVariantPrice { amount } maxVariantPrice { amount } }");
    expect(prices.of(sale)).toEqual({
      price: 89.5,
      min: 89.5,
      max: 107.95,
      compareAt: 120,
      compareAtMin: 119.9,
      compareAtMax: 130,
    });
    expect(prices.of(full)).toEqual({ price: 19.5, min: 19.5, max: 19.5 });
  });

  it("gives the index's compare-at prices in the store's own currency", () => {
    const prices = priceSource(testPage());
    const sale = {
      ...product("11", 99.5, 99.5, 120),
      compare_at_price: 150,
      variants_compare_at_price_min: 140,
      variants_compare_at_price_max: 160,
    };
    expect(prices.of(sale)).toEqual({
      price: 99.5,
      min: 99.5,
      max: 120,
      compareAt: 150,
      compareAtMin: 140,
      compareAtMax: 160,
    });
    expect(prices.of(product("12", 22))).toEqual({ price: 22, min: 22, max: 22 });
  });

  // the online store does not sell every product the index holds
  it("asks only for the prices it does not know, and knows a variant the storefront api has none for as having none", async () => {
    const calls = stubFetch((index) => json({ data: { nodes: index === 0 ? [node("19.5")] : [null] } }));
    const prices = priceSource(germany());
    const first = product("11", 66);
    const unlisted = product("13", 198);
    await prices.load([first], signal());

    expect(await prices.load([first, unlisted, first], signal())).toEqual({ ok: true, learnt: true });
    expect(variablesOf(calls[1]).ids).toEqual(["gid://shopify/ProductVariant/13"]);
    expect(prices.of(unlisted)).toBeNull();

    expect(await prices.load([first, unlisted], signal())).toEqual({ ok: true, learnt: false });
    expect(calls).toHaveLength(2);
  });

  // the results page renders the last results again while the next search runs
  it("asks once for a variant already asked for, and answers each caller once its prices are known", async () => {
    const held = heldPrices();
    const prices = priceSource(germany());
    const first = product("11", 66);
    const second = product("12", 110);
    const earlier = prices.load([first]);
    let laterDone = false;
    const later = prices.load([first, second]).then((outcome) => {
      laterDone = true;
      return outcome;
    });
    expect(held.map((request) => request.variables)).toEqual([
      { ids: ["gid://shopify/ProductVariant/11"], country: "DE" },
      { ids: ["gid://shopify/ProductVariant/12"], country: "DE" },
    ]);

    held[1]?.answer({ data: { nodes: [node("101.95")] } });
    await vi.waitFor(() => expect(prices.of(second)).toBeDefined());
    expect(laterDone).toBe(false);

    held[0]?.answer({ data: { nodes: [node("19.5")] } });
    expect(await later).toEqual({ ok: true, learnt: true });
    expect(await earlier).toEqual({ ok: true, learnt: true });
    expect(prices.of(first)).toEqual({ price: 19.5, min: 19.5, max: 19.5 });
  });

  // a market in the store's currency can set prices of its own, which the README lists
  it("gives the index's prices at once and asks for none in the store's own currency, in any country", async () => {
    const calls = stubFetch(() => json({ data: { nodes: [] } }));
    const prices = priceSource(testPage({ country: "CA", currency: "USD", base_currency: "USD" }));
    const ranged = product("11", 66, 66, 176);
    expect(prices.local).toBe(false);
    expect(prices.of(ranged)).toEqual({ price: 66, min: 66, max: 176 });
    expect(await prices.load([ranged], signal())).toEqual({ ok: true, learnt: false });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["does not answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    // as shopify answers a visitor who has not given a password store's password, checked on 2026-11-17
    [
      "is locked",
      () =>
        json({ errors: [{ message: "Online Store channel is locked.", extensions: { code: "BAD_REQUEST" } }] }, 400),
    ],
    ["answers errors alone", () => json({ errors: [{ message: "Throttled" }] })],
    ["answers what is not json", () => new Response("<html>", { status: 502 })],
    ["answers null", () => json(null, 502)],
    ["answers a variant without its price", () => json({ data: { nodes: [{ product: {} }] } })],
    [
      "answers a variant without its product's compare-at prices",
      () => json({ data: { nodes: [{ ...node("19.5"), product: { priceRange: node("19.5").product.priceRange } }] } }),
    ],
    ["answers fewer variants than asked", () => json({ data: { nodes: [] } })],
  ])("fails and learns nothing when the storefront api %s", async (_, respond) => {
    stubFetch(respond);
    const prices = priceSource(germany());
    const fixed = product("11", 66);
    const outcome = await prices.load([fixed], signal());
    expect(outcome.ok).toBe(false);
    expect(prices.of(fixed)).toBeUndefined();
  });
});
