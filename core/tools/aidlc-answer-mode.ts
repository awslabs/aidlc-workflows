// aidlc-lib.ts re-exports the names it exported before, so its callers are
// unchanged, and it loads this module at start: nothing here may import
// aidlc-lib.ts.
import { basename } from "node:path";
import { gitUserName } from "./aidlc-git-name.ts";
import {
  auditBlockField,
  type AuditShardEvent,
  auditShardName,
  DECISION_PAIRING_EVENTS,
  getField,
  listIntents,
  listSpaces,
  nextOpenDecision,
  QUESTION_KIND_FIELD,
  readAuditShardEvents,
  readStateFile,
} from "./aidlc-record-core.ts";
import { optionsList } from "./aidlc-reply-reader.ts";

// Where a stage's open questions are read from: its start, or for a stage
// being revised its latest Request Changes, so a question the person moved past
// with their reply at the gate is not taken up again.
export function stageQuestionBoundary(box: string | undefined): "STAGE_STARTED" | "GATE_REJECTED" {
  return box === "revising" ? "GATE_REJECTED" : "STAGE_STARTED";
}

export function isBuildFailureDecision(block: string): boolean {
  if (auditBlockField(block, "Stage") !== "build-and-test") return false;
  const kind = auditBlockField(block, QUESTION_KIND_FIELD);
  if (kind !== null) return kind === "build-failure";
  // Decisions from older installs carry the offered options without a question kind.
  const offered = optionsList(auditBlockField(block, "Options"));
  return offered.includes("Accept failure") && offered.includes("Abort");
}

// --- Answer mode (stage-protocol.md section 3, Step 2) ---
//
// How the person answers a stage's questions: Guide me, I'll edit the file, or
// Chat. The first stage with questions asks; later stages in the same piece of
// work reuse the person's choice and say so in one line. The person changes it
// by saying so, and the agent records the new choice the same way. A fourth
// way, "Use your recommendations", is never offered: the agent records it when
// the person's own words leave the questions to it for the later stages too,
// and from then on it chooses the recommended answers until they say otherwise.
export type AnswerModeChoice = "guide" | "file" | "chat" | "recommended";
/** The STAGE_STARTED field recording the mode a stage starts with. */
export const ANSWER_MODE_FIELD = "Answer Mode";
/** The Question Kind value for the mode question, written by the command the step note hands the agent. */
export const ANSWER_MODE_QUESTION_KIND = "answer-mode";
export const ANSWER_MODE_LABELS: Record<AnswerModeChoice, string> = {
  guide: "Guide me",
  file: "I'll edit the file",
  chat: "Chat",
  recommended: "Use your recommendations",
};
// The ways the mode question offers, in its order; a numbered reply names one of these.
export const OFFERED_ANSWER_MODES = ["guide", "file", "chat"] as const;

/**
 * True when a DECISION_RECORDED block is the mode question: its Question Kind
 * says so (the engine's own command writes it). A row recorded before that
 * field existed is the mode question when it offers exactly the three ways to
 * answer. Its wording never decides: a stage's own question may start the
 * same way ("How would you like to answer support tickets?").
 */
export function isAnswerModeDecision(block: string): boolean {
  if (auditBlockField(block, "Checkpoint") !== null) return false;
  const kind = auditBlockField(block, QUESTION_KIND_FIELD);
  if (kind !== null) return kind === ANSWER_MODE_QUESTION_KIND;
  const plain = (text: string) => text.trim().replace(/\u2019/g, "'").toLowerCase();
  const offered = optionsList(auditBlockField(block, "Options")).map(plain).filter((option) => option !== "");
  const labels = OFFERED_ANSWER_MODES.map((mode) => plain(ANSWER_MODE_LABELS[mode]));
  return offered.length === labels.length && labels.every((label) => offered.includes(label));
}
const ANSWER_MODE_OTHERS: Record<AnswerModeChoice, string> = {
  guide: "edit the file or chat",
  file: "be guided through them here or chat",
  chat: "be guided through them here or edit the file",
  recommended: "answer them yourself",
};

