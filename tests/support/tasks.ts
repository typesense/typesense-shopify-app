import { Result } from "better-result";
import { silentLogger } from "@server/lib/log";
import { ShopifyAuthError } from "@server/shopify/errors";
import type { ShopDetails, ShopDetailsValue } from "@server/shopify/shopDetails";
import { createBuilds } from "@server/state/builds";
import { StateKinds } from "@server/state/documents";
import type { StateStore } from "@server/state/stateStore";
import { emptyRankReport, emptyRefetchReport } from "@server/sync/refetch";
import type { TasksDeps } from "@server/tasks/tasks";

export const memoryStore = (): StateStore & { readonly docs: Map<string, unknown> } => {
  const docs = new Map<string, unknown>();
  return {
    docs,
    collection: () => Promise.resolve(Result.ok("meta")),
    get: (kind, id) => Promise.resolve(Result.ok(StateKinds[kind].nullable().parse(docs.get(id) ?? null))),
    put: (_kind, id, data) => {
      docs.set(id, data);
      return Promise.resolve(Result.ok(undefined));
    },
    list: (kind) =>
      Promise.resolve(
        Result.ok(
          [...docs]
            .filter(([id]) => id.startsWith(`${kind}:`))
            .map(([id, data]) => ({ id, data: StateKinds[kind].parse(data), updatedAt: 0 })),
        ),
      ),
    remove: (id) => {
      docs.delete(id);
      return Promise.resolve(Result.ok(undefined));
    },
  };
};

// shopify refuses a token to an app that is not installed
export const notInstalled = () =>
  new ShopifyAuthError({ status: 400, message: "the app is not installed", tokenRejected: false });

export const fixedShopDetails = (shopifyShopId: string): ShopDetails => {
  const shop: ShopDetailsValue = {
    shopifyShopId,
    name: "Test shop",
    currencyCode: "USD",
    primaryLocale: "en",
    appInstallationGid: "gid://shopify/AppInstallation/1",
  };
  return { get: () => Promise.resolve(Result.ok(shop)), refresh: () => Promise.resolve(Result.ok(shop)) };
};

// an uninstalled app gets no access token
export const uninstalledShopDetails: ShopDetails = {
  get: () => Promise.resolve(Result.err(notInstalled())),
  refresh: () => Promise.resolve(Result.err(notInstalled())),
};

// services that succeed and do nothing. a test replaces the ones it is about
export const idleTaskDeps = (store: StateStore = memoryStore()): TasksDeps => ({
  fullReindex: {
    run: () => Promise.resolve(Result.ok(null)),
    recoverAbandoned: () => Promise.resolve(Result.ok(0)),
    missingAliases: () => Promise.resolve(Result.ok([])),
    drift: () => Promise.resolve(Result.ok([])),
    unlinkDeletedSets: () => Promise.resolve(Result.ok(undefined)),
  },
  refetch: {
    products: () => Promise.resolve(Result.ok(emptyRefetchReport)),
    collections: () => Promise.resolve(Result.ok(emptyRefetchReport)),
    articles: () => Promise.resolve(Result.ok(emptyRefetchReport)),
    pages: () => Promise.resolve(Result.ok(emptyRefetchReport)),
    inventoryItems: () => Promise.resolve(Result.ok(emptyRefetchReport)),
    bestSellingRanks: () => Promise.resolve(Result.ok(emptyRankReport)),
  },
  reconcile: { run: () => Promise.resolve(Result.ok(null)), running: () => [] },
  builds: createBuilds({ store, now: Date.now }),
  cleanup: {
    removeStoreData: () => Promise.resolve(Result.ok({ aliases: 0, collections: 0, keys: 0, curationSets: 0 })),
  },
  clusterStatus: {
    probe: () => Promise.resolve(Result.ok({ serverVersion: "30.2", healthy: true, probedAt: "2026-10-20T00:00:00Z" })),
    snapshot: () => ({ health: null, lastProbeAt: null, lastError: null }),
  },
  publisher: { publish: () => Promise.resolve(Result.ok(undefined)) },
  shopDetails: fixedShopDetails("770001"),
  store,
  debouncers: [],
  cleanupOnUninstall: true,
  log: silentLogger,
  now: Date.now,
});
