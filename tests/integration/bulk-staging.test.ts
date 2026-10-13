import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
  it("regroups a 20 MB ungrouped export with bounded memory and removes the file", async () => {
    const products = 8000;
    const body = syntheticProductsJsonl({ products, variantsPerProduct: 4, firstId: 100000, padding: 600 });
    expect(Buffer.byteLength(body)).toBeGreaterThan(20 * 1024 * 1024);
    files.set("big", body);
    const before = process.memoryUsage().rss;
    let peak = before;

    const staged = await stageBulk((visit) => bulk.readLines(files.url("big"), visit));
    if (staged.isErr()) throw new Error(staged.error.message);
    const stagedFiles = readdirSync(stagingDir);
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
    expect(stagedFiles).toHaveLength(1);
    expect(readdirSync(stagingDir)).toEqual([]);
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
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("removes the file when the download fails partway", async () => {
    const line: BulkLine = { id: "gid://shopify/Product/1", parentId: null, data: {} };
    const staged = await stageBulk(async (visit) => {
      await visit(line);
      expect(readdirSync(stagingDir)).toHaveLength(1);
      return Result.err(new BulkOperationFailed({ gid: null, status: "DOWNLOAD", message: "download broke" }));
    });
    expect(staged.isErr() && staged.error.message).toBe("download broke");
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("removes the file when the connection drops after valid lines", async () => {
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
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("removes the file when a line fails to stage", async () => {
    const staged = stageBulk(async (visit) => {
      await visit({ id: "gid://shopify/Product/1", parentId: null, data: { big: 1n } });
      return Result.ok(1);
    });
    await expect(staged).rejects.toThrow("BigInt");
    expect(readdirSync(stagingDir)).toEqual([]);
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
