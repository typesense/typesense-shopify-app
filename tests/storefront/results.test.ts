import MultiSearch from "typesense/lib/Typesense/MultiSearch";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdapter, heldValues, resultsPreset } from "../../packages/storefront/src/instantsearch/adapter";
import { parentFields } from "../../packages/storefront/src/instantsearch/filters";
import { HIDE_ELEMENT_ID } from "../../packages/storefront/src/instantsearch/page";
import type { LiquidFilter, LiquidFilterValue, PluralForms } from "../../packages/storefront/src/instantsearch/page";
import { OPTION_LISTS, startResults, type ResultsContext } from "../../packages/storefront/src/instantsearch/results";
import type { ProductTemplate } from "../../packages/storefront/src/hooks";
import { priceSource } from "../../packages/storefront/src/prices";
import { germany, heldPrices, priceNode, testCollection, testConfig, testPage, testResultsPage } from "./support";

interface Request {
  readonly indexName: string;
  readonly params?: {
    readonly query?: string;
    readonly facetFilters?: unknown;
    readonly filters?: string;
    readonly facets?: string | ReadonlyArray<string>;
  };
}

const jacket = {
  objectID: "21",
  id: "21",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  product_type: "Jackets",
  price: 99.5,
  variants_min_price: 99.5,
  variants_max_price: 120,
  product_available: true,
  image: "https://cdn.shopify.com/s/files/1/blue.jpg?v=1",
  product_image: "https://cdn.shopify.com/s/files/1/jacket.jpg?v=1",
  _highlightResult: {
    title: { value: "Alpine __ais-highlight__Jack__/ais-highlight__et", matchLevel: "full", matchedWords: ["jack"] },
  },
};

// what the adapter answers, in algolia's shape
const answer = ({ indexName, params }: Request) => ({
  index: indexName,
  hits: [jacket],
  nbHits: 1,
  page: 0,
  nbPages: 1,
  hitsPerPage: 24,
  processingTimeMS: 1,
  exhaustiveNbHits: true,
  query: params?.query ?? "",
  params: "",
  facets: {
    vendor: { Summit: 1 },
    price: { "99.5": 1, "120": 1 },
    "options.color": { Black: 1, Blue: 1 },
    "options.size": { S: 1 },
    "p.m.ts_populate.care": { "Wool, wash cold": 1, "Cotton, wash cold": 1 },
    inventory_available: { true: 1 },
    "category.id": { "aa-1-13-8": 1 },
  },
  facets_stats: { price: { min: 99.5, max: 120, avg: 110, sum: 219.5 } },
});

type Reply = (requests: ReadonlyArray<Request>) => Promise<string>;

const ok: Reply = (requests) => Promise.resolve(JSON.stringify({ results: requests.map(answer) }));
const paged: Reply = (requests) =>
  Promise.resolve(JSON.stringify({ results: requests.map((request) => ({ ...answer(request), nbPages: 3 })) }));
const down: Reply = () => Promise.reject(new Error("Network Error"));
const none: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({ results: requests.map((request) => ({ ...answer(request), hits: [], nbHits: 0 })) }),
  );

// products in stock and sold out alike
const soldOutToo: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { ...answer(request).facets, inventory_available: { true: 1, false: 1 } },
      })),
    }),
  );

// a vendor with more products than a thousand
const crowded: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { ...answer(request).facets, vendor: { Summit: 1234567 } },
      })),
    }),
  );

// featured products among the others, a true or false metafield
const featuredToo: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { ...answer(request).facets, "p.m.ts_populate.featured": { true: 1, false: 1 } },
      })),
    }),
  );

// answers each search with the next reply as json, the way it arrives from the network
const scriptedClient = (replies: ReadonlyArray<Reply>) => {
  const seen: Array<ReadonlyArray<Request>> = [];
  const client = {
    search: async (requests: ReadonlyArray<Request>) => {
      const reply = replies[Math.min(seen.length, replies.length - 1)] ?? ok;
      seen.push(requests);
      return JSON.parse(await reply(requests));
    },
  };
  return { client, seen };
};

// instantsearch's history router writes the url after 400 ms
const WRITE_DELAY_MS = 400;

let started: { readonly dispose: () => void } | null = null;

const start = async (
  context: Partial<ResultsContext> = {},
  colors: Readonly<Record<string, string>> = {
    "background-color": "rgb(250, 245, 240)",
    color: "rgba(18, 18, 18, 0.75)",
  },
) => {
  const root = document.createElement("div");
  const section = document.createElement("div");
  for (const [property, value] of Object.entries(colors)) {
    section.style.setProperty(property, value);
  }
  section.append(root);
  document.body.append(section);
  const fail = vi.fn<() => void>();
  const replaced = vi.fn<() => void>();
  const page = context.page ?? testPage();
  started = await startResults({
    root,
    page,
    prices: priceSource(page),
    results: testResultsPage({ filter_source: "app" }),
    searchClient: scriptedClient([ok]).client,
    optionNames: () => Promise.resolve(["Color", "Size"]),
    heldValues: () => Promise.resolve({ ok: true, held: new Map() }),
    facetParent: () => undefined,
    keepColons: () => undefined,
    fail,
    replaced,
    ...context,
  });
  return { root, fail, replaced };
};

const shown = async (selector: string) => {
  await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
  return [...document.querySelectorAll(selector)].map((node) => node.textContent?.trim());
};

const type = (q: string) => {
  const input = document.querySelector<HTMLInputElement>(".ais-SearchBox-input");
  if (input !== null) {
    input.value = q;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
};

const notice = () => document.querySelector('.ts-results__error[role="alert"]')?.textContent;

// each element's text and the language it is marked with, its own or the nearest around it
const langsOf = (selector: string) =>
  [...document.querySelectorAll(selector)].map((node) => [
    node.textContent?.trim().replace(/\s+/g, " "),
    node.closest("[lang]")?.getAttribute("lang") ?? null,
  ]);

// the screen width, and a call that changes it
const screen = (matches: boolean) => {
  const listeners: Array<() => void> = [];
  const query = {
    matches,
    addEventListener: (_: string, listener: () => void) => listeners.push(listener),
    removeEventListener: () => undefined,
  };
  vi.stubGlobal("matchMedia", () => query);
  return (wide: boolean) => {
    query.matches = wide;
    for (const listener of listeners) {
      listener();
    }
  };
};

const drawer = () => document.querySelector<HTMLDialogElement>(".ts-results__drawer");

const click = (selector: string) => document.querySelector<HTMLElement>(selector)?.click();

beforeEach(() => {
  window.history.replaceState({}, "", "/search?q=jack&options%5Bprefix%5D=last");
  screen(true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // jsdom has no dialogs, layout or hit testing
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    if (this.open) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    }
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = () => undefined;
      disconnect = () => undefined;
    },
  );
  document.elementsFromPoint = () => [];
});

afterEach(() => {
  started?.dispose();
  started = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

// a product that cannot be sold: the hit carries product_available false
const soldOut: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({ ...answer(request), hits: [{ ...jacket, product_available: false }] })),
    }),
  );

const withHits =
  (nbHits: number): Reply =>
  (requests) =>
    Promise.resolve(JSON.stringify({ results: requests.map((request) => ({ ...answer(request), nbHits })) }));

const stats = () => document.querySelector(".ts-results__stats")?.textContent?.trim();

describe("result counts", () => {
  const polish: PluralForms = {
    zero: "",
    one: "[count] wynik",
    two: "",
    few: "[count] wyniki",
    many: "[count] wyników",
    other: "[count] wyniku",
  };

  it.each([
    [1, "1 wynik"],
    [3, "3 wyniki"],
    [22, "22 wyniki"],
    [5, "5 wyników"],
    [12, "12 wyników"],
  ])("counts %i results in polish as %s", async (nbHits, text) => {
    const english = testResultsPage().strings;
    await start({
      results: testResultsPage({ strings: { ...english, language: "pl", count: polish } }),
      searchClient: scriptedClient([withHits(nbHits)]).client,
    });
    await vi.waitFor(() => expect(stats()).toBe(text));
  });

  it.each([
    [0, "zero 0"],
    [1, "one 1"],
    [2, "two 2"],
    [7, "few 7"],
    [11, "many 11"],
    [100, "other 100"],
  ])("counts %i results with arabic's six forms as %s", async (nbHits, text) => {
    const english = testResultsPage().strings;
    const arabic: PluralForms = {
      zero: "zero [count]",
      one: "one [count]",
      two: "two [count]",
      few: "few [count]",
      many: "many [count]",
      other: "other [count]",
    };
    await start({
      results: testResultsPage({ strings: { ...english, language: "ar", count: arabic } }),
      searchClient: scriptedClient([withHits(nbHits)]).client,
    });
    await vi.waitFor(() => expect(stats()).toBe(text));
  });

  it("fills in every [count] a form holds", async () => {
    const english = testResultsPage().strings;
    const count: PluralForms = { ...english.count, other: "[count] results ([count] found)" };
    await start({
      results: testResultsPage({ strings: { ...english, count } }),
      searchClient: scriptedClient([withHits(3)]).client,
    });
    await vi.waitFor(() => expect(stats()).toBe("3 results (3 found)"));
  });

  // the filters' counts are the app's numbers too, written in the text's language
  it("writes a filter value's count and the filters button's count as the text's language does", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&filter.v.price.lte=110");
    const english = testResultsPage().strings;
    await start({
      searchClient: scriptedClient([crowded]).client,
      results: testResultsPage({
        filter_source: "app",
        strings: { ...english, language: "bn", filters: "ফিল্টার", filters_count: "ফিল্টার ([count])" },
      }),
    });
    await vi.waitFor(() => expect(document.querySelector(".ts-results__toggle")?.textContent).toBe("ফিল্টার (2)"));
    expect(await shown(".ais-RefinementList-count")).toContain("12,34,567");
  });

  // a store language with no locale file gets the english text, which russian rules would count as "21 result" and
  // french rules as "0 result"
  it.each([
    ["ru", 21, "21 results"],
    ["fr", 0, "0 results"],
  ])("counts english text by english rules on a page in %s", async (lang, nbHits, text) => {
    document.documentElement.lang = lang;
    try {
      await start({ searchClient: scriptedClient([withHits(nbHits)]).client });
      await vi.waitFor(() => expect(stats()).toBe(text));
    } finally {
      document.documentElement.removeAttribute("lang");
    }
  });

  // shopify's own storefront prints its numbers with these digits, prices included
  it("writes a count with the digits 0 to 9 in the grouping of the text's language", async () => {
    const english = testResultsPage().strings;
    const bengali: PluralForms = {
      zero: "",
      one: "[count]টি ফলাফল",
      two: "",
      few: "",
      many: "",
      other: "[count]টি ফলাফল",
    };
    await start({
      results: testResultsPage({ strings: { ...english, language: "bn", count: bengali } }),
      searchClient: scriptedClient([withHits(1234567)]).client,
    });
    await vi.waitFor(() => expect(stats()).toBe("12,34,567টি ফলাফল"));
  });

  // on a right to left page an english count would read "results 12", and a closing quote or full stop would move to
  // the sentence's other end
  it("runs each sentence with a number, the shopper's terms or closing punctuation in its own words' direction", async () => {
    const { client } = scriptedClient([ok, none, down]);
    await start({ searchClient: client });
    await vi.waitFor(() =>
      expect(document.querySelector('.ts-results__stats [dir="auto"]')?.textContent).toBe("1 result"),
    );
    type("zzz");
    await vi.waitFor(() =>
      expect(document.querySelector('.ts-results__empty[dir="auto"]')?.textContent).toBe("No results for “zzz”"),
    );
    expect(document.querySelector(".ts-results__empty > bdi")?.textContent).toBe("zzz");
    type("zz");
    await vi.waitFor(() =>
      expect(document.querySelector('.ts-results__error[dir="auto"]')?.textContent).toBe(
        "Search is not available right now.",
      ),
    );
  });

  it("names the results the filter drawer's button shows in the text's plural form and its own direction", async () => {
    screen(false);
    const english = testResultsPage().strings;
    const czech: PluralForms = {
      zero: "",
      one: "Zobrazit [count] výsledek",
      two: "",
      few: "Zobrazit [count] výsledky",
      many: "Zobrazit [count] výsledku",
      other: "Zobrazit [count] výsledků",
    };
    await start({
      results: testResultsPage({ strings: { ...english, language: "cs", show_results: czech } }),
      searchClient: scriptedClient([withHits(3)]).client,
    });
    await vi.waitFor(() =>
      expect(document.querySelector('.ts-results__show[dir="auto"]')?.textContent).toBe("Zobrazit 3 výsledky"),
    );
  });
});

