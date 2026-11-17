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
    ev("ARTIFACT_CREATED", "2026-11-17T10:10:00Z"),
    ev("REVIEW_COMPLETED", "2026-11-17T10:15:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_COMPLETED", "2026-11-17T10:20:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_REVISING", "2026-11-17T10:58:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_STARTED", "2026-11-17T11:00:00Z", { Stage: "requirements-analysis" }),
    ev("HUMAN_TURN", "2026-11-17T11:02:00Z"),
    ev("ARTIFACT_CREATED", "2026-11-17T11:05:00Z"),
    ev("STAGE_COMPLETED", "2026-11-17T11:30:00Z", { Stage: "requirements-analysis" }),
    ev("STAGE_STARTED", "2026-11-17T11:30:00Z", { Stage: "application-design" }),
    ev("ARTIFACT_CREATED", "2026-11-17T11:40:00Z"),
    ev("ARTIFACT_CREATED", "2026-11-17T11:50:00Z"),
    ev("GATE_REJECTED", "2026-11-17T12:10:00Z", { Stage: "application-design" }),
    ev("STAGE_REVISING", "2026-11-17T12:10:00Z", { Stage: "application-design" }),
    ev("REVIEW_COMPLETED", "2026-11-17T12:20:00Z", { Stage: "application-design" }),
    ev("STAGE_COMPLETED", "2026-11-17T12:45:00Z", { Stage: "application-design" }),
    ev("UNIT_COMPLETED", "2026-11-17T12:50:00Z"),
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
    harnesses: ["kiro"],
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
    ev("ARTIFACT_CREATED", "2026-11-17T09:20:00Z"),
    ev("REVIEW_COMPLETED", "2026-11-17T09:40:00Z", { Stage: "code-generation" }),
    ev("BOLT_COMPLETED", "2026-11-17T09:45:00Z"),
    ev("BOLT_FAILED", "2026-11-17T09:46:00Z"),
    ev("STAGE_COMPLETED", "2026-11-17T10:30:00Z", { Stage: "code-generation" }),
    ev("STAGE_STARTED", "2026-11-17T10:30:00Z", { Stage: "build-and-test" }),
    ev("ARTIFACT_CREATED", "2026-11-17T10:30:40Z"),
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
    harnesses: ["claude"],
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
    harnesses: ["kiro", "claude"],
    status: "completed",
    startedAt: "2026-11-17T08:00:00Z",
    endedAt: "2026-11-18T08:00:00Z",
    events: [
      ev("STAGE_STARTED", "2026-11-17T08:00:00Z", { Stage: "requirements-analysis" }),
      ev("STAGE_COMPLETED", "2026-11-17T08:00:45Z", { Stage: "requirements-analysis" }),
      ev("STAGE_STARTED", "2026-11-17T09:00:00Z", { Stage: "code-generation" }),
      ev("STAGE_COMPLETED", "2026-11-17T11:15:00Z", { Stage: "code-generation" }),
      ev("UNIT_COMPLETED", "2026-11-17T11:16:00Z"),
    ],
    graph: GRAPH,
    usage: aggregate({
      "requirements-analysis#1": bucket({ "aidlc-product-agent": totals({ credits: 3.2 }) }),
      "code-generation#1": bucket({ main }, { "sonnet-5-5": main }),
    }),
  };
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

  test("V2 note only with kiro-v2 and no credits", () => {
    const withV2 = buildRunReport({ ...kiroInput(), harnesses: ["kiro-v2"], usage: null });
    expect(withV2).toContain("No credit data for Kiro CLI V2 sessions.");
    const credited = buildRunReport({ ...kiroInput(), harnesses: ["kiro-v2"] });
    expect(credited).not.toContain("Kiro CLI V2");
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

  test("deterministic", () => {
    expect(buildRunReport(kiroInput())).toBe(buildRunReport(kiroInput()));
    expect(buildRunReport(mixedInput())).toBe(buildRunReport(mixedInput()));
  });
});
