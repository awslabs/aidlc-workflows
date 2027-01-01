// The golden journey's person on a tool that runs one typed line per process
// (codex exec, copilot -p, opencode run): what they type after each turn comes
// from the engine steps of that session, the plan question left for the day
// comes back first in a new session and counts once, and the path checks read
// only what the journey covers, and a question the agent asked from the
// stage's questions file without logging it reaches them as the Stop hook reads
// it, and a question it asked in chat with nothing on record reaches them as a
// model reads its words, and the person's files stay as they were until their
// pick of a plan starts the work. The engine's question about new work beside
// open work, put in chat instead of a box, is read from the engine's own step
// and counted once each time it is put. On the Codex journey, the model that
// reads the agent's words at a turn's end is Codex itself, apart from the
// project. Seeded audit rows, questions files,
// engine output, shipped trees and stand-ins for the model and the tools stand
// in for a live run, so each case is exact.
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse } from "smol-toml";
import { addRootBlocks } from "../../dist/claude/.claude/tools/aidlc-includes.ts";
import { sourceBaselineAuditFields, workspaceBaselineStageSlugs } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { CI_BEDROCK_MODELS } from "../../scripts/ci-credential-broker.ts";
import {
  codexOpenQuestion, codexReaderCommand, codexReplies, codexToolResults, copilotToolResults, copilotTurnCommand, opencodeRunCommand, opencodeToolResults,
} from "../harness/exec-drive.ts";
import {
  cleanupTestProject, createTestProject, REPO_ROOT, runOrchestrateNext, seedAidlcMemory, seededAuditShard, seededRecordDir, seededStateFile, seedStateFile,
} from "../harness/fixtures.ts";
import {
  askedBeforeCreation, type GoldenJourney, type GoldenRun, goldenPathProblems, GoldenPerson, newWorkAskedInChat,
} from "../harness/golden-journey.ts";
import { judgeOpenQuestion } from "../harness/live-corpus.ts";
import { seedGreeter } from "../harness/release-journey.ts";
import type { CapturedToolResult } from "../harness/sdk-drive.ts";

const projects: string[] = [];
afterEach(() => {
  for (const project of projects.splice(0)) cleanupTestProject(project);
});

/**
 * A project; with `stage`, its work is under way there (the audit is read for
 * the work in progress), and with `awaiting` that stage waits for approval.
 */
function project(stage?: string, awaiting = false): string {
  const dir = createTestProject();
  projects.push(dir);
  if (stage) {
    writeFileSync(seededStateFile(dir), `# AI-DLC State\n\n- **Current Stage**: ${stage}\n${awaiting ? `\n- [?] ${stage} inception EXECUTE\n` : ""}`);
  }
  return dir;
}

let clock = 0;
function row(dir: string, event: string, fields: Record<string, string> = {}): void {
  const shard = seededAuditShard(dir);
  mkdirSync(dirname(shard), { recursive: true });
  const at = new Date(Date.UTC(2026, 9, 16, 12, 0, clock++)).toISOString().replace(/\.\d{3}Z$/, "Z");
  const lines = Object.entries(fields).map(([name, value]) => `**${name}**: ${value}`);
  appendFileSync(shard, [`## ${event}`, `**Timestamp**: ${at}`, `**Event**: ${event}`, ...lines, "", "---", "", ""].join("\n"));
}

function journey(proj: string, extra: Partial<GoldenJourney> = {}): GoldenJourney {
  return {
    proj, scope: "bugfix", hasCode: true, request: "$aidlc fix the greeter",
    ownWords: { stage: "requirements-analysis", words: "Keep it small" }, lastStage: "code-generation", budget: () => undefined, ...extra,
  };
}

/** One shell call the agent made, with what it printed. */
function shell(command: string, printed: unknown): CapturedToolResult {
  return { toolName: "Bash", input: { command }, toolUseId: command, resultText: JSON.stringify(printed), isError: false };
}

const CHOICES = ["Approve Plan", "Request Changes", "I'll edit the files"];
const PLAN_ASK = shell("bun .codex/tools/aidlc.ts engine orchestrate next", {
  kind: "ask", ask_type: "plan-approval", stage: "code-generation", question: "Approve the code plan?", response_route: "next",
  choices: CHOICES.map((label) => ({ label, command: "bun .codex/tools/aidlc-log.ts answer --stage code-generation" })),
  plan_approval: { targets: [{ unit: null, plan_path: "plan.md", instructions_path: "i.md", questions_path: "q.md", summary: [] }], choices: CHOICES, editing: false },
});

function run(person: GoldenPerson, extra: Partial<GoldenRun> = {}): GoldenRun {
  return { ...person.typedRun(), ...extra };
}

