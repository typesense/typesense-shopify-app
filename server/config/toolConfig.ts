import { readFile } from "node:fs/promises";
import { Result } from "better-result";
import { z } from "zod";
import { CONNECTION_TIMEOUT_SECONDS, isLoopbackHost, isPrivateHost, Namespace, Node } from "../domain/connection";
import { SHOP_DOMAIN_PATTERN } from "../domain/ids";
import { defaultIndexSettings } from "../domain/indexSettings";
import { decode, decodeJson } from "../lib/decode";
import { LogLevel } from "../lib/log";
import { Redacted } from "../lib/redacted";
import { ToolConfigError } from "./errors";

export const DEFAULT_CONFIG_PATH = "./typesense-shopify.json";

// every object in the file is strict, so a misspelt key is named instead of ignored. the descriptions are the
// configuration reference, which pnpm docs:config writes
const FileNode = z.strictObject(Node.shape).meta({ id: "node" });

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
  nodes: z.array(FileNode).nonempty().meta({
    description:
      "The nodes shoppers' browsers search. Each must use https, or a loopback host for development, since the storefront's https pages call them.",
  }),
  nearest_node: FileNode.optional().meta({ description: "The node browsers try before the others." }),
});

// without a storefront section the storefront gets the nodes the server uses
const storefrontNodes = (file: {
  readonly typesense: z.output<typeof StorefrontFile>;
  readonly storefront?: z.output<typeof StorefrontFile>;
}): z.output<typeof StorefrontFile> => file.storefront ?? file.typesense;

// only the settings this release reads, so no key is accepted and ignored. a release adds a key with its reader
const IndexingSeed = z.strictObject({
  collections: z.boolean().default(defaultIndexSettings.collections).meta({
    description:
      "Index collections and each product's collections, for the autocomplete's collection results and the Search results block on collection pages. With `false` the block leaves every collection page but Shopify's built-in `/collections/all` to the theme.",
  }),
  articles: z.boolean().default(defaultIndexSettings.articles).meta({
    description:
      "Index published blog posts, for the autocomplete's blog post results. Shopify sends no webhook for them, so they are reconciled every `shopify.reconcile.content_interval_minutes` minutes.",
  }),
  pages: z.boolean().default(defaultIndexSettings.pages).meta({
    description:
      "Index published pages, for the autocomplete's page results. Shopify sends no webhook for them, so they are reconciled every `shopify.reconcile.content_interval_minutes` minutes.",
  }),
  namedTags: z.boolean().default(defaultIndexSettings.namedTags).meta({
    description:
      "Index `name:value` tags on products and blog posts as typed fields for your own queries, in place of `tags`, so search and the storefront's Tags filter no longer see them. Text goes in `named_tags.<name>`, `name:encoded:<text>` URL-decoded in `named_tags.<name>`, `name:number:<n>` in `named_numbers.<name>` as 32-bit floats (about seven significant digits), and `name:boolean:true` or `false` in `named_booleans.<name>`. Leading `[Option:value]` scopes, such as `[Color:Red]` or `[Color:Re*]`, limit a tag to the variants whose options match them all. A dot in a name becomes `_`, and when several tags share a name the last one that applies wins. A number or boolean tag that does not parse stays in `tags`.",
  }),
  ignoreTags: z
    .array(z.string())
    .default([...defaultIndexSettings.ignoreTags])
    .meta({
      description:
        "Products and blog posts with any of these tags are left out of the index. Tags match whatever their case and surrounding spaces.",
    }),
});

const ImportFile = z.strictObject({
  documents_per_request: z
    .int()
    .positive()
    .default(1000)
    .meta({ description: "Documents sent in one import request." }),
  timeout_seconds: z.number().positive().default(3600).meta({ description: "How long one import request may take." }),
  retry_seconds: z.number().nonnegative().default(300).meta({
    description:
      "After the client's own retries a second apart, an import request that fails with a 502, 503 or 504 or loses its connection is retried after a random 10 to 60 seconds, and no such retry starts later than this after the first try. 0 turns these later retries off.",
  }),
});

const BulkFile = z.strictObject({
  poll_seconds: z
    .number()
    .positive()
    .default(60)
    .meta({ description: "How often a running bulk export is checked. Shopify names no interval." }),
});

// shopify takes at most 250 ids in one argument
const RefetchFile = z.strictObject({
  ids_per_request: z
    .int()
    .positive()
    .max(250)
    .default(50)
    .meta({ description: "Ids in one Admin API request that reads records by id, for refetches and reconciles." }),
  quiet_seconds: z
    .number()
    .positive()
    .default(5)
    .meta({ description: "Changed records are read again this long after the last change reported." }),
  max_wait_seconds: z.number().positive().default(30).meta({
    description: "Or this long after the first, so a steady stream of changes is still read.",
  }),
});

