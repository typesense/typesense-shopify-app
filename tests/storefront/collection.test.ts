import { describe, expect, it } from "vitest";
import { collectionSort } from "../../packages/storefront/src/instantsearch/collection";

const manual = 501;
const other = null;

describe("collection sort orders", () => {
  it("sorts a collection sorted manually by its positions and breaks ties by them, reversed when descending", () => {
    expect(collectionSort("manual", manual)).toBe("collection_positions.501:asc");
    expect(collectionSort("best-selling", manual)).toBe("best_selling_rank:asc,collection_positions.501:desc");
    expect(collectionSort("most-relevant", manual)).toBe(
      "_text_match:desc,best_selling_rank:asc,collection_positions.501:desc",
    );
    expect(collectionSort("title-ascending", manual)).toBe("title:asc,collection_positions.501:asc");
    expect(collectionSort("title-descending", manual)).toBe("title:desc,collection_positions.501:desc");
    expect(collectionSort("price-ascending", manual)).toBe("variants_min_price:asc,collection_positions.501:asc");
    expect(collectionSort("price-descending", manual)).toBe("variants_min_price:desc,collection_positions.501:desc");
    expect(collectionSort("created-ascending", manual)).toBe("product_created_at:asc,collection_positions.501:asc");
    expect(collectionSort("created-descending", manual)).toBe("product_created_at:desc,collection_positions.501:desc");
  });

  it("breaks ties on any other collection by creation, and offers no manual order the index lacks", () => {
    expect(collectionSort("manual", other)).toBeNull();
    expect(collectionSort("best-selling", other)).toBe("best_selling_rank:asc,product_created_at:desc");
    expect(collectionSort("most-relevant", other)).toBe(
      "_text_match:desc,best_selling_rank:asc,product_created_at:desc",
    );
    expect(collectionSort("price-ascending", other)).toBe("variants_min_price:asc,product_created_at:asc");
    expect(collectionSort("price-descending", other)).toBe("variants_min_price:desc,product_created_at:desc");
    expect(collectionSort("created-ascending", other)).toBe("product_created_at:asc");
    expect(collectionSort("created-descending", other)).toBe("product_created_at:desc");
  });

  it("knows no sort shopify does not name", () => {
    expect(collectionSort("relevance", other)).toBeNull();
    expect(collectionSort("toString", other)).toBeNull();
  });
});
