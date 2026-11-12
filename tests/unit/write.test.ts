import { createReadStream } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Redacted } from "@server/lib/redacted";
import type { ProductDocument } from "@server/sync/build/products";
import { createWriter, exportWhere, filterIn, type ImportSettings, reportFromResults } from "@server/sync/write";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import Documents, {
  type DocumentImportParameters,
  type ImportOptions,
  type ImportResponse,
} from "typesense/lib/Typesense/Documents";
import { RequestMalformed, ServerError } from "typesense/lib/Typesense/Errors";

describe("filters", () => {
  it("quotes filter values with backticks", () => {
    expect(filterIn("product_id", ["1", "2"])).toBe("product_id:=[`1`,`2`]");
    expect(filterIn("handle", ["a`b"])).toBe("handle:=[`ab`]");
  });
});

const written = (id: string): ImportResponse => ({ success: true, id });
const rejected = (id: string, error: string): ImportResponse => ({ success: false, id, error, code: 400 });

describe("import results", () => {
  it("counts written and rejected documents", () => {
    const report = reportFromResults([written("1"), rejected("2", "Field `price` must be a float.")], 2);
    expect(report).toEqual({ written: 1, failed: 1, failures: ["2: Field `price` must be a float."] });
  });

  it("counts documents with no result as failed", () => {
    const report = reportFromResults([written("1")], 3);
    expect(report).toEqual({ written: 1, failed: 2, failures: ["?: 2 documents got no import result"] });
  });

  it("keeps the first 20 failures", () => {
    const report = reportFromResults(
      Array.from({ length: 30 }, (_, i) => rejected(String(i), "x")),
      30,
    );
    expect(report.failed).toBe(30);
    expect(report.failures).toHaveLength(20);
  });
});

const cluster: TypesenseCluster = createCluster({
  nodes: [{ host: "localhost", port: 1, protocol: "http" }],
  nearestNode: null,
  apiKey: new Redacted("x"),
});

type Reply = (documents: ReadonlyArray<object>, signal: AbortSignal | null) => Promise<ImportResponse[]>;

// answers each import with the next reply, never reaching a server
const scripted = (replies: ReadonlyArray<Reply>) => {
  const seen: Array<DocumentImportParameters | undefined> = [];
  const signals: Array<AbortSignal | null> = [];
  const sizes: Array<number> = [];
  // documents are imported as arrays and only that overload answers
  function scriptedImport(
    documents: string,
    options?: DocumentImportParameters,
    importOptions?: ImportOptions,
  ): Promise<string>;
  function scriptedImport(
    documents: object[],
    options?: DocumentImportParameters,
    importOptions?: ImportOptions,
  ): Promise<ImportResponse[]>;
  function scriptedImport(
    documents: string | object[],
    options?: DocumentImportParameters,
    importOptions?: ImportOptions,
  ): Promise<string | ImportResponse[]> {
    if (typeof documents === "string") {
      throw new TypeError("expected an array import");
    }
    const reply = replies[Math.min(seen.length, replies.length - 1)]!;
    const signal = importOptions?.abortSignal ?? null;
    seen.push(options);
    signals.push(signal);
    sizes.push(documents.length);
    return reply(documents, signal);
  }
  vi.spyOn(Documents.prototype, "import").mockImplementation(scriptedImport);
  return { calls: () => seen.length, options: () => seen, signals: () => signals, sizes: () => sizes };
};

const ok: Reply = (documents) => Promise.resolve(documents.map((_, i) => written(String(i))));
const lagging: Reply = () =>
  Promise.reject(new ServerError("Request failed with HTTP code 503 | Server said: Not Ready or Lagging", "", 503));
const malformed: Reply = () =>
  Promise.reject(new RequestMalformed("Request failed with HTTP code 400 | Server said: Bad JSON.", "", 400));
const hanging: Reply = (_documents, signal) =>
  new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("Request aborted by caller.")), { once: true });
  });

const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i) }));

