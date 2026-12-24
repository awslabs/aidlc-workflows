// covers: subcommand:aidlc-utility:config-get, subcommand:aidlc-utility:config-list, subcommand:aidlc-utility:config-change
// covers: subcommand:aidlc-utility:plugin-list, subcommand:aidlc-utility:plugin-sync, subcommand:aidlc-utility:upgrade
// covers: tool:aidlc, file:scripts/package.ts

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  seedStateFile,
  seededStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUN = process.execPath;
const CORE_TOOLS_DIR = join(REPO_ROOT, "core", "tools");
const UTILITY = join(CORE_TOOLS_DIR, "aidlc-utility.ts");
const DISPATCHER = join(CORE_TOOLS_DIR, "aidlc.ts");
const PACKAGE_TS = join(REPO_ROOT, "scripts", "package.ts");
const POSIX_SH = process.platform === "win32"
  ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "sh.exe")
  : "/bin/sh";
const STATE_FIXTURE = join(FIXTURES_DIR, "state-mid-ideation.md");
const NO_STATE_MESSAGE =
  "No state file found. Start a workflow first by describing what to build (/aidlc \"build the auth service\").";
const RENAME_NOTICE =
  "Change Control is now Guard Policy (--guard-policy, config key guard-policy, scope key guard_policy, " +
  "memory heading ## Guard Policy). The old names still work in this release and are removed in the next minor.";
const FENCE_SESSION = "t231-fence-session";
/** Every fence kill switch held at "0" so the test host's environment cannot lower a fence. */
const FENCE_ENV_CLEAR = {
  AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "0",
  AIDLC_DISABLE_REVIEW_FREEZE_HOOK: "0",
  AIDLC_DISABLE_REVIEWER_SCOPE_HOOK: "0",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
  AIDLC_UNATTENDED: "0",
};

function renameNotices(stream: string): number {
  return stream.split("\n").filter((line) => line === RENAME_NOTICE).length;
}

type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
  out: string;
};

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stateProject(): string {
  const project = createTestProject();
  tempDirs.push(project);
  seedStateFile(project, STATE_FIXTURE);
  return project;
}

function emptyProject(): string {
  return tempDir("aidlc-t231-empty-");
}

function run(cmd: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  const result = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_DISABLE_SENSORS: "0",
      AIDLC_DISABLE_LEARNINGS: "0",
      AIDLC_DISABLE_SUMMARY_CONFIRMATION: "0",
      ...extraEnv,
      CLAUDE_PROJECT_DIR: cwd,
    },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  if (result.error) throw result.error;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { status: result.status ?? -1, stdout, stderr, out: stdout + stderr };
}

function recordHumanPrompt(project: string, prompt: string): void {
  const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: project,
    env: { ...process.env, ...FENCE_ENV_CLEAR, CLAUDE_PROJECT_DIR: project },
    input: JSON.stringify({
      hook_event_name: "UserPromptSubmit", cwd: project, session_id: FENCE_SESSION, prompt,
    }),
    encoding: "utf-8",
  });
  expect(result.status, result.stderr).toBe(0);
}

function utility(args: string[], project: string, extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  return run([BUN, UTILITY, ...args, "--project-dir", project], project, extraEnv);
}

function dispatcher(args: string[], project: string, extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  return run(
    [BUN, DISPATCHER, ...args, "--project-dir", project],
    project,
    { AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR, ...extraEnv },
  );
}

function stateField(project: string, field: string): string {
  const content = readFileSync(seededStateFile(project), "utf-8");
  const m = content.match(new RegExp(`^- \\*\\*${field}\\*\\*:\\s*(.*)$`, "m"));
  return m ? m[1].trim() : "";
}

