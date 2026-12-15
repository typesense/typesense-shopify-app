import { Result } from "better-result";
import type { CollectionSchema } from "typesense/lib/Typesense/Collection";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";
import type { DocumentSchema } from "typesense/lib/Typesense/Documents";
import type { IndexSettings } from "../domain/indexSettings";
import type { MetafieldDefinition } from "../domain/metafields";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { ShopifyAdminError } from "../shopify/admin";
import type { Bulk, BulkError } from "../shopify/bulk";
import { type BulkGroup, type PageOptions, stageBulk } from "../shopify/bulkStaging";
import type { Catalog } from "../shopify/catalog";
import type { OnlineStoreNotFound } from "../shopify/errors";
import {
  articlesBulkQuery,
  type BulkLine,
  collectionsBulkQuery,
  decodeBulkArticle,
  decodeBulkCollection,
  decodeBulkPage,
  type MetafieldSelection,
  metafieldSelection,
  normalizeArticle,
  normalizeCollection,
  normalizePage,
  normalizeProduct,
  pagesBulkQuery,
  productsBulkQuery,
  rawFromBulk,
  type ShopifyProductInput,
  withBestSellingRank,
  withCollectionPositions,
} from "../shopify/normalize";
import type { ShopDetails } from "../shopify/shopDetails";
import type { Builds } from "../state/builds";
import { stateIds } from "../state/documents";
import type { BuildInProgress, BuildNotFound } from "../state/errors";
import type { StateStore, StateStoreError } from "../state/stateStore";
import { type BuildReason, SYNC_RESOURCES, type SyncResource } from "../tasks/contracts";
import { absentOnNotFound, type Call, ignoreNotFound, type TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { isPhysicalOf, physicalName, resourceName } from "../typesense/naming";
import { readBoosts, replaceBoosts } from "./boostSet";
import { groupBoosts, productBoosts, type ProductBoosts } from "./build/boosts";
import { buildArticleDocument, buildCollectionDocument, buildPageDocument } from "./build/content";
import { referencedMetaobjects } from "./build/metafields";
import { type BuildContext, buildProductDocuments, epochSeconds } from "./build/products";
import { changedSettings, documentSettings } from "./build/settings";
import { type BestSellingRanks, readBestSellingRanks } from "./bestSelling";
import type { DeleteLog, DeleteTracking } from "./deleteLog";
import { BuildCancelled, BuildFinishFailed, type FinishCause } from "./errors";
import type { Indexer, IndexerError } from "./indexer";
import { createMetaobjectReader, type MetaobjectReader } from "./metaobjects";
import { replaceRemoved } from "./removedProducts";
import { articlesSchema, collectionsSchema, pagesSchema } from "./schema/content";
import { schemaHash } from "./schema/hash";
import { productsSchema, type SchemaContext } from "./schema/products";
import { addReports, emptyReport, type ImportError, type WriteReport, type Writer } from "./write";

export type FullReindexError =
  | ShopifyAdminError
  | OnlineStoreNotFound
  | BulkError
  | DecodeFailed
  | ImportError
  | BuildInProgress
  | BuildNotFound
  | StateStoreError
  | BuildCancelled
  | BuildFinishFailed;

export interface BuildOutcome {
  readonly buildId: string;
  readonly resource: SyncResource;
  readonly startedAt: string;
  readonly report: WriteReport;
}

export interface RunOptions {
  readonly signal?: AbortSignal;
}

export interface FullReindex {
  // null when the resource is not indexed, or when a startup build finds its index built or being built
  run(
    resource: SyncResource,
    reason: BuildReason,
    options?: RunOptions,
  ): Promise<Result<BuildOutcome | null, FullReindexError>>;
  // at boot, before any build can start
  recoverAbandoned(): Promise<Result<number, TypesenseRequestError | StateStoreError>>;
  missingAliases(): Promise<Result<ReadonlyArray<SyncResource>, TypesenseRequestError | ShopifyAdminError>>;
  drift(): Promise<Result<ReadonlyArray<Drift>, TypesenseRequestError | StateStoreError>>;
  // takes the deleted synonym and curation sets off the live collections
  unlinkDeletedSets(): Promise<Result<void, TypesenseRequestError | ShopifyAdminError>>;
}

// a built resource whose schema or documents the current settings would change
export interface Drift {
  readonly resource: SyncResource;
  readonly reason: Extract<BuildReason, "schema_change" | "settings_change">;
}

export interface FullReindexDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly shopDetails: ShopDetails;
  readonly settings: IndexSettings;
  readonly store: StateStore;
  readonly builds: Builds;
  readonly deleteLog: DeleteLog;
  readonly catalog: Catalog;
  readonly bulk: Bulk;
  readonly writer: Writer;
  readonly indexer: Indexer;
  readonly log: Logger;
  readonly now: () => number;
}