describe("the person on a typed tool", () => {
  test("the plan offer the engine hands out through aidlc-orchestrate.ts reaches them", () => {
    const person = new GoldenPerson(journey(project()));
    const go = "bun .codex/tools/aidlc-orchestrate.ts next --scope bugfix --request c46934e4";
    const offer = shell("bun .codex/tools/aidlc-orchestrate.ts next --propose bugfix --request c46934e4", {
      kind: "ask", ask_type: "scope-confirm", question: "I'd run the bugfix plan. Go ahead?", response_route: "next",
      proposed_scope: "bugfix", confirm_command: go, compose_command: "compose", scope_commands: [],
      choices: [{ label: 'Go ahead with the "bugfix" plan', command: go }, { label: "Use a different plan" }],
    });
    expect(person.typedReply(1, [offer])).toEqual({ line: 'Go ahead with the "bugfix" plan', newSession: false });
    expect(person.problems).toEqual([]);
  });

  test("a print after the question they were given changes nothing waiting for them", () => {
    const person = new GoldenPerson(journey(project()));
    // The agent ran ahead after showing the offer, and the engine said nothing was started.
    const ranAhead = shell("bun .aidlc/tools/aidlc-orchestrate.ts next --scope bugfix --request c46934e4", {
      kind: "print", message: "Nothing was started: the person has not answered the plan question yet. Show them the question as it was given and end your turn.",
    });
    expect(person.typedReply(1, [PLAN_ASK, ranAhead])).toEqual({ line: "Approve Plan", newSession: false });
    expect(person.problems).toEqual([]);
  });

  test("the plan question left for the day comes back first in a new session and counts once", () => {
    const proj = project();
    const person = new GoldenPerson(journey(proj, { newSessionAtPlan: "$aidlc" }));
    expect(person.typedReply(1, [PLAN_ASK])).toEqual({ line: "$aidlc", newSession: true });
    expect(person.typedReply(2, [PLAN_ASK])).toEqual({ line: "Approve Plan", newSession: false });
    expect(person.problems).toEqual([]);
    expect(person.planAsked).toBe(1);
    expect(goldenPathProblems(journey(proj), run(person)).filter((p) => p.includes("plan question"))).toEqual([]);
    // A third offer is the plan asked twice.
    person.typedReply(3, [PLAN_ASK]);
    expect(person.problems).toEqual(["asked twice: the plan-approval question at (no work yet)"]);
  });

  test("a new session that asks nothing is a turn with nothing asked, never the old session's plan question", () => {
    const person = new GoldenPerson(journey(project(), { newSessionAtPlan: "$aidlc" }));
    person.typedReply(1, [PLAN_ASK]);
    expect(person.typedReply(2, []).line).toBeUndefined();
    expect(person.problems).toHaveLength(1);
    expect(person.problems[0]).toStartWith("turn 2 ended at (no work yet) with nothing asked of the person");
    expect(person.typedRun().problems).toContain("the plan question left for the day was never offered again in the new session");
  });

  test("a new session that asks something else first says so", () => {
    const person = new GoldenPerson(journey(project(), { newSessionAtPlan: "$aidlc" }));
    person.typedReply(1, [PLAN_ASK]);
    person.typedReply(2, [shell("bun .codex/tools/aidlc.ts engine orchestrate next", {
      kind: "ask", ask_type: "project-type", question: "Is this existing code?", response_route: "command",
      existing_code_command: "existing", new_project_command: "new",
    })]);
    expect(person.problems).toEqual(["the new session asked the project-type question at (no work yet) before the plan question left open for the day"]);
  });
});

