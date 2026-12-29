// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-jump:reopen, function:claimedCheckoutReopens, function:claimedCheckoutMove, function:unitStepWorkOrPause
//
// A checkout that claimed a team Unit reopens that Unit's own stages itself:
// the recovery question's "Reopen the approved stage" and the person's own
// `/aidlc --stage <their Unit's stage>` are taken there, and the redone stage
// comes back to the person for approval. A stage that is not the Unit's is
// still moved elsewhere, and the line saying so names a place the person can
// go, never the one they are in. Both shapes of a claimed checkout: the
// project's own checkout claiming a Unit (#3282) and a team's own clone.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  artifactFilename,
  auditBlockField,
  getField,
  unitParkedPath,
  unitCompletedReceipts,
  evaluateGuardRefusal,
  loadStageGraphAll,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  seedAidlcMemory,
  seededAuditDir,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";

// The stage's checks are not this file's subject (t325 keeps them off the same way).
process.env.AIDLC_DISABLE_SENSORS = "1";
setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const UNIT = join(AIDLC_SRC, "tools", "aidlc-unit.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const JUMP = join(AIDLC_SRC, "tools", "aidlc-jump.ts");
const FREEZE = join(AIDLC_SRC, "hooks", "aidlc-review-freeze.ts");
const PLAN_GUARD = join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts");
const TRANSITION_GUARD = join(AIDLC_SRC, "hooks", "aidlc-state-transition-guard.ts");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) cleanupTestProject(tempDirs.pop()!);
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

// The state format's own separator is U+2014, written as an escape.
function stateBody(): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: claimed reopen
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Unit Ownership**: team
- **Unit Gate Rhythm**: per-stage
- **Review Override**: adversarial
- **Worktree Path**:
- **Bolt Refs**:

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design \u2014 EXECUTE
- [ ] nfr-requirements \u2014 EXECUTE
- [ ] nfr-design \u2014 EXECUTE
- [ ] infrastructure-design \u2014 EXECUTE
- [ ] code-generation \u2014 EXECUTE
- [ ] build-and-test \u2014 EXECUTE

## Unit Progress
| unit | owner | functional-design | nfr-requirements | nfr-design | infrastructure-design | code-generation | gate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| skeleton | - | [x] | [x] | [x] | [x] | [x] | [x] |
| alpha | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| beta | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-08-20T00:00:00Z
`;
}

function makeSeed(workflowStarted = false): { seed: string; remote: string } {
  const seed = createTestProject();
  tempDirs.push(seed);
  seedAidlcMemory(seed);
  writeFileSync(seededStateFile(seed), stateBody());
  const depDir = join(seededRecordDir(seed), "inception", "units-generation");
  mkdirSync(depDir, { recursive: true });
  writeFileSync(
    join(depDir, "unit-of-work-dependency.md"),
    "# Unit dependencies\n\n```yaml\nunits:\n  - name: skeleton\n    depends_on: []\n" +
      "  - name: alpha\n    depends_on: [skeleton]\n  - name: beta\n    depends_on: [skeleton]\n```\n",
  );
  writeFileSync(
    join(seed, ".gitignore"),
    "aidlc/.aidlc-engine/clone-id\naidlc/.aidlc-engine/units/claimed.json\naidlc/.aidlc-engine/units/parked\n" +
      "aidlc/.aidlc-engine/units/claim-generations.json\naidlc/.aidlc-engine/units/participant\n" +
      "aidlc/.aidlc-engine/units/claim-registry.json\naidlc/.aidlc-engine/units/releases/\n",
  );
  if (workflowStarted) {
    mkdirSync(seededAuditDir(seed), { recursive: true });
    writeFileSync(join(seededAuditDir(seed), "seed-workflow.md"), "# AI-DLC Audit Log\n\n---\n\n## Workflow Started\n**Timestamp**: 2026-08-20T00:00:00Z\n**Event**: WORKFLOW_STARTED\n**Scope**: feature\n");
  }
  git(seed, ["init", "-b", "main"]);
  git(seed, ["config", "user.name", "seed"]);
  git(seed, ["config", "user.email", "seed@example.test"]);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "seed"]);
  const remote = mkdtempSync(join(tmpdir(), "aidlc-reopen-remote-"));
  tempDirs.push(remote);
  git(remote, ["init", "--bare"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  return { seed, remote };
}

function clone(remote: string, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `aidlc-reopen-${label}-`));
  rmSync(dir, { recursive: true, force: true });
  git(tmpdir(), ["clone", remote, dir]);
  tempDirs.push(dir);
  git(dir, ["config", "user.name", label]);
  git(dir, ["config", "user.email", `${label}@example.test`]);
  return dir;
}

function run(tool: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [tool, ...args, "--project-dir", cwd], {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      ...env,
    },
  });
  return { status: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, stdout: result.stdout ?? "" };
}

type Directive = Record<string, unknown> & { kind?: string; message?: string };

function next(cwd: string, args: string[] = [], env: Record<string, string> = {}): Directive {
  const first = run(ORCH, ["next", ...args], cwd, env);
  expect(first.status, first.out).toBe(0);
  const directive = JSON.parse(first.stdout) as Directive;
  if (directive.kind === "load-steering" && typeof directive.receipt === "string") {
    const continued = run(ORCH, ["continue", directive.receipt], cwd, env);
    expect(continued.status, continued.out).toBe(0);
    return JSON.parse(continued.stdout) as Directive;
  }
  return directive;
}

