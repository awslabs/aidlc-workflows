// covers: function:kiroCliShellSkips
//
// Kiro CLI runs rebuild-stage-graph after every shell command, and a full run
// loads the engine twice, in the adapter and in the hook it starts. The payload
// carries the command, so the dispatcher reads it first and ends there for `ls`.
// A command that names AI-DLC or an intent, and anything the gate cannot read,
// runs the full hook.

import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupTestProject, DEFAULT_RECORD_DIR, DEFAULT_SPACE, intentsDirOf, REPO_ROOT, seededAuditDir, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { kiroCliShellSkips } from "../../dist/kiro/.kiro/tools/aidlc-hook-front-gate.ts";
import { classifyRuntimeCompileCommand } from "../../dist/kiro/.kiro/tools/aidlc-lib.ts";

setDefaultTimeout(120_000);

const TREE = join(REPO_ROOT, "dist", "kiro", ".kiro");
const CLONE_ID = "testclonegate2";
const SESSION = "0190a000-0000-7000-8000-00000000c0de";
const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

/** A Kiro CLI project with a stage just started, whose adapter and engine library each leave a file behind when loaded. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "t-cli-gate-"));
  created.push(dir);
  cpSync(TREE, join(dir, ".kiro"), { recursive: true });
  for (const [file, name] of [["tools/aidlc-lib.ts", "T_ENGINE_LOADED"], ["hooks/aidlc-kiro-adapter.ts", "T_ADAPTER_LOADED"]]) {
    const path = join(dir, ".kiro", file);
    const marker = `if (process.env.${name}) require("node:fs").writeFileSync(process.env.${name}, "x");\n`;
    // After the #! line, which is only valid as the first one.
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^(#!.*\n)?/, (first) => first + marker));
  }
  const intents = intentsDirOf(dir, DEFAULT_SPACE);
  cpSync(join(TREE, "tools", "data", "memory-seed"), join(dir, "aidlc", "spaces", DEFAULT_SPACE, "memory"), { recursive: true });
  mkdirSync(seededAuditDir(dir), { recursive: true });
  writeFileSync(join(dir, "aidlc", "active-space"), `${DEFAULT_SPACE}\n`);
  writeFileSync(join(intents, "active-intent"), `${DEFAULT_RECORD_DIR}\n`);
  writeFileSync(
    join(intents, "intents.json"),
    `${JSON.stringify([{ uuid: "00000000-0000-7000-8000-000000000001", slug: DEFAULT_RECORD_DIR.replace(/-[0-9a-f]+$/, ""), status: "in-flight" }])}\n`,
  );
  writeFileSync(seededStateFile(dir), readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"));
  mkdirSync(join(dir, "aidlc", ".aidlc-engine"), { recursive: true });
  writeFileSync(join(dir, "aidlc", ".aidlc-engine", "clone-id"), `${CLONE_ID}\n`);
  const host = hostname().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "host";
  writeFileSync(
    join(seededAuditDir(dir), `${host}-${CLONE_ID}.md`),
    `# AI-DLC Audit Log\n\n## Stage Start\n**Timestamp**: ${new Date().toISOString()}\n**Event**: STAGE_STARTED\n**Stage**: requirements-analysis\n**Agent**: orchestrator\n\n---\n`,
  );
  return dir;
}

const graph = (dir: string): string => join(seededRecordDir(dir), "runtime-graph.json");

let calls = 0;
function afterShell(dir: string, command: string, env: Record<string, string> = {}): { code: number | null; out: string; ran: boolean } {
  const engine = join(dir, `engine-loaded-${++calls}`);
  const adapter = join(dir, `adapter-loaded-${calls}`);
  const childEnv: Record<string, string | undefined> = { ...process.env, T_ENGINE_LOADED: engine, T_ADAPTER_LOADED: adapter, ...env };
  for (const name of ["AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "AIDLC_HOOK_DEBUG", "KIRO_SESSION_ID"]) {
    if (!(name in env)) delete childEnv[name];
  }
  const result = spawnSync(process.execPath, [join(dir, ".kiro", "tools", "aidlc.ts"), "engine", "adapter", "kiro", "rebuild-stage-graph"], {
    cwd: dir,
    env: childEnv as NodeJS.ProcessEnv,
    input: JSON.stringify({
      hook_event_name: "postToolUse", cwd: dir, session_id: SESSION, tool_name: "execute_bash",
      tool_input: { command }, tool_response: { success: true, result: ["ok"] },
    }),
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  const ran = existsSync(adapter);
  // A skipped call loads no engine either. On Windows the dispatcher's check for an unfinished uninstall loads it first.
  if (!ran && process.platform !== "win32") expect(existsSync(engine), command).toBe(false);
  return { code: result.status, out: `${result.stdout}${result.stderr}`, ran };
}

const payload = (command: unknown, rest: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: SESSION, tool_input: { command }, ...rest });

describe("t-kiro-cli-hook-front-gate: the hook after a shell command on Kiro CLI", () => {
  test("a command that names nothing of AI-DLC's ends before the hook and changes nothing", () => {
    const dir = project();
    expect(afterShell(dir, "ls -la && bun test")).toEqual({ code: 0, out: "", ran: false });
    expect(existsSync(graph(dir))).toBe(false);
  });

  test("an AI-DLC command compiles the graph after a transition, also when a skipped command came between", () => {
    const dir = project();
    expect(afterShell(dir, "ls").ran).toBe(false);
    const run = afterShell(dir, "aidlc engine orchestrate report --stage requirements-analysis");
    expect(run.code, run.out).toBe(0);
    expect(run.ran).toBe(true);
    expect(existsSync(graph(dir))).toBe(true);
  });

  test("hook debugging and a helper's own session run the full hook", () => {
    const dir = project();
    expect(afterShell(dir, "ls", { AIDLC_HOOK_DEBUG: "1" }).ran).toBe(true);
    expect(afterShell(dir, "ls", { KIRO_SESSION_ID: "0190a000-0000-7000-8000-00000000beef" }).ran).toBe(true);
    expect(afterShell(dir, "ls", { KIRO_SESSION_ID: SESSION }).ran).toBe(false);
    writeFileSync(join(dir, "aidlc", ".aidlc-hook-debug"), "");
    expect(afterShell(dir, "ls").ran).toBe(true);
  });

  test("a payload with no readable command is never skipped", () => {
    for (const input of ["", "{", "null", "[]", "{}", payload(undefined), payload(null), payload(["ls"]), payload({ command: "ls" })]) {
      expect(kiroCliShellSkips(input, []), input).toBe(false);
    }
    expect(kiroCliShellSkips(payload("ls"), [])).toBe(true);
  });

  test("no command the hook acts on is skipped", () => {
    const acts = [
      "aidlc engine state approve requirements-analysis", "aidlc unit complete alpha", "aidlc config set depth minimal", "aidlc next --report x",
      "cd sub && aidlc engine jump execute --target build-and-test", "bun .kiro/tools/aidlc-state.ts approve x",
      "bun .kiro/tools/aidlc.ts engine bolt start", "bun \"/a b/.kiro/tools/aidlc.ts\" engine orchestrate report", "aidlc engine runtime compile",
    ];
    for (const command of acts) {
      expect(classifyRuntimeCompileCommand(command), command).not.toBe("pass");
      expect(kiroCliShellSkips(payload(command), []), command).toBe(false);
    }
    // The hook binds the chat that created an intent, whatever ran the creation.
    for (const command of ["./tool.sh intent-create todo", "$ENGINE intent create todo"]) {
      expect(kiroCliShellSkips(payload(command), []), command).toBe(false);
    }
  });
});
