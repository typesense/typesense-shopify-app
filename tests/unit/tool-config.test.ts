import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { loadToolConfig } from "@server/config/toolConfig";

const example = readFileSync(join(import.meta.dirname, "../../typesense-shopify.example.json"), "utf8");

const load = (contents: string | null, overrides: Record<string, string | undefined> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tool-config-"));
  const path = join(dir, "config.json");
  if (contents !== null) {
    writeFileSync(path, contents);
  }
  return loadToolConfig({
    CONFIG_PATH: path,
    SHOPIFY_API_KEY: "client-id",
    SHOPIFY_API_SECRET: "client-secret",
    SHOPIFY_APP_URL: "https://tool.example.com",
    TYPESENSE_ADMIN_API_KEY: "admin-key",
    ...overrides,
  });
};

const failureMessage = async (contents: string | null, overrides: Record<string, string | undefined> = {}) => {
  const result = await load(contents, overrides);
  return result.isErr() ? result.error.message : "";
};

const withExample = (patch: (value: Record<string, unknown>) => void) => {
  const value: Record<string, unknown> = JSON.parse(example);
  patch(value);
  return JSON.stringify(value);
};

const withIndexing = (indexing: Record<string, unknown>) =>
  withExample((value) => {
    value.settings = { indexing };
  });

const withImport = (value: unknown) =>
  JSON.stringify({
    shop: "a.myshopify.com",
    typesense: { nodes: [{ host: "localhost", port: 8108, protocol: "http" }], import: value },
  });

const withShopify = (shopify: unknown) =>
  JSON.stringify({
    shop: "a.myshopify.com",
    shopify,
    typesense: { nodes: [{ host: "localhost", port: 8108, protocol: "http" }] },
  });

const withBulk = (bulk: unknown) => withShopify({ bulk });

const withNodes = (typesense: unknown, storefront?: unknown) =>
  withExample((value) => {
    value.typesense = typesense;
    if (storefront !== undefined) {
      value.storefront = storefront;
    }
  });

