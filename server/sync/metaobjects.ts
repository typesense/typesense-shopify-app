import { Result } from "better-result";
import type { ShopifyAdminError } from "../shopify/admin";
import type { Catalog } from "../shopify/catalog";
import type { MetaobjectInput } from "../shopify/normalize";

// the metaobjects one build or refetch has read. each page asks shopify only for the ones the run has not seen
export interface MetaobjectReader {
  readonly known: ReadonlyMap<string, MetaobjectInput>;
  read(gids: ReadonlyArray<string>, signal?: AbortSignal): Promise<Result<void, ShopifyAdminError>>;
}

export const createMetaobjectReader = (catalog: Pick<Catalog, "metaobjects">): MetaobjectReader => {
  const known = new Map<string, MetaobjectInput>();
  // a deleted metaobject is asked for once
  const asked = new Set<string>();
  return {
    known,
    read: async (gids, signal) => {
      const missing = [...new Set(gids)].filter((gid) => !asked.has(gid));
      if (missing.length === 0) {
        return Result.ok(undefined);
      }
      const read = await catalog.metaobjects(missing, signal);
      return read.map((found) => {
        for (const gid of missing) {
          asked.add(gid);
        }
        for (const metaobject of found) {
          known.set(metaobject.id, metaobject);
        }
      });
    },
  };
};
