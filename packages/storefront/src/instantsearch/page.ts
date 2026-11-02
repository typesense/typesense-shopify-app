import type { StorefrontMetafields } from "@typesense-shopify/storefront-config";

export const RESULTS_ELEMENT_ID = "typesense-shopify-instantsearch";
export const ROOT_ELEMENT_ID = "typesense-shopify-results";
// the style that hides the theme's own results
export const HIDE_ELEMENT_ID = "typesense-shopify-hide";

// written by the results block from the facets and sort orders metafields and the extension's locale files
export interface ResultsPage {
  readonly facets: StorefrontMetafields["facets"];
  readonly sort_orders: StorefrontMetafields["sort_orders"];
  readonly strings: {
    readonly placeholder: string;
    readonly filters: string;
    readonly close: string;
    readonly show_results_one: string;
    readonly show_results_other: string;
    readonly clear: string;
    readonly sort_by: string;
    readonly relevance: string;
    readonly count_one: string;
    readonly count_other: string;
    readonly no_results: string;
    readonly error: string;
    readonly show_more: string;
    readonly show_less: string;
    // by facet name and by sort key. one without a label shows its name
    readonly facets: Readonly<Record<string, string>>;
    readonly sort_orders: Readonly<Record<string, string>>;
  };
}

export const readResultsPage = (doc: Document): ResultsPage | null => {
  const text = doc.getElementById(RESULTS_ELEMENT_ID)?.textContent;
  if (text === undefined || text === null || text === "") {
    return null;
  }
  const page: ResultsPage = JSON.parse(text);
  return page;
};

// the theme's results come back when the results page cannot run
export const showThemeResults = (doc: Document): void => {
  doc.getElementById(HIDE_ELEMENT_ID)?.remove();
  doc.getElementById(ROOT_ELEMENT_ID)?.remove();
};
