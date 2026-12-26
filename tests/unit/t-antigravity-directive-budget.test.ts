// covers: file:harness/antigravity/manifest.ts
// covers: file:core/tools/aidlc-orchestrate.ts
//
// Antigravity's run_command truncates stdout past ~8,000 bytes (head-truncation
// on older agy CLI builds and middle-truncation past ~9.9 KB on newer builds).
// These tests pin Antigravity's declared 7,500-byte directive budget, multi-part
// conductor_persona delivery, grown memory steering, notices, unit-start route
// checks, and bounded swarm waves on the packaged dist/antigravity tree.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seedAnsweredUnitQuestions,
  seedBoltDag,
  seededStateFile,
} from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const ANTIGRAVITY_ROOT = join(REPO_ROOT, "dist", "antigravity");
const STATE_FIXTURE = join(FIXTURES_DIR, "state-brownfield-feature.md");
const STAGE_LINE = /^- \[[ x-]\] ([a-z0-9-]+) \u2014 EXECUTE$/gm;
const FIXTURE_STATE = readFileSync(STATE_FIXTURE, "utf-8");
const FIXTURE_STAGES = [...FIXTURE_STATE.matchAll(STAGE_LINE)].map((match) => match[1] ?? "");

const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
});

type Printed = {
  kind: string;
  stage?: string;
  unit?: string;
  part?: number;
  parts?: number;
  receipt?: string;
  rules_content?: Array<{ path: string; text: string }>;
  rules_in_context?: string[];
  change_notices?: string[];
  conductor_persona?: string;
  wave?: { entries: Array<{ unit: string }> };
  message?: string;
};

function stateAt(stage: string): string {
  const at = FIXTURE_STAGES.indexOf(stage);
  return FIXTURE_STATE
    .replace(/^(- \*\*Current Stage\*\*: ).*$/m, `$1${stage}`)
    .replace(/^(- \*\*In Progress\*\*: ).*$/m, `$1${stage}`)
    .replace(STAGE_LINE, (line, slug: string) => {
      const index = FIXTURE_STAGES.indexOf(slug);
      const mark = index < at ? "x" : index === at ? "-" : " ";
      return line.replace(/^- \[[ x-]\]/, `- [${mark}]`);
    });
}

function projectAt(stage: string): string {
  const proj = createTestProject();
  projects.push(proj);
  cpSync(join(ANTIGRAVITY_ROOT, ".aidlc"), join(proj, ".aidlc"), { recursive: true });
  cpSync(join(ANTIGRAVITY_ROOT, "aidlc"), join(proj, "aidlc"), { recursive: true });
  mkdirSync(join(proj, ".agents"), { recursive: true });
  writeFileSync(seededStateFile(proj), stateAt(stage), "utf-8");
  return proj;
}

function unitProject(execution: "serial" | "swarm"): string {
  const proj = projectAt("functional-design");
  const construction = [
    "functional-design",
    "nfr-requirements",
    "nfr-design",
    "infrastructure-design",
    "code-generation",
  ];
  writeFileSync(
    seededStateFile(proj),
    [
      "# AI-DLC State Tracking",
      "## Project Information",
      "- **Project**: Antigravity Unit Route",
      "- **Project Type**: Greenfield",
      "- **Project Type Source**: you",
      "- **Scope**: feature",
      "- **State Version**: 8",
      "## Runtime State",
      "- **Revision Count**: 0",
      "- **Skeleton Stance**: off",
      `- **Construction Iteration**: ${execution === "swarm" ? "stage-major" : "unit-major"}`,
      "- **Unit Ownership**: solo",
      "- **Construction Checkpoints**: enabled",
      `- **Construction Execution**: ${execution}`,
      "- **Construction Autonomy Mode**: gated",
      "- **Review Override**: none",
      "- **Guard Policy**: off",
      "## Scope Configuration",
      "- **Stages to Execute**: all",
      "- **Stages to Skip**: none",
      "- **Depth**: Standard",
      "- **Test Strategy**: Standard",
      "## Stage Progress",
      "### CONSTRUCTION PHASE",
      ...construction.map(
        (stage) => `- [${stage === "functional-design" ? "-" : " "}] ${stage} \u2014 EXECUTE`,
      ),
      "- [ ] build-and-test \u2014 EXECUTE",
      "## Current Status",
      "- **Lifecycle Phase**: CONSTRUCTION",
      "- **Current Stage**: functional-design",
      "- **Status**: Running",
      "",
    ].join("\n"),
    "utf-8",
  );
  seedBoltDag(proj, ["alpha", "beta"]);
  return proj;
}

function runTool(
  proj: string,
  tool: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): { stdout: string; stderr: string; code: number } {
  const r = Bun.spawnSync([process.execPath, join(proj, ".aidlc", "tools", tool), ...args], {
    cwd: proj,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      AIDLC_PROJECT_DIR: undefined,
      CLAUDE_PROJECT_DIR: undefined,
      AIDLC_HARNESS_NAME: undefined,
      AIDLC_HARNESS_DIR: undefined,
      AIDLC_RUNTIME_ROOT: undefined,
      AIDLC_RUNTIME_HARNESS_ROOT: undefined,
      AIDLC_COMPILED_EXECUTABLE: undefined,
      ...extraEnv,
    },
  });
  return {
    stdout: r.stdout?.toString("utf-8") ?? "",
    stderr: r.stderr?.toString("utf-8") ?? "",
    code: r.exitCode ?? 1,
  };
}

