import { Result } from "better-result";
import { z } from "zod";
import { Gid, gidToId, idToGid } from "../domain/ids";
import { batches } from "../lib/batches";
import { DecodeFailed } from "../lib/errors";
import { aborted, type ShopifyAdmin, type ShopifyAdminError } from "./admin";
import { OnlineStoreNotFound } from "./errors";
import {
  type ArticleInput,
  ArticlesRefetchQuery,
  type CollectionInput,
  type CollectionRef,
  CollectionsRefetchQuery,
  CollectionsRefetchResult,
  ContentRefetchResult,
  normalizeArticle,
  normalizeCollection,
  normalizePage,
  normalizeProduct,
  PageInfo,
  ProductCollectionsPageQuery,
  ProductCollectionsPageResult,
  type PageInput,
  PagesRefetchQuery,
  type ShopifyProductInput,
  ProductsRefetchQuery,
  ProductsRefetchResult,
  ProductVariantsPageQuery,
  ProductVariantsPageResult,
  rawFromRefetch,
  type RefetchProduct,
  type RefetchVariant,
  refetchedArticle,
  refetchedCollection,
  refetchedPage,
  refetchedProduct,
} from "./normalize";

// 250 is the largest page shopify returns
const PublicationsQuery = `#graphql
  query typesensePublications($after: String) {
    publications(first: 250, after: $after, catalogType: APP) {
      pageInfo { hasNextPage endCursor }
      nodes { id catalog { ... on AppCatalog { apps(first: 5) { nodes { handle } } } } }
    }
  }`;

const ProductIdsQuery = `#graphql
  query typesenseProductIds($query: String, $after: String) {
    products(first: 250, query: $query, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
  }`;

// shopify answers an error for a page past this item of a storefront api connection
// https://shopify.dev/changelog/posts/new-pagination-limits-for-liquid-storefront-graphql-api
const STOREFRONT_PAGINATION_LIMIT = 25_000;

const BEST_SELLING_PAGE = 250;

// the storefront api's order, which the admin api has no sort key for. it lists what the online store sells
const BestSellingQuery = `#graphql
  query typesenseBestSelling($after: String) {
    products(first: ${BEST_SELLING_PAGE}, after: $after, sortKey: BEST_SELLING) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }`;

const CollectionIdsQuery = `#graphql
  query typesenseCollectionIds($query: String, $after: String) {
    collections(first: 250, query: $query, after: $after) { pageInfo { hasNextPage endCursor } nodes { id sortOrder } }
  }`;

const ArticleIdsQuery = `#graphql
  query typesenseArticleIds($query: String, $after: String) {
    articles(first: 250, query: $query, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
  }`;

const BlogIdsQuery = `#graphql
  query typesenseBlogIds($query: String, $after: String) {
    blogs(first: 250, query: $query, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
  }`;

const PageIdsQuery = `#graphql
  query typesensePageIds($query: String, $after: String) {
    pages(first: 250, query: $query, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } }
  }`;

const CollectionProductsQuery = `#graphql
  query typesenseCollectionProducts($id: ID!, $after: String) {
    collection(id: $id) {
      sortOrder
      products(first: 250, after: $after, sortKey: COLLECTION_DEFAULT) {
        pageInfo { hasNextPage endCursor }
        nodes { id }
      }
    }
  }`;

const ProductByHandleQuery = `#graphql
  query typesenseProductByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) { id }
  }`;

// 25 requested points for 1 to 250 ids, measured on 2026-07
const InventoryItemProductsQuery = `#graphql
  query typesenseInventoryItemProducts($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on InventoryItem { variants(first: 250) { pageInfo { hasNextPage endCursor } nodes { product { id } } } }
    }
  }`;

const InventoryItemVariantsQuery = `#graphql
  query typesenseInventoryItemVariants($id: ID!, $after: String) {
    inventoryItem(id: $id) {
      variants(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { product { id } } }
    }
  }`;

const connection = <S extends z.ZodType>(node: S) => z.object({ pageInfo: PageInfo, nodes: z.array(node) });

const IdNode = z.object({ id: Gid });

const ItemVariants = connection(z.object({ product: IdNode }));

const InventoryItemProductsResult = z.object({ nodes: z.array(z.object({ variants: ItemVariants }).nullable()) });

const InventoryItemVariantsResult = z.object({ inventoryItem: z.object({ variants: ItemVariants }).nullable() });

