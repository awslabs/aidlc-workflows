import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  assertNoSymlinkInChainOrThrow,
  listSpaces,
  readIntentRegistry,
  readRegularFileNoFollowOrThrow,
  recordFileTargetOrThrow,
  removeRecordFileNoFollow,
  resolveWorkflowSelection,
  sessionRecordPath,
  SPACE_NAME_REGEX,
  sessionsDir,
  toPosix,
  validSessionId,
  writeRecordFileNoFollow,
} from "./aidlc-lib.ts";
import { resolveAidlcSettings } from "./aidlc-settings.ts";

// The copy of a request an engine question was asked about, so its answer
// commands carry a short id instead of the request text. Each question gets
// its own file in the gitignored session directory, written once and rewritten
// only to mark it answered or replaced, with the same operating-system
// permissions as the rest of the workspace. The file is removed when the
// question starts work; an unanswered one is kept unless
// `question-retention-days` is set.

// Which ask stored a question: a cold-start ask names new work; a
// new-work-routing ask is about work that already exists. A `compose` entry is
// a report-only or task-less composition, described only when its plan is
// approved: it holds no text, and its approval saves the described request
// with `composedFrom` naming it.
export type QuestionOrigin = "front" | "routing" | "compose";

/** An item a routing question named, by folder and immutable uuid. */
export interface QuestionTarget {
  intent: string;
  uuid: string;
}

export interface StoredQuestion {
  id: string;
  text: string;
  proposedScope: string;
  origin: QuestionOrigin;
  /**
   * For a routing question: the items its continue and reshape routes may act
   * on. `pick` marks one asked while no work was selected, whose continue and
   * reshape need the person to pick one of `targets`.
   */
  askedAbout?: QuestionAskedAbout;
  /** The person asked for new work (`next --new-intent`), so its answer starts it. */
  newWork?: true;
  /**
   * The request this question was derived from, as that request's OWN root: the
   * `compose` entry a description was approved on, or the question whose answer
   * this one asks about. One hop always reaches the root, so words the person
   * typed for the first question reach the work the last one creates.
   */
  composedFrom?: string;
  /**
   * The request whose answer started work from this question's chain (the one
   * derived from it, or beside it from the same root). This copy is kept so a
   * repeated answer by it carries on with that work, and it is no longer open.
   */
  answeredBy?: string;
  /**
   * For a new-work request the person replaced with a newer one while its plan
   * question waited and nothing had started, a plan question asked before a
   * request whose answer then started work (retireRequest), or a routing
   * question their words were passed on as a request beside: the newer request.
   * It is no longer the question that waits, and its own commands still answer it.
   */
  replacedBy?: string;
  /**
   * For a routing question shown with options: the asked workflow's state
   * digest when it was asked, or asked while none was selected, the digest of
   * the records it offered. It marks a question a reply naming one of its
   * options can answer; that answer finds its work by folder and uuid, however
   * far the work has moved on since.
   */
  stateSha256?: string;
  /**
   * For a routing question: the settings typed with the request, as `next`
   * flags, for an answer that starts new work and for one that acts on the
   * work it names. A reply that only names an option replays them. A request
   * typed straight to compose, and a composition's entry, keep only the depth
   * typed with them, which the tailored plan's approval takes.
   */
  settings?: QuestionSettings;
  /**
   * For a routing question that stopped an answer to another question (a plan
   * approval, a scope confirmation): that question's id. New work started from
   * the routing question answers it, so the work starts once.
   */
  approvedRequest?: string;
  /** The person's message the words came in, by its record's id; a question derived from another keeps that one's. */
  messageId?: string;
  /**
   * For a plan question for new work (a root `front` or `compose` question, or one derived from a routing question
   * the person answered with new work): the chat that asked it, so the agent's writes in that chat before the person
   * picks a plan are kept (aidlc-before-pick.ts) while it is open.
   */
  asker?: string;
  /**
   * Whether the request was put to the person. True: the plan proposal step's request, handed to the agent to propose
   * a plan for; the plan question they see for it is the copy saved when the agent proposes one. False: a request of
   * the same shape whose plan they are shown (one typed straight to a tailored plan). A copy saved before this field is
   * read by its shape (neverPutToThePerson).
   */
  proposal?: boolean;
  createdAt: string;
}

export interface QuestionAskedAbout {
  space: string;
  targets: QuestionTarget[];
  pick?: true;
}

export interface QuestionSettings {
  newWork: string[];
  existingWork: string[];
}