describe("a question the stage's questions file holds", () => {
  const QUESTION = [
    "# Requirements Analysis questions",
    "",
    "## Q1. [Product] Missing-name behavior",
    "",
    "For missing-name behavior, what should the CLI do when it is run with no name?",
    "",
    "A. Keep missing-name behavior out of scope for this bugfix",
    "B. Print a generic greeting when no name is provided",
    "X. Other (please specify)",
    "",
  ].join("\n");
  const SUMMARY = "\n## Consolidated Summary Confirmation\n\nDoes this all look correct before I generate the artifact?\n\n- Looks correct\n- Request changes\n\n";

  // Requirements Analysis under way, the way to answer picked, and the questions file as the agent left it.
  function guided(questions: string): string {
    const dir = createTestProject();
    projects.push(dir);
    writeFileSync(seededStateFile(dir), [
      "# AI-DLC State", "", "- **Lifecycle Phase**: INCEPTION", "- **Current Stage**: requirements-analysis", "",
      "- [x] reverse-engineering inception EXECUTE", "- [-] requirements-analysis inception EXECUTE", "",
    ].join("\n"));
    row(dir, "DECISION_RECORDED", { Stage: "requirements-analysis", Decision: "How would you like to answer the questions?", Options: "Guide me,I'll edit the file,Chat" });
    row(dir, "QUESTION_ANSWERED", { Stage: "requirements-analysis", Details: "Guide me" });
    const file = join(seededRecordDir(dir), "inception", "requirements-analysis", "requirements-analysis-questions.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, questions);
    return dir;
  }

  test("the agent asked it in chat without logging it: the person answers it, in their own words for the first one", () => {
    const person = new GoldenPerson(journey(guided(`${QUESTION}[Answer]:\n`)));
    expect(person.typedReply(4, [])).toEqual({ line: "Keep it small", newSession: false });
    expect(person.problems).toEqual([]);
    expect(person.said).toEqual(['typed "Keep it small" for "Q1. [Product] Missing-name behavior" (in the questions file) at requirements-analysis']);
  });

  test("the same question still waiting after their answer reached them twice", () => {
    const person = new GoldenPerson(journey(guided(`${QUESTION}[Answer]:\n`)));
    person.typedReply(4, []);
    expect(person.typedReply(5, []).line).toBe("Keep missing-name behavior out of scope for this bugfix");
    expect(person.problems).toEqual(['asked twice: "Q1. [Product] Missing-name behavior" at requirements-analysis']);
  });

  test("a blank summary confirmation gets the plain choice", () => {
    const person = new GoldenPerson(journey(guided(`${QUESTION}[Answer]: B\n${SUMMARY}[Answer]: __\n`)));
    expect(person.typedReply(6, []).line).toBe("Looks correct");
    expect(person.problems).toEqual([]);
  });

  test("every answer filled in: nothing waits for the person, and the turn is still one with nothing asked", () => {
    const person = new GoldenPerson(journey(guided(`${QUESTION}[Answer]: B\n${SUMMARY}[Answer]: Looks correct\n`)));
    expect(person.typedReply(7, []).line).toBeUndefined();
    expect(person.problems).toHaveLength(1);
    expect(person.problems[0]).toStartWith("turn 7 ended at requirements-analysis with nothing asked of the person");
  });
});

describe("the plan question is one question, whichever record shows it", () => {
  // The Copilot golden of 2026-10-22 (nightly 39678180458, attempt 1): the first session ends with the plan question
  // the agent showed from the engine's note, so the person finds it in the questions file; the new session's /aidlc
  // shows it as the engine's ask. The person met it once in each session, as the journey asks.
  const PLAN_FILE = [
    "# Code Generation Plan Approval", "", "## Plan Approval", "", "Approve the code plan?", "",
    "- Builds: the greeting uses the name.", "", "- A. Approve Plan", "- B. Request Changes", "- C. I'll edit the files", "",
    "[Answer]:", "",
  ].join("\n");
  const RUN_STAGE = shell("bun .aidlc/tools/aidlc-orchestrate.ts continue EGu2NsTK", { kind: "run-stage", stage: "code-generation", phase: "construction" });

  test("left for the day from the questions file, it comes back as the engine's ask in the new session and counts once", () => {
    const dir = createTestProject();
    projects.push(dir);
    writeFileSync(seededStateFile(dir), "# AI-DLC State\n\n- **Lifecycle Phase**: CONSTRUCTION\n- **Current Stage**: code-generation\n");
    const file = join(seededRecordDir(dir), "construction", "code-generation", "code-generation-questions.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, PLAN_FILE);
    const person = new GoldenPerson(journey(dir, { newSessionAtPlan: "/aidlc" }));
    expect(person.typedReply(6, [RUN_STAGE])).toEqual({ line: "/aidlc", newSession: true });
    expect(person.typedReply(7, [PLAN_ASK])).toEqual({ line: "Approve Plan", newSession: false });
    expect(person.problems).toEqual([]);
    expect(person.planAsked).toBe(1);
    expect(person.typedRun().problems).not.toContain("the plan question left for the day was never offered again in the new session");
  });
});

describe("a question the agent asked in chat with nothing on record", () => {
  const ASKED = "Which persona should the stories start with? A) the admin B) a guest";
  const reads = (verdict: { asked: boolean; question: string; reason: string } | { failure: string }) => {
    const seen: string[] = [];
    const openQuestion = (words: string) => {
      seen.push(words);
      return verdict;
    };
    return { seen, openQuestion };
  };

  test("the person answers it as they answer an agent's question, in their own words at their stage", () => {
    const judge = reads({ asked: true, question: "Which persona first?", reason: "it asks which persona" });
    const person = new GoldenPerson(journey(project("user-stories"), { openQuestion: judge.openQuestion }));
    expect(person.typedReply(3, [], ASKED)).toEqual({ line: "Go with what you recommend", newSession: false });
    expect(judge.seen).toEqual([ASKED]);
    expect(person.problems).toEqual([]);
    expect(person.said).toEqual(['typed "Go with what you recommend" for "Which persona first?" (asked in chat) at user-stories']);
    const own = new GoldenPerson(journey(project("requirements-analysis"), { openQuestion: judge.openQuestion }));
    expect(own.typedReply(3, [], ASKED).line).toBe("Keep it small");
  });

  test("the same question again reached them twice", () => {
    const judge = reads({ asked: true, question: "Which persona first?", reason: "it asks" });
    const person = new GoldenPerson(journey(project("user-stories"), { openQuestion: judge.openQuestion }));
    person.typedReply(3, [], ASKED);
    person.typedReply(4, [], ASKED);
    expect(person.problems).toEqual(['asked twice: "Which persona first?" at user-stories']);
  });

  test("words that ask nothing leave the turn one with nothing asked, with the model's reason", () => {
    const person = new GoldenPerson(journey(project("user-stories"), { openQuestion: reads({ asked: false, question: "", reason: "it only reports what it did" }).openQuestion }));
    expect(person.typedReply(3, [], "I wrote the stories.").line).toBeUndefined();
    expect(person.problems).toEqual(["turn 3 ended at user-stories with nothing asked of the person (it only reports what it did); the engine's last step was null"]);
  });

  test("a judge that cannot answer leaves the turn as it was, saying why; no words, no judge", () => {
    const failed = new GoldenPerson(journey(project("user-stories"), { openQuestion: reads({ failure: "the judge could not run (exit 127): claude: not found" }).openQuestion }));
    failed.typedReply(3, [], ASKED);
    expect(failed.problems[0]).toStartWith("turn 3 ended at user-stories with nothing asked of the person (the judge could not run (exit 127)");
    const silent = reads({ asked: true, question: "never asked", reason: "" });
    const person = new GoldenPerson(journey(project("user-stories"), { openQuestion: silent.openQuestion }));
    expect(person.typedReply(3, []).line).toBeUndefined();
    expect(silent.seen).toEqual([]);
    expect(person.problems[0]).toStartWith("turn 3 ended at user-stories with nothing asked of the person (the agent said nothing to the person)");
  });

  test("what Codex told the person comes from its JSON stream's finished agent messages, in order", () => {
    const stdout = [
      JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "First." } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "ls", aggregated_output: "x", exit_code: 0 } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "  " } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_4", type: "agent_message", text: "Which persona first?" } }),
      "not json",
    ].join("\n");
    expect(codexReplies(stdout)).toEqual([{ text: "First." }, { text: "Which persona first?" }]);
  });
});

