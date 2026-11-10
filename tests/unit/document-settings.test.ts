import { describe, expect, it } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { changedSettings, documentSettings } from "@server/sync/build/settings";

const settings = (patch: Partial<IndexSettings> = {}): IndexSettings => ({ ...defaultIndexSettings, ...patch });

describe("document settings", () => {
  it("records the settings each resource's documents are built from, ignore tags as the builders compare them", () => {
    const changed = settings({
      ignoreTags: [" Sale", "typesense-ignore", "sale"],
      namedTags: true,
      collections: false,
      inventoryLocations: true,
      orderCountWindowDays: 30,
    });
    expect(documentSettings("products", changed)).toEqual({
      collections: false,
      ignoreTags: ["sale", "typesense-ignore"],
      indexingMode: "VARIANT",
      namedTags: true,
    });
    expect(documentSettings("articles", changed)).toEqual({
      ignoreTags: ["sale", "typesense-ignore"],
      namedTags: true,
    });
    expect(documentSettings("collections", changed)).toEqual({});
    expect(documentSettings("pages", changed)).toEqual({});
  });

  it("names the settings that differ from the ones a build recorded", () => {
    const current = documentSettings("products", settings({ ignoreTags: ["sale"] }));
    expect(
      changedSettings({ namedTags: false, indexingMode: "VARIANT", ignoreTags: ["sale"], collections: true }, current),
    ).toEqual([]);
    expect(changedSettings({ ...current, ignoreTags: ["sale", "typesense-ignore"], namedTags: true }, current)).toEqual(
      ["ignoreTags", "namedTags"],
    );
    expect(changedSettings({}, current)).toEqual(["collections", "ignoreTags", "indexingMode", "namedTags"]);
    expect(changedSettings({}, documentSettings("pages", settings()))).toEqual([]);
  });
});
