import { Result } from "better-result";
import type { ShopifyAdmin, ShopifyAdminError } from "../../server/shopify/admin";
import { accepted, allNodes, HANDLE_PREFIX, type HelperError, MARKER, StoreRefused } from "./helper";
import {
  ArticleCreate,
  ArticleCreateMutation,
  CatalogCreate,
  CatalogCreateMutation,
  CatalogDelete,
  CatalogDeleteMutation,
  Locales,
  LocalesQuery,
  MarketCreate,
  MarketCreateMutation,
  MarketDelete,
  MarketDeleteMutation,
  MarketNode,
  MarketsQuery,
  PublicationCreate,
  PublicationCreateMutation,
  PublicationProducts,
  PublicationProductsQuery,
  ArticleDelete,
  ArticleDeleteMutation,
  ArticlesQuery,
  BlogCreate,
  BlogCreateMutation,
  BlogDelete,
  BlogDeleteMutation,
  BlogsQuery,
  CollectionCreate,
  CollectionCreateMutation,
  CollectionAddProducts,
  CollectionAddProductsMutation,
  CollectionMembers,
  CollectionMembersQuery,
  CollectionDelete,
  CollectionDeleteMutation,
  CollectionNode,
  CollectionsQuery,
  ContentPublished,
  ContentPublishedQuery,
  Counts,
  CountsQuery,
  HandleNode,
  InventorySet,
  InventorySetMutation,
  MetafieldDefinitionCreate,
  MetafieldDefinitionCreateMutation,
  MetafieldDefinitionDelete,
  MetafieldDefinitionDeleteMutation,
  MetafieldDefinitionNode,
  MetafieldDefinitionsQuery,
  MetafieldsDelete,
  MetafieldsDeleteMutation,
  MetafieldsSet,
  MetafieldsSetMutation,
  MetaobjectDefinition,
  MetaobjectDefinitionCreate,
  MetaobjectDefinitionCreateMutation,
  MetaobjectDefinitionDelete,
  MetaobjectDefinitionDeleteMutation,
  MetaobjectDefinitionQuery,
  MetaobjectDelete,
  MetaobjectDeleteMutation,
  MetaobjectsQuery,
  MetaobjectUpsert,
  MetaobjectUpsertMutation,
  MarkedProduct,
  MarkedProductsQuery,
  OrderClose,
  OrderCloseMutation,
  OrderCreate,
  OrderCreateMutation,
  OrderDelete,
  OrderDeleteMutation,
  OrderNode,
  OrdersQuery,
  PageCreate,
  PageCreateMutation,
  PageDelete,
  PageDeleteMutation,
  PagesQuery,
  PageUpdate,
  PageUpdateMutation,
  PriceListCreate,
  PriceListCreateMutation,
  PriceListFixedPricesAdd,
  PriceListFixedPricesAddMutation,
  ProductDelete,
  ProductDeleteMutation,
  ProductOptions,
  ProductOptionsQuery,
  ProductSet,
  ProductSetMutation,
  ProductUpdate,
  ProductUpdateMutation,
  ProductsByQuery,
  ProductWithVariant,
  Publish,
  PublishMutation,
  ShopLocaleEnable,
  ShopLocaleEnableMutation,
  ShopLocaleUpdate,
  ShopLocaleUpdateMutation,
  StandardMetaobjectEnable,
  StandardMetaobjectEnableMutation,
  TranslatableContent,
  TranslatableContentQuery,
  TranslationsRegister,
  TranslationsRegisterMutation,
  VariantInventory,
  VariantInventoryQuery,
  VariantsBulkCreate,
  VariantsBulkCreateMutation,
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

// with each product's first variant, for orders
export const productsByHandle = (
  admin: ShopifyAdmin,
  handles: ReadonlyArray<string>,
): Promise<Result<ReadonlyArray<ProductWithVariant>, ShopifyAdminError>> =>
  allNodes(admin, ProductsByQuery, ProductWithVariant, {
    query: handles.map((handle) => `handle:'${handle}'`).join(" OR "),
  }).then(Result.map((products) => products.filter((p) => handles.includes(p.handle))));

export const taggedOrders = (
  admin: ShopifyAdmin,
  tag: string,
): Promise<Result<ReadonlyArray<OrderNode>, ShopifyAdminError>> =>
  allNodes(admin, OrdersQuery, OrderNode, { query: tagQuery(tag) }).then(
    Result.map((orders) => orders.filter((o) => o.tags.includes(tag))),
  );

// paid, without stock changes or emails
export const createPaidOrder = (
  admin: ShopifyAdmin,
  variantGids: ReadonlyArray<string>,
  tags: ReadonlyArray<string>,
): Promise<Result<string, HelperError>> =>
  admin
    .graphql(OrderCreateMutation, {
      variables: {
        order: {
          lineItems: variantGids.map((variantId) => ({ variantId, quantity: 1 })),
          financialStatus: "PAID",
          tags,
        },
        options: { inventoryBehaviour: "BYPASS", sendReceipt: false, sendFulfillmentReceipt: false },
      },
      schema: OrderCreate,
    })
    .then(Result.andThen((data) => accepted("orderCreate", data.orderCreate)))
    .then(
      Result.andThen(({ order }) =>
        order === null
          ? Result.err(new StoreRefused({ operation: "orderCreate", message: "orderCreate returned nothing" }))
          : Result.ok(order.id),
      ),
    );

export const closeOrder = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(OrderCloseMutation, { variables: { input: { id: gid } }, schema: OrderClose })
    .then(Result.andThen((data) => accepted(`orderClose ${gid}`, data.orderClose)))
    .then(Result.map(() => undefined));

export const deleteOrder = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(OrderDeleteMutation, { variables: { orderId: gid }, schema: OrderDelete })
    .then(Result.andThen((data) => accepted(`orderDelete ${gid}`, data.orderDelete)))
    .then(Result.map(() => undefined));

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

// a collection's products in its manual order
export const collectionMembers = (
  admin: ShopifyAdmin,
  gid: string,
): Promise<Result<ReadonlyArray<string>, ShopifyAdminError>> =>
  admin
    .graphql(CollectionMembersQuery, { variables: { id: gid }, schema: CollectionMembers })
    .then(Result.map((data) => data.collection?.products.nodes.map((node) => node.handle) ?? []));

// a collection sorted manually lists the products it gains after the ones it has
export const addToCollection = (
  admin: ShopifyAdmin,
  collectionGid: string,
  productGids: ReadonlyArray<string>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(CollectionAddProductsMutation, {
      variables: { id: collectionGid, productIds: productGids },
      schema: CollectionAddProducts,
    })
    .then(Result.andThen((data) => accepted("collectionAddProducts", data.collectionAddProducts)))
    .then(Result.map(() => undefined));

export const addVariant = (
  admin: ShopifyAdmin,
  productGid: string,
  option: { readonly name: string; readonly value: string },
  price: string,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(VariantsBulkCreateMutation, {
      variables: {
        productId: productGid,
        variants: [
          {
            optionValues: [{ optionName: option.name, name: option.value }],
            price,
            inventoryPolicy: "CONTINUE",
            inventoryItem: { tracked: false },
          },
        ],
      },
      schema: VariantsBulkCreate,
    })
    .then(Result.andThen((data) => accepted("productVariantsBulkCreate", data.productVariantsBulkCreate)))
    .then(Result.map(() => undefined));

export const deleteCollection = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(CollectionDeleteMutation, { variables: { input: { id: gid } }, schema: CollectionDelete })
    .then(Result.andThen((data) => accepted(`collectionDelete ${gid}`, data.collectionDelete)))
    .then(Result.map(() => undefined));

const marked =
  (query: string) =>
  (
    admin: ShopifyAdmin,
    prefix: string = HANDLE_PREFIX,
  ): Promise<Result<ReadonlyArray<HandleNode>, ShopifyAdminError>> =>
    allNodes(admin, query, HandleNode).then(Result.map((nodes) => nodes.filter((n) => n.handle.startsWith(prefix))));

export const markedBlogs = marked(BlogsQuery);

export const markedArticles = marked(ArticlesQuery);

export const markedPages = marked(PagesQuery);

const created =
  (operation: string) =>
  (node: HandleNode | null): Result<HandleNode, StoreRefused> =>
    node === null
      ? Result.err(new StoreRefused({ operation, message: `${operation} returned nothing` }))
      : Result.ok(node);

export const createBlog = (
  admin: ShopifyAdmin,
  blog: Record<string, unknown>,
): Promise<Result<HandleNode, HelperError>> =>
  admin
    .graphql(BlogCreateMutation, { variables: { blog }, schema: BlogCreate })
    .then(Result.andThen((data) => accepted("blogCreate", data.blogCreate)))
    .then(Result.andThen(({ blog: made }) => created("blogCreate")(made)));

export const createArticle = (
  admin: ShopifyAdmin,
  article: Record<string, unknown>,
): Promise<Result<HandleNode, HelperError>> =>
  admin
    .graphql(ArticleCreateMutation, { variables: { article }, schema: ArticleCreate })
    .then(Result.andThen((data) => accepted("articleCreate", data.articleCreate)))
    .then(Result.andThen(({ article: made }) => created("articleCreate")(made)));

export const createPage = (
  admin: ShopifyAdmin,
  page: Record<string, unknown>,
): Promise<Result<HandleNode, HelperError>> =>
  admin
    .graphql(PageCreateMutation, { variables: { page }, schema: PageCreate })
    .then(Result.andThen((data) => accepted("pageCreate", data.pageCreate)))
    .then(Result.andThen(({ page: made }) => created("pageCreate")(made)));

export const updatePage = (
  admin: ShopifyAdmin,
  gid: string,
  page: Record<string, unknown>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(PageUpdateMutation, { variables: { id: gid, page }, schema: PageUpdate })
    .then(Result.andThen((data) => accepted(`pageUpdate ${gid}`, data.pageUpdate)))
    .then(Result.map(() => undefined));

export const deleteBlog = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(BlogDeleteMutation, { variables: { id: gid }, schema: BlogDelete })
    .then(Result.andThen((data) => accepted(`blogDelete ${gid}`, data.blogDelete)))
    .then(Result.map(() => undefined));

export const deleteArticle = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(ArticleDeleteMutation, { variables: { id: gid }, schema: ArticleDelete })
    .then(Result.andThen((data) => accepted(`articleDelete ${gid}`, data.articleDelete)))
    .then(Result.map(() => undefined));

export const deletePage = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(PageDeleteMutation, { variables: { id: gid }, schema: PageDelete })
    .then(Result.andThen((data) => accepted(`pageDelete ${gid}`, data.pageDelete)))
    .then(Result.map(() => undefined));

export const metafieldDefinitions = (
  admin: ShopifyAdmin,
  namespace: string,
  ownerType: "PRODUCT" | "PRODUCTVARIANT",
): Promise<Result<ReadonlyArray<MetafieldDefinitionNode>, ShopifyAdminError>> =>
  allNodes(admin, MetafieldDefinitionsQuery, MetafieldDefinitionNode, { namespace, ownerType }).then(
    Result.map((definitions) => definitions.filter((d) => d.namespace === namespace)),
  );

export const createMetafieldDefinition = (
  admin: ShopifyAdmin,
  definition: Record<string, unknown>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetafieldDefinitionCreateMutation, { variables: { definition }, schema: MetafieldDefinitionCreate })
    .then(Result.andThen((data) => accepted("metafieldDefinitionCreate", data.metafieldDefinitionCreate)))
    .then(Result.map(() => undefined));

export const deleteMetafieldDefinition = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetafieldDefinitionDeleteMutation, { variables: { id: gid }, schema: MetafieldDefinitionDelete })
    .then(Result.andThen((data) => accepted(`metafieldDefinitionDelete ${gid}`, data.metafieldDefinitionDelete)))
    .then(Result.map(() => undefined));

export const publishedContent = (
  admin: ShopifyAdmin,
  gids: ReadonlyArray<string>,
): Promise<Result<ReadonlyMap<string, boolean>, ShopifyAdminError>> =>
  admin
    .graphql(ContentPublishedQuery, { variables: { ids: gids }, schema: ContentPublished })
    .then(
      Result.map((data) => new Map(data.nodes.flatMap((n) => (n === null ? [] : [[n.id, n.isPublished] as const])))),
    );

const SEO_HIDDEN = { namespace: "seo", key: "hidden" } as const;

// what the admin writes under the integer definition shopify's help recommends
export const setSeoHidden = (admin: ShopifyAdmin, gids: ReadonlyArray<string>): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetafieldsSetMutation, {
      variables: {
        metafields: gids.map((ownerId) => ({ ownerId, ...SEO_HIDDEN, type: "number_integer", value: "1" })),
      },
      schema: MetafieldsSet,
    })
    .then(Result.andThen((data) => accepted("metafieldsSet seo.hidden", data.metafieldsSet)))
    .then(Result.map(() => undefined));

// clearing the value in the admin deletes the metafield
export const clearSeoHidden = (admin: ShopifyAdmin, gids: ReadonlyArray<string>): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetafieldsDeleteMutation, {
      variables: { metafields: gids.map((ownerId) => ({ ownerId, ...SEO_HIDDEN })) },
      schema: MetafieldsDelete,
    })
    .then(Result.andThen((data) => accepted("metafieldsDelete seo.hidden", data.metafieldsDelete)))
    .then(Result.map(() => undefined));

// up to 25 values in each request
export const setMetafields = async (
  admin: ShopifyAdmin,
  metafields: ReadonlyArray<Record<string, unknown>>,
): Promise<Result<void, HelperError>> => {
  for (let i = 0; i < metafields.length; i += 25) {
    const set = await admin
      .graphql(MetafieldsSetMutation, { variables: { metafields: metafields.slice(i, i + 25) }, schema: MetafieldsSet })
      .then(Result.andThen((data) => accepted("metafieldsSet", data.metafieldsSet)));
    if (set.isErr()) {
      return set;
    }
  }
  return Result.ok(undefined);
};

// null when the store has no definition of the type
export const metaobjectDefinitionId = (
  admin: ShopifyAdmin,
  type: string,
): Promise<Result<string | null, ShopifyAdminError>> =>
  admin
    .graphql(MetaobjectDefinitionQuery, { variables: { type }, schema: MetaobjectDefinition })
    .then(Result.map((data) => data.metaobjectDefinitionByType?.id ?? null));

// the id of the type's definition, created when the store has none
export const ensureMetaobjectDefinition = (
  admin: ShopifyAdmin,
  definition: { readonly type: string } & Record<string, unknown>,
): Promise<Result<string, HelperError>> =>
  metaobjectDefinitionId(admin, definition.type).then(
    Result.andThenAsync(async (id: string | null): Promise<Result<string, HelperError>> =>
      id !== null
        ? Result.ok(id)
        : admin
            .graphql(MetaobjectDefinitionCreateMutation, {
              variables: { definition },
              schema: MetaobjectDefinitionCreate,
            })
            .then(
              Result.andThen((data) =>
                accepted(`metaobjectDefinitionCreate ${definition.type}`, data.metaobjectDefinitionCreate),
              ),
            )
            .then(
              Result.andThen(({ metaobjectDefinition }) =>
                createdId("metaobjectDefinitionCreate")(metaobjectDefinition),
              ),
            ),
    ),
  );

export const deleteMetaobjectDefinition = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetaobjectDefinitionDeleteMutation, { variables: { id: gid }, schema: MetaobjectDefinitionDelete })
    .then(Result.andThen((data) => accepted(`metaobjectDefinitionDelete ${gid}`, data.metaobjectDefinitionDelete)))
    .then(Result.map(() => undefined));

