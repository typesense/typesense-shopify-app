import type {
  StorefrontArticle,
  StorefrontCollection,
  StorefrontPage,
  StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { attachAutocomplete, DEBOUNCE_MS, type Search } from "../../packages/storefront/src/autocomplete";
import type { Page } from "../../packages/storefront/src/page";
import { priceSource } from "../../packages/storefront/src/prices";
import { SearchFailed, type Results, type SearchOutcome } from "../../packages/storefront/src/search";
import { germany, heldPrices, priceNode, testConfig, testPage } from "./support";

// jsdom has no popovers. an open one is marked for the tests to see
const OPEN = "data-test-popover-open";

// as a browser does, a popover out of the page can't open
function showPopover(this: HTMLElement): void {
  if (!this.isConnected) {
    throw new DOMException("the popover is not in the page", "InvalidStateError");
  }
  this.setAttribute(OPEN, "");
}

function hidePopover(this: HTMLElement): void {
  this.removeAttribute(OPEN);
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.showPopover = showPopover;
  HTMLElement.prototype.hidePopover = hidePopover;
});

// a theme reacts to the input on the input itself, on an ancestor or on the document, as dawn and horizon do
const listenLikeATheme = () => {
  const heard: Array<string> = [];
  const controller = new AbortController();
  const { signal } = controller;
  const record = (where: string) => (event: Event) =>
    heard.push(`${where} ${event.type}${event instanceof KeyboardEvent ? ` ${event.key}` : ""}`);
  const input = document.querySelector("input");
  const ancestor = document.querySelector(".theme-search");
  for (const type of ["input", "focus", "keydown", "keyup"]) {
    input?.addEventListener(type, record("input"), { signal });
    ancestor?.addEventListener(type, record("ancestor"), { signal, capture: type === "focus" });
    document.addEventListener(type, record("document"), { signal, capture: type === "focus" });
  }
  return { heard, stop: () => controller.abort() };
};

const product = (overrides: Partial<StorefrontProduct> = {}): StorefrontProduct => ({
  id: "11",
  handle: "alpine-jacket",
  title: "Alpine Jacket",
  vendor: "Summit",
  product_available: true,
  product_type: "Jackets",
  price: 120,
  variants_min_price: 120,
  variants_max_price: 120,
  product_image: "https://cdn.shopify.com/s/files/1/jacket.jpg?v=1",
  ...overrides,
});

const collection: StorefrontCollection = { id: "7", handle: "jackets", title: "Jackets" };

const jacketCare: StorefrontPage = { id: "5", handle: "jacket-care", title: "Jacket care" };

const testingJackets: StorefrontArticle = {
  id: "3",
  handle: "how-we-test-our-jackets",
  title: "How we test our jackets",
  blog: { handle: "journal" },
};

const pagesAndPosts = {
  pages: [{ document: jacketCare, title: "<mark>Jack</mark>et care" }],
  articles: [{ document: testingJackets, title: "How we test our <mark>jack</mark>ets" }],
};

const results = (overrides: Partial<Results> = {}): Results => ({
  products: [{ document: product(), title: "Alpine <mark>Jack</mark>et" }],
  collections: [{ document: collection, title: "<mark>Jack</mark>ets" }],
  pages: [],
  articles: [],
  ...overrides,
});

interface PendingSearch {
  readonly q: string;
  readonly signal: AbortSignal;
  readonly answer: (outcome: SearchOutcome) => Promise<void>;
}

const unset = () => undefined;

// each search waits for the test to answer it
const scriptedSearch = () => {
  const pending: Array<PendingSearch> = [];
  const search: Search = (q, signal) =>
    new Promise((resolve) => {
      pending.push({
        q,
        signal,
        answer: async (outcome) => {
          resolve(outcome);
          await vi.advanceTimersByTimeAsync(0);
        },
      });
    });
  return { search, pending };
};

const ok = (value: Results = results()): SearchOutcome => ({ ok: true, results: value });

