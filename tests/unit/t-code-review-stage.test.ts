// covers: stage:construction/code-review, file:aidlc-common/stages/construction/code-review.md, file:agents/aidlc-code-reviewer-agent.md, function:parseStateStageSuffixes, subcommand:aidlc-bolt:checkpoint, subcommand:aidlc-orchestrate:next, subcommand:aidlc-utility:recompose
//
// Code Review (#801) is a first-class stage after Code Generation and before
// Build and Test. The code reviewer reviews each Unit's source in one advisory
// pass, and the person decides at the Unit's approval. What that approval shows
// of the findings is not checked here.
//
// Placement: the compiled graph orders Code Generation, Code Review, Build and
// Test; enterprise and feature run it, every other scope does not, and any
// piece of work adds it with `--add code-review`; in a Unit-major walk it is the
// Unit's last step. Work whose record was written before the stage existed (a
// Code Generation row and no Code Review row) keeps the plan the person
// approved. A plan that skips Code Generation skips Code Review with it.
//
// Gate: the review is one pass. A NOT-READY pass asks for no second one: the
// Unit goes to its approval with the findings open.
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, resetAidlcEnv,
  runOrchestrateNext, seedAidlcMemory, seedBoltDag, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename, findStageBySlug, latestMainWorkflowStageRunFloorForProject, loadScopeMapping,
  loadStageGraph, nextInScopeStage, parseStateStageSuffixes, reviewArtifactFingerprint,
  unitMajorConstructionStageSlugs,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

const CG = "code-generation";
const CR = "code-review";
const DASH = "\u2014";
const SESSION = "01995000-7a11-7000-8000-00000000c801";
const RUNS = ["enterprise", "feature"];
const SKIPS = ["classic", "bugfix", "mvp", "infra", "refactor", "security-patch", "workshop", "poc", "express"];

describe("t-code-review-stage: placement", () => {
  test("the graph puts Code Review after Code Generation and before Build and Test", () => {
    const graph = loadStageGraph();
    const index = (slug: string) => graph.findIndex((stage) => stage.slug === slug);
    expect(index(CR)).toBeGreaterThan(index(CG));
    expect(index(CR)).toBeLessThan(index("build-and-test"));
    const stage = findStageBySlug(CR);
    expect(stage).toMatchObject({
      phase: "construction",
      for_each: "unit-of-work",
      lead_agent: "aidlc-code-reviewer-agent",
      reviewer: "aidlc-code-reviewer-agent",
      review_artifact: "code-review",
      review_class: "advisory",
    });
    expect(stage).not.toHaveProperty("repair_agent");
    expect(stage?.requires_stage).toContain(CG);
    expect(findStageBySlug("build-and-test")?.requires_stage).toContain(CR);
  });

  test("enterprise and feature run it; every other scope does not", () => {
    const grid = loadScopeMapping();
    for (const scope of RUNS) {
      expect(grid[scope]?.stages[CR], scope).toBe("EXECUTE");
      expect(nextInScopeStage(CG, scope)?.slug, scope).toBe(CR);
      expect(nextInScopeStage(CR, scope)?.slug, scope).toBe("build-and-test");
    }
    for (const scope of SKIPS) {
      expect(grid[scope]?.stages[CR], scope).toBe("SKIP");
      expect(nextInScopeStage(CG, scope)?.slug, scope).toBe("build-and-test");
    }
  });

  test("in a Unit-major walk it is each Unit's last step", () => {
    expect(unitMajorConstructionStageSlugs("feature", "").at(-1)).toBe(CR);
  });

  test("a record written before the stage existed keeps the plan the person approved; a new one lists it", () => {
    const older = `- [-] ${CG} ${DASH} EXECUTE\n- [ ] build-and-test ${DASH} EXECUTE\n`;
    expect(parseStateStageSuffixes(older).get(CR)).toBe("SKIP");
    expect(unitMajorConstructionStageSlugs("feature", older)).not.toContain(CR);
    const current = `- [-] ${CG} ${DASH} EXECUTE\n- [ ] ${CR} ${DASH} EXECUTE\n- [ ] build-and-test ${DASH} EXECUTE\n`;
    expect(parseStateStageSuffixes(current).get(CR)).toBe("EXECUTE");
    expect(unitMajorConstructionStageSlugs("feature", current).at(-1)).toBe(CR);
  });

  test("a plan that skips Code Generation skips its Code Review with it", () => {
    const wrote = `- [S] ${CG} ${DASH} SKIP\n- [ ] ${CR} ${DASH} EXECUTE\n- [ ] build-and-test ${DASH} EXECUTE\n`;
    expect(parseStateStageSuffixes(wrote).get(CR)).toBe("SKIP");
  });
});

