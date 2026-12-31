// covers: function:workspaceSourceState, function:sameWorkspaceSource, function:earlierOutputLimit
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
//      fails writes none (9 has the one exception),
//   5. notes are kept only in the project's aidlc/.aidlc-engine/source-files/:
//      never by a read-only look, never in a repo beside the project or in a
//      synced folder, and a drive that cannot be trusted for this is read in
//      full; a worktree that leaves that folder out of its own walk keeps them,
//  10. a long walk saves its notes on the way, so one that is cut off, or that
//      fails after a save, keeps what it had read and the next one opens only
//      the rest: the lines of files it did not reach stay, its own or another
//      walk's, the command that creates the work keeps notes too, and a save
//      that cannot be made costs the walk nothing,
//   6. evidence taken over Windows line endings, or before files were left out
//      by name, still compares in a process that opened nothing,
//   7. a file another process keeps open and rewrites in place is read again,
//   8. on Windows, a file another program holds locked, unchanged since it was
//      noted, does not stop the walk,
//   9. a comparison nothing matches walks a .NET project a second time with its
//      build output taken in, and stops past 10,000 such files or 256 MB. What
//      it read by then is noted as at the end of any walk: the next command
//      opens only what has changed, and answers what a full read answers.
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
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  seedAidlcMemory,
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
  // How often it put a notes file in its place, when the case asks for the count.
  puts?: number;
}

interface WalkOptions {
  env?: Record<string, string>;
  repos?: string[];
  // Lines run in the walk's process before the engine loads.
  before?: string;
  // Recorded values for the process to compare with what it walks.
  compare?: Record<string, string>;
  // The walk saves before every file it reads, as a long one does every 30
  // seconds, with these answers of the module's own test hooks beside it.
  saving?: { changeTimeMoves?: boolean | null };
  // The process ends as the walk asks for one more of the tree's files than
  // this, so it has read exactly that many.
  stopAfter?: number;
  // Another process, run to its end as the walk asks for its file after `files`.
  meanwhile?: { files: number; script: string };
  // Off in a process that keeps no notes, as any command that is no step.
  keeps?: false;
  // Counts how often a notes file is put in its place, or refuses it each time.
  puts?: "counted" | "refused";
}

// What a process ends with when its walk was cut off.
const CUT_OFF = 9;

