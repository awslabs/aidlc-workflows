// The audit and state core: where a piece of work's record lives (the record
// folder, the intent registry, the active intent, which work and which chat a
// command is for, the session bindings and the process ancestry behind them),
// the audit's shards, clone identity, rows and their order, and the state file
// with its fields, checkboxes, digest and write log. With them ride the helpers
// they use: the bolt and worktree names, the Unit scope stamp and isoTimestamp.
// aidlc-lib.ts re-exports the names it exported before, so its callers are
// unchanged, and it loads this module at start: nothing here may import
// aidlc-lib.ts.
import { scopeStampLanded } from "./aidlc-unit-landing.ts";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { ensureWorkspaceEngineFolder, runtimeHarnessDir, runtimeHarnessName, SPACE_NAME_REGEX, WORKSPACE_ENGINE_DIR, workspaceEngineFile, workspaceEnginePath } from "./aidlc-runtime-paths.ts";
import { validateUnitName } from "./aidlc-review-records.ts";
import { activeSpace, assertNoSymlinkInChainOrThrow, boundedGitMetadataText, DEFAULT_SPACE, ENGINE_DIR, engineDirFor, intentsDir, isPlainObject, isReadOnlyCommand, listIntentDirs, mainCheckoutOfWorktree, pinnedWork, readAppendOnlyFileNoFollowOrThrow, readRegularFileNoFollowOrThrow, refuseEngineObserverWrite, spaceHoldingTheWork, spaceRecordRoot, withWorkPinned, workspaceRoot, writeFileAtomic } from "./aidlc-locks.ts";
import { escapeRegex } from "./aidlc-markdown.ts";
import { gitCommonDirOf } from "./aidlc-git.ts";
import { jsoncDocumentValue, withoutBom } from "./aidlc-distribution.ts";
import { withAuditLock } from "./aidlc-locks.ts";

export type CheckboxState = "pending" | "in-progress" | "awaiting-approval" | "revising" | "completed" | "skipped";

export const CHECKBOX_MAP: Record<CheckboxState, string> = {
  pending: "[ ]",
  "in-progress": "[-]",
  "awaiting-approval": "[?]",
  revising: "[R]",
  completed: "[x]",
  skipped: "[S]",
};
export const ACTIVE_INTENT_POINTER = "active-intent";

export function canonicalPathKey(path: string): string {
  const resolved = resolvePath(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

// The record the per-user `active-intent` cursor names, when it names a real
// record — never the lone-record fallback. The cursor is gitignored and written
// only by intent create and switch on this machine, so unlike a lone committed
// record it is local evidence of a choice. A git worktree with no cursor of its
// own reads its main checkout's, as activeSpace does, when it names a record
// this checkout has; an empty one of its own (an archive there leaves it) names none.
export function readActiveIntentCursor(projectDir: string, space?: string): string | null {
  const sp = space ?? activeSpace(projectDir);
  const dir = intentsDir(projectDir, sp);
  let raw: string;
  try {
    raw = readFileSync(join(dir, ACTIVE_INTENT_POINTER), "utf-8").trim();
  } catch {
    const main = mainCheckoutOfWorktree(projectDir);
    if (main === null) return null;
    // A swarm Unit's worktree has no cursor of its own; the main checkout's can
    // be moved to other work, or removed, by another chat while the Unit is
    // built (#1274), so the Unit's own work comes first.
    const unit = swarmUnitWorktreeRecord(projectDir, main, sp);
    try {
      raw = unit ?? readFileSync(join(intentsDir(main, sp), ACTIVE_INTENT_POINTER), "utf-8").trim();
    } catch {
      return null;
    }
  }
  if (raw.length > 0 && existsSync(join(dir, raw, "aidlc-state.md"))) return raw;
  return null;
}

// The record a swarm Unit's worktree was made for, read from the worktree
// metadata `aidlc worktree create` wrote, when it names a record in `space`
// and this folder is the Bolt worktree it names under `main`. Anything else,
// an unreadable file included, is null: the caller falls back to the main
// checkout's cursor. delegatedWorktreeIntent owns the full provenance check.
function swarmUnitWorktreeRecord(projectDir: string, main: string, space: string): string | null {
  const text = boundedGitMetadataText(join(projectDir, ".aidlc", "worktree-meta.json"), 64 * 1024);
  if (text === null) return null;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(meta) || typeof meta.swarmUnit !== "string" || typeof meta.boltSlug !== "string" ||
    typeof meta.intentRecord !== "string") return null;
  const prefix = `aidlc/spaces/${space}/intents/`;
  const name = meta.intentRecord.startsWith(prefix) ? meta.intentRecord.slice(prefix.length) : "";
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) return null;
  const expected = typeof meta.intentId8 === "string" && BOLT_INTENT_ID8_REGEX.test(meta.intentId8)
    ? worktreePath(main, meta.intentId8, meta.boltSlug)
    : meta.intentId8 === undefined ? legacyWorktreePath(main, meta.boltSlug) : null;
  return expected !== null && canonicalPathKey(expected) === canonicalPathKey(projectDir) ? name : null;
}

// The active intent's RECORD directory NAME (`<slug>-<id8>`) for a space, or
// null when no record resolves (→ the path helpers resolve the bare space record
// root). Precedence: explicit > active-intent cursor (if it names a real record)
// > lone intent. Returns null rather than throwing on ambiguity so the path
// helpers stay total; the verb/handler layer (P4) owns the error/prompt for the
// >1-intent-no-cursor case.
export function activeIntent(
  projectDir: string,
  space?: string,
  explicit?: string,
): string | null {
  const sp = space ?? activeSpace(projectDir);
  if (explicit) return explicit;
  const pinned = pinnedWork();
  if (pinned !== null && pinned.space === sp) return pinned.intent;
  // Cursor: a real record the pointer names.
  const cursor = readActiveIntentCursor(projectDir, sp);
  if (cursor !== null) return cursor;
  // Archived records never resolve implicitly: a space whose only record was
  // archived reads as "no active intent" (creation is correct), not as that
  // retired record silently coming back. An explicit cursor naming an archived
  // record still resolves above, so the engine can explain it instead of
  // guessing. The registry is read ONCE and matched in memory: this is the
  // hot path of intent resolution, and an unregistered (orphan) record has no
  // status, so it stays live work.
  const registry = readIntentRegistry(projectDir, sp);
  const records = listIntentDirs(projectDir, sp).filter((dirName) => {
    const row = registry.find((entry) => recordDirMatches(entry, dirName));
    return row === undefined || !isArchivedIntent(row);
  });
  if (records.length === 1) return records[0];
  // 0 records → null (bare space root); >1 with no cursor → null (the handler
  // layer prompts; a path helper cannot guess which intent the caller meant).
  return null;
}

// The absolute RECORD directory for an intent:
// `aidlc/spaces/<space>/intents/<slug>-<id8>/`. Returns null when no intent
// resolves, signalling the bare-space-root resolution in the path helpers.
export function resolveRecordDir(
  projectDir: string,
  intent?: string,
  space?: string,
  bind?: boolean,
): { dir: string | null; space: string } {
  const selection = resolveWorkflowSelection(projectDir, { space, intent, ...(bind === undefined ? {} : { bind }) });
  return {
    dir:
      selection.intent === null
        ? null
        : join(intentsDir(projectDir, selection.space), selection.intent),
    space: selection.space,
  };
}

// The record-tree ROOT for a project: the per-intent record dir when an intent
// resolves, else the bare space record root (aidlc/spaces/<sp>/intents/). Every
// family helper below joins under this so the whole tree moves with the intent in
// lockstep. Stays total (never throws) so the hooks that call the family at
// module top on a pre-creation shell don't crash.
export function docsRoot(projectDir: string, intent?: string, space?: string): string {
  const resolved = resolveRecordDir(projectDir, intent, space);
  return resolved.dir ?? spaceRecordRoot(projectDir, resolved.space);
}

// Contribution-file evidence is owed only by the contribution-producing
// topologies (subagent hub-and-spoke, mob mesh) AND only when the stage
// actually has collaborators this run. Callers pass a node whose
// `support_agents` is already the effective list (collaborators switch
// applied), so an empty list, a lead-only run, owes nothing. Equivalent to
// the historical "mob always, subagent-with-supports" form for the authored
// graph (every authored mob has supports), but correct when the switch empties
// the list. Pipeline owes link receipts, not contribution files, so it is out.
export function requiresEnsembleEvidence(node: { mode?: string; support_agents?: readonly string[] }): boolean {
  return (node.mode === "mob" || node.mode === "subagent") &&
    (node.support_agents ?? []).length > 0;
}

// Where a stage's collaborators each write their note, `<agent>.md`.
export function collaboratorNotesDir(recordDir: string, phase: string, slug: string): string {
  return join(recordDir, phase, slug, "contributions");
}

export function collaboratorNotePath(notesDir: string, agent: string): string {
  return join(notesDir, `${agent}.md`);
}

// At an open gate only (supportAgentsAtOpenGate): the gate of a stage that owes
// notes opened with one of every declared collaborator or, for a lead that worked
// alone, with none. With some of them there this cannot say, and answers no.
export function notesSayLeadAlone(
  projectDir: string,
  stage: { slug: string; phase?: string; mode?: string; support_agents?: readonly string[] },
): boolean {
  if (!stage.phase || !requiresEnsembleEvidence(stage)) return false;
  const notes = collaboratorNotesDir(docsRoot(projectDir), stage.phase, stage.slug);
  return !(stage.support_agents ?? []).some((agent) => existsSync(collaboratorNotePath(notes, agent)));
}

// All record-local framework state lives here. Review audit references retain
// their exact legacy paths; sensors, hook health, and summary authorizations
// have read-only directory fallbacks, and source-review snapshots fall back per
// file (sourceSnapshotReadPath). Everything else is
// transient or derived and is rebuilt at the new path without a fallback.
// These helpers never create directories.
export function engineDir(projectDir: string, intent?: string, space?: string): string {
  return engineDirFor(docsRoot(projectDir, intent, space));
}

export function humanTurnMarkerPath(projectDir: string, intent?: string, space?: string): string {
  return join(engineDir(projectDir, intent, space), "human-turn");
}

// Relative record-dir prefix for the engine's agent-consumed artifact/diary
// paths: `aidlc/spaces/<space>/intents/<slug>-<id8>` with forward slashes
// regardless of host OS (portable across worktrees). Returns null → the engine
// resolvers resolve the bare space-relative record prefix
// (relativeSpaceRecordPrefix). The space + intent come from the active cursors
// unless passed explicitly; the engine threads the active intent's record-dir
// name in (it knows projectDir but the resolvers themselves take no projectDir —
// see aidlc-orchestrate.ts).
export function relativeRecordDir(
  projectDir: string,
  intent?: string,
  space?: string,
): string | null {
  const selection = resolveWorkflowSelection(projectDir, { space, intent });
  const sp = selection.space;
  const slug = selection.intent;
  if (slug === null) return null;
  return `aidlc/spaces/${sp}/intents/${slug}`;
}

// The id8 disambiguator: trailing 8 hex chars of the uuid (digits only, dashes
// stripped). Used in the `<slug>-<id8>` dir name.
export function idSuffix(uuid: string, length = 8): string {
  const hex = uuid.replace(/-/g, "");
  return hex.slice(-length);
}
//
// SPIKE (date-prefix). The record dir name leads with a compact UTC date so the
// records sort CHRONOLOGICALLY in any file browser / `ls` (the time token is a
// PREFIX, where lexicographic sort = creation order — a suffix would sort by the
// label). The label is a SHORT human slug (cap 24, vs the old 48) — the
// orchestrator is expected to pass a 2-3 word essence ("simple calc"), not the
// full request sentence. Uniqueness within the space is the caller's collision
// loop (a -N counter), NOT this name: the canonical, collision-proof id stays the
// UUIDv7 in the registry row, and the row now stores this dirName verbatim (so the
// readers never reconstruct it from slug+uuid).

// The human-readable LABEL for a record dir name, for display/orphan rows when
// no registry row supplies a slug. SPIKE (date-prefix): strip a leading `YYMMDD-`
// date prefix; else strip a legacy trailing `-<hex>` id8. Falls back to the whole
// name if neither shape matches.
export function displaySlugFromDirName(dirName: string): string {
  const dated = /^\d{6}-(.+)$/.exec(dirName);
  if (dated) return dated[1];
  return dirName.replace(/-[0-9a-f]+$/, "");
}

// Append an intent to the space's intents.json registry (creating it if absent).
// MUST be called under the WORKSPACE lock bucket (invariant 2) — the registry is
// shared workspace-level truth. Each row: {uuid, slug, scope, repos, status}.
export interface IntentRegistryEntry {
  uuid: string;
  slug: string;
  // The on-disk record dir name. SPIKE (date-prefix): stored verbatim at creation so
  // readers join a row to its dir DIRECTLY, never reconstructing it from slug+uuid
  // (the date-prefixed name `<YYMMDD>-<label>` is not derivable from {slug,uuid}).
  // Optional for back-compat: pre-spike rows (and hand-written fixtures) omit it,
  // and recordDirMatches() falls back to the legacy `<slug>-<id8>` hex match.
  dirName?: string;
  scope?: string;
  repos?: string[];
  // The person named this repo set (`--repos` at creation, or `intent
  // set-repos`); absent for a set found on disk. Read by intentReposNamed.
  repos_named?: true;
  status: string;
  // The engine question whose answer started this intent, so a repeated
  // answer finds the work it already started instead of creating it twice.
  request?: string;
}

// Does record dir `dirName` belong to registry row `entry`? The single shared
// join rule for every row→dir matcher (listIntents/updateIntentStatus/intentRepos).
// SPIKE (date-prefix): prefer the stored `entry.dirName` (exact match); fall back
// to the legacy `<slug>-<id8>` shape (slug prefix + trailing hex that is a prefix
// of the uuid's id-suffix) so pre-spike rows and fixtures still resolve.
export function recordDirMatches(entry: IntentRegistryEntry, dirName: string): boolean {
  if (entry.dirName) return entry.dirName === dirName;
  if (!dirName.startsWith(`${entry.slug}-`)) return false;
  const suffix = dirName.slice(entry.slug.length + 1);
  return /^[0-9a-f]+$/.test(suffix) && idSuffix(entry.uuid, suffix.length) === suffix;
}

// The intent status lifecycle is a registry-row field. Creation writes
// `in-flight`; workflow completion flips it to `complete`; `intent archive`
// flips an in-flight or complete row to `archived` and `intent unarchive`
// restores the one it had. `archived` is the only status a human moves a row
// INTO and back OUT of, so it gets a named constant and predicate; the other
// two stay the literals the creation and completion paths already write.
export const ARCHIVED_INTENT_STATUS = "archived";

export function isArchivedIntent(entry: { status: string }): boolean {
  return entry.status.trim().toLowerCase() === ARCHIVED_INTENT_STATUS;
}

export function intentsRegistryPath(projectDir: string, space?: string): string {
  return join(intentsDir(projectDir, space), "intents.json");
}

// Git's conflict markers. No line of JSON starts with one, so in intents.json
// they split the text into its two sides exactly.
export const CONFLICT_START = /^<{7}/m;

// One side of a file git left conflicted: the lines outside every conflict plus
// that side's own lines (a diff3 or zdiff3 base section belongs to neither).
export function conflictSide(text: string, side: "ours" | "theirs"): string {
  const kept: string[] = [];
  let zone: "both" | "ours" | "base" | "theirs" = "both";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("<<<<<<<")) zone = "ours";
    else if (zone !== "both" && line.startsWith("|||||||")) zone = "base";
    else if (zone !== "both" && line.startsWith("=======")) zone = "theirs";
    else if (zone !== "both" && line.startsWith(">>>>>>>")) zone = "both";
    else if (zone === "both" || zone === side) kept.push(line);
  }
  return kept.join("\n");
}

// The list as the person's editor may leave it: a trailing comma, a comment or
// a BOM does not hide its rows. Anything else after the list makes it unreadable,
// never read as its first part.
export function registryList(text: string): IntentRegistryEntry[] | null {
  const parsed = jsoncDocumentValue(withoutBom(text));
  return Array.isArray(parsed) ? (parsed as IntentRegistryEntry[]) : null;
}

// The `aidlc/spaces` root — the parent of every space dir. Sole helper so the
// "what spaces exist?" scan and the intent-record scan agree on one location.
export function spacesRoot(projectDir: string): string {
  return join(workspaceRoot(projectDir), "spaces");
}

// Read a space's intents.json registry as a typed list. Returns [] when the
// file is absent or nothing can read it. A file git left conflicted (two clones
// started work in one space) reads as every row of both sides, once per uuid. The
// canonical "what intents exist" record for humans/ordering/status — the cheap
// on-disk listIntentDirs() scan is the path-resolver's record-presence signal,
// but the registry carries the uuid/status/scope/repos a human or the --json
// consumer needs. A Unit's build keeps its row in its own record folder, and
// is listed here with the rest.
export function readIntentRegistry(projectDir: string, space?: string): IntentRegistryEntry[] {
  const listed = readListedIntents(projectDir, space);
  return [...listed, ...recordKeptEntries(projectDir, listed, space)];
}

export function readListedIntents(projectDir: string, space?: string): IntentRegistryEntry[] {
  let text: string;
  try {
    text = readFileSync(intentsRegistryPath(projectDir, space), "utf-8");
  } catch {
    return [];
  }
  const whole = registryList(text);
  if (whole !== null) return whole;
  if (!CONFLICT_START.test(text)) return [];
  // ponytail: a row both sides changed keeps the first side's copy (every row
  // is still kept); a side that is not JSON (a hand edit) adds nothing.
  const rows: IntentRegistryEntry[] = [];
  const seen = new Set<string>();
  for (const side of ["ours", "theirs"] as const) {
    for (const entry of registryList(conflictSide(text, side)) ?? []) {
      const key = typeof entry?.uuid === "string" ? entry.uuid : JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(entry);
    }
  }
  return rows;
}

// --- A build's registry row, kept in its own record folder --------------------
//
// Two builds started at once in one space then share no file, so the clones
// they were started in never conflict on a pull. readIntentRegistry lists these
// rows with the space's own; writeIntentRegistry writes them back here.
export const RECORD_ENTRY_FILE = "aidlc-intent.json";

function recordEntryPath(projectDir: string, space: string | undefined, dirName: string): string {
  return join(intentsDir(projectDir, space), dirName, RECORD_ENTRY_FILE);
}

// The rows kept in record folders that intents.json does not list.
export function recordKeptEntries(
  projectDir: string,
  listed: readonly IntentRegistryEntry[],
  space?: string,
): IntentRegistryEntry[] {
  const kept: IntentRegistryEntry[] = [];
  for (const dirName of listIntentDirs(projectDir, space)) {
    if (listed.some((row) => row.dirName === dirName)) continue;
    let text: string;
    try {
      text = readFileSync(recordEntryPath(projectDir, space, dirName), "utf-8");
    } catch {
      continue;
    }
    try {
      const entry = JSON.parse(text) as IntentRegistryEntry;
      if (typeof entry?.uuid !== "string" || listed.some((row) => row.uuid === entry.uuid)) continue;
      kept.push({ ...entry, dirName });
    } catch {
      // A hand-broken file lists nothing; the folder still shows as a record.
    }
  }
  return kept;
}

export function keepIntentEntryInRecord(projectDir: string, entry: IntentRegistryEntry, space?: string): void {
  if (!entry.dirName) throw new Error("A row kept in its record folder needs the folder's name.");
  writeRowIfChanged(recordEntryPath(projectDir, space, entry.dirName), entry);
}

// The rows for the space's own intents.json: a row its record folder keeps is
// written back there instead.
export function keepRecordKeptEntries(
  projectDir: string,
  all: readonly IntentRegistryEntry[],
  space?: string,
): IntentRegistryEntry[] {
  return all.filter((entry) => {
    if (!entry.dirName || !existsSync(recordEntryPath(projectDir, space, entry.dirName))) return true;
    writeRowIfChanged(recordEntryPath(projectDir, space, entry.dirName), entry);
    return false;
  });
}

function writeRowIfChanged(path: string, entry: IntentRegistryEntry): void {
  writeTextIfChanged(path, `${JSON.stringify(entry, null, 2)}\n`);
}

// The record's text, written unless the file already holds it: a row or a
// list Git checked out with CRLF (Git for Windows) is the same text. The one
// comparison a record's own row and the shared list of work read.
export function writeTextIfChanged(path: string, text: string): void {
  try {
    if (readFileSync(path, "utf-8").replaceAll("\r\n", "\n") === text) return;
  } catch {
    // A new file.
  }
  writeFileAtomic(path, text);
}

// --- The deterministic query layer: "what exists" (one source, two modes) ----
//
// listSpaces()/listIntents() are the single shared readers the verb handlers,
// the auto-create gate, the resume-rebind, and the statusline all call (P4
// query-layer box). Pure reads - they never mutate. A space exists iff its dir
// is present under aidlc/spaces/; an intent's authoritative row is the
// registry, joined with the on-disk record presence.

export interface SpaceInfo {
  name: string;
  active: boolean;
}

// Enumerate the spaces (dir names under aidlc/spaces/), sorted, each flagged
// active per the active-space cursor. "default" is always reported even when no
// spaces dir exists yet (the resolver treats it as always-valid - activeSpace()
// returns it), so the listing never claims zero spaces on a fresh shell.
export function listSpaces(projectDir: string, activeOverride?: string): SpaceInfo[] {
  const active = activeOverride ?? activeSpace(projectDir);
  const names = new Set<string>([DEFAULT_SPACE]);
  try {
    for (const name of readdirSync(spacesRoot(projectDir))) {
      if (statSync(join(spacesRoot(projectDir), name)).isDirectory()) names.add(name);
    }
  } catch {
    // no spaces dir -> just the always-present default
  }
  return [...names].sort().map((name) => ({ name, active: name === active }));
}

export interface IntentInfo {
  uuid: string;
  slug: string;
  status: string;
  scope?: string;
  repos?: string[];
  dirName: string | null; // the on-disk <slug>-<id8> record dir, or null if registry-only
  active: boolean;
}

