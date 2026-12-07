import { expect, type Locator, type Page, type Route, test } from "@playwright/test";
import { z } from "zod";
import {
  articles,
  BLOG,
  IN_STOCK_HANDLE,
  LINKED_PRODUCT_HANDLE,
  MARKET,
  pages,
  PARTIAL_PRODUCT_HANDLE,
  rankedCollections,
  rankedProductHandles,
  SOLD_OUT_HANDLE,
  SOLD_OUT_QUERY,
  SORTS_COLLECTION,
  TRANSLATED_NAMES,
  UNLINKED_PRODUCT_HANDLE,
} from "../../scripts/dev-store/data";
import { MARKER } from "../../scripts/dev-store/helper";
import { isSearch, previewUrl, reachLocalTypesense, readSetup } from "./support/storefront";

const setup = readSetup();

const dawn = setup.themes.find((theme) => theme.name === "Dawn");

// the embed's default input_selector
const SEARCH_INPUT = 'form[action$="/search"] input[name="q"]';

// what opens each theme's search field in its header on a desktop
const SEARCH_TOGGLES: Readonly<Record<string, string>> = {
  Dawn: "summary.header__icon--search",
  Horizon: 'header button[aria-label="Search"]',
  Debut: "button.site-header__search-toggle",
  Prestige: 'header a[href$="/search"]',
  Impulse: "a.js-search-header",
};

if (setup.skip !== null) {
  test("the dev store themes", () => {
    test.skip(true, setup.skip ?? "");
  });
} else {
  for (const name of Object.keys(SEARCH_TOGGLES).filter((known) => !setup.themes.some((t) => t.name === known))) {
    test(`${name}: the theme is on the store`, () => {
      test.skip(true, `${name} is not set up on the store, run pnpm store:themes or see CONTRIBUTING.md`);
    });
  }
}

test.beforeEach(async ({ page, browserName }) => {
  if (browserName === "webkit") {
    await reachLocalTypesense(page, setup.localNodes);
  }
});

// the header's search input, opened as a shopper opens it
const openHeaderSearch = async (page: Page, theme: (typeof setup.themes)[number]): Promise<Locator> => {
  const toggle = SEARCH_TOGGLES[theme.name];
  if (toggle === undefined) {
    throw new Error(`no search toggle known for ${theme.name}, add it to SEARCH_TOGGLES`);
  }
  await page.goto(previewUrl("/", theme));
  await page.locator(toggle).filter({ visible: true }).first().click();
  return page.locator(SEARCH_INPUT).filter({ visible: true }).first();
};

// shopify's predictive search, which a theme's own suggestions ask as html for a section or as json as debut does
const isThemeSuggest = (url: string): boolean => /\/search\/suggest(\.json)?$/.test(new URL(url).pathname);

// debut searches when a key is released, and opens its own suggestion when enter is
for (const theme of setup.themes) {
  test(`${theme.name}: the header search suggests products from typesense, and its keys open them without the theme's own suggestions`, async ({
    page,
  }) => {
    const theirs: Array<string> = [];
    page.on("request", (request) => {
      if (isThemeSuggest(request.url())) {
        theirs.push(request.url());
      }
    });
    const input = await openHeaderSearch(page, theme);
    const searches = page.waitForRequest((request) => isSearch(request.url(), setup.nodes), { timeout: 15_000 });
    await input.pressSequentially("jacket", { delay: 50 });
    await searches;
    const listbox = page.locator(`[id="${await input.getAttribute("aria-controls")}"]`);
    const products = listbox.getByRole("group", { name: "Products" });
    await expect(products.getByRole("option", { name: /jacket/i }).first()).toBeVisible();
    await expect(input).toHaveAttribute("aria-expanded", "true");
    // a theme that searches has shown its own list by now, and the keys below reach it open
    await page.waitForTimeout(1_000);

    await input.press("ArrowDown");
    await input.press("ArrowDown");
    const active = listbox.locator('[role="option"][aria-selected="true"]');
    await expect(input).toHaveAttribute("aria-activedescendant", (await active.getAttribute("id")) ?? "");
    const opened = new URL((await active.getAttribute("href")) ?? "", page.url());
    await Promise.all([page.waitForURL((url) => url.pathname === opened.pathname), input.press("Enter")]);
    await page.waitForLoadState("load");
    expect(new URL(page.url()).pathname).toBe(opened.pathname);
    expect(theirs, "requests of the theme's own suggestions").toEqual([]);
  });
}

