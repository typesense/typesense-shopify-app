import { Result } from "better-result";
import { z } from "zod";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import { absentOnNotFound, ignoreNotFound, type TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import { type BoostedProducts, type BoostWrites, boostedFromItems, boostItems } from "./build/boosts";

const StoredItems = z.array(
  z.object({
    id: z.string(),
    rule: z.object({ query: z.string().optional() }),
    sort_by: z.string().optional(),
  }),
);

// null while the set does not exist
export const readBoosts = (
  cluster: TypesenseCluster,
  name: string,
): Promise<Result<BoostedProducts | null, TypesenseRequestError | DecodeFailed>> =>
  cluster
    .request("curationSets.items.retrieve", (c) => c.curationSets(name).items().retrieve())
    .then(absentOnNotFound)
    .then(
      Result.andThen((items) =>
        items === null
          ? Result.ok(null)
          : decode(StoredItems, items, `curation set ${name}`).map((stored) => boostedFromItems(stored)),
      ),
    );

// the set holds the app's rules alone, and a whole write replaces every item it had
export const replaceBoosts = (
  cluster: TypesenseCluster,
  name: string,
  boosted: BoostedProducts,
): Promise<Result<void, TypesenseRequestError>> =>
  cluster
    .request("curationSets.upsert", (c) => c.curationSets(name).upsert({ items: [...boostItems(boosted)] }))
    .then(Result.map(() => undefined));

export const writeBoosts = async (
  cluster: TypesenseCluster,
  name: string,
  { upsert, remove }: BoostWrites,
): Promise<Result<void, TypesenseRequestError>> => {
  for (const { id, ...item } of upsert) {
    const written = await cluster.request("curationSets.items.upsert", (c) =>
      c.curationSets(name).items(id).upsert(item),
    );
    if (written.isErr()) {
      return written;
    }
  }
  for (const id of remove) {
    const removed = await cluster
      .request("curationSets.items.delete", (c) => c.curationSets(name).items(id).delete())
      .then(ignoreNotFound);
    if (removed.isErr()) {
      return removed;
    }
  }
  return Result.ok(undefined);
};
