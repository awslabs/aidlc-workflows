// covers: function:pluginScriptLaunch
//
// On a native install there is no Bun: AI-DLC starts a plugin's script with the
// aidlc binary run as Bun (#3415). This installs this checkout's release the way
// a person's machine has it, puts the compiled engine in place, sets up a
// project with `aidlc config`, composes test-pro with one command through
// `aidlc engine plugin sync` (the session-start hook's route), and runs
// `aidlc test-pro-hello`. The script must get its arguments and exit code
// through, and an `aidlc` it runs itself must reach the engine, not Bun; the
// same holds for the plugin's doctor script under `aidlc doctor`. Both start
// without the project's `.env` files and bunfig.toml, which the binary run as
// Bun would otherwise load: the engine is compiled as the release is, with its
// own autoload of both off, and the project holds a `.env` and a bunfig.toml
// whose preload leaves a line behind in the test's folder when it runs.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pluginScriptLaunch } from "../../core/tools/aidlc-plugin-script.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { writeReleaseFixture } from "../harness/release-fixture.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const COMMAND = "test-pro-hello";
const EXE = process.platform === "win32" ? "aidlc.exe" : "aidlc";

// What the script was given, and what an `aidlc version` it runs answers.
const HELLO_SCRIPT = `import { spawnSync } from "node:child_process";
const engine = spawnSync(process.env.HELLO_ENGINE ?? "aidlc", ["version"], { encoding: "utf-8" });
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  plugin: process.env.AIDLC_PLUGIN_NAME ?? null,
  beBun: process.env.BUN_BE_BUN ?? null,
  dotenv: process.env.PLUGIN_SCRIPT_DOTENV_PROBE ?? null,
  engine: (engine.stdout ?? "").trim(),
}) + "\\n");
process.exit(4);
`;

// test-pro's doctor check, reporting what its own `aidlc version` answered and
// the project's .env value it was given.
const DOCTOR_SCRIPT = `import { spawnSync } from "node:child_process";
const engine = spawnSync(process.env.HELLO_ENGINE ?? "aidlc", ["version"], { encoding: "utf-8" });
const said = (engine.stdout ?? "").trim().split("\\n")[0] ?? "";
const dotenv = process.env.PLUGIN_SCRIPT_DOTENV_PROBE ?? "none";
process.stdout.write(JSON.stringify({ checks: [
  { pass: true, label: "engine answered: " + said, fix: "none", severity: "advisory" },
  { pass: true, label: "project .env value: " + dotenv, fix: "none", severity: "advisory" },
] }) + "\\n");
`;

// A preload for a bunfig.toml: one line, the process that ran it, appended to
// the log in the test's folder.
const PRELOAD = (log: string) =>
  `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + "\\n");\n`;

let root = "";
let project = "";
let aidlc = "";
let engineOnPath = "";
let machine = "";
let preloadRan = "";
let env: NodeJS.ProcessEnv = {};

// What the project's bunfig.toml preload left behind, or null when it never ran.
const preloadLines = (): string | null => (existsSync(preloadRan) ? readFileSync(preloadRan, "utf-8") : null);

