// covers: subcommand:aidlc-unit:land, subcommand:aidlc-unit:share, subcommand:aidlc-unit:publish, function:workToCommit
//
// A worktree AI-DLC made lies inside the project, and git lists it there as a
// new folder. It is a checkout of its own: a landing does not wait for it, and
// a share or a publish never commits it. Only an untracked path in that folder
// is read so: the person's own files still count, and so does a link to a
// worktree that main already tracks.
//
// Mechanism: cli - the shipped tools against a seeded team project.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AIDLC_SRC, seededStateFile } from "../harness/fixtures.ts";
import {
  UNIT, approveMerge, cleanupTempDirs, clone, git, makeSeed, nextDirective, parallelDependencyBody, prepareCandidate, runMergeTool,
} from "../harness/team-unit-merge.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTempDirs);

const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const FOLDER = ".aidlc/worktrees";

function worktree(checkout: string, unit: string): string {
  const made = runMergeTool(WORKTREE, ["create", "--slug", unit, "--base", "main"], checkout);
  expect(made.status, made.out).toBe(0);
  return JSON.parse(made.stdout).worktree_path as string;
}

const land = (main: string): ReturnType<typeof runMergeTool> => runMergeTool(UNIT, ["land", "alpha", "--target", "main"], main);
const tracked = (checkout: string, tree = "HEAD"): string[] =>
  git(checkout, ["ls-tree", "-r", "--name-only", tree]).split("\n").filter((path) => path.startsWith(".aidlc/"));
const merged = (main: string): boolean => /^\| alpha \|.*\[x\] \|$/m.test(readFileSync(seededStateFile(main), "utf-8"));

describe("t-team-land-beside-worktree: a landing and a share beside a worktree AI-DLC made", () => {
  test("a Unit built in a clone lands while another Unit's worktree is in the project", () => {
    const { seed: main, remote } = makeSeed(parallelDependencyBody());
    const beta = worktree(main, "beta");
    prepareCandidate(remote, "alpha", "team-a");
    approveMerge(main, "alpha");
    const landed = land(main);
    expect(landed.status, landed.out).toBe(0);
    expect(merged(main)).toBe(true);
    expect(tracked(main)).toEqual([]);
    expect(existsSync(join(beta, ".git"))).toBe(true);
  });

  for (const remote of [false, true]) {
    test(`a Unit built in such a worktree lands while it is still there, ${remote ? "and the push offer leaves it out" : "with no remote"}`, () => {
      const { seed: main } = makeSeed();
      if (!remote) git(main, ["remote", "remove", "origin"]);
      const checkout = worktree(main, "alpha");
      prepareCandidate("", "alpha", "session2", { checkout });
      approveMerge(main, "alpha");
      const landed = land(main);
      expect(landed.status, landed.out).toBe(0);
      expect(merged(main)).toBe(true);
      expect(readFileSync(join(main, "src", "alpha.ts"), "utf-8")).toContain("team");
      expect(existsSync(join(checkout, ".git"))).toBe(true);
      if (!remote) return;
      expect(String(nextDirective(main).question)).toBe("Push main to origin now so everyone else sees alpha landed?");
      const shared = runMergeTool(UNIT, ["share"], main);
      expect(shared.status, shared.out).toBe(0);
      expect(tracked(main, "origin/main")).toEqual([]);
      expect(existsSync(join(checkout, ".git"))).toBe(true);
    });
  }

  // A file the person put in that folder by hand is not taken into a commit,
  // since the folder is AI-DLC's own, and it is never lost: it stays as it is.
  test("a file put in the folder by hand is left out of the commits and stays on disk as it was", () => {
    const { seed: main } = makeSeed();
    const checkout = worktree(main, "alpha");
    const notes = join(dirname(checkout), "notes.txt");
    writeFileSync(notes, "my own notes\n");
    prepareCandidate("", "alpha", "session2", { checkout });
    approveMerge(main, "alpha");
    const landed = land(main);
    expect(landed.status, landed.out).toBe(0);
    const shared = runMergeTool(UNIT, ["share"], main);
    expect(shared.status, shared.out).toBe(0);
    expect(readFileSync(notes, "utf-8")).toBe("my own notes\n");
    expect(tracked(main)).toEqual([]);
    expect(git(main, ["status", "--porcelain", "--untracked-files=all"])).toContain(`?? ${FOLDER}/notes.txt`);
  });

  test("the person's own unfinished work still stops the landing, and a share still names and commits it", () => {
    const { seed: main } = makeSeed();
    const checkout = worktree(main, "alpha");
    prepareCandidate("", "alpha", "session2", { checkout });
    approveMerge(main, "alpha");
    writeFileSync(join(main, "src", "draft.ts"), "export const draft = 1;\n");
    const stopped = land(main);
    expect(stopped.status).not.toBe(0);
    expect(JSON.parse(stopped.stdout || stopped.out).error).toBe("Unit landing requires a clean source worktree; commit or stash: src/draft.ts.");
    const shared = runMergeTool(UNIT, ["share"], main);
    expect(shared.status, shared.out).toBe(0);
    expect(JSON.parse(shared.stdout).committed_files).toContain("(new: src/draft.ts)");
    expect(git(main, ["show", "origin/main:src/draft.ts"])).toBe("export const draft = 1;");
    expect(tracked(main)).toEqual([]);
  });

  test("a link to a worktree that main already tracks is still seen", () => {
    const { seed: main } = makeSeed();
    const checkout = worktree(main, "alpha");
    const link = `${FOLDER}/${basename(checkout)}`;
    git(main, ["add", link]);
    git(main, ["commit", "-m", "the link an earlier share committed"]);
    git(main, ["push", "origin", "main"]);
    expect(tracked(main)).toEqual([link]);
    prepareCandidate("", "alpha", "session2", { checkout });
    approveMerge(main, "alpha");
    const stopped = land(main);
    expect(stopped.status).not.toBe(0);
    expect(stopped.out).toContain(`commit or stash: ${link}.`);
    const shared = runMergeTool(UNIT, ["share"], main);
    expect(shared.status, shared.out).toBe(0);
    expect(JSON.parse(shared.stdout).committed_files).toContain(`(changed: ${link})`);
  });

  test("a Unit's publish neither names the folder as left out nor takes it when the person asks for everything", () => {
    const { remote } = makeSeed();
    const team = clone(remote, "team-a");
    prepareCandidate(remote, "alpha", "team-a", { checkout: team, publish: false });
    worktree(team, "alpha");
    writeFileSync(join(team, "todo.txt"), "later\n");
    const publish = (args: string[]): Record<string, unknown> => {
      const done = runMergeTool(UNIT, ["publish", "alpha", "--commit", ...args], team);
      expect(done.status, done.out).toBe(0);
      return JSON.parse(done.stdout);
    };
    const first = publish([]);
    expect(first.left_out).toBe(1);
    expect(String(first.left_out_note)).toContain("todo.txt");
    const all = publish(["--include", "."]);
    expect(all.left_out).toBeUndefined();
    expect(git(team, ["show", `${all.candidate_oid}:todo.txt`])).toBe("later");
    expect(tracked(team, String(all.candidate_oid))).toEqual([]);
  });
});
