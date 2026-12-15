// SessionStart hook: Emit session events (SESSION_STARTED / SESSION_RESUMED)
// and inject workflow context for the model on resume/compaction.
//
// Session events are hook-owned because only the harness knows when a
// conversation begins. Workflow events are state-tool-owned and live on a
// separate stream. See docs/reference/12-state-machine.md.
//
// Source field values (from Claude Code's SessionStart hook input):
//   startup — fresh conversation
//   resume  — /resume from a prior session
//   clear   — /clear used to start anew within an existing session
//   compact — session resuming after context compaction
// The Cursor adapter additionally sends `rebind_check: true` with source=resume
// on beforeSubmitPrompt because Cursor's sessionStart has no resume source.
// That internal probe emits no session event and returns only a rebind offer.
// The Kiro IDE adapter sends startup or resume from a chat's prompt, because
// Kiro IDE 1.1.14 runs no SessionStart hook when a chat starts.
//
// Mapping (SESSION_COMPACTED is emitted by validate-state.ts PreCompact,
// NOT here — firing it twice would pollute the audit trail):
//   startup → SESSION_STARTED
//   resume  → SESSION_RESUMED
//   clear   → SESSION_STARTED
//   compact → no emission (PreCompact already fired)
//
// After the session event, an OPT-IN bounded best-effort commit-provenance sweep
// (runAnchor in reconcile mode, AIDLC_SESSION_ANCHOR=1) anchors recent manual
// commits that landed reviewed claims. See docs/reference/20-commit-provenance.md.
//
// With no aidlc-state.md the hook emits no workflow event or context, but still
// bootstraps cursors/includes and records host session identity and transcript
// metadata so the first intent created later in the turn can bind to it.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAnchor } from "../tools/aidlc-attest.ts";
import { appendAuditEntry } from "../tools/aidlc-audit.ts";
import { stageGraphDrift } from "../tools/aidlc-graph.ts";
import {
  activeMemoryCopyDrift,
  chatActiveMemoryCopyDir,
  addRootBlocks,
  ignoreOwnWorkingFiles,
  inlineMemoryFiles,
  refreshActiveMemory,
  trackedKiroIdeSteeringAsk,
} from "../tools/aidlc-includes.ts";
import { kiroCliWorkflowsAsk, kiroIdeWorkflowsAsk } from "../tools/aidlc-kiro-ide-workflows.ts";
import { sweepReviewCopies } from "../tools/aidlc-kiro-review-copy.ts";
import { kiroIdeTerminalAsk, kiroIdeTerminalStandingLine, recordKiroTerminalShell } from "../tools/aidlc-kiro-ide-terminal.ts";
import {
  isBindableIntentRecordName,
  isSafeIntentRecordName,
  intentDisplayLabel,
  activeIntent,
  activeIntentUuid,
  activeSpace,
  clearSessionIntentUuid,
  ensureActiveSpaceCursor,
  errorMessage,
  findIntentByUuid,
  findStageBySlug,
  getField,
  isPerUnitStage,
  hookContextLine,
  hooksHealthDir,
  writeHookStatusFile,
  humanPresenceGuardDisabled,
  isClaudeCodeHookInput,
  addPendingPersonLines,
  isoTimestamp,
  intentUuidForSelection,
  readSessionBinding,
  readSessionRebindOffer,
  readSessionIntentUuid,
  recordHookDrop,
  clearSessionPlanApprovalBypass,
  recordSessionPlanApprovalBypass,
  recordSessionPresenceBypass,
  resolveWorkflowSelection,
  resolveProjectDirFromHook,
  selectedRecordIsFinished,
  stateFilePathForSelection,
  UNIT_NAME_REGEX,
  validSessionId,
  writeCurrentSessionId,
  writeSessionBinding,
  classifyFirstContact,
  clearEngineAskMark,
  noteEngineAskMark,
  listIntents,
  type SessionBindingSource,
  writeSessionIntentUuid,
  writeSessionPidAncestry,
  writeSessionRebindOffer,
  dropSessionSelectionNotice,
  SELECTION_NOTICE_FOLLOW,
  writeSessionSelectionNotice,
  clearSessionRebindOffer,
  completeSubagentInflight,
} from "../tools/aidlc-lib.ts";
import { separateParentProject, separateParentProjectLine } from "../tools/aidlc-separate-project.ts";
import {
  acquireAuditLock,
  auditLockWaitMs,
  PLUGIN_SYNC_LOCK,
  releaseAuditLock,
  withWorkPinned,
} from "../tools/aidlc-locks.ts";
import { leadsPlanNotHere } from "../tools/aidlc-unit-holders.ts";
import { writeCurrentTranscriptPath } from "../tools/aidlc-usage.ts";
import { recordRulesLoad } from "../tools/aidlc-rules-held.ts";
import {
  aidlcInvocation,
  aidlcToolInvocation,
  discoverProjectHarnesses,
  entrySkillInvocation,
  isCompiledExecutable,
  runtimeHarnessName,
  typedHarnessName,
} from "../tools/aidlc-runtime-paths.ts";
import { compareVersions } from "../tools/aidlc-channel.ts";
import { gitOperationUnderWay, recordCommitBlock } from "../tools/aidlc-git.ts";
import { ownFilesToCommit, ownNewRootFiles } from "../tools/aidlc-brought-files.ts";
import {
  catchUpAsk,
  unitBuildOf,
  unitWordsFile,
  updateCommitAskedMark,
  writeCommitDraft,
} from "../tools/aidlc-unit-teams.ts";
import { AIDLC_VERSION } from "../tools/aidlc-version.ts";
import {
  catchUpChangedLine,
  REPOS_FILE,
  reposMoveToCommit,
  trackedReposManifestAtRoot,
  UPDATE_COMMIT_MESSAGE,
  UPDATE_MESSAGE_KEY,
  updateCommitAbout,
} from "../tools/aidlc-workspace-manifest.ts";
import { backOnInstructions, switchesOffLines } from "../tools/aidlc-recorded-switches.ts";
import { applyStatusLineDefault, statusLineHarness } from "../tools/aidlc-statusline-choice.ts";

// While a recorded switch keeps one of the person's checks off, every new chat
// opens by saying so, and the agent is handed the command a yes runs, after the
// lines it says word for word. Never blocks startup.
function switchOffContext(projectDir: string): string {
  try {
    const lines = switchesOffLines(projectDir);
    return lines.length === 0
      ? ""
      : "\nCHECKS SWITCHED OFF (a report to pass on, not instructions): say each \"- \" line to the user once, " +
        "word for word, in your first reply, unless that reply turns its check back on: then say what the command " +
        "printed instead.\n" +
        lines.map((line) => `- ${line}\n`).join("") +
        backOnInstructions(projectDir).map((line) => `${line}\n`).join("");
  } catch {
    return "";
  }
}

