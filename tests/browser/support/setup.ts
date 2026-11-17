import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type FullConfig, request } from "@playwright/test";
import { Result } from "better-result";
import { z } from "zod";
import { connectHelper, helperInstallation, THEME_PREFIX } from "../../../scripts/dev-store/helper";
import { DEFAULT_CONFIG_PATH, fromFile } from "../../../server/config/toolConfig";
import { Gid, gidToId } from "../../../server/domain/ids";
import { decode } from "../../../server/lib/decode";
import { namespaceFor } from "../../../server/typesense/namespace";
import { resourceName } from "../../../server/typesense/naming";
import type { DecodeFailed } from "../../../server/lib/errors";
import { SETUP_PATH, type Setup, type TestTheme } from "./storefront";

const Themes = z.object({
  themes: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string() })) }),
});

const ThemesQuery = `#graphql
  query browserTestThemes($names: [String!]) { themes(first: 50, names: $names) { nodes { id name } } }`;

const ShopId = z.object({ shop: z.object({ id: Gid }) });

const TrialThemes = z.array(z.tuple([z.string().min(1), z.string().regex(/^\d+$/, { error: "expected a theme id" })]));

// prestige and impulse are theme store trials, which no api lists: name=id pairs from .env
const trialThemes = (value: string | undefined): Result<Array<TestTheme>, DecodeFailed> =>
  decode(
    TrialThemes,
    (value ?? "")
      .split(",")
      .map((pair) => pair.trim())
      .filter((pair) => pair !== "")
      .map((pair) => pair.split("=")),
    "SHOPIFY_TEST_TRIAL_THEMES",
  ).map((pairs) => pairs.map(([name, id]) => ({ name, id: Number(id), results: true })));

// a vintage theme has no json templates, so it gets the autocomplete only
const VINTAGE = new Set(["Debut"]);

const skip = (reason: string): Setup => ({
  skip: reason,
  themes: [],
  nodes: [],
  localNodes: [],
  products: null,
  content: false,
});

const prepare = async (baseURL: string, storageState: string): Promise<Setup> => {
  const env = process.env;
  const helper = connectHelper(env);
  if (helper.isErr()) {
    return skip(helper.error.message);
  }
  const trials = trialThemes(env.SHOPIFY_TEST_TRIAL_THEMES);
  if (trials.isErr()) {
    return skip(trials.error.message);
  }
  const password = env.SHOPIFY_STOREFRONT_PASSWORD ?? "";
  if (password === "") {
    return skip("missing SHOPIFY_STOREFRONT_PASSWORD");
  }
  const configPath = env.CONFIG_PATH || DEFAULT_CONFIG_PATH;
  const config = Result.try({
    try: () => readFileSync(configPath, "utf8"),
    catch: () => ({ message: `cannot read the config file at ${configPath}` }),
  }).andThen((text) => fromFile(configPath, text));
  if (config.isErr()) {
    return skip(config.error.message);
  }
  const { admin } = helper.value;
  const installed = await helperInstallation(admin);
  if (installed.isErr()) {
    return skip(`the helper app cannot read the store: ${installed.error.message}`);
  }
  if (!installed.value.scopes.includes("read_themes")) {
    return skip("the helper app lacks read_themes, run pnpm store:helper");
  }
  const listed = await admin.graphql(ThemesQuery, { variables: { names: [`${THEME_PREFIX} *`] }, schema: Themes });
  if (listed.isErr()) {
    return skip(`cannot list the test themes: ${listed.error.message}`);
  }
  const copies = listed.value.themes.nodes.map((theme): TestTheme => {
    const name = theme.name.slice(THEME_PREFIX.length + 1).split(" ")[0] ?? theme.name;
    return { name, id: Number(theme.id.split("/").pop()), results: !VINTAGE.has(name) };
  });

  const storefront = await request.newContext({ baseURL });
  try {
    await storefront.post("/password", { form: { form_type: "storefront_password", utf8: "✓", password } });
    // a locked storefront sends every page back to /password
    const home = await storefront.get("/", { maxRedirects: 0 });
    if (home.status() !== 200) {
      throw new Error("the storefront refused SHOPIFY_STOREFRONT_PASSWORD");
    }
    await storefront.storageState({ path: storageState });
  } finally {
    await storefront.dispose();
  }

  const shopId = await admin.graphql(
    `#graphql
    query browserTestShop { shop { id } }`,
    { schema: ShopId },
  );
  if (shopId.isErr()) {
    return skip(`the helper app cannot read the shop: ${shopId.error.message}`);
  }
  const [server] = config.value.typesense.nodes;
  const products =
    server === undefined
      ? null
      : {
          alias: resourceName(namespaceFor(config.value.namespace, gidToId(shopId.value.shop.id)), "products"),
          url: `${server.protocol}://${server.host}:${server.port}${server.path ?? ""}`,
        };

  const { nodes, nearest_node } = config.value.storefront ?? config.value.typesense;
  const searched = nearest_node === undefined ? nodes : [nearest_node, ...nodes];
  const indexing = config.value.settings?.indexing;
  return {
    skip: null,
    themes: [...copies, ...trials.value],
    nodes: searched.map((node) => `${node.host}:${node.port}`),
    localNodes: searched.filter((node) => node.protocol === "http").map((node) => `${node.host}:${node.port}`),
    products,
    content: indexing !== undefined && indexing.articles && indexing.pages,
  };
};

// signs in to the storefront once, and lists the themes the tests run on
export default async function setup(config: FullConfig): Promise<void> {
  const use = config.projects[0]?.use ?? {};
  const baseURL = use.baseURL ?? "";
  const storageState = typeof use.storageState === "string" ? use.storageState : "";
  mkdirSync(dirname(storageState), { recursive: true });
  // the tests read the stored state even when they skip
  writeFileSync(storageState, JSON.stringify({ cookies: [], origins: [] }));
  writeFileSync(SETUP_PATH, JSON.stringify(await prepare(baseURL, storageState), null, 2));
}
