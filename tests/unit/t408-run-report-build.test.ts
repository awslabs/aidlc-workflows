// covers: function:buildRunReport, function:fmtTokensCompact
//
// t408-run-report-build - the pure run report builder puts a run's cost per
// phase, stage, visit and agent next to what the run delivered. Credits and
// USD are never combined, an unpriced model shows `unknown`, a column with no
// data in the whole run is left out, and the same input gives the same bytes.
// Goldens live in tests/fixtures/run-report/; set AIDLC_UPDATE_GOLDENS=1 to
// rewrite them after a deliberate change.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRunReport, storyFigures, type RunReportInput } from "../../dist/claude/.claude/tools/aidlc-run-report.ts";
import type { StageBucket, Totals, UsageAggregate } from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import type { AuditShardEvent } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import type { StageEntry } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

const GOLDEN_DIR = join(import.meta.dir, "..", "fixtures", "run-report");

function golden(name: string, actual: string): void {
  const path = join(GOLDEN_DIR, name);
  if (process.env.AIDLC_UPDATE_GOLDENS === "1") {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, actual);
  }
  expect(existsSync(path)).toBe(true);
  expect(actual).toBe(readFileSync(path, "utf8"));
}

function stage(slug: string, name: string, phase: string, lead: string, n: string): StageEntry {
  return { slug, number: n, name, phase, execution: "ALWAYS", lead_agent: lead, support_agents: [], mode: "" };
}

const GRAPH: StageEntry[] = [
  stage("requirements-analysis", "Requirements Analysis", "inception", "aidlc-product-agent", "2.1"),
  stage("application-design", "Application Design", "inception", "aidlc-architect-agent", "2.2"),
  stage("code-generation", "Code Generation", "construction", "aidlc-developer-agent", "3.1"),
  stage("build-and-test", "Build and Test", "construction", "aidlc-quality-agent", "3.2"),
];

let pos = 0;
function ev(event: string, timestamp: string, fields: Record<string, string> = {}): AuditShardEvent {
  const lines = [`## ${event}`, `**Timestamp**: ${timestamp}`, `**Event**: ${event}`];
  for (const [k, v] of Object.entries(fields)) lines.push(`**${k}**: ${v}`);
  return { block: lines.join("\n"), event, pos: pos++, shard: "audit.md", shardIndex: 0, timestamp };
}

// An artifact row as the write hook records it: the file and its path under
// the record as a breadcrumb.
const RECORD = "/placeholder/project/aidlc/spaces/default/intents/fixture-intent";
function artifact(recordPath: string): Record<string, string> {
  return { Tool: "Write", File: `${RECORD}/${recordPath}`, Context: recordPath.split("/").join(" > ") };
}

function totals(p: { input?: number; output?: number; cacheRead?: number; usd?: number; credits?: number }): Totals {
  return {
    tokens: { input: p.input ?? 0, output: p.output ?? 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: p.cacheRead ?? 0 },
    usd: p.usd ?? 0,
    credits: p.credits ?? 0,
  };
}

function sum(list: Totals[]): Totals {
  const out = totals({});
  for (const t of list) {
    out.tokens.input += t.tokens.input;
    out.tokens.output += t.tokens.output;
    out.tokens.cacheRead += t.tokens.cacheRead;
    out.usd += t.usd;
    out.credits += t.credits;
  }
  return out;
}

function bucket(byAgent: Record<string, Totals>, byModel: Record<string, Totals> = {}, extra: Partial<StageBucket> = {}): StageBucket {
  return { totals: sum(Object.values(byAgent)), byModel, byAgent, subAgents: {}, ...extra };
}

function aggregate(byStage: Record<string, StageBucket>): UsageAggregate {
  const buckets = Object.values(byStage);
  const byModel: Record<string, Totals> = {};
  const byAgent: Record<string, Totals> = {};
  for (const b of buckets) {
    for (const [k, t] of Object.entries(b.byModel)) byModel[k] = sum([byModel[k] ?? totals({}), t]);
    for (const [k, t] of Object.entries(b.byAgent)) byAgent[k] = sum([byAgent[k] ?? totals({}), t]);
  }
  return { totals: sum(buckets.map((b) => b.totals)), byStage, byModel, byAgent };
}

// Requirements Analysis approved, gone back to and approved again; Application
// Design approved with two reviewer runs; one unit completed.
function kiroEvents(): AuditShardEvent[] {
  return [
    ev("STAGE_STARTED", "2026-11-17T10:00:00Z", { Stage: "requirements-analysis" }),
    ev("HUMAN_TURN", "2026-11-17T10:05:00Z"),
    ev("ARTIFACT_CREATED", "2026-11-17T10:10:00Z", artifact("inception/requirements-analysis/requirements.md")),
    ev("REVIEW_COMPLETED", "2026-11-17T10:15:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_COMPLETED", "2026-11-17T10:20:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_REVISING", "2026-11-17T10:58:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_STARTED", "2026-11-17T11:00:00Z", { Stage: "requirements-analysis" }),
    ev("HUMAN_TURN", "2026-11-17T11:02:00Z"),
    ev("ARTIFACT_CREATED", "2026-11-17T11:05:00Z", artifact("inception/requirements-analysis/requirements-analysis-questions.md")),
    ev("STAGE_COMPLETED", "2026-11-17T11:30:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_STARTED", "2026-11-17T11:30:00Z", { Stage: "application-design" }),
    ev("ARTIFACT_CREATED", "2026-11-17T11:40:00Z", artifact("inception/application-design/components.md")),
    ev("ARTIFACT_CREATED", "2026-11-17T11:50:00Z", artifact("inception/application-design/component-methods.md")),
    ev("GATE_REJECTED", "2026-11-17T12:10:00Z", { Stage: "application-design" }),
    ev("STAGE_REVISING", "2026-11-17T12:10:00Z", { Stage: "application-design" }),
    ev("REVIEW_COMPLETED", "2026-11-17T12:20:00Z", { Stage: "application-design" }),
    ev("STAGE_COMPLETED", "2026-11-17T12:45:00Z", { Stage: "application-design" }),
    ev("UNIT_COMPLETED", "2026-11-17T12:50:00Z", { Stage: "application-design", Unit: "unit-alpha" }),
  ];
}

