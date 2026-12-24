// covers: subcommand:aidlc-jump:execute, subcommand:aidlc-jump:reopen, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report
// covers: function:soloJumpBackRefusal, function:soloUnitStepChange
//
// Solo unit-major Construction (#4069): a change to one Unit's design step
// stays that Unit's. alpha finished its steps, beta is on its way, gamma has
// not started. Request Changes on beta's Functional Design (named or not, on
// the step or after beta moved on) reopens that step for beta only, and a jump
// back to it for every Unit (`jump execute --direction backward|redo`) is
// refused with the way that keeps alpha's work. alpha's finished work stays,
// and the walk goes on with beta. With no other Unit's finished work at stake
// the whole-stage redo goes as it always has. A question box's pick of
// Request Changes alone asks once what should change and records nothing; the
// change they then type is the reopen's. A typed reply is the agent's to read.
//
// Mechanism: cli - spawns the shipped tools against temp projects created via
// intent-create, walked to a Unit's step through the tools (the fixture of
// t-skip-mid-walk); the person's words go through the human-turn hook.
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { cleanupTestProject, runOrchestrateNext, setupIntegrationProject } from "../harness/fixtures.ts";
import {
  artifactFilename, auditBlockField, readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS * 3);

const SESSION = "01995000-7a11-7000-8000-00000000e3e3";
const PERSON = "the person asked to skip it";
// The project's copy tree names its tools with the copy launch's two Bun options.
const ORCHESTRATE = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts");

const env: Record<string, string | undefined> = { ...process.env, AIDLC_SESSION_OVERRIDE: SESSION, AIDLC_UNATTENDED: "0" };
for (const key of ["AIDLC_SCOPE_MAPPING", "AIDLC_SCOPE_GRID", "AIDLC_SCOPES_DIR", "AIDLC_COMPOSED_SCOPES_DIR", "AIDLC_STAGE_GRAPH", "AWS_AIDLC_DEFAULT_SCOPE"]) {
  delete env[key];
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
});

const DESIGN: Record<string, { produces: string[]; reviewed: string }> = {
  "functional-design": { produces: ["entities", "rules", "functional-spec", "frontend-components", "traceability"], reviewed: "functional-spec" },
  "nfr-requirements": {
    produces: ["performance-requirements", "security-requirements", "scalability-requirements", "reliability-requirements", "observability-requirements", "tech-stack-decisions", "traceability"],
    reviewed: "security-requirements",
  },
  "nfr-design": {
    produces: ["performance-design", "security-design", "scalability-design", "reliability-design", "observability-design", "logical-components", "traceability"],
    reviewed: "security-design",
  },
  "infrastructure-design": { produces: ["infrastructure-specification", "monitoring-design", "cicd-pipeline", "traceability"], reviewed: "cicd-pipeline" },
};

function run(proj: string, tool: string, args: string[]): { status: number; out: string } {
  const res = spawnSync(process.execPath, [join(proj, ".claude", "tools", tool), ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...env, CLAUDE_PROJECT_DIR: proj },
    cwd: proj,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

// The person's message, through the human-turn hook every harness uses; the
// id of the message the hook kept.
function turn(proj: string, payload: Record<string, unknown>): string | null {
  const res = spawnSync(process.execPath, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ session_id: SESSION, ...payload }),
    env: { ...env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(res.status, res.stderr).toBe(0);
  const kept = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  return kept === undefined ? null : auditBlockField(kept.block, "Message Id");
}

// What the person types.
function says(proj: string, prompt: string): string | null {
  return turn(proj, { hook_event_name: "UserPromptSubmit", prompt });
}

// The person's answer in the gate's question box: one of the labels it offered.
function picks(proj: string, answer: string, labels: string[] = ["Approve", "Request Changes"]): string | null {
  const question = "Functional Design is ready. How would you like to proceed?";
  return turn(proj, {
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question, options: labels.map((label) => ({ label })) }] },
    tool_response: { answers: { [question]: answer } },
  });
}

function stateFile(proj: string): string {
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  const record = readdirSync(intents).find((name) => existsSync(join(intents, name, "aidlc-state.md")));
  return join(intents, String(record), "aidlc-state.md");
}

type Step = {
  kind?: string;
  stage?: string;
  unit?: string;
  message?: string;
  receipt?: string;
  construction_checkpoint?: unknown;
  kept_replies?: unknown;
};

