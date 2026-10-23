export const STOREFRONT_CONFIG_VERSION = 1 as const;

export interface StorefrontNode {
  readonly host: string;
  readonly port: number;
  readonly protocol: "http" | "https";
  readonly path?: string;
}

// the app-data metafield storefront.config. a release adds keys and never renames one
export interface StorefrontConfig {
  readonly version: typeof STOREFRONT_CONFIG_VERSION;
  readonly connection: {
    readonly nodes: ReadonlyArray<StorefrontNode>;
    readonly nearest_node?: StorefrontNode;
    // scoped from the parent search key, which never leaves the server
    readonly search_api_key: string;
  };
  // alias names
  readonly collections: { readonly products: string; readonly collections: string };
  readonly index: { readonly products: true; readonly collections: boolean };
  // one hit per product through group_by product_id
  readonly show_products: boolean;
  // typesense ignores a preset that does not exist
  readonly presets: { readonly autocomplete: string };
  // the products query, sent with each search until the presets carry it
  readonly query: { readonly query_by: ReadonlyArray<string>; readonly query_by_weights: ReadonlyArray<number> };
  readonly autocomplete: {
    readonly min_chars: number;
    readonly hits_per_page: { readonly products: number; readonly collections: number };
  };
}

// the document fields the storefront reads. the server's documents extend these
export type StorefrontProduct = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
  readonly vendor: string;
  readonly price: number;
  readonly variants_min_price: number;
  readonly variants_max_price: number;
  readonly image?: string;
  readonly product_image?: string;
};

export type StorefrontCollection = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
};
