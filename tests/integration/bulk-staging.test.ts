import { spawn } from "node:child_process";
import { once } from "node:events";
import { fstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger } from "@server/lib/log";
import { createBulk } from "@server/shopify/bulk";
import { BulkOperationFailed } from "@server/shopify/errors";
import { fakeShopifyAdmin } from "@server/shopify/fakeAdmin";
import type { BulkLine } from "@server/shopify/normalize";
import { stageBulk } from "@server/shopify/bulkStaging";
import { startJsonlServer, syntheticProductsJsonl, type JsonlServer } from "../support/bulk";

const bulk = createBulk({ admin: fakeShopifyAdmin({}), fetch, log: silentLogger, settings: { pollSeconds: 60 } });

// files this process holds open that no directory lists any more, the staged exports among them
const openUnlinked = () =>
  readdirSync("/dev/fd").filter((name) => {
    try {
      const stat = fstatSync(Number(name));
      return stat.isFile() && stat.nlink === 0;
    } catch {
      return false;
    }
  });

let files: JsonlServer;
let stagingDir: string;
const previousTmpdir = process.env.TMPDIR;

beforeAll(async () => {
  stagingDir = mkdtempSync(join(tmpdir(), "staging-test-"));
  process.env.TMPDIR = stagingDir;
  files = await startJsonlServer();
});

afterAll(async () => {
  await files?.close();
  if (previousTmpdir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = previousTmpdir;
  }
  rmSync(stagingDir, { recursive: true, force: true });
});

