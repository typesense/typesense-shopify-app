import { describe, expect, it } from "vitest";
import { parseServerVersion, versionAtLeast } from "@server/domain/capabilities";

describe("server versions", () => {
  it("parses typesense version strings", () => {
    expect(parseServerVersion("30.2")).toMatchObject({ major: 30, minor: 2 });
    expect(parseServerVersion("0.25.1")).toMatchObject({ major: 0, minor: 25 });
    expect(parseServerVersion("v29.0.rc4")).toMatchObject({ major: 29, minor: 0 });
    expect(parseServerVersion("garbage")).toMatchObject({ major: 0, minor: 0 });
    expect(versionAtLeast(parseServerVersion("30.2"), 30)).toBe(true);
    expect(versionAtLeast(parseServerVersion("29.0"), 30)).toBe(false);
    expect(versionAtLeast(parseServerVersion("0.25.1"), 0, 25)).toBe(true);
  });

  it("reads release candidates as the release they lead to", () => {
    expect(parseServerVersion("v29.0.rc4")).toMatchObject({ major: 29, minor: 0, channel: "rc" });
    expect(parseServerVersion("30.0.rc12")).toMatchObject({ major: 30, minor: 0, channel: "rc" });
    expect(parseServerVersion("30.2")).toMatchObject({ channel: "release" });
    expect(versionAtLeast(parseServerVersion("30.0.rc1"), 30)).toBe(true);
    expect(versionAtLeast(parseServerVersion("29.0.rc4"), 30)).toBe(false);
  });

  it("treats nightly builds as newer than every release", () => {
    expect(parseServerVersion("nightly")).toMatchObject({ channel: "nightly" });
    expect(parseServerVersion(" Nightly ")).toMatchObject({ channel: "nightly" });
    expect(versionAtLeast(parseServerVersion("nightly"), 30)).toBe(true);
    expect(versionAtLeast(parseServerVersion("nightly"), 99, 9)).toBe(true);
  });
});
