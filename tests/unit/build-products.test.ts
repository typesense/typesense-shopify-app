import { readFileSync } from "node:fs";
import { assert, describe, expect, it } from "vitest";
import { z } from "zod";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import type { MetafieldDefinition } from "@server/domain/metafields";
import { DecodeFailed } from "@server/lib/errors";
import {
  MAX_IMAGES,
  RefetchProduct,
  normalizeProduct,
  rawFromBulk,
  rawFromRefetch,
  refetchedProduct,
  withBestSellingRank,
  withCollectionPositions,
  type BulkLine,
  metafieldSelection,
  type MetaobjectInput,
  type ProductInput,
} from "@server/shopify/normalize";
import { namedTagFields, parseNamedTag } from "@server/sync/build/namedTags";
import { referencedMetaobjects } from "@server/sync/build/metafields";
import { buildProductDocuments, type ProductDocument, visibilityProblems } from "@server/sync/build/products";

const BulkLineIds = z.looseObject({ id: z.string().optional(), __parentId: z.string().optional() });

const raw = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/products/${name}.json`, import.meta.url), "utf8"));

const normalized = (name: string) =>
  normalizeProduct(rawFromRefetch(RefetchProduct.parse(raw(name)), metafieldSelection([])).unwrap());

const fixture = (name: string) => withBestSellingRank(normalized(name), null);

const withSeoHidden = (value: string) =>
  withBestSellingRank(
    normalizeProduct(
      rawFromRefetch(
        RefetchProduct.parse(Object.assign({}, raw("multi-variant"), { seoHidden: { value } })),
        metafieldSelection([]),
      ).unwrap(),
    ),
    null,
  );

const Stocked = z.looseObject({
  variants: z.looseObject({
    nodes: z.array(z.looseObject({ title: z.string(), inventoryItem: z.looseObject({}) })),
  }),
});

// a fixture whose tracked variants have stock only where sellable is true
const withStock = (name: string, sellable: (title: string) => boolean) => {
  const product = Stocked.parse(structuredClone(raw(name)));
  for (const variant of product.variants.nodes) {
    variant.inventoryQuantity = sellable(variant.title) ? 4 : 0;
    variant.inventoryPolicy = "DENY";
    variant.inventoryItem.tracked = true;
  }
  return withBestSellingRank(
    normalizeProduct(rawFromRefetch(RefetchProduct.parse(product), metafieldSelection([])).unwrap()),
    null,
  );
};

const settings = (overrides: Partial<IndexSettings> = {}): IndexSettings => ({
  ...defaultIndexSettings,
  ...overrides,
});

const ctx = {
  shopCurrency: "USD",
  primaryLocale: "en",
  now: Date.parse("2026-09-25T12:00:00Z"),
  metafields: [],
  metaobjects: new Map(),
};

describe("product documents", () => {
  it("builds one document per variant", () => {
    const docs = buildProductDocuments(fixture("multi-variant"), settings(), ctx);
    expect(docs.map((d) => d.id)).toEqual(["2001", "2002", "2003", "2004"]);
    expect(docs).toMatchSnapshot();
  });

  it("builds a single default variant without a variant title or options", () => {
    const docs = buildProductDocuments(fixture("single-default-variant"), settings(), ctx);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.variant_title).toBeNull();
    expect(docs[0]?.options).toEqual({});
    expect(docs[0]?.option_names).toEqual([]);
    expect(docs[0]?.sku).toBeUndefined();
    expect(docs[0]?.price_range).toBe("25:50");
    expect(docs[0]).toMatchSnapshot();
  });

  it("drops hidden variants and recomputes the aggregates", () => {
    const docs = buildProductDocuments(fixture("hidden-variant"), settings(), ctx);
    expect(docs.map((d) => d.id)).toEqual(["2001", "2003", "2004"]);
    expect(docs[0]?.variants_count).toBe(3);
    expect(docs[0]?.variants_inventory_count).toBe(1);
  });

  it("parses every named tag syntax when enabled", () => {
    const docs = buildProductDocuments(fixture("named-tags"), settings({ namedTags: true }), ctx);
    const bySize = Object.fromEntries(docs.map((d) => [d.variant_title, d]));
    expect(bySize["Black / S"]?.tags).toEqual(["outdoor", "broken:number:abc"]);
    expect(bySize["Black / S"]?.named_tags).toEqual({
      author: "Isaac Asimov",
      alternative_name: "Me, Myself and I",
      long_name: "Small",
      family: "dark-ish",
    });
    expect(bySize["Black / S"]?.named_numbers).toEqual({ age: 34, alternative_price: 199.9 });
    expect(bySize["Black / S"]?.named_booleans).toEqual({ suitable_for_children: true });
    expect(bySize["Black / S"]?.named_tags_names).toEqual([
      "author",
      "suitable_for_children",
      "age",
      "alternative_price",
      "alternative_name",
      "long_name",
      "family",
    ]);
    expect(bySize["Blue / S"]?.named_tags).toMatchObject({ long_name: "Small", family: "dark-ish" });
    expect(bySize["Blue / S"]?.named_numbers).toEqual({ age: 34, alternative_price: 199.9, original_price: 19.9 });
    expect(bySize["Blue / M"]?.named_tags).not.toHaveProperty("long_name");
    expect(bySize["Blue / M"]?.named_tags_names).toContain("family");
    expect(docs).toMatchSnapshot();
  });

  it("gives a key tagged with two kinds only the last matching tag's value", () => {
    const product = { ...fixture("named-tags"), tags: ["weight:heavy", "[size:S]weight:number:2.5"] };
    const docs = buildProductDocuments(product, settings({ namedTags: true }), ctx);
    const pick = ({ named_tags, named_numbers, named_booleans, named_tags_names }: (typeof docs)[number]) => ({
      named_tags,
      named_numbers,
      named_booleans,
      named_tags_names,
    });
    const bySize = Object.fromEntries(docs.map((d) => [d.variant_title, pick(d)]));
    expect(bySize["Black / S"]).toEqual({
      named_tags: {},
      named_numbers: { weight: 2.5 },
      named_booleans: {},
      named_tags_names: ["weight"],
    });
    expect(bySize["Black / M"]).toEqual({
      named_tags: { weight: "heavy" },
      named_numbers: {},
      named_booleans: {},
      named_tags_names: ["weight"],
    });
  });

  it("indexes a named tag key that is an object prototype name like any other key", () => {
    const product = { ...fixture("named-tags"), tags: ["__proto__:x", "constructor:number:2"] };
    const [doc] = buildProductDocuments(product, settings({ namedTags: true }), ctx);
    expect(Object.entries(doc?.named_tags ?? {})).toEqual([["__proto__", "x"]]);
    expect(Object.entries(doc?.named_numbers ?? {})).toEqual([["constructor", 2]]);
    expect(doc?.named_tags_names).toEqual(["__proto__", "constructor"]);
  });

  it("types a document as carrying every named tag field or none", () => {
    const [doc] = buildProductDocuments(fixture("multi-variant"), settings(), ctx);
    assert(doc !== undefined);
    const all: ProductDocument = { ...doc, ...namedTagFields([], []) };
    // @ts-expect-error named numbers without the other named tag fields
    const some: ProductDocument = { ...doc, named_numbers: { weight: 1 } };
    expect([all, some]).toHaveLength(2);
  });

  it("keeps named tags as plain tags when disabled", () => {
    const docs = buildProductDocuments(fixture("named-tags"), settings(), ctx);
    expect(docs[0]?.tags).toContain("author:Isaac Asimov");
    for (const field of ["named_tags", "named_numbers", "named_booleans", "named_tags_names"]) {
      expect(docs[0]).not.toHaveProperty(field);
    }
  });

  it.each(["ignore-tag", "draft", "unpublished", "future-publish", "hidden-product", "gift-card"])(
    "skips %s products",
    (name) => {
      expect(buildProductDocuments(fixture(name), settings(), ctx)).toEqual([]);
    },
  );

  // search & discovery's category filter carries the taxonomy id without its gid prefix
  it("builds hierarchical category levels with the category's taxonomy id and name", () => {
    const [doc] = buildProductDocuments(fixture("taxonomy-three-levels"), settings(), ctx);
    expect(doc?.category).toEqual({
      lvl0: "Sporting Goods",
      lvl1: "Sporting Goods > Outdoor Recreation",
      lvl2: "Sporting Goods > Outdoor Recreation > Winter Sports",
      id: "sg-4-17",
      name: "Winter Sports",
    });
  });

  it("adds positions only for manual collections", () => {
    const input = withCollectionPositions(fixture("manual-collection-positions"), new Map([["501", 3]]));
    const [doc] = buildProductDocuments(input, settings(), ctx);
    expect(doc?.collections).toEqual(["winter", "sale"]);
    expect(doc?.collection_ids).toEqual(["501", "502"]);
    expect(doc?.collection_positions).toEqual({ "501": 3 });
  });

  it("gives every variant the product's best-selling rank, and none to a product the ranking does not list", () => {
    const ranked = buildProductDocuments(withBestSellingRank(fixture("multi-variant"), 7), settings(), ctx);
    expect(ranked.map((d) => d.best_selling_rank)).toEqual([7, 7, 7, 7]);
    const unranked = buildProductDocuments(fixture("multi-variant"), settings(), ctx);
    expect(unranked.every((d) => !("best_selling_rank" in d))).toBe(true);
  });

  // a product created on 2026-09-01 whose variants all came later, the last a month after the others
  it("dates every variant with its product's creation as well as its own", () => {
    const product = z
      .looseObject({ variants: z.looseObject({ nodes: z.array(z.looseObject({})) }) })
      .parse(structuredClone(raw("multi-variant")));
    for (const [i, variant] of product.variants.nodes.entries()) {
      variant.createdAt = i === product.variants.nodes.length - 1 ? "2026-10-15T09:30:00Z" : "2026-09-03T10:00:00Z";
    }
    const input = normalizeProduct(rawFromRefetch(RefetchProduct.parse(product), metafieldSelection([])).unwrap());
    const docs = buildProductDocuments(withBestSellingRank(input, null), settings(), ctx);
    expect(docs.map((d) => d.product_created_at)).toEqual([1788249600, 1788249600, 1788249600, 1788249600]);
    expect(docs.map((d) => d.created_at)).toEqual([1788429600, 1788429600, 1788429600, 1792056600]);
  });

  // shopify counts a product as sold out only when none of its variants can be sold, checked on the dev store on
  // 2026-11-13
  it("tells every variant whether any variant of its product can be sold", () => {
    const partly = buildProductDocuments(fixture("multi-variant"), settings(), ctx);
    expect(partly.map((d) => [d.inventory_available, d.product_available])).toEqual([
      [true, true],
      [false, true],
      [true, true],
      [true, true],
    ]);
    const soldOut = buildProductDocuments(
      withStock("multi-variant", () => false),
      settings(),
      ctx,
    );
    expect(soldOut.map((d) => [d.inventory_available, d.product_available])).toEqual([
      [false, false],
      [false, false],
      [false, false],
      [false, false],
    ]);
  });

  // shopify's product page still sells a variant the index leaves out
  it("counts a product sold out when only a hidden variant can be sold", () => {
    const docs = buildProductDocuments(
      withStock("hidden-variant", (title) => title.includes("[hidden]")),
      settings(),
      ctx,
    );
    expect(docs.map((d) => [d.id, d.inventory_available, d.product_available])).toEqual([
      ["2001", false, false],
      ["2003", false, false],
      ["2004", false, false],
    ]);
  });

  it("leaves collection fields out when collections are off", () => {
    const [doc] = buildProductDocuments(fixture("multi-variant"), settings({ collections: false }), ctx);
    expect(doc).not.toHaveProperty("collections");
    expect(doc).not.toHaveProperty("collection_ids");
    expect(doc).not.toHaveProperty("collection_positions");
  });

  it("derives inventory availability, prices and weights", () => {
    const docs = buildProductDocuments(fixture("multi-variant"), settings(), ctx);
    expect(docs.map((d) => d.inventory_available)).toEqual([true, false, true, true]);
    expect(docs[0]).toMatchObject({
      price: 120,
      compare_at_price: 150,
      price_ratio: 1.25,
      grams: 1500,
      weight: "1.5 kg",
    });
    expect(docs[3]).toMatchObject({ grams: 340, weight: "12 oz", inventory_quantity: -2 });
    expect(docs.every((d) => d.price_range === "75:100")).toBe(true);
    expect(docs[0]?.image).toBe("https://cdn.example.com/black.jpg");
    expect(docs[1]?.image).toBe("https://cdn.example.com/jacket.jpg");
    expect(docs[0]?.body_html_safe).toBe("Warm & dry jacket. Waterproof Breathable shell");
    expect(docs[0]?.recently_ordered_count).toBe(0);
    expect(docs[0]?.popularity).toBe(0);
    expect(docs[0]).not.toHaveProperty("fbt_ids");
  });
});

const bulkRaw = (name: string, selection = metafieldSelection([])) => {
  const lines: Array<BulkLine> = readFileSync(
    new URL(`../fixtures/products/${name}.bulk.jsonl`, import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => {
      const data = BulkLineIds.parse(JSON.parse(line));
      return { id: data.id ?? null, parentId: data.__parentId ?? null, data };
    });
  const parent = lines.find((l) => l.parentId === null);
  assert(parent !== undefined);
  return rawFromBulk(
    parent,
    lines.filter((l) => l !== parent),
    selection,
  );
};

describe("producers", () => {
  it("bulk lines and the nodes refetch yield the same input", () => {
    expect(normalizeProduct(bulkRaw("multi-variant").unwrap())).toEqual(normalized("multi-variant"));
  });

  it("reads the metafields and linked options each producer selects", () => {
    const selection = metafieldSelection([
      definition("custom.material", "single_line_text_field"),
      definition("custom.finish", "single_line_text_field", { ownerType: "PRODUCTVARIANT" }),
      definition("shopify.color-pattern", "list.metaobject_reference", { metaobjectType: "shopify--color-pattern" }),
    ]);
    const fromRefetch = normalizeProduct(rawFromRefetch(RefetchProduct.parse(raw("metafields")), selection).unwrap());
    const fromBulk = normalizeProduct(bulkRaw("metafields", selection).unwrap());
    for (const input of [fromRefetch, fromBulk]) {
      expect(input.metafields).toEqual([
        { namespace: "custom", key: "material", value: "Cotton" },
        {
          namespace: "shopify",
          key: "color-pattern",
          value: '["gid://shopify/Metaobject/31","gid://shopify/Metaobject/32"]',
        },
      ]);
      expect(input.variants.map((v) => v.metafields)).toEqual([
        [{ namespace: "custom", key: "finish", value: "Matte" }],
        [],
        [],
        [],
      ]);
      expect(input.options.map((o) => o.linkedMetafield)).toEqual([
        { namespace: "shopify", key: "color-pattern" },
        null,
      ]);
      expect(input.variants.map((v) => v.selectedOptions.map((o) => o.linkedMetafieldValue))).toEqual([
        ["gid://shopify/Metaobject/31", null],
        ["gid://shopify/Metaobject/31", null],
        ["gid://shopify/Metaobject/32", null],
        ["gid://shopify/Metaobject/32", null],
      ]);
    }
  });

  it("fails on a metafield alias that is not a value", () => {
    const selection = metafieldSelection([definition("custom.material", "single_line_text_field")]);
    const node = RefetchProduct.parse(Object.assign({}, raw("multi-variant"), { mf0: { value: 12 } }));
    const read = rawFromRefetch(node, selection);
    expect(read.isErr() && read.error).toBeInstanceOf(DecodeFailed);
  });

  it("keeps the same number of images whatever the producer returns", () => {
    const node = RefetchProduct.parse(raw("multi-variant"));
    const many = Array.from({ length: MAX_IMAGES + 5 }, (_, i) => ({
      id: `gid://shopify/MediaImage/${9000 + i}`,
      image: { url: `https://cdn.example.com/${i}.jpg`, altText: null },
    }));
    const input = normalizeProduct(
      rawFromRefetch({ ...node, media: { nodes: many } }, metafieldSelection([])).unwrap(),
    );
    expect(input.images).toHaveLength(MAX_IMAGES);
  });

  it("appends paged variants and collections to the first page", () => {
    const node = RefetchProduct.parse(raw("multi-variant"));
    const input = normalizeProduct(
      rawFromRefetch(node, metafieldSelection([]), {
        collections: [{ id: "gid://shopify/Collection/999", handle: "extra" }],
      }).unwrap(),
    );
    expect(input.collections.map((c) => c.id)).toEqual(["501", "502", "999"]);
  });
});

