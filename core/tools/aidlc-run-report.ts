// aidlc-run-report.ts - build the per-run cost report: what a run cost, per
// phase, stage, visit and agent, next to what it delivered (stages approved,
// units, artifacts, reviews, rework, human turns).
//
// buildRunReport is pure: it takes everything as input and returns Markdown.
// collectRunReportInput reads the usage shares, the audit and the graph, and
// writeRunReport writes <record>/run-report.md. The output is deterministic
// (same input, same bytes): no generation time, sorted keys, fixed number
// formats, so an unchanged run never rewrites the committed file.
//
// Credits (Kiro's billing unit) and USD (priced Claude tokens) are two
// currencies that are never converted or added together; each gets its own
// column or its own labelled value. A cost the rate table cannot price is shown
// as `unknown`, never as 0. A cost column with no data anywhere in the run is
// left out rather than zero-filled.
//
// The report never names a person, host, path or chat content: the label is
// the record folder name the caller passes in, and the audit is read only for
// event names, stage slugs and timestamps.

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  getField,
  installedHarnessName,
  loadStageGraph,
  recordDir,
  recordHookDrop,
  resolveProjectDir,
  writeFileAtomic,
  type StageEntry,
} from "./aidlc-lib.ts";
import { auditBlockField, readAuditShardEvents, type AuditShardEvent } from "./aidlc-record-core.ts";
import { typedHarnessName } from "./aidlc-runtime-paths.ts";
import {
  fmtTokensCompact,
  loadRates,
  parseStageVisitKey,
  usageRecordLocation,
  usageTrackingDisabled,
  type StageBucket,
  type Totals,
  type UsageAggregate,
} from "./aidlc-usage.ts";
import { readRunUsage, writeUsageShare } from "./aidlc-usage-share.ts";

export type RunReportInput = {
  label: string;
  scope: string | null;
  harnesses: string[];
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  events: AuditShardEvent[];
  graph: StageEntry[];
  usage: UsageAggregate | null;
};

// A cost sum. `unpriced` means some tokens in it came from a model with no
// rate, so `usd` is only the priced part. A currency with nothing recorded
// (`hasCredits`/`hasTokens` false) prints as `—`: a Kiro stage has no USD and
// a Claude stage no credits, and neither is a zero.
type Cost = {
  credits: number;
  usd: number;
  tokIn: number;
  tokOut: number;
  unpriced: boolean;
  hasCredits: boolean;
  hasTokens: boolean;
};

type Outcome = "approved" | "skipped" | "in progress";
type Visit = { start: number | null; end: number | null; outcome: Outcome };
type StageFacts = { visits: Visit[]; reviews: number; revisions: number; artifacts: number; humanTurns: number };

type RunFacts = {
  stages: Map<string, StageFacts>;
  artifacts: number;
  units: number;
  boltsCompleted: number;
  boltsFailed: number;
};

const TERMINAL: Record<string, Outcome> = { STAGE_COMPLETED: "approved", STAGE_SKIPPED: "skipped" };

function emptyCost(): Cost {
  return { credits: 0, usd: 0, tokIn: 0, tokOut: 0, unpriced: false, hasCredits: false, hasTokens: false };
}

// Tokens in counts every prompt-side token (cache reads and writes too), which
// is what the run actually sent; the Notes say so.
function costOf(t: Totals, unpriced: boolean): Cost {
  const k = t.tokens;
  const tokIn = k.input + k.cacheCreate5m + k.cacheCreate1h + k.cacheRead;
  const tokens = tokIn + k.output > 0;
  return {
    credits: t.credits,
    usd: t.usd,
    tokIn,
    tokOut: k.output,
    unpriced: unpriced && tokens,
    hasCredits: t.credits > 0,
    hasTokens: tokens,
  };
}