/**
 * The mode a recorded answer to the mode question names: the option label the
 * agent recorded, or its option number. The agent reads what the person meant
 * and records the label; this reads only that exact label or number, so it
 * never judges the person's own words. Anything else names no mode.
 */
export function answerModeFromReply(details: string | null | undefined): AnswerModeChoice | null {
  if (!details) return null;
  const text = details
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\u2019/g, "'")
    .trim()
    .toLowerCase();
  const numbered = /^([123])(?:\s*[.):]\s*(.*))?$/.exec(text);
  const label = numbered ? (numbered[2] ?? "").trim() : text;
  const byLabel = (Object.keys(ANSWER_MODE_LABELS) as AnswerModeChoice[])
    .find((mode) => ANSWER_MODE_LABELS[mode].toLowerCase() === label);
  if (numbered) {
    const byNumber = OFFERED_ANSWER_MODES[Number(numbered[1]) - 1];
    return label === "" || byLabel === byNumber ? byNumber : null;
  }
  return byLabel ?? null;
}

export interface RecordedAnswerMode {
  mode: AnswerModeChoice;
  stage: string;
  timestamp: string;
  /** The audit shard (the clone) the answer is in. */
  shard?: string;
  /** Who works in that clone, by the newest Git Name its rows recorded, when one did. */
  by?: string;
  /** The message the answer was recorded on, and the person's words it kept, when it has them. */
  message?: string;
  reply?: string;
}

/**
 * The person's latest answer to the mode question in this piece of work's main
 * workflow: a QUESTION_ANSWERED that closes an open DECISION_RECORDED whose
 * Decision is the mode question (the same pairing hasPendingDecision reads), or
 * the exact "Use your recommendations" label recorded on instruction with no
 * question open. Isolated `--single` rows never count. Null when none names a
 * mode.
 */
export function latestRecordedAnswerMode(
  projectDir: string,
  intent?: string,
  space?: string,
): RecordedAnswerMode | null {
  return recordedAnswerModes(projectDir, intent, space).at(-1) ?? null;
}

// The key of a question's scope for the way of answering: its stage and Unit.
const wayScope = (stage: string, unit: string | undefined): string => `${stage}\u0000${unit ?? ""}`;

// The rows the way of answering is read from, in order, the isolated --single
// ones apart (`walked`), with the question left open in each stage and Unit
// after them, and each row read as an answer of the way, with the way it names.
function wayRows(projectDir: string, intent?: string, space?: string): {
  rows: AuditShardEvent[];
  walked: AuditShardEvent[];
  found: RecordedAnswerMode[];
  open: Map<string, string | null>;
  ways: Map<AuditShardEvent, AnswerModeChoice>;
} {
  let rows: AuditShardEvent[];
  try {
    rows = readAuditShardEvents(projectDir, intent, space);
  } catch {
    return { rows: [], walked: [], found: [], open: new Map(), ways: new Map() };
  }
  const events = rows
    .filter((row) => DECISION_PAIRING_EVENTS.has(row.event))
    .filter((row) => !(auditBlockField(row.block, "Workflow") ?? "").startsWith("single-stage:"))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      if (a.shardIndex !== b.shardIndex) return a.shardIndex - b.shardIndex;
      return a.pos - b.pos;
    });
  const open = new Map<string, string | null>();
  const found: RecordedAnswerMode[] = [];
  const ways = new Map<AuditShardEvent, AnswerModeChoice>();
  for (const row of events) {
    const stage = auditBlockField(row.block, "Stage");
    if (stage === null) continue;
    const key = wayScope(stage, auditBlockField(row.block, "Unit") ?? undefined);
    const before = open.get(key) ?? null;
    const after = nextOpenDecision(before, row.event, row.block);
    // The mode question's answer, or the exact "Use your recommendations" label
    // recorded on instruction with no question open (the one command the
    // hand-off gives; only that path writes an Answer Source).
    const unasked = before === null && row.event === "QUESTION_ANSWERED" &&
      auditBlockField(row.block, "Answer Source") !== null &&
      answerModeFromReply(auditBlockField(row.block, "Details")) === "recommended";
    if (
      unasked ||
      (before !== null && after === null && row.event === "QUESTION_ANSWERED" && isAnswerModeDecision(before))
    ) {
      const mode = answerModeFromReply(auditBlockField(row.block, "Details"));
      const message = auditBlockField(row.block, "Message Id") ?? undefined;
      const reply = auditBlockField(row.block, "Person Reply") ?? undefined;
      if (mode !== null) {
        found.push({ mode, stage, timestamp: row.timestamp, shard: row.shard, message, reply });
        ways.set(row, mode);
      }
    }
    open.set(key, after);
  }
  return { rows, walked: events, found, open, ways };
}