function next(proj: string, args: string[] = []): Step {
  const tool = join(proj, ".claude", "tools", "aidlc-orchestrate.ts");
  const opts = { cwd: proj, env: { ...env, CLAUDE_PROJECT_DIR: proj } };
  let step = runOrchestrateNext(tool, proj, args, opts).directive as Step;
  if (step?.kind === "load-steering") {
    const res = run(proj, "aidlc-orchestrate.ts", ["continue", String(step.receipt)]);
    step = JSON.parse(res.out.split("\n").find((line) => line.trim().startsWith("{")) ?? "{}") as Step;
  }
  return step;
}

// A feature piece of work walked Unit by Unit, Current Stage left on
// Functional Design as the walk leaves it. `units[0]`'s first `designed`
// design steps (all four with true, none with false) are written, reviewed
// READY and recorded complete through the tools, so it is on the next one, or
// on its Code Generation after all four.
// The person turned the summary confirmation off earlier.
function walk(units: string[], designed: boolean | number = true): string {
  const steps = Object.entries(DESIGN).slice(0, designed === true ? 4 : designed === false ? 0 : designed);
  const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true });
  tempDirs.push(proj);
  const created = run(proj, "aidlc-utility.ts", ["intent-create", "--scope", "feature"]);
  expect(created.status, created.out).toBe(0);
  const path = stateFile(proj);
  const record = dirname(path);
  let seen = false;
  const lines = readFileSync(path, "utf-8").split("\n").map((line) => {
    const row = /^- \[.\] ([a-z0-9-]+) \u2014 (EXECUTE|SKIP)$/.exec(line);
    if (!row) return line;
    if (row[1] === "functional-design") {
      seen = true;
      return `- [-] ${row[1]} \u2014 ${row[2]}`;
    }
    return !seen && row[2] === "EXECUTE" ? `- [x] ${row[1]} \u2014 ${row[2]}` : line;
  });
  writeFileSync(path, lines.join("\n")
    .replace(/- \*\*Current Stage\*\*: .*/, "- **Current Stage**: functional-design")
    .replace(/- \*\*In Progress\*\*: .*/, "- **In Progress**: functional-design")
    .replace(/- \*\*Lifecycle Phase\*\*: .*/, "- **Lifecycle Phase**: CONSTRUCTION")
    .replace("- **State Version**: 8", "- **State Version**: 8\n- **Unit Ownership**: solo\n- **Skeleton Stance**: on")
    .replace(/- \*\*Summary Confirmation\*\*: .*/, "- **Summary Confirmation**: off (set by you)"));
  writeFileSync(join(record, "runtime-graph.json"), `${JSON.stringify({
    bolt_dag: { units: units.map((name) => ({ name, depends_on: [] })), batches: [units] },
  }, null, 2)}\n`);
  const unit = units[0];
  design(proj, unit, steps.length);
  const at = next(proj);
  expect(at.kind, JSON.stringify(at)).toBe("run-stage");
  expect(at.stage).toBe([...Object.keys(DESIGN), "code-generation"][steps.length]);
  expect(at.unit).toBe(unit);
  return proj;
}

