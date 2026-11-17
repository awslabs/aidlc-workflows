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

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ensureCloneId,
  installedHarnessName,
  installedKiroLayout,
  recordDir,
  recordHookDrop,
  writeFileAtomic,
} from "./aidlc-lib.ts";
import { typedHarnessHosts } from "./aidlc-runtime-paths.ts";
import {
  loadLedger,
  usageRecordLocation,
  usageTrackingDisabled,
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

// The host label of the harness this process runs under. Kiro CLI's V2 engine
// (the agent-v1 layout) records no credits, so it is named apart from the Kiro
// that does; the report says so only when such a share has none.
export function usageHarnessLabel(projectDir: string): string | null {
  const id = installedHarnessName(projectDir);
  if (id === null) return null;
  if (id === "kiro" || id === "kiro-ide") return installedKiroLayout(projectDir) === "agent-v1" ? KIRO_V2_LABEL : "Kiro";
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

function mergeBucket(a: StageBucket, b: StageBucket): StageBucket {
  const subAgents = { ...a.subAgents };
  for (const [k, v] of Object.entries(b.subAgents ?? {})) {
    const cur = subAgents[k];
    subAgents[k] = cur ? { runs: cur.runs + v.runs, ms: cur.ms + v.ms } : v;
  }
  const merged: StageBucket = {
    totals: addTotals(a.totals, b.totals),
    byModel: mergeTotalsMap(a.byModel, b.byModel),
    byAgent: mergeTotalsMap(a.byAgent, b.byAgent),
    subAgents,
  };
  if (a.migrated || b.migrated) merged.migrated = true;
  return merged;
}

export function mergeAggregates(a: UsageAggregate, b: UsageAggregate): UsageAggregate {
  const byStage: Record<string, StageBucket> = { ...a.byStage };
  for (const [k, v] of Object.entries(b.byStage)) byStage[k] = k in byStage ? mergeBucket(byStage[k], v) : v;
  return {
    totals: addTotals(a.totals, b.totals),
    byStage,
    byModel: mergeTotalsMap(a.byModel, b.byModel),
    byAgent: mergeTotalsMap(a.byAgent, b.byAgent),
  };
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

function isBucket(v: unknown): boolean {
  const b = v as StageBucket | null;
  return isObject(b) && isTotals(b.totals) && isTotalsMap(b.byModel) && isTotalsMap(b.byAgent) &&
    (b.subAgents === undefined || isObject(b.subAgents));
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
      !isTotalsMap(u.byModel) || !isTotalsMap(u.byAgent)) return null;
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
    const { totals, byStage, byModel, byAgent } = workflow ?? emptyAggregate();
    const path = join(dir, `${ensureCloneId(projectDir)}.json`);
    const existingText = existsSync(path) ? readFileSync(path, "utf-8") : null;
    const existing = existingText === null ? null : parseShare(existingText);
    const label = usageHarnessLabel(projectDir);
    const harnesses = [...new Set([...(harnessList(existing?.harnesses) ?? []), ...(label ? [label] : [])])].sort();
    const share: UsageShare = {
      schemaVersion: 1,
      workflowKey: key,
      ...(harnesses.length ? { harnesses } : {}),
      usage: { totals, byStage, byModel, byAgent },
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

// This clone's own share of the run, as committed, or null without one.
export function readOwnShare(
  projectDir: string,
  sessionId?: string,
): { cloneId: string; usage: UsageAggregate; summary: ShareSummary } | null {
  const dir = usageShareDir(projectDir, sessionId);
  if (dir === null) return null;
  const cloneId = ensureCloneId(projectDir);
  const path = join(dir, `${cloneId}.json`);
  if (!existsSync(path)) return null;
  const share = parseShare(readFileSync(path, "utf-8"));
  if (!share || share.workflowKey !== usageRecordLocation(projectDir, sessionId).key) return null;
  return { cloneId, usage: share.usage, summary: summaryOf(share) };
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
