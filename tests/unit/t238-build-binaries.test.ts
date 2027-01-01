// covers: file:scripts/build-binaries.ts, tool:aidlc, subcommand:aidlc-utility:version, hook:aidlc-review-freeze
// covers: subcommand:aidlc-utility:plugin-sync
// covers: subcommand:aidlc-utility:doctor
// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-utility:config-change,
// subcommand:aidlc-utility:config-get, subcommand:aidlc-utility:config-list
//
// Native-only unit coverage for the release binary builder. The cross-target
// matrix, including Bun's Windows .exe append behavior, is intentionally left
// to release CI because those artifacts are host/toolchain dependent and much
// more expensive than the local native gate.

import {
  NATIVE_COMPILE_TIMEOUT_MS,
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  copyFileSync,
  existsSync,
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
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { extractTarGz } from "../../core/tools/aidlc-archive.ts";
import { walkFiles } from "../../core/tools/aidlc-distribution.ts";
import { targetTriple } from "../../core/tools/aidlc-install-paths.ts";
import {
  digest,
  releaseCopyRuntimeAsset,
  releaseRuntimeAsset,
} from "../../core/tools/aidlc-release.ts";
import { isCompiledExecutable } from "../../core/tools/aidlc-runtime-paths.ts";
import { VERSION_ID_PATTERN } from "../../core/tools/aidlc-channel.ts";
import { AIDLC_VERSION } from "../../dist/claude/.claude/tools/aidlc-version.ts";
import {
  cleanupTestProject,
  createTestProject,
  seedStateFile,
  seededStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUN = process.execPath;
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "build-binaries.ts");
const PACKAGE_RELEASE_SCRIPT = join(REPO_ROOT, "scripts", "package-release.ts");
const UTILITY_TS = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-utility.ts");

type RunResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
};

type GateResult = {
  name: string;
  ok: boolean;
  status?: number | null;
  stdout?: string;
  stderr?: string;
  actual?: string | number;
  expected?: string | number;
};

type TargetResult = {
  name: string;
  artifact: string;
  bytes: number;
  gates: GateResult[];
  verification: {
    status: "VERIFIED" | "UNVERIFIED";
    mode: "full-runtime" | "inspection-only";
    hostTarget: string;
  };
};

type BuildResults = {
  expectedVersion: string;
  results: TargetResult[];
};

function legacy28ManifestError(manifest: {
  version: string;
  assets: Array<{ name: string; kind: string; target?: string }>;
}): string | undefined {
  for (const asset of manifest.assets) {
    const validBinary = asset.kind !== "binary" ||
      Boolean(
        asset.target &&
          asset.name ===
            `aidlc-${asset.target}${asset.target.startsWith("windows-") ? ".exe" : ""}`,
      );
    const validRuntime = asset.kind !== "runtime" ||
      asset.name === `aidlc-runtime-${manifest.version}.tar.gz`;
    const validInstaller = asset.kind !== "installer" ||
      asset.name === "install.sh" ||
      asset.name === "install.ps1";
    if (
      !["binary", "runtime", "installer"].includes(asset.kind) ||
      !validBinary ||
      !validRuntime ||
      !validInstaller
    ) {
      return `${asset.name}: invalid asset metadata`;
    }
  }
  return undefined;
}

// Relative paths from walkFiles carry the host separator; normalize so the
// hooks/tools exclusion holds on Windows as well as POSIX.
function isInvocationSurfaceFile(path: string): boolean {
  const rel = path.replaceAll("\\", "/");
  if (!/\.(?:hook|json|md|toml|ts)$/.test(rel) || rel === "install.ts") return false;
  return !/(?:^|\/)(?:hooks|tools)\/.*\.ts$/.test(rel);
}

function invocationSurfaceFiles(root: string): string[] {
  return walkFiles(root).filter(isInvocationSurfaceFile);
}