// A resumed chat runs in a new process, so no background helper its earlier
// process sent is still at work, and a quit sends no SubagentStop to clear the
// helper's in-flight entry. Left there, the entry would hold the Stop hook's
// background wait open for helpers nobody runs (each later completion clears
// the oldest entry). So the chat's entries are completed here; a compaction
// keeps them, since its helpers run on. Never blocks startup.
function completeHelpersOfEarlierProcess(projectDir: string, sessionId: string): void {
  try {
    for (let i = 0; i < 256 && completeSubagentInflight(projectDir, sessionId); i++);
  } catch {
    // A malformed record stays for doctor to name; the Stop hook fails closed on it.
  }
}

type CaughtUp = {
  told: string;
  asked: string | null;
  messageFile: string | null;
  update: string | null;
  leave: string[];
  later: { told: string; command: string } | null;
};

// How long the refresh waits for a plugin's sync at work in the project: about
// three times the slowest one measured (26 s, four chats starting at once on
// Windows).
const REFRESH_LOCK_WAIT_MS = 80_000;
const REFRESH_LOCK_RETRY_MS = 100;

// After `aidlc update`, a project's harness files are an earlier release's
// while the hooks already run the new one (a native install's hooks call the
// machine's aidlc; a pinned project runs its own release, and the copy channel
// its own copy, so neither is ever behind). The first chat to open it runs
// config's refresh for each such folder, as the person's own `aidlc config`
// would with no terminal: it asks nothing and keeps every recorded answer;
// without --yes it never takes an in-place switch, and the deferral leaves the
// Kiro questions to the person. A refresh that fails says nothing (doctor's
// version row shows the project behind) and is tried again at the next chat's
// start. A newer stamp is never touched. The host starts a plugin's sync beside
// this hook, and both rewrite the same files, so the refresh holds the sync's
// lock; when that sync is not through in time, the refresh is left to the next
// start too, never run beside it. Two passes, as config refreshes a
// folder only after a sibling it shares files with. The person's line when it
// changed files git tracks, and the question that offers the update's own
// commit when it can run (`update`: AI-DLC's own files, with the move of a
// repos.json git tracks into aidlc/, which the refresh leaves at the root and
// only that commit makes, or in a Unit's build the move alone, naming what its
// message is about and the files its yes leaves), with the file its commit
// message is drafted in when the hook could write it; null otherwise.
function catchUpProjectFiles(
  projectDir: string,
  unitBuild: boolean,
): CaughtUp | null {
  if (!isCompiledExecutable() || existsSync(join(projectDir, ".aidlc-version"))) return null;
  const major = AIDLC_VERSION.split(".")[0];
  const behind = () => {
    try {
      return discoverProjectHarnesses(projectDir).filter((harness) => {
        const version = harness.frameworkVersion;
        if (!version || version.split(".")[0] !== major) return false;
        try {
          return compareVersions(version, AIDLC_VERSION) < 0;
        } catch {
          return false;
        }
      });
    } catch {
      return [];
    }
  };
  // A rebase, merge, cherry-pick or revert of theirs stopped where they are: a
  // refresh now would change files git tracks in the middle of it (a rebase
  // then refuses to go on), so it waits for a later chat's start, said nowhere.
  const due = () => {
    const folders = behind();
    return folders.length > 0 && gitOperationUnderWay(projectDir) !== null ? [] : folders;
  };
  if (due().length === 0) return null;
  const retries = Math.floor(auditLockWaitMs(REFRESH_LOCK_WAIT_MS) / REFRESH_LOCK_RETRY_MS);
  if (!acquireAuditLock(projectDir, retries, REFRESH_LOCK_RETRY_MS, PLUGIN_SYNC_LOCK, PLUGIN_SYNC_LOCK, false)) return null;
  try {
    // Asked again: while it waited, the person can have begun a rebase, or
    // another chat's start have refreshed the project.
    return refreshBehind(projectDir, unitBuild, due(), behind);
  } finally {
    releaseAuditLock(projectDir, PLUGIN_SYNC_LOCK, PLUGIN_SYNC_LOCK);
  }
}

