import { Result } from "better-result";
import { z } from "zod";
import { Gid, gidKind, gidToId } from "../domain/ids";
import type { IndexSettings } from "../domain/indexSettings";
import { batches } from "../lib/batches";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { Bulk, BulkError } from "../shopify/bulk";
import { type Catalog, updatedSince } from "../shopify/catalog";
import { productIdsBulkQuery } from "../shopify/normalize";
import { stateIds } from "../state/documents";
import type { StateStore, StateStoreError } from "../state/stateStore";
import type { ReconcileMode, SyncResource } from "../tasks/contracts";
import type { TypesenseCluster } from "../typesense/cluster";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { resourceEnabled, searchable } from "./fullReindex";
import { addRefetchReports, emptyRefetchReport, type Refetch, type RefetchError, type RefetchReport } from "./refetch";
import { exportWhere } from "./write";

export type ReconcileError = RefetchError | BulkError | DecodeFailed | StateStoreError;

export interface ReconcileReport extends RefetchReport {
  readonly resource: SyncResource;
  readonly mode: ReconcileMode;
  readonly since: string | null;
}

export interface ReconcileRunning {
  readonly resource: SyncResource;
  readonly mode: ReconcileMode;
  readonly startedAt: string;
}

export interface ReconcileOptions {
  readonly signal?: AbortSignal;
}

export interface Reconcile {
  // null when the resource is not indexed or not built yet
  run(
    resource: SyncResource,
    since: string | null,
    mode: ReconcileMode,
    options?: ReconcileOptions,
  ): Promise<Result<ReconcileReport | null, ReconcileError>>;
  running(): ReadonlyArray<ReconcileRunning>;
}

export interface ReconcileDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly settings: IndexSettings;
  readonly catalog: Catalog;
  readonly bulk: Bulk;
  // the debouncer's instance. refetch runs one call at a time per instance
  readonly refetch: Refetch;
  readonly store: StateStore;
  readonly log: Logger;
  readonly now: () => number;
}

const MINUTE_MS = 60_000;

// the daily run with an hour to spare
const FALLBACK_MS = 25 * 60 * MINUTE_MS;

export const reconcileSince = (requested: string | null, lastStartedAt: string | null, now: number): string => {
  const from =
    requested !== null
      ? Date.parse(requested)
      : lastStartedAt === null
        ? now - FALLBACK_MS
        : Date.parse(lastStartedAt) - MINUTE_MS;
  return `${new Date(from).toISOString().slice(0, 19)}Z`;
};

const iso = (ms: number) => new Date(ms).toISOString();

const ProductIdLine = z.object({ id: Gid.refine((gid) => gidKind(gid) === "Product", "not a product gid") });
const IndexedProduct = z.object({ product_id: z.string() });
const IndexedId = z.object({ id: z.string() });

type VisitId = (id: string) => void;

