// covers: function:recordFailedCoreHook
//
// A core hook that fails on its own refuses nothing on Codex: the adapter
// answers 0 and the call goes ahead, with nothing said. These cases drive the
// packaged Codex tree with planted failures and pin that the call still goes
// ahead, that the hook's error line is left in `<hook>.drops` in the chat's own
// workflow, that doctor names the hook, and that a hook which works or refuses
// leaves no line. t-kiro-hook-failure-recorded holds the same for Kiro.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanupTestProject, REPO_ROOT, toPortablePath } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SESSION = "11111111-2222-4333-8444-555555555555";
const GUARDS = ["plan-approval-guard", "review-freeze", "reviewer-scope", "state-transition-guard"];
const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function run(proj: string, argv: string[], input = "", extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:AIDLC_|CLAUDE_PROJECT_DIR$|CODEX_)/.test(key)) delete env[key];
  }
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, argv, {
    cwd: proj, input, encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function intentCreate(proj: string): void {
  const r = run(proj, [
    join(proj, ".codex", "tools", "aidlc-utility.ts"),
    "intent-create", "--scope", "bugfix", "--label", "hook failure", "--arguments", "fix the flag parser",
  ]);
  expect(r.code, r.stderr).toBe(0);
}

function installed(): string {
  const proj = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-codex-failure-"))));
  projects.push(proj);
  cpSync(join(REPO_ROOT, "dist", "codex"), proj, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: proj });
  intentCreate(proj);
  return proj;
}

const hookPath = (proj: string, hook: string) => join(proj, ".codex", "hooks", `aidlc-${hook}.ts`);

// A hook whose run() is `body`, as a child and inside the adapter alike.
function plant(proj: string, hook: string, body: string): void {
  writeFileSync(hookPath(proj, hook), `export function run(): number {\n  ${body}\n}\nif (import.meta.main) process.exit(run());\n`);
}
const plantThrow = (proj: string, hook: string) => plant(proj, hook, `throw new Error("planted in ${hook}");`);

let calls = 0;
function adapter(proj: string, target: string, payload: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  return run(
    proj,
    [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), target],
    JSON.stringify({
      session_id: SESSION, cwd: proj, turn_id: "turn", tool_use_id: `call-${++calls}`,
      hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, ...payload,
    }),
    env,
  );
}

function dropFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? dropFiles(path) : entry.name.endsWith(".drops") ? [path] : [];
  });
}

// Each hook's drop lines without their timestamps, by hook name.
function drops(dir: string): Record<string, string[]> {
  return Object.fromEntries(dropFiles(dir).map((file) => [
    basename(file, ".drops"),
    readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => line.split("\t").slice(1).join("\t")),
  ]));
}

const threw = (hook: string) => `${hook} exited 1 under the Codex adapter: error: planted in ${hook}`;

describe("a core hook that fails under the Codex adapter leaves its reason for doctor", () => {
  test("the check before a shell call lets it through and leaves one line per guard that threw", () => {
    const proj = installed();
    for (const guard of GUARDS) plantThrow(proj, guard);
    expect(adapter(proj, "guard-tool-call")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(drops(join(proj, "aidlc"))).toEqual(Object.fromEntries(GUARDS.map((guard) => [guard, [threw(guard)]])));
  });

  test("a guard whose file is gone is recorded, and doctor names it", () => {
    const proj = installed();
    rmSync(hookPath(proj, "review-freeze"));
    expect(adapter(proj, "review-freeze")).toEqual({ code: 0, stdout: "", stderr: "" });
    const recorded = drops(join(proj, "aidlc"))["review-freeze"] ?? [];
    expect(recorded.length).toBe(1);
    expect(recorded[0]).toStartWith("review-freeze exited 1 under the Codex adapter: ");
    expect(recorded[0]).toContain("aidlc-review-freeze.ts");
    const doctor = run(proj, [join(proj, ".codex", "tools", "aidlc-utility.ts"), "doctor"]);
    expect(`${doctor.stdout}${doctor.stderr}`).toContain("review-freeze exited 1 under the Codex adapter");
  });

  test("a hook the adapter runs as a child is recorded too, and prints nothing of it", () => {
    const proj = installed();
    plantThrow(proj, "validate-state");
    expect(adapter(proj, "validate-state", { hook_event_name: "PreCompact" }).stderr).toBe("");
    expect(drops(join(proj, "aidlc"))["validate-state"]).toEqual([threw("validate-state")]);
  });

  test("on a native install the hook's own process is the engine, and its failure is recorded the same way", () => {
    const proj = installed();
    // Bun stands in for an engine that cannot run the hook: it exits 1 on `engine hook validate-state`, with a reason.
    const ran = adapter(proj, "validate-state", { hook_event_name: "PreCompact" }, { AIDLC_COMPILED_EXECUTABLE: process.execPath });
    expect(ran.stderr).toBe("");
    const recorded = drops(join(proj, "aidlc"))["validate-state"] ?? [];
    expect(recorded.length).toBe(1);
    expect(recorded[0]).toMatch(/^validate-state exited 1 under the Codex adapter: error: .*engine/);
  });

  test("a failure is recorded in the workflow of the chat it hit", () => {
    const proj = installed();
    intentCreate(proj);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const cursor = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const other = readdirSync(intents, { withFileTypes: true })
      .find((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== cursor)?.name ?? "";
    expect(other).not.toBe("");
    const sessions = join(proj, "aidlc", ".aidlc-engine", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `${SESSION}.binding.json`),
      JSON.stringify({ space: "default", intent: other, boundAt: "2026-10-03T00:00:00Z", source: "switch" }),
    );
    plantThrow(proj, "review-freeze");
    adapter(proj, "review-freeze");
    expect(Object.keys(drops(join(intents, other)))).toEqual(["review-freeze"]);
    expect(drops(join(intents, cursor))).toEqual({});
  });

  test("a hook that works or refuses leaves no line", () => {
    const proj = installed();
    expect(adapter(proj, "guard-tool-call").code).toBe(0);
    plant(proj, "review-freeze", 'process.stderr.write("refused\\n");\n  return 2;');
    expect(adapter(proj, "review-freeze")).toEqual({ code: 2, stdout: "", stderr: "refused\n" });
    expect(drops(join(proj, "aidlc"))).toEqual({});
  });
});
