import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REFETCH_VARIANTS_PAGE } from "@server/shopify/normalize";
import { forEachLimit } from "../../scripts/dev-store/helper";
import { gidToId, idToGid } from "@server/domain/ids";
import {
  createArticle,
  createBlog,
  createPage,
  deletePage,
  deleteProduct,
  setAvailable,
  updatePage,
} from "../../scripts/dev-store/store";
import { ignoreMoreTags } from "./support/config";
import { type E2eEnvironment, preflight } from "./support/environment";
import { recordTiming, writeResults } from "./support/results";
import {
  createProduct,
  deleteProductIfExists,
  type ProductShape,
  sweep,
  sweepContent,
  TEST_HANDLE_PREFIX,
  TEST_TAG,
  type TestProduct,
  updateTitle,
} from "./support/store";
import type { ProductDoc } from "./support/typesense";
import { waitFor, waitForQuiet } from "./support/wait";

// webhook, the refetch window, refetch: a minute leaves room for slow deliveries
const VISIBLE_TIMEOUT = 60_000;
// three quiet windows without a new refetch
const QUIET = 15_000;
// a window closes 30 s after its first id at the latest, so the burst has to be sent within it
const BURST_WINDOW_MS = 30_000;
const BURST_CONCURRENCY = 5;
// the app reconciles content at its interval, on the clock. a change in the minute before a run may not be in
// shopify's search yet, so the test waits for the run after that one, and gives a run two minutes
const SEARCH_LAG_MS = 60_000;
const RUN_MS = 2 * 60_000;
// a reload, the startup steps and the builds of the dev store's catalog take well under a minute
const REBUILD_TIMEOUT = 3 * 60_000;

// what an earlier run would have indexed
const seeded = (id: string) => ({
  id,
  title: "seeded",
  handle: `seeded-${id}`,
  body_html: "",
  body_html_safe: "",
  created_at: 0,
  updated_at: 0,
});

const nextRun = (at: number, intervalMs: number) => Math.ceil(at / intervalMs) * intervalMs;

const contentRunAfter = (at: number, intervalMs: number) => {
  const next = nextRun(at, intervalMs);
  return next - at < SEARCH_LAG_MS ? next + intervalMs : next;
};

