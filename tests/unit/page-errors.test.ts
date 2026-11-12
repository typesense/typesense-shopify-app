import { describe, expect, it } from "vitest";
import { failureMessage } from "../../app/lib/errors.server";
import { DecodeFailed } from "@server/lib/errors";
import { OnlineStoreNotFound, ShopifyAuthError, ShopifyGraphqlError } from "@server/shopify/errors";
import { TypesenseRequestError } from "@server/typesense/errors";

describe("failureMessage", () => {
  it("leads each error with what failed", () => {
    expect(
      [
        new TypesenseRequestError({ operation: "health.retrieve", status: null, message: "connect ECONNREFUSED" }),
        new TypesenseRequestError({ operation: "health.retrieve", status: 503, message: "Not Ready or Lagging" }),
        new ShopifyAuthError({ status: 400, message: "invalid client", tokenRejected: false }),
        new ShopifyGraphqlError({ status: null, message: "fetch failed", transient: false }),
        new ShopifyGraphqlError({ status: 200, message: "Throttled", transient: true }),
        new OnlineStoreNotFound({ message: "no publication belongs to the online store channel" }),
        new DecodeFailed({ source: "typesense debug", issues: [], message: "invalid typesense debug: version" }),
      ].map(failureMessage),
    ).toEqual([
      "Could not reach the cluster: connect ECONNREFUSED",
      "The cluster answered 503: Not Ready or Lagging",
      "Could not authenticate with Shopify: invalid client",
      "Could not reach Shopify: fetch failed",
      "The Shopify Admin API failed: Throttled",
      "The Online Store channel was not found: no publication belongs to the online store channel",
      "Unexpected data: invalid typesense debug: version",
    ]);
  });
});
