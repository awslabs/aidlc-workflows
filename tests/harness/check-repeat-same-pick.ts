// A person move in a scope run, with no model (tests/harness/scope-run.ts):
// classic solo work with two Units built Unit by Unit, a team's blocking checks
// on Code Generation failing at the first Unit, the person's move there (the
// one ask that offers the work's switch, or the plain question, then the pick)
// and at the later Unit (the same words again, or an Override). The
// t-scope-run-check-repeat-same-pick* files make the moves; these are their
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
export function cleanupCheckRepeatProjects(): void {
  for (const proj of projects) cleanupTestProject(proj);
}

const SKIPPED = [
  "practices-discovery", "user-stories", "refined-mockups", "domain-design", "contract-design",
  "delivery-planning", "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design",
];
export const SWITCH = "Switch all checks off for this work";
export const OVERRIDE = "Override blocking sensors";
export const FIX = "Fix findings";
const DECISION = "Blocking gate sensor failure";
export const WORDS = "switch that check off for this work";
const OK = "RETENTION-OK";
const BLOCKING = /Blocking gate sensor evaluation did not pass|Refusing blocking sensor override/;

// A blocking check on Code Generation, failing on the code summary of each Unit in `failOn`.
function installCheck(proj: string, id: string, failOn: string[]): void {
  writeFileSync(join(proj, ".claude", "sensors", `aidlc-${id}.md`), [
    "---", `id: ${id}`, "kind: deterministic", `command: bun .claude/tools/aidlc-sensor-${id}.ts`,
    "default_severity: blocking", "description: A team check on a Unit's summary", "category: document-shape",
    "fire_on: gate", 'matches: "**/intents/**"', "input_schema:", "  output_path: string", "  stage_slug: string",
    "output_schema:", "  pass: boolean", "  findings: string[]", "  findings_count: number", "timeout_seconds: 60",
    "---", "", `# ${id}`, "",
  ].join("\n"));
  writeFileSync(join(proj, ".claude", "tools", `aidlc-sensor-${id}.ts`), [
    'import { readFileSync } from "node:fs";',
    "export function main(argv: string[]): void {",
    '  const out = argv[argv.indexOf("--output-path") + 1];',
    `  const hit = /[\\\\/](${failOn.join("|")})[\\\\/]code-generation[\\\\/]code-summary\\.md$/.test(out);`,
    `  const findings = hit && !readFileSync(out, "utf-8").includes("${OK}-${id}") ? ["no ${id} line"] : [];`,
    "  console.log(JSON.stringify({ pass: findings.length === 0, findings, findings_count: findings.length }));",
    "}",
    "if (import.meta.main) main(process.argv.slice(2));",
    "",
  ].join("\n"));
  const stageFile = join(proj, ".claude", "aidlc-common", "stages", "construction", "code-generation.md");
  const text = readFileSync(stageFile, "utf-8");
  const bound = text.replace(/^sensors:\n/m, `sensors:\n  - ${id}\n`);
  expect(bound).not.toBe(text);
  writeFileSync(stageFile, bound);
}

// The first Unit's move: the one ask (the work's switch offered beside the check's
// two choices) or the plain question, then the pick. `undo`: after an Override the
// agent fixes the file and verifies again, so the Unit passes as it is approved.
type First = { offerSwitch: boolean; pick: typeof OVERRIDE | typeof FIX; undo?: boolean };

