// covers: function:markdownFilesUnder
//
// A knowledge `.md` that is a symlink to a FIFO (or a device) is left out of a
// stage's inline roster with a warning, instead of holding `orchestrate next`
// on a read that never returns. A symlink to an ordinary file still counts, as
// doctor already reads it.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A read of a FIFO blocks the whole process, so the walk runs in a child with a
// deadline: a regression fails this test instead of hanging the suite.
function walk(dir: string): { files: string[]; warnings: string[] } {
  const tool = JSON.stringify(join(REPO_ROOT, "core", "tools", "aidlc-inline-context.ts"));
  const result = spawnSync(process.execPath, [
    "-e",
    `const { markdownFilesUnder } = await import(${tool}); const warnings = [];` +
      `const files = markdownFilesUnder(${JSON.stringify(dir)}, "knowledge/aidlc-shared", warnings).map((f) => f.rel);` +
      "console.log(JSON.stringify({ files, warnings }));",
  ], { encoding: "utf-8", timeout: 60_000, killSignal: "SIGKILL" });
  expect(result.signal, result.stderr).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

// A shared knowledge folder with one ordinary file, for each case to add to.
function sharedFolder(): { root: string; shared: string } {
  const root = mkdtempSync(join(tmpdir(), "aidlc-inline-roster-"));
  made.push(root);
  const shared = join(root, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "notes.md"), "# Notes\n");
  return { root, shared };
}

describe("the inline roster reads only regular files", () => {
  test.skipIf(process.platform === "win32")("a symlink to a FIFO is left out with a warning", () => {
    const { root, shared } = sharedFolder();
    const fifo = spawnSync("mkfifo", [join(root, "pipe")], { encoding: "utf-8" });
    expect(fifo.status, fifo.stderr).toBe(0);
    symlinkSync(join(root, "pipe"), join(shared, "pipe.md"));

    const { files, warnings } = walk(shared);

    expect(files).toEqual(["knowledge/aidlc-shared/notes.md"]);
    expect(warnings).toEqual([expect.stringContaining('"knowledge/aidlc-shared/pipe.md"')]);
  });

  test.skipIf(process.platform === "win32")("a symlink to an ordinary file is still read", () => {
    const { root, shared } = sharedFolder();
    writeFileSync(join(root, "elsewhere.md"), "# Linked\n");
    symlinkSync(join(root, "elsewhere.md"), join(shared, "linked.md"));

    const { files, warnings } = walk(shared);

    expect(files).toEqual(["knowledge/aidlc-shared/linked.md", "knowledge/aidlc-shared/notes.md"]);
    expect(warnings).toEqual([]);
  });
});
