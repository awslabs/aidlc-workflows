// covers: function:autonomousReviewStop, function:unitReceiptOnlyStep, function:reviewVerdictStep, subcommand:aidlc-orchestrate:next, subcommand:aidlc-state:unit, audit:UNIT_COMPLETED
//
// Issue #4072: under "Continue automatically", a Unit's design stage whose last
// review pass came back NOT-READY with a Major finding was completed and the
// walk went on, with nobody asked. A spent review budget with an open Critical
// or Major finding is a failure, and org.md keeps failures with the person.
// So `next` stops for the person with the findings listed and three ways on
// (accept the risk, carry them forward, one more review pass), and `unit
// complete`, serial or in a wave, refuses to settle the Unit past that stop.
// Only Minor findings, and a walk that is not autonomous, go on as before.
//
// Mechanism: cli. Every step drives the real aidlc-state.ts, aidlc-log.ts and
// aidlc-orchestrate.ts against a seeded Construction fixture, and the person's
// reply goes through the shipped human-turn hook.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  runOrchestrateNext,
  seedAnsweredUnitQuestions,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename,
  auditBlockField,
  findStageBySlug,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks are not this file's subject (t-checks-before-review).
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const SLUG = "functional-design";
const FIRST = "platform-foundation";
const SEPARATOR = "\u2014";
const STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];
const SESSION = "stop";
const ACCEPT = `unit complete --stage ${SLUG} --unit ${FIRST} --open-findings accept-risk --message <id>`;
const CARRY = `unit complete --stage ${SLUG} --unit ${FIRST} --open-findings carry-forward --message <id>`;

type Autonomy = "autonomous" | "gated";
type Walk = "unit-major" | "stage-major without skeleton";

// The issue's workflow: classic, solo, checkpoints on, serial, in its first
// per-Unit stage; one Unit at a time, or stage by stage as a wave.
function state(autonomy: Autonomy, walk: Walk): string {
  const stageMajor = walk !== "unit-major";
  return `# AI-DLC State Tracking

## Project Information
- **Project**: autonomous not-ready stop
- **Project Type**: Greenfield
- **Scope**: classic
- **State Version**: 8

## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: ${stageMajor ? "stage-major" : "unit-major"}
- **Unit Ownership**: solo
- **Construction Checkpoints**: enabled
- **Construction Execution**: ${stageMajor ? "swarm" : "serial"}
- **Construction Autonomy Mode**: ${autonomy}

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
${STAGES.map((stage) => `- [${stage === SLUG ? "-" : " "}] ${stage} ${SEPARATOR} EXECUTE`).join("\n")}
- [ ] build-and-test ${SEPARATOR} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${SLUG}
- **Status**: Running
`;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  return env;
}

