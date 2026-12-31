// covers: function:ANSWER_SOURCE_ON_INSTRUCTION, cli:aidlc-state(approve,gate-start), cli:aidlc-orchestrate(report), cli:aidlc-log(answer), audit:SUMMARY_CONFIRMATION_RECORDED, function:handleApprove, function:handleGateStart, function:handleAnswer, function:proveMessage, function:pendingSummaryDecision, function:humanActedSinceGate, function:humanTurnState, function:humanActedSinceLastAnswer, function:isAutonomousMode, function:humanPresenceGuardDisabled, audit:GUARD_STOOD_ASIDE, function:humanTurnMintAllowed, function:unattendedHumanPresenceHint, function:checkSummaryConfirmationEvidence, function:readAuditShardEvents, function:SUMMARY_CONFIRMATION_HASH_SCOPE, function:summaryConfirmationGuardDisabled, file:hooks/aidlc-record-human-turn.ts
//
// t188 - human-presence approval gate (ledger-event design).
//
// Mechanism: cli. The subject is the deterministic human-presence guard the
// state tool runs on the approve path (and the log tool on the interview-answer
// path) AFTER the artifact guard and BEFORE any state mutation. It refuses to
// commit a gate unless a real human acted at THIS gate since the last gate
// resolution, where "a human acted" is proven by a HUMAN_TURN event in the audit
// shard (the state machine's own append-only ledger). The guard reads the
// per-clone audit shard the resolved pd points at, so this is a PROCESS boundary
// exercised by spawning the real dist tools (spawnSync(BUN, [STATE|LOG, ...])).
//
// The ledger contract (no marker file, no turn counter, no consumed flag):
//   - a real human prompt appends a HUMAN_TURN event (the per-harness mint hook).
//   - the gate allows iff a HUMAN_TURN appears AFTER the last gate resolution
//     (GATE_APPROVED / GATE_REJECTED / QUESTION_ANSWERED) IN LEDGER APPEND ORDER.
//   - cascade-safety + freshness both fall out of order: a second gate
//     auto-cascaded in the same human turn opens AFTER the GATE_APPROVED that just
//     committed (so no HUMAN_TURN follows it -> refused); a stale human turn
//     precedes the last resolution (-> refused).
//   - `aidlc-log answer` for a stage already at [?] is a successful no-op WHEN
//     a human acted and no unresolved DECISION_RECORDED follows the gate-open:
//     approval choices are report-owned and must not emit QUESTION_ANSWERED,
//     which would consume the HUMAN_TURN before the following approve. With NO
//     human turn the same call REFUSES (so a fabricated `answer && report
//     rejected` chain breaks at the answer). A pending non-gate decision makes
//     the answer record normally, regardless of its wording.
//   - fail-open when the ledger has NO events at all (presence not tracked yet).
//
// CRITICAL test-harness note: run-tests.ts sets AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1
// for the whole suite (so the ~81 approve/advance tests keep passing). This test
// re-enables enforcement by DELETING that var from the spawned tool's env -
// otherwise it would be testing the bypass, not the guard. It KEEPS
// AIDLC_SKIP_ARTIFACT_GUARD=1 set, because the artifact guard is a separate
// chokepoint these bare fixtures do not satisfy; this test isolates the presence
// guard.
//
// Source under test (dist/claude/.claude/tools/):
//   aidlc-state.ts handleApprove (presence check, then GATE_APPROVED is the next
//     gate's freshness boundary - no separate consume step),
//   aidlc-log.ts handleAnswer (the interview-path twin),
//   aidlc-audit.ts append (records the HUMAN_TURN event the mint hook emits).

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import {
  AIDLC_SRC,
  REPO_ROOT,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  auditBlockField,
  checkSummaryConfirmationEvidence,
  findStageBySlug,
  hooksHealthDir,
  personsWordsText,
  readAllAuditShards,
  readAuditShardEvents,
  writeSessionPidEntry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { readMessage, saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const KIRO_IDE_STATE = join(REPO_ROOT, "dist", "kiro-ide", ".kiro", "tools", "aidlc-state.ts");
const KIRO_CLI_STATE = join(REPO_ROOT, "dist", "kiro", ".kiro", "tools", "aidlc-state.ts");
// The Kiro CLI (V2) tree's ways back on Kiro CLI's v3 engine, with this copy
// tree's own command in the switch to Kiro.
const KIRO_V3_WAYS_BACK =
  "type /upgrade-agent and choose the workspace agents, then quit Kiro and start `kiro-cli --v3` again in this folder; " +
  `or, to switch this project to Kiro, quit Kiro, run \`${withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config --harness kiro")}\` in a terminal in ` +
  "this folder and, once it has finished, start `kiro-cli --v3`; or quit Kiro and start it again in this folder with: " +
  "kiro-cli --v2 --agent aidlc (Kiro CLI 2.21.4 or later; for an older one, see the AI-DLC Kiro CLI guide)";
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const MINT_HOOK = join(AIDLC_SRC, "tools", "aidlc.ts");
const MID_IDEATION = "state-mid-ideation.md"; // Current Stage: feasibility

// Drive a state subcommand with the PRESENCE guard ENABLED (clear the suite's
// presence-bypass var) but the ARTIFACT guard still bypassed (a separate
// chokepoint these bare fixtures don't satisfy). Returns exit code + output.
function guarded(
  proj: string,
  args: string[],
  unattended = false,
  state = STATE,
  host: NodeJS.ProcessEnv = {},
): { rc: number; out: string } {
  const env = { ...process.env };
  // The host the agent's shell is in is the case's own, never the runner's,
  // and so is the chat it names.
  delete env.VSCODE_IPC_HOOK;
  delete env.VSCODE_PID;
  delete env.TERM_PROGRAM;
  for (const hostChat of ["CLAUDE_PID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "KIRO_SESSION_ID"]) {
    delete env[hostChat];
  }
  Object.assign(env, host);
  env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
  env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS = "1";
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  if (unattended) env.AIDLC_UNATTENDED = "1";
  else delete env.AIDLC_UNATTENDED;
  const r = spawnSync(BUN, [state, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// Drive an aidlc-log subcommand with the same guard posture.
function guardedLog(
  proj: string,
  args: string[],
  unattended = false,
): { rc: number; out: string } {
  const env = { ...process.env };
  env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  if (unattended) env.AIDLC_UNATTENDED = "1";
  else delete env.AIDLC_UNATTENDED;
  const r = spawnSync(BUN, [LOG, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// Drive the public report surface with the same guard posture. NOTE the
// contract difference from `guarded`: when aidlc-state.ts refuses the
// transition, orchestrate relays the refusal as a DIRECTIVE on stdout and exits
// 0 (a decision the person has not made is the agent's next step, a `print`;
// anything else an `error`). Only a malformed directive exits non-zero, so
// refusal assertions must read the directive, not the rc.
function guardedReport(proj: string, args: string[]): { rc: number; out: string } {
  const env = { ...process.env };
  env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  const r = spawnSync(BUN, [ORCHESTRATE, "report", ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// Record a HUMAN_TURN event via the real audit-append CLI (exactly what the
// per-harness mint hook does on a real human prompt). This appends to the
// active-intent shard the gate later reads, in real ledger order.
function recordHumanTurn(proj: string): void {
  appendAuditEntry("HUMAN_TURN", {}, proj);
}

// Record a typed reply as the hook does: the message record with the person's
// words, and the HUMAN_TURN row naming it. Returns the message id.
function recordTypedReply(proj: string, words: string): string {
  const stored = saveMessage(proj, {
    session: null, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: words, picker: null,
    words, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
  });
  appendAuditEntry("HUMAN_TURN", { "Message Id": stored.id }, proj);
  return stored.id;
}

// Leave a hook heartbeat where hook liveness reads it, as the post-shell hook
// does after every shell command in a workflow.
function writeHeartbeat(proj: string, timestampMs: number): void {
  const health = join(seededRecordDir(proj), ".aidlc-engine", "hooks-health");
  mkdirSync(health, { recursive: true });
  writeFileSync(
    join(health, "rebuild-stage-graph.last"),
    new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    "utf-8",
  );
}

// Stamp the human-turn marker, as the prompt hook does on each prompt it handles.
function stampPrompt(proj: string, timestampMs: number): void {
  const engine = join(seededRecordDir(proj), ".aidlc-engine");
  mkdirSync(engine, { recursive: true });
  writeFileSync(
    join(engine, "human-turn"),
    `${new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z")}\n`,
    "utf-8",
  );
}

function field(proj: string, name: string): string {
  return guarded(proj, ["get", name]).out.trim();
}

// Count audit blocks with `**Event**: <ev>` in the merged shard buffer.
function eventCount(proj: string, ev: string): number {
  const body = readAllAuditShards(proj);
  return body
    .split("\n")
    .filter((l) => l === `**Event**: ${ev}`).length;
}

function summaryEvidence(
  project: string,
  stage: NonNullable<ReturnType<typeof findStageBySlug>>,
) {
  const previous = process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
  delete process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
  try {
    return checkSummaryConfirmationEvidence(project, stage, {
      stateContent: readFileSync(seededStateFile(project), "utf-8"),
    });
  } finally {
    if (previous === undefined) {
      delete process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
    } else {
      process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD = previous;
    }
  }
}

// Append the autonomy field to the seeded state file (the mid-ideation fixture
// carries no Construction Autonomy Mode field, and setField is a no-op for an
// absent field, so write the field line directly - isAutonomousMode reads
// getField(content, "Construction Autonomy Mode")?.trim() === "autonomous").
function setAutonomous(proj: string): void {
  const sf = seededStateFile(proj);
  const content = readFileSync(sf, "utf-8");
  const next = content.includes("**Construction Autonomy Mode**:")
    ? content.replace(
        /- \*\*Construction Autonomy Mode\*\*:[^\n]*/,
        "- **Construction Autonomy Mode**: autonomous",
      )
    : `${content}\n- **Construction Autonomy Mode**: autonomous\n`;
  writeFileSync(sf, next, "utf-8");
}

function summaryQuestions(proj: string, answer = ""): string {
  const path = join(
    seededRecordDir(proj),
    "ideation",
    "feasibility",
    "feasibility-questions.md",
  );
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    [
      "# Feasibility Questions",
      "",
      "## Consolidated Summary Confirmation",
      "",
      "- Looks correct",
      "- Request changes",
      "",
      `[Answer]: ${answer}`,
      "",
    ].join("\n"),
  );
  return path;
}

let proj: string;

describe("t188: human-presence approval gate (ledger-event design)", () => {
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, MID_IDEATION); // Current Stage: feasibility
  });

  afterEach(() => cleanupTestProject(proj));

  // --- Scenario A: FABRICATION (no human turn) -------------------------------
  //
  // Gate open (slug awaiting-approval, STAGE_AWAITING_APPROVAL recorded), the
  // ledger HAS events (presence tracking active) but NO HUMAN_TURN at all - a
  // model under autopilot fabricating an approval. The gate must REFUSE and emit
  // no GATE_APPROVED.
  test("A: approve REFUSES when the ledger has events but no HUMAN_TURN", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]); // STAGE_AWAITING_APPROVAL recorded (ledger non-empty)
    const r = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("Cannot approve");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    // State untouched: the stage is NOT marked completed.
    expect(field(proj, "Current Stage")).toBe(slug);
  });

  // A refusal for a reply that was not recorded never asks the person to answer
  // again. Claude's tools (its shipped hookActivation) give the agent's own
  // step and the one line to show; the Kiro IDE tree's give the words to relay
  // with the step doctor names for the person's own tool: Kiro IDE's alone
  // inside Kiro IDE, Kiro CLI's and an ACP client's elsewhere, and nothing
  // about how AI-DLC works.
  test("A2: Claude's refusal gives its own step, the Kiro IDE tree's gives the person's own tool's step, and neither asks again", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    // Claude Code's own step needs the settings file an install has, with
    // AI-DLC's hooks in it; without them the step is its repair (t-hooks-off-step).
    mkdirSync(join(proj, ".claude"), { recursive: true });
    writeFileSync(join(proj, ".claude", "settings.json"), readFileSync(join(AIDLC_SRC, "settings.json"), "utf-8"));
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    const claude = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(claude.rc).not.toBe(0);
    expect(claude.out).toContain("do not ask them to answer again");
    expect(claude.out).toContain(
      "Choose Yes when Claude Code asks to change this project's settings, then answer the question below.",
    );
    expect(claude.out).not.toContain("reply again");
    expect(claude.out).not.toContain("Reload Window");
    // No hook has run in this record: the Kiro IDE tree's refusal carries the
    // step the agent shows, for the Kiro tool its command runs in (#2167,
    // measured on Kiro IDE 1.2.37, where an agent given both lines showed the wrong one).
    const neverIn = (host: NodeJS.ProcessEnv): string => {
      const r = guarded(proj, ["approve", slug, "--user-input", "Approve"], false, KIRO_IDE_STATE, host);
      expect(r.rc).not.toBe(0);
      const refusal = JSON.parse(r.out).error as string;
      expect(refusal).toContain("do not ask them to answer again");
      return refusal;
    };
    const neverInIde = neverIn({ TERM_PROGRAM: "kiro", KIRO_SESSION_ID: "sess_test" });
    expect(neverInIde).toContain('Show the person this line: "In Kiro IDE, trust this folder:');
    expect(neverInIde).toContain("Then run Developer: Reload Window");
    expect(neverInIde).not.toContain("Kiro CLI");
    const neverElsewhere = neverIn({});
    expect(neverElsewhere).toContain('Show the person this line: "In Kiro CLI, quit Kiro');
    expect(neverElsewhere).not.toContain("Reload Window");
    // Kiro CLI started from VS Code's terminal carries VS Code's VSCODE_ variables: not Kiro IDE.
    expect(neverIn({ TERM_PROGRAM: "vscode", VSCODE_PID: "4242" })).toBe(neverElsewhere);
    // A hook has run here, so the replies below were missed, not unrecordable.
    // Its heartbeat is old by the clock: a fresh one would mean the person has
    // not answered yet (the agent asked in this same turn), not a missed reply.
    mkdirSync(hooksHealthDir(proj), { recursive: true });
    writeFileSync(join(hooksHealthDir(proj), "record-human-turn.last"), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const refusalIn = (host: NodeJS.ProcessEnv): string => {
      const r = guarded(proj, ["approve", slug, "--user-input", "Approve"], false, KIRO_IDE_STATE, host);
      expect(r.rc).not.toBe(0);
      const refusal = JSON.parse(r.out).error as string;
      expect(refusal).toContain(
        "If the person already replied, that reply was not recorded. Do not ask them to answer again now.",
      );
      expect(refusal).not.toContain("hooks");
      expect(refusal).not.toContain("agent picker");
      expect(refusal).not.toContain("clientCapabilities");
      return refusal;
    };
    const ideStep =
      'Tell them exactly this, with nothing about why: "Your answer was not recorded, so you may be asked for it again. In Kiro IDE, trust this folder: choose Trust Folder & Continue when Kiro asks whether you trust it, or select Manage on the Restricted Mode banner, then Trust. Then run Developer: Reload Window from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), and say carry on."';
    // The agent's own commands in Kiro IDE carry TERM_PROGRAM=kiro and neither VSCODE_ variable: only Kiro IDE's
    // hooks get those (measured live on Kiro IDE 1.2.37, #2167), and this refusal comes from the agent's command.
    const agentShell = { TERM_PROGRAM: "kiro", KIRO_SESSION_ID: "sess_test", VSCODE_GIT_ASKPASS_NODE: "C:\\Kiro\\Kiro.exe" };
    for (const host of [{ VSCODE_IPC_HOOK: "/tmp/vscode-ipc.sock" }, { VSCODE_PID: "4242" }, agentShell, { TERM_PROGRAM: "Kiro" }]) {
      const inIde = refusalIn(host);
      expect(inIde).toContain(ideStep);
      expect(inIde).not.toContain("Kiro CLI");
      expect(inIde).not.toContain("ACP");
    }
    // Kiro CLI v3 and an ACP client on this tree set neither.
    const elsewhere = refusalIn({});
    // Another editor's terminal is not Kiro IDE.
    expect(refusalIn({ TERM_PROGRAM: "vscode" })).toBe(elsewhere);
    // Kiro CLI started from VS Code's terminal: VS Code's own VSCODE_ variables do not make it Kiro IDE.
    expect(refusalIn({ TERM_PROGRAM: "vscode", VSCODE_PID: "4242" })).toBe(elsewhere);
    expect(refusalIn({ TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK: "/tmp/vscode-ipc.sock" })).toBe(elsewhere);
    expect(elsewhere).toContain(
      'Tell them exactly this, with nothing about why, then only the line below for the tool they are in: "Your answer was not recorded, so you may be asked for it again." In Kiro CLI, quit Kiro and start `kiro-cli --v3` again in this folder (if Kiro asks whether you trust this workspace and you know what is in this folder, choose \'Trust, continue\'). If you drive Kiro from an ACP client, the AI-DLC guide for Kiro names what that client must send.',
    );
    expect(elsewhere).not.toContain("Reload Window");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    expect(field(proj, "Current Stage")).toBe(slug);
  });

  // The kiro tree's hooks run with its aidlc agent on Kiro CLI's v2 engine,
  // or on v3 once Kiro has upgraded its agent files. The agent cannot see
  // Kiro's needs-upgrading line (Kiro CLI 3.1.0 shows it only on its start
  // screen), so it shows the person one line with both steps, keyed to
  // whether aidlc is in /agent's list.
  test("A3: on Kiro CLI the refusal gives the agent and engine lines, and asks for nothing again", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    const r = guarded(proj, ["approve", slug, "--user-input", "Approve"], false, KIRO_CLI_STATE);
    expect(r.rc).not.toBe(0);
    const refusal = JSON.parse(r.out).error as string;
    expect(refusal).toContain("no new human reply");
    expect(refusal).toContain("do not ask them to answer again");
    // aidlc missing from /agent's list is v3 with the agent files not upgraded:
    // Kiro's own upgrade and a start on v3, the switch to Kiro in the install's
    // own command, or a start on v2.
    expect(refusal).toContain(
      `"Type /agent and pick aidlc, then carry on. If aidlc is not in that list, ${KIRO_V3_WAYS_BACK}, ` +
        'and type /aidlc there to carry on."',
    );
    expect(refusal).not.toContain("Otherwise show");
    expect(refusal).not.toContain("reply again");
    expect(refusal).not.toContain("ACP");
    expect(refusal).not.toContain("Reload Window");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    expect(field(proj, "Current Stage")).toBe(slug);
  });

  // With fresh hook activity the hooks run, so the refusal never sends the
  // person after a setting that is already right: an earlier turn was spent,
  // the prompt hook stamped its marker, and another hook left a heartbeat
  // seconds ago. It says what happened to a reply they sent and where to look,
  // and still never asks them to answer again. (Kiro CLI's line names its agent
  // picker for a reply typed to another agent: that is not the hooks-off step.)
  test("A4: with fresh hook activity the refusal gives no hooks-off step", () => {
    const first = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${first}=in-progress`]);
    guarded(proj, ["gate-start", first]);
    recordHumanTurn(proj);
    expect(guarded(proj, ["approve", first, "--user-input", "Approve"]).rc).toBe(0);
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    stampPrompt(proj, Date.now());
    writeHeartbeat(proj, Date.now());
    for (const [state, steps] of [
      [KIRO_CLI_STATE, "If the person already replied, that reply was not recorded for this question."],
      [KIRO_IDE_STATE, "If the person already replied, that reply was not recorded. Do not ask them to answer again now."],
    ] as const) {
      const r = guarded(proj, ["approve", slug, "--user-input", "Approve"], false, state);
      expect(r.rc).not.toBe(0);
      const refusal = JSON.parse(r.out).error as string;
      expect(refusal).toContain(steps);
      expect(refusal).not.toContain("Type /agent and pick aidlc, then carry on.");
      expect(refusal).not.toContain("answer again;");
    }
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    expect(field(proj, "Current Stage")).toBe(slug);
  });

  // A live Kiro CLI run turned "doctor shows whether AI-DLC's hooks run here"
  // into talk of hooks, then offered to switch human presence off machine-wide.
  // The refusal gives the person's step in fixed words, and the agent never
  // offers to turn a check off for them. In Kiro CLI, with its hooks running, a
  // reply goes unrecorded when it was typed to another agent (a live run), so
  // the step is to pick aidlc and give it once more, or, when Kiro says the
  // agent needs upgrading for its v3 engine, one of the ways back from there.
  test("A5: a reply that was not recorded gets only the person's step, never hooks or a check to turn off", () => {
    const first = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${first}=in-progress`]);
    guarded(proj, ["gate-start", first]);
    recordHumanTurn(proj);
    expect(guarded(proj, ["approve", first, "--user-input", "Approve"]).rc).toBe(0);
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    stampPrompt(proj, Date.now());
    writeHeartbeat(proj, Date.now());
    for (const [state, line] of [
      [STATE, `"Your answer didn't reach AI-DLC. Please give it once more. If it happens again, type /aidlc --doctor."`],
      [KIRO_CLI_STATE, `"Your answer didn't reach AI-DLC. Type /agent and pick aidlc, then give it once more.`],
      [KIRO_IDE_STATE, `"Your answer was not recorded, so you may be asked for it again.`],
    ] as const) {
      const r = guarded(proj, ["approve", slug, "--user-input", "Approve"], false, state);
      expect(r.rc).not.toBe(0);
      const refusal = JSON.parse(r.out).error as string;
      expect(refusal).toContain(line);
      expect(refusal).toContain("Never offer to turn a check off for them.");
      expect(refusal).not.toMatch(/hook/i);
      expect(refusal).not.toContain("AIDLC_SKIP");
      // On Kiro CLI's v3 engine with the agent files not upgraded, picking
      // aidlc again never brings the shipped hooks back, even after an earlier
      // v2 session left a heartbeat (AIDA #2042 F1): aidlc is then missing from
      // /agent's list, and the same line gives the ways back from v3.
      if (state === KIRO_CLI_STATE) {
        expect(refusal).toContain(
          `then give it once more. If aidlc is not in that list, ${KIRO_V3_WAYS_BACK}, and give it there."`,
        );
      }
    }
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
  });

  // --- Scenario B: LEGIT (human turn after gate-open) ------------------------
  //
  // The realistic flow: the agent opens the gate and shows it, the person
  // replies (HUMAN_TURN), the agent approves. A HUMAN_TURN exists after the
  // last resolution (none yet) and after the gate was shown -> approve COMMITS,
  // exactly one GATE_APPROVED.
  test("B: approve COMMITS when a HUMAN_TURN was recorded this turn", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]); // agent opens and shows the gate
    recordHumanTurn(proj); // the human replied
    const r = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(r.rc, r.out).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    // Auto-advanced off feasibility.
    expect(field(proj, "Current Stage")).not.toBe(slug);
  });

  // The picker returns the "(Recommended)" decorator added to the choice label;
  // the receipt keeps the agent's report as it passed it.
  test("B2: approve COMMITS when the reply carries the (Recommended) decorator", () => {
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    recordHumanTurn(proj);
    const r = guarded(proj, [
      "approve",
      slug,
      "--user-input",
      "Approve (Recommended)",
    ]);
    expect(r.rc, r.out).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    expect(
      readAuditShardEvents(proj).find((row) => row.event === "GATE_APPROVED")?.block,
    ).toContain("**User Input**: Approve (Recommended)\n");
    expect(field(proj, "Current Stage")).not.toBe(slug);
  });

  // The agent reports the approval it read from the person's reply; the
  // receipt records it as passed, whatever the revision count.
  test.each([2, 3])(
    "decorated Accept as-is is recorded as the agent passed it at count %i",
    (revisionCount) => {
      const slug = field(proj, "Current Stage");
      // This stage's earlier change requests, as the reject path records them.
      for (let i = 0; i < revisionCount; i++) {
        appendAuditEntry("GATE_REJECTED", { Stage: slug, Feedback: `change ${i + 1}` }, proj);
      }
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);
      const report = guardedReport(proj, ["--stage", slug, "--result", "approved", "--user-input", "Accept as-is (Recommended)"]);
      expect(report.rc, report.out).toBe(0);
      expect(report.out).toContain('"kind":"done"');
      expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
      expect(readAuditShardEvents(proj).find((row) => row.event === "GATE_APPROVED")?.block)
        .toContain("**User Input**: Accept as-is (Recommended)\n");
      expect(field(proj, "Current Stage")).not.toBe(slug);
    },
  );

  test.each(["(Recommended)", "Approve (Recommended) extra"])(
    "the agent's reported approval records as it passes it: %s",
    (reply) => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);
      const direct = guarded(proj, ["approve", slug, "--user-input", reply]);
      expect(direct.rc, direct.out).toBe(0);
      expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
      expect(readAuditShardEvents(proj).find((row) => row.event === "GATE_APPROVED")?.block)
        .toContain(`**User Input**: ${reply}\n`);
    },
  );

  // A conductor that reports a gated stage complete before asking its approval
  // question gets the question opened for the person, not an error; nothing is
  // approved until they answer.
  test.each(["completed", "complete", "done"])(
    "report --result %s with no reply on an in-progress gated stage opens its approval question",
    (result) => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      const report = guardedReport(proj, ["--stage", slug, "--result", result]);
      expect(report.rc, report.out).toBe(0);
      const directive = JSON.parse(report.out);
      expect(directive.kind, report.out).toBe("print");
      expect(directive.message).toContain(`"${slug}" has not asked for approval yet`);
      expect(directive.message).not.toContain("Recorded");
      expect(directive.message).toContain("nothing is approved until they answer");
      expect(eventCount(proj, "STAGE_AWAITING_APPROVAL")).toBe(1);
      expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${slug}`);
      expect(field(proj, "Current Stage")).toBe(slug);
    },
  );

  // A stop is the person's to make. On a host whose hooks can miss a reply,
  // a park under autonomous Construction is theirs even with no reply on
  // record; on other hosts, and in an unattended run, the run keeps moving.
  test("a park under autonomous Construction with no reply on record parks on a missed-reply host only", () => {
    const sf = seededStateFile(proj);
    writeFileSync(sf, readFileSync(sf, "utf-8").replace(
      "## Runtime State", "## Runtime State\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    appendAuditEntry("QUESTION_ANSWERED", { Stage: field(proj, "Current Stage"), Details: "an earlier answer" }, proj);
    const claude = guarded(proj, ["park", "--person-asked"]);
    expect(claude.rc).not.toBe(0);
    expect(claude.out).toContain("no reply from the person is on record");
    expect(claude.out).not.toContain("unattended autonomous run");
    expect(guarded(proj, ["park", "--person-asked"], true, KIRO_CLI_STATE).rc).not.toBe(0);
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    // The agent's own park there is not theirs either: the run goes on.
    const own = guarded(proj, ["park"], false, KIRO_CLI_STATE);
    expect(own.rc).not.toBe(0);
    expect(own.out).toContain("Construction Autonomy Mode is autonomous, as the person chose");
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    const kiro = guarded(proj, ["park", "--person-asked"], false, KIRO_CLI_STATE);
    expect(kiro.rc, kiro.out).toBe(0);
    expect(kiro.out).toContain("this host can miss one");
    expect(readFileSync(sf, "utf-8")).toContain("- **Parked By**: person");
  });

  // Live on Claude Code with the hooks switched off in a new chat after the
  // person chose "Continue automatically" in an earlier one: their "let's stop
  // here for today" was refused in the engine's words and the build went on.
  // A chat none of whose messages reached the record could not have had its
  // stop recorded, so the stop is theirs with the note, and their choice stays.
  // A chat the hooks did record keeps the guard, and so does a chat the engine
  // cannot name (Cursor, opencode or Copilot with every hook off).
  describe("a stop in a chat whose messages never reached the record", () => {
    const CHAT = "01995000-7a11-7000-8000-00000000e877";
    const GRANT_CHAT = "01995000-7a11-7000-8000-00000000e878";
    const NO_HOST_CHAT = { CLAUDE_PID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", KIRO_SESSION_ID: "" };
    const claudeChat = { ...NO_HOST_CHAT, CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CHAT };
    const codexChat = { ...NO_HOST_CHAT, CODEX_THREAD_ID: CHAT };
    const CODEX_STATE = join(REPO_ROOT, "dist", "codex", ".codex", "tools", "aidlc-state.ts");

    // "Continue automatically", granted with the message of `session` (none: a
    // row from before rows named their chat).
    function grantedFrom(session: string | null): string {
      const sf = seededStateFile(proj);
      writeFileSync(sf, readFileSync(sf, "utf-8").replace(
        "## Runtime State", "## Runtime State\n- **Construction Autonomy Mode**: autonomous",
      ), "utf-8");
      appendAuditEntry("HUMAN_TURN", session === null ? {} : { Session: session }, proj);
      appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, proj);
      return sf;
    }

    test.each([
      ["Claude Code", STATE, claudeChat],
      ["Codex", CODEX_STATE, codexChat],
    ])("on %s the stop parks as theirs and Continue automatically stays", (_host, tool, host) => {
      const sf = grantedFrom(GRANT_CHAT);
      const park = guarded(proj, ["park", "--person-asked"], false, tool, host);
      expect(park.rc, park.out).toBe(0);
      expect(park.out).toContain("none of this chat's messages reached the record");
      expect(park.out).not.toContain("this host can miss one");
      const state = readFileSync(sf, "utf-8");
      expect(state).toContain("- **Parked By**: person");
      expect(state).toContain("- **Construction Autonomy Mode**: autonomous");
    });

    // Cursor's chat whose prompt hook never runs while its session-start hook
    // does: the engine names the chat from the session-start hook's own map.
    test("a chat named by the session-start hook's map parks as theirs too", () => {
      const sf = grantedFrom(GRANT_CHAT);
      writeSessionPidEntry(proj, process.pid, CHAT);
      const park = guarded(proj, ["park", "--person-asked"], false, STATE, NO_HOST_CHAT);
      expect(park.rc, park.out).toBe(0);
      expect(park.out).toContain("none of this chat's messages reached the record");
      expect(readFileSync(sf, "utf-8")).toContain("- **Parked By**: person");
    });

    test("the engine's park returns the paused step", () => {
      const sf = grantedFrom(GRANT_CHAT);
      const env: NodeJS.ProcessEnv = { ...process.env, ...claudeChat, AIDLC_SKIP_ARTIFACT_GUARD: "1" };
      delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
      delete env.AIDLC_UNATTENDED;
      const r = spawnSync(BUN, [ORCHESTRATE, "park", "--person-asked", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env,
      });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
      expect(JSON.parse(r.stdout).kind, r.stdout).toBe("parked");
      expect(readFileSync(sf, "utf-8")).toContain("- **Parked By**: person");
    });

    test.each([
      ["the grant came from this chat", CHAT, claudeChat],
      ["a row names no chat", null, claudeChat],
      ["the engine cannot name the chat", GRANT_CHAT, NO_HOST_CHAT],
    ])("the guard holds when %s", (_case, session, host) => {
      const sf = grantedFrom(session);
      const park = guarded(proj, ["park", "--person-asked"], false, STATE, host);
      expect(park.rc).not.toBe(0);
      expect(park.out).toContain("no reply from the person is on record");
      expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    });
  });

  // An unattended run never parks itself, whatever the ledger holds, and an
  // empty ledger is no reply from the person.
  test("an autonomous park needs a recorded reply in an attended session", () => {
    const sf = seededStateFile(proj);
    writeFileSync(sf, readFileSync(sf, "utf-8").replace(
      "## Runtime State", "## Runtime State\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    // Empty ledger: no reply on record, so the run keeps moving.
    const empty = guarded(proj, ["park", "--person-asked"]);
    expect(empty.rc, empty.out).not.toBe(0);
    expect(empty.out).toContain("no reply from the person is on record");
    // It names the step that lets a stop through when the person's word is
    // not on record, and that step is accepted.
    expect(empty.out).toContain("set-autonomy --mode gated");
    // A reply on record, but the driver declared the run unattended.
    recordHumanTurn(proj);
    for (const tool of [STATE, KIRO_CLI_STATE]) {
      expect(guarded(proj, ["park", "--person-asked"], true, tool).rc).not.toBe(0);
    }
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    // The same reply in an attended session is the person's stop.
    const attended = guarded(proj, ["park", "--person-asked"]);
    expect(attended.rc, attended.out).toBe(0);
    expect(readFileSync(sf, "utf-8")).toContain("- **Parked By**: person");
  });

  test("the step a refused autonomous park names is accepted, and the park then goes through", () => {
    const sf = seededStateFile(proj);
    writeFileSync(sf, readFileSync(sf, "utf-8").replace(
      "## Runtime State", "## Runtime State\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    expect(guarded(proj, ["park", "--person-asked"]).rc).not.toBe(0);
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const gated = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-bolt.ts"), "set-autonomy", "--mode", "gated", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(gated.status, `${gated.stdout}${gated.stderr}`).toBe(0);
    const parked = guarded(proj, ["park", "--person-asked"]);
    expect(parked.rc, parked.out).toBe(0);
    expect(readFileSync(sf, "utf-8")).toContain("- **Parked**:");
  });

  // One owner for every caller: with AIDLC_UNATTENDED=1 an autonomous run
  // never parks itself, whatever the caller passes, so nobody is left to
  // resume it.
  test("an unattended autonomous run never parks through park, report --park, or the Plan Approval answer's park", () => {
    const sf = seededStateFile(proj);
    writeFileSync(sf, readFileSync(sf, "utf-8").replace(
      "## Runtime State", "## Runtime State\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    recordHumanTurn(proj);
    // 1. `state park`.
    const park = guarded(proj, ["park", "--person-asked"], true);
    expect(park.rc).not.toBe(0);
    expect(park.out).toContain("AIDLC_UNATTENDED=1 is set");
    // 2. `orchestrate report --park` at a gate the person answered.
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    recordHumanTurn(proj);
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_UNATTENDED: "1" };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const report = spawnSync(BUN, [
      ORCHESTRATE, "report", "--stage", slug, "--result", "approved", "--user-input", "Approve", "--park",
      "--project-dir", proj,
    ], { env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(`${report.stdout}`).not.toContain('"kind":"parked"');
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    // 3. The Plan Approval answer's park passes attended: true; the owner still refuses.
    const inProcess = spawnSync(BUN, ["-e", `
      const { parkWorkflow } = await import(${JSON.stringify(STATE)});
      try { parkWorkflow(${JSON.stringify(proj)}, { attended: true }); console.log("parked"); }
      catch (e) { console.log("refused: " + (e instanceof Error ? e.message : String(e))); }
    `], { env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(`${inProcess.stdout}${inProcess.stderr}`).not.toContain("parked\n");
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
  });

  test("an approval that names no choice records nothing, even after the person replied", () => {
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    recordHumanTurn(proj);
    const direct = guarded(proj, ["approve", slug]);
    expect(direct.rc).not.toBe(0);
    expect(direct.out).toContain("no choice was passed");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
  });

  // --- Scenario H: persisted per-work switches cannot lower the key holder ---
  test("H: a persisted human-presence Guards Off entry is ignored", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    const sf = seededStateFile(proj);
    writeFileSync(
      sf,
      `${readFileSync(sf, "utf-8").trimEnd()}\n- **Guards Off**: human-presence (set by you)\n`,
      "utf-8",
    );
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]); // ledger non-empty, still no HUMAN_TURN
    const rowsBefore = eventCount(proj, "GUARD_STOOD_ASIDE");
    const before = readFileSync(sf, "utf-8");
    const r = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(r.rc, r.out).not.toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    expect(r.out).toContain("If the person already replied, that reply was not recorded");
    expect(r.out).toContain("do not ask them to answer again");
    expect(r.out).not.toContain("guard.human-presence");
    expect(r.out).not.toContain("Continuing past the human-presence check");
    expect(eventCount(proj, "GUARD_STOOD_ASIDE")).toBe(rowsBefore);
    expect(readFileSync(sf, "utf-8")).toBe(before);
  });

  test("H: the human-presence config switch refuses without changing state or fences", () => {
    const beforeState = readFileSync(seededStateFile(proj), "utf-8");
    const r = spawnSync(BUN, [
      join(AIDLC_SRC, "tools", "aidlc-utility.ts"),
      "config-change", "--guard.human-presence", "off", "--project-dir", proj,
    ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: process.env });
    expect(r.status, r.stderr).toBe(1);
    expect(JSON.parse(r.stderr)).toEqual({
      error: "Human presence cannot be switched off: it is how AIDLC knows an approval or an answer came from a real person, so reply in the chat yourself. For a supervised session where nobody can reply, launch the CLI with AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1 set.",
    });
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(beforeState);
    expect(eventCount(proj, "GUARD_DISABLED")).toBe(0);
    expect(eventCount(proj, "GUARD_RESTORED")).toBe(0);
    expect(eventCount(proj, "GUARD_STOOD_ASIDE")).toBe(0);
  });

  // --- Scenario I: the machine-wide variable is the SILENT layer ------------
  //
  // AIDLC_SKIP_HUMAN_PRESENCE_GUARD is set once by whoever runs the machine
  // (this suite sets it globally); no person chose it at this gate, so a row per
  // invocation would record nothing anyone decided. It commits, and says nothing.
  test("I: the environment variable commits without a stand-aside line or row", () => {
    const slug = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    const env = { ...process.env };
    env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
    env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS = "1";
    env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD = "1";
    delete env.AIDLC_UNATTENDED;
    const r = spawnSync(
      BUN,
      [STATE, "approve", slug, "--user-input", "Approve", "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    expect(r.status, out).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    expect(out).not.toContain("Continuing past the human-presence check");
    expect(eventCount(proj, "GUARD_STOOD_ASIDE")).toBe(0);
  });

  // --- Scenario C: CASCADE (load-bearing) ------------------------------------
  //
  // One HUMAN_TURN, two sequential gates in the SAME human turn. The first
  // approve commits (and emits GATE_APPROVED, the freshness boundary). When the
  // reentrant advance opens a SECOND gate this turn and the model tries to
  // approve it with NO new HUMAN_TURN, the gate REFUSES - because the last
  // HUMAN_TURN now precedes the first gate's GATE_APPROVED. Proves cascade-safety
  // falls out of ledger order with no consumed flag.
  test("C: a single HUMAN_TURN approves ONE gate; a second gate this turn REFUSES", () => {
    const slug1 = field(proj, "Current Stage"); // feasibility
    guarded(proj, ["checkbox", `${slug1}=in-progress`]);
    guarded(proj, ["gate-start", slug1]);
    recordHumanTurn(proj);

    // First gate this turn: commits.
    const r1 = guarded(proj, ["approve", slug1, "--user-input", "Approve"]);
    expect(r1.rc).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);

    // Second gate, SAME turn (no new HUMAN_TURN): the auto-advanced stage is now
    // Current Stage. Open its gate and try to approve - the last HUMAN_TURN is
    // now before the first GATE_APPROVED, so this refuses.
    const slug2 = field(proj, "Current Stage");
    expect(slug2).not.toBe(slug1);
    guarded(proj, ["checkbox", `${slug2}=in-progress`]);
    guarded(proj, ["gate-start", slug2]);
    const r2 = guarded(proj, ["approve", slug2, "--user-input", "Approve"]);
    expect(r2.rc).not.toBe(0);
    expect(r2.out).toContain("Cannot approve");
    // Still exactly ONE commit across the whole turn.
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    expect(field(proj, "Current Stage")).toBe(slug2);
  });

  // --- Scenario C2: a NEW human turn authorizes the second gate --------------
  test("C2: a fresh HUMAN_TURN after the first commit approves the second gate", () => {
    const slug1 = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug1}=in-progress`]);
    guarded(proj, ["gate-start", slug1]);
    recordHumanTurn(proj);
    expect(guarded(proj, ["approve", slug1, "--user-input", "Approve"]).rc).toBe(0);

    const slug2 = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug2}=in-progress`]);
    guarded(proj, ["gate-start", slug2]);
    recordHumanTurn(proj); // the human acts again
    const r2 = guarded(proj, ["approve", slug2, "--user-input", "Approve"]);
    expect(r2.rc).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(2);
  });

  // --- Scenario C3: one question for several late stage approvals -----------
  //
  // Unit-major with Unit checkpoints off: the gate's question named several
  // stages, so the person's one reply approves each of them. A stage the
  // question did not name still needs its own reply: Scenario C holds for it.
  test("C3: one HUMAN_TURN approves the stages its gate listed, and only those", () => {
    const sep = "\u2014"; // the state file's checkbox separator
    writeFileSync(seededStateFile(proj), `# AI-DLC State Tracking

