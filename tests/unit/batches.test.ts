import { describe, expect, it } from "vitest";
import { batches } from "@server/lib/batches";

describe("batches", () => {
  it("cuts items into batches of the given size", () => {
    const cut = batches(
      Array.from({ length: 450 }, (_, i) => ({ id: String(i) })),
      200,
    );
    expect(cut.map((b) => b.length)).toEqual([200, 200, 50]);
    expect(batches([], 200)).toEqual([]);
  });
});