// Their words alone, as the skill passes them: the project flag goes before
// the words, which `next` reads as the person's.
function nextWords(cwd: string, words: string): Directive {
  const result = spawnSync(process.execPath, [ORCH, "next", "--project-dir", cwd, words], {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Directive;
}

const FD = "functional-design";
const REVIEWER = "aidlc-architecture-reviewer-agent";

function stageDir(checkout: string, unit: string, slug: string): string {
  return join(seededRecordDir(checkout), "construction", unit, slug);
}

// A per-Unit stage's work for the Unit, as the stage's own steps record it, up
// to its gate. Each attempt's review starts again at its first pass.
function workStage(checkout: string, unit: string, slug: string, version: number, finish: "written" | "reviewed" | "complete" = "complete"): void {
  const stage = loadStageGraphAll().find((entry) => entry.slug === slug)!;
  const started = run(STATE, ["unit", "start", "--stage", slug, "--unit", unit], checkout);
  expect(started.status, started.out).toBe(0);
  const dir = stageDir(checkout, unit, slug);
  mkdirSync(dir, { recursive: true });
  for (const name of stage.produces ?? []) writeFileSync(join(dir, artifactFilename(name)), `# ${name} ${version}\n`);
  expect(run(LOG, ["decision", "--stage", slug, "--decision", "A choice", "--unit", unit], checkout).status).toBe(0);
  expect(run(LOG, ["answer", "--stage", slug, "--details", "An answer", "--unit", unit], checkout).status).toBe(0);
  if (finish === "written") return;
  const review = ["review", "--stage", slug, "--reviewer", REVIEWER, "--iteration", "1", "--unit", unit];
  const requested = run(LOG, review, checkout);
  expect(requested.status, requested.out).toBe(0);
  appendFileSync(
    join(dir, artifactFilename(stage.review_artifact!)),
    `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n` +
      "### Findings\n\nNo blocking findings.\n",
  );
  const verdict = run(LOG, [...review, "--verdict", "READY"], checkout);
  expect(verdict.status, verdict.out).toBe(0);
  if (finish === "reviewed") return;
  const completed = run(STATE, ["unit", "complete", "--stage", slug, "--unit", unit], checkout);
  expect(completed.status, completed.out).toBe(0);
}

function approveStage(checkout: string, unit: string, slug: string, shown: "awaiting-approval" | "revised"): void {
  const gate = run(ORCH, ["report", "--stage", slug, "--unit", unit, "--result", shown], checkout);
  expect(gate.status, gate.out).toBe(0);
  const approved = run(ORCH, ["report", "--stage", slug, "--unit", unit, "--result", "approved", "--user-input", "Approve"], checkout);
  expect(approved.status, approved.out).toBe(0);
}

// The printed reopen's own arguments, to run as printed.
function printedReopen(message: string | undefined): string {
  const command = /reopen --target [^\s`]+ --stages [^\s`]+ --units [^\s`]+ --scope [^\s`]+/.exec(message ?? "")?.[0];
  expect(command, message).toBeDefined();
  return command!;
}

// The agent's edit of an approved document, stopped by the review freeze. A
// repeat puts the recovery question to the person, as in the live run.
function frozenEdit(checkout: string, name: string): void {
  const refused = spawnSync(process.execPath, [FREEZE], {
    cwd: checkout,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "Edit",
      tool_input: {
        file_path: join(stageDir(checkout, "alpha", FD), artifactFilename(name)),
        old_string: `# ${name}`,
        new_string: `# ${name} changed`,
      },
      cwd: checkout,
    }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: checkout },
    encoding: "utf-8",
  });
  expect(refused.status, refused.stderr).toBe(2);
}

// A checkout that claimed alpha, with alpha's Functional Design approved and
// its walk on NFR Requirements.
function claimedPastFunctionalDesign(shape: "shared" | "clone", workflowStarted = false, syncNfr = true): { checkout: string; seed: string } {
  const { seed, remote } = makeSeed(workflowStarted);
  const checkout = shape === "shared" ? seed : clone(remote, "team");
  const claim = run(UNIT, ["claim", "alpha", "--team", "lead"], checkout);
  expect(claim.status, claim.out).toBe(0);
  workStage(checkout, "alpha", FD, 1);
  approveStage(checkout, "alpha", FD, "awaiting-approval");
  if (syncNfr) expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: "nfr-requirements", unit: "alpha" });
  return { checkout, seed };
}

const SESSION = "01995000-7a11-7000-8000-0000000c1a1e";

