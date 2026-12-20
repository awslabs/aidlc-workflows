// covers: function:withWorkspaceSourceStateCache, function:workspaceSourceState, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:team-board
//
// One orchestrate command walks the source tree once (#4507). The command opens
// a workspaceSourceState memo; before this fix two things walked again inside
// it. The router's admission preflight opened a scope of its own with an empty
// memo, and the memo was keyed on how a caller spelt the work (no intent, the
// active intent by name, or its repo list), not on what the walk reads. On a
// large tree each walk took a minute, so `next` and `team-board` ran past a
// harness's tool-call limit.
//
// The walks are counted, not timed: AIDLC_TEST_SOURCE_WALK_TRACE names a file
// each walk adds a line to.
//   1. a scope opened inside an active one joins it; a `fresh` one (an admission
//      that enforces) walks again and sees a change made earlier in the command,
//   2. calls naming the active work in different ways share one walk and one
//      value, the value a walk outside any scope draws; a call that resolves to
//      other repos walks on its own,
//   3. `next` at a team Unit's Code Generation gate walks once (twice before),
//      and `team-board` there no more than once.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  intentRepos,
  resolveWorkflowSelection,
  withWorkspaceSourceStateCache,
  workspaceSourceState,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, type Directive, PersonScript } from "../harness/scope-run.ts";
import {
  cleanupTeamBuild,
  codeHost,
  ENV,
  git,
  GIT_ENV,
  makeHome,
  ORCH,
  run,
  STATE,
  tempDir,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const TRACE = "AIDLC_TEST_SOURCE_WALK_TRACE";
const traced = process.env[TRACE];
afterEach(() => {
  if (traced === undefined) delete process.env[TRACE];
  else process.env[TRACE] = traced;
  cleanupTeamBuild();
});

function traceFile(): string {
  const file = join(tempDir("walk-trace"), "walks.txt");
  rmSync(file, { force: true });
  return file;
}

function walks(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf-8").split("\n").filter(Boolean).length : 0;
}

// Count the walks `fn` takes in this process.
function counted<T>(fn: () => T): { value: T; walks: number } {
  const file = traceFile();
  process.env[TRACE] = file;
  try {
    return { value: fn(), walks: walks(file) };
  } finally {
    delete process.env[TRACE];
  }
}

// Count the walks one engine command takes in its own process.
function commandWalks(args: string[], cwd: string): { walks: number; out: string } {
  const file = traceFile();
  const result = run(ORCH, args, cwd, { ...ENV, [TRACE]: file });
  expect(result.status, result.out).toBe(0);
  return { walks: walks(file), out: result.out };
}

// The lead's project with teams chosen, refunds built here: the agent stand-in
// drives the lead's chat to refunds's Code Generation gate.
function leadBuildsRefundsHere(): string {
  const { dir } = makeHome({ repos: { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") } });
  expect(run(STATE, ["set-unit-ownership", "team"], dir).status).toBe(0);
  expect(run(UNIT, ["assign", "--here", "refunds,reporting"], dir).status).toBe(0);
  expect(run(UNIT, ["share", "--plan"], dir).status).toBe(0);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "teams chosen"]);
  git(dir, ["push", "-q", "origin", "main"]);
  cpSync(join(REPO_ROOT, "dist", "claude"), dir, { recursive: true, force: false, errorOnExist: false });
  const host = hostFor("claude", dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["refunds", "checkout-ui", "reporting"],
    codeRepo: (unit) => [{ repo: unit === "refunds" ? "checkout-api" : "billing" }],
    until: (d: Directive) => d.unit_gate !== undefined && d.unit === "refunds" && d.stage === "code-generation",
  });
  host.sessionStart("startup");
  person.say("/aidlc");
  const gate = agent.drive(agent.next());
  expect(gate.stage, JSON.stringify(gate)).toBe("code-generation");
  return dir;
}

describe("t-source-walk-once-per-command: one command, one source walk (#4507)", () => {
  test("1. a nested scope joins the command's walk; a fresh one walks again and sees a change", () => {
    const { dir } = makeHome();
    const src = join(dir, "src.ts");
    writeFileSync(src, "export const a = 1;\n");
    const joined = counted(() => withWorkspaceSourceStateCache(() => {
      const outer = workspaceSourceState(dir);
      const inner = withWorkspaceSourceStateCache(() => workspaceSourceState(dir));
      return { outer, inner };
    }));
    expect(joined.value.outer).not.toBeNull();
    expect(joined.value.inner).toBe(joined.value.outer);
    expect(joined.walks).toBe(1);

    const fresh = counted(() => withWorkspaceSourceStateCache(() => {
      const before = workspaceSourceState(dir);
      writeFileSync(src, "export const a = 2;\n");
      const enforcing = withWorkspaceSourceStateCache(() => workspaceSourceState(dir), true);
      // The command's own memo is back once the fresh scope ends.
      const after = workspaceSourceState(dir);
      return { before, enforcing, after };
    }));
    expect(fresh.walks).toBe(2);
    expect(fresh.value.enforcing?.fingerprint).not.toBe(fresh.value.before?.fingerprint);
    expect(fresh.value.after).toBe(fresh.value.before);
    // Outside any scope every call walks, as before.
    expect(counted(() => [workspaceSourceState(dir), workspaceSourceState(dir)]).walks).toBe(2);
  });

  test("2. the active work named three ways is one walk with the unscoped value; other repos walk apart", () => {
    const { dir } = makeHome();
    const { intent, space } = resolveWorkflowSelection(dir);
    expect(intent).toBeTruthy();
    const repos = intentRepos(dir, intent, space);
    expect(repos.length).toBeGreaterThan(0);
    const unscoped = workspaceSourceState(dir);
    expect(unscoped).not.toBeNull();
    const scoped = counted(() => withWorkspaceSourceStateCache(() => [
      workspaceSourceState(dir),
      workspaceSourceState(dir, intent ?? undefined, space),
      workspaceSourceState(`${dir}/`, undefined, undefined, [...repos]),
    ]));
    expect(scoped.walks).toBe(1);
    expect(scoped.value[1]).toBe(scoped.value[0]);
    expect(scoped.value[2]).toBe(scoped.value[0]);
    expect(scoped.value[0]?.fingerprint).toBe(unscoped!.fingerprint);
    expect([...scoped.value[0]!.listing]).toEqual([...unscoped!.listing]);

    // `""` names no work, so it reads no repos: a walk of its own.
    const apart = counted(() => withWorkspaceSourceStateCache(() => [
      workspaceSourceState(dir),
      workspaceSourceState(dir, ""),
    ]));
    expect(apart.walks).toBe(2);
    expect(apart.value[1]).not.toBe(apart.value[0]);
    expect(apart.value[1]?.fingerprint).not.toBe(apart.value[0]?.fingerprint);
  });

  test("3. `next` at a team Unit's Code Generation gate walks the source once, and `team-board` no more", () => {
    const dir = leadBuildsRefundsHere();
    // Before #4507 this step walked twice: its admission preflight opened an empty memo.
    const step = commandWalks(["next"], dir);
    expect(step.out).toContain('"stage":"code-generation"');
    expect(step.walks, step.out).toBe(1);
    const board = commandWalks(["team-board"], dir);
    expect(board.out).toContain("- refunds, here: waiting for your approval at Code Generation");
    expect(board.walks, board.out).toBeLessThanOrEqual(1);
  });
});
