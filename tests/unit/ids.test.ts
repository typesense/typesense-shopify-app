import { describe, expect, it } from "vitest";
import { Gid, ShopDomain, gidKind, gidToId, idToGid, isGid } from "@server/domain/ids";

describe("ids", () => {
  it("converts gids to numeric ids and back", () => {
    expect(gidToId("gid://shopify/Product/123")).toBe("123");
    expect(gidToId("gid://shopify/ProductVariant/456?namespace=x")).toBe("456");
    expect(gidKind("gid://shopify/Product/123")).toBe("Product");
    expect(idToGid("Product", "123")).toBe("gid://shopify/Product/123");
    expect(isGid("gid://shopify/Shop/1")).toBe(true);
    expect(isGid("123")).toBe(false);
    expect(gidKind("gid://shopify/Model3d/9")).toBe("Model3d");
    expect(() => gidToId("123")).toThrow("not a shopify gid");
  });

  it("rejects anything that is not exactly a shopify gid", () => {
    for (const value of [
      "gid://shopify/Product",
      "gid://shopify/Product/12a",
      "gid://shopify/Product/1/2",
      "gid://shopify/1Product/1",
      "gid://other/Product/1",
      "gid://shopify/Product/1#x",
      "http://shopify/Product/1",
      "gid:/shopify/Product/1",
    ]) {
      expect(isGid(value)).toBe(false);
    }
    expect(gidKind("123")).toBeNull();
    expect(Gid.safeParse("gid://shopify/Shop/1").success).toBe(true);
    expect(Gid.safeParse("gid://shopify/Shop/x").success).toBe(false);
  });

  it("brands shop domains", () => {
    expect(ShopDomain.parse("my-shop.myshopify.com")).toBe("my-shop.myshopify.com");
    expect(ShopDomain.safeParse("example.com").success).toBe(false);
  });
});
