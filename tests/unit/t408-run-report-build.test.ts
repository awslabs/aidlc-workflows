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
import { buildRunReport, type RunReportInput } from "../../dist/claude/.claude/tools/aidlc-run-report.ts";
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

// A unit-major Construction walk of one Unit, in the shapes the engine writes:
// the stage's own start and completion bracket the whole walk (and the other
// stages open and close in seconds at its end), while UNIT_STARTED and
// UNIT_COMPLETED name the stage each step of the Unit ran in. The Unit's
// checkpoint sends it back once (GATE_REJECTED, no STAGE_REVISING), so Code
// Generation runs again inside the same stage visit.
const UNIT_GRAPH: StageEntry[] = [
  stage("functional-design", "Functional Design", "construction", "aidlc-architect-agent", "3.1"),
  stage("nfr-requirements", "NFR Requirements", "construction", "aidlc-architect-agent", "3.2"),
  stage("nfr-design", "NFR Design", "construction", "aidlc-architect-agent", "3.3"),
  stage("code-generation", "Code Generation", "construction", "aidlc-developer-agent", "3.4"),
  stage("build-and-test", "Build and Test", "construction", "aidlc-quality-agent", "3.5"),
];
const UNIT = "unit-alpha";
const PER_UNIT = ["functional-design", "nfr-requirements", "nfr-design", "code-generation"];
const unitRow = (slug: string) => ({ Stage: slug, Unit: UNIT, "Run floor": "placeholder-floor" });
const sensorRow = (slug: string, sensor: string) => ({
  "Fire id": "0000abcd", "Sensor ID": sensor, "Stage slug": slug, Unit: UNIT, "Output path": "placeholder/output.md",
});
const checkpointRow = () => ({
  Unit: UNIT, Stage: "code-generation", Stages: PER_UNIT.join(", "), "Gate Stages": PER_UNIT.join(", "),
  "Gate Scope": "unit-end", Checkpoint: "unit", Fingerprint: "placeholder-fingerprint",
});
const unitArtifact = (slug: string, name: string) => artifact(`construction/${UNIT}/${slug}/${name}`);