function run(tool: string, args: string[], proj: string): { rc: number; out: string } {
  const r = spawnSync(BUN, [tool, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: cleanEnv(),
  });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function directiveOf(out: string): Record<string, unknown> {
  const line = out.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
  return line ? JSON.parse(line) as Record<string, unknown> : {};
}

let nexts: string[] = [];
function next(proj: string): Record<string, unknown> {
  const directive = runOrchestrateNext(ORCHESTRATE, proj, [], { env: cleanEnv() }).directive ?? {};
  nexts.push(JSON.stringify(directive));
  return directive;
}

// unit complete's artifact check is a subject here, so the suite-wide
// artifact-guard skip is cleared per spawn, as in t260.
function unitVerb(proj: string, action: string, extra: string[] = []): { rc: number; out: string } {
  const env = cleanEnv();
  delete env.AIDLC_SKIP_ARTIFACT_GUARD;
  const r = spawnSync(
    BUN,
    [STATE, "unit", action, "--stage", SLUG, "--unit", FIRST, ...extra, "--project-dir", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function writeUnitArtifacts(proj: string): void {
  const dir = join(seededRecordDir(proj), "construction", FIRST, SLUG);
  mkdirSync(dir, { recursive: true });
  for (const name of findStageBySlug(SLUG)!.produces ?? []) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name}\n${FIRST} design\n`, "utf-8");
  }
}

// One review pass through the logger: the request, the reviewer's file, the
// verdict. A NOT-READY pass names one finding at `severity`. `asked` names the
// message the person asked for a pass past the budget in.
function reviewPass(
  proj: string,
  iteration: number,
  verdict: "READY" | "NOT-READY",
  severity = "Major",
  asked?: string,
): Record<string, unknown> {
  const stage = findStageBySlug(SLUG)!;
  const reviewer = stage.reviewer!;
  const args = ["review", "--stage", SLUG, "--reviewer", reviewer, "--unit", FIRST, "--iteration", String(iteration)];
  const requested = run(LOG, [...args, ...(asked ? ["--person-asked", "--message", asked] : [])], proj);
  expect(requested.rc, requested.out).toBe(0);
  const { reviewFile } = directiveOf(requested.out) as { reviewFile: string };
  mkdirSync(dirname(join(proj, reviewFile)), { recursive: true });
  const findings = verdict === "READY"
    ? "No blocking findings.\n"
    : "| ID | Severity | Location | Finding | Required action | Status |\n|---|---|---|---|---|---|\n" +
      `| R-0${iteration} | ${severity} | ${artifactFilename(stage.produces![0])} | A rule is missing. | Add it. | New |\n`;
  writeFileSync(join(proj, reviewFile), `**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Iteration:** ${iteration}\n\n` +
    `### Findings\n\n${findings}`);
  const recorded = run(LOG, [...args, "--verdict", verdict], proj);
  expect(recorded.rc, recorded.out).toBe(0);
  return directiveOf(recorded.out);
}

// Both passes NOT-READY at `severity`, the agent repairing a document between
// them, as the issue's run did. Returns the last verdict's output.
function spendReviews(proj: string, severity = "Major"): Record<string, unknown> {
  reviewPass(proj, 1, "NOT-READY", severity);
  const stage = findStageBySlug(SLUG)!;
  writeFileSync(
    join(seededRecordDir(proj), "construction", FIRST, SLUG, artifactFilename(stage.produces![0])),
    `# ${stage.produces![0]}\n${FIRST} design, repaired after pass 1\n`,
    "utf-8",
  );
  return reviewPass(proj, 2, "NOT-READY", severity);
}

// The person types `prompt`; the shipped human-turn hook keeps it. Returns the
// id of the message it kept.
function humanTurn(proj: string, prompt: string): string {
  const env: NodeJS.ProcessEnv = { ...cleanEnv(), AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  const result = spawnSync(BUN, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const id = turn === undefined ? null : auditBlockField(turn.block, "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}

// The engine's times are to the second: a reply after the last review
// request counts from the next second on.
const tick = () => Bun.sleepSync(1100);

let proj = "";
afterEach(() => {
  if (proj) cleanupTestProject(proj);
  proj = "";
  nexts = [];
});

function project(autonomy: Autonomy, walk: Walk = "unit-major"): string {
  proj = createOrchestrationTestProject();
  writeFileSync(seededStateFile(proj), state(autonomy, walk), "utf-8");
  seedBoltDag(proj, [FIRST, "orders-api"]);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic" }, proj);
  return proj;
}

// The Unit's turn on its stage: routed, files written, reviews spent.
function toTheStop(autonomy: Autonomy, severity = "Major"): Record<string, unknown> {
  project(autonomy);
  const first = next(proj);
  expect(first.kind, nexts.join("\n")).toBe("run-stage");
  expect(first.stage).toBe(SLUG);
  expect(first.unit).toBe(FIRST);
  writeUnitArtifacts(proj);
  return spendReviews(proj, severity);
}

function stepText(step: Record<string, unknown>): string {
  return JSON.stringify(step);
}

function expectStop(step: Record<string, unknown>, id = "R-02", severity = "Major"): void {
  expect(step.kind, nexts.join("\n")).toBe("print");
  const text = stepText(step);
  expect(text, nexts.join("\n")).toContain(`${id} (${severity})`);
  expect(text).toContain("A rule is missing.");
  expect(text).toContain(ACCEPT);
  expect(text).toContain(CARRY);
  expect(text).toContain("--person-asked --message <id>");
  expect(text).not.toContain("its completion is not recorded");
  const offers = step.offers as Array<{ choices: Array<{ label: string; command?: string }> }> | undefined;
  expect(offers?.[0]?.choices.map((choice) => choice.label)).toEqual([
    "Accept the risk",
    "Carry them forward",
    "One more review pass",
  ]);
}

function movesOn(): void {
  const after = next(proj);
  expect(after.kind, nexts.join("\n")).toBe("run-stage");
  expect(after.stage, nexts.join("\n")).toBe("nfr-requirements");
  expect(after.unit).toBe(FIRST);
}

function completedRow() {
  return readAuditShardEvents(proj).filter((row) => row.event === "UNIT_COMPLETED").at(-1);
}

describe("t-autonomous-not-ready-stop: autonomous, last pass NOT-READY with an open Major finding (#4072)", () => {
  test("the verdict's step names next, not the Unit's completion", () => {
    const verdict = toTheStop("autonomous");
    expect(String(verdict.agent_note), nexts.join("\n")).toMatch(
      /^No further review pass follows: run `[^`]*orchestrate next` and follow the step it returns/,
    );
  });

  test("next stops for the person with the findings and three choices, and says the same again", () => {
    toTheStop("autonomous");
    const step = next(proj);
    expectStop(step);
    expect(next(proj)).toEqual(step);
  });

  test("a Unit already started gets the same stop, with the verdict's step naming next only", () => {
    project("autonomous");
    expect(next(proj).unit, nexts.join("\n")).toBe(FIRST);
    expect(unitVerb(proj, "start").rc).toBe(0);
    writeUnitArtifacts(proj);
    const verdict = spendReviews(proj);
    expect(String(verdict.agent_note)).not.toContain("unit complete");
    expectStop(next(proj));
  });

  test("an open Critical finding stops the same way", () => {
    toTheStop("autonomous", "Critical");
    expectStop(next(proj), "R-02", "Critical");
  });

  test("unit complete refuses past the stop, naming the person's three choices", () => {
    toTheStop("autonomous");
    expect(unitVerb(proj, "start").rc).toBe(0);
    const refused = unitVerb(proj, "complete");
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("R-02 (Major)");
    expect(refused.out).toContain("--open-findings accept-risk --message <id>");
    expect(refused.out).toContain("--open-findings carry-forward --message <id>");
    expect(refused.out).toContain("--person-asked --message <id>");
    expect(completedRow()).toBeUndefined();
    expectStop(next(proj));
  });

  test("the person's choice needs their message, sent after the verdict", () => {
    toTheStop("autonomous");
    const unproved = unitVerb(proj, "complete", ["--open-findings", "accept-risk"]);
    expect(unproved.rc, unproved.out).not.toBe(0);
    expect(unproved.out).toContain("--message <id>");
    const unknown = unitVerb(proj, "complete", ["--open-findings", "keep-going", "--message", "x"]);
    expect(unknown.rc, unknown.out).not.toBe(0);
    expect(unknown.out).toContain("accept-risk or carry-forward");
    expect(completedRow()).toBeUndefined();
  });

  test("a message sent before the last review was requested does not answer the stop", () => {
    project("autonomous");
    expect(next(proj).unit, nexts.join("\n")).toBe(FIRST);
    writeUnitArtifacts(proj);
    tick();
    const early = humanTurn(proj, "Accept the risk");
    tick();
    // classic's advisory review has one pass, so this NOT-READY spends it.
    reviewPass(proj, 1, "NOT-READY");
    expectStop(next(proj), "R-01");
    const refused = unitVerb(proj, "complete", ["--open-findings", "accept-risk", "--message", early]);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain(`message ${early} was sent before the review was last requested`);
    expect(completedRow()).toBeUndefined();
  });

  test("the person accepts the risk: the completion records it with the findings, and the Unit moves on", () => {
    toTheStop("autonomous");
    tick();
    const yes = humanTurn(proj, "Accept the risk");
    const done = unitVerb(proj, "complete", ["--open-findings", "accept-risk", "--message", yes]);
    expect(done.rc, done.out).toBe(0);
    const row = completedRow()!;
    expect(auditBlockField(row.block, "Open Findings")).toBe("Accepted risk");
    // The first pass's finding is still open beside the last pass's.
    expect(auditBlockField(row.block, "Findings")).toBe("R-01 (Major), R-02 (Major)");
    expect(auditBlockField(row.block, "Message")).toBe(yes);
    movesOn();
  });

  test("the person carries them forward, the Unit started: the completion records it, and the Unit moves on", () => {
    toTheStop("autonomous");
    expect(unitVerb(proj, "start").rc).toBe(0);
    tick();
    const yes = humanTurn(proj, "Carry them forward");
    const done = unitVerb(proj, "complete", ["--open-findings", "carry-forward", "--message", yes]);
    expect(done.rc, done.out).toBe(0);
    expect(auditBlockField(completedRow()!.block, "Open Findings")).toBe("Carried forward");
    movesOn();
  });

  test("the person asks for one more pass: it runs past the budget, and a READY lets the Unit move on as usual", () => {
    toTheStop("autonomous");
    tick();
    const again = humanTurn(proj, "One more review pass");
    reviewPass(proj, 3, "READY", "Major", again);
    const step = next(proj);
    expect(step.kind, nexts.join("\n")).toBe("print");
    expect(String(step.message)).toContain("its completion is not recorded");
    expect(unitVerb(proj, "start").rc).toBe(0);
    const done = unitVerb(proj, "complete");
    expect(done.rc, done.out).toBe(0);
    expect(auditBlockField(completedRow()!.block, "Open Findings")).toBeNull();
    movesOn();
  });

  test("one more pass that is NOT-READY again stops again, with that pass's finding", () => {
    toTheStop("autonomous");
    tick();
    const again = humanTurn(proj, "One more review pass");
    reviewPass(proj, 3, "NOT-READY", "Major", again);
    expectStop(next(proj), "R-03");
  });
});

describe("t-autonomous-not-ready-stop: what goes on as before", () => {
  test("autonomous with only a Minor finding open: next names start then complete, and the Unit moves on", () => {
    toTheStop("autonomous", "Minor");
    const step = next(proj);
    expect(step.kind, nexts.join("\n")).toBe("print");
    expect(String(step.message)).toContain("its completion is not recorded");
    expect(step.offers).toBeUndefined();
    expect(unitVerb(proj, "start").rc).toBe(0);
    const done = unitVerb(proj, "complete");
    expect(done.rc, done.out).toBe(0);
    movesOn();
  });

  test("a gated walk with the Major finding open: next names start then complete, and the Unit moves on", () => {
    toTheStop("gated");
    const step = next(proj);
    expect(step.kind, nexts.join("\n")).toBe("print");
    expect(String(step.message)).toContain("its completion is not recorded");
    expect(stepText(step)).not.toContain("--open-findings");
    expect(unitVerb(proj, "start").rc).toBe(0);
    const done = unitVerb(proj, "complete");
    expect(done.rc, done.out).toBe(0);
    movesOn();
  });

  test("a choice with nothing to decide is refused", () => {
    toTheStop("autonomous", "Minor");
    tick();
    const yes = humanTurn(proj, "Accept the risk");
    const refused = unitVerb(proj, "complete", ["--open-findings", "accept-risk", "--message", yes]);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("no open Critical or Major finding");
  });
});

describe("t-autonomous-not-ready-stop: a stage run as a wave", () => {
  test("unit complete --wave refuses past the stop, and the person's choice completes it", () => {
    project("autonomous", "stage-major without skeleton");
    seedAnsweredUnitQuestions(proj, SLUG, [FIRST, "orders-api"]);
    const first = next(proj);
    expect(first.kind, nexts.join("\n")).toBe("run-stage");
    expect(first.wave, nexts.join("\n")).toBeDefined();
    writeUnitArtifacts(proj);
    spendReviews(proj);
    const refused = unitVerb(proj, "complete", ["--wave"]);
    expect(refused.rc, refused.out).not.toBe(0);
    expect(refused.out).toContain("R-02 (Major)");
    expect(refused.out).toContain("--wave --open-findings accept-risk --message <id>");
    tick();
    const yes = humanTurn(proj, "Carry them forward");
    const done = unitVerb(proj, "complete", ["--wave", "--open-findings", "carry-forward", "--message", yes]);
    expect(done.rc, done.out).toBe(0);
    expect(auditBlockField(completedRow()!.block, "Open Findings")).toBe("Carried forward");
  });
});
