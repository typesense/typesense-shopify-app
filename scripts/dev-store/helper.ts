import { Result, TaggedError } from "better-result";
import { z } from "zod";
import { decode } from "../../server/lib/decode";
import type { DecodeFailed } from "../../server/lib/errors";
import { createLogger } from "../../server/lib/log";
import { Redacted } from "../../server/lib/redacted";
import { createShopifyAdmin, type ShopifyAdmin, type ShopifyAdminError } from "../../server/shopify/admin";

// the scripts delete only what carries the tag or the handle prefix
export const MARKER = "ts-populate";
export const HANDLE_PREFIX = `${MARKER}-`;

export const DEFAULT_TEST_STORE = "typesense-testing.myshopify.com";

const setUp = "create the test helper app first, see the README";

const HelperEnv = z.object({
  SHOPIFY_TEST_HELPER_CLIENT_ID: z.string({ error: setUp }).trim().min(1, { error: setUp }),
  SHOPIFY_TEST_HELPER_CLIENT_SECRET: z.string({ error: setUp }).trim().min(1, { error: setUp }),
  SHOPIFY_TEST_STORE: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/, { error: "expected a *.myshopify.com domain" })
    .default(DEFAULT_TEST_STORE),
});

export interface Helper {
  readonly shop: string;
  readonly admin: ShopifyAdmin;
}

// the test helper app has the write scopes the app under test never gets
export const connectHelper = (env: Readonly<Record<string, string | undefined>>): Result<Helper, DecodeFailed> =>
  decode(HelperEnv, env, "test helper environment").map((vars) => ({
    shop: vars.SHOPIFY_TEST_STORE,
    admin: createShopifyAdmin({
      config: {
        shop: vars.SHOPIFY_TEST_STORE,
        shopifyApiKey: vars.SHOPIFY_TEST_HELPER_CLIENT_ID,
        shopifyApiSecret: new Redacted(vars.SHOPIFY_TEST_HELPER_CLIENT_SECRET),
      },
      fetch,
      now: Date.now,
      log: createLogger({ level: "warn", now: Date.now }),
    }),
  }));

const Scopes = z.object({
  currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }),
});

const ScopesQuery = `#graphql
  query devStoreScopes { currentAppInstallation { accessScopes { handle } } }`;

// what the installation was granted, the token response can name none
export const grantedScopes = (admin: ShopifyAdmin): Promise<Result<ReadonlyArray<string>, ShopifyAdminError>> =>
  admin
    .graphql(ScopesQuery, { schema: Scopes })
    .then(Result.map((data) => data.currentAppInstallation.accessScopes.map((scope) => scope.handle)));

// shopify answered, but refused the mutation
export class StoreRefused extends TaggedError("StoreRefused")<{
  operation: string;
  message: string;
}> {}

export type HelperError = ShopifyAdminError | StoreRefused;

export const UserErrors = z.array(z.object({ field: z.array(z.string()).nullish(), message: z.string() }));

export const accepted = <P extends { readonly userErrors: z.infer<typeof UserErrors> }>(
  operation: string,
  payload: P,
): Result<P, StoreRefused> =>
  payload.userErrors.length === 0
    ? Result.ok(payload)
    : Result.err(
        new StoreRefused({
          operation,
          message: `${operation}: ${payload.userErrors.map((e) => `${(e.field ?? []).join(".") || "input"}: ${e.message}`).join("; ")}`,
        }),
      );

const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });

// a query whose connection is aliased `page` and takes `$after`
export const allNodes = async <S extends z.ZodType>(
  admin: ShopifyAdmin,
  query: string,
  node: S,
  variables: Record<string, unknown> = {},
): Promise<Result<Array<z.output<S>>, ShopifyAdminError>> => {
  const schema = z.object({ page: z.object({ pageInfo: PageInfo, nodes: z.array(node) }) });
  type Read = { readonly page: { readonly pageInfo: z.infer<typeof PageInfo>; readonly nodes: Array<z.output<S>> } };
  const nodes: Array<z.output<S>> = [];
  let after: string | null = null;
  for (;;) {
    const read: Result<Read, ShopifyAdminError> = await admin.graphql(query, {
      variables: { ...variables, after },
      schema,
    });
    if (read.isErr()) {
      return read;
    }
    const page: Read["page"] = read.value.page;
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) {
      return Result.ok(nodes);
    }
    after = page.pageInfo.endCursor;
  }
};

// runs fn over items with at most limit calls in flight, and stops starting new ones after an error
export const forEachLimit = async <T, E>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<Result<void, E>>,
): Promise<Result<void, E>> => {
  let next = 0;
  let failed: Result<void, E> | null = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const item = items[next];
      next += 1;
      if (item === undefined) {
        return;
      }
      const done = await fn(item);
      if (done.isErr()) {
        failed = done;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return failed ?? Result.ok(undefined);
};

// loads .env, runs the script and sets the exit code from its result
export const run = (script: () => Promise<Result<unknown, { readonly message: string }>>): void => {
  try {
    process.loadEnvFile(".env");
  } catch {
    // no .env, the environment alone has to do
  }
  void script().then((result) => {
    if (result.isErr()) {
      console.error(`\nfailed: ${result.error.message}`);
      process.exitCode = 1;
    }
  });
};