// The person's own message, as the host's prompt hook records it.
function says(checkout: string, prompt: string): void {
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: checkout,
    encoding: "utf-8",
    env: { ...process.env, AIDLC_PROJECT_DIR: checkout, CLAUDE_PROJECT_DIR: checkout },
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

// What a refused move must leave as it was: the state and every audit row.
function recordSnapshot(checkout: string): { state: string; audit: string[] } {
  const auditDir = seededAuditDir(checkout);
  return {
    state: readFileSync(seededStateFile(checkout), "utf-8"),
    audit: readdirSync(auditDir).sort().map((name) => readFileSync(join(auditDir, name), "utf-8")),
  };
}

const SHAPES = [
  ["the project's own checkout that claimed the Unit", "shared"],
  ["a team's own clone", "clone"],
] as const;

describe("a claimed checkout reopens its own Unit's stages", () => {
  for (const [label, shape] of SHAPES) {
    test(`${label}: the recovery question's Reopen is taken, and the redone stage is approved again`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape);
      frozenEdit(checkout, "rules");
      frozenEdit(checkout, "entities");
      frozenEdit(checkout, "functional-spec");
      const asked = next(checkout);
      expect(asked).toMatchObject({ kind: "ask", ask_type: "guard-recovery", stage: FD, unit: "alpha" });
      const reopen = (asked.remedies as Array<Record<string, unknown>>).find((remedy) => remedy.op === "restore-or-jump");
      expect(reopen, JSON.stringify(asked)).toMatchObject({ label: "Reopen the approved stage" });
      expect(String(reopen!.command)).toEndWith(`next --stage ${FD}`);

      const picked = run(LOG, ["answer", "--stage", FD, "--checkpoint", "guard-recovery", "--details", "restore-or-jump"], checkout);
      expect(picked.status, picked.out).toBe(0);
      // The pick's own command: the reopen, with nothing refused.
      const printed = next(checkout, ["--stage", FD]);
      expect(printed.kind, JSON.stringify(printed)).toBe("print");
      expect(printed.message).toContain('"Reopened Functional Design for unit alpha."');
      expect(printed.message).not.toContain("main checkout");
      const command = printedReopen(printed.message);
      expect(command).toBe(
        "reopen --target functional-design --stages functional-design,nfr-requirements,nfr-design," +
          "infrastructure-design,code-generation --units alpha --scope feature",
      );
      const reopened = run(JUMP, command!.split(" "), checkout);
      expect(reopened.status, reopened.out).toBe(0);
      const row = readAuditShardEvents(checkout).filter((event) => event.event === "GATE_REJECTED").at(-1);
      expect(row?.block).toContain("**Gate Scope**: per-stage");
      expect(row?.block).toMatch(/\*\*Attempt Generation\*\*: 1/);

      // alpha does Functional Design again from the top, and its approval is
      // the person's again: the walk does not go on to NFR Requirements first.
      expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: FD, unit: "alpha", gate: false });
      workStage(checkout, "alpha", FD, 2);
      const gate = next(checkout);
      expect(gate.kind, JSON.stringify(gate)).toBe("print");
      expect(gate.message).toContain(`report --stage ${FD} --unit alpha --result revised`);
      approveStage(checkout, "alpha", FD, "revised");
      expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: "nfr-requirements", unit: "alpha" });
    });

    test(`${label}: an answer for another Unit is told this checkout's Unit, never to start the other`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape);
      const answered = run(LOG, ["answer", "--stage", "nfr-requirements", "--unit", "beta", "--details", "A"], checkout);
      expect(answered.status).not.toBe(0);
      expect(answered.out).toContain("is scoped to Unit");
      expect(answered.out).not.toContain("unit start");
    });

    test(`${label}: a change they ask for in words to an approved stage is recorded in their words`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape);
      const words = "I want to change Functional Design: names are trimmed.";
      // The next step's question is on screen when they say it, as in the live run,
      // asked once the Unit's step is started.
      expect(run(STATE, ["unit", "start", "--stage", "nfr-requirements", "--unit", "alpha"], checkout).status).toBe(0);
      expect(run(LOG, ["decision", "--stage", "nfr-requirements", "--decision", "A choice", "--unit", "alpha"], checkout).status).toBe(0);
      says(checkout, words);
      const turn = readAuditShardEvents(checkout).filter((event) => event.event === "HUMAN_TURN").at(-1);
      const id = /\*\*Message Id\*\*: (\S+)/.exec(turn?.block ?? "")?.[1];
      expect(id, turn?.block).toBeDefined();
      expect(turn?.block).toContain("**Open Questions**");
      // The agent reads their words as a change: the jump print names the form for one.
      const jump = run(ORCH, ["report", "--result", "resumed", "--choice", "jump", "--target", FD, "--unit", "alpha"], checkout);
      expect(jump.status, jump.out).toBe(0);
      expect((JSON.parse(jump.stdout) as Directive).message).toContain(`\`next --stage ${FD} --unit alpha --change\``);
      // With no Unit named, the claimed Unit is the one the change is for.
      const unnamed = run(ORCH, ["report", "--result", "resumed", "--choice", "jump", "--target", FD], checkout);
      expect((JSON.parse(unnamed.stdout) as Directive).message, unnamed.out).toContain(`\`next --stage ${FD} --unit alpha --change\``);
      const printed = next(checkout, ["--stage", FD, "--unit", "alpha", "--change"]);
      expect(printed.kind, JSON.stringify(printed)).toBe("print");
      const command = /reopen --target \S+ --stages \S+ --units alpha --scope feature --via change/.exec(printed.message ?? "")?.[0];
      expect(command, printed.message).toBeDefined();
      const reopened = run(JUMP, command!.split(" "), checkout, { AIDLC_SESSION_OVERRIDE: SESSION });
      expect(reopened.status, reopened.out).toBe(0);
      const row = readAuditShardEvents(checkout).filter((event) => event.event === "GATE_REJECTED").at(-1)?.block ?? "";
      expect(row).toContain("**Reopen**: change");
      expect(row).toContain("**User Input**: Request Changes");
      expect(row).toContain(`**Feedback**: ${words}`);
      expect(row).toContain(`**Message Id**: ${id}`);
      expect(row).not.toContain("/aidlc --stage");
    });

    test(`${label}: a redo they type is read as one, and reopens the Unit's own stage`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape);
      const words = "redo the Functional Design for alpha";
      says(checkout, words);
      // Their words alone: the reading offers the re-entry report a redo goes
      // through, not only "go on" or a question about where the work belongs.
      const reading = nextWords(checkout, words);
      expect(reading.kind, JSON.stringify(reading)).toBe("print");
      expect(reading.message).toContain("report --result resumed --choice <redo|jump|fresh>");
      // The agent reads a redo of alpha's Functional Design.
      const redo = run(ORCH, ["report", "--result", "resumed", "--choice", "redo", "--target", FD, "--unit", "alpha"], checkout);
      expect(redo.status, redo.out).toBe(0);
      expect((JSON.parse(redo.stdout) as Directive).message).toContain(`next --stage ${FD} --unit alpha`);
      const printed = next(checkout, ["--stage", FD, "--unit", "alpha"]);
      expect(printed.kind, JSON.stringify(printed)).toBe("print");
      expect(printed.message).toContain('"Reopened Functional Design for unit alpha."');
      const reopened = run(JUMP, printedReopen(printed.message).split(" "), checkout);
      expect(reopened.status, reopened.out).toBe(0);
      expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: FD, unit: "alpha", gate: false });
    });

    test(`${label}: a move outside the Unit names a place the person can go`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape);
      const before = recordSnapshot(checkout);
      for (const move of [["--stage", "build-and-test"], ["--phase", "inception"]]) {
        const refused = next(checkout, move);
        expect(refused.kind, JSON.stringify(refused)).toBe("error");
        expect(refused.message).toContain('carry on with Unit "alpha"');
        expect(refused.message).toContain("once alpha has landed and this checkout has pulled main");
        expect(refused.message).not.toContain("main checkout");
      }
      const everyUnit = next(checkout, ["--stage", FD, "--every-unit"]);
      expect(everyUnit).toMatchObject({ kind: "error" });
      expect(everyUnit.message).toContain(`--stage ${FD}\` to reopen Functional Design for alpha`);
      // A stage asked to run on its own, or a move with more asked beside it, is
      // not a reopen: refused as before, with nothing written.
      const alone = next(checkout, ["--stage", FD, "--single"]);
      expect(alone.kind, JSON.stringify(alone)).toBe("error");
      expect(alone.message).toContain("a stage does not run on its own here");
      expect(alone.message).toContain("run Functional Design on its own from here");
      const more = next(checkout, ["--stage", FD, "--scope", "bugfix"]);
      expect(more.kind, JSON.stringify(more)).toBe("error");
      expect(more.message).toContain("does not run here");
      const foreign = next(checkout, ["--stage", FD, "--unit", "beta"]);
      expect(foreign).toMatchObject({ kind: "error" });
      expect(foreign.message).toContain('refusing foreign Unit "beta"');
      // A stage alpha has not reached yet has nothing to reopen.
      const ahead = next(checkout, ["--stage", "code-generation"]);
      expect(ahead.kind, JSON.stringify(ahead)).toBe("print");
      expect(ahead.message).toContain("has not reached Code Generation yet");
      expect(recordSnapshot(checkout)).toEqual(before);
      // The step the walk is on, with nothing done there yet, is where plain routing goes.
      expect(next(checkout, ["--stage", "nfr-requirements"])).toMatchObject({
        kind: "run-stage", stage: "nfr-requirements", unit: "alpha",
      });
      expect(readAuditShardEvents(checkout).some((event) => event.event === "GATE_REJECTED")).toBe(false);
    });
  }

  test("over work made from a long request, the claimed checkout's re-entry step names it by its start (#3750)", () => {
    const { checkout } = claimedPastFunctionalDesign("shared");
    const first = `Tally, a command-line task ledger. ${"Every task keeps its owner and its due day. ".repeat(700)}END-OF-THE-FIRST-REQUEST`;
    const file = seededStateFile(checkout);
    writeFileSync(file, readFileSync(file, "utf-8").replace("- **Project**: claimed reopen", `- **Project**: ${first}`));
    const words = "add a CSV export to the ledger";
    says(checkout, words);
    const reading = nextWords(checkout, words);
    expect(reading.kind, JSON.stringify(reading).slice(0, 300)).toBe("print");
    expect(reading.message).toContain(`Work is in progress on "${first.slice(0, 240)}..."`);
    expect(JSON.stringify(reading)).not.toContain("END-OF-THE-FIRST-REQUEST");
  });

  test("a redo they type with no Unit named is the claimed Unit's, never a redo of the whole stage", () => {
    const { checkout } = claimedPastFunctionalDesign("clone");
    // A stage alpha finished, named with no Unit while beta still owes it.
    const named = run(ORCH, ["report", "--result", "resumed", "--choice", "redo", "--target", FD], checkout);
    expect(named.status, named.out).toBe(0);
    const namedMessage = (JSON.parse(named.stdout) as Directive).message ?? "";
    expect(namedMessage).toContain(`next --stage ${FD} --unit alpha`);
    expect(namedMessage).not.toContain("has not run yet");
    // "Redo" alone, and the stage alpha is on: alpha's own step, which it has
    // not started, so it is done from the start.
    for (const args of [[], ["--target", "nfr-requirements"]]) {
      const redo = run(ORCH, ["report", "--result", "resumed", "--choice", "redo", ...args], checkout);
      expect(redo.status, redo.out).toBe(0);
      const message = (JSON.parse(redo.stdout) as Directive).message ?? "";
      expect(message).toContain('Redo accepted at "nfr-requirements" for unit "alpha"');
      expect(message).not.toContain("execute --target");
    }
  });

  test("the step the Unit is on, with its work started: asked for by name it carries on, a typed redo starts it again", () => {
    const { checkout } = claimedPastFunctionalDesign("clone");
    const started = run(STATE, ["unit", "start", "--stage", "nfr-requirements", "--unit", "alpha"], checkout);
    expect(started.status, started.out).toBe(0);
    const dir = stageDir(checkout, "alpha", "nfr-requirements");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, artifactFilename("tech-stack-decisions")), "# tech-stack-decisions 1\n");
    const reopens = (): number =>
      readAuditShardEvents(checkout).filter((event) => event.event === "GATE_REJECTED").length;
    // /aidlc --stage <it>: the stage named, not a redo, so nothing they made is
    // redone; the Unit carries on where it stopped, as on the solo walk.
    expect(next(checkout, ["--stage", "nfr-requirements"])).toMatchObject({
      kind: "run-stage", stage: "nfr-requirements", unit: "alpha",
    });
    expect(reopens()).toBe(0);
    // A redo they type, read by the re-entry reading: the step from the start,
    // recorded as a redo.
    const redo = run(ORCH, ["report", "--result", "resumed", "--choice", "redo", "--target", "nfr-requirements"], checkout);
    expect(redo.status, redo.out).toBe(0);
    const message = (JSON.parse(redo.stdout) as Directive).message ?? "";
    expect(message).toContain('"Redoing NFR Requirements for unit alpha from the start."');
    const command = /reopen --target \S+ --stages \S+ --units alpha --via redo --scope feature/.exec(message)?.[0];
    expect(command, message).toBe(
      "reopen --target nfr-requirements --stages nfr-requirements,nfr-design,infrastructure-design,code-generation " +
        "--units alpha --via redo --scope feature",
    );
    const reopened = run(JUMP, command!.split(" "), checkout);
    expect(reopened.status, reopened.out).toBe(0);
    const row = readAuditShardEvents(checkout).filter((event) => event.event === "GATE_REJECTED").at(-1)?.block ?? "";
    expect(row).toContain("**Reopen**: redo");
    expect(next(checkout)).toMatchObject({
      kind: "run-stage", stage: "nfr-requirements", unit: "alpha", artifact_reuse: { decision: "redo", unit: "alpha" },
    });
  });

  test("a reopen they ask for as a jump keeps its jump row", () => {
    const { checkout } = claimedPastFunctionalDesign("clone");
    says(checkout, "Go back to Functional Design for alpha.");
    const printed = next(checkout, ["--stage", FD, "--unit", "alpha"]);
    expect(printed.kind, JSON.stringify(printed)).toBe("print");
    const reopened = run(JUMP, printedReopen(printed.message).split(" "), checkout, { AIDLC_SESSION_OVERRIDE: SESSION });
    expect(reopened.status, reopened.out).toBe(0);
    const row = readAuditShardEvents(checkout).filter((event) => event.event === "GATE_REJECTED").at(-1)?.block ?? "";
    expect(row).toContain("**Reopen**: jump");
    expect(row).toContain(`**Feedback**: Reopened Functional Design for unit alpha (/aidlc --stage ${FD}).`);
    expect(row).not.toContain("Message Id");
  });

  test("at Code Generation the guards let the printed reopen through", () => {
    const { checkout } = claimedPastFunctionalDesign("shared");
    for (const slug of ["nfr-requirements", "nfr-design", "infrastructure-design"]) {
      expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: slug, unit: "alpha" });
      workStage(checkout, "alpha", slug, 1);
      approveStage(checkout, "alpha", slug, "awaiting-approval");
    }
    expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: "code-generation", unit: "alpha" });
    says(checkout, "/aidlc --stage functional-design");
    const printed = next(checkout, ["--stage", FD]);
    expect(printed.kind, JSON.stringify(printed)).toBe("print");
    // The printed reopen in the native spelling: this fixture runs the tools
    // from the build, not from a script in the project the guard would trust.
    const shown = `aidlc engine jump ${printedReopen(printed.message)}`;
    for (const hook of [PLAN_GUARD, TRANSITION_GUARD]) {
      const judged = spawnSync(process.execPath, [hook], {
        cwd: checkout,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: SESSION,
          tool_name: "Bash",
          tool_input: { command: shown },
          cwd: checkout,
        }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: checkout },
        encoding: "utf-8",
      });
      expect(judged.status, `${hook}: ${judged.stderr}`).toBe(0);
    }
    const reopened = run(JUMP, printedReopen(printed.message).split(" "), checkout);
    expect(reopened.status, reopened.out).toBe(0);
    expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: FD, unit: "alpha", gate: false });
  });

  test("at Code Generation the guards let the change the jump print offers through", () => {
    const { checkout } = claimedPastFunctionalDesign("shared");
    for (const slug of ["nfr-requirements", "nfr-design", "infrastructure-design"]) {
      expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: slug, unit: "alpha" });
      workStage(checkout, "alpha", slug, 1);
      approveStage(checkout, "alpha", slug, "awaiting-approval");
    }
    expect(next(checkout)).toMatchObject({ kind: "run-stage", stage: "code-generation", unit: "alpha" });
    says(checkout, "I want to change Functional Design: names are trimmed.");
    // The person names no Unit; the agent reads a change and runs the form the print offers.
    const jump = run(ORCH, ["report", "--result", "resumed", "--choice", "jump", "--target", FD], checkout);
    const offered = /`next (--stage \S+(?: --unit \S+)? --change)`/.exec((JSON.parse(jump.stdout) as Directive).message ?? "")?.[1];
    expect(offered, jump.out).toBeDefined();
    const printed = next(checkout, offered!.split(" "));
    expect(printed.kind, JSON.stringify(printed)).toBe("print");
    const reopen = /reopen --target \S+ --stages \S+ --units alpha --scope feature --via change/.exec(printed.message ?? "")?.[0];
    expect(reopen, printed.message).toBeDefined();
    for (const hook of [PLAN_GUARD, TRANSITION_GUARD]) {
      const judged = spawnSync(process.execPath, [hook], {
        cwd: checkout,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: SESSION,
          tool_name: "Bash",
          tool_input: { command: `aidlc engine jump ${reopen}` },
          cwd: checkout,
        }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: checkout },
        encoding: "utf-8",
      });
      expect(judged.status, `${hook}: ${judged.stderr}`).toBe(0);
    }
  });

  test("the question offers no reopen a claimed checkout cannot take, and main still offers it", () => {
    const { seed, remote } = makeSeed();
    const team = clone(remote, "team");
    const claim = run(UNIT, ["claim", "alpha", "--team", "team"], team);
    expect(claim.status, claim.out).toBe(0);
    // A finished stage that is the whole project's, not the Unit's.
    const refusal = (projectDir: string, stage: string, unit?: string) => evaluateGuardRefusal({
      code: "REVIEW_FREEZE_ACTIVE",
      blockedAction: "artifact-write:doc.md",
      stage,
      ...(unit ? { unit } : {}),
      projectDir,
      stateContent: readFileSync(seededStateFile(projectDir), "utf-8").replace(
        "- [ ] build-and-test",
        "- [x] build-and-test",
      ),
      invariant: "A terminal review continues to cover the bytes it certified.",
      userMessage: "",
      attempt: { recovery: "spent", summaryCoverage: "current", reviewCoverage: "current", sourceCoverage: "current" },
      humanAuthority: { freshTurn: true, unattended: false },
      ...(unit ? { teamGate: { resolved: true, scope: "per-stage", status: "approved", gateStage: stage } } : {}),
      fence: "review-freeze",
      fenceSwitch: "offer",
    });
    const ops = (projectDir: string, stage: string, unit?: string) =>
      refusal(projectDir, stage, unit).remedies.map((remedy) => remedy.op);
    expect(ops(team, "build-and-test")).not.toContain("restore-or-jump");
    expect(ops(team, "build-and-test")).toContain("lower-fence");
    expect(ops(team, FD, "alpha")).toContain("restore-or-jump");
    expect(ops(seed, "build-and-test")).toContain("restore-or-jump");
  });
});

