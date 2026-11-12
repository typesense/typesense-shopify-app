import { Result } from "better-result";
import { COLOR_PATTERN, FABRIC_TYPE, METAFIELD_NAMESPACE, metafieldDefinitions as plannedDefinitions } from "./data";
import { connectHelper, forEachLimit, HANDLE_PREFIX, type HelperError, MARKER, run } from "./helper";
import {
  closeOrder,
  countStore,
  deleteArticle,
  deleteBlog,
  deleteCatalog,
  deleteCollection,
  deleteMarket,
  deleteMetafieldDefinition,
  deleteMetaobject,
  deleteMetaobjectDefinition,
  deleteOrder,
  deletePage,
  deleteProduct,
  markedArticles,
  markedBlogs,
  markedCollections,
  markedMarkets,
  markedMetaobjects,
  markedPages,
  metafieldDefinitions,
  metaobjectDefinitionId,
  printCounts,
  taggedOrders,
  taggedProducts,
} from "./store";

const CONCURRENCY = 3;

// a second check against deleting what the scripts did not create
const marked = (what: string, handle: string, tags?: ReadonlyArray<string>) => {
  const ok = tags === undefined ? handle.startsWith(HANDLE_PREFIX) : tags.includes(MARKER);
  if (!ok) {
    throw new Error(`refusing to delete unmarked ${what} ${handle}`);
  }
};

run(async () => {
  const helper = connectHelper(process.env);
  if (helper.isErr()) {
    return helper;
  }
  const { admin, shop } = helper.value;
  console.log(`connected to ${shop}`);

  const orders = await taggedOrders(admin, MARKER);
  if (orders.isErr()) {
    return orders;
  }
  console.log(`orders: deleting ${orders.value.length}`);
  for (const order of orders.value) {
    if (!order.tags.includes(MARKER)) {
      throw new Error(`refusing to delete unmarked order ${order.id}`);
    }
    const archived = order.closed ? Result.ok(undefined) : await closeOrder(admin, order.id);
    if (archived.isErr()) {
      return archived;
    }
    const removed = await deleteOrder(admin, order.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  const products = await taggedProducts(admin, MARKER);
  if (products.isErr()) {
    return products;
  }
  console.log(`products: deleting ${products.value.length}`);
  let done = 0;
  const deleted = await forEachLimit(
    products.value,
    CONCURRENCY,
    async (product): Promise<Result<void, HelperError>> => {
      marked("product", product.handle, product.tags);
      const removed = await deleteProduct(admin, product.id);
      done += 1;
      if (done % 25 === 0 || done === products.value.length) {
        console.log(`  ${done}/${products.value.length}`);
      }
      return removed;
    },
  );
  if (deleted.isErr()) {
    return deleted;
  }

  // after the products that link to them
  const entries = await markedMetaobjects(admin, COLOR_PATTERN);
  if (entries.isErr()) {
    return entries;
  }
  console.log(`color entries: deleting ${entries.value.length}`);
  for (const entry of entries.value) {
    marked("color entry", entry.handle);
    const removed = await deleteMetaobject(admin, entry.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  const fabricEntries = await markedMetaobjects(admin, FABRIC_TYPE);
  if (fabricEntries.isErr()) {
    return fabricEntries;
  }
  console.log(`fabric entries: deleting ${fabricEntries.value.length}`);
  for (const entry of fabricEntries.value) {
    marked("fabric entry", entry.handle);
    const removed = await deleteMetaobject(admin, entry.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  // only what store:populate plans, a product and a variant definition may share a key
  const planned = new Set(plannedDefinitions().map((d) => `${d.ownerType} ${d.key}`));
  const listed = await Result.allAsync([
    metafieldDefinitions(admin, METAFIELD_NAMESPACE, "PRODUCT"),
    metafieldDefinitions(admin, METAFIELD_NAMESPACE, "PRODUCTVARIANT"),
  ] as const);
  const definitions = listed.map(([onProducts, onVariants]) => [
    ...onProducts.filter((d) => planned.has(`PRODUCT ${d.key}`)),
    ...onVariants.filter((d) => planned.has(`PRODUCTVARIANT ${d.key}`)),
  ]);
  if (definitions.isErr()) {
    return definitions;
  }
  console.log(`metafield definitions: deleting ${definitions.value.length}`);
  for (const definition of definitions.value) {
    const removed = await deleteMetafieldDefinition(admin, definition.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  // after the definitions that reference it
  const fabricType = await metaobjectDefinitionId(admin, FABRIC_TYPE);
  if (fabricType.isErr()) {
    return fabricType;
  }
  if (fabricType.value !== null) {
    console.log("fabric type: deleting 1");
    const removed = await deleteMetaobjectDefinition(admin, fabricType.value);
    if (removed.isErr()) {
      return removed;
    }
  }

  const markets = await markedMarkets(admin);
  if (markets.isErr()) {
    return markets;
  }
  console.log(`markets: deleting ${markets.value.length}`);
  for (const market of markets.value) {
    marked("market", market.handle);
    for (const catalog of market.catalogs.nodes) {
      const removed = await deleteCatalog(admin, catalog.id);
      if (removed.isErr()) {
        return removed;
      }
    }
    const removed = await deleteMarket(admin, market.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  const collections = await markedCollections(admin);
  if (collections.isErr()) {
    return collections;
  }
  console.log(`collections: deleting ${collections.value.length}`);
  for (const collection of collections.value) {
    marked("collection", collection.handle);
    const removed = await deleteCollection(admin, collection.id);
    if (removed.isErr()) {
      return removed;
    }
  }

  // deleting a blog also deletes the posts still in it, marked or not
  let content = 0;
  for (const [what, list, remove] of [
    ["article", markedArticles, deleteArticle],
    ["page", markedPages, deletePage],
    ["blog", markedBlogs, deleteBlog],
  ] as const) {
    const nodes = await list(admin);
    if (nodes.isErr()) {
      return nodes;
    }
    console.log(`${what}s: deleting ${nodes.value.length}`);
    for (const node of nodes.value) {
      marked(what, node.handle);
      const removed = await remove(admin, node.id);
      if (removed.isErr()) {
        return removed;
      }
      content += 1;
    }
  }

  console.log(
    `\ndeleted ${orders.value.length} orders, ${products.value.length} products, ${entries.value.length} color entries, ${fabricEntries.value.length} fabric entries, ${definitions.value.length} metafield definitions, ${markets.value.length} markets, ${collections.value.length} collections and ${content} blogs, articles and pages`,
  );
  return (await countStore(admin)).map(printCounts);
});