// store:populate writes a page and a blog post with care in their titles
test("Dawn: the header search suggests pages and blog posts by their titles", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  test.skip(!setup.content, "the config file does not turn pages and blog posts on");
  if (dawn === undefined) {
    return;
  }
  const carePage = pages().find((planned) => planned.title === "Care instructions");
  const carePost = articles().find((planned) => planned.title === "Sneaker care");
  if (carePage === undefined || carePost === undefined) {
    throw new Error("store:populate no longer writes the care page and post");
  }
  const input = await openHeaderSearch(page, dawn);
  await input.pressSequentially("care", { delay: 50 });
  const listbox = page.locator(`[id="${await input.getAttribute("aria-controls")}"]`);
  const pageGroup = listbox.getByRole("group", { name: "Pages" });
  const postGroup = listbox.getByRole("group", { name: "Blog posts" });
  await expect(pageGroup.getByRole("option", { name: carePage.title })).toHaveAttribute(
    "href",
    `/pages/${carePage.handle}`,
  );
  const post = postGroup.getByRole("option", { name: carePost.title });
  await expect(post).toHaveAttribute("href", `/blogs/${BLOG.handle}/${carePost.handle}`);
  await post.click();
  await expect(page.getByRole("heading", { level: 1, name: carePost.title })).toBeVisible();
});

for (const theme of setup.themes.filter((candidate) => candidate.results)) {
  test(`${theme.name}: the search page shows results from typesense in place of the theme's, and the theme's own without typesense`, async ({
    page,
  }) => {
    const path = "/search?q=jacket";
    await (await themePage(page, path, theme)).close();

    const searches = page.waitForRequest((request) => isSearch(request.url(), setup.nodes), { timeout: 15_000 });
    await page.goto(previewUrl(path, theme));
    await searches;
    await expect(page.locator("#typesense-shopify-results .ts-results__card").first()).toBeVisible();
    const productLinks = page.locator('a[href*="/products/"]').filter({ visible: true });
    const theirs = await productLinks.evaluateAll(
      (links) => links.filter((link) => link.closest("#typesense-shopify-results") === null).length,
    );
    expect(theirs, "product links the theme's own results still show").toBe(0);
  });
}

const NAVY = "gid://shopify/TaxonomyValue/15";
const RED = "gid://shopify/TaxonomyValue/13";

const GroupedHandles = z.object({
  grouped_hits: z.array(z.object({ hits: z.array(z.object({ document: z.object({ handle: z.string() }) })) })),
});

// the products typesense finds for a filter, one per product as the storefront asks
const typesenseHandles = async (filterBy: string): Promise<Array<string>> => {
  const products = setup.products;
  if (products === null) {
    throw new Error("the setup found no products index");
  }
  const params = new URLSearchParams({
    q: "*",
    filter_by: filterBy,
    group_by: "product_id",
    group_limit: "1",
    include_fields: "handle",
    per_page: "50",
  });
  const response = await fetch(`${products.url}/collections/${products.alias}/documents/search?${params}`, {
    headers: { "X-TYPESENSE-API-KEY": process.env.TYPESENSE_ADMIN_API_KEY ?? "" },
  });
  const found = GroupedHandles.parse(await response.json());
  return found.grouped_hits.flatMap((group) => group.hits.map((hit) => hit.document.handle)).toSorted();
};

// search & discovery filters a category metafield variant by variant. a variant with a linked option has its own
// value's colour, and a product with no linked option gives every variant the whole list
test("Dawn: a category color filter finds the products shopify's own filter shows, variant by variant", async ({
  page,
}) => {
  test.skip(dawn === undefined || setup.products === null, "Dawn or the products index is missing");
  if (dawn === undefined) {
    return;
  }
  const cases = [
    { color: NAVY, inStock: true, expected: [LINKED_PRODUCT_HANDLE, UNLINKED_PRODUCT_HANDLE] },
    { color: RED, inStock: false, expected: [UNLINKED_PRODUCT_HANDLE] },
  ];
  // the results block runs on this collection too, and shopify's own filter is the reference
  await page.route(toTypesense, (route) => route.abort());
  for (const { color, inStock, expected } of cases) {
    const filters = new URLSearchParams({
      "filter.v.t.shopify.color-pattern": color,
      "filter.v.availability": inStock ? "1" : "0",
    });
    await page.goto(previewUrl(`/collections/all?${filters}`, dawn));
    const shown = await page
      .locator('#product-grid a[href*="/products/"]')
      .evaluateAll((links) => [
        ...new Set(links.map((link) => new URL(link.getAttribute("href") ?? "", location.href).pathname)),
      ]);
    const shopify = shown.map((path) => path.split("/products/")[1] ?? "").toSorted();
    expect(shopify, `shopify's own filter for ${color}, in stock ${inStock}`).toEqual(expected.toSorted());
    expect(
      await typesenseHandles(`v.t.shopify.color-pattern.id:=[\`${color}\`] && inventory_available:${inStock}`),
    ).toEqual(shopify);
    expect(shopify).not.toContain(PARTIAL_PRODUCT_HANDLE);
  }
});