// Every answer to the mode question that names a mode, in the order the walk
// meets them, the latest last, each with who works in its clone.
function recordedAnswerModes(projectDir: string, intent?: string, space?: string): RecordedAnswerMode[] {
  const { rows, found } = wayRows(projectDir, intent, space);
  // An answer row carries no name: the clone's newest named row says who works there.
  return found.map((answer) => {
    const named = rows.findLast((row) => row.shard === answer.shard && auditBlockField(row.block, "Git Name"));
    const by = named === undefined ? null : auditBlockField(named.block, "Git Name");
    return by === null ? answer : { ...answer, by };
  });
}

/**
 * The question open for `stage` and `unit` in the scope the way of answering is
 * read in (the isolated --single rows apart), or null when none is. handleAnswer
 * judges the "Use your recommendations" label on it, so its refusals and
 * recordedAnswerModes' reading cannot disagree.
 */
export function questionOpenForWay(projectDir: string, stage: string, unit?: string): string | null {
  return wayRows(projectDir).open.get(wayScope(stage, unit)) ?? null;
}

export interface StageAnswerMode {
  /** The mode this stage uses without asking; null when it asks. */
  mode: AnswerModeChoice | null;
  /** True when this stage presents the mode question before its questions. */
  ask: boolean;
  /** The stage whose recorded answer is reused, when the mode came from one. */
  reused_from: string | null;
  /** The one line the conductor shows the person about the mode. */
  notice: string;
}

/**
 * The answer mode one stage runs with. `projectDir` null skips the recorded
 * choice (a piece of work being created, or an isolated run, has none).
 */
export function resolveStageAnswerMode(
  projectDir: string | null,
  options: { intent?: string; space?: string } = {},
): StageAnswerMode {
  return stageAnswerMode(projectDir, options).mode;
}