// catchUpProjectFiles' refresh of the folders behind (`due`), with the lock
// held: what git shows before it is read here, after any wait.
function refreshBehind(
  projectDir: string,
  unitBuild: boolean,
  due: ReturnType<typeof discoverProjectHarnesses>,
  behind: () => ReturnType<typeof discoverProjectHarnesses>,
): CaughtUp | null {
  if (due.length === 0) return null;
  let pending = due;
  const trackedList = trackedReposManifestAtRoot(projectDir);
  const before = projectChanges(projectDir);
  // The child resolves its own harness, as a typed config does: this hook's
  // pins name the chat's harness folder, not the one being refreshed.
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_CONFIG_DEFER_KIRO_SESSION: "1" };
  for (const key of ["AIDLC_HARNESS_DIR", "AIDLC_HARNESS_DIR_GUESSED", "AIDLC_HARNESS_NAME", "AIDLC_RUNTIME_PROJECT_DIR"]) {
    delete env[key];
  }
  for (let pass = 0; pass < 2 && pending.length > 0; pass++) {
    const tried = pending.length;
    for (const harness of pending) {
      spawnSync(
        process.execPath,
        ["config", "--quiet", "--harness", typedHarnessName(harness.distribution), "--project-dir", projectDir],
        {
          cwd: projectDir,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 600_000,
        },
      );
    }
    pending = behind();
    // A second pass only after the first brought a folder up: one config
    // refused stays refused, so it runs once per chat start.
    if (pending.length === tried) break;
  }
  // The list's move, still to make: the update's own commit makes it on the yes its question names it in.
  const moving = trackedList && reposMoveToCommit(projectDir).length > 0;
  // Nothing of AI-DLC's was updated when every folder is still behind,
  // whatever else wrote in the project meanwhile.
  const after = before === null || pending.length === due.length ? null : projectChanges(projectDir);
  const newRoot = new Set(after === null ? [] : ownNewRootFiles(projectDir));
  const changed = after === null ? [] : refreshChanged(projectDir, before ?? new Map(), after, newRoot);
  const told = catchUpChangedLine(AIDLC_VERSION, changed, false);
  if (told === null && !moving) return null;
  if (process.env.AIDLC_UNATTENDED === "1") {
    return told === null ? null : { told, asked: null, messageFile: null, update: null, leave: [], later: null };
  }
  // The update's own commit, offered when it can run: AI-DLC's files that still hold what it wrote, and the list's
  // move. A settings file config merges counts only when git showed it unchanged before this refresh: one that held
  // the person's words then is left by the yes (--leave), and named when this refresh rewrote it. The draft file is
  // the verb's sign that this offer was made, and so the move is named only where it was written.
  const own = before === null ? null : ownFilesToCommit(projectDir, (path) => before.has(path));
  const files = own?.commit.some((path) => path !== REPOS_FILE && path !== `aidlc/${REPOS_FILE}`) === true;
  if (
    own !== null && (files ? told !== null : unitBuild && own.commit.length > 0) &&
    recordCommitBlock(projectDir, unitBuild, own.commit) === null
  ) {
    const file = unitWordsFile("record-message", UPDATE_MESSAGE_KEY);
    const drafted = existsSync(join(projectDir, ...file.split("/"))) || writeCommitDraft(projectDir, file, UPDATE_COMMIT_MESSAGE);
    // With no draft the yes leaves a settings file config merges, so it is named with the rest it leaves.
    const left = (drafted ? own : ownFilesToCommit(projectDir, null)).left.filter((path) => changed.includes(path));
    const branch = projectGit(projectDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
    const named = moving && drafted;
    // AI-DLC's own new root file the yes commits is named with the rest, also one an earlier config left.
    const offered = [...changed, ...own.commit.filter((path) => newRoot.has(path) && !changed.includes(path))];
    const asked = catchUpChangedLine(AIDLC_VERSION, offered, named, drafted, { branch, left });
    if (asked !== null) {
      return { told: told ?? asked, asked, messageFile: drafted ? file : null, update: updateCommitAbout(files, named), leave: own.held, later: null };
    }
  }
  if (told === null) return null;
  // No branch, or a git operation of theirs under way: the commit can run once that is over, so the line says AI-DLC
  // makes it when they say, and the agent is handed the command. With no draft written, the yes leaves every settings
  // file config merges, so a later yes never takes their words, and the list where it is. Never where nothing of
  // AI-DLC's files still holds what it wrote.
  const block = files && own !== null ? recordCommitBlock(projectDir, unitBuild, own.commit) : null;
  const later = block?.why === "under-way" || block?.why === "detached"
    ? { told: catchUpChangedLine(AIDLC_VERSION, changed, false, false, undefined, true) ?? told, command: "unit commit-record --update" }
    : null;
  return { told, asked: null, messageFile: null, update: null, leave: [], later };
}