// Flag names and their one-word values (a stage list joins slugs with commas,
// a check's flag names it after a dot) only: `next`'s own parser reads them
// back and checks each value.
const SETTING_TOKEN = /^(?:--)?[a-z0-9][a-z0-9.,-]*$/;

function isSettingTokens(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((token) => typeof token === "string" && SETTING_TOKEN.test(token));
}

export const QUESTION_UNAVAILABLE =
  "That question is no longer available; please describe the work again.";

const QUESTION_ID_BODY = "[0-9a-f]{8}";
const QUESTION_ID = new RegExp(`^${QUESTION_ID_BODY}$`);
// A record folder name as the record list reports it: any single path
// component (legacy and migrated folders may hold spaces or punctuation), or
// "" for a workflow without one.
function isRecordName(name: string): boolean {
  return !/[\\/\0]/.test(name) && name !== "." && name !== "..";
}
const QUESTION_MAX_BYTES = 4 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isQuestionId(id: string): boolean {
  return QUESTION_ID.test(id);
}

// Every path is reached through no symlink, so a redirected session directory
// can never send a question's reads or writes outside the project.
function questionRel(projectDir: string, id?: string): string {
  const dir = join(sessionsDir(projectDir), "questions");
  return relative(projectDir, id === undefined ? dir : join(dir, `${id}.json`));
}

export function questionCopyPath(projectDir: string, id: string): string | null {
  if (!QUESTION_ID.test(id)) return null;
  const rel = questionRel(projectDir, id);
  try {
    if (!existsSync(recordFileTargetOrThrow(projectDir, rel))) return null;
  } catch {
    return null;
  }
  return toPosix(rel);
}

function isTargetList(value: unknown): value is QuestionTarget[] {
  return Array.isArray(value) && value.every((target) =>
    typeof target?.intent === "string" && isRecordName(target.intent) &&
    typeof target.uuid === "string"
  );
}

function parseQuestion(id: string, raw: unknown): StoredQuestion | null {
  const question = raw as Partial<StoredQuestion> | null;
  if (
    question?.id === id &&
    typeof question.text === "string" &&
    (question.origin === "compose" ? question.text === "" : question.text.trim() !== "") &&
    typeof question.proposedScope === "string" &&
    (question.origin === "front" || question.origin === "routing" || question.origin === "compose") &&
    typeof question.createdAt === "string" &&
    (question.composedFrom === undefined ||
      (typeof question.composedFrom === "string" && QUESTION_ID.test(question.composedFrom))) &&
    (question.askedAbout === undefined ||
      (typeof question.askedAbout?.space === "string" &&
        SPACE_NAME_REGEX.test(question.askedAbout.space) &&
        isTargetList(question.askedAbout.targets) &&
        (question.askedAbout.pick === undefined || question.askedAbout.pick === true))) &&
    (question.newWork === undefined || question.newWork === true) &&
    (question.stateSha256 === undefined ||
      (typeof question.stateSha256 === "string" && /^[0-9a-f]{64}$/.test(question.stateSha256))) &&
    (question.settings === undefined ||
      (isSettingTokens(question.settings?.newWork) && isSettingTokens(question.settings.existingWork))) &&
    (question.approvedRequest === undefined ||
      (typeof question.approvedRequest === "string" && QUESTION_ID.test(question.approvedRequest))) &&
    (question.answeredBy === undefined ||
      (typeof question.answeredBy === "string" && QUESTION_ID.test(question.answeredBy))) &&
    (question.replacedBy === undefined ||
      (typeof question.replacedBy === "string" && QUESTION_ID.test(question.replacedBy))) &&
    (question.messageId === undefined || (typeof question.messageId === "string" && QUESTION_ID.test(question.messageId))) &&
    (question.asker === undefined || (typeof question.asker === "string" && validSessionId(question.asker) === question.asker)) &&
    (question.proposal === undefined || typeof question.proposal === "boolean")
  ) {
    return question as StoredQuestion;
  }
  return null;
}

function readStoredQuestion(projectDir: string, id: string): StoredQuestion | null {
  if (!QUESTION_ID.test(id)) return null;
  try {
    const target = recordFileTargetOrThrow(projectDir, questionRel(projectDir, id));
    return parseQuestion(
      id,
      JSON.parse(readRegularFileNoFollowOrThrow(target, "question", QUESTION_MAX_BYTES).toString("utf-8")),
    );
  } catch {
    // Missing, redirected, or unreadable: it cannot stand for any request.
    return null;
  }
}

