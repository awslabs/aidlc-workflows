// aidlc-source-list.ts - writes .aidlc-source-paths.json when the person says
// that a folder or a file is not their code, or that they want it checked again
// (`engine source leave-out|keep <path> --message <id>`). The agent hands over
// the path and the message; no word of theirs is read here.
//
// The file and its form are the walk's (sourceFingerprintRegistry in
// aidlc-lib.ts reads it, and is the one that says whether it can be used). This
// is its one writer: it changes one entry of `exclude` in the text as it
// stands, so everything else a team wrote in there stays as they wrote it.
// No entry of `paths` is ever written. Where an approval stands, the same step leaves one
// CHANGE_ACCEPTED row for it with their message, so that the folder is no change
// to what they approved (leftOutInTheirWords, aidlc-swarm-source.ts, reads it).

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  type AcceptedChange,
  aidlcOwnedSourceKey,
  intentRepos,
  lastWorkspaceSourceFailure,
  namesSourceCheckout,
  readAuditShardEvents,
  readRecordedSourceCheckouts,
  recordAcceptedChanges,
  recordedCheckoutOfListingPath,
  renderSourcePathKeys,
  resolveInvokingSessionId,
  resolveProjectDir,
  sourceCheckoutListingRel,
  sourceFingerprintRegistry,
  sourceKeyRegistryFiles,
  sourcePathKey,
  stateFilePath,
  withWorkspaceSourceStateCache,
  workspaceSourceState,
} from "./aidlc-lib.ts";
import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { unitsHeldByApproval } from "./aidlc-construction-checkpoints.ts";
import { errorMessage, withAuditLock, writeBufferAtomic } from "./aidlc-locks.ts";
import { proveMessage, requestMessageStep } from "./aidlc-message-store.ts";
import { dropPendingPersonLines } from "./aidlc-record-core.ts";
import { buildOfferNames } from "./aidlc-source-offer.ts";
import { leftOutAmong, listedPath } from "./aidlc-source-output-tree.ts";
import { aidlcDispatcherInvocation, inertPath, quoteCommandArgument } from "./aidlc-runtime-paths.ts";
import { plansInForce } from "./aidlc-testing-posture.ts";
import { repoDir } from "./aidlc-workspace-manifest.ts";

const LIST = ".aidlc-source-paths.json";

/** Said to whoever runs the command, which then exits 1. `onYes`: the agent's step where the line asks the person. */
class NotWritten extends Error {
  constructor(line: string, readonly onYes?: string) {
    super(line);
  }
}
function stop(line: string, onYes?: string): never {
  throw new NotWritten(line, onYes);
}
/** What it prints: the line, and apart from it the agent's step, which the person is not shown. */
const printed = (line: string, onYes?: string): string => `${line}\n${onYes === undefined ? "" : `${JSON.stringify({ offer_note: onYes })}\n`}`;

// ---- The list's text --------------------------------------------------------

interface Span { start: number; end: number }

// The end of the JSON value that starts at `at`. The text has been parsed, so
// it is well formed.
function valueEnd(text: string, at: number): number {
  const one = /"(?:[^"\\]|\\.)*"|[^\s,\]}[{"]+/y;
  let depth = 0;
  for (let i = at; ; ) {
    if (text[i] === "[" || text[i] === "{") {
      depth += 1;
      i += 1;
    } else if (text[i] === "]" || text[i] === "}") {
      depth -= 1;
      i += 1;
    } else {
      one.lastIndex = i;
      i = one.test(text) ? one.lastIndex : i + 1;
      if (depth > 0) continue;
    }
    if (depth === 0) return i;
  }
}

// What stands between the brackets that open at `open`, one span each: the
// elements of a list, or a key and its value in turn.
function partsOf(text: string, open: number): Span[] {
  const parts: Span[] = [];
  for (let i = open + 1; ; i++) {
    if (/[\s,:]/.test(text[i])) continue;
    if (text[i] === "]" || text[i] === "}") return parts;
    const end = valueEnd(text, i);
    parts.push({ start: i, end });
    i = end - 1;
  }
}

const gapBefore = (text: string, at: number): string => /\s*$/.exec(text.slice(0, at))?.[0] ?? "";

/** The last `exclude` of the list's own object, which is the one its reader takes; null when it has none. */
function excludeOf(text: string): { members: Span[]; value: Span | null } {
  const members = partsOf(text, text.indexOf("{"));
  let value: Span | null = null;
  for (let i = 0; i < members.length; i += 2) {
    if (JSON.parse(text.slice(members[i].start, members[i].end)) === "exclude") value = members[i + 1];
  }
  return { members, value };
}

