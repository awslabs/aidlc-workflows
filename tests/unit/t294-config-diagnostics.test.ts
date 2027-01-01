import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { delimiter, join, posix, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { cleanupTestProject, createOrchestrationTestProject, REPO_ROOT } from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../core/tools/aidlc-audit.ts";
import { sha256Bytes } from "../../core/tools/aidlc-distribution.ts";
import { hooksHealthReadDir } from "../../core/tools/aidlc-lib.ts";
import { EARLIER_KIRO_IDE_DROPS } from "../harness/earlier-kiro-plugin-drops.ts";
import { doctorCommandLines, vscodeVisibleOutput } from "../harness/vscode-output-trim.ts";
import {
  applyConfigDiagnosticRecords,
  cliVersionShown,
  codexTrustIssues,
  copilotCliTrust,
  copilotConfigPath,
  copilotFolderTrusted,
  copilotTrustedFolderKey,
  copilotTrustIssues,
  deriveNonInteractivePath,
  detectAwsCredentials,
  frameworkFilesDoctorCheck,
  harnessOwnsModelAccess,
  insideGitRepository,
  instructionFileDoctorCheck,
  normalizeProvidersRecord,
  postApplyOutstandingActions,
  shellOnlyRuntimes,
  preserveKiroMcpRegion,
  probeHarnessCli,
  probeRuntime,
  providerDoctorCheck,
  providerFiles,
  providerIssues,
  readConfigDiagnosticRecords,
  reconcileProviderActions,
  resolveExecutableOnPath,
  runtimeDoctorChecks,
  runtimeIssues,
  vscodeRequestCapDoctorCheck,
  vscodeWorkspaceRequestCapDoctorCheck,
  trustStatus,
  workspaceSiblingDoctorCheck,
  workspaceSiblingIssues,
  type ConfigDiagnosticRecords,
  type ProvidersRecord,
} from "../../core/tools/aidlc-config-diagnostics.ts";
import { cmdScriptLaunch } from "../../core/tools/aidlc-executable-path.ts";
import { addRootBlocks } from "../../core/tools/aidlc-includes.ts";
import { collectDoctorReport, firingHooksLastFired, kiroDisabledHookChecks } from "../../core/tools/aidlc-utility.ts";
import * as runtimePaths from "../../core/tools/aidlc-runtime-paths.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const DIST = join(REPO_ROOT, "dist");
const DIST_RELEASE = join(REPO_ROOT, "dist-release");
const temporary: string[] = [];

// Each case owns its installations. Release them before the next case rather
// than retaining every copied runtime until the entire file finishes.
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(object[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function run(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): { status: number; stdout: string; stderr: string } {
  // Keep the host's active runtime out of fixture source selection.
  const machine = temp("aidlc-t294-machine-");
  const result = spawnSync(BUN, [INIT, ...args], {
    cwd,
    env: {
      ...process.env,
      AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"),
      AIDLC_BIN_DIR: join(machine, "bin"),
      // The status line choice reads the person's own Claude Code and Codex
      // settings (#1407); a fixture's are empty folders, never the host's.
      CLAUDE_CONFIG_DIR: join(machine, "claude"),
      CODEX_HOME: join(machine, "codex"),
      AIDLC_MANAGED_SETTINGS_PATH: join(machine, "managed-settings.json"),
      ...env,
    },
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

function install(harness: string, source = join(DIST_RELEASE, harness)): string {
  const project = temp(`aidlc-t294-${harness}-`);
  mkdirSync(join(project, ".git"));
  const result = run([
    "config",
    "--project-dir",
    project,
    "--from",
    source,
    "--harness",
    typedHarnessName(harness),
    "--mcp",
    "defaults",
    "--yes",
  ], project);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return project;
}

// A Codex release as releases before #1407 shipped it, with AI-DLC's status
// line in the shared config: the refresh cases below move an AI-DLC array value
// between releases, and status_line is the one such value.
const OLD_CODEX_TUI_BLOCK =
  "\n# Statusline (D-6): predefined item IDs only; task-progress is fed by the\n" +
  "# update_plan tool, which the orchestrator skill keeps current per stage.\n" +
  '[tui]\nstatus_line = ["model-with-reasoning", "git-branch", "task-progress", "context-used"]\n';
function codexTuiRelease(): string {
  const source = temp("aidlc-t294-codex-tui-release-");
  cpSync(join(DIST_RELEASE, "codex"), source, { recursive: true });
  const path = join(source, ".codex", "config.toml");
  writeFileSync(path, `${readFileSync(path, "utf-8")}${OLD_CODEX_TUI_BLOCK}`);
  return source;
}

function runtimeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AIDLC_RUNTIME_ROOT: DIST_RELEASE,
    // Host active-version runtimes must not join this fixture's source discovery.
    AIDLC_INSTALL_ROOT: temp("aidlc-t294-runtime-machine-"),
    AWS_ACCESS_KEY_ID: "test-access",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    ...extra,
  };
}

// The legacy Bedrock block sat among the shipped config's top-level keys with
// its aws table last before the first table header. Insert a synthesized block
// there, after developer_instructions and every other top-level key the current
// shipped config carries (tool_output_token_limit), so no shipped key lands
// inside the legacy table in TOML terms and the file models a real upgrade.
function withLegacyCodexProviderBlock(config: string, block: string): string {
  const developerInstructions =
    /^[\t ]*developer_instructions[\t ]*=[\t ]*'''[\s\S]*?'''[\t ]*(?:\r?\n|$)/m
      .exec(config);
  // sandbox_mode is a root key, not part of a model_providers table:
  // https://developers.openai.com/codex/config-reference/#sandbox_mode
  // Insert after all root assignments, skipping headers inside onboarding text.
  const afterInstructions = developerInstructions
    ? developerInstructions.index + developerInstructions[0].length
    : 0;
  const table = /^[\t ]*\[/m.exec(config.slice(afterInstructions));
  const insertion = table ? afterInstructions + table.index : config.length;
  return config.slice(0, insertion) + block + config.slice(insertion);
}

// Rewrites both aws-mcp region arguments of a Kiro CLI mcp.json text. Built from
// regex literals and templates rather than quoted endpoint strings, which the
// repository's secret scanner otherwise reads as an API key assignment.
function withMcpRegion(text: string, region: string): string {
  return text
    .replaceAll(/aws-mcp\.[a-z0-9-]+\.api\.aws/g, `aws-mcp.${region}.api.aws`)
    .replaceAll(/AWS_REGION=[a-z0-9-]+/g, `AWS_REGION=${region}`);
}

function writeExecutable(path: string): void {
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function hookPathEnv(command?: "aidlc" | "bun"): NodeJS.ProcessEnv {
  const bin = temp("aidlc-t294-hook-path-");
  if (process.platform === "win32") {
    writeFileSync(
      join(bin, "powershell.cmd"),
      `@echo off\r\necho ${bin}\r\n`,
      "utf-8",
    );
  } else {
    writeFileSync(
      join(bin, "getconf"),
      `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(bin)}\n`,
      { mode: 0o755 },
    );
  }
  if (command) {
    if (process.platform === "win32") {
      writeFileSync(join(bin, `${command}.cmd`), "@exit /b 0\r\n", "utf-8");
    } else {
      for (const name of [command, `${command}.exe`, `${command}.cmd`]) {
        writeExecutable(join(bin, name));
      }
    }
  }
  return {
    PATH: bin,
    ...(process.platform === "win32" ? {} : { SystemRoot: "" }),
  };
}

function emptyRecords(providers: ProvidersRecord | null): ConfigDiagnosticRecords {
  return {
    runtime: null,
    providers,
    trust: null,
    project: null,
  };
}

describe("t294 config section dispatch", () => {
  test("all four config sections are addressable and unknown sections list all four", () => {
    for (const section of ["models", "runtime", "providers", "trust"]) {
      const result = run(["config", section, "--help"], REPO_ROOT);
      expect(result.status, section).toBe(0);
      expect(result.stdout, section).toContain(
        `bun .claude/tools/aidlc.ts config ${section}`,
      );
    }
    const project = temp("aidlc-t294-unknown-");
    mkdirSync(join(project, ".git"));
    const unknown = run([
      "config",
      "diagnostics",
      "--project-dir",
      project,
    ], project);
    expect(unknown.status).toBe(2);
    expect(unknown.stdout).toContain(
      "valid sections: models, runtime, providers, trust, flags, project",
    );
    expect(existsSync(join(project, ".claude"))).toBe(false);

    const trustRuntimeFlag = run([
      "config",
      "trust",
      "--record-paths",
      "--project-dir",
      project,
    ], project);
    expect(trustRuntimeFlag.status).toBe(2);
    expect(trustRuntimeFlag.stdout).toContain(
      "unknown trust option --record-paths",
    );

    const runtimeTrustFlag = run([
      "config",
      "runtime",
      "--acknowledge",
      "--project-dir",
      project,
    ], project);
    expect(runtimeTrustFlag.status).toBe(2);
    expect(runtimeTrustFlag.stdout).toContain(
      "unknown runtime option --acknowledge",
    );
  });
});

describe("t294 runtime diagnostics", () => {
  // The injected platform selects Linux configuration sources; the returned
  // PATH and filesystem resolver still use this process's native path format.
  const linuxBaseline = ["/bin", "/usr/bin"].join(delimiter);

  test("baseline, interactive-only, and absent PATH cases are hermetic", () => {
    const project = temp("aidlc-t294-runtime-probe-");
    const hooks = join(project, ".claude", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(project, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{
            hooks: [{
              command: "bun .claude/tools/aidlc.ts engine hook continue-workflow",
            }],
          }],
        },
      }),
    );
    const baselineBin = join(project, "baseline-bin");
    const interactiveBin = join(project, "interactive-bin");
    mkdirSync(baselineBin);
    mkdirSync(interactiveBin);
    writeExecutable(join(baselineBin, "bun"));
    writeExecutable(join(interactiveBin, "bun"));

    const found = probeRuntime(project, ".claude", "claude", {
      baselinePath: baselineBin,
      interactivePath: interactiveBin,
      which(command, pathValue) {
        const path = join(pathValue, command);
        return existsSync(path) ? path : null;
      },
      run: () => ({ status: 0, stdout: "2.0.0\n" }),
    });
    expect(found.binaries.find((item) => item.name === "bun"))
      .toEqual(expect.objectContaining({
        status: "found",
        baselinePath: join(baselineBin, "bun"),
      }));

    const interactiveOnly = probeRuntime(project, ".claude", "claude", {
      baselinePath: join(project, "empty"),
      interactivePath: interactiveBin,
      which(command, pathValue) {
        const path = join(pathValue, command);
        return existsSync(path) ? path : null;
      },
      run: () => ({ status: 0, stdout: "2.0.0\n" }),
    });
    expect(interactiveOnly.binaries.find((item) => item.name === "bun"))
      .toEqual(expect.objectContaining({
        status: "interactive-only",
        interactivePath: join(interactiveBin, "bun"),
      }));
    expect(runtimeIssues(interactiveOnly)[0].message).toContain(
      "resolves only through the interactive PATH",
    );
    // Setup lists no step for it: started from a terminal, the hooks find it.
    expect(postApplyOutstandingActions(project, ".claude", "claude", {
      skipSections: ["trust", "providers"],
      runtime: {
        baselinePath: join(project, "empty"),
        interactivePath: interactiveBin,
        which(command, pathValue) {
          const path = join(pathValue, command);
          return existsSync(path) ? path : null;
        },
        run: () => ({ status: 0, stdout: "2.0.0\n" }),
      },
    })).toEqual([]);
    // The setup check names it instead, with where to start the harness.
    expect(shellOnlyRuntimes(project, ".claude", "claude", {
      baselinePath: join(project, "empty"),
      interactivePath: interactiveBin,
      which(command, pathValue) {
        const path = join(pathValue, command);
        return existsSync(path) ? path : null;
      },
      run: () => ({ status: 0, stdout: "2.0.0\n" }),
    })).toContain("bun");

    const absent = probeRuntime(project, ".claude", "claude", {
      baselinePath: join(project, "empty"),
      interactivePath: join(project, "also-empty"),
      which: () => null,
      run: () => ({ status: 0, stdout: "2.0.0\n" }),
    });
    expect(absent.binaries.find((item) => item.name === "bun")?.status).toBe(
      "missing",
    );
  });

  // A skill only names commands for the agent, so what the projection runs on
  // is read from its hooks, agents and settings.
  test("a skill that names the installed command does not make a copy project need it", () => {
    const project = temp("aidlc-t294-runtime-skill-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    const skill = join(project, ".claude", "skills", "aidlc-own", "SKILL.md");
    mkdirSync(join(skill, ".."), { recursive: true });
    writeFileSync(skill, "Run `aidlc engine status` to see where the work stands.\n");
    const required = (): Record<string, boolean> => Object.fromEntries(
      probeRuntime(project, ".claude", "claude", { includeHarnessCli: false, baselinePath: "", which: () => null })
        .binaries.map((binary) => [binary.name, binary.required]),
    );
    expect(required()).toEqual({ bun: true, aidlc: false });
    // The same words in an agent file are read.
    writeFileSync(join(project, ".claude", "agents", "aidlc-own-agent.md"), readFileSync(skill));
    expect(required()).toEqual({ bun: true, aidlc: true });
  });

  // The doctor row reported bun "interactive-only" while the project's hooks
  // were running through it, and an agent took that as the person's PATH being
  // broken. Hooks that fire settle it; without them the row says what it saw.
  function interactiveOnlyProject(): { project: string; runtime: Parameters<typeof probeRuntime>[3] } {
    const project = temp("aidlc-t294-runtime-row-");
    // The shipped projection marker makes .claude an installed harness.
    cpSync(join(DIST, "claude", ".claude", "tools", "data"), join(project, ".claude", "tools", "data"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ command: "bun .claude/tools/aidlc.ts engine hook continue-workflow" }] }] },
    }));
    const interactiveBin = join(project, "interactive-bin");
    mkdirSync(interactiveBin);
    writeExecutable(join(interactiveBin, "bun"));
    return {
      project,
      runtime: {
        baselinePath: join(project, "empty"),
        interactivePath: interactiveBin,
        which(command, pathValue) {
          const path = join(pathValue, command);
          return existsSync(path) ? path : null;
        },
        run: () => ({ status: 0, stdout: "2.0.0\n" }),
      },
    };
  }

  test("a bun found only on this shell's PATH passes while the project's hooks are firing", () => {
    const { project, runtime } = interactiveOnlyProject();
    const row = runtimeDoctorChecks(project, ".claude", { runtime, hooksLastFired: "2026-10-02T01:23:45Z" })
      .find((check) => check.label.startsWith("Runtime hook PATH: bun "));
    expect(row).toEqual({
      pass: true,
      label: `Runtime hook PATH: bun -> ${join(project, "interactive-bin", "bun")} (this project's hooks found it; last fired 2026-10-02T01:23:45Z)`,
    });
  });

  test("without firing hooks it warns with what it saw, and rc file edits are not the fix", () => {
    const { project, runtime } = interactiveOnlyProject();
    const row = runtimeDoctorChecks(project, ".claude", { runtime })
      .find((check) => check.label.startsWith("Runtime hook PATH: bun "));
    expect(row?.pass).toBe(false);
    expect(row?.severity).toBe("warn");
    expect(row?.label).toBe(
      `Runtime hook PATH: bun is on this shell's PATH (${join(project, "interactive-bin", "bun")}) but not on the system-wide PATH`,
    );
    if (process.platform !== "win32") {
      expect(row?.fix).toContain("Nothing needs changing when you start Claude Code from a terminal: it hands that terminal's PATH to AI-DLC's hooks.");
      // The person's tool by name, never AI-DLC's own words for how it ships.
      expect(row?.fix).not.toContain("harness");
      expect(row?.fix).not.toContain("copy-channel");
      // The directory named is the one bun was found in, not a default.
      expect(row?.fix).toContain(`add ${join(project, "interactive-bin")} to `);
      expect(row?.fix).toContain("Editing .bashrc or .zshrc does not change this check.");
    }
    // The old wording asserted a fault it had not observed; it stays gone.
    for (const check of runtimeDoctorChecks(project, ".claude", { runtime })) {
      expect(check.label).not.toContain("is interactive-only at");
    }
    expect(readFileSync(join(REPO_ROOT, "docs", "guide", "12-cli-commands.md"), "utf-8"))
      .not.toContain("is interactive-only at");
  });

  test("the doctor reads firing hooks from fresh heartbeats only", () => {
    const project = createOrchestrationTestProject();
    try {
      const health = hooksHealthReadDir(project);
      // No heartbeat yet: no evidence.
      expect(firingHooksLastFired(project)).toBeUndefined();
      appendAuditEntry("STAGE_STARTED", { Stage: "requirements-analysis" }, project);
      const fresh = new Date().toISOString();
      mkdirSync(health, { recursive: true });
      writeFileSync(join(health, "session-start.last"), `${fresh}\n`);
      expect(firingHooksLastFired(project)).toBe(fresh);
      // An older heartbeat names no launch, even with no progress since: a
      // later launch (a dock-started harness) may not find the runtime.
      expect(firingHooksLastFired(project, Date.parse(fresh) + 11 * 60 * 1000)).toBeUndefined();
      // That launch closed, and the one running now (reopened from the dock)
      // has not started its hooks: its recent heartbeats no longer count.
      const closed = new Date(Date.parse(fresh) + 1000).toISOString();
      writeFileSync(join(health, "validate-state.last"), `${fresh}\n`);
      writeFileSync(join(health, "session-end.last"), `${closed}\n`);
      expect(firingHooksLastFired(project, Date.parse(closed))).toBeUndefined();
      // The next launch's session-start fired: its hooks found the runtime.
      const reopened = new Date(Date.parse(closed) + 1000).toISOString();
      writeFileSync(join(health, "session-start.last"), `${reopened}\n`);
      expect(firingHooksLastFired(project, Date.parse(reopened))).toBe(reopened);
      // The workflow advanced long after the newest heartbeat: hooks stopped.
      rmSync(join(health, "validate-state.last"));
      rmSync(join(health, "session-end.last"));
      writeFileSync(join(health, "session-start.last"), "2026-01-01T00:00:00.000Z\n");
      expect(firingHooksLastFired(project)).toBeUndefined();
    } finally {
      cleanupTestProject(project);
    }
  });

  // getconf PATH is glibc's compile-time _CS_PATH (/bin:/usr/bin on the Debian
  // family), so a Linux baseline built from it alone can never contain the
  // directories the remediation tells the user to add. The login-independent
  // sources are pam_env's /etc/environment, login.defs ENV_PATH, and
  // environment.d; the probe reads them under the injected systemRoot.
  test("Linux baseline PATH includes /etc/environment, login.defs, and environment.d entries", () => {
    const root = temp("aidlc-t294-system-root-");
    // Linux PATH records cannot contain a Windows drive colon. Keep logical
    // Linux paths separate from the native directories holding the fixtures.
    const home = "/home/aidlc-fixture";
    const configHome = temp("aidlc-t294-system-home-");
    mkdirSync(join(root, "etc", "environment.d"), { recursive: true });
    mkdirSync(join(configHome, "environment.d"), { recursive: true });
    writeFileSync(
      join(root, "etc", "environment"),
      'PATH="/usr/local/bin:/opt/from-environment/bin" # site\nLANG=C.UTF-8\n',
    );
    writeFileSync(
      join(root, "etc", "login.defs"),
      "# comment\nENV_SUPATH\tPATH=/usr/local/sbin:/sbin\nENV_PATH\tPATH=/usr/bin:/opt/from-login-defs/bin\nENV_PATH /opt/bare/bin:/usr/bin\n",
    );
    writeFileSync(
      join(root, "etc", "environment.d", "50-site.conf"),
      [
        "PATH=$PATH:/opt/from-environment-d/bin\nPATH=/opt/foo/bin$",
        "{PATH:+:$PATH}\nTOOLCHAIN=gcc\nPATH=/opt/$TOOLCHAIN/bin:$PATH\nPATH=/opt/x$",
        "{PATH}\nPATH=$",
        "{PATH:+$PATH:}/opt/lead/bin\n",
      ].join(""),
    );
    writeFileSync(
      join(configHome, "environment.d", "10-user.conf"),
      [
        "PATH=$",
        "{PATH}:/opt/from-user-environment-d/bin\nPATH=$HOME/.local/bin:$PATH\nPATH=$",
        "{HOME}/bin\nEDITOR=vi\n",
      ].join(""),
    );
    const baseline = deriveNonInteractivePath({
      platform: "linux",
      systemRoot: root,
      home,
      env: { XDG_CONFIG_HOME: configHome },
      run: () => ({ status: 0, stdout: `${linuxBaseline}\n` }),
    });
    const entries = baseline.split(delimiter);
    expect(entries.slice(0, 2)).toEqual(["/bin", "/usr/bin"]);
    expect(entries).toEqual(expect.arrayContaining([
      "/usr/local/bin",
      "/opt/from-environment/bin",
      "/opt/from-login-defs/bin",
      "/opt/bare/bin",
      "/opt/from-environment-d/bin",
      "/opt/from-user-environment-d/bin",
      "/opt/foo/bin",
      "/opt/lead/bin",
      posix.join(home, ".local", "bin"),
      posix.join(home, "bin"),
    ]));
    // ENV_SUPATH is root's path, not a login-independent user PATH; $PATH
    // references, expression fragments, quotes, and comments never survive as entries.
    expect(entries).not.toContain("/sbin");
    expect(entries.filter((entry) =>
      /["#${}]/.test(entry)
      || entry === "+"
      || entry === "/opt//bin"
      || entry === "/opt/bin"
      || entry === "/opt/x"
    )).toEqual([]);
    expect(new Set(entries).size).toBe(entries.length);

    // Without those sources the same layout is invisible to the baseline.
    const bare = deriveNonInteractivePath({
      platform: "linux",
      systemRoot: temp("aidlc-t294-system-root-empty-"),
      home: "/home/empty-fixture",
      env: { XDG_CONFIG_HOME: temp("aidlc-t294-system-home-empty-") },
      run: () => ({ status: 0, stdout: `${linuxBaseline}\n` }),
    });
    expect(bare).toBe(linuxBaseline);
  });

  test("Linux runtime probe resolves aidlc from /etc/environment and user environment.d", () => {
    const project = temp("aidlc-t294-system-root-project-");
    mkdirSync(join(project, ".claude"));
    writeFileSync(
      join(project, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ command: "aidlc engine hook continue-workflow" }] }],
        },
      }),
    );
    const interactiveBin = join(project, "interactive-bin");
    mkdirSync(interactiveBin);
    writeExecutable(join(interactiveBin, "aidlc"));
    const siteBin = join(project, "site-bin");
    mkdirSync(siteBin);
    writeExecutable(join(siteBin, "aidlc"));
    const systemRoot = temp("aidlc-t294-system-root-site-");
    const home = temp("aidlc-t294-system-home-probe-");
    const linuxHome = "/home/aidlc-fixture";
    const linuxSite = "/opt/aidlc-site/bin";
    const linuxInteractive = "/opt/aidlc-interactive/bin";
    const directories = new Map([
      [linuxSite, siteBin],
      [linuxInteractive, interactiveBin],
      [posix.join(linuxHome, ".local", "bin"), join(home, ".local", "bin")],
    ]);
    mkdirSync(join(systemRoot, "etc"), { recursive: true });
    writeFileSync(join(systemRoot, "etc", "environment"), `PATH="${linuxSite}" # site\n`);
    const options = {
      platform: "linux" as const,
      systemRoot,
      home: linuxHome,
      env: { PATH: linuxInteractive, XDG_CONFIG_HOME: join(home, ".config") },
      includeHarnessCli: false,
      which(command: string, pathValue: string): string | null {
        for (const entry of pathValue.split(delimiter)) {
          const directory = directories.get(entry);
          if (!directory) continue;
          const executable = resolveExecutableOnPath(command, directory);
          if (executable) return executable;
        }
        return null;
      },
      run: () => ({ status: 0, stdout: `${linuxBaseline}\n` }),
    };
    const site = probeRuntime(project, ".claude", "claude", options);

    const emptyRoot = temp("aidlc-t294-system-root-bare-");
    mkdirSync(join(home, ".config", "environment.d"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(
      join(home, ".config", "environment.d", "10-user.conf"),
      "PATH=$HOME/.local/bin:$PATH\n",
    );
    writeExecutable(join(home, ".local", "bin", "aidlc"));
    const user = probeRuntime(project, ".claude", "claude", {
      ...options,
      systemRoot: emptyRoot,
    });
    expect({
      site: site.binaries.find((item) => item.name === "aidlc"),
      user: user.binaries.find((item) => item.name === "aidlc"),
      siteIssues: runtimeIssues(site),
      userIssues: runtimeIssues(user),
    }).toEqual({
      site: expect.objectContaining({
        status: "found",
        baselinePath: join(siteBin, "aidlc"),
      }),
      user: expect.objectContaining({
        status: "found",
        baselinePath: join(home, ".local", "bin", "aidlc"),
      }),
      siteIssues: [],
      userIssues: [],
    });

    // The executable alone does not make a directory login-independent.
    rmSync(join(home, ".config"), { recursive: true });
    const bare = probeRuntime(project, ".claude", "claude", {
      ...options,
      systemRoot: emptyRoot,
      env: { ...options.env, PATH: posix.join(linuxHome, ".local", "bin") },
    });
    expect(bare.baselinePath).toBe(linuxBaseline);
    expect(bare.binaries.find((item) => item.name === "aidlc")?.status).toBe(
      "interactive-only",
    );

    // Blanking an unresolved variable must not expose an unrelated executable.
    const unresolvedHome = temp("aidlc-t294-system-home-unresolved-");
    const toolchainRoot = temp("aidlc-t294-toolchain-");
    const linuxToolchain = "/opt/toolchain";
    directories.set(posix.join(linuxToolchain, "bin"), join(toolchainRoot, "bin"));
    mkdirSync(join(toolchainRoot, "bin"));
    writeExecutable(join(toolchainRoot, "bin", "aidlc"));
    mkdirSync(join(unresolvedHome, ".config", "environment.d"), { recursive: true });
    writeFileSync(
      join(unresolvedHome, ".config", "environment.d", "10-user.conf"),
      `TOOLCHAIN=gcc\nPATH=${linuxToolchain}/$TOOLCHAIN/bin:$PATH\n`,
    );
    const unresolved = probeRuntime(project, ".claude", "claude", {
      ...options,
      systemRoot: temp("aidlc-t294-system-root-unresolved-"),
      home: "/home/unresolved-fixture",
      env: { ...options.env, XDG_CONFIG_HOME: join(unresolvedHome, ".config") },
    });
    expect({
      status: unresolved.binaries.find((item) => item.name === "aidlc")?.status,
      toolchainEntries: unresolved.baselinePath.split(delimiter).filter((entry) =>
        entry.startsWith(linuxToolchain)
      ),
    }).toEqual({
      status: "interactive-only",
      toolchainEntries: [],
    });
  });

  test("runtime remediation names only the PATH surfaces the platform probe reads", () => {
    const project = temp("aidlc-t294-runtime-remediation-");
    mkdirSync(join(project, ".claude"));
    const settings = join(project, ".claude", "settings.json");
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ command: "aidlc engine hook continue-workflow" }] }],
        },
      }),
    );
    const baselineBin = join(project, "baseline-bin");
    const interactiveBin = join(project, "interactive-bin");
    mkdirSync(baselineBin);
    mkdirSync(interactiveBin);
    writeExecutable(join(interactiveBin, "aidlc"));
    const options = {
      baselinePath: baselineBin,
      interactivePath: interactiveBin,
      includeHarnessCli: false,
      run: () => ({ status: 0, stdout: "/bin:/usr/bin\n" }),
    };
    const darwin = probeRuntime(project, ".claude", "claude", {
      ...options,
      platform: "darwin",
    });
    const linux = probeRuntime(project, ".claude", "claude", {
      ...options,
      platform: "linux",
    });
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          Stop: [{
            hooks: [{ command: "bun .claude/tools/aidlc.ts engine hook continue-workflow" }],
          }],
        },
      }),
    );
    writeExecutable(join(interactiveBin, "bun"));
    const bun = probeRuntime(project, ".claude", "claude", {
      ...options,
      platform: "linux",
    });
    expect({
      darwin: runtimeIssues(darwin)[0].remediation,
      linux: runtimeIssues(linux)[0].remediation,
      bun: runtimeIssues(bun)[0].remediation,
    }).toEqual({
      darwin: expect.stringMatching(/^(?!.*\/etc\/environment).*\/etc\/paths\.d/),
      linux: expect.stringMatching(/\/etc\/environment.*\/etc\/login\.defs.*environment\.d/),
      bun: expect.stringMatching(
        /^Nothing needs changing when you start Claude Code from a terminal: .*\/etc\/environment/,
      ),
    });
  });

  test("harness CLI probes guard missing commands and enforce version floors", () => {
    const missingClaude = probeHarnessCli("claude", { which: () => null });
    expect(missingClaude).toEqual(expect.objectContaining({
      command: "claude",
      required: true,
      status: "missing",
    }));

    const oldCodex = probeHarnessCli("codex", {
      interactivePath: "/bin",
      which: () => "/bin/codex",
      run: () => ({ status: 0, stdout: "codex-cli 0.144.0\n" }),
    });
    expect(oldCodex).toEqual(expect.objectContaining({
      status: "too-old",
      minimumVersion: "0.145.0",
    }));

    const optionalCopilot = probeHarnessCli("copilot", { which: () => null });
    expect(optionalCopilot).toEqual(expect.objectContaining({
      required: false,
      status: "missing",
    }));

    // Kiro CLI is optional for this row, but it is probed: with only kiro-cli on
    // PATH, first-run setup must see this row too, not just the kiro row.
    expect(probeHarnessCli("kiro-ide", { which: () => null })).toEqual(expect.objectContaining({
      command: "kiro-cli",
      required: false,
      status: "missing",
    }));
    expect(probeHarnessCli("kiro-ide", {
      which: () => "/opt/kiro/bin/kiro-cli",
      run: () => ({ status: 0, stdout: "kiro-cli 2.24.1\n" }),
    })).toEqual(expect.objectContaining({
      command: "kiro-cli",
      status: "found",
    }));
    // 2.24.1 is the oldest Kiro CLI this row has been checked on; an older one
    // down to 2.6 still serves the kiro row.
    const oldKiro = {
      which: () => "/opt/kiro/bin/kiro-cli",
      run: () => ({ status: 0, stdout: "kiro-cli 2.24.0\n" }),
    };
    expect(probeHarnessCli("kiro-ide", oldKiro)).toEqual(expect.objectContaining({
      command: "kiro-cli",
      status: "too-old",
      minimumVersion: "2.24.1",
    }));
    expect(probeHarnessCli("kiro", oldKiro)).toEqual(expect.objectContaining({
      command: "kiro-cli",
      status: "found",
    }));
    // The kiro row's own floor is the 2.6 its guide asks for; `--v2` (2.21.4)
    // is a start flag, not a floor.
    expect(probeHarnessCli("kiro", {
      which: () => "/opt/kiro/bin/kiro-cli",
      run: () => ({ status: 0, stdout: "kiro-cli 2.5.9\n" }),
    })).toEqual(expect.objectContaining({
      command: "kiro-cli",
      status: "too-old",
      minimumVersion: "2.6.0",
    }));
    expect(probeHarnessCli("kiro", {
      which: () => "/opt/kiro/bin/kiro-cli",
      run: () => ({ status: 0, stdout: "kiro-cli 2.6.0\n" }),
    })).toEqual(expect.objectContaining({ command: "kiro-cli", status: "found" }));
  });

  // The adapter's object entry points ({ id, setup, server }) need opencode
  // 1.18.29; an older opencode 1 no longer loads it, so doctor says so instead
  // of staying green while no turn of the person's is recorded.
  test("opencode below 1.18.29 is named with the upgrade; 1.18.29 and OpenCode 2 pass", () => {
    const opencodeAt = (stdout: string) => ({
      interactivePath: "/usr/local/bin",
      which: () => "/usr/local/bin/opencode",
      run: () => ({ status: 0, stdout }),
    });
    expect(probeHarnessCli("opencode", opencodeAt("1.18.20\n"))).toEqual(expect.objectContaining({
      command: "opencode",
      required: true,
      status: "too-old",
      version: "1.18.20",
      minimumVersion: "1.18.29",
      remediation: "Install or upgrade opencode to 1.18.29 or later; OpenCode 2 works too.",
    }));
    // opencode 1 prints the bare number; OpenCode 2.2.1 prints "opencode v2.2.1".
    for (const version of ["1.18.29", "opencode v2.2.1"]) {
      expect(probeHarnessCli("opencode", opencodeAt(`${version}\n`)), version).toEqual(expect.objectContaining({
        status: "found",
        version,
      }));
    }
  });

  // A `copilot` whose --version reply has no version number, like the line
  // VS Code's stand-in prints when the real CLI is missing (#1411).
  const NO_VERSION = {
    interactivePath: "/usr/local/bin",
    which: () => "/usr/local/bin/copilot",
    run: () => ({
      status: 0,
      stdout: "Cannot find GitHub Copilot CLI (https://docs.github.com/copilot/how-tos/copilot-cli)\n",
    }),
  };
  const printsVersion = (stdout: string) => ({ ...NO_VERSION, run: () => ({ status: 0, stdout }) });

  test("a --version reply with no version number is not an installed CLI", () => {
    expect(probeHarnessCli("copilot", NO_VERSION)).toEqual(expect.objectContaining({
      command: "copilot",
      required: false,
      status: "missing",
    }));
    expect(probeHarnessCli("copilot", NO_VERSION).version).toBeUndefined();
    expect(probeHarnessCli("copilot", printsVersion("1.0.80\n"))).toEqual(expect.objectContaining({
      status: "found",
      version: "1.0.80",
    }));
    expect(probeHarnessCli("copilot", printsVersion("GitHub Copilot CLI 1.0.60.\n"))).toEqual(expect.objectContaining({
      status: "too-old",
      minimumVersion: "1.0.74",
    }));
    // The same reading for a required CLI with a floor.
    expect(probeHarnessCli("codex", printsVersion("Cannot find Codex\n"))).toEqual(expect.objectContaining({
      required: true,
      status: "missing",
    }));
  });

  // VS Code's Copilot Chat puts a stand-in `copilot` first on its terminals'
  // PATH. With no real CLI it asks "Install GitHub Copilot CLI? (y/N)" on the
  // console, so doctor and setup must never run it, only look past it.
  test("the CLI probe never runs VS Code's stand-in copilot", () => {
    const root = temp("aidlc-t294-copilot-stand-in-");
    const standIn = join(root, "Code", "User", "globalStorage", "github.copilot-chat", "copilotCli");
    const real = join(root, "npm", "bin");
    const ran = join(root, "stand-in-ran");
    mkdirSync(standIn, { recursive: true });
    mkdirSync(real, { recursive: true });
    // Scripts this host can run: a .cmd on Windows, a shell script elsewhere.
    const windows = process.platform === "win32";
    const command = windows ? "copilot.cmd" : "copilot";
    const script = (lines: string[]) =>
      windows ? `@echo off\r\n${lines.join("\r\n")}\r\n` : `#!/bin/sh\n${lines.join("\n")}\n`;
    writeFileSync(
      join(standIn, command),
      windows
        ? script([`type nul > "${ran}"`, "echo Install GitHub Copilot CLI? (y/N):", "exit /b 0"])
        : script([`touch '${ran}'`, "printf 'Install GitHub Copilot CLI? (y/N): '", "exit 0"]),
      { mode: 0o755 },
    );
    const host = { platform: process.platform, env: {} };
    const separator = windows ? ";" : ":";
    // Only the stand-in: the CLI is not installed, and nothing ran.
    expect(probeHarnessCli("copilot", { ...host, interactivePath: standIn })).toEqual(
      expect.objectContaining({ status: "missing", required: false }),
    );
    expect(probeHarnessCli("copilot", { ...host, interactivePath: `${standIn}${windows ? "\\" : "/"}` }).status)
      .toBe("missing");
    // The real CLI after it on PATH is the one probed. npm on Windows writes
    // an extensionless shell script beside copilot.cmd; the .cmd is the one run.
    writeFileSync(join(real, command), script(["echo 1.0.80"]), { mode: 0o755 });
    if (windows) writeFileSync(join(real, "copilot"), "#!/bin/sh\necho 9.9.9\n");
    expect(probeHarnessCli("copilot", { ...host, interactivePath: `${standIn}${separator}${real}` })).toEqual(
      expect.objectContaining({ status: "found", version: "1.0.80", path: join(real, command) }),
    );
    expect(existsSync(ran)).toBe(false);
    if (windows) {
      // A folder name with % or ! (an account name can hold them) is taken as written, never expanded.
      const expanding = join(root, "npm%PATH%!x!");
      mkdirSync(expanding, { recursive: true });
      writeFileSync(join(expanding, command), script(["echo 1.0.81"]));
      expect(probeHarnessCli("copilot", { ...host, interactivePath: expanding })).toEqual(
        expect.objectContaining({ status: "found", version: "1.0.81", path: join(expanding, command) }),
      );
    }

    // npm's Windows layout: the extensionless shell script, copilot.cmd and
    // copilot.ps1 side by side. The resolver picks what Windows can run.
    const npmLayout = join(root, "npm-layout");
    mkdirSync(npmLayout, { recursive: true });
    for (const name of ["copilot", "copilot.cmd", "copilot.ps1"]) writeFileSync(join(npmLayout, name), "");
    expect(resolveExecutableOnPath("copilot", npmLayout, "win32")).toBe(resolve(npmLayout, "copilot.cmd"));
    expect(resolveExecutableOnPath("copilot.cmd", npmLayout, "win32")).toBe(resolve(npmLayout, "copilot.cmd"));
    // The one cmd.exe rule (config's probes and opencode's plugin): the path
    // quoted whole, plain words after it; what cmd.exe would expand or read
    // again is not started.
    // The path goes through the environment, so cmd.exe never reads it again.
    expect(cmdScriptLaunch("C:\\npm\\copilot.cmd", ["--version"], "C:\\Windows\\system32\\cmd.exe")).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", '""%AIDLC_CMD_SCRIPT%" --version"'],
      env: { AIDLC_CMD_SCRIPT: "C:\\npm\\copilot.cmd" },
    });
    for (const script of ["C:\\Program Files\\npm\\copilot.cmd", "C:\\npm%PATH%\\copilot.cmd", "C:\\npm!x!\\copilot.cmd", "C:\\a&b^(c)\\copilot.cmd"]) {
      expect(cmdScriptLaunch(script, ["--version"])?.env, script).toEqual({ AIDLC_CMD_SCRIPT: script });
    }
    expect(cmdScriptLaunch('C:\\npm"\\copilot.cmd', ["--version"])).toBeNull();
    for (const arg of ["a b", "a&b", "a|b", "%x%", "^"]) expect(cmdScriptLaunch("C:\\npm\\copilot.cmd", [arg]), arg).toBeNull();

    // Windows spelling: any case, backslashes, a trailing separator. The
    // search skips the folder, and a resolver that names it anyway is ignored.
    const appData = "C:\\Users\\dev\\AppData\\Roaming";
    const windowsStandIn = `${appData}\\Code\\User\\globalStorage\\GitHub.copilot-chat\\copilotCli\\`;
    const searched: string[] = [];
    const never = (command: string) => {
      throw new Error(`ran ${command}`);
    };
    expect(probeHarnessCli("copilot", {
      platform: "win32",
      env: {},
      interactivePath: `${windowsStandIn};${appData}\\npm`,
      which: (_command, pathValue) => {
        searched.push(pathValue);
        return null;
      },
      run: never,
    }).status).toBe("missing");
    expect(searched).toEqual([`${appData}\\npm`]);
    expect(probeHarnessCli("copilot", {
      platform: "win32",
      env: {},
      interactivePath: windowsStandIn,
      which: () => `${windowsStandIn}copilot.bat`,
      run: never,
    }).status).toBe("missing");
    // Another CLI's folder is searched as before.
    expect(probeHarnessCli("codex", {
      platform: "win32",
      env: {},
      interactivePath: windowsStandIn,
      which: (_command, pathValue) => {
        searched.push(pathValue);
        return null;
      },
    }).status).toBe("missing");
    expect(searched.at(-1)).toBe(windowsStandIn);
  });

  test("doctor's report and fix lines reach the agent whole in VS Code", () => {
    // VS Code's terminal tool drops output up to the line that repeats the
    // command it ran. The old footer erased a healthy report this way (#1411).
    const oldReport = "AI-DLC doctor\n\nMachine\n  ok    4 checks passed\n\n0 problems, 0 warnings.\n" +
      "Run 'aidlc doctor --verbose' to see every check.";
    expect(vscodeVisibleOutput(oldReport, "aidlc doctor").trim()).toBe("");
    expect(vscodeVisibleOutput(oldReport, "aidlc doctor 2>&1")).toBe(oldReport);
    for (const [tree, invoke] of [[DIST, "bun .aidlc/tools/aidlc.ts"], [DIST_RELEASE, "aidlc"]] as const) {
      const project = temp("aidlc-t294-vscode-trim-");
      cpSync(join(tree, "copilot"), project, { recursive: true });
      // An unreadable harness.json adds the Providers row and its fix.
      writeFileSync(join(project, ".aidlc", "tools", "data", "harness.json"), "{\n");
      for (const flags of [[], ["--verbose"]]) {
        const result = spawnSync(BUN, [join(project, ".aidlc", "tools", "aidlc.ts"), "doctor", ...flags], {
          cwd: project,
          encoding: "utf-8",
          env: { ...process.env, NO_COLOR: "1", AIDLC_PROJECT_DIR: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        });
        const report = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        expect(report).toContain("Providers: could not read recorded answers");
        const commandLine = [invoke, "doctor", ...flags].join(" ");
        expect(doctorCommandLines()).toContain(commandLine);
        expect(vscodeVisibleOutput(report, commandLine), commandLine).toBe(report);
      }
    }
  });

  test("doctor warns when VS Code would pause a Copilot stage for its request cap", () => {
    const copilot = temp("aidlc-t294-request-cap-");
    cpSync(join(DIST, "copilot"), copilot, { recursive: true });
    const settings = join(copilot, ".vscode", "settings.json");
    const check = (text: string | null) => {
      if (text === null) rmSync(settings, { force: true });
      else writeFileSync(settings, text);
      const row = vscodeRequestCapDoctorCheck(copilot, ".aidlc");
      if (!row) throw new Error("no request cap row for a Copilot project");
      return row;
    };
    expect(check('{\n  "chat.agent.maxRequests": 200\n}\n')).toEqual({
      pass: true,
      label: "VS Code agent request cap: chat.agent.maxRequests is 200 in .vscode/settings.json",
    });
    expect(check('// ours\n{ "chat.agent.maxRequests": 100, }\n').pass).toBe(true);
    const low = check('{ "chat.agent.maxRequests": 75 }');
    expect(low).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    expect(low.label).toBe("VS Code agent request cap: chat.agent.maxRequests is 75 in .vscode/settings.json");
    expect(low.fix).toContain('raise "chat.agent.maxRequests" in .vscode/settings.json to 100 or more');
    expect(low.fix).toContain("Continue to iterate?");
    // The fix is the one edit that works on every channel, including a copied
    // project, whose runtime ships no .vscode/settings.json.
    for (const unset of [null, '{\n  "editor.tabSize": 2\n}\n']) {
      const row = check(unset);
      expect(row, String(unset)).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
      expect(row.label, String(unset)).toContain("your user setting or VS Code's default of 50 applies");
      expect(row.fix, String(unset)).toContain('add "chat.agent.maxRequests": 200 to .vscode/settings.json');
    }
    // A number written as text is named as text, with how to write it.
    const text = check('{ "chat.agent.maxRequests": "200" }');
    expect(text).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    expect(text.label).toBe('VS Code agent request cap: chat.agent.maxRequests is "200" in .vscode/settings.json, text rather than a number');
    expect(text.fix).toContain('write it as a number without quotes: "chat.agent.maxRequests": 200');
    expect(check('{ "chat.agent.maxRequests": " 50 " }').fix)
      .toContain('write it as a number of 100 or more without quotes, for example "chat.agent.maxRequests": 200');
    for (const other of ['{ "chat.agent.maxRequests": true }', '{ "chat.agent.maxRequests": "lots" }', '{ "chat.agent.maxRequests": null }']) {
      const row = check(other);
      expect(row, other).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
      expect(row.label, other).toBe("VS Code agent request cap: chat.agent.maxRequests in .vscode/settings.json is not a number");
      expect(row.fix, other).toContain('set it to a number of 100 or more, for example "chat.agent.maxRequests": 200');
    }
    const broken = check("{ ,, }");
    expect(broken).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    expect(broken.label).toContain("could not be read as JSONC");
    // Only a Copilot project gets the row.
    const claude = temp("aidlc-t294-request-cap-claude-");
    cpSync(join(DIST, "claude"), claude, { recursive: true });
    expect(vscodeRequestCapDoctorCheck(claude, ".claude")).toBeNull();

    // A key AI-DLC added once and the team then removed from the file it kept
    // is the team's choice, so doctor does not warn about it. A checkout with
    // no settings file at all is still told how to add it.
    const baseline = join(copilot, ".aidlc", "tools", "data", "aidlc-manifest.json");
    writeFileSync(baseline, JSON.stringify({ rootContributions: { ".vscode/settings.json": { policy: "jsonc-settings", entries: {}, added: ["chat.agent.maxRequests"] } } }));
    expect(check('{\n  "editor.tabSize": 2\n}\n')).toEqual({
      pass: true,
      label: "VS Code agent request cap: the team removed chat.agent.maxRequests from .vscode/settings.json, so AI-DLC leaves it out",
    });
    expect(check(null)).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    rmSync(baseline, { force: true });
    expect(check('{\n  "editor.tabSize": 2\n}\n').pass).toBe(false);
  });

  test("doctor checks the request cap in the multi-root workspace file too", () => {
    const copilot = temp("aidlc-t294-workspace-request-cap-");
    cpSync(join(DIST, "copilot"), copilot, { recursive: true });
    const file = join(copilot, "aidlc.code-workspace");
    const check = (text: string) => {
      writeFileSync(file, text);
      return vscodeWorkspaceRequestCapDoctorCheck(copilot, ".aidlc");
    };
    // No workspace file: the person opens the folder, which the other row checks.
    expect(vscodeWorkspaceRequestCapDoctorCheck(copilot, ".aidlc")).toBeNull();
    const workspace = (settings?: unknown) => JSON.stringify({ folders: [{ path: "." }], ...(settings === undefined ? {} : { settings }) });
    expect(check(workspace({ "chat.agent.maxRequests": 200 }))).toEqual({
      pass: true,
      label: "VS Code agent request cap (multi-root workspace): chat.agent.maxRequests is 200 in aidlc.code-workspace",
    });
    const low = check(workspace({ "chat.agent.maxRequests": 75 }));
    expect(low).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    expect(low?.fix).toContain('raise "chat.agent.maxRequests" in aidlc.code-workspace to 100 or more');
    // A file written before this release: workspace-sync adds the key.
    const older = check(workspace());
    expect(older).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
    expect(older?.fix).toContain("run bun .aidlc/tools/aidlc.ts system workspace-sync");
    // A settings object without the key is the team's choice.
    expect(check(workspace({ "editor.tabSize": 2 }))?.pass).toBe(true);
    // A settings member that is not an object is broken, never the team's choice.
    for (const broken of [null, [], "200", true]) {
      const row = check(JSON.stringify({ folders: [{ path: "." }], settings: broken }));
      expect(row, JSON.stringify(broken)).toEqual(expect.objectContaining({ pass: false, severity: "warn" }));
      expect(row?.fix, JSON.stringify(broken)).toContain('make "settings" an object');
    }
    expect(check("{ ,, }")?.label).toContain("could not be read as JSONC");
    // Only a Copilot project gets the row.
    const claude = temp("aidlc-t294-workspace-request-cap-claude-");
    cpSync(join(DIST, "claude"), claude, { recursive: true });
    writeFileSync(join(claude, "aidlc.code-workspace"), workspace());
    expect(vscodeWorkspaceRequestCapDoctorCheck(claude, ".claude")).toBeNull();
  });

  test("doctor never fails an optional harness CLI and keeps required CLI warnings", () => {
    const copilot = temp("aidlc-t294-doctor-copilot-cli-");
    cpSync(join(DIST, "copilot"), copilot, { recursive: true });
    const cliRow = (project: string, harnessDir: string, runtime: NonNullable<Parameters<typeof runtimeDoctorChecks>[2]>["runtime"]) => {
      const row = runtimeDoctorChecks(project, harnessDir, { runtime })
        .find((check) => check.label.startsWith("Harness CLI:"));
      if (!row) throw new Error("no Harness CLI row");
      return row;
    };

    // VS Code-only install: the stand-in is not the CLI, so it is just absent,
    // and it is never run.
    const standInFolder = "/vscode/User/globalStorage/github.copilot-chat/copilotCli";
    const standIn = cliRow(copilot, ".aidlc", {
      interactivePath: standInFolder,
      which: () => `${standInFolder}/copilot`,
      run: (command) => {
        if (command.includes("copilot")) throw new Error(`ran ${command}`);
        return { status: 0, stdout: "/usr/bin:/bin\n" };
      },
    });
    expect(standIn).toEqual(expect.objectContaining({
      pass: true,
      label: "Harness CLI: optional copilot is not installed",
    }));
    expect(standIn.severity).toBeUndefined();
    expect(cliRow(copilot, ".aidlc", NO_VERSION)).toEqual(expect.objectContaining({
      pass: true,
      label: "Harness CLI: optional copilot is not installed",
    }));
    expect(cliRow(copilot, ".aidlc", { which: () => null })).toEqual(expect.objectContaining({
      pass: true,
      label: "Harness CLI: optional copilot is not installed",
    }));
    // A real but old optional CLI is a warning with a plain fix, never a fail.
    const old = cliRow(copilot, ".aidlc", printsVersion("1.0.60\n"));
    expect(old).toEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: "Harness CLI: optional copilot 1.0.60 is below 1.0.74",
      fix: "Install @github/copilot 1.0.74 or later for CLI use; VS Code-only installs may omit it.",
    }));
    expect(cliRow(copilot, ".aidlc", printsVersion("1.0.80\n"))).toEqual(expect.objectContaining({
      pass: true,
      label: `Harness CLI: copilot 1.0.80 at ${NO_VERSION.which()}`,
    }));

    // Kiro CLI is optional on the kiro-ide row too: absent passes, older than
    // the floor warns.
    const kiroIde = temp("aidlc-t294-doctor-kiro-ide-cli-");
    cpSync(join(DIST, "kiro-ide"), kiroIde, { recursive: true });
    expect(cliRow(kiroIde, ".kiro", { which: () => null })).toEqual(expect.objectContaining({
      pass: true,
      label: "Harness CLI: optional kiro-cli is not installed",
    }));
    expect(cliRow(kiroIde, ".kiro", {
      which: () => "/opt/kiro/bin/kiro-cli",
      run: (command) => command.includes("kiro-cli")
        ? { status: 0, stdout: "kiro-cli 2.24.0\n" }
        : { status: 0, stdout: "/usr/bin:/bin\n" },
    })).toEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: "Harness CLI: optional kiro-cli 2.24.0 is below 2.24.1",
    }));

    // Required CLIs are unchanged: missing or too old is a warning.
    const codex = temp("aidlc-t294-doctor-codex-cli-");
    cpSync(join(DIST, "codex"), codex, { recursive: true });
    expect(cliRow(codex, ".codex", printsVersion("codex-cli 0.144.0\n"))).toEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: "Harness CLI: codex 0.144.0 is below 0.145.0",
    }));
    expect(cliRow(codex, ".codex", { which: () => null })).toEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: "Harness CLI: codex is missing",
    }));
  });

  // Most CLIs answer --version with more than the version: "codex-cli
  // 0.167.1", "kiro-cli 3.2.0", "2.1.322 (Claude Code)", and Copilot adds an
  // update hint on a second line. Every line that shows it shows the version
  // alone, on every harness the release ships.
  test("a Harness CLI row and setup's runtime issue show the CLI's version alone, on every harness", () => {
    const harnesses = readdirSync(join(REPO_ROOT, "harness"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(REPO_ROOT, "harness", entry.name, "manifest.ts")))
      .map((entry) => entry.name)
      .sort();
    expect(harnesses.length).toBeGreaterThanOrEqual(7);
    for (const harness of harnesses) {
      const spec = probeHarnessCli(harness as Parameters<typeof probeHarnessCli>[0], { which: () => null });
      if (!spec.command) continue;
      const command = spec.command;
      const project = temp(`aidlc-t294-cli-version-${harness}-`);
      cpSync(join(DIST, harness), project, { recursive: true });
      const harnessDir = readdirSync(project).find((name) => existsSync(join(project, name, "tools", "data", "harness.json")));
      if (!harnessDir) throw new Error(`no harness folder in dist/${harness}`);
      const replying = (stdout: string) => ({
        interactivePath: "/opt/tools",
        which: (name: string) => `/opt/tools/${name}`,
        run: (path: string) => path === `/opt/tools/${command}`
          ? { status: 0, stdout }
          : { status: 0, stdout: "/usr/bin:/bin\n" },
      });
      const cliRow = (stdout: string) => {
        const row = runtimeDoctorChecks(project, harnessDir, { runtime: replying(stdout) })
          .find((check) => check.label.startsWith("Harness CLI:"));
        if (!row) throw new Error(`${harness}: no Harness CLI row`);
        return row.label;
      };
      expect(cliRow(`${command}-cli 9.9.9\r\nRun '${command} update' to check for updates.\r\n`), harness)
        .toBe(`Harness CLI: ${command} 9.9.9 at /opt/tools/${command}`);
      if (!spec.minimumVersion) continue;
      expect(cliRow(`${command}-cli 0.0.1\n`), harness)
        .toBe(`Harness CLI: ${spec.required ? "" : "optional "}${command} 0.0.1 is below ${spec.minimumVersion}`);
      if (!spec.required) continue;
      const issue = runtimeIssues(probeRuntime(project, harnessDir, spec.harness, replying(`${command}-cli 0.0.1\n`)))
        .find((entry) => entry.id === "runtime-harness-cli-old");
      expect(issue?.message, harness).toBe(`${command} 0.0.1 is below ${spec.minimumVersion}`);
    }
  });

  test("the replies the real CLIs give read as their version alone", () => {
    const claude = temp("aidlc-t294-cli-version-claude-");
    cpSync(join(DIST, "claude"), claude, { recursive: true });
    const copilot = temp("aidlc-t294-cli-version-copilot-");
    cpSync(join(DIST, "copilot"), copilot, { recursive: true });
    const row = (project: string, harnessDir: string, command: string, stdout: string) =>
      runtimeDoctorChecks(project, harnessDir, {
        runtime: {
          interactivePath: "/opt/tools",
          which: (name: string) => `/opt/tools/${name}`,
          run: (path: string) => path === `/opt/tools/${command}` ? { status: 0, stdout } : { status: 0, stdout: "/usr/bin:/bin\n" },
        },
      }).find((check) => check.label.startsWith("Harness CLI:"))?.label;
    expect(row(claude, ".claude", "claude", "2.1.322 (Claude Code)\n"))
      .toBe("Harness CLI: claude 2.1.322 at /opt/tools/claude");
    expect(row(copilot, ".aidlc", "copilot", "GitHub Copilot CLI 1.0.109.\nRun 'copilot update' to check for updates.\n"))
      .toBe("Harness CLI: copilot 1.0.109 at /opt/tools/copilot");
    expect(row(copilot, ".aidlc", "copilot", "GitHub Copilot CLI 1.0.60.\n"))
      .toBe("Harness CLI: optional copilot 1.0.60 is below 1.0.74");
    // A prerelease at the end of Copilot's sentence keeps its tag, not the period.
    expect(row(copilot, ".aidlc", "copilot", "GitHub Copilot CLI 1.0.110-0.\n"))
      .toBe("Harness CLI: copilot 1.0.110-0 at /opt/tools/copilot");
    expect(cliVersionShown("2026.11.11-043ef28")).toBe("2026.11.11-043ef28");
    expect(cliVersionShown("aidlc 1.2.3-beta.1 (build)")).toBe("1.2.3-beta.1");
  });
});

describe("t294 provider diagnostics", () => {
  test("offline AWS detection reads env, profiles, regions, and SSO cache only", () => {
    const home = temp("aidlc-t294-aws-home-");
    mkdirSync(join(home, ".aws", "sso", "cache"), { recursive: true });
    writeFileSync(
      join(home, ".aws", "config"),
      "[default]\nregion = us-east-1\n[profile dev]\nregion = eu-west-1\nsso_session = company\n",
    );
    writeFileSync(
      join(home, ".aws", "credentials"),
      "[default]\naws_access_key_id = file-key\naws_secret_access_key = file-secret\n",
    );
    writeFileSync(join(home, ".aws", "sso", "cache", "token.json"), "{}\n");
    const result = detectAwsCredentials({
      home,
      env: {
        AWS_PROFILE: "dev",
        AWS_REGION: "ap-southeast-2",
      },
    });
    expect(result.hasCredentials).toBe(true);
    expect(result.sources).toContain("environment profile dev");
    expect(result.sources).toContain("AWS SSO cache");
    expect(result.profiles).toEqual(["default", "dev"]);
    expect(result.regions).toEqual(["ap-southeast-2", "eu-west-1", "us-east-1"]);
  });

  describe("shared provider writers apply only the selected harness surfaces", () => {
    const record = () => reconcileProviderActions({
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "eu-west-1",
      profile: "dev",
      opencodeDefault: true,
      pendingActions: [
        { id: "bedrock-model-access", status: "done" },
      ],
    }, "claude", true);

    // Each surface is independent. Keep its real distribution and assertions,
    // but do not charge eleven tree copies to one default test deadline.
    // The Bedrock env is the person's own (applyClaudeLocalProvider, #2712);
    // the shared settings.json carries none of it.
    test("Claude writes the MCP region and no Bedrock env to the shared settings", () => {
      const claude = temp("aidlc-t294-provider-claude-");
      cpSync(join(DIST, "claude"), claude, { recursive: true });
      applyConfigDiagnosticRecords(
        claude,
        ".claude",
        "claude",
        emptyRecords(record()),
      );
      const settings = JSON.parse(
        readFileSync(join(claude, ".claude", "settings.json"), "utf-8"),
      ) as { env: Record<string, string> };
      expect(settings.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(settings.env.AWS_REGION).toBeUndefined();
      expect(settings.env.AWS_PROFILE).toBeUndefined();
      const claudeMcp = readFileSync(join(claude, ".mcp.json"), "utf-8");
      expect(claudeMcp).toContain("https://aws-mcp.eu-west-1.api.aws/mcp");
      expect(claudeMcp).toContain("AWS_REGION=eu-west-1");
    });

    test("Codex leaves its project configuration unchanged", () => {
      const codex = temp("aidlc-t294-provider-codex-");
      cpSync(join(DIST, "codex"), codex, { recursive: true });
      const codexBefore = readFileSync(join(codex, ".codex", "config.toml"), "utf-8");
      applyConfigDiagnosticRecords(
        codex,
        ".codex",
        "codex",
        emptyRecords(record()),
      );
      const codexAfter = readFileSync(join(codex, ".codex", "config.toml"), "utf-8");
      expect(codexAfter).toBe(codexBefore);
      expect(codexAfter).not.toContain("[model_providers.amazon-bedrock");
    });

    test("OpenCode applies an accepted default provider", () => {
      const opencode = temp("aidlc-t294-provider-opencode-");
      cpSync(join(DIST, "opencode"), opencode, { recursive: true });
      applyConfigDiagnosticRecords(
        opencode,
        ".aidlc",
        "opencode",
        emptyRecords(record()),
      );
      const opencodeJson = JSON.parse(
        readFileSync(join(opencode, "opencode.json"), "utf-8"),
      ) as {
        provider: {
          "amazon-bedrock": { options: { region: string; profile: string } };
        };
      };
      expect(opencodeJson.provider["amazon-bedrock"].options).toEqual({
        region: "eu-west-1",
        profile: "dev",
      });
    });

    test("OpenCode leaves a declined default provider unchanged", () => {
      const decline = temp("aidlc-t294-provider-opencode-decline-");
      cpSync(join(DIST, "opencode"), decline, { recursive: true });
      const before = readFileSync(join(decline, "opencode.json"), "utf-8");
      applyConfigDiagnosticRecords(
        decline,
        ".aidlc",
        "opencode",
        emptyRecords({ ...record(), opencodeDefault: false }),
      );
      expect(readFileSync(join(decline, "opencode.json"), "utf-8")).toBe(before);
    });

    // Owned harnesses: no record writes anything, Kiro CLI included. The aws-mcp
    // region there is carried from the project's own file during staging, and a
    // record's region never reaches it, even when the file says something else.
    test.each([
      ["kiro", ".kiro", "settings/mcp.json"],
      ["kiro-ide", ".kiro", "tools/data/harness.json"],
      ["copilot", ".aidlc", "tools/data/harness.json"],
      ["cursor", ".cursor", "cli.json"],
    ] as const)("%s leaves its owned surface unchanged", (harness, dir, file) => {
      const root = temp(`aidlc-t294-provider-${harness}-`);
      cpSync(join(DIST, harness), root, { recursive: true });
      const path = join(root, dir, file);
      const original = readFileSync(path);
      applyConfigDiagnosticRecords(
        root,
        dir,
        harness,
        emptyRecords(record()),
      );
      expect(readFileSync(path), harness).toEqual(original);
    });

    // Staging preservation: the project's aws-mcp endpoint and metadata replace
    // the release values in the staged copy, argument by argument, and a project
    // without that entry leaves the staged bytes alone.
    test("Kiro staging preserves the project's MCP region and metadata", () => {
      const kiroProject = temp("aidlc-t294-kiro-mcp-project-");
      cpSync(join(DIST, "kiro"), kiroProject, { recursive: true });
      const projectMcpPath = join(kiroProject, ".kiro", "settings", "mcp.json");
      writeFileSync(projectMcpPath, withMcpRegion(readFileSync(projectMcpPath, "utf-8"), "ap-southeast-2"));
      const kiroStaged = temp("aidlc-t294-kiro-mcp-staged-");
      cpSync(join(DIST, "kiro"), kiroStaged, { recursive: true });
      preserveKiroMcpRegion(kiroProject, kiroStaged, ".kiro");
      const stagedMcp = readFileSync(join(kiroStaged, ".kiro", "settings", "mcp.json"), "utf-8");
      expect(stagedMcp).toContain("https://aws-mcp.ap-southeast-2.api.aws/mcp");
      expect(stagedMcp).toContain("AWS_REGION=ap-southeast-2");
      expect(stagedMcp).not.toContain("us-east-1");
      expect(stagedMcp).toBe(readFileSync(projectMcpPath, "utf-8"));
    });
    test("Kiro staging leaves an absent project MCP entry alone", () => {
      const emptyProject = temp("aidlc-t294-kiro-mcp-empty-");
      mkdirSync(join(emptyProject, ".kiro", "settings"), { recursive: true });
      writeFileSync(join(emptyProject, ".kiro", "settings", "mcp.json"), "{}\n");
      const untouched = temp("aidlc-t294-kiro-mcp-untouched-");
      cpSync(join(DIST, "kiro"), untouched, { recursive: true });
      const before2 = readFileSync(join(untouched, ".kiro", "settings", "mcp.json"), "utf-8");
      preserveKiroMcpRegion(emptyProject, untouched, ".kiro");
      expect(readFileSync(join(untouched, ".kiro", "settings", "mcp.json"), "utf-8")).toBe(before2);
    });
  });

  test("current detects and removes stale project Bedrock overrides", () => {
    const record: ProvidersRecord = {
      schemaVersion: 1,
      provider: "current",
    };

    const claude = temp("aidlc-t294-other-claude-");
    cpSync(join(DIST, "claude"), claude, { recursive: true });
    const claudePath = join(claude, ".claude", "settings.json");
    const claudeSettings = JSON.parse(readFileSync(claudePath, "utf-8"));
    claudeSettings.env.CLAUDE_CODE_USE_BEDROCK = "1";
    claudeSettings.env.AWS_REGION = "us-east-1";
    claudeSettings.env.ANTHROPIC_DEFAULT_FABLE_MODEL =
      "global.anthropic.claude-fable-5[1m]";
    claudeSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL =
      "global.anthropic.claude-opus-4-8[1m]";
    claudeSettings.env.ANTHROPIC_DEFAULT_SONNET_MODEL =
      "global.anthropic.claude-sonnet-4-6[1m]";
    claudeSettings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL =
      "global.anthropic.claude-haiku-4-5-20251001-v1:0";
    writeFileSync(claudePath, `${JSON.stringify(claudeSettings, null, 2)}\n`);
    expect(providerIssues(claude, ".claude", "claude", record)
      .map((issue) => issue.id)).toContain("provider-claude-project-override");
    applyConfigDiagnosticRecords(
      claude,
      ".claude",
      "claude",
      emptyRecords(record),
    );
    expect(providerIssues(claude, ".claude", "claude", record)).toEqual([]);

    const userClaude = temp("aidlc-t294-user-claude-");
    cpSync(join(DIST, "claude"), userClaude, { recursive: true });
    const userClaudePath = join(userClaude, ".claude", "settings.json");
    const userClaudeSettings = JSON.parse(readFileSync(userClaudePath, "utf-8"));
    userClaudeSettings.env.CLAUDE_CODE_USE_BEDROCK = "1";
    userClaudeSettings.env.AWS_REGION = "eu-west-1";
    userClaudeSettings.env.AWS_PROFILE = "team";
    userClaudeSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "team.opus";
    writeFileSync(userClaudePath, `${JSON.stringify(userClaudeSettings, null, 2)}\n`);
    applyConfigDiagnosticRecords(
      userClaude,
      ".claude",
      "claude",
      emptyRecords(record),
    );
    expect(JSON.parse(readFileSync(userClaudePath, "utf-8")).env)
      .toEqual(expect.objectContaining({
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_REGION: "eu-west-1",
        AWS_PROFILE: "team",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "team.opus",
      }));

    const codex = temp("aidlc-t294-other-codex-");
    cpSync(join(DIST, "codex"), codex, { recursive: true });
    const codexPath = join(codex, ".codex", "config.toml");
    const legacyFrameworkConfig = readFileSync(codexPath, "utf-8").replace(
      /^[\t ]*developer_instructions[\t ]*=[\t ]*'''[\s\S]*?'''[\t ]*(?:\r?\n|$)/m,
      "",
    );
    writeFileSync(
      codexPath,
      withLegacyCodexProviderBlock(legacyFrameworkConfig, `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
        `# unavailable there; the market-research stage degrades gracefully). For\n` +
        `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
        `# block.\n` +
        `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
        `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
        `[model_providers.amazon-bedrock.aws]\nprofile = "default"\nregion = "us-east-1"\n\n`),
    );
    expect(providerIssues(codex, ".codex", "codex", record)
      .map((issue) => issue.id)).toContain("provider-codex-project-override");
    applyConfigDiagnosticRecords(
      codex,
      ".codex",
      "codex",
      emptyRecords(record),
    );
    expect(providerIssues(codex, ".codex", "codex", record)).toEqual([]);
    expect(parseToml(readFileSync(codexPath, "utf-8")).sandbox_mode).toBe("workspace-write");

    const customCodex = temp("aidlc-t294-custom-codex-");
    cpSync(join(DIST, "codex"), customCodex, { recursive: true });
    const customCodexPath = join(customCodex, ".codex", "config.toml");
    const customConfig = withLegacyCodexProviderBlock(
      readFileSync(customCodexPath, "utf-8"),
      `model = "gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
      `model_context_window = 262144\nmodel_reasoning_effort = "low"\n\n` +
        `[model_providers.amazon-bedrock.aws]\nprofile = "dev"\nregion = "eu-west-1"\n\n`,
    );
    writeFileSync(customCodexPath, customConfig);
    expect(providerIssues(customCodex, ".codex", "codex", record)).toEqual([
      expect.objectContaining({
        id: "provider-codex-project-override",
        severity: "warn",
      }),
    ]);
    applyConfigDiagnosticRecords(
      customCodex,
      ".codex",
      "codex",
      emptyRecords(record),
    );
    expect(readFileSync(customCodexPath, "utf-8")).toBe(customConfig);

    const opencode = temp("aidlc-t294-other-opencode-");
    cpSync(join(DIST, "opencode"), opencode, { recursive: true });
    const opencodePath = join(opencode, "opencode.json");
    const opencodeSettings = JSON.parse(readFileSync(opencodePath, "utf-8"));
    opencodeSettings.provider = {
      "amazon-bedrock": {
        options: { region: "us-east-1" },
      },
    };
    writeFileSync(
      opencodePath,
      `${JSON.stringify(opencodeSettings, null, 2)}\n`,
    );
    applyConfigDiagnosticRecords(
      opencode,
      ".aidlc",
      "opencode",
      emptyRecords(record),
      {
        schemaVersion: 1,
        provider: "amazon-bedrock",
        region: "us-east-1",
        opencodeDefault: true,
      },
    );
    expect(providerIssues(opencode, ".aidlc", "opencode", record)).toEqual([]);
  });

  test("an answer recorded while a workflow runs is done, names its file, and says how to undo it", () => {
    const project = install("claude");
    const dirName = "active-answers";
    const intents = join(project, "aidlc", "spaces", "default", "intents");
    mkdirSync(join(intents, dirName), { recursive: true });
    writeFileSync(
      join(intents, "intents.json"),
      `${JSON.stringify([{
        uuid: "deadbeef-0000-4000-8000-000000000294",
        slug: dirName,
        dirName,
        scope: "feature",
        status: "in-flight",
      }], null, 2)}\n`,
    );
    writeFileSync(
      join(intents, dirName, "aidlc-state.md"),
      "# AI-DLC State Tracking\n\n## Current Status\n- **Status**: Running\n",
    );
    const answer = (...args: string[]) => {
      const result = run(["config", ...args, "--project-dir", project, "--yes"], project, runtimeEnv());
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).not.toContain("refusing to refresh");
      return result.stdout;
    };
    const file = ".claude/tools/data/harness.json";
    const acknowledged = answer("trust", "--acknowledge");
    expect(acknowledged).toContain(`Recorded the trust answer in ${file}. To undo: `);
    expect(acknowledged).toContain("config trust --reset --yes");
    const reset = answer("trust", "--reset");
    expect(reset).toContain(`Cleared the trust answer in ${file}. To undo: `);
    expect(reset).toContain("config trust --acknowledge --yes");
    // Only a recorded acknowledgement can be recorded again, so a record without one gets no undo.
    const dataFile = join(project, ".claude", "tools", "data", "harness.json");
    for (const trust of [{ schemaVersion: 1, reviewed: false }, { schemaVersion: 1 }]) {
      writeFileSync(dataFile, `${JSON.stringify({ ...JSON.parse(readFileSync(dataFile, "utf-8")), trust }, null, 2)}\n`);
      const unreviewed = answer("trust", "--reset");
      expect(unreviewed).toContain(`Cleared the trust answer in ${file}.`);
      expect(unreviewed).not.toContain("--acknowledge");
    }
    const provider = answer("providers", "--provider", "current");
    expect(provider).toContain(`Recorded the providers answer in ${file}. To undo: `);
    expect(provider).toContain("config providers --reset --yes");
    // An answer does not change how the open work runs, so nothing claims it does.
    expect(acknowledged + reset + provider).not.toContain("picks this up");
    // The undo brings back the acknowledgement and the actions marked done too.
    const dataPath = join(project, ".claude", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8")) as Record<string, unknown>;
    data.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
      acknowledged: true,
      pendingActions: [{ id: "bedrock-model-access", status: "done" }],
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    const back = answer("providers", "--provider", "current");
    expect(back).toContain(`Changed the providers answer in ${file}. To undo: `);
    expect(back).toContain("config providers --provider amazon-bedrock --region us-east-1 --acknowledge --mark-done bedrock-model-access --yes");
  });

  test("pending actions drive check and doctor until marked done", () => {
    const project = temp("aidlc-t294-pending-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    let record = reconcileProviderActions({
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
    }, "claude", true);
    const dataPath = join(project, ".claude", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = record;
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    applyConfigDiagnosticRecords(
      project,
      ".claude",
      "claude",
      emptyRecords(record),
    );
    const accessKey = process.env.AWS_ACCESS_KEY_ID;
    const secretKey = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    expect(providerDoctorCheck(project).pass).toBe(false);
    expect(
      providerIssues(
        project,
        ".claude",
        "claude",
        record,
        {
          hasCredentials: true,
          sources: ["fixture"],
          profiles: [],
          regions: [],
          files: [],
        },
      ).map((issue) => issue.id),
    ).toContain("bedrock-model-access");

    record = normalizeProvidersRecord({
      ...record,
      pendingActions: record.pendingActions?.map((action) => ({
        ...action,
        status: "done",
      })),
    }) as ProvidersRecord;
    data.providers = record;
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    expect(providerDoctorCheck(project).pass).toBe(true);
    if (accessKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
    else process.env.AWS_ACCESS_KEY_ID = accessKey;
    if (secretKey === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = secretKey;
  });
});

describe("t294 trust diagnostics", () => {
  test("Codex doctor hashes configured seconds exactly and retains the omitted-timeout legacy identity", async () => {
    const project = temp("aidlc-t294-trust-timeouts-");
    cpSync(join(DIST_RELEASE, "codex"), project, { recursive: true });
    const harnessRoot = join(project, ".codex");
    const hooksPath = join(harnessRoot, "hooks.json");
    const seedPath = join(harnessRoot, "trust-seed.toml");
    const machine = temp("aidlc-t294-trust-timeouts-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".codex",
      AIDLC_HARNESS_NAME: "codex",
      AIDLC_RUNTIME_HARNESS_ROOT: harnessRoot,
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      CODEX_HOME: machine,
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    // Select the compiled-install doctor row without compiling a fixture
    // binary. The real doctor still reads the hook file and computes its hash.
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    const writeHook = (timeout: unknown): void => {
      writeFileSync(hooksPath, JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{
          type: "command",
          command: "aidlc engine adapter codex session-start",
          ...(timeout === undefined ? {} : { timeout }),
        }] }] },
      }));
    };
    const nativeTrust = async () => {
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    // Fixed canonical JSON hashes are independent of the emitter and doctor
    // implementations. Each differs only at the timeout field in seconds.
    const identities = [
      { timeout: undefined, hash: "4e23fffc05a5ef77e420b7d09b59be712919558a2a532c689d78f639731788db" },
      { timeout: 1800, hash: "0ba8b12bad0f77c2bf9a996ec8e533c53a6e451fe37c31de2626e27514e35e63" },
      { timeout: 3600, hash: "460202569a039241af1d9ca9fa8f0763ee457222429d505a9c0bfff770245168" },
      { timeout: 37, hash: "1e1b151916107c841414863a260ca84732b1fbe38828d37644e4d04649be904e" },
      { timeout: 0, hash: "d4e9789fbe4ab8b2124b1c5d2534a8d551edd9745a1e74c8823f2e2cee17463d" },
    ];
    try {
      Object.assign(process.env, overrides);
      for (const { timeout, hash } of identities) {
        writeHook(timeout);
        const seed = `[hooks.state."fixture:session_start:0:0"]\ntrusted_hash = "sha256:${hash}"\n`;
        writeFileSync(seedPath, seed);
        const trusted = await nativeTrust();
        expect(trusted.pass, `timeout=${timeout}: ${trusted.label}`).toBe(true);
        // A timeout-only edit invalidates trust. Reusing the legacy default,
        // silently normalizing a user value, or hashing milliseconds fails here.
        writeHook((timeout ?? 600) + 1);
        const changed = await nativeTrust();
        expect(changed.pass, `timeout=${timeout}: ${changed.label}`).toBe(false);
        expect(changed.label).toContain("native permission/trust missing");
        expect(readFileSync(seedPath, "utf-8")).toBe(seed);
      }
      // Invalid shapes must not acquire trust by falling back to 600 or by
      // coercing the supplied value to a number.
      const seed = identities.map(({ hash }, index) =>
        `[hooks.state."fixture:${index}"]\ntrusted_hash = "sha256:${hash}"\n`
      ).join("\n");
      writeFileSync(seedPath, seed);
      for (const timeout of [null, "1800", -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        writeHook(timeout);
        const invalid = await nativeTrust();
        expect(invalid.pass, `timeout=${JSON.stringify(timeout)}: ${invalid.label}`).toBe(false);
        expect(invalid.label).toContain("native permission/trust missing");
      }
      expect(readFileSync(seedPath, "utf-8")).toBe(seed);
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("Codex doctor hashes a hook group's matcher, as Codex does", async () => {
    const project = temp("aidlc-t294-trust-matcher-");
    cpSync(join(DIST_RELEASE, "codex"), project, { recursive: true });
    const harnessRoot = join(project, ".codex");
    const hooksPath = join(harnessRoot, "hooks.json");
    const seedPath = join(harnessRoot, "trust-seed.toml");
    const machine = temp("aidlc-t294-trust-matcher-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".codex",
      AIDLC_HARNESS_NAME: "codex",
      AIDLC_RUNTIME_HARNESS_ROOT: harnessRoot,
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      CODEX_HOME: machine,
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    const nativeTrust = async () => {
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    try {
      Object.assign(process.env, overrides);
      // The shipped seed and hooks agree, matched groups included.
      const shipped = await nativeTrust();
      expect(shipped.pass, shipped.label).toBe(true);
      writeFileSync(hooksPath, JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{
          type: "command",
          command: "aidlc engine adapter codex bind-bash-session",
          timeout: 1800,
        }] }] },
      }));
      // Fixed canonical JSON hashes, with and without the "Bash" matcher.
      const seedFor = (hash: string) =>
        `[hooks.state."fixture:pre_tool_use:0:0"]\ntrusted_hash = "sha256:${hash}"\n`;
      writeFileSync(seedPath, seedFor("300611f50500fcc20cc68c0d72dfe8aab2804e596f333f271ea170570a876d1e"));
      const withMatcher = await nativeTrust();
      expect(withMatcher.pass, withMatcher.label).toBe(true);
      writeFileSync(seedPath, seedFor("86e3fee54b13fecc85ee6d26c95d0f7d5cb72166070e2af57f274d2e36c4cdca"));
      const withoutMatcher = await nativeTrust();
      expect(withoutMatcher.pass, withoutMatcher.label).toBe(false);
      expect(withoutMatcher.label).toContain("native permission/trust missing");
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("Kiro native trust reads the conductor's grant, not a persona's", async () => {
    const project = temp("aidlc-t294-trust-kiro-conductor-");
    cpSync(join(DIST_RELEASE, "kiro-ide"), project, { recursive: true });
    const harnessRoot = join(project, ".kiro");
    const machine = temp("aidlc-t294-trust-kiro-conductor-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".kiro",
      AIDLC_HARNESS_NAME: "kiro-ide",
      AIDLC_RUNTIME_HARNESS_ROOT: harnessRoot,
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    const nativeTrust = async () => {
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    try {
      Object.assign(process.env, overrides);
      const shipped = await nativeTrust();
      expect(shipped.pass, shipped.label).toBe(true);
      const conductor = join(harnessRoot, "agents", "aidlc-aidlc.md");
      const grant = `        - "aidlc engine *"\n`;
      expect(readFileSync(conductor, "utf-8")).toContain(grant);
      expect(readFileSync(join(harnessRoot, "agents", "aidlc-developer-agent.md"), "utf-8"))
        .toContain(grant);
      writeFileSync(conductor, readFileSync(conductor, "utf-8").replace(grant, ""));
      const missing = await nativeTrust();
      expect(missing.pass, missing.label).toBe(false);
      expect(missing.label).toContain("native permission/trust missing");
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // Doctor's checks for a Kiro project, as the installed aidlc command reads
  // them. The environment is set for the read alone, so a config run between
  // two reads gets the test's own.
  async function kiroDoctorChecks(project: string, harness: "kiro-ide" | "kiro") {
    const machine = temp(`aidlc-t294-trust-kiro-${harness}-machine-`);
    const overrides = {
      AIDLC_HARNESS_DIR: ".kiro",
      AIDLC_HARNESS_NAME: harness,
      AIDLC_RUNTIME_HARNESS_ROOT: join(project, ".kiro"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    try {
      Object.assign(process.env, overrides);
      return (await collectDoctorReport(project)).checks;
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  // Doctor's one native trust row for a Kiro project.
  async function kiroNativeTrust(project: string, harness: "kiro-ide" | "kiro") {
    const rows = (await kiroDoctorChecks(project, harness)).filter((check) => check.label.startsWith("Native command trust"));
    expect(rows).toHaveLength(1);
    return rows[0];
  }
  const KIRO_TRUST_INCOMPLETE =
    "Native command trust is incomplete: 1 Bun-shaped entry, native hooks present, native permission/trust present";
  // An AI-DLC hook left from before the native install. It is written as text:
  // its "then" key is the hook's action.
  const LEFT_OVER_KIRO_HOOK =
    '{"enabled":true,"name":"aidlc-left-over","when":{"type":"promptSubmit"},' +
    '"then":{"type":"runCommand","command":"bun .kiro/hooks/aidlc-human-turn.ts"}}';

  // Claude Code's row, as the installed aidlc command reads it. A bare Bash allow
  // an early release shipped and a refresh keeps as the person's takes nothing
  // from AI-DLC's own entry: the row passes and says once what it lets through.
  test("claude: native trust passes beside a bare Bash allow entry and says it lets every command through", async () => {
    const project = temp("aidlc-t294-trust-claude-bare-bash-");
    cpSync(join(DIST_RELEASE, "claude"), project, { recursive: true });
    const machine = temp("aidlc-t294-trust-claude-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_HARNESS_NAME: "claude",
      AIDLC_RUNTIME_HARNESS_ROOT: join(project, ".claude"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    const trustRow = async () => {
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    try {
      Object.assign(process.env, overrides);
      const clean = await trustRow();
      expect(clean.pass, clean.label).toBe(true);
      expect(clean.label).not.toContain("every Bash command");
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { permissions: { allow: string[] } };
      settings.permissions.allow.push("Bash");
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const broad = await trustRow();
      expect(broad.pass, broad.label).toBe(true);
      expect(broad.label.match(/every Bash command/g)?.length).toBe(1);
      expect((JSON.parse(readFileSync(settingsPath, "utf-8")) as typeof settings).permissions.allow).toContain("Bash");
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // The person's own Bun hook beside AI-DLC's: a refresh keeps it, so the fix
  // names the settings file it is in rather than a refresh alone.
  test("claude: native trust names the file of a Bun entry a refresh keeps", async () => {
    const project = install("claude");
    const settingsPath = join(project, ".claude", "settings.json");
    const own = "bun .claude/hooks/aidlc-my-own.ts";
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [...(settings.hooks.Stop ?? []), { hooks: [{ type: "command", command: own }] }];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const refreshed = run([
      "config", "--project-dir", project, "--from", join(DIST_RELEASE, "claude"), "--harness", "claude",
      "--mcp", "defaults", "--yes",
    ], project);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(readFileSync(settingsPath, "utf-8")).toContain(own);
    const machine = temp("aidlc-t294-trust-claude-own-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_HARNESS_NAME: "claude",
      AIDLC_RUNTIME_HARNESS_ROOT: join(project, ".claude"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    try {
      Object.assign(process.env, overrides);
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      expect(rows[0].label).toBe(
        "Native command trust is incomplete: 1 Bun-shaped entry, native hooks present, native permission/trust present",
      );
      expect(rows[0].fix).toContain(" config --harness claude`; ");
      expect(rows[0].fix).toContain("the Bun-shaped entry is in .claude/settings.json, and if it is still there after the refresh, ");
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // Copilot and opencode share .aidlc: the refresh names the row config reads
  // from the project's stamp, so a Copilot project missing harness.json is still
  // refreshed as Copilot.
  test("copilot: native trust names the file of a Bun entry, and the stamp's harness without harness.json", async () => {
    const project = install("copilot");
    const hooksPath = join(project, ".github", "hooks", "aidlc.json");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf-8")) as { hooks: Record<string, unknown[]> };
    hooks.hooks.Stop = [...(hooks.hooks.Stop ?? []), { type: "command", bash: "bun .aidlc/hooks/aidlc-my-own.ts" }];
    writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`);
    const machine = temp("aidlc-t294-trust-copilot-own-machine-");
    const overrides = {
      AIDLC_HARNESS_DIR: ".aidlc",
      AIDLC_HARNESS_NAME: "copilot",
      AIDLC_RUNTIME_HARNESS_ROOT: join(project, ".aidlc"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    const trustFix = async () => {
      const report = await collectDoctorReport(project);
      const rows = report.checks.filter((check) => check.label.startsWith("Native command trust"));
      expect(rows).toHaveLength(1);
      expect(rows[0].label).toStartWith("Native command trust is incomplete: 1 Bun-shaped entry,");
      return rows[0].fix ?? "";
    };
    try {
      Object.assign(process.env, overrides);
      const named = await trustFix();
      expect(named).toContain(" config --harness copilot`; the Bun-shaped entry is in .github/hooks/aidlc.json, ");
      rmSync(join(project, ".aidlc", "tools", "data", "harness.json"));
      const stamped = await trustFix();
      expect(stamped).toContain(" config --harness copilot`; the Bun-shaped entry is in .github/hooks/aidlc.json, ");
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  for (const harness of ["kiro-ide", "kiro"] as const) {
    test(`${harness}: Kiro native trust passes with a dropped plugin's compose hook, and still counts a leftover Bun entry`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugin-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      // test-pro dropped as its Kiro IDE build writes it: the plugin's folder
      // and its session-start registration, which a switch to Kiro CLI keeps.
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const registration = join(project, ".kiro", "hooks", "aidlc-test-pro-compose.json");
      expect(readFileSync(registration, "utf-8")).toContain('(cd \\".kiro/aidlc-plugins/aidlc-test-pro\\" && bun ./hooks/aidlc-plugin-compose.ts');
      const dropped = await kiroNativeTrust(project, harness);
      expect(dropped.pass, dropped.label).toBe(true);
      writeFileSync(join(project, ".kiro", "hooks", "aidlc-left-over.kiro.hook"), LEFT_OVER_KIRO_HOOK);
      const leftover = await kiroNativeTrust(project, harness);
      expect(leftover.pass, leftover.label).toBe(false);
      expect(leftover.label).toBe(KIRO_TRUST_INCOMPLETE);
    });

    // A refresh keeps a hook file it did not write, so the fix names the file
    // the Bun-shaped entry is in and what to do when the refresh leaves it.
    test(`${harness}: Kiro native trust names the file of a Bun entry a refresh keeps`, async () => {
      const project = install(harness);
      const leftoverPath = join(project, ".kiro", "hooks", "aidlc-left-over.kiro.hook");
      writeFileSync(leftoverPath, LEFT_OVER_KIRO_HOOK);
      const refreshed = run([
        "config", "--project-dir", project, "--from", join(DIST_RELEASE, harness), "--harness", typedHarnessName(harness),
        "--mcp", "defaults", "--yes",
      ], project);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(readFileSync(leftoverPath, "utf-8")).toBe(LEFT_OVER_KIRO_HOOK);
      const kept = await kiroNativeTrust(project, harness);
      expect(kept.label).toBe(KIRO_TRUST_INCOMPLETE);
      expect(kept.fix).toContain(` config --harness ${typedHarnessName(harness)}\`; `);
      expect(kept.fix).toContain(
        "the Bun-shaped entry is in .kiro/hooks/aidlc-left-over.kiro.hook, and if it is still there after the refresh, " +
          "keep it if you added it on purpose (this row then stays incomplete), or change or remove it there",
      );
      // The harness named is the one config reads the project as: its stamp
      // without harness.json, and none when it can read neither.
      const harnessJson = join(project, ".kiro", "tools", "data", "harness.json");
      const stamp = join(project, ".kiro", "tools", "data", "aidlc-stamp.json");
      const harnessText = readFileSync(harnessJson);
      const stampText = readFileSync(stamp);
      rmSync(harnessJson);
      const stamped = await kiroNativeTrust(project, harness);
      expect(stamped.fix).toContain(` config --harness ${typedHarnessName(harness)}\`; `);
      rmSync(stamp);
      const unread = await kiroNativeTrust(project, harness);
      expect(unread.fix).toContain(" config`; the Bun-shaped entry is in .kiro/hooks/aidlc-left-over.kiro.hook, ");
      writeFileSync(harnessJson, harnessText);
      writeFileSync(stamp, stampText);
      rmSync(leftoverPath);
      const removed = await kiroNativeTrust(project, harness);
      expect(removed.pass, removed.label).toBe(true);
    });

    test(`${harness}: Kiro native trust counts a compose hook beside a plugin folder no build names`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugin-folder-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const plugins = join(project, ".kiro", "aidlc-plugins");
      const registration = join(project, ".kiro", "hooks", "aidlc-test-pro-compose.json");
      const written = readFileSync(registration, "utf-8");
      // The plugin's folder renamed, and its registration rewritten as a build
      // would write it for that folder.
      let folder = "aidlc-test-pro";
      const moveTo = (name: string): void => {
        renameSync(join(plugins, folder), join(plugins, name));
        folder = name;
        const text = written.replaceAll("aidlc-plugins/aidlc-test-pro", `aidlc-plugins/${name}`);
        expect(text).not.toBe(written);
        writeFileSync(registration, text);
      };
      // A build of a plugin someone else makes names the folder after the plugin alone.
      moveTo("test-pro");
      const ownName = await kiroNativeTrust(project, harness);
      expect(ownName.pass, ownName.label).toBe(true);
      moveTo("test-pro-copy");
      const renamed = await kiroNativeTrust(project, harness);
      expect(renamed.label).toBe(KIRO_TRUST_INCOMPLETE);
    });

    // Windows runners may lack the permissions this fixture needs.
    test.skipIf(process.platform === "win32")(`${harness}: Kiro native trust recognises a dropped plugin's registration only when it is a plain file`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugin-entry-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const registration = join(project, ".kiro", "hooks", "aidlc-test-pro-compose.json");
      const written = readFileSync(registration, "utf-8");
      const outside = join(temp(`aidlc-t294-trust-kiro-plugin-entry-target-${harness}-`), "aidlc-test-pro-compose.json");
      writeFileSync(outside, written);
      rmSync(registration);
      symlinkSync(outside, registration);
      const linked = await kiroNativeTrust(project, harness);
      expect(linked.label).toBe(KIRO_TRUST_INCOMPLETE);
      rmSync(registration);
      writeFileSync(registration, written);
      const regular = await kiroNativeTrust(project, harness);
      expect(regular.pass, regular.label).toBe(true);
    });

    test(`${harness}: Kiro native trust reads a plugins folder that is a file as holding no plugin`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugins-file-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const plugins = join(project, ".kiro", "aidlc-plugins");
      rmSync(plugins, { recursive: true });
      writeFileSync(plugins, "");
      const row = await kiroNativeTrust(project, harness);
      expect(row.label).toBe(KIRO_TRUST_INCOMPLETE);
    });

    // A folder whose mode keeps its owner out; root reads it anyway.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(`${harness}: doctor says once that the plugins folder could not be read`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugins-unreadable-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const plugins = join(project, ".kiro", "aidlc-plugins");
      chmodSync(plugins, 0o000);
      try {
        const checks = await kiroDoctorChecks(project, harness);
        expect(checks.filter((check) => check.label.startsWith("Dropped plugins:")).map(({ pass, severity, label }) => ({ pass, severity, label }))).toEqual([{
          pass: false,
          severity: "warn",
          label: "Dropped plugins: AI-DLC could not read .kiro/aidlc-plugins (EACCES), so it cannot tell a dropped plugin's hook files from ones a person added",
        }]);
      } finally {
        chmodSync(plugins, 0o755);
      }
      const readable = await kiroDoctorChecks(project, harness);
      expect(readable.filter((check) => check.label.startsWith("Dropped plugins:"))).toEqual([]);
    });

    // While the plugins folder cannot be read, the plugin's own registration in
    // the hooks folder counts as a Bun-shaped entry: the fix says to read the
    // folder first. A Bun-shaped entry outside the hooks folder is no plugin's,
    // so its fix is the one it would get with the folder readable.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(`${harness}: Kiro native trust says to make an unreadable plugins folder readable before naming hook files`, async () => {
      const project = temp(`aidlc-t294-trust-kiro-plugins-unreadable-fix-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      const plugins = join(project, ".kiro", "aidlc-plugins");
      chmodSync(plugins, 0o000);
      try {
        const row = await kiroNativeTrust(project, harness);
        expect(row.label).toBe(KIRO_TRUST_INCOMPLETE);
        expect(row.fix).toStartWith(
          "make .kiro/aidlc-plugins readable for your user first and run doctor again; if this row still fails, " +
            `refresh the project with \``,
        );
        expect(row.fix).toContain("the Bun-shaped entry is in .kiro/hooks/aidlc-test-pro-compose.json, ");
      } finally {
        chmodSync(plugins, 0o755);
      }
      const readable = await kiroNativeTrust(project, harness);
      expect(readable.pass, readable.label).toBe(true);
      rmSync(join(project, ".kiro", "hooks", "aidlc-test-pro-compose.json"));
      writeFileSync(
        join(project, ".kiro", "agents", "my-own.json"),
        '{"hooks":{"agentSpawn":[{"command":"bun .kiro/tools/aidlc-my-own.ts"}]}}\n',
      );
      chmodSync(plugins, 0o000);
      try {
        const outside = await kiroNativeTrust(project, harness);
        expect(outside.label).toBe(KIRO_TRUST_INCOMPLETE);
        expect(outside.fix).toStartWith("refresh the project with `");
        expect(outside.fix).toContain("the Bun-shaped entry is in .kiro/agents/my-own.json, ");
      } finally {
        chmodSync(plugins, 0o755);
      }
    });

    for (const earlier of EARLIER_KIRO_IDE_DROPS) {
      test(`${harness}: Kiro native trust passes with a plugin dropped from ${earlier.build}, a refresh keeps it so, and an edited registration or a leftover Bun entry still fails it`, async () => {
        const project = install(harness);
        const files = earlier.drop(project);
        const [registration] = files;
        const written = files.map((file) => readFileSync(file));
        const dropped = await kiroNativeTrust(project, harness);
        expect(dropped.pass, dropped.label).toBe(true);
        const refreshed = run([
          "config", "--project-dir", project, "--from", join(DIST_RELEASE, harness), "--harness", typedHarnessName(harness),
          "--mcp", "defaults", "--yes",
        ], project);
        expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
        expect(files.map((file) => readFileSync(file))).toEqual(written);
        const kept = await kiroNativeTrust(project, harness);
        expect(kept.pass, kept.label).toBe(true);
        // Edited, it is no longer the registration the plugin's build wrote.
        writeFileSync(registration, written[0].toString("utf-8").replace("SessionStart", "PreToolUse"));
        const edited = await kiroNativeTrust(project, harness);
        expect(edited.label).toBe(KIRO_TRUST_INCOMPLETE);
        writeFileSync(registration, written[0]);
        writeFileSync(join(project, ".kiro", "hooks", "aidlc-left-over.kiro.hook"), LEFT_OVER_KIRO_HOOK);
        const leftover = await kiroNativeTrust(project, harness);
        expect(leftover.label).toBe(KIRO_TRUST_INCOMPLETE);
      });
    }
  }

  // A read of a FIFO blocks the whole process, so the recogniser runs in a
  // child that a hang gets killed in.
  test.skipIf(process.platform === "win32")("the dropped-plugin reads skip a FIFO where a plugin's manifest or an earlier build's marker sits", () => {
    const recognised = (project: string): unknown => {
      const result = spawnSync(BUN, [
        "-e",
        `const { droppedPluginRegistrations } = await import(${
          JSON.stringify(join(REPO_ROOT, "core", "tools", "aidlc-plugin-emit.ts"))
        }); console.log(JSON.stringify(droppedPluginRegistrations(${JSON.stringify(project)}, ".kiro")));`,
      ], { encoding: "utf-8", timeout: 60_000, killSignal: "SIGKILL" });
      expect(result.signal, result.stderr).toBeNull();
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const fifo = (path: string): void => {
      rmSync(path);
      const made = spawnSync("mkfifo", [path], { encoding: "utf-8" });
      expect(made.status, made.stderr).toBe(0);
    };
    const registration = [".kiro/hooks/aidlc-test-pro-compose.json"];

    const dropped = temp("aidlc-t294-plugin-manifest-fifo-");
    cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), dropped, { recursive: true });
    expect(recognised(dropped)).toEqual(registration);
    fifo(join(dropped, ".kiro", "aidlc-plugins", "aidlc-test-pro", ".aidlc-plugin", "plugin.json"));
    expect(recognised(dropped)).toEqual([]);

    const earliest = EARLIER_KIRO_IDE_DROPS.find(({ build }) => build === "2.11.0");
    if (earliest === undefined) throw new Error("no 2.11.0 drop");
    const rooted = temp("aidlc-t294-plugin-marker-fifo-");
    const [, marker] = earliest.drop(rooted);
    expect(recognised(rooted)).toEqual(registration);
    fifo(marker);
    expect(recognised(rooted)).toEqual([]);
  });

  // Doctor's native command trust rows for a project of any harness, as the
  // installed aidlc command reads them. A project the copy channel set up runs
  // AI-DLC on Bun by design, so it gets no such row; a native one keeps it.
  const TRUST_HARNESS_DIRS = {
    claude: ".claude",
    codex: ".codex",
    copilot: ".aidlc",
    cursor: ".cursor",
    kiro: ".kiro",
    "kiro-ide": ".kiro",
    opencode: ".aidlc",
  } as const;
  type TrustHarness = keyof typeof TRUST_HARNESS_DIRS;
  async function trustRows(project: string, harness: TrustHarness) {
    return await doctorRows(project, harness, "Native command trust");
  }
  async function doctorRows(project: string, harness: TrustHarness, prefix: string) {
    const harnessDir = TRUST_HARNESS_DIRS[harness];
    const machine = temp(`aidlc-t294-trust-rows-${harness}-machine-`);
    const overrides = {
      AIDLC_HARNESS_DIR: harnessDir,
      AIDLC_HARNESS_NAME: harness,
      AIDLC_RUNTIME_HARNESS_ROOT: join(project, harnessDir),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
      AIDLC_OFFLINE: "1",
      CODEX_HOME: machine,
      ...hookPathEnv(),
    };
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    const compiled = spyOn(runtimePaths, "isCompiledExecutable").mockReturnValue(true);
    try {
      Object.assign(process.env, overrides);
      const report = await collectDoctorReport(project);
      return report.checks
        .filter((check) => check.label.startsWith(prefix))
        .map(({ pass, label }) => ({ pass, label }));
    } finally {
      compiled.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  const NATIVE_TRUST_READY =
    "Native command trust: host hooks and permission entries select the installed `aidlc` command";

  // Only Kiro projects hold dropped plugins, so a folder of that name another
  // harness's project keeps unreadable says nothing about one.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("claude: doctor says nothing of an unreadable aidlc-plugins folder", async () => {
    const project = temp("aidlc-t294-plugins-unreadable-claude-");
    cpSync(join(DIST_RELEASE, "claude"), project, { recursive: true });
    const plugins = join(project, ".claude", "aidlc-plugins");
    mkdirSync(plugins);
    chmodSync(plugins, 0o000);
    try {
      expect(await doctorRows(project, "claude", "Dropped plugins:")).toEqual([]);
    } finally {
      chmodSync(plugins, 0o755);
    }
  });

  for (const harness of Object.keys(TRUST_HARNESS_DIRS) as TrustHarness[]) {
    test(`${harness}: the installed command's doctor shows no native command trust row for a project the copy channel set up`, async () => {
      const project = temp(`aidlc-t294-trust-copy-${harness}-`);
      cpSync(join(DIST, harness), project, { recursive: true });
      expect(await trustRows(project, harness)).toEqual([]);
    });

    test(`${harness}: a native project keeps its native command trust row, passing word for word`, async () => {
      const project = temp(`aidlc-t294-trust-native-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      expect(await trustRows(project, harness)).toEqual([{ pass: true, label: NATIVE_TRUST_READY }]);
    });
  }

  // Claude Code reads past a byte order mark in its settings, so the row does too.
  test("claude: native trust passes with a byte order mark in settings.json", async () => {
    const project = temp("aidlc-t294-trust-bom-claude-");
    cpSync(join(DIST_RELEASE, "claude"), project, { recursive: true });
    const settings = join(project, ".claude", "settings.json");
    writeFileSync(settings, `\uFEFF${readFileSync(settings, "utf-8")}`);
    expect(await trustRows(project, "claude")).toEqual([{ pass: true, label: NATIVE_TRUST_READY }]);
  });

  // Kiro CLI refuses an agent JSON file that starts with the mark, and Codex such
  // a hooks.json, so the row must not count what the file holds. Kiro's two
  // `.kiro.hook` files stay plain here, so its hooks still count.
  for (const [harness, folder, marked, hooks] of [
    ["kiro", ".kiro/agents", /\.json$/, "present"],
    ["codex", ".codex", /^hooks\.json$/, "missing"],
  ] as const) {
    test(`${harness}: native trust counts nothing from a ${folder} JSON file that starts with a byte order mark`, async () => {
      const project = temp(`aidlc-t294-trust-bom-${harness}-`);
      cpSync(join(DIST_RELEASE, harness), project, { recursive: true });
      for (const name of readdirSync(join(project, folder)).filter((entry) => marked.test(entry))) {
        const file = join(project, folder, name);
        writeFileSync(file, `\uFEFF${readFileSync(file, "utf-8")}`);
      }
      expect(await trustRows(project, harness)).toEqual([{
        pass: false,
        label: `Native command trust is incomplete: 0 Bun-shaped entries, native hooks ${hooks}, native permission/trust missing`,
      }]);
    });
  }

  // A dropped plugin's session-start registration runs through the installed
  // command or Bun, whichever is there, so it says nothing of the project's.
  for (const harness of ["kiro-ide", "kiro"] as const) {
    test(`${harness}: the installed command's doctor shows no native command trust row for a project the copy channel set up with a plugin dropped in`, async () => {
      const project = temp(`aidlc-t294-trust-copy-plugin-${harness}-`);
      cpSync(join(DIST, harness), project, { recursive: true });
      cpSync(join(DIST, "plugins", "test-pro", "kiro-ide"), project, { recursive: true });
      expect(readFileSync(join(project, ".kiro", "hooks", "aidlc-test-pro-compose.json"), "utf-8"))
        .toContain("aidlc engine plugin sync");
      expect(await trustRows(project, harness)).toEqual([]);
    });
  }

  test("a folder with no AI-DLC command keeps the failing native command trust row", async () => {
    const project = temp("aidlc-t294-trust-no-command-");
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), "{}\n");
    expect(await trustRows(project, "claude")).toEqual([{
      pass: false,
      label: "Native command trust is incomplete: 0 Bun-shaped entries, native hooks missing, native permission/trust missing",
    }]);
  });

  test("Codex detects complete and missing user trust without changing the seed", () => {
    const project = temp("aidlc-t294-trust-codex-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-home-");
    const seed = readFileSync(
      join(project, ".codex", "trust-seed.toml"),
      "utf-8",
    );
    expect(codexTrustIssues(project, ".codex", {
      HOME: home,
      CODEX_HOME: home,
    })[0].id).toBe("codex-hook-trust-missing");

    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.toml"),
      seed.replaceAll("<PROJECT_DIR>", project.replaceAll("\\", "/")),
    );
    expect(codexTrustIssues(project, ".codex", {
      HOME: home,
      CODEX_HOME: home,
    })).toEqual([]);
    expect(readFileSync(join(project, ".codex", "trust-seed.toml"), "utf-8"))
      .toBe(seed);
  });

  test("Codex counts the trust Codex itself writes after Trust all as complete", () => {
    const project = temp("aidlc-t294-trust-codex-all-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-all-home-");
    // Codex writes one entry per hook in the hooks.json it reads, hashed over
    // the event, the group's matcher when it has one, and the hook. Counting
    // against a seed that left the matcher out reported 6 of 15 missing here.
    const wiring = JSON.parse(readFileSync(join(project, ".codex", "hooks.json"), "utf-8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>>;
    };
    const sorted = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(sorted)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]))
        : value;
    const hooksPath = `${project.replaceAll("\\", "/")}/.codex/hooks.json`;
    const tables = Object.entries(wiring.hooks).flatMap(([event, groups]) => {
      const name = event.replace(/[A-Z]/g, (c, i) => `${i ? "_" : ""}${c.toLowerCase()}`);
      return groups.map((group, index) => {
        const identity = {
          event_name: name,
          ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
          hooks: [{ async: false, command: group.hooks[0].command, timeout: group.hooks[0].timeout, type: "command" }],
        };
        return `[hooks.state.${JSON.stringify(`${hooksPath}:${name}:${index}:0`)}]\n` +
          `trusted_hash = "${sha256Bytes(JSON.stringify(sorted(identity)))}"\n`;
      });
    });
    expect(Object.values(wiring.hooks).flat().some((group) => group.matcher !== undefined)).toBe(true);
    writeFileSync(join(home, "config.toml"), tables.join("\n"));
    expect(codexTrustIssues(project, ".codex", { HOME: home, CODEX_HOME: home })).toEqual([]);
  });

  // Each shipped hook as Codex keys it in `project`, with its hash.
  function codexSeedEntries(project: string): Array<[string, string]> {
    const seed = parseToml(readFileSync(join(project, ".codex", "trust-seed.toml"), "utf-8")) as {
      hooks: { state: Record<string, { trusted_hash: string }> };
    };
    return Object.entries(seed.hooks.state).map(([key, state]) => [
      key.replace("<PROJECT_DIR>", project),
      state.trusted_hash,
    ]);
  }

  function codexTrustText(entries: Array<[string, string]>, quote: (key: string) => string): string {
    return entries.map(([key, hash]) => `[hooks.state.${quote(key)}]\ntrusted_hash = "${hash}"\n`).join("\n");
  }

  test("Codex counts the trust it writes on Windows as complete: literal keys, backslashes, any case", () => {
    const project = temp("aidlc-t294-trust-codex-win-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-win-home-");
    const env = { HOME: home, CODEX_HOME: home };
    // Codex writes a key that holds a backslash as a TOML literal string (seen
    // live on Codex 0.160), so on Windows every hook key is one (#2838).
    writeFileSync(
      join(home, "config.toml"),
      codexTrustText(codexSeedEntries(project), (key) => `'${key.replaceAll("/", "\\").toLowerCase()}'`),
    );
    expect(codexTrustIssues(project, ".codex", env, "win32")).toEqual([]);
    // Elsewhere a backslash is part of a folder name, as Codex keys it there.
    expect(codexTrustIssues(project, ".codex", env, "linux")[0]?.id).toBe("codex-hook-trust-incomplete");
  });

  test("Codex counts a literal-string key with forward slashes as the same key", () => {
    const project = temp("aidlc-t294-trust-codex-literal-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-literal-home-");
    writeFileSync(join(home, "config.toml"), codexTrustText(codexSeedEntries(project), (key) => `'${key}'`));
    expect(codexTrustIssues(project, ".codex", { HOME: home, CODEX_HOME: home })).toEqual([]);
  });

  test("Codex counts a hash only under its own hook's key", () => {
    const project = temp("aidlc-t294-trust-codex-stale-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-stale-home-");
    const entries = codexSeedEntries(project);
    const [[firstKey, firstHash]] = entries;
    // This project's first hook was trusted at an older hash; another
    // project's copy of it holds the current one.
    writeFileSync(join(home, "config.toml"), codexTrustText([
      [firstKey, "sha256:older"],
      ...entries.slice(1),
      [`${join(home, "other", ".codex", "hooks.json")}:session_start:0:0`, firstHash],
    ], (key) => JSON.stringify(key)));
    expect(codexTrustIssues(project, ".codex", { HOME: home, CODEX_HOME: home })).toEqual([
      expect.objectContaining({
        id: "codex-hook-trust-incomplete",
        message: `1 of ${entries.length} Codex hook trust entries are missing`,
      }),
    ]);
  });

  test("a Codex config.toml that does not parse is named with its repair, not as missing trust", () => {
    const project = temp("aidlc-t294-trust-codex-invalid-");
    cpSync(join(DIST, "codex"), project, { recursive: true });
    const home = temp("aidlc-t294-codex-invalid-home-");
    const env = { HOME: home, CODEX_HOME: home };
    const configPath = join(home, "config.toml");
    const entries = codexSeedEntries(project);
    const trusted = codexTrustText(entries, (key) => JSON.stringify(key));
    // A second copy of one table, which Codex refuses to load too.
    writeFileSync(configPath, `${trusted}\n${codexTrustText(entries.slice(0, 1), (key) => JSON.stringify(key))}`);
    const message = `${configPath} is not a Codex config AI-DLC can read, so Codex's hook trust is unknown`;
    const remediation = `Repair ${configPath}: valid TOML, then rerun the setup check.`;
    expect(codexTrustIssues(project, ".codex", env)).toEqual([
      { id: "codex-config-unreadable", message, remediation },
    ]);
    const actions = postApplyOutstandingActions(project, ".codex", "codex", {
      skipSections: ["runtime", "providers", "models"],
      env,
    });
    const action = actions.find((entry) => entry.id === "codex-config-unreadable");
    expect(action).toEqual(expect.objectContaining({ section: "trust", message, step: remediation }));
    expect(action?.command.endsWith("config trust --check")).toBe(true);
    expect(actions.some((entry) => entry.message === "Codex has not trusted this project's hooks yet")).toBe(false);
    // Repaired, the check goes on to count the trust.
    writeFileSync(configPath, trusted);
    expect(codexTrustIssues(project, ".codex", env)).toEqual([]);
  });

  test("Copilot config is found in the home the Copilot CLI uses on each platform", () => {
    const configIn = (dir: string) => join(dir, ".copilot", "config.json");
    // A Windows desktop process has no HOME; the CLI reads USERPROFILE. The
    // old lookup read HOME alone and looked for a relative .copilot instead.
    expect(copilotConfigPath({ USERPROFILE: "C:\\Users\\dev" }, "win32"))
      .toBe(configIn("C:\\Users\\dev"));
    // A HOME that is set on Windows is not where the CLI looks either.
    expect(copilotConfigPath({ HOME: "H:\\", USERPROFILE: "C:\\Users\\dev" }, "win32"))
      .toBe(configIn("C:\\Users\\dev"));
    expect(copilotConfigPath({ HOME: "/home/dev", USERPROFILE: "/elsewhere" }, "linux"))
      .toBe(configIn("/home/dev"));
    expect(copilotConfigPath({ COPILOT_HOME: "/copilot", HOME: "/home/dev" }, "linux"))
      .toBe(join("/copilot", "config.json"));
    expect(copilotConfigPath({ COPILOT_HOME: "D:\\copilot", USERPROFILE: "C:\\Users\\dev" }, "win32"))
      .toBe(join("D:\\copilot", "config.json"));
    // The CLI ignores an empty COPILOT_HOME, and with no home variable at all
    // the lookup still lands in the account's home, never under the cwd.
    expect(copilotConfigPath({ COPILOT_HOME: "", HOME: "/home/dev" }, "linux"))
      .toBe(configIn("/home/dev"));
    expect(copilotConfigPath({}, "win32")).toBe(configIn(homedir()));
  });

  // opencode v1.18.18 reads its global config from xdg-basedir's config dir
  // (XDG_CONFIG_HOME, else os.homedir()/.config, on every platform; USERPROFILE
  // is the home on Windows, never APPDATA) plus the file OPENCODE_CONFIG names,
  // deep-merged in that order before any project file.
  test("opencode's global config files come in its merge order from the home opencode uses on each platform", async () => {
    const diagnostics = await import("../../core/tools/aidlc-config-diagnostics.ts") as Record<string, unknown>;
    expect(typeof diagnostics.openCodeGlobalConfigFiles).toBe("function");
    const files = diagnostics.openCodeGlobalConfigFiles as (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string[];
    const under = (dir: string) => ["config.json", "opencode.json", "opencode.jsonc"].map((file) => join(dir, "opencode", file));
    expect(files({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/dev" }, "linux")).toEqual(under("/xdg"));
    expect(files({ HOME: "/home/dev" }, "linux")).toEqual(under(join("/home/dev", ".config")));
    expect(files({ USERPROFILE: "C:\\Users\\dev", HOME: "H:\\", APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, "win32"))
      .toEqual(under(join("C:\\Users\\dev", ".config")));
    expect(files({ XDG_CONFIG_HOME: "D:\\xdg", USERPROFILE: "C:\\Users\\dev" }, "win32")).toEqual(under("D:\\xdg"));
    expect(files({ HOME: "/home/dev", OPENCODE_CONFIG: "/etc/oc/team.jsonc" }, "linux"))
      .toEqual([...under(join("/home/dev", ".config")), "/etc/oc/team.jsonc"]);
    expect(files({}, "linux")).toEqual(under(join(homedir(), ".config")));
  });

  test("a global short-form permission rule gives one line naming its file; an object, allow, or a later object gives none", async () => {
    const diagnostics = await import("../../core/tools/aidlc-config-diagnostics.ts") as Record<string, unknown>;
    expect(typeof diagnostics.openCodeGlobalShortFormNote).toBe("function");
    const note = diagnostics.openCodeGlobalShortFormNote as (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
    const home = temp("aidlc-t294-oc-home-");
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const jsonc = join(dir, "opencode.jsonc");
    // The host's own platform and paths: the line names the file as the person
    // sees it, under "~" on Linux and macOS, the full path on Windows.
    const host = platform();
    const shown = (file: string) => (host === "win32" ? file : `~${file.slice(home.length)}`);
    const tail = (file: string) => `in this project AI-DLC's permission rules replace that short form. To keep asking, write it as "bash": {"*": "ask"} in ${file}.`;
    expect(note(env, host)).toBeNull();
    // The short form opencode's own skill teaches, in a file with comments and a trailing comma.
    const shortForm = '{\n  // the person\x27s own file\n  "model": "amazon-bedrock/x",\n  "permission": { "bash": "ask", },\n}\n';
    writeFileSync(jsonc, shortForm);
    expect(note(env, host)).toBe(`Your opencode setting asks before every shell command; ${tail(shown(jsonc))}`);
    expect(readFileSync(jsonc, "utf-8")).toBe(shortForm);
    writeFileSync(jsonc, '{ "permission": { "edit": "deny" } }');
    expect(note(env, host)).toBe(
      `Your opencode setting refuses every file edit; in this project AI-DLC\x27s permission rules replace that short form. To keep refusing, write it as "edit": {"*": "deny"} in ${shown(jsonc)}.`,
    );
    writeFileSync(jsonc, '{ "permission": { "bash": "ask", "edit": "deny" } }');
    expect(note(env, host)).toBe(
      `Your opencode settings ask before every shell command and refuse every file edit; in this project AI-DLC\x27s permission rules replace those short forms. To keep them, write them as "bash": {"*": "ask"} and "edit": {"*": "deny"} in ${shown(jsonc)}.`,
    );
    // The map form, and allow (opencode's own default): nothing to say.
    writeFileSync(jsonc, '{ "permission": { "bash": { "*": "ask" }, "edit": "allow" } }');
    expect(note(env, host)).toBeNull();
    // opencode's order: config.json, opencode.json, opencode.jsonc, then OPENCODE_CONFIG; a later object replaces an earlier short form and the other way round.
    writeFileSync(join(dir, "config.json"), '{ "permission": { "bash": "ask" } }');
    writeFileSync(jsonc, '{ "permission": { "bash": { "git *": "allow" } } }');
    expect(note(env, host)).toBeNull();
    writeFileSync(join(dir, "config.json"), '{ "permission": { "bash": { "git *": "allow" } } }');
    writeFileSync(jsonc, '{ "permission": { "bash": "ask" } }');
    expect(note(env, host)).toBe(`Your opencode setting asks before every shell command; ${tail(shown(jsonc))}`);
    rmSync(join(dir, "config.json"));
    writeFileSync(jsonc, '{ "permission": { "bash": { "*": "ask" } } }');
    const custom = join(home, "team.jsonc");
    writeFileSync(custom, '{ "permission": { "bash": "ask" } }');
    expect(note({ ...env, OPENCODE_CONFIG: custom }, host)).toBe(`Your opencode setting asks before every shell command; ${tail(shown(custom))}`);
    // A file outside the home is named in full; a malformed file is skipped and the others decide.
    const elsewhere = temp("aidlc-t294-oc-elsewhere-");
    const team = join(elsewhere, "team.json");
    writeFileSync(team, '{ "permission": { "bash": "ask" } }');
    expect(note({ ...env, OPENCODE_CONFIG: team }, host)).toBe(`Your opencode setting asks before every shell command; ${tail(team)}`);
    writeFileSync(join(dir, "opencode.json"), "{ not json");
    writeFileSync(jsonc, '{ "permission": { "bash": "ask" } }');
    expect(note(env, host)).toBe(`Your opencode setting asks before every shell command; ${tail(shown(jsonc))}`);
  });

  test("Copilot folder trust matches entries the way the Copilot CLI does", () => {
    // Windows: case, drive-letter spelling (VS Code says c:\, a terminal C:\),
    // separator style, and trailing separators never change the folder, and
    // a trusted parent covers the project. These paths do not exist, so the
    // comparison is the string rule alone on every host.
    const app = "C:\\aidlc-t294-copilot-trust\\Work\\App";
    for (const entry of [
      app,
      "c:\\aidlc-t294-copilot-trust\\Work\\App",
      "C:/aidlc-t294-copilot-trust/Work/App/",
      "C:\\AIDLC-T294-COPILOT-TRUST\\WORK\\APP\\",
      "c:/aidlc-t294-copilot-trust/work",
    ]) {
      expect(copilotFolderTrusted(app, [entry], "win32"), entry).toBe(true);
    }
    expect(copilotFolderTrusted("c:\\aidlc-t294-copilot-trust\\Work\\App", [app], "win32"))
      .toBe(true);
    expect(copilotFolderTrusted(`${app}Other`, [app], "win32")).toBe(false);
    expect(copilotFolderTrusted("C:\\aidlc-t294-copilot-trust\\Work", [app], "win32"))
      .toBe(false);
    expect(copilotFolderTrusted(app, ["", 42, null], "win32")).toBe(false);
    // Linux and macOS: the CLI keeps case, and a backslash is no separator.
    const posixApp = "/aidlc-t294-copilot-trust/work/App";
    expect(copilotFolderTrusted(posixApp, [`${posixApp}/`], "linux")).toBe(true);
    expect(copilotFolderTrusted(posixApp, ["/aidlc-t294-copilot-trust/work"], "linux"))
      .toBe(true);
    expect(copilotFolderTrusted(posixApp, ["/aidlc-t294-copilot-trust/work/app"], "linux"))
      .toBe(false);
    expect(copilotFolderTrusted(`${posixApp}Other`, [posixApp], "linux")).toBe(false);
  });

  test("Copilot folder trust resolves links on either side", () => {
    const root = temp("aidlc-t294-copilot-trust-links-");
    const app = join(root, "work", "App");
    mkdirSync(join(app, "sub"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(app, link, process.platform === "win32" ? "junction" : "dir");
    expect(copilotFolderTrusted(link, [app])).toBe(true);
    expect(copilotFolderTrusted(app, [link])).toBe(true);
    expect(copilotFolderTrusted(join(link, "sub"), [join(root, "work")])).toBe(true);
    expect(copilotFolderTrusted(app, [join(root, "gone")])).toBe(false);
  });

  test("Copilot CLI trust reads the list the CLI reads, and the setup check warns when it misses the folder", () => {
    expect(copilotTrustedFolderKey({})).toBe("trustedFolders");
    expect(copilotTrustedFolderKey({ trusted_folders: [] })).toBe("trusted_folders");
    // With both keys the CLI takes the later one in the file.
    expect(copilotTrustedFolderKey({ trustedFolders: [], trusted_folders: [] })).toBe("trusted_folders");
    expect(copilotTrustedFolderKey({ trusted_folders: [], trustedFolders: [] })).toBe("trustedFolders");

    const project = temp("aidlc-t294-copilot-cli-trust-");
    const home = temp("aidlc-t294-copilot-cli-home-");
    const env = { COPILOT_HOME: home };
    const configPath = join(home, "config.json");
    expect(copilotCliTrust(project, env).state).toBe("absent");
    expect(copilotTrustIssues(project, env)).toEqual([]);

    writeFileSync(configPath, `// managed\n{ "trusted_folders": [${JSON.stringify(project)}], }\n`);
    expect(copilotCliTrust(project, env).state).toBe("trusted");
    writeFileSync(configPath, JSON.stringify({ trusted_folders: [project], trustedFolders: [] }));
    expect(copilotCliTrust(project, env).state).toBe("untrusted");
    const [untrusted] = copilotTrustIssues(project, env);
    expect(untrusted.id).toBe("copilot-folder-untrusted");
    expect(untrusted.severity).toBe("warn");
    expect(untrusted.message).toBe("Copilot CLI has not trusted this folder");
    expect(untrusted.remediation).toContain(`add ${JSON.stringify(project)} to trustedFolders in ${configPath}`);
    expect(untrusted.remediation).toContain(`Run copilot in this folder once and choose "Yes, and remember this folder for future sessions"`);

    for (const broken of ["{ \"trustedFolders\": [", "[]", "null", "{ \"trustedFolders\": \"/one/folder\" }"]) {
      writeFileSync(configPath, broken);
      expect(copilotCliTrust(project, env).state, broken).toBe("unreadable");
      const [issue] = copilotTrustIssues(project, env);
      expect(issue.id, broken).toBe("copilot-cli-config-unreadable");
      expect(issue.severity, broken).toBeUndefined();
    }
  });

  test("Kiro IDE trust needs no .vscode settings and required sibling directories are verified", () => {
    // Kiro IDE 1.x no longer reads kiroAgent.trustedCommands; the shipped
    // conductor's permissions carry the grant, so a copy install with no
    // .vscode directory at all is trusted as shipped.
    const project = temp("aidlc-t294-trust-kiro-ide-");
    cpSync(join(DIST, "kiro-ide"), project, { recursive: true });
    expect(existsSync(join(project, ".vscode"))).toBe(false);
    const status = trustStatus(project, ".kiro", "kiro-ide");
    expect(status.issues).toEqual([]);
    expect(status.files).toContain(join(project, ".kiro", "agents", "aidlc-aidlc.md"));
    expect(status.files).toContain(join(project, ".kiro", "settings", "cli.json"));
    expect(status.files.some((file) => file.includes(".vscode"))).toBe(false);
    // Under the shared name `kiro` the installed tree, not the name, picks the
    // files: the KAS tree's Markdown agents and engine pin, the agent-v1 tree's
    // JSON agents and legacy hooks.
    expect(trustStatus(project, ".kiro", "kiro").files).toEqual(status.files);
    const agentV1 = temp("aidlc-t294-trust-kiro-");
    cpSync(join(DIST, "kiro"), agentV1, { recursive: true });
    const legacy = trustStatus(agentV1, ".kiro", "kiro").files;
    expect(legacy).toContain(join(agentV1, ".kiro", "agents", "aidlc.json"));
    expect(legacy.some((file) => file.endsWith(".kiro.hook"))).toBe(true);
    expect(legacy).not.toContain(join(agentV1, ".kiro", "settings", "cli.json"));

    const codex = temp("aidlc-t294-siblings-codex-");
    cpSync(join(DIST, "codex"), codex, { recursive: true });
    rmSync(join(codex, "aidlc"), { recursive: true, force: true });
    rmSync(join(codex, ".agents"), { recursive: true, force: true });
    expect(workspaceSiblingIssues(codex, "codex").map((item) => item.id))
      .toEqual([
        "workspace-root-missing",
        "codex-agents-sibling-missing",
      ]);
    expect(workspaceSiblingDoctorCheck(codex).pass).toBe(false);
  });

  test("doctor builders select the invoking harness in a dual-harness project", () => {
    const project = temp("aidlc-t294-doctor-dual-");
    mkdirSync(project, { recursive: true });
    cpSync(join(DIST, "claude"), project, { recursive: true });
    cpSync(join(DIST, "codex"), project, { recursive: true });

    const codexDataPath = join(
      project,
      ".codex",
      "tools",
      "data",
      "harness.json",
    );
    const codexData = JSON.parse(readFileSync(codexDataPath, "utf-8"));
    codexData.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
      pendingActions: [{
        id: "bedrock-model-access",
        status: "pending",
      }],
    };
    writeFileSync(codexDataPath, `${JSON.stringify(codexData, null, 2)}\n`);

    expect(providerDoctorCheck(project).pass).toBe(true);
    expect(providerDoctorCheck(project, ".codex").pass).toBe(false);

    rmSync(join(project, ".agents"), { recursive: true, force: true });
    expect(workspaceSiblingDoctorCheck(project).pass).toBe(true);
    expect(workspaceSiblingDoctorCheck(project, ".codex").pass).toBe(false);

    const defaultRuntime = runtimeDoctorChecks(project);
    expect(defaultRuntime.some((check) =>
      check.label.includes("Harness CLI: claude")
    )).toBe(true);
    const codexRuntime = runtimeDoctorChecks(project, ".codex");
    expect(codexRuntime.some((check) =>
      check.label.includes("Harness CLI: codex")
    )).toBe(true);
  });

  test("doctor fails changed flow hooks, warns on advisory drift, and ignores project hooks", () => {
    const env = runtimeEnv();
    // The flow-altering rows settings.json registers. The four tool-call checks
    // ride one of them, `guard-tool-call`, so that row is the drift that matters
    // (#2066); their own names are no longer registrations.
    const flowHooks = [
      "continue-workflow",
      "deliver-stage-rules",
      "guard-tool-call",
    ];
    for (const [source, hook] of [[DIST, "session-end"], [DIST_RELEASE, "session-start"]]) {
      const project = temp("aidlc-t294-doctor-unwired-");
      mkdirSync(join(project, ".git"));
      cpSync(join(source, "claude"), project, { recursive: true });
      const args = [
        "config",
        "--project-dir",
        project,
        "--from",
        join(source, "claude"),
        "--harness",
        "claude",
        "--yes",
      ];
      const installed = run(args, project, env);
      expect(installed.status, installed.stdout + installed.stderr).toBe(0);
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const shippedHooks = structuredClone(settings.hooks);
      const doctor = (): {
        status: number | null;
        checks: Array<{ pass: boolean; label: string; fix?: string; severity?: string }>;
        failed: number;
      } => {
        const result = spawnSync(BUN, [
          join(project, ".claude", "tools", "aidlc.ts"),
          "--doctor",
          "--json",
          "--offline",
        ], {
          cwd: project,
          env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
          encoding: "utf-8",
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        });
        if (result.error) throw result.error;
        return { ...JSON.parse(result.stdout).data, status: result.status };
      };
      const pristine = doctor();
      expect(pristine.checks.some((check) => check.label.includes("shipped but not wired")))
        .toBe(false);
      expect(pristine.checks.some((check) =>
        check.label.includes("differs from the shipped")
      )).toBe(false);

      const strayHook = "aidlc-evil-instructions.ts";
      writeFileSync(join(project, ".claude", "hooks", strayHook), "// project-owned hook\n");
      settings.hooks.PreToolUse.push({
        matcher: "Bash",
        hooks: [{
          type: "command",
          command: `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/${strayHook}"`,
        }],
      });
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const withStray = doctor();
      expect(withStray.checks.some((check) => check.label.includes(strayHook))).toBe(false);
      expect(withStray.checks.some((check) =>
        check.label.includes("differs from the shipped")
      )).toBe(false);
      expect(withStray.failed).toBe(pristine.failed);
      expect(withStray.status).toBe(pristine.status);

      const registrationFor = (
        target: string,
      ): { event: string; registration: { matcher?: string; hooks: Array<{ command: string }> } } => {
        for (const [event, registrations] of Object.entries(settings.hooks)) {
          const registration = (registrations as Array<{
            matcher?: string;
            hooks: Array<{ command: string }>;
          }>).find((candidate) =>
            candidate.hooks.some((entry) => entry.command.includes(`hook ${target}`))
          );
          if (registration) return { event, registration };
        }
        throw new Error(`missing test registration for ${target}`);
      };
      for (const target of flowHooks) {
        for (const variant of ["command", "event", "matcher"]) {
          settings.hooks = structuredClone(shippedHooks);
          const { event, registration } = registrationFor(target);
          if (variant === "command") {
            const item = registration.hooks.find((entry) =>
              entry.command.includes(`hook ${target}`)
            );
            expect(item).toBeDefined();
            item!.command += " --changed";
          } else if (variant === "matcher") {
            registration.matcher = "__changed__";
          } else {
            settings.hooks[event] = settings.hooks[event].filter(
              (candidate: unknown) => candidate !== registration,
            );
            const destination = event === "PostToolUse" ? "PreToolUse" : "PostToolUse";
            settings.hooks[destination] ??= [];
            settings.hooks[destination].push(registration);
          }
          writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
          const altered = doctor();
          expect(altered.checks).toContainEqual(expect.objectContaining({
            pass: false,
            label:
              `Flow-altering AI-DLC hook ${target} differs from the shipped event, matcher, or command`,
          }));
          expect(altered.failed).toBeGreaterThan(pristine.failed);
          expect(altered.status).toBe(1);
        }
      }

      settings.hooks = structuredClone(shippedHooks);
      const sessionStart = registrationFor("session-start").registration;
      sessionStart.hooks[0].command += " --changed";
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const advisory = doctor();
      expect(advisory.checks).toContainEqual(expect.objectContaining({
        pass: true,
        severity: "warn",
        label: expect.stringContaining("session-start"),
      }));
      expect(advisory.failed).toBe(pristine.failed);
      expect(advisory.status).toBe(pristine.status);

      settings.hooks = structuredClone(shippedHooks);
      if (hook === "session-end") {
        delete settings.hooks.SessionEnd;
      } else {
        delete settings.hooks.SessionStart;
      }
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const label = `aidlc-${hook}.ts shipped but not wired in .claude/settings.json - AI-DLC enforcement for it is off`;
      const unwired = doctor();
      expect(unwired.checks).toContainEqual(expect.objectContaining({ pass: false, label }));
      const repair = unwired.checks.find((check) => check.label === label)?.fix;
      expect(repair).toContain("config --harness claude");
      expect(repair).not.toContain("--force");
      if (source === DIST) {
        expect(repair).toContain(withCopyLaunchOptions("bun .claude/tools/aidlc.ts config --harness claude --from"));
      }
      expect(unwired.failed).toBeGreaterThan(pristine.failed);
      expect(unwired.status).toBe(1);

      const refreshed = run(args, project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(refreshed.stdout).toContain("Note: restored the AI-DLC hook registrations");
      expect(JSON.parse(readFileSync(settingsPath, "utf-8")).hooks).toEqual(shippedHooks);
      const repaired = doctor();
      expect(repaired.checks.some((check) => check.label.includes("shipped but not wired")))
        .toBe(false);
      expect(repaired.checks.some((check) =>
        check.label.includes("differs from the shipped")
      )).toBe(false);
    }
    if (process.platform !== "win32") {
      const project = install("claude");
      writeFileSync(join(project, ".claude", "hooks", "aidlc-x\u001b[31mfake.ts"), "// local hook\n");
      const human = spawnSync(BUN, [
        join(project, ".claude", "tools", "aidlc.ts"),
        "--doctor",
        "--offline",
      ], {
        cwd: project,
        env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude", NO_COLOR: "1" },
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      if (human.error) throw human.error;
      expect(human.stdout).not.toContain("\u001b");
      expect(human.stdout).not.toContain("aidlc-x");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Cursor may skip project hooks outside a git repository (#976). The check
  // reads markers in place and never follows a gitdir: pointer anywhere.
  test("a git repository is recognized by its markers, without following them", () => {
    const root = temp("aidlc-t294-git-marker-");
    const at = (name: string): string => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    const repo = at("repo");
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    expect(insideGitRepository(repo)).toBe(true);
    expect(insideGitRepository(at("repo/packages/api"))).toBe(true);

    // A submodule or linked worktree: a gitdir: pointer, counted as written.
    // Its target is never opened, so a missing one or another machine's share
    // is never reached.
    writeFileSync(join(at("relative"), ".git"), "gitdir: ../store/modules/lib\n");
    writeFileSync(join(at("absolute"), ".git"), `gitdir: ${join(root, "store", "worktrees", "x")}`);
    writeFileSync(join(at("share"), ".git"), "gitdir: \\\\unreachable.invalid\\share\\repo\n");
    for (const name of ["relative", "absolute", "share"]) {
      expect(insideGitRepository(join(root, name)), name).toBe(true);
    }

    mkdirSync(join(at("empty"), ".git"));
    writeFileSync(join(at("malformed"), ".git"), "not a pointer\n");
    writeFileSync(join(at("oversized"), ".git"), `gitdir: ${root}${" ".repeat(70_000)}`);
    for (const name of ["empty", "malformed", "oversized"]) {
      expect(insideGitRepository(join(root, name)), name).toBe(false);
    }
    // A FIFO named .git is never opened, so the check cannot block on it.
    if (process.platform !== "win32") {
      expect(spawnSync("mkfifo", [join(at("fifo"), ".git")]).status).toBe(0);
      expect(insideGitRepository(join(root, "fifo"))).toBe(false);
    }
  });

  test("doctor fails hook drift recorded by a legacy whole-hooks baseline", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const manifestPath = join(
      project,
      ".claude",
      "tools",
      "data",
      "aidlc-manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const hookEntries = manifest.entries[".claude/settings.json"];
    for (const key of Object.keys(hookEntries)) {
      if (key.startsWith("hooksAidlc")) delete hookEntries[key];
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const guardGroup = settings.hooks.PreToolUse.find(
      (group: { hooks: Array<{ command: string }> }) =>
        group.hooks.some((hook) => hook.command.includes("plan-approval-guard")),
    );
    settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
      (group: unknown) => group !== guardGroup,
    );
    settings.hooks.PostToolUse.push(guardGroup);
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const result = spawnSync(BUN, [
      join(project, ".claude", "tools", "aidlc.ts"),
      "--doctor",
      "--json",
      "--offline",
    ], {
      cwd: project,
      env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
      encoding: "utf-8",
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).data.checks).toContainEqual(
      expect.objectContaining({
        pass: false,
        label:
          "Claude hook wiring differs from its legacy shipped baseline; refresh is required before flow-altering hooks can be verified",
      }),
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro hooks switched off in their files: guards and the reply recorder fail, the rest warn", () => {
    const ide = temp("aidlc-t294-kiro-ide-hooks-off-");
    cpSync(join(DIST, "kiro-ide"), ide, { recursive: true });
    const hooks = join(ide, ".kiro", "hooks");
    expect(kiroDisabledHookChecks(ide, ".kiro")).toEqual([]);
    const switchOff = (file: string, where: "file" | "entry") => {
      const parsed = JSON.parse(readFileSync(join(hooks, file), "utf-8"));
      if (where === "file") parsed.enabled = false;
      else parsed.hooks[0].enabled = false;
      writeFileSync(join(hooks, file), JSON.stringify(parsed));
    };
    switchOff("aidlc-guard-tool-call.json", "file");
    {
      const renamed = JSON.parse(readFileSync(join(hooks, "aidlc-guard-tool-call.json"), "utf-8"));
      renamed.hooks[0].name = "my-renamed-guard";
      writeFileSync(join(hooks, "aidlc-guard-tool-call.json"), JSON.stringify(renamed));
    }
    switchOff("aidlc-record-human-turn.json", "entry");
    switchOff("aidlc-session-start.json", "file");
    switchOff("aidlc-log-subagent.json", "entry");
    writeFileSync(join(hooks, "team-guard.json"), JSON.stringify({ enabled: false, hooks: [{ name: "team-guard" }] }));
    expect(kiroDisabledHookChecks(ide, ".kiro")).toEqual([
      {
        pass: false,
        label: "AI-DLC hook aidlc-guard-tool-call is switched off: the approved plan, reviewed work and AI-DLC's records are not protected",
        fix: 'in Kiro CLI, change "enabled": false to true in .kiro/hooks/aidlc-guard-tool-call.json, then quit Kiro and start `kiro-cli --v3` again in this folder; in Kiro IDE, turn aidlc-guard-tool-call back on under Agent Hooks',
      },
      {
        pass: false,
        label: "AI-DLC hook aidlc-record-human-turn is switched off: your replies are not recorded, so approval gates cannot tell your answer from the assistant's, and /aidlc commands typed in chat are not run directly",
        fix: 'in Kiro CLI, change "enabled": false to true in .kiro/hooks/aidlc-record-human-turn.json, then quit Kiro and start `kiro-cli --v3` again in this folder; in Kiro IDE, turn aidlc-record-human-turn back on under Agent Hooks',
      },
      {
        pass: true,
        severity: "warn",
        label: "AI-DLC hooks switched off: aidlc-log-subagent (a specialist agent's finished part is not recorded); aidlc-session-start (your first prompt starts the session instead)",
        fix: 'in Kiro CLI, change "enabled": false to true in their .kiro/hooks/ files, then quit Kiro and start `kiro-cli --v3` again in this folder; in Kiro IDE, turn them back on under Agent Hooks',
      },
    ]);

    // With an install manifest, an aidlc- file it does not list is the project's.
    mkdirSync(join(ide, ".kiro", "tools", "data"), { recursive: true });
    writeFileSync(join(ide, ".kiro", "tools", "data", "aidlc-manifest.json"), JSON.stringify({
      files: { ".kiro/hooks/aidlc-guard-tool-call.json": "x", ".kiro/hooks/aidlc-record-human-turn.json": "x" },
    }));
    writeFileSync(join(hooks, "aidlc-team-extra.json"), JSON.stringify({ enabled: false, hooks: [{ name: "aidlc-team-extra" }] }));
    expect(kiroDisabledHookChecks(ide, ".kiro").map((row) => row.label)).toEqual([
      expect.stringContaining("aidlc-guard-tool-call is switched off"),
      expect.stringContaining("aidlc-record-human-turn is switched off"),
    ]);

    // No Kiro engine runs the Kiro CLI tree's .kiro.hook files (#1487), so their
    // flag protects nothing; a hook file that parses to a non-object is skipped.
    const cli = temp("aidlc-t294-kiro-cli-hooks-off-");
    cpSync(join(DIST, "kiro"), cli, { recursive: true });
    const cliHook = join(cli, ".kiro", "hooks", "aidlc-plan-approval-guard.kiro.hook");
    writeFileSync(cliHook, readFileSync(cliHook, "utf-8").replace('"enabled":true', '"enabled":false'));
    writeFileSync(join(cli, ".kiro", "hooks", "aidlc-null.json"), "null");
    expect(kiroDisabledHookChecks(cli, ".kiro")).toEqual([]);
  });

  test("doctor fails a Kiro guard hook switched off in its file", () => {
    const project = install("kiro-ide");
    const guard = join(project, ".kiro", "hooks", "aidlc-guard-tool-call.json");
    writeFileSync(guard, JSON.stringify({ ...JSON.parse(readFileSync(guard, "utf-8")), enabled: false }));
    const result = spawnSync(BUN, [
      join(project, ".kiro", "tools", "aidlc.ts"),
      "--doctor",
      "--json",
      "--offline",
    ], {
      cwd: project,
      env: { ...process.env, ...runtimeEnv(), AIDLC_HARNESS_DIR: ".kiro", AIDLC_HARNESS_NAME: "kiro-ide" },
      encoding: "utf-8",
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    expect(JSON.parse(result.stdout).data.checks).toContainEqual(expect.objectContaining({
      pass: false,
      label: "AI-DLC hook aidlc-guard-tool-call is switched off: the approved plan, reviewed work and AI-DLC's records are not protected",
    }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t294 post-apply outstanding actions", () => {
  test("plain config names missing hook runtime in human and JSON output", () => {
    const project = temp("aidlc-t294-post-runtime-");
    mkdirSync(join(project, ".git"));
    const env = hookPathEnv();
    const applied = run([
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
    ], project, env);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).toContain("Outstanding actions:");
    expect(applied.stdout).toContain("aidlc is absent from the non-interactive hook PATH");
    expect(applied.stdout).toContain(
      "bun .claude/tools/aidlc.ts config runtime",
    );

    const json = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--json",
      "--yes",
    ], project, env);
    expect(json.status, json.stdout + json.stderr).toBe(0);
    const payload = JSON.parse(json.stdout) as {
      data: {
        outstandingActions: Array<{
          section: string;
          id: string;
          command: string;
        }>;
      };
    };
    expect(payload.data.outstandingActions).toContainEqual(expect.objectContaining({
      section: "runtime",
      id: "runtime-aidlc-missing",
      command: "bun .claude/tools/aidlc.ts config runtime",
    }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex config names missing user trust without duplicating trust section output", () => {
    const project = temp("aidlc-t294-post-trust-");
    const home = temp("aidlc-t294-post-trust-home-");
    mkdirSync(join(project, ".git"));
    const env = {
      ...hookPathEnv("aidlc"),
      HOME: home,
      CODEX_HOME: home,
    };
    const applied = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "codex"),
      "--harness",
      "codex",
      "--yes",
    ], project, env);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    // Codex's hook trust is given inside Codex, never by AI-DLC's own review.
    // Config runs outside a chat, and Codex asks for the trust itself at every
    // start until it is given, so the line names that start. Inside a chat
    // that passed the question, doctor and the hooks-off stop name /hooks.
    const recovery = (JSON.parse(readFileSync(
      join(DIST_RELEASE, "codex", ".codex", "tools", "data", "harness.json"),
      "utf-8",
    )) as { hookActivation: { recovery: string } }).hookActivation.recovery;
    const step = "start Codex in the project folder and choose Trust all and continue when it asks about hooks";
    expect(recovery.startsWith("In Codex, type /hooks, press t to trust all, then press Esc."), recovery).toBe(true);
    expect(applied.stdout).not.toContain("/hooks");
    // The list names the config section, never the action's internal id.
    expect(applied.stdout).toContain(
      `\n  trust: Codex has not trusted this project's hooks yet - ${step}`,
    );
    expect(applied.stdout).not.toContain("codex-hook-trust-missing");
    expect(applied.stdout).not.toContain("config trust");

    const quiet = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "codex"),
      "--quiet",
      "--yes",
    ], project, env);
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout).toContain(`Outstanding actions: ${step}`);
    expect(quiet.stdout).not.toContain("config trust");

    const json = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "codex"),
      "--json",
      "--yes",
    ], project, env);
    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect((JSON.parse(json.stdout) as {
      data: { outstandingActions: Array<{ section: string; id: string; message: string; command: string; step?: string }> };
    }).data.outstandingActions).toContainEqual({
      section: "trust",
      id: "codex-hook-trust-missing",
      message: "Codex has not trusted this project's hooks yet",
      command: "bun .codex/tools/aidlc.ts config trust --check",
      step,
    });

    const check = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status).not.toBe(0);
    expect(check.stdout + check.stderr).toContain(`fix: ${step}`);

    const trustSection = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--reset",
      "--yes",
    ], project, env);
    expect(trustSection.status, trustSection.stdout + trustSection.stderr).toBe(0);
    expect(trustSection.stdout).not.toContain("aidlc config trust");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider pending actions appear after plain refresh and healthy quiet stays one line", () => {
    const project = temp("aidlc-t294-post-provider-");
    mkdirSync(join(project, ".git"));
    const env = {
      ...runtimeEnv(),
      ...hookPathEnv("aidlc"),
    };
    expect(run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--mcp",
      "none",
      "--quiet",
      "--yes",
    ], project, env).stdout.trim().split("\n")).toHaveLength(1);

    const providerSection = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--yes",
    ], project, env);
    expect(providerSection.status, providerSection.stdout + providerSection.stderr).toBe(0);
    expect(providerSection.stdout).not.toContain("aidlc config providers --check");

    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    // The action by its section and words; its id is shown by the check the step names.
    expect(refreshed.stdout).toContain("\n  providers: Verify Amazon Bedrock model access in the recorded region");
    expect(refreshed.stdout).not.toContain("bedrock-model-access");
    expect(refreshed.stdout).toContain(
      "bun .claude/tools/aidlc.ts config providers --check",
    );

    const actions = postApplyOutstandingActions(
      project,
      ".claude",
      "claude",
      {
        skipSections: ["runtime", "trust"],
        runtime: {
          baselinePath: "/unused",
          interactivePath: "/unused",
          which: () => null,
        },
      },
    );
    expect(actions.map((action) => action.section)).toEqual(["providers"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t294 instruction-file doctor row", () => {
  for (const setup of ["configured", "copy"] as const) {
    function codexProject(): string {
      if (setup === "configured") return install("codex");
      const project = temp("aidlc-t294-copy-override-");
      cpSync(join(DIST, "codex", ".codex"), join(project, ".codex"), { recursive: true });
      cpSync(join(DIST, "codex", "aidlc"), join(project, "aidlc"), { recursive: true });
      const part = readFileSync(join(project, ".codex", "tools", "data", "root-blocks", "agents"), "utf-8").trim();
      writeFileSync(join(project, "AGENTS.md"), `# Shop\n\n<!-- BEGIN AI-DLC:agents -->\n${part}\n<!-- END AI-DLC:agents -->\n`);
      return project;
    }

    test(`${setup}: Codex override without the block cannot pass on AGENTS.md's block`, () => {
      const project = codexProject();
      expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
      const overridePath = join(project, "AGENTS.override.md");
      writeFileSync(overridePath, "# Team instructions\n\nKeep these instructions.\n");
      const paths = ["AGENTS.md", "AGENTS.override.md", ".codex/config.toml", ".codex/onboarding.md"];
      if (setup === "configured") paths.push(".codex/tools/data/aidlc-manifest.json");
      const before = paths.map((path) => readFileSync(join(project, path)));

      const result = instructionFileDoctorCheck(project, ".codex");
      expect(result.pass).toBe(false);
      expect(result.severity).toBe("warn");
      expect(result.label).toContain("AGENTS.override.md");
      expect(result.fix).toContain("AGENTS.md");
      expect(result.fix).toContain("AGENTS.override.md");
      expect(result.fix).toContain("copy");
      expect(result.fix).not.toContain("--force");
      expect(paths.map((path) => readFileSync(join(project, path)))).toEqual(before);
    });

    test(`${setup}: Codex override holds the block even without AGENTS.md`, () => {
      const project = codexProject();
      const agentsPath = join(project, "AGENTS.md");
      const block = readFileSync(agentsPath, "utf-8");
      const overridePath = join(project, "AGENTS.override.md");
      const content = `# Team instructions\n\n${block}\nKeep this team's closing note.\n`;
      writeFileSync(overridePath, content);
      rmSync(agentsPath);

      const result = instructionFileDoctorCheck(project, ".codex");
      expect(result.pass).toBe(true);
      expect(result.label).toContain("AGENTS.override.md");
      expect(existsSync(agentsPath)).toBe(false);
      expect(readFileSync(overridePath, "utf-8")).toBe(content);
    });

    test(`${setup}: Codex override validates its block rather than the hidden block`, () => {
      const project = codexProject();
      const block = readFileSync(join(project, "AGENTS.md"), "utf-8");
      const overridePath = join(project, "AGENTS.override.md");
      for (const content of [
        block.replace("<!-- END AI-DLC:agents -->", "changed guidance\n<!-- END AI-DLC:agents -->"),
        block.replace("<!-- END AI-DLC:agents -->", ""),
        `${block}\n${block}`,
      ]) {
        writeFileSync(overridePath, content);
        const result = instructionFileDoctorCheck(project, ".codex");
        expect(result.pass).toBe(false);
        expect(result.label).toContain("AGENTS.override.md");
        expect(result.fix).toContain("replace");
        expect(result.fix).toContain("markers");
        expect(result.fix).not.toContain("--force");
        expect(readFileSync(overridePath, "utf-8")).toBe(content);
      }
      const repaired = `# Keep this team's instructions\n\n${block}\nKeep the closing note too.\n`;
      writeFileSync(overridePath, repaired);
      expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
      expect(readFileSync(overridePath, "utf-8")).toBe(repaired);
    });

    // What a copy holds once an update changed AI-DLC's block, or after an
    // edit inside it: doctor cannot tell the two apart, so it says neither.
    test(`${setup}: an earlier or edited block in the Codex override is not called hand-modified`, () => {
      const project = codexProject();
      const block = readFileSync(join(project, "AGENTS.md"), "utf-8");
      writeFileSync(
        join(project, "AGENTS.override.md"),
        block.replace("<!-- END AI-DLC:agents -->", "Earlier guidance.\n<!-- END AI-DLC:agents -->"),
      );
      const result = instructionFileDoctorCheck(project, ".codex");
      expect(result.pass).toBe(false);
      expect(result.label).toContain("Codex reads AGENTS.override.md, whose AI-DLC block is not the current one");
      expect(result.label).not.toContain("hand-modified");
      expect(result.fix).toContain("with the block from AGENTS.md");
    });

    // The override is the person's file: doctor says what Codex reads there and
    // offers AI-DLC's block, never orders it or calls the file a conflict.
    test(`${setup}: doctor states what Codex reads in AGENTS.override.md and offers the copy`, () => {
      const project = codexProject();
      const block = readFileSync(join(project, "AGENTS.md"), "utf-8");
      const end = "<!-- END AI-DLC:agents -->";
      const overridePath = join(project, "AGENTS.override.md");
      const unchanged = instructionFileDoctorCheck(project, ".codex");
      expect(unchanged.pass).toBe(true);
      expect(unchanged.label).not.toContain("AGENTS.override.md");
      const copy = "if you want Codex to read it too, copy the AI-DLC:agents block from AGENTS.md " +
        "into AGENTS.override.md, keeping your own text";
      const replace = "if you want Codex to read the current one, replace the AI-DLC block and any unmatched " +
        "or duplicate AI-DLC:agents markers in AGENTS.override.md with the block from AGENTS.md, keeping your own text";
      for (const [content, fact, fix] of [
        ["# Team instructions\n", "which has no AI-DLC block", copy],
        ["", "which has no AI-DLC block", copy],
        [block.replace(end, `Earlier guidance.\n${end}`), "whose AI-DLC block is not the current one", replace],
        [block.replace(end, ""), "whose AI-DLC:agents markers are unmatched or duplicated", replace],
        [`${block}\n${block}`, "whose AI-DLC:agents markers are unmatched or duplicated", replace],
      ]) {
        writeFileSync(overridePath, content);
        expect(instructionFileDoctorCheck(project, ".codex")).toEqual({
          pass: false,
          severity: "warn",
          label: `Instruction file: Codex reads AGENTS.override.md, ${fact}; AI-DLC keeps its block in AGENTS.md`,
          fix,
        });
        expect(readFileSync(overridePath, "utf-8")).toBe(content);
      }
      writeFileSync(overridePath, `# Team instructions\n\n${block}`);
      expect(instructionFileDoctorCheck(project, ".codex")).toEqual({
        pass: true,
        label: `${unchanged.label}; Codex reads AGENTS.override.md instead of AGENTS.md`,
      });
    });

    // A team that commits its override and keeps AGENTS.md personal: a clone
    // has no AGENTS.md to copy from until config writes it.
    test(`${setup}: with no AGENTS.md, the offer says config writes it first`, () => {
      const project = codexProject();
      const block = readFileSync(join(project, "AGENTS.md"), "utf-8");
      rmSync(join(project, "AGENTS.md"));
      const overridePath = join(project, "AGENTS.override.md");
      for (const [content, fix] of [
        ["# Team instructions\n", /^if you want Codex to read it too, run `[^`]* config` to write AI-DLC's block to AGENTS\.md, then copy it into AGENTS\.override\.md, keeping your own text$/],
        [
          block.replace("<!-- END AI-DLC:agents -->", "Earlier guidance.\n<!-- END AI-DLC:agents -->"),
          /^if you want Codex to read the current one, run `[^`]* config` to write AI-DLC's block to AGENTS\.md, then replace /,
        ],
      ] as const) {
        writeFileSync(overridePath, content);
        const result = instructionFileDoctorCheck(project, ".codex");
        expect(result.severity).toBe("warn");
        expect(result.fix).toMatch(fix);
        expect(readFileSync(overridePath, "utf-8")).toBe(content);
      }
    });

    // Windows file symlinks require privileges a contributor may not have.
    test.skipIf(process.platform === "win32")(`${setup}: doctor follows a symlinked override and only reads it`, () => {
      const project = codexProject();
      const target = join(project, "team-instructions.md");
      writeFileSync(target, "# Team instructions\n");
      const link = join(project, "AGENTS.override.md");
      symlinkSync(target, link);
      const result = instructionFileDoctorCheck(project, ".codex");
      expect(result.label).toBe(
        "Instruction file: Codex reads AGENTS.override.md, which has no AI-DLC block; AI-DLC keeps its block in AGENTS.md",
      );
      expect(result.fix).toStartWith("if you want Codex to read it too, copy");
      expect(readlinkSync(link)).toBe(target);
      expect(readFileSync(target, "utf-8")).toBe("# Team instructions\n");
    });

    test(`${setup}: empty Codex override still hides AGENTS.md`, () => {
      const project = codexProject();
      for (const content of ["", " \t\r\n"]) {
        writeFileSync(join(project, "AGENTS.override.md"), content);
        const result = instructionFileDoctorCheck(project, ".codex");
        expect(result.pass).toBe(false);
        expect(result.label).toContain("Codex reads AGENTS.override.md, which has no AI-DLC block");
        expect(result.fix).toContain("copy");
      }
    });

    test(`${setup}: a directory is not a Codex override file`, () => {
      const project = codexProject();
      const before = instructionFileDoctorCheck(project, ".codex");
      mkdirSync(join(project, "AGENTS.override.md"));
      expect(instructionFileDoctorCheck(project, ".codex")).toEqual(before);
    });

    // Windows file symlinks require privileges a contributor may not have.
    test.skipIf(process.platform === "win32")(`${setup}: Codex override follows a file symlink`, () => {
      const project = codexProject();
      const before = instructionFileDoctorCheck(project, ".codex");
      const target = join(project, "team-instructions.md");
      cpSync(join(project, "AGENTS.md"), target);
      symlinkSync(target, join(project, "AGENTS.override.md"));
      expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
      expect(instructionFileDoctorCheck(project, ".codex").label).toContain("AGENTS.override.md");
      writeFileSync(target, "");
      expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(false);
      rmSync(target);
      expect(instructionFileDoctorCheck(project, ".codex")).toEqual(before);
    });

    test(`${setup}: Codex override does not hide an AGENTS.md refresh conflict`, () => {
      const project = codexProject();
      const agentsPath = join(project, "AGENTS.md");
      const block = readFileSync(agentsPath, "utf-8");
      const overridePath = join(project, "AGENTS.override.md");
      writeFileSync(overridePath, block);
      const broken = block.replace("<!-- END AI-DLC:agents -->", "");
      writeFileSync(agentsPath, broken);
      const conflict = instructionFileDoctorCheck(project, ".codex");
      expect(conflict.pass).toBe(false);
      expect(conflict.label).toContain("conflict (AGENTS.md)");
      expect(conflict.label).toContain("Codex reads AGENTS.override.md");
      expect(conflict.fix).toContain("move AGENTS.md");
      expect(conflict.fix).not.toContain("--force");
      expect(readFileSync(agentsPath, "utf-8")).toBe(broken);

      writeFileSync(overridePath, "# Team instructions\n");
      const both = instructionFileDoctorCheck(project, ".codex");
      expect(both.pass).toBe(false);
      expect(both.label).toContain("AGENTS.md");
      expect(both.label).toContain("Codex reads AGENTS.override.md, which has no AI-DLC block");
      expect(both.fix).toContain("copy");
      expect(both.fix).toContain("AGENTS.override.md");
      writeFileSync(agentsPath, "# Personal instructions\n");
      writeFileSync(overridePath, block);
      expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
    });

    if (setup === "copy") {
      test("copy: Codex override cannot rely on automatic legacy adoption", () => {
        const project = codexProject();
        const descriptorPath = join(project, ".codex/tools/data/aidlc-projection.json");
        const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
        const legacy = "# Earlier shipped AI-DLC guidance\n";
        const integration = descriptor.rootIntegrations.find((item: { path: string }) => item.path === "AGENTS.md");
        integration.legacySignatures.wholeFileHashes.push(sha256Bytes(legacy));
        writeFileSync(descriptorPath, JSON.stringify(descriptor));
        const overridePath = join(project, "AGENTS.override.md");
        writeFileSync(overridePath, legacy);
        const result = instructionFileDoctorCheck(project, ".codex");
        expect(result.pass).toBe(false);
        expect(result.label).toContain("AGENTS.override.md");
        expect(readFileSync(overridePath, "utf-8")).toBe(legacy);
        rmSync(overridePath);
        writeFileSync(join(project, "AGENTS.md"), legacy);
        expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
      });
    }
  }

  // AGENTS.override.md stays the person's: config and session start keep
  // AI-DLC's block in AGENTS.md and never write the override.
  test("config leaves Codex's AGENTS.override.md as it is", () => {
    const project = install("codex");
    const overridePath = join(project, "AGENTS.override.md");
    const block = readFileSync(join(project, "AGENTS.md"), "utf-8");
    for (const content of [
      "# Team instructions\n",
      block.replace("<!-- END AI-DLC:agents -->", "Earlier guidance.\n<!-- END AI-DLC:agents -->"),
    ]) {
      writeFileSync(overridePath, content);
      const result = run([
        "config",
        "--project-dir",
        project,
        "--from",
        join(DIST_RELEASE, "codex"),
        "--harness",
        "codex",
        "--mcp",
        "defaults",
        "--yes",
      ], project);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(overridePath, "utf-8")).toBe(content);
      const record = JSON.parse(readFileSync(join(project, ".codex", "tools", "data", "aidlc-manifest.json"), "utf-8"));
      expect(Object.keys(record.rootContributions)).not.toContain("AGENTS.override.md");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("session start leaves Codex's AGENTS.override.md as it is", () => {
    const project = temp("aidlc-t294-copy-override-start-");
    cpSync(join(DIST, "codex", ".codex"), join(project, ".codex"), { recursive: true });
    cpSync(join(DIST, "codex", "aidlc"), join(project, "aidlc"), { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# Shop\n");
    const overridePath = join(project, "AGENTS.override.md");
    writeFileSync(overridePath, "# Team instructions\n");
    const written = addRootBlocks(project);
    expect(written).toContain("AGENTS.md");
    expect(written).not.toContain("AGENTS.override.md");
    expect(readFileSync(join(project, "AGENTS.md"), "utf-8")).toContain("<!-- BEGIN AI-DLC:agents -->");
    expect(readFileSync(overridePath, "utf-8")).toBe("# Team instructions\n");
  });

  test("non-Codex instruction checks ignore AGENTS.override.md", () => {
    for (const harness of ["claude", "kiro", "kiro-ide", "cursor", "opencode", "copilot"]) {
      const project = install(harness);
      const harnessDir = runtimePaths.discoverProjectHarnesses(project)[0].harnessDir;
      const before = instructionFileDoctorCheck(project, harnessDir);
      expect(before.pass, harness).toBe(true);
      writeFileSync(join(project, "AGENTS.override.md"), "# Unrelated Codex instructions\n");
      expect(instructionFileDoctorCheck(project, harnessDir), harness).toEqual(before);
    }
  });

  test("copied Codex instructions require both root guidance and onboarding without config", () => {
    const project = temp("aidlc-t294-copy-instructions-");
    cpSync(join(DIST, "codex", "AGENTS.md"), join(project, "AGENTS.md"));
    cpSync(join(DIST, "codex", ".codex"), join(project, ".codex"), { recursive: true });
    cpSync(join(DIST, "codex", "aidlc"), join(project, "aidlc"), { recursive: true });
    expect(existsSync(join(project, ".codex", "tools", "data", "aidlc-manifest.json")))
      .toBe(false);

    const intact = instructionFileDoctorCheck(project, ".codex");
    expect(intact.pass).toBe(true);
    expect(intact.label).toContain("framework-owned file intact");

    const agentsPath = join(project, "AGENTS.md");
    rmSync(agentsPath);
    const missingRoot = instructionFileDoctorCheck(project, ".codex");
    expect(missingRoot.pass).toBe(false);
    expect(missingRoot.label).toContain("missing (AGENTS.md)");

    mkdirSync(agentsPath);
    const directoryRoot = instructionFileDoctorCheck(project, ".codex");
    expect(directoryRoot.pass).toBe(false);
    expect(directoryRoot.label).toContain("missing (AGENTS.md)");

    rmSync(agentsPath, { recursive: true });
    cpSync(join(DIST, "codex", "AGENTS.md"), agentsPath);
    rmSync(join(project, ".codex", "onboarding.md"));
    const missingOnboarding = instructionFileDoctorCheck(project, ".codex");
    expect(missingOnboarding.pass).toBe(false);
    expect(missingOnboarding.label).toContain("missing (.codex/onboarding.md)");
  });

  test("in a copy config never ran in, AGENTS.md needs AI-DLC's part where the engine can add it", () => {
    const project = temp("aidlc-t294-copy-agents-");
    cpSync(join(DIST, "codex", ".codex"), join(project, ".codex"), { recursive: true });
    cpSync(join(DIST, "codex", "aidlc"), join(project, "aidlc"), { recursive: true });
    const agentsPath = join(project, "AGENTS.md");
    const part = readFileSync(join(project, ".codex", "tools", "data", "root-blocks", "agents"), "utf-8").trim();
    writeFileSync(agentsPath, `# Shop\n\n<!-- BEGIN AI-DLC:agents -->\n${part}\n<!-- END AI-DLC:agents -->\n`);
    expect(instructionFileDoctorCheck(project, ".codex").pass).toBe(true);
    // An earlier release's text the team changed is the team's text now: the
    // session start adds the part after it, and until then the doctor says the
    // part is missing.
    writeFileSync(agentsPath, `${readFileSync(join(DIST, "codex", "AGENTS.md"), "utf-8")}\nOur own line.\n`);
    const edited = instructionFileDoctorCheck(project, ".codex");
    expect(edited.pass).toBe(false);
    expect(edited.label).toContain("missing (AGENTS.md)");
    // The team's own file, before the session start adds the part.
    writeFileSync(agentsPath, "# Shop\n");
    const own = instructionFileDoctorCheck(project, ".codex");
    expect(own.pass).toBe(false);
    expect(own.label).toContain("missing (AGENTS.md)");
  });

  test("an unsafe onboarding path is ignored like an absent descriptor field", () => {
    const project = install("codex");
    const descriptorPath = join(project, ".codex", "tools", "data", "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    delete descriptor.onboarding;
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    const absent = instructionFileDoctorCheck(project, ".codex");
    expect(absent.pass).toBe(true);

    descriptor.onboarding = "../../x\n";
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    expect(instructionFileDoctorCheck(project, ".codex")).toEqual(absent);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("onboarding behind a symlinked parent is a conflict even when its hash matches", () => {
    const project = install("codex");
    const outside = temp("aidlc-t294-onboarding-outside-");
    cpSync(join(project, ".codex", "onboarding.md"), join(outside, "onboarding.md"));
    symlinkSync(outside, join(project, ".codex", "etc"), process.platform === "win32" ? "junction" : "dir");
    const onboarding = ".codex/etc/onboarding.md";
    const descriptorPath = join(project, ".codex", "tools", "data", "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    descriptor.onboarding = onboarding;
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    const baselinePath = join(project, ".codex", "tools", "data", "aidlc-manifest.json");
    const baseline = JSON.parse(readFileSync(baselinePath, "utf-8"));
    baseline.files[onboarding] = baseline.files[".codex/onboarding.md"];
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

    const conflict = instructionFileDoctorCheck(project, ".codex");
    expect(conflict.pass).toBe(false);
    expect(conflict.label).toContain(`conflict (${onboarding})`);

    delete baseline.files[onboarding];
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    expect(instructionFileDoctorCheck(project, ".codex")).toEqual(conflict);
    rmSync(baselinePath);
    expect(instructionFileDoctorCheck(project, ".codex")).toEqual(conflict);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("declared onboarding absent from the baseline remains a missing instruction", () => {
    const project = install("codex");
    const baselinePath = join(project, ".codex", "tools", "data", "aidlc-manifest.json");
    const baseline = JSON.parse(readFileSync(baselinePath, "utf-8"));
    delete baseline.files[".codex/onboarding.md"];
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

    const missingBaseline = instructionFileDoctorCheck(project, ".codex");
    expect(missingBaseline.pass).toBe(false);
    expect(missingBaseline.label).toContain("missing (.codex/onboarding.md)");

    rmSync(join(project, "AGENTS.md"));
    const missingBoth = instructionFileDoctorCheck(project, ".codex");
    expect(missingBoth.pass).toBe(false);
    expect(missingBoth.label).toContain("AGENTS.md");
    expect(missingBoth.label).toContain(".codex/onboarding.md");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("marker-managed instruction block reports intact, missing, and modified", async () => {
    const project = install("kiro");
    const path = join(project, "AGENTS.md");
    const original = readFileSync(path, "utf-8");
    const intact = instructionFileDoctorCheck(project, ".kiro");
    expect(intact.pass).toBe(true);
    expect(intact.label).toContain("block present, user content preserved");
    const report = await collectDoctorReport(project);
    expect(report.checks.some((check) =>
      check.label.includes("block present, user content preserved")
    )).toBe(true);

    rmSync(path);
    const missing = instructionFileDoctorCheck(project, ".kiro");
    expect(missing.pass).toBe(false);
    expect(missing.severity).toBe("warn");
    expect(missing.label).toContain("block or file missing (AGENTS.md)");
    expect(missing.fix).toContain("bun .kiro/tools/aidlc.ts config");

    writeFileSync(
      path,
      original.replace(
        "<!-- END AI-DLC:agents -->",
        "local managed edit\n<!-- END AI-DLC:agents -->",
      ),
    );
    const modified = instructionFileDoctorCheck(project, ".kiro");
    expect(modified.pass).toBe(false);
    expect(modified.severity).toBe("warn");
    expect(modified.label).toContain("hand-modified - conflict");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the team's opencode.json reports intact, missing, and edited by AI-DLC's entries", () => {
    const project = install("opencode");
    const path = join(project, "opencode.json");
    const original = readFileSync(path, "utf-8");
    const intact = instructionFileDoctorCheck(project, ".aidlc");
    expect(intact.pass).toBe(true);
    expect(intact.label).toContain("block present, user content preserved");

    rmSync(path);
    const missing = instructionFileDoctorCheck(project, ".aidlc");
    expect(missing.label).toContain("block or file missing (opencode.json)");
    expect(missing.fix).toContain("bun .aidlc/tools/aidlc.ts config");

    // The team's own setting is theirs, not a conflict.
    writeFileSync(path, original.replace('"permission"', '"localSetting": true,\n  "permission"'));
    expect(instructionFileDoctorCheck(project, ".aidlc").pass).toBe(true);
    // Without AI-DLC's onboarding instruction, the file is missing its part.
    writeFileSync(path, original.replace('".aidlc/onboarding.md", ', ""));
    expect(instructionFileDoctorCheck(project, ".aidlc").label)
      .toContain("block or file missing (opencode.json)");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("instruction row selects the invoking harness in a dual-harness project", () => {
    const project = install("claude");
    const kiro = install("kiro");
    cpSync(join(kiro, ".kiro"), join(project, ".kiro"), { recursive: true });
    cpSync(join(kiro, "AGENTS.md"), join(project, "AGENTS.md"));
    const onboardingPath = join(project, ".kiro", "steering", "aidlc-onboarding.md");
    const onboarding = readFileSync(onboardingPath, "utf-8");
    const claudePath = join(project, ".claude", "CLAUDE.md");
    expect(instructionFileDoctorCheck(project, ".claude").pass).toBe(true);
    const intact = instructionFileDoctorCheck(project, ".kiro");
    expect(intact.pass).toBe(true);
    expect(intact.label).toContain("framework-owned file intact");

    writeFileSync(onboardingPath, `${onboarding}\nLocal onboarding change\n`);
    const modified = instructionFileDoctorCheck(project, ".kiro");
    expect(modified.pass).toBe(false);
    expect(modified.label).toContain("hand-modified - conflict (.kiro/steering/aidlc-onboarding.md)");
    expect(instructionFileDoctorCheck(project, ".claude").pass).toBe(true);

    writeFileSync(onboardingPath, onboarding);
    rmSync(join(project, "AGENTS.md"));
    expect(instructionFileDoctorCheck(project, ".claude").pass).toBe(true);
    expect(instructionFileDoctorCheck(project, ".kiro").label)
      .toContain("block or file missing (AGENTS.md)");

    writeFileSync(claudePath, `${readFileSync(claudePath, "utf-8")}\nLocal Claude change\n`);
    const claudeModified = instructionFileDoctorCheck(project, ".claude");
    expect(claudeModified.pass).toBe(false);
    expect(claudeModified.label).toContain("hand-modified - conflict (.claude/CLAUDE.md)");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t294 config diagnostics CLI", () => {
  test("providers show, JSON, pending lifecycle, refresh survival, opt-out, and reset", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const unanswered = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--yes",
    ], project, env);
    expect(unanswered.status).toBe(2);
    expect(unanswered.stdout).toContain("requires --region");

    const applied = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "eu-west-1",
      "--profile",
      "dev",
      "--yes",
    ], project, env);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    const localPath = join(project, ".claude", "settings.local.json");
    expect(readFileSync(localPath, "utf-8")).toContain('"AWS_REGION": "eu-west-1"');
    expect(readFileSync(join(project, ".claude", "settings.json"), "utf-8"))
      .not.toContain('"AWS_REGION"');
    expect(readFileSync(join(project, ".mcp.json"), "utf-8"))
      .toContain("https://aws-mcp.eu-west-1.api.aws/mcp");

    const pending = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(pending.status).toBe(1);
    expect(pending.stdout).toContain("bedrock-model-access");

    const shown = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--show",
      "--json",
    ], project, env);
    const payload = JSON.parse(shown.stdout) as {
      data: {
        files: Array<{ setting: string; file: string }>;
        pendingActions: Array<{ id: string }>;
      };
    };
    expect(payload.data.files.map((entry) => entry.file)).toContain(
      join(project, ".claude", "settings.local.json"),
    );
    expect(payload.data.files.map((entry) => entry.file)).toContain(
      join(project, ".mcp.json"),
    );
    expect(payload.data.pendingActions.map((entry) => entry.id))
      .toContain("bedrock-model-access");

    const completed = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--mark-done",
      "bedrock-model-access",
      "--yes",
    ], project, env);
    expect(completed.status, completed.stdout + completed.stderr).toBe(0);
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(0);

    expect(run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env).status).toBe(0);
    expect(readFileSync(localPath, "utf-8")).toContain('"AWS_REGION": "eu-west-1"');

    const reset = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--reset",
      "--yes",
    ], project, env);
    expect(reset.status, reset.stdout + reset.stderr).toBe(0);
    expect(readFileSync(join(project, ".claude", "settings.json"), "utf-8"))
      .not.toContain('"AWS_REGION"');
    expect(readFileSync(join(project, ".claude", "settings.json"), "utf-8"))
      .not.toContain('"CLAUDE_CODE_USE_BEDROCK"');
    // The profile stays in the person's file; nothing proves it was AI-DLC's.
    expect(JSON.parse(readFileSync(localPath, "utf-8")).env).toEqual({ AWS_PROFILE: "dev" });
    expect(readConfigDiagnosticRecords(join(project, ".claude")).providers)
      .toBeNull();

    const optOut = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ], project, env);
    expect(optOut.status, optOut.stdout + optOut.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).providers)
      .toEqual(expect.objectContaining({
        provider: "other",
        acknowledged: true,
      }));
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(0);
    const switched = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--yes",
    ], project, env);
    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    const switchedRecord = readConfigDiagnosticRecords(
      join(project, ".claude"),
    ).providers;
    expect(switchedRecord?.provider).toBe("amazon-bedrock");
    expect(switchedRecord?.acknowledged).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("legacy Codex Bedrock records acquire new required actions on load and refresh", () => {
    const project = install("codex");
    const dataPath = join(project, ".codex", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    const legacyRecord: ProvidersRecord = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
      acknowledged: true,
      pendingActions: [
        { id: "bedrock-model-access", status: "done" },
      ],
    };
    expect(reconcileProviderActions(legacyRecord, "codex", false).pendingActions)
      .toContainEqual({
        id: "codex-provider-configuration",
        status: "pending",
      });
    expect(reconcileProviderActions(legacyRecord, "codex", true).pendingActions)
      .toContainEqual({
        id: "codex-provider-configuration",
        status: "done",
      });
    data.providers = legacyRecord;
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);

    expect(
      readConfigDiagnosticRecords(join(project, ".codex")).providers
        ?.pendingActions,
    ).toContainEqual({
      id: "codex-provider-configuration",
      status: "pending",
    });
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, runtimeEnv());
    expect(check.status).toBe(1);
    expect(check.stdout).toContain("codex-provider-configuration");

    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, runtimeEnv());
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const persisted = JSON.parse(readFileSync(dataPath, "utf-8"));
    expect(persisted.providers.pendingActions).toContainEqual({
      id: "codex-provider-configuration",
      status: "pending",
    });
    const refreshedCheck = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, runtimeEnv());
    expect(refreshedCheck.status).toBe(1);
    expect(refreshedCheck.stdout).toContain("codex-provider-configuration");

    const reapplied = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--yes",
    ], project, runtimeEnv());
    expect(reapplied.status, reapplied.stdout + reapplied.stderr).toBe(0);
    expect(JSON.parse(readFileSync(dataPath, "utf-8")).providers.pendingActions)
      .toContainEqual({
        id: "codex-provider-configuration",
        status: "pending",
      });
    const reappliedCheck = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, runtimeEnv());
    expect(reappliedCheck.status).toBe(1);
    expect(reappliedCheck.stdout).toContain("codex-provider-configuration");

    const acknowledged = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--acknowledge",
      "--yes",
    ], project, runtimeEnv());
    expect(acknowledged.status, acknowledged.stdout + acknowledged.stderr).toBe(0);
    const acknowledgedCheck = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, runtimeEnv());
    expect(acknowledgedCheck.status, acknowledgedCheck.stdout + acknowledgedCheck.stderr)
      .toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("completed Codex Bedrock setup stays visibly self-attested", () => {
    const project = install("codex");
    const dataPath = join(project, ".codex", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
      pendingActions: [
        { id: "bedrock-model-access", status: "done" },
        { id: "codex-provider-configuration", status: "done" },
      ],
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);

    const issues = providerIssues(
      project,
      ".codex",
      "codex",
      readConfigDiagnosticRecords(join(project, ".codex")).providers,
      {
        hasCredentials: true,
        sources: [],
        profiles: [],
        regions: [],
        files: [],
      },
    );
    expect(issues).toContainEqual(expect.objectContaining({
      id: "provider-codex-self-attested",
      severity: "warn",
    }));
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
      "--json",
    ], project, runtimeEnv());
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("provider-codex-self-attested");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Claude local provider overrides are reported as warnings", () => {
    const project = temp("aidlc-t294-claude-local-provider-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      `${JSON.stringify({
        env: {
          CLAUDE_CODE_USE_BEDROCK: "1",
          AWS_REGION: "eu-west-1",
        },
      }, null, 2)}\n`,
    );
    const issues = providerIssues(project, ".claude", "claude", {
      schemaVersion: 1,
      provider: "current",
    });
    expect(issues).toContainEqual(expect.objectContaining({
      id: "provider-claude-local-override",
      severity: "warn",
    }));
  });

  test("Claude local overrides that contradict Bedrock block check and doctor", () => {
    const project = install("claude");
    const env = runtimeEnv({
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
    });
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--mark-done",
      "bedrock-model-access",
      "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      `${JSON.stringify({
        env: {
          CLAUDE_CODE_USE_BEDROCK: "0",
          AWS_REGION: "eu-west-1",
        },
      }, null, 2)}\n`,
    );
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status).toBe(1);
    expect(check.stdout).toContain("provider-claude-local-override");
    const previousAccess = process.env.AWS_ACCESS_KEY_ID;
    const previousSecret = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    expect(providerDoctorCheck(project)).toEqual(expect.objectContaining({
      pass: false,
      label: "Providers: 1 unmet item(s)",
    }));
    if (previousAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID;
    else process.env.AWS_ACCESS_KEY_ID = previousAccess;
    if (previousSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = previousSecret;
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("ordinary refresh preserves user-owned Codex provider fields", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const recorded = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const configPath = join(project, ".codex", "config.toml");
    const current = readFileSync(configPath, "utf-8");
    writeFileSync(
      configPath,
      withLegacyCodexProviderBlock(current,
        `model = "team-model"\n` +
          `model_provider = "team-provider"\n` +
          `model_context_window = 262144\n` +
          `model_reasoning_effort = "low"\n\n` +
          `[model_providers.team-provider]\n` +
          `name = "Team Provider"\n\n`),
    );
    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    expect(after).toContain('model = "team-model"');
    expect(after).toContain('model_provider = "team-provider"');
    expect(after).toContain('model_reasoning_effort = "low"');
    expect(after).toContain("[model_providers.team-provider]");
    expect(() => parseToml(after)).not.toThrow();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("pristine Codex refresh remains valid and byte-idempotent", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const refresh = () => run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env);
    const first = refresh();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const firstText = readFileSync(configPath, "utf-8");
    expect(() => parseToml(firstText)).not.toThrow();
    const second = refresh();
    expect(second.status, second.stdout + second.stderr).toBe(0);
    const secondText = readFileSync(configPath, "utf-8");
    expect(() => parseToml(secondText)).not.toThrow();
    expect(secondText).toBe(firstText);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider mutation and refresh keep the project's Codex fields and values", () => {
    const env = runtimeEnv();
    const claude = install("claude");
    const claudePath = join(claude, ".claude", "settings.json");
    const claudeSettings = JSON.parse(readFileSync(claudePath, "utf-8"));
    claudeSettings.model = "team-claude-model";
    claudeSettings.env.MY_TEAM_SETTING = "preserved";
    writeFileSync(claudePath, `${JSON.stringify(claudeSettings, null, 2)}\n`);
    const claudeRecorded = run([
      "config",
      "providers",
      "--project-dir",
      claude,
      "--provider",
      "current",
      "--yes",
    ], claude, env);
    expect(
      claudeRecorded.status,
      claudeRecorded.stdout + claudeRecorded.stderr,
    ).toBe(0);
    expect(JSON.parse(readFileSync(claudePath, "utf-8")))
      .toEqual(expect.objectContaining({
        model: "team-claude-model",
        env: expect.objectContaining({ MY_TEAM_SETTING: "preserved" }),
      }));
    const claudeRefreshed = run([
      "config",
      "--project-dir",
      claude,
      "--yes",
    ], claude, env);
    expect(
      claudeRefreshed.status,
      claudeRefreshed.stdout + claudeRefreshed.stderr,
    ).toBe(0);
    expect(JSON.parse(readFileSync(claudePath, "utf-8")))
      .toEqual(expect.objectContaining({
        model: "team-claude-model",
        env: expect.objectContaining({ MY_TEAM_SETTING: "preserved" }),
      }));

    const codex = install("codex");
    const codexPath = join(codex, ".codex", "config.toml");
    writeFileSync(
      codexPath,
      withLegacyCodexProviderBlock(
        readFileSync(codexPath, "utf-8"),
        `model = "team-model"\nmodel_provider = "team-provider"\n\n` +
          `[model_providers.team-provider]\nname = "Team Provider"\n\n`,
      )
        .replace("# AI-DLC on Codex CLI", "# Team-owned Codex instructions")
        .replace(
          'sandbox_mode = "workspace-write"',
          'sandbox_mode = "read-only"',
        ),
    );
    const codexRecorded = run([
      "config",
      "providers",
      "--project-dir",
      codex,
      "--provider",
      "current",
      "--yes",
    ], codex, env);
    expect(
      codexRecorded.status,
      codexRecorded.stdout + codexRecorded.stderr,
    ).toBe(0);
    expect(parseToml(readFileSync(codexPath, "utf-8")).sandbox_mode).toBe("read-only");
    expect(readFileSync(codexPath, "utf-8"))
      .toContain("# Team-owned Codex instructions");
    // The project's own values for AI-DLC's keys stay theirs on a refresh,
    // with or without --force; the release here ships the same values.
    const codexEdited = readFileSync(codexPath, "utf-8");
    for (const extra of [[], ["--force"]]) {
      const codexRefreshed = run([
        "config",
        "--project-dir",
        codex,
        ...extra,
        "--yes",
      ], codex, env);
      expect(
        codexRefreshed.status,
        codexRefreshed.stdout + codexRefreshed.stderr,
      ).toBe(0);
      expect(codexRefreshed.stdout).not.toContain("Note:");
      expect(readFileSync(codexPath, "utf-8")).toBe(codexEdited);
    }
    expect(parseToml(readFileSync(codexPath, "utf-8")).sandbox_mode).toBe("read-only");
    expect(readFileSync(codexPath, "utf-8"))
      .toContain("# Team-owned Codex instructions");
    expect(readFileSync(codexPath, "utf-8"))
      .toContain('model = "team-model"');
    expect(readFileSync(codexPath, "utf-8"))
      .toContain("[model_providers.team-provider]");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex refresh moves only the owned root sandbox mode, not prose or custom-table keys", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const shipped = readFileSync(configPath, "utf-8");
    const prose = 'sandbox_mode = "danger-full-access"';
    const custom = '\n[model_providers.team-provider]\nname = "Team Provider"\nsandbox_mode = "team-value"\n';
    // The same value under another spelling of the key is still AI-DLC's.
    const edited = shipped
      .replace('sandbox_mode = "workspace-write"', '"sandbox_mode" = \'workspace-write\'') + custom;
    writeFileSync(configPath, edited);
    const source = temp("aidlc-t294-codex-sandbox-source-");
    cpSync(join(DIST_RELEASE, "codex"), source, { recursive: true });
    const sourcePath = join(source, ".codex", "config.toml");
    writeFileSync(sourcePath, readFileSync(sourcePath, "utf-8")
      .replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "read-only"')
      .replace("# AI-DLC on Codex CLI", `# AI-DLC on Codex CLI\n${prose}`));
    const args = ["config", "--project-dir", project, "--from", source, "--harness", "codex", "--yes"];
    const moved = run(args, project, env);
    expect(moved.status, moved.stdout + moved.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    const repaired = parseToml(after);
    expect(repaired.sandbox_mode).toBe("read-only");
    expect(after).toContain('"sandbox_mode" = "read-only"');
    expect(repaired.model_providers).toEqual({
      "team-provider": { name: "Team Provider", sandbox_mode: "team-value" },
    });
    // The onboarding text took the release's words, lookalike line included,
    // and nothing else in it was read as a key.
    expect(repaired.developer_instructions).toContain(prose);
    expect(moved.stdout).not.toContain("Note:");

    // A deleted owned root key comes back at the root, never by promoting a
    // same-named custom-table key.
    const missing = after.replace(/^"sandbox_mode" = "read-only"\n/m, "");
    expect(parseToml(missing).sandbox_mode).toBeUndefined();
    writeFileSync(configPath, missing);
    const restored = run(args, project, env);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(restored.stdout).toContain("Note: put back AI-DLC's sandbox_mode in .codex/config.toml.");
    const restoredConfig = parseToml(readFileSync(configPath, "utf-8"));
    expect(restoredConfig.sandbox_mode).toBe("read-only");
    expect(restoredConfig.model_providers).toEqual(repaired.model_providers);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("release refresh adds framework developer instructions to a legacy Codex config", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const legacyFrameworkConfig = readFileSync(configPath, "utf-8").replace(
      /^[\t ]*developer_instructions[\t ]*=[\t ]*'''[\s\S]*?'''[\t ]*(?:\r?\n|$)/m,
      "",
    );
    const manifestPath = join(
      project,
      ".codex",
      "tools",
      "data",
      "aidlc-manifest.json",
    );
    const legacyManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    delete legacyManifest.entries[".codex/config.toml"].developer_instructions;
    writeFileSync(manifestPath, `${JSON.stringify(legacyManifest, null, 2)}\n`);
    const legacyProviderBlock =
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
      `# unavailable there; the market-research stage degrades gracefully). For\n` +
      `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
      `# block.\n` +
      `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
      `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
      `[model_providers.amazon-bedrock.aws]\n` +
      `# Set to your AWS profile/region with Bedrock model access.\n` +
      `profile = "default"\nregion = "us-east-1"\n\n`;
    writeFileSync(configPath, withLegacyCodexProviderBlock(legacyFrameworkConfig, legacyProviderBlock));

    const cleaned = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(cleaned.status, cleaned.stdout + cleaned.stderr).toBe(0);
    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "codex"),
      "--harness",
      "codex",
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    expect(() => parseToml(after)).not.toThrow();
    expect(after).toContain("developer_instructions = '''");
    expect(after).toContain("# AI-DLC on Codex CLI");
    expect(after).not.toContain("[model_providers.amazon-bedrock.aws]");
    expect(after).not.toContain('model_provider = "amazon-bedrock"');
    expect(typeof parseToml(after).developer_instructions).toBe("string");
    expect(parseToml(after).sandbox_mode).toBe("workspace-write");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("release refresh adds the start-up warning switch to a Codex config installed before it", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const before = readFileSync(configPath, "utf-8")
      .replace(/^[\t ]*suppress_unstable_features_warning[\t ]*=[^\r\n]*\r?\n/m, "");
    expect(parseToml(before).suppress_unstable_features_warning).toBeUndefined();
    writeFileSync(configPath, before);
    const manifestPath = join(project, ".codex", "tools", "data", "aidlc-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    delete manifest.entries[".codex/config.toml"].suppress_unstable_features_warning;
    // An install from before the switch: its baseline recorded this exact file.
    manifest.files[".codex/config.toml"] = sha256Bytes(before);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "codex"),
      "--harness",
      "codex",
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = parseToml(readFileSync(configPath, "utf-8"));
    expect(after.suppress_unstable_features_warning).toBe(true);
    expect((after.features as Record<string, unknown>).default_mode_request_user_input).toBe(true);
    expect(after.sandbox_mode).toBe("workspace-write");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("refresh puts back deleted Codex developer instructions and says so", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const shipped = parseToml(readFileSync(configPath, "utf-8")).developer_instructions;
    const withoutInstructions = readFileSync(configPath, "utf-8").replace(
      /^[\t ]*developer_instructions[\t ]*=[\t ]*'''[\s\S]*?'''[\t ]*(?:\r?\n|$)/m,
      "",
    );
    writeFileSync(configPath, withoutInstructions);

    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain(
      "Note: put back AI-DLC's developer_instructions in .codex/config.toml.",
    );
    const after = readFileSync(configPath, "utf-8");
    expect(parseToml(after).developer_instructions).toBe(shipped);
    expect(after.endsWith(withoutInstructions)).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A release source whose only change is the shipped tui.status_line value.
  function codexStatusRelease(status: string[], edit: (text: string) => string = (text) => text): string {
    const source = temp("aidlc-t294-codex-status-source-");
    cpSync(codexTuiRelease(), source, { recursive: true });
    const path = join(source, ".codex", "config.toml");
    writeFileSync(path, edit(readFileSync(path, "utf-8").replace(
      /^status_line\s*=.*$/m,
      `status_line = ${JSON.stringify(status)}`,
    )));
    return source;
  }

  // A release source with one edit to its shipped config.toml.
  function codexRelease(edit: (text: string) => string): string {
    const source = temp("aidlc-t294-codex-release-");
    cpSync(join(DIST_RELEASE, "codex"), source, { recursive: true });
    const path = join(source, ".codex", "config.toml");
    writeFileSync(path, edit(readFileSync(path, "utf-8")));
    return source;
  }

  const SHIPPED_INLINE_LINE = 'experimental_request_user_input = { enabled = true }';

  const SHIPPED_STATUS_LINE =
    'status_line = ["model-with-reasoning", "git-branch", "task-progress", "context-used"]';
  const SHIPPED_STATUS_VALUE = SHIPPED_STATUS_LINE.slice("status_line = ".length);
  const RELEASE_STATUS = ["model-with-reasoning", "context-used"];

  test("Codex refresh keeps the project's own keys, tables and comments byte for byte", () => {
    const project = install("codex", codexTuiRelease());
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const shipped = readFileSync(configPath, "utf-8");
    expect(shipped).toContain(SHIPPED_STATUS_LINE);
    const edited = shipped
      .replace(
        "default_mode_request_user_input = true",
        "default_mode_request_user_input = true\n# team: research needs web search\nweb_search_request = true",
      )
      .replace(
        '# writable_roots = ["/absolute/path/to/main-repo/.git"]',
        'writable_roots = ["/work/main/.git"] # headless runs',
      )
      .replace(
        "[tools]",
        '[agents.reviewer]\ndescription = "Team reviewer"\nconfig_file = "agents/reviewer.toml"\n\n[tools]',
      ) +
      "\n# Team MCP configuration must stay below\n[mcp_servers.team]\ncommand = \"team-mcp\"\n" +
      "\n[[tui.project_items]]\nvalue = \"keep-array\"\n" +
      "\n[project_meta]\ncreated = 1979-05-27\nat = 07:32:00\nstamp = 1979-05-27T07:32:00Z\n" +
      "\n# Keep this team note at EOF\n";
    expect(() => parseToml(edited)).not.toThrow();
    writeFileSync(configPath, edited);

    // The same release again (one that ships AI-DLC's status line).
    const same = run([
      "config", "--project-dir", project, "--from", codexTuiRelease(), "--harness", "codex", "--yes",
    ], project, env);
    expect(same.status, same.stdout + same.stderr).toBe(0);
    expect(same.stdout).not.toContain("Note:");
    expect(readFileSync(configPath, "utf-8")).toBe(edited);

    const source = codexStatusRelease(RELEASE_STATUS);
    const moved = run([
      "config", "--project-dir", project, "--from", source, "--harness", "codex", "--yes",
    ], project, env);
    expect(moved.status, moved.stdout + moved.stderr).toBe(0);
    expect(moved.stdout).not.toContain("Note:");
    // Only AI-DLC's own value moved; every byte of the project's stayed.
    expect(readFileSync(configPath, "utf-8")).toBe(edited.replace(
      SHIPPED_STATUS_VALUE,
      JSON.stringify(RELEASE_STATUS),
    ));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex refresh reads root dotted and inline spellings of AI-DLC's tables", () => {
    const env = runtimeEnv();
    const source = codexStatusRelease(RELEASE_STATUS);
    const spellings = [
      `tui.status_line = ${SHIPPED_STATUS_VALUE}\ntui.project_note = "keep-me"\n\n`,
      `tui = { status_line = ${SHIPPED_STATUS_VALUE}, project_note = "keep-me" }\n\n`,
    ];
    for (const spelling of spellings) {
      const project = install("codex", codexTuiRelease());
      const configPath = join(project, ".codex", "config.toml");
      const shipped = readFileSync(configPath, "utf-8");
      const withoutTui = shipped.replace(/^\[tui\][\s\S]*$/m, "");
      const firstTable = withoutTui.indexOf("[sandbox_workspace_write]");
      const edited = withoutTui.slice(0, firstTable) + spelling + withoutTui.slice(firstTable);
      expect(() => parseToml(edited)).not.toThrow();
      writeFileSync(configPath, edited);

      const refreshed = run([
        "config", "--project-dir", project, "--from", source, "--harness", "codex", "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      const after = readFileSync(configPath, "utf-8");
      // The person's spelling stays; only the value moved, and no second [tui].
      expect(after).toBe(edited.replace(SHIPPED_STATUS_VALUE, JSON.stringify(RELEASE_STATUS)));
      expect(parseToml(after).tui).toEqual({
        status_line: RELEASE_STATUS,
        project_note: "keep-me",
      });
    }

    // This release no longer ships [tui], and a project that has AI-DLC's
    // status line keeps it (#1407, C1), in its own spelling, with the person's
    // own key beside it.
    const project = install("codex", codexTuiRelease());
    const configPath = join(project, ".codex", "config.toml");
    const withoutTui = readFileSync(configPath, "utf-8").replace(/^\[tui\][\s\S]*$/m, "");
    const firstTable = withoutTui.indexOf("[sandbox_workspace_write]");
    const dotted = withoutTui.slice(0, firstTable) + spellings[0] + withoutTui.slice(firstTable);
    writeFileSync(configPath, dotted);
    const refreshed = run([
      "config", "--project-dir", project, "--from", join(DIST_RELEASE, "codex"), "--harness", "codex", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    expect(after).toBe(dotted);
    expect(parseToml(after).tui).toEqual({
      status_line: parseToml(SHIPPED_STATUS_LINE).status_line,
      project_note: "keep-me",
    });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex refresh adds a release's new inline member beside the project's own", () => {
    const env = runtimeEnv();
    const release = codexRelease((text) => text.replace(
      SHIPPED_INLINE_LINE,
      'experimental_request_user_input = { enabled = true, release_var = "new" }',
    ));
    const project = install("codex");
    const configPath = join(project, ".codex", "config.toml");
    const edited = readFileSync(configPath, "utf-8").replace(
      SHIPPED_INLINE_LINE,
      'experimental_request_user_input = { enabled = true, project_var = "must-stay" }',
    );
    writeFileSync(configPath, edited);
    const args = (dir: string) => [
      "config", "--project-dir", dir, "--from", release, "--harness", "codex", "--yes",
    ];
    const refreshed = run(args(project), project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(edited.replace(
      'project_var = "must-stay" }',
      'project_var = "must-stay", release_var = "new" }',
    ));

    // Where the new key has no safe place beside the project's own dotted keys,
    // the refresh stops as before, also right after a refresh wrote the file.
    const dotted = install("codex");
    const dottedPath = join(dotted, ".codex", "config.toml");
    const dottedEdited = readFileSync(dottedPath, "utf-8").replace(
      SHIPPED_INLINE_LINE,
      'experimental_request_user_input.enabled = true\nexperimental_request_user_input.project_var = "must-stay"',
    );
    writeFileSync(dottedPath, dottedEdited);
    const written = run(["config", "--project-dir", dotted, "--yes"], dotted, env);
    expect(written.status, written.stdout + written.stderr).toBe(0);
    const stopped = run(args(dotted), dotted, env);
    expect(stopped.status, stopped.stdout + stopped.stderr).toBe(4);
    expect(stopped.stdout + stopped.stderr).toContain(".codex/config.toml (locally modified or unowned)");
    expect(readFileSync(dottedPath, "utf-8")).toBe(dottedEdited);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a Codex key the project set first stays theirs once a release ships it", () => {
    const env = runtimeEnv();
    const project = install("codex");
    const configPath = join(project, ".codex", "config.toml");
    const own = "default_mode_request_user_input = true\nweb_search_request = true";
    const edited = readFileSync(configPath, "utf-8").replace("default_mode_request_user_input = true", own);
    writeFileSync(configPath, edited);
    const written = run(["config", "--project-dir", project, "--yes"], project, env);
    expect(written.status, written.stdout + written.stderr).toBe(0);
    const release = codexRelease((text) => text.replace(
      "default_mode_request_user_input = true",
      "default_mode_request_user_input = true\nweb_search_request = false",
    ));
    const refreshed = run([
      "config", "--project-dir", project, "--from", release, "--harness", "codex", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain(
      "Note: kept your features.web_search_request in .codex/config.toml; this release ships a different value.",
    );
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a comment inside a reformatted AI-DLC value stops the refresh instead of going", () => {
    const env = runtimeEnv();
    const project = install("codex", codexTuiRelease());
    const configPath = join(project, ".codex", "config.toml");
    const edited = readFileSync(configPath, "utf-8").replace(
      SHIPPED_STATUS_LINE,
      'status_line = [\n  # team: keep the model first\n  "model-with-reasoning", "git-branch", "task-progress", "context-used",\n]',
    );
    writeFileSync(configPath, edited);
    const same = run([
      "config", "--project-dir", project, "--from", codexTuiRelease(), "--harness", "codex", "--yes",
    ], project, env);
    expect(same.status, same.stdout + same.stderr).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
    const moved = run([
      "config", "--project-dir", project, "--from", codexStatusRelease(RELEASE_STATUS),
      "--harness", "codex", "--yes",
    ], project, env);
    expect(moved.status, moved.stdout + moved.stderr).toBe(4);
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex refresh empties the space pointer an earlier release shipped, at whichever space a switch left it", () => {
    const env = runtimeEnv();
    // 2.11.0 shipped `AIDLC_RULES_DIR` under [shell_environment_policy] and a
    // space switch rewrote it in place; this release ships it empty (2.11.0's
    // own refresh cannot take the member out), and the engine reads the active
    // space itself.
    const EMPTY = 'set = { AIDLC_RULES_DIR = "" }';
    for (const [label, older, refreshedTo] of [
      ["the default space", 'set = { AIDLC_RULES_DIR = "aidlc/spaces/default/memory" }', EMPTY],
      ["a switched space", 'set = { AIDLC_RULES_DIR = "aidlc/spaces/teamb/memory" }', EMPTY],
      ["a switched space, dotted", 'set.AIDLC_RULES_DIR = "aidlc/spaces/teamb/memory"', 'set.AIDLC_RULES_DIR = ""'],
    ] as const) {
      const project = install("codex");
      const configPath = join(project, ".codex", "config.toml");
      const clean = readFileSync(configPath, "utf-8");
      expect(clean, label).toContain(EMPTY);
      writeFileSync(configPath, clean.replace(EMPTY, older));
      const refreshed = run(["config", "--project-dir", project, "--yes"], project, env);
      expect(refreshed.status, `${label}: ${refreshed.stdout}${refreshed.stderr}`).toBe(0);
      expect(refreshed.stdout, label).not.toContain("Note:");
      expect(readFileSync(configPath, "utf-8"), label).toBe(clean.replace(EMPTY, refreshedTo));
    }
    // A table the project extended: only the pointer's value changes, the
    // project's own members and the table stay, whichever order they were in.
    for (const [members, left] of [
      ['AIDLC_RULES_DIR = "aidlc/spaces/teamb/memory", PROJECT_VAR = "must-stay"', 'AIDLC_RULES_DIR = "", PROJECT_VAR = "must-stay"'],
      ['PROJECT_VAR = "must-stay", AIDLC_RULES_DIR = "aidlc/spaces/teamb/memory"', 'PROJECT_VAR = "must-stay", AIDLC_RULES_DIR = ""'],
      ['PROJECT_VAR = "must-stay", AIDLC_RULES_DIR = "aidlc/spaces/default/memory", OTHER = 1', 'PROJECT_VAR = "must-stay", AIDLC_RULES_DIR = "", OTHER = 1'],
    ] as const) {
      const extended = install("codex");
      const extendedPath = join(extended, ".codex", "config.toml");
      const before = readFileSync(extendedPath, "utf-8").replace(EMPTY, `set = { ${members} }`);
      writeFileSync(extendedPath, before);
      const refreshed = run(["config", "--project-dir", extended, "--yes"], extended, env);
      expect(refreshed.status, `${members}: ${refreshed.stdout}${refreshed.stderr}`).toBe(0);
      expect(refreshed.stdout, members).not.toContain("Note:");
      expect(readFileSync(extendedPath, "utf-8"), members).toBe(before.replace(`set = { ${members} }`, `set = { ${left} }`));
    }
    // A folder of the person's own is theirs, and stays.
    const own = install("codex");
    const ownPath = join(own, ".codex", "config.toml");
    writeFileSync(ownPath, readFileSync(ownPath, "utf-8").replace(EMPTY, 'set = { AIDLC_RULES_DIR = "team/rules" }'));
    const kept = run(["config", "--project-dir", own, "--yes"], own, env);
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    expect(readFileSync(ownPath, "utf-8")).toContain('set = { AIDLC_RULES_DIR = "team/rules" }');
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("first Codex install keeps a project's own config.toml and adds AI-DLC's settings", () => {
    // A short name: on Windows a project folder 75 characters deep gets
    // config's own warning that it is too deep for AI-DLC's records.
    const project = temp("aidlc-t294-own-config-");
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".codex"));
    const own = "# team codex settings\nmodel = \"team-model\"\n\n" +
      "[features]\nweb_search_request = true\n\n[mcp_servers.team]\ncommand = \"team-mcp\"\n";
    const configPath = join(project, ".codex", "config.toml");
    writeFileSync(configPath, own);
    const installed = run([
      "config", "--project-dir", project, "--from", join(DIST_RELEASE, "codex"),
      "--harness", "codex", "--mcp", "defaults", "--yes",
    ], project);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    expect(installed.stdout).toContain(
      "Note: added AI-DLC's settings to .codex/config.toml; your own settings were kept.",
    );
    const after = readFileSync(configPath, "utf-8");
    expect(after).toContain("# team codex settings\nmodel = \"team-model\"\n");
    expect(after).toContain("[mcp_servers.team]\ncommand = \"team-mcp\"\n");
    const shipped = parseToml(readFileSync(join(DIST_RELEASE, "codex", ".codex", "config.toml"), "utf-8"));
    const parsed = parseToml(after) as Record<string, unknown>;
    expect(parsed.model).toBe("team-model");
    expect(parsed.developer_instructions).toBe(shipped.developer_instructions);
    expect(parsed.sandbox_mode).toBe(shipped.sandbox_mode);
    // Without the raised output budget, Codex cuts a long workflow instruction
    // short for a model outside its catalog (custom providers, --oss).
    expect(parsed.tool_output_token_limit).toBe(shipped.tool_output_token_limit);
    expect(parsed.features).toEqual({
      ...(shipped.features as Record<string, unknown>),
      web_search_request: true,
    });
    expect(parsed.tui).toEqual(shipped.tui);
    expect(parsed.mcp_servers).toEqual({ team: { command: "team-mcp" } });

    const again = run(["config", "--project-dir", project, "--yes"], project, runtimeEnv());
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("Note:");
    expect(readFileSync(configPath, "utf-8")).toBe(after);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("first Codex install keeps a project's own output budget and says so once", () => {
    // A short name: on Windows a project folder 75 characters deep gets
    // config's own warning that it is too deep for AI-DLC's records.
    const project = temp("aidlc-t294-own-budget-");
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".codex"));
    const own = "model = \"team-model\"\ntool_output_token_limit = 40000\n";
    const configPath = join(project, ".codex", "config.toml");
    writeFileSync(configPath, own);
    const installed = run([
      "config", "--project-dir", project, "--from", join(DIST_RELEASE, "codex"),
      "--harness", "codex", "--mcp", "defaults", "--yes",
    ], project);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    expect(installed.stdout).toContain(
      "Note: kept your tool_output_token_limit in .codex/config.toml; this release ships a different value.",
    );
    const after = readFileSync(configPath, "utf-8");
    expect(after).toContain("model = \"team-model\"\ntool_output_token_limit = 40000\n");
    expect((parseToml(after) as Record<string, unknown>).tool_output_token_limit).toBe(40000);

    const again = run(["config", "--project-dir", project, "--yes"], project, runtimeEnv());
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("Note:");
    expect(readFileSync(configPath, "utf-8")).toBe(after);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex refresh keeps CRLF line ends and a byte order mark", () => {
    const project = install("codex", codexTuiRelease());
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const edited = `\uFEFF${readFileSync(configPath, "utf-8")
      .replace("default_mode_request_user_input = true", "default_mode_request_user_input = true\nweb_search_request = true")
      .replace(/^status_line\s*=.*\n/m, "")
      .replaceAll("\n", "\r\n")}`;
    writeFileSync(configPath, edited);
    const refreshed = run([
      "config", "--project-dir", project, "--from", codexStatusRelease(RELEASE_STATUS),
      "--harness", "codex", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    expect(after).toBe(edited.replace(
      "[tui]\r\n",
      `[tui]\r\nstatus_line = ${JSON.stringify(RELEASE_STATUS)}\r\n`,
    ));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a Codex file the refresh cannot merge still stops and stays unchanged", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    // AI-DLC's [agents] written as an array of tables: nothing to merge safely.
    const edited = readFileSync(configPath, "utf-8").replace(/^\[agents\]$/m, "[[agents]]");
    expect(() => parseToml(edited)).not.toThrow();
    writeFileSync(configPath, edited);
    const refreshed = run(["config", "--project-dir", project, "--yes"], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(4);
    expect(refreshed.stdout + refreshed.stderr).toContain(".codex/config.toml (locally modified or unowned)");
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Turn an install's baseline into one written before per-value records.
  function withoutValueRecords(project: string): void {
    const manifestPath = join(project, ".codex", "tools", "data", "aidlc-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const entries = manifest.entries[".codex/config.toml"] as Record<string, string>;
    for (const key of Object.keys(entries)) if (key.startsWith("value:")) delete entries[key];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  test("a baseline written before per-key records still takes release values for untouched tables", () => {
    const project = install("codex", codexTuiRelease());
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    withoutValueRecords(project);
    const edited = readFileSync(configPath, "utf-8").replace(
      "default_mode_request_user_input = true",
      "default_mode_request_user_input = true\nweb_search_request = true",
    );
    writeFileSync(configPath, edited);
    const refreshed = run([
      "config", "--project-dir", project, "--from", codexStatusRelease(RELEASE_STATUS),
      "--harness", "codex", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain("Note:");
    expect(readFileSync(configPath, "utf-8"))
      .toBe(edited.replace(SHIPPED_STATUS_VALUE, JSON.stringify(RELEASE_STATUS)));

    // The same older baseline: an edited table is read from its real header,
    // not a lookalike inside a string, and an untouched retired table goes.
    const legacy = install("codex");
    const legacyPath = join(legacy, ".codex", "config.toml");
    withoutValueRecords(legacy);
    const legacyEdited = readFileSync(legacyPath, "utf-8").replace("max_depth = 1", "max_depth = 3") +
      "\n[mcp_servers.notes]\ncommand = \"notes\"\ndescription = '''\n[agents]\nmax_depth = 1\n'''\n";
    writeFileSync(legacyPath, legacyEdited);
    const retiring = codexRelease((text) => text
      .replace("max_depth = 1", "max_depth = 2")
      .replace("[sandbox_workspace_write]\nnetwork_access = true\n", ""));
    const retired = run([
      "config", "--project-dir", legacy, "--from", retiring, "--harness", "codex", "--yes",
    ], legacy, env);
    expect(retired.status, retired.stdout + retired.stderr).toBe(0);
    expect(retired.stdout).toContain("Note: kept your agents.max_depth in .codex/config.toml");
    const after = readFileSync(legacyPath, "utf-8");
    expect(after).toBe(legacyEdited.replace("[sandbox_workspace_write]\nnetwork_access = true\n", ""));
    expect(parseToml(after).sandbox_workspace_write).toBeUndefined();

    // A root key is read from its real statement, not a lookalike line inside
    // a string that an odd closing quote run hides.
    const roots = install("codex");
    const rootsPath = join(roots, ".codex", "config.toml");
    withoutValueRecords(roots);
    const rootsEdited = readFileSync(rootsPath, "utf-8").replace(
      'sandbox_mode = "workspace-write"',
      'description = \'\'\'x\'\'\'\'\nsandbox_mode = "read-only"\nnotes = """example\'s:\nsandbox_mode = "workspace-write"\n"""',
    );
    expect(parseToml(rootsEdited).sandbox_mode).toBe("read-only");
    writeFileSync(rootsPath, rootsEdited);
    const rootsRefreshed = run(["config", "--project-dir", roots, "--yes"], roots, env);
    expect(rootsRefreshed.status, rootsRefreshed.stdout + rootsRefreshed.stderr).toBe(0);
    expect(readFileSync(rootsPath, "utf-8")).toBe(rootsEdited);

    // A key an older release wrote into a table that stays goes when this
    // release no longer ships it.
    const older = temp("aidlc-t294-codex-older-");
    mkdirSync(join(older, ".git"));
    const olderRelease = codexRelease((text) => text.replace(
      "default_mode_request_user_input = true",
      "default_mode_request_user_input = true\nold_flag = true",
    ));
    const olderInstall = run([
      "config", "--project-dir", older, "--from", olderRelease, "--harness", "codex", "--mcp", "defaults", "--yes",
    ], older);
    expect(olderInstall.status, olderInstall.stdout + olderInstall.stderr).toBe(0);
    withoutValueRecords(older);
    const upgraded = run([
      "config", "--project-dir", older, "--from", join(DIST_RELEASE, "codex"), "--harness", "codex", "--yes",
    ], older, env);
    expect(upgraded.status, upgraded.stdout + upgraded.stderr).toBe(0);
    expect(readFileSync(join(older, ".codex", "config.toml"), "utf-8"))
      .toBe(readFileSync(join(DIST_RELEASE, "codex", ".codex", "config.toml"), "utf-8"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an escaped line break in the project's onboarding text is their own value", () => {
    const env = runtimeEnv();
    const project = install("codex");
    const configPath = join(project, ".codex", "config.toml");
    const edited = readFileSync(configPath, "utf-8").replace(
      /^developer_instructions = '''[\s\S]*?'''\n/m,
      'developer_instructions = "team line one\\r\\nteam line two"\n',
    );
    expect(parseToml(edited).developer_instructions).toBe("team line one\r\nteam line two");
    writeFileSync(configPath, edited);
    const release = codexRelease((text) => text.replace(
      "# AI-DLC on Codex CLI",
      "# AI-DLC on Codex CLI\nNew line from the release.",
    ));
    const refreshed = run([
      "config", "--project-dir", project, "--from", release, "--harness", "codex", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain("Note: kept your developer_instructions in .codex/config.toml");
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a deeply nested project value never crashes a Codex refresh", () => {
    const env = runtimeEnv();
    const project = install("codex");
    const configPath = join(project, ".codex", "config.toml");
    const deep = `deep = ${"[".repeat(20000)}1${"]".repeat(20000)}\n`;
    writeFileSync(configPath, deep + readFileSync(configPath, "utf-8"));
    const refreshed = run([
      "config", "--project-dir", project, "--from", codexStatusRelease(RELEASE_STATUS),
      "--harness", "codex", "--yes",
    ], project, env);
    expect([0, 4], refreshed.stdout + refreshed.stderr).toContain(refreshed.status);
    expect(readFileSync(configPath, "utf-8").startsWith(deep)).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("ordinary and forced Claude refreshes preserve user permissions and environment", () => {
    const project = install("claude");
    const env = runtimeEnv();
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env).status).toBe(0);
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    settings.env.MY_TEAM_SETTING = "preserved";
    settings.permissions = {
      ...(settings.permissions ?? {}),
      deny: ["Bash(rm -rf:*)"],
      ask: ["Bash(deploy:*)"],
      additionalDirectories: ["../shared"],
    };
    const edited = `${JSON.stringify(settings, null, 2)}\n`;
    writeFileSync(settingsPath, edited);
    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual(settings);
    expect(refreshed.stdout).not.toContain("Note:");
    const forced = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--force",
      "--yes",
    ], project, env);
    expect(forced.status, forced.stdout + forced.stderr).toBe(0);
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(after.permissions).toEqual(settings.permissions);
    expect(forced.stdout).not.toContain("Note:");
    expect(after.env.MY_TEAM_SETTING).toBe("preserved");
    expect(after.hooks).toEqual(settings.hooks);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Bedrock refresh and opt-out preserve Claude project fields and deny rules", () => {
    const env = runtimeEnv();
    for (const change of ["permissions", "env", "pristine"]) {
      const project = install("claude");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "us-east-1",
        "--yes",
      ], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (change !== "pristine") settings.env.MY_TEAM_SETTING = "preserved";
      if (change === "permissions") {
        settings.permissions = {
          ...(settings.permissions ?? {}),
          deny: ["Bash(team-command:*)"],
        };
      }
      const edited = `${JSON.stringify(settings, null, 2)}\n`;
      if (change !== "pristine") writeFileSync(settingsPath, edited);
      const refreshed = run([
        "config",
        "--project-dir",
        project,
        "--from",
        join(DIST_RELEASE, "claude"),
        "--harness",
        "claude",
        "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(refreshed.stdout).not.toContain("Note:");
      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(after.permissions).toEqual(settings.permissions);
      expect(after.hooks).toEqual(settings.hooks);
      expect(after.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      const localPath = join(project, ".claude", "settings.local.json");
      expect(JSON.parse(readFileSync(localPath, "utf-8")).env).toEqual({
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_REGION: "us-east-1",
      });
      if (change !== "pristine") expect(after.env.MY_TEAM_SETTING).toBe("preserved");
      if (change === "permissions") {
        const current = run([
          "config",
          "providers",
          "--project-dir",
          project,
          "--provider",
          "current",
          "--yes",
        ], project, env);
        expect(current.status, current.stdout + current.stderr).toBe(0);
        const optedOut = JSON.parse(readFileSync(settingsPath, "utf-8"));
        expect(optedOut.permissions).toEqual(settings.permissions);
        expect(optedOut.env.MY_TEAM_SETTING).toBe("preserved");
        expect(optedOut.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
        expect(existsSync(localPath)).toBe(false);
        expect(optedOut.hooks).toEqual(settings.hooks);
      }
    }

    for (const provider of ["current", "amazon-bedrock"]) {
      const project = install("claude");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        provider,
        ...(provider === "amazon-bedrock" ? ["--region", "us-east-1"] : []),
        "--yes",
      ], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      settings.disableAllHooks = true;
      const edited = `${JSON.stringify(settings, null, 2)}\n`;
      writeFileSync(settingsPath, edited);
      const refreshed = run([
        "config",
        "--project-dir",
        project,
        "--from",
        join(DIST_RELEASE, "claude"),
        "--harness",
        "claude",
        "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(after.disableAllHooks).toBe(true);
      expect(after.hooks).toEqual(settings.hooks);
      expect(after.env).toEqual(settings.env);
      expect(refreshed.stdout).not.toContain("Note: kept your");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Claude refresh restores moved registrations while preserving user hook groups and deny rules", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const shippedHooks = structuredClone(settings.hooks);
    const guardGroup = settings.hooks.PreToolUse.find(
      (group: { hooks: Array<{ command: string }> }) =>
        group.hooks.some((hook) => hook.command.includes("guard-tool-call")),
    );
    const guardIndex = guardGroup.hooks.findIndex(
      (hook: { command: string }) => hook.command.includes("guard-tool-call"),
    );
    const [guard] = guardGroup.hooks.splice(guardIndex, 1);
    const ownPreToolUse = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "echo mine" }],
    };
    const ownPostToolUse = {
      matcher: "Write",
      hooks: [{ type: "command", command: "echo after", timeout: 10 }],
    };
    const ownNotification = {
      matcher: "permission_prompt",
      hooks: [{ type: "command", command: "echo notify" }],
    };
    settings.hooks.PreToolUse.push(ownPreToolUse);
    settings.hooks.PostToolUse.push({
      ...ownPostToolUse,
      hooks: [guard, ...ownPostToolUse.hooks],
    });
    settings.hooks.Notification = [ownNotification];
    settings.permissions.deny = ["Bash(rm -rf:*)"];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const args = [
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ];
    const refreshed = run(args, project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain("Note: restored the AI-DLC hook registrations");
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(after.hooks.PreToolUse).toEqual([...shippedHooks.PreToolUse, ownPreToolUse]);
    expect(after.hooks.PostToolUse).toEqual([...shippedHooks.PostToolUse, ownPostToolUse]);
    expect(after.hooks.PostToolUse.flatMap(
      (group: { hooks: Array<{ command: string }> }) => group.hooks,
    ).some((hook: { command: string }) => hook.command.includes("guard-tool-call"))).toBe(false);
    expect(after.hooks.Notification).toEqual([ownNotification]);
    expect(after.permissions.deny).toEqual(["Bash(rm -rf:*)"]);

    const doctor = spawnSync(BUN, [
      join(project, ".claude", "tools", "aidlc.ts"), "--doctor", "--json", "--offline",
    ], {
      cwd: project,
      env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
      encoding: "utf-8",
      timeout: 60_000,
    });
    if (doctor.error) throw doctor.error;
    const checks = JSON.parse(doctor.stdout).data.checks as Array<{ label: string }>;
    expect(checks.some((check) => check.label.includes("shipped but not wired"))).toBe(false);
    expect(checks.some((check) => check.label.includes("differ from the shipped wiring"))).toBe(false);

    const firstText = readFileSync(settingsPath, "utf-8");
    const second = run(args, project, env);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).not.toContain("Note:");
    expect(readFileSync(settingsPath, "utf-8")).toBe(firstText);
  }, 90_000);

  test("Claude refresh migrates exact legacy hooks without claiming project commands", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    // A project configured before one row carried the checks (#2066) holds the
    // legacy per-file row for the guard itself; the refresh migrates it to the
    // shipped wiring without claiming a command that only looks like AI-DLC's.
    const legacyGuardCommand =
      'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-plan-approval-guard.ts"';
    settings.hooks.PreToolUse.push({
      matcher: "Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent",
      hooks: [{ type: "command", command: legacyGuardCommand }],
    });
    const projectCommands = [
      "team-aidlc engine hook plan-approval-guard",
      "aidlc engine hook plan-approval-guard && team-audit",
      'bun "$CLAUDE_PROJECT_DIR/team/hooks/aidlc-plan-approval-guard.ts"',
      'bun "$CLAUDE_PROJECT_DIR/team/aidlc.ts" engine hook plan-approval-guard',
    ];
    settings.hooks.PreToolUse.push({
      matcher: "Bash",
      hooks: projectCommands.map((command) => ({ type: "command", command })),
    });
    // An earlier release's AI-DLC status line in the shared file (#1407).
    settings.statusLine = {
      type: "command",
      command: 'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-statusline.ts"',
    };
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const commands = Object.values(after.hooks).flatMap(
      (groups) => (groups as Array<{ hooks: Array<{ command: string }> }>)
        .flatMap((group) => group.hooks.map((hook) => hook.command)),
    );
    expect(commands.filter(
      (command) => command === "aidlc engine hook guard-tool-call",
    )).toHaveLength(1);
    expect(commands).toEqual(expect.arrayContaining(projectCommands));
    expect(commands).not.toContain(legacyGuardCommand);
    // AI-DLC's status line leaves the shared file; this clone keeps it in its own.
    expect(after.statusLine).toBeUndefined();
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.local.json"), "utf-8")).statusLine.command)
      .toBe("aidlc engine statusline");
  }, 60_000);

  test("Claude refresh recognizes the installed dispatcher by absolute path", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const absoluteDispatcher = join(
      project,
      ".claude",
      "tools",
      "aidlc.ts",
    ).replaceAll("\\", "/");
    const absoluteGuard =
      `bun "${absoluteDispatcher}" engine hook guard-tool-call`;
    const guardGroup = settings.hooks.PreToolUse.find(
      (group: { hooks: Array<{ command: string }> }) =>
        group.hooks.some((hook) =>
          hook.command === "aidlc engine hook guard-tool-call"
        ),
    );
    guardGroup.hooks.find(
      (hook: { command: string }) =>
        hook.command === "aidlc engine hook guard-tool-call",
    ).command = absoluteGuard;
    settings.statusLine = {
      type: "command",
      command: `bun "${absoluteDispatcher}" engine statusline`,
    };
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const commands = Object.values(after.hooks).flatMap(
      (groups) => (groups as Array<{ hooks: Array<{ command: string }> }>)
        .flatMap((group) => group.hooks.map((hook) => hook.command)),
    );
    expect(commands.filter((command) =>
      command === "aidlc engine hook guard-tool-call"
    )).toHaveLength(1);
    expect(commands).not.toContain(absoluteGuard);
    // AI-DLC's status line leaves the shared file; this clone keeps it in its own.
    expect(after.statusLine).toBeUndefined();
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.local.json"), "utf-8")).statusLine.command)
      .toBe("aidlc engine statusline");
  }, 60_000);

  test("Claude refresh treats an unchanged legacy hook installation as a clean migration", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    for (const groups of Object.values(settings.hooks)) {
      for (const group of groups as Array<{ hooks: Array<{ command: string }> }>) {
        for (const hook of group.hooks) {
          const target = /^aidlc engine hook ([A-Za-z0-9_-]+)$/.exec(hook.command)?.[1];
          // Only a hook that ships a file of its own ever had the per-file form.
          // One row runs several checks in one process (#2066) and ships no file,
          // so no installation can carry a legacy spelling of it.
          if (
            target &&
            existsSync(join(project, ".claude", "hooks", `aidlc-${target}.ts`))
          ) {
            hook.command =
              `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${target}.ts"`;
          }
        }
      }
    }
    const retiredTargets = ["audit-logger", "sensor-fire", "stop"];
    settings.hooks.Stop.push(...retiredTargets.map((target) => ({
      matcher: "",
      hooks: [{
        type: "command",
        command: `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${target}.ts"`,
      }],
    })));
    // An earlier release's AI-DLC status line in the shared file (#1407).
    settings.statusLine = {
      type: "command",
      command: 'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-statusline.ts"',
    };

    const manifestPath = join(
      project,
      ".claude",
      "tools",
      "data",
      "aidlc-manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const entries = manifest.entries[".claude/settings.json"];
    for (const key of Object.keys(entries)) {
      if (key === "hooksAidlc" || key.startsWith("hooksAidlc:")) delete entries[key];
    }
    entries.hooks = sha256Bytes(canonical(settings.hooks));
    for (const target of retiredTargets) {
      const relative = `.claude/hooks/aidlc-${target}.ts`;
      const content = `// retired legacy ${target}\n`;
      writeFileSync(join(project, relative), content);
      manifest.files[relative] = sha256Bytes(content);
    }
    const projectCommand =
      'bun "$CLAUDE_PROJECT_DIR/team/aidlc.ts" engine hook plan-approval-guard';
    const projectLegacyTarget = "dispatch-rules";
    const projectLegacyCommand =
      `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${projectLegacyTarget}.ts"`;
    const projectLegacyPath = join(
      project,
      `.claude/hooks/aidlc-${projectLegacyTarget}.ts`,
    );
    writeFileSync(projectLegacyPath, "console.log('project hook');\n");
    settings.hooks.PreToolUse.push({
      matcher: "Bash",
      hooks: [
        { type: "command", command: projectCommand },
        { type: "command", command: projectLegacyCommand },
      ],
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain(
      "restored the AI-DLC hook registrations in .claude/settings.json",
    );
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const commands = Object.values(after.hooks).flatMap(
      (groups) => (groups as Array<{ hooks: Array<{ command: string }> }>)
        .flatMap((group) => group.hooks.map((hook) => hook.command)),
    );
    // AI-DLC's status line leaves the shared file; this clone keeps it in its own.
    expect(after.statusLine).toBeUndefined();
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.local.json"), "utf-8")).statusLine.command)
      .toBe("aidlc engine statusline");
    expect(commands).toContain(projectCommand);
    expect(commands).toContain(projectLegacyCommand);
    expect(readFileSync(projectLegacyPath, "utf-8")).toBe(
      "console.log('project hook');\n",
    );
    for (const target of retiredTargets) {
      expect(existsSync(join(project, `.claude/hooks/aidlc-${target}.ts`))).toBe(false);
    }
  }, 60_000);

  test("Claude refresh reports actual drift in a legacy whole-hooks baseline", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    for (const groups of Object.values(settings.hooks)) {
      for (const group of groups as Array<{ hooks: Array<{ command: string }> }>) {
        for (const hook of group.hooks) {
          const target = /^aidlc engine hook ([A-Za-z0-9_-]+)$/.exec(hook.command)?.[1];
          // Only a hook that ships a file of its own ever had the per-file form.
          // One row runs several checks in one process (#2066) and ships no file,
          // so no installation can carry a legacy spelling of it.
          if (
            target &&
            existsSync(join(project, ".claude", "hooks", `aidlc-${target}.ts`))
          ) {
            hook.command =
              `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${target}.ts"`;
          }
        }
      }
    }
    const manifestPath = join(
      project,
      ".claude",
      "tools",
      "data",
      "aidlc-manifest.json",
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const entries = manifest.entries[".claude/settings.json"];
    for (const key of Object.keys(entries)) {
      if (key === "hooksAidlc" || key.startsWith("hooksAidlc:")) delete entries[key];
    }
    entries.hooks = sha256Bytes(canonical(settings.hooks));
    settings.hooks.PreToolUse[0].matcher = "TeamPolicy";
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain(
      "restored the AI-DLC hook registrations in .claude/settings.json",
    );
  }, 60_000);

  test("Claude refresh replaces native hook rows a record from before per-hook entries wrote, retired ones included", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const members = ["state-transition-guard", "reviewer-scope", "review-freeze", "plan-approval-guard"];
    settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
      (group: { hooks: Array<{ command: string }> }) =>
        !group.hooks.some((hook) => hook.command === "aidlc engine hook guard-tool-call"),
    );
    settings.hooks.PreToolUse.push(
      {
        matcher: "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|LS|Glob|Grep|Bash",
        hooks: members.slice(0, 3).map((name) => ({ type: "command", command: `aidlc engine hook ${name}` })),
      },
      {
        matcher: "Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent",
        hooks: [{ type: "command", command: "aidlc engine hook plan-approval-guard" }],
      },
    );
    const manifestPath = join(project, ".claude", "tools", "data", "aidlc-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    const entries = manifest.entries[".claude/settings.json"];
    for (const key of Object.keys(entries)) {
      if (key === "hooksAidlc" || key.startsWith("hooksAidlc:")) delete entries[key];
    }
    entries.hooks = sha256Bytes(canonical(settings.hooks));
    const projectGroup = { matcher: "Bash", hooks: [{ type: "command", command: "echo team-hook" }] };
    settings.hooks.PreToolUse.push(projectGroup);
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    for (let refresh = 0; refresh < 2; refresh++) {
      const refreshed = run([
        "config", "--project-dir", project,
        "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(refreshed.stdout).not.toContain(
        "restored the AI-DLC hook registrations in .claude/settings.json",
      );
      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const commands = (after.hooks.PreToolUse as Array<{ hooks: Array<{ command: string }> }>)
        .flatMap((group) => group.hooks.map((hook) => hook.command));
      expect(commands.filter((command) => command === "aidlc engine hook guard-tool-call")).toHaveLength(1);
      for (const name of members) expect(commands).not.toContain(`aidlc engine hook ${name}`);
      expect(after.hooks.PreToolUse).toContainEqual(projectGroup);
    }
  }, 60_000);

  test("Claude refresh retires attributable manifestless hooks and preserves project hooks", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const retiredTarget = "mint-presence";
    const retiredCommand =
      `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${retiredTarget}.ts"`;
    const retiredPath = join(project, `.claude/hooks/aidlc-${retiredTarget}.ts`);
    const releasedHook = `// UserPromptSubmit hook: record a HUMAN_TURN event (human-presence gate).
//
// On every real human prompt, append a HUMAN_TURN event to the active intent's
// audit shard (the state machine's own append-only ledger). The approval /
// interview gate (handleApprove / handleAnswer) refuses unless a HUMAN_TURN was
// recorded since the last gate resolution, so a model under autopilot cannot
// fabricate an approval with no human having acted this turn.
//
// Presence-only: the prompt text is irrelevant, so stdin is not read.
// appendAuditEntry resolves the active intent from the on-disk cursor using only
// the project dir (no payload needed). No workflow state on disk means nothing
// to gate, so the hook exits without writing (same self-gate as
// aidlc-session-start.ts) - otherwise every prompt in a project that carries the
// harness shell but never ran the framework would scaffold and grow audit
// shards. The gate fails open on an empty ledger, so skipping the mint there is
// safe. The mint is fail-open (try/catch, exit 0): a mint failure must never
// block the human's turn.
import { existsSync } from "node:fs";
import { resolveProjectDirFromHook, stateFilePath } from "../tools/aidlc-lib.ts";
import { appendAuditEntry } from "../tools/aidlc-audit.ts";

try {
  const projectDir = resolveProjectDirFromHook(import.meta.url);
  if (existsSync(stateFilePath(projectDir))) {
    appendAuditEntry("HUMAN_TURN", {}, projectDir);
  }
} catch {
  // Non-fatal — a mint failure must never block the human's turn.
}

process.exit(0);
`;
    expect(sha256Bytes(releasedHook)).toBe(
      "sha256:ff7556c56f6bebe0bc447be6632ccc34d14bb68b11220ad8e36bfd0bc37d2b90",
    );
    writeFileSync(retiredPath, releasedHook);
    const projectTarget = "dispatch-rules";
    const projectCommand =
      `bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-${projectTarget}.ts"`;
    const projectPath = join(project, `.claude/hooks/aidlc-${projectTarget}.ts`);
    const projectHook =
      `import { resolveProjectDirFromHook } from "../tools/aidlc-lib.ts";\n` +
      `console.log(resolveProjectDirFromHook(import.meta.url));\n`;
    writeFileSync(projectPath, projectHook);
    settings.hooks.Stop.push({
      matcher: "",
      hooks: [
        { type: "command", command: retiredCommand },
        { type: "command", command: projectCommand },
      ],
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    rmSync(
      join(project, ".claude", "tools", "data", "aidlc-manifest.json"),
    );

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const commands = Object.values(after.hooks).flatMap(
      (groups) => (groups as Array<{ hooks: Array<{ command: string }> }>)
        .flatMap((group) => group.hooks.map((hook) => hook.command)),
    );
    expect(commands).not.toContain(retiredCommand);
    expect(existsSync(retiredPath)).toBe(false);
    expect(commands).toContain(projectCommand);
    expect(readFileSync(projectPath, "utf-8")).toBe(projectHook);
  }, 60_000);

  test("Claude refresh re-adds shipped allow entries before user entries and retains retired entries", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const shippedAllow = [...settings.permissions.allow];
    settings.permissions.allow = [
      ...shippedAllow.filter((entry) => entry !== "Task"),
      "Bash(team-tool:*)",
    ];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain("Note: added the AI-DLC command allow entries that were missing");
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).permissions.allow)
      .toEqual([...shippedAllow, "Bash(team-tool:*)"]);

    const source = temp("aidlc-t294-retired-allow-source-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    const sourceSettingsPath = join(source, ".claude", "settings.json");
    const release = JSON.parse(readFileSync(sourceSettingsPath, "utf-8"));
    release.permissions.allow = shippedAllow.filter((entry) => entry !== "Task");
    writeFileSync(sourceSettingsPath, `${JSON.stringify(release, null, 2)}\n`);
    const retired = run([
      "config", "--project-dir", project,
      "--from", source, "--harness", "claude", "--yes",
    ], project, env);
    expect(retired.status, retired.stdout + retired.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).permissions.allow)
      .toEqual([...release.permissions.allow, "Task", "Bash(team-tool:*)"]);
    expect(retired.stdout).not.toContain("Note: re-added");
  }, 90_000);

  // A project set up by a release before the team board was pre-approved has
  // the list without it; the refresh adds the board after AI-DLC's other
  // entries and keeps the person's own allow, deny and ask rules as they were.
  test("Claude refresh adds the team board entries to a project set up before them and keeps the person's own rules", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const board = ["Bash(aidlc team-board)", "Bash(aidlc team-board *)"];
    const shippedAllow: string[] = [...settings.permissions.allow];
    expect(shippedAllow).toEqual(expect.arrayContaining(board));
    settings.permissions.allow = [...shippedAllow.filter((entry) => !board.includes(entry)), "Bash(team-tool:*)"];
    settings.permissions.deny = ["Bash(aidlc team-board --space secret *)"];
    settings.permissions.ask = ["Bash(aidlc team-board --snapshot)"];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", typedHarnessName("claude"), "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain("Note: added the AI-DLC command allow entries that were missing");
    const after = JSON.parse(readFileSync(settingsPath, "utf-8")).permissions;
    expect(after.allow).toEqual([...shippedAllow, "Bash(team-tool:*)"]);
    expect(after.deny).toEqual(["Bash(aidlc team-board --space secret *)"]);
    expect(after.ask).toEqual(["Bash(aidlc team-board --snapshot)"]);
  }, 90_000);

  test("Claude refresh keeps the team's own statusLine and puts none back when it is absent", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    // AI-DLC ships no status line in the shared file (#1407).
    expect(settings.statusLine).toBeUndefined();
    settings.statusLine = { type: "command", command: "my-status", padding: 2 };
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const args = [
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ];
    const refreshed = run(args, project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).statusLine).toEqual(settings.statusLine);
    expect(refreshed.stdout).not.toContain("Note:");
    const doctor = spawnSync(BUN, [
      join(project, ".claude", "tools", "aidlc.ts"),
      "--doctor",
      "--json",
      "--offline",
    ], {
      cwd: project,
      env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
      encoding: "utf-8",
      timeout: 60_000,
    });
    if (doctor.error) throw doctor.error;
    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    expect(JSON.parse(doctor.stdout).data.checks.some(
      (check: { label: string }) =>
        check.label.includes("aidlc-statusline.ts shipped but not wired"),
    )).toBe(false);

    // A release whose own status line value changed still leaves the team's alone.
    const source = temp("aidlc-t294-statusline-source-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    const sourceDataPath = join(source, ".claude", "tools", "data", "harness.json");
    const release = JSON.parse(readFileSync(sourceDataPath, "utf-8"));
    release.statusLine = { ...release.statusLine, padding: 1 };
    writeFileSync(sourceDataPath, `${JSON.stringify(release, null, 2)}\n`);
    const changedRelease = run([
      "config", "--project-dir", project, "--from", source, "--harness", "claude", "--yes",
    ], project, env);
    expect(changedRelease.status, changedRelease.stdout + changedRelease.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).statusLine).toEqual(settings.statusLine);
    expect(changedRelease.stdout).not.toContain("statusLine");

    const withoutStatusLine = JSON.parse(readFileSync(settingsPath, "utf-8"));
    delete withoutStatusLine.statusLine;
    writeFileSync(settingsPath, `${JSON.stringify(withoutStatusLine, null, 2)}\n`);
    const refreshedAgain = run(args, project, env);
    expect(refreshedAgain.status, refreshedAgain.stdout + refreshedAgain.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).statusLine).toBeUndefined();
    expect(refreshedAgain.stdout).not.toContain("Note:");
  }, 60_000);

  test("Claude refresh drops malformed statusLine values and repairs doctor", () => {
    const env = runtimeEnv();
    for (const malformed of [null, {}, { type: "command" }]) {
      const project = install("claude");
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      settings.statusLine = malformed;
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

      const refreshed = run([
        "config", "--project-dir", project,
        "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      // Not a status line anyone can run, and not one AI-DLC ships there: it goes.
      expect(JSON.parse(readFileSync(settingsPath, "utf-8")).statusLine).toBeUndefined();

      const doctor = spawnSync(BUN, [
        join(project, ".claude", "tools", "aidlc.ts"),
        "--doctor",
        "--json",
        "--offline",
      ], {
        cwd: project,
        env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
        encoding: "utf-8",
        timeout: 60_000,
      });
      if (doctor.error) throw doctor.error;
      expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    }
  }, 90_000);

  test("Claude refresh updates shipped announcements and preserves personal announcements", () => {
    const env = runtimeEnv();
    const source = temp("aidlc-t294-announcements-source-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    const sourceSettingsPath = join(source, ".claude", "settings.json");
    const release = JSON.parse(readFileSync(sourceSettingsPath, "utf-8"));
    release.companyAnnouncements = ["New shipped announcement"];
    writeFileSync(sourceSettingsPath, `${JSON.stringify(release, null, 2)}\n`);
    for (const variant of ["shipped", "personal", "absent"]) {
      const project = install("claude");
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      settings.env.MY_TEAM_SETTING = "preserved";
      if (variant === "personal") settings.companyAnnouncements = ["Team reminder"];
      if (variant === "absent") delete settings.companyAnnouncements;
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const args = [
        "config", "--project-dir", project,
        "--from", source, "--harness", "claude", "--yes",
      ];
      const refreshed = run(args, project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(after.companyAnnouncements).toEqual(
        variant === "personal" ? ["Team reminder"] : release.companyAnnouncements,
      );
      expect(after.env.MY_TEAM_SETTING).toBe("preserved");
      if (variant === "personal") {
        expect(refreshed.stdout).toContain("Note: kept your companyAnnouncements");
      } else {
        expect(refreshed.stdout).not.toContain("Note:");
      }
      const second = run(args, project, env);
      expect(second.status, second.stdout + second.stderr).toBe(0);
      expect(JSON.parse(readFileSync(settingsPath, "utf-8")).companyAnnouncements)
        .toEqual(variant === "personal" ? ["Team reminder"] : release.companyAnnouncements);
    }
  }, 120_000);

  // The copy channel: the person copies the runtime in, then runs the copy's
  // own setup. The settings file then already holds this release's
  // announcements, which are AI-DLC's, not the person's.
  test("a copied runtime's own announcements are not reported as the person's", () => {
    const env = runtimeEnv();
    const project = temp("aidlc-t294-copied-announcements-");
    mkdirSync(join(project, ".git"));
    cpSync(join(DIST_RELEASE, "claude"), project, { recursive: true });
    const shipped = JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf-8")).companyAnnouncements;
    const configured = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    expect(configured.stdout).not.toContain("companyAnnouncements");
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf-8")).companyAnnouncements)
      .toEqual(shipped);
  }, 90_000);

  test("a project's own settings.json is kept on first install, with AI-DLC's entries added", () => {
    const project = temp("aidlc-t294-claude-own-settings-");
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".claude"));
    const settingsPath = join(project, ".claude", "settings.json");
    writeFileSync(settingsPath, `${JSON.stringify({ userOwned: true, permissions: { deny: ["Bash(rm -rf:*)"] } }, null, 2)}\n`);
    const installed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--mcp", "defaults", "--yes",
    ], project);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    expect(installed.stdout).toContain("Note: added the AI-DLC hook registrations to .claude/settings.json; your own settings were kept.");
    expect(installed.stdout).not.toContain("they had been changed");
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(after.userOwned).toBe(true);
    expect(after.permissions.deny).toEqual(["Bash(rm -rf:*)"]);
    const release = JSON.parse(readFileSync(join(DIST_RELEASE, "claude", ".claude", "settings.json"), "utf-8"));
    expect(after.hooks).toEqual(release.hooks);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A hand edit or a merge left the person's settings.json unparseable. Config
  // names the file and the step, and leaves the file as it is, whether or not
  // a provider is recorded (each takes its own read of the file).
  for (const providers of [false, true]) {
    test(`a settings.json that is not valid JSON is named, with the step, and left as it is${providers ? " (provider recorded)" : ""}`, () => {
      const project = install("claude");
      if (providers) {
        const dataPath = join(project, ".claude", "tools", "data", "harness.json");
        const data = JSON.parse(readFileSync(dataPath, "utf-8")) as Record<string, unknown>;
        data.providers = { schemaVersion: 1, provider: "current" };
        writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
      }
      const settingsPath = join(project, ".claude", "settings.json");
      const broken = '{ "hooks": { broken\n';
      writeFileSync(settingsPath, broken);
      const refresh = run([
        "config", "--project-dir", project,
        "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
      ], project, runtimeEnv());
      const output = refresh.stdout + refresh.stderr;
      expect(refresh.status, output).toBe(4);
      expect(output).toContain("error: .claude/settings.json is not valid JSON (");
      expect(output).toMatch(/fix: correct \.claude\/settings\.json, then run `[^`]*config [^`]*--harness claude[^`]*` again/);
      expect(output).not.toContain("pass --from the release files");
      expect(readFileSync(settingsPath, "utf-8")).toBe(broken);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("a release change to AI-DLC's hook entries is not reported as a local edit", () => {
    const env = runtimeEnv();
    const claude = install("claude");
    const claudeSource = temp("aidlc-t294-claude-release-change-");
    cpSync(join(DIST_RELEASE, "claude"), claudeSource, { recursive: true });
    const claudeSourcePath = join(claudeSource, ".claude", "settings.json");
    const release = JSON.parse(readFileSync(claudeSourcePath, "utf-8"));
    release.hooks.PreToolUse[0].matcher = "Bash";
    writeFileSync(claudeSourcePath, `${JSON.stringify(release, null, 2)}\n`);
    const claudeRefresh = run([
      "config", "--project-dir", claude,
      "--from", claudeSource, "--harness", "claude", "--yes",
    ], claude, env);
    expect(claudeRefresh.status, claudeRefresh.stdout + claudeRefresh.stderr).toBe(0);
    expect(claudeRefresh.stdout).not.toContain(
      "restored the AI-DLC hook registrations in .claude/settings.json (they had been changed)",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("pristine Claude refresh remains byte-idempotent without notes", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const installed = readFileSync(settingsPath, "utf-8");
    for (let refresh = 0; refresh < 2; refresh++) {
      const result = run([
        "config", "--project-dir", project,
        "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
      ], project, env);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Note:");
      expect(readFileSync(settingsPath, "utf-8")).toBe(installed);
    }
  }, 60_000);

  // Windows PowerShell 5.1's `Set-Content -Encoding utf8`, and some editors,
  // start a file with a UTF-8 byte order mark.
  test("a settings file saved with a byte order mark is read, and kept as the person saved it", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const mcpPath = join(project, ".mcp.json");
    const args = ["config", "--project-dir", project, "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes"];
    for (const path of [settingsPath, mcpPath]) writeFileSync(path, `\uFEFF${readFileSync(path, "utf-8")}`);
    const saved = [readFileSync(settingsPath, "utf-8"), readFileSync(mcpPath, "utf-8")];
    for (let refresh = 0; refresh < 2; refresh++) {
      const result = run(args, project, env);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Note:");
      expect([readFileSync(settingsPath, "utf-8"), readFileSync(mcpPath, "utf-8")]).toEqual(saved);
    }

    const doctorLabels = (): string[] => {
      const doctor = spawnSync(BUN, [
        join(project, ".claude", "tools", "aidlc.ts"), "--doctor", "--json", "--offline",
      ], {
        cwd: project,
        env: { ...process.env, ...env, AIDLC_HARNESS_DIR: ".claude" },
        encoding: "utf-8",
        timeout: 60_000,
      });
      if (doctor.error) throw doctor.error;
      return (JSON.parse(doctor.stdout).data.checks as Array<{ label: string }>).map((check) => check.label);
    };
    expect(doctorLabels().some((label) => label.includes("settings.json unreadable"))).toBe(false);
    // A marked layer that switches hooks off is read as switching them off.
    const localPath = join(project, ".claude", "settings.local.json");
    writeFileSync(localPath, `\uFEFF${JSON.stringify({ disableAllHooks: true }, null, 2)}\n`);
    expect(doctorLabels().some((label) =>
      label.includes('Hooks DISABLED via "disableAllHooks": true in .claude/settings.local.json'))).toBe(true);
    rmSync(localPath);

    // A setting changed without --from reads the person's own copy too.
    const providers = run(["config", "providers", "--provider", "current", "--project-dir", project, "--yes"], project, env);
    expect(providers.status, providers.stdout + providers.stderr).toBe(0);
    expect(readFileSync(settingsPath, "utf-8").startsWith("\uFEFF")).toBe(true);

    // A refresh that adds AI-DLC's entries back keeps the person's own, and the mark.
    const settings = JSON.parse(saved[0].slice(1));
    settings.permissions = { deny: ["Bash(rm -rf:*)"] };
    writeFileSync(settingsPath, `\uFEFF${JSON.stringify(settings, null, 2)}\n`);
    const restored = run(args, project, env);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(restored.stdout).toContain("added the AI-DLC command allow entries that were missing from .claude/settings.json");
    const after = readFileSync(settingsPath, "utf-8");
    expect(after.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(after.slice(1)).permissions.deny).toEqual(["Bash(rm -rf:*)"]);
    expect(JSON.parse(after.slice(1)).permissions.allow).toEqual(JSON.parse(saved[0].slice(1)).permissions.allow);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an opencode.json saved with a byte order mark refreshes as the person saved it", () => {
    const project = install("opencode");
    const path = join(project, "opencode.json");
    writeFileSync(path, `\uFEFF${readFileSync(path, "utf-8")}`);
    const saved = readFileSync(path, "utf-8");
    const result = run([
      "config", "--project-dir", project, "--from", join(DIST_RELEASE, "opencode"), "--harness", "opencode", "--yes",
    ], project, runtimeEnv());
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(path, "utf-8")).toBe(saved);

    // Straight after the mark, a release that ships a different opencode.json
    // takes the mark along.
    const fresh = install("opencode");
    const freshPath = join(fresh, "opencode.json");
    writeFileSync(freshPath, `\uFEFF${readFileSync(freshPath, "utf-8")}`);
    const source = temp("aidlc-t294-opencode-bom-source-");
    cpSync(join(DIST_RELEASE, "opencode"), source, { recursive: true });
    const shipped = JSON.parse(readFileSync(join(source, "opencode.json"), "utf-8"));
    writeFileSync(join(source, "opencode.json"), `${JSON.stringify({ ...shipped, share: "disabled" }, null, 2)}\n`);
    const upgraded = run([
      "config", "--project-dir", fresh, "--from", source, "--harness", "opencode", "--yes",
    ], fresh, runtimeEnv());
    expect(upgraded.status, upgraded.stdout + upgraded.stderr).toBe(0);
    expect(readFileSync(freshPath, "utf-8")).toBe(`\uFEFF${readFileSync(join(source, "opencode.json"), "utf-8")}`);
    // Their own edit, mark or not, is still theirs: kept, with the mark.
    writeFileSync(freshPath, `\uFEFF${JSON.stringify({ ...shipped, theme: "mine" }, null, 2)}\n`);
    const edited = run([
      "config", "--project-dir", fresh, "--from", join(DIST_RELEASE, "opencode"), "--harness", "opencode", "--yes",
    ], fresh, runtimeEnv());
    expect(edited.status, edited.stdout + edited.stderr).toBe(0);
    const kept = readFileSync(freshPath, "utf-8");
    expect(kept.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(kept.slice(1)).theme).toBe("mine");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Claude refresh preserves a wired project hook whose filename starts with aidlc-", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const projectHook = {
      matcher: "Bash",
      hooks: [{
        type: "command",
        command: 'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-custom-policy.ts"',
      }],
    };
    const projectStatusLine = {
      type: "command",
      command: 'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/aidlc-custom-status.ts"',
    };
    settings.hooks.PreToolUse.push(projectHook);
    settings.statusLine = projectStatusLine;
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    writeFileSync(
      join(project, ".claude", "hooks", "aidlc-custom-policy.ts"),
      "// project-owned policy hook\n",
    );

    const refreshed = run([
      "config", "--project-dir", project,
      "--from", join(DIST_RELEASE, "claude"), "--harness", "claude", "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain("restored the AI-DLC hook registrations");
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(after.hooks.PreToolUse).toContainEqual(projectHook);
    expect(after.statusLine).toEqual(projectStatusLine);
  }, 60_000);

  test("refresh merges changed shipped Claude entries while preserving user settings", () => {
    const env = runtimeEnv();
    const source = temp("aidlc-t294-claude-entries-source-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    const sourceSettingsPath = join(source, ".claude", "settings.json");
    const release = JSON.parse(readFileSync(sourceSettingsPath, "utf-8"));
    release.permissions.allow.push("Bash(team-tool:*)");
    const extraStopHook = {
      matcher: "",
      hooks: [{ type: "command", command: "aidlc engine hook validate-state" }],
    };
    release.hooks.Stop.push(extraStopHook);
    writeFileSync(sourceSettingsPath, `${JSON.stringify(release, null, 2)}\n`);

    const pristine = install("claude");
    const pristineRefresh = run([
      "config",
      "--project-dir",
      pristine,
      "--from",
      source,
      "--harness",
      "claude",
      "--yes",
    ], pristine, env);
    expect(pristineRefresh.status, pristineRefresh.stdout + pristineRefresh.stderr).toBe(0);
    const pristineSettings = JSON.parse(
      readFileSync(join(pristine, ".claude", "settings.json"), "utf-8"),
    );
    expect(pristineSettings.permissions).toEqual(release.permissions);
    expect(pristineSettings.hooks).toEqual(release.hooks);

    const project = install("claude");
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    settings.permissions.deny = ["Bash(team-command:*)"];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const args = [
      "config",
      "--project-dir",
      project,
      "--from",
      source,
      "--harness",
      "claude",
      "--yes",
    ];
    const dryRun = run([...args, "--dry-run"], project, env);
    expect(dryRun.status, dryRun.stdout + dryRun.stderr).toBe(0);
    expect(dryRun.stdout).not.toContain("Note: restored the AI-DLC hook registrations");
    expect(dryRun.stdout).toContain("Note: added the AI-DLC command allow entries that were missing");
    expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual(settings);
    const dryJson = run([...args, "--dry-run", "--json"], project, env);
    expect(dryJson.status, dryJson.stdout + dryJson.stderr).toBe(0);
    expect(JSON.parse(dryJson.stdout).data.notes).toEqual(expect.arrayContaining([
      "added the AI-DLC command allow entries that were missing from .claude/settings.json; your other permissions were kept.",
    ]));
    expect(JSON.parse(dryJson.stdout).data.notes).not.toContain(
      "restored the AI-DLC hook registrations in .claude/settings.json (they had been changed); your own hook entries were kept.",
    );
    expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual(settings);

    const refreshed = run(args, project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain("Note: restored the AI-DLC hook registrations");
    expect(refreshed.stdout).toContain("Note: added the AI-DLC command allow entries that were missing");
    const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(after.permissions.allow).toEqual(release.permissions.allow);
    expect(after.permissions.deny).toEqual(settings.permissions.deny);
    expect(after.hooks).toEqual(release.hooks);
    const baseline = JSON.parse(readFileSync(
      join(project, ".claude", "tools", "data", "aidlc-manifest.json"),
      "utf-8",
    ));
    expect(baseline.entries[".claude/settings.json"]).toEqual(expect.objectContaining({
      companyAnnouncements: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      permissions: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      hooks: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      hooksAidlc: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    }));
    for (const target of [
      "continue-workflow",
      "deliver-stage-rules",
      "guard-tool-call",
    ]) {
      expect(baseline.entries[".claude/settings.json"][
        `hooksAidlc:${target}`
      ]).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  }, 120_000);

  test("refresh keeps a person's Codex value and says so once the release ships another", () => {
    const env = runtimeEnv();
    const project = install("codex", codexTuiRelease());
    const configPath = join(project, ".codex", "config.toml");
    const userStatus = ["git-branch", "context-used"];
    const edited = readFileSync(configPath, "utf-8").replace(
      /^status_line\s*=.*$/m,
      `status_line = ${JSON.stringify(userStatus)}`,
    );
    writeFileSync(configPath, edited);
    const ordinary = run([
      "config",
      "--project-dir",
      project,
      "--from",
      codexTuiRelease(),
      "--harness",
      "codex",
      "--yes",
    ], project, env);
    expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
    expect(ordinary.stdout).not.toContain("Note:");
    expect(readFileSync(configPath, "utf-8")).toBe(edited);

    const source = temp("aidlc-t294-codex-entries-source-");
    cpSync(codexTuiRelease(), source, { recursive: true });
    const sourceConfigPath = join(source, ".codex", "config.toml");
    const releaseStatus = ["model-with-reasoning", "context-used"];
    writeFileSync(sourceConfigPath, readFileSync(sourceConfigPath, "utf-8").replace(
      /^status_line\s*=.*$/m,
      `status_line = ${JSON.stringify(releaseStatus)}`,
    ));
    const fromSource = (dir: string, extra: string[] = []) => run([
      "config",
      "--project-dir",
      dir,
      "--from",
      source,
      "--harness",
      "codex",
      ...extra,
      "--yes",
    ], dir, env);
    const kept = "Note: kept your tui.status_line in .codex/config.toml; this release ships a different value. Delete the key and refresh to take it.";
    const refreshed = fromSource(project);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain(kept);
    expect(readFileSync(configPath, "utf-8")).toBe(edited);
    // Once said, the same release keeps the choice silently; --force keeps it too.
    for (const extra of [[], ["--force"]]) {
      const again = fromSource(project, extra);
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(again.stdout).not.toContain("Note:");
      expect(readFileSync(configPath, "utf-8")).toBe(edited);
    }
    // Deleting the key takes the shipped value.
    writeFileSync(configPath, edited.replace(/^status_line\s*=.*\n/m, ""));
    const taken = fromSource(project);
    expect(taken.status, taken.stdout + taken.stderr).toBe(0);
    expect(parseToml(readFileSync(configPath, "utf-8")).tui)
      .toEqual({ status_line: releaseStatus });

    const pristine = install("codex", codexTuiRelease());
    const pristineRefresh = fromSource(pristine);
    expect(pristineRefresh.status, pristineRefresh.stdout + pristineRefresh.stderr).toBe(0);
    expect(pristineRefresh.stdout).not.toContain("Note:");
    expect(parseToml(readFileSync(join(pristine, ".codex", "config.toml"), "utf-8")).tui)
      .toEqual({ status_line: releaseStatus });
    const baseline = JSON.parse(readFileSync(
      join(project, ".codex", "tools", "data", "aidlc-manifest.json"),
      "utf-8",
    ));
    const hash = expect.stringMatching(/^sha256:[0-9a-f]{64}$/);
    expect(baseline.entries[".codex/config.toml"]).toEqual({
      agents: hash,
      developer_instructions: hash,
      features: hash,
      sandbox_mode: hash,
      sandbox_workspace_write: hash,
      shell_environment_policy: hash,
      suppress_unstable_features_warning: hash,
      tool_output_token_limit: hash,
      tools: hash,
      tui: hash,
      'value:["developer_instructions"]': hash,
      'value:["sandbox_mode"]': hash,
      'value:["suppress_unstable_features_warning"]': hash,
      'value:["tool_output_token_limit"]': hash,
      'value:["sandbox_workspace_write","network_access"]': hash,
      'value:["shell_environment_policy","set","AIDLC_RULES_DIR"]': hash,
      'value:["agents","max_depth"]': hash,
      'value:["tools","experimental_request_user_input","enabled"]': hash,
      'value:["features","default_mode_request_user_input"]': hash,
      'value:["tui","status_line"]': hash,
    });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("record-only answers never adopt local drift into the ownership baseline", () => {
    const env = runtimeEnv();
    for (const [harness, harnessDir] of [["claude", ".claude"], ["opencode", ".aidlc"]]) {
      for (const modified of [true, false]) {
        const project = install(harness);
        const manifestPath = join(project, harnessDir, "tools", "data", "aidlc-manifest.json");
        const before = JSON.parse(readFileSync(manifestPath, "utf-8"));
        const rel = harness === "claude" ? ".claude/hooks/aidlc-session-end.ts" : "opencode.json";
        const path = join(project, rel);
        const userHook = ".claude/hooks/aidlc-team.ts";
        if (modified) {
          if (harness === "claude") {
            writeFileSync(path, `${readFileSync(path, "utf-8")}\n// local hook edit\n`);
            writeFileSync(join(project, userHook), "// user-owned hook\n");
          } else {
            const settings = JSON.parse(readFileSync(path, "utf-8"));
            settings.mcp = {
              ...settings.mcp,
              "team-service": { type: "local", command: ["team-tool"] },
            };
            writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
          }
        }
        const current = readFileSync(path, "utf-8");
        const answer = run([
          "config",
          "providers",
          "--provider",
          harness === "claude" ? "current" : "amazon-bedrock",
          ...(harness === "opencode" ? ["--region", "eu-west-1", "--opencode-default", "yes"] : []),
          "--yes",
        ], project, env);
        expect(answer.status, answer.stdout + answer.stderr).toBe(0);
        const after = JSON.parse(readFileSync(manifestPath, "utf-8"));
        expect(after.entries).toEqual(before.entries);
        if (harness === "claude") {
          expect(readFileSync(path, "utf-8")).toBe(current);
          expect(after.files[rel]).toBe(before.files[rel]);
          expect(after.files[userHook]).toBeUndefined();
          expect(after.rootContributions).toEqual(before.rootContributions);
        } else {
          const settings = JSON.parse(readFileSync(path, "utf-8"));
          expect(settings.mcp).toEqual(JSON.parse(current).mcp);
          expect(settings.provider["amazon-bedrock"].options.region).toBe("eu-west-1");
          // The team's own MCP server is never recorded as AI-DLC's; the
          // provider region AI-DLC wrote is.
          const entries = after.rootContributions[rel].entries as Record<string, string>;
          expect(Object.keys(entries).some((id) => id.includes('"mcp"'))).toBe(false);
          expect(entries).toMatchObject(before.rootContributions[rel].entries);
          expect(entries[JSON.stringify({ path: ["provider", "amazon-bedrock", "options", "region"] })]).toBeDefined();
        }
        const refresh = run([
          "config",
          "--from",
          join(DIST_RELEASE, harness),
          "--harness",
          typedHarnessName(harness),
          "--yes",
        ], project, env);
        // A Claude hook edit is a conflict; the team's opencode.json entries are theirs to keep.
        expect(refresh.status, refresh.stdout + refresh.stderr).toBe(modified && harness === "claude" ? 4 : 0);
        if (modified && harness === "claude") {
          expect(refresh.stdout).toContain(rel);
          expect(refresh.stdout).toContain("locally modified or unowned");
        } else if (modified) {
          expect(JSON.parse(readFileSync(path, "utf-8")).mcp["team-service"]).toEqual({ type: "local", command: ["team-tool"] });
        }
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("record-only answers establish ownership for manifest-less copy-channel projections", () => {
    for (const [harness, harnessDir] of [["claude", ".claude"], ["opencode", ".aidlc"]]) {
      for (const env of [runtimeEnv(), runtimeEnv({ AIDLC_RUNTIME_ROOT: "" })]) {
        const project = temp(`aidlc-t294-copy-baseline-${harness}-`);
        mkdirSync(join(project, ".git"), { recursive: true });
        cpSync(join(DIST, harness), project, { recursive: true });
        const manifestPath = join(project, harnessDir, "tools", "data", "aidlc-manifest.json");
        expect(existsSync(manifestPath)).toBe(false);

        const recorded = run([
          "config",
          "providers",
          "--project-dir",
          project,
          "--provider",
          "current",
          "--yes",
        ], project, env);
        expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);

        const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
        expect(Object.keys(manifest.files).length).toBeGreaterThan(0);
        if (harness === "opencode") {
          expect(manifest.rootContributions["opencode.json"]).toBeDefined();
        }

        const refreshed = run([
          "config",
          "--project-dir",
          project,
          "--from",
          join(DIST_RELEASE, harness),
          "--harness",
          typedHarnessName(harness),
          "--yes",
        ], project, env);
        expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
        expect(refreshed.stdout).not.toContain("locally modified or unowned");
        expect(refreshed.stdout).not.toContain("unowned whole file");
        rmSync(project, { recursive: true, force: true });
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider answers preserve project fields and the project's Codex values", () => {
    const env = runtimeEnv();
    const opencode = install("opencode");
    const opencodePath = join(opencode, "opencode.json");
    const opencodeSettings = JSON.parse(readFileSync(opencodePath, "utf-8"));
    opencodeSettings.mcp = {
      ...opencodeSettings.mcp,
      "team-service": { type: "local", command: ["team-tool"] },
    };
    writeFileSync(opencodePath, `${JSON.stringify(opencodeSettings, null, 2)}\n`);
    const opencodeAnswer = run([
      "config",
      "providers",
      "--project-dir",
      opencode,
      "--provider",
      "amazon-bedrock",
      "--region",
      "eu-west-1",
      "--opencode-default",
      "yes",
      "--yes",
    ], opencode, env);
    expect(opencodeAnswer.status, opencodeAnswer.stdout + opencodeAnswer.stderr).toBe(0);
    const opencodeAfter = JSON.parse(readFileSync(opencodePath, "utf-8"));
    expect(opencodeAfter.mcp).toEqual(opencodeSettings.mcp);
    expect(opencodeAfter.provider["amazon-bedrock"].options.region).toBe("eu-west-1");

    const codex = install("codex", codexTuiRelease());
    const codexPath = join(codex, ".codex", "config.toml");
    const userStatus = ["git-branch"];
    const edited = readFileSync(codexPath, "utf-8").replace(
      /^status_line\s*=.*$/m,
      `status_line = ${JSON.stringify(userStatus)}`,
    );
    const legacyBlock =
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
      `# unavailable there; the market-research stage degrades gracefully). For\n` +
      `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
      `# block.\n` +
      `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
      `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
      `[model_providers.amazon-bedrock.aws]\n` +
      `# Set to your AWS profile/region with Bedrock model access.\n` +
      `profile = "default"\nregion = "us-east-1"\n\n`;
    const legacyEdited = withLegacyCodexProviderBlock(edited, legacyBlock);
    writeFileSync(codexPath, legacyEdited);
    const codexAnswer = run([
      "config",
      "providers",
      "--project-dir",
      codex,
      "--provider",
      "current",
      "--yes",
    ], codex, env);
    expect(codexAnswer.status, codexAnswer.stdout + codexAnswer.stderr).toBe(0);
    const codexAfter = readFileSync(codexPath, "utf-8");
    // The answer removes only the attributable legacy block.
    expect(codexAfter).not.toContain("[model_providers.amazon-bedrock.aws]");
    expect(codexAfter.replace(/\n{2,}/g, "\n")).toBe(edited.replace(/\n{2,}/g, "\n"));
    expect(parseToml(codexAfter).tui).toEqual({ status_line: userStatus });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("opting out of a recorded Bedrock answer removes shipped Claude aliases and keeps customized ones", () => {
    const env = runtimeEnv();
    for (const opusModel of [
      "my-custom-opus",
      "global.anthropic.claude-opus-4-8[1m]",
    ]) {
      const project = install("claude");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "us-east-1",
        "--yes",
      ], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const settingsPath = join(project, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const scope = settings.env.AWS_AIDLC_DEFAULT_SCOPE;
      Object.assign(settings.env, {
        ANTHROPIC_DEFAULT_FABLE_MODEL:
          "global.anthropic.claude-fable-5[1m]",
        ANTHROPIC_DEFAULT_OPUS_MODEL: opusModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL:
          "global.anthropic.claude-sonnet-4-6[1m]",
        ANTHROPIC_DEFAULT_HAIKU_MODEL:
          "global.anthropic.claude-haiku-4-5-20251001-v1:0",
      });
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const changed = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "current",
        "--yes",
      ], project, env);
      expect(changed.status, changed.stdout + changed.stderr).toBe(0);
      const after = JSON.parse(readFileSync(settingsPath, "utf-8")).env;
      for (const key of [
        "CLAUDE_CODE_USE_BEDROCK",
        "AWS_REGION",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      ]) {
        expect(after[key], key).toBeUndefined();
      }
      expect(after.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(
        opusModel === "my-custom-opus" ? opusModel : undefined,
      );
      expect(after.AWS_AIDLC_DEFAULT_SCOPE).toBe(scope);
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, env);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(check.stdout).toContain("clean for claude");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider changes and ordinary refresh preserve a directly customized Claude default scope", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    settings.env.AWS_AIDLC_DEFAULT_SCOPE = "feature";
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const provider = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(provider.status, provider.stdout + provider.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).env.AWS_AIDLC_DEFAULT_SCOPE)
      .toBe("feature");

    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--yes",
    ], project, env);
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).env.AWS_AIDLC_DEFAULT_SCOPE)
      .toBe("feature");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("reset removes the OpenCode provider block AI-DLC wrote and keeps a user-authored one", () => {
    const env = runtimeEnv();
    for (const customized of [false, true]) {
      const project = install("opencode");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "us-east-1",
        "--opencode-default",
        "yes",
        "--yes",
      ], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const path = join(project, "opencode.json");
      const config = JSON.parse(readFileSync(path, "utf-8"));
      expect(config.provider["amazon-bedrock"].options.region).toBe("us-east-1");
      if (customized) {
        config.provider["amazon-bedrock"].options.region = "eu-west-1";
        writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
      }
      const reset = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--reset",
        "--yes",
      ], project, env);
      expect(reset.status, reset.stdout + reset.stderr).toBe(0);
      const after = JSON.parse(readFileSync(path, "utf-8"));
      if (customized) {
        expect(after.provider).toEqual(config.provider);
      } else {
        expect(after.provider).toBeUndefined();
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("reset and keep-current remove only the OpenCode provider options AI-DLC wrote", () => {
    const env = runtimeEnv();
    const models = { "anthropic.claude-sonnet-4-6": { name: "Sonnet" } };
    for (const flags of [["--reset"], ["--provider", "current"]]) {
      const project = install("opencode");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "us-east-1",
        "--opencode-default",
        "yes",
        "--yes",
      ], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const path = join(project, "opencode.json");
      const config = JSON.parse(readFileSync(path, "utf-8"));
      config.provider["amazon-bedrock"].options.maxRetries = 3;
      config.provider["amazon-bedrock"].models = models;
      writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);

      const refreshed = run([
        "config",
        "--project-dir",
        project,
        "--yes",
      ], project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf-8")).provider["amazon-bedrock"])
        .toEqual({ models, options: { region: "us-east-1", maxRetries: 3 } });

      const cleared = run([
        "config",
        "providers",
        "--project-dir",
        project,
        ...flags,
        "--yes",
      ], project, env);
      expect(cleared.status, cleared.stdout + cleared.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf-8")).provider["amazon-bedrock"])
        .toEqual({ models, options: { maxRetries: 3 } });
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("OpenCode other treats retained user Bedrock providers as intentional warnings", () => {
    const env = runtimeEnv();

    const userProject = install("opencode");
    const userPath = join(userProject, "opencode.json");
    const userConfig = JSON.parse(readFileSync(userPath, "utf-8"));
    userConfig.provider = {
      "team-provider": { npm: "@example/provider" },
      "amazon-bedrock": {
        models: { "team-model": { name: "Team model" } },
        options: { region: "eu-west-1", maxRetries: 3 },
      },
    };
    writeFileSync(userPath, `${JSON.stringify(userConfig, null, 2)}\n`);
    const recordedOther = run([
      "config",
      "providers",
      "--project-dir",
      userProject,
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ], userProject, env);
    expect(recordedOther.status, recordedOther.stdout + recordedOther.stderr).toBe(0);
    const userCheck = run([
      "config",
      "providers",
      "--project-dir",
      userProject,
      "--check",
    ], userProject, env);
    expect(userCheck.status, userCheck.stdout + userCheck.stderr).toBe(0);
    expect(userCheck.stdout).toContain("provider-opencode-project-override");
    expect(userCheck.stdout).toContain("warning(s)");

    const transitioned = install("opencode");
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      transitioned,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--opencode-default",
      "yes",
      "--yes",
    ], transitioned, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const transitionedPath = join(transitioned, "opencode.json");
    const transitionedConfig = JSON.parse(readFileSync(transitionedPath, "utf-8"));
    transitionedConfig.provider["amazon-bedrock"].models = {
      "team-model": { name: "Team model" },
    };
    transitionedConfig.provider["amazon-bedrock"].options.maxRetries = 3;
    writeFileSync(
      transitionedPath,
      `${JSON.stringify(transitionedConfig, null, 2)}\n`,
    );
    const changed = run([
      "config",
      "providers",
      "--project-dir",
      transitioned,
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ], transitioned, env);
    expect(changed.status, changed.stdout + changed.stderr).toBe(0);
    const transitionedCheck = run([
      "config",
      "providers",
      "--project-dir",
      transitioned,
      "--check",
    ], transitioned, env);
    expect(transitionedCheck.status, transitionedCheck.stdout + transitionedCheck.stderr)
      .toBe(0);
    expect(transitionedCheck.stdout).toContain("provider-opencode-project-override");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("keep-current preserves a customized legacy Codex Bedrock table and removes a record-written one", () => {
    const legacyBlock =
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
      `# unavailable there; the market-research stage degrades gracefully). For\n` +
      `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
      `# block.\n` +
      `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
      `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
      `[model_providers.amazon-bedrock.aws]\n` +
      `# Set to your AWS profile/region with Bedrock model access.\n` +
      `profile = "team"\nregion = "eu-west-1"\n\n`;
    for (const env of [runtimeEnv(), runtimeEnv({ AIDLC_RUNTIME_ROOT: "" })]) {
      const project = install("codex");
      const configPath = join(project, ".codex", "config.toml");
      const customized = withLegacyCodexProviderBlock(
        readFileSync(configPath, "utf-8"),
        legacyBlock,
      );
      writeFileSync(configPath, customized);
      const changed = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "current",
        "--yes",
      ], project, env);
      expect(changed.status, changed.stdout + changed.stderr).toBe(0);
      expect(changed.stdout).not.toContain("project overrides removed");
      expect(readFileSync(configPath, "utf-8")).toBe(customized);
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, env);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(check.stdout).toContain("1 warning(s)");
      expect(check.stdout).toContain("provider-codex-project-override");
    }

    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const shipped = readFileSync(configPath, "utf-8");
    writeFileSync(
      configPath,
      withLegacyCodexProviderBlock(shipped, legacyBlock),
    );
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "eu-west-1",
      "--profile",
      "team",
      "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const changed = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(changed.status, changed.stdout + changed.stderr).toBe(0);
    expect(readFileSync(configPath, "utf-8")).toBe(shipped);
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("clean for codex");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("keep-current removes the documented commented-out legacy Codex block", () => {
    const env = runtimeEnv();
    for (const effort of ["high", "medium"]) {
      const project = install("codex");
      const configPath = join(project, ".codex", "config.toml");
      const shipped = readFileSync(configPath, "utf-8");
      const legacyBlock =
        `# Model: these session defaults are what judgment-tier agent roles inherit\n` +
        `# (their TOMLs omit model/model_reasoning_effort by design - see the tier\n` +
        `# projection); balanced roles pin gpt-5.6-terra/medium, while templated roles inherit.\n` +
        `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
        `# unavailable there; the market-research stage degrades gracefully). For\n` +
        `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
        `# block.\n` +
        `model = "openai.gpt-5.5"\n# model_provider = "amazon-bedrock"\n` +
        `model_context_window = 1000000\nmodel_reasoning_effort = "${effort}"\n\n` +
        `# [model_providers.amazon-bedrock.aws]\n` +
        `# # Set to your AWS profile/region with Bedrock model access.\n` +
        `# profile = "default"\n# region = "us-east-1"\n\n`;
      const legacy = withLegacyCodexProviderBlock(shipped, legacyBlock);
      writeFileSync(configPath, legacy);
      const changed = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "current",
        "--yes",
      ], project, env);
      expect(changed.status, changed.stdout + changed.stderr).toBe(0);
      expect(readFileSync(configPath, "utf-8")).toBe(effort === "high" ? shipped : legacy);
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, env);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      if (effort === "high") {
        expect(check.stdout).toContain("clean for codex");
        expect(check.stdout).not.toContain("provider-codex-project-override");
      } else {
        expect(check.stdout).toContain("warning");
        expect(check.stdout).toContain("provider-codex-project-override");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("keep-current preserves a legacy Codex table that carries a user key after a blank line", () => {
    const legacyBlock =
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
      `# unavailable there; the market-research stage degrades gracefully). For\n` +
      `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
      `# block.\n` +
      `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
      `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
      `[model_providers.amazon-bedrock.aws]\n` +
      `profile = "default"\nregion = "us-east-1"\n\ncustom = "keep"\n\n`;
    for (const env of [runtimeEnv(), runtimeEnv({ AIDLC_RUNTIME_ROOT: "" })]) {
      const project = install("codex");
      const configPath = join(project, ".codex", "config.toml");
      const customized = withLegacyCodexProviderBlock(
        readFileSync(configPath, "utf-8"),
        legacyBlock,
      );
      writeFileSync(configPath, customized);
      const changed = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "current",
        "--yes",
      ], project, env);
      expect(changed.status, changed.stdout + changed.stderr).toBe(0);
      const after = readFileSync(configPath, "utf-8");
      expect(after).toContain('custom = "keep"');
      expect(after).toContain("[model_providers.amazon-bedrock.aws]");
      expect(after).toContain('model_provider = "amazon-bedrock"');
      expect(after).toBe(customized);
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, env);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(check.stdout).toContain("provider-codex-project-override");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("reset removes the exact legacy Codex Bedrock block", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configPath = join(project, ".codex", "config.toml");
    const shipped = readFileSync(configPath, "utf-8");
    const legacyBlock =
      `# Model: these session defaults are what judgment-tier agent roles inherit\n` +
        `# (their TOMLs omit model/model_reasoning_effort by design - see the tier\n` +
        `# projection); balanced roles pin gpt-5.6-terra/medium, while templated roles inherit.\n` +
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
        `# unavailable there; the market-research stage degrades gracefully). For\n` +
        `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
        `# block.\n` +
        `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
        `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
        `[model_providers.amazon-bedrock.aws]\nprofile = "default"\nregion = "us-east-1"\n\n`;
    writeFileSync(
      configPath,
      withLegacyCodexProviderBlock(shipped, legacyBlock),
    );
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const reset = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--reset",
      "--yes",
    ], project, env);
    expect(reset.status, reset.stdout + reset.stderr).toBe(0);
    const after = readFileSync(configPath, "utf-8");
    expect(after).not.toContain('model_provider = "amazon-bedrock"');
    expect(after).not.toContain('model = "openai.gpt-5.5"');
    expect(after).not.toContain("[model_providers.amazon-bedrock.aws]");
    expect(after).toBe(shipped);
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("no recorded answer");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("check warns and show stops calling a partially edited legacy Codex block provider-neutral", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const path = join(project, ".codex", "config.toml");
    const legacyBlock =
      `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
        `# unavailable there; the market-research stage degrades gracefully). For\n` +
        `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
        `# block.\n` +
        `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
        `model_context_window = 1000000\nmodel_reasoning_effort = "medium"\n\n` +
        `[model_providers.amazon-bedrock.aws]\nprofile = "default"\nregion = "us-east-1"\n\n`;
    writeFileSync(
      path,
      withLegacyCodexProviderBlock(readFileSync(path, "utf-8"), legacyBlock),
    );
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const changed = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(changed.status, changed.stdout + changed.stderr).toBe(0);
    expect(readFileSync(path, "utf-8")).toContain('model_provider = "amazon-bedrock"');
    expect(readFileSync(path, "utf-8")).toContain('model_reasoning_effort = "medium"');
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("1 warning(s)");
    expect(check.stdout).toContain("provider-codex-project-override");
    const show = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--show",
    ], project, env);
    expect(show.status, show.stdout + show.stderr).toBe(0);
    expect(show.stdout).toContain("Codex project configuration");
    expect(show.stdout).not.toContain("provider-neutral");
    const record = normalizeProvidersRecord({
      schemaVersion: 1,
      provider: "current",
    });
    expect(providerIssues(project, ".codex", "codex", record)
      .map(({ id, severity }) => ({ id, severity }))).toEqual([
      { id: "provider-codex-project-override", severity: "warn" },
    ]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("copy-channel provider transitions remove the recorded Claude Bedrock values", () => {
    for (const transition of [
      ["--provider", "current"],
      ["--provider", "other", "--acknowledge"],
      ["--reset"],
    ]) {
      const project = install("claude");
      const configured = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "eu-west-1",
        "--profile",
        "team",
        "--yes",
      ], project, runtimeEnv());
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const copyEnv = {
        AIDLC_RUNTIME_ROOT: "",
        AWS_ACCESS_KEY_ID: "test-access",
        AWS_SECRET_ACCESS_KEY: "test-secret",
      };
      const changed = run([
        "config",
        "providers",
        "--project-dir",
        project,
        ...transition,
        "--yes",
      ], project, copyEnv);
      expect(changed.status, changed.stdout + changed.stderr).toBe(0);
      const settings = JSON.parse(readFileSync(
        join(project, ".claude", "settings.json"),
        "utf-8",
      ));
      expect(settings.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(settings.env.AWS_REGION).toBeUndefined();
      expect(settings.env.AWS_PROFILE).toBeUndefined();
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, copyEnv);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(check.stdout).not.toContain("provider-claude-project-override");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("refresh reports removal of unrecorded legacy Bedrock defaults", () => {
    const env = runtimeEnv();
    for (const [harness, harnessDir, configName] of [
      ["claude", ".claude", "settings.json"],
      ["codex", ".codex", "config.toml"],
    ]) {
      const project = install(harness);
      const dataPath = join(project, harnessDir, "tools", "data", "harness.json");
      const data = JSON.parse(readFileSync(dataPath, "utf-8"));
      delete data.providers;
      writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
      const configPath = join(project, harnessDir, configName);
      if (harness === "claude") {
        const settings = JSON.parse(readFileSync(configPath, "utf-8"));
        Object.assign(settings.env, {
          CLAUDE_CODE_USE_BEDROCK: "1",
          AWS_REGION: "us-east-1",
          ANTHROPIC_DEFAULT_FABLE_MODEL:
            "global.anthropic.claude-fable-5[1m]",
          ANTHROPIC_DEFAULT_OPUS_MODEL:
            "global.anthropic.claude-opus-4-8[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL:
            "global.anthropic.claude-sonnet-4-6[1m]",
          ANTHROPIC_DEFAULT_HAIKU_MODEL:
            "global.anthropic.claude-haiku-4-5-20251001-v1:0",
        });
        writeFileSync(configPath, `${JSON.stringify(settings, null, 2)}\n`);
      } else {
        const legacyBlock =
          `# Model: these session defaults are what judgment-tier agent roles inherit\n` +
          `# (their TOMLs omit model/model_reasoning_effort by design - see the tier\n` +
          `# projection); balanced roles pin gpt-5.6-terra/medium, while templated roles inherit.\n` +
          `# D-9: Amazon Bedrock is the shipped default provider (web_search is\n` +
          `# unavailable there; the market-research stage degrades gracefully). For\n` +
          `# OpenAI-auth setups, comment out model_provider and the [model_providers]\n` +
          `# block.\n` +
          `model = "openai.gpt-5.5"\nmodel_provider = "amazon-bedrock"\n` +
          `model_context_window = 1000000\nmodel_reasoning_effort = "high"\n\n` +
          `[model_providers.amazon-bedrock.aws]\n` +
          `profile = "default"\nregion = "us-east-1"\n\n`;
        writeFileSync(
          configPath,
          withLegacyCodexProviderBlock(
            readFileSync(configPath, "utf-8"),
            legacyBlock,
          ),
        );
      }

      const args = [
        "config",
        "--project-dir",
        project,
        "--from",
        join(DIST_RELEASE, harness),
        "--harness",
        typedHarnessName(harness),
        "--yes",
      ];
      const preview = run([...args, "--dry-run", "--json"], project, env);
      expect(preview.status, preview.stdout + preview.stderr).toBe(0);
      const note = JSON.parse(preview.stdout).data.notes.join("\n");
      expect(note).toContain(`${harnessDir}/${configName}`);
      expect(note).toContain(
        "config providers --provider amazon-bedrock --region us-east-1 --yes",
      );

      const refreshed = run(args, project, env);
      expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
      expect(refreshed.stdout).toContain(`Note: Removed legacy AI-DLC Bedrock defaults from ${harnessDir}/${configName}`);
      expect(refreshed.stdout).toContain(
        "config providers --provider amazon-bedrock --region us-east-1 --yes",
      );
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("legacy Claude cleanup preserves a user-authored AWS profile", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    Object.assign(settings.env, {
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      AWS_PROFILE: "team-profile",
      ANTHROPIC_DEFAULT_FABLE_MODEL:
        "global.anthropic.claude-fable-5[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL:
        "global.anthropic.claude-opus-4-8[1m]",
      ANTHROPIC_DEFAULT_SONNET_MODEL:
        "global.anthropic.claude-sonnet-4-6[1m]",
      ANTHROPIC_DEFAULT_HAIKU_MODEL:
        "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const result = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const after = JSON.parse(readFileSync(settingsPath, "utf-8")).env;
    expect(after.AWS_PROFILE).toBe("team-profile");
    expect(after.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(after.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("current preserves a manually configured OpenCode Bedrock provider", () => {
    const project = install("opencode");
    const env = runtimeEnv();
    const path = join(project, "opencode.json");
    const config = JSON.parse(readFileSync(path, "utf-8"));
    config.provider = {
      "amazon-bedrock": {
        options: {
          region: "eu-west-1",
          profile: "team-profile",
        },
      },
    };
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
    const result = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf-8")).provider)
      .toEqual(config.provider);
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("changing a Bedrock region or profile resets provider attestations", () => {
    const project = install("codex");
    const env = runtimeEnv();
    const configure = (...args: string[]) => run([
      "config",
      "providers",
      "--project-dir",
      project,
      ...args,
      "--yes",
    ], project, env);
    const complete = configure(
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--profile",
      "dev",
      "--acknowledge",
      "--mark-done",
      "bedrock-model-access",
    );
    expect(complete.status, complete.stdout + complete.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".codex")).providers)
      .toEqual(expect.objectContaining({
        acknowledged: true,
        pendingActions: [
          { id: "bedrock-model-access", status: "done" },
          { id: "codex-provider-configuration", status: "done" },
        ],
      }));

    const changedRegion = configure("--region", "eu-west-1");
    expect(
      changedRegion.status,
      changedRegion.stdout + changedRegion.stderr,
    ).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".codex")).providers)
      .toEqual(expect.objectContaining({
        region: "eu-west-1",
        pendingActions: [
          { id: "bedrock-model-access", status: "pending" },
          { id: "codex-provider-configuration", status: "pending" },
        ],
      }));
    expect(readConfigDiagnosticRecords(join(project, ".codex")).providers
      ?.acknowledged).toBeUndefined();

    expect(configure(
      "--acknowledge",
      "--mark-done",
      "bedrock-model-access",
    ).status).toBe(0);
    const changedProfile = configure("--profile", "team-profile");
    expect(
      changedProfile.status,
      changedProfile.stdout + changedProfile.stderr,
    ).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".codex")).providers)
      .toEqual(expect.objectContaining({
        profile: "team-profile",
        pendingActions: [
          { id: "bedrock-model-access", status: "pending" },
          { id: "codex-provider-configuration", status: "pending" },
        ],
      }));
    expect(readConfigDiagnosticRecords(join(project, ".codex")).providers
      ?.acknowledged).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("reapplying an unchanged provider answer repairs stale project overrides", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const recorded = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);

    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    settings.env.CLAUDE_CODE_USE_BEDROCK = "1";
    settings.env.AWS_REGION = "us-east-1";
    settings.env.ANTHROPIC_DEFAULT_FABLE_MODEL =
      "global.anthropic.claude-fable-5[1m]";
    settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL =
      "global.anthropic.claude-opus-4-8[1m]";
    settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL =
      "global.anthropic.claude-sonnet-4-6[1m]";
    settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL =
      "global.anthropic.claude-haiku-4-5-20251001-v1:0";
    settings.env.MY_TEAM_SETTING = "preserved";
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(1);

    const repaired = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
    expect(repaired.stdout).not.toContain("configuration unchanged");
    const repairedSettings = readFileSync(settingsPath, "utf-8");
    expect(repairedSettings).not.toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(repairedSettings).not.toContain("ANTHROPIC_DEFAULT_OPUS_MODEL");
    expect(repairedSettings).toContain('"MY_TEAM_SETTING": "preserved"');
    expect(run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env).status).toBe(0);
    expect(readFileSync(settingsPath, "utf-8"))
      .toContain('"MY_TEAM_SETTING": "preserved"');
    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("check warns when a non-Bedrock record has a project Bedrock flag", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const recorded = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ], project, env);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    Object.assign(settings.env, {
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-west-1",
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const check = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--check",
    ], project, env);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("provider-claude-project-override");
    expect(check.stdout).toContain("warning");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("providers show renders blocking issues and their remediation", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const recorded = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--yes",
    ], project, env);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    Object.assign(settings.env, {
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "global.anthropic.claude-fable-5[1m]",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "global.anthropic.claude-opus-4-8[1m]",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6[1m]",
      ANTHROPIC_DEFAULT_HAIKU_MODEL:
        "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const show = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--show",
    ], project, env);
    expect(show.status, show.stdout + show.stderr).toBe(0);
    expect(show.stdout).toContain(
      "Unmet: provider-claude-project-override - Claude settings still carry the legacy AI-DLC Bedrock defaults",
    );
    expect(show.stdout).toContain(
      "fix: Run bun .claude/tools/aidlc.ts config providers again to reapply the recorded answer",
    );
    expect(show.stdout).toContain("Region: not managed by AI-DLC");
    expect(show.stdout).toContain("Profile: not managed by AI-DLC");
    expect(show.stdout).not.toContain("shipped fallback");
    expect(show.stdout).not.toContain("default credential chain");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider flags refuse builtin and harness-owned access without writing", () => {
    const env = runtimeEnv();
    for (const [harness, flags, message] of [
      [
        "claude",
        ["--provider", "builtin"],
        "--provider builtin is legacy-only; choose current, amazon-bedrock, or other",
      ],
      [
        "kiro",
        ["--provider", "amazon-bedrock", "--region", "us-west-2"],
        "kiro-v2 provides its own model access; there is no provider answer to record. Use --reset to clear a legacy record.",
      ],
    ] as const) {
      const project = install(harness);
      const snapshot = () => Object.fromEntries(Array.from(
        new Bun.Glob("**/*").scanSync({ cwd: project, dot: true, onlyFiles: true }),
        (file) => [file, readFileSync(join(project, file))],
      ));
      const before = snapshot();
      const result = run([
        "config", "providers", "--project-dir", project, ...flags, "--yes",
      ], project, env);
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(message);
      expect(snapshot()).toEqual(before);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a legacy Kiro record with pending actions reads as harness-managed everywhere", () => {
    const project = install("kiro-ide");
    const env = runtimeEnv();
    const record: ProvidersRecord = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-west-2",
      pendingActions: [
        { id: "bedrock-model-access", status: "pending" },
        { id: "kiro-ide-chat-model", status: "pending" },
      ],
    };
    const dataPath = join(project, ".kiro", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = record;
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    expect(readConfigDiagnosticRecords(join(project, ".kiro")).providers).toEqual(record);

    const args = ["config", "providers", "--project-dir", project];
    const show = run([...args, "--show"], project, env);
    expect(show.status, show.stdout + show.stderr).toBe(0);
    expect(show.stdout).toContain(
      "Model access: comes with Kiro; AI-DLC configures no model provider",
    );
    expect(show.stdout).toContain("Legacy provider answer present and ignored;");
    expect(show.stdout).toContain("config providers --reset");
    expect(show.stdout).not.toContain("Offline credentials:");
    expect(show.stdout).not.toContain("Pending:");

    const json = run([...args, "--show", "--json"], project, env);
    expect(json.status, json.stdout + json.stderr).toBe(0);
    const jsonData = JSON.parse(json.stdout).data;
    expect(jsonData).toEqual(expect.objectContaining({
      harnessManaged: true,
      pendingActions: [],
      issues: [],
    }));
    expect(jsonData.files).toEqual([
      expect.objectContaining({
        setting: "provider answers and pending actions",
      }),
    ]);
    expect(jsonData.files[0].file.endsWith(
      join(".kiro", "tools", "data", "harness.json"),
    )).toBe(true);
    const check = run([...args, "--check"], project, env);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain(
      "providers needs no answer for kiro; its model access is harness-managed",
    );
    expect(postApplyOutstandingActions(project, ".kiro", "kiro-ide", {
      skipSections: ["runtime", "trust"],
    }).filter((action) => action.section === "providers")).toEqual([]);
    expect(providerDoctorCheck(project, ".kiro")).toEqual(expect.objectContaining({
      pass: true,
      label: "Providers: harness-managed model access; no answer needed",
    }));

    const reset = run([...args, "--reset", "--yes"], project, env);
    expect(reset.status, reset.stdout + reset.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".kiro")).providers).toBeNull();

    // Kiro CLI, with every AWS credential source detectAwsCredentials reads
    // cleared (run() spreads process.env first, so each source is emptied
    // explicitly rather than deleted) and HOME pointed at an empty directory:
    // the legacy record raises no provider issue because ownership decides, not
    // a credential check; an unrelated refresh keeps the aws-mcp region the
    // project file carries even when the record says something else; and
    // --reset clears the record without touching the MCP bytes.
    const kiro = install("kiro");
    const kiroPath = join(kiro, ".kiro", "tools", "data", "harness.json");
    const kiroData = JSON.parse(readFileSync(kiroPath, "utf-8"));
    kiroData.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "eu-west-1",
      pendingActions: [{ id: "bedrock-model-access", status: "pending" }],
    };
    writeFileSync(kiroPath, `${JSON.stringify(kiroData, null, 2)}\n`);
    const mcpPath = join(kiro, ".kiro", "settings", "mcp.json");
    const projectMcp = withMcpRegion(readFileSync(mcpPath, "utf-8"), "ap-southeast-2");
    writeFileSync(mcpPath, projectMcp);
    const noCredentials = runtimeEnv({
      HOME: temp("aidlc-t294-no-aws-home-"),
      AWS_ACCESS_KEY_ID: "",
      AWS_SECRET_ACCESS_KEY: "",
      AWS_BEARER_TOKEN_BEDROCK: "",
      AWS_PROFILE: "",
      AWS_DEFAULT_PROFILE: "",
      AWS_WEB_IDENTITY_TOKEN_FILE: "",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
      AWS_ROLE_ARN: "",
      AWS_ROLE_SESSION_NAME: "",
    });
    const kiroShow = run(
      ["config", "providers", "--project-dir", kiro, "--show", "--json"],
      kiro,
      noCredentials,
    );
    expect(kiroShow.status, kiroShow.stdout + kiroShow.stderr).toBe(0);
    expect(JSON.parse(kiroShow.stdout).data.credentials.hasCredentials).toBe(false);
    const kiroCheck = run(
      ["config", "providers", "--project-dir", kiro, "--check"],
      kiro,
      noCredentials,
    );
    expect(kiroCheck.status, kiroCheck.stdout + kiroCheck.stderr).toBe(0);
    expect(kiroCheck.stdout).not.toContain("provider-credentials-missing");
    const refresh = run([
      "config",
      "--project-dir",
      kiro,
      "--from",
      join(DIST_RELEASE, "kiro"),
      "--harness",
      "kiro-v2",
      "--yes",
    ], kiro, noCredentials);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(readFileSync(mcpPath, "utf-8")).toBe(projectMcp);
    const kiroReset = run(
      ["config", "providers", "--project-dir", kiro, "--reset", "--yes"],
      kiro,
      noCredentials,
    );
    expect(kiroReset.status, kiroReset.stdout + kiroReset.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(kiro, ".kiro")).providers).toBeNull();
    expect(readFileSync(mcpPath, "utf-8")).toBe(projectMcp);

    // With the nondefault region still in place, enabling aws-mcp by hand and
    // adding a server are the person's own entries: the refresh keeps both and
    // leaves the file as it is.
    const parsedMcp = JSON.parse(projectMcp) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    parsedMcp.mcpServers["aws-mcp"].disabled = false;
    parsedMcp.mcpServers["team-docs"] = { type: "http", url: "https://docs.example.test/mcp" };
    const editedMcp = `${JSON.stringify(parsedMcp, null, 2)}\n`;
    writeFileSync(mcpPath, editedMcp);
    const kept = run([
      "config",
      "--project-dir",
      kiro,
      "--from",
      join(DIST_RELEASE, "kiro"),
      "--harness",
      "kiro-v2",
      "--yes",
    ], kiro, noCredentials);
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    expect(kept.stdout + kept.stderr).not.toContain("locally modified");
    expect(readFileSync(mcpPath, "utf-8")).toBe(editedMcp);

    const claude = install("claude");
    const claudePath = join(claude, ".claude", "tools", "data", "harness.json");
    const claudeData = JSON.parse(readFileSync(claudePath, "utf-8"));
    claudeData.providers = record;
    writeFileSync(claudePath, `${JSON.stringify(claudeData, null, 2)}\n`);
    const claudeCheck = run([
      "config", "providers", "--project-dir", claude, "--check",
    ], claude, env);
    expect(claudeCheck.status).toBe(1);
    expect(claudeCheck.stdout + claudeCheck.stderr).toContain("bedrock-model-access");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro CLI's .kiro/settings/mcp.json merges per server, as Claude Code's
  // .mcp.json does: a server the person added and a server of AI-DLC's they
  // turned on stay theirs, and AI-DLC's untouched servers follow the release.
  test("Kiro CLI mcp.json keeps the person's servers across a refresh", () => {
    type Mcp = { mcpServers: Record<string, Record<string, unknown>> };
    const kiro = install("kiro");
    const mcpPath = join(kiro, ".kiro", "settings", "mcp.json");
    const mine = JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp;
    mine.mcpServers["context7"].disabled = false;
    mine.mcpServers["team-docs"] = { command: "team-docs-server", args: ["--stdio"] };
    writeFileSync(mcpPath, `${JSON.stringify(mine, null, 2)}\n`);

    // The next release changes one of AI-DLC's servers and stops shipping another.
    const release = temp("aidlc-t294-kiro-mcp-release-");
    cpSync(join(DIST_RELEASE, "kiro"), release, { recursive: true });
    const releaseMcpPath = join(release, ".kiro", "settings", "mcp.json");
    const next = JSON.parse(readFileSync(releaseMcpPath, "utf-8")) as Mcp;
    next.mcpServers["aws-pricing"].args = ["awslabs.aws-pricing-mcp-server@9.9.9"];
    delete next.mcpServers["aws-iac"];
    writeFileSync(releaseMcpPath, `${JSON.stringify(next, null, 2)}\n`);
    const args = ["config", "--project-dir", kiro, "--from", release, "--harness", "kiro-v2", "--yes"];

    const refresh = run(args, kiro);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    let merged = JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp;
    expect(merged.mcpServers["team-docs"]).toEqual(mine.mcpServers["team-docs"]);
    expect(merged.mcpServers["context7"]).toEqual(mine.mcpServers["context7"]);
    expect(merged.mcpServers["aws-pricing"]).toEqual(next.mcpServers["aws-pricing"]);
    expect(merged.mcpServers["aws-mcp"]).toEqual(next.mcpServers["aws-mcp"]);
    expect(Object.hasOwn(merged.mcpServers, "aws-iac")).toBe(false);

    // A server added after that refresh is the person's as well, and the
    // doctor does not name the file as one config stops on.
    merged.mcpServers["second"] = { command: "second-server" };
    writeFileSync(mcpPath, `${JSON.stringify(merged, null, 2)}\n`);
    expect(frameworkFilesDoctorCheck(kiro, ".kiro").label).not.toContain("mcp.json");
    const again = run(args, kiro);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect((JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp).mcpServers["second"]).toEqual({ command: "second-server" });

    // --force takes back a server AI-DLC still owns, as shipped; the person's
    // servers, context7 included since they turned it on, stay theirs.
    merged = JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp;
    merged.mcpServers["aws-mcp"].disabled = false;
    writeFileSync(mcpPath, `${JSON.stringify(merged, null, 2)}\n`);
    const forced = run([...args, "--force"], kiro);
    expect(forced.status, forced.stdout + forced.stderr).toBe(0);
    merged = JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp;
    expect(merged.mcpServers["aws-mcp"]).toEqual(next.mcpServers["aws-mcp"]);
    expect(merged.mcpServers["context7"]).toEqual(mine.mcpServers["context7"]);
    expect(merged.mcpServers["team-docs"]).toEqual(mine.mcpServers["team-docs"]);
    expect(merged.mcpServers["second"]).toEqual({ command: "second-server" });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The kiro harness ships no mcp.json, and Kiro IDE and Kiro CLI v3 read the
  // project's: a switch takes out AI-DLC's servers and leaves the person's (#4647).
  test("a switch from Kiro CLI to Kiro keeps the person's MCP servers, and the switch back merges the defaults in again", () => {
    type Mcp = { mcpServers: Record<string, Record<string, unknown>>; note?: string };
    const shipped = (JSON.parse(
      readFileSync(join(DIST_RELEASE, "kiro", ".kiro", "settings", "mcp.json"), "utf-8"),
    ) as Mcp).mcpServers;
    const team = { command: "uvx", args: ["team-octane-mcp@latest"] };
    const project = temp("aidlc-t294-kiro-switch-mcp-");
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".kiro", "settings"), { recursive: true });
    const mcpPath = join(project, ".kiro", "settings", "mcp.json");
    const servers = () => (JSON.parse(readFileSync(mcpPath, "utf-8")) as Mcp).mcpServers;
    const write = (value: Mcp) => writeFileSync(mcpPath, `${JSON.stringify(value, null, 2)}\n`);
    const to = (harness: "kiro" | "kiro-v2", ...more: string[]) => {
      const source = join(DIST_RELEASE, harness === "kiro" ? "kiro-ide" : "kiro");
      const result = run(["config", "--project-dir", project, "--from", source, "--harness", harness, "--yes", ...more], project);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };

    // A team file that was there first.
    write({ mcpServers: { "team-octane": team } });
    to("kiro-v2");
    expect(servers()).toEqual({ "team-octane": team, ...shipped });
    const before = readFileSync(mcpPath, "utf-8");
    expect(to("kiro", "--dry-run")).not.toContain("settings/mcp.json");
    expect(readFileSync(mcpPath, "utf-8")).toBe(before);
    expect(to("kiro")).not.toContain("settings/mcp.json");
    expect(servers()).toEqual({ "team-octane": team });
    // From here on the file is the project's: a refresh leaves its bytes alone.
    const kept = readFileSync(mcpPath, "utf-8");
    to("kiro");
    expect(readFileSync(mcpPath, "utf-8")).toBe(kept);
    to("kiro-v2");
    expect(servers()).toEqual({ "team-octane": team, ...shipped });

    // A server added after setup, and a default the person turned on, stop
    // nothing and stay; the other top-level keys stay with them.
    const context7 = { ...shipped["context7"], disabled: false };
    write({ note: "ours", mcpServers: { ...servers(), context7, later: { command: "later-server" } } });
    to("kiro");
    expect(JSON.parse(readFileSync(mcpPath, "utf-8"))).toEqual({
      note: "ours",
      mcpServers: { "team-octane": team, context7, later: { command: "later-server" } },
    });

    // --force takes AI-DLC's own changed servers too, never the person's.
    to("kiro-v2");
    const again = servers();
    write({ mcpServers: { ...again, "aws-mcp": { ...again["aws-mcp"], disabled: false } } });
    to("kiro", "--force");
    expect(servers()).toEqual({ "team-octane": team, context7, later: { command: "later-server" } });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a switch from Kiro CLI to Kiro still removes an mcp.json that holds only AI-DLC's servers", () => {
    const project = install("kiro");
    const mcpPath = join(project, ".kiro", "settings", "mcp.json");
    const args = ["config", "--project-dir", project, "--from", join(DIST_RELEASE, "kiro-ide"), "--harness", "kiro", "--yes"];
    const shipped = readFileSync(mcpPath, "utf-8");
    // A file that is not JSON is the person's to repair: the switch stops on it.
    writeFileSync(mcpPath, "{ broken");
    const refused = run(args, project);
    expect(refused.status).toBe(4);
    expect(refused.stdout + refused.stderr).toContain(".kiro/settings/mcp.json (removed upstream but locally modified)");
    expect(readFileSync(mcpPath, "utf-8")).toBe("{ broken");
    writeFileSync(mcpPath, shipped);
    const switched = run(args, project);
    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    expect(switched.stdout).toContain(".kiro/settings/mcp.json");
    expect(existsSync(mcpPath)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro CLI setup keeps an mcp.json the project already had", () => {
    const project = temp("aidlc-t294-kiro-own-mcp-");
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, ".kiro", "settings"), { recursive: true });
    const mcpPath = join(project, ".kiro", "settings", "mcp.json");
    writeFileSync(mcpPath, `${JSON.stringify({ mcpServers: { "team-docs": { command: "team-docs-server" } } }, null, 2)}\n`);
    const result = run(
      ["config", "--project-dir", project, "--from", join(DIST_RELEASE, "kiro"), "--harness", "kiro-v2", "--yes"],
      project,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const merged = JSON.parse(readFileSync(mcpPath, "utf-8")) as { mcpServers: Record<string, unknown> };
    const shipped = JSON.parse(readFileSync(join(DIST_RELEASE, "kiro", ".kiro", "settings", "mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(merged.mcpServers).toEqual({ "team-docs": { command: "team-docs-server" }, ...shipped.mcpServers });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro CLI offers an agent only the servers its tools name: config names
  // every server in the project's file and in the person's own Kiro settings
  // for the AI-DLC agent and its 14 specialists, and reads the person's file
  // without writing it.
  test("Kiro CLI config grants the AI-DLC agent and its specialists every MCP server it finds", () => {
    type Agent = { includeMcpJson?: unknown; tools: string[]; allowedTools: string[] };
    const kiroHome = temp("aidlc-t294-kiro-home-");
    mkdirSync(join(kiroHome, "settings"), { recursive: true });
    const personalMcp = join(kiroHome, "settings", "mcp.json");
    writeFileSync(personalMcp, `${JSON.stringify({ mcpServers: { "my-docs": { command: "my-docs-server" } } }, null, 2)}\n`);
    const personalBefore = readFileSync(personalMcp);
    const env = { KIRO_HOME: kiroHome };
    const project = temp("aidlc-t294-kiro-grants-");
    mkdirSync(join(project, ".git"));
    const args = ["config", "--project-dir", project, "--from", join(DIST_RELEASE, "kiro"), "--harness", "kiro-v2", "--yes"];
    const shippedAgent = JSON.parse(readFileSync(join(DIST_RELEASE, "kiro", ".kiro", "agents", "aidlc.json"), "utf-8")) as Agent;
    const shippedServers = Object.keys((JSON.parse(
      readFileSync(join(DIST_RELEASE, "kiro", ".kiro", "settings", "mcp.json"), "utf-8"),
    ) as { mcpServers: Record<string, unknown> }).mcpServers);
    const agentPath = join(project, ".kiro", "agents", "aidlc.json");
    // Each specialist keeps its own tools and allowedTools, with the grants given.
    const specialists = readdirSync(join(DIST_RELEASE, "kiro", ".kiro", "agents"))
      .filter((file) => /^aidlc-.+-agent\.json$/.test(file));
    expect(specialists).toHaveLength(15);
    const specialistGrants = (root: string, grants: string[], file?: string) => {
      for (const name of file ? [file] : specialists) {
        const shipped = JSON.parse(readFileSync(join(DIST_RELEASE, "kiro", ".kiro", "agents", name), "utf-8")) as Agent;
        const current = JSON.parse(readFileSync(join(root, ".kiro", "agents", name), "utf-8")) as Agent;
        expect(current.includeMcpJson, name).toBe(true);
        expect(current.tools, name).toEqual([...shipped.tools.filter((tool) => !tool.startsWith("@")), ...grants]);
        expect(current.allowedTools, name).toEqual(shipped.allowedTools);
      }
    };
    const grantsOf = (path: string) =>
      (JSON.parse(readFileSync(path, "utf-8")) as Agent).tools.filter((tool) => tool.startsWith("@"));

    const setup = run(args, project, env);
    expect(setup.status, setup.stdout + setup.stderr).toBe(0);
    let agent = JSON.parse(readFileSync(agentPath, "utf-8")) as Agent;
    expect(agent.includeMcpJson).toBe(true);
    expect(agent.tools).toEqual([...shippedAgent.tools, ...shippedServers.map((name) => `@${name}`), "@my-docs"]);
    expect(agent.allowedTools).toEqual(shippedAgent.allowedTools);
    specialistGrants(project, grantsOf(agentPath));

    // A server the person adds to the project's file reaches the agent the
    // next time config runs.
    const mcpPath = join(project, ".kiro", "settings", "mcp.json");
    const mcp = JSON.parse(readFileSync(mcpPath, "utf-8")) as { mcpServers: Record<string, unknown> };
    mcp.mcpServers["team-docs"] = { command: "team-docs-server" };
    writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`);
    const refresh = run(args, project, env);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    agent = JSON.parse(readFileSync(agentPath, "utf-8")) as Agent;
    expect(agent.tools).toEqual([
      ...shippedAgent.tools,
      ...[...shippedServers, "team-docs"].map((name) => `@${name}`),
      "@my-docs",
    ]);
    expect(agent.allowedTools).toEqual(shippedAgent.allowedTools);
    specialistGrants(project, grantsOf(agentPath));
    expect(readFileSync(personalMcp)).toEqual(personalBefore);

    // The agent file travels with the project, so a teammate's config run
    // keeps the servers named for someone else and adds their own.
    const teammateHome = temp("aidlc-t294-kiro-home-teammate-");
    mkdirSync(join(teammateHome, "settings"), { recursive: true });
    writeFileSync(
      join(teammateHome, "settings", "mcp.json"),
      `${JSON.stringify({ mcpServers: { "their-docs": { command: "their-docs-server" } } }, null, 2)}\n`,
    );
    const teammate = run(args, project, { KIRO_HOME: teammateHome });
    expect(teammate.status, teammate.stdout + teammate.stderr).toBe(0);
    agent = JSON.parse(readFileSync(agentPath, "utf-8")) as Agent;
    expect(agent.tools).toEqual([
      ...shippedAgent.tools,
      ...[...shippedServers, "team-docs", "their-docs", "my-docs"].map((name) => `@${name}`),
    ]);
    specialistGrants(project, grantsOf(agentPath));

    // A personal file kept as a link (a dotfiles folder) is read through it.
    const linkedHome = temp("aidlc-t294-kiro-home-linked-");
    const dotfiles = temp("aidlc-t294-kiro-dotfiles-");
    mkdirSync(join(linkedHome, "settings"), { recursive: true });
    writeFileSync(
      join(dotfiles, "mcp.json"),
      `${JSON.stringify({ mcpServers: { "linked-docs": { command: "linked-docs-server" } } }, null, 2)}\n`,
    );
    symlinkSync(join(dotfiles, "mcp.json"), join(linkedHome, "settings", "mcp.json"), "file");
    const linked = run(args, project, { KIRO_HOME: linkedHome });
    expect(linked.status, linked.stdout + linked.stderr).toBe(0);
    expect((JSON.parse(readFileSync(agentPath, "utf-8")) as Agent).tools).toContain("@linked-docs");
    specialistGrants(project, grantsOf(agentPath));

    // A copy install puts the runtime's files in the project before config
    // runs: the agent file as shipped is AI-DLC's, so setup names the servers
    // in it rather than stopping on it. A hand edit to it still stops config.
    const copied = temp("aidlc-t294-kiro-grants-copy-");
    mkdirSync(join(copied, ".git"));
    cpSync(join(DIST_RELEASE, "kiro"), copied, { recursive: true });
    const copySetup = run([...args.slice(0, 2), copied, ...args.slice(3)], copied, env);
    expect(copySetup.status, copySetup.stdout + copySetup.stderr).toBe(0);
    const copiedAgentPath = join(copied, ".kiro", "agents", "aidlc.json");
    expect((JSON.parse(readFileSync(copiedAgentPath, "utf-8")) as Agent).tools)
      .toEqual([...shippedAgent.tools, ...shippedServers.map((name) => `@${name}`), "@my-docs"]);
    specialistGrants(copied, grantsOf(copiedAgentPath));
    // A grant added by hand to one specialist stays on that one, not the others.
    const developerPath = join(copied, ".kiro", "agents", "aidlc-developer-agent.json");
    const developer = JSON.parse(readFileSync(developerPath, "utf-8")) as Agent;
    developer.tools.push("@hand-docs");
    writeFileSync(developerPath, `${JSON.stringify(developer, null, 2)}\n`);
    const handRun = run([...args.slice(0, 2), copied, ...args.slice(3)], copied, env);
    expect(handRun.status, handRun.stdout + handRun.stderr).toBe(0);
    specialistGrants(copied, [...grantsOf(copiedAgentPath), "@hand-docs"], "aidlc-developer-agent.json");
    specialistGrants(copied, grantsOf(copiedAgentPath), "aidlc-architect-agent.json");
    expect(grantsOf(copiedAgentPath)).not.toContain("@hand-docs");
    // A grant added by hand stays named like any other; another hand edit, such
    // as a built-in tool, stops config and keeps the person's bytes.
    const edited = JSON.parse(readFileSync(copiedAgentPath, "utf-8")) as Agent;
    edited.tools.push("web_fetch");
    const editedText = `${JSON.stringify(edited, null, 2)}\n`;
    writeFileSync(copiedAgentPath, editedText);
    const editedRun = run([...args.slice(0, 2), copied, ...args.slice(3)], copied, env);
    expect(editedRun.status).not.toBe(0);
    expect(readFileSync(copiedAgentPath, "utf-8")).toBe(editedText);
    expect(editedRun.stdout + editedRun.stderr).toContain(".kiro/agents/aidlc.json (locally modified");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("check names an unrecorded providers section instead of calling it clean", () => {
    const env = runtimeEnv();
    // Where AI-DLC configures the provider, an unrecorded section is a real gap.
    const claude = install("claude");
    const claudeCheck = run([
      "config",
      "providers",
      "--project-dir",
      claude,
      "--check",
    ], claude, env);
    expect(claudeCheck.status, claudeCheck.stdout + claudeCheck.stderr).toBe(0);
    expect(claudeCheck.stdout).toContain("no recorded answer for claude");
    expect(claudeCheck.stdout).toContain("the shipped fallback is in use");
    expect(claudeCheck.stdout).not.toContain("configuration is clean");

    // Where it does not, the same state needs no answer at all.
    const kiro = install("kiro");
    const kiroCheck = run([
      "config",
      "providers",
      "--project-dir",
      kiro,
      "--check",
    ], kiro, env);
    expect(kiroCheck.status, kiroCheck.stdout + kiroCheck.stderr).toBe(0);
    expect(kiroCheck.stdout).toContain("needs no answer for kiro-v2;");
    expect(kiroCheck.stdout).toContain("harness-managed");
    expect(providerDoctorCheck(kiro, ".kiro")).toEqual(expect.objectContaining({
      pass: true,
      label: "Providers: harness-managed model access; no answer needed",
    }));
    expect(providerDoctorCheck(claude, ".claude")).toEqual(expect.objectContaining({
      pass: true,
      label: "Providers: using shipped fallback; no recorded answers",
    }));

    // Where the session sets every agent's model, no answer means the
    // session's own model access: `--check` and doctor say what setup says.
    for (const [harness, harnessDir, product, where] of [
      ["copilot", ".aidlc", "GitHub Copilot", ""],
      ["cursor", ".cursor", "Cursor", " in the Cursor IDE"],
    ] as const) {
      const project = install(harness);
      const check = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], project, env);
      expect(check.status, check.stdout + check.stderr).toBe(0);
      expect(check.stdout).toContain(
        `providers needs no answer for ${typedHarnessName(harness)}; model access comes with your ${product} session; ` +
          `to use your own Amazon Bedrock access${where} instead, run '`,
      );
      expect(check.stdout).toContain(` config providers --harness ${typedHarnessName(harness)}'`);
      expect(check.stdout).not.toContain("shipped fallback");
      // Run from the project through a link to it, the shell's folder is the
      // project's real path: still the project, so the command names no folder.
      const link = join(temp(`aidlc-t294-link-${harness}-`), "project");
      symlinkSync(project, link, process.platform === "win32" ? "junction" : "dir");
      const linked = run(["config", "providers", "--project-dir", link, "--check"], link, env);
      expect(linked.status, linked.stdout + linked.stderr).toBe(0);
      expect(linked.stdout).toContain(` config providers --harness ${typedHarnessName(harness)}'`);
      // The command is spelled from the project, with no path of it.
      expect(linked.stdout).not.toContain(project);
      expect(linked.stdout).not.toContain(link);
      // Run from elsewhere, the command still names the project.
      const elsewhere = temp(`aidlc-t294-elsewhere-${harness}-`);
      const away = run([
        "config",
        "providers",
        "--project-dir",
        project,
        "--check",
      ], elsewhere, env);
      expect(away.status, away.stdout + away.stderr).toBe(0);
      expect(away.stdout).toContain(`config providers --harness ${typedHarnessName(harness)} --project-dir `);
      expect(providerDoctorCheck(project, harnessDir)).toEqual(expect.objectContaining({
        pass: true,
        label: `Providers: model access comes with your ${product} session; no answer needed`,
      }));
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("only Kiro owns its own model access; every other harness is Bedrock-oriented", () => {
    for (const harness of ["kiro", "kiro-ide"] as const) {
      expect(harnessOwnsModelAccess(harness)).toBe(true);
    }
    // Copilot and Cursor reach Bedrock through their own BYOK/provider settings,
    // so they must still be asked rather than assumed to be self-served.
    for (const harness of ["claude", "codex", "opencode", "copilot", "cursor"] as const) {
      expect(harnessOwnsModelAccess(harness)).toBe(false);
    }
  });

  test("a bun-requiring copy says why Bun is needed, in the person's words", () => {
    const project = temp("aidlc-t294-copy-runtime-");
    mkdirSync(join(project, ".git"));
    cpSync(join(DIST, "claude"), project, { recursive: true });
    const bin = temp("aidlc-t294-copy-path-");
    if (process.platform !== "win32") {
      writeFileSync(
        join(bin, "getconf"),
        `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(bin)}\n`,
        { mode: 0o755 },
      );
    }
    const issues = runtimeIssues(probeRuntime(project, ".claude", "claude", {
      env: { PATH: bin },
      baselinePath: bin,
      interactivePath: bin,
      includeHarnessCli: false,
    }));
    const bunIssue = issues.find((issue) => issue.id.includes("bun"));
    expect(bunIssue, issues.map((issue) => issue.id).join(",")).toBeDefined();
    expect(bunIssue?.remediation).toContain("AI-DLC in this project runs on Bun (the installed aidlc command does not need it).");
    expect(bunIssue?.remediation).not.toContain("copy-channel");
    expect(bunIssue?.remediation).not.toContain("harness");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("OpenCode offer decline and acceptance are recorded and applied", () => {
    const project = install("opencode");
    const env = runtimeEnv();
    const declined = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-west-2",
      "--opencode-default",
      "no",
      "--yes",
    ], project, env);
    expect(declined.status, declined.stdout + declined.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(project, "opencode.json"), "utf-8")).provider)
      .toBeUndefined();
    expect(readConfigDiagnosticRecords(join(project, ".aidlc")).providers)
      .toEqual(expect.objectContaining({ opencodeDefault: false }));

    expect(run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-west-2",
      "--profile",
      "dev",
      "--opencode-default",
      "yes",
      "--yes",
    ], project, env).status).toBe(0);
    const config = JSON.parse(readFileSync(join(project, "opencode.json"), "utf-8"));
    expect(config.provider["amazon-bedrock"].options).toEqual({
      region: "us-west-2",
      profile: "dev",
    });

    const revoked = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-west-2",
      "--profile",
      "dev",
      "--opencode-default",
      "no",
      "--yes",
    ], project, env);
    expect(revoked.status, revoked.stdout + revoked.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(project, "opencode.json"), "utf-8")).provider)
      .toBeUndefined();
    expect(readConfigDiagnosticRecords(join(project, ".aidlc")).providers)
      .toEqual(expect.objectContaining({ opencodeDefault: false }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("OpenCode yes-to-no removes recorded options but preserves user-authored provider fields", () => {
    const env = runtimeEnv();
    const models = { "anthropic.claude-sonnet-4-6": { name: "Sonnet" } };
    for (const customRegion of [false, true]) {
      const project = install("opencode");
      const args = [
        "config",
        "providers",
        "--project-dir",
        project,
        "--provider",
        "amazon-bedrock",
        "--region",
        "us-east-1",
      ];
      const configured = run([...args, "--opencode-default", "yes", "--yes"], project, env);
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      const path = join(project, "opencode.json");
      const config = JSON.parse(readFileSync(path, "utf-8"));
      config.provider["amazon-bedrock"].models = models;
      config.provider["amazon-bedrock"].options.maxRetries = 3;
      if (customRegion) config.provider["amazon-bedrock"].options.region = "eu-west-1";
      writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);

      const declined = run([...args, "--opencode-default", "no", "--yes"], project, env);
      expect(declined.status, declined.stdout + declined.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf-8")).provider["amazon-bedrock"]).toEqual(
        customRegion ? config.provider["amazon-bedrock"] : { models, options: { maxRetries: 3 } },
      );
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Bedrock-only provider flags are rejected for current and other", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const current = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "current",
      "--region",
      "us-east-1",
      "--yes",
    ], project, env);
    expect(current.status, current.stdout + current.stderr).toBe(2);
    expect(current.stdout).toContain("require --provider amazon-bedrock");
    expect(readConfigDiagnosticRecords(join(project, ".claude")).providers).toBeNull();
    const other = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "other",
      "--profile",
      "team",
      "--acknowledge",
      "--yes",
    ], project, env);
    expect(other.status, other.stdout + other.stderr).toBe(2);
    expect(other.stdout).toContain("require --provider amazon-bedrock");
    expect(readConfigDiagnosticRecords(join(project, ".claude")).providers).toBeNull();
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--profile",
      "team",
      "--yes",
    ], project, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("OpenCode-only provider flags are rejected for other harnesses", () => {
    const project = install("claude");
    const result = run([
      "config",
      "providers",
      "--project-dir",
      project,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-west-2",
      "--opencode-default",
      "yes",
      "--yes",
    ], project, runtimeEnv());
    expect(result.status).toBe(2);
    expect(result.stdout).toContain(
      "--opencode-default is only valid for the opencode harness",
    );
    expect(readConfigDiagnosticRecords(join(project, ".claude")).providers).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("runtime and trust enforce non-TTY judgment, --yes semantics, show, and reset", () => {
    const project = install("claude");
    const env = runtimeEnv();
    const runtimeNoChoice = run([
      "config",
      "runtime",
      "--project-dir",
      project,
      "--yes",
    ], project, env);
    expect(runtimeNoChoice.status).toBe(2);
    expect(runtimeNoChoice.stdout).toContain("--yes confirms but never chooses");

    const runtimeShow = run([
      "config",
      "runtime",
      "--project-dir",
      project,
      "--show",
      "--json",
    ], project, env);
    expect(runtimeShow.status).toBe(0);
    const runtimePayload = JSON.parse(runtimeShow.stdout) as {
      data: {
        diagnostics: { baselinePath: string; commandFiles: string[] };
        files: string[];
      };
    };
    expect(runtimePayload.data.diagnostics.baselinePath).toBeString();
    expect(runtimePayload.data.files.length).toBeGreaterThan(0);
    const runtimeFiles = runtimePayload.data.diagnostics.commandFiles;
    expect(runtimeFiles.length).toBeGreaterThan(8);
    const runtimeHuman = run([
      "config",
      "runtime",
      "--project-dir",
      project,
      "--show",
    ], project, env);
    expect(runtimeHuman.status).toBe(0);
    for (const file of runtimeFiles.slice(0, 5)) {
      expect(runtimeHuman.stdout).toContain(file);
    }
    expect(runtimeHuman.stdout).not.toContain(runtimeFiles[5]);
    expect(runtimeHuman.stdout).toContain(
      `... and ${runtimeFiles.length - 5} more ` +
        `(${withCopyLaunchOptions("bun .claude/tools/aidlc.ts config runtime --show --json")} lists all)`,
    );

    const dataPath = join(project, ".claude", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.runtime = {
      schemaVersion: 1,
      baselinePath: "/usr/bin:/bin",
      bunPath: "/usr/bin/bun",
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    expect(run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env).status).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).runtime)
      .toEqual(expect.objectContaining({
        baselinePath: "/usr/bin:/bin",
        bunPath: "/usr/bin/bun",
      }));
    expect(run([
      "config",
      "runtime",
      "--project-dir",
      project,
      "--reset",
      "--yes",
    ], project, env).status).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).runtime)
      .toBeNull();

    const trustNoConfirm = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--acknowledge",
    ], project, env);
    expect(trustNoConfirm.status).toBe(2);
    expect(trustNoConfirm.stdout).toContain("requires --yes");

    expect(run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--acknowledge",
      "--yes",
    ], project, env).status).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).trust)
      .toEqual({ schemaVersion: 1, reviewed: true });
    expect(run([
      "config",
      "--project-dir",
      project,
      "--yes",
    ], project, env).status).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).trust)
      .toEqual({ schemaVersion: 1, reviewed: true });
    const trustShow = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--show",
    ], project, env);
    expect(trustShow.status).toBe(0);
    expect(trustShow.stdout).toContain("Trust and allowlist files");
    expect(trustShow.stdout.replaceAll("\\", "/")).toContain(".claude/settings.json");
    expect(run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--check",
    ], project, env).status).toBe(0);

    expect(run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--reset",
      "--yes",
    ], project, env).status).toBe(0);
    expect(readConfigDiagnosticRecords(join(project, ".claude")).trust)
      .toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The command shows a trust status and file names, never an allowlist, and a chat words the choice from this help.
  test("acknowledging trust records that the status was seen, and no line of it claims a review", () => {
    const project = install("claude");
    const trust = (...args: string[]) => {
      const result = run(["config", "trust", "--project-dir", project, ...args], project, runtimeEnv());
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    const line = (output: string, start: string) => output.split("\n").find((each) => each.startsWith(start));
    const help = trust("--help");
    const before = trust("--show");
    const reply = trust("--acknowledge", "--yes");
    expect([
      help.split("\n")[0],
      line(help, "  --acknowledge"),
      line(before, "  Trust acknowledged"),
      line(reply, "  Trust  "),
      line(trust("--show"), "  Trust acknowledged"),
    ]).toEqual([
      "Check host trust and record that you have seen its status",
      "  --acknowledge   Record that you have seen the trust status; no trust setting or permission changes",
      "  Trust acknowledged: not recorded",
      "  Trust        recorded your acknowledgement",
      "  Trust acknowledged: yes",
    ]);
    // The record keeps its shape: every release refuses a trust record with another key.
    expect(readConfigDiagnosticRecords(join(project, ".claude")).trust).toEqual({ schemaVersion: 1, reviewed: true });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("trust human show compacts its unbounded file list while JSON stays complete", () => {
    const project = install("kiro");
    const json = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--show",
      "--json",
    ], project, runtimeEnv());
    expect(json.status, json.stdout + json.stderr).toBe(0);
    const files = (JSON.parse(json.stdout) as { data: { files: string[] } })
      .data.files;
    expect(files.length).toBeGreaterThan(8);

    const human = run([
      "config",
      "trust",
      "--project-dir",
      project,
      "--show",
    ], project, runtimeEnv());
    expect(human.status, human.stdout + human.stderr).toBe(0);
    for (const file of files.slice(0, 5)) expect(human.stdout).toContain(file);
    expect(human.stdout).not.toContain(files[5]);
    expect(human.stdout).toContain(
      `... and ${files.length - 5} more ` +
        `(${withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config trust --show --json")} lists all)`,
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("instruct-only harnesses record acknowledgements and named pending actions", () => {
    const pendingCopilot = install("copilot");
    const env = runtimeEnv();
    const pendingApplied = run([
      "config",
      "providers",
      "--project-dir",
      pendingCopilot,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--mark-done",
      "bedrock-model-access",
      "--yes",
    ], pendingCopilot, env);
    expect(
      pendingApplied.status,
      pendingApplied.stdout + pendingApplied.stderr,
    ).toBe(0);
    let pendingRecord = readConfigDiagnosticRecords(
      join(pendingCopilot, ".aidlc"),
    ).providers as ProvidersRecord;
    expect(pendingRecord.acknowledged).not.toBe(true);
    expect(pendingRecord.pendingActions).toContainEqual({
      id: "copilot-byok-configuration",
      status: "pending",
    });
    const pendingCheck = run([
      "config",
      "providers",
      "--project-dir",
      pendingCopilot,
      "--check",
    ], pendingCopilot, env);
    expect(pendingCheck.status).toBe(1);
    expect(pendingCheck.stdout).toContain("copilot-byok-configuration");
    const pendingShow = run([
      "config",
      "providers",
      "--project-dir",
      pendingCopilot,
      "--show",
    ], pendingCopilot, env);
    expect(pendingShow.stdout).toContain("copilot-byok-configuration");

    expect(run([
      "config",
      "providers",
      "--project-dir",
      pendingCopilot,
      "--acknowledge",
      "--yes",
    ], pendingCopilot, env).status).toBe(0);
    pendingRecord = readConfigDiagnosticRecords(
      join(pendingCopilot, ".aidlc"),
    ).providers as ProvidersRecord;
    expect(pendingRecord.pendingActions).toContainEqual({
      id: "copilot-byok-configuration",
      status: "done",
    });
    expect(run([
      "config",
      "providers",
      "--project-dir",
      pendingCopilot,
      "--check",
    ], pendingCopilot, env).status).toBe(0);

    const copilot = install("copilot");
    const applied = run([
      "config",
      "providers",
      "--project-dir",
      copilot,
      "--provider",
      "amazon-bedrock",
      "--region",
      "us-east-1",
      "--acknowledge",
      "--yes",
    ], copilot, env);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    const copilotRecord = readConfigDiagnosticRecords(
      join(copilot, ".aidlc"),
    ).providers as ProvidersRecord;
    expect(copilotRecord.acknowledged).toBe(true);
    expect(copilotRecord.pendingActions).toContainEqual({
      id: "copilot-byok-configuration",
      status: "done",
    });
    expect(copilotRecord.pendingActions).toContainEqual({
      id: "bedrock-model-access",
      status: "pending",
    });

    const cursor = install("cursor");
    const pendingOther = run([
      "config",
      "providers",
      "--project-dir",
      cursor,
      "--provider",
      "other",
      "--yes",
    ], cursor, env);
    expect(pendingOther.status, pendingOther.stdout + pendingOther.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(cursor, ".cursor")).providers)
      .toEqual(expect.objectContaining({
        provider: "other",
        pendingActions: expect.arrayContaining([
          {
            id: "non-bedrock-provider-configuration",
            status: "pending",
          },
        ]),
      }));
    const cursorApplied = run([
      "config",
      "providers",
      "--project-dir",
      cursor,
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ], cursor, env);
    expect(cursorApplied.status, cursorApplied.stdout + cursorApplied.stderr).toBe(0);
    expect(readConfigDiagnosticRecords(join(cursor, ".cursor")).providers)
      .toEqual(expect.objectContaining({
        provider: "other",
        acknowledged: true,
      }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t294 invariants", () => {
  test("empty diagnostic records are byte-identical and the module imports no network API", () => {
    const project = temp("aidlc-t294-empty-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    const beforeSettings = readFileSync(join(project, ".claude", "settings.json"));
    const beforeMcp = readFileSync(join(project, ".mcp.json"));
    applyConfigDiagnosticRecords(project, ".claude", "claude", {
      runtime: null,
      providers: null,
      trust: null,
      project: null,
    });
    expect(readFileSync(join(project, ".claude", "settings.json"))).toEqual(
      beforeSettings,
    );
    expect(readFileSync(join(project, ".mcp.json"))).toEqual(beforeMcp);

    const source = readFileSync(
      join(REPO_ROOT, "core", "tools", "aidlc-config-diagnostics.ts"),
      "utf-8",
    );
    expect(source).not.toMatch(/from\s+["']node:(?:net|http|https|tls|dns)["']/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bsocket\s*\(/);
  });

  test("provider traceability lists every file carrying the Claude region", () => {
    const project = temp("aidlc-t294-files-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    const files = providerFiles(project, ".claude", "claude", {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-1",
    });
    expect(files).toEqual(expect.arrayContaining([
      {
        setting: "AWS region and profile",
        file: join(project, ".claude", "settings.local.json"),
      },
      {
        setting: "AWS MCP region endpoint and metadata",
        file: join(project, ".mcp.json"),
      },
    ]));
  });
});

// A Bedrock answer on Claude Code is the person's own (#2712): it goes into
// their git-ignored .claude/settings.local.json, never the team's shared
// settings.json, and the shared record keeps no profile.
describe("t294 a Claude Bedrock answer stays the person's own", () => {
  const BEDROCK_KEYS = ["CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "AWS_PROFILE"];
  // Doctor reads every place Claude Code takes env from, so the host's own
  // shell must not decide these cases (run() already isolates the user file).
  const hostFree = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => runtimeEnv({
    CLAUDE_CODE_USE_BEDROCK: undefined,
    AWS_REGION: undefined,
    AWS_PROFILE: undefined,
    AWS_DEFAULT_REGION: undefined,
    ...extra,
  });
  const envOf = (project: string, file: string): Record<string, string> | null => {
    const path = join(project, ".claude", file);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")).env ?? {}) : null;
  };
  const recorded = (project: string) => readConfigDiagnosticRecords(join(project, ".claude")).providers;
  const providers = (project: string, args: string[], env = hostFree()): string => {
    const result = run(["config", "providers", "--project-dir", project, ...args, "--yes"], project, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };
  const check = (project: string, env = hostFree()) =>
    run(["config", "providers", "--project-dir", project, "--check"], project, env);
  const bedrock = (region: string, ...rest: string[]) => ["--provider", "amazon-bedrock", "--region", region, ...rest];
  // As 2.11.1 left a Bedrock answer: in the shared settings.json, the profile in the record.
  const asEarlierRelease = (project: string, region: string, profile: string): void => {
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    Object.assign(settings.env, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: region, AWS_PROFILE: profile });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const dataPath = join(project, ".claude", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region,
      profile,
      pendingActions: [{ id: "bedrock-model-access", status: "done" }],
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  };

  test("the answer goes to settings.local.json, and no tracked file holds the profile", () => {
    const project = install("claude");
    const out = providers(project, bedrock("eu-west-1", "--profile", "my-personal-profile"));
    expect(out).toContain(
      "Providers    amazon-bedrock region=eu-west-1 profile=my-personal-profile, in .claude/settings.local.json (just for you)",
    );
    expect(envOf(project, "settings.local.json")).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-west-1",
      AWS_PROFILE: "my-personal-profile",
    });
    const shared = envOf(project, "settings.json") ?? {};
    for (const key of BEDROCK_KEYS) expect(shared, key).not.toHaveProperty(key);
    expect(recorded(project)).toEqual(expect.objectContaining({ provider: "amazon-bedrock", region: "eu-west-1" }));
    expect(recorded(project)).not.toHaveProperty("profile");
    const holding = (readdirSync(project, { recursive: true }) as string[])
      .filter((name) => name.split(/[\\/]/)[0] !== ".git")
      .map((name) => join(project, name))
      .filter((path) => {
        try {
          return readFileSync(path, "utf-8").includes("my-personal-profile");
        } catch {
          return false; // a folder
        }
      });
    expect(holding).toEqual([join(project, ".claude", "settings.local.json")]);
    expect(readFileSync(join(project, ".gitignore"), "utf-8").split(/\r?\n/)).toContain(".claude/settings.local.json");
    // What --show reports still names the profile, from the person's own file.
    const shown = run(["config", "providers", "--project-dir", project, "--show", "--json"], project, hostFree());
    expect(shown.status, shown.stdout + shown.stderr).toBe(0);
    const data = JSON.parse(shown.stdout).data;
    expect(data.record.profile).toBe("my-personal-profile");
    expect(data.files).toContainEqual(expect.objectContaining({
      setting: "AWS region and profile",
      file: join(project, ".claude", "settings.local.json"),
    }));
  });

  test("a teammate's clone is told once how to use it, and their answer of the same values is written", () => {
    const project = install("claude");
    providers(project, bedrock("eu-west-1", "--profile", "setter", "--mark-done", "bedrock-model-access"));
    // A clone has the shared record and none of the setter's own file.
    rmSync(join(project, ".claude", "settings.local.json"));
    const warned = check(project);
    expect(warned.status, warned.stdout + warned.stderr).toBe(0);
    expect(warned.stdout).toContain(
      "provider-claude-not-set-up (Amazon Bedrock (eu-west-1) is recorded for this project but not turned on in " +
        "your Claude Code settings; to use it, run",
    );
    const saved = {
      config: process.env.CLAUDE_CONFIG_DIR,
      bedrock: process.env.CLAUDE_CODE_USE_BEDROCK,
      region: process.env.AWS_REGION,
      profile: process.env.AWS_PROFILE,
      key: process.env.AWS_ACCESS_KEY_ID,
      secret: process.env.AWS_SECRET_ACCESS_KEY,
    };
    process.env.CLAUDE_CONFIG_DIR = temp("aidlc-t294-claude-user-");
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.AWS_REGION;
    delete process.env.AWS_PROFILE;
    process.env.AWS_ACCESS_KEY_ID = "test-access";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
    try {
      expect(providerDoctorCheck(project, ".claude")).toEqual(expect.objectContaining({
        pass: true,
        severity: "warn",
        label: "Providers: 1 warning(s)",
      }));
    } finally {
      for (const [name, value] of [
        ["CLAUDE_CONFIG_DIR", saved.config],
        ["CLAUDE_CODE_USE_BEDROCK", saved.bedrock],
        ["AWS_REGION", saved.region],
        ["AWS_PROFILE", saved.profile],
        ["AWS_ACCESS_KEY_ID", saved.key],
        ["AWS_SECRET_ACCESS_KEY", saved.secret],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const before = readFileSync(join(project, ".claude", "tools", "data", "harness.json"));
    const first = providers(project, bedrock("eu-west-1"));
    expect(first).not.toContain("providers configuration unchanged");
    expect(envOf(project, "settings.local.json")).toEqual({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" });
    // Their own answer changes nothing the team shares.
    expect(readFileSync(join(project, ".claude", "tools", "data", "harness.json"))).toEqual(before);
    expect(providers(project, bedrock("eu-west-1"))).toContain("providers configuration unchanged");
    const clean = check(project);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).toContain("providers configuration is clean for claude");
  });

  test("a refresh leaves an earlier release's shared answer byte for byte", () => {
    const project = install("claude");
    asEarlierRelease(project, "eu-west-1", "team");
    const settings = readFileSync(join(project, ".claude", "settings.json"));
    const data = readFileSync(join(project, ".claude", "tools", "data", "harness.json"));
    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--yes",
    ], project, hostFree());
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain("Moved your Amazon Bedrock settings");
    expect(readFileSync(join(project, ".claude", "settings.json"))).toEqual(settings);
    expect(readFileSync(join(project, ".claude", "tools", "data", "harness.json"))).toEqual(data);
    expect(existsSync(join(project, ".claude", "settings.local.json"))).toBe(false);
    const clean = check(project);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).toContain("providers configuration is clean for claude");
  });

  test("a new answer moves an earlier release's shared answer into the person's file", () => {
    const project = install("claude");
    asEarlierRelease(project, "eu-west-1", "team");
    const out = providers(project, bedrock("us-west-2"));
    expect(out).toContain("Moved your Amazon Bedrock settings from .claude/settings.json to .claude/settings.local.json.");
    expect(out).toContain("config providers --provider amazon-bedrock --region eu-west-1 --profile team");
    const shared = envOf(project, "settings.json") ?? {};
    for (const key of BEDROCK_KEYS) expect(shared, key).not.toHaveProperty(key);
    expect(envOf(project, "settings.local.json")).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-west-2",
      AWS_PROFILE: "team",
    });
    expect(recorded(project)).toEqual(expect.objectContaining({ region: "us-west-2" }));
    expect(recorded(project)).not.toHaveProperty("profile");
  });

  test("--show names the shared settings.json while an earlier release's answer is still there", () => {
    const project = install("claude");
    asEarlierRelease(project, "eu-west-1", "team");
    const refreshed = run([
      "config",
      "--project-dir",
      project,
      "--from",
      join(DIST_RELEASE, "claude"),
      "--harness",
      "claude",
      "--yes",
    ], project, hostFree());
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    const carrying = () => {
      const shown = run(["config", "providers", "--project-dir", project, "--show", "--json"], project, hostFree());
      expect(shown.status, shown.stdout + shown.stderr).toBe(0);
      return (JSON.parse(shown.stdout).data.files as { setting: string; file: string }[])
        .filter((entry) => entry.setting === "AWS region and profile")
        .map((entry) => entry.file);
    };
    expect(carrying()).toEqual([join(project, ".claude", "settings.json")]);
    providers(project, bedrock("us-west-2"));
    expect(carrying()).toEqual([join(project, ".claude", "settings.local.json")]);
  });

  test("a Bedrock answer with no profile says once that the profile left in the person's file is the one used", () => {
    const project = install("claude");
    providers(project, bedrock("eu-west-1", "--profile", "team"));
    providers(project, ["--provider", "current"]);
    const stays =
      "AWS_PROFILE in .claude/settings.local.json stays, so Claude Code uses that profile with Amazon Bedrock; " +
      "delete it there to use the default credential chain.";
    expect(providers(project, bedrock("eu-west-1"))).toContain(stays);
    // Nothing proves the profile was AI-DLC's, so it stays.
    expect(envOf(project, "settings.local.json")).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-west-1",
      AWS_PROFILE: "team",
    });
    // The answer now carries that profile, so the next one says nothing more.
    expect(providers(project, bedrock("eu-west-1"))).not.toContain(stays);
  });

  test("moving off Bedrock takes out the switch and region and keeps what is the person's", () => {
    for (const transition of [["--provider", "current"], ["--reset"]]) {
      const project = install("claude");
      const localPath = join(project, ".claude", "settings.local.json");
      writeFileSync(localPath, `${JSON.stringify({ env: { MY_OWN: "kept" }, permissions: { allow: [] } }, null, 2)}\n`);
      providers(project, bedrock("eu-west-1", "--profile", "team"));
      const out = providers(project, transition);
      expect(out, transition.join(" ")).toContain(
        "AWS_PROFILE stays in .claude/settings.local.json; delete it there if it was only for Amazon Bedrock.",
      );
      expect(JSON.parse(readFileSync(localPath, "utf-8"))).toEqual({
        env: { MY_OWN: "kept", AWS_PROFILE: "team" },
        permissions: { allow: [] },
      });
    }
    // A file AI-DLC made for an answer with no profile goes with it.
    const project = install("claude");
    providers(project, bedrock("eu-west-1"));
    const out = providers(project, ["--reset"]);
    expect(out).not.toContain("AWS_PROFILE stays");
    expect(existsSync(join(project, ".claude", "settings.local.json"))).toBe(false);
  });

  test("each conflict names its file, and following its step clears it", () => {
    const project = install("claude");
    providers(project, bedrock("eu-west-1", "--mark-done", "bedrock-model-access"));
    const issue = (env: NodeJS.ProcessEnv) => {
      const shown = run(["config", "providers", "--project-dir", project, "--show", "--json"], project, env);
      expect(shown.status, shown.stdout + shown.stderr).toBe(0);
      return (JSON.parse(shown.stdout).data.issues as { id: string; message: string; remediation: string }[])
        .filter((item) => item.id.startsWith("provider-claude-"));
    };
    // Above the person's file: the organization's managed settings. Writing the
    // answer again cannot change them, so the step never says to.
    const managed = join(temp("aidlc-t294-managed-"), "managed-settings.json");
    writeFileSync(managed, `${JSON.stringify({ env: { AWS_REGION: "ap-southeast-2" } })}\n`);
    const managedEnv = hostFree({ AIDLC_MANAGED_SETTINGS_PATH: managed });
    const [above] = issue(managedEnv);
    expect(above.id).toBe("provider-claude-managed-override");
    expect(above.message).toContain(managed);
    expect(above.message + above.remediation).not.toContain("config providers");
    providers(project, bedrock("eu-west-1"), managedEnv);
    expect(issue(managedEnv).map((item) => item.id)).toEqual(["provider-claude-managed-override"]);
    writeFileSync(managed, `${JSON.stringify({ env: { AWS_REGION: "eu-west-1" } })}\n`);
    expect(issue(managedEnv)).toEqual([]);
    // Below it: the team's shared settings.json. Its step writes the person's
    // file, which Claude Code reads first, and the row goes.
    rmSync(join(project, ".claude", "settings.local.json"));
    const settingsPath = join(project, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    Object.assign(settings.env, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    const [below] = issue(hostFree());
    expect(below.id).toBe("provider-claude-settings");
    expect(below.message).toContain("AWS_REGION in .claude/settings.json does not match the recorded Amazon Bedrock answer");
    expect(below.remediation).toContain("config providers to write the recorded answer to .claude/settings.local.json");
    providers(project, bedrock("eu-west-1"));
    expect(issue(hostFree())).toEqual([]);
    // The team's own values stay theirs.
    expect(envOf(project, "settings.json")).toEqual(expect.objectContaining({ AWS_REGION: "us-east-1" }));
    // Lowest: the environment Claude Code starts in.
    delete settings.env.CLAUDE_CODE_USE_BEDROCK;
    delete settings.env.AWS_REGION;
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    rmSync(join(project, ".claude", "settings.local.json"));
    const shellEnv = hostFree({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" });
    const [shell] = issue(shellEnv);
    expect(shell.message).toContain(
      "AWS_REGION in the environment Claude Code starts in does not match the recorded Amazon Bedrock answer",
    );
    providers(project, bedrock("eu-west-1"), shellEnv);
    expect(issue(shellEnv)).toEqual([]);
  });

  test("a dry run writes nothing, and a file AI-DLC cannot edit is a note, not a refusal", () => {
    const project = install("claude");
    const localPath = join(project, ".claude", "settings.local.json");
    writeFileSync(localPath, `${JSON.stringify({ env: { MY_OWN: "kept" } }, null, 2)}\n`);
    const before = readFileSync(localPath);
    const dry = run(
      ["config", "providers", "--project-dir", project, ...bedrock("eu-west-1"), "--dry-run", "--yes"],
      project,
      hostFree(),
    );
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    expect(readFileSync(localPath)).toEqual(before);
    writeFileSync(localPath, "{ not json\n");
    const out = providers(project, bedrock("eu-west-1"));
    expect(out).toContain(
      "Could not write your Amazon Bedrock settings to .claude/settings.local.json (it is not a JSON object AI-DLC can edit); " +
        "fix that file, then run",
    );
    expect(recorded(project)).toEqual(expect.objectContaining({ provider: "amazon-bedrock", region: "eu-west-1" }));
    expect(readFileSync(localPath, "utf-8")).toBe("{ not json\n");
    // The same answer once the file is fixed is written.
    writeFileSync(localPath, `${JSON.stringify({ env: { MY_OWN: "kept" } }, null, 2)}\n`);
    expect(providers(project, bedrock("eu-west-1"))).not.toContain("providers configuration unchanged");
    expect(envOf(project, "settings.local.json")).toEqual({
      MY_OWN: "kept",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-west-1",
    });
  });
});