// the product handles of a list of links, each once, in the order they first show
const handlesOf = (links: Locator): Promise<Array<string>> =>
  links.evaluateAll((nodes) => [
    ...new Set(
      nodes.map(
        (node) => new URL(node.getAttribute("href") ?? "", location.href).pathname.split("/products/")[1] ?? "",
      ),
    ),
  ]);

type Theme = (typeof setup.themes)[number];

const ourCards = (page: Page) => page.locator("#typesense-shopify-results .ts-results__card");

// the products of the section before the results block's own, where the theme lists them
const themeProducts = (page: Page) =>
  page.locator('.shopify-section:has(+ .shopify-section [data-block-handle="instantsearch"]) a[href*="/products/"]');

const toTypesense = (url: URL) => isSearch(url.href, setup.nodes);

// opens a page and reads what the theme shows before typesense's first answer, which takes it out of the page, then
// waits for typesense's results
const openReading = async <T>(page: Page, path: string, theme: Theme, read: (page: Page) => Promise<T>): Promise<T> => {
  let shopify: Promise<T> | undefined;
  const readFirst = async (route: Route) => {
    shopify ??= read(page);
    await shopify;
    await route.fallback();
  };
  await page.route(toTypesense, readFirst);
  await page.goto(previewUrl(path, theme));
  await expect(ourCards(page).first()).toBeVisible();
  await page.unroute(toTypesense, readFirst);
  if (shopify === undefined) {
    throw new Error(`${path} showed results without searching`);
  }
  return shopify;
};

const openResults = (page: Page, path: string, theme: Theme): Promise<Array<string>> =>
  openReading(page, path, theme, (opened) => handlesOf(themeProducts(opened)));

// the page as the theme shows it when typesense cannot be reached, in a tab of its own
const themePage = async (page: Page, path: string, theme: Theme): Promise<Page> => {
  const own = await page.context().newPage();
  let blocked = 0;
  await own.route(toTypesense, (route) => {
    blocked += 1;
    return route.abort();
  });
  await own.goto(previewUrl(path, theme));
  await expect(own.locator("#typesense-shopify-results")).toHaveCount(0);
  // a page that never asks typesense shows the theme's results too
  expect(blocked, "searches blocked before the theme's results came back").toBeGreaterThan(0);
  await expect(own.locator('a[href*="/products/"]').filter({ visible: true }).first()).toBeVisible();
  return own;
};

// how often the page shows a collection's title and its description, which impulse draws in its products' section
const collectionHeader = async (page: Page, title: string) => ({
  title: await page.getByRole("heading", { name: title }).filter({ visible: true }).count(),
  description: await page.getByText(`${title}, ordered by sales.`).filter({ visible: true }).count(),
});

for (const theme of setup.themes.filter((candidate) => candidate.results)) {
  for (const collection of rankedCollections()) {
    const path = `/collections/${collection.handle}`;
    test(`${theme.name}: the ${collection.title} collection shows typesense's results in the theme's order, and the theme's own without typesense`, async ({
      page,
    }) => {
      const own = await themePage(page, path, theme);
      const header = await collectionHeader(own, collection.title);
      await own.close();

      const shopify = await openResults(page, path, theme);
      expect(shopify.length, "products the theme lists").toBeGreaterThan(1);
      expect(await handlesOf(ourCards(page))).toEqual(shopify);
      expect(await page.locator('a[href*="/products/"]').filter({ visible: true }).count()).toBe(
        await ourCards(page).count(),
      );
      expect(await collectionHeader(page, collection.title)).toEqual(header);
    });
  }

  // horizon's hidden list loaded each next page as the shopper scrolled and wrote its number into the url
  for (const path of ["/collections/all", "/search?q=shirt"]) {
    test(`${theme.name}: ${path} keeps its url as the shopper scrolls`, async ({ page }) => {
      await openResults(page, path, theme);
      const url = page.url();
      for (let i = 0; i < 3; i++) {
        await page.mouse.wheel(0, 2000);
        await page.waitForTimeout(1000);
      }
      expect(page.url()).toBe(url);
    });
  }
}