function withEntry(text: string, entry: string): string {
  const added = JSON.stringify(entry);
  const { members, value } = excludeOf(text);
  const items = value !== null && text[value.start] === "[" ? partsOf(text, value.start) : [];
  const last = items.at(-1);
  if (last !== undefined) return `${text.slice(0, last.end)},${gapBefore(text, last.start)}${added}${text.slice(last.end)}`;
  // As the members beside it stand: on lines of their own, or in one line.
  const [key, held] = members.slice(-2);
  const gap = gapBefore(text, key.start);
  const line = /\r?\n([ \t]*)$/.exec(gap);
  const list = line === null ? `[${added}]` : `[${gap}${line[1]}${added}${gap}]`;
  if (value !== null) return `${text.slice(0, value.start)}${list}${text.slice(value.end)}`;
  return `${text.slice(0, held.end)},${gap}"exclude"${text.slice(key.end, held.start)}${list}${text.slice(held.end)}`;
}

function withoutEntry(text: string, entry: string): string {
  for (;;) {
    const { value } = excludeOf(text);
    const items = value !== null && text[value.start] === "[" ? partsOf(text, value.start) : [];
    const at = items.findIndex((item) => listedPath(JSON.parse(text.slice(item.start, item.end)) as string) === entry);
    if (value === null || at === -1) return text;
    const from = at > 0 ? items[at - 1].end : items.length > 1 ? items[0].start : value.start + 1;
    const to = at > 0 ? items[at].end : items.length > 1 ? items[1].start : value.end - 1;
    text = text.slice(0, from) + text.slice(to);
  }
}

const covers = (entry: string, path: string): boolean => path === entry || path.startsWith(`${entry}/`);

// ---- What they mean, on the disk --------------------------------------------

interface Named {
  /** The folder whose own list reaches it, and its path below that folder: "" for all of it, which only "check it again" takes. */
  root: string;
  path: string;
  /** As the walk lists it: `<repo>\0<path>`. */
  key: string;
  /** As the person reads it. */
  shown: string;
  here: boolean;
  /** Whether AI-DLC's own folders lie in that root, as in the project's and a recorded checkout's. */
  shell: boolean;
}

// The path as the disk spells it, part by part, so a drive that takes any case
// (or macOS's own form of an accent) gives the entry the walk will meet; null
// where nothing of that name is there.
function asOnDisk(root: string, path: string): string | null {
  let dir = root;
  const parts: string[] = [];
  const same = (name: string): string => name.normalize("NFC").toLowerCase();
  for (const part of path.split("/")) {
    try {
      lstatSync(join(dir, part));
      const names = readdirSync(dir);
      parts.push(names.includes(part) ? part : names.find((name) => same(name) === same(part)) ?? part);
    } catch {
      return null;
    }
    dir = join(dir, part);
  }
  return parts.join("/");
}

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// A whole repo or checkout can be taken out of the work instead, by the command
// that does it; null for the work's only repo, which that command keeps but
// where the project's own folder can take its place (handleIntentRepos).
function wholeOf(shown: string, instead: "remove-repo" | "remove-checkout" | null): never {
  if (shown === "") stop("I can't leave out the whole project.");
  const line = `I can't leave out the whole of ${inertPath(shown)}.`;
  if (instead === null) stop(line);
  stop(`${line} If ${inertPath(shown)} is not part of this work, tell me and I'll take it out of the work.`,
    `On a yes run \`${aidlcDispatcherInvocation(`intent ${instead} ${quoteCommandArgument(shown)}`)}\`, then run next.`);
}

