import { rmSync } from "node:fs";
import { build } from "vite";

const CONFIG = "packages/storefront/vite.config.ts";
const OUT_DIR = "extensions/theme-app/assets";
const MODES = ["entry", "instantsearch"];

const watch = process.argv.includes("--watch");
// the names are fixed, so a watch leaves the files shopify app dev serves in place
if (!watch) {
  rmSync(OUT_DIR, { recursive: true, force: true });
}
for (const mode of MODES) {
  await build({ configFile: CONFIG, mode, ...(watch ? { build: { watch: {} } } : {}) });
}