// shopify sorts on its server, the same for every theme
test("Dawn: a collection sorted manually orders its products as shopify does in its manual, title, price and date sorts", async ({
  page,
}) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const sorts = [
    "",
    "title-ascending",
    "title-descending",
    "price-ascending",
    "price-descending",
    "created-ascending",
    "created-descending",
  ];
  for (const sort of sorts) {
    const shopify = await openResults(
      page,
      `/collections/${SORTS_COLLECTION.handle}${sort === "" ? "" : `?sort_by=${sort}`}`,
      dawn,
    );
    expect(await handlesOf(ourCards(page)), sort || "the default sort").toEqual(shopify);
  }
  // a collection sorted manually offers its manual order, under shopify's names for each sort
  expect(await page.locator("#typesense-shopify-results .ais-SortBy-option").allTextContents()).toEqual([
    "Featured",
    "Most relevant",
    "Best selling",
    "Alphabetically, A-Z",
    "Alphabetically, Z-A",
    "Price, low to high",
    "Price, high to low",
    "Date, old to new",
    "Date, new to old",
  ]);
});

test("Dawn: the collection of all products lists the catalog as shopify does", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const shopify = await openResults(page, "/collections/all", dawn);
  expect(shopify.length, "products the theme lists").toBeGreaterThan(1);
  expect((await handlesOf(ourCards(page))).slice(0, shopify.length)).toEqual(shopify);
});

// shopify filters a collection by the tags in its path on its server, which the results block does not follow
test("Dawn: a collection filtered by a tag in its path keeps the theme's results", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  await page.goto(previewUrl(`/collections/${SORTS_COLLECTION.handle}/${MARKER}`, dawn));
  await expect(page.locator('a[href*="/products/"]').filter({ visible: true }).first()).toBeVisible();
  // the block writes nothing for the page, rather than giving way after a search
  await expect(page.locator("#typesense-shopify-instantsearch")).toHaveCount(0);
});

interface ShownFilter {
  readonly label: string;
  readonly values: ReadonlyArray<string>;
}

// dawn draws search & discovery's list in its product grid, one disclosure for each filter on a wide screen
const dawnFilters = (page: Page): Promise<Array<ShownFilter>> =>
  page.locator('details[id^="Details-filter."]').evaluateAll((filters) =>
    filters.map((filter) => ({
      label: filter.querySelector(".facets__summary span")?.textContent?.trim() ?? "",
      values: [...filter.querySelectorAll(".facet-checkbox__text-label")].map(
        (value) => value.textContent?.trim() ?? "",
      ),
    })),
  );

// the filters the results page shows, a filter with no value left out as instantsearch hides it
const ourFilters = (page: Page): Promise<Array<ShownFilter>> =>
  page.locator("#typesense-shopify-results .ais-Panel").evaluateAll((panels) =>
    panels
      .filter((panel) => !panel.classList.contains("ais-Panel--noRefinement"))
      .map((panel) => ({
        label: panel.querySelector(".ais-Panel-header")?.textContent?.trim() ?? "",
        values: [...panel.querySelectorAll(".ais-RefinementList-labelText")].map(
          (value) => value.textContent?.trim() ?? "",
        ),
      })),
  );

const valuesOf = (filters: ReadonlyArray<ShownFilter>, label: string) =>
  filters.find((filter) => filter.label === label)?.values;