const defaults: ImportSettings = { documentsPerRequest: 1000, timeoutSeconds: 3600, retrySeconds: 300 };
const writer = (settings: Partial<ImportSettings> = {}) =>
  createWriter({ cluster, settings: { ...defaults, ...settings }, now: () => Date.now() });

describe("importing", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    // the shortest wait typesense advises between retries, 10 s
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends one request per configured number of documents", async () => {
    const { calls, sizes } = scripted([ok]);
    const report = (await writer().importDocuments("products", docs(2500))).unwrap();
    expect(report).toMatchObject({ written: 2500, failed: 0 });
    expect(calls()).toBe(3);
    expect(sizes()).toEqual([1000, 1000, 500]);
  });

  it("sends the write options the contract asks for and leaves batch_size to the server", async () => {
    const { options } = scripted([ok]);
    (await writer().importDocuments("products", docs(1))).unwrap();
    expect(options()).toEqual([
      { action: "upsert", dirty_values: "coerce_or_drop", return_id: true, throwOnFail: false },
    ]);
  });

  it("retries a batch while the cluster lags", async () => {
    const { calls } = scripted([lagging, lagging, ok]);
    const result = writer().importDocuments("products", docs(2));
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await result).unwrap()).toMatchObject({ written: 2, failed: 0 });
    expect(calls()).toBe(3);
  });

  it("waits between 10 and 60 seconds before a retry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { calls } = scripted([lagging, ok]);
    const result = writer().importDocuments("products", docs(1));
    await vi.advanceTimersByTimeAsync(34_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls()).toBe(2);
    (await result).unwrap();
  });

  it("stops retrying once the configured wait for a lagging cluster is over", async () => {
    const { calls } = scripted([lagging]);
    const result = writer({ retrySeconds: 60 }).importDocuments("products", docs(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const failed = await result;
    expect(failed.isErr() && failed.error._tag === "TypesenseRequestError" && failed.error.status).toBe(503);
    // tries at 0, 10, 20, 30, 40, 50 and 60 s, none after the window
    expect(calls()).toBe(7);
  });

  it("measures the wait for a lagging cluster in time, not in tries", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const { calls } = scripted([lagging]);
    const result = writer({ retrySeconds: 60 }).importDocuments("products", docs(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect((await result).isErr()).toBe(true);
    // tries at 0 and 60 s, 60 s apart
    expect(calls()).toBe(2);
  });

  it("starts no retry after the configured wait, even a shorter one than the retry interval", async () => {
    const { calls } = scripted([lagging]);
    const result = writer({ retrySeconds: 5 }).importDocuments("products", docs(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect((await result).isErr()).toBe(true);
    expect(calls()).toBe(1);
  });

  it("does not retry when the wait for a lagging cluster is zero", async () => {
    const { calls } = scripted([lagging]);
    const result = await writer({ retrySeconds: 0 }).importDocuments("products", docs(1));
    expect(result.isErr()).toBe(true);
    expect(calls()).toBe(1);
  });

  it("does not retry a rejected request", async () => {
    const { calls } = scripted([malformed]);
    const result = await writer().importDocuments("products", docs(1));
    expect(result.isErr() && result.error._tag === "TypesenseRequestError" && result.error.status).toBe(400);
    expect(calls()).toBe(1);
  });

  it("cancels a hung import when aborted", async () => {
    const { signals } = scripted([hanging]);
    const controller = new AbortController();
    const result = writer().importDocuments("products", docs(1), { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = await result;
    expect(stopped.isErr() && stopped.error.message).toBe("import aborted");
    expect(signals()[0]?.aborted).toBe(true);
  });

  it("cancels a hung import after the configured timeout without sending it again", async () => {
    const { calls, signals } = scripted([hanging, ok]);
    const result = writer({ timeoutSeconds: 30 }).importDocuments("products", docs(1));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls()).toBe(1);
    expect(signals()[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const timedOut = await result;
    expect(timedOut.isErr() && timedOut.error._tag).toBe("ImportTimedOut");
    expect(signals()[0]?.aborted).toBe(true);
    expect(calls()).toBe(1);
  });

  it("sends nothing once aborted", async () => {
    const { calls } = scripted([ok]);
    const controller = new AbortController();
    controller.abort();
    const result = await writer().importDocuments("products", docs(1), { signal: controller.signal });
    expect(result.isErr()).toBe(true);
    expect(calls()).toBe(0);
  });

  it("refuses an action that cannot be resent", async () => {
    scripted([ok]);
    // @ts-expect-error a create is not idempotent
    expect((await writer().importDocuments("products", docs(1), { action: "create" })).isOk()).toBe(true);
  });

  it("accepts the builders' document types", async () => {
    scripted([ok]);
    const products: ReadonlyArray<ProductDocument> = [];
    expect((await writer().importDocuments("products", products)).unwrap()).toMatchObject({ written: 0 });
  });
});

type ReadCallback = (error: Error | null, bytesRead: number, buffer: Buffer) => void;

// a file read stream waits for its pending read before it is destroyed, and a stalled read answers an hour later
const exportOf = (lines: ReadonlyArray<string>, everyMs: number, then: "end" | "stall") => {
  let sent = 0;
  return createReadStream("export", {
    fd: 1000,
    fs: {
      read: (
        _fd: number,
        buffer: Buffer,
        offset: number,
        _length: number,
        _position: number,
        callback: ReadCallback,
      ) => {
        const line = lines[sent];
        if (line === undefined) {
          setTimeout(() => callback(null, 0, buffer), then === "end" ? everyMs : 3_600_000);
          return;
        }
        sent += 1;
        setTimeout(() => callback(null, buffer.write(`${line}\n`, offset), buffer), everyMs);
      },
      close: (_fd: number, callback: (error: Error | null) => void) => callback(null),
    },
  });
};

const IdOnly = z.object({ id: z.string() });

const read = () => {
  const seen: Array<string> = [];
  const result = exportWhere(cluster, "products", { filterBy: "id:=1", includeFields: "id", schema: IdOnly }, (doc) =>
    seen.push(doc.id),
  );
  return { seen, result };
};

describe("exporting", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("gives up on an export that sends nothing for the client's timeout", async () => {
    const stream = exportOf(['{"id":"1"}'], 1_000, "stall");
    const destroyed = vi.spyOn(stream, "destroy");
    vi.spyOn(Documents.prototype, "exportStream").mockResolvedValue(stream);
    const { seen, result } = read();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(seen).toEqual(["1"]);
    expect(destroyed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(destroyed).toHaveBeenCalledWith(new Error("export of products sent nothing for 10 s"));
    await vi.advanceTimersByTimeAsync(3_600_000);
    const stalled = await result;
    expect(stalled.isErr() && stalled.error.message).toBe("export of products sent nothing for 10 s");
  });

  it("stops reading an export once its signal aborts", async () => {
    const lines = ["1", "2", "3", "4"].map((id) => JSON.stringify({ id }));
    const stream = exportOf(lines, 1_000, "end");
    vi.spyOn(Documents.prototype, "exportStream").mockResolvedValue(stream);
    const controller = new AbortController();
    const seen: Array<string> = [];
    const result = exportWhere(
      cluster,
      "products",
      { includeFields: "id", schema: IdOnly, signal: controller.signal },
      (doc) => seen.push(doc.id),
    );
    await vi.advanceTimersByTimeAsync(1_500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    const stopped = await result;
    expect(stopped.isErr() && stopped.error.message).toBe("export of products aborted");
    expect(seen).toEqual(["1"]);
    expect(stream.destroyed).toBe(true);
  });

  it("keeps reading an export that is slow but never silent for that long", async () => {
    const lines = ["1", "2", "3", "4"].map((id) => JSON.stringify({ id }));
    vi.spyOn(Documents.prototype, "exportStream").mockResolvedValue(exportOf(lines, 6_000, "end"));
    const { seen, result } = read();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result).unwrap()).toBe(4);
    expect(seen).toEqual(["1", "2", "3", "4"]);
  });
});
