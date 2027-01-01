// How each recorded switch that takes a check away from the person was set,
// and the one line that tells them while it is off.
//
// A recorded switch counts the moment it is in a settings file, however it got
// there (resolveProjectFlag owns that, and nothing here changes it). The
// person drives: the engine never refuses or re-asks their switch. What it
// owes them is to say, in plain words, which check is off, since when, how it
// was set, and the one phrase that turns it back on. Whether the command named
// the person's message decides only that wording. The record lives in
// the clone's protected runtime directory, and every read or write of it
// fails open: it can only ever change a sentence.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
  assertNoSymlinkInChainOrThrow,
  CEREMONY_ENV,
  CEREMONY_FIELDS,
  CEREMONY_KEYS,
  changeControlSourceLabel,
  getField,
  GUARD_FENCE_ENV,
  parseCeremonyStateLine,
  readStateFile,
  resolveCeremony,
  resolveFences,
  resolveGuardPolicy,
  SWITCHABLE_GUARD_FENCES,
  delegatedWorktreeIntent,
  isoTimestamp,
  memoryGuardPolicyDeclarations,
  normalizeDriveLetter,
  readRegularFileNoFollowOrThrow,
  commandAtPersonsTerminal,
  sessionsDir,
  writeFileAtomic,
  personsWordsText,
} from "./aidlc-lib.ts";
import { proveMessage, type StoredMessage } from "./aidlc-message-store.ts";
import { aidlcInvocation, quoteCommandArgument } from "./aidlc-runtime-paths.ts";
import {
  type AidlcSettingsFile,
  bypassRecordedIn,
  invalidateSettingsCache,
  normalizeProjectFlagsRecord,
  PERSON_CHECK_SWITCH_LABELS,
  PERSON_CHECK_SWITCHES,
  type ProjectFlagsRecord,
  settingPurpose,
  type RecordableProjectBypass,
  readSettingsTarget,
  resolveAidlcSettings,
  serializeAidlcSettings,
  settingsPathForTarget,
  type SettingsTarget,
  updateSettingsSection,
} from "./aidlc-settings.ts";

const RECORD_FILE = "recorded-switches.json";
const RECORD_MAX_BYTES = 64 * 1024;
const QUOTE_MAX_CHARS = 200;

export interface RecordedSwitch {
  name: RecordableProjectBypass;
  target: SettingsTarget;
  since: string;
  // "chat": the command named the message the person asked in, proved theirs.
  how: "chat" | "other";
  words?: string;
  // When a directive carried the line, so it is said once per change.
  announced?: string;
}

export interface SwitchOff {
  name: RecordableProjectBypass;
  target: SettingsTarget;
  entry: RecordedSwitch | null;
  settingsPath: string;
  // The project the switch belongs to, so the way back names it when the
  // command printing it ran from somewhere else.
  projectDir?: string;
}

// A delegated Bolt worktree has no runtime directory of its own for this: the
// switches it reads were set in the checkout it was cut from.
function recordRoot(projectDir: string): string {
  try {
    return delegatedWorktreeIntent(projectDir)?.parent ?? projectDir;
  } catch {
    return projectDir;
  }
}

function validEntry(value: unknown): value is RecordedSwitch {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" &&
    (PERSON_CHECK_SWITCHES as readonly string[]).includes(entry.name) &&
    (entry.target === "local" || entry.target === "project" || entry.target === "global") &&
    typeof entry.since === "string" &&
    (entry.how === "chat" || entry.how === "other") &&
    (entry.words === undefined || typeof entry.words === "string") &&
    (entry.announced === undefined || typeof entry.announced === "string");
}

function readRecord(projectDir: string): RecordedSwitch[] {
  try {
    const path = join(sessionsDir(recordRoot(projectDir)), RECORD_FILE);
    if (!existsSync(path)) return [];
    const value = JSON.parse(
      readRegularFileNoFollowOrThrow(path, "recorded switches", RECORD_MAX_BYTES).toString("utf-8"),
    ) as { version?: unknown; switches?: unknown } | null;
    return value?.version === 1 && Array.isArray(value.switches) ? value.switches.filter(validEntry) : [];
  } catch {
    return [];
  }
}

function writeRecord(projectDir: string, switches: RecordedSwitch[]): void {
  try {
    const root = recordRoot(projectDir);
    const dir = sessionsDir(root);
    assertNoSymlinkInChainOrThrow(root, relative(root, dir));
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, RECORD_FILE), `${JSON.stringify({ version: 1, switches }, null, 2)}\n`);
  } catch {
    // Only the wording of a notice depends on it.
  }
}

