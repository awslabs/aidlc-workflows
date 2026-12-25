// covers: subcommand:aidlc-unit:push, function:unitMergeVerdict, function:resultAtTip, function:mergeCandidate
//
// A Unit whose changed files have a letter outside English in their path (an accent, a Korean folder): git writes such
// a name in quotes in a plain list, and a quoted name is no file of the commit. The push records each file under its
// own name, so an unrelated commit on main is never the Unit's merge and its squash is; a record an older AI-DLC wrote
// holds quoted names as deleted files, which prove no merge. The same letter has two spellings, one character or a
// letter and its accent: on macOS git makes the second into the first (core.precomposeUnicode), but not in the names the
// push hands it on standard input, so that push row runs on Linux and Windows; every expected name is read with -z.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { blobsAt, mergeCandidate, type RepoResult, resultAtTip, unitMergeVerdict } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import { builtHere, oneRepoTeams } from "../harness/own-repo-teams.ts";
import {
  claimPayload,
  cleanupTeamBuild,
  cloneOf,
  type Home,
  git,
  GIT_ENV,
  mergeOnHost,
  next,
  planWordAt,
  recordAt,
  refundsTaken,
  run,
  squashOnHost,
  tempDir,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const ACCENTED = "gr\u00f6\u00dfe.ts";
const KOREAN_FOLDER = "\ud658\ubd88/refunds.ts";
const LETTER_AND_ACCENT = "gro\u0308\u00dfe.ts";
const MERGED = "refunds is merged in the repo. Written on the plan.";
const NOT_MERGED_ROW = "- refunds, payments space: built by alice, the repo not merged yet";

type Paths = Record<string, string | null>;

// Every file under `folder` at a commit, by the name git has for it, with its content's id.
function filesAt(dir: string, commit: string, folder: string): Paths {
  return Object.fromEntries(git(dir, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", folder]).split("\0").filter(Boolean)
    .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.split(/\s/)[2]]));
}

// The files of `folder` a branch changed, as an older AI-DLC recorded them: git's own plain list, each name git puts in
// quotes there with no content. The setting is named, so the machine's own never decides the case.
function asOlderRecord(dir: string, branch: string, folder: string): Paths {
  const files = filesAt(dir, branch, folder);
  return Object.fromEntries(git(dir, ["-c", "core.quotePath=true", "diff", "--name-only", "--no-renames", `main...${branch}`, "--", folder]).split("\n").filter(Boolean)
    .map((name) => [name, files[name] ?? null]));
}

// refunds built by alice in the workspace's own repository and pushed, with the lead's sign-off off (the default).
function refundsPushed(...files: string[]): { home: Home; alice: string } {
  const home = oneRepoTeams();
  const alice = cloneOf(home.remote, "alice");
  for (const file of files) mkdirSync(dirname(join(alice, "src", file)), { recursive: true });
  const record = builtHere(alice, "refunds", files[0]);
  for (const file of files.slice(1)) writeFileSync(join(alice, "src", file), "export const more = 1;\n");
  writeFileSync(join(record, "construction", "refunds", "code-generation", "source-manifest.json"), `${JSON.stringify({
    stage: "code-generation", unit: "refunds", version: 1, writes: files.map((file) => ({ path: `src/${file}` })),
  })}\n`);
  const pushed = run(UNIT, ["push"], alice);
  expect(pushed.status, pushed.out).toBe(0);
  return { home, alice };
}

const recordedPaths = (home: Home): Paths =>
  (claimPayload(home.remote, fixtureIntentId8(home.dir), "refunds")!.result as { repos: Array<{ paths: Paths }> }).repos[0].paths;
const notices = (step: Record<string, unknown>): string => ((step.change_notices ?? []) as string[]).join(" ");
const status = (home: Home): string => run(UTILITY, ["status"], home.dir).out;

