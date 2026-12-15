// covers: function:verifyApprovalDecision, function:handleApprove, function:gatePresentationStart, function:namesNoChoiceStep, cli:aidlc-orchestrate(report), cli:aidlc-state(approve)
//
// A gate approval is the person's reply to that gate: once the stage's approval
// question is put to them, only a reply sent after it records one. A turn they
// sent before the question (an answer to the stage's own questions, a remark
// while the stage ran) does not: the agent records nothing and shows the gate,
// and the person's next reply approves. Reject follows the same rule. A gate
// the engine backfills for the person's reported approval (report --stage on a
// running stage) keeps the reply-since-the-last-decision rule: its row is
// written after their reply by design, and stands on a reply in the chat
// that reports it. A team Unit approval reported with no choice is the agent's
// step, as a stage gate's is, never a stop: with their reply on record the
// agent reports the choice it makes, and with none it shows the gate.
import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  recordArtifactWriteViaHook,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename,
  auditBlockField,
  latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const DISPATCH = join(AIDLC_SRC, "tools", "aidlc.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const SESSION = "t-approve-needs-reply-to-question";
const WAITS = "no new human reply has been received for this approval question";
// The step: show the gate and end the turn, wherever the sentence puts it.
const SHOW_IT = "show the gate and end your turn; their next reply answers it.";
// The checkbox separator the state file uses.
const SEP = "\u2014";

// The tools as a person's run calls them: the presence guard on (the suite's
// bypass removed), the artifact guard off for these bare fixtures.
function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SESSION_OVERRIDE: SESSION, ...extra };
  delete e.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete e.AIDLC_UNATTENDED;
  return e;
}

