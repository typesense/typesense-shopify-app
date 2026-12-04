import { fstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stageBulk } from "@server/shopify/bulkStaging";

// the first unlink fails the way linux documents for a transient lack of kernel memory
const failures = vi.hoisted(() => ({ unlink: 1 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    unlink: async (path: string) => {
      if (failures.unlink > 0) {
        failures.unlink -= 1;
        throw Object.assign(new Error("ENOMEM: out of memory, unlink"), { code: "ENOMEM" });
      }
      return actual.unlink(path);
    },
  };
});

const openFiles = () =>
  readdirSync("/dev/fd").filter((name) => {
    try {
      return fstatSync(Number(name)).isFile();
    } catch {
      return false;
    }
  });

let stagingDir: string;
const previousTmpdir = process.env.TMPDIR;

beforeAll(() => {
  stagingDir = mkdtempSync(join(tmpdir(), "staging-unlink-"));
  process.env.TMPDIR = stagingDir;
});

afterAll(() => {
  if (previousTmpdir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = previousTmpdir;
  }
  rmSync(stagingDir, { recursive: true, force: true });
});

describe("bulk staging when the unlink fails", () => {
  it("throws the unlink's error and leaves no file and no open handle", async () => {
    const before = openFiles();
    await expect(stageBulk(async () => Result.ok(0))).rejects.toMatchObject({ code: "ENOMEM" });
    expect(readdirSync(stagingDir)).toEqual([]);
    expect(openFiles()).toEqual(before);
  });
});
