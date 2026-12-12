#!/usr/bin/env bun
// scripts/build-binaries.ts - release artifact builder for the single AIDLC CLI.
//
// This stays separate from scripts/package.ts. package.ts is the deterministic
// source projection and determinism guard for dist/<harness>/; this script is the
// release-oriented executable build that compiles the generated Claude
// dispatcher and then smoke-gates each artifact. The binary entry is the
// dist-release/ Claude dispatcher on purpose: release artifacts must embed the
// native-invocation projection, not the Bun copy channel or core/. This script
// regenerates both projection roots and then enforces
// `bun scripts/package.ts --check` before compiling.
//
// Never enable Bun bytecode. BYTECODE-1: Bun can exit 0, emit an artifact, and still
// produce a binary that crashes before the dispatcher runs on this codebase.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseBuildVersion, VERSION_ID_PATTERN } from "../core/tools/aidlc-channel.ts";
import { targetTriple } from "../core/tools/aidlc-install-paths.ts";
import { hooksHealthDir } from "../core/tools/aidlc-lib.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS, LONG_SUBPROCESS_TIMEOUT_MS } from "../core/tools/aidlc-runtime-budget.ts";

// The version every built artifact must report: the source version, or the
// preview id a release build stamps through AIDLC_BUILD_VERSION.
const AIDLC_VERSION = releaseBuildVersion();

type TargetConfig = {
  name: string;
  bunTarget: string | null;
  artifact: string;
  fileNeedle?: string;
};

type CommandResult = {
  command: string[];
  cwd: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: string;
};

type GateResult = {
  name: string;
  ok: boolean;
  kind: "command" | "inspection";
  command?: string[];
  cwd?: string;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  error?: string;
  expected?: string | number;
  actual?: string | number;
  detail?: string;
};

type TargetResult = {
  name: string;
  bunTarget: string | null;
  artifact: string;
  requestedArtifact: string;
  artifactNote?: string;
  seconds: number;
  bytes: number;
  build: CommandResult;
  gates: GateResult[];
  verification: {
    status: "VERIFIED" | "UNVERIFIED";
    mode: "full-runtime" | "inspection-only";
    hostTarget: string;
    detail: string;
  };
};

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENTRY = join(
  REPO_ROOT,
  "dist-release",
  "claude",
  ".claude",
  "tools",
  "aidlc.ts",
);
const DEFAULT_OUT_DIR = join(REPO_ROOT, "build", "binaries");
const RUNTIME_ASSET_ROOT = join(REPO_ROOT, "dist-release", "claude", ".claude");
function runtimeDistributions(): string[] {
  return readdirSync(join(REPO_ROOT, "dist-release"), {
    withFileTypes: true,
  }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}
const MIN_CROSS_BYTES = 10 * 1024 * 1024;
const DEV_SPAWN_MARKER = "/* dev-mode bun spawn */";

function repoResolve(value: string): string {
  return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

// Test-only seams. AIDLC_BUILD_ENTRY lets the unit test compile a fake
// dispatcher to prove the smoke gate can fail. AIDLC_BUILD_OUT_DIR keeps that
// failure proof out of the real release staging directory.
const ENTRY = repoResolve(process.env.AIDLC_BUILD_ENTRY ?? DEFAULT_ENTRY);
const OUT_DIR = repoResolve(process.env.AIDLC_BUILD_OUT_DIR ?? DEFAULT_OUT_DIR);

function targetConfigs(outDir: string): TargetConfig[] {
  return [
    { name: "native", bunTarget: null, artifact: join(outDir, "native", "aidlc") },
    { name: "darwin-x64", bunTarget: "bun-darwin-x64", artifact: join(outDir, "darwin-x64", "aidlc"), fileNeedle: "Mach-O" },
    { name: "darwin-arm64", bunTarget: "bun-darwin-arm64", artifact: join(outDir, "darwin-arm64", "aidlc"), fileNeedle: "Mach-O" },
    { name: "linux-x64", bunTarget: "bun-linux-x64", artifact: join(outDir, "linux-x64", "aidlc"), fileNeedle: "ELF" },
    { name: "linux-arm64", bunTarget: "bun-linux-arm64", artifact: join(outDir, "linux-arm64", "aidlc"), fileNeedle: "ELF" },
    { name: "linux-x64-musl", bunTarget: "bun-linux-x64-musl", artifact: join(outDir, "linux-x64-musl", "aidlc"), fileNeedle: "ELF" },
    { name: "linux-arm64-musl", bunTarget: "bun-linux-arm64-musl", artifact: join(outDir, "linux-arm64-musl", "aidlc"), fileNeedle: "ELF" },
    { name: "linux-x64-baseline", bunTarget: "bun-linux-x64-baseline", artifact: join(outDir, "linux-x64-baseline", "aidlc"), fileNeedle: "ELF" },
    { name: "windows-x64", bunTarget: "bun-windows-x64", artifact: join(outDir, "windows-x64", "aidlc"), fileNeedle: "PE32+" },
  ];
}

function usage(): string {
  return [
    "Usage: bun scripts/build-binaries.ts [--all-targets | --target <bun-target>]",
    "",
    "Default builds the native artifact only.",
    "--all-targets builds native plus the release cross-target matrix.",
    "--target builds exactly one target, for example bun-linux-x64 or native.",
  ].join("\n");
}

function failUsage(message: string): never {
  console.error(`${message}\n\n${usage()}`);
  process.exit(2);
}

function selectedTargets(argv: string[]): TargetConfig[] {
  let allTargets = false;
  let singleTarget: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--all-targets") {
      allTargets = true;
      continue;
    }
    if (arg === "--target") {
      const value = argv[++i];
      if (!value) failUsage("--target requires a bun target value");
      singleTarget = value;
      continue;
    }
    failUsage(`unknown argument: ${arg}`);
  }
  if (allTargets && singleTarget) failUsage("use either --all-targets or --target, not both");

  const targets = targetConfigs(OUT_DIR);
  if (!allTargets && !singleTarget) return [targets[0]];
  if (allTargets) return targets;

  const found = targets.find((target) => target.name === singleTarget || target.bunTarget === singleTarget);
  if (!found) failUsage(`unknown target: ${singleTarget}`);
  return [found];
}

function asString(value: string | Buffer | undefined): string {
  if (typeof value === "string") return value;
  if (value) return value.toString("utf-8");
  return "";
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): CommandResult {
  const cwd = options.cwd ?? REPO_ROOT;
  const proc = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    env: options.env ?? process.env,
    input: options.input,
    timeout: options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  return {
    command: [command, ...args],
    cwd,
    status: proc.status,
    signal: proc.signal,
    stdout: asString(proc.stdout),
    stderr: asString(proc.stderr),
    error: proc.error?.message,
  };
}

function commandGate(
  name: string,
  result: CommandResult,
  ok: boolean,
  fields: Partial<GateResult> = {},
): GateResult {
  return {
    name,
    ok,
    kind: "command",
    command: result.command,
    cwd: result.cwd,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
    ...fields,
  };
}

function actualArtifactFor(requested: string): { artifact: string; note?: string } | null {
  if (existsSync(requested)) return { artifact: requested };
  const windowsExe = `${requested}.exe`;
  if (existsSync(windowsExe)) {
    return {
      artifact: windowsExe,
      note: "Bun appended .exe to the requested Windows outfile.",
    };
  }
  return null;
}

function removeStaleArtifacts(target: TargetConfig): void {
  rmSync(dirname(target.artifact), { recursive: true, force: true });
  mkdirSync(dirname(target.artifact), { recursive: true });
}

function formatSeconds(ms: number): number {
  return Math.round((ms / 1000) * 1000) / 1000;
}

const VERSION_LINE = new RegExp(
  `^aidlc\\s+(${VERSION_ID_PATTERN})(?:\\s+\\(runtime\\s+${VERSION_ID_PATTERN}\\))?$`,
);

function stampedVersion(stdout: string): string {
  const trimmed = stdout.trim();
  return VERSION_LINE.exec(trimmed)?.[1] ?? trimmed;
}

let standaloneGateProject: string | null = null;

function standaloneGateCwd(): string {
  if (standaloneGateProject) return standaloneGateProject;
  standaloneGateProject = mkdtempSync(join(tmpdir(), "aidlc-binary-standalone-"));
  writeFileSync(join(standaloneGateProject, "package.json"), "{}\n");
  return standaloneGateProject;
}

