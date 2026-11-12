import { readFileSync } from "node:fs";
import { assert, describe, expect, it } from "vitest";
import { z } from "zod";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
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
} from "@server/shopify/normalize";
import { namedTagFields, parseNamedTag } from "@server/sync/build/namedTags";
import { buildProductDocuments, type ProductDocument, visibilityProblems } from "@server/sync/build/products";

const BulkLineIds = z.looseObject({ id: z.string().optional(), __parentId: z.string().optional() });

const raw = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/products/${name}.json`, import.meta.url), "utf8"));

const normalized = (name: string) => normalizeProduct(rawFromRefetch(RefetchProduct.parse(raw(name))));

const fixture = (name: string) => withBestSellingRank(normalized(name), null);

const withSeoHidden = (value: string) =>
  withBestSellingRank(
    normalizeProduct(
      rawFromRefetch(RefetchProduct.parse(Object.assign({}, raw("multi-variant"), { seoHidden: { value } }))),
    ),
    null,
  );

const settings = (overrides: Partial<IndexSettings> = {}): IndexSettings => ({
  ...defaultIndexSettings,
  ...overrides,
});

const ctx = { shopCurrency: "USD", primaryLocale: "en", now: Date.parse("2026-09-25T12:00:00Z") };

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

  it("builds hierarchical category levels", () => {
    const [doc] = buildProductDocuments(fixture("taxonomy-three-levels"), settings(), ctx);
    expect(doc?.category).toEqual({
      lvl0: "Sporting Goods",
      lvl1: "Sporting Goods > Outdoor Recreation",
      lvl2: "Sporting Goods > Outdoor Recreation > Winter Sports",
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

describe("producers", () => {
  it("bulk lines and the nodes refetch yield the same input", () => {
    const lines: Array<BulkLine> = readFileSync(
      new URL("../fixtures/products/multi-variant.bulk.jsonl", import.meta.url),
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
    const fromBulk = normalizeProduct(
      rawFromBulk(
        parent,
        lines.filter((l) => l !== parent),
      ).unwrap(),
    );
    expect(fromBulk).toEqual(normalized("multi-variant"));
  });

  it("keeps the same number of images whatever the producer returns", () => {
    const node = RefetchProduct.parse(raw("multi-variant"));
    const many = Array.from({ length: MAX_IMAGES + 5 }, (_, i) => ({
      id: `gid://shopify/MediaImage/${9000 + i}`,
      image: { url: `https://cdn.example.com/${i}.jpg`, altText: null },
    }));
    const input = normalizeProduct(rawFromRefetch({ ...node, media: { nodes: many } }));
    expect(input.images).toHaveLength(MAX_IMAGES);
  });

  it("appends paged variants and collections to the first page", () => {
    const node = RefetchProduct.parse(raw("multi-variant"));
    const input = normalizeProduct(
      rawFromRefetch(node, { collections: [{ id: "gid://shopify/Collection/999", handle: "extra" }] }),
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
      rawFromRefetch({ ...node, media: { nodes: [{ id: "gid://shopify/Model3d/77" }, ...node.media.nodes] } }),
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
