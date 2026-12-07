import { Result } from "better-result";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { createLogger, type LogFields } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import type { ReconcileRunning } from "@server/sync/reconcile";
import { type SyncResource, type TaskName, TaskPayloads } from "@server/tasks/contracts";
import { NotStarted, TaskFailed } from "@server/tasks/errors";
import { ShopifyAuthError } from "@server/shopify/errors";
import { createScheduler, type SchedulerDeps } from "@server/tasks/scheduler";
import { TypesenseRequestError } from "@server/typesense/errors";

afterEach(() => {
  vi.useRealTimers();
});

// a thursday
const THURSDAY_0300 = Date.UTC(2026, 9, 8, 3, 0, 30);

// crosses one 04:00 that is not a sunday in a day of fake time
const SATURDAY_0300 = Date.UTC(2026, 9, 10, 3, 0, 30);

const DAY = 24 * 60 * 60_000;

// croner arms its timer for at most 30 s, so a day of fake time runs some 2,880 timers. that takes over a second here
// and can pass vitest's 5 s default on a slow ci runner
const LONG = { timeout: 30_000 };

const advanceTo = (at: number) => vi.advanceTimersByTimeAsync(at - Date.now());

const down = () =>
  new TypesenseRequestError({ operation: "health.retrieve", status: null, message: "connection refused" });

const unset = () => undefined;

const publish = { name: "config.publish", payload: { reason: "startup" } };

const bestSelling = { name: "sync.best-selling", payload: {} };

const shop = {
  shopifyShopId: "1",
  name: "Test shop",
  currencyCode: "USD",
  primaryLocale: "en",
  appInstallationGid: "gid://shopify/AppInstallation/1",
};

const pass = [
  "track",
  "shop details",
  "search key",
  "submit config.publish",
  "recover",
  "run connection.probe",
  "submit sync.best-selling",
  "missing aliases",
];

const setup = (
  missing: ReadonlyArray<SyncResource> = [],
  settings: IndexSettings = defaultIndexSettings,
  contentIntervalMinutes = 15,
) => {
  const calls: Array<string> = [];
  const submitted: Array<{ name: TaskName; payload: unknown }> = [];
  const running: Array<ReconcileRunning> = [];
  const logs: Array<LogFields> = [];
  const deps: SchedulerDeps = {
    tasks: {
      run: (name) => {
        calls.push(`run ${name}`);
        return Promise.resolve(Result.ok(undefined));
      },
      submit: (name, payload) => {
        calls.push(`submit ${name}`);
        submitted.push({ name, payload });
      },
      recover: () => {
        calls.push("recover");
        return Promise.resolve(Result.ok(0));
      },
      track: async (work) => {
        calls.push("track");
        return Result.ok(await work());
      },
    },
    keys: {
      parent: () => {
        calls.push("search key");
        return Promise.resolve(Result.ok({ id: 1, value: new Redacted("key") }));
      },
    },
    shopDetails: {
      refresh: () => {
        calls.push("shop details");
        return Promise.resolve(Result.ok(shop));
      },
    },
    fullReindex: {
      missingAliases: () => {
        calls.push("missing aliases");
        return Promise.resolve(Result.ok(missing));
      },
    },
    settings,
    contentIntervalMinutes,
    reconcile: { running: () => running },
    log: createLogger({ level: "debug", now: Date.now, write: (line) => logs.push(JSON.parse(line)) }),
  };
  const reconciles = () =>
    submitted.filter((s) => s.name === "sync.reconcile").map((s) => TaskPayloads["sync.reconcile"].parse(s.payload));
  const probes = () => submitted.filter((s) => s.name === "connection.probe").length;
  const refreshes = () => submitted.filter((s) => s.name === "sync.best-selling").length;
  const builds = () => submitted.filter((s) => s.name === "sync.full-reindex").map((s) => s.payload);
  const publishes = () => submitted.filter((s) => s.name === "config.publish").length;
  return { deps, calls, submitted, logs, reconciles, probes, refreshes, builds, publishes, running };
};

