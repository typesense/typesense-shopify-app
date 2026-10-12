import { TaggedError } from "better-result";

export class ToolConfigError extends TaggedError("ToolConfigError")<{
  path: string;
  message: string;
}> {}
