// covers: cli:aidlc-orchestrate(report), function:personsGateReply, audit:GATE_REJECTED, audit:GATE_APPROVED
//
// The person picks Request Changes in the gate's question box, says what to
// change in their next message, the stage is revised, and they approve. Their
// change request is filed with the revision it caused, never on the approval
// that came after it, whichever moment the agent reports the rejection at.
// When the agent reports on the pick alone, the engine records nothing yet and
// its step asks what should change and ends the turn; the rejection is then
// recorded with the pick and their words. That holds with the presence guard
// off too, where the report passes its own Request Changes on as the reason,
// and when the agent's reason is only the pick. The engine's reply says the
// feedback is in the person's own words only when their words say more than
// the pick. The engine reads the pick from the question box's structure only:
// a typed "Request Changes", as the numbered-prose hosts take it, is the
// agent's to read, and the report records it as typed.
//
// Mechanism: function - the shipped human-turn hook and the engine's own
// `report` on a seeded project; no agent runs.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents, turnEndIsOpen } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC, cleanupTestProject, createTestProject, REPO_ROOT, seedStateFile } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const CHAT = "01995000-7a11-7000-8000-00000000c491";
const STAGE = "feasibility";
const GATE_QUESTION = "Feasibility complete. How would you like to proceed?";
const CHANGE = "Add a section on the offline case: what happens when the device has no network.";
const OWN_WORDS = "The feedback is on the record in the person's own words";
// The refusal's own words, which every road to it keeps.
const ASK_WHAT_CHANGES = 'Ask "What should change?", end the turn, and pass their answer.';
const CLEAR = {
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0", AIDLC_DISABLE_LEARNINGS: "1",
  AIDLC_DISABLE_SUMMARY_CONFIRMATION: "0",
};
// Only the gate's own setup: the stage's files, review and summary are not what is tested.
const GATE_ENV = {
  AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
};
// CI's live journeys run their tool with the human-presence guard skipped (the runner's fixture profile).
const GUARD_OFF = { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

// The engine's times are to the second: each step waits for the next one.
const tick = () => Bun.sleepSync(1100);

function run(proj: string, args: string[], extra: NodeJS.ProcessEnv = {}, input?: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...CLEAR, AIDLC_SESSION_OVERRIDE: CHAT, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...extra,
  };
  // No mark of the shell that runs the suite: the agent's shell is no terminal of the person's own tool.
  for (const key of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|CODEX_THREAD_ID$|CODEX_SESSION_ID$)/.test(key)) delete env[key];
  }
  const r = spawnSync(BUN, args, {
    cwd: proj, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const rows = (proj: string, event: string) => readAuditShardEvents(proj).filter((row) => row.event === event);
const field = (row: { block: string } | undefined, name: string): string | null =>
  row === undefined ? null : auditBlockField(row.block, name);
const latestTurn = (proj: string): string => {
  const id = field(rows(proj, "HUMAN_TURN").at(-1), "Message Id");
  expect(id).not.toBeNull();
  return id as string;
};
// Every message a decision row stands on: its Message Id and its Message Ids.
const named = (row: { block: string } | undefined): string[] =>
  [field(row, "Message Id"), ...(field(row, "Message Ids") ?? "").split(",")].filter((id): id is string => !!id);

// A project at the stage's open gate, its question shown.
function atTheGate(env: NodeJS.ProcessEnv = {}): string {
  const proj = createTestProject();
  created.push(proj);
  seedStateFile(proj, "state-mid-ideation.md");
  if (!existsSync(join(proj, ".claude"))) cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
  for (const args of [["checkbox", `${STAGE}=in-progress`], ["gate-start", STAGE]]) {
    const r = run(proj, [STATE, ...args, "--project-dir", proj], { ...GATE_ENV, ...env });
    expect(r.status, r.out).toBe(0);
    tick();
  }
  return proj;
}

const hook = (proj: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): string => {
  const r = run(proj, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], env,
    JSON.stringify({ session_id: CHAT, cwd: proj, ...payload }));
  expect(r.status, r.out).toBe(0);
  return latestTurn(proj);
};
// The person's pick in Claude Code's question box.
const pick = (proj: string, choice: string, env: NodeJS.ProcessEnv = {}) => hook(proj, {
  hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
  tool_input: { questions: [{ question: GATE_QUESTION, options: [{ label: "Approve" }, { label: "Request Changes" }] }] },
  tool_response: { answers: { [GATE_QUESTION]: choice } },
}, env);
// A message the person types.
const types = (proj: string, prompt: string, env: NodeJS.ProcessEnv = {}) =>
  hook(proj, { hook_event_name: "UserPromptSubmit", prompt }, env);

// The report as the agent runs it, through the engine's own command.
function report(proj: string, result: string, input: string, extraArgs: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const r = run(proj, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", "orchestrate", "report",
    "--stage", STAGE, "--result", result, ...(input ? ["--user-input", input] : []), ...extraArgs], { ...GATE_ENV, ...env });
  const last = (() => {
    try {
      return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as { kind?: string; message?: string; ends_turn?: boolean };
    } catch {
      return {};
    }
  })();
  return { ...r, kind: last.kind ?? "", message: last.message ?? "", endsTurn: last.ends_turn === true };
}

