// covers: tool:aidlc-init, function:postApplyOutstandingActions

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { readConfigDiagnosticRecords } from "../../core/tools/aidlc-config-diagnostics.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const CLAUDE_RELEASE = join(REPO_ROOT, "dist-release", "claude");
const COPILOT_RELEASE = join(REPO_ROOT, "dist-release", "copilot");
const CODEX_RELEASE = join(REPO_ROOT, "dist-release", "codex");
const temporary: string[] = [];

afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

function writeExecutable(path: string): void {
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function hookPathEnv(
  command: "aidlc" | null,
  interactive: boolean,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const bin = temp("aidlc-t296-hook-path-");
  if (process.platform === "win32") {
    writeFileSync(
      join(bin, "powershell.cmd"),
      `@echo off\r\necho ${bin}\r\nexit /b 0\r\n`,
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
    AIDLC_RUNTIME_ROOT: join(REPO_ROOT, "dist-release"),
    ...(interactive ? { AIDLC_TEST_CONFIG_TTY: "1" } : {}),
    ...extra,
  };
}

function project(prefix: string): string {
  const path = temp(prefix);
  mkdirSync(join(path, ".git"));
  return path;
}

function scaffoldArgs(path: string, extra: string[] = []): string[] {
  return [
    "config",
    "--project-dir",
    path,
    "--from",
    CLAUDE_RELEASE,
    "--harness",
    "claude",
    "--mcp",
    "none",
    "--yes",
    ...extra,
  ];
}

// The walk is offered to `aidlc config` without --yes; --yes asks nothing.
function walkArgs(path: string): string[] {
  return scaffoldArgs(path).filter((arg) => arg !== "--yes");
}

function run(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input = "",
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(BUN, [INIT, ...args], {
    cwd,
    env: {
      ...process.env,
      ...env,
      // Feed the forced-TTY fixture through its scripted-answer seam. Runtime
      // re-probes on Windows must not share a redirected dialogue pipe.
      AIDLC_TEST_CONFIG_INPUT: input,
    },
    stdio: ["ignore", "pipe", "pipe"],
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

function setupRows(output: string): string[] {
  return output.split(/\r?\n/).filter((line) =>
    /^\s+\[(?:ok|needs)\]/.test(line)
  );
}

describe("t296 first-run config setup walk", () => {
  test("fresh scaffold renders eight rows, one gate, and decline changes no section state", () => {
    const path = project("aidlc-t296-map-decline-");
    const result = run(
      walkArgs(path),
      path,
      hookPathEnv(null, true),
      "n\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Setup check - 3 of 8 sections need you.");
    expect(setupRows(result.stdout)).toHaveLength(8);
    for (const label of [
      "Harnesses",
      "Models",
      "Trust",
      "Flags",
      "Project",
      "Runtime",
      "Providers",
      "Workspace",
    ]) {
      expect(setupRows(result.stdout).some((line) => line.includes(label))).toBe(true);
    }
    expect(setupRows(result.stdout).find((line) => line.includes("Workspace")))
      .toContain("[ok]");
    expect(setupRows(result.stdout).find((line) => line.includes("Runtime")))
      .toContain("[needs]");
    expect(setupRows(result.stdout).find((line) => line.includes("Providers")))
      .toContain("[needs]");
    // A scaffold records no model policy, so every agent would silently inherit
    // the session's effort. The row says so and the walk offers the section.
    expect(setupRows(result.stdout).find((line) => line.includes("Models")))
      .toContain("[needs]");
    expect(result.stdout).toContain(
      "no recorded policy; agents inherit your session model and effort",
    );
    expect(result.stdout.match(/Fix the 3 sections that need you now\?/g))
      .toHaveLength(1);
    expect(result.stdout).not.toContain("Outstanding actions:");
    expect(result.stdout).toContain("Setup complete. 3 actions still need you");
    expect(result.stdout).toContain(
      "runtime      bun .claude/tools/aidlc.ts config runtime",
    );
    expect(result.stdout).toContain(
      "models       " + withCopyLaunchOptions("bun .claude/tools/aidlc.ts config models"),
    );
    expect(result.stdout).toContain(
      "providers    " + withCopyLaunchOptions("bun .claude/tools/aidlc.ts config providers"),
    );
    expect(result.stdout.match(/aidlc is absent from the non-interactive hook PATH/g))
      .toHaveLength(1);
    expect(result.stdout.match(/no recorded answers; provider access unverified/g))
      .toHaveLength(1);
    const records = readConfigDiagnosticRecords(join(path, ".claude"));
    expect(records.runtime).toBeNull();
    expect(records.providers).toBeNull();
    expect(records.trust).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("--yes at a terminal asks nothing: the map and what still needs the person, and no section answer chosen", () => {
    // "y" would walk the sections if the question were put; it must not be.
    const path = project("aidlc-t296-yes-asks-nothing-");
    const codex = project("aidlc-t296-yes-asks-nothing-codex-");
    const runs = [
      { root: join(path, ".claude"), result: run(scaffoldArgs(path), path, hookPathEnv(null, true), "y\n") },
      // The refresh `aidlc update` names: `aidlc config --yes` in a set-up project.
      {
        root: join(path, ".claude"),
        result: run(["config", "--project-dir", path, "--from", CLAUDE_RELEASE, "--yes"], path, hookPathEnv(null, true), "y\n"),
      },
      {
        root: join(codex, ".codex"),
        result: run(
          ["config", "--project-dir", codex, "--from", CODEX_RELEASE, "--harness", "codex", "--mcp", "none", "--yes"],
          codex,
          hookPathEnv(null, true),
          "y\n",
        ),
      },
    ];
    for (const { root, result } of runs) {
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toMatch(/Setup check - \d of 8 sections needs? you\./);
      expect(result.stdout).not.toContain("Fix the");
      expect(result.stdout).toMatch(/Setup complete\. \d actions? still needs? you/);
      expect(result.stdout).toMatch(/providers\s+bun --config=(\.\w+)\/tools\/aidlc-bunfig\.toml --no-env-file \1\/tools\/aidlc\.ts config providers/);
      expect(readConfigDiagnosticRecords(root).providers).toBeNull();
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // GitHub Copilot's tree writes its launch's config argument in double quotes,
  // and config's own follow-up lines for that tree are spelled the same way.
  test("on a GitHub Copilot project, config's follow-up lines name Copilot's own launch", () => {
    const path = project("aidlc-t296-copilot-launch-");
    const result = run(
      ["config", "--project-dir", path, "--from", COPILOT_RELEASE, "--harness", "copilot", "--mcp", "none", "--yes"],
      path,
      hookPathEnv(null, true),
      "y\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bbun "--config=\.aidlc\/tools\/aidlc-bunfig\.toml" --no-env-file \.aidlc\/tools\/aidlc\.ts config /);
    expect(result.stdout).not.toContain("bun --config=.aidlc/");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a Bedrock-oriented harness defaults to keeping the current provider", () => {
    const path = project("aidlc-t296-walk-unchanged-");
    const env = hookPathEnv("aidlc", true, {
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
    });
    // Decline the walk, then drive the section directly: the walk opens the
    // model-preset step first, and its output would be scored by the
    // no-vendor-names assertions below that only the provider menu owns.
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    const result = run(
      ["config", "providers", "--project-dir", path, "--harness", "claude"],
      path,
      env,
      "1\ny\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "1. keep current     inherit the provider already configured in the harness (default)",
    );
    expect(result.stdout).toContain(
      "2. amazon-bedrock   write the AWS region and profile to settings.local.json, just for you",
    );
    expect(result.stdout).not.toContain("builtin");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).providers)
      .toEqual(expect.objectContaining({ provider: "current" }));
    expect(result.stdout).not.toMatch(/\d\. other\b/);
    expect(result.stdout).not.toContain("Using other provider setup");
    for (const vendor of ["Anthropic", "OpenAI", "Vertex", "subscription"]) {
      expect(result.stdout).not.toContain(vendor);
    }
    expect(result.stdout).toContain(
      "Keeping the current harness provider; attributable AI-DLC Bedrock overrides will be removed when present, and other provider settings will be kept.",
    );
    expect(result.stdout).not.toContain("Manual provider setup complete?");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("provider re-entry preserves a recorded other answer and its pending action", () => {
    const path = project("aidlc-t296-walk-other-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    const dataPath = join(path, ".claude", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = {
      schemaVersion: 1,
      provider: "other",
      acknowledged: true,
      pendingActions: [{
        id: "non-bedrock-provider-configuration",
        status: "pending",
      }],
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);

    const result = run(
      ["config", "providers", "--project-dir", path, "--harness", "claude"],
      path,
      env,
      "1\n\ny\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("recorded: other; default");
    expect(result.stdout).toContain(
      "  Configure the selected non-Bedrock provider in the harness.\n  Is this done? [y/N]:",
    );
    expect(result.stdout).not.toContain("non-bedrock-provider-configuration");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).providers).toEqual({
      schemaVersion: 1,
      provider: "other",
      acknowledged: true,
      pendingActions: [{
        id: "non-bedrock-provider-configuration",
        status: "pending",
      }],
    });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro's providers section asks nothing and records nothing", () => {
    const path = project("aidlc-t296-walk-kiro-managed-");
    const env = hookPathEnv("aidlc", true, {
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
    });
    const kiroScaffold = [
      "config",
      "--project-dir",
      path,
      "--from",
      join(REPO_ROOT, "dist-release", "kiro"),
      "--harness",
      "kiro-v2",
      "--mcp",
      "none",
      "--yes",
    ];
    expect(run(kiroScaffold, path, env, "n\n").status).toBe(0);
    const section = run(
      ["config", "providers", "--project-dir", path, "--harness", "kiro-v2"],
      path,
      env,
    );
    expect(section.status, section.stdout + section.stderr).toBe(0);
    expect(section.stdout).toContain(
      "Model access comes with Kiro CLI; AI-DLC configures no model provider for it.",
    );
    expect(section.stdout).toContain("Nothing to answer");
    expect(section.stdout).not.toContain("Provider [");
    expect(section.stdout).not.toContain("builtin");
    expect(section.stdout).not.toContain("amazon-bedrock");
    expect(readConfigDiagnosticRecords(join(path, ".kiro")).providers).toBeNull();
    // The fact is human prose only: `--json` must stay one parseable object and
    // `--quiet` one line, and a non-TTY caller gets the same answer without a
    // usage error.
    const asJson = run(
      ["config", "providers", "--project-dir", path, "--harness", "kiro-v2", "--json"],
      path,
      env,
    );
    expect(asJson.status, asJson.stdout + asJson.stderr).toBe(0);
    expect(asJson.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(asJson.stdout)).toEqual(expect.objectContaining({
      ok: true,
      message: "providers needs no answer for kiro-v2; its model access is harness-managed",
    }));
    const quiet = run(
      ["config", "providers", "--project-dir", path, "--harness", "kiro-v2", "--quiet"],
      path,
      env,
    );
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout.trim().split("\n")).toEqual([
      "providers needs no answer for kiro-v2; its model access is harness-managed",
    ]);
    const nonTty = run(
      ["config", "providers", "--project-dir", path, "--harness", "kiro-v2"],
      path,
      hookPathEnv("aidlc", false),
    );
    expect(nonTty.status, nonTty.stdout + nonTty.stderr).toBe(0);
    expect(nonTty.stdout).toContain("Nothing to answer");
    expect(nonTty.stdout).not.toContain("non-interactive providers configuration requires");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a subscription harness needs no provider answer and is not chased for one", () => {
    const path = project("aidlc-t296-kiro-managed-");
    // Credentials present on purpose: on Kiro they say nothing about which model
    // the harness uses, so the row must still read [ok] and Bedrock must not lead.
    const env = hookPathEnv("aidlc", true, {
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
    });
    const result = run(
      [
        "config",
        "--project-dir",
        path,
        "--from",
        join(REPO_ROOT, "dist-release", "kiro"),
        "--harness",
        "kiro-v2",
        "--mcp",
        "none",
        "--yes",
      ],
      path,
      env,
      "n\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(setupRows(result.stdout).find((line) => line.includes("Providers")))
      .toContain("[ok]");
    expect(result.stdout).toContain(
      "model access comes with Kiro CLI; nothing for AI-DLC to configure",
    );
    expect(result.stdout).not.toContain("provider access unverified");
    expect(result.stdout).not.toContain("Choose and configure a model provider");
    expect(result.stdout).not.toContain("config providers");
    // Never asked, so detected AWS credentials cannot mislead the answer.
    expect(result.stdout).not.toContain("Provider [");
    expect(readConfigDiagnosticRecords(join(path, ".kiro")).providers).toBeNull();

    // Close the model-policy row so a provider chase cannot hide in another gate.
    const models = run([
      "config", "models", "--project-dir", path, "--preset", "balanced", "--yes",
    ], path, env);
    expect(models.status, models.stdout + models.stderr).toBe(0);
    const dataPath = join(path, ".kiro", "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(dataPath, "utf-8"));
    data.providers = {
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-west-2",
      pendingActions: [
        { id: "bedrock-model-access", status: "pending" },
        { id: "kiro-ide-chat-model", status: "pending" },
      ],
    };
    writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
    const walk = run(["config", "--project-dir", path], path, env);
    expect(walk.status, walk.stdout + walk.stderr).toBe(0);
    const providers = setupRows(walk.stdout).find((line) => line.includes("Providers"));
    expect(providers).toContain("[ok]");
    expect(providers).toContain(
      "model access comes with Kiro CLI; nothing for AI-DLC to configure",
    );
    expect(walk.stdout).not.toContain("Fix the");
    expect(walk.stdout).not.toContain("config providers");
    expect(walk.stdout).not.toContain("Provider [");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Copilot: the Trust row and step name VS Code's switches and leave CLI trust to Copilot's own prompt", () => {
    const path = project("aidlc-t296-copilot-trust-");
    const copilotHome = temp("aidlc-t296-copilot-home-");
    const configPath = join(copilotHome, "config.json");
    const env = hookPathEnv("aidlc", true, { COPILOT_HOME: copilotHome });
    const vsCode =
      "In VS Code, hooks also need a trusted folder and Chat: Use Hooks on (your organization can switch it off); AI-DLC cannot see either.";
    const remember = 'choose "Yes, and remember this folder for future sessions"';
    const trustRow = (stdout: string) => setupRows(stdout).find((line) => line.includes("Trust"));
    const step = () =>
      run(["config", "trust", "--project-dir", path, "--harness", "copilot"], path, env, "y\n");

    // No CLI config yet: nothing to flag, but the row does not call it ready.
    const scaffold = run(
      ["config", "--project-dir", path, "--from", COPILOT_RELEASE, "--harness", "copilot", "--mcp", "none", "--yes"],
      path,
      env,
      "n\n",
    );
    expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
    expect(trustRow(scaffold.stdout)).toBe(
      "    [ok]     Trust       no Copilot CLI config yet (the CLI asks to trust the folder on its first run); in VS Code, check the folder is trusted and Chat: Use Hooks is on",
    );
    const absent = step();
    expect(absent.stdout).toContain(vsCode);
    expect(absent.stdout).toContain(`headless copilot -p runs included), run copilot in this folder once and ${remember}`);
    expect(existsSync(configPath)).toBe(false);

    // The CLI has not trusted it: flagged, and the step names the CLI's own
    // prompt. Trusting a folder lets its code run, so AI-DLC never edits the
    // CLI's config, whatever it is answered.
    const original = `{\n  "trustedFolders": [${JSON.stringify(join(copilotHome, "elsewhere"))}]\n}\n`;
    writeFileSync(configPath, original);
    const untrusted = run(["config", "--project-dir", path], path, env, "n\n");
    expect(untrusted.status, untrusted.stdout + untrusted.stderr).toBe(0);
    expect(trustRow(untrusted.stdout)).toBe("    [needs]  Trust       Copilot CLI has not trusted this folder");
    expect(untrusted.stdout).toContain("trust        bun .aidlc/tools/aidlc.ts config trust");
    const named = step();
    expect(named.status, named.stdout + named.stderr).toBe(0);
    expect(named.stdout).toContain(vsCode);
    expect(named.stdout).toContain(`The Copilot CLI has not trusted this folder. To trust it, run copilot in this folder once and ${remember}.`);
    expect(named.stdout).not.toContain("[y/N]");
    expect(readFileSync(configPath, "utf-8")).toBe(original);

    // Trusted (a folder above the project counts).
    writeFileSync(configPath, JSON.stringify({ trustedFolders: [join(path, "..")] }));
    const after = run(["config", "--project-dir", path], path, env, "n\n");
    expect(after.status, after.stdout + after.stderr).toBe(0);
    expect(trustRow(after.stdout)).toBe(
      "    [ok]     Trust       no Copilot CLI trust issue; in VS Code, check the folder is trusted and Chat: Use Hooks is on",
    );
    expect(step().stdout).toContain("The Copilot CLI already trusts this folder");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex: the Trust row and step name Codex's own hook trust, apart from AI-DLC's review", () => {
    const path = project("aidlc-t296-codex-trust-");
    const home = temp("aidlc-t296-codex-home-");
    const env = hookPathEnv("aidlc", true, { HOME: home, CODEX_HOME: home });
    const unmet = "Codex has not trusted this project's hooks yet";
    const step = "start Codex in the project folder and choose Trust all and continue when it asks about hooks";

    const scaffold = run(
      ["config", "--project-dir", path, "--from", CODEX_RELEASE, "--harness", "codex", "--yes"],
      path,
      env,
      "n\n",
    );
    expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
    expect(setupRows(scaffold.stdout).find((line) => line.includes("Trust"))).toBe(
      `    [needs]  Trust       ${unmet}`,
    );
    expect(scaffold.stdout).toContain(`trust        ${step}`);
    expect(scaffold.stdout).not.toContain("config trust");

    // The trust section says Codex's step first, so its own review question
    // never reads as that step.
    const section = run(["config", "trust", "--project-dir", path, "--harness", "codex"], path, env, "n\n");
    expect(section.status, section.stdout + section.stderr).toBe(0);
    const said = section.stdout.indexOf(`${unmet}: ${step}.`);
    const asked = section.stdout.indexOf("Separately, record that you reviewed");
    expect(said, section.stdout).toBeGreaterThanOrEqual(0);
    expect(asked, section.stdout).toBeGreaterThan(said);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an acknowledged trust status reads as acknowledged in the Trust row", () => {
    const path = project("aidlc-t296-trust-acknowledged-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    const recorded = run(["config", "trust", "--project-dir", path, "--acknowledge", "--yes"], path, env);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const rerun = run(["config", "--project-dir", path], path, env, "n\n");
    expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
    expect(setupRows(rerun.stdout).find((line) => line.includes("Trust"))).toBe("    [ok]     Trust       acknowledged");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an incomplete workspace shell is reported once, never walked, with the command that rebuilds it", () => {
    const path = project("aidlc-t296-shell-missing-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    // Reproduce a partial copy: the harness tree arrived, the workspace did not.
    rmSync(join(path, "aidlc"), { recursive: true, force: true });
    // "y" would accept the gate if one were offered; it must not be.
    const rerun = run(
      ["config", "--project-dir", path],
      path,
      env,
      "y\n",
    );
    expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
    expect(setupRows(rerun.stdout).find((line) => line.includes("Workspace")))
      .toContain("[needs]");
    expect(rerun.stdout).toContain(
      "aidlc/spaces/default/memory/ is missing; the shell is incomplete",
    );
    // One defect, one row: the Trust section's own `workspace-root-missing`
    // issue is folded into the Workspace row instead of flagging Trust too.
    expect(setupRows(rerun.stdout).find((line) => line.includes("Trust")))
      .toContain("[ok]");
    expect(rerun.stdout).toContain("Setup check - 3 of 8 sections need you.");
    // Reported, never walked: while the shell is incomplete no gate is offered,
    // because every walkable section would fail on the missing directory or,
    // with no-op answers, rebuild nothing.
    expect(rerun.stdout).not.toContain("Fix the");
    expect(rerun.stdout).toContain(
      "The workspace shell is incomplete, so no section is walked until it is rebuilt",
    );
    // A bare `aidlc config` would rerun this very command. This is a Bun-invoking
    // projection, which has no installed runtime to refresh from, so the rebuild
    // also fetches the copy runtime for its release, never the native bytes that
    // would swap its channel.
    expect(rerun.stdout).toMatch(
      /workspace\s+bun \.claude\/tools\/aidlc\.ts config --harness claude --download/,
    );
    expect(rerun.stdout).not.toMatch(/^\s+trust\s+/m);
    // The trust issue itself names the same rebuild, not the bare rerun.
    const trust = run(
      ["config", "trust", "--project-dir", path, "--show", "--json"],
      path,
      env,
    );
    expect(trust.status, trust.stdout + trust.stderr).toBe(0);
    const issues = JSON.parse(trust.stdout).data.issues as Array<{
      id: string;
      remediation: string;
    }>;
    expect(issues.map((issue) => issue.id)).toEqual(["workspace-root-missing"]);
    expect(issues[0].remediation).toContain(
      "bun .claude/tools/aidlc.ts config --harness claude --download",
    );
    expect(issues[0].remediation).not.toContain("Run aidlc config to restore");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a shell missing only its memory dir keeps the Workspace row through an accepted walk", () => {
    const path = project("aidlc-t296-memory-missing-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    // Only the default space's memory dir is gone: the `aidlc/` root exists, so
    // Trust has nothing to say and the record-only children would succeed as
    // no-ops without rebuilding anything. The closing ledger used to recompute
    // itself without the shell and lose the Workspace row here.
    rmSync(join(path, "aidlc", "spaces", "default", "memory"), {
      recursive: true,
      force: true,
    });
    const rerun = run(
      ["config", "--project-dir", path],
      path,
      env,
      "y\n\n\n2\n",
    );
    expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
    expect(setupRows(rerun.stdout).find((line) => line.includes("Workspace")))
      .toContain("[needs]");
    expect(setupRows(rerun.stdout).find((line) => line.includes("Trust")))
      .toContain("[ok]");
    expect(rerun.stdout).toContain("Setup check - 3 of 8 sections need you.");
    expect(rerun.stdout).not.toContain("Fix the");
    expect(rerun.stdout).toMatch(
      /workspace\s+bun \.claude\/tools\/aidlc\.ts config --harness claude/,
    );
    expect(existsSync(join(path, "aidlc", "spaces", "default", "memory"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("yes walks models then providers, applies answers without double confirm, and closes clean", () => {
    const path = project("aidlc-t296-walk-provider-");
    const env = hookPathEnv("aidlc", true, {
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
    });
    // Models is walked first: settings layer, then 1 to pick a preset, then
    // balanced. Providers follows with region and profile. Recording the preset
    // is the point of the walk: without it every agent inherits the session.
    const result = run(
      walkArgs(path),
      path,
      env,
      "\nproject\n1\nbalanced\n2\nus-west-2\ndev\ny\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Setup check - 2 of 8 sections need you.");
    expect(setupRows(result.stdout).find((line) => line.includes("Runtime")))
      .toContain("[ok]");
    expect(setupRows(result.stdout).find((line) => line.includes("Models")))
      .toContain("[needs]");
    expect(setupRows(result.stdout).find((line) => line.includes("Providers")))
      .toContain("[needs]");
    expect(result.stdout).toContain("Model policy for claude");
    expect(result.stdout).toContain("Provider [1]:");
    expect(result.stdout).not.toContain("Apply providers configuration changes?");
    expect(result.stdout).not.toContain("Runtime configuration for");
    expect(result.stdout).not.toContain("Trust configuration for");
    expect(result.stdout).not.toContain("Outstanding actions:");
    const runtimeDiagnostic = result.stdout.includes("Setup complete. 0 actions still need you")
      ? ""
      : run(
          ["config", "runtime", "--show", "--json", "--project-dir", path, "--harness", "claude"],
          path,
          env,
        );
    expect(result.stdout, runtimeDiagnostic && JSON.stringify(runtimeDiagnostic))
      .toContain("Setup complete. 0 actions still need you");
    // The recorded preset is what closes the row; a declined walk would leave it
    // open and the ledger would name the command instead.
    expect(readFileSync(join(path, "aidlc.settings.json"), "utf-8"))
      .toContain('"preset": "balanced"');

    const records = readConfigDiagnosticRecords(join(path, ".claude"));
    expect(records.providers).toEqual(expect.objectContaining({
      provider: "amazon-bedrock",
      region: "us-west-2",
      pendingActions: [
        { id: "bedrock-model-access", status: "done" },
      ],
    }));
    expect(records.providers).not.toHaveProperty("profile");
    // The answer is the person's own (#2712): their git-ignored file, never the
    // shared settings.json, and the shared record keeps no profile.
    const settings = readFileSync(join(path, ".claude", "settings.local.json"), "utf-8");
    expect(settings).toContain('"AWS_REGION": "us-west-2"');
    expect(settings).toContain('"AWS_PROFILE": "dev"');
    expect(readFileSync(join(path, ".claude", "settings.json"), "utf-8")).not.toContain("AWS_PROFILE");

    const rerun = run(
      [
        "config",
        "--project-dir",
        path,
        "--from",
        CLAUDE_RELEASE,
        "--yes",
      ],
      path,
      env,
    );
    expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
    expect(rerun.stdout).toContain("Setup check - 0 of 8 sections need you.");
    expect(setupRows(rerun.stdout)).toHaveLength(8);
    expect(rerun.stdout).not.toContain("Fix the");

    const runtimeWalk = run(
      [
        "config",
        "--project-dir",
        path,
        "--from",
        CLAUDE_RELEASE,
      ],
      path,
      hookPathEnv(null, true),
      "\n",
    );
    expect(runtimeWalk.status, runtimeWalk.stdout + runtimeWalk.stderr).toBe(0);
    expect(runtimeWalk.stdout).toContain("Setup check - 1 of 8 sections needs you.");
    expect(runtimeWalk.stdout).not.toContain("Outstanding actions:");
    expect(runtimeWalk.stdout).toContain("Setup complete. 1 action still needs you");
    expect(runtimeWalk.stdout).toContain(
      "Full diagnostics: " + withCopyLaunchOptions("bun .claude/tools/aidlc.ts config runtime --show"),
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("re-entering a recorded Bedrock answer preserves its defaults and pending state", () => {
    const path = project("aidlc-t296-recorded-bedrock-");
    const env = hookPathEnv("aidlc", true, {
      AWS_ACCESS_KEY_ID: "test-access",
      AWS_SECRET_ACCESS_KEY: "test-secret",
      AWS_REGION: "us-east-2",
    });
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    expect(run([
      "config",
      "models",
      "--project-dir",
      path,
      "--project",
      "--preset",
      "balanced",
      "--yes",
    ], path, env).status).toBe(0);
    const configured = run([
      "config",
      "providers",
      "--project-dir",
      path,
      "--provider",
      "amazon-bedrock",
      "--region",
      "eu-west-1",
      "--profile",
      "team",
      "--yes",
    ], path, env);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    const beforeRecord = readConfigDiagnosticRecords(join(path, ".claude")).providers;
    const settingsPath = join(path, ".claude", "settings.json");
    const beforeSettings = readFileSync(settingsPath);

    const walked = run(
      ["config", "--project-dir", path],
      path,
      env,
      "\n\n\n\n\n",
    );
    expect(walked.status, walked.stdout + walked.stderr).toBe(0);
    expect(walked.stdout).toContain(
      "2. amazon-bedrock   write the AWS region and profile to settings.local.json, just for you (recorded: eu-west-1, team; default)",
    );
    expect(walked.stdout).toContain("Provider [2]:");
    expect(walked.stdout).toContain("AWS region [eu-west-1]:");
    expect(walked.stdout).toContain("AWS profile [team]:");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).providers)
      .toEqual(beforeRecord);
    expect(readFileSync(settingsPath)).toEqual(beforeSettings);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  describe("a pending provider step is named by what it asks, not by its id", () => {
    const label =
      "Verify Amazon Bedrock model access in the recorded region and confirm the AWS principal has bedrock:InvokeModel permission.";

    test.each([
      { answer: "n", status: "pending" },
      { answer: "y", status: "done" },
    ])("Bedrock on Claude Code, answered $answer: the step is $status", ({ answer, status }) => {
      const path = project("aidlc-t296-step-words-");
      const env = hookPathEnv("aidlc", true);
      expect(run(scaffoldArgs(path), path, env).status).toBe(0);
      // Provider, region, profile, the step, then the apply question.
      const result = run(
        ["config", "providers", "--project-dir", path, "--harness", "claude"],
        path,
        env,
        `2\nus-west-2\ndev\n${answer}\ny\n`,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`  ${label}\n  Is this done? [y/N]:`);
      expect(result.stdout).not.toContain("bedrock-model-access");
      if (status === "pending") expect(result.stdout).toContain(`  Note: ${label}\n`);
      else expect(result.stdout).not.toContain(`Note: ${label}`);
      expect(readConfigDiagnosticRecords(join(path, ".claude")).providers?.pendingActions)
        .toEqual([{ id: "bedrock-model-access", status }]);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

    test("Codex, manual setup not complete: the id is only in the command that completes it", () => {
      const path = project("aidlc-t296-step-words-codex-");
      const home = temp("aidlc-t296-step-words-codex-home-");
      const env = hookPathEnv("aidlc", true, { HOME: home, CODEX_HOME: home });
      expect(run(
        ["config", "--project-dir", path, "--from", CODEX_RELEASE, "--harness", "codex", "--yes"],
        path,
        env,
      ).status).toBe(0);
      // No to the manual setup, no to the Bedrock step, then apply.
      const result = run(
        ["config", "providers", "--project-dir", path, "--harness", "codex"],
        path,
        env,
        "2\nus-west-2\ndev\nn\nn\ny\n",
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(
        "  The manual provider setup stays open. Complete it with --acknowledge or --mark-done codex-provider-configuration.\n",
      );
      expect(result.stdout.match(/codex-provider-configuration/g)).toHaveLength(1);
      // The manual step was just answered, so only the Bedrock step is asked.
      expect(result.stdout.match(/Is this done\?/g)).toHaveLength(1);
      expect(readConfigDiagnosticRecords(join(path, ".codex")).providers?.pendingActions)
        .toEqual(expect.arrayContaining([
          { id: "codex-provider-configuration", status: "pending" },
          { id: "bedrock-model-access", status: "pending" },
        ]));
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

    test("a --yes run prints the note without the id", () => {
      const path = project("aidlc-t296-step-words-yes-");
      const env = hookPathEnv("aidlc", false);
      expect(run(scaffoldArgs(path), path, env).status).toBe(0);
      const result = run(
        ["config", "providers", "--project-dir", path, "--provider", "amazon-bedrock", "--region", "us-west-2", "--yes"],
        path,
        env,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`  Note: ${label}\n`);
      expect(result.stdout).not.toContain("bedrock-model-access");
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

    test("--json keeps the id in its notes for a script", () => {
      const path = project("aidlc-t296-step-words-json-");
      const env = hookPathEnv("aidlc", false);
      expect(run(scaffoldArgs(path), path, env).status).toBe(0);
      const result = run(
        ["config", "providers", "--project-dir", path, "--provider", "amazon-bedrock", "--region", "us-west-2", "--yes", "--json"],
        path,
        env,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).data.diagnostics.notes).toContain(`bedrock-model-access: ${label}`);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  });

  test("non-TTY human output is byte-identical to the pre-walk completion", () => {
    // A short name: on Windows a project folder 75 characters deep gets
    // config's own warning that it is too deep for AI-DLC's records.
    const path = project("aidlc-t296-nontty-");
    const result = run(
      scaffoldArgs(path),
      path,
      hookPathEnv("aidlc", false),
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `configured ${path} for Claude Code ${AIDLC_VERSION}; ` +
        "next: open Claude Code in this project (if it is already open in this folder, exit it and start it " +
        "again) and run `/aidlc --doctor`\n",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("json, quiet, and dry-run never render the setup map", () => {
    const jsonProject = project("aidlc-t296-json-");
    const json = run(
      scaffoldArgs(jsonProject, ["--json"]),
      jsonProject,
      hookPathEnv("aidlc", true),
    );
    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect(() => JSON.parse(json.stdout)).not.toThrow();
    expect(json.stdout).not.toContain("Setup check -");

    const quietProject = project("aidlc-t296-quiet-");
    const quiet = run(
      scaffoldArgs(quietProject, ["--quiet"]),
      quietProject,
      hookPathEnv("aidlc", true),
    );
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout.trim().split("\n")).toHaveLength(1);
    expect(quiet.stdout).not.toContain("Setup check -");

    const dryProject = project("aidlc-t296-dry-");
    const dry = run(
      scaffoldArgs(dryProject, ["--dry-run"]),
      dryProject,
      hookPathEnv(null, true),
    );
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    expect(dry.stdout).not.toContain("Setup check -");
    expect(existsSync(join(dryProject, ".claude"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("section --show --quiet emits one line instead of the human report", () => {
    const path = project("aidlc-t296-show-quiet-");
    const env = hookPathEnv("aidlc", false);
    const scaffold = run(scaffoldArgs(path), path, env);
    expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
    const expected: Array<[string, string]> = [
      ["runtime", "runtime configuration for claude"],
      ["providers", "providers configuration for claude"],
      ["trust", "trust configuration for claude"],
      ["models", "model policy for claude"],
      ["flags", "flags configuration for claude"],
      ["project", "project configuration for claude"],
    ];
    for (const [section, line] of expected) {
      const quiet = run(
        ["config", section, "--project-dir", path, "--show", "--quiet"],
        path,
        env,
      );
      expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
      // One line, the same message the JSON result carries; the human report
      // (heading plus indented detail lines) must not leak under --quiet.
      expect(quiet.stdout.trimEnd().split(/\r?\n/), section).toEqual([line]);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("where a preset changes nothing, the Models row names the session and is never walked", () => {
    // On these hosts a preset or group effort changes nothing (Kiro takes only
    // one agent's own model and effort). The row says where the lever is,
    // counts as done, and never sends the person into the models wizard or the
    // closing list.
    const hosts = [
      ["copilot", ".aidlc", "GitHub Copilot"],
      ["cursor", ".cursor", "Cursor"],
      ["kiro-ide", ".kiro", "Kiro"],
    ] as const;
    const env = hookPathEnv("aidlc", true);
    for (const [harness, dir, product] of hosts) {
      const path = project(`aidlc-t296-session-models-${harness}-`);
      const args = [
        "config", "--project-dir", path, "--from", join(REPO_ROOT, "dist-release", harness),
        "--harness", typedHarnessName(harness), "--mcp", "none", "--yes",
      ];
      const fresh = run(args, path, env, "n\n");
      expect(fresh.status, fresh.stdout + fresh.stderr).toBe(0);
      const models = setupRows(fresh.stdout).find((line) => line.includes("Models"));
      expect(models, harness).toContain("[ok]");
      expect(models, harness).toContain(
        `every agent uses your ${product} session's model and effort${
          harness === "kiro-ide" ? " unless a model or effort is set for that agent" : ""
        }`,
      );
      expect(models, harness).not.toContain("does not apply");
      // No provider answer on these hosts is the session's own model access,
      // so the Providers row reads like the Models row, never "needs".
      const providers = setupRows(fresh.stdout).find((line) => line.includes("Providers"));
      expect(providers, harness).toContain("[ok]");
      expect(providers, harness).not.toContain("provider access unverified");
      expect(providers, harness).toContain(
        harness === "kiro-ide"
          ? "model access comes with Kiro; nothing for AI-DLC to configure"
          : harness === "cursor"
          ? "model access comes with your Cursor session; to use your own Amazon Bedrock access in the Cursor IDE instead, run `"
          : `model access comes with your ${product} session; to use your own Amazon Bedrock access instead, run \``,
      );
      // The closing ledger agrees with the row: no provider action is owed.
      expect(fresh.stdout, harness).not.toContain("Choose and configure a model provider");
      expect(fresh.stdout, harness).not.toMatch(/^\s*providers\s{2,}\S.*config providers\s*$/m);
      expect(fresh.stdout, harness).not.toContain("config models");
      expect(fresh.stdout, harness).not.toContain("Models [Enter keep everything");
      expect(existsSync(join(path, "aidlc.settings.json")), harness).toBe(false);

      // A team's recorded preset (often for teammates on other harnesses) is
      // named so nobody reads it as applied here.
      writeFileSync(join(path, "aidlc.settings.json"), `${JSON.stringify({
        schemaVersion: 1,
        models: { schemaVersion: 1, preset: "balanced" },
      }, null, 2)}\n`);
      const rerun = run(["config", "--project-dir", path], path, env, "n\n");
      expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
      expect(setupRows(rerun.stdout).find((line) => line.includes("Models")), harness)
        .toContain(
          `[ok]     Models      every agent uses your ${product} session's model and effort${
            harness === "kiro-ide" ? " unless a model or effort is set for that agent" : ""
          }; the recorded balanced preset does not apply here`,
        );
      expect(rerun.stdout, harness).not.toContain("config models");
      expect(readFileSync(join(path, dir, "tools", "data", "harness.json"), "utf-8"), harness)
        .toContain(`"productName": "${product}"`);
    }

    // The project's harness file cannot change which host the row names, nor
    // put escape sequences on the terminal.
    for (const [harness, dir, product, spoof] of [
      ["copilot", ".aidlc", "GitHub Copilot", "Cursor"],
      ["cursor", ".cursor", "Cursor", "GitHub Copilot"],
    ] as const) {
      const path = project(`aidlc-t296-session-models-name-${harness}-`);
      const scaffold = run([
        "config", "--project-dir", path, "--from", join(REPO_ROOT, "dist-release", harness),
        "--harness", typedHarnessName(harness), "--mcp", "none", "--yes",
      ], path, env, "n\n");
      expect(scaffold.status, scaffold.stdout + scaffold.stderr).toBe(0);
      const descriptorPath = join(path, dir, "tools", "data", "harness.json");
      const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
      for (const name of ["Copilot\u001b]0;owned\u0007\u001b[2J", spoof]) {
        descriptor.productName = name;
        writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
        const rerun = run(["config", "--project-dir", path], path, env, "n\n");
        expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
        expect(rerun.stdout, harness).not.toContain("\u001b");
        expect(rerun.stdout, harness).not.toContain("\u0007");
        expect(setupRows(rerun.stdout).find((line) => line.includes("Models")), harness)
          .toContain(`every agent uses your ${product} session's model and effort`);
      }
    }

    // Kiro CLI can carry a per-agent model, so its row still asks.
    const kiro = project("aidlc-t296-session-models-kiro-");
    const kiroRun = run([
      "config", "--project-dir", kiro, "--from", join(REPO_ROOT, "dist-release", "kiro"),
      "--harness", "kiro-v2", "--mcp", "none", "--yes",
    ], kiro, env, "n\n");
    expect(kiroRun.status, kiroRun.stdout + kiroRun.stderr).toBe(0);
    expect(setupRows(kiroRun.stdout).find((line) => line.includes("Models")))
      .toContain("[needs]  Models      no recorded policy; agents inherit your session model and effort");
    expect(kiroRun.stdout).toContain("models       " + withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config models"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Enter at Models is an answer: the next walk asks nothing about models", () => {
    const path = project("aidlc-t296-models-kept-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    const providers = run(
      ["config", "providers", "--project-dir", path, "--harness", "claude", "--provider", "current", "--yes"],
      path,
      env,
    );
    expect(providers.status, providers.stdout + providers.stderr).toBe(0);
    // The walk's gate, the settings layer, then Enter: keep everything.
    const first = run(["config", "--project-dir", path], path, env, "\n\n\n");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain("Setup check - 1 of 8 sections needs you.");
    expect(first.stdout).toContain("Fix the 1 section that needs you now?");
    expect(first.stdout).toContain(
      "Recorded the models answer in .claude/tools/data/harness.json. To undo: " + withCopyLaunchOptions("bun .claude/tools/aidlc.ts config models --reset --project --yes"),
    );
    expect(first.stdout).not.toContain("Apply model policy changes?");
    expect(first.stdout).toContain("Setup complete. 0 actions still need you");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).modelsAnswer).toEqual({ schemaVersion: 1, kept: true });
    expect(existsSync(join(path, "aidlc.settings.json"))).toBe(false);

    const second = run(["config", "--project-dir", path], path, env, "y\n");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("Setup check - 0 of 8 sections need you.");
    expect(setupRows(second.stdout).find((line) => line.includes("Models")))
      .toContain("[ok]     Models      agents inherit your session model and effort (your answer)");
    expect(second.stdout).not.toContain("Fix the");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("closed input at Models is no answer: nothing is recorded and setup still names models", () => {
    const path = project("aidlc-t296-models-closed-");
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env, "n\n").status).toBe(0);
    expect(run(
      ["config", "providers", "--project-dir", path, "--harness", "claude", "--provider", "current", "--yes"],
      path,
      env,
    ).status).toBe(0);
    // The walk's gate and the settings layer, then the input ends at Models.
    const walk = run(["config", "--project-dir", path], path, env, "\n\n");
    expect(walk.status, walk.stdout + walk.stderr).toBe(0);
    expect(walk.stdout).toContain("model policy unchanged");
    expect(walk.stdout).not.toContain("Recorded the models answer");
    expect(walk.stdout).toMatch(/^\s+models\s+bun --config=\.claude\/tools\/aidlc-bunfig\.toml --no-env-file \.claude\/tools\/aidlc\.ts config models/m);
    expect(readConfigDiagnosticRecords(join(path, ".claude")).modelsAnswer).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("--keep records the models answer for a script, and --reset is the way back", () => {
    const path = project("aidlc-t296-models-keep-flag-");
    // A terminal, so the refresh prints its map and ledger; --yes asks nothing.
    const env = hookPathEnv("aidlc", true);
    expect(run(scaffoldArgs(path), path, env).status).toBe(0);
    const keep = run(["config", "models", "--project-dir", path, "--keep", "--yes"], path, env);
    expect(keep.status, keep.stdout + keep.stderr).toBe(0);
    expect(keep.stdout).toContain("Recorded the models answer in .claude/tools/data/harness.json.");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).modelsAnswer).toEqual({ schemaVersion: 1, kept: true });
    const ledger = run(["config", "--project-dir", path, "--from", CLAUDE_RELEASE, "--yes"], path, env);
    expect(ledger.status, ledger.stdout + ledger.stderr).toBe(0);
    expect(ledger.stdout).not.toMatch(/^\s+models\s+bun/m);
    // A second keep has nothing to record.
    const again = run(["config", "models", "--project-dir", path, "--keep", "--yes"], path, env);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain("model policy unchanged");

    const reset = run(["config", "models", "--project-dir", path, "--reset", "--project", "--yes"], path, env);
    expect(reset.status, reset.stdout + reset.stderr).toBe(0);
    expect(reset.stdout).toContain("Cleared the models answer in .claude/tools/data/harness.json.");
    expect(readConfigDiagnosticRecords(join(path, ".claude")).modelsAnswer).toBeNull();
    const asked = run(["config", "--project-dir", path, "--from", CLAUDE_RELEASE, "--yes"], path, env);
    expect(asked.stdout).toMatch(/^\s+models\s+bun --config=\.claude\/tools\/aidlc-bunfig\.toml --no-env-file \.claude\/tools\/aidlc\.ts config models/m);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
