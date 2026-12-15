import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEBOUNCE_MS } from "../../packages/storefront/src/autocomplete";
import { PAGE_ELEMENT_ID } from "../../packages/storefront/src/page";
import { testPage } from "./support";

const product: StorefrontProduct = {
  id: "11",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  product_type: "Jackets",
  price: 120,
  variants_min_price: 120,
  variants_max_price: 120,
  product_available: true,
};

const THEME = `
  <form action="/search"><input type="search" name="q"></form>
  <form action="/contact"><input type="text" name="q"></form>`;

const inputs = () => {
  const [search, contact] = document.querySelectorAll("input");
  if (search === undefined || contact === undefined) {
    throw new Error("no inputs");
  }
  return { search, contact };
};

// the entry runs once per import
const runEntry = () => import("../../packages/storefront/src/index");

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("storefront entry", () => {
  it("attaches to the theme's search inputs with what the app embed wrote", async () => {
    document.body.innerHTML = THEME;
    const script = document.createElement("script");
    script.type = "application/json";
    script.id = PAGE_ELEMENT_ID;
    script.textContent = JSON.stringify(testPage({ money_format: '<span class="money">&euro;{{amount}}</span>' }));
    document.body.append(script);
    const requested: Array<string> = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      return new Response(
        JSON.stringify({
          results: [
            { found: 1, grouped_hits: [{ group_key: ["1"], hits: [{ document: product, highlight: {} }] }] },
            { found: 0, hits: [] },
            { found: 0, hits: [] },
            { found: 0, hits: [] },
          ],
        }),
      );
    });

    await runEntry();
    const { search, contact } = inputs();
    expect(search.getAttribute("role")).toBe("combobox");
    expect(contact.hasAttribute("role")).toBe(false);

    search.value = "jack";
    search.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(requested.map((url) => new URL(url).origin)).toEqual(["https://a.example.com"]);
    expect(document.querySelector(".ts-autocomplete__price")?.textContent).toBe("€120.00");
  });

  it("searches with the app embed's sold-out setting", async () => {
    document.body.innerHTML = THEME;
    const script = document.createElement("script");
    script.type = "application/json";
    script.id = PAGE_ELEMENT_ID;
    script.textContent = JSON.stringify(testPage({ sold_out: "hide" }));
    document.body.append(script);
    const bodies: Array<unknown> = [];
    vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => {
      bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : init?.body);
      return new Response(
        JSON.stringify({
          results: [
            { found: 0, hits: [] },
            { found: 0, hits: [] },
            { found: 0, hits: [] },
            { found: 0, hits: [] },
          ],
        }),
      );
    });

    await runEntry();
    const { search } = inputs();
    search.value = "jack";
    search.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(bodies).toMatchObject([
      {
        searches: [
          { filter_by: "seo_hidden:false && product_available:true" },
          { collection: "s1_collections" },
          { collection: "s1_pages" },
          { collection: "s1_articles" },
        ],
      },
    ]);
  });

  it("leaves the theme alone without the app embed's config", async () => {
    document.body.innerHTML = THEME;
    await runEntry();
    expect(inputs().search.hasAttribute("role")).toBe(false);
  });
});
