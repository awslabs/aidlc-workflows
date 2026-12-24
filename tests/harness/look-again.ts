// A team step whose quiet look at the team's repositories did not come back, taken once more as the person takes it.
//
// On a slow machine (a hosted Windows runner) a step's look at a team repository can pass its time limit (lookAt in
// core/tools/aidlc-unit.ts). The step then says, in one line of its `change_notices`, that what it shows may be
// behind, and shows what it last read; the person's next message earns the look again. `next` in team-build.ts and
// `AgentStandIn.next` in scope-run.ts take every step through `lookedAgain`: when a step says such a line, they wait
// into the next second of the clock, type a bare /aidlc through the prompt's own hook, as the person does, and take
// the step once more, saying so in one line of the test's output. Never twice: a second such line fails the case, with
// both steps. A step that asks the person a question is taken as it is, since they answer it rather than type /aidlc
// over it, but for the four kinds named in ASKED_AGAIN, which are taken once more (questionTakenAsItIs). A case passes
// `lookAgain: false` and takes the step as it is when it keeps a repository unreachable, broken or slow on purpose;
// when it reads an offer or a question the engine puts once (once a chat, or once by a mark), which a second step
// would not put again; or when it counts the looks.

import { CHANGE_NOTICES_NOTE } from "../../dist/claude/.claude/tools/aidlc-directive.ts";

export type Step = Record<string, unknown>;

/** One call of a step helper: the step it returns, and every step it printed on the way to it, that one last. */
export interface Taken<T extends Step = Step> {
  step: T;
  passed: readonly Step[];
}

/** A line the engine says when a step's look did not come back, with the reason it gives, when it gives one. */
interface MissedLook {
  /** Where the engine says it. */
  where: string;
  shape: RegExp;
}

// The engine's own sentences, each matched whole. tests/unit/t-home-look-again.test.ts has the engine print each one
// (the plan-moved line in its build form), with git's words or no reason, and tests/unit/t-home-look-after-miss.test.ts
// meets, under a real time limit, the board's line and the time-limit words on the take offer and the builder's step,
// so a rewording there fails a case.
// The plan-moved line's look form and its own time-limit words are matched only against strings of the case's own.
const MISSED_LOOKS: readonly MissedLook[] = [
  // teamHomeClaims (aidlc-orchestrate.ts), the lead's board: no reason given.
  { where: "the lead's board", shape: /^.+ could not be reached just now, so the board may be behind: it shows what I last read from it\.$/ },
  // unitTakeLook (aidlc-orchestrate.ts), a take offer: the plan's repository.
  { where: "the take offer", shape: /^.+ could not be read just now \((?<why>.+)\), so what is ready to take in .+ may be behind\.$/ },
  // unitTakeLook, a take offer: the repositories of the plan's records.
  { where: "the take offer's records", shape: /^.+ could not be read just now \((?<why>.+)\), so who has taken what there may be behind\.$/ },
  // buildClaimNotes (aidlc-unit.ts), a builder's step; a way-on sentence may follow.
  { where: "the builder's step", shape: /^.+ could not be read just now \((?<why>.+)\), so news from (?:it|them) may be behind\./ },
  // routeNext (aidlc-orchestrate.ts), team work with no Home Location: no reason given.
  { where: "the shared repository", shape: /^The shared repository did not answer just now, so this shows the Units as this clone last saw them\.$/ },
  // planMovedLine (aidlc-unit.ts), a plan that moved where the look could not read it: at a look, and at a build.
  {
    where: "the plan's new place",
    shape:
      /^The plan of .+ moved to .+, which could not be read \((?<why>.+?)\)(?:\.|, so this build carries on from the copy here; no other Unit of it can be taken until it can be read\.) If you reach .+ by another address, tell me which\.$/,
  },
];

// The words refreshHomeClaims (aidlc-unit.ts) gives as the reason when the look passed its time limit.
export const TIMED_OUT = "it did not answer in time";

/**
 * Whether a reason counts as a look that did not come back. A line that gives no reason counts as it is; a line
 * whose reason is git's own words is a repository that answered with an error, and is left as it is.
 */
export function reasonCounts(why: string | undefined): boolean {
  return why === undefined || why === TIMED_OUT;
}

/** Which of the engine's sentences a line is, whatever its reason, or null. */
export function missedLookShape(line: string): string | null {
  return MISSED_LOOKS.find((missed) => missed.shape.test(line))?.where ?? null;
}

/** Where the engine said it, when a line says a look did not come back and its reason counts; null otherwise. */
export function countedMiss(line: string): string | null {
  for (const missed of MISSED_LOOKS) {
    const met = missed.shape.exec(line);
    if (met !== null && reasonCounts(met.groups?.why)) return missed.where;
  }
  return null;
}

const noticesOf = (step: Step): string[] =>
  Array.isArray(step.change_notices) ? (step.change_notices as unknown[]).filter((line): line is string => typeof line === "string") : [];

/** The first line, on any step a call printed, that says its look did not come back, with where; or null. */
export function missedLook(passed: readonly Step[]): { line: string; where: string } | null {
  for (const step of passed) {
    for (const line of noticesOf(step)) {
      const where = countedMiss(line);
      if (where !== null) return { line, where };
    }
  }
  return null;
}

