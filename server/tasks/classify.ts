export type TaskOutcome = "retry" | "fail" | "discard";

const tagOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : null;

const retryable = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "retryable" in error && error.retryable === true;

export const classify = (error: unknown): TaskOutcome => {
  switch (tagOf(error)) {
    case "BuildCancelled":
    case "BuildInProgress":
      return "discard";
    case "DecodeFailed":
    case "ToolConfigError":
    case "SchemaError":
    case "OnlineStoreNotFound":
    case "SettingsWriteFailed":
    case "StorefrontConfigRejected":
      return "fail";
    case "TypesenseRequestError":
    case "ShopifyGraphqlError":
    case "ShopifyAuthError":
    case "BuildFinishFailed":
    case "CleanupIncomplete":
      return retryable(error) ? "retry" : "fail";
    default:
      return "retry";
  }
};

export const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  const tag = tagOf(error);
  if (tag !== null) {
    const message = typeof error === "object" && error !== null && "message" in error ? error.message : undefined;
    return typeof message === "string" ? `${tag}: ${message}` : tag;
  }
  return String(error);
};