// A solo Unit-major walk with Unit checkpoints on and adversarial reviews,
// where Code Generation and Code Review are the Unit's two steps.
function fixture(scope = "feature", review = "EXECUTE"): string {
  const p = createTestProject();
  projects.push(p);
  seedAidlcMemory(p);
  const skipped = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"];
  writeFileSync(seededStateFile(p), `# AI-DLC State Tracking
## Project Information
- **Project**: Code Review gate
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: ${scope}
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Guard Policy**: off (set by you)
- **Review Override**: adversarial
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${skipped.map((stage) => `- [S] ${stage} ${DASH} SKIP`).join("\n")}
- [-] ${CG} ${DASH} EXECUTE
- [ ] ${CR} ${DASH} ${review}
- [ ] build-and-test ${DASH} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${CG}
- **Status**: Running
`);
  seedBoltDag(p, ["alpha", "beta"]);
  mkdirSync(join(p, "src"), { recursive: true });
  for (const unit of ["alpha", "beta"]) writeFileSync(join(p, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: scope }, p);
  recordCommand(p);
  return p;
}

// The person types `prompt`; the shipped human-turn hook keeps it.
function says(p: string, prompt: string, session: string): void {
  const env: NodeJS.ProcessEnv = { ...agentEnv(), AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p };
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

// The person's approved check for each completed Unit.
function recordCommand(p: string): void {
  const script = join(seededRecordDir(p), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); for(const unit of ['alpha','beta']) if(!fs.readFileSync('src/'+unit+'.ts','utf8').includes(unit))process.exit(1);");
  const quote = (value: string) => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const session = "code-review-stage-command";
  const identity = ["--stage", CG, "--checkpoint", "verification-command", "--command", command, "--session", session];
  expect(tool(p, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"]).status).toBe(0);
  says(p, "Approve", session);
  for (const args of [["log", "answer", ...identity, "--details", "Approve"], ["state", "set-construction-verification-command", command]]) {
    const recorded = tool(p, args[0], args.slice(1));
    expect(recorded.status, recorded.out).toBe(0);
  }
}

function agentEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_UNATTENDED: "0" };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  return env;
}

function tool(p: string, name: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [
    join(AIDLC_SRC, `tools/aidlc-${name}.ts`), ...args, "--project-dir", p,
  ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...agentEnv(), ...env } });
  const last = (result.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(last); } catch { json = null; }
  return { status: result.status, json, out: `${result.stdout}${result.stderr}` };
}

// The stage's documents, and for Code Generation the Unit's source manifest.
function writeOutputs(p: string, slug: string, unit: string): void {
  const stage = findStageBySlug(slug)!;
  const output = join(seededRecordDir(p), "construction", unit, slug);
  mkdirSync(output, { recursive: true });
  for (const name of stage.produces ?? []) writeFileSync(join(output, artifactFilename(name)), `# ${unit} ${name}\n`);
  if (slug === CG) {
    writeFileSync(join(output, "source-manifest.json"), JSON.stringify({
      stage: CG, unit, version: 1, writes: [{ path: `src/${unit}.ts` }],
    }));
  }
  appendAuditEntry("UNIT_COMPLETED", {
    Stage: slug, Unit: unit, Mode: "wave",
    "Run floor": latestMainWorkflowStageRunFloorForProject(p, slug, true, unit),
    "Artifact Fingerprint": reviewArtifactFingerprint(p, stage, unit, { requireRequiredArtifacts: true })!,
  }, p);
}

const CHECKS_OFF = { AIDLC_DISABLE_SENSORS: "1" };

