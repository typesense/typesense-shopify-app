import { Result } from "better-result";
import { z } from "zod";
import { Gid, gidKind, gidToId } from "../domain/ids";
import { type IndexedMetafield, indexedMetafields, type MetafieldDefinition } from "../domain/metafields";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";

// selections shared by the bulk export and the nodes refetch, both paths must decode to the same shapes

const SEO_HIDDEN = `seoHidden: metafield(namespace: "seo", key: "hidden") { value }`;

// search & discovery writes a product boost's terms here, a list of up to 10 texts
const SEARCH_BOOSTS = `searchBoosts: metafield(namespace: "shopify--discovery--product_search_boost", key: "queries") { value }`;

const publicationArg = (publicationRef: string) =>
  `onlineStorePublished: publishedOnPublication(publicationId: ${publicationRef})`;

// the metafields a selection reads, each through an alias named for its place in the list. a bulk query allows five
// connections and products use all five, aliased fields count as none
export interface MetafieldSelection {
  readonly product: ReadonlyArray<IndexedMetafield>;
  readonly variant: ReadonlyArray<IndexedMetafield>;
}

export const metafieldSelection = (definitions: ReadonlyArray<MetafieldDefinition>): MetafieldSelection => {
  const indexed = indexedMetafields(definitions);
  return {
    product: indexed.filter((m) => m.scope !== "v.m"),
    variant: indexed.filter((m) => m.scope === "v.m"),
  };
};

const metafieldAlias = (index: number) => `mf${index}`;

const metafieldFields = (metafields: ReadonlyArray<IndexedMetafield>) =>
  metafields
    .map(
      (m, i) =>
        `${metafieldAlias(i)}: metafield(namespace: ${JSON.stringify(m.namespace)}, key: ${JSON.stringify(m.key)}) { value }`,
    )
    .join(" ");

export const productFields = (publicationRef: string, selection: MetafieldSelection) => `
  id handle title descriptionHtml productType vendor tags status isGiftCard publishedAt templateSuffix createdAt updatedAt
  ${publicationArg(publicationRef)}
  ${SEO_HIDDEN}
  ${SEARCH_BOOSTS}
  ${metafieldFields(selection.product)}
  options { name position values linkedMetafield { namespace key } }
  category { id name fullName }
  featuredMedia { preview { image { url altText } } }`;

export const variantFields = (selection: MetafieldSelection) => `
  id title sku barcode price compareAtPrice position taxable availableForSale createdAt updatedAt inventoryQuantity inventoryPolicy
  ${metafieldFields(selection.variant)}
  selectedOptions { name value optionValue { linkedMetafieldValue } }
  inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }`;

export const MEDIA_IMAGE_FIELDS = `id ... on MediaImage { image { url altText } }`;

export const COLLECTION_REF_FIELDS = `id handle`;

export const collectionFields = (publicationRef: string) => `
  id handle title descriptionHtml templateSuffix updatedAt sortOrder
  image { url altText }
  productsCount { count }
  ${publicationArg(publicationRef)}`;

// isPublished is the online store's flag for content, there is no publication to ask
export const ARTICLE_FIELDS = `
  id title handle body tags templateSuffix createdAt updatedAt publishedAt isPublished
  ${SEO_HIDDEN}
  image { url altText }
  author { name }
  blog { id title handle commentPolicy createdAt updatedAt }`;

export const PAGE_FIELDS = `id title handle body templateSuffix createdAt updatedAt publishedAt isPublished ${SEO_HIDDEN}`;

export const REFETCH_VARIANTS_PAGE = 100;

// refetch pages media, bulk returns all of it, both keep the same number of images
export const MAX_IMAGES = 20;

export const productsBulkQuery = (publicationId: string, selection: MetafieldSelection) => `{
  products {
    edges {
      node {
        ${productFields(JSON.stringify(publicationId), selection)}
        variants { edges { node { ${variantFields(selection)} media { edges { node { ${MEDIA_IMAGE_FIELDS} } } } } } }
        media { edges { node { ${MEDIA_IMAGE_FIELDS} } } }
        collections { edges { node { ${COLLECTION_REF_FIELDS} } } }
      }
    }
  }
}`;

