// covers: function:takePersonsOwnLine, function:planNamedReply, function:planQuestionChoice, function:shortcutEntryWords,
// function:planSentBesideWaitingRequest, function:planOrWaitingRequestStep, function:describedOnApproval,
// function:entryWordAt
//
// The request a piece of work is recorded with is the person's own words. Live
// on opencode in Spanish: the person typed "/aidlc quiero agregar un modo oscuro
// a la página de la panadería, con un botón ...", the agent passed the words to
// `next` without their accents, and the work's description, its Project line
// and every audit Request kept the agent's copy, while the message record kept
// what they typed. The agent's command still routes as passed; the engine's own
// parse of their /aidlc line says which of its words are the request. Driven
// over the real hook, the real engine and the real creation step.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  FIXTURES_DIR,
  removeWorkspaceRecord,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  auditBlockField,
  getField,
  pendingPersonLines,
  readAuditShardEvents,
  splitKiroCommandArgs,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { CUT_MESSAGE_PERSON_LINE, entryWordAt, parseNextFlags, requestAsTyped } from "../../dist/claude/.claude/tools/aidlc-orchestrate.ts";

setDefaultTimeout(120_000);

const BUN = process.execPath;
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995000-7a11-7000-8000-0000000000d1";
const TYPED = "quiero agregar un modo oscuro a la página de la panadería, con un botón para cambiarlo";
const RETYPED = "quiero agregar un modo oscuro a la pagina de la panaderia, con un boton para cambiarlo";

function env(): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_SKIP_ARTIFACT_GUARD: "1",
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: SESSION,
  };
  delete e.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete e.AIDLC_SESSION_OVERRIDE_SOURCE;
  return e;
}

// The words a printed step hands on: the request file its `command` names.
function handedOn(proj: string, message: string | undefined, command: string): string {
  const named = new RegExp(`${command} --request-file (aidlc/\\.aidlc-engine/request-text/[^ \`]+)`).exec(String(message));
  expect(named, String(message)).not.toBeNull();
  return readFileSync(join(proj, ...named![1].split("/")), "utf-8");
}

// What the person types, through the real UserPromptSubmit route every harness uses.
function says(proj: string, prompt: string): void {
  const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...env(), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
}

function next(proj: string, args: string[]): { kind?: string; message?: string } {
  const r = runOrchestrateNext(ORCHESTRATE, proj, args, { cwd: proj, env: env() });
  expect(r.directive, r.out).not.toBeNull();
  return r.directive as { kind?: string; message?: string };
}

