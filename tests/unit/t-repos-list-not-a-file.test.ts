// covers: function:readReposListFile, function:notRegularFile, function:readWorkspaceRepos, function:rootReposManifestIsAidlcs, function:workspaceManifestChecks, function:reposListToCommit, function:reposManifestListsOnlyAddedWorkspace, subcommand:aidlc-utility:doctor, subcommand:aidlc-utility:detect
//
// The workspace's repo list (repos.json, and one person's repos.local.json) is
// read only when it is a regular file; a symlink still counts when its target
// is one. A FIFO there, or a symlink to one, held doctor and `engine workspace
// detect` on a read that never returned, and a device could exhaust memory.
// Now doctor names the file it does not read, workspace-sync stops on it with
// that line, the other readers take it as no list, and an ordinary list is
// read as before.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const TOOLS = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
// Far past a normal run (well under a second), well short of the test budget.
const DEADLINE_MS = 30_000;

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitWorkspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-repos-not-a-file-")));
  made.push(dir);
  const init = spawnSync("git", ["init", "-q", "-b", "main", dir], { encoding: "utf-8" });
  expect(init.status, init.stderr).toBe(0);
  return dir;
}

function fifo(path: string): void {
  const made = spawnSync("mkfifo", [path], { encoding: "utf-8" });
  expect(made.status, made.stderr).toBe(0);
}

// A read of a FIFO blocks the whole process, so every read runs in a child with
// a deadline: a regression fails the test instead of hanging the suite.
function inChild(args: string[], cwd: string): string {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, NO_COLOR: "1" },
    encoding: "utf-8",
    timeout: DEADLINE_MS,
    killSignal: "SIGKILL",
  });
  expect(result.signal, `still reading after ${DEADLINE_MS}ms\n${result.stdout}${result.stderr}`).toBeNull();
  return `${result.stdout}${result.stderr}`;
}

// What the list's readers make of the workspace, read in a child.
function readers(ws: string): {
  manifest: string[] | null;
  error?: string;
  localError?: string;
  rootIsAidlcs: boolean;
  toCommit: unknown;
  onlyAdded: boolean;
  rows: { pass: boolean; severity?: string; label: string }[];
} {
  const manifest = JSON.stringify(join(TOOLS, "aidlc-workspace-manifest.ts"));
  const doctor = JSON.stringify(join(TOOLS, "aidlc-workspace-doctor.ts"));
  const unit = JSON.stringify(join(TOOLS, "aidlc-unit.ts"));
  const added = JSON.stringify(join(TOOLS, "aidlc-workspace-repos.ts"));
  const out = inChild([
    "-e",
    `const m = await import(${manifest}); const d = await import(${doctor}); const u = await import(${unit});` +
      `const a = await import(${added}); const ws = ${JSON.stringify(ws)};` +
      "const repos = m.readWorkspaceRepos(ws);" +
      "const rows = d.workspaceManifestChecks(ws).filter((r) => /repos/i.test(r.label));" +
      "console.log(JSON.stringify({ manifest: repos.manifest?.repos.map((r) => r.name) ?? null, error: repos.error," +
      " localError: repos.localError, rootIsAidlcs: m.rootReposManifestIsAidlcs(ws), toCommit: u.reposListToCommit(ws, false)," +
      " onlyAdded: a.reposManifestListsOnlyAddedWorkspace(ws), rows }));",
  ], ws);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

const LIST = `${JSON.stringify({ repos: [{ name: "api" }] })}\n`;

describe.skipIf(process.platform === "win32")("a repo list that is not a regular file is not read", () => {
  const cases: { name: string; place: string; make: (ws: string, path: string) => void }[] = [
    { name: "a FIFO at the root", place: "repos.json", make: (_ws, path) => fifo(path) },
    {
      name: "aidlc/repos.json linked to a FIFO",
      place: "aidlc/repos.json",
      make: (ws, path) => {
        fifo(join(ws, "pipe"));
        symlinkSync(join(ws, "pipe"), path);
      },
    },
    { name: "a folder", place: "repos.json", make: (_ws, path) => mkdirSync(path) },
    { name: "a link to a device", place: "aidlc/repos.json", make: (_ws, path) => symlinkSync("/dev/zero", path) },
  ];

  for (const { name, place, make } of cases) {
    test(`${name}: doctor and sync name it, the readers take it as no list, and nothing waits`, () => {
      const ws = gitWorkspace();
      mkdirSync(join(ws, "aidlc"));
      const path = join(ws, ...place.split("/"));
      make(ws, path);

      const seen = readers(ws);
      expect(seen.manifest).toBeNull();
      expect(seen.error).toBe(`${path} is not a regular file.`);
      expect(seen.rootIsAidlcs).toBe(false);
      expect(seen.toCommit).toBeNull();
      expect(seen.onlyAdded).toBe(false);
      expect(seen.rows).toEqual([
        { pass: true, label: `Workspace repos: ${place} is not a regular file, so it is not read (advisory)` },
      ]);

      const doctor = inChild([join(TOOLS, "aidlc.ts"), "doctor", "--verbose"], ws);
      expect(doctor).toContain(`Workspace repos: ${place} is not a regular file, so it is not read (advisory)`);
      const detect = inChild([join(TOOLS, "aidlc.ts"), "engine", "workspace", "detect"], ws);
      expect(detect).toContain("Project type:");
      const sync = inChild([join(TOOLS, "aidlc-workspace-sync.ts")], ws);
      expect(sync).toContain(`${path} is not a regular file.`);
    });
  }

  test("repos.local.json that is a FIFO is a warning, and the list beside it is still read", () => {
    const ws = gitWorkspace();
    mkdirSync(join(ws, "aidlc"));
    writeFileSync(join(ws, "aidlc", "repos.json"), LIST);
    fifo(join(ws, "aidlc", "repos.local.json"));

    const seen = readers(ws);
    expect(seen.manifest).toEqual(["api"]);
    const local = join(ws, "aidlc", "repos.local.json");
    expect(seen.localError).toBe(`${local} is not a regular file.`);
    expect(seen.rows).toContainEqual({
      pass: false,
      severity: "warn",
      label: `Your repos.local.json: ${local} is not a regular file. Your own paths in it are not used until it reads. (advisory)`,
    });
  });

  test("an ordinary list, and a link to one, are still read", () => {
    for (const linked of [false, true]) {
      const ws = gitWorkspace();
      if (linked) {
        writeFileSync(join(ws, "elsewhere.json"), LIST);
        symlinkSync(join(ws, "elsewhere.json"), join(ws, "repos.json"));
      } else {
        writeFileSync(join(ws, "repos.json"), LIST);
      }

      const seen = readers(ws);
      expect(seen.manifest).toEqual(["api"]);
      expect(seen.error).toBeUndefined();
      expect(seen.rootIsAidlcs).toBe(true);
      expect(seen.rows.some((row) => row.label.includes("not a regular file"))).toBe(false);
      expect(seen.rows.find((row) => row.label.startsWith("Workspace repos:"))?.label).toContain("declared but not cloned [api]");
    }
  });
});