describe("Codex reads the screen of its own journey", () => {
  const SCAN = "The code changed while it was being scanned, so I saved the scan as it was. Do you want me to scan it again?";
  const CALL = [
    "-c", "features.default_mode_request_user_input=false", "exec", "--json", "--ephemeral", "--sandbox", "read-only", "--",
  ];
  const NO_WINDOWS_STAND_IN = process.platform === "win32";

  /** A scratch folder, as the journey's fixture folder is for the reader. */
  function fixture(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-reader-")));
    projects.push(root);
    return root;
  }

  /** Runs `body` with these settings in place of the test's own; undefined is a setting that is not there. */
  function withEnv<T>(settings: Record<string, string | undefined>, body: () => T): T {
    const set = (values: ReadonlyArray<readonly [string, string | undefined]>) => {
      for (const [name, value] of values) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    const own = Object.keys(settings).map((name) => [name, process.env[name]] as const);
    set(Object.entries(settings));
    try {
      return body();
    } finally {
      set(own);
    }
  }

  /**
   * A stand-in for a tool: it prints `stdout` and keeps the folder, Codex home
   * and arguments it was started with. Shell builtins only: PATH holds nothing
   * but stand-ins while it runs, so no real Codex or Claude Code can start.
   */
  function standIn(bin: string, name: string, stdout: string, status = 0): string {
    const tool = join(bin, name);
    writeFileSync(`${tool}.stdout`, stdout);
    writeFileSync(tool, [
      "#!/bin/sh",
      'pwd -P > "$0.cwd"',
      `printf '%s' "$CODEX_HOME" > "$0.home"`,
      `printf '%s\\n' "$@" > "$0.args"`,
      `while IFS= read -r line; do printf '%s\\n' "$line"; done < "$0.stdout"`,
      `exit ${status}`,
      "",
    ].join("\n"), { mode: 0o755 });
    return tool;
  }
  const kept = (tool: string, what: "cwd" | "home" | "args") => readFileSync(`${tool}.${what}`, "utf-8");

  /** What `codex exec --json` prints for a turn that says `texts`. */
  const stream = (...texts: string[]) => `${[
    { type: "thread.started", thread_id: "01a14429-3fbb-7731-9485-0cdf473ce4b6" },
    ...texts.map((text, at) => ({ type: "item.completed", item: { id: `item_${at}`, type: "agent_message", text } })),
    { type: "turn.completed", usage: {} },
  ].map((event) => JSON.stringify(event)).join("\n")}\n`;
  const verdict = (asked: boolean, question: string, reason: string) => JSON.stringify({ asked, question, reason });

  const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort()
    .map((path) => [path, readFileSync(path, "utf-8")]);

  /** The person after a turn that ended on `words`, with a stand-in Codex that prints `stdout` when it reads them. */
  function personAfter(words: string, stdout: string, status = 0) {
    const [root, bin, logs, proj] = [fixture(), fixture(), fixture(), project("reverse-engineering")];
    const tool = standIn(bin, "codex", stdout, status);
    standIn(bin, "git", "");
    const person = new GoldenPerson(journey(proj, {
      openQuestion: (said) => withEnv({ PATH: bin, AIDLC_CODEX_BIN: tool, AIDLC_TEST_LOG_DIR: logs }, () => codexOpenQuestion(said, root)),
    }));
    const before = files(proj);
    const next = person.typedReply(2, [], words);
    expect(files(proj), "the reader leaves the project as it was").toEqual(before);
    expect(readdirSync(logs), "the reader takes no number of the turns' logs").toEqual([]);
    return { person, next, tool, root };
  }

  test("the Codex journey gives this reader, in its own fixture folder", () => {
    const source = readFileSync(join(import.meta.dir, "..", "e2e", "t-exec-codex-journey-golden-bugfix.serial.test.ts"), "utf-8");
    expect(source).toContain("openQuestion: (words) => codexOpenQuestion(words, root)");
  });

  test("its call: read-only, no session kept, the test's own environment, and a fresh repository and home that know no other project", () => {
    const root = fixture();
    const homes = new Set<string | undefined>();
    for (const bin of [undefined, join(root, "codex-managed.exe")]) {
      withEnv({ AIDLC_CODEX_BIN: bin, AIDLC_BROKER_URL: "http://127.0.0.1:4321", AIDLC_CODEX_AWS_PROFILE: "codex", AIDLC_CODEX_AWS_REGION: undefined }, () => {
        const { argv, cwd, env } = codexReaderCommand(SCAN, root);
        expect(argv.slice(0, -1)).toEqual([bin ?? "codex", ...CALL]);
        expect(argv.at(-1)).toEndWith(SCAN);
        const home = env.CODEX_HOME ?? "";
        homes.add(home);
        expect(env).toEqual({ ...process.env, CODEX_HOME: home });
        expect([dirname(dirname(cwd)), dirname(home)]).toEqual([root, dirname(cwd)]);
        expect(readdirSync(dirname(cwd)).sort()).toEqual([basename(home), basename(cwd)].sort());
        expect(readdirSync(cwd).sort()).toEqual([".git", "README.md"]);
        expect(readdirSync(home)).toEqual(["config.toml"]);
        const config = parse(readFileSync(join(home, "config.toml"), "utf-8"));
        expect(config).toMatchObject({
          model: CI_BEDROCK_MODELS.codex, model_provider: "amazon-bedrock", model_reasoning_effort: "low", check_for_update_on_startup: false,
          model_providers: { "amazon-bedrock": { base_url: "http://127.0.0.1:4321/openai/v1", aws: { profile: "codex", region: "us-east-2" } } },
        });
        expect(config.shell_environment_policy).toEqual({
          exclude: ["AWS_*", "AIDLC_BROKER_*", "ANTHROPIC_*", "KIRO_API_KEY", "CURSOR_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_*"],
        });
        if (process.platform === "win32") expect(config.windows).toEqual({ sandbox: "elevated" });
        else expect(config.windows).toBeUndefined();
        expect(config.projects).toEqual({ [cwd]: { trust_level: "trusted" } });
        expect(config.hooks).toBeUndefined();
      });
    }
    expect(homes.size).toBe(2);
  });

  test.skipIf(NO_WINDOWS_STAND_IN)("a question it finds in chat is answered by the person, and the turn is no problem", () => {
    const { person, next, tool, root } = personAfter(SCAN, stream("Reading it.", verdict(true, "Scan the code again?", "it asks whether to scan again")));
    expect(next).toEqual({ line: "Go with what you recommend", newSession: false });
    expect(person.problems).toEqual([]);
    expect(person.said).toEqual(['typed "Go with what you recommend" for "Scan the code again?" (asked in chat) at reverse-engineering']);
    const cwd = kept(tool, "cwd").trimEnd();
    expect([dirname(dirname(cwd)), dirname(kept(tool, "home"))]).toEqual([root, dirname(cwd)]);
    expect(kept(tool, "args")).toStartWith(`${CALL.join("\n")}\n`);
    expect(kept(tool, "args")).toEndWith(`${SCAN}\n`);
  });

  test.skipIf(NO_WINDOWS_STAND_IN)("words that ask nothing are the finding, with its reason", () => {
    const { person, next } = personAfter("I saved the scan.", stream(verdict(false, "", "it only reports what it did")));
    expect(next.line).toBeUndefined();
    expect(person.problems).toEqual(["turn 2 ended at reverse-engineering with nothing asked of the person (it only reports what it did); the engine's last step was null"]);
  });

  test.skipIf(NO_WINDOWS_STAND_IN)("an answer with no verdict in it is said as that", () => {
    const { person } = personAfter(SCAN, stream("I cannot tell."));
    expect(person.problems).toHaveLength(1);
    expect(person.problems[0]).toStartWith("turn 2 ended at reverse-engineering with nothing asked of the person (the judge gave no verdict: I cannot tell.)");
  });

  test.skipIf(NO_WINDOWS_STAND_IN)("a run that fails is said with what Codex printed last", () => {
    const failed = `${stream()}${JSON.stringify({ type: "turn.failed", error: { message: "the model refused the call" } })}\n`;
    const { person } = personAfter(SCAN, failed, 1);
    expect(person.problems).toHaveLength(1);
    expect(person.problems[0]).toStartWith("turn 2 ended at reverse-engineering with nothing asked of the person (the judge could not run (exit 1): ");
    expect(person.problems[0]).toContain("the model refused the call");
  });

  test("a Codex that is not there is said as a reader that could not run", () => {
    const root = fixture();
    const person = new GoldenPerson(journey(project("reverse-engineering"), {
      openQuestion: (said) => withEnv({ AIDLC_CODEX_BIN: join(root, "no-such-codex.exe") }, () => codexOpenQuestion(said, root)),
    }));
    expect(person.typedReply(2, [], SCAN).line).toBeUndefined();
    expect(person.problems).toHaveLength(1);
    expect(person.problems[0]).toStartWith("turn 2 ended at reverse-engineering with nothing asked of the person (the judge could not run (exit ");
  });

  test.skipIf(NO_WINDOWS_STAND_IN)("it is asked the same as the reader of the Claude Code journeys, of the same part of a long turn", () => {
    const words = `${"The scan covered one more file. ".repeat(200)}${SCAN}`;
    const answer = verdict(true, "Scan the code again?", "it asks whether to scan again");
    const bin = fixture();
    const codex = standIn(bin, "codex", stream(answer));
    standIn(bin, "git", "");
    const claude = standIn(bin, "claude", `${JSON.stringify({ result: answer })}\n`);
    const [ofClaude, ofCodex] = withEnv({ PATH: bin, AIDLC_CODEX_BIN: codex }, () => [judgeOpenQuestion(words, fixture()), codexOpenQuestion(words, fixture())]);
    expect(ofCodex).toEqual(ofClaude);
    const claudeArgs = kept(claude, "args");
    const asked = claudeArgs.slice("-p\n".length, claudeArgs.indexOf("\n--output-format\n"));
    expect(asked).toEndWith(SCAN);
    expect(asked.length).toBeLessThan(words.length);
    expect(kept(codex, "args")).toBe(`${CALL.join("\n")}\n${asked}\n`);
  });
});

describe("the engine's question about new work beside open work, put in chat", () => {
  const NEXT = "bun .claude/tools/aidlc.ts engine orchestrate next";
  type RoutingAsk = { question: string; choices: { label: string; command?: string }[]; new_intent_command: string };
  /** The question as the engine hands it to the agent, for work typed with `scope` beside open work on the feature plan. */
  function handed(scope: string): { ask: RoutingAsk; result: CapturedToolResult } {
    const proj = createTestProject();
    projects.push(proj);
    seedAidlcMemory(proj);
    seedStateFile(proj, "state-mid-ideation.md");
    const next = runOrchestrateNext(
      join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-orchestrate.ts"), proj,
      ["--scope", scope, "build a seating chart for the spring fair"], { cwd: proj, env: process.env },
    );
    expect(next.directive?.ask_type, next.out.slice(0, 300)).toBe("new-work-routing");
    return { ask: next.directive as unknown as RoutingAsk, result: shell(NEXT, next.directive) };
  }
  const rows = (ask: RoutingAsk) => ask.choices.map(({ label }, at) => `${at + 1}. **${label}** - what it means here`);
  const listed = (ask: RoutingAsk) => `Something else is under way.\n\n**The seating chart is new.** Where does it belong?\n\n${rows(ask).join("\n")}\n\nA number is enough.`;
  const quoted = (ask: RoutingAsk) => ["One thing before I start:", "", "> The fair is under way. Where does the seating chart belong?", ">", ...[...rows(ask), `${ask.choices.length + 1}. **Other** - say what you want`].map((row) => `> ${row}`), "", "A number is enough."].join("\n");
  const box: CapturedToolResult = { toolName: "AskUserQuestion", input: {}, toolUseId: "box", resultText: "answered", isError: false };
  const created = shell("bun .claude/tools/aidlc.ts engine intent create", "State initialized: seating-chart");

  test("is counted once, as a list, in a quote block or in one sentence, in either order of its choices", () => {
    for (const [scope, separateAt] of [["poc", 0], ["feature", 1]] as const) {
      const { ask, result } = handed(scope);
      expect(ask.choices.findIndex((choice) => choice.command === ask.new_intent_command)).toBe(separateAt);
      for (const text of [listed(ask), quoted(ask), ask.question]) {
        expect(newWorkAskedInChat([{ turn: 1, text: "Let me look." }, { turn: 1, text, results: [result] }]), text).toEqual([1]);
      }
      // A print after the question changes nothing that waits for the person.
      expect(newWorkAskedInChat([{ text: listed(ask), results: [result, shell(NEXT, { kind: "print", message: "Nothing was started." })] }])).toEqual([1]);
    }
  });

  test("put again after the reminder or after the reply, it was asked twice", () => {
    const { ask, result } = handed("poc");
    const first = { turn: 1, text: listed(ask), results: [result] };
    expect(newWorkAskedInChat([first, { turn: 1, text: quoted(ask), reminded: true }])).toEqual([1, 1]);
    expect(newWorkAskedInChat([first, { turn: 2, text: listed(ask) }])).toEqual([1, 2]);
    // In chat and then in a box: once here, and the box is the second.
    expect(newWorkAskedInChat([first, { turn: 1, text: "Pick one above.", results: [box] }])).toEqual([1]);
    // The person left the box to talk: the choices in the reply to that click are no second question, after the reminder they are.
    const left = { turn: 1, text: listed(ask), results: [result, box] };
    expect(newWorkAskedInChat([left])).toEqual([]);
    expect(newWorkAskedInChat([left, { turn: 1, text: listed(ask), reminded: true }])).toEqual([1]);
    expect(newWorkAskedInChat([left, { turn: 2, text: listed(ask) }])).toEqual([2]);
  });

  test("any other text is not the question", () => {
    const { ask, result } = handed("poc");
    const other = shell(NEXT, { kind: "ask", ask_type: "project-type", question: "Is this existing code?", response_route: "command", existing_code_command: "existing", new_project_command: "new" });
    for (const [why, words] of [
      ["a plain sentence", [{ text: "Shall I? I will set the seating chart up as a separate new piece of work.", results: [result] }]],
      ["a summary that asks nothing", [{ text: `What I found:\n\n${rows(ask).join("\n")}`, results: [result] }]],
      ["a choice missing", [{ text: listed({ ...ask, choices: ask.choices.slice(1) }), results: [result] }]],
      ["no question from the engine", [{ text: listed(ask) }]],
      ["written before the engine asked", [{ text: listed(ask) }, { text: "Done.", results: [result] }]],
      ["another question of the engine's since", [{ text: listed(ask), results: [result, other] }]],
    ] as const) expect(newWorkAskedInChat(words), why).toEqual([]);
  });

  test("work created before the person answered was not asked for", () => {
    const { ask, result } = handed("poc");
    const asked = { turn: 1, text: listed(ask), results: [result] };
    const ended = (toolResults: number) => [{ turn: 1, askedQuestions: 0, toolResults, stopHooks: 0, assistantText: "" }];
    expect(askedBeforeCreation({ toolResults: [result, created], turns: ended(1), agentWords: [asked] }, "State initialized:")).toBe(true);
    expect(askedBeforeCreation({ toolResults: [result, box, created], agentWords: [] }, "State initialized:")).toBe(true);
    expect(askedBeforeCreation({ toolResults: [result], turns: ended(1), agentWords: [asked] }, "State initialized:")).toBe(true);
    // Answered by the agent itself: nothing shown, or shown and created in the same turn.
    expect(askedBeforeCreation({ toolResults: [result, created], agentWords: [{ text: "Setting it up.", results: [result] }] }, "State initialized:")).toBe(false);
    expect(askedBeforeCreation({ toolResults: [result, created], agentWords: [asked] }, "State initialized:")).toBe(false);
    expect(askedBeforeCreation({ toolResults: [result, created], turns: ended(2), agentWords: [asked] }, "State initialized:")).toBe(false);
    expect(askedBeforeCreation({ toolResults: [result, created, box], agentWords: [] }, "State initialized:")).toBe(false);
  });
});

describe("the golden path checks", () => {
  test("a stage after the journey's last one may wait for approval: a typed turn carries on past the last approval", () => {
    const proj = project("build-and-test");
    row(proj, "STAGE_AWAITING_APPROVAL", { Stage: "code-generation" });
    row(proj, "GATE_APPROVED", { Stage: "code-generation" });
    row(proj, "STAGE_AWAITING_APPROVAL", { Stage: "build-and-test" });
    const waiting = () => goldenPathProblems(journey(proj), run(new GoldenPerson(journey(proj)), { start: 0 }))
      .filter((p) => p.includes("waited for approval"));
    expect(waiting()).toEqual([]);
    row(proj, "STAGE_AWAITING_APPROVAL", { Stage: "requirements-analysis" });
    expect(waiting()).toEqual(["requirements-analysis waited for approval and was never approved"]);
  });

  test("the own-words check applies only where the stage asked a question of its own", () => {
    const proj = project("requirements-analysis");
    const ownWords = () => goldenPathProblems(journey(proj), run(new GoldenPerson(journey(proj)), { start: 0 }))
      .filter((p) => p.includes("own words"));
    expect(ownWords()).toEqual([]);
    row(proj, "DECISION_RECORDED", { Stage: "requirements-analysis", Decision: "How would you like to answer the questions?", Options: "Guide me,I'll edit the file,Chat" });
    expect(ownWords()).toEqual([]);
    row(proj, "DECISION_RECORDED", { Stage: "requirements-analysis", Decision: "Q1: no name given", Options: "A,B,C,X" });
    expect(ownWords()).toEqual(["no question at requirements-analysis took the person's own words"]);
  });

  test("the person's own words are on the record as given: the box's reply, or beside the answer", () => {
    const kept = (proj: string) => goldenPathProblems(journey(proj), run(new GoldenPerson(journey(proj)), { start: 0, ownWordsUsed: true }))
      .filter((p) => p.includes("own words"));
    const boxed = project("requirements-analysis");
    row(boxed, "QUESTION_ANSWERED", { Stage: "requirements-analysis", Details: "B" });
    expect(kept(boxed)).toEqual(["the person's own words at requirements-analysis are not on the record"]);
    row(boxed, "QUESTION_REPLIED", { Question: "Q1: no name given", Reply: "Keep it small" });
    expect(kept(boxed)).toEqual([]);
    const typed = project("requirements-analysis");
    row(typed, "QUESTION_ANSWERED", { Stage: "requirements-analysis", Details: "B", "Person Reply": "keep it  small" });
    expect(kept(typed)).toEqual([]);
  });
});

describe("Codex exec's JSON stream", () => {
  test("each finished shell command becomes a tool call with what it printed", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "01a14429-3fbb-7731-9485-0cdf473ce4b6" }),
      JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Looking." } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "/bin/bash -lc 'bun .codex/tools/aidlc.ts engine orchestrate next'", aggregated_output: '{"kind":"ask"}\n', exit_code: 0 } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_3", type: "command_execution", command: "/bin/bash -lc 'false'", aggregated_output: "", exit_code: 1 } }),
      "not json",
    ].join("\n");
    expect(codexToolResults(stdout)).toEqual([
      { toolName: "Bash", input: { command: "/bin/bash -lc 'bun .codex/tools/aidlc.ts engine orchestrate next'" }, toolUseId: "item_2", resultText: '{"kind":"ask"}\n', isError: false },
      { toolName: "Bash", input: { command: "/bin/bash -lc 'false'" }, toolUseId: "item_3", resultText: "", isError: true },
    ]);
  });
});