// a definition from shopify's standard list, enabled once per store
export const enableStandardMetaobject = (admin: ShopifyAdmin, type: string): Promise<Result<void, HelperError>> =>
  admin.graphql(MetaobjectDefinitionQuery, { variables: { type }, schema: MetaobjectDefinition }).then(
    Result.andThenAsync(async (data): Promise<Result<void, HelperError>> =>
      data.metaobjectDefinitionByType !== null
        ? Result.ok(undefined)
        : admin
            .graphql(StandardMetaobjectEnableMutation, { variables: { type }, schema: StandardMetaobjectEnable })
            .then(
              Result.andThen((enabled) =>
                accepted(`standardMetaobjectDefinitionEnable ${type}`, enabled.standardMetaobjectDefinitionEnable),
              ),
            )
            .then(Result.map(() => undefined)),
    ),
  );

export const markedMetaobjects = (
  admin: ShopifyAdmin,
  type: string,
): Promise<Result<ReadonlyArray<HandleNode>, ShopifyAdminError>> =>
  allNodes(admin, MetaobjectsQuery, HandleNode, { type }).then(
    Result.map((nodes) => nodes.filter((n) => n.handle.startsWith(HANDLE_PREFIX))),
  );

// creates the entry or brings it back to the planned fields
export const upsertMetaobject = (
  admin: ShopifyAdmin,
  type: string,
  handle: string,
  fields: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): Promise<Result<HandleNode, HelperError>> =>
  admin
    .graphql(MetaobjectUpsertMutation, {
      variables: { handle: { type, handle }, metaobject: { fields } },
      schema: MetaobjectUpsert,
    })
    .then(Result.andThen((data) => accepted(`metaobjectUpsert ${handle}`, data.metaobjectUpsert)))
    .then(Result.andThen(({ metaobject }) => created("metaobjectUpsert")(metaobject)));

