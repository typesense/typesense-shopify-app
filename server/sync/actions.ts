import type { Result } from "better-result";
import type { IndexSettings } from "../domain/indexSettings";
import type { Builds } from "../state/builds";
import type { StateStoreError } from "../state/stateStore";
import type { ReconcileMode, SyncResource } from "../tasks/contracts";
import type { Tasks } from "../tasks/tasks";
import { resourceEnabled } from "./fullReindex";

export type ReindexOutcome = "started" | "running" | "disabled";

export interface SyncActions {
  // builds run in the background
  reindex(
    resources: ReadonlyArray<SyncResource>,
  ): ReadonlyArray<{ readonly resource: SyncResource; readonly outcome: ReindexOutcome }>;
  // how many running builds were cancelled
  cancel(resource?: SyncResource): Promise<Result<number, StateStoreError>>;
  // the enabled resources, each reconciled in the background
  reconcileNow(resources: ReadonlyArray<SyncResource>, mode: ReconcileMode): ReadonlyArray<SyncResource>;
}

export interface SyncActionsDeps {
  readonly tasks: Pick<Tasks, "submit">;
  readonly builds: Pick<Builds, "active" | "cancel">;
  readonly settings: IndexSettings;
}

export const createSyncActions = ({ tasks, builds, settings }: SyncActionsDeps): SyncActions => ({
  reindex: (resources) =>
    resources.map((resource) => {
      if (!resourceEnabled(settings, resource)) {
        return { resource, outcome: "disabled" };
      }
      // the task would be discarded as BuildInProgress. this only picks the answer
      if (builds.active().some((b) => b.resource === resource)) {
        return { resource, outcome: "running" };
      }
      tasks.submit("sync.full-reindex", { resource, reason: "manual" });
      return { resource, outcome: "started" };
    }),
  cancel: (resource) => builds.cancel(resource),
  reconcileNow: (resources, mode) => {
    const enabled = resources.filter((resource) => resourceEnabled(settings, resource));
    for (const resource of enabled) {
      tasks.submit("sync.reconcile", { resource, since: null, mode });
    }
    return enabled;
  },
});