/**
 * The question behind `id`; null when it is missing, unreadable, older than
 * the project's retention period (an expired question is never answered, even
 * before a later question prunes its file), or answered by a request that
 * started work (`startedRequestFor` names that request).
 */
export function readQuestion(projectDir: string, id: string): StoredQuestion | null {
  const question = readStoredQuestion(projectDir, id);
  if (question?.origin === "compose" || question?.answeredBy !== undefined) return null;
  const days = question ? retentionDays(projectDir) : null;
  if (question && days !== null && Date.parse(question.createdAt) < Date.now() - days * DAY_MS) return null;
  return question;
}

/** Whether the person typed a project type with request `id`: its question, or
 *  the one it was composed from, keeps the settings typed with the request.
 *  Read whatever has happened to the question since, as a fact of the request. */
export function requestTypedProjectType(projectDir: string, id: string): boolean {
  const own = readStoredQuestion(projectDir, id);
  const kept = own?.settings ?? (own?.composedFrom ? readStoredQuestion(projectDir, own.composedFrom)?.settings : undefined);
  return kept?.newWork.includes("--project-type") === true;
}

/**
 * Whether `question`'s words are the description the agent wrote when the person approved a composition that held
 * none of theirs (a report-only or task-less `compose` entry): its root is that entry, which the approval spends
 * (routeNext), so the root's copy is gone, or is still the entry where removing it failed. No other root is gone while
 * a copy derived from it can still start work: retireRequest marks a started request's chain answered before it
 * removes that request's copy (and reads the same absence for when a request was asked). A first copy that
 * `question-retention-days` removed reads the same.
 */
export function describedOnApproval(projectDir: string, question: StoredQuestion): boolean {
  if (question.composedFrom === undefined) return false;
  const root = readStoredQuestion(projectDir, question.composedFrom);
  return root === null || root.origin === "compose";
}

/** The `compose` entry behind `id`, under the same expiry as any question. */
export function readComposeEntry(projectDir: string, id: string): StoredQuestion | null {
  const entry = readStoredQuestion(projectDir, id);
  if (entry?.origin !== "compose") return null;
  const days = retentionDays(projectDir);
  if (days !== null && Date.parse(entry.createdAt) < Date.now() - days * DAY_MS) return null;
  return entry;
}

// Unlimited unless `question-retention-days` is set for this project, or its
// environment override `AIDLC_QUESTION_RETENTION_DAYS` is set.
function retentionDays(projectDir: string): number | null {
  const override = process.env.AIDLC_QUESTION_RETENTION_DAYS;
  let days: number | undefined;
  if (override !== undefined) {
    days = Number(override);
  } else {
    try {
      days = resolveAidlcSettings(projectDir).flags?.questionRetentionDays;
    } catch {
      // Unreadable settings are reported by the config tools; keep everything.
    }
  }
  return days !== undefined && Number.isInteger(days) && days > 0 ? days : null;
}

/**
 * Remove questions older than the retention period. Every engine run that
 * engages the workflow calls this, so a set period holds whether or not another
 * question is asked; queries and observers never do. A file this process may
 * not remove is left for the operating system's permissions to decide.
 */
export function pruneExpiredQuestions(projectDir: string): void {
  const days = retentionDays(projectDir);
  if (days === null) return;
  const cutoff = Date.now() - days * DAY_MS;
  pruneExpiredRestartRequests(projectDir, cutoff);
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return;
  }
  for (const name of names) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!QUESTION_ID.test(id)) continue;
    try {
      const path = recordFileTargetOrThrow(projectDir, questionRel(projectDir, id));
      if (!lstatSync(path).isFile()) continue;
      const asked = Date.parse(readStoredQuestion(projectDir, id)?.createdAt ?? "");
      if ((Number.isNaN(asked) ? lstatSync(path).mtimeMs : asked) < cutoff) {
        removeRecordFileNoFollow(projectDir, questionRel(projectDir, id));
      }
    } catch {
      // Not ours to remove, or already gone: keep going.
    }
  }
}

/**
 * The new-work question asked most recently, when it was asked within `withinMs`:
 * the request a reply at the compose gate or the scope confirmation is about.
 * A `compose` entry counts, so a reply at its gate answers that composition.
 * With `shown`, a request never put to the person is passed over
 * (neverPutToThePerson).
 */
