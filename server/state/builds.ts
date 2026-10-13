import { Result } from "better-result";
import type { BuildReason } from "../tasks/contracts";
import { type BuildState, type BuildStatus, isActiveBuild, stateIds } from "./documents";
import { BuildInProgress, BuildNotFound } from "./errors";
import type { StateStore, StateStoreError } from "./stateStore";

export const KEEP_BUILDS = 20;

const PROGRESS_WRITE_MS = 5_000;

export interface BuildRecord extends BuildState {
  readonly id: string;
}

export interface Reserved {
  readonly buildId: string;
  // aborted by cancel
  readonly signal: AbortSignal;
}

export interface Builds {
  reserve(
    resource: string,
    reason: BuildReason,
    physicalName: (buildId: string) => string,
  ): Promise<Result<Reserved, BuildInProgress | StateStoreError>>;
  markRunning(buildId: string): Promise<Result<string, BuildNotFound | StateStoreError>>;
  setBulkOperation(buildId: string, gid: string): Promise<Result<void, BuildNotFound | StateStoreError>>;
  addProgress(buildId: string, written: number, failed: number): Promise<Result<void, BuildNotFound | StateStoreError>>;
  // undefined keeps the previous error, null clears it
  setStatus(
    buildId: string,
    status: BuildStatus,
    error?: string | null,
  ): Promise<Result<void, BuildNotFound | StateStoreError>>;
  cancel(resource?: string): Promise<Result<number, StateStoreError>>;
  isCancelled(buildId: string): boolean;
  active(): ReadonlyArray<BuildRecord>;
  recent(resource?: string): Promise<Result<ReadonlyArray<BuildRecord>, StateStoreError>>;
  abandoned(): Promise<Result<ReadonlyArray<BuildRecord>, StateStoreError>>;
  markAbandoned(build: BuildRecord): Promise<Result<void, StateStoreError>>;
}

export interface BuildsDeps {
  readonly store: StateStore;
  readonly now: () => number;
}

interface Live {
  state: BuildState;
  lastWriteAt: number;
  readonly controller: AbortController;
  written: Promise<unknown>;
}

const buildIdOf = (docId: string): string => docId.slice(docId.lastIndexOf(":") + 1);

const byNewest = (a: BuildRecord, b: BuildRecord): number => Number(b.id) - Number(a.id);

