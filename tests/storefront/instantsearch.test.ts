import type SearchClient from "typesense/lib/Typesense/SearchClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resultsKind, type SearchKind, USER_ID } from "../../packages/storefront/src/analytics";
import {
  createAdapter,
  heldValues,
  optionNames,
  resultsPreset,
} from "../../packages/storefront/src/instantsearch/adapter";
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

const Body = z.object({ searches: z.array(z.record(z.string(), z.unknown())) });

// the searches an adapter sends, as typesense receives them: each request's body and its query-string parameters,
// answered with no hits
interface Sent {
  readonly searches: Array<Record<string, unknown>>;
  readonly params: Record<string, unknown>;
}

const answered = (client: SearchClient): Array<Sent> => {
  const sent: Array<Sent> = [];
  const configuration: { axiosAdapter?: unknown } = Reflect.get(client, "configuration");
  configuration.axiosAdapter = async (config: { data: unknown; params?: Record<string, unknown> }) => {
    const body = Body.parse(JSON.parse(String(config.data)));
    sent.push({ searches: body.searches, params: config.params ?? {} });
    const data = { results: body.searches.map(() => ({ found: 0, hits: [], facet_counts: [] })) };
    return { data, status: 200, statusText: "OK", headers: {}, config, request: {} };
  };
  return sent;
};

// one results page search through the adapter's search client
const resultsSearch = (client: ReturnType<typeof createAdapter>, params: Record<string, unknown>) =>
  Reflect.apply(client.searchClient.search, client.searchClient, [
    [{ indexName: testConfig().collections.products, params: { query: "", ...params } }],
  ]);

describe("analytics on the results page", () => {
  const user = "tab-a";

  it("counts a query's first search, and its refinements, sorts and pages add nothing", async () => {
    const adapter = createAdapter(testConfig(), [], undefined, { user, kind: resultsKind(user) });
    const sent = answered(adapter.typesenseClient);
    await resultsSearch(adapter, { query: "jacket" });
    await resultsSearch(adapter, { query: "jacket", facetFilters: [["vendor:Summit"]] });
    await resultsSearch(adapter, { query: "jacket", page: 1 });
    await resultsSearch(adapter, { query: "boots" });
    expect(
      sent.map(({ searches, params }) => ({
        q: searches[0]?.["q"],
        enable_analytics: searches[0]?.["enable_analytics"],
        user: params[USER_ID],
      })),
    ).toEqual([
      { q: "jacket", enable_analytics: true, user },
      { q: "jacket", enable_analytics: false, user },
      { q: "jacket", enable_analytics: false, user },
      { q: "boots", enable_analytics: true, user },
    ]);
  });

  it("sends no count from a collection page's searches", async () => {
    const adapter = createAdapter(testConfig(), [], undefined, { user, kind: (): SearchKind => "collection" });
    const sent = answered(adapter.typesenseClient);
    await resultsSearch(adapter, { query: "jacket" });
    expect(sent[0]?.searches[0]).toMatchObject({ enable_analytics: false });
    expect(sent[0]?.params[USER_ID]).toBe(user);
  });

  it("sends the no-query search as a probe that counts nothing", async () => {
    const adapter = createAdapter(testConfig(), [], undefined, { user, kind: resultsKind(user) });
    const sent = answered(adapter.typesenseClient);
    await resultsSearch(adapter, {});
    expect(sent[0]?.searches[0]).toMatchObject({ q: "*", enable_analytics: false });
  });

  it("sends the option and held-value probes without a count, with the tab's id", async () => {
    const { typesenseClient } = createAdapter(testConfig());
    const sent = answered(typesenseClient);
    await optionNames(typesenseClient, testConfig(), 5, null, user);
    await heldValues(typesenseClient, testConfig(), new Map([["options.color", ["Blue"]]]), null, user);
    expect(
      sent.map(({ searches, params }) => ({
        enable_analytics: searches[0]?.["enable_analytics"],
        user: params[USER_ID],
      })),
    ).toEqual([
      { enable_analytics: false, user },
      { enable_analytics: false, user },
    ]);
  });
});

describe("the results cache", () => {
  const user = "tab-cache";

  it("sends nothing when the shopper goes back to a search the tab already showed", async () => {
    const adapter = createAdapter(testConfig(), [], undefined, { user, kind: resultsKind(user) });
    const sent = answered(adapter.typesenseClient);
    await resultsSearch(adapter, { query: "jacket" });
    await resultsSearch(adapter, { query: "jacket", page: 1 });
    await resultsSearch(adapter, { query: "jacket" });
    expect(sent).toHaveLength(2);
    expect(sent.map(({ searches }) => searches[0]?.["enable_analytics"])).toEqual([true, false]);
  });

  it("sends a search again once two minutes have passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const adapter = createAdapter(testConfig(), [], undefined, { user, kind: resultsKind(user) });
      const sent = answered(adapter.typesenseClient);
      await resultsSearch(adapter, { query: "jacket" });
      vi.setSystemTime(Date.now() + 119_000);
      await resultsSearch(adapter, { query: "jacket" });
      expect(sent).toHaveLength(1);
      vi.setSystemTime(Date.now() + 2_000);
      await resultsSearch(adapter, { query: "jacket" });
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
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
