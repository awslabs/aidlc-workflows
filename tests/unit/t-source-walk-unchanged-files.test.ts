// covers: function:workspaceSourceState, function:sameWorkspaceSource
//
// Each step hashes the source tree, and on a big project most files have not
// changed since the step before. A file whose size, times and identity are the
// same as when an earlier walk hashed it is not opened again: the walk uses
// the hash it noted then, and every walk still returns what a full read
// returns. Each engine command is a process of its own, so each walk here runs
// in a new one, with openSync watched before the engine loads, and the opens of
// the tree's own files are counted. A full read is a walk after the case has
// removed its own notes.
//   1. a second walk of a tree nobody changed opens none of its files,
//   2. it returns the same fingerprint and listing as the first, and a file
//      changed between two walks is read and listed with its new content,
//   3. after each kind of change a person or a tool makes, a walk with the
//      notes returns what a full read returns and opens the changed file,
//   4. notes damaged, deleted, from another release, or written by several
//      processes at once never change what a walk returns, and a walk that
//      fails writes none,
//   5. notes are kept only in the project's aidlc/.aidlc-engine/source-files/:
//      never by a read-only look, never in a repo beside the project or in a
//      synced folder, and a drive that cannot be trusted for this is read in
//      full; a worktree that leaves that folder out of its own walk keeps them,
//   6. evidence taken over Windows line endings, or before files were left out
//      by name, still compares in a process that opened nothing,
//   7. a file another process keeps open and rewrites in place is read again,
//   8. on Windows, a file another program holds locked, unchanged since it was
//      noted, does not stop the walk.
//
// A file changed moments before a walk is read again by the next one, so a
// tree is left to settle before it is first walked.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  seedWorkspaceShell,
  syncedFolderEnv,
  toPortablePath,
} from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const LIB = join(REPO_ROOT, "core", "tools", "aidlc-lib.ts");
const NOTES_MODULE = join(REPO_ROOT, "core", "tools", "aidlc-source-file-record.ts");
// Longer than the 2.5 s a file must have been left alone before a walk notes it.
const SETTLE_MS = 3_000;
const FILES = 60;

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

// 60 files, each named kept-<n>: text with Unix and with Windows line endings,
// binary files, and scripts with no extension (a walk also looks at those for
// a `#!` line).
function seedFiles(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(root, "src", `kept-${i}.ts`), `export const value${i} = ${i};\n`.repeat(20));
  }
  for (let i = 40; i < 48; i++) {
    writeFileSync(join(root, "src", `kept-${i}.ts`), `export const value${i} = ${i};\r\n`.repeat(20));
  }
  for (let i = 48; i < 56; i++) {
    writeFileSync(join(root, "src", `kept-${i}.bin`), Buffer.from(Array.from({ length: 512 }, (_, at) => (at * 7 + i) % 256)));
  }
  for (let i = 56; i < FILES; i++) writeFileSync(join(root, "scripts", `kept-${i}`), `#!/bin/sh\necho ${i}\n`);
}

function tree(): string {
  const project = createTestProject();
  created.push(project);
  seedFiles(project);
  Bun.sleepSync(SETTLE_MS);
  return project;
}

// A project and a folder beside it, both in one folder the case made.
function projectWithASibling(sibling: string): { project: string; beside: string } {
  const parent = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-"))));
  created.push(parent);
  const project = join(parent, "project");
  mkdirSync(project);
  seedWorkspaceShell(project);
  return { project, beside: join(parent, sibling) };
}

interface Walk {
  fingerprint: string | null;
  listing: [string, string][];
  // The kept-<n> files the walk opened, once per open.
  opened: string[];
  // What the process's comparison says of the recorded values it was given.
  compared: Record<string, boolean>;
  // Its own value as taken over raw line endings, and before files were left out by name.
  raw: string | null;
  legacy: string | null;
  failure: unknown;
}

interface WalkOptions {
  env?: Record<string, string>;
  repos?: string[];
  // Lines run in the walk's process before the engine loads.
  before?: string;
  // Recorded values for the process to compare with what it walks.
  compare?: Record<string, string>;
}

