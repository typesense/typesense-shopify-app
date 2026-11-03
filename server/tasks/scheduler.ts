import { Panic, Result } from "better-result";
import { Cron } from "croner";
import type { Logger } from "../lib/log";
import type { ShopDetails } from "../shopify/shopDetails";
import type { FullReindex } from "../sync/fullReindex";
import type { SearchKeys } from "../typesense/keys";
import { describeError } from "./classify";
import { type ReconcileMode, SYNC_RESOURCES, type SyncResource } from "./contracts";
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
  readonly log: Logger;
}

export const createScheduler = ({ tasks, keys, shopDetails, fullReindex, log }: SchedulerDeps): Scheduler => {
  let jobs: ReadonlyArray<Cron> = [];
  let stopped = false;
  let steps: Promise<void> = Promise.resolve();

  const reconcileAll = (mode: ReconcileMode) => {
    for (const resource of SYNC_RESOURCES) {
      tasks.submit("sync.reconcile", { resource, since: null, mode });
    }
  };

  // contracts section e. a slot missed while the process was down is not caught up
  const schedules: ReadonlyArray<readonly [pattern: string, fire: () => void]> = [
    ["0 * * * *", () => tasks.submit("connection.probe", {})],
    ["30 3 * * *", () => reconcileAll("updated_at")],
    ["0 4 * * 0", () => reconcileAll("id_diff")],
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
