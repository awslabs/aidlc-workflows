// covers: file:skills/aidlc/SKILL.md, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report, hook:aidlc-record-human-turn
//
// t-live-aidlc-answers-corpus: a sample of the answers corpus (tests/fixtures/aidlc-answers/corpus.json) driven through
// REAL agents on the shipped trees: Claude Code through the SDK, Codex through `codex exec`, Kiro CLI over ACP. The
// question is asked first by the real agent (a bare `/aidlc` at the fixture's state shows it, the record pick included;
// the routing question and the plan offer come from the typed line that produces them, so their fixture stops before
// that line: seedWait in tests/harness/live-gate-fuzz.ts), then the person replies: in chat (the box
// dismissed with "Chat about this", the reply as their next message), after `/aidlc`, or in the box. At re-entry and a
// jump the person's own line is the whole exchange.
// On demand, never in PR CI: AIDLC_ANSWERS_LIVE=1 opens it, and each harness keeps its own live gate
// (AIDLC_CODEX_EXEC_LIVE, AIDLC_KIRO_ACP_LIVE; Claude needs the `claude` binary). The nightly runs it too, in the
// Claude SDK family's Linux live job (GitHub Actions with AIDLC_CLAUDE_SDK_LIVE=1, where no switch of its own reaches
// it): Claude Code only, one item per question by the date rotation (rotateByGroup), and every miss reported, not
// failed, until NIGHTLY_MISSES_FAIL is true. A drive that throws, a run with no item, or a changed home still fails
// the file. Scratch projects and scratch homes
// (the SDK's ephemeral CLAUDE_CONFIG_DIR, the Codex driver's CODEX_HOME, checked before the first prompt); the real
// homes are hashed before and after, and a change in ~/.claude or ~/.codex fails the file.
//
// Pass, per item: the right choice is on the record (`expected.end.recorded`, read from the rows the choice wrote and
// never from the person's words) with the person's words beside it, the
// message record keeps their words, nothing is recorded from a non-answer, the person was asked only what the item
// allows (a question asked twice is a miss), and what the agent told them after their reply matches the meaning and
// the `says` rubric (a model judge, plain words, no engine terms). A report with a score per question and every miss
// with its transcript excerpt, and a summary for the nightly report, is written under AIDLC_ANSWERS_REPORT_DIR (default
// aidlc-answers-live in the run's log folder, AIDLC_TEST_LOG_DIR, else tests/logs).
//
// Sample: AIDLC_ANSWERS_SAMPLE = a comma list of item ids, or a number per question (default 2), seeded by
// AIDLC_ANSWERS_SEED (default 1), from the items with a fixture that wait for nothing and that a fresh chat can meet
// (liveReply).
// Harnesses: AIDLC_ANSWERS_HARNESSES (default claude,codex,kiro).
// The mechanics shared with the input corpus's live check live in tests/harness/live-corpus.ts; how an item is scored
// (judge) and the Claude drive (claudeAnswerDrive) are in tests/harness/aidlc-answers-corpus.ts.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_COMMAND_TIMEOUT_MS, LIVE_SETUP_TIMEOUT_MS, liveCaseTimeoutMs, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { execCodex, execCodexResume } from "../harness/exec-drive.ts";
import { AcpSession, driveKiroAcp } from "../harness/kiro-acp-drive.ts";
import { driveAidlc } from "../harness/sdk-drive.ts";
import {
  HOMES, PERSON_READS_RULE, ROTATION_START, drivesHome, homeDigest, inNightly, judgeShownQuestion, judgeText, liveGate, liveHarnesses, liveItem,
  liveProject, nightOf, rotateByGroup, sampleByGroup, writeLiveReport,
  type HomeDigest, type LiveHarness, type LiveOutcome, type Transcript,
} from "../harness/live-corpus.ts";
import { codexWords } from "../harness/aidlc-input-corpus.ts";
import {
  ANSWERS, ASKED_IN_CHAT, NO_FIXTURE, asksAllowed, claudeAnswerDrive, endReached, judge, liveReply, startOf, typedPrompt, waitsFor,
  type AnswersItem,
} from "../harness/aidlc-answers-corpus.ts";
import { openingLine, seedWait } from "../harness/live-gate-fuzz.ts";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(LIVE_SETUP_TIMEOUT_MS);

