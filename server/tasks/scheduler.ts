import { Panic, Result } from "better-result";
import { Cron } from "croner";
import type { IndexSettings } from "../domain/indexSettings";
import type { Logger } from "../lib/log";
import type { ShopDetails } from "../shopify/shopDetails";
import { type FullReindex, resourceEnabled } from "../sync/fullReindex";
import type { Reconcile } from "../sync/reconcile";
import type { SearchKeys } from "../typesense/keys";
import { describeError } from "./classify";
import type { ReconcileMode, SyncResource } from "./contracts";
import type { Tasks } from "./tasks";

export interface Scheduler {
  // arms the schedules and runs the startup steps, resolving once they are done
  start(): Promise<void>;
  // runs the startup steps again once the run in progress is done
  runStartupSteps(): Promise<void>;
  // a startup step that has not begun yet does not run
  stop(): void;
}

export interface SchedulerDeps {
  readonly tasks: Pick<Tasks, "run" | "submit" | "track" | "recover">;
  readonly keys: SearchKeys;
  readonly shopDetails: Pick<ShopDetails, "refresh">;
  readonly fullReindex: Pick<FullReindex, "missingAliases">;
  readonly settings: IndexSettings;
  // divides 60, the config file checks it
  readonly contentIntervalMinutes: number;
  readonly reconcile: Pick<Reconcile, "running">;
  readonly log: Logger;
}

export const createScheduler = ({
  tasks,
  keys,
  shopDetails,
  fullReindex,
  settings,
  contentIntervalMinutes,
  reconcile,
  log,
}: SchedulerDeps): Scheduler => {
  let jobs: ReadonlyArray<Cron> = [];
  let stopped = false;
  let steps: Promise<void> = Promise.resolve();

  // a run still going keeps its slot. the next one starts where it started, so a skipped tick loses nothing, and a
  // short interval cannot pile runs up behind the one refetch queue
  const reconcileTick = (resources: ReadonlyArray<SyncResource>, modes: ReadonlyArray<ReconcileMode>) => () => {
    const going = reconcile.running();
    for (const resource of resources.filter((r) => resourceEnabled(settings, r))) {
      for (const mode of modes) {
        if (going.some((r) => r.resource === resource && r.mode === mode)) {
          log.info("scheduled reconcile skipped, the last run is still going", { resource, mode });
          continue;
        }
        tasks.submit("sync.reconcile", { resource, since: null, mode });
      }
    }
  };

  // sales move it and no webhook reports that
  const refreshBestSelling = () => tasks.submit("sync.best-selling", {});

  // contracts section e. a slot missed while the process was down is not caught up
  const schedules: ReadonlyArray<readonly [pattern: string, fire: () => void]> = [
    [
      "0 * * * *",
      () => {
        tasks.submit("connection.probe", {});
        void hourlyCheck();
      },
    ],
    ["0 3 * * *", refreshBestSelling],
    ["30 3 * * *", reconcileTick(["collections"], ["updated_at"])],
    ["0 4 * * 0", reconcileTick(["products", "collections"], ["id_diff"])],
    // no webhook tells of a change to content, of a metaobject edit or of a variant metafield set through the api.
    // cron's minute field stops at 59, and an hour is minute 0
    [
      contentIntervalMinutes === 60 ? "0 * * * *" : `*/${contentIntervalMinutes} * * * *`,
      () => {
        reconcileTick(["products"], ["updated_at"])();
        reconcileTick(["articles", "pages"], ["updated_at", "id_diff"])();
      },
    ],
  ];

  // each step fails on its own and the next still runs. a run never rejects, the next one waits for it
  const step = async (name: string, run: () => Promise<Result<unknown, unknown>>) => {
    if (stopped) {
      return;
    }
    try {
      const result = await run();
      if (result.isErr()) {
        log.error("startup step failed", { step: name, error: describeError(result.error) });
      }
    } catch (bug) {
      log.error("startup step crashed", { step: name, error: Panic.is(bug) ? bug.cause : bug });
    }
  };

  const buildMissing = () =>
    fullReindex.missingAliases().then(
      Result.map((missing: ReadonlyArray<SyncResource>) => {
        for (const resource of missing) {
          tasks.submit("sync.full-reindex", { resource, reason: "startup" });
        }
      }),
    );

  // a first build that failed is tried again without a restart, and the config reaches an installation that no
  // afterAuth published to. shop details cached before an uninstall would let a build write the removed data again
  const hourlyCheck = () =>
    tasks.track(() =>
      step("missing aliases", () =>
        shopDetails.refresh().then(
          Result.andThenAsync(() => {
            tasks.submit("config.publish", { reason: "startup" });
            return buildMissing();
          }),
        ),
      ),
    );

  const runSteps = async () => {
    // a reinstall gives the shop a new app installation
    await step("shop details", () => shopDetails.refresh());
    await step("search key", () => keys.parent());
    // with its own retries, the steps after it do not wait
    if (!stopped) {
      tasks.submit("config.publish", { reason: "startup" });
    }
    // builds wait for it anyway, the probe's drift check among them
    await step("abandoned builds", () => tasks.recover());
    await step("probe", () => tasks.run("connection.probe", {}));
    if (!stopped) {
      refreshBestSelling();
    }
    await step("missing aliases", buildMissing);
  };

  // a run that began before the install fails its steps, so the next one waits for it rather than joining it.
  // removing the store's data waits for a run, and a run waiting to start then is refused
  const runStartupSteps = () => {
    steps = steps
      .then(() => tasks.track(runSteps))
      .then((tracked) => {
        if (tracked.isErr()) {
          log.info("startup steps not started", { reason: tracked.error.message });
        }
      });
    return steps;
  };

  return {
    start: () => {
      jobs = schedules.map(([pattern, fire]) => new Cron(pattern, { timezone: "UTC" }, fire));
      return runStartupSteps();
    },
    runStartupSteps,
    stop: () => {
      stopped = true;
      for (const job of jobs) {
        job.stop();
      }
    },
  };
};
