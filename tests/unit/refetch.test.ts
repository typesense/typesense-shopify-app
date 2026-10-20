import { describe, expect, it } from "vitest";
import { planProductWrite } from "@server/sync/refetch";

const variant = (id: string, productId: string, updatedAt: number) => ({
  id,
  product_id: productId,
  updated_at: updatedAt,
});

describe("refetch write plan", () => {
  it("writes every document whose stored copy is not newer", () => {
    const plan = planProductWrite(
      [variant("11", "1", 100), variant("12", "1", 100), variant("21", "2", 100)],
      [variant("11", "1", 90), variant("21", "2", 100)],
    );
    expect(plan.write.map((d) => d.id)).toEqual(["11", "12", "21"]);
    expect(plan.stale).toBe(0);
    expect(plan.removed).toEqual(new Map());
  });

  it("skips documents older than the stored ones and removes only the variants that are gone", () => {
    const plan = planProductWrite(
      [variant("11", "1", 100), variant("12", "1", 200)],
      [variant("11", "1", 150), variant("12", "1", 200), variant("13", "1", 100)],
    );
    expect(plan.write.map((d) => d.id)).toEqual(["12"]);
    expect(plan.stale).toBe(1);
    expect(plan.removed).toEqual(new Map([["1", ["13"]]]));
  });
});
