// Whether the chat already holds a stage's exact rule text (#2023).
//
// Every `next` used to send the stage's whole rule bundle, so a long
// Construction run filled the chat with copies of the same memory files. The
// engine now sends a short `rules_held` pointer instead, but only where the
// chat provably holds that exact text, and the full text everywhere else. Where
// the proof covers only some files of the bundle (Claude Code, Kiro IDE), a step
// carries the text of the others beside the pointer (#4778). What counts as
// proof was measured live on each tool:
//
//   - Kiro CLI (agent `resources` glob) and opencode (`instructions` glob) put
//     the memory files in context on every request: an edit is seen at once and
//     survives a compaction. The proof is that the host's own include, as it
//     stood when the chat started, covers every file of the stage's bundle. The
//     include reads the engine's copy of the active space's memory
//     (aidlc-includes.ts ACTIVE_MEMORY_DIR), so the proof also needs that copy
//     to be the memory files now; a step that finds it behind sends the text
//     and brings the copy up to date for the next request. The stage-rules
//     hook reads the same proof before it adds the rules to an opencode
//     helper's start (includeHoldsRules).
//   - Claude Code (the `.claude/rules/aidlc.md` @-import) loads them at startup,
//     resume, clear, compact and fork, but not after a mid-chat edit, and it can
//     clear old tool results with no hook, so a file edited mid-chat goes out
//     with every step until the next load. The proof is that a file of the
//     step's rules still has the hash the session start recorded for this chat.
//     A resume may also carry older copies of a file edited since the chat's
//     last load, so that file proves nothing; after a fork none does. An agent
//     the chat starts holds what the chat last loaded (live on 2.1.278 and
//     2.1.346, after a compaction too), so the stage-rules hook reads the same
//     proof, file by file, before it repeats a file in an agent's start
//     (rulesHeldAsLoaded).
//   - Codex has no include and a compaction drops every tool result. The proof
//     is that this thread was handed the bundle, that no session start or
//     compaction hook ran since, and that its rollout shows no compaction after.
//   - Kiro IDE (and Kiro CLI v3, which runs the same tree) puts the
//     always-included steering file in a chat once, when the chat starts and
//     before its SessionStart hook runs, and keeps that copy through summaries
//     and reloads; a mid-chat edit is never read (live on 1.2.4). AI-DLC writes
//     the memory text into that file (aidlc-includes.ts). The proof is that the
//     chat's session start found the file as the memory files made it then and
//     did not rewrite it, that a file of the step's rules is as it was then,
//     and that the file on disk is the memory text now (a helper Kiro starts now
//     reads it). Kiro IDE gives the agent's shell no chat id, so which chat ran
//     a command is known only from the process tree, where the latest chat to
//     start wins. So the pointer also needs every chat with an open turn (a
//     prompt with no Stop since) to hold the same files; Kiro CLI v3 names the
//     chat in KIRO_SESSION_ID instead.
//   - Cursor and Copilot have no proven copy, so they always get the text.
//
// The host is identified twice: by the installed tree that wrote the record and
// by the variable the host itself puts in the command's environment. Anything
// missing or unreadable means the full text.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isoTimestamp, isStopHookProbe, sessionsDir, toPosix, validSessionId, writeFileAtomic } from "./aidlc-lib.ts";
import { rootIntegrationTarget } from "./aidlc-distribution.ts";
import { runtimeHarnessDir, runtimeHarnessName } from "./aidlc-runtime-paths.ts";
import { CHAT_NAMING_HOSTS } from "./aidlc-record-core.ts";
import {
  ACTIVE_MEMORY_DIR,
  activeMemoryCopyDrift,
  agentRulesUnder,
  EARLIER_ACTIVE_MEMORY_DIR,
  installedAgentRules,
  KIRO_IDE_STEERING,
  kiroIdeSteering,
} from "./aidlc-includes.ts";