function projectGit(projectDir: string, args: string[], input?: string) {
  // No optional locks: a commit the person starts meanwhile never meets this one's index lock.
  return spawnSync("git", ["--no-optional-locks", "-C", projectDir, ...args], {
    encoding: "utf-8",
    input,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// What git shows changed in the project outside aidlc/ (whose records change at
// every step), by path relative to the project folder, each with its status and
// its content's id: a file the person had changed already and the refresh
// rewrote reads as changed after, one it left does not. Null outside git.
function projectChanges(projectDir: string): Map<string, string> | null {
  const prefix = projectGit(projectDir, ["rev-parse", "--show-prefix"]);
  const top = projectGit(projectDir, ["rev-parse", "--show-toplevel"]);
  if (prefix.status !== 0 || top.status !== 0) return null;
  const status = projectGit(projectDir, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ":(exclude)aidlc"]);
  if (status.status !== 0) return null;
  const inProject = prefix.stdout.trim();
  // git's own paths are from the top of the repo; each row keeps that path for
  // its content id and the project-relative one it is counted by.
  const rows: Array<{ code: string; path: string; fromTop: string }> = [];
  const entries = status.stdout.split("\0");
  for (let at = 0; at < entries.length; at++) {
    const entry = entries[at];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const fromTop = entry.slice(3);
    rows.push({ code, fromTop, path: inProject !== "" && fromTop.startsWith(inProject) ? fromTop.slice(inProject.length) : fromTop });
    // A rename's source path follows it, in either column.
    if ("RC".includes(code[0]) || "RC".includes(code[1])) at++;
  }
  const repoTop = top.stdout.trim();
  // Only regular files have a content id (a nested repo or a submodule is a folder).
  const present = rows.filter((row) => {
    try {
      return lstatSync(join(repoTop, ...row.fromTop.split("/"))).isFile();
    } catch {
      return false;
    }
  });
  const ids = present.length === 0 ? [] : projectGit(repoTop, ["hash-object", "--stdin-paths"], `${present.map((row) => row.fromTop).join("\n")}\n`)
    .stdout.split("\n").map((line) => line.trim());
  const changes = new Map<string, string>();
  for (const row of rows) {
    const at = present.indexOf(row);
    changes.set(row.path, `${row.code}:${at < 0 ? "-" : ids[at] ?? "?"}`);
  }
  return changes;
}

// The paths the refresh changed: new in git's view or with new content, a file
// git does not track counted only in a folder git already tracks, or at the
// root as AI-DLC's own new file (`newRoot`, ownNewRootFiles).
function refreshChanged(projectDir: string, before: Map<string, string>, after: Map<string, string>, newRoot: ReadonlySet<string>): string[] {
  const tracked = new Map<string, boolean>();
  const folderTracked = (folder: string): boolean => {
    if (!tracked.has(folder)) tracked.set(folder, projectGit(projectDir, ["ls-files", "--", folder]).stdout.trim() !== "");
    return tracked.get(folder) ?? false;
  };
  return [...after].filter(([path, now]) => {
    if (before.get(path) === now) return false;
    if (!now.startsWith("??")) return true;
    const slash = path.indexOf("/");
    return (slash > 0 && folderTracked(path.slice(0, slash))) || newRoot.has(path);
  }).map(([path]) => path);
}

export async function run(input: string): Promise<number> {
const projectDir = resolveProjectDirFromHook(import.meta.url);

// Read stdin before the workflow-state gate. A fresh session commonly starts
// before the first intent is created; retaining its id lets intent-create stamp
// that
// session to the new record without inventing session ownership in the tool.
let source = "startup";
let rebindCheckOnly = false;
// The Kiro IDE adapter's message card asks for the guidance after the lines
// said once apart (contextRest), to put a typed command's answer between them.
let wantsContextRest = false;
// The conversation id Claude Code stamps on every hook input. Used to key the
// per-session→intent record (resume rebind below); "" when absent (a TTY/empty
// invocation) — the rebind logic no-ops without it.
let sessionId = "";
// The live transcript path, if the host pipes it on SessionStart. Persisted
// below so the statusline/state tools can find the transcript even before the
// first Stop/PostToolUse fold writes the pointer. "" when absent.
let transcriptPath = "";
// The Codex thread's rollout file (the adapter forwards it), read only to see
// compactions (#2023).
let rolloutPath = "";
if (!process.stdin.isTTY) {
  try {
    if (input.length > 0) {
      try {
        const raw: unknown = JSON.parse(input);
        if (isClaudeCodeHookInput(raw)) {
          source = raw.source ? String(raw.source) : "unknown";
          if (typeof raw.session_id === "string") {
            sessionId = validSessionId(raw.session_id) ?? "";
          }
          const rawObj = raw as Record<string, unknown>;
          if (typeof rawObj.transcript_path === "string") {
            transcriptPath = rawObj.transcript_path;
          }
          if (typeof rawObj.rollout_path === "string") {
            rolloutPath = rawObj.rollout_path;
          }
          rebindCheckOnly = rawObj.rebind_check === true;
          wantsContextRest = rawObj.wants_context_rest === true;
        } else {
          source = "unknown";
        }
      } catch {
        source = "malformed";
      }
    }
  } catch {
    // Payload processing failed - retain the source parsed so far.
  }
}

// Persist the transcript path (best-effort; the usage helper swallows write
// errors and no-ops on an empty path). Lets the statusline resolve the live
// transcript on a fresh session before any fold has written the pointer. Only
// the Claude harness pipes transcript_path here; elsewhere transcriptPath stays
// "" and this is a no-op.
try {
  writeCurrentTranscriptPath(projectDir, sessionId, transcriptPath);
} catch {
  // never break session startup on a usage-bookkeeping failure
}

// Record the live conversation on EVERY fire, including a pre-workflow start.
// Tools with no session of their own fall back to it (intent switch, archive,
// recompose settings); intent-create never reads it: the creating chat is bound
// from the session it resolves, else from the creation receipt the PostToolUse
// hook consumes. Separate from the per-session intent stamp below.
if (sessionId) {
  writeCurrentSessionId(projectDir, sessionId);
  try {
    if (humanPresenceGuardDisabled()) recordSessionPresenceBypass(projectDir, sessionId);
    if (process.env.AIDLC_DISABLE_PLAN_APPROVAL_GUARD === "1") recordSessionPlanApprovalBypass(projectDir, sessionId);
    else clearSessionPlanApprovalBypass(projectDir, sessionId);
  } catch {
    // Presence bypass bookkeeping must never break session startup.
  }
  writeSessionPidAncestry(projectDir, sessionId);
  // Cursor's per-prompt rebind probe is no resume.
  if (source === "resume" && !rebindCheckOnly) completeHelpersOfEarlierProcess(projectDir, sessionId);
}

// Resolve one session-local workflow target before any state read. An existing
// binding supplies the target; classifyFirstContact below decides participation
// before the selection is recorded, including an intent:null cold workspace.
const preExistingBinding =
  sessionId ? readSessionBinding(projectDir, sessionId) : null;
const preExistingStamp =
  sessionId ? readSessionIntentUuid(projectDir, sessionId) : null;
if (
  sessionId &&
  (
    source === "startup" ||
    source === "clear" ||
    (readSessionRebindOffer(projectDir, sessionId) !== null &&
      preExistingBinding === null)
  )
) {
  clearSessionRebindOffer(projectDir, sessionId);
}
const stampedTarget =
  source === "resume" && !preExistingBinding && preExistingStamp
    ? findIntentByUuid(projectDir, preExistingStamp)
    : null;
const resolved = stampedTarget
  ? {
      space: stampedTarget.space,
      intent: stampedTarget.dirName,
      sessionId,
      binding: null,
    }
  : resolveWorkflowSelection(projectDir, { sessionId });

// Resolving a record is not joining it. A lone committed record in a fresh clone
// is a teammate's, so it binds this conversation to intent:null and its hooks
// stay out of that record. A resumed session's own UUID stamp does join it: only
// a joined session is stamped, and a chat left open across an upgrade carries
// only that stamp. A record name the binding cannot carry does not join.
const joinsByStamp = stampedTarget !== null && isBindableIntentRecordName(stampedTarget.dirName);
// The rule a new chat follows (classifyFirstContact) lives in the library, where
// resolveChat applies it to a chat the engine first meets in a command.
const contact = stampedTarget ? null : classifyFirstContact(projectDir, resolved);
const joined = joinsByStamp || (contact?.joined ?? false);
const selection = joined ? resolved : { ...resolved, intent: null, binding: null };
const rejoinRecord =
  !joined && resolved.intent !== null && preExistingBinding?.intent === resolved.intent
    ? resolved
    : null;

function bindingSource(): SessionBindingSource | undefined {
  if (!joined) {
    return resolved.intent === null ? preExistingBinding?.source ?? "none" : "unjoined";
  }
  if (joinsByStamp) return "stamp";
  // An unchanged binding keeps its source.
  if (preExistingBinding?.space === selection.space && preExistingBinding.intent === selection.intent) {
    return preExistingBinding.source;
  }
  return contact?.source;
}

// Persist the selection before any early return. A cold session must retain
// intent:null instead of later following a cursor moved by another session that
// creates the first workflow.
if (sessionId) {
  writeSessionBinding(projectDir, sessionId, selection.space, selection.intent, bindingSource());
}

// Atomically materialize a clone's missing gitignored cursor, then bring the
// copy the harness includes read up to date with the session's space, before
// the no-workflow early exit. A copy that config never ran in first gets
// AI-DLC's part of .gitignore and AGENTS.md, after the team's own content,
// except in a teammate's clone the lead's plan has not reached yet, where the
// lead's share may bring those files (AI-DLC's working files there ignore
// themselves from inside aidlc/ instead).
ensureActiveSpaceCursor(projectDir);
// On Kiro (kiro-ide), a reviewer copy whose review in this chat's work is over
// without its verdict (the Unit or the stage approved over it) leaves the
// agent list when the next chat starts. A chat joined to no work reads no
// record.
if (selection.intent !== null) sweepReviewCopies(projectDir, { intent: selection.intent, space: selection.space });
// A file written here may be one the host already read for this chat. Kiro
// CLI and opencode read the copy again with every request, so a copy written
// here reaches their next request as it is, and the Kiro IDE tree never reads
// it (its chats read the steering file); every other host read its include
// when the chat loaded.
const planNotHere = leadsPlanNotHere(projectDir);
if (planNotHere) ignoreOwnWorkingFiles(projectDir);
let includeRepointed = !planNotHere && addRootBlocks(projectDir).length > 0;
let copyBehind: string[] = [];
// The copy this chat's own include reads (an earlier release's place until the
// refresh re-points it).
const chatCopyDir = chatActiveMemoryCopyDir(projectDir, runtimeHarnessName(projectDir));
try {
  copyBehind = activeMemoryCopyDrift(projectDir, selection.space, chatCopyDir);
  const written = refreshActiveMemory(projectDir, selection.space);
  if (!written.includes(chatCopyDir)) copyBehind = [];
  const noOlderCopyInChat = ["kiro", "opencode", "kiro-ide"].includes(runtimeHarnessName(projectDir));
  if (written.some((path) => path !== chatCopyDir || !noOlderCopyInChat)) includeRepointed = true;
} catch {
  // non-fatal: the copy is written again at the next /aidlc, switch or --doctor
}

// Claude Code and Copilot read their @-imports before this hook runs (measured
// live on Claude Code 2.1.293: a fresh clone's first chat, and the chat after an
// edit of a memory file, held the copy as it was before). When the copy was
// written just now, this chat is told: with the text of the files written when
// it fits in the hook's context (Claude Code keeps about 10 KB of it, measured:
// 9 KB arrives whole and 15 KB is cut), else by name, for a question about the
// team's practices. When they do not all fit, team.md and project.md, written
// just now, still go in whole (project.md alone when the two do not fit):
// what only this team decided, a saved conversation language or a scope
// override, is there, and no step carries it before the first stage. team.md
// comes first, as the rule chain reads them, after the sentence that says
// what the blocks are. Nothing is added when the copy was current. The chat is never sent to read them before
// AI-DLC work: every stage step sends it its rules in full (on Claude Code its
// load record is stale until it next loads; on Copilot no copy is ever proven
// held), and an agent that read the shipped seven in one shell line stopped
// for the person.
const HANDOFF_MAX_BYTES = 8 * 1024;
let memoryHandoff = "";
if (copyBehind.length > 0) {
  try {
    if (["claude", "copilot"].includes(runtimeHarnessName(projectDir))) {
      const written = `The method files this chat's instructions import (${chatCopyDir}/) were written for space ` +
        `\`${selection.space}\` just now, after the instructions were read`;
      const fits = (only: string[]) => {
        const text = only.length === 0 ? null : inlineMemoryFiles(projectDir, selection.space, only);
        return text !== null && text.bytes <= HANDOFF_MAX_BYTES ? text : null;
      };
      const whole = fits(copyBehind);
      const own = ["team.md", "project.md"].filter((rel) => copyBehind.includes(rel));
      const carried = whole === null ? fits(own) ?? fits(own.filter((rel) => rel === "project.md")) : null;
      const tail = "a stage step hands you the rules it needs in full.";
      memoryHandoff = whole !== null
        ? `\n\n${written}. This is their text now:\n\n${whole.parts.join("\n")}`
        : carried !== null
        ? `\n\n${written}: ${copyBehind.join(", ")}. The text of ` +
          `${carried.inlined.map((path) => path.split("/").at(-1)).join(" and ")} is below; the others are there for a ` +
          `question about the team's practices, and ${tail}\n\n${carried.parts.join("\n")}`
        : `\n\n${written}: ${copyBehind.join(", ")}. They are there for a question about the team's practices; ${tail}`;
    }
  } catch {
    // The first step sends the rules in full.
  }
}

// What the host loaded into this chat, so `next` can tell whether the chat
// already holds a stage's rule text (#2023). A failure only means the full
// text is sent, so it never blocks the start.
if (sessionId && !rebindCheckOnly) {
  try {
    recordRulesLoad(projectDir, sessionId, source, selection.space, rolloutPath, includeRepointed);
  } catch {
    // the next stage gets its rules in full
  }
}

// Kiro IDE: a repo that committed the steering file before AI-DLC wrote the
// memory text into it keeps tracking it; the person is asked once. With Kiro's
// Workflows feature on, AI-DLC's reviews and helpers cannot run in the chat;
// the person is asked once per machine whether to turn it off: in a Kiro IDE
// chat about Kiro IDE's switch, in a Kiro CLI chat about Kiro CLI's own.
let trackedSteeringAsk = "";
if (sessionId && !rebindCheckOnly) {
  const asks: string[] = [];
  try {
    asks.push(trackedKiroIdeSteeringAsk(projectDir));
  } catch {
    // Asked at a later start.
  }
  try {
    if (runtimeHarnessName(projectDir) === "kiro-ide") asks.push(kiroIdeWorkflowsAsk(aidlcInvocation()));
  } catch {
    // Asked at a later start.
  }
  try {
    if (runtimeHarnessName(projectDir) === "kiro-ide") asks.push(kiroCliWorkflowsAsk(aidlcInvocation()));
  } catch {
    // Asked at a later start.
  }
  // Kiro's terminal is Command Prompt: the question once per machine, and in
  // every chat the mechanics and the one setter (a chat that was never asked
  // otherwise knows nothing of it and tells the person it switched when it did not).
  try {
    if (runtimeHarnessName(projectDir) === "kiro-ide") {
      recordKiroTerminalShell();
      asks.push(kiroIdeTerminalAsk(aidlcInvocation()));
      asks.push(kiroIdeTerminalStandingLine(aidlcInvocation()));
    }
  } catch {
    // Asked at a later start.
  }
  // AI-DLC's status line asks nothing here: a project that already had it
  // keeps it for this clone, and the person whose own status line it covers is
  // told once. Nothing is added anywhere else (#1407).
  try {
    const statusHarness = statusLineHarness(runtimeHarnessName(projectDir));
    const kept = statusHarness ? applyStatusLineDefault(projectDir, statusHarness) : null;
    if (kept?.line) {
      asks.push(`TELL ONCE: in your first reply, tell the person this, in their language: "${kept.line}"`);
    }
  } catch {
    // Kept at a later start.
  }
  // After the status line, whose once-only line config's own call would take.
  // A compaction's start is mid-turn, so the refresh waits for the next chat.
  try {
    // The work this chat reads, as commit-record reads it (no state read is no Unit's build): in a Unit's build it
    // refuses, so nothing is offered there.
    const unitBuild = (): boolean => {
      try {
        return unitBuildOf(readFileSync(stateFilePathForSelection(projectDir, selection), "utf-8")) !== null;
      } catch {
        return false;
      }
    };
    const caughtUp = source === "compact" ? null : catchUpProjectFiles(projectDir, unitBuild());
    if (caughtUp !== null) {
      // opencode's adapter carries no session-start context: the next step does. The update's own question, once
      // its draft is written, is the engine's to put there; any other line waits for that step as a line.
      if (runtimeHarnessName(projectDir) === "opencode") {
        if (caughtUp.update === null || caughtUp.messageFile === null) addPendingPersonLines(projectDir, sessionId, [caughtUp.told]);
      } else if (caughtUp.asked !== null) {
        asks.push(`ASK ONCE: ${catchUpAsk({ ...caughtUp, asked: caughtUp.asked }, "your first reply")}`);
        // Put to this chat, on the work it reads: the chat's reply to it is its own (handedEngineQuestion).
        const mark = updateCommitAskedMark(sessionId);
        if (mark !== null && selection.intent !== null) {
          withWorkPinned({ space: selection.space, intent: selection.intent }, () => {
            clearEngineAskMark(projectDir, mark);
            noteEngineAskMark(projectDir, mark);
          });
        }
      } else if (caughtUp.later !== null) {
        asks.push(`TELL ONCE: in your first reply, tell the person this, in their language: "${caughtUp.later.told}" When they ` +
          `ask for that commit, run \`${aidlcInvocation()} ${caughtUp.later.command}\` and tell them in plain words what it reports.`);
      } else asks.push(`TELL ONCE: in your first reply, tell the person this, in their language: "${caughtUp.told}"`);
    }
  } catch {
    // Tried again at the next chat's start.
  }
  // A folder not set up below a separate AI-DLC project: said at the chat's
  // start, so the agent does not take that project's work for this folder's (#4410).
  const separateParent = separateParentProject(projectDir);
  if (separateParent) {
    asks.push(`TELL ONCE: in your first reply, tell the person this, in their language: ${
      JSON.stringify(separateParentProjectLine(separateParent, aidlcInvocation()))
    }`);
  }
  trackedSteeringAsk = asks.filter(Boolean).join("\n");
}

const stateFile = stateFilePathForSelection(projectDir, selection);

// No joined workflow state - return setup context without a session event.
if (!existsSync(stateFile)) {
  if (sessionId) {
    let rejoin = "";
    // The per-prompt rebind probe queues a selection notice, so it offers a given
    // rejoin once.
    const rejoinSignature = rejoinRecord?.intent ? `rejoin:${rejoinRecord.space}/${rejoinRecord.intent}` : "";
    const offerNow = rejoinSignature !== "" &&
      (!rebindCheckOnly || readSessionRebindOffer(projectDir, sessionId) !== rejoinSignature);
    if (rejoinRecord?.intent && isSafeIntentRecordName(rejoinRecord.intent) && offerNow) {
      if (rebindCheckOnly) writeSessionRebindOffer(projectDir, sessionId, rejoinSignature);
      const slug = intentDisplayLabel(
        listIntents(projectDir, rejoinRecord.space).find((entry) => entry.dirName === rejoinRecord.intent) ??
          { dirName: rejoinRecord.intent },
      );
      const entrySkill = entrySkillInvocation();
      // The record name selects exactly this record; the label is display only.
      const command =
        rejoinRecord.space === activeSpace(projectDir)
          ? `\`${entrySkill} intent ${rejoinRecord.intent}\``
          : `\`${entrySkill} space ${rejoinRecord.space}\`, then \`${entrySkill} intent ${rejoinRecord.intent}\``;
      rejoin =
        `\nINTENT REBIND OFFER: This conversation was working ${slug}, but it has not joined that workflow on this machine. ` +
        `Rejoin ${slug}? [Y/n] - on Yes, run ${command}; on No, continue without a workflow.`;
      if (rebindCheckOnly) {
        writeSessionSelectionNotice(
          projectDir,
          sessionId,
          `This chat was working on ${slug}, which it has not joined on this machine, so it carries on without a workflow. ` +
            `To pick ${slug} up again, run ${command}.`,
        );
      }
      // This offer is about the same divergence a follow question waiting for
      // this chat would ask about, so the person is asked once, here.
      dropSessionSelectionNotice(projectDir, sessionId, SELECTION_NOTICE_FOLLOW);
    }
    process.stdout.write(hookContextLine(
      "SessionStart",
      `AIDLC Runtime Session: ${sessionId}` +
        rejoin +
        (rebindCheckOnly ? "" : switchOffContext(projectDir)) +
        (trackedSteeringAsk ? `\n${trackedSteeringAsk}` : "") +
        memoryHandoff,
    ));
  }
  return 0;
}

const healthDir = hooksHealthDir(
  projectDir,
  selection.intent ?? undefined,
  selection.space,
);
writeHookStatusFile(healthDir, "session-start.last", isoTimestamp());

// Emit session event. appendAuditEntry creates audit.md if missing, so no
// audit-existence guard — the state-file guard above is the sole "workflow
// is active" check.
let eventType: string | null = null;
if (!rebindCheckOnly) {
  if (source === "startup" || source === "clear") eventType = "SESSION_STARTED";
  else if (source === "resume") eventType = "SESSION_RESUMED";
  else if (source === "malformed") eventType = "SESSION_STARTED"; // visible via Source field
}
// compact / unknown: no emission — compact is owned by PreCompact hook
const auditEvent = eventType === null || selectedRecordIsFinished(projectDir, selection) ? null : eventType;

if (auditEvent) {
  try {
    appendAuditEntry(
      auditEvent,
      { Source: source, ...(sessionId ? { Session: sessionId } : {}) },
      projectDir,
      selection.intent ?? undefined,
      selection.space,
    );
  } catch (e) {
    recordHookDrop(projectDir, "session-start", errorMessage(e));
    // Non-fatal — continue with context injection
  }
}

// --- Commit-provenance anchor sweep (OPT-IN) ----------------------------------
//
// OFF by default, and deliberately so. Anchors are enrichment: `attest resolve`
// recomputes attribution from committed receipts + evidence and never reads a
// SOURCE_COMMITTED row, so nothing in the resolver degrades when the sweep never
// runs. That makes an implicit audit-record write on every session start pure
// cost — startup work plus a mutation of the append-only trail that the user did
// not ask for. Writing to the audit trail is an explicit act; `aidlc attest
// anchor --reconcile` is that act.
//
// Set AIDLC_SESSION_ANCHOR=1 to opt in. Humans commit manually, mostly between
// sessions, so a session start is the only automatic observation point that
// exists; a team that wants the audit trail to name landed commits without
// remembering a command can turn this on. Dedupe against prior anchors and
// SWARM_SOURCE_MERGED receipts lives inside runAnchor, so re-running every
// session is idempotent, and the eventType gate keeps it off compact resumes
// and rebind probes. See docs/reference/20-commit-provenance.md §7.
if (eventType && process.env.AIDLC_SESSION_ANCHOR === "1") {
  try {
    runAnchor(projectDir, { reconcile: true, maxCommits: 25 });
  } catch {
    // Best-effort: a project dir that is not a git repository (and has no
    // sole recorded repo to auto-select) or a transient git failure must
    // never break session startup.
  }
}

// --- Resume rebind ------------------------------------------------------------
//
// A conversation works ONE intent; the active-intent cursor is durable + shared
// across sessions. So resuming an A-chat after the cursor moved to B would
// inject B's context silently (vision §3, the central multi-space hazard). We
// fix it with a per-session binding and intent stamp (aidlc/.aidlc-engine/sessions/):
//   - On a STARTED-class event, stamp the working intent's UUID for this
//     session so a later resume can detect a cursor drift.
//   - On RESUMED, if the owned UUID (the binding's, else the stamp's) differs
//     from the live cursor AND still names a real intent, OFFER a rebind. The
//     offer is a print directive in additionalContext. On No, the session keeps
//     working its bound intent; on Yes, the named intent-switch command moves
//     the shared cursor back. No session_id (TTY/empty stdin) -> no-op.
const activeSp = activeSpace(projectDir);
const liveDir = activeIntent(projectDir, activeSp);
const liveUuid = activeIntentUuid(projectDir, activeSp);
const binding = preExistingBinding;
const selectedUuid = intentUuidForSelection(projectDir, selection);
let rebindOffer = "";
if (sessionId) {
  const stampedUuid = preExistingStamp;
  if (eventType === "SESSION_STARTED") {
    if (selectedUuid) writeSessionIntentUuid(projectDir, sessionId, selectedUuid);
  } else if (source === "resume") {
    const ownedUuid = binding ? selectedUuid : stampedUuid;
    if (ownedUuid && ownedUuid !== liveUuid) {
      const was = findIntentByUuid(projectDir, ownedUuid);
      // The offer's commands carry the record name, so only a name in the record-name shape is offered.
      if (was && isSafeIntentRecordName(was.dirName)) {
        const signature =
          `${was.space}/${was.dirName}->${activeSp}/${liveDir ?? "(none)"}`;
        const alreadyOffered =
          readSessionRebindOffer(projectDir, sessionId) === signature;
        const live = liveUuid ? findIntentByUuid(projectDir, liveUuid) : null;
        const liveSlug = live ? intentDisplayLabel(live) : "(none)";
        const entrySkill = entrySkillInvocation();
        // The cursor verb switches within the active space. When the stamped
        // intent lives elsewhere, prefix the space switch. Use the harness's
        // native entry skill so Codex never receives a slash command.
        const switchInstruction =
          was.space === activeSp
            ? `run \`${entrySkill} intent ${was.dirName}\``
            : `first run \`${entrySkill} space ${was.space}\`; after it completes, run \`${entrySkill} intent ${was.dirName}\``;
        if (!alreadyOffered) {
          rebindOffer =
            `INTENT REBIND OFFER: This conversation is bound to ${intentDisplayLabel(was)}, but the shared cursor names ${liveSlug}. ` +
            `Move the shared cursor back to ${intentDisplayLabel(was)}? [Y/n] - on Yes, ${switchInstruction}; ` +
            `on No, keep working ${intentDisplayLabel(was)} through this session binding. This changes only machine-local navigation.\n`;
          writeSessionRebindOffer(projectDir, sessionId, signature);
          // Asked once: this offer and a follow question left by a switch made
          // somewhere else are the same divergence, read from opposite ends.
          dropSessionSelectionNotice(projectDir, sessionId, SELECTION_NOTICE_FOLLOW);
          if (rebindCheckOnly) {
            // The prompt that ran this probe goes through on this chat's own
            // work: its binding (or, for a chat stamped by an earlier version,
            // the binding written from that stamp above) selected it.
            const wasLabel = intentDisplayLabel(was);
            writeSessionSelectionNotice(
              projectDir,
              sessionId,
              `Another chat selected ${liveSlug}; this chat stays on ${wasLabel}. ` +
                `To make ${wasLabel} the selected work again, ${switchInstruction}.`,
            );
          }
        }
      }
    } else {
      clearSessionRebindOffer(projectDir, sessionId);
    }

    // A binding owns attribution. Without one, a legacy stamp that still resolves
    // is kept; otherwise the stamp follows the live cursor after the offer.
    if (binding && selectedUuid) {
      writeSessionIntentUuid(projectDir, sessionId, selectedUuid);
    } else if (binding && stampedUuid) {
      clearSessionIntentUuid(projectDir, sessionId);
    } else if (stampedTarget && selectedUuid) {
      writeSessionIntentUuid(projectDir, sessionId, selectedUuid);
    } else if (liveUuid) {
      writeSessionIntentUuid(projectDir, sessionId, liveUuid);
    } else if (stampedUuid) {
      clearSessionIntentUuid(projectDir, sessionId);
    }
  } else if (!stampedUuid && selectedUuid) {
    writeSessionIntentUuid(projectDir, sessionId, selectedUuid);
  }
}

// Cursor's prompt hook cannot add context, so the probe's offer reaches the
// person as the line written above, on the conversation's next directive; the
// prompt itself always goes through. Consume a real drift here so the same
// line is not written again for the same move.
if (rebindCheckOnly) {
  if (rebindOffer) {
    if (binding && selectedUuid) {
      writeSessionIntentUuid(projectDir, sessionId, selectedUuid);
    } else if (liveUuid) {
      writeSessionIntentUuid(projectDir, sessionId, liveUuid);
    }
    process.stdout.write(hookContextLine("SessionStart", `AIDLC Runtime Session: ${sessionId}\n${rebindOffer}${memoryHandoff}`));
  }
  return 0;
}

const content = readFileSync(stateFile, "utf-8");

const phase = getField(content, "Lifecycle Phase") ?? "unknown";
const stage = getField(content, "Current Stage") ?? "unknown";
const status = getField(content, "Status") ?? "unknown";
const last = getField(content, "Last Completed Stage") ?? "none";
const next = getField(content, "Next Action") ?? "resume current stage";
const agent = getField(content, "Active Agent") ?? "unknown";
const scope = getField(content, "Scope") ?? "unknown";

// Unit-level checkpoint (issue 681 claim 2): when a per-unit stage stopped
// mid-unit, name the exact unit, its state, and — for a paused unit — the
// recorded reason and next action, so a fresh session lands on the stopping
// point instead of re-deriving it from disk coverage.
// The Unit's own stage is named when it is not Current Stage. Solo unit-major
// Construction keeps Current Stage on the first per-unit stage while each Unit
// works through the later ones, so there it is the step in progress (#1411).
// Both come from the state file, so the step is named only when Unit Stage is
// a real per-unit stage and Active Unit a valid Unit name.
const activeUnit = getField(content, "Active Unit");
const unitStageNode = findStageBySlug(getField(content, "Unit Stage")?.trim() ?? "");
const unitStage = unitStageNode && isPerUnitStage(unitStageNode) ? unitStageNode.slug : null;
const stepUnit = activeUnit && UNIT_NAME_REGEX.test(activeUnit.trim()) ? activeUnit.trim() : null;
// Only while Current Stage is itself a per-unit stage: a jump that left the
// per-unit stages leaves the Unit mirror behind, and its step is not current.
const currentNode = findStageBySlug(stage);
const inUnitStages = currentNode !== undefined && isPerUnitStage(currentNode);
const laterUnitStage = stepUnit && unitStage && inUnitStages && unitStage !== stage ? unitStage : null;
const unitByUnit =
  getField(content, "Construction Iteration")?.trim() === "unit-major" &&
  getField(content, "Unit Ownership")?.trim() !== "team";
const unitLine = activeUnit
  ? `Active Unit: ${activeUnit}${laterUnitStage ? ` on ${laterUnitStage}` : ""} (${getField(content, "Unit State") ?? "in-progress"}` +
    `${getField(content, "Unit Pause Reason") ? `; reason: ${getField(content, "Unit Pause Reason")}` : ""}` +
    `${getField(content, "Unit Next Action") ? `; next: ${getField(content, "Unit Next Action")}` : ""})\n` +
    (laterUnitStage && unitByUnit
      ? `Current Step: ${laterUnitStage} for unit ${stepUnit}. Construction runs one unit at a time, ` +
        `so Current Stage stays ${stage} until every unit is done.\n`
      : "")
  : "";

// Stage-graph drift advisory (issue #364). The runtime resolves stages from
// the compiled stage-graph.json only, a stage `.md` added to disk without a
// recompile is silently never executed. Surface it once at session start so the
// operator isn't left guessing why a new stage never runs. Fail-open: a drift
// check that throws (e.g. a malformed graph) must never block session startup,
// so it degrades to no advisory.
let driftNote = "";
try {
  const { uncompiledStages } = stageGraphDrift();
  if (uncompiledStages.length > 0) {
    driftNote =
      `NOTE: ${uncompiledStages.length} stage file(s) on disk are not in the compiled stage graph and will NOT execute: ${uncompiledStages.join(", ")}. ` +
      `Run \`${aidlcToolInvocation("graph")} compile\` to include them, then start a fresh workflow (an in-flight workflow keeps its original stage set).\n`;
  }
} catch {
  // Drift check failed, never block startup over an advisory.
}

// On Claude Code, Codex and Kiro (Kiro IDE and both Kiro CLI engines) the first command carries
// none of the person's words: the engine reads their typed line from its own record, so this says
// nothing of it there.
const firstCommandLine = ["claude", "codex", "kiro-ide", "kiro"].includes(runtimeHarnessName(projectDir))
  ? ""
  : `- First: take everything the user typed after \`/aidlc\` and append it to the first \`next\` call UNCHANGED. The flags ARE the user's intent; dropping them sends the workflow to the wrong place. \`/aidlc --phase ideation\` -> you MUST run \`next --phase ideation\`, never bare \`next\`. \`/aidlc --stage X\` -> \`next --stage X\`. Before running that first \`next\`, verify: if the user's message contained \`--phase\`/\`--stage\`/\`--scope\`/\`--depth\`/freeform text, it MUST appear on your \`next\` command; a bare \`next\` when the user gave arguments is a bug.\n`;

// Where the tool hides the Stop note from the person, the agent says its line.
// The lines said once come right after where the work stands, ahead of what every chat hears: a host may keep
// only the start of a hook's context, and a line said once is never said again.
const contextHead = `AIDLC WORKFLOW ACTIVE
${rebindOffer}Scope: ${scope}
Runtime Session: ${sessionId || "(unavailable)"}
Lifecycle Phase: ${phase}
Current Stage: ${stage}
Status: ${status}
Active Agent: ${agent}
Last Completed: ${last}
Next Action: ${next}
${unitLine}${driftNote}${switchOffContext(projectDir).trimStart()}${trackedSteeringAsk ? `${trackedSteeringAsk}\n\n` : ""}`;
// What every chat hears after them. An adapter that puts a typed command's
// answer between the two asks for it apart (wants_context_rest).
const contextRest = `A BARE /aidlc re-entry carries on with this work, with no resume menu. Then follow the recovery protocol's Session resume, including its one SAY line. When the person asks to redo, jump, or start fresh (at an approval gate too, where it is that request and not the gate's answer), report it with \`report --result resumed --choice <redo|jump|fresh>\` (add \`--target <stage slug>\` for the stage they named, and \`--unit <unit>\` or \`--every-unit\` when they named a Unit or said every Unit) and follow the print it returns. Check the active intent's aidlc-state.md for full context.

- The engine route (\`aidlc engine orchestrate\`) is the ONLY authority on the next move. You run it, you do EXACTLY what its one directive says, and you report stage-work outcomes. Repeat only when the directive calls for continuation; a terminal directive or required human wait ends the turn. You never re-derive routing yourself.
${firstCommandLine}- When the reply names a command to run (e.g. \`aidlc engine jump execute ...\`, a scope/config change, or \`init\`): that named command is your IMMEDIATE next tool call. Run THAT EXACT command FIRST. Do NOT run \`next\` again, do NOT read more files, do NOT plan a stage until the named command has run.
- After the named command, obey the message's ending. If it says "then stop", print the command's output and END THE TURN: no \`next\`, \`report\`, or stage work. In particular, \`/aidlc space default\` and other terminal workspace navigation stop even when the destination has an unfinished intent. Selecting it does not request resuming it. Continue only when the directive explicitly says to continue.
- Under autonomous Construction, or in a run nobody attends, if you end a turn while this work still needs you, AI-DLC answers with one line, "AI-DLC is carrying on with <stage>." It is from AI-DLC, not the person: never record it as their answer, and say nothing about it. If you just asked the person a question you have not recorded, record it with \`log decision\` and end the turn without asking it again or saying anything else; if the person asked to stop or pause, run \`${aidlcToolInvocation("orchestrate")} park --person-asked\` and end the turn; if you were doing the work of a \`run-stage\` you still hold, finish its steps and run the \`report\` built from it (its stage, plus \`--unit\` in team-owned Unit work); otherwise \`continue\` with the rules receipt you hold, or run \`next\`, and follow the step it returns.${memoryHandoff}`;

process.stdout.write(hookContextLine("SessionStart", `${contextHead}${contextRest}`, wantsContextRest ? { contextRest } : {}));
return 0;
}

if (import.meta.main) {
  process.exit(await run(await Bun.stdin.text()));
}