export const collectionsBulkQuery = (publicationId: string) => `{
  collections { edges { node { ${collectionFields(JSON.stringify(publicationId))} } } }
}`;

export const articlesBulkQuery = `{
  articles { edges { node { ${ARTICLE_FIELDS} } } }
}`;

export const pagesBulkQuery = `{
  pages { edges { node { ${PAGE_FIELDS} } } }
}`;

export const productIdsBulkQuery = `{
  products(query: "status:active AND published_status:published") { edges { node { id } } }
}`;

export const productsRefetchQuery = (selection: MetafieldSelection) => `#graphql
  query typesenseProductsRefetch($ids: [ID!]!, $publicationId: ID!) {
    nodes(ids: $ids) {
      ... on Product {
        ${productFields("$publicationId", selection)}
        variants(first: ${REFETCH_VARIANTS_PAGE}) {
          pageInfo { hasNextPage endCursor }
          nodes { ${variantFields(selection)} media(first: 1) { nodes { ${MEDIA_IMAGE_FIELDS} } } }
        }
        media(first: ${MAX_IMAGES}) { nodes { ${MEDIA_IMAGE_FIELDS} } }
        collections(first: 250) { pageInfo { hasNextPage endCursor } nodes { ${COLLECTION_REF_FIELDS} } }
      }
    }
  }`;

export const productVariantsPageQuery = (selection: MetafieldSelection) => `#graphql
  query typesenseProductVariantsPage($id: ID!, $after: String) {
    product(id: $id) {
      variants(first: 250, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${variantFields(selection)} media(first: 1) { nodes { ${MEDIA_IMAGE_FIELDS} } } }
      }
    }
  }`;

export const ProductCollectionsPageQuery = `#graphql
  query typesenseProductCollectionsPage($id: ID!, $after: String) {
    product(id: $id) {
      collections(first: 250, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${COLLECTION_REF_FIELDS} }
      }
    }
  }`;

export const CollectionsRefetchQuery = `#graphql
  query typesenseCollectionsRefetch($ids: [ID!]!, $publicationId: ID!) {
    nodes(ids: $ids) {
      ... on Collection { ${collectionFields("$publicationId")} }
    }
  }`;

export const ArticlesRefetchQuery = `#graphql
  query typesenseArticlesRefetch($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Article { ${ARTICLE_FIELDS} }
    }
  }`;

export const PagesRefetchQuery = `#graphql
  query typesensePagesRefetch($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Page { ${PAGE_FIELDS} }
    }
  }`;

// ---- wire shapes

const Image = z.object({ url: z.string(), altText: z.string().nullable().optional() });

export const MediaNode = z.object({
  id: Gid.optional(),
  image: Image.nullable().optional(),
});
export type MediaNode = z.infer<typeof MediaNode>;

const SeoHidden = z.object({ value: z.string() }).nullable();

const MetafieldAlias = z.object({ value: z.string() }).nullable();

export const ProductStatus = z.enum(["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"]);
export type ProductStatus = z.infer<typeof ProductStatus>;

const TAXONOMY_CATEGORY = /^gid:\/\/shopify\/TaxonomyCategory\/[a-z0-9-]+$/;

// loose, the metafield aliases are read after it with the selection that asked for them
export const ProductNode = z.looseObject({
  id: Gid,
  handle: z.string(),
  title: z.string(),
  descriptionHtml: z.string(),
  productType: z.string(),
  vendor: z.string(),
  tags: z.array(z.string()),
  status: ProductStatus,
  isGiftCard: z.boolean(),
  publishedAt: z.string().nullable(),
  templateSuffix: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  onlineStorePublished: z.boolean(),
  seoHidden: SeoHidden,
  searchBoosts: MetafieldAlias,
  options: z.array(
    z.object({
      name: z.string(),
      position: z.number(),
      values: z.array(z.string()),
      linkedMetafield: z.object({ namespace: z.string(), key: z.string() }).nullable(),
    }),
  ),
  category: z
    .object({
      id: z.string().regex(TAXONOMY_CATEGORY),
      name: z.string(),
      fullName: z.string(),
    })
    .nullable(),
  featuredMedia: z.object({ preview: z.object({ image: Image.nullable() }).nullable() }).nullable(),
});
export type ProductNode = z.infer<typeof ProductNode>;