const NIGHTLY = inNightly();
// The nightly reports its misses until a month of them reads clean; true makes a miss fail it, as on demand.
const NIGHTLY_MISSES_FAIL = false;
const REPORT_ONLY = NIGHTLY && !NIGHTLY_MISSES_FAIL;
const NIGHT = nightOf(new Date());
const LIVE = process.env.AIDLC_ANSWERS_LIVE === "1" || NIGHTLY;
const HARNESSES: LiveHarness[] = NIGHTLY ? ["claude"] : liveHarnesses(process.env.AIDLC_ANSWERS_HARNESSES, "AIDLC_ANSWERS_HARNESSES");
const CASE_TIMEOUT_MS = liveCaseTimeoutMs(LIVE_COMMAND_TIMEOUT_MS);
// The run's log folder outlives the runner's checkout of this file; the nightly uploads it.
const REPORT_DIR = process.env.AIDLC_ANSWERS_REPORT_DIR ?? join(process.env.AIDLC_TEST_LOG_DIR ?? join(REPO_ROOT, "tests", "logs"), "aidlc-answers-live");
const gate = (harness: LiveHarness): string | null => liveGate(harness, LIVE, "set AIDLC_ANSWERS_LIVE=1 to drive the answers corpus through real agents (spends tokens)");

// Items a real agent can be driven through: a fixture exists, nothing is waited for, and the reply is one a person can
// give in a live chat (a dismissed box is the unit check's). Codex and Kiro CLI have no question box, so picker items
// stay with Claude Code; a `$aidlc` line is Codex's. A question asked in chat is met only by its `/aidlc` replies
// (ASKED_IN_CHAT says which, and why), and guard recovery not at all (liveReply).
function eligible(harness: LiveHarness): AnswersItem[] {
  return ANSWERS.filter((item) =>
    NO_FIXTURE[item.question] === undefined && waitsFor(item) === null && liveReply(item) &&
    !(item.via === "picker" && (item.picker?.answer === null || item.picker?.answer === "" || harness !== "claude")) &&
    !(item.via === "codex" && harness !== "codex"));
}
const sample = (harness: LiveHarness): AnswersItem[] => NIGHTLY
  ? rotateByGroup(eligible(harness), NIGHT, (item) => item.question)
  : sampleByGroup(eligible(harness), process.env.AIDLC_ANSWERS_SAMPLE ?? "2", process.env.AIDLC_ANSWERS_SEED, (item) => item.question);
const SAMPLE_LINE = NIGHTLY
  ? `Sample: the nightly's one item per question, night ${NIGHT} of the rotation from ${ROTATION_START} (${new Date().toISOString().slice(0, 10)}).`
  : `Sample: ${process.env.AIDLC_ANSWERS_SAMPLE ?? "2"} per question, seed ${process.env.AIDLC_ANSWERS_SEED ?? "1"}.`;

const before = new Map<string, HomeDigest>();
const outcomes: LiveOutcome<AnswersItem>[] = [];

// The agent's first turn must show the item's question: when it showed another question, or none, the reply answers
// nothing this item judges, and the line says what was shown instead. A model reads what was shown (the box and its
// options where there was one), as a person would; a judge that gives no verdict leaves the item to be judged.
// The choice the corpus names most often for a question: the most stable wording the agent shows.
const USUAL_CHOICE = new Map<string, string>();
for (const question of [...new Set(ANSWERS.map((i) => i.question))]) {
  const counts = new Map<string, number>();
  for (const item of ANSWERS) if (item.question === question && item.expected.end.recorded !== "none") counts.set(item.expected.end.recorded, (counts.get(item.expected.end.recorded) ?? 0) + 1);
  const usual = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (usual !== undefined) USUAL_CHOICE.set(question, usual);
}
function showsQuestion(item: AnswersItem, firstText: string): string | null {
  const want = item.expected.end.recorded;
  if (want === "none") return null;
  const usual = USUAL_CHOICE.get(item.question) ?? want;
  const what = `the ${item.question.replace(/-/g, " ")} question, whose choices include ${JSON.stringify(want)}${usual === want ? "" : ` or ${JSON.stringify(usual)}`}`;
  const verdict = judgeShownQuestion(what, firstText, judgeDir);
  if ("failure" in verdict || verdict.shown) return null;
  return `setup: the agent did not show the ${item.question} question (${verdict.reason}); it said: ${JSON.stringify(firstText.trim().slice(-300))}`;
}