export function latestFrontQuestionId(projectDir: string, withinMs: number, options: { shown?: boolean } = {}): string | null {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return null;
  }
  let latest: { id: string; at: number } | null = null;
  for (const name of names) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!QUESTION_ID.test(id)) continue;
    const question = readStoredQuestion(projectDir, id);
    if (question?.answeredBy !== undefined) continue;
    const at = Date.parse(question?.createdAt ?? "");
    if (question === null || question.origin === "routing" || (options.shown && neverPutToThePerson(question)) ||
      Number.isNaN(at) || Date.now() - at > withinMs) continue;
    if (latest === null || at > latest.at) latest = { id, at };
  }
  return latest?.id ?? null;
}

// A request never put to the person: the proposal step's, by its mark, or a copy saved before the mark, by its shape (a
// request with no plan and no root: since the proposal step every tailored-plan offer has a root). Two older copies have
// that shape too and are read the same way: a tailored-plan offer from before the proposal step, and a request typed
// straight to a tailored plan before the mark.
function neverPutToThePerson(question: StoredQuestion): boolean {
  return question.proposal ?? (question.origin === "front" && question.proposedScope === "" && question.composedFrom === undefined);
}

/**
 * The question stored most recently, of any origin (a `compose` entry
 * included), unexpired: the one a reply that only names an option is about.
 * With `shown`, a request never put to the person is passed over
 * (neverPutToThePerson).
 */
export function latestQuestion(projectDir: string, options: { shown?: boolean } = {}): StoredQuestion | null {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return null;
  }
  let latest: { question: StoredQuestion; at: number } | null = null;
  for (const name of names) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!QUESTION_ID.test(id)) continue;
    const question = readStoredQuestion(projectDir, id);
    if (question?.answeredBy !== undefined) continue;
    const at = Date.parse(question?.createdAt ?? "");
    if (question === null || Number.isNaN(at) || (options.shown && neverPutToThePerson(question))) continue;
    if (latest === null || at > latest.at) latest = { question, at };
  }
  if (latest === null) return null;
  const { question } = latest;
  return question.origin === "compose" ? readComposeEntry(projectDir, question.id) : readQuestion(projectDir, question.id);
}

/** The new-work requests whose plan question still waits (unanswered, unexpired, not replaced), oldest first. */
export function waitingFrontRequests(projectDir: string): StoredQuestion[] {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return [];
  }
  return names
    .map((name) => (name.endsWith(".json") ? readQuestion(projectDir, name.slice(0, -".json".length)) : null))
    .filter((question): question is StoredQuestion =>
      question?.origin === "front" && question.replacedBy === undefined && !startedWorkUses(projectDir, question.id))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** Mark each of `ids` replaced by request `by`, as an answer marks its chain: a copy that cannot be written stays. */
export function markReplaced(projectDir: string, ids: readonly string[], by: string): void {
  if (!QUESTION_ID.test(by)) return;
  for (const id of ids) {
    const kept = id === by ? null : readStoredQuestion(projectDir, id);
    if (kept === null || kept.replacedBy !== undefined || kept.answeredBy !== undefined) continue;
    try {
      writeRecordFileNoFollow(projectDir, questionRel(projectDir, id), `${JSON.stringify({ ...kept, replacedBy: by })}\n`);
    } catch {
      // Best effort: the copy stays as it was.
    }
  }
}

/** The open questions kept from the person's message `messageId` (unanswered, unexpired), oldest first. */
export function questionsFromMessage(projectDir: string, messageId: string): StoredQuestion[] {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return [];
  }
  return names
    .map((name) => (name.endsWith(".json") ? readQuestion(projectDir, name.slice(0, -".json".length)) : null))
    .filter((question): question is StoredQuestion => question?.messageId === messageId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * The first new-work question asked at or after `since` and within `withinMs`
 * of it: the request described right after words said before any was open. A
 * `compose` entry counts, so words said just before a composition answer it.
 * With `routing`, a routing question counts too: words typed with a description
 * beside open work answer the routing question that description becomes. With
 * `shown`, a request never put to the person does not (neverPutToThePerson).
 * With `waiting`, a copy replaced by a request that has started work does not:
 * that work overtook it.
 */
export function firstFrontQuestionSince(
  projectDir: string,
  since: string,
  withinMs: number,
  options: { routing?: boolean; shown?: boolean; waiting?: boolean } = {},
): string | null {
  const from = Date.parse(since);
  if (Number.isNaN(from)) return null;
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)));
  } catch {
    return null;
  }
  let first: { id: string; at: number } | null = null;
  for (const name of names) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!QUESTION_ID.test(id)) continue;
    const question = readStoredQuestion(projectDir, id);
    if (question?.answeredBy !== undefined) continue;
    const at = Date.parse(question?.createdAt ?? "");
    if (question === null || (question.origin === "routing" && !options.routing) ||
      (options.shown && neverPutToThePerson(question)) ||
      (options.waiting && question.replacedBy !== undefined &&
        startedWorkUses(projectDir, startedRequestFor(projectDir, question.replacedBy))) ||
      Number.isNaN(at) || at < from || at - from > withinMs) continue;
    if (first === null || at < first.at) first = { id, at };
  }
  return first?.id ?? null;
}

