// covers: tool:aidlc-init, function:readTerminalLine

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { readTerminalLine } from "../../core/tools/aidlc-command.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { TransactionFilesystemError } from "../../core/tools/aidlc-transaction.ts";
import { projectionFiles } from "../../core/tools/aidlc-distribution.ts";
import { firstRunFailureLines, firstRunPathRemediation } from "../../core/tools/aidlc-init.ts";
import { harnessCliLeads, launchedFromEditorTerminal } from "../../core/tools/aidlc-config-diagnostics.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
const BUN = process.execPath;
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const RUNTIME = join(REPO_ROOT, "dist-release");
const temporary: string[] = [];
// Complete overrides keep PTY tests independent of shell startup PATH additions.
const HARNESS_NAMES = [
  "claude",
  "codex",
  "copilot",
  "cursor",
  "kiro",
  "kiro-ide",
  "opencode",
] as const;

afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

function executable(path: string, output = ""): void {
  writeFileSync(
    path,
    `#!/bin/sh\n${output ? `printf '%s\\n' ${JSON.stringify(output)}` : "exit 0"}\n`,
    { mode: 0o755 },
  );
}

function treeSnapshot(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  const snapshot: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(path).isDirectory()) {
        snapshot[`${rel}/`] = "";
        visit(path, rel);
      } else {
        snapshot[rel] = readFileSync(path).toString("base64");
      }
    }
  };
  visit(root, "");
  return snapshot;
}

