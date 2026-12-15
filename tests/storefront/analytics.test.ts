import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAnalytics, resultsKind, tabUserId, type SearchKind } from "../../packages/storefront/src/analytics";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  Reflect.deleteProperty(globalThis, Symbol.for("typesense-shopify-analytics"));
});

describe("analytics flag", () => {
  it("counts the autocomplete's typing and a results page's first search, and no other search", () => {
    const counted: ReadonlyArray<readonly [SearchKind, boolean]> = [
      ["autocomplete", true],
      ["results-first", true],
      ["results-refinement", false],
      ["collection", false],
      ["probe", false],
    ];
    for (const [kind, expected] of counted) {
      expect(enableAnalytics(kind)).toBe(expected);
    }
  });
});

describe("tab id", () => {
  it("keeps one id for the tab", () => {
    const id = tabUserId();
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(tabUserId()).toBe(id);
  });

  it("gives a new tab its own id", () => {
    const first = tabUserId();
    sessionStorage.clear();
    expect(tabUserId()).not.toBe(first);
  });

  it("keeps one id for the page when the browser refuses storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const id = tabUserId();
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(tabUserId()).toBe(id);
  });
});

describe("results kind", () => {
  it("counts a query's first search, and not the searches that follow it for the same query", () => {
    const kind = resultsKind("tab");
    expect(kind("jacket")).toBe("results-first");
    expect(kind("jacket")).toBe("results-refinement");
    expect(kind("jacket")).toBe("results-refinement");
    expect(kind("boots")).toBe("results-first");
  });

  it("treats a search with no query as a probe, and never counts a query twice", () => {
    const kind = resultsKind("tab");
    expect(kind("jacket")).toBe("results-first");
    expect(kind("*")).toBe("probe");
    expect(kind("")).toBe("probe");
    expect(kind("jacket")).toBe("results-refinement");
  });

  it("counts each shopper's search separately", () => {
    expect(resultsKind("a")("denim")).toBe("results-first");
    expect(resultsKind("b")("denim")).toBe("results-first");
    expect(resultsKind("a")("denim")).toBe("results-refinement");
  });

  it("counts a query once when only its case or its spaces differ", () => {
    const kind = resultsKind("tab");
    expect(kind("boots")).toBe("results-first");
    expect(kind("Boots")).toBe("results-refinement");
    expect(kind("boots ")).toBe("results-refinement");
  });

  it("keeps what the tab has counted when the page loads again", () => {
    expect(resultsKind("tab")("hat")).toBe("results-first");
    expect(resultsKind("tab")("hat")).toBe("results-refinement");
    expect(resultsKind("tab")("linen")).toBe("results-first");
    expect(resultsKind("tab")("hat")).toBe("results-refinement");
  });

  it("keeps one list of counted queries for the page when the browser refuses storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(resultsKind("tab")("hat")).toBe("results-first");
    expect(resultsKind("tab")("hat")).toBe("results-refinement");
  });

  it("gives two copies of the module the same id when the browser refuses storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.resetModules();
    const first = (await import("../../packages/storefront/src/analytics")).tabUserId();
    vi.resetModules();
    const second = (await import("../../packages/storefront/src/analytics")).tabUserId();
    expect(second).toBe(first);
  });
});
