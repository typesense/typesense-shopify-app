import { Result } from "better-result";
import { Cron } from "croner";
import type { Logger } from "../lib/log";
import type { FullReindex } from "../sync/fullReindex";
import type { SearchKeys } from "../typesense/keys";
import { describeError } from "./classify";
import { type ReconcileMode, SYNC_RESOURCES, type SyncResource } from "./contracts";
import type { Tasks } from "./tasks";

export interface Scheduler {
  // arms the schedules and runs the startup steps, resolving once they are done
  start(): Promise<void>;
  // a startup step that has not begun yet does not run
  stop(): void;
}

export interface SchedulerDeps {
  readonly tasks: Pick<Tasks, "run" | "submit" | "recover">;
  readonly keys: SearchKeys;
  readonly fullReindex: Pick<FullReindex, "missingAliases">;
  readonly log: Logger;
}

export const createScheduler = ({ tasks, keys, fullReindex, log }: SchedulerDeps): Scheduler => {
  let jobs: ReadonlyArray<Cron> = [];
  let stopped = false;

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

  // each step fails on its own and the next still runs
  const step = async (name: string, run: () => Promise<Result<unknown, unknown>>) => {
    if (stopped) {
      return;
    }
    const result = await run();
    if (result.isErr()) {
      log.error("startup step failed", { step: name, error: describeError(result.error) });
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

  return {
    start: async () => {
      jobs = schedules.map(([pattern, fire]) => new Cron(pattern, { timezone: "UTC" }, fire));
      await step("search key", () => keys.parent());
      // with its own retries, the steps after it do not wait
      if (!stopped) {
        tasks.submit("config.publish", { reason: "startup" });
      }
      // builds wait for it anyway, the probe's drift check among them
      await step("abandoned builds", () => tasks.recover());
      await step("probe", () => tasks.run("connection.probe", {}));
      await step("missing aliases", buildMissing);
    },
    stop: () => {
      stopped = true;
      for (const job of jobs) {
        job.stop();
      }
    },
  };
};
