import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { Result } from "better-result";
import { z } from "zod";
import { decodeJson } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { ShopifyAdmin, ShopifyAdminError } from "./admin";
import { BulkOperationFailed } from "./errors";
import type { BulkLine } from "./normalize";

const RunMutation = `#graphql
  mutation typesenseBulkRun($query: String!) {
    bulkOperationRunQuery(query: $query, groupObjects: false) {
      bulkOperation { id status }
      userErrors { field message code }
    }
  }`;

const CancelMutation = `#graphql
  mutation typesenseBulkCancel($id: ID!) {
    bulkOperationCancel(id: $id) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }`;

const StatusQuery = `#graphql
  query typesenseBulkStatus($id: ID!) {
    bulkOperation(id: $id) { id status errorCode objectCount url }
  }`;

// shopify runs at most five bulk queries per app and shop
const RunningQuery = `#graphql
  query typesenseBulkRunning {
    bulkOperations(first: 5, query: "operation_type:query AND (status:created OR status:running)") {
      nodes { id }
    }
  }`;

const UserErrors = z.array(z.object({ message: z.string(), code: z.string().nullish() }));

const RunResult = z.object({
  bulkOperationRunQuery: z
    .object({ bulkOperation: z.object({ id: z.string() }).nullable(), userErrors: UserErrors })
    .nullable(),
});

const CancelResult = z.object({
  bulkOperationCancel: z.object({ userErrors: UserErrors }).nullable(),
});

const RunningResult = z.object({
  bulkOperations: z.object({ nodes: z.array(z.object({ id: z.string() })) }),
});

const StatusResult = z.object({
  bulkOperation: z
    .object({
      status: z.string(),
      errorCode: z.string().nullable(),
      // a 64 bit count, sent as a string
      objectCount: z.union([z.string(), z.number()]).transform(Number),
      url: z.string().nullable(),
    })
    .nullable(),
});

// other keys are the record itself
const LineEnvelope = z.looseObject({ id: z.string().optional(), __parentId: z.string().optional() });

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);

// our choice, shopify names no bound. it covers the start and the cancel, which ignore the caller's signal
const START_TIMEOUT_MS = 2 * 60 * 1000;

export interface BulkResult {
  readonly gid: string;
  readonly objectCount: number;
  // null when the query matched nothing
  readonly url: string | null;
}

export interface BulkSettings {
  readonly pollSeconds: number;
}

export type BulkError = ShopifyAdminError | BulkOperationFailed;

export interface RunOptions<E> {
  readonly signal?: AbortSignal;
  // an error ends the run and cancels the operation
  readonly onStarted?: (gid: string) => Promise<Result<void, E>>;
}