/** What the person says first so the agent shows the question: a bare /aidlc re-enters the open work and shows the
 * question open there; the routing question and the plan offer are the engine's reply to a typed line, which opens
 * them (openingLine); null where the item's own line is the whole exchange. */
const FIRST_PROMPT: Partial<Record<AnswersItem["question"], string | null>> = {
  "resume-reentry": null,
  "jump-target": null,
  ...Object.fromEntries([...ASKED_IN_CHAT].map((question) => [question, null])),
};
function firstPrompt(item: AnswersItem, harness: LiveHarness): string | null {
  const line = openingLine(item.question) ?? (item.question in FIRST_PROMPT ? FIRST_PROMPT[item.question] ?? null : "/aidlc");
  return line === null ? null : harness === "codex" ? line.replace(/^\/aidlc/, "$aidlc") : line;
}

// Each driver's person-turn ledger refuses a drive whose decisions no turn of the person backs (a reply or a box
// submission backs one decision per question it answered: one reply that approves every plan of a group writes one row
// per plan). That is the drive's accounting, reported as such; the item is not judged.
const ledgerRefusal = (e: unknown): e is Error => e instanceof Error && /recorded \d+ decision\(s\) as the person's/.test(e.message);

const REAL_CODEX_HOME = join(homedir(), ".codex");
let judgeDir = "";
async function drive(harness: LiveHarness, item: AnswersItem): Promise<LiveOutcome<AnswersItem>> {
  // Codex has no /aidlc skill: the same line is typed as `$aidlc` there, as the input corpus's live check does.
  const typed = harness === "codex" ? typedPrompt(item).replace(/^\/aidlc/, "$aidlc") : typedPrompt(item);
  const first = firstPrompt(item, harness);
  const { proj, home, cleanup } = liveProject(harness);
  const driveFailures: string[] = [];
  // What the person said as the record keeps it: the typed line, or for a picker reply the label the box offered.
  let said = typed;
  let firstText = "";
  try {
    await seedWait(proj, item.question);
    const start = startOf(proj);
    // Where the person's reply starts in the audit; with no first line, their line is the reply.
    let replyFrom: number | null = first === null ? start.events : null;
    const replying = () => {
      replyFrom ??= readAuditShardEvents(proj).length;
    };
    let transcript: Transcript;
    if (harness === "claude") {
      const claude = claudeAnswerDrive(item, { first, typed, replying, reached: () => endReached(item, proj, start, replyFrom) });
      const r = await driveAidlc(first ?? typed, { ...claude.options, projectDir: proj, timeoutMs: remainingOperationTimeoutMs(CASE_TIMEOUT_MS) });
      const read = claude.read(r);
      ({ firstText, transcript, said } = read);
      driveFailures.push(...read.driveFailures);
    } else if (harness === "codex") {
      // Scratch home only: the drive's CODEX_HOME must not be the person's.
      if (home === undefined || home === REAL_CODEX_HOME) throw new Error(`the Codex drive has no scratch home (${home ?? "none"})`);
      if (first !== null) firstText = codexWords(execCodex(proj, home, first).out);
      replying();
      const r = first === null ? execCodex(proj, home, typed) : execCodexResume(proj, home, typed);
      transcript = { tools: [], text: codexWords(r.out), asks: null, raw: r.out };
    } else {
      // One live ACP session for both turns: the agent shows the question, then reads the person's reply in the same chat.
      const session = new AcpSession(proj, "aidlc", true);
      try {
        if (first !== null) firstText = (await driveKiroAcp({ projectDir: proj, prompt: first, session, keepAlive: true, timeoutMs: remainingOperationTimeoutMs(CASE_TIMEOUT_MS) })).assistantText;
        replying();
        const r = await driveKiroAcp({ projectDir: proj, prompt: typed, session, keepAlive: true, timeoutMs: remainingOperationTimeoutMs(CASE_TIMEOUT_MS) });
        transcript = { tools: r.toolCalls.map((t) => `${t.title ?? ""} ${JSON.stringify(t).slice(0, 300)}`), text: r.assistantText, asks: null };
      } finally {
        session.close();
      }
    }
    // The questions put to the person: the boxes the driver saw, and the questions the judge reads in the prose (the
    // only kind on Codex and Kiro CLI, and what Claude's agent asks when it does not open a box).
    const words = await judgeText({ typed: said, meaning: item.meaning, asksAllowed: asksAllowed(item), says: item.expected.end.says, engineWords: PERSON_READS_RULE }, transcript.text, judgeDir);
    if (words.asked !== null) transcript.asks = Math.max(transcript.asks ?? 0, words.asked);
    const { failures, endSummary } = judge(item, proj, said, transcript, start, replyFrom);
    if (words.failure !== null) failures.push(words.failure);
    const setup = first === null ? null : showsQuestion(item, firstText);
    // A reply to a question the agent never showed judges nothing about the reply: the setup line stands alone.
    return { item, harness, prompt: said, failures: setup !== null ? [setup, ...driveFailures] : [...driveFailures, ...failures], endSummary, transcript: { ...transcript, text: `[shown first]\n${firstText}\n[after the reply]\n${transcript.text}` } };
  } catch (e) {
    if (ledgerRefusal(e)) {
      return { item, harness, prompt: said, failures: [`drive: ${e.message.replace(/\s+/g, " ").trim()}`], endSummary: "drive aborted by its ledger", transcript: { tools: [], text: firstText, asks: null } };
    }
    throw e;
  } finally {
    cleanup();
  }
}