export function listIntents(
  projectDir: string,
  space?: string,
  activeIntentOverride?: string | null,
): IntentInfo[] {
  const sp = space ?? activeSpace(projectDir);
  const registry = readIntentRegistry(projectDir, sp);
  const dirs = listIntentDirs(projectDir, sp);
  // activeIntent() returns the record DIR NAME of the active intent (or null).
  const activeDir =
    activeIntentOverride === undefined
      ? activeIntent(projectDir, sp)
      : activeIntentOverride;
  const claimedDirs = new Set<string>();
  const infos: IntentInfo[] = registry.map((entry) => {
    // Match the row to its record dir via the shared join rule (stored dirName,
    // else the legacy `<slug>-<id8>` shape).
    const dirName = dirs.find((d) => recordDirMatches(entry, d)) ?? null;
    if (dirName) claimedDirs.add(dirName);
    return {
      uuid: entry.uuid,
      slug: entry.slug,
      status: entry.status,
      scope: entry.scope,
      repos: entry.repos,
      dirName,
      active: dirName !== null && dirName === activeDir,
    };
  });
  // On-disk records with no registry row (orphans) — surface them too.
  for (const d of dirs) {
    if (claimedDirs.has(d)) continue;
    infos.push({
      uuid: "",
      slug: displaySlugFromDirName(d),
      status: "unknown",
      dirName: d,
      active: d === activeDir,
    });
  }
  return infos;
}

// The one other space whose work `target` names, by record dir or slug, when
// `space` has no such work: what `intent <name>` switches to from a chat in
// another space. Null when `space` has it, and with none or several others.
export function otherSpaceWithWork(projectDir: string, target: string, space: string): string | null {
  const has = (name: string): boolean =>
    listIntents(projectDir, name, null).some((intent) => intent.dirName !== null && (intent.dirName === target || intent.slug === target));
  if (has(space)) return null;
  const others = listSpaces(projectDir).filter(({ name }) => name !== space && has(name));
  return others.length === 1 ? others[0].name : null;
}
//
// A conversation (one Claude Code `session_id`) works ONE intent at a time, but
// the active-intent CURSOR is per-user, durable, and shared across sessions — so
// resuming an A-chat after the cursor moved to B would otherwise silently inject
// B's context (the central multi-space hazard, vision §3). The fix is a tiny
// per-user, machine-local map: at session START stamp the working intent's UUID
// keyed by session_id; on RESUME, compare the stamped UUID to the live cursor
// and OFFER a rebind on mismatch. The map lives at `aidlc/.aidlc-engine/sessions/`
// (kept out of git by the engine folder's own .gitignore): it is per-user
// runtime state, never shared truth. The intent record itself is the durable,
// harness-neutral artifact; the session merely enriches the cursor on resume.
//
// The per-chat runtime scratch dir. Exported because aidlc-usage.ts writes the
// usage ledger and the persisted-transcript-path pointers here, and the
// statusline/state consumers read the ledger back.
export const SESSIONS_DIR = "sessions";

export function sessionsDir(projectDir: string): string {
  return workspaceEnginePath(projectDir, SESSIONS_DIR);
}

// The per-session record file: `aidlc/.aidlc-engine/sessions/<session-id>`. Session
// ids must already match the canonical safe shape; normalization-changing
// values are rejected so distinct raw identities cannot alias one record.
function safeSessionId(sessionId: string): string {
  const safe = sessionId
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 180);
  if (!safe || safe === "." || safe === "..") return "";
  return safe;
}

export function validSessionId(sessionId: string | undefined): string | null {
  const raw = sessionId ?? "";
  return raw && safeSessionId(raw) === raw ? raw : null;
}

export class SessionResolutionConflictError extends Error {
  constructor(
    readonly overrideSessionId: string,
    readonly ancestrySessionId: string,
  ) {
    super(
      `Session override "${overrideSessionId}" conflicts with the owning conversation ` +
        `"${ancestrySessionId}". Work from the owning conversation, or rebind this ` +
        "session with the intent/space switch verbs.",
    );
    this.name = "SessionResolutionConflictError";
  }
}

// The per-session record file: `aidlc/.aidlc-engine/sessions/<session-id>`. The
// session id is normalised to the slug shape so a host-supplied id can never
// escape the sessions dir (path traversal / separators); an empty id yields "".
export function sessionRecordPath(projectDir: string, sessionId: string): string {
  const valid = validSessionId(sessionId);
  if (!valid) return "";
  return join(sessionsDir(projectDir), valid);
}

// How a binding's intent was chosen. Recorded so that a binding minted from the
// lone-record fallback is not later read as the conversation having joined.
export const SESSION_BINDING_SOURCES = [
  "create", // intent create bound its creating session
  "observed-create", // PostToolUse saw a creation response (trusted only with the cursor)
  "migration", // flat-layout migration moved this session's workflow
  "switch", // `intent <slug>` named the record
  "archive", // the bound record was archived or deleted (intent null)
  "space-switch-cursor", // `space <name>`; the target space's cursor named the record
  "space-switch-lone", // `space <name>`; only the lone-record rule named it
  "space-switch-none", // `space <name>`; no record resolved
  "worktree", // a validated delegated or local worktree names the record (re-checked each time)
  "unit-claim", // a Unit claimed on this machine names the record (re-checked each time)
  "cursor", // SessionStart followed this machine's cursor (where commands name their chat, a step there since)
  "cursor-followed", // SessionStart followed this machine's cursor; no AI-DLC step on that work yet
  "stamp", // on resume, the session's own UUID stamp named the record
  "unjoined", // the selection came only from the lone-record rule
  "none", // nothing resolved
] as const;
export type SessionBindingSource = (typeof SESSION_BINDING_SOURCES)[number];

// Sources that record a choice. Worktree and Unit-claim joins rest on evidence
// that can go away, so the classifier re-checks that evidence instead. A stamp
// counts because only a joined session is stamped: writers that bind without a
// choice clear it. A chat that followed the cursor is on that work as before;
// only the work's fences wait for its first step there (chatAwaitsFirstStep).
export const TRUSTED_BINDING_SOURCES: ReadonlySet<SessionBindingSource> = new Set([
  "create", "migration", "switch", "space-switch-cursor", "cursor", "cursor-followed", "stamp",
]);

export interface SessionBinding {
  space: string;
  intent: string | null;
  boundAt: string;
  // Absent on bindings written before sources were recorded.
  source?: SessionBindingSource;
}

export const SESSION_BINDING_SUFFIX = ".binding.json";

function sessionBindingPath(projectDir: string, sessionId: string): string {
  const recordPath = sessionRecordPath(projectDir, sessionId);
  return recordPath ? `${recordPath}${SESSION_BINDING_SUFFIX}` : "";
}

// A record directory a session can select and keep: one path segment on this
// platform, without control characters, and without surrounding spaces the
// cursor file would trim away. The picker, the intent switch and the binding
// all use this one rule; text a model reads uses isSafeIntentRecordName.
export function isBindableIntentRecordName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return false;
  if (value === "." || value === ".." || value.includes("/")) return false;
  if (process.platform === "win32" && value.includes("\\")) return false;
  // No control character: C0, DEL, or C1.
  return [...value].every((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f);
  });
}

// Read a session's pinned workflow selection. Malformed, unsafe, or stale
// records degrade to no binding so cursor behavior remains the fallback.
export function readSessionBinding(projectDir: string, sessionId: string): SessionBinding | null {
  const path = sessionBindingPath(projectDir, sessionId);
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<SessionBinding>;
    if (
      typeof candidate.space !== "string" ||
      !SPACE_NAME_REGEX.test(candidate.space) ||
      (candidate.intent !== null &&
        (typeof candidate.intent !== "string" || !isBindableIntentRecordName(candidate.intent))) ||
      typeof candidate.boundAt !== "string" ||
      candidate.boundAt.length === 0
    ) {
      return null;
    }
    if (
      candidate.intent !== null &&
      !existsSync(join(intentsDir(projectDir, candidate.space), candidate.intent, "aidlc-state.md"))
    ) {
      return null;
    }
    const binding: SessionBinding = {
      space: candidate.space,
      intent: candidate.intent,
      boundAt: candidate.boundAt,
    };
    // An unrecognised source reads as absent, like a binding written before sources.
    if ((SESSION_BINDING_SOURCES as readonly unknown[]).includes(candidate.source)) {
      binding.source = candidate.source;
    }
    return binding;
  } catch {
    return null;
  }
}

// Pin a session to one space and optional intent record. This is machine-local
// runtime state, so any write failure silently falls back to shared cursors.
export function writeSessionBinding(
  projectDir: string,
  sessionId: string,
  space: string,
  intent: string | null,
  source?: SessionBindingSource,
): void {
  const path = sessionBindingPath(projectDir, sessionId);
  if (
    !path ||
    !SPACE_NAME_REGEX.test(space) ||
    (intent !== null && !isBindableIntentRecordName(intent))
  ) {
    return;
  }
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    const binding: SessionBinding = {
      space, intent, boundAt: isoTimestamp(), ...(source ? { source } : {}),
    };
    writeFileSync(path, `${JSON.stringify(binding)}\n`, "utf-8");
  } catch {
    /* per-user runtime state; best-effort */
  }
}

// Read the intent UUID this conversation last stamped, or null. Best-effort.
export function readSessionIntentUuid(projectDir: string, sessionId: string): string | null {
  const path = sessionRecordPath(projectDir, sessionId);
  if (!path) return null;
  try {
    const raw = readFileSync(path, "utf-8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

// Stamp the intent UUID this conversation is working into its session record.
// Best-effort (per-user runtime state; a write failure degrades to "no offer on
// the next resume", never breaks the hook). A blank uuid clears nothing — the
// caller only stamps when an intent actually resolves.
export function writeSessionIntentUuid(projectDir: string, sessionId: string, uuid: string): void {
  const path = sessionRecordPath(projectDir, sessionId);
  if (!path || !uuid) return;
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileSync(path, `${uuid}\n`, "utf-8");
  } catch {
    /* per-user runtime state; best-effort */
  }
}

// Clear a conversation's intent stamp when it deliberately continues on a
// UUID-less legacy/orphan record. Without this, the old UUID keeps winning
// usage ownership even though the live cursor no longer resolves to that
// workflow.
export function clearSessionIntentUuid(projectDir: string, sessionId: string): void {
  const path = sessionRecordPath(projectDir, sessionId);
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* absent/unwritable per-user runtime state; best-effort */
  }
}

export const SESSION_INTENT_HANDOFF_TTL_MS = 5 * 60 * 1000;

export interface SessionIntentHandoff {
  fromIntentUuid: string;
  toIntentUuid: string;
  issuedAtMs: number;
  /** Set by `/aidlc intent` and `/aidlc space`; a creation receipt has none. */
  via?: "switch";
}

// The `from` of a switch out of a session with no intent stamp, such as an
// empty space or a fresh chat that picked no intent yet. It still crosses a
// boundary, and no intent has this UUID, so nothing settles against it.
export const NO_PRIOR_INTENT = "none";

// The `to` of a switch into a space whose lone record the session only
// selects (no stamp). No stamp ever equals it, so the Stop hook never ends a
// turn on it, and a switch back to the turn's origin still cancels the chain.
export const LONE_INTENT_PREFIX = "lone:";

// The `to` of a switch onto a record with no intents.json row (hand-made,
// migrated, or a damaged registry), which has no UUID to name it: the exact
// space and record the session now selects. The Stop hook ends a selection
// turn on it only when the session selects that record and carries no stamp.
export const RECORD_INTENT_PREFIX = "record:";

export function recordIntentKey(space: string, dirName: string): string {
  return `${RECORD_INTENT_PREFIX}${space}/${dirName}`;
}

export function parseRecordIntentKey(key: string): { space: string; dirName: string } | null {
  if (!key.startsWith(RECORD_INTENT_PREFIX)) return null;
  const rest = key.slice(RECORD_INTENT_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { space: rest.slice(0, slash), dirName: rest.slice(slash + 1) };
}

function sessionIntentHandoffPath(projectDir: string, sessionId: string): string {
  const recordPath = sessionRecordPath(projectDir, sessionId);
  return recordPath ? `${recordPath}.handoff.json` : "";
}

// Record the exact intent boundary a session crossed by creating a second
// intent or switching to another one. This receipt is transient and one-shot:
// the Stop hook validates both UUIDs before allowing that turn to end, then
// clears it.
export function writeSessionIntentHandoff(
  projectDir: string,
  sessionId: string,
  fromIntentUuid: string,
  toIntentUuid: string,
  via?: "switch",
): void {
  const path = sessionIntentHandoffPath(projectDir, sessionId);
  if (!path || !fromIntentUuid || !toIntentUuid || fromIntentUuid === toIntentUuid) return;
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({
        fromIntentUuid,
        toIntentUuid,
        issuedAtMs: Date.now(),
        ...(via ? { via } : {}),
      } satisfies SessionIntentHandoff)}\n`,
      "utf-8",
    );
  } catch {
    /* per-user runtime state; best-effort */
  }
}

export function readSessionIntentHandoff(
  projectDir: string,
  sessionId: string,
): SessionIntentHandoff | null {
  const path = sessionIntentHandoffPath(projectDir, sessionId);
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "fromIntentUuid" in parsed &&
      typeof (parsed as { fromIntentUuid?: unknown }).fromIntentUuid === "string" &&
      "toIntentUuid" in parsed &&
      typeof (parsed as { toIntentUuid?: unknown }).toIntentUuid === "string" &&
      "issuedAtMs" in parsed &&
      typeof (parsed as { issuedAtMs?: unknown }).issuedAtMs === "number"
    ) {
      const handoff = parsed as SessionIntentHandoff;
      if (
        handoff.fromIntentUuid.length > 0 &&
        handoff.toIntentUuid.length > 0 &&
        handoff.fromIntentUuid !== handoff.toIntentUuid &&
        Number.isFinite(handoff.issuedAtMs)
      ) {
        return {
          fromIntentUuid: handoff.fromIntentUuid,
          toIntentUuid: handoff.toIntentUuid,
          issuedAtMs: handoff.issuedAtMs,
          ...(handoff.via === "switch" ? { via: "switch" as const } : {}),
        };
      }
    }
  } catch {
    // Missing or malformed runtime receipt.
  }
  return null;
}

export function clearSessionIntentHandoff(projectDir: string, sessionId: string): void {
  const path = sessionIntentHandoffPath(projectDir, sessionId);
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* absent/unwritable per-user runtime state; best-effort */
  }
}

// `/aidlc intent` or `/aidlc space` moved the session from `priorUuid` (null:
// no stamp) to `toUuid`. The receipt runs from the intent whose coordination
// saw this turn's prompt: a fresh receipt left earlier keeps its `from`, and a
// switch back to that intent crosses no boundary, so the receipt is cleared
// instead of leaving a free stop on the intent being worked (#1263).
export function recordSessionIntentSwitch(
  projectDir: string,
  sessionId: string,
  priorUuid: string | null,
  toUuid: string,
): void {
  const earlier = readSessionIntentHandoff(projectDir, sessionId);
  const now = Date.now();
  const chained = earlier !== null && earlier.issuedAtMs <= now &&
    now - earlier.issuedAtMs <= SESSION_INTENT_HANDOFF_TTL_MS;
  const from = chained ? earlier.fromIntentUuid : priorUuid ?? NO_PRIOR_INTENT;
  if (from === toUuid) {
    if (earlier) clearSessionIntentHandoff(projectDir, sessionId);
    return;
  }
  writeSessionIntentHandoff(projectDir, sessionId, from, toUuid, "switch");
}

// Stage work handed to the session ends a switch's one-shot stop: from there
// the Stop hook holds the loop on the destination as on any intent. A
// creation's receipt is left as it is.
// (The person's next prompt spends any receipt left from an earlier turn: see
// the human-turn hook.)
export function clearSessionIntentSwitch(projectDir: string): void {
  try {
    const sessionId = resolveWorkflowSelection(projectDir).sessionId ?? readCurrentSessionId(projectDir);
    if (sessionId && readSessionIntentHandoff(projectDir, sessionId)?.via === "switch") {
      clearSessionIntentHandoff(projectDir, sessionId);
    }
  } catch {
    /* per-user runtime state; a receipt left behind expires on its own */
  }
}

// The "current session" marker: a FIXED-name file inside the sessions dir naming
// the most-recently-active session id. The per-session STAMP above is keyed by
// session_id (which only the hook sees); a CLI tool like `/aidlc intent <slug>`
// has no session_id, so it cannot re-stamp the live session's record on its own.
// This marker is the bridge: the hook writes it on EVERY fire (so it always names
// the live conversation), and the switch tool reads it to learn which session to
// re-stamp. Lives beside the per-session records under `aidlc/.aidlc-engine/sessions/`
// (kept out of git by the engine folder's .gitignore): per-user runtime state.
export const CURRENT_SESSION_FILE = ".current-session";

function currentSessionPath(projectDir: string): string {
  return join(sessionsDir(projectDir), CURRENT_SESSION_FILE);
}

// Read the most-recently-active session id, or null. Best-effort.
export function readCurrentSessionId(projectDir: string): string | null {
  try {
    const raw = readFileSync(currentSessionPath(projectDir), "utf-8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

// Where a conductor finds its own Runtime Session. The named live session is a
// hint only: a human answer still binds only in the session it arrives from.
export function runtimeSessionHint(projectDir: string): string {
  const current = readCurrentSessionId(projectDir);
  return (
    "Use the exact value on this conversation's `AIDLC Runtime Session:` line from SessionStart context." +
    (current ? ` The session most recently active in this project is ${current}.` : "")
  );
}

// Advice, never a refusal: a prompt recorded for a session this project has
// not seen can never receive the human's answer, so say so before it is shown.
export function unknownRuntimeSessionWarning(projectDir: string, session: string): string | null {
  const current = readCurrentSessionId(projectDir);
  if (current === null || current === session || readSessionBinding(projectDir, session) !== null) return null;
  return (
    `Session "${session}" has not been active in this project, so the human's answer will not bind to this prompt. ` +
    `${runtimeSessionHint(projectDir)} Record the decision again with that value before presenting the prompt.`
  );
}

// Record the most-recently-active session id. Best-effort; no-op on a blank id
// (a TTY/empty hook invocation has no session to record).
export function writeCurrentSessionId(projectDir: string, sessionId: string): void {
  if (validSessionId(sessionId) === null) return;
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileSync(currentSessionPath(projectDir), `${sessionId}\n`, "utf-8");
  } catch {
    /* per-user runtime state; best-effort */
  }
}

// A Codex helper agent's thread, mapped to the chat that spawned it. Codex gives
// a spawned agent's shell its own CODEX_THREAD_ID and marks that agent's hook
// payloads with agent_id = that thread id under the root session_id, so the
// adapter notes the pair the first time it sees it and the resolver reads the
// root session for the helper's commands. Machine-local runtime state beside the
// session bindings; a write failure leaves the helper resolving as before.
export function helperSessionPath(projectDir: string, threadId: string): string {
  const recordPath = sessionRecordPath(projectDir, threadId);
  return recordPath ? `${recordPath}.helper-of` : "";
}

export function helperSessionRoot(projectDir: string, threadId: string): string | null {
  const path = helperSessionPath(projectDir, threadId);
  if (!path) return null;
  try {
    return validSessionId(readFileSync(path, "utf-8").trim());
  } catch {
    return null;
  }
}

export interface SessionPidEntry {
  // A null session stops ancestry fallback while writeSessionPidAncestry refreshes a PID.
  sessionId: string | null;
  startTime: string | null;
}

export interface ProcessIdentity {
  ppid: number;
  startTime: string | null;
}

// The most one walk may spend finding its chat, on every OS. A walk ends as
// soon as it has its answer (a few ms when idle), so this bounds only one that
// cannot finish, such as a `ps -A` that never answers. It is checked between
// steps, so on a busy machine a shorter one never saved the time a slow step
// took; it only lost the chat.
export function sessionAncestryBudgetMs(): number {
  return 2000;
}
export const SESSION_ANCESTRY_MAX_DEPTH = 64;
const SESSION_ANCESTRY_CACHE_MS = 1000;
export const sessionAncestryCache = new Map<
  string,
  { sessionId: string | null; expiresAt: number }
>();

export function sessionProcessPlatform(): NodeJS.Platform {
  const testPlatform = process.env.AIDLC_TEST_SESSION_PLATFORM;
  if (
    testPlatform === "linux" ||
    testPlatform === "darwin" ||
    testPlatform === "win32"
  ) {
    return testPlatform;
  }
  return process.platform;
}

export function sessionPidMapDir(projectDir: string): string {
  return join(sessionsDir(projectDir), "pids");
}

export function sessionPidEntryPath(projectDir: string, pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 1) return "";
  return join(sessionPidMapDir(projectDir), String(pid));
}

function linuxProcessIdentity(pid: number): ProcessIdentity | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return null;
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const startTime = fields[19] ?? "";
    if (!Number.isSafeInteger(ppid) || ppid < 0 || startTime.length === 0) return null;
    return { ppid, startTime };
  } catch {
    return null;
  }
}

// macOS has no /proc, so one `ps` call reads the whole process table (pid,
// parent, lstart) and a walk reads every hop from it, instead of one `ps` per
// hop inside the same budget. The start time is the lstart string a per-pid
// lookup prints, so the entries SessionStart recorded before still match.
type ProcessTable = ReadonlyMap<number, ProcessIdentity>;

function macProcessTable(deadlineMs: number): ProcessTable | null {
  if (process.env.AIDLC_TEST_PS_DENIED === "1") return null;
  const timeout = Math.max(1, deadlineMs - Date.now());
  if (timeout <= 1) return null;
  try {
    const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], {
      encoding: "utf-8",
      timeout,
    });
    if (result.status !== 0) return null;
    const table = new Map<number, ProcessIdentity>();
    for (const line of (result.stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number.parseInt(match[1], 10);
      const ppid = Number.parseInt(match[2], 10);
      if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid)) table.set(pid, { ppid, startTime: match[3] });
    }
    return table;
  } catch {
    return null;
  }
}

// The table this process read last, reused for the ancestry cache window: one
// engine command walks the chain many times (hundreds on the late-question
// scope run), and the chain of a running process does not change while it
// runs. Liveness is still checked per hop and the PID entries are read fresh
// each walk; a write of the entries clears it, so the next walk reads anew.
let sessionProcessTableCache: { table: ProcessTable; readAt: number } | null = null;

export function clearSessionProcessTable(): void {
  sessionProcessTableCache = null;
}

function cachedMacProcessTable(deadlineMs: number): ProcessTable | null {
  const now = Date.now();
  const cached = sessionProcessTableCache;
  if (cached && now >= cached.readAt && now - cached.readAt < SESSION_ANCESTRY_CACHE_MS) return cached.table;
  const table = macProcessTable(deadlineMs);
  sessionProcessTableCache = table === null ? null : { table, readAt: Date.now() };
  return table;
}

