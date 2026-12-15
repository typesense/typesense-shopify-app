import { Result } from "better-result";
import type { ShopifyAdmin } from "../../server/shopify/admin";
import { createCatalog } from "../../server/shopify/catalog";
import {
  articles,
  BLOG,
  COLOR_PATTERN,
  FABRIC_TYPE,
  fabricDefinition,
  fabricFields,
  fabrics,
  FINISHES,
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
  PARTIAL_PRODUCT_HANDLE,
  partialColorProduct,
  type PlannedContent,
  plannedOrders,
  planProduct,
  productIndex,
  rankedCollections,
  rankedProductHandles,
  smartCollections,
  SORTS_COLLECTION,
  SORTS_JOIN_ORDER,
  SORTS_LATE_VARIANT,
  SORTS_PRODUCTS,
  sortsProductInput,
  swatches,
  type PlannedProduct,
  TRANSLATED_NAMES,
  TRANSLATED_PRODUCT_HANDLE,
  saleProducts,
  soldOutProducts,
  translatedProduct,
  UNLINKED_PRODUCT_HANDLE,
  unlinkedColorProduct,
} from "./data";
import { connectHelper, forEachLimit, type HelperError, MARKER, run, StoreRefused } from "./helper";
import {
  addToCollection,
  addVariant,
  countStore,
  createArticle,
  createBlog,
  createCollection,
  createMarket,
  createCatalogPublication,
  createMarketCatalog,
  publishedProductIds,
  createMetafieldDefinition,
  createPage,
  createPaidOrder,
  createPriceList,
  collectionMembers,
  deleteCollection,
  deleteProduct,
  enableLanguage,
  enableStandardMetaobject,
  ensureMetaobjectDefinition,
  markedArticles,
  markedBlogs,
  markedCollections,
  markedMarkets,
  markedPages,
  metafieldDefinitions as definedMetafields,
  printCounts,
  productOptions,
  productsByHandle,
  publish,
  publishLanguage,
  setFixedPrices,
  setMetafields,
  setProduct,
  shopLanguages,
  taggedOrders,
  taggedProducts,
  translateNames,
  upsertMetaobject,
} from "./store";

// tops the dev store up to this many variants, about 20 per product
const TARGET_VARIANTS = 5200;
const PRODUCTS_PER_MANUAL_COLLECTION = 15;
const CONCURRENCY = 3;
// a dev store takes at most five new orders a minute
const ORDER_GAP_MS = 13_000;
// shopify dates a product to the second
const SORTS_GAP_MS = 1_500;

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

// the sorts collection and its products, all made again when a run stopped part way, since the order they are made
// in is what the collection tests
const populateSorts = async (
  admin: ShopifyAdmin,
  publicationId: string,
): Promise<Result<{ readonly products: number; readonly collections: number }, HelperError>> => {
  const existing = await markedCollections(admin);
  if (existing.isErr()) {
    return existing;
  }
  const collection = existing.value.find((c) => c.handle === SORTS_COLLECTION.handle);
  if (collection !== undefined) {
    const members = await collectionMembers(admin, collection.id);
    if (members.isErr()) {
      return members;
    }
    if (members.value.join() === SORTS_JOIN_ORDER.join()) {
      return (await publish(admin, publicationId, collection.id)).map(() => ({ products: 0, collections: 0 }));
    }
    const deleted = await deleteCollection(admin, collection.id);
    if (deleted.isErr()) {
      return deleted;
    }
  }
  const leftovers = await productsByHandle(
    admin,
    SORTS_PRODUCTS.map((p) => p.handle),
  );
  if (leftovers.isErr()) {
    return leftovers;
  }
  for (const product of leftovers.value) {
    const deleted = await deleteProduct(admin, product.id);
    if (deleted.isErr()) {
      return deleted;
    }
  }
  console.log(`sorts collection: creating ${SORTS_PRODUCTS.length} products, one every ${SORTS_GAP_MS / 1000} s`);
  const gids = new Map<string, string>();
  const gidOf = (handle: string): string => {
    const gid = gids.get(handle);
    if (gid === undefined) {
      throw new Error(`${handle} is not among the sorts products`);
    }
    return gid;
  };
  for (const [i, product] of SORTS_PRODUCTS.entries()) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, SORTS_GAP_MS));
    }
    const made = await setProduct(admin, sortsProductInput(product));
    if (made.isErr()) {
      return made;
    }
    const published = await publish(admin, publicationId, made.value.gid);
    if (published.isErr()) {
      return published;
    }
    gids.set(product.handle, made.value.gid);
  }
  await new Promise((resolve) => setTimeout(resolve, SORTS_GAP_MS));
  const variant = await addVariant(
    admin,
    gidOf(SORTS_LATE_VARIANT.handle),
    { name: "Size", value: SORTS_LATE_VARIANT.size },
    SORTS_LATE_VARIANT.price,
  );
  if (variant.isErr()) {
    return variant;
  }
  const made = await createCollection(admin, {
    title: SORTS_COLLECTION.title,
    handle: SORTS_COLLECTION.handle,
    sortOrder: "MANUAL",
    descriptionHtml: `<p>${SORTS_COLLECTION.title}, in a manual order.</p>`,
  });
  if (made.isErr()) {
    return made;
  }
  // one call each, and the products join in this order
  for (const handle of SORTS_JOIN_ORDER) {
    const joined = await addToCollection(admin, made.value.id, [gidOf(handle)]);
    if (joined.isErr()) {
      return joined;
    }
  }
  const published = await publish(admin, publicationId, made.value.id);
  return published.map(() => ({ products: SORTS_PRODUCTS.length, collections: 1 }));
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