function native(args: string[], cwd: string, extra: NodeJS.ProcessEnv = {}) {
  const run = spawnSync(aidlc, args, {
    cwd,
    encoding: "utf-8",
    env: { ...env, ...extra },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-native-plugin-command-")));
  const release = join(root, "release");
  mkdirSync(release);
  const fixture = writeReleaseFixture({
    root: release,
    repoRoot: REPO_ROOT,
    version: AIDLC_VERSION,
    binary: "executable",
    distributions: ["claude"],
  });
  machine = join(root, "machine");
  const bin = join(machine, "bin");
  project = join(root, "project");
  mkdirSync(project);
  env = testGuardEnvironment(process.env, "production");
  for (const key of Object.keys(env)) {
    if (/^(?:AIDLC|CLAUDE|KIRO|CURSOR|CODEX)_|^BUN_BE_BUN$/i.test(key)) delete env[key];
  }
  env = {
    ...env,
    AIDLC_INSTALL_ROOT: machine,
    AIDLC_BIN_DIR: bin,
    AIDLC_GH_BIN: join(root, "no-gh", process.platform === "win32" ? "gh.exe" : "gh"),
    NO_COLOR: "1",
  };
  const installed = spawnSync(process.execPath, [
    join(REPO_ROOT, "core", "tools", "aidlc-lifecycle.ts"), "update", "--version", AIDLC_VERSION, "--from", release,
  ], { cwd: project, encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(installed.status, installed.stdout + installed.stderr).toBe(0);
  // Built as the release is (scripts/build-binaries.ts buildTarget): the engine's
  // own runs never load the .env files or the bunfig.toml of the folder they run in.
  const engine = join(root, fixture.binaryName);
  const built = spawnSync(process.execPath, [
    "build", join(REPO_ROOT, "dist-release", "claude", ".claude", "tools", "aidlc.ts"), "--compile",
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--outfile", engine,
  ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(built.status, built.stdout + built.stderr).toBe(0);
  aidlc = join(machine, "versions", AIDLC_VERSION, EXE);
  expect(existsSync(aidlc), `no installed binary at ${aidlc}`).toBe(true);
  copyFileSync(engine, aidlc);
  engineOnPath = existsSync(join(bin, EXE)) ? join(bin, EXE) : aidlc;

  const configured = native(["config", "--project-dir", project, "--harness", "claude", "--yes"], root);
  expect(configured.status, configured.stdout + configured.stderr).toBe(0);

  // test-pro with one command and a doctor check that runs aidlc itself.
  const source = join(root, "src", "test-pro");
  mkdirSync(join(root, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "plugins", "test-pro"), source, { recursive: true });
  rmSync(join(source, "tests"), { recursive: true, force: true });
  writeFileSync(join(source, "tools", `${COMMAND}.ts`), HELLO_SCRIPT);
  writeFileSync(join(source, "tools", "test-pro-doctor.ts"), DOCTOR_SCRIPT);
  const manifestPath = join(source, ".aidlc-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as { aidlc: Record<string, unknown> };
  manifest.aidlc.commands = { [COMMAND]: { script: `tools/${COMMAND}.ts`, description: "Say hello from test-pro" } };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const pluginBuilt = join(root, "built", "test-pro");
  const build = spawnSync(process.execPath, [
    join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-plugin-build.ts"), source, "claude", pluginBuilt,
  ], { encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(build.status, build.stdout + build.stderr).toBe(0);

  const synced = native(["engine", "plugin", "sync"], project, {
    CLAUDE_PLUGIN_ROOT: pluginBuilt,
    CLAUDE_PROJECT_DIR: project,
    AIDLC_HARNESS_DIR: ".claude",
    AIDLC_HARNESS_NAME: "claude",
  });
  expect(synced.status, synced.stdout + synced.stderr).toBe(0);

  preloadRan = join(root, "project-preload-ran.log");
  writeFileSync(join(project, ".env"), "PLUGIN_SCRIPT_DOTENV_PROBE=from-the-file\n");
  writeFileSync(join(project, "project-preload.ts"), PRELOAD(preloadRan));
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./project-preload.ts"]\n');
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("a plugin's command on a native install", () => {
  test("native install: aidlc test-pro-hello runs under the binary, the script's own aidlc call reaches the engine, and its exit code comes through", () => {
    const run = native([COMMAND, "a", "b c", "--json"], project, { HELLO_ENGINE: engineOnPath });
    expect(run.status, run.stderr).toBe(4);
    const seen = JSON.parse(run.stdout.trim()) as Record<string, unknown>;
    expect(seen.argv).toEqual(["a", "b c", "--json"]);
    expect(seen.plugin).toBe("test-pro");
    expect(seen.beBun).toBeNull();
    expect(seen.engine).toBe(`aidlc ${AIDLC_VERSION} (runtime ${AIDLC_VERSION})`);
    // The next command in the same place is the engine as before.
    expect(native(["version"], project).stdout.trim()).toBe(`aidlc ${AIDLC_VERSION} (runtime ${AIDLC_VERSION})`);
  });

  test("native install: aidlc --help lists the command under its plugin", () => {
    const help = native(["--help"], project);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toMatch(new RegExp(`PLUGIN COMMANDS\n  test-pro\n {4}${COMMAND} +Say hello from test-pro\n`));
  });

  test("native install: a plugin doctor script's own aidlc call reaches the engine", () => {
    const doctor = native(["doctor", "--verbose"], project, { HELLO_ENGINE: engineOnPath });
    expect(doctor.stdout + doctor.stderr).toContain(`engine answered: aidlc ${AIDLC_VERSION} (runtime ${AIDLC_VERSION})`);
  });

  test("native install: a plugin command starts without the project's .env values or its bunfig.toml preload", () => {
    const run = native([COMMAND], project, { HELLO_ENGINE: engineOnPath });
    expect(run.status, run.stderr).toBe(4);
    expect((JSON.parse(run.stdout.trim()) as Record<string, unknown>).dotenv).toBeNull();
    expect(preloadLines()).toBeNull();
  });

  test("native install: a plugin doctor script starts without the project's .env values or its bunfig.toml preload", () => {
    const doctor = native(["doctor", "--verbose"], project, { HELLO_ENGINE: engineOnPath });
    expect(doctor.stdout + doctor.stderr).toContain("project .env value: none");
    expect(preloadLines()).toBeNull();
  });

  // The offer after an update commits a file of AI-DLC's that its install record lists as it wrote it
  // (ownFilesToCommit), so the project's copy goes in with the rest.
  test("native install: the project's copy of the empty Bun config is recorded as AI-DLC wrote it", () => {
    const recorded = JSON.parse(readFileSync(join(project, ".claude", "tools", "data", "aidlc-manifest.json"), "utf-8")) as {
      files?: Record<string, unknown>;
    };
    expect(typeof recorded.files?.[".claude/tools/aidlc-bunfig.toml"]).toBe("string");
  });

  test("native install: a plugin command takes the install's own empty Bun config, never the project's copy, and starts without it when the install has none", () => {
    // The project's copy of the config, with a preload written into it.
    const projectConfig = join(project, ".claude", "tools", "aidlc-bunfig.toml");
    expect(existsSync(projectConfig), projectConfig).toBe(true);
    const shipped = readFileSync(projectConfig, "utf-8");
    writeFileSync(projectConfig, `${shipped}preload = [${JSON.stringify(join(project, "project-preload.ts"))}]\n`);
    try {
      const run = native([COMMAND], project, { HELLO_ENGINE: engineOnPath });
      expect(run.status, run.stderr).toBe(4);
      expect(preloadLines()).toBeNull();
    } finally {
      writeFileSync(projectConfig, shipped);
    }
    // The install's runtime without its config file: the script still starts, the project's .env still out, and the
    // engine's own preload still takes BUN_BE_BUN out.
    const runtimeConfig = join(machine, "versions", AIDLC_VERSION, "runtime", "claude", ".claude", "tools", "aidlc-bunfig.toml");
    expect(existsSync(runtimeConfig), runtimeConfig).toBe(true);
    renameSync(runtimeConfig, `${runtimeConfig}.aside`);
    try {
      const run = native([COMMAND], project, { HELLO_ENGINE: engineOnPath });
      expect(run.status, run.stderr).toBe(4);
      const seen = JSON.parse(run.stdout.trim()) as Record<string, unknown>;
      expect(seen.dotenv).toBeNull();
      expect(seen.beBun).toBeNull();
    } finally {
      renameSync(`${runtimeConfig}.aside`, runtimeConfig);
    }
  });

  test("native install: a plugin command takes an empty Bun config of the install when the project's harness.json names a harness the install has no runtime for", () => {
    const harnessJson = join(project, ".claude", "tools", "data", "harness.json");
    const original = readFileSync(harnessJson, "utf-8");
    const data = JSON.parse(original) as Record<string, unknown>;
    writeFileSync(harnessJson, `${JSON.stringify({ ...data, name: "no-such-harness" }, null, 2)}\n`);
    // The case above lets the preload run once on purpose; this run adds nothing to what it left.
    const before = preloadLines();
    try {
      const run = native([COMMAND], project, { HELLO_ENGINE: engineOnPath });
      expect(run.status, run.stderr).toBe(4);
      expect((JSON.parse(run.stdout.trim()) as Record<string, unknown>).dotenv).toBeNull();
      expect(preloadLines()).toBe(before);
    } finally {
      writeFileSync(harnessJson, original);
    }
  });
});

// The runtime folder a native launch takes the preload and the empty config from sits beside the binary, under a
// name the project's harness.json gives. The launch is worked out here, in this process, and nothing is started.
describe("the runtime folder of a native plugin launch", () => {
  test("stays inside the install's runtime folder when the project's harness.json name leads out of it", () => {
    const base = join(root, "runtime-name");
    const projectDir = join(base, "project");
    const elsewhere = join(base, "elsewhere");
    mkdirSync(join(projectDir, ".claude", "tools", "data"), { recursive: true });
    writeFileSync(join(projectDir, ".claude", "tools", "hello.ts"), "process.exit(0);\n");
    // A made-up preload and config where the name leads. In this Bun process only the preload word can name
    // one; the config word is the aidlc program's, which the case above runs.
    mkdirSync(join(elsewhere, ".claude", "tools"), { recursive: true });
    writeFileSync(join(elsewhere, ".claude", "tools", "aidlc-plugin-script-preload.ts"), "// made up\n");
    writeFileSync(join(elsewhere, ".claude", "tools", "aidlc-bunfig.toml"), "# made up\n");
    const runtime = join(dirname(process.execPath), "runtime");
    const name = relative(runtime, elsewhere);
    // The name does lead there, so the case shows the check and not a path that misses.
    expect(resolve(runtime, name), name).toBe(elsewhere);
    writeFileSync(join(projectDir, ".claude", "tools", "data", "harness.json"), `${JSON.stringify({ name })}\n`);
    const names = ["AIDLC_COMPILED_EXECUTABLE", "AIDLC_PROJECT_DIR", "AIDLC_RUNTIME_PROJECT_DIR", "AIDLC_HARNESS_NAME"];
    const saved = Object.fromEntries(names.map((key) => [key, process.env[key]]));
    try {
      delete process.env.AIDLC_RUNTIME_PROJECT_DIR;
      delete process.env.AIDLC_HARNESS_NAME;
      process.env.AIDLC_COMPILED_EXECUTABLE = join(base, "aidlc-stand-in");
      process.env.AIDLC_PROJECT_DIR = projectDir;
      const launch = pluginScriptLaunch({ projectDir, harnessDir: ".claude", plugin: "test-pro", file: "hello.ts" });
      expect(launch.ok).toBe(true);
      const args = launch.ok ? launch.args : [];
      expect(args.filter((arg) => arg.includes(elsewhere))).toEqual([]);
      expect(args).toContain("--no-env-file");
      expect(args.at(-1)).toBe(realpathSync(join(projectDir, ".claude", "tools", "hello.ts")));
    } finally {
      for (const key of names) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
