import { type AdminApiClient, createAdminApiClient } from "@shopify/admin-api-client";
import { createStorefrontApiClient, type StorefrontApiClient } from "@shopify/storefront-api-client";
import { Result } from "better-result";
import { z } from "zod";
import type { ToolConfig } from "../config/toolConfig";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import { exponentialBackoff, retrying } from "../lib/retry";
import { ShopifyAuthError, ShopifyGraphqlError } from "./errors";

export const ADMIN_API_VERSION = "2026-07";

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const MAX_RETRIES = 5;

// our choice, shopify names no bound for the token request
const TOKEN_TIMEOUT_MS = 2 * 60 * 1000;

const TokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number(),
});

// only the fields used of what the client reports as errors
const ResponseErrors = z.object({
  networkStatusCode: z.number().optional(),
  message: z.string().optional(),
  graphQLErrors: z
    .array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional() }).optional() }))
    .optional(),
});

export interface GraphqlOptions<S extends z.ZodType> {
  readonly variables?: Record<string, unknown>;
  readonly schema: S;
  readonly signal?: AbortSignal;
}

export type ShopifyAdminError = ShopifyAuthError | ShopifyGraphqlError | DecodeFailed;

export interface ShopifyAdmin {
  graphql<S extends z.ZodType>(
    query: string,
    options: GraphqlOptions<S>,
  ): Promise<Result<z.output<S>, ShopifyAdminError>>;
  // the storefront api, with the admin token sent as a private storefront token
  storefront<S extends z.ZodType>(
    query: string,
    options: GraphqlOptions<S>,
  ): Promise<Result<z.output<S>, ShopifyAdminError>>;
}

export interface ShopifyAdminDeps {
  readonly config: Pick<ToolConfig, "shop" | "shopifyApiKey" | "shopifyApiSecret">;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly log: Logger;
}

// the api clients bound to one access token
interface Session {
  readonly admin: AdminApiClient;
  readonly storefront: StorefrontApiClient;
  readonly refreshAt: number;
}

type Api = (session: Session) => AdminApiClient | StorefrontApiClient;

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const bodyText = (response: Response): Promise<string> =>
  response.text().then(
    (text) => text.slice(0, 500),
    () => "",
  );

const authError = (status: number | null) => (cause: unknown) =>
  new ShopifyAuthError({ status, message: describe(cause), tokenRejected: false });

const isRetryable = (error: ShopifyAdminError): boolean => error._tag !== "DecodeFailed" && error.retryable;

export const aborted = () =>
  Result.err(new ShopifyGraphqlError({ status: null, message: "aborted", transient: false }));

// an aborted caller stops waiting. the shared token request runs on and serves the next caller
const unlessAborted = <A>(
  work: Promise<Result<A, ShopifyAdminError>>,
  signal: AbortSignal | undefined,
): Promise<Result<A, ShopifyAdminError>> =>
  signal === undefined
    ? work
    : new Promise((resolve, reject) => {
        const onAbort = () => resolve(aborted());
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
          (result) => {
            signal.removeEventListener("abort", onAbort);
            resolve(result);
          },
          (cause: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(cause);
          },
        );
      });

const toError = (reported: unknown): ShopifyAdminError =>
  decode(ResponseErrors, reported, "shopify client errors").match({
    ok: (errors): ShopifyAdminError => {
      if (errors.networkStatusCode === 401) {
        return new ShopifyAuthError({ status: 401, message: "access token rejected", tokenRejected: true });
      }
      const graphql = errors.graphQLErrors ?? [];
      const status = errors.networkStatusCode ?? null;
      // a 2xx without graphql errors is a body cut off, not json or without data, and counts as a lost connection
      const cutOff = graphql.length === 0 && status !== null && status < 300;
      return new ShopifyGraphqlError({
        status: cutOff ? null : status,
        message: graphql.length > 0 ? graphql.map((e) => e.message).join("; ") : (errors.message ?? "request failed"),
        transient:
          status === 429 ||
          graphql.some((e) => e.extensions?.code === "THROTTLED" || e.extensions?.code === "INTERNAL_SERVER_ERROR"),
      });
    },
    err: (error): ShopifyAdminError => error,
  });

