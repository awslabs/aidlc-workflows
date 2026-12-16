// One writer at a time for a collaborator's contribution file (#929).
//
// A support agent writes `<stage dir>/contributions/<agent-slug>.md`, and the
// path comes from the agent's slug alone. So a second dispatch of the same
// agent for the same stage, sent while the first was still at work, lands on
// the first one's file and replaces it: the stage's evidence that each
// collaborator wrote its own work then holds another dispatch's bytes.
//
// The ledger names the dispatch that last wrote each contribution file (the
// host's per-dispatch agent id: Claude Code and Codex put it on every tool
// call a helper makes). Another dispatch may write that file only when the
// record shows it was sent after the writer finished: a SUBAGENT_COMPLETED row
// carrying the writer's Agent ID, then a SUBAGENT_DISPATCHED row for the agent
// after it. That is a mob round 2, or a retry once the first truly ended. A
// dispatch sent before the writer finished is a duplicate and is refused,
// whether the writer is still out or has since returned. A quit or a crash
// sends no completion for a helper, so the writer's chat ending, starting or
// resuming after its last write (a SESSION_ENDED, SESSION_STARTED or
// SESSION_RESUMED row naming that chat's session) also counts as its finish:
// no helper of that chat's earlier process is still at work
// (completeHelpersOfEarlierProcess in aidlc-session-start.ts reads it so too).
// Three cases let the write go because the record cannot order it: a writer
// with no finish on record and no write for SUBAGENT_INFLIGHT_TTL_MS (a
// dispatch that died), a host that records no dispatch of the agent at all,
// and a call with no agent id (the main chat's own), which is neither recorded
// nor refused.
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withAuditLock, writeFileAtomic } from "./aidlc-locks.ts";
import {
  attemptEventDefinitelyBefore,
  auditBlockField,
  type AuditShardEvent,
  sessionsDir,
  sortAttemptEvents,
} from "./aidlc-record-core.ts";
import { SUBAGENT_INFLIGHT_TTL_MS } from "./aidlc-subagent-inflight.ts";

/** `<projectDir>/aidlc/.aidlc-engine/sessions/contribution-writers.json`, beside the in-flight ledger. */
export function contributionClaimsPath(projectDir: string): string {
  return join(sessionsDir(projectDir), "contribution-writers.json");
}

export interface ContributionClaim {
  agentId: string;
  agentType: string;
  /** When this dispatch last wrote the file. */
  atMs: number;
  /** The session of the chat that sent this dispatch, when its call named one. */
  sessionId?: string;
}

type ClaimMap = Record<string, ContributionClaim>;

/** `path` with every link in its folders resolved; a file not written yet keeps its own name. */
export function canonicalPath(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(canonicalPath(parent), basename(full));
  }
}

/** Whether `file` is a contribution file in the record at `recordRoot`. */
export function isContributionFile(file: string, recordRoot: string): boolean {
  const target = canonicalPath(file);
  const rel = relative(canonicalPath(recordRoot), target);
  if (rel === "" || rel.split(sep)[0] === ".." || isAbsolute(rel)) return false;
  const name = basename(target);
  return basename(dirname(target)).toLowerCase() === "contributions" &&
    name.toLowerCase().endsWith(".md") && !name.startsWith(".") && rel.split(sep).length >= 3;
}

function readClaims(projectDir: string): ClaimMap {
  const path = contributionClaimsPath(projectDir);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ClaimMap = {};
    for (const [file, value] of Object.entries(parsed as Record<string, unknown>)) {
      const claim = value as Partial<ContributionClaim> | null;
      if (
        claim && typeof claim.agentId === "string" && claim.agentId !== "" &&
        typeof claim.agentType === "string" && typeof claim.atMs === "number" && Number.isFinite(claim.atMs)
      ) {
        out[file] = {
          agentId: claim.agentId,
          agentType: claim.agentType,
          atMs: claim.atMs,
          ...(typeof claim.sessionId === "string" && claim.sessionId !== "" ? { sessionId: claim.sessionId } : {}),
        };
      }
    }
    return out;
  } catch {
    // An unreadable ledger holds nothing: the next write starts it again.
    return {};
  }
}