describe("results page", () => {
  it("shows the products as cards with their links, highlighted titles and prices", async () => {
    await start();
    expect(await shown(".ts-results__price")).toEqual(["$99.50 – $120.00"]);
    const card = document.querySelector<HTMLAnchorElement>(".ts-results__card");
    expect(card?.getAttribute("href")).toBe("/products/alpine-jacket");
    expect(card?.querySelector("mark")?.textContent).toBe("Jack");
    // as horizon writes its prices, which keeps a range's low end first on a right to left page
    expect(card?.querySelector(".ts-results__price > bdi")?.textContent).toBe("$99.50 – $120.00");
    // the index holds the store's default language, often english on a right to left storefront
    expect(card?.querySelector('.ts-results__title[dir="auto"]')?.textContent).toBe("Alpine Jacket");
    expect(card?.querySelector('.ts-results__vendor[dir="auto"]')?.textContent).toBe("Summit");
    expect(await shown('.ais-RefinementList-labelText[dir="auto"]')).toContain("Summit");
    expect(card?.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.shopify.com/s/files/1/jacket.jpg?v=1&width=600",
    );
    expect(document.querySelector(".ts-results__stats")?.textContent?.trim()).toBe("1 result");
  });

  it("shows no sold-out mark on a product that can be sold", async () => {
    await start();
    expect(await shown(".ts-results__card")).toHaveLength(1);
    expect(document.querySelector(".ts-results__sold-out")).toBeNull();
  });

  it("marks a product that cannot be sold as sold out", async () => {
    await start({ searchClient: scriptedClient([soldOut]).client });
    await vi.waitFor(() => expect(document.querySelector(".ts-results__sold-out")?.textContent).toBe("Sold out"));
    expect(document.querySelector(".ts-results__card")?.contains(document.querySelector(".ts-results__sold-out"))).toBe(
      true,
    );
  });

  it("shows the variant a filter picked, with its price, image and link", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.v.option.color=Blue");
    await start();
    expect(await shown(".ts-results__price")).toEqual(["$99.50"]);
    const card = document.querySelector<HTMLAnchorElement>(".ts-results__card");
    expect(card?.getAttribute("href")).toBe("/products/alpine-jacket?variant=21");
    expect(card?.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.shopify.com/s/files/1/blue.jpg?v=1&width=600",
    );
  });

  it("shows each variant when the products are not grouped", async () => {
    await start({ page: testPage({ config: testConfig({ show_products: false }) }) });
    expect(await shown(".ts-results__price")).toEqual(["$99.50"]);
    expect(document.querySelector(".ts-results__card")?.getAttribute("href")).toBe(
      "/products/alpine-jacket?variant=21",
    );
  });

  it("shows the variant a price range picked", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.v.price.lte=110");
    await start();
    expect(await shown(".ts-results__price")).toEqual(["$99.50"]);
  });

  // the index holds the store's prices, in its own currency
  it("leaves a price blank until the storefront api gives the shopper's, in another currency", async () => {
    const asked = heldPrices();
    await start({ page: germany() });
    expect(await shown(".ts-results__price > bdi")).toEqual([""]);
    expect(asked.map((request) => request.variables)).toEqual([
      { ids: ["gid://shopify/ProductVariant/21"], country: "DE" },
    ]);
    asked[0]?.answer({ data: { nodes: [priceNode("89.5", "89.5", "107.95")] } });
    await vi.waitFor(() =>
      expect(document.querySelector(".ts-results__price > bdi")?.textContent).toBe("€89,50 – €107,95"),
    );
    expect(asked).toHaveLength(1);
  });

  // a render replaces every card, and the one a keyboard has reached would lose its focus
  it("keeps the cards and the focus on one when the prices arrive", async () => {
    const asked = heldPrices();
    await start({ page: germany() });
    await shown(".ts-results__price");
    const card = document.querySelector<HTMLAnchorElement>(".ts-results__card");
    card?.focus();
    asked[0]?.answer({ data: { nodes: [priceNode("89.5", "89.5", "107.95")] } });
    await vi.waitFor(() =>
      expect(document.querySelector(".ts-results__price > bdi")?.textContent).toBe("€89,50 – €107,95"),
    );
    expect(document.querySelector(".ts-results__card")).toBe(card);
    expect(document.activeElement).toBe(card);
  });

  it("leaves a price blank when the storefront api fails, in another currency", async () => {
    const asked = heldPrices();
    await start({ page: germany() });
    await shown(".ts-results__price");
    asked[0]?.answer({ errors: [{ message: "Online Store channel is locked." }] }, 400);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(document.querySelector(".ts-results__price > bdi")?.textContent).toBe("");
  });

  // "the price filter doesn't display for currencies other than your shop's default currency", shopify's help on
  // search & discovery
  it("shows no price filter in another currency", async () => {
    heldPrices();
    await start({ page: germany() });
    expect(await shown(".ais-Panel-header")).toEqual(["Vendor", "Color", "Size", "Availability", "Category"]);
  });

  it("lists the app's own filters, the published ones in order with an option's titled by its name", async () => {
    await start();
    expect(await shown(".ais-Panel-header")).toEqual(["Vendor", "Color", "Size", "Price", "Availability", "Category"]);
    // the store's words, as "Size (EU)", run in their own direction
    expect(await shown('.ais-Panel-header [dir="auto"]')).toEqual([
      "Vendor",
      "Color",
      "Size",
      "Price",
      "Availability",
      "Category",
    ]);
    // the slider moves in whole units of the shop's currency
    expect(await shown(".ais-Panel-footer")).toEqual(["$99.00 – $120.00"]);
    // each end keeps its own direction, as a currency written right to left would reorder the two
    expect([...document.querySelectorAll('.ais-Panel-footer [dir="ltr"] > bdi')].map((end) => end.textContent)).toEqual(
      ["$99.00", "$120.00"],
    );
    // the handles cover the rail with the page's background under the theme's text color
    expect(
      document
        .querySelector<HTMLElement>(".ts-results__body")
        ?.parentElement?.style.getPropertyValue("--ts-results-background"),
    ).toBe("rgb(250, 245, 240)");
    // and the button that shows the results takes the text color
    expect(
      document
        .querySelector<HTMLElement>(".ts-results__body")
        ?.parentElement?.style.getPropertyValue("--ts-results-text"),
    ).toBe("var(--ts-text, rgba(18, 18, 18, 0.75))");
  });

  it("covers the page in the browser's own colors where it shows a gradient or an image", async () => {
    document.body.style.backgroundColor = "rgb(255, 255, 255)";
    // the image paints over the color under it, and the text color can be any form
    const { root } = await start(
      {},
      {
        "background-color": "rgb(255, 255, 255)",
        "background-image": "linear-gradient(black, navy)",
        color: "oklch(1 0 0)",
      },
    );
    expect(root.style.getPropertyValue("--ts-results-background")).toBe("Canvas");
    expect(root.style.getPropertyValue("--ts-results-text")).toBe("var(--ts-text, CanvasText)");
    document.body.style.removeProperty("background-color");
  });

  it("searches what shopify's url asks for and writes a refinement back to it", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&options%5Bprefix%5D=last");
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.params).toMatchObject({ query: "jack", facetFilters: [["vendor:Summit"]] });

    const blue = [...document.querySelectorAll(".ais-RefinementList-label")].find((label) =>
      label.textContent?.includes("Blue"),
    );
    blue?.querySelector("input")?.click();
    await vi.waitFor(() => expect(window.location.search).toContain("filter.v.option.color=Blue"));
    expect(new URLSearchParams(window.location.search).getAll("options[prefix]")).toEqual(["last"]);
  });

  it("leaves out the products seo.hidden hides from every search, refined or not", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&options%5Bprefix%5D=last");
    const { client, seen } = scriptedClient([ok]);
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color"]));
    await start({ searchClient: client, optionNames });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.map((request) => request.params?.filters)).toEqual(requests.map(() => "seo_hidden:false"));
    expect(optionNames).toHaveBeenCalledWith(OPTION_LISTS, "seo_hidden:false");
  });

  // shopify lists sold-out products last when it ranks by relevance and kept them in place sorted by price, low to
  // high, checked on the dev store on 2026-11-13
  it("lists sold-out products last in relevance by default, and keeps them in the price sorts", async () => {
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]).toMatchObject({
      indexName: "s1_products/sort/product_available:desc,_text_match:desc,best_selling_rank:asc",
      params: { filters: "seo_hidden:false" },
    });
    expect(sortOptions()).toEqual(["Relevance", "Price, low to high"]);

    const select = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
    if (select === null) {
      throw new Error("no sort select");
    }
    select.value = "s1_products/sort/variants_min_price:asc";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(seen.at(-1)?.[0]?.indexName).toBe("s1_products/sort/variants_min_price:asc"));
    await vi.waitFor(() => expect(new URLSearchParams(window.location.search).get("sort_by")).toBe("price-ascending"));

    select.value = "s1_products/sort/product_available:desc,_text_match:desc,best_selling_rank:asc";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(new URLSearchParams(window.location.search).has("sort_by")).toBe(false));
  });

  it("hides sold-out products from every search when the app embed says so", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&options%5Bprefix%5D=last");
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, page: testPage({ sold_out: "hide" }) });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.map((request) => [request.indexName, request.params?.filters])).toEqual(
      requests.map(() => [
        "s1_products/sort/_text_match:desc,best_selling_rank:asc",
        "seo_hidden:false && product_available:true",
      ]),
    );

    const select = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
    if (select === null) {
      throw new Error("no sort select");
    }
    select.value = "s1_products/sort/variants_min_price:asc";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() =>
      expect(seen.at(-1)?.[0]).toMatchObject({
        indexName: "s1_products/sort/variants_min_price:asc",
        params: { filters: "seo_hidden:false && product_available:true" },
      }),
    );
  });

  it("keeps a url value of an option only sold-out products have when the app embed hides them", async () => {
    window.history.replaceState({}, "", "/search?q=hat&filter.v.option.color=Navy");
    const { client, seen } = scriptedClient([ok]);
    // only sold-out products have a color
    const optionNames = vi.fn<ResultsContext["optionNames"]>((_, scope) =>
      Promise.resolve(scope?.includes("product_available") === true ? [] : ["Color"]),
    );
    await start({ searchClient: client, optionNames, page: testPage({ sold_out: "hide" }) });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.params?.facetFilters).toEqual([["options.color:Navy"]]);
  });

  it("keeps sold-out products in place when the app embed says so", async () => {
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, page: testPage({ sold_out: "show" }) });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]).toMatchObject({
      indexName: "s1_products/sort/_text_match:desc,best_selling_rank:asc",
      params: { filters: "seo_hidden:false" },
    });
  });

  it("sends typesense the filter joined to the refinements, through the adapter", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&options%5Bprefix%5D=last");
    const adapter = createAdapter(testConfig());
    const empty = {
      hits: [],
      facet_counts: [],
      found: 0,
      out_of: 0,
      page: 1,
      search_time_ms: 0,
      request_params: { collection_name: "s1_products", q: "jack", per_page: 24 },
    };
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [empty, empty],
    });
    await start({ searchClient: adapter.searchClient });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    const filters = (perform.mock.calls[0]?.[0].searches ?? []).map((search) => search.filter_by?.split(" && "));
    expect(filters).toEqual([["seo_hidden:false", expect.stringMatching(/^vendor:/)], ["seo_hidden:false"]]);
  });

  it("sends typesense the namespace's sorted tag on every sort but relevance, through the adapter", async () => {
    const adapter = createAdapter(testConfig());
    const perform = vi
      .spyOn(adapter.typesenseClient.multiSearch, "perform")
      .mockImplementation(async (request: { readonly searches: ReadonlyArray<unknown> }) => ({
        results: request.searches.map(() => ({
          hits: [],
          facet_counts: [],
          found: 0,
          out_of: 0,
          page: 1,
          search_time_ms: 0,
          request_params: { collection_name: "s1_products", q: "jack", per_page: 24 },
        })),
      }));
    const sorts = [
      { key: "price-ascending", field: "variants_min_price", direction: "asc" },
      { key: "price-descending", field: "variants_min_price", direction: "desc" },
      { key: "published-descending", field: "published_at", direction: "desc" },
    ] as const;
    await start({ searchClient: adapter.searchClient, results: testResultsPage({ sort_orders: [...sorts] }) });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    const sent = () =>
      (perform.mock.calls.at(-1)?.[0].searches ?? []).map((search) => [
        search.sort_by,
        Reflect.get(search, "curation_tags"),
      ]);
    const relevance = "product_available:desc,_text_match:desc,best_selling_rank:asc";
    expect(sent()).toEqual([[relevance, undefined]]);

    const select = await vi.waitFor(() => {
      const found = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
      assert(found !== null, "no sort select");
      return found;
    });
    for (const sort of [...sorts.map(({ field, direction }) => `${field}:${direction}`), relevance]) {
      select.value = `s1_products/sort/${sort}`;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => expect(sent()).toEqual([[sort, sort === relevance ? undefined : "s1_sorted"]]));
    }
  });

  it("sends typesense no curation tag from a collection page in any sort, through the adapter", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    const adapter = createAdapter(testConfig(), [], resultsPreset(testConfig(), testCollection()));
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [
        {
          hits: [],
          facet_counts: [],
          found: 0,
          out_of: 0,
          page: 1,
          search_time_ms: 0,
          request_params: { collection_name: "s1_products", q: "*", per_page: 24 },
        },
      ],
    });
    await start({ searchClient: adapter.searchClient, results: testResultsPage({ collection: testCollection() }) });
    const select = await vi.waitFor(() => {
      const found = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
      assert(found !== null, "no sort select");
      return found;
    });
    const options = [...select.options].map((option) => option.value);
    expect(options.length).toBeGreaterThan(1);
    for (const value of options) {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() =>
        expect(perform.mock.calls.at(-1)?.[0].searches[0]?.sort_by).toBe(value.slice("s1_products/sort/".length)),
      );
    }
    const searches = perform.mock.calls.flatMap(([request]) => request.searches);
    expect(searches.filter((search) => Reflect.has(search, "curation_tags"))).toEqual([]);
  });

  it("sends typesense the collection page's preset and the collection's filter as they are, through the adapter", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    const adapter = createAdapter(testConfig(), [], resultsPreset(testConfig(), testCollection()));
    const empty = {
      hits: [],
      facet_counts: [],
      found: 0,
      out_of: 0,
      page: 1,
      search_time_ms: 0,
      request_params: { collection_name: "s1_products", q: "*", per_page: 24 },
    };
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({ results: [empty] });
    await start({ searchClient: adapter.searchClient, results: testResultsPage({ collection: testCollection() }) });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    // a curation rule whose rule.filter_by is this string applies to the collection page until the shopper filters
    expect(perform.mock.calls[0]?.[0].searches).toEqual([
      expect.objectContaining({ preset: "s1_collection_page", filter_by: "collection_ids:=[501]" }),
    ]);
  });

  it("replaces the theme's results once the first search answers, and only then", async () => {
    const { client } = scriptedClient([ok, ok]);
    const { replaced } = await start({ searchClient: client });
    await shown(".ts-results__card");
    expect(replaced).toHaveBeenCalledOnce();
    type("boots");
    await vi.waitFor(() => expect(document.querySelector(".ts-results__stats")).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replaced).toHaveBeenCalledOnce();
  });

  // the style would hide what comes before the block next
  it("leaves the theme's results in the page in the theme editor", async () => {
    const { replaced } = await start({ results: testResultsPage({ design_mode: true }) });
    await shown(".ts-results__card");
    expect(replaced).not.toHaveBeenCalled();
  });

  it("shows the theme's results when the first search fails", async () => {
    const { client, seen } = scriptedClient([down]);
    const { fail, replaced } = await start({ searchClient: client });
    await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
    expect(seen).toHaveLength(1);
    expect(replaced).not.toHaveBeenCalled();
    // the theme's results answer the same url, also once the router's writes are due
    await new Promise((resolve) => setTimeout(resolve, WRITE_DELAY_MS + 100));
    expect(window.location.search).toBe("?q=jack&options%5Bprefix%5D=last");
  });

  it("dims the last results under a notice when a later search fails, until one answers", async () => {
    let respond: (() => void) | undefined;
    const later: Reply = (requests) =>
      new Promise((resolve) => {
        respond = () => resolve(JSON.stringify({ results: requests.map(answer) }));
      });
    const { client, seen } = scriptedClient([ok, down, later]);
    const { fail } = await start({ searchClient: client });
    await shown(".ts-results__card");
    type("boots");
    await vi.waitFor(() => expect(notice()).toBe("Search is not available right now."));
    expect(fail).not.toHaveBeenCalled();
    expect(document.querySelector(".ts-results__hits--stale .ts-results__card")).not.toBeNull();

    type("boot");
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notice()).toBe("Search is not available right now.");
    respond?.();
    await vi.waitFor(() => expect(notice()).toBe(""));
    expect(document.querySelector(".ts-results__hits--stale")).toBeNull();
  });

  it("shows the theme's results when the option names cannot be read", async () => {
    const { client, seen } = scriptedClient([ok]);
    const { fail } = await start({
      searchClient: client,
      optionNames: () => Promise.reject(new Error("down")),
    });
    expect(fail).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(0);
  });

  it("opens the filters in a drawer from a button on a narrow screen", async () => {
    screen(false);
    await start();
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__aside .ais-Panel")).toBeNull();
    expect(drawer()?.open).toBe(false);
    click(".ts-results__toggle");
    expect(drawer()?.open).toBe(true);
    // named by its title, whose words take the text color over a theme's heading color
    expect(drawer()?.getAttribute("aria-labelledby")).toBe(drawer()?.querySelector("h2")?.id);
    expect(drawer()?.querySelector("h2 > .ts-results__drawer-title-text")?.textContent).toBe("Filters");
    expect(drawer()?.querySelector(".ais-Panel")).not.toBeNull();
    expect(document.querySelector(".ts-results__show")?.textContent).toBe("Show 1 result");
    click(".ts-results__show");
    expect(drawer()?.open).toBe(false);
    expect(document.activeElement).toBe(document.querySelector(".ts-results__toggle"));
    click(".ts-results__toggle");
    // the drawer's own words carry the locale file's language
    expect(langsOf(".ts-results__drawer-title-text, .ts-results__close, .ts-results__show")).toEqual([
      ["Filters", "en"],
      ["×", "en"],
      ["Show 1 result", "en"],
    ]);
    click(".ts-results__close");
    expect(drawer()?.open).toBe(false);
  });

  it("moves the filters between the column and the drawer as the screen changes", async () => {
    const resize = screen(true);
    await start();
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__aside .ais-Panel")).not.toBeNull();
    resize(false);
    expect(document.querySelector(".ts-results__aside .ais-Panel")).toBeNull();
    click(".ts-results__toggle");
    expect(drawer()?.querySelector(".ais-Panel")).not.toBeNull();
    resize(true);
    expect(drawer()?.open).toBe(false);
    expect(document.querySelector(".ts-results__aside .ais-Panel")).not.toBeNull();
    // the button is hidden on a wide screen
    expect(document.activeElement).not.toBe(document.querySelector(".ts-results__toggle"));
  });

  // a translation writes the count its own way, as japanese in full-width parentheses
  it("counts the refinements on the button in the text's own format", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&filter.v.price.lte=110");
    const english = testResultsPage().strings;
    await start({
      results: testResultsPage({
        filter_source: "app",
        strings: { ...english, language: "ja", filters: "フィルター", filters_count: "フィルター（[count]）" },
      }),
    });
    await vi.waitFor(() => expect(document.querySelector(".ts-results__toggle")?.textContent).toBe("フィルター（2）"));
  });

  it("counts the refinements on the button that opens the filters", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&filter.v.price.lte=110");
    await start();
    // its own direction keeps the closing parenthesis at the end of english text on a right to left page
    await vi.waitFor(() =>
      expect(document.querySelector('.ts-results__toggle[dir="auto"]')?.textContent).toBe("Filters (2)"),
    );
  });

  it("starts a new page from the top of the results, unless it opens elsewhere or is the page shown", async () => {
    const { root } = await start({ searchClient: scriptedClient([paged]).client });
    await shown(".ais-Pagination-item--page");
    const scrollIntoView = vi.fn<() => void>();
    root.scrollIntoView = scrollIntoView;
    const page = (n: number) =>
      [...root.querySelectorAll<HTMLAnchorElement>(".ais-Pagination-link")].find(
        (link) => link.textContent?.trim() === String(n),
      );

    page(1)?.click();
    expect(scrollIntoView).not.toHaveBeenCalled();
    page(2)?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
    expect(scrollIntoView).not.toHaveBeenCalled();
    page(2)?.click();
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });

  it("brings the results into view when a refinement leaves none of them in view", async () => {
    let respond: (() => void) | undefined;
    const first: Reply = (requests) =>
      new Promise((resolve) => {
        respond = () => resolve(JSON.stringify({ results: requests.map(answer) }));
      });
    const { root } = await start({ searchClient: scriptedClient([first, ok]).client });
    const main = root.querySelector<HTMLElement>(".ts-results__main");
    const hits = root.querySelector<HTMLElement>(".ts-results__hits");
    if (main === null || hits === null) {
      throw new Error("no results");
    }
    const scrollIntoView = vi.fn<() => void>();
    main.scrollIntoView = scrollIntoView;
    // the browser restored the page below where the results land
    vi.spyOn(hits, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: -140, height: 100 }));
    await vi.waitFor(() => expect(respond).toBeDefined());
    respond?.();
    await shown(".ts-results__card");
    expect(scrollIntoView).not.toHaveBeenCalled();
    const refine = async (bottom: number, label: string) => {
      vi.spyOn(hits, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: bottom - 100, height: 100 }));
      const before = window.location.search;
      [...root.querySelectorAll(".ais-RefinementList-label")]
        .find((node) => node.textContent?.includes(label))
        ?.querySelector("input")
        ?.click();
      await vi.waitFor(() => expect(window.location.search).not.toBe(before));
    };

    // the last row still shows
    await refine(40, "Blue");
    expect(scrollIntoView).not.toHaveBeenCalled();
    // every result is above the window, once the new results are in
    await refine(-40, "Black");
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });

  it("brings the results into view on a narrow screen when none show under the sticky buttons", async () => {
    screen(false);
    const { root } = await start();
    await shown(".ts-results__card");
    const main = root.querySelector<HTMLElement>(".ts-results__main");
    const hits = root.querySelector<HTMLElement>(".ts-results__hits");
    const toolbar = root.querySelector<HTMLElement>(".ts-results__toolbar");
    if (main === null || hits === null || toolbar === null) {
      throw new Error("no results");
    }
    const scrollIntoView = vi.fn<() => void>();
    main.scrollIntoView = scrollIntoView;
    vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: 60, height: 50 }));
    vi.spyOn(hits, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: -100, height: 200 }));
    type("snowboards");
    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledOnce());
  });

  it("reads no option names without an option facet", async () => {
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color"]));
    await start({
      optionNames,
      results: testResultsPage({
        filter_source: "app",
        facets: [{ source: "field", name: "vendor", type: "disjunctive" }],
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Vendor", "Availability", "Category"]);
    expect(optionNames).not.toHaveBeenCalled();
  });
});

// answers every search with these hits
const showing =
  (...hits: ReadonlyArray<typeof jacket>): Reply =>
  (requests) =>
    Promise.resolve(JSON.stringify({ results: requests.map((request) => ({ ...answer(request), hits })) }));

// a product on sale in the store's currency, its variants at 99.50 and 120 with compare-at prices from 140 to 160
const onSale = {
  ...jacket,
  compare_at_price: 150,
  variants_compare_at_price_min: 140,
  variants_compare_at_price_max: 160,
};

// each part of the first card's price line as it reads
const priceLine = async () => {
  await shown(".ts-results__price > *");
  return [...(document.querySelector(".ts-results__price")?.children ?? [])].map((part) => [
    part.localName,
    part.textContent,
  ]);
};

describe("cards", () => {
  it("strike a one-variant product's compare-at price after its price", async () => {
    const single = {
      ...jacket,
      price: 75,
      variants_min_price: 75,
      variants_max_price: 75,
      compare_at_price: 100,
      variants_compare_at_price_min: 100,
      variants_compare_at_price_max: 100,
    };
    await start({ searchClient: scriptedClient([showing(single)]).client });
    expect(await priceLine()).toEqual([
      ["bdi", "$75.00"],
      ["span", "Regular price"],
      ["s", "$100.00"],
    ]);
  });

  it("name the struck price for a screen reader in the text's language", async () => {
    await start({ searchClient: scriptedClient([showing(onSale)]).client });
    await priceLine();
    const label = document.querySelector(".ts-results__price .ts-results__label");
    expect(label?.textContent).toBe("Regular price");
    expect(label?.getAttribute("lang")).toBe("en");
    expect(label?.nextElementSibling?.localName).toBe("s");
  });

  it("show from and a product's lowest price before its variants' lowest compare-at price when their prices differ", async () => {
    await start({ searchClient: scriptedClient([showing(onSale)]).client });
    expect(await priceLine()).toEqual([
      ["span", "From $99.50"],
      ["span", "Regular price"],
      ["s", "$140.00"],
    ]);
    const from = document.querySelector(".ts-results__price > span");
    expect(from?.getAttribute("lang")).toBe("en");
    expect(from?.querySelector("bdi")?.textContent).toBe("$99.50");
  });

  it("put the lowest price where the text's language writes it", async () => {
    const strings = { ...testResultsPage().strings, from_price: "[price] から" };
    await start({
      results: testResultsPage({ filter_source: "app", strings }),
      searchClient: scriptedClient([showing(onSale)]).client,
    });
    expect((await priceLine())[0]).toEqual(["span", "$99.50 から"]);
  });

  it("show a variant a filter picked with its own compare-at price", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.v.option.color=Blue");
    await start({ searchClient: scriptedClient([showing(onSale)]).client });
    expect(await priceLine()).toEqual([
      ["bdi", "$99.50"],
      ["span", "Regular price"],
      ["s", "$150.00"],
    ]);
  });

  it("show the price alone for a product with no compare-at price", async () => {
    await start();
    expect(await priceLine()).toEqual([["bdi", "$99.50 – $120.00"]]);
  });

  it("show the price alone when the compare-at price is not above it", async () => {
    const below = {
      ...jacket,
      compare_at_price: 90,
      variants_compare_at_price_min: 90,
      variants_compare_at_price_max: 99.5,
    };
    await start({ searchClient: scriptedClient([showing(below)]).client });
    expect(await priceLine()).toEqual([["bdi", "$99.50 – $120.00"]]);
  });

  // the index's compare-at prices are in the store's currency
  it("strike the storefront api's compare-at price once it arrives, in another currency", async () => {
    const asked = heldPrices();
    await start({ page: germany(), searchClient: scriptedClient([showing(onSale)]).client });
    expect(await priceLine()).toEqual([["bdi", ""]]);
    asked[0]?.answer({
      data: {
        nodes: [
          priceNode("89.5", "89.5", "107.95", { compareAt: "120.0", compareAtMin: "119.9", compareAtMax: "130.0" }),
        ],
      },
    });
    await vi.waitFor(async () =>
      expect(await priceLine()).toEqual([
        ["span", "From €89,50"],
        ["span", "Regular price"],
        ["s", "€119,90"],
      ]),
    );
  });

  it("strike the storefront api's compare-at price after the one price of a product whose prices do not differ, in another currency", async () => {
    const asked = heldPrices();
    const onePrice = { ...onSale, variants_max_price: 99.5 };
    await start({ page: germany(), searchClient: scriptedClient([showing(onePrice)]).client });
    await priceLine();
    asked[0]?.answer({
      data: {
        nodes: [
          priceNode("89.5", "89.5", "89.5", { compareAt: "120.0", compareAtMin: "119.9", compareAtMax: "130.0" }),
        ],
      },
    });
    await vi.waitFor(async () =>
      expect(await priceLine()).toEqual([
        ["bdi", "€89,50"],
        ["span", "Regular price"],
        ["s", "€119,90"],
      ]),
    );
  });

  it("show the product type beside the vendor, each in its own direction", async () => {
    await start();
    await shown(".ts-results__card");
    const meta = document.querySelector(".ts-results__meta");
    expect([...(meta?.querySelectorAll('[dir="auto"]') ?? [])].map((part) => part.textContent)).toEqual([
      "Jackets",
      "Summit",
    ]);
    expect(meta?.textContent).toBe("Jackets · Summit");
  });

  it("show the vendor alone for a product with no type", async () => {
    await start({ searchClient: scriptedClient([showing({ ...jacket, product_type: "" })]).client });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__meta")?.textContent).toBe("Summit");
  });

  it("show the type alone for a product with no vendor", async () => {
    await start({ searchClient: scriptedClient([showing({ ...jacket, vendor: "" })]).client });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__meta")?.textContent).toBe("Jackets");
  });
});

const boots = { ...jacket, objectID: "31", id: "31", handle: "trail-boots", title: "Trail Boots" };

// the storefront entry, which takes a developer's hooks. it runs once per import
const runEntry = async () => {
  vi.resetModules();
  await import("../../packages/storefront/src/index");
};

// as algolia's docs register a hook, once the app sends its event
const registerOnInitialize = (hook: ProductTemplate) =>
  document.addEventListener(
    "typesense.hooks.initialize",
    () => window.typesenseShopify?.hooks.registerHook("beforeInstantSearchProductTemplate", hook),
    { once: true },
  );

const ownCard: ProductTemplate = (_, hit, html) => html`<p class="own-card">${hit.title}</p>`;

// a component in a hook's markup that throws while instantsearch draws it
const Broken = ({ handle }: { readonly handle: string }): never => {
  throw new Error(`no such field on ${handle}`);
};

describe("the card hook", () => {
  afterEach(() => {
    delete window.typesenseShopify;
  });

  it("draws every card with a hook registered before the results page starts", async () => {
    registerOnInitialize(ownCard);
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    expect(await shown(".own-card")).toEqual(["Alpine Jacket", "Trail Boots"]);
    expect(document.querySelector(".ts-results__card")).toBeNull();
  });

  it("draws the cards again with a hook registered after the results page shows them", async () => {
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".ts-results__card");
    registerOnInitialize(ownCard);
    await runEntry();
    expect(await shown(".own-card")).toEqual(["Alpine Jacket", "Trail Boots"]);
    expect(document.querySelector(".ts-results__card")).toBeNull();
  });

  it("sends the initialize event once, and a script that loads later registers its hook directly", async () => {
    await runEntry();
    const lateListener = vi.fn<() => void>();
    document.addEventListener("typesense.hooks.initialize", lateListener);
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".ts-results__card");
    window.typesenseShopify?.hooks.registerHook("beforeInstantSearchProductTemplate", ownCard);
    expect(await shown(".own-card")).toEqual(["Alpine Jacket", "Trail Boots"]);
    expect(lateListener).not.toHaveBeenCalled();
    document.removeEventListener("typesense.hooks.initialize", lateListener);
  });

  it("gives the hook the default card, the hit, html, components and a function for algolia's click events", async () => {
    const calls: Array<Parameters<ProductTemplate>> = [];
    registerOnInitialize((...args) => {
      calls.push(args);
      return args[0];
    });
    await runEntry();
    await start({ searchClient: scriptedClient([showing(onSale)]).client });
    expect(await shown(".ts-results__price > :first-child")).toEqual(["From $99.50"]);
    const [, hit, html, components, trackSearchAttribution] = calls[0] ?? [];
    expect(hit).toMatchObject({
      objectID: "21",
      handle: "alpine-jacket",
      title: "Alpine Jacket",
      vendor: "Summit",
      product_type: "Jackets",
      price: 99.5,
      compare_at_price: 150,
      variants_min_price: 99.5,
      variants_max_price: 120,
      variants_compare_at_price_min: 140,
      variants_compare_at_price_max: 160,
    });
    expect(typeof html).toBe("function");
    expect(typeof components?.Highlight).toBe("function");
    // algolia's docs call it on a click, and it must not throw there
    expect(typeof trackSearchAttribution).toBe("function");
  });

  it("fills in the shopper's prices on a default card the hook returns, and gives it the store's, in another currency", async () => {
    const asked = heldPrices();
    const hits: Array<Parameters<ProductTemplate>[1]> = [];
    registerOnInitialize((defaultCard, hit) => {
      hits.push(hit);
      return defaultCard;
    });
    await runEntry();
    await start({ page: germany(), searchClient: scriptedClient([showing(onSale)]).client });
    await shown(".ts-results__card");
    asked[0]?.answer({
      data: {
        nodes: [
          priceNode("89.5", "89.5", "107.95", { compareAt: "120.0", compareAtMin: "119.9", compareAtMax: "130.0" }),
        ],
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelector(".ts-results__price")?.textContent).toBe("From €89,50Regular price€119,90"),
    );
    expect(hits.at(-1)).toMatchObject({ price: 99.5, compare_at_price: 150, variants_compare_at_price_min: 140 });
  });

  it("draws the default card for a hit whose hook throws, with one console error", async () => {
    const broken = new Error("no such field");
    registerOnInitialize((defaultCard, hit, html) => {
      if (hit.handle === "alpine-jacket") {
        throw broken;
      }
      return html`<p class="own-card">${hit.title}</p>`;
    });
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    expect(await shown(".own-card")).toEqual(["Trail Boots"]);
    expect([...document.querySelectorAll(".ts-results__card")].map((card) => card.getAttribute("href"))).toEqual([
      "/products/alpine-jacket",
    ]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it("draws the default card for a product whose hook markup throws while it draws", async () => {
    registerOnInitialize(
      (_, hit, html) => html`<p class="own-card">${hit.title}<${Broken} handle=${hit.handle} /></p>`,
    );
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket)]).client });
    expect(await shown(".ais-Hits-item > .ts-results__card")).toHaveLength(1);
    expect(document.querySelector(".ts-results__card")?.getAttribute("href")).toBe("/products/alpine-jacket");
    expect(document.querySelector(".own-card")).toBeNull();
  });

  it("draws the other products' cards through the hook when one card's markup throws while it draws", async () => {
    registerOnInitialize((_, hit, html) =>
      hit.handle === "alpine-jacket"
        ? html`<p class="own-card">${hit.title}<${Broken} handle=${hit.handle} /></p>`
        : html`<p class="own-card">${hit.title}</p>`,
    );
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".ais-Hits-item > .ts-results__card");
    expect([...document.querySelectorAll(".ais-Hits-item")].map((item) => item.firstElementChild?.className)).toEqual([
      "ts-results__card",
      "own-card",
    ]);
    expect(await shown(".own-card")).toEqual(["Trail Boots"]);
  });

  it("logs a throw while a card's hook markup draws once for each product, however often the cards are drawn again", async () => {
    registerOnInitialize((_, hit, html) => html`<p class="own-card"><${Broken} handle=${hit.handle} /></p>`);
    await runEntry();
    const { client, seen } = scriptedClient([showing(jacket, boots)]);
    await start({ searchClient: client });
    await shown(".ais-Hits-item > .ts-results__card");
    type("jacke");
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(document.querySelectorAll(".ais-Hits-item > .ts-results__card")).toHaveLength(2);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [new Error("no such field on alpine-jacket")],
      [new Error("no such field on trail-boots")],
    ]);
  });

  it("draws the markup a hook returns as it is", async () => {
    registerOnInitialize(ownCard);
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".own-card");
    expect([...document.querySelectorAll(".ais-Hits-item")].map((item) => item.innerHTML)).toEqual([
      '<p class="own-card">Alpine Jacket</p>',
      '<p class="own-card">Trail Boots</p>',
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("draws the html a hook returns as a string", async () => {
    registerOnInitialize((_, hit) => `<p class="own-card">${hit.title}</p>`);
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".own-card");
    expect([...document.querySelectorAll(".ais-Hits-item")].map((item) => item.innerHTML)).toEqual([
      '<p class="own-card">Alpine Jacket</p>',
      '<p class="own-card">Trail Boots</p>',
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("draws a later hook's cards for products whose earlier hook's markup threw while it drew", async () => {
    registerOnInitialize((_, hit, html) => html`<p class="own-card"><${Broken} handle=${hit.handle} /></p>`);
    await runEntry();
    await start({ searchClient: scriptedClient([showing(jacket, boots)]).client });
    await shown(".ais-Hits-item > .ts-results__card");
    window.typesenseShopify?.hooks.registerHook("beforeInstantSearchProductTemplate", ownCard);
    expect(await shown(".own-card")).toEqual(["Alpine Jacket", "Trail Boots"]);
    expect(document.querySelector(".ts-results__card")).toBeNull();
  });

  it("logs a hook's throw for a card once, however often the card is drawn again", async () => {
    const broken = new Error("no such field");
    registerOnInitialize(() => {
      throw broken;
    });
    await runEntry();
    const { client, seen } = scriptedClient([showing(jacket), () => new Promise<string>(() => undefined)]);
    await start({ searchClient: client });
    await shown(".ts-results__card");
    window.typesenseShopify?.hooks.registerHook("beforeInstantSearchConfigurationOptions", () => undefined);
    type("jacke");
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(document.querySelectorAll(".ts-results__card")).toHaveLength(1);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it("logs a hook's throw for a product's card once, whichever variant leads it", async () => {
    const broken = new Error("no such field");
    registerOnInitialize(() => {
      throw broken;
    });
    await runEntry();
    const red = { ...jacket, objectID: "22", id: "22" };
    const { client, seen } = scriptedClient([showing(jacket), showing(red)]);
    await start({ searchClient: client });
    await shown(".ts-results__card");
    type("red");
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.waitFor(() => expect(document.querySelector("[data-variant='22']")).not.toBeNull());
    expect(console.error).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it("logs a hook's throw for a product's card once when a variant filter changes the variant it shows", async () => {
    const broken = new Error("no such field");
    registerOnInitialize(() => {
      throw broken;
    });
    await runEntry();
    const blue = { ...jacket, objectID: "22", id: "22" };
    const later: Reply = (requests) =>
      new Promise((resolve) => setTimeout(() => resolve(showing(blue)(requests)), 300));
    const { client, seen } = scriptedClient([showing(jacket), later]);
    await start({ searchClient: client });
    await shown(".ts-results__card");
    document.querySelector<HTMLInputElement>('.ais-RefinementList-checkbox[value="Blue"]')?.click();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.waitFor(() => expect(document.querySelector("[data-variant='22']")).not.toBeNull());
    expect(document.querySelector(".ts-results__card")?.getAttribute("href")).toBe(
      "/products/alpine-jacket?variant=22",
    );
    expect(console.error).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it("draws a collection page's cards too", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    registerOnInitialize(ownCard);
    await runEntry();
    await start({ results: onCollection(), searchClient: scriptedClient([showing(jacket)]).client });
    expect(await shown(".own-card")).toEqual(["Alpine Jacket"]);
  });
});

const onCollection = (collection = testCollection()) => testResultsPage({ collection });

const sortOptions = () =>
  [...document.querySelectorAll(".ais-SortBy-option")].map((option) => option.textContent?.trim());

const DESCRIPTION = "<p>Warm <em>wool</em> coats.</p>";

// a collection page whose theme hides its grid section, with the json-ld some themes put in it naming the description
const themePage = (banner: string, grid: string) => {
  document.body.innerHTML = `
    <style id="${HIDE_ELEMENT_ID}">.grid { display: none !important; }</style>
    <div class="banner">${banner}</div>
    <div class="grid">${grid}<script type="application/ld+json">{"description": "Warm wool coats."}</script></div>`;
};

// an answer whose only facet is the tags, one of them starting with a hyphen
const withTags: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({ ...answer(request), facets: { tags: { new: 2, "-sale": 1 } } })),
    }),
  );

// an answer with 250 vendors, as many as typesense is asked for
const many: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { vendor: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`Brand ${i}`, 300 - i])) },
      })),
    }),
  );

