import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NumericId } from "@server/domain/ids";
import { createDebouncer } from "@server/lib/debouncer";
import { DecodeFailed } from "@server/lib/errors";
import { createLogger } from "@server/lib/log";
import { ShopifyAuthError, ShopifyGraphqlError } from "@server/shopify/errors";
import type { ShopDetails } from "@server/shopify/shopDetails";
import { stateIds } from "@server/state/documents";
import { BuildInProgress } from "@server/state/errors";
import { BuildCancelled, BuildFinishFailed } from "@server/sync/errors";
import { emptyRefetchReport } from "@server/sync/refetch";
import type { TaskName } from "@server/tasks/contracts";
import { createTasks, type TasksDeps } from "@server/tasks/tasks";
import { TypesenseRequestError } from "@server/typesense/errors";
import { fixedShopDetails, idleTaskDeps, memoryStore, uninstalledShopDetails } from "../support/tasks";

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const unset = () => undefined;

const held = (): [Promise<void>, () => void] => {
  let release: () => void = unset;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return [hold, release];
};

const aborted = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });

const lagging = () => new TypesenseRequestError({ operation: "health.retrieve", status: 503, message: "lagging" });

const report = { ...emptyRefetchReport, written: 1 };

const SHOP_ID = NumericId.parse("770001");

const debouncer = (handler: (ids: ReadonlyArray<string>) => Promise<unknown>) =>
  createDebouncer({ quietMs: 5_000, maxWaitMs: 30_000, handler, now: Date.now });

