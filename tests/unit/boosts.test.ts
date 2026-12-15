import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { metafieldSelection, normalizeProduct, rawFromRefetch, RefetchProduct } from "@server/shopify/normalize";
import {
  type BoostItem,
  boostedFromItems,
  boostItems,
  type BoostWrites,
  boostWrites,
  groupBoosts,
  type ProductBoosts,
  productBoosts,
} from "@server/sync/build/boosts";

const product = (id: string, terms: ReadonlyArray<string> | string | null) =>
  productBoosts({ id, searchBoosts: terms === null || typeof terms === "string" ? terms : JSON.stringify(terms) });

const sortBy = (ids: string) =>
  `_eval([(product_id:[${ids}] && product_available:true):2,(product_available:true):1]):desc,_text_match:desc,best_selling_rank:asc`;

const ruleIds = (products: ReadonlyArray<ProductBoosts>): ReadonlyMap<string, string> =>
  new Map(boostItems(groupBoosts(products)).map((item) => [item.rule.query, item.id]));

const rules = (items: ReadonlyArray<BoostItem>) =>
  Object.fromEntries(items.map((item) => [item.rule.query, item.sort_by]));

// the set as typesense holds it after the writes
const written = (items: ReadonlyArray<BoostItem>, { upsert, remove }: BoostWrites): ReadonlyArray<BoostItem> => {
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of upsert) {
    byId.set(item.id, item);
  }
  for (const id of remove) {
    byId.delete(id);
  }
  return [...byId.values()];
};

// a refetch of the products against the set the full write left
const refetched = (full: ReadonlyArray<ProductBoosts>, changed: ReadonlyArray<ProductBoosts>) => {
  const before = boostItems(groupBoosts(full));
  const after = written(before, boostWrites(boostedFromItems(before), changed));
  const again = boostWrites(boostedFromItems(after), changed);
  return { after, again: [...again.upsert, ...again.remove] };
};