export const deleteMetaobject = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MetaobjectDeleteMutation, { variables: { id: gid }, schema: MetaobjectDelete })
    .then(Result.andThen((data) => accepted(`metaobjectDelete ${gid}`, data.metaobjectDelete)))
    .then(Result.map(() => undefined));

const createdId =
  (operation: string) =>
  (node: { readonly id: string } | null): Result<string, StoreRefused> =>
    node === null
      ? Result.err(new StoreRefused({ operation, message: `${operation} returned nothing` }))
      : Result.ok(node.id);

export const markedMarkets = (admin: ShopifyAdmin): Promise<Result<ReadonlyArray<MarketNode>, ShopifyAdminError>> =>
  allNodes(admin, MarketsQuery, MarketNode).then(
    Result.map((markets) => markets.filter((m) => m.handle.startsWith(HANDLE_PREFIX))),
  );

// a publication for a market's catalog, made once; catalogs made before it have none
export const createCatalogPublication = (
  admin: ShopifyAdmin,
  catalogId: string,
): Promise<Result<string, HelperError>> =>
  admin
    .graphql(PublicationCreateMutation, {
      variables: { input: { catalogId, autoPublish: false } },
      schema: PublicationCreate,
    })
    .then(Result.andThen((data) => accepted("publicationCreate", data.publicationCreate)))
    .then(Result.andThen(({ publication }) => createdId("publicationCreate")(publication)));

