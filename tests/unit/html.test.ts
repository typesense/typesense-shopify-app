import { describe, expect, it } from "vitest";
import { stripHtml, truncate } from "@server/sync/build/html";

describe("html", () => {
  it("strips tags, decodes entities and truncates", () => {
    expect(stripHtml("<p>a&#39;b &#x263A; &unknown;</p><style>p{}</style>")).toBe("a'b ☺ &unknown;");
    expect(stripHtml("<b>x</b>".repeat(3000)).length).toBe(2000);
    expect(truncate("😀".repeat(3), 2)).toBe("😀😀");
  });

  it("parses what a pattern would get wrong", () => {
    expect(stripHtml('<a title="1>2">link</a>')).toBe("link");
    expect(stripHtml("Caf&eacute; &mdash; cr&egrave;me")).toBe("Café — crème");
    expect(stripHtml("a<!-- hidden -->b<script>x()</script>c")).toBe("a b c");
    expect(stripHtml("<p>open<script>never closed")).toBe("open");
    expect(stripHtml("<template><p>later</p></template>shown")).toBe("shown");
    expect(stripHtml("hello</span>world")).toBe("hello world");
    expect(stripHtml("a&amp;b Caf&eacute;")).toBe("a&b Café");
  });
});
