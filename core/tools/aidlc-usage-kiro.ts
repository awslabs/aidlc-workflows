// Kiro's per-turn credits, folded into the usage ledger.
//
// Kiro writes what each turn cost, in credits, in its own chat record
// (kiroChatRecordPaths): a `usage_summary` row at the turn's end. Its format is
// undocumented, so a row with a missing or renamed field is skipped, never
// guessed at. Read only in Kiro's home; credits are never turned into USD.

import { openSync, readSync, closeSync, existsSync, readFileSync, fstatSync } from "node:fs";
import { kiroChatRecordPaths } from "./aidlc-kiro-chat-record.ts";
import {
  loadStageGraph,
  readActiveDirectiveMarker,
  recordHookDrop,
  resolveWorkflowSelection,
  stateFilePathForSelection,
} from "./aidlc-lib.ts";
import {
  addCreditsToAggregate,
  intentUsageKey,
  stageBucketKey,
  usageTrace,
  usageTrackingDisabled,
  withLedger,
  type KiroTurnOwner,
  type LedgerCursor,
  type UsageAggregate,
  type WorkflowUsage,
} from "./aidlc-usage.ts";

export type KiroTurnUsage = {
  turnId: string;
  credits: number;
  endedAt: string;
  subAgents: { name: string; ms: number }[];
};

export type KiroUsageRead = {
  turns: KiroTurnUsage[];
  nextOffset: number;
  lastTurnStarted: string | null;
};

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function readFrom(path: string, fromOffset: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (fromOffset >= size) return Buffer.alloc(0);
    const buf = Buffer.alloc(size - fromOffset);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, fromOffset + read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Nothing to undo.
      }
    }
  }
}

// Only complete lines are read. `nextOffset` never passes the turn_start of a
// turn whose usage_summary has not been read yet, so the next read sees that
// turn whole and can still pair its sub-agents' start and complete rows.
export function readKiroUsage(path: string, fromOffset: number): KiroUsageRead {
  const start = Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0;
  const empty: KiroUsageRead = { turns: [], nextOffset: start, lastTurnStarted: null };
  const buf = readFrom(path, start);
  if (buf === null) return empty;
  const turns: KiroTurnUsage[] = [];
  let lastTurnStarted: string | null = null;
  let safeOffset = start;
  let openTurn: { turnId: string; lineStart: number } | null = null;
  let starts = new Map<string, { name: string; at: number }>();
  let done: { name: string; ms: number }[] = [];
  let lineStart = 0;
  for (let nl = buf.indexOf(0x0a, lineStart); nl !== -1; nl = buf.indexOf(0x0a, lineStart)) {
    const line = buf.subarray(lineStart, nl).toString("utf-8");
    const thisLine = start + lineStart;
    lineStart = nl + 1;
    const lineEnd = start + lineStart;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      if (openTurn === null) safeOffset = lineEnd;
      continue;
    }
    const payload = field(row, "payload");
    const type = field(payload, "type");
    const at = Date.parse(String(field(row, "timestamp")));
    if (type === "turn_start") {
      const turnId = nonEmptyString(field(payload, "turnId"));
      if (turnId !== null) {
        lastTurnStarted = turnId;
        openTurn = { turnId, lineStart: thisLine };
        starts = new Map();
        done = [];
      }
    } else if (type === "sub_agent_start") {
      const id = nonEmptyString(field(payload, "subSessionId"));
      const name = nonEmptyString(field(payload, "subAgentName"));
      if (id !== null && name !== null && Number.isFinite(at)) starts.set(id, { name, at });
    } else if (type === "sub_agent_complete") {
      const id = nonEmptyString(field(payload, "subSessionId"));
      const begun = id === null ? undefined : starts.get(id);
      if (id !== null && begun !== undefined && Number.isFinite(at)) {
        done.push({ name: begun.name, ms: Math.max(0, at - begun.at) });
        starts.delete(id);
      }
    } else if (type === "usage_summary") {
      const turnId = nonEmptyString(field(payload, "turnId")) ?? openTurn?.turnId ?? null;
      const summaries = field(payload, "promptTurnSummaries");
      const endedAt = nonEmptyString(field(row, "timestamp"));
      if (turnId !== null && Array.isArray(summaries) && endedAt !== null) {
        let credits = 0;
        for (const s of summaries) {
          const usage = field(s, "usage");
          if (field(s, "unit") === "credit" && typeof usage === "number" && Number.isFinite(usage)) credits += usage;
        }
        const own = openTurn?.turnId === turnId;
        turns.push({ turnId, credits, endedAt, subAgents: own ? done : [] });
        if (own) {
          openTurn = null;
          starts = new Map();
          done = [];
        }
      }
    }
    if (openTurn === null) safeOffset = lineEnd;
  }
  return { turns, nextOffset: openTurn === null ? safeOffset : Math.max(safeOffset, openTurn.lineStart), lastTurnStarted };
}

