// covers: function:gateNoticesInBox, function:gateNoticeBoxInput, function:gateNoticeBoxShown, function:gateBoxAsked, function:openGateProducedLine, subcommand:aidlc-orchestrate:report
//
// t-gate-notice-in-box: on Claude Code's interactive CLI a stage gate's own lines for the person (the no-git line, a
// review that did not finish) were handed to the agent to say as written, and the agent retold them in its own words
// beside the question box. Where the box can carry them, the gate step no longer hands them to the agent: the box
// shows them under the agent's question, word for word, and the answer takes them off the list, so each is said
// once. Everywhere else (the SDK, an unattended run, another harness) the step carries them as before.
//
// The approval box also opened before the agent had said anything of what the stage made, so the person picked
// Approve having read nothing about it. On every Claude Code entry the box that asks a stage's approval (it offers
// Approve and Request Changes, which no plan question does) shows the gate's own
// line naming what the stage produced, right under the agent's question and before the gate's own lines; the step
// still carries that line as its narration, and a line that names nothing stays off the box.
//
// Mechanism: cli over the answers corpus Requirements Analysis gate in a project with no git (the real report and
// next), the shipped Claude guard row before the box and the human-turn hook after it.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { STAGE } from "../harness/aidlc-answers-corpus.ts";
import { DISPATCHER, env, exec, next, ORCHESTRATE, reviewedStage, say, SESSION, unaskedStage } from "../harness/aidlc-input-corpus.ts";
import { cleanupTestProject, createOrchestrationTestProject, FIXTURES_DIR, seededRecordDir } from "../harness/fixtures.ts";
import { addPendingPersonLines, auditBlockField, composeGateOpen, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { composerProposalPath } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { openPlanQuestion } from "../../dist/claude/.claude/tools/aidlc-question-store.ts";
import { AIDLC_SRC, proposalFollowUp, REPO_ROOT, seededStateFile } from "../harness/fixtures.ts";
import { SECOND_SESSION } from "../harness/aidlc-input-corpus.ts";
import { buildSourceOffer } from "../../dist/claude/.claude/tools/aidlc-source-offer.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const NO_GIT = "This project has no git, so AI-DLC can't undo the changes it makes to your files; " +
  "to get an undo, run `git init` and commit them.";
const SAID = join("aidlc", ".aidlc-engine", "sessions", "no-git-said");
const KEPT = join("aidlc", ".aidlc-engine", "sessions", `${SESSION}.person-lines`);
const NOTE = "Say each notice listed beside this note to the person once";
const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };
// The entry the Agent SDK names when it starts Claude Code.
const SDK = { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" };
const QUESTION = "Requirements Analysis complete. How would you like to proceed?";
const PRODUCED = "Requirements Analysis is ready for your review. It produced ";

const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

interface Step { kind?: string; gate_only?: boolean; message?: string; narration?: string; change_notices?: string[]; change_notices_note?: string }
interface Box { question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }

function gateBox(question = QUESTION): Box {
  return {
    question, header: "Approval", multiSelect: false,
    options: [{ label: "Approve", description: "Continue to Code Generation" }, { label: "Request Changes", description: "Provide revision feedback" }],
  };
}

// A project with no git at its Requirements Analysis gate, its review READY with one finding left open (so the gate
// also says what a plain Approve leaves open), as a run leaves it before the gate's report.
const FINDING = "| Minor | requirements.md > FR-1 | The wording is loose. | Tighten it. |";
async function atGate(findings: string[] = [FINDING]): Promise<string> {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  rmSync(join(proj, SAID), { force: true });
  await reviewedStage(proj, findings);
  return proj;
}
// Enough open points that the line naming them (their ids, from four points on) is longer than the box holds beside
// the agent's question.
const MANY = Array.from({ length: 220 }, (_, i) => `| Minor | requirements.md > FR-${i + 1} | Finding number ${i + 1} reads loosely here. | Tighten it. |`);
const isOpenPointsLine = (line: string): boolean => line.startsWith("The review left ");

async function report(proj: string, result: string, extra: Record<string, string> = {}, args: string[] = []): Promise<Step> {
  const res = await exec([process.execPath, ORCHESTRATE, "report", "--stage", STAGE, "--result", result, ...args, "--project-dir", proj], {
    cwd: proj, env: env(proj, { env: extra }),
  });
  expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
  return JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}") as Step;
}

// The guard-tool-call row before Claude Code opens the box: the box it hands Claude Code, or null when it prints nothing.
function beforeBox(proj: string, box: Box, extra: Record<string, string> = CLI): Box | null {
  const result = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "guard-tool-call"], {
    cwd: proj, env: env(proj, { env: extra }), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: SESSION, cwd: proj, tool_name: "AskUserQuestion", tool_input: { questions: [box] } }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  if (result.stdout.trim() === "") return null;
  const output = JSON.parse(result.stdout) as { hookSpecificOutput: { updatedInput: { questions: Box[] }; permissionDecision?: string } };
  expect(output.hookSpecificOutput.permissionDecision).toBeUndefined();
  return output.hookSpecificOutput.updatedInput.questions[0];
}

// The human-turn hook on one of Claude Code's payloads: what the agent is handed with it.
function personTurn(proj: string, payload: Record<string, unknown>, extra: Record<string, string> = CLI): string {
  const result = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj, env: env(proj, { env: extra }), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify({ session_id: SESSION, ...payload }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim() === "" ? "" : (JSON.parse(result.stdout) as
    { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
}

// Claude Code's PostToolUse for the box as it was shown; `answer` null when it ran out with nobody answering.
function answered(proj: string, shown: Box, answer: string | null, extra: Record<string, string> = CLI): string {
  return personTurn(proj, {
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [shown] },
    tool_response: answer === null ? { answers: {}, afkTimeoutMs: 60000 } : { questions: [shown], answers: { [shown.question]: answer } },
  }, extra);
}

// The kept lines' times moved back past the 15 minutes a line for the next step waits.
function ageKeptLines(proj: string): void {
  const path = join(proj, KEPT);
  const kept = JSON.parse(readFileSync(path, "utf-8")) as { lines: Array<{ at: number }> };
  for (const line of kept.lines) line.at -= 16 * 60 * 1000;
  writeFileSync(path, `${JSON.stringify(kept)}\n`);
}

function auditText(proj: string): string {
  const dir = join(seededRecordDir(proj), "audit");
  return readdirSync(dir).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(dir, name), "utf-8")).join("\n");
}

