// aidlc-source-words.ts - what is said where the project's files cannot all be
// checked, or a path stands in the way that may not be the person's code: what
// can be done about it, and whether that is the person's to say or the agent's
// to do. The lines for one state of a project stand here beside each other, for
// every tool that says one.
//
// Where a person is there, AI-DLC offers to leave the folder out and they
// decide. A run nobody attends has nobody to ask, and what is their code is not
// its to decide: it stops there with one line that names the step and what
// stands in the way, and leaves the rest to them.
// aidlc-lib.ts imports this module, so nothing here may import it back; what a
// line needs from there (the folder's size, why the look stopped) is handed in.

import { humanTurnMintAllowed } from "./aidlc-git-name.ts";
import { aidlcDispatcherInvocation } from "./aidlc-runtime-paths.ts";

/** Somebody is there who can say whether a folder is their code. */
const atHand = humanTurnMintAllowed;

/** In place of the one way on that is the person's, in a run nobody attends. */
const onlyTheySay = (what: string, then: string): string =>
  `Only the person can say ${what}, and nobody attends this run: stop here and ${then} in your report.`;
const theirsToSay = (what: string, then: string): string => onlyTheySay(`whether ${what}`, then);
const NOTHING_NAMED = "what in this project is not their code";
const THE_PATH = "the path that stops it (doctor names it) is not their code";
const named = ({ kind }: Unread): boolean => kind === "folder" || kind === "file";
const unreadIsTheirs = (unread: Unread): string => theirsToSay(`${named(unread) ? `that ${unread.kind}` : "it"} is not their code`, "name it");

/**
 * Who says whether `what` holds: the person, asked where somebody is there; in
 * a run nobody attends, the stop, with `then` in the report.
 */
export function theirCallLine(what: string, then: string): string {
  return atHand() ? `Whether ${what} is the person's call, so ask them.` : theirsToSay(what, then);
}

export const PLAN_APPROVAL_REPAIR_SOURCE_BOUNDARY_REMEDY =
  "Repair the source boundary: add the offending path to the exclude list in " +
  ".aidlc-source-paths.json, declare real source under an excluded directory in its " +
  "paths list, or remove the broken symlink; then run next.";

const MANY = "there are more of them than AI-DLC can check (250,000 files and folders or 4 GB)";
/** The sizes a look at the project stops at, each with what is counted for it. */
export const SIZES: Partial<Record<string, { kind: "files" | "folders" | "links" | "bytes"; said: string }>> = {
  "budget-files": { kind: "files", said: MANY },
  "budget-entries": { kind: "files", said: MANY },
  "budget-bytes": { kind: "bytes", said: MANY },
  "budget-directories": { kind: "folders", said: "there are more folders than AI-DLC can check (100,000)" },
  "budget-symlinks": { kind: "links", said: "there are more links than AI-DLC can check (100,000)" },
};
/** The other reasons it stops for that leaving the path out mends; the path is said after them. */
export const OTHERS: Partial<Record<string, string>> = {
  "source-only-budget": "a link in the project leads to more files than AI-DLC can check there (10,000 files or 64 MB)",
  unreadable: "one of them can't be read",
  "symlink-loop": "a link in the project leads in a circle",
};

/** The command that leaves a path out, once the person said that it is not their code. */
export function leaveOutCommand(path: string): string {
  return aidlcDispatcherInvocation(`source leave-out ${path} --message <id>`);
}

// How the lines here, and the offers of aidlc-source-offer.ts, end where they
// offer to leave a path out.
const OFFERED = ["I can leave it out", "I'll leave it out", "say so and I'll do it", "leave it out on the person's word", "leave it out if the person says"];
/**
 * The agent's step for a line that offers it, sent beside the line and never in
 * it (`offer_note`), so that a yes does not rest on what the agent remembers of
 * its skill. Null where `said` offers nothing.
 */
export function offerStep(said: string): string | null {
  return !OFFERED.some((words) => said.includes(words)) ? null
    : `When the person says that what is named here is not their code, run \`${leaveOutCommand("<path>")}\` with the message they said it in, ` +
      "the path in quotes where it holds a space, once for each path they name; say to them the line it prints, then run next.";
}

/** What leaving a path out would mend (aidlc-source-offer.ts finds it). */
export interface Unread {
  /** What of the project cannot be checked, as "..., and <why>" takes it. */
  why: string;
  /** "folder" or "file" where its size is the matter, so `why` names it. */
  kind: "folder" | "file" | "path" | "link";
  /** What the agent does on the person's yes. */
  repair: string;
}

/** The same where a size is the matter and nothing stands out to leave out. */
export type Unnamed = Pick<Unread, "why" | "repair">;

