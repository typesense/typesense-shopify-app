import { TaggedError } from "better-result";

// a value from outside the process did not have the expected shape
export class DecodeFailed extends TaggedError("DecodeFailed")<{
  source: string;
  issues: ReadonlyArray<string>;
  message: string;
}> {}
