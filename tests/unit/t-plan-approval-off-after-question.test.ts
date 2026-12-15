// covers: function:planApprovalOffStands, function:proveMessage, function:standingPersonTurn
// covers: function:guardSwitchRefusal, subcommand:aidlc-utility:config-change, audit:CEREMONY_SET
// covers: function:planApprovalOffWaitsStep, function:planApprovalOffLineOwed, function:planApprovalAskDirective
//
// While the code plan question waits for the person, turning plan approval off
// stands only on a message they sent since that question was shown (Arden's
// call): by its place on the record after the question's own boundary, the
// one its answer reads. A plan written whose question is not shown yet waits
// for it too, and no message stands until it is shown. In three live Copilot runs an agent turned plan
// approval off on a message that had approved something else before the plan
// was shown, and the plan was built without the person, recorded as theirs.
// The setter, the recorded plan-approval switch and the plan guard's admission
// of it all read the one check, and so do the refusals that name messages. A person who asked before the plan was shown is asked the plan
// question once; their reply since then turns it off.
// Before the question, for every other setting and for new work, nothing
// changes; nor does it for a message sent with their edit of the shown plan.
//
// The one line that says why is the plan question's own. Left to the agent in
// the refused command's output, it could go unsaid while the agent went on.
// The plan question the engine shows next carries it, once for each refused
// request: not again once the person has spoken since it was shown, not for a
// request their word then carried out, and not in edit mode.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AIDLC_SRC, cleanupTestProject, cleanupWorktreeFixture, createOrchestrationTestProject, FIXTURES_DIR, REPO_ROOT,
  runOrchestrateNext, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { GROUP, swarmFixture, worktreeFixtures } from "../harness/plan-approval-ask.ts";
import {
  auditBlockField, getField, readAuditShardEvents, stateDigest, writeActiveDirectiveMarker,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { routeCodeGenerationPlanApproval } from "../../dist/claude/.claude/tools/aidlc-plan-approval-ask.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const GUARD = join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const CHAT = "01995000-7a11-7000-8000-00000000e6e6";
const OTHER_CHAT = "01995000-7a11-7000-8000-00000000e6e7";
// The line the person reads when they asked before the plan was shown.
const LINE = "Turning plan approval off needs your word after the plan is shown, so this plan is asked once; say so " +
  "now and it is built without asking.";
// The runner's fixture profile carries a presence bypass that would let a
// command lower a switch; clear it so only the person's message can.
const CLEAR = {
  AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "0",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
  AIDLC_SESSION_OVERRIDE: CHAT,
  AIDLC_UNATTENDED: "0",
};
// Only the gate's own setup: the stage's files and review are not what is tested.
const GATE_SETUP = { AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" };

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  while (worktreeFixtures.length > 0) cleanupWorktreeFixture(worktreeFixtures.pop()!);
});

// `extra` set to undefined takes that variable away.
function run(proj: string, tool: string, args: string[], extra: Record<string, string | undefined> = {}): { rc: number; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...CLEAR, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...extra };
  // No mark of the shell that runs the suite: the agent's shell is no
  // terminal of the person's own tool, nor a Claude Code session.
  for (const key of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|VSCODE_IPC_HOOK$|VSCODE_PID$|TERM_PROGRAM$)/.test(key) || env[key] === undefined) delete env[key];
  }
  const result = spawnSync(BUN, [tool, ...args, "--project-dir", proj], {
    cwd: proj,
    env,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// The person types `prompt` in this chat (or `chat`); the shipped human-turn hook keeps it.
function said(proj: string, prompt: string, chat = CHAT): string {
  const before = new Set(listMessages(proj).map((message) => message.id));
  const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: chat, prompt }),
    env: { ...process.env, ...CLEAR, ...chatEnv(chat), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, result.stderr).toBe(0);
  const kept = listMessages(proj).filter((message) => !before.has(message.id));
  expect(kept).toHaveLength(1);
  return kept[0].id;
}

