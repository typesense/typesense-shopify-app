import { Result } from "better-result";
import type { ShopifyAdmin } from "../../server/shopify/admin";
import { createCatalog } from "../../server/shopify/catalog";
import {
  articles,
  BLOG,
  COLOR_PATTERN,
  fixedPrices,
  LANGUAGES,
  LINKED_PRODUCT_HANDLE,
  linkedColorProduct,
  MARKET,
  manualCollections,
  marketInput,
  METAFIELD_NAMESPACE,
  metafieldDefinitions,
  pages,
  type PlannedContent,
  plannedOrders,
  planProduct,
  productIndex,
  rankedCollections,
  rankedProductHandles,
  smartCollections,
  swatches,
  type PlannedProduct,
} from "./data";
import { connectHelper, forEachLimit, type HelperError, MARKER, run, StoreRefused } from "./helper";
import {
  countStore,
  createArticle,
  createBlog,
  createCollection,
  createMarket,
  createMarketCatalog,
  createMetafieldDefinition,
  createPage,
  createPaidOrder,
  createPriceList,
  enableLanguage,
  enableStandardMetaobject,
  markedArticles,
  markedBlogs,
  markedCollections,
  markedMarkets,
  markedPages,
  metafieldDefinitions as definedMetafields,
  printCounts,
  productsByHandle,
  publish,
  publishLanguage,
  setFixedPrices,
  setProduct,
  shopLanguages,
  taggedOrders,
  taggedProducts,
  upsertMetaobject,
} from "./store";

// tops the dev store up to this many variants, about 20 per product
const TARGET_VARIANTS = 5200;
const PRODUCTS_PER_MANUAL_COLLECTION = 15;
const CONCURRENCY = 3;
// a dev store takes at most five new orders a minute
const ORDER_GAP_MS = 13_000;

const populateProducts = async (admin: ShopifyAdmin, publicationId: string): Promise<Result<number, HelperError>> => {
  const before = await countStore(admin);
  if (before.isErr()) {
    return before;
  }
  const existing = await taggedProducts(admin, MARKER);
  if (existing.isErr()) {
    return existing;
  }
  const missing = TARGET_VARIANTS - before.value.variants;
  console.log(
    `store has ${before.value.variants} variants (${existing.value.length} marked products), target is ${TARGET_VARIANTS}`,
  );
  if (missing <= 0) {
    console.log("products: nothing to add");
    return Result.ok(0);
  }

  const next = Math.max(0, ...existing.value.map((p) => productIndex(p.handle) ?? 0)) + 1;
  const plan: Array<PlannedProduct> = [];
  let planned = 0;
  for (let index = next; planned < missing; index++) {
    const product = planProduct(index);
    plan.push(product);
    planned += product.variantCount;
  }
  console.log(`products: creating ${plan.length} with ${planned} variants`);

  let done = 0;
  const created = await forEachLimit(plan, CONCURRENCY, async (product): Promise<Result<void, HelperError>> => {
    const set = await setProduct(admin, product.input);
    if (set.isErr()) {
      return set;
    }
    if (product.publish) {
      const published = await publish(admin, publicationId, set.value.gid);
      if (published.isErr()) {
        return published;
      }
    }
    done += 1;
    if (done % 10 === 0 || done === plan.length) {
      console.log(`  ${done}/${plan.length} products`);
    }
    return Result.ok(undefined);
  });
  return created.map(() => done);
};

