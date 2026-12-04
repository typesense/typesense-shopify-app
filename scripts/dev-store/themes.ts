import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Result } from "better-result";
import { z } from "zod";
import { decode, decodeJson } from "../../server/lib/decode";
import type { ShopifyAdmin } from "../../server/shopify/admin";
import { connectHelper, type HelperError, run, THEME_PREFIX } from "./helper";

type Source =
  | { readonly kind: "github"; readonly repo: string; readonly commit: string; readonly version: string }
  // a theme already in the store's library, found by the name in its settings schema
  | { readonly kind: "store" };

interface ThemePlan {
  readonly name: string;
  readonly source: Source;
  // the section type in this theme that takes app blocks on the results templates, null for a vintage theme
  readonly appsSection: string | null;
}

// prestige and impulse are theme store trials, which neither the cli nor the admin api can reach. CONTRIBUTING.md
// says how to set them up
const THEMES: ReadonlyArray<ThemePlan> = [
  {
    name: "Dawn",
    source: {
      kind: "github",
      repo: "Shopify/dawn",
      commit: "e9ac9c0f0b289da643164f4080380bd11ed27519",
      version: "16.1.1",
    },
    appsSection: "apps",
  },
  {
    name: "Horizon",
    source: {
      kind: "github",
      repo: "Shopify/horizon",
      commit: "b2b74b0ade1ca0bf9a22b60aad5df2b49c20cd7a",
      version: "4.4.0",
    },
    appsSection: "_blocks",
  },
  { name: "Debut", source: { kind: "store" }, appsSection: null },
];

const CACHE = join(".cache", "themes");

interface Failure {
  readonly message: string;
}

const fail = (message: string): Result<never, Failure> => Result.err({ message });

const shopifyCli = (shop: string, args: ReadonlyArray<string>): Result<string, Failure> => {
  const done = spawnSync("shopify", [...args, "--store", shop], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return done.status === 0
    ? Result.ok(done.stdout)
    : fail(`shopify ${args.slice(0, 2).join(" ")} exited with ${done.status ?? done.signal}: ${done.stderr.trim()}`);
};

const StoreTheme = z.object({ id: z.number(), name: z.string(), role: z.string() });
type StoreTheme = z.infer<typeof StoreTheme>;

const listThemes = (shop: string): Result<Array<StoreTheme>, Failure> =>
  shopifyCli(shop, ["theme", "list", "--json"]).andThen((out) =>
    decodeJson(z.array(StoreTheme), out, "shopify theme list").mapError((error) => ({ message: error.message })),
  );

// shopify writes a comment above the json in some theme files
// a pulled theme json file, after the comment shopify puts at its top
const parseThemeJson = <S extends z.ZodType>(
  schema: S,
  pulled: ReadonlyMap<string, string>,
  path: string,
): Result<z.output<S>, Failure> => {
  const text = pulled.get(path);
  return text === undefined
    ? fail(`the theme has no ${path}`)
    : decodeJson(schema, text.replace(/^\s*\/\*[\s\S]*?\*\//, ""), path).mapError((error) => ({
        message: error.message,
      }));
};

