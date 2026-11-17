import { describe, expect, it } from "vitest";
import {
  formatMoney,
  highlightParts,
  sizedImage,
  textOf,
  unescapeTexts,
  withTerms,
} from "../../packages/storefront/src/format";

describe("money", () => {
  // shopify's help center lists these outputs for 1134.65
  it.each([
    ["{{amount}}", "1,134.65"],
    ["{{amount_no_decimals}}", "1,135"],
    ["{{amount_with_comma_separator}}", "1.134,65"],
    ["{{amount_no_decimals_with_comma_separator}}", "1.135"],
    ["{{amount_with_apostrophe_separator}}", "1'134.65"],
    ["{{amount_no_decimals_with_space_separator}}", "1 135"],
    ["{{amount_with_space_separator}}", "1 134,65"],
    ["{{amount_with_period_and_space_separator}}", "1 134.65"],
  ])("formats %s", (format, expected) => {
    expect(formatMoney(1134.65, format)).toBe(expected);
  });

  it("keeps the text around the placeholder and allows spaces inside it", () => {
    expect(formatMoney(5, "${{amount}}")).toBe("$5.00");
    expect(formatMoney(5, "{{ amount_with_comma_separator }} €")).toBe("5,00 €");
  });

  it("formats a free product", () => {
    expect(formatMoney(0, "${{amount}}")).toBe("$0.00");
  });

  it("falls back to the plain amount for an unknown placeholder", () => {
    expect(formatMoney(1134.65, "{{amount_in_words}} USD")).toBe("1,134.65 USD");
  });

  it("returns a format without a placeholder as it is", () => {
    expect(formatMoney(5, "Ask us")).toBe("Ask us");
  });

  it("reads the text of a format that holds html", () => {
    expect(textOf('<span class="money">&euro;{{amount}}</span>')).toBe("€{{amount}}");
    expect(textOf("<img src=x onerror=alert(1)>${{amount}}")).toBe("${{amount}}");
  });
});

describe("images", () => {
  it("asks shopify's cdn for the width and keeps the other parameters", () => {
    expect(sizedImage("https://cdn.shopify.com/s/files/1/a.jpg?v=12", 120)).toBe(
      "https://cdn.shopify.com/s/files/1/a.jpg?v=12&width=120",
    );
  });

  it("leaves a value that is not a url alone", () => {
    expect(sizedImage("a.jpg", 120)).toBe("a.jpg");
  });
});

describe("highlights", () => {
  it("splits a highlighted value into marked and plain parts", () => {
    expect(highlightParts("Alpine <mark>Jack</mark>et and <mark>Jeans</mark>")).toEqual([
      { text: "Alpine ", marked: false },
      { text: "Jack", marked: true },
      { text: "et and ", marked: false },
      { text: "Jeans", marked: true },
    ]);
  });

  it("keeps other markup as text", () => {
    expect(highlightParts("<b>Hat</b> <mark>x</mark>")).toEqual([
      { text: "<b>Hat</b> ", marked: false },
      { text: "x", marked: true },
    ]);
  });

  it("treats a mark that is never closed as text", () => {
    expect(highlightParts("a <mark>b")).toEqual([
      { text: "a ", marked: false },
      { text: "b", marked: false },
    ]);
  });
});

describe("text from liquid", () => {
  it("reads escaped text back in objects and arrays alike", () => {
    expect(unescapeTexts({ a: "R&amp;D", b: ["it&#39;s"] })).toEqual({ a: "R&D", b: ["it's"] });
  });
});

describe("terms", () => {
  it("puts the search terms between the sentence's words at each [terms], as they are", () => {
    expect(withTerms("“[terms]” or “[terms]”", () => "$& $1")).toEqual(["“", "$& $1", "” or “", "$& $1", "”"]);
  });
});
