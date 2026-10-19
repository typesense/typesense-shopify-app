import { Result } from "better-result";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";
import { z } from "zod";
import { decode, decodeJson } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { ShopifyAdminError } from "../shopify/admin";
import { absentOnNotFound, type Document, ignoreNotFound, type TypesenseCluster } from "../typesense/cluster";
import type { TypesenseRequestError } from "../typesense/errors";
import type { ShopNamespace } from "../typesense/namespace";
import { resourceName } from "../typesense/naming";
import { type StateData, type StateId, type StateKind, StateKinds } from "./documents";

export type StateStoreError = TypesenseRequestError | ShopifyAdminError | DecodeFailed;

export interface StateEntry<K extends StateKind> {
  readonly id: string;
  readonly data: StateData<K>;
  readonly updatedAt: number;
}

// data is stored, never indexed, so each kind can shape it freely
export const metaSchema = (name: string): CollectionCreateSchema => ({
  name,
  enable_nested_fields: true,
  fields: [
    { name: "kind", type: "string", facet: true },
    { name: "data", type: "object", index: false },
    { name: "updated_at", type: "int64" },
  ],
});

const Envelope = z.object({
  id: z.string(),
  kind: z.string(),
  data: z.unknown(),
  updated_at: z.number(),
});

export interface StateStore {
  collection(): Promise<Result<string, StateStoreError>>;
  // the kind alone decides K, so an id or data of another kind does not widen it
  get<K extends StateKind>(kind: K, id: StateId<NoInfer<K>>): Promise<Result<StateData<K> | null, StateStoreError>>;
  put<K extends StateKind>(
    kind: K,
    id: StateId<NoInfer<K>>,
    data: NoInfer<StateData<K>>,
  ): Promise<Result<void, StateStoreError>>;
  list<K extends StateKind>(kind: K): Promise<Result<ReadonlyArray<StateEntry<K>>, StateStoreError>>;
  remove(id: StateId<StateKind>): Promise<Result<void, StateStoreError>>;
}

export interface StateStoreDeps {
  readonly cluster: TypesenseCluster;
  readonly namespace: ShopNamespace;
  readonly now: () => number;
  readonly log: Logger;
}

export const createStateStore = ({ cluster, namespace, now, log }: StateStoreDeps): StateStore => {
  let created: string | null = null;
  // concurrent first calls share one lookup
  let ensuring: Promise<Result<string, StateStoreError>> | null = null;

  // a concurrent create from another caller is not an error
  const create = (name: string): Promise<Result<string, StateStoreError>> =>
    cluster
      .request("collections.create", (c) => c.collections().create(metaSchema(name)))
      .then(
        Result.tryRecover((error: TypesenseRequestError) =>
          error.status === 409 ? Result.ok(null) : Result.err(error),
        ),
      )
      .then(
        Result.map(() => {
          log.info("state collection created", { name });
          return name;
        }),
      );

  const createIfMissing = (name: string): Promise<Result<string, StateStoreError>> =>
    cluster
      .request("collections.retrieve", (c) => c.collections(name).retrieve())
      .then(absentOnNotFound)
      .then(Result.andThenAsync((existing) => (existing === null ? create(name) : Promise.resolve(Result.ok(name)))));

  // a failed lookup or create is retried on the next call
  const ensure = (): Promise<Result<string, StateStoreError>> =>
    namespace
      .get()
      .then(Result.andThenAsync((ns: string) => createIfMissing(resourceName(ns, "meta"))))
      .then(
        Result.tap((name: string) => {
          created = name;
        }),
      );

  const collection = (): Promise<Result<string, StateStoreError>> =>
    created !== null
      ? Promise.resolve(Result.ok(created))
      : (ensuring ??= ensure().finally(() => {
          ensuring = null;
        }));

  // the collection can vanish underneath, e.g. when the cluster is replaced, so a 404 recreates it and retries once
  const withCollection = async <A>(
    f: (name: string) => Promise<Result<A, StateStoreError>>,
  ): Promise<Result<A, StateStoreError>> => {
    const attempt = () => collection().then(Result.andThenAsync(f));
    const first = await attempt();
    if (first.isErr() && first.error._tag === "TypesenseRequestError" && first.error.isNotFound) {
      created = null;
      return attempt();
    }
    return first;
  };

  // a document that no longer matches its schema is treated as missing
  const read = <K extends StateKind>(kind: K, raw: unknown): StateEntry<K> | null => {
    const entry = decode(Envelope, raw, "state document").andThen((doc) =>
      decode(StateKinds[kind], doc.data, `${kind} state`).map((data): StateEntry<K> => ({
        id: doc.id,
        data,
        updatedAt: doc.updated_at,
      })),
    );
    if (entry.isErr()) {
      log.warn("ignoring unreadable state document", { kind, error: entry.error.message });
      return null;
    }
    return entry.value;
  };

  const readLine = <K extends StateKind>(kind: K, line: string): StateEntry<K> | null =>
    decodeJson(z.unknown(), line, "state document").match({
      ok: (raw) => read(kind, raw),
      err: (error) => {
        log.warn("ignoring unreadable state document", { kind, error: error.message });
        return null;
      },
    });

  // the state is a handful of documents, so the export is read whole
  const list = <K extends StateKind>(kind: K) =>
    withCollection((name) =>
      cluster
        .request("collections.documents.export", (c) =>
          c
            .collections(name)
            .documents()
            .export({ filter_by: `kind:=${kind}` }),
        )
        .then(
          Result.map((jsonl: string): ReadonlyArray<StateEntry<K>> =>
            jsonl
              .split("\n")
              .filter((line) => line.trim().length > 0)
              .flatMap((line) => readLine(kind, line) ?? []),
          ),
        ),
    );

  return {
    collection,
    get: (kind, id) =>
      withCollection((name) =>
        cluster
          .request("collections.documents.retrieve", (c) => c.collections<Document>(name).documents(id).retrieve())
          .then(absentOnNotFound),
      ).then(Result.map((raw) => (raw === null ? null : (read(kind, raw)?.data ?? null)))),
    put: (kind, id, data) =>
      withCollection((name) =>
        cluster
          .request("collections.documents.upsert", (c) =>
            c.collections<Document>(name).documents().upsert({ id, kind, data, updated_at: now() }),
          )
          .then(Result.map(() => undefined)),
      ),
    list,
    remove: (id) =>
      withCollection((name) =>
        cluster
          .request("collections.documents.delete", (c) => c.collections(name).documents(id).delete())
          .then(ignoreNotFound),
      ),
  };
};