// parents per read, within the 100 to 1000 other integrations read
const PAGE_SIZE = 100;

export const resourceEnabled = (settings: IndexSettings, resource: SyncResource): boolean => settings[resource];

// through the alias, a dangling one counts as missing
export const searchable = (cluster: TypesenseCluster, alias: string): Promise<Result<boolean, TypesenseRequestError>> =>
  cluster
    .request("collections.retrieve", (c) => c.collections(alias).retrieve())
    .then((result) => absentOnNotFound(result).map((found) => found !== null));

const SCHEMAS: {
  readonly [R in SyncResource]: (name: string, settings: IndexSettings, ctx: SchemaContext) => CollectionCreateSchema;
} = {
  products: productsSchema,
  collections: (name, _settings, ctx) => collectionsSchema(name, ctx),
  articles: (name, _settings, ctx) => articlesSchema(name, ctx),
  pages: (name, _settings, ctx) => pagesSchema(name, ctx),
};

export const schemaFor = (
  resource: SyncResource,
  name: string,
  settings: IndexSettings,
  ctx: SchemaContext,
): CollectionCreateSchema => SCHEMAS[resource](name, settings, ctx);

// a products index lists the app's boost set, and an index built before it differs and is built again
const indexSchema = (
  resource: SyncResource,
  ns: string,
  name: string,
  settings: IndexSettings,
  ctx: SchemaContext,
): CollectionCreateSchema => {
  const schema = schemaFor(resource, name, settings, ctx);
  return resource === "products" ? { ...schema, curation_sets: [resourceName(ns, "boosts")] } : schema;
};

interface Built {
  readonly docs: ReadonlyArray<DocumentSchema>;
  readonly failures: ReadonlyArray<string>;
}

type Positions = ReadonlyMap<string, ReadonlyMap<string, number>>;

const NO_POSITIONS: ReadonlyMap<string, number> = new Map();

// a page's metaobjects are read before its products are built
const productDocuments = async (
  groups: ReadonlyArray<BulkGroup>,
  settings: IndexSettings,
  b: Pick<Building, "ctx" | "selection" | "metaobjects" | "signal" | "products">,
  positions: Positions,
  ranks: BestSellingRanks,
): Promise<Result<Built, ShopifyAdminError>> => {
  const inputs: Array<ShopifyProductInput> = [];
  const failures: Array<string> = [];
  for (const { parent, descendants } of groups) {
    const raw = rawFromBulk(parent, descendants, b.selection);
    if (raw.isErr()) {
      failures.push(`${parent.id ?? "?"}: ${raw.error.message}`);
      continue;
    }
    inputs.push(normalizeProduct(raw.value));
  }
  const resolved = await b.metaobjects.read(
    inputs.flatMap((input) => referencedMetaobjects(input, b.ctx.metafields)),
    b.signal,
  );
  return resolved.map(() => ({
    docs: inputs.flatMap((input) => {
      const placed = withCollectionPositions(input, positions.get(input.id) ?? NO_POSITIONS);
      const docs = buildProductDocuments(withBestSellingRank(placed, ranks.get(input.id) ?? null), settings, b.ctx);
      const boosted = productBoosts(input);
      if (docs.length === 0) {
        b.products?.hidden.set(input.id, epochSeconds(input.updatedAt));
      } else if (boosted.terms.length > 0) {
        b.products?.boosted.push(boosted);
      }
      return docs;
    }),
    failures,
  }));
};

// one document per line and no children: collections, articles, pages
const flatDocuments = <N>(
  groups: ReadonlyArray<BulkGroup>,
  decodeLine: (line: BulkLine) => Result<N, DecodeFailed>,
  build: (node: N) => DocumentSchema | null,
): Promise<Result<Built, never>> => {
  const docs: Array<DocumentSchema> = [];
  const failures: Array<string> = [];
  for (const { parent } of groups) {
    const node = decodeLine(parent);
    if (node.isErr()) {
      failures.push(`${parent.id ?? "?"}: ${node.error.message}`);
      continue;
    }
    const doc = build(node.value);
    if (doc !== null) {
      docs.push(doc);
    }
  }
  return Promise.resolve(Result.ok({ docs, failures }));
};

interface Building {
  readonly resource: SyncResource;
  readonly buildId: string;
  readonly alias: string;
  readonly physical: string;
  readonly schema: CollectionCreateSchema;
  readonly ctx: BuildContext;
  readonly selection: MetafieldSelection;
  readonly metaobjects: MetaobjectReader;
  readonly signal: AbortSignal;
  readonly tracking: DeleteTracking;
  // what a products build gathers from its export, null for other resources. the boosted products, and the updatedAt of
  // each product it indexes nothing of
  readonly products: {
    readonly boostSet: string;
    readonly boosted: Array<ProductBoosts>;
    readonly removedRecord: string;
    readonly hidden: Map<string, number>;
  } | null;
  swapSent: boolean;
}