// The engine kept the rejection for their words: its reply is the agent's step, the turn ends, nothing is recorded.
function expectTheStep(proj: string, reply: ReturnType<typeof report>): void {
  expect(reply.kind, reply.out).toBe("print");
  expect(reply.message).toContain(ASK_WHAT_CHANGES);
  expect(reply.message).not.toContain("is still open");
  expect(reply.message).not.toContain("Show the question again");
  expect(reply.endsTurn, reply.out).toBe(true);
  expect(turnEndIsOpen(proj)).toBe(true);
  expect(rows(proj, "GATE_REJECTED")).toHaveLength(0);
  expect(rows(proj, "STAGE_REVISING")).toHaveLength(0);
}

describe("t-change-words-filed-with-revision: what the person asked to change is filed with the revision, never on the approval", () => {
  for (const [how, choose] of [
    ["Claude Code's question box", (proj: string) => pick(proj, "Request Changes")],
  ] as const) {
    test(`${how}: the agent reports the rejection on the pick; the change they type next is not on the approval`, () => {
      const proj = atTheGate();
      const chose = choose(proj);
      tick();

      // The agent reports the rejection the moment the pick comes in: the
      // engine keeps it for their words, and its reply is the step.
      const first = report(proj, "rejected", "Request Changes");
      expectTheStep(proj, first);
      tick();

      // The person says what to change, and the agent reports it with their words.
      const change = types(proj, CHANGE);
      tick();
      const second = report(proj, "rejected", "Request Changes");
      expect(second.status, second.out).toBe(0);
      expect(rows(proj, "GATE_REJECTED"), second.out).toHaveLength(1);
      expect(second.message).toContain(OWN_WORDS);
      // What they described is never asked again.
      expect(second.message).not.toContain("What should change?");
      expect(second.endsTurn).toBe(false);
      tick();

      // The agent revises and shows the gate again; the person approves.
      const revised = report(proj, "revised", "");
      expect(revised.status, revised.out).toBe(0);
      tick();
      const approve = pick(proj, "Approve");
      tick();
      const approved = report(proj, "approved", "Approve");
      expect(approved.status, approved.out).toBe(0);

      const gate = rows(proj, "GATE_APPROVED");
      expect(gate, approved.out).toHaveLength(1);
      // The approval stands on their Approve alone.
      expect(named(gate[0])).toEqual([approve]);
      expect(field(gate[0], "Person Reply") ?? "").not.toContain(CHANGE);
      // Their change request is on the rejection that caused the revision, with the pick.
      const rejection = rows(proj, "GATE_REJECTED");
      expect(rejection).toHaveLength(1);
      expect(named(rejection[0])).toContain(change);
      expect(named(rejection[0])).toContain(chose);
      expect(field(rejection[0], "Feedback") ?? "").toContain(CHANGE);
      expect(field(rows(proj, "STAGE_REVISING")[0], "Feedback") ?? "").toContain(CHANGE);
    });
  }

  // A typed Request Changes is the agent's to read (the stage protocol asks
  // what should change first): the engine reads no typed words, so the report
  // records the pick as typed and asks nothing.
  test("a typed Request Changes, as the numbered-prose hosts take it, is recorded as typed, and nothing is asked", () => {
    const proj = atTheGate();
    const chose = types(proj, "Request Changes");
    tick();
    const recorded = report(proj, "rejected", "Request Changes");
    expect(recorded.status, recorded.out).toBe(0);
    expect(recorded.message, recorded.out).toStartWith(`Recorded rejected for "${STAGE}".`);
    expect(recorded.message).not.toContain("What should change?");
    expect(recorded.endsTurn).toBe(false);
    const rejection = rows(proj, "GATE_REJECTED");
    expect(rejection).toHaveLength(1);
    expect(field(rejection[0], "Feedback")).toBe("Request Changes");
    expect(named(rejection[0])).toEqual([chose]);
  });

  // As CI's live journeys run it: the presence guard off, so the report passes its own
  // Request Changes on as the reason; and beside it, an agent whose reason is
  // only the pick. Either way the reason holds no words about what to change.
  for (const [how, env, extra] of [
    ["the presence guard off, the pick kept, no reason (the fixture guard profile)", GUARD_OFF, []],
    ["the presence guard on, the agent's reason only the pick", {}, ["--reason", "Request Changes"]],
  ] as const) {
    test(`${how}: the first report is the step, and the rejection is recorded with their change`, () => {
      const proj = atTheGate(env);
      const chose = pick(proj, "Request Changes", env);
      tick();
      expectTheStep(proj, report(proj, "rejected", "Request Changes", [...extra], env));
      tick();
      const change = types(proj, CHANGE, env);
      tick();
      const recorded = report(proj, "rejected", "Request Changes", [...extra], env);
      expect(recorded.status, recorded.out).toBe(0);
      // What they described is never asked again.
      expect(recorded.message).not.toContain("What should change?");
      expect(recorded.endsTurn).toBe(false);
      const rejection = rows(proj, "GATE_REJECTED");
      expect(rejection, recorded.out).toHaveLength(1);
      // The pick and their change, oldest first, the change the latest.
      expect(field(rejection[0], "Message Ids")).toBe(`${chose},${change}`);
      expect(field(rejection[0], "Message Id")).toBe(change);
      expect(field(rejection[0], "Feedback") ?? "").toContain(CHANGE);
    });
  }

  // A description in the same reply as the pick, or typed after a bare pick
  // with no question between, is in the window when the agent first reports:
  // it is the rejection's reason, recorded at once, and nothing is asked.
  test("a description in the same reply as the pick is recorded at once, and nothing is asked", () => {
    const proj = atTheGate();
    const said = `Request Changes: ${CHANGE}`;
    const reply = types(proj, said);
    tick();
    const recorded = report(proj, "rejected", "Request Changes");
    expect(recorded.status, recorded.out).toBe(0);
    expect(recorded.message, recorded.out).toStartWith(`Recorded rejected for "${STAGE}".`);
    expect(recorded.message).not.toContain("What should change?");
    expect(recorded.endsTurn).toBe(false);
    const rejection = rows(proj, "GATE_REJECTED");
    expect(rejection).toHaveLength(1);
    expect(field(rejection[0], "Feedback")).toBe(said);
    expect(named(rejection[0])).toEqual([reply]);
  });

  test("a description typed after a bare pick, with no question between, is recorded at once, and nothing is asked", () => {
    const proj = atTheGate();
    const chose = pick(proj, "Request Changes");
    tick();
    const change = types(proj, CHANGE);
    tick();
    const recorded = report(proj, "rejected", "Request Changes");
    expect(recorded.status, recorded.out).toBe(0);
    expect(recorded.message, recorded.out).toStartWith(`Recorded rejected for "${STAGE}".`);
    expect(recorded.message).not.toContain("What should change?");
    expect(recorded.endsTurn).toBe(false);
    const rejection = rows(proj, "GATE_REJECTED");
    expect(rejection).toHaveLength(1);
    expect(field(rejection[0], "Feedback") ?? "").toContain(CHANGE);
    expect(field(rejection[0], "Message Ids")).toBe(`${chose},${change}`);
  });

  // A pick reported with a reason of the agent's own is recorded with that
  // reason, and the reply then says nothing about their own words: the pick is
  // not words about what to change.
  test("a pick reported with the agent's own reason is recorded, and the reply does not say the feedback is their words", () => {
    const proj = atTheGate();
    pick(proj, "Request Changes");
    tick();
    const reason = "Add the offline case the review points at.";
    const recorded = report(proj, "rejected", "Request Changes", ["--reason", reason]);
    expect(recorded.status, recorded.out).toBe(0);
    const rejection = rows(proj, "GATE_REJECTED");
    expect(rejection, recorded.out).toHaveLength(1);
    expect(field(rejection[0], "Feedback")).toBe("Request Changes");
    expect(field(rejection[0], "Conductor Summary")).toBe(reason);
    expect(recorded.message, recorded.out).not.toContain(OWN_WORDS);
  });
});
