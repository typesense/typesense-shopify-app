import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapter, optionNames, resultsPreset } from "../../packages/storefront/src/instantsearch/adapter";
import {
  HIDE_ELEMENT_ID,
  RESULTS_ELEMENT_ID,
  ROOT_ELEMENT_ID,
  removeThemeResults,
} from "../../packages/storefront/src/instantsearch/page";
import { testCollection, testConfig, testResultsPage } from "./support";

afterEach(() => {
  vi.resetModules();
  document.head.replaceChildren();
  document.body.replaceChildren();
});

describe("results page chunk", () => {
  it("shows the theme's results when the app embed wrote no config", async () => {
    const hide = document.createElement("style");
    hide.id = HIDE_ELEMENT_ID;
    const results = document.createElement("script");
    results.type = "application/json";
    results.id = RESULTS_ELEMENT_ID;
    results.textContent = JSON.stringify(testResultsPage());
    const root = document.createElement("div");
    root.id = ROOT_ELEMENT_ID;
    document.body.append(hide, results, root);

    await import("../../packages/storefront/src/instantsearch/index");
    expect(document.getElementById(HIDE_ELEMENT_ID)).toBeNull();
    expect(document.getElementById(ROOT_ELEMENT_ID)).toBeNull();
  });
});

describe("results preset", () => {
  it("names the collection page's preset on a collection page and the search page's elsewhere", () => {
    expect(resultsPreset(testConfig(), null)).toBe("s1_search");
    expect(resultsPreset(testConfig(), testCollection())).toBe("s1_collection_page");
    expect(resultsPreset(testConfig(), testCollection({ id: null }))).toBe("s1_collection_page");
  });

  it("names the search page's preset on a collection page when an older server wrote the config", () => {
    const older = testConfig({ presets: { search: "s1_search", autocomplete: "s1_autocomplete" } });
    expect(resultsPreset(older, testCollection())).toBe("s1_search");
  });
});

const count = (value: string) => ({ value, count: 1, highlighted: value });

describe("option names", () => {
  it("reads them from the products the page filters to", async () => {
    const { typesenseClient } = createAdapter(testConfig());
    const perform = vi.spyOn(typesenseClient.multiSearch, "perform").mockResolvedValue({
      results: [
        {
          facet_counts: [
            { field_name: "option_names", counts: [count("Color"), count("Size")], stats: {}, sampled: false },
          ],
          found: 1,
          out_of: 1,
          page: 1,
          search_time_ms: 0,
          request_params: { collection_name: "s1_products", q: "*", per_page: 0 },
        },
      ],
    });
    expect(await optionNames(typesenseClient, testConfig(), 5, "collection_ids:=[501]")).toEqual(["Color", "Size"]);
    expect(perform.mock.calls[0]?.[0]).toMatchObject({
      searches: [{ facet_by: "option_names", filter_by: "collection_ids:=[501]" }],
    });
  });
});

describe("the theme's results", () => {
  it("are taken out of the page once its own show, with the style that hid them", () => {
    document.body.innerHTML = `
      <style id="${HIDE_ELEMENT_ID}">.banner + .grid, .aside { display: none !important; }</style>
      <div class="banner">Coats</div>
      <div class="grid"><a href="/products/a">A</a></div>
      <div class="aside">Filters</div>
      <div class="grid">Kept</div>
      <div id="${ROOT_ELEMENT_ID}"></div>`;
    removeThemeResults(document);
    // the style would hide what follows the banner now
    expect([...document.body.children].map((element) => element.textContent)).toEqual(["Coats", "Kept", ""]);
  });
});