function named(project: string, said: string, verb: Verb): Named {
  const projectDir = resolve(project);
  const posix = (path: string): string => path.replaceAll("\\", "/");
  const below = (root: string, path: string): string | null => {
    const rel = posix(relative(root, path));
    return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : rel;
  };
  const windows = process.platform === "win32";
  const given = (windows ? posix(said) : said).replace(/\/+$/, "") || ".";
  const checkouts = readRecordedSourceCheckouts(projectDir);
  const repos = intentRepos(projectDir);
  const place = (root: string, path: string, repo: string, prefix = "", shownRoot = repo): Named => {
    if (path === "" && verb === "leave-out") wholeOf(shownRoot, prefix !== "" ? "remove-checkout" : repos.length > 1 ? "remove-repo" : null);
    const real = asOnDisk(root, path);
    const at = real ?? path;
    return {
      root, path: at, key: sourcePathKey(repo, `${prefix}${at}`), here: real !== null, shell: repo === "" || root === projectDir,
      shown: at === "" ? inertPath(shownRoot) || "the whole project" : inertPath(shownRoot === "" ? at : `${shownRoot}/${at}`),
    };
  };
  // A recorded checkout by the name the walk lists it under, a repo by its own.
  const listed = namesSourceCheckout(given) ? recordedCheckoutOfListingPath(given, checkouts) : null;
  const head = given.split("/")[0];
  const full = listed !== null
    ? join(listed.checkout.real, listed.rest)
    : !isAbsolute(given) && repos.includes(head)
      ? join(repoDir(projectDir, head), given.slice(head.length + 1))
      : resolve(projectDir, given);
  // By its real place or as it was recorded, which differ in a project opened through a link.
  const inCheckout = checkouts.map((checkout) => ({ checkout, rel: below(checkout.real, full) ?? below(resolve(projectDir, checkout.path), full) }))
    .find(({ rel }) => rel !== null);
  if (inCheckout !== undefined) {
    const { checkout, rel } = inCheckout;
    return place(checkout.real, rel as string, "", `${sourceCheckoutListingRel(checkout.label)}/`, posix(checkout.path).replace(/\/+$/, ""));
  }
  const inRepo = repos.map((repo) => ({ repo, root: resolve(repoDir(projectDir, repo)) })).filter(({ root }) => root !== projectDir)
    .map(({ repo, root }) => ({ repo, root, rel: below(root, full) })).filter(({ rel }) => rel !== null)
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (inRepo !== undefined) return place(inRepo.root, inRepo.rel as string, inRepo.repo);
  // A path the agent gives whole can go by another name of the project's folder (/tmp on macOS).
  const rel = below(projectDir, full) ?? below(realOf(projectDir), realOf(full));
  if (rel === null) stop(`${inertPath(said)} is not in this project.`);
  // A lone repo mapped to the project's own folder is listed under its name.
  return place(projectDir, rel, repos.find((repo) => resolve(repoDir(projectDir, repo)) === projectDir) ?? "", "", "");
}

// ---- The command ------------------------------------------------------------

/** Whether the team gets the list with a commit: there is a git here that does not leave it out. */
function reachesTeam(root: string): boolean {
  return spawnSync("git", ["-C", root, "check-ignore", "-q", "--", LIST], { stdio: "ignore" }).status === 1;
}

/** The list as its reader takes it, and its own text. Says what is wrong with one it cannot use. */
function readList(at: Named, file: string, verb: Verb): { text: string | null; paths: string[]; excludes: string[] } {
  const read = sourceFingerprintRegistry(at.root, at.shell);
  if (read === null) {
    const wrong = lastWorkspaceSourceFailure();
    const why = wrong === null ? "it cannot be used" : `${wrong.detail}${wrong.code === "excluded-path" ? ` (${wrong.path})` : ""}`;
    stop(`I left ${file} as it is, because ${why}. Once that is put right I can ` +
      `${verb === "keep" ? `have ${at.shown} checked again` : `leave ${at.shown} out`}.`);
  }
  let text: string | null = null;
  try {
    text = readFileSync(join(at.root, LIST), "utf-8");
  } catch {
    // None yet.
  }
  return { text, paths: [...read.paths], excludes: [...read.excludes] };
}

type Verb = "leave-out" | "keep";
/** One line for the person; `onYes` where it asks them. */
interface Answer { line: string; wrote: boolean; onYes?: string }
const keepsOnYes = (path: string, more = ""): string =>
  `On a yes run \`${aidlcDispatcherInvocation(`source keep ${path} --message <id>`)}\`${more} with the message they said it in, then run next.`;

