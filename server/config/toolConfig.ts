import { readFile } from "node:fs/promises";
import { Result } from "better-result";
import { z } from "zod";
import { isLoopbackHost, isPrivateHost, Namespace, Node } from "../domain/connection";
import { SHOP_DOMAIN_PATTERN } from "../domain/ids";
import {
  IndexSettings,
  type IndexSettingsSeed,
  isIndexingModeAvailable,
  MarketsSettings,
  UNAVAILABLE_INDEXING_MODE,
} from "../domain/indexSettings";
import { decode, decodeJson } from "../lib/decode";
import { LogLevel } from "../lib/log";
import { Redacted } from "../lib/redacted";
import { ToolConfigError } from "./errors";

export const DEFAULT_CONFIG_PATH = "./typesense-shopify.json";

// every object in the file is strict, so a misspelt key is named instead of ignored
const FileNode = z.strictObject(Node.shape);

// the admin key travels with every request, plain http is only allowed inside a private network
const requireHttps = (node: Node, path: ReadonlyArray<PropertyKey>, ctx: z.RefinementCtx) => {
  if (node.protocol !== "https" && !isPrivateHost(node.host)) {
    ctx.addIssue({
      code: "custom",
      path: [...path],
      message: `${node.host} must use https unless it is a local or private host`,
    });
  }
};

// shoppers' browsers call these nodes from the storefront's https pages
const requireBrowserReachable =
  (hint: string) => (node: Node, path: ReadonlyArray<PropertyKey>, ctx: z.RefinementCtx) => {
    if (node.protocol !== "https" && !isLoopbackHost(node.host)) {
      ctx.addIssue({
        code: "custom",
        path: [...path],
        message: `${node.host} must use https, the storefront calls it from shoppers' browsers${hint}`,
      });
    }
  };

const StorefrontFile = z.strictObject({
  nodes: z.array(FileNode).nonempty(),
  nearest_node: FileNode.optional(),
});

// without a storefront section the storefront gets the nodes the server uses
const storefrontNodes = (file: {
  readonly typesense: z.output<typeof StorefrontFile>;
  readonly storefront?: z.output<typeof StorefrontFile>;
}): z.output<typeof StorefrontFile> => file.storefront ?? file.typesense;

const IndexingSeed = z
  .strictObject({
    ...IndexSettings.partial().shape,
    markets: z.strictObject(MarketsSettings.shape).optional(),
  })
  .superRefine((seed, ctx) => {
    if (seed.indexingMode !== undefined && !isIndexingModeAvailable(seed.indexingMode)) {
      ctx.addIssue({ code: "custom", path: ["indexingMode"], message: UNAVAILABLE_INDEXING_MODE });
    }
  });

const ImportFile = z.strictObject({
  documents_per_request: z.int().positive().default(1000),
  timeout_seconds: z.number().positive().default(3600),
  retry_seconds: z.number().nonnegative().default(300),
});

const BulkFile = z.strictObject({
  poll_seconds: z.number().positive().default(60),
});

// shopify takes at most 250 ids in one argument
const RefetchFile = z.strictObject({
  ids_per_request: z.int().positive().max(250).default(50),
  quiet_seconds: z.number().positive().default(5),
  max_wait_seconds: z.number().positive().default(30),
});

export const ToolConfigFile = z
  .strictObject({
    shop: z.string().regex(SHOP_DOMAIN_PATTERN, { message: "Expected a *.myshopify.com domain" }),
    shopify: z.strictObject({ bulk: BulkFile.prefault({}), refetch: RefetchFile.prefault({}) }).prefault({}),
    typesense: z
      .strictObject({
        nodes: z.array(FileNode).nonempty(),
        nearest_node: FileNode.optional(),
        connection_timeout_seconds: z.number().positive().optional(),
        import: ImportFile.prefault({}),
      })
      .superRefine((typesense, ctx) => {
        typesense.nodes.forEach((node, i) => requireHttps(node, ["nodes", i], ctx));
        if (typesense.nearest_node !== undefined) {
          requireHttps(typesense.nearest_node, ["nearest_node"], ctx);
        }
      }),
    storefront: StorefrontFile.optional(),
    namespace: Namespace.optional(),
    settings: z.strictObject({ indexing: IndexingSeed.optional() }).optional(),
    cleanup_on_uninstall: z.boolean().optional(),
  })
  .superRefine((file, ctx) => {
    const section = file.storefront !== undefined ? "storefront" : "typesense";
    const { nodes, nearest_node } = storefrontNodes(file);
    const check = requireBrowserReachable(file.storefront !== undefined ? "" : ", or set storefront.nodes");
    nodes.forEach((node, i) => check(node, [section, "nodes", i], ctx));
    if (nearest_node !== undefined) {
      check(nearest_node, [section, "nearest_node"], ctx);
    }
  });
