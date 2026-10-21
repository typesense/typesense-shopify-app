import type { LookupError, OverviewError } from "@server/sync/status";

// every failure a page shows. a service that adds one fails to compile until it has text here
export type PageError = OverviewError | LookupError;

export const failureMessage = (error: PageError): string => {
  switch (error._tag) {
    case "TypesenseRequestError":
      return error.status === null
        ? `Could not reach the cluster: ${error.message}`
        : `The cluster answered ${error.status}: ${error.message}`;
    case "ShopifyAuthError":
      return `Could not authenticate with Shopify: ${error.message}`;
    case "ShopifyGraphqlError":
      // a graphql error in the body comes with a 200
      return error.status === null
        ? `Could not reach Shopify: ${error.message}`
        : `The Shopify Admin API failed: ${error.message}`;
    case "OnlineStoreNotFound":
      return `The Online Store channel was not found: ${error.message}`;
    case "DecodeFailed":
      return `Unexpected data: ${error.message}`;
    default: {
      const unhandled: never = error;
      return unhandled;
    }
  }
};
