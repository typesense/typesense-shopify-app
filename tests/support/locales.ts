// every plural form there is. the english default file holds them all, as shopify's theme check wants a key for
// everything the blocks print
export const PLURAL_FORMS: ReadonlyArray<Intl.LDMLPluralRule> = ["zero", "one", "two", "few", "many", "other"];

const PLURAL = new RegExp(`^(.+)_(${PLURAL_FORMS.join("|")})$`);

// every value in a locale file by its dotted key, in the file's order
const texts = (value: unknown, prefix = ""): ReadonlyArray<readonly [string, unknown]> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value).flatMap(([key, inner]) => texts(inner, prefix === "" ? key : `${prefix}.${key}`))
    : [[prefix, value]];

// the names of the liquid variables a text holds, which liquid reads with or without spaces in the braces
const placeholders = (text: string): ReadonlySet<string> =>
  new Set([...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].flatMap(([, name]) => (name === undefined ? [] : [name])));

// the counted text and form of a plural key, as count and one for count_one. english writes each counted text with
// _other
const pluralOf = (key: string, english: ReadonlyMap<string, unknown>) => {
  const [, base, form] = PLURAL.exec(key) ?? [];
  return base !== undefined && form !== undefined && english.has(`${base}_other`) ? { base, form } : null;
};

// the texts english writes in plural forms, as results.count for results.count_one and the rest
export const countedTexts = (englishFile: unknown): ReadonlyArray<string> =>
  texts(englishFile).flatMap(([key]) => (key.endsWith("_other") ? [key.slice(0, -"_other".length)] : []));

// english's keys with each counted text in the given forms, in english's order
const keysIn = (english: ReadonlyMap<string, unknown>, forms: ReadonlyArray<string>): ReadonlyArray<string> => {
  const keys = new Set<string>();
  for (const key of english.keys()) {
    const plural = pluralOf(key, english);
    for (const expected of plural === null ? [key] : forms.map((form) => `${plural.base}_${form}`)) {
      keys.add(expected);
    }
  }
  return [...keys];
};

// the codes shopify serves a store language under, from the admin api's availableLocales on 2026-11-16
const SHOPIFY_LOCALES: ReadonlySet<string> = new Set([
  "af",
  "ak",
  "sq",
  "am",
  "ar",
  "hy",
  "as",
  "az",
  "bm",
  "bn",
  "eu",
  "be",
  "bs",
  "br",
  "bg",
  "my",
  "ca",
  "ckb",
  "ce",
  "zh-CN",
  "zh-TW",
  "kw",
  "hr",
  "cs",
  "da",
  "nl",
  "dz",
  "en",
  "eo",
  "et",
  "ee",
  "fo",
  "fil",
  "fi",
  "fr",
  "ff",
  "gl",
  "lg",
  "ka",
  "de",
  "el",
  "gu",
  "ha",
  "he",
  "hi",
  "hu",
  "is",
  "ig",
  "id",
  "ia",
  "ga",
  "it",
  "ja",
  "jv",
  "kl",
  "kn",
  "ks",
  "kk",
  "km",
  "ki",
  "rw",
  "ko",
  "ku",
  "ky",
  "lo",
  "lv",
  "ln",
  "lt",
  "lu",
  "lb",
  "mk",
  "mg",
  "ms",
  "ml",
  "mt",
  "gv",
  "mr",
  "mn",
  "mi",
  "ne",
  "nd",
  "se",
  "no",
  "nb",
  "nn",
  "or",
  "om",
  "os",
  "ps",
  "fa",
  "pl",
  "pt-BR",
  "pt-PT",
  "pa",
  "qu",
  "ro",
  "rm",
  "rn",
  "ru",
  "sg",
  "sa",
  "sc",
  "gd",
  "sr",
  "sn",
  "ii",
  "sd",
  "si",
  "sk",
  "sl",
  "so",
  "es",
  "su",
  "sw",
  "sv",
  "tg",
  "ta",
  "tt",
  "te",
  "th",
  "bo",
  "ti",
  "to",
  "tr",
  "tk",
  "uk",
  "ur",
  "ug",
  "uz",
  "vi",
  "cy",
  "fy",
  "wo",
  "xh",
  "yi",
  "yo",
  "zu",
]);

// a plural form that covers one count, as polish one or arabic two, may leave the number out
const coversOneCount = (code: string, form: string): boolean => {
  const rules = new Intl.PluralRules(code);
  return Array.from({ length: 1000 }, (_, n) => rules.select(n)).filter((picked) => picked === form).length === 1;
};

// what keeps a locale file named after its language code from showing right in the browser. a file holds the plural
// forms its language uses and may keep the others, which a browser with older plural rules may pick
export const localeProblems = (
  code: string,
  file: unknown,
  englishFile: unknown,
  forms: ReadonlyArray<string> | null = null,
): ReadonlyArray<string> => {
  // intl throws on a malformed code such as pt_BR
  if (!SHOPIFY_LOCALES.has(code)) {
    return [`${code} is not a language shopify serves`];
  }
  const english = new Map(texts(englishFile));
  const theirs = new Map(texts(file));
  const required = keysIn(english, forms ?? new Intl.PluralRules(code).resolvedOptions().pluralCategories);
  const allowed = new Set(keysIn(english, PLURAL_FORMS));
  const problems: Array<string> = [
    ...(Intl.PluralRules.supportedLocalesOf(code).length > 0 ? [] : [`${code} has no plural rules in Node's Intl`]),
    ...required.filter((key) => !theirs.has(key)).map((key) => `${key} is missing`),
    ...[...theirs.keys()].filter((key) => !allowed.has(key)).map((key) => `${key} is not in en.default.json`),
  ];
  if (theirs.has("language") && theirs.get("language") !== code) {
    problems.push(`language is ${String(theirs.get("language"))}, not ${code}`);
  }
  for (const [key, text] of theirs) {
    if (!allowed.has(key)) {
      continue;
    }
    if (typeof text !== "string" || text === "") {
      problems.push(`${key} is not text`);
      continue;
    }
    const plural = pluralOf(key, english);
    const source = english.get(plural === null ? key : `${plural.base}_other`);
    const given = placeholders(typeof source === "string" ? source : "");
    const used = placeholders(text);
    const optional = plural !== null && coversOneCount(code, plural.form) ? "number" : null;
    for (const name of given) {
      if (!used.has(name) && name !== optional) {
        problems.push(`${key} drops {{ ${name} }}`);
      }
    }
    for (const name of used) {
      if (!given.has(name)) {
        problems.push(`${key} adds {{ ${name} }}`);
      }
    }
  }
  return problems;
};

// the blocks print each counted text in every form, and the browser picks the one the text's language uses
export const missingBlockKeys = (
  liquid: ReadonlyArray<string>,
  englishFile: unknown,
): { readonly unused: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> } => {
  const english = new Map(texts(englishFile));
  const expected = keysIn(english, PLURAL_FORMS);
  const used = new Set(
    liquid.flatMap((source) =>
      [...source.matchAll(/'([\w.]+)'\s*\|\s*t\b/g)].flatMap(([, key]) => (key === undefined ? [] : [key])),
    ),
  );
  return {
    unused: expected.filter((key) => !used.has(key)),
    unknown: [...used].filter((key) => !expected.includes(key)),
  };
};