function copiedToolsTree(harnessJson: Record<string, unknown>): string {
  const root = tempDir("aidlc-t231-tools-");
  const toolsDir = join(root, ".claude", "tools");
  cpSync(CORE_TOOLS_DIR, toolsDir, { recursive: true });
  mkdirSync(join(toolsDir, "data"), { recursive: true });
  writeFileSync(join(toolsDir, "data", "harness.json"), `${JSON.stringify(harnessJson, null, 2)}\n`, "utf-8");
  writeFileSync(
    join(toolsDir, "data", "stage-graph.json"),
    `${JSON.stringify(
      [
        { slug: "workspace-scaffold", phase: "initialization" },
        { slug: "code-generation", phase: "construction" },
        { slug: "test-pro-integration", phase: "construction", plugin: "test-pro" },
      ],
      null,
      2,
    )}\n`,
    "utf-8",
  );
  return toolsDir;
}

function runCopiedUtility(toolsDir: string, args: string[], project: string): RunResult {
  return run(
    [BUN, join(toolsDir, "aidlc-utility.ts"), ...args, "--project-dir", project],
    project,
    { AIDLC_HARNESS_DIR: ".claude" },
  );
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

function stderrError(result: RunResult): string {
  try {
    const parsed = JSON.parse(result.stderr) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : result.stderr;
  } catch {
    return result.stderr;
  }
}

describe("t231 config get/list/set handlers", () => {
  test("config get prints depth and test-strategy from the active state", () => {
    const project = stateProject();

    expect(utility(["config-get", "depth"], project).stdout).toBe("Standard\n");
    expect(utility(["config-get", "test-strategy"], project).stdout).toBe("Standard\n");
  });

  test("a setting typed in chat and config-change expose all thirteen settings through get and both list formats", () => {
    const project = stateProject();
    // The hook records their line and applies nothing; the agent runs the setter
    // the engine names, and the settings are theirs.
    recordHumanPrompt(project, "/aidlc --guard-policy relaxed --guard.state-transition off --summary-confirmation off");
    const typed = utility([
      "config-change", "--guard-policy", "relaxed", "--guard.state-transition", "off", "--summary-confirmation", "off",
    ], project, FENCE_ENV_CLEAR);
    expect(typed.status, typed.stderr).toBe(0);
    expect(stateField(project, "Guard Policy")).toBe("relaxed (set by you)");
    expect(stateField(project, "Guards Off")).toBe("state-transition (set by you)");
    expect(stateField(project, "Summary Confirmation")).toBe("off (set by you)");
    const changed = utility([
      "config-change", "--depth", "minimal", "--test-strategy", "comprehensive",
      "--review", "advisory", "--guard-policy", "relaxed", "--sensors", "off",
      "--learnings", "off", "--summary-confirmation", "off", "--guard.state-transition", "off",
    ], project, FENCE_ENV_CLEAR);
    expect(changed.status, changed.stderr).toBe(0);
    expect(changed.stdout).toContain("Guard Policy is already relaxed (set by you)");
    expect(changed.stdout).toContain("The state transition check is already off");
    expect(renameNotices(changed.stderr)).toBe(0);
    // The eight settings the human names, collaborators reading its scope
    // default, plus the four per-run fence keys, in the order config list
    // prints them. relaxed lowers two fences by itself;
    // the switch lowered a third; the rest read their default.
    // `guard.plan-approval` is another name for `plan-approval` and reads the same.
    const expected = {
      depth: "Minimal",
      "test-strategy": "Comprehensive",
      review: "advisory",
      "guard-policy": "relaxed (set by you)",
      sensors: "off (set by a command)",
      learnings: "off (set by a command)",
      "summary-confirmation": "off (set by you)",
      "plan-approval": "on (from default)",
      collaborators: "on (from default)",
      "guard.plan-approval": "on (from default)",
      "guard.review-freeze": "off (guard policy relaxed (set by you))",
      "guard.state-transition": "off (set by you)",
      "guard.reviewer-scope": "on (default)",
    };
    for (const [key, value] of Object.entries(expected)) {
      const read = utility(["config-get", key], project, FENCE_ENV_CLEAR);
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout, key).toBe(`${value}\n`);
    }
    const human = utility(["config-list"], project, FENCE_ENV_CLEAR);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toBe(Object.entries(expected).map(([key, value]) => `${key}: ${value}\n`).join(""));
    const json = utility(["config-list", "--json"], project, FENCE_ENV_CLEAR);
    expect(json.status, json.stderr).toBe(0);
    expect(parseJson<Record<string, string>>(json.stdout)).toEqual(expected);
    expect(Object.keys(parseJson<Record<string, string>>(json.stdout))).toEqual(Object.keys(expected));
  });

  test("the retired change-control key is read as guard-policy, renames the fixture's line in place, and prints the notice once", () => {
    const project = stateProject();
    expect(stateField(project, "Change Control")).toBe("strict (from scope feature)");
    expect(stateField(project, "Guard Policy")).toBe("");
    const changed = dispatcher(
      ["engine", "config", "set", "change-control", "relaxed"],
      project,
      { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" },
    );
    expect(changed.status, changed.stderr).toBe(0);
    expect(renameNotices(changed.stderr)).toBe(1);
    // Nobody asked for it, so it is the command's.
    expect(stateField(project, "Guard Policy")).toBe("relaxed (set by a command)");
    expect(stateField(project, "Change Control")).toBe("");
    const retiredRead = utility(["config-get", "change-control"], project);
    expect(retiredRead.status, retiredRead.stderr).toBe(0);
    expect(retiredRead.stdout).toBe("relaxed (set by a command)\n");
    expect(renameNotices(retiredRead.stderr)).toBe(1);
    const currentRead = utility(["config-get", "guard-policy"], project);
    expect(currentRead.stdout).toBe("relaxed (set by a command)\n");
    expect(renameNotices(currentRead.stderr)).toBe(0);
    const listed = utility(["config-list", "--json"], project);
    expect(Object.keys(parseJson<Record<string, string>>(listed.stdout))).not.toContain("change-control");
  });

  test("config get rejects unknown keys and missing workflows", () => {
    const project = stateProject();
    const unknown = utility(["config-get", "scope"], project);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("scope");

    const empty = emptyProject();
    const missing = utility(["config-get", "depth"], empty);
    expect(missing.status).toBe(1);
    expect(stderrError(missing)).toBe(NO_STATE_MESSAGE);
  });

  test("engine config set translates to config-change and legacy top-level spelling is rejected", () => {
    const project = stateProject();

    const setDepth = dispatcher(
      ["engine", "config", "set", "depth", "comprehensive"],
      project,
    );
    expect(setDepth.status).toBe(0);
    expect(stateField(project, "Depth")).toBe("Comprehensive");
    expect(utility(["config-get", "depth"], project).stdout).toBe("Comprehensive\n");

    const legacy = dispatcher(["config-change", "--depth", "minimal"], project);
    expect(legacy.status).toBe(2);
    expect(stateField(project, "Depth")).toBe("Comprehensive");
  });

  test.each([
    ["depth", "minimal", "Depth", "Minimal"],
    ["test-strategy", "comprehensive", "Test Strategy", "Comprehensive"],
    ["review", "advisory", "Review Override", "advisory"],
    // Nobody asked for any of these, so each is the command's.
    ["guard-policy", "relaxed", "Guard Policy", "relaxed (set by a command)"],
    ["guard-policy", "off", "Guard Policy", "off (set by a command)"],
    ["sensors", "off", "Sensors", "off (set by a command)"],
    ["learnings", "off", "Learnings", "off (set by a command)"],
    ["summary-confirmation", "off", "Summary Confirmation", "off (set by a command)"],
  ])("engine config set accepts %s %s as the leading setting", (key, value, field, expected) => {
    const project = stateProject();
    const changed = dispatcher(
      ["engine", "config", "set", key, value],
      project,
      key === "guard-policy" || key === "summary-confirmation" ? { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" } : {},
    );
    expect(changed.status, changed.stderr).toBe(0);
    expect(renameNotices(changed.stderr)).toBe(0);
    expect(stateField(project, field)).toBe(expected);
    expect(utility(["config-get", key], project).stdout).toBe(`${expected}\n`);
  });

  test("guard.plan-approval is the plan approval switch: the setter the agent runs applies it, and engine config set can repeat or restore it", () => {
    const project = stateProject();
    recordHumanPrompt(project, "/aidlc config set guard.plan-approval off");
    const typed = dispatcher(["engine", "config", "set", "guard.plan-approval", "off"], project, FENCE_ENV_CLEAR);
    expect(typed.status, typed.stderr).toBe(0);
    expect(stateField(project, "Plan Approval")).toBe("off (set by you)");
    expect(stateField(project, "Guards Off")).not.toContain("plan-approval");
    const before = readFileSync(seededStateFile(project), "utf-8");
    const unchanged = dispatcher(["engine", "config", "set", "guard.plan-approval", "off"], project, FENCE_ENV_CLEAR);
    expect(unchanged.status, unchanged.stderr).toBe(0);
    expect(unchanged.stdout).toContain("Plan Approval is already off (set by you)");
    expect(readFileSync(seededStateFile(project), "utf-8")).toBe(before);
    expect(utility(["config-get", "guard.plan-approval"], project, FENCE_ENV_CLEAR).stdout).toBe("off (set by you)\n");
    const restored = dispatcher(["engine", "config", "set", "guard.plan-approval", "on"], project, FENCE_ENV_CLEAR);
    expect(restored.status, restored.stderr).toBe(0);
    expect(stateField(project, "Plan Approval")).toBe("on (set by a command)");
    expect(utility(["config-get", "plan-approval"], project, FENCE_ENV_CLEAR).stdout).toBe("on (set by a command)\n");
  });

  test.each(["review-freeze", "state-transition", "reviewer-scope"])(
    "the setter the agent runs applies guard.%s, and engine config set can repeat or restore it",
    (fence) => {
      const project = stateProject();
      const key = `guard.${fence}`;
      recordHumanPrompt(project, `/aidlc config set ${key} off`);
      const typed = dispatcher(["engine", "config", "set", key, "off"], project, FENCE_ENV_CLEAR);
      expect(typed.status, typed.stderr).toBe(0);
      expect(stateField(project, "Guards Off")).toBe(`${fence} (set by you)`);
      const before = readFileSync(seededStateFile(project), "utf-8");
      const unchanged = dispatcher(["engine", "config", "set", key, "off"], project, FENCE_ENV_CLEAR);
      expect(unchanged.status, unchanged.stderr).toBe(0);
      expect(unchanged.stdout).toContain(`The ${fence.replace("reviewer-scope", "reviewer read scope").replaceAll("-", " ")} check is already off`);
      expect(readFileSync(seededStateFile(project), "utf-8")).toBe(before);
      expect(utility(["config-get", key], project, FENCE_ENV_CLEAR).stdout).toBe("off (set by you)\n");
      const restored = dispatcher(["engine", "config", "set", key, "on"], project, FENCE_ENV_CLEAR);
      expect(restored.status, restored.stderr).toBe(0);
      expect(stateField(project, "Guards Off")).toBe("none");
      expect(utility(["config-get", key], project, FENCE_ENV_CLEAR).stdout).toBe("on (default)\n");
    },
  );

  test("the key holder has no per-work switch: config set guard.human-presence is refused and config get still reads it", () => {
    const project = stateProject();
    const refused = dispatcher(["engine", "config", "set", "guard.human-presence", "off"], project, FENCE_ENV_CLEAR);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("Human presence cannot be switched off");
    expect(stateField(project, "Guards Off")).toBe("");
    const direct = utility(["config-change", "--guard.human-presence", "off"], project, FENCE_ENV_CLEAR);
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).toContain("Human presence cannot be switched off");
    expect(utility(["config-get", "guard.human-presence"], project, FENCE_ENV_CLEAR).stdout).toBe("on (default)\n");
  });
});

describe("t231 plugin list and sync handlers", () => {
  test("plugin list reports all enabled when harness selection is absent", () => {
    const project = emptyProject();
    const toolsDir = copiedToolsTree({ harnessDir: ".claude", rulesSubdir: "rules" });
    const result = runCopiedUtility(toolsDir, ["plugin-list", "--json"], project);

    expect(result.status).toBe(0);
    expect(
      parseJson<{ plugins: Array<{ name: string; enabled: boolean }>; selectionActive: boolean }>(result.stdout),
    ).toEqual({
      plugins: [
        { name: "aidlc", enabled: true },
        { name: "test-pro", enabled: true },
      ],
      selectionActive: false,
    });
  });

  test("plugin list reports disabled plugins when harness selection is active", () => {
    const project = emptyProject();
    const toolsDir = copiedToolsTree({ harnessDir: ".claude", rulesSubdir: "rules", plugins: ["test-pro"] });
    const result = runCopiedUtility(toolsDir, ["plugin-list"], project);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Plugin selection: test-pro");
    expect(result.stdout).toContain("aidlc disabled");
    expect(result.stdout).toContain("test-pro enabled");
  });

  test("plugin sync is idempotent with no plugin roots", () => {
    const project = emptyProject();
    const result = utility(["plugin-sync"], project, {
      AIDLC_PLUGIN_ROOT: "",
      CLAUDE_PLUGIN_ROOT: "",
      PLUGIN_ROOT: "",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("no installed plugins; nothing to sync\n");
  });

  test("plugin sync fails when a configured root has no compose hook", () => {
    const project = emptyProject();
    const pluginRoot = tempDir("aidlc-t231-plugin-no-compose-");
    const result = utility(["plugin-sync"], project, {
      AIDLC_PLUGIN_ROOT: pluginRoot,
      CLAUDE_PLUGIN_ROOT: "",
      PLUGIN_ROOT: "",
    });

    expect(result.status).toBe(1);
    expect(stderrError(result)).toContain(pluginRoot);
    expect(stderrError(result)).toContain("missing hooks/compose.ts");
  });

  test("plugin sync names and classifies every unusable configured root", () => {
    const project = emptyProject();
    const composeLessRoot = tempDir("aidlc-t231-plugin-no-compose-");
    const missingRoot = join(tempDir("aidlc-t231-plugin-missing-parent-"), "not-installed");
    const result = utility(["plugin-sync"], project, {
      AIDLC_PLUGIN_ROOT: composeLessRoot,
      CLAUDE_PLUGIN_ROOT: missingRoot,
      PLUGIN_ROOT: "",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(stderrError(result)).toContain(`- ${composeLessRoot}: missing hooks/compose.ts`);
    expect(stderrError(result)).toContain(`- ${missingRoot}: root directory does not exist`);
  });

  test("plugin sync warns about compose-less roots while composing valid roots", () => {
    const project = emptyProject();
    const pluginRoot = tempDir("aidlc-t231-plugin-valid-");
    const skippedRoot = tempDir("aidlc-t231-plugin-no-compose-");
    mkdirSync(join(pluginRoot, "hooks"), { recursive: true });
    writeFileSync(
      join(pluginRoot, "hooks", "compose.ts"),
      [
        "import { writeFileSync } from \"node:fs\";",
        "import { join } from \"node:path\";",
        "const project = process.env.AIDLC_PROJECT_DIR || process.cwd();",
        "writeFileSync(join(project, \"plugin-sync-mixed-marker.txt\"), \"composed\");",
      ].join("\n"),
      "utf-8",
    );

    const result = utility(["plugin-sync"], project, {
      AIDLC_PLUGIN_ROOT: pluginRoot,
      CLAUDE_PLUGIN_ROOT: skippedRoot,
      PLUGIN_ROOT: "",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("plugin sync complete: 1 plugin(s)\n");
    expect(result.stderr).toContain(skippedRoot);
    expect(result.stderr).toContain("missing hooks/compose.ts");
    expect(readFileSync(join(project, "plugin-sync-mixed-marker.txt"), "utf-8")).toBe("composed");
  });

  test("plugin sync runs a discovered compose.ts with harness dir and name", () => {
    const project = emptyProject();
    const pluginRoot = tempDir("aidlc-t231-plugin-");
    mkdirSync(join(pluginRoot, "hooks"), { recursive: true });
    writeFileSync(
      join(pluginRoot, "hooks", "compose.ts"),
      [
        "import { writeFileSync } from \"node:fs\";",
        "import { join } from \"node:path\";",
        "const project = process.env.AIDLC_PROJECT_DIR || process.cwd();",
        "writeFileSync(join(project, \"plugin-sync-marker.txt\"), (process.env.AIDLC_HARNESS_DIR || \"\") + \"|\" + (process.env.AIDLC_HARNESS_NAME || \"\"));",
      ].join("\n"),
      "utf-8",
    );

    const result = utility(["plugin-sync"], project, { AIDLC_PLUGIN_ROOT: pluginRoot });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("plugin sync complete: 1 plugin(s)\n");
    expect(readFileSync(join(project, "plugin-sync-marker.txt"), "utf-8")).toBe(".claude|claude");
  });

  // Its rules merge writes into the project itself, so a link in aidlc/ stops
  // it before anything there changes, with the line plugin sync says.
  test("plugin sync stops before its rules merge writes through a space's linked templates folder", () => {
    const project = emptyProject();
    const memory = join(project, "aidlc", "spaces", "default", "memory");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "team.md"), "# Team practices\n");
    const outside = tempDir("aidlc-t231-outside-");
    writeFileSync(join(outside, "notes.md"), "# Notes kept elsewhere\n");
    const templates = join(memory, "templates");
    symlinkSync(outside, templates, process.platform === "win32" ? "junction" : "dir");
    // Before the tool runs: the link resolves to the folder made here, under the system temp folder.
    expect(realpathSync(templates)).toBe(realpathSync(outside));
    expect(realpathSync(outside).startsWith(realpathSync(tmpdir()))).toBe(true);
    const pluginRoot = tempDir("aidlc-t231-plugin-rules-");
    mkdirSync(join(pluginRoot, ".aidlc-plugin"), { recursive: true });
    writeFileSync(
      join(pluginRoot, ".aidlc-plugin", "plugin.json"),
      `${JSON.stringify({ name: "test-pro", version: "0.1.0" })}\n`,
    );
    mkdirSync(join(pluginRoot, "hooks"), { recursive: true });
    writeFileSync(join(pluginRoot, "hooks", "compose.ts"), "export {};\n", "utf-8");
    mkdirSync(join(pluginRoot, "memory", "templates"), { recursive: true });
    writeFileSync(join(pluginRoot, "memory", "templates", "test-plan.md"), "# Test plan\n\n## Scope\n");

    const result = utility(["plugin-sync"], project, {
      AIDLC_PLUGIN_ROOT: pluginRoot,
      CLAUDE_PLUGIN_ROOT: "",
      PLUGIN_ROOT: "",
    });

    expect(readdirSync(outside)).toEqual(["notes.md"]);
    expect(readFileSync(join(outside, "notes.md"), "utf-8")).toBe("# Notes kept elsewhere\n");
    expect(result.status).toBe(1);
    expect(stderrError(result)).toBe(
      `plugin sync failed for ${pluginRoot}: ${join("aidlc", "spaces")} holds a link, so AI-DLC changed nothing there. ` +
        "Replace the link with a real folder or file, then run this again.",
    );
    expect(existsSync(join(project, "aidlc", "plugin-templates"))).toBe(false);
  });
});

describe("t231 config and update lifecycle routing", () => {
  test("config reaches the dedicated delegate and does not create an intent record on source failure", () => {
    const project = emptyProject();
    const machine = tempDir("aidlc-t231-empty-machine-");
    // Keep this source failure independent of runtimes installed on the host.
    const missingSource = join(project, "missing-runtime");
    const result = run(
      [
        BUN, join(CORE_TOOLS_DIR, "aidlc-init.ts"), "config",
        "--project-dir", project, "--from", missingSource,
      ],
      project,
      {
        // This case needs a missing runtime, regardless of the developer's install.
        AIDLC_INSTALL_ROOT: machine,
        AIDLC_BIN_DIR: join(machine, "bin"),
        AIDLC_RUNTIME_ROOT: "",
      },
    );

    expect(result.status, result.out).toBe(4);
    expect(result.stdout).toContain(`init source does not exist: ${missingSource}`);
    expect(existsSync(join(project, "aidlc", "spaces", "default", "intents"))).toBe(false);
  });

  test("dispatcher config matches its dedicated delegate", () => {
    const project = emptyProject();
    const direct = run(
      [BUN, join(CORE_TOOLS_DIR, "aidlc-init.ts"), "config", "--project-dir", project],
      project,
    );
    const routed = dispatcher(["config"], project);

    expect(routed.status).toBe(direct.status);
    expect(routed.stdout).toBe(direct.stdout);
    expect(routed.stderr).toBe(direct.stderr);
  });

  test("update reaches the lifecycle delegate and upgrade spellings are rejected", () => {
    const project = emptyProject();
    const machine = tempDir("aidlc-t231-update-machine-");
    const env = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
    };
    const direct = run(
      [BUN, join(CORE_TOOLS_DIR, "aidlc-lifecycle.ts"), "update"],
      project,
      env,
    );
    const routed = dispatcher(["update"], project, env);
    const alias = dispatcher(["--upgrade"], project);

    expect(routed.status).toBe(direct.status);
    expect(routed.stdout).toBe(direct.stdout);
    expect(routed.stderr).toBe(direct.stderr);
    expect(routed.status).toBe(3);
    expect(dispatcher(["upgrade"], project).status).toBe(2);
    expect(alias.status).toBe(2);
  });

  test("legacy direct utility upgrade remains an explicit unavailable error", () => {
    const project = emptyProject();
    const result = utility(["upgrade"], project);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("upgrade is not available in this install");
  });
});

describe("t231 emitted plugin hook command", () => {

  test("packaged hook prefers aidlc and propagates its failure without running the fallback", () => {
    const outDir = join(tempDir("aidlc-t231-package-"), "plugin");
    const build = run([BUN, PACKAGE_TS, "plugin", "build", "test-pro", "claude", outDir], REPO_ROOT);
    expect(build.status).toBe(0);

    const hooks = parseJson<{
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    }>(readFileSync(join(outDir, "hooks", "hooks.json"), "utf-8"));
    const command = hooks.hooks.SessionStart[0].hooks[0].command;

    const binDir = tempDir("aidlc-t231-hook-bin-");
    const fallbackMarker = join(binDir, "fallback-ran");
    writeFileSync(join(binDir, "aidlc"), "#!/bin/sh\nexit 23\n");
    writeFileSync(join(binDir, "bun"), `#!/bin/sh\ntouch "${fallbackMarker}"\nexit 0\n`);
    chmodSync(join(binDir, "aidlc"), 0o755);
    chmodSync(join(binDir, "bun"), 0o755);
    const invoked = spawnSync(POSIX_SH, ["-c", command], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: outDir,
      encoding: "utf-8",
      env: {
        ...process.env,
        PATH: [binDir, dirname(POSIX_SH), process.env.PATH ?? ""].join(delimiter),
        CLAUDE_PLUGIN_ROOT: outDir,
        CLAUDE_PROJECT_DIR: outDir,
      },
    });
    expect(invoked.status).toBe(23);
    expect(existsSync(fallbackMarker)).toBe(false);
  });
});
