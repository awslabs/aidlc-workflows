// covers: function:resultAtTip
//
// A Unit's result as at a later commit of its branch: one list of files for the same code, whoever reads it and
// whenever. It is the files on record and the ones changed since, each at its content there: never a file the branch
// had before and nobody changed since, never one main brought, and the same before the branch is merged and after it.
// Git alone, in one repository.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type RepoResult, resultAtTip } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { cleanupTeamBuild, git, tempDir } from "../harness/team-build.ts";

afterEach(cleanupTeamBuild);

function commits(dir: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git(dir, ["add", "--", path]);
  }
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

// main with one file; refunds with a note of the builder's own that AI-DLC did not record and the file it did, as a push
// recorded them; then a commit by hand that changes that file and adds another. The branch checked out is refunds.
function laterCommit(): { dir: string; pushed: RepoResult; tip: string } {
  const dir = tempDir("result-at-tip");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "alice"]);
  git(dir, ["config", "user.email", "alice@example.test"]);
  const base = commits(dir, { "README.md": "# app\n" }, "start");
  git(dir, ["switch", "-q", "-c", "refunds"]);
  commits(dir, { "NOTES.md": "mine\n" }, "my notes");
  const head = commits(dir, { "src/refunds.ts": "export const refunds = 1;\n" }, "refunds");
  const pushed: RepoResult = {
    repo: "app", branch: "refunds", base, heads: [head], paths: { "src/refunds.ts": git(dir, ["rev-parse", `${head}:src/refunds.ts`]) },
  };
  const tip = commits(dir, { "src/refunds.ts": "export const refunds = 2;\n", "src/totals.ts": "export const totals = 1;\n" }, "fix by hand");
  return { dir, pushed, tip };
}

const at = (dir: string, commit: string, ...paths: string[]): Record<string, string> =>
  Object.fromEntries(paths.map((path) => [path, git(dir, ["rev-parse", `${commit}:${path}`])]));

// main moves on and is merged into the Unit's branch, as the host's Update branch does; the branch's new tip.
function mainMergedIn(dir: string): string {
  git(dir, ["switch", "-q", "main"]);
  commits(dir, { "CHANGES.md": "moved on\n" }, "main moves on");
  git(dir, ["switch", "-q", "refunds"]);
  git(dir, ["merge", "-q", "--no-edit", "main"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function merged(dir: string, how: "a merge commit" | "a fast-forward"): void {
  git(dir, ["switch", "-q", "main"]);
  if (how === "a fast-forward") git(dir, ["merge", "-q", "--ff-only", "refunds"]);
  else {
    commits(dir, { "OTHER.md": "someone else's\n" }, "someone else's work");
    git(dir, ["merge", "-q", "--no-ff", "-m", "merge refunds", "refunds"]);
  }
}

describe("a Unit's result at a later commit of its branch", () => {
  test("lists the file on record and the one added since, and not the builder's own note from before", () => {
    const { dir, pushed, tip } = laterCommit();
    expect(resultAtTip(dir, "main", pushed, tip)?.paths).toEqual(at(dir, tip, "src/refunds.ts", "src/totals.ts"));
  });

  test("lists nothing main brought, once main is merged into the branch", () => {
    const { dir, pushed } = laterCommit();
    const tip = mainMergedIn(dir);
    expect(resultAtTip(dir, "main", pushed, tip)?.paths).toEqual(at(dir, tip, "src/refunds.ts", "src/totals.ts"));
  });

  for (const how of ["a merge commit", "a fast-forward"] as const) {
    test(`lists the same files after ${how} took the branch in`, () => {
      const { dir, pushed, tip } = laterCommit();
      merged(dir, how);
      expect(resultAtTip(dir, "main", pushed, tip)?.paths).toEqual(at(dir, tip, "src/refunds.ts", "src/totals.ts"));
    });

    test(`lists the same files after ${how} took the branch in with main merged into it before`, () => {
      const { dir, pushed } = laterCommit();
      const tip = mainMergedIn(dir);
      merged(dir, how);
      expect(resultAtTip(dir, "main", pushed, tip)?.paths).toEqual(at(dir, tip, "src/refunds.ts", "src/totals.ts"));
    });
  }

  // The host's rebase before a fast-forward, main having somebody else's merge on it since the Unit started.
  test("lists the same files once it is made over on a main that moved on, before a fast-forward took it in and after", () => {
    const { dir, pushed } = laterCommit();
    git(dir, ["switch", "-q", "-c", "other", "main"]);
    commits(dir, { "OTHER.md": "someone else's\n" }, "someone else's work");
    git(dir, ["switch", "-q", "main"]);
    commits(dir, { "CHANGES.md": "moved on\n" }, "main moves on");
    git(dir, ["merge", "-q", "--no-edit", "other"]);
    git(dir, ["switch", "-q", "refunds"]);
    git(dir, ["rebase", "-q", "main"]);
    const tip = git(dir, ["rev-parse", "HEAD"]);
    const files = at(dir, tip, "src/refunds.ts", "src/totals.ts");
    expect(resultAtTip(dir, "main", pushed, tip, { rewritten: true })?.paths).toEqual(files);
    merged(dir, "a fast-forward");
    expect(resultAtTip(dir, "main", pushed, tip, { rewritten: true })?.paths).toEqual(files);
  });

  test("lists every file on record once a merge commit took the last push in and one of them is changed again", () => {
    const { dir, pushed, tip } = laterCommit();
    const both: RepoResult = { ...pushed, heads: [...pushed.heads, tip], paths: at(dir, tip, "src/refunds.ts", "src/totals.ts") };
    merged(dir, "a merge commit");
    git(dir, ["switch", "-q", "refunds"]);
    const more = commits(dir, { "src/totals.ts": "export const totals = 2;\n" }, "one more by hand");
    expect(resultAtTip(dir, "main", both, more)?.paths).toEqual(at(dir, more, "src/refunds.ts", "src/totals.ts"));
  });
});
