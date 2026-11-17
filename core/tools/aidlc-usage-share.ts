// Committed per-clone usage shares.
//
// The usage ledger is gitignored and per machine, so a teammate's or a fresh
// clone's cost report would lose every other machine's history. Each machine
// therefore mirrors its slice of a run into <record>/usage/<clone-id>.json,
// and the report sums every share. A share holds only the workflow aggregate:
// session keys carry transcript paths and cursors carry byte offsets, and
// neither belongs in a committed file.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ensureCloneId, recordDir, recordHookDrop, writeFileAtomic } from "./aidlc-lib.ts";
import {
  intentUsageKey,
  loadLedger,
  usageTrackingDisabled,
  type StageBucket,
  type Totals,
  type UsageAggregate,
} from "./aidlc-usage.ts";

export type UsageShare = {
  schemaVersion: 1;
  workflowKey: string;
  usage: UsageAggregate;
};

export function usageShareDir(projectDir: string): string | null {
  const dir = recordDir(projectDir);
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

function isTotals(v: unknown): v is Totals {
  const t = v as Totals | null;
  return t !== null && typeof t === "object" && t.tokens !== null && typeof t.tokens === "object" &&
    typeof t.usd === "number" && typeof t.credits === "number";
}

function parseShare(text: string): UsageShare | null {
  try {
    const raw = JSON.parse(text) as Partial<UsageShare> | null;
    if (raw === null || typeof raw !== "object" || raw.schemaVersion !== 1) return null;
    if (typeof raw.workflowKey !== "string") return null;
    const u = raw.usage as UsageAggregate | undefined;
    if (!u || !isTotals(u.totals) || typeof u.byStage !== "object" || u.byStage === null ||
      typeof u.byModel !== "object" || typeof u.byAgent !== "object") return null;
    return raw as UsageShare;
  } catch {
    return null;
  }
}

export function writeUsageShare(
  projectDir: string,
  workflowKey?: string,
): "written" | "unchanged" | "kept-larger" | "skipped" {
  try {
    if (usageTrackingDisabled()) return "skipped";
    const dir = usageShareDir(projectDir);
    if (dir === null) return "skipped";
    const key = workflowKey ?? intentUsageKey(projectDir);
    const workflow = loadLedger(projectDir).workflows[key];
    if (!workflow) return "skipped";
    const { totals, byStage, byModel, byAgent } = workflow;
    const share: UsageShare = { schemaVersion: 1, workflowKey: key, usage: { totals, byStage, byModel, byAgent } };
    const path = join(dir, `${ensureCloneId(projectDir)}.json`);
    const bytes = serializeShare(share);
    if (existsSync(path)) {
      const existingText = readFileSync(path, "utf-8");
      if (existingText === bytes) return "unchanged";
      const existing = parseShare(existingText);
      if (existing) {
        const old = totalsNumbers(existing.usage.totals);
        const next = totalsNumbers(totals);
        if (next.some((n, i) => n < old[i])) {
          recordHookDrop(projectDir, "usage-share", "kept the larger existing share over a smaller ledger");
          return "kept-larger";
        }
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

export function readRunUsage(projectDir: string): UsageAggregate {
  let sum = emptyAggregate();
  try {
    const dir = usageShareDir(projectDir);
    if (dir === null || !existsSync(dir)) return sum;
    const key = intentUsageKey(projectDir);
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      try {
        const share = parseShare(readFileSync(join(dir, name), "utf-8"));
        if (share && share.workflowKey === key) sum = mergeAggregates(sum, share.usage);
      } catch {
        // An unreadable share is skipped; the others still count.
      }
    }
  } catch {
    // No shares readable: the sum stays what it was.
  }
  return sum;
}
