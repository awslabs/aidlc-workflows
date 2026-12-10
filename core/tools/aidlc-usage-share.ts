// Committed per-clone usage shares.
//
// The usage ledger is gitignored and per machine, so a teammate's or a fresh
// clone's cost report would lose every other machine's history. Each machine
// therefore mirrors its slice of a run into <record>/usage/<clone-id>.json,
// and the report sums every share. A share holds only the workflow aggregate:
// session keys carry transcript paths and cursors carry byte offsets, and
// neither belongs in a committed file. A share also names the harnesses that
// wrote it (host labels, never a person's or machine's), so the report says
// what ran rather than what the reading clone has installed.
//
// A clone working a team Unit writes <clone-id>-<unit>.json instead, so two
// Units worked in one checkout land on main as two files. The ledger is one
// cumulative aggregate per workflow, so each of a clone's files holds what
// its other files do not: summed, they are the ledger, and no usage counts
// twice. Usage folded while a Unit's claim holds goes to that Unit's file;
// before the claim and after its landing it goes to <clone-id>.json.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ensureCloneId,
  installedHarnessName,
  installedKiroLayout,
  readApplicableTeamUnitScopeStamp,
  recordDir,
  recordHookDrop,
  writeFileAtomic,
} from "./aidlc-lib.ts";
import { kiroChatRecordPaths } from "./aidlc-kiro-chat-record.ts";
import { typedHarnessHosts } from "./aidlc-runtime-paths.ts";
import {
  loadLedger,
  mergeAgentModels,
  mergeConfigured,
  mergeSubAgentActivity,
  usageRecordLocation,
  usageTrackingDisabled,
  type AgentModels,
  type ConfiguredAgents,
  type StageBucket,
  type Totals,
  type UsageAggregate,
} from "./aidlc-usage.ts";

// `harnesses` is optional: a share written before it, or by hand, has none,
// and readers then read the harness from its numbers.
export type UsageShare = {
  schemaVersion: 1;
  workflowKey: string;
  harnesses?: string[];
  usage: UsageAggregate;
};

// What the report needs of one share besides its numbers.
export type ShareSummary = { harnesses: string[] | null; credits: number; tokens: boolean };

export const KIRO_V2_LABEL = "Kiro CLI (V2)";

// The host label of the harness this process runs under. A Kiro chat is named
// by the record Kiro wrote for it, not by the install that read it: Kiro CLI
// 3.x writes the v3 chat record (the one with credits) through the Kiro CLI
// (V2) install too. Only that install (the agent-v1 layout) finding no v3
// record for the session is Kiro CLI's V2 engine, which records no credits;
// the report says so only when such a share has none. With no session to
// look at, that install names nothing.
export function usageHarnessLabel(projectDir: string, sessionId?: string): string | null {
  const id = installedHarnessName(projectDir);
  if (id === null) return null;
  if (id === "kiro" || id === "kiro-ide") {
    if (installedKiroLayout(projectDir) !== "agent-v1") return "Kiro";
    if (!sessionId) return null;
    return kiroChatRecordPaths(sessionId).length > 0 ? "Kiro" : KIRO_V2_LABEL;
  }
  return typedHarnessHosts().find((h) => h.id === id)?.host ?? id;
}

// Shares live in the record the session is bound to, not the default
// selection, so a chat on a non-default intent writes and reads one folder.
export function usageShareDir(projectDir: string, sessionId?: string): string | null {
  const { location } = usageRecordLocation(projectDir, sessionId);
  if (location === null) return null;
  const dir = recordDir(projectDir, location.intent || undefined, location.space);
  return dir === null ? null : join(dir, "usage");
}

// The two committed run-cost files a clone writes per record: its usage share
// and its own run report, each named <stem><extension> in its folder.
export const RUN_COST_FOLDERS = [["usage", ".json"], ["run-report", ".md"]] as const;

// A Unit name as one file-name segment. Claim already holds Unit names to
// letters, digits, dot, underscore and hyphen; a stamp edited by hand may not.
export function unitFileSegment(unit: string): string {
  return unit.replace(/[^A-Za-z0-9._-]/g, "-");
}