export const createBuilds = ({ store, now }: BuildsDeps): Builds => {
  // builds this process runs, one per resource
  const live = new Map<string, Live>();
  let lastId = 0;

  const isoNow = () => new Date(now()).toISOString();

  // a build's writes reach the store in the order they were made
  const persist = (buildId: string, entry: Live): Promise<Result<void, StateStoreError>> => {
    const { state } = entry;
    const write = entry.written
      .then(() => store.put("build", stateIds.build(state.resource, buildId), state))
      .then(
        Result.tap(() => {
          entry.lastWriteAt = now();
        }),
      );
    entry.written = write;
    return write;
  };

  const liveBuild = (buildId: string): Result<Live, BuildNotFound> => {
    const entry = live.get(buildId);
    return entry === undefined
      ? Result.err(new BuildNotFound({ buildId, message: `build ${buildId} is not running` }))
      : Result.ok(entry);
  };

  const all = (): Promise<Result<ReadonlyArray<BuildRecord>, StateStoreError>> =>
    store
      .list("build")
      .then(
        Result.map((entries) =>
          entries.map((e): BuildRecord => ({ id: buildIdOf(e.id), ...e.data })).toSorted(byNewest),
        ),
      );

  const prune = (resource: string): Promise<Result<void, StateStoreError>> =>
    all().then(
      Result.andThenAsync(async (builds) => {
        const old = builds.filter((b) => b.resource === resource && !isActiveBuild(b.status)).slice(KEEP_BUILDS);
        for (const b of old) {
          const removed = await store.remove(stateIds.build(resource, b.id));
          if (removed.isErr()) {
            return removed;
          }
        }
        return Result.ok(undefined);
      }),
    );

  const update = (buildId: string, patch: Partial<BuildState>) =>
    Result.andThenAsync((entry: Live) => {
      // a cancelled build stays cancelled
      const status = entry.controller.signal.aborted ? "CANCELLED" : (patch.status ?? entry.state.status);
      entry.state = { ...entry.state, ...patch, status };
      return persist(buildId, entry);
    })(liveBuild(buildId));

  const reserve: Builds["reserve"] = (resource, reason, physicalName) => {
    for (const [id, entry] of live) {
      if (entry.state.resource === resource) {
        return Promise.resolve(
          Result.err(
            new BuildInProgress({ resource, buildId: id, message: `a ${resource} build is already running (${id})` }),
          ),
        );
      }
    }
    lastId = Math.max(now(), lastId + 1);
    const buildId = String(lastId);
    const entry: Live = {
      state: {
        resource,
        status: "PENDING",
        reason,
        physicalName: physicalName(buildId),
        docsWritten: 0,
        docsFailed: 0,
      },
      lastWriteAt: 0,
      controller: new AbortController(),
      written: Promise.resolve(),
    };
    // claimed before the first await and visible to a concurrent reserve
    live.set(buildId, entry);
    return persist(buildId, entry).then((result) => {
      if (result.isErr()) {
        live.delete(buildId);
        return Result.err(result.error);
      }
      return Result.ok({ buildId, signal: entry.controller.signal });
    });
  };

  const markRunning: Builds["markRunning"] = (buildId) => {
    const startedAt = isoNow();
    return update(buildId, { status: "RUNNING", startedAt }).then(Result.map(() => startedAt));
  };

  const addProgress: Builds["addProgress"] = (buildId, written, failed) =>
    Result.andThenAsync((entry: Live) => {
      entry.state = {
        ...entry.state,
        docsWritten: entry.state.docsWritten + written,
        docsFailed: entry.state.docsFailed + failed,
      };
      return now() - entry.lastWriteAt >= PROGRESS_WRITE_MS
        ? persist(buildId, entry)
        : Promise.resolve(Result.ok(undefined));
    })(liveBuild(buildId));

  const setStatus: Builds["setStatus"] = (buildId, status, error) =>
    Result.andThenAsync(async (entry: Live) => {
      // only a swapped build writes DONE, and a cancel after the swap is too late
      const next = entry.controller.signal.aborted && status !== "DONE" ? "CANCELLED" : status;
      const finished = !isActiveBuild(next);
      const { error: previous, finishedAt: _, ...rest } = entry.state;
      const nextError = error === undefined ? previous : (error ?? undefined);
      entry.state = {
        ...rest,
        status: next,
        ...(nextError !== undefined ? { error: nextError } : {}),
        ...(finished ? { finishedAt: isoNow() } : {}),
      };
      if (!finished) {
        return persist(buildId, entry);
      }
      // released before the final write. a late cancel cannot overwrite the outcome and a failed write cannot hold the lock
      live.delete(buildId);
      const persisted = await persist(buildId, entry);
      return persisted.isErr() ? persisted : prune(entry.state.resource);
    })(liveBuild(buildId));

  const cancel: Builds["cancel"] = async (resource) => {
    const targets = [...live].filter(([, e]) => resource === undefined || e.state.resource === resource);
    // every build is signalled before any write and a slow or failed write delays none of them
    for (const [, entry] of targets) {
      entry.controller.abort();
      entry.state = { ...entry.state, status: "CANCELLED" };
    }
    const persisted = await Promise.all(targets.map(([id, entry]) => persist(id, entry)));
    const failed = persisted.find((result) => result.isErr());
    return failed ?? Result.ok(targets.length);
  };

  return {
    reserve,
    markRunning,
    setBulkOperation: (buildId, gid) => update(buildId, { bulkOperationGid: gid }),
    addProgress,
    setStatus,
    cancel,
    isCancelled: (buildId) => live.get(buildId)?.controller.signal.aborted ?? true,
    active: () => [...live].map(([id, entry]): BuildRecord => ({ id, ...entry.state })).toSorted(byNewest),
    recent: (resource) =>
      all().then(Result.map((builds) => builds.filter((b) => resource === undefined || b.resource === resource))),
    // active documents this process does not run were left by one that stopped
    abandoned: () =>
      all().then(Result.map((builds) => builds.filter((b) => isActiveBuild(b.status) && !live.has(b.id)))),
    markAbandoned: ({ id, ...state }) =>
      store.put("build", stateIds.build(state.resource, id), {
        ...state,
        status: "FAILED",
        error: "process restarted",
        finishedAt: isoNow(),
      }),
  };
};
