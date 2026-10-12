import { describe, expect, it } from "vitest";
import { classify, describeError } from "@server/tasks/classify";

// the area errors land with their modules, classify only reads _tag and retryable
const tagged = (tag: string, props: { message?: string; retryable?: boolean } = {}) => ({ _tag: tag, ...props });

describe("task error classification", () => {
  it("discards a build that is already running", () => {
    expect(classify(tagged("BuildInProgress"))).toBe("discard");
  });

  it("fails on a response that does not decode, retrying would read the same shape", () => {
    expect(classify(tagged("DecodeFailed"))).toBe("fail");
  });

  it("retries transient typesense errors and fails on client errors", () => {
    expect(classify(tagged("TypesenseRequestError", { retryable: true }))).toBe("retry");
    expect(classify(tagged("TypesenseRequestError", { retryable: false }))).toBe("fail");
  });

  it("fails on rejected app credentials and retries a rejected token", () => {
    expect(classify(tagged("ShopifyAuthError", { retryable: false }))).toBe("fail");
    expect(classify(tagged("ShopifyAuthError", { retryable: true }))).toBe("retry");
  });

  it("reads retryable from a getter", () => {
    class Lagging {
      readonly _tag = "TypesenseRequestError";
      get retryable(): boolean {
        return true;
      }
    }
    expect(classify(new Lagging())).toBe("retry");
  });

  it("retries unknown errors", () => {
    expect(classify(new Error("boom"))).toBe("retry");
    expect(describeError(new Error("boom"))).toBe("Error: boom");
    expect(describeError(tagged("BuildInProgress"))).toBe("BuildInProgress");
    expect(describeError(tagged("BuildInProgress", { message: "products 1" }))).toBe("BuildInProgress: products 1");
  });
});
