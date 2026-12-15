import { Result } from "better-result";
import { z } from "zod";
import type { IndexSettings } from "../domain/indexSettings";
import { batches } from "../lib/batches";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { ShopifyAdminError } from "../shopify/admin";
import type { Catalog, CollectionMembers, Refetched } from "../shopify/catalog";
import type { OnlineStoreNotFound } from "../shopify/errors";
import type { MetafieldDefinition } from "../domain/metafields";
import {
  type ArticleInput,
  type CollectionInput,
  type MetafieldSelection,
  metafieldSelection,
  type PageInput,
  type ShopifyProductInput,
  withBestSellingRank,
  withCollectionPositions,
} from "../shopify/normalize";
import type { ShopDetails } from "../shopify/shopDetails";
import type { SyncResource } from "../tasks/contracts";
import type { TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { readBoosts, writeBoosts } from "./boostSet";
import { type BoostedProducts, boostWrites, type ProductBoosts, productBoosts } from "./build/boosts";
import { buildArticleDocument, buildCollectionDocument, buildPageDocument } from "./build/content";
import { referencedMetaobjects } from "./build/metafields";
import { type BuildContext, buildProductDocuments, epochSeconds, type ShopContext } from "./build/products";
import { readBestSellingRanks } from "./bestSelling";
import { resourceEnabled, searchable } from "./fullReindex";
import { createMetaobjectReader, type MetaobjectReader } from "./metaobjects";
import { readRemoved } from "./removedProducts";
import type { Indexer, IndexerError } from "./indexer";
import {
  addReports,
  deleteByFilter,
  emptyReport,
  exportWhere,
  filterIn,
  type ImportError,
  type WriteReport,
  type Writer,
} from "./write";

export type RefetchError = ShopifyAdminError | OnlineStoreNotFound | ImportError | IndexerError | TypesenseRequestError;

export type RankRefreshError = ShopifyAdminError | ImportError | DecodeFailed;

export interface RefetchReport extends WriteReport {
  readonly deleted: number;
  readonly stale: number;
}

export const emptyRefetchReport: RefetchReport = { ...emptyReport, deleted: 0, stale: 0 };

export const addRefetchReports = (a: RefetchReport, b: RefetchReport): RefetchReport => ({
  ...addReports(a, b),
  deleted: a.deleted + b.deleted,
  stale: a.stale + b.stale,
});

const Versioned = z.object({ id: z.string(), updated_at: z.number() });
type Versioned = z.infer<typeof Versioned>;

const StoredVariant = Versioned.extend({ product_id: z.string() });
type StoredVariant = z.infer<typeof StoredVariant>;

// the rank is read on its own, not with shopify's product, and a refetch carries it over
const RankedVariant = StoredVariant.extend({
  best_selling_rank: z.number().optional(),
  product_updated_at: z.number().optional(),
});
type RankedVariant = z.infer<typeof RankedVariant>;

const IdOnly = z.object({ id: z.string() });

const StoredRank = z.object({ product_id: z.string(), best_selling_rank: z.number().optional() });

const VariantOf = z.object({ id: z.string(), product_id: z.string() });

// the refresh reads the variants of this many products for each write
const RANKED_PRODUCTS_PER_WRITE = 100;

// a late refetch must not overwrite a newer document
export const freshDocuments = <D extends Versioned>(
  built: ReadonlyArray<D>,
  stored: ReadonlyArray<Versioned>,
): ReadonlyArray<D> => {
  const storedAt = new Map(stored.map((d) => [d.id, d.updated_at]));
  return built.filter((d) => d.updated_at >= (storedAt.get(d.id) ?? 0));
};

// a product as a refetch read it
export interface ProductRead<D> {
  readonly id: string;
  // the product's updatedAt in seconds, null when shopify has deleted it
  readonly updatedAt: number | null;
  // none when shopify hides the product
  readonly docs: ReadonlyArray<D>;
}

export interface ProductWritePlan<D> {
  readonly write: ReadonlyArray<D>;
  readonly stale: number;
  // the variants a written product no longer has
  readonly dropped: ReadonlyArray<string>;
  // the products whose documents go
  readonly removed: ReadonlyArray<string>;
  // the newest updatedAt seen of each removed product. a read that found it hidden gives its own, and one that found it
  // deleted gives the newest the index or the record holds
  readonly hiddenAt: ReadonlyMap<string, number>;
  // written products the record of removed products holds
  readonly shown: ReadonlyArray<string>;
  readonly late: ReadonlySet<string>;
}

// a product read older than the newest the tool has seen, in the index or in the record of removed products, changes
// none of its documents. that holds for a hidden read too, and for a read with a variant older than its document. a
// late read that wrote or removed documents would move the newest back
export const planProductWrite = <D extends StoredVariant>(
  reads: ReadonlyArray<ProductRead<D>>,
  stored: ReadonlyArray<StoredVariant & { readonly product_updated_at?: number }>,
  removedAt: ReadonlyMap<string, number>,
): ProductWritePlan<D> => {
  const storedAt = new Map(stored.map((d) => [d.id, d.updated_at]));
  const newest = new Map(removedAt);
  for (const d of stored) {
    newest.set(d.product_id, Math.max(newest.get(d.product_id) ?? 0, d.product_updated_at ?? 0));
  }
  const isLate = ({ id, updatedAt, docs }: ProductRead<D>) =>
    updatedAt !== null &&
    (updatedAt < (newest.get(id) ?? 0) || docs.some((d) => d.updated_at < (storedAt.get(d.id) ?? 0)));
  const late = new Set(reads.filter(isLate).map((read) => read.id));
  const fresh = reads.filter((read) => !late.has(read.id));
  const write = fresh.flatMap((read) => read.docs);
  const kept = new Set(write.map((d) => d.id));
  const visible = new Set(fresh.filter((read) => read.docs.length > 0).map((read) => read.id));
  const removed = fresh.filter((read) => read.docs.length === 0);
  return {
    write,
    stale: reads.reduce((sum, read) => sum + (late.has(read.id) ? read.docs.length : 0), 0),
    dropped: stored.filter((d) => visible.has(d.product_id) && !kept.has(d.id)).map((d) => d.id),
    removed: removed.map((read) => read.id),
    hiddenAt: new Map(removed.map(({ id, updatedAt }) => [id, updatedAt ?? newest.get(id) ?? 0])),
    shown: [...visible].filter((id) => removedAt.has(id)),
    late,
  };
};

export interface RankReport extends WriteReport {
  // products the best-selling order lists
  readonly ranked: number;
}

export const emptyRankReport: RankReport = { ...emptyReport, ranked: 0 };

export interface RefetchOptions {
  readonly signal?: AbortSignal;
}

export interface Refetch {
  products(ids: ReadonlyArray<string>, options?: RefetchOptions): Promise<Result<RefetchReport, RefetchError>>;
  collections(ids: ReadonlyArray<string>, options?: RefetchOptions): Promise<Result<RefetchReport, RefetchError>>;
  articles(ids: ReadonlyArray<string>, options?: RefetchOptions): Promise<Result<RefetchReport, RefetchError>>;
  pages(ids: ReadonlyArray<string>, options?: RefetchOptions): Promise<Result<RefetchReport, RefetchError>>;
  // the products whose variants reference the items
  inventoryItems(
    inventoryItemIds: ReadonlyArray<string>,
    options?: RefetchOptions,
  ): Promise<Result<RefetchReport, RefetchError>>;
  // reads the best-selling order again and updates the variants whose rank changed
  bestSellingRanks(options?: RefetchOptions): Promise<Result<RankReport, RankRefreshError>>;
}

export interface RefetchDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly shopDetails: ShopDetails;
  readonly settings: IndexSettings;
  readonly catalog: Catalog;
  readonly writer: Writer;
  readonly indexer: Indexer;
  readonly log: Logger;
  readonly now: () => number;
}

