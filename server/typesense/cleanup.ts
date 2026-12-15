import { Result } from "better-result";
import type { Namespace } from "../domain/connection";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import { absentOnNotFound, ignoreNotFound, type TypesenseCluster } from "./cluster";
import { CleanupIncomplete, type TypesenseRequestError } from "./errors";
import { deleteKey, listKeys } from "./keys";
import { namespaceFor } from "./namespace";
import { belongsToShop, resourceName, searchKeyDescription } from "./naming";

export interface CleanupReport {
  readonly aliases: number;
  readonly collections: number;
  readonly keys: number;
  readonly curationSets: number;
}

export interface Cleanup {
  // every <ns>_ alias and collection, the minted search key and the boost set, never the admin key it runs with or a
  // merchant's set.
  // the shop id comes from the webhook, an uninstalled app cannot read it from the admin api
  removeStoreData(shopifyShopId: string): Promise<Result<CleanupReport, CleanupIncomplete>>;
}

export interface CleanupDeps {
  readonly cluster: TypesenseCluster;
  // from the config file
  readonly namespace: Namespace | undefined;
  readonly log: Logger;
}

type SweepError = TypesenseRequestError | DecodeFailed;

// a failure is kept and the sweep goes on. one bad item does not leave the rest behind
const sweep = async <A>(
  list: () => Promise<Result<ReadonlyArray<A>, SweepError>>,
  remove: (item: A) => Promise<Result<void, SweepError>>,
  failures: Array<SweepError>,
): Promise<number> => {
  const listed = await list();
  if (listed.isErr()) {
    failures.push(listed.error);
    return 0;
  }
  let removed = 0;
  for (const item of listed.value) {
    const result = await remove(item);
    if (result.isErr()) {
      failures.push(result.error);
    } else {
      removed += 1;
    }
  }
  return removed;
};

export const createCleanup = ({ cluster, namespace, log }: CleanupDeps): Cleanup => {
  const removeStoreData: Cleanup["removeStoreData"] = async (shopifyShopId) => {
    const ns = namespaceFor(namespace, shopifyShopId);
    const description = searchKeyDescription(ns);
    const failures: Array<SweepError> = [];
    const aliases = await sweep(
      () =>
        cluster
          .request("aliases.retrieve", (c) => c.aliases().retrieve())
          .then(Result.map((listed) => listed.aliases.filter((a) => belongsToShop(a.name, ns)))),
      (alias) => cluster.request("aliases.delete", (c) => c.aliases(alias.name).delete()).then(ignoreNotFound),
      failures,
    );
    const collections = await sweep(
      () =>
        cluster
          .request("collections.retrieve", (c) => c.collections().retrieve({ exclude_fields: "fields" }))
          .then(Result.map((listed) => listed.filter((collection) => belongsToShop(collection.name, ns)))),
      (collection) =>
        cluster.request("collections.delete", (c) => c.collections(collection.name).delete()).then(ignoreNotFound),
      failures,
    );
    const keys = await sweep(
      () => listKeys(cluster).then(Result.map((listed) => listed.filter((key) => key.description === description))),
      (key) => deleteKey(cluster, key.id),
      failures,
    );
    const boosts = await cluster
      .request("curationSets.delete", (c) => c.curationSets(resourceName(ns, "boosts")).delete())
      .then(absentOnNotFound);
    if (boosts.isErr()) {
      failures.push(boosts.error);
    }
    const curationSets = boosts.isOk() && boosts.value !== null ? 1 : 0;
    const report = { aliases, collections, keys, curationSets };
    if (failures.length > 0) {
      log.warn("store data partly removed", { ns, ...report, failures: failures.map((f) => f.message) });
      return Result.err(
        new CleanupIncomplete({
          failures,
          message: `${failures.length} cleanup steps failed, first ${failures[0]?.message}`,
        }),
      );
    }
    log.info("store data removed", { ns, ...report });
    return Result.ok(report);
  };

  return { removeStoreData };
};