type LoadRecord = {
  v: 1;
  harness: string;
  source: string;
  at: string;
  space: string;
  // per-request: the host re-reads every file under `dir` on each request.
  // at-load: the host read `files` (sha256 by path; "" for a file it did not
  // read, or one a resume may hold in two versions) when this chat last loaded.
  // at-start: the chat holds the steering file it captured when it started
  // (`steering`, its sha256), whatever happens later, and with it the text of
  // `files` (the memory files it carried, sha256 by path).
  refresh: "per-request" | "at-load" | "at-start" | "none";
  dir?: string;
  files?: Record<string, string>;
  steering?: string;
  // Older copies of the files may also be in the chat (a resume or fork after
  // an edit, or an include re-pointed while the chat started).
  stale?: true;
  // Codex: the thread's rollout file.
  transcript?: string;
};

/**
 * The sentence a pointer step carries beside `rules_held`. `sent` names the
 * files whose text the step still carries, because the chat holds an older copy
 * of them or none.
 */
export function rulesHeldNote(sent: string[]): string {
  if (sent.length === 0) {
    return "This step's rules are the AI-DLC memory text already in your context; apply them to every file you write in this step.";
  }
  return `This step's rules are the AI-DLC memory text already in your context, except ${sent.join(", ")}: use the text sent with this step for ${
    sent.length === 1 ? "that file, not an older copy of it" : "those files, not an older copy of them"
  }. Apply all of these rules to every file you write in this step.`;
}

// What this chat's steps were handed. `last` is the bundle the last step named
// (in full or by pointer): a step whose bundle differs gets the full text once,
// even where the host holds the new files, so the change is in front of the
// agent (live on Kiro CLI, an agent that held the edited file still repeated
// what it did under the old rule). `full` is the last full-text delivery, the
// only proof Codex has; a session start or a compaction forgets it.
// `persona` is the conductor persona this chat was handed (its sha256): the
// engine sends it again to any chat that does not hold it, so a person who
// carries on in a new chat, or whose chat compacted, still has an agent that
// works by it. Forgotten with `full`, by the same session start and compaction.
type DeliveryRecord = {
  v: 2;
  last: string;
  full?: { bundle: string; at: string };
  persona?: { sha256: string; at: string };
};

function readDelivery(projectDir: string, sid: string): DeliveryRecord | null {
  const record = readJson<DeliveryRecord>(deliveryRecordPath(projectDir, sid));
  return record?.v === 2 && typeof record.last === "string" ? record : null;
}

function writeDelivery(projectDir: string, sid: string, record: DeliveryRecord): void {
  try {
    // A project whose session records were never written yet (hooks off for a
    // launch, a fresh clone) has no folder for them. Without it the write fails
    // and nothing is remembered, which would hand this chat the conductor
    // persona again on every step.
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileAtomic(deliveryRecordPath(projectDir, sid), `${JSON.stringify(record)}\n`);
  } catch {
    removeQuietly(deliveryRecordPath(projectDir, sid));
  }
}

// The chat may no longer hold what it was handed in full; what its last step
// named is kept.
function forgetFullDelivery(projectDir: string, sid: string): void {
  const record = readDelivery(projectDir, sid);
  if (record === null) {
    removeQuietly(deliveryRecordPath(projectDir, sid));
  } else if (record.full !== undefined || record.persona !== undefined) {
    writeDelivery(projectDir, sid, { v: 2, last: record.last });
  }
}

// A rollout read for the compaction check is bounded; a longer one counts as
// unreadable, which means the full text.
const ROLLOUT_MAX_BYTES = 64 * 1024 * 1024;

function loadRecordPath(projectDir: string, sessionId: string): string {
  return join(sessionsDir(projectDir), `${sessionId}.rules-held.json`);
}

function deliveryRecordPath(projectDir: string, sessionId: string): string {
  return join(sessionsDir(projectDir), `${sessionId}.rules-delivered.json`);
}

// A turn whose Stop never came (Kiro sends none after Cancel) stops counting
// as open after this long.
const OPEN_TURN_MAX_MS = 4 * 60 * 60 * 1000;

function turnOpenPath(projectDir: string, sessionId: string): string {
  return join(sessionsDir(projectDir), `${sessionId}.turn-open`);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

function sha256File(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "";
  }
}

// A rule path's hash. AI-DLC's own rules are a section of the stage protocol,
// held by a chat as the text they had, so theirs is the section's text.
function ruleHash(projectDir: string, rel: string): string {
  const rules = agentRulesUnder(projectDir, rel);
  return rules === null ? sha256File(join(projectDir, rel)) : sha256Text(rules.text);
}