describe("schedules", () => {
  it("runs the daily collections reconcile at 03:30 utc and not at start", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, reconciles } = setup();
    await createScheduler(deps).start();
    const collections = () => reconciles().filter((r) => r.resource === "collections");
    await advanceTo(Date.UTC(2026, 9, 8, 3, 29, 59));
    expect(collections()).toEqual([]);
    await advanceTo(Date.UTC(2026, 9, 8, 3, 30));
    expect(collections()).toEqual([{ resource: "collections", since: null, mode: "updated_at" }]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(collections()).toHaveLength(2);
  });

  it("runs the id diff on sunday at 04:00 utc", LONG, async () => {
    vi.useFakeTimers({ now: SATURDAY_0300 });
    const { deps, reconciles } = setup();
    await createScheduler(deps).start();
    const idDiffs = () => reconciles().filter((p) => p.mode === "id_diff");
    await advanceTo(Date.UTC(2026, 9, 11, 3, 59, 59));
    expect(idDiffs()).toEqual([]);
    await advanceTo(Date.UTC(2026, 9, 11, 4));
    expect(idDiffs()).toEqual([
      { resource: "products", since: null, mode: "id_diff" },
      { resource: "collections", since: null, mode: "id_diff" },
    ]);
  });

  // api edits of variant metafields and metaobject edits send no product webhook
  it("reconciles product updates, and blog posts and pages both ways, every 15 minutes", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, reconciles } = setup([], { ...defaultIndexSettings, articles: true, pages: true });
    await createScheduler(deps).start();
    await advanceTo(Date.UTC(2026, 9, 8, 3, 14, 59));
    expect(reconciles()).toEqual([]);
    await advanceTo(Date.UTC(2026, 9, 8, 3, 15));
    expect(reconciles()).toEqual([
      { resource: "products", since: null, mode: "updated_at" },
      { resource: "articles", since: null, mode: "updated_at" },
      { resource: "articles", since: null, mode: "id_diff" },
      { resource: "pages", since: null, mode: "updated_at" },
      { resource: "pages", since: null, mode: "id_diff" },
    ]);
    await advanceTo(Date.UTC(2026, 9, 8, 3, 44, 59));
    expect(reconciles().filter((r) => r.resource === "articles" || r.resource === "pages")).toHaveLength(8);
  });

  it("reconciles blog posts and pages at the configured interval", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, reconciles } = setup([], { ...defaultIndexSettings, pages: true }, 10);
    await createScheduler(deps).start();
    const pages = () => reconciles().filter((r) => r.resource === "pages");
    await advanceTo(Date.UTC(2026, 9, 8, 3, 9, 59));
    expect(pages()).toEqual([]);
    await advanceTo(Date.UTC(2026, 9, 8, 3, 10));
    expect(pages()).toHaveLength(2);
    await advanceTo(Date.UTC(2026, 9, 8, 4, 0));
    expect(pages()).toHaveLength(12);
  });

  it(
    "skips a scheduled reconcile whose last run is still going, the next one starts where it started",
    LONG,
    async () => {
      vi.useFakeTimers({ now: THURSDAY_0300 });
      const { deps, reconciles, running, logs } = setup([], { ...defaultIndexSettings, pages: true }, 5);
      await createScheduler(deps).start();
      running.push({ resource: "pages", mode: "id_diff", startedAt: "2026-10-08T03:00:00Z" });
      await advanceTo(Date.UTC(2026, 9, 8, 3, 5));
      const pages = () => reconciles().filter((r) => r.resource === "pages");
      expect(pages()).toEqual([{ resource: "pages", since: null, mode: "updated_at" }]);
      expect(logs).toContainEqual(
        expect.objectContaining({ msg: "scheduled reconcile skipped, the last run is still going", resource: "pages" }),
      );
      running.length = 0;
      await advanceTo(Date.UTC(2026, 9, 8, 3, 10));
      expect(pages()).toHaveLength(3);
    },
  );

  it("reconciles blog posts and pages hourly on the hour", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, reconciles } = setup([], { ...defaultIndexSettings, pages: true }, 60);
    await createScheduler(deps).start();
    const pages = () => reconciles().filter((r) => r.resource === "pages");
    await advanceTo(Date.UTC(2026, 9, 8, 3, 59, 59));
    expect(pages()).toEqual([]);
    await advanceTo(Date.UTC(2026, 9, 8, 5, 0));
    expect(pages()).toHaveLength(4);
  });

  it("submits no reconcile for a resource that is not indexed", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, reconciles } = setup([], { ...defaultIndexSettings, collections: false, pages: true });
    await createScheduler(deps).start();
    await advanceTo(Date.UTC(2026, 9, 8, 3, 30));
    expect(
      reconciles()
        .map((r) => `${r.resource} ${r.mode}`)
        .toSorted(),
    ).toEqual([
      "pages id_diff",
      "pages id_diff",
      "pages updated_at",
      "pages updated_at",
      "products updated_at",
      "products updated_at",
    ]);
  });

  it("probes at the top of every hour", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, probes } = setup();
    await createScheduler(deps).start();
    await advanceTo(Date.UTC(2026, 9, 8, 3, 59, 59));
    expect(probes()).toBe(0);
    await advanceTo(Date.UTC(2026, 9, 8, 6, 59, 59));
    expect(probes()).toBe(3);
  });

  it("builds each missing alias at the top of every hour", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, builds } = setup(["pages"]);
    await createScheduler(deps).start();
    const pages = { resource: "pages", reason: "startup" };
    await advanceTo(Date.UTC(2026, 9, 8, 3, 59, 59));
    expect(builds()).toEqual([pages]);
    await advanceTo(Date.UTC(2026, 9, 8, 4, 0, 1));
    expect(builds()).toEqual([pages, pages]);
  });

  // a reinstall whose admin page load found the old session runs no afterAuth
  it("publishes the storefront config at the top of every hour", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, publishes } = setup();
    await createScheduler(deps).start();
    await advanceTo(Date.UTC(2026, 9, 8, 3, 59, 59));
    expect(publishes()).toBe(1);
    await advanceTo(Date.UTC(2026, 9, 8, 5, 0, 1));
    expect(publishes()).toBe(3);
  });

  it("builds nothing at the top of the hour when every alias exists", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, builds } = setup();
    await createScheduler(deps).start();
    await advanceTo(Date.UTC(2026, 9, 8, 4, 0, 1));
    expect(builds()).toEqual([]);
  });

  // shop details cached before an uninstall would let a build write the removed data again
  it("builds nothing at the top of the hour when shopify does not answer", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, builds, publishes, logs } = setup(["pages"]);
    let installed = true;
    const uninstalling: SchedulerDeps = {
      ...deps,
      shopDetails: {
        refresh: () =>
          Promise.resolve(
            installed
              ? Result.ok(shop)
              : Result.err(new ShopifyAuthError({ status: 400, message: "not installed", tokenRejected: false })),
          ),
      },
    };
    await createScheduler(uninstalling).start();
    installed = false;
    await advanceTo(Date.UTC(2026, 9, 8, 4, 0, 1));
    expect(builds()).toEqual([{ resource: "pages", reason: "startup" }]);
    expect(publishes()).toBe(1);
    expect(logs.filter((l) => l.msg === "startup step failed").map((l) => l.step)).toEqual(["missing aliases"]);
  });

  it("builds nothing at the top of the hour while the store's data is being removed", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls, builds, publishes } = setup(["pages"]);
    let removing = false;
    const refusing: SchedulerDeps = {
      ...deps,
      tasks: {
        ...deps.tasks,
        track: (work) =>
          removing
            ? Promise.resolve(Result.err(new NotStarted({ message: "the store's data is being removed" })))
            : deps.tasks.track(work),
      },
    };
    await createScheduler(refusing).start();
    removing = true;
    calls.length = 0;
    await advanceTo(Date.UTC(2026, 9, 8, 4, 0, 1));
    expect(builds()).toEqual([{ resource: "pages", reason: "startup" }]);
    expect(publishes()).toBe(1);
    expect(calls).not.toContain("shop details");
  });

  it("refreshes the best-selling order at start and at 03:00 utc every day", LONG, async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, refreshes } = setup();
    await createScheduler(deps).start();
    expect(refreshes()).toBe(1);
    await advanceTo(Date.UTC(2026, 9, 9, 2, 59, 59));
    expect(refreshes()).toBe(1);
    await advanceTo(Date.UTC(2026, 9, 9, 3, 0));
    expect(refreshes()).toBe(2);
  });

  it("keeps utc when the process runs in another timezone", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      vi.useFakeTimers({ now: THURSDAY_0300 });
      const { deps, reconciles } = setup();
      await createScheduler(deps).start();
      await advanceTo(Date.UTC(2026, 9, 8, 3, 30));
      expect(reconciles().filter((r) => r.resource === "collections")).toHaveLength(1);
    } finally {
      process.env.TZ = tz;
    }
  });

  it("stop disarms every schedule", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, submitted } = setup();
    const scheduler = createScheduler(deps);
    await scheduler.start();
    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(8 * DAY);
    expect(submitted).toEqual([publish, bestSelling]);
  });
});

