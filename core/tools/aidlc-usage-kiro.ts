// Kiro's per-turn credits, folded into the usage ledger.
//
// Kiro writes what each turn cost, in credits, in its own chat record
// (kiroChatRecordPaths): a `usage_summary` row at the turn's end. Its format is
// undocumented, so a row with a missing or renamed field is skipped, never
// guessed at. Read only in Kiro's home; credits are never turned into USD.

import { openSync, readSync, closeSync, existsSync, readFileSync, fstatSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { kiroChatRecordPaths, kiroChatRecordSession } from "./aidlc-kiro-chat-record.ts";
import { configuredModelReader } from "./aidlc-model-policy.ts";
import {
  installedHarnessName,
  recordHookDrop,
  resolveWorkflowSelection,
  stateFilePathForSelection,
} from "./aidlc-lib.ts";
import type { WorkflowSelection } from "./aidlc-record-core.ts";
import {
  addCreditsToAggregate,
  configuredLookup,
  intentUsageKey,
  loadLedger,
  sessionUsageOutsideWorkflow,
  stageBucketKey,
  stageLeadAgent,
  usageStageFor,
  usageTrace,
  usageTrackingDisabled,
  withLedger,
  type KiroTurnOwner,
  type LedgerCursor,
  type UsageAggregate,
  type WorkflowUsage,
} from "./aidlc-usage.ts";
import { writeUsageShare } from "./aidlc-usage-share.ts";
import { writeRunReportSafely } from "./aidlc-run-report.ts";

const KIRO_DELEGATION_WRAPPER = "sub-agent";

// `models` are the distinct `reasoningModelId`s of the turn's own assistant
// rows, sorted; a sub-agent's `id` names its record under `sub-executions/`.
export type KiroTurnUsage = {
  turnId: string;
  credits: number;
  endedAt: string;
  models: string[];
  subAgents: { name: string; ms: number; id: string }[];
};

export type KiroUsageRead = {
  turns: KiroTurnUsage[];
  nextOffset: number;
  // The end of the last complete line read; pass it back as `seenTo`.
  readTo: number;
  // The end of the bytes looked at, a half-written last line included.
  examinedTo: number;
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
// turn whole and can still pair its sub-agents' start and complete rows. That
// re-read can meet a summary already emitted (another turn's, written after the
// open turn started), so a summary ending at or before `seenTo` is not emitted
// again.
export function readKiroUsage(path: string, fromOffset: number, seenTo = 0): KiroUsageRead {
  const start = Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0;
  const empty: KiroUsageRead = { turns: [], nextOffset: start, readTo: start, examinedTo: start, lastTurnStarted: null };
  const buf = readFrom(path, start);
  if (buf === null) return empty;
  const turns: KiroTurnUsage[] = [];
  let lastTurnStarted: string | null = null;
  let safeOffset = start;
  let openTurn: { turnId: string; lineStart: number } | null = null;
  let starts = new Map<string, { name: string; at: number }>();
  let done: { name: string; ms: number; id: string }[] = [];
  let models = new Set<string>();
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
        models = new Set();
      }
    } else if (type === "assistant") {
      const model = nonEmptyString(field(payload, "reasoningModelId"));
      const rowTurn = nonEmptyString(field(payload, "turnId"));
      if (model !== null && openTurn !== null && (rowTurn === null || rowTurn === openTurn.turnId)) models.add(model);
    } else if (type === "sub_agent_start") {
      const id = nonEmptyString(field(payload, "subSessionId"));
      const name = nonEmptyString(field(payload, "subAgentName"));
      // Kiro wraps each delegation in a generic `sub-agent` row around the
      // named sub-agent it runs; counting it would list every run twice.
      if (id !== null && name !== null && name !== KIRO_DELEGATION_WRAPPER && Number.isFinite(at)) {
        starts.set(id, { name, at });
      }
    } else if (type === "sub_agent_complete") {
      const id = nonEmptyString(field(payload, "subSessionId"));
      const begun = id === null ? undefined : starts.get(id);
      if (id !== null && begun !== undefined && Number.isFinite(at)) {
        done.push({ name: begun.name, ms: Math.max(0, at - begun.at), id });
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
        if (lineEnd > seenTo) {
          turns.push({ turnId, credits, endedAt, models: own ? [...models].sort() : [], subAgents: own ? done : [] });
        }
        if (own) {
          openTurn = null;
          starts = new Map();
          done = [];
          models = new Set();
        }
      }
    }
    if (openTurn === null) safeOffset = lineEnd;
  }
  return {
    turns,
    nextOffset: openTurn === null ? safeOffset : Math.max(safeOffset, openTurn.lineStart),
    readTo: start + lineStart,
    examinedTo: start + buf.length,
    lastTurnStarted,
  };
}

