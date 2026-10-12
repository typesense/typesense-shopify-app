import { z } from "zod";

export const IndexingMode = z.enum(["VARIANT", "PRODUCT"]);
export type IndexingMode = z.infer<typeof IndexingMode>;

// product level documents are not built yet, the mode stays in the type for when they are
export const isIndexingModeAvailable = (mode: IndexingMode): boolean => mode === "VARIANT";

export const UNAVAILABLE_INDEXING_MODE =
  'product level indexing is not available yet, set indexingMode to "VARIANT" or leave it out';

export const MarketsSettings = z.object({
  enabled: z.boolean(),
  rows: z.array(z.unknown()),
});
export type MarketsSettings = z.infer<typeof MarketsSettings>;

export const IndexSettings = z.object({
  products: z.literal(true),
  collections: z.boolean(),
  articles: z.boolean(),
  pages: z.boolean(),
  namedTags: z.boolean(),
  indexingMode: IndexingMode,
  inventoryLocations: z.boolean(),
  ignoreTags: z.array(z.string()),
  orderCountWindowDays: z.int().positive(),
  metafields: z.array(z.unknown()),
  markets: MarketsSettings,
  b2b: z.boolean(),
});
export type IndexSettings = z.infer<typeof IndexSettings>;

export const defaultIndexSettings: IndexSettings = {
  products: true,
  collections: true,
  articles: false,
  pages: false,
  namedTags: false,
  indexingMode: "VARIANT",
  inventoryLocations: false,
  ignoreTags: ["typesense-ignore", "algolia-ignore"],
  orderCountWindowDays: 90,
  metafields: [],
  markets: { enabled: false, rows: [] },
  b2b: false,
};

export const IndexSettingsSeed = IndexSettings.partial();
export type IndexSettingsSeed = z.infer<typeof IndexSettingsSeed>;