// an answer whose values are true or false, as availability's and a boolean metafield's are
const withBooleans: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { inventory_available: { true: 3, false: 1 }, "p.m.ts_populate.featured": { true: 3, false: 1 } },
      })),
    }),
  );

// the usual answer with a true or false metafield's counts
const withFeatured: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { ...answer(request).facets, "p.m.ts_populate.featured": { true: 3, false: 1 } },
      })),
    }),
  );

const NAVY = "gid://shopify/TaxonomyValue/15";
const RED = "gid://shopify/TaxonomyValue/13";

// the usual answer with a category metafield's counts
const withColours: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({
        ...answer(request),
        facets: { ...answer(request).facets, "v.t.shopify.color-pattern.id": { [NAVY]: 3, [RED]: 1 } },
      })),
    }),
  );

// the usual answer with these facets in place of its own
const withFacets =
  (facets: Readonly<Record<string, Readonly<Record<string, number>>>>): Reply =>
  (requests) =>
    Promise.resolve(JSON.stringify({ results: requests.map((request) => ({ ...answer(request), facets })) }));

// an answer with no products and no values
const bare: Reply = (requests) =>
  Promise.resolve(
    JSON.stringify({
      results: requests.map((request) => ({ ...answer(request), facets: {}, hits: [], nbHits: 0 })),
    }),
  );

