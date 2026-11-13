import type { StorefrontFilterFields, StorefrontSortFields } from "@typesense-shopify/storefront-config";

type Direction = "asc" | "desc";

type PositionField = `${Extract<keyof StorefrontSortFields, "collection_positions">}.${number}`;

type DocumentField = Exclude<keyof StorefrontSortFields, "collection_positions">;

type SortField = DocumentField | PositionField;

// a sort and the direction its ties take. a best seller ranks first and its ties run as a descending sort's do
const ORDERS: ReadonlyMap<string, readonly [DocumentField, Direction, Direction]> = new Map([
  ["most-relevant", ["best_selling_rank", "asc", "desc"]],
  ["best-selling", ["best_selling_rank", "asc", "desc"]],
  ["title-ascending", ["title", "asc", "asc"]],
  ["title-descending", ["title", "desc", "desc"]],
  ["price-ascending", ["variants_min_price", "asc", "asc"]],
  ["price-descending", ["variants_min_price", "desc", "desc"]],
  ["created-ascending", ["product_created_at", "asc", "asc"]],
  ["created-descending", ["product_created_at", "desc", "desc"]],
]);

const by = (field: SortField, direction: Direction): string => `${field}:${direction}`;

// shopify's sort_by values on a collection page as typesense sorts. shopify breaks ties by the collection's manual
// order, reversed when descending. the index has that order only for a collection sorted manually, whose id is
// given, and elsewhere ties follow the order products were created in, the order a collection that grew with the
// catalog gained them
export const collectionSort = (value: string, manualId: number | null): string | null => {
  const positions: PositionField | null = manualId === null ? null : `collection_positions.${manualId}`;
  if (value === "manual") {
    return positions === null ? null : by(positions, "asc");
  }
  const order = ORDERS.get(value);
  if (order === undefined) {
    return null;
  }
  const [field, direction, ties] = order;
  const tie = positions ?? "product_created_at";
  const sort = tie === field ? by(field, direction) : `${by(field, direction)},${by(tie, ties)}`;
  // instantsearch tells sort options apart by their index. every product ties on the text match with no query, and
  // most relevant orders as best selling does under a sort of its own
  return value === "most-relevant" ? `_text_match:desc,${sort}` : sort;
};

// shopify's collection pages show the products seo.hidden hides from search
export const collectionFilter = (id: number): string =>
  `${"collection_ids" satisfies keyof StorefrontFilterFields}:=[${id}]`;
