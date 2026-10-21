import { Result } from "better-result";
import type { ShopifyAdmin } from "../../server/shopify/admin";
import { createCatalog } from "../../server/shopify/catalog";
import { manualCollections, planProduct, productIndex, smartCollections, type PlannedProduct } from "./data";
import { connectHelper, forEachLimit, type HelperError, MARKER, run } from "./helper";
import {
  countStore,
  createCollection,
  markedCollections,
  printCounts,
  publish,
  setProduct,
  taggedProducts,
} from "./store";

// tops the dev store up to this many variants, about 20 per product
const TARGET_VARIANTS = 5200;
const PRODUCTS_PER_MANUAL_COLLECTION = 15;
const CONCURRENCY = 3;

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
  console.log(`\ncreated ${products.value} products and ${collections.value} collections`);
  return (await countStore(admin)).map(printCounts);
});
