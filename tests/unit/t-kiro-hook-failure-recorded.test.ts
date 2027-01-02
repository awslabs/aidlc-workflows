// covers: function:recordFailedCoreHook
//
// A core hook that fails on its own (it throws, it cannot load, it is killed)
// refuses nothing: Kiro stops a tool call only on exit 2. The person can find
// out only from doctor, so the Kiro CLI (V2) and Kiro IDE adapters leave the
// hook's name and error line in `<hook>.drops`, as the Copilot adapter does.
// These cases drive the packaged trees with planted failures and pin that the
// call still goes ahead, that the line is written in the workflow of the chat
// it hit, that doctor names the hook, and that a hook which works or refuses
// leaves no line.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanupTestProject, REPO_ROOT, toPortablePath } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SESSION = "11111111-2222-4333-8444-555555555555";
const CLI = { tree: "kiro", adapter: "Kiro CLI" } as const;
const IDE = { tree: "kiro-ide", adapter: "Kiro IDE" } as const;
type Harness = typeof CLI | typeof IDE;

const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function run(proj: string, argv: string[], input = "") {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:AIDLC_|CLAUDE_PROJECT_DIR$|KIRO_|USER_PROMPT$)/.test(key)) delete env[key];
  }
  const r = spawnSync(process.execPath, argv, {
    cwd: proj,
    input,
    encoding: "utf-8",
    env,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function intentCreate(proj: string): void {
  const r = run(proj, [
    join(proj, ".kiro", "tools", "aidlc-utility.ts"),
    "intent-create", "--scope", "bugfix", "--label", "hook failure", "--arguments", "fix the flag parser",
  ]);
  expect(r.code, r.stderr).toBe(0);
}

function installed(harness: Harness): string {
  const proj = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-kiro-failure-"))));
  projects.push(proj);
  cpSync(join(REPO_ROOT, "dist", harness.tree), proj, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: proj });
  intentCreate(proj);
  return proj;
}

const hookPath = (proj: string, hook: string) => join(proj, ".kiro", "hooks", `aidlc-${hook}.ts`);

// A hook that loads and throws when it runs, as a child and inside the adapter alike.
function plantThrow(proj: string, hook: string, message = `planted in ${hook}`): void {
  writeFileSync(
    hookPath(proj, hook),
    `export function run(): number {\n  throw new Error(${JSON.stringify(message)});\n}\nif (import.meta.main) process.exit(run());\n`,
  );
}

function adapter(proj: string, target: string, payload: Record<string, unknown>, extra: string[] = []) {
  return run(
    proj,
    [join(proj, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), target, ...extra],
    JSON.stringify({ session_id: SESSION, cwd: proj, ...payload }),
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

const shellCall = { hook_event_name: "preToolUse", tool_name: "shell", tool_input: { command: "ls" } };

describe("a core hook that fails under a Kiro adapter leaves its reason for doctor", () => {
  test("Kiro CLI: each guard that throws lets the call through and leaves one line", () => {
    const proj = installed(CLI);
    const guards: Array<{ target: string; extra?: string[] }> = [
      { target: "state-transition-guard" },
      { target: "plan-approval-guard" },
      { target: "reviewer-scope", extra: ["aidlc-architecture-reviewer-agent"] },
      { target: "review-freeze" },
    ];
    for (const { target, extra } of guards) {
      plantThrow(proj, target);
      const r = adapter(proj, target, shellCall, extra);
      expect(r, target).toEqual({ code: 0, stdout: "", stderr: "" });
    }
    expect(drops(join(proj, "aidlc"))).toEqual(Object.fromEntries(guards.map(({ target }) => [
      target,
      [`${target} exited 1 under the Kiro CLI adapter: error: planted in ${target}`],
    ])));
  });

  test("Kiro IDE: the guard card lets the call through and leaves one line per guard that threw", () => {
    const proj = installed(IDE);
    const guards = ["plan-approval-guard", "review-freeze", "state-transition-guard"];
    for (const guard of guards) plantThrow(proj, guard);
    const r = adapter(proj, "guard-tool-call", { ...shellCall, hook_event_name: "PreToolUse", tool_name: "execute_bash" });
    // Kiro refuses a call on exit 2 alone.
    expect(r.code).not.toBe(2);
    expect(r.stdout).toBe("");
    expect(drops(join(proj, "aidlc"))).toEqual(Object.fromEntries(guards.map((guard) => [
      guard,
      [`${guard} exited 1 under the Kiro IDE adapter: error: planted in ${guard}`],
    ])));
  });

  for (const harness of [CLI, IDE]) {
    test(`${harness.adapter}: a guard whose file is gone is recorded, and doctor names it`, () => {
      const proj = installed(harness);
      rmSync(hookPath(proj, "review-freeze"));
      expect(adapter(proj, "review-freeze", shellCall).code).not.toBe(2);
      const recorded = drops(join(proj, "aidlc"))["review-freeze"] ?? [];
      expect(recorded.length).toBe(1);
      expect(recorded[0]).toStartWith(`review-freeze exited 1 under the ${harness.adapter} adapter: `);
      expect(recorded[0]).toContain("aidlc-review-freeze.ts");
      const doctor = run(proj, [join(proj, ".kiro", "tools", "aidlc-utility.ts"), "doctor"]);
      expect(`${doctor.stdout}${doctor.stderr}`).toContain(`review-freeze exited 1 under the ${harness.adapter} adapter`);
    });

    test(`${harness.adapter}: a hook outside the guards that throws is recorded too`, () => {
      const proj = installed(harness);
      plantThrow(proj, "session-start");
      adapter(proj, "session-start", { hook_event_name: "SessionStart" });
      expect(drops(join(proj, "aidlc"))["session-start"]).toEqual([
        `session-start exited 1 under the ${harness.adapter} adapter: error: planted in session-start`,
      ]);
    });

    test(`${harness.adapter}: a failure is recorded in the workflow of the chat it hit`, () => {
      const proj = installed(harness);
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
      adapter(proj, "review-freeze", shellCall);
      expect(Object.keys(drops(join(intents, other)))).toEqual(["review-freeze"]);
      expect(drops(join(intents, cursor))).toEqual({});
    });

    test(`${harness.adapter}: a hook that works or refuses leaves no line`, () => {
      const proj = installed(harness);
      expect(adapter(proj, "review-freeze", shellCall).code).toBe(0);
      writeFileSync(
        hookPath(proj, "review-freeze"),
        'export function run(): number {\n  process.stderr.write("refused\\n");\n  return 2;\n}\nif (import.meta.main) process.exit(run());\n',
      );
      const refused = adapter(proj, "review-freeze", shellCall);
      expect(refused).toEqual({ code: 2, stdout: "", stderr: "refused\n" });
      expect(drops(join(proj, "aidlc"))).toEqual({});
    });
  }

  // Windows reports a killed process as an exit code, not a signal.
  test.skipIf(process.platform === "win32")("Kiro CLI: a guard that is killed lets the call through and is recorded", () => {
    const proj = installed(CLI);
    writeFileSync(hookPath(proj, "review-freeze"), 'process.kill(process.pid, "SIGKILL");\nawait Bun.sleep(60_000);\n');
    expect(adapter(proj, "review-freeze", shellCall)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(drops(join(proj, "aidlc"))["review-freeze"]).toEqual([
      "review-freeze was stopped by SIGKILL under the Kiro CLI adapter: no error output",
    ]);
  });

  test("a severity tag in the hook's own error cannot make doctor fail", () => {
    const proj = installed(CLI);
    plantThrow(proj, "review-freeze", "[degraded] probe text");
    adapter(proj, "review-freeze", shellCall);
    expect(drops(join(proj, "aidlc"))["review-freeze"]).toEqual([
      "review-freeze exited 1 under the Kiro CLI adapter: error: (degraded) probe text",
    ]);
  });
});
