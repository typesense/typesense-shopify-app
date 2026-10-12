import { describe, expect, it } from "vitest";
import { createLogger } from "@server/lib/log";

describe("logger", () => {
  it("writes json lines at or above its level with bound fields", () => {
    const lines: Array<string> = [];
    const log = createLogger({ level: "info", now: () => 0, write: (line) => lines.push(line) }).child({ task: "t" });
    log.debug("hidden");
    log.info("shown", { n: 1 });
    log.warn("failed", { error: new Error("boom") });
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      { time: "1970-01-01T00:00:00.000Z", level: "info", msg: "shown", task: "t", n: 1 },
      {
        time: "1970-01-01T00:00:00.000Z",
        level: "warn",
        msg: "failed",
        task: "t",
        error: { name: "Error", message: "boom" },
      },
    ]);
  });
});
