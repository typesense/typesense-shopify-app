import { DEFAULT_SORTING_FIELD, type StorefrontFilterFields } from "@typesense-shopify/storefront-config";
import type { CollectionFieldSchema } from "typesense/lib/Typesense/Collection";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";
import { isIndexingModeAvailable, UNAVAILABLE_INDEXING_MODE, type IndexSettings } from "../../domain/indexSettings";
import { type IndexedMetafield, indexedMetafields, type MetafieldDefinition } from "../../domain/metafields";

export interface SchemaContext {
  readonly primaryLocale: string;
  readonly metafields: ReadonlyArray<MetafieldDefinition>;
}

// snowball stemmers every typesense 30.x release ships. fa needs a release built after 2026-04-19
const STEMMABLE = new Set([
  "ar",
  "ca",
  "da",
  "de",
  "el",
  "en",
  "eo",
  "es",
  "et",
  "eu",
  "fi",
  "fr",
  "ga",
  "hi",
  "hu",
  "hy",
  "id",
  "it",
  "lt",
  "ne",
  "nl",
  "no",
  "pl",
  "pt",
  "ro",
  "ru",
  "sr",
  "sv",
  "ta",
  "tr",
  "yi",
]);

// shopify languages typesense knows under another code, it only accepts two letter locales
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  nb: "no",
  nn: "no",
  ckb: "ku",
  fil: "tl",
};

export const localeLanguage = (locale: string): string => {
  const language = locale.trim().toLowerCase().split("-")[0]?.split("_")[0] || "en";
  return LANGUAGE_ALIASES[language] ?? language;
};

export const titleField = (ctx: Pick<SchemaContext, "primaryLocale">): CollectionFieldSchema => {
  const language = localeLanguage(ctx.primaryLocale);
  return {
    name: "title",
    type: "string",
    sort: true,
    // a locale typesense would reject falls back to the default tokenizer
    ...(language.length === 2 ? { locale: language } : {}),
    ...(STEMMABLE.has(language) ? { stem: true } : {}),
  };
};

export const CATEGORY_LEVELS = 7;

const field = (
  name: string,
  type: CollectionFieldSchema["type"],
  extra: Partial<CollectionFieldSchema> = {},
): CollectionFieldSchema => ({ name, type, ...extra });

const optional = { optional: true } as const;
const facet = { facet: true } as const;
const stored = { optional: true, index: false } as const;
// a filter needs no sort index, and typesense gives numbers and booleans one unless told otherwise
const filterable = { facet: true, optional: true, sort: false } as const;

const SCALAR_TYPES = { integer: "int64", decimal: "float", boolean: "bool" } as const;

// one field per definition, or an id and a name for an object value
const metafieldFields = (metafield: IndexedMetafield): ReadonlyArray<CollectionFieldSchema> => {
  if (metafield.kind === "metaobject" || metafield.kind === "taxonomy") {
    return [
      field(`${metafield.path}.id`, "string[]", { facet: true, optional: true }),
      field(`${metafield.path}.name`, "string[]", optional),
    ];
  }
  if (metafield.kind === "text") {
    return [field(metafield.path, "string[]", { facet: true, optional: true })];
  }
  return [field(metafield.path, SCALAR_TYPES[metafield.kind], filterable)];
};

// what each metafield field is declared as, for comparing with a live collection
export const metafieldFieldTypes = (
  definitions: ReadonlyArray<MetafieldDefinition>,
): ReadonlyMap<string, CollectionFieldSchema["type"]> =>
  new Map(
    indexedMetafields(definitions)
      .flatMap(metafieldFields)
      .map((f) => [f.name, f.type]),
  );

const variantFields = (ctx: SchemaContext): ReadonlyArray<CollectionFieldSchema> => [
  field("id", "string"),
  field("product_id", "string", facet),
  titleField(ctx),
  field("variant_title", "string", optional),
  field("handle", "string"),
  field("product_type", "string", facet),
  field("vendor", "string", { facet: true, sort: true }),
  field("tags", "string[]", facet),
  field("named_tags.*", "string", { facet: true, optional: true }),
  field("named_numbers.*", "float", { facet: true, optional: true }),
  field("named_booleans.*", "bool", { facet: true, optional: true }),
  field("named_tags_names", "string[]", { facet: true, optional: true }),
  field("sku", "string", optional),
  field("barcode", "string", optional),
  field("body_html_safe", "string", optional),
  field("price", "float", facet),
  field("compare_at_price", "float", optional),
  field("price_ratio", "float", optional),
  field("price_range", "string", facet),
  field("variants_count", "int32"),
  field("variants_min_price", "float"),
  field("variants_max_price", "float"),
  field("variants_compare_at_price_min", "float", optional),
  field("variants_compare_at_price_max", "float", optional),
  field("option1", "string", optional),
  field("option2", "string", optional),
  field("option3", "string", optional),
  field("options.*", "string", { facet: true, optional: true }),
  field("option_names", "string[]", facet),
  field("requires_shipping", "bool", optional),
  field("taxable", "bool", optional),
  field("grams", "int32", optional),
  field("weight", "string", stored),
  field("image", "string", stored),
  field("product_image", "string", stored),
  field("inventory_quantity", "int32"),
  field("inventory_policy", "string", facet),
  field("inventory_available", "bool", facet),
  field("product_available" satisfies keyof StorefrontFilterFields, "bool"),
  field("seo_hidden" satisfies keyof StorefrontFilterFields, "bool"),
  field("variants_inventory_count", "int32"),
  field("locations_inventory.*", "int32", optional),
  field("position", "int32"),
  field("template_suffix", "string", stored),
  field("created_at", "int64"),
  field("product_created_at", "int64"),
  field("updated_at", "int64"),
  field("product_updated_at", "int64", stored),
  field("published_at", "int64", optional),
  field(DEFAULT_SORTING_FIELD, "int32"),
  field("popularity", "int32", optional),
  field("collections", "string[]", { facet: true, optional: true }),
  field("collection_ids", "string[]", { facet: true, optional: true }),
  field("collection_positions.*", "int32", optional),
  field("best_selling_rank", "int32", optional),
  ...Array.from({ length: CATEGORY_LEVELS }, (_, i) =>
    field(`category.lvl${i}`, "string", { facet: true, optional: true }),
  ),
  field("category.id", "string", { facet: true, optional: true }),
  field("category.name", "string", optional),
  field("market_pricing.*", "auto", optional),
  field("clids", "string[]", { facet: true, optional: true }),
  field("_bp.*", "auto", optional),
  field("fbt_ids", "string[]", optional),
  ...indexedMetafields(ctx.metafields).flatMap(metafieldFields),
];

export const productsSchema = (name: string, settings: IndexSettings, ctx: SchemaContext): CollectionCreateSchema => {
  // unreachable, the settings store never hands out a mode that is not available
  if (!isIndexingModeAvailable(settings.indexingMode)) {
    throw new Error(UNAVAILABLE_INDEXING_MODE);
  }
  return {
    name,
    enable_nested_fields: true,
    default_sorting_field: DEFAULT_SORTING_FIELD,
    token_separators: ["-", "/"],
    fields: [...variantFields(ctx)],
  };
};
