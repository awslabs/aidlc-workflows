// covers: function:unitReceiptOnlyStep, function:unitReviewStep, function:reviewVerdictStep, subcommand:aidlc-orchestrate:next, subcommand:aidlc-state:unit, audit:UNIT_COMPLETED
//
// Issue #2021: a new solo workflow (Construction Checkpoints on, unit-major,
// autonomous) where the agent writes a Unit's files but never runs the Unit's
// start and completion receipts. Every `next` used to hand back the same
// Unit's stage, so the agent looped. Each `next` here is recorded and the Unit
// must leave its stage on the step `next` names.
//
// The same holds stage by stage with the Units built in parallel when the
// work has a walking skeleton: its first Unit is walked through its stages
// alone, as one Unit at a time walks them, so its receipts are owed the same
// way. Without a skeleton the design stage runs as a wave, whose Units settle
// through `unit complete --wave`, and no serial receipt is named.
//
// Mechanism: cli. Every step drives the real aidlc-state.ts, aidlc-log.ts and
// aidlc-orchestrate.ts against a seeded Construction fixture.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
import { artifactFilename, findStageBySlug } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const SLUG = "functional-design";
const FIRST = "platform-foundation";
const START = `unit start --stage ${SLUG} --unit ${FIRST}`;
const COMPLETE = `unit complete --stage ${SLUG} --unit ${FIRST}`;
const SEPARATOR = "\u2014";
const STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];

// How Construction walks the Units: one at a time, or stage by stage with the
// Units built in parallel, with or without a walking skeleton.
type Walk = "unit-major" | "stage-major with skeleton" | "stage-major without skeleton";

// The issue's workflow: classic, greenfield, solo, checkpoints on, unit-major,
// serial, autonomous, in its first per-Unit stage. Stage by stage, the Units
// are built in parallel (swarm); with the skeleton the walk has no autonomy
// answer yet (it is offered after the skeleton's checkpoint), and without it
// the answer is in, so no autonomy question comes first.
function state(reviewOverride: string | null, walk: Walk = "unit-major"): string {
  const stageMajor = walk !== "unit-major";
  const autonomy = walk === "stage-major with skeleton" ? "" : "- **Construction Autonomy Mode**: autonomous\n";
  return `# AI-DLC State Tracking

## Project Information
- **Project**: checkpoint unit receipt step
- **Project Type**: Greenfield
- **Scope**: classic
- **State Version**: 8

## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: ${walk === "stage-major with skeleton" ? "on" : "off"}
- **Construction Iteration**: ${stageMajor ? "stage-major" : "unit-major"}
- **Unit Ownership**: solo
- **Construction Checkpoints**: enabled
- **Construction Execution**: ${stageMajor ? "swarm" : "serial"}
${autonomy}${reviewOverride === null ? "" : `- **Review Override**: ${reviewOverride}\n`}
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

// Every `next` of a case, in order, for the failure message.
let nexts: string[] = [];
function next(proj: string): Record<string, unknown> {
  const directive = runOrchestrateNext(ORCHESTRATE, proj, [], { env: cleanEnv() }).directive ?? {};
  nexts.push(JSON.stringify({
    kind: directive.kind, stage: directive.stage, unit: directive.unit, message: directive.message,
  }));
  return directive;
}

// unit complete's artifact check is a subject here, so the suite-wide
// artifact-guard skip is cleared per spawn, as in t260.
function unitVerb(proj: string, action: string, unit: string, slug = SLUG): { rc: number; out: string } {
  const env = cleanEnv();
  delete env.AIDLC_SKIP_ARTIFACT_GUARD;
  const r = spawnSync(
    BUN,
    [STATE, "unit", action, "--stage", slug, "--unit", unit, "--project-dir", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function writeUnitArtifacts(proj: string, unit: string, slug = SLUG): void {
  const dir = join(seededRecordDir(proj), "construction", unit, slug);
  mkdirSync(dir, { recursive: true });
  for (const name of findStageBySlug(slug)!.produces ?? []) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name}\n${unit} design\n`, "utf-8");
  }
}

