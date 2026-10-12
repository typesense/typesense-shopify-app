import type { CollectionFieldSchema } from "typesense/lib/Typesense/Collection";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections";
import { titleField, type SchemaContext } from "./products";

const field = (
  name: string,
  type: CollectionFieldSchema["type"],
  extra: Partial<CollectionFieldSchema> = {},
): CollectionFieldSchema => ({ name, type, ...extra });

const optional = { optional: true } as const;
const stored = { optional: true, index: false } as const;

const base = (name: string, fields: ReadonlyArray<CollectionFieldSchema>): CollectionCreateSchema => ({
  name,
  enable_nested_fields: true,
  token_separators: ["-", "/"],
  fields: [...fields],
});

export const collectionsSchema = (name: string, ctx: SchemaContext): CollectionCreateSchema =>
  base(name, [
    field("id", "string"),
    titleField(ctx),
    field("handle", "string"),
    field("body_html", "string", stored),
    field("body_html_safe", "string", optional),
    field("image", "string", stored),
    field("products_count", "int32"),
    field("sort_order", "string", { facet: true, optional: true }),
    field("template_suffix", "string", stored),
    field("meta.*", "auto", optional),
    field("updated_at", "int64"),
  ]);