describe("search & discovery boosts", () => {
  it("builds one rule per normalized term, shared by every product boosted for it", () => {
    const items = boostItems(
      groupBoosts([
        product("101", ["Snowboard", "t-shirt"]),
        product("102", ["snowboard", "  SNOWBOARD "]),
        product("103", ["Ski/Snow", "2.5 mm", "{brand}", "*.*"]),
        product("104", null),
        product("105", "not json"),
        product("106", '{"queries": ["snowboard"]}'),
      ]),
    );

    expect(items.toSorted((a, b) => a.rule.query.localeCompare(b.rule.query))).toEqual([
      { id: "b_fd80f8e161ebe2ae", rule: { query: "25 mm", match: "exact", stem: true }, sort_by: sortBy("103") },
      { id: "b_b4841a1dfdd51c16", rule: { query: "brand", match: "exact", stem: true }, sort_by: sortBy("103") },
      { id: "b_d38bd7306d4883dd", rule: { query: "ski snow", match: "exact", stem: true }, sort_by: sortBy("103") },
      {
        id: "b_fa9696c065a8f1f2",
        rule: { query: "snowboard", match: "exact", stem: true },
        sort_by: sortBy("101,102"),
      },
      { id: "b_5d5385ce53f24797", rule: { query: "t shirt", match: "exact", stem: true }, sort_by: sortBy("101") },
    ]);
  });

  it("keeps a plural apart from its singular, as typesense stems only the query", () => {
    const items = boostItems(groupBoosts([product("101", ["Snowboard"]), product("102", ["snowboards"])]));
    expect(items.map((item) => [item.id, item.rule.query, item.sort_by])).toEqual([
      ["b_fa9696c065a8f1f2", "snowboard", sortBy("101")],
      ["b_76d3a9ecbe125e33", "snowboards", sortBy("102")],
    ]);
  });

  it("writes no rule for a term with no letter or number", () => {
    expect(product("101", ["&", "+", "#", "!!", "’", "!!!", "🏂", "-", "..."])).toEqual({ id: "101", terms: [] });
    expect(product("101", ["a&b", "№ 5", "ski + snow"])).toEqual({ id: "101", terms: ["a&b", "№ 5", "ski + snow"] });
  });

  it("writes no rule for a term of modifier letters, which typesense drops", () => {
    expect(product("101", ["ʹ", "ʺ", "ʻ", "ʼ", "ʽ", "ˆ", "ˈ", "ˊ", "ˋ", "ˍ", "ʻʼ", "ˈ ˌ", "ʼ!"])).toEqual({
      id: "101",
      terms: [],
    });
    expect(product("101", ["ʻokina", "ma’ʼa"])).toEqual({ id: "101", terms: ["ʻokina", "ma’ʼa"] });
  });

  it("writes a dotted capital i as the i typesense folds it to", () => {
    expect(product("101", ["İstanbul", "İSTANBUL", "istanbul"])).toEqual({ id: "101", terms: ["istanbul"] });
  });

  it("writes a rule for each spelling of a word, as typed and composed, and each boosts every product boosted for it", () => {
    const items = boostItems(
      groupBoosts([
        product("101", ["Se\u00f1orita"]),
        product("102", ["Sen\u0303orita"]),
        product("103", ["I\u0307stanbul"]),
        product("104", ["\u0130stanbul"]),
        product("105", ["\uf914", "Pho\u031b\u0309"]),
      ]),
    );
    expect(rules(items)).toEqual({
      "se\u00f1orita": sortBy("101,102"),
      "sen\u0303orita": sortBy("101,102"),
      istanbul: sortBy("103,104"),
      "i\u0307stanbul": sortBy("103,104"),
      "\uf914": sortBy("105"),
      "\u6a02": sortBy("105"),
      "pho\u031b\u0309": sortBy("105"),
      "ph\u1edf": sortBy("105"),
    });
  });

  it("gives each spelling the rule id it has whichever products type it", () => {
    const both = ruleIds([product("101", ["Se\u00f1orita"]), product("102", ["Sen\u0303orita"])]);
    expect(new Set(both.values()).size).toBe(2);
    expect(both.get("se\u00f1orita")).toBe(ruleIds([product("101", ["Se\u00f1orita"])]).get("se\u00f1orita"));
    expect(both.get("sen\u0303orita")).toBe(ruleIds([product("102", ["Sen\u0303orita"])]).get("sen\u0303orita"));
  });

  it("gives a product a refetch boosts for a word every rule of the word, and writes nothing on the next refetch", () => {
    const { after, again } = refetched([product("101", ["Se\u00f1orita"])], [product("102", ["Sen\u0303orita"])]);
    expect(rules(after)).toEqual({ "se\u00f1orita": sortBy("101,102"), "sen\u0303orita": sortBy("101,102") });
    expect(again).toEqual([]);
  });

  it("removes every rule of a word once a refetch leaves no product boosted for it", () => {
    const { after, again } = refetched(
      [product("101", ["Se\u00f1orita"]), product("102", ["Sen\u0303orita", "ski"])],
      [product("101", []), product("102", ["ski"])],
    );
    expect(rules(after)).toEqual({ ski: sortBy("102") });
    expect(again).toEqual([]);
  });

  // a refetch cannot tell which product typed a spelling, and a full write drops the spelling
  it("keeps a spelling no product types any more for the word's other products until a full write", () => {
    const { after, again } = refetched(
      [product("101", ["Se\u00f1orita"]), product("102", ["Sen\u0303orita"])],
      [product("102", [])],
    );
    expect(rules(after)).toEqual({ "se\u00f1orita": sortBy("101"), "sen\u0303orita": sortBy("101") });
    expect(again).toEqual([]);
  });

  it("reads the terms from the product's search & discovery metafield", () => {
    const fixture: unknown = JSON.parse(
      readFileSync(new URL("../fixtures/products/metafields.json", import.meta.url), "utf8"),
    );
    const input = normalizeProduct(rawFromRefetch(RefetchProduct.parse(fixture), metafieldSelection([])).unwrap());
    expect(productBoosts(input)).toEqual({ id: "1001", terms: ["snowboard"] });
  });
});