/** Bugfix work at the Requirements Analysis gate: Guard Policy off and plan approval on, from the scope. */
function bugfixAtRequirements(policy: "off" | "strict" = "off", planApproval: "on" | "off" = "on"): string {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  let state = readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8")
    .replace("- **Scope**: feature", "- **Scope**: bugfix")
    .replace(
      "- **Change Control**: strict (from scope feature)",
      `- **Guard Policy**: ${policy === "off" ? "off (from scope bugfix)" : "strict (set by you)"}\n` +
        `- **Plan Approval**: ${planApproval} (from scope bugfix)\n- **Review Override**: none`,
    );
  // Requirements Analysis goes straight to Code Generation, as on bugfix.
  for (const slug of [
    "user-stories", "refined-mockups", "domain-design", "units-generation", "contract-design", "delivery-planning",
    "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design",
  ]) {
    state = state.replace(new RegExp(`(- \\[ \\] ${slug} \\S+) EXECUTE`), "$1 SKIP");
  }
  writeFileSync(seededStateFile(proj), state, "utf-8");
  mkdirSync(join(proj, "src"), { recursive: true });
  writeFileSync(join(proj, "src", "app.js"), "console.log('hello');\n", "utf-8");
  expect(run(proj, STATE, ["gate-start", "requirements-analysis"], GATE_SETUP).rc).toBe(0);
  return proj;
}

function approveRequirements(proj: string, message?: string): void {
  const named = message === undefined ? [] : ["--message", message];
  const approved = run(proj, STATE, ["approve", "requirements-analysis", "--user-input", "Approve", ...named], GATE_SETUP);
  expect(approved.rc, approved.out).toBe(0);
  expect(stateField(proj, "Current Stage")).toBe("code-generation");
}

/** The code plan written and the plan question put to the person. */
function planQuestionShown(proj: string): void {
  planWritten(proj);
  expect(next(proj)).toEqual({ kind: "ask", ask_type: "plan-approval" });
}

const planFile = (proj: string): string =>
  join(seededRecordDir(proj), "construction", "code-generation", "code-generation-plan.md");

/**
 * The code plan written, its question not yet asked; `contract` false leaves its Testing Contract to the engine,
 * and `steps` are the plan's steps after the first.
 */
function planWritten(proj: string, contract = true, steps = ""): void {
  const dir = join(seededRecordDir(proj), "construction", "code-generation");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    planFile(proj),
    "# Code Generation Plan\n\n## Summary\n\n- Builds: greet the person by name\n- Touches: src/app.js\n" +
      `- Tests: 1 unit test\n\n## Steps\n\n- [ ] Step 1: greet by name\n${steps}\n` +
      (contract ? renderTestingContract(resolveTestingPosture(proj)) : ""),
    "utf-8",
  );
  writeFileSync(join(dir, "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun `npm test`.\n", "utf-8");
}