function kiroUsage(): UsageAggregate {
  return aggregate({
    "requirements-analysis#1": bucket({ "aidlc-product-agent": totals({ credits: 6 }) }),
    "requirements-analysis#2": bucket({ "aidlc-product-agent": totals({ credits: 2.5 }) }),
    "application-design#1": bucket(
      { "aidlc-architect-agent": totals({ credits: 4 }), conductor: totals({ credits: 0.5 }) },
      {},
      { subAgents: { "aidlc-architecture-reviewer-agent": { runs: 2, ms: 250_000 } } },
    ),
  });
}

function kiroInput(): RunReportInput {
  return {
    label: "2026-11-17-todo-api",
    scope: "classic",
    shares: [{ harnesses: ["Kiro"], credits: 13, tokens: false }],
    status: "completed",
    startedAt: "2026-11-17T10:00:00Z",
    endedAt: "2026-11-17T12:50:00Z",
    events: kiroEvents(),
    graph: GRAPH,
    usage: kiroUsage(),
  };
}

// Code Generation approved; Build and Test still open.
function claudeEvents(): AuditShardEvent[] {
  return [
    ev("STAGE_STARTED", "2026-11-17T09:00:00Z", { Stage: "code-generation" }),
    ev("HUMAN_TURN", "2026-11-17T09:01:00Z"),
    ev("ARTIFACT_CREATED", "2026-11-17T09:20:00Z", artifact("construction/code-generation/code-generation-plan.md")),
    ev("REVIEW_COMPLETED", "2026-11-17T09:40:00Z", { Stage: "code-generation" }),
    ev("BOLT_COMPLETED", "2026-11-17T09:45:00Z"),
    ev("BOLT_FAILED", "2026-11-17T09:46:00Z"),
    ev("STAGE_COMPLETED", "2026-11-17T10:30:00Z", { Stage: "code-generation" }),
    ev("STAGE_STARTED", "2026-11-17T10:30:00Z", { Stage: "build-and-test" }),
    ev("ARTIFACT_CREATED", "2026-11-17T10:30:40Z", artifact("construction/build-and-test/build-and-test-results.md")),
  ];
}

function claudeUsage(): UsageAggregate {
  const main = totals({ input: 12_000, cacheRead: 400_000, output: 30_000, usd: 1.5 });
  const reviewer = totals({ input: 5_000, cacheRead: 80_000, output: 4_000, usd: 0.4 });
  const tester = totals({ input: 900, output: 200, usd: 0.02 });
  return aggregate({
    "code-generation#1": bucket(
      { main, "aidlc-architecture-reviewer-agent": reviewer },
      { "opus-5-5": sum([main, reviewer]) },
    ),
    "build-and-test#1": bucket({ main: tester }, { "opus-5-5": tester }),
  });
}

function claudeInput(): RunReportInput {
  return {
    label: "2026-11-17-billing-fix",
    scope: "fix",
    shares: [{ harnesses: ["Claude Code"], credits: 0, tokens: true }],
    status: "active",
    startedAt: "2026-11-17T09:00:00Z",
    endedAt: null,
    events: claudeEvents(),
    graph: GRAPH,
    usage: claudeUsage(),
  };
}

function mixedInput(): RunReportInput {
  const main = totals({ input: 20_000, output: 6_000, usd: 0.75 });
  return {
    label: "2026-11-17-mixed",
    scope: "classic",
    shares: [
      { harnesses: ["Kiro"], credits: 3.2, tokens: false },
      { harnesses: ["Claude Code"], credits: 0, tokens: true },
    ],
    status: "completed",
    startedAt: "2026-11-17T08:00:00Z",
    endedAt: "2026-11-18T08:00:00Z",
    events: [
      ev("STAGE_STARTED", "2026-11-17T08:00:00Z", { Stage: "requirements-analysis" }),
      ev("STAGE_COMPLETED", "2026-11-17T08:00:45Z", { Stage: "requirements-analysis" }),
      ev("STAGE_STARTED", "2026-11-17T09:00:00Z", { Stage: "code-generation" }),
      ev("STAGE_COMPLETED", "2026-11-17T11:15:00Z", { Stage: "code-generation" }),
      ev("UNIT_COMPLETED", "2026-11-17T11:16:00Z", { Stage: "code-generation", Unit: "unit-alpha" }),
    ],
    graph: GRAPH,
    usage: aggregate({
      "requirements-analysis#1": bucket({ "aidlc-product-agent": totals({ credits: 3.2 }) }),
      "code-generation#1": bucket({ main }, { "sonnet-5-5": main }),
    }),
  };
}