const SortOrderNode = z.object({ id: Gid, sortOrder: z.string() });

const PublicationsResult = z.object({
  publications: connection(
    z.object({
      id: Gid,
      catalog: z.object({ apps: z.object({ nodes: z.array(z.object({ handle: z.string() })) }).optional() }).nullable(),
    }),
  ),
});

const ProductIdsResult = z.object({ products: connection(IdNode) });

const CollectionIdsResult = z.object({ collections: connection(SortOrderNode) });

const ArticleIdsResult = z.object({ articles: connection(IdNode) });

const PageIdsResult = z.object({ pages: connection(IdNode) });

const BlogIdsResult = z.object({ blogs: connection(IdNode) });

const CollectionProductsResult = z.object({
  collection: z.object({ sortOrder: z.string(), products: connection(IdNode) }).nullable(),
});

const ProductByHandleResult = z.object({ productByIdentifier: IdNode.nullable() });

const ONLINE_STORE_APP = "online_store";

export interface Refetched<A> {
  readonly id: string;
  // null when the id is deleted
  readonly input: A | null;
}

export interface CollectionMembers {
  readonly sortOrder: string;
  // in the collection's own order
  readonly productIds: ReadonlyArray<string>;
}

export interface CollectionSortOrder {
  readonly id: string;
  readonly sortOrder: string;
}

export interface CatalogSettings {
  readonly idsPerRequest: number;
}

export interface CatalogDeps {
  readonly admin: ShopifyAdmin;
  readonly settings: CatalogSettings;
}

type Visit<A> = (item: A) => void | Promise<void>;

