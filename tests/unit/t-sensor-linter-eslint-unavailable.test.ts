// covers: tool:aidlc-sensor-linter

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  cleanupTestProject, createTestProject, seedAidlcMemory, seedBoltDag, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { envWithoutCommandOnPath } from "../harness/test-command-paths.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { artifactFilename, readAllAuditShards } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const TOOLS_DIR = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const SHIPPED_SENSORS = join(REPO_ROOT, "dist", "claude", ".claude", "sensors");
const LINTER = join(TOOLS_DIR, "aidlc-sensor-linter.ts");
const DISPATCHER = join(TOOLS_DIR, "aidlc-sensor.ts");
const TIMEOUT_MS = NATIVE_FIXTURE_SETUP_TIMEOUT_MS;
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function project(opts: { config: boolean; ownEslint?: boolean }): { proj: string; file: string } {
  const proj = mkdtempSync(join(tmpdir(), "aidlc-linter-no-eslint-"));
  tempDirs.push(proj);
  writeFileSync(join(proj, "package.json"), '{"name":"fixture","private":true}\n');
  if (opts.config) {
    writeFileSync(join(proj, "eslint.config.mjs"), 'export default [{ rules: { "no-var": "error" } }];\n');
  }
  if (opts.ownEslint) {
    symlinkSync(join(REPO_ROOT, "node_modules"), join(proj, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  }
  const file = join(proj, "sample.js");
  writeFileSync(file, "var total = 1;\nconsole.log(total);\n");
  return { proj, file };
}

function noBunxEnv(): NodeJS.ProcessEnv {
  const env = envWithoutCommandOnPath("bunx");
  delete env.NODE_PATH;
  return env;
}

function runLinter(file: string, cwd: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [LINTER, "--stage", "code-generation", "--file-path", file], {
    cwd,
    encoding: "utf-8",
    env,
    timeout: TIMEOUT_MS,
  });
}

function fireLinter(proj: string, file: string, env: NodeJS.ProcessEnv, stage = "code-generation") {
  return spawnSync(
    process.execPath,
    [DISPATCHER, "fire", "linter", "--stage", stage, "--output-path", file],
    {
      cwd: proj,
      encoding: "utf-8",
      env: {
        ...env,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_SENSORS_DIR: SHIPPED_SENSORS,
        AIDLC_SENSOR_SCRIPT_DIR: TOOLS_DIR,
      },
      timeout: TIMEOUT_MS,
    },
  );
}

const GATE_STATE = `# AI-DLC State Tracking

## Project Information
- **Project**: lint line at the gate
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: off

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: stage-major
- **Review Override**: none

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design \u2014 EXECUTE
- [ ] code-generation \u2014 EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-08-20T00:00:00Z
`;

function auditField(proj: string, event: string, key: string): string {
  let matched = false;
  for (const line of readAllAuditShards(proj).split("\n")) {
    if (line.startsWith("## ") || line === "---") {
      matched = false;
      continue;
    }
    if (line.startsWith("**Event**: ")) {
      matched = line === `**Event**: ${event}`;
      continue;
    }
    if (matched && line.startsWith(`**${key}**: `)) return line.slice(`**${key}**: `.length);
  }
  return "";
}

function auditEventCount(proj: string, event: string): number {
  return readAllAuditShards(proj)
    .split("\n")
    .filter((line) => line === `**Event**: ${event}`).length;
}

describe("t-sensor-linter-eslint-unavailable: a config with no ESLint to run it", () => {
  test("the linter exits 3, could not run, instead of claiming there is nothing to check", () => {
    const { proj, file } = project({ config: true });
    const env = noBunxEnv();
    expect(Bun.which("bunx", { PATH: env.PATH })).toBeNull();
    const res = runLinter(file, proj, env);
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(3);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("eslint-unavailable\n");
  }, TIMEOUT_MS);

  test("the dispatcher records it as could not run, with the note of every script that exits so", () => {
    const { proj, file } = project({ config: true });
    const res = fireLinter(proj, file, noBunxEnv());
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    expect(auditEventCount(proj, "SENSOR_FIRED")).toBe(1);
    expect(auditEventCount(proj, "SENSOR_PASSED")).toBe(0);
    expect(auditEventCount(proj, "SENSOR_FAILED")).toBe(0);
    expect(auditEventCount(proj, "SENSOR_COULD_NOT_RUN")).toBe(1);
    expect(auditField(proj, "SENSOR_COULD_NOT_RUN", "Note")).toBe("script-error: exit-3");
    const verdict = JSON.parse(res.stdout.trim().split("\n").at(-1) as string);
    expect(verdict.result).toBe("could-not-run");
    expect(verdict.note).toBe("script-error: exit-3");
  }, TIMEOUT_MS);

  test("a file no config governs still passes with tool-unavailable: there is nothing to check", () => {
    const { proj, file } = project({ config: false });
    const res = runLinter(file, proj, noBunxEnv());
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(127);
    expect(res.stderr).toContain("eslint-unavailable");
  }, TIMEOUT_MS);

  test("an ESLint that does run reports its finding, unchanged", () => {
    const { proj, file } = project({ config: true, ownEslint: true });
    const res = runLinter(file, proj, noBunxEnv());
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    const verdict = JSON.parse(res.stdout);
    expect(verdict.pass).toBe(false);
    expect(verdict.errorCount).toBe(1);
    expect(verdict.violations[0].rule).toBe("no-var");
  }, TIMEOUT_MS);

  test("an ESLint older than 9, which the check sets aside beside a flat config, is could not run", () => {
    const { proj, file } = project({ config: true });
    const own = join(proj, "node_modules", "eslint");
    mkdirSync(join(own, "bin"), { recursive: true });
    writeFileSync(join(own, "package.json"), JSON.stringify({ name: "eslint", version: "8.57.1" }));
    writeFileSync(join(own, "bin", "eslint.js"), 'console.log("v8.57.1");\n');
    const res = runLinter(file, proj, noBunxEnv());
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(3);
    expect(res.stderr).toBe("eslint-unavailable\n");
  }, TIMEOUT_MS);

  test("the project's own ESLint with no Node on PATH is could not run", () => {
    const { proj, file } = project({ config: true, ownEslint: true });
    const env = noBunxEnv();
    const nodes = process.platform === "win32" ? ["node.exe", "node.cmd"] : ["node"];
    env.PATH = (env.PATH ?? "").split(delimiter)
      .filter((dir) => !nodes.some((name) => existsSync(join(dir.replace(/^"(.*)"$/, "$1"), name)))).join(delimiter);
    expect(Bun.which("node", { PATH: env.PATH })).toBeNull();
    const res = runLinter(file, proj, env);
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(3);
    expect(res.stderr).toBe("eslint-unavailable\n");
  }, TIMEOUT_MS);

  // The stand-in runs through its shebang, which native Windows cannot do.
  test.skipIf(process.platform === "win32")("a bunx that cannot fetch ESLint is could not run", () => {
    const { proj, file } = project({ config: true });
    const bin = mkdtempSync(join(tmpdir(), "aidlc-linter-bunx-"));
    tempDirs.push(bin);
    writeFileSync(join(bin, "bunx"), `#!/bin/sh\necho "$*" >> "${join(bin, "bunx.log")}"\nexit 1\n`);
    chmodSync(join(bin, "bunx"), 0o755);
    const env = noBunxEnv();
    env.PATH = `${bin}${delimiter}${env.PATH}`;
    const res = runLinter(file, proj, env);
    expect(readFileSync(join(bin, "bunx.log"), "utf-8")).toBe("eslint@10 --version\n");
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(3);
    expect(res.stderr).toBe("eslint-unavailable\n");
  }, TIMEOUT_MS);

  test("a sensor script cannot write its own note: its stderr stays out of the record", () => {
    const { proj, file } = project({ config: false });
    const dir = mkdtempSync(join(tmpdir(), "aidlc-linter-own-note-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "aidlc-house-style.md"), [
      "---", "id: house-style", "kind: deterministic", "command: bun .claude/tools/aidlc-sensor-house-style.ts",
      "default_severity: advisory", "description: A team's own check", 'matches: "**/*.js"', "---", "",
    ].join("\n"));
    writeFileSync(join(dir, "aidlc-sensor-house-style.ts"),
      'process.stderr.write("tool-unavailable: words of the script\\n");\nprocess.exit(5);\n');
    const res = spawnSync(process.execPath,
      [DISPATCHER, "fire", "house-style", "--stage", "code-generation", "--output-path", file],
      { cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS,
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_SENSORS_DIR: dir, AIDLC_SENSOR_SCRIPT_DIR: dir } });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    expect(auditField(proj, "SENSOR_COULD_NOT_RUN", "Note")).toBe("script-error: exit-5");
    expect(readAllAuditShards(proj)).not.toContain("words of the script");
  }, TIMEOUT_MS);

  // Functional Design lists the linter; Code Generation, the stage the cases above name, does not.
  test.each([[true, 1], [false, 0]])("at Functional Design's gate, a config %p: the line is said %p time(s)", (config, times) => {
    const proj = createTestProject();
    try {
      seedAidlcMemory(proj);
      writeFileSync(seededStateFile(proj), GATE_STATE);
      seedBoltDag(proj, ["alpha"]);
      const docs = join(seededRecordDir(proj), "construction", "alpha", "functional-design");
      mkdirSync(docs, { recursive: true });
      for (const name of ["entities", "rules", "functional-spec", "frontend-components", "traceability"]) {
        writeFileSync(join(docs, artifactFilename(name)), `# ${name}\n`);
      }
      writeFileSync(join(proj, "package.json"), '{"name":"fixture","private":true}\n');
      if (config) writeFileSync(join(proj, "eslint.config.mjs"), "export default [];\n");
      for (const name of ["a.js", "b.js"]) {
        writeFileSync(join(proj, name), "var total = 1;\n");
        const fired = fireLinter(proj, join(proj, name), noBunxEnv(), "functional-design");
        expect(fired.status, `${fired.stdout}${fired.stderr}`).toBe(0);
      }
      const gate = spawnSync(process.execPath,
        [join(TOOLS_DIR, "aidlc-orchestrate.ts"), "report", "--stage", "functional-design", "--result", "awaiting-approval", "--project-dir", proj],
        { encoding: "utf-8", timeout: TIMEOUT_MS, env: {
          ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
          AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1", AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", AIDLC_DISABLE_SENSORS: "1",
        } });
      const reply = JSON.parse(gate.stdout.split("\n").find((line) => line.startsWith("{")) ?? "{}");
      expect(reply.kind, `${gate.stdout}${gate.stderr}`).toBe("print");
      expect(String(reply.narration ?? "").match(/linter/g) ?? []).toHaveLength(times);
      if (times > 0) expect(reply.narration).toContain("The linter check could not run on a.js and 1 other file.");
    } finally {
      cleanupTestProject(proj);
    }
  }, TIMEOUT_MS);
});