function walkScript(project: string, options: WalkOptions): string {
  return `
    import { spawnSync } from "node:child_process";
    import * as fs from "node:fs";
    import { basename, dirname } from "node:path";
    import { spyOn } from "bun:test";
    const opened = [];
    const original = fs.openSync;
    const { stopAfter, meanwhile, puts } = ${JSON.stringify({ stopAfter: options.stopAfter, meanwhile: options.meanwhile, puts: options.puts })};
    const asked = new Set();
    spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
      const name = basename(String(path));
      if (/^kept-[0-9]+(?:[.][a-z]+)?$/.test(name)) {
        if (!asked.has(name)) {
          if (asked.size === stopAfter) process.exit(${CUT_OFF});
          if (asked.size === meanwhile?.files) {
            const other = spawnSync(process.execPath, ["--eval", meanwhile.script], { cwd: process.cwd(), env: process.env, encoding: "utf-8" });
            if (other.status !== ${CUT_OFF}) throw new Error("the other walk: " + other.status + other.stdout + other.stderr);
          }
          asked.add(name);
        }
        opened.push(name);
      }
      return original(path, ...rest);
    });
    let put = 0;
    if (puts !== undefined) {
      const rename = fs.renameSync;
      spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (basename(dirname(String(to))) === "source-files") {
          put += 1;
          if (puts === "refused") throw Object.assign(new Error("made-up"), { code: "EIO" });
        }
        return rename(from, to);
      });
    }
    ${options.before ?? ""}
    ${options.saving === undefined ? "" : `(await import(${JSON.stringify(NOTES_MODULE)}))._setSourceFileRecordTestHooksForTests(${JSON.stringify({ saveEveryMs: 0, ...options.saving })});`}
    // Loaded once the watch is in place, so the walk's opens go through it.
    const lib = await import(${JSON.stringify(LIB)});
    // The walk keeps the notes, as a step's own command does.
    ${options.keeps === false ? "" : `(await import(${JSON.stringify(NOTES_MODULE)})).keepSourceNotes();`}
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
      ...(puts === undefined ? {} : { puts: put }),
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
function walkMayFail(project: string, options: WalkOptions = {}): Walk {
  const run = spawnSync(process.execPath, ["--eval", walkScript(project, options)], {
    cwd: project,
    encoding: "utf-8",
    env: { ...process.env, ...options.env },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  return JSON.parse(run.stdout) as Walk;
}

// One long walk that is cut off once it has read `files` of the tree's files,
// as a walk is when the tool that runs the command stops it.
function cutOff(project: string, files: number, options: WalkOptions = {}): void {
  const run = spawnSync(process.execPath, ["--eval", walkScript(project, { saving: {}, ...options, stopAfter: files })], {
    cwd: project,
    encoding: "utf-8",
    env: { ...process.env, ...options.env },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(CUT_OFF);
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

// The files the project's notes hold a line for, by path below their root.
function notedPaths(project: string): string[] {
  return notes(project).filter((name) => name.endsWith(".txt"))
    .flatMap((name) => readFileSync(join(notesDir(project), name), "utf-8").split("\n"))
    .map((line) => line.split("\t")).filter((fields) => fields.length === 9)
    .map((fields) => toPortablePath(fields[8])).sort();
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

// What `during` returns while another Windows program holds `path` open and shares it with nobody.
async function whileLocked<T>(path: string, during: () => T): Promise<T> {
  const shell = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command",
    "$f = [System.IO.File]::Open($env:LOCKED_FILE, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()",
  ], { env: { ...process.env, LOCKED_FILE: path }, stdio: ["pipe", "pipe", "pipe"] });
  try {
    await said(shell, "locked");
    const result = during();
    shell.stdin.write("done\n");
    await exited(shell);
    return result;
  } finally {
    if (shell.exitCode === null && shell.signalCode === null) shell.kill();
  }
}

// The .NET tree of group 9. In the order a walk takes: 20 sources in App/Code,
// the project file's bin/ (6 files), the project file, its obj/ (4 files), and 5
// sources in Later/. A size of 8 output files is passed in obj/, so the second
// walk reads all but two outputs and what is in Later/.
const OVER_SIZE = { AIDLC_TEST_SOURCE_LEGACY_MAX_FILES: "8" };
const READ_BEFORE_THE_STOP = [
  ...Array.from({ length: 20 }, (_, i) => `App/Code/kept-${i}.cs`),
  ...Array.from({ length: 6 }, (_, i) => `App/bin/kept-${30 + i}.dll`),
  "App/kept-90.csproj",
  "App/obj/kept-36.json",
  "App/obj/kept-37.json",
];

function seedDotnet(project: string): void {
  for (const folder of ["App/Code", "App/bin", "App/obj", "Later"]) mkdirSync(join(project, folder), { recursive: true });
  writeFileSync(join(project, "App", "kept-90.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />\n");
  for (let i = 0; i < 20; i++) {
    writeFileSync(join(project, "App", "Code", `kept-${i}.cs`), `class C${i} {}${i < 4 ? "\r\n" : "\n"}`.repeat(20));
  }
  for (let i = 30; i < 36; i++) writeFileSync(join(project, "App", "bin", `kept-${i}.dll`), `MZ\0build ${i}`);
  seedObj(project);
  for (let i = 50; i < 55; i++) writeFileSync(join(project, "Later", `kept-${i}.cs`), `class L${i} {}\n`);
}

function seedObj(project: string): void {
  for (let i = 36; i < 40; i++) writeFileSync(join(project, "App", "obj", `kept-${i}.json`), `{"restore":${i}}\n`);
}

function emptyObj(project: string): void {
  for (const name of readdirSync(join(project, "App", "obj"))) unlinkSync(join(project, "App", "obj", name));
}

function dotnetTree(): string {
  const project = createTestProject();
  created.push(project);
  seedDotnet(project);
  Bun.sleepSync(SETTLE_MS);
  return project;
}

const NOTHING_RECORDED = "0".repeat(64);

// One command that compares recorded values with the tree. The first one matches
// nothing, so the second walk runs in every command: the engine's own count of its walks says so.
function comparing(project: string, options: WalkOptions = {}): Walk {
  const folder = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-"));
  created.push(folder);
  const trace = join(folder, "walks.txt");
  const result = walk(project, {
    ...options,
    env: { ...options.env, AIDLC_TEST_SOURCE_WALK_TRACE: trace },
    compare: { nothing: NOTHING_RECORDED, ...options.compare },
  });
  expect(readFileSync(trace, "utf-8").split("\n").filter(Boolean).length, "walks in one command").toBe(2);
  expect(result.compared.nothing).toBe(false);
  expect(result.failure).toBeNull();
  return result;
}

// The files a command opened, each once.
function openedOnce(result: Walk): string[] {
  return [...new Set(result.opened)].sort();
}

function namesOf(paths: string[]): string[] {
  return paths.map((path) => path.slice(path.lastIndexOf("/") + 1)).sort();
}

// The project's notes files, each with its first three lines and its line for each file. A
// path is written as the platform writes it. The second walk's file is the one with build output.
function notesFiles(project: string): { head: string[]; noted: Map<string, string> }[] {
  return notes(project).map((name) => {
    const lines = readFileSync(join(notesDir(project), name), "utf-8").split("\n");
    const noted = lines.filter((line) => line.split("\t").length === 9)
      .map((line): [string, string] => [line.split("\t")[8].split(sep).join("/"), line]);
    return { head: lines.slice(0, 3), noted: new Map(noted) };
  });
}

function notedBySecondWalk(project: string): string[] {
  return [...notesFiles(project).find(({ noted }) => noted.has("App/bin/kept-30.dll"))?.noted.keys() ?? []].sort();
}

// The value a release from before .NET build output left the boundary recorded for the tree as it is now.
function recordedWithOutputs(project: string): string {
  const files = new Map(walk(project).listing.map(([key, entry]): [string, string] => [key.slice(1), entry]));
  for (const folder of ["App/bin", "App/obj"]) {
    for (const name of readdirSync(join(project, folder))) {
      files.set(`${folder}/${name}`, `100644 ${sha256(readFileSync(join(project, folder, name)))}`);
    }
  }
  const inWalkOrder = (left: string, right: string): number => {
    const a = left.split("/");
    const b = right.split("/");
    let at = 0;
    while (a[at] === b[at]) at += 1;
    return a[at] < b[at] ? -1 : 1;
  };
  const lines = [...files.keys()].sort(inWalkOrder).map((path) => {
    const [mode, sha] = (files.get(path) as string).split(" ");
    return `file:${path}:${mode === "100755" ? "x" : "-"}=${sha}`;
  });
  return sha256(["aidlc-workspace-source-v2", `filesystem=${sha256(["aidlc-filesystem-source-v2", ...lines].join("\n"))}`].join("\n"));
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

  // In the order a walk takes, the tree is scripts/ (kept-56 to kept-59) and
  // then src/ by name (kept-0, kept-1, kept-10 and so on, kept-9 last).

  test("10. a walk cut off half way keeps what it read, and the next one opens only the rest", () => {
    const project = tree();
    cutOff(project, 30);
    const next = asAFullRead(project, "after a walk cut off at 30 files");
    expect(new Set(next.opened).size).toBe(FILES - 30);
    expect(next.opened).not.toContain("kept-56");
    expect(next.opened).not.toContain("kept-0.ts");
  });

  test("10b. a walk cut off twice still gets to its end, each going on from the one before", () => {
    const project = tree();
    cutOff(project, 20);
    cutOff(project, 20);
    const last = asAFullRead(project, "after two walks cut off at 20 files each");
    expect(new Set(last.opened).size).toBe(FILES - 40);
  });

  test("10c. a walk cut off keeps the lines of the files it did not reach", () => {
    const project = tree();
    walk(project);
    sameSize(join(project, "scripts", "kept-56"));
    sameSize(join(project, "src", "kept-9.ts"));
    Bun.sleepSync(SETTLE_MS);
    // It reads the first of the two and is cut off as it asks for the last file of the tree.
    cutOff(project, 1);
    const next = asAFullRead(project, "after a walk cut off between two changed files");
    expect(new Set(next.opened)).toEqual(new Set(["kept-9.ts"]));
  });

  test("10d. a walk that finishes after one that was cut off drops the lines of files that are gone", () => {
    const project = tree();
    cutOff(project, 30);
    unlinkSync(join(project, "src", "kept-1.ts"));
    walk(project);
    const files = ["scripts", "src"].flatMap((dir) => readdirSync(join(project, dir)).map((name) => `${dir}/${name}`)).sort();
    expect(files.length).toBe(FILES - 1);
    expect(notedPaths(project)).toEqual(files);
  });

  test("10e. the walk that goes on reads again only a noted file that has changed since", () => {
    const project = tree();
    cutOff(project, 30);
    const text = "export const changed = true;\n";
    writeFileSync(join(project, "src", "kept-3.ts"), text);
    const next = asAFullRead(project, "a noted file changed after the walk was cut off");
    expect(new Set(next.opened).size).toBe(FILES - 30 + 1);
    expect(next.opened).toContain("kept-3.ts");
    expect(new Map(next.listing).get("\0src/kept-3.ts")).toBe(`100644 ${sha256(text)}`);
  });

  test("10g. a walk in a process that keeps no notes saves none on the way", () => {
    const project = tree();
    const others: WalkOptions[] = [{ keeps: false }, { env: { AIDLC_ROUTE_CHECK: "1" } }, { env: { AIDLC_STOP_HOOK_PROBE: "1" } }];
    for (const other of others) {
      cutOff(project, 30, other);
      expect(notes(project), JSON.stringify(other)).toEqual([]);
    }
    walk(project);
    const kept = notesBytes(project);
    for (let i = 0; i < 3; i++) sameSize(join(project, "src", `kept-${i}.ts`));
    Bun.sleepSync(SETTLE_MS);
    for (const other of others) {
      cutOff(project, 2, other);
      expect(notesBytes(project), JSON.stringify(other)).toEqual(kept);
    }
  });

  test("10h. a long walk saves nothing in a synced folder, or on a drive whose times cannot be trusted", () => {
    const { project: synced, beside: home } = projectWithASibling("home");
    mkdirSync(home);
    seedFiles(synced);
    const project = tree();
    cutOff(synced, 30, { env: syncedFolderEnv(synced, home) });
    expect(notes(synced)).toEqual([]);
    cutOff(project, 30, { saving: { changeTimeMoves: null } });
    expect(notes(project)).toEqual([]);
    cutOff(project, 30, { saving: { changeTimeMoves: false } });
    expect(notedPaths(project)).toEqual([]);
  });

  test("10i. a short walk writes its notes once, at its end, and a walk that finds nothing changed writes none", () => {
    const project = tree();
    expect(walk(project, { puts: "counted" }).puts).toBe(1);
    expect(walk(project, { puts: "counted" }).puts).toBe(0);
    sameSize(join(project, "src", "kept-4.ts"));
    Bun.sleepSync(SETTLE_MS);
    expect(walk(project, { puts: "counted" }).puts).toBe(1);
  });

  test("10j. a second walk of a .NET project, cut off among the build outputs, keeps what it read", () => {
    const project = createTestProject();
    created.push(project);
    for (const folder of ["App/Code", "App/obj"]) mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, "App", "Code", "kept-91.cs"), "class C {}\n");
    writeFileSync(join(project, "App", "kept-90.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />\n");
    for (let i = 0; i < 40; i++) writeFileSync(join(project, "App", "obj", `kept-${i}.json`), `{"restore":${i}}\n`);
    Bun.sleepSync(SETTLE_MS);
    // A recorded value nothing matches brings the second walk, with obj/ taken in.
    const compare = { nothing: "0".repeat(64) };
    const outputs = (opened: string[]) => new Set(opened.filter((name) => name.endsWith(".json"))).size;
    // The two sources, then 20 of the outputs.
    cutOff(project, 22, { compare });
    const next = walk(project, { compare });
    expect(next.compared).toEqual({ nothing: false });
    expect(outputs(next.opened)).toBe(20);
    expect(outputs(walk(project, { compare }).opened)).toBe(0);
  });

  test("10k. creating the work keeps the notes of the walk it takes, so the next walk opens nothing", () => {
    // A project as a fresh install leaves it: no work yet, and no folder of the engine's own.
    const project = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-"))));
    created.push(project);
    seedAidlcMemory(project);
    // The built tree this copies has one once another test file ran a command of the engine in it.
    rmSync(join(project, "aidlc", ".aidlc-engine"), { recursive: true, force: true });
    seedFiles(project);
    Bun.sleepSync(SETTLE_MS);
    const run = spawnSync(process.execPath, [
      join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "intent-create", "--scope", "bugfix",
      "--arguments", "Fix the greeting", "--label", "greeting", "--project-dir", project,
    ], { cwd: project, encoding: "utf-8", env: process.env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    const next = asAFullRead(project, "after the work was created");
    expect(next.opened).toEqual([]);
  });

  test("10m. a walk cut off in a repo beside the project keeps the project's files and that repo's", () => {
    const { project, beside } = projectWithASibling("beside");
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: "beside", path: "../beside" }] })}\n`);
    writeFileSync(join(project, "kept-90.ts"), "export const own = true;\n");
    seedFiles(beside);
    Bun.sleepSync(SETTLE_MS);
    // The project's own file, then 30 of the repo's.
    cutOff(project, 31, { repos: ["beside"] });
    const next = walk(project, { repos: ["beside"] });
    expect(new Set(next.opened).size).toBe(FILES - 30);
    expect(next.opened).not.toContain("kept-90.ts");
    const full = fullRead(project, { repos: ["beside"] });
    expect(next.fingerprint).toBe(full.fingerprint);
    expect(next.listing).toEqual(full.listing);
  });

  test("10n. of two walks at once, the one that saves last keeps what the other had saved", () => {
    const project = tree();
    // The first has read 10 files when the second starts from those, reads 30
    // more, saves them and is cut off. The first then reads one more and saves.
    cutOff(project, 11, { meanwhile: { files: 10, script: walkScript(project, { saving: {}, stopAfter: 30 }) } });
    const next = asAFullRead(project, "after two walks at once, both cut off");
    expect(new Set(next.opened).size).toBe(FILES - 40);
  });

  test("10o. a long walk that fails keeps what it had saved, and the next one returns what a full read returns", () => {
    const project = tree();
    // The limit is passed as src/ is listed, once the four files of scripts/ are read.
    const limit = readdirSync(project).length + 4 + 10;
    const failed = walkMayFail(project, { saving: {}, env: { AIDLC_TEST_SOURCE_MAX_ENTRIES: String(limit) } });
    expect(failed.fingerprint).toBeNull();
    expect(failed.failure).toMatchObject({ code: "budget-entries" });
    const next = asAFullRead(project, "after a walk that failed");
    // Each save comes before a read, so the last file read before the end is not in one.
    expect(new Set(next.opened).size).toBe(FILES - 3);
  });

  test("10p. a save that cannot be put in its place leaves the earlier notes whole, and the walk goes on", () => {
    const project = tree();
    walk(project);
    const kept = notesBytes(project);
    for (let i = 0; i < 3; i++) sameSize(join(project, "src", `kept-${i}.ts`));
    Bun.sleepSync(SETTLE_MS);
    const refused = walk(project, { saving: {}, puts: "refused" });
    expect(refused.puts).toBeGreaterThan(0);
    // Nothing half written stays beside them either.
    expect(notesBytes(project)).toEqual(kept);
    const full = fullRead(project);
    expect(refused.fingerprint).toBe(full.fingerprint);
    expect(refused.listing).toEqual(full.listing);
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
    const locked = await whileLocked(join(project, "src", "kept-25.ts"), () => walk(project));
    expect(locked.fingerprint).toBe(first.fingerprint);
    expect(locked.listing).toEqual(first.listing);
  });

  test("9. over the size in files, a second command opens no file again", () => {
    const project = dotnetTree();
    const first = comparing(project, { env: OVER_SIZE });
    // The first walk reads every source; the second reads up to the stop.
    expect(openedOnce(first)).toEqual(namesOf([...READ_BEFORE_THE_STOP, ...Array.from({ length: 5 }, (_, i) => `Later/kept-${50 + i}.cs`)]));
    const again = comparing(project, { env: OVER_SIZE });
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(again.listing).toEqual(first.listing);
    expect(again.opened).toEqual([]);
  });

  test("9b. over the size in bytes, a second command opens no file again", () => {
    const project = dotnetTree();
    // Its length alone passes 256 MB: the walk stops there and never opens it.
    truncateSync(join(project, "App", "obj", "kept-38.json"), 256 * 1024 * 1024 + 1);
    const first = comparing(project);
    expect(first.opened).toContain("kept-37.json");
    expect(first.opened).not.toContain("kept-38.json");
    expect(comparing(project).opened).toEqual([]);
  });

  test("9c. over the size, only a file changed since the last command, or too new to be noted, is read again", () => {
    const project = dotnetTree();
    comparing(project, { env: OVER_SIZE });
    sameSize(join(project, "App", "Code", "kept-5.cs"));
    sameSize(join(project, "App", "bin", "kept-31.dll"));
    expect(openedOnce(comparing(project, { env: OVER_SIZE }))).toEqual(["kept-31.dll", "kept-5.cs"]);
    // Times ahead of the clock are never noted, so each command reads that file.
    const ahead = new Date(Date.now() + 3_600_000);
    utimesSync(join(project, "App", "bin", "kept-32.dll"), ahead, ahead);
    Bun.sleepSync(SETTLE_MS);
    comparing(project, { env: OVER_SIZE });
    for (const label of ["a command later", "one more"]) {
      expect(openedOnce(comparing(project, { env: OVER_SIZE })), label).toEqual(["kept-32.dll"]);
    }
  });

  test("9d. with the notes of a walk that stopped, every answer is a full read's", () => {
    const project = dotnetTree();
    comparing(project, { env: OVER_SIZE });
    const steps: [string, boolean, () => void][] = [
      ["nothing changed", false, () => {}],
      ["a source before the stop changed", false, () => sameSize(join(project, "App", "Code", "kept-7.cs"))],
      ["a source past the stop changed", false, () => sameSize(join(project, "Later", "kept-51.cs"))],
      ["obj/ emptied, the output under the size", true, () => emptyObj(project)],
      ["a build output changed, its old time put on it", true, () => {
        const dll = join(project, "App", "bin", "kept-33.dll");
        timesPutBack(dll, () => sameSize(dll));
      }],
      ["obj/ filled again, over the size", false, () => seedObj(project)],
      ["obj/ emptied again", true, () => emptyObj(project)],
    ];
    let before = recordedWithOutputs(project);
    for (const [label, finishes, change] of steps) {
      change();
      const now = recordedWithOutputs(project);
      const options = { env: OVER_SIZE, compare: { now, before } };
      const noted = comparing(project, options);
      forget(project);
      const full = comparing(project, options);
      // A walk that stopped matches nothing; one that finished matches the tree as it is and not as it was.
      expect(noted.compared, label).toEqual({ nothing: false, now: finishes, before: finishes && now === before });
      expect({ ...noted, opened: [] }, label).toEqual({ ...full, opened: [] });
      expect(noted.opened.length, label).toBeLessThan(full.opened.length);
      before = now;
    }
  });

  test("9e. a second walk that stops at another limit keeps nothing", () => {
    const project = dotnetTree();
    comparing(project, { env: OVER_SIZE });
    const kept = notesBytes(project);
    sameSize(join(project, "App", "bin", "kept-34.dll"));
    // As many folder entries as the first walk meets: the second passes them in bin/.
    const entries = readdirSync(project).length + 4 + 20 + 5;
    comparing(project, { env: { AIDLC_TEST_SOURCE_MAX_ENTRIES: String(entries) } });
    expect(notesBytes(project)).toEqual(kept);
    forget(project);
    comparing(project, { env: { AIDLC_TEST_SOURCE_MAX_ENTRIES: String(entries) } });
    // The first walk's own.
    expect(notes(project).length).toBe(1);
  });

  test("9f. over the size, a route check and a turn-end look write nothing, and open nothing once a step has kept notes", () => {
    const looks: Record<string, string>[] = [{ AIDLC_ROUTE_CHECK: "1" }, { AIDLC_STOP_HOOK_PROBE: "1" }];
    const project = dotnetTree();
    for (const look of looks) comparing(project, { env: { ...OVER_SIZE, ...look } });
    expect(notes(project)).toEqual([]);
    comparing(project, { env: OVER_SIZE });
    const kept = notesBytes(project);
    for (const look of looks) {
      expect(comparing(project, { env: { ...OVER_SIZE, ...look } }).opened, JSON.stringify(look)).toEqual([]);
      expect(notesBytes(project), JSON.stringify(look)).toEqual(kept);
    }
  });

  test("9g. over the size in a synced folder, every command reads the files and none keeps notes", () => {
    const { project, beside: home } = projectWithASibling("home");
    mkdirSync(home);
    seedDotnet(project);
    Bun.sleepSync(SETTLE_MS);
    const synced = { env: { ...syncedFolderEnv(project, home), ...OVER_SIZE } };
    const first = comparing(project, synced);
    expect(comparing(project, synced)).toEqual(first);
    expect(openedOnce(first)).toContain("kept-37.json");
    expect(notes(project)).toEqual([]);
  });

  test("9h. what a walk that stopped keeps is a line for each file it read, letter for letter as any walk notes it", () => {
    const project = dotnetTree();
    comparing(project, { env: OVER_SIZE });
    const files = notesFiles(project);
    expect(files.length).toBe(2);
    const [stopped, finished] = files[0].noted.has("App/bin/kept-30.dll") ? files : [files[1], files[0]];
    expect([...stopped.noted.keys()].sort()).toEqual([...READ_BEFORE_THE_STOP].sort());
    expect(stopped.head).toEqual(finished.head);
    for (const [path, line] of finished.noted) {
      if (!path.startsWith("Later/")) expect(stopped.noted.get(path), path).toBe(line);
    }
  });

  test("9k. a walk that stops after one that finished keeps nothing past its stop, and those files are read once more under the size", () => {
    const project = dotnetTree();
    emptyObj(project);
    comparing(project, { env: OVER_SIZE });
    const past = Array.from({ length: 5 }, (_, i) => `Later/kept-${50 + i}.cs`);
    expect(notedBySecondWalk(project)).toEqual([...READ_BEFORE_THE_STOP.filter((path) => !path.startsWith("App/obj/")), ...past].sort());
    seedObj(project);
    Bun.sleepSync(SETTLE_MS);
    comparing(project, { env: OVER_SIZE });
    expect(notedBySecondWalk(project)).toEqual([...READ_BEFORE_THE_STOP].sort());
    emptyObj(project);
    const compare = { now: recordedWithOutputs(project) };
    const under = comparing(project, { env: OVER_SIZE, compare });
    expect(under.compared).toEqual({ nothing: false, now: true });
    expect(openedOnce(under)).toEqual(namesOf(past));
    expect(comparing(project, { env: OVER_SIZE, compare }).opened).toEqual([]);
  });

  // A build output another program holds locked, unchanged since a second walk
  // noted it, after a walk that finished and after one that stopped at the size.
  for (const [name, stops] of [["9i. after a second walk that finished", false], ["9j. after a second walk that stopped at the size", true]] as const) {
    test.skipIf(process.platform !== "win32")(`${name}, a locked build output it noted does not stop the next one`, async () => {
      const project = dotnetTree();
      if (!stops) emptyObj(project);
      comparing(project, { env: OVER_SIZE });
      if (stops) emptyObj(project);
      const compare = { now: recordedWithOutputs(project) };
      const locked = await whileLocked(join(project, "App", "bin", "kept-31.dll"), () => comparing(project, { env: OVER_SIZE, compare }));
      expect(locked.compared).toEqual({ nothing: false, now: true });
    });
  }
});
