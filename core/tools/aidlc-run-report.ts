// aidlc-run-report.ts - build the per-run cost report: what a run cost, per
// phase, stage, visit and agent, next to what it delivered (stages approved,
// units, artifacts, reviews, rework, human turns).
//
// buildRunReport is pure: it takes everything as input and returns Markdown.
// collectRunReportInput reads the usage shares, the audit and the graph, and
// writeRunReport writes two views of it. <record>/run-report.md is the whole
// run (every clone's share summed, with ratios), local and git-ignored, since
// each clone would rewrite it from its own view. <record>/run-report/<clone-id>.md
// is committed: this clone's share alone, next to the run's output per stage,
// so two clones never write the same file. The output is deterministic (same
// input, same bytes): no generation time, sorted keys, fixed number formats,
// so an unchanged run never rewrites either file.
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

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readBoundedRegularFile } from "./aidlc-inline-context.ts";
import {
  getField,
  loadStageGraph,
  recordDir,
  recordHookDrop,
  resolveProjectDir,
  writeFileAtomic,
  type StageEntry,
} from "./aidlc-lib.ts";
import { countQuestions } from "./aidlc-questions.ts";
import { auditBlockField, readAuditShardEvents, type AuditShardEvent } from "./aidlc-record-core.ts";
import {
  fmtTokensCompact,
  loadRates,
  normalizeModel,
  parseStageVisitKey,
  preRecordUsage,
  usageRecordLocation,
  usageTrackingDisabled,
  type ConfiguredSnapshot,
  type StageBucket,
  type Totals,
  type UsageAggregate,
} from "./aidlc-usage.ts";
import { KIRO_V2_LABEL, readOwnShare, readRunShares, writeUsageShare, type ShareSummary } from "./aidlc-usage-share.ts";

// `host` is one clone's share of the cost: its ratios would set one clone's
// cost against the whole run's units and stages, so it has none.
export type RunReportView = "run" | "host";

export type RunReportInput = {
  view?: RunReportView;
  // The Unit a host view's share is for, in a team Unit's checkout.
  unit?: string | null;
  label: string;
  scope: string | null;
  shares: ShareSummary[];
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  events: AuditShardEvent[];
  graph: StageEntry[];
  usage: UsageAggregate | null;
  // This chat's usage from before the run's record existed (preRecordUsage):
  // in no figure, named in a note.
  preRecord?: Totals | null;
  // Questions each stage asked, by stage slug (readStageQuestionCounts).
  questions?: Record<string, number>;
  // What the run's stories.md holds (readStoryFigures); null or absent when
  // the run has none.
  stories?: StoryFigures | null;
};

export type StoryGranularity = "coarse" | "in-between" | "fine";

// The run's user stories by their ids: `US{group}.{seq}` for a story,
// `AC{group}.{seq}.{n}` for one of its acceptance criteria. `granularity` is
// the choice the person made, which the User Stories stage writes as one fixed
// line; null when the file has no such line.
export type StoryFigures = {
  granularity: StoryGranularity | null;
  stories: number;
  groups: number;
  criteria: number;
  minCriteria: number;
  maxCriteria: number;
};

// An id counts once however often the file names it (a dependency list names
// stories again), and a criterion counts only for a story the file has.
export function storyFigures(text: string): StoryFigures {
  const body = text.replace(/\r\n/g, "\n");
  // On a line of its own, as the stage rule says; a list marker, an indent or a
  // capital on it is the same answer.
  const chosen = /^[ \t]*(?:[-*][ \t]+)?\*\*Granularity:\*\*[ \t]*(coarse|in-between|fine)[ \t]*$/im.exec(body);
  const perStory = new Map<string, Set<string>>();
  for (const m of body.matchAll(/\bUS(\d+)\.(\d+)\b/g)) {
    const story = `${m[1]}.${m[2]}`;
    if (!perStory.has(story)) perStory.set(story, new Set());
  }
  for (const m of body.matchAll(/\bAC(\d+)\.(\d+)\.(\d+)\b/g)) perStory.get(`${m[1]}.${m[2]}`)?.add(m[3]);
  const sizes = [...perStory.values()].map((set) => set.size);
  return {
    granularity: (chosen?.[1].toLowerCase() as StoryGranularity | undefined) ?? null,
    stories: perStory.size,
    groups: new Set([...perStory.keys()].map((story) => story.split(".")[0])).size,
    criteria: sizes.reduce((acc, n) => acc + n, 0),
    minCriteria: sizes.length ? Math.min(...sizes) : 0,
    maxCriteria: sizes.length ? Math.max(...sizes) : 0,
  };
}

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
type Sensors = { passed: number; failed: number; couldNotRun: number };
type StageFacts = {
  visits: Visit[];
  // Time inside this stage's Unit steps (see unitWalkBoundary), and whether
  // any step started: under unit-major the stage's own window spans every
  // Unit's walk while the Unit rows say where the time went.
  unitMs: number;
  unitRows: boolean;
  reviews: number;
  revisions: number;
  artifacts: number;
  humanTurns: number;
  sensors: Sensors;
};