describe("refetched nodes", () => {
  it("treats deleted ids and nodes of another type as missing", () => {
    expect(refetchedProduct(null).unwrap()).toBeNull();
    expect(refetchedProduct({}).unwrap()).toBeNull();
  });

  it("fails on a malformed product instead of reporting it missing", () => {
    const broken = { ...RefetchProduct.parse(raw("multi-variant")), status: "SOMETHING_NEW" };
    const result = refetchedProduct(broken);
    expect(result.isErr() && DecodeFailed.is(result.error)).toBe(true);
    expect(result.isErr() && result.error.issues[0]).toMatch(/^status: /);
  });

  it("fails on an id that is not a shopify gid instead of throwing", () => {
    for (const broken of [
      { ...RefetchProduct.parse(raw("multi-variant")), id: "bad-id" },
      {
        ...RefetchProduct.parse(raw("multi-variant")),
        collections: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "7", handle: "x" }] },
      },
    ]) {
      const result = refetchedProduct(broken);
      expect(result.isErr() && DecodeFailed.is(result.error)).toBe(true);
    }
  });

  it("decodes media nodes whose type name has digits", () => {
    const node = RefetchProduct.parse(raw("multi-variant"));
    const input = normalizeProduct(
      rawFromRefetch(
        { ...node, media: { nodes: [{ id: "gid://shopify/Model3d/77" }, ...node.media.nodes] } },
        metafieldSelection([]),
      ).unwrap(),
    );
    expect(input.images.map((i) => i.id)).toEqual(["4001"]);
  });
});

