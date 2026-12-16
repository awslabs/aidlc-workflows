// covers: subcommand:aidlc-orchestrate:report, function:reviewArtifactFingerprint,
// hook:aidlc-reviewer-scope, function:claimContribution, function:isContributionFile,
// function:canonicalPath
//
// t236 - the ensemble evidence gate. On a mob stage (or a hub-and-spoke
// subagent stage with declared support_agents), the collaborators'
// contribution files are the deterministic proof the ensemble convened
// (stage-protocol section 5 "Completion evidence"): one file per declared
// support agent at <record>/<phase>/<slug>/contributions/<agent-slug>.md
// whose FIRST line is `**Collaborator:** <agent-slug>` verbatim. handleReport
// refuses `--result approved` while any is missing or malformed, naming the
// gap and the remediation; AIDLC_DISABLE_ENSEMBLE_EVIDENCE=1 is the escape
// hatch; inline stages carry no requirement (pipeline receipts are covered by
// t315); an already-[x] stage is an idempotent replay and is never blocked.
//
// SOURCE UNDER TEST: the ensemble-evidence guard in handleReport
// (dist/claude/.claude/tools/aidlc-orchestrate.ts) — not exported, so the
// behaviour is observed on the JSON the spawned engine emits. mechanism = cli
// (same process boundary t186 drives for the per-unit coverage guard).
//
// FIXTURE DISCIPLINE: fresh temp project per case (createTestProject seeds
// the workspace shell + default record); state pivots Current Stage to
// user-stories (the shipped mob stage: supports = design, developer, quality)
// marked in-flight; contribution files seeded per case. Temp dirs cleaned in
// afterEach.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  type AuditShardEvent,
  auditBlockField,
  readAuditShardEvents,
  reviewArtifactFingerprint,
  resolveStage,
  supportAgentsAtOpenGate,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  canonicalPath,
  claimContribution,
  contributionClaimsPath,
  isContributionFile,
} from "../../dist/claude/.claude/tools/aidlc-contribution-claims.ts";
import { SUBAGENT_INFLIGHT_TTL_MS } from "../../dist/claude/.claude/tools/aidlc-subagent-inflight.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededAuditDir,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

resetAidlcEnv();

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const SHIPPED_GRAPH = join(AIDLC_SRC, "tools", "data", "stage-graph.json");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");

// user-stories' declared support agents (verified frontmatter).
const MOB_SUPPORTS = [
  "aidlc-design-agent",
  "aidlc-developer-agent",
  "aidlc-quality-agent",
];
const PRACTICES_SUPPORTS = [
  "aidlc-quality-agent",
  "aidlc-developer-agent",
  "aidlc-devsecops-agent",
];

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) cleanupTestProject(tempDirs.pop());
});

interface Directive {
  kind?: string;
  message?: string;
  [k: string]: unknown;
}

/** Inception state pivoted to user-stories, in-flight ([?] awaiting gate). */
function inceptionState(checkbox = "[?]"): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: ensemble evidence test
- **Project Type**: Greenfield
- **Scope**: enterprise
- **State Version**: 8

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### INCEPTION PHASE
- [x] requirements-analysis — EXECUTE
- ${checkbox} user-stories — EXECUTE
- [ ] delivery-planning — EXECUTE

## Current Status
- **Current Stage**: user-stories
- **Lifecycle Phase**: INCEPTION
- **Status**: In Progress
`;
}

function practicesState(
  checkbox = "[?]",
  affirmedTimestamp = "",
): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: practices ensemble evidence test
- **Project Type**: Greenfield
- **Scope**: enterprise
- **State Version**: 8
- **Practices Affirmed Timestamp**: ${affirmedTimestamp}

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### INCEPTION PHASE
- [S] reverse-engineering — SKIP
- ${checkbox} practices-discovery — EXECUTE
- [ ] requirements-analysis — EXECUTE

## Current Status
- **Current Stage**: practices-discovery
- **Lifecycle Phase**: INCEPTION
- **Status**: In Progress
`;
}

function seedProject(checkbox = "[?]"): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  writeFileSync(seededStateFile(proj), inceptionState(checkbox));
  return proj;
}

function seedPracticesProject(
  checkbox = "[?]",
  affirmedTimestamp = "",
): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  writeFileSync(
    seededStateFile(proj),
    practicesState(checkbox, affirmedTimestamp),
  );
  return proj;
}

function contribDir(
  proj: string,
  phase = "inception",
  stage = "user-stories",
): string {
  return join(seededRecordDir(proj), phase, stage, "contributions");
}

function writeContribution(
  proj: string,
  agent: string,
  firstLine?: string,
  phase = "inception",
  stage = "user-stories",
): void {
  const dir = contribDir(proj, phase, stage);
  mkdirSync(dir, { recursive: true });
  const marker = firstLine ?? `**Collaborator:** ${agent}`;
  writeFileSync(
    join(dir, `${agent}.md`),
    `${marker}\n\n## Contribution\n- a point\n\n## Positions\n- None\n`,
  );
}

function runReport(
  proj: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Directive {
  const r = spawnSync(
    BUN,
    [
      ORCH,
      "report",
      ...args,
      "--project-dir",
      proj,
    ],
    {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, ...env },
    },
  );
  const line = r.stdout.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as Directive;
  } catch {
    return { kind: "unparseable", message: r.stdout + r.stderr };
  }
}

function report(proj: string, env: Record<string, string | undefined> = {}): Directive {
  return runReport(
    proj,
    [
      "--stage",
      "user-stories",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ],
    env,
  );
}

