import { readFileSync } from "node:fs";
import { Result } from "better-result";
import { z } from "zod";
import { DEFAULT_CONFIG_PATH, fromFile } from "@server/config/toolConfig";
import { Gid, gidToId } from "@server/domain/ids";
import type { ShopifyAdmin } from "@server/shopify/admin";
import { createCatalog } from "@server/shopify/catalog";
import { namespaceFor } from "@server/typesense/namespace";
import { connectHelper, helperInstallation } from "../../../scripts/dev-store/helper";
import { CONTENT_SCOPE, REQUIRED_SCOPES } from "./store";
import { readIndex, type TypesenseIndex } from "./typesense";

export interface E2eEnvironment {
  readonly shop: string;
  readonly admin: ShopifyAdmin;
  readonly index: TypesenseIndex;
  readonly publicationId: string;
  // why the content test cannot run, null when it can. a failed content build fails it, not skips it
  readonly contentSkip: string | null;
  // how often the app reconciles content, from its config file
  readonly contentIntervalMs: number;
  // the config file pnpm dev reads
  readonly configPath: string;
}

export type Preflight =
  | { readonly ok: true; readonly env: E2eEnvironment }
  | { readonly ok: false; readonly reason: string };

const skip = (reason: string): Preflight => ({ ok: false, reason });

// the app reads it with its shop details, which also need read_locales
const ShopQuery = `#graphql
  query e2eShop { shop { id } }`;

const ShopId = z.object({ shop: z.object({ id: Gid }) });

const readConfig = (path: string) =>
  Result.try({
    try: () => readFileSync(path, "utf8"),
    catch: (cause) => ({
      message: `cannot read the app config at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  }).andThen((contents) => fromFile(path, contents));

// everything the run needs, or the first reason it cannot run
export const preflight = async (env: Readonly<Record<string, string | undefined>>): Promise<Preflight> => {
  const helper = connectHelper(env);
  if (helper.isErr()) {
    return skip(helper.error.message);
  }
  const { shop, admin } = helper.value;
  const apiKey = env.TYPESENSE_ADMIN_API_KEY ?? "";
  if (apiKey === "") {
    return skip("missing TYPESENSE_ADMIN_API_KEY");
  }

  const configPath = env.CONFIG_PATH || DEFAULT_CONFIG_PATH;
  const config = readConfig(configPath);
  if (config.isErr()) {
    return skip(config.error.message);
  }
  if (config.value.shop !== shop) {
    return skip(`the app config is for ${config.value.shop}, the helper app writes to ${shop}`);
  }

  const installed = await helperInstallation(admin);
  if (installed.isErr()) {
    return skip(`the helper app cannot read ${shop}: ${installed.error.message}`);
  }
  const lacking = REQUIRED_SCOPES.filter((scope) => !installed.value.scopes.includes(scope));
  if (lacking.length > 0) {
    return skip(`the helper app lacks ${lacking.join(", ")}, run pnpm store:helper`);
  }
  const shopId = await admin.graphql(ShopQuery, { schema: ShopId }).then(Result.map((data) => gidToId(data.shop.id)));
  if (shopId.isErr()) {
    return skip(`the helper app cannot read ${shop}: ${shopId.error.message}`);
  }
  const publicationId = await createCatalog({ admin, settings: { idsPerRequest: 50 } }).onlineStorePublicationId();
  if (publicationId.isErr()) {
    return skip(publicationId.error.message);
  }

  const index = readIndex(config.value.typesense.nodes, apiKey, namespaceFor(config.value.namespace, shopId.value));
  const healthy = await index.healthy();
  if (healthy.isErr() || !healthy.value) {
    return skip(`typesense is not healthy: ${healthy.isErr() ? healthy.error.message : "health answered false"}`);
  }
  const built = await index.built();
  if (built.isErr() || !built.value) {
    return skip(`${index.productsAlias} or ${index.metaCollection} is missing, start the app with pnpm dev first`);
  }

  const indexing = config.value.settings?.indexing;
  const contentSkip =
    indexing?.articles !== true || !indexing.pages
      ? `the app config at ${configPath} does not turn articles and pages on`
      : installed.value.scopes.includes(CONTENT_SCOPE)
        ? null
        : `the helper app lacks ${CONTENT_SCOPE}, run pnpm store:helper`;

  return {
    ok: true,
    env: {
      shop,
      admin,
      index,
      publicationId: publicationId.value,
      contentSkip,
      contentIntervalMs: config.value.shopify.reconcile.content_interval_minutes * 60_000,
      configPath,
    },
  };
};
