import { describe, expect, it } from "vitest";
import { struckPrice } from "../../packages/storefront/src/product";

// tailored cotton trousers 90 on the dev store. the variants cost 249 to 264, the first variant's compare-at price is
// 368.43, and the lowest, 306.25, belongs to a variant at 254
const trousers = { price: 249, min: 249, max: 264, compareAt: 368.43, compareAtMin: 306.25, compareAtMax: 395.44 };

describe("a card's struck price", () => {
  it("is a variant's compare-at price above its price", () => {
    expect(struckPrice({ price: 75, min: 75, max: 75, compareAt: 100 }, false)).toBe(100);
  });

  // liquid's product.compare_at_price against product.price, as dawn's card strikes them
  it("is the lowest of a product's compare-at prices above the lowest of its prices, from any variants", () => {
    expect(struckPrice(trousers, true)).toBe(306.25);
    // the hit is the variant that matched, which need not be the cheapest
    expect(struckPrice({ ...trousers, price: 264, compareAt: 395.44, compareAtMin: 250 }, true)).toBe(250);
  });

  it("is the variant's own compare-at price on a card for one of the product's variants", () => {
    expect(struckPrice(trousers, false)).toBe(368.43);
  });

  it("is none without a compare-at price", () => {
    expect(struckPrice({ price: 75, min: 75, max: 75 }, false)).toBeNull();
    expect(struckPrice({ ...trousers, compareAtMin: undefined }, true)).toBeNull();
  });

  it("is none where the compare-at price equals the price or is below it", () => {
    expect(struckPrice({ price: 75, min: 75, max: 75, compareAt: 75 }, false)).toBeNull();
    expect(struckPrice({ price: 75, min: 75, max: 75, compareAt: 50 }, false)).toBeNull();
    expect(struckPrice({ ...trousers, compareAtMin: 249 }, true)).toBeNull();
    expect(struckPrice({ ...trousers, compareAtMin: 200 }, true)).toBeNull();
  });
});
