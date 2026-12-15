import { z } from "zod";
import { UserErrors } from "./helper";

// connections are aliased `page` for allNodes

export const CountsQuery = `#graphql
  query devStoreCounts($productQuery: String!) {
    productVariantsCount(limit: null) { count precision }
    productsCount(query: $productQuery, limit: null) { count }
  }`;

export const Counts = z.object({
  productVariantsCount: z.object({ count: z.number(), precision: z.string() }).nullable(),
  productsCount: z.object({ count: z.number() }).nullable(),
});

export const MarkedProductsQuery = `#graphql
  query devStoreMarkedProducts($query: String!, $after: String) {
    page: products(first: 250, after: $after, query: $query) {
      nodes { id handle tags }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const MarkedProduct = z.object({ id: z.string(), handle: z.string(), tags: z.array(z.string()) });
export type MarkedProduct = z.infer<typeof MarkedProduct>;

export const CollectionsQuery = `#graphql
  query devStoreCollections($after: String) {
    page: collections(first: 250, after: $after) {
      nodes { id handle }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const CollectionNode = z.object({ id: z.string(), handle: z.string() });
export type CollectionNode = z.infer<typeof CollectionNode>;

export const ProductSetMutation = `#graphql
  mutation devStoreProductSet($input: ProductSetInput!) {
    productSet(input: $input, synchronous: true) {
      product { id variants(first: 250) { nodes { id } } }
      userErrors { field message }
    }
  }`;

export const ProductSet = z.object({
  productSet: z.object({
    product: z
      .object({ id: z.string(), variants: z.object({ nodes: z.array(z.object({ id: z.string() })) }) })
      .nullable(),
    userErrors: UserErrors,
  }),
});

export const ProductUpdateMutation = `#graphql
  mutation devStoreProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id }
      userErrors { field message }
    }
  }`;

export const ProductUpdate = z.object({ productUpdate: z.object({ userErrors: UserErrors }) });

export const VariantInventoryQuery = `#graphql
  query devStoreVariantInventory($id: ID!) {
    productVariant(id: $id) { inventoryItem { id inventoryLevels(first: 1) { nodes { location { id } } } } }
  }`;

export const VariantInventory = z.object({
  productVariant: z
    .object({
      inventoryItem: z.object({
        id: z.string(),
        inventoryLevels: z.object({ nodes: z.array(z.object({ location: z.object({ id: z.string() }) })) }),
      }),
    })
    .nullable(),
});

export const InventorySetMutation = `#graphql
  mutation devStoreInventorySet($input: InventorySetQuantitiesInput!, $key: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      userErrors { field message }
    }
  }`;

export const InventorySet = z.object({ inventorySetQuantities: z.object({ userErrors: UserErrors }) });

export const PublishMutation = `#graphql
  mutation devStorePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

export const Publish = z.object({ publishablePublish: z.object({ userErrors: UserErrors }) });

export const CollectionCreateMutation = `#graphql
  mutation devStoreCollectionCreate($input: CollectionInput!) {
    collectionCreate(input: $input) {
      collection { id handle }
      userErrors { field message }
    }
  }`;

export const CollectionCreate = z.object({
  collectionCreate: z.object({ collection: CollectionNode.nullable(), userErrors: UserErrors }),
});

export const ProductDeleteMutation = `#graphql
  mutation devStoreProductDelete($input: ProductDeleteInput!) {
    productDelete(input: $input) {
      deletedProductId
      userErrors { field message }
    }
  }`;

export const ProductDelete = z.object({ productDelete: z.object({ userErrors: UserErrors }) });

export const CollectionDeleteMutation = `#graphql
  mutation devStoreCollectionDelete($input: CollectionDeleteInput!) {
    collectionDelete(input: $input) {
      deletedCollectionId
      userErrors { field message }
    }
  }`;

export const CollectionDelete = z.object({ collectionDelete: z.object({ userErrors: UserErrors }) });

export const CollectionMembersQuery = `#graphql
  query devStoreCollectionMembers($id: ID!) {
    collection(id: $id) { products(first: 250, sortKey: MANUAL) { nodes { handle } } }
  }`;

export const CollectionMembers = z.object({
  collection: z.object({ products: z.object({ nodes: z.array(z.object({ handle: z.string() })) }) }).nullable(),
});

export const CollectionAddProductsMutation = `#graphql
  mutation devStoreCollectionAddProducts($id: ID!, $productIds: [ID!]!) {
    collectionAddProducts(id: $id, productIds: $productIds) {
      userErrors { field message }
    }
  }`;

export const CollectionAddProducts = z.object({ collectionAddProducts: z.object({ userErrors: UserErrors }) });

export const VariantsBulkCreateMutation = `#graphql
  mutation devStoreVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      userErrors { field message }
    }
  }`;

export const VariantsBulkCreate = z.object({ productVariantsBulkCreate: z.object({ userErrors: UserErrors }) });

export const BlogsQuery = `#graphql
  query devStoreBlogs($after: String) {
    page: blogs(first: 250, after: $after) {
      nodes { id handle }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const ArticlesQuery = `#graphql
  query devStoreArticles($after: String) {
    page: articles(first: 250, after: $after) {
      nodes { id handle }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const PagesQuery = `#graphql
  query devStorePages($after: String) {
    page: pages(first: 250, after: $after) {
      nodes { id handle }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const HandleNode = z.object({ id: z.string(), handle: z.string() });
export type HandleNode = z.infer<typeof HandleNode>;

export const BlogCreateMutation = `#graphql
  mutation devStoreBlogCreate($blog: BlogCreateInput!) {
    blogCreate(blog: $blog) {
      blog { id handle }
      userErrors { field message }
    }
  }`;

export const BlogCreate = z.object({ blogCreate: z.object({ blog: HandleNode.nullable(), userErrors: UserErrors }) });

export const ArticleCreateMutation = `#graphql
  mutation devStoreArticleCreate($article: ArticleCreateInput!) {
    articleCreate(article: $article) {
      article { id handle }
      userErrors { field message }
    }
  }`;

export const ArticleCreate = z.object({
  articleCreate: z.object({ article: HandleNode.nullable(), userErrors: UserErrors }),
});

export const PageCreateMutation = `#graphql
  mutation devStorePageCreate($page: PageCreateInput!) {
    pageCreate(page: $page) {
      page { id handle }
      userErrors { field message }
    }
  }`;

export const PageCreate = z.object({ pageCreate: z.object({ page: HandleNode.nullable(), userErrors: UserErrors }) });

export const PageUpdateMutation = `#graphql
  mutation devStorePageUpdate($id: ID!, $page: PageUpdateInput!) {
    pageUpdate(id: $id, page: $page) {
      page { id }
      userErrors { field message }
    }
  }`;

export const PageUpdate = z.object({ pageUpdate: z.object({ userErrors: UserErrors }) });

export const BlogDeleteMutation = `#graphql
  mutation devStoreBlogDelete($id: ID!) {
    blogDelete(id: $id) {
      deletedBlogId
      userErrors { field message }
    }
  }`;

export const BlogDelete = z.object({ blogDelete: z.object({ userErrors: UserErrors }) });

export const ArticleDeleteMutation = `#graphql
  mutation devStoreArticleDelete($id: ID!) {
    articleDelete(id: $id) {
      deletedArticleId
      userErrors { field message }
    }
  }`;

export const ArticleDelete = z.object({ articleDelete: z.object({ userErrors: UserErrors }) });

export const PageDeleteMutation = `#graphql
  mutation devStorePageDelete($id: ID!) {
    pageDelete(id: $id) {
      deletedPageId
      userErrors { field message }
    }
  }`;

export const PageDelete = z.object({ pageDelete: z.object({ userErrors: UserErrors }) });

export const ProductsByQuery = `#graphql
  query devStoreProductsByQuery($query: String!, $after: String) {
    page: products(first: 250, after: $after, query: $query) {
      nodes { id handle variants(first: 1) { nodes { id } } }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const ProductWithVariant = z.object({
  id: z.string(),
  handle: z.string(),
  variants: z.object({ nodes: z.array(z.object({ id: z.string() })) }),
});
export type ProductWithVariant = z.infer<typeof ProductWithVariant>;

export const OrdersQuery = `#graphql
  query devStoreOrders($query: String!, $after: String) {
    page: orders(first: 250, after: $after, query: $query) {
      nodes { id tags closed }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const OrderNode = z.object({ id: z.string(), tags: z.array(z.string()), closed: z.boolean() });
export type OrderNode = z.infer<typeof OrderNode>;

export const OrderCreateMutation = `#graphql
  mutation devStoreOrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order { id }
      userErrors { field message }
    }
  }`;

export const OrderCreate = z.object({
  orderCreate: z.object({ order: z.object({ id: z.string() }).nullable(), userErrors: UserErrors }),
});

// shopify deletes only an archived or canceled order
export const OrderCloseMutation = `#graphql
  mutation devStoreOrderClose($input: OrderCloseInput!) {
    orderClose(input: $input) {
      order { id }
      userErrors { field message }
    }
  }`;

export const OrderClose = z.object({ orderClose: z.object({ userErrors: UserErrors }) });

export const OrderDeleteMutation = `#graphql
  mutation devStoreOrderDelete($orderId: ID!) {
    orderDelete(orderId: $orderId) {
      deletedId
      userErrors { field message }
    }
  }`;

export const OrderDelete = z.object({ orderDelete: z.object({ userErrors: UserErrors }) });

export const MetafieldDefinitionsQuery = `#graphql
  query devStoreMetafieldDefinitions($ownerType: MetafieldOwnerType!, $namespace: String!, $after: String) {
    page: metafieldDefinitions(ownerType: $ownerType, namespace: $namespace, first: 50, after: $after) {
      nodes { id namespace key }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const MetafieldDefinitionNode = z.object({ id: z.string(), namespace: z.string(), key: z.string() });
export type MetafieldDefinitionNode = z.infer<typeof MetafieldDefinitionNode>;

export const MetafieldDefinitionCreateMutation = `#graphql
  mutation devStoreMetafieldDefinitionCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { field message }
    }
  }`;

export const MetafieldDefinitionCreate = z.object({
  metafieldDefinitionCreate: z.object({ userErrors: UserErrors }),
});

// the values stay on the products, which clean deletes anyway
export const MetafieldDefinitionDeleteMutation = `#graphql
  mutation devStoreMetafieldDefinitionDelete($id: ID!) {
    metafieldDefinitionDelete(id: $id, deleteAllAssociatedMetafields: false) {
      deletedDefinitionId
      userErrors { field message }
    }
  }`;

export const MetafieldDefinitionDelete = z.object({
  metafieldDefinitionDelete: z.object({ userErrors: UserErrors }),
});

export const ContentPublishedQuery = `#graphql
  query devStoreContentPublished($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Page { id isPublished }
      ... on Article { id isPublished }
    }
  }`;

// a deleted page or post comes back as null
export const ContentPublished = z.object({
  nodes: z.array(z.object({ id: z.string(), isPublished: z.boolean() }).nullable()),
});

export const MetafieldsSetMutation = `#graphql
  mutation devStoreMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id }
      userErrors { field message }
    }
  }`;

export const MetafieldsSet = z.object({ metafieldsSet: z.object({ userErrors: UserErrors }) });

export const MetafieldsDeleteMutation = `#graphql
  mutation devStoreMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields { ownerId }
      userErrors { field message }
    }
  }`;

export const MetafieldsDelete = z.object({ metafieldsDelete: z.object({ userErrors: UserErrors }) });

export const MetaobjectDefinitionQuery = `#graphql
  query devStoreMetaobjectDefinition($type: String!) {
    metaobjectDefinitionByType(type: $type) { id }
  }`;

export const MetaobjectDefinition = z.object({
  metaobjectDefinitionByType: z.object({ id: z.string() }).nullable(),
});

export const MetaobjectDefinitionCreateMutation = `#graphql
  mutation devStoreMetaobjectDefinitionCreate($definition: MetaobjectDefinitionCreateInput!) {
    metaobjectDefinitionCreate(definition: $definition) {
      metaobjectDefinition { id }
      userErrors { field message }
    }
  }`;

export const MetaobjectDefinitionCreate = z.object({
  metaobjectDefinitionCreate: z.object({
    metaobjectDefinition: z.object({ id: z.string() }).nullable(),
    userErrors: UserErrors,
  }),
});

export const MetaobjectDefinitionDeleteMutation = `#graphql
  mutation devStoreMetaobjectDefinitionDelete($id: ID!) {
    metaobjectDefinitionDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

export const MetaobjectDefinitionDelete = z.object({
  metaobjectDefinitionDelete: z.object({ userErrors: UserErrors }),
});

export const StandardMetaobjectEnableMutation = `#graphql
  mutation devStoreStandardMetaobjectEnable($type: String!) {
    standardMetaobjectDefinitionEnable(type: $type) {
      metaobjectDefinition { id }
      userErrors { field message }
    }
  }`;

export const StandardMetaobjectEnable = z.object({
  standardMetaobjectDefinitionEnable: z.object({ userErrors: UserErrors }),
});

export const MetaobjectsQuery = `#graphql
  query devStoreMetaobjects($type: String!, $after: String) {
    page: metaobjects(type: $type, first: 250, after: $after) {
      nodes { id handle }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const MetaobjectUpsertMutation = `#graphql
  mutation devStoreMetaobjectUpsert($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
    metaobjectUpsert(handle: $handle, metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

export const MetaobjectUpsert = z.object({
  metaobjectUpsert: z.object({ metaobject: HandleNode.nullable(), userErrors: UserErrors }),
});

export const MetaobjectDeleteMutation = `#graphql
  mutation devStoreMetaobjectDelete($id: ID!) {
    metaobjectDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

export const MetaobjectDelete = z.object({ metaobjectDelete: z.object({ userErrors: UserErrors }) });

export const MarketsQuery = `#graphql
  query devStoreMarkets($after: String) {
    page: markets(first: 50, after: $after) {
      nodes { id handle catalogs(first: 5) { nodes { id priceList { id } publication { id } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`;

export const MarketNode = z.object({
  id: z.string(),
  handle: z.string(),
  catalogs: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        priceList: z.object({ id: z.string() }).nullable(),
        publication: z.object({ id: z.string() }).nullable(),
      }),
    ),
  }),
});
export type MarketNode = z.infer<typeof MarketNode>;

const Created = z.object({ id: z.string() }).nullable();

export const MarketCreateMutation = `#graphql
  mutation devStoreMarketCreate($input: MarketCreateInput!) {
    marketCreate(input: $input) {
      market { id }
      userErrors { field message }
    }
  }`;

export const MarketCreate = z.object({ marketCreate: z.object({ market: Created, userErrors: UserErrors }) });

export const MarketDeleteMutation = `#graphql
  mutation devStoreMarketDelete($id: ID!) {
    marketDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

export const MarketDelete = z.object({ marketDelete: z.object({ userErrors: UserErrors }) });

export const CatalogCreateMutation = `#graphql
  mutation devStoreCatalogCreate($input: CatalogCreateInput!) {
    catalogCreate(input: $input) {
      catalog { id }
      userErrors { field message }
    }
  }`;

export const CatalogCreate = z.object({ catalogCreate: z.object({ catalog: Created, userErrors: UserErrors }) });

// a publication for a market's catalog, so the catalog can carry products
export const PublicationCreateMutation = `#graphql
  mutation devStorePublicationCreate($input: PublicationCreateInput!) {
    publicationCreate(input: $input) {
      publication { id }
      userErrors { field message }
    }
  }`;

export const PublicationCreate = z.object({
  publicationCreate: z.object({ publication: Created, userErrors: UserErrors }),
});

// every product published on a publication, one page at a time
export const PublicationProductsQuery = `#graphql
  query devStorePublicationProducts($id: ID!, $after: String) {
    publication(id: $id) {
      products(first: 250, after: $after) {
        nodes { id }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;

export const PublicationProducts = z.object({
  publication: z
    .object({
      products: z.object({
        nodes: z.array(z.object({ id: z.string() })),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      }),
    })
    .nullable(),
});

// with its price list
export const CatalogDeleteMutation = `#graphql
  mutation devStoreCatalogDelete($id: ID!) {
    catalogDelete(id: $id, deleteDependentResources: true) {
      deletedId
      userErrors { field message }
    }
  }`;

export const CatalogDelete = z.object({ catalogDelete: z.object({ userErrors: UserErrors }) });

export const PriceListCreateMutation = `#graphql
  mutation devStorePriceListCreate($input: PriceListCreateInput!) {
    priceListCreate(input: $input) {
      priceList { id }
      userErrors { field message }
    }
  }`;

export const PriceListCreate = z.object({ priceListCreate: z.object({ priceList: Created, userErrors: UserErrors }) });

export const PriceListFixedPricesAddMutation = `#graphql
  mutation devStorePriceListFixedPricesAdd($priceListId: ID!, $prices: [PriceListPriceInput!]!) {
    priceListFixedPricesAdd(priceListId: $priceListId, prices: $prices) {
      prices { variant { id } }
      userErrors { field message }
    }
  }`;

export const PriceListFixedPricesAdd = z.object({ priceListFixedPricesAdd: z.object({ userErrors: UserErrors }) });

export const LocalesQuery = `#graphql
  query devStoreLocales {
    shopLocales { locale published marketWebPresences { id } }
    webPresences(first: 10) { nodes { id subfolderSuffix } }
  }`;

export const Locales = z.object({
  shopLocales: z.array(
    z.object({
      locale: z.string(),
      published: z.boolean(),
      marketWebPresences: z.array(z.object({ id: z.string() })),
    }),
  ),
  webPresences: z.object({ nodes: z.array(z.object({ id: z.string(), subfolderSuffix: z.string().nullable() })) }),
});

export const ShopLocaleEnableMutation = `#graphql
  mutation devStoreShopLocaleEnable($locale: String!, $marketWebPresenceIds: [ID!]) {
    shopLocaleEnable(locale: $locale, marketWebPresenceIds: $marketWebPresenceIds) {
      shopLocale { locale }
      userErrors { field message }
    }
  }`;

export const ShopLocaleEnable = z.object({ shopLocaleEnable: z.object({ userErrors: UserErrors }) });

export const ShopLocaleUpdateMutation = `#graphql
  mutation devStoreShopLocaleUpdate($locale: String!, $shopLocale: ShopLocaleInput!) {
    shopLocaleUpdate(locale: $locale, shopLocale: $shopLocale) {
      shopLocale { locale published }
      userErrors { field message }
    }
  }`;

export const ShopLocaleUpdate = z.object({ shopLocaleUpdate: z.object({ userErrors: UserErrors }) });

export const ProductOptionsQuery = `#graphql
  query devStoreProductOptions($id: ID!) {
    product(id: $id) { options { id name optionValues { id name } } }
  }`;

export const ProductOptions = z.object({
  product: z
    .object({
      options: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          optionValues: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
      ),
    })
    .nullable(),
});

export const TranslatableContentQuery = `#graphql
  query devStoreTranslatableContent($ids: [ID!]!) {
    translatableResourcesByIds(resourceIds: $ids, first: 50) {
      nodes { resourceId translatableContent { key digest } }
    }
  }`;

export const TranslatableContent = z.object({
  translatableResourcesByIds: z.object({
    nodes: z.array(
      z.object({
        resourceId: z.string(),
        translatableContent: z.array(z.object({ key: z.string(), digest: z.string().nullable() })),
      }),
    ),
  }),
});

export const TranslationsRegisterMutation = `#graphql
  mutation devStoreTranslationsRegister($resourceId: ID!, $translations: [TranslationInput!]!) {
    translationsRegister(resourceId: $resourceId, translations: $translations) {
      userErrors { field message }
    }
  }`;

export const TranslationsRegister = z.object({ translationsRegister: z.object({ userErrors: UserErrors }) });
