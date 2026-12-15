// what a search is for, which decides whether Typesense counts it toward its query's count
export type SearchKind = "autocomplete" | "results-first" | "results-refinement" | "collection" | "probe";

// typesense counts a keystroke burst, and a results page's first search, once. a refinement, a sort, a page change or
// a collection page would count the query again
export const enableAnalytics = (kind: SearchKind): boolean => kind === "autocomplete" || kind === "results-first";

// the query-string parameter typesense keys a shopper by. typesense ignores it in a search's body, and without it
// typesense keys the search by its ip, so two shoppers behind one ip share a queue and lose a query between them
export const USER_ID = "x-typesense-user-id";

const STORAGE_KEY = "typesense-shopify-user-id";
const COUNTED_KEY = "typesense-shopify-counted";

const randomId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");

// the storefront loads as more than one bundle, and each bundle has its own copy of this module. a symbol on globalThis
// is the one place they all read, so a page that refuses storage still keeps one id and one list of counted queries
const SHARED = Symbol.for("typesense-shopify-analytics");
interface Shared {
  unstoredId?: string;
  unstoredCounted?: Record<string, Array<string>>;
}
const shared = (): Shared => {
  const existing: unknown = Reflect.get(globalThis, SHARED);
  if (typeof existing === "object" && existing !== null) {
    return existing;
  }
  const fresh: Shared = {};
  Reflect.set(globalThis, SHARED, fresh);
  return fresh;
};

// one id per browser tab, kept in sessionStorage for the tab's life. where storage refuses, the page keeps one id
export const tabUserId = (): string => {
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    if (stored !== null) {
      return stored;
    }
    const id = randomId();
    sessionStorage.setItem(STORAGE_KEY, id);
    return id;
  } catch {
    const state = shared();
    state.unstoredId ??= randomId();
    return state.unstoredId;
  }
};

// the queries each shopper has counted, by id, kept in sessionStorage so a reload or a back navigation does not count
// them again
type Counted = Record<string, Array<string>>;

const isCounted = (value: unknown): value is Counted =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every((list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string"));

const readCounted = (): Counted => {
  try {
    const stored = sessionStorage.getItem(COUNTED_KEY);
    if (stored === null) {
      return shared().unstoredCounted ?? {};
    }
    const value: unknown = JSON.parse(stored);
    return isCounted(value) ? value : {};
  } catch {
    return shared().unstoredCounted ?? {};
  }
};

const remember = (user: string, query: string): void => {
  const all = readCounted();
  const next: Counted = { ...all, [user]: [...(all[user] ?? []), query] };
  try {
    sessionStorage.setItem(COUNTED_KEY, JSON.stringify(next));
  } catch {
    shared().unstoredCounted = next;
  }
};

// typesense stores a query lowercased and trimmed, so a query that differs only in case or spaces is the same query
const normalized = (q: string): string => q.trim().toLowerCase();

// the results page's kind for each query a shopper searches. a query that shopper has searched is counted once, and a
// search with no query is a probe
export const resultsKind =
  (user: string): ((q: string) => SearchKind) =>
  (q) => {
    if (q === "" || q === "*") {
      return "probe";
    }
    const query = normalized(q);
    if ((readCounted()[user] ?? []).includes(query)) {
      return "results-refinement";
    }
    remember(user, query);
    return "results-first";
  };
