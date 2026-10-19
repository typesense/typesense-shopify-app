import { Result } from "better-result";
import { describe, expect, it, vi } from "vitest";
import { createBuilds, KEEP_BUILDS } from "@server/state/builds";
import { BuildState, StateKinds, stateIds } from "@server/state/documents";
import type { StateStore } from "@server/state/stateStore";
import { TypesenseRequestError } from "@server/typesense/errors";

const memoryStore = () => {
  const docs = new Map<string, unknown>();
  const failing = { put: false };
  const gate = { hold: false };
  const held: Array<() => void> = [];
  const store: StateStore = {
    collection: () => Promise.resolve(Result.ok("meta")),
    get: (kind, id) => Promise.resolve(Result.ok(StateKinds[kind].nullable().parse(docs.get(id) ?? null))),
    put: (_kind, id, data) => {
      if (failing.put) {
        return Promise.resolve(
          Result.err(
            new TypesenseRequestError({ operation: "collections.documents.upsert", status: 503, message: "lagging" }),
          ),
        );
      }
      if (gate.hold) {
        gate.hold = false;
        return new Promise((resolve) => {
          held.push(() => {
            docs.set(id, data);
            resolve(Result.ok(undefined));
          });
        });
      }
      docs.set(id, data);
      return Promise.resolve(Result.ok(undefined));
    },
    list: (kind) =>
      Promise.resolve(
        Result.ok(
          [...docs]
            .filter(([id]) => id.startsWith(`${kind}:`))
            .map(([id, data]) => ({ id, data: StateKinds[kind].parse(data), updatedAt: 0 })),
        ),
      ),
    remove: (id) => {
      docs.delete(id);
      return Promise.resolve(Result.ok(undefined));
    },
  };
  return { store, docs, failing, gate, held };
};

const setup = () => {
  const memory = memoryStore();
  let time = 1_000_000;
  const builds = createBuilds({ store: memory.store, now: () => time });
  const advance = (ms: number) => {
    time += ms;
  };
  const stored = (id: string) => BuildState.optional().parse(memory.docs.get(stateIds.build("products", id)));
  return { ...memory, builds, advance, stored };
};

const physical = (id: string) => `shop_products__${id}`;