function fileHashes(projectDir: string, rels: string[]): Record<string, string> {
  return Object.fromEntries(rels.map((rel) => [rel, ruleHash(projectDir, rel)]));
}

// The files of a step's rules that are as the chat loaded them. A hash recorded
// empty (a file that could not be read at the load) never counts. The other
// files the host loaded (another phase's file, a template that carries no rule)
// do not decide what this step needs.
function filesUnchanged(projectDir: string, files: Record<string, string> | undefined, paths: string[]): string[] {
  return files === undefined ? [] : paths.filter((path) =>
    Object.hasOwn(files, path) && files[path] !== "" && files[path] === ruleHash(projectDir, path)
  );
}

// AI-DLC's own records are plain JSON; the team's opencode.jsonc may hold
// comments, trailing commas and a byte order mark, so every read allows them.
function readJson<T>(path: string): T | null {
  try {
    return Bun.JSONC.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

function memoryDirRel(space: string): string {
  return `aidlc/spaces/${space}/memory/`;
}

// The copy of the active space's memory that every include reads, and where
// an earlier release's include reads it.
const COPY_DIR_REL = `${ACTIVE_MEMORY_DIR}/`;
const EARLIER_COPY_DIR_REL = `${EARLIER_ACTIVE_MEMORY_DIR}/`;

// The memory file of `space` a path the host reads stands for: the same file
// under either copy, or the file itself (an include from before the copy).
function memoryFileFor(rel: string, space: string): string {
  const copy = [COPY_DIR_REL, EARLIER_COPY_DIR_REL].find((dir) => rel.startsWith(dir));
  return copy === undefined ? rel : `${memoryDirRel(space)}${rel.slice(copy.length)}`;
}

// The memory files the Claude @-import stub names, as project-relative paths.
// The stub lives at .claude/rules/aidlc.md and imports each file of the copy
// by a path relative to itself; the copy was made the memory files of `space`
// before this is read. A copy of org.md that is as the files make it now starts
// with AI-DLC's own rules, so they are imported too; an import of org.md itself
// holds it without them. A copy the session start could not write is left out:
// what the chat read there is not the memory file.
function claudeImportedFiles(projectDir: string, harnessDir: string, space: string): string[] {
  const stub = join(projectDir, harnessDir, "rules", "aidlc.md");
  let text: string;
  try {
    text = readFileSync(stub, "utf-8");
  } catch {
    return [];
  }
  const drift = new Map<string, string[]>();
  const behind = (copy: string): string[] => {
    const known = drift.get(copy) ?? activeMemoryCopyDrift(projectDir, space, copy.slice(0, -1));
    drift.set(copy, known);
    return known;
  };
  const files: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^@(\S+\.md)\s*$/.exec(line.trim());
    if (!match) continue;
    const rel = toPosix(relative(projectDir, resolve(dirname(stub), match[1])));
    if (rel.startsWith("..")) continue;
    const copy = [COPY_DIR_REL, EARLIER_COPY_DIR_REL].find((dir) => rel.startsWith(dir));
    if (copy !== undefined && behind(copy).includes(rel.slice(copy.length))) continue;
    files.push(memoryFileFor(rel, space));
    const rules = copy !== undefined && rel === `${copy}org.md` ? installedAgentRules(projectDir) : null;
    if (rules !== null) files.push(rules.rel);
  }
  return files;
}

// The directory a memory include reads, when `globs` holds the include for
// the copy or for the files of `space` themselves; null for neither.
function includedMemoryDir(globs: unknown, space: string, prefix: string): string | null {
  if (!Array.isArray(globs)) return null;
  for (const dir of [COPY_DIR_REL, EARLIER_COPY_DIR_REL, memoryDirRel(space)]) {
    if (globs.includes(`${prefix}${dir}**/*.md`)) return dir;
  }
  return null;
}

// Kiro CLI on its 2.0 agent engine: the conductor agent file is the one AI-DLC
// ships (hooks keyed by event; the 3.0 upgrade rewrites them as a list) and its
// resources glob carries the active space's whole memory tree.
function kiroIncludedMemoryDir(projectDir: string, space: string): string | null {
  const agent = readJson<{ hooks?: unknown; resources?: unknown }>(join(projectDir, ".kiro", "agents", "aidlc.json"));
  if (agent === null || agent.hooks === null || typeof agent.hooks !== "object" || Array.isArray(agent.hooks)) {
    return null;
  }
  return includedMemoryDir(agent.resources, space, "file://");
}

function opencodeIncludedMemoryDir(projectDir: string, space: string): string | null {
  const config = readJson<{ instructions?: unknown }>(join(projectDir, rootIntegrationTarget(projectDir, "opencode.json")));
  return includedMemoryDir(config?.instructions, space, "");
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // A record that cannot be removed is overwritten or ignored later.
  }
}