function stageAnswerMode(
  projectDir: string | null,
  options: { intent?: string; space?: string },
): { mode: StageAnswerMode; recorded: RecordedAnswerMode | null } {
  const found = projectDir === null ? [] : recordedAnswerModes(projectDir, options.intent, options.space);
  let recorded = found.at(-1) ?? null;
  // "Use your recommendations" answers a person's questions on their own words
  // only: their own newest choice of it holds whatever a teammate recorded
  // since, and a teammate's never answers for them (their own choice is reused
  // instead, or the stage asks). Their own is their clone's record, or one
  // whose rows carry their Git Name.
  if (projectDir !== null && found.some((answer) => answer.mode === "recommended")) {
    let me: string | null | undefined;
    const myName = (): string | null => {
      if (me === undefined) me = gitUserName(projectDir);
      return me;
    };
    const theirs = (answer: RecordedAnswerMode): boolean =>
      (answer.shard !== undefined && basename(answer.shard) === auditShardName(projectDir)) ||
      (answer.by !== undefined && answer.by === myName());
    const own = found.filter(theirs).at(-1) ?? null;
    if (own?.mode === "recommended") recorded = own;
    else if (recorded?.mode === "recommended" && !theirs(recorded)) recorded = own;
  }
  // A Unit's build with no answer yet takes this person's newest answer on
  // their other builds of the same lead's work (answered in this clone, its own
  // audit shard), since they were told later stages keep it; a teammate's
  // choice is never theirs.
  if (recorded === null && projectDir !== null) {
    try {
      const own = readStateFile(projectDir, options.intent, options.space);
      const home = getField(own, "Home Work")?.trim();
      if (getField(own, "Unit Build") !== null && home) {
        const shard = auditShardName(projectDir);
        for (const { name: space } of listSpaces(projectDir)) {
          for (const entry of listIntents(projectDir, space)) {
            if (!entry.dirName) continue;
            const other = readStateFile(projectDir, entry.dirName, space);
            if (getField(other, "Unit Build") === null || getField(other, "Home Work")?.trim() !== home) continue;
            const theirs = latestRecordedAnswerMode(projectDir, entry.dirName, space);
            if (theirs?.shard === undefined || basename(theirs.shard) !== shard) continue;
            if (recorded === null || theirs.timestamp > recorded.timestamp) recorded = theirs;
          }
        }
      }
    } catch {
      // Unreadable: the stage asks, as before.
    }
  }
  if (recorded !== null) {
    // A Unit's build (its Unit Build field) carried on from someone else: the
    // answer is another clone's (as buildLastWorked reads a build's last hand)
    // and the one who works there is not this person, so the choice is theirs.
    const carriedOn = (): boolean => {
      try {
        if (projectDir === null || getField(readStateFile(projectDir), "Unit Build") === null) return false;
      } catch {
        return false;
      }
      if (recorded.shard === undefined || basename(recorded.shard) === auditShardName(projectDir)) return false;
      const me = gitUserName(projectDir);
      return me !== null && me !== recorded.by;
    };
    if (recorded.mode === "recommended") {
      return { mode: { mode: recorded.mode, ask: false, reused_from: recorded.stage, notice: CHOOSE_FOR_ME_STAGE_LINE }, recorded };
    }
    const chose = recorded.by !== undefined && carriedOn()
      ? `Answering the way ${recorded.by} chose for this build`
      : "Answering the way you chose earlier";
    return {
      mode: {
        mode: recorded.mode,
        ask: false,
        reused_from: recorded.stage,
        notice: `${chose}: ${ANSWER_MODE_LABELS[recorded.mode]}. ` +
          `Say if you'd rather ${ANSWER_MODE_OTHERS[recorded.mode]}.`,
      },
      recorded,
    };
  }
  return {
    mode: {
      mode: null,
      ask: true,
      reused_from: null,
      notice: "Later stages will use this way too. Say any time if you'd rather switch.",
    },
    recorded: null,
  };
}

/**
 * The person's "Use your recommendations", when this stage runs with it: the
 * message it was recorded on and the words that message kept, read from the
 * mode answer's own row, so it stands whether or not the message record is
 * still kept and however many decisions came since. Null for any other way, for
 * a "Use your recommendations" that names no message, and for an isolated run
 * (`projectDir` null).
 */
export function recommendedAnswerSetting(
  projectDir: string | null,
  options: { intent?: string; space?: string } = {},
): { message: string; reply: string | null } | null {
  const { recorded } = stageAnswerMode(projectDir, options);
  return recorded?.mode === "recommended" && recorded.message !== undefined
    ? { message: recorded.message, reply: recorded.reply ?? null }
    : null;
}

/**
 * The answers of `stage` (its Unit's) recorded on `message`, read from the walk
 * of the way: how many the agent chose (an Answer Source, no checkpoint, an
 * answer of the way apart), and whether "Use your recommendations" itself is
 * among them. The first answer it chooses on a way recorded at the mode
 * question is where the line it owes the person has its count and picks.
 */
