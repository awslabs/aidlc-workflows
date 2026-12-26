// covers: subcommand:aidlc-orchestrate:report, function:reviewArtifactFingerprint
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
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  auditBlockField,
  reviewArtifactFingerprint,
  resolveStage,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { subagentEvidence } from "../../dist/claude/.claude/tools/aidlc-subagent-evidence.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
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
  appendAuditEvent(proj, "STAGE_STARTED", "2026-07-17T00:00:00Z", { Stage: "practices-discovery" });
  recordPracticesLead(proj, "2026-07-17T00:00:01Z");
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

function recordPracticesLead(proj: string, timestamp: string): void {
  const fields = {
    Stage: "practices-discovery",
    "Agent Type": "aidlc-pipeline-deploy-agent",
    "Lead Dispatch": timestamp,
  };
  appendAuditEvent(proj, "SUBAGENT_DISPATCHED", timestamp, fields);
  appendAuditEvent(proj, "SUBAGENT_COMPLETED", timestamp, { ...fields, "Lead Changed Work": "yes" });
}

function recordReview(proj: string, unit?: string, graphPath?: string, at?: string): void {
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
    at ?? "2026-07-19T00:00:00.000Z",
    {
      ...identity,
      "Artifact Fingerprint": fingerprint,
    },
  );
  appendAuditEvent(
    proj,
    "REVIEW_COMPLETED",
    at ?? "2026-07-19T00:00:01.000Z",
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

const LEAD_STAGE = "user-stories";
const LEAD = "aidlc-product-agent";
const LEAD_SESSION = "01111000-2222-7333-8444-555556666666";

function leadProject() {
  const p = seedProject("[-]");
  seedAidlcMemory(p);
  writeFileSync(seededStateFile(p), inceptionState("[-]").replace("**Status**: In Progress", "**Status**: Running"));
  const graph = graphVariant(p, (node) => {
    node.mode = "subagent";
    node.lead_agent = LEAD;
    node.support_agents = [];
  });
  appendAuditEvent(p, "STAGE_STARTED", new Date(Date.now() - 60_000).toISOString(), { Stage: LEAD_STAGE });
  return { p, env: { AIDLC_STAGE_GRAPH: graph, CLAUDE_CODE_SESSION_ID: LEAD_SESSION } };
}

function leadTool(fixture: ReturnType<typeof leadProject>, args: string[], payload?: object, extra: NodeJS.ProcessEnv = {}) {
  const { p, env } = fixture;
  return spawnSync(BUN, args, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: p,
    env: { ...process.env, ...env, AIDLC_PROJECT_DIR: p, ...extra },
    ...(payload ? { input: JSON.stringify({ session_id: LEAD_SESSION, ...payload }) } : {}),
  });
}

function leadHook(fixture: ReturnType<typeof leadProject>, event: string, extra?: NodeJS.ProcessEnv) {
  const ran = leadTool(fixture, [join(AIDLC_SRC, "hooks", "aidlc-log-subagent.ts")], {
    hook_event_name: event, agent_type: LEAD,
  }, extra);
  expect(ran.status, ran.stderr).toBe(0);
}

