export type NamedTagValue = string | number | boolean;

export interface OptionScope {
  readonly name: string;
  readonly value: string;
}

export interface NamedTag {
  readonly key: string;
  readonly value: NamedTagValue;
  readonly scopes: ReadonlyArray<OptionScope>;
}

export interface ParsedTags {
  readonly plain: ReadonlyArray<string>;
  readonly named: ReadonlyArray<NamedTag>;
}

// dots would split the key into nested typesense fields
export const namedTagKey = (key: string): string => key.trim().replaceAll(".", "_");

const typedValue = (rest: string): NamedTagValue | null => {
  const separator = rest.indexOf(":");
  if (separator > 0) {
    const kind = rest.slice(0, separator);
    const raw = rest.slice(separator + 1);
    switch (kind) {
      case "boolean":
        return raw === "true" ? true : raw === "false" ? false : null;
      case "number": {
        const value = Number(raw);
        return raw.trim() !== "" && Number.isFinite(value) ? value : null;
      }
      case "encoded":
        try {
          return decodeURIComponent(raw);
        } catch {
          return null;
        }
    }
  }
  return rest;
};

// a leading [name:value] scope, the name is non-empty and neither part contains ]
const leadingScope = (text: string): { readonly scope: OptionScope; readonly rest: string } | null => {
  if (!text.startsWith("[")) {
    return null;
  }
  const close = text.indexOf("]");
  const colon = text.indexOf(":");
  if (close === -1 || colon <= 1 || colon > close) {
    return null;
  }
  return {
    scope: { name: text.slice(1, colon).trim(), value: text.slice(colon + 1, close).trim() },
    rest: text.slice(close + 1),
  };
};

export const parseNamedTag = (tag: string): NamedTag | null => {
  let rest = tag.trim();
  const scopes: Array<OptionScope> = [];
  for (let next = leadingScope(rest); next !== null; next = leadingScope(rest)) {
    scopes.push(next.scope);
    rest = next.rest;
  }
  const separator = rest.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const key = namedTagKey(rest.slice(0, separator));
  const value = typedValue(rest.slice(separator + 1).trim());
  if (key.length === 0 || value === null || value === "") {
    return null;
  }
  return { key, value, scopes };
};

export const parseTags = (tags: ReadonlyArray<string>): ParsedTags => {
  const plain: Array<string> = [];
  const named: Array<NamedTag> = [];
  for (const tag of tags) {
    const parsed = parseNamedTag(tag);
    if (parsed === null) {
      plain.push(tag);
    } else {
      named.push(parsed);
    }
  }
  return { plain, named };
};

const scopeMatches = (
  scope: OptionScope,
  options: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): boolean => {
  const option = options.find((o) => o.name.toLowerCase() === scope.name.toLowerCase());
  if (option === undefined) {
    return false;
  }
  const wanted = scope.value.toLowerCase();
  const actual = option.value.toLowerCase();
  return wanted.endsWith("*") ? actual.startsWith(wanted.slice(0, -1)) : actual === wanted;
};

// one fixed type per kind, an auto field would take its type from the first document
export interface NamedTagFields {
  readonly named_tags: Readonly<Record<string, string>>;
  readonly named_numbers: Readonly<Record<string, number>>;
  readonly named_booleans: Readonly<Record<string, boolean>>;
  readonly named_tags_names: ReadonlyArray<string>;
}

// a document carries every named tag field or none of them
export type NamedTagFieldsOrNone = NamedTagFields | { readonly [K in keyof NamedTagFields]?: never };

// scoped tags apply only to variants whose options match every scope, the last matching tag wins whatever its kind
export const namedTagFields = (
  named: ReadonlyArray<NamedTag>,
  options: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): NamedTagFields => {
  const latest = new Map<string, NamedTagValue>();
  for (const tag of named) {
    if (tag.scopes.every((s) => scopeMatches(s, options))) {
      latest.set(tag.key, tag.value);
    }
  }
  const text: Array<[string, string]> = [];
  const numbers: Array<[string, number]> = [];
  const booleans: Array<[string, boolean]> = [];
  for (const [key, value] of latest) {
    if (typeof value === "string") {
      text.push([key, value]);
    } else if (typeof value === "number") {
      numbers.push([key, value]);
    } else {
      booleans.push([key, value]);
    }
  }
  // fromEntries defines own properties, an assignment to __proto__ would set the prototype
  return {
    named_tags: Object.fromEntries(text),
    named_numbers: Object.fromEntries(numbers),
    named_booleans: Object.fromEntries(booleans),
    named_tags_names: [...latest.keys()],
  };
};