const pullFiles = (
  shop: string,
  themeId: number,
  files: ReadonlyArray<string>,
): Result<Map<string, string>, Failure> => {
  const directory = mkdtempSync(join(tmpdir(), "ts-theme-"));
  try {
    return shopifyCli(shop, [
      "theme",
      "pull",
      "--theme",
      String(themeId),
      "--path",
      directory,
      ...files.flatMap((file) => ["--only", file]),
    ]).map(
      () =>
        new Map(
          files.flatMap((file) => {
            const path = join(directory, file);
            return existsSync(path) ? [[file, readFileSync(path, "utf8")] as const] : [];
          }),
        ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const pushFiles = (shop: string, themeId: number, files: ReadonlyMap<string, string>): Result<void, Failure> => {
  const directory = mkdtempSync(join(tmpdir(), "ts-theme-"));
  try {
    for (const [file, contents] of files) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      writeFileSync(join(directory, file), contents);
    }
    return shopifyCli(shop, [
      "theme",
      "push",
      "--theme",
      String(themeId),
      "--path",
      directory,
      "--nodelete",
      ...[...files.keys()].flatMap((file) => ["--only", file]),
    ]).map(() => undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

// other entries vary between themes, only theme_info is read
const ThemeInfo = z.object({ name: z.literal("theme_info"), theme_name: z.string(), theme_version: z.string() });

const schemaInfo = (shop: string, themeId: number) =>
  pullFiles(shop, themeId, ["config/settings_schema.json"])
    .andThen((files) => parseThemeJson(z.array(z.unknown()), files, "config/settings_schema.json"))
    .andThen((entries) => {
      const entry = entries.find(
        (candidate) => z.object({ name: z.literal("theme_info") }).safeParse(candidate).success,
      );
      return entry === undefined
        ? Result.ok(null)
        : decode(ThemeInfo, entry, "theme_info in config/settings_schema.json")
            .map((info) => ({ name: info.theme_name, version: info.theme_version }))
            .mapError((error) => ({ message: error.message }));
    });

// extracted beside the cache entry and renamed into it, so the entry is always a whole theme
const download = async (source: Extract<Source, { kind: "github" }>): Promise<Result<string, Failure>> => {
  const directory = join(CACHE, `${source.repo.replace("/", "-")}-${source.commit}`);
  if (existsSync(directory)) {
    return Result.ok(directory);
  }
  const what = `${source.repo} at ${source.commit}`;
  const response = await Result.tryPromise({
    try: () => fetch(`https://codeload.github.com/${source.repo}/tar.gz/${source.commit}`),
    catch: (cause) => ({ message: `downloading ${what} failed: ${String(cause)}` }),
  });
  if (response.isErr()) {
    return response;
  }
  if (!response.value.ok) {
    return fail(`downloading ${what} answered ${response.value.status}`);
  }
  const body = await Result.tryPromise({
    try: () => response.value.arrayBuffer(),
    catch: (cause) => ({ message: `downloading ${what} failed: ${String(cause)}` }),
  });
  if (body.isErr()) {
    return body;
  }
  const partial = `${directory}.partial`;
  const archive = `${directory}.tar.gz`;
  try {
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    writeFileSync(archive, Buffer.from(body.value));
    const extract = spawnSync("tar", ["-xzf", archive, "-C", partial, "--strip-components=1"], { stdio: "inherit" });
    if (extract.status !== 0) {
      return fail(`extracting ${source.repo} failed`);
    }
    renameSync(partial, directory);
    return Result.ok(directory);
  } finally {
    rmSync(archive, { force: true });
    rmSync(partial, { recursive: true, force: true });
  }
};

const copyName = (name: string, version: string) => `${THEME_PREFIX} ${name} ${version}`;

// the test copy of one theme, made the first time and reused after
const ensureCopy = async (
  shop: string,
  plan: ThemePlan,
  themes: ReadonlyArray<StoreTheme>,
): Promise<Result<StoreTheme, Failure>> => {
  if (plan.source.kind === "github") {
    const name = copyName(plan.name, plan.source.version);
    const existing = themes.find((theme) => theme.name === name);
    if (existing !== undefined) {
      return Result.ok(existing);
    }
    const directory = await download(plan.source);
    if (directory.isErr()) {
      return directory;
    }
    console.log(`  pushing ${name} from ${plan.source.repo}`);
    const pushed = shopifyCli(shop, [
      "theme",
      "push",
      "--unpublished",
      "--theme",
      name,
      "--path",
      directory.value,
      "--json",
    ]);
    if (pushed.isErr()) {
      // a push that stopped part way leaves a copy a rerun would take as whole
      const removed = listThemes(shop)
        .map((after) => after.find((theme) => theme.name === name))
        .andThen((partial) =>
          partial === undefined
            ? Result.ok("")
            : shopifyCli(shop, ["theme", "delete", "--theme", String(partial.id), "--force"]),
        );
      return removed.isOk()
        ? pushed
        : fail(`${pushed.error.message}, and deleting what it left failed: delete ${name} by hand before the next run`);
    }
    return listThemes(shop).andThen((after) => {
      const made = after.find((theme) => theme.name === name);
      return made === undefined ? fail(`pushed ${name}, but the store does not list it`) : Result.ok(made);
    });
  }

  // a vintage theme gets no new versions, so any copy of it will do, with or without the original
  const copy = themes.find((theme) => theme.name.startsWith(`${THEME_PREFIX} ${plan.name} `));
  if (copy !== undefined) {
    return Result.ok(copy);
  }
  for (const theme of themes) {
    if (theme.name.startsWith(THEME_PREFIX) || theme.role === "development") {
      continue;
    }
    const info = schemaInfo(shop, theme.id);
    if (info.isErr()) {
      return info;
    }
    if (info.value?.name !== plan.name) {
      continue;
    }
    const name = copyName(plan.name, info.value.version);
    const existing = themes.find((candidate) => candidate.name === name);
    if (existing !== undefined) {
      return Result.ok(existing);
    }
    console.log(`  duplicating ${theme.name} as ${name}`);
    return shopifyCli(shop, ["theme", "duplicate", "--theme", String(theme.id), "--name", name, "--json", "--force"])
      .andThen(() => listThemes(shop))
      .andThen((after) => {
        const made = after.find((candidate) => candidate.name === name);
        return made === undefined
          ? fail(`duplicated ${theme.name}, but the store does not list ${name}`)
          : Result.ok(made);
      });
  }
  return fail(`no ${plan.name} theme in the store's library to copy`);
};

interface AppBlocks {
  readonly embed: string;
  readonly results: string;
}

const embedPattern = (handle: string) => new RegExp(`"(shopify://apps/${handle}/blocks/search/[0-9a-f-]+)"`);

// the extension's id has no api, so it is read from a theme where the embed was turned on once
const findAppBlocks = (
  shop: string,
  handle: string,
  copies: ReadonlyArray<StoreTheme>,
): Result<AppBlocks | null, Failure> => {
  for (const copy of copies) {
    const files = pullFiles(shop, copy.id, ["config/settings_data.json"]);
    if (files.isErr()) {
      return files;
    }
    const match = embedPattern(handle).exec(files.value.get("config/settings_data.json") ?? "");
    if (match?.[1] !== undefined) {
      return Result.ok({ embed: match[1], results: match[1].replace("/blocks/search/", "/blocks/instantsearch/") });
    }
  }
  return Result.ok(null);
};

const BlockMap = z.record(
  z.string(),
  z
    .object({
      type: z.string(),
      disabled: z.boolean().optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    })
    .loose(),
);

// current is an object once the theme is saved, a preset's name before
const SettingsData = z.object({ current: z.object({ blocks: BlockMap.optional() }).loose() }).loose();

// only the app under test acts on a test copy
const withEmbed = (settingsData: z.infer<typeof SettingsData>, blocks: AppBlocks): Record<string, unknown> => {
  const current = settingsData.current;
  const existing = current.blocks ?? {};
  const others = Object.fromEntries(
    Object.entries(existing)
      .filter(([, block]) => block.type !== blocks.embed)
      .map(([key, block]) => [key, block.type.startsWith("shopify://apps/") ? { ...block, disabled: true } : block]),
  );
  const ours = Object.entries(existing).find(([, block]) => block.type === blocks.embed);
  return {
    ...settingsData,
    current: {
      ...current,
      blocks: {
        ...others,
        [ours?.[0] ?? "typesense_search"]: { settings: {}, ...ours?.[1], type: blocks.embed, disabled: false },
      },
    },
  };
};

const Section = z
  .object({
    type: z.string(),
    disabled: z.boolean().optional(),
    blocks: BlockMap.optional(),
    block_order: z.array(z.string()).optional(),
  })
  .loose();

// loose, so a rewrite keeps the keys this script does not read
const Template = z.object({ sections: z.record(z.string(), Section), order: z.array(z.string()) }).loose();

// the templates the results block goes on
const RESULTS_TEMPLATES = ["templates/search.json", "templates/collection.json"];

// the results block in its own section after the theme's main one, which the block hides
const withResults = (
  template: z.infer<typeof Template>,
  appsSection: string,
  blocks: AppBlocks,
): z.infer<typeof Template> | null => {
  const showsResults = (section: z.infer<typeof Section> | undefined) =>
    section !== undefined &&
    section.disabled !== true &&
    Object.entries(section.blocks ?? {}).some(
      ([id, block]) =>
        block.type === blocks.results && block.disabled !== true && (section.block_order?.includes(id) ?? true),
    );
  if (template.order.some((id) => showsResults(template.sections[id]))) {
    return null;
  }
  // the section this script adds is replaced whole, when it was turned off or left out of the order
  const key = "typesense_results";
  const sections = Object.fromEntries(Object.entries(template.sections).filter(([id]) => id !== key));
  const order = template.order.filter((id) => id !== key);
  const main = order.indexOf("main");
  order.splice(main === -1 ? order.length : main + 1, 0, key);
  return {
    ...template,
    sections: {
      ...sections,
      [key]: {
        type: appsSection,
        blocks: { typesense_instantsearch: { type: blocks.results, settings: {} } },
        block_order: ["typesense_instantsearch"],
        settings: {},
      },
    },
    order,
  };
};

// a copy of the collection template whose results block shows the app's own filters, which the browser tests open
// with view=ts-own-filters
const OWN_FILTERS_TEMPLATE = "templates/collection.ts-own-filters.json";

const withOwnFilters = (template: z.infer<typeof Template>, blocks: AppBlocks): z.infer<typeof Template> => ({
  ...template,
  sections: Object.fromEntries(
    Object.entries(template.sections).map(([id, section]) => [
      id,
      section.blocks === undefined
        ? section
        : {
            ...section,
            blocks: Object.fromEntries(
              Object.entries(section.blocks).map(([key, block]) => [
                key,
                block.type === blocks.results
                  ? { ...block, settings: { ...block.settings, filter_source: "app" } }
                  : block,
              ]),
            ),
          },
    ]),
  ),
});

const sortedKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortedKeys)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([key, inner]) => [key, sortedKeys(inner)]),
        )
      : value;

// decoding reorders keys, which says nothing about whether the theme changed
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(sortedKeys(a)) === JSON.stringify(sortedKeys(b));

const configure = (shop: string, copy: StoreTheme, plan: ThemePlan, blocks: AppBlocks): Result<void, Failure> => {
  const files = [
    "config/settings_data.json",
    ...(plan.appsSection === null ? [] : [...RESULTS_TEMPLATES, OWN_FILTERS_TEMPLATE]),
  ];
  return pullFiles(shop, copy.id, files).andThen((pulled) => {
    const changed = new Map<string, string>();
    const settings = parseThemeJson(SettingsData, pulled, "config/settings_data.json");
    if (settings.isErr()) {
      return settings;
    }
    const embedded = withEmbed(settings.value, blocks);
    if (!sameJson(embedded, settings.value)) {
      changed.set("config/settings_data.json", JSON.stringify(embedded, null, 2));
    }
    for (const path of plan.appsSection === null ? [] : RESULTS_TEMPLATES) {
      const template = parseThemeJson(Template, pulled, path).map((parsed) =>
        withResults(parsed, plan.appsSection ?? "", blocks),
      );
      if (template.isErr()) {
        return template;
      }
      if (template.value !== null) {
        changed.set(path, JSON.stringify(template.value, null, 2));
      }
    }
    if (plan.appsSection !== null) {
      const collection = parseThemeJson(Template, pulled, "templates/collection.json");
      if (collection.isErr()) {
        return collection;
      }
      const own = withOwnFilters(withResults(collection.value, plan.appsSection, blocks) ?? collection.value, blocks);
      const existing = pulled.has(OWN_FILTERS_TEMPLATE)
        ? parseThemeJson(Template, pulled, OWN_FILTERS_TEMPLATE)
        : Result.ok(null);
      if (existing.isErr()) {
        return existing;
      }
      if (existing.value === null || !sameJson(own, existing.value)) {
        changed.set(OWN_FILTERS_TEMPLATE, JSON.stringify(own, null, 2));
      }
    }
    if (changed.size === 0) {
      console.log(`  ${copy.name}: set up already`);
      return Result.ok(undefined);
    }
    console.log(`  ${copy.name}: writing ${[...changed.keys()].join(", ")}`);
    return pushFiles(shop, copy.id, changed);
  });
};

const AppByKey = z.object({ appByKey: z.object({ handle: z.string() }).nullable() });

const appHandle = (admin: ShopifyAdmin, clientId: string): Promise<Result<string, HelperError | Failure>> =>
  admin
    .graphql(`#graphql\n  query devStoreApp($key: String!) { appByKey(apiKey: $key) { handle } }`, {
      variables: { key: clientId },
      schema: AppByKey,
    })
    .then((read) =>
      read.andThen((data) =>
        data.appByKey === null
          ? fail(`no app with client id ${clientId} on the store`)
          : Result.ok(data.appByKey.handle),
      ),
    );

// the app pnpm dev runs, from the linked config
const linkedClientId = (): Result<string, Failure> => {
  const match = /^client_id\s*=\s*"([^"]+)"/m.exec(
    existsSync("shopify.app.toml") ? readFileSync("shopify.app.toml", "utf8") : "",
  );
  return match?.[1] === undefined ? fail("no client_id in shopify.app.toml, link the app first") : Result.ok(match[1]);
};

