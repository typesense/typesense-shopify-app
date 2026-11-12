import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapter, optionNames } from "../../packages/storefront/src/instantsearch/adapter";
import { HIDE_ELEMENT_ID, RESULTS_ELEMENT_ID, ROOT_ELEMENT_ID } from "../../packages/storefront/src/instantsearch/page";
import { testConfig, testResultsPage } from "./support";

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

const count = (value: string) => ({ value, count: 1, highlighted: value });

describe("option names", () => {
  it("reads them from the products search shows, leaving out those seo.hidden hides", async () => {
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
    expect(await optionNames(typesenseClient, testConfig(), 5)).toEqual(["Color", "Size"]);
    expect(perform.mock.calls[0]?.[0]).toMatchObject({
      searches: [{ facet_by: "option_names", filter_by: "seo_hidden:false" }],
    });
  });
});