// The Unit's review as the reviewer agent records it: the request, the review
// file, then the verdict, one pass per verdict. A NOT-READY pass names a
// finding and the agent repairs a document before the next pass. Returns what
// each verdict printed, in order.
function reviewThroughLog(
  proj: string,
  unit: string,
  verdicts: Array<"READY" | "NOT-READY"> = ["READY"],
  slug = SLUG,
): Array<Record<string, unknown>> {
  const stage = findStageBySlug(slug)!;
  const reviewer = stage.reviewer!;
  const printed: Array<Record<string, unknown>> = [];
  verdicts.forEach((verdict, index) => {
    const iteration = String(index + 1);
    const args = ["review", "--stage", slug, "--reviewer", reviewer, "--unit", unit, "--iteration", iteration];
    const requested = run(LOG, args, proj);
    expect(requested.rc, requested.out).toBe(0);
    const { reviewFile } = directiveOf(requested.out) as { reviewFile: string };
    mkdirSync(dirname(join(proj, reviewFile)), { recursive: true });
    const findings = verdict === "READY"
      ? "No blocking findings.\n"
      : "| ID | Severity | Location | Finding | Required action | Status |\n|---|---|---|---|---|---|\n" +
        `| R-0${iteration} | Major | ${artifactFilename(stage.produces![0])} | A rule is missing. | Add it. | New |\n`;
    writeFileSync(join(proj, reviewFile), `**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Iteration:** ${iteration}\n\n` +
      `### Findings\n\n${findings}`);
    const recorded = run(LOG, [...args, "--verdict", verdict], proj);
    expect(recorded.rc, recorded.out).toBe(0);
    printed.push(directiveOf(recorded.out));
    if (verdict === "NOT-READY" && index < verdicts.length - 1) {
      const repaired = join(seededRecordDir(proj), "construction", unit, slug, artifactFilename(stage.produces![0]));
      writeFileSync(repaired, `# ${stage.produces![0]}\n${unit} design, repaired after pass ${iteration}\n`, "utf-8");
    }
  });
  return printed;
}

let proj = "";
afterEach(() => {
  if (proj) cleanupTestProject(proj);
  proj = "";
  nexts = [];
});

function project(reviewOverride: string | null, walk: Walk = "unit-major"): string {
  proj = createOrchestrationTestProject();
  writeFileSync(seededStateFile(proj), state(reviewOverride, walk), "utf-8");
  seedBoltDag(proj, [FIRST, "orders-api"]);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic" }, proj);
  return proj;
}

// The agent's turn on the first Unit's stage: it writes the files (and the
// review, when reviews are on) but runs no receipt.
function bodyWithoutReceipts(reviews: boolean): void {
  const first = next(proj);
  expect(first.kind, nexts.join("\n")).toBe("run-stage");
  expect(first.stage).toBe(SLUG);
  expect(first.unit).toBe(FIRST);
  writeUnitArtifacts(proj, FIRST);
  if (reviews) reviewThroughLog(proj, FIRST);
}

function followStep(step: Record<string, unknown>, expected: string[]): void {
  expect(step.kind, nexts.join("\n")).toBe("print");
  const message = String(step.message);
  for (const command of expected) expect(message, nexts.join("\n")).toContain(command);
  for (const command of expected) {
    const action = command.split(" ")[1];
    const result = unitVerb(proj, action, FIRST);
    expect(result.rc, result.out).toBe(0);
  }
  const after = next(proj);
  expect(after.kind, nexts.join("\n")).toBe("run-stage");
  expect(after.stage, nexts.join("\n")).toBe("nfr-requirements");
  expect(after.unit).toBe(FIRST);
}