// the dev store's filters are set up in search & discovery, care's values sorted by hand with wool first
test("Dawn: a collection lists search & discovery's filters as the theme does, a metafield's values in the merchant's order", async ({
  page,
}) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const shopify = await openReading(page, "/collections/all", dawn, dawnFilters);
  expect(shopify.length, "filters the theme lists").toBeGreaterThan(2);
  const ours = await ourFilters(page);
  expect(ours.map((filter) => filter.label)).toEqual(shopify.map((filter) => filter.label));
  expect(valuesOf(shopify, "Care")?.[0]).toBe("Wool, wash cold");
  expect(valuesOf(ours, "Care")).toEqual(valuesOf(shopify, "Care"));

  // the category metafield's color comes second in search & discovery's list, after the option's, and its values are
  // taxonomy gids, whose colons the adapter keeps
  const category = page
    .locator("#typesense-shopify-results .ais-Panel")
    .filter({ has: page.locator(".ais-Panel-header", { hasText: /^Color$/ }) })
    .nth(1);
  await category.locator(".ais-RefinementList-label", { hasText: "Navy" }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("filter.v.t.shopify.color-pattern")).toBe(NAVY);
  await expect
    .poll(async () => (await handlesOf(ourCards(page))).toSorted())
    .toEqual([LINKED_PRODUCT_HANDLE, PARTIAL_PRODUCT_HANDLE, UNLINKED_PRODUCT_HANDLE].toSorted());

  // a page loaded with a filter in its url still lists the values in the merchant's order once it is cleared
  const care = new URLSearchParams({ "filter.p.m.ts_populate.care": "Wool, wash cold" });
  await page.goto(previewUrl(`/collections/all?${care}`, dawn));
  await expect(ourCards(page).first()).toBeVisible();
  await page.locator("#typesense-shopify-results .ais-RefinementList-label", { hasText: "Wool, wash cold" }).click();
  await expect.poll(() => new URL(page.url()).searchParams.has("filter.p.m.ts_populate.care")).toBe(false);
  await expect
    .poll(async () => valuesOf(await ourFilters(page), "Weight in grams"))
    .toEqual(valuesOf(shopify, "Weight in grams")?.slice(0, 10));
});

interface ShownSwatches {
  readonly label: string;
  // each value's label and the color its swatch paints
  readonly values: ReadonlyArray<readonly [string, string]>;
}

// the filters dawn draws swatches in
const dawnSwatches = (page: Page): Promise<Array<ShownSwatches>> =>
  page.locator('details[id^="Details-filter."]').evaluateAll((filters) =>
    filters.flatMap((filter) => {
      const values = [...filter.querySelectorAll("li")].flatMap((item) => {
        const swatch = item.querySelector(".swatch");
        const label = item.querySelector(".facet-checkbox__text-label")?.textContent?.trim();
        return swatch === null || label === undefined
          ? []
          : [[label, getComputedStyle(swatch).backgroundColor] as const];
      });
      const label = filter.querySelector(".facets__summary span")?.textContent?.trim() ?? "";
      return values.length === 0 ? [] : [{ label, values }];
    }),
  );

// the filters the results page draws swatches in
const ourSwatches = (page: Page): Promise<Array<ShownSwatches>> =>
  page.locator("#typesense-shopify-results .ais-Panel").evaluateAll((panels) =>
    panels.flatMap((panel) => {
      const values = [...panel.querySelectorAll(".ais-RefinementList-item")].flatMap((item) => {
        const swatch = item.querySelector(".ts-results__swatch");
        const label = item.querySelector(".ais-RefinementList-labelText")?.textContent?.trim();
        return swatch === null || label === undefined
          ? []
          : [[label, getComputedStyle(swatch).backgroundColor] as const];
      });
      const label = panel.querySelector(".ais-Panel-header")?.textContent?.trim() ?? "";
      return values.length === 0 ? [] : [{ label, values }];
    }),
  );

// the labels of a's filters that b shows too, in a's order
const shownIn = (a: ReadonlyArray<ShownFilter>, b: ReadonlyArray<ShownFilter>) =>
  a.map((filter) => filter.label).filter((label) => b.some((other) => other.label === label));

// the fabric filter's values by label
const fabrics = (swatches: ReadonlyArray<ShownSwatches>) =>
  swatches.find((filter) => filter.label === "Fabric")?.values.toSorted(([a], [b]) => a.localeCompare(b));

// the category metafield's colors come from shopify's taxonomy and the fabrics' from the merchant's metaobjects
test("Dawn: a swatch filter shows each value in the color the theme draws it", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const shopify = await openReading(page, "/collections/all", dawn, dawnSwatches);
  expect(shopify.length, "filters the theme draws swatches in").toBeGreaterThan(1);
  expect(await ourSwatches(page)).toEqual(shopify);
});