/**
 * Record what the host loaded when this chat started, resumed, cleared,
 * compacted or forked (the session-start hook). Every session start also
 * forgets the full text the thread was handed, since the chat may no longer
 * hold it.
 * `includeChanged` says the session start just re-pointed the include, so the
 * host may have loaded the old one.
 */
export function recordRulesLoad(
  projectDir: string,
  sessionId: string,
  source: string,
  space: string,
  transcriptPath: string,
  includeChanged: boolean,
): void {
  const sid = validSessionId(sessionId);
  if (sid === null) return;
  forgetFullDelivery(projectDir, sid);
  const path = loadRecordPath(projectDir, sid);
  const harness = runtimeHarnessName(projectDir);
  const base = { v: 1 as const, harness, source, at: isoTimestamp(), space };
  let record: LoadRecord | null = null;
  if (harness === "kiro-ide") {
    // A chat keeps what it captured when it started: a later session start
    // for it (a switch back, a resume) records nothing new.
    if (existsSync(path) || source !== "startup") return;
    const { text, inlined } = kiroIdeSteering(projectDir, space);
    const steering = sha256File(join(projectDir, KIRO_IDE_STEERING));
    // This start rewrote the file, or it does not carry the memory text: the
    // chat holds an older copy, or none.
    const current = !includeChanged && inlined.length > 0 && steering === sha256Text(text);
    record = current
      ? { ...base, refresh: "at-start", steering, files: fileHashes(projectDir, inlined) }
      : { ...base, refresh: "at-start", steering, stale: true };
  } else if (harness === "claude") {
    const files = fileHashes(projectDir, claudeImportedFiles(projectDir, runtimeHarnessDir(projectDir), space));
    const previous = readJson<LoadRecord>(path);
    const known = previous !== null && previous.stale !== true && previous.files !== undefined;
    // A resume replays the chat as it was: a file whose text changed since the
    // chat's last load may be in it twice, old and new, so it proves nothing.
    if (source === "resume" && known) {
      for (const rel of Object.keys(files)) {
        if (previous?.files?.[rel] !== files[rel]) files[rel] = "";
      }
    }
    const stale = includeChanged || source === "fork" ||
      (source === "resume" && !known) ||
      !["startup", "clear", "compact", "resume"].includes(source);
    record = { ...base, refresh: "at-load", files, ...(stale ? { stale: true as const } : {}) };
  } else if (harness === "kiro" || harness === "opencode") {
    const dir = includeChanged ? null : (harness === "kiro"
      ? kiroIncludedMemoryDir(projectDir, space)
      : opencodeIncludedMemoryDir(projectDir, space));
    record = dir !== null ? { ...base, refresh: "per-request", dir } : null;
  } else if (harness === "codex") {
    record = { ...base, refresh: "none", ...(transcriptPath ? { transcript: transcriptPath } : {}) };
  }
  if (record === null) {
    removeQuietly(path);
    return;
  }
  try {
    writeFileAtomic(path, `${JSON.stringify(record)}\n`);
  } catch {
    removeQuietly(path);
  }
}

/** A compaction (PreCompact) forgets the full text the thread was handed. */
export function clearRulesDelivered(projectDir: string, sessionId: string): void {
  const sid = validSessionId(sessionId);
  if (sid !== null) forgetFullDelivery(projectDir, sid);
}