// The session's workflow selection, or null when it cannot be resolved (then
// nothing says the session left, and its usage folds as it always would).
function selectionFor(projectDir: string, sessionId: string): WorkflowSelection | null {
  try {
    return resolveWorkflowSelection(projectDir, { sessionId });
  } catch {
    return null;
  }
}

function outsideWorkflow(projectDir: string, selection: WorkflowSelection | null): boolean {
  try {
    return selection !== null && sessionUsageOutsideWorkflow(projectDir, selection);
  } catch {
    return false;
  }
}

// The stage the turn's usage is for, by the rule every producer shares, so a
// Kiro turn and a Claude turn in one stage share its bucket.
function currentStage(projectDir: string, selection: WorkflowSelection | null): string | null {
  if (selection === null) return null;
  try {
    const statePath = stateFilePathForSelection(projectDir, selection);
    if (!existsSync(statePath)) return null;
    return usageStageFor(projectDir, readFileSync(statePath, "utf-8"));
  } catch {
    return null;
  }
}

// Kiro reports one figure per turn, with no split by agent, so the turn is the
// stage lead's, or the conductor's outside a stage.
export function kiroAgentKey(stageSlug: string | null): string {
  return stageLeadAgent(stageSlug) ?? "conductor";
}

// The key a turn's credits are booked under: its one model, or every model it
// used as one key (sorted, joined with " + "), since Kiro gives one figure per
// turn and splitting it would be a guess. No model recorded gives null.
export function kiroModelKey(models: readonly string[]): string | null {
  const ids = [...new Set(models.filter((m) => m))].sort();
  return ids.length ? ids.join(" + ") : null;
}

// The models a sub-agent's own record names. Read once, when its turn is
// folded; an unreadable record names none.
export function kiroSubAgentModels(chatRecord: string, subSessionId: string): string[] {
  if (!/^[A-Za-z0-9_-]+$/.test(subSessionId)) return [];
  let text: string;
  try {
    text = readFileSync(join(dirname(chatRecord), "sub-executions", `${subSessionId}.jsonl`), "utf-8");
  } catch {
    return [];
  }
  const models = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes("reasoningModelId")) continue;
    try {
      const payload = field(JSON.parse(line), "payload");
      const model = field(payload, "type") === "assistant" ? nonEmptyString(field(payload, "reasoningModelId")) : null;
      if (model !== null) models.add(model);
    } catch {
      // A half-written line names nothing.
    }
  }
  return [...models].sort();
}

// The chat's session model as Kiro saved it beside the record (`auto` on an
// Auto chat), or null. Read only for an agent that inherits it.
export function kiroChatSessionModel(chatRecord: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(chatRecord), "session.json"), "utf-8")) as unknown;
    return nonEmptyString(field(parsed, "modelId"));
  } catch {
    return null;
  }
}

function kiroHarness(projectDir: string): "kiro" | "kiro-ide" {
  try {
    return installedHarnessName(projectDir) === "kiro-ide" ? "kiro-ide" : "kiro";
  } catch {
    return "kiro";
  }
}

