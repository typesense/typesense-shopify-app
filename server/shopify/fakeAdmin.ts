import { Result } from "better-result";
import type { z } from "zod";
import { decode } from "../lib/decode";
import { aborted, type ShopifyAdmin, type ShopifyAdminError } from "./admin";
import { ShopifyAuthError, ShopifyGraphqlError } from "./errors";

// a response value or a shopify error, or a function of the variables that returns one
export type FakeResponse = unknown;

export interface FakeResponses {
  readonly [operationName: string]: FakeResponse;
}

export interface FakeCall {
  readonly api: "admin" | "storefront";
  readonly operation: string;
  readonly variables: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

export interface FakeShopifyAdmin extends ShopifyAdmin {
  readonly calls: ReadonlyArray<FakeCall>;
}

const operationName = (query: string): string => /(?:query|mutation)\s+([A-Za-z0-9_]+)/.exec(query)?.[1] ?? "";

const ABORTED = Symbol("aborted");

const answerUnlessAborted = (answer: Promise<unknown>, signal: AbortSignal | undefined): Promise<unknown> =>
  signal === undefined
    ? answer
    : Promise.race([
        answer,
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED);
          }
          signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
        }),
      ]);

const isResponder = (value: unknown): value is (variables: Record<string, unknown>) => unknown =>
  typeof value === "function";

// answers each operation by name from its api's responses, a function response gets the variables. an unregistered
// operation is a broken test
export const fakeShopifyAdmin = (
  responses: FakeResponses,
  storefrontResponses: FakeResponses = {},
): FakeShopifyAdmin => {
  const calls: Array<FakeCall> = [];
  const answer =
    (api: FakeCall["api"], known: FakeResponses) =>
    async <S extends z.ZodType>(
      query: string,
      options: { readonly variables?: Record<string, unknown>; readonly schema: S; readonly signal?: AbortSignal },
    ): Promise<Result<z.output<S>, ShopifyAdminError>> => {
      const operation = operationName(query);
      const variables = options.variables ?? {};
      calls.push({ api, operation, variables, signal: options.signal });
      if (!Object.hasOwn(known, operation)) {
        throw new Error(
          `no fake ${api} response registered for ${operation === "" ? "an unnamed operation" : operation}`,
        );
      }
      // as the real client, a query whose signal already aborted gets no answer
      if (options.signal?.aborted === true) {
        return aborted();
      }
      const registered = known[operation];
      const response = await answerUnlessAborted(
        Promise.resolve(isResponder(registered) ? registered(variables) : registered),
        options.signal,
      );
      if (response === ABORTED) {
        return aborted();
      }
      // shopify's refusal, such as the token an app that is not installed asks for
      if (ShopifyAuthError.is(response) || ShopifyGraphqlError.is(response)) {
        return Result.err(response);
      }
      return decode(options.schema, response, `fake ${operation} response`);
    };
  return { calls, graphql: answer("admin", responses), storefront: answer("storefront", storefrontResponses) };
};

export const shopDetailsResponse = (shopifyShopId: string) => ({
  typesenseShopDetails: {
    shop: {
      id: `gid://shopify/Shop/${shopifyShopId}`,
      name: "Test shop",
      currencyCode: "USD",
    },
    shopLocales: [
      { locale: "en", primary: true },
      { locale: "fr", primary: false },
    ],
    currentAppInstallation: { id: "gid://shopify/AppInstallation/1" },
  },
});
