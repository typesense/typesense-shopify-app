import type { StorefrontMetafields } from "@typesense-shopify/storefront-config";
import { unescapeTexts } from "../format";

export const RESULTS_ELEMENT_ID = "typesense-shopify-instantsearch";
export const ROOT_ELEMENT_ID = "typesense-shopify-results";
// the style that hides the theme's own results
export const HIDE_ELEMENT_ID = "typesense-shopify-hide";

// what the results block writes on a collection page from liquid's collection
export interface CollectionPage {
  // null on the collection of all products
  readonly id: number | null;
  // html, as the merchant wrote it
  readonly description: string;
  // the products on the online store, the count shopify's 5,000 limit on filters reads
  readonly all_products_count: number;
  readonly default_sort_by: string;
  // the theme's sort options with shopify's names for them, in the shopper's language
  readonly sort_options: ReadonlyArray<{ readonly value: string; readonly name: string }>;
}

// a search & discovery filter as liquid's filter object gives it
export interface LiquidFilter {
  readonly label: string;
  // shopify's url parameter, filter.v.option.color for an option named color
  readonly param_name: string;
  readonly type: "list" | "boolean" | "price_range";
  // null on a price range
  readonly operator: "AND" | "OR" | null;
  // null on a price range and on a true or false filter
  readonly presentation: "text" | "swatch" | "image" | null;
  // in the merchant's order, none on a price range
  readonly values: ReadonlyArray<LiquidFilterValue>;
}

export interface LiquidFilterValue {
  readonly label: string;
  readonly value: string;
  // null unless the filter's presentation is swatch
  readonly swatch: Swatch | null;
}

// a metaobject's color field, and an image as liquid's image_url gives it
export interface Swatch {
  readonly color: string | null;
  readonly image: string | null;
}

// what search & discovery's empty values setting does with a value no product has once the shopper filters
export type EmptyValues = "last" | "hide" | "show";

// the results block's setting. the app's own set is the published facets, availability, category and the metafields
export type FilterSource = "search_discovery" | "app";

// a counted text in each plural form, with [count] for the number. the browser reads only the forms the text's
// language uses
export type PluralForms = Readonly<Record<Intl.LDMLPluralRule, string>>;

// written by the results block from the facets and sort orders metafields and the extension's locale files
export interface ResultsPage {
  readonly facets: StorefrontMetafields["facets"];
  readonly sort_orders: StorefrontMetafields["sort_orders"];
  readonly filter_source: FilterSource;
  // search & discovery's filters in the merchant's order
  readonly filters: ReadonlyArray<LiquidFilter>;
  // the search page's list for the first query, which holds the filters the store's list leaves out. empty on a
  // collection page
  readonly search_filters: ReadonlyArray<LiquidFilter>;
  // null when no server has published it
  readonly metafield_filters: StorefrontMetafields["metafield_filters"] | null;
  readonly empty_values: EmptyValues;
  // whether the shopper reads the store's default language, the only one the index holds
  readonly primary_locale: boolean;
  // null on the search page
  readonly collection: CollectionPage | null;
  // the theme editor renders the block's section again after an edit, with its style
  readonly design_mode: boolean;
  readonly strings: {
    // the code of the locale file the text came from. shopify falls back to english for a language with no file
    readonly language: string;
    readonly placeholder: string;
    readonly filters: string;
    // the button that opens the filters once some are picked, with [count] for how many
    readonly filters_count: string;
    readonly close: string;
    readonly show_results: PluralForms;
    readonly clear: string;
    readonly sort_by: string;
    readonly relevance: string;
    readonly count: PluralForms;
    readonly no_results: string;
    readonly collection_empty: string;
    readonly error: string;
    readonly show_more: string;
    readonly show_less: string;
    // availability's values and a true or false metafield's
    readonly in_stock: string;
    readonly out_of_stock: string;
    // a product card's mark for a product that cannot be sold
    readonly sold_out: string;
    readonly yes: string;
    readonly no: string;
    // a product card's lowest price where its variants' prices differ and it strikes one, with [price] for it
    readonly from_price: string;
    // what a screen reader says before a struck-through compare-at price
    readonly regular_price: string;
    // by facet name and by sort key. one without a label shows its name
    readonly facets: Readonly<Record<string, string>> & { readonly availability: string; readonly category: string };
    readonly sort_orders: Readonly<Record<string, string>>;
  };
}

export const readResultsPage = (doc: Document): ResultsPage | null => {
  const text = doc.getElementById(RESULTS_ELEMENT_ID)?.textContent;
  if (text === undefined || text === null || text === "") {
    return null;
  }
  const written = JSON.parse(text);
  const page: ResultsPage = { ...written, strings: unescapeTexts(written.strings) };
  return page;
};

// the theme's results come back when the results page cannot run
export const showThemeResults = (doc: Document): void => {
  doc.getElementById(HIDE_ELEMENT_ID)?.remove();
  doc.getElementById(ROOT_ELEMENT_ID)?.remove();
};

// what the results block's style hides
const themeResults = (doc: Document): ReadonlyArray<Element> => {
  const style = doc.getElementById(HIDE_ELEMENT_ID);
  const rules = style instanceof HTMLStyleElement ? [...(style.sheet?.cssRules ?? [])] : [];
  return rules.flatMap((rule) => (rule instanceof CSSStyleRule ? [...doc.querySelectorAll(rule.selectorText)] : []));
};

// the text a shopper reads in a node, one text node at a time, leaving out what scripts and styles hold
const shownPieces = (doc: Document, node: Node): ReadonlyArray<string> => {
  const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const pieces: Array<string> = [];
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const parent = current.parentElement;
    if (parent === null || parent.closest("script, style, noscript") === null) {
      pieces.push(current.textContent ?? "");
    }
  }
  return pieces;
};

const words = (pieces: ReadonlyArray<string>): string => pieces.join("").replace(/\s+/g, " ").trim();

// whether the theme shows this html only in what the results block's style hides, as the whole text of an element.
// a product title that holds the words among others is no match
export const hidesHtml = (doc: Document, html: string): boolean => {
  const template = doc.createElement("template");
  template.innerHTML = html;
  const pieces = shownPieces(doc, template.content);
  const text = words(pieces);
  if (text === "") {
    return false;
  }
  const hidden = themeResults(doc);
  // an element that shows the description holds the longest word of any of its text nodes in its whole text too, as
  // no script or style can sit inside a text node. the whole text is far quicker to read for every element
  const longest = pieces.flatMap((piece) => piece.split(/\s+/)).reduce((a, b) => (b.length > a.length ? b : a), "");
  const showsText = (element: Element) =>
    (element.textContent ?? "").includes(longest) && words(shownPieces(doc, element)) === text;
  // an element around the hidden section reads its words too
  const elsewhere = [...doc.body.querySelectorAll("*")].filter(
    (element) => !hidden.some((h) => h.contains(element) || element.contains(h)),
  );
  return (
    hidden.some((element) => showsText(element) || [...element.querySelectorAll("*")].some(showsText)) &&
    !elsewhere.some(showsText)
  );
};

// the theme's results go once the page's own show and the theme's scripts stop working on them. horizon's hidden list
// keeps loading pages as the shopper scrolls and writes each page's number into the url. the style goes too, as it
// would hide the section that comes before the block next
export const removeThemeResults = (doc: Document): void => {
  for (const element of themeResults(doc)) {
    element.remove();
  }
  doc.getElementById(HIDE_ELEMENT_ID)?.remove();
};