// The host's own variable says this command runs inside that host's chat. The
// Stop hook's own consultation runs in a hook, which some hosts start without
// it (Codex); there the hook payload names the chat, so the consultation
// answers exactly what the agent's own `next` answered.
function hostRunsThisChat(harness: string, sessionId: string): boolean {
  const env = process.env;
  if (
    isStopHookProbe() && env.AIDLC_SESSION_OVERRIDE_SOURCE === "payload" &&
    env.AIDLC_SESSION_OVERRIDE === sessionId
  ) {
    return CHAT_NAMING_HOSTS.has(harness);
  }
  switch (harness) {
    case "claude":
      return env.CLAUDE_CODE_SESSION_ID ? env.CLAUDE_CODE_SESSION_ID === sessionId : env.CLAUDECODE === "1";
    case "kiro":
      return env.KIRO_SESSION_ID === sessionId;
    case "kiro-ide":
      // Kiro CLI v3 names the chat; Kiro IDE's shell has no chat id, so
      // rulesHeldByChat checks every open turn instead.
      return env.KIRO_SESSION_ID ? env.KIRO_SESSION_ID === sessionId : true;
    case "opencode":
      return env.OPENCODE === "1";
    case "codex":
      return env.CODEX_THREAD_ID === sessionId;
    default:
      return false;
  }
}

/**
 * Kiro IDE: a prompt opens its chat's turn, and the turn's Stop closes it.
 */
// Whether a turn-open marker still counts: it holds a readable time, not later
// than now and no older than OPEN_TURN_MAX_MS. One that cannot be read, holds
// no time, lies ahead of the clock (the clock went back) or is older is a
// closed turn.
function openTurnMarkerCounts(path: string, now: number): boolean {
  let at = NaN;
  try {
    at = Date.parse(readFileSync(path, "utf-8").trim());
  } catch {
    // A marker that cannot be read counts as an old one.
  }
  return Number.isFinite(at) && at <= now && now - at <= OPEN_TURN_MAX_MS;
}

/** Whether a Kiro IDE chat has a turn open: the person's message opened it, no Stop has closed it, and it is not stale. */
export function kiroIdeTurnOpen(projectDir: string, sessionId: string | undefined): boolean {
  const sid = validSessionId(sessionId);
  return sid !== null && openTurnMarkerCounts(turnOpenPath(projectDir, sid), Date.now());
}

export function noteKiroIdeTurn(projectDir: string, sessionId: string | undefined, open: boolean): void {
  const sid = validSessionId(sessionId);
  if (sid === null) return;
  if (!open) {
    removeQuietly(turnOpenPath(projectDir, sid));
    return;
  }
  try {
    writeFileAtomic(turnOpenPath(projectDir, sid), `${new Date().toISOString()}\n`);
  } catch {
    // With no open turn on record, this chat gets the rules in full.
  }
}

// Kiro IDE: the files of `paths` that every other chat with an open turn holds
// as they are now too, so whichever of them ran the command holds them. None
// when this chat has no open turn.
function heldByOpenTurns(projectDir: string, sid: string, space: string, paths: string[]): string[] {
  const now = Date.now();
  let own = false;
  let held = paths;
  for (const name of readdirSync(sessionsDir(projectDir))) {
    if (!name.endsWith(".turn-open")) continue;
    const other = name.slice(0, -".turn-open".length);
    if (!openTurnMarkerCounts(join(sessionsDir(projectDir), name), now)) continue;
    if (other === sid) {
      own = true;
      continue;
    }
    const record = readJson<LoadRecord>(loadRecordPath(projectDir, other));
    if (
      record?.v !== 1 || record.harness !== "kiro-ide" || record.refresh !== "at-start" ||
      record.stale === true || record.space !== space
    ) {
      return [];
    }
    held = filesUnchanged(projectDir, record.files, held);
  }
  return own ? held : [];
}

/**
 * Remember what a run-stage just handed this chat: the bundle it named, and
 * whether the chat held all of it (`held` false when it carried any text).
 */
