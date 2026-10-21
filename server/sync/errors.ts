import { TaggedError } from "better-result";
import type { DecodeFailed } from "../lib/errors";
import type { ShopifyAdminError } from "../shopify/admin";
import type { BuildNotFound } from "../state/errors";
import type { SyncResource } from "../tasks/contracts";
import type { TypesenseRequestError } from "../typesense/errors";

// a batch with no answer in time. its request is cancelled and not sent again
export class ImportTimedOut extends TaggedError("ImportTimedOut")<{
  collection: string;
  timeoutSeconds: number;
  message: string;
}> {}

export class BuildCancelled extends TaggedError("BuildCancelled")<{
  buildId: string;
  message: string;
}> {}

export type FinishCause = TypesenseRequestError | ShopifyAdminError | DecodeFailed | BuildNotFound;

// a step after the swap failed while the new collection is live
export class BuildFinishFailed extends TaggedError("BuildFinishFailed")<{
  buildId: string;
  resource: SyncResource;
  startedAt: string;
  cause: FinishCause;
  message: string;
}> {
  get retryable(): boolean {
    return "retryable" in this.cause && this.cause.retryable;
  }
}

// the delivery is answered with a 500 and shopify sends it again
export class WebhookFailed extends TaggedError("WebhookFailed")<{
  topic: string;
  message: string;
}> {}
