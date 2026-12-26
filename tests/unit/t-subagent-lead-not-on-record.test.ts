// covers: function:leadAgentFields, function:sayLeadAgentNotOnRecord, function:noReviewerFinishedSinceReview,
// subcommand:aidlc-state:gate-start, subcommand:aidlc-state:approve, cli:aidlc-orchestrate(report),
// hook:aidlc-log-subagent, hook:aidlc-deliver-stage-rules, audit:STAGE_AWAITING_APPROVAL, audit:GATE_APPROVED
//
// A `mode: subagent` stage with no support agents (Code Generation) owes no
// contribution files, so it could be done in the main chat and approved with
// nothing recorded or said (#4692). Where the record can show it (#943's rule:
// on a host that records every agent's finish, Claude Code, or elsewhere when
// every helper sent since the attempt began came back and none was the lead),
// a gate whose lead agent was never sent records `Lead Agent On Record: no` on
// STAGE_AWAITING_APPROVAL and GATE_APPROVED and says one line once. Nothing is
// refused: the approval goes through as before. A lead that was sent, another
// topology, and every doubt say nothing.
//
// Mechanism: the shipped hooks and the real state and orchestrate tools
// spawned over a real ledger (DIST tree).

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { readAllAuditShards } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seedAidlcMemory,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const DIST_CLAUDE = join(REPO_ROOT, "dist", "claude", ".claude");
const STATE_TOOL = join(DIST_CLAUDE, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(DIST_CLAUDE, "tools", "aidlc-orchestrate.ts");
const SUBAGENT_HOOK = join(DIST_CLAUDE, "hooks", "aidlc-log-subagent.ts");
const DISPATCH_HOOK = join(DIST_CLAUDE, "hooks", "aidlc-deliver-stage-rules.ts");
const LEAD = "aidlc-developer-agent";
const REVIEWER = "aidlc-architecture-reviewer-agent";
const LEAD_PRACTICES = "aidlc-pipeline-deploy-agent";
const LEAD_AGENT_ON_RECORD_FIELD = "Lead Agent On Record";
const leadAgentNotOnRecordNotice = (stageName: string): string =>
  `${stageName} was done here in this chat: the helper that leads it was never sent to do it.`;
const LINE = leadAgentNotOnRecordNotice("Code Generation");
const FIELD_NO = `**${LEAD_AGENT_ON_RECORD_FIELD}**: no`;
// What Claude Code sets in its agent's shell; the test runner removes it, so a
// case is in Claude Code's shell only when it says so.
const CLAUDE_SHELL = { CLAUDE_CODE_SESSION_ID: "5b0c7f1e-9d2a-4c1b-8f3e-2a6d4e8b9c02" };
// Only the gate's own setup: the stage's files, summary and the person's
// presence are not what is tested (the review and code plan are off in the
// state, below).
const GATE_SETUP = {
  AIDLC_SKIP_ARTIFACT_GUARD: "1",
  AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) cleanupTestProject(d);
});

/** A feature workflow with `stage` running and its attempt started after `before`. */
function project(stage = "code-generation", before?: (p: string) => void): string {
  const p = createTestProject();
  tempDirs.push(p);
  seedAidlcMemory(p);
  seedStateFile(p, join(FIXTURES_DIR, "state-brownfield-feature.md"));
  const statePath = seededStateFile(p);
  const seeded = readFileSync(statePath, "utf-8");
  // Practices Discovery comes before Requirements Analysis, which then waits.
  const requirements = { "requirements-analysis": "-", "practices-discovery": " " }[stage] ?? "x";
  const state = seeded.replace("- [-] requirements-analysis", `- [${requirements}] requirements-analysis`)
    .replace(new RegExp(`- \\[[ x]\\] ${stage}\\b`), `- [-] ${stage}`)
    .replace(/- \*\*Current Stage\*\*: \S+/, `- **Current Stage**: ${stage}`)
    .replace(
      "- **Change Control**: strict (from scope feature)",
      "- **Change Control**: strict (from scope feature)\n- **Plan Approval**: off (set by you)\n- **Review Override**: none",
    );
  expect(state).toContain(`- [-] ${stage}`);
  expect(state).toContain("- **Review Override**: none");
  writeFileSync(statePath, state);
  if (before) {
    before(p);
    nextSecond();
  }
  appendAuditEntry("STAGE_STARTED", { Stage: stage }, p);
  nextSecond();
  return p;
}

function spawn(args: string[], env: Record<string, string>, input?: string): { status: number; out: string } {
  const r = spawnSync(BUN, args, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, ...GATE_SETUP, ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function state(p: string, args: string[], env: Record<string, string> = CLAUDE_SHELL): string {
  const r = spawn([STATE_TOOL, ...args, "--project-dir", p], env);
  expect(r.status, r.out).toBe(0);
  return r.out;
}

/** The host sends `agent`: the shipped dispatch hook records SUBAGENT_DISPATCHED. */
function sends(p: string, agent: string): void {
  const r = spawn([DISPATCH_HOOK], { CLAUDE_PROJECT_DIR: p }, JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Task",
    tool_input: { subagent_type: agent, description: "work", prompt: "Do the stage's work." },
  }));
  expect(r.status, r.out).toBe(0);
}

/** `agent` finishes: the shipped SubagentStop hook records SUBAGENT_COMPLETED. */
function finishes(p: string, agent: string): void {
  const r = spawn(
    [SUBAGENT_HOOK],
    { CLAUDE_PROJECT_DIR: p },
    JSON.stringify({ hook_event_name: "SubagentStop", agent_type: agent, agent_id: "a1" }),
  );
  expect(r.status, r.out).toBe(0);
}

