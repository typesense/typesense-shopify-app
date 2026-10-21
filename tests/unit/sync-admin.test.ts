import { describe, expect, it } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { createBuilds } from "@server/state/builds";
import { createSyncActions } from "@server/sync/actions";
import { buildPhase, lookupTarget } from "@server/sync/status";
import { memoryStore } from "../support/tasks";

const setup = (settings: IndexSettings = defaultIndexSettings) => {
  const builds = createBuilds({ store: memoryStore(), now: Date.now });
  const submitted: Array<readonly [string, unknown]> = [];
  const actions = createSyncActions({
    tasks: {
      submit: (name, payload) => {
        submitted.push([name, payload]);
      },
    },
    builds,
    settings,
  });
  return { actions, builds, submitted };
};

const physical = (buildId: string) => `s1_products__${buildId}`;

describe("product lookup", () => {
  it("reads ids, gids, handles and storefront paths", () => {
    expect(lookupTarget(" 123 ")).toEqual({ id: "123" });
    expect(lookupTarget("gid://shopify/Product/9")).toEqual({ id: "9" });
    expect(lookupTarget("red-shirt")).toEqual({ handle: "red-shirt" });
    expect(lookupTarget("/products/red-shirt")).toEqual({ handle: "red-shirt" });
    expect(lookupTarget("products/red-shirt")).toEqual({ handle: "red-shirt" });
  });
});

describe("build phase", () => {
  const running = { status: "RUNNING", docsWritten: 0, docsFailed: 0 } as const;
  const exporting = { ...running, bulkOperationGid: "gid://shopify/BulkOperation/1" };

  it("follows a build from shopify to the import", () => {
    expect(buildPhase(running)).toBe("Reading from Shopify");
    expect(buildPhase(exporting)).toBe("Exporting from Shopify");
    expect(buildPhase({ ...exporting, docsWritten: 100 })).toBe("Writing documents");
    expect(buildPhase({ ...exporting, docsFailed: 1 })).toBe("Writing documents");
  });

  it("leaves pending and swapping builds to their badge", () => {
    expect(buildPhase({ ...running, status: "PENDING" })).toBeNull();
    expect(buildPhase({ ...exporting, status: "SWAPPING", docsWritten: 18 })).toBeNull();
  });
});

describe("sync actions", () => {
  it("starts a manual build for each resource", () => {
    const { actions, submitted } = setup();
    expect(actions.reindex(["products", "collections"])).toEqual([
      { resource: "products", outcome: "started" },
      { resource: "collections", outcome: "started" },
    ]);
    expect(submitted).toEqual([
      ["sync.full-reindex", { resource: "products", reason: "manual" }],
      ["sync.full-reindex", { resource: "collections", reason: "manual" }],
    ]);
  });

  it("answers running for a resource with a build and starts nothing for it", async () => {
    const { actions, builds, submitted } = setup();
    expect((await builds.reserve("products", "startup", physical)).isOk()).toBe(true);
    expect(actions.reindex(["products", "collections"])).toEqual([
      { resource: "products", outcome: "running" },
      { resource: "collections", outcome: "started" },
    ]);
    expect(submitted).toEqual([["sync.full-reindex", { resource: "collections", reason: "manual" }]]);
  });

  it("builds and reconciles only the resources that are on", () => {
    const { actions, submitted } = setup({ ...defaultIndexSettings, collections: false });
    expect(actions.reindex(["collections"])).toEqual([{ resource: "collections", outcome: "disabled" }]);
    expect(actions.reconcileNow(["products", "collections"], "id_diff")).toEqual(["products"]);
    expect(submitted).toEqual([["sync.reconcile", { resource: "products", since: null, mode: "id_diff" }]]);
  });

  it("cancels the build of one resource or of all", async () => {
    const { actions, builds } = setup();
    const products = (await builds.reserve("products", "manual", physical)).unwrap();
    const collections = (await builds.reserve("collections", "manual", physical)).unwrap();
    expect((await actions.cancel("products")).unwrap()).toBe(1);
    expect([products.signal.aborted, collections.signal.aborted]).toEqual([true, false]);
    expect((await actions.cancel()).unwrap()).toBe(2);
    expect(collections.signal.aborted).toBe(true);
  });
});