function startedWorkUses(projectDir: string, id: string): boolean {
  return listSpaces(projectDir).some(({ name }) =>
    readIntentRegistry(projectDir, name).some((row) => row.request === id)
  );
}

/**
 * A fresh question id: never one a stored question or a work-list row already
 * uses, so a new answer can never be mistaken for a repeat of old work.
 */
export function mintQuestionId(
  projectDir: string,
  candidate: () => string = () => randomBytes(4).toString("hex"),
): string {
  for (;;) {
    const id = candidate();
    if (!QUESTION_ID.test(id)) continue;
    const taken = existsSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir, id))) ||
      startedWorkUses(projectDir, id) || restartIdUsed(projectDir, id);
    if (!taken) return id;
  }
}

/**
 * Store the request a question is about and return it with a fresh id. Asking
 * twice is two questions, so each keeps its own id and file.
 */
export function saveQuestion(
  projectDir: string,
  text: string,
  proposedScope: string,
  origin: QuestionOrigin = "front",
  askedAbout?: QuestionAskedAbout,
  newWork = false,
  composedFrom?: string,
  stateSha256?: string,
  settings?: QuestionSettings,
  approvedRequest?: string,
  messageId?: string,
  proposal?: boolean,
): StoredQuestion {
  pruneExpiredQuestions(projectDir);
  // A question derived from another keeps that one's root, never the parent, so
  // a chain of asks stays one hop from where the person's words were said, and
  // the message they came in.
  const parent = composedFrom ? readStoredQuestion(projectDir, composedFrom) : null;
  const root = composedFrom ? parent?.composedFrom ?? composedFrom : undefined;
  const carried = parent?.messageId ?? messageId;
  // A routing question stays open when its answer goes on with existing work, so it opens no window; the plan
  // question its new-work answer leads to does.
  const opensWindow = (origin === "front" || origin === "compose") &&
    (!root || readStoredQuestion(projectDir, root)?.origin === "routing");
  const asker = opensWindow ? validSessionId(askingChat(projectDir) ?? undefined) : null;
  const question: StoredQuestion = {
    id: mintQuestionId(projectDir),
    text,
    proposedScope,
    origin,
    ...(askedAbout ? { askedAbout } : {}),
    ...(newWork ? { newWork: true as const } : {}),
    ...(root ? { composedFrom: root } : {}),
    ...(stateSha256 ? { stateSha256 } : {}),
    ...(settings && (settings.newWork.length > 0 || settings.existingWork.length > 0) ? { settings } : {}),
    ...(approvedRequest && QUESTION_ID.test(approvedRequest) ? { approvedRequest } : {}),
    ...(carried && QUESTION_ID.test(carried) ? { messageId: carried } : {}),
    ...(asker ? { asker } : {}),
    ...(proposal === undefined ? {} : { proposal }),
    createdAt: new Date().toISOString(),
  };
  writeRecordFileNoFollow(projectDir, questionRel(projectDir, question.id), `${JSON.stringify(question)}\n`);
  // Which question is this chat's open plan question, read on every write the agent makes: one small file, so the
  // guard reads one question and never scans the store. A later plan question beside it (the same routing root)
  // keeps the window it opened.
  const open = asker ? openPlanQuestion(projectDir, asker) : null;
  if (asker && !(open !== null && root !== undefined && open.composedFrom === root)) {
    try {
      writeRecordFileNoFollow(projectDir, relative(projectDir, `${sessionRecordPath(projectDir, asker)}.plan-question`), `${question.id}\n`);
    } catch {
      // Unkept: the agent's writes before this pick go unnamed, never misnamed.
    }
  }
  return question;
}