export interface Bulk {
  run<E = never>(query: string, options?: RunOptions<E>): Promise<Result<BulkResult, BulkError | E>>;
  // called by the bulk_operations/finish webhook
  notifyFinished(gid: string): void;
  readLines(
    url: string,
    visit: (line: BulkLine) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<Result<number, BulkOperationFailed | DecodeFailed>>;
}

export interface BulkDeps {
  readonly admin: ShopifyAdmin;
  readonly fetch: typeof fetch;
  readonly log: Logger;
  readonly settings: BulkSettings;
}

interface Waiter {
  // a finish notice that came while no sleep was running
  notified: boolean;
  wake: () => void;
  // shopify reported a final status and there is nothing to cancel
  ended: boolean;
}

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const aborted = (gid: string | null) =>
  Result.err(new BulkOperationFailed({ gid, status: "ABORTED", message: "bulk operation wait aborted" }));

const userErrorText = (errors: z.output<typeof UserErrors>): string =>
  errors.map((e) => (e.code === null || e.code === undefined ? e.message : `${e.code}: ${e.message}`)).join(", ");

const noop = () => undefined;

// ends at the poll interval, a finish notice or an abort
const sleep = (waiter: Waiter, ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (waiter.notified || signal?.aborted === true) {
      waiter.notified = false;
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      waiter.wake = noop;
      waiter.notified = false;
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiter.wake = done;
    signal?.addEventListener("abort", done, { once: true });
  });

// an error thrown by a visitor, kept apart from a failed download
class VisitorThrew {
  constructor(readonly cause: unknown) {}
}

export const createBulk = ({ admin, fetch, log, settings }: BulkDeps): Bulk => {
  const waiters = new Map<string, Waiter>();
  let startsInFlight = 0;

  // ignores the caller's signal, an export shopify started is never lost
  const start = (query: string): Promise<Result<{ gid: string; waiter: Waiter }, BulkError>> =>
    admin
      .graphql(RunMutation, { variables: { query }, schema: RunResult, signal: AbortSignal.timeout(START_TIMEOUT_MS) })
      .then(
        Result.andThen(({ bulkOperationRunQuery: payload }) => {
          if (payload === null || payload.bulkOperation === null || payload.userErrors.length > 0) {
            const message = payload === null ? "no payload" : userErrorText(payload.userErrors);
            return Result.err(new BulkOperationFailed({ gid: null, status: "NOT_STARTED", message }));
          }
          const gid = payload.bulkOperation.id;
          // registered before returning, a fast operation can finish before anyone waits on it
          const waiter: Waiter = { notified: false, wake: noop, ended: false };
          waiters.set(gid, waiter);
          log.info("bulk operation started", { gid });
          return Result.ok({ gid, waiter });
        }),
      );

  // shopify refuses to cancel an operation that already finished
  const cancel = async (gid: string): Promise<void> => {
    const result = await admin.graphql(CancelMutation, {
      variables: { id: gid },
      schema: CancelResult,
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
    const problem = result.match({
      ok: ({ bulkOperationCancel: payload }) =>
        payload === null ? "no payload" : payload.userErrors.length > 0 ? userErrorText(payload.userErrors) : null,
      err: (error) => error.message,
    });
    if (problem === null) {
      log.info("bulk operation cancel requested", { gid });
    } else {
      log.warn("bulk operation cancel failed", { gid, error: problem });
    }
  };

  // a start resent after a lost answer, or a process that stopped, leaves an export nobody waits on.
  // it holds one of the five slots until it ends. one process serves the store, so every untracked export is one
  const sweep = async (signal: AbortSignal | undefined): Promise<void> => {
    const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
    const running = await admin.graphql(RunningQuery, {
      schema: RunningResult,
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    if (running.isErr()) {
      log.warn("bulk operations not listed", { error: running.error.message });
      return;
    }
    // an accepted start has no waiter until its answer arrives. one that finished during the listing has one
    if (startsInFlight > 0) {
      return;
    }
    const strays = running.value.bulkOperations.nodes.filter((op) => !waiters.has(op.id));
    await Promise.all(strays.map((op) => cancel(op.id)));
  };

  // the finish webhook wakes the wait early, polling covers a missed or late webhook
  const wait = (
    gid: string,
    waiter: Waiter,
    signal: AbortSignal | undefined,
  ): Promise<Result<BulkResult, BulkError>> => {
    if (signal?.aborted === true) {
      return Promise.resolve(aborted(gid));
    }
    return admin.graphql(StatusQuery, { variables: { id: gid }, schema: StatusResult, signal }).then(
      Result.andThenAsync(({ bulkOperation: current }): Promise<Result<BulkResult, BulkError>> => {
        if (current === null) {
          waiter.ended = true;
          return Promise.resolve(
            Result.err(new BulkOperationFailed({ gid, status: "MISSING", message: "bulk operation not found" })),
          );
        }
        if (!TERMINAL.has(current.status)) {
          return sleep(waiter, settings.pollSeconds * 1000, signal).then(() => wait(gid, waiter, signal));
        }
        waiter.ended = true;
        if (current.status !== "COMPLETED") {
          const message = current.errorCode ?? current.status.toLowerCase();
          return Promise.resolve(Result.err(new BulkOperationFailed({ gid, status: current.status, message })));
        }
        return Promise.resolve(Result.ok({ gid, objectCount: current.objectCount, url: current.url }));
      }),
    );
  };

  const run: Bulk["run"] = async <E>(query: string, { signal, onStarted }: RunOptions<E> = {}) => {
    const isAborted = () => signal?.aborted === true;
    if (isAborted()) {
      return aborted(null);
    }
    // frees slots before asking for one
    await sweep(signal);
    if (isAborted()) {
      return aborted(null);
    }
    startsInFlight += 1;
    const started = await start(query).finally(() => {
      startsInFlight -= 1;
    });
    if (started.isErr()) {
      return started;
    }
    const { gid, waiter } = started.value;
    try {
      const ready: Result<void, E> = onStarted === undefined ? Result.ok(undefined) : await onStarted(gid);
      if (ready.isErr()) {
        return ready;
      }
      const result = await wait(gid, waiter, signal);
      return result.isErr() && isAborted() ? aborted(gid) : result;
    } finally {
      waiters.delete(gid);
      // one that ends any other way than finishing would hold a bulk slot until it ends
      if (!waiter.ended) {
        await cancel(gid);
      }
    }
  };

  const readLines: Bulk["readLines"] = async (url, visit, signal) => {
    const download = (cause: unknown) =>
      signal?.aborted === true
        ? aborted(null)
        : Result.err(new BulkOperationFailed({ gid: null, status: "DOWNLOAD", message: describe(cause) }));
    const response = await Result.tryPromise({ try: () => fetch(url, { signal }), catch: (cause) => cause });
    if (response.isErr()) {
      return download(response.error);
    }
    const { body, ok, status } = response.value;
    if (!ok) {
      await body?.cancel();
      return download(`download answered ${status}`);
    }
    if (body === null) {
      return Result.ok(0);
    }
    const input = Readable.from(body);
    // readline passes a failed download to the loop. an abort errors the input after the loop has let go of it
    input.on("error", noop);
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    let count = 0;
    try {
      for await (const text of lines) {
        // lines already buffered would otherwise run on after an abort
        if (signal?.aborted === true) {
          return aborted(null);
        }
        if (text.length === 0) {
          continue;
        }
        const parsed = decodeJson(LineEnvelope, text, "bulk jsonl line");
        if (parsed.isErr()) {
          return parsed;
        }
        const { id, __parentId: parentId } = parsed.value;
        await Promise.resolve()
          .then(() => visit({ id: id ?? null, parentId: parentId ?? null, data: parsed.value }))
          .catch((cause: unknown) => {
            throw new VisitorThrew(cause);
          });
        count += 1;
      }
      return signal?.aborted === true ? aborted(null) : Result.ok(count);
    } catch (cause) {
      if (cause instanceof VisitorThrew) {
        throw cause.cause;
      }
      return download(cause);
    } finally {
      lines.close();
      input.destroy();
    }
  };

  return {
    run,
    notifyFinished: (gid) => {
      const waiter = waiters.get(gid);
      if (waiter !== undefined) {
        waiter.notified = true;
        waiter.wake();
      }
    },
    readLines,
  };
};