function loadWindowsSessionProcessApi() {
  const kernel = dlopen("kernel32.dll", {
    // Win32 BOOL is a 32-bit int, including on x64 and arm64.
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    GetProcessTimes: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  try {
    const ntdll = dlopen("ntdll.dll", {
      NtQueryInformationProcess: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
    });
    return { kernel, ntdll };
  } catch (error) {
    kernel.close();
    throw error;
  }
}

let windowsSessionProcessApi: ReturnType<typeof loadWindowsSessionProcessApi> | null | undefined;

// Read one process generation through one stable handle. These API bindings are
// independent of the lock subsystem's process probes.
export function windowsSessionProcessIdentity(
  pid: number,
  deadlineMs = Date.now() + sessionAncestryBudgetMs(),
): ProcessIdentity | null {
  // A test platform override must never load Windows DLLs on another host.
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64") ||
    !Number.isSafeInteger(pid) || pid <= 1 || pid > 0xffffffff ||
    Date.now() >= deadlineMs
  ) return null;
  if (windowsSessionProcessApi === undefined) {
    try {
      windowsSessionProcessApi = loadWindowsSessionProcessApi();
    } catch {
      windowsSessionProcessApi = null;
    }
  }
  const api = windowsSessionProcessApi;
  if (!api || Date.now() >= deadlineMs) return null;

  let handle: Pointer | null = null;
  let identity: ProcessIdentity | null = null;
  try {
    // PROCESS_QUERY_INFORMATION | SYNCHRONIZE; never request mutation rights.
    handle = api.kernel.symbols.OpenProcess(0x0400 | 0x00100000, 0, pid);
    if (!handle) return null;
    // WAIT_TIMEOUT means the process object is still running. An exit code of
    // STILL_ACTIVE alone is insufficient: 259 can also be a process's exit code.
    if (api.kernel.symbols.WaitForSingleObject(handle, 0) !== 0x102) return null;

    // Native Windows x64/arm64 use little-endian LLP64. The documented
    // PROCESS_BASIC_INFORMATION is 48 bytes, aligned to 8: NTSTATUS at 0,
    // PEB* at 8, ULONG_PTR at 16, KPRIORITY at 24, PID at 32, parent PID at 40.
    // https://learn.microsoft.com/windows/win32/api/winternl/nf-winternl-ntqueryinformationprocess
    const basic = new BigUint64Array(6);
    const returned = new Uint32Array(1);
    const status = api.ntdll.symbols.NtQueryInformationProcess(
      handle, 0, basic, basic.byteLength, returned,
    );
    if (
      status !== 0 || returned[0] !== basic.byteLength ||
      basic[4] !== BigInt(pid) || basic[5] > 0xffffffffn ||
      basic[5] === BigInt(pid) || Date.now() >= deadlineMs
    ) return null;

    // Each FILETIME consists of two DWORDs (8 bytes); keep all 64 bits.
    const creation = new BigUint64Array(1);
    const exit = new BigUint64Array(1);
    const kernel = new BigUint64Array(1);
    const user = new BigUint64Array(1);
    if (!api.kernel.symbols.GetProcessTimes(handle, creation, exit, kernel, user)) return null;
    if (creation[0] === 0n || api.kernel.symbols.WaitForSingleObject(handle, 0) !== 0x102) return null;
    identity = {
      ppid: Number(basic[5]),
      startTime: `win32:${creation[0].toString(16).padStart(16, "0")}`,
    };
  } catch {
    identity = null;
  } finally {
    if (handle) {
      try {
        if (!api.kernel.symbols.CloseHandle(handle)) identity = null;
      } catch {
        identity = null;
      }
    }
  }
  return Date.now() < deadlineMs ? identity : null;
}

export function windowsParentEdge(
  parent: ProcessIdentity | null,
  child: ProcessIdentity | null,
): "verified" | "rejected" | "unknown" {
  const generation = /^win32:[0-9a-f]{16}$/;
  if (
    typeof parent?.startTime !== "string" || !generation.test(parent.startTime) ||
    typeof child?.startTime !== "string" || !generation.test(child.startTime)
  ) return "unknown";
  // Fixed-width hex preserves FILETIME order without rounding to JS numbers.
  // Equal timestamps do not establish order, so that edge also fails closed.
  return parent.startTime < child.startTime ? "verified" : "rejected";
}

// One walk's process lookups. On macOS the first lookup reads the process
// table and every later one in the same walk reads from it; Linux and Windows
// read each pid directly, as cheaply as before.
export function processIdentityReader(deadlineMs: number): (pid: number) => ProcessIdentity | null {
  const platform = sessionProcessPlatform();
  let table: ProcessTable | null | undefined;
  return (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || Date.now() >= deadlineMs) return null;
    if (platform === "linux") return linuxProcessIdentity(pid);
    if (platform === "win32") return windowsSessionProcessIdentity(pid, deadlineMs);
    if (platform !== "darwin") return null;
    if (table === undefined) table = cachedMacProcessTable(deadlineMs);
    return table?.get(pid) ?? null;
  };
}

// What a signal-0 probe says of a pid: there (a process this one may not
// signal is there too), absent (ESRCH), or unknown (no valid pid, another error).
function processProbe(pid: number): "alive" | "absent" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 1) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "EPERM" ? "alive" : code === "ESRCH" ? "absent" : "unknown";
  }
}

export function processIsAlive(pid: number): boolean {
  return processProbe(pid) === "alive";
}

export function readSessionPidEntry(projectDir: string, pid: number): SessionPidEntry | null {
  const path = sessionPidEntryPath(projectDir, pid);
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<SessionPidEntry>;
    if (
      (candidate.sessionId !== null &&
        (typeof candidate.sessionId !== "string" ||
          validSessionId(candidate.sessionId) === null)) ||
      (candidate.startTime !== null && typeof candidate.startTime !== "string")
    ) {
      return null;
    }
    return candidate as SessionPidEntry;
  } catch {
    return null;
  }
}

export function gcSessionPidEntries(
  projectDir: string,
  deadlineMs: number,
  skip: ReadonlySet<number> = new Set(),
  readIdentity: (pid: number) => ProcessIdentity | null = processIdentityReader(deadlineMs),
): void {
  let names: string[];
  try {
    names = readdirSync(sessionPidMapDir(projectDir));
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    if (Date.now() >= deadlineMs) break;
    const pid = Number.parseInt(name, 10);
    if (skip.has(pid)) continue;
    if (pidEntryStale(projectDir, pid, readIdentity) !== true) continue;
    try {
      unlinkSync(join(sessionPidMapDir(projectDir), name));
    } catch {
      /* raced with another hook or cleanup */
    }
  }
  sweepReleaseChecks(projectDir, deadlineMs, readIdentity);
}

// Whether a pid entry no longer names its process: gone, dead, or alive with
// another start time. Null when the live process's start time cannot be read.
function pidEntryStale(
  projectDir: string,
  pid: number,
  readIdentity: (pid: number) => ProcessIdentity | null,
): boolean | null {
  const entry = readSessionPidEntry(projectDir, pid);
  if (!entry || !processIsAlive(pid)) return true;
  if (entry.startTime === null) return false;
  const identity = readIdentity(pid);
  if (identity === null) return null;
  return identity.startTime !== entry.startTime;
}

// --- The pinned release a session already checked -------------------------
//
// The dispatcher hashes a pinned release's binary and every runtime file on a
// session's first call and records the pass in pids/<pid>.release-check, beside
// the entry of the session process the walk found; later calls of that chat in
// that process leave out only the hashing (aidlc-lifecycle.ts
// resolvePinnedDispatch). The record counts only while the live entry names the
// same chat and the same, known start time. The entry has one writer
// (writeSessionPidAncestry); this file has its own.

export interface SessionProcess {
  pid: number;
  startTime: string | null;
  sessionId: string | null;
}

export interface ReleaseCheckMark {
  version: string;
  distribution: string | null;
  executable: string;
}

function releaseCheckPath(projectDir: string, pid: number): string {
  const entry = sessionPidEntryPath(projectDir, pid);
  return entry === "" ? "" : `${entry}.release-check`;
}

// The session process and its chat as the live entry names them, or null: a
// release check never counts for an entry with no start time or no chat.
function liveSession(projectDir: string, session: SessionProcess): { sessionId: string; startTime: string } | null {
  if (session.sessionId === null || session.startTime === null) return null;
  const entry = readSessionPidEntry(projectDir, session.pid);
  if (!entry || entry.sessionId !== session.sessionId || entry.startTime !== session.startTime) return null;
  return { sessionId: session.sessionId, startTime: session.startTime };
}

export function releaseCheckHolds(projectDir: string, session: SessionProcess, mark: ReleaseCheckMark): boolean {
  const live = liveSession(projectDir, session);
  const path = releaseCheckPath(projectDir, session.pid);
  if (live === null || path === "") return false;
  try {
    const recorded = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    return recorded.sessionId === live.sessionId && recorded.startTime === live.startTime &&
      recorded.version === mark.version && recorded.distribution === mark.distribution &&
      recorded.executable === mark.executable;
  } catch {
    return false;
  }
}

// Written only beside an entry that already exists (never a folder), then the
// release checks of processes that are gone are swept, since a project pinned
// to an earlier release runs that release's own session-start cleanup. A write
// that is refused (a read-only engine probe changes no project bytes) sweeps
// nothing either.
export function recordReleaseCheck(projectDir: string, session: SessionProcess, mark: ReleaseCheckMark): void {
  const live = liveSession(projectDir, session);
  const path = releaseCheckPath(projectDir, session.pid);
  if (live === null || path === "") return;
  try {
    writeFileAtomic(path, `${JSON.stringify({ ...live, ...mark })}\n`);
  } catch {
    return; // The next call checks again.
  }
  const deadline = Date.now() + sessionAncestryBudgetMs();
  sweepReleaseChecks(projectDir, deadline, processIdentityReader(deadline));
}

// A release check goes when its pid entry is gone or stale.
function sweepReleaseChecks(
  projectDir: string,
  deadlineMs: number,
  readIdentity: (pid: number) => ProcessIdentity | null,
): void {
  let names: string[];
  try {
    names = readdirSync(sessionPidMapDir(projectDir));
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^(\d+)\.release-check$/.exec(name);
    if (!match) continue;
    if (Date.now() >= deadlineMs) break;
    if (pidEntryStale(projectDir, Number.parseInt(match[1], 10), readIdentity) !== true) continue;
    try {
      unlinkSync(join(sessionPidMapDir(projectDir), name));
    } catch {
      /* raced with another hook or cleanup */
    }
  }
}

// Resolve the nearest mapped ancestor of the calling process. Every failure is
// a silent miss so tools retain cursor behavior when process metadata is absent.
export function resolveSessionIdFromAncestry(projectDir: string): string | null {
  const cached = sessionAncestryCache.get(projectDir);
  if (cached && cached.expiresAt > Date.now()) return cached.sessionId;
  const resolved = resolveSessionIdFromAncestryUncached(projectDir)?.sessionId ?? null;
  if (resolved === null) {
    sessionAncestryCache.set(projectDir, {
      sessionId: null,
      expiresAt: Date.now() + SESSION_ANCESTRY_CACHE_MS,
    });
  } else {
    sessionAncestryCache.delete(projectDir);
  }
  return resolved;
}

// The hook before each of the agent's shell commands writes the chat that
// command belongs to (`write`: writeSessionPidAncestry) unless the nearest
// entry already names it, so a window with one chat gets no write, and no null
// entry in the way of a command reading it. The writer is handed in: it lives
// in aidlc-lib.ts, which loads this file.
export function writeChatUnlessNamed(
  projectDir: string, chat: string, write: (projectDir: string, chat: string) => void,
): void {
  if (resolveSessionIdFromAncestry(projectDir) !== chat) write(projectDir, chat);
}

// The session process the walk finds, for the pinned release check, which
// counts it only with a known start time (releaseCheckHolds).
export function nearestSessionProcess(projectDir: string): SessionProcess | null {
  return resolveSessionIdFromAncestryUncached(projectDir);
}

function resolveSessionIdFromAncestryUncached(projectDir: string): SessionProcess | null {
  if (!existsSync(sessionPidMapDir(projectDir))) return null;
  const deadline = Date.now() + sessionAncestryBudgetMs();
  const windows = sessionProcessPlatform() === "win32";
  let childIdentity = windows ? windowsSessionProcessIdentity(process.pid, deadline) : null;
  if (windows && (!childIdentity || childIdentity.ppid !== process.ppid)) return null;
  const readIdentity = processIdentityReader(deadline);
  const seen = new Set<number>();
  let pid = process.ppid;
  for (let depth = 0; depth < SESSION_ANCESTRY_MAX_DEPTH; depth++) {
    if (pid <= 1 || seen.has(pid) || Date.now() >= deadline) return null;
    seen.add(pid);
    const identity = readIdentity(pid);
    if (!identity || !processIsAlive(pid)) return null;
    // A parent PID can outlive its original owner. Do not join this walk to a
    // replacement process born after (or indistinguishably close to) its child.
    if (windows && windowsParentEdge(identity, childIdentity) !== "verified") return null;
    const entry = readSessionPidEntry(projectDir, pid);
    if (
      entry &&
      (entry.startTime === null || entry.startTime === identity.startTime)
    ) {
      return windows && entry.startTime === null ? null : { pid, startTime: entry.startTime, sessionId: entry.sessionId };
    }
    childIdentity = identity;
    pid = identity.ppid;
  }
  return null;
}

export interface WorkflowSelection {
  space: string;
  intent: string | null;
  sessionId: string | null;
  binding: SessionBinding | null;
}

export interface WorkflowSelectionOptions {
  space?: string;
  intent?: string;
  sessionId?: string;
  bind?: boolean;
}

// THE ONE DOOR. Every id a host hands the engine (a hook payload's session_id,
// the shell's own chat variable, a helper's thread id) passes here before any
// chat or work record is read: the raw id maps to its root chat through the
// helper-of fact the adapter wrote (the one fact the engine cannot know), that
// chat's binding is read, and a chat with no binding is bound at first contact
// by the rule a new chat follows at SessionStart: silently, to the work the
// shared cursor names if this machine has joined it, else to no record. From
// then on the chat stays on that work; the cursor moving later (another window
// switched) does not move it. A process with no id at all (the person's own
// terminal) never comes here and keeps following the cursor.
export interface ResolvedChat {
  chatId: string;
  binding: SessionBinding | null;
}

// First contact settles a chat's work only when this process IS that chat: its
// identity came from its own environment or process ancestry. A caller that
// NAMES a session is asking about a chat, not acting as one: a hook reading its
// payload, a command carrying --session, an engine child a hook handed its
// identity to. Those resolve read-only, so a host-injected prompt (a Kiro IDE
// workflow step's brief, a background notification) never gets work of its own
// and never leaves a non-person actor sitting on the person's record.
export function resolveChat(
  projectDir: string,
  rawId: string | null | undefined,
  options: { bind?: boolean } = {},
): ResolvedChat | null {
  const id = validSessionId(rawId ?? undefined);
  if (!id) return null;
  const chatId = helperSessionRoot(projectDir, id) ?? id;
  const existing = readSessionBinding(projectDir, chatId);
  const bind = options.bind ?? false;
  // A command that only reports answers as first contact settles the chat, and
  // leaves the settling to the chat's next step: it writes no binding.
  const write = bind && !isReadOnlyCommand();
  if (existing) return { chatId, binding: rejoinedByThisMachine(projectDir, chatId, existing, write) ?? existing };
  // Read-only: the chat keeps whatever the shared selection names, as before.
  if (!bind) return { chatId, binding: null };
  // A worker's own worktree already names the work it was prepared for, and
  // that record governs every resolution there, so first contact binds nothing:
  // the worktree is the identity, not this chat.
  let delegated: ReturnType<typeof delegatedWorktreeIntent> = null;
  try {
    delegated = delegatedWorktreeIntent(projectDir);
  } catch {
    delegated = null;
  }
  if (delegated) {
    return {
      chatId,
      binding: { space: delegated.space, intent: delegated.intent, boundAt: isoTimestamp(), source: "worktree" },
    };
  }
  const space = spaceHoldingTheWork(projectDir);
  const resolved: WorkflowSelection = { space, intent: activeIntent(projectDir, space), sessionId: chatId, binding: null };
  const contact = classifyFirstContact(projectDir, resolved);
  if (write) writeSessionBinding(projectDir, chatId, contact.selection.space, contact.selection.intent, contact.source);
  // A record the binding cannot carry, or a write that failed, still answers
  // what the chat is on for this process.
  const binding = readSessionBinding(projectDir, chatId) ??
    { space: contact.selection.space, intent: contact.selection.intent, boundAt: isoTimestamp(), source: contact.source };
  return { chatId, binding };
}

// A binding to no record whose source is "unjoined" is provisional: when the chat
// first met the workspace, the only record here was found by the lone-record
// rule and this machine had not chosen it (a teammate's record in a fresh
// clone). A choice made here since (the per-user cursor, written only by
// create and switch on this machine) is the very evidence a new chat joins by,
// so the binding is read again against it at every entry and the chat joins
// exactly as first contact would have, silently. With no choice made it stays
// out, as before. The binding is rewritten only when the caller may bind; a
// hook (read-only) sees the same answer and the chat's own next command writes it.
function rejoinedByThisMachine(
  projectDir: string,
  chatId: string,
  existing: SessionBinding,
  bind: boolean,
): SessionBinding | null {
  if (existing.intent !== null || existing.source !== "unjoined") return null;
  if (readActiveIntentCursor(projectDir, existing.space) === null) return null;
  const resolved: WorkflowSelection = {
    space: existing.space, intent: activeIntent(projectDir, existing.space), sessionId: chatId, binding: null,
  };
  const contact = classifyFirstContact(projectDir, resolved);
  if (!contact.joined) return null;
  if (bind) writeSessionBinding(projectDir, chatId, contact.selection.space, contact.selection.intent, contact.source);
  // What the chat is on for this process is the join just found, whether or not
  // the write landed; the binding is read in resolveChat alone.
  return { space: contact.selection.space, intent: contact.selection.intent, boundAt: isoTimestamp(), source: contact.source };
}

// The rule a new chat follows when it first meets a workflow: resolving a record
// is not joining it. Joined (participation by the cursor, this checkout's
// worktree record or a Unit claim) keeps the record and names the evidence as
// the binding's source; not joined binds to no record ("unjoined" when a record
// was found, "none" when there was nothing). SessionStart adds its own stamp and
// pre-existing-binding branches on top; resolveChat uses the rule as it is.
// Joined by the cursor on a host whose commands name their chat is
// "cursor-followed": the chat's own first step there is seen (chatTookStep).
export function classifyFirstContact(
  projectDir: string,
  resolved: WorkflowSelection,
): { joined: boolean; selection: WorkflowSelection; source: SessionBindingSource } {
  const joined = workflowParticipation(projectDir, resolved) === "participant";
  const selection = joined ? resolved : { ...resolved, intent: null, binding: null };
  if (!joined) return { joined, selection, source: resolved.intent === null ? "none" : "unjoined" };
  if (readActiveIntentCursor(projectDir, selection.space) === selection.intent) {
    return { joined, selection, source: CHAT_NAMING_HOSTS.has(runtimeHarnessName(projectDir)) ? "cursor-followed" : "cursor" };
  }
  const unitScope = readUnitScopeStamp(projectDir);
  const source: SessionBindingSource =
    unitScope?.space === selection.space && unitScope.intent_uuid === intentUuidForSelection(projectDir, selection)
      ? "unit-claim"
      : "worktree";
  return { joined, selection, source };
}

// The session of the conversation that invoked this process, when the caller
// named none: the hook-injected override first, then the process ancestry.
// Throws SessionResolutionConflictError when the two disagree and the override
// did not come from a validated hook payload.
// The chat the host names in the agent's own shell. Each host that names one
// does it its own way, and the engine needs no override written into the
// command: Codex gives every command CODEX_THREAD_ID, Claude Code gives
// CLAUDE_CODE_SESSION_ID beside the pid of the process running that chat, and
// Kiro CLI gives KIRO_SESSION_ID (measured: its shell carries no pid).
//
// A variable is only as good as the chat it names. A shell the person started
// from inside a chat keeps the variable after that chat is gone, so Claude
// Code's id counts only while the process it names is alive; outside Claude
// Code's Linux sandbox (claudeNamedChat), a dead or absent pid leaves the id
// unread and the process ancestry decides. Kiro CLI has no pid in the shell to
// check, so its id stands on its own, as Codex's does. Every other harness
// names no chat in the shell.
function hostNamedChat(projectDir: string): string | null {
  switch (runtimeHarnessDir(projectDir)) {
    case ".codex":
      return validSessionId(process.env.CODEX_THREAD_ID);
    case ".claude":
      return claudeNamedChat()?.session ?? null;
    case ".kiro":
      return validSessionId(process.env.KIRO_SESSION_ID);
    default:
      return null;
  }
}

// The hosts whose agent commands name the chat they run in, by tree: Claude
// Code, Codex and Kiro CLI through hostNamedChat's variables, opencode through
// the override its plugin hands each command. Cursor, Copilot and Kiro IDE
// (Kiro CLI v3 runs its tree) find a command's chat only through the process
// tree, which the chats of one window share; on Cursor and Copilot the hook
// before each of the agent's shell commands writes that command's chat there
// unless the tree already names it (writeChatUnlessNamed).
export const CHAT_NAMING_HOSTS: ReadonlySet<string> = new Set(["claude", "codex", "kiro", "opencode"]);

// Whether the host itself names the chat this command runs in (its own
// variable in the agent's shell, or the id its plugin hands each command), not
// the process tree, which the chats of one window share and a restart renames.
// Read per command, not per host: Kiro CLI V3 runs Kiro IDE's tree and names
// its chat in KIRO_SESSION_ID, while Kiro IDE's own chats name none.
export function hostNamesThisChat(projectDir: string): boolean {
  if (validSessionId(process.env.AIDLC_SESSION_OVERRIDE) !== null) {
    return process.env.AIDLC_SESSION_OVERRIDE_SOURCE === "payload";
  }
  try {
    return hostNamedChat(projectDir) !== null;
  } catch {
    return false;
  }
}

/**
 * This command is one the person typed at their own terminal: both ends of it are
 * a terminal, nothing marks it as a chat's own command (no hook-injected session,
 * no thread id a host gives the commands it runs), and no IDE or agent host marks
 * the environment. The last part is load-bearing: Copilot in VS Code, Kiro IDE and
 * Cursor run their agent's commands in real integrated terminals, so a terminal
 * alone says nothing about who typed it.
 *
 * It is the one test for "the person's own command", used wherever that decides
 * what a line says or whose act is recorded. An agent's tool call is never read
 * as this.
 */
export function commandAtPersonsTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return atATerminal(env) && !carriesAgentHostSign(env);
}

// This command carries a sign that an agent's host may have run it: a chat's
// own id on it, or a host's mark on its environment. With neither (cron, CI, a
// script, a pipe, a terminal of the person's own), nothing says an agent did.
export function carriesAgentHostSign(env: NodeJS.ProcessEnv = process.env): boolean {
  return chatIdOnCommand(env) || agentHostMark(env) !== null;
}