// All of a repo, a checkout or the project is to be checked again: what the lists
// in it leave out is named, all of it and as the command takes it on a yes, and
// asked about, as the lists are the team's.
function wholeAgain(projectDir: string, at: Named): Answer {
  const own = resolve(projectDir);
  const project = at.root === own;
  const inside = project ? [...intentRepos(projectDir), ...readRecordedSourceCheckouts(projectDir).map(({ path }) => path)] : [];
  const roots = new Map([at, ...inside.map((said) => named(projectDir, said, "keep"))].map((each) => [each.root, each]));
  let byItself = false;
  const left = [...roots.values()].flatMap((each) => {
    const { paths, excludes } = readList(each, sourceKeyRegistryFiles(projectDir, [`${each.key}${LIST}`])[0] ?? LIST, "keep");
    return excludes.filter((entry) => {
      if (paths.some((path) => covers(path, entry))) return false;
      // With its entry gone AI-DLC would still leave it out, so there is nothing to ask.
      const still = leftOutByAidlc({ root: each.root, path: entry }, paths) !== null;
      byItself ||= still;
      return !still;
    }).sort().map((entry) => ({ path: `${each.root === own ? "" : `${each.shown}/`}${entry}`, said: `${each.root === own ? "" : `${each.shown}/`}${inertPath(entry)}` }));
  });
  if (left.length === 0) {
    return { line: `Nothing ${project ? "" : `in ${at.shown} `}is left out by the list${byItself ? " but what AI-DLC leaves out by itself" : ""}.`, wrote: false };
  }
  const names = left.map(({ said }) => said);
  const [which, are, them] = left.length === 1 ? [names[0], "is", "it"] : [`${names.slice(0, -1).join(", ")} and ${names.at(-1)}`, "are", "them"];
  return {
    line: `${which} ${are} left out. Do you want ${them} checked again?`,
    wrote: false,
    onYes: left.length === 1 ? keepsOnYes(quoteCommandArgument(left[0].path))
      : keepsOnYes("<path>", " once for each path the question names, in quotes where it holds a space,"),
  };
}

/** Writes what they said into the list; the one line for the person. */
function change(projectDir: string, verb: Verb, at: Named): Answer {
  if (at.path === "") return wholeAgain(projectDir, at);
  const file = sourceKeyRegistryFiles(projectDir, [at.key])[0] ?? LIST;
  const { shown } = at;
  const { text, paths, excludes } = readList(at, file, verb);
  const own = excludes.includes(at.path);
  if (!at.here && !own) stop(`There is no ${shown} in this project.`);
  if (aidlcOwnedSourceKey(projectDir)(at.key)) {
    stop(`AI-DLC's own folders are never checked as your code${verb === "keep" ? "" : ", so there is nothing to leave out"}.`);
  }
  const wider = excludes.find((entry) => entry !== at.path && covers(entry, at.path));
  const above = paths.find((entry) => covers(entry, at.path));
  const unchanged = (line: string, onYes?: string): Answer => ({ line, wrote: false, onYes });
  let next: string;
  // What an entry gone from the list does not change.
  const by = verb === "keep" ? leftOutByAidlc(at, paths) : null;
  const byItself = by === null ? null
    : by.kind === "a tool's own" ? `${shown} is not checked: AI-DLC never checks a tool's own folder such as ${by.name}.`
      : `${shown} is not checked: AI-DLC leaves ${by.kind === "a build's output" ? "a build's output" : "a package manager's folder"} out by itself. ` +
        `Code in it is checked once the paths list in ${file} names it.`;
  if (verb === "keep") {
    if (wider !== undefined && above === undefined) {
      const root = shown.slice(0, shown.length - at.path.length);
      const all = root + inertPath(wider);
      return unchanged(`${shown} is left out because the list names ${all}. Do you want all of ${all} checked again?`, keepsOnYes(quoteCommandArgument(root + wider)));
    }
    if (!own) return unchanged(byItself ?? `${shown} is checked already.`);
    next = withoutEntry(text as string, at.path);
  } else {
    if (above !== undefined) {
      return unchanged(`${shown} stays checked: the paths list in ${file} names ${inertPath(above)} as code to check. It can be left out once that entry is ` +
        "taken out of the list.");
    }
    if (own || wider !== undefined || leftOutByAidlc(at, paths) !== null) return unchanged(`${shown} is already left out.`);
    next = text === null
      ? `${JSON.stringify({ version: 1, paths: [], exclude: [at.path] }, null, 2)}\n`
      : withEntry(text, at.path);
  }
  try {
    writeBufferAtomic(join(at.root, LIST), Buffer.from(next, "utf-8"), { keepMode: true });
  } catch (error) {
    stop(`I could not write ${file} (${errorMessage(error)}), so ${shown} is ${verb === "keep" ? "still left out" : "still checked"}.`);
  }
  if (verb === "keep") {
    return { line: byItself === null ? `${shown} is checked again from now on. I took it out of ${file}.` : `I took ${shown} out of ${file}. ${byItself}`, wrote: true };
  }
  const kept = paths.filter((entry) => entry.startsWith(`${at.path}/`)).map((entry) => shown + inertPath(entry.slice(at.path.length)));
  return {
    line: `${shown} is left out from now on: what changes in it is no longer checked or reviewed. I wrote this in ${file}` +
      `${reachesTeam(at.root) ? ", which your team gets when you commit it" : ""}. Tell me when you want it checked again.` +
      (kept.length === 0 ? "" : ` ${kept.join(", ")} in it ${kept.length === 1 ? "stays" : "stay"} checked, because the paths ` +
        `list of that file names ${kept.length === 1 ? "it" : "them"}.`),
    wrote: true,
  };
}

