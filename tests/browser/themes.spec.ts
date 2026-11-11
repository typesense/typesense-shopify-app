import { expect, test } from "@playwright/test";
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
