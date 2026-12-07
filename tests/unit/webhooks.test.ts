import { Result } from "better-result";
import { describe, expect, it, vi } from "vitest";
import { DecodeFailed } from "@server/lib/errors";
import { createLogger } from "@server/lib/log";
import { stateIds } from "@server/state/documents";
import { createDeleteLog } from "@server/sync/deleteLog";
import type { IndexerError } from "@server/sync/indexer";
import { createWebhooks } from "@server/sync/webhooks";
import type { RefetchResource, TaskName } from "@server/tasks/contracts";
import { TaskFailed } from "@server/tasks/errors";
import type { RunOptions } from "@server/tasks/tasks";
import { TypesenseRequestError } from "@server/typesense/errors";
import { memoryStore } from "../support/tasks";

const HOUR = 60 * 60 * 1000;

// past 2^53, a plain JSON.parse reads 788032119674292900
const PRODUCT = "788032119674292922";

const unset = () => undefined;

const held = (): [Promise<void>, () => void] => {
  let release: () => void = unset;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return [hold, release];
};

interface Options {
  // the task runs that fail before the next one succeeds
  readonly failedRuns?: number;
  readonly hold?: Promise<void>;
}

const setup = ({ failedRuns = 0, hold }: Options = {}) => {
  let clock = 0;
  let failures = failedRuns;
  const queued: Array<[RefetchResource, ReadonlyArray<string>]> = [];
  const runs: Array<[TaskName, unknown, RunOptions | undefined]> = [];
  const removed: Array<string> = [];
  const finished: Array<string> = [];
  const logged: Array<string> = [];
  const store = memoryStore();
  let definitionChanges = 0;
  const deleteLog = createDeleteLog();
  const indexer = {
    removeProducts: (ids: ReadonlyArray<string>): Promise<Result<number, IndexerError>> => {
      removed.push(`products ${ids.join(",")}`);
      return Promise.resolve(Result.ok(ids.length));
    },
    removeCollection: (id: string): Promise<Result<void, IndexerError>> => {
      removed.push(`collection ${id}`);
      return Promise.resolve(Result.ok(undefined));
    },
  };
  const webhooks = createWebhooks({
    tasks: {
      run: async (name: TaskName, payload: unknown, options?: RunOptions): Promise<Result<void, TaskFailed>> => {
        runs.push([name, payload, options]);
        await hold;
        if (failures > 0) {
          failures -= 1;
          return Result.err(new TaskFailed({ task: name, message: "boom" }));
        }
        return Result.ok(undefined);
      },
    },
    bulk: { notifyFinished: (gid) => finished.push(gid) },
    deleteLog,
    indexer,
    definitionsChanged: () => {
      definitionChanges += 1;
    },
    queueRefetch: (resource, ids) => queued.push([resource, ids]),
    store,
    log: createLogger({
      level: "info",
      now: () => clock,
      write: (line) => {
        const entry: Record<string, unknown> = JSON.parse(line);
        logged.push(String(entry.msg));
      },
    }),
    now: () => clock,
  });
  const receive = (topic: string, webhookId: string, body: string) => webhooks.receive({ topic, webhookId, body });
  const at = (ms: number) => {
    clock = ms;
  };
  return {
    receive,
    at,
    queued,
    runs,
    removed,
    finished,
    logged,
    store,
    deleteLog,
    indexer,
    definitionChanges: () => definitionChanges,
  };
};