const populateCollections = async (
  admin: ShopifyAdmin,
  publicationId: string,
): Promise<Result<number, HelperError>> => {
  const existing = await markedCollections(admin);
  if (existing.isErr()) {
    return existing;
  }
  const products = await taggedProducts(admin, MARKER);
  if (products.isErr()) {
    return products;
  }
  const handles = new Set(existing.value.map((c) => c.handle));
  const smart = smartCollections().filter((c) => !handles.has(c.handle));
  const manual = manualCollections().filter((c) => !handles.has(c.handle));
  console.log(`collections: creating ${smart.length} smart and ${manual.length} manual`);

  const ids = products.value.map((p) => p.id);
  let created = 0;
  for (const [i, collection] of [...smart, ...manual].entries()) {
    const start = (i * 7) % Math.max(1, ids.length);
    const members = [...ids.slice(start), ...ids.slice(0, start)].slice(0, PRODUCTS_PER_MANUAL_COLLECTION);
    const made = await createCollection(admin, {
      title: collection.title,
      handle: collection.handle,
      descriptionHtml: `<p>${collection.title}, a test collection.</p>`,
      ...(collection.rule === undefined
        ? { products: members }
        : { ruleSet: { appliedDisjunctively: false, rules: [{ ...collection.rule, relation: "EQUALS" }] } }),
    });
    if (made.isErr()) {
      return made;
    }
    if (collection.publish) {
      const published = await publish(admin, publicationId, made.value.id);
      if (published.isErr()) {
        return published;
      }
    }
    created += 1;
  }
  return Result.ok(created);
};

// the first variant of each product the orders buy
const rankedVariants = async (admin: ShopifyAdmin): Promise<Result<Map<string, string>, HelperError>> => {
  const handles = rankedProductHandles();
  const products = await productsByHandle(admin, handles);
  if (products.isErr()) {
    return products;
  }
  const variants = new Map(
    products.value.flatMap((p) => (p.variants.nodes[0] ? [[p.handle, p.variants.nodes[0].id]] : [])),
  );
  const missing = handles.filter((handle) => !variants.has(handle));
  return missing.length === 0
    ? Result.ok(variants)
    : Result.err(new StoreRefused({ operation: "ranked products", message: `missing ${missing.join(", ")}` }));
};

// a "Best selling" and a "Most relevant" collection over the products the orders buy, published on every run
const populateRanked = async (admin: ShopifyAdmin, publicationId: string): Promise<Result<number, HelperError>> => {
  const existing = await markedCollections(admin);
  if (existing.isErr()) {
    return existing;
  }
  const ids = new Map(existing.value.map((c) => [c.handle, c.id]));
  const missing = rankedCollections().filter((c) => !ids.has(c.handle));
  if (missing.length > 0) {
    const products = await productsByHandle(admin, rankedProductHandles());
    if (products.isErr()) {
      return products;
    }
    const found = new Set(products.value.map((p) => p.handle));
    const absent = rankedProductHandles().filter((handle) => !found.has(handle));
    if (absent.length > 0) {
      return Result.err(new StoreRefused({ operation: "ranked collections", message: `missing ${absent.join(", ")}` }));
    }
    console.log(`ranked collections: creating ${missing.length}`);
    for (const collection of missing) {
      const made = await createCollection(admin, {
        title: collection.title,
        handle: collection.handle,
        sortOrder: collection.sortOrder,
        descriptionHtml: `<p>${collection.title}, ordered by sales.</p>`,
        products: products.value.map((p) => p.id),
      });
      if (made.isErr()) {
        return made;
      }
      ids.set(collection.handle, made.value.id);
    }
  }
  for (const id of rankedCollections().flatMap((c) => ids.get(c.handle) ?? [])) {
    const published = await publish(admin, publicationId, id);
    if (published.isErr()) {
      return published;
    }
  }
  return Result.ok(missing.length);
};

// paid orders, so best-selling differs from newest first
const populateOrders = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const existing = await taggedOrders(admin, MARKER);
  if (existing.isErr()) {
    return existing;
  }
  const have = new Set(existing.value.flatMap((o) => o.tags));
  const missing = plannedOrders().filter((o) => !have.has(o.tag));
  if (missing.length === 0) {
    return Result.ok(0);
  }
  const variants = await rankedVariants(admin);
  if (variants.isErr()) {
    return variants;
  }
  console.log(`orders: creating ${missing.length}, one every ${ORDER_GAP_MS / 1000} s`);
  for (const [i, order] of missing.entries()) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, ORDER_GAP_MS));
    }
    const made = await createPaidOrder(
      admin,
      order.handles.flatMap((handle) => variants.value.get(handle) ?? []),
      [MARKER, order.tag],
    );
    if (made.isErr()) {
      return made;
    }
    console.log(`  ${i + 1}/${missing.length} orders`);
  }
  return Result.ok(missing.length);
};