function walkScript(project: string, options: WalkOptions): string {
  return `
    import * as fs from "node:fs";
    import { basename } from "node:path";
    import { spyOn } from "bun:test";
    const opened = [];
    const original = fs.openSync;
    spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
      const name = basename(String(path));
      if (/^kept-[0-9]+(?:[.][a-z]+)?$/.test(name)) opened.push(name);
      return original(path, ...rest);
    });
    ${options.before ?? ""}
    // Loaded once the watch is in place, so the walk's opens go through it.
    const lib = await import(${JSON.stringify(LIB)});
    // The walk keeps the notes, as a step's own command does.
    (await import(${JSON.stringify(NOTES_MODULE)})).keepSourceNotes();
    const state = lib.workspaceSourceState(${JSON.stringify(project)}, undefined, undefined, ${JSON.stringify(options.repos)});
    const compared = {};
    for (const [name, recorded] of Object.entries(${JSON.stringify(options.compare ?? {})})) {
      compared[name] = state !== null && lib.sameWorkspaceSource(recorded, state.fingerprint);
    }
    process.stdout.write(JSON.stringify({
      fingerprint: state === null ? null : state.fingerprint,
      listing: state === null ? [] : [...state.listing],
      opened,
      compared,
      raw: state === null ? null : lib.rawFingerprintForm(state.fingerprint),
      legacy: state === null ? null : lib._legacyWorkspaceSourceFingerprintForTests(state.fingerprint),
      failure: lib.lastWorkspaceSourceFailure(),
    }));
  `;
}

function parsed(status: number | null, stdout: string, stderr: string): Walk {
  expect(status, `${stdout}${stderr}`).toBe(0);
  const result = JSON.parse(stdout) as Walk;
  expect(result.fingerprint, JSON.stringify(result.failure)).not.toBeNull();
  return result;
}

