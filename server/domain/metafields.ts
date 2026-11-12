import type { MetafieldKind } from "@typesense-shopify/storefront-config";

export type MetafieldOwnerType = "PRODUCT" | "PRODUCTVARIANT";

// a product or variant metafield definition as the admin api lists it
export interface MetafieldDefinition {
  readonly ownerType: MetafieldOwnerType;
  readonly namespace: string;
  readonly key: string;
  readonly name: string;
  readonly type: string;
  // the metaobject type its metaobject_definition_id validation names, null for other types
  readonly metaobjectType: string | null;
}

// where a metafield sits in a product document. its search & discovery filter parameter is filter.<path>
export type MetafieldScope = "p.m" | "v.m" | "v.t";

export interface IndexedMetafield {
  readonly scope: MetafieldScope;
  readonly namespace: string;
  readonly key: string;
  readonly path: string;
  readonly kind: MetafieldKind;
  // a list value is json, a single one is the bare text or gid
  readonly list: boolean;
  readonly name: string;
  readonly metaobjectType: string | null;
}

// single and list types share a kind, a change between them leaves the schema as it is
const KINDS: Readonly<Record<string, MetafieldKind>> = {
  single_line_text_field: "text",
  "list.single_line_text_field": "text",
  number_integer: "integer",
  number_decimal: "decimal",
  boolean: "boolean",
  metaobject_reference: "metaobject",
  "list.metaobject_reference": "metaobject",
};

// search & discovery offers every definition of these types except those of shopify's own apps. the shopify
// namespace holds the category metafields, which it filters per variant on their taxonomy values
const indexedMetafield = (definition: MetafieldDefinition): IndexedMetafield | null => {
  const kind = KINDS[definition.type];
  if (kind === undefined || definition.namespace.startsWith("shopify--")) {
    return null;
  }
  const category = definition.ownerType === "PRODUCT" && definition.namespace === "shopify" && kind === "metaobject";
  const scope: MetafieldScope = category ? "v.t" : definition.ownerType === "PRODUCT" ? "p.m" : "v.m";
  return {
    scope,
    namespace: definition.namespace,
    key: definition.key,
    path: `${scope}.${definition.namespace}.${definition.key}`,
    kind: category ? "taxonomy" : kind,
    list: definition.type.startsWith("list."),
    name: definition.name,
    metaobjectType: definition.metaobjectType,
  };
};

export const indexedMetafields = (definitions: ReadonlyArray<MetafieldDefinition>): ReadonlyArray<IndexedMetafield> =>
  definitions
    .flatMap((definition) => {
      const indexed = indexedMetafield(definition);
      return indexed === null ? [] : [indexed];
    })
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

// metaobject and taxonomy values are objects, filtered and faceted on their id
export const isReference = (metafield: Pick<IndexedMetafield, "kind">): boolean =>
  metafield.kind === "metaobject" || metafield.kind === "taxonomy";

export const filterField = (metafield: Pick<IndexedMetafield, "kind" | "path">): string =>
  isReference(metafield) ? `${metafield.path}.id` : metafield.path;
