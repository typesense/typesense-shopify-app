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
  readonly presets: { readonly search: string; readonly autocomplete: string };
  // the products query, sent with each search until the presets carry it
  readonly query: { readonly query_by: ReadonlyArray<string>; readonly query_by_weights: ReadonlyArray<number> };
  readonly autocomplete: {
    readonly min_chars: number;
    readonly hits_per_page: { readonly products: number; readonly collections: number };
  };
  readonly instant_search: {
    readonly hits_per_page: { readonly products: number };
    // values a list shows before show more
    readonly default_facet_limit: number;
  };
}

// the results page's filters in the order it shows them
export type Facet =
  | { readonly source: "field"; readonly name: string; readonly type: "disjunctive" | "slider" }
  // a list for each option name the catalog has, on its options.<key> field
  | { readonly source: "option"; readonly name: "options"; readonly type: "disjunctive" };

// relevance comes first and needs no entry
export interface SortOrder {
  // the sort_by value in the url, shopify's own where it has one
  readonly key: string;
  readonly field: string;
  readonly direction: "asc" | "desc";
}

// a search & discovery filter the index serves. metaobject and taxonomy filters match the id their values carry
export interface MetafieldFilter {
  readonly field: string;
  readonly kind: MetafieldKind;
  // the definition's name
  readonly label: string;
}

// the app-data metafields in the storefront namespace
export interface StorefrontMetafields {
  readonly config: StorefrontConfig;
  readonly facets: ReadonlyArray<Facet>;
  readonly sort_orders: ReadonlyArray<SortOrder>;
  // keyed by the filter's param_name, as liquid names it
  readonly metafield_filters?: Readonly<Record<string, MetafieldFilter>>;
}

// dots would split the key into nested typesense fields
export const optionKey = (name: string): string => name.trim().toLowerCase().replaceAll(".", "_");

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

// how a metafield is typed in the index. metaobject and taxonomy values are objects matched by their id
export type MetafieldKind = "text" | "integer" | "decimal" | "boolean" | "metaobject" | "taxonomy";

// the document fields the storefront filters on. the server's documents extend these
export type StorefrontFilterFields = {
  readonly seo_hidden: boolean;
  readonly collection_ids?: ReadonlyArray<string>;
};

// the document fields collection pages sort on. the server's documents extend these
export type StorefrontSortFields = Pick<StorefrontProduct, "title" | "variants_min_price"> & {
  readonly product_created_at: number;
  readonly best_selling_rank?: number;
  // by collection id, for collections sorted manually only
  readonly collection_positions?: Readonly<Record<string, number>>;
};

// shopify's search leaves out what seo.hidden hides, its collection pages still show it
export const SEARCHABLE_FILTER = "seo_hidden:false" satisfies `${keyof StorefrontFilterFields}:false`;

export type StorefrontCollection = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
};