// A chat's own id is on this command: the one a hook's child or a host's plugin
// is handed, or the thread id Codex gives the commands it runs.
export function chatIdOnCommand(env: NodeJS.ProcessEnv = process.env): boolean {
  return validSessionId(env.AIDLC_SESSION_OVERRIDE) !== null || validSessionId(env.CODEX_THREAD_ID) !== null;
}

// Both ends of this command are a terminal. On its own this says nothing about
// who typed it: an IDE runs its agent's commands in a terminal too.
export function atATerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return (process.stdin.isTTY === true && process.stdout.isTTY === true) || env.AIDLC_TEST_CONFIG_TTY === "1";
}

/**
 * The host to name when this command came from a terminal that host runs: the
 * person works in its chat rather than in a shell of their own, so a line can
 * tell them where to ask. Null when this is no terminal, or carries no mark.
 */
export function agentTerminalHost(env: NodeJS.ProcessEnv = process.env): string | null {
  return atATerminal(env) ? agentHostMark(env) : null;
}

/**
 * The host whose mark is on this environment, as the person knows it, or null for
 * none. A host marks the processes it starts; a person's own shell may still carry
 * a tool's settings (where it keeps its config), which say nothing about who is
 * typing.
 */
export function agentHostMark(env: NodeJS.ProcessEnv = process.env): string | null {
  const terminal = (env.TERM_PROGRAM ?? "").toLowerCase();
  const named = AGENT_HOST_TERMINALS[terminal];
  if (named !== undefined) return named;
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_HOME|COPILOT_HOME|OPENCODE_CONFIG_DIR|OPENCODE_CONFIG)$/i.test(key)) continue;
    const prefix = Object.keys(AGENT_HOST_PREFIXES).find((candidate) =>
      key.toUpperCase().startsWith(candidate));
    if (prefix !== undefined) return AGENT_HOST_PREFIXES[prefix];
  }
  return null;
}

// The hosts that run their agent's commands in a terminal of their own, named the
// way the person knows them, so a line can tell them where to ask.
const AGENT_HOST_TERMINALS: Readonly<Record<string, string>> = Object.freeze({
  vscode: "VS Code",
  cursor: "Cursor",
  antigravity: "Antigravity",
  kiro: "Kiro",
});
const AGENT_HOST_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  CLAUDECODE: "Claude Code",
  CLAUDE_CODE_: "Claude Code",
  CODEX_: "Codex",
  CURSOR_: "Cursor",
  ANTIGRAVITY_: "Antigravity",
  KIRO_: "Kiro",
  OPENCODE: "opencode",
  COPILOT_: "Copilot",
  VSCODE_: "VS Code",
});

/**
 * Claude Code's own record of the running chat `pid` belongs to:
 * `sessions/<pid>.json` in its config folder, which names the chat a /clear
 * moves to and is removed when Claude Code exits (a process killed outright may
 * leave it). Its `cwd` is the folder the chat started in. Null when it cannot
 * be read, or names another pid or chat.
 */
export function claudeChatRecord(pid: number, session: string): { cwd: unknown } | null {
  try {
    const config = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    const record = JSON.parse(readFileSync(join(config, "sessions", `${pid}.json`), "utf-8")) as
      | { pid?: unknown; sessionId?: unknown; cwd?: unknown }
      | null;
    return record?.pid === pid && record.sessionId === session ? { cwd: record.cwd } : null;
  } catch {
    return null;
  }
}

// Claude Code's sandbox on Linux runs each agent command in its own PID
// namespace (bubblewrap --unshare-pid), so the host process is absent there
// while the chat lives, and the process ancestry cannot reach the host's pids
// either. A command Claude Code marks as sandboxed (SANDBOX_RUNTIME=1) then
// takes the id while Claude Code's own record of that chat is still there.
// Its macOS sandbox answers EPERM, which already counts as alive.
export function claudeNamedChat(): { pid: number; session: string } | null {
  const pid = Number.parseInt(process.env.CLAUDE_PID ?? "", 10);
  const session = validSessionId(process.env.CLAUDE_CODE_SESSION_ID);
  if (session === null) return null;
  const probe = processProbe(pid);
  const named = probe === "alive" ||
    (probe === "absent" && process.platform === "linux" && process.env.SANDBOX_RUNTIME === "1" &&
      claudeChatRecord(pid, session) !== null);
  return named ? { pid, session } : null;
}

export function resolveInvokingSessionId(projectDir: string): string | null {
  const overrideSession = validSessionId(process.env.AIDLC_SESSION_OVERRIDE);
  // A spawned helper agent's shell carries the helper's own thread id; that
  // thread resolves to the chat that spawned it (noteHelperSession).
  const hostThread = overrideSession === null ? hostNamedChat(projectDir) : null;
  const hostSession = hostThread === null ? null : helperSessionRoot(projectDir, hostThread) ?? hostThread;
  const envSession = overrideSession ?? hostSession;
  // This refusal is a footgun guard against stale exported overrides, not a
  // security boundary. The SOURCE marker is an internal hookChildEnv contract.
  // Deliberately setting both variables is an intentional same-user act
  // equivalent to a sanctioned session switch; no privilege boundary exists
  // between callers that could authenticate it.
  // The host's own word for the chat this shell runs in is not a stale export:
  // process ancestry is the engine's reconstruction of the same fact, and a
  // second chat starting is enough to make the two differ.
  const payloadOverride =
    hostSession !== null ||
    (overrideSession !== null && process.env.AIDLC_SESSION_OVERRIDE_SOURCE === "payload");
  // Then the named chat is the answer and nothing below reads the walk's, so
  // the process chain is not walked (a hook's own process included).
  if (payloadOverride) return envSession;
  const ancestrySession = resolveSessionIdFromAncestry(projectDir);
  if (
    envSession &&
    ancestrySession &&
    envSession !== ancestrySession &&
    !payloadOverride
  ) {
    throw new SessionResolutionConflictError(envSession, ancestrySession);
  }
  return envSession ?? ancestrySession;
}

// Resolve one stable workflow target for an operation. Explicit selectors win,
// then the session binding, then the legacy cursor and lone-intent rules.
export function resolveWorkflowSelection(
  projectDir: string,
  options: WorkflowSelectionOptions = {},
): WorkflowSelection {
  // An explicit selector becomes one path segment, so it must not be a path: a
  // "../" in --space or --intent could otherwise reach a record outside the
  // project. Every command that takes them resolves them here. Any name that
  // stays one segment still resolves, as before (an empty intent is the legacy
  // flat record). A backslash separates only on Windows; elsewhere it is a
  // filename character a teammate's migrated record may carry.
  const isPath = (value: string): boolean =>
    value === "." || value === ".." || /[/\0]/.test(value) || (process.platform === "win32" && value.includes("\\"));
  if (options.space !== undefined && isPath(options.space)) {
    throw new Error(`"${options.space}" is not a space name: it is a path.`);
  }
  if (options.intent !== undefined && isPath(options.intent)) {
    throw new Error(`"${options.intent}" is not an intent name: it is a path.`);
  }
  const delegated = delegatedWorktreeIntent(projectDir);
  if (delegated) {
    if ((options.space !== undefined && options.space !== delegated.space) ||
      (options.intent !== undefined && options.intent !== delegated.intent)) {
      throw new Error("Workflow selection does not match the delegated worktree intent");
    }
    return { space: delegated.space, intent: delegated.intent, sessionId: null, binding: null };
  }
  // A scope (withWorkPinned) reads as an explicit selector, and never binds the chat.
  const pinned = pinnedWork();
  if (pinned !== null) {
    const inScope = options.intent === undefined && (options.space === undefined || options.space === pinned.space);
    options = { ...options, ...(inScope ? { space: pinned.space, intent: pinned.intent } : {}), bind: false };
  }
  const named = validSessionId(options.sessionId);
  const rawSession = named ?? resolveInvokingSessionId(projectDir);
  // Only this process's own identity settles a chat at first contact; a named
  // session, or identity a hook handed us, is read-only.
  const chat = rawSession
    ? resolveChat(projectDir, rawSession, {
        bind: options.bind !== false && named === null &&
          process.env.AIDLC_SESSION_OVERRIDE_SOURCE !== "payload",
      })
    : null;
  const sessionId = chat?.chatId ?? null;
  const binding = chat?.binding ?? null;
  const space = options.space ?? binding?.space ?? spaceHoldingTheWork(projectDir);
  let intent: string | null;
  if (options.intent !== undefined) {
    intent = options.intent;
  } else if (binding && binding.space === space) {
    intent = binding.intent;
  } else {
    intent = activeIntent(projectDir, space);
  }
  return { space, intent, sessionId, binding };
}

export type WorkflowParticipation = "participant" | "outsider" | "indeterminate";

// The record this checkout's own worktree metadata names, when that metadata was
// written for this repository on this machine. `aidlc worktree create` stamps the
// hash of the creating repository's git common dir; a copy of the file carried
// into another clone or machine does not match it.
function localWorktreeRecord(projectDir: string): string | null {
  const metaPath = join(projectDir, ".aidlc", "worktree-meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    assertNoSymlinkInChainOrThrow(projectDir, ".aidlc/worktree-meta.json");
    const meta = JSON.parse(
      readRegularFileNoFollowOrThrow(metaPath, "worktree metadata").toString("utf-8"),
    ) as { version?: unknown; intentRecord?: unknown; gitCommonDirHash?: unknown };
    if (meta.version !== 1 || typeof meta.intentRecord !== "string" ||
      typeof meta.gitCommonDirHash !== "string") return null;
    const dirs = gitCommonDirOf(projectDir);
    if (!dirs.ok) return null;
    const common = realpathSync(dirs.common).replace(/\\/g, "/");
    const key = process.platform === "win32" ? common.toLowerCase() : common;
    return createHash("sha256").update(key).digest("hex") === meta.gitCommonDirHash
      ? meta.intentRecord
      : null;
  } catch {
    return null;
  }
}

// Whether this conversation's hooks may write into, or enforce, the record a
// selection names. Resolution (which record the path helpers name) keeps the
// lone-record fallback, because a checkout may have no cursor (a fresh clone, a
// worktree whose main checkout has none); participation asks for local evidence
// that this conversation chose the record. The cursor is such evidence, and in a
// git worktree with none of its own that is its main checkout's on this machine.
// A lone committed record is not: in a fresh clone it is a teammate's.
export function workflowParticipation(
  projectDir: string,
  selection: WorkflowSelection,
): WorkflowParticipation {
  if (selection.intent === null) return "outsider";
  let delegated: ReturnType<typeof delegatedWorktreeIntent>;
  try {
    delegated = delegatedWorktreeIntent(projectDir);
  } catch {
    return "indeterminate";
  }
  if (delegated) {
    return delegated.space === selection.space && delegated.intent === selection.intent
      ? "participant"
      : "indeterminate";
  }
  const cursorNamesIt = readActiveIntentCursor(projectDir, selection.space) === selection.intent;
  const binding = selection.binding;
  if (binding && binding.space === selection.space && binding.intent === selection.intent) {
    if (binding.source !== undefined && TRUSTED_BINDING_SOURCES.has(binding.source)) {
      return "participant";
    }
  }
  if (joinedByLocalEvidence(projectDir, selection)) return "participant";
  // The per-user cursor naming the record: covers bindings written before
  // sources were recorded, creations observed after the fact, and sessions that
  // reach hooks without a SessionStart binding.
  if (cursorNamesIt) return "participant";
  return "outsider";
}

// This checkout's own worktree record, or a Unit claimed on this machine, names
// the selected record: evidence read again on every call, never kept as a source.
function joinedByLocalEvidence(projectDir: string, selection: WorkflowSelection): boolean {
  if (selection.intent === null) return false;
  if (localWorktreeRecord(projectDir) === relativeRecordDirForSelection(selection)) return true;
  // A Unit claimed on this machine names its space and intent.
  const unitScope = readUnitScopeStamp(projectDir);
  return unitScope !== null && unitScope.space === selection.space &&
    unitScope.intent_uuid === intentUuidForSelection(projectDir, selection);
}

// A chat that followed this machine's cursor onto the selected work and has
// taken no AI-DLC step on it yet. It is on that work as any chat there is (its
// rows land in the record, and `next` carries the work on with nothing asked),
// but the work's fences hold it only from its first step (chatTookStep), so a
// chat opened in the same folder for something else is not held to another
// chat's plan. A worktree of this checkout or a Unit claimed here holds it as before.
export function chatAwaitsFirstStep(projectDir: string, selection: WorkflowSelection): boolean {
  const binding = selection.binding;
  if (binding?.source !== "cursor-followed" || binding.space !== selection.space || binding.intent !== selection.intent) {
    return false;
  }
  return !joinedByLocalEvidence(projectDir, selection);
}

// The chat takes an AI-DLC step on the work it followed the cursor to (`next`,
// a report, a recorded answer or review, a checkpoint decision, a setting it
// changes there): from now on the work's fences hold it. Returns the selection
// as the step goes on with it.
export function chatTookStep(projectDir: string, selection: WorkflowSelection): WorkflowSelection {
  const binding = selection.binding;
  if (
    selection.sessionId === null || binding?.source !== "cursor-followed" ||
    binding.space !== selection.space || binding.intent !== selection.intent
  ) {
    return selection;
  }
  writeSessionBinding(projectDir, selection.sessionId, binding.space, binding.intent, "cursor");
  return { ...selection, binding: { ...binding, source: "cursor" } };
}

// The same for a command that has not resolved its selection yet. A selection
// that cannot be read leaves the binding as it is: the command says what is wrong.
export function chatTookStepHere(projectDir: string): void {
  try {
    chatTookStep(projectDir, resolveWorkflowSelection(projectDir));
  } catch {
    // The fences wait for the chat's next step.
  }
}

export function relativeRecordDirForSelection(selection: WorkflowSelection): string | null {
  if (selection.intent === null) return null;
  return `aidlc/spaces/${selection.space}/intents/${selection.intent}`;
}

// Sibling-only swarm worktrees have no local registry; their delegated parent
// creation authority supplies the UUID only for the same selected intent.
export function intentUuidForSelection(
  projectDir: string,
  selection: WorkflowSelection,
): string | null {
  if (selection.intent === null) return null;
  const uuid = listIntents(projectDir, selection.space).find(
    (entry) => entry.dirName === selection.intent,
  )?.uuid;
  if (uuid) return uuid;
  const delegated = delegatedWorktreeIntent(projectDir);
  return delegated?.space === selection.space && delegated.intent === selection.intent
    ? delegated.intentUuid
    : null;
}

// The UUID of the active intent in a space (the cursor's / lone intent's
// registry row), or null when no new-layout intent resolves (flat-legacy) or
// the active record has no registry row (an orphan — no stable uuid to stamp).
export function activeIntentUuid(projectDir: string, space?: string): string | null {
  const sp = space ?? activeSpace(projectDir);
  const activeDir = activeIntent(projectDir, sp);
  if (activeDir === null) return null;
  const match = listIntents(projectDir, sp).find((i) => i.dirName === activeDir);
  return match?.uuid ? match.uuid : null;
}

/**
 * A swarm worker without a registry row of its own inherits identity from its
 * attested parent record: a multi-repo sibling, or a single-repository child
 * whose checkout carries no row for the intent (the records were not committed
 * when it was made, or an earlier intent's registry is what the base commit has).
 */
export function delegatedWorktreeIntent(projectDir: string): {
  parent: string; space: string; intent: string; intentRecord: string; intentUuid: string;
} | null {
  const metaPath = join(projectDir, ".aidlc", "worktree-meta.json");
  if (!existsSync(metaPath)) return null;
  // The worktree and its parent's record are read with no scope (withWorkPinned), so a delegated worktree stays one inside a scope.
  if (pinnedWork() !== null) return withWorkPinned(null, () => delegatedWorktreeIntent(projectDir));
  if (activeIntentUuid(projectDir) !== null) return null;
  assertNoSymlinkInChainOrThrow(projectDir, ".aidlc/worktree-meta.json");
  const meta = JSON.parse(readRegularFileNoFollowOrThrow(metaPath, "worktree intent provenance").toString("utf-8"));
  // Workspace-shell worktrees and non-swarm work retain their existing resolution.
  if (meta?.swarmUnit === undefined) return null;
  const record = typeof meta?.intentRecord === "string"
    ? /^aidlc\/spaces\/([a-z][a-z0-9-]*)\/intents\/([^/]+)$/.exec(meta.intentRecord) : null;
  if (meta?.version !== 1 || !record || record[2] === "." || record[2] === ".." ||
    (meta.repoSelector !== null && (typeof meta.repoSelector !== "string" || !meta.repoSelector)) ||
    typeof meta.swarmUnit !== "string" || meta.boltSlug !== boltSlugForUnit(meta.swarmUnit)) {
    throw new Error("Invalid delegated worktree intent provenance");
  }
  const child = canonicalPathKey(projectDir);
  const parent = dirname(dirname(dirname(child)));
  const expectedDir = typeof meta.intentId8 === "string"
    ? worktreePath(parent, meta.intentId8, meta.boltSlug)
    : legacyWorktreePath(parent, meta.boltSlug);
  if ((meta.intentId8 !== undefined &&
    (typeof meta.intentId8 !== "string" || !BOLT_INTENT_ID8_REGEX.test(meta.intentId8))) ||
    canonicalPathKey(expectedDir) !== child) {
    throw new Error("Delegated worktree does not match its parent intent record");
  }
  assertNoSymlinkInChainOrThrow(parent, relative(parent, projectDir));
  const [, space, intent] = record;
  const intentUuid = listIntents(parent, space).find((entry) => entry.dirName === intent)?.uuid;
  if (meta.intentId8 !== undefined &&
    (!intentUuid || meta.intentId8 !== idSuffix(intentUuid))) {
    throw new Error("Delegated worktree does not match its parent intent record");
  }
  const unreadable: string[] = [];
  const creations = maximalAttemptEvents(readAuditShardEvents(parent, intent, space, unreadable).filter(
    (row) => row.event === "WORKTREE_CREATED" && auditBlockField(row.block, "Bolt slug") === meta.boltSlug,
  ));
  const creation = creations.length === 1 ? creations[0] : null;
  const path = creation && auditBlockField(creation.block, "Worktree path");
  if (!intentUuid || unreadable.length || !creation || !path ||
    canonicalPathKey(resolveAuditWorktreePath(parent, path)) !== child ||
    auditBlockField(creation.block, "Intent record") !== meta.intentRecord ||
    auditBlockField(creation.block, "Repo") !== (meta.repoSelector ?? "-") ||
    auditBlockField(creation.block, "Swarm Unit") !== meta.swarmUnit) {
    throw new Error("Delegated worktree intent has no matching immutable creation authority");
  }
  return { parent, space, intent, intentRecord: meta.intentRecord, intentUuid };
}
//
// Each absolute path helper resolves the per-intent record dir when an intent
// exists (explicit arg, active cursor, or a lone intent), else the bare SPACE
// record root (spaceRecordRoot). There is NO flat `aidlc-docs/` fallback any more
// — the transitional bridge was retired in P9 once the fixtures migrated. The
// only place the legacy flat root is still touched is the one-time migration
// SOURCE (flatStateSource/flatMigrationSource above).

export function stateFilePath(projectDir: string, intent?: string, space?: string): string {
  const resolved = resolveRecordDir(projectDir, intent, space);
  if (resolved.dir === null) {
    return join(
      spaceRecordRoot(projectDir, resolved.space),
      "aidlc-state.md",
    );
  }
  return join(resolved.dir, "aidlc-state.md");
}

// The in-flight compose question's ask type on the active-directive marker
// below. The agent shows the question from the composer's proposal, so the
// engine hands out a print, and the print is published as the question's step,
// as every question the engine asks is (prepareEmission; read by
// composeGateOpen).
export const COMPOSE_ASK_TYPE = "compose";

// The engine's final validated run-stage is the active execution cursor. Most
// stages match aidlc-state.md's Current Stage, but unit-major Construction can
// interleave later stages while the durable cursor stays on the first block
// stage. Persist that transient fact per intent so path-only PostToolUse hooks
// can attribute diagnostics to the directive the conductor is actually running.
export const ACTIVE_DIRECTIVE_MARKER = "active-directive.json";
//
// A directive is bound to the workflow state it was issued for, so that a state
// transition invalidates it. Binding to the WHOLE FILE overshoots: aidlc-state.md
// also carries a cache layer the template itself calls "never routing or
// completion evidence" (Last Updated, the active Unit's lifecycle mirror, the
// derived Unit Progress grid, detected workspace facts). Hashing those made the
// directive unreadable after writes no human would call a change - a status
// sync, a Unit pause, a metadata refresh - and an unreadable directive means no
// resolvable authority, which is how a recorded Plan Approval became
// unreachable.
//
// So the digest is taken over a PROJECTION: every routing and completion field
// stays byte-exact (Stage Progress checkboxes, Current/Next Stage, Status,
// Lifecycle and Phase Progress, Scope, Depth, Test Strategy, Revision Count,
// Unit Ownership, Unit Gate Rhythm, Construction Iteration, Skeleton Stance,
// Parked, Project Type, State Version, Total Stages, In Progress), and the cache
// layer and empty separator lines are dropped. Changing a routing field still
// invalidates the directive.
//
// Blacklist rather than allowlist, deliberately: a new routing field must be
// covered by default, and only a field someone consciously classifies as cache
// may leave the digest. The contributor question in
// docs/reference/11-contributing.md asks for that classification by name.
const STATE_DIGEST_IGNORED_FIELDS = new Set([
  // Timestamps and the active persona.
  "Last Updated",
  "Active Agent",
  "Practices Affirmed Timestamp",
  "Start Date",
  // The active Unit's lifecycle mirror. The receipts in the ledger are the
  // authority for a Unit's lifecycle; these fields are a convenience copy.
  "Active Unit",
  "Unit Stage",
  "Unit State",
  "Unit Pause Reason",
  "Unit Next Action",
  // Derived counts and breadcrumbs.
  "Completed",
  "Worktree Path",
  "Bolt Refs",
  // Descriptive project prose and provenance, never routing.
  "Project",
  "Project Description Source",
  // Detected workspace facts (the `## Workspace State` section).
  "Project Root",
  "Languages",
  "Frameworks",
  "Build System",
  // The resume-point breadcrumb (the `## Session Resume Point` section).
  "Last Completed Stage",
  "Next Action",
  "Pending Artifacts",
]);

// The one section whose BODY is engine-derived rather than authored: the Unit
// Progress grid is rewritten on every routed `next` from the Unit DAG, artifact
// coverage, and gate events, and the template says in as many words that hand edits
// there are not the evidence the engine routes on. The claim path does parse those
// rows (`completedUnits` in aidlc-unit.ts), so this is a deliberate trade: a hand
// edit there survives the digest until the next routed `next` rewrites the grid from
// the DAG, and the claim gate re-reads live state rather than the digest. Only its
// table rows are
// dropped, so anything unexpected inside the section still binds.
const STATE_DIGEST_DERIVED_TABLE_SECTION = "## Unit Progress";