// A unit-major Construction walk of two Units, in the order and spacing a
// real Kiro run writes. Construction opens in the second Delivery Planning's
// gate closes in, and the stage's own start and completion bracket the whole
// walk. Each Unit step's work (questions, decisions, artifacts, sensors, the
// review) comes first; UNIT_STARTED and UNIT_COMPLETED are written together,
// seconds apart, when the step is approved. UNIT_SKIPPED marks a step the Unit
// skips, and the Unit's checkpoint (a unit-end gate on Code Generation) comes
// after its last step. Unit Alpha's checkpoint sends it back once
// (GATE_REJECTED, no STAGE_REVISING), so its Code Generation runs again inside
// the same stage visit.
const UNIT_GRAPH: StageEntry[] = [
  stage("delivery-planning", "Delivery Planning", "inception", "aidlc-delivery-agent", "2.9"),
  stage("functional-design", "Functional Design", "construction", "aidlc-architect-agent", "3.1"),
  stage("nfr-requirements", "NFR Requirements", "construction", "aidlc-architect-agent", "3.2"),
  stage("nfr-design", "NFR Design", "construction", "aidlc-architect-agent", "3.3"),
  stage("infrastructure-design", "Infrastructure Design", "construction", "aidlc-aws-platform-agent", "3.4"),
  stage("code-generation", "Code Generation", "construction", "aidlc-developer-agent", "3.5"),
  stage("build-and-test", "Build and Test", "construction", "aidlc-quality-agent", "3.6"),
];
const UNIT = "unit-alpha";
const UNIT_B = "unit-beta";
const PER_UNIT = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];
const unitRow = (slug: string, unit = UNIT) => ({ Stage: slug, Unit: unit, "Run floor": "placeholder-floor" });
const sensorRow = (slug: string, sensor: string) => ({
  "Fire id": "0000abcd", "Sensor ID": sensor, "Stage slug": slug, Unit: UNIT, "Output path": "placeholder/output.md",
});
const checkpointRow = (unit = UNIT) => ({
  Unit: unit, Stage: "code-generation", Stages: PER_UNIT.join(", "), "Gate Stages": PER_UNIT.join(", "),
  "Gate Scope": "unit-end", Checkpoint: "unit", Fingerprint: "placeholder-fingerprint",
});
const unitArtifact = (slug: string, name: string) => artifact(`construction/${UNIT}/${slug}/${name}`);
// A Unit step as the engine closes it: approved, then started and completed.
const unitStep = (slug: string, at: string, unit = UNIT) => [
  ev("UNIT_STARTED", `2026-11-18T${at}:00Z`, unitRow(slug, unit)),
  ev("UNIT_COMPLETED", `2026-11-18T${at}:04Z`, unitRow(slug, unit)),
];

