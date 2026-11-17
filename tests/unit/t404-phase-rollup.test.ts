// covers: function:phaseUsageAuditFields, subcommand:aidlc-state:advance
//
// t404 - phase usage on the audit trail. STAGE_COMPLETED carries the Phase of
// the stage it completes, and phaseUsageAuditFields sums every stage bucket
// whose slug belongs to a phase (the rollup PHASE_COMPLETED carries).
//
// Mechanism: in-process import of the shipped aidlc-usage.ts over a fixture
// project with a hand-written ledger; the Phase field is read from the audit
// written by a real `aidlc-state.ts advance` spawned against a created intent.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  intentUsageKey,
  ledgerPath,
  phaseUsageAuditFields,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import {
  auditBlockField,
  loadStageGraph,
  readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const TOOLS_DIR = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools");
const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

function bucket(input: number) {
  return {
    totals: {
      tokens: { input, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 },
      usd: 0,
      credits: 0,
    },
    byModel: {},
    byAgent: {},
    subAgents: {},
  };
}

describe("t404 - phase rollup", () => {
  test("phase fields sum the phase's stages", () => {
    const pd = createTestProject();
    projects.push(pd);
    const graph = loadStageGraph();
    const phase = graph[0].phase;
    const inPhase = graph.filter((s) => s.phase === phase).slice(0, 2);
    const other = graph.find((s) => s.phase !== phase)!;
    expect(inPhase.length).toBe(2);
    const empty = bucket(0);
    mkdirSync(dirname(ledgerPath(pd)), { recursive: true });
    writeFileSync(
      ledgerPath(pd),
      JSON.stringify({
        schemaVersion: 4,
        workflows: {
          [intentUsageKey(pd)]: {
            totals: empty.totals,
            byModel: {},
            byAgent: {},
            byStage: {
              [`${inPhase[0].slug}#1`]: bucket(100),
              [`${inPhase[1].slug}#1`]: bucket(50),
              [`${other.slug}#1`]: bucket(7),
            },
          },
        },
      }),
    );
    expect(phaseUsageAuditFields(pd, phase)["Tokens In"]).toBe("150");
    expect(phaseUsageAuditFields(pd, "no-such-phase")).toEqual({});
  });

  test("STAGE_COMPLETED carries Phase", () => {
    const pd = createTestProject();
    projects.push(pd);
    const run = (tool: string, args: string[]) =>
      spawnSync(process.execPath, [join(TOOLS_DIR, tool), ...args, "--project-dir", pd], {
        cwd: pd,
        encoding: "utf-8",
        env: { ...process.env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" },
      });
    expect(run("aidlc-utility.ts", ["intent-create", "--scope", "feature"]).status).toBe(0);
    // intent-capture needs a recorded READY review before it can advance.
    const stage = "intent-capture";
    const reviewer = "aidlc-product-lead-agent";
    const args = ["review", "--stage", stage, "--reviewer", reviewer, "--iteration", "1"];
    const intentsDir = join(pd, "aidlc", "spaces", "default", "intents");
    const rec = require("node:fs").readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
    const dir = join(intentsDir, rec, "ideation", stage);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "intent-statement.md"),
      "# intent-statement.md\n",
    );
    expect(run("aidlc-log.ts", args).status).toBe(0);
    writeFileSync(
      join(dir, "intent-statement.md"),
      "# intent-statement.md\n\n## Review\n\n**Verdict:** READY\n" +
        `**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`,
    );
    expect(run("aidlc-log.ts", [...args, "--verdict", "READY"]).status).toBe(0);
    expect(run("aidlc-state.ts", ["advance", stage]).status).toBe(0);

    const completed = readAuditShardEvents(pd).find(
      (r) => r.event === "STAGE_COMPLETED" && auditBlockField(r.block, "Stage") === stage,
    );
    const expected = loadStageGraph().find((s) => s.slug === stage)!.phase;
    expect(auditBlockField(completed!.block, "Phase")).toBe(expected);
  });
});