// Drop the cache layer from aidlc-state.md. Deliberately line-based and
// field-named rather than section-wide: dropping a whole section would also drop
// anything appended after it (the template's last section is a cache section), so
// an unrecognised nonempty line anywhere in the file still binds the directive.
export function projectStateForDigest(stateContent: string): string {
  const kept: string[] = [];
  let inDerivedTable = false;
  // Split on every terminator JavaScript itself treats as one. `getField` reads the
  // state with the `m` flag, so a bare CR, U+2028 or U+2029 starts a new line for the
  // ENGINE too; splitting on LF alone would fold a routing field onto an ignored
  // field's physical line and drop both, leaving a live routing change invisible to
  // the digest.
  for (const line of stateContent.split(/\r\n|[\n\r\u2028\u2029]/)) {
    // setOrInsertField adds Markdown separators through appendUnderHeading.
    // Removing or projecting out its field leaves those empty lines behind.
    // They carry no state authority; retain every other line byte-exact, including
    // whitespace-only lines, rather than trimming potentially meaningful content.
    if (line === "") continue;
    if (line.startsWith("## ")) {
      inDerivedTable = line.trim() === STATE_DIGEST_DERIVED_TABLE_SECTION;
      kept.push(line);
      continue;
    }
    if (inDerivedTable && /^[ \t]*\|/.test(line)) continue;
    const field = /^- \*\*([^*]+)\*\*:/.exec(line);
    if (field && STATE_DIGEST_IGNORED_FIELDS.has(field[1].trim())) continue;
    // The retired and current names are the same policy field. A name-only
    // migration must not invalidate an issued directive or its bound runtime
    // authority; value, source, duplicate, and conflict changes still bind.
    if (field?.[1].trim() === "Change Control") {
      kept.push(line.replace(
        /^- \*\*Change Control\*\*:/,
        "- **Guard Policy**:",
      ));
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

// The digest every active-directive comparison uses. Exported because the engine
// (which stamps it into the marker and the continuation token) and the Stop hook
// (whose no-progress signature must agree with it) both need the same value.
export function stateDigest(stateContent: string): string {
  return createHash("sha256")
    .update(projectStateForDigest(stateContent), "utf-8")
    .digest("hex");
}
// A state-line label or a command's words: what doctor and a refusal may print.
export const OUT_OF_DATE_TEXT = /^[A-Za-z0-9][A-Za-z0-9 ._/()-]{0,79}$/;
export const OUT_OF_DATE_MAX_CHANGED = 8;

// Per-clone audit SHARD path: `…/intents/<slug>-<id8>/audit/<host>-<clone>.md`.
// The audit trail is committed (vision §5.1) but each clone writes its OWN
// shard so git never merge-conflicts concurrent appends (merge=union was proven
// to corrupt the multi-line blocks). Readers glob `audit/*.md` and merge-sort by
// timestamp — see auditShards()/readAllAuditShards(). With no intent resolved the
// shard lands under the bare space record root (no flat audit.md any more).
// A checkout that claimed a team Unit writes its whole log, for the claimed
// record, to a local record of the same name in the record's engine folder,
// which AI-DLC's .gitignore keeps out of commits: the tracked shard gets a copy
// of each row pin takes (appendAuditBlockAtPath, aidlc-audit.ts), so a pull of
// the main that landed the Unit finds nothing of the checkout's own in it. A
// Unit's build keeps its whole log there too, from its take (createUnitBuild
// starts it), so its shard is one file for the build's whole life: its tracked
// shard takes a copy of each row until the build is pushed or finished
// (unitBuildLog), then changes only when AI-DLC pushes or commits the build's
// record (claimOfLocalRecord, foldBuildOwnLog), so nothing AI-DLC writes in
// between stands in the way of the person's switch or pull. A build taken
// before its log was kept so has no local record and writes on in its tracked
// shard; a record with no state file reads as no build.
export function auditFilePath(projectDir: string, intent?: string, space?: string): string {
  const resolved = resolveRecordDir(projectDir, intent, space);
  const name = auditShardName(projectDir);
  if (resolved.dir === null) {
    return join(spaceRecordRoot(projectDir, resolved.space), "audit", name);
  }
  const claimed = existsSync(unitScopePath(projectDir)) && scopedAuditShardName(projectDir) !== null &&
    ((intent === undefined && space === undefined) || resolved.dir === resolveRecordDir(projectDir).dir);
  const local = claimed || (existsSync(join(resolved.dir, ENGINE_DIR, "audit", name)) && unitBuildLog(resolved.dir) !== null);
  return join(resolved.dir, ...(local ? [ENGINE_DIR] : []), "audit", name);
}

// The state field that makes a piece of work a Unit's build (unitBuildOf,
// aidlc-unit-teams.ts, reads the rest of it).
export const UNIT_BUILD_FIELD = "Unit Build";
// "later" while the person has not asked for the push yet, "unsent" when the
// code went but the home did not take the result, "pushed" once it reached home.
export const UNIT_PUSH_FIELD = "Unit Push";

// The record at `recordDir` as a Unit's build, by its own state file, or null
// for any other record. `kept` once the build is pushed (its code went: `Unit
// Push` pushed or unsent) or finished (Status Completed): what AI-DLC committed
// of its log then changes only at the build's next push or record commit.
// writeStateFile replaces the file by rename, so a read outside the audit lock
// sees the old file or the new one, never none.
export function unitBuildLog(recordDir: string): { kept: boolean } | null {
  try {
    const state = readRegularFileNoFollowOrThrow(join(recordDir, "aidlc-state.md"), "state file").toString("utf-8");
    if ((getField(state, UNIT_BUILD_FIELD)?.trim() ?? "") === "") return null;
    const push = getField(state, UNIT_PUSH_FIELD)?.trim();
    return { kept: push === "pushed" || push === "unsent" || getField(state, "Status")?.trim() === "Completed" };
  } catch {
    return null;
  }
}

// The clone-id token file: `aidlc/.aidlc-engine/clone-id`. Workspace-level,
// machine-local, kept out of git by the engine folder's .gitignore so it never
// travels in a commit — that is what makes the token DISTINCT across clones (a fresh
// checkout has no token file and mints its own). The shard name below embeds
// this token, so every process IN one clone resolves the SAME shard while two
// different clones get DIFFERENT shards (no git merge-conflict on concurrent
// appends — the whole point of per-clone sharding).
export const CLONE_ID_FILE = "clone-id";

export function cloneIdPath(projectDir: string): string {
  return workspaceEngineFile(projectDir, CLONE_ID_FILE);
}

// The host segment of a NEWLY minted shard name: hostname() is a human-readable
// hint only. It can carry dots/uppercase, so normalise it to the slug shape that
// never escapes the audit dir.
export function auditShardHostSegment(): string {
  return hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "host";
}

// The clone-id file: line 1 the token, line 2 the host segment recorded when
// the token was minted. Every writer of the file uses this one format.
export function cloneIdFileContent(token: string, host: string): string {
  return `${token}\n${host}\n`;
}

const CLONE_TOKEN_RE = /^[a-z0-9]{1,32}$/;
const CLONE_HOST_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

interface CloneIdentity {
  token: string;
  host: string;
}

// The host an earlier version already named this clone's shards with, read from
// the shard files (`<host>-<token>.md` in any intent's or space's audit dir), so
// a token-only clone file upgraded after the machine's name changed continues
// that shard instead of starting another. A shard under this machine's current
// name wins; otherwise the most recently written one; null when there is none.
function existingShardHost(projectDir: string, token: string): string | null {
  const suffix = `-${token}.md`;
  const current = auditShardHostSegment();
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  let newest: { host: string; mtime: number } | null = null;
  const root = spacesRoot(projectDir);
  for (const space of list(root)) {
    const intents = join(root, space, "intents");
    const auditDirs = [join(intents, "audit"), ...list(intents).map((entry) => join(intents, entry, "audit"))];
    for (const audit of auditDirs) {
      for (const file of list(audit)) {
        if (!file.endsWith(suffix)) continue;
        const host = file.slice(0, -suffix.length);
        if (!CLONE_HOST_RE.test(host)) continue;
        if (host === current) return current;
        let mtime: number;
        try {
          mtime = lstatSync(join(audit, file)).mtimeMs;
        } catch {
          continue;
        }
        if (newest === null || mtime > newest.mtime || (mtime === newest.mtime && host < newest.host)) {
          newest = { host, mtime };
        }
      }
    }
  }
  return newest?.host ?? null;
}

function parseCloneIdFile(raw: string): { token: string | null; host: string | null } {
  const [token = "", host = ""] = raw.split(/\r?\n/).map((line) => line.trim());
  return {
    token: CLONE_TOKEN_RE.test(token) ? token : null,
    host: CLONE_HOST_RE.test(host) ? host : null,
  };
}

// The stable per-CLONE identity (not per-process). Read from the clone-id
// file (cloneIdPath) when present; minted (12 hex chars from a v4
// uuid, no Math.random) and persisted on first use otherwise. Stable WITHIN a
// clone across processes (the fork subprocess and the merge subprocess both
// read the same file, so the same shard), DISTINCT across clones (each clone
// mints its own; the file is gitignored so it doesn't travel in a commit).
//
// The host segment is part of the identity, recorded once. Computing it from
// hostname() in every process split one clone's audit into a new shard each
// time the machine's name changed (a laptop on another network, a VPN) or the
// folder was copied to another machine, and same-second rows across those
// shards read as unordered, so finished work stopped counting. A file from
// before this format (token only) is upgraded in place, keeping the host its
// existing shard already carries (see existingShardHost) or else the current
// one, by atomic replace so a concurrent reader never sees a partial file and
// mints a new token.
//
// A read/mint race between two first-run processes converges on whichever
// write lands last; both re-read that file, so the clone settles on ONE
// identity (a transient extra shard on the very first concurrent mint is
// harmless: readers glob `audit/*.md`). Memoized per process. Best-effort: an
// unwritable workspace (or a read-only engine probe, for the upgrade) keeps the
// identity in memory for this process.
const CLONE_IDENTITIES = new Map<string, CloneIdentity>();
export function cloneIdentity(projectDir: string): CloneIdentity {
  const key = canonicalPathKey(projectDir);
  const cached = CLONE_IDENTITIES.get(key);
  if (cached) return cached;
  const path = cloneIdPath(projectDir);
  let recorded: { token: string | null; host: string | null } = { token: null, host: null };
  try {
    recorded = parseCloneIdFile(readFileSync(path, "utf-8"));
  } catch {
    // no file yet: mint below
  }
  if (recorded.token && recorded.host) {
    const identity = { token: recorded.token, host: recorded.host };
    CLONE_IDENTITIES.set(key, identity);
    return identity;
  }
  let identity: CloneIdentity = {
    token: recorded.token ?? randomUUID().replace(/-/g, "").slice(0, 12),
    host: (recorded.token && existingShardHost(projectDir, recorded.token)) || auditShardHostSegment(),
  };
  try {
    ensureWorkspaceEngineFolder(projectDir);
    const content = cloneIdFileContent(identity.token, identity.host);
    if (recorded.token) writeFileAtomic(path, content);
    else writeFileSync(path, content, "utf-8");
    // Re-read so a concurrent write that landed last wins for ALL processes in
    // this clone (converge on one on-disk identity).
    const settled = parseCloneIdFile(readFileSync(path, "utf-8"));
    if (settled.token) {
      identity = { token: settled.token, host: settled.host ?? identity.host };
    }
  } catch {
    // unwritable workspace: in-memory identity for this process
  }
  CLONE_IDENTITIES.set(key, identity);
  return identity;
}

// Where the audit trail stood when a question was shown: the shard and its
// size then, so the turns after it are the replies it can have, and when
// (replyTurnsAfter reads it for another shard of the work).
export interface AuditMark {
  shard: string;
  offset: number;
  /** When it was taken; a mark kept before marks had a time has none. */
  at?: string;
}

// Read the FIRST `**Field**: value` line from one audit block (tolerates an
// optional leading `- ` so it serves both audit blocks and the state file).
// IMPORTANT: a duplicated field still returns only its first value. Do not
// build authenticate-then-re-read flows on this helper: a verifier and consumer
// can otherwise disagree about which occurrence, and therefore which bytes,
// they mean. Callers that require uniqueness must reject duplicates separately.
// Mirrors the per-tool private auditField readers; shared here for
// humanActedSinceGate.
export function auditBlockField(block: string, fieldName: string): string | null {
  const prefix = `**${fieldName}**:`;
  for (const raw of block.split("\n")) {
    const line = raw.startsWith("- ") ? raw.slice(2) : raw;
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return null;
}

export function gateStagesFromBlock(block: string): string[] {
  const explicit = auditBlockField(block, "Gate Stages");
  if (explicit) {
    return explicit
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }
  const stage = auditBlockField(block, "Stage");
  return stage ? [stage] : [];
}

// A unit-end gate's stages the Unit skipped. Gate Stages keeps a skipped final
// stage, where the gate sits, so the gate's own rows and pin still find it.
export const GATE_SKIPPED_STAGES_FIELD = "Skipped Stages";

// The stages a gate row's Request Changes starts again: never one the Unit
// skipped, so the person's skip stands.
export function gateStagesReopened(block: string): string[] {
  const skipped = (auditBlockField(block, GATE_SKIPPED_STAGES_FIELD) ?? "").split(",").map((value) => value.trim());
  return gateStagesFromBlock(block).filter((stage) => !skipped.includes(stage));
}

// This clone's audit shard filename: `<host>-<clone-id>.md`, both parts from the
// clone identity (see cloneIdentity). The clone-id token (not the PID) is the
// cross-clone disambiguator: stable across every process in a clone (so the
// fork process and the merge process resolve ONE shard) and distinct across
// clones (so concurrent clones never collide or git-conflict). The host is the
// one recorded at mint time, so it is the same in every process and on every
// machine the folder is copied to.
const AUDIT_SHARD_NAMES = new Map<string, string>();
function scopedAuditShardName(projectDir: string): string | null {
  const scoped = applicableTeamUnitScopeStamp(projectDir);
  return scoped?.audit_shard && /^[A-Za-z0-9._-]+\.md$/.test(scoped.audit_shard)
    ? scoped.audit_shard
    : null;
}

export function auditShardName(projectDir: string): string {
  const key = canonicalPathKey(projectDir);
  const scoped = scopedAuditShardName(projectDir);
  if (scoped) return scoped;
  const cached = AUDIT_SHARD_NAMES.get(key);
  if (cached) return cached;
  const identity = cloneIdentity(projectDir);
  const name = `${identity.host}-${identity.token}.md`;
  AUDIT_SHARD_NAMES.set(key, name);
  return name;
}

// The field of a lead-here row that takes the person's word back (`unit lead-here --off`); a row without it reads as on.
export const LEAD_HERE_FIELD = "Lead Here";

// In a person's own git worktree (`git worktree add`, a host's per-session one), its main checkout's shard, from
// that checkout's clone-id file alone; null for a main checkout, a clone, and a worktree AI-DLC made (inside a
// .aidlc/ folder, a Bolt's or a restored attempt of the main checkout or of a worktree, or holding
// .aidlc/worktree-meta.json). Real paths, so a symlinked folder or a Windows junction reads as where it is. Not
// cloneIdPath, which makes the engine folder and moves an earlier release's entries: a look in a worktree writes
// nothing in its main checkout.
function mainCheckoutShard(projectDir: string): string | null {
  const main = mainCheckoutOfWorktree(projectDir);
  const below = main === null ? [] : relative(dirname(canonicalPathKey(main)), canonicalPathKey(projectDir)).split(/[\\/]/);
  if (main === null || below.includes(".aidlc") || existsSync(join(projectDir, ".aidlc", "worktree-meta.json"))) return null;
  return shardNamedIn(main, join(main, "aidlc", WORKSPACE_ENGINE_DIR, CLONE_ID_FILE));
}

// This clone's own newest lead-here row, else its main checkout's as this checkout's files have it: true where the
// person said they lead the work there, false where they took it back; null for none.
export function leadHereByWord(projectDir: string, rows: readonly AuditShardEvent[] = readAuditShardEvents(projectDir)): boolean | null {
  for (const shard of [knownAuditShardName(projectDir), mainCheckoutShard(projectDir)]) {
    const last = shard === null ? undefined : rows.findLast((row) => row.event === "LEAD_HERE_SET" && basename(row.shard) === shard);
    if (last !== undefined) return auditBlockField(last.block, LEAD_HERE_FIELD) !== "off";
  }
  return null;
}

// Where the plan of a piece of work (`record`, else the selected one) was made, as this checkout reads it: the
// person's own word first (`unit lead-here`, or `--off`); else "here" when its own shard holds the stage or gate
// rows naming no Unit (Inception's), or there are none; "main" in a person's own worktree of the checkout holding
// them, for work with a Home Location (main's own team flow seats its teams in sibling worktrees); else "elsewhere".
// A team's clone stays one after it builds a Unit, whose rows name it; a copy of the lead's checkout keeps its rows.
function planMadeIn(projectDir: string, record?: { intent: string; space: string }): "here" | "main" | "elsewhere" {
  const rows = readAuditShardEvents(projectDir, record?.intent, record?.space);
  const word = leadHereByWord(projectDir, rows);
  if (word !== null) return word ? "here" : "elsewhere";
  const plan = rows.filter((row) =>
    (row.event.startsWith("STAGE_") || row.event.startsWith("GATE_")) && /^\*\*Unit\*\*:/m.test(row.block) === false
  ).map((row) => basename(row.shard));
  if (plan.length === 0 || plan.includes(knownAuditShardName(projectDir) ?? "")) return "here";
  let state = "";
  try {
    state = readStateFile(projectDir, record?.intent, record?.space);
  } catch {
    // No state, so no Home Location.
  }
  const main = getField(state, "Home Location") ? mainCheckoutShard(projectDir) : null;
  return main !== null && plan.includes(main) ? "main" : "elsewhere";
}

// Team routing shows a checkout where the plan was made elsewhere the board or the Units to take, never the lead's walk.
export function planMadeElsewhere(projectDir: string, record?: { intent: string; space: string }): boolean {
  return planMadeIn(projectDir, record) === "elsewhere";
}

// The selected work is led here through the main checkout's record (planMadeIn).
export function leadsThroughMainCheckout(projectDir: string): boolean {
  return planMadeIn(projectDir) === "main";
}

// A change git status lists under aidlc/ that is only this clone's own audit
// file gaining rows after what is committed, none a decision of the person's
// (a row with their Git Name), CRLF read as LF: the rows each look and each
// doctor run write, which nobody needs committed. Read by doctor's records row
// and by the checked-in fact, which also sets aside the engine's own writes to
// a lead's state file (onlyEngineStateWrites, aidlc-unit-teams.ts).
// `change.path` is git's, from the repository root; `prefix` is the project
// folder's place under it.
export function onlyOwnLookRows(projectDir: string, prefix: string, change: { status: string; path: string }): boolean {
  if ((change.status !== " M" && change.status !== "??") || !change.path.startsWith(prefix)) return false;
  const rel = change.path.slice(prefix.length);
  const own = knownAuditShardName(projectDir);
  if (own === null || basename(rel) !== own || !/^aidlc\/spaces\/[^/]+\/intents\/[^/]+\/audit\/[^/]+$/.test(rel)) return false;
  try {
    const file = join(projectDir, ...rel.split("/"));
    if (!lstatSync(file).isFile()) return false;
    let committed = "";
    if (change.status === " M") {
      const blob = spawnSync("git", ["-C", projectDir, "cat-file", "blob", `HEAD:${change.path}`], { encoding: "utf-8", timeout: 10_000 });
      if (blob.status !== 0) return false;
      committed = blob.stdout.replaceAll("\r\n", "\n");
    }
    const now = readFileSync(file, "utf-8").replaceAll("\r\n", "\n");
    return now.startsWith(committed) && !/^\*\*Git Name\*\*:/m.test(now.slice(committed.length));
  } catch {
    return false;
  }
}

// This clone's shard name when it is already known, without minting a token or
// upgrading the clone-id file: readers use it to prefer their own shard, or to
// tell their own rows from other clones', and must not write. Null means this
// clone has written no shard yet.
export function knownAuditShardName(projectDir: string): string | null {
  const scoped = scopedAuditShardName(projectDir);
  if (scoped) return scoped;
  const cached = AUDIT_SHARD_NAMES.get(canonicalPathKey(projectDir));
  if (cached) return cached;
  return shardNamedIn(projectDir, cloneIdPath(projectDir));
}

// The shard name a checkout's clone-id file names, read only; null when it names no token.
function shardNamedIn(projectDir: string, cloneIdFile: string): string | null {
  try {
    const recorded = parseCloneIdFile(readFileSync(cloneIdFile, "utf-8"));
    if (recorded.token) {
      const host = recorded.host ?? existingShardHost(projectDir, recorded.token) ?? auditShardHostSegment();
      return `${host}-${recorded.token}.md`;
    }
  } catch {
    // no clone identity yet
  }
  return null;
}

// Every audit shard selected by the caller (sorted). Normal intent readers stay
// intent-only, whether the intent is explicit or resolved from the active cursor.
// The deliberate `undefined intent + explicit space` form adds the space-level
// shard before the resolved intent shards; DocumentKB recovery and doctor/export
// use that form because space-level provenance is part of their read model.
// PRE-CREATION PARITY: when NO intent resolves at all, the space shard IS the
// ledger — the append side's auditFilePath falls back to it, so the read side
// must too, or a project with no intents yet reads an empty ledger where its
// own appends just landed (that broke 10 fixture suites when this narrowing
// first shipped without the fallback; base v2 always read the space shard in
// that state).
// Readers merge-sort parsed events by **Timestamp**.
export function auditShards(
  projectDir: string,
  intent?: string,
  space?: string,
  unreadableLocations?: string[],
  bind?: boolean,
): string[] {
  const dirs: string[] = [];
  if (intent === undefined && space !== undefined) {
    dirs.push(join(spaceRecordRoot(projectDir, space), "audit"));
  }
  const resolved = resolveRecordDir(projectDir, intent, space, bind);
  const intentDir =
    resolved.dir === null ? null : join(resolved.dir, "audit");
  if (intentDir !== null && !dirs.includes(intentDir)) dirs.push(intentDir);
  if (intentDir === null && dirs.length === 0) {
    dirs.push(join(spaceRecordRoot(projectDir, resolved.space), "audit"));
  }
  // A claimed team Unit's local record (auditFilePath) is read with the
  // tracked shards; copiedAuditBlocks reads a row both hold once.
  if (resolved.dir !== null) dirs.push(join(resolved.dir, ENGINE_DIR, "audit"));
  const paths: string[] = [];
  for (const shardDir of dirs) {
    try {
      assertNoSymlinkInChainOrThrow(projectDir, relative(projectDir, shardDir));
    } catch {
      unreadableLocations?.push(shardDir);
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(shardDir);
    } catch {
      if (existsSync(shardDir)) unreadableLocations?.push(shardDir);
      continue;
    }
    for (const file of entries.sort()) {
      if (file.endsWith(".md")) paths.push(join(shardDir, file));
    }
  }
  // Explicit-space aggregation keeps the resolved intent last for the few
  // diagnostic paths that inspect the raw audit tail.
  return paths;
}

export interface AuditShardText {
  shard: string;
  content: string;
}

// Read the selected shards, keeping each one's index in `shards`. A vanished or
// refused shard is left out (and listed in `unreadable` when given).
export function readAuditShardTexts(
  projectDir: string,
  shards: readonly string[],
  unreadable?: string[],
): Array<AuditShardText & { shardIndex: number }> {
  const texts: Array<AuditShardText & { shardIndex: number }> = [];
  for (let shardIndex = 0; shardIndex < shards.length; shardIndex++) {
    try {
      const content = readAppendOnlyFileNoFollowOrThrow(shards[shardIndex], "audit shard").toString("utf-8");
      assertNoSymlinkInChainOrThrow(realpathSync(projectDir), relative(projectDir, shards[shardIndex]));
      texts.push({ shard: shards[shardIndex], content, shardIndex });
    } catch {
      unreadable?.push(shards[shardIndex]);
    }
  }
  return texts;
}

// The block sequence every shard parser walks; positions index into it.
// Exported so a reader outside this file (the Unit candidate walk and the
// publish-side projection in aidlc-unit.ts) splits a shard the same way rather
// than carrying its own copy of the grammar.
export function auditShardBlocks(content: string): string[] {
  return content.replace(/\r\n/g, "\n").split(/\n---\n/);
}

// The HUMAN_TURN blocks a later HOST_TURN takes back, by position. The hook
// records a Claude Code turn as the person's before Claude Code has written its
// own row for it; once that row says the host started the turn (a scheduled
// wake-up), settleClaudeTurns (aidlc-claude-turn-origin.ts) appends a HOST_TURN
// naming the turn's Message Id after it, in the same clone's shard. Every
// reader that counts a person's turns skips these, whether it walks parsed rows
// (parseAuditShardEvents) or a shard's blocks itself.
export function withdrawnTurnPositions(blocks: readonly string[]): Set<number> {
  const withdrawn = new Set<number>();
  // Most shards hold no such HOST_TURN: one substring test per block then.
  if (!blocks.some((block) => block.includes("HOST_TURN") && block.includes("**Message Id**"))) return withdrawn;
  const takenBack = new Set<string>();
  for (let pos = blocks.length - 1; pos >= 0; pos--) {
    const event = auditBlockField(blocks[pos], "Event");
    const id = event === "HOST_TURN" || event === "HUMAN_TURN" ? auditBlockField(blocks[pos], "Message Id") : null;
    if (id === null) continue;
    if (event === "HOST_TURN") takenBack.add(id);
    else if (takenBack.has(id)) withdrawn.add(pos);
  }
  return withdrawn;
}

// A shard's blocks without the turns a HOST_TURN took back (withdrawnTurnPositions),
// for a reader that counts a person's turns in the text and needs no positions.
export function auditShardTurnBlocks(content: string): string[] {
  const blocks = auditShardBlocks(content);
  const withdrawn = withdrawnTurnPositions(blocks);
  return withdrawn.size === 0 ? blocks : blocks.filter((_, pos) => !withdrawn.has(pos));
}

// The work a project-relative shard path is written for: its record folder,
// for a tracked shard (`<record>/audit/<name>`) and a claimed Unit's own record
// (`<record>/.aidlc-engine/audit/<name>`) alike. Null for any other path.
function auditShardWork(shard: string): string | null {
  const parts = shard.split("/");
  const name = parts.pop() ?? "";
  if (!/^[A-Za-z0-9._-]+\.md$/.test(name) || parts.pop() !== "audit") return null;
  if (parts.at(-1) === ENGINE_DIR) parts.pop();
  return parts.length > 0 ? parts.join("/") : null;
}

const AUDIT_MARK_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// The HOST_TURNs in a shard's text, by the Message Id they take back, with
// the latest time each is stamped.
function hostTurnTimes(text: string): Map<string, string> {
  const times = new Map<string, string>();
  if (!text.includes("HOST_TURN")) return times;
  for (const block of auditShardBlocks(text)) {
    const id = auditBlockField(block, "Event") === "HOST_TURN" ? auditBlockField(block, "Message Id") : null;
    const at = auditBlockField(block, "Timestamp") ?? "";
    if (id !== null && (times.get(id) ?? "") <= at) times.set(id, at);
  }
  return times;
}

// The person's reply turns after a question's mark, oldest first; `isReply`
// says which turns are replies (isReplyTurn, aidlc-lib.ts). In the mark's own
// shard they are the turns after its offset. A team checkout that claims a
// Unit writes the work's rows to the Unit's own record from then on, and to
// its tracked shard again once the claim is gone, so when the shard written
// now is another shard of the same work, its turns stamped after the mark
// count too, and a HOST_TURN in either shard takes back a turn in the other.
// A mark from before marks kept a time takes the first row at or after its
// offset as one: never earlier than the showing, since a claim only trims that
// shard or resets it to a prefix, though a row stamped before its wait for the
// audit lock can make it a second early. When the claim left no row there, it
// takes `shownAt`, a time its question was shown again, if the caller has one.
// Times are whole seconds and only a later one counts. Rows a handover adopted
// into the Unit's record read as the checkout's own: no row names the checkout
// it came from. Another clone's shard and another work's prove nothing.
export function replyTurnsAfter(
  projectDir: string,
  mark: AuditMark,
  isReply: (block: string) => boolean,
  shownAt?: string,
): string[] {
  const shardPath = auditFilePath(projectDir);
  const current = relative(projectDir, shardPath).split(sep).join("/");
  if (mark.shard === current) {
    const after = readAppendOnlyFileNoFollowOrThrow(shardPath, "audit shard").subarray(mark.offset).toString("utf-8");
    return auditShardTurnBlocks(after).filter(isReply);
  }
  const work = auditShardWork(current);
  if (work === null || auditShardWork(mark.shard) !== work) return [];
  const read = (path: string, offset = 0): string => {
    try {
      assertNoSymlinkInChainOrThrow(realpathSync(projectDir), relative(projectDir, path));
      return readAppendOnlyFileNoFollowOrThrow(path, "audit shard").subarray(offset).toString("utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  };
  const marked = read(join(projectDir, ...mark.shard.split("/")), mark.offset);
  const now = read(shardPath);
  const at = typeof mark.at === "string" && AUDIT_MARK_AT.test(mark.at)
    ? mark.at
    : auditShardBlocks(marked).map((block) => auditBlockField(block, "Timestamp"))
      .find((stamp) => stamp !== null) ?? (shownAt !== undefined && AUDIT_MARK_AT.test(shownAt) ? shownAt : null);
  const takenBack = (block: string, times: Map<string, string>): boolean => {
    const id = auditBlockField(block, "Message Id");
    const taken = id === null ? undefined : times.get(id);
    return taken !== undefined && taken >= (auditBlockField(block, "Timestamp") ?? "");
  };
  const takenNow = hostTurnTimes(now);
  const turns = auditShardTurnBlocks(marked).filter((block) => isReply(block) && !takenBack(block, takenNow));
  const seen = new Set(turns.map((block) => block.trim()));
  if (at !== null) {
    const takenThere = hostTurnTimes(marked);
    for (const block of auditShardTurnBlocks(now)) {
      const stamp = auditBlockField(block, "Timestamp");
      if (stamp === null || stamp <= at || !isReply(block) || takenBack(block, takenThere)) continue;
      if (seen.has(block.trim())) continue;
      seen.add(block.trim());
      turns.push(block);
    }
  }
  return turns
    .map((block, pos) => ({ block, pos, stamp: auditBlockField(block, "Timestamp") ?? "" }))
    .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.pos - b.pos))
    .map(({ block }) => block);
}

// A shard file that a sync tool or a person copied (a "<shard> 2.md" conflict
// copy, a hand copy) repeats rows another shard already holds. Each copied row
// would tie with itself across two files, read as causally unordered, and stop
// every receipt stamped before the copy from counting. A copy starts with its
// source's first block (the file header and first row), so only files that
// start alike are compared, and a row two independent clones happen to write
// alike is never taken for a copy. Within such a group, a timestamped block
// found in two or more files is read ONCE, from the best of them: this clone's
// own shard, then a file with a shard name (`<host>-<token>.md`, so a conflict
// copy never lends its name or commit to a receipt), then the file with more
// timestamped blocks, then filename order.
// Repeats inside one file are not copies and stay. Returns, per shard, the
// block positions to skip. `ownShard` is only asked when a copy exists.
export const AUDIT_SHARD_FILE_RE = /^[a-z0-9][a-z0-9-]*-[a-z0-9]{1,32}\.md$/;

export function copiedAuditBlocks(
  shards: readonly AuditShardText[],
  ownShard: () => string | null,
): ReadonlySet<number>[] {
  const skip = shards.map(() => new Set<number>());
  if (shards.length < 2) return skip;
  // A claimed team Unit's local record (`<record>/.aidlc-engine/audit/<name>`)
  // is that checkout's whole log, and the tracked shard of the same name holds a
  // copy of the rows pin takes (auditFilePath): each such row is read once, from
  // the local record. The shard's one-line header rides in its first block, so
  // the compare leaves it out. The local record is never a sync tool's copy.
  const header = "# AI-DLC Audit Log\n";
  const unheaded = (block: string) => block.startsWith(header) ? block.slice(header.length) : block;
  const localRecords = new Set<number>();
  shards.forEach(({ shard, content }, local) => {
    const dir = dirname(shard);
    if (basename(dir) !== "audit" || basename(dirname(dir)) !== ENGINE_DIR) return;
    localRecords.add(local);
    const trackedPath = join(dirname(dirname(dir)), "audit", basename(shard));
    const tracked = shards.findIndex((other) => other.shard === trackedPath);
    if (tracked < 0) return;
    const held = new Set(
      auditShardBlocks(content).filter((block) => auditBlockField(block, "Timestamp") !== null).map(unheaded),
    );
    auditShardBlocks(shards[tracked].content).forEach((block, pos) => {
      if (auditBlockField(block, "Timestamp") !== null && held.has(unheaded(block))) skip[tracked].add(pos);
    });
  });
  const groups = new Map<string, number[]>();
  shards.forEach(({ content }, index) => {
    if (localRecords.has(index)) return;
    const end = content.search(/\r?\n---\r?\n/);
    const head = (end < 0 ? content : content.slice(0, end)).replace(/\r\n/g, "\n");
    if (auditBlockField(head, "Timestamp") === null) return;
    const members = groups.get(head);
    if (members) members.push(index);
    else groups.set(head, [index]);
  });
  let own: string | null | undefined;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    if (own === undefined) own = ownShard();
    const blocks = members.map((index) =>
      auditShardBlocks(shards[index].content).map((block) =>
        auditBlockField(block, "Timestamp") === null ? null : block
      )
    );
    const holders = new Map<string, Set<number>>();
    blocks.forEach((memberBlocks, member) => {
      for (const block of memberBlocks) {
        if (block === null) continue;
        const found = holders.get(block);
        if (found) found.add(member);
        else holders.set(block, new Set([member]));
      }
    });
    const counts = blocks.map((memberBlocks) => memberBlocks.filter((block) => block !== null).length);
    const isOwn = (member: number) => own !== null && basename(shards[members[member]].shard) === own;
    const isShardName = (member: number) => AUDIT_SHARD_FILE_RE.test(basename(shards[members[member]].shard));
    const order = members
      .map((_, member) => member)
      .sort((a, b) => {
        if (isOwn(a) !== isOwn(b)) return isOwn(a) ? -1 : 1;
        if (isShardName(a) !== isShardName(b)) return isShardName(a) ? -1 : 1;
        if (counts[a] !== counts[b]) return counts[b] - counts[a];
        return a - b;
      });
    const rank = new Map(order.map((member, position) => [member, position]));
    blocks.forEach((memberBlocks, member) => {
      memberBlocks.forEach((block, pos) => {
        const found = block === null ? undefined : holders.get(block);
        if (!found || found.size < 2) return;
        for (const holder of found) {
          if (rank.get(holder)! < rank.get(member)!) {
            skip[members[member]].add(pos);
            return;
          }
        }
      });
    });
  }
  return skip;
}

export interface AuditShardEvent {
  block: string;
  event: string;
  pos: number;
  shard: string;
  shardIndex: number;
  timestamp: string;
}

// Preserve shard identity while parsing audit rows. A concatenated audit buffer
// can preserve append order only within one shard; equal second-precision
// timestamps across shards are causally unordered and must not be resolved by
// filename position when authority or attempt freshness depends on the result.
// Split ONE shard's bytes into events, preserving append position. Factored out
// of readAuditShardEvents so a reader whose shard bytes do not come from the
// working tree shares this parser rather than reimplementing the block grammar:
// aidlc-attest.ts reads shards out of a git tree (`git cat-file`) to resolve a
// commit against the record as that commit carried it. Two copies of the
// `\n---\n` split and the Event/Timestamp filter would be free to drift, and a
// drifted audit parser silently changes which receipt counts as newest.
export function parseAuditShardEvents(
  content: string,
  shard: string,
  shardIndex: number,
  copied: ReadonlySet<number> = new Set(),
): AuditShardEvent[] {
  const rows: AuditShardEvent[] = [];
  const blocks = auditShardBlocks(content);
  const withdrawn = withdrawnTurnPositions(blocks);
  for (let pos = 0; pos < blocks.length; pos++) {
    if (copied.has(pos) || withdrawn.has(pos)) continue;
    const event = auditBlockField(blocks[pos], "Event");
    const timestamp = auditBlockField(blocks[pos], "Timestamp");
    if (!event || !timestamp) continue;
    rows.push({ block: blocks[pos], event, pos, shard, shardIndex, timestamp });
  }
  return rows;
}

export function readAuditShardEvents(
  projectDir: string,
  intent?: string,
  space?: string,
  unreadableShards?: string[],
  bind?: boolean,
): AuditShardEvent[] {
  const shards = auditShards(
    projectDir,
    intent,
    space,
    unreadableShards,
    bind,
  );
  // A vanished or refused shard is skipped; growth during read is tolerated.
  const texts = readAuditShardTexts(projectDir, shards, unreadableShards);
  const copied = copiedAuditBlocks(texts, () => knownAuditShardName(projectDir));
  return texts.flatMap(({ shard, content, shardIndex }, index) =>
    parseAuditShardEvents(content, shard, shardIndex, copied[index])
  );
}

/**
 * `_` cannot occur in a Bolt slug, so intent-scoped and legacy names are disjoint.
 * Legacy names are read-only compatibility identities, resolved only by provenance;
 * newly created Bolts always use the selected intent's registry identity.
 */
export const BOLT_INTENT_ID8_REGEX = /^[0-9a-f]{8}$/;

export function boltName(intentId8: string, slug: string): string {
  return `bolt-${intentId8}_${slug}`;
}

export function legacyBoltName(slug: string): string {
  return `bolt-${slug}`;
}

export function worktreesDir(projectDir: string): string {
  return join(projectDir, ".aidlc", "worktrees");
}

export function worktreePath(projectDir: string, intentId8: string, slug: string): string {
  return join(worktreesDir(projectDir), boltName(intentId8, slug));
}

export function legacyWorktreePath(projectDir: string, slug: string): string {
  return join(worktreesDir(projectDir), legacyBoltName(slug));
}

export function resolveAuditProjectPath(
  projectDir: string,
  recordedPath: string,
): string {
  if (recordedPath === "<project-dir>") return resolvePath(projectDir);
  if (
    recordedPath.startsWith("<project-dir>/") ||
    recordedPath.startsWith("<project-dir>\\")
  ) {
    return resolvePath(
      projectDir,
      recordedPath.slice("<project-dir>".length + 1),
    );
  }
  return isAbsolute(recordedPath)
    ? recordedPath
    : resolvePath(projectDir, recordedPath);
}

export function resolveAuditWorktreePath(
  projectDir: string,
  recordedPath: string,
): string {
  return resolveAuditProjectPath(projectDir, recordedPath);
}

export function sortAttemptEvents<T extends AuditShardEvent>(
  rows: ReadonlyArray<T>,
): T[] {
  return [...rows].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
    if (a.shard === b.shard) return a.pos - b.pos;
    if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
    return a.pos - b.pos;
  });
}

export function attemptEventDefinitelyBefore(
  earlier: AuditShardEvent,
  later: AuditShardEvent,
): boolean {
  if (earlier.shard === later.shard) return earlier.pos < later.pos;
  return earlier.timestamp < later.timestamp;
}

export function maximalAttemptEvents<T extends AuditShardEvent>(
  events: ReadonlyArray<T>,
): T[] {
  const maximal = events.filter(
    (candidate, index) =>
      !events.some(
        (other, otherIndex) =>
          otherIndex !== index &&
          attemptEventDefinitelyBefore(candidate, other),
      ),
  );
  if (maximal.length > 0 || events.length === 0) return maximal;
  // "Definitely before" mixes two orders (append position inside a shard, timestamp
  // across shards) and is therefore not transitive: three rows can form a cycle in
  // which every row has something after it, and the filter above empties. An empty
  // frontier is the most dangerous answer available, because every "after the
  // frontier" test is an `every` call and passes vacuously, so no floor at all reads
  // as "everything is in this attempt". Fall back to the timestamp-maximal rows,
  // which is always non-empty and is the coarser of the two orders.
  let latest = events[0].timestamp;
  for (const event of events) if (event.timestamp > latest) latest = event.timestamp;
  return events.filter((event) => event.timestamp === latest);
}

// The audit events that close a DECISION_RECORDED. `aidlc-log answer` answers
// an ordinary question with QUESTION_ANSWERED, but a Consolidated Summary
// Confirmation, an approved verification command, an approved construction
// policy and a Plan Approval recorded through `aidlc-log answer --checkpoint
// plan-approval` (the legacy Kiro IDE picker path; the engine-asked flow logs
// no DECISION_RECORDED) are each opened by DECISION_RECORDED and approved with
// their own event. Request Changes uses QUESTION_ANSWERED for verification,
// policy and plan approval; summary confirmation keeps its own event.
// Each of these closes whichever decision is open.
export const DECISION_CLOSING_EVENTS: ReadonlySet<string> = new Set([
  "QUESTION_ANSWERED",
  "SUMMARY_CONFIRMATION_RECORDED",
  "VERIFICATION_COMMAND_RECORDED",
  "CONSTRUCTION_POLICY_RECORDED",
  "PLAN_APPROVAL_RECORDED",
]);

// Two checkpoints are answered by a gate row instead: `bolt swarm-checkpoint
// --action ask` opens "Swarm Batch Approval" and `approve`/`reject` close it
// with GATE_APPROVED / GATE_REJECTED (Checkpoint: swarm-batch, same Batch
// number); `bolt checkpoint --action ask` opens "Construction Unit Approval"
// and closes it the same way (Checkpoint: construction-unit or
// walking-skeleton, same Unit and Kind). GATE_APPROVED / GATE_REJECTED also end
// ordinary stage gates and other Units' checkpoints, so a gate row closes a
// decision only when it belongs to that decision's own checkpoint and matches
// the Fingerprint of the evidence presented, when recorded.
export const GATE_ANSWERED_DECISION_CHECKPOINTS: Readonly<
  Record<string, { readonly gateCheckpoints: readonly string[]; readonly key: string }>
> = {
  "Swarm Batch Approval": { gateCheckpoints: ["swarm-batch"], key: "Batch number" },
  "Construction Unit Approval": {
    gateCheckpoints: ["construction-unit", "walking-skeleton"],
    key: "Unit",
  },
};
export const DECISION_GATE_ANSWER_EVENTS: ReadonlySet<string> = new Set([
  "GATE_APPROVED",
  "GATE_REJECTED",
]);
// Every event a decision/answer reader must look at.
export const DECISION_PAIRING_EVENTS: ReadonlySet<string> = new Set([
  "DECISION_RECORDED",
  ...DECISION_CLOSING_EVENTS,
  ...DECISION_GATE_ANSWER_EVENTS,
]);

// True when `event` (with audit block `eventBlock`) answers the open decision
// `openDecision` (its DECISION_RECORDED block, or null when none is open).
export function decisionAnsweredBy(
  openDecision: string | null,
  event: string,
  eventBlock: string,
): boolean {
  if (DECISION_CLOSING_EVENTS.has(event)) return true;
  if (openDecision === null || !DECISION_GATE_ANSWER_EVENTS.has(event)) return false;
  const checkpoint = auditBlockField(openDecision, "Checkpoint") ?? "";
  if (!Object.hasOwn(GATE_ANSWERED_DECISION_CHECKPOINTS, checkpoint)) return false;
  const rule = GATE_ANSWERED_DECISION_CHECKPOINTS[checkpoint];
  const gateCheckpoint = auditBlockField(eventBlock, "Checkpoint");
  if (gateCheckpoint === null || !rule.gateCheckpoints.includes(gateCheckpoint)) return false;
  const want = auditBlockField(openDecision, rule.key);
  if (want === null || want !== auditBlockField(eventBlock, rule.key)) return false;
  if (checkpoint === "Construction Unit Approval") {
    const kind = auditBlockField(openDecision, "Kind");
    const expected = kind === "unit" ? "construction-unit"
      : kind === "skeleton" ? "walking-skeleton" : null;
    if (kind !== null && gateCheckpoint !== expected) return false;
  }
  // Preserve matching for rows without a fingerprint, but never ignore one
  // that was recorded: a receipt for earlier evidence cannot answer it.
  const fingerprint = auditBlockField(openDecision, "Fingerprint");
  return fingerprint === null || fingerprint === auditBlockField(eventBlock, "Fingerprint");
}

// One step of the decision/answer pairing every reader shares
// (hasPendingDecision in aidlc-lib.ts, hasPendingDecisionAtGate in
// aidlc-log.ts): the open DECISION_RECORDED block after `event`, or null when
// nothing is open. An unrelated row leaves the open decision as it was.
export function nextOpenDecision(
  openDecision: string | null,
  event: string,
  eventBlock: string,
): string | null {
  if (event === "DECISION_RECORDED") return eventBlock;
  return decisionAnsweredBy(openDecision, event, eventBlock) ? null : openDecision;
}

/** The DECISION_RECORDED field naming which of the engine's own questions a row is. */
export const QUESTION_KIND_FIELD = "Question Kind";

export interface UnitScopeStamp {
  version: 1;
  space: string;
  intent_uuid: string;
  intent_id8: string;
  unit: string;
  owner: string;
  generation: number;
  nonce: string;
  claim_ref: string;
  claim_oid: string;
  claimed_from_oid: string;
  integration_ref: string;
  gate_rhythm: "per-stage" | "unit-end";
  audit_shard?: string;
}

// Under aidlc/.aidlc-engine/, as the other Unit files of this checkout.
export const UNIT_SCOPE_FILE = "units/claimed.json";

export function unitScopePath(projectDir: string): string {
  return workspaceEngineFile(projectDir, UNIT_SCOPE_FILE);
}

export function readUnitScopeStamp(projectDir: string): UnitScopeStamp | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(unitScopePath(projectDir), "utf-8"),
    );
    if (parsed === null || typeof parsed !== "object") return null;
    const stamp = parsed as Partial<UnitScopeStamp>;
    if (
      stamp.version !== 1 ||
      typeof stamp.space !== "string" ||
      typeof stamp.intent_uuid !== "string" ||
      typeof stamp.intent_id8 !== "string" ||
      typeof stamp.unit !== "string" ||
      typeof stamp.owner !== "string" ||
      !Number.isInteger(stamp.generation) ||
      (stamp.generation ?? 0) < 1 ||
      typeof stamp.nonce !== "string" ||
      typeof stamp.claim_ref !== "string" ||
      typeof stamp.claim_oid !== "string" ||
      typeof stamp.claimed_from_oid !== "string" ||
      typeof stamp.integration_ref !== "string" ||
      (stamp.gate_rhythm !== "per-stage" && stamp.gate_rhythm !== "unit-end") ||
      (stamp.audit_shard !== undefined &&
        (typeof stamp.audit_shard !== "string" ||
          !/^[A-Za-z0-9._-]+\.md$/.test(stamp.audit_shard)))
    ) {
      return null;
    }
    return stamp as UnitScopeStamp;
  } catch {
    return null;
  }
}