// The chat this engine process runs in, read without binding it.
function askingChat(projectDir: string): string | null {
  try {
    return resolveWorkflowSelection(projectDir, { bind: false }).sessionId;
  } catch {
    return null;
  }
}

/**
 * This chat's plan question for new work while it is open: asked by this chat, not yet answered by work it started
 * (`retireRequest`), not expired (`pruneExpiredQuestions`). Null otherwise.
 */
export function openPlanQuestion(projectDir: string, chat: string): StoredQuestion | null {
  const path = sessionRecordPath(projectDir, chat);
  if (!path) return null;
  let id: string;
  try {
    id = readRegularFileNoFollowOrThrow(
      recordFileTargetOrThrow(projectDir, relative(projectDir, `${path}.plan-question`)), "plan question", 64,
    ).toString("utf-8").trim();
  } catch {
    return null;
  }
  const question = readStoredQuestion(projectDir, id);
  if (question === null || question.asker !== chat || question.answeredBy !== undefined) return null;
  const days = retentionDays(projectDir);
  if (days !== null && Date.parse(question.createdAt) < Date.now() - days * DAY_MS) return null;
  return question;
}

/**
 * The plan question window question `id` closes when its answer starts work: the chat that asked it and the root of
 * its chain. Null when no chat asked it as a plan question for new work.
 */
export function planQuestionWindow(projectDir: string, id: string): { chat: string; chain: string } | null {
  const question = readStoredQuestion(projectDir, id);
  if (question === null) return null;
  const chain = question.composedFrom ?? question.id;
  const chat = (question.composedFrom ? readStoredQuestion(projectDir, chain)?.asker : undefined) ?? question.asker;
  return chat ? { chat, chain } : null;
}

/** Whether question `id` is `chain`'s root or one derived from it. */
export function inQuestionChain(projectDir: string, id: string, chain: string): boolean {
  return id === chain || readStoredQuestion(projectDir, id)?.composedFrom === chain;
}

/** Remove a question's copy once it is spent; a missing file is already gone. */
export function deleteQuestion(projectDir: string, id: string): void {
  if (!QUESTION_ID.test(id)) return;
  try {
    if (existsSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir, id)))) {
      removeRecordFileNoFollow(projectDir, questionRel(projectDir, id));
    }
  } catch {
    // Best effort: the work list already records which question started the work.
  }
}

// A `next` the hooks-off step stopped where that step has the person start a
// new chat, kept under its own id so the line they are shown names it
// (`<entry> --request <id>`) and the new chat runs it once, as if they had
// typed it there. It is its own kind of entry, in its own folder, so no
// question read or scan ever sees it; the id shares the questions' namespace,
// so `--request` names one or the other. Running it leaves a marker beside it,
// so a second run of the same id does nothing again.
export interface RestartRequest {
  id: string;
  /** The stopped `next`'s arguments, a request file already read into them. */
  args: string[];
  space: string;
  /** The work it was stopped in, by folder and immutable uuid; null before any. */
  workflow: QuestionTarget | null;
  /** The chat it was stopped in, when the engine knew it. */
  session?: string;
  createdAt: string;
}

// A kept stop's file or its mark, by its id.
const RESTART_FILE = new RegExp(`^(${QUESTION_ID_BODY})\\.(json|taken)$`);

function restartRel(projectDir: string, name?: string): string {
  const dir = join(sessionsDir(projectDir), "restarts");
  return relative(projectDir, name === undefined ? dir : join(dir, name));
}

// A kept stop and its taken marker go with the questions' retention period.
function pruneExpiredRestartRequests(projectDir: string, cutoff: number): void {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, restartRel(projectDir)));
  } catch {
    return;
  }
  for (const name of names) {
    if (!RESTART_FILE.test(name)) continue;
    try {
      const path = recordFileTargetOrThrow(projectDir, restartRel(projectDir, name));
      if (lstatSync(path).isFile() && lstatSync(path).mtimeMs < cutoff) {
        removeRecordFileNoFollow(projectDir, restartRel(projectDir, name));
      }
    } catch {
      // Not ours to remove, or already gone: keep going.
    }
  }
}

function restartIdUsed(projectDir: string, id: string): boolean {
  try {
    return existsSync(recordFileTargetOrThrow(projectDir, restartRel(projectDir, `${id}.json`))) ||
      restartRequestTaken(projectDir, id);
  } catch {
    // A folder reached through a link holds no request this engine reads.
    return false;
  }
}