describe("bulk staging", () => {
  it("regroups a 20 MB ungrouped export with bounded memory and frees the file", async () => {
    const products = 8000;
    const body = syntheticProductsJsonl({ products, variantsPerProduct: 4, firstId: 100000, padding: 600 });
    expect(Buffer.byteLength(body)).toBeGreaterThan(20 * 1024 * 1024);
    files.set("big", body);
    const before = process.memoryUsage().rss;
    let peak = before;

    const staged = await stageBulk((visit) => bulk.readLines(files.url("big"), visit));
    if (staged.isErr()) throw new Error(staged.error.message);
    const stagedFiles = readdirSync(stagingDir);
    const held = openUnlinked();
    const counted = { parents: 0, variants: 0, media: 0, misplaced: 0 };
    try {
      const paged = await staged.value.pages({ pageSize: 100, depth: 2 }, async (groups) => {
        peak = Math.max(peak, process.memoryUsage().rss);
        for (const g of groups) {
          counted.parents += 1;
          for (const d of g.descendants) {
            if (d.id?.includes("ProductVariant") === true) counted.variants += 1;
            if (d.id?.includes("MediaImage") === true) counted.media += 1;
            if (d.parentId !== g.parent.id && !g.descendants.some((o) => o.id === d.parentId)) counted.misplaced += 1;
          }
        }
        return Result.ok(undefined);
      });
      expect(paged.isOk()).toBe(true);
    } finally {
      await staged.value.remove();
    }

    expect(staged.value.lines).toBe(products * 6);
    expect(counted).toEqual({ parents: products, variants: products * 4, media: products, misplaced: 0 });
    expect(peak - before).toBeLessThan(200 * 1024 * 1024);
    expect(stagedFiles).toEqual([]);
    expect(held).toHaveLength(1);
    expect(openUnlinked()).toEqual([]);
  });

  it("stops paging at the first error a page returns", async () => {
    files.set("small", syntheticProductsJsonl({ products: 5, variantsPerProduct: 1 }));
    const staged = await stageBulk((visit) => bulk.readLines(files.url("small"), visit));
    if (staged.isErr()) throw new Error(staged.error.message);
    let visited = 0;
    try {
      const paged = await staged.value.pages({ pageSize: 2, depth: 0 }, async (groups) => {
        visited += 1;
        expect(groups.every((g) => g.descendants.length === 0)).toBe(true);
        return visited === 2 ? Result.err("stop") : Result.ok(undefined);
      });
      expect(paged.isErr() && paged.error).toBe("stop");
    } finally {
      await staged.value.remove();
    }
    expect(visited).toBe(2);
    expect(openUnlinked()).toEqual([]);
  });

  it("frees the file when the download fails partway", async () => {
    const line: BulkLine = { id: "gid://shopify/Product/1", parentId: null, data: { pad: "x".repeat(2000) } };
    const staged = await stageBulk(async (visit) => {
      // enough lines that a write is still in flight when the download fails
      for (let i = 0; i < 50; i++) {
        await visit(line);
      }
      expect(readdirSync(stagingDir)).toEqual([]);
      // the write handle and the read handle
      expect(openUnlinked()).toHaveLength(2);
      return Result.err(new BulkOperationFailed({ gid: null, status: "DOWNLOAD", message: "download broke" }));
    });
    expect(staged.isErr() && staged.error.message).toBe("download broke");
    expect(openUnlinked()).toEqual([]);
  });

  it("frees the file and returns the abort when a download is aborted partway", async () => {
    files.set("aborted", syntheticProductsJsonl({ products: 2000, variantsPerProduct: 1, padding: 600 }));
    const controller = new AbortController();
    let seen = 0;
    const staged = await stageBulk((visit) =>
      bulk.readLines(
        files.url("aborted"),
        (line) => {
          seen += 1;
          if (seen === 500) {
            controller.abort();
          }
          return visit(line);
        },
        controller.signal,
      ),
    );
    expect(staged.isErr() && staged.error).toMatchObject({ _tag: "BulkOperationFailed", status: "ABORTED" });
    expect(openUnlinked()).toEqual([]);
  });

  it("frees the file when the connection drops after valid lines", async () => {
    // the header is flushed and some lines arrive before the drop
    files.setBroken("dropped", syntheticProductsJsonl({ products: 2000, variantsPerProduct: 1 }));
    let seen = 0;
    const staged = await stageBulk((visit) =>
      bulk.readLines(files.url("dropped"), (line) => {
        seen += 1;
        return visit(line);
      }),
    );
    expect(staged.isErr() && staged.error).toMatchObject({ _tag: "BulkOperationFailed", status: "DOWNLOAD" });
    expect(seen).toBeGreaterThan(0);
    expect(openUnlinked()).toEqual([]);
  });

  it("frees the file when a line fails to stage", async () => {
    const staged = stageBulk(async (visit) => {
      await visit({ id: "gid://shopify/Product/1", parentId: null, data: { big: 1n } });
      return Result.ok(1);
    });
    await expect(staged).rejects.toThrow("BigInt");
    expect(openUnlinked()).toEqual([]);
  });

  it("frees the staged export when the process staging it is killed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "staging-kill-"));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "../support/stageThenWait.ts")],
      {
        env: { ...process.env, TMPDIR: dir },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    try {
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      while (!stdout.includes("staged")) {
        await Promise.race([
          once(child.stdout, "data"),
          once(child, "exit").then(() => Promise.reject(new Error("exited early"))),
        ]);
      }
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      const [, signal] = await exited;
      expect(signal).toBe("SIGKILL");
      // tsx keeps its own cache in the child's temp directory
      expect(readdirSync(dir).filter((name) => !name.startsWith("tsx-"))).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails a download the server refuses", async () => {
    const read = await bulk.readLines(files.url("missing"), () => undefined);
    expect(read.isErr() && read.error).toMatchObject({ _tag: "BulkOperationFailed", status: "DOWNLOAD" });
  });

  it("fails a line that is not json", async () => {
    files.set("broken", '{"id":"gid://shopify/Product/1"}\nnot json\n');
    const seen: Array<string | null> = [];
    const read = await bulk.readLines(files.url("broken"), (line) => void seen.push(line.id));
    expect(read.isErr() && read.error._tag).toBe("DecodeFailed");
    expect(seen).toEqual(["gid://shopify/Product/1"]);
  });

  it("stops reading lines already received when aborted", async () => {
    files.set("buffered", syntheticProductsJsonl({ products: 5, variantsPerProduct: 1 }));
    const controller = new AbortController();
    let seen = 0;
    const read = await bulk.readLines(
      files.url("buffered"),
      () => {
        seen += 1;
        if (seen === 2) controller.abort();
      },
      controller.signal,
    );
    expect(read.isErr() && read.error).toMatchObject({ _tag: "BulkOperationFailed", status: "ABORTED" });
    expect(seen).toBe(2);
  });

  it("stops reading when aborted", async () => {
    files.set("abort", syntheticProductsJsonl({ products: 2000, variantsPerProduct: 1 }));
    const controller = new AbortController();
    let seen = 0;
    const read = await bulk.readLines(
      files.url("abort"),
      () => {
        seen += 1;
        if (seen === 10) controller.abort();
      },
      controller.signal,
    );
    expect(read.isErr() && read.error).toMatchObject({ _tag: "BulkOperationFailed", status: "ABORTED" });
    expect(seen).toBeLessThan(2000 * 3);
  });
});
