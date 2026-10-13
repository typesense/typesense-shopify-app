import { describe, expect, it } from "vitest";
import { createDeleteLog } from "@server/sync/deleteLog";

describe("delete log", () => {
  it("keeps the deletes of a resource only while a build tracks them", () => {
    const log = createDeleteLog();
    log.record("products", "1");
    const tracking = log.track("products");
    log.record("products", "2");
    log.record("collections", "9");
    log.record("products", "2");
    log.record("products", "3");
    expect(tracking.stop()).toEqual(["2", "3"]);
    log.record("products", "4");
    expect(tracking.stop()).toEqual(["2", "3"]);
  });

  it("refuses a second tracking of the same resource", () => {
    const log = createDeleteLog();
    log.track("products");
    expect(() => log.track("products")).toThrow("deletes of products are already tracked");
    expect(() => log.track("collections")).not.toThrow();
  });

  it("does not end a newer tracking when an old one is stopped again", () => {
    const log = createDeleteLog();
    const first = log.track("products");
    first.stop();
    const second = log.track("products");
    first.stop();
    log.record("products", "5");
    expect(second.stop()).toEqual(["5"]);
  });
});
