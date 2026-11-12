import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { fromFile } from "@server/config/toolConfig";
import { defaultIndexSettings } from "@server/domain/indexSettings";

// pnpm dev loads the app again after an edit to a module it imports, and the new app reads the config file and runs
// its startup steps
const APP_MODULE = new URL("../../../server/app.ts", import.meta.url);

export const reloadApp = () => {
  const now = new Date();
  utimesSync(APP_MODULE, now, now);
};

const ConfigFile = z.looseObject({
  shopify: z.looseObject({ reconcile: z.looseObject({}).optional() }).optional(),
  settings: z
    .looseObject({ indexing: z.looseObject({ ignoreTags: z.array(z.string()).optional() }).optional() })
    .optional(),
});
type ConfigFile = z.infer<typeof ConfigFile>;

export interface EditedConfig {
  // puts the file back as it was and reloads the app, once
  restore(): void;
}

// writes the config file pnpm dev reads and reloads the app
const editConfig = (path: string, edit: (file: ConfigFile) => ConfigFile): EditedConfig => {
  const original = readFileSync(path, "utf8");
  const edited = `${JSON.stringify(edit(ConfigFile.parse(JSON.parse(original))), null, 2)}\n`;
  // a bad edit fails here and names the key, not later as an app that never loads
  const checked = fromFile(path, edited);
  if (checked.isErr()) {
    throw checked.error;
  }
  try {
    writeFileSync(path, edited);
    reloadApp();
  } catch (cause) {
    writeFileSync(path, original);
    throw cause;
  }
  let restored = false;
  return {
    restore: () => {
      if (restored) {
        return;
      }
      writeFileSync(path, original);
      reloadApp();
      restored = true;
    },
  };
};

export const ignoreMoreTags = (path: string, tags: ReadonlyArray<string>): EditedConfig =>
  editConfig(path, (file) => {
    const indexing = file.settings?.indexing;
    return {
      ...file,
      settings: {
        ...file.settings,
        indexing: { ...indexing, ignoreTags: [...(indexing?.ignoreTags ?? defaultIndexSettings.ignoreTags), ...tags] },
      },
    };
  });

export const setContentInterval = (path: string, minutes: number): EditedConfig =>
  editConfig(path, (file) => ({
    ...file,
    shopify: { ...file.shopify, reconcile: { ...file.shopify?.reconcile, content_interval_minutes: minutes } },
  }));