export function walk(options: {
  units?: string[];
  checks: Array<{ id: string; failOn: string[] }>;
  first: First;
  // At the later Unit: the person says the same words again, and the agent takes
  // what the refusal names (the same pick), or, with no such line, picks the Override.
  later?: "same words" | "override";
}) {
  const units = options.units ?? ["core", "extra"];
  const { proj, host } = createScopeProject("empty");
  projects.push(proj);
  for (const check of options.checks) installCheck(proj, check.id, check.failOn);
  expect(host.engine("graph", "compile").status).toBe(0);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, {
    units,
    until: (d: Directive) => BLOCKING.test(JSON.stringify(d)),
    answers: { autonomy: () => "Review each checkpoint" },
  });
  let d = agent.begin("build the classic work", [
    "--scope", "classic", "--skip", SKIPPED.join(","), "--plan-approval", "on",
  ]);
  const refusals: Array<{ unit: string; said: string }> = [];
  for (let round = 0; round < 6; round++) {
    let said: string;
    try {
      d = agent.drive(d);
      if (!BLOCKING.test(JSON.stringify(d))) break;
      said = String(d.message ?? JSON.stringify(d));
    } catch (error) {
      if (!(error instanceof ScopeRunRefused) || !BLOCKING.test(error.refusal)) throw error;
      said = error.refusal;
    }
    said = said.replaceAll('\\"', '"');
    const unit = /for unit "([^"]+)"/.exec(said)?.[1] ?? "";
    refusals.push({ unit, said });
    const isFirst = refusals.length === 1;
    const offered = [FIX, OVERRIDE, ...(isFirst && options.first.offerSwitch ? [SWITCH] : [])];
    agent.must("log", "decision", "--stage", "code-generation", "--unit", unit, "--decision", DECISION, "--options", offered.join(","));
    const retry = /Then retry: (.+?)\. Autonomous mode cannot override\./.exec(said)?.[1];
    if (isFirst) {
      agent.askPerson("blocking check", "code-generation", "A check failed. What next?", offered, options.first.pick);
      agent.must("log", "answer", "--stage", "code-generation", "--unit", unit, "--details", options.first.pick);
      if (options.first.pick === FIX) {
        const rel = /@([^:;"]+?code-summary\.md): reported findings/.exec(said)?.[1] ?? "";
        host.write(rel, `${readFileSync(join(proj, rel), "utf-8")}\n${options.checks.map((c) => `${OK}-${c.id}`).join("\n")}\n`);
      } else {
        expect(host.bash(retry!).status).toBe(0);
        if (options.first.undo) {
          const rel = /@([^:;"]+?code-summary\.md): reported findings/.exec(said)?.[1] ?? "";
          host.write(rel, `${readFileSync(join(proj, rel), "utf-8")}\n${options.checks.map((c) => `${OK}-${c.id}`).join("\n")}\n`);
          expect(host.bash(retry!.replace(/ --override-blocking-sensors --user-input "[^"]*"/, "")).status).toBe(0);
        }
      }
    } else if (options.later === "same words") {
      agent.askPerson("blocking check", "code-generation", "A check failed. What next?", offered, WORDS);
      const answer = /run `([^`]*log(\.ts)? answer[^`]*--details "Override blocking sensors"[^`]*)`/.exec(said)?.[1];
      expect(answer, said).toBeDefined();
      expect(host.bash(answer!.replaceAll("'<id>'", agent.latestMessageId())).status).toBe(0);
      expect(host.bash(retry!).status).toBe(0);
    } else {
      agent.askPerson("blocking check", "code-generation", "A check failed. What next?", offered, OVERRIDE);
      agent.must("log", "answer", "--stage", "code-generation", "--unit", unit, "--details", OVERRIDE);
      expect(host.bash(retry!).status).toBe(0);
    }
    d = agent.next();
  }
  const rows = auditEvents(proj);
  const verified = (unit: string) => rows.filter((row) =>
    row.event === "CHECKPOINT_VERIFICATION_RECORDED" && field(row.block, "Unit") === unit && field(row.block, "Verified") === "true").at(-1);
  const switched = rows.some((row) => row.event === "CEREMONY_SET" && field(row.block, "Key") === "sensors");
  const asked = agent.asked.filter((a) => a.what === "blocking check").length;
  const questions = rows.filter((row) => row.event === "DECISION_RECORDED" && field(row.block, "Decision") === DECISION);
  return { d, refusals, rows, verified, switched, asked, questions };
}

// The quoted lines the refusal hands the agent to say.
export const quoted = (said: string): string[] => [...said.matchAll(/"((?:You overrode|Same as for)[^"]*)"/g)].map((x) => x[1]);
export const SAME_PICK = /a request to switch this check off again is that same pick/;
