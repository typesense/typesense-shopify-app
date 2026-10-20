import { TaggedError } from "better-result";
import type { DecodeFailed } from "../lib/errors";
import type { Operation } from "./operations";

export class TypesenseRequestError extends TaggedError("TypesenseRequestError")<{
  operation: Operation;
  status: number | null;
  message: string;
}> {
  get isNotFound(): boolean {
    return this.status === 404;
  }
  get retryable(): boolean {
    return this.status === null || this.status === 503 || this.status === 502 || this.status === 504;
  }
}

// some of a store's resources are still on the cluster
export class CleanupIncomplete extends TaggedError("CleanupIncomplete")<{
  failures: ReadonlyArray<TypesenseRequestError | DecodeFailed>;
  message: string;
}> {
  get retryable(): boolean {
    return this.failures.some((failure) => failure._tag === "TypesenseRequestError" && failure.retryable);
  }
}
