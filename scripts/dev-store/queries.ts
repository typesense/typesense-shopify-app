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
