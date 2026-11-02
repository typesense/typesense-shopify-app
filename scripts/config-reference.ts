import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { Env, ToolConfigFile } from "../server/config/toolConfig";

// pnpm docs:config writes the reference, pnpm docs:config --check fails when it is out of date
const OUT = "docs/configuration.md";

type Schema = z.core.JSONSchema.JSONSchema;

interface Row {
  readonly key: string;
  readonly type: string;
  readonly default: string;
  readonly description: string;
}

const code = (value: unknown): string => `\`${JSON.stringify(value)}\``;

const objectOf = (schema: Schema | boolean | undefined): Schema => (typeof schema === "object" ? schema : {});

// zod bounds every integer by the largest safe one, which says nothing to a reader
const range = (schema: Schema): string => {
  const integer = schema.type === "integer";
  const above = typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum : undefined;
  const low =
    above !== undefined
      ? integer
        ? `from ${above + 1}`
        : `above ${above}`
      : schema.minimum !== undefined
        ? `from ${schema.minimum}`
        : "";
  const high = schema.maximum !== undefined && schema.maximum < Number.MAX_SAFE_INTEGER ? `to ${schema.maximum}` : "";
  return [low, high].filter((part) => part !== "").join(" ");
};

const typeOf = (schema: Schema): string => {
  if (schema.$ref !== undefined) {
    return `[node](#nodes)`;
  }
  if (schema.enum !== undefined) {
    return schema.enum.map(code).join(" or ");
  }
  if (schema.type === "array") {
    const items = objectOf(Array.isArray(schema.items) ? undefined : schema.items);
    const one = schema.minItems !== undefined && schema.minItems > 0 ? ", at least one" : "";
    return `list of ${items.$ref !== undefined ? "[nodes](#nodes)" : `${typeOf(items)}s`}${one}`;
  }
  if (schema.type === "integer" || schema.type === "number") {
    return [schema.type, range(schema)].filter((part) => part !== "").join(" ");
  }
  return String(schema.type ?? "");
};

const describe = (key: string, schema: Schema): string => {
  if (schema.description === undefined) {
    throw new Error(`${key} has no description, add one with .meta({ description })`);
  }
  return schema.description;
};

// an object's own row, then its keys
const rowsOf = (schema: Schema, prefix: string): ReadonlyArray<Row> =>
  Object.entries(schema.properties ?? {}).flatMap(([name, property]) => {
    const child = objectOf(property);
    const key = prefix === "" ? name : `${prefix}.${name}`;
    const required = schema.required?.includes(name) ?? false;
    const nested = child.type === "object" && child.$ref === undefined;
    const row: Row = {
      key: `\`${key}\``,
      type: typeOf(child),
      default: required ? "required" : child.default !== undefined && !nested ? code(child.default) : "",
      description: describe(key, child),
    };
    return [row, ...(nested ? rowsOf(child, key) : [])];
  });

const table = (headers: readonly [string, string, string, string], rows: ReadonlyArray<Row>): string =>
  [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${[row.key, row.type, row.default, row.description].join(" | ")} |`),
  ].join("\n");

const file = z.toJSONSchema(ToolConfigFile, { io: "input" });
const node = objectOf(file.$defs?.["node"]);
const env = z.toJSONSchema(Env, { io: "input" });

const reference = `# Configuration

<!-- generated from server/config/toolConfig.ts by pnpm docs:config -->

The tool reads one JSON file, at \`CONFIG_PATH\`, and its secrets from the environment. When it starts it checks the environment, then the file, and stops at the first that has a problem, with every problem in it named. The file allows no key it does not know, so a misspelt key in it is never ignored. [\`typesense-shopify.example.json\`](../typesense-shopify.example.json) is a starting point.

## Config file

${table(["Key", "Type", "Default", "Description"], rowsOf(file, ""))}

### Nodes

A node is an object with these keys.

${table(["Key", "Type", "Default", "Description"], rowsOf(node, ""))}

## Environment

${table(["Variable", "Type", "Default", "Description"], rowsOf(env, ""))}

Bulk exports are staged in the system's temporary directory, \`TMPDIR\` on Linux, which must be writable.
`;

const formatted = execFileSync("node_modules/.bin/oxfmt", ["--stdin-filepath", OUT], {
  input: reference,
  encoding: "utf8",
});

if (process.argv.includes("--check")) {
  const current = (() => {
    try {
      return readFileSync(OUT, "utf8");
    } catch {
      return "";
    }
  })();
  if (current !== formatted) {
    console.error(`${OUT} is out of date, run pnpm docs:config`);
    process.exit(1);
  }
} else {
  writeFileSync(OUT, formatted);
}