// a list filter as liquid gives it, each value a label or a label and its url value
const liquidList = (
  label: string,
  param_name: string,
  values: ReadonlyArray<string | readonly [string, string]>,
  operator: "AND" | "OR" = "OR",
): LiquidFilter => ({
  label,
  param_name,
  type: "list",
  operator,
  presentation: "text",
  values: values.map((v) =>
    typeof v === "string" ? { label: v, value: v, swatch: null } : { label: v[0], value: v[1], swatch: null },
  ),
});

const PRICE: LiquidFilter = {
  label: "Price",
  param_name: "filter.v.price",
  type: "price_range",
  operator: null,
  presentation: null,
  values: [],
};

const CARE = { field: "p.m.ts_populate.care", kind: "text", label: "Care" } as const;

const FEATURED = { field: "p.m.ts_populate.featured", kind: "boolean", label: "Featured" } as const;

// each value a filter shows, with its count
const valuesOf = async (title: string) => {
  await vi.waitFor(() => expect(document.querySelector(".ais-RefinementList-item")).not.toBeNull());
  const panel = [...document.querySelectorAll(".ais-Panel")].find(
    (p) => p.querySelector(".ais-Panel-header")?.textContent?.trim() === title,
  );
  return [...(panel?.querySelectorAll(".ais-RefinementList-item") ?? [])].map((item) =>
    [item.querySelector(".ais-RefinementList-labelText"), item.querySelector(".ais-RefinementList-count")]
      .map((node) => node?.textContent?.trim())
      .join(" "),
  );
};

