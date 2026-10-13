import { TaggedError } from "better-result";

// a batch with no answer in time. its request is cancelled and not sent again
export class ImportTimedOut extends TaggedError("ImportTimedOut")<{
  collection: string;
  timeoutSeconds: number;
  message: string;
}> {}
