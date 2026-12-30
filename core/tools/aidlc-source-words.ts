// aidlc-source-words.ts - what is said where the project's files cannot all be
// checked, or a path stands in the way that may not be the person's code: what
// can be done about it, and whether that is the person's to say or the agent's
// to do. The lines for one state of a project stand here beside each other, for
// every tool that says one.
//
// Where a person is there, AI-DLC offers to leave the folder out and they
// decide. A run nobody attends has nobody to ask: `atHand` is the one fork.
// aidlc-lib.ts imports this module, so nothing here may import it back; what a
// line needs from there (the folder's size, why the look stopped) is handed in.

import { humanTurnMintAllowed } from "./aidlc-git-name.ts";
import { aidlcDispatcherInvocation } from "./aidlc-runtime-paths.ts";

/** Somebody is there who can say whether a folder is their code. */
const atHand = humanTurnMintAllowed;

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

/**
 * Files that could not all be read. `offer` is the line for the person where
 * leaving a path out mends it (`unread`), `today` the one where it does not, which
 * names .aidlc-source-paths.json and what can be wrong in it.
 * `alone` is the reason where the size is the matter and nothing stands out to
 * leave out. `stops` starts the line that names the step a run nobody attends
 * stops at; null where it stops at nothing.
 */
export function unreadSourceLine(
  { today, offer, unread }: { today: string; offer: string | null; unread: Unread | null; alone: string | null; stops: string | null },
): string {
  return offer !== null && unread !== null && atHand() ? offer : today;
}

/**
 * What doctor says to do about them. `path` is what could be left out;
 * `unnamed`: leaving something out would mend it, and what cannot be named.
 * `last` is the last resort where the plan question waits for them.
 */
export function doctorSourceLine(
  { offer, today, last }: { offer: string | null; today: string; last: string; path: string | null; unnamed: boolean },
): string {
  return `${offer !== null && atHand() ? offer : today}${last}`;
}

/** Whether that line offers to have the plan built all the same, so that a later reply can take it up. */
export function offersToBuildAnyway(_unread: Unread | null, _alone: string | null): boolean {
  return true;
}

/** The first remedy beside that line, and whose it is. */
export function unreadSourceRepair(unread: Unread | null, _alone: string | null): { action: string; requiresHuman: boolean; executableNow: boolean } {
  return unread !== null && atHand()
    ? { action: unread.repair, requiresHuman: true, executableNow: false }
    : { action: PLAN_APPROVAL_REPAIR_SOURCE_BOUNDARY_REMEDY, requiresHuman: false, executableNow: true };
}

/** The same as the note of a command that is no decision of its own, after its first sentence. */
export function unreadSourceNote(unread: Unread | null, alone: string | null): string {
  return ` ${unreadSourceRepair(unread, alone).action}`;
}

/** A step stopped because reading the project took too long: what can be done. `folders` names the largest, two at most. */
export function longReadLine({ folders, command }: { folders: readonly string[]; command: string }): string {
  if (!atHand()) {
    return "Running the same command again stops the same way; leave large dependency or generated folders outside the source " +
      "boundary with the `exclude` list in .aidlc-source-paths.json, then try again.";
  }
  const [largest, which] = folders.length === 0
    ? ["", "a large folder in this project"]
    : folders.length === 1
      ? [`The largest folder it reads is ${folders[0]}. `, "it"]
      : [`The largest folders it reads are ${folders.join(" and ")}. `, "one of them"];
  return `Running the same command again stops the same way. ${largest}Unless they already said no, ask the person whether ${which} is not ` +
    `their code and can be left out; on a yes run \`${command}\`, then this command again.`;
}

/** The way through for a changed path that is not source, as the last of several in one sentence. `list` names the file that reaches it. */
export function notSourceLine({ list }: { list: string; lastOfThree: boolean }): string {
  const path = "a path that is not source (a tool's cache, a build output, a folder that is not this project's code)";
  return atHand()
    ? `${path} can be left out of the source checks: say so and I'll do it`
    : `${path} is left out of the source checks by naming it under "exclude" in ${list}`;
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
  { jump, cost, unattended, unreadNow }: { stage: string; jump: string; cost: string } & UnreadReview,
): string {
  return `This stage is already approved; ${unattended || !unreadNow
    ? "repair .aidlc-source-paths.json or the workspace source boundary"
    : "repair the path doctor names, or leave it out on the person's word,"} so the application source can be checked, or ` +
    `jump back with ${jump} to redo it.${cost}`;
}

/** The end of the choice to redo that stage. */
export function keepApprovalLine({ unattended, unreadNow }: UnreadReview): string {
  return unattended || !unreadNow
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
  return (unattended || !unreadNow
    ? "Repair .aidlc-source-paths.json or the workspace source boundary"
    : "Repair the path doctor names, or leave it out if the person says it is not their code") +
    (checkout === null ? "" : `, or, if the checkout recorded as ${checkout.name} does not hold this work's code, take it out with ` +
      `\`${checkout.command}\``) + then;
}

/** The same beside that refusal, as the agent's own work; null where there is none for it to do. */
export function unreadBoundaryRemedy(end: UnreadStageEnd): string | null {
  return unreadBoundaryStep(end);
}
