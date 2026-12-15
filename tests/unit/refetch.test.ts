import { describe, expect, it } from "vitest";
import { planProductWrite, type ProductRead } from "@server/sync/refetch";

const variant = (id: string, productId: string, updatedAt: number, productUpdatedAt = 100) => ({
  id,
  product_id: productId,
  updated_at: updatedAt,
  product_updated_at: productUpdatedAt,
});

type Variant = ReturnType<typeof variant>;

const NONE: ReadonlyMap<string, number> = new Map();

const read = (id: string, updatedAt: number | null, docs: ReadonlyArray<Variant> = []): ProductRead<Variant> => ({
  id,
  updatedAt,
  docs,
});

describe("refetch write plan", () => {
  it("writes every document whose stored copy is not newer, and drops the variants that are gone", () => {
    const plan = planProductWrite(
      [read("1", 100, [variant("11", "1", 100), variant("12", "1", 100)]), read("2", 100, [variant("21", "2", 100)])],
      [variant("11", "1", 90), variant("13", "1", 90), variant("21", "2", 100)],
      NONE,
    );
    expect(plan.write.map((d) => d.id)).toEqual(["11", "12", "21"]);
    expect(plan.stale).toBe(0);
    expect(plan.dropped).toEqual(["13"]);
    expect(plan.removed).toEqual([]);
    expect(plan.late).toEqual(new Set());
  });

  it("writes and removes nothing of a product with one variant older than the stored one", () => {
    const plan = planProductWrite(
      [read("1", 100, [variant("11", "1", 100), variant("12", "1", 200)]), read("2", 100, [variant("21", "2", 100)])],
      [variant("11", "1", 150), variant("12", "1", 200), variant("13", "1", 100)],
      NONE,
    );
    expect(plan.write.map((d) => d.id)).toEqual(["21"]);
    expect(plan.stale).toBe(2);
    expect(plan.dropped).toEqual([]);
    expect(plan.late).toEqual(new Set(["1"]));
  });

  it("writes and removes nothing of a product read older than the newest the index holds", () => {
    const plan = planProductWrite(
      [read("1", 90, [variant("11", "1", 100, 90)]), read("2", 100, [variant("21", "2", 100, 100)])],
      [variant("11", "1", 100, 80), variant("12", "1", 100, 100), variant("21", "2", 100, 100)],
      NONE,
    );
    expect(plan.write.map((d) => d.id)).toEqual(["21"]);
    expect(plan.stale).toBe(1);
    expect(plan.dropped).toEqual([]);
    expect(plan.late).toEqual(new Set(["1"]));
  });

  it("removes a product read hidden or deleted, and not one read hidden older than the newest the index holds", () => {
    const plan = planProductWrite(
      [read("1", 90), read("2", 100), read("3", null), read("4", null), read("5", null)],
      [
        variant("11", "1", 100, 100),
        variant("21", "2", 100, 100),
        variant("31", "3", 100, 100),
        variant("41", "4", 100),
      ],
      new Map([["4", 120]]),
    );
    expect(plan.write).toEqual([]);
    expect(plan.removed).toEqual(["2", "3", "4", "5"]);
    // a read that finds the product deleted records the newest the tool has seen, never the time of the read
    expect(plan.hiddenAt).toEqual(
      new Map([
        ["2", 100],
        ["3", 100],
        ["4", 120],
        ["5", 0],
      ]),
    );
    expect(plan.late).toEqual(new Set(["1"]));
  });

  it("judges a product the index no longer holds against the record of removed products", () => {
    const plan = planProductWrite(
      [read("1", 90, [variant("11", "1", 100, 90)]), read("2", 110, [variant("21", "2", 100, 110)]), read("3", 80)],
      [],
      new Map([
        ["1", 100],
        ["2", 110],
        ["3", 100],
      ]),
    );
    expect(plan.write.map((d) => d.id)).toEqual(["21"]);
    expect(plan.removed).toEqual([]);
    expect(plan.shown).toEqual(["2"]);
    expect(plan.late).toEqual(new Set(["1", "3"]));
  });
});