/**
 * Files that could not all be read. `offer` is the line for the person where
 * leaving a path out mends it, one AI-DLC can name (`unread`) or not (`alone`);
 * `today` the one where it does not, which names .aidlc-source-paths.json and what
 * can be wrong in it. `stops` starts the line that names the step a run nobody
 * attends stops at; null where it stops at nothing.
 */
export function unreadSourceLine(
  { today, offer, unread, alone, stops }:
    { today: string; offer: string | null; unread: Unread | null; alone: Unnamed | null; stops: string | null },
): string {
  if (atHand()) return offer ?? today;
  if (stops === null || (unread === null && alone === null)) return today;
  return unread === null ? `${stops} ${alone?.why}. ${onlyTheySay(NOTHING_NAMED, "say so")}`
    : `${stops} ${unread.why}. ${unreadIsTheirs(unread)}`;
}

/**
 * What doctor says to do about them. `path` is what could be left out;
 * `unnamed`: leaving something out would mend it, and what cannot be named.
 * `last` is the last resort where the plan question waits for them. Doctor is a
 * report and stops nobody; a run nobody attends that was stopped is sent here
 * for the path, and reads whose it is to say in the words of that stop.
 */
export function doctorSourceLine(
  { path, unnamed, offer, today, last }: { path: string | null; unnamed: boolean; offer: string | null; today: string; last: string },
): string {
  if (!atHand() && path !== null) return `Only the person can say whether ${path} is not their code.`;
  if (!atHand() && unnamed) return `Only the person can say ${NOTHING_NAMED}.`;
  return `${offer ?? today}${last}`;
}

/** Whether that line offers to have the plan built all the same, so that a later reply can take it up. */
export function offersToBuildAnyway(unread: Unread | null, alone: Unnamed | null): boolean {
  return atHand() || (unread === null && alone === null);
}

/** The first remedy beside that line, and whose it is. */
export function unreadSourceRepair(unread: Unread | null, alone: Unnamed | null): { action: string; requiresHuman: boolean; executableNow: boolean } {
  const theirs = atHand() ? (unread ?? alone)?.repair ?? null
    : unread !== null ? unreadIsTheirs(unread) : alone !== null ? onlyTheySay(NOTHING_NAMED, "say so") : null;
  return theirs !== null ? { action: theirs, requiresHuman: true, executableNow: false }
    : { action: PLAN_APPROVAL_REPAIR_SOURCE_BOUNDARY_REMEDY, requiresHuman: false, executableNow: true };
}

/** The same as the note of a command that is no decision of its own, after its first sentence. */
export function unreadSourceNote(unread: Unread | null, alone: Unnamed | null): string {
  // `next` says the stop, one command later.
  return !atHand() && (unread !== null || alone !== null) ? "" : ` ${unreadSourceRepair(unread, alone).action}`;
}

/** A step stopped because reading the project took too long: what can be done. `folders` names the largest, two at most. */
export function longReadLine({ folders, command }: { folders: readonly string[]; command: string }): string {
  const [largest, which] = folders.length === 0
    ? ["", "a large folder in this project"]
    : folders.length === 1
      ? [`The largest folder it reads is ${folders[0]}. `, "it"]
      : [`The largest folders it reads are ${folders.join(" and ")}. `, "one of them"];
  if (!atHand()) {
    const what = folders.length === 0 ? "a large folder here" : which;
    return `Running the same command again stops the same way. ${largest}` +
      theirsToSay(`${what} is not their code`, folders.length === 0 ? "say so" : folders.length === 1 ? "name it" : "name them");
  }
  return `Running the same command again stops the same way. ${largest}Unless they already said no, ask the person whether ${which} is not ` +
    `their code and can be left out; on a yes run \`${command}\`, then this command again.`;
}

/** The way through for a changed path that is not source. `lastOfThree`: after the ways of a change that is a Unit's or nobody's. Neither sentence names `list`, the file that reaches it. */
export function notSourceLine({ lastOfThree }: { list: string; lastOfThree: boolean }): string {
  if (atHand()) {
    return "a path that is not source (a tool's cache, a build output, a folder that is not this project's code) can be left out of the source " +
      "checks: say so and I'll do it";
  }
  return lastOfThree
    ? "for a path that is neither, stop here and name it in your report: whether it is not this project's code only the person can say, " +
      "and nobody attends this run"
    : "whether a path is not this project's code only the person can say, and nobody attends this run: where that is the case, stop here " +
      "and name the paths in your report";
}

// The ones below are parts of a refusal over a review recorded while the project
// could not be read. The refusal knows whether anybody attends the run
// (humanAuthorityState, aidlc-lib.ts), and whether the project cannot be read
// now either: where it can, no path stands in the way and there is none to leave
// out, so the words name the list file and the review, and offer nothing.
export interface UnreadReview {
  unattended: boolean;
  /** leavingOutMends, of the look this refusal stands on. */
  unreadNow: boolean;
}

