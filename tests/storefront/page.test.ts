import { afterEach, describe, expect, it } from "vitest";
import { RESULTS_ELEMENT_ID, readResultsPage } from "../../packages/storefront/src/instantsearch/page";
import { PAGE_ELEMENT_ID, readPage } from "../../packages/storefront/src/page";
import { testConfig, testPage, testResultsPage } from "./support";

const write = (value: unknown, id = PAGE_ELEMENT_ID) => {
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = id;
  script.textContent = JSON.stringify(value);
  document.body.append(script);
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("page", () => {
  it("reads what the app embed wrote", () => {
    write(testPage());
    expect(readPage(document)).toEqual(testPage());
  });

  it("reads nothing when the app embed wrote nothing", () => {
    expect(readPage(document)).toBeNull();
  });

  it("reads nothing from a config version it does not know", () => {
    write({ ...testPage(), config: { ...testConfig(), version: 2 } });
    expect(readPage(document)).toBeNull();
  });

  // shopify's t filter escapes its text as html, checked on the dev store on 2026-11-16
  it("reads the app embed's text as liquid escaped it, and its other values as written", () => {
    const page = testPage({ money_format: "&euro;{{amount}}" });
    write({
      ...page,
      strings: { ...page.strings, see_all: "Voir l&#39;ensemble pour &quot;[terms]&quot; &amp; plus" },
    });
    expect(readPage(document)).toEqual({
      ...page,
      strings: { ...page.strings, see_all: 'Voir l\'ensemble pour "[terms]" & plus' },
    });
  });

  it("reads the results block's text as liquid escaped it, and the filters as liquid wrote them", () => {
    const results = testResultsPage({
      filters: [
        {
          label: "R&amp;D",
          param_name: "filter.p.vendor",
          type: "list",
          operator: "OR",
          presentation: "text",
          values: [{ label: "R&amp;D", value: "R&amp;D", swatch: null }],
        },
      ],
    });
    const { strings } = results;
    write(
      {
        ...results,
        strings: {
          ...strings,
          count: { ...strings.count, other: "[count] r&eacute;sultats d&#39;abord" },
          facets: { ...strings.facets, vendor: "Fabricant &amp; marque" },
        },
      },
      RESULTS_ELEMENT_ID,
    );
    expect(readResultsPage(document)).toEqual({
      ...results,
      strings: {
        ...strings,
        count: { ...strings.count, other: "[count] résultats d'abord" },
        facets: { ...strings.facets, vendor: "Fabricant & marque" },
      },
    });
  });
});