describe("startup", () => {
  it("reads the shop, mints the search key, recovers, probes, refreshes the best-selling order, then builds each missing alias", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls, submitted } = setup(["collections"]);
    await createScheduler(deps).start();
    expect(calls).toEqual([...pass, "submit sync.full-reindex"]);
    expect(submitted).toEqual([
      publish,
      bestSelling,
      { name: "sync.full-reindex", payload: { resource: "collections", reason: "startup" } },
    ]);
  });

  it("logs a failed step and runs the next", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, submitted, logs } = setup(["products"]);
    const failing: SchedulerDeps = {
      ...deps,
      shopDetails: {
        refresh: () =>
          Promise.resolve(
            Result.err(new ShopifyAuthError({ status: 400, message: "not installed", tokenRejected: false })),
          ),
      },
      keys: { parent: () => Promise.resolve(Result.err(down())) },
      tasks: {
        ...deps.tasks,
        recover: () => Promise.resolve(Result.err(down())),
        run: (name) => Promise.resolve(Result.err(new TaskFailed({ task: name, message: "probe failed" }))),
      },
    };
    await createScheduler(failing).start();
    expect(logs.filter((l) => l.msg === "startup step failed").map((l) => [l.level, l.step])).toEqual([
      ["error", "shop details"],
      ["error", "search key"],
      ["error", "abandoned builds"],
      ["error", "probe"],
    ]);
    expect(submitted).toEqual([
      publish,
      bestSelling,
      { name: "sync.full-reindex", payload: { resource: "products", reason: "startup" } },
    ]);
  });

  it("runs no step that has not begun once stopped", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls } = setup(["products"]);
    let release: () => void = unset;
    const held: SchedulerDeps = {
      ...deps,
      keys: {
        parent: async () => {
          calls.push("search key");
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return Result.ok({ id: 1, value: new Redacted("key") });
        },
      },
    };
    const scheduler = createScheduler(held);
    const started = scheduler.start();
    await vi.waitFor(() => expect(calls).toContain("search key"));
    scheduler.stop();
    release();
    await started;
    await scheduler.runStartupSteps();
    expect(calls).toEqual(["track", "shop details", "search key", "track"]);
  });

  it("logs a step that throws, runs the next, and runs again after", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls, logs } = setup();
    let throws = true;
    const crashing: SchedulerDeps = {
      ...deps,
      shopDetails: {
        refresh: () => {
          calls.push("shop details");
          if (throws) {
            throws = false;
            throw new Error("a bug");
          }
          return Promise.resolve(Result.ok(shop));
        },
      },
    };
    const scheduler = createScheduler(crashing);
    await scheduler.start();
    await scheduler.runStartupSteps();
    expect(logs.filter((l) => l.msg === "startup step crashed").map((l) => l.step)).toEqual(["shop details"]);
    expect(calls).toEqual([...pass, ...pass]);
    scheduler.stop();
  });

  it("logs a run the tasks refuse and runs none of its steps", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls, logs } = setup();
    const refusing: SchedulerDeps = {
      ...deps,
      tasks: {
        ...deps.tasks,
        track: () => Promise.resolve(Result.err(new NotStarted({ message: "the store's data is being removed" }))),
      },
    };
    const scheduler = createScheduler(refusing);
    await scheduler.start();
    expect(calls).toEqual([]);
    expect(logs.filter((l) => l.msg === "startup steps not started").map((l) => [l.level, l.reason])).toEqual([
      ["info", "the store's data is being removed"],
    ]);
    scheduler.stop();
  });

  it("runs the steps again once the run in progress is done", async () => {
    vi.useFakeTimers({ now: THURSDAY_0300 });
    const { deps, calls } = setup();
    let release: () => void = unset;
    let held = true;
    const holding: SchedulerDeps = {
      ...deps,
      keys: {
        parent: async () => {
          calls.push("search key");
          if (held) {
            held = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return Result.ok({ id: 1, value: new Redacted("key") });
        },
      },
    };
    const scheduler = createScheduler(holding);
    const started = scheduler.start();
    await vi.waitFor(() => expect(calls).toContain("search key"));
    const again = scheduler.runStartupSteps();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["track", "shop details", "search key"]);
    release();
    await Promise.all([started, again]);
    expect(calls).toEqual([...pass, ...pass]);
    scheduler.stop();
  });
});