export function noteRulesDelivered(
  projectDir: string,
  sessionId: string | undefined,
  bundle: string,
  held: boolean,
  personaSha256?: string | null,
): void {
  const sid = validSessionId(sessionId);
  if (sid === null) return;
  const harness = runtimeHarnessName(projectDir);
  if (!hostRunsThisChat(harness, sid)) return;
  const previous = readDelivery(projectDir, sid);
  // Milliseconds, so a compaction in the same second as the delivery is never read as before it.
  const full = held ? previous?.full : { bundle, at: new Date().toISOString() };
  const persona = personaSha256
    ? { sha256: personaSha256, at: new Date().toISOString() }
    : previous?.persona;
  writeDelivery(projectDir, sid, {
    v: 2,
    last: bundle,
    ...(full ? { full } : {}),
    ...(persona ? { persona } : {}),
  });
}

/**
 * A step reply this chat's shell piped or captured away from the tool result
 * (the Kiro IDE adapter reads the command's shape, #2167) did not put its rules
 * in front of the agent: what the chat's last step named is forgotten (an empty
 * name matches no bundle), so its next step carries the text again, once. The
 * conductor persona the chat was handed is kept. A chat with no record has
 * nothing to forget.
 */
export function forgetRulesDelivered(projectDir: string, sessionId: string | undefined): void {
  const sid = validSessionId(sessionId);
  if (sid === null) return;
  const previous = readDelivery(projectDir, sid);
  if (previous === null || previous.last === "") return;
  writeDelivery(projectDir, sid, { v: 2, last: "", ...(previous.persona ? { persona: previous.persona } : {}) });
}

/**
 * True when this chat should be handed the conductor persona whose text hashes
 * to `personaSha256`: the host's command names its chat, and that chat has not
 * been handed this persona (a new chat on work under way, or one that
 * compacted). False where the host's commands do not name their chat (Copilot,
 * Cursor): there the engine keeps its one delivery per workflow, because the
 * persona travels on its own directive part and every extra delivery is one
 * more tool call the person sees. A missing or unreadable delivery record
 * counts as no persona delivery; an exception from the surrounding checks
 * returns false.
 */
export function chatNeedsPersona(
  projectDir: string | undefined,
  sessionId: string | undefined,
  personaSha256: string,
): boolean {
  try {
    const sid = validSessionId(sessionId);
    // With no project dir resolved there is nowhere to keep the record, so a
    // delivery could not be remembered and would repeat on every step.
    if (sid === null || projectDir === undefined) return false;
    if (!hostRunsThisChat(runtimeHarnessName(projectDir), sid)) return false;
    return readDelivery(projectDir, sid)?.persona?.sha256 !== personaSha256;
  } catch {
    return false;
  }
}

type RuleEntry = { path: string; text: string };

function isRuleEntries(value: unknown): value is RuleEntry[] {
  return Array.isArray(value) && value.every((entry) =>
    entry !== null && typeof entry === "object" &&
    typeof (entry as RuleEntry).path === "string" && typeof (entry as RuleEntry).text === "string"
  );
}

// The digest the engine gives a bundle: rule pieces of one file, in order, are
// joined back into that file's text (the parts cut it at section and size
// boundaries without losing a character).
function bundleDigest(entries: RuleEntry[]): string {
  const files: RuleEntry[] = [];
  for (const entry of entries) {
    const last = files[files.length - 1];
    if (last !== undefined && last.path === entry.path) last.text += entry.text;
    else files.push({ path: entry.path, text: entry.text });
  }
  return `sha256:${createHash("sha256").update(JSON.stringify(files), "utf-8").digest("hex")}`;
}