// The folder on the way to the path, or the path itself, that one of the walk's
// own rules leaves out, and which kind; null where the walk goes there, or where
// the list's `paths` name something in it, so that it is partly checked.
function leftOutByAidlc(at: Pick<Named, "root" | "path">, paths: readonly string[]): { name: string; kind: string } | null {
  if (paths.some((entry) => covers(at.path, entry))) return null;
  let dir = at.root;
  for (const name of at.path.split("/")) {
    try {
      const kind = lstatSync(join(dir, name)).isFile() ? null : leftOutAmong(readdirSync(dir))(name);
      if (kind !== null) return { name, kind };
    } catch {
      return null;
    }
    dir = join(dir, name);
  }
  return null;
}

type Held = Pick<AcceptedChange, "checkpoint" | "stage" | "unit">;

/** The approvals the folder's files are held against, and the project's value while they are; before the list is written. */
function heldNow(projectDir: string, at: Named): { approvals: Held[]; value: string } | null {
  if (!existsSync(stateFilePath(projectDir))) return null;
  return withWorkspaceSourceStateCache(() => {
    const rows = readAuditShardEvents(projectDir);
    const approvals: Held[] = [
      ...plansInForce(projectDir, rows).map((unit): Held => ({ checkpoint: "plan-approval", stage: "code-generation", unit })),
      ...unitsHeldByApproval(projectDir, rows)
        .filter(({ files }) => [...files.keys()].some((key) => covers(at.key, key)))
        .map(({ unit, stage }): Held => ({ checkpoint: "construction-unit", stage, unit })),
    ];
    // A project that cannot all be read has no value, and then no row can say what moved with the folder.
    const value = approvals.length === 0 ? undefined : workspaceSourceState(projectDir)?.fingerprint;
    return value === undefined ? null : { approvals, value };
  });
}

function carryOut(verb: Verb, args: string[]): void {
  const flag = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  const [path, ...more] = args.filter((word, at) => !word.startsWith("--") && !["--message", "--project-dir"].includes(args[at - 1]));
  if (path === undefined || path.trim() === "") stop(USAGE);
  if (more.length > 0) {
    stop(`source ${verb} takes one path, in quotes where it holds a space, and more than one word was handed over; nothing was written. ` +
      "Run it again with the path in quotes, or once for each path they named.");
  }
  const projectDir = resolveProjectDir(flag("--project-dir"));
  const id = flag("--message");
  if (id === undefined || id.startsWith("--")) {
    stop(requestMessageStep(projectDir, `source ${verb} requires --message <id>: the person's message that asked for it.`));
  }
  const proof = proveMessage(projectDir, id, "request", { request: true });
  if ("refusal" in proof) stop(proof.refusal);
  const at = named(projectDir, path, verb);
  const held = verb === "leave-out" ? heldNow(projectDir, at) : null;
  // Two chats at once: the second reads what the first wrote.
  const said = withAuditLock(projectDir, () => change(projectDir, verb, at));
  process.stdout.write(printed(said.line, said.onYes));
  // An offer to leave it out that still waits for this chat (the plan-approval guard hook keeps it as a build starts) is answered.
  const chat = verb === "leave-out" ? resolveInvokingSessionId(projectDir) : null;
  if (chat !== null) dropPendingPersonLines(projectDir, chat, (line) => buildOfferNames(line, at.shown));
  const now = held === null || !said.wrote ? undefined : workspaceSourceState(projectDir)?.fingerprint;
  if (held === null || now === undefined || now === held.value) return;
  recordAcceptedChanges(projectDir, held.approvals.map((approval) => ({
    ...approval, changed: renderSourcePathKeys([at.key]), recorded: held.value, current: now, notice: said.line, messageIds: [id],
  })));
}

const USAGE = "Usage: aidlc-source-list leave-out|keep <folder or file> --message <id>";

export function main(argv: string[]): void {
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  const [subcommand, ...args] = argv;
  try {
    switch (subcommand) {
      case "leave-out":
        carryOut("leave-out", args);
        break;
      case "keep":
        carryOut("keep", args);
        break;
      default:
        stop(USAGE);
    }
  } catch (error) {
    if (!(error instanceof NotWritten)) throw error;
    process.stderr.write(printed(error.message, error.onYes));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
