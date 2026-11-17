import { type SoldOut, STOREFRONT_CONFIG_VERSION, type StorefrontConfig } from "@typesense-shopify/storefront-config";
import { unescapeTexts } from "./format";

export const PAGE_ELEMENT_ID = "typesense-shopify";

// written by the app embed from its settings, the shop and the extension's locale files
export interface Page {
  readonly config: StorefrontConfig;
  readonly input_selector: string;
  // shopify gives it in the shopper's currency
  readonly money_format: string;
  // the shopper's country, the currency they pay in and the store's own
  readonly country: string;
  readonly currency: string;
  readonly base_currency: string;
  readonly root_url: string;
  readonly sold_out: SoldOut;
  readonly strings: {
    // the code of the locale file the text came from, which need not be the page's language
    readonly language: string;
    readonly label: string;
    readonly collections: string;
    readonly products: string;
    readonly pages: string;
    readonly articles: string;
    readonly see_all: string;
    readonly no_results: string;
  };
}

export const readPage = (doc: Document): Page | null => {
  const text = doc.getElementById(PAGE_ELEMENT_ID)?.textContent;
  if (text === undefined || text === null || text === "") {
    return null;
  }
  const written = JSON.parse(text);
  const page: Page = { ...written, strings: unescapeTexts(written.strings) };
  return page.config.version === STOREFRONT_CONFIG_VERSION ? page : null;
};
