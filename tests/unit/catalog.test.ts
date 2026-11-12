import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createCatalog, PUBLISHED, updatedSince } from "@server/shopify/catalog";
import { fakeShopifyAdmin, type FakeResponses } from "@server/shopify/fakeAdmin";
import { metafieldSelection, normalizeProduct, rawFromRefetch, RefetchProduct } from "@server/shopify/normalize";

const NO_METAFIELDS = metafieldSelection([]);

const PUBLICATION = "gid://shopify/Publication/7";

const fixture = (name: string): RefetchProduct =>
  RefetchProduct.parse(JSON.parse(readFileSync(new URL(`../fixtures/products/${name}.json`, import.meta.url), "utf8")));

const page = <A>(nodes: ReadonlyArray<A>, endCursor: string | null = null) => ({
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
  nodes: [...nodes],
});

const setup = (responses: FakeResponses, idsPerRequest = 50) => {
  const admin = fakeShopifyAdmin(responses);
  const catalog = createCatalog({ admin, settings: { idsPerRequest } });
  const calls = (operation: string) => admin.calls.filter((c) => c.operation === operation);
  return { catalog, calls };
};

// answers each cursor from a map, the first page is under "start"
const byCursor =
  (pages: Record<string, unknown>) =>
  (variables: Record<string, unknown>): unknown =>
    pages[typeof variables.after === "string" ? variables.after : "start"];

const nodesFor =
  (known: ReadonlyMap<string, unknown>) =>
  (variables: Record<string, unknown>): unknown => ({
    nodes: (Array.isArray(variables.ids) ? variables.ids : []).map((gid: unknown) => known.get(String(gid)) ?? null),
  });

const publication = (id: string, handle: string) => ({ id, catalog: { apps: { nodes: [{ handle }] } } });

const collection = (id: number) => ({
  id: `gid://shopify/Collection/${id}`,
  handle: `c${id}`,
  title: `Collection ${id}`,
  descriptionHtml: "",
  templateSuffix: null,
  updatedAt: "2026-10-01T00:00:00Z",
  sortOrder: "MANUAL",
  image: null,
  productsCount: { count: 2 },
  onlineStorePublished: true,
});

const article = (id: number) => ({
  id: `gid://shopify/Article/${id}`,
  title: `Article ${id}`,
  handle: `a${id}`,
  body: "",
  tags: [],
  templateSuffix: null,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: null,
  publishedAt: "2026-10-01T00:00:00Z",
  isPublished: true,
  seoHidden: null,
  image: null,
  author: null,
  blog: {
    id: "gid://shopify/Blog/71",
    title: "Journal",
    handle: "journal",
    commentPolicy: "CLOSED",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: null,
  },
});

const contentPage = (id: number) => ({
  id: `gid://shopify/Page/${id}`,
  title: `Page ${id}`,
  handle: `p${id}`,
  body: "",
  templateSuffix: null,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-02T00:00:00Z",
  publishedAt: null,
  isPublished: false,
  seoHidden: null,
});

const productGid = (id: number) => ({ id: `gid://shopify/Product/${id}` });

// an inventory item's variants, by the products they belong to
const owners = (productIds: ReadonlyArray<number>, endCursor: string | null = null) => ({
  variants: page(
    productIds.map((id) => ({ product: productGid(id) })),
    endCursor,
  ),
});

const inventoryItem = (id: number) => `gid://shopify/InventoryItem/${id}`;

const definitionNode = (
  key: string,
  type: string,
  validations: ReadonlyArray<{ name: string; value: string }> = [],
) => ({ namespace: "custom", key, name: key, type: { name: type }, validations });

const metaobjectField = (key: string, type: string, value: string | null, reference: unknown = null) => ({
  key,
  type,
  value,
  reference,
});

const taxonomy = (id: number) => `gid://shopify/TaxonomyValue/${id}`;

