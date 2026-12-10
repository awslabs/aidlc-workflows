// covers: function:readKiroUsage, function:foldKiroSession, function:kiroModelKey, function:kiroSubAgentModels, function:kiroChatSessionModel, function:configuredModelReader, function:configuredLookup, function:updateLedger, function:mergeAggregates, function:writeUsageShare, function:buildRunReport
//
// t411-usage-models - the model dimension of the run's cost. Kiro books each
// turn's credits under the models its assistant rows name, and a turn on
// several models under one combined key, never split. A Kiro sub-agent lists
// the models its own record names, with no credits. Claude keeps usage per
// agent per model. Each agent's configured model (resolveModelPolicy, read as
// doctor reads it) is recorded the first time the agent books usage in a stage
// visit and kept as recorded when the policy changes later. Shares carry and
// merge both, and the report sets configured beside used, with a mark and a
// plain note where they differ. Goldens live in tests/fixtures/run-report/;
// set AIDLC_UPDATE_GOLDENS=1 to rewrite them after a deliberate change.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  intentUsageKey,
  loadLedger,
  normalizeModel,
  updateLedger,
  type StageBucket,
  type Totals,
  type UsageAggregate,
  type UsageRow,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import { kiroModelKey, readKiroUsage } from "../../dist/claude/.claude/tools/aidlc-usage-kiro.ts";
import { configuredModelReader } from "../../dist/claude/.claude/tools/aidlc-model-policy.ts";
import { mergeAggregates, readRunShares, usageShareDir, writeUsageShare } from "../../dist/claude/.claude/tools/aidlc-usage-share.ts";
import { buildRunReport, type RunReportInput } from "../../dist/claude/.claude/tools/aidlc-run-report.ts";
import { _resetSettingsCacheForTests } from "../../dist/claude/.claude/tools/aidlc-settings.ts";
import type { AuditShardEvent } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import type { StageEntry } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject, seededStateFile } from "../harness/fixtures.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const KIRO_MODULE = join(ROOT, "dist", "claude", ".claude", "tools", "aidlc-usage-kiro.ts");
const GOLDEN_DIR = join(import.meta.dir, "..", "fixtures", "run-report");
const SESSION = "kiro-session-models";
const STAGE = "requirements-analysis";
const LEAD = "aidlc-product-agent";
const REVIEWER = "aidlc-architecture-reviewer-agent";
const PINNED = "claude-sonnet-4.5";
const AUTO = "qdev::auto";

const projects: string[] = [];
const temps: string[] = [];
const savedInstallRoot = process.env.AIDLC_INSTALL_ROOT;
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
  if (savedInstallRoot === undefined) delete process.env.AIDLC_INSTALL_ROOT;
  else process.env.AIDLC_INSTALL_ROOT = savedInstallRoot;
});

function golden(name: string, actual: string): void {
  const path = join(GOLDEN_DIR, name);
  if (process.env.AIDLC_UPDATE_GOLDENS === "1") {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, actual);
  }
  expect(existsSync(path)).toBe(true);
  expect(actual).toBe(readFileSync(path, "utf8"));
}

// A project with one harness installed the way doctor finds it (its
// harness.json and agent tiers), and machine settings of its own.
function project(harness: "claude" | "kiro" = "claude"): string {
  const pd = createTestProject();
  projects.push(pd);
  writeFileSync(seededStateFile(pd), `- **Current Stage**: ${STAGE}\n`);
  const dir = harness === "claude" ? ".claude" : ".kiro";
  const data = join(pd, dir, "tools", "data");
  mkdirSync(data, { recursive: true });
  for (const f of ["harness.json", "agent-tiers.json"]) cpSync(join(ROOT, "dist", harness, dir, "tools", "data", f), join(data, f));
  const install = mkdtempSync(join(tmpdir(), "aidlc-install-"));
  temps.push(install);
  process.env.AIDLC_INSTALL_ROOT = install;
  return pd;
}

function settings(pd: string, models: unknown): void {
  _resetSettingsCacheForTests();
  writeFileSync(join(pd, "aidlc.settings.json"), `${JSON.stringify({ schemaVersion: 1, models: { schemaVersion: 1, ...(models as object) } }, null, 2)}\n`);
}

const at = (n: number) => `2026-01-01T10:00:${String(n).padStart(2, "0")}.000Z`;
const line = (n: number, payload: Record<string, unknown>) => JSON.stringify({ id: `row-${n}`, timestamp: at(n), payload });