/**
 * The switches that take a check from the person and are off because a
 * settings file says so: the environment form is the launch the person set,
 * and a variable of the same name (any value) decides instead, exactly as
 * resolveProjectFlag reads it.
 */
export function switchesOff(projectDir: string, env: NodeJS.ProcessEnv = process.env): SwitchOff[] {
  let bypasses: readonly string[];
  try {
    bypasses = resolveAidlcSettings(projectDir).flags?.bypasses ?? [];
  } catch {
    return [];
  }
  // The file a switch is turned back on in: the nearest one that records it.
  const holder = (name: string): SettingsTarget | null => bypassRecordedIn(projectDir, name)?.target ?? null;
  const record = readRecord(projectDir);
  return PERSON_CHECK_SWITCHES
    .filter((name) => bypasses.includes(name) && !Object.hasOwn(env, name))
    .flatMap((name) => {
      const target = holder(name);
      return target === null ? [] : [{
        name,
        target,
        entry: record.find((entry) => entry.name === name && entry.target === target) ?? null,
        settingsPath: settingsPathForTarget(projectDir, target),
        projectDir,
      }];
    });
}

function fileTime(path: string): string {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return isoTimestamp();
  }
}

function clock(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "an earlier session";
  const pad = (value: number): string => String(value).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString()
    ? time
    : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** The person's words as a switch line quotes them: one line, capped. */
export function quoted(words: string): string {
  const flat = words.replace(/\s+/g, " ").trim().replaceAll('"', "'");
  return flat.length > QUOTE_MAX_CHARS ? `${flat.slice(0, QUOTE_MAX_CHARS).trimEnd()}...` : flat;
}

function where(target: SettingsTarget): string {
  return target === "global" ? "on this machine" : "for this project";
}

// The way back: at the person's own terminal a clear with no layer turns the
// switch off in every settings file that records it, so the check is really
// back on; `place` names the one file to clear. Printed from another folder it
// names the project (projectDirArgument), or says to run from the project's
// folder where that path cannot be printed.
export function clearSwitchCommand(
  name: RecordableProjectBypass,
  projectDir?: string,
  platform: NodeJS.Platform = process.platform,
  place?: SettingsTarget,
): string {
  const command = `${aidlcInvocation()} config flags --clear-bypass ${name}${place ? ` --${place}` : ""} --yes`;
  if (
    projectDir === undefined ||
    normalizeDriveLetter(resolve(projectDir)) === normalizeDriveLetter(resolve(process.cwd()))
  ) {
    return command;
  }
  const selector = projectDirArgument(projectDir, platform);
  return selector === null ? `${command}, run from the project's folder` : `${command}${selector}`;
}

// The one rule for the `--project-dir` tail a printed command carries (#1593):
// the project folder quoted for the platform's shell. On Windows the agent's
// command may run in cmd.exe (stock opencode), PowerShell or Git Bash, and only
// the double-quoted form is read alike by all three (single quotes are
// PowerShell's), so that is the form printed. Native Windows `aidlc` is
// aidlc.cmd, and cmd.exe acts on & | < > ^ in an argument with no space and on
// %NAME% even inside quotes; a path holding one, or one the shells read
// differently inside double quotes (a `$`, a backtick, a quote), is not
// printed: this is null and the caller says to run from the project's folder.
export function projectDirArgument(projectDir: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "win32") return ` --project-dir ${quoteCommandArgument(projectDir, "posix")}`;
  if (/[&|<>^%]/.test(projectDir)) return null;
  const quoted = quoteCommandArgument(projectDir, "windows", "pasted");
  return quoted.startsWith("'") ? null : ` --project-dir ${quoted}`;
}

/**
 * How the one line ends, which is what the person can do about it:
 * - `offer`: a plain question they answer in their own words, for a chat (session
 *   start, the engine's next step). The agent runs the command if they want it.
 * - `statement`: they just turned it off themselves, so the line states that the
 *   way back is there. Putting their own decision back to them as a question
 *   asks them to think again about what they decided a moment ago.
 * - `command`: nobody is listening (`config flags --show`, a doctor fix line), so
 *   the one command that turns it back on is named instead of an offer.
 */
export type SwitchWayBack = "offer" | "statement" | "command";

/**
 * The one question a check's switch line ends with when a wider place would
 * change something: the whole project after this piece of work. A switch for
 * this project offers nothing wider: this machine reaches every project on it,
 * so it is set only when the person asks for it. None for a check with no
 * switch of that kind, where the environment decides, where a settings file
 * already keeps it off, for a command run at the person's own terminal, where
 * no chat is there to answer, or while that work asks nothing more
 * (workAsksNothing), its state given as `from.work`.
 * The agent relays it as written and, on a yes, sets it there.
 */
