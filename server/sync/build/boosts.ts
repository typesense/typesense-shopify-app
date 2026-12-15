import { z } from "zod";
import { decodeJson } from "../../lib/decode";
import type { ProductInput } from "../../shopify/normalize";
import type { ProductDocument } from "./products";

declare const normalized: unique symbol;

// a search & discovery boost term as the app's curation rule writes it
export type BoostTerm = string & { readonly [normalized]: true };

export interface ProductBoosts {
  readonly id: string;
  readonly terms: ReadonlyArray<BoostTerm>;
}

// the products boosted for each term. every spelling of a word boosts the same products
export type BoostedProducts = ReadonlyMap<BoostTerm, ReadonlySet<string>>;

export interface BoostItem {
  readonly id: string;
  readonly rule: { readonly query: BoostTerm; readonly match: "exact"; readonly stem: true };
  readonly sort_by: string;
}

// typesense tokenizes a rule with none of the collection's token separators and keeps . * { } in it, and splits the
// query on - and /. the rule then matches the query as shopify does, checked on typesense 30.2 on 2026-12-14. a term
// of punctuation or modifier letters alone tokenizes to nothing, and that rule fires on every q=* search. typesense
// compares code points and folds İ to i, and lowercasing İ would add a dot no search matches
const boostTerm = (text: string): BoostTerm | null => {
  const term = text
    .replaceAll("İ", "i")
    .toLowerCase()
    .replaceAll(/[-/]/g, " ").replaceAll(/[.*{}]/g, "").trim().split(/\s+/).join(" ");
  return /(?!\p{Lm})[\p{L}\p{N}]/u.test(term) ? (term as BoostTerm) : null;
};

// lowercasing writes a dotted capital i as i and a combining dot, which nfc leaves apart
const wordOf = (term: BoostTerm): string => term.normalize("NFD").replaceAll("i\u0307", "i").normalize("NFC");

// each term as typed and as composed. typesense reads the two apart for some letters. an unreadable list boosts
// nothing, as a metafield list of the wrong type indexes nothing
export const productBoosts = ({ id, searchBoosts }: Pick<ProductInput, "id" | "searchBoosts">): ProductBoosts => {
  const texts = searchBoosts === null ? [] : decodeJson(z.array(z.string()), searchBoosts, "search boosts").unwrapOr([]);
  const forms = texts.flatMap((text) => [text, text.normalize("NFC")]);
  return { id, terms: [...new Set(forms.flatMap((text) => boostTerm(text) ?? []))] };
};

// every spelling of a word boosts the products of all its spellings, and a word with no product loses its spellings
const joinSpellings = (spellings: ReadonlyMap<BoostTerm, ReadonlySet<string>>): BoostedProducts => {
  const words = new Map<string, { readonly terms: Array<BoostTerm>; readonly ids: Set<string> }>();
  for (const [term, ids] of spellings) {
    const word = words.get(wordOf(term)) ?? { terms: [], ids: new Set() };
    word.terms.push(term);
    for (const id of ids) {
      word.ids.add(id);
    }
    words.set(wordOf(term), word);
  }
  return new Map(
    [...words.values()].flatMap(({ terms, ids }) => (ids.size === 0 ? [] : terms.map((term) => [term, ids] as const))),
  );
};

export const groupBoosts = (products: Iterable<ProductBoosts>): BoostedProducts => {
  const boosted = new Map<BoostTerm, Set<string>>();
  for (const { id, terms } of products) {
    for (const term of terms) {
      boosted.set(term, (boosted.get(term) ?? new Set()).add(id));
    }
  }
  return joinSpellings(boosted);
};

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

const itemId = (term: BoostTerm): string => {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(term)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * FNV_PRIME);
  }
  return `b_${hash.toString(16).padStart(16, "0")}`;
};

const PRODUCT = "product_id" satisfies keyof ProductDocument;
const AVAILABLE = "product_available" satisfies keyof ProductDocument;
const RANK = "best_selling_rank" satisfies keyof ProductDocument;

const BOOSTED_FROM = `_eval([(${PRODUCT}:[`;
const BOOSTED_TO = `] && ${AVAILABLE}:true):2,(${AVAILABLE}:true):1]):desc,_text_match:desc,${RANK}:asc`;

// the rule's sort replaces the request's. a boosted product that can be sold comes first, then the relevance order with
// sold-out products last. a field the sort names that the collection lacks fails every search the rule matches
const boostSort = (ids: ReadonlySet<string>): string => `${BOOSTED_FROM}${[...ids].toSorted().join(",")}${BOOSTED_TO}`;

const boostItem = (term: BoostTerm, ids: ReadonlySet<string>): BoostItem => ({
  id: itemId(term),
  rule: { query: term, match: "exact", stem: true },
  sort_by: boostSort(ids),
});

export const boostItems = (boosted: BoostedProducts): ReadonlyArray<BoostItem> =>
  [...boosted].map(([term, ids]) => boostItem(term, ids));

interface StoredItem {
  readonly id: string;
  readonly rule: { readonly query?: string };
  readonly sort_by?: string;
}

// the products each of the app's own items boosts. an item written otherwise is left out, and the next write for its
// term replaces it
export const boostedFromItems = (items: ReadonlyArray<StoredItem>): BoostedProducts => {
  const boosted = new Map<BoostTerm, ReadonlySet<string>>();
  for (const { id, rule, sort_by: sortBy = "" } of items) {
    const term = boostTerm(rule.query ?? "");
    if (term === null || !sortBy.startsWith(BOOSTED_FROM) || !sortBy.endsWith(BOOSTED_TO)) {
      continue;
    }
    const ids = new Set(sortBy.slice(BOOSTED_FROM.length, -BOOSTED_TO.length).split(","));
    const own = boostItem(term, ids);
    if (own.id === id && own.rule.query === rule.query && own.sort_by === sortBy) {
      boosted.set(term, ids);
    }
  }
  return boosted;
};

export interface BoostWrites {
  readonly upsert: ReadonlyArray<BoostItem>;
  // item ids
  readonly remove: ReadonlyArray<string>;
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));

// the products' terms replace what the set held for them, and every other product's boosts stay. a spelling the
// products no longer type stays while its word boosts another product, and the next full write drops it
export const boostWrites = (
  current: BoostedProducts,
  products: ReadonlyArray<ProductBoosts>,
): BoostWrites & { readonly next: BoostedProducts } => {
  const changed = new Set(products.map((p) => p.id));
  const next = new Map<BoostTerm, Set<string>>(
    [...current].map(([term, ids]) => [term, new Set([...ids].filter((id) => !changed.has(id)))]),
  );
  for (const { id, terms } of products) {
    for (const term of terms) {
      next.set(term, (next.get(term) ?? new Set()).add(id));
    }
  }
  const joined = joinSpellings(next);
  return {
    upsert: [...joined]
      .filter(([term, ids]) => !sameIds(ids, current.get(term) ?? new Set()))
      .map(([term, ids]) => boostItem(term, ids)),
    remove: [...current.keys()].filter((term) => !joined.has(term)).map(itemId),
    next: joined,
  };
};