// The Current Stage the Claude fold hook books to (aidlc-fold-usage.ts's
// currentStageSlug, with the active directive's stage first under unit-major),
// so a Kiro turn and a Claude turn in one stage share its bucket.
function currentStage(projectDir: string, sessionId: string): string | null {
  try {
    const selection = resolveWorkflowSelection(projectDir, { sessionId });
    const statePath = stateFilePathForSelection(projectDir, selection);
    if (!existsSync(statePath)) return null;
    const content = readFileSync(statePath, "utf-8");
    const fromDirective = readActiveDirectiveMarker(projectDir, content)?.stage;
    if (fromDirective) return fromDirective;
    const slug = (content.match(/Current Stage\*{0,2}:?\s*`?([^\n`]*)`?/)?.[1] ?? "").trim();
    return slug || null;
  } catch {
    return null;
  }
}

// Kiro reports one figure per turn, with no split by agent, so the turn is the
// stage lead's, or the conductor's outside a stage.
export function kiroAgentKey(stageSlug: string | null): string {
  if (!stageSlug) return "conductor";
  try {
    return loadStageGraph().find((s) => s.slug === stageSlug)?.lead_agent || "conductor";
  } catch {
    return "conductor";
  }
}

function currentOwner(projectDir: string, sessionId: string): KiroTurnOwner {
  const slug = currentStage(projectDir, sessionId);
  return {
    stageKey: stageBucketKey(projectDir, slug, sessionId),
    workflowKey: intentUsageKey(projectDir, sessionId),
    agentKey: kiroAgentKey(slug),
  };
}

function cursorFor(cursors: Record<string, LedgerCursor>, path: string): LedgerCursor {
  // Every cursor carries a numeric byteOffset: loadLedger rebuilds a ledger
  // holding one without.
  const cursor = cursors[path] ?? { lastUuid: "", lastTimestamp: "", byteOffset: 0 };
  cursor.byteOffset ??= 0;
  cursors[path] = cursor;
  return cursor;
}

function dropReason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Stop runs at the turn's end, so the stage current now is the one the turn
// ran in. Only a turn not yet folded gets an owner: the reader never moves the
// cursor past an unfolded turn's turn_start, so reading from it finds that turn.
export function recordKiroTurnOwner(projectDir: string, sessionId: string): void {
  try {
    if (usageTrackingDisabled()) return;
    const paths = kiroChatRecordPaths(sessionId);
    if (paths.length === 0) return;
    let owner: KiroTurnOwner | null = null;
    withLedger(projectDir, (ledger) => {
      for (const path of paths) {
        const turn = readKiroUsage(path, ledger.cursors[path]?.byteOffset ?? 0).lastTurnStarted;
        if (turn === null) continue;
        owner ??= currentOwner(projectDir, sessionId);
        const cursor = cursorFor(ledger.cursors, path);
        cursor.kiroOwners = { ...cursor.kiroOwners, [turn]: owner };
      }
    });
  } catch (e) {
    try {
      recordHookDrop(projectDir, "kiro-usage", dropReason(e));
    } catch {
      // Nothing left to report to.
    }
  }
}

function emptyWorkflow(): WorkflowUsage {
  return {
    totals: { tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }, usd: 0, credits: 0 },
    byStage: {},
    byModel: {},
    byAgent: {},
    sessions: {},
  };
}

function emptyAggregate(): UsageAggregate {
  const { sessions: _sessions, ...aggregate } = emptyWorkflow();
  return aggregate;
}

export function foldKiroSession(projectDir: string, sessionId: string): number {
  try {
    if (usageTrackingDisabled()) return 0;
    // Kiro CLI's V2 engine (~/.kiro/sessions/cli/<id>.json, read by
    // kiroFirstTurnFill) keeps no credit figure per turn, so its sessions fold nothing.
    const paths = kiroChatRecordPaths(sessionId);
    if (paths.length === 0) return 0;
    const sessionKey = `kiro:${sessionId}`;
    let folded = 0;
    let fallback: KiroTurnOwner | null = null;
    withLedger(projectDir, (ledger) => {
      for (const path of paths) {
        const cursor = cursorFor(ledger.cursors, path);
        const read = readKiroUsage(path, cursor.byteOffset ?? 0);
        const owners = { ...cursor.kiroOwners };
        for (const turn of read.turns) {
          let owner: KiroTurnOwner | undefined = owners[turn.turnId];
          if (owner === undefined) {
            usageTrace("kiro-unowned-turn", { turnId: turn.turnId });
            fallback ??= currentOwner(projectDir, sessionId);
            owner = fallback;
          }
          delete owners[turn.turnId];
          const workflow = ledger.workflows[owner.workflowKey] ?? emptyWorkflow();
          const session = workflow.sessions[sessionKey] ?? emptyAggregate();
          for (const agg of [ledger, workflow, session]) {
            addCreditsToAggregate(agg, owner.stageKey, owner.agentKey, turn.credits, turn.subAgents);
          }
          workflow.sessions[sessionKey] = session;
          ledger.workflows[owner.workflowKey] = workflow;
          folded += Number.isFinite(turn.credits) ? turn.credits : 0;
          cursor.lastUuid = turn.turnId;
          cursor.lastTimestamp = turn.endedAt;
        }
        cursor.byteOffset = read.nextOffset;
        if (Object.keys(owners).length > 0) cursor.kiroOwners = owners;
        else delete cursor.kiroOwners;
      }
    });
    return folded;
  } catch (e) {
    try {
      recordHookDrop(projectDir, "kiro-usage", dropReason(e));
    } catch {
      // Nothing left to report to.
    }
    return 0;
  }
}