export const WeightUnit = z.enum(["GRAMS", "KILOGRAMS", "OUNCES", "POUNDS"]);
export type WeightUnit = z.infer<typeof WeightUnit>;

export const VariantNode = z.looseObject({
  id: Gid,
  title: z.string(),
  sku: z.string().nullable(),
  barcode: z.string().nullable(),
  price: z.string(),
  compareAtPrice: z.string().nullable(),
  position: z.number(),
  taxable: z.boolean(),
  availableForSale: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  inventoryQuantity: z.number().nullable(),
  inventoryPolicy: z.enum(["DENY", "CONTINUE"]),
  selectedOptions: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
      optionValue: z.object({ linkedMetafieldValue: z.string().nullable() }),
    }),
  ),
  inventoryItem: z.object({
    id: Gid,
    tracked: z.boolean(),
    requiresShipping: z.boolean(),
    measurement: z
      .object({
        weight: z.object({ value: z.number(), unit: WeightUnit }).nullable(),
      })
      .nullable(),
  }),
});
export type VariantNode = z.infer<typeof VariantNode>;

export const CollectionRef = z.object({ id: Gid, handle: z.string() });
export type CollectionRef = z.infer<typeof CollectionRef>;

export const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
export type PageInfo = z.infer<typeof PageInfo>;

export const RefetchVariant = VariantNode.extend({
  media: z.object({ nodes: z.array(MediaNode) }),
});
export type RefetchVariant = z.infer<typeof RefetchVariant>;

export const VariantsPage = z.object({ pageInfo: PageInfo, nodes: z.array(RefetchVariant) });
export type VariantsPage = z.infer<typeof VariantsPage>;

export const CollectionsPage = z.object({ pageInfo: PageInfo, nodes: z.array(CollectionRef) });
export type CollectionsPage = z.infer<typeof CollectionsPage>;

export const RefetchProduct = ProductNode.extend({
  variants: VariantsPage,
  media: z.object({ nodes: z.array(MediaNode) }),
  collections: CollectionsPage,
});
export type RefetchProduct = z.infer<typeof RefetchProduct>;

// a node of another type comes back as {}, only an object with an id is decoded. unknown keys stay, the metafield
// aliases among them
export const ProductsRefetchResult = z.object({ nodes: z.array(z.unknown()) });

export const ProductVariantsPageResult = z.object({
  product: z.object({ variants: VariantsPage }).nullable(),
});

export const ProductCollectionsPageResult = z.object({
  product: z.object({ collections: CollectionsPage }).nullable(),
});

export const CollectionNode = z.object({
  id: Gid,
  handle: z.string(),
  title: z.string(),
  descriptionHtml: z.string(),
  templateSuffix: z.string().nullable(),
  updatedAt: z.string(),
  sortOrder: z.string(),
  image: Image.nullable(),
  productsCount: z.object({ count: z.number() }).nullable(),
  onlineStorePublished: z.boolean(),
});
export type CollectionNode = z.infer<typeof CollectionNode>;

export const CollectionsRefetchResult = z.object({ nodes: z.array(z.unknown()) });

// shopify leaves updatedAt null on some articles and blogs
export const ArticleNode = z.object({
  id: Gid,
  title: z.string(),
  handle: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  templateSuffix: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  isPublished: z.boolean(),
  seoHidden: SeoHidden,
  image: Image.nullable(),
  author: z.object({ name: z.string() }).nullable(),
  blog: z.object({
    id: Gid,
    title: z.string(),
    handle: z.string(),
    commentPolicy: z.string(),
    createdAt: z.string(),
    updatedAt: z.string().nullable(),
  }),
});
export type ArticleNode = z.infer<typeof ArticleNode>;

export const PageNode = z.object({
  id: Gid,
  title: z.string(),
  handle: z.string(),
  body: z.string(),
  templateSuffix: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
  isPublished: z.boolean(),
  seoHidden: SeoHidden,
});
export type PageNode = z.infer<typeof PageNode>;

export const ContentRefetchResult = z.object({ nodes: z.array(z.unknown()) });

// ---- normalized inputs

// read as the text shopify stores, its definition says how to type it
export interface MetafieldValue {
  readonly namespace: string;
  readonly key: string;
  readonly value: string;
}