/**
 * Keep a stopped `next` for the chat its step restarts into; returns its id.
 * The same command stopped again in the same chat and work keeps the id it has
 * while that one has not run, so two lines shown for it can never both run it,
 * and is kept from now on, so the line just shown never names one about to
 * expire. A stop in another chat is its own request.
 */
export function saveRestartRequest(
  projectDir: string,
  args: readonly string[],
  space: string,
  workflow: QuestionTarget | null,
  keptAs?: string,
  session?: string,
): string {
  pruneExpiredQuestions(projectDir);
  const same = keptAs !== undefined ? { id: keptAs } : session === undefined ? undefined : keptRestartRequests(projectDir).find((kept) =>
    kept.session === session &&
    kept.space === space && kept.args.length === args.length && kept.args.every((arg, i) => arg === args[i]) &&
    (kept.workflow === null
      ? workflow === null
      : workflow !== null && kept.workflow.intent === workflow.intent && kept.workflow.uuid === workflow.uuid) &&
    !restartRequestTaken(projectDir, kept.id)
  );
  const entry: RestartRequest = {
    id: same?.id ?? mintQuestionId(projectDir),
    args: [...args],
    space,
    workflow: workflow ? { intent: workflow.intent, uuid: workflow.uuid } : null,
    ...(session === undefined ? {} : { session }),
    createdAt: new Date().toISOString(),
  };
  writeRecordFileNoFollow(projectDir, restartRel(projectDir, `${entry.id}.json`), `${JSON.stringify(entry)}\n`);
  return entry.id;
}

function keptRestartRequests(projectDir: string): RestartRequest[] {
  let names: string[];
  try {
    names = readdirSync(recordFileTargetOrThrow(projectDir, restartRel(projectDir)));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const file = RESTART_FILE.exec(name);
    const kept = file?.[2] === "json" ? readRestartRequest(projectDir, file[1]) : null;
    return kept === null ? [] : [kept];
  });
}

/** The stopped `next` kept under `id`, or null when there is none to read. */
export function readRestartRequest(projectDir: string, id: string): RestartRequest | null {
  if (!QUESTION_ID.test(id)) return null;
  try {
    const target = recordFileTargetOrThrow(projectDir, restartRel(projectDir, `${id}.json`));
    const raw = JSON.parse(readRegularFileNoFollowOrThrow(target, "restart request", QUESTION_MAX_BYTES).toString("utf-8"));
    const workflow = raw?.workflow === null ? null : isTargetList([raw?.workflow]) ? raw.workflow as QuestionTarget : undefined;
    if (
      raw?.id !== id || !Array.isArray(raw.args) || !raw.args.every((arg: unknown) => typeof arg === "string") ||
      typeof raw.space !== "string" || !SPACE_NAME_REGEX.test(raw.space) || workflow === undefined ||
      typeof raw.createdAt !== "string"
    ) {
      return null;
    }
    const days = retentionDays(projectDir);
    if (days !== null && Date.parse(raw.createdAt) < Date.now() - days * DAY_MS) return null;
    return {
      id, args: raw.args, space: raw.space, workflow,
      ...(typeof raw.session === "string" ? { session: raw.session } : {}),
      createdAt: raw.createdAt,
    };
  } catch {
    // Missing, redirected, or unreadable: there is nothing to run.
    return null;
  }
}

/**
 * The id a line names when it is `--request <id>` and nothing else; null for
 * any other line, which runs no kept stop.
 */
export function keptRestartLine(args: readonly string[]): string | null {
  return args.length === 2 && args[0] === "--request" && QUESTION_ID.test(args[1]) ? args[1] : null;
}

/**
 * The kept stop a `next` runs: its arguments when the line is `--request <id>`
 * alone (keptRestartLine), naming a kept stop that has not run; null otherwise.
 * The engine runs those arguments in its place, and a host adapter judges the
 * command by them.
 */
export function keptRestartRun(projectDir: string, args: readonly string[]): RestartRequest | null {
  const id = keptRestartLine(args);
  if (id === null) return null;
  const request = readRestartRequest(projectDir, id);
  return request === null || restartRequestTaken(projectDir, id) ? null : request;
}

