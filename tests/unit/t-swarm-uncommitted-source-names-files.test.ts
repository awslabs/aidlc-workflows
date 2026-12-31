// covers: subcommand:aidlc-swarm:prepare
//
// `prepare` refuses while the approved parent source is not committed. The refusal
// names the first differing paths (at most three) and what is wrong with each, so
// the person is not left to guess which file, or which nested repository, to commit.
// Uses the native worktree/approval fixture pattern from t344; no live agent.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  approvePlan, CHECK, cleanupCheckpointFixtures, completeOld, fixture, git, prepare, reject,
} from "../harness/swarm-checkpoint.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures);

const IDENTITY = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];

// The whole stop with `files` in it, and where to commit when one sits in a nested repository.
const NESTED = "Commit inside the nested repository first, then commit it in the parent repository";
const stop = (files: string, commit = "Commit them") =>
  "I can't build these Units at the same time yet: some changes in your project aren't committed, and each Unit starts " +
  `from your last commit. Not committed: ${files}. ${commit}, then tell me to go on.`;

// The refusal once the person has changed the repository and approved the plan against it.
function refusal(dirty: (repo: string) => void, withSubmodule = false, repoName: string | null = null): string {
  const pd = fixture(["alpha"], CHECK, withSubmodule, repoName);
  dirty(repoName === null ? pd : join(pd, repoName));
  approvePlan(pd, "alpha", "revised");
  const result = prepare(pd);
  expect(result.code, `${result.out}\n${result.err}`).toBe(1);
  return (JSON.parse(result.err) as { error: string }).error;
}

describe("prepare names what keeps the approved source from being committed", () => {
  test("an untracked file", () => {
    const message = refusal((repo) => {
      mkdirSync(join(repo, "notes"));
      writeFileSync(join(repo, "notes", "todo.md"), "todo\n");
    });
    expect(message).toBe(stop("notes/todo.md (new)"));
  });

  test("a modified file", () => {
    const message = refusal((repo) => writeFileSync(join(repo, "src", "alpha.ts"), "export const alpha = 9;\n"));
    expect(message).toBe(stop("src/alpha.ts (changed)"));
  });

  test("a deleted file", () => {
    const message = refusal((repo) => rmSync(join(repo, "src", "alpha.ts")));
    expect(message).toBe(stop("src/alpha.ts (deleted)"));
  });

  test("more than three differences name three and count the rest", () => {
    const message = refusal((repo) => {
      for (const name of ["a", "b", "c", "d", "e"]) writeFileSync(join(repo, `${name}.txt`), "x\n");
    });
    expect(message).toBe(stop("a.txt (new), b.txt (new), c.txt (new) and 2 more"));
  });

  test("an untracked file inside a nested repository names it and says where to commit", () => {
    const message = refusal((repo) => writeFileSync(join(repo, "vendor", "sub", "new.ts"), "x\n"), true);
    expect(message).toBe(stop("vendor/sub/new.ts (new, in the nested repository vendor/sub)", NESTED));
  });

  test("a nested repository whose HEAD moved names its changed files", () => {
    const message = refusal((repo) => {
      const sub = join(repo, "vendor", "sub");
      writeFileSync(join(sub, "lib.ts"), "export const lib = 3;\n");
      git(sub, ["add", "-A"]);
      git(sub, [...IDENTITY, "commit", "-qm", "move"]);
    }, true);
    expect(message).toBe(stop("vendor/sub (changed), vendor/sub/lib.ts (changed, in the nested repository vendor/sub)", NESTED));
  });

  test("in a workspace of several repositories the path names its repository", () => {
    const message = refusal((repo) => {
      mkdirSync(join(repo, "notes"));
      writeFileSync(join(repo, "notes", "todo.md"), "todo\n");
    }, false, "app");
    expect(message).toBe(stop("app/notes/todo.md (new)"));
  });

  // Git refuses to say what it ignores once one asked path is inside a submodule, so each checkout is asked its own.
  test("with a submodule, an ignored .env neither stops the build nor is named beside a file that does", () => {
    const pd = fixture(["alpha"], CHECK, true);
    appendFileSync(join(pd, ".gitignore"), ".env\n");
    git(pd, ["add", ".gitignore"]);
    git(pd, [...IDENTITY, "commit", "-qm", "ignore env"]);
    writeFileSync(join(pd, ".env"), "API_KEY=not-a-real-secret\n");
    writeFileSync(join(pd, "notes.txt"), "not ignored\n");
    approvePlan(pd, "alpha", "with-notes");
    const stopped = prepare(pd);
    expect(stopped.code, `${stopped.out}\n${stopped.err}`).toBe(1);
    expect((JSON.parse(stopped.err) as { error: string }).error).toBe(stop("notes.txt (new)"));
    rmSync(join(pd, "notes.txt"));
    approvePlan(pd, "alpha", "with-env");
    const built = prepare(pd);
    expect(built.code, `${built.out}\n${built.err}`).toBe(0);
  });

  // A repository the project does not track, whose own exclude ignores its .env: only that repository knows.
  test("a file Git ignores is named as ignored, never as new, and asks for no commit in its repository", () => {
    const message = refusal((repo) => {
      const helper = join(repo, "tools", "helper");
      mkdirSync(helper, { recursive: true });
      git(helper, ["init", "-q"]);
      git(helper, [...IDENTITY, "commit", "-q", "--allow-empty", "-m", "start"]);
      appendFileSync(join(helper, ".git", "info", "exclude"), ".env\n");
      writeFileSync(join(helper, ".env"), "API_KEY=not-a-real-secret\n");
    });
    expect(message).toBe(stop("tools/helper (new), tools/helper/.env (ignored by Git, so a commit leaves it out)"));
  });

  test("an ignored file added by force and not committed yet is new: a commit takes it", () => {
    const message = refusal((repo) => {
      appendFileSync(join(repo, ".gitignore"), "local.json\n");
      git(repo, ["add", ".gitignore"]);
      git(repo, [...IDENTITY, "commit", "-qm", "ignore local.json"]);
      writeFileSync(join(repo, "local.json"), "{}\n");
      git(repo, ["add", "-f", "local.json"]);
    });
    expect(message).toBe(stop("local.json (new)"));
  });

  test("the retry of a preserved worktree names the file the same way", () => {
    const pd = fixture(["alpha", "beta"], "git diff --quiet -- src/beta.ts");
    completeOld(pd, ["alpha", "beta"]);
    writeFileSync(join(pd, "src", "beta.ts"), "export const beta = 2;\n");
    reject(pd);
    approvePlan(pd, "alpha", "revised");
    const result = prepare(pd, ["alpha"], true);
    expect(`${result.out}\n${result.err}`).toContain(
      "Clean worktree needs approved parent source that is not committed: src/beta.ts (changed). " +
        "Commit the already-approved parent source, then retry; the worktree was preserved.",
    );
  });

  test("the retry of a preserved worktree says where to commit a nested repository's file", () => {
    const pd = fixture(["alpha", "beta"], CHECK, true);
    completeOld(pd, ["alpha", "beta"]);
    writeFileSync(join(pd, "vendor", "sub", "new.ts"), "x\n");
    reject(pd);
    approvePlan(pd, "alpha", "revised");
    const result = prepare(pd, ["alpha"], true);
    expect(`${result.out}\n${result.err}`).toContain(
      "Clean worktree needs approved parent source that is not committed: vendor/sub/new.ts (new, in the nested repository " +
        `vendor/sub). ${NESTED}, then retry; the worktree was preserved.`,
    );
  });
});