// shopify lists a product none of whose variants can be sold last when it ranks by relevance, as the app embed does by
// default. typesense ranks it first otherwise, as its title holds the query
test("Dawn: the search page and the header search list a sold-out product after one in stock", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  await page.goto(previewUrl(`/search?q=${SOLD_OUT_QUERY}`, dawn));
  await expect(ourCards(page)).toHaveCount(2);
  expect(await handlesOf(ourCards(page))).toEqual([IN_STOCK_HANDLE, SOLD_OUT_HANDLE]);

  await page.goto(previewUrl("/", dawn));
  await page
    .locator(SEARCH_TOGGLES["Dawn"] ?? "")
    .filter({ visible: true })
    .first()
    .click();
  const input = page.locator(SEARCH_INPUT).filter({ visible: true }).first();
  await input.fill(SOLD_OUT_QUERY);
  const suggested = page
    .locator(`[id="${await input.getAttribute("aria-controls")}"]`)
    .getByRole("group", { name: "Products" })
    .getByRole("option");
  await expect(suggested).toHaveCount(2);
  expect(await handlesOf(suggested)).toEqual([IN_STOCK_HANDLE, SOLD_OUT_HANDLE]);
});

const Money = z.object({ amount: z.string() });
const StorefrontProducts = z.object({
  data: z.record(
    z.string(),
    z
      .object({ title: z.string(), priceRange: z.object({ minVariantPrice: Money, maxVariantPrice: Money }) })
      .nullable(),
  ),
});

// what the storefront api gives each product in the country, asked as the shopper's browser asks it
const storefrontPrices = async (page: Page, country: string, handles: ReadonlyArray<string>) => {
  const body = await page.evaluate(
    async ({ market, asked }) => {
      const fields = asked.map(
        (handle, index) =>
          `p${index}: product(handle: ${JSON.stringify(handle)}) { title priceRange { minVariantPrice { amount } maxVariantPrice { amount } } }`,
      );
      const response = await fetch("/api/2026-07/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `query ($country: CountryCode!) @inContext(country: $country) { ${fields.join(" ")} }`,
          variables: { country: market },
        }),
      });
      return response.json();
    },
    { market: country, asked: [...handles] },
  );
  const { data } = StorefrontProducts.parse(body);
  return new Map(
    handles.map((handle, index) => {
      const product = data[`p${index}`];
      const range = product?.priceRange;
      return [
        handle,
        {
          title: product?.title ?? "",
          prices:
            range === undefined
              ? []
              : [...new Set([Number(range.minVariantPrice.amount), Number(range.maxVariantPrice.amount)])],
        },
      ];
    }),
  );
};

// a price in the dev store's euro format, "€1.234,50 – €2.000,00" as [1234.5, 2000]
const euros = (text: string): ReadonlyArray<number> =>
  text === "" ? [] : text.split("–").map((end) => Number(end.replace(/[^\d,]/g, "").replace(",", ".")));

// shopify keeps the country a session picks for every page the session loads after, and the other tests share one
test.describe("another market", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("Dawn: in a market with its own currency the search page and the header search show the storefront api's prices, with no price filter", async ({
    page,
  }) => {
    test.skip(dawn === undefined, "Dawn is missing");
    if (dawn === undefined) {
      return;
    }
    await page.request.post("/password", {
      form: { form_type: "storefront_password", utf8: "✓", password: process.env.SHOPIFY_STOREFRONT_PASSWORD ?? "" },
    });
    await page.goto(previewUrl("/", dawn));
    // what the theme's country selector posts
    await page.request.post("/localization", {
      form: { form_type: "localization", _method: "put", country_code: MARKET.country, return_to: "/" },
    });
    // the first ranked product's first variant has a fixed price ending in .50, which no rounded conversion gives
    const fixed = rankedProductHandles()[0] ?? "";
    const title = (await storefrontPrices(page, MARKET.country, [fixed])).get(fixed)?.title ?? "";

    await page.goto(previewUrl(`/search?q=${encodeURIComponent(title)}`, dawn));
    const fixedPrice = page.locator(`#typesense-shopify-results a[href$="/products/${fixed}"] .ts-results__price`);
    await expect(fixedPrice).toHaveText(/€/);
    const cards = await ourCards(page).evaluateAll((links) =>
      links.map((link) => [
        new URL(link.getAttribute("href") ?? "", location.href).pathname.split("/products/")[1] ?? "",
        link.querySelector(".ts-results__price")?.textContent?.trim() ?? "",
      ]),
    );
    const api = await storefrontPrices(
      page,
      MARKET.country,
      cards.map(([handle]) => handle ?? ""),
    );
    expect(cards.map(([handle, price]) => [handle, euros(price ?? "")])).toEqual(
      cards.map(([handle]) => [handle, api.get(handle ?? "")?.prices]),
    );
    expect((euros((await fixedPrice.textContent()) ?? "")[0] ?? 0) % 1).toBeCloseTo(0.5);
    expect(await page.locator("#typesense-shopify-results .ais-Panel-header").allTextContents()).not.toContain("Price");

    await page.goto(previewUrl("/", dawn));
    await page
      .locator(SEARCH_TOGGLES["Dawn"] ?? "")
      .filter({ visible: true })
      .first()
      .click();
    const input = page.locator(SEARCH_INPUT).filter({ visible: true }).first();
    await input.fill(title);
    const suggested = page
      .locator(`[id="${await input.getAttribute("aria-controls")}"]`)
      .locator(`a[href$="/products/${fixed}"] .ts-autocomplete__price`);
    await expect(suggested).toHaveText(/€/);
    expect(euros((await suggested.textContent()) ?? "")).toEqual(api.get(fixed)?.prices);
  });
});

