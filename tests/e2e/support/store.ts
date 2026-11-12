import { Result } from "better-result";
import { z } from "zod";
import { gidToId } from "@server/domain/ids";
import { exponentialBackoff, retrying } from "@server/lib/retry";
import type { ShopifyAdmin, ShopifyAdminError } from "@server/shopify/admin";
import type { HelperError } from "../../../scripts/dev-store/helper";
import {
  deleteArticle,
  deleteBlog,
  deletePage,
  deleteProduct,
  markedArticles,
  markedBlogs,
  markedPages,
  publish,
  setProduct,
  taggedProducts,
  updateProductTitle,
} from "../../../scripts/dev-store/store";

// writes go through the test helper app, the app under test only reads
export const TEST_TAG = "ts-e2e";

// blogs, articles and pages carry it in their handle, since blogs and pages have no tags
export const TEST_HANDLE_PREFIX = `${TEST_TAG}-`;

export const REQUIRED_SCOPES = ["write_products", "write_publications", "write_inventory", "write_metaobjects"];

// only the content test writes blogs, articles and pages
export const CONTENT_SCOPE = "write_content";

export interface TestProduct {
  readonly gid: string;
  readonly id: string;
  // numeric, sorted as the document ids are
  readonly variantIds: ReadonlyArray<string>;
}

export interface ProductShape {
  readonly sizes?: ReadonlyArray<string>;
  // tracked variants start with nothing available and are not sold without stock
  readonly tracked?: boolean;
  // besides the test tag
  readonly tags?: ReadonlyArray<string>;
}

// active, published to the online store, a variant per size
export const createProduct = (
  admin: ShopifyAdmin,
  publicationId: string,
  title: string,
  { sizes = ["S", "M", "L"], tracked = false, tags = [] }: ProductShape = {},
): Promise<Result<TestProduct, HelperError>> =>
  setProduct(admin, {
    title,
    status: "ACTIVE",
    tags: [TEST_TAG, ...tags],
    productOptions: [{ name: "Size", values: sizes.map((name) => ({ name })) }],
    variants: sizes.map((name) => ({
      optionValues: [{ optionName: "Size", name }],
      price: "10.00",
      ...(tracked ? { inventoryPolicy: "DENY", inventoryItem: { tracked: true } } : {}),
    })),
  }).then(
    Result.andThenAsync((created) =>
      publish(admin, publicationId, created.gid).then(
        Result.map(() => ({
          gid: created.gid,
          id: gidToId(created.gid),
          variantIds: created.variantGids.map(gidToId).toSorted((a, b) => a.localeCompare(b)),
        })),
      ),
    ),
  );

const CollectionOrder = z.object({
  collectionByIdentifier: z.object({ products: z.object({ nodes: z.array(z.object({ id: z.string() })) }) }).nullable(),
});

// a collection's product ids in its own order, null when no collection has the handle
export const collectionOrder = (
  admin: ShopifyAdmin,
  handle: string,
): Promise<Result<ReadonlyArray<string> | null, ShopifyAdminError>> =>
  admin
    .graphql(
      `#graphql
      query e2eCollectionOrder($handle: String!) {
        collectionByIdentifier(identifier: { handle: $handle }) {
          products(first: 250, sortKey: COLLECTION_DEFAULT) { nodes { id } }
        }
      }`,
      { variables: { handle }, schema: CollectionOrder },
    )
    .then(Result.map((data) => data.collectionByIdentifier?.products.nodes.map((n) => gidToId(n.id)) ?? null));

// shopify refuses a write while another one on the same product is still being applied, sometimes. its docs don't say
// whether as a user error or a graphql error
export const updateTitle = (admin: ShopifyAdmin, gid: string, title: string): Promise<Result<void, HelperError>> =>
  retrying(() => updateProductTitle(admin, gid, title), {
    times: 5,
    delayMs: exponentialBackoff(500),
    shouldRetry: (error) => error.message.includes("This product is currently being modified"),
  });

// a product a test already deleted is fine
export const deleteProductIfExists = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  deleteProduct(admin, gid).then((deleted) =>
    deleted.isErr() && deleted.error._tag === "StoreRefused" && /not exist|not found/i.test(deleted.error.message)
      ? Result.ok(undefined)
      : deleted,
  );

// test blogs, articles and pages. only the content test, which has the scopes
export const sweepContent = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  let removed = 0;
  for (const [list, remove] of [
    [markedArticles, deleteArticle],
    [markedPages, deletePage],
    [markedBlogs, deleteBlog],
  ] as const) {
    const nodes = await list(admin, TEST_HANDLE_PREFIX);
    if (nodes.isErr()) {
      return nodes;
    }
    for (const node of nodes.value) {
      const deleted = await remove(admin, node.id);
      if (deleted.isErr()) {
        return deleted;
      }
      removed += 1;
    }
  }
  return Result.ok(removed);
};

// leftovers of a run that stopped before its teardown
export const sweep = async (admin: ShopifyAdmin): Promise<Result<number, HelperError>> => {
  const products = await taggedProducts(admin, TEST_TAG);
  if (products.isErr()) {
    return products;
  }
  for (const product of products.value) {
    const removed = await deleteProductIfExists(admin, product.id);
    if (removed.isErr()) {
      return removed;
    }
  }
  return Result.ok(products.value.length);
};