// `unit`'s first `count` design steps written, reviewed READY and recorded
// complete through the tools.
function design(proj: string, unit: string, count: number): void {
  const record = dirname(stateFile(proj));
  const reviewer = "aidlc-architecture-reviewer-agent";
  for (const [stage, { produces, reviewed }] of Object.entries(DESIGN).slice(0, count)) {
    const dir = join(record, "construction", unit, stage);
    mkdirSync(dir, { recursive: true });
    for (const name of produces) writeFileSync(join(dir, artifactFilename(name)), `# ${name} for ${unit}\n`);
    const review = ["review", "--stage", stage, "--reviewer", reviewer, "--unit", unit, "--iteration", "1"];
    const asked = run(proj, "aidlc-log.ts", review);
    expect(asked.status, asked.out).toBe(0);
    appendFileSync(join(dir, artifactFilename(reviewed)),
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    const verdict = run(proj, "aidlc-log.ts", [...review, "--verdict", "READY"]);
    expect(verdict.status, verdict.out).toBe(0);
    for (const verb of ["start", "complete"]) {
      const done = run(proj, "aidlc-state.ts", ["unit", verb, "--stage", stage, "--unit", unit]);
      expect(done.status, done.out).toBe(0);
    }
  }
}

function runNamed(proj: string, command: string): { status: number; out: string } {
  const words = command.split(" ");
  const at = words.findIndex((word) => word.endsWith("aidlc.ts") || word.endsWith("aidlc-orchestrate.ts"));
  const args: string[] = [];
  let quoted: string | null = null;
  for (const word of words.slice(at + 1)) {
    if (quoted !== null) {
      quoted += ` ${word}`;
      if (word.endsWith("'")) {
        args.push(quoted.slice(1, -1));
        quoted = null;
      }
    } else if (word.startsWith("'") && !word.endsWith("'")) quoted = word;
    else args.push(word.replace(/^'(.*)'$/, "$1"));
  }
  return run(proj, words[at].endsWith("aidlc.ts") ? "aidlc.ts" : "aidlc-orchestrate.ts", args);
}

const THIS_UNIT = `${ORCHESTRATE} report --stage code-generation --unit alpha --result skipped --reason '${PERSON}'`;

function state(proj: string): string {
  return readFileSync(stateFile(proj), "utf-8");
}

const FD = "functional-design";

// alpha finished (its four design steps done, its code skipped for it), beta
// on its way, gamma not started. With `betaDesigned`, beta finished its
// Functional Design and is on NFR Requirements; else beta is on Functional
// Design with its work written and reviewed, owing only its completion.
function betaOnItsWay(betaDesigned: boolean): string {
  const proj = walk(["alpha", "beta", "gamma"]);
  const skipped = runNamed(proj, THIS_UNIT);
  expect(skipped.status, skipped.out).toBe(0);
  const at = next(proj);
  expect([at.stage, at.unit], JSON.stringify(at)).toEqual([FD, "beta"]);
  if (betaDesigned) {
    design(proj, "beta", 1);
    const on = next(proj);
    expect([on.stage, on.unit], JSON.stringify(on)).toEqual(["nfr-requirements", "beta"]);
    return proj;
  }
  const record = dirname(stateFile(proj));
  const reviewer = "aidlc-architecture-reviewer-agent";
  const { produces, reviewed } = DESIGN[FD];
  const dir = join(record, "construction", "beta", FD);
  mkdirSync(dir, { recursive: true });
  for (const name of produces) writeFileSync(join(dir, artifactFilename(name)), `# ${name} for beta\n`);
  expect(run(proj, "aidlc-state.ts", ["unit", "start", "--stage", FD, "--unit", "beta"]).status).toBe(0);
  const review = ["review", "--stage", FD, "--reviewer", reviewer, "--unit", "beta", "--iteration", "1"];
  expect(run(proj, "aidlc-log.ts", review).status).toBe(0);
  appendFileSync(join(dir, artifactFilename(reviewed)),
    `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
  expect(run(proj, "aidlc-log.ts", [...review, "--verdict", "READY"]).status).toBe(0);
  return proj;
}

// The commands a print names before the line it has the agent tell the person.
function runPrinted(proj: string, message: string): void {
  for (const [, name, rest] of message.split("then tell the person")[0].matchAll(/`[^`]*\.claude\/tools\/aidlc-([\w-]+)\.ts ([^`]+)`/g)) {
    const argv = [...rest.matchAll(/'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2]);
    const ran = run(proj, `aidlc-${name}.ts`, argv);
    expect(ran.status, ran.out).toBe(0);
  }
}

function events(proj: string, event: string): string[] {
  return readAuditShardEvents(proj).filter((row) => row.event === event).map((row) => row.block);
}

// alpha's Functional Design still counts as finished: no rejection or jump
// that starts it over, and the walk is on beta's Functional Design.
function onlyBetaReopened(proj: string, via: string): void {
  const rejected = events(proj, "GATE_REJECTED");
  expect(rejected.map((block) => auditBlockField(block, "Unit"))).toEqual(["beta"]);
  expect(auditBlockField(rejected[0], "Reopen")).toBe(via);
  expect(events(proj, "STAGE_JUMPED")).toEqual([]);
  const after = next(proj);
  expect([after.kind, after.stage, after.unit], JSON.stringify(after).slice(0, 600)).toEqual(["run-stage", FD, "beta"]);
}

describe("solo unit-major: a change to one Unit's design step stays that Unit's (#4069)", () => {
  for (const unit of [["--unit", "beta"], []]) {
    const label = unit.length > 0 ? "naming beta" : "naming no Unit";
    test(`Request Changes on beta's finished Functional Design, ${label}, reopens it for beta only`, () => {
      const proj = betaOnItsWay(true);
      says(proj, "Request Changes: the functional design of beta should greet in Portuguese");
      const reported = run(proj, "aidlc-orchestrate.ts", [
        "report", "--stage", FD, "--result", "rejected", ...unit, "--user-input", "Request Changes",
      ]);
      expect(reported.status, reported.out).toBe(0);
      const step = JSON.parse(reported.out.trim()) as Step;
      expect(step.kind, reported.out).toBe("print");
      expect(step.message).toContain("reopen --target functional-design --stages functional-design,");
      expect(step.message).toContain("--units beta --scope feature --via change");
      expect(step.message).toContain('"Making your change in Functional Design for unit beta. alpha keeps its finished work."');
      expect(events(proj, "GATE_REJECTED")).toEqual([]);
      runPrinted(proj, String(step.message));
      onlyBetaReopened(proj, "change");
    });
  }

  // #4494's shape: the agent names the Unit with --unit and passes the
  // person's feedback as --reason, with no --user-input. It is beta's change
  // only: no stage-wide rejection, and alpha's receipts still count.
  test("report --result rejected --unit beta --reason, after beta finished Functional Design, reopens it for beta only (#4494)", () => {
    const proj = betaOnItsWay(true);
    const receipts = events(proj, "UNIT_COMPLETED").filter((block) => auditBlockField(block, "Unit") === "alpha");
    says(proj, "Request Changes: the functional design of beta should greet in Portuguese");
    const before = state(proj);
    const reported = run(proj, "aidlc-orchestrate.ts", [
      "report", "--result", "rejected", "--stage", FD, "--unit", "beta", "--reason", "greet in Portuguese",
    ]);
    expect(reported.status, reported.out).toBe(0);
    expect(reported.out).not.toContain("Recorded rejected");
    const step = JSON.parse(reported.out.trim()) as Step;
    expect(step.kind, reported.out).toBe("print");
    expect(step.message).toContain("--units beta --scope feature --via change");
    expect(events(proj, "GATE_REJECTED")).toEqual([]);
    expect(state(proj)).toBe(before);
    runPrinted(proj, String(step.message));
    for (const event of ["GATE_REJECTED", "STAGE_REVISING"]) {
      expect(events(proj, event).map((block) => auditBlockField(block, "Unit")).filter((unit) => unit === null), event).toEqual([]);
    }
    expect(state(proj)).not.toContain(`- [R] ${FD}`);
    expect(events(proj, "UNIT_COMPLETED").filter((block) => auditBlockField(block, "Unit") === "alpha")).toEqual(receipts);
    onlyBetaReopened(proj, "change");
  });

  test("Request Changes at beta's own Functional Design step, naming no Unit, reopens it for beta only", () => {
    const proj = betaOnItsWay(false);
    says(proj, "Request Changes: the functional design of beta should greet in Portuguese");
    const reported = run(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", FD, "--result", "rejected", "--user-input", "Request Changes",
    ]);
    expect(reported.status, reported.out).toBe(0);
    const step = JSON.parse(reported.out.trim()) as Step;
    expect(step.kind, reported.out).toBe("print");
    expect(step.message).toContain("--units beta --scope feature --via change");
    runPrinted(proj, String(step.message));
    onlyBetaReopened(proj, "change");
  });

  // A Unit the work does not have, or no Unit named for a step the walk's Unit
  // has not reached, rejects nothing for every Unit.
  test("Request Changes for a Unit the work does not have, or for a step the walk's Unit has not reached, reopens nothing", () => {
    const proj = betaOnItsWay(false);
    says(proj, "Request Changes: the nfr design should use a queue");
    const unknown = run(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", FD, "--result", "rejected", "--unit", "betta", "--user-input", "Request Changes",
    ]);
    expect(JSON.parse(unknown.out.trim()), unknown.out).toMatchObject({ kind: "error" });
    expect(unknown.out).toContain("betta is not one of this work's units (alpha, beta, gamma).");
    const ahead = run(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", "nfr-design", "--result", "rejected", "--user-input", "Request Changes",
    ]);
    const asked = JSON.parse(ahead.out.trim()) as Step;
    expect(asked.kind, ahead.out).toBe("print");
    expect(asked.message).toContain("which unit's NFR Design the change is for (alpha)");
    expect(events(proj, "GATE_REJECTED")).toEqual([]);
    expect(events(proj, "STAGE_JUMPED")).toEqual([]);
  });

  for (const direction of ["backward", "redo"]) {
    test(`a ${direction} jump to Functional Design for every Unit is refused, and the way it names reopens beta only`, () => {
      const proj = betaOnItsWay(true);
      const before = state(proj);
      const jumped = run(proj, "aidlc-jump.ts", ["execute", "--target", FD, "--direction", direction, "--scope", "feature"]);
      expect(jumped.status, jumped.out).not.toBe(0);
      expect(jumped.out).toContain("Refusing to go back to Functional Design for every unit");
      expect(jumped.out).toContain("the finished work of alpha over");
      expect(jumped.out).toContain("For unit beta only, run `next --stage functional-design`.");
      expect(jumped.out).toContain("`next --stage functional-design --unit <name>`");
      expect(jumped.out).toContain("`next --stage functional-design --every-unit`");
      expect(state(proj)).toBe(before);
      expect(events(proj, "STAGE_JUMPED")).toEqual([]);
      const step = next(proj, ["--stage", FD]);
      expect(step.kind, JSON.stringify(step)).toBe("print");
      expect(step.message).toContain("--units beta --scope feature");
      runPrinted(proj, String(step.message));
      const rejected = events(proj, "GATE_REJECTED");
      expect(rejected.map((block) => auditBlockField(block, "Unit"))).toEqual(["beta"]);
      const after = next(proj);
      expect([after.kind, after.stage, after.unit], JSON.stringify(after).slice(0, 600)).toEqual(["run-stage", FD, "beta"]);
    });
  }

  // At beta's own step, `next --stage` carries on there, so the refusal names
  // only the forms that say which Unit.
  test("a redo jump while beta is on Functional Design names the Unit forms only", () => {
    const proj = betaOnItsWay(false);
    const jumped = run(proj, "aidlc-jump.ts", ["execute", "--target", FD, "--direction", "redo", "--scope", "feature"]);
    expect(jumped.status, jumped.out).not.toBe(0);
    expect(jumped.out).toContain("`next --stage functional-design --unit <name>`");
    expect(jumped.out).not.toContain("For unit beta only");
    expect(jumped.out).toContain("If the person did not say which, ask them once.");
  });

  // No other Unit's finished work at stake: the stage is redone for every Unit
  // as before.
  test("the whole-stage redo still goes when no other Unit finished the step", () => {
    for (const units of [["alpha", "beta"], ["alpha"]]) {
      const proj = walk(units, units.length === 1 ? 1 : false);
      const jumped = run(proj, "aidlc-jump.ts", ["execute", "--target", FD, "--direction", "redo", "--scope", "feature"]);
      expect(jumped.status, jumped.out).toBe(0);
      expect(JSON.parse(jumped.out.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ direction: "redo", stages_reset: [FD] });
      expect(events(proj, "STAGE_JUMPED")).toHaveLength(1);
      const after = next(proj);
      expect([after.stage, after.unit], JSON.stringify(after).slice(0, 600)).toEqual([FD, "alpha"]);
    }
  });

  // Request Changes on the only Unit's step is still the stage's own rejection.
  test("Request Changes with no other Unit's finished work is the stage's own rejection", () => {
    const proj = walk(["alpha", "beta"], false);
    says(proj, "Request Changes: greet in Portuguese");
    const reported = run(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", FD, "--result", "rejected", "--user-input", "Request Changes",
    ]);
    expect(reported.status, reported.out).toBe(0);
    expect(reported.out).toContain('Recorded rejected for \\"functional-design\\".');
    expect(events(proj, "GATE_REJECTED").map((block) => auditBlockField(block, "Unit"))).toEqual([null]);
  });

  // A reply that is only the Request Changes choice says nothing about what to
  // change: the report asks once, ends the turn and records nothing, and the
  // change they type next is the reopen's, with both messages. A change they
  // already said is never asked for again.
  const ASK_WHAT_CHANGES = 'Ask "What should change?", end the turn, and pass their answer.';
  const CHANGE = "the functional design of beta should greet in Portuguese";
  const reject = (proj: string, unit: readonly string[], extra: string[] = []): Step & { ends_turn?: boolean } => {
    const reported = run(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", FD, "--result", "rejected", ...unit, "--user-input", "Request Changes", ...extra,
    ]);
    expect(reported.status, reported.out).toBe(0);
    return JSON.parse(reported.out.trim()) as Step & { ends_turn?: boolean };
  };
  const reopensWithTheirChange = (proj: string, step: Step & { ends_turn?: boolean }, ids: Array<string | null>): void => {
    expect(step.message).toContain("--units beta --scope feature --via change");
    expect(step.message).not.toContain("What should change?");
    expect(step.ends_turn).not.toBe(true);
    runPrinted(proj, String(step.message));
    const [row] = events(proj, "GATE_REJECTED");
    expect(auditBlockField(row, "Feedback") ?? "").toContain(CHANGE);
    expect(auditBlockField(row, "Message Id")).toBe(ids.at(-1) ?? null);
    if (ids.length > 1) expect(auditBlockField(row, "Message Ids")).toBe(ids.join(","));
    onlyBetaReopened(proj, "change");
  };

  for (const [pick, unit] of [["Request Changes", []], ["Request Changes (Recommended)", ["--unit", "beta"]]] as const) {
    test(`a question box pick of ${pick} alone on beta's finished Functional Design${unit.length > 0 ? ", naming beta," : ""} asks what should change; the change they type next reopens it for beta only`, () => {
      const proj = betaOnItsWay(true);
      const chose = picks(proj, pick, ["Approve", pick]);
      const asked = reject(proj, unit);
      expect(asked.kind, JSON.stringify(asked)).toBe("print");
      expect(asked.message).toContain(ASK_WHAT_CHANGES);
      expect(asked.message).not.toContain("--via change");
      expect(asked.ends_turn).toBe(true);
      expect(events(proj, "GATE_REJECTED")).toEqual([]);
      const change = says(proj, CHANGE);
      reopensWithTheirChange(proj, reject(proj, unit), [chose, change]);
    });
  }

  test("a change typed after a question box pick of Request Changes, with no question between, reopens it for beta only at once, with nothing asked", () => {
    const proj = betaOnItsWay(true);
    const chose = picks(proj, "Request Changes");
    const change = says(proj, CHANGE);
    reopensWithTheirChange(proj, reject(proj, []), [chose, change]);
  });

  // A reason of the agent's own beside a bare pick lifts the ask, as at a
  // stage gate: the reopen goes on at once and nothing is asked.
  test("a question box pick of Request Changes with a reason of the agent's own reopens it for beta only at once, with nothing asked", () => {
    const proj = betaOnItsWay(true);
    picks(proj, "Request Changes");
    const step = reject(proj, [], ["--reason", "make the design greet in Portuguese"]);
    expect(step.message).toContain("--units beta --scope feature --via change");
    expect(step.message).not.toContain("What should change?");
    expect(step.ends_turn).not.toBe(true);
    runPrinted(proj, String(step.message));
    onlyBetaReopened(proj, "change");
  });

  // After the ask, a reason of the agent's own with no new reply of theirs is
  // the way on, as at a stage gate: the reopen goes on, nothing is asked again,
  // and the row keeps the pick alone, the only words of theirs.
  test("after the ask, a report with a reason of the agent's own and no new reply reopens it for beta only, the row keeping the pick alone", () => {
    const proj = betaOnItsWay(true);
    const chose = picks(proj, "Request Changes");
    const asked = reject(proj, []);
    expect(asked.message).toContain(ASK_WHAT_CHANGES);
    expect(asked.ends_turn).toBe(true);
    const step = reject(proj, [], ["--reason", "make the design greet in Portuguese"]);
    expect(step.message).toContain("--units beta --scope feature --via change");
    expect(step.message).not.toContain("What should change?");
    expect(step.ends_turn).not.toBe(true);
    runPrinted(proj, String(step.message));
    const [row] = events(proj, "GATE_REJECTED");
    expect(auditBlockField(row, "Feedback")).toBe("Request Changes");
    expect(auditBlockField(row, "Message Id")).toBe(chose);
    onlyBetaReopened(proj, "change");
  });

  // A typed Request Changes is the agent's to read: the engine reads no typed
  // words, so the reopen goes on at once and files the pick as typed.
  test("a typed bare Request Changes reopens it for beta only at once, with nothing asked", () => {
    const proj = betaOnItsWay(true);
    const chose = says(proj, "Request Changes");
    const step = reject(proj, []);
    expect(step.message).toContain("--units beta --scope feature --via change");
    expect(step.message).not.toContain("What should change?");
    expect(step.ends_turn).not.toBe(true);
    runPrinted(proj, String(step.message));
    const [row] = events(proj, "GATE_REJECTED");
    expect(auditBlockField(row, "Feedback")).toBe("Request Changes");
    expect(auditBlockField(row, "Message Id")).toBe(chose);
    onlyBetaReopened(proj, "change");
  });
});