function deliver(
  proj: string,
  first: string[] = ["next"],
  extraEnv: Record<string, string> = {},
): { results: Array<{ stdout: string; directive: Printed }>; final: Printed } {
  const results: Array<{ stdout: string; directive: Printed }> = [];
  let args = first;
  for (let hop = 0; hop < 30; hop++) {
    const r = runTool(proj, "aidlc-orchestrate.ts", args, extraEnv);
    expect(r.code, `${args.join(" ")}: ${r.stderr}`).toBe(0);
    const directive = JSON.parse(r.stdout) as Printed;
    results.push({ stdout: r.stdout, directive });
    if (directive.kind !== "load-steering") return { results, final: directive };
    args = ["continue", directive.receipt ?? ""];
  }
  throw new Error("steering did not reach run-stage in 30 hops");
}

function expectWholeUnderBudget(
  results: Array<{ stdout: string; directive: Printed }>,
  final: Printed,
  stage: string,
): void {
  for (const { stdout, directive } of results) {
    const label = `${stage} ${directive.kind}${directive.parts ? ` ${directive.part}/${directive.parts}` : ""}`;
    expect(Buffer.byteLength(stdout, "utf-8"), label).toBeLessThanOrEqual(7500);
  }
  expect(final.kind, final.message ?? stage).toBe("run-stage");
  expect(final.stage, stage).toBe(stage);
  const delivered = new Set(
    results.flatMap(({ directive }) => (directive.rules_content ?? []).map((rule) => rule.path)),
  );
  expect([...delivered].sort(), stage).toEqual([...(final.rules_in_context ?? [])].sort());
}

describe("antigravity directive budget", () => {
  test("harness.json declares directiveMaxBytes: 7500", () => {
    const data = JSON.parse(
      readFileSync(join(ANTIGRAVITY_ROOT, ".aidlc", "tools", "data", "harness.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(data.directiveMaxBytes).toBe(7500);
  });

  test("opening stage splits conductor_persona cleanly across load-steering parts under 7500 bytes", () => {
    const proj = projectAt("intent-capture");
    const { results, final } = deliver(proj);
    expectWholeUnderBudget(results, final, "intent-capture");

    const personaParts = results
      .map(({ directive }) => directive.conductor_persona)
      .filter((part): part is string => typeof part === "string");
    expect(personaParts.length).toBeGreaterThan(1);
    const fullPersona = readFileSync(
      join(ANTIGRAVITY_ROOT, ".aidlc", "aidlc-common", "conductor.md"),
      "utf-8",
    );
    expect(personaParts.join("")).toBe(fullPersona);
    expect(final.conductor_persona).toBeUndefined();
  });

  test("grown memory and change notices stay strictly within 7500 bytes", () => {
    const proj = projectAt("functional-design");
    const state = seededStateFile(proj);
    writeFileSync(
      state,
      readFileSync(state, "utf-8").replace(/^(- \*\*Change Control\*\*: )strict/m, "$1relaxed"),
      "utf-8",
    );
    appendFileSync(
      join(proj, "aidlc", "spaces", "default", "memory", "org.md"),
      Array.from({ length: 10 }, (_, i) => `\n## Team practice ${i}\n${"x".repeat(1500)}\n`).join(""),
      "utf-8",
    );

    const { results, final } = deliver(proj);
    expectWholeUnderBudget(results, final, "functional-design");
    expect(results[0]?.directive.parts ?? 0).toBeGreaterThan(3);
    const notices = final.change_notices ?? [];
    expect(notices).toEqual([expect.stringContaining("This work still has an old setting")]);
    for (const { directive } of results) expect(directive.change_notices).toEqual(notices);
  });

  test("opening Construction unit starts cleanly under route check and swarm wave stays under 7500 bytes", () => {
    const serial = unitProject("serial");
    const serialDelivery = deliver(serial);
    expectWholeUnderBudget(serialDelivery.results, serialDelivery.final, "functional-design");
    expect(serialDelivery.final.unit).toBe("alpha");

    const started = runTool(serial, "aidlc-state.ts", [
      "unit",
      "start",
      "--stage",
      "functional-design",
      "--unit",
      "alpha",
    ]);
    expect(started.code, `${started.stdout}${started.stderr}`).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({
      emitted: "UNIT_STARTED",
      stage: "functional-design",
      unit: "alpha",
    });

    const swarm = unitProject("swarm");
    seedAnsweredUnitQuestions(swarm, "functional-design", ["alpha", "beta"]);
    const swarmDelivery = deliver(swarm, ["next"], { AIDLC_DISABLE_SUMMARY_CONFIRMATION: "1" });
    expectWholeUnderBudget(swarmDelivery.results, swarmDelivery.final, "functional-design");
    // Under 7,500 bytes (minus the inline margin), fitWave emits alpha first
    // and rolls beta to the next step rather than overflowing the host limit.
    expect(swarmDelivery.final.wave?.entries.map(({ unit }) => unit)).toEqual(["alpha"]);
  });
});
