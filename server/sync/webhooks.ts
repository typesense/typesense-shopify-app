import { Result } from "better-result";
import { z } from "zod";
import { Gid, NumericId } from "../domain/ids";
import { decode } from "../lib/decode";
import { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import type { Bulk } from "../shopify/bulk";
import { stateIds } from "../state/documents";
import type { StateStore } from "../state/stateStore";
import { describeError } from "../tasks/classify";
import type { RefetchResource } from "../tasks/contracts";
import type { TaskFailed } from "../tasks/errors";
import type { RunOptions, Tasks } from "../tasks/tasks";
import type { DeleteLog } from "./deleteLog";
import { WebhookFailed } from "./errors";
import type { Indexer, IndexerError, QueueRefetch } from "./indexer";

// shopify retries a failed delivery 8 times over the next 4 hours
const DELIVERY_KEPT_MS = 4 * 60 * 60 * 1000;

const HEALTH_INTERVAL_MS = 60_000;

export interface WebhookDelivery {
  // as the template names it, PRODUCTS_UPDATE
  readonly topic: string;
  readonly webhookId: string;
  // the raw body, ids are read from its text
  readonly body: string;
}

export type WebhookOutcome = "handled" | "duplicate" | "ignored";

export interface Webhooks {
  receive(delivery: WebhookDelivery): Promise<Result<WebhookOutcome, WebhookFailed>>;
}

export interface WebhooksDeps {
  readonly tasks: Pick<Tasks, "run">;
  readonly bulk: Pick<Bulk, "notifyFinished">;
  readonly deleteLog: Pick<DeleteLog, "record">;
  readonly indexer: Pick<Indexer, "removeProducts" | "removeCollection">;
  readonly queueRefetch: QueueRefetch;
  // collects definition changes into one schema check
  readonly definitionsChanged: () => void;
  readonly store: Pick<StateStore, "put">;
  readonly log: Logger;
  readonly now: () => number;
}

// a decoded delivery, ready to run
type Run = () => Promise<Result<unknown, TaskFailed | IndexerError>>;

type Topic = (json: unknown) => Result<Run, DecodeFailed>;

const IdPayload = z.object({ id: NumericId });
const VariantPayload = z.object({ product_id: NumericId });
const InventoryLevelPayload = z.object({ inventory_item_id: NumericId });
const BulkFinishPayload = z.object({ admin_graphql_api_id: Gid });
const ShopRedactPayload = z.object({ shop_id: NumericId });

const on =
  <S extends z.ZodType>(
    payload: S,
    handle: (decoded: z.output<S>) => Promise<Result<unknown, TaskFailed | IndexerError>>,
  ): Topic =>
  (json) =>
    decode(payload, json, "webhook payload").map((decoded) => () => handle(decoded));

// json numbers past 2^53 lose digits. node passes the reviver each number's source text, and every number stays that text
const exactNumbers = (_key: string, value: unknown, context?: { readonly source?: unknown }): unknown =>
  typeof value === "number" && typeof context?.source === "string" ? context.source : value;

const parseBody = (body: string): Result<unknown, DecodeFailed> =>
  Result.try({
    try: (): unknown => JSON.parse(body, exactNumbers),
    catch: (cause) => {
      const issue = cause instanceof Error ? cause.message : String(cause);
      return new DecodeFailed({ source: "webhook body", issues: [issue], message: `invalid webhook body: ${issue}` });
    },
  });

const done = () => Promise.resolve(Result.ok(undefined));

const SINGLE_ATTEMPT: RunOptions = { retry: false };

// a write after the uninstall or redact cleanup recreates <ns>_meta
const UNRECORDED = new Set(["APP_UNINSTALLED", "SHOP_REDACT"]);

// coalesced topics only mark ids for a refetch and never trust the payload's other fields
export const createWebhooks = ({
  tasks,
  bulk,
  deleteLog,
  indexer,
  queueRefetch,
  definitionsChanged,
  store,
  log,
  now,
}: WebhooksDeps): Webhooks => {
  // when each delivery succeeded, oldest first
  const seen = new Map<string, number>();
  const inFlight = new Set<string>();
  const recordedAt = new Map<string, number>();

  const forgetBefore = (cutoff: number) => {
    for (const [webhookId, at] of seen) {
      if (at >= cutoff) {
        return;
      }
      seen.delete(webhookId);
    }
  };

  // the status page shows the last delivery per topic. a failed write fails nothing
  const recordDelivery = (topic: string, at: number, deliveryLog: Logger) => {
    const last = recordedAt.get(topic);
    if (UNRECORDED.has(topic) || (last !== undefined && at - last < HEALTH_INTERVAL_MS)) {
      return;
    }
    recordedAt.set(topic, at);
    void store.put("webhook", stateIds.webhook(topic), { lastReceivedAt: new Date(at).toISOString() }).then((put) => {
      if (put.isErr()) {
        deliveryLog.warn("webhook delivery not recorded", { error: put.error.message });
      }
    });
  };

  const refetchLater = (resource: RefetchResource, id: string) => {
    queueRefetch(resource, [id]);
    return done();
  };

  // a delete names only the definition's id, and the check reads every definition again anyway
  const definitionChanged = on(z.unknown(), () => {
    definitionsChanged();
    return done();
  });

  const topics = new Map<string, Topic>([
    ["PRODUCTS_CREATE", on(IdPayload, ({ id }) => refetchLater("products", id))],
    ["PRODUCTS_UPDATE", on(IdPayload, ({ id }) => refetchLater("products", id))],
    ["COLLECTIONS_CREATE", on(IdPayload, ({ id }) => refetchLater("collections", id))],
    ["COLLECTIONS_UPDATE", on(IdPayload, ({ id }) => refetchLater("collections", id))],
    // a variant never moves to another product
    ["VARIANTS_IN_STOCK", on(VariantPayload, ({ product_id }) => refetchLater("products", product_id))],
    ["VARIANTS_OUT_OF_STOCK", on(VariantPayload, ({ product_id }) => refetchLater("products", product_id))],
    [
      "INVENTORY_LEVELS_UPDATE",
      on(InventoryLevelPayload, ({ inventory_item_id }) => refetchLater("inventory_items", inventory_item_id)),
    ],
    // recorded first, a build that swaps meanwhile replays the delete on its new collection
    [
      "PRODUCTS_DELETE",
      on(IdPayload, ({ id }) => {
        deleteLog.record("products", id);
        return indexer.removeProducts([id]);
      }),
    ],
    [
      "COLLECTIONS_DELETE",
      on(IdPayload, ({ id }) => {
        deleteLog.record("collections", id);
        return indexer.removeCollection(id);
      }),
    ],
    [
      "BULK_OPERATIONS_FINISH",
      on(BulkFinishPayload, ({ admin_graphql_api_id }) => {
        bulk.notifyFinished(admin_graphql_api_id);
        return done();
      }),
    ],
    // the payload is the shop
    [
      "APP_UNINSTALLED",
      on(IdPayload, ({ id }) => tasks.run("lifecycle.uninstall", { shopifyShopId: id }, SINGLE_ATTEMPT)),
    ],
    [
      "SHOP_REDACT",
      on(ShopRedactPayload, ({ shop_id }) =>
        tasks.run("lifecycle.redact-shop", { shopifyShopId: shop_id }, SINGLE_ATTEMPT),
      ),
    ],
    ["SHOP_UPDATE", on(z.unknown(), () => tasks.run("lifecycle.shop-update", {}, SINGLE_ATTEMPT))],
    ["METAFIELD_DEFINITIONS_CREATE", definitionChanged],
    ["METAFIELD_DEFINITIONS_UPDATE", definitionChanged],
    ["METAFIELD_DEFINITIONS_DELETE", definitionChanged],
  ]);

  return {
    // a delivery counts as seen once it succeeded. shopify sends a failed one again
    receive: async ({ topic, webhookId, body }) => {
      const deliveryLog = log.child({ topic, webhookId });
      const at = now();
      forgetBefore(at - DELIVERY_KEPT_MS);
      if (seen.has(webhookId)) {
        return Result.ok("duplicate");
      }
      // shopify stops waiting after 5 seconds and sends the delivery again while the first try still runs. failing that
      // copy makes shopify send another about a minute later
      if (inFlight.has(webhookId)) {
        deliveryLog.info("webhook still running, shopify sends it again");
        return Result.err(new WebhookFailed({ topic, message: "the delivery is still running" }));
      }
      recordDelivery(topic, at, deliveryLog);
      const read = topics.get(topic);
      if (read === undefined) {
        return Result.ok("ignored");
      }
      const decoded = parseBody(body).andThen(read);
      // shopify would send the same payload again
      if (decoded.isErr()) {
        deliveryLog.error("webhook payload not understood, ignored", { error: decoded.error.message });
        seen.set(webhookId, now());
        return Result.ok("ignored");
      }
      inFlight.add(webhookId);
      try {
        const handled = await decoded.value();
        if (handled.isErr()) {
          const message = describeError(handled.error);
          deliveryLog.warn("webhook failed, shopify sends it again", { error: message });
          return Result.err(new WebhookFailed({ topic, message }));
        }
        seen.set(webhookId, now());
        return Result.ok("handled");
      } finally {
        inFlight.delete(webhookId);
      }
    },
  };
};