type RunFacts = {
  stages: Map<string, StageFacts>;
  artifacts: number;
  // Artifacts and human turns no stage can be read from.
  runArtifacts: number;
  humanTurns: number;
  units: number;
  // Unit-level rejections: a Unit's checkpoint or a reopen sent it back with
  // no STAGE_REVISING, so no new stage visit began.
  unitRejections: number;
  boltsCompleted: number;
  boltsFailed: number;
  sensorRows: boolean;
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

// The stage an event belongs to, read only from the event itself: its Stage
// field (a sensor row's `Stage slug`), or for an artifact the stage folder its
// record path names (`<phase>/<stage>/…`, `construction/<unit>/<stage>/…`).
// An event naming none is the run's, never the stage open at the time: under
// unit-major one stage stays open across every Unit's walk.
function stageOfEvent(e: AuditShardEvent, known: ReadonlySet<string>): string | null {
  const named = auditBlockField(e.block, "Stage") || auditBlockField(e.block, "Stage slug") ||
    auditBlockField(e.block, "Unit Stage");
  if (named) return named;
  if (e.event !== "ARTIFACT_CREATED") return null;
  for (const part of (auditBlockField(e.block, "Context") ?? "").split(" > ")) {
    if (known.has(part.trim())) return part.trim();
  }
  return null;
}

// AI-DLC's own files in the record (`.aidlc-engine/` and its other dot
// folders) are bookkeeping, not delivered output.
function isEngineFile(e: AuditShardEvent): boolean {
  const context = auditBlockField(e.block, "Context") ?? "";
  if (context.split(" > ").some((part) => part.trim().startsWith(".aidlc-"))) return true;
  return /(^|[/\\])\.aidlc-[^/\\]*[/\\]/.test(auditBlockField(e.block, "File") ?? "");
}

// A stage gate's rejection writes GATE_REJECTED and then STAGE_REVISING in the
// same shard, and STAGE_REVISING counts that round. A rejection with no
// STAGE_REVISING after it (a Unit's checkpoint, a reopen for one Unit) is a
// round of its own.
function pairedWithRevising(e: AuditShardEvent, next: AuditShardEvent | undefined): boolean {
  return next?.event === "STAGE_REVISING" &&
    auditBlockField(next.block, "Stage") === auditBlockField(e.block, "Stage");
}

function nextInShard(events: AuditShardEvent[]): Map<AuditShardEvent, AuditShardEvent> {
  const byShard = new Map<number, AuditShardEvent[]>();
  for (const e of events) byShard.set(e.shardIndex, [...(byShard.get(e.shardIndex) ?? []), e]);
  const next = new Map<AuditShardEvent, AuditShardEvent>();
  for (const list of byShard.values()) {
    list.sort((a, b) => a.pos - b.pos);
    for (let i = 0; i + 1 < list.length; i++) next.set(list[i], list[i + 1]);
  }
  return next;
}

// A Unit step's work comes before its UNIT_STARTED: the engine writes
// UNIT_STARTED and UNIT_COMPLETED seconds apart, when the step is approved. So
// a step runs from the walk's previous boundary to the step's own
// UNIT_COMPLETED. A boundary is a stage starting or ending, a Unit step
// completed or skipped, or a Unit's own gate decision (its checkpoint, a
// per-stage gate). A completed step and a Unit gate charge the time since the
// previous boundary to their stage; a skip and a stage event charge nothing.
// Every span ends at one boundary, so no wall-clock is counted twice. Each
// audit shard is one clone's walk, so boundaries are kept per shard; a shard
// with none yet starts at its own first row.
function unitWalkBoundary(e: AuditShardEvent): "charge" | "mark" | null {
  if (e.event === "UNIT_COMPLETED") return "charge";
  if ((e.event === "GATE_APPROVED" || e.event === "GATE_REJECTED") && auditBlockField(e.block, "Unit")) return "charge";
  if (e.event === "UNIT_SKIPPED" || e.event === "STAGE_STARTED" || e.event in TERMINAL) return "mark";
  return null;
}

const SENSOR_RESULT: Record<string, keyof Sensors> = {
  SENSOR_PASSED: "passed",
  SENSOR_FAILED: "failed",
  SENSOR_COULD_NOT_RUN: "couldNotRun",
};

function collectFacts(events: AuditShardEvent[], graph: StageEntry[]): RunFacts {
  const facts: RunFacts = {
    stages: new Map(),
    artifacts: 0,
    runArtifacts: 0,
    humanTurns: 0,
    units: 0,
    unitRejections: 0,
    boltsCompleted: 0,
    boltsFailed: 0,
    sensorRows: false,
  };
  const known = new Set(graph.map((s) => s.slug));
  const units = new Set<string>();
  const openVisit = new Map<string, Visit>();
  const walkMark = new Map<number, number>();
  const stageOf = (slug: string): StageFacts => {
    let f = facts.stages.get(slug);
    if (!f) {
      f = {
        visits: [],
        unitMs: 0,
        unitRows: false,
        reviews: 0,
        revisions: 0,
        artifacts: 0,
        humanTurns: 0,
        sensors: { passed: 0, failed: 0, couldNotRun: 0 },
      };
      facts.stages.set(slug, f);
    }
    return f;
  };
  const next = nextInShard(events);
  for (const e of orderedEvents(events)) {
    // The merge gate's decision is about landing a Unit, not a stage's work.
    if (auditBlockField(e.block, "Gate Scope") === "unit-merge") continue;
    const t = eventTime(e.timestamp);
    if (t !== null && !walkMark.has(e.shardIndex)) walkMark.set(e.shardIndex, t);
    if (e.event === "HUMAN_TURN") facts.humanTurns++;
    else if (e.event === "BOLT_COMPLETED") facts.boltsCompleted++;
    else if (e.event === "BOLT_FAILED") facts.boltsFailed++;
    if (e.event === "ARTIFACT_CREATED" && isEngineFile(e)) continue;
    if (e.event === "ARTIFACT_CREATED") facts.artifacts++;
    const slug = stageOfEvent(e, known);
    if (slug === null) {
      if (e.event === "ARTIFACT_CREATED") facts.runArtifacts++;
      continue;
    }
    const f = stageOf(slug);
    const boundary = t === null ? null : unitWalkBoundary(e);
    if (boundary !== null && t !== null) {
      const since = walkMark.get(e.shardIndex) ?? t;
      if (boundary === "charge" && t > since) f.unitMs += t - since;
      walkMark.set(e.shardIndex, Math.max(since, t));
    }
    if (e.event === "STAGE_STARTED") {
      // A start with the previous visit still open leaves that visit open
      // (no time); the new start begins the next visit.
      const visit: Visit = { start: t, end: null, outcome: "in progress" };
      f.visits.push(visit);
      openVisit.set(slug, visit);
    } else if (e.event in TERMINAL) {
      const visit = openVisit.get(slug);
      openVisit.delete(slug);
      if (visit) {
        visit.end = t;
        visit.outcome = TERMINAL[e.event];
      } else {
        // A stage skipped without being started is still a visit, with no time.
        f.visits.push({ start: null, end: t, outcome: TERMINAL[e.event] });
      }
    } else if (e.event === "UNIT_STARTED" || e.event === "UNIT_COMPLETED") {
      const unit = auditBlockField(e.block, "Unit");
      if (!unit) continue;
      if (e.event === "UNIT_STARTED") f.unitRows = true;
      else units.add(unit);
    } else if (e.event === "REVIEW_COMPLETED") f.reviews++;
    else if (e.event === "STAGE_REVISING") f.revisions++;
    else if (e.event === "GATE_REJECTED" && !pairedWithRevising(e, next.get(e))) {
      f.revisions++;
      if (auditBlockField(e.block, "Unit")) facts.unitRejections++;
    } else if (e.event === "ARTIFACT_CREATED") f.artifacts++;
    else if (e.event === "HUMAN_TURN") f.humanTurns++;
    else if (e.event in SENSOR_RESULT) {
      f.sensors[SENSOR_RESULT[e.event]]++;
      facts.sensorRows = true;
    }
  }
  facts.units = units.size;
  return facts;
}

function stageMs(f: StageFacts | undefined): number {
  if (f?.unitRows) return f.unitMs;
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

function fmtSensors(s: Sensors): string {
  const parts = [
    ...(s.passed ? [`${s.passed}✓`] : []),
    ...(s.failed ? [`${s.failed}✗`] : []),
    ...(s.couldNotRun ? [`${s.couldNotRun} not run`] : []),
  ];
  return parts.join(" ") || "—";
}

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
  questions: number;
};

type Buckets = Map<string, { visit: number; bucket: StageBucket; unpriced: boolean }[]>;

// Everything the sections print, worked out once.
type ReportModel = {
  input: RunReportInput;
  facts: RunFacts;
  rows: StageRow[];
  bucketsBySlug: Buckets;
  harnesses: string[];
  unknownModels: string[];
  runCost: Cost;
  stageTotal: Cost;
  showCredits: boolean;
  showTokens: boolean;
  // Whether any usage was booked under a model, any agent's usage per model,
  // and any configured model was recorded; each column or section that needs
  // one is left out without it.
  showModels: boolean;
  showUsed: boolean;
  showConfigured: boolean;
  agents: AgentModelView;
};

const stageCost = (r: StageRow): Cost => addCost(r.first, r.rework);

// The harnesses that ran, from the shares alone, so every clone writes the
// same header. A share that names none is read by its numbers: credits come
// only from Kiro, tokens only from Claude Code.
function harnessLabels(shares: ShareSummary[]): string[] {
  const labels = new Set<string>();
  for (const share of shares) {
    if (share.harnesses) {
      for (const h of share.harnesses) labels.add(h);
      continue;
    }
    if (share.credits > 0) labels.add("Kiro");
    if (share.tokens) labels.add("Claude Code");
  }
  return [...labels].sort();
}


const holdsCost = (t: Totals): boolean => t.credits > 0 || t.usd > 0 || hasTokens(t);

// Kiro's Auto: Kiro picks the model per request and records no other id.
const isAutoModel = (id: string): boolean => id === "qdev::auto" || id === "auto";

// A model key as the person reads it; a combined key (a Kiro turn that used
// several models) keeps its parts together.
function modelLabel(key: string): string {
  return key.split(" + ").map((id) => (isAutoModel(id) ? "Auto (chosen by Kiro)" : id)).join(" + ");
}

const BARE_FAMILIES = new Set(["opus", "sonnet", "haiku", "fable"]);

// Whether a used model is the configured one: the same id, the same priced
// Claude model, or (for a bare family alias such as Claude's `sonnet`) any
// model of that family.
function sameModel(configured: string, used: string): boolean {
  const flat = (id: string) => id.trim().toLowerCase().replaceAll(".", "-");
  const c = flat(configured);
  const u = flat(used);
  if (c === u) return true;
  const cn = normalizeModel(configured);
  const un = normalizeModel(used);
  if (cn !== null && cn === un && !BARE_FAMILIES.has(c)) return true;
  if (BARE_FAMILIES.has(c)) return (un ?? u).split(/[-/.]/).includes(c);
  return false;
}

const SOURCE_WORDS: Record<ConfiguredSnapshot["layer"], string> = {
  "agent-exception": "agent setting",
  "group-dial": "group",
  "shipped-tier-default": "AI-DLC default",
  "session-inherit": "session",
};

// The configured model as one cell: model · effort · where it was set.
function configuredLabel(c: ConfiguredSnapshot): string {
  const model = c.model ?? (c.sessionModel ? modelLabel(c.sessionModel) : "session model");
  return [model, ...(c.effort ? [c.effort] : []), SOURCE_WORDS[c.layer] ?? "session"].join(" · ");
}

const configuredKey = (c: ConfiguredSnapshot): string =>
  JSON.stringify([c.model ?? null, c.effort ?? null, c.layer, c.sessionModel ?? null]);

// Configured and used differ when a model was configured and none of the used
// models is it, or Kiro ran Auto. Nothing used on record says nothing.
function modelsDiffer(c: ConfiguredSnapshot, used: string[]): boolean {
  if (!c.model || used.length === 0) return false;
  const ids = used.flatMap((k) => k.split(" + "));
  return !ids.some((id) => sameModel(c.model as string, id)) || ids.some(isAutoModel);
}

type AgentModelEntry = {
  // Per used model key, its cost.
  used: Map<string, Cost>;
  // Each visit's configured snapshot and the models that visit used.
  configured: { stage: string; snap: ConfiguredSnapshot; used: string[] }[];
  // The models a Kiro sub-agent's runs used, by name only.
  ranOn: Set<string>;
};
type AgentModelMap = Map<string, AgentModelEntry>;
// Leads and sub-agents apart: an agent that leads a stage and also ran there as
// a sub-agent has a row in each table, and each row reads its own entry.
type AgentModelView = { lead: AgentModelMap; sub: AgentModelMap };
type Origin = keyof AgentModelView;

// Whose row a bucket's agent key is, by where the usage came from and never by
// name: the chat thread (`main` on Claude) and a Kiro credit key (no tokens)
// are a lead's, a Claude agent type with tokens is a sub-agent's. Null when
// the key booked nothing. The By agent table and the model columns both use it.
function agentOrigin(key: string, b: StageBucket): Origin | null {
  if (key === "main") return "lead";
  const t = b.byAgent[key];
  if (t && hasTokens(t)) return "sub";
  if (t && t.credits > 0) return "lead";
  return null;
}

// Who a bucket's agent key is in the report: the chat thread (`main`) is the
// stage lead's work, as in the By agent table.
const displayAgent = (key: string, lead: string | null): string => (key === "main" ? lead ?? "(no lead agent)" : key);

function agentModelView(rows: StageRow[], bucketsBySlug: Buckets, rates: Record<string, unknown>): AgentModelView {
  const view: AgentModelView = { lead: new Map(), sub: new Map() };
  const entry = (origin: Origin, name: string) => {
    const e: AgentModelEntry = view[origin].get(name) ?? { used: new Map(), configured: [], ranOn: new Set<string>() };
    view[origin].set(name, e);
    return e;
  };
  for (const r of rows) {
    for (const b of bucketsBySlug.get(r.slug) ?? []) {
      const bucket = b.bucket;
      // A key that booked nothing is a Kiro sub-agent's when its runs are
      // listed, else a sub-agent's on Claude (tokens) and a lead's on Kiro.
      const originOf = (key: string): Origin =>
        agentOrigin(key, bucket) ?? (key in bucket.subAgents || hasTokens(bucket.totals) ? "sub" : "lead");
      const usedIn = new Map<string, string[]>();
      const use = (origin: Origin, name: string, models: string[]) => {
        const k = `${origin}\0${name}`;
        usedIn.set(k, [...(usedIn.get(k) ?? []), ...models]);
      };
      for (const [key, models] of Object.entries(bucket.agentModels ?? {})) {
        const origin = originOf(key);
        const name = displayAgent(key, r.lead);
        const e = entry(origin, name);
        for (const [model, t] of Object.entries(models)) {
          if (!holdsCost(t)) continue;
          e.used.set(model, addCost(e.used.get(model) ?? emptyCost(), costOf(t, !(model in rates))));
          use(origin, name, [model]);
        }
      }
      for (const [name, a] of Object.entries(bucket.subAgents)) {
        for (const model of a.models ?? []) entry("sub", name).ranOn.add(model);
        if (a.models?.length) use("sub", name, a.models);
      }
      for (const [key, snap] of Object.entries(bucket.configured ?? {})) {
        const origin = originOf(key);
        // Kiro records one snapshot per name in a visit (the agent's own policy,
        // read once), so a Kiro lead that also ran as a sub-agent there reads it
        // in both rows. On Claude the chat thread has its own key, `main`.
        const origins: Origin[] = origin === "lead" && key !== "main" && key in bucket.subAgents ? ["lead", "sub"] : [origin];
        const name = displayAgent(key, r.lead);
        const stage = r.visits > 1 ? `${r.name} (visit ${b.visit})` : r.name;
        for (const o of origins) entry(o, name).configured.push({ stage, snap, used: usedIn.get(`${o}\0${name}`) ?? [] });
      }
    }
  }
  return view;
}

function configuredCell(e: AgentModelEntry | undefined): string {
  if (!e || e.configured.length === 0) return "—";
  const distinct = new Set(e.configured.map((c) => configuredKey(c.snap)));
  return distinct.size > 1 ? "varies" : configuredLabel(e.configured[0].snap);
}

const differs = (e: AgentModelEntry | undefined): boolean => Boolean(e?.configured.some((c) => modelsDiffer(c.snap, c.used)));

const byLabel = (a: string, b: string): number => {
  const la = modelLabel(a);
  const lb = modelLabel(b);
  return la < lb ? -1 : la > lb ? 1 : 0;
};

function reportModel(input: RunReportInput): ReportModel {
  const rates = loadRates();
  const usage = input.usage;
  const facts = collectFacts(input.events, input.graph);
  const graphIndex = new Map(input.graph.map((s, i) => [s.slug, i]));
  const graphBySlug = new Map(input.graph.map((s) => [s.slug, s]));

  // Group stage buckets by slug, in visit order.
  const bucketsBySlug: Buckets = new Map();
  for (const key of Object.keys(usage?.byStage ?? {}).sort()) {
    const { slug, visit } = parseStageVisitKey(key);
    const bucket = (usage as UsageAggregate).byStage[key];
    const list = bucketsBySlug.get(slug) ?? [];
    list.push({ visit, bucket, unpriced: unpricedModels(bucket.byModel, rates).length > 0 });
    bucketsBySlug.set(slug, list);
  }
  for (const list of bucketsBySlug.values()) list.sort((a, b) => a.visit - b.visit);

  // A stage whose questions file is all the record has of it still asked them.
  const asked = Object.entries(input.questions ?? {}).filter(([, n]) => n > 0).map(([slug]) => slug);
  const slugs = [...new Set([...facts.stages.keys(), ...bucketsBySlug.keys(), ...asked])].sort((a, b) => {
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
      questions: input.questions?.[slug] ?? 0,
    };
  });

  const runUnpriced = usage ? unpricedModels(usage.byModel, rates) : [];
  for (const list of bucketsBySlug.values()) {
    for (const b of list) runUnpriced.push(...unpricedModels(b.bucket.byModel, rates));
  }
  const unknownModels = [...new Set(runUnpriced)].sort();
  const runCost = usage ? costOf(usage.totals, unknownModels.length > 0) : emptyCost();
  const stageTotal = rows.reduce((acc, r) => addCost(acc, stageCost(r)), emptyCost());
  const allBuckets = [...bucketsBySlug.values()].flat().map((b) => b.bucket);
  const showModels = Object.values(usage?.byModel ?? {}).some(holdsCost) ||
    allBuckets.some((b) => Object.values(b.byModel).some(holdsCost));
  return {
    input,
    facts,
    rows,
    bucketsBySlug,
    harnesses: harnessLabels(input.shares),
    unknownModels,
    runCost,
    stageTotal,
    showCredits: runCost.credits > 0 || stageTotal.credits > 0,
    showTokens: runCost.tokIn + runCost.tokOut + stageTotal.tokIn + stageTotal.tokOut > 0,
    showModels,
    showUsed: allBuckets.some((b) => Object.keys(b.agentModels ?? {}).length > 0),
    showConfigured: allBuckets.some((b) => Object.keys(b.configured ?? {}).length > 0),
    agents: agentModelView(rows, bucketsBySlug, rates),
  };
}