export function widerPlaceOffer(
  projectDir: string,
  name: string | undefined,
  from: { work: string },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (name === undefined || !(PERSON_CHECK_SWITCHES as readonly string[]).includes(name)) return null;
  if (Object.hasOwn(env, name) || commandAtPersonsTerminal(env)) return null;
  const recordedIn = (target: SettingsTarget): boolean => {
    try {
      return (readSettingsTarget(projectDir, target)?.flags?.bypasses ?? []).includes(name as RecordableProjectBypass);
    } catch {
      return false;
    }
  };
  return workAsksNothing(from.work) || (["local", "project", "global"] as const).some(recordedIn)
    ? null
    : "Do you want it off for the whole project instead?";
}

// True while the person keeps both of a piece of work's own questions off as
// theirs, the summary confirmation and the learnings step: how the agent
// records "do not ask me anything" (stage-protocol.md, a choice left to you).
// Two separate requests that turned both off leave the same record, so they
// count too. Either one back on, or set by anything but the person, and the
// work's offers come back.
function workAsksNothing(stateContent: string): boolean {
  return (["summary_confirmation", "learnings"] as const).every((key) => {
    const saved = parseCeremonyStateLine(getField(stateContent, CEREMONY_FIELDS[key]));
    return saved?.value === "off" && saved.source === "you";
  });
}

/**
 * What `config flags --bypass` says for a check the person asked to turn off
 * that a settings file already keeps off at that place: that it is, or that
 * the environment outranks the recording (overriddenRecordingLine). Empty for
 * anything else (the command's own line).
 */
export function alreadyOffLines(
  projectDir: string,
  target: SettingsTarget,
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return names.flatMap((name) => {
    const label = PERSON_CHECK_SWITCH_LABELS[name as RecordableProjectBypass];
    if (label === undefined) return [];
    let held = false;
    try {
      held = (readSettingsTarget(projectDir, target)?.flags?.bypasses ?? []).includes(name as RecordableProjectBypass);
    } catch {
      held = false;
    }
    if (!held) return [];
    const overridden = overriddenRecordingLine(projectDir, name, label, target, env, true);
    if (overridden !== null) return [overridden];
    return [`The ${label}${settingPurpose(label)} is already off ${where(target)}.`];
  });
}

/**
 * The line for a check the person asked to turn off that a settings file now
 * records off, while a variable of the switch's name set to anything but 1 is
 * in the environment: it decides over the files, as resolveProjectFlag reads
 * it, so the recording does not turn the check off. It never says the check is
 * on, since the open piece of work can still keep it off, and never prints the
 * variable's value. Like the switch's own line it ends with the way back,
 * which from a chat is the whole print. `unchanged`: nothing was written, so
 * no change line names the clear, and at the person's own terminal this line
 * names it for the file that records it. Null otherwise.
 */
function overriddenRecordingLine(
  projectDir: string,
  name: string,
  label: string,
  target: SettingsTarget,
  env: NodeJS.ProcessEnv,
  unchanged: boolean,
): string | null {
  if (!Object.hasOwn(env, name) || env[name] === "1") return null;
  const back = unchanged && commandAtPersonsTerminal(env)
    ? `To clear the recording: ${clearSwitchCommand(name as RecordableProjectBypass, projectDir, undefined, target)}`
    : "You can clear the recording any time.";
  return `The ${label}${settingPurpose(label)} is recorded off ${where(target)}, but ${name} is set to something ` +
    "other than 1 in the environment this command ran in, and it decides over the settings files, so the recording " +
    `does not turn the check off. Start the editor or CLI without ${name} for the recording to turn the check off. ${back}`;
}

/**
 * What still keeps a check off after the person turned it back on, and the way
 * to it, or null when nothing does: the environment this command ran in first
 * (only a launch without it changes that), then the nearest settings file that
 * records the switch. `reason` is how that file stands to what they did: it
 * `keeps` the check off when they turned it on for this piece of work, and
 * `also` records it when they cleared it in another file. The line ends with
 * the offer to clear it there, or at the person's own terminal names the
 * command that does.
 */
