import { Result } from "better-result";
import type { z } from "zod";
import { decode } from "../lib/decode";
import type { ShopifyAdmin, ShopifyAdminError } from "./admin";
import { ShopifyGraphqlError } from "./errors";

// a response value, or a function of the variables that returns one
export type FakeResponse = unknown;

export interface FakeResponses {
  readonly [operationName: string]: FakeResponse;
}

export interface FakeCall {
  readonly operation: string;
  readonly variables: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

export interface FakeShopifyAdmin extends ShopifyAdmin {
  readonly calls: ReadonlyArray<FakeCall>;
}

const operationName = (query: string): string => /(?:query|mutation)\s+([A-Za-z0-9_]+)/.exec(query)?.[1] ?? "";

const ABORTED = Symbol("aborted");

// as the real client, an abort ends the request with an error
const aborted = () => Result.err(new ShopifyGraphqlError({ status: null, message: "aborted", throttled: false }));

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

// answers each operation by name, a function response gets the variables. an unregistered operation is a broken test
export const fakeShopifyAdmin = (responses: FakeResponses): FakeShopifyAdmin => {
  const calls: Array<FakeCall> = [];
  return {
    calls,
    graphql: async <S extends z.ZodType>(
      query: string,
      options: { readonly variables?: Record<string, unknown>; readonly schema: S; readonly signal?: AbortSignal },
    ): Promise<Result<z.output<S>, ShopifyAdminError>> => {
      const operation = operationName(query);
      const variables = options.variables ?? {};
      calls.push({ operation, variables, signal: options.signal });
      if (!Object.hasOwn(responses, operation)) {
        throw new Error(`no fake response registered for ${operation === "" ? "an unnamed operation" : operation}`);
      }
      const registered = responses[operation];
      const response = await answerUnlessAborted(
        Promise.resolve(isResponder(registered) ? registered(variables) : registered),
        options.signal,
      );
      return response === ABORTED ? aborted() : decode(options.schema, response, `fake ${operation} response`);
    },
  };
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
