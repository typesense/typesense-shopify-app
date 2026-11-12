import type { Result } from "better-result";
import type { ShopifyAdminError } from "../shopify/admin";
import type { Catalog } from "../shopify/catalog";

export type BestSellingRanks = ReadonlyMap<string, number>;

// each product's place in the best-selling order, from 1. a product a later page lists again keeps its first place
export const readBestSellingRanks = async (
  catalog: Pick<Catalog, "bestSellingProductIds">,
  signal: AbortSignal | undefined,
): Promise<Result<BestSellingRanks, ShopifyAdminError>> => {
  const ranks = new Map<string, number>();
  const read = await catalog.bestSellingProductIds((id) => {
    if (!ranks.has(id)) {
      ranks.set(id, ranks.size + 1);
    }
  }, signal);
  return read.map(() => ranks);
};
