// covers: function:unitMergeVerdict, function:cachedUnitClaimOverview
//
// What a command of the lead asks git for while a signed Unit waits and main moves on, from the event log git writes for
// each of its own processes where GIT_TRACE2_EVENT names a file (git for Windows writes it too): no call for a commit of
// main that changes no file of the Unit, whether the branch is as AI-DLC pushed it or has a commit by hand on it. And
// what went in beside the record is asked about still while the host is away, when git has only what is here.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  askedThenDone, branchCopy, branchDeleted, byHand, FIX, type Home, looks, MERGED, merges, NEW_FILE, NOT_MERGED, recordedHead, signedOff,
} from "../harness/signed-off-unit.ts";
import { cleanupTeamBuild, ENV, git, next, ORCH, run, tempDir } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const COMMITS = 12;

// main moves on by commits that touch no file of the Unit; the ids of those between its oldest and its newest, since the
// merge check reads the oldest one and other readers can ask for the newest.
function mainMovesOn(home: Home): string[] {
  const stream = Array.from({ length: COMMITS }, (_, at) => {
    const text = `note ${at + 1}\n`;
    const said = `main ${at + 1}`;
    return `commit refs/heads/main\ncommitter host <host@example.test> ${1_700_000_000 + at} +0000\ndata ${said.length}\n${said}\n` +
      `${at === 0 ? "from refs/heads/main^0\n" : ""}M 100644 inline notes.txt\ndata ${text.length}\n${text}\n`;
  }).join("");
  const made = spawnSync("git", ["fast-import", "--quiet"], { cwd: home.remote, input: stream, encoding: "utf-8" });
  expect(made.status, made.stderr).toBe(0);
  return git(home.remote, ["rev-list", `--max-count=${COMMITS}`, "main"]).split("\n").slice(1, -1);
}

// The calls of one command that list the files of one of these commits or what it changed, from a log of its own in the
// case's folder.
function callsFor(home: Home, args: string[], commits: string[]): string[] {
  const log = join(tempDir("git-log"), "events.json").replaceAll("\\", "/");
  const ran = run(ORCH, args, home.dir, { ...ENV, GIT_TRACE2_EVENT: log });
  expect(ran.status, ran.out).toBe(0);
  const calls = readFileSync(log, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
  expect(calls.some((argv) => argv.includes("rev-list"))).toBe(true);
  return calls.filter((argv) => argv.includes("ls-tree") || argv.includes("diff"))
    .map((argv) => argv.join(" ")).filter((call) => commits.some((commit) => call.includes(commit)));
}

for (const [how, readies] of [
  ["as AI-DLC pushed it", ({ home }) => {
    looks(home);
    expect(branchCopy(home)).not.toBe(recordedHead(home));
  }],
  ["with a commit by hand on it, signed off", ({ home, alice }) => {
    byHand(alice, FIX);
    looks(home, NOT_MERGED);
  }],
] as ReadonlyArray<[string, (made: ReturnType<typeof signedOff>) => void]>) {
  test(`main moved on, the branch ${how}: a step, the next one and the board ask git nothing of the commits that change no file of the Unit`, () => {
    const made = signedOff();
    readies(made);
    const commits = mainMovesOn(made.home);
    expect(callsFor(made.home, ["next"], commits), "a step").toEqual([]);
    expect(callsFor(made.home, ["next"], commits), "the next step").toEqual([]);
    expect(callsFor(made.home, ["team-board", "--snapshot"], commits), "the board").toEqual([]);
  });
}

test("a file by hand that a squash took in, asked about and not answered: still asked about, and on the board, while the host is away", () => {
  const { home, alice } = signedOff();
  looks(home);
  byHand(alice, NEW_FILE);
  merges(home, "squash");
  branchDeleted(home);
  expect(next(home.dir).question).toBe(MERGED);
  renameSync(home.remote, `${home.remote}-away`);
  try {
    expect(run(ORCH, ["team-board", "--snapshot"], home.dir).out).toContain("waiting for your sign-off");
    expect(run(ORCH, ["next"], home.dir).json?.question).toBe(MERGED);
  } finally {
    renameSync(`${home.remote}-away`, home.remote);
  }
  askedThenDone(home);
});