export interface TaxonomyValueInput {
  readonly id: string;
  readonly name: string;
}

// a metaobject a metafield references. search & discovery shows its first color field as the swatch
export interface MetaobjectInput {
  readonly id: string;
  readonly name: string;
  readonly color: string | null;
  readonly image: string | null;
  // the taxonomy values a category metafield's metaobject stands for
  readonly taxonomyValues: ReadonlyArray<TaxonomyValueInput>;
}

export interface ImageInput {
  readonly url: string;
  readonly altText: string | null;
}

export interface VariantInput {
  readonly id: string;
  readonly title: string;
  readonly sku: string | null;
  readonly barcode: string | null;
  readonly price: number;
  readonly compareAtPrice: number | null;
  readonly position: number;
  readonly selectedOptions: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    // the metaobject this value stands for when its option is linked to a metafield
    readonly linkedMetafieldValue: string | null;
  }>;
  readonly inventoryQuantity: number;
  readonly inventoryPolicy: "DENY" | "CONTINUE";
  readonly inventoryItem: {
    readonly id: string;
    readonly tracked: boolean;
    readonly requiresShipping: boolean;
    readonly measurement: { readonly weight: { readonly value: number; readonly unit: WeightUnit } } | null;
  };
  readonly taxable: boolean;
  readonly image: { readonly url: string } | null;
  readonly availableForSale: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metafields: ReadonlyArray<MetafieldValue>;
  readonly inventoryLevels: ReadonlyArray<{ readonly locationId: string; readonly available: number }>;
}

export interface ProductCollectionInput {
  readonly id: string;
  readonly handle: string;
  readonly position: number | null;
}

export interface ProductInput {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
  readonly descriptionHtml: string;
  readonly productType: string;
  readonly vendor: string;
  readonly tags: ReadonlyArray<string>;
  readonly status: ProductStatus;
  readonly isGiftCard: boolean;
  readonly publishedAt: string | null;
  readonly onlineStorePublished: boolean;
  readonly seoHidden: string | null;
  // the boost metafield's json list as shopify stores it
  readonly searchBoosts: string | null;
  readonly templateSuffix: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly options: ReadonlyArray<{
    readonly name: string;
    readonly position: number;
    readonly values: ReadonlyArray<string>;
    readonly linkedMetafield: { readonly namespace: string; readonly key: string } | null;
  }>;
  readonly category: {
    readonly id: string;
    readonly name: string;
    readonly fullName: string;
    readonly ancestors: ReadonlyArray<string>;
  } | null;
  readonly featuredImage: ImageInput | null;
  readonly images: ReadonlyArray<{ readonly id: string; readonly url: string; readonly altText: string | null }>;
  readonly variants: ReadonlyArray<VariantInput>;
  readonly collections: ReadonlyArray<ProductCollectionInput>;
  // the product's place in the storefront api's best-selling order, null when it is not listed there
  readonly bestSellingRank: number | null;
  readonly metafields: ReadonlyArray<MetafieldValue>;
  readonly translations: { readonly [locale: string]: Readonly<Record<string, unknown>> };
  readonly contextualPricing: { readonly [key: string]: unknown };
}

export interface CollectionInput {
  readonly id: string;
  readonly handle: string;
  readonly title: string;
  readonly descriptionHtml: string;
  readonly image: ImageInput | null;
  readonly productsCount: number;
  readonly templateSuffix: string | null;
  readonly updatedAt: string;
  readonly onlineStorePublished: boolean;
  readonly sortOrder: string;
  readonly metafields: ReadonlyArray<MetafieldValue>;
}

export interface ArticleInput {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly bodyHtml: string;
  readonly image: ImageInput | null;
  readonly tags: ReadonlyArray<string>;
  readonly author: { readonly name: string } | null;
  readonly blog: {
    readonly id: string;
    readonly title: string;
    readonly handle: string;
    readonly commentable: boolean;
    readonly createdAt: string;
    readonly updatedAt: string | null;
  };
  readonly isPublished: boolean;
  readonly seoHidden: string | null;
  readonly templateSuffix: string | null;
  readonly createdAt: string;
  readonly updatedAt: string | null;
  readonly publishedAt: string | null;
  readonly metafields: ReadonlyArray<MetafieldValue>;
}