interface Started {
  readonly startedAt: string;
  readonly report: WriteReport;
}

type ProgressError = BuildNotFound | StateStoreError;

type WriteError = ImportError | ProgressError | BuildCancelled;

type PopulateError = ShopifyAdminError | OnlineStoreNotFound | BulkError | DecodeFailed | WriteError;

type PrepareError = TypesenseRequestError | PopulateError;

interface Problem {
  readonly step: string;
  readonly cause: FinishCause;
}

type SetField = "synonym_sets" | "curation_sets";

type LinkedSets = { readonly [F in SetField]: ReadonlyArray<string> };

interface DeletedSet {
  readonly field: SetField;
  readonly name: string;
}

interface LiveSets {
  readonly kept: LinkedSets;
  readonly deleted: ReadonlyArray<DeletedSet>;
}

const cancelledError = (b: Building) =>
  new BuildCancelled({ buildId: b.buildId, message: `the ${b.resource} build ${b.buildId} was cancelled` });

export const createFullReindex = ({
  cluster,
  namespace,
  shopDetails,
  settings,
  store,
  builds,
  deleteLog,
  catalog,
  bulk,
  writer,
  indexer,
  log,
  now,
}: FullReindexDeps): FullReindex => {
  const aliasTarget = (alias: string): Promise<Result<string | null, TypesenseRequestError>> =>
    cluster
      .request("aliases.retrieve", (c) => c.aliases(alias).retrieve())
      .then((result) => absentOnNotFound(result).map((found) => found?.collection_name ?? null));

  // only products carry metafields, and a build reads them once for its schema, its query and its documents
  const definitionsFor = (
    resource: SyncResource,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<MetafieldDefinition>, ShopifyAdminError>> =>
    resource === "products" ? catalog.metafieldDefinitions(signal) : Promise.resolve(Result.ok([]));

  const dropCollection = (name: string): Promise<Result<void, TypesenseRequestError>> =>
    cluster.request("collections.delete", (c) => c.collections(name).delete()).then(ignoreNotFound);

  // once its swap is sent the collection may still become the alias target, even after a failed answer
  const dropBuildCollection = async (b: Building): Promise<void> => {
    if (b.swapSent) {
      log.error("build collection kept", { collection: b.physical, reason: "its swap was sent and may take effect" });
      return;
    }
    const dropped = await dropCollection(b.physical);
    if (dropped.isErr()) {
      log.error("build collection not dropped", { collection: b.physical, error: dropped.error.message });
    }
  };

  const buffered = (b: Building) => {
    const pending: Array<DocumentSchema> = [];
    let report = emptyReport;
    let failedSinceProgress = 0;

    const send = async (docs: ReadonlyArray<DocumentSchema>): Promise<Result<void, WriteError>> => {
      const imported =
        docs.length === 0
          ? Result.ok(emptyReport)
          : await writer.importDocuments(b.physical, docs, { signal: b.signal });
      if (imported.isErr()) {
        return imported;
      }
      report = addReports(report, imported.value);
      const failed = imported.value.failed + failedSinceProgress;
      failedSinceProgress = 0;
      return builds.addProgress(b.buildId, imported.value.written, failed);
    };

    return {
      add: async ({ docs, failures }: Built): Promise<Result<void, WriteError>> => {
        // pages of hidden products send nothing and would be read to the end after an abort
        if (b.signal.aborted) {
          return Result.err(cancelledError(b));
        }
        report = addReports(report, { written: 0, failed: failures.length, failures });
        failedSinceProgress += failures.length;
        for (const doc of docs) {
          pending.push(doc);
        }
        while (pending.length >= writer.documentsPerRequest) {
          const sent = await send(pending.splice(0, writer.documentsPerRequest));
          if (sent.isErr()) {
            return sent;
          }
        }
        return Result.ok(undefined);
      },
      flush: (): Promise<Result<WriteReport, WriteError>> => send(pending.splice(0)).then(Result.map(() => report)),
    };
  };

  const exported = async (
    b: Building,
    query: string,
    depth: PageOptions["depth"],
    toDocs: (g: ReadonlyArray<BulkGroup>) => Promise<Result<Built, ShopifyAdminError>>,
  ): Promise<Result<WriteReport, PopulateError>> => {
    const done = await bulk.run(query, {
      signal: b.signal,
      onStarted: (gid) => builds.setBulkOperation(b.buildId, gid),
    });
    if (done.isErr()) {
      return done;
    }
    const { url } = done.value;
    if (url === null) {
      return Result.ok(emptyReport);
    }
    const staged = await stageBulk((visit) => bulk.readLines(url, visit, b.signal));
    if (staged.isErr()) {
      return staged;
    }
    log.info("bulk export staged", { resource: b.resource, buildId: b.buildId, lines: staged.value.lines });
    const buffer = buffered(b);
    try {
      const paged = await staged.value.pages({ pageSize: PAGE_SIZE, depth }, (groups) =>
        toDocs(groups).then(Result.andThenAsync(buffer.add)),
      );
      return paged.isErr() ? paged : await buffer.flush();
    } finally {
      await staged.value.remove();
    }
  };

  const manualPositions = async (signal: AbortSignal): Promise<Result<Positions, ShopifyAdminError>> => {
    if (!settings.collections) {
      return Result.ok(new Map());
    }
    const manual: Array<string> = [];
    const listed = await catalog.collectionSortOrders((c) => {
      if (c.sortOrder === "MANUAL") {
        manual.push(c.id);
      }
    }, signal);
    if (listed.isErr()) {
      return listed;
    }
    const positions = new Map<string, Map<string, number>>();
    for (const collectionId of manual) {
      const members = await catalog.collectionMembers(collectionId, signal);
      if (members.isErr()) {
        return members;
      }
      for (const [i, productId] of (members.value?.productIds ?? []).entries()) {
        const byCollection = positions.get(productId) ?? new Map<string, number>();
        byCollection.set(collectionId, i + 1);
        positions.set(productId, byCollection);
      }
    }
    return Result.ok(positions);
  };

  // the refresh after the swap fills in what a build could not read. only a cancelled build stops here
  const bestSellingRanks = async (b: Building): Promise<Result<BestSellingRanks, ShopifyAdminError>> => {
    const read = await readBestSellingRanks(catalog, b.signal);
    if (read.isOk() || b.signal.aborted) {
      return read;
    }
    log.warn("products built without the best-selling order", { buildId: b.buildId, error: read.error.message });
    return Result.ok(new Map());
  };

  const populateProducts = (b: Building, publicationId: string): Promise<Result<WriteReport, PopulateError>> =>
    manualPositions(b.signal).then(
      Result.andThenAsync((positions: Positions) =>
        bestSellingRanks(b).then(
          Result.andThenAsync((ranks: BestSellingRanks) =>
            exported(b, productsBulkQuery(publicationId, b.selection), 2, (groups) =>
              productDocuments(groups, settings, b, positions, ranks),
            ),
          ),
        ),
      ),
    );

  const populateCollections = (b: Building, publicationId: string): Promise<Result<WriteReport, PopulateError>> =>
    exported(b, collectionsBulkQuery(publicationId), 0, (groups) =>
      flatDocuments(groups, decodeBulkCollection, (node) => buildCollectionDocument(normalizeCollection(node), b.ctx)),
    );

  const published =
    (fill: (b: Building, publicationId: string) => Promise<Result<WriteReport, PopulateError>>) => (b: Building) =>
      catalog.onlineStorePublicationId().then(Result.andThenAsync((publicationId: string) => fill(b, publicationId)));

  // articles and pages need no publication, isPublished is the online store's flag
  const populate: { readonly [R in SyncResource]: (b: Building) => Promise<Result<WriteReport, PopulateError>> } = {
    products: published(populateProducts),
    collections: published(populateCollections),
    articles: (b) =>
      exported(b, articlesBulkQuery, 0, (groups) =>
        flatDocuments(groups, decodeBulkArticle, (node) =>
          buildArticleDocument(normalizeArticle(node), settings, b.ctx),
        ),
      ),
    pages: (b) =>
      exported(b, pagesBulkQuery, 0, (groups) =>
        flatDocuments(groups, decodeBulkPage, (node) => buildPageDocument(normalizePage(node), b.ctx)),
      ),
  };

  const listSets: { readonly [F in SetField]: () => Call<ReadonlyArray<{ readonly name: string }>> } = {
    synonym_sets: () => cluster.request("synonymSets.retrieve", (c) => c.synonymSets().retrieve()),
    curation_sets: () => cluster.request("curationSets.retrieve", (c) => c.curationSets().retrieve()),
  };

  // typesense keeps a deleted set attached, refuses to attach it to another collection and fails every search of a
  // collection that lists a deleted synonym set. a store that attaches no set of a kind needs no right to list that kind
  const splitSets = async (
    field: SetField,
    names: ReadonlyArray<string>,
  ): Promise<Result<{ kept: Array<string>; deleted: Array<DeletedSet> }, TypesenseRequestError>> => {
    if (names.length === 0) {
      return Result.ok({ kept: [], deleted: [] });
    }
    return (await listSets[field]()).map((listed) => {
      const existing = new Set(listed.map((set) => set.name));
      return {
        kept: names.filter((name) => existing.has(name)),
        deleted: names.filter((name) => !existing.has(name)).map((name) => ({ field, name })),
      };
    });
  };

  // null when the alias points nowhere
  const liveCollection = (alias: string): Promise<Result<CollectionSchema | null, TypesenseRequestError>> =>
    cluster.request("collections.retrieve", (c) => c.collections(alias).retrieve()).then(absentOnNotFound);

  const liveSets = async (alias: string): Promise<Result<LiveSets | null, TypesenseRequestError>> => {
    const live = await liveCollection(alias);
    if (live.isErr() || live.value === null) {
      return live.map(() => null);
    }
    const synonyms = await splitSets("synonym_sets", live.value.synonym_sets);
    if (synonyms.isErr()) {
      return synonyms;
    }
    const curations = await splitSets("curation_sets", live.value.curation_sets);
    if (curations.isErr()) {
      return curations;
    }
    return Result.ok({
      kept: { synonym_sets: synonyms.value.kept, curation_sets: curations.value.kept },
      deleted: [...synonyms.value.deleted, ...curations.value.deleted],
    });
  };

  // typesense checks every name of a list before it applies that list, and leaves a list the update does not name as
  // it is
  const linkSets = (
    collection: string,
    sets: Partial<Record<SetField, Array<string>>>,
  ): Promise<Result<void, TypesenseRequestError>> =>
    cluster
      .request("collections.update", (c) => c.collections(collection).update(sets))
      .then(Result.map(() => undefined));

  // read at the swap and not at the start, and a set attached to the live collection during the build carries over
  const carryOnce = async (b: Building): Promise<Result<ReadonlyArray<DeletedSet>, TypesenseRequestError>> => {
    const live = await liveSets(b.alias);
    if (live.isErr() || live.value === null) {
      return live.map(() => []);
    }
    const { kept, deleted } = live.value;
    // the boost set goes last. the last matching rule's sort applies, and a stem rule stems the query every later
    // rule sees
    const boosts = b.products === null ? [] : [b.products.boostSet];
    const curations = [...kept.curation_sets.filter((name) => !boosts.includes(name)), ...boosts];
    return linkSets(b.physical, { synonym_sets: [...kept.synonym_sets], curation_sets: curations }).then(
      Result.map(() => deleted),
    );
  };

  // a set deleted between the read and the link fails the link with a 404, and the second read leaves it out
  const carrySets = (b: Building): Promise<Result<void, TypesenseRequestError>> =>
    carryOnce(b)
      .then((carried) => (carried.isErr() && carried.error.isNotFound ? carryOnce(b) : carried))
      .then(
        Result.map((deleted: ReadonlyArray<DeletedSet>) => {
          for (const { field, name } of deleted) {
            log.info("deleted set left off the new collection", {
              resource: b.resource,
              buildId: b.buildId,
              field,
              name,
            });
          }
        }),
      );

  const swap = async (b: Building): Promise<Result<void, PrepareError>> => {
    if (b.signal.aborted) {
      return Result.err(cancelledError(b));
    }
    const swapping = await builds.setStatus(b.buildId, "SWAPPING");
    if (swapping.isErr()) {
      return swapping;
    }
    if (b.products !== null) {
      const boosted = await replaceBoosts(cluster, b.products.boostSet, groupBoosts(b.products.boosted));
      if (boosted.isErr()) {
        return boosted;
      }
    }
    const carried = await carrySets(b);
    if (carried.isErr()) {
      return carried;
    }
    if (b.signal.aborted) {
      return Result.err(cancelledError(b));
    }
    b.swapSent = true;
    const swapped = await cluster.request("aliases.upsert", (c) =>
      c.aliases().upsert(b.alias, { collection_name: b.physical }),
    );
    if (swapped.isOk()) {
      return Result.ok(undefined);
    }
    // a swap can take effect while its answer is lost, and the alias shows whether it did
    const target = await aliasTarget(b.alias);
    if (target.isOk() && target.value === b.physical) {
      log.warn("alias swapped without an answer", {
        resource: b.resource,
        buildId: b.buildId,
        error: swapped.error.message,
      });
      return Result.ok(undefined);
    }
    return Result.err(swapped.error);
  };

  // the new collection lists the boost set, which typesense refuses to list before it exists. an existing set keeps its
  // rules until the swap
  const boostSetReady = async (b: Building): Promise<Result<void, TypesenseRequestError | DecodeFailed>> => {
    if (b.products === null) {
      return Result.ok(undefined);
    }
    const read = await readBoosts(cluster, b.products.boostSet);
    if (read.isErr() || read.value !== null) {
      return read.map(() => undefined);
    }
    return replaceBoosts(cluster, b.products.boostSet, new Map());
  };

  // the carry reads the live collection's sets at the swap, and a key that cannot list them fails here and not after
  // the export
  const prepare = (b: Building): Promise<Result<Started, PrepareError>> =>
    liveSets(b.alias)
      .then(Result.andThenAsync(() => boostSetReady(b)))
      .then(Result.andThenAsync(() => cluster.request("collections.create", (c) => c.collections().create(b.schema))))
      .then(Result.andThenAsync(() => builds.markRunning(b.buildId)))
      .then(
        Result.andThenAsync((startedAt: string) =>
          populate[b.resource](b).then(Result.map((report: WriteReport): Started => ({ startedAt, report }))),
        ),
      )
      .then(Result.andThenAsync((started: Started) => swap(b).then(Result.map(() => started))));

  const release = async (b: Building, error: FullReindexError): Promise<Result<never, FullReindexError>> => {
    b.tracking.stop();
    const cancelled = b.signal.aborted;
    await dropBuildCollection(b);
    const status = await builds.setStatus(
      b.buildId,
      cancelled ? "CANCELLED" : "FAILED",
      cancelled ? null : error.message,
    );
    if (status.isErr()) {
      log.error("build status not written", { buildId: b.buildId, error: status.error.message });
    }
    if (cancelled) {
      log.info("full reindex cancelled", { resource: b.resource, buildId: b.buildId });
      return Result.err(cancelledError(b));
    }
    log.error("full reindex failed", { resource: b.resource, buildId: b.buildId, error: error.message });
    return Result.err(error);
  };

  const remove: { readonly [R in SyncResource]: (id: string) => Promise<Result<void, IndexerError>> } = {
    products: (id) => indexer.removeProducts([id]).then(Result.map(() => undefined)),
    collections: (id) => indexer.removeCollection(id),
    // no webhook deletes them, the reconcile does
    articles: () => Promise.resolve(Result.ok(undefined)),
    pages: () => Promise.resolve(Result.ok(undefined)),
  };

  const replay = async (resource: SyncResource, ids: ReadonlyArray<string>): Promise<Result<void, IndexerError>> => {
    for (const id of ids) {
      const removed = await remove[resource](id);
      if (removed.isErr()) {
        return removed;
      }
    }
    if (ids.length > 0) {
      log.info("replayed deletes received during the build", { resource, count: ids.length });
    }
    return Result.ok(undefined);
  };

  const dropStale = async (
    alias: string,
    keep: (name: string) => boolean,
  ): Promise<Result<void, TypesenseRequestError>> => {
    const listed = await cluster.request("collections.retrieve", (c) =>
      c.collections().retrieve({ exclude_fields: "fields" }),
    );
    if (listed.isErr()) {
      return listed;
    }
    for (const { name } of listed.value) {
      if (isPhysicalOf(name, alias) && !keep(name)) {
        const dropped = await dropCollection(name);
        if (dropped.isErr()) {
          return dropped;
        }
        log.info("stale collection dropped", { collection: name });
      }
    }
    return Result.ok(undefined);
  };

  const finish = async (b: Building, started: Started): Promise<Result<BuildOutcome, BuildFinishFailed>> => {
    const { report } = started;
    const problems: Array<Problem> = [];
    const check = (step: string, result: Result<unknown, FinishCause>) => {
      if (result.isErr()) {
        problems.push({ step, cause: result.error });
        log.error(`${step} failed after the swap`, {
          resource: b.resource,
          buildId: b.buildId,
          error: result.error.message,
        });
      }
    };
    // the export is the store's truth. the replay records again the deletes it missed
    if (b.products !== null) {
      check("removed products write", await replaceRemoved(cluster, b.products.removedRecord, b.products.hidden));
    }
    check("delete replay", await replay(b.resource, b.tracking.stop()));
    check("stale collection sweep", await dropStale(b.alias, (name) => name === b.physical));
    check(
      "schema hash write",
      await store.put("schema", stateIds.schema(b.resource), {
        schemaHash: schemaHash(b.schema),
        settings: documentSettings(b.resource, settings),
      }),
    );
    const errors = [...report.failures, ...problems.map((p) => `${p.step} failed: ${p.cause.message}`)];
    check(
      "final status write",
      await builds.setStatus(b.buildId, "DONE", errors.length > 0 ? errors.join("\n") : null),
    );
    if (report.failed > 0) {
      log.warn("documents not written", {
        resource: b.resource,
        buildId: b.buildId,
        failed: report.failed,
        first: report.failures,
      });
    }
    const first = problems[0];
    if (first !== undefined) {
      const steps = problems.map((p) => p.step).join(", ");
      return Result.err(
        new BuildFinishFailed({
          buildId: b.buildId,
          resource: b.resource,
          startedAt: started.startedAt,
          cause: first.cause,
          message: `the ${b.resource} build ${b.buildId} is live, then ${steps} failed: ${first.cause.message}`,
        }),
      );
    }
    log.info("full reindex finished", {
      resource: b.resource,
      buildId: b.buildId,
      written: report.written,
      failed: report.failed,
    });
    return Result.ok({ buildId: b.buildId, resource: b.resource, startedAt: started.startedAt, report });
  };

  // a startup build is for a missing index. the hourly check and a retry of the same first build can both start one,
  // and the one that runs second finds the index the other made or is making. a live build lets go of the lock before
  // its record says DONE, and it is checked before the records are read. a newest build with an error, such as a step
  // after the swap that failed, is built again
  const nothingToBuild = async (
    resource: SyncResource,
    alias: string,
  ): Promise<Result<boolean, TypesenseRequestError | StateStoreError>> => {
    const found = await searchable(cluster, alias);
    if (found.isErr() || !found.value) {
      return found;
    }
    if (builds.active().some((build) => build.resource === resource)) {
      return Result.ok(true);
    }
    return (await builds.recent(resource)).map(([newest]) => newest?.status === "DONE" && newest.error === undefined);
  };

  const run: FullReindex["run"] = async (resource, reason, { signal } = {}) => {
    if (!resourceEnabled(settings, resource)) {
      log.info("resource is not indexed, nothing to build", { resource });
      return Result.ok(null);
    }
    const shop = await shopDetails.get();
    if (shop.isErr()) {
      return shop;
    }
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const definitions = await definitionsFor(resource, signal);
    if (definitions.isErr()) {
      return definitions;
    }
    const alias = resourceName(ns.value, resource);
    if (reason === "startup") {
      const skip = await nothingToBuild(resource, alias);
      if (skip.isErr()) {
        return skip;
      }
      if (skip.value) {
        log.info("the index exists, nothing to build", { resource });
        return Result.ok(null);
      }
    }
    const reserved = await builds.reserve(resource, reason, (id) => physicalName(alias, id));
    if (reserved.isErr()) {
      return reserved;
    }
    const { buildId } = reserved.value;
    const physical = physicalName(alias, buildId);
    let tracking: DeleteTracking | undefined;
    let b: Building | undefined;
    let finished = false;
    try {
      tracking = deleteLog.track(resource);
      const metaobjects = createMetaobjectReader(catalog);
      const ctx: BuildContext = {
        shopCurrency: shop.value.currencyCode,
        primaryLocale: shop.value.primaryLocale,
        now: now(),
        metafields: definitions.value,
        metaobjects: metaobjects.known,
      };
      b = {
        resource,
        buildId,
        alias,
        physical,
        schema: indexSchema(resource, ns.value, physical, settings, ctx),
        ctx,
        selection: metafieldSelection(definitions.value),
        metaobjects,
        signal: signal === undefined ? reserved.value.signal : AbortSignal.any([reserved.value.signal, signal]),
        tracking,
        products:
          resource === "products"
            ? {
                boostSet: resourceName(ns.value, "boosts"),
                boosted: [],
                removedRecord: resourceName(ns.value, "removed"),
                hidden: new Map(),
              }
            : null,
        swapSent: false,
      };
      const started = await prepare(b);
      const result = started.isErr() ? await release(b, started.error) : await finish(b, started.value);
      finished = true;
      return result;
    } finally {
      if (!finished) {
        tracking?.stop();
        if (b !== undefined) {
          await dropBuildCollection(b);
        }
        await builds.setStatus(buildId, "FAILED", "the build stopped on an unexpected error");
      }
    }
  };

  const recoverAbandoned: FullReindex["recoverAbandoned"] = async () => {
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const running = new Set(builds.active().map((build) => build.physicalName));
    for (const resource of SYNC_RESOURCES) {
      const alias = resourceName(ns.value, resource);
      const target = await aliasTarget(alias);
      if (target.isErr()) {
        return target;
      }
      const swept = await dropStale(alias, (name) => name === target.value || running.has(name));
      if (swept.isErr()) {
        return swept;
      }
    }
    const abandoned = await builds.abandoned();
    if (abandoned.isErr()) {
      return abandoned;
    }
    for (const build of abandoned.value) {
      const marked = await builds.markAbandoned(build);
      if (marked.isErr()) {
        return marked;
      }
      log.warn("build left by a stopped process marked failed", { resource: build.resource, buildId: build.id });
    }
    return Result.ok(abandoned.value.length);
  };

  const indexed = () => SYNC_RESOURCES.filter((resource) => resourceEnabled(settings, resource));

  const missingAliases: FullReindex["missingAliases"] = async () => {
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const missing: Array<SyncResource> = [];
    for (const resource of indexed()) {
      const found = await searchable(cluster, resourceName(ns.value, resource));
      if (found.isErr()) {
        return found;
      }
      if (!found.value) {
        missing.push(resource);
      }
    }
    return Result.ok(missing);
  };

  const drift: FullReindex["drift"] = async () => {
    const shop = await shopDetails.get();
    if (shop.isErr()) {
      return shop;
    }
    const definitions = await (indexed().includes("products")
      ? catalog.metafieldDefinitions()
      : Promise.resolve(Result.ok([])));
    if (definitions.isErr()) {
      return definitions;
    }
    const ctx: SchemaContext = { primaryLocale: shop.value.primaryLocale, metafields: definitions.value };
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const drifted: Array<Drift> = [];
    for (const resource of indexed()) {
      const alias = resourceName(ns.value, resource);
      const found = await searchable(cluster, alias);
      if (found.isErr()) {
        return found;
      }
      // a running build records the current schema and settings before it lets go of the lock, and a record read
      // while it runs could start a second build once it has finished
      if (!found.value || builds.active().some((build) => build.resource === resource)) {
        continue;
      }
      const stored = await store.get("schema", stateIds.schema(resource));
      if (stored.isErr()) {
        return stored;
      }
      // a missing record is not a difference
      if (stored.value === null) {
        continue;
      }
      if (stored.value.schemaHash !== schemaHash(indexSchema(resource, ns.value, alias, settings, ctx))) {
        drifted.push({ resource, reason: "schema_change" });
        continue;
      }
      // an index built before settings were recorded counts as built with none
      const changed = changedSettings(stored.value.settings ?? {}, documentSettings(resource, settings));
      if (changed.length > 0) {
        log.info("settings changed since the last build", { resource, changed });
        drifted.push({ resource, reason: "settings_change" });
      }
    }
    return Result.ok(drifted);
  };

  // the list is read again just before the update, and a set listed while the sets were read stays. a 404 on that read
  // or the update comes from a build that replaced the collection or a kept set deleted in between, and the update
  // then changed nothing. a second pass reads afresh
  const unlinkFrom = async (
    resource: SyncResource,
    alias: string,
    field: SetField,
    again = false,
  ): Promise<Result<void, TypesenseRequestError>> => {
    const live = await liveCollection(alias);
    if (live.isErr() || live.value === null) {
      return live.map(() => undefined);
    }
    const collection = live.value.name;
    const split = await splitSets(field, live.value[field]);
    if (split.isErr() || split.value.deleted.length === 0) {
      return split.map(() => undefined);
    }
    const deleted = new Set(split.value.deleted.map((set) => set.name));
    const unlinked = await cluster
      .request("collections.retrieve", (c) => c.collections(collection).retrieve())
      .then(
        Result.andThenAsync(async (current: CollectionSchema) => {
          const removed = current[field].filter((name) => deleted.has(name));
          if (removed.length === 0) {
            return Result.ok(removed);
          }
          return linkSets(collection, { [field]: current[field].filter((name) => !deleted.has(name)) }).then(
            Result.map(() => removed),
          );
        }),
      );
    if (unlinked.isErr()) {
      return unlinked.error.isNotFound && !again
        ? unlinkFrom(resource, alias, field, true)
        : Result.err(unlinked.error);
    }
    for (const name of unlinked.value) {
      log.warn("deleted set unlinked from the live collection", { resource, field, name });
    }
    return Result.ok(undefined);
  };

  // each kind on its own. with a key that cannot list one kind, the other kind's deleted sets still come off. one
  // index's error does not leave the others failing every search until the next check
  const unlinkAll: FullReindex["unlinkDeletedSets"] = async () => {
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const unlinked: Array<Result<void, TypesenseRequestError>> = [];
    for (const resource of indexed()) {
      for (const field of ["synonym_sets", "curation_sets"] as const) {
        unlinked.push(await unlinkFrom(resource, resourceName(ns.value, resource), field));
      }
    }
    return unlinked.find((result) => result.isErr()) ?? Result.ok(undefined);
  };

  let unlinking: ReturnType<FullReindex["unlinkDeletedSets"]> | null = null;

  // checks that overlap share one run. typesense refuses a second update of a collection while one runs
  const unlinkDeletedSets: FullReindex["unlinkDeletedSets"] = () =>
    (unlinking ??= unlinkAll().finally(() => {
      unlinking = null;
    }));

  return { run, recoverAbandoned, missingAliases, drift, unlinkDeletedSets };
};
