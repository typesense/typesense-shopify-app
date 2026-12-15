import { Result } from "better-result";
import type { ToolConfigError } from "./config/errors";
import { loadToolConfig, type ToolConfig } from "./config/toolConfig";
import { defaultIndexSettings, type IndexSettings } from "./domain/indexSettings";
import { createDebouncer, type Debouncer } from "./lib/debouncer";
import { createLogger, type Logger } from "./lib/log";
import { createShopifyAdmin, type ShopifyAdmin } from "./shopify/admin";
import { createBulk } from "./shopify/bulk";
import { createCatalog } from "./shopify/catalog";
import { createShopDetails } from "./shopify/shopDetails";
import { createBuilds } from "./state/builds";
import { createStateStore } from "./state/stateStore";
import { createConfigPublisher } from "./storefront/configPublisher";
import { createSyncActions, type SyncActions } from "./sync/actions";
import { createDeleteLog } from "./sync/deleteLog";
import { createFullReindex, resourceEnabled } from "./sync/fullReindex";
import { createIndexer } from "./sync/indexer";
import { createReconcile } from "./sync/reconcile";
import { createRefetch } from "./sync/refetch";
import { createSyncStatus, type SyncStatus } from "./sync/status";
import { createWebhooks, type Webhooks } from "./sync/webhooks";
import { createWriter } from "./sync/write";
import { type RefetchResource, SYNC_RESOURCES } from "./tasks/contracts";
import { createScheduler } from "./tasks/scheduler";
import { createTasks, type Tasks } from "./tasks/tasks";
import { createCleanup } from "./typesense/cleanup";
import { type ClusterConfig, createCluster } from "./typesense/cluster";
import { type ClusterStatus, createClusterStatus, probeConfig } from "./typesense/clusterStatus";
import { type ConfigCheck, createConfigCheck } from "./typesense/configCheck";
import { createSearchKeys } from "./typesense/keys";
import { createShopNamespace } from "./typesense/namespace";

export interface App {
  readonly config: ToolConfig;
  readonly webhooks: Webhooks;
  readonly status: SyncStatus;
  readonly actions: SyncActions;
  readonly clusterStatus: ClusterStatus;
  readonly configCheck: ConfigCheck;
  readonly tasks: Pick<Tasks, "run">;
  // arms the schedules and runs the startup steps, resolving once the steps are done
  start(): Promise<void>;
  // runs the startup steps again once the run in progress is done
  runStartupSteps(): Promise<void>;
  // aborts every task and waits for them. nothing starts after
  stop(): Promise<void>;
}

export interface AppDeps {
  readonly config: ToolConfig;
  readonly admin: ShopifyAdmin;
  readonly fetch: typeof fetch;
  readonly log: Logger;
  readonly now: () => number;
}