// the ids of every product published on a publication, read through all of its pages
type PublicationPage = {
  readonly publication: {
    readonly products: {
      readonly nodes: ReadonlyArray<{ readonly id: string }>;
      readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
    };
  } | null;
};

type PublicationProductsPage = NonNullable<PublicationPage["publication"]>["products"];

export const publishedProductIds = async (
  admin: ShopifyAdmin,
  publicationId: string,
): Promise<Result<ReadonlyArray<string>, HelperError>> => {
  const ids: Array<string> = [];
  let after: string | null = null;
  for (;;) {
    const page: Result<PublicationPage, ShopifyAdminError> = await admin.graphql(PublicationProductsQuery, {
      variables: { id: publicationId, after },
      schema: PublicationProducts,
    });
    if (page.isErr()) {
      return page;
    }
    if (page.value.publication === null) {
      return Result.err(new StoreRefused({ operation: "publication", message: `no publication ${publicationId}` }));
    }
    const products: PublicationProductsPage = page.value.publication.products;
    ids.push(...products.nodes.map((node) => node.id));
    if (!products.pageInfo.hasNextPage) {
      return Result.ok(ids);
    }
    after = products.pageInfo.endCursor;
  }
};

export const createMarket = (
  admin: ShopifyAdmin,
  input: Record<string, unknown>,
): Promise<Result<string, HelperError>> =>
  admin
    .graphql(MarketCreateMutation, { variables: { input }, schema: MarketCreate })
    .then(Result.andThen((data) => accepted("marketCreate", data.marketCreate)))
    .then(Result.andThen(({ market }) => createdId("marketCreate")(market)));

