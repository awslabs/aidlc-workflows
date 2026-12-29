// A person move in a scope run, with no model (tests/harness/scope-run.ts): in
// classic solo work built Unit by Unit, a team's blocking check fails and the
// person answers its question by switching the checks off for the work. The
// t-scope-run-sensors-off-answers-check* files make the moves; these are their
// steps.

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject } from "./fixtures.ts";
import {
  AgentStandIn, auditEvents, createScopeProject, type Directive, field, PersonScript,
  ScopeRunRefused,
} from "./scope-run.ts";

const projects: string[] = [];
export function cleanupSensorsOffProjects(): void {
  for (const proj of projects) cleanupTestProject(proj);
}

export const SKIPPED = [
  "practices-discovery", "user-stories", "refined-mockups", "domain-design", "contract-design",
  "delivery-planning", "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design",
];
export const SWITCH = "Switch all checks off for this work";
export const WORDS = "switch the checks off for this work and carry on";
const DECISION = "Blocking gate sensor failure";
const BLOCKING = /Blocking gate sensor evaluation did not pass|Refusing blocking sensor override/;

// The team's blocking check, failing on core's output of `stage` (its file `file`).
function installCheck(proj: string, stage: string, file: string): void {
  writeFileSync(join(proj, ".claude", "sensors", "aidlc-retention.md"), [
    "---", "id: retention", "kind: deterministic", "command: bun .claude/tools/aidlc-sensor-retention.ts",
    "default_severity: blocking", "description: The team's check on a Unit's document", "category: document-shape",
    "fire_on: gate", 'matches: "**/intents/**"', "input_schema:", "  output_path: string", "  stage_slug: string",
    "output_schema:", "  pass: boolean", "  findings: string[]", "  findings_count: number", "timeout_seconds: 60",
    "---", "", "# retention", "",
  ].join("\n"));
  writeFileSync(join(proj, ".claude", "tools", "aidlc-sensor-retention.ts"), [
    "export function main(argv: string[]): void {",
    '  const out = argv[argv.indexOf("--output-path") + 1];',
    `  const core = /[\\\\/]core[\\\\/]${stage}[\\\\/]${file.replace(".", "\\.")}$/.test(out);`,
    '  const findings = core ? ["no retention line"] : [];',
    "  console.log(JSON.stringify({ pass: findings.length === 0, findings, findings_count: findings.length }));",
    "}",
    "if (import.meta.main) main(process.argv.slice(2));",
    "",
  ].join("\n"));
  const stageFile = join(proj, ".claude", "aidlc-common", "stages", "construction", `${stage}.md`);
  const text = readFileSync(stageFile, "utf-8");
  const bound = text.replace(/^sensors:\n/m, "sensors:\n  - retention\n");
  expect(bound).not.toBe(text);
  writeFileSync(stageFile, bound);
}

type SwitchStep = { message: string; outputs: string[]; ranNext: boolean };

// Drive to the first blocking check, put its question to the person, who
// answers by switching the checks off, and follow the switch's step as the
// agent does: each command it names in order (their message for '<id>'), then
// `next` when the step goes on. `beforeAnswer` runs after the question is
// asked (a question logged after it); `again` runs the switch a second time
// instead of `next`.
export function walk(options: {
  stage?: string;
  file?: string;
  skipped?: string[];
  flags?: string[];
  late?: boolean;
  beforeAnswer?: (agent: AgentStandIn, stop: { slug: string; unit: string | null }) => void;
  again?: boolean;
  setterMessage?: string;
  finish?: boolean;
}) {
  const stage = options.stage ?? "code-generation";
  const file = options.file ?? "code-summary.md";
  const { proj, host } = createScopeProject("empty");
  projects.push(proj);
  if (!options.late) installCheck(proj, stage, file);
  expect(host.engine("graph", "compile").status).toBe(0);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["core", "extra"],
    until: (d: Directive) => BLOCKING.test(JSON.stringify(d)),
    answers: { autonomy: () => "Review each checkpoint" },
    // At the stage gate after the last Unit: the check goes in once every Unit's checkpoint is behind.
    afterCheckpoint: (unit) => {
      if (options.late && unit === "extra") {
        installCheck(proj, stage, file);
        expect(host.engine("graph", "compile").status).toBe(0);
      }
    },
  });
  let d = agent.begin("build the classic work", [
    "--scope", "classic", "--skip", (options.skipped ?? SKIPPED).join(","), "--plan-approval", "on", ...(options.flags ?? []),
  ]);
  let said = "";
  try {
    d = agent.drive(d);
    said = String(d.message ?? JSON.stringify(d));
  } catch (error) {
    if (!(error instanceof ScopeRunRefused) || !BLOCKING.test(error.refusal)) throw error;
    said = error.refusal;
  }
  expect(said, "the walk met the team's check").toMatch(BLOCKING);
  const m = /did not pass for \\?"([^"\\]+)\\?"(?: for unit \\?"([^"\\]+)\\?")?/.exec(said);
  const stop = { slug: m?.[1] ?? "", unit: m?.[2] ?? null };
  agent.must("log", "decision", "--stage", stop.slug, ...(stop.unit ? ["--unit", stop.unit] : []), "--decision", DECISION,
    "--options", "Fix findings,Override blocking sensors");
  options.beforeAnswer?.(agent, stop);
  agent.askPerson("blocking check", stop.slug, "A check failed. What next?", ["Fix findings", "Override blocking sensors"], WORDS);
  const id = options.setterMessage ?? agent.latestMessageId();
  const follow = (step: Directive): SwitchStep => {
    const message = String(step.message ?? "");
    const commands = [...message.matchAll(/`([^`]+)`/g)].map((x) => x[1])
      .filter((command) => !/orchestrate(\.ts)? next\b/.test(command));
    const outputs: string[] = [];
    for (const command of commands) {
      const ran = host.bash(command.replaceAll("'<id>'", id).replaceAll("<id>", id));
      outputs.push(`${ran.stdout}${ran.stderr}`);
      if (ran.status !== 0) return { message, outputs, ranNext: false };
    }
    return { message, outputs, ranNext: !/\bstop\.?$/.test(message.trim()) && /run `[^`]*next`/.test(message) };
  };
  const first = follow(agent.next("--sensors", "off"));
  const second = options.again ? follow(agent.next("--sensors", "off")) : null;
  if (options.finish !== false) {
    try {
      d = agent.drive(agent.next());
    } catch (error) {
      if (!(error instanceof ScopeRunRefused)) throw error;
      d = { kind: "refused", message: error.refusal };
    }
  }
  const rows = auditEvents(proj);
  const checkQuestion = rows.filter((row) => row.event === "DECISION_RECORDED" && field(row.block, "Decision") === DECISION);
  const answers = rows.filter((row) => row.event === "QUESTION_ANSWERED" && field(row.block, "Details") === SWITCH);
  return { proj, host, agent, d, stop, first, second, rows, checkQuestion, answers, id };
}

export const sensorsLines = (outputs: string[]): number =>
  outputs.join("\n").split("\n").filter((line) => /Sensors changed:/.test(line)).length;