function reviewArgs(slug: string, unit: string, iteration: number): string[] {
  return ["review", "--stage", slug, "--reviewer", findStageBySlug(slug)!.reviewer!, "--unit", unit, "--iteration", String(iteration)];
}

function review(p: string, slug: string, unit: string, iteration: number, verdict: "READY" | "NOT-READY"): void {
  const args = reviewArgs(slug, unit, iteration);
  const requested = tool(p, "log", args, CHECKS_OFF);
  expect(requested.status, requested.out).toBe(0);
  const file = String(requested.json?.reviewFile);
  mkdirSync(dirname(join(p, file)), { recursive: true });
  writeFileSync(join(p, file), `**Verdict:** ${verdict}\n**Reviewer:** ${findStageBySlug(slug)!.reviewer}\n**Iteration:** ${iteration}\n\n### Findings\n\n` +
    (verdict === "READY" ? "No blocking findings.\n" :
      "| ID | Severity | Location | Finding | Required action | Status |\n|---|---|---|---|---|---|\n" +
      `| R-01 | Major | src/${unit}.ts:1 | No test covers it. | Add a test. | New |\n`));
  const recorded = tool(p, "log", [...args, "--verdict", verdict]);
  expect(recorded.status, recorded.out).toBe(0);
}

type Directive = {
  kind: string; stage?: string; unit?: string; reviewer?: string; review_class?: string;
  reviewer_max_iterations?: number; protocol_modules?: string[];
  construction_checkpoint?: {
    unit: string; ready: boolean;
    rereview?: { stage: string; iteration: number; command: string; unfinished?: string };
  };
};

function routed(p: string): Directive {
  const result = runOrchestrateNext(join(AIDLC_SRC, "tools/aidlc-orchestrate.ts"), p, [], {
    env: { ...agentEnv(), AIDLC_ROUTE_CHECK: "1" },
  });
  expect(result.directive, result.out).not.toBeNull();
  return result.directive as Directive;
}

function verify(p: string, unit: string) {
  return tool(p, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", "--action", "verify", "--session", SESSION], {
    AIDLC_SESSION_OVERRIDE: SESSION,
  });
}

describe("t-code-review-stage: one advisory pass, then the Unit's approval", () => {
  test("after Code Generation the Unit goes to Code Review, an advisory review with no repair agent", () => {
    const p = fixture();
    writeOutputs(p, CG, "alpha");
    review(p, CG, "alpha", 1, "READY");
    const step = routed(p);
    expect(step, JSON.stringify(step).slice(0, 800)).toMatchObject({
      kind: "run-stage", stage: CR, unit: "alpha",
      reviewer: "aidlc-code-reviewer-agent", review_class: "advisory", reviewer_max_iterations: 1,
    });
    expect(step).not.toHaveProperty("repair_agent");
    expect(step.protocol_modules ?? []).not.toContain("reviewer-repair");
  });

  test("a NOT-READY pass asks for no second pass: the Unit goes to its approval with the findings open", () => {
    const p = fixture();
    writeOutputs(p, CG, "alpha");
    review(p, CG, "alpha", 1, "READY");
    writeOutputs(p, CR, "alpha");
    review(p, CR, "alpha", 1, "NOT-READY");

    const step = routed(p);
    expect(step.construction_checkpoint, JSON.stringify(step).slice(0, 800)).toMatchObject({ unit: "alpha" });
    expect(step.construction_checkpoint?.rereview).toBeUndefined();
    // The walk stays on alpha until the person decides at its approval.
    expect(step.unit).toBe("alpha");
    expect(step.stage).not.toBe("build-and-test");
    const verified = verify(p, "alpha");
    expect(verified.status, verified.out).toBe(0);
    expect(verified.json?.verified).toBe(true);
  });

  test("work whose scope leaves it out adds it with --add code-review", () => {
    const p = fixture("classic", "SKIP");
    const added = tool(p, "utility", ["recompose", "--add", CR, "--reason", "the person asked for a code review"]);
    expect(added.status, added.out).toBe(0);
    writeOutputs(p, CG, "alpha");
    review(p, CG, "alpha", 1, "READY");
    const step = routed(p);
    expect(step, JSON.stringify(step).slice(0, 800)).toMatchObject({ kind: "run-stage", stage: CR, unit: "alpha" });
  });
});
