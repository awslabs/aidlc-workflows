// covers: tool:aidlc-init, function:probeHarnessCli, function:providerDoctorCheck, function:acquireRelease

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  probeHarnessCli,
  providerDoctorCheck,
} from "../../core/tools/aidlc-config-diagnostics.ts";
import { firstRunPathRemediation } from "../../core/tools/aidlc-init.ts";
import { acquireRelease, digest } from "../../core/tools/aidlc-release.ts";
import { quoteCommandArgument as quoteForShell } from "../../core/tools/aidlc-runtime-paths.ts";
import { serveReleaseFixture, writeReleaseFixture } from "../harness/release-fixture.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { doctorCommandLines, vscodeVisibleOutput } from "../harness/vscode-output-trim.ts";
import {
  canonicalPolicyPath,
  installedExecutablePath,
  machineTransactionRoot,
} from "../../core/tools/aidlc-install-paths.ts";
import {
  executePlan,
  transactionState,
  writeOperation,
} from "../../core/tools/aidlc-transaction.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const DIST = join(REPO_ROOT, "dist");
const DIST_RELEASE = join(REPO_ROOT, "dist-release");
const temporary: string[] = [];

afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

// Children never see the host's real machine install: a developer with
// `aidlc` installed would otherwise get every harness listed twice (the
// explicit AIDLC_RUNTIME_ROOT plus the active machine runtime).
const ISOLATED_MACHINE = temp("aidlc-t304-machine-");

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("AIDLC_") || name.startsWith("CLAUDE_") || name.startsWith("KIRO_")) {
      delete env[name];
    }
  }
  return {
    ...env,
    AIDLC_INSTALL_ROOT: join(ISOLATED_MACHINE, "share", "aidlc"),
    AIDLC_BIN_DIR: join(ISOLATED_MACHINE, "bin"),
    ...extra,
  };
}

function readmeCopyProject(): string {
  const project = temp("aidlc-t304-copy-");
  mkdirSync(join(project, ".git"));
  cpSync(join(DIST, "claude", ".claude"), join(project, ".claude"), {
    recursive: true,
  });
  cpSync(join(DIST, "claude", "aidlc"), join(project, "aidlc"), {
    recursive: true,
  });
  return project;
}

// Copy-channel bytes stamped as another release: the only field the pin
// comparison and the recovery read.
const OTHER_VERSION = "9.9.9";
function claudeSourceAt(version: string, tree = DIST): string {
  const root = temp("aidlc-t304-source-");
  cpSync(join(tree, "claude"), root, { recursive: true });
  const stampPath = join(root, ".claude", "tools", "data", "aidlc-stamp.json");
  const stamp = JSON.parse(readFileSync(stampPath, "utf-8"));
  writeFileSync(stampPath, `${JSON.stringify({ ...stamp, frameworkVersion: version }, null, 2)}\n`);
  return root;
}

function frameworkVersionOf(project: string): string {
  return JSON.parse(
    readFileSync(join(project, ".claude", "tools", "data", "aidlc-stamp.json"), "utf-8"),
  ).frameworkVersion;
}

