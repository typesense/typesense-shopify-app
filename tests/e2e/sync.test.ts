import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { forEachLimit } from "../../scripts/dev-store/helper";
import { deleteProduct, updateProductTitle } from "../../scripts/dev-store/store";
import { type E2eEnvironment, preflight } from "./support/environment";
import { recordTiming, writeResults } from "./support/results";
import { createProduct, deleteProductIfExists, sweep, TEST_TAG, type TestProduct } from "./support/store";
import type { ProductDoc } from "./support/typesense";
import { waitFor, waitForQuiet } from "./support/wait";

// webhook, the refetch window, refetch: a minute leaves room for slow deliveries
const VISIBLE_TIMEOUT = 60_000;
// three quiet windows without a new refetch
const QUIET = 15_000;
// a window closes 30 s after its first id at the latest, so the burst has to be sent within it
const BURST_WINDOW_MS = 30_000;
const BURST_CONCURRENCY = 5;

const pre = await preflight(process.env);
if (!pre.ok) {
  process.stderr.write(`[e2e] skipped: ${pre.reason}\n`);
}

const env = (): E2eEnvironment => {
  if (!pre.ok) {
    throw new Error(pre.reason);
  }
  return pre.env;
};

const docsOf = (product: TestProduct) => async () => (await env().index.productDocs(product.id)).unwrap();

// one document per variant the product was created with, by id
const allVariants = (product: TestProduct, check: (doc: ProductDoc) => boolean) => (docs: ReadonlyArray<ProductDoc>) =>
  docs.map((d) => d.id).join(",") === product.variantIds.join(",") && docs.every(check);

const indexed = (product: TestProduct, from: number) =>
  waitFor(
    "variant documents",
    docsOf(product),
    allVariants(product, () => true),
    {
      timeoutMs: VISIBLE_TIMEOUT,
      from,
    },
  );

const titled = (product: TestProduct, title: string, from: number, timeoutMs = VISIBLE_TIMEOUT) =>
  waitFor(
    `title "${title}"`,
    docsOf(product),
    allVariants(product, (d) => d.title === title),
    { timeoutMs, from },
  );

const refetchesSettled = () =>
  waitForQuiet("refetch record", async () => (await env().index.refetchRecord()).unwrap(), { quietMs: QUIET });

describe.skipIf(!pre.ok)("sync against the dev store", () => {
  const products: Array<string> = [];
  const stamp = Date.now();

  const newProduct = async (label: string) => {
    const { admin, publicationId } = env();
    const product = (await createProduct(admin, publicationId, `${TEST_TAG} ${label} ${stamp}`)).unwrap();
    products.push(product.gid);
    return product;
  };

  beforeAll(async () => {
    const swept = (await sweep(env().admin)).unwrap();
    console.info(`[e2e] swept ${swept} stale products`);
  });

  afterEach(async () => {
    const failures: Array<string> = [];
    for (const product of products.splice(0)) {
      const removed = await deleteProductIfExists(env().admin, product);
      if (removed.isErr()) {
        failures.push(`${product}: ${removed.error.message}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`teardown failed: ${failures.join("; ")}`);
    }
  });

  afterAll(() => {
    if (pre.ok) {
      writeResults({ store: pre.env.shop, namespace: pre.env.index.namespace });
    }
  });

  it("shows a title edit in every variant document", async () => {
    const createdAt = Date.now();
    const product = await newProduct("edit");
    recordTiming("createVisibleMs", (await indexed(product, createdAt)).elapsedMs);

    const title = `${TEST_TAG} edited ${stamp}`;
    (await updateProductTitle(env().admin, product.gid, title)).unwrap();
    const edited = await titled(product, title, Date.now());
    recordTiming("editVisibleMs", edited.elapsedMs);
    expect(edited.value.map((d) => d.title)).toEqual(product.variantIds.map(() => title));
  });

  it("collapses a burst of 50 updates into one refetch that ends on the last title", async () => {
    const { admin, index } = env();
    const product = await newProduct("burst");
    await indexed(product, Date.now());
    // the create and its inventory webhooks have their own refetches
    const before = await refetchesSettled();
    expect(before, `${index.metaCollection} has no refetch:products record`).not.toBeNull();

    const titles = Array.from({ length: 50 }, (_, i) => `${TEST_TAG} burst ${stamp} #${i + 1}`);
    const last = titles.at(-1) ?? "";
    const burstAt = Date.now();
    // one at a time takes about 25 s, close to the window. the last title goes alone so it lands last
    (
      await forEachLimit(titles.slice(0, -1), BURST_CONCURRENCY, (title) =>
        updateProductTitle(admin, product.gid, title),
      )
    ).unwrap();
    (await updateProductTitle(admin, product.gid, last)).unwrap();
    const sentAt = Date.now();
    recordTiming("burstMutationsMs", sentAt - burstAt);
    expect(sentAt - burstAt, "the burst outlasted one refetch window").toBeLessThan(BURST_WINDOW_MS);

    recordTiming("burstVisibleMs", (await titled(product, last, sentAt, 90_000)).elapsedMs);
    const after = await refetchesSettled();

    expect((after?.runs ?? 0) - (before?.runs ?? 0)).toBe(1);
    expect(after?.lastIds).toContain(product.id);
    expect((await docsOf(product)()).map((d) => d.title)).toEqual(product.variantIds.map(() => last));
  }, 300_000);

  it("removes every variant document when the product is deleted", async () => {
    const product = await newProduct("delete");
    await indexed(product, Date.now());

    (await deleteProduct(env().admin, product.gid)).unwrap();
    const gone = await waitFor("no variant documents", docsOf(product), (docs) => docs.length === 0, {
      timeoutMs: VISIBLE_TIMEOUT,
      from: Date.now(),
    });
    recordTiming("deleteGoneMs", gone.elapsedMs);
    expect(gone.value).toEqual([]);
  });
});