const pre = await preflight(process.env);
if (!pre.ok) {
  process.stderr.write(`[e2e] skipped: ${pre.reason}\n`);
} else if (pre.env.contentSkip !== null) {
  process.stderr.write(`[e2e] content test skipped: ${pre.env.contentSkip}\n`);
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

// the builds the startup steps start when the settings their documents depend on differ from the last build's
const rebuiltForSettings = (from: number) =>
  waitFor(
    "products and articles rebuilt for the settings",
    () =>
      Promise.all(["products", "articles"].map(async (resource) => (await env().index.latestBuild(resource)).unwrap())),
    (builds) =>
      builds.every(
        (b) => b?.reason === "settings_change" && b.status === "DONE" && Date.parse(b.startedAt ?? "") >= from,
      ),
    { timeoutMs: REBUILD_TIMEOUT, intervalMs: 1_000, from },
  );

describe.skipIf(!pre.ok)("sync against the dev store", () => {
  const products: Array<string> = [];
  const stamp = Date.now();

  const name = (label: string) => ({
    title: `${TEST_TAG} ${label} ${stamp}`,
    handle: `${TEST_HANDLE_PREFIX}${label}-${stamp}`,
    body: `<p>${label}</p>`,
  });

  const newProduct = async (label: string, shape?: ProductShape) => {
    const { admin, publicationId } = env();
    const product = (await createProduct(admin, publicationId, `${TEST_TAG} ${label} ${stamp}`, shape)).unwrap();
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
    (await updateTitle(env().admin, product.gid, title)).unwrap();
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
      await forEachLimit(titles.slice(0, -1), BURST_CONCURRENCY, (title) => updateTitle(admin, product.gid, title))
    ).unwrap();
    (await updateTitle(admin, product.gid, last)).unwrap();
    const sentAt = Date.now();
    recordTiming("burstMutationsMs", sentAt - burstAt);
    expect(sentAt - burstAt, "the burst outlasted one refetch window").toBeLessThan(BURST_WINDOW_MS);

    recordTiming("burstVisibleMs", (await titled(product, last, sentAt, 90_000)).elapsedMs);
    const after = await refetchesSettled();

    expect((after?.runs ?? 0) - (before?.runs ?? 0)).toBe(1);
    expect(after?.lastIds).toContain(product.id);
    expect((await docsOf(product)()).map((d) => d.title)).toEqual(product.variantIds.map(() => last));
  }, 300_000);

  it("indexes and edits every variant of a product past the refetch's first page", async () => {
    const sizes = Array.from({ length: REFETCH_VARIANTS_PAGE + 20 }, (_, i) => `${i + 1}`);
    const createdAt = Date.now();
    const product = await newProduct("variants", { sizes });
    expect(product.variantIds).toHaveLength(sizes.length);
    recordTiming("manyVariantsVisibleMs", (await indexed(product, createdAt)).elapsedMs);

    const title = `${TEST_TAG} many variants edited ${stamp}`;
    (await updateTitle(env().admin, product.gid, title)).unwrap();
    expect((await titled(product, title, Date.now())).value).toHaveLength(sizes.length);
  }, 180_000);

  it("follows a variant's stock to zero and back", async () => {
    const product = await newProduct("stock", { sizes: ["One"], tracked: true });
    await indexed(product, Date.now());
    const variant = idToGid("ProductVariant", product.variantIds[0] ?? "");
    const stocked = (quantity: number) =>
      waitFor(
        `stock ${quantity}`,
        docsOf(product),
        allVariants(product, (d) => d.inventory_quantity === quantity && d.inventory_available === quantity > 0),
        { timeoutMs: VISIBLE_TIMEOUT, from: Date.now() },
      );

    (await setAvailable(env().admin, variant, 5)).unwrap();
    const inStock = await stocked(5);
    recordTiming("inStockVisibleMs", inStock.elapsedMs);
    expect(inStock.value.map((d) => d.inventory_available)).toEqual([true]);

    (await setAvailable(env().admin, variant, 0)).unwrap();
    const outOfStock = await stocked(0);
    recordTiming("outOfStockVisibleMs", outOfStock.elapsedMs);
    expect(outOfStock.value.map((d) => d.inventory_available)).toEqual([false]);
  });

  it.skipIf(!pre.ok || pre.env.contentSkip !== null)(
    "reconciles blog posts and pages on a scheduled run",
    async () => {
      const { admin, index, contentIntervalMs } = env();
      // leftovers of a run that stopped before its teardown
      (await sweepContent(admin)).unwrap();
      const page = async (label: string) =>
        gidToId((await createPage(admin, { ...name(label), isPublished: true })).unwrap().id);
      try {
        const blog = (
          await createBlog(admin, { title: `${TEST_TAG} blog ${stamp}`, handle: name("blog").handle })
        ).unwrap();
        const article = async (label: string, extra: Record<string, unknown>) =>
          gidToId(
            (
              await createArticle(admin, { ...name(label), blogId: blog.id, author: { name: TEST_TAG }, ...extra })
            ).unwrap().id,
          );
        const [edited, unpublished, deleted, added] = [
          await page("edited"),
          await page("unpublished"),
          await page("deleted"),
          await page("added"),
        ];
        const posted = await article("posted", { isPublished: true });
        const draft = await article("draft", { isPublished: false });
        const scheduled = await article("scheduled", { isPublished: false, publishDate: "2099-01-01T00:00:00Z" });

        (await index.seedContent("pages", [seeded(edited), seeded(unpublished), seeded(deleted)])).unwrap();

        const editedTitle = `${TEST_TAG} edited again ${stamp}`;
        (await updatePage(admin, idToGid("Page", edited), { title: editedTitle })).unwrap();
        (await updatePage(admin, idToGid("Page", unpublished), { isPublished: false })).unwrap();
        (await deletePage(admin, idToGid("Page", deleted))).unwrap();

        const changedAt = Date.now();
        const runAt = contentRunAfter(changedAt, contentIntervalMs);
        const expected = {
          pages: [
            { id: edited, title: editedTitle },
            { id: added, title: name("added").title },
          ].toSorted((a, b) => a.id.localeCompare(b.id)),
          articles: [{ id: posted, title: name("posted").title }],
        };
        // content has no webhook and the test starts no build or reconcile, so only a scheduled run writes it
        const reconciled = await waitFor(
          "the content run",
          async () => ({
            pages: (await index.contentDocs("pages", [edited, unpublished, deleted, added])).unwrap(),
            articles: (await index.contentDocs("articles", [posted, draft, scheduled])).unwrap(),
          }),
          (docs) => JSON.stringify(docs) === JSON.stringify(expected),
          { timeoutMs: runAt - changedAt + RUN_MS, intervalMs: 5_000, from: changedAt },
        );
        recordTiming("contentVisibleMs", reconciled.elapsedMs);
        expect(reconciled.value).toEqual(expected);
      } finally {
        (await sweepContent(admin)).unwrap();
      }
    },
    (pre.ok ? pre.env.contentIntervalMs : 0) + SEARCH_LAG_MS + RUN_MS + 120_000,
  );

  it.skipIf(!pre.ok || pre.env.contentSkip !== null)(
    "rebuilds products and posts when the ignore tags change, and again when they change back",
    async () => {
      const { admin, index, configPath } = env();
      // a run that stopped before restoring the config file leaves its own tag ignored, never the next run's
      const ignoredTag = `${TEST_TAG}-ignored-${stamp}`;
      (await sweepContent(admin)).unwrap();
      try {
        const createdAt = Date.now();
        const product = await newProduct("ignored", { sizes: ["One"], tags: [ignoredTag] });
        const blog = (
          await createBlog(admin, { title: `${TEST_TAG} blog ${stamp}`, handle: name("ignored-blog").handle })
        ).unwrap();
        const post = gidToId(
          (
            await createArticle(admin, {
              ...name("ignored-post"),
              blogId: blog.id,
              author: { name: TEST_TAG },
              isPublished: true,
              tags: [ignoredTag],
            })
          ).unwrap().id,
        );
        await indexed(product, createdAt);
        // the post would wait for the next content run, so it starts as an earlier run would have indexed it
        const blogFields = { tags: [ignoredTag], blog: { id: "0", title: "seeded", handle: "seeded" } };
        (await index.seedContent("articles", [{ ...seeded(post), ...blogFields }])).unwrap();
        const posts = async () => (await index.contentDocs("articles", [post])).unwrap();
        expect(await posts()).toEqual([{ id: post, title: "seeded" }]);

        const changedAt = Date.now();
        const config = ignoreMoreTags(configPath, [ignoredTag]);
        try {
          recordTiming("settingsRebuildMs", (await rebuiltForSettings(changedAt)).elapsedMs);
          expect(await docsOf(product)()).toEqual([]);
          expect(await posts()).toEqual([]);

          const restoredAt = Date.now();
          config.restore();
          await rebuiltForSettings(restoredAt);
          expect((await docsOf(product)()).map((d) => d.id)).toEqual(product.variantIds);
          expect(await posts()).toEqual([{ id: post, title: name("ignored-post").title }]);
        } finally {
          config.restore();
        }
      } finally {
        (await sweepContent(admin)).unwrap();
      }
    },
    VISIBLE_TIMEOUT + 2 * REBUILD_TIMEOUT + 60_000,
  );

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