function currentOwner(projectDir: string, sessionId: string, selection: WorkflowSelection | null): KiroTurnOwner {
  const slug = currentStage(projectDir, selection);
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

// A turn whose usage_summary never comes (Kiro stopped mid-turn) would keep its
// owner forever. Only the most recent owners are kept: far more turns than can
// end between two folds.
export const KIRO_OWNERS_KEPT = 50;

function pruneOwners(owners: Record<string, KiroTurnOwner>): Record<string, KiroTurnOwner> | undefined {
  const entries = Object.entries(owners);
  if (entries.length === 0) return undefined;
  if (entries.length <= KIRO_OWNERS_KEPT) return owners;
  // Stable sort: owners recorded in the same millisecond keep their order, and
  // one without a time (hand-edited) counts as oldest.
  const newest = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry[1].recordedAt ?? "").localeCompare(b.entry[1].recordedAt ?? "") || a.index - b.index)
    .slice(-KIRO_OWNERS_KEPT)
    .sort((a, b) => a.index - b.index);
  return Object.fromEntries(newest.map(({ entry }) => entry));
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
    const selection = selectionFor(projectDir, sessionId);
    if (outsideWorkflow(projectDir, selection)) return;
    let owner: KiroTurnOwner | null = null;
    withLedger(projectDir, (ledger) => {
      for (const path of paths) {
        const turn = readKiroUsage(path, ledger.cursors[path]?.byteOffset ?? 0).lastTurnStarted;
        if (turn === null) continue;
        owner ??= { ...currentOwner(projectDir, sessionId, selection), recordedAt: new Date().toISOString() };
        const cursor = cursorFor(ledger.cursors, path);
        const owners = { ...cursor.kiroOwners };
        // Re-recording a turn makes it the newest.
        delete owners[turn];
        owners[turn] = owner;
        cursor.kiroOwners = pruneOwners(owners);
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
    const selection = selectionFor(projectDir, sessionId);
    // Usage of a session outside the workflow is passed over, not held, so a
    // later join does not fold it, as skipTranscriptUsage does for Claude.
    const outside = outsideWorkflow(projectDir, selection);
    let folded = 0;
    let fallback: KiroTurnOwner | null = null;
    // Which Kiro runs is asked only when an agent's configured model is first needed.
    let readConfigured: ReturnType<typeof configuredModelReader> | undefined;
    const reader = (agent: string) => {
      readConfigured ??= configuredModelReader(projectDir, kiroHarness(projectDir));
      return readConfigured(agent);
    };
    withLedger(projectDir, (ledger) => {
      for (const path of paths) {
        const configured = configuredLookup(reader, () => kiroChatSessionModel(path));
        const cursor = cursorFor(ledger.cursors, path);
        const read = readKiroUsage(path, cursor.byteOffset ?? 0, cursor.kiroReadTo ?? 0);
        const owners = { ...cursor.kiroOwners };
        for (const turn of read.turns) {
          if (outside) {
            delete owners[turn.turnId];
            continue;
          }
          let owner: KiroTurnOwner | undefined = owners[turn.turnId];
          if (owner === undefined) {
            usageTrace("kiro-unowned-turn", { turnId: turn.turnId });
            fallback ??= currentOwner(projectDir, sessionId, selection);
            owner = fallback;
          }
          delete owners[turn.turnId];
          const workflow = ledger.workflows[owner.workflowKey] ?? emptyWorkflow();
          const session = workflow.sessions[sessionKey] ?? emptyAggregate();
          const model = kiroModelKey(turn.models);
          // Sub-agent activity is kept per stage visit only, so its records are
          // read only when the turn has one.
          const subAgents = owner.stageKey === null
            ? turn.subAgents
            : turn.subAgents.map((sub) => ({ ...sub, models: kiroSubAgentModels(path, sub.id) }));
          for (const agg of [ledger, workflow, session]) {
            addCreditsToAggregate(agg, owner.stageKey, owner.agentKey, turn.credits, subAgents, model, configured);
          }
          workflow.sessions[sessionKey] = session;
          ledger.workflows[owner.workflowKey] = workflow;
          folded += Number.isFinite(turn.credits) ? turn.credits : 0;
          cursor.lastUuid = turn.turnId;
          cursor.lastTimestamp = turn.endedAt;
        }
        cursor.byteOffset = read.nextOffset;
        if (read.readTo > read.nextOffset) cursor.kiroReadTo = read.readTo;
        else delete cursor.kiroReadTo;
        if (read.examinedTo > read.readTo) cursor.kiroSeenSize = read.examinedTo;
        else delete cursor.kiroSeenSize;
        const kept = pruneOwners(owners);
        if (kept) cursor.kiroOwners = kept;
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

// A chat Kiro is still running folds its own turns at its Stop and next
// prompt, with the owner its Stop records; folded from another chat first, a
// turn whose summary came before its Stop would go to whatever stage is
// current then. A chat Kiro stopped goes quiet, so only a record unwritten for
// this long is caught up from elsewhere. Kiro writes rows all through a turn,
// so a running chat stays well inside it.
export const KIRO_CHAT_QUIET_MS = 5 * 60_000;

// The chats the ledger already follows whose record grew past what was read,
// and is quiet unless it is the calling chat's: one stat per record, and a
// record with no new bytes is not read.
function trackedKiroSessionsWithNewBytes(projectDir: string, callingSession?: string): string[] {
  if (usageTrackingDisabled()) return [];
  const sessions = new Set<string>();
  const now = Date.now();
  for (const [path, cursor] of Object.entries(loadLedger(projectDir).cursors)) {
    const session = kiroChatRecordSession(path);
    if (session === null || sessions.has(session)) continue;
    let stat: { size: number; mtimeMs: number };
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.size <= Math.max(cursor.kiroSeenSize ?? 0, cursor.kiroReadTo ?? cursor.byteOffset ?? 0)) continue;
    // A time ahead of the clock (skew) counts as quiet, or the record would never be.
    const age = now - stat.mtimeMs;
    if (session !== callingSession && age >= 0 && age < KIRO_CHAT_QUIET_MS) continue;
    sessions.add(session);
  }
  return [...sessions];
}

// A chat Kiro stopped mid-turn writes its last usage_summary with no hook of
// it left to run, so that turn is caught up later, by foldKiroSession, from
// whichever chat or command comes next. An unowned turn books to the stage
// current then, which is the one it ran in: nothing ran after the stop.
export function foldTrackedKiroSessions(projectDir: string, callingSession?: string): number {
  try {
    let folded = 0;
    for (const session of trackedKiroSessionsWithNewBytes(projectDir, callingSession?.trim() || undefined)) {
      folded += foldKiroSession(projectDir, session);
    }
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

// The Kiro adapters' two moments. At the turn's end the turn gets its owner,
// then whatever credits are complete are folded. Kiro can write a turn's
// usage_summary after Stop has run, so the next message folds again before the
// new turn starts, and a chat stopped before that message is caught up at the
// next chat's start (kiroUsageAtSessionStart). Each mirrors the fold into the committed share. Kiro reads
// the adapter's stdout as hook output, so these print nothing and never throw.
// Returns the credits folded and whether the chat is in the workflow.
function kiroUsageAt(
  projectDir: string,
  sessionId: string | undefined,
  ownTurn: boolean,
): { folded: number; inWorkflow: boolean } {
  try {
    const session = sessionId?.trim();
    if (!session || usageTrackingDisabled()) return { folded: 0, inWorkflow: false };
    if (ownTurn) recordKiroTurnOwner(projectDir, session);
    const folded = foldKiroSession(projectDir, session);
    // A chat in the workflow leaves a share even when its turns cost nothing
    // on record (Kiro CLI's V2 engine), so the report can say why.
    const inWorkflow = !outsideWorkflow(projectDir, selectionFor(projectDir, session));
    writeUsageShare(projectDir, undefined, session, { evenIfEmpty: inWorkflow });
    return { folded, inWorkflow };
  } catch (e) {
    try {
      recordHookDrop(projectDir, "kiro-usage", dropReason(e));
    } catch {
      // Nothing left to report to.
    }
    return { folded: 0, inWorkflow: false };
  }
}

// The report follows the fold so a turn's credits reach it, and is written
// with usage tracking off too, without its cost columns. A chat outside the
// workflow (not joined, or left) does not rewrite the workflow's report.
export function kiroUsageAtStop(projectDir: string, sessionId: string | undefined): void {
  kiroUsageAt(projectDir, sessionId, true);
  try {
    const session = sessionId?.trim();
    if (!session || outsideWorkflow(projectDir, selectionFor(projectDir, session))) return;
    writeRunReportSafely(projectDir, session);
  } catch (e) {
    try {
      recordHookDrop(projectDir, "run-report", dropReason(e));
    } catch {
      // Nothing left to report to.
    }
  }
}

// A figure Kiro wrote after Stop is folded here, so the report Stop wrote
// would trail the ledger by that turn: it is written again, only then.
export function kiroUsageAtPrompt(projectDir: string, sessionId: string | undefined): void {
  const { folded, inWorkflow } = kiroUsageAt(projectDir, sessionId, false);
  const session = sessionId?.trim();
  if (session && folded > 0 && inWorkflow) writeRunReportSafely(projectDir, session);
}

// A chat's start catches up the chats before it, each as its next message
// would have (kiroUsageAtPrompt). Prints nothing and never throws.
export function kiroUsageAtSessionStart(projectDir: string, sessionId: string | undefined): void {
  try {
    for (const session of trackedKiroSessionsWithNewBytes(projectDir, sessionId?.trim() || undefined)) {
      kiroUsageAtPrompt(projectDir, session);
    }
  } catch (e) {
    try {
      recordHookDrop(projectDir, "kiro-usage", dropReason(e));
    } catch {
      // Nothing left to report to.
    }
  }
}