describe("t-checkpoint-unit-receipt-step: a checkpoint-enabled Unit done without receipts (#2021)", () => {
  test("files and a READY review: next names start then complete, and the Unit moves on", () => {
    project(null);
    bodyWithoutReceipts(true);
    followStep(next(proj), [START, COMPLETE]);
  });

  test("files and no review: next names the review step, not the stage again", () => {
    // From live runs: the Unit's files were written and its review was never
    // recorded, so every `next` handed back the same Unit step ("Now working
    // on <unit>: the <stage> pass.") with nothing about the files or the
    // review. The step names the review the stage is waiting for.
    project(null);
    const first = next(proj);
    expect(first.kind, nexts.join("\n")).toBe("run-stage");
    expect(first.stage).toBe(SLUG);
    writeUnitArtifacts(proj, FIRST);
    const step = next(proj);
    expect(step.kind, nexts.join("\n")).toBe("print");
    const message = String(step.message);
    expect(message).toContain(
      `Unit "${FIRST}"'s Functional Design work is written, but its review was never asked for: request it with`,
    );
    expect(message).toContain(
      `review --stage ${SLUG} --reviewer ${findStageBySlug(SLUG)!.reviewer} --unit ${FIRST} --iteration 1`,
    );
    expect(message).toContain("then record the verdict.");
    // Every later `next` names the same step: no loop back to the stage body.
    expect(next(proj)).toEqual(step);
    reviewThroughLog(proj, FIRST);
    followStep(next(proj), [START, COMPLETE]);
  });

  test("reviews off: next names start then complete, and the Unit moves on", () => {
    project("none");
    bodyWithoutReceipts(false);
    const step = next(proj);
    expect(String(step.message)).toContain("work is written, but its completion is not recorded");
    expect(String(step.message)).not.toContain("reviewed");
    // Every later `next` names the same step until it is run: no loop back to
    // the stage.
    expect(next(proj)).toEqual(step);
    followStep(step, [START, COMPLETE]);
  });

  test("reviews off, the Unit already started: next names only complete", () => {
    project("none");
    expect(next(proj).unit).toBe(FIRST);
    expect(unitVerb(proj, "start", FIRST).rc).toBe(0);
    writeUnitArtifacts(proj, FIRST);
    const step = next(proj);
    expect(String(step.message), nexts.join("\n")).not.toContain(START);
    followStep(step, [COMPLETE]);
  });
});

describe("t-checkpoint-unit-receipt-step: reviews off, work genuinely left keeps the stage", () => {
  // A jump moved the Unit's attempt on: the files on disk are the earlier
  // attempt's, so the stage is handed back (its re-use question runs there).
  test("files from before a jump: next hands back the stage", () => {
    project("none");
    bodyWithoutReceipts(false);
    appendAuditEntry("STAGE_JUMPED", { From: "code-generation", To: SLUG, Stage: SLUG }, proj);
    const d = next(proj);
    expect(d.kind, nexts.join("\n")).toBe("run-stage");
    expect(d.stage).toBe(SLUG);
    expect(d.unit).toBe(FIRST);
  });

  test("a required file missing: next hands back the stage", () => {
    project("none");
    bodyWithoutReceipts(false);
    rmSync(join(seededRecordDir(proj), "construction", FIRST, SLUG, artifactFilename("rules")));
    const d = next(proj);
    expect(d.kind, nexts.join("\n")).toBe("run-stage");
    expect(d.unit).toBe(FIRST);
  });
});

