import { Result } from "better-result";
import type { z } from "zod";
import { DecodeFailed } from "./errors";

const formatIssue = (issue: z.core.$ZodIssue): string =>
  issue.path.length === 0 ? issue.message : `${issue.path.map(String).join(".")}: ${issue.message}`;

export const decode = <S extends z.ZodType>(
  schema: S,
  input: unknown,
  source: string,
): Result<z.output<S>, DecodeFailed> => {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return Result.ok(parsed.data);
  }
  const issues = parsed.error.issues.map(formatIssue);
  return Result.err(new DecodeFailed({ source, issues, message: `invalid ${source}: ${issues.join("; ")}` }));
};

export const decoder =
  <S extends z.ZodType>(schema: S, source: string) =>
  (input: unknown): Result<z.output<S>, DecodeFailed> =>
    decode(schema, input, source);
