// aidlc-source-words.ts - what is said where the project's files cannot all be
// checked, or a path stands in the way that may not be the person's code: what
// can be done about it, and whether that is the person's to say or the agent's
// to do. The lines for one state of a project stand here beside each other, for
// every tool that says one.
//
// Where a person is there, AI-DLC offers to leave the folder out and they
// decide. A run nobody attends has nobody to ask: `atHand` is the one fork.
// aidlc-lib.ts imports this module, so nothing here may import it back; what a
// line needs from there (the command, the folder's size) is handed in.

import { humanTurnMintAllowed } from "./aidlc-git-name.ts";

/** Somebody is there who can say whether a folder is their code. */
const atHand = humanTurnMintAllowed;

export const PLAN_APPROVAL_REPAIR_SOURCE_BOUNDARY_REMEDY =
  "Repair the source boundary: add the offending path to the exclude list in " +
  ".aidlc-source-paths.json, declare real source under an excluded directory in its " +
  "paths list, or remove the broken symlink; then run next.";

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

/** The reasons a look at the project stops for that leaving a path out mends. */
const MENDED = new Set([
  "budget-files", "budget-entries", "budget-bytes", "budget-directories", "budget-symlinks", "source-only-budget", "unreadable", "symlink-loop",
]);
export function leavingOutMends(failure: { code: string; path?: string } | null): boolean {
  return failure !== null && MENDED.has(failure.code) && ![undefined, ".", ".aidlc-source-paths.json"].includes(failure.path);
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
