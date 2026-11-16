import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { REFETCH_VARIANTS_PAGE } from "@server/shopify/normalize";
import {
  articles,
  FABRIC_TYPE,
  METAFIELD_NAMESPACE,
  pages,
  type PlannedContent,
  rankedCollections,
} from "../../scripts/dev-store/data";
import { forEachLimit } from "../../scripts/dev-store/helper";
import type { HandleNode } from "../../scripts/dev-store/queries";
import { gidToId, idToGid } from "@server/domain/ids";
import {
  clearSeoHidden,
  createArticle,
  createBlog,
  createMetafieldDefinition,
  createPage,
  deleteMetafieldDefinition,
  deleteMetaobject,
  deletePage,
  deleteProduct,
  markedArticles,
  markedPages,
  metafieldDefinitions,
  publishedContent,
  setAvailable,
  setMetafields,
  setSeoHidden,
  updatePage,
  upsertMetaobject,
} from "../../scripts/dev-store/store";
import { ignoreMoreTags, reloadApp, setContentInterval } from "./support/config";
import { type E2eEnvironment, preflight } from "./support/environment";
import { recordTiming, writeResults } from "./support/results";
import {
  collectionOrder,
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
import type { MetafieldDoc, ProductDoc } from "./support/typesense";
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
// the shortest interval the config file allows, set while the content test runs
const CONTENT_INTERVAL_MINUTES = 1;
const CONTENT_INTERVAL_MS = CONTENT_INTERVAL_MINUTES * 60_000;
// a scheduled run's window starts a minute before the run before it, and shopify's clock may differ from this one
const HOLDER_WINDOW_MS = 90_000;
// a reload, the startup steps and the builds of the dev store's catalog take well under a minute
const REBUILD_TIMEOUT = 3 * 60_000;

// definitions the definition test creates, a run that stopped part way leaves them for the next to delete
const DEFINITION_NAMESPACE = "ts_e2e";

// the fabric and finish definitions store:populate creates
const POPULATED_FIELDS = [`p.m.${METAFIELD_NAMESPACE}.fabric.id`, `v.m.${METAFIELD_NAMESPACE}.finish`];

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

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

const POPULATE_MISSING = "store:populate's first page or post is missing or unpublished, run pnpm store:populate";

const populatedGid = (nodes: ReadonlyArray<HandleNode>, planned: PlannedContent | undefined) => {
  const node = nodes.find((n) => n.handle === planned?.handle);
  if (node === undefined) {
    throw new Error(POPULATE_MISSING);
  }
  return node.id;
};

const populated = async (admin: E2eEnvironment["admin"]): Promise<readonly [string, string]> => {
  const gids = [
    populatedGid((await markedPages(admin)).unwrap(), pages()[0]),
    populatedGid((await markedArticles(admin)).unwrap(), articles()[0]),
  ] as const;
  const published = (await publishedContent(admin, gids)).unwrap();
  if (!gids.every((gid) => published.get(gid) === true)) {
    throw new Error(POPULATE_MISSING);
  }
  return [gidToId(gids[0]), gidToId(gids[1])];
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

const indexed = (product: TestProduct, from: number, timeoutMs = VISIBLE_TIMEOUT) =>
  waitFor(
    "variant documents",
    docsOf(product),
    allVariants(product, () => true),
    {
      timeoutMs,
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

const metafieldsOf = (product: TestProduct) => async () => (await env().index.metafieldDocs(product.id)).unwrap();

// every variant document with the product's metafields and the variant's own, the first variant's given apart
const withMetafields = (product: TestProduct, p: unknown, firstV?: unknown) => (docs: ReadonlyArray<MetafieldDoc>) =>
  docs.length === product.variantIds.length &&
  docs.every((d, i) => sameJson(d.p, p) && sameJson(d.v, i === 0 ? firstV : undefined));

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
        allVariants(
          product,
          (d) =>
            d.inventory_quantity === quantity &&
            d.inventory_available === quantity > 0 &&
            d.product_available === quantity > 0,
        ),
        { timeoutMs: VISIBLE_TIMEOUT, from: Date.now() },
      );

    (await setAvailable(env().admin, variant, 5)).unwrap();
    const inStock = await stocked(5);
    recordTiming("inStockVisibleMs", inStock.elapsedMs);
    expect(inStock.value.map((d) => [d.inventory_available, d.product_available])).toEqual([[true, true]]);

    (await setAvailable(env().admin, variant, 0)).unwrap();
    const outOfStock = await stocked(0);
    recordTiming("outOfStockVisibleMs", outOfStock.elapsedMs);
    expect(outOfStock.value.map((d) => [d.inventory_available, d.product_available])).toEqual([[false, false]]);
  });

  it("marks a product hidden from search with seo.hidden, and searchable again once the value is removed", async () => {
    const product = await newProduct("seo-hidden");
    await indexed(product, Date.now());
    // a refetch the create left pending would read the metafield without its webhook
    await refetchesSettled();
    const flagged = (hidden: boolean) =>
      waitFor(
        `seo_hidden ${hidden}`,
        docsOf(product),
        allVariants(product, (d) => d.seo_hidden === hidden),
        {
          timeoutMs: VISIBLE_TIMEOUT,
          from: Date.now(),
        },
      );

    (await setSeoHidden(env().admin, [product.gid])).unwrap();
    const hidden = await flagged(true);
    recordTiming("seoHiddenVisibleMs", hidden.elapsedMs);
    expect(hidden.value.map((d) => d.seo_hidden)).toEqual(product.variantIds.map(() => true));

    (await clearSeoHidden(env().admin, [product.gid])).unwrap();
    const shown = await flagged(false);
    recordTiming("seoShownVisibleMs", shown.elapsedMs);
    expect(shown.value.map((d) => d.seo_hidden)).toEqual(product.variantIds.map(() => false));
  });

  it("indexes a product metafield set through the api from its products/update webhook", async () => {
    const product = await newProduct("metafield", { sizes: ["S", "M"] });
    await indexed(product, Date.now());
    const care = `${TEST_TAG} care ${stamp}`;
    const from = Date.now();
    (
      await setMetafields(env().admin, [
        {
          ownerId: product.gid,
          namespace: METAFIELD_NAMESPACE,
          key: "care",
          type: "single_line_text_field",
          value: care,
        },
      ])
    ).unwrap();
    const expected = { m: { [METAFIELD_NAMESPACE]: { care: [care] } } };
    const shown = await waitFor("care on every variant", metafieldsOf(product), withMetafields(product, expected), {
      timeoutMs: VISIBLE_TIMEOUT,
      from,
    });
    recordTiming("metafieldVisibleMs", shown.elapsedMs);
    expect(shown.value.map((d) => d.p)).toEqual(product.variantIds.map(() => expected));
  });

  it("rebuilds products for a new metafield definition, and again once it is deleted", async () => {
    const { admin, index } = env();
    const removeDefinitions = async () => {
      for (const definition of (await metafieldDefinitions(admin, DEFINITION_NAMESPACE, "PRODUCT")).unwrap()) {
        (await deleteMetafieldDefinition(admin, definition.id)).unwrap();
      }
    };
    await removeDefinitions();
    const key = `field_${stamp}`;
    const field = `p.m.${DEFINITION_NAMESPACE}.${key}`;
    const product = await newProduct("definition", { sizes: ["One"] });
    await indexed(product, Date.now());
    (
      await setMetafields(admin, [
        {
          ownerId: product.gid,
          namespace: DEFINITION_NAMESPACE,
          key,
          type: "single_line_text_field",
          value: "defined",
        },
      ])
    ).unwrap();
    const rebuilt = (withField: boolean, from: number) =>
      waitFor(
        withField ? "products rebuilt with the field" : "products rebuilt without the field",
        async () => ({
          build: (await index.latestBuild("products")).unwrap(),
          fields: (await index.productFields()).unwrap(),
        }),
        ({ build, fields }) =>
          build?.reason === "schema_change" &&
          build.status === "DONE" &&
          Date.parse(build.startedAt ?? "") >= from &&
          fields.includes(field) === withField,
        { timeoutMs: REBUILD_TIMEOUT, intervalMs: 1_000, from },
      );
    try {
      const definedAt = Date.now();
      (
        await createMetafieldDefinition(admin, {
          namespace: DEFINITION_NAMESPACE,
          key,
          name: `${TEST_TAG} ${stamp}`,
          type: "single_line_text_field",
          ownerType: "PRODUCT",
        })
      ).unwrap();
      const added = await rebuilt(true, definedAt);
      recordTiming("definitionRebuildMs", added.elapsedMs);
      expect(added.value.build?.docsFailed).toBe(0);
      expect((await metafieldsOf(product)()).map((d) => d.p)).toEqual([
        { m: { [DEFINITION_NAMESPACE]: { [key]: ["defined"] } } },
      ]);

      const deletedAt = Date.now();
      await removeDefinitions();
      expect((await rebuilt(false, deletedAt)).value.build?.docsFailed).toBe(0);
    } finally {
      await removeDefinitions();
    }
  });

  it.skipIf(!pre.ok || pre.env.contentSkip !== null)(
    "reconciles blog posts and pages, and the product edits no webhook reports, on a scheduled run",
    async () => {
      const { admin, index, configPath } = env();
      // leftovers of a run that stopped before its teardown
      (await sweepContent(admin)).unwrap();
      const page = async (label: string) =>
        gidToId((await createPage(admin, { ...name(label), isPublished: true })).unwrap().id);
      // published long before this run, and only the seo.hidden write puts them in it
      const [hiddenPage, hiddenPost] = await populated(admin);
      const hidden = [idToGid("Page", hiddenPage), idToGid("Article", hiddenPost)];
      (await clearSeoHidden(admin, hidden)).unwrap();
      const contentBuilds = () =>
        Promise.all(
          ["pages", "articles"].map(async (resource) => (await index.latestBuild(resource)).unwrap()?.buildId),
        );
      const builtBefore = await contentBuilds();
      let fabricGid: string | null = null;
      const interval = setContentInterval(configPath, CONTENT_INTERVAL_MINUTES);
      // after a hard timeout too, which the body's finally would miss while a request hangs
      onTestFinished(() => interval.restore());
      try {
        // pnpm dev loads the edited app on its next request, which this product's webhook sends
        const createdAt = Date.now();
        const subject = await newProduct("content-interval", { sizes: ["One"] });
        await indexed(subject, createdAt, REBUILD_TIMEOUT);
        const fields = (await index.productFields()).unwrap();
        if (!POPULATED_FIELDS.every((f) => fields.includes(f))) {
          throw new Error("store:populate's fabric and finish definitions are missing, run pnpm store:populate");
        }
        const fabricHandle = `${TEST_HANDLE_PREFIX}fabric-${stamp}`;
        const fabric = (
          await upsertMetaobject(admin, FABRIC_TYPE, fabricHandle, [
            { key: "name", value: `${TEST_TAG} fabric ${stamp}` },
          ])
        ).unwrap();
        fabricGid = fabric.id;
        const fabricOf = (label: string) => ({
          m: { [METAFIELD_NAMESPACE]: { fabric: [{ id: fabric.id, name: label }] } },
        });
        // nothing but the rename touches this product, and only the reference finds it
        const fabricHolder = await newProduct("fabric-holder", { sizes: ["One"] });
        const fabricSetAt = Date.now();
        (
          await setMetafields(admin, [
            {
              ownerId: fabricHolder.gid,
              namespace: METAFIELD_NAMESPACE,
              key: "fabric",
              type: "list.metaobject_reference",
              value: JSON.stringify([fabric.id]),
            },
          ])
        ).unwrap();
        // a product metafield sends its own webhook, the rename and the variant's finish below do not
        await waitFor(
          "the fabric",
          metafieldsOf(fabricHolder),
          withMetafields(fabricHolder, fabricOf(`${TEST_TAG} fabric ${stamp}`)),
          { timeoutMs: VISIBLE_TIMEOUT, from: Date.now() },
        );
        // a run reads products updated from a minute before the run before it. once a run starts past the holder's
        // write and that minute, with half a minute for the clocks, the holder's own updatedAt no longer lists it
        await waitFor(
          "a products run past the holder's write",
          async () => (await index.reconcileStartedAt("products", "updated_at")).unwrap(),
          (started) => started !== null && Date.parse(started) > fabricSetAt + HOLDER_WINDOW_MS,
          { timeoutMs: 3 * CONTENT_INTERVAL_MS + RUN_MS, intervalMs: 5_000 },
        );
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

        (
          await index.seedContent("pages", [seeded(edited), seeded(unpublished), seeded(deleted), seeded(hiddenPage)])
        ).unwrap();
        const seededBlog = { tags: [], blog: { id: "0", title: "seeded", handle: "seeded" } };
        (await index.seedContent("articles", [{ ...seeded(hiddenPost), ...seededBlog }])).unwrap();

        const editedTitle = `${TEST_TAG} edited again ${stamp}`;
        (await updatePage(admin, idToGid("Page", edited), { title: editedTitle })).unwrap();
        (await updatePage(admin, idToGid("Page", unpublished), { isPublished: false })).unwrap();
        (await deletePage(admin, idToGid("Page", deleted))).unwrap();
        (await setSeoHidden(admin, hidden)).unwrap();
        const renamed = `${TEST_TAG} fabric renamed ${stamp}`;
        const finish = `${TEST_TAG} finish ${stamp}`;
        (await upsertMetaobject(admin, FABRIC_TYPE, fabricHandle, [{ key: "name", value: renamed }])).unwrap();
        const firstVariant = idToGid("ProductVariant", subject.variantIds[0] ?? "");
        (
          await setMetafields(admin, [
            {
              ownerId: firstVariant,
              namespace: METAFIELD_NAMESPACE,
              key: "finish",
              type: "single_line_text_field",
              value: finish,
            },
          ])
        ).unwrap();

        const changedAt = Date.now();
        const expected = {
          pages: [
            { id: edited, title: editedTitle },
            { id: added, title: name("added").title },
          ].toSorted((a, b) => a.id.localeCompare(b.id)),
          articles: [{ id: posted, title: name("posted").title }],
        };
        // content has no webhook, and with no build started since the reload only a scheduled run writes it
        const reconciled = await waitFor(
          "the content run",
          async () => ({
            pages: (await index.contentDocs("pages", [edited, unpublished, deleted, added, hiddenPage])).unwrap(),
            articles: (await index.contentDocs("articles", [posted, draft, scheduled, hiddenPost])).unwrap(),
          }),
          (docs) => JSON.stringify(docs) === JSON.stringify(expected),
          { timeoutMs: CONTENT_INTERVAL_MS + SEARCH_LAG_MS + RUN_MS, intervalMs: 5_000, from: changedAt },
        );
        recordTiming("contentVisibleMs", reconciled.elapsedMs);
        expect(reconciled.value).toEqual(expected);
        // the scheduled products run finds the variant's product by its updatedAt and the renamed fabric's by reference
        const productsRun = await waitFor(
          "the products run",
          async () => ({ variant: await metafieldsOf(subject)(), fabric: await metafieldsOf(fabricHolder)() }),
          ({ variant, fabric: holder }) =>
            withMetafields(subject, undefined, { m: { [METAFIELD_NAMESPACE]: { finish: [finish] } } })(variant) &&
            withMetafields(fabricHolder, fabricOf(renamed))(holder),
          { timeoutMs: CONTENT_INTERVAL_MS + SEARCH_LAG_MS + RUN_MS, intervalMs: 5_000, from: changedAt },
        );
        recordTiming("productsRunVisibleMs", productsRun.elapsedMs);
        expect(await contentBuilds()).toEqual(builtBefore);
        // two runs starting less than an interval and a half apart show the app runs on the edited one. a skipped tick, or
        // a last start read from before the reload, only makes the test wait for the next pair
        const lastStart = async () => (await index.reconcileStartedAt("pages", "updated_at")).unwrap();
        let previous = await lastStart();
        const gapBetweenStarts = async () => {
          const current = await lastStart();
          if (current === previous || current === null || previous === null) {
            previous = current;
            return null;
          }
          const gap = Date.parse(current) - Date.parse(previous);
          previous = current;
          return gap;
        };
        const paired = await waitFor(
          "two content runs an interval apart",
          gapBetweenStarts,
          (gap) => gap !== null && gap < 1.5 * CONTENT_INTERVAL_MS,
          { timeoutMs: 3 * CONTENT_INTERVAL_MS + RUN_MS, intervalMs: 2_000 },
        );
        expect(paired.value).toBeLessThan(1.5 * CONTENT_INTERVAL_MS);
      } finally {
        (await clearSeoHidden(admin, hidden)).unwrap();
        (await sweepContent(admin)).unwrap();
        if (fabricGid !== null) {
          (await deleteMetaobject(admin, fabricGid)).unwrap();
        }
      }
    },
    REBUILD_TIMEOUT +
      VISIBLE_TIMEOUT +
      3 * CONTENT_INTERVAL_MS +
      RUN_MS +
      2 * (CONTENT_INTERVAL_MS + SEARCH_LAG_MS + RUN_MS) +
      3 * CONTENT_INTERVAL_MS +
      RUN_MS +
      120_000,
  );

  it.skipIf(!pre.ok || pre.env.contentSkip !== null)(
    "rebuilds products and posts when the ignore tags change, and again when they change back, seo.hidden read from the bulk export",
    async () => {
      const { admin, index, configPath } = env();
      // a run that stopped before restoring the config file leaves its own tag ignored, never the next run's
      const ignoredTag = `${TEST_TAG}-ignored-${stamp}`;
      (await sweepContent(admin)).unwrap();
      const [, hiddenPost] = await populated(admin);
      const hiddenPostGid = idToGid("Article", hiddenPost);
      (await clearSeoHidden(admin, [hiddenPostGid])).unwrap();
      try {
        const createdAt = Date.now();
        const product = await newProduct("ignored", { sizes: ["One"], tags: [ignoredTag] });
        const hiddenProduct = await newProduct("seo-hidden-rebuild", { sizes: ["One"] });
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
        await indexed(hiddenProduct, createdAt);
        (await setSeoHidden(admin, [hiddenProduct.gid, hiddenPostGid])).unwrap();
        // the write's own refetch lands before the build, one after the swap would carry the flag into the new collection
        await waitFor(
          "seo_hidden true",
          docsOf(hiddenProduct),
          allVariants(hiddenProduct, (d) => d.seo_hidden),
          {
            timeoutMs: VISIBLE_TIMEOUT,
            from: Date.now(),
          },
        );
        await refetchesSettled();
        // the post would wait for the next content run, so it starts as an earlier run would have indexed it
        const blogFields = { tags: [ignoredTag], blog: { id: "0", title: "seeded", handle: "seeded" } };
        (await index.seedContent("articles", [{ ...seeded(post), ...blogFields }])).unwrap();
        const posts = async () => (await index.contentDocs("articles", [post])).unwrap();
        expect(await posts()).toEqual([{ id: post, title: "seeded" }]);

        // pnpm dev loads the edited app on its next request, which a webhook for this product sends
        const nudge = async () => (await updateTitle(admin, product.gid, `${TEST_TAG} ignored ${Date.now()}`)).unwrap();
        const changedAt = Date.now();
        const config = ignoreMoreTags(configPath, [ignoredTag]);
        try {
          await nudge();
          recordTiming("settingsRebuildMs", (await rebuiltForSettings(changedAt)).elapsedMs);
          expect(await docsOf(product)()).toEqual([]);
          expect(await posts()).toEqual([]);
          // a rebuilt collection starts empty and only the bulk export put these in it
          expect((await docsOf(hiddenProduct)()).map((d) => d.seo_hidden)).toEqual([true]);
          expect((await index.contentDocs("articles", [hiddenPost])).unwrap()).toEqual([]);

          const restoredAt = Date.now();
          config.restore();
          await nudge();
          await rebuiltForSettings(restoredAt);
          expect((await docsOf(product)()).map((d) => d.id)).toEqual(product.variantIds);
          expect(await posts()).toEqual([{ id: post, title: name("ignored-post").title }]);
        } finally {
          config.restore();
        }
      } finally {
        (await clearSeoHidden(admin, [hiddenPostGid])).unwrap();
        (await sweepContent(admin)).unwrap();
      }
    },
    2 * VISIBLE_TIMEOUT + 2 * REBUILD_TIMEOUT + 90_000,
  );

  it(
    "ranks the best sellers collection's products in shopify's order once a start refreshes the ranking",
    async () => {
      const { admin, index } = env();
      const handle = rankedCollections().find((c) => c.sortOrder === "BEST_SELLING")?.handle ?? "";
      const order = (await collectionOrder(admin, handle)).unwrap();
      if (order === null || order.length < 2) {
        throw new Error(`${handle} is missing, run pnpm store:populate`);
      }
      const createdAt = Date.now();
      const product = await newProduct("best-selling", { sizes: ["One"] });
      await indexed(product, createdAt);
      // the reverse order, which only a refresh puts right
      (await index.setBestSellingRanks(new Map(order.map((id, i) => [id, order.length - i])))).unwrap();

      const reloadedAt = Date.now();
      reloadApp();
      // pnpm dev loads the edited app on its next request, which a webhook for this product sends
      (await updateTitle(admin, product.gid, `${TEST_TAG} best-selling ${Date.now()}`)).unwrap();
      // unranked products last, as a sort on the field puts them
      const byRank = (ranks: ReadonlyMap<string, number | null>) =>
        order.toSorted((a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity));
      const ranked = await waitFor(
        "ranks in shopify's order",
        async () => (await index.bestSellingRanks(order)).unwrap(),
        (ranks) => order.every((id) => typeof ranks.get(id) === "number") && byRank(ranks).join() === order.join(),
        { timeoutMs: REBUILD_TIMEOUT, intervalMs: 1_000, from: reloadedAt },
      );
      expect(byRank(ranked.value)).toEqual(order);
      recordTiming("bestSellingRefreshMs", ranked.elapsedMs);
    },
    VISIBLE_TIMEOUT + REBUILD_TIMEOUT + 30_000,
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