const FABRIC = { field: "p.m.ts_populate.fabric.id", kind: "metaobject", label: "Fabric" } as const;

// the app's own set with a fabric filter, through the adapter, typesense giving one fabric with the parent asked for
const withParents = async (parent: Readonly<Record<string, string>>) => {
  const results = testResultsPage({
    filter_source: "app",
    metafield_filters: { "filter.p.m.ts_populate.fabric": FABRIC },
  });
  const canvas = "gid://shopify/Metaobject/1";
  // under the adapter's own wrapper, which reads the answer typesense sends
  const perform = vi.spyOn(MultiSearch.prototype, "perform").mockImplementation((requests) =>
    Promise.resolve({
      results: requests.searches.map(() => ({
        ...counted(2),
        facet_counts: [
          {
            field_name: FABRIC.field,
            sampled: false,
            stats: { total_values: 1 },
            counts: [{ value: canvas, highlighted: canvas, count: 2, parent: { id: canvas, ...parent } }],
          },
        ],
      })),
    }),
  );
  const adapter = createAdapter(testConfig(), parentFields(results));
  await start({
    searchClient: adapter.searchClient,
    facetParent: adapter.facetParent,
    keepColons: adapter.keepColons,
    results,
  });
  return perform;
};

// the swatch of a filter's first value
const firstSwatch = async (title: string) => {
  await valuesOf(title);
  return document.querySelector<HTMLElement>(".ais-RefinementList-item .ts-results__swatch");
};

// a fabric filter as liquid gives it, whose one value has the swatch given
const fabricList = (swatch: LiquidFilterValue["swatch"]) =>
  testResultsPage({
    filters: [
      {
        label: "Fabric",
        param_name: "filter.p.m.ts_populate.fabric",
        type: "list",
        operator: "OR",
        presentation: "swatch",
        values: [{ label: "Canvas", value: "gid://shopify/Metaobject/1", swatch }],
      },
    ],
    metafield_filters: { "filter.p.m.ts_populate.fabric": FABRIC },
  });

const withCanvas = withFacets({ [FABRIC.field]: { "gid://shopify/Metaobject/1": 2 } });

