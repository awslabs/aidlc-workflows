// covers: voice-layer:error-recovery
//
// t327 - refusal narration and plain-language error strings. Static source
// checks keep the wording contract aligned across harnesses and prevent the
// workshop-facing gate/question/review paths from regressing to internal names.

import { describe, expect, test } from "bun:test";
import { readConductorSurface } from "../harness/conductor-skill.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";
import { ENGINE_ERROR_RELAY_HARNESSES } from "../../core/tools/aidlc-lib.ts";

function read(rel: string): string {
  return readConductorSurface(rel);
}

function functionBody(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, `missing start marker: ${start}`).toBeGreaterThan(-1);
  expect(to, `missing end marker: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

// The `error` row per harness. Where the hook shows the message in the
// transcript, the conductor must not add a second, reworded copy.
const TRANSCRIPT_RELAY_HARNESSES: ReadonlySet<string> = new Set(["claude", "codex"]);
const VERBATIM_ERROR_ROW =
  '| `error` | Print `directive.message` verbatim and STOP. Do not recover, retry, or smooth it over: the message is the user-facing error. When it names no step for the person, add one line: /aidlc --doctor shows what to fix. |';
const relayedErrorRow = (entry: string): string =>
  "| `error` | STOP. When a hook note after the result says the person has already been shown this engine error, the harness displayed `directive.message` exactly as the engine wrote it: do not restate, quote, summarize, or paraphrase it, and add no text of your own. Without that note, print `directive.message` verbatim. Never recover, retry, or work around it; the message is the user-facing error. " +
  `When you print it yourself and it names no step for the person, add one line: ${entry} --doctor shows what to fix. |`;
const harnessEntry = (name: string): string => name === "codex" ? "$aidlc" : "/aidlc";

describe("t327 refusal narration contract", () => {
  test("the shared voice contract translates refusals and stops repeated retries", () => {
    const protocol = read("core/aidlc-common/protocols/stage-protocol.md")
      .replace(/\s+/g, " ");
    expect(protocol).toContain("translate the refusal instead of relaying it");
    expect(protocol).toContain("Leave the refusal text in the tool result");
    expect(protocol).toContain('emits `directive.kind === "error"`');
    expect(protocol).toContain(
      "where the harness shows the message to the person itself, do not restate it; elsewhere print it verbatim",
    );
    expect(protocol).toContain("Corrected incidental arguments retain the identity");
    expect(protocol).toContain("changing the operation or target creates a new identity");
    expect(protocol).toContain("even if unrelated actions succeeded between attempts");
    expect(protocol).toContain("when that identity succeeds");
    expect(protocol).toContain("the human explicitly abandons it");
    expect(protocol).toContain("a workflow transition changes its operation or target");
    expect(protocol).toContain("two refused review requests with corrected flags reach the limit");
    expect(protocol).toContain("a successful unrelated status check between them does not reset it");
    expect(protocol).toContain("a different review target");
    expect(protocol).toContain("`/aidlc --doctor`");
    expect(protocol).toContain("Never read framework or workflow source files");
  });

  test("every harness carries the same refusal clause", () => {
    const marker = "**When an action is refused.**";
    const clauses = new Map<string, string[]>();
    for (const harness of HARNESS_MATRIX) {
      const rel = `harness/${harness.name}/skills/aidlc/SKILL.md`;
      const body = read(rel);
      const start = body.indexOf(marker);
      expect(start, `${rel} lacks the refusal clause`).toBeGreaterThan(-1);
      const clause = body.slice(start).split("\n\n")[0];
      const names = clauses.get(clause) ?? [];
      names.push(harness.name);
      clauses.set(clause, names);
      // How to say a refusal and when to stop is the stage protocol's (the test above).
      expect(clause).toContain("The stage protocol says how to say a refusal and when to stop.");
      // The plan-approval guard's refusal is the person's sentence only; its steps are here.
      expect(clause).toContain('"Nothing is built or changed while the plan waits for your approval."');
      expect(clause).toContain("show that question again and end the turn");
      expect(clause).toContain("when they reply, record the choice they made, then run `{{INVOKE}} engine orchestrate next` as a command of its own");
      expect(clause).not.toContain("print that terminal, user-facing message verbatim");
      const relayed = relayedErrorRow(harnessEntry(harness.name));
      expect(body).toContain(
        TRANSCRIPT_RELAY_HARNESSES.has(harness.name) ? relayed : VERBATIM_ERROR_ROW,
      );
      expect(body).not.toContain(
        TRANSCRIPT_RELAY_HARNESSES.has(harness.name) ? VERBATIM_ERROR_ROW : relayed,
      );
    }
    expect([...clauses.values()].map((names) => names.sort())).toHaveLength(1);
  });

  test("the Kiro skill tells the person how to get past a command Kiro's Approve for me blocked", () => {
    // Kiro CLI 3.10 and Kiro IDE 1.6 hand the agent a blocked call's result as
    // "Kiro blocked this action: <reason>. Find a safer approach; don't try to
    // work around this." The person reads only the agent's words, so the skill
    // names the command and both ways past it, then stops.
    const body = read("harness/kiro-ide/skills/aidlc/SKILL.md");
    const start = body.indexOf("**When Kiro blocks a command.**");
    expect(start, "the Kiro skill lacks the blocked-command paragraph").toBeGreaterThan(-1);
    const clause = body.slice(start).split("\n\n")[0];
    expect(clause).toContain('A command whose result starts "Kiro blocked this action:" did not run');
    expect(clause).toContain("Never run what Kiro blocked again, or try it another way, until the person asks.");
    // A push chained with a commit blocks the commit too: that part still runs.
    expect(clause).toContain(
      "When that command also held other steps (an edit or a commit chained with a push), run those steps on their own first.",
    );
    expect(clause).toContain(
      "Then **SAY:** \"Kiro's Approve for me blocked `[the part it blocked]`. You can run it yourself in a terminal in this project folder, or turn Approve for me off (in Kiro IDE, pick Accept file changes in the mode menu at the bottom right of the chat box; in Kiro CLI, `/permissions`, then Policies) and ask me to try again.\" and end the turn.",
    );
  });

  test("only harnesses whose hook relays the error into the transcript stop without restating it", () => {
    // The skill row follows the code: a harness may drop the model's own copy
    // only when the rebuild-stage-graph hook relays the message there. opencode
    // is relayed too, but as a transient toast, so its conductor still prints.
    for (const name of TRANSCRIPT_RELAY_HARNESSES) {
      expect(ENGINE_ERROR_RELAY_HARNESSES.has(name), name).toBe(true);
    }
    expect([...TRANSCRIPT_RELAY_HARNESSES].sort()).toEqual(["claude", "codex"]);
    expect(ENGINE_ERROR_RELAY_HARNESSES.has("opencode")).toBe(true);
  });
});

describe("t327 rewritten refusal strings stay in project language", () => {
  test("gate and review preconditions name the project action and next step", () => {
    const state = read("core/tools/aidlc-state.ts");
    const reviewErrors = functionBody(
      state,
      "function staleReviewPreconditionError(",
      "function reviewRecoverySpentInCurrentAttempt(",
    );
    const rewrittenStart = reviewErrors.indexOf(
      "because an output document changed after",
    );
    expect(rewrittenStart).toBeGreaterThan(-1);
    const rewrittenErrors = reviewErrors.slice(rewrittenStart);
    expect(rewrittenErrors).toContain("output document changed after");
    expect(rewrittenErrors).toContain("has not reviewed the current output");
    expect(rewrittenErrors).toContain(`aidlcToolInvocation("log")} review --stage`);
    for (const leaked of [
      "terminal review receipt from",
      "fresh REVIEW_COMPLETED",
      "stage-protocol-reviewer.md §12a",
      "produces[] artifact",
    ]) {
      expect(rewrittenErrors).not.toContain(leaked);
    }
  });

  test("question and review logging errors omit audit event names and field jargon", () => {
    const log = read("core/tools/aidlc-log.ts");
    const spentStart = log.indexOf("function reviewRecoverySpentMessage(");
    const spentEnd = log.indexOf(
      "function reviewRecoveryAlreadyRequestedMessage(",
      spentStart,
    );
    expect(spentStart).toBeGreaterThan(-1);
    expect(spentEnd).toBeGreaterThan(spentStart);
    const rewrittenLog = log.slice(0, spentStart) + log.slice(spentEnd);
    expect(rewrittenLog).toContain("Cannot record this answer");
    expect(rewrittenLog).toContain("Cannot request review pass");
    expect(rewrittenLog).toContain("its output documents changed");
    expect(rewrittenLog).toContain("after review iteration");
    const stageExpression = "$" + "{flags.stage}";
    for (const leaked of [
      "Refusing REVIEW_REQUESTED",
      `Refusing REVIEW_COMPLETED for "${stageExpression}": no unmatched`,
      "declared artifacts changed after",
      "current audit attempt",
      "produces[] artifacts after a review receipt",
    ]) {
      expect(rewrittenLog).not.toContain(leaked);
    }
    expect(log).toContain(
      `Refusing REVIEW_COMPLETED for "${stageExpression}": the matching REVIEW_REQUESTED`,
    );
    expect(log).toContain("workspace source changed after");
    expect(log).toContain("unit source or source-manifest.json");
  });

  test("recovery-spent refusals retain state-aware routing", () => {
    const log = read("core/tools/aidlc-log.ts");
    const spent = functionBody(
      log,
      "function reviewRecoverySpentMessage(",
      "function reviewRecoveryAlreadyRequestedMessage(",
    );
    expect(spent).toContain("(guidance ?? \"\")");
    expect(log).toContain("const teamGate = teamUnitGateStatus(");
    expect(log).toContain(
      "flags.unit,\n                    teamGate,",
    );
    expect(log).toContain(
      "flags.stage,\n                    teamGate,",
    );
    expect(log).not.toContain("stop and present the approval gate");

    const state = read("core/tools/aidlc-state.ts");
    expect(state).toContain("recoveryGuidance(pd, content, stage.slug, spentUnit(recoverySpent))");
    expect(state).toContain("recoveryGuidance(pd, content, slug)");
    expect(state).not.toContain(
      "present the situation to the human at the approval gate. Only a human",
    );
  });

  test("blocking hooks explain the declined project action before exact recovery commands", () => {
    const plan = read("core/hooks/aidlc-plan-approval-guard.ts");
    const scope = read("core/hooks/aidlc-reviewer-scope.ts");
    const transition = read("core/hooks/aidlc-state-transition-guard.ts");
    const stateTool = read("core/tools/aidlc-state.ts");
    expect(plan).toContain("Code generation cannot start");
    expect(plan).toContain("code-generation-plan.md");
    expect(scope).toContain("This review cannot open");
    expect(scope).toContain("variables cannot be checked");
    expect(scope).toContain("the current unit.");
    expect(stateTool).toContain("Stage status cannot be changed");
    expect(stateTool).toContain("aidlc-orchestrate.ts report");
    expect(plan).not.toContain("`plan-approval guard:");
    expect(scope).not.toContain("reviewer read-scope:");
    expect(transition).not.toContain("workflow lifecycle and routing are conductor-owned");
  });

  test("approval evidence errors no longer expose topology or audit vocabulary", () => {
    const orchestrate = read("core/tools/aidlc-orchestrate.ts");
    expect(orchestrate).toContain("collaborator notes are missing or");
    expect(orchestrate).toContain("incomplete:");
    expect(orchestrate).toContain("pipeline handoffs have not");
    expect(orchestrate).toContain("been recorded for the current run");
    expect(orchestrate).not.toContain("ensemble must convene");
    expect(orchestrate).not.toContain("current-attempt PIPELINE_LINK_COMPLETED receipt");
  });
});