function writeClaims(projectDir: string, claims: ClaimMap): void {
  const path = contributionClaimsPath(projectDir);
  if (Object.keys(claims).length === 0) {
    try {
      unlinkSync(path);
    } catch {
      // Already absent.
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(claims)}\n`);
}

const agentsNamed = (row: AuditShardEvent): string[] =>
  (auditBlockField(row.block, "Agent Type") ?? "").split(",").map((name) => name.trim().toLowerCase());

const CHAT_PROCESS_ROWS = new Set(["SESSION_ENDED", "SESSION_STARTED", "SESSION_RESUMED"]);

/**
 * Whether the chat that sent `holder` ended, started or resumed after the
 * holder last wrote: its helpers died with the earlier process. Rows carry
 * whole seconds, so a row in the second of the write does not count.
 */
function holderChatRestarted(holder: ContributionClaim, events: ReadonlyArray<AuditShardEvent>): boolean {
  if (!holder.sessionId) return false;
  return events.some((row) =>
    CHAT_PROCESS_ROWS.has(row.event) &&
    (auditBlockField(row.block, "Session") ?? "").trim() === holder.sessionId &&
    Date.parse(row.timestamp) > holder.atMs);
}

/**
 * Whether the record shows the dispatch now writing was sent after `holder`
 * finished, or cannot order the two (see the file's head).
 */
function holderLetGo(holder: ContributionClaim, agentType: string, events: ReadonlyArray<AuditShardEvent>, nowMs: number): boolean {
  if (holderChatRestarted(holder, events)) return true;
  const finishes = sortAttemptEvents(events.filter((row) =>
    row.event === "SUBAGENT_COMPLETED" && (auditBlockField(row.block, "Agent ID") ?? "").trim() === holder.agentId));
  const finish = finishes.at(-1);
  if (!finish) return nowMs - holder.atMs > SUBAGENT_INFLIGHT_TTL_MS;
  const agent = (agentType || holder.agentType).toLowerCase();
  const sent = events.filter((row) => row.event === "SUBAGENT_DISPATCHED" && agentsNamed(row).includes(agent));
  return sent.length === 0 || sent.some((row) => attemptEventDefinitelyBefore(finish, row));
}

/**
 * Record dispatch `agentId`, sent from the chat with session `sessionId`, as
 * the writer of contribution file `file`, read against the record's helper and
 * session rows `events`. Refused, naming the writer it
 * would replace, when another dispatch wrote the file and the record does not
 * show this one sent after that writer finished. Whether the writer had
 * finished is said too.
 */
export function claimContribution(
  projectDir: string,
  file: string,
  agentId: string,
  agentType: string,
  events: ReadonlyArray<AuditShardEvent>,
  nowMs = Date.now(),
  sessionId: string | null = null,
): { ok: true } | { ok: false; holder: ContributionClaim; finished: boolean } {
  const key = canonicalPath(file);
  return withAuditLock(projectDir, () => {
    // A file that is gone holds no one's work; its entry goes once it is old
    // enough that its own write cannot still be on the way.
    const claims = Object.fromEntries(Object.entries(readClaims(projectDir))
      .filter(([path, claim]) => existsSync(path) || nowMs - claim.atMs <= SUBAGENT_INFLIGHT_TTL_MS));
    const holder = claims[key];
    if (holder && holder.agentId !== agentId && existsSync(key) && !holderLetGo(holder, agentType, events, nowMs)) {
      const finished = events.some((row) =>
        row.event === "SUBAGENT_COMPLETED" && (auditBlockField(row.block, "Agent ID") ?? "").trim() === holder.agentId);
      return { ok: false as const, holder, finished };
    }
    claims[key] = { agentId, agentType, atMs: nowMs, ...(sessionId ? { sessionId } : {}) };
    writeClaims(projectDir, claims);
    return { ok: true as const };
  });
}