function runCopied(
  project: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; harnessDir?: string; cwd?: string } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(
    BUN,
    [join(project, options.harnessDir ?? ".claude", "tools", "aidlc.ts"), ...args],
    {
      cwd: options.cwd ?? project,
      env: cleanEnv(options.env),
      input: options.input,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    },
  );
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function expectCopyChannelPurity(output: string): void {
  expect(output).not.toContain("Run: ");
  expect(output).not.toMatch(
    /(?:^|[\s`'"])aidlc (?:config|doctor|update|use|uninstall|version)(?:\s|[`'"]|$)/m,
  );
}

// A copy made the documented way: the whole runtime/<harness>/ root, so the
// project also has the shipped root files (.mcp.json, .gitignore).
function fullCopyProject(tree = DIST): string {
  const project = temp("aidlc-t304-full-copy-");
  mkdirSync(join(project, ".git"));
  cpSync(join(tree, "claude"), project, { recursive: true });
  return project;
}

function configuredFullCopy(): string {
  const project = fullCopyProject();
  const configured = runCopied(project, [
    "config", "project", "--mcp", "none", "--yes", "--from", join(DIST, "claude"),
  ]);
  if (configured.status !== 0) throw new Error(configured.stdout + configured.stderr);
  return project;
}

// A native projection configured once from the native tree, so it has a
// baseline; the explicit runtime root stands in for the installed release. Its
// machine is its own, since these tests install and register releases.
function configuredNativeProject(): { project: string; machine: NodeJS.ProcessEnv } {
  const root = temp("aidlc-t304-native-machine-");
  const machine = {
    AIDLC_INSTALL_ROOT: join(root, "share", "aidlc"),
    AIDLC_BIN_DIR: join(root, "bin"),
  };
  const project = fullCopyProject(DIST_RELEASE);
  const configured = runCopied(project, ["config", "project", "--mcp", "none", "--yes"], {
    env: { ...machine, AIDLC_RUNTIME_ROOT: DIST_RELEASE },
  });
  if (configured.status !== 0) throw new Error(configured.stdout + configured.stderr);
  return { project, machine };
}

function harnessJson(project: string): { project: { mcp: string } } {
  return JSON.parse(readFileSync(join(project, ".claude", "tools", "data", "harness.json"), "utf-8"));
}

// The dispatcher as a copied project prints it, with the copy launch's two Bun options.
const COPY_LAUNCH = withCopyLaunchOptions("bun .claude/tools/aidlc.ts");

function fixLine(output: string): string {
  const line = output.split("\n").find((item) => item.startsWith("fix: "));
  if (!line) throw new Error(`no fix line in:\n${output}`);
  return line.slice("fix: ".length);
}

// The fake verifier accepts the fixture's attestation bundle and nothing else.
const FAKE_GH = join(REPO_ROOT, "tests", "fixtures", "bin", process.platform === "win32" ? "gh.cmd" : "gh");

// A served release for the download tests. A server in this process cannot
// answer a child that blocks it, so these runs spawn asynchronously.
function releaseServer(version: string): { root: string; baseUrl: string; requests: string[]; stop(): void } {
  const root = temp("aidlc-t304-release-");
  writeReleaseFixture({ root, version, distributions: ["claude", "codex"] });
  const server = serveReleaseFixture(root);
  return { root, baseUrl: server.baseUrl, requests: server.requests, stop: () => server.stop() };
}

async function runAsync(
  command: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; input?: string },
): Promise<{ status: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: cleanEnv(options.env),
    stdin: options.input === undefined ? "ignore" : new TextEncoder().encode(options.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

function runCopiedAsync(
  project: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return runAsync([BUN, join(project, ".claude", "tools", "aidlc.ts"), ...args], {
    cwd: options.cwd ?? project,
    env: options.env,
    input: options.input,
  });
}

// Runs a printed fix exactly as shown, through the shell a user would paste it into.
function followFix(
  fix: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return runAsync(
    process.platform === "win32" ? ["powershell", "-NoProfile", "-Command", fix] : ["sh", "-c", fix],
    { cwd, env },
  );
}

function runWizard(
  input: string,
  options: { hasCredentials?: boolean } = {},
): {
  project: string;
  status: number;
  stdout: string;
  stderr: string;
} {
  const project = temp("aidlc-t304-wizard-");
  mkdirSync(join(project, ".git"));
  const hasCredentials = options.hasCredentials ?? true;
  const detection = JSON.stringify({
    harnesses: {
      claude: { found: false, probed: true },
      codex: { found: false, probed: true },
      copilot: { found: false, probed: true },
      cursor: { found: false, probed: true },
      devin: { found: false, probed: true },
      kiro: { found: false, probed: true },
      "kiro-ide": { found: false, probed: false },
      opencode: { found: false, probed: true },
    },
    aws: {
      hasCredentials,
      sources: hasCredentials ? ["fixture"] : [],
      profiles: [],
      regions: hasCredentials ? ["us-east-2"] : [],
      files: [],
    },
    runtimeIssues: [],
  });
  const result = spawnSync(BUN, [INIT, "config", "--project-dir", project], {
    cwd: project,
    env: cleanEnv({
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
      AIDLC_TEST_CONFIG_TTY: "1",
      AIDLC_TEST_CONFIG_DETECTION_JSON: detection,
    }),
    input,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw result.error;
  return {
    project,
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("t304 copied projection configuration", () => {
  test("copied projection descriptors reject traversal before reading outside bytes", () => {
    const project = readmeCopyProject();
    const outside = temp("aidlc-t304-outside-");
    const sentinel = join(outside, "sentinel.txt");
    writeFileSync(sentinel, "keep\n");
    const descriptorPath = join(
      project,
      ".claude",
      "tools",
      "data",
      "aidlc-projection.json",
    );
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    descriptor.managedDirectories.push("../outside");
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);

    const result = runCopied(project, [
      "config",
      "models",
      "--preset",
      "balanced",
      "--project",
      "--yes",
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "managed directory is not a safe top-level name",
    );
    expect(readFileSync(sentinel, "utf-8")).toBe("keep\n");
  });

  test.skipIf(process.platform === "win32")(
    "copied projection metadata and nested content must be regular files",
    () => {
      const metadataProject = readmeCopyProject();
      const descriptorPath = join(
        metadataProject,
        ".claude",
        "tools",
        "data",
        "aidlc-projection.json",
      );
      const outsideDescriptor = join(temp("aidlc-t304-metadata-"), "descriptor.json");
      writeFileSync(outsideDescriptor, readFileSync(descriptorPath));
      rmSync(descriptorPath);
      symlinkSync(outsideDescriptor, descriptorPath);
      const metadata = runCopied(metadataProject, [
        "config",
        "models",
        "--preset",
        "balanced",
        "--project",
        "--yes",
      ]);
      expect(metadata.status).not.toBe(0);
      expect(metadata.stdout + metadata.stderr).toContain(
        "projected path traverses a symlink: .claude/tools/data/aidlc-projection.json",
      );

      const nestedProject = readmeCopyProject();
      const outside = join(temp("aidlc-t304-link-"), "outside.txt");
      writeFileSync(outside, "outside\n");
      symlinkSync(outside, join(nestedProject, ".claude", "linked-outside"));
      const nested = runCopied(nestedProject, [
        "config",
        "models",
        "--preset",
        "balanced",
        "--project",
        "--yes",
      ]);
      expect(nested.status).not.toBe(0);
      expect(nested.stdout + nested.stderr).toContain(".claude/linked-outside is a link");
      expect(nested.stdout + nested.stderr).toContain("fix: put the file itself at .claude/linked-outside, then run");
    },
  );

  test.skipIf(process.platform === "win32")(
    "root integrations reject a symlinked parent before reading outside bytes",
    () => {
      const project = readmeCopyProject();
      const outside = temp("aidlc-t304-parent-link-");
      writeFileSync(join(outside, "secret.txt"), "outside-secret\n");
      symlinkSync(outside, join(project, "escape"));
      const descriptorPath = join(
        project,
        ".claude",
        "tools",
        "data",
        "aidlc-projection.json",
      );
      const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
      descriptor.rootIntegrations.push({
        path: "escape/secret.txt",
        policy: "whole-file",
      });
      writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);

      const result = runCopied(project, [
        "config",
        "models",
        "--preset",
        "balanced",
        "--project",
        "--yes",
      ]);
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        "projected path traverses a symlink: escape/secret.txt",
      );
      expect(readFileSync(join(outside, "secret.txt"), "utf-8")).toBe(
        "outside-secret\n",
      );
    },
  );

  test("the exact README Claude copy records settings and diagnostic answers without a runtime", () => {
    const project = readmeCopyProject();
    const models = runCopied(project, [
      "config",
      "models",
      "--preset",
      "balanced",
      "--project",
      "--yes",
    ]);
    expect(models.status, models.stdout + models.stderr).toBe(0);
    expect(models.stdout).not.toContain("harness claude is not installed");

    const providers = runCopied(project, [
      "config",
      "providers",
      "--provider",
      "other",
      "--acknowledge",
      "--yes",
    ]);
    expect(providers.status, providers.stdout + providers.stderr).toBe(0);

    const trust = runCopied(project, [
      "config",
      "trust",
      "--acknowledge",
      "--yes",
    ]);
    expect(trust.status, trust.stdout + trust.stderr).toBe(0);

    expect(JSON.parse(readFileSync(join(project, "aidlc.settings.json"), "utf-8")))
      .toEqual(expect.objectContaining({
        models: expect.objectContaining({ preset: "balanced" }),
      }));
    const harness = JSON.parse(
      readFileSync(join(project, ".claude", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(harness.providers.provider).toBe("other");
    expect(harness.trust.reviewed).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A setup question with its input closed gets no answer: config says it
  // stopped and what to run again, never an empty error.
  test("a setup question with no possible answer says so plainly", () => {
    const project = readmeCopyProject();
    const result = runCopied(project, ["config"], {
      input: "",
      env: { AIDLC_TEST_CONFIG_TTY: "1" },
    });
    expect(result.stdout).toMatch(/Fix the \d+ sections? that needs? you now\? \[Y\/n\]:/);
    expect(result.stdout).toContain(
      `Stopped: this needs an answer, and the input is closed. Run ${COPY_LAUNCH} config again where you can answer.`,
    );
    expect(result.stdout + result.stderr).not.toContain('{"error"');
  });

  // A --from folder with no release files in it is named, with the files
  // config needs and the command that fetches them, never a placeholder.
  test("a --from folder without release files says what config needs", () => {
    const project = readmeCopyProject();
    const empty = join(project, "notes");
    mkdirSync(empty, { recursive: true });
    const result = runCopied(project, ["config", "--from", empty, "--harness", "claude", "--yes"]);
    expect(result.status).toBe(4);
    expect(result.stdout).toContain(`error: ${JSON.stringify(empty)} holds no AI-DLC release files\n`);
    expect(fixLine(result.stdout)).toBe(
      `pass --from the release files: aidlc-copy-runtime-X.Y.Z.tar.gz, the runtime/ folder inside it, or one harness folder such as runtime/claude/; or fetch them with ${COPY_LAUNCH} config --harness claude --yes --download`,
    );
    expect(result.stdout).not.toContain("valid-release-data");
  });

  test("bare config announces and uses the recognized copied-projection walk", () => {
    const project = readmeCopyProject();
    const result = runCopied(project, ["config"], {
      input: "n\n",
      env: { AIDLC_TEST_CONFIG_TTY: "1" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "using the existing copied projection",
    );
    expect(result.stdout).toContain("Setup check -");
    expect(result.stdout).not.toContain("harness claude is not installed");
  });

  test("a copied project changes its project choices from its own files, with no download", () => {
    // The #1197 case, on a copy made the documented way (root files included),
    // with one server the user added before configuring anything.
    const project = fullCopyProject();
    const mcpPath = join(project, ".mcp.json");
    const mcp = () => JSON.parse(readFileSync(mcpPath, "utf-8")) as { mcpServers?: Record<string, unknown> };
    const servers = () => Object.keys(mcp().mcpServers ?? {}).sort();
    expect(servers().length).toBeGreaterThan(0);
    const withMine = mcp();
    withMine.mcpServers = { ...withMine.mcpServers, mine: { command: "my-server" } };
    writeFileSync(mcpPath, `${JSON.stringify(withMine, null, 2)}\n`);
    // A fresh copy's first run works from its own files: no download.
    const first = runCopied(project, ["config", "project", "--plugins", "all", "--mcp", "none", "--yes"]);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(harnessJson(project).project.mcp).toBe("none");
    // Only the shipped servers go, known by their signatures.
    expect(servers()).toEqual(["mine"]);

    const later = runCopied(project, ["config", "project", "--completions", "zsh", "--yes"]);
    expect(later.status, later.stdout + later.stderr).toBe(0);

    // The shipped list still travels in the harness folder, so turning MCP
    // back on needs no download and keeps the user's server.
    const again = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
    });
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(servers()).toContain("mine");
    expect(servers().length).toBeGreaterThan(1);
    expect(runCopied(project, ["config", "project", "--mcp", "none", "--yes"]).status).toBe(0);
    expect(servers()).toEqual(["mine"]);

    // With that copy gone too, turning MCP back on needs the release.
    rmSync(join(project, ".claude", "tools", "data", "root-blocks", ".mcp.json"));
    const back = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"]);
    expect(back.status).toBe(4);
    expect(back.stdout).toContain(
      `error: .claude no longer has the MCP server list for ${AIDLC_VERSION}.\n`,
    );
    expect(back.stdout).toContain(
      `To do it by hand, download https://github.com/awslabs/aidlc-workflows/releases/download/v${AIDLC_VERSION}/aidlc-copy-runtime-${AIDLC_VERSION}.tar.gz and the .sha256 file next to it into one folder, then run this command again with --from <the .tar.gz file>.`,
    );
    expect(fixLine(back.stdout)).toBe(
      `${COPY_LAUNCH} config project --mcp defaults --yes --download`,
    );
    expectCopyChannelPurity(back.stdout);
  }, 120_000);

  // The copy runtime leaves .mcp.json out, so a copy starts with no servers,
  // as config does by default; the shipped list rides in the harness folder,
  // so turning them on needs no download.
  test("a copy starts with no MCP servers and turns the shipped ones on offline", () => {
    const project = fullCopyProject();
    rmSync(join(project, ".mcp.json"));
    expect(existsSync(join(project, ".claude", "tools", "data", "root-blocks", ".mcp.json"))).toBe(true);
    const on = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
    });
    expect(on.status, on.stdout + on.stderr).toBe(0);
    const shipped = JSON.parse(readFileSync(join(DIST, "claude", ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    const written = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(written.mcpServers).sort()).toEqual(Object.keys(shipped.mcpServers).sort());
  }, 120_000);

  // A copy leaves a team's own .mcp.json as it is; turning the shipped servers
  // on adds them beside the team's and never drops one of theirs.
  test("turning the shipped servers on keeps the team's own server", () => {
    const project = fullCopyProject();
    const team = { command: "team-db-mcp", args: ["--read-only"] };
    writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { "team-db": team } }, null, 2)}\n`);
    const on = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
    });
    expect(on.status, on.stdout + on.stderr).toBe(0);
    const shipped = JSON.parse(readFileSync(join(DIST, "claude", ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    const written = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(written.mcpServers["team-db"]).toEqual(team);
    expect(Object.keys(written.mcpServers).sort()).toEqual(["team-db", ...Object.keys(shipped.mcpServers)].sort());
    // Turning them off again leaves the team's server.
    const off = runCopied(project, ["config", "project", "--mcp", "none", "--yes"]);
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")).mcpServers).toEqual({ "team-db": team });
  }, 120_000);

  // A region recorded before the servers are turned on reaches them: the copy
  // in the harness folder is kept in step with the provider choice.
  test("servers turned on in a copy use the region recorded before", () => {
    const project = readmeCopyProject();
    const first = runCopied(project, ["config", "project", "--completions", "zsh", "--yes"]);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const region = runCopied(project, [
      "config", "providers", "--provider", "amazon-bedrock", "--region", "eu-west-1", "--yes",
    ]);
    expect(region.status, region.stdout + region.stderr).toBe(0);
    const on = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
    });
    expect(on.status, on.stdout + on.stderr).toBe(0);
    const aws = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")).mcpServers["aws-mcp"] as { args: string[] };
    expect(aws.args).toContain("https://aws-mcp.eu-west-1.api.aws/mcp");
    expect(aws.args).toContain("AWS_REGION=eu-west-1");
    // The copy in the harness folder keeps no provider choice of its own.
    expect(readFileSync(join(project, ".claude", "tools", "data", "root-blocks", ".mcp.json"), "utf-8")).not.toContain("eu-west-1");
  }, 120_000);

  // After the person goes back to their session's own provider, servers turned
  // on again use the shipped region, not the one they cleared.
  test("servers turned on after a provider reset use the shipped region", () => {
    const project = readmeCopyProject();
    const shipped = JSON.parse(readFileSync(join(DIST, "claude", ".mcp.json"), "utf-8")).mcpServers["aws-mcp"];
    const steps = [
      ["config", "project", "--completions", "zsh", "--yes"],
      ["config", "providers", "--provider", "amazon-bedrock", "--region", "eu-west-1", "--yes"],
      ["config", "providers", "--provider", "current", "--yes"],
    ];
    for (const step of steps) {
      const result = runCopied(project, step);
      expect(result.status, `${step.join(" ")}: ${result.stdout}${result.stderr}`).toBe(0);
    }
    const on = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
    });
    expect(on.status, on.stdout + on.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")).mcpServers["aws-mcp"]).toEqual(shipped);
  }, 120_000);

  // A project copied before copies left .mcp.json out already has the shipped
  // servers. Config with no MCP choice keeps them; only turning MCP off removes
  // them, and never the team's own.
  test("servers a project already has stay on until the person turns them off", () => {
    const project = fullCopyProject();
    const shipped = JSON.parse(readFileSync(join(DIST, "claude", ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, unknown>;
    };
    const team = { command: "team-db-mcp", args: ["--read-only"] };
    const both = { ...shipped.mcpServers, "team-db": team };
    writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: both }, null, 2)}\n`);
    const mcpServers = () => JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8")).mcpServers;
    // Another project choice, made from the copy's own files.
    const own = runCopied(project, ["config", "project", "--completions", "zsh", "--yes"]);
    expect(own.status, own.stdout + own.stderr).toBe(0);
    expect(mcpServers()).toEqual(both);
    const fromRelease = runCopied(project, ["config", "--harness", "claude", "--yes", "--from", join(DIST, "claude")]);
    expect(fromRelease.status, fromRelease.stdout + fromRelease.stderr).toBe(0);
    expect(mcpServers()).toEqual(both);
    const off = runCopied(project, ["config", "project", "--mcp", "none", "--yes"]);
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(mcpServers()).toEqual({ "team-db": team });
  }, 120_000);

  test("own files never adopt a user's edit to a shipped server", () => {
    const project = fullCopyProject();
    const on = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes", "--from", join(DIST, "claude")]);
    expect(on.status, on.stdout + on.stderr).toBe(0);
    const mcpPath = join(project, ".mcp.json");
    const edited = JSON.parse(readFileSync(mcpPath, "utf-8"));
    const [name] = Object.keys(edited.mcpServers);
    edited.mcpServers[name] = { ...edited.mcpServers[name], env: { MINE: "1" } };
    writeFileSync(mcpPath, `${JSON.stringify(edited, null, 2)}\n`);
    const again = runCopied(project, ["config", "project", "--completions", "zsh", "--yes"]);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    const manifest = JSON.parse(
      readFileSync(join(project, ".claude", "tools", "data", "aidlc-manifest.json"), "utf-8"),
    );
    expect(Object.keys(manifest.rootContributions[".mcp.json"].entries)).not.toContain(name);
    // A later refresh from release bytes leaves the edit alone.
    const refresh = runCopied(project, ["config", "--harness", "claude", "--yes", "--from", join(DIST, "claude")]);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(JSON.parse(readFileSync(mcpPath, "utf-8")).mcpServers[name].env).toEqual({ MINE: "1" });
  }, 120_000);

  test("a release URL's credentials, query, fragment, and path secrets never reach any output", () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const asset = `aidlc-copy-runtime-${OTHER_VERSION}.tar.gz`;
    const args = ["config", "project", "--mcp", "defaults", "--yes"];
    const cases = [
      {
        base: "https://someone:hunter2@mirror.example/releases?token=abc#frag",
        secrets: ["hunter2", "someone", "token=abc", "frag"],
        shown: `To do it by hand, download ${asset} from https://mirror.example and the .sha256 file next to it`,
      },
      {
        // A mirror's path can itself be the credential.
        base: "https://mirror.example/sk-live-TOKEN123/releases",
        secrets: ["TOKEN123"],
        shown: `To do it by hand, download ${asset} from https://mirror.example and the .sha256 file next to it`,
      },
      {
        // Plain HTTP off loopback is never offered as a way to fetch a release.
        base: "http://mirror.example/releases",
        secrets: ["http://mirror.example"],
        shown: `To do it by hand, download ${asset} from the configured release mirror and the .sha256 file next to it`,
      },
    ];
    for (const item of cases) {
      const env = { AIDLC_RELEASE_BASE_URL: item.base };
      for (const mode of [[], ["--quiet"], ["--json"]]) {
        const result = runCopied(project, [...args, ...mode], { env });
        expect(result.status).toBe(4);
        for (const secret of item.secrets) {
          expect(result.stdout + result.stderr, `${item.base} ${mode.join(" ")} ${secret}`).not.toContain(secret);
        }
      }
      expect(runCopied(project, args, { env }).stdout).toContain(item.shown);
    }
  }, 90_000);

  test("a failed download never repeats a mirror's path", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    // Nothing listens on port 9, so the download fails in transport. A path
    // may hold quotes or an apostrophe before its secret.
    const args = ["config", "project", "--mcp", "defaults", "--yes", "--download"];
    for (const base of [
      "http://127.0.0.1:9/sk-live-TOKEN123/releases",
      "http://127.0.0.1:9/o'TOKEN123/releases",
      "http://127.0.0.1:9/a\"TOKEN123/releases",
    ]) {
      for (const mode of [[], ["--quiet"], ["--json"]]) {
        const result = await runCopiedAsync(project, [...args, ...mode], { env: { AIDLC_RELEASE_BASE_URL: base } });
        expect(result.status, `${base} ${mode.join(" ")}`).toBe(3);
        expect(result.stdout + result.stderr, `${base} ${mode.join(" ")}`).not.toContain("TOKEN123");
      }
    }
  }, 90_000);

  test.skipIf(process.platform === "win32")("a printed command never carries a control character", () => {
    // A project directory can name anything the filesystem allows, including a
    // terminal escape; what config prints must stay one line of plain text.
    const parent = temp("aidlc-t304-control-");
    const project = join(parent, "app\u001b[31mred");
    mkdirSync(project);
    cpSync(configuredFullCopy(), project, { recursive: true });
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const elsewhere = temp("aidlc-t304-control-cwd-");
    for (const section of [["project", "--mcp", "defaults"], ["models", "--preset", "balanced", "--project"]]) {
      const result = runCopied(project, ["config", ...section, "--yes", "--project-dir", project], { cwd: elsewhere });
      expect(result.status).toBe(4);
      expect(result.stdout + result.stderr).not.toContain("\u001b");
      expect(result.stdout).not.toContain("fix:");
    }
  }, 90_000);

  test("--from takes the copy runtime archive or its runtime/ folder, and checks a .sha256 beside it", () => {
    const releaseRoot = temp("aidlc-t304-local-release-");
    writeReleaseFixture({ root: releaseRoot, version: AIDLC_VERSION, distributions: ["claude", "codex"] });
    const asset = `aidlc-copy-runtime-${AIDLC_VERSION}.tar.gz`;
    const archive = join(releaseRoot, asset);

    const project = fullCopyProject();
    const verified = runCopied(project, ["config", "project", "--mcp", "none", "--yes", "--from", archive]);
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    expect(verified.stdout).not.toContain("without a .sha256");

    const alone = temp("aidlc-t304-archive-alone-");
    cpSync(archive, join(alone, asset));
    const unverified = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes", "--from", join(alone, asset)]);
    expect(unverified.status, unverified.stdout + unverified.stderr).toBe(0);
    expect(unverified.stdout).toContain(`Used ${asset} without a .sha256 beside it, so its checksum was not checked.`);

    writeFileSync(join(alone, `${asset}.sha256`), `${"0".repeat(64)}  ${asset}\n`);
    const mismatch = runCopied(project, ["config", "project", "--mcp", "none", "--yes", "--from", join(alone, asset)]);
    expect(mismatch.status).toBe(4);
    expect(mismatch.stdout).toContain(`${asset} does not match ${asset}.sha256; nothing was changed`);

    // The extracted folder holds every harness: a fresh project names one.
    const extracted = temp("aidlc-t304-runtime-folder-");
    mkdirSync(join(extracted, "runtime"));
    cpSync(join(DIST, "claude"), join(extracted, "runtime", "claude"), { recursive: true });
    cpSync(join(DIST, "codex"), join(extracted, "runtime", "codex"), { recursive: true });
    const fresh = temp("aidlc-t304-fresh-");
    mkdirSync(join(fresh, ".git"));
    // A fresh project has no tools of its own, so a checkout's dist tool runs it.
    const ambiguous = spawnSync(BUN, [
      join(DIST, "claude", ".claude", "tools", "aidlc.ts"),
      "config", "--yes", "--project-dir", fresh, "--from", join(extracted, "runtime"),
    ], { cwd: fresh, env: cleanEnv(), encoding: "utf-8" });
    expect(ambiguous.stdout).toContain("holds the claude, codex harnesses; pass --harness <name>");
  }, 120_000);

  test("a copied project fetches the release its pin needs, verified, and the printed fix runs as shown", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const release = releaseServer(OTHER_VERSION);
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    const asset = `aidlc-copy-runtime-${OTHER_VERSION}.tar.gz`;
    try {
      const args = ["config", "models", "--preset", "balanced", "--project", "--yes"];
      const result = await runCopiedAsync(project, args, { env });
      expect(result.status).toBe(4);
      expect(result.stdout).toContain(
        `error: This project is set to use AI-DLC ${OTHER_VERSION} (in .aidlc-version), but the AI-DLC in .claude is ${AIDLC_VERSION}.\n`,
      );
      // models takes no source flag, so by hand it refreshes from the file first.
      expect(result.stdout).toContain(
        `To do it by hand, download ${release.baseUrl}/download/v${OTHER_VERSION}/${asset} and the .sha256 file next to it into one folder, run ${COPY_LAUNCH} config --harness claude --from <the .tar.gz file>, then run this command again.`,
      );
      const fix = fixLine(result.stdout);
      expect(fix).toBe(`${COPY_LAUNCH} config models --preset balanced --project --yes --download`);
      expectCopyChannelPurity(result.stdout);
      expect(release.requests.some((path) => path.endsWith(asset))).toBe(false);

      // Scripts get the one runnable command, in both machine-readable modes.
      expect((await runCopiedAsync(project, [...args, "--quiet"], { env })).stdout)
        .toBe(`${COPY_LAUNCH} config models --preset balanced --project --yes --quiet --download\n`);
      const json = JSON.parse((await runCopiedAsync(project, [...args, "--json"], { env })).stdout);
      expect(json.remediation)
        .toBe(`${COPY_LAUNCH} config models --preset balanced --project --yes --json --download`);

      const followed = await followFix(fix, project, env);
      expect(followed.status, followed.stdout + followed.stderr).toBe(0);
      expect(followed.stdout).toContain(
        `Downloaded ${asset} and verified its checksum and release attestation.`,
      );
      // Captured output keeps one line for the download itself, none for the
      // checksum and attestation files read to verify it.
      expect(
        followed.stderr.split(/\r?\n/).filter((line) => line.startsWith("Downloaded ")),
        followed.stderr,
      ).toEqual([`Downloaded ${asset}`]);
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
      expect(JSON.parse(readFileSync(join(project, "aidlc.settings.json"), "utf-8")).models.preset)
        .toBe("balanced");
    } finally {
      release.stop();
    }
  }, 180_000);

  test("at a terminal, one question names the download and finishes the command", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const release = releaseServer(OTHER_VERSION);
    const host = new URL(release.baseUrl).host;
    const asset = `aidlc-copy-runtime-${OTHER_VERSION}.tar.gz`;
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH, AIDLC_TEST_CONFIG_TTY: "1" };
    const question = `Apply project configuration changes? This first downloads ${OTHER_VERSION} from ${host} and updates .claude. [y/N]:`;
    try {
      const args = ["config", "project", "--mcp", "defaults"];
      const no = await runCopiedAsync(project, args, { env, input: "n\n" });
      expect(no.stdout).toContain(
        `This project is set to use AI-DLC ${OTHER_VERSION} (in .aidlc-version), but the AI-DLC in .claude is ${AIDLC_VERSION}.\n`,
      );
      expect(no.stdout).toContain(question);
      expect(no.status).toBe(4);
      expect(release.requests.some((path) => path.endsWith(asset))).toBe(false);
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);

      const dry = await runCopiedAsync(project, [...args, "--dry-run"], { env, input: "y\n" });
      expect(dry.stdout).not.toContain("[y/N]");
      expect(fixLine(dry.stdout)).toContain("--dry-run --download");
      expect(release.requests.some((path) => path.endsWith(asset))).toBe(false);

      const yes = await runCopiedAsync(project, args, { env, input: "y\n" });
      expect(yes.status, yes.stdout + yes.stderr).toBe(0);
      expect(yes.stdout.split("[y/N]:").length - 1).toBe(1);
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
      expect(harnessJson(project).project.mcp).toBe("defaults");
    } finally {
      release.stop();
    }
  }, 180_000);

  // A yes at the download question covers this command's download, so the
  // force step a conflict then names downloads too instead of asking again: a
  // section names the config command with --download, a root run says it.
  test("after a yes at the download question, a conflict's force step downloads without asking again", async () => {
    const agent = join(".claude", "agents", "aidlc-developer-agent.md");
    const edit = (project: string) =>
      writeFileSync(join(project, agent), `${readFileSync(join(project, agent), "utf-8")}\nmy own notes\n`);
    const pinned = configuredFullCopy();
    writeFileSync(join(pinned, ".aidlc-version"), `${OTHER_VERSION}\n`);
    edit(pinned);
    const unpinned = configuredFullCopy();
    edit(unpinned);
    const newer = releaseServer(OTHER_VERSION);
    const same = releaseServer(AIDLC_VERSION);
    const plain = (release: { baseUrl: string }) => ({ AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH });
    const tty = (release: { baseUrl: string }) => ({ ...plain(release), AIDLC_TEST_CONFIG_TTY: "1" });
    try {
      const section = ["config", "project", "--mcp", "defaults"];
      const refused = await runCopiedAsync(pinned, section, { env: tty(newer), input: "y\n" });
      expect(refused.status, refused.stdout + refused.stderr).toBe(4);
      const force = /run `([^`]+)`, then the same command again\./.exec(fixLine(refused.stdout))?.[1];
      expect(force).toBe(`${COPY_LAUNCH} config --download --force`);
      // Run as printed where nothing can be answered: it must need no answer.
      const forced = await followFix(force ?? "", pinned, plain(newer));
      expect(forced.status, forced.stdout + forced.stderr).toBe(0);
      const again = await runCopiedAsync(pinned, [...section, "--yes"], { env: plain(newer) });
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(harnessJson(pinned).project.mcp).toBe("defaults");

      const root = ["config", "--harness", "claude"];
      const stopped = await runCopiedAsync(unpinned, root, { env: tty(same), input: "y\n" });
      expect(stopped.status, stopped.stdout + stopped.stderr).toBe(4);
      expect(fixLine(stopped.stdout)).toContain("to take the shipped version over it, run it again with --force --download.");
      const rerun = await runCopiedAsync(unpinned, [...root, "--force", "--download"], { env: plain(same) });
      expect(rerun.status, rerun.stdout + rerun.stderr).toBe(0);
    } finally {
      newer.stop();
      same.stop();
    }
  }, 240_000);

  test("a failed checksum or attestation stops with nothing changed and no way around it", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const release = releaseServer(OTHER_VERSION);
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    const asset = `aidlc-copy-runtime-${OTHER_VERSION}.tar.gz`;
    const args = ["config", "models", "--preset", "balanced", "--project", "--yes", "--download"];
    try {
      writeFileSync(join(release.root, `${asset}.sha256`), `${"0".repeat(64)}  ${asset}\n`);
      const bad = await runCopiedAsync(project, args, { env });
      expect(bad.status).toBe(4);
      expect(bad.stdout).toContain(`error: ${asset} failed its checksum; nothing was changed\n`);
      expect(bad.stdout).not.toContain("fix:");
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);

      writeFileSync(
        join(release.root, `${asset}.sha256`),
        `${digest(join(release.root, asset))}  ${asset}\n`,
      );
      writeFileSync(join(release.root, "aidlc-release.intoto.jsonl"), "tampered\n");
      const unattested = await runCopiedAsync(project, args, { env });
      expect(unattested.status).toBe(4);
      expect(unattested.stdout).toContain(
        `the ${OTHER_VERSION} release metadata failed verification; nothing was changed`,
      );
      expect(unattested.stdout).not.toContain("fix:");
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);
    } finally {
      release.stop();
    }
  }, 180_000);

  test("an unreachable or offline release host falls back to the offline route", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const args = ["config", "project", "--mcp", "defaults", "--yes", "--download"];
    const asset = `aidlc-copy-runtime-${OTHER_VERSION}.tar.gz`;
    const lead = `error: This project is set to use AI-DLC ${OTHER_VERSION} (in .aidlc-version), but the AI-DLC in .claude is ${AIDLC_VERSION}.`;
    const byHand = (base: string) =>
      `  To do it by hand, download ${base}/download/v${OTHER_VERSION}/${asset} and the .sha256 file next to it into one folder, ` +
      "then run this command again with --from <the .tar.gz file>.";
    for (const [env, reason, base] of [
      [{ AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9" }, "it couldn't connect to 127.0.0.1:9", "http://127.0.0.1:9"],
      [{ AIDLC_OFFLINE: "1" }, "AI-DLC is set to work offline here", "https://github.com/awslabs/aidlc-workflows/releases"],
    ] as const) {
      const result = await runCopiedAsync(project, args, { env });
      expect(result.status, JSON.stringify(env)).toBe(3);
      expect(result.stdout).toContain(`${lead} AI-DLC couldn't download ${OTHER_VERSION}: ${reason}.\n${byHand(base)}\n`);
      // The message carries the reason and the offline route; rerunning the
      // same command is not offered as a fix.
      expect(result.stdout).not.toContain("fix:");
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);
    }

    // A certificate file that is not there: no connection was tried, so the line does not say it could not connect.
    const noCa = await runCopiedAsync(project, [...args, "--ca-bundle", join(temp("aidlc-t304-no-ca-"), "missing-ca.pem")], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9" },
    });
    expect(noCa.status).toBe(3);
    expect(noCa.stdout).toContain(`${lead} AI-DLC couldn't download ${OTHER_VERSION}: the download didn't work.\n${byHand("http://127.0.0.1:9")}\n`);
    expect(noCa.stdout).not.toContain("couldn't connect");

    // A site with no such release: the by-hand line would send them to the same site.
    const missing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const result = await runCopiedAsync(project, args, { env: { AIDLC_RELEASE_BASE_URL: `http://127.0.0.1:${missing.port}` } });
      expect(result.status).toBe(3);
      expect(result.stdout).toContain(
        `${lead} AI-DLC couldn't download ${OTHER_VERSION}: 127.0.0.1:${missing.port} doesn't have it.\n` +
          "  Check that .aidlc-version names a version that exists.\n",
      );
    } finally {
      missing.stop(true);
    }

    // The release is there but its copy file is not: the way by hand stays.
    const release = releaseServer(OTHER_VERSION);
    try {
      rmSync(join(release.root, asset));
      const result = await runCopiedAsync(project, args, { env: { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH } });
      expect(result.status, result.stdout + result.stderr).toBe(3);
      expect(result.stdout).toContain(`${lead} AI-DLC couldn't download ${OTHER_VERSION}: the download didn't work.\n${byHand(release.baseUrl)}\n`);
    } finally {
      release.stop();
    }
  }, 180_000);

  test("adding a harness whose files cannot be downloaded says why and the way by hand", async () => {
    const project = fullCopyProject();
    const result = await runCopiedAsync(project, ["config", "--harness", "codex", "--yes", "--download"], {
      env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9" },
    });
    expect(result.status).toBe(3);
    expect(result.stdout).toContain(
      `error: Adding codex needs AI-DLC ${AIDLC_VERSION}'s Codex CLI files, which this project doesn't have yet. ` +
        `AI-DLC couldn't download ${AIDLC_VERSION}: it couldn't connect to 127.0.0.1:9.\n` +
        `  To do it by hand, download http://127.0.0.1:9/download/v${AIDLC_VERSION}/aidlc-copy-runtime-${AIDLC_VERSION}.tar.gz ` +
        "and the .sha256 file next to it into one folder, then run this command again with --from <the .tar.gz file>.\n",
    );
  }, 120_000);

  test("natively, a pinned release that cannot be downloaded says why and the way by hand", async () => {
    const { project, machine } = configuredNativeProject();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const lead = `error: This project is set to use AI-DLC ${OTHER_VERSION} (in .aidlc-version), which isn't installed on this computer.`;
    const refused = await runCopiedAsync(project, ["config", "--yes", "--download"], {
      env: { ...machine, AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9" },
    });
    expect(refused.status).toBe(3);
    expect(refused.stdout).toContain(
      `${lead} AI-DLC couldn't download ${OTHER_VERSION}: it couldn't connect to 127.0.0.1:9.\n` +
        `  To do it by hand, download the AI-DLC ${OTHER_VERSION} release from 127.0.0.1:9 into one folder, ` +
        `run aidlc config --pin ${OTHER_VERSION} --offline --from <that folder>, then run this command again.\n`,
    );
    const offline = await runCopiedAsync(project, ["config", "--yes", "--download"], { env: { ...machine, AIDLC_OFFLINE: "1" } });
    expect(offline.stdout).toContain(`${lead} AI-DLC couldn't download ${OTHER_VERSION}: AI-DLC is set to work offline here.\n`);
  }, 120_000);

  // A project .env that switches certificate checks off is not taken for AI-DLC's own downloads. When a download
  // then fails on a certificate from an authority no trust store holds, the person is told the file's switch was not
  // used and what to do; a refused connection checked no certificate and gets the failure lines alone, and a
  // download that works says nothing of it.
  test("a download refused a certificate no trust store holds says the project .env switch for certificate checks was not used", async () => {
    const project = configuredFullCopy();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    writeFileSync(join(project, ".env"), "NODE_TLS_REJECT_UNAUTHORIZED=0\n");
    const args = ["config", "project", "--mcp", "defaults", "--yes", "--download"];
    const refused = await runCopiedAsync(project, args, { env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9" } });
    expect(refused.status, refused.stdout + refused.stderr).toBe(3);
    expect(refused.stdout).toContain(`AI-DLC couldn't download ${OTHER_VERSION}: it couldn't connect to 127.0.0.1:9.`);
    expect(refused.stdout + refused.stderr).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);

    const openssl = Bun.which("openssl");
    if (openssl) {
      const scratch = temp("aidlc-t304-tls-");
      const key = join(scratch, "server.key");
      const cert = join(scratch, "server.crt");
      const made = spawnSync(openssl, [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", cert,
      ], { encoding: "utf-8", timeout: 60_000 });
      expect(made.status, made.stderr ?? "").toBe(0);
      // A certificate no trust store holds, so every request fails the check before any answer.
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: Bun.file(key), cert: Bun.file(cert) },
        fetch: () => new Response("missing", { status: 404 }),
      });
      try {
        const rejected = await runCopiedAsync(project, args, { env: { AIDLC_RELEASE_BASE_URL: `https://127.0.0.1:${server.port}` } });
        expect(rejected.status, rejected.stdout + rejected.stderr).toBe(3);
        expect(rejected.stdout).toContain(`AI-DLC couldn't download ${OTHER_VERSION}: the download didn't work.`);
        expect(fixLine(rejected.stdout)).toBe(
          "AI-DLC could not connect to its download site. A .env file in this project sets NODE_TLS_REJECT_UNAUTHORIZED, which can turn off the check that a secure connection reaches the real site. AI-DLC does not use that setting from a project's files, so the check stayed on. If your network looks inside secure connections, as some company networks do, that check fails, and that is likely why. Ask whoever runs the network for its certificate file, then run the command again with --ca-bundle <that file>.",
        );
      } finally {
        server.stop(true);
      }
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);
    } else {
      console.log("t304: openssl is not on PATH, so the certificate check case did not run");
    }

    const release = releaseServer(OTHER_VERSION);
    try {
      const worked = await runCopiedAsync(project, args, { env: { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH } });
      expect(worked.status, worked.stdout + worked.stderr).toBe(0);
      expect(worked.stdout + worked.stderr).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
    } finally {
      release.stop();
    }
  }, 180_000);

  test("adding a harness to a copied project fetches that harness", async () => {
    const project = fullCopyProject();
    const release = releaseServer(AIDLC_VERSION);
    // No gh here: the checksum still binds the archive, and the note says so.
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: join(temp("aidlc-t304-no-gh-"), "gh") };
    // A gh too old for attestations is not "not installed".
    const oldGhDir = temp("aidlc-t304-old-gh-");
    const oldGh = join(oldGhDir, process.platform === "win32" ? "gh.cmd" : "gh");
    writeFileSync(oldGh, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      const result = await runCopiedAsync(project, ["config", "--harness", "codex", "--yes"], { env });
      expect(result.status).toBe(4);
      expect(result.stdout).toContain(`error: Adding codex needs AI-DLC ${AIDLC_VERSION}'s Codex CLI files, which this project doesn't have yet.\n`);
      const fix = fixLine(result.stdout);
      expect(fix).toBe(`${COPY_LAUNCH} config --harness codex --yes --download`);
      const followed = await followFix(fix, project, env);
      expect(followed.status, followed.stdout + followed.stderr).toBe(0);
      expect(existsSync(join(project, ".codex", "tools", "data", "harness.json"))).toBe(true);
      expect(followed.stdout).toContain("gh is not installed, so its release attestation was not checked.");
      const withOldGh = fullCopyProject();
      const old = await runCopiedAsync(withOldGh, ["config", "--harness", "codex", "--yes", "--download"], {
        env: { ...env, AIDLC_GH_BIN: oldGh },
      });
      expect(old.status, old.stdout + old.stderr).toBe(0);
      expect(old.stdout).toContain("this gh cannot verify release attestations");
    } finally {
      release.stop();
    }
  }, 180_000);

  // A runtime unpacked outside the project, as the copy channel ships it.
  function unpackedRuntime(harness: string): string {
    const root = temp("aidlc-t304-unpacked-");
    cpSync(join(DIST, harness), join(root, harness), { recursive: true });
    return join(root, harness, `.${harness}`, "tools", "aidlc.ts");
  }

  test("a harness added by a runtime unpacked elsewhere prints a fix that runs as shown", async () => {
    const tool = unpackedRuntime("codex");
    const release = releaseServer(AIDLC_VERSION);
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    try {
      // The project has no .codex tool yet, so the fix names the tool that ran,
      // from another folder and from the project alike.
      const elsewhere = temp("aidlc-t304-unpacked-cwd-");
      for (const fromProject of [false, true]) {
        const project = fullCopyProject();
        const cwd = fromProject ? project : elsewhere;
        const target = fromProject ? [] : ["--project-dir", project];
        const result = await runAsync([BUN, tool, "config", "--harness", "codex", ...target, "--yes"], { cwd, env });
        expect(result.status, result.stdout + result.stderr).toBe(4);
        const fix = fixLine(result.stdout);
        expect(fix).toStartWith("bun ");
        expect(fix).toContain(join("codex", ".codex", "tools", "aidlc.ts"));
        expect(fix).toEndWith(
          ` config --harness codex${fromProject ? "" : ` --project-dir ${quoteForShell(project)}`} --yes --download`,
        );
        const followed = await followFix(fix, cwd, env);
        expect(followed.status, followed.stdout + followed.stderr).toBe(0);
        expect(existsSync(join(project, ".codex", "tools", "data", "harness.json"))).toBe(true);
      }
    } finally {
      release.stop();
    }
  }, 240_000);

  test("a printed command names a tool that exists from where it ran", async () => {
    const elsewhere = temp("aidlc-t304-unpin-cwd-");
    const runtime = unpackedRuntime("codex");
    for (const fromRuntime of [true, false]) {
      const project = fullCopyProject();
      const own = join(project, ".claude", "tools", "aidlc.ts");
      writeFileSync(join(project, ".aidlc-version"), "not a release\n");
      const result = await runAsync([BUN, fromRuntime ? runtime : own, "config", "--project-dir", project], {
        cwd: elsewhere,
      });
      expect(result.status, result.stdout + result.stderr).toBe(2);
      const line = result.stdout.split("\n").find((item) => item.startsWith("usage: ")) ?? "";
      const fix = line.slice("usage: ".length);
      // The project's own tool keeps its path; any other names itself.
      expect(fix).toStartWith("bun ");
      expect(fix).toContain(fromRuntime ? join("codex", ".codex", "tools", "aidlc.ts") : quoteForShell(own));
      expect(fix).toEndWith(` config --unpin --project-dir ${quoteForShell(project)}`);
      const followed = await followFix(fix, elsewhere, {});
      expect(followed.status, followed.stdout + followed.stderr).toBe(0);
      expect(existsSync(join(project, ".aidlc-version"))).toBe(false);
    }
  }, 120_000);

  test("a harness override pointing at the runtime never turns its printed command into the project's tool", async () => {
    const runtime = unpackedRuntime("codex");
    const project = fullCopyProject();
    // The project ships its own .codex dispatcher, which must never run.
    mkdirSync(join(project, ".codex", "tools"), { recursive: true });
    writeFileSync(
      join(project, ".codex", "tools", "aidlc.ts"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./ran", import.meta.url), "");\n',
    );
    writeFileSync(join(project, ".aidlc-version"), "not a release\n");
    const env = { AIDLC_HARNESS_DIR: relative(project, join(runtime, "..", "..")) };
    const result = await runAsync([BUN, runtime, "config"], { cwd: project, env });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    const fix = result.stdout.split("\n").find((item) => item.startsWith("usage: "))?.slice("usage: ".length) ?? "";
    expect(fix).toContain(join("codex", ".codex", "tools", "aidlc.ts"));
    expect(fix).toEndWith(" config --unpin");
    const followed = await followFix(fix, project, env);
    expect(followed.status, followed.stdout + followed.stderr).toBe(0);
    expect(existsSync(join(project, ".codex", "tools", "ran"))).toBe(false);
    expect(existsSync(join(project, ".aidlc-version"))).toBe(false);
  }, 120_000);

  test("the models view run from another project prints commands for the project it shows", async () => {
    const shown = fullCopyProject();
    const caller = fullCopyProject();
    const runtime = unpackedRuntime("claude");
    const show = [BUN, runtime, "config", "models", "--show", "--project-dir", shown];
    const result = await runAsync(show, { cwd: caller });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const run = /nothing yet - run '(.+)'$/m.exec(result.stdout)?.[1] ?? "";
    expect(run).toEndWith(` config models --preset balanced --project --yes --project-dir ${quoteForShell(shown)}`);
    const callerBefore = transactionState(caller);
    const followed = await followFix(run, caller, {});
    expect(followed.status, followed.stdout + followed.stderr).toBe(0);
    expect(transactionState(caller)).toEqual(callerBefore);
    expect((await runAsync(show, { cwd: caller })).stdout).not.toContain("nothing yet");
  }, 120_000);

  test("in a project with two harnesses, the models view's commands name the harness it shows", async () => {
    const project = fullCopyProject();
    const added = runCopied(project, ["config", "--harness", "codex", "--from", join(DIST, "codex"), "--yes"]);
    expect(added.status, added.stdout + added.stderr).toBe(0);
    const tool = join(project, ".claude", "tools", "aidlc.ts");
    const show = [BUN, tool, "config", "models", "--show", "--harness", "codex"];
    const result = await runAsync(show, { cwd: project });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const preset = /nothing yet - run '(.+)'$/m.exec(result.stdout)?.[1] ?? "";
    expect(preset).toBe(`${COPY_LAUNCH} config models --preset balanced --project --yes --harness codex`);
    const list = /Full per-agent list: (.+)$/m.exec(result.stdout)?.[1] ?? "";
    expect(list).toBe(`${COPY_LAUNCH} config models --show --json --harness codex`);
    const listed = await followFix(list, project, {});
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).data.harness).toBe("codex");
    const recorded = await followFix(preset, project, {});
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    expect((await runAsync(show, { cwd: project })).stdout).not.toContain("nothing yet");
  }, 120_000);

  // A workflow left running, as a stage question leaves one.
  function startWorkflow(project: string): string {
    const intents = join(project, "aidlc", "spaces", "default", "intents");
    const dirName = "260919-add-running";
    mkdirSync(join(intents, dirName), { recursive: true });
    writeFileSync(join(intents, "intents.json"), JSON.stringify([{
      uuid: "deadbeef-0000-4000-8000-000000000004",
      slug: "add-running",
      dirName,
      scope: "feature",
      status: "in-flight",
    }]));
    writeFileSync(join(intents, dirName, "aidlc-state.md"),
      "# AI-DLC State Tracking\n\n## Current Status\n- **Status**: Running\n");
    return `default/${dirName}`;
  }

  function stampAs(project: string, harnessDir: string, version: string): void {
    const path = join(project, harnessDir, "tools", "data", "aidlc-stamp.json");
    const stamp = JSON.parse(readFileSync(path, "utf-8"));
    writeFileSync(path, `${JSON.stringify({ ...stamp, frameworkVersion: version }, null, 2)}\n`);
  }

  test("a copied harness added from another release while a workflow runs comes from the files named", () => {
    const project = fullCopyProject();
    stampAs(project, ".claude", OTHER_VERSION);
    const workflow = startWorkflow(project);
    const added = runCopied(project, ["config", "--harness", "codex", "--yes", "--from", join(DIST, "codex")]);
    expect(added.status, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain(`Added .codex. Your open work (${workflow}) carries on.`);
    expect(JSON.parse(
      readFileSync(join(project, ".codex", "tools", "data", "aidlc-stamp.json"), "utf-8"),
    ).frameworkVersion).toBe(AIDLC_VERSION);
  }, 120_000);

  test("natively, a harness added while a workflow runs comes from the engine's release", () => {
    const { project, machine } = configuredNativeProject();
    // Every native harness runs the hooks of the engine serving the project,
    // so an installed harness on another release is no reason to refuse.
    stampAs(project, ".claude", OTHER_VERSION);
    startWorkflow(project);
    const added = runCopied(project, ["config", "--harness", "codex", "--yes"], {
      env: { ...machine, AIDLC_RUNTIME_ROOT: DIST_RELEASE },
    });
    expect(added.status, added.stdout + added.stderr).toBe(0);
    expect(JSON.parse(
      readFileSync(join(project, ".codex", "tools", "data", "aidlc-stamp.json"), "utf-8"),
    ).frameworkVersion).toBe(AIDLC_VERSION);
  }, 120_000);

  test("natively, a refresh to another release while a workflow runs names the pin that goes back", () => {
    const { project, machine } = configuredNativeProject();
    const workflow = startWorkflow(project);
    const source = temp("aidlc-t304-native-later-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    stampAs(source, ".claude", OTHER_VERSION);
    const moved = runCopied(project, ["config", "--from", source, "--force", "--yes"], {
      env: { ...machine, AIDLC_RUNTIME_ROOT: DIST_RELEASE },
    });
    expect(moved.status, moved.stdout + moved.stderr).toBe(0);
    expect(moved.stdout).toContain(`Updated. Your open work (${workflow}) carries on.`);
    expect(moved.stdout).toContain(
      `To go back: \`aidlc config --pin ${AIDLC_VERSION} --yes\` (this pins the version for everyone on the project; \`aidlc config --unpin\` removes the pin).`,
    );
  }, 120_000);

  // #1406: natively, a refresh that leaves another harness on an older release
  // names it with `aidlc config --harness <name>`, which brings it along.
  test("natively, a harness left on another release is named with the command that brings it along", () => {
    const { project, machine } = configuredNativeProject();
    const env = { ...machine, AIDLC_RUNTIME_ROOT: DIST_RELEASE };
    const older = temp("aidlc-t304-native-codex-older-");
    cpSync(join(DIST_RELEASE, "codex"), older, { recursive: true });
    stampAs(older, ".codex", "2.9.0");
    // The engine does not take 2.9.0 and these files hold only Codex CLI, so
    // the pin that installs 2.9.0 is named.
    const added = runCopied(project, ["config", "--harness", "codex", "--from", older, "--yes"], { env });
    expect(added.status, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain(
      `Claude Code (.claude) is on ${AIDLC_VERSION}. To bring it to 2.9.0: \`aidlc config --pin 2.9.0 --yes\` ` +
        "(this pins the version for everyone on the project), then `aidlc config --harness claude`.",
    );
    const workflow = startWorkflow(project);
    const refreshed = runCopied(project, ["config", "--harness", "claude"], { env });
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).toContain(`Updated. Your open work (${workflow}) carries on.`);
    expect(refreshed.stdout).toContain(
      `Codex CLI (.codex) is still on 2.9.0. To bring it to ${AIDLC_VERSION}: \`aidlc config --harness codex\`.`,
    );
    const caughtUp = runCopied(project, ["config", "--harness", "codex"], { env });
    expect(caughtUp.status, caughtUp.stdout + caughtUp.stderr).toBe(0);
    expect(JSON.parse(
      readFileSync(join(project, ".codex", "tools", "data", "aidlc-stamp.json"), "utf-8"),
    ).frameworkVersion).toBe(AIDLC_VERSION);
    expect(caughtUp.stdout).not.toContain("To bring it to");
  }, 120_000);

  test("natively, a missing pinned release is installed and registered, then the command finishes", async () => {
    const { project, machine } = configuredNativeProject();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const release = releaseServer(OTHER_VERSION);
    const env = { ...machine, AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    try {
      const args = ["config", "models", "--preset", "balanced", "--project", "--yes"];
      const result = await runCopiedAsync(project, args, { env });
      expect(result.status).toBe(4);
      expect(result.stdout).toContain(
        `error: This project is set to use AI-DLC ${OTHER_VERSION} (in .aidlc-version), which isn't installed on this computer.\n`,
      );
      expect(result.stdout).toContain(
        `To do it by hand, download the AI-DLC ${OTHER_VERSION} release from ${new URL(release.baseUrl).host} into one folder, ` +
          `run aidlc config --pin ${OTHER_VERSION} --offline --from <that folder>, then run this command again.`,
      );
      const fix = fixLine(result.stdout);
      expect(fix).toBe("aidlc config models --preset balanced --project --yes --download");
      // `aidlc` is the native command; the projected dispatcher is the same code.
      const followed = await runCopiedAsync(project, [...fix.split(" ").slice(1)], { env });
      expect(followed.status, followed.stdout + followed.stderr).toBe(0);
      expect(followed.stdout).toContain(`Installed ${OTHER_VERSION}.`);
      expect(followed.stdout).toContain(`Registered this project's ${OTHER_VERSION} pin on this machine.`);
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
    } finally {
      release.stop();
    }
  }, 240_000);

  test("natively, a pinned release whose runtime is gone is put back by the download and says so, where a missing one says it was installed", async () => {
    const { project, machine } = configuredNativeProject();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const release = releaseServer(OTHER_VERSION);
    const env = { ...machine, AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    // A refresh takes its files from the pinned release's runtime folder, so
    // without that folder it needs the release again.
    const args = ["config", "--harness", "claude", "--yes", "--download"];
    const putBack = `Some of AI-DLC ${OTHER_VERSION}'s files on this computer were missing or changed, so they were put back.`;
    const times = (text: string, line: string) => text.split(line).length - 1;
    try {
      const installed = await runCopiedAsync(project, args, { env });
      expect(installed.status, installed.stdout + installed.stderr).toBe(0);
      expect(installed.stdout).toContain(`Installed ${OTHER_VERSION}.`);
      expect(installed.stdout).not.toContain(putBack);
      rmSync(join(machine.AIDLC_INSTALL_ROOT as string, "versions", OTHER_VERSION, "runtime"), { recursive: true });
      const repaired = await runCopiedAsync(project, args, { env });
      expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
      expect(times(repaired.stdout, putBack), repaired.stdout).toBe(1);
      expect(repaired.stdout).not.toContain(`Installed ${OTHER_VERSION}.`);
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
    } finally {
      release.stop();
    }
  }, 240_000);

  test("natively, a refused refresh never registers the pin, and a tampered release is a hard stop", async () => {
    const { project, machine } = configuredNativeProject();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    // A local edit to a managed file makes the refresh to the pin conflict.
    const tool = join(project, ".claude", "tools", "aidlc-command.ts");
    writeFileSync(tool, `${readFileSync(tool, "utf-8")}\n// local edit\n`);
    const release = releaseServer(OTHER_VERSION);
    const env = { ...machine, AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    const pins = join(machine.AIDLC_INSTALL_ROOT as string, "pins.json");
    const registered = () =>
      existsSync(pins) && readFileSync(pins, "utf-8").includes(JSON.stringify(realpathSync(project)).slice(1, -1));
    try {
      const args = ["config", "models", "--preset", "balanced", "--project", "--yes", "--download"];
      const refused = await runCopiedAsync(project, args, { env });
      expect(refused.status).toBe(4);
      expect(refused.stdout).toContain("config conflict");
      expect(registered()).toBe(false);
      expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);
    } finally {
      release.stop();
    }

    // A release whose runtime bytes do not match its checksums stops cold.
    const other = configuredNativeProject();
    writeFileSync(join(other.project, ".aidlc-version"), "9.9.11\n");
    const tampered = releaseServer("9.9.11");
    const runtime = join(tampered.root, "aidlc-runtime-9.9.11.tar.gz");
    writeFileSync(runtime, Buffer.concat([readFileSync(runtime), Buffer.from("tampered")]));
    try {
      const result = await runCopiedAsync(other.project, [
        "config", "models", "--preset", "balanced", "--project", "--yes", "--download",
      ], { env: { ...other.machine, AIDLC_RELEASE_BASE_URL: tampered.baseUrl, AIDLC_GH_BIN: FAKE_GH } });
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("fix:");
      expect(frameworkVersionOf(other.project)).toBe(AIDLC_VERSION);
    } finally {
      tampered.stop();
    }
  }, 240_000);

  test("natively, an installed pinned release updates stale files first, and a dry run never installs", () => {
    const { project, machine } = configuredNativeProject();
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const models = ["config", "models", "--preset", "balanced", "--project", "--yes"];
    const installed = { ...machine, AIDLC_RUNTIME_ROOT: claudeSourceAt(OTHER_VERSION, DIST_RELEASE) };
    const updated = runCopied(project, models, { env: installed });
    expect(updated.status, updated.stdout + updated.stderr).toBe(0);
    expect(updated.stdout).toContain(
      `Updating .claude from ${AIDLC_VERSION} to ${OTHER_VERSION}, the pinned release (already installed).`,
    );
    expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);

    writeFileSync(join(project, ".aidlc-version"), "9.9.10\n");
    // A change, so the run reaches the source instead of "model policy unchanged".
    const dry = runCopied(project, [
      "config", "models", "--preset", "thorough", "--project", "--yes", "--dry-run", "--download",
    ], { env: machine });
    expect(dry.status).toBe(2);
    expect(dry.stdout).toContain(
      "--dry-run does not install releases; install 9.9.10 first with aidlc config --pin 9.9.10",
    );
  }, 120_000);

  test("from another directory, the printed fix runs as shown, even with shell characters in the path", async () => {
    const parent = temp("aidlc-t304-elsewhere-");
    const project = join(parent, "my app $HOME");
    mkdirSync(project);
    const copied = fullCopyProject();
    cpSync(copied, project, { recursive: true });
    const configured = runCopied(project, [
      "config", "project", "--mcp", "none", "--yes", "--from", join(DIST, "claude"),
    ]);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    writeFileSync(join(project, ".aidlc-version"), `${OTHER_VERSION}\n`);
    const elsewhere = temp("aidlc-t304-cwd-");
    const release = releaseServer(OTHER_VERSION);
    const env = { AIDLC_RELEASE_BASE_URL: release.baseUrl, AIDLC_GH_BIN: FAKE_GH };
    try {
      const result = await runCopiedAsync(
        project,
        ["config", "project", "--mcp", "defaults", "--yes", "--project-dir", project],
        { env, cwd: elsewhere },
      );
      expect(result.status, result.stdout + result.stderr).toBe(4);
      const fix = fixLine(result.stdout);
      expect(fix).toContain(quoteForShell(join(project, ".claude", "tools", "aidlc.ts")));
      expect(fix).toContain(`--project-dir ${quoteForShell(project)}`);
      expect(fix.endsWith(" --download")).toBe(true);
      const followed = await followFix(fix, elsewhere, env);
      expect(followed.status, followed.stdout + followed.stderr).toBe(0);
      expect(frameworkVersionOf(project)).toBe(OTHER_VERSION);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      release.stop();
    }
  }, 180_000);

  test.each([
    ["copy", "root"],
    ["copy", "project"],
    ["native", "root"],
    ["native", "project"],
  ] as const)(
    "a refresh while work is open is done, and its preview keeps the %s command context (%s)",
    (channel, section) => {
      const tree = channel === "copy" ? DIST : DIST_RELEASE;
      const project = temp("aidlc-t304-active-preview-");
      const elsewhere = temp("aidlc-t304-preview-caller-");
      mkdirSync(join(project, ".git"));
      for (const harness of ["claude", "codex"]) {
        cpSync(join(tree, harness, `.${harness}`), join(project, `.${harness}`), {
          recursive: true,
        });
      }
      cpSync(join(tree, "claude", "aidlc"), join(project, "aidlc"), { recursive: true });
      cpSync(join(tree, "codex", "AGENTS.md"), join(project, "AGENTS.md"));
      const configured = runCopied(project, [
        "config", "--harness", "codex", "--from", join(tree, "codex"), "--yes", "--json",
      ], { harnessDir: ".codex" });
      expect(configured.status, configured.stdout + configured.stderr).toBe(0);
      writeFileSync(join(project, ".aidlc-version"), `${AIDLC_VERSION}\n`);

      const intents = join(project, "aidlc", "spaces", "default", "intents");
      const dirName = "260927-active-preview";
      mkdirSync(join(intents, dirName), { recursive: true });
      writeFileSync(join(intents, "intents.json"), JSON.stringify([{
        uuid: "deadbeef-0000-4000-8000-000000000003",
        slug: "active-preview",
        dirName,
        scope: "feature",
        status: "in-flight",
      }]));
      writeFileSync(join(intents, dirName, "aidlc-state.md"),
        "# AI-DLC State Tracking\n\n## Current Status\n- **Status**: Running\n");

      const source = temp("aidlc-t304-preview-source-");
      cpSync(join(tree, "codex"), source, { recursive: true });
      const tool = join(".codex", "tools", "aidlc-command.ts");
      writeFileSync(join(source, tool), `${readFileSync(join(source, tool), "utf-8")}\n// candidate refresh\n`);
      const args = [
        "config",
        ...(section === "project" ? ["project", "--mcp", "none"] : []),
        "--project-dir", project, "--harness", "codex", "--from", source, "--yes", "--json",
      ];
      const options = { harnessDir: ".codex", cwd: elsewhere };
      // Include nested files, directory names and modes, the caller, the source,
      // and machine settings: the preview changes none of them.
      const protectedRoots = [project, elsewhere, source, ISOLATED_MACHINE];
      const before = protectedRoots.map(transactionState);
      const preview = runCopied(project, [...args, "--dry-run"], options);
      expect(preview.status, preview.stdout + preview.stderr).toBe(0);
      const plan = JSON.parse(preview.stdout).data;
      expect(plan.projectDir).toBe(realpathSync(project));
      expect(plan.distribution).toBe("codex");
      expect(plan.actions).toContainEqual(expect.objectContaining({
        path: tool.replaceAll("\\", "/"),
        action: "update",
      }));
      if (section === "project") expect(plan.choices.next.mcp).toBe("none");
      expect(protectedRoots.map(transactionState)).toEqual(before);

      // Applied while the workflow runs, it is done and changes only the project.
      const applied = runCopied(project, args, options);
      expect(applied.status, applied.stdout + applied.stderr).toBe(0);
      const changes = (JSON.parse(applied.stdout).data.changes ?? []) as string[];
      expect(changes).toContain(`Updated. Your open work (default/${dirName}) carries on.`);
      if (channel === "copy") for (const line of changes) expectCopyChannelPurity(line);
      expect(readFileSync(join(project, tool), "utf-8")).toContain("// candidate refresh");
      expect([elsewhere, source, ISOLATED_MACHINE].map(transactionState)).toEqual(before.slice(1));
    },
  );


  test("a pin that is not a release id never reaches a printed message or command", () => {
    // A committed .aidlc-version is repository-controlled text; --quiet prints
    // the remediation alone, so it must not carry shell syntax from the pin.
    for (const pin of ["1.0.0; touch pwned", "$(touch pwned)", "1.0.0\ntouch pwned"]) {
      const project = readmeCopyProject();
      writeFileSync(join(project, ".aidlc-version"), `${pin}\n`);
      for (const extra of [[], ["--from", join(DIST, "claude")]]) {
        const args = ["config", "project", "--mcp", "none", "--yes", ...extra];
        const human = runCopied(project, args);
        expect(human.status).toBe(2);
        expect(human.stdout).toContain(".aidlc-version must contain one release version id");
        expect(human.stdout).toContain(`usage: ${COPY_LAUNCH} config --unpin\n`);
        expect(human.stdout).not.toContain("pwned");
        expect(runCopied(project, [...args, "--quiet"]).stdout)
          .toBe(`${COPY_LAUNCH} config --unpin\n`);
        const json = JSON.parse(runCopied(project, [...args, "--json"]).stdout);
        expect(json.remediation).toBe(`${COPY_LAUNCH} config --unpin`);
        expect(JSON.stringify(json)).not.toContain("pwned");
      }
    }
  }, 120_000);

  test("human config usage errors use the shared lowercase voice", () => {
    const project = readmeCopyProject();
    const result = runCopied(project, [
      "config",
      "models",
      "--preset",
      "balanced",
      "--project",
    ]);
    expect(result.status).toBe(2);
    expect(result.stdout).toStartWith("error:");
    expect(result.stdout).toContain(
      `\nusage: ${COPY_LAUNCH} config models --preset balanced --project --yes`,
    );
    expect(result.stdout).not.toContain("ERROR ");
    expect(result.stdout).not.toContain("Run: ");
  });

  test("copy-channel doctor, config, and error output never leaks native invocations", () => {
    const project = readmeCopyProject();
    const machineRoot = temp("aidlc-t304-machine-");
    const env = { AIDLC_INSTALL_ROOT: machineRoot };
    const git = spawnSync("git", ["init", "-q"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: project,
      encoding: "utf-8",
    });
    expect(git.status, git.stderr ?? "").toBe(0);
    const doctor = runCopied(project, ["doctor", "--verbose"], { env });
    expect(doctor.status).toBe(0);
    // A machine that never checked for updates is not a warning; the passing
    // row names the check in the copy channel's own spelling.
    expect(doctor.stdout).toContain(
      `Update: not checked yet (run \`${COPY_LAUNCH} update --check\` to check)`,
    );
    // The generic fix never quotes the doctor command itself (#1411).
    expect(doctor.stdout).toContain(
      "fix: add --verbose to see the details, correct the named condition, then run doctor again",
    );

    const topTypo = runCopied(project, ["confg"], { env });
    expect(topTypo.status).toBe(2);
    expect(topTypo.stderr).toContain(
      `usage: ${COPY_LAUNCH} <command> [flags]`,
    );

    const sectionTypo = runCopied(project, ["config", "modles"], {
      env: { ...env, AIDLC_TEST_CONFIG_TTY: "1" },
      input: "",
    });
    expect(sectionTypo.status).toBe(2);
    expect(sectionTypo.stderr).toContain(
      `usage: ${COPY_LAUNCH} config <section> [flags]`,
    );

    const noYes = runCopied(project, [
      "config",
      "models",
      "--preset",
      "balanced",
      "--project",
    ], { env });
    expect(noYes.status).toBe(2);

    for (const result of [doctor, topTypo, sectionTypo, noYes]) {
      expectCopyChannelPurity(`${result.stdout}${result.stderr}`);
    }
  });

  test("legacy harness policy breakage collapses to one doctor row", () => {
    const project = readmeCopyProject();
    const path = join(project, ".claude", "tools", "data", "harness.json");
    const harness = JSON.parse(readFileSync(path, "utf-8"));
    harness.models = { schemaVersion: 1 };
    writeFileSync(path, `${JSON.stringify(harness, null, 2)}\n`);
    const doctor = runCopied(project, ["doctor", "--json"]);
    expect(doctor.status).toBe(1);
    const checks = (JSON.parse(doctor.stdout) as {
      data: { checks: Array<{ label: string; fix?: string }> };
    }).data.checks;
    const legacy = checks.filter((check) =>
      `${check.label} ${check.fix ?? ""}`.includes(
        "legacy policy key(s)",
      )
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0].label).toContain("Harness data:");
    expect(legacy[0].fix).toContain(
      "Remove models",
    );
  });
});

