// covers: subcommand:aidlc-orchestrate:next
//
// t202 - the engine computes the gate's next-stage name. mechanism = cli.
//
// THE BUG: during Construction the approval gate's Approve option always read
// "Continue to Code Generation" regardless of the real next stage, because the
// "[next stage]" text was an LLM-filled placeholder the conductor guessed at and
// the run-stage directive carried no next-stage field. THE FIX: the engine
// attaches `next_stage` (aidlc-directive.ts) to every run-stage directive - the
// DISPLAY NAME of the next in-scope stage after the one being run, computed via
// nextInScopeStage (the same scope+state walk the post-approval advance uses),
// or null on the final in-scope stage. The conductor renders that value verbatim
// ("Continue to <next_stage>" / "Complete workflow"), never inferring it.
//
// SOURCE UNDER TEST (dist/claude/.claude/tools/aidlc-orchestrate.ts):
//   - buildRunStageDirective, the single run-stage build site: after building the
//     directive it computes nextInScopeStage(node.slug, scope, stateContent) and
//     sets directive.next_stage = next ? next.name : null.
//   - aidlc-directive.ts, the optional-nullable `next_stage` field on
//     RunStageDirective + its checkOptionalNullableString validation.
// The routing behaviour is observed on the JSON directive the spawned engine
// emits to stdout - mechanism = cli: SPAWN `bun aidlc-orchestrate.ts next` and
// assert on the parsed directive, the SAME process boundary t116 (emit/parse)
// and t186 (per-unit iteration) drive.
//
// FIXTURE DISCIPLINE (mirrors t186's seedProject): each case uses a FRESH temp
// project (createTestProject) with a CLEAN single-row-per-slug state covering
// every stage in graph order (NOT the synthetic duplicate-row
// state-construction.md fixture), so the graph walk nextInScopeStage runs and the
// state checkboxes stay consistent. Current Stage pivots to the stage under test,
// marked in-flight ([-]). The `Skeleton Stance` field is recorded so
// functional-design (the feature-scope skeleton-gate stage) resolves its gate to
// a boolean and iterates rather than emitting the unresolved sentinel, isolating
// the next_stage behaviour. In this fixture every stage is EXECUTE, so the next
// in-scope stage after functional-design is nfr-requirements ("NFR Requirements")
// - exactly the label the issue expects. All temp dirs are cleaned in afterEach.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededStateFile,
} from "../harness/fixtures.ts";
import { expectedStages } from "../harness/scope-run.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");

// The checkbox-row separator the state format uses (parseCheckboxes /
// parseStateStageSuffixes match on the U+2014 em dash). Built from its code
// point so this source carries no literal non-keyboard character.
const SEP = String.fromCharCode(0x2014);

// Every stage slug in compiled graph order. A row per slug keeps the state
// checkboxes and nextInScopeStage's graph walk fully consistent.
const ALL_SLUGS = [
  "workspace-scaffold",
  "workspace-detection",
  "state-init",
  "intent-capture",
  "market-research",
  "feasibility",
  "scope-definition",
  "team-formation",
  "rough-mockups",
  "approval-handoff",
  "reverse-engineering",
  "practices-discovery",
  "requirements-analysis",
  "user-stories",
  "refined-mockups",
  "domain-design",
  "units-generation",
  "contract-design",
  "delivery-planning",
  "functional-design",
  "nfr-requirements",
  "nfr-design",
  "infrastructure-design",
  "code-generation",
  "code-review",
  "build-and-test",
  "ci-pipeline",
  "deployment-pipeline",
  "environment-provisioning",
  "deployment-execution",
  "observability-setup",
  "incident-response",
  "performance-validation",
  "feedback-optimization",
];

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) cleanupTestProject(tempDirs.pop());
});

interface Directive {
  kind?: string;
  stage?: string;
  next_stage?: string | null;
  gate?: unknown;
  message?: string;
  reason?: string;
  [k: string]: unknown;
}

