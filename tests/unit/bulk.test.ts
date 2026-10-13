import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { silentLogger } from "@server/lib/log";
import { createBulk } from "@server/shopify/bulk";
import { fakeShopifyAdmin, type FakeResponses } from "@server/shopify/fakeAdmin";

const GID = "gid://shopify/BulkOperation/1";

const started = { bulkOperationRunQuery: { bulkOperation: { id: GID, status: "CREATED" }, userErrors: [] } };

const operation = (status: string, extra: Record<string, unknown> = {}) => ({
  bulkOperation: { id: GID, status, errorCode: null, objectCount: "3", url: null, ...extra },
});

const startedAs = (id: number) => ({
  bulkOperationRunQuery: { bulkOperation: { id: `gid://shopify/BulkOperation/${id}` }, userErrors: [] },
});

const running = (nodes: ReadonlyArray<{ id: string }>) => ({ bulkOperations: { nodes } });

const cancelled = { bulkOperationCancel: { bulkOperation: { id: GID, status: "CANCELING" }, userErrors: [] } };

const setup = (responses: FakeResponses) => {
  const admin = fakeShopifyAdmin({ typesenseBulkCancel: cancelled, typesenseBulkRunning: running([]), ...responses });
  const bulk = createBulk({ admin, fetch, log: silentLogger, settings: { pollSeconds: 60 } });
  const count = (name: string) => admin.calls.filter((c) => c.operation === name).length;
  return { admin, bulk, count };
};

// answers running until finish is called
const statusSwitch = () => {
  let status = "RUNNING";
  return {
    respond: () => operation(status, status === "COMPLETED" ? { url: "https://files.example/x.jsonl" } : {}),
    finish: () => {
      status = "COMPLETED";
    },
  };
};

// a body held in memory, which an abort cannot cut short
const inMemory =
  (body: string): typeof fetch =>
  async () =>
    new Response(body);