const populateDefinitions = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const existing = await definedMetafields(admin, METAFIELD_NAMESPACE);
  if (existing.isErr()) {
    return existing;
  }
  const keys = new Set(existing.value.map((d) => d.key));
  const missing = metafieldDefinitions().filter((d) => !keys.has(d.key));
  if (missing.length > 0) {
    console.log(`metafield definitions: creating ${missing.length}`);
  }
  for (const definition of missing) {
    const made = await createMetafieldDefinition(admin, definition);
    if (made.isErr()) {
      return made;
    }
  }
  return Result.ok(missing.length);
};

// the swatch entries, brought back to the plan on every run, and the product linked to them
const populateLinked = async (admin: ShopifyAdmin, publicationId: string): Promise<Result<number, HelperError>> => {
  const enabled = await enableStandardMetaobject(admin, COLOR_PATTERN);
  if (enabled.isErr()) {
    return enabled;
  }
  const gids: Array<string> = [];
  for (const swatch of swatches()) {
    const entry = await upsertMetaobject(admin, COLOR_PATTERN, swatch.handle, swatch.fields);
    if (entry.isErr()) {
      return entry;
    }
    gids.push(entry.value.id);
  }
  const existing = await productsByHandle(admin, [LINKED_PRODUCT_HANDLE]);
  if (existing.isErr()) {
    return existing;
  }
  const found = existing.value[0];
  if (found === undefined) {
    console.log("linked color product: creating 1");
  }
  const made = found === undefined ? await setProduct(admin, linkedColorProduct(gids)) : Result.ok({ gid: found.id });
  if (made.isErr()) {
    return made;
  }
  // again on every run, in case a run stopped between creating and publishing
  return (await publish(admin, publicationId, made.value.gid)).map(() => (found === undefined ? 1 : 0));
};

const populateMarket = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const markets = await markedMarkets(admin);
  if (markets.isErr()) {
    return markets;
  }
  const existing = markets.value.find((m) => m.handle === MARKET.handle);
  if (existing === undefined) {
    console.log("market: creating 1");
  }
  const marketId = existing === undefined ? await createMarket(admin, marketInput()) : Result.ok(existing.id);
  if (marketId.isErr()) {
    return marketId;
  }
  const catalog = existing?.catalogs.nodes[0];
  const catalogId =
    catalog === undefined
      ? await createMarketCatalog(admin, {
          title: MARKET.name,
          status: "ACTIVE",
          context: { marketIds: [marketId.value] },
        })
      : Result.ok(catalog.id);
  if (catalogId.isErr()) {
    return catalogId;
  }
  const priceListId =
    catalog?.priceList == null
      ? await createPriceList(admin, {
          name: MARKET.name,
          currency: MARKET.currency,
          parent: { adjustment: { type: "PERCENTAGE_DECREASE", value: 0 } },
          catalogId: catalogId.value,
        })
      : Result.ok(catalog.priceList.id);
  if (priceListId.isErr()) {
    return priceListId;
  }
  const variants = await rankedVariants(admin);
  if (variants.isErr()) {
    return variants;
  }
  const ranked = rankedProductHandles().flatMap((handle) => variants.value.get(handle) ?? []);
  return (await setFixedPrices(admin, priceListId.value, fixedPrices(ranked))).map(() =>
    existing === undefined ? 1 : 0,
  );
};

