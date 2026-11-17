// shopify's currency formatting placeholders as decimals, thousands and decimal separators
const AMOUNTS: Readonly<Record<string, readonly [number, string, string]>> = {
  amount: [2, ",", "."],
  amount_no_decimals: [0, ",", "."],
  amount_with_comma_separator: [2, ".", ","],
  amount_no_decimals_with_comma_separator: [0, ".", ","],
  amount_with_apostrophe_separator: [2, "'", "."],
  amount_no_decimals_with_space_separator: [0, " ", "."],
  amount_with_space_separator: [2, " ", ","],
  amount_with_period_and_space_separator: [2, " ", "."],
};

const DEFAULT_AMOUNT = [2, ",", "."] as const;

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/;

// a format may hold html such as <span class=money> or &euro;
export const textOf = (html: string): string =>
  new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";

// shopify's t filter gives its text escaped as html, an apostrophe as a character reference
export const unescapeTexts = (texts: unknown): unknown =>
  typeof texts === "string"
    ? textOf(texts)
    : Array.isArray(texts)
      ? texts.map(unescapeTexts)
      : typeof texts === "object" && texts !== null
        ? Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, unescapeTexts(text)]))
        : texts;

export const formatMoney = (amount: number, format: string): string => {
  const placeholder = PLACEHOLDER.exec(format);
  if (placeholder === null) {
    return format;
  }
  const [decimals, thousands, decimal] = AMOUNTS[placeholder[1] ?? ""] ?? DEFAULT_AMOUNT;
  const value = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    .formatToParts(amount)
    .map((part) => (part.type === "group" ? thousands : part.type === "decimal" ? decimal : part.value))
    .join("");
  return format.replace(PLACEHOLDER, () => value);
};

// shopify's cdn resizes an image to the width parameter
export const sizedImage = (src: string, width: number): string => {
  try {
    const url = new URL(src);
    url.searchParams.set("width", String(width));
    return url.href;
  } catch {
    return src;
  }
};

export interface HighlightPart {
  readonly text: string;
  readonly marked: boolean;
}

// typesense returns field values unescaped with <mark> around the matched tokens
export const highlightParts = (highlighted: string): ReadonlyArray<HighlightPart> => {
  const [before = "", ...rest] = highlighted.split("<mark>");
  return [
    { text: before, marked: false },
    ...rest.flatMap((part) => {
      const end = part.indexOf("</mark>");
      return end === -1
        ? [{ text: part, marked: false }]
        : [
            { text: part.slice(0, end), marked: true },
            { text: part.slice(end + "</mark>".length), marked: false },
          ];
    }),
  ].filter((part) => part.text !== "");
};

// the sentence's words with the shopper's terms at each [terms]. each copy goes in an element of its own, which keeps
// the terms' direction apart from the sentence's
export const withTerms = <T>(template: string, terms: () => T): ReadonlyArray<string | T> =>
  template.split("[terms]").flatMap((text, index) => (index === 0 ? [text] : [terms(), text]));
