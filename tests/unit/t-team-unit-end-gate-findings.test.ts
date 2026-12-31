// covers: tool:aidlc-review-brief, subcommand:aidlc-orchestrate:report, audit:GATE_APPROVED,
// function:renderReviewBrief, function:approvalDispositionField, function:teamUnitGateStages,
// function:checkpointGateStages, subcommand:aidlc-bolt:checkpoint
//
// A team Unit claimed with the unit-end rhythm is approved once, at its last
// stage, and that one Approve decides every stage of the Unit's walk. The gate's
// brief shows every gated stage's open findings, the step that opens the gate
// says the one line that a plain Approve leaves them open and how to decide
// each, and the approval records dispositions for exactly the findings the
// brief showed: the person is never recorded deciding a finding the gate did
// not show, nor accepting one they did not name. A point they name that the gate cannot take goes back to the
// agent, and its corrected report records their Approve. A gate with no open findings reads as before, and a per-stage
// team gate is unchanged. An earlier stage whose review did not finish (its
// reviewer stopped twice) is named in the brief, and the line names that stage.
//
// The same holds for a Unit worked alone, whose Construction checkpoint is its
// walk's one gate: the checkpoint's brief shows each earlier stage's open
// findings, and its approval records exactly those, from one stage list.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  artifactFilename,
  auditBlockField,
  findStageBySlug,
  latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { pointRows } from "../harness/review-points-words.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { addPendingPersonLines, pendingPersonLines } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { REVIEW_FINDING_DISPOSITIONS_FIELD } from "../../dist/claude/.claude/tools/aidlc-review-brief.ts";
import { buildSourceOffer } from "../../dist/claude/.claude/tools/aidlc-source-offer.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

// The stage's checks run before its review and at its gate; this file's
// documents are not written for them and its subject is the gate's brief and
// the approval, so they stay off here, as in t324.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const BRIEF = join(AIDLC_SRC, "tools", "aidlc-review-brief.ts");
const BOLT = join(AIDLC_SRC, "tools", "aidlc-bolt.ts");

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  AIDLC_SKIP_ARTIFACT_GUARD: "1",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
};
delete ENV.AWS_AIDLC_DEFAULT_SCOPE;

const BLOCK = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) cleanupTestProject(tempDirs.pop());
});

interface Directive {
  kind?: string;
  stage?: string;
  unit?: string;
  gate?: unknown;
  unit_gate?: string;
  reviewer?: string;
  message?: string;
  [key: string]: unknown;
}

interface Finding {
  id: string;
  severity: "Critical" | "Major" | "Minor";
  finding: string;
  action: string;
}

function constructionState(rhythm: "per-stage" | "unit-end", guardPolicy?: string): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: team unit-end gate findings
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Plan Approval**: off (set by you)
- **Unit Ownership**: team
- **Unit Gate Rhythm**: ${rhythm}
${guardPolicy === undefined ? "" : `- **Guard Policy**: ${guardPolicy}\n`}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design — EXECUTE
- [ ] nfr-requirements — EXECUTE
- [ ] nfr-design — EXECUTE
- [ ] infrastructure-design — EXECUTE
- [ ] code-generation — EXECUTE
- [ ] build-and-test — EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-08-20T00:00:00Z
`;
}

// The requirements as Requirements Analysis writes them: FR{n} and NFR{n} ids
// in requirements.md and the same ids listed in its traceability.json.
function seedRequirements(proj: string): void {
  const dir = join(seededRecordDir(proj), "inception", "requirements-analysis");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "requirements.md"),
    [
      "# Requirements",
      "",
      "## Functional requirements",
      "",
      "- FR1: The service greets a named caller.",
      "",
      "## Non-functional requirements",
      "",
      "- NFR1: A greeting returns within 100 ms.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "traceability.json"),
    `${JSON.stringify({
      stage: "requirements-analysis",
      ids: [{ id: "FR1", kind: "functional" }, { id: "NFR1", kind: "non-functional" }],
    }, null, 2)}\n`,
  );
}

function seedProject(rhythm: "per-stage" | "unit-end", guardPolicy?: string, units = ["alpha"]): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  writeFileSync(seededStateFile(proj), constructionState(rhythm, guardPolicy));
  seedBoltDag(proj, units);
  seedRequirements(proj);
  return proj;
}

function runNext(proj: string): Directive {
  const result = runOrchestrateNext(ORCH, proj, [], { env: ENV });
  if (!result.directive) {
    throw new Error(`next failed: ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.directive as Directive;
}

