import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { defaultIndexSettings } from "@server/domain/indexSettings";

// pnpm dev loads the app again after an edit to a module it imports, and the new app reads the config file and runs
// its startup steps
const APP_MODULE = new URL("../../../server/app.ts", import.meta.url);

export const reloadApp = () => {
  const now = new Date();
  utimesSync(APP_MODULE, now, now);
};

const ConfigFile = z.looseObject({
  settings: z
    .looseObject({ indexing: z.looseObject({ ignoreTags: z.array(z.string()).optional() }).optional() })
    .optional(),
});

export interface EditedConfig {
  // puts the file back as it was and reloads the app, once
  restore(): void;
}

// adds to the ignore tags of the config file pnpm dev reads, and reloads the app
export const ignoreMoreTags = (path: string, tags: ReadonlyArray<string>): EditedConfig => {
  const original = readFileSync(path, "utf8");
  const file = ConfigFile.parse(JSON.parse(original));
  const indexing = file.settings?.indexing;
  const edited = {
    ...file,
    settings: {
      ...file.settings,
      indexing: { ...indexing, ignoreTags: [...(indexing?.ignoreTags ?? defaultIndexSettings.ignoreTags), ...tags] },
    },
  };
  try {
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);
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