describe("named tag values", () => {
  it("reads leading option scopes", () => {
    expect(parseNamedTag("[Color:Black][Size: S ]fit:slim")).toEqual({
      key: "fit",
      value: "slim",
      scopes: [
        { name: "Color", value: "Black" },
        { name: "Size", value: "S" },
      ],
    });
    expect(parseNamedTag("[Color:Bla:ck]fit:slim")?.scopes).toEqual([{ name: "Color", value: "Bla:ck" }]);
    expect(parseNamedTag("[:Black]fit:slim")).toEqual({ key: "[", value: "Black]fit:slim", scopes: [] });
    expect(parseNamedTag("[Color]fit:slim")).toEqual({ key: "[Color]fit", value: "slim", scopes: [] });
  });

  it("trims whitespace around values", () => {
    expect(parseNamedTag("author: Isaac Asimov ")).toEqual({ key: "author", value: "Isaac Asimov", scopes: [] });
    expect(parseNamedTag("age: number: 3")).toEqual({ key: "age", value: 3, scopes: [] });
  });
});

describe("visibility problems", () => {
  it("names every rule a product fails", () => {
    expect(visibilityProblems(fixture("multi-variant"), settings(), ctx.now)).toEqual([]);
    expect(visibilityProblems(fixture("draft"), settings(), ctx.now)).toEqual(["status is draft"]);
    expect(visibilityProblems(fixture("gift-card"), settings(), ctx.now)).toEqual(["gift cards are never indexed"]);
    expect(visibilityProblems(fixture("ignore-tag"), settings(), ctx.now)).toEqual(["has an ignore tag"]);
    expect(visibilityProblems(fixture("unpublished"), settings(), ctx.now)).toEqual([
      "not published to the Online Store",
    ]);
  });

  it("names a product whose every variant is hidden, which builds no documents", () => {
    const product = fixture("multi-variant");
    const allHidden = { ...product, variants: product.variants.map((v) => ({ ...v, title: `${v.title} [hidden]` })) };
    expect(visibilityProblems(allHidden, settings(), ctx.now)).toEqual(["every variant title contains [hidden]"]);
    expect(buildProductDocuments(allHidden, settings(), ctx)).toEqual([]);
    expect(visibilityProblems(fixture("hidden-variant"), settings(), ctx.now)).toEqual([]);
  });
});

