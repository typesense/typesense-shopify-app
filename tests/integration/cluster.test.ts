import { Result } from "better-result";
import { Errors } from "typesense";
import Alias from "typesense/lib/Typesense/Alias";
import Collection from "typesense/lib/Typesense/Collection";
import Documents from "typesense/lib/Typesense/Documents";
import Keys from "typesense/lib/Typesense/Keys";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { fakeShopifyAdmin } from "@server/shopify/fakeAdmin";
import { createShopDetails } from "@server/shopify/shopDetails";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { NumericId } from "@server/domain/ids";
import { emptyRankReport, emptyRefetchReport } from "@server/sync/refetch";
import { createTasks, type TasksDeps } from "@server/tasks/tasks";
import { recordRemoved } from "@server/sync/removedProducts";
import { createCleanup } from "@server/typesense/cleanup";
import {
  absentOnNotFound,
  createCluster,
  ignoreNotFound,
  type ClusterConfig,
  type TypesenseCluster,
} from "@server/typesense/cluster";
import { createClusterStatus, probeConfig } from "@server/typesense/clusterStatus";
import { createConfigCheck } from "@server/typesense/configCheck";
import { createSearchKeys, listKeys } from "@server/typesense/keys";
import { createShopNamespace, fixedNamespace } from "@server/typesense/namespace";
import { ADMIN_KEY_ACTIONS, adminKeyCollectionsPattern } from "@server/typesense/naming";
import { startTypesense, type TypesenseHandle } from "../support/containers";
import { idleTaskDeps, uninstalledShopDetails } from "../support/tasks";

let ts: TypesenseHandle;
let cluster: TypesenseCluster;

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
});

afterAll(async () => {
  await ts?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const lagging = () =>
  new Errors.ServerError("Request failed with HTTP code 503 | Server said: Not Ready or Lagging", undefined, 503);

const configFor = (apiKey: string, nearestNode: ClusterConfig["nearestNode"] = null): ClusterConfig => ({
  nodes: ts.nodes,
  nearestNode,
  apiKey: new Redacted(apiKey),
});

// one shop per test, the cluster is shared. a configured namespace is a second deployment on the shop
const shopFor = (shopifyShopId: string, configured?: string) => {
  const ns = configured ?? `s${shopifyShopId}`;
  const namespace = fixedNamespace(ns);
  const store = createStateStore({ cluster, namespace, now: () => Date.now(), log: silentLogger });
  const keys = createSearchKeys({ cluster, store, namespace, log: silentLogger });
  const cleanup = createCleanup({ cluster, namespace: configured, log: silentLogger });
  const description = `typesense-shopify:${ns}:search`;
  const shopKeys = () =>
    listKeys(cluster).then((listed) => listed.unwrap().filter((key) => key.description === description));
  const removeStoreData = () => cleanup.removeStoreData(shopifyShopId);
  const tasks = (overrides: Partial<TasksDeps> = {}) => createTasks({ ...idleTaskDeps(store), cleanup, ...overrides });
  return {
    ns,
    namespace,
    id: NumericId.parse(shopifyShopId),
    store,
    keys,
    removeStoreData,
    tasks,
    description,
    shopKeys,
  };
};

const seedCollection = async (name: string) => {
  const created = await cluster.request("collections.create", (c) =>
    c.collections().create({ name, fields: [{ name: "title", type: "string" }] }),
  );
  expect(created.isOk()).toBe(true);
};

const collectionNames = async (prefix: string) =>
  (await cluster.request("collections.retrieve", (c) => c.collections().retrieve({ exclude_fields: "fields" })))
    .unwrap()
    .map((collection) => collection.name)
    .filter((name) => name.startsWith(prefix))
    .toSorted();

const aliasNames = async (prefix: string) =>
  (await cluster.request("aliases.retrieve", (c) => c.aliases().retrieve()))
    .unwrap()
    .aliases.map((alias) => alias.name)
    .filter((name) => name.startsWith(prefix));

describe("typesense cluster", () => {
  it("returns what the client answers", async () => {
    const debug = await cluster.request("debug.retrieve", (c) => c.debug.retrieve());
    expect(debug.isOk() && debug.value.version).toMatch(/^30\./);
  });

  it("turns a rejection into an error with its operation and status", async () => {
    const missing = await cluster.request("collections.retrieve", (c) => c.collections("nope").retrieve());
    expect(missing.isErr() && missing.error).toMatchObject({ operation: "collections.retrieve", status: 404 });
    const create = () =>
      cluster.request("collections.create", (c) =>
        c.collections().create({ name: "t_conflict", fields: [{ name: "title", type: "string" }] }),
      );
    expect((await create()).isOk()).toBe(true);
    const again = await create();
    expect(again.isErr() && again.error.status).toBe(409);
  });

  it("reads a 404 as absent on a lookup and as done on a delete, and nothing else", async () => {
    const lookup = await cluster
      .request("collections.retrieve", (c) => c.collections("nope").retrieve())
      .then(absentOnNotFound);
    expect(lookup.unwrap()).toBeNull();
    const deleted = await cluster
      .request("collections.delete", (c) => c.collections("nope").delete())
      .then(ignoreNotFound);
    expect(deleted.isOk()).toBe(true);
    const unauthorized = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted("wrong") });
    const rejected = await unauthorized
      .request("collections.retrieve", (c) => c.collections("nope").retrieve())
      .then(absentOnNotFound);
    expect(rejected.isErr() && rejected.error.status).toBe(401);
  });
});