// One turn: its assistant rows name `models`, it may run one sub-agent, and
// it costs `credits`.
function turn(id: string, start: number, credits: number, models: string[], sub?: { id: string; name: string }): string[] {
  let n = start;
  const rows = [line(n++, { type: "turn_start", executionId: `exec-${id}`, turnId: id })];
  for (const model of models) {
    rows.push(line(n++, { type: "assistant", content: "placeholder text", executionId: `exec-${id}`, turnId: id, reasoningModelId: model }));
  }
  rows.push(line(n++, { type: "assistant", content: "placeholder say", executionId: `exec-${id}`, turnId: id }));
  if (sub) {
    rows.push(line(n++, { type: "sub_agent_start", parentExecutionId: `exec-${id}`, subSessionId: sub.id, subAgentName: sub.name }));
    rows.push(line(n++, { type: "sub_agent_complete", parentExecutionId: `exec-${id}`, subSessionId: sub.id }));
  }
  rows.push(line(n++, { type: "usage_summary", turnId: id, promptTurnSummaries: [{ unit: "credit", usage: credits }] }));
  rows.push(line(n++, { type: "turn_end", executionId: `exec-${id}`, turnId: id }));
  return rows;
}

const SUB = { id: "sub-exec-1", name: REVIEWER };
const TURNS = [
  ...turn("turn-pinned", 0, 2, [PINNED, PINNED]),
  ...turn("turn-auto", 10, 3, [AUTO], SUB),
  ...turn("turn-mixed", 20, 1.5, [PINNED, AUTO]),
];

type KiroSetup = { pd: string; home: string; record: string };

function kiroSetup(lines: string[] = TURNS, sessionModel = "auto"): KiroSetup {
  const pd = project("kiro");
  const home = join(pd, "home");
  const dir = join(home, ".kiro", "sessions", "workspace-placeholder", SESSION);
  mkdirSync(join(dir, "sub-executions"), { recursive: true });
  const record = join(dir, "messages.jsonl");
  writeFileSync(record, lines.map((l) => `${l}\n`).join(""));
  writeFileSync(join(dir, "session.json"), JSON.stringify({ id: SESSION, modelId: sessionModel }));
  writeFileSync(
    join(dir, "sub-executions", `${SUB.id}.jsonl`),
    [
      line(1, { type: "assistant", content: "placeholder", reasoningModelId: AUTO }),
      line(2, { type: "tool_call", name: "placeholder-tool" }),
      line(3, { type: "assistant", content: "placeholder", reasoningModelId: AUTO }),
    ].map((l) => `${l}\n`).join(""),
  );
  return { pd, home, record };
}

