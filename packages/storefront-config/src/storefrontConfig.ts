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
}