const checkFor = (config: ClusterConfig, ns: string) =>
  createConfigCheck({
    cluster: createCluster(config),
    config,
    namespace: fixedNamespace(ns),
    indexed: ["products", "collections"],
  });

const seedShop = async (shop: ReturnType<typeof shopFor>) => {
  expect((await shop.keys.parent()).isOk()).toBe(true);
  await seedCollection(`${shop.ns}_products__1`);
  const aliased = await cluster.request("aliases.upsert", (c) =>
    c.aliases().upsert(`${shop.ns}_products`, { collection_name: `${shop.ns}_products__1` }),
  );
  expect(aliased.isOk()).toBe(true);
  expect((await recordRemoved(cluster, `${shop.ns}_removed`, new Map([["7", 1_765_706_400]]))).isOk()).toBe(true);
};

describe("cluster status", () => {
  it("probes the cluster and keeps the result for the status page", async () => {
    const status = createClusterStatus({ cluster: createCluster(probeConfig(configFor(ts.apiKey))), now: Date.now });
    expect(status.snapshot()).toEqual({ health: null, lastProbeAt: null, lastError: null });
    const health = (await status.probe()).unwrap();
    expect(health.healthy).toBe(true);
    expect(health.serverVersion).toMatch(/^30\./);
    expect(status.snapshot()).toEqual({ health, lastProbeAt: health.probedAt, lastError: null });
  });
});

describe("config check", () => {
  it("finds nothing wrong with a reachable cluster and the bootstrap key", async () => {
    expect(await checkFor(configFor(ts.apiKey), "s990001").problems()).toEqual([]);
  });

  it("reports an unreachable node", async () => {
    const config = configFor(ts.apiKey, { host: "127.0.0.1", port: 9, protocol: "http" });
    const problems = await checkFor(config, "s990001").problems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Node http:\/\/127\.0\.0\.1:9 is unreachable/);
  });

  it("reports what a restricted admin key lacks", async () => {
    const value = "restrictedkey1";
    const created = await cluster.request("keys.create", (c) =>
      c.keys().create({
        value,
        description: "restricted",
        actions: ["collections:*", "documents:*", "keys:*"],
        collections: ["^s990002_products.*"],
      }),
    );
    expect(created.isOk()).toBe(true);
    const problems = await checkFor(configFor(value), "s990002").problems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^The admin key is missing aliases:\*, /);
    expect(problems[0]).toMatch(/collection s990002_meta$/);
  });

  it("says when the key cannot list keys", async () => {
    const value = "nolistkey1";
    const created = await cluster.request("keys.create", (c) =>
      c.keys().create({ value, description: "no list", actions: ["documents:*"], collections: ["*"] }),
    );
    expect(created.isOk()).toBe(true);
    expect(await checkFor(configFor(value), "s990003").problems()).toEqual([
      "The admin key cannot list API keys (keys:list), its permissions could not be checked",
    ]);
  });
});