export function applicableTeamUnitScopeStamp(
  projectDir: string,
  stateContent?: string,
): UnitScopeStamp | null {
  let state = stateContent;
  try {
    state ??= readStateFile(projectDir);
  } catch {
    return null;
  }
  if (!isTeamUnitOwnership(state)) return null;
  const stamp = readUnitScopeStamp(projectDir);
  if (!stamp) return null;
  const space = activeSpace(projectDir);
  const intentUuid = activeIntentUuid(projectDir, space);
  if (
    !intentUuid ||
    stamp.space !== space ||
    stamp.intent_uuid !== intentUuid
  ) {
    return null;
  }
  if (scopeStampLanded(projectDir, state, stamp)) return null;
  return stamp;
}

// Bolt slug shape: lowercase letter, then lowercase letters / digits / hyphens.
// Centralised here (previously duplicated as SLUG_RE in aidlc-worktree.ts and
// SLUG_REGEX in aidlc-audit.ts) so a future tightening lands once. Stage and
// artifact slugs in stage-schema.ts are a separate domain and keep their own
// regex.
export const BOLT_SLUG_REGEX = /^[a-z][a-z0-9-]*$/;
export const BOLT_SLUG_MAX_LENGTH = 64;

// Validate a Bolt slug against shape + length. Returns null on success or a
// human-readable error string on failure. Pure — callers route through their
// preferred error mechanism (jsonError, throw, etc.).
export function validateBoltSlug(slug: string): string | null {
  if (!slug) {
    return "Bolt slug is empty";
  }
  if (slug.length > BOLT_SLUG_MAX_LENGTH) {
    return `Bolt slug "${slug.slice(0, 32)}..." is ${slug.length} chars; max is ${BOLT_SLUG_MAX_LENGTH}`;
  }
  if (!BOLT_SLUG_REGEX.test(slug)) {
    return `Invalid Bolt slug "${slug}" - must match ${BOLT_SLUG_REGEX} (lowercase letter, then lowercase letters/digits/hyphens)`;
  }
  return null;
}