function unitMajorEvents(): AuditShardEvent[] {
  return [
    ev("STAGE_STARTED", "2026-11-18T13:00:00Z", { Stage: "delivery-planning" }),
    ev("GATE_APPROVED", "2026-11-18T13:10:00Z", { Stage: "delivery-planning" }),
    ev("STAGE_COMPLETED", "2026-11-18T13:10:00Z", { Stage: "delivery-planning" }),
    ev("PHASE_COMPLETED", "2026-11-18T13:10:00Z", { Phase: "inception" }),
    ev("PHASE_STARTED", "2026-11-18T13:10:00Z", { Phase: "construction" }),
    ev("STAGE_STARTED", "2026-11-18T13:10:00Z", { Stage: "functional-design" }),
    ev("QUESTION_ASKED", "2026-11-18T13:10:04Z", { Stage: "functional-design" }),
    ev("HUMAN_TURN", "2026-11-18T13:10:20Z", { Origin: "person", Source: "typed" }),
    ev("UNIT_OWNERSHIP_SET", "2026-11-18T13:10:30Z", { Units: `${UNIT}, ${UNIT_B}` }),
    ev("DECISION_RECORDED", "2026-11-18T13:14:00Z", unitRow("functional-design")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:20:00Z", unitArtifact("functional-design", "functional-spec.md")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:21:00Z", artifact(".aidlc-engine/reviews/placeholder.json")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:21:30Z", artifact(".aidlc-engine/questions.json")),
    ev("SENSOR_FIRED", "2026-11-18T13:22:00Z", sensorRow("functional-design", "aidlc-required-sections")),
    ev("SENSOR_PASSED", "2026-11-18T13:22:01Z", { ...sensorRow("functional-design", "aidlc-required-sections"), "Duration ms": "40" }),
    ev("REVIEW_REQUESTED", "2026-11-18T13:23:00Z", unitRow("functional-design")),
    ev("SUBAGENT_DISPATCHED", "2026-11-18T13:23:30Z"),
    ev("SUBAGENT_COMPLETED", "2026-11-18T13:27:30Z"),
    ev("REVIEW_COMPLETED", "2026-11-18T13:28:00Z", { Stage: "functional-design", Unit: UNIT }),
    ...unitStep("functional-design", "13:30"),
    ev("ARTIFACT_CREATED", "2026-11-18T13:33:00Z", unitArtifact("nfr-requirements", "nfr-requirements.md")),
    ...unitStep("nfr-requirements", "13:35"),
    ev("ARTIFACT_CREATED", "2026-11-18T13:38:00Z", unitArtifact("nfr-design", "nfr-design-patterns.md")),
    ...unitStep("nfr-design", "13:40"),
    ev("UNIT_SKIPPED", "2026-11-18T13:40:30Z", unitRow("infrastructure-design")),
    ev("PLAN_APPROVAL_RECORDED", "2026-11-18T13:45:00Z", unitRow("code-generation")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:50:00Z", unitArtifact("code-generation", "code-generation-plan.md")),
    ev("SENSOR_FAILED", "2026-11-18T14:00:00Z", { ...sensorRow("code-generation", "aidlc-linter"), "Findings count": "2" }),
    ev("SENSOR_COULD_NOT_RUN", "2026-11-18T14:00:30Z", { ...sensorRow("code-generation", "aidlc-type-check"), Note: "placeholder" }),
    ...unitStep("code-generation", "14:05"),
    ev("CHECKPOINT_VERIFICATION_RECORDED", "2026-11-18T14:05:30Z", unitRow("code-generation")),
    ev("GATE_REJECTED", "2026-11-18T14:06:00Z", { ...checkpointRow(), Feedback: "placeholder feedback" }),
    ev("HUMAN_TURN", "2026-11-18T14:06:30Z", { Origin: "person", Source: "typed" }),
    ev("ARTIFACT_CREATED", "2026-11-18T14:10:00Z", unitArtifact("code-generation", "code-summary.md")),
    ev("SENSOR_PASSED", "2026-11-18T14:15:00Z", { ...sensorRow("code-generation", "aidlc-linter"), "Duration ms": "50" }),
    ...unitStep("code-generation", "14:16"),
    ev("GATE_APPROVED", "2026-11-18T14:17:00Z", { ...checkpointRow(), "User Input": "Approve" }),
    ev("REVIEW_REQUESTED", "2026-11-18T14:20:00Z", unitRow("functional-design", UNIT_B)),
    ...unitStep("functional-design", "14:25", UNIT_B),
    ev("UNIT_SKIPPED", "2026-11-18T14:25:20Z", unitRow("nfr-requirements", UNIT_B)),
    ev("UNIT_SKIPPED", "2026-11-18T14:25:20Z", unitRow("nfr-design", UNIT_B)),
    ev("UNIT_SKIPPED", "2026-11-18T14:25:20Z", unitRow("infrastructure-design", UNIT_B)),
    ev("PLAN_APPROVAL_RECORDED", "2026-11-18T14:30:00Z", unitRow("code-generation", UNIT_B)),
    ...unitStep("code-generation", "14:40", UNIT_B),
    ev("GATE_APPROVED", "2026-11-18T14:40:30Z", { ...checkpointRow(UNIT_B), "User Input": "Approve" }),
    ev("ARTIFACT_CREATED", "2026-11-18T14:40:40Z", artifact("codekb/placeholder-repo/summary.md")),
    ev("STAGE_COMPLETED", "2026-11-18T14:41:00Z", { Stage: "functional-design" }),
    ev("STAGE_STARTED", "2026-11-18T14:41:01Z", { Stage: "nfr-requirements" }),
    ev("STAGE_COMPLETED", "2026-11-18T14:41:05Z", { Stage: "nfr-requirements" }),
    ev("STAGE_STARTED", "2026-11-18T14:41:05Z", { Stage: "nfr-design" }),
    ev("STAGE_COMPLETED", "2026-11-18T14:41:09Z", { Stage: "nfr-design" }),
    ev("STAGE_STARTED", "2026-11-18T14:41:09Z", { Stage: "code-generation" }),
    ev("STAGE_COMPLETED", "2026-11-18T14:41:14Z", { Stage: "code-generation" }),
    ev("STAGE_STARTED", "2026-11-18T14:42:00Z", { Stage: "build-and-test" }),
    ev("ARTIFACT_CREATED", "2026-11-18T14:47:00Z", artifact("construction/build-and-test/build-and-test-results.md")),
    ev("STAGE_COMPLETED", "2026-11-18T15:02:00Z", { Stage: "build-and-test" }),
  ];
}

function unitMajorInput(): RunReportInput {
  return {
    label: "2026-11-18-unit-walk",
    scope: "classic",
    shares: [{ harnesses: ["Kiro"], credits: 22, tokens: false }],
    status: "completed",
    startedAt: "2026-11-18T13:00:00Z",
    endedAt: "2026-11-18T15:02:00Z",
    events: unitMajorEvents(),
    graph: UNIT_GRAPH,
    usage: aggregate({
      "delivery-planning#1": bucket({ "aidlc-delivery-agent": totals({ credits: 2 }) }),
      "functional-design#1": bucket({ "aidlc-architect-agent": totals({ credits: 6 }) }),
      "nfr-requirements#1": bucket({ "aidlc-architect-agent": totals({ credits: 1.5 }) }),
      "nfr-design#1": bucket({ "aidlc-architect-agent": totals({ credits: 1.5 }) }),
      "code-generation#1": bucket({ "aidlc-developer-agent": totals({ credits: 9 }) }),
      "build-and-test#1": bucket({ "aidlc-quality-agent": totals({ credits: 2 }) }),
    }),
  };
}

function stageLine(out: string, name: string): string[] {
  const line = out.split("\n").find((l) => l.startsWith("| Construction | " + name + " |")) ?? "";
  return line.split("|").slice(1, -1).map((c) => c.trim());
}

function stageColumn(out: string, name: string, column: string): string {
  const header = out.split("\n").find((l) => l.startsWith("| Phase | Stage |")) ?? "";
  const at = header.split("|").slice(1, -1).map((c) => c.trim()).indexOf(column);
  return stageLine(out, name)[at] ?? "";
}

describe("t408 buildRunReport", () => {
  test("kiro run golden", () => {
    const out = buildRunReport(kiroInput());
    golden("kiro-run.md", out);
    expect(out).toContain("Cost (rework)");
    expect(out).not.toContain("USD");
    expect(out).toContain("aidlc-architecture-reviewer-agent ×2, 4m");
    expect(out).toContain("Kiro credits include sub-agent work");
    expect(out).toContain("charged to the stage where it ended");
  });

  test("claude run golden", () => {
    const out = buildRunReport(claudeInput());
    golden("claude-run.md", out);
    const agentSection = out.slice(out.indexOf("## By agent"));
    expect(agentSection).toContain("| aidlc-developer-agent |");
    expect(agentSection).not.toContain("| main |");
    expect(agentSection).toMatch(/\| aidlc-architecture-reviewer-agent \|.*\$0\.40/);
    expect(out).not.toContain("credits");
    expect(out).toContain("in progress");
  });

  test("mixed run keeps the currencies apart", () => {
    const out = buildRunReport(mixedInput());
    golden("mixed-run.md", out);
    const costLine = out.split("\n").find((l) => l.startsWith("Cost:")) ?? "";
    expect(costLine).toContain("3.2 credits");
    expect(costLine).toContain("$0.75");
    const phaseHeader = out.split("\n").find((l) => l.startsWith("| Phase | Stages")) ?? "";
    expect(phaseHeader).toContain("| Credits |");
    expect(phaseHeader).toContain("| USD |");
  });

  test("no usage omits cost columns", () => {
    const out = buildRunReport({ ...kiroInput(), usage: null });
    expect(out).not.toContain("Credits");
    expect(out).not.toContain("USD");
    expect(out).not.toContain("Tokens");
    expect(out).not.toContain("Cost (first visit)");
    expect(out).not.toContain("Ratios:");
    expect(out).toContain("| Reviews |");
    expect(out).toContain("| Artifacts |");
    expect(out).toContain("Cost: no usage recorded");
  });

  test("unknown model shows unknown", () => {
    const main = totals({ input: 10_000, output: 2_000 });
    const out = buildRunReport({
      ...claudeInput(),
      usage: aggregate({ "code-generation#1": bucket({ main }, { "mystery-model-9": main }) }),
    });
    expect(out).toMatch(/\| aidlc-developer-agent \|[^\n]*\| unknown \|/);
    expect(out).not.toContain("$0.00");
    expect(out).toContain("- Cost unknown for: mystery-model-9");
  });

  test("the header names the harnesses the shares recorded, read from the data when a share names none", () => {
    const header = (shares: RunReportInput["shares"]) => buildRunReport({ ...kiroInput(), shares }).split("\n")[1];
    expect(header(kiroInput().shares)).toContain("Harness: Kiro ·");
    expect(header([{ harnesses: null, credits: 2, tokens: false }])).toContain("Harness: Kiro ·");
    expect(header([{ harnesses: null, credits: 0, tokens: true }])).toContain("Harness: Claude Code ·");
    expect(header([
      { harnesses: ["Kiro"], credits: 2, tokens: false },
      { harnesses: ["Claude Code"], credits: 0, tokens: true },
      { harnesses: ["Kiro"], credits: 1, tokens: false },
    ])).toContain("Harnesses: Claude Code, Kiro ·");
    expect(header([])).not.toContain("Harness");
  });

  test("V2 note only when a Kiro CLI (V2) share recorded no credits", () => {
    const v2 = { harnesses: ["Kiro CLI (V2)"], credits: 0, tokens: false };
    expect(buildRunReport({ ...kiroInput(), shares: [v2] })).toContain("No credit data for Kiro CLI V2 sessions.");
    expect(buildRunReport({ ...kiroInput(), shares: [{ ...v2, credits: 3 }] })).not.toContain("Kiro CLI V2");
    expect(buildRunReport({ ...kiroInput(), shares: [{ harnesses: ["Kiro"], credits: 0, tokens: false }] })).not.toContain("Kiro CLI V2");
    expect(buildRunReport({ ...kiroInput(), shares: [], usage: null })).not.toContain("Kiro CLI V2");
  });

  test("a migrated bucket notes its combined visits", () => {
    const usage = kiroUsage();
    usage.byStage["application-design#1"].migrated = true;
    const out = buildRunReport({ ...kiroInput(), usage });
    expect(out).toContain("Earlier visits combined: Application Design");
  });

  test("conductor keeps its credits but leads no stage", () => {
    const out = buildRunReport(kiroInput());
    expect(out).toContain("| conductor | — | 0.5 |");
    expect(out).toContain("| aidlc-architect-agent | 1 | 4.0 |");
  });

  test("main usage on a stage outside the graph has no lead agent", () => {
    const main = totals({ input: 1_000, output: 500, usd: 0.1 });
    const out = buildRunReport({
      ...claudeInput(),
      events: [
        ev("STAGE_STARTED", "2026-11-17T09:00:00Z", { Stage: "custom-stage" }),
        ev("STAGE_COMPLETED", "2026-11-17T09:10:00Z", { Stage: "custom-stage" }),
      ],
      usage: aggregate({ "custom-stage#1": bucket({ main }, { "opus-5-5": main }) }),
    });
    expect(out).toContain("| (no lead agent) | — | $0.10 |");
    expect(out.slice(out.indexOf("## By agent"))).not.toMatch(/^\| — \|/m);
  });

  test("mixed run ratios divide each currency by its own stages and skip per-unit", () => {
    const ratios = buildRunReport(mixedInput()).split("\n").find((l) => l.startsWith("Ratios:")) ?? "";
    expect(ratios).toContain("3.2 credits/approved stage");
    expect(ratios).toContain("$0.75/approved stage");
    expect(ratios).not.toContain("/unit");
  });

  test("one gate rejection counts as one revision", () => {
    const out = buildRunReport(kiroInput());
    expect(out).not.toContain("| Rework |");
    expect(out).toMatch(/\| Application Design \| aidlc-architect-agent \| 1 \| approved \| 1h15m \| 4\.5 cr \| — \| 1 \| 1 \|/);
  });

  test("unit-major construction golden", () => {
    golden("unit-major-run.md", buildRunReport(unitMajorInput()));
  });

  test("a unit-major stage's time is its Units' steps, each from the walk's previous boundary to the step's own completion", () => {
    const out = buildRunReport(unitMajorInput());
    // Alpha's step from Construction's start (13:10:00 to 13:30:04), Beta's
    // from Alpha's checkpoint (14:17:00 to 14:25:04).
    expect(stageColumn(out, "Functional Design", "Time")).toBe("28m");
    expect(stageColumn(out, "NFR Requirements", "Time")).toBe("5m");
    expect(stageColumn(out, "NFR Design", "Time")).toBe("5m");
    // Only skipped, so no time.
    expect(stageColumn(out, "Infrastructure Design", "Time")).toBe("—");
    // Alpha 13:40:30 to its approved checkpoint at 14:17:00 (the rejection
    // and rework included), Beta 14:25:20 to 14:40:30.
    expect(stageColumn(out, "Code Generation", "Time")).toBe("51m");
    expect(stageColumn(out, "Build and Test", "Time")).toBe("20m");
    expect(out).toMatch(/^\| Construction \| 5 \| 1h49m \|/m);
  });

  test("a unit walk's steps never count the same wall-clock twice", () => {
    const out = buildRunReport({ ...unitMajorInput(), events: unitMajorEvents().filter((e) => !e.block.includes("build-and-test")) });
    // The walk runs 13:10:00 to 14:40:30: 90m30s, of which the skips take 42s.
    const minutes = (name: string) => Number.parseInt(stageColumn(out, name, "Time"), 10);
    const walk = ["Functional Design", "NFR Requirements", "NFR Design", "Code Generation"].map(minutes);
    expect(walk.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(90);
    expect(out).toMatch(/^\| Construction \| 5 \| 1h29m \|/m);
  });

  test("each clone's audit shard is its own walk, so two Units walked at once do not cut each other's steps", () => {
    const shard = (e: AuditShardEvent, shardIndex: number) => ({ ...e, shardIndex });
    const events = [
      shard(ev("STAGE_COMPLETED", "2026-11-18T13:00:00Z", { Stage: "delivery-planning" }), 0),
      shard(ev("STAGE_STARTED", "2026-11-18T13:00:00Z", { Stage: "functional-design" }), 0),
      shard(ev("HUMAN_TURN", "2026-11-18T13:05:00Z", { Origin: "person", Source: "typed" }), 1),
      ...unitStep("functional-design", "13:15", UNIT_B).map((e) => shard(e, 1)),
      ...unitStep("functional-design", "13:20").map((e) => shard(e, 0)),
    ];
    const out = buildRunReport({ ...unitMajorInput(), events });
    // Alpha 13:00:00 to 13:20:04 on one clone; Beta from that clone's first
    // row, 13:05:00 to 13:15:04, on the other.
    expect(stageColumn(out, "Functional Design", "Time")).toBe("30m");
  });

  test("units are counted once each, however many stages they complete", () => {
    const output = buildRunReport(unitMajorInput()).split("\n").find((l) => l.startsWith("Output:")) ?? "";
    expect(output).toContain("2 units,");
  });

  test("a Unit sent back at its checkpoint counts as one revision of its stage, and the Notes say where its rework cost is", () => {
    const out = buildRunReport(unitMajorInput());
    expect(stageColumn(out, "Code Generation", "Revisions")).toBe("1");
    expect(out).toContain("- A Unit sent back for changes is reworked inside the same stage visit, so its rework cost is under Cost (first visit) (1 Unit sent back).");
    // A stage gate's rejection writes GATE_REJECTED and STAGE_REVISING: still one.
    expect(buildRunReport(kiroInput())).toMatch(/\| Application Design \|[^\n]*\| 1 \| approved \|[^\n]*\| 1 \| 1 \|/);
    expect(buildRunReport(kiroInput())).not.toContain("Unit sent back");
  });

  test("engine-internal files are not artifacts, and an artifact is a stage's only by its own path", () => {
    const out = buildRunReport(unitMajorInput());
    const output = out.split("\n").find((l) => l.startsWith("Output:")) ?? "";
    expect(output).toContain("7 artifacts");
    expect(stageColumn(out, "Functional Design", "Artifacts")).toBe("1");
    expect(stageColumn(out, "Code Generation", "Artifacts")).toBe("2");
    expect(stageColumn(out, "Build and Test", "Artifacts")).toBe("1");
    expect(out).toContain("- 1 artifact is outside any one stage, so it is counted in the Output line only.");
  });

  test("human turns carry no stage, so the run counts them and no stage claims them", () => {
    const out = buildRunReport(unitMajorInput());
    expect(out.split("\n").find((l) => l.startsWith("Output:"))).toContain("2 human turns");
    expect(out).not.toContain("| Human turns |");
  });

  test("sensor results per stage, only when the run has any", () => {
    const out = buildRunReport(unitMajorInput());
    expect(stageColumn(out, "Functional Design", "Sensors")).toBe("1✓");
    expect(stageColumn(out, "Code Generation", "Sensors")).toBe("1✓ 1✗ 1 not run");
    expect(stageColumn(out, "Build and Test", "Sensors")).toBe("—");
    expect(buildRunReport(kiroInput())).not.toContain("| Sensors |");
  });

  test("cost per approved stage divides the approved stages' own cost", () => {
    const ratios = buildRunReport(claudeInput()).split("\n").find((l) => l.startsWith("Ratios:")) ?? "";
    expect(ratios).toContain("$1.90/approved stage");
  });

  test("cost per hour of stage time, per currency, over the stages that have time", () => {
    const ratios = (input: RunReportInput) => buildRunReport(input).split("\n").find((l) => l.startsWith("Ratios:")) ?? "";
    // 22 credits over 1h59m48s of stage time.
    expect(ratios(unitMajorInput())).toContain("11.0 credits/stage hour");
    // Build and Test has no time yet, so only Code Generation's $1.90 over 1h30m.
    expect(ratios(claudeInput())).toContain("$1.27/stage hour");
    const mixed = ratios(mixedInput());
    expect(mixed).toContain("256.0 credits/stage hour");
    expect(mixed).toContain("$0.33/stage hour");
    expect(ratios({ ...claudeInput(), events: [] })).not.toContain("stage hour");
  });

  test("a phase counts the stages it worked, not the ones it only skipped", () => {
    const input = mixedInput();
    input.events.push(ev("STAGE_SKIPPED", "2026-11-17T08:30:00Z", { Stage: "application-design" }));
    const out = buildRunReport(input);
    expect(out).toMatch(/^\| Inception \| 1 \| 45s \|/m);
    expect(out).toContain("| Inception | Application Design | aidlc-architect-agent | — | 1 | skipped |");
  });

  test("a host's own report shows its share of the cost beside the whole run's output, with no ratios", () => {
    const out = buildRunReport({ ...unitMajorInput(), view: "host" });
    golden("unit-major-host.md", out);
    const lines = out.split("\n");
    expect(lines[0]).toBe("# Run report — 2026-11-18-unit-walk · this host's share");
    expect(out).toContain("Run `/aidlc --run-report` for the whole run's cost.");
    expect(out).not.toContain("Ratios:");
    expect(out).not.toContain("/stage hour");
    expect(stageColumn(out, "Code Generation", "Time")).toBe("51m");
    expect(stageColumn(out, "Code Generation", "Sensors")).toBe("1✓ 1✗ 1 not run");
    expect(buildRunReport(unitMajorInput())).not.toContain("this host's share");
  });

  test("deterministic", () => {
    expect(buildRunReport(kiroInput())).toBe(buildRunReport(kiroInput()));
    expect(buildRunReport(mixedInput())).toBe(buildRunReport(mixedInput()));
    expect(buildRunReport(unitMajorInput())).toBe(buildRunReport(unitMajorInput()));
  });
});

// Requirements Analysis and Code Generation each approved once, no usage.
function questionsInput(extra: Partial<RunReportInput> = {}): RunReportInput {
  return {
    label: "2026-12-02-ask-run",
    scope: "feature",
    shares: [],
    status: "active",
    startedAt: "2026-12-02T09:00:00Z",
    endedAt: null,
    events: [
      ev("STAGE_STARTED", "2026-12-02T09:00:00Z", { Stage: "requirements-analysis" }),
      ev("STAGE_COMPLETED", "2026-12-02T09:30:00Z", { Stage: "requirements-analysis" }),
      ev("STAGE_STARTED", "2026-12-02T10:00:00Z", { Stage: "code-generation" }),
      ev("STAGE_COMPLETED", "2026-12-02T11:00:00Z", { Stage: "code-generation" }),
    ],
    graph: GRAPH,
    usage: null,
    ...extra,
  };
}

describe("t408 questions", () => {
  test("shows questions by stage, by phase and in the output line", () => {
    const out = buildRunReport(questionsInput({ questions: { "requirements-analysis": 8, "code-generation": 2 } }));
    expect(out).toContain(", 10 questions,");
    expect(out).toContain("| Phase | Stages | Time | Reviews | Revisions | Questions |");
    expect(out).toContain("| Inception | 1 | 30m | 0 | 0 | 8 |");
    expect(out).toContain("| Construction | 1 | 1h0m | 0 | 0 | 2 |");
    expect(out).toContain("| Reviews | Revisions | Artifacts | Questions |");
    expect(out).toContain("| Inception | Requirements Analysis | aidlc-product-agent | 1 | approved | 30m | 0 | 0 | 0 | 8 |");
    expect(stageColumn(out, "Code Generation", "Questions")).toBe("2");
    golden("questions-run.md", out);
  });

  test("says one question in the singular", () => {
    expect(buildRunReport(questionsInput({ questions: { "code-generation": 1 } }))).toMatch(/, 1 question(?!s)/);
  });

  test("a run with no questions has no Questions column and no questions figure", () => {
    const plain = buildRunReport(questionsInput());
    const none: Record<string, number>[] = [{}, { "code-generation": 0 }];
    for (const questions of none) {
      const out = buildRunReport(questionsInput({ questions }));
      expect(out).not.toContain("Questions");
      expect(out).not.toContain("question");
      expect(out).toBe(plain);
    }
    expect(plain).not.toContain("uestion");
  });

  test("a stage known only by its questions file still gets a row", () => {
    const out = buildRunReport(questionsInput({ questions: { "application-design": 4 } }));
    expect(out).toContain("| Inception | Application Design | aidlc-architect-agent | 0 | — | — | 0 | 0 | 0 | 4 |");
    expect(out).toContain(", 4 questions,");
  });

  test("a stage with no questions shows 0 beside one that has some", () => {
    const out = buildRunReport(questionsInput({ questions: { "requirements-analysis": 3 } }));
    expect(stageColumn(out, "Code Generation", "Questions")).toBe("0");
  });
});

const STORIES = [
  "# User Stories",
  "",
  "**Granularity:** fine",
  "",
  "## US1.1 Sign in",
  "- AC1.1.1 …",
  "- AC1.1.2 …",
  "- AC1.1.3 …",
  "## US1.2 Sign out",
  "- AC1.2.1 …",
  "Depends on US1.1 (see AC1.1.1).",
  "## US2.1 Export",
  "No criteria yet.",
].join("\n");

describe("t408 user stories", () => {
  test("counts each id once and a story with no criteria as zero", () => {
    expect(storyFigures(STORIES)).toEqual({
      granularity: "fine",
      stories: 3,
      groups: 2,
      criteria: 4,
      minCriteria: 0,
      maxCriteria: 3,
    });
    expect(storyFigures(STORIES.replace(/\n/g, "\r\n"))).toEqual(storyFigures(STORIES));
  });

  test("a criterion of a story the file does not have is not counted", () => {
    expect(storyFigures(`${STORIES}\n- AC9.9.1 orphan`).criteria).toBe(4);
  });

  test("an unknown or missing granularity prints a dash", () => {
    expect(storyFigures(STORIES.replace("fine", "moyenne")).granularity).toBeNull();
    expect(storyFigures(STORIES.replace("**Granularity:** fine", "")).granularity).toBeNull();
    expect(storyFigures("Chosen: **Granularity:** fine in prose").granularity).toBeNull();
    const out = buildRunReport(questionsInput({ stories: { ...storyFigures(STORIES), granularity: null } }));
    expect(out).toContain("| — | 3 | 2 | 1.3 (0–3) |");
  });

  test("prints the section after By stage", () => {
    const out = buildRunReport(questionsInput({ stories: storyFigures(STORIES) }));
    expect(out).toContain(
      "## User stories\n\n| Granularity chosen | Stories | Groups | Criteria per story |\n|---|---|---|---|\n| fine | 3 | 2 | 1.3 (0–3) |",
    );
    expect(out.indexOf("## By stage")).toBeLessThan(out.indexOf("## User stories"));
    expect(out.indexOf("## User stories")).toBeLessThan(out.indexOf("## By agent"));
    golden("stories-run.md", out);
  });

  test("a host's own report carries the section too", () => {
    expect(buildRunReport(questionsInput({ view: "host", stories: storyFigures(STORIES) }))).toContain("## User stories");
  });

  test("a file with no story id it can read shows dashes, never zeros", () => {
    const out = buildRunReport(questionsInput({ stories: storyFigures("# User Stories\n\n**Granularity:** coarse\n\n## Story 1\n") }));
    expect(out).toContain("| coarse | — | — | — |");
  });

  test("reads the granularity line as a list item or with a capital too", () => {
    expect(storyFigures("# User Stories\n- **Granularity:** fine\n").granularity).toBe("fine");
    expect(storyFigures("# User Stories\n  **Granularity:** In-Between\n").granularity).toBe("in-between");
    expect(storyFigures("# User Stories\n* **Granularity:** COARSE\n").granularity).toBe("coarse");
  });

  test("no stories.md means no section", () => {
    const plain = buildRunReport(questionsInput());
    for (const stories of [undefined, null]) {
      const out = buildRunReport(questionsInput({ stories }));
      expect(out).not.toContain("## User stories");
      expect(out).toBe(plain);
    }
  });
});