// A commit on main that has nothing to do with the Unit.
function somethingElse(dir: string): void {
  writeFileSync(join(dir, "README.md"), "# Something else\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "something else", "--", "README.md"]);
  git(dir, ["push", "-q", "origin", "HEAD:main"]);
}

// git on a repository's own objects, as alice, with what it reads on standard input.
const objectsIn = (dir: string) => (args: string[], input?: string): string => spawnSync("git", args, {
  cwd: dir, encoding: "utf-8", input,
  env: { ...GIT_ENV, GIT_AUTHOR_NAME: "alice", GIT_AUTHOR_EMAIL: "alice@example.test", GIT_COMMITTER_NAME: "alice", GIT_COMMITTER_EMAIL: "alice@example.test" },
}).stdout.trim();

// The record on the host as an older AI-DLC wrote it, on top of the one there.
function recordOfOlder(home: Home): void {
  const ref = `refs/aidlc/claims/${fixtureIntentId8(home.dir)}/refunds`;
  const at = objectsIn(home.remote);
  const tip = at(["rev-parse", ref]);
  const record = JSON.parse(at(["show", `${tip}:unit.json`])) as { result: { repos: RepoResult[] } };
  const [repo] = record.result.repos;
  repo.paths = asOlderRecord(home.remote, "refunds", "src");
  if (Object.values(repo.paths).every((blob) => blob === null)) delete repo.patch_id;
  const blob = at(["hash-object", "-w", "--stdin"], `${JSON.stringify(record, null, 2)}\n`);
  const entries = at(["ls-tree", tip]).split("\n").map((line) => (line.endsWith("\tunit.json") ? `100644 blob ${blob}\tunit.json` : line));
  at(["update-ref", ref, at(["commit-tree", at(["mktree"], `${entries.join("\n")}\n`), "-p", tip, "-m", "pushed"])]);
}

describe("the push records each file under its own name", () => {
  for (const [label, files] of [
    ["an accented file", [ACCENTED]],
    ["a Korean folder", [KOREAN_FOLDER]],
    ["a letter and its accent as two characters", [LETTER_AND_ACCENT]],
    ["only one file of two with such a name", ["refunds.ts", ACCENTED]],
  ] as const) {
    test.skipIf(process.platform === "darwin" && (files as readonly string[]).includes(LETTER_AND_ACCENT))(label, () => {
      const { home } = refundsPushed(...files);
      const recorded = recordedPaths(home);
      expect(Object.keys(recorded)).toHaveLength(files.length);
      expect(recorded).toEqual(filesAt(home.remote, "refunds", "src"));
    });
  }
});

describe("an unrelated commit on main is not the Unit's merge, and its squash is", () => {
  for (const [label, file] of [["an accented file", ACCENTED], ["a Korean folder", KOREAN_FOLDER]] as const) {
    test(label, () => {
      const { home } = refundsPushed(file);
      next(home.dir);
      somethingElse(home.dir);
      expect(notices(next(home.dir))).not.toContain("refunds is merged");
      expect(status(home)).toContain(NOT_MERGED_ROW);
      mergeOnHost(home.remote, "refunds", "squash");
      expect(notices(next(home.dir))).toContain(MERGED);
    });
  }

  test("two repositories, each with such a name: the one with the unrelated commit is not merged", () => {
    const { hosts, home, alice, record } = refundsTaken();
    const writes = [{ repo: "checkout-api", path: `src/${KOREAN_FOLDER}` }, { repo: "billing", path: `lib/${ACCENTED}` }];
    for (const { repo, path } of writes) {
      mkdirSync(dirname(join(alice, repo, path)), { recursive: true });
      writeFileSync(join(alice, repo, path), "export const refunds = 1;\n");
    }
    const stage = join(record, "construction", "refunds", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({ stage: "code-generation", unit: "refunds", version: 1, writes })}\n`);
    writeFileSync(join(stage, "code-summary.md"), "# Code summary\n\nRefunds.\n");
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    next(home.dir);
    somethingElse(join(home.dir, "checkout-api"));
    expect(notices(next(home.dir))).not.toContain("merged");
    expect(planWordAt(home, "refunds")?.done).toBeUndefined();
    expect((recordAt(home, "refunds")!.json.result as { repos: RepoResult[] }).repos.map((repo) => repo.paths)).toEqual([
      filesAt(hosts["checkout-api"], "refunds", "src"), filesAt(hosts.billing, "refunds", "lib"),
    ]);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    expect(notices(next(home.dir))).toContain("refunds is merged in checkout-api and billing. Written on the plan.");
  });
});

describe("a merge of such a Unit is seen as its merge", () => {
  for (const how of ["squash", "rebase"] as const) {
    test(how, () => {
      const { home } = refundsPushed(KOREAN_FOLDER);
      next(home.dir);
      mergeOnHost(home.remote, "refunds", how);
      expect(notices(next(home.dir))).toContain(MERGED);
    });
  }
});

describe("a record an older AI-DLC wrote", () => {
  test("an unrelated commit is not its merge; its squash is, read from the Unit's branch with no push again", () => {
    const { home } = refundsPushed(ACCENTED);
    recordOfOlder(home);
    next(home.dir);
    somethingElse(home.dir);
    expect(notices(next(home.dir))).not.toContain("refunds is merged");
    expect(status(home)).toContain(NOT_MERGED_ROW);
    mergeOnHost(home.remote, "refunds", "squash");
    expect(notices(next(home.dir))).toContain(MERGED);
  });

  test("a branch of that name without the pushed commit is not read for it", () => {
    const { home } = refundsPushed(ACCENTED);
    recordOfOlder(home);
    const other = cloneOf(home.remote, "bea");
    git(other, ["switch", "-q", "-c", "refunds", "origin/main"]);
    writeFileSync(join(other, "other.ts"), "export const other = 1;\n");
    git(other, ["add", "other.ts"]);
    git(other, ["commit", "-q", "-m", "other work"]);
    git(other, ["push", "-q", "--force", "origin", "refunds"]);
    mergeOnHost(home.remote, "refunds", "squash");
    expect(notices(next(home.dir))).not.toContain("refunds is merged");
    expect(status(home)).toContain(NOT_MERGED_ROW);
  });

  test("squashed and its branch deleted before the lead's first look: seen once it is pushed again", () => {
    const { home, alice } = refundsPushed(ACCENTED);
    recordOfOlder(home);
    squashOnHost(home.remote, "refunds", "refunds (squashed)");
    expect(notices(next(home.dir))).not.toContain("refunds is merged");
    expect(status(home)).toContain(NOT_MERGED_ROW);
    const again = run(UNIT, ["push"], alice);
    expect(again.status, again.out).toBe(0);
    expect(notices(next(home.dir))).toContain(MERGED);
  });

  test("its merge commit is seen without a push again", () => {
    const { home } = refundsPushed(ACCENTED);
    recordOfOlder(home);
    next(home.dir);
    mergeOnHost(home.remote, "refunds", "merge");
    expect(notices(next(home.dir))).toContain(MERGED);
  });
});

describe("the merge check on git alone", () => {
  // main with one commit, and a branch off it that writes the files and takes the removed ones out.
  function branchWith(files: readonly string[], removed: readonly string[] = []): { dir: string; older: RepoResult; pushed: RepoResult } {
    const dir = tempDir("file-names");
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "lead"]);
    git(dir, ["config", "user.email", "lead@example.test"]);
    const commit = (message: string, paths: readonly string[]): string => {
      for (const path of paths) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), `${message}\n`);
      }
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", message]);
      return git(dir, ["rev-parse", "HEAD"]);
    };
    const base = commit("base", ["README.md", ...removed.map((file) => `src/${file}`)]);
    git(dir, ["switch", "-q", "-c", "refunds"]);
    for (const file of removed) rmSync(join(dir, "src", file));
    const head = commit("refunds", files.map((file) => `src/${file}`));
    git(dir, ["switch", "-q", "main"]);
    commit("something else", ["README.md"]);
    const unit = { repo: "app", branch: "refunds", base, heads: [head] };
    const gone = Object.keys(filesAt(dir, base, "src")).map((name) => [name, null]);
    const paths = { ...Object.fromEntries(gone), ...filesAt(dir, "refunds", "src") } as Paths;
    return { dir, older: { ...unit, paths: asOlderRecord(dir, "refunds", "src") }, pushed: { ...unit, paths } };
  }
  const squashed = (dir: string): string => {
    git(dir, ["merge", "-q", "--squash", "refunds"]);
    git(dir, ["commit", "-q", "-m", "refunds (squashed)"]);
    return git(dir, ["rev-parse", "HEAD"]);
  };

  test("an older record with quoted names only: no commit is its merge", () => {
    const { dir, older } = branchWith([ACCENTED, KOREAN_FOLDER]);
    expect(Object.keys(older.paths)).toHaveLength(2);
    expect(Object.keys(older.paths).every((name) => name.startsWith('"') && older.paths[name] === null)).toBe(true);
    expect(unitMergeVerdict(dir, "main", older)).toEqual({ merged: false });
  });

  test("an older record where only some names are quoted: the other files say it", () => {
    const { dir, older } = branchWith(["refunds.ts", ACCENTED]);
    expect(unitMergeVerdict(dir, "main", older)).toEqual({ merged: false });
    const commit = squashed(dir);
    expect(unitMergeVerdict(dir, "main", older)).toEqual({ merged: true, commit, how: "same content" });
  });

  for (const [label, file] of [["an accented file", ACCENTED], ["a letter and its accent as two characters", LETTER_AND_ACCENT]] as const) {
    test(`${label}: each file is listed by its name, its squash is found and offered`, () => {
      const { dir, pushed } = branchWith([file]);
      expect(blobsAt(dir, "refunds", Object.keys(pushed.paths))).toEqual(new Map(Object.entries(pushed.paths) as Array<[string, string]>));
      expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: false });
      const commit = squashed(dir);
      expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: true, commit, how: "same content" });
      expect(mergeCandidate(dir, "main", pushed)).toEqual({ commit, subject: "refunds (squashed)" });
    });
  }

  test("a Unit that only takes such a file out: main with the file still there is not its merge, its squash is", () => {
    const { dir, pushed } = branchWith([], [ACCENTED]);
    expect(Object.values(pushed.paths)).toEqual([null]);
    expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: false });
    const commit = squashed(dir);
    expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: true, commit, how: "same content" });
  });

  // Windows has no such file name.
  test.skipIf(process.platform === "win32")("a name with a quote mark in it is listed as it is", () => {
    const { dir, pushed } = branchWith(['say "hi".ts']);
    expect(blobsAt(dir, "refunds", Object.keys(pushed.paths))).toEqual(new Map(Object.entries(pushed.paths) as Array<[string, string]>));
  });

  // Made of objects alone: on macOS no such name gets into a commit through the folder, only from another machine.
  // Only the macOS run can fail here for the setting; elsewhere git does not use it.
  test("a commit from another machine with a letter and its accent as two characters, where git joins them: read by its own name", () => {
    const dir = tempDir("file-names-objects");
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "core.precomposeUnicode", "true"]);
    const at = objectsIn(dir);
    const blob = (text: string): string => at(["hash-object", "-w", "--stdin"], text);
    const code = blob("export const refunds = 1;\n");
    const src = at(["mktree", "-z"], `100644 blob ${code}\t${LETTER_AND_ACCENT}\0`);
    const commit = (branch: string, readme: string, parent: string[], withCode: boolean): string => {
      const tree = at(["mktree", "-z"], `100644 blob ${blob(readme)}\tREADME.md\0${withCode ? `040000 tree ${src}\tsrc\0` : ""}`);
      const made = at(["commit-tree", tree, ...parent.flatMap((oid) => ["-p", oid]), "-m", readme]);
      git(dir, ["update-ref", `refs/heads/${branch}`, made]);
      return made;
    };
    const base = commit("main", "base", [], false);
    const head = commit("refunds", "base", [base], true);
    const unrelated = commit("main", "something else", [base], false);
    const paths = filesAt(dir, "refunds", "src");
    expect(paths).toEqual({ [`src/${LETTER_AND_ACCENT}`]: code });
    const pushed: RepoResult = { repo: "app", branch: "refunds", base, heads: [head], paths };
    const older: RepoResult = { ...pushed, paths: asOlderRecord(dir, "refunds", "src") };
    expect(resultAtTip(dir, "main", older, head, true)?.paths).toEqual(paths);
    expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: false });
    const squash = commit("main", "refunds (squashed)", [unrelated], true);
    expect(unitMergeVerdict(dir, "main", pushed)).toEqual({ merged: true, commit: squash, how: "same content" });
    expect(mergeCandidate(dir, "main", pushed)).toEqual({ commit: squash, subject: "refunds (squashed)" });
  });

  test("a commit on the Unit's branch that AI-DLC did not push: the files it leaves are read by their names", () => {
    const { dir, pushed } = branchWith([KOREAN_FOLDER]);
    git(dir, ["switch", "-q", "refunds"]);
    for (const path of Object.keys(pushed.paths)) writeFileSync(join(dir, path), "review fix\n");
    git(dir, ["commit", "-q", "-am", "review fix"]);
    git(dir, ["switch", "-q", "main"]);
    expect(resultAtTip(dir, "main", pushed, git(dir, ["rev-parse", "refunds"]))?.paths).toEqual(filesAt(dir, "refunds", "src"));
  });
});
