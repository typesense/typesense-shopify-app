import { z } from "zod";
import { type IndexedMetafield, indexedMetafields, isReference, type MetafieldDefinition } from "../../domain/metafields";
import { decodeJson } from "../../lib/decode";
import type { MetafieldValue, MetaobjectInput, ProductInput, TaxonomyValueInput, VariantInput } from "../../shopify/normalize";

// a referenced metaobject as a document stores it. only the id and name are indexed
export interface MetaobjectValue {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly image?: string;
}

export type MetafieldFieldValue =
  | ReadonlyArray<string>
  | number
  | boolean
  | ReadonlyArray<MetaobjectValue>
  | ReadonlyArray<TaxonomyValueInput>;

// namespace, then key, then the typed value
export type MetafieldGroup = Readonly<Record<string, Readonly<Record<string, MetafieldFieldValue>>>>;

export interface MetafieldDocumentFields {
  readonly p?: { readonly m: MetafieldGroup };
  readonly v?: { readonly m?: MetafieldGroup; readonly t?: MetafieldGroup };
}

export interface MetafieldContext {
  readonly metafields: ReadonlyArray<MetafieldDefinition>;
  readonly metaobjects: ReadonlyMap<string, MetaobjectInput>;
}

const Strings = z.array(z.string());

// shopify's integer range is within javascript's safe integers
const integer = (value: string): number | null => {
  const parsed = /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const decimal = (value: string): number | null => {
  const parsed = value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const texts = (list: boolean, value: string): ReadonlyArray<string> =>
  (list ? decodeJson(Strings, value, "metafield list").unwrapOr([]) : [value])
    .map((text) => text.trim())
    .filter((text) => text.length > 0);

const gidsOf = (list: boolean, value: string): ReadonlyArray<string> =>
  list ? decodeJson(Strings, value, "metafield references").unwrapOr([]) : [value];

const metaobjectValue = (metaobject: MetaobjectInput): MetaobjectValue => ({
  id: metaobject.id,
  name: metaobject.name,
  ...(metaobject.color !== null ? { color: metaobject.color } : {}),
  ...(metaobject.image !== null ? { image: metaobject.image } : {}),
});

const uniqueTaxonomyValues = (metaobjects: ReadonlyArray<MetaobjectInput>): ReadonlyArray<TaxonomyValueInput> => [
  ...new Map(metaobjects.flatMap((m) => m.taxonomyValues).map((t) => [t.id, t] as const)).values(),
];

// null for a value its definition's type does not read, or one with nothing left to index
const typed = (
  metafield: IndexedMetafield,
  value: string,
  resolve: (gids: ReadonlyArray<string>) => ReadonlyArray<MetaobjectInput>,
): MetafieldFieldValue | null => {
  const nonEmpty = <A>(list: ReadonlyArray<A>) => (list.length > 0 ? list : null);
  switch (metafield.kind) {
    case "text":
      return nonEmpty(texts(metafield.list, value));
    case "integer":
      return integer(value);
    case "decimal":
      return decimal(value);
    case "boolean":
      return value === "true" ? true : value === "false" ? false : null;
    case "metaobject":
      return nonEmpty(resolve(gidsOf(metafield.list, value)).map(metaobjectValue));
    case "taxonomy":
      return nonEmpty(uniqueTaxonomyValues(resolve(gidsOf(metafield.list, value))));
  }
};

const valueOf = (values: ReadonlyArray<MetafieldValue>, metafield: IndexedMetafield): string | undefined =>
  values.find((v) => v.namespace === metafield.namespace && v.key === metafield.key)?.value;

// the metaobjects a metafield's gids stand for, as the document should carry them
type Resolve = (metafield: IndexedMetafield, gids: ReadonlyArray<string>) => ReadonlyArray<MetaobjectInput>;

// namespace, then key. null when no metafield has a value left to index
const group = (
  metafields: ReadonlyArray<IndexedMetafield>,
  values: ReadonlyArray<MetafieldValue>,
  resolve: Resolve,
): MetafieldGroup | null => {
  // a map, a namespace may be __proto__
  const byNamespace = new Map<string, Readonly<Record<string, MetafieldFieldValue>>>();
  for (const metafield of metafields) {
    const raw = valueOf(values, metafield);
    const value = raw === undefined ? null : typed(metafield, raw, (gids) => resolve(metafield, gids));
    if (value !== null) {
      byNamespace.set(metafield.namespace, { ...byNamespace.get(metafield.namespace), [metafield.key]: value });
    }
  }
  return byNamespace.size > 0 ? Object.fromEntries(byNamespace) : null;
};

// the fields one variant's document carries. the product's own, its variant's, and the category values that apply to it
export const metafieldDocumentFields = (ctx: MetafieldContext) => {
  const indexed = indexedMetafields(ctx.metafields);
  const inScope = (scope: IndexedMetafield["scope"]) => indexed.filter((metafield) => metafield.scope === scope);
  const known: Resolve = (_metafield, gids) =>
    gids.flatMap((gid) => {
      const found = ctx.metaobjects.get(gid);
      return found === undefined ? [] : [found];
    });

  return (product: ProductInput): ((variant: VariantInput) => MetafieldDocumentFields) => {
    const productGroup = group(inScope("p.m"), product.metafields, known);
    const linkedOption = (metafield: IndexedMetafield) =>
      product.options.find(
        (o) => o.linkedMetafield?.namespace === metafield.namespace && o.linkedMetafield.key === metafield.key,
      )?.name;
    return (variant) => {
      // a linked option gives the variant only its own value's metaobject, otherwise the variant has the product's list
      const ownValue: Resolve = (metafield, gids) => {
        const option = linkedOption(metafield);
        if (option === undefined) {
          return known(metafield, gids);
        }
        const own = variant.selectedOptions.find((o) => o.name === option)?.linkedMetafieldValue ?? null;
        return known(metafield, own === null ? [] : [own]);
      };
      const variantGroup = group(inScope("v.m"), variant.metafields, known);
      const categoryGroup = group(inScope("v.t"), product.metafields, ownValue);
      const v = { ...(variantGroup && { m: variantGroup }), ...(categoryGroup && { t: categoryGroup }) };
      return {
        ...(productGroup && { p: { m: productGroup } }),
        ...(variantGroup !== null || categoryGroup !== null ? { v } : {}),
      };
    };
  };
};

// the metaobjects a product's reference metafields and linked option values name, which the build must read before
// it builds the product
export const referencedMetaobjects = (
  input: Pick<ProductInput, "metafields" | "variants" | "options">,
  definitions: ReadonlyArray<MetafieldDefinition>,
): ReadonlyArray<string> => {
  const references = indexedMetafields(definitions).filter(isReference);
  const gidsIn = (values: ReadonlyArray<MetafieldValue>, scope: (m: IndexedMetafield) => boolean) =>
    references.filter(scope).flatMap((metafield) => {
      const raw = valueOf(values, metafield);
      return raw === undefined ? [] : gidsOf(metafield.list, raw);
    });
  const linked = new Set(
    input.options.flatMap((o) =>
      references.some((m) => m.namespace === o.linkedMetafield?.namespace && m.key === o.linkedMetafield.key)
        ? [o.name]
        : [],
    ),
  );
  return [
    ...new Set([
      ...gidsIn(input.metafields, (m) => m.scope !== "v.m"),
      ...input.variants.flatMap((v) => [
        ...gidsIn(v.metafields, (m) => m.scope === "v.m"),
        ...v.selectedOptions.flatMap((o) =>
          linked.has(o.name) && o.linkedMetafieldValue !== null ? [o.linkedMetafieldValue] : [],
        ),
      ]),
    ]),
  ];
};