// the fabric type and its entries, brought back to the plan on every run, then the definitions that reference it
const populateDefinitions = async (
  admin: ShopifyAdmin,
): Promise<Result<{ readonly created: number; readonly fabrics: ReadonlyArray<string> }, HelperError>> => {
  const fabricType = await ensureMetaobjectDefinition(admin, fabricDefinition());
  if (fabricType.isErr()) {
    return fabricType;
  }
  const fabricGids: Array<string> = [];
  for (const fabric of fabrics()) {
    const entry = await upsertMetaobject(admin, FABRIC_TYPE, fabric.handle, fabric.fields);
    if (entry.isErr()) {
      return entry;
    }
    fabricGids.push(entry.value.id);
  }
  const owners = ["PRODUCT", "PRODUCTVARIANT"] as const;
  const existing = await Promise.all(owners.map((owner) => definedMetafields(admin, METAFIELD_NAMESPACE, owner)));
  // a product and a variant definition may share a key
  const defined = new Set<string>();
  for (const [i, listed] of existing.entries()) {
    if (listed.isErr()) {
      return listed;
    }
    for (const definition of listed.value) {
      defined.add(`${owners[i]} ${definition.key}`);
    }
  }
  const missing = metafieldDefinitions().filter((d) => !defined.has(`${d.ownerType} ${d.key}`));
  if (missing.length > 0) {
    console.log(`metafield definitions: creating ${missing.length}`);
  }
  for (const { metaobjectType, ...definition } of missing) {
    const validations =
      metaobjectType === undefined ? [] : [{ name: "metaobject_definition_id", value: fabricType.value }];
    const made = await createMetafieldDefinition(admin, { ...definition, validations });
    if (made.isErr()) {
      return made;
    }
  }
  return Result.ok({ created: missing.length, fabrics: fabricGids });
};

// the fabric and finish values, set again on every run
const populateMetafieldValues = async (
  admin: ShopifyAdmin,
  fabricGids: ReadonlyArray<string>,
): Promise<Result<number, HelperError>> => {
  const marked = await taggedProducts(admin, MARKER);
  if (marked.isErr()) {
    return marked;
  }
  const handles = marked.value.flatMap((p) => {
    const index = productIndex(p.handle);
    return index !== null && fabricFields(index) ? [p.handle] : [];
  });
  const products = await productsByHandle(admin, handles);
  if (products.isErr()) {
    return products;
  }
  const values = products.value.flatMap((product) => {
    const index = productIndex(product.handle) ?? 0;
    const variant = product.variants.nodes[0];
    const fabric = fabricGids[index % fabricGids.length];
    return [
      ...(fabric === undefined
        ? []
        : [
            {
              ownerId: product.id,
              namespace: METAFIELD_NAMESPACE,
              key: "fabric",
              type: "list.metaobject_reference",
              value: JSON.stringify([fabric]),
            },
          ]),
      ...(variant === undefined
        ? []
        : [
            {
              ownerId: variant.id,
              namespace: METAFIELD_NAMESPACE,
              key: "finish",
              type: "single_line_text_field",
              value: FINISHES[index % FINISHES.length] ?? FINISHES[0],
            },
          ]),
    ];
  });
  console.log(`metafield values: setting fabric and finish on ${products.value.length} products`);
  return (await setMetafields(admin, values)).map(() => products.value.length);
};

