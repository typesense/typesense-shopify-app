import { Result } from "better-result";
import { z } from "zod";
import { Gid, gidToId, idToGid } from "../domain/ids";
import type { MetafieldDefinition, MetafieldOwnerType } from "../domain/metafields";
import { batches } from "../lib/batches";
import { decode, decodeJson } from "../lib/decode";
import { DecodeFailed } from "../lib/errors";
import { aborted, type ShopifyAdmin, type ShopifyAdminError } from "./admin";
import { OnlineStoreNotFound } from "./errors";
import {
  type ArticleInput,
  ArticlesRefetchQuery,
  type CollectionInput,
  type CollectionRef,
  type MetafieldSelection,
  type MetaobjectInput,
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
  productsRefetchQuery,
  ProductsRefetchResult,
  productVariantsPageQuery,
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

const MetafieldDefinitionsQuery = `#graphql
  query typesenseMetafieldDefinitions($ownerType: MetafieldOwnerType!, $after: String) {
    metafieldDefinitions(ownerType: $ownerType, first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { namespace key name type { name } validations { name value } }
    }
  }`;

const MetafieldDefinitionsResult = z.object({
  metafieldDefinitions: z.object({
    pageInfo: PageInfo,
    nodes: z.array(
      z.object({
        namespace: z.string(),
        key: z.string(),
        name: z.string(),
        type: z.object({ name: z.string() }),
        validations: z.array(z.object({ name: z.string(), value: z.string().nullable() })),
      }),
    ),
  }),
});

const MetaobjectDefinitionTypesQuery = `#graphql
  query typesenseMetaobjectDefinitionTypes($ids: [ID!]!) {
    nodes(ids: $ids) { ... on MetaobjectDefinition { id type } }
  }`;

const NodesResult = z.object({ nodes: z.array(z.unknown()) });

const MetaobjectDefinitionType = z.object({ id: Gid, type: z.string() });

const MetaobjectsQuery = `#graphql
  query typesenseMetaobjects($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Metaobject {
        id type displayName
        fields { key type value reference { ... on MediaImage { image { url } } } }
      }
    }
  }`;

const MetaobjectNode = z.object({
  id: Gid,
  type: z.string(),
  displayName: z.string(),
  fields: z.array(
    z.object({
      key: z.string(),
      type: z.string(),
      value: z.string().nullable(),
      reference: z.object({ image: z.object({ url: z.string() }).nullable().optional() }).nullable(),
    }),
  ),
});
type MetaobjectNode = z.infer<typeof MetaobjectNode>;

// search & discovery groups a category metafield's values by the taxonomy values this field names. color-pattern
// also names a pattern, its filter groups by colour
const taxonomyField = (type: string) =>
  type === "shopify--color-pattern" ? "color_taxonomy_reference" : "taxonomy_reference";

const taxonomyIds = (node: MetaobjectNode): ReadonlyArray<string> => {
  const field = node.fields.find((f) => f.key === taxonomyField(node.type));
  if (field === undefined || field.value === null) {
    return [];
  }
  return field.type.startsWith("list.")
    ? decodeJson(z.array(z.string()), field.value, "taxonomy references").unwrapOr([])
    : [field.value];
};

const MetaobjectIdsQuery = `#graphql
  query typesenseMetaobjectIds($type: String!, $query: String, $after: String) {
    metaobjects(type: $type, query: $query, first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }`;

const MetaobjectIdsResult = z.object({
  metaobjects: z.object({ pageInfo: PageInfo, nodes: z.array(z.object({ id: Gid })) }),
});

const MetaobjectReferencersQuery = `#graphql
  query typesenseMetaobjectReferencers($id: ID!, $after: String) {
    metaobject(id: $id) {
      referencedBy(first: 250, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { referencer { __typename ... on Product { id } ... on ProductVariant { product { id } } } }
      }
    }
  }`;

// a collection, a page or another metaobject can reference it too
const Referencer = z.union([
  z.object({ __typename: z.literal("Product"), id: Gid }),
  z.object({ __typename: z.literal("ProductVariant"), product: z.object({ id: Gid }) }),
  z.object({ __typename: z.string() }),
]);

const MetaobjectReferencersResult = z.object({
  metaobject: z
    .object({
      referencedBy: z.object({ pageInfo: PageInfo, nodes: z.array(z.object({ referencer: Referencer })) }),
    })
    .nullable(),
});

const TaxonomyValuesQuery = `#graphql
  query typesenseTaxonomyValues($ids: [ID!]!) {
    nodes(ids: $ids) { ... on TaxonomyValue { id name } }
  }`;

const TaxonomyValueNode = z.object({ id: Gid, name: z.string() });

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
    selection: MetafieldSelection,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<Refetched<ShopifyProductInput>>, ShopifyAdminError>>;
  // every product and variant metafield definition, with the metaobject type each reference definition names
  metafieldDefinitions(signal?: AbortSignal): Promise<Result<ReadonlyArray<MetafieldDefinition>, ShopifyAdminError>>;
  // the gids of a type's metaobjects that match the query, shopify search syntax
  metaobjectIds(
    type: string,
    query: string,
    visit: Visit<string>,
    signal?: AbortSignal,
  ): Promise<Result<number, ShopifyAdminError>>;
  // the products whose own or variant metafields reference the metaobjects
  metaobjectProducts(
    gids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<string>, ShopifyAdminError>>;
  // the metaobjects with these gids, leaving out a deleted one
  metaobjects(
    gids: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Result<ReadonlyArray<MetaobjectInput>, ShopifyAdminError>>;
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
  const variantPages = async (
    product: RefetchProduct,
    selection: MetafieldSelection,
    signal: AbortSignal | undefined,
  ) => {
    const variants: Array<RefetchVariant> = [];
    const paged = await follow(
      (after) =>
        admin
          .graphql(productVariantsPageQuery(selection), {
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
    selection: MetafieldSelection,
    signal: AbortSignal | undefined,
  ): Promise<Result<ShopifyProductInput | null, ShopifyAdminError>> =>
    variantPages(product, selection, signal).then(
      Result.andThenAsync(async (variants: ReadonlyArray<RefetchVariant> | null) =>
        variants === null
          ? Result.ok(null)
          : collectionPages(product, signal).then(
              Result.andThen((collections: ReadonlyArray<CollectionRef> | null) =>
                collections === null
                  ? Result.ok(null)
                  : rawFromRefetch(product, selection, { variants, collections }).map(normalizeProduct),
              ),
            ),
      ),
    );

  const refetchProducts: Catalog["refetchProducts"] = async (publicationId, ids, selection, signal) => {
    const out: Array<Refetched<ShopifyProductInput>> = [];
    for (const batch of batches(ids, settings.idsPerRequest)) {
      const result = await admin.graphql(productsRefetchQuery(selection), {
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
        const input = await completeProduct(product.value, selection, signal);
        if (input.isErr()) {
          return input;
        }
        out.push({ id, input: input.value });
      }
    }
    return Result.ok(out);
  };

  // the decoded nodes of a nodes(ids:) query in batches, a deleted or other typed node left out
  const nodesOf = async <S extends z.ZodType>(
    query: string,
    gids: ReadonlyArray<string>,
    schema: S,
    kind: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<ReadonlyArray<z.output<S>>, ShopifyAdminError>> => {
    const out: Array<z.output<S>> = [];
    for (const batch of batches(gids, settings.idsPerRequest)) {
      const result = await admin.graphql(query, { variables: { ids: batch }, schema: NodesResult, signal });
      if (result.isErr()) {
        return result;
      }
      for (const [i, node] of result.value.nodes.entries()) {
        if (typeof node !== "object" || node === null || !("id" in node)) {
          continue;
        }
        const decoded = decode(schema, node, kind).mapError(naming(kind, batch[i] ?? "?"));
        if (decoded.isErr()) {
          return decoded;
        }
        out.push(decoded.value);
      }
    }
    return Result.ok(out);
  };

  const definitionsOf = async (ownerType: MetafieldOwnerType, signal: AbortSignal | undefined) => {
    const out: Array<z.output<typeof MetafieldDefinitionsResult>["metafieldDefinitions"]["nodes"][number]> = [];
    const listed = await follow(
      (after) =>
        admin
          .graphql(MetafieldDefinitionsQuery, {
            variables: { ownerType, after },
            schema: MetafieldDefinitionsResult,
            signal,
          })
          .then(Result.map((data) => data.metafieldDefinitions)),
      (nodes) => {
        out.push(...nodes);
      },
      signal,
    );
    return listed.map(() => out.map((node) => ({ ownerType, node })));
  };

  const metafieldDefinitions: Catalog["metafieldDefinitions"] = (signal) =>
    Result.allAsync([definitionsOf("PRODUCT", signal), definitionsOf("PRODUCTVARIANT", signal)] as const).then(
      Result.andThenAsync(async ([products, variants]) => {
        const listed = [...products, ...variants];
        const typeIds = [
          ...new Set(
            listed.flatMap(({ node }) =>
              node.validations.flatMap((v) =>
                v.name === "metaobject_definition_id" && v.value !== null ? [v.value] : [],
              ),
            ),
          ),
        ];
        const types = await nodesOf(
          MetaobjectDefinitionTypesQuery,
          typeIds,
          MetaobjectDefinitionType,
          "metaobject definition",
          signal,
        );
        return types.map((found) => {
          const typeById = new Map(found.map((t) => [t.id, t.type]));
          return listed.map(({ ownerType, node }): MetafieldDefinition => {
            const typeId = node.validations.find((v) => v.name === "metaobject_definition_id")?.value ?? null;
            return {
              ownerType,
              namespace: node.namespace,
              key: node.key,
              name: node.name,
              type: node.type.name,
              metaobjectType: typeId === null ? null : (typeById.get(typeId) ?? null),
            };
          });
        });
      }),
    );

  const metaobjects: Catalog["metaobjects"] = (gids, signal) =>
    nodesOf(MetaobjectsQuery, gids, MetaobjectNode, "metaobject", signal).then(
      Result.andThenAsync(async (nodes: ReadonlyArray<MetaobjectNode>) => {
        const wanted = [...new Set(nodes.flatMap(taxonomyIds))];
        const named = await nodesOf(TaxonomyValuesQuery, wanted, TaxonomyValueNode, "taxonomy value", signal);
        return named.map((values) => {
          const nameOf = new Map(values.map((v) => [v.id, v.name]));
          return nodes.map((node): MetaobjectInput => ({
            id: node.id,
            name: node.displayName,
            color: node.fields.find((f) => f.type === "color")?.value ?? null,
            image:
              node.fields.find((f) => f.type === "file_reference" && f.reference?.image)?.reference?.image?.url ?? null,
            taxonomyValues: taxonomyIds(node).flatMap((id) => {
              const name = nameOf.get(id);
              return name === undefined ? [] : [{ id, name }];
            }),
          }));
        });
      }),
    );

  const metaobjectProducts: Catalog["metaobjectProducts"] = async (gids, signal) => {
    const products = new Set<string>();
    for (const id of gids) {
      const paged = await follow(
        (after) =>
          admin
            .graphql(MetaobjectReferencersQuery, {
              variables: { id, after },
              schema: MetaobjectReferencersResult,
              signal,
            })
            .then(Result.map((data) => data.metaobject?.referencedBy ?? null)),
        (nodes) => {
          for (const { referencer } of nodes) {
            if ("id" in referencer) {
              products.add(gidToId(referencer.id));
            } else if ("product" in referencer) {
              products.add(gidToId(referencer.product.id));
            }
          }
        },
        signal,
      );
      if (paged.isErr()) {
        return paged;
      }
    }
    return Result.ok([...products]);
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
    metafieldDefinitions,
    metaobjects,
    metaobjectIds: (type, query, visit, signal) =>
      each(
        (after) =>
          admin
            .graphql(MetaobjectIdsQuery, { variables: { type, query, after }, schema: MetaobjectIdsResult, signal })
            .then(Result.map((data) => data.metaobjects)),
        (n) => n.id,
        visit,
        signal,
      ),
    metaobjectProducts,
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