describe("search keys", () => {
  it("mints the parent key once and reuses it, without the meta collection", async () => {
    const shop = shopFor("990101");
    const key = (await shop.keys.parent()).unwrap();
    const again = (await shop.keys.parent()).unwrap();
    expect(again.id).toBe(key.id);
    expect(again.value.value()).toBe(key.value.value());
    const [stored, ...others] = await shop.shopKeys();
    expect(others).toEqual([]);
    expect(stored).toMatchObject({ id: key.id, actions: ["documents:search"] });
    // the meta collection holds this key's value
    await seedCollection(`${shop.ns}_products__1`);
    const searcher = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: key.value });
    const search = (collection: string) =>
      searcher.request("collections.documents.search", (c) =>
        c.collections(collection).documents().search({ q: "*", query_by: "title" }),
      );
    expect((await search(`${shop.ns}_products__1`)).isOk()).toBe(true);
    const meta = await search(`${shop.ns}_meta`);
    expect(meta.isErr() && meta.error.status).toBe(401);
  });

  it("shares one mint between concurrent callers", async () => {
    const shop = shopFor("990102");
    const create = vi.spyOn(Keys.prototype, "create");
    const minted = await Promise.all([shop.keys.parent(), shop.keys.parent(), shop.keys.parent()]);
    expect(new Set(minted.map((m) => m.unwrap().id)).size).toBe(1);
    expect(create).toHaveBeenCalledOnce();
  });

  it("mints a new key when the stored one was deleted from the cluster", async () => {
    const shop = shopFor("990103");
    const first = (await shop.keys.parent()).unwrap();
    expect((await cluster.request("keys.delete", (c) => c.keys(first.id).delete())).isOk()).toBe(true);
    const second = (await shop.keys.parent()).unwrap();
    expect(second.id).not.toBe(first.id);
    expect(await shop.store.get("key", stateIds.key)).toEqual(
      Result.ok({ id: second.id, value: second.value.value() }),
    );
  });

  it("deletes the key a resent create left behind", async () => {
    const shop = shopFor("990104");
    // the first answer is lost and the client sends the create again
    vi.spyOn(Keys.prototype, "create").mockImplementationOnce(async (params) => {
      await cluster.client.keys().create(params);
      return cluster.client.keys().create(params);
    });
    const key = (await shop.keys.parent()).unwrap();
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
  });

  it("leaves one key behind when the key cannot be stored, and the next mint removes it", async () => {
    const shop = shopFor("990106");
    vi.spyOn(Keys.prototype, "create").mockImplementationOnce(async (params) => {
      await cluster.client.keys().create(params);
      return cluster.client.keys().create(params);
    });
    vi.spyOn(Documents.prototype, "upsert").mockRejectedValueOnce(lagging());
    const failed = await shop.keys.parent();
    expect(failed.isErr()).toBe(true);
    expect(await shop.shopKeys()).toHaveLength(1);
    const key = (await shop.keys.parent()).unwrap();
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
  });

  it("sweeps again on the next call when a sweep failed", async () => {
    const shop = shopFor("990107");
    vi.spyOn(Keys.prototype, "create").mockImplementationOnce(async (params) => {
      await cluster.client.keys().create(params);
      return cluster.client.keys().create(params);
    });
    vi.spyOn(Keys.prototype, "retrieve").mockRejectedValueOnce(lagging());
    const key = (await shop.keys.parent()).unwrap();
    expect(await shop.shopKeys()).toHaveLength(2);
    expect((await shop.keys.parent()).unwrap().id).toBe(key.id);
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
  });

  it("reuses the stored key without the admin api", async () => {
    const shop = shopFor("990108");
    const key = (await shop.keys.parent()).unwrap();
    const offline = createShopDetails({ admin: fakeShopifyAdmin({}) });
    const keys = createSearchKeys({
      cluster,
      store: shop.store,
      namespace: createShopNamespace({ configured: undefined, shopDetails: offline }),
      log: silentLogger,
    });
    expect((await keys.parent()).unwrap().id).toBe(key.id);
  });

  it("leaves the key of another deployment on the same shop", async () => {
    const shop = shopFor("990110");
    const other = shopFor("990110", "d990110");
    const key = (await shop.keys.parent()).unwrap();
    const otherKey = (await other.keys.parent()).unwrap();
    expect((await shop.keys.parent()).unwrap().id).toBe(key.id);
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
    expect((await other.removeStoreData()).unwrap().keys).toBe(1);
    expect((await other.shopKeys()).map((k) => k.id)).not.toContain(otherKey.id);
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
  });

  it("mints a new key when the stored id belongs to another key", async () => {
    const shop = shopFor("990109");
    const other = await cluster.request("keys.create", (c) =>
      c.keys().create({ description: "unrelated", actions: ["documents:search"], collections: ["x"] }),
    );
    const otherId = other.unwrap().id;
    expect((await shop.store.put("key", stateIds.key, { id: otherId, value: "zzzzstale" })).isOk()).toBe(true);
    const key = (await shop.keys.parent()).unwrap();
    expect(key.id).not.toBe(otherId);
    const kept = await cluster.request("keys.retrieve", (c) => c.keys(otherId).retrieve());
    expect(kept.isOk()).toBe(true);
  });

  it("deletes keys an earlier failed mint left behind", async () => {
    const shop = shopFor("990105");
    const orphan = await cluster.request("keys.create", (c) =>
      c.keys().create({ description: shop.description, actions: ["documents:search"], collections: ["x"] }),
    );
    expect(orphan.isOk()).toBe(true);
    const key = (await shop.keys.parent()).unwrap();
    expect((await shop.shopKeys()).map((k) => k.id)).toEqual([key.id]);
  });
});