function blocks(p: string, event: string): string[] {
  return readAllAuditShards(p).split("\n---\n").filter((b) => b.includes(`**Event**: ${event}`));
}

/** Rows are second-precision: a later step lands in a later second. */
function nextSecond(): void {
  Bun.sleepSync(1100);
}

describe("a subagent stage whose lead was never sent is recorded and said, never refused", () => {
  test("Claude Code: the gate says it once and records it; Approve still goes through and records it", () => {
    const p = project();
    const gate = state(p, ["gate-start", "code-generation"]);
    expect(gate.split(LINE)).toHaveLength(2);
    const asked = blocks(p, "STAGE_AWAITING_APPROVAL");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(FIELD_NO);
    nextSecond();
    state(p, ["approve", "code-generation", "--user-input", "Approve"]);
    const approved = blocks(p, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(approved[0]).toContain(FIELD_NO);
    expect(readFileSync(seededStateFile(p), "utf-8")).toContain("- [x] code-generation");
  });

  test("the issue's path: the engine's report opens the gate with the line for the person", () => {
    const p = project();
    const r = spawn(
      [ORCHESTRATE, "report", "--stage", "code-generation", "--result", "awaiting-approval", "--project-dir", p],
      { ...CLAUDE_SHELL, AIDLC_DISABLE_ENSEMBLE_EVIDENCE: "0" },
    );
    expect(r.status, r.out).toBe(0);
    const directive = JSON.parse(r.out.slice(r.out.indexOf("{"))) as { change_notices?: string[] };
    expect(directive.change_notices ?? [], r.out).toContain(LINE);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).toContain(FIELD_NO);
  });

  test("another host: a reviewer sent and back, the lead never sent, is shown by the dispatch record", () => {
    const p = project();
    sends(p, REVIEWER);
    finishes(p, REVIEWER);
    const gate = state(p, ["gate-start", "code-generation"], {});
    expect(gate.split(LINE)).toHaveLength(2);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).toContain(FIELD_NO);
  });

  test("a subagent stage with support agents whose lead was never sent: the line too", () => {
    const p = project("practices-discovery");
    sends(p, "aidlc-quality-agent");
    finishes(p, "aidlc-quality-agent");
    const line = leadAgentNotOnRecordNotice("Practices Discovery");
    expect(state(p, ["gate-start", "practices-discovery"]).split(line)).toHaveLength(2);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).toContain(FIELD_NO);
  });

  test("a lead that finished before this attempt began does not count", () => {
    const p = project("code-generation", (at) => finishes(at, LEAD));
    expect(state(p, ["gate-start", "code-generation"]).split(LINE)).toHaveLength(2);
  });
});

describe("a lead that was sent, another topology, and every doubt say nothing", () => {
  test("the lead sent and back: no line, no field", () => {
    const p = project();
    sends(p, LEAD);
    finishes(p, LEAD);
    expect(state(p, ["gate-start", "code-generation"])).not.toContain(LINE);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
    nextSecond();
    state(p, ["approve", "code-generation", "--user-input", "Approve"]);
    expect(blocks(p, "GATE_APPROVED")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
  });

  test("the lead did the work, then a Request Changes revised in this chat: no line, no field", () => {
    const p = project();
    sends(p, LEAD);
    finishes(p, LEAD);
    expect(state(p, ["gate-start", "code-generation"])).not.toContain(LINE);
    nextSecond();
    state(p, ["reject", "code-generation", "--user-input", "Request Changes", "--feedback=Rename the module"]);
    nextSecond();
    expect(state(p, ["revise", "code-generation"])).not.toContain(LINE);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL").join("\n")).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
    nextSecond();
    state(p, ["approve", "code-generation", "--user-input", "Approve"]);
    expect(blocks(p, "GATE_APPROVED")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
  });

  test("the lead sent, its finish not recorded: no line", () => {
    const p = project();
    sends(p, LEAD);
    expect(state(p, ["gate-start", "code-generation"])).not.toContain(LINE);
  });

  test("the lead finished, named in another case: no line", () => {
    const p = project();
    finishes(p, LEAD.toUpperCase());
    expect(state(p, ["gate-start", "code-generation"])).not.toContain(LINE);
  });

  test("another host with nothing sent: no line, no field", () => {
    const p = project();
    expect(state(p, ["gate-start", "code-generation"], {})).not.toContain(LINE);
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
  });

  test("a finish that names no agent: no line", () => {
    const p = project();
    finishes(p, "");
    expect(state(p, ["gate-start", "code-generation"])).not.toContain(LINE);
  });

  test("a subagent stage with support agents, run with its lead: no line, no field", () => {
    const p = project("practices-discovery");
    for (const agent of [LEAD_PRACTICES, "aidlc-quality-agent", LEAD_PRACTICES]) {
      sends(p, agent);
      finishes(p, agent);
    }
    expect(state(p, ["gate-start", "practices-discovery"])).not.toContain("was done here in this chat");
    expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
  });

  test("an inline stage and a mob stage: no line, no field", () => {
    for (const stage of ["requirements-analysis", "user-stories"]) {
      const p = project(stage);
      const gate = state(p, ["gate-start", stage]);
      expect(gate).not.toContain("was done here in this chat");
      expect(blocks(p, "STAGE_AWAITING_APPROVAL")[0]).not.toContain(LEAD_AGENT_ON_RECORD_FIELD);
    }
  });
});
