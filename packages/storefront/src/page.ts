import { type SoldOut, STOREFRONT_CONFIG_VERSION, type StorefrontConfig } from "@typesense-shopify/storefront-config";

export const PAGE_ELEMENT_ID = "typesense-shopify";

// written by the app embed from its settings, the shop and the extension's locale files
export interface Page {
  readonly config: StorefrontConfig;
  readonly input_selector: string;
  readonly money_format: string;
  readonly root_url: string;
  readonly sold_out: SoldOut;
  readonly strings: {
    readonly label: string;
    readonly collections: string;
    readonly products: string;
    readonly see_all: string;
    readonly no_results: string;
  };
}

export const readPage = (doc: Document): Page | null => {
  const text = doc.getElementById(PAGE_ELEMENT_ID)?.textContent;
  if (text === undefined || text === null || text === "") {
    return null;
  }
  const page: Page = JSON.parse(text);
  return page.config.version === STOREFRONT_CONFIG_VERSION ? page : null;
};