describe("cleanup", () => {
  it("removes the store's aliases, collections and search key, and nothing else", async () => {
    const shop = shopFor("990201");
    const other = shopFor("9902010");
    await seedShop(shop);
    await seedShop(other);
    const report = (await shop.removeStoreData()).unwrap();
    expect(report).toEqual({ aliases: 1, collections: 3, keys: 1, curationSets: 0 });
    expect(await collectionNames(`${shop.ns}_`)).toEqual([]);
    expect(await aliasNames(`${shop.ns}_`)).toEqual([]);
    expect(await shop.shopKeys()).toEqual([]);
    expect(await collectionNames(`${other.ns}_`)).toEqual(seeded(other).collections);
    expect(await aliasNames(`${other.ns}_`)).toEqual([`${other.ns}_products`]);
    expect(await other.shopKeys()).toHaveLength(1);
    const admin = await cluster.request("health.retrieve", (c) => c.health.retrieve());
    expect(admin.isOk()).toBe(true);
  });

  it("removes the store's boost set with the admin key's actions, and leaves every other curation set", async () => {
    const shop = shopFor("990204");
    const other = shopFor("9902040");
    for (const name of [`${shop.ns}_boosts`, `${shop.ns}_curation`, `${other.ns}_boosts`]) {
      await cluster.client.curationSets(name).upsert({ items: [] });
    }
    const value = "cleanup-admin";
    await cluster.client.keys().create({
      value,
      description: "the admin key the readme defines",
      actions: [...ADMIN_KEY_ACTIONS],
      collections: [adminKeyCollectionsPattern(shop.ns)],
    });
    const limited = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(value) });
    const cleanup = createCleanup({ cluster: limited, namespace: undefined, log: silentLogger });
    expect((await cleanup.removeStoreData(shop.id)).unwrap()).toEqual({
      aliases: 0,
      collections: 0,
      keys: 0,
      curationSets: 1,
    });
    const left = (await cluster.client.curationSets().retrieve()).map((set) => set.name);
    expect(left).not.toContain(`${shop.ns}_boosts`);
    expect(left).toEqual(expect.arrayContaining([`${shop.ns}_curation`, `${other.ns}_boosts`]));
    expect((await cleanup.removeStoreData(shop.id)).unwrap().curationSets).toBe(0);
    // the key's collection pattern does not reach curation sets
    const elsewhere = await limited.request("curationSets.delete", (c) =>
      c.curationSets(`${other.ns}_boosts`).delete(),
    );
    expect(elsewhere.isOk()).toBe(true);
  });

  it("removes the namespace from the config file", async () => {
    await seedCollection("custom990203_products__1");
    const cleanup = createCleanup({ cluster, namespace: "custom990203", log: silentLogger });
    expect((await cleanup.removeStoreData("990203")).unwrap()).toEqual({
      aliases: 0,
      collections: 1,
      keys: 0,
      curationSets: 0,
    });
    expect(await collectionNames("custom990203_")).toEqual([]);
  });

  it("goes on past a failed delete and reports it as retryable", async () => {
    const shop = shopFor("990202");
    await seedShop(shop);
    vi.spyOn(Alias.prototype, "delete").mockRejectedValueOnce(lagging());
    vi.spyOn(Collection.prototype, "delete").mockRejectedValueOnce(lagging());
    const failed = await shop.removeStoreData();
    expect(failed.isErr() && failed.error).toMatchObject({ _tag: "CleanupIncomplete", retryable: true });
    expect(await aliasNames(`${shop.ns}_`)).toEqual([`${shop.ns}_products`]);
    expect(await collectionNames(`${shop.ns}_`)).toHaveLength(1);
    expect(await shop.shopKeys()).toEqual([]);
    expect((await shop.removeStoreData()).unwrap()).toEqual({ aliases: 1, collections: 1, keys: 0, curationSets: 0 });
  });
});