// shopify leaves a true or false filter out of the store's list and keeps it in the query's, checked on 2026-11-13
test("Dawn: the search page shows the true or false filter the theme's own search page shows", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const shopify = await openReading(page, "/search?q=shirt", dawn, dawnFilters);
  const ours = await ourFilters(page);
  expect(shopify.map((filter) => filter.label)).toContain("Featured");
  expect(ours.map((filter) => filter.label)).toContain("Featured");
  // a filter may have values in one page's products and none in the other's, and those both show keep one order
  expect(shownIn(ours, shopify)).toEqual(shownIn(shopify, ours));
});

// store:themes gives each theme a collection template whose block shows the app's own filters
test("Dawn: the app's own filters name each category and show each fabric in the color the theme draws it", async ({
  page,
}) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const shopify = await openReading(page, "/collections/all?view=ts-own-filters", dawn, dawnSwatches);
  const ours = await ourFilters(page);
  expect(ours.map((filter) => filter.label)).toEqual(expect.arrayContaining(["Availability", "Category", "Fabric"]));
  expect(valuesOf(ours, "Availability")).toContain("In stock");
  expect(valuesOf(ours, "Category")).toContain("T-Shirts");
  // the index holds each fabric's color, and orders the values by how many products have them
  const theirs = fabrics(shopify);
  expect(theirs?.length, "fabrics the theme draws").toBeGreaterThan(0);
  expect(fabrics(await ourSwatches(page))).toEqual(theirs);
});

// on /fr shopify gives an option value its french name, which matches nothing in the index
test("Dawn: in another language an option filter lists the store's own names and ignores a translated value in the url", async ({
  page,
}) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  const { option, value } = TRANSLATED_NAMES;
  const searches: Array<{ readonly filter_by?: string; readonly query_by?: string }> = [];
  page.on("request", (request) => {
    if (toTypesense(new URL(request.url()))) {
      searches.push(...(JSON.parse(request.postData() ?? "{}").searches ?? []));
    }
  });
  await openResults(
    page,
    `/fr/collections/all?filter.v.option.${option.name.toLowerCase()}=${value.translation}`,
    dawn,
  );
  // the store's own name follows the values liquid lists, past the ten shown first
  for (const more of await page
    .locator("#typesense-shopify-results .ais-RefinementList-showMore:not([disabled])")
    .filter({ visible: true })
    .all()) {
    await more.click();
  }
  const colours = (await ourFilters(page)).find((filter) => filter.values.includes(value.name));
  expect(colours?.values).toContain(value.name);
  expect(colours?.values).not.toContain(value.translation);
  const results = searches.filter((search) => search.query_by !== undefined);
  expect(results.length).toBeGreaterThan(0);
  expect(
    results.map((search) => search.filter_by ?? "").filter((filter) => filter.includes(value.translation)),
  ).toEqual([]);
});

const horizon = setup.themes.find((theme) => theme.name === "Horizon");

// where a text node's words sit in its element, from the element's left and right edges
const textInset = (locator: Locator) =>
  locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { left: text.left - box.left, right: box.right - text.right };
  });