/** Why a look at the project stopped (lastWorkspaceSourceFailure, aidlc-lib.ts), as far as a line needs it. */
type StoppedLook = { code: string; path?: string; repo?: string } | null;
/** Whether leaving a path out mends that. */
export function leavingOutMends(failure: StoppedLook): boolean {
  return failure !== null && (failure.code in SIZES || failure.code in OTHERS) && ![undefined, ".", ".aidlc-source-paths.json"].includes(failure.path);
}

/** A stage already approved whose files cannot be read: the way on. `jump` is what the person types to redo it, `cost` what that costs. */
export function approvedUnreadRepair(
  { stage, jump, cost, unattended, unreadNow }: { stage: string; jump: string; cost: string } & UnreadReview,
): string {
  if (unattended && unreadNow) {
    return `Stage "${stage}" is already approved and its files can no longer be checked. ` + theirsToSay(`${THE_PATH}, or have the stage redone`, "name the path");
  }
  return `This stage is already approved; ${!unreadNow
    ? "repair .aidlc-source-paths.json or the workspace source boundary"
    : "repair the path doctor names, or leave it out on the person's word,"} so the application source can be checked, or ` +
    `jump back with ${jump} to redo it.${cost}`;
}

/** The end of the choice to redo that stage. */
export function keepApprovalLine({ unattended, unreadNow }: UnreadReview): string {
  // A choice says what picking it does; the stop is said once, by approvedUnreadRepair beside it.
  if (unattended && unreadNow) return "";
  return !unreadNow
    ? " To keep the approval instead, fix the list of source folders in .aidlc-source-paths.json so the files can be checked."
    : " To keep the approval instead, tell me which folder is not your code, and I'll leave it out so the files can be checked.";
}

/** Files that cannot be read where a stage ends. `checkout` is one the work recorded, where the walk stopped in it. */
export interface UnreadStageEnd extends UnreadReview {
  checkout: { name: string; command: string } | null;
  /** What follows the repair, from the rest of its sentence on. */
  then: string;
}
export function unreadStageEnd(failure: StoppedLook, then: string, unattended: boolean): UnreadStageEnd {
  const checkout = failure?.repo?.endsWith("@checkout")
    ? { name: failure.repo, command: aidlcDispatcherInvocation("intent remove-checkout <its path>") } : null;
  return { checkout, then, unattended, unreadNow: leavingOutMends(failure) };
}
/** What to do there. */
export function unreadBoundaryStep({ checkout, then, unattended, unreadNow }: UnreadStageEnd): string {
  if (unattended && unreadNow) return `${checkout === null ? "" : `If ${takeOut(checkout)}. `}${theirsToSay(THE_PATH, "name the path")}`;
  return (!unreadNow
    ? "Repair .aidlc-source-paths.json or the workspace source boundary"
    : "Repair the path doctor names, or leave it out if the person says it is not their code") +
    (checkout === null ? "" : `, or, if ${takeOut(checkout)}`) + then;
}
const takeOut = ({ name, command }: { name: string; command: string }): string =>
  `the checkout recorded as ${name} does not hold this work's code, take it out with \`${command}\``;

/** The review is sound and the project cannot be read now: the same stop, and with somebody there `today`, which sends them to doctor for the path. */
export function unreadHereStep(today: string, end: UnreadStageEnd): string {
  return end.unattended && end.unreadNow ? unreadBoundaryStep(end) : today;
}

/**
 * The one way such a run is handed there, the person's own: null where the
 * refusal is no such stop. `report` hands on the ways and not the refusal's own
 * sentence, so why it stops is said in it; what is asked is whether the path is
 * their code, and not what should change, which would send the stage back.
 */
export function unreadBoundaryStop(
  { code, attempt }: { code: string; attempt: { sourceCoverage: string } }, failure: { code: string; path?: string } | null,
): string | null {
  return (code === "SOURCE_BOUNDARY_UNBINDABLE" || (code === "SOURCE_REVIEW_STALE" && attempt.sourceCoverage === "unreadable")) && leavingOutMends(failure)
    ? `${theirsToSay(THE_PATH, "name the path")} Unset AIDLC_UNATTENDED when a person takes over, and end the turn.`
    : null;
}

/** What unreadBoundaryStep says, beside that refusal as the agent's own work; null where there is none for it to do. */
export function unreadBoundaryRemedy(end: UnreadStageEnd): string | null {
  if (!end.unattended || !end.unreadNow) return unreadBoundaryStep(end);
  // The refusal's own line has the stop, and a remedy that is the agent's sends the run back to work at its turn's end.
  return end.checkout === null ? null : `If ${takeOut(end.checkout)}${end.then}`;
}
