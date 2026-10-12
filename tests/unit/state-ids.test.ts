import { describe, expect, it } from "vitest";
import { type StateId, stateIds } from "@server/state/documents";
import type { StateStore } from "@server/state/stateStore";

// only compiled, never run
const writes = (store: StateStore) => [
  store.put("schema", stateIds.schema("products"), { schemaHash: "a" }),
  // @ts-expect-error a build id under the schema kind
  store.put("schema", stateIds.build("products", "1"), { schemaHash: "a" }),
  // @ts-expect-error webhook data under the schema kind
  store.put("schema", stateIds.schema("products"), { lastReceivedAt: "now" }),
  // @ts-expect-error a reconcile id read as a schema
  store.get("schema", stateIds.reconcile("products", "updated_at")),
];

describe("state ids", () => {
  it("builds each id under its kind", () => {
    expect(stateIds.build("products", "1")).toBe("build:products:1");
    expect(stateIds.reconcile("products", "updated_at")).toBe("reconcile:products:updated_at");
    expect(stateIds.schema("collections")).toBe("schema:collections");
    expect(stateIds.key).toBe("key:search");
    expect(stateIds.webhook("products/update")).toBe("webhook:products/update");
    expect(stateIds.refetch("products")).toBe("refetch:products");
  });

  it("rejects an id of another kind at compile time", () => {
    const schema: StateId<"schema"> = stateIds.schema("products");
    // @ts-expect-error a build id is not a schema id
    const wrong: StateId<"schema"> = stateIds.build("products", "1");
    expect([schema, wrong]).toHaveLength(2);
  });

  it("lets the store take only ids and data of the kind it names", () => {
    expect(writes).toBeTypeOf("function");
  });
});