describe("debouncer", () => {
  it("fires once five quiet seconds after the last id, with every id collected", async () => {
    const fired: Array<ReadonlyArray<string>> = [];
    const window = debouncer(async (ids) => fired.push(ids));
    window.add(["1", "2"]);
    await vi.advanceTimersByTimeAsync(3_000);
    window.add(["2", "3"]);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(fired).toEqual([]);
    expect(window.pending()).toBe(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(fired).toEqual([["1", "2", "3"]]);
    expect(window.pending()).toBe(0);
  });

  it("fires thirty seconds after the first id while ids keep arriving", async () => {
    const fired: Array<[number, ReadonlyArray<string>]> = [];
    const window = debouncer(async (ids) => fired.push([Date.now(), ids]));
    for (let second = 0; second <= 60; second += 4) {
      window.add([String(second)]);
      await vi.advanceTimersByTimeAsync(4_000);
    }
    expect(fired.map(([at, ids]) => [at, ids.length])).toEqual([
      [30_000, 8],
      [62_000, 8],
    ]);
  });

  it("keeps ids that arrive while the handler runs for the next window", async () => {
    const [hold, release] = held();
    const fired: Array<ReadonlyArray<string>> = [];
    const window = debouncer(async (ids) => {
      fired.push(ids);
      await hold;
    });
    window.add(["1"]);
    await vi.advanceTimersByTimeAsync(5_000);
    window.add(["2"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fired).toEqual([["1"]]);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(fired).toEqual([["1"], ["2"]]);
  });

  it("drops the collected ids on clear and waits for the running handler", async () => {
    const [hold, release] = held();
    const fired: Array<ReadonlyArray<string>> = [];
    const window = debouncer(async (ids) => {
      fired.push(ids);
      await hold;
    });
    window.add(["1"]);
    await vi.advanceTimersByTimeAsync(5_000);
    window.add(["2"]);
    let cleared = false;
    void window.clear().then(() => {
      cleared = true;
    });
    expect(window.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleared).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleared).toBe(true);
    window.add(["3"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual([["1"], ["3"]]);
  });
});

const setup = (overrides: Partial<TasksDeps> = {}) => {
  const lines: Array<{ msg: string; task: string }> = [];
  const log = createLogger({
    level: "debug",
    now: Date.now,
    write: (line) => {
      const entry: Record<string, unknown> = JSON.parse(line);
      lines.push({ msg: String(entry.msg), task: String(entry.task) });
    },
  });
  const deps = { ...idleTaskDeps(), log, ...overrides };
  const logged = (task?: TaskName) =>
    lines.filter((line) => task === undefined || line.task === task).map((line) => line.msg);
  return { deps, tasks: createTasks(deps), logged };
};

describe("task runner", () => {
  it("retries a retryable failure three times, about 30 s, 1 min and 2 min apart", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { deps, tasks, logged } = setup();
    const startedAt: Array<number> = [];
    vi.spyOn(deps.reconcile, "run").mockImplementation(async () => {
      startedAt.push(Date.now());
      return Result.err(lagging());
    });
    const result = tasks.run("sync.reconcile", { resource: "products", since: null, mode: "updated_at" });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(startedAt).toEqual([0, 30_000, 90_000, 210_000]);
    expect((await result).isErr()).toBe(true);
    expect(logged("sync.reconcile")).toEqual(["task failed"]);
  });

  it("runs a task once when asked not to retry", async () => {
    const { deps, tasks } = setup();
    const run = vi.spyOn(deps.reconcile, "run").mockResolvedValue(Result.err(lagging()));
    const result = await tasks.run(
      "sync.reconcile",
      { resource: "products", since: null, mode: "updated_at" },
      { retry: false },
    );
    expect(result.isErr() && result.error.task).toBe("sync.reconcile");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("fails a task retrying cannot fix and discards one that has nothing to do", async () => {
    const { deps, tasks, logged } = setup();
    const reconcile = vi
      .spyOn(deps.reconcile, "run")
      .mockResolvedValue(Result.err(new DecodeFailed({ source: "bulk line", issues: [], message: "invalid" })));
    expect((await tasks.run("sync.reconcile", { resource: "products", since: null, mode: "id_diff" })).isErr()).toBe(
      true,
    );
    expect(reconcile).toHaveBeenCalledTimes(1);
    const build = vi
      .spyOn(deps.fullReindex, "run")
      .mockResolvedValue(Result.err(new BuildInProgress({ resource: "products", buildId: "1", message: "running" })));
    expect((await tasks.run("sync.full-reindex", { resource: "products", reason: "manual" })).isOk()).toBe(true);
    expect(build).toHaveBeenCalledTimes(1);
    expect(logged("sync.full-reindex")).toEqual(["task discarded"]);
  });

  it("refuses a payload its schema rejects without calling the service", async () => {
    const { deps, tasks } = setup();
    const run = vi.spyOn(deps.reconcile, "run");
    const result = await tasks.run("sync.reconcile", { resource: "products", since: "yesterday", mode: "updated_at" });
    expect(result.isErr() && result.error.message).toContain("since");
    expect(run).not.toHaveBeenCalled();
  });

  it("never retries a task whose own signal aborted, even on a retryable error", async () => {
    const { deps, tasks, logged } = setup();
    const run = vi.spyOn(deps.reconcile, "run").mockImplementation(async (_resource, _since, _mode, options) => {
      await aborted(options?.signal);
      return Result.err(lagging());
    });
    const result = tasks.run("sync.reconcile", { resource: "products", since: null, mode: "updated_at" });
    await vi.advanceTimersByTimeAsync(1_000);
    await tasks.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await result).isErr()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(logged("sync.reconcile")).toEqual(["task stopped"]);
  });

  it("logs a task that throws and keeps running the next ones", async () => {
    const { deps, tasks, logged } = setup();
    vi.spyOn(deps.reconcile, "run").mockRejectedValueOnce(new Error("bug"));
    const crashed = await tasks.run("sync.reconcile", { resource: "products", since: null, mode: "updated_at" });
    expect(crashed.isErr() && crashed.error.message).toBe("the task crashed");
    expect((await tasks.run("sync.reconcile", { resource: "products", since: null, mode: "updated_at" })).isOk()).toBe(
      true,
    );
    expect(logged("sync.reconcile")).toEqual(["task crashed", "task finished"]);
  });
});

describe("tasks", () => {
  const outcome = { buildId: "1", resource: "products" as const, startedAt: "2026-10-20T10:00:00.250Z", report };

  it("reconciles from the build's start once the alias points at the new collection", async () => {
    const { deps, tasks } = setup();
    const reconcile = vi.spyOn(deps.reconcile, "run");
    const build = vi.spyOn(deps.fullReindex, "run").mockResolvedValueOnce(Result.ok(outcome));
    await tasks.run("sync.full-reindex", { resource: "products", reason: "manual" });
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      ["products", "2026-10-20T10:00:00.250Z", "updated_at"],
    ]);

    build.mockResolvedValueOnce(
      Result.err(
        new BuildFinishFailed({
          buildId: "2",
          resource: "products",
          startedAt: "2026-10-20T11:00:00.000Z",
          cause: lagging(),
          message: "delete replay failed",
        }),
      ),
    );
    await tasks.run("sync.full-reindex", { resource: "products", reason: "manual" }, { retry: false });
    build.mockResolvedValueOnce(Result.err(new BuildCancelled({ buildId: "3", message: "cancelled" })));
    await tasks.run("sync.full-reindex", { resource: "products", reason: "manual" });
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile.mock.calls.map((call) => call[1])).toEqual([
      "2026-10-20T10:00:00.250Z",
      "2026-10-20T11:00:00.000Z",
    ]);
  });

  it("starts no build before the abandoned builds are recovered, and recovers once", async () => {
    const { deps, tasks } = setup();
    const [hold, release] = held();
    const recover = vi.spyOn(deps.fullReindex, "recoverAbandoned").mockImplementation(async () => {
      await hold;
      return Result.err(lagging());
    });
    const build = vi.spyOn(deps.fullReindex, "run");
    tasks.submit("sync.full-reindex", { resource: "products", reason: "startup" });
    tasks.submit("sync.full-reindex", { resource: "collections", reason: "startup" });
    const recovered = tasks.recover();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(build).not.toHaveBeenCalled();
    release();
    expect((await recovered).isErr()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.mock.calls.map((call) => call[0])).toEqual(["products", "collections"]);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("records each refetch it ran with the first 100 ids, inventory items included, and a failed record fails nothing", async () => {
    const store = memoryStore();
    const { deps, tasks, logged } = setup({ store });
    const ids = Array.from({ length: 150 }, (_, i) => String(i + 1));
    await tasks.run("sync.refetch", { resource: "products", ids });
    vi.setSystemTime(5_000);
    await tasks.run("sync.refetch", { resource: "products", ids: ["7"] });
    expect(store.docs.get(stateIds.refetch("products"))).toEqual({
      runs: 2,
      lastIds: ["7"],
      lastFinishedAt: new Date(5_000).toISOString(),
    });
    expect((await tasks.run("sync.refetch", { resource: "collections", ids })).isOk()).toBe(true);
    expect(store.docs.get(stateIds.refetch("collections"))).toMatchObject({ runs: 1, lastIds: ids.slice(0, 100) });
    const inventory = vi.spyOn(deps.refetch, "inventoryItems");
    expect((await tasks.run("sync.refetch", { resource: "inventory_items", ids: ["55"] })).isOk()).toBe(true);
    expect(inventory.mock.calls.map((call) => call[0])).toEqual([["55"]]);
    expect(store.docs.get(stateIds.refetch("inventory_items"))).toMatchObject({ runs: 1, lastIds: ["55"] });

    vi.spyOn(deps.refetch, "products").mockResolvedValueOnce(Result.err(lagging()));
    await tasks.run("sync.refetch", { resource: "products", ids: ["8"] }, { retry: false });
    expect(store.docs.get(stateIds.refetch("products"))).toMatchObject({ runs: 2 });

    vi.spyOn(store, "put").mockResolvedValueOnce(Result.err(lagging()));
    expect((await tasks.run("sync.refetch", { resource: "products", ids: ["9"] })).isOk()).toBe(true);
    expect(logged("sync.refetch").at(-1)).toBe("task finished");
  });

  it("rebuilds each resource whose schema or settings drifted after a probe or a shop update", async () => {
    const { deps, tasks } = setup();
    vi.spyOn(deps.fullReindex, "drift").mockResolvedValue(
      Result.ok([
        { resource: "collections", reason: "schema_change" },
        { resource: "products", reason: "settings_change" },
      ]),
    );
    const build = vi.spyOn(deps.fullReindex, "run");
    const refresh = vi.spyOn(deps.shopDetails, "refresh");
    await tasks.run("connection.probe", {});
    await tasks.run("lifecycle.shop-update", {});
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(build.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["collections", "schema_change"],
      ["products", "settings_change"],
      ["collections", "schema_change"],
      ["products", "settings_change"],
    ]);

    vi.spyOn(deps.clusterStatus, "probe").mockResolvedValueOnce(Result.err(lagging()));
    await tasks.run("connection.probe", {}, { retry: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(build).toHaveBeenCalledTimes(4);
  });

  it("checks drift after a probe whose unlink of deleted sets failed, and fails the probe", async () => {
    const { deps, tasks } = setup();
    vi.spyOn(deps.fullReindex, "unlinkDeletedSets").mockResolvedValue(Result.err(lagging()));
    vi.spyOn(deps.fullReindex, "drift").mockResolvedValue(
      Result.ok([{ resource: "products", reason: "settings_change" }]),
    );
    const build = vi.spyOn(deps.fullReindex, "run");
    expect((await tasks.run("connection.probe", {}, { retry: false })).isErr()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(build.mock.calls.map((call) => call.slice(0, 2))).toEqual([["products", "settings_change"]]);
  });

  // each status page load runs a probe, and the page reloads every 5 seconds while an index is missing
  it("builds no missing index after a probe", async () => {
    const { deps, tasks } = setup();
    vi.spyOn(deps.fullReindex, "missingAliases").mockResolvedValue(Result.ok(["products"]));
    const build = vi.spyOn(deps.fullReindex, "run");
    await tasks.run("connection.probe", {}, { retry: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(build).not.toHaveBeenCalled();
  });
});

// the refetch of product 1 takes a second to stop once aborted
const removal = (cleanupOnUninstall = true, shopDetails: ShopDetails = uninstalledShopDetails) => {
  const order: Array<string> = [];
  const refetched: Array<ReadonlyArray<string>> = [];
  const window = debouncer((ids) => tasks.run("sync.refetch", { resource: "products", ids }));
  const { deps, tasks, logged } = setup({ cleanupOnUninstall, debouncers: [window], shopDetails: { ...shopDetails } });
  vi.spyOn(deps.refetch, "products").mockImplementation(async (ids, options) => {
    refetched.push(ids);
    if (ids.includes("1")) {
      await aborted(options?.signal);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      order.push("refetch settled");
    }
    return Result.ok(report);
  });
  const cancel = vi.spyOn(deps.builds, "cancel");
  const cleanup = vi.spyOn(deps.cleanup, "removeStoreData").mockImplementation(async (shopifyShopId) => {
    order.push(`cleanup ${shopifyShopId}`);
    return Result.ok({ aliases: 1, collections: 1, keys: 1, curationSets: 1 });
  });
  return { deps, tasks, logged, window, refetched, order, cancel, cleanup };
};

describe("removing the store's data", () => {
  it("stops the other tasks, the builds and the windows, then removes the data", async () => {
    const { tasks, logged, window, refetched, order, cancel, cleanup } = removal();
    const refetch = tasks.run("sync.refetch", { resource: "products", ids: ["1"] });
    window.add(["2"]);
    const uninstall = tasks.run("lifecycle.uninstall", { shopifyShopId: SHOP_ID }, { retry: false });
    await vi.advanceTimersByTimeAsync(100);
    tasks.submit("sync.reconcile", { resource: "products", since: null, mode: "updated_at" });
    window.add(["3"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await uninstall).isOk()).toBe(true);
    expect((await refetch).isOk()).toBe(true);
    expect(order).toEqual(["refetch settled", "cleanup 770001"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(window.pending()).toBe(0);
    expect(logged("sync.reconcile")).toEqual(["task not started"]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refetched).toEqual([["1"]]);
    expect((await tasks.run("sync.reconcile", { resource: "products", since: null, mode: "updated_at" })).isOk()).toBe(
      true,
    );
  });

  it("drops the ids that arrive during the removal and waits for a running recovery", async () => {
    const { deps, tasks, window, refetched, order } = removal();
    const [hold, release] = held();
    vi.spyOn(deps.fullReindex, "recoverAbandoned").mockImplementation(async () => {
      await hold;
      order.push("recovered");
      return Result.ok(0);
    });
    void tasks.recover();
    const uninstall = tasks.run("lifecycle.uninstall", { shopifyShopId: SHOP_ID }, { retry: false });
    await vi.advanceTimersByTimeAsync(1_000);
    window.add(["3"]);
    expect(order).toEqual([]);
    release();
    expect((await uninstall).isOk()).toBe(true);
    expect(order).toEqual(["recovered", "cleanup 770001"]);
    expect(window.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refetched).toEqual([]);
  });

  it("waits for tracked work before it removes the data, and refuses tracked work until it is done", async () => {
    const { tasks, order } = removal();
    const [hold, release] = held();
    const steps = tasks.track(async () => {
      await hold;
      order.push("steps done");
    });
    const uninstall = tasks.run("lifecycle.uninstall", { shopifyShopId: SHOP_ID }, { retry: false });
    await vi.advanceTimersByTimeAsync(1_000);
    const during = await tasks.track(() => Promise.resolve());
    expect(during.isErr() && during.error.message).toBe("the store's data is being removed");
    expect(order).toEqual([]);
    release();
    expect((await uninstall).isOk()).toBe(true);
    expect((await steps).isOk()).toBe(true);
    expect(order).toEqual(["steps done", "cleanup 770001"]);
    expect((await tasks.track(() => Promise.resolve(3))).unwrap()).toBe(3);
  });

  it("keeps the data, the tasks and the windows on uninstall when the config says to, and removes it on redact", async () => {
    const { deps, tasks, logged, window, cancel, cleanup } = removal(false);
    const refresh = vi.spyOn(deps.shopDetails, "refresh");
    window.add(["2"]);
    await tasks.run("lifecycle.uninstall", { shopifyShopId: SHOP_ID });
    expect(refresh).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(window.pending()).toBe(1);
    expect(logged("lifecycle.uninstall")).toEqual([
      "store data kept until shop/redact, cleanup_on_uninstall is off",
      "task finished",
    ]);
    await tasks.run("lifecycle.redact-shop", { shopifyShopId: SHOP_ID });
    expect(cleanup).toHaveBeenCalledWith("770001");
  });

  it("removes the data once when two deliveries find the app gone at the same time", async () => {
    const { deps, tasks, logged, cleanup } = removal();
    const [hold, release] = held();
    vi.spyOn(deps.shopDetails, "refresh").mockImplementation(async () => {
      await hold;
      return uninstalledShopDetails.refresh();
    });
    const uninstall = tasks.run("lifecycle.uninstall", { shopifyShopId: SHOP_ID }, { retry: false });
    const redact = tasks.run("lifecycle.redact-shop", { shopifyShopId: SHOP_ID }, { retry: false });
    release();
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await uninstall).isOk()).toBe(true);
    expect((await redact).isErr()).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(logged("lifecycle.redact-shop")).toEqual(["task stopped"]);
  });

  describe.each(["lifecycle.uninstall", "lifecycle.redact-shop"] as const)("%s", (task) => {
    it("keeps the data, the tasks and the windows when the app is installed again", async () => {
      const { tasks, logged, window, order, cancel, cleanup } = removal(true, fixedShopDetails(SHOP_ID));
      const refetch = tasks.run("sync.refetch", { resource: "products", ids: ["1"] });
      window.add(["2"]);
      const kept = tasks.run(task, { shopifyShopId: SHOP_ID }, { retry: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await kept).isOk()).toBe(true);
      expect(order).toEqual([]);
      expect(cancel).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(window.pending()).toBe(1);
      expect(logged(task)).toEqual(["store data kept, the app is installed", "task finished"]);
      const stopping = tasks.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      expect((await refetch).isOk()).toBe(true);
    });

    it.each([
      [
        "the token request gets no answer",
        new ShopifyAuthError({ status: null, message: "fetch failed", tokenRejected: false }),
      ],
      [
        "the token request is throttled",
        new ShopifyAuthError({ status: 429, message: "Too Many Requests", tokenRejected: false }),
      ],
      [
        "the token request fails",
        new ShopifyAuthError({ status: 503, message: "Service Unavailable", tokenRejected: false }),
      ],
      [
        "the query gets no answer",
        new ShopifyGraphqlError({ status: null, message: "fetch failed", transient: false }),
      ],
      [
        "the query is throttled",
        new ShopifyGraphqlError({ status: 429, message: "Too Many Requests", transient: true }),
      ],
      [
        "the query is throttled in a 200",
        new ShopifyGraphqlError({ status: 200, message: "Throttled", transient: true }),
      ],
      ["the query fails", new ShopifyGraphqlError({ status: 503, message: "Service Unavailable", transient: false })],
    ])("keeps the data and fails when %s", async (_case, error) => {
      const { deps, tasks, logged, cancel, cleanup } = removal();
      vi.spyOn(deps.shopDetails, "refresh").mockResolvedValue(Result.err(error));
      expect((await tasks.run(task, { shopifyShopId: SHOP_ID }, { retry: false })).isErr()).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(logged()).toEqual(["store data kept, the install could not be checked", "task failed"]);
    });

    it.each([
      [
        "rejects the app's credentials",
        new ShopifyAuthError({ status: 400, message: "invalid_client", tokenRejected: false }),
      ],
      [
        "rejects a fresh token",
        new ShopifyAuthError({ status: 401, message: "access token rejected", tokenRejected: true }),
      ],
      [
        "answers the query with a 403",
        new ShopifyGraphqlError({ status: 403, message: "Forbidden", transient: false }),
      ],
      [
        "answers the query with an error in a 200",
        new ShopifyGraphqlError({ status: 200, message: "Access denied", transient: false }),
      ],
      [
        "answers with data that does not decode",
        new DecodeFailed({ source: "shopify graphql data", issues: ["shop.id"], message: "invalid" }),
      ],
    ])("removes the data when shopify %s", async (_case, error) => {
      const { deps, tasks, cleanup } = removal();
      vi.spyOn(deps.shopDetails, "refresh").mockResolvedValue(Result.err(error));
      expect((await tasks.run(task, { shopifyShopId: SHOP_ID }, { retry: false })).isOk()).toBe(true);
      expect(cleanup).toHaveBeenCalledWith("770001");
    });
  });

  it("stops every task on shutdown, waits for them and starts nothing after", async () => {
    const { tasks, logged, window, refetched, order, cancel } = removal();
    const refetch = tasks.run("sync.refetch", { resource: "products", ids: ["1"] });
    window.add(["2"]);
    let stopped = false;
    const stopping = tasks.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    await stopping;
    expect((await refetch).isOk()).toBe(true);
    expect(order).toEqual(["refetch settled"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(window.pending()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(refetched).toEqual([["1"]]);
    expect((await tasks.run("connection.probe", {})).isErr()).toBe(true);
    expect(logged("connection.probe")).toEqual(["task not started"]);
  });

  it("waits for tracked work on shutdown and refuses it after", async () => {
    const { tasks, order } = removal();
    const [hold, release] = held();
    const steps = tasks.track(async () => {
      await hold;
      order.push("steps done");
    });
    let stopped = false;
    const stopping = tasks.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect((await steps).isOk()).toBe(true);
    expect(order).toEqual(["steps done"]);
    const after = await tasks.track(() => Promise.resolve());
    expect(after.isErr() && after.error.message).toBe("tasks are stopped");
  });
});