export function stillOffLine(
  projectDir: string,
  name: string | undefined,
  reason: "keeps" | "also",
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const subject = name === undefined ? null : backOnSubject(name);
  const by = name === undefined || subject === null ? null : keptOffBy(projectDir, name, env);
  if (name === undefined || subject === null || by === null) return null;
  const named = `${capitalized(subject.said)} ${subject.is} still off`;
  if (by === "environment") {
    return `${named}: ${name}=1 is set in the environment this command ran in. ` +
      `Start the editor or CLI without it to turn ${subject.it === "it" ? "the check" : "them"} back on.`;
  }
  const target = by[0];
  const path = settingsPathForTarget(projectDir, target);
  const file = target === "global" ? path : basename(path);
  if (reason === "also") return `${named}: ${file} also records ${subject.it}. Do you want it cleared there too?`;
  const back = commandAtPersonsTerminal(env)
    ? `To turn ${subject.it} back on: ${clearSwitchCommand(name as RecordableProjectBypass, projectDir)}`
    : "Do you want it cleared there?";
  return `${named}: ${file} keeps ${subject.it} off ${where(target)}. ${back}`;
}

/**
 * What a settings file that still records a switch keeps, after a clear aimed
 * at another file: the check by its label, still off, or a switch with no
 * words of its own (usage tracking) by its name. The caller adds the command
 * that clears it there.
 */
export function stillRecordedLine(name: string, file: string): string {
  const subject = backOnSubject(name);
  return subject === null
    ? `${name} is still recorded in ${file}.`
    : `${capitalized(subject.said)} ${subject.is} still off: the switch is recorded in ${file}.`;
}

/**
 * The setter's line for a check the person asked to turn back on while a
 * settings file keeps it off, or null when nothing does. On their own request
 * (`theirs`, the setter's rule) their own aidlc.settings.local.json entry is
 * cleared, since nothing else turns the check on, and the line says so. The
 * project's shared file and this machine's are not changed from this request:
 * the line names the file and that changing it changes it, as a team's lock is
 * said, or at their own terminal the command. The environment and a command's
 * on are stillOffLine's.
 *
 * `askWork`: nothing about the piece of work changes with this call, so a
 * cleared entry is not called "back on" while the work itself keeps the setting
 * off. The setter leaves it false: it asks before it saves its new value, and
 * would read the old one.
 */
export function backOnLine(
  projectDir: string,
  name: string | undefined,
  theirs: boolean,
  env: NodeJS.ProcessEnv = process.env,
  askWork = false,
): string | null {
  const subject = name === undefined ? null : backOnSubject(name);
  const by = name === undefined || subject === null ? null : keptOffBy(projectDir, name, env);
  if (name === undefined || subject === null || by === null || by === "environment" || !theirs) {
    return stillOffLine(projectDir, name, "keeps", env);
  }
  const local = basename(settingsPathForTarget(projectDir, "local"));
  // Their own entry goes whatever else records the switch, so a line naming a
  // shared file is the whole way back. A clear that failed keeps today's line.
  if (by.includes("local") && !clearLocalSwitch(projectDir, name as RecordableProjectBypass, env)) {
    return stillOffLine(projectDir, name, "keeps", env);
  }
  if (by.every((target) => target === "local")) {
    const held = askWork ? heldOffByWork(projectDir, name as RecordableProjectBypass, env) : null;
    if (held !== null) return clearedButHeldLine(subject, "local", held.source);
    return `${capitalized(subject.said)} ${subject.is} back on: ${local} had kept ${subject.it} off for this project, ` +
      `and that entry is cleared.`;
  }
  const alsoCleared = by.includes("local") ? ` The entry in ${local} is cleared too.` : "";
  // At the person's own terminal the line names the command instead.
  const atTerminal = commandAtPersonsTerminal(env) ? stillOffLine(projectDir, name, "keeps", env) : null;
  if (atTerminal !== null) return `${atTerminal}${alsoCleared}`;
  return `${keptOffInFiles(projectDir, by.filter((target) => target !== "local"), subject.said)}${alsoCleared}`;
}

/**
 * What a `config flags --clear-bypass` that names no file says, run from a chat
 * (anywhere but the person's own terminal), when the project's shared file or
 * this machine's records one of the switches: each is turned back on the way
 * the setter turns it on (backOnLine), so the same words never change the
 * team's file from one path and leave it alone on another. Turning a check back
 * on never waits for the person's words, so each counts as theirs. Unlike the
 * setter, this clear leaves the piece of work as it is, so a setting the work
 * keeps off is said so. Null when only the person's own file records them, for
 * a switch with no line of its own (usage tracking), or at the person's own
 * terminal: the command then clears as typed.
 */
