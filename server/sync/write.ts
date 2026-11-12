import { createInterface } from "node:readline";
import { Result } from "better-result";
import type { DocumentImportParameters, DocumentSchema, ImportResponse } from "typesense/lib/Typesense/Documents";
import type { z } from "zod";
import { batches } from "../lib/batches";
import { decodeJson } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import { retrying } from "../lib/retry";
import { absentOnNotFound, type TypesenseCluster } from "../typesense/cluster";
import { TypesenseRequestError } from "../typesense/errors";
import { ImportTimedOut } from "./errors";

const LOGGED_FAILURES = 20;

const RETRY_MIN_MS = 10_000;
const RETRY_SPREAD_MS = 50_000;

export interface ImportSettings {
  readonly documentsPerRequest: number;
  readonly timeoutSeconds: number;
  readonly retrySeconds: number;
}

export interface WriteReport {
  readonly written: number;
  readonly failed: number;
  readonly failures: ReadonlyArray<string>;
}

export const emptyReport: WriteReport = { written: 0, failed: 0, failures: [] };

export const addReports = (a: WriteReport, b: WriteReport): WriteReport => ({
  written: a.written + b.written,
  failed: a.failed + b.failed,
  failures: [...a.failures, ...b.failures].slice(0, LOGGED_FAILURES),
});

export type ImportError = TypesenseRequestError | ImportTimedOut;

// a batch can be resent only with an action that writes the same result twice
export type ImportAction = Extract<DocumentImportParameters["action"], "upsert" | "update">;

// typesense answers one result per document. a document with no result counts as failed
export const reportFromResults = (results: ReadonlyArray<ImportResponse>, submitted: number): WriteReport => {
  const failures = results.flatMap((r) => (r.success ? [] : [`${r.id ?? "?"}: ${r.error}`]));
  const written = results.length - failures.length;
  const missing = submitted - results.length;
  if (missing > 0) {
    failures.push(`?: ${missing} documents got no import result`);
  }
  return { written, failed: submitted - written, failures: failures.slice(0, LOGGED_FAILURES) };
};

const aborted = () =>
  Result.err<never, TypesenseRequestError>(
    new TypesenseRequestError({ operation: "collections.documents.import", status: null, message: "import aborted" }),
  );

export interface ImportOptions {
  readonly action?: ImportAction;
  readonly signal?: AbortSignal;
}

export interface Writer {
  readonly documentsPerRequest: number;
  importDocuments(
    collection: string,
    docs: ReadonlyArray<DocumentSchema>,
    options?: ImportOptions,
  ): Promise<Result<WriteReport, ImportError>>;
}

export interface WriterDeps {
  readonly cluster: TypesenseCluster;
  readonly settings: ImportSettings;
  readonly now: () => number;
}

export const createWriter = ({ cluster, settings, now }: WriterDeps): Writer => {
  const request = (
    collection: string,
    docs: ReadonlyArray<DocumentSchema>,
    action: ImportAction,
    abortSignal: AbortSignal,
  ) =>
    cluster.request("collections.documents.import", (c) =>
      c
        .collections<DocumentSchema>(collection)
        .documents()
        .import(
          [...docs],
          { action, dirty_values: "coerce_or_drop", return_id: true, throwOnFail: false },
          { abortSignal },
        ),
    );

  // an abort or a timeout cancels the request. typesense indexes an import only once its whole body has arrived
  const send = async (
    collection: string,
    docs: ReadonlyArray<DocumentSchema>,
    action: ImportAction,
    signal: AbortSignal | undefined,
  ): Promise<Result<ReadonlyArray<ImportResponse>, ImportError>> => {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), settings.timeoutSeconds * 1000);
    try {
      const sent = await request(
        collection,
        docs,
        action,
        signal === undefined ? timeout.signal : AbortSignal.any([signal, timeout.signal]),
      );
      if (sent.isOk()) {
        return sent;
      }
      if (signal?.aborted === true) {
        return aborted();
      }
      if (timeout.signal.aborted) {
        const message = `import into ${collection} got no answer in ${settings.timeoutSeconds} s`;
        return Result.err(new ImportTimedOut({ collection, timeoutSeconds: settings.timeoutSeconds, message }));
      }
      return sent;
    } finally {
      clearTimeout(timer);
    }
  };

  const importBatch = (
    collection: string,
    docs: ReadonlyArray<DocumentSchema>,
    action: ImportAction,
    signal: AbortSignal | undefined,
  ): Promise<Result<WriteReport, ImportError>> => {
    const retryUntil = now() + settings.retrySeconds * 1000;
    // drawn before deciding, so no retry starts after the window
    let wait = 0;
    return retrying(
      () => send(collection, docs, action, signal),
      {
        // every wait is at least the minimum, which bounds the count
        times: Math.ceil((settings.retrySeconds * 1000) / RETRY_MIN_MS),
        delayMs: () => wait,
        shouldRetry: (error) => {
          wait = RETRY_MIN_MS + Math.random() * RETRY_SPREAD_MS;
          return error._tag === "TypesenseRequestError" && error.retryable && now() + wait <= retryUntil;
        },
      },
      signal,
    ).then(Result.map((results) => reportFromResults(results, docs.length)));
  };

  return {
    documentsPerRequest: settings.documentsPerRequest,
    // upsert is idempotent and a batch resent after a lost response writes the same documents
    importDocuments: async (collection, docs, { action = "upsert", signal } = {}) => {
      let report = emptyReport;
      for (const batch of batches(docs, settings.documentsPerRequest)) {
        if (signal?.aborted === true) {
          return aborted();
        }
        const imported = await importBatch(collection, batch, action, signal);
        if (imported.isErr()) {
          return imported;
        }
        report = addReports(report, imported.value);
      }
      return Result.ok(report);
    },
  };
};