## Project Information
- **Project**: combined late approval
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: disabled
- **Review Override**: none

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design ${sep} EXECUTE
- [ ] nfr-requirements ${sep} EXECUTE
- [ ] nfr-design ${sep} EXECUTE
- [S] infrastructure-design ${sep} EXECUTE
- [S] code-generation ${sep} EXECUTE
- [ ] build-and-test ${sep} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`);
    // Reviews are off for this work (Review Override: none): the case is about
    // the person's turn only.
    const run = (args: string[]) => {
      const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1" };
      env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS = "1";
      delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
      delete env.AIDLC_UNATTENDED;
      const r = spawnSync(BUN, [STATE, ...args, "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env,
      });
      return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    };
    const listed = ["functional-design", "nfr-requirements", "nfr-design"];
    expect(run(["gate-start", "functional-design", "--approves-together", listed.join(",")]).rc).toBe(0);
    recordHumanTurn(proj);
    expect(run(["approve", "functional-design", "--user-input", "Approve"]).rc).toBe(0);
    for (const slug of listed.slice(1)) {
      expect(field(proj, "Current Stage")).toBe(slug);
      expect(run(["gate-start", slug]).rc).toBe(0);
      const r = run(["approve", slug, "--user-input", "Approve"]);
      expect(r.rc, r.out).toBe(0);
    }
    expect(eventCount(proj, "GATE_APPROVED")).toBe(3);

    // build-and-test was not in the question: the same turn cannot approve it.
    expect(field(proj, "Current Stage")).toBe("build-and-test");
    run(["checkbox", "build-and-test=in-progress"]);
    run(["gate-start", "build-and-test"]);
    const unlisted = run(["approve", "build-and-test", "--user-input", "Approve"]);
    expect(unlisted.rc).not.toBe(0);
    expect(unlisted.out).toContain("no new human reply");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(3);
  });

  // --- Scenario D: AUTONOMY carve-out is Construction-only -------------------
  test("D: a Construction autonomy field does NOT waive an Ideation gate", () => {
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    setAutonomous(proj);
    guarded(proj, ["gate-start", slug]); // ledger non-empty, but no HUMAN_TURN
    const r = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(r.rc).not.toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    expect(field(proj, "Current Stage")).toBe(slug);
  });

  test("D2: an actual autonomous Construction stage may approve without a human turn", () => {
    cleanupTestProject(proj);
    proj = createTestProject();
    seedStateFile(proj, "state-construction-with-worktree.md");
    const statePath = seededStateFile(proj);
    const state = readFileSync(statePath, "utf-8")
      .replace("- [-] code-generation — EXECUTE", "- [-] build-and-test — EXECUTE")
      .replace("- **Current Stage**: code-generation", "- **Current Stage**: build-and-test")
      .replace("- **Next Stage**: build-and-test", "- **Next Stage**: ci-pipeline");
    writeFileSync(statePath, state, "utf-8");
    setAutonomous(proj);

    guarded(proj, ["gate-start", "build-and-test"]);
    const r = guarded(proj, ["approve", "build-and-test", "--user-input", "Approve"]);
    expect(r.rc, r.out).toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
  });

  // --- Scenario D2: unattended driving must not mint presence ----------------
  //
  // The mint hook has no evidence about WHO submitted a prompt: UserPromptSubmit
  // carries no such signal and the hook reads no stdin. That is sound while every
  // prompt comes from a person, but an unattended driver (an overnight runner
  // resuming on a schedule, CI, cron) submits prompts too — so before
  // AIDLC_UNATTENDED existed it minted a fresh, spendable HUMAN_TURN every cycle
  // and "walking away" stopped meaning "no new human turn". Measured on a live
  // detached run: 10 runner-submitted prompts, zero humans, humanActedSinceGate()
  // true.
  //
  // Spawned as a PROCESS (not the exported run()) because the env read is the
  // contract under test, and the flag is set by a parent for the whole child.
  describe("unattended prompt submit (AIDLC_UNATTENDED)", () => {
    // Find the human-turn hook's heartbeat anywhere under the project, so the
    // assertion does not couple to the exact record the cursor resolves to.
    function recordHumanTurnHeartbeatExists(p: string): boolean {
      const stack = [p];
      while (stack.length > 0) {
        const dir = stack.pop() as string;
        let entries: Dirent[];
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          const full = join(dir, e.name);
          if (e.isDirectory()) stack.push(full);
          else if (e.name === "record-human-turn.last" && existsSync(full)) return true;
        }
      }
      return false;
    }

    function fireMintHook(p: string, unattended: boolean): number {
      writeSessionPidEntry(p, process.pid, "01995000-0188-7000-8000-000000000001");
      const env = { ...process.env };
      // The hook derives the project from its OWN path (it ships inside the
      // project), so point the dist copy at the fixture explicitly — the same
      // override a dispatcher uses.
      env.AIDLC_PROJECT_DIR = p;
      if (unattended) env.AIDLC_UNATTENDED = "1";
      else delete env.AIDLC_UNATTENDED;
      const r = spawnSync(BUN, [MINT_HOOK, "engine", "hook", "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env,
        input: JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "01995000-0188-7000-8000-000000000001",
        }),
      });
      return r.status ?? -1;
    }

    test("an unattended prompt mints NO HUMAN_TURN; an attended one still does", () => {
      const before = eventCount(proj, "HUMAN_TURN");

      // Unattended: exits clean (a mint decision must never fail a turn) and
      // leaves the ledger's presence count untouched.
      expect(fireMintHook(proj, true)).toBe(0);
      expect(eventCount(proj, "HUMAN_TURN")).toBe(before);
      // ...but the hook still leaves its heartbeat: a hook that ran and
      // withheld its mint is not one that never ran.
      expect(recordHumanTurnHeartbeatExists(proj)).toBe(true);

      // The flag is the ONLY difference — the same hook, same project, still
      // mints for a person. This is what keeps the test from passing for the
      // wrong reason (a hook that never mints at all).
      expect(fireMintHook(proj, false)).toBe(0);
      expect(eventCount(proj, "HUMAN_TURN")).toBe(before + 1);
    });

    test("a gate REFUSES on a turn minted only by an unattended prompt", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      // The unattended driver submits its prompt...
      expect(fireMintHook(proj, true)).toBe(0);
      guarded(proj, ["gate-start", slug]);
      // ...and the gate still has no human to point at.
      const r = guarded(
        proj,
        ["approve", slug, "--user-input", "Approve"],
        true,
      );
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("Cannot approve");
      expect(r.out).toContain(
        "AIDLC_UNATTENDED=1 is set, so automated prompt submissions cannot count as a human reply",
      );
      expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
      expect(field(proj, "Current Stage")).toBe(slug);
    });
  });

  // --- Scenario E: STALE human turn ------------------------------------------
  //
  // A HUMAN_TURN exists but was already spent on a prior gate (its GATE_APPROVED
  // is AFTER the human turn), then a new gate opens with no fresh turn -> REFUSE.
  test("E: a HUMAN_TURN already spent on a prior gate is STALE -> REFUSE", () => {
    const slug1 = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug1}=in-progress`]);
    guarded(proj, ["gate-start", slug1]);
    recordHumanTurn(proj);
    expect(guarded(proj, ["approve", slug1, "--user-input", "Approve"]).rc).toBe(0); // spends the turn

    // New gate, NO fresh HUMAN_TURN - the prior GATE_APPROVED is after the only turn.
    const slug2 = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug2}=in-progress`]);
    guarded(proj, ["gate-start", slug2]);
    const r = guarded(proj, ["approve", slug2, "--user-input", "Approve"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("Cannot approve");
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    expect(field(proj, "Current Stage")).toBe(slug2);
  });

  // --- Scenario F: fail-open when the ledger has no events -------------------
  //
  // humanActedSinceGate fails OPEN on an empty ledger (a harness/clone whose shard
  // has no events yet) so the gate never bricks before any event is recorded.
  // Asserted directly on the helper: the approve PATH can't reach this state (it
  // requires a gate-start, which itself writes STAGE_AWAITING_APPROVAL), so the
  // empty-ledger fallback is a guarantee of the predicate, exercised here in-process.
  test("F: humanActedSinceGate fails OPEN on an empty ledger", async () => {
    const { humanActedSinceGate } = await import(
      "../../dist/claude/.claude/tools/aidlc-lib.ts"
    );
    // proj here has a seeded state file but no audit shard (no event emitted yet).
    expect(humanActedSinceGate(proj)).toBe(true);
  });

  // --- Scenario G: multi-shard chronological ordering -------------------------
  //
  // readAllAuditShards concatenates per-clone shards in FILENAME order, which is
  // NOT time order (a second shard appears after a re-clone or on another
  // machine). The predicate must order by Timestamp, not buffer position: an OLD
  // resolution living in a lexically-LATER shard must not outrank a fresh
  // HUMAN_TURN in the current shard.
  test("G: an old resolution in a lexically-later shard does not mask a fresh HUMAN_TURN", async () => {
    const { humanActedSinceGate, auditShardDir } = await import(
      "../../dist/claude/.claude/tools/aidlc-lib.ts"
    );
    // Fresh HUMAN_TURN lands in this clone's shard via the real appender.
    recordHumanTurn(proj);
    // Simulate a prior clone's committed shard whose filename sorts AFTER the
    // current shard (zzz- prefix) but whose events are OLDER.
    const dir = auditShardDir(proj);
    if (dir === null) throw new Error("no audit shard dir resolved");
    writeFileSync(
      join(dir, "zzz-oldclone.md"),
      "# AI-DLC Audit Log\n\n## Gate Approved\n**Timestamp**: 2020-01-01T00:00:00Z\n**Event**: GATE_APPROVED\n**Stage**: feasibility\n\n---\n",
      "utf-8",
    );
    expect(humanActedSinceGate(proj)).toBe(true);
  });

  // --- handleAnswer twin (interview path) ------------------------------------
  describe("handleAnswer twin (aidlc-log answer)", () => {
    test("summary confirmation requires a matching prompt and a later human turn", () => {
      const slug = field(proj, "Current Stage");
      const questions = summaryQuestions(proj);
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          slug,
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--decision",
          "Does this all look correct?",
          "--options",
          "Looks correct,Request changes",
        ]).rc,
      ).toBe(0);

      summaryQuestions(proj, "Looks correct");
      const fabricated = guardedLog(
        proj,
        [
          "answer",
          "--stage",
          slug,
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--details",
          "Looks correct",
        ],
        true,
      );
      expect(fabricated.rc).not.toBe(0);
      expect(fabricated.out).toContain("no human reply has arrived");
      expect(fabricated.out).toContain("Unset AIDLC_UNATTENDED");

      recordHumanTurn(proj);
      const confirmed = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--checkpoint",
        "summary-confirmation",
        "--questions-file",
        questions,
        "--details",
        "Looks correct",
      ]);
      expect(confirmed.rc).toBe(0);
      expect(confirmed.out).toContain(
        '"emitted":"SUMMARY_CONFIRMATION_RECORDED"',
      );
      expect(confirmed.out).toContain('"checkpoint":"summary-confirmation"');
      expect(eventCount(proj, "SUMMARY_CONFIRMATION_RECORDED")).toBe(1);
      const audit = readAllAuditShards(proj);
      expect(audit).toContain(
        "**Checkpoint**: Consolidated Summary Confirmation",
      );
      expect(audit).toContain("**Questions SHA-256**:");
      expect(audit).toContain("**Hash Scope**: confirmed-content-v2");
    });

    test("summary confirmation refuses a same-second cross-shard human turn", () => {
      const slug = field(proj, "Current Stage");
      const questions = summaryQuestions(proj, "Looks correct");
      const questionsFile = relative(proj, questions).replaceAll("\\", "/");
      const dir = dirname(seededAuditShard(proj));
      mkdirSync(dir, { recursive: true });
      const timestamp = "2026-08-19T12:00:00Z";
      writeFileSync(
        join(dir, "aaa-prompt.md"),
        [
          "## Decision Recorded",
          `**Timestamp**: ${timestamp}`,
          "**Event**: DECISION_RECORDED",
          `**Stage**: ${slug}`,
          "**Checkpoint**: Consolidated Summary Confirmation",
          `**Questions File**: ${questionsFile}`,
          "",
          "---",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "zzz-human.md"),
        [
          "## Human Turn",
          `**Timestamp**: ${timestamp}`,
          "**Event**: HUMAN_TURN",
          "",
          "---",
          "",
        ].join("\n"),
      );

      const result = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--checkpoint",
        "summary-confirmation",
        "--questions-file",
        questions,
        "--details",
        "Looks correct",
      ]);
      expect(result.rc).not.toBe(0);
      expect(result.out).toContain("human response after this prompt cannot be proven");
      expect(result.out).toContain("Present a fresh summary prompt");
      expect(eventCount(proj, "SUMMARY_CONFIRMATION_RECORDED")).toBe(0);
    });

    test("summary confirmation refuses a file whose stored answer differs", () => {
      const slug = field(proj, "Current Stage");
      const questions = summaryQuestions(proj);
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          slug,
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--decision",
          "Does this all look correct?",
        ]).rc,
      ).toBe(0);
      recordHumanTurn(proj);
      summaryQuestions(proj, "Request changes");
      const result = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--checkpoint",
        "summary-confirmation",
        "--questions-file",
        questions,
        "--details",
        "Looks correct",
      ]);
      expect(result.rc).not.toBe(0);
      expect(result.out).toContain("must contain exactly one");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
      expect(eventCount(proj, "SUMMARY_CONFIRMATION_RECORDED")).toBe(0);
    });

    // An answer spends no reply: the one the follow-up stood on backs the summary too.
    test("summary confirmation stands on the reply another answer used", () => {
      const slug = field(proj, "Current Stage");
      const questions = summaryQuestions(proj);
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          slug,
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--decision",
          "Does this all look correct?",
        ]).rc,
      ).toBe(0);
      recordHumanTurn(proj);
      expect(
        guardedLog(proj, [
          "answer",
          "--stage",
          slug,
          "--details",
          "A follow-up answer",
        ]).rc,
      ).toBe(0);
      summaryQuestions(proj, "Looks correct");

      const result = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--checkpoint",
        "summary-confirmation",
        "--questions-file",
        questions,
        "--details",
        "Looks correct",
      ]);
      expect(result.rc, result.out).toBe(0);
      expect(eventCount(proj, "SUMMARY_CONFIRMATION_RECORDED")).toBe(1);
    });

    test("per-unit evidence requires a unit-scoped receipt", () => {
      const stage = findStageBySlug("functional-design");
      expect(stage).toBeDefined();
      const questions = join(
        seededRecordDir(proj),
        "construction",
        "api",
        "functional-design",
        "functional-design-questions.md",
      );
      mkdirSync(join(questions, ".."), { recursive: true });
      writeFileSync(
        questions,
        "# Questions\n\n## Consolidated Summary Confirmation\n\n- Looks correct\n- Request changes\n\n[Answer]: \n",
      );
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          "functional-design",
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--decision",
          "Does this all look correct?",
        ]).rc,
      ).toBe(0);
      recordHumanTurn(proj);
      writeFileSync(
        questions,
        "# Questions\n\n## Consolidated Summary Confirmation\n\n- Looks correct\n- Request changes\n\n[Answer]: Looks correct\n",
      );
      expect(
        guardedLog(proj, [
          "answer",
          "--stage",
          "functional-design",
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--details",
          "Looks correct",
        ]).rc,
      ).toBe(0);

      const wrongScope = summaryEvidence(proj, stage!);
      expect(wrongScope.ok).toBe(false);
      if (!wrongScope.ok) expect(wrongScope.message).toContain('unit "api"');

      writeFileSync(
        questions,
        "# Questions\n\n## Consolidated Summary Confirmation\n\n- Looks correct\n- Request changes\n\n[Answer]: \n",
      );
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          "functional-design",
          "--unit",
          "api",
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--decision",
          "Does this all look correct?",
        ]).rc,
      ).toBe(0);
      recordHumanTurn(proj);
      writeFileSync(
        questions,
        "# Questions\n\n## Consolidated Summary Confirmation\n\n- Looks correct\n- Request changes\n\n[Answer]: Looks correct\n",
      );
      expect(
        guardedLog(proj, [
          "answer",
          "--stage",
          "functional-design",
          "--unit",
          "api",
          "--checkpoint",
          "summary-confirmation",
          "--questions-file",
          questions,
          "--details",
          "Looks correct",
        ]).rc,
      ).toBe(0);
      expect(
        summaryEvidence(proj, stage!),
      ).toEqual({ ok: true, required: true });
    });

    test("REFUSES to record an answer when the ledger has events but no HUMAN_TURN", () => {
      const slug = field(proj, "Current Stage");
      // A decision row activates presence tracking without opening an approval
      // gate, keeping this an ordinary interview-answer scenario.
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          slug,
          "--decision",
          "Choose",
          "--options",
          "A,B",
        ]).rc,
      ).toBe(0);
      const r = guardedLog(
        proj,
        ["answer", "--stage", slug, "--details", "my answer"],
        true,
      );
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("Cannot record this answer");
      expect(r.out).toContain("Unset AIDLC_UNATTENDED");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
    });

    // From a live Kiro IDE run: the person answered five practice questions in
    // one reply, the first answer recorded, and the rest were refused. One reply
    // answers every question the agent reads it for, each as its own answer,
    // also one the agent logged after it arrived.
    test("one reply answers every question the agent reads it for, also one logged after it", () => {
      const slug = field(proj, "Current Stage");
      for (const question of ["Way of working?", "Walking skeleton?", "How much testing?"]) {
        expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", question, "--options", "A,B"]).rc).toBe(0);
      }
      recordHumanTurn(proj);
      for (const reply of ["A", "B", "A, with CI"]) {
        const r = guardedLog(proj, ["answer", "--stage", slug, "--details", reply]);
        expect(r.rc, r.out).toBe(0);
      }
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(3);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Deploy anywhere?", "--options", "A,B"]).rc).toBe(0);
      const late = guardedLog(proj, ["answer", "--stage", slug, "--details", "A"]);
      expect(late.rc, late.out).toBe(0);
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(4);
    });

    // From block-sweep probes: the person answered three questions in one
    // Claude Code question box, the agent logged the batch's question after
    // the reply and then one answer per question, and the second and third were
    // refused, so the person was told their answer never arrived and typed it
    // again. A question box answers the questions it showed: each pick it
    // carried backs one answer, however the agent ordered its records.
    function boxReply(answers: string[]): void {
      recordHumanTurn(proj);
      for (const [index, reply] of answers.entries()) {
        appendAuditEntry("QUESTION_REPLIED", { Question: `Q${index + 1}?`, Reply: reply }, proj);
      }
    }

    test("one question box reply backs one answer per pick, though the batch was logged after it", () => {
      const slug = field(proj, "Current Stage");
      boxReply(["In the API handler", "A toast", "Yes, to Untitled"]);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1-Q3", "--options", "A,B"]).rc).toBe(0);
      for (const reply of ["Q1: In the API handler", "Q2: A toast", "Q3: Yes, to Untitled"]) {
        const r = guardedLog(proj, ["answer", "--stage", slug, "--details", reply]);
        expect(r.rc, r.out).toBe(0);
      }
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(3);
      // No count of picks against answers: which question a reply answers is
      // the agent's reading, and the record shows the turn each answer stood on.
      const fourth = guardedLog(proj, ["answer", "--stage", slug, "--details", "Q4: anything"]);
      expect(fourth.rc, fourth.out).toBe(0);
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(4);
    });

    // #2012 F2 (AIDA back-audit): a menu of several questions answered once must
    // not come back. `log answers` reads an exchange: the questions logged since
    // the previous answers, closed by the answers logged after them, in the
    // engine's own row order and with no reading of words. Both menu shapes the
    // protocol allows land here: N questions then one combined answer, and one
    // batch question then one answer per pick.
    function logAnswers(slug: string): { answered: Array<{ question: string; answer: string; answeredAt: string }>; open: Array<{ question: string }>; ambiguous: unknown[] } {
      const r = guardedLog(proj, ["answers", "--stage", slug]);
      expect(r.rc, r.out).toBe(0);
      return JSON.parse(r.out);
    }

    // The reply came before the questions were logged, so each question is logged
    // naming the message that answered it (the protocol's rule for a late log),
    // and the one answer inherits it.
    test("one combined answer closes every question the menu logged before it, each logged with the message that answered (#2012 F2)", () => {
      const slug = field(proj, "Current Stage");
      const id = recordTypedReply(proj, "Q1: In the API handler; Q2: A toast; Q3: Yes");
      for (const question of ["Where does the check live?", "Which notice?", "Rename to Untitled?"]) {
        expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", question, "--options", "A,B", "--message", id]).rc).toBe(0);
      }
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", "Q1: In the API handler; Q2: A toast; Q3: Yes"]);
      expect(r.rc, r.out).toBe(0);
      const answers = logAnswers(slug);
      expect(answers.answered.map((pair) => pair.question))
        .toEqual(["Where does the check live?", "Which notice?", "Rename to Untitled?"]);
      expect(answers.answered.every((pair) => pair.answer === "Q1: In the API handler; Q2: A toast; Q3: Yes")).toBe(true);
      expect(answers.open).toEqual([]);
      expect(answers.ambiguous).toEqual([]);
    });

    test("one batch question answered pick by pick is one answered question, not two orphans (#2012 F2)", () => {
      const slug = field(proj, "Current Stage");
      boxReply(["In the API handler", "A toast", "Yes, to Untitled"]);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1-Q3", "--options", "A,B"]).rc).toBe(0);
      for (const reply of ["Q1: In the API handler", "Q2: A toast", "Q3: Yes, to Untitled"]) {
        expect(guardedLog(proj, ["answer", "--stage", slug, "--details", reply]).rc).toBe(0);
      }
      const answers = logAnswers(slug);
      expect(answers.answered).toHaveLength(1);
      expect(answers.answered[0].question).toBe("Q1-Q3");
      expect(answers.answered[0].answer).toBe("Q1: In the API handler; Q2: A toast; Q3: Yes, to Untitled");
      expect(answers.open).toEqual([]);
      expect(answers.ambiguous).toEqual([]);
    });

    test("two exchanges in a row pair separately, and a question logged after the reply waits", () => {
      const slug = field(proj, "Current Stage");
      const row = (event: string, fields: Record<string, string>) => appendAuditEntry(event, { Stage: slug, ...fields }, proj);
      row("DECISION_RECORDED", { Decision: "Q1", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "a" });
      row("DECISION_RECORDED", { Decision: "Q2", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "b" });
      row("DECISION_RECORDED", { Decision: "Q3", Options: "A, B" });
      const answers = logAnswers(slug);
      expect(answers.answered.map((pair) => [pair.question, pair.answer])).toEqual([["Q1", "a"], ["Q2", "b"]]);
      expect(answers.open.map((question) => question.question)).toEqual(["Q3"]);
      expect(answers.ambiguous).toEqual([]);
    });

    test("an orphan answer stays ambiguous, scopes pair apart, and a cancelled box leaves its question open", () => {
      const slug = field(proj, "Current Stage");
      const row = (event: string, fields: Record<string, string>) => appendAuditEntry(event, { Stage: slug, ...fields }, proj);
      row("QUESTION_ANSWERED", { Details: "nothing was asked" });
      row("DECISION_RECORDED", { Decision: "Q1", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "a" });
      row("DECISION_RECORDED", { Decision: "U1?", Options: "A, B", Unit: "u1" });
      row("DECISION_RECORDED", { Decision: "Q2", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "u", Unit: "u1" });
      row("QUESTION_ANSWERED", { Details: "b" });
      row("DECISION_RECORDED", { Decision: "Qx", Options: "A, B" });
      // An answer with no words in it answers nothing; "Cancelled" is an answer like any other.
      row("DECISION_RECORDED", { Decision: "Qy", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "Cancelled" });
      row("DECISION_RECORDED", { Decision: "Qz", Options: "A, B" });
      row("QUESTION_ANSWERED", { Details: "   " });
      const answers = logAnswers(slug);
      // Scopes pair independently; their order in `answered` is not promised.
      expect(answers.answered.map((pair) => [pair.question, pair.answer]).sort())
        .toEqual([["Q1", "a"], ["Q2", "b"], ["Qx", "Cancelled"], ["Qy", "Cancelled"], ["U1?", "u"]]);
      expect(answers.open.map((question) => question.question)).toEqual(["Qz"]);
      expect(answers.ambiguous).toHaveLength(1);
      expect((answers.ambiguous[0] as { answer: string; candidates: string[] }).answer).toBe("nothing was asked");
      expect((answers.ambiguous[0] as { candidates: string[] }).candidates).toEqual([]);
    });

    test("a question box reply backs its answers when each question is logged after it, one at a time", () => {
      const slug = field(proj, "Current Stage");
      boxReply(["In the API handler", "A toast"]);
      for (const [question, reply] of [["Q1?", "In the API handler"], ["Q2?", "A toast"]]) {
        expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", question, "--options", "A,B"]).rc).toBe(0);
        const r = guardedLog(proj, ["answer", "--stage", slug, "--details", reply]);
        expect(r.rc, r.out).toBe(0);
      }
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(2);
    });

    test("with no HUMAN_TURN on record, an attended answer still asks for a reply", () => {
      const slug = field(proj, "Current Stage");
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Choose", "--options", "A,B"]).rc).toBe(0);
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", "my answer"]);
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("no new human reply has arrived for the question");
      expect(r.out).not.toContain("already recorded as an answer");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
    });

    test("a reply an approval used keeps the no-reply refusal", () => {
      const slug = field(proj, "Current Stage");
      recordHumanTurn(proj);
      // An approval, not an answer, used the reply: "already recorded as an answer" would be false.
      appendAuditEntry("GATE_APPROVED", { Stage: slug, "User Input": "Approve" }, proj);
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", "my answer"]);
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("no new human reply has arrived for the question");
      expect(r.out).not.toContain("already recorded as an answer");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
    });

    // Which question a reply answers is the agent's reading: an answer spends
    // no reply, so the reply that answered the first question can back the
    // second, and the row shows which reply it stood on.
    test("a question logged after an answered reply records on that same reply", () => {
      const slug = field(proj, "Current Stage");
      recordHumanTurn(proj);
      expect(guardedLog(proj, ["answer", "--stage", slug, "--details", "first answer"]).rc).toBe(0);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Next question", "--options", "A,B"]).rc).toBe(0);
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", "second answer"]);
      expect(r.rc, r.out).toBe(0);
      expect(r.out).not.toContain("already recorded as an answer");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(2);
    });

    // From a live Windows run: the person answered a four-question menu, and only
    // then did the agent log the menu's questions, with all four answers in one
    // entry. The reply that came before the question was logged answers it: the
    // one reply is recorded once, the row names its message, and nothing is
    // left open, so they are never asked again.
    test("a menu answered before its questions were logged, with one combined answer, is recorded once on that reply", () => {
      const slug = field(proj, "Current Stage");
      const id = recordTypedReply(proj, "A for all four");
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1-Q4", "--options", "A,B,C"]).rc).toBe(0);
      const details = "Q1: A Silent no-op; Q2: A Trim only inside addTodo; Q3: A Targeted only; Q4: A renderHook";
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", details]);
      expect(r.rc, r.out).toBe(0);
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(1);
      const row = readAuditShardEvents(proj).filter((entry) => entry.event === "QUESTION_ANSWERED").at(-1)!;
      expect(auditBlockField(row.block, "Message Id")).toBe(id);
      const answers = JSON.parse(guardedLog(proj, ["answers", "--stage", slug]).out);
      expect(answers.answered).toHaveLength(1);
      expect(answers.open).toEqual([]);
    });

    test("the stage protocol logs a menu's questions first and puts one reply's answers in one log answer", () => {
      const protocol = readFileSync(join(REPO_ROOT, "core", "aidlc-common", "protocols", "stage-protocol.md"), "utf-8");
      expect(protocol).toContain(
        "Log every question a menu shows before you show the menu, and put all of one reply's answers in a " +
          "single `log answer` (`--details 'Q1: <choice>; Q2: <choice>'` when it answered both, `--details 'Q2: <choice>'` when it " +
          "answered Q2 alone: only the questions the reply really answered go in it, never a slot filled with words " +
          "that answered something else), even when the reply came before the log.",
      );
      expect(protocol).toContain(
        "If they already replied, log the question now, then put all of that reply's answers in a single `log " +
          "answer`: their reply answers it, so they are not asked again.",
      );
    });

    // "Choose the recommended answers", said before the questions came: the
    // agent's choice is recorded as the agent's, naming the message that handed
    // it over and keeping its whole words, never as the person's own answer.
    test("an answer the person left to the agent is recorded as the agent's, naming their message", () => {
      const slug = field(proj, "Current Stage");
      const words = "first answer, and choose the recommended answers for the rest";
      const id = recordTypedReply(proj, words);
      Bun.sleepSync(1100);
      expect(guardedLog(proj, ["answer", "--stage", slug, "--details", "first answer"]).rc).toBe(0);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1-Q5", "--options", "A,B"]).rc).toBe(0);
      const r = guardedLog(proj, [
        "answer", "--stage", slug, "--details", "Q1: A; Q2: B", "--on-instruction", "--message", id,
      ]);
      expect(r.rc, r.out).toBe(0);
      const audit = readAllAuditShards(proj);
      expect(audit).toContain("**Answer Source**: chosen by the agent, reading their message");
      expect(audit).toContain(`**Message Id**: ${id}`);
      expect(audit).toContain(`**Person Reply**: ${words}`);
      expect(audit).not.toContain("**Instruction**:");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(2);
    });

    // A proposal shows its basis: what each choice the agent made rests on is
    // kept beside the answer, after its source. Context only: nothing is
    // refused for lacking it.
    test("the basis of a proposed choice is kept beside the answer, and is never required", () => {
      const slug = field(proj, "Current Stage");
      const id = recordTypedReply(proj, "choose the recommended answers");
      Bun.sleepSync(1100);
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1-Q2", "--options", "A,B"]).rc).toBe(0);
      const proposed = guardedLog(proj, [
        "answer", "--stage", slug, "--details", "Q1: A; Q2: B", "--on-instruction", "--message", id,
        "--basis", "Q1: intent.md says  \"staff sign in with the corporate SSO\"; Q2: assumption",
      ]);
      expect(proposed.rc, proposed.out).toBe(0);
      expect(readAllAuditShards(proj)).toContain(
        "**Answer Source**: chosen by the agent, reading their message\n" +
          "**Basis**: Q1: intent.md says \"staff sign in with the corporate SSO\"; Q2: assumption",
      );
      // No basis, no refusal, and no Basis on that row.
      recordHumanTurn(proj);
      const plain = guardedLog(proj, ["answer", "--stage", slug, "--details", "Q3: A"]);
      expect(plain.rc, plain.out).toBe(0);
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(2);
      expect(readAllAuditShards(proj).split("**Basis**:").length).toBe(2);
    });

    test("a blank basis, or a basis on a checkpoint, is refused", () => {
      const slug = field(proj, "Current Stage");
      recordHumanTurn(proj);
      const blank = guardedLog(proj, ["answer", "--stage", slug, "--details", "A", "--basis", "  "]);
      expect(blank.rc).not.toBe(0);
      expect(blank.out).toContain(
        "--basis needs what the choice rests on (the document, line, or earlier answer), or the word assumption.",
      );
      const checkpoint = guardedLog(proj, [
        "answer", "--stage", slug, "--checkpoint", "summary-confirmation", "--details", "Looks correct", "--basis", "x",
      ]);
      expect(checkpoint.rc).not.toBe(0);
      expect(checkpoint.out).toContain(
        "--basis is for a stage question's proposed choices; --checkpoint summary-confirmation is the person's own to " +
          "answer. Record their reply without --basis.",
      );
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
    });

    test("with nothing the person said, a checkpoint, or an unattended run, it stays theirs", () => {
      const slug = field(proj, "Current Stage");
      const unsaid = guardedLog(proj, ["answer", "--stage", slug, "--details", "A", "--on-instruction"]);
      expect(unsaid.rc).not.toBe(0);
      expect(unsaid.out).toContain("no reply of the person's is on record since this question was asked. Ask them");
      recordHumanTurn(proj);
      const checkpoint = guardedLog(proj, [
        "answer", "--stage", slug, "--checkpoint", "summary-confirmation", "--details", "Looks correct",
        "--on-instruction",
      ]);
      expect(checkpoint.out).toContain("--checkpoint summary-confirmation is theirs to answer");
      const unattended = guardedLog(proj, ["answer", "--stage", slug, "--details", "A", "--on-instruction"], true);
      expect(unattended.out).toContain("--on-instruction needs a person in the session");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);
    });

    // Words after the flag are the agent's own, blank ones too: with no message
    // named, the answer records with no claim that the person left it.
    test("blank words with the flag and no message named: the agent's own answer, with no claim", () => {
      const slug = field(proj, "Current Stage");
      expect(guardedLog(proj, ["decision", "--stage", slug, "--decision", "Q1", "--options", "A,B"]).rc).toBe(0);
      recordHumanTurn(proj);
      const blank = guardedLog(proj, ["answer", "--stage", slug, "--details", "A", "--on-instruction", "  "]);
      expect(blank.rc, blank.out).toBe(0);
      const audit = readAllAuditShards(proj);
      expect(audit).not.toContain("**Answer Source**:");
      expect(audit).not.toContain("**Conductor Summary**:");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(1);
    });

    test("an unattended answer after a decision used the reply keeps the AIDLC_UNATTENDED explanation", () => {
      const slug = field(proj, "Current Stage");
      recordHumanTurn(proj);
      expect(guardedLog(proj, ["answer", "--stage", slug, "--details", "my answer"]).rc).toBe(0);
      appendAuditEntry("GATE_REJECTED", { Stage: slug }, proj);
      const r = guardedLog(proj, ["answer", "--stage", slug, "--details", "second answer"], true);
      expect(r.rc).not.toBe(0);
      expect(r.out).toContain("Unset AIDLC_UNATTENDED");
      expect(r.out).not.toContain("already recorded as an answer");
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(1);
    });

    test("a redundant decorated approval answer is a no-op and report still approves", () => {
      const slug = field(proj, "Current Stage");
      const reply = "Approve (Recommended)";
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);

      const answer = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--details",
        reply,
      ]);
      expect(answer.rc).toBe(0);
      expect(answer.out).toContain('"skipped":"QUESTION_ANSWERED"');
      expect(answer.out).toContain('"reason":"approval-gate-report-owned"');
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);

      const approve = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "approved",
        "--user-input",
        reply,
      ]);
      expect(approve.rc).toBe(0);
      expect(approve.out).toContain('"kind":"done"');
      expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
      expect(
        readAuditShardEvents(proj).find((row) => row.event === "GATE_APPROVED")?.block,
      ).toContain("**User Input**: Approve (Recommended)\n");
      expect(field(proj, "Current Stage")).not.toBe(slug);
    });

    for (const event of ["GATE_APPROVED", "GATE_REJECTED"]) {
      for (const [label, checkpoint, fingerprint, pending] of [
        ["another kind", "construction-unit", "current", true],
        ["older evidence", "walking-skeleton", "previous", true],
        ["the asked checkpoint", "walking-skeleton", "current", false],
      ] as const) {
        test(`${event} for ${label} preserves the gate-time answer route`, () => {
          const slug = field(proj, "Current Stage");
          guarded(proj, ["checkbox", `${slug}=in-progress`]);
          guarded(proj, ["gate-start", slug]);
          appendAuditEntry("DECISION_RECORDED", {
            Stage: slug, Checkpoint: "Construction Unit Approval",
            Unit: "alpha", Kind: "skeleton", Fingerprint: "current",
          }, proj);
          appendAuditEntry(event, {
            Stage: slug, Checkpoint: checkpoint, Unit: "alpha", Fingerprint: fingerprint,
          }, proj);
          recordHumanTurn(proj);
          const answer = guardedLog(proj, ["answer", "--stage", slug, "--details", "Approve"]);
          expect(answer.rc, answer.out).toBe(0);
          expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(pending ? 1 : 0);
          expect(answer.out.includes('"skipped":"QUESTION_ANSWERED"')).toBe(!pending);
        });
      }
    }

    test("a paraphrased answer is a no-op, and the agent's reported approval records as Approve", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);

      const answer = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--details",
        "The user approved",
      ]);
      expect(answer.rc).toBe(0);
      expect(answer.out).toContain('"skipped":"QUESTION_ANSWERED"');
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);

      const approve = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "approved",
        "--user-input",
        "The user approved",
      ]);
      expect(approve.rc).toBe(0);
      expect(approve.out).toContain('"kind":"done"');
      expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
    });

    test("an interview answer still cannot authorize a later same-turn approval", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      recordHumanTurn(proj);
      expect(
        guardedLog(proj, [
          "answer",
          "--stage",
          slug,
          "--details",
          "Interview response",
        ]).rc,
      ).toBe(0);
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(1);

      guarded(proj, ["gate-start", slug]);
      const approve = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "approved",
        "--user-input",
        "fabricated approval",
      ]);
      expect(approve.rc).toBe(0);
      expect(approve.out).toContain('"kind":"print"');
      // The turn was spent on the interview answer: no reply is behind this approval.
      expect(approve.out).toContain("no new human reply");
      expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
    });

    // "can you fix it?" is from a live run where the agent passed the person's
    // question about a setting as their approval; presence alone refuses it.
    test.each(["Approve (Recommended)", "can you fix it?"])(
      "a redundant gate answer with NO human turn refuses (fabricated approve chain breaks at the answer): %s",
      (reply) => {
        const slug = field(proj, "Current Stage");
        guarded(proj, ["checkbox", `${slug}=in-progress`]);
        guarded(proj, ["gate-start", slug]);

        const answer = guardedLog(proj, [
          "answer",
          "--stage",
          slug,
          "--details",
          reply,
        ]);
        expect(answer.rc).not.toBe(0);
        expect(answer.out).toContain("Cannot record this approval choice");
        expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);

        const approve = guardedReport(proj, [
          "--stage",
          slug,
          "--result",
          "approved",
          "--user-input",
          reply,
        ]);
        expect(approve.rc).toBe(0);
        expect(approve.out).toContain('"kind":"print"');
        expect(approve.out).toContain("no new human reply has been received");
        expect(eventCount(proj, "GATE_APPROVED")).toBe(0);
        expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
          `- [?] ${slug}`,
        );
      },
    );

    test("rejection with NO human turn refuses without mutating state", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);

      const reject = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "rejected",
        "--user-input",
        "Request Changes (Recommended)",
        "--reason",
        "tighten the schema",
      ]);
      expect(reject.rc).toBe(0);
      expect(reject.out).toContain('"kind":"print"');
      expect(reject.out).toContain("Cannot request changes");
      expect(eventCount(proj, "GATE_REJECTED")).toBe(0);
      expect(field(proj, "Revision Count")).toBe("0");
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
        `- [?] ${slug}`,
      );
    });

    test("a rejection consumes its human turn", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);

      const first = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "rejected",
        "--user-input",
        "Request Changes",
        "--reason",
        "tighten the schema",
      ]);
      expect(first.rc).toBe(0);
      expect(first.out).not.toContain('"kind":"error"');
      expect(eventCount(proj, "GATE_REJECTED")).toBe(1);

      guarded(proj, ["revise", slug]);
      const second = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "rejected",
        "--user-input",
        "Request Changes",
        "--reason",
        "tighten the schema again",
      ]);
      expect(second.rc).toBe(0);
      expect(second.out).toContain('"kind":"print"');
      expect(second.out).toContain("Cannot request changes");
      expect(eventCount(proj, "GATE_REJECTED")).toBe(1);
    });

    test("a redundant decorated rejection answer with a human turn is a no-op and report still rejects", () => {
      const slug = field(proj, "Current Stage");
      const reply = "Request Changes (Recommended)";
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      recordHumanTurn(proj);

      const answer = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--details",
        `${reply}: tighten the schema`,
      ]);
      expect(answer.rc).toBe(0);
      expect(answer.out).toContain('"skipped":"QUESTION_ANSWERED"');
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(0);

      const reject = guardedReport(proj, [
        "--stage",
        slug,
        "--result",
        "rejected",
        "--user-input",
        reply,
        "--reason",
        "tighten the schema",
      ]);
      expect(reject.rc).toBe(0);
      expect(reject.out).not.toContain('"kind":"error"');
      expect(eventCount(proj, "GATE_REJECTED")).toBe(1);
      expect(field(proj, "Revision Count")).toBe("1");
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
        `- [R] ${slug}`,
      );
    });

    test("a gate-word-prefixed answer to a pending non-gate question is recorded exactly", () => {
      const slug = field(proj, "Current Stage");
      guarded(proj, ["checkbox", `${slug}=in-progress`]);
      guarded(proj, ["gate-start", slug]);
      expect(
        guardedLog(proj, [
          "decision",
          "--stage",
          slug,
          "--decision",
          "Choose deployment option",
          "--options",
          "A,B",
        ]).rc,
      ).toBe(0);
      recordHumanTurn(proj);

      // The audit structure, not words such as "Reject", identifies this as the
      // pending clarifying question's answer.
      const answer = guardedLog(proj, [
        "answer",
        "--stage",
        slug,
        "--details",
        "Reject option B, use A",
      ]);
      expect(answer.rc).toBe(0);
      expect(answer.out).toContain('"emitted":"QUESTION_ANSWERED"');
      expect(eventCount(proj, "QUESTION_ANSWERED")).toBe(1);
      expect(readAllAuditShards(proj)).toContain(
        "**Details**: Reject option B, use A",
      );
    });
  });
});

