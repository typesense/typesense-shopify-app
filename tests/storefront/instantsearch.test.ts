import { afterEach, describe, expect, it, vi } from "vitest";
import { HIDE_ELEMENT_ID, RESULTS_ELEMENT_ID, ROOT_ELEMENT_ID } from "../../packages/storefront/src/instantsearch/page";
import { testResultsPage } from "./support";

afterEach(() => {
  vi.resetModules();
  document.head.replaceChildren();
  document.body.replaceChildren();
});

describe("results page chunk", () => {
  it("shows the theme's results when the app embed wrote no config", async () => {
    const hide = document.createElement("style");
    hide.id = HIDE_ELEMENT_ID;
    const results = document.createElement("script");
    results.type = "application/json";
    results.id = RESULTS_ELEMENT_ID;
    results.textContent = JSON.stringify(testResultsPage());
    const root = document.createElement("div");
    root.id = ROOT_ELEMENT_ID;
    document.body.append(hide, results, root);

    await import("../../packages/storefront/src/instantsearch/index");
    expect(document.getElementById(HIDE_ELEMENT_ID)).toBeNull();
    expect(document.getElementById(ROOT_ELEMENT_ID)).toBeNull();
  });
});