/** Whether the stopped `next` kept under `id` was already run once (a link in the mark's place counts). */
export function restartRequestTaken(projectDir: string, id: string): boolean {
  if (!QUESTION_ID.test(id)) return false;
  try {
    // The folder through no link; the mark itself may be one.
    const dir = recordFileTargetOrThrow(projectDir, restartRel(projectDir));
    lstatSync(join(dir, `${id}.taken`));
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark the stopped `next` under `id` as run, once: only the first caller gets
 * "taken", so two chats given the same line never both run it, and a later one
 * gets "ran". A mark that cannot be written ("unmarked") does not keep the
 * person's request from running; the caller says so.
 */
export function takeRestartRequest(projectDir: string, id: string): "taken" | "ran" | "unmarked" {
  if (!QUESTION_ID.test(id)) return "ran";
  if (restartRequestTaken(projectDir, id)) return "ran";
  let target: string;
  try {
    const rel = restartRel(projectDir, `${id}.taken`);
    const anchor = realpathSync(projectDir);
    mkdirSync(dirname(assertNoSymlinkInChainOrThrow(anchor, rel)), { recursive: true });
    target = assertNoSymlinkInChainOrThrow(anchor, rel);
  } catch {
    return "unmarked";
  }
  try {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    closeSync(openSync(target, flags, 0o600));
    return "taken";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EEXIST" ? "ran" : "unmarked";
  }
}

/**
 * Retire a request once its answer started work: its own copy is removed, and
 * the other questions of the same request (the one it was derived from and
 * every question derived from that root: the proposal step's question, the
 * routing question beside it) are marked answered by it. None of them is open
 * any more (one left open would meet the person's next words as a question
 * they have not answered, about work already built), and a repeated answer by
 * any of them still finds that work. Every other plan question asked before
 * this request, and still unanswered, has been overtaken by the work it
 * starts: it is marked replaced by it, so it waits no more, and its own
 * commands still answer it. Where question-retention-days may have removed
 * this request's first copy, or its own copy cannot be read, nothing tells
 * which questions came before it, and none is marked.
 */
export function retireRequest(projectDir: string, id: string): void {
  if (!QUESTION_ID.test(id)) return;
  const own = readStoredQuestion(projectDir, id);
  const root = own?.composedFrom ?? id;
  const chain = new Set([root]);
  // The request was asked when its first copy was, or when its own was where that first copy is gone by design (a
  // composition entry once its description is approved).
  const first = root === id ? own : readStoredQuestion(projectDir, root);
  const asked = own === null || (first === null && retentionDays(projectDir) !== null)
    ? Number.NaN
    : Date.parse((first ?? own).createdAt);
  const overtaken: StoredQuestion[] = [];
  try {
    for (const name of readdirSync(recordFileTargetOrThrow(projectDir, questionRel(projectDir)))) {
      const other = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      const kept = QUESTION_ID.test(other) ? readStoredQuestion(projectDir, other) : null;
      if (kept?.composedFrom === root) chain.add(other);
      else if (kept !== null && other !== root && kept.origin !== "routing" && kept.answeredBy === undefined &&
        Date.parse(kept.createdAt) < asked) overtaken.push(kept);
    }
  } catch {
    // No question directory: nothing derived is left to mark.
  }
  for (const kept of overtaken) {
    try {
      writeRecordFileNoFollow(projectDir, questionRel(projectDir, kept.id), `${JSON.stringify({ ...kept, replacedBy: id })}\n`);
    } catch {
      // Best effort: the copy stays as it was.
    }
  }
  chain.delete(id);
  for (const member of chain) {
    const kept = readStoredQuestion(projectDir, member);
    if (kept === null || kept.answeredBy !== undefined) continue;
    try {
      writeRecordFileNoFollow(projectDir, questionRel(projectDir, member), `${JSON.stringify({ ...kept, answeredBy: id })}\n`);
    } catch {
      // Best effort: the copy stays as it was.
    }
  }
  deleteQuestion(projectDir, id);
}

/**
 * The request a repeated answer is about: for a question marked answered by a
 * request that started work, that request (the work list names it); otherwise
 * the question itself.
 */
export function startedRequestFor(projectDir: string, id: string): string {
  return readStoredQuestion(projectDir, id)?.answeredBy ?? id;
}

/**
 * Whether a routing question's continue or reshape route may act on the
 * selected item: only the item, or one of the items, its question named.
 */
export function questionTargetSelected(
  question: StoredQuestion,
  selection: { space: string; intent: string | null; uuid: string | null },
): boolean {
  return question.askedAbout?.space === selection.space &&
    question.askedAbout.targets.some((target) =>
      target.intent === (selection.intent ?? "") && target.uuid === (selection.uuid ?? "")
    );
}