const flags = (value: string) => buildProductDocuments(withSeoHidden(value), settings(), ctx).map((d) => d.seo_hidden);

describe("seo.hidden", () => {
  // integer 1 from the admin, decimal 1.0, both hidden by shopify's own storefront
  it.each(["1", "1.0"])("indexes every variant of a product whose seo.hidden is %j as hidden from search", (value) => {
    expect(visibilityProblems(withSeoHidden(value), settings(), ctx.now)).toEqual([]);
    expect(flags(value)).toEqual([true, true, true, true]);
  });

  // 0 shows the product again in shopify's help, 2 and boolean true were shown by shopify's storefront
  it.each(["0", "2", "true"])("indexes a product whose seo.hidden is %j as searchable", (value) => {
    expect(flags(value)).toEqual([false, false, false, false]);
  });
});

const definition = (path: string, type: string, over: Partial<MetafieldDefinition> = {}): MetafieldDefinition => {
  const [namespace = "", key = ""] = path.split(".");
  return { ownerType: "PRODUCT", namespace, key, name: key, type, metaobjectType: null, ...over };
};

const values = (byPath: Readonly<Record<string, string>>) =>
  Object.entries(byPath).map(([path, value]) => {
    const [namespace = "", key = ""] = path.split(".");
    return { namespace, key, value };
  });