describe("t-checkpoint-unit-receipt-step: stage by stage, the walking skeleton's first Unit done without receipts", () => {
  const NO_FURTHER_PASS = /^No further review pass follows: run `[^`]*orchestrate next` and follow the step it returns/;

  // The agent's turn on the skeleton's first Unit: it writes the files and
  // gets the review, but runs no receipt.
  function skeletonBody(verdicts: Array<"READY" | "NOT-READY">): Array<Record<string, unknown>> {
    project(null, "stage-major with skeleton");
    const first = next(proj);
    expect(first.kind, nexts.join("\n")).toBe("run-stage");
    expect(first.stage).toBe(SLUG);
    expect(first.unit).toBe(FIRST);
    expect(first.wave, nexts.join("\n")).toBeUndefined();
    writeUnitArtifacts(proj, FIRST);
    return reviewThroughLog(proj, FIRST, verdicts);
  }

  test("files and a READY review: the verdict's step names next", () => {
    const [verdict] = skeletonBody(["READY"]);
    expect(String(verdict.agent_note), nexts.join("\n")).toMatch(NO_FURTHER_PASS);
  });

  test("files and a READY review: next names start then complete, and the Unit moves on", () => {
    skeletonBody(["READY"]);
    followStep(next(proj), [START, COMPLETE]);
  });

  // classic caps its reviews at advisory, so a NOT-READY already ends the
  // Unit's review passes, as it does one Unit at a time.
  test("files and NOT-READY at both review passes: each verdict's step names what follows", () => {
    const [firstPass, lastPass] = skeletonBody(["NOT-READY", "NOT-READY"]);
    expect(String(firstPass.agent_note), nexts.join("\n")).toMatch(NO_FURTHER_PASS);
    expect(String(lastPass.agent_note), nexts.join("\n")).toMatch(NO_FURTHER_PASS);
  });

  test("files and NOT-READY at both review passes: next names start then complete, and the Unit moves on", () => {
    skeletonBody(["NOT-READY", "NOT-READY"]);
    followStep(next(proj), [START, COMPLETE]);
  });

  test("the Unit already started: the verdict's step names its completion, then next", () => {
    project(null, "stage-major with skeleton");
    expect(next(proj).unit, nexts.join("\n")).toBe(FIRST);
    const started = unitVerb(proj, "start", FIRST);
    expect(started.rc, started.out).toBe(0);
    writeUnitArtifacts(proj, FIRST);
    const [verdict] = reviewThroughLog(proj, FIRST);
    expect(String(verdict.agent_note), nexts.join("\n")).toMatch(
      new RegExp(`^No further review pass follows: record this Unit's completion with \`[^\`]*${COMPLETE}\`, then run \`[^\`]*orchestrate next\``),
    );
    followStep(next(proj), [COMPLETE]);
  });

  test("the same Unit's next design stage: the verdict's step names next, and next names its start then complete", () => {
    const NEXT_SLUG = "nfr-requirements";
    project(null, "stage-major with skeleton");
    expect(next(proj).unit, nexts.join("\n")).toBe(FIRST);
    writeUnitArtifacts(proj, FIRST);
    reviewThroughLog(proj, FIRST);
    for (const action of ["start", "complete"]) {
      const result = unitVerb(proj, action, FIRST);
      expect(result.rc, result.out).toBe(0);
    }
    const second = next(proj);
    expect(second.kind, nexts.join("\n")).toBe("run-stage");
    expect(second.stage, nexts.join("\n")).toBe(NEXT_SLUG);
    expect(second.unit).toBe(FIRST);
    writeUnitArtifacts(proj, FIRST, NEXT_SLUG);
    const [verdict] = reviewThroughLog(proj, FIRST, ["READY"], NEXT_SLUG);
    expect(String(verdict.agent_note), nexts.join("\n")).toMatch(NO_FURTHER_PASS);
    const step = next(proj);
    expect(step.kind, nexts.join("\n")).toBe("print");
    expect(String(step.message), nexts.join("\n")).toContain(`unit start --stage ${NEXT_SLUG} --unit ${FIRST}`);
    expect(String(step.message), nexts.join("\n")).toContain(`unit complete --stage ${NEXT_SLUG} --unit ${FIRST}`);
  });

  test("without a walking skeleton the stage runs as a wave: no serial receipt is named", () => {
    project(null, "stage-major without skeleton");
    seedAnsweredUnitQuestions(proj, SLUG, [FIRST, "orders-api"]);
    const first = next(proj);
    expect(first.kind, nexts.join("\n")).toBe("run-stage");
    expect(first.stage).toBe(SLUG);
    expect(first.wave, nexts.join("\n")).toBeDefined();
    writeUnitArtifacts(proj, FIRST);
    const [verdict] = reviewThroughLog(proj, FIRST);
    expect(verdict.agent_note, nexts.join("\n")).toBeUndefined();
    const after = next(proj);
    expect(after.kind, nexts.join("\n")).toBe("run-stage");
    const entries = (after.wave as { entries: Array<{ unit: string; completion_required: boolean }> } | undefined)?.entries ?? [];
    expect(entries.find((entry) => entry.unit === FIRST)?.completion_required, nexts.join("\n")).toBe(true);
    expect(JSON.stringify(after), nexts.join("\n")).not.toContain(START);
  });
});