function versionGate(artifact: string): GateResult {
  const result = run(artifact, ["version"], { cwd: standaloneGateCwd(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  const actual = stampedVersion(result.stdout);
  return commandGate(
    "version",
    result,
    result.status === 0 && !result.error && actual === AIDLC_VERSION,
    {
      expected: AIDLC_VERSION,
      actual,
      detail: "runs from an isolated temporary project and checks the stamped AIDLC version",
    },
  );
}

function helpGate(artifact: string): GateResult {
  const result = run(artifact, ["help"], { cwd: standaloneGateCwd(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  const firstLine = result.stdout.split(/\r?\n/)[0] ?? "";
  return commandGate(
    "help",
    result,
    result.status === 0 && !result.error && firstLine.toLowerCase().includes("aidlc"),
    {
      expected: "first stdout line contains aidlc",
      actual: firstLine,
      detail: "runs from an isolated temporary project and checks that help reached the dispatcher",
    },
  );
}

function pathlessEnv(projectDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: "",
    AIDLC_HARNESS_DIR: ".claude",
  };
  delete env.AIDLC_PROJECT_DIR;
  delete env.CLAUDE_PROJECT_DIR;
  if (projectDir) {
    env.AIDLC_PROJECT_DIR = projectDir;
    env.CLAUDE_PROJECT_DIR = projectDir;
  }
  return env;
}

// A person's first chat message reaches the human-turn hook, which leaves a
// heartbeat before any workflow exists; with none, `next` stops with the
// hooks-off step. A gate that drives `next` the way a chat does starts with it.
function chatStarted(project: string): void {
  const dir = hooksHealthDir(project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "record-human-turn.last"), new Date().toISOString());
}

function installedProject(prefix: string): string {
  const project = mkdtempSync(join(tmpdir(), prefix));
  cpSync(join(REPO_ROOT, "dist-release", "claude"), project, { recursive: true });
  return project;
}

function runtimeCrash(output: string): boolean {
  return /unknown command|Cannot find module|\/\$bunfs\/|Executable not found/.test(output);
}

function sensorListGate(artifact: string): GateResult {
  const result = run(artifact, ["engine", "sensor", "list"], {
    cwd: standaloneGateCwd(),
    env: pathlessEnv(),
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  const ids = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split("\t")[0])
    .filter(Boolean);
  const expected = [
    "claim-sources",
    "linter",
    "required-sections",
    "type-check",
    "upstream-coverage",
  ];
  return commandGate(
    "sensor-list",
    result,
    result.status === 0 &&
      expected.every((id) => ids.includes(id)) &&
      !runtimeCrash(`${result.stdout}\n${result.stderr}`),
    { expected: expected.join(","), actual: ids.join(",") },
  );
}

function graphCompileGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-graph-");
  try {
    const result = run(
      artifact,
      ["engine", "graph", "compile", "--check", "--project-dir", project],
      { cwd: project, env: pathlessEnv(project), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    return commandGate(
      "graph-compile-check",
      result,
      result.status === 0 && !runtimeCrash(`${result.stdout}\n${result.stderr}`),
      { expected: "compiled graph and scope grid in sync", actual: result.stderr.trim() || "in sync" },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function packagedRuntimeImmutableGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-no-harness-"));
  const dataDir = join(
    dirname(artifact),
    "runtime",
    "claude",
    ".claude",
    "tools",
    "data",
  );
  const paths = [
    join(dataDir, "harness.json"),
    join(dataDir, "stage-graph.json"),
    join(dataDir, "scope-grid.json"),
  ];
  const before = paths.map((path) => readFileSync(path, "utf-8"));
  try {
    const plugin = run(
      artifact,
      ["engine", "plugin", "select", "aidlc", "--project-dir", project],
      { cwd: project, env: pathlessEnv(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const graph = run(
      artifact,
      ["engine", "graph", "compile", "--project-dir", project],
      { cwd: project, env: pathlessEnv(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const unchanged = paths.every(
      (path, index) => readFileSync(path, "utf-8") === before[index],
    );
    const projectHarnessAbsent = !existsSync(join(project, ".claude"));
    const output = `${plugin.stdout}\n${plugin.stderr}\n${graph.stdout}\n${graph.stderr}`;
    return commandGate(
      "packaged-runtime-immutable",
      plugin,
      plugin.status !== 0 &&
        graph.status !== 0 &&
        unchanged &&
        projectHarnessAbsent &&
        output.includes("requires an installed project harness"),
      {
        expected: "mutable commands reject an uninstalled project without changing packaged assets",
        actual:
          `pluginStatus=${plugin.status}; graphStatus=${graph.status}; ` +
          `unchanged=${unchanged}; projectHarnessAbsent=${projectHarnessAbsent}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function validateOutputsGate(artifact: string): GateResult {
  const result = run(artifact, ["engine", "validate", "outputs", "inception"], {
    cwd: standaloneGateCwd(),
    env: pathlessEnv(),
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  let pass = false;
  let stageCount = 0;
  try {
    const parsed = JSON.parse(result.stdout) as { pass?: boolean; stages?: unknown[] };
    pass = parsed.pass === true;
    stageCount = parsed.stages?.length ?? 0;
  } catch {
    pass = false;
  }
  return commandGate(
    "validate-outputs",
    result,
    result.status === 0 && pass && stageCount > 0,
    { expected: "inception stage files validate", actual: `${stageCount} stages; pass=${pass}` },
  );
}

function generatedSurfaceGate(
  artifact: string,
  name: string,
  args: string[],
  expectedText?: string,
): GateResult {
  const result = run(artifact, args, {
    cwd: standaloneGateCwd(),
    env: pathlessEnv(),
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  return commandGate(
    name,
    result,
    result.status === 0 &&
      (!expectedText || output.includes(expectedText)) &&
      !runtimeCrash(output),
    { expected: expectedText ?? "exit 0", actual: output.trim() || "exit 0" },
  );
}

function harnessRuntimeGate(
  artifact: string,
  distribution: string,
  harnessDir: string,
): GateResult {
  const env = {
    ...pathlessEnv(),
    AIDLC_HARNESS_DIR: harnessDir,
    AIDLC_HARNESS_NAME: distribution,
  };
  const sensors = run(artifact, ["engine", "sensor", "list"], {
    cwd: standaloneGateCwd(),
    env,
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  const runners = run(artifact, ["engine", "gen", "runners", "--check"], {
    cwd: standaloneGateCwd(),
    env,
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  const output = `${sensors.stdout}\n${sensors.stderr}\n${runners.stdout}\n${runners.stderr}`;
  return commandGate(
    `runtime-${distribution}`,
    sensors,
    sensors.status === 0 &&
      sensors.stdout.includes("required-sections") &&
      runners.status === 0 &&
      runners.stdout.includes("30 runners") &&
      !runtimeCrash(output),
    {
      expected: `${distribution} packaged sensors and generated runners resolve`,
      actual: output.trim(),
      detail: `runnerStatus=${runners.status}`,
    },
  );
}

function harnessProbeGate(
  artifact: string,
  distribution: string,
  expectedText: string,
): GateResult {
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-probe-${distribution}-`));
  try {
    cpSync(join(REPO_ROOT, "dist-release", distribution), project, { recursive: true });
    const env = pathlessEnv(project);
    delete env.AIDLC_HARNESS_DIR;
    delete env.AIDLC_HARNESS_NAME;
    delete env.AIDLC_PROJECT_DIR;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.AIDLC_RUNTIME_HARNESS_ROOT;
    delete env.AIDLC_RUNTIME_ROOT;
    const result = run(
      artifact,
      ["doctor", "--verbose", "--project-dir", project],
      { cwd: project, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      `harness-probe-${distribution}`,
      result,
      (result.status === 0 || result.status === 1) &&
        result.stdout.includes(expectedText) &&
        !runtimeCrash(output),
      {
        expected:
          `unset harness/project/runtime overrides select the ${distribution} doctor checks`,
        actual: output.trim(),
        detail:
          `${distribution}-only install; --project-dir is the sole routing input`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function compiledKiroNewWorkRoutingGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-kiro-routing-"));
  try {
    cpSync(join(REPO_ROOT, "dist", "kiro"), project, { recursive: true });
    chatStarted(project);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "" };
    delete env.AIDLC_HARNESS_DIR;
    delete env.AIDLC_HARNESS_NAME;
    delete env.AIDLC_PROJECT_DIR;
    delete env.CLAUDE_PROJECT_DIR;
    const create = (scope: string, label: string) =>
      run(
        artifact,
        [
          "engine",
          "intent",
          "create",
          "--scope",
          scope,
          "--label",
          label,
          "--project-dir",
          project,
        ],
        { cwd: project, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
      );
    const first = create("feature", "fixture");
    const second = create("poc", "second fixture");
    rmSync(
      join(
        project,
        "aidlc",
        "spaces",
        "default",
        "intents",
        "active-intent",
      ),
      { force: true },
    );
    const routed = run(
      artifact,
      [
        // This engine's own option rides ahead of the person's words, where
        // every caller puts it: after their words it is a word of a request.
        "next",
        "--project-dir",
        project,
        "poc",
        "Create a tiny TypeScript command-line program that prints Hello World.",
      ],
      { cwd: project, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    let kind = "";
    let askType = "";
    let selectors = 0;
    try {
      const directive = JSON.parse(routed.stdout) as {
        kind?: string;
        ask_type?: string;
        available_intents?: string[];
      };
      kind = directive.kind ?? "";
      askType = directive.ask_type ?? "";
      selectors = directive.available_intents?.length ?? 0;
    } catch {
      /* reported below */
    }
    const output = [
      first.stdout,
      first.stderr,
      second.stdout,
      second.stderr,
      routed.stdout,
      routed.stderr,
    ].join("\n");
    return commandGate(
      "compiled-kiro-new-work-routing",
      routed,
      first.status === 0 &&
        second.status === 0 &&
        routed.status === 0 &&
        kind === "ask" &&
        askType === "new-work-routing" &&
        selectors === 2 &&
        !runtimeCrash(output),
      {
        expected: "compiled Kiro next emits typed routing with two record selectors",
        actual:
          `${kind || "<no-kind>"}:${askType || "<no-ask-type>"} selectors=${selectors}`,
        detail: `createStatuses=${first.status},${second.status}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function pluginSelectGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-select-");
  try {
    const result = run(
      artifact,
      ["engine", "plugin", "select", "aidlc", "--project-dir", project],
      { cwd: project, env: pathlessEnv(project), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    let selected = "";
    try {
      const harness = JSON.parse(
        readFileSync(join(project, ".claude", "tools", "data", "harness.json"), "utf-8"),
      ) as { plugins?: string[] };
      selected = harness.plugins?.join(",") ?? "";
    } catch {
      selected = "";
    }
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "plugin-select",
      result,
      result.status === 0 &&
        selected === "aidlc" &&
        result.stdout.includes("Enabled plugins: aidlc") &&
        !runtimeCrash(output),
      { expected: "selection regeneration succeeds with aidlc enabled", actual: selected || output.trim() },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function conductorPersonaGate(artifact: string): GateResult {
  const rulesDir = join(
    dirname(artifact),
    "runtime",
    "claude",
    "aidlc",
    "spaces",
    "default",
    "memory",
  );
  chatStarted(standaloneGateCwd());
  const options = {
    cwd: standaloneGateCwd(),
    env: { ...pathlessEnv(), AIDLC_RULES_DIR: rulesDir },
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  };
  let result = run(
    artifact,
    ["engine", "orchestrate", "next", "--single", "--stage", "requirements-analysis"],
    options,
  );
  let kind = "";
  let personaBytes = 0;
  let inlineContextCount = 0;
  for (let attempts = 0; attempts < 100; attempts++) {
    try {
      const parsed = JSON.parse(result.stdout) as {
        kind?: string;
        receipt?: string;
        conductor_persona?: string;
        inline_context_paths?: string[];
      };
      kind = parsed.kind ?? "";
      if (kind === "load-steering" && parsed.receipt) {
        result = run(artifact, ["engine", "orchestrate", "continue", parsed.receipt], options);
        continue;
      }
      personaBytes = parsed.conductor_persona?.length ?? 0;
      inlineContextCount = Array.isArray(parsed.inline_context_paths)
        ? parsed.inline_context_paths.length
        : 0;
    } catch {
      kind = "";
    }
    break;
  }
  // requirements-analysis is mode:inline with a lead agent, so its directive
  // must carry a non-empty inline context roster. An empty roster from the
  // binary means the asset resolution regressed to a bundle-internal path
  // (the legit-empty case is dispatched topologies, never this stage).
  return commandGate(
    "conductor-persona",
    result,
    result.status === 0 && kind === "run-stage" && personaBytes > 100 &&
      inlineContextCount > 0,
    {
      expected: "run-stage with conductor_persona and inline_context_paths",
      actual: `${kind}; personaBytes=${personaBytes}; inlineContextPaths=${inlineContextCount}`,
    },
  );
}

function workspaceFlagsGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-workspace-"));
  try {
    mkdirSync(join(project, ".git"));
    const interleaved = run(
      artifact,
      ["engine", "space", "--project-dir", project, "create", "teamB"],
      { cwd: project, env: pathlessEnv(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const legacy = run(
      artifact,
      ["--project-dir", project, "space-create", "teamC"],
      { cwd: project, env: pathlessEnv(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const output = `${interleaved.stdout}\n${interleaved.stderr}\n${legacy.stdout}\n${legacy.stderr}`;
    return commandGate(
      "workspace-global-flags",
      interleaved,
      interleaved.status === 0 &&
        legacy.status === 2 &&
        existsSync(join(project, "aidlc", "spaces", "teamb")) &&
        !existsSync(join(project, "aidlc", "spaces", "teamc")) &&
        !runtimeCrash(`${interleaved.stdout}\n${interleaved.stderr}`),
      {
        expected: "engine space accepts interleaved --project-dir and legacy space-create is rejected",
        actual: output.trim(),
        detail: `legacyStatus=${legacy.status}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function textFilesUnder(root: string): string {
  if (!existsSync(root)) return "";
  let out = "";
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out += textFilesUnder(path);
    else {
      try {
        out += readFileSync(path, "utf-8");
      } catch {
        // Ignore project files that cannot be read.
      }
    }
  }
  return out;
}

function sensorFireGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-sensor-");
  try {
    const createResult = run(
      artifact,
      ["engine", "intent", "create", "--scope", "poc", "--label", "sensor-gate", "--project-dir", project],
      { cwd: project, env: pathlessEnv(project), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const outputPath = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      "sensor-output.md",
    );
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, "# Output\n\n## First\nBody\n\n## Second\nBody\n", "utf-8");
    const result = run(
      artifact,
      [
        "engine",
        "sensor",
        "fire",
        "required-sections",
        "--stage",
        "requirements-analysis",
        "--output-path",
        outputPath,
        "--project-dir",
        project,
      ],
      { cwd: project, env: pathlessEnv(project), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const audit = textFilesUnder(join(project, "aidlc", "spaces"));
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "run-sensors",
      result,
      createResult.status === 0 &&
        result.status === 0 &&
        /SENSOR_(PASSED|FAILED)/.test(audit) &&
        !audit.includes("script-error") &&
        !runtimeCrash(output),
      {
        expected: "bundled required-sections script emits a real terminal sensor event",
        actual: /SENSOR_(PASSED|FAILED)/.test(audit) ? "terminal event emitted" : output.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function initializeGitProject(project: string): { git: string; branch: string } {
  const git = Bun.which("git");
  if (!git) throw new Error("git executable not found");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "binary-gate@example.com"],
    ["config", "user.name", "Binary Gate"],
    ["add", "."],
    ["commit", "-qm", "initial"],
  ]) {
    const result = run(git, args, { cwd: project, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
  }
  return { git, branch: "main" };
}

function boltReentryGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-bolt-");
  try {
    const { git, branch } = initializeGitProject(project);
    const invocationCwd = dirname(project);
    const projectArg = relative(invocationCwd, project);
    const env = { ...pathlessEnv(), PATH: dirname(git) };
    const createResult = run(
      artifact,
      ["engine", "intent", "create", "--scope", "poc", "--label", "bolt-gate", "--project-dir", projectArg],
      { cwd: invocationCwd, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const worktree = run(
      artifact,
      ["engine", "worktree", "create", "--slug", "binary-bolt", "--base", branch, "--project-dir", projectArg],
      { cwd: invocationCwd, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const result = run(
      artifact,
      [
        "engine",
        "bolt",
        "start",
        "--name",
        "binary-bolt",
        "--batch",
        "1",
        "--worktree",
        "--slug",
        "binary-bolt",
        "--project-dir",
        projectArg,
      ],
      { cwd: invocationCwd, env: pathlessEnv(), timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "bolt-reentry",
      result,
      createResult.status === 0 &&
        worktree.status === 0 &&
        result.status === 0 &&
        result.stdout.includes("RUNTIME_GRAPH_FORKED") &&
        !runtimeCrash(output),
      { expected: "Bolt forks state, audit, and runtime graph without PATH bun", actual: output.trim() },
    );
  } catch (error) {
    return {
      name: "bolt-reentry",
      ok: false,
      kind: "inspection",
      expected: "successful Bolt compiled self-reentry",
      actual: String(error),
    };
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function swarmReentryGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-swarm-");
  try {
    const { git, branch } = initializeGitProject(project);
    const invocationCwd = dirname(project);
    const projectArg = relative(invocationCwd, project);
    const env = { ...pathlessEnv(), PATH: dirname(git) };
    const createResult = run(
      artifact,
      ["engine", "intent", "create", "--scope", "poc", "--label", "swarm-gate", "--project-dir", projectArg],
      { cwd: invocationCwd, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    // `swarm prepare` now accepts authority only for Units in the current DAG.
    // Seed the minimal one-unit DAG in this binary self-reentry fixture rather
    // than relying on an arbitrary --units slug to create review authority.
    const intentsRoot = join(project, "aidlc", "spaces", "default", "intents");
    const cursor = ["active-intent", ".active-intent"]
      .map((name) => join(intentsRoot, name))
      .find((path) => existsSync(path));
    if (!cursor) throw new Error(`swarm reentry intent cursor missing under ${intentsRoot}`);
    const activeIntent = readFileSync(cursor, "utf-8").trim();
    const dagDir = join(intentsRoot, activeIntent, "inception", "units-generation");
    mkdirSync(dagDir, { recursive: true });
    writeFileSync(
      join(dagDir, "unit-of-work-dependency.md"),
      "```yaml\nunits:\n  - name: swarm-unit\n    depends_on: []\n```\n",
      "utf-8",
    );
    const result = run(
      artifact,
      [
        "engine",
        "swarm",
        "prepare",
        "--batch",
        "1",
        "--units",
        "swarm-unit",
        "--base",
        branch,
        "--project-dir",
        projectArg,
      ],
      { cwd: invocationCwd, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    let prepared = false;
    try {
      const parsed = JSON.parse(result.stdout) as { units?: Array<{ ok?: boolean }> };
      prepared = parsed.units?.[0]?.ok === true;
    } catch {
      prepared = false;
    }
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "swarm-reentry",
      result,
      createResult.status === 0 && result.status === 0 && prepared && !runtimeCrash(output),
      { expected: "Swarm prepare composes worktree and Bolt through the binary", actual: output.trim() },
    );
  } catch (error) {
    return {
      name: "swarm-reentry",
      ok: false,
      kind: "inspection",
      expected: "successful Swarm compiled self-reentry",
      actual: String(error),
    };
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function delegatePluginSyncGate(artifact: string): GateResult {
  const fixture = mkdtempSync(join(tmpdir(), "aidlc-binary-plugin-empty-"));
  try {
    const registry = join(fixture, "installed_plugins.json");
    const settings = join(fixture, "settings.json");
    // Plugin sync runs only in an AI-DLC project; a spaces folder is the least that makes one.
    const project = join(fixture, "project");
    mkdirSync(join(project, "aidlc", "spaces"), { recursive: true });
    writeFileSync(registry, '{"version":2,"plugins":{}}\n');
    writeFileSync(settings, '{"enabledPlugins":{}}\n');
    const result = run(artifact, ["engine", "plugin", "sync"], {
      cwd: project,
      env: {
        ...process.env,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_CLAUDE_PLUGIN_REGISTRY: registry,
        AIDLC_CLAUDE_SETTINGS: settings,
      },
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const moduleError = /Cannot find module|\/\$bunfs\//.test(output);
    const actual = result.stdout.trim();
    return commandGate(
      "delegate-plugin-sync",
      result,
      !result.error &&
        result.status === 0 &&
        actual === "plugin sync complete: 0 plugin(s)" &&
        !moduleError,
      {
        expected: "plugin sync complete: 0 plugin(s)",
        actual: actual || result.stderr.trim(),
        detail: "runs a real plugin delegate from the compiled artifact",
      },
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

// A plugin author on the native install validates and builds with the compiled
// aidlc alone, from the plugin's own folder outside any project, so the bundled
// compose template and core names come from the runtime staged beside the
// artifact. The runtime-root variables would point it at a developer's tree.
function pluginAuthoringGate(artifact: string): GateResult {
  const root = mkdtempSync(join(tmpdir(), "aidlc-binary-plugin-authoring-"));
  const pluginRoot = join(root, "test-pro");
  try {
    cpSync(join(REPO_ROOT, "plugins", "test-pro"), pluginRoot, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of [
      "AIDLC_RUNTIME_ROOT", "AIDLC_RUNTIME_HARNESS_ROOT", "AIDLC_HARNESS_DIR", "AIDLC_HARNESS_NAME",
      "AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR",
    ]) delete env[name];
    const steps = [
      { args: ["plugin", "validate"], done: "Plugin validation: VALID" },
      ...runtimeDistributions().map((harness) => ({
        args: ["plugin", "build", harness, join(root, "out", harness)],
        done: "Plugin build: COMPLETE",
      })),
    ];
    let last: CommandResult | null = null;
    for (const step of steps) {
      last = run(artifact, step.args, { cwd: pluginRoot, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS });
      const output = `${last.stdout}\n${last.stderr}`;
      if (last.error || last.status !== 0 || !output.includes(step.done) || /\/\$bunfs\//.test(output)) {
        return commandGate("plugin-authoring", last, false, {
          expected: step.done,
          actual: output.split(/\r?\n/).find((line) => /ERROR|FAILED|\$bunfs/.test(line)) ?? output.trim(),
          detail: `aidlc ${step.args.join(" ")} from a plugin folder outside any project`,
        });
      }
    }
    return commandGate("plugin-authoring", last!, true, {
      expected: "validate VALID, build COMPLETE for every harness",
      actual: "validate VALID, build COMPLETE for every harness",
      detail: `validated and built test-pro for ${runtimeDistributions().join(", ")}`,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function realPluginSyncGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-plugin-"));
  const pluginRoot = join(REPO_ROOT, "dist", "plugins", "test-pro", "claude");
  try {
    cpSync(RUNTIME_ASSET_ROOT, join(project, ".claude"), { recursive: true });
    cpSync(join(REPO_ROOT, "dist-release", "claude", "aidlc"), join(project, "aidlc"), {
      recursive: true,
    });
    const result = run(artifact, ["engine", "plugin", "sync", "--project-dir", project], {
      cwd: project,
      env: {
        ...process.env,
        PATH: "",
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_PLUGIN_ROOT: pluginRoot,
        CLAUDE_PROJECT_DIR: project,
      },
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const composedStage = join(
      project,
      ".claude",
      "aidlc-common",
      "stages",
      "construction",
      "test-pro-integration.md",
    );
    const graphPath = join(project, ".claude", "tools", "data", "stage-graph.json");
    const composeDrops = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "plugin-compose-test-pro.drops",
    );
    let graphContainsPlugin = false;
    try {
      const graph = JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{ slug?: string }>;
      graphContainsPlugin = graph.some((stage) => stage.slug === "test-pro-integration");
    } catch {
      graphContainsPlugin = false;
    }
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "real-plugin-sync",
      result,
      result.status === 0 &&
        // test-pro ships rules, so sync says once where they went.
        result.stdout.trim().split("\n")[0] === "plugin sync complete: 1 plugin(s)" &&
        readFileSync(join(project, "aidlc", "spaces", "default", "memory", "team.md"), "utf-8")
          .includes("## Rules from the test-pro plugin") &&
        existsSync(composedStage) &&
        graphContainsPlugin &&
        !existsSync(composeDrops) &&
        !/unknown command|Cannot find module|\/\$bunfs\//.test(output),
      {
        expected:
          "real plugin compose and generated-region refresh succeed without PATH bun or drops",
        actual: existsSync(composedStage) && graphContainsPlugin && !existsSync(composeDrops)
          ? result.stdout.trim()
          : result.stderr.trim() || `graph=${graphContainsPlugin}; drops=${existsSync(composeDrops)}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function pathlessOrchestrateGate(
  artifact: string,
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  expectedKind: string,
  expectedText: string,
  forbiddenText = "",
): GateResult {
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-${name}-`));
  try {
    mkdirSync(join(project, ".git"));
    chatStarted(project);
    const result = run(artifact, [...args, "--project-dir", project], {
      cwd: project,
      env: {
        ...process.env,
        ...env,
        PATH: "",
        CLAUDE_PROJECT_DIR: project,
      },
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    let kind = "";
    let directiveText = "";
    try {
      const directive = JSON.parse(result.stdout) as {
        kind?: string;
        message?: string;
        reason?: string;
      };
      kind = directive.kind ?? "";
      directiveText = directive.message ?? directive.reason ?? "";
    } catch {
      kind = "";
    }
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      name,
      result,
      result.status === 0 &&
        kind === expectedKind &&
        directiveText.includes(expectedText) &&
        (forbiddenText === "" || !directiveText.includes(forbiddenText)) &&
        !/Executable not found|unknown command|Cannot find module|\/\$bunfs\//.test(output),
      {
        expected:
          `${expectedKind} directive containing ${expectedText}` +
          (forbiddenText ? ` and not ${forbiddenText}` : ""),
        actual: kind ? `${kind}: ${directiveText}` : result.stderr.trim() || result.stdout.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// The single-stage boundary gate: `report
// --single` REQUIRES the open STAGE_STARTED boundary that `next --single`
// records, so the gate proves the START half (typed stage work plus the
// synthetic-workflow audit boundary) instead of committing a report cold.
function pathlessSingleAuditGate(artifact: string): GateResult {
  const project = installedProject("aidlc-binary-pathless-single-audit-");
  try {
    const memoryTarget = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "memory",
    );
    mkdirSync(dirname(memoryTarget), { recursive: true });
    cpSync(
      join(
        REPO_ROOT,
        "dist",
        "claude",
        ".claude",
        "tools",
        "data",
        "memory-seed",
      ),
      memoryTarget,
      { recursive: true },
    );
    chatStarted(project);
    const result = run(
      artifact,
      [
        "engine",
        "orchestrate",
        "next",
        "--single",
        "--stage",
        "requirements-analysis",
        "--project-dir",
        project,
      ],
      {
        cwd: project,
        env: pathlessEnv(project),
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      },
    );
    let kind = "";
    let stage = "";
    try {
      const directive = JSON.parse(result.stdout) as {
        kind?: string;
        stage?: string;
      };
      kind = directive.kind ?? "";
      stage = directive.stage ?? "";
    } catch {
      kind = "";
    }
    const auditDir = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      "audit",
    );
    const audit = existsSync(auditDir)
      ? readdirSync(auditDir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => readFileSync(join(auditDir, name), "utf-8"))
        .join("\n")
      : "";
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "pathless-single-audit",
      result,
      result.status === 0 &&
        (kind === "load-steering" || kind === "run-stage") &&
        stage === "requirements-analysis" &&
        audit.includes("**Event**: STAGE_STARTED") &&
        audit.includes("**Workflow**: single-stage:requirements-analysis") &&
        !runtimeCrash(output),
      {
        expected:
          "pathless isolated next emits stage work and records its synthetic STAGE_STARTED boundary",
        actual:
          kind && stage
            ? `${kind}:${stage}; audit=${audit.includes("**Workflow**: single-stage:requirements-analysis")}`
            : result.stderr.trim() || result.stdout.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function hookGate(artifact: string, hook: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-hook-"));
  try {
    mkdirSync(join(project, ".git"));
    const result = run(artifact, ["engine", "hook", hook], {
      cwd: project,
      env: { ...process.env, PATH: "", CLAUDE_PROJECT_DIR: project },
      input: "{}",
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      `${hook}.last`,
    );
    return commandGate(
      `hook-${hook}`,
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: `compiled hook route writes ${hook} heartbeat`,
        actual: existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// A native project also holds hook and adapter copies. The compiled engine must
// run its packaged runtime, never those project files: a project copy that
// writes a canary proves which one ran.
function projectCopyIgnoredGate(
  artifact: string,
  name: string,
  harnessDir: string,
  distribution: string,
  file: string,
  args: string[],
): GateResult {
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-${name}-`));
  try {
    mkdirSync(join(project, ".git"));
    cpSync(join(REPO_ROOT, "dist-release", distribution, harnessDir), join(project, harnessDir), {
      recursive: true,
    });
    const canary = join(project, "project-copy-ran");
    const projectCopy = join(project, harnessDir, "hooks", file);
    const original = readFileSync(projectCopy, "utf-8");
    // Keep a shebang first; the canary must run whenever this copy is loaded.
    const shebang = original.startsWith("#!") ? original.slice(0, original.indexOf("\n") + 1) : "";
    writeFileSync(
      projectCopy,
      `${shebang}import { writeFileSync as markProjectCopy } from "node:fs";\nmarkProjectCopy(${JSON.stringify(canary)}, "ran\\n");\n${original.slice(shebang.length)}`,
    );
    const result = run(artifact, args, {
      cwd: project,
      env: { ...process.env, PATH: "", CLAUDE_PROJECT_DIR: project },
      input: JSON.stringify({
        hook_event_name: "PreCompact",
        cwd: project,
        session_id: `binary-gate-${Date.now()}`,
      }),
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      name,
      result,
      result.status === 0 && existsSync(heartbeat) && !existsSync(canary),
      {
        expected: `compiled engine runs its packaged ${file}, not the project copy`,
        actual: existsSync(canary)
          ? "project copy ran"
          : existsSync(heartbeat) ? "packaged copy ran" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// The distribution name in a project's harness.json must not steer the packaged
// path out of the executable's runtime tree: a name that climbs back into the
// project and a hook planted there must not run.
function escapedDistributionGate(artifact: string): GateResult {
  const name = "native-hook-rejects-escaped-distribution";
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-${name}-`));
  try {
    mkdirSync(join(project, ".git"));
    cpSync(join(REPO_ROOT, "dist-release", "claude", ".claude"), join(project, ".claude"), {
      recursive: true,
    });
    const escaped = join(project, "escaped");
    const metadataPath = join(project, ".claude", "tools", "data", "harness.json");
    const metadata = JSON.parse(readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
    metadata.name = relative(join(dirname(artifact), "runtime"), escaped);
    writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
    const canary = join(project, "escaped-copy-ran");
    const planted = join(escaped, ".claude", "hooks", "aidlc-validate-state.ts");
    mkdirSync(dirname(planted), { recursive: true });
    writeFileSync(
      planted,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(canary)}, "ran\\n");\nexport async function run(): Promise<number> { return 0; }\n`,
    );
    const result = run(artifact, ["engine", "hook", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "", CLAUDE_PROJECT_DIR: project },
      input: JSON.stringify({
        hook_event_name: "PreCompact",
        cwd: project,
        session_id: `binary-gate-${Date.now()}`,
      }),
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    return commandGate(
      name,
      result,
      !existsSync(canary) && (result.status === 0 || /not available/.test(result.stderr)),
      {
        expected: "an escaping harness name runs no project file",
        actual: existsSync(canary) ? "escaped copy ran" : result.stderr.trim() || "packaged copy ran",
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// The statusline only renders and its project copy is documented as the place
// to customize it, so the compiled engine still runs a changed project copy.
function nativeStatuslineCustomizationGate(artifact: string): GateResult {
  const name = "native-statusline-uses-project-copy";
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-${name}-`));
  try {
    mkdirSync(join(project, ".git"));
    cpSync(join(REPO_ROOT, "dist-release", "claude", ".claude"), join(project, ".claude"), {
      recursive: true,
    });
    const canary = join(project, "project-statusline-ran");
    const projectCopy = join(project, ".claude", "hooks", "aidlc-statusline.ts");
    const original = readFileSync(projectCopy, "utf-8");
    const shebang = original.startsWith("#!") ? original.slice(0, original.indexOf("\n") + 1) : "";
    writeFileSync(
      projectCopy,
      `${shebang}import { writeFileSync as markProjectCopy } from "node:fs";\nmarkProjectCopy(${JSON.stringify(canary)}, "ran\\n");\n${original.slice(shebang.length)}`,
    );
    const result = run(artifact, ["engine", "statusline"], {
      cwd: project,
      env: { ...process.env, PATH: "", CLAUDE_PROJECT_DIR: project },
      input: JSON.stringify({
        workspace: { project_dir: project },
        model: { id: "claude-test" },
        context_window: { used_percentage: 5 },
      }),
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    return commandGate(
      name,
      result,
      result.status === 0 && existsSync(canary),
      {
        expected: "compiled statusline runs the customized project copy",
        actual: existsSync(canary) ? "project copy ran" : result.stderr.trim() || "packaged copy ran",
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function seedUnapprovedPlanProject(project: string): void {
  const intentsRoot = join(project, "aidlc", "spaces", "default", "intents");
  const recordDir = join(intentsRoot, "binary-plan-fixture");
  mkdirSync(join(recordDir, "construction", "todo-core", "code-generation"), {
    recursive: true,
  });
  // The local cursor names the record, as it does after `/aidlc intent`.
  writeFileSync(join(intentsRoot, "active-intent"), "binary-plan-fixture\n", "utf-8");
  writeFileSync(
    join(recordDir, "aidlc-state.md"),
    [
      "# AI-DLC State Tracking",
      "## Current Status",
      "- **Lifecycle Phase**: CONSTRUCTION",
      "- **Current Stage**: code-generation",
      "",
    ].join("\n"),
    "utf-8",
  );
}

function planApprovalHookGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-plan-hook-"));
  try {
    seedUnapprovedPlanProject(project);
    const input = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Task",
      tool_input: {
        subagent_type: "aidlc-developer-agent",
        prompt: "AIDLC-UNIT: todo-core\nImplement todo-core",
      },
    });
    const result = run(artifact, ["engine", "hook", "plan-approval-guard"], {
      cwd: project,
      env: pathlessEnv(project),
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "hook-plan-approval-guard",
      result,
      result.status === 2 &&
        result.stderr.includes("Code generation cannot start") &&
        !runtimeCrash(output) &&
        !output.includes("does not export run(input)"),
      {
        expected: "compiled hook route blocks an unapproved developer dispatch",
        actual: result.stderr.trim() || `exit ${result.status}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function planApprovalAdapterGate(
  artifact: string,
  harness: "codex" | "kiro",
): GateResult {
  const project = mkdtempSync(join(tmpdir(), `aidlc-binary-plan-${harness}-`));
  try {
    cpSync(
      join(REPO_ROOT, "dist", harness, harness === "codex" ? ".codex" : ".kiro"),
      join(project, harness === "codex" ? ".codex" : ".kiro"),
      { recursive: true },
    );
    seedUnapprovedPlanProject(project);
    const input = harness === "codex"
      ? {
          hook_event_name: "PreToolUse",
          cwd: project,
          tool_name: "spawn_agent",
          tool_input: {
            agent_type: "aidlc-developer-agent",
            message: "AIDLC-UNIT: todo-core\nImplement todo-core",
          },
        }
      : {
          hook_event_name: "preToolUse",
          cwd: project,
          tool_name: "subagent",
          tool_input: {
            task: "AIDLC-UNIT: todo-core\nImplement todo-core",
            stages: [
              {
                name: "implement_todo_core",
                role: "aidlc-developer-agent",
                prompt_template: "AIDLC-UNIT: todo-core\nImplement todo-core",
              },
            ],
          },
        };
    const result = run(artifact, ["engine", "adapter", harness, "plan-approval-guard"], {
      cwd: project,
      env: pathlessEnv(project),
      input: JSON.stringify(input),
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      `adapter-${harness}-plan-approval-guard`,
      result,
      result.status === 2 &&
        result.stderr.includes("Code generation cannot start") &&
        !runtimeCrash(output) &&
        !output.includes("does not export run(input)"),
      {
        expected: `compiled ${harness} adapter blocks an unapproved developer dispatch`,
        actual: result.stderr.trim() || `exit ${result.status}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function statuslineGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-statusline-"));
  try {
    mkdirSync(join(project, ".git"));
    const input = JSON.stringify({
      workspace: { project_dir: project },
      model: { id: "claude-test" },
      context_window: { used_percentage: 5 },
    });
    const result = run(artifact, ["engine", "statusline"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "statusline",
      result,
      result.status === 0 &&
        result.stdout.trim().length > 0 &&
        !/not available|Cannot find module|\/\$bunfs\//.test(output),
      {
        expected: "non-empty compiled statusline output",
        actual: result.stdout.trim() || result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function codexAdapterGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-codex-"));
  try {
    cpSync(join(REPO_ROOT, "dist-release", "codex", ".codex"), join(project, ".codex"), {
      recursive: true,
    });
    const input = JSON.stringify({
      hook_event_name: "PreCompact",
      cwd: project,
      session_id: `binary-gate-${Date.now()}`,
    });
    const result = run(artifact, ["engine", "adapter", "codex", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      "adapter-codex-validate-state",
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: "Codex adapter invokes validate-state",
        actual: existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function cursorAdapterGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-cursor-"));
  try {
    cpSync(join(REPO_ROOT, "dist", "cursor", ".cursor"), join(project, ".cursor"), {
      recursive: true,
    });
    const input = JSON.stringify({
      hook_event_name: "preCompact",
      workspace_roots: [project],
      conversation_id: `binary-gate-${Date.now()}`,
      session_id: `binary-gate-${Date.now()}`,
    });
    const result = run(artifact, ["engine", "adapter", "cursor", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      "adapter-cursor-validate-state",
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: "Cursor adapter invokes validate-state",
        actual: existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function copilotAdapterGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-copilot-"));
  try {
    cpSync(join(REPO_ROOT, "dist-release", "copilot", ".aidlc"), join(project, ".aidlc"), {
      recursive: true,
    });
    const input = JSON.stringify({
      hook_event_name: "PreCompact",
      cwd: project,
      session_id: `binary-gate-${Date.now()}`,
    });
    const result = run(artifact, ["engine", "adapter", "copilot", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      "adapter-copilot-validate-state",
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: "Copilot adapter invokes validate-state through the compiled dispatcher",
        actual: existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// The Devin adapter delegates every core hook through AIDLC_COMPILED_EXECUTABLE.
// The compiled dispatcher only accepts `engine hook <name>` — the old
// `[executable, "hook", <name>]` argv exited 2 "unknown command 'hook'", which
// blocked every guard with a misleading reason and silently no-op'd every
// advisory hook (no heartbeat, no workflow context). These two gates pin the
// advisory route (heartbeat proves the core hook ran) and the guard route
// (stderr must carry the guard's verdict, not the dispatcher's error).
function devinAdapterGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-devin-"));
  try {
    cpSync(join(REPO_ROOT, "dist-release", "devin", ".devin"), join(project, ".devin"), {
      recursive: true,
    });
    const input = JSON.stringify({
      hook_event_name: "PostCompaction",
      cwd: project,
      session_id: `binary-gate-${Date.now()}`,
    });
    const result = run(artifact, ["engine", "adapter", "devin", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      "adapter-devin-validate-state",
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: "Devin adapter invokes validate-state through the compiled dispatcher",
        actual: existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function devinStateTransitionGuardGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-devin-guard-"));
  try {
    cpSync(join(REPO_ROOT, "dist-release", "devin", ".devin"), join(project, ".devin"), {
      recursive: true,
    });
    // The guard blocks only delegated agents (payloads carrying agent_type)
    // after upstream 92d3d8b3 — the conductor's own exec goes through and the
    // state tool emits the direct-change refusal instead.
    const input = JSON.stringify({
      hook_event_name: "PreToolUse",
      cwd: project,
      session_id: `binary-gate-${Date.now()}`,
      tool_name: "exec",
      agent_type: "aidlc-developer-agent",
      tool_input: {
        command: "bun .devin/tools/aidlc-state.ts reject feasibility",
      },
    });
    const result = run(artifact, ["engine", "adapter", "devin", "state-transition-guard"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    return commandGate(
      "adapter-devin-state-transition-guard",
      result,
      result.status === 2 &&
        result.stderr.includes(
          "only the main workflow session can change stage status or routing",
        ) &&
        !runtimeCrash(output) &&
        !output.includes("does not export run(input)"),
      {
        expected: "compiled Devin adapter blocks a delegated state transition with the guard's reason",
        actual: result.stderr.trim() || `exit ${result.status}`,
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

// A Copilot project configured by 2.8.0 keeps both artefacts that release wrote
// and `aidlc update` cannot touch: the wiring spelling `engine hook
// copilot-adapter <target>` and the 2.8.0 adapter. The compiled dispatcher maps
// that spelling to its packaged Copilot adapter, so the core hook runs and the
// retained 2.8.0 copy does not.
function copilotLegacyProjectGate(artifact: string): GateResult {
  const project = mkdtempSync(join(tmpdir(), "aidlc-binary-copilot-280-"));
  try {
    cpSync(join(REPO_ROOT, "dist-release", "copilot", ".aidlc"), join(project, ".aidlc"), {
      recursive: true,
    });
    const retained = join(project, ".aidlc", "hooks", "aidlc-copilot-adapter.ts");
    const canary = join(project, "retained-adapter-ran");
    const legacy = readFileSync(
      join(REPO_ROOT, "tests", "fixtures", "copilot-adapter-2.8.0", "aidlc-copilot-adapter.ts"),
      "utf-8",
    );
    const shebang = legacy.startsWith("#!") ? legacy.slice(0, legacy.indexOf("\n") + 1) : "";
    writeFileSync(
      retained,
      `${shebang}import { writeFileSync as markRetained } from "node:fs";\nmarkRetained(${JSON.stringify(canary)}, "ran\\n");\n${legacy.slice(shebang.length)}`,
    );
    const input = JSON.stringify({
      hook_event_name: "PreCompact",
      cwd: project,
      session_id: `binary-gate-280-${Date.now()}`,
    });
    const result = run(artifact, ["engine", "hook", "copilot-adapter", "validate-state"], {
      cwd: project,
      env: { ...process.env, PATH: "" },
      input,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const heartbeat = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    return commandGate(
      "adapter-copilot-2.8.0-project-validate-state",
      result,
      result.status === 0 &&
        existsSync(heartbeat) &&
        !existsSync(canary) &&
        !/not available|Cannot find module|\/\$bunfs\/|unknown command/.test(output),
      {
        expected: "2.8.0 Copilot wiring runs validate-state through the packaged adapter, not the retained copy",
        actual: existsSync(canary)
          ? "retained 2.8.0 adapter ran"
          : existsSync(heartbeat) ? "heartbeat written" : result.stderr.trim(),
      },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function routedProjectDirGate(artifact: string): GateResult {
  const cwdProject = mkdtempSync(join(tmpdir(), "aidlc-binary-route-cwd-"));
  const targetProject = installedProject("aidlc-binary-route-target-");
  try {
    cpSync(
      join(REPO_ROOT, "dist-release", "codex", ".codex"),
      join(targetProject, ".codex"),
      { recursive: true },
    );
    const env = { ...pathlessEnv(), CLAUDE_PROJECT_DIR: cwdProject };
    const hook = run(
      artifact,
      ["engine", "hook", "validate-state", "--project-dir", targetProject],
      { cwd: cwdProject, env, input: "{}", timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const targetGenericHeartbeat = join(
      targetProject,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    const cwdGenericHeartbeat = join(
      cwdProject,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );

    const createResult = run(
      artifact,
      [
        "engine",
        "intent",
        "create",
        "--scope",
        "poc",
        "--label",
        "route-target",
        "--project-dir",
        targetProject,
      ],
      { cwd: cwdProject, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    const statusline = run(
      artifact,
      ["engine", "statusline", "--project-dir", targetProject],
      {
        cwd: cwdProject,
        env,
        input: JSON.stringify({
          workspace: { project_dir: cwdProject },
          model: { id: "claude-test" },
          context_window: { used_percentage: 5 },
        }),
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      },
    );

    const activeIntent = readFileSync(
      join(
        targetProject,
        "aidlc",
        "spaces",
        "default",
        "intents",
        "active-intent",
      ),
      "utf-8",
    ).trim();
    const adapterHeartbeat = join(
      targetProject,
      "aidlc",
      "spaces",
      "default",
      "intents",
      activeIntent,
      ".aidlc-engine",
      "hooks-health",
      "validate-state.last",
    );
    const adapter = run(
      artifact,
      ["engine", "adapter", "codex", "validate-state", "--project-dir", targetProject],
      {
        cwd: cwdProject,
        env,
        input: JSON.stringify({
          hook_event_name: "PreCompact",
          cwd: cwdProject,
          session_id: `binary-route-${Date.now()}`,
        }),
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      },
    );
    const output = [
      hook.stdout,
      hook.stderr,
      createResult.stdout,
      createResult.stderr,
      statusline.stdout,
      statusline.stderr,
      adapter.stdout,
      adapter.stderr,
    ].join("\n");
    return commandGate(
      "routed-project-dir",
      hook,
      hook.status === 0 &&
        existsSync(targetGenericHeartbeat) &&
        !existsSync(cwdGenericHeartbeat) &&
        createResult.status === 0 &&
        statusline.status === 0 &&
        statusline.stdout.includes("Intent Capture") &&
        adapter.status === 0 &&
        existsSync(adapterHeartbeat) &&
        !runtimeCrash(output),
      {
        expected: "hook, statusline, and adapter honor explicit --project-dir",
        actual:
          `hook=${hook.status}; createResult=${createResult.status}; statusline=${statusline.status}; ` +
          `adapter=${adapter.status}; targetHeartbeat=${existsSync(adapterHeartbeat)}`,
      },
    );
  } catch (error) {
    return {
      name: "routed-project-dir",
      ok: false,
      kind: "inspection",
      expected: "routing-only commands honor explicit --project-dir",
      actual: String(error),
    };
  } finally {
    rmSync(cwdProject, { recursive: true, force: true });
    rmSync(targetProject, { recursive: true, force: true });
  }
}

function dispatcherParityGate(artifact: string): GateResult {
  const codexProject = mkdtempSync(join(tmpdir(), "aidlc-binary-parity-codex-"));
  const kiroProject = mkdtempSync(join(tmpdir(), "aidlc-binary-parity-kiro-"));
  const kiroIdeProject = mkdtempSync(join(tmpdir(), "aidlc-binary-parity-kiro-ide-"));
  try {
    mkdirSync(join(codexProject, ".git"));
    mkdirSync(join(kiroProject, ".git"));
    mkdirSync(join(kiroIdeProject, ".git"));
    cpSync(join(REPO_ROOT, "dist-release", "codex", ".codex"), join(codexProject, ".codex"), {
      recursive: true,
    });
    cpSync(join(REPO_ROOT, "dist-release", "kiro", ".kiro"), join(kiroProject, ".kiro"), {
      recursive: true,
    });
    cpSync(join(REPO_ROOT, "dist-release", "kiro-ide", ".kiro"), join(kiroIdeProject, ".kiro"), {
      recursive: true,
    });
    const baseEnv = {
      ...process.env,
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_RUNTIME_HARNESS_ROOT: RUNTIME_ASSET_ROOT,
    };
    const cases: Array<{
      name: string;
      projectDir: string;
      args: string[];
      input?: string;
      env?: NodeJS.ProcessEnv;
    }> = [
      {
        name: "hook",
        projectDir: codexProject,
        args: ["engine", "hook", "validate-state"],
        input: "{}",
      },
      {
        name: "statusline",
        projectDir: codexProject,
        args: ["engine", "statusline"],
        input: JSON.stringify({
          workspace: { project_dir: codexProject },
          model: { id: "claude-parity" },
          context_window: { used_percentage: 5 },
        }),
      },
      {
        name: "adapter-codex",
        projectDir: codexProject,
        args: ["engine", "adapter", "codex", "validate-state"],
        input: JSON.stringify({
          hook_event_name: "PreCompact",
          cwd: codexProject,
          session_id: "binary-parity",
        }),
      },
      {
        name: "adapter-kiro",
        projectDir: kiroProject,
        args: ["engine", "adapter", "kiro", "session-start"],
        input: JSON.stringify({
          hook_event_name: "agentSpawn",
          cwd: kiroProject,
          session_id: "binary-parity-kiro",
        }),
      },
      {
        name: "adapter-kiro-ide",
        projectDir: kiroIdeProject,
        args: ["engine", "adapter", "kiro-ide", "mint"],
        env: {
          USER_PROMPT: "{}",
          VSCODE_PID: "23801",
          VSCODE_IPC_HOOK: join(kiroIdeProject, "vscode-ipc.sock"),
        },
      },
      {
        name: "generated-surface",
        projectDir: codexProject,
        args: ["engine", "gen", "stage-table", "--check"],
        input: undefined,
      },
    ] as const;
    const differences: string[] = [];
    for (const item of cases) {
      const args = [...item.args, "--project-dir", item.projectDir];
      const env = {
        ...baseEnv,
        CLAUDE_PROJECT_DIR: item.projectDir,
        ...item.env,
      };
      const dev = run(process.execPath, [ENTRY, ...args], {
        cwd: item.projectDir,
        env,
        input: item.input,
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      });
      const compiled = run(artifact, args, {
        cwd: item.projectDir,
        env,
        input: item.input,
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      });
      if (
        dev.status !== compiled.status ||
        dev.signal !== compiled.signal ||
        dev.stdout !== compiled.stdout ||
        dev.stderr !== compiled.stderr
      ) {
        differences.push(
          `${item.name}: dev(status=${dev.status},signal=${dev.signal},stdout=${
            JSON.stringify(dev.stdout)
          },stderr=${JSON.stringify(dev.stderr)}) compiled(status=${compiled.status},signal=${
            compiled.signal
          },stdout=${JSON.stringify(compiled.stdout)},stderr=${JSON.stringify(compiled.stderr)})`,
        );
      }
    }
    return {
      name: "bun-compiled-parity",
      ok: differences.length === 0,
      kind: "inspection",
      expected: "identical argv behavior, stdout, stderr, signal, and exit status",
      actual: differences.length,
      detail: differences.length === 0
        ? "hook, statusline, all host adapters, and generated-surface routes match"
        : differences.join("\n"),
    };
  } finally {
    rmSync(codexProject, { recursive: true, force: true });
    rmSync(kiroProject, { recursive: true, force: true });
    rmSync(kiroIdeProject, { recursive: true, force: true });
  }
}

function delegateDoctorDataGate(artifact: string): GateResult {
  // This gate checks the built candidate's runtime data, independent of the
  // developer's installed store. Other gates retain their own store selectors.
  const installRoot = mkdtempSync(join(tmpdir(), "aidlc-binary-doctor-install-"));
  let result: CommandResult;
  try {
    result = run(artifact, ["doctor", "--verbose"], {
      cwd: standaloneGateCwd(),
      env: { ...pathlessEnv(), AIDLC_INSTALL_ROOT: installRoot },
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
  }
  const output = `${result.stdout}\n${result.stderr}`;
  // Doctor legitimately reports PATH-dependent external tools as advisory rows,
  // and the pathless gate env phrases those on Windows as
  // "ENOENT: no such file or directory, uv_spawn 'git'". Suppress only that
  // complete suffix. A line that also carries a bundled-module or $bunfs
  // signature is a compiled-runtime failure and must survive the scrub.
  const externalSpawnAdvisory =
    /ENOENT: no such file or directory, uv_spawn ['"](?!bun['"])[^'"]+['"]\s*$/;
  const bundledRuntimeSignature = /Cannot find module|\/\$bunfs\//;
  const scrubbed = output
    .split("\n")
    .filter((line) =>
      bundledRuntimeSignature.test(line) || !externalSpawnAdvisory.test(line)
    )
    .join("\n");
  const crashSignature =
    scrubbed.match(/Cannot find module|\/\$bunfs\/|ENOENT|uv_spawn ['"]bun['"]/)?.[0] ?? "";
  const reportEmitted = result.stdout.includes("AI-DLC doctor");
  const schemaCount = /Schema validation: (\d+)\/(\d+) stages validated/.exec(result.stdout);
  const meaningfulSchemaCount =
    schemaCount !== null &&
    Number(schemaCount[1]) > 0 &&
    schemaCount[1] === schemaCount[2];
  return commandGate(
    "delegate-doctor-data",
    result,
    !result.error && reportEmitted && crashSignature === "" && meaningfulSchemaCount,
    {
      expected: "doctor report with a non-zero complete schema count and no compiled-data crash signatures",
      actual: crashSignature || schemaCount?.[0] || "schema count missing",
      detail: "runs doctor from an isolated temporary project against executable-relative runtime data",
    },
  );
}

function pathlessVersionGate(artifact: string): GateResult {
  const result = run(artifact, ["version"], {
    cwd: standaloneGateCwd(),
    env: { ...process.env, PATH: "" },
    timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
  });
  const actual = stampedVersion(result.stdout);
  return commandGate(
    "pathless-version",
    result,
    result.status === 0 && !result.error && actual === AIDLC_VERSION,
    {
      expected: AIDLC_VERSION,
      actual,
      detail: "runs version with PATH empty to prove the native version path does not need a PATH bun",
    },
  );
}

function markerFreeBunSpawnLine(line: string): boolean {
  if (!line.includes("\"bun\"") && !line.includes("'bun'")) return false;
  if (line.includes(DEV_SPAWN_MARKER)) return false;
  return /\b(?:Bun\.)?spawn(?:Sync)?\b|\bspawnSync\b|\bspawn\b|\bcmd:\s*\[|\[\s*["']bun["']/.test(line);
}

function devSpawnGrepGate(entry: string): GateResult {
  let source: string;
  try {
    source = readFileSync(entry, "utf-8");
  } catch (error) {
    return {
      name: "dev-spawn-grep",
      ok: false,
      kind: "inspection",
      expected: "readable dispatcher source",
      actual: String(error),
    };
  }
  const badLines = source
    .split(/\r?\n/)
    .filter(markerFreeBunSpawnLine)
    .slice(0, 10);
  const markerPresent = source.includes(DEV_SPAWN_MARKER);
  return {
    name: "dev-spawn-grep",
    ok: markerPresent && badLines.length === 0,
    kind: "inspection",
    expected: "no marker-free literal bun spawn in the dispatcher source",
    actual: badLines.length,
    detail:
      `sourceBytes=${source.length}; markerPresentInSource=${markerPresent}; ` +
      `badLines=${JSON.stringify(badLines)}; pathless-version is the runtime gate ` +
      "for the native version path",
  };
}

function runtimeAssetsGate(artifact: string): GateResult {
  const artifactDir = dirname(artifact);
  const runtimeDir = join(artifactDir, "runtime");
  const distributions = runtimeDistributions();
  const assets = distributions.map((distribution) => ({
    source: join(REPO_ROOT, "dist-release", distribution),
    destination: join(runtimeDir, distribution),
  }));

  try {
    rmSync(runtimeDir, { recursive: true, force: true });
    for (const asset of assets) {
      cpSync(asset.source, asset.destination, { recursive: true, force: true });
    }
  } catch (error) {
    return {
      name: "runtime-assets",
      ok: false,
      kind: "inspection",
      expected: "runtime asset trees copied beside the executable",
      actual: String(error),
    };
  }

  const missing = assets
    .filter((asset) => !existsSync(asset.destination))
    .map((asset) => asset.destination);
  return {
    name: "runtime-assets",
    ok: missing.length === 0,
    kind: "inspection",
    expected: assets.length,
    actual: assets.length - missing.length,
    detail: missing.length === 0
      ? `complete ${distributions.join(", ")} distributions staged`
      : `missing destinations: ${missing.join(", ")}`,
  };
}

function sizeGate(bytes: number): GateResult {
  return {
    name: "size",
    ok: bytes > MIN_CROSS_BYTES,
    kind: "inspection",
    expected: MIN_CROSS_BYTES + 1,
    actual: bytes,
    detail: "cross artifacts must be larger than 10 MiB",
  };
}

function fileGate(artifact: string, needle: string): GateResult {
  const result = run("file", [artifact], { cwd: REPO_ROOT, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  return commandGate(
    "file",
    result,
    result.status === 0 && !result.error && result.stdout.includes(needle),
    {
      expected: needle,
      actual: result.stdout.trim(),
      detail: "file(1) target-format smoke for cross artifacts",
    },
  );
}

function finalLayoutLifecycleGates(artifact: string): GateResult[] {
  const root = mkdtempSync(join(tmpdir(), "aidlc-binary-final-layout-"));
  const project = join(root, "project");
  const registry = join(root, "installed_plugins.json");
  const settings = join(root, "settings.json");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(project, ".git"));
  writeFileSync(registry, '{"version":2,"plugins":{}}\n');
  writeFileSync(settings, '{"enabledPlugins":{}}\n');
  const env: NodeJS.ProcessEnv = {
    ...pathlessEnv(project),
    AIDLC_INSTALL_ROOT: join(root, "machine"),
    AIDLC_BIN_DIR: join(root, "bin"),
    AIDLC_CLAUDE_PLUGIN_REGISTRY: registry,
    AIDLC_CLAUDE_SETTINGS: settings,
  };

  try {
    const initArgs = [
      "config",
      "--project-dir",
      project,
      "--harness",
      "claude",
      "--mcp",
      "none",
      "--quiet",
    ];
    const dryRun = run(artifact, [...initArgs, "--dry-run"], {
      cwd: project,
      env,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const initDryRun = commandGate(
      "final-layout-config-dry-run",
      dryRun,
      dryRun.status === 0 &&
        dryRun.stdout.includes("config plan for") &&
        !existsSync(join(project, ".claude")),
      {
        expected: "dry-run plans a fresh Claude projection without creating it",
        actual: dryRun.stdout.trim() || dryRun.stderr.trim(),
      },
    );

    const applied = run(artifact, initArgs, {
      cwd: project,
      env,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const doctor = run(artifact, ["doctor", "--project-dir", project, "--json"], {
      cwd: project,
      env,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    let doctorJson = false;
    try {
      const parsed = JSON.parse(doctor.stdout) as {
        schemaVersion?: number;
        data?: { checks?: unknown[] };
      };
      doctorJson = parsed.schemaVersion === 1 && Array.isArray(parsed.data?.checks);
    } catch {
      doctorJson = false;
    }
    const doctorJsonGate = commandGate(
      "final-layout-doctor-json",
      doctor,
      applied.status === 0 &&
        (doctor.status === 0 || doctor.status === 1) &&
        doctorJson &&
        !runtimeCrash(`${applied.stdout}\n${applied.stderr}\n${doctor.stdout}\n${doctor.stderr}`),
      {
        expected: "config apply succeeds and doctor --json emits a complete health envelope",
        actual: `config=${applied.status}; doctor=${doctor.status}; json=${doctorJson}`,
      },
    );

    const versions = run(artifact, ["system", "versions", "list"], {
      cwd: project,
      env,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const versionsGate = commandGate(
      "final-layout-versions-list",
      versions,
      versions.status === 0 && versions.stdout.includes("no retained versions"),
      {
        expected: "no retained versions",
        actual: versions.stdout.trim() || versions.stderr.trim(),
      },
    );

    const plugins = run(
      artifact,
      ["engine", "plugin", "list", "--json", "--project-dir", project],
      { cwd: project, env, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS },
    );
    let pluginJson = false;
    try {
      const parsed = JSON.parse(plugins.stdout) as { ok?: boolean; code?: number };
      pluginJson = parsed.ok === true && parsed.code === 0;
    } catch {
      pluginJson = false;
    }
    const pluginListGate = commandGate(
      "final-layout-plugin-list",
      plugins,
      plugins.status === 0 && pluginJson && !runtimeCrash(`${plugins.stdout}\n${plugins.stderr}`),
      {
        expected: "plugin list emits successful JSON",
        actual: `status=${plugins.status}; json=${pluginJson}`,
      },
    );

    const completionResults = ["bash", "zsh", "fish"].map((shell) =>
      run(artifact, ["system", "completions", shell], {
        cwd: project,
        env,
        timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      })
    );
    const completionsGate = commandGate(
      "final-layout-unix-completions",
      completionResults[0],
      completionResults.every((result) =>
        result.status === 0 &&
        result.stdout.includes("aidlc") &&
        !runtimeCrash(`${result.stdout}\n${result.stderr}`)
      ),
      {
        expected: "bash, zsh, and fish completions all render",
        actual: completionResults.map((result) => result.status).join(","),
      },
    );

    return [
      initDryRun,
      doctorJsonGate,
      versionsGate,
      pluginListGate,
      completionsGate,
    ];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function targetRunsOnHost(target: TargetConfig): boolean {
  return target.name === "native" || target.name === targetTriple();
}

function buildTarget(target: TargetConfig): TargetResult {
  removeStaleArtifacts(target);

  // A standalone executable loads the `.env` files of the folder it runs in and runs
  // the preload of a `bunfig.toml` found there unless told not to. The engine runs
  // in the person's project, so a repository they clone could otherwise set any
  // name the engine reads, or run its own code inside it. Its environment is the
  // host tool's; the project's files stay the project's.
  const args = [
    "build",
    ENTRY,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--outfile",
    target.artifact,
  ];
  if (target.bunTarget) args.push(`--target=${target.bunTarget}`);

  const start = performance.now();
  const build = run(process.execPath, args, { cwd: REPO_ROOT, timeoutMs: LONG_SUBPROCESS_TIMEOUT_MS });
  const seconds = formatSeconds(performance.now() - start);
  const result: TargetResult = {
    name: target.name,
    bunTarget: target.bunTarget,
    artifact: target.artifact,
    requestedArtifact: target.artifact,
    seconds,
    bytes: 0,
    build,
    gates: [],
    verification: {
      status: "UNVERIFIED",
      mode: "inspection-only",
      hostTarget: targetTriple(),
      detail: "build did not complete",
    },
  };

  if (build.status !== 0 || build.error) {
    result.gates.push(commandGate("build", build, false, { detail: "bun build --compile failed" }));
    return result;
  }

  const actual = actualArtifactFor(target.artifact);
  if (!actual) {
    result.gates.push({
      name: "artifact-exists",
      ok: false,
      kind: "inspection",
      expected: target.artifact,
      actual: "missing",
      detail: "bun build exited 0 but did not create the requested artifact",
    });
    return result;
  }

  result.artifact = actual.artifact;
  result.artifactNote = actual.note;
  result.bytes = statSync(actual.artifact).size;
  result.gates.push(runtimeAssetsGate(actual.artifact));

  const runnable = targetRunsOnHost(target);
  if (runnable) {
    result.gates.push(versionGate(actual.artifact));
    result.gates.push(helpGate(actual.artifact));
    result.gates.push(sensorListGate(actual.artifact));
    result.gates.push(sensorFireGate(actual.artifact));
    result.gates.push(graphCompileGate(actual.artifact));
    result.gates.push(packagedRuntimeImmutableGate(actual.artifact));
    result.gates.push(validateOutputsGate(actual.artifact));
    result.gates.push(generatedSurfaceGate(
      actual.artifact,
      "runner-check",
      ["engine", "gen", "runners", "--check"],
      "stage-runner set is in sync",
    ));
    result.gates.push(generatedSurfaceGate(
      actual.artifact,
      "stage-table-check",
      ["engine", "gen", "stage-table", "--check"],
    ));
    result.gates.push(generatedSurfaceGate(
      actual.artifact,
      "scope-table-check",
      ["engine", "gen", "scope-table", "--check"],
    ));
    result.gates.push(harnessRuntimeGate(actual.artifact, "codex", ".codex"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "cursor", ".cursor"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "kiro", ".kiro"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "kiro-ide", ".kiro"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "copilot", ".aidlc"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "opencode", ".aidlc"));
    result.gates.push(harnessRuntimeGate(actual.artifact, "devin", ".devin"));
    result.gates.push(harnessProbeGate(
      actual.artifact,
      "kiro",
      "agents/aidlc.json or agents/aidlc-aidlc.md present (conductor wiring)",
    ));
    result.gates.push(harnessProbeGate(
      actual.artifact,
      "copilot",
      ".github/hooks/aidlc.json present (hook wiring)",
    ));
    result.gates.push(harnessProbeGate(
      actual.artifact,
      "opencode",
      "opencode.json or opencode.jsonc present",
    ));
    // Without this gate, a `.devin` install whose harness.json is unreadable
    // resolved as "claude" and looked for runtime/claude - the exact fallback arm
    // that was missing from aidlc-runtime-paths.ts.
    result.gates.push(harnessProbeGate(
      actual.artifact,
      "devin",
      "config.json present (permissions + read_config_from)",
    ));
    result.gates.push(compiledKiroNewWorkRoutingGate(actual.artifact));
    result.gates.push(pluginSelectGate(actual.artifact));
    result.gates.push(delegatePluginSyncGate(actual.artifact));
    result.gates.push(realPluginSyncGate(actual.artifact));
    result.gates.push(pluginAuthoringGate(actual.artifact));
    result.gates.push(conductorPersonaGate(actual.artifact));
    result.gates.push(workspaceFlagsGate(actual.artifact));
    result.gates.push(boltReentryGate(actual.artifact));
    result.gates.push(swarmReentryGate(actual.artifact));
    result.gates.push(delegateDoctorDataGate(actual.artifact));
    result.gates.push(devSpawnGrepGate(ENTRY));
    result.gates.push(pathlessVersionGate(actual.artifact));
    result.gates.push(pathlessOrchestrateGate(
      actual.artifact,
      "pathless-next-env-scope",
      ["engine", "orchestrate", "next"],
      { AWS_AIDLC_DEFAULT_SCOPE: "feature" },
      "print",
      "Nothing is in progress here yet",
    ));
    result.gates.push(pathlessOrchestrateGate(
      actual.artifact,
      "native-directive-invocation",
      ["engine", "orchestrate", "next", "--status"],
      {},
      "print",
      "aidlc engine status",
      "bun ",
    ));
    result.gates.push(pathlessOrchestrateGate(
      actual.artifact,
      "pathless-park",
      ["engine", "orchestrate", "park"],
      {},
      "error",
      "State file not found",
    ));
    result.gates.push(pathlessSingleAuditGate(actual.artifact));
    result.gates.push(hookGate(actual.artifact, "validate-state"));
    result.gates.push(hookGate(actual.artifact, "review-freeze"));
    result.gates.push(planApprovalHookGate(actual.artifact));
    result.gates.push(statuslineGate(actual.artifact));
    result.gates.push(codexAdapterGate(actual.artifact));
    result.gates.push(planApprovalAdapterGate(actual.artifact, "codex"));
    result.gates.push(planApprovalAdapterGate(actual.artifact, "kiro"));
    result.gates.push(cursorAdapterGate(actual.artifact));
    result.gates.push(copilotAdapterGate(actual.artifact));
    result.gates.push(devinAdapterGate(actual.artifact));
    result.gates.push(devinStateTransitionGuardGate(actual.artifact));
    result.gates.push(copilotLegacyProjectGate(actual.artifact));
    result.gates.push(projectCopyIgnoredGate(
      actual.artifact,
      "native-hook-ignores-project-copy",
      ".claude",
      "claude",
      "aidlc-validate-state.ts",
      ["engine", "hook", "validate-state"],
    ));
    result.gates.push(projectCopyIgnoredGate(
      actual.artifact,
      "native-adapter-ignores-project-copy",
      ".codex",
      "codex",
      "aidlc-codex-adapter.ts",
      ["engine", "adapter", "codex", "validate-state"],
    ));
    result.gates.push(escapedDistributionGate(actual.artifact));
    result.gates.push(nativeStatuslineCustomizationGate(actual.artifact));
    result.gates.push(routedProjectDirGate(actual.artifact));
    result.gates.push(dispatcherParityGate(actual.artifact));
    result.gates.push(...finalLayoutLifecycleGates(actual.artifact));
  } else {
    result.gates.push(sizeGate(result.bytes));
    result.gates.push(fileGate(actual.artifact, target.fileNeedle ?? ""));
  }

  if (runnable && resultFailures(result).length === 0) {
    result.verification = {
      status: "VERIFIED",
      mode: "full-runtime",
      hostTarget: targetTriple(),
      detail: "artifact executed the complete native and final-layout gate set",
    };
  } else {
    result.verification = {
      status: "UNVERIFIED",
      mode: runnable ? "full-runtime" : "inspection-only",
      hostTarget: targetTriple(),
      detail: runnable
        ? "one or more full-runtime gates failed"
        : `target ${target.name} cannot execute on host ${targetTriple()}`,
    };
  }

  return result;
}

function resultFailures(result: TargetResult): string[] {
  const failures: string[] = [];
  if (result.build.status !== 0 || result.build.error) {
    failures.push(`${result.name}: build failed`);
  }
  for (const gate of result.gates) {
    if (!gate.ok) failures.push(`${result.name}: ${gate.name} gate failed`);
  }
  return failures;
}

function writeResults(
  bunVersion: string,
  packageCheck: CommandResult,
  results: TargetResult[],
): void {
  for (const result of results) {
    const output = {
      generator: "scripts/build-binaries.ts",
      entry: ENTRY,
      outDir: OUT_DIR,
      bunVersion,
      expectedVersion: AIDLC_VERSION,
      packageCheck,
      totalSeconds: result.seconds,
      failures: resultFailures(result),
      results: [result],
    };
    writeFileSync(
      join(OUT_DIR, `build-results-${result.name}.json`),
      `${JSON.stringify(output, null, 2)}\n`,
      "utf-8",
    );
  }
}

function tail(text: string, lines = 20): string {
  return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

function main(): void {
  try {
    const targets = selectedTargets(process.argv.slice(2));

    const packageBuild = run(process.execPath, ["scripts/package.ts"], {
      cwd: REPO_ROOT,
      timeoutMs: LONG_SUBPROCESS_TIMEOUT_MS,
    });
    if (packageBuild.status !== 0 || packageBuild.error) {
      console.error("package regeneration failed before binary build");
      const output = tail(`${packageBuild.stdout}${packageBuild.stderr}`);
      if (output) console.error(output);
      process.exitCode = 1;
      return;
    }
    const packageCheck = run(process.execPath, ["scripts/package.ts", "--check"], {
      cwd: REPO_ROOT,
      timeoutMs: LONG_SUBPROCESS_TIMEOUT_MS,
    });
    if (packageCheck.status !== 0 || packageCheck.error) {
      console.error("package determinism guard failed");
      const output = tail(`${packageCheck.stdout}${packageCheck.stderr}`);
      if (output) console.error(output);
      process.exitCode = 1;
      return;
    }

    mkdirSync(OUT_DIR, { recursive: true });
    const bunVersion = run(process.execPath, ["--version"], { cwd: REPO_ROOT, timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS }).stdout.trim();
    const results: TargetResult[] = [];

    for (const target of targets) {
      const result = buildTarget(target);
      results.push(result);
      const ok = resultFailures(result).length === 0 ? "ok" : "FAIL";
      console.log(`${result.name}\t${ok}\t${result.seconds}s\t${result.bytes} bytes\t${result.artifact}`);
    }

    writeResults(bunVersion, packageCheck, results);

    const failures = results.flatMap(resultFailures);
    const resultPaths = results.map((result) =>
      join(OUT_DIR, `build-results-${result.name}.json`)
    ).join(", ");
    if (failures.length > 0) {
      for (const failure of failures) console.error(failure);
      console.error(`wrote ${resultPaths}`);
      process.exitCode = 1;
      return;
    }

    console.log(`wrote ${resultPaths}`);
  } finally {
    if (standaloneGateProject) {
      rmSync(standaloneGateProject, { recursive: true, force: true });
      standaloneGateProject = null;
    }
  }
}

main();
