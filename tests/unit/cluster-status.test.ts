import { Errors } from "typesense";
import Debug from "typesense/lib/Typesense/Debug";
import Health from "typesense/lib/Typesense/Health";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Redacted } from "@server/lib/redacted";
import { createCluster } from "@server/typesense/cluster";
import { createClusterStatus, probeConfig } from "@server/typesense/clusterStatus";

// nothing listens on port 9, a request that is not stubbed is refused
const cluster = createCluster(
  probeConfig({
    nodes: [{ host: "127.0.0.1", port: 9, protocol: "http" }],
    nearestNode: null,
    apiKey: new Redacted("x"),
  }),
);

const lagging = () =>
  new Errors.ServerError("Request failed with HTTP code 503 | Server said: Not Ready or Lagging", undefined, 503);

const statusAt = (times: ReadonlyArray<number>) => {
  const queue = [...times];
  return createClusterStatus({ cluster, now: () => queue.shift() ?? 0 });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cluster status", () => {
  it("reports a node that has not caught up as unhealthy, not as failed", async () => {
    vi.spyOn(Health.prototype, "retrieve").mockRejectedValue(lagging());
    vi.spyOn(Debug.prototype, "retrieve").mockResolvedValue({ state: 4, version: "30.2" });
    const status = statusAt([1000]);
    expect((await status.probe()).unwrap()).toEqual({
      serverVersion: "30.2",
      healthy: false,
      probedAt: new Date(1000).toISOString(),
    });
  });

  it("fails on any other health check failure", async () => {
    vi.spyOn(Health.prototype, "retrieve").mockRejectedValue(
      new Errors.ServerError("Request failed with HTTP code 500", undefined, 500),
    );
    vi.spyOn(Debug.prototype, "retrieve").mockResolvedValue({ state: 1, version: "30.2" });
    const failed = await statusAt([1000]).probe();
    expect(failed.isErr() && failed.error).toMatchObject({ _tag: "TypesenseRequestError", status: 500 });
  });

  it("fails when the cluster cannot be reached and keeps the last health it read", async () => {
    vi.spyOn(Debug.prototype, "retrieve").mockResolvedValue({ state: 1, version: "30.2" });
    const health = vi.spyOn(Health.prototype, "retrieve").mockResolvedValueOnce({ ok: true });
    const status = statusAt([1000, 2000]);
    const first = (await status.probe()).unwrap();
    health.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:9"));
    const second = await status.probe();
    expect(second.isErr() && second.error.message).toMatch(/ECONNREFUSED/);
    expect(status.snapshot()).toEqual({
      health: first,
      lastProbeAt: new Date(2000).toISOString(),
      lastError: "connect ECONNREFUSED 127.0.0.1:9",
    });
  });

  it("does not retry a refused connection", async () => {
    const startedAt = Date.now();
    const failed = await statusAt([1000]).probe();
    expect(failed.isErr() && failed.error).toMatchObject({ _tag: "TypesenseRequestError", status: null });
    // the client waits a second before each retry
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("keeps the newer probe when an older one answers last", async () => {
    vi.spyOn(Debug.prototype, "retrieve").mockResolvedValue({ state: 1, version: "30.2" });
    const released: Array<() => void> = [];
    vi.spyOn(Health.prototype, "retrieve")
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            released.push(() => reject(new Error("socket hang up")));
          }),
      )
      .mockResolvedValueOnce({ ok: true });
    // both start in the same millisecond
    const status = statusAt([1000, 1000]);
    const older = status.probe();
    const newer = (await status.probe()).unwrap();
    released.forEach((release) => release());
    expect((await older).isErr()).toBe(true);
    expect(status.snapshot()).toEqual({ health: newer, lastProbeAt: newer.probedAt, lastError: null });
  });

  it("fails on a debug answer without a version", async () => {
    vi.spyOn(Health.prototype, "retrieve").mockResolvedValue({ ok: true });
    // the answer as it would come off the wire
    vi.spyOn(Debug.prototype, "retrieve").mockResolvedValue(JSON.parse('{"state":1}'));
    const failed = await statusAt([1000]).probe();
    expect(failed.isErr() && failed.error._tag).toBe("DecodeFailed");
  });
});