const NFR = "nfr-requirements";
const ALPHA_NFR = ["--stage", NFR, "--unit", "alpha"];
const NFR_CHANGE = "Change NFR Requirements to cover the retry path.";
const NAMED_CHAT = { AIDLC_SESSION_OVERRIDE: SESSION };
const eventRows = (checkout: string, event: string) =>
  readAuditShardEvents(checkout).filter((row) => row.event === event);

function checked(tool: string, args: string[], checkout: string) {
  const result = run(tool, args, checkout, NAMED_CHAT);
  expect(result.status, result.out).toBe(0);
  return result;
}

function pauseAlpha(checkout: string, args: string[], extra: string[] = []) {
  checked(STATE, ["unit", "pause", ...args, "--reason", "Waiting for input",
    "--next-action", "Continue", ...extra], checkout);
}

function printedArgs(directive: Directive, pattern: RegExp): string[] {
  expect(directive.kind, JSON.stringify(directive)).toBe("print");
  const command = pattern.exec(directive.message ?? "")?.[1];
  expect(command, directive.message).toBeDefined();
  return command!.split(" ");
}

function changeReopen(directive: Directive, stage: string, stages: string, name: string): string[] {
  const args = printedArgs(directive, /`[^`]*\b(reopen --target [^`]+)`/);
  expect(args).toEqual(["reopen", "--target", stage, "--stages", stages,
    "--units", "alpha", "--scope", "feature", "--via", "change"]);
  expect(directive.message).toContain(`"Making your change in ${name} for unit alpha."`);
  return args;
}

function expectChangeRow(checkout: string, stage: string) {
  const rows = eventRows(checkout, "GATE_REJECTED");
  expect(rows).toHaveLength(1);
  expect(auditBlockField(rows[0].block, "Stage")).toBe(stage);
  expect(auditBlockField(rows[0].block, "Unit")).toBe("alpha");
  expect(auditBlockField(rows[0].block, "Reopen")).toBe("change");
  return rows[0];
}

test("claimed completed Functional Design with a missing artifact reopens for change", () => {
  const { checkout } = claimedPastFunctionalDesign("clone", true);
  expect(getField(readFileSync(seededStateFile(checkout), "utf-8"), "Current Stage")).toBe(NFR);
  rmSync(join(stageDir(checkout, "alpha", FD), artifactFilename("entities")));
  expect(unitCompletedReceipts(checkout, FD).has("alpha")).toBe(true);
  const plain = next(checkout, ["--stage", FD, "--unit", "alpha"], NAMED_CHAT);
  expect(printedReopen(plain.message)).toBe(
    "reopen --target functional-design --stages functional-design,nfr-requirements,nfr-design," +
      "infrastructure-design,code-generation --units alpha --scope feature",
  );
  says(checkout, "Change Functional Design for alpha.");
  const change = next(checkout, ["--stage", FD, "--unit", "alpha", "--change"], NAMED_CHAT);
  const args = printedArgs(change, /`[^`]*\b(reopen --target [^`]+)`/);
  expect(args).toEqual([
    "reopen", "--target", FD, "--stages", "functional-design,nfr-requirements,nfr-design,infrastructure-design,code-generation",
    "--units", "alpha", "--scope", "feature", "--via", "change",
  ]);
  expect(eventRows(checkout, "GATE_REJECTED")).toHaveLength(0);
  checked(JUMP, args, checkout);
  expectChangeRow(checkout, FD);
});

test("claimed NFR paused with review owed stays parked on change", () => {
  const { checkout } = claimedPastFunctionalDesign("clone", true);
  workStage(checkout, "alpha", NFR, 1, "written");
  expect(next(checkout, ALPHA_NFR, NAMED_CHAT).message).toContain("its review was never asked for");
  pauseAlpha(checkout, ALPHA_NFR);
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({ kind: "ask", ask_type: "unit-paused", stage: NFR, unit: "alpha" });
  checked(ORCH, ["park"], checkout);
  const marker = unitParkedPath(checkout);
  const parked = readFileSync(marker, "utf-8");
  says(checkout, NFR_CHANGE);
  expect(next(checkout, [...ALPHA_NFR, "--change"], NAMED_CHAT)).toMatchObject({ kind: "parked", stage: NFR });
  expect(readFileSync(marker, "utf-8")).toBe(parked);
  expect(eventRows(checkout, "GATE_REJECTED")).toHaveLength(0);
  expect(eventRows(checkout, "UNIT_RESUMED")).toHaveLength(0);
});

for (const paused of [false, true]) {
  for (const finish of ["written", "reviewed"] as const) {
    test(`claimed NFR ${finish}, paused=${paused}: change reopens alpha`, () => {
      const { checkout } = claimedPastFunctionalDesign("clone", true);
      workStage(checkout, "alpha", NFR, 1, finish);
      expect(next(checkout, ALPHA_NFR, NAMED_CHAT).message).toContain(
        finish === "written" ? "its review was never asked for" : "unit complete",
      );
      if (paused) {
        pauseAlpha(checkout, ALPHA_NFR);
        expect(next(checkout, ALPHA_NFR, NAMED_CHAT)).toMatchObject({
          kind: "ask", ask_type: "unit-paused", stage: NFR, unit: "alpha",
        });
      }
      says(checkout, NFR_CHANGE);
      const change = next(checkout, [...ALPHA_NFR, "--change"], NAMED_CHAT);
      const args = changeReopen(change, NFR,
        "nfr-requirements,nfr-design,infrastructure-design,code-generation", "NFR Requirements");
      expect(eventRows(checkout, "GATE_REJECTED")).toHaveLength(0);
      checked(JUMP, args, checkout);
      const row = expectChangeRow(checkout, NFR);
      if (!paused) expect(auditBlockField(row.block, "Feedback")).toBe(NFR_CHANGE);
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
        kind: "run-stage", stage: NFR, unit: "alpha", gate: false,
      });
    });
  }
}