function costParts(m: ReportModel, c: Cost, unit: string): string[] {
  return [...(m.showCredits ? [fmtCreditsOf(c, unit)] : []), ...(m.showTokens ? [fmtUsd(c)] : [])];
}

// A USD ratio over a partly unpriced cost would understate it, so USD ratios
// appear only when every token was priced. In a run with both currencies each
// one paid for different stages, so a currency's per-stage ratios take only
// the stages that recorded it, and per-unit is left out because a unit's work
// cannot be split between the currencies.
function ratioParts(m: ReportModel): string[] {
  const ratios: string[] = [];
  const { rows, facts } = m;
  const perCurrency = (
    total: number,
    amount: (c: Cost) => number,
    recorded: (c: Cost) => boolean,
    fmt: (n: number) => string,
    unit: string,
  ) => {
    const sumOf = (list: StageRow[]) => list.reduce((acc, r) => acc + amount(stageCost(r)), 0);
    if (total > 0 && facts.units > 0 && !(m.showCredits && m.showTokens)) ratios.push(`${fmt(total / facts.units)}/unit`);
    const approved = rows.filter((r) => r.outcome === "approved" && recorded(stageCost(r)));
    const approvedCost = sumOf(approved);
    if (approvedCost > 0) ratios.push(`${fmt(approvedCost / approved.length)}/approved stage`);
    const timed = rows.filter((r) => r.ms > 0 && recorded(stageCost(r)));
    const timedMs = timed.reduce((acc, r) => acc + r.ms, 0);
    const timedCost = sumOf(timed);
    if (timedCost > 0 && timedMs > 0) ratios.push(`${fmt(timedCost / (timedMs / 3_600_000))}/stage hour`);
    const stageAll = sumOf(rows);
    const rework = rows.reduce((acc, r) => acc + amount(r.rework), 0);
    if (stageAll > 0) ratios.push(`rework ${Math.round((100 * rework) / stageAll)}% of ${unit}`);
  };
  if (m.showCredits) {
    perCurrency(m.runCost.credits, (c) => c.credits, (c) => c.hasCredits, (n) => `${fmtCredits(n)} credits`, "credits");
  }
  if (m.showTokens && !m.runCost.unpriced) {
    perCurrency(m.runCost.usd, (c) => c.usd, (c) => c.hasTokens, (n) => `$${n.toFixed(2)}`, "USD");
  }
  return ratios;
}