function reportSingle(proj: string): Directive {
  return runReport(proj, [
    "--single",
    "--stage",
    "user-stories",
    "--result",
    "approved",
  ], { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" });
}

function startSingle(
  proj: string,
  env: Record<string, string | undefined> = {},
): void {
  seedAidlcMemory(proj);
  // enterprise is the scope that ships collaborators on, so an isolated run
  // (which resolves the switch from its recorded attempt scope, never the main
  // state's intent line) still owes ensemble evidence.
  const result = runOrchestrateNext(
    ORCH,
    proj,
    ["--scope", "enterprise", "--stage", "user-stories", "--single"],
    { cwd: proj, env: { ...process.env, ...env } },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(
    result.directive?.kind,
    JSON.stringify(result.directive),
  ).toBe("run-stage");
  expect(result.directive?.single).toBe(true);
}

function auditText(proj: string): string {
  const dir = seededAuditDir(proj);
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => readFileSync(join(dir, name), "utf-8"))
    .join("\n");
}

interface MutationSnapshot {
  state: string;
  audit: string;
}

function mutationSnapshot(proj: string): MutationSnapshot {
  return {
    state: readFileSync(seededStateFile(proj), "utf-8"),
    audit: auditText(proj),
  };
}

function eventCount(text: string, event: string): number {
  return text.split(`**Event**: ${event}`).length - 1;
}

function appendAuditEvent(
  proj: string,
  event: string,
  timestamp: string,
  fields: Record<string, string> = {},
): void {
  const shard = seededAuditShard(proj);
  mkdirSync(dirname(shard), { recursive: true });
  const lines = [
    "",
    `## ${event}`,
    `**Timestamp**: ${timestamp}`,
    `**Event**: ${event}`,
    ...Object.entries(fields).map(([key, value]) => `**${key}**: ${value}`),
    "",
    "---",
    "",
  ];
  writeFileSync(shard, lines.join("\n"), { flag: "a" });
}

function recordReview(proj: string, unit?: string, graphPath?: string): void {
  const stage = graphPath
    ? (JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{
        slug: string;
        phase: string;
        for_each?: string;
        produces?: string[];
        optional_produces?: string[];
        produces_kinds?: Record<string, string[]>;
      }>).find((entry) => entry.slug === "user-stories")
    : resolveStage("user-stories");
  if (!stage) throw new Error("user-stories missing from shipped graph");
  const fingerprint = reviewArtifactFingerprint(proj, stage, unit);
  if (!fingerprint) throw new Error("could not fingerprint user-stories fixture");
  const identity = {
    Stage: "user-stories",
    Reviewer: "aidlc-product-lead-agent",
    Iteration: "1",
    ...(unit ? { Unit: unit } : {}),
  };
  appendAuditEvent(
    proj,
    "REVIEW_REQUESTED",
    "2026-07-19T00:00:00.000Z",
    {
      ...identity,
      "Artifact Fingerprint": fingerprint,
    },
  );
  appendAuditEvent(
    proj,
    "REVIEW_COMPLETED",
    "2026-07-19T00:00:01.000Z",
    {
      ...identity,
      Verdict: "READY",
      "Artifact Fingerprint": fingerprint,
    },
  );
}

function expectApprovalCommitted(
  proj: string,
  directive: Directive,
  before: MutationSnapshot,
  stage = "user-stories",
): void {
  expect(directive.kind, directive.message).toBe("done");
  const state = readFileSync(seededStateFile(proj), "utf-8");
  const audit = auditText(proj);
  expect(state).not.toBe(before.state);
  expect(state).toContain(`- [x] ${stage} — EXECUTE`);
  expect(audit).not.toBe(before.audit);
  expect(eventCount(audit, "GATE_APPROVED")).toBe(
    eventCount(before.audit, "GATE_APPROVED") + 1,
  );
  expect(eventCount(audit, "STAGE_COMPLETED")).toBe(
    eventCount(before.audit, "STAGE_COMPLETED") + 1,
  );
}

function graphVariant(
  proj: string,
  mutate: (node: Record<string, unknown>) => void,
): string {
  const graph = JSON.parse(readFileSync(SHIPPED_GRAPH, "utf-8")) as Array<Record<string, unknown>>;
  const node = graph.find((entry) => entry.slug === "user-stories");
  if (!node) throw new Error("shipped graph has no user-stories node");
  mutate(node);
  const path = join(proj, "stage-graph-fixture.json");
  writeFileSync(path, `${JSON.stringify(graph, null, 2)}\n`);
  return path;
}

function perUnitEnsembleGraph(
  proj: string,
  mutate?: (node: Record<string, unknown>) => void,
): string {
  return graphVariant(proj, (node) => {
    node.phase = "construction";
    node.for_each = "unit-of-work";
    node.mode = "mob";
    node.support_agents = ["aidlc-design-agent"];
    node.produces = ["fixture-artifact"];
    node.optional_produces = [];
    mutate?.(node);
  });
}

function seedSwarmConverged(proj: string, units: string[]): void {
  // Rows carry the attempt-identity stamp (Stage + Run floor) the consumers
  // require; the fixture audit has no STAGE_STARTED for the stage, so the
  // matching floor is the exact no-boundary sentinel.
  const shard = seededAuditShard(proj);
  mkdirSync(dirname(shard), { recursive: true });
  const blocks = units.map((unit, index) =>
    [
      "## Swarm Unit Converged",
      `**Timestamp**: 2026-07-15T00:00:${String(index).padStart(2, "0")}.000Z`,
      "**Event**: SWARM_UNIT_CONVERGED",
      `**Unit name**: ${unit}`,
      "**Stage**: user-stories",
      "**Run floor**: unstarted#0",
      "",
      "---",
      "",
    ].join("\n")
  ).join("");
  writeFileSync(shard, blocks, { flag: "a" });
}

function writeUnitContribution(proj: string, unit: string, agent: string): void {
  const dir = join(
    seededRecordDir(proj),
    "construction",
    unit,
    "user-stories",
    "contributions",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${agent}.md`),
    `**Collaborator:** ${agent}\n\n## Contribution\n- a point\n\n## Positions\n- None\n`,
  );
}

function writeFallbackContribution(proj: string, agent: string): void {
  const dir = join(
    seededRecordDir(proj),
    "construction",
    "user-stories",
    "contributions",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${agent}.md`),
    `**Collaborator:** ${agent}\n\n## Contribution\n- a point\n\n## Positions\n- None\n`,
  );
}

function writeUnitArtifact(proj: string, unit: string): void {
  const dir = join(seededRecordDir(proj), "construction", unit, "user-stories");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-artifact.md"), `# Fixture artifact for ${unit}\n`);
}

function setAutonomous(proj: string): void {
  const path = seededStateFile(proj);
  const state = readFileSync(path, "utf-8").replace(
    /^(- \*\*Scope\*\*: .*)$/m,
    "$1\n- **Construction Autonomy Mode**: autonomous",
  );
  writeFileSync(path, state);
}

describe("t236 ensemble evidence gate — mob approval requires contribution files", () => {
  test("awaiting-approval and revised refuse before [?] when ensemble evidence is incomplete", () => {
    for (const [checkbox, result] of [
      ["[-]", "awaiting-approval"],
      ["[R]", "revised"],
    ] as const) {
      const proj = seedProject(checkbox);
      const before = mutationSnapshot(proj);
      const d = runReport(proj, [
        "--stage",
        "user-stories",
        "--result",
        result,
      ]);
      expect(d.kind, result).toBe("error");
      expect(d.message, result).toContain("collaborator notes are missing or incomplete");
      expect(readFileSync(seededStateFile(proj), "utf-8"), result).toBe(
        before.state,
      );
      expect(auditText(proj), result).toBe(before.audit);
    }
  });

  test("awaiting-approval opens only after all contribution evidence exists", () => {
    const proj = seedProject("[-]");
    for (const agent of MOB_SUPPORTS) writeContribution(proj, agent);
    recordReview(proj);
    const d = runReport(proj, [
      "--stage",
      "user-stories",
      "--result",
      "awaiting-approval",
    ]);
    expect(d.kind, d.message).toBe("print");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
      "- [?] user-stories — EXECUTE",
    );
  });

  test("awaiting-approval refuses while any per-unit artifact is uncovered", () => {
    const proj = seedProject("[-]");
    const graph = perUnitEnsembleGraph(proj);
    seedBoltDag(proj, ["alpha", "beta"]);
    writeUnitArtifact(proj, "alpha");
    writeUnitContribution(proj, "alpha", "aidlc-design-agent");
    writeUnitContribution(proj, "beta", "aidlc-design-agent");
    const d = runReport(
      proj,
      [
        "--stage",
        "user-stories",
        "--result",
        "awaiting-approval",
      ],
      { AIDLC_STAGE_GRAPH: graph },
    );
    expect(d.kind).toBe("error");
    expect(d.message).toContain("1 of 2 work items are not complete (beta)");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
      "- [-] user-stories — EXECUTE",
    );
  });

  test("no contribution files -> approve refused, every missing agent named", () => {
    const proj = seedProject();
    const d = report(proj);
    expect(d.kind).toBe("error");
    for (const agent of MOB_SUPPORTS) {
      expect(d.message).toContain(agent);
    }
    expect(d.message).toContain("contributions/");
    expect(d.message).not.toContain("AIDLC_DISABLE_ENSEMBLE_EVIDENCE");
  });

  test("partial evidence -> refused, only the absent agents named", () => {
    const proj = seedProject();
    writeContribution(proj, "aidlc-design-agent");
    const d = report(proj);
    expect(d.kind).toBe("error");
    expect(d.message).not.toContain("aidlc-design-agent (");
    expect(d.message).toContain("aidlc-developer-agent (no contribution file)");
    expect(d.message).toContain("aidlc-quality-agent (no contribution file)");
  });

  test("file present but identity-marker first line wrong -> refused as malformed", () => {
    const proj = seedProject();
    for (const agent of MOB_SUPPORTS) writeContribution(proj, agent);
    writeContribution(proj, "aidlc-quality-agent", "# Quality notes");
    const d = report(proj);
    expect(d.kind).toBe("error");
    expect(d.message).toContain("aidlc-quality-agent (missing identity-marker first line)");
  });

  test("all three contribution files well-formed -> approval commits state and audit", () => {
    const proj = seedProject();
    for (const agent of MOB_SUPPORTS) writeContribution(proj, agent);
    recordReview(proj);
    const before = mutationSnapshot(proj);
    const d = report(proj);
    expectApprovalCommitted(proj, d, before);
  });

  test("escape hatch AIDLC_DISABLE_ENSEMBLE_EVIDENCE=1 commits approval", () => {
    const proj = seedProject();
    recordReview(proj);
    const before = mutationSnapshot(proj);
    const d = report(proj, { AIDLC_DISABLE_ENSEMBLE_EVIDENCE: "1" });
    expectApprovalCommitted(proj, d, before);
  });

  test("already-completed current stage recovers forward without evidence", () => {
    const proj = seedProject("[x]");
    const before = mutationSnapshot(proj);
    const d = report(proj);
    expect(d.kind).toBe("done");
    const state = readFileSync(seededStateFile(proj), "utf-8");
    const audit = auditText(proj);
    expect(state).not.toBe(before.state);
    expect(state).not.toContain("- **Current Stage**: user-stories");
    expect(audit).not.toBe(before.audit);
    expect(eventCount(audit, "STAGE_STARTED")).toBe(
      eventCount(before.audit, "STAGE_STARTED") + 1,
    );
  });

  test("report --single refuses missing mob evidence without writing synthetic audit rows", () => {
    const proj = seedProject();
    startSingle(proj);
    const before = auditText(proj);
    const d = reportSingle(proj);
    expect(d.kind).toBe("error");
    expect(d.message).toContain("aidlc-developer-agent");
    expect(d.message).toContain("collaborator notes are missing or incomplete");
    expect(auditText(proj)).toBe(before);
  });

  test("report --result skipped commits before ensemble evidence is checked", () => {
    const proj = seedProject("[-]");
    const before = mutationSnapshot(proj);
    const d = runReport(proj, [
      "--stage",
      "user-stories",
      "--result",
      "skipped",
      "--reason",
      "No user-facing workflow in this intent",
    ]);

    expect(d.kind).toBe("done");
    expect(d.message ?? "").not.toContain("collaborator notes are missing or incomplete");
    const state = readFileSync(seededStateFile(proj), "utf-8");
    const audit = auditText(proj);
    expect(state).not.toBe(before.state);
    expect(state).toContain("- [S] user-stories — EXECUTE");
    expect(state).toContain("- **Current Stage**: refined-mockups");
    expect(eventCount(audit, "STAGE_SKIPPED")).toBe(
      eventCount(before.audit, "STAGE_SKIPPED") + 1,
    );
    expect(eventCount(audit, "STAGE_STARTED")).toBe(
      eventCount(before.audit, "STAGE_STARTED") + 1,
    );
    expect(eventCount(audit, "STAGE_COMPLETED")).toBe(
      eventCount(before.audit, "STAGE_COMPLETED"),
    );
    expect(eventCount(audit, "GATE_APPROVED")).toBe(
      eventCount(before.audit, "GATE_APPROVED"),
    );
  });

  test("report --single --result skipped remains rejected without mutation", () => {
    const proj = seedProject("[-]");
    const before = mutationSnapshot(proj);
    const d = runReport(proj, [
      "--single",
      "--stage",
      "user-stories",
      "--result",
      "skipped",
      "--reason",
      "single-stage runners cannot route workflow skips",
    ]);

    expect(d.kind).toBe("error");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before.state);
    expect(auditText(proj)).toBe(before.audit);
  });

  test("per-unit ensemble evidence is required and accepted under every unit stage directory", () => {
    const missingProj = seedProject();
    const missingGraph = perUnitEnsembleGraph(missingProj);
    seedBoltDag(missingProj, ["alpha", "beta"]);
    writeUnitArtifact(missingProj, "alpha");
    writeUnitArtifact(missingProj, "beta");
    writeUnitContribution(missingProj, "alpha", "aidlc-design-agent");
    const missing = report(missingProj, { AIDLC_STAGE_GRAPH: missingGraph });
    expect(missing.kind).toBe("error");
    expect(missing.message).toContain('aidlc-design-agent for unit "beta"');
    expect(missing.message).toContain(
      "construction/<unit>/user-stories/contributions/<agent-slug>.md",
    );

    const completeProj = seedProject();
    const completeGraph = perUnitEnsembleGraph(completeProj);
    seedBoltDag(completeProj, ["alpha", "beta"]);
    writeUnitArtifact(completeProj, "alpha");
    writeUnitArtifact(completeProj, "beta");
    writeUnitContribution(completeProj, "alpha", "aidlc-design-agent");
    writeUnitContribution(completeProj, "beta", "aidlc-design-agent");
    recordReview(completeProj, "alpha", completeGraph);
    recordReview(completeProj, "beta", completeGraph);
    const before = mutationSnapshot(completeProj);
    const complete = report(completeProj, { AIDLC_STAGE_GRAPH: completeGraph });
    expectApprovalCommitted(completeProj, complete, before);
  });

  test("kind-pruned units that never execute do not owe contribution files", () => {
    const proj = seedProject();
    const graph = perUnitEnsembleGraph(proj, (node) => {
      node.produces_kinds = {
        "fixture-artifact": ["service"],
      };
    });
    seedBoltDag(proj, [
      { name: "pack", kind: "packaging" },
      { name: "svc", kind: "service" },
    ]);
    writeUnitArtifact(proj, "svc");
    writeUnitContribution(proj, "svc", "aidlc-design-agent");
    recordReview(proj, "svc", graph);

    const before = mutationSnapshot(proj);
    const d = report(proj, { AIDLC_STAGE_GRAPH: graph });
    expect(d.message ?? "").not.toContain('aidlc-design-agent for unit "pack"');
    expectApprovalCommitted(proj, d, before);
  });

  test("no-DAG per-unit fallback still requires stage-level ensemble evidence", () => {
    const missingProj = seedProject();
    const missingGraph = perUnitEnsembleGraph(missingProj);
    const missing = report(missingProj, { AIDLC_STAGE_GRAPH: missingGraph });
    expect(missing.kind).toBe("error");
    expect(missing.message).toContain("aidlc-design-agent (no contribution file)");
    expect(missing.message).toContain(
      "construction/user-stories/contributions/<agent-slug>.md",
    );

    const completeProj = seedProject();
    const completeGraph = perUnitEnsembleGraph(completeProj);
    writeFallbackContribution(completeProj, "aidlc-design-agent");
    recordReview(completeProj, undefined, completeGraph);
    const before = mutationSnapshot(completeProj);
    const complete = report(completeProj, {
      AIDLC_STAGE_GRAPH: completeGraph,
    });
    expectApprovalCommitted(completeProj, complete, before);
  });

  test("autonomous subagent mode without real swarm eligibility still requires evidence", () => {
    const proj = seedProject();
    setAutonomous(proj);
    const graph = graphVariant(proj, (node) => {
      node.phase = "inception";
      delete node.for_each;
      node.mode = "subagent";
      node.support_agents = ["aidlc-design-agent"];
    });
    const d = report(proj, { AIDLC_STAGE_GRAPH: graph });
    expect(d.kind).toBe("error");
    expect(d.message).toContain("aidlc-design-agent (no contribution file)");
    expect(d.message).toContain("collaborator notes are missing or incomplete");
  });

  test("Practices Discovery subagent spokes require all three contribution files", () => {
    const proj = seedPracticesProject();
    const d = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(d.kind).toBe("error");
    for (const agent of PRACTICES_SUPPORTS) {
      expect(d.message).toContain(`${agent} (no contribution file)`);
    }
    expect(d.message).toContain(
      "inception/practices-discovery/contributions/<agent-slug>.md",
    );
  });

  test("Practices Discovery cannot open its gate before all spoke evidence exists", () => {
    const missingProj = seedPracticesProject("[-]");
    const missingBefore = mutationSnapshot(missingProj);
    const missing = runReport(missingProj, [
      "--stage",
      "practices-discovery",
      "--result",
      "awaiting-approval",
    ]);
    expect(missing.kind).toBe("error");
    expect(missing.message).toContain("collaborator notes are missing or incomplete");
    expect(readFileSync(seededStateFile(missingProj), "utf-8")).toBe(
      missingBefore.state,
    );
    expect(auditText(missingProj)).toBe(missingBefore.audit);

    const completeProj = seedPracticesProject("[-]");
    for (const agent of PRACTICES_SUPPORTS) {
      writeContribution(
        completeProj,
        agent,
        undefined,
        "inception",
        "practices-discovery",
      );
    }
    const completeBefore = mutationSnapshot(completeProj);
    const complete = runReport(completeProj, [
      "--stage",
      "practices-discovery",
      "--result",
      "awaiting-approval",
    ]);
    expect(complete.kind, complete.message).toBe("print");
    expect(readFileSync(seededStateFile(completeProj), "utf-8")).toContain(
      "- [?] practices-discovery — EXECUTE",
    );
    expect(eventCount(auditText(completeProj), "STAGE_AWAITING_APPROVAL")).toBe(
      eventCount(completeBefore.audit, "STAGE_AWAITING_APPROVAL") + 1,
    );
  });

  // A real run (s20d) approved a Testing Posture whose Methodology gave its
  // reasons; promotion then wrote it to team.md and Code Generation refused it.
  test("Practices Discovery opens its gate only on a Testing Posture team.md can carry", () => {
    const withDraft = (methodology: string): string => {
      const proj = seedPracticesProject("[-]");
      for (const agent of PRACTICES_SUPPORTS) {
        writeContribution(proj, agent, undefined, "inception", "practices-discovery");
      }
      const draftDir = join(seededRecordDir(proj), "inception", "practices-discovery");
      mkdirSync(draftDir, { recursive: true });
      writeFileSync(
        join(draftDir, "team-practices.md"),
        `# Team Practices\n\n## Testing Posture\n\n- **Methodology**: ${methodology}\n- **Ordering**: one sentence.\n`,
        "utf-8",
      );
      return proj;
    };
    const unreadable = withDraft("whatever the team prefers");
    const before = mutationSnapshot(unreadable);
    const refused = runReport(unreadable, ["--stage", "practices-discovery", "--result", "awaiting-approval"]);
    expect(refused.kind).toBe("error");
    expect(refused.message).toContain("In team-practices.md");
    expect(refused.message).toContain('"Methodology evidence" line');
    expect(refused.message).not.toContain("report");
    expect(readFileSync(seededStateFile(unreadable), "utf-8")).toBe(before.state);

    // A mix of two is custom, so the gate never splits it to the first one.
    const mixed = withDraft("tdd for the domain, test-after for adapters");
    const mixedRefused = runReport(mixed, ["--stage", "practices-discovery", "--result", "awaiting-approval"]);
    expect(mixedRefused.kind).toBe("error");
    expect(mixedRefused.message).toContain("custom for a mix");

    // The s20d line: the value leads, so promotion splits off the reasons.
    const reasons = withDraft(
      "test-after (evidence and org default agree - `filter.ts`\n  ships with a colocated happy-path `filter.test.ts`).",
    );
    const opened = runReport(reasons, ["--stage", "practices-discovery", "--result", "awaiting-approval"]);
    expect(opened.kind, opened.message).toBe("print");
    expect(readFileSync(seededStateFile(reasons), "utf-8")).toMatch(/- \[\?\] practices-discovery /);
  });

  test("Practices Discovery approval requires a fresh promotion receipt after all spoke evidence exists", () => {
    const proj = seedPracticesProject();
    for (const agent of PRACTICES_SUPPORTS) {
      writeContribution(
        proj,
        agent,
        undefined,
        "inception",
        "practices-discovery",
      );
    }

    const unpromotedBefore = mutationSnapshot(proj);
    const unpromoted = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(unpromoted.kind).toBe("print");
    expect(unpromoted.message).toContain(
      "approved practices have not been saved yet",
    );
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      unpromotedBefore.state,
    );
    expect(auditText(proj)).toBe(unpromotedBefore.audit);

    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "not-an-iso-instant"),
    );
    const malformedBefore = mutationSnapshot(proj);
    const malformed = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(malformed.kind).toBe("print");
    expect(malformed.message).toContain(
      "approved practices have not been saved yet",
    );
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      malformedBefore.state,
    );
    expect(auditText(proj)).toBe(malformedBefore.audit);

    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:00:00Z"),
    );
    const forgedBefore = mutationSnapshot(proj);
    const forged = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(forged.kind).toBe("print");
    expect(forged.message).toContain("approved practices have not been saved yet");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      forgedBefore.state,
    );
    expect(auditText(proj)).toBe(forgedBefore.audit);

    appendAuditEvent(proj, "PRACTICES_AFFIRMED", "2026-07-17T14:00:00Z");
    appendAuditEvent(
      proj,
      "STAGE_STARTED",
      "2026-07-17T14:01:00Z",
      { Stage: "practices-discovery", Agent: "aidlc-pipeline-deploy-agent" },
    );
    const staleBefore = mutationSnapshot(proj);
    const stale = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(stale.kind).toBe("print");
    expect(stale.message).toContain("approved practices have not been saved yet");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      staleBefore.state,
    );
    expect(auditText(proj)).toBe(staleBefore.audit);

    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:03:00Z"),
    );
    appendAuditEvent(proj, "PRACTICES_AFFIRMED", "2026-07-17T14:02:00Z");
    const mismatchedBefore = mutationSnapshot(proj);
    const mismatched = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(mismatched.kind).toBe("print");
    expect(mismatched.message).toContain("approved practices have not been saved yet");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      mismatchedBefore.state,
    );
    expect(auditText(proj)).toBe(mismatchedBefore.audit);

    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:02:00Z"),
    );
    const before = mutationSnapshot(proj);
    const fresh = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expectApprovalCommitted(proj, fresh, before, "practices-discovery");
  });

  test("a rejection after promotion invalidates the receipt until the drafts are re-promoted", () => {
    const proj = seedPracticesProject();
    for (const agent of PRACTICES_SUPPORTS) {
      writeContribution(
        proj,
        agent,
        undefined,
        "inception",
        "practices-discovery",
      );
    }
    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:02:00Z"),
    );
    appendAuditEvent(proj, "PRACTICES_AFFIRMED", "2026-07-17T14:02:00Z");
    // The human rejects AFTER promotion: the drafts change, the receipt
    // authorizes content that no longer exists.
    appendAuditEvent(proj, "GATE_REJECTED", "2026-07-17T14:05:00Z", {
      Stage: "practices-discovery",
      Feedback: "tighten the testing posture",
    });
    appendAuditEvent(proj, "STAGE_REVISING", "2026-07-17T14:05:00Z", {
      Stage: "practices-discovery",
      "Revision count": "1",
    });
    appendAuditEvent(proj, "STAGE_AWAITING_APPROVAL", "2026-07-17T14:08:00Z", {
      Stage: "practices-discovery",
    });

    const staleBefore = mutationSnapshot(proj);
    const stale = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expect(stale.kind).toBe("print");
    expect(stale.message).toContain("approved practices have not been saved yet");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(
      staleBefore.state,
    );
    expect(auditText(proj)).toBe(staleBefore.audit);

    // Re-promotion after the rejection restores approval.
    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:09:00Z"),
    );
    appendAuditEvent(proj, "PRACTICES_AFFIRMED", "2026-07-17T14:09:00Z");
    const before = mutationSnapshot(proj);
    const repromoted = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expectApprovalCommitted(proj, repromoted, before, "practices-discovery");
  });

  // An agent that reports the person's Approve before Step 7's promotion is
  // handed the promotion as its next step, not an error that stops the run:
  // run as printed from the project root, then the same report, it records the
  // approval they gave, with no reply of theirs in between.
  test("an approval reported before the promotion: the promotion as printed, then the same report, records it", () => {
    const proj = seedPracticesProject("[-]");
    seedAidlcMemory(proj);
    appendAuditEvent(proj, "STAGE_STARTED", "2026-07-17T14:01:00Z", {
      Stage: "practices-discovery",
      Agent: "aidlc-pipeline-deploy-agent",
    });
    for (const agent of PRACTICES_SUPPORTS) {
      writeContribution(proj, agent, undefined, "inception", "practices-discovery");
    }
    const draftDir = join(seededRecordDir(proj), "inception", "practices-discovery");
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(
      join(draftDir, "team-practices.md"),
      "# Team Practices\n\n## Testing Posture\n\n- **Methodology**: test-after\n- **Ordering**: one sentence.\n",
      "utf-8",
    );
    writeFileSync(
      join(draftDir, "discovered-rules.md"),
      "# Discovered Rules\n\n## Mandated\n\n- ALWAYS keep the greeter's output on one line\n\n## Forbidden\n\n- NEVER add new dependencies\n",
      "utf-8",
    );
    const opened = runReport(proj, ["--stage", "practices-discovery", "--result", "awaiting-approval"]);
    expect(opened.kind, opened.message).toBe("print");

    const approve = ["--stage", "practices-discovery", "--result", "approved", "--user-input", "Approve"];
    const heldBefore = mutationSnapshot(proj);
    const held = runReport(proj, approve);
    expect(held.kind, held.message).toBe("print");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(heldBefore.state);
    const named = /practices-promote --team-practices (\S+) --discovered-rules (\S+?)`/.exec(held.message ?? "");
    expect(named, held.message).not.toBeNull();
    const [, teamPractices, discoveredRules] = named as RegExpExecArray;
    const record = relative(proj, seededRecordDir(proj)).split(sep).join("/");
    expect(teamPractices).toBe(`${record}/inception/practices-discovery/team-practices.md`);
    expect(discoveredRules).toBe(`${record}/inception/practices-discovery/discovered-rules.md`);
    expect(held.message).toContain("report --stage practices-discovery --result approved");

    const promote = spawnSync(
      BUN,
      [STATE, "practices-promote", "--team-practices", teamPractices, "--discovered-rules", discoveredRules],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        cwd: proj,
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
      },
    );
    expect(promote.status, `${promote.stdout}${promote.stderr}`).toBe(0);
    expect(eventCount(auditText(proj), "PRACTICES_AFFIRMED")).toBe(1);

    const before = mutationSnapshot(proj);
    const approved = runReport(proj, approve);
    expectApprovalCommitted(proj, approved, before, "practices-discovery");
  });

  test("an unrelated stage's rejection does not invalidate the practices receipt", () => {
    const proj = seedPracticesProject();
    for (const agent of PRACTICES_SUPPORTS) {
      writeContribution(
        proj,
        agent,
        undefined,
        "inception",
        "practices-discovery",
      );
    }
    writeFileSync(
      seededStateFile(proj),
      practicesState("[?]", "2026-07-17T14:02:00Z"),
    );
    appendAuditEvent(
      proj,
      "STAGE_STARTED",
      "2026-07-17T14:01:00Z",
      { Stage: "practices-discovery", Agent: "aidlc-pipeline-deploy-agent" },
    );
    appendAuditEvent(proj, "PRACTICES_AFFIRMED", "2026-07-17T14:02:00Z");
    appendAuditEvent(proj, "GATE_REJECTED", "2026-07-17T14:05:00Z", {
      Stage: "user-stories",
      Feedback: "different stage entirely",
    });
    appendAuditEvent(proj, "STAGE_REVISING", "2026-07-17T14:05:00Z", {
      Stage: "user-stories",
      "Revision count": "1",
    });

    const before = mutationSnapshot(proj);
    const approved = runReport(proj, [
      "--stage",
      "practices-discovery",
      "--result",
      "approved",
      "--user-input",
      "Approve",
    ]);
    expectApprovalCommitted(proj, approved, before, "practices-discovery");
  });

  // The swarm exemption never applies to the scope's FIRST construction stage
  // (isSkeletonGateStage: the skeleton gate always runs inline, so disk-backed
  // guards stay correct there). The fixtures below therefore also pivot an
  // EARLIER stage into construction so the mutated user-stories is not the
  // skeleton gate - matching the real swarm stage (code-generation, 3.5).
  function nonSkeletonSwarmGraph(proj: string): string {
    const path = perUnitEnsembleGraph(proj, (node) => {
      node.mode = "subagent";
    });
    const graph = JSON.parse(readFileSync(path, "utf-8")) as Array<Record<string, unknown>>;
    const earlier = graph.find((entry) => entry.slug === "requirements-analysis");
    if (!earlier) throw new Error("fixture graph has no requirements-analysis node");
    earlier.phase = "construction";
    writeFileSync(path, `${JSON.stringify(graph, null, 2)}\n`);
    return path;
  }

  test("MID-RUN autonomous swarm fails closed until every unit converges", () => {
    const proj = seedProject();
    setAutonomous(proj);
    seedBoltDag(proj, ["unit-a", "unit-b"]);
    const graph = nonSkeletonSwarmGraph(proj);
    // No convergence rows, no contribution files anywhere: mid-run.
    const d = report(proj, { AIDLC_STAGE_GRAPH: graph });
    expect(d.kind).toBe("error");
    expect(d.message).toContain("(unit-a, unit-b)");
    expect(d.message).toContain("not complete");
  });

  test("a malformed swarm DAG fails closed because the expected unit set is unknowable", () => {
    const proj = seedProject();
    setAutonomous(proj);
    const depDir = join(seededRecordDir(proj), "inception", "units-generation");
    mkdirSync(depDir, { recursive: true });
    writeFileSync(
      join(depDir, "unit-of-work-dependency.md"),
      "# Corrupted\n\nno fenced units block here\n",
    );
    const graph = nonSkeletonSwarmGraph(proj);
    const d = report(proj, { AIDLC_STAGE_GRAPH: graph });
    expect(d.kind).toBe("print");
    expect(d.message).toContain("unit-of-work-dependency.md cannot be read");
  });

  test("a fully converged autonomous swarm is exempt from main-tree evidence", () => {
    // Swarm artifacts and contributions remain in Bolt worktrees. Once every
    // valid-DAG unit has a current-run convergence row, the audit ledger is the
    // completion proof and main-tree disk guards must stand down.
    const proj = seedProject();
    setAutonomous(proj);
    seedBoltDag(proj, ["unit-a", "unit-b"]);
    seedSwarmConverged(proj, ["unit-a", "unit-b"]);
    const graph = nonSkeletonSwarmGraph(proj);
    recordReview(proj, "unit-a", graph);
    recordReview(proj, "unit-b", graph);
    const before = mutationSnapshot(proj);
    const d = report(proj, { AIDLC_STAGE_GRAPH: graph });
    expectApprovalCommitted(proj, d, before);
  });

  test("report --single on a per-unit ensemble stage checks STAGE-level evidence, not the main DAG", () => {
    // emitSingleRunStage never names a real unit ({unit-name} placeholder), so
    // --single must not demand per-unit contribution sets from the MAIN
    // workflow's DAG. Stage-level evidence still applies.
    const missingProj = seedProject();
    seedBoltDag(missingProj, ["unit-a", "unit-b"]);
    const missingGraph = perUnitEnsembleGraph(missingProj);
    startSingle(missingProj, { AIDLC_STAGE_GRAPH: missingGraph });
    const missing = runReport(missingProj, [
      "--single", "--stage", "user-stories", "--result", "approved",
    ], {
      AIDLC_STAGE_GRAPH: missingGraph,
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    });
    expect(missing.kind).toBe("error");
    expect(missing.message).toContain("aidlc-design-agent (no contribution file)");
    expect(missing.message).not.toContain("for unit \"unit-a\"");

    const completeProj = seedProject();
    seedBoltDag(completeProj, ["unit-a", "unit-b"]);
    const completeGraph = perUnitEnsembleGraph(completeProj);
    startSingle(completeProj, { AIDLC_STAGE_GRAPH: completeGraph });
    writeFallbackContribution(completeProj, "aidlc-design-agent");
    const before = mutationSnapshot(completeProj);
    const complete = runReport(completeProj, [
      "--single", "--stage", "user-stories", "--result", "approved",
    ], {
      AIDLC_STAGE_GRAPH: completeGraph,
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    });
    expect(complete.kind).toBe("done");
    expect(readFileSync(seededStateFile(completeProj), "utf-8")).toBe(before.state);
    const afterAudit = auditText(completeProj);
    expect(afterAudit).not.toBe(before.audit);
    expect(eventCount(afterAudit, "STAGE_STARTED")).toBe(
      eventCount(before.audit, "STAGE_STARTED"),
    );
    expect(eventCount(afterAudit, "STAGE_COMPLETED")).toBe(
      eventCount(before.audit, "STAGE_COMPLETED") + 1,
    );
  });
});

// The person approves an ensemble stage and asks for the specialists in the
// same reply. The setter runs first, and the finished stage is held to the
// switch it ran under: a lead-only run owes no contribution files to the
// specialists who join from the next stage. Practices Discovery reads the same
// seam twice: promotion while the gate is open, then the approval.
describe("t236 an approval given with the collaborators switch stands", () => {
  const APPROVE_WORDS = "Approve, and bring the specialists in from here";

  function withCollaboratorsOff(state: string): string {
    return state.replace("- **Scope**: enterprise", "- **Scope**: enterprise\n- **Collaborators**: off (set by you)");
  }

  // The setter the agent runs for "bring the specialists in".
  function setCollaborators(proj: string, value: "on" | "off"): { rc: number; out: string } {
    const result = spawnSync(
      BUN,
      [UTILITY, "config-change", "--collaborators", value, "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj },
    );
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  test("User Stories: the gate opened lead-only, the switch turns on, the approval commits with no contribution files", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    writeFileSync(seededStateFile(proj), withCollaboratorsOff(inceptionState("[-]")));
    recordReview(proj);
    const opened = runReport(proj, ["--stage", "user-stories", "--result", "awaiting-approval"]);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- [?] user-stories — EXECUTE");

    const switched = setCollaborators(proj, "on");
    expect(switched.rc, switched.out).toBe(0);

    const before = mutationSnapshot(proj);
    const approved = runReport(proj, ["--stage", "user-stories", "--result", "approved", "--user-input", APPROVE_WORDS]);
    expectApprovalCommitted(proj, approved, before);
    expect(auditText(proj)).toContain(`**User Input**: ${APPROVE_WORDS}`);
  });

  test("Practices Discovery: the gate opened lead-only, the switch turns on, promotion and the approval both go through", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    writeFileSync(seededStateFile(proj), withCollaboratorsOff(practicesState("[-]")));
    appendAuditEvent(proj, "STAGE_STARTED", "2026-07-17T14:01:00Z", {
      Stage: "practices-discovery",
      Agent: "aidlc-pipeline-deploy-agent",
    });
    const draftDir = join(seededRecordDir(proj), "inception", "practices-discovery");
    mkdirSync(draftDir, { recursive: true });
    const teamPractices = join(draftDir, "team-practices.md");
    const discoveredRules = join(draftDir, "discovered-rules.md");
    writeFileSync(
      teamPractices,
      "# Team Practices\n\n## Testing Posture\n\n- **Methodology**: test-after\n- **Ordering**: one sentence.\n",
      "utf-8",
    );
    writeFileSync(
      discoveredRules,
      "# Discovered Rules\n\n## Mandated\n\n- ALWAYS keep the greeter's output on one line\n\n## Forbidden\n\n- NEVER add new dependencies\n",
      "utf-8",
    );

    const opened = runReport(proj, ["--stage", "practices-discovery", "--result", "awaiting-approval"]);
    expect(opened.kind, opened.message).toBe("print");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- [?] practices-discovery — EXECUTE");

    const switched = setCollaborators(proj, "on");
    expect(switched.rc, switched.out).toBe(0);

    const promote = spawnSync(
      BUN,
      [STATE, "practices-promote", "--team-practices", teamPractices, "--discovered-rules", discoveredRules, "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj },
    );
    expect(promote.status, `${promote.stdout}${promote.stderr}`).toBe(0);

    const before = mutationSnapshot(proj);
    const approved = runReport(proj, ["--stage", "practices-discovery", "--result", "approved", "--user-input", APPROVE_WORDS]);
    expectApprovalCommitted(proj, approved, before, "practices-discovery");
  });

  // The switch of a settings file, or the variable, moves at the open gate, with
  // no row to say so. A stage with collaborator notes opened its gate with a note
  // of every declared specialist or, its lead alone, with none: the notes folder
  // says which, so the approval stands whichever way the switch moved.
  const SWITCH = "AIDLC_DISABLE_COLLABORATORS";
  const SWITCHED_OFF = { [SWITCH]: "1" };
  const SWITCHED_ON = { [SWITCH]: undefined };
  const NOTES_STAGES = [
    { stage: "user-stories", mode: "mob", supports: MOB_SUPPORTS },
    { stage: "practices-discovery", mode: "subagent", supports: PRACTICES_SUPPORTS },
  ];

  function draftPractices(proj: string): { team: string; rules: string } {
    const dir = join(seededRecordDir(proj), "inception", "practices-discovery");
    mkdirSync(dir, { recursive: true });
    const team = join(dir, "team-practices.md");
    const rules = join(dir, "discovered-rules.md");
    writeFileSync(team, "# Team Practices\n\n## Testing Posture\n\n- **Methodology**: test-after\n- **Ordering**: one sentence.\n");
    writeFileSync(rules, "# Discovered Rules\n\n## Mandated\n\n- ALWAYS keep the output on one line\n\n## Forbidden\n\n- NEVER add new dependencies\n");
    return { team, rules };
  }

  function started(stage: string, supports: string[]): string {
    const proj = createTestProject();
    tempDirs.push(proj);
    writeFileSync(seededStateFile(proj), stage === "user-stories" ? inceptionState("[-]") : practicesState("[-]"));
    seedAidlcMemory(proj);
    if (stage === "practices-discovery") {
      appendAuditEvent(proj, "STAGE_STARTED", "2026-07-17T14:01:00Z", { Stage: stage, Agent: "aidlc-pipeline-deploy-agent" });
      draftPractices(proj);
    }
    for (const agent of supports) writeContribution(proj, agent, undefined, "inception", stage);
    if (stage === "user-stories") recordReview(proj);
    return proj;
  }

  function waiting(stage: string, supports: string[], env: Record<string, string | undefined>): string {
    const proj = started(stage, supports);
    const opened = runReport(proj, ["--stage", stage, "--result", "awaiting-approval"], env);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${stage} — EXECUTE`);
    return proj;
  }

  function promote(proj: string, env: Record<string, string | undefined>): { rc: number; out: string } {
    const dir = join(seededRecordDir(proj), "inception", "practices-discovery");
    const result = spawnSync(
      BUN,
      [STATE, "practices-promote", "--team-practices", join(dir, "team-practices.md"),
        "--discovered-rules", join(dir, "discovered-rules.md"), "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env: { ...process.env, ...env } },
    );
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  const approve = (proj: string, stage: string, env: Record<string, string | undefined>, words = "Approve"): Directive =>
    runReport(proj, ["--stage", stage, "--result", "approved", "--user-input", words], env);

  // Practices Discovery saves its practices between the approval and its record.
  function approvalStands(proj: string, stage: string, env: Record<string, string | undefined>, words: string): void {
    if (stage === "practices-discovery") {
      const saved = promote(proj, env);
      expect(saved.rc, saved.out).toBe(0);
    }
    const before = mutationSnapshot(proj);
    expectApprovalCommitted(proj, approve(proj, stage, env, words), before, stage);
  }

  function refusedForNotes(proj: string, stage: string, env: Record<string, string | undefined>, named: string[], unnamed: string[] = []): void {
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const approved = approve(proj, stage, env);
    expect(approved.kind).toBe("error");
    expect(approved.message).toContain("collaborator notes are missing or incomplete");
    for (const agent of named) expect(approved.message).toContain(agent);
    for (const agent of unnamed) expect(approved.message).not.toContain(agent);
    expect(eventCount(auditText(proj), "GATE_APPROVED")).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  }

  const noteOf = (proj: string, stage: string, agent: string): string => join(contribDir(proj, "inception", stage), `${agent}.md`);

  for (const { stage, mode, supports } of NOTES_STAGES) {
    test(`${stage}: finished alone, the switch gone at the approval: the approval stands and no note is owed`, () => {
      const proj = waiting(stage, [], SWITCHED_OFF);
      approvalStands(proj, stage, SWITCHED_ON, APPROVE_WORDS);
      expect(existsSync(contribDir(proj, "inception", stage))).toBe(false);
    });

    test(`${stage}: finished with the specialists, the switch on at the approval: the approval stands`, () => {
      approvalStands(waiting(stage, supports, SWITCHED_ON), stage, SWITCHED_OFF, "Approve");
    });

    test(`${stage}: one note removed while the gate waits is still named`, () => {
      const proj = waiting(stage, supports, SWITCHED_ON);
      rmSync(noteOf(proj, stage, supports[0]));
      refusedForNotes(proj, stage, SWITCHED_ON, [supports[0]], supports.slice(1));
    });

    // Given up for the reading above: a stage whose notes are all gone looks like
    // one its lead worked alone.
    test(`${stage}: every note removed while the gate waits is not caught`, () => {
      const proj = waiting(stage, supports, SWITCHED_ON);
      for (const agent of supports) rmSync(noteOf(proj, stage, agent));
      approvalStands(proj, stage, SWITCHED_ON, "Approve");
    });

    test(`${stage}: before the gate the notes are owed as the switch stands`, () => {
      const proj = started(stage, []);
      const opened = runReport(proj, ["--stage", stage, "--result", "awaiting-approval"], SWITCHED_ON);
      expect(opened.kind).toBe("error");
      expect(opened.message).toContain("collaborator notes are missing or incomplete");
      expect(eventCount(auditText(proj), "STAGE_AWAITING_APPROVAL")).toBe(0);
    });

    test(`${stage}: Request Changes after the switch went: the revision owes every note`, () => {
      const proj = waiting(stage, [], SWITCHED_OFF);
      const rejected = runReport(proj, ["--stage", stage, "--result", "rejected", "--user-input", "Request Changes"], SWITCHED_ON);
      expect(rejected.kind, rejected.message).not.toBe("error");
      const revised = runReport(proj, ["--stage", stage, "--result", "revised"], SWITCHED_ON);
      expect(revised.kind).toBe("error");
      for (const agent of supports) expect(revised.message).toContain(`${agent} (no contribution file)`);
    });

    // `next` shows the gate as it was opened. The step is built for the switch as
    // it stands, so beside gate_only it lists the specialists, as on any switch.
    test(`${stage}: the switch gone while the gate waits: next shows the gate again, and a wait for the notes is over at once`, () => {
      const proj = waiting(stage, [], SWITCHED_OFF);
      const env = { ...process.env, ...SWITCHED_ON };
      const waited = spawnSync(BUN, [ORCH, "wait", "--stage", stage, "--for", "collaborators", "--timeout", "1", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env,
      });
      expect(waited.stdout, waited.stderr).toContain('"status":"settled"');
      const shown = runOrchestrateNext(ORCH, proj, [], { cwd: proj, env });
      expect(shown.directive?.kind, shown.out).toBe("run-stage");
      expect(shown.directive?.stage).toBe(stage);
      expect(shown.directive?.gate_only).toBe(true);
      expect(shown.directive?.support_agents).toEqual(supports);
    });

    // The rule itself: who the open gate owes with the switch on (off) and without it (on).
    test(`${stage}: the rule reads the notes folder at an open gate only`, () => {
      const node = { slug: stage, phase: "inception", mode, support_agents: supports };
      const owed = (proj: string): { off: string[]; on: string[] } => {
        const content = readFileSync(seededStateFile(proj), "utf-8");
        const ask = (env: NodeJS.ProcessEnv): string[] => supportAgentsAtOpenGate(proj, node, "enterprise", content, env);
        return { off: ask({ ...process.env, ...SWITCHED_OFF }), on: ask({ ...process.env, ...SWITCHED_ON }) };
      };
      const current = { off: [], on: supports };
      const proj = started(stage, []);
      expect(owed(proj)).toEqual(current);
      const later = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      appendAuditEvent(proj, "STAGE_AWAITING_APPROVAL", later(10), { Stage: stage, Recovered: "true" });
      expect(owed(proj)).toEqual(current);
      appendAuditEvent(proj, "STAGE_AWAITING_APPROVAL", later(20), { Stage: stage });
      expect(owed(proj)).toEqual({ off: [], on: [] });
      // A stage handed in without its phase has no notes folder to read.
      const { phase: _phase, ...bare } = node;
      expect(supportAgentsAtOpenGate(proj, bare, "enterprise", readFileSync(seededStateFile(proj), "utf-8"), { ...process.env, ...SWITCHED_ON }))
        .toEqual(supports);
      writeContribution(proj, supports[0], "no marker line", "inception", stage);
      expect(owed(proj)).toEqual(current);
      for (const agent of supports) writeContribution(proj, agent, undefined, "inception", stage);
      expect(owed(proj)).toEqual(current);
    });
  }

  test("Practices Discovery: the switch kept in the project's file, taken out by the setter for the person's words: promotion and approval go through", () => {
    const stage = "practices-discovery";
    const proj = started(stage, []);
    const env = { CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...SWITCHED_ON };
    const file = join(proj, "aidlc.settings.local.json");
    const hears = (words: string): string => {
      const hook = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env: { ...process.env, ...env },
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t236-switch", cwd: proj, prompt: words }),
      });
      expect(hook.status, `${hook.stdout ?? ""}${hook.stderr ?? ""}`).toBe(0);
      const ids = [...auditText(proj).matchAll(/\*\*Message Id\*\*: (\S+)/g)];
      return ids[ids.length - 1][1];
    };
    writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses: [SWITCH] } }, null, 2)}\n`);
    hears("Only the lead agent in this project");
    const opened = runReport(proj, ["--stage", stage, "--result", "awaiting-approval"], env);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
    const id = hears(APPROVE_WORDS);
    const setter = spawnSync(BUN, [UTILITY, "config-change", "--collaborators", "on", "--message", id, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env: { ...process.env, ...env },
    });
    expect(setter.status, `${setter.stdout ?? ""}${setter.stderr ?? ""}`).toBe(0);
    expect(readFileSync(file, "utf-8")).not.toContain(SWITCH);
    approvalStands(proj, stage, env, APPROVE_WORDS);
  });
});

// #929: two dispatches of the same agent for one stage resolve to the same
// contribution file. The reviewer-scope hook lets another dispatch write a
// file a dispatch already wrote only when the record shows it was sent after
// that writer finished (SUBAGENT_COMPLETED with the writer's Agent ID, then a
// SUBAGENT_DISPATCHED for the agent), or that the writer's chat ended,
// started or resumed after its last write (a quit or a crash sends no
// completion). The approval's evidence check then still reads each agent's
// file as the dispatch that owns it wrote it. The helper and session rows are
// seeded as the dispatch, completion and session hooks write them.
describe("t236 one writer per contribution file (#929)", () => {
  const REVIEWER_SCOPE = join(AIDLC_SRC, "hooks", "aidlc-reviewer-scope.ts");
  let clock = Date.parse("2026-07-18T00:00:00.000Z");
  const tick = (): string => {
    clock += 1000;
    return new Date(clock).toISOString();
  };

  // The project with its audit shard on disk: a refusal's row lands only in a
  // shard that exists.
  function seedDispatchProject(): string {
    const proj = seedProject();
    mkdirSync(dirname(seededAuditShard(proj)), { recursive: true });
    writeFileSync(seededAuditShard(proj), "", { flag: "a" });
    return proj;
  }

  function contributionFile(proj: string, agent: string): string {
    return join(contribDir(proj), `${agent}.md`);
  }

  function sent(proj: string, ...agents: string[]): void {
    appendAuditEvent(proj, "SUBAGENT_DISPATCHED", tick(), { "Agent Type": agents.join(",") });
  }

  function finished(proj: string, agentId: string, agent: string): void {
    appendAuditEvent(proj, "SUBAGENT_COMPLETED", tick(), { "Agent Type": agent, "Agent ID": agentId });
  }

  const CHAT = "0b6d3f0e-6f1d-4a43-9d4c-2f1a7e3c9b11";
  const OTHER_CHAT = "5c2a9e47-1b3d-4e8f-a6c0-7d9e2b4f1a33";

  // A session row as the session hooks write it, at the wall clock: a claim's
  // last write is read against it.
  function chatRow(proj: string, event: string, session: string): void {
    appendAuditEvent(proj, event, new Date().toISOString(), {
      ...(event === "SESSION_ENDED" ? { Reason: "prompt_input_exit" } : { Source: event === "SESSION_RESUMED" ? "resume" : "startup" }),
      Session: session,
    });
  }

  function hook(proj: string, payload: Record<string, unknown>, env: Record<string, string> = {}): { code: number; stderr: string } {
    const r = spawnSync(BUN, [REVIEWER_SCOPE], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify(payload),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, ...env },
      encoding: "utf-8",
    });
    return { code: r.status ?? -1, stderr: r.stderr ?? "" };
  }

  // One dispatch's write: asked of the hook first, then done only when the
  // hook lets it go, as the host does.
  function dispatchWrites(
    proj: string,
    agentId: string,
    agent: string,
    tool: "Write" | "Edit" | "Bash" = "Write",
    env: Record<string, string> = {},
    session = CHAT,
  ): { code: number; stderr: string } {
    const file = contributionFile(proj, agent);
    const body = `**Collaborator:** ${agent}\n\n## Contribution\n- by ${agentId}\n\n## Positions\n- None\n`;
    const toolInput = tool === "Bash"
      ? { command: `printf '%s' x > ${relative(proj, file).split(sep).join("/")}` }
      : tool === "Edit"
        ? { file_path: file, old_string: "- None", new_string: "- AGREE: all" }
        : { file_path: file, content: body };
    const r = hook(proj, {
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: toolInput,
      agent_type: agent,
      agent_id: agentId,
      session_id: session,
      cwd: proj,
    }, env);
    if (r.code === 0) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    }
    return r;
  }

  // Round 1: each support agent sent once, each writing its own file.
  function roundOne(proj: string): void {
    sent(proj, ...MOB_SUPPORTS);
    for (const agent of MOB_SUPPORTS) expect(dispatchWrites(proj, `id-${agent}`, agent).code).toBe(0);
  }

  function approve(proj: string): void {
    recordReview(proj);
    const before = mutationSnapshot(proj);
    expectApprovalCommitted(proj, report(proj), before);
  }

  function writerBlocks(proj: string): number {
    return readAuditShardEvents(proj).filter((row) =>
      row.event === "REVIEWER_SCOPE_BLOCKED" && auditBlockField(row.block, "Reason") === "contribution-writer").length;
  }

  test("one dispatch per agent: every write goes, its own edit too, and approval reads each file", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    expect(dispatchWrites(proj, "id-aidlc-design-agent", "aidlc-design-agent", "Edit").code).toBe(0);
    for (const agent of MOB_SUPPORTS) finished(proj, `id-${agent}`, agent);
    for (const agent of MOB_SUPPORTS) {
      expect(readFileSync(contributionFile(proj, agent), "utf-8")).toContain(`- by id-${agent}`);
    }
    expect(Object.keys(JSON.parse(readFileSync(contributionClaimsPath(proj), "utf-8")))).toHaveLength(3);
    expect(writerBlocks(proj)).toBe(0);
    approve(proj);
  });

  test("two dispatches of one agent at once: the second cannot replace the first one's file", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    sent(proj, "aidlc-quality-agent");
    const first = readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8");
    for (const tool of ["Write", "Edit", "Bash"] as const) {
      const second = dispatchWrites(proj, "id-quality-second", "aidlc-quality-agent", tool);
      expect(second.code, tool).toBe(2);
      expect(second.stderr).toContain("inception/user-stories/contributions/aidlc-quality-agent.md");
      expect(second.stderr).toContain("another dispatch of aidlc-quality-agent, which is still at work");
      expect(second.stderr).toContain("Stop and return without writing it");
    }
    expect(readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8")).toBe(first);
    expect(writerBlocks(proj)).toBe(3);
    for (const agent of MOB_SUPPORTS) finished(proj, `id-${agent}`, agent);
    approve(proj);
    expect(readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8")).toBe(first);
  });

  test("the duplicate writes after the first returned: still refused, as it was sent before that", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    sent(proj, "aidlc-quality-agent");
    for (const agent of MOB_SUPPORTS) finished(proj, `id-${agent}`, agent);
    const first = readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8");
    const late = dispatchWrites(proj, "id-quality-second", "aidlc-quality-agent");
    expect(late.code).toBe(2);
    expect(late.stderr).toContain("which finished after this one was sent");
    expect(readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8")).toBe(first);
    approve(proj);
  });

  test("N dispatches of one agent at once: only the first writes, and it keeps writing", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    const extra = [2, 3, 4, 5];
    for (const _ of extra) sent(proj, "aidlc-design-agent");
    for (const n of extra) {
      expect(dispatchWrites(proj, `id-design-${n}`, "aidlc-design-agent").code).toBe(2);
    }
    expect(dispatchWrites(proj, "id-aidlc-design-agent", "aidlc-design-agent", "Edit").code).toBe(0);
    finished(proj, "id-aidlc-design-agent", "aidlc-design-agent");
    for (const n of extra) {
      expect(dispatchWrites(proj, `id-design-${n}`, "aidlc-design-agent").code).toBe(2);
    }
    expect(readFileSync(contributionFile(proj, "aidlc-design-agent"), "utf-8")).toContain("- by id-aidlc-design-agent");
    expect(writerBlocks(proj)).toBe(8);
    for (const agent of ["aidlc-developer-agent", "aidlc-quality-agent"]) finished(proj, `id-${agent}`, agent);
    approve(proj);
  });

  test("a dispatch sent after the first finished (a mob round 2) writes the file, then holds it", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    finished(proj, "id-aidlc-developer-agent", "aidlc-developer-agent");
    sent(proj, "aidlc-developer-agent");
    expect(dispatchWrites(proj, "id-developer-round-2", "aidlc-developer-agent").code).toBe(0);
    expect(readFileSync(contributionFile(proj, "aidlc-developer-agent"), "utf-8")).toContain("- by id-developer-round-2");
    // A third, sent before round 2 finished, cannot replace round 2's file.
    sent(proj, "aidlc-developer-agent");
    expect(dispatchWrites(proj, "id-developer-third", "aidlc-developer-agent").code).toBe(2);
    expect(writerBlocks(proj)).toBe(1);
    finished(proj, "id-developer-round-2", "aidlc-developer-agent");
    for (const agent of ["aidlc-design-agent", "aidlc-quality-agent"]) finished(proj, `id-${agent}`, agent);
    approve(proj);
  });

  test("a quit while a dispatch is out, then a return: a new dispatch of that agent writes", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    sent(proj, "aidlc-quality-agent");
    const before = dispatchWrites(proj, "id-quality-second", "aidlc-quality-agent");
    expect(before.code).toBe(2);
    expect(before.stderr).toContain("which is still at work");
    // Another chat starting says nothing of this chat's helpers.
    chatRow(proj, "SESSION_STARTED", OTHER_CHAT);
    expect(dispatchWrites(proj, "id-quality-second", "aidlc-quality-agent").code).toBe(2);
    // The person quits (no completion for the helper still out) and comes back.
    chatRow(proj, "SESSION_ENDED", CHAT);
    chatRow(proj, "SESSION_RESUMED", CHAT);
    sent(proj, "aidlc-quality-agent");
    expect(dispatchWrites(proj, "id-quality-after-return", "aidlc-quality-agent").code).toBe(0);
    expect(readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8")).toContain("- by id-quality-after-return");
    // It holds the file now: one sent before it finished cannot replace it.
    sent(proj, "aidlc-quality-agent");
    expect(dispatchWrites(proj, "id-quality-third", "aidlc-quality-agent").code).toBe(2);
    expect(writerBlocks(proj)).toBe(3);
    finished(proj, "id-quality-after-return", "aidlc-quality-agent");
    for (const agent of ["aidlc-design-agent", "aidlc-developer-agent"]) finished(proj, `id-${agent}`, agent);
    approve(proj);
    expect(readFileSync(contributionFile(proj, "aidlc-quality-agent"), "utf-8")).toContain("- by id-quality-after-return");
  });

  test("an interrupt in the same chat: a completion lets a new dispatch write; with none it waits for the chat", () => {
    const proj = seedDispatchProject();
    roundOne(proj);
    // The host sends a completion for the interrupted helper: the next one writes.
    finished(proj, "id-aidlc-design-agent", "aidlc-design-agent");
    sent(proj, "aidlc-design-agent");
    expect(dispatchWrites(proj, "id-design-after-interrupt", "aidlc-design-agent").code).toBe(0);
    // No completion: a helper sent in the background runs on after an interrupt,
    // so the record cannot tell it from one still at work, and the person's next
    // prompt in the same chat does not let it go.
    sent(proj, "aidlc-quality-agent");
    appendAuditEvent(proj, "HUMAN_TURN", new Date().toISOString(), { Session: CHAT });
    const held = dispatchWrites(proj, "id-quality-after-interrupt", "aidlc-quality-agent");
    expect(held.code).toBe(2);
    expect(held.stderr).toContain("which is still at work");
    // Once that chat's process is gone (a quit and a resume), the next one writes.
    chatRow(proj, "SESSION_RESUMED", CHAT);
    sent(proj, "aidlc-quality-agent");
    expect(dispatchWrites(proj, "id-quality-after-resume", "aidlc-quality-agent").code).toBe(0);
    expect(writerBlocks(proj)).toBe(1);
    finished(proj, "id-design-after-interrupt", "aidlc-design-agent");
    finished(proj, "id-aidlc-developer-agent", "aidlc-developer-agent");
    finished(proj, "id-quality-after-resume", "aidlc-quality-agent");
    approve(proj);
  });

  test("a second round on Codex: apply_patch through the Codex adapter writes after a completion with the helper's id", () => {
    const proj = seedDispatchProject();
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    const file = contributionFile(proj, "aidlc-quality-agent");
    const rel = relative(proj, file).split(sep).join("/");
    const root = "01a12051-e539-79b1-b035-e277202dc7e9";
    // Codex's helper payloads: the root chat's session_id, the helper's thread id as agent_id.
    const patch = (agentId: string, kind: "Add" | "Update", n: number): { code: number; stderr: string } => {
      const body = `**Collaborator:** aidlc-quality-agent\n\n## Contribution\n- by ${agentId}\n\n## Positions\n- None\n`;
      const lines = kind === "Add"
        ? [`*** Add File: ${rel}`, ...body.trimEnd().split("\n").map((line) => `+${line}`)]
        : [`*** Update File: ${rel}`, "@@", "-## Positions", "+## Positions"];
      const r = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), "reviewer-scope"], {
        cwd: proj,
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: root,
          turn_id: `turn-${n}`,
          cwd: proj,
          tool_name: "apply_patch",
          tool_use_id: `call-${n}`,
          tool_input: { command: ["*** Begin Patch", ...lines, "*** End Patch", ""].join("\n") },
          agent_type: "aidlc-quality-agent",
          agent_id: agentId,
        }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: undefined, AIDLC_PROJECT_DIR: undefined, CODEX_THREAD_ID: undefined },
        encoding: "utf-8",
      });
      if (r.status === 0) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
      return { code: r.status ?? -1, stderr: r.stderr ?? "" };
    };
    const first = "01a12051-f83f-7e91-8a6c-9025a2eb68e2";
    const second = "01a12051-f83f-7e91-8a6c-9025a2eb68e3";
    const third = "01a12051-f83f-7e91-8a6c-9025a2eb68e4";
    sent(proj, "aidlc-quality-agent");
    const one = patch(first, "Add", 1);
    expect(one.code, one.stderr).toBe(0);
    finished(proj, first, "aidlc-quality-agent");
    sent(proj, "aidlc-quality-agent");
    const two = patch(second, "Update", 2);
    expect(two.code, two.stderr).toBe(0);
    expect(readFileSync(file, "utf-8")).toContain(`- by ${second}`);
    // The check holds there too: one sent before round 2 finished is refused.
    sent(proj, "aidlc-quality-agent");
    const dup = patch(third, "Update", 3);
    expect(dup.code).toBe(2);
    expect(dup.stderr).toContain("which is still at work");
    expect(readFileSync(file, "utf-8")).toContain(`- by ${second}`);
    expect(JSON.parse(readFileSync(contributionClaimsPath(proj), "utf-8"))[canonicalPath(file)]).toMatchObject({
      agentId: second,
      sessionId: root,
    });
  });

  test("a call with no agent id, and the evidence escape hatch, are never refused", () => {
    const proj = seedDispatchProject();
    sent(proj, "aidlc-quality-agent");
    expect(dispatchWrites(proj, "id-first", "aidlc-quality-agent").code).toBe(0);
    sent(proj, "aidlc-quality-agent");
    const main = hook(proj, {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: contributionFile(proj, "aidlc-quality-agent"), content: "x" },
      cwd: proj,
    });
    expect(main.code, main.stderr).toBe(0);
    expect(dispatchWrites(proj, "id-second", "aidlc-quality-agent", "Write", { AIDLC_DISABLE_ENSEMBLE_EVIDENCE: "1" }).code).toBe(0);
    expect(writerBlocks(proj)).toBe(0);
  });

  test("the ledger: an absent file, a writer that died, and a host that records no dispatch", () => {
    const proj = seedDispatchProject();
    const file = contributionFile(proj, "aidlc-quality-agent");
    const now = Date.now();
    const row = (event: string, fields: Record<string, string>, pos: number): AuditShardEvent => ({
      event,
      timestamp: new Date(now + pos).toISOString(),
      block: Object.entries(fields).map(([key, value]) => `**${key}**: ${value}`).join("\n"),
      shard: "s",
      shardIndex: 0,
      pos,
    }) as AuditShardEvent;
    const dispatched = row("SUBAGENT_DISPATCHED", { "Agent Type": "aidlc-quality-agent" }, 1);
    // Nothing on disk yet: a second writer takes it.
    expect(claimContribution(proj, file, "a", "aidlc-quality-agent", [dispatched], now).ok).toBe(true);
    expect(claimContribution(proj, file, "b", "aidlc-quality-agent", [dispatched], now).ok).toBe(true);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "**Collaborator:** aidlc-quality-agent\n");
    const held = claimContribution(proj, file, "a", "aidlc-quality-agent", [dispatched], now);
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.holder.agentId).toBe("b");
      expect(held.finished).toBe(false);
    }
    // A writer with no finish on record and no write for the in-flight window died.
    expect(claimContribution(proj, file, "c", "aidlc-quality-agent", [dispatched], now + SUBAGENT_INFLIGHT_TTL_MS + 1).ok)
      .toBe(true);
    // A host that recorded c's finish but no dispatch of the agent cannot order them.
    const cFinished = row("SUBAGENT_COMPLETED", { "Agent Type": "aidlc-quality-agent", "Agent ID": "c" }, 2);
    expect(claimContribution(proj, file, "d", "aidlc-quality-agent", [cFinished], now).ok).toBe(true);
    // A crew dispatch naming the agent among others orders it.
    const dFinished = row("SUBAGENT_COMPLETED", { "Agent Type": "aidlc-quality-agent", "Agent ID": "d" }, 3);
    const crew = row("SUBAGENT_DISPATCHED", { "Agent Type": "aidlc-design-agent, aidlc-quality-agent" }, 4);
    expect(claimContribution(proj, file, "e", "aidlc-quality-agent", [dispatched, dFinished], now).ok).toBe(false);
    expect(claimContribution(proj, file, "e", "aidlc-quality-agent", [dispatched, dFinished, crew], now).ok).toBe(true);
  });

  test("the ledger: the writer's own chat ending or starting again after its last write lets it go", () => {
    const proj = seedDispatchProject();
    const file = contributionFile(proj, "aidlc-quality-agent");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "**Collaborator:** aidlc-quality-agent\n");
    const now = Date.now();
    // Whole seconds, as the session hooks stamp their rows.
    const row = (event: string, block: string, at: number, pos: number): AuditShardEvent => ({
      event,
      timestamp: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z"),
      block,
      shard: "s",
      shardIndex: 0,
      pos,
    }) as AuditShardEvent;
    const dispatched = row("SUBAGENT_DISPATCHED", "**Agent Type**: aidlc-quality-agent", now, 0);
    const chat = (event: string, session: string, at: number) => row(event, `**Session**: ${session}`, at, 1);
    const claim = (agentId: string, events: AuditShardEvent[], session: string | null = CHAT) =>
      claimContribution(proj, file, agentId, "aidlc-quality-agent", [dispatched, ...events], now, session);
    expect(claim("a", []).ok).toBe(true);
    // A row from before the write, of another chat, a compaction, or in the write's own second does not let it go.
    expect(claim("b", [chat("SESSION_RESUMED", CHAT, now - 5000)]).ok).toBe(false);
    expect(claim("b", [chat("SESSION_ENDED", OTHER_CHAT, now + 5000)]).ok).toBe(false);
    expect(claim("b", [chat("SESSION_COMPACTED", CHAT, now + 5000)]).ok).toBe(false);
    expect(claim("b", [chat("SESSION_ENDED", CHAT, now)]).ok).toBe(false);
    for (const [i, event] of ["SESSION_ENDED", "SESSION_STARTED", "SESSION_RESUMED"].entries()) {
      expect(claim(`b${i}`, [chat(event, CHAT, now + 5000)]).ok, event).toBe(true);
      // The new writer holds it until a row after its own write.
      expect(claim("z", []).ok, event).toBe(false);
    }
    // A writer whose call named no session is not let go by a chat's row.
    expect(claim("c", [chat("SESSION_ENDED", CHAT, now + 5000)], null).ok).toBe(true);
    expect(claim("d", [chat("SESSION_ENDED", CHAT, now + 5000)]).ok).toBe(false);
  });

  test("only a contribution file in the record counts, through a linked path too", () => {
    const proj = seedDispatchProject();
    const record = seededRecordDir(proj);
    expect(isContributionFile(contributionFile(proj, "aidlc-quality-agent"), record)).toBe(true);
    expect(isContributionFile(join(record, "construction", "u1", "functional-design", "contributions", "a.md"), record)).toBe(true);
    expect(isContributionFile(join(record, "contributions", "a.md"), record)).toBe(false);
    expect(isContributionFile(join(contribDir(proj), "a.txt"), record)).toBe(false);
    expect(isContributionFile(join(contribDir(proj), ".a.md"), record)).toBe(false);
    expect(isContributionFile(join(contribDir(proj), "nested", "a.md"), record)).toBe(false);
    expect(isContributionFile(join(proj, "plugins", "p", "contributions", "a.md"), record)).toBe(false);
    mkdirSync(contribDir(proj), { recursive: true });
    const link = `${proj}-link`;
    symlinkSync(proj, link);
    try {
      const viaLink = join(link, relative(proj, contributionFile(proj, "aidlc-quality-agent")));
      expect(isContributionFile(viaLink, record)).toBe(true);
      expect(canonicalPath(viaLink)).toBe(canonicalPath(contributionFile(proj, "aidlc-quality-agent")));
    } finally {
      unlinkSync(link);
    }
  });
});
