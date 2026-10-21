import { Result } from "better-result";
import { gidToId } from "@server/domain/ids";
import type { ShopifyAdmin } from "@server/shopify/admin";
import type { HelperError } from "../../../scripts/dev-store/helper";
import { deleteProduct, publish, setProduct, taggedProducts } from "../../../scripts/dev-store/store";

// writes go through the test helper app, the app under test only reads
export const TEST_TAG = "ts-e2e";

export const REQUIRED_SCOPES = ["write_products", "write_publications"];

export interface TestProduct {
  readonly gid: string;
  readonly id: string;
  // numeric, sorted as the document ids are
  readonly variantIds: ReadonlyArray<string>;
}

// active, published to the online store, three variants
export const createProduct = (
  admin: ShopifyAdmin,
  publicationId: string,
  title: string,
): Promise<Result<TestProduct, HelperError>> => {
  const sizes = ["S", "M", "L"];
  return setProduct(admin, {
    title,
    status: "ACTIVE",
    tags: [TEST_TAG],
    productOptions: [{ name: "Size", values: sizes.map((name) => ({ name })) }],
    variants: sizes.map((name) => ({ optionValues: [{ optionName: "Size", name }], price: "10.00" })),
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
};

// a product a test already deleted is fine
export const deleteProductIfExists = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  deleteProduct(admin, gid).then((deleted) =>
    deleted.isErr() && deleted.error._tag === "StoreRefused" && /not exist|not found/i.test(deleted.error.message)
      ? Result.ok(undefined)
      : deleted,
  );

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