// whether the text before a range's dash sits left of the text after it
const lowEndLeft = (locator: Locator) =>
  locator.evaluate((element) => {
    const text = [...element.querySelectorAll("*"), element]
      .flatMap((node) => [...node.childNodes])
      .find((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").includes("–"));
    const content = text?.textContent ?? "";
    const dash = content.indexOf("–");
    const box = (start: number, end: number) => {
      const range = document.createRange();
      range.setStart(text ?? element, start);
      range.setEnd(text ?? element, end);
      return range.getBoundingClientRect();
    };
    return box(0, dash).left < box(dash + 1, content.length).left;
  });

// the first transition the filter drawer starts when it opens
const drawerStart = (page: Page) =>
  page.locator("#typesense-shopify-results .ts-results__toggle").evaluate((toggle) => {
    // the click and the read run in one script, as the transition lasts 0.25 s
    if (toggle instanceof HTMLElement) {
      toggle.click();
    }
    return String(
      document
        .querySelector("#typesense-shopify-results .ts-results__drawer")
        ?.getAnimations()
        .flatMap(({ effect }) => (effect instanceof KeyframeEffect ? effect.getKeyframes() : []))[0]?.["translate"],
    );
  });

// horizon sets the page's direction from the language. the extension ships english alone, which keeps its own word
// order inside the page. the storefront tests check which plural rules count it, as english's forms read alike here
test("Horizon: an arabic storefront reads right to left, english text included", async ({ page }) => {
  test.skip(horizon === undefined, "Horizon is missing");
  if (horizon === undefined) {
    return;
  }
  await page.goto(previewUrl("/ar/search?q=jacket", horizon));
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const stats = page.locator("#typesense-shopify-results .ts-results__stats");
  await expect(stats).toHaveText(/^\d+ results?$/);
  const found = Number((await stats.textContent())?.match(/\d+/)?.[0]);
  await expect(stats).toHaveText(found === 1 ? "1 result" : `${found} results`);
  const title = page.locator("#typesense-shopify-results .ts-results__title").first();
  expect(await title.evaluate((element) => element.matches(":dir(ltr)")), "an english title reads left to right").toBe(
    true,
  );
  const count = stats
    .locator("span")
    .filter({ hasText: /results?$/ })
    .last();
  expect(await count.evaluate((element) => element.matches(":dir(ltr)")), "the count reads left to right").toBe(true);
  // horizon keeps a price range's low end at the left on a right to left page
  const range = page.locator("#typesense-shopify-results .ts-results__price").filter({ hasText: "–" }).first();
  expect(await lowEndLeft(range), "a card's price range starts at the left").toBe(true);
  // instantsearch's slider runs left to right on any page, its lowest price at the left
  const ends = await page
    .locator("#typesense-shopify-results .ais-Panel-footer")
    .filter({ hasText: "$" })
    .locator("bdi")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().left));
  expect(ends).toHaveLength(2);
  expect(ends[0] ?? 0, "the price range reads as its slider, its lowest price at the left").toBeLessThan(ends[1] ?? 0);

  await page.goto(previewUrl("/ar", horizon));
  await page.locator("header search-button button").filter({ visible: true }).first().click();
  const input = page.locator(SEARCH_INPUT).filter({ visible: true }).first();
  await input.fill("jacket");
  const heading = page
    .locator(`[id="${await input.getAttribute("aria-controls")}"]`)
    .locator(".ts-autocomplete__heading")
    .filter({ hasText: "Products" });
  await expect(heading).toBeVisible();
  // the app's english text says it is english inside the arabic page
  await expect(heading).toHaveAttribute("lang", "en");
  const inset = await textInset(heading);
  expect(inset.right, "the heading's words start at its right edge").toBeLessThan(inset.left);
  // an english title runs left to right and still lines up with the page
  const suggested = page.locator(".ts-autocomplete__option .ts-autocomplete__title").filter({ visible: true }).first();
  expect(await suggested.evaluate((element) => element.matches(":dir(ltr)"))).toBe(true);
  expect(await suggested.evaluate((element) => getComputedStyle(element).textAlign)).toBe("right");
  const seeAll = page.locator(".ts-autocomplete__all-text").filter({ visible: true });
  expect(await seeAll.evaluate((element) => element.matches(":dir(ltr)")), "see all reads left to right").toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(previewUrl("/ar/search?q=jacket", horizon));
  expect(await drawerStart(page), "the drawer slides in from the right").toMatch(/^100%/);
});

// dawn sets an arabic page's language and leaves its direction left to right, as the rest of its layout runs
test("Dawn: an arabic storefront that stays left to right opens the filters from the left", async ({ page }) => {
  test.skip(dawn === undefined, "Dawn is missing");
  if (dawn === undefined) {
    return;
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(previewUrl("/ar/search?q=jacket", dawn));
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).not.toHaveAttribute("dir", "rtl");
  expect(await drawerStart(page), "the drawer slides in from the left").toMatch(/^-100%/);
});
