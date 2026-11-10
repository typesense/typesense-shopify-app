import type { Result } from "better-result";
import { connectHelper, forEachLimit, HANDLE_PREFIX, type HelperError, MARKER, run } from "./helper";
import {
  countStore,
  deleteArticle,
  deleteBlog,
  deleteCollection,
  deletePage,
  deleteProduct,
  markedArticles,
  markedBlogs,
  markedCollections,
  markedPages,
  printCounts,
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
    `\ndeleted ${products.value.length} products, ${collections.value.length} collections and ${content} blogs, articles and pages`,
  );
  return (await countStore(admin)).map(printCounts);
});
