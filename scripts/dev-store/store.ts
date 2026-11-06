import { Result } from "better-result";
import type { ShopifyAdmin, ShopifyAdminError } from "../../server/shopify/admin";
import { accepted, allNodes, HANDLE_PREFIX, type HelperError, MARKER, StoreRefused } from "./helper";
import {
  CollectionCreate,
  CollectionCreateMutation,
  CollectionDelete,
  CollectionDeleteMutation,
  CollectionNode,
  CollectionsQuery,
  Counts,
  CountsQuery,
  InventorySet,
  InventorySetMutation,
  MarkedProduct,
  MarkedProductsQuery,
  ProductDelete,
  ProductDeleteMutation,
  ProductSet,
  ProductSetMutation,
  ProductUpdate,
  ProductUpdateMutation,
  Publish,
  PublishMutation,
  VariantInventory,
  VariantInventoryQuery,
} from "./queries";

export const tagQuery = (tag: string) => `tag:'${tag}'`;

// search is only a first filter, the tag is checked again on every result
export const taggedProducts = (
  admin: ShopifyAdmin,
  tag: string,
): Promise<Result<ReadonlyArray<MarkedProduct>, ShopifyAdminError>> =>
  allNodes(admin, MarkedProductsQuery, MarkedProduct, { query: tagQuery(tag) }).then(
    Result.map((products) => products.filter((p) => p.tags.includes(tag))),
  );

export const markedCollections = (
  admin: ShopifyAdmin,
): Promise<Result<ReadonlyArray<CollectionNode>, ShopifyAdminError>> =>
  allNodes(admin, CollectionsQuery, CollectionNode).then(
    Result.map((collections) => collections.filter((c) => c.handle.startsWith(HANDLE_PREFIX))),
  );

export interface CreatedProduct {
  readonly gid: string;
  readonly variantGids: ReadonlyArray<string>;
}

// always creates, an identifier would update an existing product and drop the variants it leaves out
export const setProduct = (
  admin: ShopifyAdmin,
  input: Record<string, unknown>,
): Promise<Result<CreatedProduct, HelperError>> =>
  admin
    .graphql(ProductSetMutation, { variables: { input }, schema: ProductSet })
    .then(Result.andThen((data) => accepted("productSet", data.productSet)))
    .then(
      Result.andThen(({ product }) =>
        product === null
          ? Result.err(new StoreRefused({ operation: "productSet", message: "productSet returned no product" }))
          : Result.ok({ gid: product.id, variantGids: product.variants.nodes.map((v) => v.id) }),
      ),
    );

export const updateProductTitle = (
  admin: ShopifyAdmin,
  gid: string,
  title: string,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(ProductUpdateMutation, { variables: { product: { id: gid, title } }, schema: ProductUpdate })
    .then(Result.andThen((data) => accepted("productUpdate", data.productUpdate)))
    .then(Result.map(() => undefined));

// the available quantity at the first location that stocks the variant
export const setAvailable = (
  admin: ShopifyAdmin,
  variantGid: string,
  quantity: number,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(VariantInventoryQuery, { variables: { id: variantGid }, schema: VariantInventory })
    .then(
      Result.andThen((data): Result<{ itemId: string; locationId: string }, HelperError> => {
        const item = data.productVariant?.inventoryItem;
        const level = item?.inventoryLevels.nodes[0];
        return item === undefined || level === undefined
          ? Result.err(
              new StoreRefused({ operation: "inventorySetQuantities", message: `${variantGid} is stocked nowhere` }),
            )
          : Result.ok({ itemId: item.id, locationId: level.location.id });
      }),
    )
    .then(
      Result.andThenAsync(({ itemId, locationId }) =>
        admin
          .graphql(InventorySetMutation, {
            variables: {
              key: crypto.randomUUID(),
              input: {
                name: "available",
                reason: "correction",
                quantities: [{ inventoryItemId: itemId, locationId, quantity, changeFromQuantity: null }],
              },
            },
            schema: InventorySet,
          })
          .then(Result.andThen((data) => accepted("inventorySetQuantities", data.inventorySetQuantities))),
      ),
    )
    .then(Result.map(() => undefined));

export const deleteProduct = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(ProductDeleteMutation, { variables: { input: { id: gid } }, schema: ProductDelete })
    .then(Result.andThen((data) => accepted(`productDelete ${gid}`, data.productDelete)))
    .then(Result.map(() => undefined));

export const publish = (admin: ShopifyAdmin, publicationId: string, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(PublishMutation, { variables: { id: gid, input: [{ publicationId }] }, schema: Publish })
    .then(Result.andThen((data) => accepted(`publish ${gid}`, data.publishablePublish)))
    .then(Result.map(() => undefined));

export const createCollection = (
  admin: ShopifyAdmin,
  input: Record<string, unknown>,
): Promise<Result<CollectionNode, HelperError>> =>
  admin
    .graphql(CollectionCreateMutation, { variables: { input }, schema: CollectionCreate })
    .then(Result.andThen((data) => accepted("collectionCreate", data.collectionCreate)))
    .then(
      Result.andThen(({ collection }) =>
        collection === null
          ? Result.err(
              new StoreRefused({ operation: "collectionCreate", message: "collectionCreate returned nothing" }),
            )
          : Result.ok(collection),
      ),
    );

export const deleteCollection = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(CollectionDeleteMutation, { variables: { input: { id: gid } }, schema: CollectionDelete })
    .then(Result.andThen((data) => accepted(`collectionDelete ${gid}`, data.collectionDelete)))
    .then(Result.map(() => undefined));

export interface StoreCounts {
  readonly variants: number;
  readonly variantsExact: boolean;
  readonly markedProducts: number;
  readonly collections: number;
  readonly markedCollections: number;
}

export const countStore = async (admin: ShopifyAdmin): Promise<Result<StoreCounts, ShopifyAdminError>> => {
  const counts = await admin.graphql(CountsQuery, { variables: { productQuery: tagQuery(MARKER) }, schema: Counts });
  if (counts.isErr()) {
    return counts;
  }
  const collections = await allNodes(admin, CollectionsQuery, CollectionNode);
  return collections.map((all) => ({
    variants: counts.value.productVariantsCount?.count ?? 0,
    variantsExact: counts.value.productVariantsCount?.precision === "EXACT",
    markedProducts: counts.value.productsCount?.count ?? 0,
    collections: all.length,
    markedCollections: all.filter((c) => c.handle.startsWith(HANDLE_PREFIX)).length,
  }));
};

export const printCounts = (counts: StoreCounts): void => {
  console.log(`store now has:
  variants     ${counts.variants}${counts.variantsExact ? "" : " (at least)"}
  products     ${counts.markedProducts} marked
  collections  ${counts.collections} (${counts.markedCollections} marked)`);
};