interface StateOptions {
  skipped?: string[];
  planSkipped?: string[];
  currentMarker?: "-" | " " | "?" | "R";
}

/**
 * A CLEAN state file with one checkbox row per slug in graph order. Current
 * Stage pivots to `current` (marked [-] in-flight); every slug BEFORE it in the
 * list is [x] completed; `skipped` slugs are stamped [S] with a SKIP suffix
 * override; the rest are pending. A recorded Skeleton Stance keeps
 * functional-design's gate a boolean so it iterates.
 */
function stateFile(
  current: string,
  opts: StateOptions = {},
): string {
  const skipped = new Set(opts.skipped ?? []);
  const planSkipped = new Set(opts.planSkipped ?? []);
  const currentIdx = ALL_SLUGS.indexOf(current);
  const row = (slug: string, i: number): string => {
    const marker = slug === current
      ? (opts.currentMarker ?? "-")
      : skipped.has(slug)
        ? "S"
        : i < currentIdx
          ? "x"
          : " ";
    const action = skipped.has(slug) || planSkipped.has(slug) ? "SKIP" : "EXECUTE";
    return `- [${marker}] ${slug} ${SEP} ${action}`;
  };
  const rows = ALL_SLUGS.map(row).join("\n");
  return `# AI-DLC State Tracking

## Project Information
- **Project**: gate next-stage test
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### STAGES
${rows}

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${current}
- **Status**: Running
`;
}

function seedProject(
  current: string,
  opts: StateOptions = {},
): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  writeFileSync(seededStateFile(proj), stateFile(current, opts));
  return proj;
}

function runNext(proj: string): Directive {
  const env = { ...process.env };
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  const r = runOrchestrateNext(ORCH, proj, [], { env });
  if (r.directive === null) {
    throw new Error(
      `runNext did not emit parseable JSON. status=${r.status}\n${r.stdout}\n${r.stderr}`,
    );
  }
  return r.directive as Directive;
}

/** Route an active stage through the report-owned skip recovery. */
function reportSkipped(proj: string, stage: string): Directive {
  const r = spawnSync(BUN, [
    ORCH,
    "report",
    "--stage",
    stage,
    "--result",
    "skipped",
    "--reason",
    "stage is SKIP in the approved workflow plan",
    "--project-dir",
    proj,
  ], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
  });
  try {
    return JSON.parse((r.stdout ?? "").trim()) as Directive;
  } catch {
    throw new Error(
      `reportSkipped did not emit parseable JSON. status=${r.status}\n${r.stdout}\n${r.stderr}`,
    );
  }
}

// Every stage the bugfix scope leaves out: no CI Pipeline, no Environment Provisioning.
const NOT_BUGFIX = ALL_SLUGS.filter((slug) => !expectedStages("bugfix", false).includes(slug));

function tool(proj: string, name: string, args: string[]): string {
  const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", name), ...args, "--project-dir", proj], {
    encoding: "utf-8",
    env: { ...process.env, AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1", AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout;
}

/** The reply that opens the current stage's gate, its documents written first. */
function openGate(proj: string, stage: string): Directive {
  const step = runNext(proj);
  expect(step.stage).toBe(stage);
  for (const path of step.produces as string[]) {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), path.endsWith(".json") ? "{}\n" : "# Written by the stage\n");
  }
  return JSON.parse(tool(proj, "aidlc-orchestrate.ts", ["report", "--stage", stage, "--result", "awaiting-approval"]));
}

const lines = (step: Directive): string[] => String(step.narration ?? "").split("\n");
const INTO_OPERATION = "Approving moves the work from Construction into Operation: ";