// the admin api has no page author
export interface PageInput {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly bodyHtml: string;
  readonly isPublished: boolean;
  readonly seoHidden: string | null;
  readonly templateSuffix: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly publishedAt: string | null;
  readonly metafields: ReadonlyArray<MetafieldValue>;
}

// ---- product assembly, the common point of both producers

export interface RawVariant {
  readonly node: VariantNode;
  readonly metafields: ReadonlyArray<MetafieldValue>;
  readonly media: ReadonlyArray<MediaNode>;
}

export interface RawProduct {
  readonly node: ProductNode;
  readonly metafields: ReadonlyArray<MetafieldValue>;
  readonly variants: ReadonlyArray<RawVariant>;
  readonly media: ReadonlyArray<MediaNode>;
  readonly collections: ReadonlyArray<CollectionRef>;
}

// an unset metafield comes back null and is left out
const metafieldValues = (
  node: Readonly<Record<string, unknown>>,
  metafields: ReadonlyArray<IndexedMetafield>,
  source: string,
): Result<ReadonlyArray<MetafieldValue>, DecodeFailed> =>
  decode(z.object(Object.fromEntries(metafields.map((_, i) => [metafieldAlias(i), MetafieldAlias]))), node, source).map(
    (aliases) =>
      metafields.flatMap((m, i) => {
        const alias = aliases[metafieldAlias(i)];
        return alias === null || alias === undefined
          ? []
          : [{ namespace: m.namespace, key: m.key, value: alias.value }];
      }),
  );