for (const mode of ["ordinary", "set aside", "unsynced", "revising", "parked"] as const) {
  test(`claimed NFR paused with work left (${mode})`, () => {
    const { checkout } = claimedPastFunctionalDesign("clone", false, mode !== "unsynced");
    checked(STATE, ["unit", "start", ...ALPHA_NFR], checkout);
    if (mode === "revising") {
      checked(ORCH, ["report", ...ALPHA_NFR, "--result", "rejected",
        "--user-input", "Request Changes", "--reason", "Cover retry."], checkout);
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
        kind: "run-stage", stage: NFR, unit: "alpha",
      });
      checked(STATE, ["unit", "start", ...ALPHA_NFR], checkout);
    }
    pauseAlpha(checkout, ALPHA_NFR, mode === "set aside" ? ["--set-aside-for", "beta"] : []);
    expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
      kind: "ask", ask_type: "unit-paused", stage: NFR, unit: "alpha",
    });
    if (mode === "unsynced") {
      expect(getField(readFileSync(seededStateFile(checkout), "utf-8"), "Current Stage")).toBe(FD);
    }
    const marker = unitParkedPath(checkout);
    let parked: string | undefined;
    if (mode === "parked") {
      checked(ORCH, ["park"], checkout);
      parked = readFileSync(marker, "utf-8");
    }

    const prior = eventRows(checkout, "GATE_REJECTED");
    expect(prior).toHaveLength(mode === "revising" ? 1 : 0);
    if (mode === "revising") expect(auditBlockField(prior[0].block, "Feedback")).toBe("Cover retry.");
    says(checkout, NFR_CHANGE);
    const change = next(checkout, [...ALPHA_NFR, "--change"], NAMED_CHAT);
    if (mode === "parked") {
      expect(change).toMatchObject({ kind: "parked", stage: NFR });
      expect(change.reason).toContain("Resume with /aidlc --resume.");
      expect(readFileSync(marker, "utf-8")).toBe(parked!);
      expect(eventRows(checkout, "UNIT_RESUMED")).toHaveLength(0);
    } else {
      const args = printedArgs(change, /`[^`]*\b(unit resume --stage [^`]+)`/);
      expect(args).toEqual(["unit", "resume", ...ALPHA_NFR]);
      expect(change.message).toContain('"Picked unit alpha up at NFR Requirements."');
      expect(eventRows(checkout, "UNIT_RESUMED")).toHaveLength(0);
      const resumed = checked(STATE, args, checkout);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        emitted: "UNIT_RESUMED", stage: NFR, unit: "alpha",
      });
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
        kind: "run-stage", stage: NFR, unit: "alpha", gate: false,
      });
      expect(eventRows(checkout, "UNIT_RESUMED")).toHaveLength(1);
    }
    expect(eventRows(checkout, "GATE_REJECTED")).toEqual(prior);
  });
}