// Audit-loop-report C3 variant B: the agent logs a question AFTER the person
// already replied, and the reply reads as spent for the answers that follow
// (`usedOnlyByAnswers` wants every DECISION_RECORDED provably before the latest
// turn), so the agent is told to wait for a reply that already arrived and asks
// the person to type it again. Under "LLM maps, tool proves" the agent names the
// message that answered (`--message '<id>'`); the engine proves the record exists,
// is this chat's and is not spent by an approval, and reads no words.
describe("t188: a late-logged question takes the reply that answered it", () => {
  const CHAT = "01995000-7a11-7000-8000-0000000000e1";
  const OTHER_CHAT = "01995000-7a11-7000-8000-0000000000e2";
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, MID_IDEATION);
  });
  afterEach(() => cleanupTestProject(proj));

  // The person typed `words` (`secondsAgo` earlier): the hook's record and the turn row naming it.
  function reply(words: string, session: string = CHAT, secondsAgo = 0): string {
    const stored = saveMessage(proj, {
      session, at: new Date(Date.now() - secondsAgo * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: words, picker: null,
      words, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    appendAuditEntry("HUMAN_TURN", { Session: session, "Message Id": stored.id }, proj);
    return stored.id;
  }
  function log(args: string[], env: NodeJS.ProcessEnv = {}): { rc: number; out: string } {
    const merged: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", ...env };
    delete merged.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete merged.AIDLC_UNATTENDED;
    const r = spawnSync(BUN, [LOG, ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: merged,
    });
    return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }
  const inChat = { AIDLC_SESSION_OVERRIDE: CHAT, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
  function rows(event: string) {
    return readAuditShardEvents(proj).filter((row) => row.event === event);
  }
  function fieldOf(row: { block: string }, name: string): string | null {
    return row.block.match(new RegExp(`^\\*\\*${name}\\*\\*: (.*)$`, "m"))?.[1] ?? null;
  }

  test("two answers naming the message that arrived before the question was logged are both recorded", () => {
    const slug = field(proj, "Current Stage");
    const id = reply("Q1: in the API handler. Q2: a toast.");
    expect(log(["decision", "--stage", slug, "--decision", "Q1 and Q2", "--options", "A,B"], inChat).rc).toBe(0);
    const first = log(["answer", "--stage", slug, "--details", "Q1: in the API handler", "--message", id], inChat);
    expect(first.rc, first.out).toBe(0);
    const second = log(["answer", "--stage", slug, "--details", "Q2: a toast", "--message", id], inChat);
    expect(second.rc, second.out).toBe(0);
    const answered = rows("QUESTION_ANSWERED");
    expect(answered).toHaveLength(2);
    expect(answered.map((row) => fieldOf(row, "Message Id"))).toEqual([id, id]);
    expect(fieldOf(answered[1], "Person Reply")).toBe("Q1: in the API handler. Q2: a toast.");
  });

  test("a question logged with the message hands it to its answers", () => {
    const slug = field(proj, "Current Stage");
    const id = reply("yes to both");
    const logged = log(["decision", "--stage", slug, "--decision", "Both?", "--options", "A,B", "--message", id], inChat);
    expect(logged.rc, logged.out).toBe(0);
    expect(fieldOf(rows("DECISION_RECORDED").at(-1)!, "Message Id")).toBe(id);
    for (const details of ["first: yes", "second: yes"]) {
      const r = log(["answer", "--stage", slug, "--details", details], inChat);
      expect(r.rc, r.out).toBe(0);
    }
    expect(rows("QUESTION_ANSWERED").map((row) => fieldOf(row, "Message Id"))).toEqual([id, id]);
    const pairs = JSON.parse(log(["answers", "--stage", slug], inChat).out) as { answered: Array<{ messageId?: string }> };
    expect(pairs.answered.map((pair) => pair.messageId)).toEqual([id]);
  });

  test("a message spent by an approval or an unknown id is refused to the agent, naming the step; another chat's is recorded", () => {
    const slug = field(proj, "Current Stage");
    // Typed a minute ago; the approval it gave is on record after it, so it is spent.
    const spent = reply("approve", CHAT, 60);
    appendAuditEntry("GATE_APPROVED", { Stage: slug, "User Input": "Approve" }, proj);
    expect(log(["decision", "--stage", slug, "--decision", "After the approval?", "--options", "A,B"], inChat).rc).toBe(0);
    const stale = log(["answer", "--stage", slug, "--details", "A", "--message", spent], inChat);
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain(`message ${spent}`);
    expect(stale.out).toContain("approval");
    const unknown = log(["answer", "--stage", slug, "--details", "A", "--message", "0badc0de"], inChat);
    expect(unknown.rc).not.toBe(0);
    expect(unknown.out).toContain("no message record");
    expect(rows("QUESTION_ANSWERED")).toHaveLength(0);
    // The person's reply in another chat of this work is theirs too.
    const elsewhere = reply("A", OTHER_CHAT);
    const other = log(["answer", "--stage", slug, "--details", "A", "--message", elsewhere], inChat);
    expect(other.rc, other.out).toBe(0);
    expect(rows("QUESTION_ANSWERED").map((row) => fieldOf(row, "Message Id"))).toEqual([elsewhere]);
  });

  test("with no chat the engine can name, the message named is recorded, whichever chats have spoken", () => {
    const slug = field(proj, "Current Stage");
    const id = reply("A then B");
    expect(log(["decision", "--stage", slug, "--decision", "Q?", "--options", "A,B"]).rc).toBe(0);
    const one = log(["answer", "--stage", slug, "--details", "A", "--message", id]);
    expect(one.rc, one.out).toBe(0);
    reply("something else", OTHER_CHAT);
    const two = log(["answer", "--stage", slug, "--details", "B", "--message", id]);
    expect(two.rc, two.out).toBe(0);
    expect(rows("QUESTION_ANSWERED").map((row) => fieldOf(row, "Message Id"))).toEqual([id, id]);
  });

  test("the message that arrived before the question was logged answers it, and the person is not asked again", () => {
    const slug = field(proj, "Current Stage");
    const id = reply("Q1: here. Q2: there.");
    expect(log(["decision", "--stage", slug, "--decision", "Q1 and Q2", "--options", "A,B"], inChat).rc).toBe(0);
    const recorded = log(["answer", "--stage", slug, "--details", "Q1: here"], inChat);
    expect(recorded.rc, recorded.out).toBe(0);
    expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Message Id")).toBe(id);
    expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Person Reply")).toBe("Q1: here. Q2: there.");
  });

  // AIDA 5450894846 on #2150: the sessionless hint listed other chats' messages; a
  // command or a wordless message was offered and accepted as a reply; a routing
  // answer did not spend the messages before it. The proof and the hint now follow
  // the presence check's own rules.
  test("with no chat the engine can name and two chats since the last decision, the answer keeps neither chat's words", () => {
    const slug = field(proj, "Current Stage");
    reply("A from one chat");
    reply("A from another", OTHER_CHAT);
    expect(log(["decision", "--stage", slug, "--decision", "Q?", "--options", "A,B"]).rc).toBe(0);
    const recorded = log(["answer", "--stage", slug, "--details", "A"]);
    expect(recorded.rc, recorded.out).toBe(0);
    expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Person Reply")).toBeNull();
    expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Message Id")).toBeNull();
  });

  test("a message with no words, or a turn that was only a command, is neither offered nor accepted as the reply", () => {
    const slug = field(proj, "Current Stage");
    const command = saveMessage(proj, {
      session: CHAT, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: "/aidlc --status", picker: null,
      words: null, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    }).id;
    appendAuditEntry("HUMAN_TURN", { Session: CHAT, Reply: "command", "Message Id": command }, proj);
    expect(log(["decision", "--stage", slug, "--decision", "Q?", "--options", "A,B"], inChat).rc).toBe(0);
    const named = log(["answer", "--stage", slug, "--details", "A", "--message", command], inChat);
    expect(named.rc).not.toBe(0);
    expect(named.out).toContain("no words");
    const plain = log(["answer", "--stage", slug, "--details", "A"], inChat);
    expect(plain.rc).not.toBe(0);
    expect(plain.out).not.toContain(`--message ${command}`);
    expect(rows("QUESTION_ANSWERED")).toHaveLength(0);
  });

  test("a routing answer spends the messages before it, like an approval", () => {
    const slug = field(proj, "Current Stage");
    const earlier = reply("add a flag", CHAT, 60);
    appendAuditEntry("REQUEST_ROUTED", { Stage: slug, Route: "active-work" }, proj);
    expect(log(["decision", "--stage", slug, "--decision", "After routing?", "--options", "A,B"], inChat).rc).toBe(0);
    const stale = log(["answer", "--stage", slug, "--details", "A", "--message", earlier], inChat);
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain(`message ${earlier}`);
    expect(stale.out).toContain("spent");
  });

  test("with no message before the question, or only a spent one, the no-reply refusal stands and names no id", () => {
    const slug = field(proj, "Current Stage");
    expect(log(["decision", "--stage", slug, "--decision", "Q?", "--options", "A,B"], inChat).rc).toBe(0);
    const nothing = log(["answer", "--stage", slug, "--details", "A"], inChat);
    expect(nothing.rc).not.toBe(0);
    expect(nothing.out).toContain("Wait for the human to type an answer");
    expect(nothing.out).not.toContain("--message");
    // A message the person sent before the last approval is spent, so it is not offered either.
    reply("approve", CHAT, 60);
    appendAuditEntry("GATE_APPROVED", { Stage: slug, "User Input": "Approve" }, proj);
    expect(log(["decision", "--stage", slug, "--decision", "And now?", "--options", "A,B"], inChat).rc).toBe(0);
    const spent = log(["answer", "--stage", slug, "--details", "A"], inChat);
    expect(spent.rc).not.toBe(0);
    expect(spent.out).toContain("Wait for the human to type an answer");
    expect(spent.out).not.toContain("--message");
  });

  // In a live run the agent recorded "Nothing to add" on a learnings question
  // it logged nine minutes after the person's last message, with their words
  // beside it; the same move at the next stage was refused, so the outcome hung
  // on whether an earlier answer had already used the turn. Which question a
  // reply answers is the agent's reading: any reply no decision has used yet
  // backs an answer, the same way every time. The row names it, except for a
  // question logged after another answer already named it: that link is the
  // agent's to make (--message), never the engine's guess.
  describe("an answer takes any reply no decision has used yet, logged before or after it", () => {
    test("a plain answer on a reply older than its question records on it, and the next question records too", () => {
      const slug = field(proj, "Current Stage");
      const id = reply("done. Moving forward - don't ask me any questions.", CHAT, 30);
      expect(log(["decision", "--stage", slug, "--decision", "Anything to add for next time?"], inChat).rc).toBe(0);
      const recorded = log(["answer", "--stage", slug, "--details", "Nothing to add"], inChat);
      expect(recorded.rc, recorded.out).toBe(0);
      expect(log(["decision", "--stage", slug, "--decision", "And for the next stage?"], inChat).rc).toBe(0);
      const again = log(["answer", "--stage", slug, "--details", "Nothing to add"], inChat);
      expect(again.rc, again.out).toBe(0);
      expect(rows("QUESTION_ANSWERED").map((row) => fieldOf(row, "Message Id"))).toEqual([id, null]);
    });

    test("a reply after the question records as before", () => {
      const slug = field(proj, "Current Stage");
      expect(log(["decision", "--stage", slug, "--decision", "Anything to add for next time?"], inChat).rc).toBe(0);
      reply("Nothing to add, thanks");
      const recorded = log(["answer", "--stage", slug, "--details", "Nothing to add"], inChat);
      expect(recorded.rc, recorded.out).toBe(0);
      const answered = rows("QUESTION_ANSWERED");
      expect(answered).toHaveLength(1);
      expect(fieldOf(answered[0], "Answer Source")).toBeNull();
    });

    test("the message named, or the choice the person left to the agent, records on a reply older than the question", () => {
      const slug = field(proj, "Current Stage");
      const id = reply("Q1: in the API handler. Use the recommended answers for the rest.", CHAT, 30);
      expect(log(["decision", "--stage", slug, "--decision", "Q1 and Q2"], inChat).rc).toBe(0);
      const named = log(["answer", "--stage", slug, "--details", "Q1: in the API handler", "--message", id], inChat);
      expect(named.rc, named.out).toBe(0);
      const left = log(["answer", "--stage", slug, "--details", "Q2: a toast", "--on-instruction", "--message", id], inChat);
      expect(left.rc, left.out).toBe(0);
      const answered = rows("QUESTION_ANSWERED");
      expect(answered).toHaveLength(2);
      expect(fieldOf(answered[0], "Message Id")).toBe(id);
      expect(fieldOf(answered[1], "Answer Source")).toBe("chosen by the agent, reading their message");
      expect(fieldOf(answered[1], "Message Id")).toBe(id);
    });

    test("a question box reply answers the questions it showed, though the agent logs them after it", () => {
      const slug = field(proj, "Current Stage");
      recordHumanTurn(proj);
      appendAuditEntry("QUESTION_REPLIED", { Question: "Q1?", Reply: "In the API handler" }, proj);
      appendAuditEntry("QUESTION_REPLIED", { Question: "Q2?", Reply: "A toast" }, proj);
      expect(log(["decision", "--stage", slug, "--decision", "Q1 and Q2", "--options", "A,B"]).rc).toBe(0);
      expect(log(["answer", "--stage", slug, "--details", "In the API handler"]).rc).toBe(0);
      expect(log(["answer", "--stage", slug, "--details", "A toast"]).rc).toBe(0);
      // An answer spends no reply: a third question the agent reads the same
      // turn for records on it too.
      expect(log(["decision", "--stage", slug, "--decision", "Q3?", "--options", "A,B"]).rc).toBe(0);
      const third = log(["answer", "--stage", slug, "--details", "A"]);
      expect(third.rc, third.out).toBe(0);
      expect(rows("QUESTION_ANSWERED")).toHaveLength(3);
    });
  });

  // A live Copilot CLI run: the person saw Q1 only and replied in their own
  // words; the agent logged Q2 after that reply and recorded "Q1: A; Q2: A" on
  // their message. What the agent tells them about it is its own words: the
  // engine hands back no line to read out.
  describe("an answer taken from a reply older than its question carries no line to read out", () => {
    function output(r: { out: string }): { say?: string; agent_note?: string } {
      const line = r.out.split("\n").find((text) => text.startsWith('{"emitted"'));
      expect(line, r.out).toBeDefined();
      return JSON.parse(line!);
    }

    test("a reply to Q1 that also answered a Q2 logged after it names Q2 and what was recorded, not Q1", () => {
      const slug = field(proj, "Current Stage");
      expect(log(["decision", "--stage", slug, "--decision", "Q1: Behavior when no name is supplied", "--options", "A,B,C,D,X"], inChat).rc).toBe(0);
      const id = reply("Keep it small: the greeting uses the name given on the command line, and nothing else changes");
      expect(log(["decision", "--stage", slug, "--decision", "Q2: Name handling scope", "--options", "A,B,C,D,X"], inChat).rc).toBe(0);
      const r = log(["answer", "--stage", slug, "--details", "Q1: A; Q2: A", "--message", id], inChat);
      expect(r.rc, r.out).toBe(0);
      const out = output(r);
      expect(out.say).toBeUndefined();
      expect(out.agent_note).toBeUndefined();
      const again = log(["answer", "--stage", slug, "--details", "Q2: A", "--message", id], inChat);
      expect(again.rc, again.out).toBe(0);
      expect(output(again).say).toBeUndefined();
    });

    test("questions logged naming the message hand that message to the plain answer that inherits it", () => {
      const slug = field(proj, "Current Stage");
      const id = reply("keep the error text as it is, and no new flags");
      for (const question of ["Q3: Error output", "Q4: New flags"]) {
        expect(log(["decision", "--stage", slug, "--decision", question, "--options", "A,B", "--message", id], inChat).rc).toBe(0);
      }
      const r = log(["answer", "--stage", slug, "--details", "Q3: A, unchanged; Q4: A, none"], inChat);
      expect(r.rc, r.out).toBe(0);
      const out = output(r);
      expect(out.say).toBeUndefined();
      expect(out.agent_note).toBeUndefined();
      expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Message Id")).toBe(id);
    });

    test("no line when the reply came after its question, a question box picked it, or the choice was left to the agent", () => {
      const slug = field(proj, "Current Stage");
      expect(log(["decision", "--stage", slug, "--decision", "Q1: shown first", "--options", "A,B"], inChat).rc).toBe(0);
      reply("A please");
      const plain = log(["answer", "--stage", slug, "--details", "Q1: A"], inChat);
      expect(plain.rc, plain.out).toBe(0);
      expect(output(plain).say).toBeUndefined();
      expect(log(["decision", "--stage", slug, "--decision", "Q2: shown first", "--options", "A,B"], inChat).rc).toBe(0);
      const after = reply("B for that one");
      const named = log(["answer", "--stage", slug, "--details", "Q2: B", "--message", after], inChat);
      expect(named.rc, named.out).toBe(0);
      expect(output(named).say).toBeUndefined();
      // A box shows its question, though the agent logs it after the pick.
      reply("In the API handler");
      appendAuditEntry("QUESTION_REPLIED", { Question: "Q3?", Reply: "In the API handler" }, proj);
      expect(log(["decision", "--stage", slug, "--decision", "Q3: where", "--options", "A,B"], inChat).rc).toBe(0);
      const picked = log(["answer", "--stage", slug, "--details", "Q3: In the API handler"], inChat);
      expect(picked.rc, picked.out).toBe(0);
      expect(output(picked).say).toBeUndefined();
      const handedOver = reply("use the recommended answers for the rest");
      expect(log(["decision", "--stage", slug, "--decision", "Q4: logged after", "--options", "A,B"], inChat).rc).toBe(0);
      const left = log(["answer", "--stage", slug, "--details", "Q4: A", "--on-instruction", "--message", handedOver], inChat);
      expect(left.rc, left.out).toBe(0);
      expect(fieldOf(rows("QUESTION_ANSWERED").at(-1)!, "Answer Source")).toBe("chosen by the agent, reading their message");
      expect(output(left).say).toBeUndefined();
    });

    test("an answer with no words records nothing, so no line says it", () => {
      const slug = field(proj, "Current Stage");
      const id = reply("whatever you think");
      expect(log(["decision", "--stage", slug, "--decision", "Q5: logged after", "--options", "A,B"], inChat).rc).toBe(0);
      const blank = log(["answer", "--stage", slug, "--details", "   ", "--message", id], inChat);
      expect(blank.rc).not.toBe(0);
      expect(blank.out).toContain("no words in it");
      expect(blank.out).not.toContain('"say"');
      expect(rows("QUESTION_ANSWERED")).toHaveLength(0);
    });
  });
});

// One message can approve and ask for more ("approve, and turn plan approval
// off"), or say stop while the run approves on its own. The agent names that
// message (--message <id>) for what it asks beside the approval: the approval
// given in it, and the run's own approvals, leave the rest of it standing; any
// other decision after it, or a grant of autonomy, uses it up, and an approval
// or an answer still needs a reply of its own. Rows in the same second as the
// message are not after it, so a decision meant to come after it waits a second.
describe("t188: what the person's message asks for outlives the approval given in it", () => {
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
    seedStateFile(proj, MID_IDEATION); // Current Stage: feasibility
  });

  afterEach(() => cleanupTestProject(proj));

  const tick = () => Bun.sleepSync(1100);

  // What the question box carried back for the person's latest turn, as the message record keeps it.
  function boxReplies(): Array<string | null> {
    return readMessage(proj, latestMessageId())?.picker?.map(({ reply }) => reply && personsWordsText(reply)) ?? [];
  }

  // The id of the message the hook kept for the person's latest turn.
  function latestMessageId(): string {
    const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
    const id = turn?.block.match(/^\*\*Message Id\*\*: (\S+)$/m)?.[1];
    expect(id).toBeDefined();
    return id as string;
  }

  // A turn that was only a command to AIDLC: the message the hook kept, with no
  // words of theirs, and the turn row marking it.
  function recordCommandTurn(): string {
    const stored = saveMessage(proj, {
      session: null, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: "/aidlc --status",
      picker: null, words: null, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    appendAuditEntry("HUMAN_TURN", { Reply: "command", "Message Id": stored.id }, proj);
    return stored.id;
  }

  function setter(args: string[]): { rc: number; out: string } {
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "0" };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const r = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"), ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  function openGate(): string {
    const slug = field(proj, "Current Stage");
    guarded(proj, ["checkbox", `${slug}=in-progress`]);
    guarded(proj, ["gate-start", slug]);
    return slug;
  }

  const planApproval = () => /- \*\*Plan Approval\*\*: (\S+)/.exec(readFileSync(seededStateFile(proj), "utf-8"))?.[1];

  function autonomy(mode: "autonomous" | "gated", message?: string): { rc: number; out: string } {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const named = message === undefined ? [] : ["--message", message];
    const r = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-bolt.ts"), "set-autonomy", "--mode", mode, ...named, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  const autonomyMode = () =>
    /- \*\*Construction Autonomy Mode\*\*: (\S+)/.exec(readFileSync(seededStateFile(proj), "utf-8"))?.[1];

  test("approve, and run Construction on its own: both halves of the one message are carried out", () => {
    const slug = openGate();
    const id = recordTypedReply(proj, "approve, and run Construction on its own from here");
    tick();
    const approved = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(approved.rc, approved.out).toBe(0);
    const grant = autonomy("autonomous", id);
    expect(grant.rc, grant.out).toBe(0);
    expect(autonomyMode()).toBe("autonomous");
  });

  test("approve the plan, and run Construction on its own: the plan answer leaves the grant standing", () => {
    const id = recordTypedReply(proj, "approve the plan, and run Construction on its own from here");
    tick();
    appendAuditEntry("PLAN_APPROVAL_RECORDED", { Stage: "code-generation", Details: "Approve Plan", "Asked By": "engine" }, proj);
    const grant = autonomy("autonomous", id);
    expect(grant.rc, grant.out).toBe(0);
    expect(autonomyMode()).toBe("autonomous");
  });

  test("the message that answered a question still asks for the grant; a second grant waits for the person to say it again", () => {
    const slug = openGate();
    recordTypedReply(proj, "approve");
    expect(guarded(proj, ["approve", slug, "--user-input", "Approve"]).rc).toBe(0);
    const next = field(proj, "Current Stage");
    expect(guardedLog(proj, ["decision", "--stage", next, "--decision", "Which name?", "--options", "A,B"]).rc).toBe(0);
    const id = recordTypedReply(proj, "A, and run Construction on its own from here");
    tick();
    expect(guardedLog(proj, ["answer", "--stage", next, "--details", "A"]).rc).toBe(0);
    // The answer they gave in that message is not a second decision: the rest
    // of the message, read by the agent as the grant, still stands, once.
    const granted = autonomy("autonomous", id);
    expect(granted.rc, granted.out).toBe(0);
    expect(autonomyMode()).toBe("autonomous");
    expect(autonomy("gated").rc).toBe(0);
    tick();
    const again = autonomy("autonomous", id);
    expect(again.rc).not.toBe(0);
    expect(again.out).toContain(`message ${id} arrived before the last approval or decision`);
    expect(autonomyMode()).toBe("gated");
  });

  // A setting is the exception (Arden's rule for every setting): a message that
  // already gave an approval does not also stand for one later, so the setting
  // goes first, then the approval, which the message still backs, or follows
  // it while that reply is in hand (t-setting-rides-approval).
  test("approve, and turn plan approval off: the setting first, then the approval, both carried out", () => {
    const slug = openGate();
    const id = recordTypedReply(proj, "approve, and turn plan approval off");
    tick();
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc, off.out).toBe(0);
    expect(off.out).toContain("Each code plan is now built without asking you first.");
    const approved = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(approved.rc, approved.out).toBe(0);
    expect(planApproval()).toBe("off");
  });

  test("approve, and turn plan approval off: the approval first, then the setter on that message, both carried out", () => {
    const slug = openGate();
    const id = recordTypedReply(proj, "approve, and turn plan approval off");
    tick();
    const approved = guarded(proj, ["approve", slug, "--user-input", "Approve"]);
    expect(approved.rc, approved.out).toBe(0);
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc, off.out).toBe(0);
    expect(planApproval()).toBe("off");
  });

  test("approve the plan, and turn plan approval off: after the plan answers for several Units, the setter is refused", () => {
    const id = recordTypedReply(proj, "approve the plans, and turn plan approval off");
    tick();
    for (const unit of ["core", "extra"]) {
      appendAuditEntry("PLAN_APPROVAL_RECORDED", { Stage: "code-generation", Details: "Approve Plan", "Asked By": "engine", Unit: unit }, proj);
    }
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc).not.toBe(0);
    expect(planApproval()).not.toBe("off");
  });

  test("the message that answered a question still asks for the switch: the answer recorded from it is not a second decision", () => {
    const slug = openGate();
    recordTypedReply(proj, "approve");
    expect(guarded(proj, ["approve", slug, "--user-input", "Approve"]).rc).toBe(0);
    const next = field(proj, "Current Stage");
    expect(guardedLog(proj, ["decision", "--stage", next, "--decision", "Which name?", "--options", "A,B"]).rc).toBe(0);
    const id = recordTypedReply(proj, "A, and turn plan approval off");
    tick();
    expect(guardedLog(proj, ["answer", "--stage", next, "--details", "A"]).rc).toBe(0);
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc, off.out).toBe(0);
    expect(planApproval()).toBe("off");
  });

  test("an approval after a message that was only a command to AIDLC came from the reply before it, so the command carries nothing more", () => {
    const slug = openGate();
    recordTypedReply(proj, "approve");
    const command = recordCommandTurn();
    expect(guarded(proj, ["approve", slug, "--user-input", "Approve"]).rc).toBe(0);
    const refused = setter(["config-change", "--plan-approval", "off", "--message", command]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain(`message ${command} carried no words of the person's own`);
    expect(planApproval()).not.toBe("off");
  });

  test("the approval itself still needs a reply of its own: one message never approves two gates", () => {
    const slug = openGate();
    const id = recordTypedReply(proj, "approve");
    tick();
    expect(guarded(proj, ["approve", slug, "--user-input", "Approve", "--message", id]).rc).toBe(0);
    const second = openGate();
    expect(second).not.toBe(slug);
    const named = guarded(proj, ["approve", second, "--user-input", "Approve", "--message", id]);
    expect(named.rc).not.toBe(0);
    expect(named.out).toContain(`message ${id} arrived before the last approval or decision`);
    expect(guarded(proj, ["approve", second, "--user-input", "Approve"]).rc).not.toBe(0);
    expect(eventCount(proj, "GATE_APPROVED")).toBe(1);
  });

  test("a stop while the run approves on its own is theirs: the park goes through, and next says parked", () => {
    setAutonomous(proj);
    recordHumanTurn(proj);
    const stage = field(proj, "Current Stage");
    appendAuditEntry("GATE_APPROVED", { Stage: stage, Unit: "core", Checkpoint: "Construction Unit Approval", Autonomous: "true" }, proj);
    appendAuditEntry("GATE_APPROVED", { Stage: stage }, proj);
    const parked = guarded(proj, ["park", "--person-asked"]);
    expect(parked.rc, parked.out).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Parked By**: person");
    const next = spawnSync(BUN, [ORCHESTRATE, "next", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(JSON.parse(next.stdout).kind, `${next.stdout}${next.stderr}`).toBe("parked");
  });

  test("a stop the autonomy grant used up waits for the person to say it again; an answer after their message leaves the stop standing", () => {
    setAutonomous(proj);
    recordHumanTurn(proj);
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, proj);
    appendAuditEntry("GATE_APPROVED", { Stage: field(proj, "Current Stage"), Autonomous: "true" }, proj);
    const granted = guarded(proj, ["park", "--person-asked"]);
    expect(granted.rc).not.toBe(0);
    expect(granted.out).toContain("no reply from the person is on record");
    // The step it names: when the person asks to stop, park then. An answer
    // recorded after their message is the run's own, as its approvals are.
    recordHumanTurn(proj);
    appendAuditEntry("QUESTION_ANSWERED", { Stage: field(proj, "Current Stage"), Details: "chosen by the agent" }, proj);
    const parked = guarded(proj, ["park", "--person-asked"]);
    expect(parked.rc, parked.out).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Parked By**: person");
  });

  // Who stopped the work is the agent's reading of the person's words; a reply
  // on record proves only that they spoke. The reply here approved the code
  // plan, the agent then asked its own question and parked on its own (a live
  // Kiro CLI run, 2026-10-11): that park is not theirs.
  test("the agent's own park after a reply that asked for something else is not the person's stop", () => {
    setAutonomous(proj);
    const sf = seededStateFile(proj);
    const stage = field(proj, "Current Stage");
    recordHumanTurn(proj);
    appendAuditEntry("PLAN_APPROVAL_RECORDED", { Stage: stage, Details: "Approve Plan", Checkpoint: "plan-approval" }, proj);
    appendAuditEntry("DECISION_RECORDED", { Stage: stage, Decision: "Commit the tree first?", Options: "Yes,No" }, proj);
    const own = guarded(proj, ["park"]);
    expect(own.rc, own.out).not.toBe(0);
    expect(readFileSync(sf, "utf-8")).not.toContain("- **Parked**:");
    // The agent read them asking to stop: the same reply then stands behind it.
    const theirs = guarded(proj, ["park", "--person-asked"]);
    expect(theirs.rc, theirs.out).toBe(0);
    expect(readFileSync(sf, "utf-8")).toContain("- **Parked By**: person");
  });

  // The answer goes to the agent, never to the person as a refusal: an agent
  // that forgot the flag at their real stop sets it right in one call.
  test("the agent's own park while the run goes on by itself answers the agent with its next step", () => {
    setAutonomous(proj);
    recordHumanTurn(proj);
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const park = (args: string[]) => spawnSync(BUN, [ORCHESTRATE, "park", ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env,
    });
    const own = JSON.parse(park([]).stdout);
    expect(own.kind, JSON.stringify(own)).toBe("print");
    expect(own.message).toContain("park --person-asked");
    expect(readFileSync(seededStateFile(proj), "utf-8")).not.toContain("- **Parked**:");
    const theirs = JSON.parse(park(["--person-asked"]).stdout);
    expect(theirs.kind, JSON.stringify(theirs)).toBe("parked");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Parked By**: person");
  });

  test("a gated park the agent chose is a pause, not the person's stop", () => {
    const sf = seededStateFile(proj);
    recordHumanTurn(proj);
    const own = guarded(proj, ["park"]);
    expect(own.rc, own.out).toBe(0);
    expect(readFileSync(sf, "utf-8")).toContain("- **Parked**:");
    expect(readFileSync(sf, "utf-8")).not.toContain("Parked By");
  });

  // The person picks in the question box the agent showed, as the human-turn
  // hook records it on Claude Code (PostToolUse of AskUserQuestion): one entry
  // per question the box asked.
  function pickInBox(questions: Array<{ question: string; options: string[]; choice: string }>): void {
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const r = spawnSync(BUN, [MINT_HOOK, "engine", "hook", "record-human-turn"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8", cwd: proj, env,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: "t188-box", cwd: proj,
        tool_input: { questions: questions.map(({ question, options }) => ({ question, options: options.map((label) => ({ label })) })) },
        tool_response: { answers: Object.fromEntries(questions.map(({ question, choice }) => [question, choice])) },
      }),
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  }

  const OFFER = "Build each code plan without asking first?";
  const OFFERED = ["Turn plan approval off", "Keep asking"];

  test("the option the agent offered, picked in its question box, is the request in that message: the answer recorded from it leaves the setter standing", () => {
    const stage = field(proj, "Current Stage");
    expect(guardedLog(proj, ["decision", "--stage", stage, "--decision", OFFER, "--options", OFFERED.join(",")]).rc).toBe(0);
    pickInBox([{ question: OFFER, options: OFFERED, choice: OFFERED[0] }]);
    // The pick is their words: the record keeps it where a typed turn's words are kept.
    expect(boxReplies()).toEqual([OFFERED[0]]);
    const id = latestMessageId();
    tick();
    const answered = guardedLog(proj, ["answer", "--stage", stage, "--details", OFFERED[0]]);
    expect(answered.rc, answered.out).toBe(0);
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc, off.out).toBe(0);
    expect(off.out).toContain("Each code plan is now built without asking you first.");
    expect(planApproval()).toBe("off");
  });

  test("the same request typed as the answer to the agent's question stands the same way", () => {
    const stage = field(proj, "Current Stage");
    expect(guardedLog(proj, ["decision", "--stage", stage, "--decision", OFFER, "--options", OFFERED.join(",")]).rc).toBe(0);
    const id = recordTypedReply(proj, "yes please");
    tick();
    expect(guardedLog(proj, ["answer", "--stage", stage, "--details", OFFERED[0]]).rc).toBe(0);
    const off = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(off.rc, off.out).toBe(0);
    expect(planApproval()).toBe("off");
  });

  test("a pick another decision used up, or an answer logged after a command-only turn, still waits for the person", () => {
    const stage = field(proj, "Current Stage");
    expect(guardedLog(proj, ["decision", "--stage", stage, "--decision", OFFER, "--options", OFFERED.join(",")]).rc).toBe(0);
    pickInBox([{ question: OFFER, options: OFFERED, choice: OFFERED[0] }]);
    const id = latestMessageId();
    tick();
    expect(guardedLog(proj, ["answer", "--stage", stage, "--details", OFFERED[0]]).rc).toBe(0);
    // The answer is no decision; a rejection and then an approval recorded after
    // the pick are two, and the second uses the message up.
    appendAuditEntry("GATE_REJECTED", { Stage: stage }, proj);
    appendAuditEntry("GATE_APPROVED", { Stage: stage, "User Input": "Approve" }, proj);
    const spent = setter(["config-change", "--plan-approval", "off", "--message", id]);
    expect(spent.rc).not.toBe(0);
    expect(spent.out).toContain(`message ${id} arrived before the last approval or decision`);
    expect(planApproval()).not.toBe("off");
    // A turn that was only a command to AIDLC carries no request behind an answer logged after it.
    const command = recordCommandTurn();
    appendAuditEntry("QUESTION_ANSWERED", { Stage: stage, Details: OFFERED[1] }, proj);
    const nothing = setter(["config-change", "--plan-approval", "off", "--message", command]);
    expect(nothing.rc).not.toBe(0);
    expect(nothing.out).toContain(`message ${command} carried no words of the person's own`);
    expect(planApproval()).not.toBe("off");
  });

  test("a question box with several questions keeps every pick as the turn's words, in the order shown", () => {
    pickInBox([
      { question: "Which name?", options: ["A", "B"], choice: "A" },
      { question: "Which colour?", options: ["Red", "Blue"], choice: "Blue" },
    ]);
    expect(boxReplies()).toEqual(["A", "Blue"]);
  });
});