// Whether the thread's rollout shows it holding `bundle` whole: since the last
// compaction, rule text it was handed (an inline run-stage, or load-steering
// parts and their run-stage) rebuilds exactly to `bundle`. Codex trims a
// command's output to the token budget the model asked for by cutting out the
// middle (live: a 20 KB rules part kept 8 KB and still parsed), so the text
// itself is checked; a step cut short rebuilds to another digest and proves
// nothing. Also returns the last compaction's time (null for none). Undefined
// when the rollout cannot be read.
function rolloutHolds(transcript: string, bundle: string): { holds: boolean; compacted: number | null } | undefined {
  try {
    if (statSync(transcript).size > ROLLOUT_MAX_BYTES) return undefined;
    let compacted: number | null = null;
    let holds = false;
    let parts: { bundle: string; next: number; of: number; entries: RuleEntry[] } | null = null;
    for (const line of readFileSync(transcript, "utf-8").split("\n")) {
      const compaction = line.includes('"compacted"');
      const output = line.includes('"function_call_output"') && line.includes('\\"kind\\":\\"');
      if (!compaction && !output) continue;
      let entry: { type?: unknown; timestamp?: unknown; payload?: { type?: unknown; output?: unknown } };
      try {
        entry = JSON.parse(line);
      } catch {
        // A line still being written is read on the next call.
        continue;
      }
      if (entry.type === "compacted") {
        const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
        // A compaction with no readable time could be after anything.
        if (!Number.isFinite(at)) return undefined;
        compacted = compacted === null ? at : Math.max(compacted, at);
        holds = false;
        parts = null;
        continue;
      }
      if (entry.type !== "response_item" || entry.payload?.type !== "function_call_output") continue;
      const text = typeof entry.payload.output === "string" ? entry.payload.output : "";
      // The step is the one JSON object after the host's lines about the command;
      // it opens with its words for the person, so `kind` sits anywhere in it.
      const at = text.indexOf('{"');
      if (at < 0) continue;
      let step: { kind?: unknown; bundle?: unknown; part?: unknown; parts?: unknown; rules_content?: unknown };
      try {
        step = JSON.parse(text.slice(at).trim());
      } catch {
        // Cut short at an end: it proves nothing.
        continue;
      }
      if (step.kind !== "run-stage" && step.kind !== "load-steering") continue;
      const rules = step.rules_content;
      if (rules !== undefined && !isRuleEntries(rules)) continue;
      if (step.kind === "load-steering") {
        if (step.part === 1 && typeof step.bundle === "string" && typeof step.parts === "number") {
          parts = { bundle: step.bundle, next: 2, of: step.parts, entries: [...(rules ?? [])] };
        } else if (parts !== null && step.bundle === parts.bundle && step.part === parts.next) {
          parts.entries.push(...(rules ?? []));
          parts.next += 1;
        } else {
          parts = null;
        }
        continue;
      }
      // A run-stage: the text it carries, or the parts that came before it.
      if (rules !== undefined && rules.length > 0) {
        if (bundleDigest(rules) === bundle) holds = true;
      } else if (parts !== null && parts.next === parts.of + 1 && bundleDigest(parts.entries) === bundle) {
        holds = true;
      }
      parts = null;
    }
    return { holds, compacted };
  } catch {
    return undefined;
  }
}

// The include a per-request host recorded at the chat's start covers `paths`.
// The host reads the copy with each request: it holds the exact text only
// while each file of the bundle is in the copy as the memory file is now.
function includeCovers(projectDir: string, record: LoadRecord, space: string, paths: string[]): boolean {
  const dir = record.dir ?? "";
  // An earlier release's copy goes once the includes are re-pointed: a chat
  // whose host reads it may read nothing, so it gets the full text.
  if (dir === "" || dir === EARLIER_COPY_DIR_REL) return false;
  const memory = memoryDirRel(space);
  if (dir === COPY_DIR_REL) {
    // AI-DLC's own rules are in the copy of org.md, which starts with them.
    const behind = new Set(activeMemoryCopyDrift(projectDir, space));
    const orgCopied = sha256File(join(projectDir, `${memory}org.md`)) !== "" && !behind.has("org.md");
    return paths.every((path) =>
      agentRulesUnder(projectDir, path) !== null
        ? orgCopied
        : path.startsWith(memory) && path.endsWith(".md") &&
          sha256File(join(projectDir, path)) !== "" && !behind.has(path.slice(memory.length))
    );
  }
  // An include of the memory files themselves holds org.md without AI-DLC's own rules.
  return paths.every((path) => path.startsWith(dir) && path.endsWith(".md"));
}

/**
 * True only when the host's own include, as it stood when chat `sessionId`
 * started, puts the exact text of `paths` into every request that chat sends
 * now (Kiro CLI, opencode), and on opencode into a helper's it starts too. The
 * stage-rules hook reads it before it adds the rules to an opencode helper's
 * start; rulesHeldByChat adds what the chat itself was handed.
 */
