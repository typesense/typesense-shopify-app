import { describe, expect, it } from "vitest";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { articlesSchema, collectionsSchema, pagesSchema } from "@server/sync/schema/content";
import { schemaHash } from "@server/sync/schema/hash";
import { productsSchema, titleField } from "@server/sync/schema/products";

const settings = defaultIndexSettings;

describe("products schema", () => {
  it("declares the contract fields with recently_ordered_count as the default sort", () => {
    const schema = productsSchema("s1_products__1", settings, { primaryLocale: "en" });
    const names = schema.fields?.map((f) => f.name) ?? [];
    expect(schema.default_sorting_field).toBe("recently_ordered_count");
    expect(schema.enable_nested_fields).toBe(true);
    for (const name of [
      "named_tags.*",
      "meta.*",
      "options.*",
      "locations_inventory.*",
      "market_pricing.*",
      "_bp.*",
      "clids",
      "collection_positions.*",
      "popularity",
      "fbt_ids",
    ]) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain("embedding");
    const byName = Object.fromEntries((schema.fields ?? []).map((f) => [f.name, f]));
    expect(byName.recently_ordered_count).toEqual({ name: "recently_ordered_count", type: "int32" });
    expect(byName.product_id?.facet).toBe(true);
    expect(byName.vendor?.sort).toBe(true);
    expect(byName.title).toMatchObject({ sort: true, stem: true, locale: "en" });
  });

  it("gives each kind of named tag a fixed type on products and articles", () => {
    for (const schema of [
      productsSchema("p", settings, { primaryLocale: "en" }),
      articlesSchema("a", { primaryLocale: "en" }),
    ]) {
      const fields = new Map(schema.fields?.map((f) => [f.name, f]));
      const named = { facet: true, optional: true };
      expect(fields.get("named_tags.*")).toEqual({ name: "named_tags.*", type: "string", ...named });
      expect(fields.get("named_numbers.*")).toEqual({ name: "named_numbers.*", type: "float", ...named });
      expect(fields.get("named_booleans.*")).toEqual({ name: "named_booleans.*", type: "bool", ...named });
    }
  });

  // every product carries it, a filter on a missing value would drop the product from search
  it("declares seo_hidden as a required boolean the storefront can filter on", () => {
    const fields = new Map(productsSchema("p", settings, { primaryLocale: "en" }).fields?.map((f) => [f.name, f]));
    expect(fields.get("seo_hidden")).toEqual({ name: "seo_hidden", type: "bool" });
  });

  // a product the ranking does not list has no value, which a numeric sort puts last
  it("declares best_selling_rank as an optional integer", () => {
    const fields = new Map(productsSchema("p", settings, { primaryLocale: "en" }).fields?.map((f) => [f.name, f]));
    expect(fields.get("best_selling_rank")).toEqual({ name: "best_selling_rank", type: "int32", optional: true });
  });

  // typesense tests a key against every pattern with std::regex_match and keeps the first match in hash order
  it("declares no pattern that also matches another pattern's keys", () => {
    for (const schema of [
      productsSchema("p", settings, { primaryLocale: "en" }),
      articlesSchema("a", { primaryLocale: "en" }),
    ]) {
      const patterns = (schema.fields ?? []).map((f) => f.name).filter((name) => name.includes(".*"));
      for (const pattern of patterns) {
        for (const key of [pattern.replace(".*", ""), pattern.replace(".*", ".key")]) {
          expect(patterns.filter((p) => new RegExp(`^(?:${p})$`).test(key))).toEqual([pattern]);
        }
      }
    }
  });

  it("stems only languages typesense has a stemmer for", () => {
    expect(titleField({ primaryLocale: "pt-BR" })).toMatchObject({ locale: "pt", stem: true });
    expect(titleField({ primaryLocale: "ja" })).toEqual({ name: "title", type: "string", sort: true, locale: "ja" });
    for (const locale of ["hy", "eo", "et", "pl"]) {
      expect(titleField({ primaryLocale: locale })).toMatchObject({ locale, stem: true });
    }
    expect(titleField({ primaryLocale: "fa" })).not.toHaveProperty("stem");
    expect(titleField({ primaryLocale: "cs" })).not.toHaveProperty("stem");
  });

  it("maps shopify languages to the codes typesense accepts", () => {
    expect(titleField({ primaryLocale: "nb" })).toMatchObject({ locale: "no", stem: true });
    expect(titleField({ primaryLocale: "nn" })).toMatchObject({ locale: "no", stem: true });
    expect(titleField({ primaryLocale: "ckb" })).toEqual({ name: "title", type: "string", sort: true, locale: "ku" });
    expect(titleField({ primaryLocale: "fil" })).toEqual({ name: "title", type: "string", sort: true, locale: "tl" });
    expect(titleField({ primaryLocale: "zh-TW" })).toMatchObject({ locale: "zh" });
    expect(titleField({ primaryLocale: "" })).toMatchObject({ locale: "en", stem: true });
  });

  it("leaves out a locale typesense would reject", () => {
    expect(titleField({ primaryLocale: "haw" })).toEqual({ name: "title", type: "string", sort: true });
  });

  it("hashes independently of the physical name and field order", () => {
    const a = productsSchema("s1_products__1", settings, { primaryLocale: "en" });
    const b = productsSchema("s1_products__2", settings, { primaryLocale: "en" });
    const shuffled = { ...b, fields: (b.fields ?? []).toReversed() };
    expect(schemaHash(a)).toBe(schemaHash(shuffled));
    expect(schemaHash(a)).not.toBe(schemaHash(productsSchema("x", settings, { primaryLocale: "fr" })));
  });

  it("does not depend on settings that only change documents", () => {
    const base = schemaHash(productsSchema("x", settings, { primaryLocale: "en" }));
    const other = schemaHash(
      productsSchema("x", { ...settings, namedTags: true, collections: false }, { primaryLocale: "en" }),
    );
    expect(other).toBe(base);
  });

  it("generates the collections schema with nested fields enabled", () => {
    const schema = collectionsSchema("c", { primaryLocale: "en" });
    expect(schema.enable_nested_fields).toBe(true);
    expect(schema.fields?.[0]).toEqual({ name: "id", type: "string" });
  });

  it("declares the article fields the builder writes, nested blog fields included", () => {
    const schema = articlesSchema("a", { primaryLocale: "de" });
    expect(schema.enable_nested_fields).toBe(true);
    const fields = new Map(schema.fields?.map((f) => [f.name, f]));
    expect(fields.get("title")).toMatchObject({ locale: "de", stem: true });
    expect(fields.get("blog.id")).toMatchObject({ type: "string", facet: true });
    expect(fields.get("author.name")).toMatchObject({ optional: true, facet: true });
    expect(fields.get("updated_at")).toEqual({ name: "updated_at", type: "int64" });
    expect(fields.get("blog.updated_at")).toMatchObject({ optional: true });
  });

  it("declares no page author, the admin api has none", () => {
    const names = pagesSchema("p", { primaryLocale: "en" }).fields?.map((f) => f.name);
    expect(names).toContain("published_at");
    expect(names).not.toContain("author");
  });
});