// The creation step `next` hands the agent for a plan the person named, run as
// the agent runs it (in the chat `extra` names, by default the person's).
function create(proj: string, step: { message?: string }, extra: Record<string, string> = {}): void {
  const command = String(step.message).match(/Run `[^`]*?engine (intent create [^`]*)`/)?.[1];
  expect(command, String(step.message)).toBeDefined();
  const args = (command as string).replace("<2-3 word kebab essence>", "the-work").split(" ")
    .map((arg) => arg.replace(/^["'](.*)["']$/, "$1"));
  const r = spawnSync(BUN, [DISPATCHER, "engine", ...args, "--project-dir", proj], {
    cwd: proj, env: { ...env(), ...extra }, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

// Where the work's record keeps its request: the description, the Project line, the audit's Request.
function recorded(proj: string): { description: string; project: string; requests: string[] } {
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  const dir = readdirSync(intents).find((name) => existsSync(join(intents, name, "project-description.json"))) ?? "";
  return {
    description: JSON.parse(readFileSync(join(intents, dir, "project-description.json"), "utf-8")) as string,
    project: getField(readFileSync(join(intents, dir, "aidlc-state.md"), "utf-8"), "Project") ?? "",
    requests: readAuditShardEvents(proj).map((row) => auditBlockField(row.block, "Request")).filter((value): value is string => value !== null),
  };
}

// The review level the work was created with for itself, empty when none.
function reviewOverride(proj: string): string {
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  const dir = readdirSync(intents).find((name) => existsSync(join(intents, name, "aidlc-state.md"))) ?? "";
  return getField(readFileSync(join(intents, dir, "aidlc-state.md"), "utf-8"), "Review Override") ?? "";
}

describe("the request is recorded in the person's own words", () => {
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createOrchestrationTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  test("a request the agent passes retyped, with the plan they named, is recorded as they typed it", () => {
    says(proj, `/aidlc poc ${TYPED}`);
    create(proj, next(proj, ["poc", RETYPED]));
    const record = recorded(proj);
    expect(record.description).toBe(TYPED);
    expect(record.project).toBe(TYPED);
    expect(record.requests.length).toBeGreaterThan(0);
    for (const request of record.requests) expect(request).toBe(`/aidlc ${TYPED}`);
  });

  test("with no plan named, the plan step quotes the person's own words", () => {
    says(proj, `/aidlc ${TYPED}`);
    const step = next(proj, [RETYPED]);
    expect(step.kind).toBe("print");
    expect(step.message).toContain(`The person asked for new work: "${TYPED}"`);
    expect(step.message).not.toContain(RETYPED);
  });

  // #2401, live on Kiro IDE: the person named no plan, and the agent read one
  // from their words and passed its own rewording under it. The plan stays the
  // agent's call; the request is their whole line, not the rewording.
  test("with no plan named, a plan the agent reads routes as passed and the request is their whole line", () => {
    says(proj, `/aidlc I want to build "Northwind Mini Bank", a small demo of a bank's core money handling`);
    create(proj, next(proj, ["--scope", "classic", "--", "Northwind Mini Bank: a small demo of a banks core money handling"]));
    const theirs = `I want to build "Northwind Mini Bank", a small demo of a bank's core money handling`;
    const record = recorded(proj);
    expect(record.description).toBe(theirs);
    expect(record.project).toBe(theirs);
  });

  test("with no plan named, a tail of their words under a plan the agent picked is not the request", () => {
    says(proj, "/aidlc Build a demo bank named Northwind Mini Bank");
    create(proj, next(proj, ["--scope", "classic", "--", "Northwind Mini Bank"]));
    expect(recorded(proj).description).toBe("Build a demo bank named Northwind Mini Bank");
  });

  // A setting typed among the words is a setting, on their line alone as on
  // the call the skill groups, whose quotes make one argument of it.
  test("a setting typed among their words rides the agent's grouped call, as it rides their line alone", () => {
    says(proj, "/aidlc express: add a --review advisory option");
    create(proj, next(proj, ["express:", "add a --review advisory option"]));
    expect(recorded(proj).description).toBe("add a option");
    expect(reviewOverride(proj)).toBe("advisory");
  });

  // What else their line carries into creation rides the grouped call with the setting.
  for (const [line, carried, landed] of [
    ["enterprise: add an endpoint --review none --skip market-research", "--review none --skip market-research", /market-research[^\n]*SKIP/],
    ["express: add an endpoint --review advisory --project-type brownfield", "--project-type brownfield --review advisory", /Project Type\*\*: Brownfield/],
    ["enterprise: add an endpoint --skip market-research", "--skip market-research", /market-research[^\n]*SKIP/],
    ["express: add an endpoint --project-type brownfield", "--project-type brownfield", /Project Type\*\*: Brownfield/],
  ] as const) {
    test(`the grouped call carries what their line carries into creation: ${carried}`, () => {
      says(proj, `/aidlc ${line}`);
      const [plan, ...words] = line.split(" ");
      const step = next(proj, [plan, words.join(" ")]);
      expect(String(step.message)).toContain(`--label '<2-3 word kebab essence>' ${carried}\``);
      create(proj, step);
      const intents = join(proj, "aidlc", "spaces", "default", "intents");
      const dir = readdirSync(intents).find((name) => existsSync(join(intents, name, "aidlc-state.md"))) ?? "";
      expect(readFileSync(join(intents, dir, "aidlc-state.md"), "utf-8")).toMatch(landed);
    });
  }

  test("with no plan named, the grouped call keeps a setting typed among their words for the plan question", () => {
    says(proj, "/aidlc add a --review advisory option");
    const step = next(proj, ["add a --review advisory option"]);
    const id = String(step.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id, String(step.message)).toBeDefined();
    const kept = JSON.parse(readFileSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "questions", `${id}.json`), "utf-8")) as {
      settings?: { newWork?: string[] };
    };
    expect(kept.settings?.newWork).toEqual(["--review", "advisory"]);
  });

  // A line that also types a flag creation does not carry (a lookup, a verb) is
  // not read as their line alone: the agent's call routes as passed.
  test("a line with a setting and a lookup by id leaves the agent's grouped call as passed", () => {
    says(proj, "/aidlc --review advisory document what --request deadbeef means");
    const step = next(proj, ["document what the request option means"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain("The person asked for new work");
  });

  // Over work in hand the call is the agent's: their line is not read as a plan change for that work.
  test("over work in hand, a grouped call for a line with --skip routes as passed", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    says(proj, "/aidlc enterprise: add an endpoint --skip market-research");
    const step = next(proj, ["enterprise:", "add an endpoint --skip market-research"]) as { kind?: string; question?: string };
    expect(step.kind, JSON.stringify(step)).toBe("ask");
    expect(step.question).toContain("Is this (1) part of that work");
  });

  test("over work in hand, a grouped call keeps a setting typed among their words for the routing question", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    says(proj, "/aidlc classic: add an endpoint --review none");
    const step = next(proj, ["classic:", "add an endpoint --review none"]) as { question?: string };
    expect(step.question).toContain('You said: "add an endpoint"');
    expect(JSON.stringify(step)).toContain("--review none");
  });

  test("a line that opens with a verb keeps the agent's grouped call as passed", () => {
    says(proj, "/aidlc compose a welcome email --review advisory");
    const step = next(proj, ["compose a welcome email --review advisory"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain("The person asked for new work");
  });

  // A call for another plan is the agent's reading of their line, and keeps its words.
  test("a setting typed among their words stays off a call the agent makes for another plan", () => {
    says(proj, "/aidlc bugfix: add a --review advisory option");
    create(proj, next(proj, ["feature:", "add a --review advisory option"]));
    expect(recorded(proj).description).toBe("add a --review advisory option");
    expect(reviewOverride(proj)).toBe("");
  });

  // The plan's name typed before the task routes on that plan: the request is
  // the rest of the line, as they typed it.
  test("a plan named first, the agent routing on it: the request is the rest of their line", () => {
    says(proj, "/aidlc classic Build a Notes App");
    create(proj, next(proj, ["classic", "build a notes app"]));
    expect(recorded(proj).description).toBe("Build a Notes App");
  });

  // A first word that is also a plan's name, kept in the request by the agent:
  // the whole line is the request, and the reading step carries it as typed.
  test("a plan's name the agent keeps in the request: the reading step carries their whole line", () => {
    says(proj, "/aidlc classic Bike Rental Shop");
    const step = next(proj, ["classic bike rental shop"]);
    expect(handedOn(proj, step.message, "next")).toBe("classic Bike Rental Shop");
    expect(handedOn(proj, step.message, "next --scope classic")).toBe("Bike Rental Shop");
    expect(step.message).not.toContain("bike rental shop");
  });

  test("over work in hand, their line still the latest row: the question that asks where it belongs quotes it", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    says(proj, `/aidlc ${TYPED}`);
    const step = next(proj, [RETYPED]);
    const id = String(step.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id, String(step.message)).toBeDefined();
    const routing = JSON.stringify(next(proj, ["--request", id as string]));
    expect(routing).toContain(`You said: \\"${TYPED}\\"`);
    expect(routing).not.toContain(RETYPED);
  });

  test("the step that answers the request by its id carries their own words", () => {
    says(proj, `/aidlc ${TYPED}`);
    const step = next(proj, [RETYPED]);
    const id = String(step.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    const again = next(proj, ["--request", id as string, "--propose", "poc"]);
    expect(JSON.stringify(again)).toContain(TYPED);
  });
});

// A plan AI-DLC composes with no request of the person's (from a report, or a
// composition started with nothing more) is described by the agent when the
// person approves it. That description is the plan's: the work records it as
// the plan's, never behind a /aidlc the person did not type.
describe("work started from a plan AI-DLC composed records the plan's description as the plan's, not a line the person typed", () => {
  const DESCRIPTION = "Guard the empty list in the sample widget and drop the dead store";
  const RECORDED = `From the plan you approved: ${DESCRIPTION}`;
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createOrchestrationTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  // Their Approve at the plan's gate, in a later second than the step that
  // showed it: the record keeps whole seconds.
  function approves(): void {
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) Bun.sleepSync(25);
    says(proj, "Approve");
  }
  // Their line, the first command, their Approve, the approval with the
  // description the agent wrote, and the creation it names.
  function startedFrom(line: string): void {
    writeFileSync(join(proj, "scan.json"), `${JSON.stringify({
      findings: [{ id: "W-1", file: "src/widget.ts", message: "the list may be empty" }],
    })}\n`);
    says(proj, line);
    const entry = String(next(proj, ["--entry"]).message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(entry, line).toBeDefined();
    approves();
    create(proj, next(proj, ["--scope", "bugfix", "--request", entry as string, "--", DESCRIPTION]));
  }

  for (const line of ["/aidlc compose --report scan.json", "/aidlc compose", "/aidlc --new-scope"]) {
    test(`${line}: every Request row is the plan's description, said to be the plan's`, () => {
      startedFrom(line);
      const { requests } = recorded(proj);
      expect(requests.length).toBeGreaterThanOrEqual(3);
      for (const request of requests) expect(request).toBe(RECORDED);
    });
  }

  test("with question-retention-days set, the plan's description is still recorded as the plan's", () => {
    const previous = process.env.AIDLC_QUESTION_RETENTION_DAYS;
    process.env.AIDLC_QUESTION_RETENTION_DAYS = "30";
    try {
      startedFrom("/aidlc compose --report scan.json");
    } finally {
      if (previous === undefined) delete process.env.AIDLC_QUESTION_RETENTION_DAYS;
      else process.env.AIDLC_QUESTION_RETENTION_DAYS = previous;
    }
    const { requests } = recorded(proj);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const request of requests) expect(request).toBe(RECORDED);
  });

  test("a composition with a task typed keeps the person's words on every Request row", () => {
    says(proj, "/aidlc compose tidy the sample widget code");
    const id = String(next(proj, ["compose", "tidy the sample widget code"]).message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    approves();
    create(proj, next(proj, ["--scope", "bugfix", "--request", id as string]));
    const { requests } = recorded(proj);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const request of requests) expect(request).toBe("/aidlc tidy the sample widget code");
  });

  // Its plan question is a copy of the request whose first copy is still kept.
  test("a request typed with no plan, answered on its plan question, keeps the person's words on every Request row", () => {
    says(proj, "/aidlc fix the sample date parser");
    const proposal = String(next(proj, ["--entry"]).message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(proposal).toBeDefined();
    const ask = next(proj, ["--propose", "bugfix", "--request", proposal as string]) as {
      scope_commands?: Array<{ scope: string; command: string }>;
    };
    const command = ask.scope_commands?.find((row) => row.scope === "bugfix")?.command;
    expect(command, JSON.stringify(ask)).toBeDefined();
    approves();
    create(proj, next(proj, (command as string).split(" next ")[1].split(" ").filter(Boolean)));
    const { requests } = recorded(proj);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const request of requests) expect(request).toBe("/aidlc fix the sample date parser");
  });
});

// Live on Claude Code: the person's request quoted an empty argument, which was
// the bug itself, and the plan question and the work's record dropped the quote
// marks. The request is their line as they typed it, quote marks included.
describe("the request keeps the quote marks the person typed", () => {
  const SLUGIT = `slugit "" prints an empty line, it should print the usage error and exit 2`;
  const SAVE = `fix the "Save" button, it saves nothing`;
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createOrchestrationTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  test("with no plan named, the plan question quotes their line with its quote marks", () => {
    says(proj, `/aidlc ${SLUGIT}`);
    const step = next(proj, [SLUGIT]);
    expect(step.message).toContain(`The person asked for new work: "${SLUGIT}"`);
    const id = String(step.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id, String(step.message)).toBeDefined();
    const question = next(proj, ["--request", id as string, "--propose", "bugfix"]) as { question?: string };
    expect(question.question, JSON.stringify(question)).toContain(`plan for: "${SLUGIT}"`);
  });

  // Live on opencode: a quoted phrase with a space in it.
  test("with no plan named, a quoted phrase inside the request keeps its quote marks", () => {
    const typed = `parseDuration throws on "1h 30m" (with a space) and on "45s"`;
    says(proj, `/aidlc ${typed}`);
    expect(next(proj, [typed]).message).toContain(`The person asked for new work: "${typed}"`);
  });

  test("with no plan named, the work the agent starts is recorded with their quote marks", () => {
    says(proj, `/aidlc ${SAVE}`);
    create(proj, next(proj, ["--scope", "bugfix", "--", "fix the Save button, it saves nothing"]));
    const record = recorded(proj);
    expect(record.description).toBe(SAVE);
    expect(record.project).toBe(SAVE);
    expect(record.requests.length).toBeGreaterThan(0);
    for (const request of record.requests) expect(request).toBe(`/aidlc ${SAVE}`);
  });

  test("a plan named first, the agent routing on it: the rest of their line keeps its quote marks", () => {
    says(proj, `/aidlc bugfix ${SLUGIT}`);
    create(proj, next(proj, ["bugfix", SLUGIT]));
    expect(recorded(proj).description).toBe(SLUGIT);
  });

  test("a plan named first, a request that ends in an empty argument keeps it", () => {
    const typed = `slugit should reject ""`;
    says(proj, `/aidlc bugfix ${typed}`);
    create(proj, next(proj, ["bugfix", typed]));
    expect(recorded(proj).description).toBe(typed);
  });

  test("a plan's name opening their request, the agent routing on no plan: the whole line keeps an ending empty argument", () => {
    says(proj, `/aidlc bugfix slugit should reject ""`);
    const step = next(proj, [`bugfix slugit should reject ""`]);
    expect(handedOn(proj, step.message, "next")).toBe(`bugfix slugit should reject ""`);
  });

  test("a plan named by its flag: the request keeps its quote marks", () => {
    says(proj, `/aidlc --scope bugfix ${SAVE}`);
    create(proj, next(proj, ["--scope", "bugfix", SAVE]));
    expect(recorded(proj).description).toBe(SAVE);
  });

  test("the agent runs next with nothing: the line it takes keeps its quote marks", () => {
    says(proj, `/aidlc ${SAVE}`);
    expect(next(proj, []).message).toContain(`The person asked for new work: "${SAVE}"`);
  });

  test("the request is the stretch of their line the parse read as it, as typed", () => {
    const cases: Array<[string, string | null]> = [
      [`"" prints an empty line`, `"" prints an empty line`],
      [`slugit prints ""`, `slugit prints ""`],
      [`--plan-approval off ${SAVE}`, SAVE],
      [`${SAVE} --plan-approval off`, SAVE],
      [`-- ${SAVE}`, SAVE],
      [`bugfix: ${SLUGIT}`, SLUGIT],
      [`fix  the\t"Save"\nbutton`, `fix  the\t"Save"\nbutton`],
      [`fix the\r\n\u00a0\u00a0"Save" button`, `fix the\n  "Save" button`],
      // Escapes are the person's characters too.
      [String.raw`say \"hi\" and one\ two`, String.raw`say \"hi\" and one\ two`],
      // One argument is that argument: the quotes around it only made it one.
      [`classic 'fix the "Save" button'`, `fix the "Save" button`],
      // Two stretches spell it: no reading of the line wins.
      ["--scope a a", null],
    ];
    for (const [typed, request] of cases) {
      const said = parseNextFlags(splitKiroCommandArgs(typed)).intent;
      expect(said, typed).toBeDefined();
      expect(requestAsTyped(said as string, typed), typed).toBe(request);
    }
  });
});

describe("the agent's words stay where the line is not the person's request", () => {
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createOrchestrationTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  test("a plain message last, not an /aidlc line", () => {
    says(proj, TYPED);
    const step = next(proj, [RETYPED]);
    expect(step.message).toContain(`The person asked for new work: "${RETYPED}"`);
  });

  test("a line naming another plan than the agent's call", () => {
    says(proj, `/aidlc poc ${TYPED}`);
    create(proj, next(proj, ["bugfix", RETYPED]));
    expect(recorded(proj).description).toBe(RETYPED);
  });

  // A flag they mistyped is not taken by `next`, which hands the agent the
  // correction; the agent's corrected call carries the request without it, and
  // that stays the request, not their line with the mistyped flag in it.
  test("a flag they mistyped, which the agent corrected", () => {
    says(proj, "/aidlc --plan-aprroval off add the export");
    const reading = next(proj, ["--plan-aprroval", "off", "add", "the", "export"]);
    expect(reading.kind, JSON.stringify(reading)).toBe("print");
    const step = next(proj, ["--plan-approval", "off", "add the export"]);
    expect(JSON.stringify(step)).not.toContain("--plan-aprroval");
    expect(step.message).toContain('"add the export"');
  });

  // Over work in hand their line is the request only while their turn is still
  // the record's latest row, as when the agent passes nothing.
  test("over work in hand, a row recorded since their line", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    says(proj, `/aidlc ${TYPED}`);
    appendAuditEntry("ERROR_LOGGED", { Details: "a row since their line" }, proj);
    const step = next(proj, [RETYPED]);
    const id = String(step.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id, String(step.message)).toBeDefined();
    expect(JSON.stringify(next(proj, ["--request", id as string]))).toContain(RETYPED);
  });
});

// AI-DLC's first command no longer carries the person's words (`next --entry`,
// the Claude Code skill's step 1): the engine reads their typed line from its
// own record. Where it has none (the hooks off, a run nobody attends, a chat
// whose latest message is no `/aidlc` line, no chat at all), only the agent has
// their words, and the step it gets has it hand them over in the request file.
// Whichever way, no command the skill or the engine has the agent run holds a
// word they typed: only the command, flags as typed, and the file's path.
describe("AI-DLC's first command carries none of the person's words", () => {
  const REQUEST = 'Fix the bug where formatPrice(0) returns an empty string instead of "$0.00"';
  const FILE = "aidlc/.aidlc-engine/request-text/request.txt";
  const RUN = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
  const NO_LINE_STEP = "AI-DLC has no copy of what the person typed in this chat. Write the words of their request, " +
    `exactly as they typed them, with your file tool to \`${FILE}\`, then run \`${RUN} --request-file ${FILE}\` and ` +
    "follow what it returns. Only their words go in the file: the plan, command word and flags they typed stay on " +
    "the command, before `--request-file`. When they typed nothing after the entry word, run " +
    `\`${RUN}\` with nothing after it and follow what it returns.`;
  const UNATTENDED = { AIDLC_UNATTENDED: "1" };
  const NO_CHAT = { AIDLC_SESSION_OVERRIDE: undefined };
  let proj: string;
  beforeEach(() => {
    resetAidlcEnv();
    proj = createOrchestrationTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  // The chat's env with `extra` on top; a key set to undefined is not there at all.
  function envWith(extra: Record<string, string | undefined>): Record<string, string | undefined> {
    const e = { ...env(), ...extra };
    for (const [key, value] of Object.entries(extra)) if (value === undefined) delete e[key];
    return e;
  }
  function run(args: string[], extra: Record<string, string | undefined> = {}, at = proj): { kind?: string; message?: string } {
    const r = runOrchestrateNext(ORCHESTRATE, at, args, { cwd: at, env: envWith(extra) });
    expect(r.directive, r.out).not.toBeNull();
    return r.directive as { kind?: string; message?: string };
  }
  function typed(prompt: string, extra: Record<string, string | undefined> = {}, at = proj, chat = SESSION): void {
    const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: at,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: chat, prompt }),
      env: { ...envWith(extra), CLAUDE_PROJECT_DIR: at, AIDLC_PROJECT_DIR: at },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
  }
  // The step followed: their words in the file, what else they typed on the command.
  function handOver(flags: string[], extra: Record<string, string | undefined> = {}): { kind?: string; message?: string } {
    mkdirSync(join(proj, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
    writeFileSync(join(proj, ...FILE.split("/")), REQUEST, "utf-8");
    return run([...flags, "--request-file", FILE], extra);
  }
  // Every command a step names for the agent: each span in backticks of every
  // string it carries that runs AI-DLC's own tool.
  function commands(step: unknown): string[] {
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(step);
    return strings.flatMap((text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]))
      .filter((span) => /^(?:bun |aidlc )/.test(span));
  }
  function holdsNoneOfTheirWords(step: unknown): void {
    const named = commands(step);
    expect(named.length, JSON.stringify(step)).toBeGreaterThan(0);
    for (const command of named) {
      for (const word of ["formatPrice", "empty string", "$0.00"]) expect(command, JSON.stringify(step)).not.toContain(word);
    }
  }
  const sameStep = (step: unknown): string => JSON.stringify(step).replace(/--request [0-9a-f]{8}/g, "--request <id>");
  const openWork = (): void => seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));

  test("after their typed /aidlc line, it is the bare next, which takes that line", () => {
    typed(`/aidlc ${REQUEST}`);
    const step = run(["--entry"]);
    expect(step.message).toContain(`The person asked for new work: "${REQUEST}"`);
    holdsNoneOfTheirWords(step);
    const bare = createOrchestrationTestProject();
    try {
      typed(`/aidlc ${REQUEST}`, {}, bare);
      expect(sameStep(run([], {}, bare))).toBe(sameStep(step));
    } finally {
      cleanupTestProject(bare);
    }
  });

  test("after their typed /aidlc line over work in hand, it is the bare next, which takes that line", () => {
    openWork();
    typed(`/aidlc ${REQUEST}`);
    const step = run(["--entry"]);
    holdsNoneOfTheirWords(step);
    const bare = createOrchestrationTestProject();
    try {
      seedStateFile(bare, join(FIXTURES_DIR, "state-mid-ideation.md"));
      typed(`/aidlc ${REQUEST}`, {}, bare);
      expect(sameStep(run([], {}, bare))).toBe(sameStep(step));
    } finally {
      cleanupTestProject(bare);
    }
    const kept = String(step.message).match(/next --request ([0-9a-f]{8})/)?.[1];
    expect(JSON.stringify(run(["--request", kept as string]))).toContain(JSON.stringify(REQUEST).slice(1, -1));
  });

  test("after /aidlc alone, it is the bare next", () => {
    typed("/aidlc");
    const step = run(["--entry"]);
    expect(step.message).not.toBe(NO_LINE_STEP);
    const bare = createOrchestrationTestProject();
    try {
      typed("/aidlc", {}, bare);
      expect(sameStep(run([], {}, bare))).toBe(sameStep(step));
    } finally {
      cleanupTestProject(bare);
    }
  });

  // `next` as the agent runs it through the dispatcher, the project's own folder read as <proj>.
  function dispatched(args: string[], extra: Record<string, string | undefined> = {}, at = proj): { kind?: string; message?: string } {
    const r = spawnSync(BUN, [DISPATCHER, "engine", "orchestrate", "next", "--project-dir", at, ...args], {
      cwd: at, env: envWith(extra), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout.split(at).join("<proj>")) as { kind?: string; message?: string };
  }
  // The same command in two projects set up alike: `next --entry` with `args` after it in one, `args` alone in the other.
  function enteredAndPassed(
    args: string[], setUp: (at: string) => void, extra: Record<string, string | undefined> = {},
  ): Array<{ kind?: string; message?: string }> {
    const entered = createOrchestrationTestProject();
    const passed = createOrchestrationTestProject();
    try {
      setUp(entered);
      setUp(passed);
      return [dispatched(["--entry", ...args], extra, entered), dispatched(args, extra, passed)];
    } finally {
      cleanupTestProject(entered);
      cleanupTestProject(passed);
    }
  }

  // What the agent puts after `--entry` (their line copied there, a flag of theirs) is not read where their line is
  // on record: the engine reads that line, so each kind gives what the line after next gives.
  const KINDS: Array<[string, string]> = [
    ["words", REQUEST], ["words with a plan flag", `--scope bugfix ${REQUEST}`], ["a flag alone", "--status"],
    ["a flag with a value", "--config trust"], ["a jump", "--stage reverse-engineering"],
    ["a command word", "intent list"], ["a plugin command", "plugin list --json"], ["a plan's name", "bugfix"],
  ];
  for (const work of ["fresh", "over work in hand"] as const) {
    test(`with their line on record, ${work}: what the agent put after it gives what that line after next gives, through the dispatcher`, () => {
      for (const [kind, line] of KINDS) {
        const [entered, passed] = enteredAndPassed(splitKiroCommandArgs(line), (at) => {
          if (work === "over work in hand") seedStateFile(at, join(FIXTURES_DIR, "state-mid-inception.md"));
          typed(`/aidlc ${line}`, {}, at);
        });
        expect(shape(entered), kind).toBe(shape(passed));
      }
    });
  }

  // Their line, not the agent's copy of it: `intent list` on record, the agent quoting it as one token after
  // `--entry` (as an agent did live), which run as passed would be new work called "intent list".
  for (const work of ["fresh", "over work in hand"] as const) {
    test(`with their line on record, ${work}: an agent's copy that reads otherwise is not what runs`, () => {
      const [entered, passed] = enteredAndPassed(["intent list"], (at) => {
        if (work === "over work in hand") seedStateFile(at, join(FIXTURES_DIR, "state-mid-inception.md"));
        typed("/aidlc intent list", {}, at);
      });
      const listed = createOrchestrationTestProject();
      try {
        if (work === "over work in hand") seedStateFile(listed, join(FIXTURES_DIR, "state-mid-inception.md"));
        typed("/aidlc intent list", {}, listed);
        expect(shape(entered)).toBe(shape(dispatched(["intent", "list"], {}, listed)));
      } finally {
        cleanupTestProject(listed);
      }
      expect(shape(entered)).not.toBe(shape(passed));
    });
  }

  // Where no line of theirs is on record, what the agent put after `--entry` is the command, run as it runs without
  // it: the request file it names is read, a status is a status.
  for (const work of ["fresh", "over work in hand"] as const) {
    test(`in a run nobody attends, ${work}: what the agent put after it runs as that command does, the request file read`, () => {
      for (const args of [["--request-file", FILE], ["--scope", "bugfix", "--request-file", FILE], ["--status"], ["--", REQUEST]]) {
        const [entered, passed] = enteredAndPassed(args, (at) => {
          if (work === "over work in hand") seedStateFile(at, join(FIXTURES_DIR, "state-mid-inception.md"));
          mkdirSync(join(at, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
          writeFileSync(join(at, ...FILE.split("/")), REQUEST, "utf-8");
        }, UNATTENDED);
        expect(shape(entered), args.join(" ")).toBe(shape(passed));
        if (work === "fresh" && args[0] === "--request-file") expect(JSON.stringify(entered)).toContain(JSON.stringify(REQUEST).slice(1, -1));
      }
    });
  }

  // Whether a line of theirs is on record is asked without reading the record: reading it brings a record from an
  // older State Version up to date, which a status never does.
  test("a status put after it over a record from an older State Version, a plain message last: the record stays as the status leaves it", () => {
    const path = seededStateFile(proj);
    const older = readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8")
      .replace(/^- \*\*State Version\*\*: .*$/m, "- **State Version**: 7");
    writeFileSync(path, older, "utf-8");
    typed("please look at the price formatting");
    expect(dispatched(["--entry", "--status"]).message).toStartWith(`Run \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine status")}\``);
    expect(readFileSync(path, "utf-8")).toBe(older);
    expect(readAuditShardEvents(proj).filter((row) => row.event === "STATE_UPGRADED")).toHaveLength(0);
  });

  // The restart line that names the kept request is t-hooks-off-step's, over an installed tree.
  test("with the hooks off, it hands the request file, and the hooks step it leads to holds none of their words", () => {
    const step = run(["--entry"]);
    expect(step).toEqual({ kind: "print", message: NO_LINE_STEP });
    holdsNoneOfTheirWords(step);
    const stopped = handOver([]);
    expect(stopped.message).toStartWith("Do not run AI-DLC's hook scripts yourself");
    holdsNoneOfTheirWords(stopped);
  });

  for (const [state, extra, before] of [
    ["in a run nobody attends", UNATTENDED, (prompt: string) => typed(prompt, UNATTENDED)],
    ["when the skill started with no typed line", {}, (prompt: string) => typed(prompt.replace(/^\/aidlc /, ""))],
    ["with no chat to read", NO_CHAT, (prompt: string) => typed(prompt)],
  ] as const) {
    for (const work of ["fresh", "over work in hand"] as const) {
      test(`${state}, ${work}: it hands the request file, and their words go on from it`, () => {
        if (work === "over work in hand") openWork();
        before(`/aidlc ${REQUEST}`);
        const step = run(["--entry"], extra);
        expect(step).toEqual({ kind: "print", message: NO_LINE_STEP });
        holdsNoneOfTheirWords(step);
        const followed = handOver([], extra);
        holdsNoneOfTheirWords(followed);
        // Over work in hand the engine keeps their words for the question where they belong.
        const kept = String(followed.message).match(/next --request ([0-9a-f]{8})/)?.[1];
        const theirs = work === "fresh" ? followed : run(["--request", kept as string], extra);
        expect(JSON.stringify(theirs)).toContain(JSON.stringify(REQUEST).slice(1, -1));
        holdsNoneOfTheirWords(theirs);
      });
    }
  }

  test("a flag they typed beside their words stays on the command, and only their words are in the file", () => {
    typed(`/aidlc --scope bugfix ${REQUEST}`, UNATTENDED);
    expect(run(["--entry"], UNATTENDED)).toEqual({ kind: "print", message: NO_LINE_STEP });
    const created = handOver(["--scope", "bugfix"], UNATTENDED);
    expect(created.message).toContain("intent create --scope bugfix --request ");
    holdsNoneOfTheirWords(created);
  });

  // A reply typed in plain chat while AI-DLC waits on a question that reads the words as they were passed: the
  // engine hands it on from its record as the one argument the agent would have passed, so it meets what those words
  // meet, never a new request made of the reply.
  const OTHER_CHAT = "01995000-7a11-7000-8000-0000000000d2";
  const THIRD_CHAT = "01995000-7a11-7000-8000-0000000000d3";
  // The record keeps whole seconds, and no person replies within the second they typed their line, so the reply
  // lands in a later one.
  function laterSecond(): void {
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) Bun.sleepSync(25);
  }
  type PlanQuestion = { kind?: string; scope_commands?: Array<{ scope: string; command: string }> };
  // The plan question for their request, proposing `plan` (`compose`: the tailored-plan offer), with `settings`
  // typed before the request.
  function planQuestionOpen(settings = "", plan = "bugfix"): PlanQuestion {
    typed(`/aidlc ${settings}${REQUEST}`);
    const id = String(run([]).message).match(/--request ([0-9a-f]{8})/)?.[1];
    const ask = run(["--propose", plan, "--request", id as string]);
    expect(ask.kind).toBe("ask");
    laterSecond();
    return ask as PlanQuestion;
  }
  // The arguments of the command the plan question gave for `plan`.
  function choiceFor(ask: PlanQuestion, plan: string): string[] {
    const command = ask.scope_commands?.find((row) => row.scope === plan)?.command;
    expect(command, JSON.stringify(ask)).toBeDefined();
    return (command as string).replace(`${RUN} `, "").split(" ");
  }
  // What the step of that command gives where a plan's name took the reply: the same, and the request it starts,
  // handed to an agent that may never have seen the question, to name the work and say which request it started.
  function startedBy(ask: PlanQuestion, plan: string, extra: Record<string, string | undefined> = {}): { kind?: string; message?: string } {
    const own = run(choiceFor(ask, plan), extra);
    expect(own.message).toContain(" Replace `--label`");
    const starts = ` This starts the request the plan question asked about: "${REQUEST}". Say in your own words which request it starts.`;
    return { ...own, message: String(own.message).replace(" Replace `--label`", `${starts} Replace \`--label\``) };
  }
  // The plan question for their request asked as separate new work beside the work in hand (the routing question's
  // separate-work answer, then the plan proposed), in a later second than anything before it, with `settings` typed
  // before the request. With a setting typed, the first `next` asks the routing question at once.
  function newWorkPlanQuestion(settings = ""): PlanQuestion {
    typed(`/aidlc ${settings}${REQUEST}`);
    const first = run([]) as { message?: string; choices?: Array<{ label: string; command?: string }> };
    const kept = String(first.message).match(/next --request ([0-9a-f]{8})/)?.[1];
    const routing = (kept === undefined ? first : run(["--request", kept])) as { choices?: Array<{ label: string; command?: string }> };
    const separate = routing.choices?.find((choice) => choice.label === "Separate new piece of work")?.command;
    expect(separate, JSON.stringify(routing)).toBeDefined();
    laterSecond();
    typed("2");
    const id = String(run((separate as string).replace(`${RUN} `, "").split(" ")).message).match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
    // The agent proposes in a later second than the routing answer, as a live run does.
    laterSecond();
    const ask = run(["--propose", "bugfix", "--request", id as string]) as PlanQuestion;
    expect(ask.kind).toBe("ask");
    laterSecond();
    return ask;
  }
  // The work in hand's own stage question, asked now: the stage started and its question logged.
  function stageQuestionOpen(): void {
    appendAuditEntry("STAGE_STARTED", { Stage: "feasibility" }, proj);
    const asked = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-log.ts"), "decision", "--stage", "feasibility",
      "--decision", "Which shape should the first cut take?", "--options", "poc,mvp", "--project-dir", proj], {
      cwd: proj, env: envWith({}), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
    laterSecond();
  }
  function routingQuestionOpen(): void {
    openWork();
    typed(`/aidlc ${REQUEST}`);
    const id = String(run([]).message).match(/next --request ([0-9a-f]{8})/)?.[1];
    expect(JSON.stringify(run(["--request", id as string]))).toContain("You said:");
    laterSecond();
  }
  // Work another chat started, two pieces by default, none selected in this one.
  function workHereNotSelected(labels = ["price fix", "tax rounding"]): void {
    removeWorkspaceRecord(proj);
    for (const label of labels) {
      const r = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "intent-create", "--scope", "bugfix",
        "--label", label, "--arguments", `fix the ${label}`, "--project-dir", proj], {
        cwd: proj, env: envWith({ AIDLC_SESSION_OVERRIDE: OTHER_CHAT }), encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    }
    rmSync(join(proj, "aidlc", "spaces", "default", "intents", "active-intent"), { force: true });
    laterSecond();
  }

  test("a plain reply while the plan question waits goes to that question, with its own commands", () => {
    planQuestionOpen();
    typed("Go ahead");
    const step = run(["--entry"]);
    expect(step.message).toStartWith("The person has not answered the plan question they were asked about");
    expect(handedOn(proj, step.message, "next")).toBe("Go ahead");
    holdsNoneOfTheirWords(step);
    for (const command of commands(step)) expect(command).not.toContain("Go ahead");
  });

  // The commands that step names are the question's own, the settings typed with the request on each, so the work
  // started from a reply in plain words has them.
  const TYPED_SETTINGS = "--depth comprehensive --guard-policy strict";
  const recordField = (field: string): string => {
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const dir = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    return getField(readFileSync(join(intents, dir, "aidlc-state.md"), "utf-8"), field) ?? "";
  };
  for (const [where, ask] of [
    ["with no work in hand", () => planQuestionOpen(`${TYPED_SETTINGS} `)],
    ["beside work in hand", () => { openWork(); return newWorkPlanQuestion(`${TYPED_SETTINGS} `); }],
  ] as const) {
    test(`a plain reply while the plan question waits, ${where}: its go-ahead command keeps the settings typed with the request`, () => {
      const asked = ask() as PlanQuestion & { confirm_command?: string };
      typed("Go ahead");
      const step = run(["--entry"]);
      const command = String(asked.confirm_command);
      expect(command).toContain(TYPED_SETTINGS);
      expect(step.message).toContain(`\`${command}\``);
      create(proj, run(command.replace(`${RUN} `, "").split(" ")));
      expect(recordField("Guard Policy")).toBe("strict (set by you)");
      expect(recordField("Depth")).toBe("Comprehensive");
    });

    test(`a plain reply while the plan question waits, ${where}: its tailored-plan command keeps the settings typed with the request`, () => {
      const asked = ask() as PlanQuestion & { compose_command?: string };
      typed("Go ahead");
      const step = run(["--entry"]);
      const command = String(asked.compose_command);
      expect(command).toContain(TYPED_SETTINGS);
      expect(step.message).toContain(`\`${command}\``);
      const dispatch = run(command.replace(`${RUN} `, "").split(" "));
      expect(dispatch.message).toContain(`This request carries ${TYPED_SETTINGS}: add exactly that to the approval's`);
      const approval = String(dispatch.message).match(/On approval, run `next (--scope <scopeName> --request [0-9a-f]{8})`/)?.[1];
      expect(approval, String(dispatch.message)).toBeDefined();
      create(proj, run([...(approval as string).replace("<scopeName>", "bugfix").split(" "), ...TYPED_SETTINGS.split(" ")]));
      expect(recordField("Guard Policy")).toBe("strict (set by you)");
      expect(recordField("Depth")).toBe("Comprehensive");
    });
  }

  // The team's locked strict outranks a lower setting typed with the request, never the request: the step's commands
  // carry the settings typed with it, and the work starts at the team's strict with the others.
  const teamLocksStrict = (): string => {
    const team = join(proj, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(team, readFileSync(team, "utf-8").replace("## Guard Policy\n", "## Guard Policy\n\nMode: strict\n"), "utf-8");
    return team;
  };
  // The start of the team's line, whichever setting it names: its words are the setter's to pin.
  const teamLine = (team: string): string => `Your team set Guard Policy to strict in ${team}`;
  // How often a line is said across the steps the person and the agent read.
  const timesSaid = (line: string, steps: unknown[]): number =>
    steps.reduce<number>((count, step) => count + JSON.stringify(step).split(JSON.stringify(line).slice(1, -1)).length - 1, 0);
  for (const lowering of ["--guard-policy relaxed", "--plan-approval off"]) {
    test(`a plain reply while the plan question waits, the team's strict locked, ${lowering} typed: the work starts at the team's strict`, () => {
      const team = teamLocksStrict();
      const asked = planQuestionOpen(`--depth comprehensive ${lowering} `);
      typed("Go ahead");
      const step = run(["--entry"]);
      const command = String(step.message).match(/run the command it gave for their choice: `[^`]*? next (--scope [^`]+)`/)?.[1];
      expect(command, String(step.message)).toBeDefined();
      const go = run((command as string).split(" "));
      create(proj, go);
      expect(recordField("Guard Policy")).toBe("strict (from team.md)");
      expect(recordField("Plan Approval")).toStartWith("on ");
      expect(recordField("Depth")).toBe("Comprehensive");
      expect(timesSaid(teamLine(team), [asked, step, go, run([]), run([])])).toBe(1);
    });
  }

  // Every other answer that starts the work, with no work in hand and beside it, and a plan named with the request:
  // the work starts at the team's strict, nothing is refused, and the team's line is said once.
  describe("under a team's locked strict, a lower setting typed with a request", () => {
    for (const lowering of ["--guard-policy relaxed", "--plan-approval off"]) {
      for (const [where, ask] of [
        ["with no work in hand", () => planQuestionOpen(`${lowering} `)],
        ["beside work in hand", () => { openWork(); return newWorkPlanQuestion(`${lowering} `); }],
      ] as const) {
        const answers: Array<[string, (asked: PlanQuestion & { confirm_command?: string; compose_command?: string }) => Array<{ kind?: string; message?: string }>]> = [
          ["the question's own go-ahead", (asked) => {
            typed("Go ahead");
            return [run(String(asked.confirm_command).replace(`${RUN} `, "").split(" "))];
          }],
          ["the plan's name typed as the reply", () => { typed("bugfix"); return [run(["--entry"])]; }],
          ["a plain reply", () => {
            typed("Go ahead");
            const step = run(["--entry"]);
            const command = String(step.message).match(/run the command it gave for their choice: `[^`]*? next (--scope [^`]+)`/)?.[1];
            expect(command, String(step.message)).toBeDefined();
            return [step, run((command as string).split(" "))];
          }],
          ["the tailored plan approved", (asked) => {
            typed("Tailor a plan to this task");
            const dispatch = run(String(asked.compose_command).replace(`${RUN} `, "").split(" "));
            const approval = String(dispatch.message).match(/On approval, run `next (--scope <scopeName> --request [0-9a-f]{8})`/)?.[1];
            expect(approval, String(dispatch.message)).toBeDefined();
            laterSecond();
            typed("Approve");
            return [dispatch, run([...(approval as string).replace("<scopeName>", "bugfix").split(" "), ...lowering.split(" ")])];
          }],
        ];
        // With no work in hand, the plain reply is the case above.
        for (const [answer, answered] of answers.filter(([name]) => where === "beside work in hand" || name !== "a plain reply")) {
          test(`the team's strict locked, ${lowering} typed with the request ${where}, ${answer}: the work starts at the team's strict`, () => {
            const team = teamLocksStrict();
            const asked = ask() as PlanQuestion & { confirm_command?: string; compose_command?: string };
            const steps = answered(asked);
            create(proj, steps[steps.length - 1]);
            expect(recordField("Guard Policy")).toBe("strict (from team.md)");
            expect(recordField("Plan Approval")).toStartWith("on ");
            expect(timesSaid(teamLine(team), [asked, ...steps, run([]), run([])])).toBe(1);
          });
        }
      }
      test(`the team's strict locked, ${lowering} typed with a request that names its plan: the work starts at the team's strict`, () => {
        const team = teamLocksStrict();
        typed(`/aidlc --scope bugfix ${lowering} ${REQUEST}`);
        const step = run(["--entry"]);
        create(proj, step);
        expect(recordField("Guard Policy")).toBe("strict (from team.md)");
        expect(recordField("Plan Approval")).toStartWith("on ");
        expect(timesSaid(teamLine(team), [step, run([]), run([])])).toBe(1);
      });
    }
  });

  test("a plain reply while the routing question waits goes to that question, with its own commands", () => {
    routingQuestionOpen();
    typed("2");
    const step = run(["--entry"]);
    expect(step.message).toStartWith("The person has not answered the question about where their words belong");
    expect(handedOn(proj, step.message, "next")).toBe("2");
    holdsNoneOfTheirWords(step);
  });

  test("a plain message with work here and none selected gets the reading that comes before any question", () => {
    workHereNotSelected();
    typed(REQUEST);
    const step = run(["--entry"]);
    expect(step.kind, JSON.stringify(step).slice(0, 300)).toBe("print");
    expect(step.message).toContain("and none is selected in this chat. Read the person's words.");
    holdsNoneOfTheirWords(step);
    const kept = String(step.message).match(/next --request ([0-9a-f]{8})/)?.[1];
    expect(JSON.stringify(run(["--request", kept as string]))).toContain(JSON.stringify(REQUEST).slice(1, -1));
  });

  // A plan's name alone is the plan question's answer: it starts the request that question asked about, on that
  // plan, as the question's own command for it does, and nobody is asked what to work on.
  for (const plan of ["bugfix", "express"]) {
    test(`${plan} alone as the reply while the plan question waits starts its request on ${plan}, as that choice's command does`, () => {
      const ask = planQuestionOpen();
      typed(plan);
      const step = run(["--entry"]);
      expect(step).toEqual(startedBy(ask, plan));
      expect(step.message).toContain(`intent create --scope ${plan} --request `);
      holdsNoneOfTheirWords(step);
      create(proj, step);
      expect(recorded(proj).description).toBe(REQUEST);
    });
  }

  test("a plan's name alone as the reply from a second chat starts the request the question asked about, and the step names it", () => {
    const ask = planQuestionOpen();
    const second = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
    typed("feature", second, proj, OTHER_CHAT);
    const step = run(["--entry"], second);
    expect(step).toEqual(startedBy(ask, "feature", second));
    expect(step.message).toContain(`This starts the request the plan question asked about: "${REQUEST}".`);
    create(proj, step);
    expect(recorded(proj).description).toBe(REQUEST);
  });

  // The settings ride every plan; a stage change only the plans that have that stage, as their rows carry it.
  for (const [plan, takes] of [["feature", true], ["bugfix", false]] as const) {
    test(`${plan} alone as the reply carries what its row carries of the settings and stage changes typed with the request`, () => {
      const ask = planQuestionOpen("--depth minimal --skip market-research ");
      typed(plan);
      const step = run(["--entry"]);
      expect(step).toEqual(startedBy(ask, plan));
      expect(step.message).toContain("--depth minimal");
      expect(String(step.message).includes("--skip market-research")).toBe(takes);
    });
  }

  test("a plan's name alone as the reply carries the review level typed with the request, as its row does", () => {
    const ask = planQuestionOpen("--review none ");
    typed("feature");
    const step = run(["--entry"]);
    expect(step).toEqual(startedBy(ask, "feature"));
    expect(step.message).toContain("--review none");
  });

  test("a plan's name alone as the reply to the tailored-plan offer starts the request on that plan", () => {
    const ask = planQuestionOpen("", "compose");
    typed("bugfix");
    expect(run(["--entry"])).toEqual(startedBy(ask, "bugfix"));
  });

  test("a plan's name alone as the reply to the plan question for new work beside work in hand starts that new work", () => {
    openWork();
    const ask = newWorkPlanQuestion();
    typed("express");
    const step = run(["--entry"]);
    expect(step).toEqual(startedBy(ask, "express"));
    expect(step.message).toContain("intent create --scope express --request ");
  });

  // The plan question asked after the work's own question is the one on top: the plan's name typed from a new chat
  // answers it, whether the work waits at its approval or on its stage's question.
  test("a plan's name alone from a new chat, the plan question asked while the work waits at its approval, starts that new work", () => {
    openWork();
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8").replace("- [-] feasibility", "- [?] feasibility"), "utf-8");
    appendAuditEntry("STAGE_STARTED", { Stage: "feasibility" }, proj);
    appendAuditEntry("STAGE_AWAITING_APPROVAL", { Stage: "feasibility" }, proj);
    laterSecond();
    const ask = newWorkPlanQuestion();
    const second = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
    typed("express", second, proj, OTHER_CHAT);
    const step = run(["--entry"], second);
    expect(step).toEqual(startedBy(ask, "express", second));
    expect(step.message).toContain("intent create --scope express --request ");
  });

  test("a plan's name alone from a new chat, the plan question asked after the work's own stage question, starts that new work", () => {
    openWork();
    stageQuestionOpen();
    const ask = newWorkPlanQuestion();
    const second = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
    typed("poc", second, proj, OTHER_CHAT);
    const step = run(["--entry"], second);
    expect(step).toEqual(startedBy(ask, "poc", second));
    expect(step.message).toContain("intent create --scope poc --request ");
  });

  test("a plan's name alone from a new chat, the plan question asked beside finished work, starts that new work", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
    typed(`/aidlc ${REQUEST}`);
    const id = String(run(["--entry"]).message).match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    laterSecond();
    const ask = run(["--propose", "bugfix", "--request", id as string]) as PlanQuestion;
    expect(ask.kind).toBe("ask");
    laterSecond();
    const second = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
    typed("express", second, proj, OTHER_CHAT);
    const step = run(["--entry"], second);
    expect(step).toEqual(startedBy(ask, "express", second));
    expect(step.message).toContain("intent create --scope express --request ");
  });

  test("a plan's name typed before the plan question was asked meets what that choice's command meets", () => {
    typed(`/aidlc ${REQUEST}`);
    const id = String(run([]).message).match(/--request ([0-9a-f]{8})/)?.[1];
    laterSecond();
    typed("bugfix");
    laterSecond();
    const ask = run(["--propose", "bugfix", "--request", id as string]) as PlanQuestion;
    const step = run(["--entry"]);
    expect(step).toEqual(run(choiceFor(ask, "bugfix")));
    expect(step.message).toStartWith("Nothing was started: the person has not answered the plan question yet");
  });

  // Where the line is not the plan question's answer by its shape alone, or which question it answers cannot be told,
  // it reaches `next` as the arguments it came as, and planNamedReply takes no part: the agent's own `next <plan>`, an
  // /aidlc line of it, a plan's name and more words, an older request's plan question still kept, a routing question
  // open, a question the work asked after the plan question.
  test("the agent passing a plan's name, or an /aidlc line of it, while the plan question waits still asks what the work is for", () => {
    planQuestionOpen();
    typed("bugfix");
    expect(run(["bugfix"]).message).toStartWith("The person picked the `bugfix` plan");
    laterSecond();
    typed("/aidlc bugfix");
    expect(run(["--entry"]).message).toStartWith("The person picked the `bugfix` plan");
  });

  test("a plan's name and more words as the reply while the plan question waits gets the step that reads both ways", () => {
    planQuestionOpen();
    typed("bugfix please");
    expect(run(["--entry"]).message).toStartWith("`bugfix` is the name of a plan and also the first word of what the person typed");
  });

  test("a plan's name alone while an older request's plan question is still kept picks neither request", () => {
    planQuestionOpen();
    typed("/aidlc add a shout option that prints the greeting in capitals");
    const newer = run(["--entry"]);
    const other = String(newer.message).match(/next (--request-file \S+?)`/)?.[1];
    expect(other, String(newer.message)).toBeDefined();
    const id = String(run((other as string).split(" ")).message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(run(["--propose", "bugfix", "--request", id as string]).kind).toBe("ask");
    laterSecond();
    typed("bugfix");
    expect(run(["--entry"]).message).toStartWith("The person picked the `bugfix` plan");
  });

  // A plan question the person left behind, rewording that request or dropping it for another one whose work then
  // started, has been overtaken by that work: it no longer counts as one still waiting, so the plan question asked
  // after it is the only one, and a reply from a new chat answers that one. Its own commands still answer it.
  const OLDER = "add a farewell message when the greeter exits";
  const REWORDED = "add a farewell message when the greeter exits, in the same style as the greeting";
  const ANOTHER = "add a whisper option that prints the greeting in lower case";
  const WAITS = "has not answered the plan question";
  const finishedWork = (): void => seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
  const OVERTAKEN = [
    ["reworded before any work was here", (): void => {}, REWORDED],
    ["dropped beside work in progress", openWork, ANOTHER],
    ["dropped beside finished work", finishedWork, ANOTHER],
  ] as const;
  type Step = PlanQuestion & { message?: string; choices?: Array<{ label: string; command?: string }> };
  // The plan question for `words` typed in `chat`, wherever the project stands, the agent following each step as it
  // reads it: words beside a plan question still waiting are something else, words beside work in hand are separate
  // new work, and the agent proposes bugfix.
  function planQuestionFor(words: string, chat = SESSION): PlanQuestion {
    const extra = { AIDLC_SESSION_OVERRIDE: chat };
    typed(`/aidlc ${words}`, extra, proj, chat);
    let step = run(["--entry"], extra) as Step;
    for (let hop = 0; hop < 6; hop++) {
      const message = String(step.message ?? "");
      const separate = step.choices?.find((choice) => choice.label === "Separate new piece of work")?.command;
      if (separate !== undefined) {
        laterSecond();
        typed("2", extra, proj, chat);
        step = run(separate.replace(`${RUN} `, "").split(" "), extra) as Step;
        continue;
      }
      if (step.kind === "ask") {
        laterSecond();
        return step;
      }
      const other = message.startsWith(`The person ${WAITS}`) ? message.match(/next (--request-file \S+?)`/)?.[1] : undefined;
      const propose = message.match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
      const kept = message.match(/next --request ([0-9a-f]{8})/)?.[1];
      if (other !== undefined) step = run(other.split(" "), extra) as Step;
      else if (propose !== undefined) {
        laterSecond();
        step = run(["--propose", "bugfix", "--request", propose], extra) as Step;
      } else {
        expect(kept, message.slice(0, 400)).toBeDefined();
        step = run(["--request", kept as string], extra) as Step;
      }
    }
    throw new Error(`no plan question for ${words}`);
  }
  // The person picks `plan` on the plan question in `chat`, and the agent there runs the creation it returns.
  function startIn(ask: PlanQuestion, plan: string, chat = SESSION): void {
    const extra = { AIDLC_SESSION_OVERRIDE: chat };
    typed(plan, extra, proj, chat);
    create(proj, run(choiceFor(ask, plan), extra), extra);
    laterSecond();
  }
  // The older request's plan question left behind as `way` says and a newer request started; then the plan question
  // for the latest request, beside that work.
  function overtakenThenAsked(setup: () => void, newer: string): { older: PlanQuestion; latest: PlanQuestion } {
    setup();
    const older = planQuestionFor(OLDER);
    startIn(planQuestionFor(newer), "bugfix");
    return { older, latest: planQuestionFor(REQUEST) };
  }
  // The request each piece of work here was started with.
  function startedRequests(): string[] {
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    return readdirSync(intents).filter((name) => existsSync(join(intents, name, "project-description.json")))
      .map((name) => JSON.parse(readFileSync(join(intents, name, "project-description.json"), "utf-8")) as string);
  }
  const NEW_CHAT = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
  const askedAbout = (words: string): string => `The person ${WAITS} they were asked about "${words}"`;
  // What words over work in hand get first; a plain reply with no question waiting gets NO_LINE_STEP.
  const WORDS_OVER_WORK = /^Work is in progress\b.*the person's words may ask/s;

  for (const [way, setup, newer] of OVERTAKEN) {
    test(`a plan's name alone from a new chat starts the latest plan question's request, an earlier one ${way} and overtaken by the work started since`, () => {
      const { latest } = overtakenThenAsked(setup, newer);
      typed("express", NEW_CHAT, proj, OTHER_CHAT);
      const step = run(["--entry"], NEW_CHAT);
      expect(step).toEqual(startedBy(latest, "express", NEW_CHAT));
      create(proj, step, NEW_CHAT);
      expect(startedRequests()).toContain(REQUEST);
    });

    test(`a plain reply from a new chat gets the step naming the latest plan question's request, an earlier one ${way} and overtaken by the work started since`, () => {
      const { latest } = overtakenThenAsked(setup, newer);
      typed("Yes, go ahead with that", NEW_CHAT, proj, OTHER_CHAT);
      const step = run(["--entry"], NEW_CHAT);
      expect(step.message).toStartWith(askedAbout(REQUEST));
      expect(step.message).toContain(`next ${choiceFor(latest, "bugfix").join(" ")}\``);
    });

    test(`a request ${way}: once a later one has started, their words in a new chat and their next request no longer meet its plan question`, () => {
      setup();
      planQuestionFor(OLDER);
      startIn(planQuestionFor(newer), "bugfix");
      typed("carry on", NEW_CHAT, proj, OTHER_CHAT);
      expect(run(["--entry"], NEW_CHAT)).toEqual({ kind: "print", message: NO_LINE_STEP });
      typed(`/aidlc ${REQUEST}`);
      const words = run([]);
      expect(words.message).toMatch(WORDS_OVER_WORK);
      expect(words.message).toMatch(/next --request [0-9a-f]{8}`/);
    });
  }

  test("with question-retention-days set, a plan's name alone from a new chat starts the latest plan question's request, an earlier one overtaken by the work started since", () => {
    const previous = process.env.AIDLC_QUESTION_RETENTION_DAYS;
    process.env.AIDLC_QUESTION_RETENTION_DAYS = "30";
    try {
      const { latest } = overtakenThenAsked(openWork, ANOTHER);
      typed("express", NEW_CHAT, proj, OTHER_CHAT);
      expect(run(["--entry"], NEW_CHAT)).toEqual(startedBy(latest, "express", NEW_CHAT));
    } finally {
      if (previous === undefined) delete process.env.AIDLC_QUESTION_RETENTION_DAYS;
      else process.env.AIDLC_QUESTION_RETENTION_DAYS = previous;
    }
  });

  // A request parked in its own chat, not dropped: the engine cannot tell the two apart, so once a later request has
  // started in another chat it is overtaken the same way, and its own chat's commands still start it.
  test("a request parked in its own chat while a later one starts in another: a plain reply from a new chat gets the ordinary step, and its own command there still starts it", () => {
    openWork();
    const parked = planQuestionFor(OLDER);
    startIn(planQuestionFor(ANOTHER, OTHER_CHAT), "bugfix", OTHER_CHAT);
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("Yes, go ahead with that", third, proj, THIRD_CHAT);
    expect(run(["--entry"], third)).toEqual({ kind: "print", message: NO_LINE_STEP });
    typed("bugfix");
    const own = run(choiceFor(parked, "bugfix"));
    expect(own.message).toContain(`intent create ${choiceFor(parked, "bugfix").join(" ")}`);
    create(proj, own);
    expect(startedRequests()).toEqual(expect.arrayContaining([OLDER, ANOTHER]));
  });

  // Only a plan question asked before the request that started work is overtaken by it.
  test("an older request started while a later one's plan question waits in another chat: a plain reply from a new chat gets the step naming the later one", () => {
    const older = planQuestionFor(OLDER);
    planQuestionFor(REQUEST, OTHER_CHAT);
    startIn(older, "bugfix");
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("Yes, go ahead with that", third, proj, THIRD_CHAT);
    expect(run(["--entry"], third).message).toStartWith(askedAbout(REQUEST));
  });

  test("a request asked in another chat while an earlier one waited for its plan to be proposed is still the one waiting once the earlier one starts", () => {
    typed(`/aidlc ${OLDER}`);
    const id = String(run([]).message).match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    laterSecond();
    planQuestionFor(REQUEST, OTHER_CHAT);
    const older = run(["--propose", "bugfix", "--request", id as string]);
    expect(older.kind).toBe("ask");
    laterSecond();
    startIn(older, "bugfix");
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("Yes, go ahead with that", third, proj, THIRD_CHAT);
    expect(run(["--entry"], third).message).toStartWith(askedAbout(REQUEST));
  });

  // With question-retention-days set, a request's first copy can expire while its plan question is kept; nothing then
  // tells which questions were asked before that request, so none is taken as overtaken by it.
  test("a request asked in another chat is still the one waiting once an earlier one starts whose first copy has expired", () => {
    const previous = process.env.AIDLC_QUESTION_RETENTION_DAYS;
    process.env.AIDLC_QUESTION_RETENTION_DAYS = "1";
    try {
      expiredFirstCopy();
    } finally {
      if (previous === undefined) delete process.env.AIDLC_QUESTION_RETENTION_DAYS;
      else process.env.AIDLC_QUESTION_RETENTION_DAYS = previous;
    }
  });
  function expiredFirstCopy(): void {
    typed(`/aidlc ${OLDER}`);
    const id = String(run([]).message).match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    laterSecond();
    planQuestionFor(REQUEST, OTHER_CHAT);
    const older = run(["--propose", "bugfix", "--request", id as string]);
    expect(older.kind).toBe("ask");
    laterSecond();
    rmSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "questions", `${id}.json`));
    startIn(older, "bugfix");
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("Yes, go ahead with that", third, proj, THIRD_CHAT);
    expect(run(["--entry"], third).message).toStartWith(askedAbout(REQUEST));
  }

  test("two plan questions still waiting beside work in progress, nothing started since: a plan's name alone from a new chat picks neither request", () => {
    openWork();
    planQuestionFor(OLDER);
    planQuestionFor(REQUEST, OTHER_CHAT);
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("express", third, proj, THIRD_CHAT);
    const step = run(["--entry"], third);
    expect(JSON.stringify(step)).not.toContain("intent create");
    expect(sameStep(step)).toBe(sameStep(run(["express"], third)));
  });

  // Work a teammate started arrives with no question of this checkout behind it, so it overtakes none of them.
  test("two plan questions still waiting, then work listed that no question here started: a plan's name alone from a new chat picks neither request", () => {
    planQuestionFor(OLDER);
    planQuestionFor(REQUEST);
    workHereNotSelected(["price fix"]);
    const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
    typed("express", third, proj, THIRD_CHAT);
    const step = run(["--entry"], third);
    expect(JSON.stringify(step)).not.toContain("intent create");
    expect(sameStep(step)).toBe(sameStep(run(["express"], third)));
  });

  test("a plan's name alone while a question the work asked after the plan question waits gets what that name passed by the agent gets", () => {
    openWork();
    newWorkPlanQuestion();
    stageQuestionOpen();
    const second = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };
    typed("poc", second, proj, OTHER_CHAT);
    const step = run(["--entry"], second);
    expect(JSON.stringify(step)).not.toContain("intent create");
    expect(sameStep(step)).toBe(sameStep(run(["poc"], second)));
  });

  test("a plan's name alone while the routing question waits gets what that name passed by the agent gets", () => {
    routingQuestionOpen();
    typed("bugfix");
    const step = run(["--entry"]);
    expect(JSON.stringify(step)).not.toContain("intent create");
    expect(sameStep(step)).toBe(sameStep(run(["bugfix"])));
  });

  // With no work selected, a new chat is asked which work to carry on, by the work's names. A plan's name that is
  // also one of those names answers either question, so it goes on as passed; any other plan's name answers the plan
  // question.
  for (const [reply, picks] of [["security-patch", true], ["express", false]] as const) {
    test(`${reply} alone from a new chat shown the work to pick, ${picks ? "the name of listed work" : "naming no listed work"}, while another chat's plan question waits ${picks ? "gets what that name passed by the agent gets" : "starts that request"}`, () => {
      workHereNotSelected(["security patch", "tax rounding"]);
      const ask = newWorkPlanQuestion();
      const third = { AIDLC_SESSION_OVERRIDE: THIRD_CHAT };
      typed("/aidlc", third, proj, THIRD_CHAT);
      expect(JSON.stringify(run(["--entry"], third))).toContain("Pick one to carry on.");
      laterSecond();
      typed(reply, third, proj, THIRD_CHAT);
      const step = run(["--entry"], third);
      if (picks) {
        expect(JSON.stringify(step)).not.toContain("intent create");
        expect(sameStep(step)).toBe(sameStep(run([reply], third)));
      } else {
        expect(step).toEqual(startedBy(ask, reply, third));
      }
    });
  }

  // A plan's name the agent sends as a switch while the plan question for separate new work is the question on top of
  // the work in hand may pick the plan for that request or ask for the work to move: the agent gets one step that
  // reads which, with that question's own command for the plan and the switch, and the work keeps its plan until one
  // of them runs. A --scope typed on the person's own line, and one sent with no plan question on top, switch at once.
  const SWITCH = `Run \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine scope change --scope express")}\` to change scope`;
  const WORK = "Test widget feature for e-commerce platform";
  function readsWhich(ask: PlanQuestion): { kind: string; message: string } {
    return {
      kind: "print",
      message: `This command names the \`express\` plan for the work on "${WORK}" (on the \`feature\` plan), while the ` +
        `person's separate request "${REQUEST}" still waits for its plan: a plan's name here may pick the plan for that ` +
        "request or ask for this work to move. Read what they meant. To start that request on the `express` plan, run " +
        `\`${RUN} ${choiceFor(ask, "express").join(" ")}\` and follow what it returns. For the work on "${WORK}" to move ` +
        `to the \`express\` plan, run \`${RUN} --scope express\` again: it now moves the work; follow what it returns. ` +
        "If you cannot tell which they meant, ask them once in plain words, then run the command for their answer.",
    };
  }
  const scopeNow = (): string => getField(readFileSync(seededStateFile(proj), "utf-8"), "Scope") ?? "";
  const SECOND = { AIDLC_SESSION_OVERRIDE: OTHER_CHAT };

  test("a plan's name the agent sends as a switch while the plan question for new work waits gets the step that reads which, and the work keeps its plan", () => {
    openWork();
    const ask = newWorkPlanQuestion();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express"], SECOND)).toEqual(readsWhich(ask));
    expect(scopeNow()).toBe("feature");
    // The request's own command starts that request; the switch, sent again, switches without the step.
    expect(run(choiceFor(ask, "express"), SECOND).message).toContain("intent create --scope express --request ");
    expect(run(["--scope", "express"], SECOND).message).toStartWith(SWITCH);
  });

  test("after the person answers the agent's one question, the switch sent again gets the step once more, then switches", () => {
    openWork();
    const ask = newWorkPlanQuestion();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express"], SECOND)).toEqual(readsWhich(ask));
    laterSecond();
    typed("move the widget work to express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express"], SECOND)).toEqual(readsWhich(ask));
    expect(run(["--scope", "express"], SECOND).message).toStartWith(SWITCH);
  });

  test("a plan's name the agent sends as a switch over finished work while the plan question for new work waits gets the step that reads which", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
    typed(`/aidlc ${REQUEST}`);
    const id = String(run(["--entry"]).message).match(/--propose <plan> --request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    laterSecond();
    const ask = run(["--propose", "bugfix", "--request", id as string]) as PlanQuestion;
    expect(ask.kind).toBe("ask");
    laterSecond();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express"], SECOND)).toEqual(readsWhich(ask));
  });

  // Their own line: /aidlc --scope, run as the first command or sent by the agent itself; and the plan's name on
  // their /aidlc line, which the record keeps as the same plan.
  for (const [line, first] of [["/aidlc --scope express", ["--entry"]], ["/aidlc --scope express", ["--scope", "express"]], ["/aidlc express", ["--scope", "express"]]] as const) {
    test(`their own ${line} while the plan question for new work waits switches at once (next ${first.join(" ")})`, () => {
      openWork();
      newWorkPlanQuestion();
      typed(line, SECOND, proj, OTHER_CHAT);
      expect(run([...first], SECOND).message).toStartWith(SWITCH);
    });
  }

  test("a plan's name the agent sends with a setting while the plan question for new work waits switches at once, with the setting", () => {
    openWork();
    newWorkPlanQuestion();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express", "--depth", "minimal"], SECOND).message).toContain("engine scope change --scope express --depth minimal");
  });

  test("a plan's name the agent sends as a switch with no plan question on top, or after the work's own question, switches at once", () => {
    openWork();
    typed("express");
    expect(run(["--scope", "express"]).message).toStartWith(SWITCH);
    newWorkPlanQuestion();
    stageQuestionOpen();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["--scope", "express"], SECOND).message).toStartWith(SWITCH);
  });

  test("a plan's name the agent passes alone while the plan question for new work waits keeps the step that reads it", () => {
    openWork();
    newWorkPlanQuestion();
    typed("express", SECOND, proj, OTHER_CHAT);
    expect(run(["express"], SECOND).message).toStartWith("The person typed the name of the `express` plan with no words about the work");
  });

  // Only a reply AI-DLC holds whole goes on: a reply the record cut keeps the step, where the agent writes it.
  test("a plain reply past the record's length while the plan question waits keeps the step", () => {
    planQuestionOpen();
    typed(`Go ahead, and ${"keep the receipt layout as it is. ".repeat(300)}`);
    expect(run(["--entry"])).toEqual({ kind: "print", message: NO_LINE_STEP });
  });

  // A line of tokens alone (a flag, a verb, a plan's name, a setting, a jump): the record keeps no words for it, and
  // the first command runs it as the agent passing it after next did, fresh and over work in hand.
  const shape = (step: { kind?: string; stage?: unknown; narration?: unknown; message?: string; question?: unknown }) =>
    sameStep({ kind: step.kind, stage: step.stage, narration: step.narration, message: step.message, question: step.question });
  const ALONE: Array<[string, string[]]> = [
    ["--status", ["--status"]], ["intent list", ["intent", "list"]], ["bugfix", ["bugfix"]],
    ["--plan-approval off", ["--plan-approval", "off"]], ["--stage reverse-engineering", ["--stage", "reverse-engineering"]],
  ];
  for (const [line, argv] of ALONE) {
    for (const work of ["fresh", "over work in hand"] as const) {
      test(`/aidlc ${line}, ${work}: the first command gives what that line after next gives`, () => {
        const passed = createOrchestrationTestProject();
        try {
          if (work === "over work in hand") {
            seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
            seedStateFile(passed, join(FIXTURES_DIR, "state-mid-inception.md"));
          }
          typed(`/aidlc ${line}`);
          typed(`/aidlc ${line}`, {}, passed);
          expect(shape(run(["--entry"]))).toBe(shape(run(argv, {}, passed)));
        } finally {
          cleanupTestProject(passed);
        }
      });
    }
  }

  // An agent may put the entry word after its own reading of their line (`next --stage reverse-engineering --single
  // --entry`), in the middle of it, or after a flag of its own: wherever it stands among next's own words it is the
  // same first command, so with their line on record it gives what the entry word alone gives in a project set up
  // alike, and the agent's copy is not what runs.
  const JUMP = ["--stage", "reverse-engineering", "--single"];
  const PLACED: Array<[string, string[]]> = [
    ["last", [...JUMP, "--entry"]],
    ["in the middle", ["--stage", "reverse-engineering", "--entry", "--single"]],
    ["twice, neither first", [...JUMP, "--entry", "--entry"]],
    ["after a flag of the agent's own that reads otherwise", ["--status", "--entry"]],
  ];
  // Where the entry word stands among next's own words, as `main` reads it: the first `--entry` that is a word of its
  // own there, never one behind `--`, a flag's value or a word inside one argument.
  test("the entry word is the first --entry among next's own words, never one behind the mark or a flag's value", () => {
    const at = (lines: string[][]): number[] => lines.map((args) => entryWordAt(args));
    expect(at([
      ["--entry"], ["--entry", ...JUMP], [...JUMP, "--entry"], ["--stage", "reverse-engineering", "--entry", "--single"],
      ["--stage", "reverse-engineering", "--entry", "--entry"], ["--depth", "--entry"], ["--scope", "bugfix", "--entry"],
      ["build", "the", "export", "--entry"], ["add", "an", "--entry", "flag"],
    ])).toEqual([0, 0, 3, 2, 2, 1, 2, 3, 2]);
    expect(at([
      [], JUMP, ["--stage", "reverse-engineering", "--", "--entry"], ["--scope", "--entry"], ["--stage", "--entry"],
      ["add an --entry flag"],
    ])).toEqual([-1, -1, -1, -1, -1, -1]);
  });
  for (const work of ["fresh", "over work in hand"] as const) {
    // What the first command `args` gives in a project of its own, just after they typed `line` there.
    const firstCommand = (args: string[], through: typeof run = run, line = JUMP.join(" ")): string => {
      const at = createOrchestrationTestProject();
      try {
        if (work === "over work in hand") seedStateFile(at, join(FIXTURES_DIR, "state-mid-inception.md"));
        typed(`/aidlc ${line}`, {}, at);
        return shape(through(args, {}, at)).replace(/continue [A-Za-z0-9_-]{8}\b/g, "continue <r>");
      } finally {
        cleanupTestProject(at);
      }
    };
    test(`/aidlc ${JUMP.join(" ")}, ${work}: the entry word first gives what the entry word alone gives`, () => {
      expect(firstCommand(["--entry", ...JUMP])).toBe(firstCommand(["--entry"]));
    });
    for (const [where, args] of PLACED) {
      test(`/aidlc ${JUMP.join(" ")}, ${work}: the entry word ${where} gives what the entry word alone gives`, () => {
        expect(firstCommand(args)).toBe(firstCommand(["--entry"]));
      });
    }
    test(`/aidlc ${JUMP.join(" ")}, ${work}: the entry word last gives what it gives alone, through the dispatcher`, () => {
      expect(firstCommand([...JUMP, "--entry"], dispatched)).toBe(firstCommand(["--entry"], dispatched));
    });
    test(`their request typed, ${work}: the entry word after the agent's copy of their words gives what it gives alone`, () => {
      expect(firstCommand([REQUEST, "--entry"], run, REQUEST)).toBe(firstCommand(["--entry"], run, REQUEST));
    });
  }

  // In a run nobody attends AI-DLC has no line of theirs, so the words beside the entry word are the command: where
  // the agent put the word changes nothing of what runs, the request file is read, a shortcut's plan stays on the
  // request-file step's command, and a word behind `--` is one of theirs.
  const PUT_AFTER: Array<[string[], string[]]> = [
    [["--scope", "bugfix", "--entry", "--request-file", FILE], ["--entry", "--scope", "bugfix", "--request-file", FILE]],
    [["--status", "--entry"], ["--entry", "--status"]],
    [["--scope", "bugfix", "--entry"], ["--entry", "--scope", "bugfix"]],
  ];
  for (const [args, first] of PUT_AFTER) {
    test(`in a run nobody attends, next ${args.join(" ")} gives what next ${first.join(" ")} gives`, () => {
      const [placed, entered] = [createOrchestrationTestProject(), createOrchestrationTestProject()];
      try {
        for (const at of [placed, entered]) {
          mkdirSync(join(at, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
          writeFileSync(join(at, ...FILE.split("/")), REQUEST, "utf-8");
        }
        const step = dispatched(args, UNATTENDED, placed);
        expect(shape(step)).toBe(shape(dispatched(first, UNATTENDED, entered)));
        if (args.includes("--request-file")) expect(step.message).toContain("intent create --scope bugfix --request ");
        if (args.join(" ") === "--scope bugfix --entry") expect(step.message).toContain("next --scope bugfix --request-file");
      } finally {
        cleanupTestProject(placed);
        cleanupTestProject(entered);
      }
    });
  }
  test("in a run nobody attends, an entry word behind -- is one of their words, kept with the rest", () => {
    expect(JSON.stringify(dispatched(["--", "add", "an", "--entry", "flag"], UNATTENDED))).toContain("add an --entry flag");
  });
  // Among their unmarked words, with no line of theirs to read, an entry word may be one of theirs: the line runs as
  // the agent sent it, and next says what it could not take. Their words may open with one of the engine's own words
  // (`help me ...`, `park the ...`) and are still theirs.
  for (const [args, named] of [
    [["add", "an", "--entry", "flag"], "--entry flag"], [["build", "the", "export", "--entry"], "--entry"],
    [["help", "me", "add", "an", "--entry", "flag"], "--entry flag"], [["park", "the", "--entry", "flag", "idea"], "--entry flag"],
  ] as Array<[string[], string]>) {
    test(`in a run nobody attends, next ${args.join(" ")} runs as it was sent`, () => {
      expect(dispatched(args, UNATTENDED).message).toStartWith(`\`next\` does not take \`${named}\`.`);
    });
  }

  // Over finished work the human-turn hook writes no turn row in the record, so a jump, a plan, a setting or plain
  // words typed there run as the agent passing them after next did, and a status as it does.
  const FINISHED: Array<[string, string[]]> = [
    ["--stage code-generation", ["--stage", "code-generation"]], ["--scope bugfix", ["--scope", "bugfix"]],
    ["--plan-approval off", ["--plan-approval", "off"]], ["--status", ["--status"]],
    ["also add a note about rounding to the README", ["also add a note about rounding to the README"]],
  ];
  for (const [line, argv] of FINISHED) {
    test(`/aidlc ${line} over finished work: the first command gives what that line after next gives`, () => {
      const passed = createOrchestrationTestProject();
      try {
        seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
        seedStateFile(passed, join(FIXTURES_DIR, "state-completed.md"));
        typed(`/aidlc ${line}`);
        typed(`/aidlc ${line}`, {}, passed);
        const step = run(["--entry"]);
        expect(step.kind).not.toBe("done");
        expect(shape(step)).toBe(shape(run(argv, {}, passed)));
      } finally {
        cleanupTestProject(passed);
      }
    });
  }

  // Their words over finished work are taken once: the mark is the only bound there, so a later first command before
  // their next message answers as a bare next does.
  test("plain words over finished work: taken once, then a later first command answers that the work is done", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
    typed("/aidlc also add a note about rounding to the README");
    expect(run(["--entry"]).kind).not.toBe("done");
    expect(run(["--entry"]).kind).toBe("done");
  });

  // A paste too long to keep whole, over finished work: the step for it writes the mark itself, so both of its ways
  // go ahead from the part AI-DLC kept, as they do over work in hand, and the person is told.
  const PASTE = "keep the receipt layout as it is and ".repeat(4000).trim();
  for (const way of ["their words in the request file", "next again"] as const) {
    test(`a paste too long to keep whole over finished work: ${way} goes ahead from the part kept`, () => {
      seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
      typed(`/aidlc ${PASTE}`);
      expect(run(["--entry"]).message).toContain("the work goes ahead from the part AI-DLC kept");
      let step: { kind?: string; message?: string };
      if (way === "next again") {
        step = run([]);
      } else {
        mkdirSync(join(proj, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
        writeFileSync(join(proj, ...FILE.split("/")), PASTE, "utf-8");
        step = run(["--request-file", FILE]);
      }
      expect(step.kind, JSON.stringify(step).slice(0, 400)).toBe("print");
      expect(step.message).toContain("is finished");
      expect(JSON.stringify(step)).toContain("AI-DLC kept only the first");
    });
  }

  // With no work yet no row follows their turn, so the handed-out mark alone keeps a later first command from picking
  // the plan again.
  test("/aidlc bugfix, fresh: the plan once, then a later first command goes on as a bare next does", () => {
    typed("/aidlc bugfix");
    const first = run(["--entry"]);
    const again = run(["--entry"]);
    expect(shape(again)).not.toBe(shape(first));
    expect(shape(again)).toBe(shape(run([])));
  });

  // Read before anything reads the command: a status asked over work in hand leaves a record git left conflicted as
  // the status does, untouched.
  test("/aidlc --status over a conflicted record of work in hand: the first command leaves the record as the status does", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
    const path = seededStateFile(proj);
    const conflicted = readFileSync(path, "utf-8").replace(
      /^(- \*\*Current Stage\*\*: .*)$/m, "<<<<<<< ours\n$1\n=======\n$1\n>>>>>>> theirs",
    );
    writeFileSync(path, conflicted, "utf-8");
    typed("/aidlc --status");
    expect(run(["--entry"]).message).toStartWith(`Run \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine status")}\``);
    expect(readFileSync(path, "utf-8")).toBe(conflicted);
  });

  // A line that changes the work is taken once: a later first command before their next message (the loop's step 1
  // again, a restart after the host compacted the chat) goes on from where the work now stands.
  test("/aidlc --stage reverse-engineering over work in hand: the jump once, then the work where it stands", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
    typed("/aidlc --stage reverse-engineering");
    expect((run(["--entry"]) as { stage?: string }).stage).toBe("reverse-engineering");
    const again = run(["--entry"]);
    expect(shape(again)).toBe(shape(run([])));
    expect(readAuditShardEvents(proj).filter((row) => row.event === "STAGE_JUMPED")).toHaveLength(1);
  });

  // A shortcut's line of tokens alone (`/aidlc-express`, `/aidlc-bugfix --status`, `/aidlc-feature --depth minimal`):
  // the shortcut's first command runs it as the shortcut's own command runs it, each time it is run and with no mark,
  // and no bare `next` reads it again. So beside a waiting plan question the plan's name is weighed as that command's
  // is, and a setting is named once.
  test("a shortcut alone while the plan question for new work waits: its first command gets the step that reads which, and the work keeps its plan", () => {
    openWork();
    const ask = newWorkPlanQuestion();
    typed("/aidlc-express", SECOND, proj, OTHER_CHAT);
    expect(run(["--entry", "--scope", "express"], SECOND)).toEqual(readsWhich(ask));
    expect(scopeNow()).toBe("feature");
    expect(run(["--scope", "express"], SECOND).message).toStartWith(SWITCH);
  });

  for (const way of ["its first command", "the command a shortcut runs on the other tools"] as const) {
    test(`a shortcut's setting over work in hand, ${way}: the setter once, then a bare next is the work's own step`, () => {
      const passed = createOrchestrationTestProject();
      try {
        for (const at of [proj, passed]) {
          seedStateFile(at, join(FIXTURES_DIR, "state-mid-ideation.md"));
          typed("/aidlc-feature --depth minimal", {}, at);
        }
        const setter = run(["--scope", "feature", "--depth", "minimal"], {}, passed);
        const first = way === "its first command" ? ["--entry", "--scope", "feature"] : ["--scope", "feature", "--depth", "minimal"];
        expect(shape(run(first))).toBe(shape(setter));
        const after = run([]);
        expect(shape(after)).not.toBe(shape(setter));
        expect((after as { stage?: string }).stage).toBe("feasibility");
        expect(shape(after)).toBe(shape(run([], {}, passed)));
      } finally {
        cleanupTestProject(passed);
      }
    });
  }

  test("a shortcut's setting with a row recorded since their line: its first command still names the setter", () => {
    const passed = createOrchestrationTestProject();
    try {
      for (const at of [proj, passed]) {
        seedStateFile(at, join(FIXTURES_DIR, "state-mid-ideation.md"));
        typed("/aidlc-feature --depth minimal", {}, at);
        appendAuditEntry("ERROR_LOGGED", { Details: "a row since their line" }, at);
      }
      expect(shape(run(["--entry", "--scope", "feature"]))).toBe(shape(run(["--scope", "feature", "--depth", "minimal"], {}, passed)));
    } finally {
      cleanupTestProject(passed);
    }
  });

  test("a shortcut's status over a conflicted record of work in hand: the status, the record untouched, and a later bare next is no status", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
    const path = seededStateFile(proj);
    const conflicted = readFileSync(path, "utf-8").replace(
      /^(- \*\*Current Stage\*\*: .*)$/m, "<<<<<<< ours\n$1\n=======\n$1\n>>>>>>> theirs",
    );
    writeFileSync(path, conflicted, "utf-8");
    typed("/aidlc-bugfix --status");
    expect(run(["--entry", "--scope", "bugfix"]).message).toStartWith(`Run \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine status")}\``);
    expect(readFileSync(path, "utf-8")).toBe(conflicted);
    expect(run([]).message).not.toStartWith(`Run \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine status")}\``);
  });

  // Holds the plan step to one.
  test("a shortcut alone, fresh: the plan step, then a later bare next does not pick the plan again", () => {
    const passed = createOrchestrationTestProject();
    try {
      typed("/aidlc-bugfix");
      typed("/aidlc-bugfix", {}, passed);
      const first = run(["--entry", "--scope", "bugfix"]);
      expect(shape(first)).toBe(shape(run(["--scope", "bugfix"], {}, passed)));
      const later = run([]);
      expect(shape(later)).not.toBe(shape(first));
      expect(later.message).toStartWith("No workflow state found (no active intent).");
    } finally {
      cleanupTestProject(passed);
    }
  });

  test("a shortcut's jump on the work's own plan: the jump, then a bare next is the work where it stands", () => {
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
    typed("/aidlc-bugfix --stage reverse-engineering");
    expect((run(["--entry", "--scope", "bugfix"]) as { stage?: string }).stage).toBe("reverse-engineering");
    expect((run([]) as { stage?: string }).stage).toBe("reverse-engineering");
    expect(readAuditShardEvents(proj).filter((row) => row.event === "STAGE_JUMPED")).toHaveLength(1);
  });

  test("a later bare next in the loop is as it was: with no typed line, it names the ways to start", () => {
    typed(REQUEST);
    expect(run([]).message).toStartWith("No workflow state found (no active intent).");
  });
});

// On Codex, AI-DLC's first command is `next --entry` too: Codex's own prompt hook keeps the typed `$aidlc` line, and a
// Codex command names its chat by CODEX_THREAD_ID, so the engine reads their line from its own record. Each case sets
// up two projects alike with the Codex tree: `next --entry` in one, the same words as arguments after `next` in the
// other, and the two steps are the same.
describe("On Codex, AI-DLC's first command reads the person's line from its own record", () => {
  const CHAT = "01995000-7a11-7000-8000-0000000000c1";
  const OTHER_CHAT = "01995000-7a11-7000-8000-0000000000c2";
  // Two ordinary requests.
  const REQUESTS = ["fix the greeter so it doesn't greet nobody by name", "fix the greeter (it says hello instead of greeting the person by name)"];
  const [REQUEST] = REQUESTS;
  const FILE = "aidlc/.aidlc-engine/request-text/request.txt";
  const created: string[] = [];
  beforeEach(() => resetAidlcEnv());
  afterEach(() => {
    while (created.length > 0) cleanupTestProject(created.pop());
  });

  function codexProject(): string {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    return proj;
  }
  // The environment of a command in a Codex chat: the chat named by CODEX_THREAD_ID, no other chat's variables.
  function codexEnv(chat: string): Record<string, string | undefined> {
    const e: Record<string, string | undefined> = {
      ...env(), AIDLC_SESSION_OVERRIDE: undefined, CODEX_THREAD_ID: chat, CLAUDECODE: undefined, CLAUDE_CODE_SESSION_ID: undefined,
      CLAUDE_PID: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, KIRO_SESSION_ID: undefined, OPENCODE: undefined,
    };
    for (const [key, value] of Object.entries(e)) if (value === undefined) delete e[key];
    return e;
  }
  // The person types `prompt`: the prompt hook as Codex's hooks.json runs it.
  function typed(proj: string, prompt: string, chat = CHAT): void {
    const r = spawnSync(BUN, [join(proj, ".codex", "tools", "aidlc.ts"), "engine", "adapter", "codex", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: chat, turn_id: `t-${chat.slice(-2)}`, cwd: proj, prompt }),
      env: codexEnv(chat),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
  }
  // `next` as the Codex agent runs it, the project's folder read as <proj>.
  function next(proj: string, args: string[], chat = CHAT): string {
    const r = runOrchestrateNext(join(proj, ".codex", "tools", "aidlc-orchestrate.ts"), proj, args, { cwd: proj, env: codexEnv(chat) });
    expect(r.directive, r.out).not.toBeNull();
    return JSON.stringify(r.directive).split(proj).join("<proj>");
  }
  const same = (step: string): string => step.replace(/--request [0-9a-f]{8}/g, "--request <id>")
    .replace(/"receipt":"[^"]+"/g, '"receipt":"<r>"').replace(/continue [A-Za-z0-9_-]{8}\b/g, "continue <r>");
  // Every command the step names for the agent: each span in backticks that runs AI-DLC's own tool.
  const named = (step: string): string[] => [...String(JSON.parse(step).message ?? "").matchAll(/`([^`]+)`/g)]
    .map((match) => match[1]).filter((span) => /^bun /.test(span));
  // The same line typed in two projects set up alike: `next --entry` in one, the same words after `next` in the other.
  function enteredAndPassed(line: string, passed: string[], setUp: (proj: string) => void = () => {}): [string, string] {
    const [entered, onTheCommand] = [codexProject(), codexProject()];
    for (const proj of [entered, onTheCommand]) {
      setUp(proj);
      typed(proj, line);
    }
    return [next(entered, ["--entry"]), next(onTheCommand, passed)];
  }
  const openWork = (proj: string): void => seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));

  test("a request: next --entry is the step the same words after next give, and no command it names holds a word of theirs", () => {
    for (const request of REQUESTS) {
      const [entered, passed] = enteredAndPassed(`$aidlc ${request}`, request.split(" "));
      expect(String(JSON.parse(entered).message)).toContain(`The person asked for new work: "${request}"`);
      expect(same(entered)).toBe(same(passed));
      expect(named(entered).length, entered).toBeGreaterThan(0);
      for (const command of named(entered)) expect(command, entered).not.toContain("greeter");
    }
  });

  test("the entry word alone, with and without work in hand: next --entry is the bare next", () => {
    for (const setUp of [() => {}, openWork]) {
      const [entered, passed] = enteredAndPassed("$aidlc", [], setUp);
      expect(same(entered)).toBe(same(passed));
    }
  });

  test("a flag with words, and a utility alone: next --entry runs what they typed", () => {
    const [scoped, scopedPassed] = enteredAndPassed(`$aidlc --scope bugfix ${REQUEST}`, ["--scope", "bugfix", ...REQUEST.split(" ")]);
    expect(same(scoped)).toBe(same(scopedPassed));
    const [status, statusPassed] = enteredAndPassed("$aidlc --status", ["--status"], openWork);
    expect(status).toContain("engine status");
    expect(same(status)).toBe(same(statusPassed));
  });

  // Both chats typed a line; the second typed last, so each chat reading its own line is more than reading the newest.
  test("each chat's next --entry reads its own line, not the other chat's", () => {
    const [entered, onTheCommand, first] = [codexProject(), codexProject(), codexProject()];
    for (const proj of [entered, onTheCommand, first]) {
      typed(proj, `$aidlc ${REQUESTS[1]}`);
      typed(proj, `$aidlc ${REQUEST}`, OTHER_CHAT);
    }
    const step = next(entered, ["--entry"], OTHER_CHAT);
    expect(String(JSON.parse(step).message)).toContain(`The person asked for new work: "${REQUEST}"`);
    expect(same(step)).toBe(same(next(onTheCommand, REQUEST.split(" "), OTHER_CHAT)));
    expect(String(JSON.parse(next(first, ["--entry"])).message)).toContain(`The person asked for new work: "${REQUESTS[1]}"`);
  });

  // With no `$aidlc` line of theirs on record (the entry word later in the line, or the prompt hook not run yet), only
  // the agent has their words, and the step hands them over in the request file, never on a command line.
  test("a line that does not start with the entry word, and no line of theirs on record: next --entry hands the agent the request-file step, and the step it leads to is the one the same words after next give", () => {
    for (const line of [`Use the $aidlc skill to run: /aidlc ${REQUEST}`, null]) {
      const [entered, onTheCommand] = [codexProject(), codexProject()];
      if (line !== null) for (const proj of [entered, onTheCommand]) typed(proj, line);
      const step = next(entered, ["--entry"]);
      expect(String(JSON.parse(step).message)).toStartWith("AI-DLC has no copy of what the person typed in this chat. Write the words");
      expect(step).toContain(`${withCopyLaunchOptions("bun .codex/tools/aidlc-orchestrate.ts next")} --request-file ${FILE}`);
      mkdirSync(join(entered, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
      writeFileSync(join(entered, ...FILE.split("/")), REQUEST, "utf-8");
      expect(same(next(entered, ["--request-file", FILE]))).toBe(same(next(onTheCommand, REQUEST.split(" "))));
    }
  });
});

// A Claude Code shortcut's first command carries none of the person's words either: `/aidlc-bugfix <request>` runs
// `next --entry --scope bugfix`, the shortcut's own arguments after `--entry`, and the engine reads the shortcut's typed
// line from its own record as the `/aidlc` line it stands for. Each case sets up two projects alike: that first command
// in one, the shortcut's command with the same words after it (what the other tools' shortcut files run) in the other,
// and the two steps are the same. Where no line of theirs is on record, the request-file step keeps the shortcut's own arguments on its
// command.
describe("A Claude Code shortcut's first command carries none of the person's words", () => {
  // Two ordinary requests.
  const REQUESTS = ["fix the greeter so it doesn't greet nobody by name", "fix the greeter (it says hello instead of greeting the person by name)"];
  const [REQUEST, OTHER] = REQUESTS;
  const OTHER_CHAT = "01995000-7a11-7000-8000-0000000000d2";
  const FILE = "aidlc/.aidlc-engine/request-text/request.txt";
  const RUN = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
  const SHORTCUTS: Array<[string, string[]]> = [
    ["/aidlc-bugfix", ["--scope", "bugfix"]],
    ["/aidlc-express", ["--scope", "express"]],
    ["/aidlc-compose", ["compose"]],
    ["/aidlc-init", ["--new-intent"]],
  ];
  // Work in hand on another plan than the bugfix shortcut's, and on the same one.
  const WORK: Array<[string, string]> = [["feature", "state-mid-ideation.md"], ["bugfix", "state-mid-inception.md"]];
  const UNATTENDED = { AIDLC_UNATTENDED: "1" };
  const created: string[] = [];
  beforeEach(() => resetAidlcEnv());
  afterEach(() => {
    while (created.length > 0) cleanupTestProject(created.pop());
  });
  function project(): string {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    return proj;
  }
  function envWith(extra: Record<string, string | undefined>): Record<string, string | undefined> {
    const e = { ...env(), ...extra };
    for (const [key, value] of Object.entries(extra)) if (value === undefined) delete e[key];
    return e;
  }
  function hook(proj: string, payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}): void {
    const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify(payload),
      env: { ...envWith(extra), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
  }
  function typed(proj: string, prompt: string, chat = SESSION, extra: Record<string, string | undefined> = {}): void {
    hook(proj, { hook_event_name: "UserPromptSubmit", session_id: chat, prompt }, { AIDLC_SESSION_OVERRIDE: chat, ...extra });
  }
  // The person picks "No" in the agent's own question (the shortcut's new-work offer), in a later second than their
  // line, as a person does: the picker answer is the chat's latest message, not a typed line.
  function picked(proj: string): void {
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) Bun.sleepSync(25);
    const asked = [{
      question: "Start a second piece of work?", header: "New work", multiSelect: false,
      options: [{ label: "Yes, start a second intent", description: "" }, { label: "No", description: "" }],
    }];
    hook(proj, {
      hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "AskUserQuestion", tool_input: { questions: asked },
      tool_response: { questions: asked, answers: { [asked[0].question]: "No" } },
    });
  }
  function next(proj: string, args: string[], extra: Record<string, string | undefined> = {}, chat = SESSION): string {
    const r = runOrchestrateNext(ORCHESTRATE, proj, args, { cwd: proj, env: envWith({ AIDLC_SESSION_OVERRIDE: chat, ...extra }) });
    expect(r.directive, r.out).not.toBeNull();
    return JSON.stringify(r.directive).split(proj).join("<proj>");
  }
  const message = (step: string): string => String(JSON.parse(step).message ?? "");
  // What the person meets from a step: its kind, stage, lines and question, the request's id and receipts set aside.
  const shape = (step: string): string => {
    const s = JSON.parse(step) as Record<string, unknown>;
    return JSON.stringify({ kind: s.kind, stage: s.stage, narration: s.narration, message: s.message, question: s.question })
      .replace(/--request [0-9a-f]{8}/g, "--request <id>").replace(/continue [A-Za-z0-9_-]{8}\b/g, "continue <r>");
  };
  // Every command the step names for the agent: each span in backticks of every string it carries that runs AI-DLC's
  // own tool.
  const named = (step: string): string[] => {
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(JSON.parse(step));
    return strings.flatMap((text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1])).filter((span) => /^bun /.test(span));
  };
  const holdsNoneOfTheirWords = (step: string): void => {
    expect(named(step).length, step).toBeGreaterThan(0);
    for (const command of named(step)) for (const word of ["greeter", "nobody", "hello"]) expect(command, step).not.toContain(word);
  };
  // The step for a tail when no line of theirs is on record.
  const noLineStep = (tail: string[]): string => "AI-DLC has no copy of what the person typed in this chat. Write the " +
    `words of their request, exactly as they typed them, with your file tool to \`${FILE}\`, then run \`${RUN} ` +
    `${tail.join(" ")} --request-file ${FILE}\` and follow what it returns. Only their words go in the file: the flags ` +
    "they typed stay on the command, before `--request-file`. When they typed nothing after the command, run " +
    `\`${RUN} ${tail.join(" ")}\` with nothing after it and follow what it returns.`;
  // The same line typed in two projects set up alike: the shortcut's first command in one, its command with `words`
  // after it in the other.
  function enteredAndPassed(line: string, tail: string[], words: string[], setUp: (proj: string) => void = () => {}): [string, string] {
    const [entered, onTheCommand] = [project(), project()];
    for (const proj of [entered, onTheCommand]) {
      setUp(proj);
      typed(proj, line);
    }
    return [next(entered, ["--entry", ...tail]), next(onTheCommand, [...tail, ...words])];
  }
  const askedAbout = (proj: string, step: string): string => {
    const id = /--request ([0-9a-f]{8})/.exec(step)?.[1];
    expect(id, step).toBeDefined();
    return (JSON.parse(readFileSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "questions", `${id}.json`), "utf-8")) as { text: string }).text;
  };
  const inHand = (fixture: string) => (proj: string): void => seedStateFile(proj, join(FIXTURES_DIR, fixture));

  test("a request: the shortcut's first command is the step its command with the same words gives, and no command it names holds a word of theirs", () => {
    for (const [shortcut, tail] of SHORTCUTS) {
      for (const request of REQUESTS) {
        const [entered, passed] = enteredAndPassed(`${shortcut} ${request}`, tail, [request]);
        expect(shape(entered), `${shortcut} ${request}`).toBe(shape(passed));
        holdsNoneOfTheirWords(entered);
      }
    }
  });

  test("with their line on record, what follows --entry is not read", () => {
    const [express] = enteredAndPassed(`/aidlc-express ${REQUEST}`, ["--scope", "bugfix"], []);
    const [, expressPassed] = enteredAndPassed(`/aidlc-express ${REQUEST}`, ["--scope", "express"], [REQUEST]);
    expect(shape(express)).toBe(shape(expressPassed));
    const copied = project();
    typed(copied, `/aidlc-bugfix ${REQUEST}`);
    const [entered] = enteredAndPassed(`/aidlc-bugfix ${REQUEST}`, ["--scope", "bugfix"], []);
    expect(shape(next(copied, ["--entry", "--scope", "bugfix", ...REQUEST.split(" ")]))).toBe(shape(entered));
  });

  // Over work on another plan this is a differing plan with words.
  for (const [plan, fixture] of WORK) {
    test(`a request over ${plan} work in hand: the shortcut's first command is the step its command with the same words gives`, () => {
      for (const [shortcut, tail] of SHORTCUTS) {
        const [entered, passed] = enteredAndPassed(`${shortcut} ${REQUEST}`, tail, [REQUEST], inHand(fixture));
        expect(shape(entered), shortcut).toBe(shape(passed));
        holdsNoneOfTheirWords(entered);
      }
    });
  }

  // The shortcut alone runs as its command runs: fresh, over work on another plan, and over work on its own (a
  // resume).
  test("the shortcut alone, fresh and over work in hand: its first command is the step its command gives", () => {
    for (const [shortcut, tail] of SHORTCUTS) {
      for (const setUp of [() => {}, ...WORK.map(([, fixture]) => inHand(fixture))]) {
        const [entered, passed] = enteredAndPassed(shortcut, tail, [], setUp);
        expect(shape(entered), shortcut).toBe(shape(passed));
      }
    }
  });

  test("a plan typed with /aidlc-init alone, and a report typed with /aidlc-compose alone: the step their command gives", () => {
    const [init, initPassed] = enteredAndPassed("/aidlc-init --scope bugfix", ["--new-intent"], ["--scope", "bugfix"]);
    expect(shape(init)).toBe(shape(initPassed));
    const [compose, composePassed] = enteredAndPassed("/aidlc-compose --report docs/review.md", ["compose"], ["--report", "docs/review.md"]);
    expect(shape(compose)).toBe(shape(composePassed));
  });

  // Over finished work their words are taken once, as an `/aidlc` line's are: a first command sent again before their
  // next message answers that the work is done.
  test("a request over finished work: the step its command gives, taken once", () => {
    const [entered, passed] = enteredAndPassed(`/aidlc-bugfix ${REQUEST}`, ["--scope", "bugfix"], [REQUEST], inHand("state-completed.md"));
    expect(JSON.parse(entered).kind).not.toBe("done");
    expect(shape(entered)).toBe(shape(passed));
    const proj = project();
    seedStateFile(proj, join(FIXTURES_DIR, "state-completed.md"));
    typed(proj, `/aidlc-bugfix ${REQUEST}`);
    expect(JSON.parse(next(proj, ["--entry", "--scope", "bugfix"])).kind).not.toBe("done");
    expect(JSON.parse(next(proj, ["--entry", "--scope", "bugfix"])).kind).toBe("done");
  });

  test("each chat's first command reads its own shortcut line, not the other chat's", () => {
    const proj = project();
    typed(proj, `/aidlc-bugfix ${REQUEST}`);
    typed(proj, `/aidlc-express ${OTHER}`, OTHER_CHAT);
    expect(askedAbout(proj, next(proj, ["--entry", "--scope", "express"], {}, OTHER_CHAT))).toBe(OTHER);
    expect(askedAbout(proj, next(proj, ["--entry", "--scope", "bugfix"]))).toBe(REQUEST);
  });

  test("the request is kept and recorded in their words, with nothing of the shortcut's name", () => {
    const proj = project();
    typed(proj, `/aidlc-bugfix ${REQUEST}`);
    const step = next(proj, ["--entry", "--scope", "bugfix"]);
    expect(askedAbout(proj, step)).toBe(REQUEST);
    create(proj, JSON.parse(step) as { message?: string });
    const record = recorded(proj);
    expect(record.project).toBe(REQUEST);
    expect(record.requests.length).toBeGreaterThan(0);
    for (const request of record.requests) expect(request).toBe(`/aidlc ${REQUEST}`);
  });

  // Past what the record keeps of a line, with its whole copy beside it, the line is read whole. Past what the copy
  // holds too, the step for a cut line names the shortcut's arguments on its request-file command, and the bare `next`
  // it also names goes ahead on the shortcut's plan from the part kept, with the line that tells the person.
  test("a long request: with its whole copy, the step its command gives; cut with none, the cut-line step on the shortcut's plan", () => {
    const whole = "keep the greeting as it is and ".repeat(300).trim();
    const [entered, passed] = enteredAndPassed(`/aidlc-bugfix ${whole}`, ["--scope", "bugfix"], [whole]);
    expect(shape(entered)).toBe(shape(passed));
    const read = project();
    typed(read, `/aidlc-bugfix ${whole}`);
    expect(askedAbout(read, next(read, ["--entry", "--scope", "bugfix"]))).toBe(whole);
    const proj = project();
    typed(proj, `/aidlc-bugfix ${"keep the receipt layout as it is and ".repeat(4000).trim()}`);
    const cut = message(next(proj, ["--entry", "--scope", "bugfix"]));
    expect(cut).toContain(`\`${RUN} --scope bugfix --request-file ${FILE}\``);
    expect(cut).toContain("the work goes ahead from the part AI-DLC kept");
    expect(next(proj, [])).toContain("intent create --scope bugfix");
    expect(pendingPersonLines(proj, SESSION).lines).toContain(CUT_MESSAGE_PERSON_LINE);
  });

  // With no line of theirs as the chat's latest message, the request-file step keeps the shortcut's own arguments on
  // its command, and followed (their words in the file, its command run) it gives what the shortcut's command with
  // their words gives.
  const NO_LINE: Array<[string, (proj: string, line: string) => void, Record<string, string | undefined>]> = [
    ["in a run nobody attends", (proj, line) => typed(proj, line, SESSION, UNATTENDED), UNATTENDED],
    ["with the hooks off", () => {}, {}],
    ["with the person's pick in the agent's question the latest message", (proj, line) => {
      typed(proj, line);
      picked(proj);
    }, {}],
    ["with no chat to read", (proj, line) => typed(proj, line), { AIDLC_SESSION_OVERRIDE: undefined }],
  ];
  for (const [state, before, extra] of NO_LINE) {
    test(`${state}: the request-file step keeps the shortcut's own arguments, and followed gives what its command gives`, () => {
      for (const [shortcut, tail] of SHORTCUTS) {
        const [entered, onTheCommand] = [project(), project()];
        for (const proj of [entered, onTheCommand]) before(proj, `${shortcut} ${REQUEST}`);
        expect(message(next(entered, ["--entry", ...tail], extra)), shortcut).toBe(noLineStep(tail));
        mkdirSync(join(entered, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
        writeFileSync(join(entered, ...FILE.split("/")), REQUEST, "utf-8");
        expect(shape(next(entered, [...tail, "--request-file", FILE], extra)), shortcut).toBe(shape(next(onTheCommand, [...tail, REQUEST], extra)));
      }
    });
  }

  // A tail that is not a shortcut's own runs as the command where no line is on record.
  test("in a run nobody attends, a tail that is not a shortcut's own runs as that command does", () => {
    const [entered, onTheCommand] = [project(), project()];
    for (const proj of [entered, onTheCommand]) {
      seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
      typed(proj, "/aidlc-bugfix", SESSION, UNATTENDED);
    }
    expect(shape(next(entered, ["--entry", "--resume"], UNATTENDED))).toBe(shape(next(onTheCommand, ["--resume"], UNATTENDED)));
  });

  // The reader's mapping of a shortcut's line is what that shortcut's file forwards on a tree that still forwards the
  // words, and what follows `--entry` in Claude Code's file; the generator owns both.
  test("the reader maps each shortcut's line to the arguments its generated files carry", async () => {
    const { shortcutEntryWords } = await import(join(AIDLC_SRC, "tools", "aidlc-reply-reader.ts"));
    const { validScopes } = await import(join(AIDLC_SRC, "tools", "aidlc-lib.ts"));
    expect(typeof shortcutEntryWords).toBe("function");
    const isPlan = (plan: string): boolean => validScopes().has(plan);
    const carried = (tree: string, pattern: RegExp): Array<[string, string]> => {
      const skills = join(REPO_ROOT, "dist", tree);
      return readdirSync(skills).flatMap((name) => {
        const file = join(skills, name, "SKILL.md");
        const body = existsSync(file) ? readFileSync(file, "utf-8") : "";
        const args = body.includes("generated-by: aidlc-runner-gen") ? pattern.exec(body)?.[1] : undefined;
        return args === undefined ? [] : [[name, args.trim()] as [string, string]];
      });
    };
    const SEVEN = ["aidlc-bugfix", "aidlc-compose", "aidlc-express", "aidlc-feature", "aidlc-init", "aidlc-mvp", "aidlc-security-patch"];
    const forwarding = carried(join("codex", ".agents", "skills"), /aidlc-orchestrate\.ts next ([^`\n]*?) ?\$ARGUMENTS/);
    expect(forwarding.map(([name]) => name).sort()).toEqual(SEVEN);
    for (const [name, args] of forwarding) expect(shortcutEntryWords(`/${name} ${REQUEST}`, isPlan), name).toBe(`${args} ${REQUEST}`);
    const entered = carried(join("claude", ".claude", "skills"), /aidlc-orchestrate\.ts next --entry ([^`\n]+)/);
    expect(entered.map(([name]) => name).sort()).toEqual(SEVEN);
    for (const [name, tail] of entered) {
      expect(shortcutEntryWords(`/${name}`, isPlan), name).toBe(tail);
      expect(message(next(project(), ["--entry", ...tail.split(" ")], UNATTENDED)), name).toBe(noLineStep(tail.split(" ")));
    }
    for (const line of [`/aidlc ${REQUEST}`, `$aidlc-bugfix ${REQUEST}`, `/aidlc-code-generation ${REQUEST}`, `/aidlc-Bugfix ${REQUEST}`]) {
      expect(shortcutEntryWords(line, isPlan), line).toBeNull();
    }
  });
});

// On a tool whose shortcuts still forward the words (Cursor here), a later `next` with nothing after it reads a
// shortcut's line as the `/aidlc` line it stands for, and a shortcut's line of tokens alone is not read again.
describe("A shortcut's line on a tool whose shortcuts forward the words", () => {
  const REQUEST = "fix the greeter so it doesn't greet nobody by name";
  const created: string[] = [];
  beforeEach(() => resetAidlcEnv());
  afterEach(() => {
    while (created.length > 0) cleanupTestProject(created.pop());
  });
  function cursorProject(fixture?: string): string {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    cpSync(join(REPO_ROOT, "dist", "cursor", ".cursor"), join(proj, ".cursor"), { recursive: true });
    if (fixture !== undefined) seedStateFile(proj, join(FIXTURES_DIR, fixture));
    return proj;
  }
  // A command in a Cursor chat: no other tool's variables.
  function cursorEnv(proj: string): Record<string, string | undefined> {
    const e: Record<string, string | undefined> = {
      ...env(), CLAUDECODE: undefined, CLAUDE_CODE_SESSION_ID: undefined, CLAUDE_PID: undefined, CLAUDE_CODE_ENTRYPOINT: undefined,
      CLAUDE_PROJECT_DIR: undefined, CODEX_THREAD_ID: undefined, KIRO_SESSION_ID: undefined, OPENCODE: undefined, AIDLC_PROJECT_DIR: proj,
    };
    for (const [key, value] of Object.entries(e)) if (value === undefined) delete e[key];
    return e;
  }
  // The person types `prompt`, through the prompt route every tool's hook runs.
  function typed(proj: string, prompt: string): void {
    const r = spawnSync(BUN, [join(proj, ".cursor", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
      env: cursorEnv(proj),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
  }
  function next(proj: string, args: string[]): string {
    const r = runOrchestrateNext(join(proj, ".cursor", "tools", "aidlc-orchestrate.ts"), proj, args, { cwd: proj, env: cursorEnv(proj) });
    expect(r.directive, r.out).not.toBeNull();
    return JSON.stringify(r.directive).split(proj).join("<proj>").replace(/--request [0-9a-f]{8}/g, "--request <id>");
  }

  test("after a shortcut's request, a next with nothing after it gives what the shortcut's command with their words gives", () => {
    const [bare, passed] = [cursorProject(), cursorProject()];
    typed(bare, `/aidlc-bugfix ${REQUEST}`);
    typed(passed, `/aidlc-bugfix ${REQUEST}`);
    expect(next(bare, [])).toBe(next(passed, ["--scope", "bugfix", REQUEST]));
  });

  // The setter once, then the work's own step.
  test("after a shortcut's setting and its command, a next with nothing after it is the work's own step, not the setter again", () => {
    const proj = cursorProject("state-mid-ideation.md");
    typed(proj, "/aidlc-feature --depth minimal");
    const setter = next(proj, ["--scope", "feature", "--depth", "minimal"]);
    const after = next(proj, []);
    expect(after).not.toBe(setter);
    expect((JSON.parse(after) as { stage?: string }).stage).toBe("feasibility");
  });
});
