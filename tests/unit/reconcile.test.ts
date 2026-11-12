import { describe, expect, it } from "vitest";
import { ReconcileState } from "@server/state/documents";
import { firstRunLookbackMs, reconcileSince } from "@server/sync/reconcile";
import { TaskPayloads } from "@server/tasks/contracts";

describe("reconcile window", () => {
  const now = Date.parse("2026-10-08T12:00:00.500Z");
  const DAY_MS = 24 * 60 * 60_000;

  it("uses the requested start, to the second", () => {
    expect(reconcileSince("2026-10-01T00:00:00Z", "2026-10-08T11:45:00.250Z", now, DAY_MS)).toBe(
      "2026-10-01T00:00:00Z",
    );
    expect(reconcileSince("2026-10-01T00:00:59.999Z", null, now, DAY_MS)).toBe("2026-10-01T00:00:59Z");
  });

  it("starts a minute before the last run, to the second", () => {
    expect(reconcileSince(null, "2026-10-08T11:45:00.250Z", now, DAY_MS)).toBe("2026-10-08T11:44:00Z");
  });

  it("looks back 25 hours for collections when nothing ran before", () => {
    expect(reconcileSince(null, null, now, firstRunLookbackMs("collections", 15))).toBe("2026-10-07T11:00:00Z");
  });

  it("looks back two content intervals for products, blog posts and pages", () => {
    expect(reconcileSince(null, null, now, firstRunLookbackMs("products", 15))).toBe("2026-10-08T11:30:00Z");
    expect(reconcileSince(null, null, now, firstRunLookbackMs("articles", 15))).toBe("2026-10-08T11:30:00Z");
    expect(reconcileSince(null, null, now, firstRunLookbackMs("pages", 60))).toBe("2026-10-08T10:00:00Z");
  });
});

describe("reconcile times", () => {
  it("rejects a stored run whose start is not an iso time", () => {
    expect(ReconcileState.safeParse({ lastStartedAt: "2026-10-08T11:45:00.250Z" }).success).toBe(true);
    expect(ReconcileState.safeParse({ lastStartedAt: "yesterday" }).success).toBe(false);
  });

  it("refuses a task whose start is not an iso time", () => {
    const payload = TaskPayloads["sync.reconcile"];
    expect(payload.safeParse({ resource: "products", since: "2026-10-01T00:00:00Z", mode: "updated_at" }).success).toBe(
      true,
    );
    expect(payload.safeParse({ resource: "products", since: "' OR 1", mode: "updated_at" }).success).toBe(false);
  });
});