const deferred = <T>() => {
  let settle: ((value: T) => void) | undefined;
  const promise = new Promise<T>((r) => {
    settle = r;
  });
  return { promise, resolve: (value: T) => settle?.(value) };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("bulk run", () => {
  it("polls at the configured interval until the operation completes", async () => {
    const shopify = statusSwitch();
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: shopify.respond });
    const run = bulk.run("{ products { edges { node { id } } } }");
    await vi.advanceTimersByTimeAsync(0);
    expect(count("typesenseBulkStatus")).toBe(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(count("typesenseBulkStatus")).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(count("typesenseBulkStatus")).toBe(2);
    shopify.finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await run).unwrap()).toEqual({ gid: GID, objectCount: 3, url: "https://files.example/x.jsonl" });
    expect(count("typesenseBulkCancel")).toBe(0);
  });

  it("wakes early on a finish notice", async () => {
    const shopify = statusSwitch();
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: shopify.respond });
    const run = bulk.run("q");
    await vi.advanceTimersByTimeAsync(1_000);
    shopify.finish();
    bulk.notifyFinished(GID);
    await vi.advanceTimersByTimeAsync(0);
    expect((await run).isOk()).toBe(true);
    expect(count("typesenseBulkStatus")).toBe(2);
  });

  it("reads the status once when the operation finished before the wait starts", async () => {
    const shopify = statusSwitch();
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: shopify.respond });
    const onStarted = deferred<Result<void, never>>();
    const run = bulk.run("q", { onStarted: () => onStarted.promise });
    await vi.advanceTimersByTimeAsync(0);
    shopify.finish();
    bulk.notifyFinished(GID);
    onStarted.resolve(Result.ok(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect((await run).isOk()).toBe(true);
    expect(count("typesenseBulkStatus")).toBe(1);
  });

  it("keeps a finish notice that arrives while the status is read", async () => {
    const shopify = statusSwitch();
    const reading = deferred<void>();
    const { bulk } = setup({
      typesenseBulkRun: started,
      typesenseBulkStatus: async () => {
        const answer = shopify.respond();
        await reading.promise;
        return answer;
      },
    });
    const run = bulk.run("q");
    await vi.advanceTimersByTimeAsync(0);
    shopify.finish();
    bulk.notifyFinished(GID);
    reading.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect((await run).isOk()).toBe(true);
  });

  it("ignores a finish notice for an operation it does not wait on", () => {
    const { bulk } = setup({});
    expect(() => bulk.notifyFinished("gid://shopify/BulkOperation/9")).not.toThrow();
  });

  it("returns a failed operation without cancelling it", async () => {
    const { bulk, count } = setup({
      typesenseBulkRun: started,
      typesenseBulkStatus: operation("FAILED", { errorCode: "ACCESS_DENIED" }),
    });
    const result = await bulk.run("q");
    expect(result.isErr() && result.error).toMatchObject({
      _tag: "BulkOperationFailed",
      gid: GID,
      status: "FAILED",
      message: "ACCESS_DENIED",
    });
    expect(count("typesenseBulkCancel")).toBe(0);
  });

  it("returns the user errors of a start that shopify refused", async () => {
    const { bulk, count } = setup({
      typesenseBulkRun: {
        bulkOperationRunQuery: {
          bulkOperation: null,
          userErrors: [
            {
              field: ["query"],
              message: "A bulk query operation is already in progress",
              code: "OPERATION_IN_PROGRESS",
            },
          ],
        },
      },
    });
    const result = await bulk.run("q");
    expect(result.isErr() && result.error).toMatchObject({
      _tag: "BulkOperationFailed",
      gid: null,
      status: "NOT_STARTED",
      message: "OPERATION_IN_PROGRESS: A bulk query operation is already in progress",
    });
    expect(count("typesenseBulkStatus")).toBe(0);
    expect(count("typesenseBulkCancel")).toBe(0);
  });

  it("sends nothing when the signal is already aborted", async () => {
    const { bulk, admin } = setup({});
    const result = await bulk.run("q", { signal: AbortSignal.abort() });
    expect(result.isErr() && result.error).toMatchObject({ status: "ABORTED" });
    expect(admin.calls).toEqual([]);
  });

  it("cancels the operation when the wait is aborted", async () => {
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: operation("RUNNING") });
    const controller = new AbortController();
    const run = bulk.run("q", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const result = await run;
    expect(result.isErr() && result.error).toMatchObject({ _tag: "BulkOperationFailed", gid: GID, status: "ABORTED" });
    expect(count("typesenseBulkCancel")).toBe(1);
    expect(count("typesenseBulkStatus")).toBe(1);
  });

  it("finishes a start the caller aborted and cancels what it started", async () => {
    const answer = deferred<void>();
    const { admin, bulk, count } = setup({
      typesenseBulkRun: async () => {
        await answer.promise;
        return started;
      },
      typesenseBulkStatus: operation("RUNNING"),
    });
    const controller = new AbortController();
    const run = bulk.run("q", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    answer.resolve();
    const result = await run;
    expect(result.isErr() && result.error).toMatchObject({ gid: GID, status: "ABORTED" });
    expect(admin.calls.find((c) => c.operation === "typesenseBulkRun")?.signal?.aborted).toBe(false);
    expect(count("typesenseBulkStatus")).toBe(0);
    expect(count("typesenseBulkCancel")).toBe(1);
  });

  it("cancels the operation when onStarted fails", async () => {
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: operation("RUNNING") });
    const result = await bulk.run("q", { onStarted: async () => Result.err("state write failed") });
    expect(result.isErr() && result.error).toBe("state write failed");
    expect(count("typesenseBulkStatus")).toBe(0);
    expect(count("typesenseBulkCancel")).toBe(1);
  });

  it("cancels the operation when the status cannot be read", async () => {
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: { bulkOperation: { id: GID } } });
    const result = await bulk.run("q");
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
    expect(count("typesenseBulkCancel")).toBe(1);
  });

  it("fails an operation shopify no longer knows without cancelling it", async () => {
    const { bulk, count } = setup({ typesenseBulkRun: started, typesenseBulkStatus: { bulkOperation: null } });
    const result = await bulk.run("q");
    expect(result.isErr() && result.error).toMatchObject({ status: "MISSING" });
    expect(count("typesenseBulkCancel")).toBe(0);
  });
});

const cancelledIds = (admin: ReturnType<typeof setup>["admin"]) =>
  admin.calls.filter((c) => c.operation === "typesenseBulkCancel").map((c) => c.variables.id);