export function backOnFromChatLines(
  projectDir: string,
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] | null {
  const unique = [...new Set(names)];
  if (commandAtPersonsTerminal(env) || unique.some((name) => backOnSubject(name) === null)) return null;
  if (unique.every((name) => chatTurnsBackOn(recordedIn(projectDir, name)))) return null;
  return unique.map((name) =>
    backOnLine(projectDir, name, true, env, true) ?? unrecordedSwitchLine(projectDir, name as RecordableProjectBypass, env)
  );
}

// What keeps a check off in the files a chat's "turn it back on" does not
// change, said the way a team's lock is said: each file by name, and that
// changing it changes it. `files` holds the project's shared file or this
// machine's, and the person's own file when nothing cleared it. Every file's
// switch counts, so a line naming one of two holders would send them half the
// way back.
function keptOffInFiles(projectDir: string, files: readonly SettingsTarget[], said: string): string {
  const shared = `the project's shared settings in ${basename(settingsPathForTarget(projectDir, "project"))}`;
  const machine = `this machine's settings in ${settingsPathForTarget(projectDir, "global")}`;
  if (files.length === 1) {
    return files[0] === "global"
      ? `${capitalized(machine)} keep ${said} off for every project here. Changing that file changes it.`
      : `${capitalized(shared)} keep ${said} off for everyone on this project. Changing that file changes it.`;
  }
  const named = files.map((target) =>
    target === "local" ? `your ${basename(settingsPathForTarget(projectDir, "local"))}` : target === "project" ? shared : machine
  );
  const listed = named.length === 2 ? named.join(" and ") : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  return `${capitalized(listed)} keep ${said} off. Changing ${files.length === 2 ? "both" : "all three"} changes it.`;
}

// How a line names the setting a switch turns off: a check by its label and
// what it is for; sensors, learnings and collaborators, which take no decision
// from the person and so stay out of the switch-off notices, by their own names.
function backOnSubject(name: string): { said: string; is: "is" | "are"; it: "it" | "them" } | null {
  const label = PERSON_CHECK_SWITCH_LABELS[name as RecordableProjectBypass];
  if (label !== undefined) return { said: `the ${label}${settingPurpose(label)}`, is: "is", it: "it" };
  if (name === "AIDLC_DISABLE_SENSORS") return { said: "sensors", is: "are", it: "them" };
  if (name === "AIDLC_DISABLE_LEARNINGS") return { said: "learnings", is: "are", it: "them" };
  if (name === "AIDLC_DISABLE_COLLABORATORS") return { said: "collaborators", is: "are", it: "them" };
  return null;
}

