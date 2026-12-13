// A person move in a scope run, with no model (tests/harness/scope-run.ts): a
// team's blocking gate check on Code Generation in solo work built Unit by Unit
// (classic, unit-major with Construction checkpoints), driven to the end, the
// person's pick taken at each blocking check. The
// t-scope-run-checkpoint-blocking-checks* files make the moves; these are their
// steps.

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject } from "./fixtures.ts";
import {
  AgentStandIn, auditEvents, createScopeProject, type Directive, field, PersonScript,
  ScopeRunRefused, type ScopeHost,
} from "./scope-run.ts";

const projects: string[] = [];
export function cleanupCheckpointCheckProjects(): void {
  for (const proj of projects) cleanupTestProject(proj);
}

const SKIPPED = [
  "practices-discovery", "user-stories", "refined-mockups", "domain-design", "contract-design",
  "delivery-planning", "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design",
];
const OK = "RETENTION-OK";

// The team's check on Code Generation (blocking unless said), failing on the code summary
// of each Unit named (core by default) until it carries the line the team wants.
function installBlockingCheck(proj: string, failOn: string[] = ["core"], severity = "blocking"): void {
  writeFileSync(join(proj, ".claude", "sensors", "aidlc-retention.md"), [
    "---", "id: retention", "kind: deterministic", "command: bun .claude/tools/aidlc-sensor-retention.ts",
    `default_severity: ${severity}`, "description: The team's check on a Unit's summary", "category: document-shape",
    "fire_on: gate", 'matches: "**/intents/**"', "input_schema:", "  output_path: string", "  stage_slug: string",
    "output_schema:", "  pass: boolean", "  findings: string[]", "  findings_count: number", "timeout_seconds: 60",
    "---", "", "# retention", "",
  ].join("\n"));
  writeFileSync(join(proj, ".claude", "tools", "aidlc-sensor-retention.ts"), [
    'import { readFileSync } from "node:fs";',
    "export function main(argv: string[]): void {",
    '  const file = argv[argv.indexOf("--output-path") + 1];',
    `  const core = /[\\\\/](${failOn.join("|")})[\\\\/]code-generation[\\\\/]code-summary\\.md$/.test(file);`,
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
}

type Stop = { where: string; slug: string; unit: string | null; said: string };
const BLOCKING = /Blocking gate sensor evaluation did not pass|Refusing blocking sensor override/;

// Drive to the end, taking the person's pick at each blocking check: the stop
// is a refusal at a Unit's checkpoint, or the late gate's error.
export const SWITCH_OFF = "Switch all checks off for this work";

export function run(options: {
  move: "Fix findings" | "Override blocking sensors" | typeof SWITCH_OFF;
  failOn?: string[];
  // The check's question also offers the work's switch, as the sensors module asks
  // when the person named one check to switch off.
  offerSwitch?: boolean;
  severity?: "blocking" | "advisory";
  // What each Unit's checkpoint question was said beside (check_findings on its ask).
  findings?: Map<string, string[]>;
  flags?: string[];
  // Stage by stage, with the walking skeleton on (its checkpoint still asks the person).
  stageMajorSkeleton?: boolean;
  autonomy?: "Continue automatically" | "Review each checkpoint";
  beforeCore?: (host: ScopeHost, agent: AgentStandIn) => void;
}) {
  const { proj, host } = createScopeProject("empty");
  projects.push(proj);
  installBlockingCheck(proj, options.failOn, options.severity);
  if (options.findings) {
    const engine = host.engine.bind(host);
    host.engine = (...args: string[]) => {
      const ran = engine(...args);
      const unit = args[args.indexOf("--unit") + 1];
      if (args[0] === "bolt" && args.includes("ask") && ran.status === 0) {
        const said = (JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as { check_findings?: string }).check_findings;
        options.findings?.set(unit, [...(options.findings.get(unit) ?? []), ...(said === undefined ? [] : [said])]);
      }
      return ran;
    };
  }
  if (options.stageMajorSkeleton) {
    // The team's practice says skeleton on: the stance the agent reports.
    const engine = host.engine.bind(host);
    host.engine = (...args: string[]) =>
      engine(...args.map((arg, i) => (args[i - 1] === "--skeleton-stance" ? "on" : arg)));
  }
  expect(host.engine("graph", "compile").status).toBe(0);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units: ["core", "extra"],
    until: (d: Directive) => BLOCKING.test(JSON.stringify(d)),
    answers: { autonomy: () => options.autonomy ?? "Review each checkpoint" },
    // The person asks for stage by stage once the Units are approved, in that message.
    afterApproval: (stage, self) => {
      if (options.stageMajorSkeleton && stage === "units-generation") {
        self.must("state", "set-construction-iteration", "stage-major", "--message", self.latestMessageId());
      }
      return undefined;
    },
  });
  const stops: Stop[] = [];
  let d = agent.begin("build the classic work", [
    "--scope", "classic", "--skip", SKIPPED.join(","), "--plan-approval", "on", ...(options.flags ?? []),
  ]);
  for (let round = 0; round < 8; round++) {
    let said: string;
    try {
      d = agent.drive(d);
      if (!BLOCKING.test(JSON.stringify(d))) break;
      said = String(d.message ?? JSON.stringify(d));
    } catch (error) {
      if (!(error instanceof ScopeRunRefused) || !BLOCKING.test(error.refusal)) throw error;
      said = error.refusal;
    }
    const m = /did not pass for \\?"([^"\\]+)\\?"(?: for unit \\?"([^"\\]+)\\?")?/.exec(said);
    const stop: Stop = { where: m?.[2] ? `checkpoint ${m[2]}` : `late gate ${m?.[1]}`, slug: m?.[1] ?? "", unit: m?.[2] ?? null, said };
    stops.push(stop);
    if (/Refusing blocking sensor override/.test(said)) break;
    const unitArgs = stop.unit ? ["--unit", stop.unit] : [];
    const offered = ["Fix findings", "Override blocking sensors", ...(options.offerSwitch ? [SWITCH_OFF] : [])];
    agent.must("log", "decision", "--stage", stop.slug, ...unitArgs, "--decision", "Blocking gate sensor failure",
      "--options", offered.join(","));
    agent.askPerson("blocking check", stop.slug, "A check failed on a code summary. What next?", offered, options.move);
    agent.must("log", "answer", "--stage", stop.slug, ...unitArgs, "--details", options.move);
    if (options.move === SWITCH_OFF) {
      // The switch is recorded with the message the person picked it in, as `next --sensors off` asks.
      const step = agent.next("--sensors", "off");
      const command = /Run `(.+? --message) '<id>'`/.exec(String(step.message ?? ""))?.[1];
      expect(command, JSON.stringify(step)).toBeDefined();
      expect(host.bash(`${command} ${agent.latestMessageId()}`).status).toBe(0);
      d = agent.next();
      continue;
    }
    if (options.move === "Fix findings") {
      const files = [...new Set([...said.matchAll(/@([^:;"\\]+?\.md): reported findings/g)].map((x) => x[1]))];
      for (const rel of files) host.write(rel, `${readFileSync(join(proj, rel), "utf-8")}\n${OK}\n`);
    } else {
      const retry = /Then retry: (.+?)\. Autonomous mode cannot override\./.exec(said)?.[1]?.replaceAll('\\"', '"');
      expect(retry, said).toBeDefined();
      const ran = host.bash(retry!);
      // A refused override comes back as the report's error step, or the verify's failure.
      if (ran.status !== 0 || /Refusing blocking sensor override/.test(`${ran.stdout}${ran.stderr}`)) {
        stops.push({ where: "override refused", slug: stop.slug, unit: stop.unit, said: `${ran.stdout}${ran.stderr}` });
        break;
      }
    }
    d = agent.next();
  }
  const rows = auditEvents(proj);
  const approvals = (unit: string) => rows.filter((r) =>
    r.event === "GATE_APPROVED" && field(r.block, "Checkpoint") === "construction-unit" && field(r.block, "Unit") === unit).length;
  const checkAsked = agent.asked.filter((a) => a.what === "blocking check").length;
  return { proj, host, agent, d, stops, rows, approvals, checkAsked };
}
