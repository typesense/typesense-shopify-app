import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exponentialBackoff, retrying } from "@server/lib/retry";

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("retrying", () => {
  const policy = { times: 3, delayMs: () => 100, shouldRetry: (error: string) => error === "again" };

  it("reruns a retryable error until it succeeds", async () => {
    let calls = 0;
    const result = retrying(async () => {
      calls += 1;
      return calls < 3 ? Result.err("again") : Result.ok(calls);
    }, policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).isOk() && (await result).unwrap()).toBe(3);
  });

  it("returns the last error once the retries run out", async () => {
    let calls = 0;
    const result = retrying(async () => {
      calls += 1;
      return Result.err("again");
    }, policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).isErr()).toBe(true);
    expect(calls).toBe(4);
  });

  it("stops at an error that is not retryable", async () => {
    let calls = 0;
    const result = await retrying(async () => {
      calls += 1;
      return Result.err("final");
    }, policy);
    expect(result.isErr() && result.error).toBe("final");
    expect(calls).toBe(1);
  });

  it("stops waiting when the signal aborts", async () => {
    let calls = 0;
    const controller = new AbortController();
    const result = retrying(
      async () => {
        calls += 1;
        return Result.err("again");
      },
      policy,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    expect((await result).isErr()).toBe(true);
    expect(calls).toBe(1);
  });

  it("passes the retry number to the delay", async () => {
    const delays: Array<number> = [];
    const result = retrying(async () => Result.err("again"), {
      ...policy,
      delayMs: (retry) => {
        delays.push(retry);
        return 1;
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(delays).toEqual([1, 2, 3]);
  });

  it("turns a thrown attempt into a panic", async () => {
    await expect(retrying(() => Promise.reject(new Error("bug")), policy)).rejects.toThrow("catch handler threw");
  });

  it("doubles the backoff within 20% and caps it", () => {
    const backoff = exponentialBackoff(1000, 5000);
    for (let i = 0; i < 50; i += 1) {
      expect(backoff(1)).toBeGreaterThanOrEqual(800);
      expect(backoff(1)).toBeLessThanOrEqual(1200);
      expect(backoff(3)).toBeGreaterThanOrEqual(3200);
      expect(backoff(3)).toBeLessThanOrEqual(4800);
      expect(backoff(10)).toBe(5000);
    }
  });
});