describe("builds", () => {
  it("lets one of two reserves in the same tick win", async () => {
    const { builds } = setup();
    const [first, second] = await Promise.all([
      builds.reserve("products", "manual", physical),
      builds.reserve("products", "manual", physical),
    ]);
    expect(first.isOk()).toBe(true);
    expect(second.isErr() && second.error._tag).toBe("BuildInProgress");
    expect((await builds.reserve("collections", "manual", physical)).isOk()).toBe(true);
  });

  it("writes the pending build with its physical name", async () => {
    const { builds, stored } = setup();
    const { buildId } = (await builds.reserve("products", "startup", physical)).unwrap();
    expect(stored(buildId)).toMatchObject({
      status: "PENDING",
      reason: "startup",
      physicalName: physical(buildId),
    });
  });

  it("keeps a cancelled build cancelled and aborts its signal", async () => {
    const { builds, stored } = setup();
    const { buildId, signal } = (await builds.reserve("products", "manual", physical)).unwrap();
    expect((await builds.cancel("products")).unwrap()).toBe(1);
    expect(signal.aborted).toBe(true);
    expect(builds.isCancelled(buildId)).toBe(true);
    (await builds.setStatus(buildId, "FAILED", "aborted")).unwrap();
    expect(stored(buildId)?.status).toBe("CANCELLED");
    expect(builds.active()).toHaveLength(0);
  });

  it("records a build that finished after a late cancel as done", async () => {
    const { builds, stored } = setup();
    const { buildId, signal } = (await builds.reserve("products", "manual", physical)).unwrap();
    (await builds.setStatus(buildId, "SWAPPING")).unwrap();
    (await builds.cancel("products")).unwrap();
    expect(signal.aborted).toBe(true);
    (await builds.setStatus(buildId, "DONE")).unwrap();
    expect(stored(buildId)?.status).toBe("DONE");
    expect(builds.active()).toHaveLength(0);
  });

  it("keeps a build cancelled when it is marked running afterwards", async () => {
    const { builds, stored } = setup();
    const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
    (await builds.cancel()).unwrap();
    (await builds.markRunning(buildId)).unwrap();
    expect(stored(buildId)?.status).toBe("CANCELLED");
  });

  it("writes a build's statuses in the order they were set", async () => {
    const { builds, stored, gate, held } = setup();
    const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
    (await builds.setStatus(buildId, "SWAPPING")).unwrap();
    gate.hold = true;
    const cancelled = builds.cancel("products");
    const done = builds.setStatus(buildId, "DONE");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    for (const release of held.splice(0)) {
      release();
    }
    (await cancelled).unwrap();
    (await done).unwrap();
    expect(stored(buildId)?.status).toBe("DONE");
  });

  it("writes every cancelled build without waiting on a slow write", async () => {
    const { builds, docs, gate, held } = setup();
    (await builds.reserve("products", "manual", physical)).unwrap();
    const collections = (await builds.reserve("collections", "manual", physical)).unwrap();
    gate.hold = true;
    const cancelled = builds.cancel();
    const stored = () => BuildState.optional().parse(docs.get(stateIds.build("collections", collections.buildId)));
    await vi.waitFor(() => expect(stored()?.status).toBe("CANCELLED"));
    for (const release of held.splice(0)) {
      release();
    }
    expect((await cancelled).unwrap()).toBe(2);
  });

  it("signals every build before writing, so a failed write skips none", async () => {
    const { builds, failing } = setup();
    const products = (await builds.reserve("products", "manual", physical)).unwrap();
    const collections = (await builds.reserve("collections", "manual", physical)).unwrap();
    failing.put = true;
    expect((await builds.cancel()).isErr()).toBe(true);
    expect(products.signal.aborted).toBe(true);
    expect(collections.signal.aborted).toBe(true);
  });

  it("ignores a cancel that arrives while the final status is being written", async () => {
    const { builds, stored } = setup();
    const { buildId, signal } = (await builds.reserve("products", "manual", physical)).unwrap();
    const done = builds.setStatus(buildId, "DONE");
    expect((await builds.cancel()).unwrap()).toBe(0);
    (await done).unwrap();
    expect(signal.aborted).toBe(false);
    expect(stored(buildId)?.status).toBe("DONE");
  });

  it("writes progress at most every 5 seconds", async () => {
    const { builds, stored, advance } = setup();
    const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
    (await builds.addProgress(buildId, 10, 1)).unwrap();
    expect(stored(buildId)?.docsWritten).toBe(0);
    advance(5_000);
    (await builds.addProgress(buildId, 10, 0)).unwrap();
    expect(stored(buildId)).toMatchObject({ docsWritten: 20, docsFailed: 1 });
  });

  it("releases the lock when the build finishes, even if the final write fails", async () => {
    const { builds, failing } = setup();
    const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
    failing.put = true;
    expect((await builds.setStatus(buildId, "FAILED", "boom")).isErr()).toBe(true);
    failing.put = false;
    expect((await builds.reserve("products", "manual", physical)).isOk()).toBe(true);
  });

  it("does not hold the lock when the pending write fails", async () => {
    const { builds, failing } = setup();
    failing.put = true;
    expect((await builds.reserve("products", "manual", physical)).isErr()).toBe(true);
    failing.put = false;
    expect((await builds.reserve("products", "manual", physical)).isOk()).toBe(true);
  });

  it("answers a status change for an unknown build with BuildNotFound", async () => {
    const { builds } = setup();
    const result = await builds.setStatus("42", "DONE");
    expect(result.isErr() && result.error._tag).toBe("BuildNotFound");
  });

  it("finds active builds this process does not run and marks them failed", async () => {
    const { builds, docs, stored } = setup();
    const left: BuildState = {
      resource: "products",
      status: "RUNNING",
      reason: "manual",
      physicalName: physical("7"),
      docsWritten: 0,
      docsFailed: 0,
    };
    docs.set(stateIds.build("products", "7"), left);
    const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
    const abandoned = (await builds.abandoned()).unwrap();
    expect(abandoned.map((b) => b.id)).toEqual(["7"]);
    (await builds.markAbandoned(abandoned[0]!)).unwrap();
    expect(stored("7")).toMatchObject({ status: "FAILED", error: "process restarted" });
    expect(stored(buildId)?.status).toBe("PENDING");
  });

  it("keeps the last finished builds per resource", async () => {
    const { builds, docs, advance } = setup();
    for (let i = 0; i < KEEP_BUILDS + 2; i++) {
      const { buildId } = (await builds.reserve("products", "manual", physical)).unwrap();
      (await builds.setStatus(buildId, "DONE")).unwrap();
      advance(1);
    }
    expect((await builds.recent("products")).unwrap()).toHaveLength(KEEP_BUILDS);
    expect(docs.size).toBe(KEEP_BUILDS);
  });
});
