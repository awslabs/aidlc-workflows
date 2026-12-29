// covers: subcommand:aidlc-orchestrate:report, subcommand:aidlc-orchestrate:next
//
// A stage approval used to arrive with nothing above it ("Reverse Engineering
// complete. How would you like to proceed?"), and "What did you find?" typed at
// the gate got the same bare question back. The engine's gate line now names
// what the stage produced, from the files on disk (a questions file with how
// many questions it holds, and how many are still blank, that all are answered,
// or that the agent answered them with nobody asked), so the person sees it even when the
// agent skipped its summary; and the step for words typed at the gate tells the
// agent to answer a question about the output first, then ask again.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, FIXTURES_DIR, runOrchestrateNext, seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { env, exec, LOG, say, SECOND_SESSION, SESSION, unaskedStage, type UnaskedStage } from "../harness/aidlc-input-corpus.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { nobodyWasAsked } from "../../dist/claude/.claude/tools/aidlc-questions.ts";
import { artifactFilename, findStageBySlug, writeSessionPidEntry } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STAGE = "requirements-analysis";
const QUESTIONS = `${STAGE}-questions.md`;

function question(n: number, answer: string): string {
  return `## Q${n}: Question ${n}?\n\nA) One\nB) Two\nX) Other (please specify)\n\n[Answer]: ${answer}\n\n`;
}

// A bugfix at Requirements Analysis with the stage's own files written.
function project(files: Record<string, string>): string {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  writeFileSync(seededStateFile(proj), readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8"), "utf-8");
  const dir = join(seededRecordDir(proj), "inception", STAGE);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "utf-8");
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE }, proj);
  return proj;
}

// `chat` is the chat the engine acts for, as a host that names it does.
const chatEnv = (chat?: string): Record<string, string> => chat === undefined ? {} : { AIDLC_SESSION_OVERRIDE: chat };

