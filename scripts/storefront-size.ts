import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const ASSETS = "extensions/theme-app/assets";
const LIMITS = [
  // shopify suggests at most 10 kilobytes of compressed javascript for each theme app extension block
  { file: `${ASSETS}/typesense-shopify.js`, limit: 10 * 1024 },
  // the results page alone loads instantsearch and the adapter, 117 kilobytes when this limit was set
  { file: `${ASSETS}/typesense-shopify.instantsearch.js`, limit: 140 * 1024 },
];

for (const { file, limit } of LIMITS) {
  const size = gzipSync(readFileSync(file), { level: 9 }).length;
  console.log(`${file}: ${size} bytes gzipped, the limit is ${limit}`);
  if (size > limit) {
    process.exitCode = 1;
  }
}