// One walk of `project` in an engine process of its own.
function walk(project: string, options: WalkOptions = {}): Walk {
  const run = spawnSync(process.execPath, ["--eval", walkScript(project, options)], {
    cwd: project,
    encoding: "utf-8",
    env: { ...process.env, ...options.env },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return parsed(run.status, run.stdout, run.stderr);
}

// One walk that may fail: what the process printed, with no expectation on it.
function walkMayFail(project: string): Walk {
  const run = spawnSync(process.execPath, ["--eval", walkScript(project, {})], {
    cwd: project,
    encoding: "utf-8",
    env: process.env,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  return JSON.parse(run.stdout) as Walk;
}

// Walks of `project` in several engine processes at the same time.
async function walksAtOnce(project: string, count: number): Promise<Walk[]> {
  return await Promise.all(Array.from({ length: count }, () => new Promise<Walk>((resolve, reject) => {
    const child = spawn(process.execPath, ["--eval", walkScript(project, {})], { cwd: project, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.on("close", (code) => {
      try {
        resolve(parsed(code, stdout, stderr));
      } catch (error) {
        reject(error);
      }
    });
  })));
}

function notesDir(project: string): string {
  return join(project, "aidlc", ".aidlc-engine", "source-files");
}

function notes(project: string): string[] {
  return existsSync(notesDir(project)) ? readdirSync(notesDir(project)).sort() : [];
}

// Every file in the notes folder, by name, with its bytes.
function notesBytes(project: string): Record<string, string> {
  return Object.fromEntries(notes(project).map((name) => [name, readFileSync(join(notesDir(project), name), "base64")]));
}

// The case's own notes removed, one file at a time, so the next walk reads every file.
function forget(project: string): void {
  for (const name of notes(project)) unlinkSync(join(notesDir(project), name));
}

function fullRead(project: string, options: WalkOptions = {}): Walk {
  forget(project);
  return walk(project, options);
}

// A walk that may use the notes, checked against a full read of the same tree.
function asAFullRead(project: string, label: string): Walk {
  const noted = walk(project);
  const full = fullRead(project);
  expect(noted.fingerprint, label).toBe(full.fingerprint);
  expect(noted.listing, label).toEqual(full.listing);
  expect(noted.raw, label).toBe(full.raw);
  expect(noted.legacy, label).toBe(full.legacy);
  return noted;
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// The file's bytes changed at the same size: its first byte turns into another letter.
function sameSize(path: string): void {
  const bytes = readFileSync(path);
  bytes[0] = bytes[0] === 0x65 ? 0x66 : 0x65;
  writeFileSync(path, bytes);
}

// `change` with the file's modified time put back to what it was.
function timesPutBack(path: string, change: () => void): void {
  const before = statSync(path);
  change();
  utimesSync(path, before.atime, before.mtime);
}

// Everything in the project outside the notes folder, by path, with a hash of its bytes.
function outsideTheNotes(project: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      const at = rel ? `${rel}/${name}` : name;
      if (at === "aidlc/.aidlc-engine/source-files") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path, at);
      else out[at] = sha256(readFileSync(path));
    }
  };
  visit(project, "");
  return out;
}

function said(child: ChildProcess, word: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = "";
    const onData = (chunk: Buffer) => {
      seen += chunk.toString();
      if (seen.split(/\r?\n/).includes(word)) {
        child.stdout?.off("data", onData);
        resolve();
      }
    };
    child.stdout?.on("data", onData);
    child.once("exit", (code) => reject(new Error(`exited ${code} before ${word}: ${seen}`)));
    child.once("error", reject);
  });
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

describe("t-source-walk-unchanged-files: a walk does not read again a file that has not changed", () => {
  test("1. a second walk of a tree nobody changed, in a new process, opens none of its files", () => {
    const project = tree();
    const first = walk(project);
    // The watch sees the first walk read every file.
    expect(new Set(first.opened).size).toBe(FILES);
    expect(walk(project).opened).toEqual([]);
  });

  test("2. it returns what the first walk returned, and a changed file is read and listed with its new content", () => {
    const project = tree();
    const first = walk(project);
    const again = walk(project);
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(again.listing).toEqual(first.listing);

    const text = "export const changed = true;\n";
    writeFileSync(join(project, "src", "kept-3.ts"), text);
    const changed = walk(project);
    expect(changed.opened).toContain("kept-3.ts");
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    const listed = new Map(changed.listing);
    expect(listed.get("\0src/kept-3.ts")).toBe(`100644 ${sha256(text)}`);
    const rest = (listing: [string, string][]) => listing.filter(([key]) => key !== "\0src/kept-3.ts");
    expect(rest(changed.listing)).toEqual(rest(first.listing));
  });

  test("3. after each kind of change, a walk with the notes returns what a full read returns and opens the changed file", () => {
    const project = tree();
    walk(project);
    const file = (name: string) => join(project, "src", name);
    const steps: [string, string | null, () => void][] = [
      ["a same-size edit", "kept-1.ts", () => sameSize(file("kept-1.ts"))],
      ["a same-size edit, modified time put back", "kept-5.ts", () => timesPutBack(file("kept-5.ts"), () => sameSize(file("kept-5.ts")))],
      ["a same-size edit of Windows text, modified time put back", "kept-41.ts", () => timesPutBack(file("kept-41.ts"), () => sameSize(file("kept-41.ts")))],
      ["a same-size edit of a binary file, modified time put back", "kept-49.bin", () => timesPutBack(file("kept-49.bin"), () => sameSize(file("kept-49.bin")))],
      ["replaced by a file of the same size renamed over it, its old time put on it", "kept-7.ts", () => {
        const before = statSync(file("kept-7.ts"));
        const bytes = readFileSync(file("kept-7.ts"));
        bytes[0] = bytes[0] === 0x65 ? 0x66 : 0x65;
        writeFileSync(file("kept-7.ts.new"), bytes);
        utimesSync(file("kept-7.ts.new"), before.atime, before.mtime);
        renameSync(file("kept-7.ts.new"), file("kept-7.ts"));
      }],
      ["touched, its content the same", "kept-9.ts", () => {
        const now = new Date();
        utimesSync(file("kept-9.ts"), now, now);
      }],
      ["removed and written again with its own bytes, as a checkout puts a file back", "kept-15.ts", () => {
        const bytes = readFileSync(file("kept-15.ts"));
        unlinkSync(file("kept-15.ts"));
        writeFileSync(file("kept-15.ts"), bytes);
      }],
      ["rewritten with other bytes and then its own again, as a branch switch and back does", "kept-23.ts", () => {
        const bytes = readFileSync(file("kept-23.ts"));
        writeFileSync(file("kept-23.ts"), "export const other = 1;\n");
        writeFileSync(file("kept-23.ts"), bytes);
      }],
      ["deleted", null, () => unlinkSync(file("kept-11.ts"))],
      ["added", "kept-60.ts", () => writeFileSync(file("kept-60.ts"), "export const added = 1;\n")],
      ["a folder renamed", "kept-57", () => renameSync(join(project, "scripts"), join(project, "tools"))],
      ["the folder renamed back", "kept-57", () => renameSync(join(project, "tools"), join(project, "scripts"))],
    ];
    if (process.platform !== "win32") steps.push(["made executable", "kept-13.ts", () => chmodSync(file("kept-13.ts"), 0o755)]);
    for (const [label, target, change] of steps) {
      change();
      const noted = asAFullRead(project, label);
      if (target !== null) expect(noted.opened, label).toContain(target);
    }
  });

  test("3b. a file whose times are ahead of the clock is never taken from the notes, even edited again with the same times put back", () => {
    const project = tree();
    walk(project);
    const path = join(project, "src", "kept-19.ts");
    const ahead = new Date(Date.now() + 3_600_000);
    sameSize(path);
    utimesSync(path, ahead, ahead);
    expect(asAFullRead(project, "an hour ahead").opened).toContain("kept-19.ts");
    sameSize(path);
    utimesSync(path, ahead, ahead);
    expect(asAFullRead(project, "an hour ahead, edited again").opened).toContain("kept-19.ts");
    // Nothing changed since that walk: every other file is taken from the notes, and that one is still read.
    expect(walk(project).opened).toEqual(["kept-19.ts"]);
  });

  test("4. notes damaged, deleted or from another release never change what a walk returns", () => {
    const project = tree();
    const first = walk(project);
    for (const name of notes(project)) writeFileSync(join(notesDir(project), name), "not notes\n\0\t\t\n");
    const damaged = walk(project);
    expect(damaged.fingerprint).toBe(first.fingerprint);
    expect(new Set(damaged.opened).size).toBe(FILES);
    forget(project);
    const deleted = walk(project);
    expect(deleted.fingerprint).toBe(first.fingerprint);
    expect(new Set(deleted.opened).size).toBe(FILES);
    for (const name of notes(project)) {
      // Whole as another release would write it: its own first line, and the last line over what is above it.
      const path = join(notesDir(project), name);
      const text = readFileSync(path, "utf-8");
      const body = text.slice(0, text.lastIndexOf("\nsum\t") + 1).replace(/^([^\n]*) \S+\n/, "$1 0.0.0-another\n");
      writeFileSync(path, `${body}sum\t${sha256(body)}\n`);
    }
    const other = walk(project);
    expect(other.fingerprint).toBe(first.fingerprint);
    expect(new Set(other.opened).size).toBe(FILES);
  });

  test("4c. notes with a damaged line under a good first line are not used", () => {
    const project = tree();
    const first = walk(project);
    for (const name of notes(project)) {
      const path = join(notesDir(project), name);
      const lines = readFileSync(path, "utf-8").split("\n");
      const fields = lines[3].split("\t");
      fields[5] = fields[5].replace(/^./, (digit) => (digit === "0" ? "1" : "0"));
      lines[3] = fields.join("\t");
      writeFileSync(path, lines.join("\n"));
    }
    const damaged = walk(project);
    expect(damaged.fingerprint).toBe(first.fingerprint);
    expect(damaged.listing).toEqual(first.listing);
    expect(new Set(damaged.opened).size).toBe(FILES);
  });

  const cannotDenyRead = (typeof process.getuid === "function" && process.getuid() === 0) || process.platform === "win32";
  test.skipIf(cannotDenyRead)("4d. a walk that fails writes no notes", () => {
    const project = tree();
    walk(project);
    const kept = notesBytes(project);
    const locked = join(project, "src", "kept-27.ts");
    chmodSync(locked, 0o000);
    try {
      expect(walkMayFail(project).fingerprint).toBeNull();
      expect(notesBytes(project)).toEqual(kept);
    } finally {
      chmodSync(locked, 0o644);
    }
  });

  test("4b. four walks at once, with no notes yet and then with notes, all return what a full read returns, and the notes still serve", async () => {
    const project = tree();
    const full = walk(project);
    forget(project);
    for (const round of ["no notes yet", "notes"]) {
      for (const result of await walksAtOnce(project, 4)) {
        expect(result.fingerprint, round).toBe(full.fingerprint);
        expect(result.listing, round).toEqual(full.listing);
      }
    }
    expect(walk(project).opened).toEqual([]);
  });

  test("5. a read-only look returns what a walk returns and writes nothing; walks change nothing outside the notes folder", () => {
    const project = tree();
    const before = outsideTheNotes(project);
    const probe = { env: { AIDLC_STOP_HOOK_PROBE: "1" } };
    const looked = walk(project, probe);
    expect(existsSync(notesDir(project))).toBe(false);
    const first = walk(project);
    expect(looked.fingerprint).toBe(first.fingerprint);
    expect(looked.listing).toEqual(first.listing);
    walk(project);
    expect(outsideTheNotes(project)).toEqual(before);
  });

  test("5b. walks keep notes, and a read-only look leaves them byte for byte", () => {
    const project = tree();
    const first = walk(project);
    expect(notes(project).length).toBeGreaterThan(0);
    const kept = notesBytes(project);
    const looked = walk(project, { env: { AIDLC_STOP_HOOK_PROBE: "1" } });
    expect(looked.fingerprint).toBe(first.fingerprint);
    expect(looked.opened).toEqual([]);
    expect(notesBytes(project)).toEqual(kept);
  });

  test("5c. a repo beside the project gets nothing written in it, and its files are not read again", () => {
    const { project, beside } = projectWithASibling("beside");
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: "beside", path: "../beside" }] })}\n`);
    seedFiles(beside);
    Bun.sleepSync(SETTLE_MS);
    const listed = () => readdirSync(beside, { recursive: true }).map(String).sort();
    const before = listed();
    const first = walk(project, { repos: ["beside"] });
    expect(new Set(first.opened).size).toBe(FILES);
    const again = walk(project, { repos: ["beside"] });
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(again.listing).toEqual(first.listing);
    expect(listed()).toEqual(before);
    expect(again.opened).toEqual([]);
  });

  test("5d. a drive that keeps a file's change time when its modified time is set is read in full every walk", () => {
    const project = tree();
    // The module that keeps the notes stands in for such a drive.
    const keeps = {
      before: `(await import(${JSON.stringify(NOTES_MODULE)}))._setSourceFileRecordTestHooksForTests({ changeTimeMoves: false });`,
    };
    const first = walk(project, keeps);
    const again = walk(project, keeps);
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(new Set(again.opened).size).toBe(FILES);
  });

  test("5d2. a check of the drive that cannot tell keeps no notes, and the next walk asks again", () => {
    const project = tree();
    const cannotTell = {
      before: `(await import(${JSON.stringify(NOTES_MODULE)}))._setSourceFileRecordTestHooksForTests({ changeTimeMoves: null });`,
    };
    const first = walk(project, cannotTell);
    expect(notes(project).filter((name) => name.endsWith(".txt"))).toEqual([]);
    const asked = walk(project);
    expect(asked.fingerprint).toBe(first.fingerprint);
    expect(new Set(asked.opened).size).toBe(FILES);
    expect(walk(project).opened).toEqual([]);
  });

  test("5e. a project in a synced folder gets no notes and is read in full", () => {
    const { project, beside: home } = projectWithASibling("home");
    mkdirSync(home);
    seedFiles(project);
    Bun.sleepSync(SETTLE_MS);
    const synced = { env: syncedFolderEnv(project, home) };
    const first = walk(project, synced);
    const again = walk(project, synced);
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(new Set(again.opened).size).toBe(FILES);
    expect(notes(project)).toEqual([]);
  });

  test("5f. a worktree whose own rule leaves aidlc/.aidlc-engine/ out of its walk keeps notes", () => {
    const project = createTestProject();
    created.push(project);
    seedFiles(project);
    mkdirSync(join(project, ".aidlc"), { recursive: true });
    writeFileSync(join(project, ".aidlc", "worktree-meta.json"), `${JSON.stringify({ repoSelector: "web" })}\n`);
    Bun.sleepSync(SETTLE_MS);
    const first = walk(project);
    const again = walk(project);
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(again.listing).toEqual(first.listing);
    expect(again.opened).toEqual([]);
  });

  test("5g. a walk that writes its notes removes notes of a folder that is gone and old temp files, and nothing else", () => {
    const project = tree();
    walk(project);
    expect(notes(project).length).toBeGreaterThan(0);
    const gone = join(notesDir(project), "000000000000000000000000.txt");
    writeFileSync(gone, `made-up first line\nroot\t${join(project, "gone")}\n`);
    const stale = join(notesDir(project), "000000000000000000000000.txt.1.made-up.tmp");
    writeFileSync(stale, "made-up");
    const old = new Date(Date.now() - 120_000);
    utimesSync(stale, old, old);
    const other = join(notesDir(project), "keep.me");
    writeFileSync(other, "made-up");
    const young = join(notesDir(project), "000000000000000000000000.txt.2.made-up.tmp");
    writeFileSync(young, "made-up");
    sameSize(join(project, "src", "kept-29.ts"));
    walk(project);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(young)).toBe(true);
    expect(notes(project).filter((name) => name.endsWith(".txt")).length).toBe(1);
  });

  test("6. evidence taken over Windows line endings, or before files were left out by name, still compares in a process that opened nothing", () => {
    const project = createTestProject();
    created.push(project);
    seedFiles(project);
    writeFileSync(join(project, ".DS_Store"), "made-up finder data\n");
    Bun.sleepSync(SETTLE_MS);
    const full = walk(project);
    expect(full.raw).not.toBeNull();
    expect(full.legacy).not.toBeNull();
    const noted = walk(project, { compare: { raw: full.raw as string, legacy: full.legacy as string } });
    expect(noted.raw).toBe(full.raw);
    expect(noted.legacy).toBe(full.legacy);
    expect(noted.compared).toEqual({ raw: true, legacy: true });
    expect(noted.opened).toEqual([]);
  });

  test("6b. a same-size edit of a file left out by name moves the earlier value as a full read does", () => {
    const project = createTestProject();
    created.push(project);
    seedFiles(project);
    const finder = join(project, ".DS_Store");
    writeFileSync(finder, "made-up finder data\n");
    Bun.sleepSync(SETTLE_MS);
    const first = walk(project);
    walk(project);
    timesPutBack(finder, () => sameSize(finder));
    const noted = asAFullRead(project, "a same-size edit of a file left out by name");
    expect(noted.legacy).not.toBe(first.legacy);
  });

  test("7. a file another process keeps open and rewrites in place at the same size is read again", async () => {
    const project = tree();
    walk(project);
    const path = join(project, "src", "kept-21.ts");
    const bytes = readFileSync(path);
    bytes[0] = bytes[0] === 0x65 ? 0x66 : 0x65;
    const holder = spawn(process.execPath, ["--eval", `
      import * as fs from "node:fs";
      const fd = fs.openSync(${JSON.stringify(path)}, "r+");
      fs.writeSync(fd, Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64"), 0, ${bytes.length}, 0);
      process.stdout.write("written\\n");
      process.stdin.once("data", () => { fs.closeSync(fd); process.exit(0); });
    `], { cwd: project, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    try {
      await said(holder, "written");
      const held = walk(project);
      expect(new Map(held.listing).get("\0src/kept-21.ts")).toBe(`100644 ${sha256(bytes)}`);
      expect(held.opened).toContain("kept-21.ts");
      holder.stdin.write("close\n");
      await exited(holder);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    }
  });

  test.skipIf(process.platform !== "win32")("8. a file another program holds locked, unchanged since a walk noted it, does not stop the walk", async () => {
    const project = tree();
    const first = walk(project);
    walk(project);
    const shell = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "$f = [System.IO.File]::Open($env:LOCKED_FILE, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()",
    ], { env: { ...process.env, LOCKED_FILE: join(project, "src", "kept-25.ts") }, stdio: ["pipe", "pipe", "pipe"] });
    try {
      await said(shell, "locked");
      const locked = walk(project);
      expect(locked.fingerprint).toBe(first.fingerprint);
      expect(locked.listing).toEqual(first.listing);
      shell.stdin.write("done\n");
      await exited(shell);
    } finally {
      if (shell.exitCode === null && shell.signalCode === null) shell.kill();
    }
  });
});