const populateLanguages = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const shop = await shopLanguages(admin);
  if (shop.isErr()) {
    return shop;
  }
  const { locales, domainPresences } = shop.value;
  let published = 0;
  for (const locale of LANGUAGES) {
    const current = locales.find((l) => l.locale === locale);
    if (current?.published === true && domainPresences.every((id) => current.presences.includes(id))) {
      continue;
    }
    console.log(`language: publishing ${locale}`);
    if (current === undefined) {
      const enabled = await enableLanguage(admin, locale, domainPresences);
      if (enabled.isErr()) {
        return enabled;
      }
    }
    const made = await publishLanguage(admin, locale, [
      ...new Set([...(current?.presences ?? []), ...domainPresences]),
    ]);
    if (made.isErr()) {
      return made;
    }
    published += 1;
  }
  return Result.ok(published);
};

const contentInput = (c: PlannedContent) => ({
  title: c.title,
  handle: c.handle,
  body: c.body,
  isPublished: c.isPublished,
  ...(c.publishDate === undefined ? {} : { publishDate: c.publishDate }),
});

// a blog of articles and some pages, with a draft and a scheduled date among them
const populateContent = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const blogs = await markedBlogs(admin);
  if (blogs.isErr()) {
    return blogs;
  }
  const blog = blogs.value.find((b) => b.handle === BLOG.handle) ?? null;
  const blogId =
    blog === null
      ? await createBlog(admin, { title: BLOG.title, handle: BLOG.handle }).then(Result.map((b) => b.id))
      : Result.ok(blog.id);
  if (blogId.isErr()) {
    return blogId;
  }
  const [existingArticles, existingPages] = await Promise.all([markedArticles(admin), markedPages(admin)]);
  if (existingArticles.isErr()) {
    return existingArticles;
  }
  if (existingPages.isErr()) {
    return existingPages;
  }
  const have = new Set([...existingArticles.value, ...existingPages.value].map((n) => n.handle));
  const newArticles = articles().filter((a) => !have.has(a.handle));
  const newPages = pages().filter((p) => !have.has(p.handle));
  console.log(`content: creating ${newArticles.length} articles and ${newPages.length} pages`);
  for (const article of newArticles) {
    const made = await createArticle(admin, {
      ...contentInput(article),
      blogId: blogId.value,
      author: { name: "Test author" },
      tags: [...(article.tags ?? [])],
    });
    if (made.isErr()) {
      return made;
    }
  }
  for (const page of newPages) {
    const made = await createPage(admin, contentInput(page));
    if (made.isErr()) {
      return made;
    }
  }
  return Result.ok(newArticles.length + newPages.length);
};

run(async () => {
  const helper = connectHelper(process.env);
  if (helper.isErr()) {
    return helper;
  }
  const { admin, shop } = helper.value;
  console.log(`connected to ${shop}`);
  const publicationId = await createCatalog({ admin, settings: { idsPerRequest: 50 } }).onlineStorePublicationId();
  if (publicationId.isErr()) {
    return publicationId;
  }
  const products = await populateProducts(admin, publicationId.value);
  if (products.isErr()) {
    return products;
  }
  const collections = await populateCollections(admin, publicationId.value);
  if (collections.isErr()) {
    return collections;
  }
  const ranked = await populateRanked(admin, publicationId.value);
  if (ranked.isErr()) {
    return ranked;
  }
  const definitions = await populateDefinitions(admin);
  if (definitions.isErr()) {
    return definitions;
  }
  const linked = await populateLinked(admin, publicationId.value);
  if (linked.isErr()) {
    return linked;
  }
  const market = await populateMarket(admin);
  if (market.isErr()) {
    return market;
  }
  const languages = await populateLanguages(admin);
  if (languages.isErr()) {
    return languages;
  }
  const content = await populateContent(admin);
  if (content.isErr()) {
    return content;
  }
  const orders = await populateOrders(admin);
  if (orders.isErr()) {
    return orders;
  }
  console.log(
    `\ncreated ${products.value + linked.value} products, ${collections.value + ranked.value} collections, ${definitions.value} metafield definitions, ${market.value} markets, ${languages.value} languages, ${content.value} articles and pages and ${orders.value} orders`,
  );
  return (await countStore(admin)).map(printCounts);
});
