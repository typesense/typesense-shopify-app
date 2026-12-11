import { Panic, Result } from "better-result";
import type { z } from "zod";
import { decode } from "../lib/decode";
import type { Debouncer } from "../lib/debouncer";
import type { Logger } from "../lib/log";
import { exponentialBackoff, retrying } from "../lib/retry";
import type { ShopifyAdminError } from "../shopify/admin";
import type { ShopDetails } from "../shopify/shopDetails";
import type { Builds } from "../state/builds";
import { REFETCH_IDS_KEPT, type RefetchState, stateIds } from "../state/documents";
import type { StateStore, StateStoreError } from "../state/stateStore";
import type { ConfigPublisher } from "../storefront/configPublisher";
import { BuildFinishFailed } from "../sync/errors";
import type { BuildOutcome, Drift, FullReindex, FullReindexError } from "../sync/fullReindex";
import type { Reconcile } from "../sync/reconcile";
import type { Refetch, RefetchError, RefetchReport } from "../sync/refetch";
import type { Cleanup } from "../typesense/cleanup";
import type { ClusterStatus } from "../typesense/clusterStatus";
import type { TypesenseRequestError } from "../typesense/errors";
import { classify, describeError } from "./classify";
import { type RefetchResource, type TaskName, type TaskPayload, TaskPayloads } from "./contracts";
import { NotStarted, TaskFailed } from "./errors";

const RETRIES = 3;

// about 30 s, 1 min and 2 min, after the services have retried their own requests
const backoff = exponentialBackoff(30_000);

export interface RunOptions {
  // false for a webhook, which shopify delivers again when it fails
  readonly retry?: boolean;
}

export interface Tasks {
  run<N extends TaskName>(name: N, payload: TaskPayload<N>, options?: RunOptions): Promise<Result<void, TaskFailed>>;
  submit<N extends TaskName>(name: N, payload: TaskPayload<N>): void;
  // work outside the tasks, such as the startup steps. it is refused and waited for as a task is
  track<A>(work: () => Promise<A>): Promise<Result<A, NotStarted>>;
  // runs once. a build waits for it, and the first build starts it when the boot has not
  recover(): Promise<Result<number, TypesenseRequestError | StateStoreError>>;
  // aborts every task and waits for them. nothing starts after
  stop(): Promise<void>;
}

export interface TasksDeps {
  readonly fullReindex: FullReindex;
  readonly refetch: Refetch;
  readonly reconcile: Reconcile;
  readonly builds: Builds;
  readonly cleanup: Cleanup;
  readonly clusterStatus: ClusterStatus;
  readonly publisher: ConfigPublisher;
  readonly shopDetails: ShopDetails;
  readonly store: StateStore;
  readonly debouncers: ReadonlyArray<Pick<Debouncer, "clear">>;
  readonly cleanupOnUninstall: boolean;
  readonly log: Logger;
  readonly now: () => number;
}

type Handlers = {
  readonly [N in TaskName]: (
    payload: TaskPayload<N>,
    signal: AbortSignal,
    taskLog: Logger,
  ) => Promise<Result<unknown, unknown>>;
};

interface Running {
  readonly controller: AbortController;
  readonly done: Promise<unknown>;
}

// indexed by a generic name, a mapped type keeps each schema tied to its payload
const payloads: { readonly [N in TaskName]: z.ZodType<TaskPayload<N>> } = TaskPayloads;

const swappedAt = (built: Result<BuildOutcome | null, FullReindexError>): string | undefined => {
  if (built.isOk()) {
    return built.value?.startedAt;
  }
  return built.error instanceof BuildFinishFailed ? built.error.startedAt : undefined;
};

// no answer, throttling or a server error says nothing of whether the app is installed
const inconclusive = (error: ShopifyAdminError): boolean =>
  error._tag !== "DecodeFailed" &&
  (error.status === null ||
    error.status === 429 ||
    error.status >= 500 ||
    (error._tag === "ShopifyGraphqlError" && error.transient));