/**
 * Whether a step with these args is taken once more: a bare step, or one with `--units` or `--lead-address`. A step
 * with the person's own words, a stage, a pick of theirs or a claim is taken as it is: a second step after a bare
 * /aidlc would not answer those words, or would jump, pick or claim twice.
 */
export function looksAgainOn(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--units") continue;
    if (args[i] === "--lead-address" && i + 1 < args.length) {
      i++;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Whether a step in this environment is taken once more: not in an unattended run, where the prompt's hook keeps no
 * message of the person (personHere in aidlc-record-human-turn.ts), so a bare /aidlc earns no look and a second step
 * would only drop the line that says why it is behind.
 */
export function looksAgainIn(env: NodeJS.ProcessEnv): boolean {
  return env.AIDLC_UNATTENDED !== "1";
}

// The four kinds of question taken once more, each asked again by the engine at the step after a bare /aidlc. The take
// offer, and the pick of a work to carry on that a fresh clone asks in its place when that look did not come back
// (routeNext's bare step with no work selected, intentPickPromptIfRecordsExist in aidlc-orchestrate.ts), are put again
// with what the next look brings; the take offer at a finished build is put once a chat, but its step's first look
// drops what it missed (buildTurnedDownNow). The sign-off and the amend question are held back only by an answer
// (engineAskAnswered), and the prompt's hook keeps a bare /aidlc as a command turn, never an answer. Every other
// question is taken as it is, the push question and the plan-change question among them.
const ASKED_AGAIN: ReadonlySet<unknown> = new Set(["unit-take", "intent-pick", "unit-signoff", "unit-amend"]);

/**
 * Whether a step is taken as it is for what it asks. A question is taken as it is: the person answers it rather than
 * type /aidlc over it, and one the engine puts once (once a chat, or once by its mark) a second step would not ask. The
 * four kinds in ASKED_AGAIN are taken once more. Every other question is taken as it is, the push question and the
 * plan-change question among them, so a look that did not come back on one of those can still fail its case.
 */
export function questionTakenAsItIs(step: Step): boolean {
  return step.kind === "ask" && !ASKED_AGAIN.has(step.ask_type);
}

/**
 * The second step, with the first step's once-said lines before its own, each once, and the note beside them. The
 * person heard those lines on the first screen, where the engine spent them (sayWithStepOnce). Never a line that says
 * a look did not come back, and never an offer: an offer the first step made from what it last read can be the stale
 * one.
 */
export function carried<T extends Step>(first: T, second: T): T {
  const heard = noticesOf(first).filter((line) => countedMiss(line) === null);
  if (heard.length === 0) return second;
  const lines = [...new Set([...heard, ...noticesOf(second)])];
  const note = carriedNote(first.change_notices_note, second.change_notices_note);
  return { ...second, change_notices: lines, ...(note === undefined ? {} : { change_notices_note: note }) };
}

// The note withAgentNotes (aidlc-directive.ts) writes beside the notices: CHANGE_NOTICES_NOTE, then the agent's own
// sentences for the lines. The second step's, with the first's own sentences after it when it lacks them.
function carriedNote(first: unknown, second: unknown): string | undefined {
  if (typeof first !== "string") return typeof second === "string" ? second : undefined;
  if (typeof second !== "string") return first;
  const own = first.startsWith(CHANGE_NOTICES_NOTE) ? first.slice(CHANGE_NOTICES_NOTE.length).trim() : "";
  return own === "" || second.includes(own) ? second : `${second} ${own}`;
}

/**
 * Waits into the next second of the clock, at most one second. A message of the person earns the look again only
 * when it is kept in a later second than the look that did not reach began (both are kept in whole seconds); a look
 * that failed at once can end in the second it began.
 */
export function intoTheNextSecond(): void {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) <= second) Bun.sleepSync(1000 - (Date.now() % 1000));
}

/** How the line a look once more leaves in the test's output begins, for a reader of the run to search for. */
export const LOOKED_AGAIN = "look-again: a step whose look did not come back was taken once more after the person's /aidlc";

const clip = (step: Step): string => JSON.stringify(step).slice(0, 1200);

/**
 * The step as it is when no step of its call says its look did not come back, when its args are not looked again,
 * or when it is a question taken as it is (questionTakenAsItIs); otherwise, after the next second of the clock, the
 * step `again` takes (the person's bare /aidlc, then the same step), once, with the first step's once-said lines
 * carried, and one line of the test's output that says so, so a run shows how often it happened. A second call whose
 * look did not come back either fails the case, naming `where` and both steps.
 */
export function lookedAgain<T extends Step>(first: Taken<T>, again: () => Taken<T>, args: readonly string[], where: string): T {
  const missed = missedLook(first.passed);
  if (missed === null || !looksAgainOn(args) || questionTakenAsItIs(first.step)) return first.step;
  intoTheNextSecond();
  const second = again();
  const still = missedLook(second.passed);
  if (still !== null) {
    throw new Error(
      `the team repository did not answer at two looks in a row, so this step cannot be checked on this machine ` +
        `(${missed.where}, then ${still.where}, in ${where}): first ${clip(first.step)}; second ${clip(second.step)}`,
    );
  }
  console.log(`${LOOKED_AGAIN} (${missed.where}, in ${where}): ${missed.line}`);
  return carried(first.step, second.step);
}
