import type { SyncResource } from "../tasks/contracts";

export interface DeleteTracking {
  // the ids recorded since tracking started. tracking ends here
  stop(): ReadonlyArray<string>;
}

// deletes received while a build runs reach the old collection only, and the build replays them after its swap.
// ids are kept only while a build of that resource tracks them. a restart loses them and the weekly id_diff reconcile repairs it
export interface DeleteLog {
  record(resource: SyncResource, id: string): void;
  track(resource: SyncResource): DeleteTracking;
}

export const createDeleteLog = (): DeleteLog => {
  const tracked = new Map<SyncResource, Set<string>>();
  return {
    record: (resource, id) => {
      tracked.get(resource)?.add(id);
    },
    track: (resource) => {
      // the build lock allows one build per resource
      if (tracked.has(resource)) {
        throw new Error(`deletes of ${resource} are already tracked`);
      }
      const ids = new Set<string>();
      tracked.set(resource, ids);
      return {
        stop: () => {
          if (tracked.get(resource) === ids) {
            tracked.delete(resource);
          }
          return [...ids];
        },
      };
    },
  };
};