// The Unit this checkout works for the session's record: the claim stamp's,
// from the one reader that says a checkout is scoped to a team Unit, and only
// when the stamp is for the record the session's usage is booked to.
function shareUnit(projectDir: string, key: string): string | null {
  const stamp = readApplicableTeamUnitScopeStamp(projectDir);
  return stamp !== null && key === `intent:${stamp.intent_uuid}` ? stamp.unit : null;
}

// The name, without its extension, of this checkout's usage share and of its
// own run report: <clone-id>, or <clone-id>-<unit> in a team Unit's checkout.
export function runCostStem(projectDir: string, sessionId?: string): string {
  const cloneId = ensureCloneId(projectDir);
  const unit = shareUnit(projectDir, usageRecordLocation(projectDir, sessionId).key);
  return unit === null ? cloneId : `${cloneId}-${unitFileSegment(unit)}`;
}

// A run-cost file leaf of the clone `cloneId`: <clone-id> bare or with a Unit
// suffix. Clone ids hold no hyphen, so another clone's id never matches.
export function isRunCostLeafOf(cloneId: string, leaf: string, extension: string): boolean {
  if (!leaf.endsWith(extension)) return false;
  const stem = leaf.slice(0, -extension.length);
  return stem === cloneId || (stem.startsWith(`${cloneId}-`) && stem.length > cloneId.length + 1);
}

// The clone id a run-cost file leaf names for `unit`, or null when the leaf is
// not that Unit's.
export function runCostLeafCloneForUnit(leaf: string, extension: string, unit: string): string | null {
  const suffix = `-${unitFileSegment(unit)}${extension}`;
  if (!leaf.endsWith(suffix) || leaf.length === suffix.length) return null;
  return leaf.slice(0, -suffix.length);
}

function addTotals(a: Totals, b: Totals): Totals {
  return {
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      cacheCreate5m: a.tokens.cacheCreate5m + b.tokens.cacheCreate5m,
      cacheCreate1h: a.tokens.cacheCreate1h + b.tokens.cacheCreate1h,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
    },
    usd: a.usd + b.usd,
    credits: a.credits + b.credits,
  };
}

function mergeTotalsMap(a: Record<string, Totals>, b: Record<string, Totals>): Record<string, Totals> {
  const out: Record<string, Totals> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? addTotals(out[k], v) : v;
  return out;
}

// The model fields are optional: a share written before them has none.
function withModelFields<T extends object>(
  into: T,
  agentModels: AgentModels | undefined,
  configured?: ConfiguredAgents | undefined,
): T & { agentModels?: AgentModels; configured?: ConfiguredAgents } {
  return {
    ...into,
    ...(agentModels && Object.keys(agentModels).length ? { agentModels } : {}),
    ...(configured && Object.keys(configured).length ? { configured } : {}),
  };
}

function mergeBucket(a: StageBucket, b: StageBucket): StageBucket {
  const subAgents = { ...a.subAgents };
  for (const [k, v] of Object.entries(b.subAgents ?? {})) subAgents[k] = mergeSubAgentActivity(subAgents[k], v);
  const merged: StageBucket = withModelFields(
    {
      totals: addTotals(a.totals, b.totals),
      byModel: mergeTotalsMap(a.byModel, b.byModel),
      byAgent: mergeTotalsMap(a.byAgent, b.byAgent),
      subAgents,
    },
    mergeAgentModels(a.agentModels, b.agentModels),
    mergeConfigured(a.configured, b.configured),
  );
  if (a.migrated || b.migrated) merged.migrated = true;
  return merged;
}

export function mergeAggregates(a: UsageAggregate, b: UsageAggregate): UsageAggregate {
  const byStage: Record<string, StageBucket> = { ...a.byStage };
  for (const [k, v] of Object.entries(b.byStage)) byStage[k] = k in byStage ? mergeBucket(byStage[k], v) : v;
  return withModelFields(
    {
      totals: addTotals(a.totals, b.totals),
      byStage,
      byModel: mergeTotalsMap(a.byModel, b.byModel),
      byAgent: mergeTotalsMap(a.byAgent, b.byAgent),
    },
    mergeAgentModels(a.agentModels, b.agentModels),
  );
}

// What `a` holds beyond `b`, field by field, or null when `b` holds more of
// any field than `a` (a ledger rebuilt smaller than the clone's other shares).
// Entries left at zero are dropped, so a Unit's share names only what it holds.
const EPSILON = 1e-9;

