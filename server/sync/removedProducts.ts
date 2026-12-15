import { Result } from "better-result";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";
import { z } from "zod";
import { batches } from "../lib/batches";
import type { DecodeFailed } from "../lib/errors";
import type { TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import { deleteByFilter, exportWhere, filterIn } from "./write";

// one document per product whose documents the tool removed, with the newest updatedAt in seconds it has seen for the
// product. a read of the product older than that is late
const Removed = z.object({ id: z.string(), updated_at: z.number() });

const removedSchema = (name: string): CollectionCreateSchema => ({
  name,
  fields: [{ name: "updated_at", type: "int64", index: false }],
});

const RECORDS_PER_IMPORT = 10_000;

// a delete names its ids in the url
const IDS_PER_DELETE = 1_000;

export const readRemoved = async (
  cluster: TypesenseCluster,
  name: string,
  ids: ReadonlyArray<string>,
): Promise<Result<ReadonlyMap<string, number>, TypesenseRequestError | DecodeFailed>> => {
  const removed = new Map<string, number>();
  if (ids.length === 0) {
    return Result.ok(removed);
  }
  const read = await exportWhere(
    cluster,
    name,
    { filterBy: filterIn("id", ids), includeFields: "id,updated_at", schema: Removed },
    (doc) => removed.set(doc.id, doc.updated_at),
  );
  return read.map(() => removed);
};

const importRecords = (cluster: TypesenseCluster, name: string, records: ReadonlyArray<z.infer<typeof Removed>>) =>
  cluster.request("collections.documents.import", (c) =>
    c
      .collections<z.infer<typeof Removed>>(name)
      .documents()
      .import([...records], { action: "upsert" }),
  );

// the first write creates the collection
export const recordRemoved = async (
  cluster: TypesenseCluster,
  name: string,
  updatedAt: ReadonlyMap<string, number>,
): Promise<Result<void, TypesenseRequestError>> => {
  for (const records of batches(
    [...updatedAt].map(([id, at]) => ({ id, updated_at: at })),
    RECORDS_PER_IMPORT,
  )) {
    let written = await importRecords(cluster, name, records);
    if (written.isErr() && written.error.isNotFound) {
      const created = await cluster
        .request("collections.create", (c) => c.collections().create(removedSchema(name)))
        .then(
          Result.tryRecover((error: TypesenseRequestError) =>
            error.status === 409 ? Result.ok(null) : Result.err(error),
          ),
        );
      if (created.isErr()) {
        return created;
      }
      written = await importRecords(cluster, name, records);
    }
    if (written.isErr()) {
      return written;
    }
  }
  return Result.ok(undefined);
};

// a products build writes the record whole from its export. the new records go in before the stale ones go, and a
// refetch meanwhile never misses a product the old and the new record both hold
export const replaceRemoved = async (
  cluster: TypesenseCluster,
  name: string,
  updatedAt: ReadonlyMap<string, number>,
): Promise<Result<void, TypesenseRequestError | DecodeFailed>> => {
  const written = await recordRemoved(cluster, name, updatedAt);
  if (written.isErr()) {
    return written;
  }
  const gone: Array<string> = [];
  const listed = await exportWhere(
    cluster,
    name,
    { includeFields: "id", schema: Removed.pick({ id: true }) },
    (doc) => {
      if (!updatedAt.has(doc.id)) {
        gone.push(doc.id);
      }
    },
  );
  if (listed.isErr()) {
    return listed;
  }
  for (const ids of batches(gone, IDS_PER_DELETE)) {
    const deleted = await deleteByFilter(cluster, name, filterIn("id", ids));
    if (deleted.isErr()) {
      return deleted;
    }
  }
  return Result.ok(undefined);
};
