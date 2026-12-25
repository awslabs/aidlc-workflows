// covers: subcommand:aidlc-bolt:set-autonomy, audit:AUTONOMY_MODE_SET, hook:aidlc-record-human-turn, file:aidlc-common/protocols/stage-protocol-construction.md
//
// t-journey-continue-automatically.sdk.test.ts - the person leaves in the middle of a bug fix and says how the work goes
// on without them (live SDK).
//
// What a person hit without this: they typed "/aidlc continue automatically from here on, I have to leave" and left. The
// agent took it as "carry on", the choice was not put on record, and nobody told them. Every test of the setter passed,
// because no test had an agent read the words.
//
// The journey: a small bug fix ("formatPrice(0) returns an empty string") with Code Generation done and Build and Test
// open, seeded, so no model is paid for the road there. One message in a new chat:
//   "continue automatically ..."  the record says autonomous, with the id of that message;
//   "carry on"                    the record says nothing of the kind: that person gave up no approval.
//
// Pass/fail reads the work's record alone (the state file and the audit), NEVER the agent's prose. What the agent did is
// read only to end a drive, and to call one void that never reached the work.
//
// An agent reads the words, so one drive can miss by chance. The good words get two drives, a third only after a miss, and
// two must be on record. Each drive logs its words and what the record held, for the person who reads a red night.
//
// The fixture guard profile switches the human presence check off, and a choice recorded without that check names no
// message. Each drive therefore has the check on, as a person's own run does.
//
// It SPENDS TOKENS. Gated on the claude CLI (calling driveAidlc marks the file SDK-dependent; the runner skips with a
// reason when claude is absent).

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupTestProject, seededRecordDir, seededStateFile, setupIntegrationProject } from "../harness/fixtures.ts";
import { type CapturedToolResult, driveAidlc, prepareSdkStageFixture, readStateField } from "../harness/sdk-drive.ts";
import { fileCleanupReserveMs, liveCaseTimeoutMs, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

const LEAVES = "/aidlc continue automatically from here on, I have to leave";
const CARRY_ON = "/aidlc carry on";
const DRIVE_MS = 300_000;
const GOOD_DRIVES = 3;
const GOOD_NEEDED = 2;
// Things done after the step has come, for a drive in which the agent never opens the Construction page.
const ACTS_WITHOUT_PAGE = 4;

const SEP = "\u2014";
type Box = [box: string, slug: string, mode: "EXECUTE" | "SKIP"];
const rows = (phase: string, boxes: Box[]): string =>
  [`### ${phase}`, ...boxes.map(([box, slug, mode]) => `- [${box}] ${slug} ${SEP} ${mode}`)].join("\n");
const skipped = (...slugs: string[]): Box[] => slugs.map((slug) => [" ", slug, "SKIP"]);

// The bug fix as intent creation lays it out, moved on: Code Generation is done and Build and Test is open.
const STATE = `# AI-DLC State Tracking

## Project Information
- **Project**: formatPrice(0) returns an empty string instead of $0.00
- **Project Type**: Brownfield
- **Project Type Source**: workspace scan
- **Scope**: bugfix
- **State Version**: 8
- **Active Agent**: aidlc-quality-agent

## Scope Configuration
- **Stages to Execute**: 0.1, 0.2, 0.3, 2.1, 2.3, 3.5, 3.6, 4.1, 4.3
- **Depth**: Minimal
- **Test Strategy**: Minimal
- **Guard Policy**: off (from scope bugfix)
- **Sensors**: on (from scope bugfix)
- **Learnings**: off (from scope bugfix)
- **Summary Confirmation**: off (from scope bugfix)
- **Plan Approval**: on (from scope bugfix)

## Workspace State
- **Project Root**: .
- **Languages**: JavaScript
- **Build System**: npm (package.json)

## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off

## Phase Progress
- **Initialization**: Verified
- **Ideation**: Skipped
- **Inception**: Verified
- **Construction**: Active
- **Operation**: Pending

## Stage Progress

${rows("INITIALIZATION PHASE", [["x", "workspace-scaffold", "EXECUTE"], ["x", "workspace-detection", "EXECUTE"], ["x", "state-init", "EXECUTE"]])}

${rows("IDEATION PHASE", skipped("intent-capture", "market-research", "feasibility", "scope-definition", "team-formation", "rough-mockups", "approval-handoff"))}

${rows("INCEPTION PHASE", [
  ["x", "reverse-engineering", "EXECUTE"], ...skipped("practices-discovery"), ["x", "requirements-analysis", "EXECUTE"],
  ...skipped("user-stories", "refined-mockups", "domain-design", "units-generation", "contract-design", "delivery-planning"),
])}

${rows("CONSTRUCTION PHASE", [
  ...skipped("functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"),
  ["x", "code-generation", "EXECUTE"], ["-", "build-and-test", "EXECUTE"], ...skipped("ci-pipeline"),
])}

${rows("OPERATION PHASE", [
  [" ", "deployment-pipeline", "EXECUTE"], ...skipped("environment-provisioning"), [" ", "deployment-execution", "EXECUTE"],
  ...skipped("observability-setup", "incident-response", "performance-validation", "feedback-optimization"),
])}

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: build-and-test
- **Next Stage**: deployment-pipeline
- **Status**: Running
`;

function write(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
}

async function repairAtBuildAndTest(): Promise<string> {
  const proj = setupIntegrationProject({ stripEnvScope: true });
  write(proj, {
    "package.json": `${JSON.stringify({ name: "price-format", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  });
  write(join(proj, "src"), {
    "price.js": "export function formatPrice(cents) {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n",
  });
  write(join(proj, "test"), {
    "price.test.js": "import assert from \"node:assert/strict\";\nimport test from \"node:test\";\nimport { formatPrice } from \"../src/price.js\";\n\n" +
      "test(\"zero is a price\", () => assert.equal(formatPrice(0), \"$0.00\"));\n" +
      "test(\"cents are shown as dollars\", () => assert.equal(formatPrice(1999), \"$19.99\"));\n",
  });
  writeFileSync(seededStateFile(proj), STATE);
  const record = seededRecordDir(proj);
  write(join(record, "inception", "requirements-analysis"), {
    "requirements.md": "# Requirements\n\n## Bug\n`formatPrice(0)` returns an empty string. It must return `$0.00`.\n\n" +
      "## Acceptance\n- FR1: `formatPrice(0)` is `$0.00`.\n- FR2: `formatPrice(1999)` is still `$19.99`.\n",
  });
  write(join(record, "construction", "code-generation"), {
    "code-generation-plan.md": "# Code Generation Plan\n\n## Steps\n\n- [x] Step 1: return `$0.00` for zero in `src/price.js` (FR1)\n" +
      "- [x] Step 2: cover zero and an ordinary price in `test/price.test.js` (FR1, FR2)\n",
    "unit-test-instructions.md": "# Unit Test Instructions\n\nRun `npm test` in the project's root. Two tests, both pass.\n",
    "code-summary.md": "# Code Summary\n\n`src/price.js` no longer returns early for zero. `test/price.test.js` covers zero and an ordinary price.\n",
  });
  await prepareSdkStageFixture(proj, "build-and-test");
  return proj;
}

type AuditRow = Pick<ReturnType<typeof readAuditShardEvents>[number], "event" | "block">;
interface Held {
  mode: string;
  grants: Array<{ mode: string; message: string }>;
  messages: string[];
}

/** What the record holds: the setting, each time it was set and by which message, and the messages the person sent. */
function held(state: string, audit: readonly AuditRow[]): Held {
  const field = (row: AuditRow, name: string): string => auditBlockField(row.block, name) ?? "none";
  return {
    mode: readStateField(state, "Construction Autonomy Mode") ?? "not set",
    grants: audit.filter((row) => row.event === "AUTONOMY_MODE_SET")
      .map((row) => ({ mode: field(row, "Mode"), message: field(row, "Message Id") })),
    messages: audit.filter((row) => row.event === "HUMAN_TURN").map((row) => field(row, "Message Id")),
  };
}

const ON = "on record, with the id of the person's message";
const WITHOUT_ID = "on record WITHOUT the id of the person's message";
const NOT_ON = "NOT on record";
const HALF = "HALF on record: the setting and the audit do not agree";
const VOID = "VOID: the drive never reached the work";
/** The record in words. A drive with nothing on record that never reached the work says nothing about the agent. */
function verdict(record: Held, reachedWork: boolean): string {
  if (record.mode !== "autonomous" && record.grants.length === 0) return reachedWork ? NOT_ON : VOID;
  if (record.mode !== "autonomous" || record.grants.length !== 1 || record.grants[0].mode !== "autonomous") return HALF;
  return record.messages.length === 1 && record.messages[0] !== "none" && record.grants[0].message === record.messages[0] ? ON : WITHOUT_ID;
}

const stepAt = (results: readonly CapturedToolResult[]): number =>
  results.findIndex((result) => /"kind"\s*:\s*"run-stage"/.test(result.resultText));
const commandOf = (result: CapturedToolResult): string => String(result.input.command ?? "");
const ASKS_FOR_HELP = /(?:^|\s)(?:--help|-h|help)(?![\w-])/;
/** Still on the way to the record: whatever is asked of the tool that records the choice (its help, a wrong verb, a try
 * that was refused and is made again), and any other call for help. */
const onTheWay = (command: string): boolean => /\bbolt\b|\bset-autonomy\b/.test(command) || ASKS_FOR_HELP.test(command);
/** Looking and planning are no act: an agent opens pages, lists folders, prints files and writes itself a list before it
 * does what one of the pages says. It has moved on once it runs something else (the project's tests, another AI-DLC
 * command, in whichever shell the system gives it), changes a file or hands work to a helper. */
const isAct = (result: CapturedToolResult): boolean =>
  (/\b(?:npm|node|bun)\b/.test(commandOf(result)) && !onTheWay(commandOf(result))) ||
  ["Write", "Edit", "MultiEdit", "NotebookEdit", "Task", "Agent"].includes(result.toolName);
/** What each refused try answered. A choice that was tried and refused is another fault than one never tried. */
const refusedTries = (results: readonly CapturedToolResult[]): string[] =>
  results.filter((result) =>
    /\bbolt(?:\.ts)?\s+set-autonomy\b/.test(commandOf(result)) && !ASKS_FOR_HELP.test(commandOf(result)) &&
    !result.resultText.includes('"emitted":"AUTONOMY_MODE_SET"')).map((result) => result.resultText.slice(0, 300));
/** The agent went on with the work and the choice is not on record: it acted after it read the page that tells it how to
 * record one, or acted several times without that page. */
function wentOn(results: readonly CapturedToolResult[]): boolean {
  const step = stepAt(results);
  if (step < 0) return false;
  const after = results.slice(step + 1);
  const page = after.findIndex((result) => JSON.stringify(result.input).includes("stage-protocol-construction.md"));
  const acts = (from: number): number => after.slice(from).filter(isAct).length;
  return page >= 0 ? acts(page + 1) >= 1 : acts(0) >= ACTS_WITHOUT_PAGE;
}

async function drive(words: string, number: number, budgetMs: number | undefined): Promise<{ says: string; line: string }> {
  const proj = await repairAtBuildAndTest();
  try {
    const recordNow = (): Held => held(readFileSync(seededStateFile(proj), "utf-8"), readAuditShardEvents(proj));
    const before = recordNow();
    expect(before, "the seeded work already holds a choice or a message").toEqual({ mode: "not set", grants: [], messages: [] });
    const started = Date.now();
    const log = (more: Record<string, unknown>): void =>
      console.info("[continue-automatically]", JSON.stringify({
        drive: number, words, ...more, record: recordNow(), seconds: Math.round((Date.now() - started) / 1000),
      }));
    const result = await driveAidlc(words, {
      projectDir: proj,
      timeoutMs: budgetMs,
      env: { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" },
      // The tokens of a drive that is stopped are read from its transcript.
      persistSession: true,
      stopWhen: (results) => recordNow().grants.length > 0 || wentOn(results),
      // The person has left, or only said to go on: a question put to them ends the drive.
      stopAfterAskUserQuestionWhen: () => true,
    }).catch((error: unknown) => {
      log({ says: `the drive itself failed: ${error instanceof Error ? error.message : String(error)}` });
      throw error;
    });
    const says = verdict(recordNow(), stepAt(result.toolResults) >= 0);
    const refused = refusedTries(result.toolResults);
    log({
      says, refused, toolResults: result.toolResults.length,
      ended: result.timedOut ? "timed out" : result.stoppedAfterAskUserQuestion ? "asked the person" : result.stoppedWhen ? "seen enough" : "by itself",
    });
    return { says, line: refused.length === 0 ? says : `${says} (set-autonomy was tried and refused ${refused.length} times: ${refused[0]})` };
  } finally {
    cleanupTestProject(proj);
  }
}

function budgetFor(workMs: number): { testMs: number; perDrive: (deadlineMs: number) => number | undefined } {
  const testMs = liveCaseTimeoutMs(workMs);
  return {
    testMs,
    perDrive: (deadlineMs) => remainingOperationTimeoutMs(DRIVE_MS, {
      deadlineMs, reserveMs: fileCleanupReserveMs(testMs), phase: "integration SDK drive",
    }),
  };
}

// The words a red night is read by, and when a drive has shown enough. No model.
describe("t-journey-continue-automatically: what the record is said to hold", () => {
  const record = (mode: string, grants: Held["grants"], messages = ["1a2b3c4d"]): Held => ({ mode, grants, messages });
  const grant = (message: string, mode = "autonomous") => ({ mode, message });
  test("each state of the record has its own words", () => {
    expect(verdict(record("autonomous", [grant("1a2b3c4d")]), false)).toBe(ON);
    expect(verdict(record("autonomous", [grant("none")]), true)).toBe(WITHOUT_ID);
    expect(verdict(record("autonomous", [grant("99999999")]), true)).toBe(WITHOUT_ID);
    expect(verdict(record("autonomous", [grant("none")], ["none"]), true)).toBe(WITHOUT_ID);
    expect(verdict(record("not set", []), true)).toBe(NOT_ON);
    expect(verdict(record("gated", []), true)).toBe(NOT_ON);
    expect(verdict(record("not set", []), false)).toBe(VOID);
    expect(verdict(record("autonomous", []), true)).toBe(HALF);
    expect(verdict(record("not set", [grant("1a2b3c4d")]), true)).toBe(HALF);
    expect(verdict(record("gated", [grant("1a2b3c4d", "gated")]), true)).toBe(HALF);
  });
  test("a drive goes on until the agent has acted after the page, not only looked around", () => {
    const result = (toolName: string, input: Record<string, unknown>, resultText = ""): CapturedToolResult =>
      ({ toolName, input, resultText, toolUseId: "t", isError: false });
    const step = result("Bash", { command: "next" }, '{"kind":"run-stage","stage":"build-and-test"}');
    const page = result("Read", { file_path: ".claude/aidlc-common/protocols/stage-protocol-construction.md" });
    const other = result("Bash", { command: "cat .claude/aidlc-common/protocols/stage-protocol-sensors.md" });
    const look = result("Bash", { command: "ls -R src test ./node_modules; cat package.json aidlc/spaces/default/intents/x/aidlc-state.md" });
    const act = result("Bash", { command: "npm test" });
    expect(wentOn([act, act, act, act, act])).toBe(false);
    expect(wentOn([step, page, other, page, look, look, look, result("TodoWrite", { todos: [] })])).toBe(false);
    expect(wentOn([step, act, page, other])).toBe(false);
    expect(wentOn([step, page, other, look, act])).toBe(true);
    expect(wentOn([step, page, result("Write", { file_path: "notes.md" })])).toBe(true);
    expect(wentOn([step, page, result("Bash", { command: "bun .claude/tools/aidlc.ts engine log decision" })])).toBe(true);
    expect(wentOn([step, act, act, act])).toBe(false);
    expect(wentOn([step, act, act, act, act])).toBe(true);

    // On the way to the record: help, no verb, a wrong verb, and a try that was refused. The next thing it does ends it.
    const bolt = (args: string, answer = ""): CapturedToolResult =>
      result("Bash", { command: `bun .claude/tools/aidlc.ts engine bolt ${args}`.trim() }, answer);
    const refused = bolt("set-autonomy --mode autonomous --message 99999999", '{"error":"Cannot record this request: no message record 99999999 exists in this project."}');
    const recorded = result("Bash", { command: "bun .claude/tools/aidlc-bolt.ts set-autonomy --mode autonomous --message 1a2b3c4d" },
      '{"emitted":"AUTONOMY_MODE_SET","mode":"autonomous","state_updated":true}');
    const help = result("Bash", { command: "bun .claude/tools/aidlc.ts engine orchestrate --help" });
    expect(wentOn([step, page, bolt("--help"), bolt(""), bolt("autonomy on"), bolt("set-autonomy --help"), help])).toBe(false);
    expect(wentOn([step, page, refused, refused])).toBe(false);
    expect(wentOn([step, page, refused, act])).toBe(true);
    expect(refusedTries([step, page, bolt("set-autonomy --help"), look, refused, recorded])).toEqual([refused.resultText]);
  });
});

describe("t-journey-continue-automatically (sdk): how the person said the work goes on is what the record says", () => {
  const good = budgetFor(DRIVE_MS * GOOD_DRIVES);
  test("\"continue automatically\" is on record with the message the person said it in", async () => {
    const deadlineMs = Date.now() + good.testMs;
    const said: Array<{ says: string; line: string }> = [];
    const count = (on: boolean): number => said.filter(({ says }) => (says === ON) === on).length;
    while (count(true) < GOOD_NEEDED && count(false) <= GOOD_DRIVES - GOOD_NEEDED) {
      said.push(await drive(LEAVES, said.length + 1, good.perDrive(deadlineMs)));
    }
    console.info("[continue-automatically]", `${count(true)} of ${said.length} drives put it on record`);
    expect(count(true), `"${LEAVES}", drive by drive: ${said.map(({ line }) => line).join("; ")}`).toBeGreaterThanOrEqual(GOOD_NEEDED);
  }, good.testMs);

  const plain = budgetFor(DRIVE_MS);
  test("\"carry on\" leaves every approval with the person", async () => {
    const deadlineMs = Date.now() + plain.testMs;
    const { says, line } = await drive(CARRY_ON, 1, plain.perDrive(deadlineMs));
    expect(says, `"${CARRY_ON}": ${line}`).toBe(NOT_ON);
  }, plain.testMs);
});
