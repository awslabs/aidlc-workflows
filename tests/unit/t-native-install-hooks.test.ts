// covers: file:core/tools/aidlc-lifecycle.ts file:core/tools/aidlc-install-paths.ts file:core/tools/aidlc-doctor.ts
//
// A native install runs every Claude Code hook. The installed project's hooks
// call a bare `aidlc`, and Claude Code on Windows runs hook commands through
// Git Bash, which ignores PATHEXT and never finds aidlc.cmd: without the
// extensionless launcher every hook printed "aidlc: command not found" and none
// ran. This installs this checkout's release the way a person's machine has it,
// configures a project through that launcher, runs each hook command from the
// project's settings.json through the shell Claude Code uses (Git Bash on
// Windows, sh elsewhere), and asks doctor, also as Kiro CLI's `/aidlc --doctor`.
// The hooks run from the install, not from the project: a check only the
// project has must still run on a save, and the install's own hooks stay
// closed to a tool call.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { gitBashPath, gitBashSkipReason } from "../harness/git-bash.ts";
import { writeReleaseFixture } from "../harness/release-fixture.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import kiroManifest from "../../harness/kiro/manifest.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SKIP_REASON = gitBashSkipReason();

interface HookCommand {
  event: string;
  matcher: string;
  command: string;
}

let root = "";
let project = "";
let shell = "";
let env: NodeJS.ProcessEnv = {};
let hooks: HookCommand[] = [];
let statusLine = "";