export const filterIn = (field: string, values: ReadonlyArray<string>): string =>
  `${field}:=[${values.map((v) => "`" + v.replaceAll("`", "") + "`").join(",")}]`;

// a missing collection has nothing to delete
export const deleteByFilter = (
  cluster: TypesenseCluster,
  collection: string,
  filterBy: string,
): Promise<Result<number, TypesenseRequestError>> =>
  cluster
    .request("collections.documents.delete", (c) =>
      c.collections(collection).documents().delete({ filter_by: filterBy }),
    )
    .then((result) => absentOnNotFound(result).map((response) => response?.num_deleted ?? 0));

export interface ExportQuery<S extends z.ZodType> {
  readonly filterBy?: string;
  readonly includeFields: string;
  readonly schema: S;
  readonly signal?: AbortSignal;
}

const exportFailed = (cause: unknown) =>
  new TypesenseRequestError({
    operation: "collections.documents.exportStream",
    status: null,
    message: cause instanceof Error ? cause.message : String(cause),
  });

// an export can be as large as the catalog and is read line by line.
// a missing collection reads as empty and the full reindex that creates it fills it
export const exportWhere = async <S extends z.ZodType>(
  cluster: TypesenseCluster,
  collection: string,
  query: ExportQuery<S>,
  visit: (doc: z.output<S>) => void,
): Promise<Result<number, TypesenseRequestError | DecodeFailed>> => {
  const opened = absentOnNotFound(
    await cluster.request("collections.documents.exportStream", (c) =>
      c
        .collections(collection)
        .documents()
        .exportStream({
          ...(query.filterBy === undefined ? {} : { filter_by: query.filterBy }),
          include_fields: query.includeFields,
        }),
    ),
  );
  if (opened.isErr()) {
    return opened;
  }
  if (opened.value === null) {
    return Result.ok(0);
  }
  const input = opened.value;
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  const next = lines[Symbol.asyncIterator]();
  // the client stops timing a stream once its headers arrive
  const idleSeconds = cluster.client.configuration.connectionTimeoutSeconds;
  const idle = setTimeout(
    () => input.destroy(new Error(`export of ${collection} sent nothing for ${idleSeconds} s`)),
    idleSeconds * 1000,
  );
  const stop = () => input.destroy(new Error(`export of ${collection} aborted`));
  query.signal?.addEventListener("abort", stop, { once: true });
  if (query.signal?.aborted === true) {
    stop();
  }
  let count = 0;
  try {
    for (;;) {
      idle.refresh();
      const line = await Result.tryPromise({ try: () => next.next(), catch: exportFailed });
      if (line.isErr()) {
        return line;
      }
      if (line.value.done === true) {
        return Result.ok(count);
      }
      if (line.value.value.length > 0) {
        const doc = decodeJson(query.schema, line.value.value, `${collection} export line`);
        if (doc.isErr()) {
          return doc;
        }
        visit(doc.value);
        count += 1;
      }
    }
  } finally {
    clearTimeout(idle);
    query.signal?.removeEventListener("abort", stop);
    lines.close();
    input.destroy();
  }
};
