import { z } from "zod";
import { NumericId } from "../domain/ids";

export const SyncResource = z.enum(["products", "collections", "articles", "pages"]);
export type SyncResource = z.infer<typeof SyncResource>;

export const SYNC_RESOURCES: ReadonlyArray<SyncResource> = SyncResource.options;

// inventory items are refetched through the products that own them
export const RefetchResource = z.enum(["products", "collections", "inventory_items"]);
export type RefetchResource = z.infer<typeof RefetchResource>;

export const ReconcileMode = z.enum(["updated_at", "id_diff"]);
export type ReconcileMode = z.infer<typeof ReconcileMode>;

export const BuildReason = z.enum([
  "startup",
  "manual",
  "settings_change",
  "schema_change",
  "cluster_change",
  "namespace_change",
]);
export type BuildReason = z.infer<typeof BuildReason>;

export const PublishReason = z.enum(["startup"]);
export type PublishReason = z.infer<typeof PublishReason>;

export const TaskPayloads = {
  "sync.full-reindex": z.object({ resource: SyncResource, reason: BuildReason }),
  "sync.refetch": z.object({ resource: RefetchResource, ids: z.array(z.string()).readonly() }),
  "sync.reconcile": z.object({ resource: SyncResource, since: z.iso.datetime().nullable(), mode: ReconcileMode }),
  "sync.best-selling": z.object({}),
  // reads the metafield definitions again, rebuilds products when their schema changed and publishes the filters
  "sync.definitions": z.object({}),
  "config.publish": z.object({ reason: PublishReason }),
  "connection.probe": z.object({}),
  "lifecycle.uninstall": z.object({ shopifyShopId: NumericId }),
  "lifecycle.redact-shop": z.object({ shopifyShopId: NumericId }),
  "lifecycle.shop-update": z.object({}),
} as const;

export type TaskName = keyof typeof TaskPayloads;
export type TaskPayload<N extends TaskName> = z.infer<(typeof TaskPayloads)[N]>;