export const deleteMarket = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(MarketDeleteMutation, { variables: { id: gid }, schema: MarketDelete })
    .then(Result.andThen((data) => accepted(`marketDelete ${gid}`, data.marketDelete)))
    .then(Result.map(() => undefined));

export const createMarketCatalog = (
  admin: ShopifyAdmin,
  input: Record<string, unknown>,
): Promise<Result<string, HelperError>> =>
  admin
    .graphql(CatalogCreateMutation, { variables: { input }, schema: CatalogCreate })
    .then(Result.andThen((data) => accepted("catalogCreate", data.catalogCreate)))
    .then(Result.andThen(({ catalog }) => createdId("catalogCreate")(catalog)));

export const deleteCatalog = (admin: ShopifyAdmin, gid: string): Promise<Result<void, HelperError>> =>
  admin
    .graphql(CatalogDeleteMutation, { variables: { id: gid }, schema: CatalogDelete })
    .then(Result.andThen((data) => accepted(`catalogDelete ${gid}`, data.catalogDelete)))
    .then(Result.map(() => undefined));

export const createPriceList = (
  admin: ShopifyAdmin,
  input: Record<string, unknown>,
): Promise<Result<string, HelperError>> =>
  admin
    .graphql(PriceListCreateMutation, { variables: { input }, schema: PriceListCreate })
    .then(Result.andThen((data) => accepted("priceListCreate", data.priceListCreate)))
    .then(Result.andThen(({ priceList }) => createdId("priceListCreate")(priceList)));