run(async () => {
  const helper = connectHelper(process.env);
  if (helper.isErr()) {
    return helper;
  }
  const { admin, shop } = helper.value;
  const clientId = linkedClientId();
  if (clientId.isErr()) {
    return clientId;
  }
  const handle = await appHandle(admin, clientId.value);
  if (handle.isErr()) {
    return handle;
  }
  console.log(`setting up test themes on ${shop} for ${handle.value}`);

  const themes = listThemes(shop);
  if (themes.isErr()) {
    return themes;
  }
  const copies: Array<{ plan: ThemePlan; copy: StoreTheme }> = [];
  for (const plan of THEMES) {
    const copy = await ensureCopy(shop, plan, themes.value);
    if (copy.isErr()) {
      return copy;
    }
    copies.push({ plan, copy: copy.value });
  }

  const blocks = findAppBlocks(
    shop,
    handle.value,
    copies.map((entry) => entry.copy),
  );
  if (blocks.isErr()) {
    return blocks;
  }
  if (blocks.value === null) {
    const first = copies[0]?.copy;
    const store = shop.replace(".myshopify.com", "");
    return fail(
      `no theme has the ${handle.value} embed yet, and its block id has no api. Turn it on once and save: https://admin.shopify.com/store/${store}/themes/${first?.id ?? ""}/editor?context=apps&activateAppId=${clientId.value}/search, then run this again`,
    );
  }
  for (const { plan, copy } of copies) {
    const done = configure(shop, copy, plan, blocks.value);
    if (done.isErr()) {
      return done;
    }
  }
  console.log(`\n${copies.map((entry) => `${entry.copy.name}: ${entry.copy.id}`).join("\n")}`);
  return Result.ok(undefined);
});