function state(proj: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(BUN, [STATE, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
    env: { ...env(extra), AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" },
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function report(proj: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(BUN, [ORCHESTRATE, "report", ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: env(extra),
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "" };
}

function directiveOf(stdout: string): { kind?: string; message?: string } {
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
}

function person(proj: string, prompt: string, session = SESSION) {
  const r = spawnSync(BUN, [DISPATCH, "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj,
    env: { ...env(), AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj },
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

function rows(proj: string, event: string) {
  return readAuditShardEvents(proj).filter((row) => row.event === event);
}

function slugOf(proj: string): string {
  return /- \*\*Current Stage\*\*: (\S+)/.exec(readFileSync(seededStateFile(proj), "utf-8"))![1];
}

// A team-owned Unit at Functional Design, built and reviewed READY: its
// artifacts, its step's receipts, and its review with the findings given (a
// table row each, status New), as the Unit gate requires before it opens.
function teamProject(findings: string[] = []): string {
  const team = createTestProject();
  seedAidlcMemory(team);
  writeFileSync(seededStateFile(team), `# AI-DLC State Tracking

## Project Information
- **Project**: approval needs a reply test
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Unit Ownership**: team

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design ${SEP} EXECUTE
- [ ] nfr-requirements ${SEP} EXECUTE
- [ ] nfr-design ${SEP} EXECUTE
- [ ] infrastructure-design ${SEP} EXECUTE
- [ ] code-generation ${SEP} EXECUTE
- [ ] build-and-test ${SEP} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`);
  seedBoltDag(team, ["alpha", "beta"]);
  // The Unit's Functional Design artifacts, as the stage frontmatter lists them.
  const dir = join(seededRecordDir(team), "construction", "alpha", "functional-design");
  mkdirSync(dir, { recursive: true });
  for (const name of ["entities", "rules", "functional-spec", "frontend-components", "traceability"]) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name} for alpha\n`);
  }
  const floor = latestMainWorkflowStageRunFloorForProject(team, "functional-design", true, "alpha");
  for (const event of ["UNIT_STARTED", "UNIT_COMPLETED"]) {
    appendAuditEntry(event, { Stage: "functional-design", Unit: "alpha", "Run floor": floor }, team);
  }
  // Its review, requested and returned READY, as the Unit gate requires.
  const reviewer = "aidlc-architecture-reviewer-agent";
  const review = [LOG, "review", "--stage", "functional-design", "--reviewer", reviewer, "--unit", "alpha",
    "--iteration", "1", "--project-dir", team];
  const opts = { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" as const,
    env: { ...process.env, AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1" } };
  const requested = spawnSync(BUN, review, opts);
  expect(requested.status, `${requested.stdout}${requested.stderr}`).toBe(0);
  const table = findings.length === 0 ? "No blocking findings.\n" : [
    "| ID | Severity | Location | Finding | Required action | Status |",
    "|---|---|---|---|---|---|",
    ...findings.map((id) => `| ${id} | Major | functional-spec.md > section | Unit concern | Fix the Unit | New |`),
    "",
  ].join("\n");
  appendFileSync(join(dir, artifactFilename("functional-spec")),
    `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\n${table}`);
  const verdict = spawnSync(BUN, [...review, "--verdict", "READY"], opts);
  expect(verdict.status, `${verdict.stdout}${verdict.stderr}`).toBe(0);
  return team;
}

// The guard switches a team Unit gate still needs off in a bare fixture.
const TEAM_FIXTURE = { AIDLC_SKIP_REVIEWER_GATE_GUARD: "1", AIDLC_SKIP_SOURCE_FRESHNESS: "1" };

let proj: string;

describe("t-approve-needs-reply-to-question: only the person's reply to the approval question records an approval", () => {
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
  });
  afterEach(() => cleanupTestProject(proj));

  function expectWaits(out: string, slug: string) {
    expect(out).toContain('"kind":"print"');
    expect(out).toContain(WAITS);
    expect(out.toLowerCase()).toContain(SHOW_IT);
    expect(rows(proj, "GATE_APPROVED")).toEqual([]);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${slug}`);
  }

  test("a reply to the stage's own questions, sent before the gate was shown, does not approve it", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    person(proj, "two export stories, and keep both groups");
    expect(state(proj, ["gate-start", slug]).rc).toBe(0);
    expectWaits(report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]).out, slug);
  });

  test("the person's reply after the gate is shown approves it, in their words", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    expect(state(proj, ["gate-start", slug]).rc).toBe(0);
    person(proj, "Approve, the stories read well");
    const approved = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    const recorded = rows(proj, "GATE_APPROVED");
    expect(recorded.length, approved.out).toBe(1);
    expect(recorded[0].block).toContain("the stories read well");
    expect(readFileSync(seededStateFile(proj), "utf-8")).not.toContain(`- [?] ${slug}`);
  });

  test("after the wait, the person's next reply approves the gate", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    person(proj, "looks fine so far");
    expect(state(proj, ["gate-start", slug]).rc).toBe(0);
    expectWaits(report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]).out, slug);
    person(proj, "Approve");
    const approved = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(rows(proj, "GATE_APPROVED").length, approved.out).toBe(1);
  });

  // The agent reported the person's approval of a stage whose gate it never
  // opened: the engine backfills the gate row (Recovered) after their reply,
  // so that row is no presentation, and the reply since the last decision
  // still approves.
  test("a gate the engine backfills for the person's reported approval keeps the older rule", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    person(proj, "Approve");
    const approved = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(rows(proj, "GATE_APPROVED").length, approved.out).toBe(1);
    const opened = rows(proj, "STAGE_AWAITING_APPROVAL");
    expect(opened.length).toBe(1);
    expect(opened[0].block).toContain("**Recovered**: true");
  });

  // The agent in a chat that never spoke reports an approval for a stage whose
  // gate it never opened, while two other chats replied since the stage
  // started (answers to other questions): nothing of the person's in this chat
  // answers the gate, so nothing is recorded and the agent shows it.
  test("a gate never shown approves nothing in a chat with no reply of its own, while two other chats replied", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    person(proj, "option 4", "t-approve-other-chat-1");
    person(proj, "Nothing to add", "t-approve-other-chat-2");
    const refused = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Add User Stories"]);
    expect(refused.out).toContain("because no reply of the person's in this chat since this stage last started answers this gate.");
    expect(refused.out.toLowerCase()).toContain(SHOW_IT);
    expect(rows(proj, "GATE_APPROVED")).toEqual([]);
    // Their reply in this chat approves it.
    person(proj, "Approve");
    const approved = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(rows(proj, "GATE_APPROVED").length, approved.out).toBe(1);
  });

  // One other chat replied, to another question, and the chat that reports the
  // approval has said nothing: whose reply would stand is a guess, so nothing
  // is recorded and the agent shows the gate here.
  test("a gate never shown approves nothing in a silent chat when one other chat replied", () => {
    const slug = slugOf(proj);
    state(proj, ["checkbox", `${slug}=in-progress`]);
    person(proj, "Nothing to add", "t-approve-other-chat-1");
    const refused = report(proj, ["--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    expect(refused.out.toLowerCase()).toContain(SHOW_IT);
    expect(rows(proj, "GATE_APPROVED")).toEqual([]);
  });

  test("a team Unit gate is bound at its own Unit's row", () => {
    const team = teamProject();
    try {
      person(team, "alpha is fine by me");
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      const early = state(team, ["approve", "functional-design", "--unit", "alpha", "--user-input", "Approve"], TEAM_FIXTURE);
      expect(early.rc).not.toBe(0);
      expect(early.out).toContain(WAITS);
      expect(early.out.toLowerCase()).toContain(SHOW_IT);
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
      person(team, "Approve");
      const approved = state(team, ["approve", "functional-design", "--unit", "alpha", "--user-input", "Approve"], TEAM_FIXTURE);
      expect(approved.rc, approved.out).toBe(0);
      const recorded = rows(team, "GATE_APPROVED");
      expect(recorded.length).toBe(1);
      expect(recorded[0].block).toContain("**Unit**: alpha");
    } finally {
      cleanupTestProject(team);
    }
  });

  // A live run (Kiro IDE): the person's opening line was passed as the choice
  // and the gate approved one second after it opened, the review's findings
  // marked Accepted risk, the review never shown. Findings are recorded only
  // on the approval row, so the words from before the gate record nothing; the
  // person's plain Approve after it leaves the finding open, decided by nobody.
  test("the person's words from before the gate, passed as the choice, approve nothing and record no finding; their reply after it approves and leaves the finding open", () => {
    const team = teamProject(["R-01"]);
    try {
      person(team, "please finish functional design");
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      const early = state(team, ["approve", "functional-design", "--unit", "alpha", "--user-input", "please finish functional design"], TEAM_FIXTURE);
      expect(early.rc).not.toBe(0);
      expect(early.out.toLowerCase()).toContain(SHOW_IT);
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
      expect(readAuditShardEvents(team).some((row) => row.block.includes("Review Finding Dispositions"))).toBe(false);
      person(team, "Approve");
      const approved = state(team, ["approve", "functional-design", "--unit", "alpha", "--user-input", "Approve"], TEAM_FIXTURE);
      expect(approved.rc, approved.out).toBe(0);
      const recorded = rows(team, "GATE_APPROVED");
      expect(recorded.length).toBe(1);
      expect(recorded[0].block).toContain("**Review Finding Dispositions**");
      expect(recorded[0].block).toContain("Left open");
      expect(recorded[0].block).not.toContain("Accepted risk");
      expect(recorded[0].block).toContain("R-01");
    } finally {
      cleanupTestProject(team);
    }
  });

  // A team Unit's gate keeps the rule that a reply sent before what the gate
  // shows was last written approves nothing there, even when it is the
  // person's latest turn at the open gate (a stage gate reads it against the
  // documents as written before it: t-gate-reply-before-document).
  test("a team Unit gate: their reply, named after the agent's edit to the Unit's document, approves nothing", () => {
    const team = teamProject();
    try {
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      Bun.sleepSync(1100);
      person(team, "Fix the rule name, then go on");
      const asked = auditBlockField(rows(team, "HUMAN_TURN").at(-1)?.block ?? "", "Message Id") as string;
      Bun.sleepSync(1100);
      const spec = join(seededRecordDir(team), "construction", "alpha", "functional-design", artifactFilename("functional-spec"));
      appendFileSync(spec, "\n- The rule is named in full.\n");
      recordArtifactWriteViaHook(team, spec, "Edit");
      const named = state(team, ["approve", "functional-design", "--unit", "alpha", "--user-input", "Approve", "--message", asked], TEAM_FIXTURE);
      expect(named.rc).not.toBe(0);
      expect(named.out).toContain(`their message ${asked} came before the gate's output was last written`);
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
    } finally {
      cleanupTestProject(team);
    }
  });

  // A Unit approval reported with the choice left off is the agent's own step,
  // as at a stage gate: with the person's reply on record it reports the choice
  // their reply makes, and they are never stopped and asked to approve again.
  test("a team Unit approval reported without the choice, after the person's reply, is the agent's step, and its report then approves with no new reply", () => {
    const team = teamProject();
    try {
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      person(team, "Approve");
      const bare = report(team, ["--stage", "functional-design", "--result", "approved", "--unit", "alpha"]);
      const step = directiveOf(bare.stdout);
      expect(step.kind, bare.out).toBe("print");
      expect(step.message).toContain('report --result approved for unit "alpha" of "functional-design" names no choice.');
      expect(step.message).toContain("without asking them again");
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
      const approved = report(team, ["--stage", "functional-design", "--result", "approved", "--unit", "alpha",
        "--user-input", "Approve"], TEAM_FIXTURE);
      const recorded = rows(team, "GATE_APPROVED");
      expect(recorded.length, approved.out).toBe(1);
      expect(recorded[0].block).toContain("**Unit**: alpha");
    } finally {
      cleanupTestProject(team);
    }
  });

  test("with no reply on record, a team Unit approval reported without the choice approves nothing, and the step is to show the gate", () => {
    const team = teamProject();
    try {
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      const bare = report(team, ["--stage", "functional-design", "--result", "approved", "--unit", "alpha"]);
      const step = directiveOf(bare.stdout);
      expect(step.kind, bare.out).toBe("print");
      expect(step.message).toContain('The question for unit "alpha" of "functional-design" is still open.');
      expect(step.message).toContain("No reply from the person is on record since the gate was shown");
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
    } finally {
      cleanupTestProject(team);
    }
  });

  test("a reply sent before the Unit's gate opened approves nothing, with the choice or without it", () => {
    const team = teamProject();
    try {
      person(team, "alpha is fine by me");
      const opened = state(team, ["gate-start", "functional-design", "--unit", "alpha"], TEAM_FIXTURE);
      expect(opened.rc, opened.out).toBe(0);
      const bare = report(team, ["--stage", "functional-design", "--result", "approved", "--unit", "alpha"]);
      expect(directiveOf(bare.stdout).kind, bare.out).toBe("print");
      const retry = report(team, ["--stage", "functional-design", "--result", "approved", "--unit", "alpha",
        "--user-input", "Approve"], TEAM_FIXTURE);
      expect(retry.out).toContain(WAITS);
      expect(retry.out.toLowerCase()).toContain(SHOW_IT);
      expect(rows(team, "GATE_APPROVED")).toEqual([]);
    } finally {
      cleanupTestProject(team);
    }
  });
});
