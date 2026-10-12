import { Parser } from "htmlparser2";

export const TEXT_LIMIT = 2000;

type TagName = keyof HTMLElementTagNameMap;

// the parser hands over tag names as plain strings, the typed set only checks these literals
const SKIPPED: ReadonlySet<string> = new Set<TagName>(["script", "style", "template"]);

// truncating on code points keeps surrogate pairs intact
export const truncate = (text: string, limit = TEXT_LIMIT): string => {
  if (text.length <= limit) {
    return text;
  }
  return Array.from(text).slice(0, limit).join("");
};

// markup between two runs of text becomes a space, including close tags the parser drops as unmatched.
// entities are decoded by the parser and arrive as adjacent runs
export const stripHtml = (html: string, limit = TEXT_LIMIT): string => {
  const parts: Array<string> = [];
  let skipping = 0;
  let lastEnd = -1;
  const parser: Parser = new Parser({
    onopentagname(name) {
      if (SKIPPED.has(name)) {
        skipping += 1;
      }
    },
    onclosetag(name) {
      if (SKIPPED.has(name) && skipping > 0) {
        skipping -= 1;
      }
    },
    ontext(text) {
      if (parser.startIndex > lastEnd + 1) {
        parts.push(" ");
      }
      lastEnd = parser.endIndex;
      if (skipping === 0) {
        parts.push(text);
      }
    },
  });
  parser.end(html);
  return truncate(parts.join("").replace(/\s+/g, " ").trim(), limit);
};