// sets the price of each variant given, and leaves the others to the market's conversion
export const setFixedPrices = (
  admin: ShopifyAdmin,
  priceListId: string,
  prices: ReadonlyArray<Record<string, unknown>>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(PriceListFixedPricesAddMutation, { variables: { priceListId, prices }, schema: PriceListFixedPricesAdd })
    .then(Result.andThen((data) => accepted("priceListFixedPricesAdd", data.priceListFixedPricesAdd)))
    .then(Result.map(() => undefined));

export interface ShopLanguages {
  readonly locales: ReadonlyArray<{
    readonly locale: string;
    readonly published: boolean;
    readonly presences: ReadonlyArray<string>;
  }>;
  // the presences on the primary domain, where a language gets its /<locale> subfolder
  readonly domainPresences: ReadonlyArray<string>;
}

export const shopLanguages = (admin: ShopifyAdmin): Promise<Result<ShopLanguages, ShopifyAdminError>> =>
  admin.graphql(LocalesQuery, { schema: Locales }).then(
    Result.map((data) => ({
      locales: data.shopLocales.map((l) => ({
        locale: l.locale,
        published: l.published,
        presences: l.marketWebPresences.map((p) => p.id),
      })),
      domainPresences: data.webPresences.nodes.filter((p) => p.subfolderSuffix === null).map((p) => p.id),
    })),
  );

export const enableLanguage = (
  admin: ShopifyAdmin,
  locale: string,
  marketWebPresenceIds: ReadonlyArray<string>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(ShopLocaleEnableMutation, { variables: { locale, marketWebPresenceIds }, schema: ShopLocaleEnable })
    .then(Result.andThen((data) => accepted(`shopLocaleEnable ${locale}`, data.shopLocaleEnable)))
    .then(Result.map(() => undefined));

export const publishLanguage = (
  admin: ShopifyAdmin,
  locale: string,
  marketWebPresenceIds: ReadonlyArray<string>,
): Promise<Result<void, HelperError>> =>
  admin
    .graphql(ShopLocaleUpdateMutation, {
      variables: { locale, shopLocale: { published: true, marketWebPresenceIds } },
      schema: ShopLocaleUpdate,
    })
    .then(Result.andThen((data) => accepted(`shopLocaleUpdate ${locale}`, data.shopLocaleUpdate)))
    .then(Result.map(() => undefined));

export interface ProductOption {
  readonly id: string;
  readonly name: string;
  readonly values: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export const productOptions = (
  admin: ShopifyAdmin,
  gid: string,
): Promise<Result<ReadonlyArray<ProductOption>, HelperError>> =>
  admin
    .graphql(ProductOptionsQuery, { variables: { id: gid }, schema: ProductOptions })
    .then(
      Result.andThen(({ product }) =>
        product === null
          ? Result.err(new StoreRefused({ operation: "product", message: `${gid} does not exist` }))
          : Result.ok(product.options.map((o) => ({ id: o.id, name: o.name, values: o.optionValues }))),
      ),
    );

// registers each resource's name in one locale. the digest names the text the translation was made from
export const translateNames = async (
  admin: ShopifyAdmin,
  locale: string,
  names: ReadonlyArray<{ readonly resourceId: string; readonly value: string }>,
): Promise<Result<void, HelperError>> => {
  const content = await admin.graphql(TranslatableContentQuery, {
    variables: { ids: names.map((n) => n.resourceId) },
    schema: TranslatableContent,
  });
  if (content.isErr()) {
    return content;
  }
  for (const { resourceId, value } of names) {
    const digest = content.value.translatableResourcesByIds.nodes
      .find((n) => n.resourceId === resourceId)
      ?.translatableContent.find((c) => c.key === "name")?.digest;
    if (digest === undefined || digest === null) {
      return Result.err(
        new StoreRefused({
          operation: "translatableResourcesByIds",
          message: `${resourceId} has no name to translate`,
        }),
      );
    }
    const registered = await admin
      .graphql(TranslationsRegisterMutation, {
        variables: { resourceId, translations: [{ locale, key: "name", value, translatableContentDigest: digest }] },
        schema: TranslationsRegister,
      })
      .then(Result.andThen((data) => accepted(`translationsRegister ${resourceId}`, data.translationsRegister)));
    if (registered.isErr()) {
      return registered;
    }
  }
  return Result.ok(undefined);
};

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