export function choicesOnTheWay(
  projectDir: string,
  stage: string,
  unit: string | undefined,
  message: string,
): { chosen: number; wayHere: boolean } {
  const { walked, ways } = wayRows(projectDir);
  const here = walked.filter((row) => row.event === "QUESTION_ANSWERED" &&
    auditBlockField(row.block, "Stage") === stage && (auditBlockField(row.block, "Unit") ?? undefined) === unit &&
    auditBlockField(row.block, "Message Id") === message);
  return {
    chosen: here.filter((row) => !ways.has(row) && auditBlockField(row.block, "Answer Source") !== null &&
      auditBlockField(row.block, "Checkpoint") === null).length,
    wayHere: here.some((row) => ways.get(row) === "recommended"),
  };
}

// What the agent says when it chooses for the person: where "Use your
// recommendations" is recorded (the first line), and at each later stage (when
// it asked none of the questions itself, or some). The parts in angle brackets
// are the agent's.
export const CHOOSE_FOR_ME_FIRST_LINE = "You left <Stage>'s <N> questions to me, so I chose the recommended answers: " +
  "<question: choice; ...>. I'll do the same at the later stages and tell you what I picked each time. Say if you " +
  "want any of them changed, or if you'd rather answer the later ones yourself.";
export const CHOOSE_FOR_ME_STAGE_LINE = "As you asked, I chose the recommended answers for <Stage>'s <N> questions: " +
  "<question: choice; ...>. Say if you want any of them changed, or if you'd rather answer them yourself.";
export const CHOOSE_FOR_ME_SOME_LINE = "As you asked, I chose the recommended answers for <N> of <Stage>'s " +
  "questions: <question: choice; ...>. Say if you want any of them changed, or if you'd rather answer them yourself.";
// AI-DLC's own line where the agent chose a stage's answers on "Use your
// recommendations": said with the next step, with no picks and only the stage's
// name filled, so the person hears it whether or not the agent says its own.
// Where it is carried, the agent says only its picks (CHOOSE_FOR_ME_PICKS_LINE),
// so the person does not read the same sentence twice.
export const CHOOSE_FOR_ME_PICKS_LINE = "I picked: <question: choice; ...>.";
const CHOSEN_FOR_YOU_TAIL = " questions to me, so I chose the recommended answers, and I'll do the same at the " +
  "later stages. Say if you'd rather answer them yourself.";
export const chosenForYouLine = (stage: string): string => `You left the ${stage}${CHOSEN_FOR_YOU_TAIL}`;
export const isChosenForYouLine = (line: string): boolean =>
  line.startsWith("You left the ") && line.endsWith(CHOSEN_FOR_YOU_TAIL);

/**
 * The one command that records "Use your recommendations" for the work at
 * `stage`, on the message whose words asked for it: the label on instruction
 * with --later-stages, with no question open, records the way by itself.
 * `invoke` builds a `log` subcommand's line.
 */
export function chooseForMeCommands(
  invoke: (subcommand: string) => string,
  stage: string,
  message: string,
  unit?: string,
): { answer: string } {
  const scope = unit === undefined ? "" : ` --unit ${unit}`;
  return {
    answer: `${invoke("answer")} --stage ${stage} --details '${ANSWER_MODE_LABELS.recommended}' --later-stages ` +
      `--on-instruction --message ${message}${scope}`,
  };
}

/**
 * STAGE_STARTED fields recording a reused answer mode, e.g.
 * `Answer Mode: guide (reused from requirements-analysis)`, so the audit shows
 * how a stage that asked no mode question was answered. Empty when the stage
 * asks (its own question and answer are the record) and on any read error.
 */
export function answerModeStageStartedFields(
  projectDir: string | null,
  options: { intent?: string; space?: string } = {},
): Record<string, string> {
  try {
    const mode = resolveStageAnswerMode(projectDir, options);
    return mode.mode !== null && mode.reused_from !== null
      ? { [ANSWER_MODE_FIELD]: `${mode.mode} (reused from ${mode.reused_from})` }
      : {};
  } catch {
    return {};
  }
}
