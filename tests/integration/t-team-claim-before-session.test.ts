// covers: subcommand:aidlc-unit:claim, subcommand:aidlc-unit:publish, subcommand:aidlc-unit:pin, subcommand:aidlc-worktree:create, function:startClaimLocalRecord, function:transportedAuditViolation
//
// On a team main with no remote, each Unit is built in a worktree the engine
// makes, and the person opens a session there. Where the session starts before
// the claim (the claim typed in the session), its first rows, the session's
// start and the human turn of the claim itself, are written before any claim
// exists, into the worktree's own audit shard, which the claim then tracks.
// The claim moves them to the checkout's local record, so the shard publish
// ships holds only rows pin accepts, and pin takes the candidate, as it does
// where the claim is made first from the terminal and the session opened
// after it.
//
// Mechanism: cli - spawns the shipped tools and the real session-start and
// human-turn hooks against a seeded team project with its remote removed.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { writeSessionPidEntry } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC, seededAuditDir, seededRecordDir } from "../harness/fixtures.ts";
import { UNIT, cleanupTempDirs, clone, git, makeSeed, prepareCandidate, runMergeTool } from "../harness/team-unit-merge.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTempDirs);

const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const SESSION_START_HOOK = join(AIDLC_SRC, "hooks", "aidlc-session-start.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION_ID = "01995000-0329-7000-8000-00000000c1a1";

function run(args: string[], cwd: string, input: unknown, env: Record<string, string>): void {
  const result = spawnSync(process.execPath, args, {
    cwd,
    input: JSON.stringify(input),
    env: { ...process.env, ...env },
    encoding: "utf-8",
  });
  expect(result.status, `${args.join(" ")}: ${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
}

// What opening a Claude Code session in the worktree and typing one prompt
// does: the session-start hook, then the human-turn hook through the
// dispatcher, as the shipped settings wire them.
function openSessionAndType(checkout: string): void {
  run([SESSION_START_HOOK], checkout, { source: "startup", session_id: SESSION_ID }, { CLAUDE_PROJECT_DIR: checkout });
  writeSessionPidEntry(checkout, process.pid, SESSION_ID);
  run(
    [DISPATCHER, "engine", "hook", "record-human-turn"],
    checkout,
    { hook_event_name: "UserPromptSubmit", session_id: SESSION_ID },
    { AIDLC_PROJECT_DIR: checkout },
  );
}

// The rows a claim leaves in its tracked shard, the one publish ships, and the
// rows its local record keeps.
function shippedAndKept(checkout: string, candidateOid: string, auditShard: string): { shipped: string[]; kept: string[] } {
  const tracked = relative(checkout, join(seededAuditDir(checkout), auditShard)).replaceAll("\\", "/");
  return {
    shipped: events(git(checkout, ["show", `${candidateOid}:${tracked}`])),
    kept: events(readFileSync(join(seededRecordDir(checkout), ".aidlc-engine", "audit", auditShard), "utf-8")),
  };
}

// The lead's main with no remote, and alpha's worktree made from it.
function mainAndWorktree(): { main: string; checkout: string } {
  const { seed: main } = makeSeed();
  git(main, ["remote", "remove", "origin"]);
  const made = runMergeTool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], main);
  expect(made.status, made.out).toBe(0);
  return { main, checkout: JSON.parse(made.stdout).worktree_path as string };
}

function events(text: string): string[] {
  return [...text.matchAll(/^\*\*Event\*\*: (\S+)/gm)].map((match) => match[1]);
}

describe("t-team-claim-before-session: the session's rows written before a claim stay out of the candidate", () => {
  test("session first, claim typed in it: the rows move to the local record and pin takes the candidate", () => {
    const { main, checkout } = mainAndWorktree();
    openSessionAndType(checkout);
    const { auditShard, candidateOid } = prepareCandidate("", "alpha", "session2", { checkout });
    const { shipped, kept } = shippedAndKept(checkout, candidateOid, auditShard);
    expect(shipped).not.toContain("SESSION_STARTED");
    expect(shipped).not.toContain("HUMAN_TURN");
    expect(kept).toContain("SESSION_STARTED");
    expect(kept).toContain("HUMAN_TURN");
    const pin = runMergeTool(UNIT, ["pin", "alpha"], main);
    expect(pin.status, pin.out).toBe(0);
  });

  test("claim first from the terminal, then the session: pin takes the candidate", () => {
    const { main, checkout } = mainAndWorktree();
    prepareCandidate("", "alpha", "session2", { checkout, afterClaim: openSessionAndType });
    const pin = runMergeTool(UNIT, ["pin", "alpha"], main);
    expect(pin.status, pin.out).toBe(0);
  });

  test("a fresh clone of a shared remote, session first, claim typed in it: pin takes the candidate", () => {
    const { seed, remote } = makeSeed();
    const checkout = clone(remote, "session3");
    openSessionAndType(checkout);
    const { auditShard, candidateOid } = prepareCandidate(remote, "alpha", "session3", { checkout });
    const { shipped, kept } = shippedAndKept(checkout, candidateOid, auditShard);
    expect(shipped).not.toContain("SESSION_STARTED");
    expect(shipped).not.toContain("HUMAN_TURN");
    expect(kept).toContain("SESSION_STARTED");
    expect(kept).toContain("HUMAN_TURN");
    const pin = runMergeTool(UNIT, ["pin", "alpha"], seed);
    expect(pin.status, pin.out).toBe(0);
  });
});