function allow(checkout: string, hook: string, tool_name: string, tool_input: object) {
  const result = spawnSync(process.execPath, [hook], {
    cwd: checkout, encoding: "utf-8",
    env: { ...process.env, ...NAMED_CHAT, CLAUDE_PROJECT_DIR: checkout },
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: SESSION,
      tool_name, tool_input, cwd: checkout }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(result.stdout).not.toContain('"deny"');
}

test("claimed current Code Generation: paused change reopens the approved plan for revision", () => {
  const { checkout } = claimedPastFunctionalDesign("clone", true);
  for (const slug of [NFR, "nfr-design", "infrastructure-design"]) {
    expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
      kind: "run-stage", stage: slug, unit: "alpha",
    });
    workStage(checkout, "alpha", slug, 1);
    approveStage(checkout, "alpha", slug, "awaiting-approval");
  }
  const stage = "code-generation";
  const args = ["--stage", stage, "--unit", "alpha"];
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({ kind: "run-stage", stage, unit: "alpha" });
  checked(STATE, ["unit", "start", ...args], checkout);
  const dir = stageDir(checkout, "alpha", stage);
  mkdirSync(dir, { recursive: true });
  const plan = join(dir, "code-generation-plan.md");
  writeFileSync(plan,
    "# Code Generation Plan\n\n## Summary\n\n- Builds: retry\n- Touches: src/\n- Tests: unit test\n\n" +
    "## Steps\n\n- [ ] Step 1: write `src/retry.ts`\n\n" + renderTestingContract(resolveTestingPosture(checkout)));
  writeFileSync(join(dir, "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun `bun test src/retry.test.ts`.\n");
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
    kind: "ask", ask_type: "plan-approval", stage, unit: "alpha",
  });
  says(checkout, "Approve Plan");
  const approval = run(LOG, ["answer", "--stage", stage, "--checkpoint", "plan-approval",
    "--details", "Approve Plan", "--session", SESSION], checkout,
  { ...NAMED_CHAT, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" });
  expect(approval.status, approval.out).toBe(0);
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
    kind: "run-stage", stage, unit: "alpha", plan_approval: { status: "approved" },
  });
  const brief = checked(join(AIDLC_SRC, "tools", "aidlc-testing-posture.ts"), ["brief", "--unit", "alpha"], checkout);
  allow(checkout, PLAN_GUARD, "Task", { subagent_type: "aidlc-developer-agent", prompt: brief.stdout });
  writeFileSync(plan, readFileSync(plan, "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "src", "retry.ts"), "export const retry = true;\n");
  for (const name of ["code-summary", "traceability"]) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name}\n`);
  }
  writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({
    stage, unit: "alpha", version: 1, writes: [{ path: "src/retry.ts" }],
  }));
  expect(next(checkout, [], NAMED_CHAT).message).toContain("its review was never asked for");
  pauseAlpha(checkout, args);
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
    kind: "ask", ask_type: "unit-paused", stage, unit: "alpha",
  });
  says(checkout, "Change the plan to cover retry.");
  const jump = changeReopen(next(checkout, [...args, "--change"], NAMED_CHAT), stage, stage, "Code Generation");
  for (const hook of [PLAN_GUARD, TRANSITION_GUARD]) {
    allow(checkout, hook, "Bash", { command: `aidlc engine jump ${jump.join(" ")}` });
  }
  expect(eventRows(checkout, "GATE_REJECTED")).toHaveLength(0);
  checked(JUMP, jump, checkout);
  expectChangeRow(checkout, stage);
  expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
    kind: "run-stage", stage, unit: "alpha", plan_approval: { status: "revise" },
  });
});

// The claimed Unit's Code Generation, built with no Unit receipts, after the
// chat compacted and the reviewer asked for repairs: its build comes back, as
// in the project's own walk, and is not held at a gate that cannot open.
describe("a claimed checkout's build comes back for the reviewer's repairs", () => {
  for (const [label, shape] of SHAPES) {
    test(`${label}: after the chat compacts and the review asks for repairs, next hands back the approved build`, () => {
      const { checkout } = claimedPastFunctionalDesign(shape, true);
      for (const slug of [NFR, "nfr-design", "infrastructure-design"]) {
        expect(next(checkout, [], NAMED_CHAT)).toMatchObject({ kind: "run-stage", stage: slug, unit: "alpha" });
        workStage(checkout, "alpha", slug, 1);
        approveStage(checkout, "alpha", slug, "awaiting-approval");
      }
      const stage = "code-generation";
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({ kind: "run-stage", stage, unit: "alpha" });
      const dir = stageDir(checkout, "alpha", stage);
      mkdirSync(dir, { recursive: true });
      const plan = join(dir, "code-generation-plan.md");
      writeFileSync(plan,
        "# Code Generation Plan\n\n## Summary\n\n- Builds: retry\n- Touches: src/\n- Tests: unit test\n\n" +
        "## Steps\n\n- [ ] Step 1: write `src/retry.ts`\n\n" + renderTestingContract(resolveTestingPosture(checkout)));
      writeFileSync(join(dir, "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun `bun test src/retry.test.ts`.\n");
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({ kind: "ask", ask_type: "plan-approval", stage, unit: "alpha" });
      says(checkout, "Approve Plan");
      const approval = run(LOG, ["answer", "--stage", stage, "--checkpoint", "plan-approval",
        "--details", "Approve Plan", "--session", SESSION], checkout,
      { ...NAMED_CHAT, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" });
      expect(approval.status, approval.out).toBe(0);
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
        kind: "run-stage", stage, unit: "alpha", plan_approval: { status: "approved" },
      });
      writeFileSync(plan, readFileSync(plan, "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
      mkdirSync(join(checkout, "src"), { recursive: true });
      writeFileSync(join(checkout, "src", "retry.ts"), "export const retry = true;\n");
      for (const name of ["code-summary", "traceability"]) {
        writeFileSync(join(dir, artifactFilename(name)), `# ${name}\n`);
      }
      writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({
        stage, unit: "alpha", version: 1, writes: [{ path: "src/retry.ts" }],
      }));
      const compacted = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "validate-state"], {
        cwd: checkout, encoding: "utf-8",
        env: { ...process.env, ...NAMED_CHAT, CLAUDE_PROJECT_DIR: checkout, AIDLC_PROJECT_DIR: checkout },
        input: JSON.stringify({ hook_event_name: "PreCompact", session_id: SESSION, cwd: checkout }),
      });
      expect(compacted.status, `${compacted.stdout}${compacted.stderr}`).toBe(0);
      const review = ["review", "--stage", stage, "--reviewer", REVIEWER, "--iteration", "1", "--unit", "alpha"];
      const requested = run(LOG, review, checkout, NAMED_CHAT);
      expect(requested.status, requested.out).toBe(0);
      const reviewFile = String((JSON.parse(requested.stdout.trim().split("\n").at(-1) ?? "{}") as { reviewFile?: unknown }).reviewFile ?? "");
      expect(reviewFile, requested.out).not.toBe("");
      mkdirSync(dirname(join(checkout, reviewFile)), { recursive: true });
      writeFileSync(join(checkout, reviewFile),
        `## Review\n\n**Verdict:** NOT-READY\n**Reviewer:** ${REVIEWER}\n**Date:** 2026-01-01T00:00:00Z\n**Iteration:** 1\n\n` +
        "### Findings\n\n**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n\n" +
        "**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n" +
        "| Major | src/retry.ts | retry never retries | retry three times |\n\n### Summary\n\nNot ready.\n");
      const verdict = run(LOG, [...review, "--verdict", "NOT-READY"], checkout, NAMED_CHAT);
      expect(verdict.status, verdict.out).toBe(0);
      expect(next(checkout, [], NAMED_CHAT)).toMatchObject({
        kind: "run-stage", stage, unit: "alpha", plan_approval: { status: "approved" },
      });
    });
  }
});