const money = (value: string | null): number | null => {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const imageOf = (media: MediaNode): ImageInput | null =>
  media.image === undefined || media.image === null
    ? null
    : { url: media.image.url, altText: media.image.altText ?? null };

const categoryOf = (category: ProductNode["category"]): ProductInput["category"] => {
  if (category === null) {
    return null;
  }
  const parts = category.fullName
    .split(" > ")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return {
    // search & discovery's category filter carries the id without the gid prefix
    id: category.id.slice(category.id.lastIndexOf("/") + 1),
    name: category.name,
    fullName: category.fullName,
    ancestors: parts.slice(0, -1),
  };
};

const normalizeVariant = (raw: RawVariant): VariantInput => {
  const v = raw.node;
  const image = raw.media.map(imageOf).find((i) => i !== null) ?? null;
  const weight = v.inventoryItem.measurement?.weight ?? null;
  return {
    id: gidToId(v.id),
    title: v.title,
    sku: v.sku === null || v.sku === "" ? null : v.sku,
    barcode: v.barcode === null || v.barcode === "" ? null : v.barcode,
    price: money(v.price) ?? 0,
    compareAtPrice: money(v.compareAtPrice),
    position: v.position,
    selectedOptions: v.selectedOptions.map((o) => ({
      name: o.name,
      value: o.value,
      linkedMetafieldValue: o.optionValue.linkedMetafieldValue,
    })),
    inventoryQuantity: v.inventoryQuantity ?? 0,
    inventoryPolicy: v.inventoryPolicy,
    inventoryItem: {
      id: gidToId(v.inventoryItem.id),
      tracked: v.inventoryItem.tracked,
      requiresShipping: v.inventoryItem.requiresShipping,
      measurement: weight === null ? null : { weight: { value: weight.value, unit: weight.unit } },
    },
    taxable: v.taxable,
    image: image === null ? null : { url: image.url },
    availableForSale: v.availableForSale,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    metafields: raw.metafields,
    inventoryLevels: [],
  };
};

// a product as shopify returns it. the builder takes it once the best-selling rank is joined
export type ShopifyProductInput = Omit<ProductInput, "bestSellingRank">;

export const normalizeProduct = (raw: RawProduct): ShopifyProductInput => {
  const p = raw.node;
  const images = raw.media.slice(0, MAX_IMAGES).flatMap((m) => {
    const image = imageOf(m);
    return image === null || m.id === undefined ? [] : [{ id: gidToId(m.id), url: image.url, altText: image.altText }];
  });
  const featured = p.featuredMedia?.preview?.image ?? null;
  return {
    id: gidToId(p.id),
    handle: p.handle,
    title: p.title,
    descriptionHtml: p.descriptionHtml,
    productType: p.productType,
    vendor: p.vendor,
    tags: [...p.tags],
    status: p.status,
    isGiftCard: p.isGiftCard,
    publishedAt: p.publishedAt,
    onlineStorePublished: p.onlineStorePublished,
    seoHidden: p.seoHidden?.value ?? null,
    searchBoosts: p.searchBoosts?.value ?? null,
    templateSuffix: p.templateSuffix === "" ? null : p.templateSuffix,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    options: p.options.map((o) => ({
      name: o.name,
      position: o.position,
      values: [...o.values],
      linkedMetafield: o.linkedMetafield,
    })),
    category: categoryOf(p.category),
    featuredImage: featured === null ? null : { url: featured.url, altText: featured.altText ?? null },
    images,
    variants: raw.variants.map(normalizeVariant).toSorted((a, b) => a.position - b.position),
    collections: raw.collections.map((c) => ({ id: gidToId(c.id), handle: c.handle, position: null })),
    metafields: raw.metafields,
    translations: {},
    contextualPricing: {},
  };
};

export const rawFromRefetch = (
  product: RefetchProduct,
  selection: MetafieldSelection,
  extra: {
    readonly variants?: ReadonlyArray<RefetchVariant>;
    readonly collections?: ReadonlyArray<CollectionRef>;
  } = {},
): Result<RawProduct, DecodeFailed> => {
  const { variants, media, collections, ...node } = product;
  const rawVariants: Array<RawVariant> = [];
  for (const { media: variantMedia, ...v } of [...variants.nodes, ...(extra.variants ?? [])]) {
    const metafields = metafieldValues(v, selection.variant, "refetched variant metafields");
    if (metafields.isErr()) {
      return Result.err(metafields.error);
    }
    rawVariants.push({ node: v, metafields: metafields.value, media: variantMedia.nodes });
  }
  return metafieldValues(node, selection.product, "refetched product metafields").map((metafields) => ({
    node,
    metafields,
    variants: rawVariants,
    media: media.nodes,
    collections: [...collections.nodes, ...(extra.collections ?? [])],
  }));
};

const hasId = (node: unknown): boolean => typeof node === "object" && node !== null && "id" in node;

// ok(null) for a deleted id or a node of another type, a malformed node is an error
export const refetchedProduct = (node: unknown): Result<RefetchProduct | null, DecodeFailed> =>
  hasId(node) ? decode(RefetchProduct, node, "refetched product") : Result.ok(null);

export const refetchedCollection = (node: unknown): Result<CollectionNode | null, DecodeFailed> =>
  hasId(node) ? decode(CollectionNode, node, "refetched collection") : Result.ok(null);

export const refetchedArticle = (node: unknown): Result<ArticleNode | null, DecodeFailed> =>
  hasId(node) ? decode(ArticleNode, node, "refetched article") : Result.ok(null);

export const refetchedPage = (node: unknown): Result<PageNode | null, DecodeFailed> =>
  hasId(node) ? decode(PageNode, node, "refetched page") : Result.ok(null);

// bulk lines arrive ungrouped, children are matched to their parent through __parentId

export interface BulkLine {
  readonly id: string | null;
  readonly parentId: string | null;
  readonly data: unknown;
}

// the product decodes first, then the first child that fails in line order is the error
export const rawFromBulk = (
  parent: BulkLine,
  descendants: ReadonlyArray<BulkLine>,
  selection: MetafieldSelection,
): Result<RawProduct, DecodeFailed> =>
  decode(ProductNode, parent.data, "bulk product").andThen((node) => {
    const variantNodes: Array<RawVariant["node"]> = [];
    const variantMetafields = new Map<string, ReadonlyArray<MetafieldValue>>();
    const variantMedia = new Map<string, Array<MediaNode>>();
    const media: Array<MediaNode> = [];
    const collections: Array<CollectionRef> = [];
    const add = (line: BulkLine): Result<void, DecodeFailed> => {
      const kind = line.id === null ? null : gidKind(line.id);
      const parentKind = line.parentId === null ? null : gidKind(line.parentId);
      if (kind === "ProductVariant") {
        return decode(VariantNode, line.data, "bulk variant").andThen((v) =>
          metafieldValues(v, selection.variant, "bulk variant metafields").map((metafields) => {
            variantNodes.push(v);
            variantMetafields.set(v.id, metafields);
          }),
        );
      }
      if (kind === "Collection") {
        return decode(CollectionRef, line.data, "bulk product collection").map((c) => void collections.push(c));
      }
      if (parentKind === "ProductVariant" && line.parentId !== null) {
        const list = variantMedia.get(line.parentId) ?? [];
        variantMedia.set(line.parentId, list);
        return decode(MediaNode, line.data, "bulk variant media").map((m) => void list.push(m));
      }
      if (parentKind === "Product") {
        return decode(MediaNode, line.data, "bulk product media").map((m) => void media.push(m));
      }
      return Result.ok(undefined);
    };
    for (const line of descendants) {
      const added = add(line);
      if (added.isErr()) {
        return Result.err(added.error);
      }
    }
    const variants = variantNodes.map((v) => ({
      node: v,
      metafields: variantMetafields.get(v.id) ?? [],
      media: variantMedia.get(v.id) ?? [],
    }));
    return metafieldValues(node, selection.product, "bulk product metafields").map((metafields) => ({
      node,
      metafields,
      variants,
      media,
      collections,
    }));
  });

export const decodeBulkCollection = (line: BulkLine): Result<CollectionNode, DecodeFailed> =>
  decode(CollectionNode, line.data, "bulk collection");

export const normalizeCollection = (c: CollectionNode): CollectionInput => ({
  id: gidToId(c.id),
  handle: c.handle,
  title: c.title,
  descriptionHtml: c.descriptionHtml,
  image: c.image === null ? null : { url: c.image.url, altText: c.image.altText ?? null },
  productsCount: c.productsCount?.count ?? 0,
  templateSuffix: c.templateSuffix === "" ? null : c.templateSuffix,
  updatedAt: c.updatedAt,
  onlineStorePublished: c.onlineStorePublished,
  sortOrder: c.sortOrder,
  metafields: [],
});

export const decodeBulkArticle = (line: BulkLine): Result<ArticleNode, DecodeFailed> =>
  decode(ArticleNode, line.data, "bulk article");

export const decodeBulkPage = (line: BulkLine): Result<PageNode, DecodeFailed> =>
  decode(PageNode, line.data, "bulk page");

const blankToNull = (value: string | null): string | null => (value === "" ? null : value);

export const normalizeArticle = (a: ArticleNode): ArticleInput => ({
  id: gidToId(a.id),
  title: a.title,
  handle: a.handle,
  bodyHtml: a.body,
  image: a.image === null ? null : { url: a.image.url, altText: a.image.altText ?? null },
  tags: [...a.tags],
  author: a.author === null ? null : { name: a.author.name },
  blog: {
    id: gidToId(a.blog.id),
    title: a.blog.title,
    handle: a.blog.handle,
    commentable: a.blog.commentPolicy !== "CLOSED",
    createdAt: a.blog.createdAt,
    updatedAt: a.blog.updatedAt,
  },
  isPublished: a.isPublished,
  seoHidden: a.seoHidden?.value ?? null,
  templateSuffix: blankToNull(a.templateSuffix),
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
  publishedAt: a.publishedAt,
  metafields: [],
});

export const normalizePage = (p: PageNode): PageInput => ({
  id: gidToId(p.id),
  title: p.title,
  handle: p.handle,
  bodyHtml: p.body,
  isPublished: p.isPublished,
  seoHidden: p.seoHidden?.value ?? null,
  templateSuffix: blankToNull(p.templateSuffix),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
  publishedAt: p.publishedAt,
  metafields: [],
});

// manual collection positions are not part of either producer, they are stored separately and joined here
export const withCollectionPositions = <P extends ShopifyProductInput>(
  input: P,
  positions: ReadonlyMap<string, number>,
): P => ({
  ...input,
  collections: input.collections.map((c) => ({ ...c, position: positions.get(c.id) ?? null })),
});

// the ranking is read on its own and joined here, as the positions are
export const withBestSellingRank = (input: ShopifyProductInput, rank: number | null): ProductInput => ({
  ...input,
  bestSellingRank: rank,
});