// creates the planned products the store lacks, publishes all of them and counts those it created
const ensureProducts = async (
  admin: ShopifyAdmin,
  publicationId: string,
  label: string,
  planned: ReadonlyArray<{ readonly handle: string; readonly input: Record<string, unknown> }>,
): Promise<Result<number, HelperError>> => {
  const existing = await productsByHandle(
    admin,
    planned.map((p) => p.handle),
  );
  if (existing.isErr()) {
    return existing;
  }
  let created = 0;
  for (const { handle, input } of planned) {
    const found = existing.value.find((p) => p.handle === handle);
    if (found === undefined) {
      console.log(`${label}: creating ${handle}`);
      created += 1;
    }
    const made = found === undefined ? await setProduct(admin, input) : Result.ok({ gid: found.id });
    if (made.isErr()) {
      return made;
    }
    // again on every run, in case a run stopped between creating and publishing
    const published = await publish(admin, publicationId, made.value.gid);
    if (published.isErr()) {
      return published;
    }
  }
  return Result.ok(created);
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
  const [red = "", navy = ""] = gids;
  return ensureProducts(admin, publicationId, "colour product", [
    { handle: LINKED_PRODUCT_HANDLE, input: linkedColorProduct(gids) },
    { handle: PARTIAL_PRODUCT_HANDLE, input: partialColorProduct(red, navy) },
    { handle: UNLINKED_PRODUCT_HANDLE, input: unlinkedColorProduct(red, navy) },
  ]);
};

const populateMarket = async (
  admin: ShopifyAdmin,
  onlinePublicationId: string,
): Promise<Result<number, HelperError>> => {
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
  // a catalog carries products through a publication, and the catalog made before this run may have none
  const marketPublication =
    catalog?.publication == null
      ? await createCatalogPublication(admin, catalogId.value)
      : Result.ok(catalog.publication.id);
  if (marketPublication.isErr()) {
    return marketPublication;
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
  // the market's catalog offers every product the online store publishes, the same set and no more
  const shared = await publishedProductIds(admin, onlinePublicationId);
  if (shared.isErr()) {
    return shared;
  }
  const onMarket = await forEachLimit(shared.value, CONCURRENCY, (gid): Promise<Result<void, HelperError>> =>
    publish(admin, marketPublication.value, gid),
  );
  if (onMarket.isErr()) {
    return onMarket;
  }
  console.log(`market: published ${shared.value.length} products to its catalog`);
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

// a product whose option and one of its values have french names, registered again on every run
const populateTranslated = async (admin: ShopifyAdmin, publicationId: string): Promise<Result<number, HelperError>> => {
  const existing = await productsByHandle(admin, [TRANSLATED_PRODUCT_HANDLE]);
  if (existing.isErr()) {
    return existing;
  }
  const [found] = existing.value;
  if (found === undefined) {
    console.log(`translated product: creating ${TRANSLATED_PRODUCT_HANDLE}`);
  }
  const made = found === undefined ? await setProduct(admin, translatedProduct()) : Result.ok({ gid: found.id });
  if (made.isErr()) {
    return made;
  }
  const published = await publish(admin, publicationId, made.value.gid);
  if (published.isErr()) {
    return published;
  }
  const options = await productOptions(admin, made.value.gid);
  if (options.isErr()) {
    return options;
  }
  const { locale, option, value } = TRANSLATED_NAMES;
  const color = options.value.find((o) => o.name === option.name);
  const teal = color?.values.find((v) => v.name === value.name);
  if (color === undefined || teal === undefined) {
    return Result.err(
      new StoreRefused({
        operation: "product",
        message: `${TRANSLATED_PRODUCT_HANDLE} lacks ${option.name} ${value.name}`,
      }),
    );
  }
  const translated = await translateNames(admin, locale, [
    { resourceId: color.id, value: option.translation },
    { resourceId: teal.id, value: value.translation },
  ]);
  return translated.map(() => (found === undefined ? 1 : 0));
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
  const sorts = await populateSorts(admin, publicationId.value);
  if (sorts.isErr()) {
    return sorts;
  }
  const definitions = await populateDefinitions(admin);
  if (definitions.isErr()) {
    return definitions;
  }
  const values = await populateMetafieldValues(admin, definitions.value.fabrics);
  if (values.isErr()) {
    return values;
  }
  const linked = await populateLinked(admin, publicationId.value);
  if (linked.isErr()) {
    return linked;
  }
  const market = await populateMarket(admin, publicationId.value);
  if (market.isErr()) {
    return market;
  }
  const languages = await populateLanguages(admin);
  if (languages.isErr()) {
    return languages;
  }
  const translated = await populateTranslated(admin, publicationId.value);
  if (translated.isErr()) {
    return translated;
  }
  const soldOut = await ensureProducts(admin, publicationId.value, "sold-out product", soldOutProducts());
  if (soldOut.isErr()) {
    return soldOut;
  }
  const sales = await ensureProducts(admin, publicationId.value, "sale product", saleProducts());
  if (sales.isErr()) {
    return sales;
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
    `\ncreated ${products.value + linked.value + sorts.value.products + translated.value + soldOut.value} products, ${collections.value + ranked.value + sorts.value.collections} collections, ${definitions.value.created} metafield definitions, ${market.value} markets, ${languages.value} languages, ${content.value} articles and pages and ${orders.value} orders`,
  );
  return (await countStore(admin)).map(printCounts);
});