describe("Copilot CLI's JSON stream", () => {
  test("each finished shell command, bash or powershell, becomes a tool call with what it printed", () => {
    const event = (type: string, data: Record<string, unknown>) => JSON.stringify({ type, data });
    const stdout = [
      event("user.message", { content: "/aidlc fix the greeter" }),
      event("tool.execution_start", { toolCallId: "call_1", toolName: "bash", arguments: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next", description: "Run" } }),
      event("tool.execution_start", { toolCallId: "call_2", toolName: "view", arguments: { path: "README.md" } }),
      event("tool.execution_complete", { toolCallId: "call_2", success: true, result: { content: "# greeter" } }),
      event("tool.execution_complete", { toolCallId: "call_1", success: true, result: { content: '{"kind":"ask"}\n<shellId: 0 completed with exit code 0>' } }),
      event("tool.execution_start", { toolCallId: "call_3", toolName: "powershell", arguments: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next" } }),
      event("tool.execution_complete", { toolCallId: "call_3", success: false, result: { content: "refused" } }),
      "not json",
    ].join("\n");
    expect(copilotToolResults(stdout)).toEqual([
      { toolName: "Bash", input: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next" }, toolUseId: "call_1", resultText: '{"kind":"ask"}\n<shellId: 0 completed with exit code 0>', isError: false },
      { toolName: "Bash", input: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next" }, toolUseId: "call_3", resultText: "refused", isError: true },
    ]);
  });
});

describe("a Copilot CLI turn", () => {
  const options = { copilotHome: "home", sessionId: "11111111-2222-4333-8444-555555555555", resume: true };
  const line = 'Go ahead with the "bugfix" plan';

  test("on stdin the line the person typed reaches Copilot as typed and is no argument a launcher reads", () => {
    const { argv, input } = copilotTurnCommand(line, { ...options, stdin: true });
    expect(input).toBe(line);
    expect(argv).not.toContain(line);
    expect(argv).toEqual(["-s", "--no-remote", "--allow-all-tools", "--resume", options.sessionId]);
  });

  test("without it the line rides -p, as the release journey types it", () => {
    expect(copilotTurnCommand(line, options)).toEqual({
      argv: ["-p", line, "-s", "--no-remote", "--allow-all-tools", "--resume", options.sessionId],
    });
  });
});

describe("one change request at a stage's approval", () => {
  const CHANGE = "Request changes: also say that the only test runs the command line";

  test("the person's first reply to that approval asks for the change; the gate offered again after it counts once", () => {
    const person = new GoldenPerson(journey(project("reverse-engineering", true), {
      lastStage: "reverse-engineering", changeRequest: { stage: "reverse-engineering", words: CHANGE },
    }));
    expect(person.typedReply(1, []).line).toBe(CHANGE);
    expect(person.typedReply(2, []).line).toBe("Approve");
    expect(person.problems).toEqual([]);
    person.typedReply(3, []);
    expect(person.problems).toEqual(["asked twice: the reverse-engineering approval"]);
  });

  test("the record holds that one change, in the person's words, at that stage", () => {
    const proj = project("reverse-engineering");
    const j = journey(proj, { lastStage: "reverse-engineering", changeRequest: { stage: "reverse-engineering", words: CHANGE } });
    const changes = () => goldenPathProblems(j, run(new GoldenPerson(j), { start: 0 }))
      .filter((p) => /GATE_REJECTED|STAGE_REVISING|their words/.test(p));
    expect(changes()).toEqual([
      "GATE_REJECTED recorded 0 times; the person asked for one change, at reverse-engineering",
      "STAGE_REVISING recorded 0 times; the person asked for one change, at reverse-engineering",
    ]);
    row(proj, "GATE_REJECTED", { Stage: "reverse-engineering", Feedback: `"${CHANGE}"` });
    row(proj, "STAGE_REVISING", { Stage: "reverse-engineering", Feedback: `"${CHANGE}"` });
    expect(changes()).toEqual([]);
    row(proj, "GATE_REJECTED", { Stage: "reverse-engineering", Feedback: "Request changes" });
    expect(changes()).toEqual(["GATE_REJECTED recorded 2 times; the person asked for one change, at reverse-engineering"]);
  });

  test("the record without the person's words for the change says so", () => {
    const proj = project("reverse-engineering");
    const j = journey(proj, { lastStage: "reverse-engineering", changeRequest: { stage: "reverse-engineering", words: CHANGE } });
    row(proj, "GATE_REJECTED", { Stage: "reverse-engineering", Feedback: "Request changes" });
    row(proj, "STAGE_REVISING", { Stage: "reverse-engineering" });
    expect(goldenPathProblems(j, run(new GoldenPerson(j), { start: 0 })).filter((p) => p.includes("their words")))
      .toEqual(["the change the person asked for at reverse-engineering is not on the record in their words"]);
  });
});

describe("an opencode run turn", () => {
  test("a line after the skill runs the shipped command with its words, each word an argument", () => {
    const { argv, input } = opencodeRunCommand("/aidlc fix the greeter: it says hello");
    expect(input).toBeUndefined();
    expect(argv.slice(0, 3)).toEqual(["run", "--command", "aidlc"]);
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "fix", "the", "greeter:", "it", "says", "hello"]);
    expect(argv.slice(argv.indexOf("--format"), argv.indexOf("--format") + 2)).toEqual(["--format", "json"]);
  });

  test("any other line continues the session as typed, on stdin, never as an argument a Windows launcher refuses", () => {
    const { argv, input } = opencodeRunCommand('Go ahead with the "bugfix" plan', "ses_1");
    expect(argv.slice(0, 3)).toEqual(["run", "-s", "ses_1"]);
    expect(argv).not.toContain("--command");
    expect(argv).not.toContain("--");
    expect(argv.some((arg) => arg.includes('"'))).toBe(false);
    expect(input).toBe('Go ahead with the "bugfix" plan');
  });

  test("its JSON events give the session and each tool call with what it printed", () => {
    const event = (part: Record<string, unknown>) => JSON.stringify({ type: "tool_use", sessionID: "ses_1", part: { type: "tool", ...part } });
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "ses_1", part: { type: "step-start" } }),
      event({ tool: "bash", callID: "c1", state: { status: "completed", input: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next" }, output: '{"kind":"ask"}\n' } }),
      event({ tool: "bash", callID: "c2", state: { status: "error", input: { command: "rm -r x" }, error: "The user rejected permission to use this specific tool call." } }),
      "not json",
    ].join("\n");
    expect(opencodeToolResults(stdout)).toEqual({
      sessionId: "ses_1",
      results: [
        { toolName: "Bash", input: { command: "bun .aidlc/tools/aidlc.ts engine orchestrate next" }, toolUseId: "c1", resultText: '{"kind":"ask"}\n', isError: false },
        { toolName: "Bash", input: { command: "rm -r x" }, toolUseId: "c2", resultText: "The user rejected permission to use this specific tool call.", isError: true },
      ],
    });
  });
});

describe("the person's files until their pick of a plan starts the work", () => {
  const TREES = ["claude", "codex", "copilot", "opencode", "kiro", "kiro-ide", "cursor"];
  // A Copilot golden run of 2026-10-23: in its first turn, before the plan question was ever shown, the agent left
  // src/app.js like this, and WORKFLOW_STARTED's Source Baseline listed it so.
  const FIXED = `const name = process.argv[2];\nconsole.log(\`Hello, \${name}!\`);\n`;

  /** The person's greeter with `tree`'s shipped files copied in, as a copy that config never ran in. */
  function greeter(tree: string): string {
    const dir = createTestProject();
    projects.push(dir);
    cpSync(join(REPO_ROOT, "dist", tree), dir, { recursive: true });
    seedGreeter(dir);
    return dir;
  }

  /** Their pick starts the work: `intent create` writes its state and WORKFLOW_STARTED, which lists their files. */
  function picked(dir: string, baseline?: string): void {
    writeFileSync(seededStateFile(dir), "# AI-DLC State\n\n- **Current Stage**: workspace-detection\n");
    row(dir, "WORKFLOW_STARTED", {
      Scope: "bugfix", ...(baseline === undefined ? sourceBaselineAuditFields(dir, workspaceBaselineStageSlugs()) : { "Source Baseline": baseline }),
    });
  }

  const fileLines = (person: GoldenPerson, dir: string) =>
    goldenPathProblems(journey(dir), run(person)).filter((p) => /the person's files|list of the person's files/.test(p));

  test("an edit before their pick is named: the kept Copilot run", () => {
    const dir = greeter("copilot");
    const person = new GoldenPerson(journey(dir));
    writeFileSync(join(dir, "src", "app.js"), FIXED);
    picked(dir);
    expect(fileLines(person, dir)).toEqual(["the person's files changed before their pick started the work: src/app.js"]);
  });

  test("a file removed and a file added before their pick are named too", () => {
    const dir = greeter("copilot");
    const person = new GoldenPerson(journey(dir));
    unlinkSync(join(dir, "README.md"));
    writeFileSync(join(dir, "src", "name.js"), "module.exports = (name) => name;\n");
    picked(dir);
    expect(fileLines(person, dir)).toEqual(["the person's files changed before their pick started the work: README.md, src/name.js"]);
  });

  for (const tree of TREES) {
    test(`on the ${tree} tree, AI-DLC's own first session changes none of their files, and an edit is named`, () => {
      const untouched = greeter(tree);
      const person = new GoldenPerson(journey(untouched));
      addRootBlocks(untouched);
      picked(untouched);
      expect(fileLines(person, untouched)).toEqual([]);
      const edited = greeter(tree);
      const ranAhead = new GoldenPerson(journey(edited));
      addRootBlocks(edited);
      writeFileSync(join(edited, "src", "app.js"), FIXED);
      picked(edited);
      expect(fileLines(ranAhead, edited)).toEqual(["the person's files changed before their pick started the work: src/app.js"]);
    });
  }

  test("AI-DLC's part of the root files, the host's own folder and the work after their pick are not theirs changed first", () => {
    // The kept opencode run: AI-DLC's first session added its part of .gitignore and AGENTS.md, and opencode installed
    // its plugin's packages in .opencode, before the pick.
    const dir = greeter("opencode");
    const person = new GoldenPerson(journey(dir));
    expect(addRootBlocks(dir)).toEqual(expect.arrayContaining([".gitignore", "AGENTS.md"]));
    writeFileSync(join(dir, ".opencode", "package.json"), '{ "dependencies": { "@opencode-ai/plugin": "1.19.4" } }\n');
    picked(dir);
    writeFileSync(join(dir, "src", "app.js"), FIXED);
    writeFileSync(join(dir, "src", "name.js"), "module.exports = (name) => name;\n");
    expect(fileLines(person, dir)).toEqual([]);
  });

  test("with no pick in the journey, a change by its end is named", () => {
    const dir = greeter("claude");
    const person = new GoldenPerson(journey(dir));
    writeFileSync(join(dir, "src", "app.js"), FIXED);
    expect(fileLines(person, dir)).toEqual(["the person's files changed and no plan was picked: src/app.js"]);
  });

  test("a pick before the journey began leaves nothing to check", () => {
    const dir = greeter("claude");
    picked(dir);
    const person = new GoldenPerson(journey(dir));
    writeFileSync(join(dir, "src", "app.js"), FIXED);
    expect(fileLines(person, dir)).toEqual([]);
  });

  test("a pick whose record keeps no list of their files says so", () => {
    const dir = greeter("claude");
    const person = new GoldenPerson(journey(dir));
    picked(dir, "unbindable");
    expect(fileLines(person, dir)).toEqual([
      "the record keeps no list of the person's files from when their pick started the work (Source Baseline unbindable), so the journey cannot tell whether they changed before it",
    ]);
  });
});
