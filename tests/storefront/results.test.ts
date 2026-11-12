import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdapter } from "../../packages/storefront/src/instantsearch/adapter";
import { startResults, type ResultsContext } from "../../packages/storefront/src/instantsearch/results";
import { testConfig, testPage, testResultsPage } from "./support";

interface Request {
  readonly indexName: string;
  readonly params?: { readonly query?: string; readonly facetFilters?: unknown; readonly filters?: string };
}

const jacket = {
  objectID: "21",
  id: "21",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  price: 99.5,
  variants_min_price: 99.5,
  variants_max_price: 120,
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
  },
  facets_stats: { price: { min: 99.5, max: 120, avg: 110, sum: 219.5 } },
});

type Reply = (requests: ReadonlyArray<Request>) => Promise<string>;

const ok: Reply = (requests) => Promise.resolve(JSON.stringify({ results: requests.map(answer) }));
const paged: Reply = (requests) =>
  Promise.resolve(JSON.stringify({ results: requests.map((request) => ({ ...answer(request), nbPages: 3 })) }));
const down: Reply = () => Promise.reject(new Error("Network Error"));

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
  started = await startResults({
    root,
    page: testPage(),
    results: testResultsPage(),
    searchClient: scriptedClient([ok]).client,
    optionNames: () => Promise.resolve(["Color", "Size"]),
    fail,
    ...context,
  });
  return { root, fail };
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

describe("results page", () => {
  it("shows the products as cards with their links, highlighted titles and prices", async () => {
    await start();
    expect(await shown(".ts-results__price")).toEqual(["$99.50 – $120.00"]);
    const card = document.querySelector<HTMLAnchorElement>(".ts-results__card");
    expect(card?.getAttribute("href")).toBe("/products/alpine-jacket");
    expect(card?.querySelector("mark")?.textContent).toBe("Jack");
    expect(card?.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.shopify.com/s/files/1/jacket.jpg?v=1&width=600",
    );
    expect(document.querySelector(".ts-results__stats")?.textContent?.trim()).toBe("1 result");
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

  it("lists the filters in the published order, an option's titled with its name", async () => {
    await start();
    expect(await shown(".ais-Panel-header")).toEqual(["Vendor", "Color", "Size", "Price"]);
    // the slider moves in whole units of the shop's currency
    expect(await shown(".ais-Panel-footer")).toEqual(["$99.00 – $120.00"]);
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
    await start({ searchClient: client });
    await shown(".ts-results__card");
    const requests = seen.flat();
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.map((request) => request.params?.filters)).toEqual(requests.map(() => "seo_hidden:false"));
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

  it("shows the theme's results when the first search fails", async () => {
    const { client, seen } = scriptedClient([down]);
    const { fail } = await start({ searchClient: client });
    await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
    expect(seen).toHaveLength(1);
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

  it("counts the refinements on the button that opens the filters", async () => {
    window.history.replaceState({}, "", "/search?q=jack&filter.p.vendor=Summit&filter.v.price.lte=110");
    await start();
    await vi.waitFor(() => expect(document.querySelector(".ts-results__toggle")?.textContent).toBe("Filters (2)"));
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
      results: testResultsPage({ facets: [{ source: "field", name: "vendor", type: "disjunctive" }] }),
    });
    expect(await shown(".ais-Panel-header")).toEqual(["Vendor"]);
    expect(optionNames).not.toHaveBeenCalled();
  });
});