function unitMajorEvents(): AuditShardEvent[] {
  return [
    ev("STAGE_STARTED", "2026-11-18T13:00:00Z", { Stage: "functional-design" }),
    ev("UNIT_STARTED", "2026-11-18T13:00:00Z", unitRow("functional-design")),
    ev("HUMAN_TURN", "2026-11-18T13:02:00Z", { Origin: "person", Source: "typed" }),
    ev("ARTIFACT_CREATED", "2026-11-18T13:10:00Z", unitArtifact("functional-design", "functional-spec.md")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:11:00Z", artifact(".aidlc-engine/reviews/placeholder.json")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:11:30Z", artifact(".aidlc-engine/questions.json")),
    ev("SENSOR_FIRED", "2026-11-18T13:12:00Z", sensorRow("functional-design", "aidlc-required-sections")),
    ev("SENSOR_PASSED", "2026-11-18T13:12:01Z", { ...sensorRow("functional-design", "aidlc-required-sections"), "Duration ms": "40" }),
    ev("REVIEW_COMPLETED", "2026-11-18T13:15:00Z", { Stage: "functional-design", Unit: UNIT }),
    ev("UNIT_COMPLETED", "2026-11-18T13:20:00Z", unitRow("functional-design")),
    ev("UNIT_STARTED", "2026-11-18T13:20:00Z", unitRow("nfr-requirements")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:22:00Z", unitArtifact("nfr-requirements", "nfr-requirements.md")),
    ev("UNIT_COMPLETED", "2026-11-18T13:24:00Z", unitRow("nfr-requirements")),
    ev("UNIT_STARTED", "2026-11-18T13:24:00Z", unitRow("nfr-design")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:26:00Z", unitArtifact("nfr-design", "nfr-design-patterns.md")),
    ev("UNIT_COMPLETED", "2026-11-18T13:28:00Z", unitRow("nfr-design")),
    ev("UNIT_STARTED", "2026-11-18T13:28:00Z", unitRow("code-generation")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:30:00Z", unitArtifact("code-generation", "code-generation-plan.md")),
    ev("SENSOR_FAILED", "2026-11-18T13:40:00Z", { ...sensorRow("code-generation", "aidlc-linter"), "Findings count": "2" }),
    ev("SENSOR_COULD_NOT_RUN", "2026-11-18T13:40:30Z", { ...sensorRow("code-generation", "aidlc-type-check"), Note: "placeholder" }),
    ev("UNIT_COMPLETED", "2026-11-18T13:42:00Z", unitRow("code-generation")),
    ev("GATE_REJECTED", "2026-11-18T13:45:00Z", { ...checkpointRow(), Feedback: "placeholder feedback" }),
    ev("HUMAN_TURN", "2026-11-18T13:45:30Z", { Origin: "person", Source: "typed" }),
    ev("UNIT_STARTED", "2026-11-18T13:46:00Z", unitRow("code-generation")),
    ev("ARTIFACT_CREATED", "2026-11-18T13:50:00Z", unitArtifact("code-generation", "code-summary.md")),
    ev("SENSOR_PASSED", "2026-11-18T13:55:00Z", { ...sensorRow("code-generation", "aidlc-linter"), "Duration ms": "50" }),
    ev("UNIT_COMPLETED", "2026-11-18T13:56:00Z", unitRow("code-generation")),
    ev("GATE_APPROVED", "2026-11-18T13:58:00Z", { ...checkpointRow(), "User Input": "Approve" }),
    ev("ARTIFACT_CREATED", "2026-11-18T13:58:30Z", artifact("codekb/placeholder-repo/summary.md")),
    ev("STAGE_COMPLETED", "2026-11-18T13:59:00Z", { Stage: "functional-design" }),
    ev("STAGE_STARTED", "2026-11-18T13:59:01Z", { Stage: "nfr-requirements" }),
    ev("STAGE_COMPLETED", "2026-11-18T13:59:05Z", { Stage: "nfr-requirements" }),
    ev("STAGE_STARTED", "2026-11-18T13:59:05Z", { Stage: "nfr-design" }),
    ev("STAGE_COMPLETED", "2026-11-18T13:59:09Z", { Stage: "nfr-design" }),
    ev("STAGE_STARTED", "2026-11-18T13:59:09Z", { Stage: "code-generation" }),
    ev("STAGE_COMPLETED", "2026-11-18T13:59:14Z", { Stage: "code-generation" }),
    ev("STAGE_STARTED", "2026-11-18T14:00:00Z", { Stage: "build-and-test" }),
    ev("ARTIFACT_CREATED", "2026-11-18T14:05:00Z", artifact("construction/build-and-test/build-and-test-results.md")),
    ev("STAGE_COMPLETED", "2026-11-18T14:20:00Z", { Stage: "build-and-test" }),
  ];
}

function unitMajorInput(): RunReportInput {
  return {
    label: "2026-11-18-unit-walk",
    scope: "classic",
    shares: [{ harnesses: ["Kiro"], credits: 20, tokens: false }],
    status: "completed",
    startedAt: "2026-11-18T13:00:00Z",
    endedAt: "2026-11-18T14:20:00Z",
    events: unitMajorEvents(),
    graph: UNIT_GRAPH,
    usage: aggregate({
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

  test("a unit-major stage's time is its Units' own steps, not the stage's window", () => {
    const out = buildRunReport(unitMajorInput());
    expect(stageColumn(out, "Functional Design", "Time")).toBe("20m");
    expect(stageColumn(out, "NFR Requirements", "Time")).toBe("4m");
    expect(stageColumn(out, "NFR Design", "Time")).toBe("4m");
    expect(stageColumn(out, "Code Generation", "Time")).toBe("24m");
    expect(stageColumn(out, "Build and Test", "Time")).toBe("20m");
  });

  test("units are counted once each, however many stages they complete", () => {
    const output = buildRunReport(unitMajorInput()).split("\n").find((l) => l.startsWith("Output:")) ?? "";
    expect(output).toContain("1 unit,");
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
    // 20 credits over 72m of stage time.
    expect(ratios(unitMajorInput())).toContain("16.7 credits/stage hour");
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
    expect(out).toContain("| Inception | Application Design | aidlc-architect-agent | 1 | skipped |");
  });

  test("a host's own report shows its share of the cost beside the whole run's output, with no ratios", () => {
    const out = buildRunReport({ ...unitMajorInput(), view: "host" });
    golden("unit-major-host.md", out);
    const lines = out.split("\n");
    expect(lines[0]).toBe("# Run report — 2026-11-18-unit-walk · this host's share");
    expect(out).toContain("Run `/aidlc --run-report` for the whole run's cost.");
    expect(out).not.toContain("Ratios:");
    expect(out).not.toContain("/stage hour");
    expect(stageColumn(out, "Code Generation", "Time")).toBe("24m");
    expect(stageColumn(out, "Code Generation", "Sensors")).toBe("1✓ 1✗ 1 not run");
    expect(buildRunReport(unitMajorInput())).not.toContain("this host's share");
  });

  test("deterministic", () => {
    expect(buildRunReport(kiroInput())).toBe(buildRunReport(kiroInput()));
    expect(buildRunReport(mixedInput())).toBe(buildRunReport(mixedInput()));
    expect(buildRunReport(unitMajorInput())).toBe(buildRunReport(unitMajorInput()));
  });
});