describe("catalog", () => {
  it("finds the online store publication on a later page and stops there", async () => {
    const { catalog, calls } = setup({
      typesensePublications: byCursor({
        start: { publications: page([publication("gid://shopify/Publication/1", "pos")], "p1") },
        p1: { publications: page([publication(PUBLICATION, "online_store")], "p2") },
        p2: { publications: page([publication("gid://shopify/Publication/3", "shop")]) },
      }),
    });
    const result = await catalog.onlineStorePublicationId();
    expect(result.isOk() && result.value).toBe(PUBLICATION);
    expect(calls("typesensePublications").map((c) => c.variables.after)).toEqual([null, "p1"]);
  });

  it("fails when no publication belongs to the online store", async () => {
    const { catalog } = setup({
      typesensePublications: { publications: page([publication("gid://shopify/Publication/1", "pos")]) },
    });
    const result = await catalog.onlineStorePublicationId();
    expect(result.isErr() && result.error._tag).toBe("OnlineStoreNotFound");
  });

  it("refetches products in batches of the configured size, a deleted one without input", async () => {
    const known = new Map<string, unknown>([
      ["gid://shopify/Product/1001", fixture("multi-variant")],
      ["gid://shopify/Product/1002", fixture("single-default-variant")],
    ]);
    const { catalog, calls } = setup({ typesenseProductsRefetch: nodesFor(known) }, 2);
    const result = await catalog.refetchProducts(PUBLICATION, ["1001", "9", "1002"], NO_METAFIELDS);
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.map((r) => [r.id, r.input?.id ?? null])).toEqual([
      ["1001", "1001"],
      ["9", null],
      ["1002", "1002"],
    ]);
    expect(calls("typesenseProductsRefetch").map((c) => c.variables)).toEqual([
      { ids: ["gid://shopify/Product/1001", "gid://shopify/Product/9"], publicationId: PUBLICATION },
      { ids: ["gid://shopify/Product/1002"], publicationId: PUBLICATION },
    ]);
  });

  it("pages the variants and collections the refetch query cut off", async () => {
    const full = fixture("multi-variant");
    const cut: RefetchProduct = {
      ...full,
      variants: page(full.variants.nodes.slice(0, 1), "v1"),
      collections: page(full.collections.nodes.slice(0, 1), "c1"),
    };
    const { catalog, calls } = setup({
      typesenseProductsRefetch: { nodes: [cut] },
      typesenseProductVariantsPage: byCursor({
        v1: { product: { variants: page(full.variants.nodes.slice(1, 3), "v2") } },
        v2: { product: { variants: page(full.variants.nodes.slice(3)) } },
      }),
      typesenseProductCollectionsPage: byCursor({
        c1: { product: { collections: page(full.collections.nodes.slice(1)) } },
      }),
    });
    const result = await catalog.refetchProducts(PUBLICATION, ["1001"], NO_METAFIELDS);
    expect(result.isOk() && result.value[0]?.input).toEqual(
      normalizeProduct(rawFromRefetch(full, NO_METAFIELDS).unwrap()),
    );
    expect(calls("typesenseProductVariantsPage").map((c) => c.variables)).toEqual([
      { id: full.id, after: "v1" },
      { id: full.id, after: "v2" },
    ]);
  });

  it("returns no input for a product deleted while its variants are paged", async () => {
    const full = fixture("multi-variant");
    const { catalog, calls } = setup({
      typesenseProductsRefetch: { nodes: [{ ...full, variants: page(full.variants.nodes.slice(0, 1), "v1") }] },
      typesenseProductVariantsPage: { product: null },
      typesenseProductCollectionsPage: { product: null },
    });
    const result = await catalog.refetchProducts(PUBLICATION, ["1001"], NO_METAFIELDS);
    expect(result.isOk() && result.value).toEqual([{ id: "1001", input: null }]);
    expect(calls("typesenseProductCollectionsPage")).toHaveLength(0);
  });

  it("returns no input for a product deleted while its collections are paged", async () => {
    const full = fixture("multi-variant");
    const { catalog } = setup({
      typesenseProductsRefetch: { nodes: [{ ...full, collections: page(full.collections.nodes.slice(0, 1), "c1") }] },
      typesenseProductCollectionsPage: { product: null },
    });
    const result = await catalog.refetchProducts(PUBLICATION, ["1001"], NO_METAFIELDS);
    expect(result.isOk() && result.value).toEqual([{ id: "1001", input: null }]);
  });

  it("names the product whose node does not decode", async () => {
    const { catalog } = setup({ typesenseProductsRefetch: { nodes: [{ id: "gid://shopify/Product/1001" }] } });
    const result = await catalog.refetchProducts(PUBLICATION, ["1001"], NO_METAFIELDS);
    expect(result.isErr() && result.error._tag).toBe("DecodeFailed");
    expect(result.isErr() && result.error.message).toContain("product 1001");
  });

  it("lists product and variant metafield definitions across pages, with the metaobject type each reference names", async () => {
    const fabricDefinition = "gid://shopify/MetaobjectDefinition/5";
    const pages: Record<string, Record<string, unknown>> = {
      PRODUCT: {
        start: { metafieldDefinitions: page([definitionNode("care", "single_line_text_field")], "p2") },
        p2: {
          metafieldDefinitions: page([
            definitionNode("fabric", "list.metaobject_reference", [
              { name: "metaobject_definition_id", value: fabricDefinition },
            ]),
          ]),
        },
      },
      PRODUCTVARIANT: { start: { metafieldDefinitions: page([definitionNode("finish", "single_line_text_field")]) } },
    };
    const { catalog, calls } = setup({
      typesenseMetafieldDefinitions: (variables: Record<string, unknown>) =>
        byCursor(pages[String(variables.ownerType)] ?? {})(variables),
      typesenseMetaobjectDefinitionTypes: nodesFor(
        new Map([[fabricDefinition, { id: fabricDefinition, type: "fabric" }]]),
      ),
    });
    const result = await catalog.metafieldDefinitions();
    const base = { namespace: "custom", metaobjectType: null };
    expect(result.isOk() && result.value).toEqual([
      { ...base, ownerType: "PRODUCT", key: "care", name: "care", type: "single_line_text_field" },
      {
        ...base,
        ownerType: "PRODUCT",
        key: "fabric",
        name: "fabric",
        type: "list.metaobject_reference",
        metaobjectType: "fabric",
      },
      { ...base, ownerType: "PRODUCTVARIANT", key: "finish", name: "finish", type: "single_line_text_field" },
    ]);
    expect(calls("typesenseMetaobjectDefinitionTypes").map((c) => c.variables)).toEqual([{ ids: [fabricDefinition] }]);
  });

  it("resolves metaobjects with their swatch and taxonomy values, leaving out a deleted one", async () => {
    const metaobjects = new Map<string, unknown>([
      [
        "gid://shopify/Metaobject/21",
        {
          id: "gid://shopify/Metaobject/21",
          type: "fabric",
          displayName: "Linen",
          fields: [
            metaobjectField("name", "single_line_text_field", "Linen"),
            metaobjectField("swatch", "color", "#c8b99a"),
            metaobjectField("photo", "file_reference", "gid://shopify/MediaImage/1", {
              image: { url: "https://cdn.example.com/linen.png" },
            }),
          ],
        },
      ],
      [
        "gid://shopify/Metaobject/31",
        {
          id: "gid://shopify/Metaobject/31",
          type: "shopify--color-pattern",
          displayName: "Sage",
          fields: [
            metaobjectField("color", "color", "#9caf88"),
            metaobjectField("image", "file_reference", null),
            metaobjectField(
              "color_taxonomy_reference",
              "list.product_taxonomy_value_reference",
              JSON.stringify([taxonomy(9)]),
            ),
            metaobjectField("pattern_taxonomy_reference", "product_taxonomy_value_reference", taxonomy(2874)),
          ],
        },
      ],
      [
        "gid://shopify/Metaobject/41",
        {
          id: "gid://shopify/Metaobject/41",
          type: "shopify--fabric",
          displayName: "Organic cotton",
          fields: [metaobjectField("taxonomy_reference", "product_taxonomy_value_reference", taxonomy(500))],
        },
      ],
    ]);
    const names = new Map<string, unknown>([
      [taxonomy(9), { id: taxonomy(9), name: "Green" }],
      [taxonomy(500), { id: taxonomy(500), name: "Cotton" }],
    ]);
    const { catalog } = setup({
      typesenseMetaobjects: nodesFor(metaobjects),
      typesenseTaxonomyValues: nodesFor(names),
    });
    const result = await catalog.metaobjects([
      "gid://shopify/Metaobject/21",
      "gid://shopify/Metaobject/99",
      "gid://shopify/Metaobject/31",
      "gid://shopify/Metaobject/41",
    ]);
    expect(result.isOk() && result.value).toEqual([
      {
        id: "gid://shopify/Metaobject/21",
        name: "Linen",
        color: "#c8b99a",
        image: "https://cdn.example.com/linen.png",
        taxonomyValues: [],
      },
      {
        id: "gid://shopify/Metaobject/31",
        name: "Sage",
        color: "#9caf88",
        image: null,
        taxonomyValues: [{ id: taxonomy(9), name: "Green" }],
      },
      {
        id: "gid://shopify/Metaobject/41",
        name: "Organic cotton",
        color: null,
        image: null,
        taxonomyValues: [{ id: taxonomy(500), name: "Cotton" }],
      },
    ]);
  });

  it("refetches collections, a deleted one without input", async () => {
    const known = new Map<string, unknown>([["gid://shopify/Collection/501", collection(501)]]);
    const { catalog } = setup({ typesenseCollectionsRefetch: nodesFor(known) });
    const result = await catalog.refetchCollections(PUBLICATION, ["501", "502"]);
    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.map((r) => [r.id, r.input?.handle ?? null])).toEqual([
      ["501", "c501"],
      ["502", null],
    ]);
  });

  it("refetches articles and pages in batches, a deleted one without input", async () => {
    const known = new Map<string, unknown>([
      ["gid://shopify/Article/601", article(601)],
      ["gid://shopify/Article/603", article(603)],
      ["gid://shopify/Page/801", contentPage(801)],
    ]);
    const { catalog, calls } = setup(
      { typesenseArticlesRefetch: nodesFor(known), typesensePagesRefetch: nodesFor(known) },
      2,
    );
    const articles = await catalog.refetchArticles(["601", "602", "603"]);
    expect(articles.isOk() && articles.value.map((r) => [r.id, r.input?.blog.commentable ?? null])).toEqual([
      ["601", false],
      ["602", null],
      ["603", false],
    ]);
    expect(calls("typesenseArticlesRefetch").map((c) => c.variables.ids)).toEqual([
      ["gid://shopify/Article/601", "gid://shopify/Article/602"],
      ["gid://shopify/Article/603"],
    ]);
    const pages = await catalog.refetchPages(["801", "802"]);
    expect(pages.isOk() && pages.value.map((r) => [r.id, r.input?.isPublished ?? null])).toEqual([
      ["801", false],
      ["802", null],
    ]);
  });

  it("names the article whose node does not decode", async () => {
    const known = new Map<string, unknown>([["gid://shopify/Article/601", { ...article(601), blog: null }]]);
    const { catalog } = setup({ typesenseArticlesRefetch: nodesFor(known) });
    const result = await catalog.refetchArticles(["601"]);
    expect(result.isErr() && result.error.message).toContain("article 601");
  });

  it("lists article, page and blog ids across pages with the search query", async () => {
    const { catalog, calls } = setup({
      typesenseArticleIds: byCursor({
        start: { articles: page([{ id: "gid://shopify/Article/601" }], "a") },
        a: { articles: page([{ id: "gid://shopify/Article/602" }]) },
      }),
      typesensePageIds: byCursor({ start: { pages: page([{ id: "gid://shopify/Page/801" }]) } }),
      typesenseBlogIds: byCursor({ start: { blogs: page([{ id: "gid://shopify/Blog/71" }]) } }),
    });
    const seen: Array<string> = [];
    const visit = (id: string) => {
      seen.push(id);
    };
    expect((await catalog.articleIds(PUBLISHED, visit)).isOk()).toBe(true);
    expect((await catalog.pageIds(updatedSince("2026-10-01T00:00:00Z"), visit)).isOk()).toBe(true);
    expect((await catalog.blogIds(updatedSince("2026-10-01T00:00:00Z"), visit)).isOk()).toBe(true);
    expect(seen).toEqual(["601", "602", "801", "71"]);
    expect(calls("typesenseArticleIds").map((c) => c.variables.query)).toEqual([PUBLISHED, PUBLISHED]);
    expect(calls("typesensePageIds")[0]?.variables.query).toBe("updated_at:>='2026-10-01T00:00:00Z'");
  });

  it("lists a collection's products across pages in the collection's order", async () => {
    const { catalog } = setup({
      typesenseCollectionProducts: byCursor({
        start: { collection: { sortOrder: "MANUAL", products: page([productGid(3), productGid(1)], "m1") } },
        m1: { collection: { sortOrder: "MANUAL", products: page([productGid(2)]) } },
      }),
    });
    const result = await catalog.collectionMembers("501");
    expect(result.isOk() && result.value).toEqual({ sortOrder: "MANUAL", productIds: ["3", "1", "2"] });
  });

  it("returns null for a collection deleted while its products are paged", async () => {
    const { catalog } = setup({
      typesenseCollectionProducts: byCursor({
        start: { collection: { sortOrder: "MANUAL", products: page([productGid(3)], "m1") } },
        m1: { collection: null },
      }),
    });
    const result = await catalog.collectionMembers("501");
    expect(result.isOk() && result.value).toBeNull();
  });

  it("visits every product id across pages with the search query", async () => {
    const { catalog, calls } = setup({
      typesenseProductIds: byCursor({
        start: { products: page([productGid(1), productGid(2)], "a") },
        a: { products: page([productGid(3)]) },
      }),
    });
    const seen: Array<string> = [];
    const result = await catalog.productIds(updatedSince("2026-10-01T00:00:00Z"), (id) => {
      seen.push(id);
    });
    expect(result.isOk() && result.value).toBe(3);
    expect(seen).toEqual(["1", "2", "3"]);
    expect(calls("typesenseProductIds")[0]?.variables.query).toBe("updated_at:>='2026-10-01T00:00:00Z'");
  });

  it("ends on a page that claims more but gives no cursor", async () => {
    let answered = 0;
    const { catalog, calls } = setup({
      // a walk that asked again would get a second id
      typesenseProductIds: () => {
        answered += 1;
        return {
          products: { pageInfo: { hasNextPage: answered === 1, endCursor: null }, nodes: [productGid(answered)] },
        };
      },
    });
    const result = await catalog.productIds(null, () => undefined);
    expect(result.isOk() && result.value).toBe(1);
    expect(calls("typesenseProductIds")).toHaveLength(1);
  });

  // shopify answers an error for a page past the 25,000th item of a storefront api connection
  // shopify does not say whether a page shorter than asked for moves the next one by what it asked or what it sent
  it.each([
    [250, 25_000],
    [200, 20_000],
  ])(
    "reads the best-selling order in pages of %i up to the storefront api's 25,000 items and no further",
    async (length, total) => {
      const admin = fakeShopifyAdmin(
        {},
        {
          typesenseBestSelling: (variables: Record<string, unknown>) => {
            const at = typeof variables.after === "string" ? Number(variables.after) : 0;
            if (at * 250 >= 25_000) {
              return null;
            }
            const ids = Array.from({ length }, (_, i) => ({ id: `gid://shopify/Product/${at * length + i + 1}` }));
            return { products: page(ids, String(at + 1)) };
          },
        },
      );
      const catalog = createCatalog({ admin, settings: { idsPerRequest: 50 } });
      const ids: Array<string> = [];
      const read = await catalog.bestSellingProductIds((id) => {
        ids.push(id);
      });
      expect(read.unwrap()).toBe(total);
      expect(ids.at(-1)).toBe(String(total));
      expect(admin.calls).toHaveLength(100);
    },
  );

  it("visits each collection with its sort order", async () => {
    const { catalog } = setup({
      typesenseCollectionIds: {
        collections: page([
          { id: "gid://shopify/Collection/501", sortOrder: "MANUAL" },
          { id: "gid://shopify/Collection/502", sortOrder: "BEST_SELLING" },
        ]),
      },
    });
    const seen: Array<unknown> = [];
    const result = await catalog.collectionSortOrders((c) => {
      seen.push(c);
    });
    expect(result.isOk() && result.value).toBe(2);
    expect(seen).toEqual([
      { id: "501", sortOrder: "MANUAL" },
      { id: "502", sortOrder: "BEST_SELLING" },
    ]);
  });

  it("stops mid-page when the caller aborts and does not report the walk complete", async () => {
    const { catalog, calls } = setup({
      typesenseCollectionIds: {
        collections: page([
          { id: "gid://shopify/Collection/501", sortOrder: "MANUAL" },
          { id: "gid://shopify/Collection/502", sortOrder: "MANUAL" },
        ]),
      },
    });
    const controller = new AbortController();
    const seen: Array<string> = [];
    const result = await catalog.collectionIds(
      null,
      (id) => {
        seen.push(id);
        controller.abort();
      },
      controller.signal,
    );
    expect(result.isErr() && result.error.message).toBe("aborted");
    expect(seen).toEqual(["501"]);
    expect(calls("typesenseCollectionIds").map((c) => c.signal)).toEqual([controller.signal]);
  });

  it("finds the products of inventory items in batches, pages an item's variants and skips a deleted item", async () => {
    const { catalog, calls } = setup(
      {
        typesenseInventoryItemProducts: nodesFor(
          new Map([
            [inventoryItem(1), owners([10])],
            [inventoryItem(2), owners([20], "v1")],
            [inventoryItem(3), owners([10])],
          ]),
        ),
        typesenseInventoryItemVariants: byCursor({
          v1: { inventoryItem: owners([21], "v2") },
          v2: { inventoryItem: owners([22]) },
        }),
      },
      2,
    );
    const products = await catalog.inventoryItemProducts(["1", "2", "3", "4"]);
    expect(products.isOk() && products.value).toEqual(["10", "20", "21", "22"]);
    expect(calls("typesenseInventoryItemProducts").map((c) => c.variables.ids)).toEqual([
      [inventoryItem(1), inventoryItem(2)],
      [inventoryItem(3), inventoryItem(4)],
    ]);
    expect(calls("typesenseInventoryItemVariants").map((c) => [c.variables.id, c.variables.after])).toEqual([
      [inventoryItem(2), "v1"],
      [inventoryItem(2), "v2"],
    ]);
  });

  it("finds a product id by its handle, null for an unknown handle", async () => {
    const { catalog, calls } = setup({
      typesenseProductByHandle: (variables: Record<string, unknown>) => ({
        productByIdentifier: variables.handle === "red-shirt" ? productGid(9) : null,
      }),
    });
    const found = await catalog.productIdByHandle("red-shirt");
    expect(found.isOk() && found.value).toBe("9");
    const missing = await catalog.productIdByHandle("blue-shirt");
    expect(missing.isOk() && missing.value).toBeNull();
    expect(calls("typesenseProductByHandle").map((c) => c.variables)).toEqual([
      { handle: "red-shirt" },
      { handle: "blue-shirt" },
    ]);
  });

  it("sends nothing for a signal that already aborted", async () => {
    let answered = 0;
    const { catalog } = setup({
      typesenseCollectionProducts: () => {
        answered += 1;
        return { collection: null };
      },
    });
    const result = await catalog.collectionMembers("501", AbortSignal.abort());
    expect(result.isErr() && result.error.message).toBe("aborted");
    expect(answered).toBe(0);
  });
});