function minus(a: number, b: number): number | null {
  const d = a - b;
  if (d < -EPSILON) return null;
  return Math.abs(d) < EPSILON ? 0 : d;
}

function subtractTotals(a: Totals, b: Totals): Totals | null {
  const tokens = {} as Totals["tokens"];
  for (const f of TOKEN_FIELDS) {
    const d = minus(a.tokens[f], b.tokens[f]);
    if (d === null) return null;
    tokens[f] = d;
  }
  const usd = minus(a.usd, b.usd);
  const credits = minus(a.credits, b.credits);
  return usd === null || credits === null ? null : { tokens, usd, credits };
}

function isZeroTotals(t: Totals): boolean {
  return totalsNumbers(t).every((n) => n === 0);
}

function subtractTotalsMap(a: Record<string, Totals>, b: Record<string, Totals>): Record<string, Totals> | null {
  const out: Record<string, Totals> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = subtractTotals(a[k] ?? emptyAggregate().totals, b[k] ?? emptyAggregate().totals);
    if (d === null) return null;
    if (!isZeroTotals(d)) out[k] = d;
  }
  return out;
}

function subtractAgentModels(a: AgentModels | undefined, b: AgentModels | undefined): AgentModels | null {
  const out: AgentModels = {};
  for (const agent of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
    const d = subtractTotalsMap(a?.[agent] ?? {}, b?.[agent] ?? {});
    if (d === null) return null;
    if (Object.keys(d).length) out[agent] = d;
  }
  return out;
}

// A snapshot the other files already hold is theirs; this file keeps the rest.
function configuredBeyond(a: ConfiguredAgents | undefined, b: ConfiguredAgents | undefined): ConfiguredAgents {
  return Object.fromEntries(Object.entries(a ?? {}).filter(([agent]) => !b?.[agent]));
}

function subtractBucket(a: StageBucket, b: StageBucket): StageBucket | null {
  const totals = subtractTotals(a.totals, b.totals);
  const byModel = subtractTotalsMap(a.byModel, b.byModel);
  const byAgent = subtractTotalsMap(a.byAgent, b.byAgent);
  const agentModels = subtractAgentModels(a.agentModels, b.agentModels);
  if (totals === null || byModel === null || byAgent === null || agentModels === null) return null;
  const subAgents: StageBucket["subAgents"] = {};
  for (const k of new Set([...Object.keys(a.subAgents ?? {}), ...Object.keys(b.subAgents ?? {})])) {
    const runs = minus(a.subAgents?.[k]?.runs ?? 0, b.subAgents?.[k]?.runs ?? 0);
    const ms = minus(a.subAgents?.[k]?.ms ?? 0, b.subAgents?.[k]?.ms ?? 0);
    if (runs === null || ms === null) return null;
    const models = a.subAgents?.[k]?.models;
    if (runs !== 0 || ms !== 0) subAgents[k] = { runs, ms, ...(models?.length ? { models } : {}) };
  }
  const out: StageBucket = withModelFields(
    { totals, byModel, byAgent, subAgents },
    agentModels,
    configuredBeyond(a.configured, b.configured),
  );
  if (a.migrated) out.migrated = true;
  return out;
}

function subtractAggregate(a: UsageAggregate, b: UsageAggregate): UsageAggregate | null {
  const totals = subtractTotals(a.totals, b.totals);
  const byModel = subtractTotalsMap(a.byModel, b.byModel);
  const byAgent = subtractTotalsMap(a.byAgent, b.byAgent);
  const agentModels = subtractAgentModels(a.agentModels, b.agentModels);
  if (totals === null || byModel === null || byAgent === null || agentModels === null) return null;
  const byStage: Record<string, StageBucket> = {};
  for (const k of new Set([...Object.keys(a.byStage), ...Object.keys(b.byStage)])) {
    const d = subtractBucket(a.byStage[k] ?? emptyStageBucket(), b.byStage[k] ?? emptyStageBucket());
    if (d === null) return null;
    if (!isZeroTotals(d.totals) || Object.keys(d.subAgents).length > 0) byStage[k] = d;
  }
  return withModelFields({ totals, byStage, byModel, byAgent }, agentModels);
}

function emptyStageBucket(): StageBucket {
  return { totals: emptyAggregate().totals, byModel: {}, byAgent: {}, subAgents: {} };
}