export const createTasks = ({
  fullReindex,
  refetch,
  reconcile,
  builds,
  cleanup,
  clusterStatus,
  publisher,
  shopDetails,
  store,
  debouncers,
  cleanupOnUninstall,
  log,
  now,
}: TasksDeps): Tasks => {
  const running = new Set<Running>();
  let exclusive = 0;
  let stopped = false;
  let recovery: ReturnType<Tasks["recover"]> | null = null;

  const attempt = <N extends TaskName>(name: N, payload: TaskPayload<N>, signal: AbortSignal, taskLog: Logger) =>
    decode(payloads[name], payload, `${name} payload`).andThenAsync((decoded) =>
      handlers[name](decoded, signal, taskLog),
    );

  const execute = async <N extends TaskName>(
    name: N,
    payload: TaskPayload<N>,
    signal: AbortSignal,
    retry: boolean,
    taskLog: Logger,
  ): Promise<Result<void, TaskFailed>> => {
    try {
      const result = await retrying(
        () => attempt(name, payload, signal, taskLog),
        {
          times: retry ? RETRIES : 0,
          delayMs: backoff,
          shouldRetry: (error) => classify(error) === "retry",
        },
        signal,
      );
      if (result.isOk()) {
        taskLog.info("task finished");
        return Result.ok(undefined);
      }
      const reason = describeError(result.error);
      if (signal.aborted) {
        taskLog.info("task stopped", { reason });
        return Result.err(new TaskFailed({ task: name, message: `stopped, ${reason}` }));
      }
      if (classify(result.error) === "discard") {
        taskLog.info("task discarded", { reason });
        return Result.ok(undefined);
      }
      taskLog.error("task failed", { error: reason });
      return Result.err(new TaskFailed({ task: name, message: reason }));
    } catch (bug) {
      taskLog.error("task crashed", { error: Panic.is(bug) ? bug.cause : bug });
      return Result.err(new TaskFailed({ task: name, message: "the task crashed" }));
    }
  };

  const refusal = (): string | null => {
    if (stopped) {
      return "tasks are stopped";
    }
    return exclusive > 0 ? "the store's data is being removed" : null;
  };

  const register = async <A>(controller: AbortController, done: Promise<A>): Promise<A> => {
    const entry: Running = { controller, done };
    running.add(entry);
    try {
      return await done;
    } finally {
      running.delete(entry);
    }
  };

  const run: Tasks["run"] = (name, payload, { retry = true } = {}) => {
    const taskLog = log.child({ task: name });
    const reason = refusal();
    if (reason !== null) {
      taskLog.info("task not started", { reason });
      return Promise.resolve(Result.err(new TaskFailed({ task: name, message: `not started, ${reason}` })));
    }
    const controller = new AbortController();
    return register(controller, execute(name, payload, controller.signal, retry, taskLog));
  };

  const track: Tasks["track"] = (work) => {
    const reason = refusal();
    if (reason !== null) {
      return Promise.resolve(Result.err(new NotStarted({ message: reason })));
    }
    return register(
      new AbortController(),
      work().then((done) => Result.ok(done)),
    );
  };

  const submit: Tasks["submit"] = (name, payload) => {
    void run(name, payload);
  };

  const recover: Tasks["recover"] = () => {
    recovery ??= fullReindex.recoverAbandoned();
    return recovery;
  };

  // every other task and a running recovery stop before the store's data goes or the process exits
  const settle = async (self: AbortSignal | null) => {
    const cancelled = builds.cancel();
    const others = [...running].filter((entry) => entry.controller.signal !== self);
    for (const entry of others) {
      entry.controller.abort();
    }
    const marked = await cancelled;
    if (marked.isErr()) {
      log.warn("builds not marked cancelled", { error: marked.error.message });
    }
    await Promise.all([...others.map((entry) => entry.done), recovery]);
  };

  const dropWindows = () => Promise.all(debouncers.map((debouncer) => debouncer.clear()));

  const alone = async <A>(self: AbortSignal, work: () => Promise<A>): Promise<A> => {
    exclusive += 1;
    try {
      await settle(self);
      return await work();
    } finally {
      // a window that fires while this runs starts nothing. the ids left would refetch the removed data
      await dropWindows();
      exclusive -= 1;
    }
  };

  // shopify does not say whether a reinstall cancels a pending uninstall or redact. an admin api that answers means
  // the app is installed, and a delivery that fails is sent again
  const unlessInstalled = async <A, E>(
    shopifyShopId: string,
    signal: AbortSignal,
    taskLog: Logger,
    remove: () => Promise<Result<A, E>>,
  ): Promise<Result<A | null, E | ShopifyAdminError | NotStarted>> => {
    const installed = await shopDetails.refresh();
    if (installed.isOk()) {
      taskLog.info("store data kept, the app is installed", { shopifyShopId });
      return Result.ok(null);
    }
    if (inconclusive(installed.error)) {
      taskLog.info("store data kept, the install could not be checked", { shopifyShopId });
      return installed;
    }
    // a removal that began during the check aborted this task, and two removals would wait for each other
    const reason = refusal();
    if (reason !== null) {
      return Result.err(new NotStarted({ message: reason }));
    }
    return alone(signal, remove);
  };

  const reindexOnDrift = () =>
    fullReindex.drift().then(
      Result.map((drifted: ReadonlyArray<Drift>) => {
        for (const { resource, reason } of drifted) {
          submit("sync.full-reindex", { resource, reason });
        }
      }),
    );

  const refetchers: {
    readonly [R in RefetchResource]: (
      ids: ReadonlyArray<string>,
      signal: AbortSignal,
    ) => Promise<Result<RefetchReport, RefetchError>>;
  } = {
    products: (ids, signal) => refetch.products(ids, { signal }),
    collections: (ids, signal) => refetch.collections(ids, { signal }),
    inventory_items: (ids, signal) => refetch.inventoryItems(ids, { signal }),
  };

  // a failed record does not fail the refetch it describes
  const recordRefetch = async (resource: RefetchResource, ids: ReadonlyArray<string>) => {
    const id = stateIds.refetch(resource);
    const recorded = await store.get("refetch", id).then(
      Result.andThenAsync((previous: RefetchState | null) =>
        store.put("refetch", id, {
          runs: (previous?.runs ?? 0) + 1,
          lastIds: ids.slice(0, REFETCH_IDS_KEPT),
          lastFinishedAt: new Date(now()).toISOString(),
        }),
      ),
    );
    if (recorded.isErr()) {
      log.warn("refetch not recorded", { resource, error: recorded.error.message });
    }
  };

  const handlers: Handlers = {
    "sync.full-reindex": async ({ resource, reason }, signal) => {
      await recover();
      const built = await fullReindex.run(resource, reason, { signal });
      // edits made during the build reached the old collection, and the reconcile carries them over
      const since = swappedAt(built);
      if (since !== undefined) {
        submit("sync.reconcile", { resource, since, mode: "updated_at" });
        // a refresh during the build wrote to the old collection, and the build's own read may have failed. a
        // definition changed while it ran, when the drift check skips products, is compared once it has swapped
        if (resource === "products") {
          submit("sync.best-selling", {});
          submit("sync.definitions", {});
        }
      }
      return built;
    },
    "sync.refetch": async ({ resource, ids }, signal) => {
      const refetched = await refetchers[resource](ids, signal);
      if (refetched.isOk()) {
        await recordRefetch(resource, ids);
      }
      return refetched;
    },
    "sync.reconcile": ({ resource, since, mode }, signal) => reconcile.run(resource, since, mode, { signal }),
    "sync.best-selling": (_payload, signal) => refetch.bestSellingRanks({ signal }),
    "sync.definitions": () => reindexOnDrift().then(Result.andThenAsync(() => publisher.publish())),
    "config.publish": () => publisher.publish(),
    // the drift check runs whatever the unlink answers. a key that cannot list one index's sets still rebuilds the others
    "connection.probe": () =>
      clusterStatus.probe().then(
        Result.andThenAsync(async () => {
          const unlinked = await fullReindex.unlinkDeletedSets();
          const drifted = await reindexOnDrift();
          return unlinked.andThen(() => drifted);
        }),
      ),
    "lifecycle.uninstall": async ({ shopifyShopId }, signal, taskLog) => {
      if (!cleanupOnUninstall) {
        taskLog.info("store data kept until shop/redact, cleanup_on_uninstall is off", { shopifyShopId });
        return Result.ok(null);
      }
      return unlessInstalled(shopifyShopId, signal, taskLog, () => cleanup.removeStoreData(shopifyShopId));
    },
    "lifecycle.redact-shop": ({ shopifyShopId }, signal, taskLog) =>
      unlessInstalled(shopifyShopId, signal, taskLog, () => cleanup.removeStoreData(shopifyShopId)),
    "lifecycle.shop-update": () => shopDetails.refresh().then(Result.andThenAsync(reindexOnDrift)),
  };

  return {
    run,
    submit,
    track,
    recover,
    stop: async () => {
      stopped = true;
      await settle(null);
      await dropWindows();
    },
  };
};