function headerSection(m: ReportModel): string[] {
  const { input, facts, rows } = m;
  const host = input.view === "host";
  const share = input.unit ? ` · this host's share of Unit ${input.unit}` : " · this host's share";
  const out: string[] = [`# Run report — ${input.label}${host ? share : ""}`];
  const meta: string[] = [];
  if (input.scope) meta.push(`Scope: ${input.scope}`);
  if (m.harnesses.length) meta.push(`${m.harnesses.length > 1 ? "Harnesses" : "Harness"}: ${m.harnesses.join(", ")}`);
  meta.push(`Status: ${input.status}`);
  if (input.startedAt || input.endedAt) meta.push(`${dateOf(input.startedAt)} → ${dateOf(input.endedAt)}`);
  out.push(meta.join(" · "), "");
  if (host) {
    out.push(
      "The cost here is this host's share of the run; the output is the whole run's. Run `/aidlc --run-report` for the whole run's cost.",
      "",
    );
  }

  if (m.showCredits || m.showTokens) {
    const tokens = m.showTokens ? ` (tokens ${fmtTokens(m.runCost)})` : "";
    out.push(`Cost: ${costParts(m, m.runCost, " credits").join(" · ")}${tokens}`);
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
  const questions = rows.reduce((acc, r) => acc + r.questions, 0);
  if (questions) output.push(plural(questions, "question", "questions"));
  if (facts.humanTurns) output.push(plural(facts.humanTurns, "human turn", "human turns"));
  if (totalMs > 0) output.push(`${fmtDuration(totalMs)} stage time`);
  out.push(`Output: ${output.join(", ")}`);

  const ratios = host ? [] : ratioParts(m);
  if (ratios.length) out.push(`Ratios: ${ratios.join(" · ")}`);
  return out;
}

// A stage the phase worked: one with a visit that was not only a skip.
const worked = (r: StageRow): boolean =>
  r.visits > 0 && !(r.facts?.visits.length && r.facts.visits.every((v) => v.outcome === "skipped"));

// Human turns carry no stage of their own, so the column appears only when
// some stage has one.
const showHumanTurns = (m: ReportModel): boolean => m.rows.some((r) => (r.facts?.humanTurns ?? 0) > 0);

const showQuestions = (m: ReportModel): boolean => m.rows.some((r) => r.questions > 0);

function phaseSection(m: ReportModel): string[] {
  const { input, rows } = m;
  // In the order phases first appear in the graph.
  const phaseOrder: string[] = [];
  for (const s of input.graph) if (!phaseOrder.includes(s.phase)) phaseOrder.push(s.phase);
  for (const r of rows) if (!phaseOrder.includes(r.phase)) phaseOrder.push(r.phase);
  const turns = showHumanTurns(m);
  const asks = showQuestions(m);
  const headers = [
    "Phase",
    "Stages",
    "Time",
    ...(m.showCredits ? ["Credits"] : []),
    ...(m.showTokens ? ["Tokens in/out", "USD"] : []),
    "Reviews",
    "Revisions",
    ...(asks ? ["Questions"] : []),
    ...(turns ? ["Human turns"] : []),
  ];
  const body: string[][] = [];
  for (const phase of phaseOrder) {
    const inPhase = rows.filter((r) => r.phase === phase);
    if (!inPhase.length) continue;
    const c = inPhase.reduce((acc, r) => addCost(acc, stageCost(r)), emptyCost());
    const count = (pick: (f: StageFacts) => number) => inPhase.reduce((acc, r) => acc + (r.facts ? pick(r.facts) : 0), 0);
    body.push([
      capitalize(phase) || "—",
      String(inPhase.filter(worked).length),
      fmtDuration(inPhase.reduce((acc, r) => acc + r.ms, 0)),
      ...(m.showCredits ? [fmtCreditsOf(c)] : []),
      ...(m.showTokens ? [fmtTokens(c), fmtUsd(c)] : []),
      String(count((f) => f.reviews)),
      String(count((f) => f.revisions)),
      ...(asks ? [String(inPhase.reduce((acc, r) => acc + r.questions, 0))] : []),
      ...(turns ? [String(count((f) => f.humanTurns))] : []),
    ]);
  }
  return ["## By phase", "", ...table(headers, body)];
}

// The models a stage's visits booked usage under.
function stageModels(m: ReportModel, r: StageRow): string {
  const keys = new Set<string>();
  for (const b of m.bucketsBySlug.get(r.slug) ?? []) {
    for (const [key, t] of Object.entries(b.bucket.byModel)) if (holdsCost(t)) keys.add(key);
  }
  return [...keys].sort(byLabel).map(modelLabel).join(", ") || "—";
}

function stageSection(m: ReportModel): string[] {
  const showCost = m.showCredits || m.showTokens;
  const turns = showHumanTurns(m);
  const asks = showQuestions(m);
  const sensors = m.facts.sensorRows;
  const headers = [
    "Phase",
    "Stage",
    "Lead agent",
    ...(m.showModels ? ["Model(s) used"] : []),
    "Visits",
    "Outcome",
    "Time",
    ...(showCost ? ["Cost (first visit)", "Cost (rework)"] : []),
    "Reviews",
    "Revisions",
    "Artifacts",
    ...(asks ? ["Questions"] : []),
    ...(sensors ? ["Sensors"] : []),
    ...(turns ? ["Human turns"] : []),
  ];
  const cell = (c: Cost) => costCell(m, c);
  const body = m.rows.map((r) => [
    capitalize(r.phase) || "—",
    r.name,
    r.lead ?? "—",
    ...(m.showModels ? [stageModels(m, r)] : []),
    String(r.visits),
    r.outcome,
    fmtDuration(r.ms),
    ...(showCost ? [cell(r.first), r.visits >= 2 ? cell(r.rework) : "—"] : []),
    String(r.facts?.reviews ?? 0),
    String(r.facts?.revisions ?? 0),
    String(r.facts?.artifacts ?? 0),
    ...(asks ? [String(r.questions)] : []),
    ...(sensors ? [r.facts ? fmtSensors(r.facts.sensors) : "—"] : []),
    ...(turns ? [String(r.facts?.humanTurns ?? 0)] : []),
  ]);
  return ["## By stage", "", ...table(headers, body)];
}

function storiesSection(m: ReportModel): string[] {
  const s = m.input.stories;
  if (s === null || s === undefined) return [];
  // A file with no story id the report can read has stories it cannot count:
  // a dash, not a zero.
  const counted = s.stories > 0;
  const perStory = counted ? `${(s.criteria / s.stories).toFixed(1)} (${s.minCriteria}–${s.maxCriteria})` : "—";
  return [
    "## User stories",
    "",
    ...table(
      ["Granularity chosen", "Stories", "Groups", "Criteria per story"],
      [[s.granularity ?? "—", counted ? String(s.stories) : "—", counted ? String(s.groups) : "—", perStory]],
    ),
  ];
}

// The chat thread (`main` on Claude) is the stage's lead agent's work, and
// Kiro credits arrive already keyed by the lead agent (or `conductor`); any
// other Claude agent type is a sub-agent with its own tokens and USD
// (agentOrigin). "Stages led" comes from the graph's lead_agent alone, so `conductor` keeps its own
// credits without claiming a stage it did not lead.
function agentSection(m: ReportModel): string[] {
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
  for (const r of m.rows) {
    if (r.lead) credit(leads, r.lead, r.slug, null);
    for (const b of m.bucketsBySlug.get(r.slug) ?? []) {
      for (const [key, t] of Object.entries(b.bucket.byAgent)) {
        const c = costOf(t, b.unpriced);
        const origin = agentOrigin(key, b.bucket);
        if (origin === "lead") credit(leads, displayAgent(key, r.lead), null, c);
        else if (origin === "sub") credit(subs, key, r.slug, c);
      }
      for (const [name, a] of Object.entries(b.bucket.subAgents)) {
        const acc = activity.get(name) ?? { runs: 0, ms: 0 };
        acc.runs += a.runs;
        acc.ms += a.ms;
        activity.set(name, acc);
      }
    }
  }
  const headers = [
    "Agent",
    "Stages led",
    ...(m.showCredits ? ["Credits"] : []),
    ...(m.showTokens ? ["USD", "Tokens in/out"] : []),
    ...(m.showConfigured ? ["Configured"] : []),
    ...(m.showUsed ? ["Used"] : []),
  ];
  const modelCells = (origin: Origin, name: string) => {
    const e = m.agents[origin].get(name);
    const used = [...(e?.used.entries() ?? [])].sort(([a], [b]) => byLabel(a, b));
    const usedCell = used.map(([key, c]) => `${modelLabel(key)} ${costCell(m, c)}`).join(", ") || "—";
    return [
      ...(m.showConfigured ? [`${configuredCell(e)}${differs(e) ? " ⚠" : ""}`] : []),
      ...(m.showUsed ? [usedCell] : []),
    ];
  };
  const cells = (origin: Origin, name: string, c: Cost) => [
    ...(m.showCredits ? [fmtCreditsOf(c)] : []),
    ...(m.showTokens ? [fmtUsd(c), fmtTokens(c)] : []),
    ...modelCells(origin, name),
  ];
  const byName = <T>(map: Map<string, T>) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const out = [
    "## By agent",
    "",
    ...table(headers, byName(leads).map(([name, e]) => [name, e.slugs.size ? String(e.slugs.size) : "—", ...cells("lead", name, e.cost)])),
  ];
  if (subs.size) {
    const subHeaders = ["Sub-agent", "Stages", ...headers.slice(2)];
    out.push("", "### Sub-agents", "", ...table(subHeaders, byName(subs).map(([name, e]) => [name, String(e.slugs.size), ...cells("sub", name, e.cost)])));
  }
  if (activity.size) {
    const runs = byName(activity).map(([name, a]) => {
      const e = m.agents.sub.get(name);
      const ranOn = [...(e?.ranOn ?? [])].sort(byLabel).map(modelLabel);
      return `${name} ×${a.runs}, ${fmtDuration(a.ms)}${ranOn.length ? ` on ${ranOn.join(", ")}` : ""}${differs(e) ? " ⚠" : ""}`;
    });
    out.push("", `Sub-agent runs (no credit figure of their own): ${runs.join("; ")}`);
  }
  return out;
}

// A cost in one cell, each currency apart: `12.3 cr · $1.20`.
function costCell(m: ReportModel, c: Cost): string {
  return costParts(m, c, " cr").filter((p) => p !== "—").join(" · ") || "—";
}

function subtractCost(a: Cost, b: Cost): Cost {
  const credits = a.credits - b.credits;
  const usd = a.usd - b.usd;
  const tokIn = Math.max(0, a.tokIn - b.tokIn);
  const tokOut = Math.max(0, a.tokOut - b.tokOut);
  return {
    credits,
    usd,
    tokIn,
    tokOut,
    unpriced: a.unpriced,
    hasCredits: credits >= 0.05,
    hasTokens: tokIn + tokOut > 0 || usd >= 0.005,
  };
}

// Cost per used model, one row per model and one column per phase, with the
// whole run's figure (usage outside any stage included) last. Usage booked
// before models were recorded has a row of its own, so each column still adds
// up to the phase's cost.
function modelSection(m: ReportModel): string[] {
  if (!m.showModels) return [];
  const rates = loadRates();
  const phaseOrder: string[] = [];
  for (const s of m.input.graph) if (!phaseOrder.includes(s.phase)) phaseOrder.push(s.phase);
  for (const r of m.rows) if (!phaseOrder.includes(r.phase)) phaseOrder.push(r.phase);
  const phases = phaseOrder.filter((p) => m.rows.some((r) => r.phase === p && (m.bucketsBySlug.get(r.slug) ?? []).length > 0));
  const perPhase = new Map<string, Map<string, Cost>>();
  const keys = new Set<string>();
  for (const r of m.rows) {
    for (const b of m.bucketsBySlug.get(r.slug) ?? []) {
      const into = perPhase.get(r.phase) ?? new Map<string, Cost>();
      for (const [key, t] of Object.entries(b.bucket.byModel)) {
        if (!holdsCost(t)) continue;
        keys.add(key);
        into.set(key, addCost(into.get(key) ?? emptyCost(), costOf(t, !(key in rates))));
      }
      perPhase.set(r.phase, into);
    }
  }
  const total = new Map<string, Cost>();
  for (const [key, t] of Object.entries(m.input.usage?.byModel ?? {})) {
    if (!holdsCost(t)) continue;
    keys.add(key);
    total.set(key, costOf(t, !(key in rates)));
  }
  const sumOf = (costs: Iterable<Cost>) => [...costs].reduce(addCost, emptyCost());
  const phaseCost = (phase: string) => m.rows.filter((r) => r.phase === phase).reduce((acc, r) => addCost(acc, stageCost(r)), emptyCost());
  const headers = ["Model", ...phases.map((p) => capitalize(p) || "—"), "Total", ...(m.showTokens ? ["Tokens in/out"] : [])];
  const body = [...keys].sort(byLabel).map((key) => {
    const t = total.get(key) ?? sumOf(phases.map((p) => perPhase.get(p)?.get(key) ?? emptyCost()));
    return [
      modelLabel(key),
      ...phases.map((p) => costCell(m, perPhase.get(p)?.get(key) ?? emptyCost())),
      costCell(m, t),
      ...(m.showTokens ? [fmtTokens(t)] : []),
    ];
  });
  const unrecorded = phases.map((p) => subtractCost(phaseCost(p), sumOf(perPhase.get(p)?.values() ?? [])));
  const unrecordedTotal = subtractCost(m.runCost, sumOf(total.values()));
  if ([...unrecorded, unrecordedTotal].some((c) => c.hasCredits || c.hasTokens)) {
    body.push([
      "No model recorded",
      ...unrecorded.map((c) => costCell(m, c)),
      costCell(m, unrecordedTotal),
      ...(m.showTokens ? [fmtTokens(unrecordedTotal)] : []),
    ]);
  }
  return ["## By model", "", ...table(headers, body)];
}

// Each note only when it applies.
function notesSection(m: ReportModel): string[] {
  const { facts, rows, runCost, stageTotal } = m;
  const notes: string[] = [];
  if (m.showCredits) {
    notes.push("Kiro credits include sub-agent work in the lead agent's figure.");
    notes.push("A turn that crossed a stage boundary is charged to the stage where it ended.");
  }
  if (m.unknownModels.length) notes.push(`Cost unknown for: ${m.unknownModels.join(", ")} (no rate in the price table).`);
  const migrated = rows.filter((r) => (m.bucketsBySlug.get(r.slug) ?? []).some((b) => b.bucket.migrated)).map((r) => r.name);
  if (migrated.length) {
    notes.push(
      `Earlier visits combined: ${migrated.join(", ")} (recorded before visits were kept apart, so the whole cost shows as the first visit).`,
    );
  }
  // A Unit sent back starts no new stage visit, and splitting its cost would
  // be a guess.
  if (facts.unitRejections) {
    notes.push(
      `A Unit sent back for changes is reworked inside the same stage visit, so its rework cost is under Cost (first visit) (${plural(facts.unitRejections, "Unit", "Units")} sent back).`,
    );
  }
  if (facts.runArtifacts) {
    notes.push(
      `${plural(facts.runArtifacts, "artifact is", "artifacts are")} outside any one stage, so ${facts.runArtifacts === 1 ? "it is" : "they are"} counted in the Output line only.`,
    );
  }
  if (m.input.shares.some((share) => share.harnesses?.includes(KIRO_V2_LABEL) && share.credits <= 0)) {
    notes.push("No credit data for Kiro CLI V2 sessions.");
  }
  // The tables cover stage visits only; usage booked outside any stage is in
  // the Cost line, so say how much, or the tables would not add up to it.
  const outside: string[] = [];
  if (m.showCredits && runCost.credits - stageTotal.credits >= 0.05) {
    outside.push(`${fmtCredits(runCost.credits - stageTotal.credits)} credits`);
  }
  if (m.showTokens && runCost.usd - stageTotal.usd >= 0.005) outside.push(`$${(runCost.usd - stageTotal.usd).toFixed(2)}`);
  if (outside.length) notes.push(`Outside any stage: ${outside.join(" · ")}, counted in the Cost line only.`);
  const early = m.input.preRecord;
  const earlyParts = early
    ? [
      ...(early.usd >= 0.005 ? [`$${early.usd.toFixed(2)}`] : []),
      ...(early.credits >= 0.05 ? [`${fmtCredits(early.credits)} credits`] : []),
    ]
    : [];
  if (earlyParts.length) {
    notes.push(`${earlyParts.join(" · ")} of this chat's usage came before the run's record existed and is not in the figures above.`);
  }
  if (m.showTokens) notes.push("Tokens in include cache reads and writes.");
  notes.push(...modelNotes(m));
  return notes.length ? ["## Notes", "", ...notes.map((n) => `- ${n}`)] : [];
}

// One line per agent whose configured and used models differ, and per agent
// whose configured model changed during the run, in plain words.
function modelNotes(m: ReportModel): string[] {
  const notes: string[] = [];
  const entries: [string, AgentModelEntry][] = [];
  for (const origin of ["lead", "sub"] as const) {
    for (const [agent, e] of [...m.agents[origin].entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const both = m.agents.lead.has(agent) && m.agents.sub.has(agent);
      entries.push([both && origin === "sub" ? `${agent} (as a sub-agent)` : agent, e]);
    }
  }
  const seen = new Set<string>();
  for (const [name, e] of entries) {
    for (const c of e.configured) {
      if (!modelsDiffer(c.snap, c.used)) continue;
      const model = c.snap.model as string;
      const ids = c.used.flatMap((k) => k.split(" + "));
      const used = [...new Set(c.used)].sort(byLabel).map(modelLabel).join(" and ");
      const line = ids.some((id) => sameModel(model, id))
        ? `${name} was configured for ${model} but part of its work ran on Auto (chosen by Kiro).`
        : `${name} was configured for ${model} but ran on ${used}.`;
      if (!seen.has(line)) notes.push(line);
      seen.add(line);
    }
    if (new Set(e.configured.map((c) => configuredKey(c.snap))).size > 1) {
      const perStage: string[] = [];
      for (const c of e.configured) {
        const item = `${c.stage}: ${configuredLabel(c.snap)}`;
        if (!perStage.includes(item)) perStage.push(item);
      }
      notes.push(`${name}'s configured model changed during the run (${perStage.join("; ")}).`);
    }
  }
  const combined = Object.keys(m.input.usage?.byModel ?? {}).some((k) => k.includes(" + ")) ||
    m.rows.some((r) => (m.bucketsBySlug.get(r.slug) ?? []).some((b) => Object.keys(b.bucket.byModel).some((k) => k.includes(" + "))));
  if (combined) {
    notes.push("A Kiro turn that used several models is shown under all of them together (Kiro gives one credit figure per turn).");
  }
  return notes;
}

export function buildRunReport(input: RunReportInput): string {
  const m = reportModel(input);
  const sections = [
    headerSection(m),
    phaseSection(m),
    stageSection(m),
    storiesSection(m),
    agentSection(m),
    modelSection(m),
    notesSection(m),
  ];
  return `${sections.filter((s) => s.length).map((s) => s.join("\n")).join("\n\n")}\n`;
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

// The cap on a record file the report reads, as the other record reads have.
const RECORD_FILE_MAX_BYTES = 1024 * 1024;

// The run's stories, from the one file the User Stories stage writes them to;
// null when the record has none or it cannot be read.
export function readStoryFigures(recordDir: string): StoryFigures | null {
  try {
    const text = readBoundedRegularFile(join(recordDir, "inception", "user-stories", "stories.md"), RECORD_FILE_MAX_BYTES);
    return text === null ? null : storyFigures(text);
  } catch {
    return null;
  }
}

// How many questions each stage's questions file holds now, by stage slug. The
// file is read only where the stage keeps it (stageQuestionsFile in
// aidlc-lib.ts): <record>/<phase>/<slug>/, and for a Construction stage walked
// per Unit <record>/construction/<unit>/<slug>/ too, summed over the Units. A
// copy elsewhere in the record (an archive of a redone stage) is not the
// stage's file. A symlink and a file or folder that cannot be read add
// nothing: the report is written from hooks and must not fail on what a record
// happens to hold.
export function readStageQuestionCounts(
  recordDir: string,
  stages: ReadonlyArray<{ slug: string; phase: string }>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  let units: string[] = [];
  try {
    units = readdirSync(join(recordDir, "construction"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    // No Construction folder: no Unit has a file.
  }
  for (const { slug, phase } of stages) {
    const name = `${slug}-questions.md`;
    const files = [join(recordDir, phase, slug, name)];
    if (phase === "construction") for (const unit of units) files.push(join(recordDir, "construction", unit, slug, name));
    for (const file of files) {
      const text = readBoundedRegularFile(file, RECORD_FILE_MAX_BYTES);
      const total = text === null ? 0 : countQuestions(text, { approvals: false }).total;
      if (total > 0) counts[slug] = (counts[slug] ?? 0) + total;
    }
  }
  return counts;
}

function inputFor(projectDir: string, run: RunRecord, sessionId?: string): RunReportInput {
  // Read as an observer (bind=false): writing a report must never settle which
  // record a chat belongs to.
  const events = readAuditShardEvents(projectDir, run.intent, run.space, undefined, false);
  const graph = loadStageGraph();
  const usage = usageTrackingDisabled() ? null : readRunShares(projectDir, sessionId);
  return {
    label: basename(run.dir),
    scope: getField(run.state, "Scope"),
    shares: usage?.shares ?? [],
    status: (getField(run.state, "Status") ?? "unknown").toLowerCase(),
    startedAt: eventTimes(events, "WORKFLOW_STARTED")[0] ?? null,
    endedAt: eventTimes(events, "WORKFLOW_COMPLETED").at(-1) ?? null,
    events,
    graph,
    usage: usage?.usage ?? null,
    preRecord: usage === null ? null : preRecordUsage(projectDir, sessionId),
    questions: readStageQuestionCounts(run.dir, graph),
    stories: readStoryFigures(run.dir),
  };
}

// Where the whole-run report of the session's piece of work lives, or null
// when there is no run to report on.
export function runReportPath(projectDir: string, sessionId?: string): string | null {
  const run = runRecord(projectDir, sessionId);
  return run === null ? null : join(run.dir, "run-report.md");
}

function writeIfChanged(path: string, bytes: string): boolean {
  if (existsSync(path) && readFileSync(path, "utf-8") === bytes) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, bytes);
  return true;
}

function recordReportDrop(projectDir: string, e: unknown): void {
  recordHookDrop(projectDir, "run-report", e instanceof Error ? e.message : String(e));
}

// A share that recorded no tokens, credits or USD, as the empty one a Kiro
// chat leaves to name its harness.
function holdsUsage(usage: UsageAggregate): boolean {
  const t = usage.totals;
  return t.usd > 0 || t.credits > 0 || Object.values(t.tokens).some((n) => n > 0);
}

// The local share is written first, so the whole run's sum already holds this
// clone's ledger and this clone's own report reads its latest share. A clone
// with no usage of its own (usage tracking off, nothing booked, or an empty
// share) writes no report of its own; its report has its share's name, the
// Unit's in a team Unit's checkout. The two reports are written apart, so one
// that cannot be written never stops the other. Returns the whole-run report's
// path when it changed.
export function writeRunReport(projectDir: string, sessionId?: string): string | null {
  writeUsageShare(projectDir, undefined, sessionId);
  const run = runRecord(projectDir, sessionId);
  if (run === null) return null;
  const input = inputFor(projectDir, run, sessionId);
  const path = join(run.dir, "run-report.md");
  let changed = false;
  try {
    changed = writeIfChanged(path, buildRunReport(input));
  } catch (e) {
    recordReportDrop(projectDir, e);
  }
  try {
    const own = usageTrackingDisabled() ? null : readOwnShare(projectDir, sessionId);
    if (own !== null && holdsUsage(own.usage)) {
      writeIfChanged(
        join(run.dir, "run-report", `${own.stem}.md`),
        buildRunReport({ ...input, view: "host", unit: own.unit, usage: own.usage, shares: [own.summary] }),
      );
    }
  } catch (e) {
    recordReportDrop(projectDir, e);
  }
  return changed ? path : null;
}

// Called after a stage or workflow completes and at a Kiro turn's end: a
// report that cannot be written is a drop for doctor, never an error, and
// prints nothing, so the command or hook it rides on behaves as without it.
export function writeRunReportSafely(projectDir: string, sessionId?: string): void {
  try {
    writeRunReport(projectDir, sessionId);
  } catch (e) {
    recordReportDrop(projectDir, e);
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
  // Every turn Kiro recorded, a stopped chat's last one too, before the report.
  // Loaded here because aidlc-usage-kiro.ts imports this module.
  try {
    (await import("./aidlc-usage-kiro.ts")).foldTrackedKiroSessions(pd);
  } catch (e) {
    recordHookDrop(pd, "kiro-usage", e instanceof Error ? e.message : String(e));
  }
  try {
    const path = writeRunReport(pd);
    if (path !== null) console.log(path);
  } catch (e) {
    recordHookDrop(pd, "run-report", e instanceof Error ? e.message : String(e));
  }
}