function leadReply(fixture: ReturnType<typeof leadProject>, prompt: string): string {
  const ran = leadTool(fixture, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    hook_event_name: "UserPromptSubmit", prompt,
  }, { AIDLC_UNATTENDED: "0", AIDLC_SKIP_HUMAN_PRESENCE_GUARD: undefined, AIDLC_SESSION_OVERRIDE_SOURCE: undefined });
  expect(ran.status, ran.stderr).toBe(0);
  const block = auditText(fixture.p).split("\n---\n").findLast((entry) => entry.includes("**Event**: HUMAN_TURN"));
  const id = auditBlockField(block ?? "", "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}

function leadGate(fixture: ReturnType<typeof leadProject>) {
  return runReport(fixture.p, ["--stage", LEAD_STAGE, "--result", "awaiting-approval"], fixture.env);
}

describe("t236 subagent lead evidence", () => {
  test("a subagent stage with no supports requires proof, and a lead that changed source passes", () => {
    const fixture = leadProject();
    recordReview(fixture.p, undefined, undefined, new Date().toISOString());
    const missing = leadGate(fixture);
    expect(missing.kind).toBe("error");
    expect(missing.message).toContain("Dispatch that agent");
    expect(missing.message).toContain("log fallback");
    leadHook(fixture, "SubagentStart");
    writeFileSync(join(fixture.p, "work.ts"), "export const done = true;\n");
    leadHook(fixture, "SubagentStop");
    expect(auditText(fixture.p)).toContain("**Lead Changed Work**: yes");
    const opened = leadGate(fixture);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
  });

  test("no change fails, but an unavailable comparison is accepted", () => {
    const fixture = leadProject();
    recordReview(fixture.p, undefined, undefined, new Date().toISOString());
    leadHook(fixture, "SubagentStart");
    leadHook(fixture, "SubagentStop");
    expect(auditText(fixture.p)).toContain("**Lead Changed Work**: no");
    expect(leadGate(fixture).kind).toBe("error");
    leadHook(fixture, "SubagentStart");
    leadHook(fixture, "SubagentStop", { AIDLC_TEST_SOURCE_MAX_ENTRIES: "1" });
    expect(auditText(fixture.p)).toContain("**Lead Changed Work**: unknown");
    const opened = leadGate(fixture);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
  });

  test("fallback requires a fresh proven choice, loads context, and is disclosed once", () => {
    const fixture = leadProject();
    const { p } = fixture;
    recordReview(p, undefined, undefined, new Date().toISOString());
    const team = "aidlc/spaces/default/knowledge/aidlc-shared/team-notes.md";
    mkdirSync(dirname(join(p, team)), { recursive: true });
    writeFileSync(join(p, team), "# Team knowledge\n");
    const fallback = (args: string[], env?: NodeJS.ProcessEnv) => leadTool(fixture, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine",
      "log", "fallback", "--stage", LEAD_STAGE, "--reason", "the lead could not start.", ...args], undefined, env);
    const stale = leadReply(fixture, "I am here");
    leadHook(fixture, "SubagentStart");
    leadHook(fixture, "SubagentStartFailed");
    expect(fallback([]).status).not.toBe(0);
    expect(fallback(["--message", "invented"]).status).not.toBe(0);
    expect(fallback(["--message", stale]).status).not.toBe(0);
    const message = leadReply(fixture, "Run the stage in this chat");
    expect(fallback(["--message", message], { AIDLC_UNATTENDED: "1" }).stderr).toContain("Leave the stage unfinished");
    expect(eventCount(auditText(p), "MODE_FALLBACK")).toBe(0);
    const recorded = fallback(["--message", message]);
    expect(recorded.status, recorded.stderr).toBe(0);
    const result = JSON.parse(recorded.stdout.trim().split("\n").at(-1) ?? "") as { lead_persona: string; inline_context_paths: string[] };
    expect(result.lead_persona).toContain(`${LEAD}.md`);
    expect(result.inline_context_paths[0]).toBe(result.lead_persona);
    expect(result.inline_context_paths).toContain(team);
    expect(fallback(["--message", message]).status).toBe(0);
    expect(eventCount(auditText(p), "MODE_FALLBACK")).toBe(1);
    const opened = leadGate(fixture);
    expect(opened.kind, JSON.stringify(opened)).toBe("print");
    expect(opened.change_notices).toEqual(["User Stories was done in this chat, not by the product agent: the lead could not start."]);
  });

  test("an isolated receipt never satisfies the main run, and a new attempt needs new evidence", () => {
    const { p } = leadProject();
    const stage = { slug: LEAD_STAGE, name: "User Stories", lead_agent: LEAD, mode: "subagent" };
    const isolated = { Stage: LEAD_STAGE, Workflow: `single-stage:${LEAD_STAGE}` };
    const at = (offset: number) => new Date(Date.now() - offset * 1000).toISOString();
    appendAuditEvent(p, "STAGE_STARTED", at(50), isolated);
    const dispatch = { ...isolated, "Agent Type": LEAD, "Lead Dispatch": "single-lead" };
    appendAuditEvent(p, "SUBAGENT_DISPATCHED", at(40), dispatch);
    appendAuditEvent(p, "SUBAGENT_COMPLETED", at(30), { ...dispatch, "Lead Changed Work": "unknown" });
    expect(subagentEvidence(p, stage, true).proof).toBe(true);
    expect(subagentEvidence(p, stage).proof).toBe(false);
    appendAuditEvent(p, "STAGE_STARTED", at(20), isolated);
    expect(subagentEvidence(p, stage, true).proof).toBe(false);
  });
});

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
    recordPracticesLead(proj, "2026-07-17T14:01:01Z");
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
    recordPracticesLead(proj, "2026-07-17T14:07:00Z");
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
    recordPracticesLead(proj, "2026-07-17T14:01:01Z");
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
    recordPracticesLead(proj, "2026-07-17T14:01:01Z");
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
    recordPracticesLead(proj, "2026-07-17T14:01:01Z");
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
});