function fold(s: KiroSetup): number {
  const code = `const m = await import(${JSON.stringify(KIRO_MODULE)});\n` +
    `console.log(JSON.stringify(m.foldKiroSession(${JSON.stringify(s.pd)}, ${JSON.stringify(SESSION)})));`;
  const r = spawnSync(process.execPath, ["-e", code], {
    cwd: s.pd,
    encoding: "utf-8",
    env: { ...process.env, HOME: s.home, USERPROFILE: s.home },
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "0");
}

function workflow(pd: string) {
  return loadLedger(pd).workflows[intentUsageKey(pd)];
}

describe("t411 - Kiro models", () => {
  test("each turn names the models of its own assistant rows", () => {
    const s = kiroSetup();
    const { turns } = readKiroUsage(s.record, 0);
    expect(turns.map((t) => [t.turnId, t.models])).toEqual([
      ["turn-pinned", [PINNED]],
      ["turn-auto", [AUTO]],
      ["turn-mixed", [PINNED, AUTO].sort()],
    ]);
    expect(turns[1].subAgents.map((a) => [a.name, a.id])).toEqual([[REVIEWER, SUB.id]]);
    expect(kiroModelKey([AUTO, PINNED, AUTO])).toBe(`${PINNED} + ${AUTO}`);
    expect(kiroModelKey([])).toBeNull();
  });

  test("credits are booked per model, a turn on two models under one key, never split", () => {
    const s = kiroSetup();
    expect(fold(s)).toBeCloseTo(6.5, 10);
    const w = workflow(s.pd);
    const combined = `${PINNED} + ${AUTO}`;
    expect(w.byModel[PINNED].credits).toBeCloseTo(2, 10);
    expect(w.byModel[AUTO].credits).toBeCloseTo(3, 10);
    expect(w.byModel[combined].credits).toBeCloseTo(1.5, 10);
    const b = w.byStage[`${STAGE}#1`];
    expect(Object.keys(b.byModel).sort()).toEqual([AUTO, PINNED, combined].sort());
    expect(b.agentModels?.[LEAD]?.[combined]?.credits).toBeCloseTo(1.5, 10);
    expect(w.agentModels?.[LEAD]?.[AUTO]?.credits).toBeCloseTo(3, 10);
    // Booked once: the per-model figures add up to the total, and a refold adds nothing.
    const perModel = Object.values(b.byModel).reduce((acc, t) => acc + t.credits, 0);
    expect(perModel).toBeCloseTo(b.totals.credits, 10);
    expect(fold(s)).toBe(0);
  });

  test("a sub-agent lists the models of its own record, with no credits", () => {
    const s = kiroSetup();
    fold(s);
    const b = workflow(s.pd).byStage[`${STAGE}#1`];
    expect(b.subAgents[REVIEWER]).toMatchObject({ runs: 1, models: [AUTO] });
    expect(b.byAgent[REVIEWER]).toBeUndefined();
    expect(b.agentModels?.[REVIEWER]).toBeUndefined();
  });

  test("a turn with no model on record books its credits with no model", () => {
    const rows = turn("turn-none", 0, 4, []);
    const s = kiroSetup(rows);
    expect(fold(s)).toBeCloseTo(4, 10);
    const w = workflow(s.pd);
    expect(w.totals.credits).toBeCloseTo(4, 10);
    expect(w.byModel).toEqual({});
  });

  test("an inheriting agent's configured model is the chat's session model", () => {
    const s = kiroSetup();
    fold(s);
    const b = workflow(s.pd).byStage[`${STAGE}#1`];
    expect(b.configured?.[LEAD]).toMatchObject({ layer: "session-inherit", sessionModel: "auto" });
    expect(b.configured?.[LEAD]?.model).toBeUndefined();
    expect(b.configured?.[REVIEWER]?.layer).toBe("session-inherit");
  });

  test("a Kiro agent set to a model is recorded with it", () => {
    const s = kiroSetup();
    settings(s.pd, { agents: { product: { model: { kiro: "claude-opus-4.5" } } } });
    fold(s);
    expect(workflow(s.pd).byStage[`${STAGE}#1`].configured?.[LEAD]).toMatchObject({
      layer: "agent-exception",
      model: "claude-opus-4.5",
    });
  });
});

function claudeRow(uuid: string, input: number, model: string, agentType = "main"): UsageRow {
  return {
    uuid, msgId: "", timestamp: "t", model, isSidechain: agentType !== "main",
    sourceKey: agentType === "main" ? "main" : `agent-${agentType}`, agentId: agentType === "main" ? null : agentType,
    agentType, counts: { input, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }, usd: null,
  };
}

describe("t411 - Claude models and the configured snapshot", () => {
  test("usage is kept per agent per model", () => {
    const pd = project("claude");
    updateLedger(pd, [
      claudeRow("u1", 100, "claude-opus-4-8"),
      claudeRow("u2", 30, "claude-sonnet-4-6", REVIEWER),
      claudeRow("u3", 5, "claude-sonnet-4-6"),
    ], STAGE);
    const opus = normalizeModel("claude-opus-4-8") ?? "claude-opus-4-8";
    const sonnet = normalizeModel("claude-sonnet-4-6") ?? "claude-sonnet-4-6";
    const b = workflow(pd).byStage[`${STAGE}#1`];
    expect(b.agentModels?.main?.[opus]?.tokens.input).toBe(100);
    expect(b.agentModels?.main?.[sonnet]?.tokens.input).toBe(5);
    expect(b.agentModels?.[REVIEWER]?.[sonnet]?.tokens.input).toBe(30);
    expect(workflow(pd).agentModels?.main?.[opus]?.tokens.input).toBe(100);
  });

  test("each layer of the policy is recorded as resolved", () => {
    const pd = project("claude");
    const read = () => configuredModelReader(pd, "claude");
    // Shipped defaults: judgment inherits the session; a reviewer is pinned.
    expect(read()(LEAD)).toEqual({ layer: "shipped-tier-default" });
    expect(read()(REVIEWER)).toEqual({ layer: "shipped-tier-default", model: "sonnet", effort: "medium" });
    settings(pd, { groups: { deciding: { effort: "high" } } });
    expect(read()(LEAD)).toEqual({ layer: "group-dial", effort: "high" });
    settings(pd, { agents: { product: { effort: "max", model: { claude: "claude-opus-5-5" } } } });
    expect(read()(LEAD)).toEqual({ layer: "agent-exception", model: "claude-opus-5-5", effort: "max" });
    // No tier, no policy: the conductor and an unknown sub-agent.
    expect(read()("conductor")).toBeNull();
    expect(read()("aidlc-unknown-agent")).toBeNull();
    // Kiro agents inherit the session's model.
    const kiro = project("kiro");
    expect(configuredModelReader(kiro, "kiro")(LEAD)).toEqual({ layer: "session-inherit" });
    // No harness installed: nothing to read.
    expect(configuredModelReader(kiro, "claude")(LEAD)).toBeNull();
  });

  test("the snapshot is recorded once per visit and kept when the policy changes", () => {
    const pd = project("claude");
    settings(pd, { agents: { product: { model: { claude: "claude-opus-5-5" } } } });
    updateLedger(pd, [claudeRow("u1", 10, "claude-opus-4-8"), claudeRow("u2", 4, "claude-sonnet-4-6", REVIEWER)], STAGE);
    const first = workflow(pd).byStage[`${STAGE}#1`].configured;
    expect(first?.main).toMatchObject({ layer: "agent-exception", model: "claude-opus-5-5" });
    expect(first?.[REVIEWER]).toMatchObject({ layer: "shipped-tier-default", model: "sonnet" });
    expect(typeof first?.main?.recordedAt).toBe("string");
    settings(pd, { agents: { product: { model: { claude: "claude-fable-5" } } } });
    updateLedger(pd, [claudeRow("u3", 10, "claude-opus-4-8")], STAGE);
    expect(workflow(pd).byStage[`${STAGE}#1`].configured).toEqual(first);
  });

  test("the snapshot never stops a fold", () => {
    const pd = project("claude");
    writeFileSync(join(pd, ".claude", "tools", "data", "agent-tiers.json"), "{ not json");
    writeFileSync(join(pd, "aidlc.settings.json"), "{ not json");
    _resetSettingsCacheForTests();
    updateLedger(pd, [claudeRow("u1", 10, "claude-opus-4-8")], STAGE);
    const b = workflow(pd).byStage[`${STAGE}#1`];
    expect(b.totals.tokens.input).toBe(10);
    expect(b.configured).toBeUndefined();
  });
});

function totals(p: { input?: number; output?: number; usd?: number; credits?: number }): Totals {
  return {
    tokens: { input: p.input ?? 0, output: p.output ?? 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
    usd: p.usd ?? 0,
    credits: p.credits ?? 0,
  };
}

const configured = (layer: string, extra: Record<string, string> = {}) => ({ layer, ...extra }) as NonNullable<StageBucket["configured"]>[string];

describe("t411 - shares", () => {
  test("merging sums the per-model usage and keeps the first-recorded snapshot", () => {
    const one = (credits: number, model: string, recordedAt: string): UsageAggregate => ({
      totals: totals({ credits }),
      byModel: { [model]: totals({ credits }) },
      byAgent: { [LEAD]: totals({ credits }) },
      agentModels: { [LEAD]: { [model]: totals({ credits }) } },
      byStage: {
        [`${STAGE}#1`]: {
          totals: totals({ credits }),
          byModel: { [model]: totals({ credits }) },
          byAgent: { [LEAD]: totals({ credits }) },
          subAgents: { [REVIEWER]: { runs: 1, ms: 5, models: [model] } },
          agentModels: { [LEAD]: { [model]: totals({ credits }) } },
          configured: { [LEAD]: { ...configured("agent-exception", { model }), recordedAt } },
        },
      },
    });
    const later = one(2, AUTO, "2026-01-02T00:00:00.000Z");
    const earlier = one(3, PINNED, "2026-01-01T00:00:00.000Z");
    for (const merged of [mergeAggregates(later, earlier), mergeAggregates(earlier, later)]) {
      const b = merged.byStage[`${STAGE}#1`];
      expect(b.agentModels?.[LEAD]?.[AUTO]?.credits).toBe(2);
      expect(b.agentModels?.[LEAD]?.[PINNED]?.credits).toBe(3);
      expect(merged.agentModels?.[LEAD]?.[PINNED]?.credits).toBe(3);
      expect(b.configured?.[LEAD]?.model).toBe(PINNED);
      expect(b.subAgents[REVIEWER]).toEqual({ runs: 2, ms: 10, models: [PINNED, AUTO].sort() });
    }
  });

  test("a share without the model fields still reads and merges", () => {
    const old: UsageAggregate = {
      totals: totals({ credits: 1 }),
      byModel: {},
      byAgent: { [LEAD]: totals({ credits: 1 }) },
      byStage: { [`${STAGE}#1`]: { totals: totals({ credits: 1 }), byModel: {}, byAgent: { [LEAD]: totals({ credits: 1 }) }, subAgents: {} } },
    };
    const merged = mergeAggregates(old, old);
    expect(merged.totals.credits).toBe(2);
    expect(merged.agentModels).toBeUndefined();
    expect(merged.byStage[`${STAGE}#1`].configured).toBeUndefined();
  });

  test("a share carries the model fields, in the same bytes each time", () => {
    const s = kiroSetup();
    fold(s);
    expect(writeUsageShare(s.pd)).toBe("written");
    expect(writeUsageShare(s.pd)).toBe("unchanged");
    const dir = usageShareDir(s.pd) as string;
    const { usage } = readRunShares(s.pd);
    expect(usage.agentModels?.[LEAD]?.[AUTO]?.credits).toBeCloseTo(3, 10);
    expect(usage.byStage[`${STAGE}#1`].configured?.[LEAD]?.sessionModel).toBe("auto");
    expect(usage.byStage[`${STAGE}#1`].subAgents[REVIEWER]?.models).toEqual([AUTO]);
    // An older share with none of them sits beside it and still counts.
    writeFileSync(join(dir, "0000old.json"), JSON.stringify({
      schemaVersion: 1,
      workflowKey: intentUsageKey(s.pd),
      usage: {
        totals: totals({ credits: 1 }),
        byModel: {},
        byAgent: { [LEAD]: totals({ credits: 1 }) },
        byStage: { [`${STAGE}#1`]: { totals: totals({ credits: 1 }), byModel: {}, byAgent: { [LEAD]: totals({ credits: 1 }) } } },
      },
    }));
    expect(readRunShares(s.pd).usage.totals.credits).toBeCloseTo(7.5, 10);
    expect(dirname(dir)).toContain("intents");
  });
});

function stageEntry(slug: string, name: string, phase: string, lead: string, n: string): StageEntry {
  return { slug, number: n, name, phase, execution: "ALWAYS", lead_agent: lead, support_agents: [], mode: "" };
}

const GRAPH: StageEntry[] = [
  stageEntry(STAGE, "Requirements Analysis", "inception", LEAD, "2.1"),
  stageEntry("application-design", "Application Design", "inception", "aidlc-architect-agent", "2.2"),
  stageEntry("code-generation", "Code Generation", "construction", "aidlc-developer-agent", "3.1"),
];

let pos = 0;
function ev(event: string, timestamp: string, fields: Record<string, string> = {}): AuditShardEvent {
  const lines = [`## ${event}`, `**Timestamp**: ${timestamp}`, `**Event**: ${event}`];
  for (const [k, v] of Object.entries(fields)) lines.push(`**${k}**: ${v}`);
  return { block: lines.join("\n"), event, pos: pos++, shard: "audit.md", shardIndex: 0, timestamp };
}

function kiroBucket(agent: string, perModel: Record<string, number>, extra: Partial<StageBucket> = {}): StageBucket {
  const sum = Object.values(perModel).reduce((a, b) => a + b, 0);
  const byModel = Object.fromEntries(Object.entries(perModel).map(([m, c]) => [m, totals({ credits: c })]));
  return {
    totals: totals({ credits: sum }),
    byModel,
    byAgent: { [agent]: totals({ credits: sum }) },
    subAgents: {},
    agentModels: { [agent]: byModel },
    ...extra,
  };
}

function aggregateOf(byStage: Record<string, StageBucket>): UsageAggregate {
  const out: UsageAggregate = { totals: totals({}), byStage, byModel: {}, byAgent: {} };
  for (const b of Object.values(byStage)) out.totals.credits += b.totals.credits;
  for (const b of Object.values(byStage)) {
    for (const [m, t] of Object.entries(b.byModel)) out.byModel[m] = totals({ credits: (out.byModel[m]?.credits ?? 0) + t.credits });
  }
  return out;
}

function kiroModelInput(): RunReportInput {
  const opusPinned = configured("agent-exception", { model: "claude-opus-5-5", effort: "high" });
  return {
    label: "2026-11-18-models",
    scope: "classic",
    shares: [{ harnesses: ["Kiro"], credits: 12, tokens: false }],
    status: "completed",
    startedAt: "2026-11-18T10:00:00Z",
    endedAt: "2026-11-18T12:00:00Z",
    events: [
      ev("STAGE_STARTED", "2026-11-18T10:00:00Z", { Stage: STAGE }),
      ev("STAGE_COMPLETED", "2026-11-18T10:30:00Z", { Stage: STAGE }),
      ev("STAGE_STARTED", "2026-11-18T10:30:00Z", { Stage: "application-design" }),
      ev("STAGE_COMPLETED", "2026-11-18T11:00:00Z", { Stage: "application-design" }),
      ev("STAGE_STARTED", "2026-11-18T11:00:00Z", { Stage: "code-generation" }),
      ev("STAGE_COMPLETED", "2026-11-18T12:00:00Z", { Stage: "code-generation" }),
    ],
    graph: GRAPH,
    usage: aggregateOf({
      // Inherits the session (Auto): no mark.
      [`${STAGE}#1`]: kiroBucket(LEAD, { [AUTO]: 4 }, {
        configured: { [LEAD]: configured("session-inherit", { sessionModel: "auto" }) },
        subAgents: { [REVIEWER]: { runs: 2, ms: 120_000, models: [AUTO] } },
      }),
      // Set to a model, ran on Auto: marked.
      "application-design#1": kiroBucket("aidlc-architect-agent", { [AUTO]: 3 }, {
        configured: { "aidlc-architect-agent": opusPinned },
      }),
      // A turn on two models under one key; configured changed in its second visit.
      "code-generation#1": kiroBucket("aidlc-developer-agent", { [PINNED]: 2, [`${PINNED} + ${AUTO}`]: 1 }, {
        configured: { "aidlc-developer-agent": configured("agent-exception", { model: PINNED }) },
      }),
      "code-generation#2": kiroBucket("aidlc-developer-agent", { [PINNED]: 2 }, {
        configured: { "aidlc-developer-agent": configured("group-dial", { effort: "medium" }) },
      }),
    }),
  };
}

function agentRow(out: string, name: string): string {
  return out.split("\n").find((l) => l.startsWith(`| ${name} |`)) ?? "";
}

describe("t411 - the report", () => {
  test("a Kiro run with models golden", () => {
    const out = buildRunReport(kiroModelInput());
    golden("kiro-models-run.md", out);
    expect(out).toContain("## By model");
    expect(out).toContain("Model(s) used");
    expect(out).not.toMatch(/agent-exception|group-dial|shipped-tier-default|session-inherit/);
  });

  test("configured and used are set side by side, marked where they differ", () => {
    const out = buildRunReport(kiroModelInput());
    expect(agentRow(out, LEAD)).toContain("Auto (chosen by Kiro) · session |");
    expect(agentRow(out, LEAD)).not.toContain("⚠");
    expect(agentRow(out, "aidlc-architect-agent")).toContain("claude-opus-5-5 · high · agent setting ⚠");
    expect(agentRow(out, "aidlc-architect-agent")).toContain("Auto (chosen by Kiro) 3.0 cr");
    expect(agentRow(out, "aidlc-developer-agent")).toContain("| varies ⚠ |");
    expect(out).toContain("- aidlc-architect-agent was configured for claude-opus-5-5 but ran on Auto (chosen by Kiro).");
    expect(out).toContain(`- aidlc-developer-agent was configured for ${PINNED} but part of its work ran on Auto (chosen by Kiro).`);
    expect(out).toContain("aidlc-developer-agent's configured model changed during the run");
    expect(out).toContain(`${REVIEWER} ×2, 2m on Auto (chosen by Kiro)`);
  });

  test("the mark: set and not used, or set and Kiro ran Auto; never without a setting or a use", () => {
    const mark = (snap: ReturnType<typeof configured>, used: Record<string, number>) => {
      const input = kiroModelInput();
      input.usage = aggregateOf({ [`${STAGE}#1`]: kiroBucket(LEAD, used, { configured: { [LEAD]: snap } }) });
      return agentRow(buildRunReport(input), LEAD).includes("⚠");
    };
    expect(mark(configured("agent-exception", { model: PINNED }), { [PINNED]: 1 })).toBe(false);
    expect(mark(configured("agent-exception", { model: "claude-sonnet-4-5" }), { [PINNED]: 1 })).toBe(false);
    expect(mark(configured("agent-exception", { model: PINNED }), { "claude-opus-4.5": 1 })).toBe(true);
    expect(mark(configured("agent-exception", { model: PINNED }), { [PINNED]: 1, [AUTO]: 1 })).toBe(true);
    expect(mark(configured("shipped-tier-default", { model: "sonnet" }), { "claude-sonnet-4-6": 1 })).toBe(false);
    expect(mark(configured("session-inherit", { sessionModel: "auto" }), { [AUTO]: 1 })).toBe(false);
    expect(mark(configured("agent-exception", { model: PINNED }), {})).toBe(false);
  });

  test("a run with no model data has no model column or section", () => {
    const input = kiroModelInput();
    input.usage = {
      totals: totals({ credits: 5 }),
      byModel: {},
      byAgent: { [LEAD]: totals({ credits: 5 }) },
      byStage: { [`${STAGE}#1`]: { totals: totals({ credits: 5 }), byModel: {}, byAgent: { [LEAD]: totals({ credits: 5 }) }, subAgents: {} } },
    };
    const out = buildRunReport(input);
    expect(out).not.toContain("## By model");
    expect(out).not.toContain("Model(s) used");
    expect(out).not.toContain("Configured");
    expect(out).not.toContain("| Used");
    expect(out).toContain("| aidlc-product-agent | 1 | 5.0 |");
  });

  test("usage booked before models were recorded has its own row", () => {
    const input = kiroModelInput();
    const usage = input.usage as UsageAggregate;
    usage.byStage[`${STAGE}#1`].totals.credits += 1;
    usage.byStage[`${STAGE}#1`].byAgent[LEAD].credits += 1;
    usage.totals.credits += 1;
    const out = buildRunReport(input);
    const row = out.split("\n").find((l) => l.startsWith("| No model recorded |")) ?? "";
    expect(row).toBe("| No model recorded | 1.0 cr | - | 1.0 cr |");
  });

  // The shape a live Claude run had: the stage's lead agent also ran as a
  // sub-agent in the same visit, for a different amount. The chat thread
  // (`main`) is the lead's row, the agent type's own usage the sub-agent's row,
  // and neither row's Used or Configured takes the other's.
  test("an agent that is both a lead and a sub-agent keeps each row's own models", () => {
    const usd = (n: number) => totals({ input: 1000, output: 10, usd: n });
    const input = kiroModelInput();
    input.shares = [{ harnesses: ["Claude Code"], credits: 0, tokens: true }];
    const bucket: StageBucket = {
      totals: usd(3.18),
      byModel: { "opus-5-5": usd(3.08), "sonnet-5-5": usd(0.1) },
      byAgent: { main: usd(1.6), [LEAD]: usd(1.58) },
      subAgents: {},
      agentModels: {
        main: { "opus-5-5": usd(1.5), "sonnet-5-5": usd(0.1) },
        [LEAD]: { "opus-5-5": usd(1.58) },
      },
      configured: {
        main: configured("session-inherit", { sessionModel: "opus-5-5" }),
        [LEAD]: configured("agent-exception", { model: "opus" }),
      },
    };
    input.usage = { totals: usd(3.18), byStage: { [`${STAGE}#1`]: bucket }, byModel: bucket.byModel, byAgent: bucket.byAgent };
    const out = buildRunReport(input);
    const [byAgent, subAgents] = out.split("### Sub-agents");
    const lead = agentRow(byAgent, LEAD);
    const sub = agentRow(subAgents, LEAD);
    expect(lead).toBe(`| ${LEAD} | 1 | $1.60 | 1k / 10 | opus-5-5 · session | opus-5-5 $1.50, sonnet-5-5 $0.10 |`);
    expect(sub).toBe(`| ${LEAD} | 1 | $1.58 | 1k / 10 | opus · agent setting | opus-5-5 $1.58 |`);
    expect(out).toContain("Cost: $3.18");
    expect(out).not.toContain("varies");
    expect(out).not.toContain("configured model changed");
  });
});