describe("t202 gate next-stage name (issue: approval option always said Code Generation)", () => {
  test("the gate warns about Operation before approval", () => {
    const gate = openGate(seedProject("ci-pipeline"), "ci-pipeline");
    expect(gate.next_stage).toBe("Deployment Pipeline");
    expect(lines(gate)).toContain(
      `${INTO_OPERATION}Deployment Pipeline, Environment Provisioning, Deployment Execution, then 4 more stages.`,
    );
  });

  // The names come from the plan: bugfix runs no Environment Provisioning, and
  // what the person took off the plan is not named.
  test("the gate names the Operation stages of the plan that runs", () => {
    const bugfix = openGate(seedProject("build-and-test", { planSkipped: NOT_BUGFIX }), "build-and-test");
    expect(bugfix.next_stage).toBe("Deployment Pipeline");
    expect(lines(bugfix)).toContain(`${INTO_OPERATION}Deployment Pipeline, then Deployment Execution.`);

    const one = openGate(
      seedProject("build-and-test", { planSkipped: [...NOT_BUGFIX, "deployment-pipeline"] }),
      "build-and-test",
    );
    expect(one.next_stage).toBe("Deployment Execution");
    expect(lines(one)).toContain(`${INTO_OPERATION}Deployment Execution.`);
  });

  test("an approval inside Construction says nothing of Operation", () => {
    const gate = openGate(seedProject("build-and-test"), "build-and-test");
    expect(gate.next_stage).toBe("CI Pipeline");
    expect(gate.narration).not.toContain("Operation");
  });

  // The person may come back to the open gate in a new chat, and approve there.
  test("the gate shown again says it again", () => {
    const proj = seedProject("build-and-test", { planSkipped: NOT_BUGFIX });
    openGate(proj, "build-and-test");
    const again = runNext(proj);
    expect(again.gate_only).toBe(true);
    expect(lines(again)).toContain(`${INTO_OPERATION}Deployment Pipeline, then Deployment Execution.`);
  });

  // The step tells the agent that an approval is its own only where the work has
  // Units (construction_policy). Told so, it asks nobody, and the first Operation
  // stage's own line tells the person (t-stage-start-count).
  test("a gate the step says the agent approves itself does not say what approving does", () => {
    const proj = seedProject("ci-pipeline");
    seedBoltDag(proj, ["alpha"]);
    writeFileSync(seededStateFile(proj), readFileSync(seededStateFile(proj), "utf-8")
      .replace("- **Skeleton Stance**: on", "- **Skeleton Stance**: off\n- **Construction Checkpoints**: enabled"));
    tool(proj, "aidlc-bolt.ts", ["set-autonomy", "--mode", "autonomous"]);
    expect(runNext(proj).construction_policy).toMatchObject({ autonomy: "autonomous", human_completion_required: false });
    const gate = openGate(proj, "ci-pipeline");
    expect(gate.next_stage).toBe("Deployment Pipeline");
    expect(gate.narration).not.toContain("Operation");
  });

  // Without Units no step tells the agent so, and it asked the person in three of
  // four live chats: the person asked is to hear it.
  test("with Continue automatically and no Units the gate says it, when it opens and when it is shown again", () => {
    const proj = seedProject("build-and-test", { planSkipped: NOT_BUGFIX });
    tool(proj, "aidlc-bolt.ts", ["set-autonomy", "--mode", "autonomous"]);
    expect(runNext(proj).construction_policy).toBeUndefined();
    const gate = openGate(proj, "build-and-test");
    expect(lines(gate)).toContain(`${INTO_OPERATION}Deployment Pipeline, then Deployment Execution.`);
    expect(lines(runNext(proj))).toContain(`${INTO_OPERATION}Deployment Pipeline, then Deployment Execution.`);
  });

  // 1: the headline case. functional-design in-flight, feature scope (every
  // stage EXECUTE) -> the gated directive names its true next EXECUTE stage,
  // NFR Requirements, NOT a guessed "Code Generation".
  test("1: functional-design carries next_stage = NFR Requirements (the real next EXECUTE stage)", () => {
    const proj = seedProject("functional-design");
    const d = runNext(proj);
    expect(d.kind).toBe("run-stage");
    expect(d.stage).toBe("functional-design");
    expect(d.next_stage).toBe("NFR Requirements");
    // The old bug: this was always "Code Generation".
    expect(d.next_stage).not.toBe("Code Generation");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // 2: a SKIP-stamped next stage is walked over. With nfr-requirements SKIP for
  // this workflow, functional-design's next EXECUTE stage becomes NFR Design.
  test("2: a SKIP-stamped next stage is skipped over in next_stage", () => {
    const proj = seedProject("functional-design", { skipped: ["nfr-requirements"] });
    const d = runNext(proj);
    expect(d.stage).toBe("functional-design");
    expect(d.next_stage).toBe("NFR Design");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // 3: the final in-scope stage carries next_stage = null. feedback-optimization
  // is the last stage in the graph, so no EXECUTE stage follows it regardless of
  // scope -> the conductor renders "Complete workflow".
  test("3: the final in-scope stage carries next_stage null", () => {
    const proj = seedProject("feedback-optimization");
    const d = runNext(proj);
    expect(d.kind).toBe("run-stage");
    expect(d.stage).toBe("feedback-optimization");
    expect(d.next_stage).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // 4: the advance path also carries next_stage. When the current stage is
  // COMPLETE, `next` walks to the next EXECUTE stage and emits IT; that emitted
  // directive names the stage after it. functional-design [x] (its next
  // nfr-requirements is current) -> emit nfr-requirements, next_stage NFR Design.
  test("4: the advance-path directive names the stage after the one it emits", () => {
    const proj = seedProject("nfr-requirements");
    const d = runNext(proj);
    expect(d.stage).toBe("nfr-requirements");
    expect(d.next_stage).toBe("NFR Design");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // 5: stale state must not turn a plan-SKIP row into a run-stage. Use
  // code-generation because its graph applicability is ALWAYS: the approved
  // plan axis still wins, report accepts the engine-named recovery, and routing
  // walks over the following plan-SKIP row to the next EXECUTE stage.
  test("5: an active plan-SKIP cursor self-recovers without executing an ALWAYS stage", () => {
    const proj = seedProject("code-generation", {
      planSkipped: ["code-generation", "code-review", "build-and-test"],
    });

    const recovery = runNext(proj);
    expect(recovery.kind).toBe("print");
    expect(recovery.stage).toBeUndefined();
    expect(recovery.message).toContain("Do not run this stage");
    expect(recovery.message).toContain(
      "report --stage code-generation --result skipped",
    );

    const report = reportSkipped(proj, "code-generation");
    expect(report.kind).toBe("done");
    expect(report.reason).toContain('Committed skip for "code-generation"');

    const state = readFileSync(seededStateFile(proj), "utf-8");
    expect(state).toContain(`- [S] code-generation ${SEP} SKIP`);
    expect(state).toContain(`- [ ] code-review ${SEP} SKIP`);
    expect(state).toContain(`- [ ] build-and-test ${SEP} SKIP`);
    expect(state).toContain("- **Current Stage**: ci-pipeline");

    const resumed = runNext(proj);
    expect(resumed.kind).toBe("run-stage");
    expect(resumed.stage).toBe("ci-pipeline");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("6: a malformed pending plan-SKIP cursor fails closed instead of emitting run-stage", () => {
    const proj = seedProject("code-generation", {
      planSkipped: ["code-generation"],
      currentMarker: " ",
    });
    const before = readFileSync(seededStateFile(proj), "utf-8");

    const d = runNext(proj);
    expect(d.kind).toBe("error");
    expect(d.stage).toBeUndefined();
    expect(d.message).toContain("Refusing to emit run-stage");
    expect(d.message).toContain("doctor` for the exact fix");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("7: a terminal user-stories fixture must skip the v8 contract-design row", () => {
    const laterStages = ALL_SLUGS.slice(ALL_SLUGS.indexOf("user-stories") + 1);
    const stale = seedProject("user-stories", {
      skipped: laterStages.filter((slug) => slug !== "contract-design"),
    });
    expect(runNext(stale).next_stage).toBe("Contract Design");

    const current = seedProject("user-stories", { skipped: laterStages });
    expect(runNext(current).next_stage).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
