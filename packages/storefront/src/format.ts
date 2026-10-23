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

export const withTerms = (template: string, terms: string): string => template.replace("[terms]", () => terms);