describe("search & discovery filters", () => {
  // a merchant can turn every filter off, and shopify empties the list only past 5,000 products
  it("shows no filters on a collection of up to 5,000 products whose list liquid leaves empty", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color"]));
    await start({ optionNames, results: onCollection(testCollection({ all_products_count: 5000 })) });
    await shown(".ts-results__card");
    expect(document.querySelectorAll(".ais-Panel")).toHaveLength(0);
    expect(optionNames).not.toHaveBeenCalled();
  });

  it("shows the app's own filters on a collection past 5,000 products, whose list shopify empties", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    await start({
      results: testResultsPage({
        collection: testCollection({ all_products_count: 5001 }),
        metafield_filters: { "filter.p.m.ts_populate.care": CARE },
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual([
      "Vendor",
      "Color",
      "Size",
      "Price",
      "Availability",
      "Category",
      "Care",
    ]);
  });

  it("names a value that shares its name with an object's property as it is", async () => {
    await start({ searchClient: scriptedClient([withFacets({ vendor: { constructor: 2, toString: 1 } })]).client });
    expect(await valuesOf("Vendor")).toEqual(["constructor 2", "toString 1"]);
  });

  // a search engine setting, not something a shopper filters by
  it("leaves seo.hidden out of the app's own filters", async () => {
    await start({
      searchClient: scriptedClient([withFacets({ vendor: { Summit: 1 }, "p.m.seo.hidden": { true: 1 } })]).client,
      results: testResultsPage({
        filter_source: "app",
        metafield_filters: {
          "filter.p.m.seo.hidden": { field: "p.m.seo.hidden", kind: "boolean", label: "SEO Hidden" },
        },
      }),
    });
    expect(await shown(".ais-Panel-header")).not.toContain("SEO Hidden");
  });

  it("sends typesense a tag and an option value that hold colons whole in the app's own set", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.tag=style%3Acasual&filter.v.option.size=EU%3A42");
    const results = testResultsPage({
      filter_source: "app",
      facets: [
        { source: "field", name: "tags", type: "disjunctive" },
        { source: "option", name: "options", type: "disjunctive" },
      ],
    });
    // under the adapter's own wrapper, which reads the answer typesense sends
    const perform = vi
      .spyOn(MultiSearch.prototype, "perform")
      .mockImplementation((requests) => Promise.resolve({ results: requests.searches.map(() => counted(0)) }));
    const adapter = createAdapter(testConfig(), parentFields(results));
    await start({ searchClient: adapter.searchClient, keepColons: adapter.keepColons, results });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    const filterBy = perform.mock.calls[0]?.[0].searches[0]?.filter_by;
    expect(filterBy).toContain("tags:=[`style:casual`]");
    expect(filterBy).toContain("options.size:=[`EU:42`]");
  });

  it("names availability's values and a true or false metafield's in the shopper's language", async () => {
    await start({
      searchClient: scriptedClient([withBooleans]).client,
      results: testResultsPage({
        filter_source: "app",
        metafield_filters: { "filter.p.m.ts_populate.featured": FEATURED },
      }),
    });
    expect(await valuesOf("Availability")).toEqual(["In stock 3", "Out of stock 1"]);
    expect(await valuesOf("Featured")).toEqual(["Yes 3", "No 1"]);
  });

  // past 5,000 products shopify empties the store's list, and the first query's lists only what that query found
  it("shows no filters on the search page when both of liquid's lists are empty", async () => {
    await start({ results: testResultsPage() });
    await shown(".ts-results__card");
    expect(document.querySelectorAll(".ais-Panel")).toHaveLength(0);
  });

  it("draws no filter column and no filters button when there are no filters", async () => {
    await start({ results: testResultsPage() });
    await shown(".ts-results__card");
    expect(document.querySelector<HTMLElement>(".ts-results__aside")?.hidden).toBe(true);
    expect(document.querySelector<HTMLElement>(".ts-results__toggle")?.hidden).toBe(true);
  });

  // the locale file's text may not be in the page's language, as english on a turkish storefront with no tr.json, where
  // the page's language would uppercase "Price" as "PRİCE" and a screen reader would read it as turkish
  it("marks the app's own text with its language and leaves the store's and shopify's words in the page's", async () => {
    const english = testResultsPage().strings;
    await start({
      searchClient: scriptedClient([featuredToo]).client,
      results: testResultsPage({
        filter_source: "app",
        metafield_filters: { "filter.p.m.ts_populate.care": CARE, "filter.p.m.ts_populate.featured": FEATURED },
        strings: { ...english, language: "en-x-test" },
      }),
    });
    await shown(".ts-results__card");
    // a metafield's name is the merchant's, and the app names a true or false value
    expect(langsOf('.ais-Panel-header [dir="auto"]')).toEqual([
      ["Vendor", "en-x-test"],
      ["Color", null],
      ["Size", null],
      ["Price", "en-x-test"],
      ["Availability", "en-x-test"],
      ["Category", "en-x-test"],
      ["Care", null],
      ["Featured", null],
    ]);
    expect(
      langsOf(".ais-RefinementList-labelText").filter(([text]) => ["Summit", "In stock", "Yes"].includes(text ?? "")),
    ).toEqual([
      ["Summit", null],
      ["In stock", "en-x-test"],
      ["Yes", "en-x-test"],
    ]);
    expect(
      langsOf(".ais-ClearRefinements-button, .ts-results__toggle, .ts-results__sort > span, .ts-results__stats"),
    ).toEqual([
      ["Clear all", "en-x-test"],
      ["Filters", "en-x-test"],
      ["Sort by", "en-x-test"],
      ["1 result", "en-x-test"],
    ]);
    // the search page's sorts are all the app's own
    expect(document.querySelector(".ts-results__sort select")?.closest("[lang]")?.getAttribute("lang")).toBe(
      "en-x-test",
    );
  });

  it("marks the app's messages with its language", async () => {
    const english = testResultsPage().strings;
    const { client } = scriptedClient([ok, none, down]);
    await start({ searchClient: client, results: testResultsPage({ strings: { ...english, language: "en-x-test" } }) });
    await shown(".ts-results__card");
    type("zzz");
    await vi.waitFor(() =>
      expect(document.querySelector(".ts-results__empty")?.getAttribute("lang")).toBe("en-x-test"),
    );
    type("zz");
    await vi.waitFor(() => expect(notice()).toBe("Search is not available right now."));
    expect(document.querySelector(".ts-results__error")?.getAttribute("lang")).toBe("en-x-test");
  });

  // the shopper types in the page's language, not the locale file's
  it("marks the shopper's terms in a message with the page's language", async () => {
    document.documentElement.lang = "ja";
    try {
      const english = testResultsPage().strings;
      await start({
        searchClient: scriptedClient([none]).client,
        results: testResultsPage({ strings: { ...english, language: "en-x-test" } }),
      });
      await vi.waitFor(() => expect(document.querySelector(".ts-results__empty bdi")?.getAttribute("lang")).toBe("ja"));
    } finally {
      document.documentElement.removeAttribute("lang");
    }
  });

  it.each([
    ["the published facets", "app" as const],
    ["search & discovery's", "search_discovery" as const],
  ])("marks the show more button of %s with the app's language", async (_source, filterSource) => {
    const vendors = Array.from({ length: 12 }, (_value, index) => `Vendor ${String(index + 1).padStart(2, "0")}`);
    const twelveVendors: Reply = (requests) =>
      Promise.resolve(
        JSON.stringify({
          results: requests.map((request) => ({
            ...answer(request),
            facets: { ...answer(request).facets, vendor: Object.fromEntries(vendors.map((vendor) => [vendor, 1])) },
          })),
        }),
      );
    await start({
      searchClient: scriptedClient([twelveVendors]).client,
      results: testResultsPage({
        filter_source: filterSource,
        filters: [liquidList("Vendor", "filter.p.vendor", vendors)],
      }),
    });
    expect(await shown(".ais-RefinementList-showMore")).toContain("Show more");
    // instantsearch's own button holds the template's span, and search & discovery's list draws its own button
    const langs = [...document.querySelectorAll(".ais-RefinementList-showMore")].map(
      (button) => (button.querySelector("span") ?? button).closest("[lang]")?.getAttribute("lang") ?? null,
    );
    expect(langs.filter((lang) => lang !== "en")).toEqual([]);
  });

  // a collection page's sorts carry shopify's names in the page's language
  it("marks only the sort label on a collection page", async () => {
    window.history.replaceState({}, "", "/collections/jackets");
    const english = testResultsPage().strings;
    await start({
      results: testResultsPage({ collection: testCollection(), strings: { ...english, language: "en-x-test" } }),
    });
    await shown(".ts-results__card");
    expect(langsOf(".ts-results__sort > span")).toEqual([["Sort by", "en-x-test"]]);
    expect(document.querySelector(".ts-results__sort select")?.closest("[lang]")).toBeNull();
  });

  // search & discovery gives availability's values shopify's labels in the page's language, and a value it does not
  // list takes the app's own
  it("marks only the true or false values that show the app's own label", async () => {
    const english = testResultsPage().strings;
    await start({
      searchClient: scriptedClient([soldOutToo]).client,
      results: testResultsPage({
        filters: [liquidList("Disponibilité", "filter.v.availability", [["En stock", "1"]])],
        strings: { ...english, language: "en-x-test" },
      }),
    });
    await vi.waitFor(() =>
      expect(langsOf(".ais-RefinementList-labelText")).toEqual([
        ["En stock", null],
        ["Out of stock", "en-x-test"],
      ]),
    );
  });

  it("leaves search & discovery's labels in the page's language", async () => {
    const english = testResultsPage().strings;
    await start({
      results: testResultsPage({
        search_filters: [liquidList("Colour", "filter.v.option.color", ["Black"])],
        strings: { ...english, language: "en-x-test" },
      }),
    });
    expect(await shown('.ais-Panel-header [dir="auto"]')).toEqual(["Colour"]);
    expect(langsOf('.ais-Panel-header [dir="auto"]')).toEqual([["Colour", null]]);
  });

  // past 5,000 products shopify empties the store's list, and the first query's is the whole list
  it("lists the first query's filters on the search page when the store's list is empty", async () => {
    await start({
      results: testResultsPage({
        search_filters: [
          liquidList("Care", "filter.p.m.ts_populate.care", ["Wool, wash cold"]),
          liquidList("Colour", "filter.v.option.color", ["Black"]),
        ],
        metafield_filters: { "filter.p.m.ts_populate.care": CARE },
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Care", "Colour"]);
    expect(document.querySelector<HTMLElement>(".ts-results__aside")?.hidden).toBe(false);
  });

  it("keeps a filter only the store's list has, for a later query to find", async () => {
    const care = liquidList("Care", "filter.p.m.ts_populate.care", ["Wool, wash cold"]);
    const colour = liquidList("Colour", "filter.v.option.color", ["Black"]);
    const size = liquidList("Size", "filter.v.option.size", ["S"]);
    const featured: LiquidFilter = {
      label: "Featured",
      param_name: "filter.p.m.ts_populate.featured",
      type: "boolean",
      operator: "OR",
      presentation: null,
      values: [{ label: "No", value: "0", swatch: null }],
    };
    await start({
      searchClient: scriptedClient([withFeatured]).client,
      results: testResultsPage({
        filters: [care, colour, size],
        search_filters: [care, featured, colour],
        metafield_filters: { "filter.p.m.ts_populate.care": CARE, "filter.p.m.ts_populate.featured": FEATURED },
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Care", "Featured", "Colour", "Size"]);
  });

  // checked on the dev store on 2026-11-13, with a true or false metafield
  it("adds a filter only the first query's list has, as shopify leaves a true or false one out of the store's", async () => {
    const care = liquidList("Care", "filter.p.m.ts_populate.care", ["Wool, wash cold"]);
    const colour = liquidList("Colour", "filter.v.option.color", ["Black"]);
    const featured: LiquidFilter = {
      label: "Featured",
      param_name: "filter.p.m.ts_populate.featured",
      type: "boolean",
      operator: "OR",
      presentation: null,
      values: [{ label: "No", value: "0", swatch: null }],
    };
    await start({
      searchClient: scriptedClient([withFeatured]).client,
      results: testResultsPage({
        filters: [care, colour],
        search_filters: [care, featured, colour],
        metafield_filters: { "filter.p.m.ts_populate.care": CARE, "filter.p.m.ts_populate.featured": FEATURED },
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Care", "Featured", "Colour"]);
    expect(await valuesOf("Featured")).toEqual(["No 1", "Yes 3"]);
  });

  it("lists liquid's filters in its order under its labels, and leaves out one the index cannot serve", async () => {
    await start({
      results: testResultsPage({
        filters: [
          liquidList("Care", "filter.p.m.ts_populate.care", ["Wool, wash cold", "Cotton, wash cold"]),
          liquidList("Availability", "filter.v.availability", [
            ["In stock", "1"],
            ["Out of stock", "0"],
          ]),
          PRICE,
          liquidList("Fabric", "filter.p.m.ts_populate.fabric", ["gid://shopify/Metaobject/1"]),
          liquidList("Colour", "filter.v.option.color", ["Black", "Blue"]),
        ],
        metafield_filters: { "filter.p.m.ts_populate.care": CARE },
      }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Care", "Availability", "Price", "Colour"]);
  });

  // on the search page liquid lists the store's values, and typesense's are the query's
  it("keeps liquid's value order and labels with typesense's counts, a value only typesense finds after", async () => {
    await start({
      results: testResultsPage({
        filters: [
          liquidList("Colour", "filter.v.option.color", ["Blue"]),
          liquidList("Availability", "filter.v.availability", [
            ["In stock", "1"],
            ["Out of stock", "0"],
          ]),
        ],
      }),
    });
    expect(await valuesOf("Colour")).toEqual(["Blue 1", "Black 1"]);
    expect(await valuesOf("Availability")).toEqual(["In stock 1"]);
  });

  // instantsearch escapes a value that starts with a hyphen, which liquid gives as it is
  it("keeps liquid's label and order for a value that starts with a hyphen", async () => {
    await start({
      searchClient: scriptedClient([withTags]).client,
      results: testResultsPage({
        filters: [liquidList("Tags", "filter.p.tag", [["Clearance", "-sale"], "new"])],
      }),
    });
    expect(await valuesOf("Tags")).toEqual(["Clearance 1", "new 2"]);
  });

  it("shows the first ten values with a collection's empty ones counted, and the rest after show more", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    const colours = ["Black", "Blue", "Cyan", "Gold", "Grey", "Ivory", "Navy", "Olive", "Pink", "Plum", "Rose", "Teal"];
    await start({
      results: testResultsPage({
        collection: testCollection(),
        filters: [liquidList("Colour", "filter.v.option.color", colours)],
      }),
    });
    expect(await valuesOf("Colour")).toEqual(["Black 1", "Blue 1", ...colours.slice(2, 10).map((c) => `${c} 0`)]);
    const disabled = [...document.querySelectorAll<HTMLInputElement>(".ais-RefinementList-checkbox")].map(
      (input) => input.disabled,
    );
    expect(disabled).toEqual([false, false, ...colours.slice(2, 10).map(() => true)]);
    click(".ais-Panel-footer button");
    await vi.waitFor(async () => expect(await valuesOf("Colour")).toHaveLength(12));
    expect(document.querySelector(".ais-Panel-footer button")?.textContent?.trim()).toBe("Show less");
  });

  // typesense answers the most common values up to its limit, and a listed value past it may still have products
  it("shows no value as empty when typesense's answer may have left values out", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    await start({
      searchClient: scriptedClient([many]).client,
      results: testResultsPage({
        collection: testCollection(),
        empty_values: "show",
        filters: [liquidList("Vendor", "filter.p.vendor", ["Rare", "Brand 0"])],
      }),
    });
    expect((await valuesOf("Vendor")).slice(0, 2)).toEqual(["Brand 0 300", "Brand 1 299"]);
  });

  // instantsearch does not keep a picked value of an and list that no product has
  it("keeps a picked value of an and list checked when no product has it, as the shopper can take it off", async () => {
    window.history.replaceState({}, "", "/collections/coats?filter.p.tag=red&filter.p.tag=wool");
    await start({
      searchClient: scriptedClient([bare]).client,
      results: testResultsPage({
        collection: testCollection(),
        filters: [liquidList("Tags", "filter.p.tag", ["red", "wool"], "AND")],
      }),
    });
    await vi.waitFor(() => expect(document.querySelectorAll(".ais-RefinementList-checkbox")).toHaveLength(2));
    const boxes = [...document.querySelectorAll<HTMLInputElement>(".ais-RefinementList-checkbox")];
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  // a facet on an option field no indexed product has fails the whole search, as for an option only gift cards have
  it("leaves out an option filter for an option no indexed product has", async () => {
    const { client, seen } = scriptedClient([ok]);
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color", "Size"]));
    await start({
      searchClient: client,
      optionNames,
      results: testResultsPage({
        filters: [
          liquidList("Denominations", "filter.v.option.denominations", ["$10"]),
          liquidList("Colour", "filter.v.option.color", ["Black"]),
        ],
      }),
    });
    await shown(".ts-results__card");
    expect(optionNames).toHaveBeenCalledWith(expect.any(Number), null);
    const facets = seen.flat().flatMap((request) => request.params?.facets ?? []);
    expect(facets).toContain("options.color");
    expect(facets).not.toContain("options.denominations");
  });

  it("keeps every option filter when the index has more option names than it was asked for", async () => {
    const { client, seen } = scriptedClient([ok]);
    const names = Array.from({ length: 250 }, (_, i) => `Option ${i}`);
    await start({
      searchClient: client,
      optionNames: () => Promise.resolve(names),
      results: testResultsPage({ filters: [liquidList("Denominations", "filter.v.option.denominations", ["$10"])] }),
    });
    await shown(".ts-results__card");
    expect(seen.flat().flatMap((request) => request.params?.facets ?? [])).toContain("options.denominations");
  });

  it("keeps a picked value of an and list that liquid does not list checked when no product has it", async () => {
    window.history.replaceState({}, "", "/collections/coats?filter.p.tag=red&filter.p.tag=extra");
    await start({
      searchClient: scriptedClient([bare]).client,
      results: testResultsPage({
        collection: testCollection(),
        filters: [liquidList("Tags", "filter.p.tag", ["red"], "AND")],
      }),
    });
    await vi.waitFor(() => expect(document.querySelectorAll(".ais-RefinementList-checkbox")).toHaveLength(2));
    const boxes = [...document.querySelectorAll<HTMLInputElement>(".ais-RefinementList-checkbox")];
    expect(boxes.map((box) => [box.value, box.checked])).toEqual([
      ["red", true],
      ["extra", true],
    ]);
  });

  it("takes off a picked value of an and list that starts with a hyphen when the shopper unchecks it", async () => {
    window.history.replaceState({}, "", "/collections/coats?filter.p.tag=-sale&filter.p.tag=wool");
    await start({
      searchClient: scriptedClient([bare]).client,
      results: testResultsPage({
        collection: testCollection(),
        filters: [liquidList("Tags", "filter.p.tag", ["-sale", "wool"], "AND")],
      }),
    });
    await vi.waitFor(() => expect(document.querySelectorAll(".ais-RefinementList-checkbox")).toHaveLength(2));
    document.querySelector<HTMLElement>(".ais-RefinementList-checkbox")?.click();
    await vi.waitFor(() =>
      expect(new URLSearchParams(window.location.search).getAll("filter.p.tag")).toEqual(["wool"]),
    );
  });

  it("keeps the notice of a failed search when the shopper shows more values", async () => {
    window.history.replaceState({}, "", "/collections/coats");
    const colours = ["Black", "Blue", "Cyan", "Gold", "Grey", "Ivory", "Navy", "Olive", "Pink", "Plum", "Rose", "Teal"];
    const { client } = scriptedClient([ok, down]);
    await start({
      searchClient: client,
      results: testResultsPage({
        collection: testCollection(),
        filters: [liquidList("Colour", "filter.v.option.color", colours)],
      }),
    });
    await shown(".ts-results__card");
    document.querySelector<HTMLInputElement>('.ais-RefinementList-checkbox[value="Blue"]')?.click();
    await vi.waitFor(() => expect(notice()).toBe("Search is not available right now."));
    click(".ais-Panel-footer button");
    await vi.waitFor(() =>
      expect(document.querySelector(".ais-Panel-footer button")?.textContent?.trim()).toBe("Show less"),
    );
    expect(notice()).toBe("Search is not available right now.");
  });

  it("sends typesense a value that holds colons whole, as a metaobject's id is", async () => {
    const navy = "gid://shopify/TaxonomyValue/15";
    window.history.replaceState({}, "", `/search?q=jack&filter.v.t.shopify.color-pattern=${encodeURIComponent(navy)}`);
    const results = testResultsPage({
      filters: [liquidList("Color", "filter.v.t.shopify.color-pattern", [["Navy", navy]])],
      metafield_filters: {
        "filter.v.t.shopify.color-pattern": { field: "v.t.shopify.color-pattern.id", kind: "taxonomy", label: "Color" },
      },
    });
    const adapter = createAdapter(testConfig());
    const empty = {
      hits: [],
      facet_counts: [],
      found: 0,
      out_of: 0,
      page: 1,
      search_time_ms: 0,
      request_params: { collection_name: "s1_products", q: "jack", per_page: 24 },
    };
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [empty, empty],
    });
    await start({ searchClient: adapter.searchClient, keepColons: adapter.keepColons, results });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    expect(perform.mock.calls[0]?.[0].searches[0]?.filter_by).toContain(`v.t.shopify.color-pattern.id:=[\`${navy}\`]`);
  });

  it("sends typesense a metaobject's id whole when the app's own set refines it", async () => {
    const fabric = "gid://shopify/Metaobject/1";
    window.history.replaceState({}, "", `/search?q=jack&filter.p.m.ts_populate.fabric=${encodeURIComponent(fabric)}`);
    const results = testResultsPage({
      filter_source: "app",
      metafield_filters: {
        "filter.p.m.ts_populate.fabric": { field: "p.m.ts_populate.fabric.id", kind: "metaobject", label: "Fabric" },
      },
    });
    const adapter = createAdapter(testConfig());
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [counted(0), counted(0)],
    });
    await start({ searchClient: adapter.searchClient, keepColons: adapter.keepColons, results });
    await vi.waitFor(() => expect(perform).toHaveBeenCalled());
    expect(perform.mock.calls[0]?.[0].searches[0]?.filter_by).toContain(`p.m.ts_populate.fabric.id:=[\`${fabric}\`]`);
  });

  // typesense-instantsearch-adapter 3.0.2 drops the parent a facet value comes with
  it("names a metaobject's value by its parent in typesense's answer, as the index holds it", async () => {
    const perform = await withParents({ name: "Canvas" });
    expect(await valuesOf("Fabric")).toEqual(["Canvas 2"]);
    // a metaobject with no color shows as text
    expect(document.querySelectorAll(".ts-results__swatch")).toHaveLength(0);
    expect(perform.mock.calls[0]?.[0].searches[0]?.facet_return_parent).toContain(FABRIC.field);
  });

  it("shows a metaobject's value with the color its parent in typesense's answer holds", async () => {
    await withParents({ name: "Canvas", color: "#b5a27a" });
    await valuesOf("Fabric");
    const swatches = [...document.querySelectorAll<HTMLElement>(".ais-RefinementList-item .ts-results__swatch")];
    expect(swatches.map((swatch) => swatch.style.backgroundColor)).toEqual(["rgb(181, 162, 122)"]);
  });

  // liquid gives a value's swatch only when the filter's presentation is swatch. checked on the dev store on 2026-11-13
  it("shows each value liquid lists with the swatch color liquid gives it", async () => {
    await start({
      searchClient: scriptedClient([withColours]).client,
      results: testResultsPage({
        filters: [
          {
            label: "Color",
            param_name: "filter.v.t.shopify.color-pattern",
            type: "list",
            operator: "OR",
            presentation: "swatch",
            values: [{ label: "Navy", value: NAVY, swatch: { color: "#282099", image: null } }],
          },
        ],
        metafield_filters: {
          "filter.v.t.shopify.color-pattern": {
            field: "v.t.shopify.color-pattern.id",
            kind: "taxonomy",
            label: "Color",
          },
        },
      }),
    });
    expect(await valuesOf("Color")).toEqual(["Navy 3", `${RED} 1`]);
    // the index holds no color for a taxonomy value, and red's swatch stays empty
    const swatches = [...document.querySelectorAll<HTMLElement>(".ais-RefinementList-item .ts-results__swatch")];
    expect(swatches.map((swatch) => swatch.style.backgroundColor)).toEqual(["rgb(40, 32, 153)", ""]);
  });

  it("keeps liquid's swatch for a value it lists over the index's color", async () => {
    await start({
      searchClient: scriptedClient([withCanvas]).client,
      facetParent: () => ({ color: "#222222" }),
      results: fabricList({ color: "#111111", image: null }),
    });
    expect((await firstSwatch("Fabric"))?.style.backgroundColor).toBe("rgb(17, 17, 17)");
  });

  // dawn draws an empty swatch for a value with none, which keeps the labels in line
  it("draws an empty swatch for a value liquid lists without one, whatever the index holds", async () => {
    await start({
      searchClient: scriptedClient([withCanvas]).client,
      facetParent: () => ({ color: "#222222" }),
      results: fabricList(null),
    });
    const empty = await firstSwatch("Fabric");
    expect(empty?.classList.contains("ts-results__swatch--empty")).toBe(true);
    expect(empty?.style.backgroundColor).toBe("");
  });

  // no value on the dev store had one on 2026-11-13, and dawn draws the image in place of the color
  it("shows a value's swatch image in place of its color when liquid gives one", async () => {
    const image = "//shop.example.com/cdn/shop/files/canvas.png?v=1&width=64";
    await start({
      searchClient: scriptedClient([withColours]).client,
      results: testResultsPage({
        filters: [
          {
            label: "Color",
            param_name: "filter.v.t.shopify.color-pattern",
            type: "list",
            operator: "OR",
            presentation: "swatch",
            values: [{ label: "Navy", value: NAVY, swatch: { color: "#282099", image } }],
          },
        ],
        metafield_filters: {
          "filter.v.t.shopify.color-pattern": {
            field: "v.t.shopify.color-pattern.id",
            kind: "taxonomy",
            label: "Color",
          },
        },
      }),
    });
    await valuesOf("Color");
    const swatch = document.querySelector<HTMLElement>(".ais-RefinementList-item .ts-results__swatch");
    expect(swatch?.style.backgroundImage).toContain(image);
    expect(swatch?.style.backgroundColor).toBe("");
  });

  // search & discovery's empty values setting, checked on the dev store on 2026-11-13
  it.each([
    ["last", ["Black 1", "Blue 1", "Navy 0", "Teal 0"]],
    ["hide", ["Black 1", "Blue 1"]],
    ["show", ["Navy 0", "Black 1", "Teal 0", "Blue 1"]],
  ] as const)("places a collection's value no product has as the setting %s asks", async (setting, values) => {
    window.history.replaceState({}, "", "/collections/coats?filter.v.option.size=S");
    await start({
      results: testResultsPage({
        collection: testCollection(),
        empty_values: setting,
        filters: [liquidList("Colour", "filter.v.option.color", ["Navy", "Black", "Teal", "Blue"])],
      }),
    });
    expect(await valuesOf("Colour")).toEqual(values);
  });

  it("reads and writes shopify's parameter with liquid's value, and leaves out a value group", async () => {
    const group = "gid://shopify/FilterSettingGroup/173244784";
    window.history.replaceState(
      {},
      "",
      `/search?q=jack&filter.v.availability=1&filter.v.option.color=${encodeURIComponent(group)}`,
    );
    const { client, seen } = scriptedClient([ok]);
    await start({
      searchClient: client,
      results: testResultsPage({
        filters: [
          liquidList("Availability", "filter.v.availability", [
            ["In stock", "1"],
            ["Out of stock", "0"],
          ]),
          liquidList("Colour", "filter.v.option.color", [["Green", group], "Blue", "Black"]),
        ],
      }),
    });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.params?.facetFilters).toEqual([["inventory_available:true"]]);

    const blue = [...document.querySelectorAll(".ais-RefinementList-label")].find((label) =>
      label.textContent?.includes("Blue"),
    );
    blue?.querySelector("input")?.click();
    await vi.waitFor(() => expect(window.location.search).toContain("filter.v.option.color=Blue"));
    const params = new URLSearchParams(window.location.search);
    expect(params.getAll("filter.v.availability")).toEqual(["1"]);
    expect(params.getAll("filter.v.option.color")).toEqual(["Blue"]);
  });

  // search & discovery offers and on tag and list metafield filters
  it("combines a filter's values with and when its operator is and", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.tag=red&filter.p.tag=wool");
    const { client, seen } = scriptedClient([ok]);
    await start({
      searchClient: client,
      results: testResultsPage({ filters: [liquidList("Tags", "filter.p.tag", ["red", "wool"], "AND")] }),
    });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.params?.facetFilters).toEqual(["tags:red", "tags:wool"]);
  });

  // on /fr an option value is its french name, which the index does not hold. checked on the dev store on 2026-11-13
  it("shows an option's values under the index's names in another language, a translated one left out", async () => {
    window.history.replaceState({}, "", "/fr/collections/coats");
    await start({
      results: testResultsPage({
        collection: testCollection(),
        primary_locale: false,
        filters: [liquidList("Couleur", "filter.v.option.color", ["Sarcelle", "Black"])],
      }),
    });
    expect(await valuesOf("Couleur")).toEqual(["Black 1", "Blue 1"]);
  });

  it("leaves a url value of an option the index does not hold out of the search in another language", async () => {
    window.history.replaceState({}, "", "/fr/search?q=jack&filter.v.option.color=Sarcelle&filter.v.option.color=Black");
    const { client, seen } = scriptedClient([ok]);
    const held = vi.fn<ResultsContext["heldValues"]>(() =>
      Promise.resolve({ ok: true, held: new Map([["options.color", new Set(["Black"])]]) }),
    );
    await start({
      searchClient: client,
      heldValues: held,
      results: testResultsPage({
        primary_locale: false,
        filters: [liquidList("Couleur", "filter.v.option.color", ["Sarcelle", "Black"])],
      }),
    });
    await shown(".ts-results__card");
    expect(held).toHaveBeenCalledWith(new Map([["options.color", ["Sarcelle", "Black"]]]), "seo_hidden:false");
    expect(seen[0]?.[0]?.params?.facetFilters).toEqual([["options.color:Black"]]);
    // the url keeps only what the index holds, and the router reads it as it would any other
    expect(new URLSearchParams(window.location.search).getAll("filter.v.option.color")).toEqual(["Black"]);
  });

  it("leaves a url value of an option the index does not hold out of the app's own set in another language", async () => {
    window.history.replaceState({}, "", "/fr/search?q=jack&filter.v.option.color=Sarcelle&filter.v.option.color=Black");
    const held = vi.fn<ResultsContext["heldValues"]>(() =>
      Promise.resolve({ ok: true, held: new Map([["options.color", new Set(["Black"])]]) }),
    );
    await start({
      heldValues: held,
      results: testResultsPage({ filter_source: "app", primary_locale: false }),
    });
    await shown(".ts-results__card");
    expect(held).toHaveBeenCalledWith(new Map([["options.color", ["Sarcelle", "Black"]]]), "seo_hidden:false");
    expect(new URLSearchParams(window.location.search).getAll("filter.v.option.color")).toEqual(["Black"]);
  });

  it("keeps a url value only sold-out products have in another language when the app embed hides them", async () => {
    window.history.replaceState({}, "", "/fr/search?q=hat&filter.v.option.color=Navy");
    const { client, seen } = scriptedClient([ok]);
    // navy is on sold-out products only
    const held = vi.fn<ResultsContext["heldValues"]>((_, scope) =>
      Promise.resolve({
        ok: true,
        held: new Map([["options.color", new Set(scope?.includes("product_available") === true ? [] : ["Navy"])]]),
      }),
    );
    await start({
      searchClient: client,
      heldValues: held,
      page: testPage({ sold_out: "hide" }),
      results: testResultsPage({
        primary_locale: false,
        filters: [liquidList("Couleur", "filter.v.option.color", ["Navy"])],
      }),
    });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.params?.facetFilters).toEqual([["options.color:Navy"]]);
    expect(new URLSearchParams(window.location.search).getAll("filter.v.option.color")).toEqual(["Navy"]);
  });

  it("asks the index for no values in the store's own language", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.v.option.color=Black");
    const held = vi.fn<ResultsContext["heldValues"]>(() => Promise.resolve({ ok: true, held: new Map() }));
    await start({
      heldValues: held,
      results: testResultsPage({ filters: [liquidList("Colour", "filter.v.option.color", ["Black"])] }),
    });
    await shown(".ts-results__card");
    expect(held).not.toHaveBeenCalled();
  });
});

// typesense's answer to a search that asks only how many products match
const counted = (found: number) => ({
  hits: [],
  facet_counts: [],
  found,
  out_of: 2,
  page: 1,
  search_time_ms: 0,
  request_params: { collection_name: "s1_products", q: "*", per_page: 0 },
});

describe("held values", () => {
  // a product's list field holds other values too, which a facet would count first
  it("asks typesense about each wanted value on its own and keeps those some product holds", async () => {
    const adapter = createAdapter(testConfig(), []);
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [counted(0), counted(3)],
    });
    const held = await heldValues(
      adapter.typesenseClient,
      testConfig(),
      new Map([["p.m.custom.care", ["Sarcelle", "Wool"]]]),
      "seo_hidden:false",
    );
    expect(perform.mock.calls[0]?.[0].searches.map((search) => search.filter_by)).toEqual([
      "seo_hidden:false && p.m.custom.care:=[`Sarcelle`]",
      "seo_hidden:false && p.m.custom.care:=[`Wool`]",
    ]);
    expect(held).toEqual({ ok: true, held: new Map([["p.m.custom.care", new Set(["Wool"])]]) });
  });

  // typesense takes 50 searches in one request, and a backtick would end the value in a filter
  it("asks about at most 50 values and none with a backtick, which count as not held", async () => {
    const adapter = createAdapter(testConfig(), []);
    const perform = vi
      .spyOn(adapter.typesenseClient.multiSearch, "perform")
      .mockImplementation(({ searches }) => Promise.resolve({ results: searches.map(() => counted(1)) }));
    const values = ["a`b", ...Array.from({ length: 60 }, (_, i) => `v${i}`)];
    const held = await heldValues(adapter.typesenseClient, testConfig(), new Map([["tags", values]]), null);
    expect(perform.mock.calls[0]?.[0].searches).toHaveLength(50);
    expect(held).toEqual({ ok: true, held: new Map([["tags", new Set(values.slice(1, 51))]]) });
  });

  it("asks typesense nothing when every wanted value is left unasked", async () => {
    const adapter = createAdapter(testConfig(), []);
    const perform = vi.spyOn(adapter.typesenseClient.multiSearch, "perform");
    const held = await heldValues(adapter.typesenseClient, testConfig(), new Map([["tags", ["a`b"]]]), null);
    expect(perform).not.toHaveBeenCalled();
    expect(held).toEqual({ ok: true, held: new Map() });
  });

  it("answers a failure when typesense cannot be reached", async () => {
    const adapter = createAdapter(testConfig(), []);
    vi.spyOn(adapter.typesenseClient.multiSearch, "perform").mockRejectedValue(new Error("Network Error"));
    const held = await heldValues(adapter.typesenseClient, testConfig(), new Map([["options.color", ["Teal"]]]), null);
    expect(held.ok).toBe(false);
  });
});

describe("collection page", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/collections/coats");
  });

  it("shows the collection's products in its default order, seo.hidden ones included, with no search box", async () => {
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, results: onCollection() });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.map((request) => request.params?.filters)).toEqual(requests.map(() => "collection_ids:=[501]"));
    expect(requests.map((request) => request.indexName)).toEqual(
      requests.map(() => "s1_products/sort/best_selling_rank:asc,product_created_at:desc"),
    );
    expect(document.querySelector(".ais-SearchBox")).toBeNull();
  });

  // shopify's collection pages keep sold-out products in their order, checked on the dev store on 2026-11-13
  it("keeps sold-out products in the collection whatever the app embed says", async () => {
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, results: onCollection(), page: testPage({ sold_out: "hide" }) });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.map((request) => [request.indexName, request.params?.filters])).toEqual(
      requests.map(() => ["s1_products/sort/best_selling_rank:asc,product_created_at:desc", "collection_ids:=[501]"]),
    );
  });

  it("offers the theme's sort options by shopify's names, without a manual order the index lacks", async () => {
    await start({ results: onCollection() });
    await shown(".ts-results__card");
    expect(sortOptions()).toEqual([
      "Most relevant",
      "Best selling",
      "Alphabetically, A-Z",
      "Price, low to high",
      "Price, high to low",
      "Date, new to old",
    ]);
  });

  // both follow the best-selling rank, and instantsearch tells sort options apart by their index
  it("keeps best selling chosen apart from most relevant", async () => {
    window.history.replaceState({}, "", "/collections/coats?sort_by=best-selling");
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, results: onCollection(testCollection({ default_sort_by: "most-relevant" })) });
    await shown(".ts-results__card");
    const select = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
    expect(select?.selectedOptions[0]?.textContent?.trim()).toBe("Best selling");
    expect(seen[0]?.[0]?.indexName).toBe("s1_products/sort/best_selling_rank:asc,product_created_at:desc");
  });

  it("offers and starts in the manual order of a collection sorted manually", async () => {
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, results: onCollection(testCollection({ default_sort_by: "manual" })) });
    await shown(".ts-results__card");
    expect(sortOptions()[0]).toBe("Featured");
    expect(seen[0]?.[0]?.indexName).toBe("s1_products/sort/collection_positions.501:asc");
  });

  it("sorts as shopify's url asks and writes another choice back to it", async () => {
    window.history.replaceState({}, "", "/collections/coats?sort_by=price-ascending");
    const { client, seen } = scriptedClient([ok]);
    await start({ searchClient: client, results: onCollection() });
    await shown(".ts-results__card");
    expect(seen[0]?.[0]?.indexName).toBe("s1_products/sort/variants_min_price:asc,product_created_at:asc");
    const select = document.querySelector<HTMLSelectElement>(".ais-SortBy-select");
    if (select === null) {
      throw new Error("no sort select");
    }
    select.value = "s1_products/sort/product_created_at:desc";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("sort_by")).toBe("created-descending"),
    );
  });

  it("lists the options of the collection's products", async () => {
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color"]));
    await start({ optionNames, results: { ...onCollection(), filter_source: "app" } });
    expect(optionNames).toHaveBeenCalledWith(OPTION_LISTS, "collection_ids:=[501]");
  });

  it("says when no product is found", async () => {
    await start({ searchClient: scriptedClient([none]).client, results: onCollection() });
    expect(await shown(".ts-results__empty")).toEqual(["No products found"]);
  });

  it("shows the whole catalog on the collection of all products, which has no id", async () => {
    window.history.replaceState({}, "", "/collections/all");
    const { client, seen } = scriptedClient([ok]);
    const optionNames = vi.fn<ResultsContext["optionNames"]>(() => Promise.resolve(["Color"]));
    await start({
      searchClient: client,
      optionNames,
      results: {
        ...onCollection(testCollection({ id: null, default_sort_by: "title-ascending" })),
        filter_source: "app",
      },
    });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.map((request) => request.params?.filters)).toEqual(requests.map(() => undefined));
    expect(seen[0]?.[0]?.indexName).toBe("s1_products/sort/title:asc,product_created_at:asc");
    expect(optionNames).toHaveBeenCalledWith(OPTION_LISTS, null);
    expect(sortOptions()).not.toContain("Featured");
  });

  it("shows the collection's description when the theme drew it in the section it hides", async () => {
    themePage("<h1>Coats</h1>", `<div class="rte">${DESCRIPTION}</div><a href="/products/a">A</a>`);
    await start({ results: onCollection(testCollection({ description: DESCRIPTION })) });
    await shown(".ts-results__card");
    const description = document.querySelector(".ts-results__description");
    expect(description?.textContent).toBe("Warm wool coats.");
    expect(description?.querySelector("em")?.textContent).toBe("wool");
  });

  it("leaves the description to the theme where it shows it", async () => {
    themePage(`<h1>Coats</h1>${DESCRIPTION}`, '<a href="/products/a">A</a>');
    await start({ results: onCollection(testCollection({ description: DESCRIPTION })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description")).toBeNull();
  });

  it("finds the description when a style sits between its paragraphs", async () => {
    const styled = "<p>Warm wool coats.</p><style>.lined { color: red }</style><p>Lined.</p>";
    themePage("<h1>Coats</h1>", `<div class="rte">${styled}</div><a href="/products/a">A</a>`);
    await start({ results: onCollection(testCollection({ description: styled })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description p")?.textContent).toBe("Warm wool coats.");
  });

  // an empty collection, whose grid holds the description and nothing else
  it("finds the description in a grid that holds nothing else", async () => {
    document.body.innerHTML = `
      <style id="${HIDE_ELEMENT_ID}">.grid { display: none !important; }</style>
      <main><div class="grid"><div class="rte">${DESCRIPTION}</div></div></main>`;
    await start({ results: onCollection(testCollection({ description: DESCRIPTION })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description")?.textContent).toBe("Warm wool coats.");
  });

  it("takes no script's text for the description", async () => {
    themePage(
      "<h1>Coats</h1>",
      '<div><script type="text/template">Warm wool coats.</script></div><a href="/products/a">A</a>',
    );
    await start({ results: onCollection(testCollection({ description: DESCRIPTION })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description")).toBeNull();
  });

  it("takes no product's words for the description", async () => {
    themePage("<h1>Coats</h1>", '<a href="/products/a">Warm wool coats. Now 20% off</a>');
    await start({ results: onCollection(testCollection({ description: DESCRIPTION })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description")).toBeNull();
  });

  it("shows no second description when a badge in the hidden grid reads the same", async () => {
    themePage("<h1>Sale</h1><p>Sale</p>", '<a href="/products/a"><span class="badge">Sale</span></a>');
    await start({ results: onCollection(testCollection({ description: "<p>Sale</p>" })) });
    await shown(".ts-results__card");
    expect(document.querySelector(".ts-results__description")).toBeNull();
  });

  it("shows the theme's results for a default order it cannot sort by", async () => {
    const { client, seen } = scriptedClient([ok]);
    const { fail } = await start({
      searchClient: client,
      results: onCollection(testCollection({ default_sort_by: "relevance" })),
    });
    expect(fail).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(0);
  });
});