export type ToolConfigFile = z.infer<typeof ToolConfigFile>;

const required = z.string({ error: "required" }).min(1, { error: "required" });

const Env = z.object({
  CONFIG_PATH: z.string().min(1).default(DEFAULT_CONFIG_PATH),
  SHOPIFY_API_KEY: required,
  SHOPIFY_API_SECRET: required,
  SHOPIFY_APP_URL: z.url({ error: "required, the public url of the tool" }),
  TYPESENSE_ADMIN_API_KEY: required,
  LOG_LEVEL: LogLevel.default("info"),
});

export interface ToolConfig {
  readonly path: string;
  readonly shop: string;
  readonly nodes: ReadonlyArray<Node>;
  readonly nearestNode: Node | undefined;
  readonly connectionTimeoutSeconds: number | undefined;
  readonly storefront: { readonly nodes: ReadonlyArray<Node>; readonly nearestNode: Node | undefined };
  readonly import: {
    readonly documentsPerRequest: number;
    readonly timeoutSeconds: number;
    readonly retrySeconds: number;
  };
  readonly bulk: { readonly pollSeconds: number };
  readonly refetch: { readonly idsPerRequest: number; readonly quietSeconds: number; readonly maxWaitSeconds: number };
  readonly namespace: Namespace | undefined;
  readonly seeds: { readonly indexing: IndexSettingsSeed };
  readonly cleanupOnUninstall: boolean;
  readonly logLevel: LogLevel;
  readonly appUrl: string;
  readonly shopifyApiKey: string;
  readonly shopifyApiSecret: Redacted;
  readonly typesenseAdminApiKey: Redacted;
}

export const fromFile = (path: string, contents: string): Result<ToolConfigFile, ToolConfigError> =>
  decodeJson(ToolConfigFile, contents, "config file").mapError(
    (error) => new ToolConfigError({ path, message: `invalid config file: ${error.issues.join("; ")}` }),
  );

const readContents = (path: string, read: (path: string) => Promise<string>) =>
  Result.tryPromise({
    try: () => read(path),
    catch: (cause) =>
      new ToolConfigError({
        path,
        message: `cannot read config file (set CONFIG_PATH): ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const decodeEnv = (env: Readonly<Record<string, string | undefined>>) =>
  decode(Env, env, "environment").mapError(
    (error) => new ToolConfigError({ path: "environment", message: `invalid environment: ${error.issues.join("; ")}` }),
  );

const toToolConfig = (vars: z.output<typeof Env>, file: ToolConfigFile): ToolConfig => ({
  path: vars.CONFIG_PATH,
  shop: file.shop,
  nodes: file.typesense.nodes,
  nearestNode: file.typesense.nearest_node,
  connectionTimeoutSeconds: file.typesense.connection_timeout_seconds,
  storefront: { nodes: storefrontNodes(file).nodes, nearestNode: storefrontNodes(file).nearest_node },
  import: {
    documentsPerRequest: file.typesense.import.documents_per_request,
    timeoutSeconds: file.typesense.import.timeout_seconds,
    retrySeconds: file.typesense.import.retry_seconds,
  },
  bulk: { pollSeconds: file.shopify.bulk.poll_seconds },
  refetch: {
    idsPerRequest: file.shopify.refetch.ids_per_request,
    quietSeconds: file.shopify.refetch.quiet_seconds,
    maxWaitSeconds: file.shopify.refetch.max_wait_seconds,
  },
  namespace: file.namespace,
  seeds: { indexing: file.settings?.indexing ?? {} },
  cleanupOnUninstall: file.cleanup_on_uninstall ?? true,
  logLevel: vars.LOG_LEVEL,
  appUrl: vars.SHOPIFY_APP_URL,
  shopifyApiKey: vars.SHOPIFY_API_KEY,
  shopifyApiSecret: new Redacted(vars.SHOPIFY_API_SECRET),
  typesenseAdminApiKey: new Redacted(vars.TYPESENSE_ADMIN_API_KEY),
});

// the env holds the secrets and the file path, the file holds everything else. secrets never leave Redacted
export const loadToolConfig = (
  env: Readonly<Record<string, string | undefined>>,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<Result<ToolConfig, ToolConfigError>> =>
  decodeEnv(env).andThenAsync((vars) =>
    readContents(vars.CONFIG_PATH, read)
      .then(Result.andThen((contents: string) => fromFile(vars.CONFIG_PATH, contents)))
      .then(Result.map((file: ToolConfigFile) => toToolConfig(vars, file))),
  );
