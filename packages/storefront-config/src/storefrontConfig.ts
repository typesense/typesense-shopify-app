export const STOREFRONT_CONFIG_VERSION = 1 as const;

export interface StorefrontNode {
  readonly host: string;
  readonly port: number;
  readonly protocol: "http" | "https";
  readonly path?: string;
}

// the app-data metafield storefront.config. a release adds keys and never renames one. a key added after v0.1 is
// optional, as a config an older server wrote lacks it
export interface StorefrontConfig {
  readonly version: typeof STOREFRONT_CONFIG_VERSION;
  readonly connection: {
    readonly nodes: ReadonlyArray<StorefrontNode>;
    readonly nearest_node?: StorefrontNode;
    // scoped from the parent search key, which never leaves the server
    readonly search_api_key: string;
  };
  // alias names
  readonly collections: {
    readonly products: string;
    readonly collections: string;
    readonly pages?: string;
    readonly articles?: string;
  };
  readonly index: {
    readonly products: true;
    readonly collections: boolean;
    readonly pages?: boolean;
    readonly articles?: boolean;
  };
  // one hit per product through group_by product_id
  readonly show_products: boolean;
  // typesense ignores a preset that does not exist
  readonly presets: { readonly search: string; readonly autocomplete: string; readonly collection_page?: string };
  // the products query, sent with each search until the presets carry it
  readonly query: { readonly query_by: ReadonlyArray<string>; readonly query_by_weights: ReadonlyArray<number> };
  readonly autocomplete: {
    readonly min_chars: number;
    readonly hits_per_page: {
      readonly products: number;
      readonly collections: number;
      readonly pages?: number;
      readonly articles?: number;
    };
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
  readonly product_type: string;
  readonly price: number;
  readonly variants_min_price: number;
  readonly variants_max_price: number;
  // left out where the merchant set none
  readonly compare_at_price?: number;
  readonly variants_compare_at_price_min?: number;
  readonly variants_compare_at_price_max?: number;
  readonly image?: string;
  readonly product_image?: string;
  // whether any indexed variant of the product can be sold, the same on every variant
  readonly product_available: boolean;
};

// how a metafield is typed in the index. metaobject and taxonomy values are objects matched by their id
export type MetafieldKind = "text" | "integer" | "decimal" | "boolean" | "metaobject" | "taxonomy";

// the document fields the storefront filters on. the server's documents extend these
export type StorefrontFilterFields = {
  readonly seo_hidden: boolean;
  readonly collection_ids?: ReadonlyArray<string>;
  readonly vendor: string;
  readonly product_type: string;
  readonly tags: ReadonlyArray<string>;
  readonly price: number;
  readonly inventory_available: boolean;
  // whether any indexed variant of the product can be sold, the same on every variant
  readonly product_available: boolean;
  readonly category?: { readonly id: string; readonly name: string };
};

type CategoryIdField =
  `${"category" & keyof StorefrontFilterFields}.${"id" & keyof NonNullable<StorefrontFilterFields["category"]>}`;

// search & discovery's standard filters by their url parameter, and the field each one filters
export const STANDARD_FILTERS = {
  "filter.v.availability": "inventory_available",
  "filter.v.price": "price",
  "filter.p.vendor": "vendor",
  "filter.p.product_type": "product_type",
  "filter.p.tag": "tags",
  // the taxonomy id without its gid prefix
  "filter.p.t.category": "category.id",
} as const satisfies Readonly<Record<string, keyof StorefrontFilterFields | CategoryIdField>>;

// an option filter's parameter is this and the option's name lowercased, spaces and accents kept
export const OPTION_FILTER_PREFIX = "filter.v.option.";

// the document fields the storefront sorts on. the server's documents extend these
export type StorefrontSortFields = Pick<StorefrontProduct, "title" | "variants_min_price"> & {
  readonly recently_ordered_count: number;
  readonly product_created_at: number;
  readonly best_selling_rank?: number;
  // by collection id, for collections sorted manually only
  readonly collection_positions?: Readonly<Record<string, number>>;
};

// shopify's search leaves out what seo.hidden hides, its collection pages still show it
export const SEARCHABLE_FILTER = "seo_hidden:false" satisfies `${keyof StorefrontFilterFields}:false`;

// the products collection's default_sorting_field. a storefront older than best_selling_rank sorts on it
export const DEFAULT_SORTING_FIELD = "recently_ordered_count" satisfies keyof StorefrontSortFields;

// the app embed's setting for products none of whose indexed variants can be sold, on the search page and in the
// autocomplete. shopify's collection pages keep them in place, checked on the dev store on 2026-11-13
export type SoldOut = "last" | "hide" | "show";

const AVAILABLE = "product_available" satisfies keyof StorefrontFilterFields;

// a hidden product leaves the filter counts too
export const searchableFilter = (soldOut: SoldOut): string =>
  soldOut === "hide" ? `${SEARCHABLE_FILTER} && ${AVAILABLE}:true` : SEARCHABLE_FILTER;

const RANK = "best_selling_rank" satisfies keyof StorefrontSortFields;

// shopify lists sold-out products last when it ranks by relevance and kept them in place sorted by price, low to high,
// checked on the dev store on 2026-11-13. equal matches list best sellers first
export const relevanceSort = (soldOut: SoldOut): string =>
  soldOut === "last" ? `${AVAILABLE}:desc,_text_match:desc,${RANK}:asc` : `_text_match:desc,${RANK}:asc`;

export type StorefrontCollection = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
};

// the autocomplete's rows of pages and of blog posts. shopify's search page shows at most two of them
export const CONTENT_HITS_PER_PAGE = 2;

export type StorefrontPage = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
};

export type StorefrontArticle = {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
  readonly blog: { readonly handle: string };
};