function report(proj: string, args: string[], chat?: string) {
  const result = spawnSync(process.execPath, [ORCH, "report", "--stage", STAGE, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
    env: { ...process.env, AIDLC_SKIP_REVIEWER_GATE_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1", ...chatEnv(chat) },
  });
  const line = (result.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return JSON.parse(line) as { kind: string; narration?: string; message?: string };
}

function next(proj: string, args: string[] = [], chat?: string) {
  const result = runOrchestrateNext(ORCH, proj, args, {
    env: { ...process.env, AIDLC_SKIP_REVIEWER_GATE_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1", ...chatEnv(chat) },
  });
  expect(result.directive, result.stderr).not.toBeNull();
  return result.directive as { kind: string; gate_only?: boolean; narration?: string; message?: string };
}

const FOLDER = /, in aidlc\/spaces\/default\/intents\/[^/]+\/inception\/requirements-analysis\/\.$/;
// The produced sentence is the narration's first line; a check that still fails
// on an output follows on its own line (t-gate-names-failed-checks pins those).
const produced = (narration: string | undefined): string => String(narration ?? "").split("\n")[0];

describe("t-gate-names-what-it-produced: the gate line names what the stage produced", () => {
  test("the awaiting-approval reply lists the files, with the questions file's count", () => {
    const proj = project({
      "requirements.md": "# Requirements\n\n## FR-1\nList notes.\n",
      [QUESTIONS]: `# Questions\n\n${question(1, "A")}${question(2, "B")}${question(3, "")}`,
    });
    const reply = report(proj, ["--result", "awaiting-approval"]);
    expect(reply.kind).toBe("print");
    expect(reply.narration).toStartWith(
      "Requirements Analysis is ready for your review. It produced requirements.md and " +
        "requirements-analysis-questions.md (3 questions, 1 still blank), in ",
    );
    expect(produced(reply.narration)).toMatch(FOLDER);
  });

  test("no question blank and no message on record reads as all answered, and a file the stage did not write is left out", () => {
    const proj = project({ [QUESTIONS]: `# Questions\n\n${question(1, "A")}${question(2, "B")}` });
    const reply = report(proj, ["--result", "awaiting-approval"]);
    expect(reply.narration).toStartWith(
      "Requirements Analysis is ready for your review. It produced requirements-analysis-questions.md " +
        "(2 questions, all answered), in ",
    );
  });

  test("with none of its files on disk the line still says where they would be", () => {
    const proj = project({});
    const reply = report(proj, ["--result", "awaiting-approval"]);
    expect(reply.narration).toStartWith("Requirements Analysis is ready for your review. Its output goes in ");
    expect(produced(reply.narration)).toMatch(/inception\/requirements-analysis\/\.$/);
  });

  // A brownfield workspace with two sibling repos: Reverse Engineering writes
  // every document once per repo, under the space's codekb folder. The line
  // names the repos and how many files each holds, in one line whatever their
  // number (#2874: 190 repos named 1,710 files); a single-folder stage keeps
  // reading as before.
  test("a stage that writes per repo names the repos, not every file", () => {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    writeFileSync(seededStateFile(proj), readFileSync(join(FIXTURES_DIR, "state-brownfield-init-done.md"), "utf-8"), "utf-8");
    const registry = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
    rows[0].repos = ["repo-a", "repo-b"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`, "utf-8");
    const produces = findStageBySlug("reverse-engineering")?.produces ?? [];
    expect(produces.length).toBeGreaterThan(1);
    for (const repo of ["repo-a", "repo-b"]) {
      const dir = join(proj, "aidlc", "spaces", "default", "codekb", repo);
      mkdirSync(dir, { recursive: true });
      for (const name of produces) writeFileSync(join(dir, artifactFilename(name)), `# ${repo} ${name}\n`, "utf-8");
    }
    appendAuditEntry("STAGE_STARTED", { Stage: "reverse-engineering" }, proj);
    const result = spawnSync(process.execPath, [ORCH, "report", "--stage", "reverse-engineering", "--result", "awaiting-approval", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
      env: {
        ...process.env, AIDLC_SKIP_REVIEWER_GATE_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
        AIDLC_DISABLE_ENSEMBLE_EVIDENCE: "1",
      },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const reply = JSON.parse((result.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "{}") as { narration?: string };
    const line = reply.narration ?? "";
    expect(line).toBe(
      "Reverse Engineering is ready for your review. It produced the code knowledge base of repo-a and repo-b, " +
        `${produces.length} files each, in aidlc/spaces/default/codekb/, one folder per repository.`,
    );
  });

  test("a second next at the open gate says the same line, and words at the gate get an answer-first step", () => {
    const proj = project({
      "requirements.md": "# Requirements\n",
      [QUESTIONS]: `# Questions\n\n${question(1, "A")}`,
    });
    report(proj, ["--result", "awaiting-approval"]);
    const again = next(proj);
    expect(again.kind, JSON.stringify(again)).toBe("run-stage");
    expect(again.gate_only).toBe(true);
    expect(again.narration).toStartWith(
      "Requirements Analysis is ready for your review. It produced requirements.md and " +
        "requirements-analysis-questions.md (1 question, all answered), in ",
    );
    const words = next(proj, ["What did you find? I haven't seen a summary yet."]);
    expect(words.kind).toBe("print");
    expect(words.message).toContain(
      "If it asks about what the stage found or produced, answer it from the files in ",
    );
    expect(words.message).toContain("then ask the approval question again");
    // The answer-first branch comes before the new-work branch, which is the
    // one the agent used to take for a question about the output.
    expect(words.message!.indexOf("answer it from the files")).toBeLessThan(words.message!.indexOf("something else"));
  });
});

// What the line says of the questions file, from the file and the record: how many questions, how many are still blank or
// that all are answered, and that the agent answered them with nobody asked, said only when the record shows every part of
// that. Without it "all answered" means that every answer is filled in: a filled line does not tell who filled it.
describe("t-gate-names-what-it-produced: what the gate line says of the stage's questions", () => {
  const UNASKED = "which I answered without asking you";
  const FILLED = "all answered";
  const BOTH = `# Questions\n\n${question(1, "A")}${question(2, "B")}`;
  const REQUIREMENTS = "# Requirements\n\n## FR-1\nThe greeting names the person.\n";

  async function unasked(given: Partial<UnaskedStage> = {}): Promise<{ proj: string; dir: string }> {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    return { proj, dir: await unaskedStage(proj, { files: { "requirements.md": REQUIREMENTS, [QUESTIONS]: BOTH }, ...given }) };
  }
  const gate = (proj: string): string => produced(report(proj, ["--result", "awaiting-approval"], SESSION).narration);

  // The questions logged, the person's reply through the human-turn hook, and the answer logged on it.
  async function askAndAnswer(proj: string, asked: string, reply: string, details: string): Promise<void> {
    const log = async (args: string[]): Promise<void> => {
      const done = await exec([process.execPath, LOG, ...args, "--stage", STAGE, "--project-dir", proj], { cwd: proj, env: env(proj) });
      expect(done.status, `${done.stdout}${done.stderr}`).toBe(0);
    };
    await log(["decision", "--decision", asked, "--options", "One,Two"]);
    expect((await say(proj, reply, "claude")).status).toBe(0);
    await log(["answer", "--details", details]);
  }

  // The agent wrote both questions with the answers already in them, one under a heading of its own and one as text. A
  // plain Approve takes those choices, so the person is told that nobody asked them.
  test("nobody was asked: the line says the agent answered them itself", async () => {
    const { proj } = await unasked({
      files: {
        "requirements.md": REQUIREMENTS,
        [QUESTIONS]: "# Requirements Analysis Questions\n\n## Questions\n\n" +
          "Q1. Should the change stay limited to the documented case?\n\nA. Yes, only the documented case.\n" +
          "B. Also say what happens with no name.\nX. Other (please specify)\n\n[Answer]: A\n\n" +
          "## Assumption Confirmation\n\nA. Accept assumptions\nB. Convert to follow-up questions\nNone.\n\n[Answer]: A\n",
      },
    });
    expect(gate(proj)).toContain(`${QUESTIONS} (2 questions, ${UNASKED}), in `);
  });

  test("nobody was asked the one question there is", async () => {
    const { proj } = await unasked({ files: { [QUESTIONS]: `# Questions\n\n${question(1, "A")}` } });
    expect(gate(proj)).toContain(`${QUESTIONS} (1 question, ${UNASKED}), in `);
  });

  // Codex names the chat to each command it runs in CODEX_THREAD_ID, and its prompt hook carries the same id. The
  // process tree names another chat here, as it can in a window with two, so only that variable says which this is.
  test("on Codex, nobody was asked in the thread the command runs in", async () => {
    const { proj } = await unasked({ harness: "codex" });
    writeSessionPidEntry(proj, process.pid, SECOND_SESSION);
    const { AIDLC_SESSION_OVERRIDE: _chat, AIDLC_SESSION_OVERRIDE_SOURCE: _source, ...inherited } = process.env;
    const run = spawnSync(process.execPath, [
      join(proj, ".codex", "tools", "aidlc-orchestrate.ts"), "report", "--stage", STAGE, "--result", "awaiting-approval", "--project-dir", proj,
    ], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj,
      env: {
        ...inherited, CLAUDE_PROJECT_DIR: undefined, CODEX_THREAD_ID: SESSION,
        AIDLC_SKIP_REVIEWER_GATE_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      },
    });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    const reply = JSON.parse((run.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "{}") as { narration?: string };
    expect(produced(reply.narration)).toContain(`${QUESTIONS} (2 questions, ${UNASKED}), in `);
  });

  // They were told once. After any message of theirs an answer in the file may be theirs: "the first one should be B" can
  // reach it with no Request Changes on record.
  test("the approval shown again says it until the person writes, then reads as all answered", async () => {
    const { proj, dir } = await unasked();
    expect(gate(proj)).toContain(`(2 questions, ${UNASKED}), in `);
    expect(produced(next(proj, [], SESSION).narration)).toContain(`(2 questions, ${UNASKED}), in `);
    expect((await say(proj, "The first one should be B", "claude")).status).toBe(0);
    writeFileSync(join(dir, QUESTIONS), `# Questions\n\n${question(1, "B")}${question(2, "B")}`, "utf-8");
    const again = next(proj, [], SESSION);
    expect(again.gate_only, JSON.stringify(again)).toBe(true);
    expect(produced(again.narration)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);
  });

  test("once the person asked for a change at the gate, the line reads as all answered", async () => {
    const { proj } = await unasked();
    expect(gate(proj)).toContain(`(2 questions, ${UNASKED}), in `);
    expect((await say(proj, "The first one should be B", "claude")).status).toBe(0);
    report(proj, ["--result", "rejected", "--user-input", "Request Changes", "--reason", "The first one should be B"], SESSION);
    const revised = report(proj, ["--result", "revised"], SESSION);
    expect(produced(revised.narration), JSON.stringify(revised)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);
  });

  // One start covers every Unit of such a stage.
  test("a stage done per Unit never says that nobody was asked", async () => {
    const { proj, dir } = await unasked();
    const before = process.env.AIDLC_SESSION_OVERRIDE;
    process.env.AIDLC_SESSION_OVERRIDE = SESSION;
    try {
      const asked = (forEach?: string): boolean =>
        nobodyWasAsked(proj, { slug: STAGE, phase: "inception", for_each: forEach }, join(dir, QUESTIONS));
      expect([asked(), asked("unit-of-work")]).toEqual([true, false]);
    } finally {
      if (before === undefined) delete process.env.AIDLC_SESSION_OVERRIDE;
      else process.env.AIDLC_SESSION_OVERRIDE = before;
    }
  });

  // A part of the record that cannot be read may hold what someone said.
  test("all answered when a part of the record cannot be read", async () => {
    const { proj } = await unasked();
    mkdirSync(join(seededRecordDir(proj), "audit", "another-clone.md"));
    expect(gate(proj)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);
  });

  // Anything the record cannot show, or shows otherwise, leaves only what the file shows.
  const TURN: Record<string, string> = { Origin: "person", Source: "typed", "Message Id": "0a1b2c3d" };
  const FILE_ONLY: Array<[string, Partial<UnaskedStage>]> = [
    ["a message of the person's in another chat came since", { since: [["HUMAN_TURN", { Session: SECOND_SESSION, ...TURN }]] }],
    ["a question of the stage and its answer are on record with no message", { since: [
      ["DECISION_RECORDED", { Stage: STAGE, Decision: "Q1", Options: "One,Two" }],
      ["QUESTION_ANSWERED", { Stage: STAGE, Details: "Q1: A" }],
    ] }],
    ["a question box came back since", { since: [["QUESTION_REPLIED", { Session: SESSION, Question: "Which one?", Reply: "One" }]] }],
    ["the stage started with the questions left to the agent", { start: { "Answer Mode": "recommended (reused from reverse-engineering)" } }],
    ["the stage started twice", { before: [["STAGE_STARTED", { Stage: STAGE }]] }],
    ["no write of the agent's is on record", { writesOnRecord: false }],
    ["their last message before the stage was in another chat", { before: [["HUMAN_TURN", { Session: SECOND_SESSION, ...TURN }]] }],
    ["they left the questions of the later stages to the agent, on a record that names no message", { before: [
      ["DECISION_RECORDED", {
        Stage: "reverse-engineering", Decision: "How would you like to answer the questions?",
        Options: "Guide me,I'll edit the file,Chat", "Question Kind": "answer-mode",
      }],
      ["QUESTION_ANSWERED", { Stage: "reverse-engineering", Details: "Use your recommendations" }],
    ] }],
  ];
  for (const [when, given] of FILE_ONLY) {
    test(`all answered when ${when}`, async () => {
      const { proj } = await unasked(given);
      expect(gate(proj)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);
    });
  }

  test("questions the person answered, in one message or beside one the agent filled in, read as all answered", async () => {
    const answeredBoth = await unasked({ files: { [QUESTIONS]: `# Questions\n\n${question(1, "")}${question(2, "")}` } });
    await askAndAnswer(answeredBoth.proj, "Q1, Q2", "Q1: 1, Q2: 2", "Q1: A; Q2: B");
    writeFileSync(join(answeredBoth.dir, QUESTIONS), BOTH, "utf-8");
    expect(gate(answeredBoth.proj)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);

    const answeredOne = await unasked({ files: { [QUESTIONS]: `# Questions\n\n${question(1, "")}` } });
    await askAndAnswer(answeredOne.proj, "Q1", "Q1: 1", "Q1: A");
    writeFileSync(join(answeredOne.dir, QUESTIONS), BOTH, "utf-8");
    expect(gate(answeredOne.proj)).toContain(`${QUESTIONS} (2 questions, ${FILLED}), in `);
  });

  test("a blank question is counted, also with nobody asked, a blank of underscores and Windows line endings", async () => {
    const text = `# Questions\n\n${question(1, "A")}${question(2, "")}${question(3, "____")}`;
    const { proj } = await unasked({ files: { [QUESTIONS]: text.replaceAll("\n", "\r\n") } });
    expect(gate(proj)).toContain(`${QUESTIONS} (3 questions, 2 still blank), in `);
  });
});