export function includeHoldsRules(
  projectDir: string,
  sessionId: string | undefined,
  space: string,
  paths: string[],
): boolean {
  try {
    const sid = validSessionId(sessionId);
    if (sid === null || paths.length === 0) return false;
    const record = readJson<LoadRecord>(loadRecordPath(projectDir, sid));
    if (record?.v !== 1 || record.harness !== runtimeHarnessName(projectDir) || record.space !== space) return false;
    return record.refresh === "per-request" && includeCovers(projectDir, record, space, paths);
  } catch {
    return false;
  }
}

// The files of `paths` a Claude Code chat's last load holds as they are now:
// a current at-load record of that chat, each file's sha256 unchanged since.
function heldAsLoaded(projectDir: string, record: LoadRecord | null, space: string, paths: string[]): string[] {
  if (
    record?.v !== 1 || record.harness !== "claude" || record.harness !== runtimeHarnessName(projectDir) ||
    record.space !== space || record.refresh !== "at-load" || record.stale === true
  ) {
    return [];
  }
  return filesUnchanged(projectDir, record.files, paths);
}

/**
 * The files of `paths` that an agent Claude Code starts in chat `sessionId`
 * already holds: the ones that chat loaded and still holds as they are now.
 * The stage-rules hook leaves those out of an agent's start when its rules
 * would not fit inline. Anything missing or unreadable: none.
 */
export function rulesHeldAsLoaded(
  projectDir: string,
  sessionId: unknown,
  space: string,
  paths: string[],
): string[] {
  try {
    const sid = typeof sessionId === "string" ? validSessionId(sessionId) : null;
    if (sid === null || paths.length === 0) return [];
    return heldAsLoaded(projectDir, readJson<LoadRecord>(loadRecordPath(projectDir, sid)), space, paths);
  } catch {
    return [];
  }
}

/**
 * The files of `paths` (the stage's bundle, `bundle` its digest) whose exact
 * text the chat this command runs in provably holds right now. All or none on a
 * tool whose proof is for the bundle as a whole (Kiro CLI, opencode, Codex).
 */
export function rulesHeldByChat(
  projectDir: string,
  sessionId: string | undefined,
  space: string,
  paths: string[],
  bundle: string,
): string[] {
  try {
    const sid = validSessionId(sessionId);
    if (sid === null || paths.length === 0) return [];
    const harness = runtimeHarnessName(projectDir);
    if (!hostRunsThisChat(harness, sid)) return [];
    const record = readJson<LoadRecord>(loadRecordPath(projectDir, sid));
    if (record?.v !== 1 || record.harness !== harness || record.space !== space) return [];
    const delivered = readDelivery(projectDir, sid);
    // The chat's first step, or the rules changed since its last step: the
    // text once, so the rules are in front of the agent (live on Kiro IDE, an
    // agent in a new chat once ignored a team rule its steering held).
    if (delivered === null || delivered.last !== bundle) return [];
    if (record.refresh === "at-start") {
      if (record.stale === true || !record.steering) return [];
      // A helper Kiro starts now reads the file on disk: it carries these files
      // as they are now.
      const { text, inlined } = kiroIdeSteering(projectDir, space);
      if (!paths.every((path) => inlined.includes(path))) return [];
      if (sha256File(join(projectDir, KIRO_IDE_STEERING)) !== sha256Text(text)) return [];
      const held = filesUnchanged(projectDir, record.files, paths);
      return process.env.KIRO_SESSION_ID ? held : heldByOpenTurns(projectDir, sid, space, held);
    }
    if (record.refresh === "per-request") return includeCovers(projectDir, record, space, paths) ? paths : [];
    if (record.refresh === "at-load") return heldAsLoaded(projectDir, record, space, paths);
    if (harness === "codex") {
      const full = delivered?.full;
      if (full === undefined || full.bundle !== bundle || !record.transcript) return [];
      if (!existsSync(record.transcript)) return [];
      const since = rolloutHolds(record.transcript, bundle);
      const deliveredAt = Date.parse(full.at);
      const holds = since?.holds === true && Number.isFinite(deliveredAt) &&
        (since.compacted === null || since.compacted < deliveredAt);
      return holds ? paths : [];
    }
    return [];
  } catch {
    return [];
  }
}
