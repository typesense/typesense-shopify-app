import { createHash } from "node:crypto";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";

// code point order, locale aware sorting would make the hash depend on the machine
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
};

// the collection name carries the build id and is left out
export const schemaHash = (schema: CollectionCreateSchema): string => {
  const { name: _name, fields, ...rest } = schema;
  const sorted = (fields ?? []).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(canonical({ ...rest, fields: sorted })))
    .digest("hex");
};
