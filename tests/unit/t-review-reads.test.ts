import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_READ_DEFAULT_LIMIT,
  readSpanOf,
  recordReviewReads,
  unreadReviewFiles,
} from "../../dist/claude/.claude/tools/aidlc-review-reads.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const WATCH = {
  reviewer: "aidlc-architecture-reviewer-agent",
  stage: "code-generation",
  unit: "u1",
  dispatched: 1000.5,
};

function scratch(): {
  dir: string;
  ledger: string;
  file: (name: string, lines: number) => string;
} {
  const dir = mkdtempSync(join(tmpdir(), "t-review-reads-"));
  dirs.push(dir);
  return {
    dir,
    ledger: join(dir, "reviewer-reads.jsonl"),
    file: (name, lines) => {
      const path = join(dir, name);
      writeFileSync(
        path,
        Array.from({ length: lines }, (_, i) => `line ${i + 1}\n`).join(""),
      );
      return path;
    },
  };
}

function read(
  ledger: string,
  path: string,
  offset?: number,
  limit?: number,
): void {
  const span = readSpanOf(
    {
      file_path: path,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    },
    "/",
  );
  recordReviewReads(ledger, WATCH, span === null ? [] : [span]);
}

describe("readSpanOf reads the window a Read call asks for", () => {
  test("no offset or limit is the host's default window from line 1", () => {
    const { file } = scratch();
    const path = file("a.ts", 3);
    expect(readSpanOf({ file_path: path }, "/")).toMatchObject({
      from: 1,
      to: CLAUDE_READ_DEFAULT_LIMIT,
    });
  });

  test("offset and limit give the exact window", () => {
    const { file } = scratch();
    expect(
      readSpanOf({ file_path: file("a.ts", 3), offset: 10, limit: 5 }, "/"),
    ).toMatchObject({ from: 10, to: 14 });
  });

  test("an offset or limit that is not a positive whole number falls back to the default", () => {
    const { file } = scratch();
    const path = file("a.ts", 3);
    for (const bad of [0, -4, 2.5, "7", null]) {
      expect(
        readSpanOf({ file_path: path, offset: bad, limit: bad }, "/"),
      ).toMatchObject({ from: 1, to: CLAUDE_READ_DEFAULT_LIMIT });
    }
  });

  test("a relative path resolves against the tool's folder, and a call with no file is no span", () => {
    const { dir, file } = scratch();
    const path = file("a.ts", 3);
    expect(readSpanOf({ file_path: "a.ts" }, dir)?.path).toBe(
      readSpanOf({ file_path: path }, "/")?.path,
    );
    expect(readSpanOf({}, dir)).toBeNull();
    expect(readSpanOf({ file_path: "" }, dir)).toBeNull();
  });
});

describe("unreadReviewFiles says what a watched review did not read whole", () => {
  test("no ledger, or a ledger from another dispatch, is a review nobody watched", () => {
    const { ledger, file } = scratch();
    const path = file("a.ts", 3);
    expect(unreadReviewFiles(ledger, WATCH, [path])).toBeNull();
    recordReviewReads(ledger, { ...WATCH, dispatched: 1 }, []);
    expect(unreadReviewFiles(ledger, WATCH, [path])).toBeNull();
  });

  test("a watched review with a file never opened", () => {
    const { ledger, file } = scratch();
    const path = file("a.ts", 3);
    recordReviewReads(ledger, WATCH, []);
    expect(unreadReviewFiles(ledger, WATCH, [path])).toEqual([
      { path, lines: 3, read: [] },
    ]);
  });

  test("a default read of a file longer than the window is a partial read", () => {
    const { ledger, file } = scratch();
    const path = file("long.ts", CLAUDE_READ_DEFAULT_LIMIT + 1);
    read(ledger, path);
    expect(unreadReviewFiles(ledger, WATCH, [path])).toEqual([
      {
        path,
        lines: CLAUDE_READ_DEFAULT_LIMIT + 1,
        read: [[1, CLAUDE_READ_DEFAULT_LIMIT]],
      },
    ]);
  });

  test("windows that together cover the file, in any order, are a whole read", () => {
    const { ledger, file } = scratch();
    const path = file("long.ts", 25);
    read(ledger, path, 11, 15);
    read(ledger, path, 1, 10);
    expect(unreadReviewFiles(ledger, WATCH, [path])).toEqual([]);
  });

  test("a gap between windows, or a read that starts past line 1, is partial", () => {
    const { ledger, file } = scratch();
    const gap = file("gap.ts", 30);
    const late = file("late.ts", 30);
    read(ledger, gap, 1, 10);
    read(ledger, gap, 12, 30);
    read(ledger, late, 2, 100);
    expect(unreadReviewFiles(ledger, WATCH, [gap, late])).toEqual([
      {
        path: gap,
        lines: 30,
        read: [
          [1, 10],
          [12, 41],
        ],
      },
      { path: late, lines: 30, read: [[2, 101]] },
    ]);
  });

  test("an empty file or a binary file counts once it is opened", () => {
    const { dir, ledger, file } = scratch();
    const empty = file("empty.md", 0);
    const binary = join(dir, "logo.png");
    writeFileSync(
      binary,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x0a, 0xfe, 0x0a]),
    );
    recordReviewReads(ledger, WATCH, []);
    expect(
      unreadReviewFiles(ledger, WATCH, [empty, binary])?.map((f) => f.path),
    ).toEqual([empty, binary]);
    read(ledger, empty);
    read(ledger, binary);
    expect(unreadReviewFiles(ledger, WATCH, [empty, binary])).toEqual([]);
  });

  test("a file read through a link is the file it leads to", () => {
    const { dir, ledger, file } = scratch();
    const real = file("real.ts", 3);
    const link = join(dir, "link.ts");
    symlinkSync(real, link);
    read(ledger, link);
    expect(unreadReviewFiles(ledger, WATCH, [real])).toEqual([]);
  });

  test("a watch with no reads is written once per dispatch, and reads are always written", () => {
    const { ledger, file } = scratch();
    recordReviewReads(ledger, WATCH, []);
    recordReviewReads(ledger, WATCH, []);
    read(ledger, file("a.ts", 1));
    recordReviewReads(ledger, { ...WATCH, dispatched: 2 }, []);
    expect(readFileSync(ledger, "utf-8").trim().split("\n")).toHaveLength(3);
  });
});