function sh(command: string, input = "", extra: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(shell, ["-c", command], {
    cwd: project,
    encoding: "utf-8",
    env: { ...env, ...extra },
    input,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// What Claude Code sends each event, with a tool its matcher selects.
function payload(hook: HookCommand): object {
  const base = {
    session_id: "00000000-0000-4000-8000-00000000c1a0",
    transcript_path: join(root, "transcript.jsonl"),
    cwd: project,
    hook_event_name: hook.event,
  };
  const tool = hook.matcher.split("|")[0] || "Read";
  const inputs: Record<string, object> = {
    Read: { file_path: join(project, "README.md") },
    Edit: { file_path: join(project, "README.md"), old_string: "a", new_string: "b" },
    Write: { file_path: join(project, "README.md"), content: "hello\n" },
    Bash: { command: "echo hello" },
    Task: { description: "look around", prompt: "look around", subagent_type: "general-purpose" },
    TaskUpdate: { taskId: "1", status: "completed" },
    AskUserQuestion: { questions: [] },
  };
  switch (hook.event) {
    case "PreToolUse":
      return { ...base, tool_name: tool, tool_input: inputs[tool] ?? {} };
    case "PostToolUse":
      return { ...base, tool_name: tool, tool_input: inputs[tool] ?? {}, tool_response: {} };
    case "UserPromptSubmit":
      return { ...base, prompt: "hello" };
    case "SessionStart":
      return { ...base, source: "startup" };
    case "SessionEnd":
      return { ...base, reason: "other" };
    case "PreCompact":
      return { ...base, trigger: "manual", custom_instructions: "" };
    default:
      return { ...base, stop_hook_active: false };
  }
}

// A second project on the same install, with work started in it, whose stage
// list names a check the install does not have: the state a team's own check or
// a plugin's leaves a project in. The check's script only prints a pass.
function projectWithItsOwnCheck(): { dir: string; output: string; audit: () => string } {
  const dir = join(root, "project-with-a-check");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const named = { NATIVE_HOOKS_PROJECT: dir };
  const configured = sh('aidlc config --project-dir "$NATIVE_HOOKS_PROJECT" --harness claude --mcp none --quiet', "", named);
  expect(configured.status, configured.stdout + configured.stderr).toBe(0);
  const started = sh(
    'aidlc engine intent create --scope bugfix --label "own check" --arguments "fix the flag parser" --project-dir "$NATIVE_HOOKS_PROJECT"',
    "", named,
  );
  expect(started.status, started.stdout + started.stderr).toBe(0);

  const intents = join(dir, "aidlc", "spaces", "default", "intents");
  const record = readdirSync(intents).map((name) => join(intents, name))
    .find((path) => existsSync(join(path, "aidlc-state.md"))) ?? "";
  expect(record, `no work under ${intents}`).not.toBe("");
  const stage = /^- \*\*Current Stage\*\*: (\S+)/m.exec(readFileSync(join(record, "aidlc-state.md"), "utf-8"))?.[1] ?? "";

  const tree = join(dir, ".claude");
  writeFileSync(join(tree, "sensors", "aidlc-team-note.md"), [
    "---",
    "id: team-note",
    "kind: deterministic",
    "command: bun .claude/tools/aidlc-sensor-team-note.ts",
    "default_severity: advisory",
    "description: The team's own check",
    "category: document-shape",
    'matches: "**/intents/**"',
    "---",
    "",
    "# team-note",
    "",
  ].join("\n"));
  writeFileSync(
    join(tree, "tools", "aidlc-sensor-team-note.ts"),
    "export function main(): void {\n  console.log(JSON.stringify({ pass: true, findings: [], findings_count: 0 }));\n}\n",
  );
  const graphPath = join(tree, "tools", "data", "stage-graph.json");
  const graph = JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{
    slug: string;
    phase: string;
    sensors_applicable?: object[];
  }>;
  const node = graph.find((entry) => entry.slug === stage);
  if (node === undefined) throw new Error(`the project's stage list has no "${stage}"`);
  node.sensors_applicable = [...(node.sensors_applicable ?? []), {
    id: "team-note",
    path: ".claude/sensors/aidlc-team-note.md",
    fire_on: "write",
    default_severity: "advisory",
    category: "document-shape",
    matches: "**/intents/**",
  }];
  writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`);

  const output = join(record, node.phase, stage, "note.md");
  mkdirSync(join(record, node.phase, stage), { recursive: true });
  writeFileSync(output, "# Note\n\nThe flag parser drops the last flag.\n");
  const auditDir = join(record, "audit");
  return {
    dir,
    output,
    audit: () => readdirSync(auditDir).map((name) => readFileSync(join(auditDir, name), "utf-8")).join("\n"),
  };
}

// The opt-in hook phase trace: the engine logs `dispatcher-start` with the
// hook's name, then `hook-run-end` with the code the hook returned.
function tracedRuns(directory: string): Array<{ hook: string; code: unknown }> {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((file) => {
    const lines = readFileSync(join(directory, file), "utf-8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { phase?: string; hook?: string; code?: unknown });
    const start = lines.find((line) => line.phase === "dispatcher-start");
    const end = lines.find((line) => line.phase === "hook-run-end");
    return start?.hook && end ? [{ hook: start.hook, code: end.code }] : [];
  });
}

beforeAll(() => {
  if (SKIP_REASON !== null) return;
  shell = process.platform === "win32" ? gitBashPath() : "/bin/sh";
  root = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-native-hooks-")));
  const release = join(root, "release");
  mkdirSync(release);
  const fixture = writeReleaseFixture({
    root: release,
    repoRoot: REPO_ROOT,
    version: AIDLC_VERSION,
    binary: "executable",
    distributions: ["claude", "kiro"],
  });
  const machine = join(root, "machine");
  const bin = join(machine, "bin");
  project = join(root, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  // The person's own environment: the install's bin first on PATH, the
  // production guards, and no project variables a test runner carries.
  env = testGuardEnvironment(process.env, "production");
  for (const key of Object.keys(env)) {
    if (/^(?:AIDLC|CLAUDE|KIRO|CURSOR)_PROJECT_DIR$|^AIDLC_TEST_CONFIG_TTY$/i.test(key)) delete env[key];
  }
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env = {
    ...env,
    AIDLC_INSTALL_ROOT: machine,
    AIDLC_BIN_DIR: bin,
    // A missing gh: the fixture release has no real attestation to verify.
    AIDLC_GH_BIN: join(root, "no-gh", process.platform === "win32" ? "gh.exe" : "gh"),
    NO_COLOR: "1",
    [pathKey]: [bin, env[pathKey] ?? ""].join(process.platform === "win32" ? ";" : ":"),
  };

  const installed = spawnSync(process.execPath, [
    join(REPO_ROOT, "core", "tools", "aidlc-lifecycle.ts"), "update", "--version", AIDLC_VERSION, "--from", release,
  ], { cwd: project, encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(installed.status, installed.stdout + installed.stderr).toBe(0);

  // The fixture's binary only answers `version`; put this checkout's compiled
  // engine in its place so the installed launcher runs real hooks.
  const engine = join(root, fixture.binaryName);
  const built = spawnSync(process.execPath, [
    "build", join(REPO_ROOT, "dist-release", "claude", ".claude", "tools", "aidlc.ts"), "--compile", "--outfile", engine,
  ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(built.status, built.stdout + built.stderr).toBe(0);
  const active = join(machine, "versions", AIDLC_VERSION, process.platform === "win32" ? "aidlc.exe" : "aidlc");
  expect(existsSync(active), `no installed binary at ${active}`).toBe(true);
  copyFileSync(engine, active);

  // The shell must find this install's launcher: another `aidlc` later on PATH,
  // such as the developer's own install, would hide a missing one.
  const found = sh(process.platform === "win32" ? 'cygpath -w "$(command -v aidlc)"' : "command -v aidlc");
  const launcher = join(bin, "aidlc");
  expect(found.status, `aidlc: command not found in ${shell}: ${found.stderr}`).toBe(0);
  const same = process.platform === "win32"
    ? found.stdout.trim().toLowerCase() === launcher.toLowerCase()
    : found.stdout.trim() === launcher;
  expect(same, `${shell} runs ${found.stdout.trim()} for aidlc, not ${launcher}`).toBe(true);

  const configured = sh('aidlc config --project-dir "$NATIVE_HOOKS_PROJECT" --harness claude --mcp none --quiet', "", {
    NATIVE_HOOKS_PROJECT: project,
  });
  expect(configured.status, configured.stdout + configured.stderr).toBe(0);
  // A workflow gives the hooks real work to look at; start one the same way.
  const started = sh('aidlc engine intent create --scope bugfix --label "native hooks" --arguments "fix the flag parser"');
  expect(started.status, started.stdout + started.stderr).toBe(0);

  const settings = JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf-8")) as {
    hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
    statusLine?: { command?: string };
  };
  hooks = Object.entries(settings.hooks ?? {}).flatMap(([event, groups]) =>
    groups.flatMap((group) => (group.hooks ?? []).map((hook) => ({
      event,
      matcher: group.matcher ?? "",
      command: hook.command ?? "",
    }))));
  // AI-DLC's status line ships in harness.json and reaches the person's own
  // settings only on their yes (#1407).
  statusLine = (JSON.parse(readFileSync(join(project, ".claude", "tools", "data", "harness.json"), "utf-8")) as {
    statusLine?: { command?: string };
  }).statusLine?.command ?? "";
  expect(settings.statusLine).toBeUndefined();
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(SKIP_REASON !== null)("a native install runs every Claude Code hook through the shell Claude Code uses", () => {
  test("the project's hooks call the installed aidlc command", () => {
    expect(hooks.length).toBeGreaterThan(0);
    for (const hook of hooks) expect(hook.command).toMatch(/^aidlc engine hook [a-z-]+$/);
    expect(statusLine).toBe("aidlc engine statusline");
  });

  test("every hook command runs and records that it ran", () => {
    const failed: string[] = [];
    for (const [index, hook] of hooks.entries()) {
      const trace = join(root, "trace", String(index));
      const r = sh(hook.command, JSON.stringify(payload(hook)), { CLAUDE_PROJECT_DIR: project, AIDLC_HOOK_TRACE_DIR: trace });
      const name = hook.command.trim().split(/\s+/).at(-1) ?? "";
      const ran = r.status === 0 && !/command not found/.test(r.stderr) &&
        tracedRuns(trace).some((run) => run.hook === name && run.code === 0);
      if (!ran) failed.push(`${hook.event} ${hook.matcher || "*"}: ${hook.command} exited ${r.status}: ${r.stderr.trim()}`);
    }
    expect(failed).toEqual([]);
  });

  test("the status line runs", () => {
    const r = sh(statusLine, "{}", { CLAUDE_PROJECT_DIR: project });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("command not found");
  });

  test("doctor answers through the same shell and finds the hooks working", () => {
    const r = sh('aidlc doctor --project-dir "$NATIVE_HOOKS_PROJECT" --json', "", { NATIVE_HOOKS_PROJECT: project });
    expect(r.stderr).not.toContain("command not found");
    const report = JSON.parse(r.stdout) as {
      data?: { checks?: Array<{ pass: boolean; severity?: string; label: string; fix?: string }> };
    };
    const checks = report.data?.checks ?? [];
    expect(checks.length).toBeGreaterThan(0);
    if (process.platform === "win32") {
      expect(checks.find((check) => check.label.startsWith("Windows launcher (Git Bash)"))?.pass).toBe(true);
    }
    // Warnings are advice (such as starting the harness from a desktop icon); a
    // hook row that fails means the hooks do not work.
    expect(checks.filter((check) => !check.pass && check.severity !== "warn" && /hook/i.test(check.label))).toEqual([]);
  });

  test("Kiro CLI's /aidlc --doctor answers with the doctor report", () => {
    const configured = sh('aidlc config --project-dir "$NATIVE_HOOKS_PROJECT" --harness kiro-v2 --mcp none --quiet', "", {
      NATIVE_HOOKS_PROJECT: project,
    });
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const agent = JSON.parse(readFileSync(join(project, ".kiro", "agents", "aidlc.json"), "utf-8")) as {
      hooks?: Record<string, Array<{ command?: string }>>;
    };
    const prompt = agent.hooks?.userPromptSubmit?.[0]?.command ?? "";
    expect(prompt).toBe(`aidlc engine adapter kiro verb-intercept${kiroManifest.hookCommandSuffix}`);
    const r = sh(prompt, JSON.stringify({ cwd: project, hook_event_name: "userPromptSubmit", prompt: "/aidlc --doctor" }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(/command not found|unknown command/);
    expect(r.stdout).toContain("AI-DLC doctor");
  });

  test("a check only the project has runs when the agent saves an output of its stage", () => {
    const own = projectWithItsOwnCheck();
    const saved = hooks.find((hook) => hook.command.endsWith(" run-sensors"));
    expect(saved?.event).toBe("PostToolUse");
    const r = sh(saved?.command ?? "", JSON.stringify({
      session_id: "00000000-0000-4000-8000-00000000c1a1",
      transcript_path: join(root, "own-check-transcript.jsonl"),
      cwd: own.dir,
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: own.output, content: readFileSync(own.output, "utf-8") },
      tool_response: {},
    }), { CLAUDE_PROJECT_DIR: own.dir });
    expect(r.status, r.stderr).toBe(0);
    const events = own.audit().split(/^## /m)
      .filter((block) => block.includes("**Sensor ID**: team-note"))
      .map((block) => /^\*\*Event\*\*: (\S+)/m.exec(block)?.[1]);
    expect(events).toEqual(["SENSOR_FIRED", "SENSOR_PASSED"]);
  });

  test("a tool call that would change the installed hooks is refused", () => {
    const installedHook = join(
      root, "machine", "versions", AIDLC_VERSION, "runtime", "claude", ".claude", "hooks", "aidlc-review-freeze.ts",
    );
    expect(existsSync(installedHook), `no installed hook at ${installedHook}`).toBe(true);
    const guard = hooks.find((hook) => hook.command.endsWith(" guard-tool-call"));
    expect(guard?.event).toBe("PreToolUse");
    // The hook only judges the call it is told about: nothing is edited.
    const r = sh(guard?.command ?? "", JSON.stringify({
      session_id: "00000000-0000-4000-8000-00000000c1a2",
      transcript_path: join(root, "installed-hook-transcript.jsonl"),
      cwd: project,
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: installedHook, old_string: "a", new_string: "b" },
    }), { CLAUDE_PROJECT_DIR: project });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain("replace installed enforcement files");
  });
});
