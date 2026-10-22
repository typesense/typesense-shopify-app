import { TaggedError } from "better-result";

// shopify refused the metafield write with user errors
export class StorefrontConfigRejected extends TaggedError("StorefrontConfigRejected")<{
  message: string;
}> {}