// Another chat on the work names itself as a hook's payload does.
function chatEnv(chat: string): Record<string, string> {
  return chat === CHAT ? {} : { AIDLC_SESSION_OVERRIDE: chat, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
}

interface Step {
  kind?: string;
  ask_type?: string;
  question?: string;
  numbered_prose_question?: string;
  plan_approval?: { note?: string; editing?: boolean; skipped?: boolean };
}

// The step `next` gives in this chat (or `chat`), whole; with `harness`, as that harness's tools would give it.
function step(proj: string, chat = CHAT, harness?: string): Step {
  const named = harness === undefined ? {} : { AIDLC_HARNESS_NAME: harness };
  const result = runOrchestrateNext(ORCHESTRATE, proj, [], { env: { ...process.env, ...CLEAR, ...chatEnv(chat), ...named } });
  expect(result.status, result.out).toBe(0);
  return (result.directive ?? {}) as Step;
}

function next(proj: string): { kind?: string; ask_type?: string } {
  const directive = step(proj);
  return { kind: directive.kind, ask_type: directive.ask_type };
}

// The plan question `next` shows now, on a harness whose question box the
// engine does not fill (Cursor): its note is what the engine says above the
// choices. On Claude Code the box says the line instead (t-plan-question-box-summary).
const NO_BOX = "cursor";
function planQuestion(proj: string, chat = CHAT): Step {
  const asked = step(proj, chat, NO_BOX);
  expect(asked.ask_type, JSON.stringify(asked).slice(0, 600)).toBe("plan-approval");
  return asked;
}

function planApprovalOff(proj: string, message?: string): { rc: number; out: string } {
  const named = message === undefined ? [] : ["--message", message];
  return run(proj, DISPATCHER, ["engine", "config", "set", "guard.plan-approval", "off", ...named]);
}

// The project switch the setup tool records, run as an installed project runs
// it, with the machine's settings in a home of the test's own.
function install(proj: string): void {
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
}

function recordedSwitchOff(proj: string, message: string): { rc: number; out: string } {
  const home = mkdtempSync(join(tmpdir(), "plan-off-after-question-home-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...CLEAR, CLAUDE_PROJECT_DIR: proj, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    AIDLC_INSTALL_ROOT: join(home, "machine"), AIDLC_BIN_DIR: join(home, "machine", "bin"),
  };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|TERM_PROGRAM$|AIDLC_PROJECT_DIR$)/.test(key)) delete env[key];
  }
  const result = spawnSync(BUN, [
    join(proj, ".claude", "tools", "aidlc.ts"), "config", "flags", "--bypass", "AIDLC_DISABLE_PLAN_APPROVAL_GUARD",
    "--local", "--yes", "--message", message,
  ], { cwd: proj, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// The plan guard over the agent's shell command while the plan waits: 0 lets it through.
function guardAdmits(proj: string, command: string): number {
  const result = spawnSync(BUN, [GUARD], {
    cwd: proj,
    input: JSON.stringify({
      hook_event_name: "PreToolUse", session_id: CHAT, cwd: proj, tool_name: "Bash", tool_input: { command },
    }),
    env: { ...process.env, ...CLEAR, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return result.status ?? -1;
}

const stateField = (proj: string, name: string) => getField(readFileSync(seededStateFile(proj), "utf-8"), name);
const ceremonySets = (proj: string) => readAuditShardEvents(proj).filter((row) => row.event === "CEREMONY_SET");
// The engine's times are to the second: on to the next one, where a person
// reading or an agent answering takes longer than the test does.
const later = (): void => Bun.sleepSync(1005 - (Date.now() % 1000));

describe("while the code plan question waits, plan approval goes off only on a message sent since it was shown", () => {
  for (const policy of ["off", "strict"] as const) {
    // The question had gone out before the refusal, so the step has it fetched
    // again, and that showing carries the line; once the person has spoken,
    // the question is as it was.
    test(`Guard Policy ${policy}: an approval given before the plan was shown does not turn it off; the plan waits, and its question says why once`, () => {
      const proj = bugfixAtRequirements(policy);
      const approve = said(proj, "Approve");
      approveRequirements(proj, approve);
      planQuestionShown(proj);
      const refused = planApprovalOff(proj, approve);
      expect(refused.rc, refused.out).not.toBe(0);
      expect(refused.out).toContain(`message ${approve}`);
      expect(refused.out).toContain("plan question");
      expect(refused.out).toContain("(run next for it)");
      expect(refused.out).not.toContain(LINE);
      expect(stateField(proj, "Plan Approval")).toBe("on (from scope bugfix)");
      expect(ceremonySets(proj)).toHaveLength(0);
      expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
      said(proj, "what will it change?");
      expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
    });
  }

  // The live Copilot run on Windows: the plan written, its question never
  // shown, code writes refused, then plan approval off on the earlier Approve.
  test("the plan written and its question not yet shown: the earlier Approve does not turn it off", () => {
    const proj = bugfixAtRequirements();
    const approve = said(proj, "Approve");
    approveRequirements(proj, approve);
    // The plan step, as `next` gives it; the agent writes the plan and goes on without running next.
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    expect(guardAdmits(proj, "echo built > src/app.js")).not.toBe(0);
    const bare = planApprovalOff(proj);
    expect(bare.rc).not.toBe(0);
    expect(bare.out).not.toContain(approve);
    const refused = planApprovalOff(proj, approve);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("plan question");
    expect(refused.out).not.toContain(LINE);
    expect(stateField(proj, "Plan Approval")).toBe("on (from scope bugfix)");
    expect(ceremonySets(proj)).toHaveLength(0);
    expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
    const reply = said(proj, "skip plan approval for this work");
    const off = planApprovalOff(proj, reply);
    expect(off.rc, off.out).toBe(0);
    expect(stateField(proj, "Plan Approval")).toBe("off (set by you)");
    // Their word stood: the build, with no question and no line.
    expect(next(proj).ask_type).toBeUndefined();
  });

  // The plan written without its Testing Contract, which the engine writes:
  // its question is due all the same, and only `next` writes the block.
  test.each([true, false])("a plan written without its Testing Contract, not yet shown (a code write refused first: %p): the earlier Approve does not turn it off", (refusedWrite) => {
    const proj = bugfixAtRequirements();
    const approve = said(proj, "Approve");
    approveRequirements(proj, approve);
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj, false);
    const plan = readFileSync(planFile(proj), "utf-8");
    if (refusedWrite) expect(guardAdmits(proj, "echo built > src/app.js")).not.toBe(0);
    const refused = planApprovalOff(proj, approve);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("plan question");
    expect(stateField(proj, "Plan Approval")).toBe("on (from scope bugfix)");
    expect(ceremonySets(proj)).toHaveLength(0);
    expect(readFileSync(planFile(proj), "utf-8")).toBe(plan);
    expect(next(proj)).toEqual({ kind: "ask", ask_type: "plan-approval" });
  });

  // An approved plan whose Testing Contract a later save broke is no plan
  // question coming (`next` writes the block back and builds): turning plan
  // approval off then, on their word, stands.
  test("an approved plan whose contract later broke: plan approval off on their word stands", () => {
    const proj = bugfixAtRequirements();
    approveRequirements(proj, said(proj, "Approve"));
    planQuestionShown(proj);
    said(proj, "approve the plan");
    const approved = run(proj, LOG, ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]);
    expect(approved.rc, approved.out).toBe(0);
    expect(next(proj).kind).toBe("run-stage");
    writeFileSync(planFile(proj), readFileSync(planFile(proj), "utf-8").replace('"version": 1', '"version": 1,,'), "utf-8");
    const off = planApprovalOff(proj, said(proj, "turn plan approval off"));
    expect(off.rc, off.out).toBe(0);
    expect(stateField(proj, "Plan Approval")).toBe("off (set by you)");
  });

  // The refusals here are answered by their own word: turned back on, the plan
  // question says nothing of them.
  test("asked before the plan was shown, the person is asked once; their reply since then turns it off, and back on the question says nothing more", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn plan approval off");
    approveRequirements(proj);
    planQuestionShown(proj);
    const refused = planApprovalOff(proj, both);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).not.toContain(LINE);
    // With no message named, the refusal offers no message from before the question.
    const bare = planApprovalOff(proj);
    expect(bare.rc).not.toBe(0);
    expect(bare.out).not.toContain(both);
    const again = said(proj, "yes, turn plan approval off");
    const offered = planApprovalOff(proj);
    expect(offered.out).toContain(`If their message ${again} (sent `);
    const off = planApprovalOff(proj, again);
    expect(off.rc, off.out).toBe(0);
    expect(stateField(proj, "Plan Approval")).toBe("off (set by you)");
    expect(auditBlockField(ceremonySets(proj).at(-1)!.block, "Message Id")).toBe(again);
    const on = run(proj, DISPATCHER, ["engine", "config", "set", "guard.plan-approval", "on"]);
    expect(on.rc, on.out).toBe(0);
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
  });

  test("the recorded plan-approval switch takes the same rule, at the setter and at the plan guard", () => {
    const proj = bugfixAtRequirements();
    install(proj);
    const approve = said(proj, "Approve");
    approveRequirements(proj, approve);
    planQuestionShown(proj);
    const command = `bun .claude/tools/aidlc.ts config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes --message ${approve}`;
    expect(guardAdmits(proj, command)).not.toBe(0);
    const refused = recordedSwitchOff(proj, approve);
    expect(refused.rc, refused.out).not.toBe(0);
    // Its refusal leaves no record for the plan question to read, so neither says the line.
    expect(refused.out).not.toContain(LINE);
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
    const reply = said(proj, "turn the plan approval check off for this project");
    expect(guardAdmits(proj, command.replace(approve, reply))).toBe(0);
  });
});

describe("before the plan question, and for every other setting, as before", () => {
  // The setting goes first (a message that already gave an approval does not
  // also stand for a setting, t-setting-spent-message), then the approval.
  test("approve, and turn plan approval off, carried out before the plan is shown: off, set by them", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn plan approval off");
    const off = planApprovalOff(proj, both);
    expect(off.rc, off.out).toBe(0);
    approveRequirements(proj);
    expect(stateField(proj, "Plan Approval")).toBe("off (set by you)");
  });

  test("said with their own edit of the shown plan: recording the edit first, it goes off on that message", () => {
    const proj = bugfixAtRequirements();
    approveRequirements(proj, said(proj, "Approve"));
    planQuestionShown(proj);
    const both = said(proj, "I'll edit the files, and turn plan approval off");
    const edit = run(proj, LOG, ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "I'll edit the files"]);
    expect(edit.out).toContain("Recorded");
    const off = planApprovalOff(proj, both);
    expect(off.rc, off.out).toBe(0);
    expect(stateField(proj, "Plan Approval")).toBe("off (set by you)");
  });

  test("new work created with plan approval off is not this rule's, while another work's plan question waits", () => {
    const proj = bugfixAtRequirements();
    const earlier = said(proj, "Approve, and start the export work with plan approval off");
    approveRequirements(proj);
    planQuestionShown(proj);
    const made = run(proj, UTILITY, [
      "intent-create", "--scope", "bugfix", "--arguments", "build the export", "--label", "export",
      "--plan-approval", "off", "--message", earlier,
    ]);
    expect(made.rc, made.out).toBe(0);
  });

  // As on poc and express, which ship plan approval off: the written plan is built, not asked about.
  test("plan approval already off from the scope: the written plan is not waiting, and saying so goes through", () => {
    const proj = bugfixAtRequirements("off", "off");
    approveRequirements(proj, said(proj, "Approve"));
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    // A message after the written plan: nothing waits, so it stands (one that
    // gave the approval would not, for any setting).
    const asked = said(proj, "and keep plan approval off for good");
    const off = planApprovalOff(proj, asked);
    expect(off.rc, off.out).toBe(0);
  });

  // Every other setting takes the rule for every setting (t-setting-spent-message):
  // the message gave an approval, so it does not also stand for one, and the
  // step is the setter with no message, which carries it out as a command's.
  test("another setting on the earlier message is the rule for every setting's, not this one's", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn sensors off");
    approveRequirements(proj);
    planQuestionShown(proj);
    const set = run(proj, DISPATCHER, ["engine", "config", "set", "sensors", "off", "--message", both]);
    expect(set.rc).not.toBe(0);
    expect(set.out).toContain("run the same command with no --message");
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
    const plain = run(proj, DISPATCHER, ["engine", "config", "set", "sensors", "off"]);
    expect(plain.rc, plain.out).toBe(0);
  });

  test("turning plan approval back on needs nobody's word, as before", () => {
    const proj = bugfixAtRequirements();
    approveRequirements(proj, said(proj, "Approve"));
    planQuestionShown(proj);
    const on = run(proj, DISPATCHER, ["engine", "config", "set", "guard.plan-approval", "on"]);
    expect(on.rc, on.out).toBe(0);
  });
});

