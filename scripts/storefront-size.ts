import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

// shopify suggests at most 10 kilobytes of compressed javascript for each theme app extension block
const LIMIT_BYTES = 10 * 1024;
const FILE = "extensions/theme-app/assets/typesense-shopify.js";

const size = gzipSync(readFileSync(FILE), { level: 9 }).length;
console.log(`${FILE}: ${size} bytes gzipped, the limit is ${LIMIT_BYTES}`);
if (size > LIMIT_BYTES) {
  process.exitCode = 1;
}
