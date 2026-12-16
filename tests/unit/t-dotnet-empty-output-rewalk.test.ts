// covers: function:sameWorkspaceSource, function:workspaceSourceState, function:holdsNonFolder
//
// Evidence recorded before .NET bin/, obj/ and out/ left the source boundary
// still compares: when a recorded fingerprint does not match, the comparison
// redoes the earlier walk that bound those folders. That walk read every
// source file again whenever such a folder merely existed, so output folders
// with no files in them cost a second full walk on each mismatching comparison
// and could never change its answer. (`dotnet clean` does not leave that case
// in a restored project: it keeps the restore outputs in obj/, so the earlier
// walk still runs there.) These count the files the comparison opens for empty,
// built and missing output folders, and in a workspace with no .NET project.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sameWorkspaceSource, workspaceSourceState } from "../../core/tools/aidlc-lib.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length) rmSync(created.pop() as string, { recursive: true, force: true });
});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// The walk's own formula: file lines in sorted walk order, then the
// filesystem digest wrapped in the workspace digest.
function referenceFingerprint(files: Array<[string, string]>): string {
  const lines = files.map(([rel, body]) => `file:${rel}:-=${sha256(body)}`);
  const filesystem = sha256(["aidlc-filesystem-source-v2", ...lines].join("\n"));
  return sha256(["aidlc-workspace-source-v2", `filesystem=${filesystem}`].join("\n"));
}

function bareDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-dotnet-rewalk-"));
  created.push(dir);
  return dir;
}

function write(dir: string, files: Array<[string, string]>): void {
  for (const [rel, body] of files) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
}

function fingerprint(dir: string): string {
  const state = workspaceSourceState(dir);
  expect(state).not.toBeNull();
  return state!.fingerprint;
}

// Sorted walk order: uppercase names sort before lowercase ones.
const SOURCE_FILES = 40;
const SOURCE: Array<[string, string]> = [
  ["App/App.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />\n"],
  ...Array.from({ length: SOURCE_FILES }, (_, i): [string, string] => [`App/F/C${String(i).padStart(2, "0")}.cs`, `class C${i} {}\n`]),
];
const OUTPUTS: Array<[string, string]> = [
  ["App/bin/Debug/net8.0/App.dll", "MZ\u0000build-1"],
  ["App/obj/project.assets.json", "{\"version\":3}\n"],
];
// Output folders, nested, with no files in them.
const EMPTY_OUTPUT_FOLDERS = ["App/bin/Debug/net8.0", "App/bin/Release", "App/obj/Debug/net8.0", "App/out"];

/** How many files under `dir` `sameWorkspaceSource(recorded, current)` opens, and its answer. */
function compareOpens(dir: string, recorded: string, current: string): { same: boolean; opens: number } {
  const opener = spyOn(fs, "openSync");
  try {
    const same = sameWorkspaceSource(recorded, current);
    const opened = opener.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(dir));
    const opens = new Set(opened).size;
    return { same, opens };
  } finally {
    opener.mockRestore();
  }
}

/** A fingerprint before and after a one-file source edit. */
function editOneFile(dir: string): { before: string; after: string } {
  const before = fingerprint(dir);
  appendFileSync(join(dir, "App/F/C00.cs"), "// edit\n");
  return { before, after: fingerprint(dir) };
}

