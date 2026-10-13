import { TaggedError } from "better-result";

export class ShopifyAuthError extends TaggedError("ShopifyAuthError")<{
  status: number | null;
  message: string;
  // the admin api refused an access token, as opposed to the token request failing
  tokenRejected: boolean;
}> {
  // a rejected token is retried with a fresh one, bad credentials are not
  get retryable(): boolean {
    return this.tokenRejected || this.status === null || this.status >= 500;
  }
}

export class ShopifyGraphqlError extends TaggedError("ShopifyGraphqlError")<{
  status: number | null;
  message: string;
  throttled: boolean;
}> {
  get retryable(): boolean {
    return this.throttled || this.status === null || this.status >= 500;
  }
}

// gid is null when no operation was started
export class BulkOperationFailed extends TaggedError("BulkOperationFailed")<{
  gid: string | null;
  status: string;
  message: string;
}> {}

// no publication belongs to the online store app, the channel is not installed
export class OnlineStoreNotFound extends TaggedError("OnlineStoreNotFound")<{
  message: string;
}> {}