export interface Catalog {
  readonly idsPerRequest: number;
  onlineStorePublicationId(): Promise<Result<string, ShopifyAdminError | OnlineStoreNotFound>>;
  refetchProducts(
    publicationId: string,
    ids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<Refetched<ShopifyProductInput>>, ShopifyAdminError>>;
  refetchCollections(
    publicationId: string,
    ids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<Refetched<CollectionInput>>, ShopifyAdminError>>;
  refetchArticles(
    ids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<Refetched<ArticleInput>>, ShopifyAdminError>>;
  refetchPages(
    ids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<Refetched<PageInput>>, ShopifyAdminError>>;
  // null when the collection is deleted
  collectionMembers(
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<Result<CollectionMembers | null, ShopifyAdminError>>;
  collectionSortOrders(
    visit: Visit<CollectionSortOrder>,
    signal?: AbortSignal,
  ): Promise<Result<number, ShopifyAdminError>>;
  // the products the online store sells, best selling first, up to the storefront api's pagination limit
  bestSellingProductIds(visit: Visit<string>, signal?: AbortSignal): Promise<Result<number, ShopifyAdminError>>;
  // query is shopify search syntax, null for every product
  productIds(
    query: string | null,
    visit: Visit<string>,
    signal?: AbortSignal,
  ): Promise<Result<number, ShopifyAdminError>>;
  collectionIds(
    query: string | null,
    visit: Visit<string>,
    signal?: AbortSignal,
  ): Promise<Result<number, ShopifyAdminError>>;
  articleIds(
    query: string | null,
    visit: Visit<string>,
    signal?: AbortSignal,
  ): Promise<Result<number, ShopifyAdminError>>;
  pageIds(query: string | null, visit: Visit<string>, signal?: AbortSignal): Promise<Result<number, ShopifyAdminError>>;
  blogIds(query: string | null, visit: Visit<string>, signal?: AbortSignal): Promise<Result<number, ShopifyAdminError>>;
  // the products of every variant that references one of the items. a deleted item has none
  inventoryItemProducts(
    inventoryItemIds: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<string>, ShopifyAdminError>>;
  // null when no product has the handle
  productIdByHandle(handle: string): Promise<Result<string | null, ShopifyAdminError>>;
}

// shopify search syntax. the timestamp is quoted, otherwise its colons would read as operators
export const updatedSince = (iso: string): string => `updated_at:>='${iso}'`;

// what the online store shows now. a scheduled article or page joins on its date, which also moves its updatedAt
export const PUBLISHED = "published_status:published";

export const inBlog = (blogId: string): string => `blog_id:${blogId}`;

interface Page<A> {
  readonly pageInfo: PageInfo;
  readonly nodes: ReadonlyArray<A>;
}

const FIRST_PAGE: PageInfo = { hasNextPage: true, endCursor: null };

// follows the cursor from `from` until the last page, or until visit returns true.
// ok(false) when a page comes back null because its parent is gone
const follow = async <A>(
  next: (after: string | null) => Promise<Result<Page<A> | null, ShopifyAdminError>>,
  visit: (nodes: ReadonlyArray<A>) => boolean | void | Promise<boolean | void>,
  signal: AbortSignal | undefined,
  from: PageInfo = FIRST_PAGE,
): Promise<Result<boolean, ShopifyAdminError>> => {
  let { hasNextPage: more, endCursor: after } = from;
  while (more) {
    const page = await next(after);
    if (page.isErr()) {
      return page;
    }
    if (page.value === null) {
      return Result.ok(false);
    }
    const done = await visit(page.value.nodes);
    // a walk cut short must not look complete
    if (signal?.aborted === true) {
      return aborted();
    }
    if (done === true) {
      return Result.ok(true);
    }
    ({ hasNextPage: more, endCursor: after } = page.value.pageInfo);
    // a last page may come without a cursor
    more = more && after !== null;
  }
  return Result.ok(true);
};

const naming = (kind: string, id: string) => (error: DecodeFailed) =>
  new DecodeFailed({ source: error.source, issues: error.issues, message: `${kind} ${id}: ${error.message}` });

// visits each node of a top level connection, returns how many there were
const each = async <A, B>(
  next: (after: string | null) => Promise<Result<Page<A>, ShopifyAdminError>>,
  item: (node: A) => B,
  visit: Visit<B>,
  signal: AbortSignal | undefined,
): Promise<Result<number, ShopifyAdminError>> => {
  let count = 0;
  const paged = await follow(
    next,
    async (nodes) => {
      for (const node of nodes) {
        if (signal?.aborted === true) {
          return true;
        }
        await visit(item(node));
        count += 1;
      }
      return false;
    },
    signal,
  );
  return paged.map(() => count);
};

export const createCatalog = ({ admin, settings }: CatalogDeps): Catalog => {
  const onlineStorePublicationId: Catalog["onlineStorePublicationId"] = async () => {
    let found: string | null = null;
    const listed = await follow(
      (after) =>
        admin
          .graphql(PublicationsQuery, { variables: { after }, schema: PublicationsResult })
          .then(Result.map((data) => data.publications)),
      (nodes) => {
        found =
          nodes.find((p) => p.catalog?.apps?.nodes.some((a) => a.handle === ONLINE_STORE_APP) === true)?.id ?? null;
        return found !== null;
      },
      undefined,
    );
    return listed.andThen(() =>
      found === null
        ? Result.err(new OnlineStoreNotFound({ message: "no publication belongs to the online store channel" }))
        : Result.ok(found),
    );
  };

  // the refetch query holds the first page of variants and collections, the rest is paged per product
  const variantPages = async (product: RefetchProduct, signal: AbortSignal | undefined) => {
    const variants: Array<RefetchVariant> = [];
    const paged = await follow(
      (after) =>
        admin
          .graphql(ProductVariantsPageQuery, {
            variables: { id: product.id, after },
            schema: ProductVariantsPageResult,
            signal,
          })
          .then(Result.map((data) => data.product?.variants ?? null)),
      (nodes) => {
        variants.push(...nodes);
      },
      signal,
      product.variants.pageInfo,
    );
    return paged.map((complete) => (complete ? variants : null));
  };

  const collectionPages = async (product: RefetchProduct, signal: AbortSignal | undefined) => {
    const collections: Array<CollectionRef> = [];
    const paged = await follow(
      (after) =>
        admin
          .graphql(ProductCollectionsPageQuery, {
            variables: { id: product.id, after },
            schema: ProductCollectionsPageResult,
            signal,
          })
          .then(Result.map((data) => data.product?.collections ?? null)),
      (nodes) => {
        collections.push(...nodes);
      },
      signal,
      product.collections.pageInfo,
    );
    return paged.map((complete) => (complete ? collections : null));
  };

  // null when the product was deleted while its pages were read
  const completeProduct = (
    product: RefetchProduct,
    signal: AbortSignal | undefined,
  ): Promise<Result<ShopifyProductInput | null, ShopifyAdminError>> =>
    variantPages(product, signal).then(
      Result.andThenAsync(async (variants: ReadonlyArray<RefetchVariant> | null) =>
        variants === null
          ? Result.ok(null)
          : collectionPages(product, signal).then(
              Result.map((collections: ReadonlyArray<CollectionRef> | null) =>
                collections === null ? null : normalizeProduct(rawFromRefetch(product, { variants, collections })),
              ),
            ),
      ),
    );

  const refetchProducts: Catalog["refetchProducts"] = async (publicationId, ids, signal) => {
    const out: Array<Refetched<ShopifyProductInput>> = [];
    for (const batch of batches(ids, settings.idsPerRequest)) {
      const result = await admin.graphql(ProductsRefetchQuery, {
        variables: { ids: batch.map((id) => idToGid("Product", id)), publicationId },
        schema: ProductsRefetchResult,
        signal,
      });
      if (result.isErr()) {
        return result;
      }
      // nodes answers in the order of the ids, with null for a deleted one
      for (const [i, id] of batch.entries()) {
        const product = refetchedProduct(result.value.nodes[i]).mapError(naming("product", id));
        if (product.isErr()) {
          return product;
        }
        if (product.value === null) {
          out.push({ id, input: null });
          continue;
        }
        const input = await completeProduct(product.value, signal);
        if (input.isErr()) {
          return input;
        }
        out.push({ id, input: input.value });
      }
    }
    return Result.ok(out);
  };

  const refetchCollections: Catalog["refetchCollections"] = async (publicationId, ids, signal) => {
    const out: Array<Refetched<CollectionInput>> = [];
    for (const batch of batches(ids, settings.idsPerRequest)) {
      const result = await admin.graphql(CollectionsRefetchQuery, {
        variables: { ids: batch.map((id) => idToGid("Collection", id)), publicationId },
        schema: CollectionsRefetchResult,
        signal,
      });
      if (result.isErr()) {
        return result;
      }
      for (const [i, id] of batch.entries()) {
        const collection = refetchedCollection(result.value.nodes[i]).mapError(naming("collection", id));
        if (collection.isErr()) {
          return collection;
        }
        out.push({ id, input: collection.value === null ? null : normalizeCollection(collection.value) });
      }
    }
    return Result.ok(out);
  };

  // articles and pages need no publication, isPublished is the online store's flag
  const refetchContent = async <N, A>(
    kind: "Article" | "Page",
    query: string,
    refetched: (node: unknown) => Result<N | null, DecodeFailed>,
    normalize: (node: N) => A,
    ids: ReadonlyArray<string>,
    signal: AbortSignal | undefined,
  ): Promise<Result<ReadonlyArray<Refetched<A>>, ShopifyAdminError>> => {
    const out: Array<Refetched<A>> = [];
    for (const batch of batches(ids, settings.idsPerRequest)) {
      const result = await admin.graphql(query, {
        variables: { ids: batch.map((id) => idToGid(kind, id)) },
        schema: ContentRefetchResult,
        signal,
      });
      if (result.isErr()) {
        return result;
      }
      for (const [i, id] of batch.entries()) {
        const node = refetched(result.value.nodes[i]).mapError(naming(kind.toLowerCase(), id));
        if (node.isErr()) {
          return node;
        }
        out.push({ id, input: node.value === null ? null : normalize(node.value) });
      }
    }
    return Result.ok(out);
  };

  const collectionMembers: Catalog["collectionMembers"] = async (collectionId, signal) => {
    let sortOrder = "";
    const productIds: Array<string> = [];
    const paged = await follow(
      (after) =>
        admin
          .graphql(CollectionProductsQuery, {
            variables: { id: idToGid("Collection", collectionId), after },
            schema: CollectionProductsResult,
            signal,
          })
          .then(
            Result.map(({ collection }) => {
              if (collection === null) {
                return null;
              }
              ({ sortOrder } = collection);
              return collection.products;
            }),
          ),
      (nodes) => {
        productIds.push(...nodes.map((n) => gidToId(n.id)));
      },
      signal,
    );
    return paged.map((complete) => (complete ? { sortOrder, productIds } : null));
  };

  const collectionPage = (query: string | null, signal: AbortSignal | undefined) => (after: string | null) =>
    admin
      .graphql(CollectionIdsQuery, { variables: { query, after }, schema: CollectionIdsResult, signal })
      .then(Result.map((data) => data.collections));

  // shopify answers one variant per item today and plans several, for combined listings
  const inventoryItemProducts: Catalog["inventoryItemProducts"] = async (inventoryItemIds, signal) => {
    const products = new Set<string>();
    const visit = (nodes: ReadonlyArray<{ readonly product: { readonly id: string } }>) => {
      for (const node of nodes) {
        products.add(gidToId(node.product.id));
      }
    };
    for (const batch of batches(inventoryItemIds, settings.idsPerRequest)) {
      const result = await admin.graphql(InventoryItemProductsQuery, {
        variables: { ids: batch.map((id) => idToGid("InventoryItem", id)) },
        schema: InventoryItemProductsResult,
        signal,
      });
      if (result.isErr()) {
        return result;
      }
      for (const [i, id] of batch.entries()) {
        const item = result.value.nodes[i];
        if (item === null || item === undefined) {
          continue;
        }
        visit(item.variants.nodes);
        const rest = await follow(
          (after) =>
            admin
              .graphql(InventoryItemVariantsQuery, {
                variables: { id: idToGid("InventoryItem", id), after },
                schema: InventoryItemVariantsResult,
                signal,
              })
              .then(Result.map((data) => data.inventoryItem?.variants ?? null)),
          visit,
          signal,
          item.variants.pageInfo,
        );
        if (rest.isErr()) {
          return rest;
        }
      }
    }
    return Result.ok([...products]);
  };

  return {
    idsPerRequest: settings.idsPerRequest,
    onlineStorePublicationId,
    refetchProducts,
    refetchCollections,
    collectionMembers,
    collectionSortOrders: (visit, signal) =>
      each(collectionPage(null, signal), (n) => ({ id: gidToId(n.id), sortOrder: n.sortOrder }), visit, signal),
    productIds: (query, visit, signal) =>
      each(
        (after) =>
          admin
            .graphql(ProductIdsQuery, { variables: { query, after }, schema: ProductIdsResult, signal })
            .then(Result.map((data) => data.products)),
        (n) => gidToId(n.id),
        visit,
        signal,
      ),
    bestSellingProductIds: (visit, signal) => {
      // a page counts as the size asked for, a short one cannot move the next page past the limit
      let asked = 0;
      return each(
        (after) =>
          admin.storefront(BestSellingQuery, { variables: { after }, schema: ProductIdsResult, signal }).then(
            Result.map(({ products }) => {
              asked += BEST_SELLING_PAGE;
              return asked < STOREFRONT_PAGINATION_LIMIT
                ? products
                : { ...products, pageInfo: { ...products.pageInfo, hasNextPage: false } };
            }),
          ),
        (n) => gidToId(n.id),
        visit,
        signal,
      );
    },
    collectionIds: (query, visit, signal) => each(collectionPage(query, signal), (n) => gidToId(n.id), visit, signal),
    refetchArticles: (ids, signal) =>
      refetchContent("Article", ArticlesRefetchQuery, refetchedArticle, normalizeArticle, ids, signal),
    refetchPages: (ids, signal) => refetchContent("Page", PagesRefetchQuery, refetchedPage, normalizePage, ids, signal),
    articleIds: (query, visit, signal) =>
      each(
        (after) =>
          admin
            .graphql(ArticleIdsQuery, { variables: { query, after }, schema: ArticleIdsResult, signal })
            .then(Result.map((data) => data.articles)),
        (n) => gidToId(n.id),
        visit,
        signal,
      ),
    blogIds: (query, visit, signal) =>
      each(
        (after) =>
          admin
            .graphql(BlogIdsQuery, { variables: { query, after }, schema: BlogIdsResult, signal })
            .then(Result.map((data) => data.blogs)),
        (n) => gidToId(n.id),
        visit,
        signal,
      ),
    pageIds: (query, visit, signal) =>
      each(
        (after) =>
          admin
            .graphql(PageIdsQuery, { variables: { query, after }, schema: PageIdsResult, signal })
            .then(Result.map((data) => data.pages)),
        (n) => gidToId(n.id),
        visit,
        signal,
      ),
    inventoryItemProducts,
    productIdByHandle: (handle) =>
      admin
        .graphql(ProductByHandleQuery, { variables: { handle }, schema: ProductByHandleResult })
        .then(Result.map((data) => (data.productByIdentifier === null ? null : gidToId(data.productByIdentifier.id)))),
  };
};