describe("tool config", () => {
  it("loads the example file with env secrets", async () => {
    const result = await load(example);
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    const config = result.value;
    expect(config.shop).toBe("your-store.myshopify.com");
    expect(config.nodes).toHaveLength(1);
    expect(config.namespace).toBeUndefined();
    expect(config.cleanupOnUninstall).toBe(true);
    expect(config.seeds.indexing.ignoreTags).toEqual(["typesense-ignore", "algolia-ignore"]);
    expect(config.logLevel).toBe("info");
    expect(config.appUrl).toBe("https://tool.example.com");
    expect(config.typesenseAdminApiKey.value()).toBe("admin-key");
    expect(String(config.shopifyApiSecret)).not.toContain("client-secret");
    expect(JSON.stringify(config)).not.toContain("client-secret");
    expect(inspect(config)).not.toContain("client-secret");
  });

  it("applies defaults for optional keys", async () => {
    const result = await load(
      JSON.stringify({
        shop: "a.myshopify.com",
        typesense: { nodes: [{ host: "localhost", port: 8108, protocol: "http" }] },
      }),
    );
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.seeds.indexing).toEqual({});
    expect(result.value.cleanupOnUninstall).toBe(true);
    expect(result.value.connectionTimeoutSeconds).toBe(10);
    expect(result.value.import).toEqual({ documentsPerRequest: 1000, timeoutSeconds: 3600, retrySeconds: 300 });
    expect(result.value.bulk).toEqual({ pollSeconds: 60 });
    expect(result.value.refetch).toEqual({ idsPerRequest: 50, quietSeconds: 5, maxWaitSeconds: 30 });
    expect(result.value.reconcile).toEqual({ contentIntervalMinutes: 15 });
  });

  it("reads the content reconcile interval and rejects one that does not divide the hour", async () => {
    for (const minutes of [1, 10, 30, 60]) {
      const result = await load(withShopify({ reconcile: { content_interval_minutes: minutes } }));
      expect(result.isOk() && result.value.reconcile).toEqual({ contentIntervalMinutes: minutes });
    }
    for (const minutes of [0, 7, 25, 90, 2.5]) {
      expect(await failureMessage(withShopify({ reconcile: { content_interval_minutes: minutes } }))).toContain(
        "shopify.reconcile.content_interval_minutes",
      );
    }
  });

  it("reads the bulk poll interval and rejects one that is not positive", async () => {
    const result = await load(withBulk({ poll_seconds: 15 }));
    expect(result.isOk() && result.value.bulk).toEqual({ pollSeconds: 15 });
    expect(await failureMessage(withBulk({ poll_seconds: 0 }))).toContain("shopify.bulk.poll_seconds");
    expect(await failureMessage(withBulk({ max_wait_seconds: 60 }))).toContain("max_wait_seconds");
  });

  it("reads the refetch batch size and rejects one shopify would refuse", async () => {
    const result = await load(withShopify({ refetch: { ids_per_request: 250 } }));
    expect(result.isOk() && result.value.refetch).toEqual({ idsPerRequest: 250, quietSeconds: 5, maxWaitSeconds: 30 });
    for (const ids of [0, 251, 2.5]) {
      expect(await failureMessage(withShopify({ refetch: { ids_per_request: ids } }))).toContain(
        "shopify.refetch.ids_per_request",
      );
    }
  });

  it("reads the refetch window and rejects one that is not positive", async () => {
    const result = await load(withShopify({ refetch: { quiet_seconds: 2, max_wait_seconds: 10 } }));
    expect(result.isOk() && result.value.refetch).toEqual({ idsPerRequest: 50, quietSeconds: 2, maxWaitSeconds: 10 });
    expect(await failureMessage(withShopify({ refetch: { quiet_seconds: 0 } }))).toContain(
      "shopify.refetch.quiet_seconds",
    );
    expect(await failureMessage(withShopify({ refetch: { max_wait_seconds: -1 } }))).toContain(
      "shopify.refetch.max_wait_seconds",
    );
  });

  it("reads the import settings and fills the ones left out", async () => {
    const result = await load(
      JSON.stringify({
        shop: "a.myshopify.com",
        typesense: {
          nodes: [{ host: "localhost", port: 8108, protocol: "http" }],
          import: { documents_per_request: 250 },
        },
      }),
    );
    expect(result.isOk() && result.value.import).toEqual({
      documentsPerRequest: 250,
      timeoutSeconds: 3600,
      retrySeconds: 300,
    });
  });

  it("rejects import settings that are not positive", async () => {
    expect(await failureMessage(withImport({ documents_per_request: 0 }))).toContain(
      "typesense.import.documents_per_request",
    );
    expect(await failureMessage(withImport({ documents_per_request: 1.5 }))).toContain(
      "typesense.import.documents_per_request",
    );
    expect(await failureMessage(withImport({ timeout_seconds: -1 }))).toContain("typesense.import.timeout_seconds");
    expect(await failureMessage(withImport({ batch_size: 40 }))).toContain("batch_size");
  });

  it("names the offending keys", async () => {
    const message = await failureMessage(
      withExample((value) => {
        value.shop = "your-store.com";
        value.namespace = "Bad_NS";
        value.namesapce = "typo";
      }),
    );
    expect(message).toContain("invalid config file");
    expect(message).toContain("shop: Expected a *.myshopify.com domain");
    expect(message).toContain("namespace: ");
    expect(message).toContain("namesapce");
  });

  it("rejects unknown keys at every level", async () => {
    const message = await failureMessage(
      withExample((value) => {
        value.typesense = { nodes: [{ host: "localhost", port: 8108, protocol: "http", hots: "x" }] };
        value.settings = { indexing: { namedTag: true }, search: {} };
      }),
    );
    expect(message).toContain("typesense.nodes.0: ");
    expect(message).toContain("hots");
    expect(message).toContain("settings.indexing: ");
    expect(message).toContain("namedTag");
    expect(message).toContain('settings: Unrecognized key: "search"');
  });

  it("requires https on public hosts", async () => {
    const node = (host: string, protocol: string) =>
      withExample((value) => {
        value.typesense = { nodes: [{ host, port: 8108, protocol }] };
      });
    expect(await failureMessage(node("search.example.com", "http"))).toContain(
      "typesense.nodes.0: search.example.com must use https",
    );
    expect((await load(node("localhost", "http"))).isOk()).toBe(true);
    const lan = withExample((value) => {
      value.typesense = { nodes: [{ host: "10.0.0.5", port: 8108, protocol: "http" }] };
      value.storefront = { nodes: [{ host: "search.example.com", port: 443, protocol: "https" }] };
    });
    expect((await load(lan)).isOk()).toBe(true);
    const nearest = withExample((value) => {
      value.typesense = {
        nodes: [{ host: "a.typesense.net", port: 443, protocol: "https" }],
        nearest_node: { host: "b.example.com", port: 80, protocol: "http" },
      };
    });
    expect(await failureMessage(nearest)).toContain("typesense.nearest_node: b.example.com must use https");
  });

  it("gives the storefront nodes that shoppers' browsers can reach", async () => {
    const cloud = { host: "a.typesense.net", port: 443, protocol: "https" };
    const lan = { host: "10.0.0.5", port: 8108, protocol: "http" };
    const local = { host: "localhost", port: 8108, protocol: "http" };
    const same = await load(withNodes({ nodes: [cloud], nearest_node: cloud }));
    expect(same.isOk() && same.value.storefront).toEqual({ nodes: [cloud], nearestNode: cloud });
    expect(await failureMessage(withNodes({ nodes: [lan] }))).toContain(
      "typesense.nodes.0: 10.0.0.5 must use https, the storefront calls it from shoppers' browsers, or set storefront.nodes",
    );
    const split = await load(withNodes({ nodes: [lan], nearest_node: lan }, { nodes: [cloud] }));
    expect(split.isOk() && split.value.storefront).toEqual({ nodes: [cloud], nearestNode: undefined });
    const message = await failureMessage(withNodes({ nodes: [cloud] }, { nodes: [cloud, lan], nearest_node: lan }));
    expect(message).toContain("storefront.nodes.1: 10.0.0.5 must use https");
    expect(message).toContain("storefront.nearest_node: 10.0.0.5 must use https");
    expect((await load(withNodes({ nodes: [local] }))).isOk()).toBe(true);
    expect((await load(withNodes({ nodes: [cloud] }, { nodes: [local], nearest_node: local }))).isOk()).toBe(true);
    expect(await failureMessage(withNodes({ nodes: [cloud] }, { nodes: [] }))).toContain("storefront.nodes");
    expect(await failureMessage(withNodes({ nodes: [cloud] }, { nodes: [cloud], extra: 1 }))).toContain(
      'storefront: Unrecognized key: "extra"',
    );
  });

  it("accepts only the indexing settings this release reads", async () => {
    const read = await load(withIndexing({ collections: false, pages: true, namedTags: true, ignoreTags: ["hide"] }));
    expect(read.isOk() && read.value.seeds.indexing).toEqual({
      collections: false,
      articles: false,
      pages: true,
      namedTags: true,
      ignoreTags: ["hide"],
    });
    const message = await failureMessage(
      withIndexing({ indexingMode: "VARIANT", orderCountWindowDays: 90, markets: {}, b2b: false }),
    );
    expect(message).toContain("settings.indexing: ");
    for (const key of ["indexingMode", "orderCountWindowDays", "markets", "b2b"]) {
      expect(message).toContain(key);
    }
  });

  it("rejects invalid json and missing files", async () => {
    expect(await failureMessage("{ nope")).toContain("invalid config file");
    expect(await failureMessage(null)).toContain("cannot read config file");
  });

  it("requires the secrets in the environment", async () => {
    expect(await failureMessage(example, { TYPESENSE_ADMIN_API_KEY: undefined })).toContain(
      "TYPESENSE_ADMIN_API_KEY: required",
    );
    expect(await failureMessage(example, { SHOPIFY_API_SECRET: "" })).toContain("SHOPIFY_API_SECRET: required");
    expect(await failureMessage(example, { SHOPIFY_API_KEY: undefined, SHOPIFY_API_SECRET: undefined })).toContain(
      "SHOPIFY_API_KEY: required; SHOPIFY_API_SECRET: required",
    );
  });

  it("requires the public url of the tool", async () => {
    expect(await failureMessage(example, { SHOPIFY_APP_URL: undefined })).toContain("SHOPIFY_APP_URL: required");
    expect(await failureMessage(example, { SHOPIFY_APP_URL: "not a url" })).toContain("SHOPIFY_APP_URL: required");
  });

  it("reads the log level from the environment", async () => {
    const debug = await load(example, { LOG_LEVEL: "debug" });
    expect(debug.isOk() && debug.value.logLevel).toBe("debug");
    expect(await failureMessage(example, { LOG_LEVEL: "loud" })).toContain("LOG_LEVEL");
  });
});