// The autonomous swarm composes Bolt/worktree primitives whose slug contract is
// deliberately narrower than the legacy Unit-name contract. Preserve modern
// lowercase kebab names byte-for-byte; map any other safe legacy Unit name to a
// deterministic, readable, collision-resistant internal slug. The original
// Unit name remains the user/audit identity.
export function boltSlugForUnit(name: string): string {
  const unitNameError = validateUnitName(name);
  if (unitNameError) throw new Error(unitNameError);
  if (validateBoltSlug(name) === null) return name;

  const digest = createHash("sha256").update(name).digest("hex").slice(0, 16);
  let stem = name
    .toLowerCase()
    .replace(/[._]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(stem)) stem = `unit-${stem}`;
  stem = stem.slice(0, BOLT_SLUG_MAX_LENGTH - digest.length - 1).replace(/-+$/g, "");
  return `${stem}-${digest}`;
}

export function readStateFile(projectDir: string, intent?: string, space?: string): string {
  const path = stateFilePath(projectDir, intent, space);
  if (!existsSync(path)) {
    throw new Error(`State file not found: ${path}`);
  }
  return readFileSync(path, "utf-8");
}

export function writeStateFile(projectDir: string, content: string, intent?: string, space?: string): void {
  refuseEngineObserverWrite("writeStateFile");
  const path = stateFilePath(projectDir, intent, space);
  // A read-only aidlc-state.md is a deliberate write barrier the state tool
  // must honour (a corrupt/locked workspace must fail loud, not silently
  // advance — see the t47/t77 read-only-state failure-injection tests).
  // writeFileAtomic uses tmp+rename, and POSIX rename overwrites a read-only
  // TARGET (it only needs directory-write permission), so it would bypass that
  // barrier. Preserve the bare-writeFileSync EACCES semantics by refusing up
  // front when the target exists but is not writable.
  // The state as it was, for the state-write record only: read bounded and only
  // as a regular file; anything else skips the record, never the write.
  let previous: string | null = null;
  let recordable = true;
  if (existsSync(path)) {
    accessSync(path, fsConstants.W_OK);
    try {
      previous = readRegularFileNoFollowOrThrow(path, "state file", STATE_WRITES_MAX_STATE_BYTES).toString("utf-8");
    } catch {
      recordable = false;
    }
  }
  // Ensure the record dir's parent chain exists before the atomic write — a
  // per-intent record dir's parents (aidlc/spaces/<sp>/intents/<slug>-<id8>/)
  // may not exist yet on first write; the flat fallback's aidlc-docs/ is created
  // by the init scaffolder, but mkdir-recursive is idempotent so it's safe for
  // both layouts.
  else mkdirSync(dirname(path), { recursive: true });
  // Atomic write (tmp + rename) so a crash mid-write can never leave a
  // half-written state file a concurrent reader would see torn. Lost-update
  // safety for the read-modify-write handlers (withAuditLock wrapping) is a
  // separate, larger change tracked as a follow-up; this reroute is the
  // torn-write half and benefits every caller unconditionally.
  writeFileAtomic(path, content);
  if (recordable) recordStateWrite(path, previous, content);
}
//
// The last few writes that moved the state digest while a step was issued,
// beside the state in the engine dir (machine-local, gitignored): when, which
// AI-DLC command, and which state lines moved. A step out of date because the state moved names those
// writes, but only when the record accounts for every write between the step
// and now. Best effort: it never fails or slows a state write's outcome.
const STATE_WRITES_FILE = "state-writes.json";
const STATE_WRITES_KEPT = 8;
const STATE_WRITES_MAX_BYTES = 64 * 1024;
const STATE_WRITES_MAX_STATE_BYTES = 1024 * 1024;

export interface StateWrite {
  at: string; by: string; before: string; after: string; changed: string[];
}

// The record's path, or null when the engine dir beside the state is not a
// real directory: a link there could redirect every read and write elsewhere.
export function stateWritesPath(statePath: string): string | null {
  const engine = engineDirFor(dirname(statePath));
  try {
    return lstatSync(engine).isDirectory() ? join(engine, STATE_WRITES_FILE) : null;
  } catch {
    return null;
  }
}

// The words of a state command run inside a report's process (runStateCommand
// in aidlc-state.ts), as a child would have them in process.argv from its
// second word on; null outside such a call.
let runningStateCommandArgv: readonly string[] | null = null;

export function setRunningStateCommandArgv(argv: readonly string[] | null): void {
  runningStateCommandArgv = argv;
}

// The command's own words (the tool file and its lowercase verbs), never its
// arguments: those can carry a person's text.
function stateWriterWords(): string | null {
  const words: string[] = [];
  for (const [index, arg] of (runningStateCommandArgv ?? process.argv.slice(1)).entries()) {
    const word = index === 0 ? basename(arg) : arg;
    if (!/^[a-z][a-z0-9._-]{0,39}$/.test(word)) break;
    words.push(word);
    if (words.length === 4) break;
  }
  return words.length > 0 ? words.join(" ").slice(0, 80).trim() : null;
}

function stateLineLabel(line: string): string {
  const clean = (text: string) => text.replace(/[^A-Za-z0-9 ._/()-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const field = /^- \*\*([^*]+)\*\*:/.exec(line);
  const checkbox = /^\s*- \[[^\]]*\] ([a-z][a-z0-9-]*)/.exec(line);
  const label = field
    ? clean(field[1])
    : checkbox
      ? clean(`${checkbox[1]} checkbox`)
      : line.startsWith("## ")
        ? clean(`section ${line.slice(3)}`)
        : "";
  return /^[A-Za-z0-9]/.test(label) ? label : "other line";
}

function changedStateLines(before: string, after: string): string[] {
  const was = new Set(projectStateForDigest(before).split("\n"));
  const now = new Set(projectStateForDigest(after).split("\n"));
  const labels = new Set<string>();
  for (const line of now) if (!was.has(line)) labels.add(stateLineLabel(line));
  for (const line of was) if (!now.has(line)) labels.add(stateLineLabel(line));
  return [...labels].slice(0, OUT_OF_DATE_MAX_CHANGED);
}

export function readStateWrites(statePath: string): StateWrite[] {
  try {
    const path = stateWritesPath(statePath);
    if (path === null || !existsSync(path)) return [];
    // Bounded, regular files only: a link, FIFO or device here reads as no record.
    const bytes = readRegularFileNoFollowOrThrow(path, "state-write record", STATE_WRITES_MAX_BYTES);
    const parsed: unknown = JSON.parse(bytes.toString("utf-8"));
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is StateWrite =>
        isPlainObject(entry) && typeof entry.at === "string" && typeof entry.by === "string" &&
        OUT_OF_DATE_TEXT.test(entry.by) && /^[0-9a-f]{64}$/.test(String(entry.before)) &&
        /^[0-9a-f]{64}$/.test(String(entry.after)) && Array.isArray(entry.changed) &&
        entry.changed.every((line) => typeof line === "string" && OUT_OF_DATE_TEXT.test(line)))
      : [];
  } catch {
    return [];
  }
}

function recordStateWrite(statePath: string, previous: string | null, content: string): void {
  try {
    const before = stateDigest(previous ?? "");
    const after = stateDigest(content);
    const by = stateWriterWords();
    // A write that moved only the cache layer leaves every issued step current.
    if (before === after || by === null) return;
    // Only beside an issued step: with no marker there is no step to go out of
    // date, and the record never creates the first file in the engine dir.
    const path = stateWritesPath(statePath);
    if (path === null || !existsSync(join(dirname(path), ACTIVE_DIRECTIVE_MARKER))) return;
    const writes = [
      ...readStateWrites(statePath),
      { at: isoTimestamp(), by, before, after, changed: changedStateLines(previous ?? "", content) },
    ].slice(-STATE_WRITES_KEPT);
    writeFileAtomic(path, `${JSON.stringify(writes, null, 2)}\n`);
  } catch {
    // A diagnostic record never fails the state write it describes.
  }
}

// --- Field reading/writing ---

export function getField(content: string, field: string): string | null {
  // Match: - **Field Name**: value
  // Use [ \t]* instead of \s* so a field with an empty value returns "" (not
  // the next bullet line — \s matches \n in JS regex, which would let the
  // pattern cross into the next line).
  const regex = new RegExp(
    `^- \\*\\*${escapeRegex(field)}\\*\\*:[ \\t]*(.*)$`,
    "m"
  );
  const match = content.match(regex);
  return match ? match[1].trim() : null;
}
export const UNIT_OWNERSHIP_FIELD = "Unit Ownership";

export function isTeamUnitOwnership(stateContent: string | null): boolean {
  return !!stateContent && getField(stateContent, UNIT_OWNERSHIP_FIELD)?.trim() === "team";
}

export function setField(content: string, field: string, value: string): string {
  // [ \t]* instead of \s* so an empty value doesn't let the regex eat the
  // following line. .* with the m flag does not cross lines on its own, but
  // \s* preceding it would consume the trailing \n. The replacement is a
  // function so a `$1`, `$&` or `$'` in the value is written as typed.
  const regex = new RegExp(
    `^(- \\*\\*${escapeRegex(field)}\\*\\*:)[ \\t]*.*$`,
    "m"
  );
  if (regex.test(content)) {
    return content.replace(regex, (_line, label: string) => `${label} ${value}`);
  }
  return content;
}

// Which way a jump to `target` moves the work from `current`, its Current
// Stage (state-init before one is recorded), in the stage graph's `order`.
// The jump tool and the guard's recovery remedies both read it here, so they
// agree on which restart would jump the work forward.
export function jumpDirection(
  order: readonly { slug: string }[],
  current: string | null,
  target: string,
): "forward" | "backward" | "redo" {
  const at = (slug: string): number => order.findIndex((stage) => stage.slug === slug);
  const from = at(current || "state-init");
  const to = at(target);
  return to > from ? "forward" : to < from ? "backward" : "redo";
}

// --- Checkbox operations ---

export interface CheckboxLine {
  slug: string;
  state: CheckboxState;
  suffix: string; // e.g., "EXECUTE" or "SKIP: reason"
}

export function parseCheckboxes(content: string): CheckboxLine[] {
  const results: CheckboxLine[] = [];
  const regex = /^- \[([ xSR?-])\] (\S+)\s*—\s*(.*)$/gm;
  let match: RegExpExecArray | null = regex.exec(content);
  while (match !== null) {
    const marker = match[1];
    let state: CheckboxState;
    switch (marker) {
      case " ":
        state = "pending";
        break;
      case "-":
        state = "in-progress";
        break;
      case "?":
        state = "awaiting-approval";
        break;
      case "R":
        state = "revising";
        break;
      case "x":
        state = "completed";
        break;
      case "S":
        state = "skipped";
        break;
      default:
        state = "pending";
    }
    results.push({ slug: match[2], state, suffix: match[3].trim() });
    match = regex.exec(content);
  }
  return results;
}

export function setCheckbox(
  content: string,
  slug: string,
  newState: CheckboxState
): string {
  const marker = CHECKBOX_MAP[newState];
  // Match any checkbox state for this slug
  const regex = new RegExp(
    `^(- )\\[[ xSR?-]\\]( ${escapeRegex(slug)} —)`,
    "m"
  );
  return content.replace(regex, `$1${marker}$2`);
}

// --- Timestamp ---

export function isoTimestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

// The reason the engine's skip step hands the agent for a stage the person
// asked to skip where it stands (orchestrate's planChangeDirective). report
// and the state tool read it back: that skip is the person's, so a stage that
// must run, or one waiting at its own question, is skipped as they asked.
export const PERSON_ASKED_SKIP_REASON = "the person asked to skip it";

// Whether a skip's reason is the person's: the engine's token, as the step
// names it or with words after it: the person's own, which recompose and report copy
// from the message they named the skip in, or the agent's.
export function isPersonAskedSkipReason(reason: string | null | undefined): boolean {
  return reason?.startsWith(PERSON_ASKED_SKIP_REASON) === true;
}

// A skip's reason as a line the person reads, or the agent says, shows it: for
// the person's own skip, the engine's token alone. Their words after it stay in
// the record only.
export function shownSkipReason(reason: string): string {
  return isPersonAskedSkipReason(reason) ? PERSON_ASKED_SKIP_REASON : reason;
}

// Lines the person must hear that the engine puts on a step the agent passes
// through without speaking (the print that creates the work, the reply to
// "new project or existing code"). They are kept for this chat and said, in
// order, with the next step the agent speaks from. That step marks them handed
// and they ride no later step; the next step the agent speaks from clears them,
// and until then a skip the agent reports of the stage it left, for any reason,
// comes with bringBackHandedPersonLines, which sets them waiting again: the agent
// left that step before the person wrote again. An older AI-DLC reading the
// record says such a line once more. They belong to
// the person's current turn, and a line still waiting when that turn ends is
// carried into the next one (carryPendingPersonLines, from the prompt hook and
// from creation), so one the person has not heard yet is not lost because they
// answered something in between; its age ends the wait (personLineAged), and
// nothing surfaces in another chat. The same file keeps,
// per work, the lines this chat has already heard that the engine would
// otherwise repeat (a finished stage that is out of date).
//
// A line kept for the reply (forReply) comes from a checkpoint the agent
// approved itself under Continue automatically, where the next step it speaks
// from is still the middle of a long turn, or from a Unit's checkpoint question
// (withOpenPointsLine in aidlc-bolt.ts), where the question's box shows it. It
// rides every step the agent speaks from, so the step it stops on carries it
// whenever the turn ends, and goes only once the person has written after a step
// carried it (the prompt hook's carry); it has no age limit.
//
// A line its writer marks `tool`, and every line kept for the reply, is one a
// hook may show the person itself where the host draws a hook's line
// (gateNoticesInBox): the hook takes it off the waiting lines before it prints
// it, and no step hands out a line a hook is still to show. There a box often ends the
// turn with no message before it, so a line handed to the agent for its last
// message was never read. Everywhere else, and to an engine that does not know
// the mark, it is an ordinary line and rides a step.
//
// The agent is handed nothing of a line a hook shows, and the person may answer
// it ("yes, fix them"). So the line stays in `said` behind SHOWN_MARK until they
// write again, and the message hook hands it to the agent with what they wrote
// (changeShownPersonLines). A line shown is not counted as heard. An older AI-DLC
// keeps such an entry and says nothing of it.
const PENDING_PERSON_LINES_MAX_AGE_MS = 15 * 60 * 1000;
// The opening words of the line on a build that starts without the check of the
// project's files; aidlc-source-offer.ts builds the offer that waits from them.
export const UNCHECKED_BUILD_LEAD = "Building without a check of the project's files: ";
// Whether a waiting line has waited too long to be said. A line kept for the
// reply never has. Nor has the offer to leave a folder out that a build's start
// keeps: that build outlasts the limit in the very project the offer is for, and
// the offer is what the line is for. It is the one line told by its words: a
// second that wants no age is a matter of a mark in the record, which is the
// maintainer's to decide by name.
function personLineAged({ line, at, reply }: PendingPersonLine, now: number): boolean {
  return reply !== true && !line.startsWith(UNCHECKED_BUILD_LEAD) && now - at > PENDING_PERSON_LINES_MAX_AGE_MS;
}
const PERSON_LINES_SAID_MAX = 20;
const SHOWN_MARK = "shown\u0000";

interface PendingPersonLine {
  line: string;
  at: number;
  // The person's turn the line belongs to.
  turn: string;
  // Kept for the reply the person reads: said until the person writes again.
  reply?: true;
  // A step carried this line in the turn it belongs to: a reply line keeps
  // riding, an ordinary one rides no later step.
  handed?: true;
  // A hook may show it to the person itself.
  tool?: true;
}

interface PendingPersonLines {
  lines: PendingPersonLine[];
  // Lines this chat already heard on this work, and behind SHOWN_MARK those a
  // hook showed the person since they last wrote.
  said: string[];
}

export function pendingPersonLinesPath(projectDir: string, sessionId: string): string {
  const recordPath = sessionRecordPath(projectDir, sessionId);
  return recordPath ? `${recordPath}.person-lines` : "";
}

// The selected work, and the person's current turn on it as the prompt hook
// marks it.
function personTurnAndWork(projectDir: string): { turn: string; work: string } {
  try {
    const selection = resolveWorkflowSelection(projectDir);
    if (!selection.intent) return { turn: "none", work: "none" };
    const work = `${selection.space}/${selection.intent}`;
    try {
      return { turn: String(statSync(humanTurnMarkerPath(projectDir, selection.intent, selection.space)).mtimeMs), work };
    } catch {
      return { turn: "none", work };
    }
  } catch {
    return { turn: "none", work: "none" };
  }
}

function readPendingPersonLines(path: string, turn: string, work: string, text?: string): PendingPersonLines {
  try {
    const saved = JSON.parse(text ?? readFileSync(path, "utf-8")) as { work?: unknown; lines?: unknown; said?: unknown };
    const now = Date.now();
    const lines = (Array.isArray(saved.lines) ? saved.lines : []).filter((entry): entry is PendingPersonLine => {
      if (!entry || typeof entry !== "object") return false;
      const { line, at, turn: lineTurn } = entry as Partial<PendingPersonLine>;
      if (typeof line !== "string" || typeof at !== "number") return false;
      return lineTurn === turn && !personLineAged(entry as PendingPersonLine, now);
    });
    const said = saved.work === work && Array.isArray(saved.said)
      ? saved.said.filter((line): line is string => typeof line === "string")
      : [];
    return { lines, said };
  } catch {
    return { lines: [], said: [] };
  }
}