describe("t-dotnet-empty-output-rewalk", () => {
  test("empty bin/, obj/ and out/ beside a project file open no file when a comparison fails", () => {
    const dir = bareDir();
    write(dir, SOURCE);
    for (const folder of EMPTY_OUTPUT_FOLDERS) mkdirSync(join(dir, folder), { recursive: true });
    const { before, after } = editOneFile(dir);
    expect(after).not.toBe(before);
    expect(compareOpens(dir, before, after)).toEqual({ same: false, opens: 0 });
    // Evidence from before the boundary change has no output lines here, so it
    // is today's value and still matches without the earlier walk.
    expect(compareOpens(dir, after, after)).toEqual({ same: true, opens: 0 });
  });

  test("built output still redoes the earlier walk, so evidence recorded before the change compares", () => {
    const dir = bareDir();
    write(dir, [...SOURCE, ...OUTPUTS]);
    for (const folder of EMPTY_OUTPUT_FOLDERS) mkdirSync(join(dir, folder), { recursive: true });
    const current = fingerprint(dir);
    expect(current).toBe(referenceFingerprint(SOURCE));
    const recorded = referenceFingerprint([...SOURCE, ...OUTPUTS]);
    // The earlier walk reads every file it binds: the source and both outputs.
    expect(compareOpens(dir, recorded, current)).toEqual({ same: true, opens: SOURCE.length + OUTPUTS.length });
    // Once per value: the second comparison reads nothing.
    expect(compareOpens(dir, recorded, current)).toEqual({ same: true, opens: 0 });

    appendFileSync(join(dir, "App/F/C00.cs"), "// edit\n");
    const edited = fingerprint(dir);
    expect(compareOpens(dir, recorded, edited)).toEqual({ same: false, opens: SOURCE.length + OUTPUTS.length });
  });

  test("one file deep in otherwise empty folders, or a symlinked output, still counts as built", () => {
    const deep = bareDir();
    write(deep, [...SOURCE, ["App/obj/Debug/net8.0/ref/App.dll", "MZ\u0000ref"]]);
    mkdirSync(join(deep, "App/bin/Debug"), { recursive: true });
    const deepRecorded = referenceFingerprint([...SOURCE, ["App/obj/Debug/net8.0/ref/App.dll", "MZ\u0000ref"]]);
    expect(compareOpens(deep, deepRecorded, fingerprint(deep)).same).toBe(true);

    const linked = bareDir();
    write(linked, [...SOURCE, ["elsewhere/bin/App.dll", "MZ\u0000linked"]]);
    symlinkSync(join(linked, "elsewhere/bin"), join(linked, "App/bin"), "dir");
    const { before, after } = editOneFile(linked);
    // A symlink is a line of the earlier walk, so the earlier walk runs: the
    // source and the one file the link leads to.
    expect(compareOpens(linked, before, after)).toEqual({ same: false, opens: SOURCE.length + 1 });
  });

  test("output folders deleted: nothing is redone", () => {
    const dir = bareDir();
    write(dir, SOURCE);
    const { before, after } = editOneFile(dir);
    expect(before).toBe(referenceFingerprint(SOURCE));
    expect(compareOpens(dir, before, after)).toEqual({ same: false, opens: 0 });
  });

  test("output folders emptied after a build, then built again, follow each walk", () => {
    const dir = bareDir();
    write(dir, [...SOURCE, ...OUTPUTS]);
    const recorded = referenceFingerprint([...SOURCE, ...OUTPUTS]);
    const built = fingerprint(dir);
    expect(compareOpens(dir, recorded, built).same).toBe(true);

    rmSync(join(dir, "App/bin/Debug/net8.0/App.dll"));
    rmSync(join(dir, "App/obj/project.assets.json"));
    const emptied = fingerprint(dir);
    expect(emptied).toBe(built);
    expect(compareOpens(dir, recorded, emptied)).toEqual({ same: false, opens: 0 });

    write(dir, OUTPUTS);
    const rebuilt = fingerprint(dir);
    expect(rebuilt).toBe(built);
    expect(compareOpens(dir, recorded, rebuilt).same).toBe(true);
  });

  test("an output folder that cannot be listed still redoes the earlier walk", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dir = bareDir();
    write(dir, SOURCE);
    mkdirSync(join(dir, "App/obj/locked"), { recursive: true });
    fs.chmodSync(join(dir, "App/obj/locked"), 0o000);
    try {
      const { before, after } = editOneFile(dir);
      // The earlier walk cannot list it either and gives up: no match, and the
      // source it read before stopping is the cost.
      const result = compareOpens(dir, before, after);
      expect(result.same).toBe(false);
      expect(result.opens).toBeGreaterThan(0);
    } finally {
      fs.chmodSync(join(dir, "App/obj/locked"), 0o755);
    }
  });

  test("a workspace with no .NET project binds bin/ and out/ and redoes nothing", () => {
    const dir = bareDir();
    const files: Array<[string, string]> = [
      ["api/adapter/out/Port.java", "interface Port {}\n"],
      ["node/bin/www", "#!/usr/bin/env node\nrequire('../app');\n"],
      ["node/package.json", "{\"name\":\"web\"}\n"],
    ];
    write(dir, files);
    mkdirSync(join(dir, "node/obj"), { recursive: true });
    const before = fingerprint(dir);
    expect(before).toBe(referenceFingerprint(files));
    writeFileSync(join(dir, "node/bin/www"), "#!/usr/bin/env node\nrequire('../server');\n");
    const after = fingerprint(dir);
    expect(after).not.toBe(before);
    expect(compareOpens(dir, before, after)).toEqual({ same: false, opens: 0 });
  });
});