// cron steps restart every hour, so only a divisor of 60 runs evenly
const ReconcileFile = z.strictObject({
  content_interval_minutes: z
    .int()
    .min(1)
    .max(60)
    .refine((minutes) => 60 % minutes === 0, { error: "must divide 60" })
    .default(15)
    .meta({
      description:
        "How often what Shopify sends no webhook for is read again: blog posts and pages, compared with the index to remove deleted ones, and products changed since or using an edited metaobject. Minutes that divide 60: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or 60.",
    }),
});

export const ToolConfigFile = z
  .strictObject({
    shop: z
      .string()
      .regex(SHOP_DOMAIN_PATTERN, { message: "Expected a *.myshopify.com domain" })
      .meta({ description: "The store's `*.myshopify.com` domain." }),
    shopify: z
      .strictObject({
        bulk: BulkFile.prefault({}).meta({ description: "Bulk exports, which full reindexes read." }),
        refetch: RefetchFile.prefault({}).meta({
          description: "How the products, collections and inventory that webhooks report as changed are read again.",
        }),
        reconcile: ReconcileFile.prefault({}).meta({
          description: "Scheduled comparisons with Shopify, for what no webhook reports.",
        }),
      })
      .prefault({})
      .meta({ description: "Shopify Admin API settings." }),
    typesense: z
      .strictObject({
        nodes: z.array(FileNode).nonempty().meta({
          description:
            "The cluster's nodes. Each must use https unless its host is local or on a private network, since the admin key goes with every request. Shoppers' browsers search these nodes too, so a private http node needs `storefront` set.",
        }),
        nearest_node: FileNode.optional().meta({
          description: "The node tried before the others, such as a Typesense Cloud search delivery network address.",
        }),
        connection_timeout_seconds: z.number().positive().default(CONNECTION_TIMEOUT_SECONDS).meta({
          description:
            "How long one attempt at a request to Typesense may take, other than an import. A request that meets a server error or loses its connection is tried again, so it can take longer.",
        }),
        import: ImportFile.prefault({}).meta({
          description: "Import requests, which full reindexes, refetches and reconciles send.",
        }),
      })
      .superRefine((typesense, ctx) => {
        typesense.nodes.forEach((node, i) => requireHttps(node, ["nodes", i], ctx));
        if (typesense.nearest_node !== undefined) {
          requireHttps(typesense.nearest_node, ["nearest_node"], ctx);
        }
      })
      .meta({ description: "The cluster the tool writes to." }),
    storefront: StorefrontFile.optional().meta({
      description:
        "Where shoppers' browsers search, when they cannot reach `typesense.nodes`, such as a cluster on a private network. Defaults to `typesense`.",
    }),
    namespace: Namespace.optional().meta({
      description:
        "Prefix of the collections and aliases the tool creates, which also bounds what its search key can read: a lowercase letter, then up to 23 lowercase letters or digits. Defaults to `s` and the shop's numeric id.",
    }),
    settings: z
      .strictObject({
        indexing: IndexingSeed.optional().meta({
          description:
            "What is indexed. When the tool starts with a `collections`, `namedTags` or `ignoreTags` that changes the products or blog posts from their last build, it rebuilds them.",
        }),
      })
      .optional()
      .meta({ description: "The settings the tool runs with." }),
    cleanup_on_uninstall: z.boolean().default(true).meta({
      description:
        "Delete every collection and alias whose name starts with `<namespace>_`, and the search key, from the cluster when the app is uninstalled. With `false` they stay until Shopify sends `shop/redact` 48 hours after the uninstall, and the tool, if it still runs then, deletes them. Neither delivery deletes anything while the Admin API answers it, as it does once the app is installed again. When the Admin API cannot be reached, is throttled or answers with a server error, they stay too, and Shopify sends the delivery again. The admin key is never deleted.",
    }),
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

export const Env = z.object({
  CONFIG_PATH: z.string().min(1).default(DEFAULT_CONFIG_PATH).meta({ description: "Path of the config file." }),
  SHOPIFY_API_KEY: required.meta({ description: "Client id of the Shopify app." }),
  SHOPIFY_API_SECRET: required.meta({ description: "Client secret of the Shopify app." }),
  SHOPIFY_APP_URL: z
    .url({ error: "required, the public url of the tool" })
    .meta({ description: "The tool's public URL, as in the app's `application_url`." }),
  TYPESENSE_ADMIN_API_KEY: required.meta({ description: "An admin API key for the cluster." }),
  LOG_LEVEL: LogLevel.default("info").meta({ description: "The lowest level written to the log." }),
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
  readonly reconcile: { readonly contentIntervalMinutes: number };
  readonly namespace: Namespace | undefined;
  readonly seeds: { readonly indexing: Partial<z.output<typeof IndexingSeed>> };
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
  reconcile: { contentIntervalMinutes: file.shopify.reconcile.content_interval_minutes },
  namespace: file.namespace,
  seeds: { indexing: file.settings?.indexing ?? {} },
  cleanupOnUninstall: file.cleanup_on_uninstall,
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
