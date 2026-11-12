import { expect, test } from "@playwright/test";
import { z } from "zod";
import { LINKED_PRODUCT_HANDLE, PARTIAL_PRODUCT_HANDLE, UNLINKED_PRODUCT_HANDLE } from "../../scripts/dev-store/data";
import { isSearch, previewUrl, reachLocalTypesense, readSetup } from "./support/storefront";

const setup = readSetup();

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
      test.skip(true, `${name} is not set up on the store, run pnpm store:themes or see the readme`);
    });
  }
}

test.beforeEach(async ({ page, browserName }) => {
  if (browserName === "webkit") {
    await reachLocalTypesense(page, setup.localNodes);
  }
});

for (const theme of setup.themes) {
  test(`${theme.name}: the header search suggests products from typesense`, async ({ page }) => {
    const toggle = SEARCH_TOGGLES[theme.name];
    if (toggle === undefined) {
      throw new Error(`no search toggle known for ${theme.name}, add it to SEARCH_TOGGLES`);
    }
    await page.goto(previewUrl("/", theme));
    await page.locator(toggle).filter({ visible: true }).first().click();
    const input = page.locator(SEARCH_INPUT).filter({ visible: true }).first();
    const searches = page.waitForRequest((request) => isSearch(request.url(), setup.nodes), { timeout: 15_000 });
    await input.fill("jacket");
    await searches;
    const listbox = page.locator(`[id="${await input.getAttribute("aria-controls")}"]`);
    const products = listbox.getByRole("group", { name: "Products" });
    await expect(products.getByRole("option", { name: /jacket/i }).first()).toBeVisible();
    await expect(input).toHaveAttribute("aria-expanded", "true");
  });
}

for (const theme of setup.themes.filter((candidate) => candidate.results)) {
  test(`${theme.name}: the search page shows results from typesense in place of the theme's`, async ({ page }) => {
    const searches = page.waitForRequest((request) => isSearch(request.url(), setup.nodes), { timeout: 15_000 });
    await page.goto(previewUrl("/search?q=jacket", theme));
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
const dawn = setup.themes.find((theme) => theme.name === "Dawn");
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