describe("stray exports", () => {
  it("cancels running exports nothing waits on before it starts", async () => {
    const { admin, bulk } = setup({
      typesenseBulkRun: started,
      typesenseBulkStatus: operation("COMPLETED"),
      typesenseBulkRunning: running([{ id: "gid://shopify/BulkOperation/7" }, { id: "gid://shopify/BulkOperation/8" }]),
    });
    expect((await bulk.run("q")).isOk()).toBe(true);
    expect(cancelledIds(admin)).toEqual(["gid://shopify/BulkOperation/7", "gid://shopify/BulkOperation/8"]);
    const order = admin.calls.map((c) => c.operation);
    expect(order.lastIndexOf("typesenseBulkCancel")).toBeLessThan(order.indexOf("typesenseBulkRun"));
  });

  it("leaves an export another run in this process waits on", async () => {
    let next = 0;
    const { admin, bulk } = setup({
      typesenseBulkRun: () => startedAs((next += 1)),
      typesenseBulkStatus: (variables: Record<string, unknown>) =>
        variables.id === "gid://shopify/BulkOperation/1" ? operation("RUNNING") : operation("COMPLETED"),
      typesenseBulkRunning: () =>
        running(Array.from({ length: next }, (_, i) => ({ id: `gid://shopify/BulkOperation/${i + 1}` }))),
    });
    const controller = new AbortController();
    const first = bulk.run("q", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect((await bulk.run("q")).isOk()).toBe(true);
    expect(cancelledIds(admin)).toEqual([]);
    controller.abort();
    await first;
    expect(cancelledIds(admin)).toEqual(["gid://shopify/BulkOperation/1"]);
  });

  it("cancels nothing while another start waits for its answer", async () => {
    const answer = deferred<void>();
    let next = 0;
    const { admin, bulk } = setup({
      typesenseBulkRun: async () => {
        next += 1;
        const id = next;
        if (id === 1) {
          await answer.promise;
        }
        return startedAs(id);
      },
      typesenseBulkStatus: operation("COMPLETED"),
      // shopify already lists the first export while its answer is on the way
      typesenseBulkRunning: () => running(next >= 1 ? [{ id: "gid://shopify/BulkOperation/1" }] : []),
    });
    const first = bulk.run("q");
    await vi.advanceTimersByTimeAsync(0);
    expect((await bulk.run("q")).isOk()).toBe(true);
    answer.resolve();
    expect((await first).isOk()).toBe(true);
    expect(cancelledIds(admin)).toEqual([]);
  });

  it("stops listing when the caller aborts and starts nothing", async () => {
    const listing = deferred<void>();
    const { admin, bulk } = setup({
      typesenseBulkRunning: async () => {
        await listing.promise;
        return running([]);
      },
    });
    const controller = new AbortController();
    const run = bulk.run("q", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const result = await run;
    expect(result.isErr() && result.error).toMatchObject({ gid: null, status: "ABORTED" });
    expect(admin.calls.map((c) => c.operation)).toEqual(["typesenseBulkRunning"]);
  });

  it("goes on when the running exports cannot be listed", async () => {
    const { admin, bulk } = setup({
      typesenseBulkRun: started,
      typesenseBulkStatus: operation("COMPLETED"),
      typesenseBulkRunning: { bulkOperations: null },
    });
    expect((await bulk.run("q")).isOk()).toBe(true);
    expect(cancelledIds(admin)).toEqual([]);
  });
});

describe("bulk lines", () => {
  it("fails a read aborted on its last line", async () => {
    const bulk = createBulk({
      admin: fakeShopifyAdmin({}),
      fetch: inMemory('{"id":"gid://shopify/Product/1"}\n'),
      log: silentLogger,
      settings: { pollSeconds: 60 },
    });
    const controller = new AbortController();
    const read = await bulk.readLines("https://files.example/x.jsonl", () => controller.abort(), controller.signal);
    expect(read.isErr() && read.error).toMatchObject({ _tag: "BulkOperationFailed", status: "ABORTED" });
  });

  it("passes each record with its id and parent", async () => {
    const bulk = createBulk({
      admin: fakeShopifyAdmin({}),
      fetch: inMemory(
        '{"id":"gid://shopify/Product/1","title":"Café"}\n\n{"id":"v1","__parentId":"gid://shopify/Product/1"}',
      ),
      log: silentLogger,
      settings: { pollSeconds: 60 },
    });
    const lines: Array<unknown> = [];
    const read = await bulk.readLines("https://files.example/x.jsonl", (line) => void lines.push(line));
    expect(read.unwrap()).toBe(2);
    expect(lines).toEqual([
      { id: "gid://shopify/Product/1", parentId: null, data: { id: "gid://shopify/Product/1", title: "Café" } },
      { id: "v1", parentId: "gid://shopify/Product/1", data: { id: "v1", __parentId: "gid://shopify/Product/1" } },
    ]);
  });
});