// What this clone's other files for the workflow hold: every share in `dir`
// named for `cloneId` except `own`.
function otherSharesOf(dir: string, cloneId: string, own: string, key: string): UsageAggregate {
  let sum = emptyAggregate();
  if (!existsSync(dir)) return sum;
  for (const name of readdirSync(dir)) {
    if (name === own || !isRunCostLeafOf(cloneId, name, ".json")) continue;
    try {
      const share = parseShare(readFileSync(join(dir, name), "utf-8"));
      if (share && share.workflowKey === key) sum = mergeAggregates(sum, share.usage);
    } catch {
      // An unreadable share holds nothing to take away.
    }
  }
  return sum;
}

// Sorted keys make the same ledger serialize to the same bytes, so an
// unchanged share is a no-op write and a committed diff only shows real change.
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

function serializeShare(share: UsageShare): string {
  return `${JSON.stringify(sortKeys(share), null, 2)}\n`;
}

function totalsNumbers(t: Totals): number[] {
  return [t.tokens.input, t.tokens.output, t.tokens.cacheCreate5m, t.tokens.cacheCreate1h, t.tokens.cacheRead, t.usd, t.credits];
}

const TOKEN_FIELDS = ["input", "output", "cacheCreate5m", "cacheCreate1h", "cacheRead"] as const;

