// covers: function:unitMergeVerdict, function:blobsAt, function:patchIdOf
//
// The home's merge check (#2410, item 5): a repo's part of a Unit is merged
// when the integration branch holds it, whichever way the team merged: a merge
// commit or a fast-forward (the head is an ancestor), a squash or a rebase (a
// first-parent commit has every changed path at the head's blob and every
// deleted path gone, a later edit to the same files aside), or the same change
// on a moved base (patch-id), in one commit or a run of them (a rebase merge of
// several commits). Git plumbing only, read the same on every
// platform: blob ids are what git stores, so a CRLF checkout reads the same.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { blobsAt, pathRuns, patchIdOf, type RepoResult, unitMergeVerdict } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { cleanupTeamBuild, git, tempDir } from "../harness/team-build.ts";

afterEach(cleanupTeamBuild);

// Each path's blob at a commit, as blobsAt lists them; a case here never meets a git that cannot list.
function listed(dir: string, commit: string, paths: readonly string[]): Map<string, string> {
  const at = blobsAt(dir, commit, paths);
  if (!(at instanceof Map)) throw new Error(`git could not list: ${at.said}`);
  return at;
}

function repo(): string {
  const dir = tempDir("merge-check");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "lead"]);
  git(dir, ["config", "user.email", "lead@example.test"]);
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(dir, "c.txt"), "gone soon\n");
  writeFileSync(join(dir, "notes.txt"), "notes\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

function commit(dir: string, message: string, files: Record<string, string | null>): string {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, path));
    else writeFileSync(join(dir, path), text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

// The Unit's branch off main: a.txt changed, b.txt added, c.txt deleted.
function unitBranch(dir: string): RepoResult {
  const base = git(dir, ["rev-parse", "main"]);
  git(dir, ["switch", "-q", "-c", "refunds"]);
  const head = commit(dir, "refunds", { "a.txt": "one\nTWO\nthree\n", "b.txt": "new\n", "c.txt": null });
  git(dir, ["switch", "-q", "main"]);
  return result(dir, base, [head]);
}

function result(dir: string, base: string, heads: string[]): RepoResult {
  const changed = ["a.txt", "b.txt", "c.txt"];
  const at = listed(dir, heads.at(-1)!, changed);
  return {
    repo: ".",
    branch: "refunds",
    base,
    heads,
    paths: Object.fromEntries(changed.map((path) => [path, at.get(path) ?? null])),
    patch_id: patchIdOf(dir, base, heads.at(-1)!, changed) ?? undefined,
  };
}

describe("merged, whichever way the team merges", () => {
  test("a merge commit", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["merge", "-q", "--no-ff", "-m", "merge refunds", "refunds"]);
    expect(unitMergeVerdict(dir, "main", unit)).toMatchObject({ merged: true, how: "ancestry" });
  });

  test("a fast-forward", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["merge", "-q", "--ff-only", "refunds"]);
    expect(unitMergeVerdict(dir, "main", unit)).toMatchObject({ merged: true, how: "ancestry" });
  });

  test("a squash, then a later edit to the same file", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    const squashed = git(dir, ["rev-parse", "HEAD"]);
    commit(dir, "later edit", { "a.txt": "one\nTWO\nthree\nfour\n" });
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: squashed, how: "same content" });
  });

  test("a rebase onto a base that moved", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    commit(dir, "elsewhere", { "notes.txt": "more notes\n" });
    git(dir, ["cherry-pick", "refunds"]);
    expect(unitMergeVerdict(dir, "main", unit)).toMatchObject({ merged: true, how: "same content" });
  });

  test("the same change on a base that moved inside the same file", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    commit(dir, "header", { "a.txt": "header\n\n\n\n\none\ntwo\nthree\n" });
    git(dir, ["cherry-pick", "refunds"]);
    expect(unitMergeVerdict(dir, "main", unit)).toMatchObject({ merged: true, how: "same change" });
  });

  test("a rebase merge of two commits over a main that changed the same file far away", () => {
    const dir = repo();
    const lines = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`);
    const text = (edits: Record<number, string>): string => `${lines.map((line, at) => edits[at] ?? line).join("\n")}\n`;
    commit(dir, "long file", { "long.txt": text({}) });
    const base = git(dir, ["rev-parse", "main"]);
    git(dir, ["switch", "-q", "-c", "refunds"]);
    commit(dir, "refunds one", { "long.txt": text({ 1: "LINE 2" }) });
    const head = commit(dir, "refunds two", { "long.txt": text({ 1: "LINE 2", 2: "LINE 3" }) });
    git(dir, ["switch", "-q", "main"]);
    const at = listed(dir, head, ["long.txt"]);
    const unit: RepoResult = {
      repo: ".",
      branch: "refunds",
      base,
      heads: [head],
      paths: { "long.txt": at.get("long.txt") ?? null },
      patch_id: patchIdOf(dir, base, head, ["long.txt"]) ?? undefined,
    };
    commit(dir, "elsewhere in the file", { "long.txt": text({ 19: "LINE 20" }) });
    git(dir, ["cherry-pick", `${base}..refunds`]);
    const last = git(dir, ["rev-parse", "HEAD"]);
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: last, how: "same change" });
  });

  test("the branch deleted after a squash, read from a clone that never saw it", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    git(dir, ["branch", "-q", "-D", "refunds"]);
    const home = join(tempDir("merge-check-home"), "repo");
    git(dir, ["clone", "-q", "--single-branch", "--branch", "main", dir, home]);
    expect(unitMergeVerdict(home, "origin/main", unit)).toMatchObject({ merged: true, how: "same content" });
  });

  test("a CRLF checkout reads the same", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    const home = join(tempDir("merge-check-crlf"), "repo");
    git(dir, ["clone", "-q", "-c", "core.autocrlf=true", dir, home]);
    expect(unitMergeVerdict(home, "origin/main", unit)).toMatchObject({ merged: true, how: "same content" });
  });
});

describe("not merged yet", () => {
  test("nothing of it on the integration branch", () => {
    const dir = repo();
    expect(unitMergeVerdict(dir, "main", unitBranch(dir))).toEqual({ merged: false });
  });

  test("a review fix pushed after an earlier head: only the earlier head's content merged", () => {
    const dir = repo();
    const first = unitBranch(dir);
    git(dir, ["switch", "-q", "refunds"]);
    const fix = commit(dir, "review fix", { "b.txt": "new, fixed\n" });
    git(dir, ["switch", "-q", "main"]);
    const both = result(dir, first.base, [...first.heads, fix]);
    git(dir, ["cherry-pick", first.heads[0]]);
    expect(unitMergeVerdict(dir, "main", both)).toEqual({ merged: false });
    git(dir, ["cherry-pick", fix]);
    expect(unitMergeVerdict(dir, "main", both)).toMatchObject({ merged: true });
  });
});

// The check reads the oldest commit since the base and those that change a file of the Unit; git names them in one call for
// each run of paths.
describe("on an integration branch where most commits change no file of the Unit", () => {
  const elsewhere = (dir: string, count: number): string[] =>
    Array.from({ length: count }, (_, at) => commit(dir, `elsewhere ${at + 1}`, { "notes.txt": `more notes, ${at + 1}\n` }));
  const squash = (dir: string): string => {
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    return git(dir, ["rev-parse", "HEAD"]);
  };

  test("a squash among them is the commit found", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    elsewhere(dir, 3);
    const squashed = squash(dir);
    commit(dir, "elsewhere again", { "notes.txt": "notes once more\n" });
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: squashed, how: "same content" });
  });

  test("counted from a later commit on, one that changes nothing of the Unit: main has the result there", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    squash(dir);
    commit(dir, "elsewhere", { "notes.txt": "more notes\n" });
    const later = commit(dir, "elsewhere again", { "notes.txt": "notes once more\n" });
    expect(unitMergeVerdict(dir, "main", unit, later)).toEqual({ merged: true, commit: later, how: "same content" });
  });

  test("made again on a side branch that a merge commit brings: that merge is the commit found", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    git(dir, ["switch", "-q", "-c", "side"]);
    squash(dir);
    git(dir, ["switch", "-q", "main"]);
    elsewhere(dir, 2);
    git(dir, ["merge", "-q", "--no-ff", "-m", "the side branch", "side"]);
    const brought = git(dir, ["rev-parse", "HEAD"]);
    commit(dir, "elsewhere again", { "notes.txt": "notes once more\n" });
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: brought, how: "same content" });
  });

  test("a squash further back than the check reads: the oldest commit it reads has the result", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    squash(dir);
    const stream = Array.from({ length: 510 }, (_, at) => {
      const text = `more notes, ${at + 1}\n`;
      return `commit refs/heads/main\ncommitter lead <lead@example.test> ${1_800_000_000 + at} +0000\ndata 9\nelsewhere\n` +
        `${at === 0 ? "from refs/heads/main^0\n" : ""}M 100644 inline notes.txt\ndata ${text.length}\n${text}\n`;
    }).join("");
    const made = spawnSync("git", ["fast-import", "--quiet"], { cwd: dir, input: stream, encoding: "utf-8" });
    expect(made.status, made.stderr).toBe(0);
    const oldest = git(dir, ["rev-parse", "main~499"]);
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: oldest, how: "same content" });
  });

  test("a Unit whose files take two command lines, the changed ones on the second: its squash is found", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    const gone = Array.from({ length: 200 }, (_, at) => `src/${"nested/".repeat(14)}file-${String(at).padStart(3, "0")}.ts`);
    const wide: RepoResult = { ...unit, paths: { ...Object.fromEntries(gone.map((path) => [path, null])), ...unit.paths } };
    const runs = pathRuns(Object.keys(wide.paths));
    expect([runs.length, runs[0].includes("a.txt")]).toEqual([2, false]);
    elsewhere(dir, 2);
    const squashed = squash(dir);
    expect(unitMergeVerdict(dir, "main", wide)).toEqual({ merged: true, commit: squashed, how: "same content" });
  });

  // A clone can lack an object git needs to name them: here, the list of one commit's files.
  const losesTheFilesOf = (dir: string, at: string): void => {
    const tree = git(dir, ["rev-parse", `${at}^{tree}`]);
    renameSync(join(dir, ".git", "objects", tree.slice(0, 2), tree.slice(2)), join(tempDir("merge-check-object"), tree));
    expect(blobsAt(dir, at, ["a.txt"])).toEqual({ said: expect.stringContaining("fatal: ") });
  };

  test("where git cannot name them, every commit is read and the squash is found", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    const before = elsewhere(dir, 2)[1];
    const squashed = squash(dir);
    losesTheFilesOf(dir, before);
    expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: true, commit: squashed, how: "same content" });
  });

  // Counted from the event log git writes for each of its own processes where GIT_TRACE2_EVENT names a file. A run of
  // commits looked for between every two of these twelve would be 66 comparisons more.
  test("where git cannot name them, a Unit that is not merged costs one comparison for each commit", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    losesTheFilesOf(dir, elsewhere(dir, 12)[5]);
    const log = join(tempDir("merge-check-log"), "events.json").replaceAll("\\", "/");
    const before = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = log;
    try {
      expect(unitMergeVerdict(dir, "main", unit)).toEqual({ merged: false });
    } finally {
      if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = before;
    }
    const compared = readFileSync(log, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
      .filter((line) => (JSON.parse(line) as { argv: string[] }).argv[1] === "diff");
    expect(compared.length).toBe(12);
  });
});

// More files than one command line holds (Windows caps a whole one at 32,767
// characters; the paths here pass Linux's and macOS's caps too): listed in runs.
describe("a Unit with more files than one command line holds", () => {
  const many = Array.from({ length: 25_000 }, (_, at) => `src/${"nested/".repeat(10)}file-${String(at).padStart(5, "0")}.ts`);

  test("its paths go to git in runs a command line holds, every path once and in order", () => {
    const runs = pathRuns(many);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.every((run) => run.reduce((size, path) => size + path.length + 3, 0) <= 16_000 + 100)).toBe(true);
    expect(runs.flat()).toEqual(many);
  });

  test("every file it names is listed, and one git cannot list reads as could not list", () => {
    const dir = repo();
    const head = git(dir, ["rev-parse", "main"]);
    const at = listed(dir, head, ["a.txt", ...many]);
    expect(at.get("a.txt")).toBe(git(dir, ["rev-parse", "main:a.txt"]));
    expect(at.size).toBe(1);
    expect(blobsAt(dir, "0".repeat(40), ["a.txt"])).toEqual({ said: expect.stringContaining("fatal: ") });
  });

  test("a squash of it reads merged, every file it deleted gone and the rest at its blob", () => {
    const dir = repo();
    const unit = unitBranch(dir);
    const wide: RepoResult = { ...unit, paths: { ...unit.paths, ...Object.fromEntries(many.map((path) => [path, null])) } };
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    expect(unitMergeVerdict(dir, "main", wide)).toMatchObject({ merged: true, how: "same content" });
  });
});