function runBuild(outDir: string, extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.AIDLC_BUILD_ENTRY;
  Object.assign(env, extraEnv);
  // Never overwrite the runner's verified binary, even if this build times out.
  env.AIDLC_BUILD_OUT_DIR = outDir;
  const result = spawnSync(BUN, [BUILD_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    env,
    timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
  });
  // Preserve gate details before fixture cleanup, including a failing native
  // build. Keep the expected-failure entry's report separate from the real one.
  const report = join(outDir, "build-results-native.json");
  if (process.env.AIDLC_TEST_LOG_DIR && existsSync(report)) {
    const name = extraEnv.AIDLC_BUILD_ENTRY ? "negative-control" : "native";
    copyFileSync(report, join(process.env.AIDLC_TEST_LOG_DIR, `t238-build-${name}.json`));
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

function readResults(outDir: string): BuildResults {
  return JSON.parse(
    readFileSync(join(outDir, "build-results-native.json"), "utf-8"),
  ) as BuildResults;
}

function nativeResult(doc: BuildResults): TargetResult {
  const native = doc.results.find((result) => result.name === "native");
  expect(native).toBeDefined();
  return native as TargetResult;
}

function retainVerifiedNativeLayout(artifact: string): void {
  // The runner owns this copy's lifetime, beyond per-file fixture cleanup.
  const compiledDir = process.env.AIDLC_TEST_COMPILED_DIR;
  if (!compiledDir) return;
  cpSync(dirname(artifact), compiledDir, { recursive: true });
  expect(existsSync(join(compiledDir, process.platform === "win32" ? "aidlc.exe" : "aidlc"))).toBe(true);
}

function gate(result: TargetResult, name: string): GateResult {
  const found = result.gates.find((item) => item.name === name);
  expect(found).toBeDefined();
  return found as GateResult;
}

// The binary reports whatever id the build stamped: the source version or, in a
// release run that sets AIDLC_BUILD_VERSION, a preview id.
const VERSION_LINE = new RegExp(
  `^aidlc\\s+(${VERSION_ID_PATTERN})(?:\\s+\\(runtime\\s+${VERSION_ID_PATTERN}\\))?$`,
);

function stampedVersion(stdout: string): string {
  const trimmed = stdout.trim();
  return VERSION_LINE.exec(trimmed)?.[1] ?? trimmed;
}

describe("t238 build-binaries release builder", () => {
  const tempDirs: string[] = [];
  function tempDirectory(name: string): string {
    const path = mkdtempSync(join(tmpdir(), `aidlc-t238-${name}-`));
    tempDirs.push(path);
    return path;
  }
  afterEach(() => {
    for (const path of tempDirs.splice(0)) {
      cleanupTestProject(path);
    }
  });

  test("compiled detection covers Windows executables without changing Bun source mode", () => {
    expect(isCompiledExecutable(
      "file:///C:/workspace/core/tools/aidlc-runtime-paths.ts",
      "C:\\Users\\Administrator\\.bun\\bin\\bun.exe",
    )).toBe(false);
    expect(isCompiledExecutable(
      "file:///C:/workspace/dist/claude/.claude/tools/aidlc.ts",
      "C:\\workspace\\build\\binaries\\native\\aidlc.exe",
    )).toBe(true);
    expect(isCompiledExecutable(
      "file:///$bunfs\\root\\aidlc.ts",
      "C:\\Users\\Administrator\\.bun\\bin\\bun.exe",
    )).toBe(true);
  });

  test("invocation-surface selector excludes hook and tool sources under either separator", () => {
    for (const sep of ["/", "\\"] as const) {
      const p = (...parts: string[]): string => parts.join(sep);
      expect(isInvocationSurfaceFile(p(".claude", "hooks", "aidlc-session-start.ts"))).toBe(false);
      expect(isInvocationSurfaceFile(p(".claude", "tools", "aidlc-utility.ts"))).toBe(false);
      expect(isInvocationSurfaceFile(p(".kiro", "tools", "aidlc-init.ts"))).toBe(false);
      expect(isInvocationSurfaceFile(p(".github", "hooks", "aidlc.json"))).toBe(true);
      expect(isInvocationSurfaceFile(p(".claude", "tools", "data", "harness.json"))).toBe(true);
      expect(isInvocationSurfaceFile(p(".claude", "skills", "aidlc", "SKILL.md"))).toBe(true);
      expect(isInvocationSurfaceFile(p(".codex", "config.toml"))).toBe(true);
      expect(isInvocationSurfaceFile(p(".claude", "settings.json"))).toBe(true);
    }
    expect(isInvocationSurfaceFile("install.ts")).toBe(false);
    expect(isInvocationSurfaceFile("AGENTS.md")).toBe(true);
    expect(isInvocationSurfaceFile("README")).toBe(false);
  });

  test("native build compiles, gates, and runs version plus a delegate from an isolated project", () => {
    const root = tempDirectory("native");
    const outDir = join(root, "binaries");
    const releaseDir = join(root, "release");
    const result = runBuild(outDir);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);

    const doc = readResults(outDir);
    expect(doc.expectedVersion).toBe(AIDLC_VERSION);
    const native = nativeResult(doc);
    expect(existsSync(native.artifact)).toBe(true);
    expect(dirname(native.artifact)).toBe(join(outDir, "native"));
    expect(native.bytes).toBeGreaterThan(10 * 1024 * 1024);
    // Each lazily imported part is a chunk of its own, so a start parses only
    // the parts its command needs. Unsplit, the binary holds no chunk at all.
    const chunks = readFileSync(native.artifact, "latin1").match(/root\/aidlc-[a-z0-9]{8}\.js/g) ?? [];
    expect(new Set(chunks).size).toBeGreaterThan(20);
    for (const harness of [
      "claude",
      "codex",
      "cursor",
      "kiro",
      "kiro-ide",
      "copilot",
      "opencode",
    ]) {
      expect(existsSync(join(dirname(native.artifact), "runtime", harness))).toBe(true);
    }
    const stagedRunner = readFileSync(
      join(
        dirname(native.artifact),
        "runtime",
        "claude",
        ".claude",
        "skills",
        "aidlc-code-generation",
        "SKILL.md",
      ),
      "utf-8",
    );
    expect(stagedRunner).toContain(
      "aidlc engine orchestrate next --stage code-generation --single",
    );
    expect(stagedRunner).not.toContain("bun .claude/tools/aidlc-orchestrate.ts");

    // A core hook runs from the executable itself: a changed copy in the runtime folder is not the one that runs.
    const runtimeHook = join(dirname(native.artifact), "runtime", "claude", ".claude", "hooks", "aidlc-validate-state.ts");
    const packagedHook = readFileSync(runtimeHook, "utf-8");
    const runtimeCopyRan = join(root, "runtime-copy-ran");
    writeFileSync(runtimeHook, `require("node:fs").writeFileSync(${JSON.stringify(runtimeCopyRan)}, "x");\n${packagedHook}`);
    const hookProject = join(root, "hook-project");
    mkdirSync(join(hookProject, ".git"), { recursive: true });
    const hook = spawnSync(native.artifact, ["engine", "hook", "validate-state"], {
      cwd: hookProject,
      env: { ...process.env, CLAUDE_PROJECT_DIR: hookProject },
      input: JSON.stringify({ hook_event_name: "PreCompact", cwd: hookProject, session_id: "t238-built-in-hook" }),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    writeFileSync(runtimeHook, packagedHook);
    expect(hook.status, `${hook.stdout}${hook.stderr}`).toBe(0);
    expect(existsSync(join(hookProject, "aidlc", "spaces", "default", "intents", ".aidlc-engine", "hooks-health", "validate-state.last"))).toBe(true);
    expect(existsSync(runtimeCopyRan)).toBe(false);
    // The built-in guards keep the records, the installed hooks and the executable they run from closed to a tool call.
    const writeTo = (path: string) => spawnSync(native.artifact, ["engine", "hook", "guard-tool-call"], {
      cwd: hookProject,
      env: { ...process.env, CLAUDE_PROJECT_DIR: hookProject },
      input: JSON.stringify({
        hook_event_name: "PreToolUse", cwd: hookProject, session_id: "t238-built-in-hook", tool_name: "Write", tool_input: { file_path: path, content: "x" },
      }),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const written = writeTo(join(hookProject, "src", "app.ts"));
    expect(written.status, `${written.stdout}${written.stderr}`).toBe(0);
    for (const path of [join(hookProject, "aidlc", ".aidlc-engine", "sessions", "planted.json"), runtimeHook, native.artifact]) {
      const refused = writeTo(path);
      expect(refused.status, `${path}: ${refused.stdout}${refused.stderr}`).toBe(2);
      expect(refused.stdout, path).toContain("AIDLC runtime records and hooks belong to the harness");
    }

    const version = gate(native, "version");
    expect(version.ok).toBe(true);
    expect(version.actual).toBe(AIDLC_VERSION);

    const delegatePluginSync = gate(native, "delegate-plugin-sync");
    expect(delegatePluginSync.ok).toBe(true);
    expect(delegatePluginSync.actual).toBe("plugin sync complete: 0 plugin(s)");
    expect(delegatePluginSync.stderr).not.toContain("Cannot find module");
    expect(delegatePluginSync.stderr).not.toContain("/$bunfs/");

    for (const name of [
      "runtime-assets",
      "sensor-list",
      "run-sensors",
      "graph-compile-check",
      "packaged-runtime-immutable",
      "validate-outputs",
      "runner-check",
      "stage-table-check",
      "scope-table-check",
      "runtime-codex",
      "runtime-cursor",
      "runtime-kiro",
      "runtime-kiro-ide",
      "runtime-copilot",
      "runtime-opencode",
      "harness-probe-kiro",
      "harness-probe-copilot",
      "harness-probe-opencode",
      "compiled-kiro-new-work-routing",
      "plugin-select",
      "real-plugin-sync",
      "plugin-authoring",
      "conductor-persona",
      "workspace-global-flags",
      "bolt-reentry",
      "swarm-reentry",
      "pathless-next-env-scope",
      "native-directive-invocation",
      "pathless-park",
      "pathless-single-audit",
      "hook-validate-state",
      "hook-review-freeze",
      "statusline",
      "adapter-codex-validate-state",
      "adapter-cursor-validate-state",
      "adapter-copilot-validate-state",
      "adapter-copilot-2.8.0-project-validate-state",
      "native-hook-ignores-project-copy",
      "native-adapter-ignores-project-copy",
      "native-hook-rejects-escaped-distribution",
      "native-statusline-uses-project-copy",
      "routed-project-dir",
      "bun-compiled-parity",
      "final-layout-config-dry-run",
      "final-layout-doctor-json",
      "final-layout-versions-list",
      "final-layout-plugin-list",
      "final-layout-unix-completions",
    ]) {
      expect(gate(native, name).ok, name).toBe(true);
    }

    expect(gate(native, "harness-probe-copilot").stdout).toContain(
      ".github/hooks/aidlc.json present (hook wiring)",
    );
    expect(gate(native, "harness-probe-opencode").stdout).toContain(
      "opencode.json or opencode.jsonc present",
    );

    const delegateDoctorData = gate(native, "delegate-doctor-data");
    expect(delegateDoctorData.ok).toBe(true);
    expect(delegateDoctorData.stdout).toContain("AI-DLC doctor");
    expect(delegateDoctorData.stdout).toMatch(/Schema validation: \d+\/\d+ stages validated/);
    expect(delegateDoctorData.stdout).not.toContain("Schema validation: 0/0");
    expect(`${delegateDoctorData.stdout ?? ""}${delegateDoctorData.stderr ?? ""}`).not.toMatch(
      /Cannot find module|\/\$bunfs\/|uv_spawn ['"]bun['"]/,
    );

    // A fresh empty directory, not the shared host tmp root: the binary scans
    // its cwd for workspace detection, so tmpdir()'s accumulated litter made
    // this spawn's duration hostage to host state (observed 0.09s clean vs
    // 4.8s+ with ~50k entries, breaching the cap under parallel load).
    const rerun = spawnSync(native.artifact, ["version"], {
      cwd: tempDirectory("rerun"),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(rerun.status).toBe(0);
    expect(stampedVersion(rerun.stdout ?? "")).toBe(AIDLC_VERSION);

    const pluginFixture = mkdtempSync(join(tmpdir(), "aidlc-t238-plugin-empty-"));
    try {
      const registry = join(pluginFixture, "installed_plugins.json");
      const settings = join(pluginFixture, "settings.json");
      writeFileSync(join(pluginFixture, "package.json"), "{}\n");
      // Plugin sync runs only in an AI-DLC project; a spaces folder is the least that makes one.
      mkdirSync(join(pluginFixture, "aidlc", "spaces"), { recursive: true });
      writeFileSync(registry, '{"version":2,"plugins":{}}\n');
      writeFileSync(settings, '{"enabledPlugins":{}}\n');
      const pluginSync = spawnSync(native.artifact, ["engine", "plugin", "sync"], {
        cwd: pluginFixture,
        encoding: "utf-8",
        env: {
          ...process.env,
          AIDLC_HARNESS_DIR: ".claude",
          AIDLC_CLAUDE_PLUGIN_REGISTRY: registry,
          AIDLC_CLAUDE_SETTINGS: settings,
        },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(pluginSync.status).toBe(0);
      expect(pluginSync.stdout ?? "").toBe("plugin sync complete: 0 plugin(s)\n");
      expect(`${pluginSync.stdout ?? ""}${pluginSync.stderr ?? ""}`).not.toContain("Cannot find module");
      expect(`${pluginSync.stdout ?? ""}${pluginSync.stderr ?? ""}`).not.toContain("/$bunfs/");
    } finally {
      cleanupTestProject(pluginFixture);
    }

    // Reuse this build to exercise orchestrate's compiled sibling dispatch.
    // Empty PATH means neither a Bun fallback nor a global aidlc can satisfy it.
    // Each initial next response must already contain the real config result.
    const configProject = createTestProject();
    tempDirs.push(configProject);
    cpSync(
      join(dirname(native.artifact), "runtime", "claude", ".claude"),
      join(configProject, ".claude"),
      { recursive: true },
    );
    seedStateFile(configProject, "state-brownfield-feature.md");
    const configState = seededStateFile(configProject);
    const beforeConfig = readFileSync(configState, "utf-8");
    expect(beforeConfig).toContain("- **Depth**: Standard");
    const workflowRows = (state: string): string[] | null =>
      state.match(/^(- \*\*(?:Current Stage|In Progress|Lifecycle Phase|Status)\*\*:.*|- \[[^\]]\].*)$/gm);
    let stateAfterSet = beforeConfig;
    for (const [args, output] of [
      [["set", "depth", "minimal"], "Depth changed: Standard -> Minimal"],
      [["get", "depth"], "\n\nMinimal"],
      [["list", "--json"], '"depth":"Minimal"'],
    ] as const) {
      const configured = spawnSync(native.artifact, [
        "engine", "orchestrate", "next", "config", ...args,
        "--project-dir", configProject,
      ], {
        cwd: configProject,
        encoding: "utf-8",
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: "",
          AIDLC_PROJECT_DIR: configProject,
          CLAUDE_PROJECT_DIR: configProject,
          AIDLC_HARNESS_DIR: ".claude",
          AIDLC_HARNESS_NAME: "claude",
          AIDLC_INSTALL_ROOT: join(root, "typed-config-install"),
          AIDLC_STOP_HOOK_PROBE: "0",
          AIDLC_ROUTE_CHECK: "0",
        },
      });
      const captured = `${configured.stdout ?? ""}${configured.stderr ?? ""}`;
      expect(configured.error, captured).toBeUndefined();
      expect(configured.status, captured).toBe(0);
      const directive = JSON.parse(configured.stdout ?? "") as { kind: string; message: string };
      expect(directive.kind, captured).toBe("print");
      expect(directive.message).toContain(output);
      const afterConfig = readFileSync(configState, "utf-8");
      expect(afterConfig).toContain("- **Depth**: Minimal");
      expect(workflowRows(afterConfig)).toEqual(workflowRows(beforeConfig));
      if (args[0] === "set") stateAfterSet = afterConfig;
      else expect(afterConfig).toBe(stateAfterSet);
    }

    // A repository's own `.env` and `bunfig.toml` stay the repository's: the
    // engine neither loads the one into its environment nor runs the other's
    // preload, whatever folder a command runs in. A shell-set value still wins
    // (the `--show` source then reads `env`), so this probes the file only.
    const preloadMarker = join(configProject, "preload-ran");
    writeFileSync(join(configProject, ".env"), "AWS_AIDLC_DEFAULT_SCOPE=workshop\n");
    writeFileSync(
      join(configProject, "preload.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(preloadMarker)}, "");\n`,
    );
    writeFileSync(join(configProject, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    const inClone = spawnSync(native.artifact, ["config", "flags", "--show", "--json"], {
      cwd: configProject,
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, AIDLC_INSTALL_ROOT: join(root, "typed-config-install") },
    });
    const cloneCaptured = `${inClone.stdout ?? ""}${inClone.stderr ?? ""}`;
    expect(inClone.error, cloneCaptured).toBeUndefined();
    expect(inClone.status, cloneCaptured).toBe(0);
    const shown = JSON.parse(inClone.stdout ?? "") as { data: { sources: Record<string, string> } };
    expect(shown.data.sources.AWS_AIDLC_DEFAULT_SCOPE, cloneCaptured).toBe("shipped default");
    expect(existsSync(preloadMarker), "the repository's bunfig preload ran inside the engine").toBe(false);
    for (const name of [".env", "preload.ts", "bunfig.toml"]) rmSync(join(configProject, name), { force: true });

    const doctor = spawnSync(native.artifact, ["doctor"], {
      cwd: tempDirectory("rerun"),
      encoding: "utf-8",
      env: { ...process.env, PATH: "", AIDLC_INSTALL_ROOT: join(root, "doctor-install") },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(doctor.status === 0 || doctor.status === 1).toBe(true);
    expect(doctor.stdout ?? "").toContain("AI-DLC doctor");
    expect(`${doctor.stdout ?? ""}${doctor.stderr ?? ""}`).not.toMatch(
      /Cannot find module|\/\$bunfs\/|uv_spawn ['"]bun['"]/,
    );

    const pluginDoctorProject = createTestProject();
    tempDirs.push(pluginDoctorProject);
    cpSync(
      join(dirname(native.artifact), "runtime", "claude", ".claude"),
      join(pluginDoctorProject, ".claude"),
      { recursive: true },
    );
    writeFileSync(
      join(pluginDoctorProject, ".claude", "scopes", "doctor-probe-scope.md"),
      [
        "---",
        "name: doctor-probe-scope",
        "plugin: doctor-probe",
        "depth: Standard",
        "description: Doctor probe plugin scope",
        "keywords:",
        "  - doctor-probe-scope",
        "---",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(pluginDoctorProject, ".claude", "tools", "doctor-probe-doctor.ts"),
      'process.stdout.write(JSON.stringify({checks:[{pass:true,label:"native plugin check ran"}]}));\n',
    );
    const pluginDoctor = spawnSync(native.artifact, ["doctor", "--verbose", "--project-dir", pluginDoctorProject], {
      cwd: pluginDoctorProject,
      encoding: "utf-8",
      env: { ...process.env, PATH: "", AIDLC_INSTALL_ROOT: join(root, "plugin-doctor-install") },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const pluginDoctorOutput = `${pluginDoctor.stdout ?? ""}${pluginDoctor.stderr ?? ""}`;
    expect(pluginDoctorOutput).toContain("ok    Plugin check (doctor-probe): native plugin check ran");
    expect(pluginDoctorOutput).not.toContain("returned exit code 2");

    const projectHookProject = createTestProject();
    tempDirs.push(projectHookProject);
    cpSync(
      join(dirname(native.artifact), "runtime", "claude", ".claude"),
      join(projectHookProject, ".claude"),
      { recursive: true },
    );
    writeFileSync(
      join(projectHookProject, ".claude", "hooks", "aidlc-team-guard.ts"),
      "export async function run(): Promise<number> {\n  return 2;\n}\n",
    );
    const projectHookSettings = join(projectHookProject, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(projectHookSettings, "utf-8")) as {
      hooks: Record<string, unknown[]>;
    };
    settings.hooks.PreToolUse.push({
      matcher: "mcp__github__projects_write",
      hooks: [{ type: "command", command: "aidlc engine hook team-guard" }],
    });
    writeFileSync(projectHookSettings, `${JSON.stringify(settings, null, 2)}\n`);
    const projectHookEnv = { ...process.env, PATH: "", AIDLC_INSTALL_ROOT: join(root, "project-hook-install") };
    const projectHookRun = spawnSync(native.artifact, ["engine", "hook", "team-guard"], {
      cwd: projectHookProject,
      encoding: "utf-8",
      input: "{}",
      env: { ...projectHookEnv, CLAUDE_PROJECT_DIR: projectHookProject },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(projectHookRun.status, `${projectHookRun.stdout ?? ""}${projectHookRun.stderr ?? ""}`).toBe(1);
    const projectHookDoctor = spawnSync(native.artifact, ["doctor", "--verbose", "--project-dir", projectHookProject], {
      cwd: projectHookProject,
      encoding: "utf-8",
      env: projectHookEnv,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const projectHookOutput = `${projectHookDoctor.stdout ?? ""}${projectHookDoctor.stderr ?? ""}`;
    expect(projectHookOutput).toContain(
      "fail  aidlc-team-guard.ts is not in this install's runtime: `aidlc engine hook team-guard` exits 1 without running it",
    );
    expect(projectHookOutput).not.toContain("aidlc-team-guard.ts present");
    expect(projectHookOutput).toContain("ok    aidlc-write-audit-log.ts present");

    const utility = spawnSync(BUN, [UTILITY_TS, "version"], {
      cwd: tempDirectory("rerun"),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(utility.status).toBe(0);
    expect(stampedVersion(utility.stdout ?? "")).toBe(AIDLC_VERSION);

    const packaged = spawnSync(BUN, [
      PACKAGE_RELEASE_SCRIPT,
      "--binaries",
      outDir,
      "--output",
      releaseDir,
    ], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_COMPILE_TIMEOUT_MS),
      env: { ...process.env, SOURCE_DATE_EPOCH: "1784246400" },
    });
    expect(packaged.status, `${packaged.stdout ?? ""}${packaged.stderr ?? ""}`).toBe(0);
    const releaseManifest = JSON.parse(
      readFileSync(join(releaseDir, "version.json"), "utf-8"),
    ) as {
      version: string;
      distributions: Array<{ name: string }>;
      assets: Array<{
        name: string;
        kind: string;
        verification?: { status: string; mode: string };
      }>;
    };
    expect(
      releaseManifest.assets.find((asset) => asset.kind === "binary")?.verification,
    ).toEqual(expect.objectContaining({
      status: "VERIFIED",
      mode: "full-runtime",
    }));
    expect(releaseManifest.assets.filter((asset) => asset.kind === "runtime")).toEqual([
      expect.objectContaining({ name: releaseRuntimeAsset(AIDLC_VERSION) }),
    ]);
    expect(legacy28ManifestError(releaseManifest)).toBeUndefined();
    const copyRuntimeName = releaseCopyRuntimeAsset(AIDLC_VERSION);
    const copyRuntimePath = join(releaseDir, copyRuntimeName);
    expect(releaseManifest.assets.some((asset) => asset.name === copyRuntimeName)).toBe(false);
    expect(readFileSync(join(releaseDir, "checksums.txt"), "utf-8"))
      .not.toContain(copyRuntimeName);
    expect(readFileSync(`${copyRuntimePath}.sha256`, "utf-8")).toBe(
      `${digest(copyRuntimePath)}  ${copyRuntimeName}\n`,
    );
    expect(releaseManifest.assets.some((asset) => asset.kind === "data")).toBe(false);
    const runtimeChannels = mkdtempSync(join(tmpdir(), "aidlc-t238-runtime-channels-"));
    try {
      const copyRoot = join(runtimeChannels, "copy");
      const nativeRoot = join(runtimeChannels, "native");
      extractTarGz(
        copyRuntimePath,
        copyRoot,
      );
      extractTarGz(
        join(releaseDir, releaseRuntimeAsset(AIDLC_VERSION)),
        nativeRoot,
      );
      for (const distribution of releaseManifest.distributions.map(({ name }) => name)) {
        const copyHarnessRoot = join(copyRoot, "runtime", distribution);
        const nativeHarnessRoot = join(nativeRoot, "runtime", distribution);
        const copyFiles = invocationSurfaceFiles(copyHarnessRoot);
        const nativeFiles = invocationSurfaceFiles(nativeHarnessRoot);
        const copyText = copyFiles
          .map((path) => readFileSync(join(copyHarnessRoot, path), "utf-8"))
          .join("\n");
        expect(copyText, distribution).toMatch(/\bbun\s+[^\n]*aidlc\.ts\b/);
        for (const path of copyFiles) {
          expect(readFileSync(join(copyHarnessRoot, path), "utf-8"), `${distribution}/${path}`)
            .not.toMatch(/\baidlc engine\b/);
        }
        for (const path of nativeFiles) {
          expect(readFileSync(join(nativeHarnessRoot, path), "utf-8"), `${distribution}/${path}`)
            .not.toMatch(/\bbun\s+[^\n]*\.ts\b/);
        }
      }
      const copySettingsText = readFileSync(
        join(copyRoot, "runtime", "claude", ".claude", "settings.json"),
        "utf-8",
      );
      const nativeSettingsText = readFileSync(
        join(nativeRoot, "runtime", "claude", ".claude", "settings.json"),
        "utf-8",
      );
      // AI-DLC's status line ships in harness.json, never in a settings file
      // Claude Code reads (#1407); each channel carries its own command there.
      const shippedStatusLine = (root: string) => (JSON.parse(readFileSync(
        join(root, "runtime", "claude", ".claude", "tools", "data", "harness.json"),
        "utf-8",
      )) as { statusLine: { command: string } }).statusLine;
      expect(JSON.parse(copySettingsText).statusLine).toBeUndefined();
      expect(JSON.parse(nativeSettingsText).statusLine).toBeUndefined();
      expect(shippedStatusLine(copyRoot).command).toBe(
        withCopyLaunchOptions('bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine statusline'),
      );
      expect(copySettingsText).not.toContain('"command": "aidlc engine');
      expect(shippedStatusLine(nativeRoot).command).toBe("aidlc engine statusline");
      expect(nativeSettingsText).not.toContain('"command": "bun ');
      // A copy-channel user copies runtime/<harness>/ over the project, so the
      // copy runtime carries no file the team's editor owns. Config merges the
      // VS Code setting from the native runtime instead.
      expect(existsSync(join(copyRoot, "runtime", "copilot", ".vscode"))).toBe(false);
      expect(existsSync(join(nativeRoot, "runtime", "copilot", ".vscode", "settings.json"))).toBe(true);
      // Nor the team's memory files or the person's chosen space, so a copy
      // upgrade keeps the practices the team affirmed and the space they chose.
      // The native runtime still ships them: config creates them only when absent.
      const kept = [
        join("aidlc", "spaces", "default", "memory", "team.md"),
        join("aidlc", "spaces", "default", "memory", "project.md"),
        join("aidlc", "active-space"),
      ];
      // A copy starts with no MCP servers; the shipped list rides in the
      // harness folder. The native runtime ships the file for config.
      expect(existsSync(join(copyRoot, "runtime", "claude", ".mcp.json"))).toBe(false);
      expect(existsSync(join(copyRoot, "runtime", "claude", ".claude", "tools", "data", "root-blocks", ".mcp.json"))).toBe(true);
      expect(existsSync(join(nativeRoot, "runtime", "claude", ".mcp.json"))).toBe(true);
      for (const distribution of ["claude", "copilot"]) {
        for (const path of kept) {
          expect(existsSync(join(copyRoot, "runtime", distribution, path)), `${distribution}/${path}`).toBe(false);
          expect(existsSync(join(nativeRoot, "runtime", distribution, path)), `${distribution}/${path}`).toBe(true);
        }
        expect(existsSync(join(copyRoot, "runtime", distribution, "aidlc", "spaces", "default", "memory", "org.md"))).toBe(true);
      }
      // Nor the team's .gitignore or AGENTS.md: AI-DLC's part of each ships in
      // the harness folder, and config or the engine adds it to the team's file.
      for (const [distribution, harnessDir, markers] of [
        ["claude", ".claude", ["gitignore"]],
        ["copilot", ".aidlc", ["gitignore", "agents"]],
      ] as const) {
        for (const path of [".gitignore", "AGENTS.md"]) {
          expect(existsSync(join(copyRoot, "runtime", distribution, path)), `${distribution}/${path}`).toBe(false);
        }
        for (const marker of markers) {
          const block = join("tools", "data", "root-blocks", marker);
          expect(existsSync(join(copyRoot, "runtime", distribution, harnessDir, block)), `${distribution}/${block}`).toBe(true);
        }
        expect(existsSync(join(nativeRoot, "runtime", distribution, ".gitignore"))).toBe(true);
      }
      const upgraded = join(runtimeChannels, "upgraded-project");
      const teamFiles = new Map([
        [kept[0], "# Team practices\n\n- Affirmed: trunk-based development\n"],
        [kept[1], "# Project rules\n\n- Learned: run the linter before review\n"],
        [kept[2], "payments\n"],
        [".gitignore", "node_modules\n.env\nsecrets/\n"],
        ["AGENTS.md", "# Shop\n\nOur own notes for agents.\n"],
        [".mcp.json", '{\n  "mcpServers": {\n    "ours": { "command": "our-server" }\n  }\n}\n'],
      ]);
      for (const [path, body] of teamFiles) {
        mkdirSync(dirname(join(upgraded, path)), { recursive: true });
        writeFileSync(join(upgraded, path), body);
      }
      cpSync(join(copyRoot, "runtime", "claude"), upgraded, { recursive: true });
      cpSync(join(copyRoot, "runtime", "copilot"), upgraded, { recursive: true });
      for (const [path, body] of teamFiles) {
        expect(readFileSync(join(upgraded, path), "utf-8"), path).toBe(body);
      }
      // The team's secrets file stays ignored, so `git add -A` never picks it up.
      writeFileSync(join(upgraded, ".env"), "API_KEY=team-secret\n");
      expect(spawnSync("git", ["init", "-q"], { cwd: upgraded }).status).toBe(0);
      expect(spawnSync("git", ["check-ignore", "-q", ".env"], { cwd: upgraded }).status).toBe(0);

      // A Kiro project that later takes the Claude copy keeps Kiro's per-machine
      // files ignored: the copy leaves .gitignore alone, and the next session
      // start adds Claude's lines beside Kiro's.
      const kiroThenClaude = join(runtimeChannels, "kiro-then-claude");
      mkdirSync(kiroThenClaude);
      writeFileSync(join(kiroThenClaude, ".gitignore"), "node_modules\n");
      const sessionStart = (harnessDir: string): void => {
        const started = spawnSync(BUN, [join(kiroThenClaude, harnessDir, "hooks", "aidlc-session-start.ts")], {
          cwd: kiroThenClaude,
          input: "{}",
          encoding: "utf-8",
          env: { ...process.env, CLAUDE_PROJECT_DIR: kiroThenClaude },
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        });
        expect(started.status, `${harnessDir}: ${started.stdout}${started.stderr}`).toBe(0);
      };
      cpSync(join(copyRoot, "runtime", "kiro"), kiroThenClaude, { recursive: true });
      sessionStart(".kiro");
      const kiroIgnore = readFileSync(join(kiroThenClaude, ".gitignore"), "utf-8");
      expect(kiroIgnore).toContain("aidlc/.aidlc-turn-counter");
      cpSync(join(copyRoot, "runtime", "claude"), kiroThenClaude, { recursive: true });
      expect(readFileSync(join(kiroThenClaude, ".gitignore"), "utf-8")).toBe(kiroIgnore);
      sessionStart(".claude");
      expect(readFileSync(join(kiroThenClaude, ".gitignore"), "utf-8")).toStartWith("node_modules\n");
      expect(spawnSync("git", ["init", "-q"], { cwd: kiroThenClaude }).status).toBe(0);
      for (const path of ["aidlc/.aidlc-turn-counter", "aidlc/.aidlc-readonly-latch", ".claude/settings.local.json"]) {
        expect(spawnSync("git", ["check-ignore", "-q", path], { cwd: kiroThenClaude }).status, path).toBe(0);
      }

      const manualProject = join(runtimeChannels, "manual-project");
      cpSync(join(copyRoot, "runtime", "claude"), manualProject, { recursive: true });
      const manualStatusline = spawnSync(BUN, [
        join(manualProject, ".claude", "tools", "aidlc.ts"),
        "engine",
        "statusline",
      ], {
        cwd: manualProject,
        encoding: "utf-8",
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: manualProject,
          PATH: "",
        },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(
        manualStatusline.status,
        `${manualStatusline.stdout ?? ""}${manualStatusline.stderr ?? ""}`,
      ).toBe(0);
      expect(manualStatusline.stdout ?? "").toBe("[AIDLC] ready\n");
      expect(`${manualStatusline.stdout ?? ""}${manualStatusline.stderr ?? ""}`).not.toMatch(
        /uv_spawn ['"]aidlc['"]|aidlc: (?:command )?not found|ENOENT.*aidlc/,
      );
    } finally {
      cleanupTestProject(runtimeChannels);
    }
    writeFileSync(
      join(releaseDir, "aidlc-release.intoto.jsonl"),
      "aidlc-test-release-provenance\n",
    );

    const installFixture = mkdtempSync(join(tmpdir(), "aidlc-t238-install-"));
    try {
      const home = join(installFixture, "home");
      const installRoot = join(home, ".local", "share", "aidlc");
      const binDir = join(home, ".local", "bin");
      const profile = join(home, ".profile");
      const project = join(installFixture, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(join(project, ".git"), { recursive: true });
      writeFileSync(profile, "# user profile\n");
      const env = {
        ...process.env,
        HOME: home,
        AIDLC_INSTALL_ROOT: installRoot,
        AIDLC_BIN_DIR: binDir,
        AIDLC_GH_BIN: join(REPO_ROOT, "tests", "fixtures", "bin", "gh"),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      };
      const outsideProfileDir = join(installFixture, "outside-profile");
      const linkedProfileDir = join(home, "linked-profile");
      mkdirSync(outsideProfileDir, { recursive: true });
      symlinkSync(relative(home, outsideProfileDir), linkedProfileDir);
      const escapedProfile = spawnSync(native.artifact, [
        "system",
        "lifecycle",
        "install-profile",
        "--profile",
        join(linkedProfileDir, ".profile"),
        "--bin-dir",
        binDir,
        "--quiet",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(escapedProfile.status).toBe(4);
      expect(escapedProfile.stdout ?? "").toContain(
        "profile path must be inside the target user's home directory",
      );
      expect(existsSync(join(outsideProfileDir, ".profile"))).toBe(false);

      const invalidRoot = join(installFixture, "invalid-destination-install");
      const invalidDestination = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--from",
        releaseDir,
        "--offline",
        "--quiet",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env: {
          ...env,
          AIDLC_INSTALL_ROOT: invalidRoot,
          AIDLC_BIN_DIR: "relative-bin",
        },
      });
      expect(invalidDestination.status).toBe(4);
      expect(invalidDestination.stdout ?? "").toContain("AIDLC_BIN_DIR must be an absolute path");
      expect(existsSync(invalidRoot)).toBe(false);

      const obsoleteHarness = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--harness",
        "claude",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(obsoleteHarness.status).toBe(2);

      // The remaining checks exercise install.sh, Homebrew, and POSIX profiles.
      if (process.platform === "win32") {
        retainVerifiedNativeLayout(native.artifact);
        return;
      }

      const managerRoot = join(installFixture, "manager");
      const managerBin = join(managerRoot, "Cellar", "aidlc", "1.0.0", "bin");
      const managerCommandDir = join(managerRoot, "prefix", "bin");
      const managerInstallRoot = join(installFixture, "manager-refusal-install");
      mkdirSync(managerBin, { recursive: true });
      mkdirSync(managerCommandDir, { recursive: true });
      writeFileSync(join(managerBin, "aidlc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      symlinkSync(
        relative(managerCommandDir, join(managerBin, "aidlc")),
        join(managerCommandDir, "aidlc"),
      );
      const managerEnv: NodeJS.ProcessEnv = {
        ...env,
        AIDLC_INSTALL_ROOT: managerInstallRoot,
        PATH: `${managerCommandDir}:${process.env.PATH ?? ""}`,
      };
      delete managerEnv.AIDLC_BIN_DIR;
      const managerOwned = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--from",
        releaseDir,
        "--offline",
        "--quiet",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env: managerEnv,
      });
      expect(managerOwned.status).toBe(4);
      expect(managerOwned.stdout ?? "").toContain("brew upgrade aidlc");
      expect(existsSync(managerInstallRoot)).toBe(false);

      const install = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--from",
        releaseDir,
        "--offline",
        "--profile",
        profile,
        "--json",
        "--no-color",
        "--yes",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(install.status, `${install.stdout ?? ""}${install.stderr ?? ""}`).toBe(0);
      expect(JSON.parse(install.stdout ?? "")).toEqual(expect.objectContaining({
        schemaVersion: 1,
        ok: true,
        code: 0,
        data: expect.objectContaining({
          version: AIDLC_VERSION,
          runtime: "all-harnesses",
          profile,
        }),
      }));
      const quietInstall = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--from",
        releaseDir,
        "--offline",
        "--quiet",
        "--no-color",
        "--yes",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(
        quietInstall.status,
        `${quietInstall.stdout ?? ""}${quietInstall.stderr ?? ""}`,
      ).toBe(0);
      expect((quietInstall.stdout ?? "").trim().split("\n")).toHaveLength(1);
      expect(quietInstall.stdout ?? "").toContain(`installed AI-DLC ${AIDLC_VERSION}`);
      expect(`${quietInstall.stdout ?? ""}${quietInstall.stderr ?? ""}`).not.toContain("\u001b[");

      const humanInstall = spawnSync("sh", [
        join(releaseDir, "install.sh"),
        "--from",
        releaseDir,
        "--offline",
        "--no-color",
        "--yes",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(
        humanInstall.status,
        `${humanInstall.stdout ?? ""}${humanInstall.stderr ?? ""}`,
      ).toBe(0);
      // The one catalogue path a person adds to Claude Code or Codex, printed to copy.
      const catalogue = join(realpathSync(installRoot), "plugins");
      expect(humanInstall.stdout ?? "").toContain(
        `PASS installed AI-DLC ${AIDLC_VERSION} with all harness runtimes\n` +
          `Plugin marketplace for Claude Code and Codex: ${catalogue} (add it once; updates keep it current)\n`,
      );
      expect(existsSync(join(catalogue, ".claude-plugin", "marketplace.json"))).toBe(true);
      expect(`${humanInstall.stdout ?? ""}${humanInstall.stderr ?? ""}`).not.toContain("\u001b[");

      const profileText = readFileSync(profile, "utf-8");
      expect(profileText).toContain("# user profile");
      expect(profileText).toContain("# BEGIN AI-DLC:PATH");
      expect(profileText).toContain(`export PATH="${binDir}:$PATH"`);
      const installedBinary = join(binDir, "aidlc");
      expect(existsSync(installedBinary)).toBe(true);

      const config = spawnSync(installedBinary, [
        "config",
        "--project-dir",
        project,
        "--harness",
        "claude",
        "--mcp",
        "none",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(config.status, `${config.stdout ?? ""}${config.stderr ?? ""}`).toBe(0);
      expect(existsSync(join(project, ".claude", "tools", "data", "aidlc-manifest.json"))).toBe(true);

      const installedDoctor = spawnSync(installedBinary, [
        "doctor",
        "--verbose",
        "--project-dir",
        project,
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(
        installedDoctor.status,
        `${installedDoctor.stdout ?? ""}${installedDoctor.stderr ?? ""}`,
      ).toBe(0);
      expect(installedDoctor.stdout ?? "").toContain("Installed runtime");
      expect(installedDoctor.stdout ?? "").toContain("Transaction staging: no abandoned directories");
      expect(installedDoctor.stdout ?? "").toContain("Project pin registry: no stale registrations");
      expect(installedDoctor.stdout ?? "").toContain(
        "Native command trust: host hooks and permission entries select the installed `aidlc` command",
      );
      expect(installedDoctor.stdout ?? "").not.toContain("wires no aidlc-*.ts hooks");

      const quietDoctor = spawnSync(installedBinary, [
        "doctor",
        "--project-dir",
        project,
        "--quiet",
      ], {
        cwd: project,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        env,
      });
      expect(quietDoctor.status, `${quietDoctor.stdout ?? ""}${quietDoctor.stderr ?? ""}`).toBe(0);
      expect((quietDoctor.stdout ?? "").trim().split("\n")).toHaveLength(1);
      expect(quietDoctor.stdout ?? "").toMatch(/^\d+ passed, \d+ warnings, 0 failed\n$/);
    } finally {
      cleanupTestProject(installFixture);
    }
    // Publish only after every applicable native-layout check has passed.
    retainVerifiedNativeLayout(native.artifact);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("package-release emits one asset when native and the explicit host target match", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t238-release-dedupe-"));
    try {
      const binaries = join(root, "binaries");
      const output = join(root, "release");
      const hostTarget = targetTriple();
      const binaryName = process.platform === "win32" ? "aidlc.exe" : "aidlc";
      const bytes = Buffer.from("identical host binary\n", "utf-8");
      for (const directoryName of ["native", hostTarget]) {
        const directory = join(binaries, directoryName);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, binaryName), bytes);
      }

      const packaged = spawnSync(
        BUN,
        [
          PACKAGE_RELEASE_SCRIPT,
          "--binaries",
          binaries,
          "--output",
          output,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf-8",
          timeout: remainingOperationTimeoutMs(NATIVE_COMPILE_TIMEOUT_MS),
          env: { ...process.env, SOURCE_DATE_EPOCH: "1784246400" },
        },
      );
      expect(
        packaged.status,
        `${packaged.stdout ?? ""}${packaged.stderr ?? ""}`,
      ).toBe(0);

      const manifest = JSON.parse(
        readFileSync(join(output, "version.json"), "utf-8"),
      ) as {
        assets: Array<{ name: string; kind: string; target?: string }>;
      };
      const binaryAssets = manifest.assets.filter((asset) => asset.kind === "binary");
      const expectedName =
        `aidlc-${hostTarget}${process.platform === "win32" ? ".exe" : ""}`;
      expect(binaryAssets).toEqual([
        expect.objectContaining({
          name: expectedName,
          target: hostTarget,
        }),
      ]);
      expect(new Set(manifest.assets.map((asset) => asset.name)).size).toBe(
        manifest.assets.length,
      );
      expect(readdirSync(output).filter((name) => name === expectedName)).toEqual([
        expectedName,
      ]);
      expect(readFileSync(join(output, "install.sh"), "utf-8")).toContain(
        `PACKAGED_VERSION='${AIDLC_VERSION}'`,
      );
      expect(readFileSync(join(output, "install.ps1"), "utf-8")).toContain(
        `$PackagedVersion = '${AIDLC_VERSION}'`,
      );
      // The runtime's plugins/ folder is one catalogue of AI-DLC's own plugins
      // a person adds once; no plugin in it carries a catalogue of its own.
      const copy = join(root, "copy-runtime");
      extractTarGz(join(output, releaseCopyRuntimeAsset(AIDLC_VERSION)), copy);
      const catalogue = JSON.parse(
        readFileSync(join(copy, "plugins", ".claude-plugin", "marketplace.json"), "utf-8"),
      ) as { name: string; plugins: Array<{ name: string; source: string }> };
      expect(catalogue.name).toBe("aidlc-plugins");
      expect(catalogue.plugins).toContainEqual(expect.objectContaining({
        name: "aidlc-test-pro",
        source: "./test-pro/claude",
      }));
      expect(existsSync(join(copy, "plugins", ".agents", "plugins", "marketplace.json"))).toBe(true);
      expect(existsSync(join(copy, "plugins", "test-pro", "claude", ".claude-plugin", "marketplace.json"))).toBe(false);
    } finally {
      cleanupTestProject(root);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("fake entry with wrong version proves the mandatory version gate can fail", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t238-"));
    try {
      const entry = join(root, "fake-aidlc.ts");
      const outDir = join(root, "out");
      writeFileSync(
        entry,
        [
          "#!/usr/bin/env bun",
          "const verb = process.argv[2];",
          "if (verb === \"version\") {",
          "  process.stdout.write(\"aidlc 0.0.0 (runtime 0.0.0)\\n\");",
          "  process.exit(0);",
          "}",
          "if (verb === \"help\" || verb === undefined) {",
          "  process.stdout.write(\"aidlc fake help\\n\");",
          "  process.exit(0);",
          "}",
          "if (verb === \"doctor\") {",
          "  process.stdout.write(\"AI-DLC doctor\\nSchema validation: 33/33 stages validated\\n\");",
          "  process.stderr.write(\"FAIL Cannot find module \\\"/$bunfs/root/data/stage-graph.json\\\": ENOENT: no such file or directory, uv_spawn 'git'\\n\");",
          "  process.stderr.write(\"WARN ENOENT: no such file or directory, uv_spawn 'git'\\n\");",
          "  process.exit(1);",
          "}",
          "process.stderr.write(\"unknown fake command\\n\");",
          "process.exit(2);",
          "",
        ].join("\n"),
        "utf-8",
      );

      const result = runBuild(outDir, {
        AIDLC_BUILD_ENTRY: entry,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("version gate failed");

      const doc = readResults(outDir);
      const native = nativeResult(doc);
      const version = gate(native, "version");
      expect(version.ok).toBe(false);
      expect(version.actual).toBe("0.0.0");
      expect(version.expected).toBe(AIDLC_VERSION);

      const delegatePluginSync = gate(native, "delegate-plugin-sync");
      expect(delegatePluginSync.ok).toBe(false);
      expect(result.stderr).toContain("delegate-plugin-sync gate failed");

      const delegateDoctorData = gate(native, "delegate-doctor-data");
      expect(delegateDoctorData.ok).toBe(false);
      expect(delegateDoctorData.actual).toBe("Cannot find module");
      expect(delegateDoctorData.stderr).toContain(
        "WARN ENOENT: no such file or directory, uv_spawn 'git'",
      );
      expect(result.stderr).toContain("delegate-doctor-data gate failed");
    } finally {
      cleanupTestProject(root);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});