export const createApp = ({ config, admin, fetch, log, now }: AppDeps): App => {
  const settings: IndexSettings = { ...defaultIndexSettings, ...config.seeds.indexing };
  const clusterConfig: ClusterConfig = {
    nodes: config.nodes,
    nearestNode: config.nearestNode ?? null,
    apiKey: config.typesenseAdminApiKey,
    connectionTimeoutSeconds: config.connectionTimeoutSeconds,
  };
  const cluster = createCluster(clusterConfig);
  const shopDetails = createShopDetails({ admin });
  const namespace = createShopNamespace({ configured: config.namespace, shopDetails });
  const store = createStateStore({ cluster, namespace, now, log });
  const builds = createBuilds({ store, now });
  const catalog = createCatalog({ admin, settings: { idsPerRequest: config.refetch.idsPerRequest } });
  const bulk = createBulk({ admin, fetch, log, settings: config.bulk });
  const writer = createWriter({ cluster, settings: config.import, now });
  const deleteLog = createDeleteLog();
  const keys = createSearchKeys({ cluster, store, namespace, log });

  // a window waits for its refetch, retries included, before the next one fires
  const refetchWindow = (resource: RefetchResource): Debouncer =>
    createDebouncer({
      quietMs: config.refetch.quietSeconds * 1000,
      maxWaitMs: config.refetch.maxWaitSeconds * 1000,
      handler: (ids) => tasks.run("sync.refetch", { resource, ids }),
      now,
    });
  const debouncers: { readonly [R in RefetchResource]: Debouncer } = {
    products: refetchWindow("products"),
    collections: refetchWindow("collections"),
    inventory_items: refetchWindow("inventory_items"),
  };
  const queueRefetch = (resource: RefetchResource, ids: ReadonlyArray<string>) => debouncers[resource].add(ids);
  // a burst of definition changes, an app creating several at once, gives one schema check
  const definitionsWindow = createDebouncer({
    quietMs: config.refetch.quietSeconds * 1000,
    maxWaitMs: config.refetch.maxWaitSeconds * 1000,
    handler: () => tasks.run("sync.definitions", {}),
    now,
  });

  const indexer = createIndexer({ cluster, namespace, queueRefetch, now });
  // the windows and reconcile share it, it runs one call at a time
  const refetch = createRefetch({ cluster, namespace, shopDetails, settings, catalog, writer, indexer, log, now });
  const reconcile = createReconcile({
    cluster,
    namespace,
    settings,
    contentIntervalMinutes: config.reconcile.contentIntervalMinutes,
    catalog,
    bulk,
    refetch,
    store,
    log,
    now,
  });
  const fullReindex = createFullReindex({
    cluster,
    namespace,
    shopDetails,
    settings,
    store,
    builds,
    deleteLog,
    catalog,
    bulk,
    writer,
    indexer,
    log,
    now,
  });
  const clusterStatus = createClusterStatus({ cluster: createCluster(probeConfig(clusterConfig)), now });
  const tasks = createTasks({
    fullReindex,
    refetch,
    reconcile,
    builds,
    cleanup: createCleanup({ cluster, namespace: config.namespace, log }),
    clusterStatus,
    publisher: createConfigPublisher({
      admin,
      catalog,
      cluster,
      keys,
      namespace,
      shopDetails,
      settings,
      storefront: config.storefront,
      log,
    }),
    shopDetails,
    store,
    debouncers: [...Object.values(debouncers), definitionsWindow],
    cleanupOnUninstall: config.cleanupOnUninstall,
    log,
    now,
  });
  const scheduler = createScheduler({
    tasks,
    keys,
    shopDetails,
    fullReindex,
    settings,
    contentIntervalMinutes: config.reconcile.contentIntervalMinutes,
    reconcile,
    log,
  });

  return {
    config,
    webhooks: createWebhooks({
      tasks,
      bulk,
      deleteLog,
      indexer,
      queueRefetch,
      definitionsChanged: () => definitionsWindow.add(["definitions"]),
      store,
      log,
      now,
    }),
    status: createSyncStatus({ cluster, namespace, settings, builds, store, reconcile, catalog, debouncers, now }),
    actions: createSyncActions({ tasks, builds, settings }),
    clusterStatus,
    configCheck: createConfigCheck({
      cluster,
      config: clusterConfig,
      namespace,
      indexed: SYNC_RESOURCES.filter((resource) => resourceEnabled(settings, resource)),
    }),
    tasks,
    start: () => scheduler.start(),
    runStartupSteps: () => scheduler.runStartupSteps(),
    stop: async () => {
      scheduler.stop();
      await tasks.stop();
    },
  };
};

// the process's app, from the environment and the config file it names
export const loadApp = (env: Readonly<Record<string, string | undefined>>): Promise<Result<App, ToolConfigError>> =>
  loadToolConfig(env).then(
    Result.map((config: ToolConfig) => {
      const log = createLogger({ level: config.logLevel, now: Date.now });
      const admin = createShopifyAdmin({ config, fetch, now: Date.now, log });
      return createApp({ config, admin, fetch, log, now: Date.now });
    }),
  );