// A switch that is cleared while the piece of work keeps its setting off, with
// the offer to turn it on for that work too.
function clearedButHeldLine(
  subject: NonNullable<ReturnType<typeof backOnSubject>>,
  target: SettingsTarget,
  source: string,
): string {
  const named = subject.said.startsWith("the ") ? subject.said : `the ${subject.said}`;
  return `${capitalized(named)} switch is cleared ${where(target)}, but ${subject.is === "is" ? "it stays" : "they stay"} ` +
    `off for this piece of work: ${source}. Do you want ${subject.it} on for this piece of work too?`;
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

// What keeps a switch's check off, read as resolveProjectFlag reads it: the
// environment this command ran in (a variable of the switch's name decides over
// the files, and only 1 keeps it off), else every settings file that records
// it, nearest first. Null when nothing does.
function keptOffBy(projectDir: string, name: string, env: NodeJS.ProcessEnv): "environment" | SettingsTarget[] | null {
  if (env[name] === "1") return "environment";
  if (Object.hasOwn(env, name)) return null;
  try {
    if (!(resolveAidlcSettings(projectDir).flags?.bypasses ?? []).includes(name as RecordableProjectBypass)) return null;
  } catch {
    return null;
  }
  const files = recordedIn(projectDir, name);
  return files.length > 0 ? files : null;
}

// The settings files whose own record holds the switch, nearest first. An
// unreadable file names none.
function recordedIn(projectDir: string, name: string): SettingsTarget[] {
  return (["local", "project", "global"] as const).filter((target) => {
    try {
      return (readSettingsTarget(projectDir, target)?.flags?.bypasses ?? []).includes(name as RecordableProjectBypass);
    } catch {
      return false;
    }
  });
}

// A chat's yes clears only the person's own aidlc.settings.local.json and
// leaves the project's shared file and this machine's as they are
// (backOnLine), so a chat turns a switch back on only when no other file
// records it. The one owner for the line's offer, its command and the clear.
function chatTurnsBackOn(files: readonly SettingsTarget[]): boolean {
  return files.every((target) => target === "local");
}

// Take one switch out of the person's aidlc.settings.local.json, keeping
// everything else the file records, the way `config flags --clear-bypass
// --local` leaves it, and keep the switch record in step. False when the file
// cannot be read or written: the caller then says the check is still off.
function clearLocalSwitch(projectDir: string, name: RecordableProjectBypass, env: NodeJS.ProcessEnv): boolean {
  const path = settingsPathForTarget(projectDir, "local");
  try {
    // Another process may have written the file since it was read.
    invalidateSettingsCache(path);
    const previous = readSettingsTarget(projectDir, "local");
    const bypasses = previous?.flags?.bypasses ?? [];
    if (previous === null || !bypasses.includes(name)) return false;
    const flags: ProjectFlagsRecord = { ...(previous.flags ?? { schemaVersion: 1 }) };
    const kept = bypasses.filter((recorded) => recorded !== name).sort();
    if (kept.length > 0) flags.bypasses = kept;
    else delete flags.bypasses;
    const next = updateSettingsSection(previous, "flags", normalizeProjectFlagsRecord(flags));
    if (next === null) return false;
    writeFileAtomic(path, serializeAidlcSettings(next));
    invalidateSettingsCache(path);
    recordSwitchChange(projectDir, "local", previous, next, { env, otherFiles: false });
    return true;
  } catch {
    invalidateSettingsCache(path);
    return false;
  }
}

/**
 * The one line the person hears while a switch is off: what the check is for,
 * what is off, where, since when, how it was set, and the way back.
 */
export function switchOffLine(
  off: SwitchOff,
  now: Date = new Date(),
  wayBack: SwitchWayBack = "offer",
  env: NodeJS.ProcessEnv = process.env,
): string {
  const label = PERSON_CHECK_SWITCH_LABELS[off.name] ?? off.name;
  const since = clock(off.entry?.since ?? fileTime(off.settingsPath), now);
  // Where it came from is said only when the person's own words are on record:
  // a switch nothing ties to words of theirs may still be theirs, so the line
  // claims nothing about it and says what is off, since when, and the way back.
  const how = off.entry?.how === "chat" && off.entry.words
    ? `, because you said: "${quoted(off.entry.words)}"`
    : "";
  const files = off.projectDir === undefined ? [] : recordedIn(off.projectDir, off.name);
  const back = wayBack === "statement"
    ? "You can turn it back on any time."
    : wayBack === "command"
    ? `To turn it back on: ${wayBackCommand(off, files, env)}`
    // Where a chat's yes cannot turn it back on, the line says what keeps it
    // off instead of asking what a yes cannot do.
    : !chatTurnsBackOn(files)
    ? keptOffInFiles(off.projectDir!, files, "it")
    : "Do you want it back on?";
  return `The ${label}${settingPurpose(label)} is off ${where(off.target)} since ${since}${how}. ${back}`;
}

// The command form's way back, true where the line is printed: at the person's
// own terminal the no-layer clear clears every file that records the switch;
// anywhere else (an IDE's terminal reads as an agent's) it leaves the project's
// shared file and this machine's, so each file that keeps it off is named by
// its place.
function wayBackCommand(off: SwitchOff, files: readonly SettingsTarget[], env: NodeJS.ProcessEnv): string {
  return commandAtPersonsTerminal(env) || chatTurnsBackOn(files)
    ? clearSwitchCommand(off.name, off.projectDir)
    : files.map((target) => clearSwitchCommand(off.name, off.projectDir, process.platform, target)).join(" and ");
}

/**
 * Every switch still off, worded: for session start (an offer the person answers
 * in the chat) and for `--show` and doctor, where nobody is listening, so the
 * line names the command instead.
 */
export function switchesOffLines(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
  wayBack: SwitchWayBack = "offer",
): string[] {
  return switchesOff(projectDir, env).map((off) => switchOffLine(off, new Date(), wayBack, env));
}

/**
 * The agent's own instruction beside a line that offers a check back on, never
 * part of what the person hears: the one command that turns it back on from a
 * chat, for a yes to the line or their own words asking for it. It names the
 * place the line names and a command that names no file, so their "for this
 * project" is never built into --project, the shared file, which does not hold
 * it. A chat that opens with that request has made the line untrue, so what the
 * command prints is said in its place. Null where the line makes no offer.
 */
export function backOnInstruction(off: SwitchOff): string | null {
  if (!chatTurnsBackOn(off.projectDir === undefined ? [] : recordedIn(off.projectDir, off.name))) return null;
  const label = PERSON_CHECK_SWITCH_LABELS[off.name] ?? off.name;
  return `If the person wants the ${label} back on ${where(off.target)} (a yes to its line, or their own words), ` +
    `run exactly this command: ${clearSwitchCommand(off.name, off.projectDir)}, and say what it prints in place of ` +
    "that line.";
}

/** The instruction for each switch off whose line offers it back on, for session start. */
export function backOnInstructions(projectDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return switchesOff(projectDir, env).flatMap((off) => backOnInstruction(off) ?? []);
}

export interface SwitchOffNotice {
  line: string;
  backOn: string | null;
}

/**
 * The lines the engine's next directive carries: each switch that went off,
 * or was first found off, since a directive last said so, each with its
 * instruction for a yes (backOnInstruction).
 */
export function switchOffNotices(projectDir: string, env: NodeJS.ProcessEnv = process.env): SwitchOffNotice[] {
  return switchesOff(projectDir, env)
    .filter((item) => item.entry?.announced === undefined)
    .map((item) => ({ line: switchOffLine(item, new Date(), "offer", env), backOn: backOnInstruction(item) }));
}

/**
 * Keep that a directive said them: the said mark, a first-seen entry for a
 * switch nobody recorded (a file edit, or one set before this release), and no
 * entry for a switch that is on again, however it was turned back on, so the
 * next time it goes off is a new change that is said again.
 */
export function markSwitchOffNoticesSaid(projectDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const record = readRecord(projectDir);
  const said = isoTimestamp();
  const kept = switchesOff(projectDir, env).map((item): RecordedSwitch => ({
    ...(item.entry ?? {
      name: item.name,
      target: item.target,
      since: fileTime(item.settingsPath),
      how: "other",
    }),
    announced: item.entry?.announced ?? said,
  }));
  if (JSON.stringify(kept) !== JSON.stringify(record)) writeRecord(projectDir, kept);
}

/**
 * Record how `config flags` changed the switches in one settings file, after
 * the write succeeded, and return what the person should read now: a line for
 * each check it turned off, and one for each it turned back on. A cleared
 * switch that is not one of the person's checks (sensors, learnings) gets a line
 * only while the piece of work alone still keeps its setting off. A check it
 * recorded off that the environment keeps from turning off gets the line that
 * says so (overriddenRecordingLine). A caller that already names the other
 * files still recording a cleared switch passes `otherFiles: false`, so the
 * person reads that once. `message` is the id the
 * command named with `--message`, the message the person asked in.
 */
export function recordSwitchChange(
  projectDir: string,
  target: SettingsTarget,
  previous: AidlcSettingsFile | null,
  next: AidlcSettingsFile | null,
  { env = process.env, otherFiles = true, message }: {
    env?: NodeJS.ProcessEnv; otherFiles?: boolean; message?: string;
  } = {},
): string[] {
  const before = new Set<string>(previous?.flags?.bypasses ?? []);
  const after = new Set<string>(next?.flags?.bypasses ?? []);
  const added = PERSON_CHECK_SWITCHES.filter((name) => after.has(name) && !before.has(name));
  const removed = PERSON_CHECK_SWITCHES.filter((name) => before.has(name) && !after.has(name));
  const heldLines = [...before].flatMap((recorded) => {
    const name = recorded as RecordableProjectBypass;
    const subject = backOnSubject(name);
    if (after.has(name) || subject === null || PERSON_CHECK_SWITCHES.includes(name)) return [];
    const held = heldByWorkAlone(projectDir, name, env);
    return held === null ? [] : [clearedButHeldLine(subject, target, held.source)];
  });
  if (added.length === 0 && removed.length === 0) return heldLines;
  // Their words are behind a switch the agent set from their chat only through
  // the message the command named, proved theirs; with none named the record
  // claims nothing of theirs. A command they ran themselves, at their own
  // terminal, belongs to no chat, so the record claims none and a later chat
  // quotes no message at them.
  let said: StoredMessage | null = null;
  if (added.length > 0 && message !== undefined && !commandAtPersonsTerminal()) {
    try {
      const proof = proveMessage(projectDir, message, "setting", { request: true, lowers: true });
      said = "message" in proof ? proof.message : null;
    } catch {
      said = null;
    }
  }
  const words = said?.words ? personsWordsText(said.words) : null;
  const since = isoTimestamp();
  const changed = new Set<string>([...added, ...removed]);
  const switches = readRecord(projectDir)
    .filter((entry) => !(entry.target === target && changed.has(entry.name)));
  for (const name of added) {
    switches.push({
      name,
      target,
      since,
      how: said ? "chat" : "other",
      // Only what the line can show is kept (one more character marks a cut).
      ...(words ? { words: words.replace(/\s+/g, " ").trim().slice(0, QUOTE_MAX_CHARS + 1) } : {}),
    });
  }
  writeRecord(projectDir, switches);
  const off = switchesOff(projectDir, env);
  // They ran the command that turned these off a moment ago, so each line states
  // where that leaves them and that the way back is there, and puts nothing of
  // theirs back to them.
  const lines = off.filter((item) => added.includes(item.name))
    .map((item) => switchOffLine(item, new Date(), "statement"));
  for (const name of added) {
    const label = PERSON_CHECK_SWITCH_LABELS[name];
    const overridden = label === undefined ? null : overriddenRecordingLine(projectDir, name, label, target, env, false);
    if (overridden !== null) lines.push(overridden);
  }
  // "On again" only when nothing else still keeps the check off.
  for (const name of removed) {
    const label = PERSON_CHECK_SWITCH_LABELS[name] ?? name;
    if (env[name] !== "1" && !otherFiles && off.some((item) => item.name === name)) continue;
    const still = stillOffLine(projectDir, name, "also", env);
    if (still !== null) {
      lines.push(still);
    } else {
      const held = heldOffByWork(projectDir, name, env);
      lines.push(held === null
        ? `The ${label} is on again ${where(target)}.`
        // Only the person's checks reach here, and each has a subject.
        : clearedButHeldLine(backOnSubject(name)!, target, held.source));
    }
  }
  return [...lines, ...heldLines];
}

/**
 * The one line for a `--clear-bypass` of a switch no settings file records.
 * It makes the two checks a real clear makes, so it never says a check is on
 * while something else keeps it off: the environment this command ran in, or
 * the open piece of work (its scope or Guard Policy, the default under off).
 */
export function unrecordedSwitchLine(
  projectDir: string,
  name: RecordableProjectBypass,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const label = PERSON_CHECK_SWITCH_LABELS[name];
  if (label === undefined) return `${name} is not recorded for this project, so there is nothing to clear.`;
  const named = `The ${label}${settingPurpose(label)} is not recorded for this project`;
  if (env[name] === "1") {
    return `${named}, but it is off: ${name}=1 is set in the environment this command ran in. ` +
      "Start the editor or CLI without it to turn the check back on.";
  }
  const held = heldOffByWork(projectDir, name, env);
  if (held !== null) return `${named}, but it is off for this piece of work: ${held.source}.`;
  return `The ${label}${settingPurpose(label)} is not off for this project, so there is nothing to turn back on.`;
}

// The piece of work's hold on a setting nothing else keeps off any more: null
// while the environment or a settings file still does. A cleared switch's line
// and the open work line both ask here.
export function heldByWorkAlone(
  projectDir: string,
  name: RecordableProjectBypass,
  env: NodeJS.ProcessEnv,
): { source: string; key: string } | null {
  return keptOffBy(projectDir, name, env) === null ? heldOffByWork(projectDir, name, env) : null;
}

// `changeControlSourceLabel` adds "from " to other sources (such as `scope bugfix`
// and already-worded Guard Policy strings), so only the two bare ones are reworded.
function workSourceLabel(source: string): string {
  return source === "you" || source === "command" ? changeControlSourceLabel(source) : source;
}

// What still keeps a setting off for the open piece of work once its switch is
// cleared, in the words `config get` shows: its scope, its saved value or its
// Guard Policy. Null when nothing does, or nothing can be read: it only words a
// line.
function heldOffByWork(
  projectDir: string,
  name: RecordableProjectBypass,
  env: NodeJS.ProcessEnv,
): { source: string; key: string } | null {
  try {
    const state = readStateFile(projectDir);
    if (!state) return null;
    const fence = SWITCHABLE_GUARD_FENCES.find((item) => GUARD_FENCE_ENV[item] === name);
    if (fence !== undefined && fence !== "plan-approval") {
      const resolved = resolveFences(resolveGuardPolicy(projectDir, state), state)[fence];
      return resolved.value === "off" ? { source: workSourceLabel(resolved.source), key: `guard.${fence}` } : null;
    }
    for (const key of CEREMONY_KEYS) {
      if (CEREMONY_ENV[key] !== name) continue;
      const resolved = resolveCeremony(key, getField(state, "Scope"), state, env, projectDir);
      if (resolved.value !== "off") return null;
      // Guard Policy strict in memory keeps plan approval on whatever the work says.
      if (key === "plan_approval" && memoryGuardPolicyDeclarations(projectDir).some((item) => item.value === "strict")) return null;
      return { source: workSourceLabel(resolved.source), key: key.replace("_", "-") };
    }
  } catch {
    // Unreadable work state keeps the plain line.
  }
  return null;
}