// Every entry below root as lstat sees it: a link by its target, never
// followed, so a link the person keeps reads as theirs before and after.
function linkTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        entries[rel] = `link:${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        entries[`${rel}/`] = "";
        visit(path, rel);
      } else {
        entries[rel] = readFileSync(path).toString("base64");
      }
    }
  };
  visit(root, "");
  return entries;
}

// A folder link: a junction on Windows, where it needs no privilege.
function folderLink(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

// A checkout of the person's own where Claude Code keeps its worktrees, with
// the links a worktree of a repo with a tracked AGENTS.md -> CLAUDE.md, or of
// one with node_modules, holds. `clone` gives it a .git folder of its own
// instead of a worktree's .git file.
function claudeWorktree(project: string, name: string, clone = false): string {
  const tree = join(project, ".claude", "worktrees", name);
  mkdirSync(join(tree, "docs"), { recursive: true });
  if (clone) {
    mkdirSync(join(tree, ".git"));
    writeFileSync(join(tree, ".git", "HEAD"), "ref: refs/heads/main\n");
  } else {
    writeFileSync(join(tree, ".git"), `gitdir: ${join(project, ".git", "worktrees", name)}\n`);
  }
  writeFileSync(join(tree, "CLAUDE.md"), "# Project notes\n");
  writeFileSync(join(tree, "docs", "guide.md"), "guide\n");
  if (process.platform !== "win32") symlinkSync("CLAUDE.md", join(tree, "AGENTS.md"));
  folderLink(join(tree, "docs"), join(tree, "shared"));
  return tree;
}

function detection(
  bin: string,
  harnesses: Record<string, { found: boolean; version?: string }> = {
    claude: { found: true, version: "claude 2.1.220" },
  },
  // "probe" injects nothing, so setup probes the runtime itself.
  runtimeIssue: boolean | "probe" = false,
  // Harnesses left to the real `--version` probe of the stubs on PATH.
  probed: readonly string[] = [],
): string {
  return JSON.stringify({
    harnesses: Object.fromEntries(
      HARNESS_NAMES.filter((name) => !probed.includes(name)).map((name) => {
        const value = harnesses[name] ?? {
          found: false,
          probed: name !== "kiro-ide",
        };
        return [
          name,
          {
            ...value,
            ...(value.found ? { path: join(bin, name === "kiro" ? "kiro-cli" : name) } : {}),
          },
        ];
      }),
    ),
    aws: {
      hasCredentials: true,
      sources: ["instance role"],
      profiles: [],
      regions: ["us-east-2"],
      files: [],
    },
    ...(runtimeIssue === "probe" ? {} : {
      runtimeIssues: runtimeIssue
        ? [{
            id: "runtime-aidlc-missing",
            message: "aidlc is absent from the non-interactive hook PATH",
            remediation: "Add ~/.local/bin to PATH.",
          }]
        : [],
    }),
    bedrockReachable: true,
  });
}

// The editor-terminal markers launchedFromEditorTerminal reads, and the Kiro
// IDE shell marks the Kiro tree's cliFirst lines read. The runner's own
// terminal must not decide which harness a case selects, or which lines lead.
const EDITOR_TERMINAL_ENV = [
  "TERM_PROGRAM",
  "VSCODE_GIT_ASKPASS_NODE",
  "VSCODE_IPC_HOOK",
  "VSCODE_PID",
] as const;

function hostEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of EDITOR_TERMINAL_ENV) delete env[name];
  return env;
}

// Children never see the host's real machine install: a developer with
// `aidlc` installed would otherwise get every harness listed twice (the
// explicit AIDLC_RUNTIME_ROOT plus the active machine runtime).
function isolatedMachineEnv(): NodeJS.ProcessEnv {
  const machine = temp("aidlc-t299-machine-");
  const isolatedHome = join(machine, "home");
  const scratch = join(machine, "tmp");
  mkdirSync(isolatedHome);
  mkdirSync(scratch);
  return {
    AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"),
    AIDLC_BIN_DIR: join(machine, "bin"),
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, ".config"),
    XDG_CACHE_HOME: join(isolatedHome, ".cache"),
    CLAUDE_CONFIG_DIR: join(isolatedHome, ".claude"),
    CODEX_HOME: undefined,
    AWS_CONFIG_FILE: join(isolatedHome, ".aws", "config"),
    AWS_SHARED_CREDENTIALS_FILE: join(isolatedHome, ".aws", "credentials"),
    AWS_ACCESS_KEY_ID: undefined,
    AWS_SECRET_ACCESS_KEY: undefined,
    AWS_SESSION_TOKEN: undefined,
    AWS_PROFILE: undefined,
    AWS_DEFAULT_PROFILE: undefined,
    AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
    AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_AIDLC_DEFAULT_SCOPE: undefined,
    AIDLC_SESSION_OVERRIDE: undefined,
    AIDLC_SKIP_SOURCE_FRESHNESS: undefined,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
  };
}

const REQUIRED_FILESYSTEM_FAILURES = [
  { operation: "file-rename", code: "ENOTSUP", diagnostic: "file replacement by rename" },
  { operation: "directory-rename", code: "EOPNOTSUPP", diagnostic: "directory rename" },
  { operation: "append", code: "ENOSYS", diagnostic: "mutable file append" },
] as const;
type FilesystemFailure = (typeof REQUIRED_FILESYSTEM_FAILURES)[number];
type FilesystemTrace = {
  event: string;
  pid: number;
  args?: string[];
  childPid?: number;
  status?: number;
  path?: string;
  source?: string;
  destination?: string;
  code?: string;
  flags?: string | number;
  owner?: { schemaVersion: number; pid: number; host: string; token: string };
};

// These faults model only API availability on the project filesystem. Local
// temp storage, release sources, credentials, and the test runner are untouched.
// Passing them says nothing about a real S3 driver's atomicity or durability.
function filesystemPreload(
  failure?: FilesystemFailure,
  removeProbeFails = false,
): { preload: string; trace: string } {
  const directory = temp("aidlc-t299-filesystem-mock-");
  const preload = join(directory, "project-filesystem.ts");
  const trace = join(directory, "filesystem.ndjson");
  writeFileSync(preload, `
    import { mock } from "bun:test";
    import { basename, resolve, sep } from "node:path";
    import { fileURLToPath } from "node:url";
    const actual = { ...await import("node:fs") };
    const children = { ...await import("node:child_process") };
    const root = actual.realpathSync(process.env.AIDLC_T299_PROJECT_DIR);
    const fault = ${JSON.stringify(failure ?? null)};
    const record = (event, fields = {}) => actual.appendFileSync(
      ${JSON.stringify(trace)}, JSON.stringify({ event, pid: process.pid, ...fields }) + "\\n",
    );
    const pathOf = (path) => resolve(path instanceof URL ? fileURLToPath(path) : String(path));
    const inProject = (path) => {
      if (typeof path === "number") return false;
      const absolute = pathOf(path);
      return absolute === root || absolute.startsWith(root + sep);
    };
    const reject = (operation, fields, code) => {
      record("refused", { operation, ...fields, code });
      throw Object.assign(new Error("simulated project filesystem " + operation + " failure"), { code });
    };
    const observeMutation = (method, pathIndex = 0) => (...args) => {
      const path = args[pathIndex];
      if (inProject(path)) record(method, { path: pathOf(path) });
      return actual[method](...args);
    };
    record("preload", { args: process.argv.slice(1) });
    mock.module("node:fs", () => ({
      ...actual,
      chmodSync: observeMutation("chmodSync"),
      copyFileSync: observeMutation("copyFileSync", 1),
      cpSync: observeMutation("cpSync", 1),
      symlinkSync: observeMutation("symlinkSync", 1),
      unlinkSync: observeMutation("unlinkSync"),
      rmdirSync: observeMutation("rmdirSync"),
      openSync(path, flags, ...rest) {
        if (inProject(path)) {
          const append = typeof flags === "string"
            ? flags.includes("a")
            : Boolean(flags & actual.constants.O_APPEND);
          const write = typeof flags === "string"
            ? /[wa+]/.test(flags)
            : Boolean(flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR | actual.constants.O_CREAT));
          if (write) record("open", { path: pathOf(path), flags });
          if (fault?.operation === "append" && append && actual.existsSync(path)) {
            reject("append", { path: pathOf(path), flags }, fault.code);
          }
        }
        return actual.openSync(path, flags, ...rest);
      },
      renameSync(source, destination) {
        if (inProject(source) || inProject(destination)) {
          const fields = { source: pathOf(source), destination: pathOf(destination) };
          record("rename", fields);
          const directory = actual.lstatSync(source).isDirectory();
          if ((fault?.operation === "file-rename" && !directory) ||
              (fault?.operation === "directory-rename" && directory)) {
            reject(fault.operation, fields, fault.code);
          }
        }
        return actual.renameSync(source, destination);
      },
      mkdirSync(path, ...rest) {
        if (inProject(path)) record("mkdir", { path: pathOf(path) });
        return actual.mkdirSync(path, ...rest);
      },
      mkdtempSync(path, ...rest) {
        if (inProject(path)) record("mkdtemp", { path: pathOf(path) });
        return actual.mkdtempSync(path, ...rest);
      },
      writeFileSync(path, ...rest) {
        if (inProject(path)) record("write", { path: pathOf(path) });
        return actual.writeFileSync(path, ...rest);
      },
      appendFileSync(path, ...rest) {
        if (inProject(path)) {
          record("append", { path: pathOf(path) });
          if (fault?.operation === "append" && actual.existsSync(path)) {
            reject("append", { path: pathOf(path) }, fault.code);
          }
        }
        return actual.appendFileSync(path, ...rest);
      },
      rmSync(path, ...rest) {
        if (${JSON.stringify(removeProbeFails)} && String(path).includes(".aidlc-lock-probe-")) {
          throw Object.assign(new Error("simulated probe removal failure"), { code: "EACCES" });
        }
        if (inProject(path)) {
          record("remove", { path: pathOf(path) });
          if (basename(pathOf(path)) === ".aidlc-transaction.lock" &&
              actual.existsSync(path) && actual.lstatSync(path).isDirectory() &&
              actual.existsSync(resolve(String(path), "owner.json"))) {
            record("directory-lock", {
              path: pathOf(path),
              owner: JSON.parse(actual.readFileSync(resolve(String(path), "owner.json"), "utf-8")),
            });
          }
        }
        return actual.rmSync(path, ...rest);
      },
    }));
    // runConfigChild launches process.execPath without the parent's CLI flags.
    // Propagate the preload explicitly and prove each child loaded it below.
    mock.module("node:child_process", () => ({
      ...children,
      spawnSync(command, args, options) {
        if (command !== process.execPath || !Array.isArray(args)) {
          return children.spawnSync(command, args, options);
        }
        const forwarded = args.includes(${JSON.stringify(preload)})
          ? args : ["--preload", ${JSON.stringify(preload)}, ...args];
        const result = children.spawnSync(command, forwarded, options);
        record("spawn", { args, childPid: result.pid, status: result.status });
        return result;
      },
    }));
  `);
  return { preload, trace };
}

function filesystemTrace(trace: string): FilesystemTrace[] {
  return readFileSync(trace, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
}

type CliResult = { status: number; stdout: string; stderr: string; pid: number };
type CliContext = { project: string; env: NodeJS.ProcessEnv; preload?: string };

function runCli(context: CliContext, tool: string, args: string[], input = ""): CliResult {
  const result = spawnSync(BUN, [
    ...(context.preload ? ["--preload", context.preload] : []),
    tool,
    ...args,
    "--project-dir",
    context.project,
  ], {
    cwd: context.project,
    env: context.env,
    input,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    pid: result.pid,
  };
}

function runConfig(context: CliContext, args: string[]): CliResult {
  return runCli({
    ...context,
    env: { ...context.env, AIDLC_TEST_CONFIG_TTY: undefined },
  }, INIT, ["config", ...args]);
}

function runWizard(
  input: string,
  options: {
    harnesses?: Record<string, { found: boolean; version?: string }>;
    aidlc?: boolean;
    runtimeIssue?: boolean | "probe";
    // aidlc only on this shell's PATH, in a folder the hook PATH (the stub
    // getconf's answer) does not hold; setup probes the runtime itself.
    shellOnlyAidlc?: boolean;
    env?: NodeJS.ProcessEnv;
    prepare?: (project: string) => void;
    // Real git after the stubs, for checks that ask git about the project.
    gitOnPath?: boolean;
    // Rerun `config` in a project an earlier run already set up.
    project?: string;
    color?: boolean;
    preload?: string;
    // More `config` arguments, such as a `--harness ... --yes` setup.
    configArgs?: string[];
    probed?: readonly string[];
    // The status line question's answer, sent after `input`; null sends none.
    statusLineAnswer?: string | null;
  } = {},
): CliContext & CliResult {
  const project = realpathSync(options.project ?? temp("aidlc-t299-project-"));
  const bin = temp("aidlc-t299-bin-");
  if (!options.project) mkdirSync(join(project, ".git"));
  executable(join(bin, "claude"), "claude 2.1.220");
  for (const [name, value] of Object.entries(options.harnesses ?? {})) {
    if (!value.found || name === "claude" || name === "kiro-ide") continue;
    executable(
      join(bin, name === "kiro" ? "kiro-cli" : name),
      value.version ?? `${name} 1.0.0`,
    );
  }
  executable(join(bin, "getconf"), bin);
  if (options.aidlc !== false) executable(join(bin, "aidlc"));
  const shell = options.shellOnlyAidlc ? temp("aidlc-t299-shell-") : null;
  if (shell !== null) executable(join(shell, "aidlc"));
  options.prepare?.(project);
  const context: CliContext = {
    project,
    preload: options.preload,
    env: {
      ...hostEnv(),
      ...isolatedMachineEnv(),
      PATH: [
        bin,
        ...(options.gitOnPath ? [dirname(Bun.which("git") ?? "git")] : []),
        ...(shell !== null ? [shell] : []),
      ].join(delimiter),
      NO_COLOR: "1",
      AIDLC_RUNTIME_ROOT: RUNTIME,
      AIDLC_TEST_CONFIG_TTY: "1",
      AIDLC_TEST_CONFIG_DETECTION_JSON: detection(
        bin,
        options.harnesses,
        shell !== null ? "probe" : options.runtimeIssue,
        options.probed,
      ),
      ...options.env,
      AIDLC_T299_PROJECT_DIR: project,
    },
  };
  if (options.color) {
    delete context.env.NO_COLOR;
    context.env.FORCE_COLOR = "1";
  }
  // Claude Code and Codex setup end with the status line question (#1407);
  // Enter takes its recommended answer, so cases written before it still run
  // to the end. An empty input stays empty: it answers nothing at all.
  const answered = input === "" || options.statusLineAnswer === null
    ? input
    : `${input}${options.statusLineAnswer ?? "\n"}`;
  return { ...context, ...runCli(context, INIT, ["config", ...(options.configArgs ?? [])], answered) };
}

// Recommended first-run defaults keep the harness's current provider; the
// noninteractive path records Amazon Bedrock explicitly.
function expectConfiguredProject(
  project: string,
  mcp: "defaults" | "none",
  provider: "amazon-bedrock" | "current" = "amazon-bedrock",
): void {
  const settings = JSON.parse(readFileSync(join(project, "aidlc.settings.json"), "utf-8"));
  expect(settings).toEqual(expect.objectContaining({
    schemaVersion: 1,
    models: expect.objectContaining({ schemaVersion: 1, preset: "balanced" }),
  }));
  const data = join(project, ".claude", "tools", "data");
  const harness = JSON.parse(readFileSync(join(data, "harness.json"), "utf-8"));
  const nativeSettings = JSON.parse(
    readFileSync(join(project, ".claude", "settings.json"), "utf-8"),
  );
  if (provider === "current") {
    expect(harness.providers).toEqual(expect.objectContaining({ schemaVersion: 1, provider: "current" }));
    expect(nativeSettings.env?.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  } else {
    expect(harness.providers).toEqual(expect.objectContaining({
      schemaVersion: 1,
      provider: "amazon-bedrock",
      region: "us-east-2",
      pendingActions: expect.arrayContaining([
        expect.objectContaining({ id: "bedrock-model-access", status: "done" }),
      ]),
    }));
    // The answer is the person's own (#2712): their git-ignored file, never
    // the shared settings.json, and the shared record keeps no profile.
    expect(harness.providers).not.toHaveProperty("profile");
    expect(nativeSettings.env?.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.local.json"), "utf-8")).env)
      .toEqual(expect.objectContaining({
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_REGION: "us-east-2",
      }));
  }
  expect(readFileSync(join(project, ".claude", "agents", "aidlc-product-lead-agent.md"), "utf-8"))
    .toContain("effort: medium");
  const baseline = JSON.parse(readFileSync(join(data, "aidlc-manifest.json"), "utf-8"));
  expect(baseline).toEqual(expect.objectContaining({
    schemaVersion: 1,
    distribution: "claude",
    harnessDir: ".claude",
    mcpMode: mcp,
  }));
  // planManagedFiles excludes mutable harness data from baseline ownership;
  // its provider content is checked above. Other regenerated surfaces stay hashed.
  expect(Object.hasOwn(baseline.files, ".claude/tools/data/harness.json")).toBe(false);
  for (const path of [
    ".claude/settings.json",
    ".claude/tools/data/agent-tiers.json",
    ".claude/agents/aidlc-product-lead-agent.md",
  ]) {
    const hash = createHash("sha256").update(readFileSync(join(project, path))).digest("hex");
    expect(baseline.files[path], path).toBe(`sha256:${hash}`);
  }
  expect(readdirSync(project).filter((name) =>
    /^\.aidlc-(?:transaction\.lock|lock-|txn-|recovery-)/.test(name)
  )).toEqual([]);
}

function expectDirectoryTransaction(
  events: FilesystemTrace[],
  project: string,
  pid: number,
): void {
  const lock = join(project, ".aidlc-transaction.lock");
  expect(events).toContainEqual(expect.objectContaining({
    event: "directory-lock",
    pid,
    path: lock,
    owner: expect.objectContaining({
      schemaVersion: 1,
      pid,
      host: expect.any(String),
      machine: expect.any(String),
      token: expect.any(String),
    }),
  }));
}

// The wizard's storage check makes its probe folders in the project; a
// transaction makes none.
function storageChecksBy(events: FilesystemTrace[], pid: number): FilesystemTrace[] {
  return events.filter((event) =>
    event.event === "mkdtemp" && event.pid === pid && basename(event.path!).startsWith(".aidlc-lock-probe-")
  );
}

function expectFilesystemRemediation(message: string, remediation: string, fault: FilesystemFailure): void {
  expect(message).toContain("Cannot use the filesystem at");
  expect(message).toContain(fault.diagnostic);
  expect(message).toContain(`(${fault.code})`);
  expect(remediation).toMatch(/mutable files/i);
  expect(remediation).toMatch(/rename/i);
  expect(remediation).toMatch(/local storage|ext4|XFS/i);
  expect(remediation).toMatch(/one host/i);
  expect(message + remediation).not.toContain("<valid-release-data>");
  expect(message + remediation).not.toContain("hard-link creation");
}

function expectInstalledWorkflowWrites(context: CliContext, trace: string): void {
  const run = (tool: string, args: string[]): CliResult => {
    const result = runCli({
      ...context,
      env: {
        ...context.env,
        AIDLC_TEST_CONFIG_TTY: undefined,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_PROJECT_DIR: context.project,
      },
    }, join(context.project, ".claude", "tools", tool), args);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(filesystemTrace(trace)).toContainEqual(expect.objectContaining({
      event: "preload", pid: result.pid,
    }));
    return result;
  };
  // These installed utilities execute locally; no agent or provider is called.
  // With what to build: a scope named alone first asks what the work is for (#2355).
  const next = run("aidlc-orchestrate.ts", ["next", "--scope", "bugfix", "--", "Exercise mutable project storage"]);
  const directive = JSON.parse(next.stdout);
  expect(directive.kind).toBe("print");
  expect(directive.message).toContain("intent create --scope bugfix");
  run("aidlc-utility.ts", [
    "intent-create", "--scope", "bugfix", "--depth", "minimal",
    "--label", "Filesystem regression", "--arguments", "Exercise mutable project storage",
  ]);
  const workspace = join(context.project, "aidlc");
  const space = readFileSync(join(workspace, "active-space"), "utf-8").trim();
  const intents = join(workspace, "spaces", space, "intents");
  const record = join(intents, readFileSync(join(intents, "active-intent"), "utf-8").trim());
  const statePath = join(record, "aidlc-state.md");
  expect(readFileSync(statePath, "utf-8")).toContain("- **Scope**: bugfix");
  expect(existsSync(join(workspace, "spaces", space, "knowledge"))).toBe(true);
  expect(run("aidlc-state.ts", ["get", "Depth"]).stdout.trim()).toBe("Minimal");

  const auditDir = join(record, "audit");
  const readAudit = (): string => readdirSync(auditDir).filter((name) => name.endsWith(".md"))
    .sort().map((name) => readFileSync(join(auditDir, name), "utf-8")).join("\n");
  const before = readAudit();
  expect(before).toContain("**Event**: WORKFLOW_STARTED");
  const changed = run("aidlc-utility.ts", ["config-change", "--depth", "comprehensive"]);
  expect(run("aidlc-state.ts", ["get", "Depth"]).stdout.trim()).toBe("Comprehensive");
  expect(readFileSync(statePath, "utf-8")).toContain("- **Depth**: Comprehensive");
  const after = readAudit();
  expect(after.length).toBeGreaterThan(before.length);
  expect(after).toContain("**Event**: DEPTH_CHANGED");
  expect(after).toContain("**New Depth**: Comprehensive");
  const events = filesystemTrace(trace).filter((event) => event.pid === changed.pid);
  expect(events.some((event) =>
    event.event === "rename" && event.destination === statePath
  )).toBe(true);
  expect(events.some((event) =>
    event.event === "open" && event.path && dirname(event.path) === auditDir
  )).toBe(true);
}

// A machine whose active release is older than the one this project is pinned
// to: the active runtime is the shipped claude tree restamped as `active`, and
// the pinned release is the shipped tree itself. No explicit runtime root, so
// the wizard sees only what the version store holds, as a native install does.
function pinnedMachineEnv(active: string, pinned?: string): NodeJS.ProcessEnv {
  const share = join(temp("aidlc-t299-pinned-machine-"), "share", "aidlc");
  const restamped = join(share, "versions", active, "runtime", "claude");
  cpSync(join(RUNTIME, "claude"), restamped, { recursive: true });
  const stampPath = join(restamped, ".claude", "tools", "data", "aidlc-stamp.json");
  const stamp = JSON.parse(readFileSync(stampPath, "utf-8"));
  writeFileSync(stampPath, `${JSON.stringify({ ...stamp, frameworkVersion: active }, null, 2)}\n`);
  if (pinned) {
    cpSync(join(RUNTIME, "claude"), join(share, "versions", pinned, "runtime", "claude"), {
      recursive: true,
    });
  }
  writeFileSync(join(share, "active-version"), `${active}\n`);
  return {
    AIDLC_INSTALL_ROOT: share,
    AIDLC_BIN_DIR: join(share, "bin"),
    AIDLC_RUNTIME_ROOT: "",
  };
}

function wizardStderrMessage(stderr: string): string {
  try {
    const parsed = JSON.parse(stderr) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : stderr;
  } catch {
    return stderr;
  }
}

describe("t299 first-run setup wizard", () => {
  test("recommended defaults render detection, trichotomy, receipts, blocker, and next commands", () => {
    const machineEnv = isolatedMachineEnv();
    const result = runWizard("\n", {
      aidlc: false,
      runtimeIssue: true,
      env: machineEnv,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("AI-DLC setup - first run in this project.");
    expect(result.stdout).toContain("Claude Code detected  (2.1.220 on your PATH)");
    expect(result.stdout).toContain(
      "credentials found  (instance role, detected region us-east-2)",
    );
    expect(result.stdout).toContain("1. Yes, use recommended defaults");
    expect(result.stdout).toContain(
      "MCP servers on, all plugins, current model provider preserved",
    );
    expect(result.stdout).toContain("medium project agent effort for deciding");
    expect(result.stdout).not.toContain("effort dials do not apply");
    expect(result.stdout).toContain("Writing project files ... done");
    expect(result.stdout).toContain(
      "Recording model preset ... done  (aidlc.settings.json in this project)",
    );
    if (process.platform === "win32") {
      expect(result.stdout).toContain(
        `Add ${machineEnv.AIDLC_BIN_DIR} to your User PATH in Windows Settings, then open a new terminal.`,
      );
      expect(result.stdout).not.toContain('export PATH="$HOME/.local/bin:$PATH"');
    } else {
      expect(result.stdout).toContain('export PATH="$HOME/.local/bin:$PATH"');
      expect(result.stdout).not.toContain("to your User PATH in Windows Settings");
    }
    expect(result.stdout).toContain(
      "Full diagnostics: " + withCopyLaunchOptions("bun .claude/tools/aidlc.ts config runtime --show"),
    );
    expect(result.stdout).toContain('/aidlc "what you want built"');
    expect(existsSync(join(result.project, ".claude"))).toBe(true);
    expect(JSON.parse(
      readFileSync(join(result.project, "aidlc.settings.json"), "utf-8"),
    ).models.preset).toBe("balanced");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A live first run on Kiro CLI read "Runtime    one PATH fix needed - shown
  // at the end", and the end showed none. A harness started from a terminal
  // hands that terminal's PATH to AI-DLC's hooks, so aidlc found only there
  // needs no fix at the end; the line at the top promises none and says where
  // to start the harness, as the status summary does.
  test("the Runtime line promises only the PATH fix the end shows", () => {
    const shellOnly = runWizard("\n", { aidlc: false, shellOnlyAidlc: true });
    expect(shellOnly.status, shellOnly.stdout + shellOnly.stderr).toBe(0);
    expect(shellOnly.stdout).toContain("Writing project files ... done");
    expect(shellOnly.stdout).not.toContain("Hooks run outside your interactive shell PATH");
    expect(shellOnly.stdout).not.toContain("shown at the end");
    expect(shellOnly.stdout).toContain(
      "    Runtime    aidlc on this shell's PATH only: start Claude Code from a terminal\n",
    );
    // aidlc on no PATH at all: the top and the end both name the fix.
    const missing = runWizard("\n", { aidlc: false, runtimeIssue: "probe" });
    expect(missing.status, missing.stdout + missing.stderr).toBe(0);
    expect(missing.stdout).toContain("    Runtime    one PATH fix needed - shown at the end\n");
    expect(missing.stdout).toContain(
      "Hooks run outside your interactive shell PATH, and aidlc is not available there.",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults name a .gitignore rule that hides committed records", () => {
    const result = runWizard("\n", {
      gitOnPath: true,
      prepare: (project) => {
        rmSync(join(project, ".git"), { recursive: true, force: true });
        expect(spawnSync("git", ["init", "-q", project]).status).toBe(0);
        writeFileSync(join(project, ".gitignore"), "aidlc/\n");
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const note = result.stdout.indexOf("Note: .gitignore:1 hides committed workflow records");
    expect(note, result.stdout).toBeGreaterThan(-1);
    expect(note).toBeLessThan(result.stdout.indexOf("Setup complete."));
    expect(readFileSync(join(result.project, ".gitignore"), "utf-8").startsWith("aidlc/\n")).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults in a git repository say once what git does not track of the setup, before setup is complete", () => {
    const said = "Note: git does not track AI-DLC's setup for Claude Code in this project yet: .claude/, aidlc/, " +
      ".gitattributes, .gitignore, .mcp.json and aidlc.settings.json. Commit them so teammates who use Claude Code get the same setup.";
    const result = runWizard("\n", {
      gitOnPath: true,
      prepare: (project) => {
        rmSync(join(project, ".git"), { recursive: true, force: true });
        expect(spawnSync("git", ["init", "-q", project]).status).toBe(0);
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const out = result.stdout.replace(/\s+/g, " ");
    expect(out.split("git does not track AI-DLC's setup"), out).toHaveLength(2);
    expect(out).toContain(said);
    expect(out.indexOf(said)).toBeLessThan(out.indexOf("Setup complete."));
    // Config at a terminal in the set-up project walks its sections and does not refresh the setup: nothing said.
    const walk = runWizard("n\n", { gitOnPath: true, project: result.project });
    expect(walk.stdout).toContain("using the existing copied projection");
    expect(walk.stdout).not.toContain("git does not track");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults on Kiro CLI describe one effort for the whole interactive session", () => {
    const result = runWizard("\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Records balanced (default): medium effort for the whole interactive Kiro CLI session, saved in your personal Kiro settings for every Kiro project; an effort you already saved for your model stays.",
    );
    expect(result.stdout).not.toContain("medium project agent effort for deciding");
    expect(result.stdout).not.toContain("effort dials do not apply");
    expect(JSON.parse(
      readFileSync(join(result.project, "aidlc.settings.json"), "utf-8"),
    ).models.preset).toBe("balanced");
    expect(existsSync(join(result.project, ".kiro"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The Kiro CLI session model: listed from the account, saved in the person's
  // personal Kiro settings last, after every AI-DLC step (the seam records the
  // kiro-cli writes instead of making them).
  const KIRO_MODELS = [
    { model_id: "auto", description: "Models chosen by task", rate_multiplier: 1 },
    { model_id: "claude-opus-5.5", description: "Experimental preview of Claude Opus 5.5", rate_multiplier: 2 },
    { model_id: "claude-opus-5", description: "Claude Opus 5 model", rate_multiplier: 2.2 },
    { model_id: "claude-sonnet-4.6", description: "Claude Sonnet 4.6 model", rate_multiplier: 1.3 },
  ];
  const KIRO_LEVELS = {
    "claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-sonnet-4.6": ["low", "medium", "high", "max"],
  };
  function kiroSeam(
    current: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): { env: NodeJS.ProcessEnv; writes: string } {
    const writes = join(temp("aidlc-t299-kiro-"), "writes.jsonl");
    return {
      writes,
      env: {
        AIDLC_TEST_KIRO_SESSION_JSON: JSON.stringify({
          models: KIRO_MODELS,
          current,
          levels: KIRO_LEVELS,
          writes,
          ...extra,
        }),
      },
    };
  }
  function kiroWrites(path: string): string[][] {
    return existsSync(path)
      ? readFileSync(path, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
  }

  test("recommended defaults on Kiro auto ask for the session model and save it last", () => {
    const seam = kiroSeam({});
    const result = runWizard("\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "You're on Kiro auto (Kiro's own default, where Kiro picks the model for each task). AI-DLC recommends choosing a model, so your effort preset applies to it.",
    );
    expect(result.stdout).toMatch(/1\. claude-opus-5\.5\s+2\.0x\s+preview/);
    expect(result.stdout).toMatch(/2\. claude-opus-5\s+2\.2x\s+\(recommended\)/);
    expect(result.stdout).toMatch(/4\. keep Kiro auto\s+Kiro keeps picking the model; no effort preset/);
    expect(result.stdout).toContain("Model [2]:");
    expect(result.stdout).toContain("Using claude-opus-5 (2.2x).");
    expect(result.stdout).not.toContain("does not recommend");
    expect(result.stdout).toContain("  model    claude-opus-5");
    expect(result.stdout).toContain("  effort   medium, for claude-opus-5");
    // Saved after the project files and the preset record.
    expect(result.stdout.indexOf("Recording model preset ... done")).toBeLessThan(
      result.stdout.indexOf("Saved in your personal Kiro settings"),
    );
    // A blank line parts the saved block from whatever follows it (the next
    // steps, or a machine's own runtime item such as a hooks PATH on Windows).
    expect(result.stdout).toMatch(/\/model set-current-as-default to save it\.\n\n {2}\S/);
    const writes = kiroWrites(seam.writes);
    expect(writes[0]).toEqual(["settings", "chat.defaultModel", "claude-opus-5"]);
    expect(JSON.parse(writes[1][2])).toEqual({ "claude-opus-5": { output_config: { effort: "medium" } } });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults on a named Kiro model ask nothing and set the preset's effort on it", () => {
    const seam = kiroSeam({ "chat.defaultModel": "claude-sonnet-4.6" });
    const result = runWizard("\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Model [");
    expect(kiroWrites(seam.writes)).toEqual([[
      "settings",
      "chat.modelDefaults",
      JSON.stringify({ "claude-sonnet-4.6": { output_config: { effort: "medium" } } }),
    ]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults on a saved model the account no longer offers ask for another", () => {
    const seam = kiroSeam({ "chat.defaultModel": "claude-retired-1" });
    const result = runWizard("\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Your Kiro model claude-retired-1 is not offered on your Kiro account any more, so every prompt would fail. Choose the session model (Enter takes the recommended one):",
    );
    expect(result.stdout).toMatch(/keep claude-retired-1\s+not offered on your Kiro account any more/);
    expect(result.stdout).toContain("Using claude-opus-5 (2.2x).");
    expect(kiroWrites(seam.writes)[0]).toEqual(["settings", "chat.defaultModel", "claude-opus-5"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults keep the effort the person saved for their Kiro model", () => {
    const seam = kiroSeam({
      "chat.defaultModel": "claude-opus-5",
      "chat.modelDefaults": { "claude-opus-5": { output_config: { effort: "xhigh" } } },
    });
    const result = runWizard("\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Model [");
    expect(result.stdout).toContain(
      "Kept your extra-high effort for claude-opus-5, from your personal Kiro settings.",
    );
    expect(kiroWrites(seam.writes)).toEqual([]);
    // The team's recorded preset is still the default one.
    expect(JSON.parse(
      readFileSync(join(result.project, "aidlc.settings.json"), "utf-8"),
    ).models.preset).toBe("balanced");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended defaults on Kiro auto save only the model when its effort is already saved", () => {
    const seam = kiroSeam({ "chat.modelDefaults": { "claude-opus-5": { output_config: { effort: "xhigh" } } } });
    const result = runWizard("\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using claude-opus-5 (2.2x).");
    expect(kiroWrites(seam.writes)).toEqual([["settings", "chat.defaultModel", "claude-opus-5"]]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro IDE's row: Kiro CLI runs on it too, so with kiro-cli found setup
  // offers Kiro CLI's session model, the model only, and never recommends one
  // over Kiro auto (Kiro IDE does not read that setting).
  test("Kiro IDE's row in Kiro IDE's terminal leaves Kiro auto unasked and says where each host chooses", () => {
    const seam = kiroSeam({});
    const result = runWizard("\n", {
      harnesses: { claude: { found: false } },
      env: { TERM_PROGRAM: "kiro", ...seam.env },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Model [");
    expect(result.stdout).toMatch(
      /Kiro CLI session model: Kiro auto, kept\. Kiro IDE uses its own model picker; run `[^`]+config models --session-model <id>` to choose one for Kiro CLI\./,
    );
    expect(kiroWrites(seam.writes)).toEqual([]);
    expect(existsSync(join(result.project, ".kiro", "steering"))).toBe(true);

    // A retired Kiro CLI model is not asked about there either.
    const retired = kiroSeam({ "chat.defaultModel": "claude-retired-1" });
    const named = runWizard("\n", {
      harnesses: { claude: { found: false } },
      env: { TERM_PROGRAM: "kiro", ...retired.env },
    });
    expect(named.status, named.stdout + named.stderr).toBe(0);
    expect(named.stdout).not.toContain("Model [");
    expect(named.stdout).not.toContain("Kiro CLI session model:");
    expect(kiroWrites(retired.writes)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro IDE's row elsewhere asks for Kiro CLI's model with Enter keeping Kiro auto, and saves no effort", () => {
    const kept = kiroSeam({});
    // Kiro IDE from the harness list, recommended defaults, Enter at the model list.
    const keep = runWizard("6\n\n\n", {
      harnesses: { claude: { found: false } },
      env: kept.env,
      probed: ["kiro", "kiro-ide"],
    });
    expect(keep.status, keep.stdout + keep.stderr).toBe(0);
    expect(keep.stdout).toContain(
      "You're on Kiro auto (Kiro's own default, where Kiro picks the model for each task). This is a Kiro CLI setting; Kiro IDE uses its own model picker. Choose the Kiro CLI session model (Enter keeps Kiro auto):",
    );
    expect(keep.stdout).not.toContain("(recommended)");
    expect(keep.stdout).toMatch(/4\. keep Kiro auto\s+Kiro keeps picking the model {2}\(default\)/);
    expect(keep.stdout).toContain("Model [4]:");
    expect(kiroWrites(kept.writes)).toEqual([]);

    const chosen = kiroSeam({});
    const choose = runWizard("6\n\n2\n", {
      harnesses: { claude: { found: false } },
      env: chosen.env,
      probed: ["kiro", "kiro-ide"],
    });
    expect(choose.status, choose.stdout + choose.stderr).toBe(0);
    expect(kiroWrites(chosen.writes)).toEqual([["settings", "chat.defaultModel", "claude-opus-5"]]);
    expect(choose.stdout).toContain("Kiro CLI uses it in every project; Kiro IDE uses its own model picker:");
    expect(choose.stdout).not.toContain("They apply to every Kiro project you open");

    // A write Kiro refuses names the command that saves the chosen model again.
    const refused = kiroSeam({}, { failWrite: "chat.defaultModel" });
    const failed = runWizard("6\n\n2\n", {
      harnesses: { claude: { found: false } },
      env: refused.env,
      probed: ["kiro", "kiro-ide"],
    });
    expect(failed.status, failed.stdout + failed.stderr).toBe(0);
    expect(failed.stdout).toMatch(/fix: \S.* config models --session-model claude-opus-5\n/);
    expect(failed.stdout).not.toContain("--session-model <id>`");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a write Kiro refuses is listed with what needs the person, not printed as saved", () => {
    const writes = join(temp("aidlc-t299-kiro-"), "writes.jsonl");
    const result = runWizard("\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: {
        AIDLC_TEST_KIRO_SESSION_JSON: JSON.stringify({
          models: KIRO_MODELS,
          current: { "chat.defaultModel": "claude-sonnet-4.6" },
          levels: KIRO_LEVELS,
          writes,
          failWrite: "chat.modelDefaults",
        }),
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Saved in your personal Kiro settings");
    // The machine may add its own runtime item (a hooks PATH on Windows).
    expect(result.stdout).toMatch(/(?:One thing needs|\d+ things need) you/);
    expect(result.stdout).toMatch(
      /Kiro did not save the effort, so your personal Kiro settings are unchanged\.\n\s+fix: \S.* config models\n/,
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a retired saved model is never the default, even when every offered model is a preview", () => {
    const seam = kiroSeam({ "chat.defaultModel": "claude-retired-1" });
    const previews = JSON.parse(seam.env.AIDLC_TEST_KIRO_SESSION_JSON as string) as Record<string, unknown>;
    previews.models = KIRO_MODELS.filter((model) => model.model_id === "auto" || model.model_id === "claude-opus-5.5");
    const result = runWizard("\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: { AIDLC_TEST_KIRO_SESSION_JSON: JSON.stringify(previews) },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/1\. claude-opus-5\.5\s+2\.0x\s+preview\s+\(recommended\)/);
    expect(result.stdout).toContain("Model [1]:");
    expect(kiroWrites(seam.writes)[0]).toEqual(["settings", "chat.defaultModel", "claude-opus-5.5"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("customize on Kiro CLI makes step 2 the session model and steps thorough down to the model's level", () => {
    const seam = kiroSeam({});
    // customize, harness, choose a model, claude-sonnet-4.6, thorough, plugins, MCP, record layer, apply
    const result = runWizard("2\n\n1\n3\n2\n\n\n\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Step 2 of 6 - Session model");
    expect(result.stdout).not.toContain("Step 2 of 6 - Model provider");
    expect(result.stdout).toMatch(/1\. choose a model\s+list the models your Kiro account offers\s+\(recommended, default\)/);
    expect(result.stdout).toMatch(/2\. keep Kiro auto\s+Kiro keeps picking the model; the effort preset stays unset/);
    expect(result.stdout).toContain(
      "On Kiro CLI the preset sets one effort for the whole interactive session on claude-sonnet-4.6.",
    );
    expect(result.stdout).toMatch(/2\. Model\s+claude-sonnet-4\.6 \(1\.3x\), in your personal Kiro settings/);
    expect(result.stdout).toMatch(/3\. Preset\s+thorough \(extra-high effort\)/);
    expect(result.stdout).toContain(
      "claude-sonnet-4.6 has no extra-high effort, so AI-DLC uses its next level down: high.",
    );
    const writes = kiroWrites(seam.writes);
    expect(writes[0]).toEqual(["settings", "chat.defaultModel", "claude-sonnet-4.6"]);
    expect(JSON.parse(writes[1][2])).toEqual({ "claude-sonnet-4.6": { output_config: { effort: "high" } } });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro auto kept on purpose saves nothing and says how to choose a model later", () => {
    const seam = kiroSeam({});
    // customize, harness, keep Kiro auto, then defaults to the end
    const result = runWizard("2\n\n2\n\n\n\n\n\n", {
      harnesses: { kiro: { found: true, version: "kiro-cli 1.0.0" } },
      env: seam.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Keeping Kiro auto.");
    expect(result.stdout).toMatch(/2\. Model\s+Kiro auto \(kept\)/);
    expect(result.stdout).toContain(
      "Session model: kept Kiro auto. AI-DLC recommends choosing a model, so the balanced preset's effort applies to it.",
    );
    expect(kiroWrites(seam.writes)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("customize re-asks invalid preset and writes nothing when review declines", () => {
    const result = runWizard(
      "2\n\n\nthorogh\n2\n\n\n\nn\n",
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Customize setup - 6 steps");
    expect(result.stdout).toContain("Kiro            (not probed)  Kiro IDE and Kiro CLI on its v3 engine");
    for (let step = 1; step <= 6; step++) {
      expect(result.stdout).toContain(`Step ${step} of 6`);
    }
    expect(result.stdout).toContain(
      "That's not one of the choices - enter 1, 2, ... or 4.",
    );
    expect(result.stdout).toContain("Using the thorough preset.");
    expect(result.stdout).toContain("Your choices - Enter to apply");
    expect(result.stdout).toContain("Nothing written.");
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
    expect(existsSync(join(result.project, "aidlc.settings.json"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("unchanged completes setup without recording model policy in any settings layer", () => {
    const env = isolatedMachineEnv();
    const result = runWizard("2\n\n\n4\n\n\n\n\n", { env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Keeping existing settings unchanged; no preset recorded.");
    expect(result.stdout).toContain("3. Preset       none (unchanged)");
    expect(result.stdout).toContain("6. Preset in    n/a (no preset recorded)");
    expect(result.stdout).not.toContain("Preset in [");
    expect(result.stdout).not.toContain("Using the unchanged preset.");
    expect(result.stdout).not.toContain("Recording model preset");
    expect(result.stdout).toContain("Model preset ... left unchanged");
    expect(result.stdout).toContain("Setup complete.");
    expect(existsSync(join(result.project, ".claude", "settings.json"))).toBe(true);
    for (const path of [
      join(result.project, "aidlc.settings.json"),
      join(result.project, "aidlc.settings.local.json"),
      join(env.AIDLC_INSTALL_ROOT as string, "aidlc.settings.json"),
    ]) {
      const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
      expect(settings).not.toHaveProperty("models");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("unchanged preserves pre-seeded project policy byte-for-byte", () => {
    const prior = `${JSON.stringify({
      schemaVersion: 1,
      models: {
        schemaVersion: 1,
        preset: "thorough",
        groups: { reviewing: { effort: "xhigh" } },
        agents: { architect: { model: { claude: "vendor/custom-model" }, effort: "high" } },
      },
    }, null, 4)}\n`;
    const env = isolatedMachineEnv();
    const result = runWizard("2\n\n\n4\n\n\n\n\n", {
      env,
      prepare: (project) => {
        writeFileSync(join(project, "aidlc.settings.json"), prior);
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Setup complete.");
    expect(readFileSync(join(result.project, "aidlc.settings.json"), "utf-8")).toBe(prior);
    for (const path of [
      join(result.project, "aidlc.settings.local.json"),
      join(env.AIDLC_INSTALL_ROOT as string, "aidlc.settings.json"),
    ]) {
      const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
      expect(settings).not.toHaveProperty("models");
    }
    expect(readFileSync(
      join(result.project, ".claude", "agents", "aidlc-product-lead-agent.md"),
      "utf-8",
    )).toContain("effort: xhigh");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("changing an unchanged preset re-opens the preset target step", () => {
    const result = runWizard(
      `${["2", "", "", "4", "", "", "3", "1", "2", ""].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.match(/Step 6 of 6 - Where to record the model preset/g))
      .toHaveLength(2);
    expect(result.stdout.match(/Preset in \[1\]:/g)).toHaveLength(1);
    expect(result.stdout).toContain("6. Preset in    this project, just for you");
    expect(existsSync(join(result.project, "aidlc.settings.json"))).toBe(false);
    expect(JSON.parse(
      readFileSync(join(result.project, "aidlc.settings.local.json"), "utf-8"),
    ).models.preset).toBe("balanced");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Cursor's default preset is unchanged and Claude Code's is balanced, so a
  // pick of unchanged on Claude Code equals the default of the harness passed
  // through on the way back.
  test("a preset the person picked stays when the harness changes and changes back", () => {
    const env = isolatedMachineEnv();
    const result = runWizard(
      `${["2", "", "", "4", "", "", "1", "4", "1", "1", ""].join("\n")}\n`,
      { env },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using Cursor.");
    const last = result.stdout.slice(result.stdout.lastIndexOf("Your choices"));
    expect(last).toContain("1. Harness      Claude Code");
    expect(last).toContain("3. Preset       none (unchanged)");
    expect(result.stdout).toContain("Model preset ... left unchanged");
    for (const path of [
      join(result.project, "aidlc.settings.json"),
      join(result.project, "aidlc.settings.local.json"),
      join(env.AIDLC_INSTALL_ROOT as string, "aidlc.settings.json"),
    ]) {
      const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
      expect(settings).not.toHaveProperty("models");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the default preset follows a harness change", () => {
    const result = runWizard(
      `${["2", "", "", "", "", "", "", "1", "4", "n"].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using the balanced preset.");
    const last = result.stdout.slice(result.stdout.lastIndexOf("Your choices"));
    expect(last).toContain("1. Harness      Cursor");
    expect(last).toContain("3. Preset       none (unchanged)");
    expect(result.stdout).toContain("Nothing written.");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an MCP answer stays when step 1 is reopened and the harness kept", () => {
    const result = runWizard(
      `${["2", "", "", "", "", "2", "", "1", "", ""].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("MCP [1]:");
    const last = result.stdout.slice(result.stdout.lastIndexOf("Your choices"));
    expect(last).toContain("1. Harness      Claude Code");
    expect(last).toContain("5. MCP          off");
    expect(result.stdout).toContain("Setup complete.");
    expect(existsSync(join(result.project, ".mcp.json"))).toBe(false);
    expect(JSON.parse(
      readFileSync(join(result.project, ".claude", "tools", "data", "aidlc-manifest.json"), "utf-8"),
    ).mcpMode).toBe("none");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an MCP answer the person picked stays when the harness changes and changes back", () => {
    const result = runWizard(
      `${["2", "", "", "", "", "2", "", "1", "4", "1", "1", ""].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const summaries = result.stdout.split("Your choices").slice(1);
    expect(summaries.find((summary) => summary.includes("1. Harness      Cursor")))
      .toContain("5. MCP          off");
    const last = summaries.at(-1) ?? "";
    expect(last).toContain("1. Harness      Claude Code");
    expect(last).toContain("5. MCP          off");
    expect(result.stdout).toContain("Setup complete.");
    expect(existsSync(join(result.project, ".mcp.json"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the first pass offers each harness's MCP default, and a default follows a harness change", () => {
    const result = runWizard(
      `${["2", "4", "", "", "", "", "1", "1", "n"].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("MCP [2]:");
    const summaries = result.stdout.split("Your choices").slice(1);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toContain("1. Harness      Cursor");
    expect(summaries[0]).toContain("5. MCP          off");
    expect(summaries[1]).toContain("1. Harness      Claude Code");
    expect(summaries[1]).toContain("5. MCP          on");
    expect(result.stdout).toContain("Nothing written.");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("review accepts a step number, re-enters it, then applies", () => {
    const result = runWizard(
      `${[
        "2",
        "",
        "",
        "",
        "",
        "",
        "",
        "3",
        "3",
        "",
      ].join("\n")}\n`,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.match(/Step 3 of 6 - Model effort preset/g)).toHaveLength(2);
    expect(result.stdout).toContain("Using the minimal preset.");
    expect(JSON.parse(
      readFileSync(join(result.project, "aidlc.settings.json"), "utf-8"),
    ).models.preset).toBe("minimal");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Ctrl-C sentinel exits before apply with Nothing written", () => {
    const result = runWizard("\u0003\n");
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stdout).toContain("Nothing written.");
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
  });

  test("multiple detected CLIs use the seam-driven numbered harness picker first", () => {
    const result = runWizard("2\n\n", {
      harnesses: {
        claude: { found: true, version: "claude 2.1.220" },
        codex: { found: true, version: "codex-cli 0.145.0" },
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.indexOf("Choose the harness for this project first."))
      .toBeLessThan(result.stdout.indexOf("AI-DLC setup - first run"));
    expect(result.stdout).toContain("Using Codex CLI.");
    expect(existsSync(join(result.project, ".codex"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Both Kiro rows probe `kiro-cli`. The kiro-ide row counts it only from
  // 2.24.1, the oldest Kiro CLI it has been checked on; below that, down to the
  // kiro row's 2.6, the kiro row is the one detected, so setup takes it
  // without asking. The real probe runs the stub `kiro-cli`, a POSIX shell
  // script Windows does not resolve as an executable; t294 covers the floor
  // itself on every platform.
  test.skipIf(process.platform === "win32")("a Kiro CLI below the kiro-ide floor detects only the kiro row", () => {
    const old = runWizard("\n", {
      harnesses: { claude: { found: false }, kiro: { found: true, version: "kiro-cli 2.24.0" } },
      probed: ["kiro", "kiro-ide"],
    });
    expect(old.stdout).not.toContain("Choose the harness for this project first.");
    expect(old.status, old.stdout + old.stderr).toBe(0);
    expect(existsSync(join(old.project, ".kiro", "agents", "aidlc.json"))).toBe(true);

    const supported = runWizard("\n\n", {
      harnesses: { claude: { found: false }, kiro: { found: true, version: "kiro-cli 2.24.1" } },
      probed: ["kiro", "kiro-ide"],
    });
    expect(supported.status, supported.stdout + supported.stderr).toBe(0);
    expect(supported.stdout).toContain("Choose the harness for this project first.");

    // Below the kiro row's own 2.6 floor neither Kiro row is detected, so
    // setup asks instead of taking one; the person still can choose Kiro CLI.
    const unsupported = runWizard("5\n\n", {
      harnesses: { claude: { found: false }, kiro: { found: true, version: "kiro-cli 2.5.9" } },
      probed: ["kiro", "kiro-ide"],
    });
    expect(unsupported.stdout).toContain("No supported harness CLI was detected. Choose one to configure:");
    expect(unsupported.status, unsupported.stdout + unsupported.stderr).toBe(0);
    expect(existsSync(join(unsupported.project, ".kiro", "agents", "aidlc.json"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A supported Kiro CLI is detected by both Kiro trees. Enter takes Kiro, the
  // tree for Kiro IDE and Kiro CLI on its v3 engine; Kiro CLI (V2), the tree
  // whose agents run on Kiro CLI's v2 engine, is one number away. Injected
  // detection runs on every platform.
  test("a Kiro CLI both Kiro trees detect defaults to Kiro, with Kiro CLI (V2) beside it", () => {
    const saved = kiroSeam({ "chat.defaultModel": "claude-opus-5" });
    const result = runWizard("\n\n", {
      harnesses: {
        claude: { found: false },
        kiro: { found: true, version: "kiro-cli 2.28.0" },
        "kiro-ide": { found: true, version: "kiro-cli 2.28.0" },
      },
      env: saved.env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Choose the harness for this project first.");
    expect(result.stdout).toContain("    5. Kiro CLI (V2)   (detected)\n");
    expect(result.stdout).toContain(
      `    6. Kiro${" ".repeat(12)}(detected, default)  Kiro IDE and Kiro CLI on its v3 engine\n`,
    );
    expect(result.stdout).toContain("  Harness [6]:");
    expect(result.stdout).toContain("Using Kiro.");
    const kiroDir = join(result.project, ".kiro");
    expect(existsSync(join(kiroDir, "agents", "aidlc-aidlc.md"))).toBe(true);
    expect(existsSync(join(kiroDir, "agents", "aidlc.json"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro chosen with both Kiro trees detected keeps Kiro auto, and writes no effort for a saved model", () => {
    const bothKiro = {
      claude: { found: false },
      kiro: { found: true, version: "kiro-cli 2.28.0" },
      "kiro-ide": { found: true, version: "kiro-cli 2.28.0" },
    };
    // Kiro auto: 6 at the picker, then Enter at the defaults and the model list keeps it.
    const auto = kiroSeam({});
    const onAuto = runWizard("6\n\n\n", { harnesses: bothKiro, env: auto.env });
    expect(onAuto.status, onAuto.stdout + onAuto.stderr).toBe(0);
    expect(onAuto.stdout).toContain("Using Kiro.");
    expect(onAuto.stdout).toContain("Choose the Kiro CLI session model (Enter keeps Kiro auto):");
    expect(onAuto.stdout).toContain("Model [4]:");
    expect(kiroWrites(auto.writes)).toEqual([]);

    // A saved model is kept, and no preset effort is written for it.
    const saved = kiroSeam({ "chat.defaultModel": "claude-opus-5" });
    const kept = runWizard("6\n\n", { harnesses: bothKiro, env: saved.env });
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    expect(kept.stdout).toContain("Using Kiro.");
    // Neither the keep-or-choose question nor the model list.
    expect(kept.stdout).not.toContain("Kiro CLI runs each AI-DLC session on one model.");
    expect(kept.stdout).not.toMatch(/model \[/i);
    expect(kiroWrites(saved.writes)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an earlier detected harness stays the default over both Kiro trees, a later one does not, and 5 takes Kiro CLI (V2)", () => {
    const bothKiro = {
      kiro: { found: true, version: "kiro-cli 2.28.0" },
      "kiro-ide": { found: true, version: "kiro-cli 2.28.0" },
    };
    const withClaude = runWizard("\n\n", {
      harnesses: { claude: { found: true, version: "claude 2.1.220" }, ...bothKiro },
    });
    expect(withClaude.status, withClaude.stdout + withClaude.stderr).toBe(0);
    expect(withClaude.stdout).toContain(`    1. Claude Code     (detected, default)\n`);
    expect(withClaude.stdout).toContain("    5. Kiro CLI (V2)   (detected)\n");
    expect(withClaude.stdout).toContain(
      `    6. Kiro${" ".repeat(12)}(detected)  Kiro IDE and Kiro CLI on its v3 engine\n`,
    );
    expect(withClaude.stdout).toContain("Using Claude Code.");
    expect(existsSync(join(withClaude.project, ".kiro"))).toBe(false);

    // opencode comes after both Kiro trees in the list, so Kiro stays the default.
    const withOpencode = runWizard("\n3\n", {
      harnesses: { claude: { found: false }, opencode: { found: true, version: "opencode 1.17.0" }, ...bothKiro },
    });
    expect(withOpencode.status, withOpencode.stdout + withOpencode.stderr).toBe(0);
    expect(withOpencode.stdout).toContain("    5. Kiro CLI (V2)   (detected)\n");
    expect(withOpencode.stdout).toContain(
      `    6. Kiro${" ".repeat(12)}(detected, default)  Kiro IDE and Kiro CLI on its v3 engine\n`,
    );
    expect(withOpencode.stdout).toContain("    7. opencode        (detected)\n");
    expect(withOpencode.stdout).toContain("Using Kiro.");

    // Kiro is the default, so its v3 pin is on the line in .kiro/settings/cli.json.
    const kiro = runWizard("\n\n", {
      harnesses: { claude: { found: false }, ...bothKiro },
      env: kiroSeam({ "chat.defaultModel": "claude-opus-5" }).env,
    });
    expect(kiro.status, kiro.stdout + kiro.stderr).toBe(0);
    expect(kiro.stdout).toContain("Using Kiro.");
    const cli = JSON.parse(readFileSync(join(kiro.project, ".kiro", "settings", "cli.json"), "utf-8"));
    expect(cli["chat.agentEngine"]).toBe("v3");

    // Someone who wants Kiro CLI (V2) types its number.
    const v2 = runWizard("5\n\n", { harnesses: { claude: { found: false }, ...bothKiro } });
    expect(v2.status, v2.stdout + v2.stderr).toBe(0);
    expect(v2.stdout).toContain(
      `    6. Kiro${" ".repeat(12)}(detected, default)  Kiro IDE and Kiro CLI on its v3 engine\n`,
    );
    expect(v2.stdout).toContain("Using Kiro CLI (V2).");
    expect(existsSync(join(v2.project, ".kiro", "agents", "aidlc.json"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A project already on Kiro CLI (V2) is refreshed as it is: setup's harness
  // question is for a project with no harness yet.
  test("a Kiro CLI (V2) project's refresh at a terminal keeps Kiro CLI (V2) when both Kiro trees are detected", () => {
    const bothKiro = {
      claude: { found: false },
      kiro: { found: true, version: "kiro-cli 2.28.0" },
      "kiro-ide": { found: true, version: "kiro-cli 2.28.0" },
    };
    const setup = runWizard("", { harnesses: bothKiro, configArgs: ["--harness", "kiro-v2", "--yes"] });
    expect(setup.status, setup.stdout + setup.stderr).toBe(0);
    const stamp = () =>
      JSON.parse(readFileSync(join(setup.project, ".kiro", "tools", "data", "aidlc-stamp.json"), "utf-8")).distribution;
    expect(stamp()).toBe("kiro");
    const refresh = runWizard("n\n", { harnesses: bothKiro, project: setup.project });
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(refresh.stdout).not.toContain("Choose the harness for this project first.");
    expect(refresh.stdout).toContain("Found kiro-v2 in .kiro/");
    expect(stamp()).toBe("kiro");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("customize names the two Kiro trees as the list does, in its detected line and its choices", () => {
    // Kiro asks no provider and no record layer: four Enters, then n at Apply.
    const result = runWizard("\n2\n\n\n\n\nn\n", {
      harnesses: {
        claude: { found: false },
        kiro: { found: true, version: "kiro-cli 2.28.0" },
        "kiro-ide": { found: true, version: "kiro-cli 2.28.0" },
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Detected on this machine: Kiro, Kiro CLI (V2).");
    expect(result.stdout).toContain("    1. Harness      Kiro\n");
    expect(result.stdout).toContain("Nothing written.");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The two list fields come from a tree's descriptor, a file in the person's
  // folder, so only plain text that fits the list's columns is read.
  test("a tree's harness-list name and note are refused unless they are plain text that fits", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t299-choice-text-"));
    try {
      cpSync(join(REPO_ROOT, "dist-release", "kiro"), root, { recursive: true });
      const descriptorPath = join(root, ".kiro", "tools", "data", "aidlc-projection.json");
      const shipped = JSON.parse(readFileSync(descriptorPath, "utf-8"));
      expect(projectionFiles(root).descriptor.choiceName).toBe("Kiro CLI (V2)");
      for (const [field, value] of [
        ["choiceName", "Kiro\u001b[31m"],
        ["choiceName", "Kiro CLI (V2) eng"],
        ["choiceNote", "Kiro IDE\nand Kiro CLI"],
        ["choiceNote", 3],
      ] as const) {
        writeFileSync(descriptorPath, JSON.stringify({ ...shipped, [field]: value }));
        expect(() => projectionFiles(root), `${field} ${JSON.stringify(value)}`).toThrow(
          "projection harness-list text is invalid",
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Kiro IDE's terminal selects Kiro IDE and ends with trust, reload, and agent steps", () => {
    const result = runWizard("\n", {
      harnesses: { claude: { found: false } },
      env: { TERM_PROGRAM: "kiro" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Choose the harness for this project first.");
    expect(result.stdout).toContain("Kiro detected  (running in Kiro's terminal)");
    expect(result.stdout).toContain([
      "  Setup complete. Start your first workflow:",
      "",
      "    1. Open this folder in Kiro IDE. If the Restricted Mode banner shows at the",
      "       top of the window and you know what is in this folder, select Manage on",
      "       it, then Trust.",
      '    2. Run "Developer: Reload Window" from the Command Palette',
      "       (Ctrl+Shift+P, or Cmd+Shift+P on macOS) so Kiro loads the AIDLC hooks",
      "       and the aidlc agent.",
      "    3. Choose the aidlc agent in the chat panel's agent picker.",
      '    4. /aidlc "what you want built"  describe your first intent',
      "",
      "    Using Kiro CLI instead? Start `kiro-cli --v3` in this folder. If Kiro asks",
      "    whether you trust this workspace and you know what is in this folder,",
      '    choose "Trust, continue". Then step 4.',
      "",
    ].join("\n"));
    expect(existsSync(join(result.project, ".kiro"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // With no Kiro IDE around, the person has only Kiro CLI to start (#3596):
  // its step leads, and Kiro IDE's comes after it for someone who has both.
  const kiroCliOnly = {
    claude: { found: false },
    kiro: { found: true, version: "kiro-cli 3.1.0" },
    "kiro-ide": { found: true, version: "kiro-cli 3.1.0" },
  };
  const kiroCliSteps = [
    "  Setup complete. Start your first workflow:",
    "",
    "    1. Start `kiro-cli --v3` in this folder. If Kiro asks whether you trust",
    "       this workspace and you know what is in this folder, choose",
    '       "Trust, continue".',
    '    2. /aidlc "what you want built"  describe your first intent',
    "",
    "    Using Kiro IDE instead? Open this folder in Kiro IDE. If the Restricted",
    "    Mode banner shows at the top of the window and you know what is in this",
    '    folder, select Manage on it, then Trust. Run "Developer: Reload Window"',
    "    from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), choose",
    "    the aidlc agent in the chat panel's agent picker, then step 2.",
    "",
  ].join("\n");

  // The ending checks kiro-cli itself, a shell-script stand-in here.
  test.skipIf(process.platform === "win32")("Kiro chosen where only Kiro CLI is found ends with Kiro CLI's start step, then Kiro IDE's", () => {
    const saved = kiroSeam({ "chat.defaultModel": "claude-opus-5" });
    const result = runWizard("6\n\n", { harnesses: kiroCliOnly, env: saved.env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using Kiro.");
    expect(result.stdout).toContain(kiroCliSteps);
    expect(result.stdout).not.toContain("1. Open this folder in Kiro IDE.");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro IDE's terminal keeps Kiro IDE's steps first when Kiro CLI is found too", () => {
    const saved = kiroSeam({ "chat.defaultModel": "claude-opus-5" });
    const result = runWizard("\n\n", { harnesses: kiroCliOnly, env: { TERM_PROGRAM: "kiro", ...saved.env } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using Kiro.");
    expect(result.stdout).toContain("    1. Open this folder in Kiro IDE. If the Restricted Mode banner shows at the");
    expect(result.stdout).toContain("    Using Kiro CLI instead? Start `kiro-cli --v3` in this folder. If Kiro asks");
    expect(result.stdout).not.toContain("Using Kiro IDE instead?");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // `config --harness kiro` checks kiro-cli itself, without the wizard's
  // injected detection; the stand-in kiro-cli is a shell script.
  test.skipIf(process.platform === "win32")(
    "config --harness kiro names Kiro CLI's start first where kiro-cli is found outside Kiro IDE",
    () => {
      const saved = kiroSeam({ "chat.defaultModel": "claude-opus-5" });
      const configArgs = ["--from", join(RUNTIME, "kiro-ide"), "--harness", "kiro", "--mcp", "none", "--yes"];
      const plain = runWizard("", { harnesses: kiroCliOnly, env: saved.env, configArgs });
      expect(plain.status, plain.stdout + plain.stderr).toBe(0);
      expect(plain.stdout).toContain(
          "; next: start `kiro-cli --v3` in the project; if Kiro asks whether you trust this workspace",
      );
      expect(plain.stdout).toContain("(in Kiro IDE, open this project instead;");
      const inIde = runWizard("", { harnesses: kiroCliOnly, env: { TERM_PROGRAM: "kiro", ...saved.env }, configArgs });
      expect(inIde.status, inIde.stdout + inIde.stderr).toBe(0);
      expect(inIde.stdout).toContain("; next: open this project in Kiro IDE;");
      const noCli = runWizard("", { harnesses: { claude: { found: false } }, env: saved.env, configArgs });
      expect(noCli.status, noCli.stdout + noCli.stderr).toBe(0);
      expect(noCli.stdout).toContain("; next: open this project in Kiro IDE;");
    },
    NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  );

  test("Kiro IDE's terminal makes Kiro IDE the picker default when another CLI is found", () => {
    const result = runWizard("\n\n", {
      env: { TERM_PROGRAM: "kiro" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Choose the harness for this project first.");
    expect(result.stdout).toContain("Using Kiro.");
    expect(existsSync(join(result.project, ".kiro"))).toBe(true);
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro IDE's terminal panel is often about 70 columns. On a terminal that
  // reports its width, a first-run row wraps between words and continues under
  // its own column; with no known width every row stays on one line.
  const kiroIdeTerminal = (env: NodeJS.ProcessEnv = {}) => ({
    harnesses: { claude: { found: false } },
    env: { TERM_PROGRAM: "kiro", ...env },
  });
  const underRecommended = (text: string) => `${" ".repeat(39)}${text}`;

  test("first-run menu keeps each row on one line when the terminal width is unknown", () => {
    const result = runWizard("3\n", kiroIdeTerminal());
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain([
      "    AWS        credentials found  (instance role, detected region us-east-2)",
      "    Runtime    ready",
      "",
      "  Set up AI-DLC for Kiro with recommended defaults?",
      "",
      "    1. Yes, use recommended defaults   all plugins, no provider settings; model access comes with Kiro",
      underRecommended("Records no model preset: every agent uses your Kiro session's model and effort unless a model or effort is set for that agent."),
      "    2. No, customize step by step      harness, provider, preset, plugins, MCP, record layer",
      "    3. Exit, nothing written",
      "",
    ].join("\n"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("first-run menu wraps under its own column in a 70-column terminal", () => {
    const result = runWizard("3\n", kiroIdeTerminal({ AIDLC_TEST_CONFIG_COLUMNS: "70" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain([
      "    AWS        credentials found  (instance role, detected region",
      "               us-east-2)",
      "    Runtime    ready",
      "",
      "  Set up AI-DLC for Kiro with recommended defaults?",
      "",
      "    1. Yes, use recommended defaults   all plugins, no provider",
      underRecommended("settings; model access comes"),
      underRecommended("with Kiro"),
      underRecommended("Records no model preset: every"),
      underRecommended("agent uses your Kiro session's"),
      underRecommended("model and effort unless a"),
      underRecommended("model or effort is set for"),
      underRecommended("that agent."),
      "    2. No, customize step by step      harness, provider, preset,",
      underRecommended("plugins, MCP, record layer"),
      "    3. Exit, nothing written",
      "",
    ].join("\n"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Every step of the customize walk, declined at the review so nothing is
  // written: at 70 columns no line reaches the last column, and the wrapped
  // output says exactly what the one-line output says.
  for (
    const [name, input, options] of [
      // No preset by default on Kiro IDE, so step 6 asks nothing.
      ["Kiro IDE", ["2", "", "", "", "", "n"], kiroIdeTerminal()],
      ["Claude Code with Bedrock", ["2", "", "2", "", "my-team-profile", "", "", "", "", "n"], {}],
      ["Codex CLI keeping its provider", ["2", "", "", "", "", "", "", "n"], {
        harnesses: { codex: { found: true, version: "codex-cli 0.145.0" } },
      }],
      ["opencode with Bedrock", ["2", "", "2", "", "", "y", "", "", "", "", "n"], {
        harnesses: { opencode: { found: true, version: "opencode 1.17.0" } },
      }],
    ] as const
  ) {
    test(`${name} setup steps fit a 70-column terminal`, () => {
      const answers = `${input.join("\n")}\n`;
      const wide = runWizard(answers, options);
      const narrow = runWizard(answers, {
        ...options,
        env: { ...("env" in options ? options.env : {}), AIDLC_TEST_CONFIG_COLUMNS: "70" },
      });
      expect(narrow.status, narrow.stdout + narrow.stderr).toBe(0);
      expect(narrow.stdout).toContain("Nothing written.");
      // The scripted answers are not echoed, so a prompt and the next output
      // share a line here; on a real terminal the Enter ends the prompt line.
      const lines = narrow.stdout.split(/\n|(?<=\]:) /);
      expect(lines.filter((line) => line.length > 69)).toEqual([]);
      expect(wide.stdout.split("\n").some((line) => line.length > 69)).toBe(true);
      expect(narrow.stdout.split(/\s+/)).toEqual(wide.stdout.split(/\s+/));
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  // The setup-complete screen, the setup-check list a rerun shows in a set up
  // project, and the `config --harness <name> --yes` path (its completion
  // line and the section wizards the walk launches) wrap the same way. Kiro
  // IDE's terminal is 79 columns by default and 62 with its tab list open.
  // Expectations come from what was rendered with no known width and from the
  // shipped harness data, so a wording change fails only the pins that name it.
  const setupMachineRoot = temp("aidlc-t299-setup-machine-");
  const setupMachine = {
    AIDLC_INSTALL_ROOT: join(setupMachineRoot, "share", "aidlc"),
    AIDLC_BIN_DIR: join(setupMachineRoot, "bin"),
  };
  const kiroProjection = (harness: "kiro" | "kiro-ide"): {
    productName: string;
    configNextStep: string;
    firstRunSteps: string[];
  } => JSON.parse(readFileSync(
    join(RUNTIME, harness, ".kiro", "tools", "data", "aidlc-projection.json"),
    "utf-8",
  ));
  const kiroIdeProjection = () => kiroProjection("kiro-ide");
  const kiroIdeSteps = () => kiroIdeProjection().firstRunSteps;
  let installed: { unchanged: string; shell: string } | undefined;
  const installedProjects = () => {
    if (!installed) {
      // No preset recorded. The rerun's Models row names the Kiro IDE session,
      // which sets every agent's model, so the walk asks only for the PATH fix.
      const unchanged = runWizard("2\n\n4\n\n\n\n", kiroIdeTerminal(setupMachine));
      const shell = runWizard("\n", kiroIdeTerminal(setupMachine));
      expect(unchanged.status, unchanged.stdout + unchanged.stderr).toBe(0);
      expect(shell.status, shell.stdout + shell.stderr).toBe(0);
      // A missing workspace shell adds its notice and the rebuild command.
      rmSync(join(shell.project, "aidlc", "spaces", "default", "memory"), {
        recursive: true,
        force: true,
      });
      installed = { unchanged: unchanged.project, shell: shell.project };
    }
    return installed;
  };
  // `config --harness <name>`, then the walk: Fix the sections? yes. (Under
  // --yes the walk asks nothing.)
  // Kiro IDE's walk offers only the PATH fix; Kiro CLI's opens its session
  // model and preset menu, kept as it is. Answers come through the scripted
  // seam, not stdin.
  const harnessWalks = {
    "kiro-ide": { harness: "kiro-ide", answers: [""] },
    kiro: { harness: "kiro", answers: ["", ""] },
  } as const;
  // `config models` in a Kiro IDE project of its own: record in the project,
  // then the models wizard's preset (applied), group, or per-agent branch, in
  // that order. No walk opens this wizard on Kiro IDE, so it is asked for here.
  const modelsWalks = {
    preset: ["", "1", "balanced", "y"],
    groups: ["", "2", "", "", ""],
    agents: ["", "3", ...Array(14).fill("")],
  } as const;
  const harnessPath = (
    harness: "kiro" | "kiro-ide",
    answers: readonly string[],
    env: NodeJS.ProcessEnv,
    project?: string,
  ) =>
    runWizard("", {
      ...kiroIdeTerminal({ ...setupMachine, ...env, AIDLC_TEST_CONFIG_INPUT: `${answers.join("\n")}\n` }),
      aidlc: false,
      configArgs: ["--from", join(RUNTIME, harness), "--harness", typedHarnessName(harness), "--mcp", "none"],
      ...(project ? { project } : {}),
    });
  const setupScreens = (env: NodeJS.ProcessEnv = {}) => {
    const projects = installedProjects();
    // aidlc stays off the hook PATH, so the PATH fix shows and the Runtime row
    // names no per-run directory.
    const options = { ...kiroIdeTerminal({ ...setupMachine, ...env }), aidlc: false };
    const modelsProject = runWizard("\n", kiroIdeTerminal({ ...setupMachine, ...env })).project;
    return {
      complete: runWizard("\n", options),
      check: runWizard("n\n", { ...options, project: projects.unchanged }),
      shell: runWizard("\n", { ...options, project: projects.shell }),
      ...Object.fromEntries(Object.entries(harnessWalks).map(([name, walk]) => [
        `harness-${name}`,
        harnessPath(walk.harness, walk.answers, env),
      ])) as Record<`harness-${keyof typeof harnessWalks}`, ReturnType<typeof runWizard>>,
      ...Object.fromEntries(Object.entries(modelsWalks).map(([name, answers]) => [
        `models-${name}`,
        runWizard(`${answers.join("\n")}\n`, {
          ...options,
          project: modelsProject,
          configArgs: ["models"],
        }),
      ])) as Record<`models-${keyof typeof modelsWalks}`, ReturnType<typeof runWizard>>,
    };
  };
  let unknownWidth: ReturnType<typeof setupScreens> | undefined;
  const wideScreens = () => {
    unknownWidth ??= setupScreens();
    return unknownWidth;
  };
  // Scripted answers are not echoed, so a prompt shares a line with the output
  // after it here; on a real terminal the Enter ends that line.
  const screenLines = (stdout: string) => stdout.split(/\n|(?<=\]:) /);
  // What the person is told to run or paste, as rendered with no known width:
  // the ledger's commands, labelled commands, the export line, and quoted spans
  // that hold a space.
  const commandsIn = (stdout: string): string[] => {
    const commands = new Set<string>();
    let ledger = false;
    for (const line of screenLines(stdout)) {
      if (/still needs? you$/.test(line)) {
        ledger = true;
        continue;
      }
      const row = ledger ? /^ {4}\S+ +(\S.*)$/.exec(line) : null;
      if (row) commands.add(row[1]);
      else ledger = false;
      const labelled = /(?:Full diagnostics|Full per-agent list): (\S.*)$/.exec(line) ??
        /fix: ((?:aidlc|bun) \S.*)$/.exec(line);
      if (labelled) commands.add(labelled[1]);
      if (/^\s+export PATH=/.test(line)) commands.add(line.trim());
      for (const [span] of line.matchAll(/`[^`]*`|(?<!\S)'[^'\s][^']*'|(?<!\S)"[^"\s][^"]*"/g)) {
        if (span.includes(" ")) commands.add(span);
      }
    }
    return [...commands];
  };
  // Two runs of one screen differ only in their temporary directories' random
  // suffixes, which keep their length here so columns do not move.
  const sameRun = (run: { stdout: string }) =>
    run.stdout.replace(/(aidlc-t299-(?:[a-z]+-)+)[A-Za-z0-9]{6}/g, "$1XXXXXX");
  // Past the last free column only a whole command or a single word too long
  // for any line (a long path), which cannot wrap without breaking it.
  const tooWide = (lines: readonly string[], width: number, commands: readonly string[] = []) =>
    lines.filter((line) =>
      Bun.stringWidth(line) > width - 1 &&
      !/^\s*\S+$/.test(line) &&
      !commands.includes(line.trim())
    );
  // Each word's line and start column.
  const wordPositions = (lines: readonly string[]) =>
    lines.flatMap((line, index) =>
      [...line.matchAll(/\S+/g)].map((match, order) => ({
        line: index,
        column: Bun.stringWidth(line.slice(0, match.index)),
        first: order === 0,
      }))
    );
  // A narrow rendering against the same screen with no known width: the same
  // words; a row's first line starts where it did; and a line that continues a
  // row starts under one of that row's words (not at its left edge), or two
  // columns in when the row itself starts at the left edge.
  const misplacedContinuations = (narrow: string, wide: string, commands: readonly string[]) => {
    const narrowLines = screenLines(narrow);
    const wideLines = screenLines(wide);
    const narrowWords = wordPositions(narrowLines);
    const wideWords = wordPositions(wideLines);
    expect(narrowWords.length).toBe(wideWords.length);
    const misplaced: string[] = [];
    narrowWords.forEach((word, index) => {
      if (!word.first) return;
      const source = wideWords[index];
      const text = narrowLines[word.line];
      if (source.first) {
        if (word.column !== source.column) misplaced.push(text);
        return;
      }
      const starts = wideWords.filter((other) => other.line === source.line)
        .map((other) => other.column);
      const allowed = starts[0] === 0 ? [2] : starts;
      if (!allowed.includes(word.column) && !commands.includes(text.trim())) {
        misplaced.push(text);
      }
    });
    return misplaced;
  };
  // What every narrow screen meets against its render with no known width:
  // nothing too wide, the same words, continuations under their row's text,
  // every command whole on one line for copy and paste, and something that
  // did need wrapping.
  const expectWrappedLike = (
    narrow: { stdout: string },
    wide: { stdout: string },
    width: number,
    label: string,
  ) => {
    const commands = commandsIn(sameRun(wide));
    const lines = screenLines(narrow.stdout);
    expect(tooWide(lines, width, commands), label).toEqual([]);
    expect(sameRun(narrow).split(/\s+/), label).toEqual(sameRun(wide).split(/\s+/));
    expect(misplacedContinuations(sameRun(narrow), sameRun(wide), commands), label).toEqual([]);
    for (const command of commands) {
      expect(lines.some((line) => line.includes(command)), `${label}: ${command}`).toBe(true);
    }
    expect(tooWide(screenLines(wide.stdout), width).length, label).toBeGreaterThan(0);
  };

  test("setup-complete screen, setup-check list, and --harness walk keep each row on one line when the terminal width is unknown", () => {
    const { complete, check, shell, ...walks } = wideScreens();
    for (const run of [complete, check, shell, ...Object.values(walks)]) {
      expect(run.status, run.stdout + run.stderr).toBe(0);
    }
    expect(complete.stdout).toMatch(
      /\n {2}Writing project files \.\.\. done {2}\(\.kiro\/ and aidlc\/, \d+ files\)\n {2}Model preset \.\.\. not needed {2}\(every agent uses your Kiro session's model and effort unless a model or effort is set for that agent\)\n/,
    );
    expect(complete.stdout).toContain([
      "    Hooks run outside your interactive shell PATH, and aidlc is not available there.",
      ...firstRunPathRemediation(process.platform, setupMachine.AIDLC_BIN_DIR)
        .map((line) => `    ${line}`),
      "",
      "    Full diagnostics: " + withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config runtime --show"),
      "",
      "  Setup complete. Start your first workflow:",
      "",
      ...kiroIdeSteps().map((line) => line ? `    ${line}` : ""),
      "",
    ].join("\n"));
    expect(check.stdout).toContain(
      "\n  Found kiro in .kiro/; using the existing copied projection.\n",
    );
    // Kiro IDE cannot pin an agent's model or effort, so the Models row names
    // the session instead of asking for a policy, and the walk never offers it.
    expect(check.stdout).toContain([
      "    [ok]     Harnesses   kiro recorded",
      "    [ok]     Models      every agent uses your Kiro session's model and effort unless a model or effort is set for that agent",
      "    [needs]  Runtime     aidlc is absent from the non-interactive hook PATH",
    ].join("\n"));
    expect(check.stdout).toContain([
      "    [ok]     Flags       defaults",
      "    [ok]     Project     plugins: all installed, MCP: none, completions: none",
      "    [ok]     Providers   model access comes with Kiro; nothing for AI-DLC to configure",
      "    [ok]     Trust       no unmet host trust",
      "    [ok]     Workspace   workspace shell present",
      "",
    ].join("\n"));
    expect(check.stdout).toContain("    runtime      bun .kiro/tools/aidlc.ts config runtime\n");
    expect(check.stdout).not.toContain("config models");
    expect(shell.stdout).toContain(
      "\n  The workspace shell is incomplete, so no section is walked until it is rebuilt; run the workspace command first.\n",
    );
    expect(shell.stdout).toContain(
      "    workspace    bun .kiro/tools/aidlc.ts config --harness kiro --download\n",
    );
    // The completion line stays one line, as scripts and tests read it.
    for (const [screen, harness] of [["harness-kiro-ide", "kiro-ide"], ["harness-kiro", "kiro"]] as const) {
      const { productName, configNextStep } = kiroProjection(harness);
      expect(walks[screen].stdout.split("\n")[0]).toBe(
        `configured ${walks[screen].project} for ${productName} ${AIDLC_VERSION}; next: ${configNextStep}`,
      );
    }
    const ideWalk = walks["harness-kiro-ide"].stdout;
    expect(ideWalk).toContain("\n  Full diagnostics: " + withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config runtime --show") + "\n");
    expect(ideWalk).not.toContain("Models [Enter keep everything");
    // Kiro CLI's walk opens its session model and preset menu.
    expect(walks["harness-kiro"].stdout).toContain("Models [Enter keep everything, 1 session model, 2 preset]:");
    expect(walks["models-preset"].stdout).toContain([
      "Recorded in: nothing; every agent uses your Kiro session's model and effort unless a model or effort is set for that agent",
      "Full per-agent list: " + withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config models --show --json"),
      "Pins bind in both directions, and shipped tiers never raise an agent above the session.",
      "Models [Enter keep everything, 1 preset, 2 group efforts, 3 set each one myself]: Presets:",
    ].join("\n"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const width of [62, 79]) {
    test(`setup-complete screen, setup-check list, and --harness walk fit a ${width}-column terminal`, () => {
      const wide = wideScreens();
      const narrow = setupScreens({ AIDLC_TEST_CONFIG_COLUMNS: String(width) });
      for (const screen of Object.keys(wide) as (keyof typeof wide)[]) {
        const { stdout, status, stderr } = narrow[screen];
        expect(status, `${screen}: ${stdout}${stderr}`).toBe(0);
        expectWrappedLike(narrow[screen], wide[screen], width, screen);
        // Setup-check rows continue under their detail, receipts under their
        // opening parenthesis, and numbered steps under the step text.
        const lines = screenLines(stdout);
        const wideLines = screenLines(wide[screen].stdout);
        for (const [index, line] of lines.entries()) {
          const head = /^ {4}\[(?:ok|needs)\] +\S+ +|^ {2}(?:(?:Writing project files|Recording model preset) \.\.\. done|Model preset \.\.\. not needed) {2}|^ {4}\d+\. (?:\S(?:.*\S)? {2,}(?=\S))?/.exec(line);
          const next = lines[index + 1] ?? "";
          if (!head || !wideLines.every((wideLine) => wideLine !== line)) continue;
          if (!/^ +\S/.test(next) || /^ {4}(?:\[|\d+\. )/.test(next)) continue;
          expect(/^ */.exec(next)?.[0].length, `${screen}: ${line} / ${next}`).toBe(head[0].length);
        }
      }
      // The numbered steps as shipped, each continuing under its own text.
      const steps = kiroIdeSteps().filter((line) => /^\d+\. /.test(line));
      for (const step of steps) {
        expect(narrow.complete.stdout).toContain(`\n    ${step.slice(0, 3)}`);
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("a colored setup-check row wraps by the columns the terminal shows", () => {
    const { unchanged } = installedProjects();
    const options = {
      ...kiroIdeTerminal({ ...setupMachine, AIDLC_TEST_CONFIG_COLUMNS: "62" }),
      aidlc: false,
    };
    const plain = runWizard("n\n", { ...options, project: unchanged });
    const colored = runWizard("n\n", { ...options, project: unchanged, color: true });
    expect(colored.status, colored.stdout + colored.stderr).toBe(0);
    expect(colored.stdout).toContain("\u001b[33m[needs]\u001b[0m  Runtime     aidlc is absent from the\n");
    expect(colored.stdout.replaceAll("\u001b[33m", "").replaceAll("\u001b[0m", ""))
      .toBe(plain.stdout);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a wide-character project path wraps by the columns the terminal shows", () => {
    // Twelve East Asian wide characters, two columns each. At this width the
    // completion line's first line fits only if they are counted as one each.
    const project = join(temp("aidlc-t299-cjk-"), "\u30d7\u30ed\u30b8\u30a7\u30af\u30c8\u8a2d\u5b9a\u30d5\u30a9\u30eb\u30c0");
    mkdirSync(join(project, ".git"), { recursive: true });
    const width = project.length + 17;
    const result = harnessPath("kiro-ide", ["n"], { AIDLC_TEST_CONFIG_COLUMNS: String(width) }, project);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(project);
    expect(tooWide(screenLines(result.stdout), width, commandsIn(result.stdout))).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // First-run setup stops in plain words: before any question when the
  // project's storage lacks an operation transactions need, and after apply when a
  // step fails, here on an AI-DLC file the user wrote over. The stop and its fix
  // wrap the same way; a fix that is a command stays whole.
  const firstRunStops = (env: NodeJS.ProcessEnv = {}) => ({
    lock: runWizard("", { preload: filesystemPreload(REQUIRED_FILESYSTEM_FAILURES[0]).preload, env }),
    conflict: runWizard("\n", {
      env,
      prepare: (project) => {
        mkdirSync(join(project, ".claude", "agents"), { recursive: true });
        writeFileSync(join(project, ".claude", "agents", "aidlc-developer-agent.md"), "my own notes\n");
      },
    }),
  });
  let unknownWidthStops: ReturnType<typeof firstRunStops> | undefined;
  const wideStops = () => {
    unknownWidthStops ??= firstRunStops();
    return unknownWidthStops;
  };

  test("a first-run stop keeps its stop and fix on one line each when the terminal width is unknown", () => {
    const { lock, conflict } = wideStops();
    expect(lock.status, lock.stdout + lock.stderr).toBe(1);
    expect(conflict.status, conflict.stdout + conflict.stderr).toBe(1);
    expect(lock.stdout).toMatch(
      /\n {2}Setup stopped: Cannot use the filesystem at \S.*: file replacement by rename failed \(ENOTSUP\)\.\n/,
    );
    expect(lock.stdout).toContain(
      `\n  fix: ${new TransactionFilesystemError("", "", "", null).remediation}\n  Nothing written.\n`,
    );
    expect(conflict.stdout).toMatch(
      /\n {2}fix: to keep your version, move \S+ somewhere else and run the same command again; .*--force\.\n {2}No setup changes were kept\.\n/,
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const width of [62, 79]) {
    test(`a first-run stop wraps under its own text in a ${width}-column terminal`, () => {
      const wide = wideStops();
      const narrow = firstRunStops({ AIDLC_TEST_CONFIG_COLUMNS: String(width) });
      for (const stop of ["lock", "conflict"] as const) {
        expect(narrow[stop].status, `${stop}: ${narrow[stop].stdout}${narrow[stop].stderr}`).toBe(1);
        expectWrappedLike(narrow[stop], wide[stop], width, stop);
      }
      // The storage fix continues under its own text, after "fix: ".
      const fixLines = screenLines(narrow.lock.stdout);
      const fix = fixLines.findIndex((line) => line.startsWith("  fix: "));
      expect(fix).toBeGreaterThan(0);
      expect(fixLines[fix + 1]).toMatch(/^ {7}\S/);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  // Harness detection must not change the default outside Kiro IDE: a plain
  // terminal, VS Code, Cursor, and iTerm keep the first detected CLI.
  for (
    const [terminal, env] of [
      ["a plain terminal", {}],
      [
        "VS Code's terminal",
        {
          TERM_PROGRAM: "vscode",
          VSCODE_GIT_ASKPASS_NODE: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
        },
      ],
      [
        "Cursor's terminal",
        {
          TERM_PROGRAM: "vscode",
          VSCODE_GIT_ASKPASS_NODE: "C:\\Users\\me\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
        },
      ],
      ["iTerm", { TERM_PROGRAM: "iTerm.app", __CFBundleIdentifier: "com.googlecode.iterm2" }],
    ] as const
  ) {
    test(`${terminal} keeps the first detected CLI as the picker default`, () => {
      const result = runWizard("\n\n", {
        harnesses: {
          claude: { found: true, version: "claude 2.1.220" },
          codex: { found: true, version: "codex-cli 0.145.0" },
        },
        env,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Using Claude Code.");
      expect(result.stdout).not.toContain("Kiro detected");
      expect(existsSync(join(result.project, ".claude"))).toBe(true);
      expect(existsSync(join(result.project, ".kiro"))).toBe(false);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  // Where setup says it wrote its files: the folders it manages, as the setup
  // ending names them. Every file the install record counts sits in one of them
  // (aidlc/ holds the project's own data, which the record does not count), so a
  // folder a harness gains later fails here until the line names it.
  const WRITTEN_FOLDERS: Record<string, string[]> = {
    claude: [".claude", "aidlc"],
    codex: [".agents", ".codex", "aidlc"],
    copilot: [".aidlc", ".github", "aidlc"],
    cursor: [".cursor", "aidlc"],
    kiro: [".kiro", "aidlc"],
    opencode: [".aidlc", ".opencode", "aidlc"],
  };
  const HARNESS_FOLDER: Record<string, string> = {
    claude: ".claude", codex: ".codex", copilot: ".aidlc", cursor: ".cursor", kiro: ".kiro", opencode: ".aidlc",
  };

  // Kiro IDE's first-run steps live in its own manifest; every other harness
  // keeps the open-then-/aidlc pair.
  for (
    const [harness, open] of [
      ["claude", "claude                         open Claude Code in this repo"],
      ["codex", "codex                         open Codex CLI in this repo"],
      ["copilot", "copilot                        open Copilot CLI in this repo"],
      ["cursor", "cursor                         open Cursor in this repo"],
      ["kiro", "kiro-cli --v2                  open Kiro CLI in this repo (Kiro CLI 2.21.4 or later; for an older one, see the AI-DLC Kiro CLI guide)"],
      ["opencode", "opencode                       open opencode in this repo"],
    ] as const
  ) {
    test(`${harness} setup ends with its own next steps and no Kiro IDE advice`, () => {
      const result = runWizard("\n", {
        harnesses: {
          claude: { found: harness === "claude" },
          [harness]: { found: true },
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const invoke = harness === "codex" ? "$aidlc" : "/aidlc";
      expect(result.stdout).toContain(
        "  Setup complete. Start your first workflow:\n\n" +
          `    ${open}\n` +
          `    ${invoke} "what you want built"  describe your first intent\n`,
      );
      for (const kiroIdeWord of ["Reload Window", "Restricted Mode", "agent picker", "Kiro IDE"]) {
        expect(result.stdout).not.toContain(kiroIdeWord);
      }
      const record = JSON.parse(readFileSync(
        join(result.project, HARNESS_FOLDER[harness], "tools", "data", "aidlc-manifest.json"),
        "utf-8",
      )) as { files: Record<string, string> };
      const counted = Object.keys(record.files);
      for (const folder of new Set(counted.map((path) => path.split("/")[0]))) {
        expect(WRITTEN_FOLDERS[harness], folder).toContain(folder);
      }
      const folders = WRITTEN_FOLDERS[harness].map((folder) => `${folder}/`);
      expect(result.stdout).toContain(
        `  Writing project files ... done  (${folders.slice(0, -1).join(", ")} and ${folders.at(-1)}, ` +
          `${counted.length} files)\n`,
      );
      // Agents on Cursor and Copilot keep the session's model and effort, so
      // the recommended defaults record no preset there.
      const settings = join(result.project, "aidlc.settings.json");
      const models = existsSync(settings) ? JSON.parse(readFileSync(settings, "utf-8")).models : undefined;
      if (harness === "copilot" || harness === "cursor") {
        expect(result.stdout).toContain("Records no model preset: every agent uses your ");
        expect(result.stdout).toContain("  Model preset ... not needed  (every agent uses your ");
        expect(models).toBeUndefined();
      } else {
        expect(result.stdout).not.toContain("Records no model preset");
        expect(models).toBeDefined();
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("OpenCode recommended setup preserves the current provider", () => {
    const result = runWizard("\n", {
      harnesses: {
        claude: { found: false },
        opencode: { found: true, version: "opencode 1.17.0" },
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const harness = JSON.parse(
      readFileSync(
        join(result.project, ".aidlc", "tools", "data", "harness.json"),
        "utf-8",
      ),
    );
    expect(harness.providers).toEqual(expect.objectContaining({
      provider: "current",
    }));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a pinned project is set up from its pinned release, not the machine-active one", () => {
    const result = runWizard("\n", {
      env: pinnedMachineEnv("1.0.0", AIDLC_VERSION),
      prepare: (project) => writeFileSync(join(project, ".aidlc-version"), `${AIDLC_VERSION}\n`),
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain("Setup stopped");
    expect(JSON.parse(
      readFileSync(join(result.project, ".claude", "tools", "data", "aidlc-stamp.json"), "utf-8"),
    ).frameworkVersion).toBe(AIDLC_VERSION);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a pin to a release this machine lacks is reported before any question", () => {
    const result = runWizard("\n", {
      env: pinnedMachineEnv("1.0.0"),
      prepare: (project) => writeFileSync(join(project, ".aidlc-version"), "9.9.9\n"),
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("AI-DLC setup - first run in this project.");
    expect(result.stdout + result.stderr).toContain("project requires 9.9.9, which is not installed");
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a preexisting AI-DLC file conflict renders the child's message and fix without its JSON plan", () => {
    let before: Record<string, string> = {};
    const result = runWizard("\n", {
      prepare: (project) => {
        mkdirSync(join(project, ".claude", "agents"), { recursive: true });
        writeFileSync(join(project, ".claude", "agents", "aidlc-developer-agent.md"), "my own notes\n");
        writeFileSync(join(project, ".gitignore"), "# keep my ignores\nnode_modules/\n");
        before = treeSnapshot(project);
      },
    });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("Setup stopped:");
    expect(output).toContain("config conflict(s)");
    expect(output).toContain(".claude/agents/aidlc-developer-agent.md");
    expect(output).toContain("locally modified or unowned");
    expect(output).toMatch(/fix:/i);
    expect(output).toContain("run it again with --force.");
    expect(output).not.toContain('"schemaVersion"');
    expect(output).not.toContain('"actions"');
    expect(treeSnapshot(result.project)).toEqual(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("recommended first-run and installed workflow writes succeed on the directory lock in every config child", () => {
    const { preload, trace } = filesystemPreload();
    const result = runWizard("\n", { preload });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(0);
    expect(output).toContain("Writing project files ... done");
    expect(output).toContain("Recording model preset ... done");
    expect(output).toContain("Setup complete. Start your first workflow:");
    expect(output).not.toContain("Setup stopped:");
    expectConfiguredProject(result.project, "defaults", "current");

    const events = filesystemTrace(trace);
    expect(storageChecksBy(events, result.pid)).toHaveLength(1);
    const children = events.filter((event) =>
      event.event === "spawn" && event.pid === result.pid && event.args?.includes("config")
    );
    // Scaffold, models, project choices, and provider setup all mutate through
    // separate Bun processes. A parent-only preload cannot satisfy this check.
    expect(children.map((child) => {
      const args = child.args!;
      const section = args[args.indexOf("config") + 1];
      return section.startsWith("--") ? "config" : section;
    })).toEqual(["config", "models", "project", "providers"]);
    for (const child of children) {
      expect(child.status).toBe(0);
      expect(events).toContainEqual(expect.objectContaining({
        event: "preload", pid: child.childPid,
      }));
      expectDirectoryTransaction(events, result.project, child.childPid!);
      expect(storageChecksBy(events, child.childPid!)).toEqual([]);
    }
    expectInstalledWorkflowWrites(result, trace);
  }, 120_000);

  test("noninteractive JSON apply and refresh keep settings, models, providers, and baseline valid", () => {
    const { preload, trace } = filesystemPreload();
    const result = runWizard("", {
      preload,
      configArgs: [
        "--from", join(RUNTIME, "claude"),
        "--harness", "claude",
        "--mcp", "none",
        "--yes", "--json",
      ],
      env: {
        AIDLC_TEST_CONFIG_TTY: undefined,
        // The providers --check command performs offline credential detection.
        // Synthetic values satisfy that check without reading host credentials.
        AWS_ACCESS_KEY_ID: "aidlc-t299-offline-access",
        AWS_SECRET_ACCESS_KEY: "aidlc-t299-offline-secret",
      },
    });
    const expectApplied = (applied: CliResult): void => {
      expect(applied.status, applied.stdout + applied.stderr).toBe(0);
      const payload = JSON.parse(applied.stdout);
      expect(payload.ok).toBe(true);
      expect(payload.code).toBe(0);
      expect(payload.data.distribution).toBe("claude");
      expect(payload.data.counts.conflict).toBe(0);
      expectDirectoryTransaction(filesystemTrace(trace), result.project, applied.pid);
    };
    expectApplied(result);
    expectApplied(runConfig(result, [
      "models", "--project", "--preset", "balanced", "--yes", "--json",
    ]));
    expectApplied(runConfig(result, [
      "providers", "--provider", "amazon-bedrock", "--region", "us-east-2",
      "--mark-done", "bedrock-model-access", "--yes", "--json",
    ]));
    expectConfiguredProject(result.project, "none");
    const settingsBefore = readFileSync(join(result.project, "aidlc.settings.json"), "utf-8");
    const userFile = join(result.project, ".claude", "user-notes.txt");
    writeFileSync(userFile, "keep this unowned file\n");

    expectApplied(runConfig(result, ["--yes", "--json"]));
    expectConfiguredProject(result.project, "none");
    expect(readFileSync(join(result.project, "aidlc.settings.json"), "utf-8")).toBe(settingsBefore);
    expect(readFileSync(userFile, "utf-8")).toBe("keep this unowned file\n");
    for (const section of ["models", "providers"]) {
      const checked = runConfig(result, [section, "--check", "--json"]);
      expect(checked.status, checked.stdout + checked.stderr).toBe(0);
      expect(JSON.parse(checked.stdout).ok).toBe(true);
    }
  }, 120_000);

  test("a probe the check cannot remove keeps the storage fix and is not called nothing written", () => {
    const [fault] = REQUIRED_FILESYSTEM_FAILURES;
    const { preload } = filesystemPreload(fault, true);
    const result = runWizard("", { preload });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("Setup stopped:");
    expect(output).toContain(`${fault.diagnostic} failed (${fault.code})`);
    expect(output).toContain("Could not remove temporary transaction lock probe");
    expect(output).toMatch(/fix:/i);
    expect(output).toContain("Nothing else was written.");
    expect(output).not.toContain("  Nothing written.");
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const fault of REQUIRED_FILESYSTEM_FAILURES) {
    for (const [label, harnesses] of [
      ["one detected CLI", { claude: { found: true } }],
      ["multiple detected CLIs", { claude: { found: true }, codex: { found: true } }],
      ["no detected CLI", { claude: { found: false } }],
    ] as const) {
      test(`${fault.operation} rejection stops the wizard before selection with ${label}`, () => {
        const { preload, trace } = filesystemPreload(fault);
        let before: Record<string, string> = {};
        // Empty stdin cannot answer either the harness picker or the setup gate.
        const result = runWizard("", {
          preload,
          harnesses,
          prepare: (project) => {
            writeFileSync(join(project, "README.md"), "existing project\n");
            writeFileSync(join(project, ".gitignore"), "# user-owned\n");
            before = treeSnapshot(project);
          },
        });
        const output = result.stdout + result.stderr;
        expect(result.status, output).toBe(1);
        expect(output).toContain("Setup stopped:");
        expectFilesystemRemediation(output, output, fault);
        expect(output).toMatch(/fix:/i);
        expect(output).toContain("Nothing written.");
        expect(output).not.toContain("Choose the harness for this project first.");
        expect(output).not.toContain("Choose one to configure:");
        expect(output).not.toContain("Set up AI-DLC for");
        expect(output).not.toContain("Customize setup");
        expect(output).not.toContain('"schemaVersion"');
        expect(output).not.toContain('"actions"');
        expect(output.trim().split("\n").length).toBeLessThanOrEqual(4);
        const events = filesystemTrace(trace);
        expect(events).toContainEqual(expect.objectContaining({
          event: "refused", code: fault.code,
        }));
        expect(storageChecksBy(events, result.pid)).toHaveLength(1);
        expect(events.some((event) => event.event === "spawn")).toBe(false);
        expect(treeSnapshot(result.project)).toEqual(before);
      }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
    }

    // Scripted config runs no storage check of its own (the wizard's is the
    // one, as on 2.11.2): storage that cannot rename files stops it at the
    // first rename with the same storage line, and storage that lacks only
    // what config never does sets the project up.
    for (const mode of fault.operation === "file-rename" ? [] : ["json", "human"] as const) {
      test(`noninteractive ${mode} config sets up a project on storage that refuses ${fault.operation}, which config does not use`, () => {
        const { preload } = filesystemPreload(fault);
        const result = runWizard("", {
          preload,
          configArgs: [
            "--from", join(RUNTIME, "claude"), "--harness", "claude", "--mcp", "none", "--yes",
            ...(mode === "json" ? ["--json"] : []),
          ],
          env: { AIDLC_TEST_CONFIG_TTY: undefined },
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        const said = mode === "json" ? String(JSON.parse(result.stdout).message) : result.stdout;
        expect(said).toContain(`configured ${result.project} for Claude Code`);
        expect(existsSync(join(result.project, ".claude", "CLAUDE.md"))).toBe(true);
      }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
    }

    for (const mode of fault.operation === "file-rename" ? ["json", "quiet", "human"] as const : []) {
      test(`noninteractive ${mode} config preserves ${fault.operation} remediation without persistent writes`, () => {
        const { preload, trace } = filesystemPreload(fault);
        let before: Record<string, string> = {};
        const result = runWizard("", {
          preload,
          configArgs: [
            "--from", join(RUNTIME, "claude"),
            "--harness", "claude",
            "--mcp", "none",
            "--yes",
            ...(mode === "human" ? [] : [`--${mode}`]),
          ],
          env: { AIDLC_TEST_CONFIG_TTY: undefined },
          prepare: (project) => {
            writeFileSync(join(project, "README.md"), "existing project\n");
            writeFileSync(join(project, ".gitignore"), "# user-owned\n");
            before = treeSnapshot(project);
          },
        });
        const output = result.stdout + result.stderr;
        expect(result.status, output).toBeGreaterThan(0);
        expect(output).not.toContain("<valid-release-data>");
        if (mode === "json") {
          const error = JSON.parse(result.stdout);
          expect(error.ok).toBe(false);
          expect(error.code).toBe(result.status);
          expectFilesystemRemediation(error.message, error.remediation, fault);
          expect(error).not.toHaveProperty("data");
          expect(result.stderr).toBe("");
        } else {
          expect(output).toMatch(/mutable files/i);
          expect(output).toMatch(/local storage|ext4|XFS/i);
          expect(output).not.toContain('"schemaVersion"');
          expect(output).not.toContain('"actions"');
          expect(output.trim().split("\n").length).toBeLessThanOrEqual(3);
          if (mode === "human") {
            expectFilesystemRemediation(output, output, fault);
            expect(output).toMatch(/fix:/i);
          }
        }
        const events = filesystemTrace(trace);
        expect(events).toContainEqual(expect.objectContaining({
          event: "refused", code: fault.code,
        }));
        expectDirectoryTransaction(events, result.project, result.pid);
        // The plan's first folder is made before its first rename fails, and
        // stays empty.
        const { ".claude/": madeFolder, ...after } = treeSnapshot(result.project);
        expect(madeFolder).toBe("");
        expect(after).toEqual(before);
      }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
    }
  }

  for (const fault of [undefined, ...REQUIRED_FILESYSTEM_FAILURES]) {
    for (const mode of ["human", "json"] as const) {
      test(`${mode} dry-run does not probe or write${fault ? ` with ${fault.operation} refused` : ""}`, () => {
        const { preload, trace } = filesystemPreload(fault);
        let before: Record<string, string> = {};
        const result = runWizard("", {
          preload,
          configArgs: [
            "--from", join(RUNTIME, "claude"), "--harness", "claude",
            "--mcp", "none", "--dry-run", ...(mode === "json" ? ["--json"] : []),
          ],
          prepare: (project) => {
            writeFileSync(join(project, "README.md"), "existing project\n");
            writeFileSync(join(project, ".gitignore"), "# user-owned\n");
            before = treeSnapshot(project);
          },
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain("config plan for");
        expect(result.stdout).not.toContain("Set up AI-DLC for");
        if (mode === "json") {
          const payload = JSON.parse(result.stdout);
          expect(payload.ok).toBe(true);
          expect(payload.data.counts.create).toBeGreaterThan(0);
          expect(payload.data.planToken).toMatch(/^sha256:[0-9a-f]{64}$/);
        }
        // A trace containing only startup proves the mock was loaded without
        // ever calling a project mutation, including a disposable probe.
        expect(filesystemTrace(trace)).toEqual([
          expect.objectContaining({ event: "preload", pid: result.pid }),
        ]);
        expect(treeSnapshot(result.project)).toEqual(before);
      }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
    }
  }

  test("late first-run failure restores every wizard-owned path", () => {
    const result = runWizard("\n", {
      env: { AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3" },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "  Setup stopped: injected first-run failure after child 3.\n  No setup changes were kept.",
    );
    expect(existsSync(join(result.project, ".claude"))).toBe(false);
    expect(existsSync(join(result.project, "aidlc"))).toBe(false);
    expect(existsSync(join(result.project, "aidlc.settings.json"))).toBe(false);
    expect(existsSync(join(result.project, ".git"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("late first-run failure restores a pre-existing non-empty harness directory", () => {
    let before: Record<string, string> = {};
    const result = runWizard("\n", {
      env: { AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3" },
      prepare: (project) => {
        const harness = join(project, ".claude");
        mkdirSync(join(harness, "user", "nested"), { recursive: true });
        writeFileSync(join(harness, "user", "nested", "keep.txt"), "keep\n");
        writeFileSync(join(harness, "user-settings.json"), "{\"keep\":true}\n");
        before = treeSnapshot(harness);
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("No setup changes were kept.");
    expect(treeSnapshot(join(result.project, ".claude"))).toEqual(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("late first-run rollback preserves a newer concurrent settings write", () => {
    const newer = `${JSON.stringify({
      schemaVersion: 1,
      flags: { schemaVersion: 1, swarm: true },
    }, null, 2)}\n`;
    const priorGitignore = "# user-owned before setup\n";
    const result = runWizard("\n", {
      env: {
        AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3",
        AIDLC_TEST_FIRST_RUN_ROLLBACK_INTERFERENCE: newer,
      },
      prepare: (project) => {
        writeFileSync(join(project, ".gitignore"), priorGitignore);
      },
    });
    expect(result.status).toBe(1);
    expect(readFileSync(join(result.project, "aidlc.settings.json"), "utf-8")).toBe(newer);
    const output = `${result.stdout}${wizardStderrMessage(result.stderr)}`;
    expect(output).toContain("rollback was incomplete");
    const recovery = /recovery snapshot preserved at ([^\r\n]+)/.exec(output)?.[1];
    expect(recovery).toBeDefined();
    expect(existsSync(recovery as string)).toBe(true);
    expect(
      readdirSync(recovery as string).some((entry) => {
        const path = join(recovery as string, entry);
        return statSync(path).isFile() &&
          readFileSync(path, "utf-8") === priorGitignore;
      }),
    ).toBe(true);
    temporary.push(recovery as string);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("global first-run rollback uses the machine transaction boundary", () => {
    const machine = temp("aidlc-t299-global-machine-");
    const settings = join(machine, "aidlc.settings.json");
    mkdirSync(machine, { recursive: true });
    writeFileSync(settings, `${JSON.stringify({
      schemaVersion: 1,
      flags: { schemaVersion: 1, swarm: false },
    }, null, 2)}\n`);
    const newer = `${JSON.stringify({
      schemaVersion: 1,
      flags: { schemaVersion: 1, swarm: true },
    }, null, 2)}\n`;
    const input = `${[
      "2",
      "",
      "",
      "",
      "",
      "",
      "3",
      "",
    ].join("\n")}\n`;
    const result = runWizard(input, {
      env: {
        AIDLC_INSTALL_ROOT: machine,
        AIDLC_BIN_DIR: join(machine, "bin"),
        AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3",
        AIDLC_TEST_FIRST_RUN_ROLLBACK_INTERFERENCE: newer,
        AIDLC_TEST_FIRST_RUN_ROLLBACK_INTERFERENCE_PATH: settings,
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(readFileSync(settings, "utf-8")).toBe(newer);
    const output = `${result.stdout}${wizardStderrMessage(result.stderr)}`;
    expect(output).toContain("rollback was incomplete");
    const recovery = /recovery snapshot preserved at ([^\r\n]+)/.exec(output)?.[1];
    expect(recovery).toBeDefined();
    expect(existsSync(recovery as string)).toBe(true);
    temporary.push(recovery as string);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // #3212: the rollback snapshot took .claude whole and refused the first link
  // in a Claude Code worktree under it, so setup stopped after the menu.
  // The menu's recommended preset is a record-only config step, which read the
  // project's own copy and refused the worktree's link as well.
  test("setup beside Claude Code worktrees that hold links completes and leaves them as they were", () => {
    const trees: string[] = [];
    let before: Record<string, string>[] = [];
    let inodes: number[] = [];
    const result = runWizard("\n", {
      prepare: (project) => {
        trees.push(claudeWorktree(project, "example"), claudeWorktree(project, "clone", true));
        // A clone the release writes into stays AI-DLC's to read.
        mkdirSync(join(project, ".claude", "skills", ".git"), { recursive: true });
        writeFileSync(join(project, ".claude", "skills", ".git", "HEAD"), "ref: refs/heads/main\n");
        before = trees.map(linkTree);
        inodes = trees.map((tree) => lstatSync(tree).ino);
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Writing project files ... done");
    expect(result.stdout).toContain("Recording model preset ... done");
    expect(result.stdout).not.toContain("is a link");
    const manifestPath = join(result.project, ".claude", "tools", "data", "aidlc-manifest.json");
    const recorded = (): string[] =>
      Object.keys(JSON.parse(readFileSync(manifestPath, "utf-8")).files).sort();
    const setUp = recorded();
    expect(setUp.filter((rel) => rel.startsWith(".claude/worktrees/"))).toEqual([]);
    expect(setUp).toContain(".claude/skills/aidlc/SKILL.md");

    // A later model change reads the same copy.
    const later = runCli(result, INIT, [
      "config", "models", "--project", "--preset", "thorough", "--yes", "--json",
    ]);
    expect(later.status, later.stdout + later.stderr).toBe(0);
    expect(recorded()).toEqual(setUp);
    expect(existsSync(join(result.project, ".claude", "skills", "aidlc", "SKILL.md"))).toBe(true);
    expect(trees.map(linkTree)).toEqual(before);
    // A junction's lstat inode is not stable on Windows.
    if (process.platform !== "win32") {
      expect(trees.map((tree) => lstatSync(tree).ino)).toEqual(inodes);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("late first-run failure beside a worktree restores what setup changed and leaves the worktree as it was", () => {
    let tree = "";
    let before: Record<string, string> = {};
    let inode = 0;
    const result = runWizard("\n", {
      env: { AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3" },
      prepare: (project) => {
        tree = claudeWorktree(project, "example");
        const harness = join(project, ".claude");
        mkdirSync(join(harness, "user"), { recursive: true });
        writeFileSync(join(harness, "user", "keep.txt"), "keep\n");
        writeFileSync(join(harness, "settings.local.json"), "{\"env\":{\"MINE\":\"1\"}}\n");
        // Setup merges its entries into this one.
        writeFileSync(join(harness, "settings.json"), "{\"permissions\":{\"allow\":[\"Bash(ls)\"]}}\n");
        before = linkTree(harness);
        inode = lstatSync(tree).ino;
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "  Setup stopped: injected first-run failure after child 3.\n  No setup changes were kept.",
    );
    expect(linkTree(join(result.project, ".claude"))).toEqual(before);
    if (process.platform !== "win32") expect(lstatSync(tree).ino).toBe(inode);
    expect(existsSync(join(result.project, "aidlc"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a link the person keeps in .claude stays as it is through a late first-run failure", () => {
    const outside = temp("aidlc-t299-linked-");
    writeFileSync(join(outside, "notes.md"), "shared\n");
    let before: Record<string, string> = {};
    const result = runWizard("\n", {
      env: { AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3" },
      prepare: (project) => {
        mkdirSync(join(project, ".claude"));
        folderLink(outside, join(project, ".claude", "shared"));
        before = linkTree(join(project, ".claude"));
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("No setup changes were kept.");
    expect(linkTree(join(result.project, ".claude"))).toEqual(before);
    expect(linkTree(outside)).toEqual({ "notes.md": Buffer.from("shared\n").toString("base64") });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A clone at a path the release writes into is setup's to restore, even
  // beside a worktree the snapshot goes around.
  test("late first-run failure restores a clone the release writes into", () => {
    let before: Record<string, string> = {};
    const result = runWizard("\n", {
      env: { AIDLC_TEST_FIRST_RUN_FAIL_AFTER_CHILD: "3" },
      prepare: (project) => {
        claudeWorktree(project, "example");
        const skills = join(project, ".claude", "skills");
        mkdirSync(join(skills, ".git"), { recursive: true });
        writeFileSync(join(skills, ".git", "HEAD"), "ref: refs/heads/main\n");
        mkdirSync(join(skills, "my-skill"));
        writeFileSync(join(skills, "my-skill", "SKILL.md"), "# mine\n");
        before = linkTree(skills);
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("No setup changes were kept.");
    expect(linkTree(join(result.project, ".claude", "skills"))).toEqual(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Bun's global prompt() returns null for an empty line, which the wizard read
  // as "cancelled". Every bracketed default in the wizard depends on Enter
  // yielding "" and only a closed stdin yielding null.
  test("terminal reader distinguishes Enter (default) from a closed stdin (cancel)", () => {
    const dir = temp("aidlc-t299-reader-");
    const read = (content: string): string | null => {
      const path = join(dir, `${Math.random().toString(36).slice(2)}.txt`);
      writeFileSync(path, content);
      const fd = openSync(path, "r");
      try {
        return readTerminalLine("Q:", fd);
      } finally {
        closeSync(fd);
      }
    };
    expect(read("\n")).toBe("");
    expect(read("\r\n")).toBe("");
    expect(read("2\n")).toBe("2");
    expect(read("partial")).toBe("partial");
    expect(read("")).toBeNull();
    // Consecutive answers on one descriptor: nothing past the newline is consumed.
    const path = join(dir, "queued.txt");
    writeFileSync(path, "us-east-1\r\n\nminimal\n");
    const fd = openSync(path, "r");
    try {
      expect(readTerminalLine("Q:", fd)).toBe("us-east-1");
      expect(readTerminalLine("Q:", fd)).toBe("");
      expect(readTerminalLine("Q:", fd)).toBe("minimal");
      expect(readTerminalLine("Q:", fd)).toBeNull();
    } finally {
      closeSync(fd);
    }
  });

  // The scripted-answer seam above never reaches the real terminal path, so this
  // drives the wizard through a real pty (util-linux `script`) with a bare Enter
  // at the recommended-defaults gate and expects files to be written.
  const script = process.platform === "linux" ? Bun.which("script") : null;
  test.skipIf(!script)("bare Enter on a real terminal accepts the recommended defaults", () => {
    const project = temp("aidlc-t299-pty-project-");
    const bin = temp("aidlc-t299-pty-bin-");
    mkdirSync(join(project, ".git"));
    executable(join(bin, "claude"), "claude 2.1.220");
    executable(join(bin, "getconf"), bin);
    const result = spawnSync(
      script as string,
      ["-qfec", `${BUN} ${INIT} config --project-dir ${project}`, "/dev/null"],
      {
        cwd: project,
        env: {
          ...hostEnv(),
          ...isolatedMachineEnv(),
          PATH: bin,
          NO_COLOR: "1",
          AIDLC_RUNTIME_ROOT: RUNTIME,
          AIDLC_TEST_CONFIG_DETECTION_JSON: detection(bin),
        },
        // Enter for the recommended defaults, then for the status line question.
        input: "\n\n",
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      },
    );
    const output = `${result.stdout}${wizardStderrMessage(result.stderr)}`;
    expect(result.status, output).toBe(0);
    expect(output).toContain("Choice [1]:");
    expect(output).not.toContain("Nothing written.");
    expect(output).toContain("Writing project files ... done");
    expect(existsSync(join(project, ".claude", "settings.json"))).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t299 first-run guidance helpers", () => {
  // Every tree but Cursor's ships hook-activation advice: each names the step
  // that got its hooks running live, which the generic restart advice is not.
  test("only Kiro IDE ships first-run steps and an editor name; every tree but Cursor's ships hook-activation advice", () => {
    const ownHostStep: string[] = [];
    for (const harness of HARNESS_NAMES) {
      const root = join(RUNTIME, harness);
      const harnessDir = readdirSync(root).find((entry) =>
        existsSync(join(root, entry, "tools", "data", "aidlc-projection.json"))
      );
      expect(harnessDir, harness).toBeDefined();
      const data = join(root, harnessDir ?? "", "tools", "data");
      const projection = JSON.parse(readFileSync(join(data, "aidlc-projection.json"), "utf-8"));
      const shipped = JSON.parse(readFileSync(join(data, "harness.json"), "utf-8"));
      const kiroIde = harness === "kiro-ide";
      expect(Object.hasOwn(projection, "firstRunSteps"), harness).toBe(kiroIde);
      expect(Object.hasOwn(projection, "editorTerminalApp"), harness).toBe(kiroIde);
      // Only Kiro's tree runs in an editor and a CLI, so only it words the
      // first-run lines and doctor's no-heartbeat line for each.
      expect(Object.hasOwn(projection, "cliFirst"), harness).toBe(kiroIde);
      expect(Object.hasOwn(shipped.hookActivation ?? {}, "notRunYetCliFirst"), harness).toBe(kiroIde);
      const copilot = harness === "copilot";
      expect(Object.hasOwn(shipped, "hookActivation"), harness).toBe(harness !== "cursor");
      // The agent's own step needs a hook on its shell command that beats in
      // the record before the engine runs (Kiro IDE's guard does, #2167). Two
      // trees run in two hosts and give one host its own line: Kiro IDE's (also
      // Kiro CLI) and Copilot's, whose CLI marks every command it starts.
      expect(Object.hasOwn(shipped.hookActivation ?? {}, "agentStep"), harness).toBe(harness !== "cursor");
      if (Object.hasOwn(shipped.hookActivation ?? {}, "agentStepInHost")) ownHostStep.push(harness);
      // notRunYet needs a heartbeat on the first chat message: the human-turn
      // hook leaves one, and the Kiro IDE and Copilot adapters too.
      expect(Object.hasOwn(shipped.hookActivation ?? {}, "notRunYet"), harness).toBe(harness !== "cursor");
      // notRunInWorkflow needs a guard heartbeat before each engine command;
      // only Copilot pins one.
      expect(Object.hasOwn(shipped.hookActivation ?? {}, "notRunInWorkflow"), harness).toBe(copilot);
      // The line for a chat started in a folder inside the project needs the
      // host's own record of where the chat started: Claude Code's and Codex's.
      expect(Object.hasOwn(shipped.hookActivation ?? {}, "startedInsideProject"), harness)
        .toBe(harness === "claude" || harness === "codex");
    }
    expect(ownHostStep.sort()).toEqual(["copilot", "kiro-ide"]);
  });

  // Kiro's CLI-first lines (#3596) lead only outside Kiro IDE (neither its
  // shell marks nor its terminal), for a supported kiro-cli on an absolute
  // PATH entry. The stand-in kiro-cli, which the check runs for its version
  // and which leaves a mark when it runs, is a .cmd on Windows (the issue's
  // platform) and a shell script elsewhere.
  test(
    "Kiro CLI's words lead only outside Kiro IDE, for a supported kiro-cli on an absolute PATH entry",
    () => {
      const kiroIdeMarks = ["TERM_PROGRAM=kiro", "VSCODE_IPC_HOOK", "VSCODE_PID"];
      const windows = process.platform === "win32";
      const cli = (version: string) => {
        const bin = temp("aidlc-t299-kiro-cli-");
        const ran = join(bin, "ran");
        writeFileSync(
          join(bin, windows ? "kiro-cli.cmd" : "kiro-cli"),
          windows
            ? `@echo off\r\ntype nul > "${ran}"\r\necho ${version}\r\n`
            : `#!/bin/sh\n: > "${ran}"\nprintf '%s\\n' ${JSON.stringify(version)}\n`,
          { mode: 0o755 },
        );
        return bin;
      };
      const leads = (env: NodeJS.ProcessEnv) => harnessCliLeads("kiro-ide", kiroIdeMarks, env);
      const current = cli("kiro-cli 3.1.0");
      expect(leads({ PATH: current })).toBe(true);
      expect(existsSync(join(current, "ran"))).toBe(true);
      // Kiro CLI in VS Code's terminal: VS Code's own TERM_PROGRAM rules Kiro IDE out.
      expect(leads({ PATH: current, TERM_PROGRAM: "vscode", VSCODE_PID: "1" })).toBe(true);
      const inIde = cli("kiro-cli 3.1.0");
      for (const env of [
        { PATH: inIde, TERM_PROGRAM: "kiro" },
        { PATH: inIde, VSCODE_PID: "1" },
        // A shell started in Kiro IDE's terminal that keeps its askpass helper.
        { PATH: inIde, TERM_PROGRAM: "tmux", VSCODE_GIT_ASKPASS_NODE: "/opt/Kiro/kiro" },
      ]) {
        expect(leads(env), JSON.stringify(env)).toBe(false);
      }
      // Inside Kiro IDE the CLI is never run.
      expect(existsSync(join(inIde, "ran"))).toBe(false);
      // Below the Kiro row's 2.24.1 floor `kiro-cli --v3` is not there to start.
      expect(leads({ PATH: cli("kiro-cli 2.10.0") })).toBe(false);
      expect(leads({ PATH: temp("aidlc-t299-no-kiro-cli-") })).toBe(false);
      // A temp folder on another drive than the checkout has no relative path.
      const relativeOnly = cli("kiro-cli 3.1.0");
      const relativePath = relative(process.cwd(), relativeOnly);
      if (!isAbsolute(relativePath)) {
        expect(leads({ PATH: relativePath })).toBe(false);
        expect(existsSync(join(relativeOnly, "ran"))).toBe(false);
      }
      // A harness with no CLI of this kind never leads with one.
      expect(harnessCliLeads("cursor", kiroIdeMarks, { PATH: current })).toBe(false);
    },
  );

  test("an editor's terminal is recognized from its editor markers, not KIRO_* variables", () => {
    // Kiro IDE's terminal sets TERM_PROGRAM=kiro; its askpass helper is Kiro.exe.
    for (const env of [
      { TERM_PROGRAM: "kiro" },
      { TERM_PROGRAM: "Kiro" },
      { VSCODE_GIT_ASKPASS_NODE: "D:\\Apps\\Kiro\\Kiro.exe" },
    ]) {
      expect(launchedFromEditorTerminal("kiro", env), JSON.stringify(env)).toBe(true);
    }
    for (const env of [
      {},
      {
        TERM_PROGRAM: "vscode",
        VSCODE_GIT_ASKPASS_NODE: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      },
      {
        TERM_PROGRAM: "vscode",
        VSCODE_GIT_ASKPASS_NODE: "D:\\Apps\\cursor\\Cursor.exe",
      },
      { TERM_PROGRAM: "iTerm.app" },
      { TERM_PROGRAM: "kirobuild" },
      { KIRO_API_KEY: "set" },
      { VSCODE_GIT_ASKPASS_NODE: "D:\\Apps\\Kiro\\Code.exe" },
      { VSCODE_GIT_ASKPASS_MAIN: "D:\\Apps\\Kiro\\resources\\app\\extensions\\git\\dist\\askpass-main.js" },
    ]) {
      expect(launchedFromEditorTerminal("kiro", env), JSON.stringify(env)).toBe(false);
    }
    // The name is the harness's own: another editor matches only itself.
    expect(launchedFromEditorTerminal("cursor", { TERM_PROGRAM: "kiro" })).toBe(false);
  });

  test("a failed setup step reads as a sentence with the fix as a command", () => {
    const rerun = "aidlc config";
    expect(firstRunFailureLines(JSON.stringify({
      schemaVersion: 1,
      ok: false,
      code: "transaction-failed",
      status: 1,
      message: "aidlc.settings.json: transaction source changed while staging",
      remediation: "aidlc config --from <valid-release-data>",
    }), rerun)).toEqual([
      "Setup stopped: another AIDLC process was writing at the same time.",
      "fix: run `aidlc config` again",
    ]);
    expect(firstRunFailureLines(JSON.stringify({
      message: "the release data could not be read",
      remediation: "aidlc config --from <valid-release-data>",
    }), rerun)).toEqual([
      "Setup stopped: the release data could not be read.",
      "fix: run `aidlc config` again",
    ]);
    expect(firstRunFailureLines(JSON.stringify({
      message: "the project is not writable.",
      remediation: "make the project folder writable",
    }), rerun)).toEqual([
      "Setup stopped: the project is not writable.",
      "fix: make the project folder writable",
    ]);
    expect(firstRunFailureLines('{"error":"no release data for kiro-ide"}\n', rerun)).toEqual([
      "Setup stopped: no release data for kiro-ide.",
    ]);
    expect(firstRunFailureLines("plain failure", rerun)).toEqual([
      "Setup stopped: plain failure.",
    ]);
  });
});