function addCost(a: Cost, b: Cost): Cost {
  return {
    credits: a.credits + b.credits,
    usd: a.usd + b.usd,
    tokIn: a.tokIn + b.tokIn,
    tokOut: a.tokOut + b.tokOut,
    unpriced: a.unpriced || b.unpriced,
    hasCredits: a.hasCredits || b.hasCredits,
    hasTokens: a.hasTokens || b.hasTokens,
  };
}

function hasTokens(t: Totals): boolean {
  return Object.values(t.tokens).some((n) => n > 0);
}

function unpricedModels(byModel: Record<string, Totals>, rates: Record<string, unknown>): string[] {
  return Object.keys(byModel).filter((m) => !(m in rates) && hasTokens(byModel[m]));
}

function eventTime(ts: string): number | null {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

// Shards from several clones arrive concatenated, so order by time first; the
// shard and position keep same-second rows in their written order.
function orderedEvents(events: AuditShardEvent[]): AuditShardEvent[] {
  return events
    .map((e, i) => ({ e, i, t: eventTime(e.timestamp) ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.t - b.t || a.e.shardIndex - b.e.shardIndex || a.e.pos - b.e.pos || a.i - b.i)
    .map((x) => x.e);
}

// Walk the audit once. A stage event names its stage; an event that names none
// (an artifact, a human turn) belongs to the stage opened most recently and
// not yet closed, which is the stage the work happened in.
function collectFacts(events: AuditShardEvent[]): RunFacts {
  const facts: RunFacts = { stages: new Map(), artifacts: 0, units: 0, boltsCompleted: 0, boltsFailed: 0 };
  const open: string[] = [];
  const stageOf = (slug: string): StageFacts => {
    let f = facts.stages.get(slug);
    if (!f) {
      f = { visits: [], reviews: 0, revisions: 0, artifacts: 0, humanTurns: 0 };
      facts.stages.set(slug, f);
    }
    return f;
  };
  const closeOpen = (slug: string): Visit | null => {
    const at = open.lastIndexOf(slug);
    if (at < 0) return null;
    open.splice(at, 1);
    const visits = stageOf(slug).visits;
    return visits[visits.length - 1];
  };
  for (const e of orderedEvents(events)) {
    const named = auditBlockField(e.block, "Stage") || null;
    const t = eventTime(e.timestamp);
    if (e.event === "STAGE_STARTED") {
      if (!named) continue;
      // A start with the previous visit still open leaves that visit open
      // (no time); the new start begins the next visit.
      closeOpen(named);
      stageOf(named).visits.push({ start: t, end: null, outcome: "in progress" });
      open.push(named);
      continue;
    }
    if (e.event in TERMINAL) {
      if (!named) continue;
      const visit = closeOpen(named);
      if (visit) {
        visit.end = t;
        visit.outcome = TERMINAL[e.event];
      } else {
        // A stage skipped without being started is still a visit, with no time.
        stageOf(named).visits.push({ start: null, end: t, outcome: TERMINAL[e.event] });
      }
      continue;
    }
    if (e.event === "UNIT_COMPLETED") facts.units++;
    else if (e.event === "BOLT_COMPLETED") facts.boltsCompleted++;
    else if (e.event === "BOLT_FAILED") facts.boltsFailed++;
    if (e.event === "ARTIFACT_CREATED") facts.artifacts++;
    const slug = named ?? open[open.length - 1] ?? null;
    if (!slug) continue;
    const f = stageOf(slug);
    if (e.event === "REVIEW_COMPLETED") f.reviews++;
    // A gate rejection writes GATE_REJECTED and STAGE_REVISING together, and
    // every revision round starts with STAGE_REVISING, so it alone counts one.
    else if (e.event === "STAGE_REVISING") f.revisions++;
    else if (e.event === "ARTIFACT_CREATED") f.artifacts++;
    else if (e.event === "HUMAN_TURN") f.humanTurns++;
  }
  return facts;
}

function stageMs(f: StageFacts | undefined): number {
  let ms = 0;
  for (const v of f?.visits ?? []) {
    if (v.start !== null && v.end !== null && v.end > v.start) ms += v.end - v.start;
  }
  return ms;
}

function fmtDuration(ms: number): string {
  if (ms <= 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

const fmtCredits = (n: number): string => n.toFixed(1);

function fmtUsd(c: Cost): string {
  if (!c.hasTokens) return "—";
  if (!c.unpriced) return `$${c.usd.toFixed(2)}`;
  return c.usd > 0 ? `$${c.usd.toFixed(2)} + unknown` : "unknown";
}

const fmtTokens = (c: Cost): string => (c.hasTokens ? `${fmtTokensCompact(c.tokIn)} / ${fmtTokensCompact(c.tokOut)}` : "—");
const fmtCreditsOf = (c: Cost, unit = ""): string => (c.hasCredits ? `${fmtCredits(c.credits)}${unit}` : "—");

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function dateOf(ts: string | null): string {
  if (!ts) return "—";
  return /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : ts;
}

function table(headers: string[], rows: string[][]): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `|${headers.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ];
}

type StageRow = {
  slug: string;
  name: string;
  phase: string;
  lead: string | null;
  visits: number;
  outcome: string;
  ms: number;
  first: Cost;
  rework: Cost;
  facts: StageFacts | undefined;
};

export function buildRunReport(input: RunReportInput): string {
  const rates = loadRates();
  const usage = input.usage;
  const facts = collectFacts(input.events);
  const graphIndex = new Map(input.graph.map((s, i) => [s.slug, i]));
  const graphBySlug = new Map(input.graph.map((s) => [s.slug, s]));

  // Group stage buckets by slug, in visit order.
  const bucketsBySlug = new Map<string, { visit: number; bucket: StageBucket; unpriced: boolean }[]>();
  for (const key of Object.keys(usage?.byStage ?? {}).sort()) {
    const { slug, visit } = parseStageVisitKey(key);
    const bucket = (usage as UsageAggregate).byStage[key];
    const list = bucketsBySlug.get(slug) ?? [];
    list.push({ visit, bucket, unpriced: unpricedModels(bucket.byModel, rates).length > 0 });
    bucketsBySlug.set(slug, list);
  }
  for (const list of bucketsBySlug.values()) list.sort((a, b) => a.visit - b.visit);

  const slugs = [...new Set([...facts.stages.keys(), ...bucketsBySlug.keys()])].sort((a, b) => {
    const ia = graphIndex.get(a) ?? Number.POSITIVE_INFINITY;
    const ib = graphIndex.get(b) ?? Number.POSITIVE_INFINITY;
    return ia - ib || (a < b ? -1 : a > b ? 1 : 0);
  });

  const rows: StageRow[] = slugs.map((slug) => {
    const g = graphBySlug.get(slug);
    const f = facts.stages.get(slug);
    const buckets = bucketsBySlug.get(slug) ?? [];
    let first = emptyCost();
    let rework = emptyCost();
    for (const b of buckets) {
      const c = costOf(b.bucket.totals, b.unpriced);
      if (b.visit >= 2) rework = addCost(rework, c);
      else first = addCost(first, c);
    }
    const lastVisit = f?.visits[f.visits.length - 1];
    return {
      slug,
      name: g?.name ?? slug,
      phase: g?.phase ?? "",
      lead: g?.lead_agent ?? null,
      visits: Math.max(f?.visits.length ?? 0, ...buckets.map((b) => b.visit)),
      outcome: lastVisit?.outcome ?? "—",
      ms: stageMs(f),
      first,
      rework,
      facts: f,
    };
  });

  const runUnpriced = usage ? unpricedModels(usage.byModel, rates) : [];
  for (const list of bucketsBySlug.values()) {
    for (const b of list) runUnpriced.push(...unpricedModels(b.bucket.byModel, rates));
  }
  const unknownModels = [...new Set(runUnpriced)].sort();
  const runCost = usage ? costOf(usage.totals, unknownModels.length > 0) : emptyCost();
  const stageTotal = rows.reduce((acc, r) => addCost(addCost(acc, r.first), r.rework), emptyCost());
  const showCredits = runCost.credits > 0 || stageTotal.credits > 0;
  const showTokens = runCost.tokIn + runCost.tokOut + stageTotal.tokIn + stageTotal.tokOut > 0;

  const costParts = (c: Cost, unit: string): string[] => [
    ...(showCredits ? [fmtCreditsOf(c, unit)] : []),
    ...(showTokens ? [fmtUsd(c)] : []),
  ];

  const out: string[] = [];

  // Header.
  out.push(`# Run report — ${input.label}`);
  const meta: string[] = [];
  if (input.scope) meta.push(`Scope: ${input.scope}`);
  const harnesses = [...new Set(input.harnesses)].sort();
  if (harnesses.length) meta.push(`${harnesses.length > 1 ? "Harnesses" : "Harness"}: ${harnesses.join(", ")}`);
  meta.push(`Status: ${input.status}`);
  if (input.startedAt || input.endedAt) meta.push(`${dateOf(input.startedAt)} → ${dateOf(input.endedAt)}`);
  out.push(meta.join(" · "));
  out.push("");

  if (showCredits || showTokens) {
    const parts = costParts(runCost, " credits");
    const tokens = showTokens ? ` (tokens ${fmtTokens(runCost)})` : "";
    out.push(`Cost: ${parts.join(" · ")}${tokens}`);
  } else {
    out.push("Cost: no usage recorded");
  }

  const approved = rows.filter((r) => r.outcome === "approved").length;
  const totalMs = rows.reduce((acc, r) => acc + r.ms, 0);
  const output = [plural(approved, "stage approved", "stages approved")];
  if (facts.units) output.push(plural(facts.units, "unit", "units"));
  if (facts.boltsCompleted) output.push(plural(facts.boltsCompleted, "bolt completed", "bolts completed"));
  if (facts.boltsFailed) output.push(plural(facts.boltsFailed, "bolt failed", "bolts failed"));
  output.push(plural(facts.artifacts, "artifact", "artifacts"));
  if (totalMs > 0) output.push(`${fmtDuration(totalMs)} stage time`);
  out.push(`Output: ${output.join(", ")}`);

  // A USD ratio over a partly unpriced cost would understate it, so USD ratios
  // appear only when every token was priced. In a run with both currencies
  // each one paid for different stages: a currency's per-stage ratio divides by
  // the approved stages that recorded it, and per-unit is left out because a
  // unit's work cannot be split between the currencies.
  const ratios: string[] = [];
  const perCurrency = (
    total: number,
    stageAll: number,
    stageRework: number,
    recorded: (c: Cost) => boolean,
    fmt: (n: number) => string,
    unit: string,
  ) => {
    const approvedHere = rows.filter((r) => r.outcome === "approved" && recorded(addCost(r.first, r.rework))).length;
    if (total > 0 && facts.units > 0 && !(showCredits && showTokens)) ratios.push(`${fmt(total / facts.units)}/unit`);
    if (total > 0 && approvedHere > 0) ratios.push(`${fmt(total / approvedHere)}/approved stage`);
    if (stageAll > 0) ratios.push(`rework ${Math.round((100 * stageRework) / stageAll)}% of ${unit}`);
  };
  const reworkTotal = rows.reduce((acc, r) => addCost(acc, r.rework), emptyCost());
  if (showCredits) {
    const fmt = (n: number) => `${fmtCredits(n)} credits`;
    perCurrency(runCost.credits, stageTotal.credits, reworkTotal.credits, (c) => c.hasCredits, fmt, "credits");
  }
  if (showTokens && !runCost.unpriced) {
    const fmt = (n: number) => `$${n.toFixed(2)}`;
    perCurrency(runCost.usd, stageTotal.usd, reworkTotal.usd, (c) => c.hasTokens, fmt, "USD");
  }
  if (ratios.length) out.push(`Ratios: ${ratios.join(" · ")}`);

  // By phase, in the order phases first appear in the graph.
  const phaseOrder: string[] = [];
  for (const s of input.graph) if (!phaseOrder.includes(s.phase)) phaseOrder.push(s.phase);
  for (const r of rows) if (!phaseOrder.includes(r.phase)) phaseOrder.push(r.phase);
  const phaseHeaders = [
    "Phase",
    "Stages",
    "Time",
    ...(showCredits ? ["Credits"] : []),
    ...(showTokens ? ["Tokens in/out", "USD"] : []),
    "Reviews",
    "Revisions",
    "Human turns",
  ];
  const phaseRows: string[][] = [];
  for (const phase of phaseOrder) {
    const inPhase = rows.filter((r) => r.phase === phase);
    if (!inPhase.length) continue;
    const c = inPhase.reduce((acc, r) => addCost(addCost(acc, r.first), r.rework), emptyCost());
    const count = (pick: (f: StageFacts) => number) => inPhase.reduce((acc, r) => acc + (r.facts ? pick(r.facts) : 0), 0);
    phaseRows.push([
      capitalize(phase) || "—",
      String(inPhase.length),
      fmtDuration(inPhase.reduce((acc, r) => acc + r.ms, 0)),
      ...(showCredits ? [fmtCreditsOf(c)] : []),
      ...(showTokens ? [fmtTokens(c), fmtUsd(c)] : []),
      String(count((f) => f.reviews)),
      String(count((f) => f.revisions)),
      String(count((f) => f.humanTurns)),
    ]);
  }
  out.push("", "## By phase", "", ...table(phaseHeaders, phaseRows));

  // By stage, one row per slug in graph order.
  const showCost = showCredits || showTokens;
  const stageHeaders = [
    "Phase",
    "Stage",
    "Lead agent",
    "Visits",
    "Outcome",
    "Time",
    ...(showCost ? ["Cost (first visit)", "Cost (rework)"] : []),
    "Reviews",
    "Revisions",
    "Artifacts",
    "Human turns",
  ];
  const stageCell = (c: Cost) => costParts(c, " cr").filter((p) => p !== "—").join(" · ") || "—";
  const stageRows = rows.map((r) => [
    capitalize(r.phase) || "—",
    r.name,
    r.lead ?? "—",
    String(r.visits),
    r.outcome,
    fmtDuration(r.ms),
    ...(showCost ? [stageCell(r.first), r.visits >= 2 ? stageCell(r.rework) : "—"] : []),
    String(r.facts?.reviews ?? 0),
    String(r.facts?.revisions ?? 0),
    String(r.facts?.artifacts ?? 0),
    String(r.facts?.humanTurns ?? 0),
  ]);
  out.push("", "## By stage", "", ...table(stageHeaders, stageRows));

  // By agent. The chat thread (`main` on Claude) is the stage's lead agent's
  // work, and Kiro credits arrive already keyed by the lead agent (or
  // `conductor`); any other Claude agent type is a sub-agent with its own
  // tokens and USD. "Stages led" comes from the graph's lead_agent alone, so
  // `conductor` keeps its own credits without claiming a stage it did not lead.
  type AgentEntry = { slugs: Set<string>; cost: Cost };
  const leads = new Map<string, AgentEntry>();
  const subs = new Map<string, AgentEntry>();
  const activity = new Map<string, { runs: number; ms: number }>();
  const credit = (into: Map<string, AgentEntry>, name: string, slug: string | null, c: Cost | null) => {
    const entry = into.get(name) ?? { slugs: new Set<string>(), cost: emptyCost() };
    if (slug) entry.slugs.add(slug);
    if (c) entry.cost = addCost(entry.cost, c);
    into.set(name, entry);
  };
  for (const r of rows) {
    if (r.lead) credit(leads, r.lead, r.slug, null);
    for (const b of bucketsBySlug.get(r.slug) ?? []) {
      for (const [key, t] of Object.entries(b.bucket.byAgent)) {
        const c = costOf(t, b.unpriced);
        if (key === "main") credit(leads, r.lead ?? "(no lead agent)", null, c);
        else if (!hasTokens(t) && t.credits > 0) credit(leads, key, null, c);
        else if (hasTokens(t) || t.credits > 0) credit(subs, key, r.slug, c);
      }
      for (const [name, a] of Object.entries(b.bucket.subAgents)) {
        const acc = activity.get(name) ?? { runs: 0, ms: 0 };
        acc.runs += a.runs;
        acc.ms += a.ms;
        activity.set(name, acc);
      }
    }
  }
  const agentHeaders = [
    "Agent",
    "Stages led",
    ...(showCredits ? ["Credits"] : []),
    ...(showTokens ? ["USD", "Tokens in/out"] : []),
  ];
  const agentCells = (c: Cost) => [
    ...(showCredits ? [fmtCreditsOf(c)] : []),
    ...(showTokens ? [fmtUsd(c), fmtTokens(c)] : []),
  ];
  const byName = <T>(m: Map<string, T>) => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const agentRows = byName(leads).map(([name, e]) => [name, e.slugs.size ? String(e.slugs.size) : "—", ...agentCells(e.cost)]);
  out.push("", "## By agent", "", ...table(agentHeaders, agentRows));
  if (subs.size) {
    const subHeaders = ["Sub-agent", "Stages", ...agentHeaders.slice(2)];
    const subRows = byName(subs).map(([name, e]) => [name, String(e.slugs.size), ...agentCells(e.cost)]);
    out.push("", "### Sub-agents", "", ...table(subHeaders, subRows));
  }
  if (activity.size) {
    const runs = byName(activity).map(([name, a]) => `${name} ×${a.runs}, ${fmtDuration(a.ms)}`);
    out.push("", `Sub-agent runs (no credit figure of their own): ${runs.join("; ")}`);
  }

  // Notes, each only when it applies.
  const notes: string[] = [];
  if (showCredits) {
    notes.push("Kiro credits include sub-agent work in the lead agent's figure.");
    notes.push("A turn that crossed a stage boundary is charged to the stage where it ended.");
  }
  if (unknownModels.length) notes.push(`Cost unknown for: ${unknownModels.join(", ")} (no rate in the price table).`);
  const migrated = rows.filter((r) => (bucketsBySlug.get(r.slug) ?? []).some((b) => b.bucket.migrated)).map((r) => r.name);
  if (migrated.length) {
    notes.push(
      `Earlier visits combined: ${migrated.join(", ")} (recorded before visits were kept apart, so the whole cost shows as the first visit).`,
    );
  }
  if (harnesses.includes("kiro-v2") && runCost.credits <= 0) notes.push("No credit data for Kiro CLI V2 sessions.");
  // The tables cover stage visits only; usage booked outside any stage is in
  // the Cost line, so say how much, or the tables would not add up to it.
  const outside: string[] = [];
  if (showCredits && runCost.credits - stageTotal.credits >= 0.05) {
    outside.push(`${fmtCredits(runCost.credits - stageTotal.credits)} credits`);
  }
  if (showTokens && runCost.usd - stageTotal.usd >= 0.005) outside.push(`$${(runCost.usd - stageTotal.usd).toFixed(2)}`);
  if (outside.length) notes.push(`Outside any stage: ${outside.join(" · ")}, counted in the Cost line only.`);
  if (showTokens) notes.push("Tokens in include cache reads and writes.");
  if (notes.length) out.push("", "## Notes", "", ...notes.map((n) => `- ${n}`));

  return `${out.join("\n")}\n`;
}

// The record a report belongs to comes from usageRecordLocation, the resolver
// the usage shares use, so the report sits in the folder whose shares it sums.
// A legacy flat record (no intent folder) and a record without a state file
// have no run to report.
function runRecord(
  projectDir: string,
  sessionId?: string,
): { dir: string; intent: string; space: string; state: string } | null {
  const { location } = usageRecordLocation(projectDir, sessionId);
  if (location === null || !location.intent) return null;
  const dir = recordDir(projectDir, location.intent, location.space);
  if (dir === null) return null;
  const statePath = join(dir, "aidlc-state.md");
  if (!existsSync(statePath)) return null;
  return { dir, intent: location.intent, space: location.space, state: readFileSync(statePath, "utf-8") };
}

function eventTimes(events: AuditShardEvent[], name: string): string[] {
  return events
    .filter((e) => e.event === name && eventTime(e.timestamp) !== null)
    .map((e) => e.timestamp)
    .sort((a, b) => (eventTime(a) as number) - (eventTime(b) as number));
}

type RunRecord = NonNullable<ReturnType<typeof runRecord>>;

export function collectRunReportInput(projectDir: string, sessionId?: string): RunReportInput | null {
  const run = runRecord(projectDir, sessionId);
  return run === null ? null : inputFor(projectDir, run, sessionId);
}

function inputFor(projectDir: string, run: RunRecord, sessionId?: string): RunReportInput {
  // Read as an observer (bind=false): writing a report must never settle which
  // record a chat belongs to.
  const events = readAuditShardEvents(projectDir, run.intent, run.space, undefined, false);
  // The audit does not record which harness ran a session, so the report names
  // the harness this install is, in the name a person types after --harness.
  const harness = installedHarnessName(projectDir);
  return {
    label: basename(run.dir),
    scope: getField(run.state, "Scope"),
    harnesses: harness ? [typedHarnessName(harness)] : [],
    status: (getField(run.state, "Status") ?? "unknown").toLowerCase(),
    startedAt: eventTimes(events, "WORKFLOW_STARTED")[0] ?? null,
    endedAt: eventTimes(events, "WORKFLOW_COMPLETED").at(-1) ?? null,
    events,
    graph: loadStageGraph(),
    usage: usageTrackingDisabled() ? null : readRunUsage(projectDir, sessionId),
  };
}

// Where the run report of the session's piece of work lives, or null when there
// is no run to report on.
export function runReportPath(projectDir: string, sessionId?: string): string | null {
  const run = runRecord(projectDir, sessionId);
  return run === null ? null : join(run.dir, "run-report.md");
}

// The local share is written first, so the report's sum of every clone's
// share already holds this clone's ledger.
export function writeRunReport(projectDir: string, sessionId?: string): string | null {
  writeUsageShare(projectDir, undefined, sessionId);
  const run = runRecord(projectDir, sessionId);
  if (run === null) return null;
  const path = join(run.dir, "run-report.md");
  const bytes = buildRunReport(inputFor(projectDir, run, sessionId));
  if (existsSync(path) && readFileSync(path, "utf-8") === bytes) return null;
  writeFileAtomic(path, bytes);
  return path;
}

// Called after a stage or workflow completes and at a Kiro turn's end: a
// report that cannot be written is a drop for doctor, never an error, and
// prints nothing, so the command or hook it rides on behaves as without it.
export function writeRunReportSafely(projectDir: string, sessionId?: string): void {
  try {
    writeRunReport(projectDir, sessionId);
  } catch (e) {
    recordHookDrop(projectDir, "run-report", e instanceof Error ? e.message : String(e));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const pdIdx = args.indexOf("--project-dir");
  const explicit = pdIdx !== -1 ? args[pdIdx + 1] : undefined;
  if (args[0] !== "generate") {
    console.error("Usage: aidlc-run-report.ts generate [--project-dir <dir>]");
    process.exit(2);
  }
  const pd = resolveProjectDir(explicit);
  try {
    const path = writeRunReport(pd);
    if (path !== null) console.log(path);
  } catch (e) {
    recordHookDrop(pd, "run-report", e instanceof Error ? e.message : String(e));
  }
}
