// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-utility:intent-create, subcommand:aidlc-utility:recompose, function:inputsNote
//
// A stage reads what earlier stages wrote. When one of those files is missing,
// the step says whether that is by design, and only a real gap carries the line
// for the person ("Some inputs this stage usually reads are not here ...") and
// the recovery steps. What is by design is judged by this piece of work's own
// plan, whoever wrote the row:
//   - a stage the person took off the plan, when the work was created (--skip)
//     or while it ran ("skip <stage>" for a stage still ahead), leaves no gap;
//   - a stage the plan adds to its scope (--add) that left no file is a gap;
//   - with no change to the producer, a missing file of a stage that ran is a
//     gap, as it always was.
// Each case creates the work with the engine's own command and changes the plan
// only through the engine, so the plan rows are the ones the engine writes; the
// cases of t116 flip a seeded row instead.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, runOrchestrateNext } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const SEP = "\u2014";
const graph = JSON.parse(readFileSync(join(AIDLC_SRC, "tools", "data", "stage-graph.json"), "utf-8")) as Array<{ slug: string }>;
const LINE = 'Say to the person once: "Some inputs this stage usually reads are not here: ';

const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

type Step = {
  kind?: string;
  stage?: string;
  message?: string;
  consumes_absent?: Array<{ path: string; expected: boolean }>;
  inputs_note?: string;
  inline_context_after_check?: number;
};

function tool(path: string, args: string[], proj: string): string {
  const res = spawnSync(process.execPath, [path, ...args, "--project-dir", proj], {
    encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  expect(res.status, out).toBe(0);
  return out;
}

// New work on `scope` with the person's stage change at creation: the project
// and the state file creation wrote.
function create(scope: string, change: string[] = []): { proj: string; statePath: string } {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  tool(UTIL, ["intent-create", "--scope", scope, ...change, "--arguments", "fix the date parser"], proj);
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  return { proj, statePath: join(intents, readFileSync(join(intents, "active-intent"), "utf-8").trim(), "aidlc-state.md") };
}

// The step the engine hands the agent at `stage`: every stage before it that
// the plan runs done, `stage` in progress, the plan rows left as they are.
function stepAt(proj: string, statePath: string, stage: string): Step {
  let state = readFileSync(statePath, "utf-8");
  for (const { slug } of graph.slice(0, graph.findIndex((entry) => entry.slug === stage))) {
    state = state.replace(new RegExp(`^- \\[.\\] ${slug} ${SEP} EXECUTE`, "m"), `- [x] ${slug} ${SEP} EXECUTE`);
  }
  state = state
    .replace(new RegExp(`^- \\[.\\] ${stage} ${SEP}`, "m"), `- [-] ${stage} ${SEP}`)
    .replace(/^- \*\*Current Stage\*\*: .*$/m, `- **Current Stage**: ${stage}`);
  writeFileSync(statePath, state);
  const result = runOrchestrateNext(ORCH, proj, [], { env: { ...process.env } });
  expect(result.directive?.kind, result.out).toBe("run-stage");
  expect(result.directive?.stage).toBe(stage);
  return (result.directive ?? {}) as Step;
}

const row = (statePath: string, slug: string) =>
  readFileSync(statePath, "utf-8").split("\n").find((line) => line.includes(` ${slug} ${SEP} `));

// For each missing input a stage should have left: is its absence by design.
const from = (step: Step, producer: string) =>
  (step.consumes_absent ?? []).filter((entry) => entry.path.includes(`/${producer}/`)).map((entry) => entry.expected);

describe("t-skipped-stage-leaves-no-gap: a missing input is judged by this work's own plan", () => {
  test("a stage the person took off the plan at creation leaves no gap: the stage that reads its documents says nothing", () => {
    const { proj, statePath } = create("classic", ["--skip", "requirements-analysis"]);
    expect(row(statePath, "requirements-analysis")).toBe(`- [ ] requirements-analysis ${SEP} SKIP`);
    const step = stepAt(proj, statePath, "user-stories");
    expect({ requirements: from(step, "requirements-analysis"), line: step.inputs_note }).toEqual({
      requirements: [true],
      line: undefined,
    });
    expect(step.consumes_absent).toHaveLength(1);
  });

  test("a stage still ahead that the person skips while the work runs leaves no gap either", () => {
    const { proj, statePath } = create("classic");
    expect(row(statePath, "requirements-analysis")).toBe(`- [ ] requirements-analysis ${SEP} EXECUTE`);
    // The engine's own skip step names the plan change; the agent runs it.
    const asked = runOrchestrateNext(ORCH, proj, ["--skip", "requirements-analysis"], { env: { ...process.env } });
    const named = String((asked.directive as Step | null)?.message).match(/engine recompose --skip (\S+) --reason '([^']*)'/);
    expect(named?.[1], asked.out).toBe("requirements-analysis");
    tool(UTIL, ["recompose", "--skip", String(named?.[1]), "--reason", String(named?.[2])], proj);
    expect(row(statePath, "requirements-analysis")).toBe(`- [ ] requirements-analysis ${SEP} SKIP`);
    const step = stepAt(proj, statePath, "user-stories");
    expect({ requirements: from(step, "requirements-analysis"), line: step.inputs_note }).toEqual({
      requirements: [true],
      line: undefined,
    });
  });

  test("a stage the plan adds to its scope that left no file is a gap: the stage that reads it says so", () => {
    const { proj, statePath } = create("bugfix", ["--add", "ci-pipeline"]);
    expect(row(statePath, "ci-pipeline")).toBe(`- [ ] ci-pipeline ${SEP} EXECUTE`);
    const step = stepAt(proj, statePath, "deployment-pipeline");
    // Infrastructure Design stays off both the scope and the plan, so its two
    // files are missing by design beside the two CI Pipeline should have left.
    expect({ ci: from(step, "ci-pipeline"), infrastructure: from(step, "infrastructure-design") }).toEqual({
      ci: [false, false],
      infrastructure: [true, true],
    });
    const line = String(step.inputs_note);
    expect(line).toContain(LINE);
    expect(line).toContain("/ci-pipeline/");
    expect(line).not.toContain("/infrastructure-design/");
    // A stage missing an input it should have reads every listed file first:
    // its recovery comes before the check whether it has anything to deploy.
    expect(step.inline_context_after_check).toBeUndefined();
  });

  test("with the producer on scope and plan alike, its missing file is a gap as before", () => {
    const { proj, statePath } = create("classic");
    expect(row(statePath, "requirements-analysis")).toBe(`- [ ] requirements-analysis ${SEP} EXECUTE`);
    const step = stepAt(proj, statePath, "user-stories");
    expect(from(step, "requirements-analysis")).toEqual([false]);
    expect(step.consumes_absent).toHaveLength(1);
    const line = String(step.inputs_note);
    expect(line).toContain(LINE);
    expect(line).toContain("/requirements-analysis/requirements.md");
  });
});