describe("webhooks", () => {
  it("queues the ids of coalesced topics exactly as the body writes them", async () => {
    const { receive, queued } = setup();
    const outcomes = [
      await receive(
        "PRODUCTS_UPDATE",
        "a",
        `{"id": ${PRODUCT}, "admin_graphql_api_id": "gid://shopify/Product/${PRODUCT}", "title": "Shirt"}`,
      ),
      await receive("COLLECTIONS_CREATE", "b", `{"id": 408372092144951419, "handle": "new"}`),
      await receive(
        "VARIANTS_OUT_OF_STOCK",
        "c",
        `{"id": 642667041472713922, "product_id": ${PRODUCT}, "inventory_quantity": 0}`,
      ),
      await receive(
        "INVENTORY_LEVELS_UPDATE",
        "d",
        `{"inventory_item_id": 271878346596884015, "location_id": 24826418, "available": 10}`,
      ),
    ];
    expect(outcomes.map((o) => o.isOk() && o.value)).toEqual(["handled", "handled", "handled", "handled"]);
    expect(queued).toEqual([
      ["products", [PRODUCT]],
      ["collections", ["408372092144951419"]],
      ["products", [PRODUCT]],
      ["inventory_items", ["271878346596884015"]],
    ]);
  });

  // the delete payload names only the definition's gid
  it("marks a change for each metafield definition created, updated or deleted, once per delivery", async () => {
    const { receive, definitionChanges, runs } = setup();
    const definition = `{"namespace": "custom", "key": "material", "owner_type": "Product", "type_name": "single_line_text_field"}`;
    const outcomes = [
      await receive("METAFIELD_DEFINITIONS_CREATE", "d1", definition),
      await receive("METAFIELD_DEFINITIONS_UPDATE", "d2", definition),
      await receive("METAFIELD_DEFINITIONS_DELETE", "d3", `{"id": "gid://shopify/MetafieldDefinition/1"}`),
      await receive("METAFIELD_DEFINITIONS_DELETE", "d3", `{"id": "gid://shopify/MetafieldDefinition/1"}`),
    ];
    expect(outcomes.map((o) => o.isOk() && o.value)).toEqual(["handled", "handled", "handled", "duplicate"]);
    expect(definitionChanges()).toBe(3);
    expect(runs).toEqual([]);
  });

  it("deletes by the exact id of a body with no gid, once per delivery, and records it for the build replay", async () => {
    const { receive, removed, deleteLog } = setup();
    const products = deleteLog.track("products");
    const collections = deleteLog.track("collections");
    const first = await receive("PRODUCTS_DELETE", "x", `{"id": ${PRODUCT}}`);
    const again = await receive("PRODUCTS_DELETE", "x", `{"id": ${PRODUCT}}`);
    expect([first.isOk() && first.value, again.isOk() && again.value]).toEqual(["handled", "duplicate"]);
    await receive("COLLECTIONS_DELETE", "y", `{"id": 408372092144951419, "published_scope": "web"}`);
    expect(removed).toEqual([`products ${PRODUCT}`, "collection 408372092144951419"]);
    expect(products.stop()).toEqual([PRODUCT]);
    expect(collections.stop()).toEqual(["408372092144951419"]);
  });

  it("runs the lifecycle tasks once each with the shop id from the body, and wakes a bulk wait", async () => {
    const { receive, runs, finished } = setup();
    await receive("APP_UNINSTALLED", "u", `{"id": 548380009, "name": "Super Toys", "domain": null}`);
    await receive("SHOP_REDACT", "r", `{"shop_id": 954889, "shop_domain": "toys.myshopify.com"}`);
    await receive("SHOP_UPDATE", "s", `{"id": 548380009, "primary_locale": "en"}`);
    await receive(
      "BULK_OPERATIONS_FINISH",
      "f",
      `{"admin_graphql_api_id": "gid://shopify/BulkOperation/147595010", "status": "completed"}`,
    );
    expect(runs).toEqual([
      ["lifecycle.uninstall", { shopifyShopId: "548380009" }, { retry: false }],
      ["lifecycle.redact-shop", { shopifyShopId: "954889" }, { retry: false }],
      ["lifecycle.shop-update", {}, { retry: false }],
    ]);
    expect(finished).toEqual(["gid://shopify/BulkOperation/147595010"]);
  });

  it("fails a delivery whose handler failed and handles it when shopify sends it again", async () => {
    const { receive, runs, indexer, removed } = setup({ failedRuns: 1 });
    const failed = await receive("APP_UNINSTALLED", "u", `{"id": 548380009}`);
    expect(failed.isErr() && failed.error).toMatchObject({ _tag: "WebhookFailed", topic: "APP_UNINSTALLED" });
    const resent = await receive("APP_UNINSTALLED", "u", `{"id": 548380009}`);
    expect(resent.isOk() && resent.value).toBe("handled");
    expect(runs).toHaveLength(2);

    vi.spyOn(indexer, "removeProducts").mockResolvedValueOnce(
      Result.err(
        new TypesenseRequestError({ operation: "collections.documents.delete", status: 503, message: "lagging" }),
      ),
    );
    expect((await receive("PRODUCTS_DELETE", "x", `{"id": 3}`)).isErr()).toBe(true);
    expect((await receive("PRODUCTS_DELETE", "x", `{"id": 3}`)).isOk()).toBe(true);

    // an export line that does not decode is the index's fault, not the payload's
    vi.spyOn(indexer, "removeCollection").mockResolvedValueOnce(
      Result.err(new DecodeFailed({ source: "export line", issues: ["product_id"], message: "invalid export line" })),
    );
    expect((await receive("COLLECTIONS_DELETE", "y", `{"id": 5}`)).isErr()).toBe(true);
    expect((await receive("COLLECTIONS_DELETE", "y", `{"id": 5}`)).isOk()).toBe(true);
    expect(removed).toEqual(["products 3", "collection 5"]);
  });

  // shopify gives up on a delivery after 5 seconds and sends it again a second or two later
  it("fails a delivery that is still running, and runs it again when shopify sends it after the first try failed", async () => {
    const [hold, release] = held();
    const { receive, runs, logged } = setup({ hold, failedRuns: 1 });
    const body = `{"shop_id": 954889}`;
    const first = receive("SHOP_REDACT", "r", body);
    const resent = await receive("SHOP_REDACT", "r", body);
    expect(resent.isErr() && resent.error).toMatchObject({ _tag: "WebhookFailed", topic: "SHOP_REDACT" });
    expect(logged).toEqual(["webhook still running, shopify sends it again"]);
    release();
    expect((await first).isErr()).toBe(true);
    const later = await receive("SHOP_REDACT", "r", body);
    expect(later.isOk() && later.value).toBe("handled");
    const last = await receive("SHOP_REDACT", "r", body);
    expect(last.isOk() && last.value).toBe("duplicate");
    expect(runs).toHaveLength(2);
  });

  it("forgets a delivery four hours after it succeeded", async () => {
    const { receive, at, queued } = setup();
    const body = `{"id": 1}`;
    await receive("PRODUCTS_UPDATE", "a", body);
    at(4 * HOUR);
    const kept = await receive("PRODUCTS_UPDATE", "a", body);
    expect(kept.isOk() && kept.value).toBe("duplicate");
    at(4 * HOUR + 1);
    const forgotten = await receive("PRODUCTS_UPDATE", "a", body);
    expect(forgotten.isOk() && forgotten.value).toBe("handled");
    expect(queued).toHaveLength(2);
  });

  it("records the last delivery per topic at most once a minute, never for uninstall or redact", async () => {
    const { receive, at, store, logged } = setup();
    const put = vi.spyOn(store, "put");
    at(120_000);
    await receive("SHOP_UPDATE", "1", "{}");
    at(150_000);
    await receive("SHOP_UPDATE", "2", "{}");
    at(180_000);
    await receive("SHOP_UPDATE", "3", "{}");
    await receive("CUSTOMERS_REDACT", "4", "{}");
    await receive("APP_UNINSTALLED", "5", `{"id": 548380009}`);
    await receive("SHOP_REDACT", "6", `{"shop_id": 954889}`);
    expect(put.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["webhook", stateIds.webhook("SHOP_UPDATE")],
      ["webhook", stateIds.webhook("SHOP_UPDATE")],
      ["webhook", stateIds.webhook("CUSTOMERS_REDACT")],
    ]);
    expect(store.docs.get(stateIds.webhook("SHOP_UPDATE"))).toEqual({
      lastReceivedAt: new Date(180_000).toISOString(),
    });

    put.mockResolvedValueOnce(
      Result.err(
        new TypesenseRequestError({ operation: "collections.documents.upsert", status: 503, message: "lagging" }),
      ),
    );
    const handled = await receive("PRODUCTS_UPDATE", "7", `{"id": 1}`);
    await vi.waitFor(() => expect(logged).toEqual(["webhook delivery not recorded"]));
    expect(handled.isOk() && handled.value).toBe("handled");
  });

  it("ignores a body it cannot read and a topic it does not handle", async () => {
    const { receive, queued, logged } = setup();
    const unread = [
      await receive("PRODUCTS_UPDATE", "a", `{"id": "gid://shopify/Product/1"}`),
      await receive("PRODUCTS_UPDATE", "a", `{"id": "gid://shopify/Product/1"}`),
      await receive("PRODUCTS_UPDATE", "b", "{"),
      await receive("PRODUCTS_UPDATE", "c", `{"id": 1.5}`),
      await receive("CUSTOMERS_DATA_REQUEST", "d", `{"shop_id": 954889}`),
    ];
    expect(unread.map((o) => o.isOk() && o.value)).toEqual(["ignored", "duplicate", "ignored", "ignored", "ignored"]);
    expect(queued).toEqual([]);
    expect(logged).toEqual([
      "webhook payload not understood, ignored",
      "webhook payload not understood, ignored",
      "webhook payload not understood, ignored",
    ]);
  });
});