export const createReconcile = ({
  cluster,
  namespace,
  settings,
  catalog,
  bulk,
  refetch,
  store,
  log,
  now,
}: ReconcileDeps): Reconcile => {
  const runs = new Set<ReconcileRunning>();

  // a debounced refetch waits behind one page at most
  const refetchAll = async (
    resource: SyncResource,
    ids: ReadonlyArray<string>,
    signal: AbortSignal | undefined,
  ): Promise<Result<RefetchReport, RefetchError>> => {
    let report = emptyRefetchReport;
    for (const page of batches(ids, catalog.idsPerRequest)) {
      const done = await refetch[resource](page, { signal });
      if (done.isErr()) {
        return done;
      }
      report = addRefetchReports(report, done.value);
    }
    return Result.ok(report);
  };

  const updatedAt = async (
    resource: SyncResource,
    since: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<RefetchReport, ReconcileError>> => {
    const ids: Array<string> = [];
    const visit = (id: string) => {
      ids.push(id);
    };
    const query = updatedSince(since);
    const listed =
      resource === "products"
        ? await catalog.productIds(query, visit, signal)
        : await catalog.collectionIds(query, visit, signal);
    if (listed.isErr()) {
      return listed;
    }
    return refetchAll(resource, ids, signal);
  };

  const indexedIds = async (resource: SyncResource, alias: string): Promise<Result<Set<string>, ReconcileError>> => {
    const ids = new Set<string>();
    const read =
      resource === "products"
        ? await exportWhere(cluster, alias, { includeFields: "product_id", schema: IndexedProduct }, (doc) =>
            ids.add(doc.product_id),
          )
        : await exportWhere(cluster, alias, { includeFields: "id", schema: IndexedId }, (doc) => ids.add(doc.id));
    return read.map(() => ids);
  };

  const bulkProductIds = async (
    visit: VisitId,
    signal: AbortSignal | undefined,
  ): Promise<Result<number, ReconcileError>> => {
    const done = await bulk.run(productIdsBulkQuery, { signal });
    if (done.isErr()) {
      return done;
    }
    if (done.value.url === null) {
      return Result.ok(0);
    }
    const failures: Array<DecodeFailed> = [];
    const read = await bulk.readLines(
      done.value.url,
      (line) => {
        if (failures.length > 0) {
          return;
        }
        const product = decode(ProductIdLine, line.data, "bulk product id");
        if (product.isErr()) {
          failures.push(product.error);
        } else {
          visit(gidToId(product.value.id));
        }
      },
      signal,
    );
    const [failed] = failures;
    return failed === undefined ? read : Result.err(failed);
  };

  const shopifyIds = (
    resource: SyncResource,
    visit: VisitId,
    signal: AbortSignal | undefined,
  ): Promise<Result<number, ReconcileError>> =>
    resource === "products" ? bulkProductIds(visit, signal) : catalog.collectionIds(null, visit, signal);

  const idDiff = async (
    resource: SyncResource,
    alias: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<RefetchReport, ReconcileError>> => {
    const indexed = await indexedIds(resource, alias);
    if (indexed.isErr()) {
      return indexed;
    }
    const unmatched = indexed.value;
    const missing: Array<string> = [];
    const listed = await shopifyIds(
      resource,
      (id) => {
        if (!unmatched.delete(id)) {
          missing.push(id);
        }
      },
      signal,
    );
    if (listed.isErr()) {
      return listed;
    }
    // refetch writes what shopify shows and deletes what it no longer has or shows
    return refetchAll(resource, [...missing, ...unmatched], signal);
  };

  const reconcile = async (
    resource: SyncResource,
    mode: ReconcileMode,
    requested: string | null,
    alias: string,
    startedAt: number,
    signal: AbortSignal | undefined,
  ): Promise<Result<ReconcileReport, ReconcileError>> => {
    const id = stateIds.reconcile(resource, mode);
    let since: string | null = null;
    if (mode === "updated_at") {
      const previous = await store.get("reconcile", id);
      if (previous.isErr()) {
        return previous;
      }
      since = reconcileSince(requested, previous.value?.lastStartedAt ?? null, startedAt);
    }
    const report = since === null ? await idDiff(resource, alias, signal) : await updatedAt(resource, since, signal);
    if (report.isErr()) {
      return report;
    }
    // a run that did not finish leaves the bookmark to the next one
    const saved = await store.put("reconcile", id, { lastStartedAt: iso(startedAt), lastFinishedAt: iso(now()) });
    if (saved.isErr()) {
      return saved;
    }
    const { written, failed, deleted, stale } = report.value;
    log.info("reconcile finished", { resource, mode, since, written, failed, deleted, stale });
    return Result.ok({ ...report.value, resource, mode, since });
  };

  const run: Reconcile["run"] = async (resource, requested, mode, { signal } = {}) => {
    if (!resourceEnabled(settings, resource)) {
      log.info("nothing to reconcile, the resource is not indexed", { resource, mode });
      return Result.ok(null);
    }
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const alias = resourceName(ns.value, resource);
    const built = await searchable(cluster, alias);
    if (built.isErr()) {
      return built;
    }
    if (!built.value) {
      log.info("nothing to reconcile, the resource is not built yet", { resource, mode });
      return Result.ok(null);
    }
    const startedAt = now();
    const entry: ReconcileRunning = { resource, mode, startedAt: iso(startedAt) };
    runs.add(entry);
    try {
      return await reconcile(resource, mode, requested, alias, startedAt, signal);
    } finally {
      runs.delete(entry);
    }
  };

  return { run, running: () => [...runs] };
};
