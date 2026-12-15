// covers: function:resolveAidlcSettings, function:normalizeAidlcSettings, function:settingsDoctorChecks

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsDoctorChecks } from "../../core/tools/aidlc-config-diagnostics.ts";
import { readConfigDiagnosticRecords } from "../../core/tools/aidlc-config-diagnostics.ts";
import { resolveProjectFlag } from "../../core/tools/aidlc-lib.ts";
import {
  AIDLC_SETTINGS_SCHEMA,
  _resetSettingsCacheForTests,
  _settingsCacheStatsForTests,
  localSettingsPath,
  machineSettingsPath,
  modelPolicyForHarness,
  normalizeAidlcSettings,
  projectSettingsPath,
  resolveAidlcSettings,
} from "../../core/tools/aidlc-settings.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const DIST_RELEASE = join(REPO_ROOT, "dist-release");
const temporary: string[] = [];
const originalInstallRoot = process.env.AIDLC_INSTALL_ROOT;

beforeEach(() => {
  _resetSettingsCacheForTests();
});

afterEach(() => {
  _resetSettingsCacheForTests();
  if (originalInstallRoot === undefined) delete process.env.AIDLC_INSTALL_ROOT;
  else process.env.AIDLC_INSTALL_ROOT = originalInstallRoot;
  for (const path of temporary.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function treeSnapshot(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  const snapshot: Record<string, string> = {};
  const visit = (path: string, prefix: string): void => {
    for (const entry of readdirSync(path).sort()) {
      const absolute = join(path, entry);
      const relative = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(absolute).isDirectory()) {
        snapshot[`${relative}/`] = "";
        visit(absolute, relative);
      } else {
        snapshot[relative] = readFileSync(absolute).toString("base64");
      }
    }
  };
  visit(root, "");
  return snapshot;
}

function run(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(BUN, [INIT, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function install(): string {
  const project = temp("aidlc-t298-project-");
  mkdirSync(join(project, ".git"));
  const result = run([
    "config",
    "--project-dir",
    project,
    "--from",
    join(DIST_RELEASE, "claude"),
    "--harness",
    "claude",
    "--mcp",
    "none",
    "--yes",
  ], project);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return project;
}

describe("t298 aidlc.settings hierarchy", () => {
  test("the generated schema ships identically in every harness", () => {
    for (const [harness, harnessDir] of [
      ["claude", ".claude"],
      ["codex", ".codex"],
      ["copilot", ".aidlc"],
      ["cursor", ".cursor"],
      ["kiro", ".kiro"],
      ["kiro-ide", ".kiro"],
      ["opencode", ".aidlc"],
    ]) {
      expect(JSON.parse(readFileSync(
        join(
          REPO_ROOT,
          "dist",
          harness,
          harnessDir,
          "tools",
          "data",
          "aidlc-settings.schema.json",
        ),
        "utf-8",
      ))).toEqual(AIDLC_SETTINGS_SCHEMA);
    }
  });

  test("machine, project, and local merge leaf-by-leaf and cache one read per file", () => {
    const machine = temp("aidlc-t298-machine-");
    const project = temp("aidlc-t298-chain-");
    process.env.AIDLC_INSTALL_ROOT = machine;
    writeJson(machineSettingsPath(), {
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        preset: "thorough",
        agents: {
          architect: {
            model: { claude: "machine/model", codex: "machine/codex" },
          },
        },
      },
      flags: { schemaVersion: 1, swarm: false },
      offline: true,
    });
    writeJson(projectSettingsPath(project), {
      $schema: ".claude/tools/data/aidlc-settings.schema.json",
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        groups: { "writing-up": { effort: "low" } },
        agents: { architect: { effort: "high" } },
      },
      flags: { schemaVersion: 1, defaultScope: "feature" },
    });
    writeJson(localSettingsPath(project), {
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        agents: { architect: { model: { claude: "local/model" } } },
      },
      flags: { schemaVersion: 1, swarm: true },
    });

    const first = resolveAidlcSettings(project);
    const second = resolveAidlcSettings(project);
    expect(second).toEqual(first);
    expect(first.value.offline).toBe(true);
    expect(first.flags).toEqual({
      schemaVersion: 1,
      defaultScope: "feature",
      swarm: true,
    });
    expect(modelPolicyForHarness(first.models, "claude")).toEqual({
      schemaVersion: 1,
      preset: "thorough",
      groups: { "writing-up": { effort: "low" } },
      agents: {
        architect: { model: "local/model", effort: "high" },
      },
    });
    expect(modelPolicyForHarness(first.models, "codex")?.agents?.architect?.model)
      .toBe("machine/codex");
    expect(first.sources["models.preset"]).toBe("machine");
    expect(first.sources["models.groups.writing-up.effort"]).toBe("project");
    expect(first.sources["models.agents.architect.model.claude"]).toBe("local");
    expect(first.sources["flags.swarm"]).toBe("local");
    expect(_settingsCacheStatsForTests()).toEqual({
      entries: 3,
      stats: 3,
      reads: 3,
    });
  });

  test("a bypass any layer records stays on when a nearer layer records another", () => {
    const machine = temp("aidlc-t298-bypass-machine-");
    const project = temp("aidlc-t298-bypass-chain-");
    process.env.AIDLC_INSTALL_ROOT = machine;
    writeJson(machineSettingsPath(), {
      schemaVersion: 1,
      flags: { schemaVersion: 1, bypasses: ["AIDLC_DISABLE_LEARNINGS"] },
    });
    writeJson(projectSettingsPath(project), {
      schemaVersion: 1,
      flags: { schemaVersion: 1, bypasses: ["AIDLC_DISABLE_SENSORS"] },
    });
    writeJson(localSettingsPath(project), {
      schemaVersion: 1,
      flags: {
        schemaVersion: 1,
        swarm: true,
        bypasses: ["AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "AIDLC_DISABLE_SENSORS"],
      },
    });
    const resolved = resolveAidlcSettings(project);
    expect(resolved.flags).toEqual({
      schemaVersion: 1,
      swarm: true,
      bypasses: [
        "AIDLC_DISABLE_LEARNINGS",
        "AIDLC_DISABLE_PLAN_APPROVAL_GUARD",
        "AIDLC_DISABLE_SENSORS",
      ],
    });
    // Each switch names the nearest file that records it.
    expect(resolved.sources["flags.bypasses.AIDLC_DISABLE_LEARNINGS"]).toBe("machine");
    expect(resolved.sources["flags.bypasses.AIDLC_DISABLE_SENSORS"]).toBe("local");
    expect(resolved.sources["flags.bypasses.AIDLC_DISABLE_PLAN_APPROVAL_GUARD"]).toBe("local");
  });

  // The files are written as text: in source, a "__proto__" key in an object
  // literal sets the prototype instead of making the key JSON.parse makes.
  test("a __proto__ key in a settings file changes no object but is left out of the merged settings", () => {
    const machine = temp("aidlc-t298-proto-machine-");
    const project = temp("aidlc-t298-proto-chain-");
    process.env.AIDLC_INSTALL_ROOT = machine;
    const switches = ["AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "AIDLC_DISABLE_REVIEW_FREEZE_HOOK", "AIDLC_DISABLE_REVIEWER_SCOPE_HOOK"];
    const carried = `"__proto__":{"bypasses":${JSON.stringify(switches)},"polluted":"yes","nested":{"deep":1}}`;
    writeFileSync(
      projectSettingsPath(project),
      `{"schemaVersion":1,"flags":{"schemaVersion":1,"swarm":true,"statuslineReplaced":{"type":"command","command":"mine.sh",${carried}}}}\n`,
    );
    writeFileSync(
      localSettingsPath(project),
      `{"schemaVersion":1,"flags":{"schemaVersion":1,"statuslineReplaced":{${carried}}}}\n`,
    );
    const plain = {} as Record<string, unknown>;
    try {
      const resolved = resolveAidlcSettings(project);
      for (const name of ["bypasses", "polluted", "nested"]) {
        expect(Object.hasOwn(Object.prototype, name), name).toBe(false);
        expect(plain[name], name).toBeUndefined();
      }
      // No switch is recorded, and the status line keeps the keys that are its own.
      expect(resolved.flags).toEqual({
        schemaVersion: 1,
        swarm: true,
        statuslineReplaced: { type: "command", command: "mine.sh" },
      });
      expect(Object.keys(resolved.flags?.statuslineReplaced ?? {}).sort()).toEqual(["command", "type"]);
      expect(resolved.flags?.bypasses).toBeUndefined();
      expect(Object.keys(resolved.sources).filter((path) => path.includes("__proto__"))).toEqual([]);
      // What a guard asks: none of the named checks reads as switched off.
      for (const name of switches) expect(resolveProjectFlag(name, {}, project), name).toBeUndefined();
    } finally {
      // A failing run must not leave the names on every object for the tests after it.
      for (const name of ["bypasses", "polluted", "nested"]) delete (Object.prototype as Record<string, unknown>)[name];
    }
  });

  test("$schema is tolerated while unknown and machine-only project keys fail closed", () => {
    expect(
      AIDLC_SETTINGS_SCHEMA.properties.flags.properties.questionRetentionDays,
    ).toEqual({ type: "integer", minimum: 1 });
    expect(normalizeAidlcSettings({
      $schema: "aidlc-settings.schema.json",
      schemaVersion: 1,
      flags: {
        schemaVersion: 1,
        swarm: true,
        questionRetentionDays: 30,
      },
    }, "project", "/repo/aidlc.settings.json").$schema).toBe(
      "aidlc-settings.schema.json",
    );
    for (const questionRetentionDays of [0, -1, 1.5, "30"]) {
      expect(() => normalizeAidlcSettings({
        schemaVersion: 1,
        flags: { schemaVersion: 1, questionRetentionDays },
      }, "project", "/repo/aidlc.settings.json")).toThrow(
        "questionRetentionDays must be a positive integer",
      );
    }
    expect(() => normalizeAidlcSettings({
      schemaVersion: 1,
      mystery: true,
    }, "project", "/repo/aidlc.settings.json")).toThrow("unknown key");
    expect(() => normalizeAidlcSettings({
      schemaVersion: 1,
      offline: true,
    }, "local", "/repo/aidlc.settings.local.json")).toThrow(
      machineSettingsPath(),
    );
    expect(() => normalizeAidlcSettings({
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        agents: { architect: { model: "not-keyed" } },
      },
    }, "project", "/repo/aidlc.settings.json")).toThrow(
      "must be an object keyed by harness",
    );
  });

  test("mutations require a target, local creation adds gitignore once, and policy leaves harness data", () => {
    const project = install();
    const env = { AIDLC_RUNTIME_ROOT: DIST_RELEASE };
    const missingTarget = run([
      "config",
      "flags",
      "--project-dir",
      project,
      "--swarm",
      "on",
      "--yes",
    ], project, env);
    expect(missingTarget.status).toBe(2);
    expect(missingTarget.stdout).toContain("--local, --project, or --global");

    const local = run([
      "config",
      "flags",
      "--project-dir",
      project,
      "--local",
      "--swarm",
      "on",
      "--yes",
    ], project, env);
    expect(local.status, local.stdout + local.stderr).toBe(0);
    expect(existsSync(localSettingsPath(project))).toBe(true);
    const gitignore = readFileSync(join(project, ".gitignore"), "utf-8");
    expect(gitignore.split(/\r?\n/).filter((line) =>
      line === "aidlc.settings.local.json"
    )).toHaveLength(1);
    const localAgain = run([
      "config",
      "flags",
      "--project-dir",
      project,
      "--local",
      "--hook-debug",
      "on",
      "--yes",
    ], project, env);
    expect(localAgain.status, localAgain.stdout + localAgain.stderr).toBe(0);
    expect(readFileSync(join(project, ".gitignore"), "utf-8")).toBe(gitignore);

    const projectWrite = run([
      "config",
      "models",
      "--project-dir",
      project,
      "--project",
      "--agent",
      "architect",
      "--effort",
      "high",
      "--model",
      "vendor/model",
      "--yes",
    ], project, env);
    expect(projectWrite.status, projectWrite.stdout + projectWrite.stderr).toBe(0);
    const projectFile = JSON.parse(
      readFileSync(projectSettingsPath(project), "utf-8"),
    );
    expect(projectFile.models.agents.architect.model).toEqual({
      claude: "vendor/model",
    });
    const harnessData = JSON.parse(
      readFileSync(
        join(project, ".claude", "tools", "data", "harness.json"),
        "utf-8",
      ),
    );
    expect(harnessData.models).toBeUndefined();
    expect(harnessData.flags).toBeUndefined();
    expect(() => readConfigDiagnosticRecords(join(project, ".claude"))).not
      .toThrow();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("question retention records per layer and unlimited clears only its layer value", () => {
    const machine = temp("aidlc-t298-retention-machine-");
    const project = install();
    const env = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
    };
    process.env.AIDLC_INSTALL_ROOT = machine;
    for (const [target, value] of [
      ["--global", "90"],
      ["--project", "60"],
      ["--local", "30"],
    ] as const) {
      const result = run([
        "config",
        "flags",
        "--project-dir",
        project,
        target,
        "--question-retention-days",
        value,
        ...(target === "--local" ? ["--swarm", "on"] : []),
        "--yes",
      ], project, env);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }

    expect(JSON.parse(readFileSync(
      machineSettingsPath(),
      "utf-8",
    )).flags.questionRetentionDays).toBe(90);
    expect(JSON.parse(readFileSync(
      projectSettingsPath(project),
      "utf-8",
    )).flags.questionRetentionDays).toBe(60);
    expect(JSON.parse(readFileSync(
      localSettingsPath(project),
      "utf-8",
    )).flags).toEqual({
      schemaVersion: 1,
      swarm: true,
      questionRetentionDays: 30,
    });
    _resetSettingsCacheForTests();
    expect(resolveAidlcSettings(project).flags?.questionRetentionDays).toBe(30);
    expect(resolveAidlcSettings(project).sources["flags.questionRetentionDays"])
      .toBe("local");

    const cleared = run([
      "config",
      "flags",
      "--project-dir",
      project,
      "--local",
      "--question-retention-days",
      "unlimited",
      "--yes",
    ], project, env);
    expect(cleared.status, cleared.stdout + cleared.stderr).toBe(0);
    expect(JSON.parse(readFileSync(
      localSettingsPath(project),
      "utf-8",
    )).flags).toEqual({
      schemaVersion: 1,
      swarm: true,
    });
    expect(JSON.parse(readFileSync(
      projectSettingsPath(project),
      "utf-8",
    )).flags.questionRetentionDays).toBe(60);
    expect(JSON.parse(readFileSync(
      machineSettingsPath(),
      "utf-8",
    )).flags.questionRetentionDays).toBe(90);
    _resetSettingsCacheForTests();
    expect(resolveAidlcSettings(project).flags).toEqual({
      schemaVersion: 1,
      swarm: true,
      questionRetentionDays: 60,
    });
    expect(resolveAidlcSettings(project).sources["flags.questionRetentionDays"])
      .toBe("project");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a first harness install applies already-committed project policy", () => {
    const project = temp("aidlc-t298-preconfigured-");
    mkdirSync(join(project, ".git"));
    writeJson(projectSettingsPath(project), {
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        groups: { reviewing: { effort: "xhigh" } },
      },
      flags: {
        schemaVersion: 1,
        defaultScope: "poc",
      },
    });
    const result = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--mcp",
      "none",
      "--yes",
    ], project);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(
      join(project, ".claude", "agents", "aidlc-product-lead-agent.md"),
      "utf-8",
    )).toContain("effort: xhigh");
    expect(JSON.parse(
      readFileSync(join(project, ".claude", "settings.json"), "utf-8"),
    ).env.AWS_AIDLC_DEFAULT_SCOPE).toBe("poc");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("outside a project the global target is inferred", () => {
    const machine = temp("aidlc-t298-global-");
    const outside = temp("aidlc-t298-outside-");
    const result = run([
      "config",
      "flags",
      "--swarm",
      "on",
      "--yes",
    ], outside, {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(
      readFileSync(join(machine, "aidlc.settings.json"), "utf-8"),
    ).flags.swarm).toBe(true);
    const models = run([
      "config",
      "models",
      "--preset",
      "minimal",
      "--yes",
    ], outside, {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    });
    expect(models.status, models.stdout + models.stderr).toBe(0);
    const machineFile = JSON.parse(
      readFileSync(join(machine, "aidlc.settings.json"), "utf-8"),
    );
    expect(machineFile.flags.swarm).toBe(true);
    expect(machineFile.models.preset).toBe("minimal");
    expect(existsSync(projectSettingsPath(outside))).toBe(false);
  });

  test("settings-only inspection rejects mutations and harness reset preserves peers", () => {
    const machine = temp("aidlc-t298-multi-harness-");
    const outside = temp("aidlc-t298-multi-harness-outside-");
    const settingsPath = join(machine, "aidlc.settings.json");
    writeJson(settingsPath, {
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        agents: {
          architect: {
            effort: "high",
            model: {
              claude: "claude-special",
              codex: "codex-special",
            },
          },
        },
      },
    });
    const env = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    };
    const before = readFileSync(settingsPath, "utf-8");
    const conflict = run([
      "config",
      "models",
      "--project-dir",
      outside,
      "--global",
      "--show",
      "--preset",
      "minimal",
      "--yes",
    ], outside, env);
    expect(conflict.status).toBe(2);
    expect(conflict.stdout).toContain("cannot be combined with models mutations");
    expect(readFileSync(settingsPath, "utf-8")).toBe(before);

    const reset = run([
      "config",
      "models",
      "--project-dir",
      outside,
      "--global",
      "--harness",
      "claude",
      "--reset",
      "--yes",
    ], outside, env);
    expect(reset.status, reset.stdout + reset.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).models).toEqual({
      schemaVersion: 1,
      agents: {
        architect: {
          model: { codex: "codex-special" },
        },
      },
    });
  });

  test("settings-only and installed flags reject every reset mutation identically", () => {
    const machine = temp("aidlc-t298-reset-machine-");
    const outside = temp("aidlc-t298-reset-outside-");
    const installed = install();
    const settingsPath = join(machine, "aidlc.settings.json");
    writeJson(settingsPath, {
      schemaVersion: 1,
      flags: {
        schemaVersion: 1,
        swarm: false,
        bypasses: ["AIDLC_SKIP_ARTIFACT_GUARD"],
      },
    });
    const env = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
    };
    const mutations: Array<[string, string[]]> = [
      ["--default-scope", ["--default-scope", "poc"]],
      ["--swarm", ["--swarm", "on"]],
      ["--hook-debug", ["--hook-debug", "on"]],
      ["--sensor-timeout-ms", ["--sensor-timeout-ms", "1234"]],
      [
        "--question-retention-days",
        ["--question-retention-days", "30"],
      ],
      ["--bypass", ["--bypass", "AIDLC_SKIP_ARTIFACT_GUARD"]],
      ["--clear-bypass", ["--clear-bypass", "AIDLC_SKIP_ARTIFACT_GUARD"]],
    ];
    const machineBefore = readFileSync(settingsPath, "utf-8");
    const outsideBefore = treeSnapshot(outside);
    const installedBefore = treeSnapshot(installed);
    for (const [flag, tokens] of mutations) {
      const outsideResult = run([
        "config",
        "flags",
        "--project-dir",
        outside,
        "--global",
        "--reset",
        ...tokens,
        "--yes",
      ], outside, env);
      const installedResult = run([
        "config",
        "flags",
        "--project-dir",
        installed,
        "--global",
        "--reset",
        ...tokens,
        "--yes",
      ], installed, env);
      expect(outsideResult.status, flag).toBe(2);
      expect(installedResult.status, flag).toBe(2);
      expect(outsideResult.stdout.replaceAll("bun .claude/tools/aidlc.ts", withCopyLaunchOptions("bun .claude/tools/aidlc.ts")), flag)
        .toBe(installedResult.stdout);
      expect(outsideResult.stderr, flag).toBe(installedResult.stderr);
      expect(outsideResult.stdout + outsideResult.stderr, flag).toContain(
        `--reset cannot be combined with ${flag}`,
      );
    }
    expect(readFileSync(settingsPath, "utf-8")).toBe(machineBefore);
    expect(treeSnapshot(outside)).toEqual(outsideBefore);
    expect(treeSnapshot(installed)).toEqual(installedBefore);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("doctor reports a git-tracked local settings file", () => {
    const project = temp("aidlc-t298-tracked-");
    spawnSync("git", ["init", "-q"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project });
    writeJson(localSettingsPath(project), {
      schemaVersion: 1,
      flags: { schemaVersion: 1, swarm: true },
    });
    spawnSync("git", ["add", "aidlc.settings.local.json"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project });
    const checks = settingsDoctorChecks(project);
    expect(checks).toContainEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: expect.stringContaining("git-tracked"),
    }));
  });
});