// a rejected token gets one fresh token per query, so bad credentials do not ask for more
const policy = () => {
  let tokenRetried = false;
  return {
    times: MAX_RETRIES,
    delayMs: exponentialBackoff(500),
    shouldRetry: (error: ShopifyAdminError) => {
      if (error._tag !== "ShopifyAuthError" || !error.tokenRejected) {
        return isRetryable(error);
      }
      const retry = !tokenRetried;
      tokenRetried = true;
      return retry;
    },
  };
};

export const createShopifyAdmin = ({ config, fetch, now, log }: ShopifyAdminDeps): ShopifyAdmin => {
  let session: Session | null = null;
  // concurrent callers share one token request
  let requesting: Promise<Result<Session, ShopifyAuthError | DecodeFailed>> | null = null;

  const startSession = (body: z.output<typeof TokenResponse>): Session => {
    log.info("shopify access token issued", { expiresIn: body.expires_in });
    // retries are ours and an abort stops them
    const shared = { storeDomain: config.shop, apiVersion: ADMIN_API_VERSION, retries: 0, customFetchApi: fetch };
    const versionWarning = (api: string) => (entry: { readonly type: string }) => {
      if (entry.type === "Unsupported_Api_Version") {
        log.warn(`shopify ${api} api version not supported`, { apiVersion: ADMIN_API_VERSION });
      }
    };
    session = {
      admin: createAdminApiClient({ ...shared, accessToken: body.access_token, logger: versionWarning("admin") }),
      storefront: createStorefrontApiClient({
        ...shared,
        privateAccessToken: body.access_token,
        logger: versionWarning("storefront"),
      }),
      refreshAt: now() + Math.max(0, body.expires_in * 1000 - TOKEN_REFRESH_MARGIN_MS),
    };
    return session;
  };

  // client credentials tokens last 24 hours and are refreshed by asking again
  const requestToken = (): Promise<Result<Session, ShopifyAuthError | DecodeFailed>> =>
    Result.tryPromise({
      try: () =>
        fetch(`https://${config.shop}/admin/oauth/access_token`, {
          method: "POST",
          headers: { accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: config.shopifyApiKey,
            client_secret: config.shopifyApiSecret.value(),
          }),
          // shared by every caller and no caller's signal ends it
          signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        }),
      catch: authError(null),
    })
      // a body cut off is a lost connection, whatever the status said. a whole body that is not json is an answer
      .then(
        Result.andThenAsync(async (response: Response) =>
          response.status >= 400
            ? Result.err(authError(response.status)(await bodyText(response)))
            : Result.tryPromise({ try: () => response.text(), catch: authError(null) }).then(
                Result.andThen((text: string) =>
                  Result.try({ try: (): unknown => JSON.parse(text), catch: authError(response.status) }),
                ),
              ),
        ),
      )
      .then(Result.andThen((json: unknown) => decode(TokenResponse, json, "shopify access token response")))
      .then(Result.map(startSession));

  const currentSession = (): Promise<Result<Session, ShopifyAuthError | DecodeFailed>> =>
    session !== null && session.refreshAt > now()
      ? Promise.resolve(Result.ok(session))
      : (requesting ??= requestToken().finally(() => {
          requesting = null;
        }));

  const once = <S extends z.ZodType>(
    api: Api,
    query: string,
    options: GraphqlOptions<S>,
    signal: AbortSignal | undefined,
  ): Promise<Result<z.output<S>, ShopifyAdminError>> => {
    const isAborted = () => signal?.aborted === true;
    return isAborted()
      ? Promise.resolve(aborted())
      : unlessAborted(currentSession(), signal).then(
          Result.andThenAsync(async (used: Session): Promise<Result<z.output<S>, ShopifyAdminError>> => {
            const response = await api(used).request(query, { variables: options.variables ?? {}, signal });
            if (response.errors === undefined) {
              return decode(options.schema, response.data ?? null, "shopify graphql data");
            }
            const error = toError(response.errors);
            // a rotated secret or a revoked token, the next attempt asks for a new one unless another request already did
            if (error._tag === "ShopifyAuthError" && session === used) {
              session = null;
            }
            return Result.err(error);
          }),
        );
  };

  const send =
    (api: Api) =>
    <S extends z.ZodType>(query: string, options: GraphqlOptions<S>) =>
      retrying((signal) => once(api, query, options, signal), policy(), options.signal);

  return {
    graphql: send((used) => used.admin),
    storefront: send((used) => used.storefront),
  };
};
