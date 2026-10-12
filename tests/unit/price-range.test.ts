import { describe, expect, it } from "vitest";
import { PRICE_BUCKETS, priceBucketFor } from "@server/domain/priceRange";

describe("price ranges", () => {
  it("buckets by the lower bound and ends open", () => {
    expect(PRICE_BUCKETS.map((b) => b.key)).toEqual([
      "0:10",
      "10:25",
      "25:50",
      "50:75",
      "75:100",
      "100:150",
      "150:200",
      "200:300",
      "300:500",
      "500:1000",
      "1000:",
    ]);
    expect(priceBucketFor(0).key).toBe("0:10");
    expect(priceBucketFor(10).key).toBe("10:25");
    expect(priceBucketFor(999.99).key).toBe("500:1000");
    expect(priceBucketFor(25000).label).toBe("1000+");
    expect(priceBucketFor(-5).key).toBe("0:10");
  });
});