const leftovers = async (shop: ReturnType<typeof shopFor>) => ({
  collections: await collectionNames(`${shop.ns}_`),
  aliases: await aliasNames(`${shop.ns}_`),
  keys: (await shop.shopKeys()).length,
});

// what seedShop leaves on the cluster
const seeded = (shop: ReturnType<typeof shopFor>) => ({
  collections: [`${shop.ns}_meta`, `${shop.ns}_products__1`, `${shop.ns}_removed`],
  aliases: [`${shop.ns}_products`],
  keys: 1,
});

describe("uninstall", () => {
  it.each([
    ["lifecycle.uninstall", "990301"],
    ["lifecycle.redact-shop", "990302"],
  ] as const)(
    "%s keeps the store's data while the app is installed and removes it once the app is gone",
    async (task, id) => {
      const shop = shopFor(id);
      await seedShop(shop);
      expect((await shop.tasks().run(task, { shopifyShopId: shop.id })).isOk()).toBe(true);
      expect(await leftovers(shop)).toEqual(seeded(shop));
      const gone = shop.tasks({ shopDetails: uninstalledShopDetails });
      expect((await gone.run(task, { shopifyShopId: shop.id })).isOk()).toBe(true);
      expect(await leftovers(shop)).toEqual({ collections: [], aliases: [], keys: 0 });
    },
  );

  it("keeps the store's data on uninstall when the config says to", async () => {
    const shop = shopFor("990304");
    await seedShop(shop);
    const tasks = shop.tasks({ shopDetails: uninstalledShopDetails, cleanupOnUninstall: false });
    expect((await tasks.run("lifecycle.uninstall", { shopifyShopId: shop.id })).isOk()).toBe(true);
    expect(await leftovers(shop)).toEqual(seeded(shop));
  });

  it("lets a running task write before the data goes, and leaves nothing behind", async () => {
    const shop = shopFor("990303");
    await seedShop(shop);
    const tasks = shop.tasks({
      shopDetails: uninstalledShopDetails,
      refetch: {
        // stops half a second after the abort and then reports success, which writes the refetch record
        products: async (_ids, options) => {
          await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve, { once: true }));
          await new Promise((resolve) => setTimeout(resolve, 500));
          return Result.ok(emptyRefetchReport);
        },
        collections: () => Promise.resolve(Result.ok(emptyRefetchReport)),
        articles: () => Promise.resolve(Result.ok(emptyRefetchReport)),
        pages: () => Promise.resolve(Result.ok(emptyRefetchReport)),
        bestSellingRanks: () => Promise.resolve(Result.ok(emptyRankReport)),
        inventoryItems: () => Promise.resolve(Result.ok(emptyRefetchReport)),
      },
    });
    const refetch = tasks.run("sync.refetch", { resource: "products", ids: ["1"] });
    const uninstall = tasks.run("lifecycle.uninstall", { shopifyShopId: shop.id }, { retry: false });
    expect((await uninstall).isOk()).toBe(true);
    expect((await refetch).isOk()).toBe(true);
    expect(await leftovers(shop)).toEqual({ collections: [], aliases: [], keys: 0 });
  });
});