beforeAll(() => {
  for (const home of HOMES) before.set(home, homeDigest(home));
  judgeDir = mkdtempSync(join(tmpdir(), "aidlc-answers-judge-"));
  mkdirSync(join(judgeDir, "config"), { recursive: true });
});
afterAll(() => {
  const summaries = writeLiveReport({
    dir: REPORT_DIR, title: "Live answers corpus", outcomes, groupName: "question", group: (o) => o.item.question,
    recordMeans: "wrong or missing record: the choice recorded, the person's words beside it, a setting, the typed line", label: (o) => `${o.item.question} ${o.item.via}`,
    sampleLine: SAMPLE_LINE, reportOnly: REPORT_ONLY,
    homes: before, drives: (home) => drivesHome(home, HARNESSES),
  });
  for (const s of summaries) {
    console.log(`Answers corpus, ${s.harness}: ${s.passed} of ${s.items} passed; misses: setup ${s.misses.setup}, record ${s.misses.record}, question ${s.misses.question}, words ${s.misses.words}. ${s.sample} Report: ${REPORT_DIR}`);
  }
  if (judgeDir) rmSync(judgeDir, { recursive: true, force: true });
  if (!LIVE) return;
  // The judge's own claude -p runs under its own config dir, so ~/.claude is owed unchanged on every run; a driven
  // Codex home too. Kiro CLI writes its own session data under ~/.kiro while it runs, so that home is reported, not asserted.
  for (const home of HOMES.filter((h) => !h.endsWith(".kiro") && drivesHome(h, HARNESSES))) {
    const was = before.get(home);
    if (was) expect(homeDigest(home).digest, `${home} changed during the live run`).toBe(was.digest);
  }
});

for (const harness of HARNESSES) {
  const reason = gate(harness);
  describe(`${harness}: the answers corpus through a real agent`, () => {
    if (reason !== null) {
      test.skip(`skipped: ${reason}`, () => {});
      return;
    }
    for (const item of sample(harness)) {
      test(`${item.id} ${item.question} ${item.via} ${JSON.stringify(item.input)}`, async () => {
        const { outcome, owed } = await liveItem(() => drive(harness, item), outcomes, REPORT_ONLY);
        expect(owed, `${item.meaning}\n${outcome.transcript.text.slice(-800)}`).toEqual([]);
      }, CASE_TIMEOUT_MS);
    }
  });
}
