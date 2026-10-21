import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolConfigError } from "@server/config/errors";

interface FakeApp {
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

const loadApp = vi.hoisted(() => vi.fn<(env: unknown) => Promise<Result<FakeApp, ToolConfigError>>>());

vi.mock("@server/app", () => ({ loadApp }));

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

const fakeApp = (stop: () => Promise<void> = () => Promise.resolve()) => ({
  start: vi.fn<FakeApp["start"]>(() => Promise.resolve()),
  stop: vi.fn<FakeApp["stop"]>(stop),
});

const unset = () => undefined;

const held = (): [Promise<void>, () => void] => {
  let release: () => void = unset;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return [hold, release];
};

// each import evaluates the module again, as the dev server does after an edit
const evaluate = () => {
  vi.resetModules();
  return import("../../app/services.server");
};

let before: Record<string, ReadonlyArray<unknown>> = {};

const added = (signal: (typeof SIGNALS)[number]) =>
  process.listeners(signal).filter((listener) => !(before[signal] ?? []).includes(listener));

beforeEach(() => {
  globalThis.typesenseApp = undefined;
  loadApp.mockReset();
  before = Object.fromEntries(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
});

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of added(signal)) {
      process.removeListener(signal, listener);
    }
  }
  globalThis.typesenseApp = undefined;
  vi.restoreAllMocks();
});

describe("services", () => {
  it("builds the app from the environment and starts it", async () => {
    const app = fakeApp();
    loadApp.mockResolvedValue(Result.ok(app));

    const loaded = await evaluate();
    expect(loaded.app).toBe(app);
    expect(loadApp).toHaveBeenCalledWith(process.env);
    expect(app.start).toHaveBeenCalledOnce();
  });

  it("stops the previous app before it builds the next one", async () => {
    const [stopping, release] = held();
    const first = fakeApp(() => stopping);
    const second = fakeApp();
    loadApp.mockResolvedValueOnce(Result.ok(first)).mockResolvedValueOnce(Result.ok(second));
    await evaluate();

    const next = evaluate();
    await vi.waitFor(() => expect(first.stop).toHaveBeenCalledOnce());
    expect(loadApp).toHaveBeenCalledOnce();
    release();
    expect((await next).app).toBe(second);
    expect(loadApp).toHaveBeenCalledTimes(2);
    expect(second.start).toHaveBeenCalledOnce();
  });

  it("fails to load on a bad config file, and the next evaluation builds again", async () => {
    loadApp.mockResolvedValueOnce(
      Result.err(
        new ToolConfigError({ path: "./typesense-shopify.json", message: "invalid config file: shop: required" }),
      ),
    );
    await expect(evaluate()).rejects.toThrow("invalid config file: shop: required");

    const app = fakeApp();
    loadApp.mockResolvedValueOnce(Result.ok(app));
    expect((await evaluate()).app).toBe(app);
  });

  it("registers one handler per signal for the process, which stops the current app and sends the signal again", async () => {
    const first = fakeApp();
    const second = fakeApp();
    loadApp.mockResolvedValueOnce(Result.ok(first)).mockResolvedValueOnce(Result.ok(second));
    await evaluate();
    await evaluate();
    expect(SIGNALS.map((signal) => added(signal).length)).toEqual([1, 1]);

    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const [handler] = added("SIGTERM");
    if (typeof handler !== "function") {
      throw new Error("no SIGTERM handler");
    }
    handler("SIGTERM");
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM"));
    expect(second.stop).toHaveBeenCalledOnce();
    expect(first.stop).toHaveBeenCalledOnce();
  });
});
