import { describe, expect, it } from "vitest";
import { ToolConfigError } from "@server/config/errors";
import { DecodeFailed } from "@server/lib/errors";
import { ShopifyAuthError, ShopifyGraphqlError } from "@server/shopify/errors";
import { BuildInProgress } from "@server/state/errors";
import { StorefrontConfigRejected } from "@server/storefront/errors";
import { BuildFinishFailed } from "@server/sync/errors";
import { classify, describeError } from "@server/tasks/classify";
import { CleanupIncomplete, TypesenseRequestError } from "@server/typesense/errors";

const typesense = (status: number | null, message = "failed") =>
  new TypesenseRequestError({ operation: "collections.documents.import", status, message });

const auth = (status: number | null, tokenRejected = false) =>
  new ShopifyAuthError({ status, message: "rejected", tokenRejected });

const finished = (cause: TypesenseRequestError | DecodeFailed) =>
  new BuildFinishFailed({
    buildId: "1",
    resource: "products",
    startedAt: "2026-10-19T00:00:00.000Z",
    cause,
    message: "x",
  });

const incomplete = (failures: ReadonlyArray<TypesenseRequestError | DecodeFailed>) =>
  new CleanupIncomplete({ failures, message: "x" });

describe("task error classification", () => {
  it("discards a build that is already running", () => {
    expect(classify(new BuildInProgress({ resource: "products", buildId: "1", message: "products 1" }))).toBe(
      "discard",
    );
  });

  it("fails on a response that does not decode, retrying would read the same shape", () => {
    expect(classify(new DecodeFailed({ source: "x", issues: [], message: "invalid x" }))).toBe("fail");
  });

  it("fails when shopify refuses the storefront config, the same value would be refused again", () => {
    expect(classify(new StorefrontConfigRejected({ message: "Value is too big" }))).toBe("fail");
  });

  it("fails on a config error", () => {
    expect(classify(new ToolConfigError({ path: "config.json", message: "invalid config file" }))).toBe("fail");
  });

  it("retries transient typesense errors and fails on client errors", () => {
    expect(classify(typesense(503, "Not Ready or Lagging"))).toBe("retry");
    expect(classify(typesense(502))).toBe("retry");
    expect(classify(typesense(null))).toBe("retry");
    expect(classify(typesense(400))).toBe("fail");
    expect(classify(typesense(404))).toBe("fail");
  });

  it("retries a cleanup that a transient error left incomplete", () => {
    const decode = new DecodeFailed({ source: "x", issues: [], message: "invalid x" });
    expect(classify(incomplete([typesense(403), typesense(503)]))).toBe("retry");
    expect(classify(incomplete([typesense(403), decode]))).toBe("fail");
  });

  it("fails on rejected app credentials and retries a rejected token", () => {
    expect(classify(auth(400))).toBe("fail");
    expect(classify(auth(401))).toBe("fail");
    expect(classify(auth(401, true))).toBe("retry");
    expect(classify(auth(null))).toBe("retry");
    expect(classify(auth(503))).toBe("retry");
  });

  it("retries throttled and server side graphql errors and fails on the rest", () => {
    expect(classify(new ShopifyGraphqlError({ status: 200, message: "Throttled", transient: true }))).toBe("retry");
    expect(classify(new ShopifyGraphqlError({ status: 500, message: "oops", transient: false }))).toBe("retry");
    expect(classify(new ShopifyGraphqlError({ status: 200, message: "bad field", transient: false }))).toBe("fail");
  });

  it("retries a build that failed after its swap only when the cause is transient", () => {
    expect(classify(finished(typesense(503)))).toBe("retry");
    expect(classify(finished(typesense(400)))).toBe("fail");
    expect(classify(finished(new DecodeFailed({ source: "x", issues: [], message: "invalid x" })))).toBe("fail");
  });

  it("retries unknown errors", () => {
    expect(classify(new Error("boom"))).toBe("retry");
    expect(describeError(new Error("boom"))).toBe("Error: boom");
    expect(describeError(new BuildInProgress({ resource: "products", buildId: "1", message: "products 1" }))).toBe(
      "BuildInProgress: products 1",
    );
    expect(describeError({ _tag: "BuildInProgress" })).toBe("BuildInProgress");
  });
});