function writePendingPersonLines(projectDir: string, path: string, work: string, saved: PendingPersonLines): void {
  if (saved.lines.length === 0 && saved.said.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(sessionsDir(projectDir), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ work, ...saved })}\n`, "utf-8");
}

function shownIn(said: readonly string[]): string[] {
  return said.filter((entry) => entry.startsWith(SHOWN_MARK)).map((entry) => entry.slice(SHOWN_MARK.length));
}

// `said` with `shown` as its shown lines, after the heard ones: each once, in the
// order last shown.
function saidWithShown(said: readonly string[], shown: readonly string[]): string[] {
  return [
    ...said.filter((entry) => !entry.startsWith(SHOWN_MARK)),
    ...shown.filter((line, index) => shown.lastIndexOf(line) === index).map((line) => `${SHOWN_MARK}${line}`),
  ].slice(-PERSON_LINES_SAID_MAX);
}

// Keep the lines for the next step the agent speaks from. False when they
// could not be kept, so the caller says them on its own step instead.
export function addPendingPersonLines(
  projectDir: string,
  sessionId: string,
  lines: readonly string[],
  options: { forReply?: boolean; tool?: boolean } = {},
): boolean {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  const added = lines.filter((line) => line.trim().length > 0);
  if (!path || added.length === 0) return false;
  const { turn, work } = personTurnAndWork(projectDir);
  try {
    const saved = readPendingPersonLines(path, turn, work);
    const at = Date.now();
    for (const line of added) {
      saved.lines.push({
        line, at, turn,
        ...(options.forReply ? { reply: true as const } : {}),
        ...(options.tool ? { tool: true as const } : {}),
      });
    }
    writePendingPersonLines(projectDir, path, work, saved);
    return true;
  } catch {
    return false;
  }
}

// One line kept for the reply that stands for several happenings (the stages
// Construction finished over open review points): a later one replaces the line
// still waiting, which `joins` knows by its words, with one that says them all.
// `at` is when this one happened (Infinity adds none, to say the waiting line
// anew); the line keeps the time of the first it stands for, and `build` gets
// that time and says every one since, or null when there is nothing left to say.
// False when it could not be kept, as above.
export function joinReplyLine(
  projectDir: string,
  sessionId: string,
  at: number,
  joins: (line: string) => boolean,
  build: (since: number) => string | null,
): boolean {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path) return false;
  const { turn, work } = personTurnAndWork(projectDir);
  try {
    const saved = readPendingPersonLines(path, turn, work);
    const waits = (entry: PendingPersonLine): boolean => entry.reply === true && joins(entry.line);
    const since = Math.min(at, ...saved.lines.filter(waits).map((entry) => entry.at));
    if (since === Number.POSITIVE_INFINITY) return true;
    const line = build(since);
    const lines = [
      ...saved.lines.filter((entry) => !waits(entry)),
      ...(line === null ? [] : [{ line, at: since, turn, reply: true as const }]),
    ];
    writePendingPersonLines(projectDir, path, work, { lines, said: saved.said });
    return true;
  } catch {
    return false;
  }
}

// The lines waiting for the next step the agent speaks from; with `replyOnly`
// (a question the agent logs before asking it) only those kept for the reply,
// with `ordinaryOnly` (the question box at a gate) only the others.
// `said()` marks the lines handed out once the step carries them: an ordinary
// one then rides no later step and goes with the next step that calls `said()`,
// a reply line keeps riding the steps until the person writes; until then every
// line stays waiting. What was written to the record
// after the read (a line a command queued while its output was relayed, a
// carry, a heard mark) stays as written. `tool: "leave"` (where a hook shows
// the marked lines) leaves out every line kept for the reply, which a hook shows
// (showReplyLinesWithThisCall), and a marked line this command wrote, which
// the shell hook after it shows; one an earlier command left (its hook did not
// run, or waited beside an engine error) rides this step as any line does. `tool:
// "only"` hands the marked ones to the hook, which takes them (`take()`) before
// it prints them. `lead` keeps `tool` to the lines marked `tool` that open with
// it, never one kept for the reply, where a hook shows only those. `carried` (a
// prompt hook that ran `next` ahead of the agent
// and wrote its step) keeps to the lines that step carried, queued by the time
// that `next` ended: one of its notices, or within its narration (where a line
// said as the stage comes is joined). `over` names a line with nothing left to
// say (an offer whose folder is left out by now): this read does not hand it
// out, and its `said()` takes it off the record. `which` keeps to the lines it
// accepts; the others stay waiting as they are.
export function pendingPersonLines(
  projectDir: string,
  sessionId: string,
  options: {
    replyOnly?: boolean;
    ordinaryOnly?: boolean;
    tool?: "leave" | "only";
    lead?: string;
    carried?: { notices: readonly string[]; narration: string; by: number };
    over?: (line: string) => boolean;
    which?: (line: string) => boolean;
  } = {},
): { lines: string[]; reply: boolean; said(): void; take(as?: { shown: (line: string) => boolean }): string[] } {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  const none = { lines: [], reply: false, said: () => {}, take: () => [] };
  if (!path || !existsSync(path)) return none;
  const { turn, work } = personTurnAndWork(projectDir);
  const record = (): string => {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return "";
    }
  };
  const raw = (text: string): { work?: unknown; lines?: unknown; said?: unknown } => {
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed !== null && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };
  const entries = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const read = record();
  const saved = readPendingPersonLines(path, turn, work, read);
  // When this command started: a line written since is its own.
  const started = Date.now() - process.uptime() * 1000;
  const marked = (entry: PendingPersonLine): boolean => options.lead === undefined
    ? entry.tool === true || entry.reply === true
    : entry.tool === true && entry.line.startsWith(options.lead);
  const hookShows = (entry: PendingPersonLine): boolean => marked(entry) && (entry.reply === true || entry.at >= started);
  const leftBehind = (entry: PendingPersonLine): boolean =>
    (entry.handed === true && entry.reply !== true) || options.over?.(entry.line) === true;
  const handed = saved.lines.filter((entry) =>
    !leftBehind(entry) && options.which?.(entry.line) !== false &&
    (options.ordinaryOnly === true ? entry.reply !== true : entry.reply === true || options.replyOnly !== true) &&
    (options.tool === undefined || (options.tool === "only" ? marked(entry) : !hookShows(entry))) &&
    (options.carried === undefined ||
      (entry.at <= options.carried.by &&
        (options.carried.notices.includes(entry.line) || options.carried.narration.includes(entry.line)))));
  const afterThisStep = (entry: PendingPersonLine): PendingPersonLine | null =>
    leftBehind(entry) ? null : handed.includes(entry) ? { ...entry, handed: true as const } : entry;
  return {
    lines: handed.map((entry) => entry.line),
    // Whether a line kept for the reply is among them.
    reply: handed.some((entry) => entry.reply === true),
    said: () => {
      // A record that could not be read is left as it is, and one this step
      // changes nothing in.
      if (read === "" || (handed.length === 0 && !saved.lines.some(leftBehind))) return;
      try {
        const waiting = saved.lines.map(afterThisStep).filter((entry): entry is PendingPersonLine => entry !== null);
        const now = record();
        if (now === read) {
          writePendingPersonLines(projectDir, path, work, { lines: waiting, said: saved.said });
          return;
        }
        // Each entry as read becomes what `waiting` made of it (marked when this
        // step hands it, gone when an earlier step did, or out of this turn or
        // past its age); an entry the read never saw, or one changed since,
        // stays as it is now.
        const becomes = new Map<string, Array<PendingPersonLine | null>>();
        for (const entry of saved.lines) {
          const key = JSON.stringify(entry);
          becomes.set(key, [...(becomes.get(key) ?? []), afterThisStep(entry)]);
        }
        const seen = new Map<string, number>();
        for (const entry of entries(raw(read).lines)) {
          const key = JSON.stringify(entry);
          seen.set(key, (seen.get(key) ?? 0) + 1);
        }
        const current = raw(now);
        const lines: PendingPersonLine[] = [];
        for (const entry of entries(current.lines)) {
          const key = JSON.stringify(entry);
          const left = seen.get(key) ?? 0;
          if (left === 0) {
            lines.push(entry as PendingPersonLine);
            continue;
          }
          seen.set(key, left - 1);
          const next = becomes.get(key)?.shift();
          if (next) lines.push(next);
        }
        writePendingPersonLines(projectDir, path, typeof current.work === "string" ? current.work : work, {
          lines,
          said: entries(current.said).filter((line): line is string => typeof line === "string"),
        });
      } catch {
        /* the next step says them again rather than never */
      }
    },
    // The handed lines still waiting on the record, taken off the waiting ones
    // before a hook prints them. The take holds the workspace's audit lock, so a second hook reads
    // the record after the first wrote and finds them gone; a lock another
    // command still holds after a short wait (six tries, 20 ms apart) takes
    // nothing, and the lines wait for the next call. The record is rewritten in
    // place with what is on it then, a line written since the read included,
    // less the lines taken, so a failure part way takes nothing. `shown` says which
    // of them the hook goes on to print, and those are kept as shown to the person;
    // without it the take writes no mark: the log
    // command's line was read by nobody, and a box's lines were marked as it was
    // filled.
    take: (as) => {
      if (read === "" || handed.length === 0) return [];
      try {
        return withAuditLock(projectDir, () => {
          const now = record();
          if (now === "") return [];
          const current = raw(now);
          const wanted = new Map<string, number>();
          for (const entry of handed) {
            const key = JSON.stringify(entry);
            wanted.set(key, (wanted.get(key) ?? 0) + 1);
          }
          const taken: string[] = [];
          const kept: PendingPersonLine[] = [];
          for (const entry of entries(current.lines)) {
            const key = JSON.stringify(entry);
            const left = wanted.get(key) ?? 0;
            if (left === 0) {
              kept.push(entry as PendingPersonLine);
              continue;
            }
            wanted.set(key, left - 1);
            taken.push((entry as PendingPersonLine).line);
          }
          if (taken.length === 0) return [];
          const said = entries(current.said).filter((line): line is string => typeof line === "string");
          writePendingPersonLines(projectDir, path, typeof current.work === "string" ? current.work : work, {
            lines: kept,
            said: as === undefined ? said : saidWithShown(said, [...shownIn(said), ...taken.filter(as.shown)]),
          });
          return taken;
        }, undefined, undefined, 5, 20);
      } catch {
        return [];
      }
    },
  };
}

/**
 * Keep the lines the person has not heard yet when what they are keyed to moves
 * on: this chat starts new work (creation selects the new record), or the person
 * takes another turn before any step said them (they answered a question the
 * agent asked of its own accord, which is how a switch line went unsaid on Kiro
 * CLI). Either way the line is still about what they just asked for, so it
 * follows them and the next step the agent speaks from says it. Each line keeps
 * the time it was first queued, so its age still ends its wait (personLineAged).
 */
export function carryPendingPersonLines(
  projectDir: string,
  sessionId: string | null,
  // The person wrote (the prompt hook): a reply line a step carried in the turn
  // that just ended was said there, so it goes; one no step carried follows them.
  // An ordinary line a step carried goes either way.
  options: { afterPrompt?: boolean } = {},
): void {
  if (!sessionId) return;
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path || !existsSync(path)) return;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as { work?: unknown; lines?: unknown; said?: unknown };
    const now = Date.now();
    const carried = (entry: PendingPersonLine): boolean =>
      entry.handed === true && (options.afterPrompt === true || entry.reply !== true);
    const waiting = (Array.isArray(raw.lines) ? raw.lines : []).filter((entry): entry is PendingPersonLine =>
      entry !== null && typeof entry === "object" &&
      typeof (entry as PendingPersonLine).line === "string" &&
      typeof (entry as PendingPersonLine).at === "number" &&
      !personLineAged(entry as PendingPersonLine, now) &&
      !carried(entry as PendingPersonLine));
    const dropped = (Array.isArray(raw.lines) ? raw.lines : [])
      .some((entry) => entry !== null && typeof entry === "object" && carried(entry as PendingPersonLine));
    if (waiting.length === 0 && !dropped) return;
    const { turn, work } = personTurnAndWork(projectDir);
    // What this chat already heard belongs to the work it heard it on.
    const said = raw.work === work && Array.isArray(raw.said)
      ? raw.said.filter((line): line is string => typeof line === "string")
      : [];
    writePendingPersonLines(projectDir, path, work, {
      lines: waiting.map((entry) => ({
        line: entry.line, at: entry.at, turn,
        ...(entry.reply === true ? { reply: true as const } : {}),
        ...(entry.handed === true ? { handed: true as const } : {}),
        ...(entry.tool === true ? { tool: true as const } : {}),
      })),
      said,
    });
  } catch {
    // A line the person may miss never blocks the turn or creation.
  }
}

// Where a hook shows the marked lines, the call that ends the turn in a question
// (a question the agent logs before it asks it, one of the engine's own, or a
// Construction checkpoint's) is
// the last the person sees before they answer, so the lines kept for the reply
// become lines this command wrote: the shell hook after it shows them, above the
// box, and takes them (markedLinesMessage). Called once the call's output is
// written; a line it cannot rewrite waits for the gate's box or the turn's end.
// A Unit's own line (isOpenPointsLine) is about that Unit's question alone, and
// that question's box shows it, so no call takes it but the `ask` that found it
// too long for the box (`unitLine`); under another question it would be read as
// that one's, maybe after the Unit was approved.
export function showReplyLinesWithThisCall(
  projectDir: string,
  sessionId: string,
  { unitLine = false }: { unitLine?: boolean } = {},
): void {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path || !existsSync(path)) return;
  const { turn, work } = personTurnAndWork(projectDir);
  try {
    const saved = readPendingPersonLines(path, turn, work);
    const shows = (entry: PendingPersonLine): boolean => entry.reply === true && (unitLine || !isOpenPointsLine(entry.line));
    if (!saved.lines.some(shows)) return;
    const at = Date.now();
    const lines = saved.lines.map((entry): PendingPersonLine =>
      shows(entry) ? { line: entry.line, at, turn, tool: true } : entry);
    writePendingPersonLines(projectDir, path, work, { lines, said: saved.said });
  } catch {
    // They wait for the gate's box or the turn's end.
  }
}

// The opening words of the line Reverse Engineering's redo says; aidlc-jump.ts
// builds that line from them (reverseEngineeringRedoNotice).
export const REVERSE_ENGINEERING_REDO_LEAD = "Once you approve the code's documentation, we're back at ";

// The opening words of the line on what a cut step goes without (tellMessagesLeftOut in aidlc-orchestrate.ts), the one
// waiting line a hook shows in Codex's terminal (linesAHookShows in aidlc-plan-approval-ask.ts).
export const MESSAGES_LEFT_OUT_LEAD = "What you wrote earlier was too much for AI-DLC to pass on in full, so your ";

// The opening words of the line on the review points a plain Approve leaves open (openPointsLine in
// aidlc-review-brief.ts). Among the lines kept for the reply only a Unit's checkpoint question has one.
export const OPEN_POINTS_LEAD = "The review left ";
export const isOpenPointsLine = (line: string): boolean => line.startsWith(OPEN_POINTS_LEAD);

/**
 * The agent left the step that carried these lines for a skip, for any reason,
 * before they wrote again: the handed ordinary lines wait again for the next
 * step the agent speaks from. A line `leaveOut`
 * names (one about the skipped stage itself), handed or still waiting, goes.
 */
export function bringBackHandedPersonLines(
  projectDir: string,
  sessionId: string,
  leaveOut: (line: string) => boolean,
): void {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path || !existsSync(path)) return;
  const { turn, work } = personTurnAndWork(projectDir);
  try {
    const saved = readPendingPersonLines(path, turn, work);
    const lines = saved.lines
      .filter((entry) => !leaveOut(entry.line))
      .map((entry): PendingPersonLine => entry.handed !== true || entry.reply === true
        ? entry
        : { line: entry.line, at: entry.at, turn: entry.turn, ...(entry.tool === true ? { tool: true as const } : {}) });
    writePendingPersonLines(projectDir, path, work, { lines, said: saved.said });
  } catch {
    /* the lines stay as they were */
  }
}

// Count `lines` as heard in this chat on the selected work, so the engine does
// not say them again there.
export function markPersonLinesHeard(projectDir: string, sessionId: string, lines: readonly string[]): void {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path || lines.length === 0) return;
  const { turn, work } = personTurnAndWork(projectDir);
  if (work === "none") return;
  try {
    const saved = readPendingPersonLines(path, turn, work);
    const said = [...saved.said.filter((line) => !lines.includes(line)), ...lines].slice(-PERSON_LINES_SAID_MAX);
    writePendingPersonLines(projectDir, path, work, { lines: saved.lines, said });
  } catch {
    /* unrecorded: the engine says it once more */
  }
}

/**
 * The lines a hook showed the person in this chat, on the selected work, since they
 * last wrote. `change` gives back those that stay so; the lines as they were
 * before it come back. The change is made under the audit lock, with take()'s
 * short wait: while another command holds it nothing changes and none come back,
 * so they are there for the next call.
 */
export function changeShownPersonLines(
  projectDir: string,
  sessionId: string,
  change: (shown: string[]) => string[],
): string[] {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path) return [];
  try {
    // The record goes with its last line, so a line just taken off it may be marked with no file there.
    const kept = (): string => existsSync(path) ? readFileSync(path, "utf-8") : "{}";
    if (kept() === "{}" && change([]).length === 0) return [];
    const { work } = personTurnAndWork(projectDir);
    if (work === "none") return [];
    const read = (): { lines: PendingPersonLine[]; before: string[]; shown: string[]; after: string[] } => {
      const saved = JSON.parse(kept()) as { work?: unknown; lines?: PendingPersonLine[]; said?: unknown[] };
      const before = saved.work === work ? (saved.said ?? []).filter((entry): entry is string => typeof entry === "string") : [];
      const shown = shownIn(before);
      return { lines: saved.lines ?? [], before, shown, after: saidWithShown(before, change(shown)) };
    };
    const now = read();
    if (JSON.stringify(now.after) === JSON.stringify(now.before)) return now.shown;
    return withAuditLock(projectDir, () => {
      const { lines, after, shown } = read();
      writePendingPersonLines(projectDir, path, work, { lines, said: after });
      return shown;
    }, undefined, undefined, 5, 20);
  } catch {
    return [];
  }
}

export interface HeardIn {
  chat: string;
  // Marked as heard there.
  said: boolean;
  // Not shown there yet: the time from which such a line still waits.
  waitsSince: number | null;
}

// The chats of this computer whose record holds a line `isOne` knows on the
// selected work, marked as heard or waiting; `only` asks about one of them. The
// one reader of another chat's record: it takes the file as written, a line of an
// earlier turn too, and passes over one kept for other work.
export function chatsThatHeard(projectDir: string, isOne: (line: string) => boolean, only?: string): HeardIn[] {
  const { work } = personTurnAndWork(projectDir);
  const suffix = ".person-lines";
  let chats: string[];
  try {
    chats = only !== undefined
      ? [only]
      : readdirSync(sessionsDir(projectDir)).filter((name) => name.endsWith(suffix)).map((name) => name.slice(0, -suffix.length));
  } catch {
    return [];
  }
  return chats.flatMap((chat) => {
    try {
      const saved = JSON.parse(readFileSync(pendingPersonLinesPath(projectDir, chat), "utf-8")) as
        { work?: unknown; lines?: PendingPersonLine[]; said?: unknown[] };
      if (saved.work !== work) return [];
      const said = (saved.said ?? []).some((line) => typeof line === "string" && !line.startsWith(SHOWN_MARK) && isOne(line));
      const waiting = (saved.lines ?? []).filter((entry) => entry.handed !== true && isOne(entry.line));
      if (!said && waiting.length === 0) return [];
      // A line set to show with the call that ends the turn carries that call's
      // time, not its own: it may stand for anything before it.
      const since = waiting.map((entry) => entry.reply === true ? entry.at : 0);
      return [{ chat, said, waitsSince: since.length === 0 ? null : Math.min(...since) }];
    } catch {
      return [];
    }
  });
}

// Whether this chat already heard `line` on the selected work.
export function personLineHeard(projectDir: string, sessionId: string, line: string): boolean {
  const path = pendingPersonLinesPath(projectDir, sessionId);
  if (!path || !existsSync(path)) return false;
  const { turn, work } = personTurnAndWork(projectDir);
  return readPendingPersonLines(path, turn, work).said.includes(line);
}

// The same record for a line that stays true across turns (a lock folder a
// program holds): said once a turn, and again after the person next speaks.
function turnKeyedPersonLine(projectDir: string, line: string): string {
  return `${personTurnAndWork(projectDir).turn}\u0000${line}`;
}

export function personLineHeardThisTurn(projectDir: string, sessionId: string, line: string): boolean {
  return personLineHeard(projectDir, sessionId, turnKeyedPersonLine(projectDir, line));
}

export function markPersonLineHeardThisTurn(projectDir: string, sessionId: string, line: string): void {
  markPersonLinesHeard(projectDir, sessionId, [turnKeyedPersonLine(projectDir, line)]);
}

// The stage plan a record carries, as each stage's EXECUTE or SKIP suffix in
// Stage Progress, and the review stages that read another stage's code (Code
// Review after Code Generation).

// Each review stage, with the stage whose code it reads.
// shortcut: an AI-DLC 2.8 to 2.11 tool refreshing to this release validates
// its stage files and refuses a key it does not know, so code-review.md cannot
// name the stage it reviews yet; move this to its frontmatter once those
// releases no longer refresh from this one.
const REVIEWED_STAGE: Readonly<Record<string, string>> = { "code-review": "code-generation" };

// Each stage added to the stage graph after records were written, with the
// stage whose row a record of that time already lists.
const STAGES_ADDED_TO_PLANS: ReadonlyArray<readonly [string, string]> = [["code-review", "code-generation"]];

/** The review stage that reads `slug`'s code, or null. */
export function reviewStageOf(slug: string): string | null {
  return Object.entries(REVIEWED_STAGE).find(([, reviewed]) => reviewed === slug)?.[0] ?? null;
}

/** The stage whose code the review stage `slug` reads, or null. A Unit that
 *  skipped that stage has nothing for the review to read, so it skips the
 *  review too, for the same reason. */
export function reviewedStageOf(slug: string): string | null {
  return REVIEWED_STAGE[slug] ?? null;
}

// Parse each stage's EXECUTE or SKIP suffix from Stage Progress. The suffix is
// the approved plan action, independent of the checkbox run state.
export function parseStateStageSuffixes(
  content: string
): Map<string, "EXECUTE" | "SKIP"> {
  const out = new Map<string, "EXECUTE" | "SKIP">();
  const regex = /^- \[[ xSR?-]\] (\S+)\s*—\s*(EXECUTE|SKIP)\b/gm;
  let m: RegExpExecArray | null = regex.exec(content);
  while (m !== null) {
    // The regex's second capture group only matches "EXECUTE" or "SKIP";
    // narrow via predicate so the Map.set call is fully typed.
    const action = m[2];
    if (action === "EXECUTE" || action === "SKIP") {
      out.set(m[1], action);
    }
    m = regex.exec(content);
  }
  // A stage the graph gained after a record listed its plan is not in the plan
  // the person approved: work started before Code Review existed lists Code
  // Generation and no Code Review row, and carries on as it was approved. New
  // work lists every stage, so its own row decides.
  for (const [added, listedWith] of STAGES_ADDED_TO_PLANS) {
    if (out.has(listedWith) && !out.has(added)) out.set(added, "SKIP");
  }
  // A plan that stops running the stage a review stage reads stops the review
  // with it: there is no new code for the review to read. A skip the person
  // asks for says so in its line (orchestrate's skip line).
  for (const [review, reviewed] of Object.entries(REVIEWED_STAGE)) {
    if (out.get(reviewed) === "SKIP" && out.get(review) === "EXECUTE") out.set(review, "SKIP");
  }
  return out;
}