// Each line, said once between a step and the box the agent shows after it.
function saidOnce(proj: string, step: Step, lines: string[]): void {
  const box = beforeBox(proj, gateBox());
  const said = [...(step.change_notices ?? []), ...(box?.question.split("\n\n").slice(1) ?? [])];
  for (const line of lines) expect(said.filter((one) => one === line), JSON.stringify(said)).toHaveLength(1);
  if ((step.change_notices ?? []).length > 0) expect(step.change_notices_note).toStartWith(NOTE);
}

const heard = (step: Step | null): string => [...(step?.change_notices ?? []), step?.narration ?? "", step?.message ?? ""].join("\n");

// What the stage produced, as the gate step's narration says it first.
function producedOf(step: Step | null): string {
  const line = step?.narration?.split("\n")[0] ?? "";
  expect(line, JSON.stringify(step)).toStartWith(PRODUCED);
  return line;
}

// The gate's own lines as main's path hands them to the agent: the same gate under the SDK.
let ownLines: string[] | null = null;
async function gateLines(): Promise<string[]> {
  if (ownLines !== null) return ownLines;
  const proj = await atGate();
  const step = await report(proj, "awaiting-approval", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
  ownLines = step.change_notices ?? [];
  expect(ownLines).toContain(NO_GIT);
  expect(ownLines.length).toBeGreaterThan(1);
  expect(step.change_notices_note).toStartWith(NOTE);
  return ownLines;
}

describe("t-gate-notice-in-box: the gate's own lines are said in Claude Code's question box, word for word, once", () => {
  test("the gate step hands the agent none of them; the box shows them under its question, header and choices unchanged", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const step = await report(proj, "awaiting-approval", CLI);
    expect(step.kind).toBe("print");
    expect(step.change_notices, JSON.stringify(step)).toBeUndefined();
    expect(step.change_notices_note).toBeUndefined();
    expect(heard(step)).not.toContain("no git");
    const shown = beforeBox(proj, gateBox());
    expect(shown).toEqual({ ...gateBox(), question: [QUESTION, producedOf(step), ...lines].join("\n\n") });
  });

  test("under the Agent SDK the box shows what the stage produced under the agent's question, and the step is as before", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const step = await report(proj, "awaiting-approval", SDK);
    const produced = producedOf(step);
    expect(step.change_notices).toEqual(lines);
    expect(step.change_notices_note).toStartWith(NOTE);
    expect(existsSync(join(proj, KEPT))).toBe(false);
    expect(beforeBox(proj, gateBox(), SDK)).toEqual({ ...gateBox(), question: [QUESTION, produced].join("\n\n") });
    // The gate shown again carries it again, as its step does.
    const again = await next(proj, [], { env: SDK });
    expect((again.directive as Step | null)?.gate_only, again.out).toBe(true);
    expect(producedOf(again.directive as Step)).toBe(produced);
    expect(beforeBox(proj, gateBox(), SDK)?.question).toBe([QUESTION, produced].join("\n\n"));
  });

  test("under the Agent SDK the answer is recorded with the box as shown and approves the gate with no second ask", async () => {
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", SDK));
    const shown = beforeBox(proj, gateBox(), SDK);
    expect(shown?.question).toBe([QUESTION, produced].join("\n\n"));
    answered(proj, shown ?? gateBox(), "Approve", SDK);
    const replied = readAuditShardEvents(proj).filter((row) => row.event === "QUESTION_REPLIED");
    // The audit keeps a field on one line, its line breaks written as \n.
    expect(replied.map((row) => auditBlockField(row.block, "Question"))).toEqual([[QUESTION, produced].join("\\n\\n")]);
    const approved = await report(proj, "approved", SDK, ["--user-input", "Approve"]);
    expect(approved.kind, JSON.stringify(approved)).not.toBe("error");
    expect(auditText(proj)).toContain("GATE_APPROVED");
  });

  test("under the Agent SDK a line kept for the reply or for the next step stays out of the box, and its answer takes neither", async () => {
    const proj = await atGate();
    const landed = "Landed Unit beta with src/shared.ts settled by hand against what was already on main.";
    expect(addPendingPersonLines(proj, SESSION, [landed], { forReply: true })).toBe(true);
    const saved = JSON.parse(readFileSync(join(proj, KEPT), "utf-8")) as { lines: Array<Record<string, unknown>> };
    for (const entry of saved.lines) if (entry.line === landed) entry.tool = true;
    writeFileSync(join(proj, KEPT), `${JSON.stringify(saved)}\n`);
    const produced = producedOf(await report(proj, "awaiting-approval", SDK));
    const other = "Your earlier switch is off for this piece of work.";
    expect(addPendingPersonLines(proj, SESSION, [other])).toBe(true);
    const shown = beforeBox(proj, gateBox(), SDK);
    expect(shown?.question).toBe([QUESTION, produced].join("\n\n"));
    answered(proj, shown ?? gateBox(), "Request Changes", SDK);
    const kept = JSON.parse(readFileSync(join(proj, KEPT), "utf-8")) as { lines: Array<{ line: string }> };
    expect(kept.lines.map((entry) => entry.line)).toEqual(expect.arrayContaining([landed, other]));
  });

  test("an agent question that already says what the stage produced gets it once", async () => {
    const lines = await gateLines();
    const sdk = await atGate();
    const holding = `${QUESTION}\n\n${producedOf(await report(sdk, "awaiting-approval", SDK))}`;
    expect(beforeBox(sdk, gateBox(holding), SDK)).toBeNull();
    const cli = await atGate();
    await report(cli, "awaiting-approval", CLI);
    expect(beforeBox(cli, gateBox(holding))?.question).toBe([holding, ...lines].join("\n\n"));
  });

  test("an agent question with no room beside what the stage produced: the box as written, or the gate's own lines alone", async () => {
    const lines = await gateLines();
    const sdk = await atGate();
    const produced = producedOf(await report(sdk, "awaiting-approval", SDK));
    const tight = `${QUESTION} ${"x".repeat(2000 - QUESTION.length - produced.length - 2)}`;
    expect(`${tight}\n\n${produced}`.length).toBe(2001);
    expect(beforeBox(sdk, gateBox(tight), SDK)).toBeNull();
    const cli = await atGate();
    await report(cli, "awaiting-approval", CLI);
    const room = `${QUESTION} ${"x".repeat(2000 - QUESTION.length - lines.join("\n\n").length - 3)}`;
    expect([room, ...lines].join("\n\n").length).toBe(2000);
    expect(beforeBox(cli, gateBox(room))?.question).toBe([room, ...lines].join("\n\n"));
  });

  test("a box at the open gate that does not offer Approve gets no line of what the stage produced", async () => {
    const lines = await gateLines();
    const other = {
      ...gateBox("Which depth should the next documents take?"),
      options: [{ label: "Minimal", description: "" }, { label: "Standard", description: "" }],
    };
    const sdk = await atGate();
    await report(sdk, "awaiting-approval", SDK);
    expect(beforeBox(sdk, other, SDK)).toBeNull();
    const cli = await atGate();
    await report(cli, "awaiting-approval", CLI);
    expect(beforeBox(cli, other)?.question).toBe([other.question, ...lines].join("\n\n"));
  });

  test("the composer's box for a plan change, asked while a stage awaits approval, is left as the agent wrote it", async () => {
    const composerBox = {
      question: "Here is the plan with the change you asked for. Shall I apply it?", header: "Plan change", multiSelect: false,
      options: [
        { label: "Approve", description: "Apply the change" }, { label: "Edit the plan", description: "Change it first" },
        { label: "Reject", description: "Keep the plan as it is" },
      ],
    };
    for (const extra of [SDK, CLI]) {
      const proj = await atGate();
      await report(proj, "awaiting-approval", extra);
      // The gate's own lines waiting for its box age out, so on the terminal only the stage's line could be added.
      if (extra === CLI) ageKeptLines(proj);
      expect(beforeBox(proj, gateBox(), extra)?.question).toStartWith(`${QUESTION}\n\n${PRODUCED}`);
      expect(beforeBox(proj, composerBox, extra)).toBeNull();
      const compose = await next(proj, ["compose", "skip the review of the requirements next time"], { env: extra });
      expect(compose.status, compose.out).toBe(0);
      expect(composeGateOpen(proj), compose.out).toBe(true);
      expect(beforeBox(proj, composerBox, extra)).toBeNull();
      expect(beforeBox(proj, gateBox(), extra)).toBeNull();
    }
  });

  // The chat whose stage waits asks for new work and takes a tailored plan, and the composer's plan matches a stock one,
  // so the plan check has no line of its own for the plan question's box.
  async function planOffered(proj: string, extra: Record<string, string>, session = SESSION): Promise<string> {
    const opts = { env: extra, session };
    const task = "a made-up tool that sorts recipe cards by season";
    expect((await say(proj, `/aidlc --new-intent "${task}"`, "claude", opts)).status).toBe(0);
    const asked = await next(proj, ["--new-intent", task], opts);
    const offer = await next(proj, proposalFollowUp(asked.directive, "compose") ?? [], opts);
    expect(offer.directive?.ask_type, offer.out).toBe("compose-offer");
    expect((await say(proj, "Work out a plan tailored to this", "claude", opts)).status).toBe(0);
    const sent = await next(proj, ["compose", "--request", String(offer.directive?.question_id)], opts);
    expect(String(sent.directive?.message), sent.out).toContain("aidlc-composer-agent");
    expect(await planChecked(proj, opts)).not.toContain("skipped_note");
    return String(offer.directive?.question_id);
  }
  // The composer's plan through the plan check: the express plan as it ships, or with one stage more.
  async function planChecked(proj: string, opts: { env: Record<string, string>; session?: string }, custom = false): Promise<string> {
    const grids = JSON.parse(readFileSync(join(AIDLC_SRC, "tools", "data", "scope-grid.json"), "utf-8")) as Record<string, { stages: Record<string, string> }>;
    const proposal = composerProposalPath(proj);
    mkdirSync(dirname(proposal), { recursive: true });
    writeFileSync(proposal, JSON.stringify({
      stages: { ...grids.express.stages, ...(custom ? { "functional-design": "EXECUTE" } : {}) },
      scopeSettings: { sensors: "off", learnings: "off", summary_confirmation: "off", plan_approval: "off", collaborators: "off", review_cap: "none" },
      ...(custom ? { depth: "minimal" } : {}),
    }), "utf-8");
    const checked = await exec(
      [process.execPath, DISPATCHER, "engine", "graph", "validate-grid", "--project-type", "greenfield", ...(custom ? ["--custom"] : ["--matched", "express"]), "--guard-policy", "off"],
      { cwd: proj, env: env(proj, opts) },
    );
    expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
    return checked.stdout;
  }
  const planBox = (): Box => ({
    question: "The express plan fits this well. Shall I set it up?", header: "Plan", multiSelect: false,
    options: [
      { label: "Approve", description: "Set this plan up and start" }, { label: "Edit the plan", description: "Change it first" },
      { label: "Reject", description: "Set nothing up" },
    ],
  });

  test("the plan question for new work, asked while the chat's own stage awaits approval, never says that stage is ready, and its Approve approves no stage", async () => {
    for (const extra of [SDK, CLI]) {
      const proj = await atGate();
      await report(proj, "awaiting-approval", extra);
      await planOffered(proj, extra);
      const first = beforeBox(proj, planBox(), extra);
      // Asked again after the person wrote something else, it is still the plan question.
      expect((await say(proj, "What does express leave out?", "claude", { env: extra })).status).toBe(0);
      // Another chat's plan, worked out meanwhile, takes the composer's one record; this chat's offer is on screen still.
      if (extra === SDK) await planOffered(proj, extra, SECOND_SESSION);
      const again = beforeBox(proj, planBox(), extra);
      answered(proj, again ?? planBox(), "Approve", extra);
      expect(auditText(proj)).not.toContain("GATE_APPROVED");
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${STAGE}`);
      expect([first, again], JSON.stringify(extra)).toEqual([null, null]);
    }
  });

  test("beside such a plan question the lines kept for the chat still come, and the stage's own approval says what it produced, answered or not", async () => {
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    const offer = await planOffered(proj, CLI);
    const landed = "Landed Unit beta with src/shared.ts settled by hand against what was already on main.";
    expect(addPendingPersonLines(proj, SESSION, [landed], { forReply: true })).toBe(true);
    expect(beforeBox(proj, planBox())?.question).toBe([planBox().question, landed].join("\n\n"));
    // The person leaves the plan question unanswered and goes back to the stage.
    expect(beforeBox(proj, gateBox())?.question).toBe([QUESTION, produced, landed].join("\n\n"));
    // The new work starts, and the person goes back to the stage that waits.
    answered(proj, planBox(), "Approve");
    const engine = (...args: string[]) =>
      exec([process.execPath, DISPATCHER, "engine", "intent", ...args, "--project-dir", proj], { cwd: proj, env: env(proj, { env: CLI }) });
    const waiting = basename(seededRecordDir(proj));
    const started = await engine("create", "--scope", "express", "--request", offer, "--label", "recipe-cards");
    expect(started.status, `${started.stdout}${started.stderr}`).toBe(0);
    const back = await engine("switch", waiting);
    expect(back.status, `${back.stdout}${back.stderr}`).toBe(0);
    expect(beforeBox(proj, gateBox())?.question).toStartWith([QUESTION, produced].join("\n\n"));
  });

  test("after words over finished work that ask to go back to a stage, that stage's approval says what it produced, and a plan question for them does not", async () => {
    const proj = createOrchestrationTestProject();
    projects.push(proj);
    writeFileSync(seededStateFile(proj), readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-completed.md"), "utf-8"), "utf-8");
    const words = "redo the requirements with single sign-on";
    expect((await say(proj, `/aidlc ${words}`, "claude", { env: SDK })).status).toBe(0);
    const read = await next(proj, ["--", words], { env: SDK });
    expect(String(read.directive?.message), read.out).toContain("next --stage");
    // Kept as the chat's plan question for the agent to read, before any plan was proposed.
    const kept = openPlanQuestion(proj, SESSION)?.id ?? "none";
    // The stage, done again and reviewed.
    await reviewedStage(proj, [FINDING]);
    const produced = producedOf(await report(proj, "awaiting-approval", SDK));
    expect(beforeBox(proj, gateBox(), SDK)?.question).toBe([QUESTION, produced].join("\n\n"));
    const offer = await next(proj, ["--propose", "compose", "--request", kept], { env: SDK });
    expect(offer.directive?.ask_type, offer.out).toBe("compose-offer");
    expect(beforeBox(proj, planBox(), SDK)).toBeNull();
    expect(beforeBox(proj, gateBox(), SDK)?.question).toBe([QUESTION, produced].join("\n\n"));
  });

  test("the composer sent for the first copy of the request, with no plan question saved for it: the same, and a custom plan's box keeps its own line", async () => {
    const proj = await atGate();
    await report(proj, "awaiting-approval", SDK);
    const task = "work out a plan tailored to a made-up tool that sorts recipe cards by season";
    expect((await say(proj, `/aidlc --new-intent "${task}"`, "claude", { env: SDK })).status).toBe(0);
    const asked = await next(proj, ["--new-intent", task], { env: SDK });
    const request = /--request ([0-9a-f]{8})/.exec(String(asked.directive?.message))?.[1] ?? "none";
    // The engine sends no composer before the person has replied; the agent then names the first copy, not an offer.
    expect((await say(proj, "Yes, tailor it", "claude", { env: SDK })).status).toBe(0);
    const sent = await next(proj, ["compose", "--request", request], { env: SDK });
    expect(String(sent.directive?.message), sent.out).toContain("aidlc-composer-agent");
    // The box reads a reply to the second, so the plan is kept in a later one than the request.
    await Bun.sleep(1100);
    await planChecked(proj, { env: SDK });
    expect(beforeBox(proj, planBox(), SDK)).toBeNull();
    const note = (JSON.parse(await planChecked(proj, { env: SDK }, true)) as { summary: { skipped_note?: string } }).summary.skipped_note;
    expect(note ?? "").toStartWith("This plan skips ");
    expect(beforeBox(proj, planBox(), SDK)?.question).toBe([planBox().question, note].join("\n\n"));
  });

  test("a plan question whose record cannot be read: its box gets no line of the stage, and the stage's own approval keeps its line", async () => {
    const proj = await atGate();
    await report(proj, "awaiting-approval", SDK);
    await planOffered(proj, SDK);
    const sessions = join(proj, "aidlc", ".aidlc-engine", "sessions");
    const named = join(sessions, `${SESSION}.plan-question`);
    const id = readFileSync(named, "utf-8");
    writeFileSync(named, "", "utf-8");
    expect(beforeBox(proj, planBox(), SDK)).toBeNull();
    writeFileSync(named, id, "utf-8");
    const copy = join(sessions, "questions", `${id.trim()}.json`);
    expect(existsSync(copy)).toBe(true);
    writeFileSync(copy, "{", "utf-8");
    expect(beforeBox(proj, planBox(), SDK)).toBeNull();
    expect(beforeBox(proj, gateBox(), SDK)?.question).toStartWith([QUESTION, PRODUCED].join("\n\n"));
  });

  test("a box asked while the stage is still running gets nothing, and the hook says nothing", async () => {
    const proj = await atGate();
    expect(beforeBox(proj, gateBox(), SDK)).toBeNull();
  });

  test("with none of the stage's files on disk when the box is asked, the box carries no line, as it names nothing", async () => {
    const proj = await atGate();
    const step = await report(proj, "awaiting-approval", SDK);
    // The two files the fixture wrote for the stage, in the stage's folder of the record the fixture made.
    const folder = join(seededRecordDir(proj), "inception", STAGE);
    const files = ["requirements.md", `${STAGE}-questions.md`];
    const produced = producedOf(step);
    expect(produced).toStartWith(`${PRODUCED}${files[0]} and ${files[1]} (`);
    expect(beforeBox(proj, gateBox(), SDK)?.question).toBe([QUESTION, produced].join("\n\n"));
    for (const name of files) rmSync(join(folder, name));
    expect(beforeBox(proj, gateBox(), SDK)).toBeNull();
  });

  // The gate shown again says what a plain Approve leaves open on each showing; the no-git line is said once per
  // project.
  test("said once: the answer takes them off, a second box gets none, the gate shown again never says the no-git line", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    // Kept is not said: the record waits for the box's answer.
    expect(existsSync(join(proj, SAID))).toBe(false);
    const shown = beforeBox(proj, gateBox())!;
    answered(proj, shown, "Request Changes");
    expect(existsSync(join(proj, SAID))).toBe(true);
    expect(beforeBox(proj, gateBox())?.question).toBe([QUESTION, produced].join("\n\n"));
    const again = await next(proj, [], { env: CLI });
    expect((again.directive as Step | null)?.gate_only, again.out).toBe(true);
    expect(heard(again.directive as Step)).not.toContain("no git");
    const reshown = beforeBox(proj, gateBox());
    expect(reshown?.question).toBe([QUESTION, produced, ...lines.filter((line) => line !== NO_GIT)].join("\n\n"));
  });

  test("Esc (no answer comes back): the box shown again carries them while they wait, and none once they aged out", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    const question = [QUESTION, produced, ...lines].join("\n\n");
    expect(beforeBox(proj, gateBox())?.question).toBe(question);
    expect(beforeBox(proj, gateBox())?.question).toBe(question);
    ageKeptLines(proj);
    expect(beforeBox(proj, gateBox())?.question).toBe([QUESTION, produced].join("\n\n"));
  });

  // The rare side of the room (no recorded interactive gate question came near it): the lines wait for the next step.
  test("an agent question past the room: the box goes out as written, and the next step or its box says each line once", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    await report(proj, "awaiting-approval", CLI);
    const long = `${QUESTION} ${"x".repeat(2000 - QUESTION.length - 1)}`;
    expect(beforeBox(proj, gateBox(long))).toBeNull();
    const again = await next(proj, [], { env: CLI });
    const step = again.directive as Step;
    expect(step.gate_only, again.out).toBe(true);
    saidOnce(proj, step, lines);
  });

  test("no box (a gate asked in prose): the next step or its box says each line once", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    await report(proj, "awaiting-approval", CLI);
    // The gate shown again, the third time the same step unchanged (issued again as it was).
    for (let shown = 0; shown < 3; shown++) saidOnce(proj, (await next(proj, [], { env: CLI })).directive as Step, lines);
    expect(existsSync(join(proj, SAID))).toBe(false);
  });

  test("past the room kept for the agent's question: the lines that fit go in the box, the rest stay on the step, none after the answer", async () => {
    const proj = await atGate(MANY);
    const sdk = (await report(await atGate(MANY), "awaiting-approval", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).change_notices ?? [];
    const approve = sdk.find(isOpenPointsLine)!;
    expect(sdk).toEqual([NO_GIT, approve]);
    expect(approve).toStartWith("The review left 220 points open: R-01, R-02, R-03, ");
    expect(approve).toContain(" and R-220 (all minor), each described above.");
    expect(approve.length).toBeGreaterThan(1500);
    const step = await report(proj, "awaiting-approval", CLI);
    expect(step.change_notices).toEqual([approve]);
    expect(step.change_notices_note).toStartWith(NOTE);
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, producedOf(step), NO_GIT].join("\n\n"));
    answered(proj, shown, "Approve");
    await say(proj, "Approve", "claude", { env: CLI });
    const approved = await report(proj, "approved", CLI, ["--user-input", "Approve"]);
    const after = (await next(proj, [], { env: CLI })).directive as Step;
    for (const later of [approved, after]) {
      expect(heard(later)).not.toContain("no git");
      expect(heard(later)).not.toContain("The review left");
    }
  });

  // What the person types into the box's own free-text row ("Type something") is their reply: the agent reads it
  // into one flag per point it names, the approval records each as they said it, and their words are kept whole.
  test("a reply typed into the box that says what to do with each point: one approval records each, and the words are kept whole", async () => {
    const proj = await atGate([FINDING, "| Minor | requirements.md > FR-2 | The second point. | Tighten it too. |"]);
    await report(proj, "awaiting-approval", CLI);
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question.split("\n\n").filter(isOpenPointsLine)).toHaveLength(1);
    const typed = "approve, but fix R-01, and I'm fine with R-02 as it is";
    answered(proj, shown, typed);
    const approved = await report(proj, "approved", CLI, [
      "--user-input", "Approve", "--fix-finding", "R-01", "--accept-finding", "R-02",
    ]);
    expect(approved.kind, JSON.stringify(approved)).toBe("done");
    const row = readAuditShardEvents(proj).findLast((event) => event.event === "GATE_APPROVED")!;
    expect(auditBlockField(row.block, "Person Reply")).toBe(typed);
    const recorded = (JSON.parse(auditBlockField(row.block, "Review Finding Dispositions") ?? "{}") as {
      dispositions: Array<{ id: string; status: string }>;
    }).dispositions.map(({ id, status }) => `${id} ${status}`);
    expect(recorded).toEqual(["R-01 Fix requested", "R-02 Accepted risk"]);
  });

  test("the no-git line counts as said only once a box's answer or a written step carried it", async () => {
    // Kept and never shown (no box, the reply after the lines aged out): the gate shown again says it.
    const aged = await atGate();
    await report(aged, "awaiting-approval", CLI);
    ageKeptLines(aged);
    expect(existsSync(join(aged, SAID))).toBe(false);
    await next(aged, [], { env: CLI });
    expect(beforeBox(aged, gateBox())?.question).toContain(NO_GIT);
    // Kept, then carried by a later step (the agent asked in its own text, and the person approved in words).
    const carried = await atGate();
    await report(carried, "awaiting-approval", CLI);
    await say(carried, "Approve", "claude", { env: CLI });
    await report(carried, "approved", CLI, ["--user-input", "Approve"]);
    const step = (await next(carried, [], { env: CLI })).directive as Step;
    expect(step.change_notices ?? []).toContain(NO_GIT);
    expect(existsSync(join(carried, SAID))).toBe(true);
    // Shown in the box and answered after the kept lines aged out (a gate's usual pace): what the box showed counts.
    const late = await atGate();
    await report(late, "awaiting-approval", CLI);
    const lateBox = beforeBox(late, gateBox())!;
    expect(lateBox.question).toContain(NO_GIT);
    ageKeptLines(late);
    answered(late, lateBox, "Request Changes");
    expect(existsSync(join(late, SAID))).toBe(true);
    expect(heard((await next(late, [], { env: CLI })).directive as Step)).not.toContain("no git");
    expect(beforeBox(late, gateBox())?.question ?? "").not.toContain(NO_GIT);
    // The box's answer could not record it: shown once more at the gate shown again, never lost.
    if (process.platform !== "win32") {
      const failed = await atGate();
      await report(failed, "awaiting-approval", CLI);
      const shown = beforeBox(failed, gateBox())!;
      const sessions = join(failed, "aidlc", ".aidlc-engine", "sessions");
      chmodSync(sessions, 0o555);
      try {
        answered(failed, shown, "Request Changes");
      } finally {
        chmodSync(sessions, 0o755);
      }
      expect(existsSync(join(failed, SAID))).toBe(false);
      await next(failed, [], { env: CLI });
      expect(beforeBox(failed, gateBox())?.question.split(NO_GIT)).toHaveLength(2);
    }
  });

  for (const [name, extra] of [
    ["under the SDK", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ["with no entrypoint named", {}],
    ["in an unattended run", { ...CLI, AIDLC_UNATTENDED: "1" }],
    ["on Codex", { ...CLI, AIDLC_HARNESS_NAME: "codex" }],
    ["on Kiro CLI", { ...CLI, AIDLC_HARNESS_NAME: "kiro" }],
  ] as Array<[string, Record<string, string>]>) {
    test(`${name} the step carries them with the note as before, nothing is kept for a box, and a Claude Code box shows only what the stage produced`, async () => {
      const lines = await gateLines();
      const proj = await atGate();
      const step = await report(proj, "awaiting-approval", extra);
      expect(step.change_notices).toEqual(lines);
      expect(step.change_notices_note).toStartWith(NOTE);
      expect(existsSync(join(proj, KEPT))).toBe(false);
      if (extra.AIDLC_HARNESS_NAME !== undefined) expect(beforeBox(proj, gateBox(), extra)).toBeNull();
      else expect(beforeBox(proj, gateBox(), extra)?.question).toBe([QUESTION, producedOf(step)].join("\n\n"));
    });
  }

  test("a line kept from elsewhere stays on the step with the note; only the gate's own lines go in the box", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const other = "Your earlier switch is off for this piece of work.";
    expect(addPendingPersonLines(proj, SESSION, [other])).toBe(true);
    const step = await report(proj, "awaiting-approval", CLI);
    expect(step.change_notices).toEqual([other]);
    expect(step.change_notices_note).toStartWith(NOTE);
    expect(beforeBox(proj, gateBox())?.question).toBe([QUESTION, producedOf(step), ...lines].join("\n\n"));
  });

  test.each(["not left out", "left out before the box", "left out while the box stands open"])("the offer to leave a folder out, still waiting, the folder %s: the box shows it while it is not, and the answer takes the gate's lines and the offer", async (state) => {
    const lines = await gateLines();
    const offer = buildSourceOffer({ why: "there are more of them than AI-DLC can check. Most of what it met is in data (60 files)", path: "data", kind: "folder", repair: "" }) as string;
    const proj = await atGate();
    const step = await report(proj, "awaiting-approval", CLI);
    expect(addPendingPersonLines(proj, SESSION, [offer])).toBe(true);
    const leaveOut = (): void => writeFileSync(join(proj, ".aidlc-source-paths.json"), '{ "version": 1, "paths": [], "exclude": ["data"] }\n');
    if (state === "left out before the box") leaveOut();
    const shown = beforeBox(proj, gateBox()) as Box;
    expect(shown.question).toBe([QUESTION, producedOf(step), ...lines, ...(state === "left out before the box" ? [] : [offer])].join("\n\n"));
    if (state === "left out while the box stands open") leaveOut();
    answered(proj, shown, "Request Changes");
    const kept = existsSync(join(proj, KEPT)) ? readFileSync(join(proj, KEPT), "utf-8") : "";
    for (const line of [...lines, offer]) expect(kept).not.toContain(JSON.stringify(line).slice(1, -1));
  });

  test("a box that is another question open in this chat is left as the agent wrote it", async () => {
    const proj = await atGate();
    await report(proj, "awaiting-approval", CLI);
    // It offers Approve, so only its being an open logged question keeps the stage's line out of it.
    const asked = await exec([process.execPath, join(dirname(ORCHESTRATE), "aidlc-log.ts"), "decision", "--stage", STAGE,
      "--decision", "Should the command be named greet?", "--options", "Approve,Use hello", "--project-dir", proj], { cwd: proj, env: env(proj, { env: CLI }) });
    expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
    const box = { ...gateBox("Should the command be named greet?"), options: [{ label: "Approve", description: "" }, { label: "Use hello", description: "" }] };
    expect(beforeBox(proj, box)).toBeNull();
    expect(beforeBox(proj, box, SDK)).toBeNull();
  });

  test("the answer is recorded with the box as shown, approves the gate with no second ask, and the same after the lines aged out", async () => {
    const lines = await gateLines();
    for (const aged of [false, true]) {
      const proj = await atGate();
      const produced = producedOf(await report(proj, "awaiting-approval", CLI));
      const shown = beforeBox(proj, gateBox())!;
      if (aged) ageKeptLines(proj);
      answered(proj, shown, "Approve");
      const rows = readAuditShardEvents(proj);
      const replied = rows.filter((row) => row.event === "QUESTION_REPLIED");
      // The audit keeps a field on one line, its line breaks written as \n.
      expect(replied.map((row) => auditBlockField(row.block, "Question"))).toEqual([[QUESTION, produced, ...lines].join("\\n\\n")]);
      expect(rows.some((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Source") === "picker")).toBe(true);
      const approved = await report(proj, "approved", CLI, ["--user-input", "Approve"]);
      expect(approved.kind, JSON.stringify(approved)).not.toBe("error");
      expect(auditText(proj)).toContain("GATE_APPROVED");
      expect(heard(approved)).not.toContain("no git");
    }
  });
});

// A landing settled by hand under Continue automatically keeps its line for the reply the person reads, marked `tool`.
// Where the box can carry it, the next stage gate's box shows it after the gate's own lines when both fit, and its
// answer takes it; otherwise a stop that ends the turn shows it. Never both, and never lost.
describe("t-gate-notice-in-box: a marked line kept for the reply goes in the gate's box, else at the turn's end", () => {
  const LANDED = "Landed Unit beta with src/shared.ts settled by hand against what was already on main. " +
    "`git show 1234567 -- src/shared.ts` shows how, and `git revert 1234567` undoes the landing.";
  const waits = (proj: string, line = LANDED): boolean =>
    existsSync(join(proj, KEPT)) &&
    (JSON.parse(readFileSync(join(proj, KEPT), "utf-8")) as { lines: Array<{ line: string }> }).lines.some((entry) => entry.line === line);

  // The landing's line as the merge keeps it.
  function keep(proj: string, line = LANDED): void {
    expect(addPendingPersonLines(proj, SESSION, [line], { forReply: true })).toBe(true);
    const saved = JSON.parse(readFileSync(join(proj, KEPT), "utf-8")) as { lines: Array<Record<string, unknown>> };
    for (const entry of saved.lines) if (entry.line === line) entry.tool = true;
    writeFileSync(join(proj, KEPT), `${JSON.stringify(saved)}\n`);
  }

  // Claude Code's Stop hook when the agent ends its turn at the gate.
  function stopped(proj: string): string {
    const result = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "continue-workflow"], {
      cwd: proj, env: env(proj, { env: CLI }), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false, session_id: SESSION, cwd: proj }),
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }
  const shownAtStop = (line = LANDED): string => JSON.stringify({ systemMessage: line });

  test("after the gate's own lines when both fit; the answer takes it, and the stop then shows nothing", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    const step = await report(proj, "awaiting-approval", CLI);
    expect(heard(step)).not.toContain("Landed Unit beta");
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, producedOf(step), ...lines, LANDED].join("\n\n"));
    expect(waits(proj)).toBe(true);
    answered(proj, shown, "Request Changes");
    expect(waits(proj)).toBe(false);
    expect(stopped(proj)).toBe("");
  });

  // Seen on Claude Code: a line kept for the reply that its writer did not mark rode the steps to the agent, which
  // asked in its box with no message before it. Every line kept for the reply is the box's or the stop's to show.
  test("one its writer did not mark goes after the gate's own lines too, and the answer takes it", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    expect(addPendingPersonLines(proj, SESSION, [LANDED], { forReply: true })).toBe(true);
    const step = await report(proj, "awaiting-approval", CLI);
    expect(heard(step)).not.toContain("Landed Unit beta");
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, producedOf(step), ...lines, LANDED].join("\n\n"));
    answered(proj, shown, "Request Changes");
    expect(waits(proj)).toBe(false);
    expect(stopped(proj)).toBe("");
  });

  test("after what the stage produced alone when the gate has none of its own lines left to say, and the answer takes it", async () => {
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    answered(proj, beforeBox(proj, gateBox())!, "Request Changes");
    keep(proj);
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, produced, LANDED].join("\n\n"));
    answered(proj, shown, "Request Changes");
    expect(waits(proj)).toBe(false);
  });

  // A landing that settled many files by hand names them all, so its line can be longer than the box has room for.
  const MANY_FILES = `Landed Unit beta with ${Array.from({ length: 130 }, (_, i) => `src/part-${i + 1}.ts`).join(", ")} ` +
    "settled by hand against what was already on main. `git show 1234567 --stat` shows how, and `git revert 1234567` " +
    "undoes the landing.";

  test("a reply line past the room beside the gate's own: the box shows the gate's lines alone, the answer leaves the reply line, and the stop shows it once", async () => {
    expect(MANY_FILES.length).toBeGreaterThan(1900);
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj, MANY_FILES);
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, produced, ...lines].join("\n\n"));
    answered(proj, shown, "Request Changes");
    expect(waits(proj, MANY_FILES)).toBe(true);
    expect(stopped(proj)).toBe(shownAtStop(MANY_FILES));
    expect(stopped(proj)).toBe("");
  });

  // The box main shows comes first: what the stage produced gives way before a reply line that fits only without it.
  test("a reply line that fits beside the gate's own only without what the stage produced: the box is main's, and the answer takes it", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    const room = 2000 - [QUESTION, ...lines].join("\n\n").length - 2;
    const lead = "Landed Unit beta with src/shared.ts settled by hand. ";
    const band = `${lead}${"x".repeat(room - lead.length)}`;
    expect([QUESTION, ...lines, band].join("\n\n").length).toBe(2000);
    keep(proj, band);
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    expect([QUESTION, produced, ...lines].join("\n\n").length).toBeLessThan(2000);
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).toBe([QUESTION, ...lines, band].join("\n\n"));
    answered(proj, shown, "Request Changes");
    expect(waits(proj, band)).toBe(false);
    expect(stopped(proj)).toBe("");
  });

  test("a reply line past the room with no gate lines left: the box shows what the stage produced alone and the stop shows the line once", async () => {
    const proj = await atGate();
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    answered(proj, beforeBox(proj, gateBox())!, "Request Changes");
    keep(proj, MANY_FILES);
    expect(beforeBox(proj, gateBox())?.question).toBe([QUESTION, produced].join("\n\n"));
    expect(stopped(proj)).toBe(shownAtStop(MANY_FILES));
  });

  test("an agent question past the room: the box goes out as written, the line waits, and the stop shows it once", async () => {
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    const long = `${QUESTION} ${"x".repeat(2000 - QUESTION.length - 1)}`;
    expect(beforeBox(proj, gateBox(long))).toBeNull();
    expect(waits(proj)).toBe(true);
    expect(stopped(proj)).toBe(shownAtStop());
    expect(stopped(proj)).toBe("");
  });

  test("a box never answered (Esc): the stop shows it once", async () => {
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    expect(beforeBox(proj, gateBox())?.question).toContain(LANDED);
    expect(stopped(proj)).toBe(shownAtStop());
    expect(waits(proj)).toBe(false);
  });

  // The box shows its lines itself, so the agent hears of them with the person's next message
  // (t-shown-lines-told-to-the-agent), whichever way the box ends. Claude Code hands an answered box back as it was
  // shown, lines and all (2.1.358), so an answer hands nothing more; none of AI-DLC's hooks runs on Esc, which hands nothing of the box.
  const TOLD = "AI-DLC itself showed the person";
  const told = (...lines: string[]): string => lines.length === 1
    ? `Before this message AI-DLC itself showed the person this line:\n${lines[0]}\n` +
      "Their message may answer it. This line was shown to the person already; act on it only where their message asks for that."
    : `Before this message AI-DLC itself showed the person these lines:\n${lines.join("\n")}\n` +
      "Their message may answer them. These lines were shown to the person already; act on them only where their message asks for that.";
  const types = (proj: string, prompt: string): string => personTurn(proj, { hook_event_name: "UserPromptSubmit", prompt });
  const listed = (proj: string): string[] => existsSync(join(proj, KEPT))
    ? (JSON.parse(readFileSync(join(proj, KEPT), "utf-8")) as { said: string[] }).said : [];

  test("answered: nothing of what stood in the box is handed, and no line is left on the list of those shown", async () => {
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    const handed = answered(proj, beforeBox(proj, gateBox())!, "Request Changes");
    expect(handed).toContain("is on record as ");
    expect(handed).not.toContain(TOLD);
    expect(listed(proj)).toEqual([]);
    expect(types(proj, "make it shorter")).not.toContain(TOLD);
  });

  test("answered in a turn that showed a line under a call too: that line is handed, and nothing of the box", async () => {
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    const moved = "Moved to Requirements Analysis; skipped Feasibility & Constraints. You can go back to Feasibility & Constraints any time.";
    expect(addPendingPersonLines(proj, SESSION, [moved], { tool: true })).toBe(true);
    const shell = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "rebuild-stage-graph"], {
      cwd: proj, env: env(proj, { env: CLI }), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: SESSION, cwd: proj, tool_name: "Bash",
        tool_input: { command: "git status --short" }, tool_response: { stdout: "", stderr: "", interrupted: false } }),
    });
    expect(shell.stdout.trim(), shell.stderr).toBe(shownAtStop(moved));
    const shown = beforeBox(proj, gateBox())!;
    expect(shown.question).not.toContain(moved);
    const handed = answered(proj, shown, "Request Changes");
    expect(handed.endsWith(`\n${told(moved)}`), handed).toBe(true);
  });

  test("closed with Esc and own words typed: what the box held is handed with them; the reply line still waits, is shown once more and handed once more", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    beforeBox(proj, gateBox());
    const handed = types(proj, "undo that");
    expect(handed.endsWith(`\n${told(...lines, LANDED)}`), handed).toBe(true);
    expect(waits(proj)).toBe(true);
    expect(stopped(proj)).toBe(shownAtStop());
    const again = types(proj, "yes, undo it");
    expect(again.endsWith(`\n${told(LANDED)}`), again).toBe(true);
    expect(types(proj, "thanks")).not.toContain(TOLD);
  });

  test("ran out with nobody answering: the lines are off the waiting list, as before, and handed with the next message", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    expect(answered(proj, beforeBox(proj, gateBox())!, null)).not.toContain(TOLD);
    expect(waits(proj)).toBe(false);
    const handed = types(proj, "undo that");
    expect(handed.endsWith(`\n${told(...lines, LANDED)}`), handed).toBe(true);
  });

  test("a box filled twice before the person writes: each line handed once", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    beforeBox(proj, gateBox());
    beforeBox(proj, gateBox());
    const handed = types(proj, "undo that");
    expect(handed.endsWith(`\n${told(...lines, LANDED)}`), handed).toBe(true);
  });

  test("held by a box and then shown as the turn ended, before the person writes: handed once", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    beforeBox(proj, gateBox());
    expect(stopped(proj)).toBe(shownAtStop());
    const handed = types(proj, "undo that");
    expect(handed.endsWith(`\n${told(...lines, LANDED)}`), handed).toBe(true);
    expect(types(proj, "thanks")).not.toContain(TOLD);
  });

  // Only a box of the gate's kind says anything of the lines a gate's box held: another question's box never held them.
  test("the box of another open question answered next: what the gate's box held is handed with that answer", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    beforeBox(proj, gateBox());
    const asked = await exec([process.execPath, join(dirname(ORCHESTRATE), "aidlc-log.ts"), "decision", "--stage", STAGE,
      "--decision", "Should the command be named greet?", "--options", "Use greet,Use hello", "--project-dir", proj], { cwd: proj, env: env(proj, { env: CLI }) });
    expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
    const box = { ...gateBox("Should the command be named greet?"), options: [{ label: "Use greet", description: "" }, { label: "Use hello", description: "" }] };
    expect(beforeBox(proj, box)).toBeNull();
    const handed = answered(proj, box, "Use greet");
    expect(handed.endsWith(`\n${told(...lines, LANDED)}`), handed).toBe(true);
  });

  test("only what the box held is handed: not a reply line it had no room for, not the line of what the stage produced", async () => {
    const lines = await gateLines();
    const proj = await atGate();
    keep(proj, MANY_FILES);
    const produced = producedOf(await report(proj, "awaiting-approval", CLI));
    expect(beforeBox(proj, gateBox())!.question).toBe([QUESTION, produced, ...lines].join("\n\n"));
    const handed = types(proj, "go on");
    expect(handed.endsWith(`\n${told(...lines)}`), handed).toBe(true);
  });

  // The person's own hook can replace the box after ours filled it: what comes back never held the lines.
  test("a box that comes back without the lines it was filled with: nobody saw them, so nothing is handed and they still wait", async () => {
    const proj = await atGate();
    keep(proj);
    await report(proj, "awaiting-approval", CLI);
    beforeBox(proj, gateBox());
    expect(listed(proj).filter((entry) => entry.endsWith(LANDED))).toHaveLength(1);
    expect(answered(proj, gateBox(), "Request Changes")).not.toContain(TOLD);
    expect(listed(proj)).toEqual([]);
    expect(waits(proj)).toBe(true);
    expect(types(proj, "go on")).not.toContain(TOLD);
    expect(stopped(proj)).toBe(shownAtStop());
  });
});

// With Continue automatically the person asked the agent to go on by itself, so the line does not tell them it did.
describe("t-gate-notice-in-box: nobody asked at a Construction gate", () => {
  test("the line says so when each checkpoint is reviewed, and reads as all answered with Continue automatically", async () => {
    for (const mode of ["gated", "autonomous"]) {
      const proj = createOrchestrationTestProject();
      projects.push(proj);
      const state = readFileSync(join(FIXTURES_DIR, "state-construction.md"), "utf-8")
        .replace("- **Revision Count**: 0", `- **Revision Count**: 0\n- **Construction Autonomy Mode**: ${mode}`)
        .replace("- [-] functional-design", "- [x] functional-design")
        .replace("- [ ] ci-pipeline", "- [?] ci-pipeline")
        .replace("- **Current Stage**: functional-design", "- **Current Stage**: ci-pipeline");
      expect(state).toContain("- [?] ci-pipeline");
      await unaskedStage(proj, {
        state, stage: "ci-pipeline", phase: "construction",
        files: { "ci-pipeline-questions.md": "# Questions\n\n## Q1. Which runner?\n\nA. One\nX. Other\n\n[Answer]: A\n" },
      });
      expect(beforeBox(proj, gateBox(), SDK)?.question).toContain(
        `ci-pipeline-questions.md (1 question, ${mode === "gated" ? "which I answered without asking you" : "all answered"}), in `,
      );
    }
  });
});