// panel puts the theme's own suggestions panel on the page, named by the input's aria-controls as horizon does
const mount = ({
  page = testPage(),
  panel,
  controls = "predictive-search-results",
}: { page?: Page; panel?: "shown" | "hidden"; controls?: string } = {}) => {
  const ariaControls = panel === undefined ? "" : ` aria-controls="${controls}"`;
  document.body.innerHTML = `
    <div class="theme-search">
      <form action="/search" method="get" role="search">
        <div class="field">
          <input type="search" name="q" id="Search-In-Modal" aria-owns="predictive-search-results"${ariaControls}>
          <input type="hidden" name="options[prefix]" value="last">
          <button type="reset">Clear</button>
        </div>
        <div class="theme-panel"${panel === "hidden" ? ' style="display: none"' : ""}>
          <div id="search-status" role="status"></div>
          <div id="predictive-search-results" role="listbox">recently viewed</div>
        </div>
      </form>
    </div>`;
  const input = document.querySelector("input");
  if (!(input instanceof HTMLInputElement)) {
    throw new Error("no input");
  }
  const scripted = scriptedSearch();
  attachAutocomplete(input, {
    page,
    moneyFormat: page.money_format,
    search: scripted.search,
    prices: priceSource(page),
  });
  const listbox = document.getElementById(input.getAttribute("aria-controls") ?? "");
  if (listbox === null) {
    throw new Error("no listbox");
  }
  const type = async (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = (name: string) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  };
  const options = () => [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
  const open = async (value = "jack", outcome = ok()) => {
    await type(value);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await scripted.pending.at(-1)?.answer(outcome);
  };
  return { input, listbox, type, key, options, open, ...scripted };
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("searching", () => {
  it("searches once the typing pauses, for what was typed last", async () => {
    const { type, pending } = mount();
    await type("j");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
    await type("ja");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
    expect(pending).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.map((search) => search.q)).toEqual(["ja"]);
  });

  it("searches the trimmed terms once they reach the minimum length", async () => {
    const page = testPage({
      config: testConfig({
        autocomplete: { min_chars: 3, hits_per_page: { products: 6, collections: 3, pages: 2, articles: 2 } },
      }),
    });
    const { type, pending } = mount({ page });
    await type(" ja ");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(pending).toHaveLength(0);
    await type(" jac ");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(pending.map((search) => search.q)).toEqual(["jac"]);
  });

  it("aborts a search as soon as the terms change and never shows its answer", async () => {
    const { type, listbox, pending } = mount();
    await type("ja");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await type("jack");
    expect(pending[0]?.signal.aborted).toBe(true);
    await pending[0]?.answer(ok(results({ collections: [] })));
    expect(listbox.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await pending[1]?.answer(ok());
    expect(listbox.hidden).toBe(false);
    expect(listbox.textContent).toContain("Jackets");
  });

  it("closes and stays closed when the input is cleared during a search", async () => {
    const { type, open, listbox, pending } = mount();
    await open();
    await type("jacke");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await type("");
    expect(listbox.hidden).toBe(true);
    await pending[1]?.answer(ok());
    expect(listbox.hidden).toBe(true);
  });

  it("closes instead of keeping old results when a search fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(unset);
    const { open, input, listbox } = mount();
    await open();
    await open("jacket", { ok: false, error: new SearchFailed("typesense answered 503") });
    expect(listbox.hidden).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(error).toHaveBeenCalledOnce();
  });

  it("keeps typing and focus from the theme's own listeners", async () => {
    const { input, type, pending } = mount();
    const theme = listenLikeATheme();
    await type("jack");
    input.dispatchEvent(new FocusEvent("focus"));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    theme.stop();
    expect(theme.heard).toEqual([]);
    expect(pending.map((search) => search.q)).toEqual(["jack"]);
  });
});

describe("results", () => {
  it("lists collections, products, pages and blog posts, then the full search", async () => {
    const { open, options, listbox } = mount();
    await open("jack", ok(results(pagesAndPosts)));
    expect([...listbox.querySelectorAll(".ts-autocomplete__heading")].map((h) => h.textContent)).toEqual([
      "Collections",
      "Products",
      "Pages",
      "Blog posts",
    ]);
    expect(options().map((option) => option.getAttribute("href"))).toEqual([
      "/collections/jackets",
      "/products/alpine-jacket",
      "/pages/jacket-care",
      "/blogs/journal/how-we-test-our-jackets",
      "http://localhost:3000/search?q=jack&options%5Bprefix%5D=last",
    ]);
    expect(options().map((option) => option.querySelector("mark")?.textContent ?? null)).toEqual([
      "Jack",
      "Jack",
      "Jack",
      "jack",
      null,
    ]);
    expect(options().at(-1)?.textContent).toBe("See all results for “jack”");
    // the main color paints the text, not the row's line or its selected background
    expect(options().at(-1)?.querySelector(".ts-autocomplete__all-text")?.textContent).toBe(
      "See all results for “jack”",
    );
  });

  it("links under the locale's root", async () => {
    const { open, options } = mount({ page: testPage({ root_url: "/fr" }) });
    await open("jack", ok(results(pagesAndPosts)));
    expect(
      options()
        .map((option) => option.getAttribute("href"))
        .slice(0, 4),
    ).toEqual([
      "/fr/collections/jackets",
      "/fr/products/alpine-jacket",
      "/fr/pages/jacket-care",
      "/fr/blogs/journal/how-we-test-our-jackets",
    ]);
  });

  it("lists the pages or the blog posts that matched when nothing else did", async () => {
    const { open, listbox } = mount();
    const headings = () => [...listbox.querySelectorAll(".ts-autocomplete__heading")].map((h) => h.textContent);
    await open("care", ok(results({ products: [], collections: [], pages: pagesAndPosts.pages })));
    expect(headings()).toEqual(["Pages"]);
    expect(listbox.querySelector(".ts-autocomplete__empty")).toBeNull();
    await open("test", ok(results({ products: [], collections: [], articles: pagesAndPosts.articles })));
    expect(headings()).toEqual(["Blog posts"]);
    expect(listbox.querySelector(".ts-autocomplete__empty")).toBeNull();
  });

  it("shows a product's image, highlighted title, vendor and price", async () => {
    const { open, options } = mount();
    await open();
    const option = options()[1];
    expect(option?.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.shopify.com/s/files/1/jacket.jpg?v=1&width=120",
    );
    expect(option?.querySelector(".ts-autocomplete__title")?.innerHTML).toBe("Alpine <mark>Jack</mark>et");
    expect(option?.querySelector(".ts-autocomplete__vendor")?.textContent).toBe("Summit");
    expect(option?.querySelector(".ts-autocomplete__price")?.textContent).toBe("$120.00");
  });

  // the index holds the store's default language, often english on a right to left storefront, where "3-pack socks"
  // would read "pack socks-3"
  it("runs titles and vendors in their own words' direction", async () => {
    const { open, options } = mount();
    await open();
    expect(
      options()
        .slice(0, 2)
        .map((option) => option.querySelector('.ts-autocomplete__title[dir="auto"]')?.textContent),
    ).toEqual(["Jackets", "Alpine Jacket"]);
    expect(options()[1]?.querySelector('.ts-autocomplete__vendor[dir="auto"]')?.textContent).toBe("Summit");
  });

  it("shows the price range of a product whose variants differ, and a free product's price", async () => {
    const { open, options } = mount();
    await open(
      "jack",
      ok(
        results({
          collections: [],
          products: [
            { document: product({ variants_min_price: 99.5, variants_max_price: 135 }), title: "Alpine Jacket" },
            {
              document: product({ id: "12", handle: "free", price: 0, variants_min_price: 0, variants_max_price: 0 }),
              title: "Free",
            },
          ],
        }),
      ),
    );
    expect(options().map((option) => option.querySelector(".ts-autocomplete__price")?.textContent)).toEqual([
      "$99.50 – $135.00",
      "$0.00",
      undefined,
    ]);
    // as horizon writes its prices, which keeps a range's low end first on a right to left page
    expect(options().map((option) => option.querySelector(".ts-autocomplete__price > bdi")?.textContent)).toEqual([
      "$99.50 – $135.00",
      "$0.00",
      undefined,
    ]);
  });

  // the index holds the store's prices, in its own currency
  it("leaves a price blank until the storefront api gives the shopper's, in another currency", async () => {
    const asked = heldPrices();
    const { open, options } = mount({ page: germany() });
    await open(
      "jack",
      ok(
        results({
          collections: [],
          products: [
            { document: product({ variants_min_price: 66, variants_max_price: 176 }), title: "Alpine Jacket" },
          ],
        }),
      ),
    );
    const price = () => options()[0]?.querySelector(".ts-autocomplete__price > bdi")?.textContent;
    expect(price()).toBe("");
    expect(asked.map((request) => request.variables)).toEqual([
      { ids: ["gid://shopify/ProductVariant/11"], country: "DE" },
    ]);
    asked[0]?.answer({ data: { nodes: [priceNode("19.5", "19.5", "162.95")] } });
    await vi.waitFor(() => expect(price()).toBe("€19,50 – €162,95"));
  });

  // the second list waits for the first list's request and asks for the rest itself
  it("shows a price the earlier list's request brings when the later list's own request fails", async () => {
    const asked = heldPrices();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { open, options } = mount({ page: germany() });
    const jacket = { document: product(), title: "Alpine Jacket" };
    const hat = { document: product({ id: "12", handle: "felt-hat", title: "Felt Hat" }), title: "Felt Hat" };
    await open("jack", ok(results({ collections: [], products: [jacket] })));
    await open("jacke", ok(results({ collections: [], products: [jacket, hat] })));
    expect(asked.map((request) => request.variables)).toEqual([
      { ids: ["gid://shopify/ProductVariant/11"], country: "DE" },
      { ids: ["gid://shopify/ProductVariant/12"], country: "DE" },
    ]);
    asked[1]?.answer({ errors: [{ message: "Throttled" }] });
    asked[0]?.answer({ data: { nodes: [priceNode("89.5")] } });
    await vi.waitFor(() =>
      expect(options()[0]?.querySelector(".ts-autocomplete__price > bdi")?.textContent).toBe("€89,50"),
    );
    expect(options()[1]?.querySelector(".ts-autocomplete__price > bdi")?.textContent).toBe("");
  });

  it("leaves a price blank when the storefront api fails, in another currency", async () => {
    const asked = heldPrices();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { open, options } = mount({ page: germany() });
    await open();
    asked[0]?.answer({ errors: [{ message: "Online Store channel is locked." }] }, 400);
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(options()[1]?.querySelector(".ts-autocomplete__price > bdi")?.textContent).toBe("");
  });

  it("links and prices a variant when products are not grouped", async () => {
    const page = testPage({ config: testConfig({ show_products: false }) });
    const { open, options } = mount({ page });
    await open(
      "jack",
      ok(
        results({
          collections: [],
          products: [
            {
              document: product({ price: 130, variants_max_price: 135, image: "https://cdn.shopify.com/v.jpg" }),
              title: "Alpine Jacket",
            },
          ],
        }),
      ),
    );
    const option = options()[0];
    expect(option?.getAttribute("href")).toBe("/products/alpine-jacket?variant=11");
    expect(option?.querySelector(".ts-autocomplete__price")?.textContent).toBe("$130.00");
    expect(option?.querySelector("img")?.getAttribute("src")).toBe("https://cdn.shopify.com/v.jpg?width=120");
  });

  it("shows markup in a title as text", async () => {
    const { open, listbox } = mount();
    await open(
      "img",
      ok(
        results({
          collections: [],
          products: [{ document: product(), title: '<img src=x onerror="alert(1)"> <mark>Hat</mark>' }],
        }),
      ),
    );
    expect(listbox.querySelector("img[onerror]")).toBeNull();
    expect(listbox.querySelector(".ts-autocomplete__title")?.textContent).toBe('<img src=x onerror="alert(1)"> Hat');
  });

  it("says when nothing matched", async () => {
    const { open, options, listbox } = mount();
    await open("zzz", ok(results({ products: [], collections: [] })));
    expect(listbox.hidden).toBe(false);
    expect(listbox.textContent).toBe("No results for “zzz”");
    expect(options().map((option) => option.getAttribute("aria-disabled"))).toEqual(["true"]);
  });

  // the locale file's text may not be in the page's language, and the titles are the store's words
  it("marks its own text with the text's language and leaves the store's words alone", async () => {
    const { open, listbox } = mount({ page: testPage({ strings: { ...testPage().strings, language: "en-x-test" } }) });
    await open();
    const langOf = (selector: string) =>
      [...listbox.querySelectorAll(selector)].map((node) => node.closest("[lang]")?.getAttribute("lang") ?? null);
    expect(langOf(".ts-autocomplete__heading")).toEqual(["en-x-test", "en-x-test"]);
    expect(langOf(".ts-autocomplete__all-text")).toEqual(["en-x-test"]);
    expect(langOf(".ts-autocomplete__title")).toEqual([null, null]);
    await open("zzz", ok(results({ products: [], collections: [] })));
    expect(langOf(".ts-autocomplete__empty")).toEqual(["en-x-test"]);
  });

  // the shopper types in the page's language, not the locale file's
  it("marks the shopper's terms with the page's language", async () => {
    document.documentElement.lang = "ja";
    try {
      const { open, listbox } = mount({
        page: testPage({ strings: { ...testPage().strings, language: "en-x-test" } }),
      });
      await open("東京");
      expect(listbox.querySelector(".ts-autocomplete__all-text bdi")?.getAttribute("lang")).toBe("ja");
      await open("zzz", ok(results({ products: [], collections: [] })));
      expect(listbox.querySelector(".ts-autocomplete__empty bdi")?.getAttribute("lang")).toBe("ja");
    } finally {
      document.documentElement.removeAttribute("lang");
    }
  });

  // on a right to left page the quotes around english terms would move to the sentence's other end
  it("runs the sentences that hold the terms in their own words' direction", async () => {
    const { open, listbox } = mount();
    await open();
    expect(listbox.querySelector('.ts-autocomplete__all-text[dir="auto"]')?.textContent).toBe(
      "See all results for “jack”",
    );
    // the terms keep their own direction, and a sentence that starts with them takes its direction from its words
    expect(listbox.querySelector(".ts-autocomplete__all-text > bdi")?.textContent).toBe("jack");
    await open("zzz", ok(results({ products: [], collections: [] })));
    expect(listbox.querySelector('.ts-autocomplete__empty[dir="auto"]')?.textContent).toBe("No results for “zzz”");
    expect(listbox.querySelector(".ts-autocomplete__empty > bdi")?.textContent).toBe("zzz");
  });
});

describe("accessibility and keys", () => {
  it("makes the input a combobox that controls the listbox", async () => {
    const { input, listbox, open } = mount();
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.hasAttribute("aria-owns")).toBe(false);
    expect(listbox.getAttribute("role")).toBe("listbox");
    expect(listbox.getAttribute("aria-label")).toBe("Search suggestions");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    await open();
    expect(input.getAttribute("aria-expanded")).toBe("true");
  });

  it("moves the active option with the arrow keys and stops at both ends", async () => {
    const { input, key, open, options } = mount();
    await open();
    const selected = () => options().map((option) => option.getAttribute("aria-selected"));
    expect(key("ArrowDown").defaultPrevented).toBe(true);
    expect(selected()).toEqual(["true", "false", "false"]);
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    key("ArrowDown");
    key("ArrowDown");
    key("ArrowDown");
    expect(selected()).toEqual(["false", "false", "true"]);
    key("ArrowUp");
    key("ArrowUp");
    expect(key("ArrowUp").defaultPrevented).toBe(true);
    expect(selected()).toEqual(["false", "false", "false"]);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    key("ArrowUp");
    key("ArrowDown");
    expect(selected()).toEqual(["true", "false", "false"]);
  });

  it("follows the option under the mouse", async () => {
    const { key, open, options } = mount();
    await open();
    options()[1]
      ?.querySelector(".ts-autocomplete__vendor")
      ?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    key("ArrowDown");
    expect(options().map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
  });

  it("keeps the focus in the input when an option is pressed", async () => {
    const { open, options } = mount();
    await open();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options()[1]?.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  it("follows the active option on enter and lets the form submit without one", async () => {
    const { key, open, options } = mount();
    await open();
    const followed: Array<string | null> = [];
    for (const option of options()) {
      option.addEventListener("click", (event) => {
        event.preventDefault();
        followed.push(option.getAttribute("href"));
      });
    }
    expect(key("Enter").defaultPrevented).toBe(false);
    expect(followed).toEqual([]);
    key("ArrowDown");
    key("ArrowDown");
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(followed).toEqual(["/products/alpine-jacket"]);
  });

  it("closes on escape, on blur and on reset", async () => {
    const { input, key, open, listbox } = mount();
    await open();
    key("Escape");
    expect(listbox.hidden).toBe(true);
    await open();
    input.dispatchEvent(new FocusEvent("blur"));
    expect(listbox.hidden).toBe(true);
    await open();
    input.form?.dispatchEvent(new Event("reset"));
    expect(listbox.hidden).toBe(true);
  });

  it("drops the active option when the terms change", async () => {
    const { input, key, open, type, options } = mount();
    await open();
    key("ArrowDown");
    await type("jacke");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    expect(options().map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "false", "false"]);
    expect(key("Enter").defaultPrevented).toBe(false);
  });

  it("drops a pending search on escape", async () => {
    const { key, type, listbox, pending } = mount();
    await type("jack");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    key("Escape");
    expect(pending[0]?.signal.aborted).toBe(true);
    await pending[0]?.answer(ok());
    expect(listbox.hidden).toBe(true);
  });

  it("drops a pending search on blur", async () => {
    const { input, type, listbox, pending } = mount();
    await type("jack");
    input.dispatchEvent(new FocusEvent("blur"));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(pending).toHaveLength(0);
    expect(listbox.hidden).toBe(true);
  });

  it("lets key presses reach the theme unless the open list handles them", async () => {
    const { key, open, options } = mount();
    const theme = listenLikeATheme();
    const reached = (name: string) => {
      theme.heard.length = 0;
      key(name);
      return theme.heard.filter((entry) => entry.endsWith(`keydown ${name}`)).length;
    };
    expect(reached("ArrowDown")).toBe(3);
    expect(reached("Escape")).toBe(3);
    await open();
    for (const option of options()) {
      option.addEventListener("click", (event) => event.preventDefault());
    }
    expect(reached("Enter")).toBe(3);
    expect(reached("ArrowDown")).toBe(0);
    expect(reached("ArrowUp")).toBe(0);
    expect(reached("ArrowDown")).toBe(0);
    expect(reached("Enter")).toBe(0);
    expect(reached("Escape")).toBe(0);
    expect(reached("Escape")).toBe(3);
    theme.stop();
  });

  // debut searches when a key is released, and opens its own suggestion when enter is
  it("keeps key releases from the theme, except an escape it leaves to the theme", async () => {
    const { input, key, open } = mount();
    const theme = listenLikeATheme();
    const release = (name: string) => input.dispatchEvent(new KeyboardEvent("keyup", { key: name, bubbles: true }));
    for (const name of ["j", "Backspace", "ArrowDown", "Enter"]) {
      release(name);
    }
    await open();
    for (const name of ["ArrowDown", "ArrowUp", "Enter"]) {
      release(name);
    }
    key("Escape");
    release("Escape");
    key("Escape");
    release("Escape");
    theme.stop();
    expect(theme.heard.filter((entry) => entry.includes("keyup"))).toEqual([
      "input keyup Escape",
      "ancestor keyup Escape",
      "document keyup Escape",
    ]);
  });

  it("empties the input and closes the list on escape, and leaves the next one to the theme", async () => {
    const { input, key, open, listbox } = mount();
    const theme = listenLikeATheme();
    await open();
    const release = (name: string) => input.dispatchEvent(new KeyboardEvent("keyup", { key: name, bubbles: true }));
    expect(key("Escape").defaultPrevented).toBe(true);
    release("Escape");
    expect(input.value).toBe("");
    expect(listbox.hidden).toBe(true);
    expect(theme.heard).toEqual([]);
    expect(key("Escape").defaultPrevented).toBe(false);
    release("Escape");
    theme.stop();
    expect(theme.heard.filter((entry) => entry.startsWith("document"))).toEqual([
      "document keydown Escape",
      "document keyup Escape",
    ]);
  });

  it("keeps the escape it handled from the theme when another key is released first", async () => {
    const { input, key, open } = mount();
    const theme = listenLikeATheme();
    await open();
    key("Escape");
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
    theme.stop();
    expect(theme.heard.filter((entry) => entry.includes("Escape"))).toEqual([]);
  });

  it("empties text the input already had on escape", () => {
    const { input, key } = mount();
    const theme = listenLikeATheme();
    input.value = "wax";
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(input.value).toBe("");
    expect(theme.heard).toEqual([]);
    key("Escape");
    theme.stop();
    expect(theme.heard.filter((entry) => entry.startsWith("document"))).toEqual(["document keydown Escape"]);
  });

  it("keeps a held escape from the theme until it is released", async () => {
    const { input, key, open } = mount();
    const theme = listenLikeATheme();
    await open();
    key("Escape");
    const held = new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true });
    input.dispatchEvent(held);
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
    key("Escape");
    theme.stop();
    expect(held.defaultPrevented).toBe(true);
    expect(theme.heard.filter((entry) => entry.startsWith("document"))).toEqual(["document keydown Escape"]);
  });

  it("leaves the keys of an input method's composition alone", async () => {
    const { input, open, options } = mount();
    await open();
    const followed: Array<string | null> = [];
    for (const option of options()) {
      option.addEventListener("click", (event) => {
        event.preventDefault();
        followed.push(option.getAttribute("href"));
      });
    }
    const compose = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(compose({ key: "ArrowDown", isComposing: true })).toBe(false);
    expect(options().map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "false", "false"]);
    expect(compose({ key: "ArrowDown" })).toBe(true);
    expect(compose({ key: "Enter", isComposing: true })).toBe(false);
    expect(compose({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(followed).toEqual([]);
  });

  it("takes the background the theme shows around the input", async () => {
    const { open, listbox } = mount();
    const ancestor = document.querySelector<HTMLElement>(".theme-search");
    await open();
    expect(listbox.style.backgroundColor).toBe("");
    expect(listbox.style.color).toBe("var(--ts-text, CanvasText)");
    ancestor?.style.setProperty("background-color", "rgb(1, 2, 3)");
    await open("jacket");
    expect(listbox.style.backgroundColor).toBe("rgb(1, 2, 3)");
    expect(listbox.style.color).toBe("");
    // an image paints over its own color and the page's
    ancestor?.style.setProperty("background-image", "linear-gradient(black, navy)");
    document.body.style.backgroundColor = "rgb(255, 255, 255)";
    await open("jack");
    expect(listbox.style.backgroundColor).toBe("");
    expect(listbox.style.color).toBe("var(--ts-text, CanvasText)");
    document.body.style.removeProperty("background-color");
  });

  it("takes the background the theme shows around the input inside a shadow root", async () => {
    const { input, open, listbox } = mount();
    const field = input.parentElement;
    const theme = document.createElement("div");
    field?.before(theme);
    const content = document.createElement("div");
    content.style.backgroundColor = "rgb(4, 5, 6)";
    content.append(document.createElement("slot"));
    theme.attachShadow({ mode: "open" }).append(content);
    if (field !== null) {
      theme.append(field);
    }
    await open();
    expect(listbox.style.backgroundColor).toBe("rgb(4, 5, 6)");
  });

  it("shows its own list in the top layer, under the input's container and as wide", async () => {
    const { input, open, listbox } = mount();
    vi.spyOn(input.parentElement ?? input, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 600, 40));
    await open();
    expect(listbox.getAttribute("popover")).toBe("manual");
    expect(listbox.hasAttribute(OPEN)).toBe(true);
    expect([listbox.style.top, listbox.style.left, listbox.style.width]).toEqual(["140px", "20px", "600px"]);
    expect(listbox.style.maxHeight).toBe(`min(70vh, ${window.innerHeight - 140}px)`);
  });

  it("keeps its list fixed under the input in a browser without popovers", async () => {
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    try {
      const { input, open, listbox } = mount();
      const rect = vi.spyOn(input.parentElement ?? input, "getBoundingClientRect");
      rect.mockReturnValue(new DOMRect(20, 100, 600, 40));
      vi.spyOn(listbox, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(Number.parseFloat(listbox.style.left), Number.parseFloat(listbox.style.top), 600, 300),
      );
      await open();
      expect(listbox.hidden).toBe(false);
      expect(listbox.hasAttribute("popover")).toBe(false);
      expect(listbox.style.top).toBe("140px");
      rect.mockReturnValue(new DOMRect(20, 60, 600, 40));
      vi.advanceTimersToNextFrame();
      expect(listbox.style.top).toBe("100px");
    } finally {
      HTMLElement.prototype.showPopover = showPopover;
    }
  });

  it("makes up for a container that transforms, in a browser without popovers", async () => {
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    try {
      const { input, open, listbox } = mount();
      vi.spyOn(input.parentElement ?? input, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 600, 40));
      vi.spyOn(listbox, "getBoundingClientRect").mockImplementation(
        () =>
          new DOMRect(Number.parseFloat(listbox.style.left) + 5, Number.parseFloat(listbox.style.top) + 67, 600, 300),
      );
      await open();
      expect([listbox.style.top, listbox.style.left]).toEqual(["73px", "15px"]);
    } finally {
      HTMLElement.prototype.showPopover = showPopover;
    }
  });

  it("follows the input while it is open, whatever moves it", async () => {
    const { input, open, listbox } = mount();
    const rect = vi.spyOn(input.parentElement ?? input, "getBoundingClientRect");
    rect.mockReturnValue(new DOMRect(20, 100, 600, 40));
    await open();
    rect.mockReturnValue(new DOMRect(20, 60, 600, 40));
    vi.advanceTimersToNextFrame();
    expect(listbox.style.top).toBe("100px");
  });

  it("stops following the input once it closes", async () => {
    const { input, open, type } = mount();
    const rect = vi.spyOn(input.parentElement ?? input, "getBoundingClientRect");
    await open();
    await type("");
    const calls = rect.mock.calls.length;
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(rect.mock.calls.length).toBe(calls);
  });

  it.each([
    ["hides", "display: none"],
    ["fades", "opacity: 0"],
  ])("hides its list while the theme %s the input, and shows it again after", async (_, style) => {
    const { open, listbox } = mount();
    await open();
    const container = document.querySelector(".theme-search");
    container?.setAttribute("style", style);
    vi.advanceTimersToNextFrame();
    expect(listbox.style.visibility).toBe("hidden");
    expect(listbox.hasAttribute(OPEN)).toBe(true);
    container?.removeAttribute("style");
    vi.advanceTimersToNextFrame();
    expect(listbox.style.visibility).toBe("");
  });

  it("leaves the keys to the theme while its list is hidden with the input", async () => {
    const { open, key, options, listbox } = mount();
    await open();
    key("ArrowDown");
    document.querySelector(".theme-search")?.setAttribute("style", "opacity: 0");
    vi.advanceTimersToNextFrame();
    expect(listbox.style.visibility).toBe("hidden");
    expect(options().some((option) => option.getAttribute("aria-selected") === "true")).toBe(false);
    expect(key("ArrowDown").defaultPrevented).toBe(false);
    expect(key("Enter").defaultPrevented).toBe(false);
  });

  it("closes once the input stays hidden longer than a theme's animation", async () => {
    const { input, open, listbox } = mount();
    await open();
    document.querySelector(".theme-search")?.setAttribute("style", "opacity: 0");
    await vi.advanceTimersByTimeAsync(500);
    expect(listbox.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(listbox.hidden).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows its list at once when it opens again after the input was hidden", async () => {
    const { open, type, listbox } = mount();
    await open();
    const container = document.querySelector(".theme-search");
    container?.setAttribute("style", "opacity: 0");
    vi.advanceTimersToNextFrame();
    await type("");
    container?.removeAttribute("style");
    await open("jacket");
    expect(listbox.style.visibility).toBe("");
  });

  it("closes when the theme takes the input out of the page", async () => {
    const { input, open, listbox } = mount();
    await open();
    document.querySelector(".theme-search")?.remove();
    vi.advanceTimersToNextFrame();
    expect(listbox.hidden).toBe(true);
    expect(listbox.hasAttribute(OPEN)).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes with the browser's own close, and opens again after", async () => {
    const { input, open, key, options, listbox } = mount();
    await open();
    listbox.removeAttribute(OPEN);
    listbox.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
    expect(listbox.hidden).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(key("ArrowDown").defaultPrevented).toBe(false);
    expect(options().some((option) => option.getAttribute("aria-selected") === "true")).toBe(false);
    await open("jacket");
    expect(listbox.hasAttribute(OPEN)).toBe(true);
  });

  it("stays open in the theme's panel through the close event of leaving the top layer", async () => {
    const { open, listbox } = mount({ panel: "hidden" });
    await open();
    document.querySelector<HTMLElement>(".theme-panel")?.style.removeProperty("display");
    await open("jacket");
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(true);
    listbox.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
    expect(listbox.hidden).toBe(false);
  });

  it("drops a result that arrives after the theme rendered its search again", async () => {
    const { type, pending, listbox } = mount();
    await type("jack");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    document.querySelector(".theme-search")?.remove();
    await pending.at(-1)?.answer(ok());
    expect(listbox.hidden).toBe(true);
    expect(listbox.hasAttribute(OPEN)).toBe(false);
  });

  it("takes its own list out of the top layer when it closes", async () => {
    const { open, type, listbox } = mount();
    await open();
    await type("");
    expect(listbox.hasAttribute(OPEN)).toBe(false);
    expect(listbox.hidden).toBe(true);
  });

  it("takes the place of the theme's own suggestions panel while it is open", async () => {
    const { open, type, listbox } = mount({ panel: "shown" });
    const themePanel = document.getElementById("predictive-search-results");
    await open();
    expect(listbox.nextElementSibling).toBe(themePanel);
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(true);
    expect(themePanel?.classList.contains("ts-autocomplete-replaced")).toBe(true);
    expect(listbox.hasAttribute("popover")).toBe(false);
    expect(listbox.style.maxHeight).toBe("");
    await type("");
    expect(themePanel?.classList.contains("ts-autocomplete-replaced")).toBe(false);
    document.querySelector<HTMLElement>(".theme-panel")?.style.setProperty("display", "none");
    await open("jacket");
    expect(listbox.parentElement).toBe(document.querySelector(".field"));
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(false);
  });

  it("keeps its own list under the input when the theme's panel is not shown", async () => {
    const { input, open, listbox } = mount({ panel: "hidden" });
    await open();
    expect(listbox.parentElement).toBe(input.parentElement);
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(false);
    expect(document.getElementById("predictive-search-results")?.classList.contains("ts-autocomplete-replaced")).toBe(
      false,
    );
    expect(listbox.hasAttribute(OPEN)).toBe(true);
    document.querySelector<HTMLElement>(".theme-panel")?.style.removeProperty("display");
    await open("jackets");
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(true);
    expect(listbox.hasAttribute(OPEN)).toBe(false);
    expect(listbox.hasAttribute("popover")).toBe(false);
    expect(listbox.style.maxHeight).toBe("");
  });

  it("takes the theme's listbox among the elements the input controls", async () => {
    const { open, listbox } = mount({ panel: "shown", controls: "search-status\npredictive-search-results" });
    await open();
    expect(listbox.nextElementSibling?.id).toBe("predictive-search-results");
    expect(document.getElementById("search-status")?.classList.contains("ts-autocomplete-replaced")).toBe(false);
  });

  it("keeps its own list when the input controls no listbox", async () => {
    const { input, open, listbox } = mount({ panel: "shown", controls: "search-status" });
    await open();
    expect(listbox.parentElement).toBe(input.parentElement);
    expect(document.getElementById("search-status")?.classList.contains("ts-autocomplete-replaced")).toBe(false);
  });

  it("keeps its own list when a shadow root around the theme's panel hides it, as a closed drawer does", async () => {
    const { input, open, listbox } = mount({ panel: "shown" });
    const form = input.form;
    const drawer = document.createElement("div");
    form?.before(drawer);
    const content = document.createElement("div");
    content.style.display = "none";
    content.append(document.createElement("slot"));
    drawer.attachShadow({ mode: "open" }).append(content);
    if (form !== null) {
      drawer.append(form);
    }
    await open();
    expect(listbox.parentElement).toBe(input.parentElement);
    expect(listbox.classList.contains("ts-autocomplete--inline")).toBe(false);
  });

  it.each([
    ["invisible", "visibility: hidden"],
    ["transparent", "opacity: 0"],
  ])("keeps its own list when the theme's panel is %s", async (_, style) => {
    const { input, open, listbox } = mount({ panel: "shown" });
    document.querySelector(".theme-panel")?.setAttribute("style", style);
    await open();
    expect(listbox.parentElement).toBe(input.parentElement);
  });

  it("keeps the listbox in the input's own container and leaves the theme's styles alone", () => {
    const { input, listbox } = mount();
    expect(listbox.parentElement).toBe(input.parentElement);
    expect(input.parentElement?.getAttribute("style")).toBe(null);
  });
});