describe("a request refused before the plan was shown is answered in the plan question the engine shows next", () => {
  test("the plan written, its question not shown: the refusal leaves the line to the plan question, which says it until the person speaks", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn plan approval off for the rest of this work");
    approveRequirements(proj, both);
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    const refused = planApprovalOff(proj, both);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("plan question");
    expect(refused.out).not.toContain(LINE);
    // Only what the agent does: no reason for it to retell beside the question's own line.
    expect(refused.out).toContain(
      `Cannot turn plan approval off on message ${both} yet. Show them the plan question as it is (run next for it) and end the turn.`,
    );
    const asked = planQuestion(proj);
    expect(asked.question).toBe("Approve the code plan?");
    expect(asked.plan_approval?.note).toBe(LINE);
    expect(asked.numbered_prose_question).toContain(`${LINE}\n\n1. **Approve Plan**`);
    // The agent runs next again before it shows the question: the person has not read it yet.
    expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
    said(proj, "what will it change?");
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
    // A new chat on the work, after they have seen it: nothing more.
    said(proj, "carry on with the work", OTHER_CHAT);
    expect(planQuestion(proj, OTHER_CHAT).plan_approval?.note).toBeUndefined();
    expect(stateField(proj, "Plan Approval")).toBe("on (from scope bugfix)");
  });

  // The agent went on in its own words after the refusal and fetched the
  // question only after the person's next turn, which came before that showing.
  // The step reads when the question was shown before this fetch, so this fetch
  // says it; the record keeps only the latest showing, so from the next fetch on
  // their earlier turn counts as read (planApprovalOffLineOwed).
  test("the question shown, a request from before it refused, and the question fetched only after their next turn: that fetch says it, once", () => {
    const proj = bugfixAtRequirements();
    const approve = said(proj, "Approve");
    approveRequirements(proj, approve);
    planQuestionShown(proj);
    later();
    expect(planApprovalOff(proj, approve).rc).not.toBe(0);
    said(proj, "ok go on");
    later();
    expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
    said(proj, "what will it change?");
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
  });

  test("on Claude Code the step leaves the line out: the question box the engine fills says it", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn plan approval off for the rest of this work");
    approveRequirements(proj, both);
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    expect(planApprovalOff(proj, both).rc).not.toBe(0);
    const asked = step(proj);
    expect(asked.ask_type).toBe("plan-approval");
    expect(asked.plan_approval?.note).toBeUndefined();
    expect(asked.numbered_prose_question).not.toContain(LINE);
  });

  test("with no request refused, the plan question is as before", () => {
    const proj = bugfixAtRequirements();
    approveRequirements(proj, said(proj, "Approve"));
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    const asked = planQuestion(proj);
    expect(asked.plan_approval?.note).toBeUndefined();
    expect(asked.numbered_prose_question).not.toContain(LINE);
  });

  // The plan sent back is due again before its revised question is shown, so
  // a new request then is refused anew, and answered once in that question.
  test("asked again before the revised plan is shown, after Request Changes: the revised plan's question says it once more", () => {
    const proj = bugfixAtRequirements();
    const both = said(proj, "approve, and turn plan approval off for the rest of this work");
    approveRequirements(proj, both);
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    expect(planApprovalOff(proj, both).rc).not.toBe(0);
    expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
    said(proj, "add a step that greets an empty name as friend");
    const changes = run(proj, LOG, [
      "answer", "--stage", "code-generation", "--checkpoint", "plan-approval",
      "--details", "Request Changes: add a step that greets an empty name as friend",
    ]);
    expect(changes.rc, changes.out).toBe(0);
    expect(next(proj).ask_type).toBeUndefined();
    planWritten(proj, true, "- [ ] Step 2: greet an empty name as friend\n");
    const again = said(proj, "and do turn plan approval off");
    expect(planApprovalOff(proj, again).rc).not.toBe(0);
    expect(planQuestion(proj).plan_approval?.note).toBe(LINE);
  });

  test("a parallel batch's plans, their question not shown: the one question for them says it", () => {
    const pd = swarmFixture(true);
    writeActiveDirectiveMarker(pd, {
      kind: "invoke-swarm", stage: "code-generation", units: GROUP,
      state_sha256: stateDigest(readFileSync(seededStateFile(pd), "utf-8")),
    });
    const asked = said(pd, "turn plan approval off for the rest of this work");
    const refused = planApprovalOff(pd, asked);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("plan question");
    // Routed in this process, as a harness whose box the engine does not fill.
    const harness = process.env.AIDLC_HARNESS_NAME;
    process.env.AIDLC_HARNESS_NAME = NO_BOX;
    try {
      const question = routeCodeGenerationPlanApproval(pd, { kind: "invoke-swarm", stage: "code-generation", units: GROUP }) as Step;
      expect(question.question).toBe("Approve these 2 code plans?");
      expect(question.plan_approval?.note).toBe(LINE);
    } finally {
      if (harness === undefined) delete process.env.AIDLC_HARNESS_NAME;
      else process.env.AIDLC_HARNESS_NAME = harness;
    }
  });

  // Edit mode's note is the agent's own step, and the files are theirs to change.
  test("while the person edits the plan files, the question in edit mode carries no line", () => {
    const proj = bugfixAtRequirements();
    const approve = said(proj, "Approve");
    approveRequirements(proj, approve);
    planQuestionShown(proj);
    said(proj, "I'll edit the files");
    const edit = run(proj, LOG, ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "I'll edit the files"]);
    expect(edit.out).toContain("Recorded");
    expect(planApprovalOff(proj, approve).rc).not.toBe(0);
    const editing = planQuestion(proj);
    expect(editing.plan_approval?.editing).toBe(true);
    expect(editing.plan_approval?.note ?? "").not.toContain(LINE);
  });

  test("at the person's own terminal, the setter is theirs as before, and the plan question carries no line", () => {
    const proj = bugfixAtRequirements();
    approveRequirements(proj, said(proj, "Approve"));
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    // Their terminal, with the machine's settings in a home of the test's own.
    const home = mkdtempSync(join(tmpdir(), "plan-off-after-question-home-"));
    created.push(home);
    const own = run(proj, DISPATCHER, ["engine", "config", "set", "guard.plan-approval", "off"], {
      AIDLC_TEST_CONFIG_TTY: "1", AIDLC_SESSION_OVERRIDE: undefined, HOME: home, USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
      AIDLC_INSTALL_ROOT: join(home, "machine"), AIDLC_BIN_DIR: join(home, "machine", "bin"),
    });
    expect(own.out).not.toContain(LINE);
    expect(step(proj, CHAT, NO_BOX).plan_approval?.note).toBeUndefined();
  });

  // Saying so would not build it without asking: the team's lock keeps plan
  // approval on, so the question says what the setter says at that lock, once.
  test("with the team's strict Guard Policy held in memory, the plan question says the team keeps plan approval on, once, in place of the line", () => {
    const proj = bugfixAtRequirements("strict");
    const memory = join(proj, "aidlc", "spaces", "default", "memory", "project.md");
    // The seeded file may already carry an empty Guard Policy section, and the first one is read.
    const seeded = readFileSync(memory, "utf-8");
    const heading = /^## Guard Policy\r?$/m;
    writeFileSync(memory, heading.test(seeded)
      ? seeded.replace(heading, "## Guard Policy\n\nMode: strict")
      : `${seeded.trimEnd()}\n\n## Guard Policy\n\nMode: strict\n`, "utf-8");
    const locked = `Your team set Guard Policy to strict in ${memory}, so plan approval stays on for everyone on this repo. ` +
      "Changing that line there changes it.";
    const both = said(proj, "approve, and turn plan approval off for the rest of this work");
    approveRequirements(proj, both);
    expect(["run-stage", "load-steering"]).toContain(next(proj).kind ?? "");
    planWritten(proj);
    expect(planApprovalOff(proj, both).rc).not.toBe(0);
    const asked = planQuestion(proj);
    expect(asked.plan_approval?.note).toBe(locked);
    expect(asked.numbered_prose_question).not.toContain(LINE);
    said(proj, "why is that?");
    expect(planQuestion(proj).plan_approval?.note).toBeUndefined();
  });
});
