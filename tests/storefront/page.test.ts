import { afterEach, describe, expect, it } from "vitest";
import { PAGE_ELEMENT_ID, readPage } from "../../packages/storefront/src/page";
import { testConfig, testPage } from "./support";

const write = (value: unknown) => {
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = PAGE_ELEMENT_ID;
  script.textContent = JSON.stringify(value);
  document.body.append(script);
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("page", () => {
  it("reads what the app embed wrote", () => {
    write(testPage());
    expect(readPage(document)).toEqual(testPage());
  });

  it("reads nothing when the app embed wrote nothing", () => {
    expect(readPage(document)).toBeNull();
  });

  it("reads nothing from a config version it does not know", () => {
    write({ ...testPage(), config: { ...testConfig(), version: 2 } });
    expect(readPage(document)).toBeNull();
  });
});
