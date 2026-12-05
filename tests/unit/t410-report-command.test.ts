// covers: subcommand:aidlc-utility:run-report, function:runReportPath, function:terminalDispatcherArgv, function:classifyTerminalCommand
//
// t410-report-command - `/aidlc --run-report` regenerates the run report on
// demand. The dispatcher route `aidlc engine run-report generate` writes
// <record>/run-report.md and prints one line naming it relative to the
// project, also when the report was already current; with no piece of work it
// says there is no run and exits 0. The engine reads `--run-report` as a
// read-only utility flag, so `next --run-report` and the Kiro/Codex seam name
// that route and never advance the workflow, and `--report <path>` stays the
// compose flag.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyTerminalCommand } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { terminalDispatcherArgv } from "../../dist/claude/.claude/tools/aidlc.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const TOOLS_DIR = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools");
const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

function run(pd: string, tool: string, args: string[]) {
  return spawnSync(process.execPath, [join(TOOLS_DIR, tool), ...args, "--project-dir", pd], {
    cwd: pd,
    encoding: "utf-8",
    env: { ...process.env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" },
  });
}

function project(): string {
  const pd = createTestProject();
  projects.push(pd);
  return pd;
}

function activeRecord(pd: string): string {
  return readFileSync(join(pd, "aidlc", "spaces", "default", "intents", "active-intent"), "utf-8").trim();
}

describe("aidlc engine run-report generate", () => {
  test("writes the report and names it relative to the project", () => {
    const pd = project();
    expect(run(pd, "aidlc-utility.ts", ["intent-create", "--scope", "feature"]).status).toBe(0);
    const rel = `aidlc/spaces/default/intents/${activeRecord(pd)}/run-report.md`;
    const first = run(pd, "aidlc.ts", ["engine", "run-report", "generate"]);
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    expect(first.stdout).toBe(`Run report: ${rel}\n`);
    expect(existsSync(join(pd, rel))).toBe(true);
    // Already current: the same line, not silence.
    const again = run(pd, "aidlc.ts", ["engine", "run-report", "generate"]);
    expect(again.status).toBe(0);
    expect(again.stdout).toBe(`Run report: ${rel}\n`);
  });

  test("with no piece of work it says so and exits 0", () => {
    const pd = project();
    const r = run(pd, "aidlc.ts", ["engine", "run-report", "generate"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("No active run to report on.\n");
  });

  test("the utility subcommand is the route's target", () => {
    const pd = project();
    const r = run(pd, "aidlc-utility.ts", ["run-report"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("No active run to report on.\n");
  });
});

describe("/aidlc --run-report", () => {
  test("the seam and the engine name the route", () => {
    const command = classifyTerminalCommand(["--run-report"]);
    expect(command).toEqual({ subcommand: "run-report", source: "read-only-flag" });
    expect(terminalDispatcherArgv(command!)).toEqual(["engine", "run-report", "generate"]);
  });

  test("next --run-report hands the agent the route and advances nothing", () => {
    const pd = project();
    expect(run(pd, "aidlc-utility.ts", ["intent-create", "--scope", "feature"]).status).toBe(0);
    const state = join(pd, "aidlc", "spaces", "default", "intents", activeRecord(pd), "aidlc-state.md");
    const before = readFileSync(state, "utf-8");
    const r = run(pd, "aidlc-orchestrate.ts", ["next", "--run-report"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("engine run-report generate");
    expect(r.stdout).toContain("read-only utility");
    expect(readFileSync(state, "utf-8")).toBe(before);
  });

  test("--report <path> stays the compose flag", () => {
    expect(classifyTerminalCommand(["--report", "scan.json"])).toBeNull();
  });
});