describe("t304 first-run prompt and detection safety", () => {
  test("EOF at a no-default harness prompt cancels with bounded output", () => {
    const result = runWizard("");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Nothing written: this needs an answer, and the input is closed.");
    expect(result.stdout.length).toBeLessThan(20_000);
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
  });

  test("EOF mid-customize cancels with bounded output", () => {
    const result = runWizard("1\n2");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Nothing written: this needs an answer, and the input is closed.");
    expect(result.stdout.length).toBeLessThan(20_000);
  });

  test("a same-named executable is not detected when its version probe fails", () => {
    expect(probeHarnessCli("claude", {
      interactivePath: "/fixture",
      which: () => "/fixture/claude",
      run: () => ({ status: 1, stdout: "not claude\n" }),
    })).toEqual(expect.objectContaining({
      status: "missing",
      path: "/fixture/claude",
    }));
    expect(probeHarnessCli("cursor", {
      interactivePath: "/fixture",
      which: (command) => command === "cursor" ? "/fixture/cursor" : null,
      run: () => ({ status: 0, stdout: "Cursor 1.0.0\n" }),
    })).toEqual(expect.objectContaining({
      command: "cursor",
      status: "found",
    }));
  });

  test("Windows PATH remediation names the actual User PATH directory", () => {
    expect(firstRunPathRemediation(
      "win32",
      "C:\\Users\\Example\\AppData\\Local\\aidlc\\bin",
    )).toEqual([
      "Add C:\\Users\\Example\\AppData\\Local\\aidlc\\bin to your User PATH in Windows Settings, then open a new terminal.",
    ]);
    expect(firstRunPathRemediation("linux", "/home/example/.local/bin").join("\n"))
      .toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  test("recommended defaults preserve the current provider without credentials", () => {
    // Claude Code, the recommended defaults, then the status line question (#1407).
    const result = runWizard("1\n\n\n", { hasCredentials: false });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("current model provider preserved");
    expect(result.stdout).not.toContain("Choose and configure a model provider");
    expect(result.stdout).not.toContain("Run: ");
    expectCopyChannelPurity(result.stdout);
    const harness = JSON.parse(
      readFileSync(join(result.project, ".claude", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(harness.providers).toEqual(expect.objectContaining({
      provider: "current",
    }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro recommended defaults record no provider answer", () => {
    const result = runWizard("6\n\n");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "no provider settings; model access comes with Kiro CLI",
    );
    const harness = JSON.parse(
      readFileSync(join(result.project, ".kiro", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(harness.providers).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The provider answer is harness-dependent, so a harness change at the
  // check-your-answers table must re-derive it. Before the fix the previous
  // harness's answer was applied: Kiro recorded a provider and chased model
  // access it never needed.
  test("changing the harness at the summary re-derives the provider answer", () => {
    // Claude Code first (1), customize (2), accept every step, then edit step 1
    // to Kiro CLI (6) and apply.
    const toKiro = runWizard("1\n2\n\n\n\n\n\n\n1\n6\n\n");
    expect(toKiro.status, toKiro.stdout + toKiro.stderr).toBe(0);
    expect(toKiro.stdout).toContain("2. Provider     keep current");
    // On Kiro CLI the row is the session model (personal Kiro settings); Kiro
    // is not readable in this test, so nothing is chosen or written for it.
    expect(toKiro.stdout).toContain(
      "2. Model        unchanged (Kiro settings not read)",
    );
    expect(toKiro.stdout).not.toContain("Verify Amazon Bedrock model access");
    const kiro = JSON.parse(
      readFileSync(join(toKiro.project, ".kiro", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(kiro.providers).toBeUndefined();

    // Kiro CLI first (6 — Devin CLI joined the harness list at 5), customize
    // (2), accept every step (step 2 asks nothing when Kiro's settings cannot
    // be read), then edit step 1 to Claude Code (1) and apply.
    // Ending on Claude Code, setup then asks the status line question (#1407).
    const toClaude = runWizard("6\n2\n\n\n\n\n\n1\n1\n\n\n");
    expect(toClaude.status, toClaude.stdout + toClaude.stderr).toBe(0);
    expect(toClaude.stdout).not.toContain("Claude Code provides its own model access");
    expect(toClaude.stdout).toContain("2. Provider     keep current");
    const claude = JSON.parse(
      readFileSync(join(toClaude.project, ".claude", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(claude.providers.provider).toBe("current");
    expect(claude.providers.pendingActions).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The default preset follows the harness the same way: a preset changes
  // nothing on Cursor, so setup records none there.
  test("changing the harness at the summary re-derives the default preset", () => {
    const recordedModels = (project: string) => {
      const path = join(project, "aidlc.settings.json");
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")).models : undefined;
    };
    // Claude Code first (1), customize (2), accept every step, then edit step 1
    // to Cursor (4) and apply.
    const toCursor = runWizard("1\n2\n\n\n\n\n\n\n1\n4\n\n");
    expect(toCursor.status, toCursor.stdout + toCursor.stderr).toBe(0);
    expect(toCursor.stdout).toContain("1. Harness      Cursor");
    expect(toCursor.stdout).toContain("3. Preset       none (unchanged)");
    expect(toCursor.stdout).toContain("6. Preset in    n/a (no preset recorded)");
    expect(recordedModels(toCursor.project)).toBeUndefined();

    // Cursor first (4), customize (2), accept every step (step 3 defaults to
    // unchanged there, so step 6 asks nothing), then edit step 1 to Claude Code
    // (1) and apply.
    // Ending on Claude Code, setup then asks the status line question (#1407).
    const toClaude = runWizard("4\n2\n\n\n\n\n\n1\n1\n\n\n");
    expect(toClaude.status, toClaude.stdout + toClaude.stderr).toBe(0);
    expect(toClaude.stdout).toContain("4. unchanged   records no preset (recommended, default)");
    expect(toClaude.stdout).toContain("3. Preset       balanced");
    expect(recordedModels(toClaude.project)?.preset).toBe("balanced");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // "unchanged" is the person's models answer: it records no preset, and the
  // next refresh does not ask about models again.
  test("unchanged at the preset step records the models answer and no preset", () => {
    // Claude Code (1), customize (2), keep steps 1 and 2, unchanged (4) at step
    // 3, keep steps 4 and 5 (step 6 asks nothing), apply, then the status line.
    const wizard = runWizard("1\n2\n\n\n4\n\n\n\n\n");
    expect(wizard.status, wizard.stdout + wizard.stderr).toBe(0);
    expect(wizard.stdout).toContain("3. Preset       none (unchanged)");
    expect(existsSync(join(wizard.project, "aidlc.settings.json"))).toBe(false);
    const harness = JSON.parse(
      readFileSync(join(wizard.project, ".claude", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(harness.modelsAnswer).toEqual({ schemaVersion: 1, kept: true });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t304 diagnostics and release truthfulness", () => {
  test("corrupt harness JSON is a failing provider doctor row with recovery", () => {
    const project = readmeCopyProject();
    const path = join(project, ".claude", "tools", "data", "harness.json");
    writeFileSync(path, "{\n");
    const check = providerDoctorCheck(project);
    expect(check).toEqual(expect.objectContaining({
      pass: false,
      label: "Providers: could not read recorded answers",
    }));
    expect(check.severity).toBeUndefined();
    expect(check.fix).toContain("restore");
  });

  test("answers recorded by a newer release are a warning naming that release, not a restore", () => {
    const project = readmeCopyProject();
    const data = join(project, ".claude", "tools", "data");
    const stampPath = join(data, "aidlc-stamp.json");
    const stamp = JSON.parse(readFileSync(stampPath, "utf-8"));
    writeFileSync(stampPath, `${JSON.stringify({ ...stamp, frameworkVersion: OTHER_VERSION }, null, 2)}\n`);
    const harnessPath = join(data, "harness.json");
    const harness = JSON.parse(readFileSync(harnessPath, "utf-8"));
    writeFileSync(harnessPath, `${JSON.stringify({
      ...harness,
      providers: { schemaVersion: 1, provider: "introduced-later" },
    }, null, 2)}\n`);
    const check = providerDoctorCheck(project);
    expect(check).toEqual(expect.objectContaining({
      pass: false,
      severity: "warn",
      label: `Providers: recorded answers are from aidlc ${OTHER_VERSION}, newer than this aidlc ${AIDLC_VERSION}`,
    }));
    expect(check.fix).not.toContain("restore");
    expect(check.fix).toContain(OTHER_VERSION);
    // With that release installed, the fix names where it is. Neither fix
    // repeats the doctor command line, which VS Code would cut the report at (#1411).
    const prior = process.env.AIDLC_INSTALL_ROOT;
    process.env.AIDLC_INSTALL_ROOT = join(temp("aidlc-t304-newer-answers-"), "share", "aidlc");
    let installed: ReturnType<typeof providerDoctorCheck>;
    try {
      const executable = installedExecutablePath(OTHER_VERSION);
      mkdirSync(join(executable, ".."), { recursive: true });
      writeFileSync(executable, "");
      installed = providerDoctorCheck(project);
      expect(installed.fix).toContain(`run doctor with aidlc ${OTHER_VERSION} to check them; it is at \`${executable}\``);
    } finally {
      if (prior === undefined) delete process.env.AIDLC_INSTALL_ROOT;
      else process.env.AIDLC_INSTALL_ROOT = prior;
    }
    for (const row of [check, installed]) {
      const printed = `${row.label}\n  fix: ${row.fix}\n`;
      for (const commandLine of doctorCommandLines(".claude")) {
        expect(vscodeVisibleOutput(printed, commandLine), commandLine).toBe(printed);
      }
    }
  });

  test("doctor judges the project stamp against the pinned engine", () => {
    const stampRow = (pin: string, stampVersion: string) => {
      const project = readmeCopyProject();
      const stampPath = join(project, ".claude", "tools", "data", "aidlc-stamp.json");
      const stamp = JSON.parse(readFileSync(stampPath, "utf-8"));
      writeFileSync(stampPath, `${JSON.stringify({ ...stamp, frameworkVersion: stampVersion }, null, 2)}\n`);
      writeFileSync(join(project, ".aidlc-version"), `${pin}\n`);
      const doctor = spawnSync(
        process.execPath,
        [join(project, ".claude", "tools", "aidlc.ts"), "doctor", "--json", "--project-dir", project],
        {
          cwd: project,
          env: cleanEnv(),
          encoding: "utf-8",
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        },
      );
      const checks = (JSON.parse(doctor.stdout) as {
        data: { checks: Array<{ pass: boolean; severity?: string; label: string; fix?: string }> };
      }).data.checks;
      return checks.find((check) => check.label.startsWith("Project runtime stamp"));
    };
    // The pin matches the project files: the engine that serves the project
    // is the pinned one, so this is not skew even though doctor runs elsewhere.
    const aligned = stampRow(OTHER_VERSION, OTHER_VERSION);
    expect(aligned).toEqual(expect.objectContaining({
      pass: true,
      label: `Project runtime stamp: ${OTHER_VERSION} (claude); pinned engine: ${OTHER_VERSION} (machine active: ${AIDLC_VERSION})`,
    }));
    expect(aligned?.severity).toBeUndefined();
    // Files from the running release under a pin to another one are skew.
    const skewed = stampRow(OTHER_VERSION, AIDLC_VERSION);
    expect(skewed).toEqual(expect.objectContaining({
      pass: false,
      label: `Project runtime stamp: ${AIDLC_VERSION}; pinned engine: ${OTHER_VERSION} (machine active: ${AIDLC_VERSION})`,
    }));
    expect(skewed?.fix).toContain("config --harness claude");
    expect(skewed?.fix).toContain(`config --pin ${AIDLC_VERSION}`);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("HTTP 404 explains that no native release is published yet", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("missing", { status: 404 }),
    });
    try {
      await expect(acquireRelease({
        version: "9.9.9",
        names: ["aidlc-linux-x64"],
        baseUrl: `http://127.0.0.1:${server.port}`,
      })).rejects.toThrow("No published native release is available yet");
    } finally {
      server.stop(true);
    }
  });
});

describe("t304 transaction boundaries", () => {
  test("candidate validation cannot race a stale destination into commit", () => {
    const root = temp("aidlc-t304-transaction-race-");
    const target = join(root, "value.txt");
    writeFileSync(target, "planned\n");
    const planned = transactionState(target);

    expect(() =>
      executePlan({
        schemaVersion: 1,
        root,
        operations: [writeOperation("value.txt", "replacement\n", planned)],
      }, {
        validateCandidates: () => {
          writeFileSync(target, "concurrent\n");
        },
      })
    ).toThrow("value.txt: source changed after planning");
    expect(readFileSync(target, "utf-8")).toBe("concurrent\n");
  });

  test("machine scope excludes unrelated descendants of the shared lock root", () => {
    const home = temp("aidlc-t304-route-scope-");
    const install = join(home, ".local", "share", "aidlc");
    const bin = join(home, ".local", "bin");
    mkdirSync(join(home, ".local"), { recursive: true });
    const prior = {
      install: process.env.AIDLC_INSTALL_ROOT,
      bin: process.env.AIDLC_BIN_DIR,
      route: process.env.AIDLC_ROUTE_ID,
      scope: process.env.AIDLC_ROUTE_MUTATION_SCOPE,
      project: process.env.AIDLC_ROUTE_PROJECT_DIR,
    };
    process.env.AIDLC_INSTALL_ROOT = install;
    process.env.AIDLC_BIN_DIR = bin;
    process.env.AIDLC_ROUTE_ID = "test-machine";
    process.env.AIDLC_ROUTE_MUTATION_SCOPE = "machine";
    process.env.AIDLC_ROUTE_PROJECT_DIR = home;
    try {
      const root = machineTransactionRoot();
      const unrelated = join(home, ".local", "unrelated-app", "owned.txt");
      expect(() =>
        executePlan({
          schemaVersion: 1,
          root,
          operations: [
            writeOperation(
              relative(root, canonicalPolicyPath(unrelated)),
              "no\n",
              "absent",
            ),
          ],
        })
      ).toThrow("machine mutation scope cannot mutate project path");
      expect(existsSync(unrelated)).toBe(false);

      const owned = join(install, "owned.txt");
      executePlan({
        schemaVersion: 1,
        root,
        operations: [
          writeOperation(
            relative(root, canonicalPolicyPath(owned)),
            "yes\n",
            "absent",
          ),
        ],
      });
      expect(readFileSync(owned, "utf-8")).toBe("yes\n");
    } finally {
      const restore = (name: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      restore("AIDLC_INSTALL_ROOT", prior.install);
      restore("AIDLC_BIN_DIR", prior.bin);
      restore("AIDLC_ROUTE_ID", prior.route);
      restore("AIDLC_ROUTE_MUTATION_SCOPE", prior.scope);
      restore("AIDLC_ROUTE_PROJECT_DIR", prior.project);
    }
  });
});

// A project a newer AI-DLC set up, cloned by someone whose AI-DLC is this
// checkout's release: config changes nothing in it, says so, and names the
// update and the pin; at a terminal on a native install it offers the update.
describe("config in a project a newer AI-DLC set up", () => {
  const NEWER = OTHER_VERSION;
  const PREVIEW = "9.9.9-preview.20261117.1";

  function stampedSource(version: string): string {
    const source = temp("aidlc-t304-newer-source-");
    cpSync(join(DIST_RELEASE, "claude"), source, { recursive: true });
    const path = join(source, ".claude", "tools", "data", "aidlc-stamp.json");
    const stamp = JSON.parse(readFileSync(path, "utf-8"));
    writeFileSync(path, `${JSON.stringify({ ...stamp, frameworkVersion: version }, null, 2)}\n`);
    return source;
  }

  // Set up by config itself from the newer release's files, so the stamp and
  // the install record agree, with one piece of work open.
  function setUpWith(version: string): { project: string; env: NodeJS.ProcessEnv } {
    const { project, machine } = configuredNativeProject();
    const env = { ...machine, AIDLC_RUNTIME_ROOT: DIST_RELEASE };
    const setUp = runCopied(project, ["config", "--from", stampedSource(version), "--force", "--yes"], { env });
    if (setUp.status !== 0) throw new Error(setUp.stdout + setUp.stderr);
    const intents = join(project, "aidlc", "spaces", "default", "intents");
    mkdirSync(join(intents, "261117-gift-cards"), { recursive: true });
    writeFileSync(join(intents, "intents.json"), JSON.stringify([{
      uuid: "deadbeef-0000-4000-8000-000000000011",
      slug: "gift-cards",
      dirName: "261117-gift-cards",
      scope: "feature",
      status: "in-flight",
    }]));
    writeFileSync(join(intents, "261117-gift-cards", "aidlc-state.md"),
      "# AI-DLC State Tracking\n\n## Current Status\n- **Status**: Running\n");
    expect(frameworkVersionOf(project)).toBe(version);
    return { project, env };
  }

  function tree(project: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const rel of readdirSync(project, { recursive: true }) as string[]) {
      const path = join(project, rel);
      if (existsSync(path) && !lstatSync(path).isDirectory()) files[rel] = digest(path);
    }
    return files;
  }

  const down = `To take the project down to ${AIDLC_VERSION} instead: \`aidlc config --pin ${AIDLC_VERSION} --yes\` ` +
    "(this pins the version for everyone on the project).";
  // The way on names the person's own command, so what they asked for is what runs after the update.
  const step = (version: string, args: readonly string[] = []) =>
    `To carry on: \`aidlc update --version ${version}\`, then \`${["aidlc", "config", ...args].join(" ")}\` in this project. ${down}`;
  const nothing = (args: readonly string[] = []) =>
    `Nothing changed: this project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION}. ${step(NEWER, args)}`;

  test("with no terminal, a plain config, --yes and a refreshing section change nothing and name both ways on", () => {
    const { project, env } = setUpWith(NEWER);
    const before = tree(project);
    for (
      const args of [
        [],
        ["--yes"],
        ["--harness", "claude", "--yes"],
        ["--force", "--yes"],
        ["--dry-run"],
        ["--yes", "--quiet"],
      ]
    ) {
      const result = runCopied(project, ["config", ...args], { env });
      expect(result.status, `${args.join(" ")}\n${result.stdout}${result.stderr}`).toBe(5);
      expect(result.stdout.trim()).toBe(nothing(args));
      expect(tree(project)).toEqual(before);
    }
    // A mirror named for the download is asked for again, never printed.
    const mirrored = runCopied(project, ["config", "--download", "--release-base-url", "http://127.0.0.1:9/mirror", "--yes"], { env });
    expect(mirrored.status, mirrored.stdout + mirrored.stderr).toBe(5);
    expect(mirrored.stdout).toContain(
      `To carry on, with the same --release-base-url on both: \`aidlc update --version ${NEWER}\`, then ` +
        "`aidlc config --download --yes` in this project.",
    );
    expect(mirrored.stdout).not.toContain("127.0.0.1:9/mirror");
    // A CA bundle named for the download is in both commands, so each works as typed.
    const ca = join(temp("aidlc-t304-ca-"), "ca.pem");
    writeFileSync(ca, "not a certificate\n");
    const bundled = runCopied(project, ["config", "--download", "--ca-bundle", ca, "--yes"], { env });
    expect(bundled.status, bundled.stdout + bundled.stderr).toBe(5);
    expect(bundled.stdout).toContain(
      `To carry on: \`aidlc update --version ${NEWER} --ca-bundle ${quoteForShell(ca)}\`, then ` +
        `\`aidlc config --download --ca-bundle ${quoteForShell(ca)} --yes\` in this project.`,
    );
    // A plan token is for a plan this release made: the command after the update makes its own.
    const token = runCopied(project, ["config", "--plan-token", "stale", "--yes"], { env });
    expect(token.status, token.stdout + token.stderr).toBe(5);
    expect(token.stdout.trim()).toBe(nothing(["--yes"]));
    expect(tree(project)).toEqual(before);
    // A section that refreshes is told to run itself again after the update.
    const section = runCopied(project, ["config", "project", "--mcp", "defaults", "--yes"], { env });
    expect(section.status, section.stdout + section.stderr).toBe(5);
    expect(section.stdout.trim()).toBe(
      `Nothing changed: this project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION}. ` +
        `To carry on: \`aidlc update --version ${NEWER}\`, then \`aidlc config project --mcp defaults --yes\` in this project. ${down}`,
    );
    expect(tree(project)).toEqual(before);
    // A mistyped section flag is the section's own usage error, before anything else.
    const typo = runCopied(project, ["config", "project", "--mpc", "defaults", "--yes"], { env });
    expect(typo.status, typo.stdout + typo.stderr).toBe(2);
    expect(typo.stdout).not.toContain("Nothing changed");
    // Run from outside the project, both commands name it.
    const outside = runCopied(project, ["config", "--yes", "--project-dir", project], { env, cwd: temp("aidlc-t304-elsewhere-") });
    expect(outside.status, outside.stdout + outside.stderr).toBe(5);
    expect(outside.stdout).toContain(`then \`aidlc config --project-dir ${quoteForShell(project)} --yes\` in this project`);
    expect(outside.stdout).toContain(`\`aidlc config --pin ${AIDLC_VERSION} --yes --project-dir ${quoteForShell(project)}\``);
    const json = JSON.parse(runCopied(project, ["config", "--yes", "--json"], { env }).stdout);
    expect({ ok: json.ok, code: json.code, status: json.status, message: json.message })
      .toEqual({ ok: true, code: 5, status: "action-needed", message: nothing(["--yes", "--json"]) });
    expect(tree(project)).toEqual(before);
  }, 180_000);

  test("a section that rewrites none of the release's files runs as before, on the project's own release", () => {
    const { project, env } = setUpWith(NEWER);
    const result = runCopied(project, ["config", "models", "--preset", "balanced", "--project", "--yes"], { env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Nothing changed");
    expect(frameworkVersionOf(project)).toBe(NEWER);
  }, 120_000);

  test("at a terminal it offers the update; no leaves the project as it is", () => {
    const { project, env } = setUpWith(NEWER);
    const before = tree(project);
    const declined = runCopied(project, ["config"], { env: { ...env, AIDLC_TEST_CONFIG_TTY: "1" }, input: "n\n" });
    expect(declined.status, declined.stdout + declined.stderr).toBe(5);
    expect(declined.stdout).toContain(
      `This project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION}. ` +
        `Update AI-DLC on this computer to ${NEWER} now and carry on? [Y/n]:`,
    );
    expect(declined.stdout).toContain(`Nothing changed. ${step(NEWER)}`);
    expect(declined.stdout).not.toContain("Setup check");
    expect(tree(project)).toEqual(before);
    // Nobody is there to answer an unattended run.
    const unattended = runCopied(project, ["config"], {
      env: { ...env, AIDLC_TEST_CONFIG_TTY: "1", AIDLC_UNATTENDED: "1" },
      input: "\n",
    });
    expect(unattended.status, unattended.stdout + unattended.stderr).toBe(5);
    expect(unattended.stdout.trim()).toBe(nothing());
    // Closed input leaves the question unanswered: nothing changes.
    const closed = runCopied(project, ["config"], { env: { ...env, AIDLC_TEST_CONFIG_TTY: "1" } });
    expect(closed.status, closed.stdout + closed.stderr).toBe(5);
    expect(closed.stdout).toContain(`[Y/n]: \nNothing changed. ${step(NEWER)}`);
    // A section that refreshes asks none of its own questions first.
    const section = runCopied(project, ["config", "project"], { env: { ...env, AIDLC_TEST_CONFIG_TTY: "1" }, input: "\n\n\n\n" });
    expect(section.status, section.stdout + section.stderr).toBe(5);
    expect(section.stdout.trim()).toBe(
      `Nothing changed: this project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION}. ` +
        `To carry on: \`aidlc update --version ${NEWER}\`, then \`aidlc config project\` in this project. ${down}`,
    );
    expect(tree(project)).toEqual(before);
  }, 180_000);

  test.skipIf(process.platform === "win32")(
    "at a terminal, yes updates this computer to the project's release and hands the command to it",
    async () => {
      const { project, env } = setUpWith(NEWER);
      const before = tree(project);
      // The newer release's aidlc records what it was asked to run.
      const asked = join(temp("aidlc-t304-newer-asked-"), "args");
      const binary = join(temp("aidlc-t304-newer-bin-"), "aidlc");
      writeFileSync(binary, [
        "#!/bin/sh",
        `if [ "$1" = "version" ]; then printf 'aidlc %s (runtime %s)\\n' '${NEWER}' '${NEWER}'; exit 0; fi`,
        `printf '%s\\n' "$*" > '${asked}'`,
        "",
      ].join("\n"), { mode: 0o755 });
      const root = temp("aidlc-t304-newer-release-");
      writeReleaseFixture({ root, version: NEWER, distributions: ["claude"], binaryFrom: binary });
      const server = serveReleaseFixture(root);
      try {
        // The mirror named for the download is the one the update takes.
        const mirror = ["--download", "--release-base-url", server.baseUrl];
        const result = await runCopiedAsync(project, ["config", "--harness", "claude", ...mirror], {
          env: { ...env, AIDLC_TEST_CONFIG_TTY: "1", AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable", AIDLC_GH_BIN: FAKE_GH },
          input: "\n",
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(`Update AI-DLC on this computer to ${NEWER} now and carry on? [Y/n]:`);
        expect(readFileSync(join(env.AIDLC_INSTALL_ROOT as string, "active-version"), "utf-8").trim()).toBe(NEWER);
        expect(readFileSync(asked, "utf-8").trim()).toBe(`config --harness claude ${mirror.join(" ")}`);
        expect(tree(project)).toEqual(before);
      } finally {
        server.stop();
      }
    },
    180_000,
  );

  // `--harness kiro` on a Kiro CLI (V2) tree switches .kiro to Kiro in place:
  // the tree a newer release set up is read where the switch would write.
  test("a switch in place from a tree a newer release set up changes nothing", () => {
    const root = temp("aidlc-t304-newer-switch-machine-");
    const env = { AIDLC_INSTALL_ROOT: join(root, "share", "aidlc"), AIDLC_BIN_DIR: join(root, "bin"), AIDLC_RUNTIME_ROOT: DIST_RELEASE };
    const project = temp("aidlc-t304-newer-switch-");
    mkdirSync(join(project, ".git"));
    cpSync(join(DIST_RELEASE, "kiro"), project, { recursive: true });
    const source = temp("aidlc-t304-newer-switch-source-");
    cpSync(join(DIST_RELEASE, "kiro"), source, { recursive: true });
    const stampPath = join(source, ".kiro", "tools", "data", "aidlc-stamp.json");
    writeFileSync(stampPath, `${JSON.stringify({ ...JSON.parse(readFileSync(stampPath, "utf-8")), frameworkVersion: NEWER }, null, 2)}\n`);
    const setUp = runCopied(project, ["config", "--from", source, "--force", "--yes"], { env, harnessDir: ".kiro" });
    expect(setUp.status, setUp.stdout + setUp.stderr).toBe(0);
    const before = tree(project);
    const switched = runCopied(project, ["config", "--harness", "kiro", "--yes"], { env, harnessDir: ".kiro" });
    expect(switched.status, switched.stdout + switched.stderr).toBe(5);
    expect(switched.stdout.trim()).toBe(
      `Nothing changed: this project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION}. ` +
        `To carry on: \`aidlc update --version ${NEWER}\`, then \`aidlc config --harness kiro --yes\` in this project. ${down}`,
    );
    expect(tree(project)).toEqual(before);
    // At a terminal the switch's own question is not asked first.
    const asked = runCopied(project, ["config", "--harness", "kiro"], {
      env: { ...env, AIDLC_TEST_CONFIG_TTY: "1" },
      harnessDir: ".kiro",
      input: "n\n",
    });
    expect(asked.status, asked.stdout + asked.stderr).toBe(5);
    expect(asked.stdout).not.toContain("in place?");
    expect(asked.stdout).toContain(`Update AI-DLC on this computer to ${NEWER} now and carry on? [Y/n]:`);
    expect(tree(project)).toEqual(before);
  }, 180_000);

  // Kiro CLI (V2) is the harness whose id (kiro) and typed name (kiro-v2) differ:
  // the newer release reads the name the person typed.
  test.skipIf(process.platform === "win32")("the hand-off on yes carries the harness name as the person typed it", async () => {
    const root = temp("aidlc-t304-newer-kiro-machine-");
    const env = {
      AIDLC_INSTALL_ROOT: join(root, "share", "aidlc"),
      AIDLC_BIN_DIR: join(root, "bin"),
      AIDLC_RUNTIME_ROOT: DIST_RELEASE,
    };
    const project = temp("aidlc-t304-newer-kiro-");
    mkdirSync(join(project, ".git"));
    cpSync(join(DIST_RELEASE, "kiro"), project, { recursive: true });
    const source = temp("aidlc-t304-newer-kiro-source-");
    cpSync(join(DIST_RELEASE, "kiro"), source, { recursive: true });
    const stampPath = join(source, ".kiro", "tools", "data", "aidlc-stamp.json");
    writeFileSync(stampPath, `${JSON.stringify({ ...JSON.parse(readFileSync(stampPath, "utf-8")), frameworkVersion: NEWER }, null, 2)}\n`);
    const setUp = runCopied(project, ["config", "--from", source, "--force", "--yes"], { env, harnessDir: ".kiro" });
    expect(setUp.status, setUp.stdout + setUp.stderr).toBe(0);
    const asked = join(temp("aidlc-t304-newer-kiro-asked-"), "args");
    const binary = join(temp("aidlc-t304-newer-kiro-bin-"), "aidlc");
    writeFileSync(binary, [
      "#!/bin/sh",
      `if [ "$1" = "version" ]; then printf 'aidlc %s (runtime %s)\\n' '${NEWER}' '${NEWER}'; exit 0; fi`,
      `printf '%s\\n' "$*" > '${asked}'`,
      "",
    ].join("\n"), { mode: 0o755 });
    const release = temp("aidlc-t304-newer-kiro-release-");
    writeReleaseFixture({ root: release, version: NEWER, distributions: ["kiro"], binaryFrom: binary });
    const server = serveReleaseFixture(release);
    try {
      const result = await runAsync([BUN, join(project, ".kiro", "tools", "aidlc.ts"), "config", "--harness", "kiro-v2"], {
        cwd: project,
        env: { ...env, AIDLC_TEST_CONFIG_TTY: "1", AIDLC_RELEASE_BASE_URL: server.baseUrl, AIDLC_GH_BIN: FAKE_GH },
        input: "y\n",
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(asked, "utf-8").trim()).toBe("config --harness kiro-v2");
    } finally {
      server.stop();
    }
  }, 180_000);

  test("the pin it names takes the project down to this computer's release, as a pin always has", async () => {
    const { project, env } = setUpWith(NEWER);
    const result = runCopied(project, ["config", "--yes"], { env });
    const pin = /To take the project down to \S+ instead: `aidlc (config --pin \S+ --yes)`/.exec(result.stdout)?.[1];
    expect(pin, result.stdout).toBe(`config --pin ${AIDLC_VERSION} --yes`);
    const release = temp("aidlc-t304-this-release-");
    writeReleaseFixture({ root: release, version: AIDLC_VERSION, binary: "bytes", distributions: ["claude"] });
    const pinned = runCopied(project, [...(pin as string).split(" "), "--from", release], {
      env: { ...env, AIDLC_GH_BIN: FAKE_GH },
    });
    expect(pinned.status, pinned.stdout + pinned.stderr).toBe(0);
    expect(pinned.stdout).toContain(`Pinned this project to aidlc ${AIDLC_VERSION}.`);
    // The pin as a teammate commits it: the next config takes the files down to it.
    const { project: teammate, env: teammateEnv } = setUpWith(NEWER);
    writeFileSync(join(teammate, ".aidlc-version"), `${AIDLC_VERSION}\n`);
    const refreshed = runCopied(teammate, ["config", "--yes"], { env: teammateEnv });
    expect(refreshed.status, refreshed.stdout + refreshed.stderr).toBe(0);
    expect(refreshed.stdout).not.toContain("Nothing changed");
    expect(frameworkVersionOf(teammate)).toBe(AIDLC_VERSION);
  }, 180_000);

  test("a project set up with an older release still refreshes to this one", () => {
    const { project, env } = setUpWith("2.10.0");
    const result = runCopied(project, ["config", "--yes"], { env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Nothing changed");
    expect(frameworkVersionOf(project)).toBe(AIDLC_VERSION);
  }, 120_000);

  test.skipIf(process.platform === "win32")("a package manager's install names its own update", () => {
    const { project, env } = setUpWith(NEWER);
    const result = runCopied(project, ["config", "--yes"], {
      env: { ...env, AIDLC_COMPILED_EXECUTABLE: "/opt/homebrew/bin/aidlc" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(5);
    expect(result.stdout.trim()).toBe(
      `Nothing changed: this project was set up with AI-DLC ${NEWER}, and this computer is on ${AIDLC_VERSION} from ` +
        `Homebrew. To carry on: brew upgrade aidlc, then \`aidlc config --yes\` in this project. ${down}`,
    );
    // For a preview, AI-DLC names no package manager step: what this computer needs, then the pin.
    const fromPreview = setUpWith(PREVIEW).project;
    const preview = runCopied(fromPreview, ["config", "--yes"], {
      env: { ...env, AIDLC_COMPILED_EXECUTABLE: "/opt/homebrew/bin/aidlc" },
    });
    expect(preview.status, preview.stdout + preview.stderr).toBe(5);
    expect(preview.stdout.trim()).toBe(
      `Nothing changed: this project was set up with AI-DLC ${PREVIEW}, a preview release, and this computer is on ` +
        `${AIDLC_VERSION} from Homebrew, and AI-DLC has no Homebrew step to name for a preview release. ` +
        `To carry on, this computer needs that preview release. ${down}`,
    );
    // Beside it, a harness added from this computer's release names no command for the newer tree.
    const added = runCopied(project, ["config", "--harness", "codex", "--yes"], {
      env: { ...env, AIDLC_COMPILED_EXECUTABLE: "/opt/homebrew/bin/aidlc" },
    });
    expect(added.status, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain(`Claude Code (.claude) is on ${NEWER}.\n`);
    expect(added.stdout).not.toContain("To bring");
  }, 180_000);

  test("at a terminal a preview is named as one, and a failed update names the pin", () => {
    const { project, env } = setUpWith(PREVIEW);
    const before = tree(project);
    const result = runCopied(project, ["config"], {
      env: { ...env, AIDLC_TEST_CONFIG_TTY: "1", AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" },
      input: "y\n",
    });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).toContain(
      `This project was set up with AI-DLC ${PREVIEW}, and this computer is on ${AIDLC_VERSION}. ` +
        `Update AI-DLC on this computer to the preview release ${PREVIEW} now and carry on? [Y/n]:`,
    );
    expect(result.stdout).toContain(`Nothing in this project changed. ${down}`);
    expect(tree(project)).toEqual(before);
  }, 120_000);

  test("a harness added beside the newer tree names the way up for the one just added", () => {
    const { project, env } = setUpWith(NEWER);
    const added = runCopied(project, ["config", "--harness", "codex", "--yes"], { env });
    expect(added.status, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain(
      `Claude Code (.claude) is on ${NEWER}. To bring Codex CLI to ${NEWER} too: ` +
        `\`aidlc update --version ${NEWER}\`, then \`aidlc config --harness codex\`.\n`,
    );
    expect(frameworkVersionOf(project)).toBe(NEWER);
    // Files named for the harness added, newer still than that tree: the tree is behind them, so no way up to it.
    const newest = temp("aidlc-t304-newest-codex-");
    cpSync(join(DIST_RELEASE, "codex"), newest, { recursive: true });
    const codexStamp = join(newest, ".codex", "tools", "data", "aidlc-stamp.json");
    writeFileSync(codexStamp, `${JSON.stringify({ ...JSON.parse(readFileSync(codexStamp, "utf-8")), frameworkVersion: "9.9.10" }, null, 2)}\n`);
    const ahead = runCopied(project, ["config", "--harness", "codex", "--from", newest, "--force", "--yes"], { env });
    expect(ahead.status, ahead.stdout + ahead.stderr).toBe(0);
    expect(ahead.stdout).toContain(`Claude Code (.claude) is still on ${NEWER}.`);
    expect(ahead.stdout).not.toContain(" too: ");
  }, 120_000);

  test("a copied project's own tool is not stopped by it", () => {
    const project = fullCopyProject();
    const path = join(project, ".claude", "tools", "data", "aidlc-stamp.json");
    writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), frameworkVersion: NEWER }, null, 2)}\n`);
    const result = runCopied(project, ["config", "--yes"], { env: { AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9/unreachable" } });
    expect(result.stdout).not.toContain("Nothing changed");
  }, 120_000);
});
