import type { IndexSettings } from "../../domain/indexSettings";
import type { SyncResource } from "../../tasks/contracts";

export type ProductSettings = Pick<IndexSettings, "collections" | "ignoreTags" | "indexingMode" | "namedTags">;
export type ArticleSettings = Pick<IndexSettings, "ignoreTags" | "namedTags">;

// the settings each resource's builder reads. a build records them, and a difference rebuilds the resource
export interface DocumentSettings {
  readonly products: ProductSettings;
  readonly collections: Record<never, never>;
  readonly articles: ArticleSettings;
  readonly pages: Record<never, never>;
}

// as hasIgnoredTag compares them, so a reordered list rebuilds nothing
const canonicalTags = (tags: ReadonlyArray<string>): Array<string> =>
  [...new Set(tags.map((t) => t.trim().toLowerCase()))].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const PICK: { readonly [R in SyncResource]: (settings: IndexSettings) => DocumentSettings[R] } = {
  products: ({ collections, ignoreTags, indexingMode, namedTags }) => ({
    collections,
    ignoreTags: canonicalTags(ignoreTags),
    indexingMode,
    namedTags,
  }),
  collections: () => ({}),
  articles: ({ ignoreTags, namedTags }) => ({ ignoreTags: canonicalTags(ignoreTags), namedTags }),
  pages: () => ({}),
};

export const documentSettings = <R extends SyncResource>(resource: R, settings: IndexSettings): DocumentSettings[R] =>
  PICK[resource](settings);

// a setting the builder no longer reads is not a difference
export const changedSettings = (built: Partial<IndexSettings>, current: Partial<IndexSettings>): ReadonlyArray<string> => {
  const before = new Map<string, unknown>(Object.entries(built));
  return Object.entries(current)
    .filter(([key, value]) => JSON.stringify(before.get(key)) !== JSON.stringify(value))
    .map(([key]) => key);
};
