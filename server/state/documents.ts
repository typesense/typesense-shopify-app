import { z } from "zod";
import { IndexSettings } from "../domain/indexSettings";
import { BuildReason } from "../tasks/contracts";

export const BuildStatus = z.enum(["PENDING", "RUNNING", "SWAPPING", "DONE", "FAILED", "CANCELLED"]);
export type BuildStatus = z.infer<typeof BuildStatus>;

export const ACTIVE_BUILD_STATUSES: ReadonlyArray<BuildStatus> = ["PENDING", "RUNNING", "SWAPPING"];

export const isActiveBuild = (status: BuildStatus): boolean => ACTIVE_BUILD_STATUSES.includes(status);

export const BuildState = z.object({
  resource: z.string(),
  status: BuildStatus,
  reason: BuildReason,
  physicalName: z.string(),
  bulkOperationGid: z.string().optional(),
  docsWritten: z.number(),
  docsFailed: z.number(),
  error: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type BuildState = z.infer<typeof BuildState>;

export const ReconcileState = z.object({
  lastStartedAt: z.iso.datetime(),
  lastFinishedAt: z.iso.datetime().optional(),
});
export type ReconcileState = z.infer<typeof ReconcileState>;

// settings are the ones the documents were built from, absent on an index built before they were recorded
export const SchemaState = z.object({ schemaHash: z.string(), settings: IndexSettings.partial().optional() });
export type SchemaState = z.infer<typeof SchemaState>;

export const SearchKeyState = z.object({ id: z.number(), value: z.string() });
export type SearchKeyState = z.infer<typeof SearchKeyState>;

export const WebhookState = z.object({ lastReceivedAt: z.string() });
export type WebhookState = z.infer<typeof WebhookState>;

// debounced refetches, readable from outside the process
export const RefetchState = z.object({
  runs: z.number(),
  lastIds: z.array(z.string()),
  lastFinishedAt: z.string(),
});
export type RefetchState = z.infer<typeof RefetchState>;

export const REFETCH_IDS_KEPT = 100;

interface StateShapes {
  readonly build: BuildState;
  readonly reconcile: ReconcileState;
  readonly schema: SchemaState;
  readonly key: SearchKeyState;
  readonly webhook: WebhookState;
  readonly refetch: RefetchState;
}

export type StateKind = keyof StateShapes;
export type StateData<K extends StateKind> = StateShapes[K];

// a mapped type, so indexing it with a generic kind keeps the schema tied to its data
export const StateKinds: { readonly [K in StateKind]: z.ZodType<StateShapes[K]> } = {
  build: BuildState,
  reconcile: ReconcileState,
  schema: SchemaState,
  key: SearchKeyState,
  webhook: WebhookState,
  refetch: RefetchState,
};

// every id starts with its kind, so a document cannot be stored under another kind's id
export type StateId<K extends StateKind> = `${K}:${string}`;

// one entry per kind: its fixed id, or a builder for its ids
type StateIdContract = { readonly [K in StateKind]: StateId<K> | ((...parts: never[]) => StateId<K>) };

export const stateIds = {
  build: (resource: string, buildId: string) => `build:${resource}:${buildId}` as const,
  reconcile: (resource: string, mode: string) => `reconcile:${resource}:${mode}` as const,
  schema: (resource: string) => `schema:${resource}` as const,
  key: "key:search",
  webhook: (topic: string) => `webhook:${topic}` as const,
  refetch: (resource: string) => `refetch:${resource}` as const,
} as const satisfies StateIdContract;