function run(tool: string, proj: string, args: string[]): { rc: number; stdout: string; out: string } {
  const result = spawnSync(BUN, [tool, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: ENV,
  });
  return {
    rc: result.status ?? -1,
    stdout: result.stdout ?? "",
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function runReport(proj: string, args: string[]): Directive {
  const result = run(ORCH, proj, ["report", ...args]);
  try {
    return JSON.parse(result.stdout.trim()) as Directive;
  } catch {
    throw new Error(`report failed: ${result.rc}\n${result.out}`);
  }
}

function stageDir(proj: string, stage: string, unit = "alpha"): string {
  return join(seededRecordDir(proj), "construction", unit, stage);
}

function coverUnit(proj: string, stage: string, unit = "alpha"): void {
  const dir = stageDir(proj, stage, unit);
  mkdirSync(dir, { recursive: true });
  for (const artifact of findStageBySlug(stage)!.produces ?? []) {
    writeFileSync(join(dir, artifactFilename(artifact)), `# ${artifact} for ${unit}\n\nCovers FR1 and NFR1.\n`);
  }
  if (stage === "code-generation") {
    writeFileSync(
      join(dir, artifactFilename("code-generation-plan")),
      `# Plan for alpha\n\n${renderTestingContract(resolveTestingPosture(proj))}\n## Steps\n\n- [ ] Step 1 (FR1)\n`,
    );
    writeFileSync(
      join(dir, "source-manifest.json"),
      `${JSON.stringify({ stage, unit: "alpha", version: 1, writes: [] }, null, 2)}\n`,
    );
  }
}

// The stage's review, as the reviewer writes it to the slot the request names:
// READY with no findings, NOT-READY when a finding is above Minor.
function logReview(proj: string, stage: string, reviewer: string, findings: Finding[], iteration = 1, unit = "alpha"): string {
  const said = findings.some((finding) => finding.severity !== "Minor") ? "NOT-READY" : "READY";
  const base = [
    "review", "--stage", stage, "--reviewer", reviewer, "--unit", unit, "--iteration", String(iteration),
  ];
  const request = run(LOG, proj, base);
  if (request.rc !== 0) throw new Error(`review request failed: ${request.out}`);
  const { reviewFile } = JSON.parse(request.stdout) as { reviewFile: string };
  const location = `${relative(proj, stageDir(proj, stage, unit)).replaceAll("\\", "/")}/${
    artifactFilename(findStageBySlug(stage)!.produces![0])
  } > section`;
  const rows = findings.map((finding) =>
    `| ${finding.id} | ${finding.severity} | ${location} | ${finding.finding} | ${finding.action} | New |`
  );
  const draft = join(proj, reviewFile);
  mkdirSync(dirname(draft), { recursive: true });
  writeFileSync(
    draft,
    [
      `**Verdict:** ${said}`,
      `**Reviewer:** ${reviewer}`,
      `**Iteration:** ${iteration}`,
      "",
      "### Findings",
      "",
      ...(rows.length > 0
        ? ["| ID | Severity | Location | Finding | Required action | Status |", "|---|---|---|---|---|---|", ...rows]
        : ["No blocking findings."]),
      "",
      "### Summary",
      "",
      `The ${stage} review.`,
      "",
    ].join("\n"),
  );
  const completed = run(LOG, proj, [...base, "--verdict", said]);
  if (completed.rc !== 0) throw new Error(`review completion failed: ${completed.out}`);
  return relative(proj, stageDir(proj, stage, unit)).replaceAll("\\", "/");
}

// A review whose reviewer stopped twice with nothing written, on each of the
// stage's two passes: the request, its one retry, then the logger's own
// NOT-READY fallback, which records a review that did not finish.
function logStoppedReview(proj: string, stage: string, reviewer: string): void {
  for (const iteration of [1, 2]) {
    const base = ["review", "--stage", stage, "--reviewer", reviewer, "--unit", "alpha", "--iteration", String(iteration)];
    for (const extra of [[], ["--retry-pending"], ["--verdict", "NOT-READY"]]) {
      const logged = run(LOG, proj, [...base, ...extra]);
      expect(logged.rc, logged.out).toBe(0);
    }
  }
  const completed = readAuditShardEvents(proj).filter((row) =>
    row.event === "REVIEW_COMPLETED" && auditBlockField(row.block, "Stage") === stage
  );
  expect(auditBlockField(completed.at(-1)!.block, "Review Finished")).toBe("no");
}

// Walks alpha's stages to its gate, each reviewed with the findings given for
// it ("stopped": its reviewer stopped twice), and returns the gate's
// directive. A NOT-READY review is reviewed again and stays NOT-READY: the
// review's last pass, whose concerns go to the gate.
function walkToGate(
  proj: string,
  reviews: Record<string, Finding[] | "stopped">,
  stages = BLOCK,
  beforeGate?: () => void,
): Directive {
  for (const stage of stages) {
    const directive = runNext(proj);
    expect(directive, JSON.stringify(directive)).toMatchObject({ stage, unit: "alpha" });
    expect(run(STATE, proj, ["unit", "start", "--stage", stage, "--unit", "alpha"]).rc).toBe(0);
    coverUnit(proj, stage);
    if (stage === "code-generation") {
      expect(runNext(proj)).toMatchObject({ kind: "run-stage", stage, unit: "alpha" });
    }
    const completed = run(STATE, proj, ["unit", "complete", "--stage", stage, "--unit", "alpha"]);
    expect(completed.rc, completed.out).toBe(0);
    const said = reviews[stage] ?? [];
    if (directive.reviewer && said === "stopped") {
      logStoppedReview(proj, stage, directive.reviewer);
    } else if (directive.reviewer && said !== "stopped") {
      logReview(proj, stage, directive.reviewer, said);
      if (said.some((finding) => finding.severity !== "Minor")) logReview(proj, stage, directive.reviewer, said, 2);
    }
  }
  beforeGate?.();
  const gate = runNext(proj);
  expect(gate, JSON.stringify(gate)).toMatchObject({ unit: "alpha", gate: true });
  return gate;
}

function brief(proj: string, stage: string, extra: string[] = []): string {
  const printed = run(BRIEF, proj, ["review", "--stage", stage, "--unit", "alpha", "--why", "first", ...extra]);
  expect(printed.rc, printed.out).toBe(0);
  return printed.stdout;
}

const NFR_DESIGN_FINDINGS: Finding[] = [
  {
    id: "R-01",
    severity: "Critical",
    finding: "operability-design.md and testability-design.md do not exist",
    action: "Write the two design documents",
  },
  {
    id: "R-02",
    severity: "Major",
    finding: "The traceability file uses ids the requirements do not define",
    action: "Trace the requirement ids as requirements.md spells them",
  },
];

// What the Unit's one GATE_APPROVED row records, as "<artifact>#<id> <status>".
function recorded(proj: string): string[] {
  const rows = readAuditShardEvents(proj).filter((row) =>
    row.event === "GATE_APPROVED" && auditBlockField(row.block, "Unit") === "alpha"
  );
  expect(rows).toHaveLength(1);
  const field = auditBlockField(rows[0].block, REVIEW_FINDING_DISPOSITIONS_FIELD);
  if (field === null) return [];
  const { dispositions } = JSON.parse(field) as { dispositions: Array<{ artifact: string; id: string; status: string }> };
  return dispositions.map(({ artifact, id, status }) => `${artifact}#${id} ${status}`).sort();
}

// The open findings the brief shows, as "<review folder>#<id>": each review
// artifact line, then the rows of its table that are still open.
function shownOpen(text: string): string[] {
  const shown: string[] = [];
  let folder = "";
  for (const line of text.split("\n")) {
    const artifact = /^\*\*Review artifact:\*\* `(.+)\/[^/]+`$/.exec(line);
    if (artifact) folder = artifact[1];
    const row = /^\| (R-\d+) \| [^|]+ \| [^|]+ \| (New|Unresolved) \|$/.exec(line);
    if (row) shown.push(`${folder}#${row[1]}`);
  }
  return shown.sort();
}

function folderOf(entry: string): string {
  const [path, rest] = entry.split("#");
  return `${path.slice(0, path.lastIndexOf("/"))}#${rest.split(" ")[0]}`;
}

// The review artifact a stage's findings are recorded against, as a fix or a
// rejection names it.
function recordedArtifact(proj: string, stage: string): string {
  const dir = relative(proj, stageDir(proj, stage)).replaceAll("\\", "/");
  return `${dir}/${artifactFilename(findStageBySlug(stage)!.review_artifact!)}`;
}

function gateReport(proj: string, result: string, extra: string[] = []): Directive {
  return runReport(proj, ["--stage", "code-generation", "--unit", "alpha", "--result", result, ...extra]);
}

// The gate opened: the lines its step says that tell what a plain Approve leaves open.
function openPointsLinesAtGate(proj: string): string[] {
  const opened = gateReport(proj, "awaiting-approval");
  expect(opened.kind, JSON.stringify(opened)).toBe("print");
  return ((opened.change_notices ?? []) as string[]).filter((line) => line.startsWith("The review left"));
}

describe("t-team-unit-end-gate-findings: the end-of-Unit gate shows what its Approve decides", () => {
  test("a NOT-READY NFR Design review is shown at the end-of-Unit gate, and Approve records only what it showed", () => {
    const proj = seedProject("unit-end");
    const gate = walkToGate(proj, { "nfr-design": NFR_DESIGN_FINDINGS });
    expect(gate).toMatchObject({ stage: "code-generation", unit_gate: "unit-end" });
    expect(openPointsLinesAtGate(proj)).toEqual([
      "The review left 2 points open: R-01 (critical: operability-design.md and testability-design.md do not exist) " +
        "and R-02 (major: The traceability file uses ids the requirements do not define). " +
        "If you just approve, I'll move on with them still open. Or type your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).",
    ]);
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toContain("**Review outcome:** Concerns remain for your decision.");
    expect(shown).toContain("construction/alpha/nfr-design/");
    expect(shown).toContain("> R-01 Finding: operability-design.md and testability-design.md do not exist");
    expect(shown).toContain("> R-02 Finding: The traceability file uses ids the requirements do not define");
    expect(shown).not.toContain("The review left");
    expect(shown).not.toContain("**Decision options:**");
    expect(shown).not.toContain("No blocking concerns were found.");
    expect(shown).not.toContain("no findings are open");

    expect(gateReport(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
    // Exactly the findings the brief showed, each left open by the plain Approve.
    const record = recorded(proj);
    expect(record.map(folderOf)).toEqual(shownOpen(shown));
    expect(record).toHaveLength(2);
    for (const entry of record) {
      expect(entry).toContain("/construction/alpha/nfr-design/");
      expect(entry).toEndWith(" Left open");
    }
  });

  // A review that found nothing asks nothing of the person: the gate shows the
  // reviews with findings under their files, and no empty table for the rest.
  test("beside an earlier stage's open findings, Code Generation's clean review shows no table and no plan", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": NFR_DESIGN_FINDINGS });
    const shown = brief(proj, "code-generation");
    expect(shown).toContain(`**Review artifact:** \`${recordedArtifact(proj, "nfr-design")}\``);
    expect(shown).toContain("> R-01 Finding: operability-design.md and testability-design.md do not exist");
    expect(shown).not.toContain(recordedArtifact(proj, "code-generation"));
    expect(shown).not.toContain("| - | - | - | No findings |");
  });

  // The points are on alpha, whose code is built, so the line does not say that the agent may answer one as it builds.
  test("with another Unit still to be built, the first Unit's line says only that the work moves on", () => {
    const proj = seedProject("unit-end", undefined, ["alpha", "beta"]);
    walkToGate(proj, {
      "code-generation": [{ id: "R-01", severity: "Minor", finding: "Say what an empty name gives", action: "Say it" }],
    });
    expect(openPointsLinesAtGate(proj)).toEqual([
      "The review left one point open: R-01 (Say what an empty name gives). If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).",
    ]);
    expect(gateReport(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
    expect(runNext(proj)).toMatchObject({ kind: "run-stage", stage: "functional-design", unit: "beta" });
  });

  test("findings open on two stages are named with their stage, and a fix asked for one leaves the other open", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, {
      "nfr-requirements": [{ id: "R-01", severity: "Minor", finding: "Name the latency budget's owner", action: "Add an owner" }],
      "nfr-design": [NFR_DESIGN_FINDINGS[0]],
    });
    expect(openPointsLinesAtGate(proj)).toEqual([
      "The review left 2 points open: NFR Requirements R-01 (Name the latency budget's owner) and " +
        "NFR Design R-01 (critical: operability-design.md and testability-design.md do not exist). " +
        "If you just approve, I'll move on with them still open. Or type your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).",
    ]);
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Requirements, NFR Design, Code Generation");
    expect(shown).not.toContain("The review left");
    expect(shownOpen(shown)).toHaveLength(2);
    const nfrDesign = recordedArtifact(proj, "nfr-design");
    expect(gateReport(proj, "approved", ["--user-input", "Approve", "--fix-finding", `${nfrDesign}#R-01`]).kind)
      .toBe("done");
    const record = recorded(proj);
    expect(record.map(folderOf)).toEqual(shownOpen(shown));
    expect(record).toEqual([
      expect.stringMatching(/\/nfr-design\/[^#]+#R-01 Fix requested$/),
      expect.stringMatching(/\/nfr-requirements\/[^#]+#R-01 Left open$/),
    ]);
  });

  test("a fix that names no point of the Unit's gate goes back to the agent, and the corrected report records it", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": [NFR_DESIGN_FINDINGS[0]] });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    const refused = gateReport(proj, "approved", ["--user-input", "Approve", "--fix-finding", "R-09"]);
    expect(refused.kind, JSON.stringify(refused)).toBe("print");
    expect(String(refused.message)).toStartWith("Cannot ask a fix for R-09: it is not a current review finding for this gate.");
    expect(String(refused.message)).toEndWith(
      " Nothing was approved: run this report again with that flag corrected, or without it, to record their approval.",
    );
    expect(readAuditShardEvents(proj).some((row) =>
      row.event === "GATE_APPROVED" && auditBlockField(row.block, "Unit") === "alpha"
    )).toBe(false);
    const nfrDesign = recordedArtifact(proj, "nfr-design");
    expect(gateReport(proj, "approved", ["--user-input", "Approve", "--fix-finding", `${nfrDesign}#R-01`]).kind)
      .toBe("done");
    expect(recorded(proj)).toEqual([expect.stringMatching(/\/nfr-design\/[^#]+#R-01 Fix requested$/)]);
  });

  // When the agent, handed the refusal, runs next instead of reporting again,
  // the Unit's gate comes back to be shown.
  test("after a refused approval at the Unit's gate, a next in its place shows the gate again, and the corrected report still records it", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": [NFR_DESIGN_FINDINGS[0]] });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    gateReport(proj, "approved", ["--user-input", "Approve", "--fix-finding", "R-09"]);
    expect(runNext(proj)).toMatchObject({ kind: "run-stage", stage: "code-generation", unit: "alpha", gate: true, gate_only: true });
    const nfrDesign = recordedArtifact(proj, "nfr-design");
    expect(gateReport(proj, "approved", ["--user-input", "Approve", "--fix-finding", `${nfrDesign}#R-01`]).kind)
      .toBe("done");
    expect(recorded(proj)).toEqual([expect.stringMatching(/\/nfr-design\/[^#]+#R-01 Fix requested$/)]);
  });

  test("a Request Changes that rejects an earlier stage's finding records it rejected", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": [NFR_DESIGN_FINDINGS[0]] });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    expect(shownOpen(brief(proj, "code-generation"))).toHaveLength(1);
    const nfrDesign = recordedArtifact(proj, "nfr-design");
    expect(gateReport(proj, "rejected", [
      "--user-input", "Request Changes", "--reason", "Rename the handler",
      "--reject-finding", `${nfrDesign}#R-01=Those documents are not this Unit's`,
    ]).kind).toBe("print");
    const rejected = readAuditShardEvents(proj).filter((row) =>
      row.event === "GATE_REJECTED" && auditBlockField(row.block, "Unit") === "alpha"
    );
    expect(rejected).toHaveLength(1);
    expect(JSON.parse(auditBlockField(rejected[0].block, REVIEW_FINDING_DISPOSITIONS_FIELD)!).dispositions).toEqual([
      expect.objectContaining({ artifact: nfrDesign, id: "R-01", status: "Rejected: Those documents are not this Unit's" }),
    ]);
  });

  test("an earlier stage's finding on work changed after its review shows and records as changed, not accepted", () => {
    const proj = seedProject("unit-end", "relaxed (set by you)");
    walkToGate(proj, { "nfr-design": [NFR_DESIGN_FINDINGS[0]] }, BLOCK, () => {
      const document = join(stageDir(proj, "nfr-design"), artifactFilename(findStageBySlug("nfr-design")!.produces![1]));
      writeFileSync(document, `${readFileSync(document, "utf-8")}\nThe handler is renamed.\n`);
    });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toMatch(/^\| R-01 \| Critical \| [^|]+ \| Changed after review \|$/m);
    expect(shown).not.toContain("The review left");
    expect(shown).toContain("- **Approve** - continue with the work as changed after review.");
    expect(gateReport(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
    expect(recorded(proj)).toEqual([expect.stringMatching(/\/nfr-design\/[^#]+#R-01 Changed after review$/)]);
  });

  test("with no open findings the end-of-Unit gate reads as before and records none", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, {});
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    expect(brief(proj, "code-generation")).toBe(
      [
        "**Stage:** Code Generation",
        "**Review outcome:** No blocking concerns were found.",
        "",
        "| ID | Severity | Where | Status |",
        "|---|---|---|---|",
        "| - | - | - | No findings |",
        "",
      ].join("\n"),
    );
    expect(gateReport(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
    expect(recorded(proj)).toEqual([]);
  });

  // The row that says the review did not finish is no point an approval
  // records, so the brief asks nothing about it: the gate's own question lists
  // the choices.
  test("an earlier stage whose review did not finish is named at the gate and in the line after Approve, and Approve names no point by it", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": "stopped" });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toContain("**Review outcome:** Concerns remain for your decision.");
    expect(shown).toMatch(/construction\/alpha\/nfr-design\/[^`]+`\n\n\| ID \| Severity \| Where \| Status \|\n\|---\|---\|---\|---\|\n\| R-01 \| Major \|/);
    expect(shown).toContain("> R-01 Finding: The review did not finish, so there is no review result to rely on.");
    expect(shown).not.toContain("**Decision options:**");
    expect(shown).not.toContain("which ones I should fix");
    expect(shown).not.toContain("No blocking concerns were found.");
    expect(shown).not.toContain("The review left");
    const approved = gateReport(proj, "approved", ["--user-input", "Approve"]);
    expect(approved.kind).toBe("done");
    expect(JSON.stringify(approved)).toContain("Approved. The NFR Design review for alpha did not finish.");
    expect(recorded(proj)).toEqual([]);
    const row = readAuditShardEvents(proj).find((event) => event.event === "GATE_APPROVED")!;
    expect(auditBlockField(row.block, "Review")).toBe("not finished");
  });

  test("beside an unfinished review the gate's line names its stage and Approve records only the real finding", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, {
      "nfr-requirements": [{ id: "R-01", severity: "Minor", finding: "Name the latency budget's owner", action: "Add an owner" }],
      "nfr-design": "stopped",
    });
    expect(openPointsLinesAtGate(proj)).toEqual([
      "The review left one point open: NFR Requirements R-01 (Name the latency budget's owner). " +
        "If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).",
    ]);
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Requirements, NFR Design, Code Generation");
    expect(shown).not.toContain("The review left");
    expect(gateReport(proj, "approved", ["--user-input", "Approve"]).kind).toBe("done");
    expect(recorded(proj)).toEqual([expect.stringMatching(/\/nfr-requirements\/[^#]+#R-01 Left open$/)]);
  });

  test("two reviews that did not finish are both named, and the reviewer's reason stays with its own stage", () => {
    const proj = seedProject("unit-end");
    walkToGate(proj, { "nfr-design": "stopped", "code-generation": "stopped" });
    expect(gateReport(proj, "awaiting-approval").kind).toBe("print");
    const reason = "The reviewer said it had no tool to write its review.";
    const shown = brief(proj, "code-generation", ["--fallback-finding", reason]);
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown.split("> R-01 Finding: The review did not finish").length - 1).toBe(2);
    expect(shown.split(reason).length - 1).toBe(1);
    expect(shown.indexOf(reason)).toBeGreaterThan(shown.indexOf("construction/alpha/code-generation/"));
    const approved = gateReport(proj, "approved", ["--user-input", "Approve"]);
    expect(JSON.stringify(approved)).toContain(
      "Approved. The NFR Design and Code Generation reviews for alpha did not finish.",
    );
  });

  test("a per-stage team gate over a review that did not finish reads and says as before", () => {
    const proj = seedProject("per-stage");
    walkToGate(proj, { "functional-design": "stopped" }, ["functional-design"]);
    expect(runReport(proj, ["--stage", "functional-design", "--unit", "alpha", "--result", "awaiting-approval"]).kind)
      .toBe("print");
    const shown = brief(proj, "functional-design");
    expect(shown).toStartWith("**Stage:** Functional Design\n**Review outcome:** Concerns remain for your decision.\n");
    expect(shown).toContain("> R-01 Finding: The review did not finish, so there is no review result to rely on.");
    const approved = runReport(proj, [
      "--stage", "functional-design", "--unit", "alpha", "--result", "approved", "--user-input", "Approve",
    ]);
    expect(JSON.stringify(approved)).toContain("Approved. The Functional Design review for alpha did not finish.");
  });

  test("a per-stage team gate shows its own review as before", () => {
    const proj = seedProject("per-stage");
    const gate = walkToGate(proj, { "functional-design": [NFR_DESIGN_FINDINGS[1]] }, ["functional-design"]);
    expect(gate).toMatchObject({ stage: "functional-design", unit_gate: "per-stage" });
    expect(runReport(proj, ["--stage", "functional-design", "--unit", "alpha", "--result", "awaiting-approval"]).kind)
      .toBe("print");
    const shown = brief(proj, "functional-design");
    expect(shown).toStartWith("**Stage:** Functional Design\n**Review outcome:** Concerns remain for your decision.\n");
    expect(shown).toContain("- **Approve** - move on with the open points still open. When you approve you can also type which ones I should fix, which you're fine living with, and which don't apply (and why).");
    expect(shown).not.toContain("The review left");
  });
});

// The same walk worked alone: no team owns alpha, and its Construction
// checkpoint is the walk's one gate (Skeleton Stance off, so it is an ordinary
// Unit's checkpoint), verified with a check the person approved.
const SOLO_SESSION = "01995000-7a11-7000-8000-00000000c337";

// The person types `prompt`; the shipped human-turn hook keeps it.
function personSays(proj: string, prompt: string, chat = SOLO_SESSION): void {
  const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
    env: { ...ENV, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj },
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: chat, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

function seedSoloProject(command = true): string {
  const proj = seedProject("unit-end");
  writeFileSync(seededStateFile(proj), constructionState("unit-end")
    .replace("- **Skeleton Stance**: on", "- **Skeleton Stance**: off")
    .replace(
      "- **Unit Ownership**: team\n- **Unit Gate Rhythm**: unit-end\n",
      "- **Construction Checkpoints**: enabled\n- **Construction Execution**: serial\n- **Construction Autonomy Mode**: gated\n",
    ));
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, proj);
  if (!command) return proj;
  const script = join(seededRecordDir(proj), "check.cjs");
  writeFileSync(script, "process.exit(0);\n");
  const quote = (value: string) => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const check = `${quote(BUN)} ${quote(script)}`;
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", check, "--session", SOLO_SESSION];
  const asked = run(LOG, proj, [
    "decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes",
  ]);
  expect(asked.rc, asked.out).toBe(0);
  personSays(proj, "Approve");
  const answered = run(LOG, proj, ["answer", ...identity, "--details", "Approve"]);
  expect(answered.rc, answered.out).toBe(0);
  const set = run(STATE, proj, ["set-construction-verification-command", check]);
  expect(set.rc, set.out).toBe(0);
  return proj;
}

function soloCheckpoint(
  proj: string, action: string, extra: string[] = [], kind = "unit", chat = SOLO_SESSION,
): { rc: number; json: Directive; out: string } {
  const result = spawnSync(BUN, [
    BOLT, "checkpoint", "--unit", "alpha", "--kind", kind, "--action", action, "--session", chat, ...extra,
    "--project-dir", proj,
  ], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...ENV, AIDLC_SESSION_OVERRIDE: chat },
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  let json: Directive = {};
  try {
    json = JSON.parse((result.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "") as Directive;
  } catch {
    json = {};
  }
  return { rc: result.status ?? -1, json, out };
}

// Walks alpha's stages alone, each reviewed before its step is recorded done
// (as walkToGate's reviews, a NOT-READY one twice), to its checkpoint; verifies
// it, and returns the brief the checkpoint prints before its question, then
// asks that question (`heard` takes the lines that come with it) and records the person's reply.
function soloCheckpointBrief(
  proj: string, reviews: Record<string, Finding[] | "stopped">, kind = "unit", heard: string[] = [],
): string {
  for (const stage of BLOCK) {
    const directive = runNext(proj);
    expect(directive, JSON.stringify(directive)).toMatchObject({ stage, unit: "alpha" });
    expect(run(STATE, proj, ["unit", "start", "--stage", stage, "--unit", "alpha"]).rc).toBe(0);
    coverUnit(proj, stage);
    const said = reviews[stage] ?? [];
    if (directive.reviewer && said === "stopped") {
      logStoppedReview(proj, stage, directive.reviewer);
    } else if (directive.reviewer && said !== "stopped") {
      logReview(proj, stage, directive.reviewer, said);
      if (said.some((finding) => finding.severity !== "Minor")) logReview(proj, stage, directive.reviewer, said, 2);
    }
    const completed = run(STATE, proj, ["unit", "complete", "--stage", stage, "--unit", "alpha"]);
    expect(completed.rc, completed.out).toBe(0);
  }
  const atCheckpoint = runNext(proj);
  expect(atCheckpoint, JSON.stringify(atCheckpoint).slice(0, 800)).toMatchObject({ stage: "code-generation", unit: "alpha" });
  expect(atCheckpoint.construction_checkpoint, JSON.stringify(atCheckpoint).slice(0, 800)).toBeDefined();
  const verified = soloCheckpoint(proj, "verify", [], kind);
  expect(verified.rc, verified.out).toBe(0);
  expect(verified.json.verified, verified.out).toBe(true);
  const shown = brief(proj, "code-generation");
  const asked = soloCheckpoint(proj, "ask", [], kind);
  expect(asked.rc, asked.out).toBe(0);
  heard.push(...((asked.json.change_notices ?? []) as string[]));
  personSays(proj, "Approve");
  return shown;
}

describe("t-team-unit-end-gate-findings: a Unit worked alone shows at its checkpoint what its Approve decides", () => {
  test("a NOT-READY NFR Design review is shown at the checkpoint, and Approve records only what it showed", () => {
    const proj = seedSoloProject();
    const heard: string[] = [];
    const shown = soloCheckpointBrief(proj, { "nfr-design": NFR_DESIGN_FINDINGS }, "unit", heard);
    // The line of the end-of-Unit gate above, over the same reviews, each point with its stage.
    expect(heard).toEqual([
      "The review left 2 points open: NFR Design R-01 (critical: operability-design.md and testability-design.md do not exist) " +
        "and NFR Design R-02 (major: The traceability file uses ids the requirements do not define). " +
        "If you just approve, I'll move on with them still open. Or type your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).",
    ]);
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toContain("**Review outcome:** Concerns remain for your decision.");
    expect(shown).toContain("construction/alpha/nfr-design/");
    expect(shown).toContain("> R-01 Finding: operability-design.md and testability-design.md do not exist");
    expect(shown).toContain("> R-02 Finding: The traceability file uses ids the requirements do not define");
    // No box shows that line here, so the brief says what the Approve does as well.
    expect(shown).toContain("- **Approve** - move on with the open points still open. When you approve you can also type which ones I should fix, which you're fine living with, and which don't apply (and why).");
    expect(shown).not.toContain("No blocking concerns were found.");
    expect(shown).not.toContain("no findings are open");
    // An earlier stage's own brief, while the checkpoint is open, reads as before.
    expect(brief(proj, "nfr-design")).toStartWith("**Stage:** NFR Design\n");

    const approved = soloCheckpoint(proj, "approve", ["--user-input", "Approve"]);
    expect(approved.json.approved, approved.out).toBe(true);
    const record = recorded(proj);
    expect(record.map(folderOf)).toEqual(shownOpen(shown));
    expect(record).toHaveLength(2);
    for (const entry of record) {
      expect(entry).toContain("/construction/alpha/nfr-design/");
      expect(entry).toEndWith(" Left open");
    }
  });

  test("an earlier stage whose review did not finish is named at the checkpoint", () => {
    const proj = seedSoloProject();
    const shown = soloCheckpointBrief(proj, { "nfr-design": "stopped" });
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toContain("**Review outcome:** Concerns remain for your decision.");
    expect(shown).toContain("> R-01 Finding: The review did not finish, so there is no review result to rely on.");
    expect(shown).not.toContain("No blocking concerns were found.");
    const approved = soloCheckpoint(proj, "approve", ["--user-input", "Approve"]);
    expect(approved.json.approved, approved.out).toBe(true);
    expect(JSON.stringify(approved.json)).toContain("Approved. The NFR Design review for alpha did not finish.");
    expect(recorded(proj)).toEqual([]);
  });

  test("a Request Changes at the checkpoint that rejects an earlier stage's finding rejects the one shown", () => {
    const proj = seedSoloProject();
    const shown = soloCheckpointBrief(proj, { "nfr-design": [NFR_DESIGN_FINDINGS[0]] });
    expect(shownOpen(shown)).toHaveLength(1);
    const nfrDesign = recordedArtifact(proj, "nfr-design");
    const rejected = soloCheckpoint(proj, "reject", [
      "--user-input", "Request Changes", "--reason", "Rename the handler",
      "--reject-finding", `${nfrDesign}#R-01=Those documents are not this Unit's`,
    ]);
    expect(rejected.rc, rejected.out).toBe(0);
    const rows = readAuditShardEvents(proj).filter((row) =>
      row.event === "GATE_REJECTED" && auditBlockField(row.block, "Unit") === "alpha"
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(auditBlockField(rows[0].block, REVIEW_FINDING_DISPOSITIONS_FIELD)!).dispositions).toEqual([
      expect.objectContaining({ artifact: nfrDesign, id: "R-01", status: "Rejected: Those documents are not this Unit's" }),
    ]);
  });

  // A Unit the walk does not ask at its own checkpoint is decided at its
  // stages' gates, or at its swarm batch's, which records Code Generation's
  // findings only: its Code Generation brief shows that stage's review alone,
  // as before, and still as the Unit's own (the Approve option, not the
  // stage's final gate's). alpha's work and reviews stand; the walk around it
  // changes.
  const MINOR: Finding[] = [{ id: "R-01", severity: "Minor", finding: "Name the handler's owner", action: "Add an owner" }];
  const ownReviewOnly = (shown: string) => {
    expect(shown).toStartWith("**Stage:** Code Generation\n**Review outcome:** Ready, with 1 minor point to weigh.\n");
    expect(shown).not.toContain("nfr-design");
    expect(shown).toContain("- **Approve** - move on with the open points still open. When you approve you can also type which ones I should fix, which you're fine living with, and which don't apply (and why).");
  };
  const walkedAs = (proj: string, fields: Record<string, string>) => {
    let state = readFileSync(seededStateFile(proj), "utf-8");
    for (const [name, value] of Object.entries(fields)) {
      const line = new RegExp(`^- \\*\\*${name}\\*\\*: .*$`, "m");
      expect(state).toMatch(line);
      state = state.replace(line, `- **${name}**: ${value}`);
    }
    writeFileSync(seededStateFile(proj), state);
    // A skeleton Unit ahead of alpha, so alpha's checkpoint is an ordinary Unit's.
    seedBoltDag(proj, ["skeleton", "alpha"]);
  };

  test("a Unit worked stage by stage after the skeleton keeps the brief of its own review only", () => {
    const proj = seedSoloProject();
    soloCheckpointBrief(proj, { "nfr-design": NFR_DESIGN_FINDINGS, "code-generation": MINOR });
    walkedAs(proj, { "Construction Iteration": "stage-major", "Skeleton Stance": "on" });
    ownReviewOnly(brief(proj, "code-generation"));
  });

  test("the skeleton's checkpoint in a walk stage by stage shows the earlier stages its approval decides", () => {
    const proj = seedSoloProject();
    soloCheckpointBrief(proj, { "nfr-design": NFR_DESIGN_FINDINGS });
    // alpha is the first Unit: with the skeleton on, its checkpoint is the skeleton's, asked on its own.
    const state = readFileSync(seededStateFile(proj), "utf-8")
      .replace("- **Construction Iteration**: unit-major", "- **Construction Iteration**: stage-major")
      .replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on");
    expect(state).toContain("- **Construction Iteration**: stage-major");
    expect(state).toContain("- **Skeleton Stance**: on");
    writeFileSync(seededStateFile(proj), state);
    const shown = brief(proj, "code-generation");
    expect(shown).toContain("**Stages:** NFR Design, Code Generation");
    expect(shown).toContain("> R-01 Finding: operability-design.md and testability-design.md do not exist");
  });

  // The skeleton takes the plan's one Unit through Code Generation before the design stages' own approvals come.
  test("a plan with one Unit worked stage by stage: once it is built, a design stage's line says only that the work moves on", () => {
    const proj = seedSoloProject();
    writeFileSync(seededStateFile(proj), readFileSync(seededStateFile(proj), "utf-8")
      .replace("- **Construction Iteration**: unit-major", "- **Construction Iteration**: stage-major")
      .replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on"));
    const heard: string[] = [];
    soloCheckpointBrief(proj, { "functional-design": MINOR }, "skeleton", heard);
    const line = "The review left one point open: R-01 (Name the handler's owner). If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).";
    // The skeleton's own question comes with it too, as the stage's gate below says it again: R-01 is still open there.
    expect(heard).toEqual([line.replace("open: R-01", "open: Functional Design R-01")]);
    const approved = soloCheckpoint(proj, "approve", ["--user-input", "Approve"], "skeleton");
    expect(approved.json.approved, approved.out).toBe(true);
    const gate = runNext(proj);
    expect(gate, JSON.stringify(gate).slice(0, 1500)).toMatchObject({ kind: "run-stage", stage: "functional-design", gate: true });
    const opened = runReport(proj, ["--stage", "functional-design", "--result", "awaiting-approval"]);
    expect(((opened.change_notices ?? []) as string[]).filter((line) => line.startsWith("The review left")), JSON.stringify(opened).slice(0, 1500)).toEqual([line]);
  });

  test("a Unit of a swarm batch keeps the brief of its own review only", () => {
    const proj = seedSoloProject();
    soloCheckpointBrief(proj, { "nfr-design": NFR_DESIGN_FINDINGS, "code-generation": MINOR });
    walkedAs(proj, { "Construction Iteration": "stage-major", "Skeleton Stance": "on", "Construction Execution": "swarm" });
    ownReviewOnly(brief(proj, "code-generation"));
  });

  test("with no open findings the checkpoint's brief reads as before and records none", () => {
    const proj = seedSoloProject();
    const shown = soloCheckpointBrief(proj, {});
    expect(shown).toBe(
      [
        "**Stage:** Code Generation",
        "**Review outcome:** No blocking concerns were found.",
        "",
        "| ID | Severity | Where | Status |",
        "|---|---|---|---|",
        "| - | - | - | No findings |",
        "",
      ].join("\n"),
    );
    expect(soloCheckpoint(proj, "approve", ["--user-input", "Approve"]).json.approved).toBe(true);
    expect(recorded(proj)).toEqual([]);
  });
});

// The first Unit of a walking skeleton is the person's to approve also when they
// chose Continue automatically. A stage of it that finished over open points
// leaves a line that waits for the person's reply (#4072), and the question that
// approves the Unit names the same points: at it they are read once. What that
// question does not name still comes with it, from the line that waits. In Claude
// Code's terminal the question's own line is in its box, the other above it.
describe("t-team-unit-end-gate-findings: the skeleton's question under Continue automatically names its open points once", () => {
  const POINTS = "(critical: operability-design.md and testability-design.md do not exist)";
  const QUESTION = `The review left 2 points open: Functional Design R-01 ${POINTS} and Functional Design R-02 ` +
    "(major: The traceability file uses ids the requirements do not define). If you just approve, I'll move on with them still open. " +
    "Or type your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).";
  const waiting = (unit: string) => `I finished Functional Design for ${unit} and went on, with 1 critical and 1 major points its review left open: R-01 ${POINTS}`;
  const ours = (step: Directive): string[] =>
    ((step.change_notices ?? []) as string[]).filter((line) => /^(?:I finished|The review left) /.test(line));
  const chatOf = (chat: string, entrypoint = "sdk-ts"): void => {
    ENV.AIDLC_SESSION_OVERRIDE = chat;
    ENV.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  };
  afterEach(() => {
    delete ENV.AIDLC_SESSION_OVERRIDE;
    delete ENV.CLAUDE_CODE_ENTRYPOINT;
  });

  // Both passes NOT-READY, their points prose the engine cannot name.
  function reviewsWithNoList(proj: string, stage: string, reviewer: string): void {
    for (const pass of ["1", "2"]) {
      const args = ["review", "--stage", stage, "--reviewer", reviewer, "--unit", "alpha", "--iteration", pass];
      const { reviewFile } = JSON.parse(run(LOG, proj, args).stdout) as { reviewFile: string };
      mkdirSync(dirname(join(proj, reviewFile)), { recursive: true });
      writeFileSync(join(proj, reviewFile),
        `**Verdict:** NOT-READY\n**Reviewer:** ${reviewer}\n**Iteration:** ${pass}\n\n### Findings\n\nThe rules document misses the main rule; this blocks.\n`);
      const recorded = run(LOG, proj, [...args, "--verdict", "NOT-READY"]);
      expect(recorded.rc, recorded.out).toBe(0);
    }
  }
  // The Unit's own check, made to fail or to pass.
  const checkExits = (proj: string, code: number): void => writeFileSync(join(seededRecordDir(proj), "check.cjs"), `process.exit(${code});\n`);
  const openRows = (proj: string): string[] => {
    const shown = run(join(AIDLC_SRC, "tools", "aidlc-utility.ts"), proj, ["status"]);
    expect(shown.rc, shown.out).toBe(0);
    return pointRows(shown.out);
  };

  // The Unit walked to its question in one chat, its design finished over two
  // points, and the lines of ours each stage's step carried.
  function walked(
    { units = ["alpha"], list = true, command = true, open = ["functional-design"], leftOut }: {
      units?: string[]; list?: boolean; command?: boolean; open?: string[]; leftOut?: string;
    } = {},
  ): { proj: string; carried: string[][] } {
    const proj = seedSoloProject(command);
    if (leftOut !== undefined) writeFileSync(join(proj, ".aidlc-source-paths.json"), `${JSON.stringify({ version: 1, paths: [], exclude: [leftOut] })}\n`);
    if (units.length > 1) seedBoltDag(proj, units);
    writeFileSync(seededStateFile(proj), readFileSync(seededStateFile(proj), "utf-8")
      .replace("- **Construction Autonomy Mode**: gated", "- **Construction Autonomy Mode**: autonomous")
      .replace("- **Skeleton Stance**: off", "- **Skeleton Stance**: on")
      .replace("- **Construction Checkpoints**:", "- **Unit Ownership**: solo\n- **Guard Policy**: off (from scope feature)\n- **Construction Checkpoints**:"));
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, proj);
    const carried = BLOCK.map((stage) => {
      const step = runNext(proj);
      expect(step, JSON.stringify(step).slice(0, 600)).toMatchObject({ stage, unit: "alpha" });
      expect(run(STATE, proj, ["unit", "start", "--stage", stage, "--unit", "alpha"]).rc).toBe(0);
      coverUnit(proj, stage);
      const said = open.includes(stage) ? NFR_DESIGN_FINDINGS : [];
      if (said.length > 0 && !list) {
        reviewsWithNoList(proj, stage, step.reviewer!);
      } else {
        for (const pass of said.length > 0 ? [1, 2] : [1]) {
          if (step.reviewer) logReview(proj, stage, step.reviewer, said, pass);
        }
      }
      const completed = run(STATE, proj, ["unit", "complete", "--stage", stage, "--unit", "alpha"]);
      expect(completed.rc, completed.out).toBe(0);
      return ours(step);
    });
    return { proj, carried };
  }

  const atCheckpoint = (proj: string): Directive => {
    const step = runNext(proj);
    expect(step.construction_checkpoint, JSON.stringify(step).slice(0, 800)).toMatchObject({ kind: "skeleton", ready: true, human_required: true });
    return step;
  };
  const asks = (proj: string, chat = SOLO_SESSION): Directive => {
    const verified = soloCheckpoint(proj, "verify", [], "skeleton", chat);
    expect(verified.json.verified, verified.out).toBe(true);
    const asked = soloCheckpoint(proj, "ask", [], "skeleton", chat);
    expect(asked.rc, asked.out).toBe(0);
    return asked.json;
  };
  // What Claude Code's terminal shows after a shell call, and when the turn ends.
  const shown = (proj: string, at: "shell" | "stop" = "shell"): string => {
    const [name, payload] = at === "stop"
      ? ["continue-workflow", { hook_event_name: "Stop", stop_hook_active: true }]
      : ["rebuild-stage-graph", {
        hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status --short" },
        tool_response: { stdout: "", stderr: "", interrupted: false },
      }];
    const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", name as string], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj,
      env: { ...ENV, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj },
      input: JSON.stringify({ session_id: SOLO_SESSION, cwd: proj, ...(payload as object) }),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    return result.stdout.trim();
  };

  // The question's box as Claude Code's terminal shows it, less the question the agent wrote.
  const inBox = (proj: string, chat = SOLO_SESSION): string => {
    const question = "Verified with `node check.cjs` (exit 0). Approve this completed alpha?";
    const box = { question, header: "Approval", multiSelect: false, options: ["Approve", "Request Changes"].map((label) => ({ label, description: label })) };
    const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "guard-tool-call"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj,
      env: { ...ENV, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj },
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: chat, cwd: proj, tool_name: "AskUserQuestion", tool_input: { questions: [box] } }),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    if (result.stdout.trim() === "") return "";
    const shownQuestion = JSON.parse(result.stdout).hookSpecificOutput.updatedInput.questions[0].question as string;
    expect(shownQuestion).toStartWith(`${question}\n\n`);
    return shownQuestion.slice(question.length + 2);
  };

  test("where the agent says the lines: the steps before carry the one that waits, the question's step leaves it to ask, and ask hands on its own alone", () => {
    chatOf(SOLO_SESSION);
    const { proj, carried } = walked();
    // Until the question comes the person can stop here and read it, before code is built on that design.
    for (const lines of carried.slice(1)) expect(lines).toEqual([expect.stringContaining(waiting("alpha"))]);
    expect(ours(atCheckpoint(proj))).toEqual([]);
    expect(ours(asks(proj))).toEqual([QUESTION]);
    expect(ours(runNext(proj))).toEqual([]);
  });

  test("in Claude Code's terminal the points the question does not name are shown above the box, and its own line in it", () => {
    chatOf(SOLO_SESSION, "cli");
    const { proj } = walked({ open: ["functional-design", "nfr-design"] });
    writeFileSync(join(stageDir(proj, "functional-design"), artifactFilename(findStageBySlug("functional-design")!.produces![0])),
      "# Changed after its review\n\nCovers FR1 and NFR1.\n");
    atCheckpoint(proj);
    asks(proj);
    const above = shown(proj);
    expect(above).toContain(waiting("alpha"));
    expect(above).not.toContain("The review left");
    expect(shown(proj)).toBe("");
    expect(inBox(proj)).toBe(QUESTION.replaceAll("Functional Design R-", "NFR Design R-"));
  });

  test("in Claude Code's terminal the question's line is in the box, with nothing above it", () => {
    chatOf(SOLO_SESSION, "cli");
    const { proj } = walked();
    atCheckpoint(proj);
    expect(asks(proj)).not.toHaveProperty("change_notices");
    expect(shown(proj)).toBe("");
    expect(inBox(proj)).toBe(QUESTION);
  });

  const changeDesign = (proj: string): void =>
    writeFileSync(join(stageDir(proj, "functional-design"), artifactFilename(findStageBySlug("functional-design")!.produces![0])),
      "# Changed after its review\n\nCovers FR1 and NFR1.\n");

  // A chat of its own that picks the work up at the question, with these words.
  function pickedUp(words: string, left: Parameters<typeof walked>[0] = {}, before: (proj: string) => void = () => {}): { proj: string; chat: string } {
    chatOf(SOLO_SESSION);
    const { proj } = walked(left);
    before(proj);
    const chat = "01995000-7a11-7000-8000-00000000c338";
    // The engine's times are to the second: what comes after counts from the next.
    Bun.sleepSync(1100);
    chatOf(chat);
    personSays(proj, words, chat);
    return { proj, chat };
  }

  test("a new chat that picks the work up at the question with /aidlc reads the question's line alone", () => {
    const { proj, chat } = pickedUp("/aidlc");
    expect(ours(atCheckpoint(proj))).toEqual([]);
    expect(ours(asks(proj, chat))).toEqual([QUESTION]);
  });

  // Words typed before the question count as its reply, so ask hands on no line.
  test("a new chat that picks it up in plain words, which ask takes for a reply, still reads the line that waits", () => {
    const { proj, chat } = pickedUp("carry on");
    expect(ours(atCheckpoint(proj))).toEqual([]);
    const asked = asks(proj, chat);
    expect(asked.earlier_reply).toBe("carry on");
    expect(ours(asked)).toEqual([expect.stringContaining(waiting("alpha"))]);
  });

  // Those words decide nothing, so the question is shown all the same.
  test("in Claude Code's terminal the box has the question's line also where ask took plain words for a reply", () => {
    const { proj, chat } = pickedUp("carry on");
    chatOf(chat, "cli");
    atCheckpoint(proj);
    expect(asks(proj, chat).earlier_reply).toBe("carry on");
    expect(inBox(proj, chat)).toBe(QUESTION);
  });

  test("points on a document changed after its review, which the question does not name, are still said", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked();
    changeDesign(proj);
    expect(ours(atCheckpoint(proj))).toEqual([]);
    expect(ours(asks(proj))).toEqual([expect.stringContaining(waiting("alpha"))]);
  });

  test("a stage of another Unit, which this question does not decide, stays in the line that waits", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked({ units: ["alpha", "beta"] });
    const stage = "functional-design";
    coverUnit(proj, stage, "beta");
    logReview(proj, stage, findStageBySlug(stage)!.reviewer!, NFR_DESIGN_FINDINGS, 1, "beta");
    appendAuditEntry("UNIT_COMPLETED", {
      Stage: stage, Unit: "beta", "Run floor": latestMainWorkflowStageRunFloorForProject(proj, stage, true, "beta"),
    }, proj);
    expect(ours(atCheckpoint(proj))).toEqual([]);
    expect(ours(asks(proj))).toEqual([expect.stringContaining(waiting("beta")), QUESTION]);
  });

  test("of two stages in the line that waits, only the one whose points the question names goes out", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked({ open: ["functional-design", "nfr-design"] });
    changeDesign(proj);
    expect(ours(atCheckpoint(proj))).toEqual([]);
    const said = ours(asks(proj));
    expect(said).toEqual([expect.stringContaining(waiting("alpha")), QUESTION.replaceAll("Functional Design R-", "NFR Design R-")]);
    // Made anew for the stage that stays, and still the line of the chat that finished it: no word of the change.
    expect(said[0]).not.toContain("Since that review");
  });

  test("a new chat at that question reads the stage that stays with the change since its review", () => {
    const { proj, chat } = pickedUp("/aidlc", { open: ["functional-design", "nfr-design"] }, changeDesign);
    expect(ours(atCheckpoint(proj))).toEqual([]);
    const said = ours(asks(proj, chat));
    expect(said).toEqual([expect.stringContaining(waiting("alpha")), QUESTION.replaceAll("Functional Design R-", "NFR Design R-")]);
    expect(said[0]).toContain("Since that review, its documents were changed, and no review has seen the change. ");
  });

  // Two rules at the one read of the question's step (sayPendingPersonLines): an
  // offer with nothing left to say goes off the record, and the line `ask` has the
  // say on is passed by and stays on it.
  test("an offer that is over and the line that waits, at the question's step: neither is handed out, the one is gone and the other is there for ask", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked({ leftOut: "data" });
    const offer = buildSourceOffer({
      why: "there are more of them than AI-DLC can check. Most of what it met is in data (60 files)", path: "data", kind: "folder", repair: "",
    }) as string;
    expect(addPendingPersonLines(proj, SOLO_SESSION, [offer])).toBe(true);
    const waits = (): string[] => pendingPersonLines(proj, SOLO_SESSION).lines.filter((line) => line === offer || line.startsWith("I finished "));
    expect(waits()).toEqual([expect.stringContaining(waiting("alpha")), offer]);
    const step = atCheckpoint(proj);
    expect(ours(step)).toEqual([]);
    expect(step.change_notices ?? []).not.toContain(offer);
    expect(waits()).toEqual([expect.stringContaining(waiting("alpha"))]);
    expect(ours(asks(proj))).toEqual([QUESTION]);
  });

  // The question is not this turn's: the agent settles the command with the person first, maybe in plain words.
  test("with no check command approved yet, the step carries the line that waits as any other does", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked({ command: false });
    const step = runNext(proj);
    expect(step.construction_checkpoint, JSON.stringify(step).slice(0, 800)).toMatchObject({ kind: "skeleton", human_required: true, command_authorized: false });
    expect(ours(step)).toEqual([expect.stringContaining(waiting("alpha"))]);
  });

  // No question follows a check that did not pass, and an approval in words over
  // it asks none either, so the line comes at that halt.
  test("a check that does not pass: the line that waits is said at the halt, and the question after the fix has its own alone", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked();
    expect(ours(atCheckpoint(proj))).toEqual([]);
    checkExits(proj, 1);
    const failed = soloCheckpoint(proj, "verify", [], "skeleton");
    expect(failed.json.verified, failed.out).toBe(false);
    expect(ours(failed.json)).toEqual([expect.stringContaining(waiting("alpha"))]);
    checkExits(proj, 0);
    expect(ours(asks(proj))).toEqual([QUESTION]);
  });

  test("their word to approve over the check that did not pass, given in a new chat: the check's answer hands on the line that waits", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked();
    atCheckpoint(proj);
    checkExits(proj, 1);
    expect(soloCheckpoint(proj, "verify", [], "skeleton").json.verified).toBe(false);
    const chat = "01995000-7a11-7000-8000-00000000c338";
    Bun.sleepSync(1100);
    chatOf(chat);
    personSays(proj, "approve it as it is, the check is wrong", chat);
    const message = auditBlockField(readAuditShardEvents(proj).findLast((row) => row.event === "HUMAN_TURN")!.block, "Message Id")!;
    expect(ours(atCheckpoint(proj))).toEqual([]);
    const over = soloCheckpoint(proj, "verify", ["--over-failed-check", "--message", message], "skeleton", chat);
    expect(over.json, over.out).toMatchObject({ verified: false, check_not_passed: { approved_in_words: true } });
    expect(ours(over.json)).toEqual([expect.stringContaining(waiting("alpha"))]);
  });

  test("in Claude Code's terminal a check that does not pass shows the line that waits when the turn ends", () => {
    chatOf(SOLO_SESSION, "cli");
    const { proj } = walked();
    atCheckpoint(proj);
    checkExits(proj, 1);
    expect(soloCheckpoint(proj, "verify", [], "skeleton").json).not.toHaveProperty("change_notices");
    expect(shown(proj, "stop")).toContain(waiting("alpha"));
    checkExits(proj, 0);
    asks(proj);
    expect(shown(proj)).toBe("");
    expect(inBox(proj)).toBe(QUESTION);
  });

  test("a review that gave no list stays in the line that waits", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked({ list: false });
    atCheckpoint(proj);
    expect(ours(asks(proj))[0]).toStartWith("I finished Functional Design for alpha and went on, though its last review says it is not ready. It gave no list of points I can name;");
  });

  test("status lists the same points once the question names them, and none after the person's Approve", () => {
    chatOf(SOLO_SESSION);
    const { proj } = walked();
    const rows = openRows(proj);
    expect(rows).toEqual([expect.stringContaining("Functional Design for alpha")]);
    atCheckpoint(proj);
    expect(ours(asks(proj))).toEqual([QUESTION]);
    expect(openRows(proj)).toEqual(rows);
    personSays(proj, "Approve");
    const approved = soloCheckpoint(proj, "approve", ["--user-input", "Approve"], "skeleton");
    expect(approved.json.approved, approved.out).toBe(true);
    expect(openRows(proj)).toEqual([]);
  });
});
