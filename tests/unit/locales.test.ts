import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countedTexts, localeProblems, missingBlockKeys, PLURAL_FORMS } from "../support/locales";

const EXTENSION = join(import.meta.dirname, "../../extensions/theme-app");
const LOCALES = join(EXTENSION, "locales");
const BLOCKS = join(EXTENSION, "blocks");

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const readBlock = (name: string): string => readFileSync(join(BLOCKS, name), "utf8");

const english = {
  language: "en",
  autocomplete: { see_all: "See all results for “{{ terms }}”" },
  results: { filters: "Filters", count_one: "{{ number }} result", count_other: "{{ number }} results" },
};

const polish = {
  language: "pl",
  autocomplete: { see_all: "Zobacz wszystkie wyniki dla „{{ terms }}”" },
  results: {
    filters: "Filtry",
    count_one: "{{ number }} wynik",
    count_few: "{{ number }} wyniki",
    count_many: "{{ number }} wyników",
    count_other: "{{ number }} wyniku",
  },
};

describe("a locale file", () => {
  it("passes with every key, the plural forms its language uses and english's placeholders", () => {
    expect(localeProblems("pl", polish, english)).toEqual([]);
  });

  it("needs every plural form its language uses", () => {
    const { count_few: _, ...results } = polish.results;
    expect(localeProblems("pl", { ...polish, results }, english)).toEqual(["results.count_few is missing"]);
  });

  // a browser with older plural rules may pick a form its language no longer uses
  it("may keep a plural form its language does not use", () => {
    const results = { ...polish.results, count_two: "{{ number }} wyniki" };
    expect(localeProblems("pl", { ...polish, results }, english)).toEqual([]);
  });

  it("names a plural form that is not one", () => {
    const results = { ...polish.results, count_fwe: "{{ number }} wyniki" };
    expect(localeProblems("pl", { ...polish, results }, english)).toEqual([
      "results.count_fwe is not in en.default.json",
    ]);
  });

  it("holds every key english has and none it lacks", () => {
    const { filters: _, ...results } = polish.results;
    expect(localeProblems("pl", { ...polish, results: { ...results, filter: "Filtry" } }, english)).toEqual([
      "results.filters is missing",
      "results.filter is not in en.default.json",
    ]);
  });

  it("names its own language", () => {
    expect(localeProblems("pl", { ...polish, language: "en" }, english)).toEqual(["language is en, not pl"]);
  });

  it("keeps english's placeholders, and a plural form that covers many numbers shows the number", () => {
    const results = { ...polish.results, count_few: "kilka wyników" };
    const autocomplete = { see_all: "Zobacz wszystkie wyniki" };
    expect(localeProblems("pl", { ...polish, autocomplete, results }, english)).toEqual([
      "autocomplete.see_all drops {{ terms }}",
      "results.count_few drops {{ number }}",
    ]);
  });

  // polish one is 1 alone, and arabic zero, one and two are 0, 1 and 2
  it("may leave the number out of a plural form that covers one number", () => {
    const results = { ...polish.results, count_one: "jeden wynik" };
    expect(localeProblems("pl", { ...polish, results }, english)).toEqual([]);
  });

  it("holds no placeholder liquid does not fill there, and takes one written without spaces", () => {
    const results = { ...polish.results, count_one: "{{number}} wynik dla {{ terms }}" };
    expect(localeProblems("pl", { ...polish, results }, english)).toEqual(["results.count_one adds {{ terms }}"]);
  });

  it("holds only text", () => {
    expect(localeProblems("pl", { ...polish, results: { ...polish.results, filters: "" } }, english)).toEqual([
      "results.filters is not text",
    ]);
  });

  // shopify's languages are base codes and four regional ones, and a market's /fr-ca serves fr
  it("is named after a language shopify serves", () => {
    expect(localeProblems("fr-CA", { ...polish, language: "fr-CA" }, english)).toContain(
      "fr-CA is not a language shopify serves",
    );
    expect(localeProblems("pt-BR", { ...polish, language: "pt-BR" }, english)).not.toContain(
      "pt-BR is not a language shopify serves",
    );
    // shopify serves portuguese and chinese only as their regional languages, and filipino as fil, not tl
    expect(localeProblems("fil", { ...polish, language: "fil" }, english)).not.toContain(
      "fil is not a language shopify serves",
    );
    for (const code of ["pt", "zh", "tl"]) {
      expect(localeProblems(code, { ...polish, language: code }, english)).toContain(
        `${code} is not a language shopify serves`,
      );
    }
  });

  it("names a malformed file name rather than failing on it", () => {
    expect(localeProblems("pt_BR", { ...polish, language: "pt_BR" }, english)).toEqual([
      "pt_BR is not a language shopify serves",
    ]);
  });

  // shopify serves maori as mi, which intl has no plural rules for and would count by another language's
  it("is named after a language node's intl has plural rules for", () => {
    expect(localeProblems("mi", { ...polish, language: "mi" }, english)).toContain(
      "mi has no plural rules in Node's Intl",
    );
  });
});

describe("the extension's locale files", () => {
  const shipped = readJson(join(LOCALES, "en.default.json"));
  const files = readdirSync(LOCALES).filter((name) => name.endsWith(".json") && !name.endsWith(".schema.json"));

  it.each(files)("%s has every key, its language's plural forms and english's placeholders", (name) => {
    const code = name.replace(/(\.default)?\.json$/, "");
    const forms = name.endsWith(".default.json") ? PLURAL_FORMS : null;
    expect(localeProblems(code, readJson(join(LOCALES, name)), shipped, forms)).toEqual([]);
  });

  it("are what the blocks translate, every plural form of each counted text included", () => {
    const liquid = readdirSync(BLOCKS).map(readBlock);
    expect(missingBlockKeys(liquid, shipped)).toEqual({ unused: [], unknown: [] });
  });

  it("go into the page each plural form under its own name, with the count to fill in", () => {
    const liquid = readdirSync(BLOCKS).map(readBlock).join("\n");
    for (const text of countedTexts(shipped)) {
      for (const form of PLURAL_FORMS) {
        expect(liquid).toContain(`"${form}": {{ '${text}_${form}' | t: number: '[count]' | json }}`);
      }
    }
    expect(countedTexts(shipped)).toEqual(["results.show_results", "results.count"]);
  });

  // the browser reads strings.count and strings.show_results as objects of forms, strings.filters_count with a count,
  // strings.from_price with a price and strings.language from both blocks
  it("go into the page under the names the browser reads", () => {
    const results = readBlock("instantsearch.liquid");
    for (const text of countedTexts(shipped)) {
      const lines = PLURAL_FORMS.map((form) => `\\s*"${form}": \\{\\{ '${text}_${form}' [^\\n]*`).join("");
      expect(results).toMatch(new RegExp(`"${text.split(".").at(-1)}": \\{${lines}\\s*\\}`));
    }
    expect(results).toContain(`"filters_count": {{ 'results.filters_count' | t: number: '[count]' | json }}`);
    expect(results).toContain(`"from_price": {{ 'results.from_price' | t: price: '[price]' | json }}`);
    for (const name of ["search.liquid", "instantsearch.liquid"]) {
      expect(readBlock(name)).toContain(`"language": {{ 'language' | t | json }}`);
    }
  });
});
