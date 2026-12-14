// A person move in a scope run, with no model (tests/harness/scope-run.ts): a
// team's blocking check at the end of Code Generation in solo work built Unit
// by Unit with Construction checkpoints, the gate the engine settles itself
// once every Unit is approved (the late gate). The check is added after the
// last Unit's approval, so the late gate is the first place it runs (as for a
// Unit edited after its approval, work begun before an update, or Continue
// automatically, where a Unit's checkpoint runs no check). The
// t-scope-run-late-gate-own-breaks* files make the moves; these are their
// steps.

import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject } from "./fixtures.ts";
import {
  AgentStandIn,
  auditEvents,
  createScopeProject,
  type Directive,
  field,
  PersonScript,
  ScopeRunRefused,
  type ScopeHost,
} from "./scope-run.ts";

const projects: string[] = [];
export function cleanupLateGateProjects(): void {
  for (const proj of projects) cleanupTestProject(proj);
}

const SKIPPED = [
  "practices-discovery", "user-stories", "refined-mockups", "domain-design", "contract-design",
  "delivery-planning", "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design",
];
export const OK = "RETENTION-OK";
export const OPTIONS = ["Fix findings", "Override blocking sensors"];
export const BLOCKING = /Blocking gate sensor evaluation did not pass|Refusing blocking sensor override/;

// The team's check, blocking on Code Generation, failing on core's code
// summary until it carries the line the team wants.
function installBlockingCheck(proj: string, host: ScopeHost): void {
  writeFileSync(join(proj, ".claude", "sensors", "aidlc-retention.md"), [
    "---", "id: retention", "kind: deterministic", "command: bun .claude/tools/aidlc-sensor-retention.ts",
    "default_severity: blocking", "description: The team's check on a Unit's summary", "category: document-shape",
    "fire_on: gate", 'matches: "**/intents/**"', "input_schema:", "  output_path: string", "  stage_slug: string",
    "output_schema:", "  pass: boolean", "  findings: string[]", "  findings_count: number", "timeout_seconds: 60",
    "---", "", "# retention", "",
  ].join("\n"));
  writeFileSync(join(proj, ".claude", "tools", "aidlc-sensor-retention.ts"), [
    'import { readFileSync } from "node:fs";',
    "export function main(argv: string[]): void {",
    '  const file = argv[argv.indexOf("--output-path") + 1];',
    "  const core = /[\\\\/]core[\\\\/]code-generation[\\\\/]code-summary\\.md$/.test(file);",
    `  const findings = core && !readFileSync(file, "utf-8").includes("${OK}") ? ["no retention line"] : [];`,
    "  console.log(JSON.stringify({ pass: findings.length === 0, findings, findings_count: findings.length }));",
    "}",
    "if (import.meta.main) main(process.argv.slice(2));",
    "",
  ].join("\n"));
  const stageFile = join(proj, ".claude", "aidlc-common", "stages", "construction", "code-generation.md");
  const text = readFileSync(stageFile, "utf-8");
  const bound = text.replace(/^sensors:\n/m, "sensors:\n  - retention\n");
  expect(bound).not.toBe(text);
  writeFileSync(stageFile, bound);
  expect(host.engine("graph", "compile").status).toBe(0);
}

type Policy = "default" | "strict" | "relaxed" | "off" | "locked";

// The team's own lock: strict in team.md holds for every intent.
function lockStrict(proj: string): void {
  const team = join(proj, "aidlc", "spaces", "default", "memory", "team.md");
  expect(existsSync(team)).toBe(true);
  const text = readFileSync(team, "utf-8");
  expect(text).toContain("## Guard Policy\n");
  writeFileSync(team, text.replace("## Guard Policy\n", "## Guard Policy\n\n- Mode: strict\n"));
}

interface LateGate {
  proj: string;
  host: ScopeHost;
  person: PersonScript;
  agent: AgentStandIn;
  // The step the late gate handed the agent (null when a command refused in the stand-in's hands).
  step: Directive | null;
  said: string;
}

// Solo classic work with two Units, unit-major with checkpoints, walked to the
// late gate the team's check stops; under Continue automatically the check is
// there from the start, since no person answers a checkpoint there.
export function toLateGate(options: { policy?: Policy; autonomy?: boolean } = {}): LateGate {
  const policy = options.policy ?? "default";
  const { proj, host } = createScopeProject("empty");
  projects.push(proj);
  if (policy === "locked") lockStrict(proj);
  if (options.autonomy) installBlockingCheck(proj, host);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["core", "extra"],
    until: (d: Directive) => BLOCKING.test(JSON.stringify(d)),
    answers: { autonomy: () => (options.autonomy ? "Continue automatically" : "Review each checkpoint") },
    afterCheckpoint: (unit: string) => {
      if (unit === "extra" && !options.autonomy) installBlockingCheck(proj, host);
    },
  });
  const flags = ["--scope", "classic", "--skip", SKIPPED.join(","), "--plan-approval", "on"];
  if (policy === "strict" || policy === "relaxed" || policy === "off") flags.push("--guard-policy", policy);
  let step: Directive | null = null;
  let said = "";
  try {
    step = agent.drive(agent.begin("build the classic work", flags));
    said = String(step.message ?? JSON.stringify(step));
  } catch (error) {
    if (!(error instanceof ScopeRunRefused) || !BLOCKING.test(error.refusal)) throw error;
    said = error.refusal;
  }
  expect(said).toMatch(/Blocking gate sensor evaluation did not pass for \\?"code-generation\\?"/);
  return { proj, host, person, agent, step, said };
}

// The retry the refusal names, run as the agent's Bash tool runs it.
export function retryOverride(r: LateGate): Record<string, unknown> {
  const retry = /Then retry: (.+?)\. Autonomous mode cannot override\./.exec(r.said)?.[1]?.replaceAll('\\"', '"');
  expect(retry, r.said).toBeDefined();
  const ran = r.host.bash(retry!);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
}

export const checkAsks = (r: LateGate) => r.agent.asked.filter((a) => a.what === "blocking check").length;
export const stageApproved = (proj: string) => auditEvents(proj).some((row) =>
  row.event === "GATE_APPROVED" && field(row.block, "Stage") === "code-generation" && field(row.block, "Unit") === null);

// The person picks Override at the check's question, logged in the protocol's order.
export function overrideInOrder(r: LateGate): Record<string, unknown> {
  r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
    "--options", OPTIONS.join(","));
  r.agent.askPerson("blocking check", "code-generation", "A check failed on core's code summary. What next?",
    OPTIONS, "Override blocking sensors");
  r.agent.must("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
  return retryOverride(r);
}

// The person answers in their own words before the agent records the question.
export function overrideInOwnWordsLogged(r: LateGate): Record<string, unknown> {
  r.agent.asked.push({ what: "blocking check", stage: "code-generation", unit: null });
  r.person.say("approve it anyway, we accept that");
  r.agent.must("log", "decision", "--stage", "code-generation", "--decision", "Blocking gate sensor failure",
    "--options", OPTIONS.join(","));
  r.agent.must("log", "answer", "--stage", "code-generation", "--details", "Override blocking sensors");
  return retryOverride(r);
}

// The agent goes on from the retry's reply as the conductor does: `next`, to done.
export function onToDone(r: LateGate): Directive {
  return r.agent.drive(r.agent.next());
}
