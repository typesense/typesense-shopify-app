import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decode, decoder } from "@server/lib/decode";
import { DecodeFailed } from "@server/lib/errors";

const Shape = z.object({ name: z.string(), sizes: z.array(z.int()) });

describe("decode", () => {
  it("returns the parsed value", () => {
    const result = decode(Shape, { name: "a", sizes: [1], extra: true }, "shape");
    expect(result.isOk() && result.value).toEqual({ name: "a", sizes: [1] });
  });

  it("names the source and every issue with its path", () => {
    const result = decoder(Shape, "shape")({ sizes: [1, "2"] });
    expect(result.isErr()).toBe(true);
    const error = result.isErr() ? result.error : null;
    expect(DecodeFailed.is(error)).toBe(true);
    expect(error?.source).toBe("shape");
    expect(error?.issues).toHaveLength(2);
    expect(error?.issues[0]).toMatch(/^name: /);
    expect(error?.issues[1]).toMatch(/^sizes\.1: /);
    expect(error?.message).toMatch(/^invalid shape: /);
  });

  it("reports an issue at the root without a path", () => {
    const result = decode(Shape, "nope", "shape");
    expect(result.isErr() && result.error.issues[0]).not.toMatch(/^: /);
  });
});