// the product's values, and each variant's by variant id
const withValues = (
  input: ProductInput,
  product: Readonly<Record<string, string>>,
  variants: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): ProductInput => ({
  ...input,
  metafields: values(product),
  variants: input.variants.map((v) => ({ ...v, metafields: values(variants[v.id] ?? {}) })),
});

const metafieldCtx = (
  definitions: ReadonlyArray<MetafieldDefinition>,
  metaobjects: ReadonlyArray<MetaobjectInput> = [],
) => ({ ...ctx, metafields: definitions, metaobjects: new Map(metaobjects.map((m) => [m.id, m])) });

const metaobject = (id: number, name: string, over: Partial<MetaobjectInput> = {}): MetaobjectInput => ({
  id: `gid://shopify/Metaobject/${id}`,
  name,
  color: null,
  image: null,
  taxonomyValues: [],
  ...over,
});

const metaobjectGid = (id: number) => `gid://shopify/Metaobject/${id}`;

const taxonomyValue = (id: number, name: string) => ({ id: `gid://shopify/TaxonomyValue/${id}`, name });

describe("metafields", () => {
  it("types each value by its definition and copies the product's onto every variant", () => {
    const definitions = [
      definition("custom.material", "single_line_text_field"),
      definition("custom.care", "list.single_line_text_field"),
      definition("custom.weight", "number_integer"),
      definition("custom.width", "number_decimal"),
      definition("custom.organic", "boolean"),
      definition("custom.finish", "single_line_text_field", { ownerType: "PRODUCTVARIANT" }),
    ];
    const input = withValues(
      fixture("multi-variant"),
      {
        "custom.material": " Cotton ",
        "custom.care": '["Cold wash","Line dry"]',
        "custom.weight": "450",
        "custom.width": "10.0",
        "custom.organic": "true",
      },
      { "2001": { "custom.finish": "Matte" } },
    );
    const docs = buildProductDocuments(input, settings(), metafieldCtx(definitions));
    const product = {
      m: { custom: { material: ["Cotton"], care: ["Cold wash", "Line dry"], weight: 450, width: 10, organic: true } },
    };
    expect(docs.map((d) => d.p)).toEqual([product, product, product, product]);
    expect(docs.map((d) => d.v)).toEqual([{ m: { custom: { finish: ["Matte"] } } }, undefined, undefined, undefined]);
  });

  it("leaves out a value its definition's type does not read and keeps the others", () => {
    const definitions = [
      definition("custom.material", "single_line_text_field"),
      definition("custom.label", "single_line_text_field"),
      definition("custom.care", "list.single_line_text_field"),
      definition("custom.weight", "number_integer"),
      definition("custom.stock", "number_integer"),
      definition("custom.count", "number_integer"),
      definition("custom.width", "number_decimal"),
      definition("custom.organic", "boolean"),
    ];
    const input = withValues(fixture("multi-variant"), {
      "custom.material": "  ",
      "custom.label": "[Limited] run",
      "custom.care": "Cold wash",
      "custom.weight": "12.5",
      "custom.stock": "9007199254740993",
      "custom.count": "-3",
      "custom.width": "wide",
      "custom.organic": "yes",
    });
    const [doc] = buildProductDocuments(input, settings(), metafieldCtx(definitions));
    expect(doc?.p).toEqual({ m: { custom: { label: ["[Limited] run"], count: -3 } } });
  });

  it("keeps a namespace that is an object prototype name like any other", () => {
    const input = withValues(fixture("multi-variant"), { "__proto__.material": "Cotton" });
    const [doc] = buildProductDocuments(
      input,
      settings(),
      metafieldCtx([definition("__proto__.material", "single_line_text_field")]),
    );
    expect(JSON.parse(JSON.stringify(doc?.p))).toEqual(JSON.parse('{"m":{"__proto__":{"material":["Cotton"]}}}'));
  });

  it("ignores values without an indexed definition", () => {
    const input = withValues(fixture("multi-variant"), { "custom.material": "Cotton", "test.length": "12" });
    const definitions = [definition("test.length", "dimension")];
    const [doc] = buildProductDocuments(input, settings(), metafieldCtx(definitions));
    expect(doc).not.toHaveProperty("p");
    expect(doc).not.toHaveProperty("v");
  });

  it("gives a metaobject reference its name and swatch, and leaves out one that no longer exists", () => {
    const definitions = [
      definition("custom.fabric", "list.metaobject_reference", { metaobjectType: "fabric" }),
      definition("custom.trim", "metaobject_reference", { ownerType: "PRODUCTVARIANT", metaobjectType: "trim" }),
    ];
    const linen = metaobject(21, "Linen", { color: "#c8b99a" });
    const wool = metaobject(22, "Wool", { image: "https://cdn.example.com/wool.png" });
    const input = withValues(
      fixture("multi-variant"),
      { "custom.fabric": JSON.stringify([linen.id, "gid://shopify/Metaobject/99"]) },
      { "2001": { "custom.trim": wool.id } },
    );
    const [doc] = buildProductDocuments(input, settings(), metafieldCtx(definitions, [linen, wool]));
    expect(doc?.p).toEqual({ m: { custom: { fabric: [{ id: linen.id, name: "Linen", color: "#c8b99a" }] } } });
    expect(doc?.v).toEqual({
      m: { custom: { trim: [{ id: wool.id, name: "Wool", image: "https://cdn.example.com/wool.png" }] } },
    });
  });

  // search & discovery filters a category metafield per variant on the base values its metaobjects name
  it("gives each variant the taxonomy values of its linked option's metaobject", () => {
    const colorPattern = definition("shopify.color-pattern", "list.metaobject_reference", {
      metaobjectType: "shopify--color-pattern",
    });
    const black = metaobject(31, "Black", { taxonomyValues: [taxonomyValue(1, "Black")] });
    const sky = metaobject(32, "Sky", { taxonomyValues: [taxonomyValue(2, "Blue")] });
    const base = withValues(fixture("multi-variant"), { "shopify.color-pattern": JSON.stringify([black.id, sky.id]) });
    const linkedTo: Readonly<Record<string, string>> = { Black: black.id, Blue: sky.id };
    const input: ProductInput = {
      ...base,
      options: base.options.map((o) => ({
        ...o,
        linkedMetafield: o.name === "Color" ? { namespace: "shopify", key: "color-pattern" } : null,
      })),
      variants: base.variants.map((v) => ({
        ...v,
        selectedOptions: v.selectedOptions.map((o) => ({
          ...o,
          linkedMetafieldValue: o.name === "Color" ? (linkedTo[o.value] ?? null) : null,
        })),
      })),
    };
    const docs = buildProductDocuments(input, settings(), metafieldCtx([colorPattern], [black, sky]));
    const blackValues = { t: { shopify: { "color-pattern": [taxonomyValue(1, "Black")] } } };
    const blueValues = { t: { shopify: { "color-pattern": [taxonomyValue(2, "Blue")] } } };
    expect(docs.map((d) => d.v)).toEqual([blackValues, blackValues, blueValues, blueValues]);
    expect(docs.every((d) => !("p" in d))).toBe(true);
  });

  it("gives a variant of a linked option with no linked value no taxonomy values", () => {
    const colorPattern = definition("shopify.color-pattern", "list.metaobject_reference", {
      metaobjectType: "shopify--color-pattern",
    });
    const black = metaobject(31, "Black", { taxonomyValues: [taxonomyValue(1, "Black")] });
    const base = withValues(fixture("multi-variant"), { "shopify.color-pattern": JSON.stringify([black.id]) });
    const input: ProductInput = {
      ...base,
      options: base.options.map((o) => ({
        ...o,
        linkedMetafield: o.name === "Color" ? { namespace: "shopify", key: "color-pattern" } : null,
      })),
      variants: base.variants.map((v) => ({
        ...v,
        selectedOptions: v.selectedOptions.map((o) => ({
          ...o,
          linkedMetafieldValue: o.name === "Color" && o.value === "Black" ? black.id : null,
        })),
      })),
    };
    const docs = buildProductDocuments(input, settings(), metafieldCtx([colorPattern], [black]));
    const blackValues = { t: { shopify: { "color-pattern": [taxonomyValue(1, "Black")] } } };
    expect(docs.map((d) => d.v)).toEqual([blackValues, blackValues, undefined, undefined]);
  });

  it("names the metaobjects of the reference metafields and of the linked option values for the build to read", () => {
    const definitions = [
      definition("custom.fabric", "list.metaobject_reference", { metaobjectType: "fabric" }),
      definition("custom.trim", "metaobject_reference", { ownerType: "PRODUCTVARIANT", metaobjectType: "trim" }),
      definition("shopify.color-pattern", "list.metaobject_reference", { metaobjectType: "shopify--color-pattern" }),
      definition("custom.material", "single_line_text_field"),
    ];
    const base = withValues(
      fixture("multi-variant"),
      {
        "custom.fabric": JSON.stringify([metaobjectGid(21)]),
        "shopify.color-pattern": JSON.stringify([metaobjectGid(31)]),
        "custom.material": "gid://shopify/Metaobject/99",
      },
      { "2001": { "custom.trim": metaobjectGid(41) } },
    );
    // the blue variants' value is missing from the product's own list
    const input: ProductInput = {
      ...base,
      options: base.options.map((o) => ({
        ...o,
        linkedMetafield: o.name === "Color" ? { namespace: "shopify", key: "color-pattern" } : null,
      })),
      variants: base.variants.map((v) => ({
        ...v,
        selectedOptions: v.selectedOptions.map((o) => ({
          ...o,
          linkedMetafieldValue: o.name === "Color" ? metaobjectGid(o.value === "Black" ? 31 : 32) : null,
        })),
      })),
    };
    expect(referencedMetaobjects(input, definitions).toSorted()).toEqual([
      metaobjectGid(21),
      metaobjectGid(31),
      metaobjectGid(32),
      metaobjectGid(41),
    ]);
  });

  it("gives every variant the taxonomy values of the product's whole list when no option is linked", () => {
    const colorPattern = definition("shopify.color-pattern", "list.metaobject_reference", {
      metaobjectType: "shopify--color-pattern",
    });
    const black = metaobject(31, "Black", { taxonomyValues: [taxonomyValue(1, "Black")] });
    const sky = metaobject(32, "Sky", { taxonomyValues: [taxonomyValue(2, "Blue")] });
    const midnight = metaobject(33, "Midnight", { taxonomyValues: [taxonomyValue(2, "Blue")] });
    const input = withValues(fixture("multi-variant"), {
      "shopify.color-pattern": JSON.stringify([black.id, sky.id, midnight.id]),
    });
    const docs = buildProductDocuments(input, settings(), metafieldCtx([colorPattern], [black, sky, midnight]));
    const whole = { t: { shopify: { "color-pattern": [taxonomyValue(1, "Black"), taxonomyValue(2, "Blue")] } } };
    expect(docs.map((d) => d.v)).toEqual([whole, whole, whole, whole]);
  });
});
