import { describe, expect, it } from "vitest";
import * as naming from "@server/typesense/naming";

describe("naming", () => {
  it("derives the default namespace from the shop id", () => {
    expect(naming.defaultNamespace("12345678")).toBe("s12345678");
  });

  it("validates namespaces against the frozen pattern", () => {
    expect(naming.isValidNamespace("s12345678")).toBe(true);
    expect(naming.isValidNamespace("shop")).toBe(true);
    expect(naming.isValidNamespace("1shop")).toBe(false);
    expect(naming.isValidNamespace("Shop")).toBe(false);
    expect(naming.isValidNamespace("a".repeat(25))).toBe(false);
    expect(naming.isValidNamespace("a".repeat(24))).toBe(true);
  });

  it("builds alias and physical names with the reserved separator", () => {
    expect(naming.resourceName("s1", "products")).toBe("s1_products");
    expect(naming.physicalName("s1_products", "1700000000000")).toBe("s1_products__1700000000000");
    expect(naming.parsePhysicalName("s1_products__1700000000000")).toEqual({
      alias: "s1_products",
      buildId: "1700000000000",
    });
    expect(naming.parsePhysicalName("s1_products")).toBeNull();
    expect(naming.isPhysicalOf("s1_products__5", "s1_products")).toBe(true);
    expect(naming.isPhysicalOf("s1_products_m1_en__5", "s1_products")).toBe(false);
  });

  it("lowercases and normalizes market locales", () => {
    expect(naming.productsMarketAlias("s1", "77", "en-GB")).toBe("s1_products_m77_en_gb");
  });

  it("names every per shop resource", () => {
    expect(naming.resourceName("s1", "collections")).toBe("s1_collections");
    expect(naming.resourceName("s1", "articles")).toBe("s1_articles");
    expect(naming.resourceName("s1", "pages")).toBe("s1_pages");
    expect(naming.resourceName("s1", "queries")).toBe("s1_queries");
    expect(naming.resourceName("s1", "nohits")).toBe("s1_nohits");
    expect(naming.resourceName("s1", "search")).toBe("s1_search");
    expect(naming.resourceName("s1", "autocomplete")).toBe("s1_autocomplete");
    expect(naming.resourceName("s1", "search_a")).toBe("s1_search_a");
    expect(naming.resourceName("s1", "search_b")).toBe("s1_search_b");
    expect(naming.resourceName("s1", "synonyms")).toBe("s1_synonyms");
    expect(naming.resourceName("s1", "stopwords")).toBe("s1_stopwords");
    expect(naming.resourceName("s1", "curation")).toBe("s1_curation");
    expect(naming.ANALYTICS_RULES.map((rule) => naming.resourceName("s1", rule))).toEqual([
      "s1_popular_queries",
      "s1_nohits_queries",
      "s1_clicks",
      "s1_conversions",
      "s1_log",
    ]);
  });

  it("describes keys and the collections they reach", () => {
    expect(naming.searchKeyDescription("s42")).toBe("typesense-shopify:s42:search");
    expect(naming.adminKeyCollectionsPattern("s42")).toBe("^s42_.*");
    const search = new RegExp(naming.searchKeyCollectionsPattern("s42"));
    for (const name of [
      "s42_products",
      "s42_products__1700000000000",
      "s42_collections",
      "s42_articles",
      "s42_pages",
      "s42_queries",
    ]) {
      expect(search.test(name)).toBe(true);
    }
    for (const name of ["s42_meta", "s42_nohits", "s420_products", "s42_products_x", "s4_products"]) {
      expect(search.test(name)).toBe(false);
    }
    expect(naming.resourceName("s42", "meta")).toBe("s42_meta");
    expect(naming.belongsToShop("s42_products", "s42")).toBe(true);
    expect(naming.belongsToShop("s420_products", "s42")).toBe(false);
  });
});

describe("admin key access", () => {
  const both = ["products", "collections"] as const;

  it("accepts the recommended key and a wildcard key", () => {
    for (const key of [
      { actions: naming.ADMIN_KEY_ACTIONS, collections: ["^s1_.*"] },
      { actions: ["*"], collections: ["*"] },
    ]) {
      expect(naming.missingAdminAccess(key, "s1", naming.ALIASES)).toEqual([]);
    }
  });

  it("lists missing actions and collections outside the key's pattern", () => {
    const actions = naming.ADMIN_KEY_ACTIONS.filter((a) => a !== "debug:list" && !a.startsWith("keys:"));
    expect(
      naming.missingAdminAccess(
        { actions: [...actions, "keys:*"], collections: ["^s1_(products|meta|removed).*"] },
        "s1",
        both,
      ),
    ).toEqual(["debug:list", "collection s1_collections", "collection s1_collections__1767225600000"]);
    // a key that allows one build's collection fails the next build
    expect(
      naming.missingAdminAccess(
        { actions: naming.ADMIN_KEY_ACTIONS, collections: ["^s1_(products|collections|meta|removed)$", "^s1_.*__1$"] },
        "s1",
        both,
      ),
    ).toEqual(["collection s1_products__1767225600000", "collection s1_collections__1767225600000"]);
  });

  it("asks for the collections of what is indexed only", () => {
    const key = { actions: naming.ADMIN_KEY_ACTIONS, collections: ["^s1_(products|collections|meta|removed).*"] };
    expect(naming.missingAdminAccess(key, "s1", [...both, "pages"])).toEqual([
      "collection s1_pages",
      "collection s1_pages__1767225600000",
    ]);
    expect(
      naming.missingAdminAccess({ ...key, collections: ["^s1_(products|meta|removed).*"] }, "s1", ["products"]),
    ).toEqual([]);
  });

  it("asks for the record of removed products when products are indexed", () => {
    const key = { actions: naming.ADMIN_KEY_ACTIONS, collections: ["^s1_(products|collections|meta).*"] };
    expect(naming.missingAdminAccess(key, "s1", both)).toEqual(["collection s1_removed"]);
    expect(naming.missingAdminAccess(key, "s1", ["collections"])).toEqual([]);
  });
});