interface Base {
  readonly ns: string;
  readonly ctx: ShopContext;
  readonly signal: AbortSignal | undefined;
}

// products and collections are visible through the online store's publication
interface Run extends Base {
  readonly publicationId: string;
  readonly members: Map<string, CollectionMembers | null>;
}

// products are read with the metafield definitions of the moment the run started
interface ProductRun extends Run {
  readonly products: BuildContext;
  readonly selection: MetafieldSelection;
  readonly metaobjects: MetaobjectReader;
}

type Positions = ReadonlyMap<string, ReadonlyMap<string, number>>;

const NO_POSITIONS: ReadonlyMap<string, number> = new Map();

const settled = () => undefined;

export const createRefetch = ({
  cluster,
  namespace,
  shopDetails,
  settings,
  catalog,
  writer,
  indexer,
  log,
  now,
}: RefetchDeps): Refetch => {
  const base = (ns: string, signal: AbortSignal | undefined): Promise<Result<Base, RefetchError>> =>
    shopDetails.get().then(
      Result.map((shop): Base => ({
        ns,
        ctx: { shopCurrency: shop.currencyCode, primaryLocale: shop.primaryLocale, now: now() },
        signal,
      })),
    );

  const start = (ns: string, signal: AbortSignal | undefined): Promise<Result<Run, RefetchError>> =>
    base(ns, signal).then(
      Result.andThenAsync((b: Base) =>
        catalog
          .onlineStorePublicationId()
          .then(Result.map((publicationId: string): Run => ({ ...b, publicationId, members: new Map() }))),
      ),
    );

  const membersOf = async (
    run: Run,
    collectionId: string,
  ): Promise<Result<CollectionMembers | null, ShopifyAdminError>> => {
    if (run.members.has(collectionId)) {
      return Result.ok(run.members.get(collectionId) ?? null);
    }
    const read = await catalog.collectionMembers(collectionId, run.signal);
    if (read.isOk()) {
      run.members.set(collectionId, read.value);
    }
    return read;
  };

  const manualPositions = async (
    run: Run,
    inputs: ReadonlyArray<ShopifyProductInput>,
  ): Promise<Result<Positions, RefetchError>> => {
    const positions = new Map<string, Map<string, number>>();
    const collectionIds = [...new Set(inputs.flatMap((input) => input.collections.map((c) => c.id)))];
    if (!settings.collections || collectionIds.length === 0) {
      return Result.ok(positions);
    }
    const manual: Array<string> = [];
    const listed = await exportWhere(
      cluster,
      resourceName(run.ns, "collections"),
      {
        filterBy: `${filterIn("id", collectionIds)} && ${filterIn("sort_order", ["MANUAL"])}`,
        includeFields: "id",
        schema: IdOnly,
      },
      (doc) => manual.push(doc.id),
    );
    if (listed.isErr()) {
      return listed;
    }
    const wanted = new Set(inputs.map((input) => input.id));
    for (const collectionId of manual) {
      const members = await membersOf(run, collectionId);
      if (members.isErr()) {
        return members;
      }
      for (const [i, productId] of (members.value?.productIds ?? []).entries()) {
        if (wanted.has(productId)) {
          const byCollection = positions.get(productId) ?? new Map<string, number>();
          byCollection.set(collectionId, i + 1);
          positions.set(productId, byCollection);
        }
      }
    }
    return Result.ok(positions);
  };

  const inBatches = async (
    resource: SyncResource,
    ids: ReadonlyArray<string>,
    batch: (ids: ReadonlyArray<string>) => Promise<Result<RefetchReport, RefetchError>>,
  ): Promise<Result<RefetchReport, RefetchError>> => {
    let report = emptyRefetchReport;
    for (const page of batches(ids, catalog.idsPerRequest)) {
      const done = await batch(page);
      if (done.isErr()) {
        return done;
      }
      report = addRefetchReports(report, done.value);
    }
    log.info(`${resource} refetched`, {
      ids: ids.length,
      written: report.written,
      failed: report.failed,
      deleted: report.deleted,
      stale: report.stale,
    });
    return Result.ok(report);
  };

  // the boost terms of each product read come back with the report, and no terms for a product the batch removes. a
  // late product is left out and keeps its boosts. a search & discovery boost edit moves the product's updatedAt and
  // not its variants'
  const productBatch = async (
    run: ProductRun,
    alias: string,
    ids: ReadonlyArray<string>,
  ): Promise<Result<{ report: RefetchReport; boosts: ReadonlyArray<ProductBoosts> }, RefetchError>> => {
    const refetched = await catalog.refetchProducts(run.publicationId, ids, run.selection, run.signal);
    if (refetched.isErr()) {
      return refetched;
    }
    const inputs = refetched.value.flatMap((r) => (r.input === null ? [] : [r.input]));
    const resolved = await run.metaobjects.read(
      inputs.flatMap((input) => referencedMetaobjects(input, run.products.metafields)),
      run.signal,
    );
    if (resolved.isErr()) {
      return resolved;
    }
    const stored: Array<RankedVariant> = [];
    if (inputs.length > 0) {
      const read = await exportWhere(
        cluster,
        alias,
        {
          filterBy: filterIn(
            "product_id",
            inputs.map((input) => input.id),
          ),
          includeFields: "id,product_id,updated_at,best_selling_rank,product_updated_at",
          schema: RankedVariant,
        },
        (doc) => stored.push(doc),
      );
      if (read.isErr()) {
        return read;
      }
    }
    // read after the documents. a removal writes the record before it deletes them
    const record = resourceName(run.ns, "removed");
    const removedAt = await readRemoved(
      cluster,
      record,
      inputs.map((input) => input.id),
    );
    if (removedAt.isErr()) {
      return removedAt;
    }
    const ranks = new Map(
      stored.flatMap((d) => (d.best_selling_rank === undefined ? [] : [[d.product_id, d.best_selling_rank] as const])),
    );
    const positions = await manualPositions(run, inputs);
    if (positions.isErr()) {
      return positions;
    }
    const reads = refetched.value.map(({ id, input }) => ({
      id,
      updatedAt: input === null ? null : epochSeconds(input.updatedAt),
      docs:
        input === null
          ? []
          : buildProductDocuments(
              withBestSellingRank(
                withCollectionPositions(input, positions.value.get(input.id) ?? NO_POSITIONS),
                ranks.get(input.id) ?? null,
              ),
              settings,
              run.products,
            ),
    }));
    const plan = planProductWrite(reads, stored, removedAt.value);
    const imported = await writer.importDocuments(alias, plan.write, { signal: run.signal });
    if (imported.isErr()) {
      return imported;
    }
    const gone = await indexer.removeProducts(plan.removed, plan.hiddenAt);
    if (gone.isErr()) {
      return gone;
    }
    const dropped: Result<number, TypesenseRequestError> =
      plan.dropped.length === 0 ? Result.ok(0) : await deleteByFilter(cluster, alias, filterIn("id", plan.dropped));
    if (dropped.isErr()) {
      return dropped;
    }
    // once the documents are written, and a refetch between the two finds both
    const forgotten: Result<number, TypesenseRequestError> =
      plan.shown.length === 0 ? Result.ok(0) : await deleteByFilter(cluster, record, filterIn("id", plan.shown));
    if (forgotten.isErr()) {
      return forgotten;
    }
    const indexed = new Set(plan.write.map((d) => d.product_id));
    return Result.ok({
      report: { ...imported.value, deleted: gone.value + dropped.value, stale: plan.stale },
      boosts: [
        ...inputs.filter((input) => indexed.has(input.id)).map((input) => productBoosts(input)),
        ...plan.removed.map((id) => ({ id, terms: [] })),
      ],
    });
  };

  // a resource the full reindex has not built yet has nothing to refetch
  const whenLive = (
    alias: string,
    f: () => Promise<Result<RefetchReport, RefetchError>>,
  ): Promise<Result<RefetchReport, RefetchError>> =>
    searchable(cluster, alias).then(
      Result.andThenAsync((found: boolean) => (found ? f() : Promise.resolve(Result.ok(emptyRefetchReport)))),
    );

  const productRun = (run: Run, definitions: ReadonlyArray<MetafieldDefinition>): ProductRun => {
    const metaobjects = createMetaobjectReader(catalog);
    return {
      ...run,
      products: { ...run.ctx, metafields: definitions, metaobjects: metaobjects.known },
      selection: metafieldSelection(definitions),
      metaobjects,
    };
  };

  const refetchProducts = async (
    run: Run,
    alias: string,
    ids: ReadonlyArray<string>,
  ): Promise<Result<RefetchReport, RefetchError>> => {
    if (ids.length === 0) {
      return Result.ok(emptyRefetchReport);
    }
    const definitions = await catalog.metafieldDefinitions(run.signal);
    if (definitions.isErr()) {
      return definitions;
    }
    const set = resourceName(run.ns, "boosts");
    const read = await readBoosts(cluster, set);
    if (read.isErr()) {
      return read;
    }
    // each batch writes what changed against this read. runs never overlap, and only a products build writes the set
    // meanwhile, whose reconcile refetches what changed during it. null until the first products build makes the set
    let boosted: BoostedProducts | null = read.value;
    const products = productRun(run, definitions.value);
    return inBatches("products", ids, async (page) => {
      const done = await productBatch(products, alias, page);
      if (done.isErr() || boosted === null) {
        return done.map(({ report }) => report);
      }
      const { next, ...writes } = boostWrites(boosted, done.value.boosts);
      const written = await writeBoosts(cluster, set, writes);
      if (written.isOk()) {
        boosted = next;
      }
      return written.map(() => done.value.report);
    });
  };

  // collections, articles and pages: one document per id, deleted when shopify no longer shows it
  const writeFlat = async <A>(
    run: Base,
    alias: string,
    ids: ReadonlyArray<string>,
    refetched: ReadonlyArray<Refetched<A>>,
    build: (input: A) => Versioned | null,
  ): Promise<Result<RefetchReport, RefetchError>> => {
    const docs = refetched.flatMap((r) => {
      const doc = r.input === null ? null : build(r.input);
      return doc === null ? [] : [doc];
    });
    const shown = new Set(docs.map((d) => d.id));
    const stored: Array<Versioned> = [];
    if (shown.size > 0) {
      const read = await exportWhere(
        cluster,
        alias,
        { filterBy: filterIn("id", [...shown]), includeFields: "id,updated_at", schema: Versioned },
        (doc) => stored.push(doc),
      );
      if (read.isErr()) {
        return read;
      }
    }
    const fresh = freshDocuments(docs, stored);
    const imported = await writer.importDocuments(alias, fresh, { signal: run.signal });
    if (imported.isErr()) {
      return imported;
    }
    const hidden = ids.filter((id) => !shown.has(id));
    const deleted: Result<number, TypesenseRequestError> =
      hidden.length === 0 ? Result.ok(0) : await deleteByFilter(cluster, alias, filterIn("id", hidden));
    return deleted.map((count) => ({ ...imported.value, deleted: count, stale: docs.length - fresh.length }));
  };

  const collectionBatch = (run: Run, alias: string, ids: ReadonlyArray<string>) =>
    catalog
      .refetchCollections(run.publicationId, ids, run.signal)
      .then(
        Result.andThenAsync((refetched: ReadonlyArray<Refetched<CollectionInput>>) =>
          writeFlat(run, alias, ids, refetched, (input) => buildCollectionDocument(input, run.ctx)),
        ),
      );

  // the update payload has no member list, shopify and the index are compared instead
  const membershipChanges = async (
    run: Run,
    collectionId: string,
  ): Promise<Result<ReadonlyArray<string>, RefetchError>> => {
    const members = await membersOf(run, collectionId);
    if (members.isErr()) {
      return members;
    }
    const listed = await indexer.productsInCollection(collectionId);
    if (listed.isErr()) {
      return listed;
    }
    const indexed = new Set(listed.value);
    if (members.value === null) {
      return Result.ok([...indexed]);
    }
    const current = new Set(members.value.productIds);
    if (members.value.sortOrder === "MANUAL") {
      return Result.ok([...new Set([...current, ...indexed])]);
    }
    return Result.ok([
      ...[...current].filter((id) => !indexed.has(id)),
      ...[...indexed].filter((id) => !current.has(id)),
    ]);
  };

  const refetchCollections = async (
    run: Run,
    alias: string,
    ids: ReadonlyArray<string>,
  ): Promise<Result<RefetchReport, RefetchError>> => {
    let report = emptyRefetchReport;
    for (const batch of batches(ids, catalog.idsPerRequest)) {
      const done = await collectionBatch(run, alias, batch);
      if (done.isErr()) {
        return done;
      }
      report = addRefetchReports(report, done.value);
    }
    // after the collections are written, the product refetch reads their sort order back
    const affected = new Set<string>();
    for (const id of ids) {
      const changed = await membershipChanges(run, id);
      if (changed.isErr()) {
        return changed;
      }
      for (const productId of changed.value) {
        affected.add(productId);
      }
    }
    log.info("collections refetched", {
      ids: ids.length,
      written: report.written,
      failed: report.failed,
      deleted: report.deleted,
      stale: report.stale,
      products: affected.size,
    });
    if (affected.size === 0) {
      return Result.ok(report);
    }
    const products = resourceName(run.ns, "products");
    return whenLive(products, () => refetchProducts(run, products, [...affected])).then(
      Result.map((refetched: RefetchReport) => addRefetchReports(report, refetched)),
    );
  };

  // one run at a time. a run reads shopify only after the previous run has written
  let previous: Promise<unknown> = Promise.resolve();
  const oneAtATime = <A>(work: () => Promise<A>): Promise<A> => {
    const run = previous.then(work, work);
    previous = run.then(settled, settled);
    return run;
  };

  const refetchArticles = (run: Base, alias: string, ids: ReadonlyArray<string>) =>
    inBatches("articles", ids, (page) =>
      catalog
        .refetchArticles(page, run.signal)
        .then(
          Result.andThenAsync((refetched: ReadonlyArray<Refetched<ArticleInput>>) =>
            writeFlat(run, alias, page, refetched, (input) => buildArticleDocument(input, settings, run.ctx)),
          ),
        ),
    );

  const refetchPages = (run: Base, alias: string, ids: ReadonlyArray<string>) =>
    inBatches("pages", ids, (page) =>
      catalog
        .refetchPages(page, run.signal)
        .then(
          Result.andThenAsync((refetched: ReadonlyArray<Refetched<PageInput>>) =>
            writeFlat(run, alias, page, refetched, (input) => buildPageDocument(input, run.ctx)),
          ),
        ),
    );

  const refetch =
    <R extends Base>(
      resource: SyncResource,
      begin: (ns: string, signal: AbortSignal | undefined) => Promise<Result<R, RefetchError>>,
      f: (run: R, alias: string, ids: ReadonlyArray<string>) => Promise<Result<RefetchReport, RefetchError>>,
    ) =>
    async (
      ids: ReadonlyArray<string>,
      { signal }: RefetchOptions = {},
    ): Promise<Result<RefetchReport, RefetchError>> => {
      const unique = [...new Set(ids)];
      if (unique.length === 0 || !resourceEnabled(settings, resource)) {
        return Result.ok(emptyRefetchReport);
      }
      return oneAtATime(async () => {
        const ns = await namespace.get();
        if (ns.isErr()) {
          return ns;
        }
        const alias = resourceName(ns.value, resource);
        return whenLive(alias, () =>
          begin(ns.value, signal).then(Result.andThenAsync((run: R) => f(run, alias, unique))),
        );
      });
    };

  const refetchInventoryItems = (
    run: Run,
    alias: string,
    inventoryItemIds: ReadonlyArray<string>,
  ): Promise<Result<RefetchReport, RefetchError>> =>
    catalog
      .inventoryItemProducts(inventoryItemIds, run.signal)
      .then(Result.andThenAsync((productIds: ReadonlyArray<string>) => refetchProducts(run, alias, productIds)));

  const refreshRanks = async (
    alias: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<RankReport, RankRefreshError>> => {
    const ranks = await readBestSellingRanks(catalog, signal);
    if (ranks.isErr()) {
      return ranks;
    }
    // null removes the field, which a sort then puts last. held per product, a product can have many variants
    const changed = new Map<string, number | null>();
    const read = await exportWhere(
      cluster,
      alias,
      { includeFields: "product_id,best_selling_rank", schema: StoredRank, signal },
      (doc) => {
        const rank = ranks.value.get(doc.product_id) ?? null;
        if (rank !== (doc.best_selling_rank ?? null)) {
          changed.set(doc.product_id, rank);
        }
      },
    );
    if (read.isErr()) {
      return read;
    }
    let written = emptyReport;
    for (const products of batches([...changed.keys()], RANKED_PRODUCTS_PER_WRITE)) {
      const variants: Array<{ readonly id: string; readonly best_selling_rank: number | null }> = [];
      const listed = await exportWhere(
        cluster,
        alias,
        { filterBy: filterIn("product_id", products), includeFields: "id,product_id", schema: VariantOf, signal },
        (doc) => variants.push({ id: doc.id, best_selling_rank: changed.get(doc.product_id) ?? null }),
      );
      if (listed.isErr()) {
        return listed;
      }
      const imported = await writer.importDocuments(alias, variants, { action: "update", signal });
      if (imported.isErr()) {
        return imported;
      }
      written = addReports(written, imported.value);
    }
    const report = { ...written, ranked: ranks.value.size };
    log.info("best-selling order refreshed", {
      ranked: report.ranked,
      written: report.written,
      failed: report.failed,
    });
    return Result.ok(report);
  };

  const bestSellingRanks = ({ signal }: RefetchOptions = {}): Promise<Result<RankReport, RankRefreshError>> =>
    oneAtATime(async () => {
      const ns = await namespace.get();
      if (ns.isErr()) {
        return ns;
      }
      const alias = resourceName(ns.value, "products");
      return searchable(cluster, alias).then(
        Result.andThenAsync((found: boolean) =>
          found ? refreshRanks(alias, signal) : Promise.resolve(Result.ok(emptyRankReport)),
        ),
      );
    });

  return {
    bestSellingRanks,
    products: refetch("products", start, refetchProducts),
    collections: refetch("collections", start, refetchCollections),
    articles: refetch("articles", base, refetchArticles),
    pages: refetch("pages", base, refetchPages),
    inventoryItems: refetch("products", start, refetchInventoryItems),
  };
};
