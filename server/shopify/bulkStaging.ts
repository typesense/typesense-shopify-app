import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { Result } from "better-result";
import { z } from "zod";
import type { BulkLine } from "./normalize";

export interface BulkGroup {
  readonly parent: BulkLine;
  readonly descendants: ReadonlyArray<BulkLine>;
}

export interface PageOptions {
  readonly pageSize: number;
  // levels of descendants read with each parent
  readonly depth: 0 | 1 | 2;
}

export interface StagedExport {
  readonly lines: number;
  // stops at the first error a page returns
  pages<E>(
    options: PageOptions,
    visit: (groups: ReadonlyArray<BulkGroup>) => Promise<Result<void, E>>,
  ): Promise<Result<void, E>>;
  remove(): Promise<void>;
}

export type LineReader<E> = (visit: (line: BulkLine) => Promise<void>) => Promise<Result<number, E>>;

// offsets and lengths, flattened in pairs
type Spans = Array<number>;

const StagedLine = z.tuple([z.string().nullable(), z.string().nullable(), z.unknown()]);

const encodeLine = (line: BulkLine): string => JSON.stringify([line.id, line.parentId, line.data]) + "\n";

// the file is ours, a line that does not decode is a bug
const decodeLine = (bytes: Buffer): BulkLine => {
  const [id, parentId, data] = StagedLine.parse(JSON.parse(bytes.toString("utf8")));
  return { id, parentId, data };
};

const readSpan = async (file: FileHandle, offset: number, length: number): Promise<BulkLine> => {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, offset + filled);
    if (bytesRead === 0) {
      throw new Error(`staged file ended at ${offset + filled}, expected ${offset + length}`);
    }
    filled += bytesRead;
  }
  return decodeLine(buffer);
};

const readSpans = async (file: FileHandle, spans: Spans): Promise<Array<BulkLine>> => {
  const lines: Array<BulkLine> = [];
  for (let i = 0; i < spans.length; i += 2) {
    const offset = spans[i];
    const length = spans[i + 1];
    if (offset === undefined || length === undefined) {
      throw new Error("staged spans come in pairs");
    }
    lines.push(await readSpan(file, offset, length));
  }
  return lines;
};

const idsOf = (lines: ReadonlyArray<BulkLine>): Array<string> => lines.flatMap((l) => (l.id === null ? [] : [l.id]));

// level 1 lines name their root as parent, level 2 lines name a level 1 line
const groupByRoot = (
  parents: ReadonlyArray<BulkLine>,
  level1: ReadonlyArray<BulkLine>,
  level2: ReadonlyArray<BulkLine>,
): Array<BulkGroup> => {
  const rootOf = new Map<string, string>();
  for (const line of level1) {
    if (line.id !== null && line.parentId !== null) {
      rootOf.set(line.id, line.parentId);
    }
  }
  const byRoot = new Map<string, Array<BulkLine>>();
  for (const line of [...level1, ...level2]) {
    const root = line.parentId === null ? undefined : (rootOf.get(line.parentId) ?? line.parentId);
    if (root !== undefined) {
      const list = byRoot.get(root) ?? [];
      list.push(line);
      byRoot.set(root, list);
    }
  }
  return parents.map((parent) => ({ parent, descendants: parent.id === null ? [] : (byRoot.get(parent.id) ?? []) }));
};

// ungrouped bulk output lists children anywhere in the file. staged on disk they can be read back per parent
// while memory holds only the offsets. the file is unlinked once both handles are open, and the system frees it
// when the process ends however it ends. the caller removes the staged export to free it sooner
export const stageBulk = async <E>(read: LineReader<E>): Promise<Result<StagedExport, E>> => {
  const path = join(tmpdir(), `typesense-bulk-${randomUUID()}.jsonl`);
  const writer = await open(path, "wx", 0o600);
  const reader = await open(path, "r").catch(async (error: unknown) => {
    await Promise.allSettled([writer.close(), unlink(path)]);
    throw error;
  });
  await unlink(path).catch(async (error: unknown) => {
    await Promise.allSettled([reader.close(), writer.close()]);
    await Promise.allSettled([unlink(path)]);
    throw error;
  });
  const parents: Spans = [];
  const children = new Map<string, Spans>();
  let offset = 0;
  let removed = false;
  const remove = async () => {
    if (removed) {
      return;
    }
    removed = true;
    await reader.close();
  };

  const out = writer.createWriteStream();
  let writeFailed: unknown;
  out.on("error", (error) => {
    writeFailed = error;
  });
  const write = async (line: BulkLine) => {
    if (writeFailed !== undefined) {
      throw writeFailed;
    }
    const text = encodeLine(line);
    const length = Buffer.byteLength(text);
    if (line.parentId === null) {
      parents.push(offset, length);
    } else {
      const spans = children.get(line.parentId) ?? [];
      spans.push(offset, length);
      children.set(line.parentId, spans);
    }
    offset += length;
    if (!out.write(text)) {
      await once(out, "drain");
    }
  };

  let staged = false;
  try {
    const result = await read(write);
    if (result.isErr()) {
      return result;
    }
    out.end();
    await finished(out);
    staged = true;

    const pageAt = async (start: number, { pageSize, depth }: PageOptions): Promise<Array<BulkGroup>> => {
      const lines = await readSpans(reader, parents.slice(start, start + pageSize * 2));
      const childrenOf = async (ids: ReadonlyArray<string>) => {
        const lists: Array<Array<BulkLine>> = [];
        for (const id of ids) {
          lists.push(await readSpans(reader, children.get(id) ?? []));
        }
        return lists.flat();
      };
      const level1 = depth >= 1 ? await childrenOf(idsOf(lines)) : [];
      const level2 = depth >= 2 ? await childrenOf(idsOf(level1)) : [];
      return groupByRoot(lines, level1, level2);
    };

    const pages: StagedExport["pages"] = async (options, visit) => {
      for (let start = 0; start < parents.length; start += options.pageSize * 2) {
        const visited = await visit(await pageAt(start, options));
        if (visited.isErr()) {
          return visited;
        }
      }
      return Result.ok(undefined);
    };

    return Result.ok({ lines: result.value, pages, remove });
  } finally {
    if (!staged) {
      // a write in flight fails with an error the listener above records, and close follows it
      out.destroy();
      if (!out.closed) {
        await new Promise<void>((resolve) => out.once("close", () => resolve()));
      }
      await remove();
    }
  }
};
