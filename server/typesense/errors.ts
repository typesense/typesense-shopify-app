import { TaggedError } from "better-result";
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