// A hand-edited or half-merged share must be skipped whole: one missing field
// would otherwise turn the whole run's sum into NaN.
function isTotals(v: unknown): v is Totals {
  const t = v as Totals | null;
  if (t === null || typeof t !== "object" || t.tokens === null || typeof t.tokens !== "object") return false;
  return TOKEN_FIELDS.every((f) => Number.isFinite(t.tokens[f])) &&
    Number.isFinite(t.usd) && Number.isFinite(t.credits);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isTotalsMap(v: unknown): boolean {
  return isObject(v) && Object.values(v).every(isTotals);
}

function isAgentModels(v: unknown): boolean {
  return v === undefined || (isObject(v) && Object.values(v).every(isTotalsMap));
}

function isConfigured(v: unknown): boolean {
  return v === undefined || (isObject(v) && Object.values(v).every((c) => isObject(c) && typeof c.layer === "string"));
}

function isBucket(v: unknown): boolean {
  const b = v as StageBucket | null;
  return isObject(b) && isTotals(b.totals) && isTotalsMap(b.byModel) && isTotalsMap(b.byAgent) &&
    (b.subAgents === undefined || isObject(b.subAgents)) && isAgentModels(b.agentModels) && isConfigured(b.configured);
}

function harnessList(v: unknown): string[] | null {
  return Array.isArray(v) && v.length > 0 && v.every((h) => typeof h === "string" && h !== "") ? v as string[] : null;
}

function parseShare(text: string): UsageShare | null {
  try {
    const raw = JSON.parse(text) as Partial<UsageShare> | null;
    if (raw === null || typeof raw !== "object" || raw.schemaVersion !== 1) return null;
    if (typeof raw.workflowKey !== "string") return null;
    const u = raw.usage as UsageAggregate | undefined;
    if (!u || !isTotals(u.totals) || !isObject(u.byStage) || !Object.values(u.byStage).every(isBucket) ||
      !isTotalsMap(u.byModel) || !isTotalsMap(u.byAgent) || !isAgentModels(u.agentModels)) return null;
    return raw as UsageShare;
  } catch {
    return null;
  }
}

// `evenIfEmpty` writes a share for a workflow this clone booked nothing to,
// so a Kiro chat whose harness keeps no credits still says which harness ran.
export function writeUsageShare(
  projectDir: string,
  workflowKey?: string,
  sessionId?: string,
  options: { evenIfEmpty?: boolean } = {},
): "written" | "unchanged" | "kept-larger" | "skipped" {
  try {
    if (usageTrackingDisabled()) return "skipped";
    const dir = usageShareDir(projectDir, sessionId);
    if (dir === null) return "skipped";
    const key = workflowKey ?? usageRecordLocation(projectDir, sessionId).key;
    const workflow = loadLedger(projectDir).workflows[key];
    if (!workflow && !options.evenIfEmpty) return "skipped";
    const name = `${runCostStem(projectDir, sessionId)}.json`;
    const path = join(dir, name);
    const existingText = existsSync(path) ? readFileSync(path, "utf-8") : null;
    const existing = existingText === null ? null : parseShare(existingText);
    const ledger: UsageAggregate = workflow
      ? withModelFields(
        { totals: workflow.totals, byStage: workflow.byStage, byModel: workflow.byModel, byAgent: workflow.byAgent },
        workflow.agentModels,
      )
      : emptyAggregate();
    const mine = workflow ? subtractAggregate(ledger, otherSharesOf(dir, ensureCloneId(projectDir), name, key)) : ledger;
    if (mine === null) {
      recordHookDrop(projectDir, "usage-share", "kept the existing shares over a ledger smaller than they hold");
      return "kept-larger";
    }
    const { totals, byStage, byModel, byAgent, agentModels } = mine;
    const label = usageHarnessLabel(projectDir, sessionId);
    // A v3 chat record found now means an earlier write named this clone's
    // Kiro CLI (V2) before Kiro had written one (the first prompt of a chat).
    const named = (harnessList(existing?.harnesses) ?? []).filter((h) => !(label === "Kiro" && h === KIRO_V2_LABEL));
    const harnesses = [...new Set([...named, ...(label ? [label] : [])])].sort();
    const share: UsageShare = {
      schemaVersion: 1,
      workflowKey: key,
      ...(harnesses.length ? { harnesses } : {}),
      usage: withModelFields({ totals, byStage, byModel, byAgent }, agentModels),
    };
    const bytes = serializeShare(share);
    // Read-compare-write is not locked: two flushes of one clone can race, but
    // the write is an atomic rename and the next flush rewrites the larger ledger.
    if (existingText === bytes) return "unchanged";
    if (existing) {
      const old = totalsNumbers(existing.usage.totals);
      const next = totalsNumbers(totals);
      if (next.some((n, i) => n < old[i])) {
        recordHookDrop(projectDir, "usage-share", "kept the larger existing share over a smaller ledger");
        return "kept-larger";
      }
    }
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(path, bytes);
    return "written";
  } catch (e) {
    recordHookDrop(projectDir, "usage-share", e instanceof Error ? e.message : String(e));
    return "skipped";
  }
}

function emptyAggregate(): UsageAggregate {
  const totals: Totals = {
    tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
    usd: 0,
    credits: 0,
  };
  return { totals, byStage: {}, byModel: {}, byAgent: {} };
}

function summaryOf(share: UsageShare): ShareSummary {
  return {
    harnesses: harnessList(share.harnesses),
    credits: share.usage.totals.credits,
    tokens: Object.values(share.usage.totals.tokens).some((n) => n > 0),
  };
}

// This checkout's own share of the run, as committed, or null without one:
// its file's stem and the Unit it is for (null outside a Unit's checkout).
export function readOwnShare(
  projectDir: string,
  sessionId?: string,
): { stem: string; unit: string | null; usage: UsageAggregate; summary: ShareSummary } | null {
  const dir = usageShareDir(projectDir, sessionId);
  if (dir === null) return null;
  const stem = runCostStem(projectDir, sessionId);
  const path = join(dir, `${stem}.json`);
  if (!existsSync(path)) return null;
  const share = parseShare(readFileSync(path, "utf-8"));
  if (!share || share.workflowKey !== usageRecordLocation(projectDir, sessionId).key) return null;
  return { stem, unit: shareUnit(projectDir, share.workflowKey), usage: share.usage, summary: summaryOf(share) };
}

// Every share of the run, summed, and what each one says about itself.
export function readRunShares(projectDir: string, sessionId?: string): { usage: UsageAggregate; shares: ShareSummary[] } {
  let usage = emptyAggregate();
  const shares: ShareSummary[] = [];
  try {
    const dir = usageShareDir(projectDir, sessionId);
    if (dir === null || !existsSync(dir)) return { usage, shares };
    const key = usageRecordLocation(projectDir, sessionId).key;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      try {
        const share = parseShare(readFileSync(join(dir, name), "utf-8"));
        if (!share || share.workflowKey !== key) continue;
        usage = mergeAggregates(usage, share.usage);
        shares.push(summaryOf(share));
      } catch {
        // An unreadable share is skipped; the others still count.
      }
    }
  } catch {
    // No shares readable: the sum stays what it was.
  }
  return { usage, shares };
}

export function readRunUsage(projectDir: string, sessionId?: string): UsageAggregate {
  return readRunShares(projectDir, sessionId).usage;
}
