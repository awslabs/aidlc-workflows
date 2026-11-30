// covers: file:core/tools/aidlc-plugin.ts, file:core/tools/aidlc-plugin-validate.ts,
// file:core/tools/aidlc-plugin-emit.ts
//
// t354-plugin-dependencies - a team plugin builds on core and at most one base
// plugin, and a base builds on core alone (#2693). Plugin sync composes the
// bases first, then the plugins built on them, whatever their names and
// whatever order the hosts run their session-start hooks in. A plugin whose
// base is missing, held, outside its range, built on another plugin or lacks a
// stage the plugin's scopes include, that names two bases, or that needs
// AI-DLC in a core range the engine is outside (#4128), is held with one line:
// said once by sync, kept by plugin list and doctor, while every other plugin
// still composes. A held plugin composed before stays as it was, and its line
// says so. A plugin whose base is turned off is paused before any of that.
//
// Mechanism: cli. Tiny plugins are built with the shipped builder into temp
// roots; each case copies dist/claude into a fresh project with a fixture
// Claude plugin registry and runs the project's own aidlc-plugin.ts (sync,
// list) and aidlc-doctor.ts. Zero tokens.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectionPluginRoot, readPluginTargets } from "../../dist/claude/.claude/tools/aidlc-plugin-emit.ts";
import { quoteCommandArgument } from "../../core/tools/aidlc-runtime-paths.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = resolve(import.meta.dir, "../..");
const TOOLS = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const TARGETS = readPluginTargets(join(TOOLS, "data", "plugin-targets.json"));
const HARNESSES = ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"] as const;
// The dispatcher of the copy tree in `leaf` as it prints itself, with the copy launch's two Bun options.
const launch = (leaf: string): string => withCopyLaunchOptions(`bun ${leaf}/tools/aidlc.ts`);
const scratch = mkdtempSync(join(tmpdir(), "aidlc-t354-"));
let counter = 0;

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function fresh(label: string): string {
  const dir = join(scratch, `${label}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key === "CLAUDECODE" || key === "PLUGIN_ROOT" || key === "CLAUDE_CONFIG_DIR" ||
      key.startsWith("CLAUDE_PLUGIN") || key.startsWith("CLAUDE_PROJECT") ||
      key.startsWith("AIDLC_")
    ) delete env[key];
  }
  return { ...env, ...extra };
}

type PluginSpec = {
  name: string;
  version?: string;
  dependencies?: string[];
  requires?: string[];
  consumes?: string[];
  // More stages like the example one, each producing <slug>-output.
  stages?: string[];
  // The example scope's include_stages; the example stage leaves the scope
  // when `includesOnly` is set.
  includes?: string[];
  includesOnly?: boolean;
  harness?: (typeof HARNESSES)[number];
};

// The plugin create scaffold (one stage <name>-example-stage producing
// <name>-example-output, its agent and scope), with the manifest and the
// stage's edges set, built by the shipped builder.
function plugin(spec: PluginSpec): string {
  const dir = fresh(`plugin-${spec.name}`);
  const root = join(dir, "src", spec.name);
  const created = spawnSync(process.execPath, [join(TOOLS, "aidlc-plugin-create.ts"), spec.name, root], {
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    env: cleanEnv({}),
  });
  expect(created.status, created.stderr).toBe(0);
  const manifestPath = join(root, ".aidlc-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
  manifest.version = spec.version ?? "0.1.0";
  manifest.dependencies = spec.dependencies ?? ["core"];
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const stagePath = join(root, "stages", "construction", `${spec.name}-example-stage.md`);
  let stage = readFileSync(stagePath, "utf-8");
  if (spec.requires) {
    stage = stage.replace("requires_stage: []", `requires_stage:\n${spec.requires.map((slug) => `  - ${slug}`).join("\n")}`);
  }
  if (spec.consumes) {
    stage = stage.replace(
      "consumes: []",
      `consumes:\n${spec.consumes.map((artifact) => `  - artifact: ${artifact}\n    required: true`).join("\n")}`,
    );
  }
  for (const slug of spec.stages ?? []) {
    writeFileSync(
      join(root, "stages", "construction", `${slug}.md`),
      stage.replaceAll(`${spec.name}-example-stage`, slug).replaceAll(`${spec.name}-example-output`, `${slug}-output`),
    );
  }
  if (spec.includesOnly) stage = stage.replace(`scopes:\n  - ${spec.name}-example\n`, "scopes: []\n");
  writeFileSync(stagePath, stage);
  if (spec.includes) {
    const scopePath = join(root, "scopes", `${spec.name}-example.md`);
    writeFileSync(
      scopePath,
      readFileSync(scopePath, "utf-8").replace("runner: true", `runner: true\ninclude_stages: [${spec.includes.join(", ")}]`),
    );
  }
  const out = join(dir, "build");
  const built = spawnSync(
    process.execPath,
    [join(TOOLS, "aidlc-plugin-build.ts"), root, spec.harness ?? "claude", out],
    { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), env: cleanEnv({}) },
  );
  expect(built.status, built.stdout + built.stderr).toBe(0);
  return projectionPluginRoot(out, TARGETS[spec.harness ?? "claude"]);
}

// What alpha (the team plugin) is in most cases: it builds on zeta, orders its
// stage after zeta's and reads zeta's artifact.
function alpha(spec: Partial<PluginSpec> = {}): string {
  return plugin({
    name: "alpha",
    dependencies: ["core", "zeta@^0.1.0"],
    requires: ["zeta-example-stage"],
    consumes: ["zeta-example-output"],
    ...spec,
  });
}

type Installed = Record<string, { root: string; version?: string }>;

type Project = {
  dir: string;
  registry: string;
  settings: string;
};

function project(installed: Installed): Project {
  const base = fresh("project");
  const dir = join(base, "project");
  cpSync(join(REPO_ROOT, "dist", "claude"), dir, { recursive: true });
  const registry = join(base, "installed_plugins.json");
  const settings = join(base, "settings.json");
  setInstalled({ dir, registry, settings }, installed);
  writeFileSync(settings, "{}\n");
  return { dir, registry, settings };
}

function setInstalled(target: Project, installed: Installed): void {
  const plugins: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(installed)) {
    // Built by the shipped builder, so the host lists it under its own names.
    plugins[`${name}@${name}`] = [
      { scope: "user", installPath: entry.root, version: entry.version ?? "0.1.0" },
    ];
  }
  writeFileSync(target.registry, `${JSON.stringify({ version: 2, plugins }, null, 2)}\n`);
}

type Ran = { status: number | null; stdout: string; stderr: string };

// The project's own plugin tool. `hookRoot` stands in for a host's
// session-start hook, which names only its own plugin; `hostList: false`
// stands in for a host with no plugin list (Kiro, Cursor, Copilot, opencode).
function pluginTool(
  target: Project,
  args: string[],
  options: { hookRoot?: string; hostList?: boolean; env?: Record<string, string> } = {},
): Ran {
  const result = spawnSync(process.execPath, [join(target.dir, ".claude", "tools", "aidlc-plugin.ts"), ...args], {
    cwd: target.dir,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
    env: cleanEnv({
      AIDLC_CLAUDE_PLUGIN_REGISTRY: options.hostList === false ? join(target.dir, "no-host-list.json") : target.registry,
      AIDLC_CLAUDE_SETTINGS: target.settings,
      CLAUDE_PROJECT_DIR: target.dir,
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_HARNESS_NAME: "claude",
      ...(options.hookRoot ? { CLAUDE_PLUGIN_ROOT: options.hookRoot } : {}),
      ...options.env,
    }),
  });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function sync(target: Project, options: { hookRoot?: string; hostList?: boolean } = {}): Ran {
  return pluginTool(target, ["sync"], options);
}

type Status = { key: string; state: string; action: string; message: string; installedVersion: string | null; composedVersion: string | null };

function statuses(target: Project, options: { hostList?: boolean } = {}): Status[] {
  const listed = pluginTool(target, ["list", "--json"], options);
  expect(listed.status, listed.stdout + listed.stderr).toBe(0);
  return (JSON.parse(listed.stdout) as { data: { statuses: Status[] } }).data.statuses;
}

function statusOf(target: Project, key: string, options: { hostList?: boolean } = {}): Status | undefined {
  return statuses(target, options).find((status) => status.key === key);
}

function pluginStageNumbers(target: Project): Record<string, string> {
  const graph = JSON.parse(
    readFileSync(join(target.dir, ".claude", "tools", "data", "stage-graph.json"), "utf-8"),
  ) as Array<{ slug: string; number: string; plugin?: string }>;
  return Object.fromEntries(graph.filter((node) => node.plugin).map((node) => [node.slug, node.number]));
}

function stamp(target: Project, key: string): Record<string, unknown> | null {
  const path = join(target.dir, ".claude", "tools", "data", `plugin-compose-${key}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown> : null;
}

function before(numbers: Record<string, string>, first: string, second: string): boolean {
  const [a, b] = [numbers[first], numbers[second]].map((value) => value.split(".").map(Number));
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

// alpha's prose contribution to a core stage, so "what alpha adds" can be read
// in that stage's source.
const CONTRIBUTION = [
  "---",
  "target: build-and-test",
  "plugin: alpha",
  "fragments:",
  "  - anchor: end-of-steps",
  "    order: 100",
  "---",
  "",
  "## fragment: end-of-steps",
  "",
  "ALPHA-CONTRIBUTION: check the alpha things.",
  "",
].join("\n");

const ZETA = (): string => plugin({ name: "zeta" });

describe("t354 the base composes first", () => {
  test("a team plugin whose name sorts before its base composes after it (the reporter's case)", () => {
    const target = project({ alpha: { root: alpha() }, zeta: { root: ZETA() } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stderr).not.toContain("retry marker remains");
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(statusOf(target, "zeta")?.state).toBe("current");
    expect(before(pluginStageNumbers(target), "zeta-example-stage", "alpha-example-stage")).toBe(true);
  });

  test("without an ordering edge the team stage still comes after the base stage that feeds it", () => {
    const target = project({ alpha: { root: alpha({ requires: undefined }) }, zeta: { root: ZETA() } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(before(pluginStageNumbers(target), "zeta-example-stage", "alpha-example-stage")).toBe(true);
  });

  test("plugins with no base compose as before, with stamps that name no base", () => {
    const target = project({ mid: { root: plugin({ name: "mid" }) }, zeta: { root: ZETA() } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe("plugin sync complete: 2 plugin(s)");
    for (const key of ["mid", "zeta"]) {
      expect(Object.keys(stamp(target, key) ?? {}).sort()).toEqual(["name", "schemaVersion", "sourceHash", "version"]);
    }
  });
});

describe("t354 a plugin that cannot build on its base is held, and the rest compose", () => {
  test("base not installed: one line, plugin list keeps it, the unrelated plugin composes", () => {
    const target = project({ alpha: { root: alpha() }, mid: { root: plugin({ name: "mid" }) } });
    const ran = sync(target);
    const line = "alpha is not composed: it needs zeta ^0.1.0, which is not installed. Install zeta and alpha composes at the next session start.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(statusOf(target, "mid")?.state).toBe("current");
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({
      state: "dependency-unmet",
      action: "attention",
      message: line,
    }));
    const listed = pluginTool(target, ["list"]);
    expect(listed.stdout).toContain(`needs attention: ${line}`);
  });

  test("base outside the range: the line names both versions, and doctor carries it", () => {
    const target = project({
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", version: "0.2.0" }), version: "0.2.0" },
      mid: { root: plugin({ name: "mid" }) },
    });
    const ran = sync(target);
    const line = "alpha is not composed: it needs zeta ^0.1.0, and zeta 0.2.0 is installed. Install a version of zeta in that range, or a version of alpha made for zeta 0.2.0.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(statusOf(target, "zeta")?.state).toBe("current");
    expect(statusOf(target, "mid")?.state).toBe("current");
    const doctor = spawnSync(process.execPath, [join(target.dir, ".claude", "tools", "aidlc-doctor.ts"), "--json"], {
      cwd: target.dir,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
      env: cleanEnv({
        AIDLC_CLAUDE_PLUGIN_REGISTRY: target.registry,
        AIDLC_CLAUDE_SETTINGS: target.settings,
        CLAUDE_PROJECT_DIR: target.dir,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_HARNESS_NAME: "claude",
      }),
    });
    const checks = (JSON.parse(doctor.stdout) as { data: { checks: Array<{ label: string; fix?: string; pass: boolean }> } }).data.checks;
    expect(checks.find((check) => check.label.startsWith("Plugins:"))).toEqual(expect.objectContaining({
      pass: false,
      label: "Plugins: 1 need attention",
      fix: line,
    }));
  });

  test("a base that builds on another plugin is never resolved: a chain of three and a loop", () => {
    const chain = project({
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", dependencies: ["core", "omega@^0.1.0"] }) },
      omega: { root: plugin({ name: "omega" }) },
    });
    const chained = sync(chain);
    expect(chained.status, chained.stdout + chained.stderr).toBe(0);
    expect(chained.stdout).toContain(
      "alpha is not composed: it builds on zeta, which builds on omega. A plugin can build only on a base that builds on core alone.",
    );
    expect(statusOf(chain, "zeta")?.state).toBe("current");
    expect(statusOf(chain, "omega")?.state).toBe("current");

    const loop = project({
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", dependencies: ["core", "alpha"] }) },
      mid: { root: plugin({ name: "mid" }) },
    });
    const looped = sync(loop);
    expect(looped.status, looped.stdout + looped.stderr).toBe(0);
    expect(looped.stdout).toContain("alpha is not composed: it builds on zeta, which builds on alpha.");
    expect(looped.stdout).toContain("zeta is not composed: it builds on alpha, which builds on zeta.");
    expect(statusOf(loop, "mid")?.state).toBe("current");
  });

  test("an installed plugin naming two bases is held; the build would have refused it", () => {
    const twoBases = alpha({ requires: undefined, consumes: undefined, dependencies: ["core", "zeta"] });
    const manifestPath = join(twoBases, ".aidlc-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    manifest.dependencies = ["core", "zeta", "mid"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const target = project({ alpha: { root: twoBases }, zeta: { root: ZETA() }, mid: { root: plugin({ name: "mid" }) } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(
      "alpha is not composed: it names more than one base plugin (zeta, mid). A plugin builds on core and at most one base.",
    );
    expect(statusOf(target, "zeta")?.state).toBe("current");
    expect(statusOf(target, "mid")?.state).toBe("current");
  });

  test("an installed manifest whose dependencies cannot be read holds only that plugin", () => {
    const unreadable = alpha({ requires: undefined, consumes: undefined, dependencies: ["core"] });
    const manifestPath = join(unreadable, ".aidlc-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    manifest.dependencies = ["core", "zeta@>=1, <2"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const target = project({ alpha: { root: unreadable }, mid: { root: plugin({ name: "mid" }) } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toMatch(
      /alpha is not composed: it has a \.aidlc-plugin\/plugin\.json that cannot be read \(.+\)\. Its author needs to fix that file\./,
    );
    expect(statusOf(target, "mid")?.state).toBe("current");
    expect(statusOf(target, "alpha")?.state).toBe("dependency-unmet");
  });

  test("a held plugin composed before stays as it was, and its line says so", () => {
    const target = project({ alpha: { root: alpha() }, zeta: { root: ZETA() } });
    expect(sync(target).status).toBe(0);
    setInstalled(target, {
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", version: "0.2.0" }), version: "0.2.0" },
    });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(
      "alpha stays as composed before, but it needs zeta ^0.1.0, and zeta 0.2.0 is installed. Install a version of zeta in that range, or a version of alpha made for zeta 0.2.0.",
    );
    expect(stamp(target, "alpha")?.version).toBe("0.1.0");
    expect(stamp(target, "zeta")?.version).toBe("0.2.0");
    expect(pluginStageNumbers(target)["alpha-example-stage"]).toBeDefined();
  });

  test("said once: a second sync with the same held plugin prints no line, and --json still lists it", () => {
    const target = project({ alpha: { root: alpha() }, mid: { root: plugin({ name: "mid" }) } });
    expect(sync(target).stdout).toContain("alpha is not composed");
    const again = sync(target);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("alpha");
    const json = pluginTool(target, ["sync", "--json"]);
    const data = (JSON.parse(json.stdout) as { data: { held: Array<{ name: string }>; newlyHeld: unknown[] } }).data;
    expect(data.held.map((record) => record.name)).toEqual(["alpha"]);
    expect(data.newlyHeld).toEqual([]);
  });
});

// The AI-DLC version the fixture project runs, rewritten to simulate projects
// older or newer than what a plugin's core range asks for: the project's
// runtime stamp, which a core range is judged against, and the engine's own
// version, which `aidlc update` moves before `aidlc config` moves the stamp.
function setEngineVersion(target: Project, version: string, engineVersion = version): void {
  const file = join(target.dir, ".claude", "tools", "aidlc-version.ts");
  writeFileSync(
    file,
    readFileSync(file, "utf-8").replace(/AIDLC_VERSION = "[^"]+"/, `AIDLC_VERSION = "${engineVersion}"`),
  );
  const stampFile = join(target.dir, ".claude", "tools", "data", "aidlc-stamp.json");
  const projectStamp = JSON.parse(readFileSync(stampFile, "utf-8")) as Record<string, unknown>;
  writeFileSync(stampFile, `${JSON.stringify({ ...projectStamp, frameworkVersion: version }, null, 2)}\n`);
}

// The project's own aidlc entry, for plugin select and doctor.
function engine(target: Project, args: string[]): Ran {
  const result = spawnSync(process.execPath, [join(target.dir, ".claude", "tools", "aidlc.ts"), ...args], {
    cwd: target.dir,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
    env: cleanEnv({
      AIDLC_CLAUDE_PLUGIN_REGISTRY: target.registry,
      AIDLC_CLAUDE_SETTINGS: target.settings,
      CLAUDE_PROJECT_DIR: target.dir,
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_HARNESS_NAME: "claude",
    }),
  });
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function doctorChecks(target: Project): Array<{ label: string; fix?: string; pass: boolean }> {
  const ran = engine(target, ["doctor", "--json"]);
  return (JSON.parse(ran.stdout) as { data: { checks: Array<{ label: string; fix?: string; pass: boolean }> } })
    .data.checks;
}

// What the next step the agent speaks from tells the person, in one chat.
function personNotices(target: Project, chat: Record<string, string>): string[] {
  const run = (args: string[]): { kind: string; receipt?: string; change_notices?: string[] } => {
    const result = spawnSync(
      process.execPath,
      [join(target.dir, ".claude", "tools", "aidlc-orchestrate.ts"), ...args, "--project-dir", target.dir],
      {
        cwd: target.dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        // Unattended: no host runs the hooks here to prove they are on.
        env: cleanEnv({ CLAUDE_PROJECT_DIR: target.dir, AIDLC_HARNESS_DIR: ".claude", AIDLC_HARNESS_NAME: "claude", AIDLC_UNATTENDED: "1", ...chat }),
      },
    );
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    return JSON.parse(String(result.stdout).trim());
  };
  let directive = run(["next", "--scope", "mvp", "--stage", "requirements-analysis"]);
  for (let hops = 0; directive.kind === "load-steering" && hops < 50; hops++) directive = run(["continue", directive.receipt ?? ""]);
  return directive.change_notices ?? [];
}

const heldRecord = (target: Project, key: string): string =>
  join(target.dir, ".claude", "tools", "data", `plugin-held-${key}.json`);

describe("t354 a core range is an engine requirement", () => {
  test("engine outside the range: one line, a held record, exit 0, the other plugin composes, list and doctor carry the row", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
      mid: { root: plugin({ name: "mid" }) },
    });
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    const line = "alpha is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0. Move the project to an AI-DLC release in that range, or install a version of alpha made for AI-DLC 2.5.0; then alpha composes at the next session start.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(statusOf(target, "mid")?.state).toBe("current");
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({
      state: "dependency-unmet",
      action: "attention",
      message: line,
    }));
    expect(JSON.parse(readFileSync(join(target.dir, ".claude", "tools", "data", "plugin-held-alpha.json"), "utf-8")))
      .toEqual({ schemaVersion: 1, name: "alpha", version: "0.1.0", reason: line, engineRanges: [">=2.6.0"] });
    expect(stamp(target, "alpha")).toBeNull();
    expect(doctorChecks(target).find((check) => check.label.startsWith("Plugins:"))).toEqual(
      expect.objectContaining({ pass: false, label: "Plugins: 1 need attention", fix: line }),
    );
  });

  test("engine in the range composes, a bare core stays unchanged, and a ceiling holds the release it names", () => {
    const inRange = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.0.0 <3"] }) },
      mid: { root: plugin({ name: "mid", dependencies: ["core"] }) },
    });
    setEngineVersion(inRange, "2.5.0");
    const ran = sync(inRange);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe("plugin sync complete: 2 plugin(s)");
    expect(statusOf(inRange, "alpha")?.state).toBe("current");
    expect(statusOf(inRange, "mid")?.state).toBe("current");

    const atCeiling = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.0.0 <2.5.0"] }) },
    });
    setEngineVersion(atCeiling, "2.5.0");
    const held = sync(atCeiling);
    expect(held.status, held.stdout + held.stderr).toBe(0);
    expect(held.stdout).toContain(
      "alpha is not composed: it needs AI-DLC >=2.0.0 <2.5.0, and this project runs AI-DLC 2.5.0.",
    );
  });

  test("a hold a session start's sync finds is said to the person at the next step in that chat, once", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(target, "2.5.0");
    const chat = { AIDLC_SESSION_OVERRIDE: "4f0c2a8e-1111-4222-8333-944455556666", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    const ran = pluginTool(target, ["sync"], { env: chat });
    const line = "alpha is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0. Move the project to an AI-DLC release in that range, or install a version of alpha made for AI-DLC 2.5.0; then alpha composes at the next session start.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(personNotices(target, chat)).toContain(line);
    expect(personNotices(target, chat)).not.toContain(line);
    // A second sync with nothing changed says nothing, so nothing waits.
    expect(pluginTool(target, ["sync"], { env: chat }).stdout).not.toContain(line);
    expect(personNotices(target, chat)).not.toContain(line);
  });

  test("a re-sync composes the plugin once the engine satisfies the range, and removes the record", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(target, "2.5.0");
    expect(sync(target).stdout).toContain("alpha is not composed");
    setEngineVersion(target, "2.6.0");
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).not.toContain("alpha is not composed");
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(stamp(target, "alpha")?.version).toBe("0.1.0");
    expect(existsSync(join(target.dir, ".claude", "tools", "data", "plugin-held-alpha.json"))).toBe(false);
  });

  test("a core range beside a base range: the engine line comes first, then the base line once the engine fits", () => {
    const target = project({
      alpha: { root: alpha({ dependencies: ["core@>=2.6.0", "zeta@^0.1.0"] }) },
      zeta: { root: plugin({ name: "zeta", version: "0.2.0" }), version: "0.2.0" },
    });
    setEngineVersion(target, "2.5.0");
    const first = sync(target);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain("alpha is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0.");
    expect(first.stdout).not.toContain("zeta 0.2.0 is installed");
    expect(statusOf(target, "zeta")?.state).toBe("current");
    setEngineVersion(target, "2.6.0");
    // Before the next sync, the line promises a re-check, never a compose:
    // the base range still holds alpha.
    expect(statusOf(target, "alpha")?.message).toBe(
      "alpha needs AI-DLC >=2.6.0, which this project now runs (AI-DLC 2.6.0); it is checked again at the next session start.",
    );
    const second = sync(target);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain(
      "alpha is not composed: it needs zeta ^0.1.0, and zeta 0.2.0 is installed.",
    );

    const bothFit = project({
      alpha: { root: alpha({ dependencies: ["core@>=2.6.0", "zeta@^0.1.0"] }) },
      zeta: { root: ZETA() },
    });
    setEngineVersion(bothFit, "2.6.0");
    const ran = sync(bothFit);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(statusOf(bothFit, "alpha")?.state).toBe("current");
  });

  test("composed before an engine change that leaves the range: the plugin stays, and its line says so once", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(target, "2.6.0");
    expect(sync(target).status).toBe(0);
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    const line = "alpha stays as composed before, but it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0. Move the project to an AI-DLC release in that range, or install a version of alpha made for AI-DLC 2.5.0; then alpha composes at the next session start.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(stamp(target, "alpha")?.version).toBe("0.1.0");
    const again = sync(target);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("alpha");
    expect(statusOf(target, "alpha")?.message).toBe(line);
  });

  test("disabling the held plugin removes the record, and enabling it says the line again", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
      mid: { root: plugin({ name: "mid" }) },
    });
    setEngineVersion(target, "2.5.0");
    expect(sync(target).stdout).toContain("alpha is not composed");
    writeFileSync(target.settings, `${JSON.stringify({ enabledPlugins: { "alpha@alpha": false } }, null, 2)}\n`);
    const disabled = sync(target);
    expect(disabled.status, disabled.stdout + disabled.stderr).toBe(0);
    expect(disabled.stdout).not.toContain("alpha is not composed");
    expect(existsSync(join(target.dir, ".claude", "tools", "data", "plugin-held-alpha.json"))).toBe(false);
    expect(statusOf(target, "mid")?.state).toBe("current");
    writeFileSync(target.settings, "{}\n");
    const enabled = sync(target);
    expect(enabled.status, enabled.stdout + enabled.stderr).toBe(0);
    expect(enabled.stdout).toContain("alpha is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0.");
  });

  test("a preview build counts as the stable release it was built after: inside a floor, outside a ceiling", () => {
    // A preview's id is the next patch after the stable it was built from,
    // so 2.6.1-preview.* carries 2.6.0's files and whatever comes next.
    const floor = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(floor, "2.6.1-preview.20260101.1");
    const ran = sync(floor);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(statusOf(floor, "alpha")?.state).toBe("current");

    const ahead = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.1"] }) },
    });
    setEngineVersion(ahead, "2.6.1-preview.20260101.1");
    const early = sync(ahead);
    expect(early.status, early.stdout + early.stderr).toBe(0);
    expect(early.stdout).toContain(
      "alpha is not composed: it needs AI-DLC >=2.6.1, and this project runs AI-DLC 2.6.1-preview.20260101.1, which counts as 2.6.0. Move the project to an AI-DLC release in that range, or install a version of alpha made for AI-DLC 2.6.0; then alpha composes at the next session start.",
    );

    const ceiling = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.0.0 <2.6.1"] }) },
    });
    setEngineVersion(ceiling, "2.6.1-preview.20260101.1");
    const inside = sync(ceiling);
    expect(inside.status, inside.stdout + inside.stderr).toBe(0);
    expect(statusOf(ceiling, "alpha")?.state).toBe("current");
  });

  test("the project's own AI-DLC version is judged, not an engine updated ahead of it", () => {
    const behind = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(behind, "2.5.0", "2.6.0");
    const ran = sync(behind);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain("alpha is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0.");

    const moved = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@<2.6.0"] }) },
    });
    setEngineVersion(moved, "2.5.0", "2.6.0");
    const fits = sync(moved);
    expect(fits.status, fits.stdout + fits.stderr).toBe(0);
    expect(statusOf(moved, "alpha")?.state).toBe("current");
  });

  test("a hold whose range the project has since moved into reads as composing next, in list and doctor", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(target, "2.5.0");
    expect(sync(target).stdout).toContain("alpha is not composed");
    setEngineVersion(target, "2.6.0");
    const line = "alpha needs AI-DLC >=2.6.0, which this project now runs (AI-DLC 2.6.0); it is checked again at the next session start.";
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({ state: "dependency-unmet", message: line }));
    expect(doctorChecks(target).find((check) => check.label.startsWith("Plugins:"))).toEqual(
      expect.objectContaining({ fix: line }),
    );
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(existsSync(heldRecord(target, "alpha"))).toBe(false);
  });

  test("every core entry's range must hold, and the line names the one the engine is outside", () => {
    const target = project({
      alpha: { root: plugin({ name: "alpha", dependencies: ["core@>=2.0.0", "core@<2.5.0"] }) },
    });
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain("alpha is not composed: it needs AI-DLC <2.5.0, and this project runs AI-DLC 2.5.0.");
    setEngineVersion(target, "2.4.0");
    expect(statusOf(target, "alpha")?.message).toBe(
      "alpha needs AI-DLC >=2.0.0 and <2.5.0, which this project now runs (AI-DLC 2.4.0); it is checked again at the next session start.",
    );
    setEngineVersion(target, "1.9.0");
    expect(statusOf(target, "alpha")?.message).toContain("this project runs AI-DLC 2.5.0");
  });

  test("a base held for the engine holds the plugin built on it, and both compose once the engine fits", () => {
    const target = project({
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", dependencies: ["core@>=2.6.0"] }) },
      mid: { root: plugin({ name: "mid" }) },
    });
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    const zetaLine = "zeta is not composed: it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0. Move the project to an AI-DLC release in that range, or install a version of zeta made for AI-DLC 2.5.0; then zeta composes at the next session start.";
    const alphaLine = "alpha is not composed: it needs zeta ^0.1.0, and zeta is not composed. Once zeta composes, alpha composes at the next session start.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(zetaLine);
    expect(ran.stdout).toContain(alphaLine);
    expect(stamp(target, "zeta")).toBeNull();
    expect(stamp(target, "alpha")).toBeNull();
    expect(pluginStageNumbers(target)["alpha-example-stage"]).toBeUndefined();
    expect(statusOf(target, "mid")?.state).toBe("current");
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({ state: "dependency-unmet", message: alphaLine }));
    expect(statusOf(target, "zeta")).toEqual(expect.objectContaining({ state: "dependency-unmet", message: zetaLine }));

    setEngineVersion(target, "2.6.0");
    const fits = sync(target);
    expect(fits.status, fits.stdout + fits.stderr).toBe(0);
    expect(fits.stdout).not.toContain("is not composed");
    expect(statusOf(target, "zeta")?.state).toBe("current");
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(before(pluginStageNumbers(target), "zeta-example-stage", "alpha-example-stage")).toBe(true);
    expect(existsSync(heldRecord(target, "zeta"))).toBe(false);
    expect(existsSync(heldRecord(target, "alpha"))).toBe(false);
  });

  test("a base held for the engine but composed before still carries the plugin built on it", () => {
    const target = project({
      alpha: { root: alpha() },
      zeta: { root: plugin({ name: "zeta", dependencies: ["core@>=2.6.0"] }) },
    });
    setEngineVersion(target, "2.6.0");
    expect(sync(target).status).toBe(0);
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(
      "zeta stays as composed before, but it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0.",
    );
    expect(ran.stdout).not.toContain("alpha");
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(stamp(target, "zeta")?.version).toBe("0.1.0");
  });

  test("a core range naming a preview version reads release versions: a floor below the release holds it, an exact preview pin never does", () => {
    const withManifest = (dependencies: string[]): string => {
      const root = plugin({ name: "alpha" });
      const manifestPath = join(root, ".aidlc-plugin", "plugin.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
      manifest.dependencies = dependencies;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      return root;
    };
    const floor = project({ alpha: { root: withManifest(["core@>=2.6.0-rc.1"]) } });
    setEngineVersion(floor, "2.6.0");
    const ran = sync(floor);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).not.toContain("cannot be read");
    expect(statusOf(floor, "alpha")?.state).toBe("current");

    const pinned = project({
      alpha: { root: withManifest(["core@2.6.1-preview.20260101.1"]) },
      mid: { root: plugin({ name: "mid" }) },
    });
    setEngineVersion(pinned, "2.6.1-preview.20260101.1");
    const held = sync(pinned);
    expect(held.status, held.stdout + held.stderr).toBe(0);
    expect(held.stdout).toContain(
      "alpha is not composed: it needs AI-DLC 2.6.1-preview.20260101.1, and this project runs AI-DLC 2.6.1-preview.20260101.1, which counts as 2.6.0.",
    );
    expect(statusOf(pinned, "mid")?.state).toBe("current");
  });

  test("a plugin whose base is off is paused, not held, whatever its core range says", () => {
    const target = project({
      alpha: { root: alpha({ dependencies: ["core@>=2.6.0", "zeta@^0.1.0"] }) },
      zeta: { root: ZETA() },
    });
    setEngineVersion(target, "2.6.0");
    expect(sync(target).status).toBe(0);
    const off = engine(target, ["engine", "plugin", "select", "aidlc,alpha"]);
    expect(off.status, off.stdout + off.stderr).toBe(0);
    setEngineVersion(target, "2.5.0");
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).not.toContain("alpha");
    expect(existsSync(heldRecord(target, "alpha"))).toBe(false);
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({
      state: "paused",
      message: "paused: needs zeta, which is off",
    }));

    const on = engine(target, ["engine", "plugin", "select", "aidlc,alpha,zeta"]);
    expect(on.status, on.stdout + on.stderr).toBe(0);
    const back = sync(target);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain("it needs AI-DLC >=2.6.0, and this project runs AI-DLC 2.5.0.");
    expect(statusOf(target, "alpha")?.state).toBe("dependency-unmet");
  });
});

describe("t354 session-start hooks need no order", () => {
  test("with a host plugin list, the team plugin's own hook composes its installed base first", () => {
    const team = alpha();
    const base = ZETA();
    const target = project({ alpha: { root: team }, zeta: { root: base } });
    const first = sync(target, { hookRoot: team });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(statusOf(target, "alpha")?.state).toBe("current");
    expect(statusOf(target, "zeta")?.state).toBe("current");
    const second = sync(target, { hookRoot: base });
    expect(second.status, second.stdout + second.stderr).toBe(0);
  });

  test("with no host plugin list, the team plugin waits for its base and composes at the next sync", () => {
    const team = alpha();
    const base = ZETA();
    const target = project({});
    const first = sync(target, { hookRoot: team, hostList: false });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(
      "alpha is not composed: it needs zeta ^0.1.0, which this project does not have yet. If zeta is installed, alpha composes at the next session start; if not, install zeta.",
    );
    expect(statusOf(target, "alpha", { hostList: false })?.state).toBe("dependency-unmet");
    expect(sync(target, { hookRoot: base, hostList: false }).status).toBe(0);
    const third = sync(target, { hookRoot: team, hostList: false });
    expect(third.status, third.stdout + third.stderr).toBe(0);
    expect(stamp(target, "alpha")).toEqual(expect.objectContaining({ version: "0.1.0", base: "zeta" }));
    expect(existsSync(join(target.dir, ".claude", "tools", "data", "plugin-held-alpha.json"))).toBe(false);
  });

  test("with no host plugin list, a base its own sync held reads as not composed, not as missing", () => {
    const target = project({});
    setEngineVersion(target, "2.5.0");
    const base = plugin({ name: "zeta", dependencies: ["core@>=2.6.0"] });
    expect(sync(target, { hookRoot: base, hostList: false }).stdout).toContain("zeta is not composed: it needs AI-DLC >=2.6.0");
    const ran = sync(target, { hookRoot: alpha(), hostList: false });
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(
      "alpha is not composed: it needs zeta ^0.1.0, and zeta is not composed. Once zeta composes, alpha composes at the next session start.",
    );
  });

  test("with no host plugin list, a chain is still held: the base's stamp names what it builds on", () => {
    const target = project({});
    const omega = plugin({ name: "omega" });
    const zeta = plugin({ name: "zeta", dependencies: ["core", "omega@^0.1.0"] });
    expect(sync(target, { hookRoot: omega, hostList: false }).status).toBe(0);
    expect(sync(target, { hookRoot: zeta, hostList: false }).status).toBe(0);
    const ran = sync(target, { hookRoot: alpha(), hostList: false });
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain("alpha is not composed: it builds on zeta, which builds on omega.");
  });

  // Kiro CLI and opencode run no compose hook (opencode reads no hooks.json).
  test.each([["kiro", ".kiro"], ["opencode", ".aidlc"]] as const)(
    "on %s, which composes only when the person runs sync, the wait names the sync command",
    (harness, leaf) => {
      const base = fresh(`${harness}-project`);
      const dir = join(base, "project");
      mkdirSync(dir, { recursive: true });
      cpSync(join(REPO_ROOT, "dist", harness, leaf), join(dir, leaf), { recursive: true });
      const team = plugin({
        name: "alpha",
        dependencies: ["core", "zeta@^0.1.0"],
        requires: ["zeta-example-stage"],
        harness,
      });
      const ran = spawnSync(process.execPath, [join(dir, leaf, "tools", "aidlc-plugin.ts"), "sync"], {
        cwd: dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        env: cleanEnv({
          AIDLC_PLUGIN_ROOT: team,
          AIDLC_PROJECT_DIR: dir,
          AIDLC_HARNESS_DIR: leaf,
          AIDLC_HARNESS_NAME: harness,
        }),
      });
      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      expect(ran.stdout).toContain(
        "alpha is not composed: it needs zeta ^0.1.0, which this project does not have yet. If zeta is installed, " +
          `alpha composes when you run \`${launch(leaf)} engine plugin sync --plugin-root ${quoteCommandArgument(team)}\` ` +
          "after zeta composes; if not, install zeta.",
      );
    },
  );

  // opencode and Copilot share .aidlc; the install's harness.json says which,
  // so the sync the person types needs only the plugin's folder.
  test.each(["opencode", "copilot"] as const)("on %s, a sync typed with only --plugin-root composes", (harness) => {
    const dir = join(fresh(`${harness}-typed`), "project");
    cpSync(join(REPO_ROOT, "dist", harness), dir, { recursive: true });
    const built = plugin({ name: "alpha", harness });
    const ran = spawnSync(
      process.execPath,
      [join(dir, ".aidlc", "tools", "aidlc.ts"), "engine", "plugin", "sync", "--plugin-root", built],
      {
        cwd: dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        env: cleanEnv({}),
      },
    );
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(existsSync(join(dir, ".aidlc", "tools", "data", "plugin-compose-alpha.json"))).toBe(true);
  });
});

const INIT = ["workspace-scaffold", "workspace-detection", "state-init"];

// The stages a scope runs, from the project's compiled grid; null when the
// grid has no column for it.
function column(target: Project, scope: string): string[] | null {
  const grid = JSON.parse(
    readFileSync(join(target.dir, ".claude", "tools", "data", "scope-grid.json"), "utf-8"),
  ) as Record<string, { stages: Record<string, string> }>;
  const stages = grid[scope]?.stages;
  return stages ? Object.keys(stages).filter((slug) => stages[slug] === "EXECUTE") : null;
}

// zeta at a version, with the stages it has besides its example stage.
function zetaWith(version: string, stages: string[]): Installed[string] {
  return { root: plugin({ name: "zeta", version, stages }), version };
}

describe("t354 a team scope runs the base stages it includes", () => {
  test("the team scope runs them, and the base's stages and scope stay as they were (the reporter's case B)", () => {
    const target = project({
      alpha: { root: alpha({ includes: ["zeta-intake"] }) },
      zeta: zetaWith("0.1.0", ["zeta-intake", "zeta-research"]),
    });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe("plugin sync complete: 2 plugin(s)");
    expect(column(target, "alpha-example")).toEqual([...INIT, "zeta-intake", "alpha-example-stage"]);
    expect(column(target, "zeta-example")).toEqual([...INIT, "zeta-example-stage", "zeta-intake", "zeta-research"]);
    const intake = join(target.dir, ".claude", "aidlc-common", "stages", "construction", "zeta-intake.md");
    expect(readFileSync(intake, "utf-8")).not.toContain("alpha-example");
  });

  test("a base that no longer has an included stage holds the team plugin, with one line naming every stage", () => {
    const target = project({
      alpha: { root: alpha({ includes: ["zeta-intake", "zeta-research"] }) },
      zeta: zetaWith("0.1.1", ["zeta-intake-v2"]),
    });
    const ran = sync(target);
    const line = "alpha is not composed: it needs zeta-intake and zeta-research for its alpha-example scope, which zeta 0.1.1 does not have. Install a version of zeta that has them, or a version of alpha made for zeta 0.1.1.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(statusOf(target, "zeta")?.state).toBe("current");
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({ state: "dependency-unmet", message: line }));
  });

  test("composed before: the team plugin stays, its scope runs without the stage, the line is said once, and the old column is not kept", () => {
    const team = alpha({ includes: ["zeta-intake"], includesOnly: true });
    const target = project({ alpha: { root: team }, zeta: zetaWith("0.1.0", ["zeta-intake"]) });
    expect(sync(target).status).toBe(0);
    expect(column(target, "alpha-example")).toEqual([...INIT, "zeta-intake"]);
    setInstalled(target, { alpha: { root: team }, zeta: zetaWith("0.1.1", ["zeta-intake-v2"]) });
    const ran = sync(target);
    const line = "alpha stays as composed before, but it needs zeta-intake for its alpha-example scope, which zeta 0.1.1 does not have, so alpha-example runs without it. Install a version of zeta that has it, or a version of alpha made for zeta 0.1.1.";
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(line);
    expect(stamp(target, "alpha")?.version).toBe("0.1.0");
    expect(stamp(target, "zeta")?.version).toBe("0.1.1");
    // Only include_stages put alpha-example in the grid, so it is no
    // composer-authored scope whose old column a recompile keeps.
    expect(column(target, "alpha-example") ?? []).not.toContain("zeta-intake");
    expect(existsSync(join(target.dir, "aidlc", "scopes", "alpha-example.md"))).toBe(false);
    const again = sync(target);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("alpha");
    expect(statusOf(target, "alpha")?.message).toBe(line);
  });

  test("with no host plugin list, the check reads the stages the base composed in the project", () => {
    const held = project({});
    expect(sync(held, { hookRoot: zetaWith("0.1.1", ["zeta-intake-v2"]).root, hostList: false }).status).toBe(0);
    const ran = sync(held, { hookRoot: alpha({ includes: ["zeta-intake"] }), hostList: false });
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain(
      "alpha is not composed: it needs zeta-intake for its alpha-example scope, which zeta 0.1.1 does not have. Install a version of zeta that has it, or a version of alpha made for zeta 0.1.1.",
    );

    const composed = project({});
    expect(sync(composed, { hookRoot: zetaWith("0.1.0", ["zeta-intake"]).root, hostList: false }).status).toBe(0);
    const fits = sync(composed, { hookRoot: alpha({ includes: ["zeta-intake"] }), hostList: false });
    expect(fits.status, fits.stdout + fits.stderr).toBe(0);
    expect(fits.stdout).not.toContain("alpha is not composed");
    expect(column(composed, "alpha-example")).toEqual([...INIT, "zeta-intake", "alpha-example-stage"]);
  });

  test("a base outside the range says only the range line", () => {
    const target = project({ alpha: { root: alpha({ includes: ["zeta-intake"] }) }, zeta: zetaWith("0.2.0", []) });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(ran.stdout).toContain("alpha is not composed: it needs zeta ^0.1.0, and zeta 0.2.0 is installed.");
    expect(ran.stdout).not.toContain("zeta-intake");
  });
});

describe("t354 the build carries the plugin's own manifest", () => {
  test("every harness projection has .aidlc-plugin/plugin.json and the scope's include_stages, and no host manifest has dependencies", () => {
    for (const harness of HARNESSES) {
      const out = plugin({ name: "alpha", dependencies: ["core", "zeta@^0.1.0"], includes: ["zeta-intake"], harness });
      const carried = JSON.parse(readFileSync(join(out, ".aidlc-plugin", "plugin.json"), "utf-8")) as { dependencies?: unknown };
      expect(carried.dependencies, harness).toEqual(["core", "zeta@^0.1.0"]);
      expect(readFileSync(join(out, "scopes", "alpha-example.md"), "utf-8"), harness).toContain("include_stages: [zeta-intake]");
      for (const entry of readdirSync(out)) {
        const hostManifest = join(out, entry, "plugin.json");
        if (entry === ".aidlc-plugin" || !existsSync(hostManifest)) continue;
        expect(Object.keys(JSON.parse(readFileSync(hostManifest, "utf-8"))), `${harness} ${entry}`).not.toContain("dependencies");
      }
    }
  });
});

// C: `/aidlc plugin select` takes the whole list, so a person who leaves the
// base out and keeps the team plugin typed the team plugin themselves. The
// select goes through as typed; the team plugin is paused (nothing it adds
// runs) until its base is on again; one line says so at that select, then
// silence; turning the base back on brings it back at the next session start.
describe("t354 turning a base off pauses the plugin built on it", () => {
  const PAUSE_LINE =
    "zeta is off. alpha builds on zeta, so alpha is paused until zeta is on again. To turn alpha off as well: /aidlc plugin select aidlc.";

  // alpha with a prose contribution to a core stage, so "nothing alpha adds
  // runs" can be read in that stage's source.
  function contributingAlpha(): string {
    const out = alpha();
    mkdirSync(join(out, "contributions", "construction"), { recursive: true });
    writeFileSync(join(out, "contributions", "construction", "build-and-test.md"), CONTRIBUTION);
    return out;
  }

  const select = (target: Project, names: string): Ran => engine(target, ["engine", "plugin", "select", names]);
  const buildAndTest = (target: Project): string =>
    readFileSync(join(target.dir, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
  const selection = (target: Project): unknown =>
    (JSON.parse(readFileSync(join(target.dir, ".claude", "tools", "data", "harness.json"), "utf-8")) as { plugins?: unknown }).plugins;
  const stageEnabled = (target: Project, slug: string): boolean => {
    const graph = JSON.parse(
      readFileSync(join(target.dir, ".claude", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as Array<{ slug: string; enabled?: boolean }>;
    return graph.find((node) => node.slug === slug)?.enabled !== false;
  };
  const doctorChecks = (target: Project): Array<{ label: string; pass: boolean; fix?: string; severity?: string }> => {
    const ran = engine(target, ["doctor", "--json"]);
    return (JSON.parse(ran.stdout) as { data: { checks: Array<{ label: string; pass: boolean; fix?: string; severity?: string }> } }).data.checks;
  };

  let alphaRoot = "";
  function composedPair(): Project {
    alphaRoot = contributingAlpha();
    const target = project({ alpha: { root: alphaRoot }, zeta: { root: ZETA() } });
    const ran = sync(target);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(buildAndTest(target)).toContain("ALPHA-CONTRIBUTION");
    return target;
  }

  test("the select goes through exactly as typed and says the pause once", () => {
    const target = composedPair();
    const first = select(target, "aidlc,alpha");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(selection(target)).toEqual(["aidlc", "alpha"]);
    // The pause line carries it: alpha is not turned off, and turning zeta
    // on, not alpha, brings it back.
    expect(first.stdout.trim().split("\n")).toEqual(["Enabled plugins: aidlc, alpha", PAUSE_LINE]);
    const again = select(target, "aidlc,alpha");
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain("paused");
  });

  test("while paused nothing alpha adds runs, and session start and sync say nothing about it", () => {
    const target = composedPair();
    expect(select(target, "aidlc,alpha").status).toBe(0);
    expect(stageEnabled(target, "alpha-example-stage")).toBe(false);
    expect(buildAndTest(target)).not.toContain("ALPHA-CONTRIBUTION");
    const agreement = doctorChecks(target).find((check) => check.label.startsWith("Plugin selection flags"));
    expect(agreement?.pass).toBe(true);
    const synced = sync(target);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    expect(synced.stdout).not.toContain("alpha");
    expect(buildAndTest(target)).not.toContain("ALPHA-CONTRIBUTION");
    const hook = sync(target, { hookRoot: alphaRoot });
    expect(hook.status, hook.stdout + hook.stderr).toBe(0);
    expect(hook.stdout).not.toContain("alpha");
    expect(buildAndTest(target)).not.toContain("ALPHA-CONTRIBUTION");
  });

  test("plugin list shows the pause as a plain state, and doctor as information only", () => {
    const target = composedPair();
    expect(select(target, "aidlc,alpha").status).toBe(0);
    expect(statusOf(target, "alpha")).toEqual(expect.objectContaining({
      state: "paused",
      action: "current",
      message: "paused: needs zeta, which is off",
    }));
    expect(pluginTool(target, ["list"]).stdout).toMatch(/alpha\s+0\.1\.0\s+0\.1\.0\s+paused: needs zeta, which is off/);
    const inChat = spawnSync(process.execPath, [join(target.dir, ".claude", "tools", "aidlc-utility.ts"), "plugin-list"], {
      cwd: target.dir,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
      env: cleanEnv({ CLAUDE_PROJECT_DIR: target.dir, AIDLC_HARNESS_DIR: ".claude", AIDLC_HARNESS_NAME: "claude" }),
    });
    expect(String(inChat.stdout)).toContain("alpha paused: needs zeta, which is off");
    const plugins = doctorChecks(target).find((check) => check.label.startsWith("Plugins:"));
    expect(plugins?.pass).toBe(true);
    expect(plugins?.label).toContain("alpha paused: needs zeta, which is off");
    expect(plugins?.fix).toBeUndefined();
  });

  test("a plugin turned off, not paused, still gets the strip line", () => {
    const target = composedPair();
    const off = select(target, "aidlc,zeta");
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(off.stdout).toContain(
      "What alpha added to other stages and agents is taken out; turn alpha back on and it returns at the next session start.",
    );
    expect(off.stdout).not.toContain("paused");
  });

  test.each([["kiro", ".kiro"], ["opencode", ".aidlc"]] as const)(
    "on %s, turning a plugin off names the sync command that brings back what it added",
    (harness, leaf) => {
      const dir = join(fresh(`${harness}-off`), "project");
      mkdirSync(dir, { recursive: true });
      cpSync(join(REPO_ROOT, "dist", harness, leaf), join(dir, leaf), { recursive: true });
      const built = plugin({ name: "alpha", harness });
      mkdirSync(join(built, "contributions", "construction"), { recursive: true });
      writeFileSync(join(built, "contributions", "construction", "build-and-test.md"), CONTRIBUTION);
      const run = (tool: string, args: string[], extra: Record<string, string> = {}): Ran => {
        const result = spawnSync(process.execPath, [join(dir, leaf, "tools", tool), ...args], {
          cwd: dir,
          encoding: "utf-8",
          timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
          env: cleanEnv({ AIDLC_PROJECT_DIR: dir, AIDLC_HARNESS_DIR: leaf, AIDLC_HARNESS_NAME: harness, ...extra }),
        });
        return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
      };
      const synced = run("aidlc-plugin.ts", ["sync"], { AIDLC_PLUGIN_ROOT: built });
      expect(synced.status, synced.stdout + synced.stderr).toBe(0);
      const off = run("aidlc.ts", ["engine", "plugin", "select", "aidlc"]);
      expect(off.status, off.stdout + off.stderr).toBe(0);
      expect(off.stdout).toContain(
        "What alpha added to other stages and agents is taken out; turn alpha back on and it returns when you run " +
          `\`${launch(leaf)} engine plugin sync --plugin-root <alpha's folder>\`.`,
      );
    },
  );

  test("turning zeta back on brings alpha back at the next session start, with nothing else to do", () => {
    const target = composedPair();
    expect(select(target, "aidlc,alpha").status).toBe(0);
    const back = select(target, "aidlc,alpha,zeta");
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).not.toContain("paused");
    expect(back.stdout).toContain(
      "zeta is on again, so alpha runs again; anything alpha adds to other stages and agents comes back at the next session start.",
    );
    expect(select(target, "aidlc,alpha,zeta").stdout).not.toContain("is on again");
    expect(stageEnabled(target, "alpha-example-stage")).toBe(true);
    const synced = sync(target);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    expect(buildAndTest(target)).toContain("ALPHA-CONTRIBUTION");
    expect(statusOf(target, "alpha")?.state).toBe("current");
  });

  test("through aidlc config project --plugins the same pause goes through and says its own command", () => {
    const target = composedPair();
    const recorded = engine(target, ["config", "--from", join(REPO_ROOT, "dist", "claude"), "--force", "--yes"]);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const ran = engine(target, ["config", "project", "--plugins", "aidlc,alpha", "--yes"]);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect(selection(target)).toEqual(["aidlc", "alpha"]);
    expect(ran.stdout).toMatch(
      /zeta is off\. alpha builds on zeta, so alpha is paused until zeta is on again\. To turn alpha off as well: .*config project --plugins aidlc --yes/,
    );
    expect(stageEnabled(target, "alpha-example-stage")).toBe(false);
    // While paused nothing alpha adds runs, as through plugin select.
    expect(buildAndTest(target)).not.toContain("ALPHA-CONTRIBUTION");
    expect(existsSync(join(target.dir, ".claude", "tools", "data", "plugin-contrib-alpha.json"))).toBe(false);
    // Turning zeta back on there brings alpha back at the next session start.
    const back = engine(target, ["config", "project", "--plugins", "aidlc,alpha,zeta", "--yes"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).not.toContain("paused");
    const synced = sync(target);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    expect(buildAndTest(target)).toContain("ALPHA-CONTRIBUTION");
  });

  test("a select that would pause the plugin open work runs on is refused as a turn-off is, naming both", () => {
    const target = composedPair();
    const dirName = "pause-probe-deadbeef";
    const intentDir = join(target.dir, "aidlc", "spaces", "default", "intents", dirName);
    mkdirSync(intentDir, { recursive: true });
    writeFileSync(
      join(target.dir, "aidlc", "spaces", "default", "intents", "intents.json"),
      `${JSON.stringify([{ uuid: "deadbeef-0000-4000-8000-000000000000", slug: "pause-probe", dirName, scope: "alpha-example", status: "in-flight" }], null, 2)}\n`,
    );
    writeFileSync(
      join(intentDir, "aidlc-state.md"),
      [
        "# AI-DLC State Tracking",
        "",
        "## Project Information",
        "- **Project**: pause probe",
        "- **Scope**: alpha-example",
        "",
        "## Current Status",
        "- **Status**: Running",
        "",
      ].join("\n"),
    );
    const ran = select(target, "aidlc,alpha");
    expect(ran.status).not.toBe(0);
    const said = (JSON.parse((ran.stdout + ran.stderr).trim()) as { error: string }).error;
    expect(said).toContain('owned by plugin "alpha"');
    expect(said).toContain("alpha builds on zeta");
    expect(selection(target)).toBeUndefined();
  });
});

// Kiro CLI and opencode keep no list of the plugins installed, so every line
// that sends the person to sync names the plugin's folder; in a project with
// more than one harness, the native aidlc also names the harness.
describe("t354 every line that sends the person to sync names a command that works there", () => {
  // A copy of `tree`/<harness> with alpha, which adds to build-and-test,
  // composed from its folder, and a runner for that copy's own tools in the
  // person's shell: no plugin folder or harness in the environment.
  function composedAlpha(harness: "kiro" | "opencode", leaf: string, tree = "dist") {
    const dir = join(fresh(`${harness}-sync`), "project");
    mkdirSync(dir, { recursive: true });
    cpSync(join(REPO_ROOT, tree, harness, leaf), join(dir, leaf), { recursive: true });
    const built = plugin({ name: "alpha", harness });
    mkdirSync(join(built, "contributions", "construction"), { recursive: true });
    writeFileSync(join(built, "contributions", "construction", "build-and-test.md"), CONTRIBUTION);
    const run = (tool: string, args: string[]): Ran => {
      const result = spawnSync(process.execPath, [join(dir, leaf, "tools", tool), ...args], {
        cwd: dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        env: cleanEnv({}),
      });
      return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    };
    const synced = run("aidlc.ts", ["engine", "plugin", "sync", "--plugin-root", built]);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    return { dir, built, run };
  }

  test.each([["kiro", ".kiro"], ["opencode", ".aidlc"]] as const)(
    "on %s, a sync with no folder says nothing was updated and names each composed plugin's folder command",
    (harness, leaf) => {
      const { dir, run } = composedAlpha(harness, leaf);
      const bare = run("aidlc.ts", ["engine", "plugin", "sync"]);
      expect(bare.status).toBe(1);
      const host = harness === "kiro" ? "Kiro CLI" : "opencode";
      expect(bare.stderr).toBe(
        `${host} doesn't tell AI-DLC which plugins you have, so nothing was updated. Run this once for each plugin, ` +
          `with the folder that plugin is in: \`${launch(leaf)} engine plugin sync --plugin-root <alpha's folder>\`.\n`,
      );
      // The command's other errors keep its name before them.
      const refused = run("aidlc.ts", ["engine", "plugin", "sync", "--plugin-root", join(dir, "no-such-plugin")]);
      expect(refused.stderr).toStartWith("aidlc engine plugin: ");
    },
  );

  test("on Kiro CLI's copied install, the chat sync says the same with no folder and composes with one", () => {
    const { dir, built, run } = composedAlpha("kiro", ".kiro");
    const bare = run("aidlc-utility.ts", ["plugin-sync"]);
    expect(bare.status, bare.stdout + bare.stderr).toBe(0);
    expect(bare.stdout).toContain(
      "Kiro CLI doesn't tell AI-DLC which plugins you have, so nothing was updated. Run this once for each plugin, " +
        `with the folder that plugin is in: \`${launch(".kiro")} engine plugin sync --plugin-root <alpha's folder>\`.`,
    );
    const stage = join(dir, ".kiro", "aidlc-common", "stages", "construction", "build-and-test.md");
    writeFileSync(stage, readFileSync(join(REPO_ROOT, "dist", "kiro", ".kiro", "aidlc-common", "stages", "construction", "build-and-test.md")));
    rmSync(join(dir, ".kiro", "tools", "data", "plugin-contrib-alpha.json"), { force: true });
    const withFolder = run("aidlc-utility.ts", ["plugin-sync", "--plugin-root", built]);
    expect(withFolder.status, withFolder.stdout + withFolder.stderr).toBe(0);
    expect(withFolder.stdout).toContain("plugin sync complete: 1 plugin(s)");
    expect(readFileSync(stage, "utf-8")).toContain("ALPHA-CONTRIBUTION");
  });

  test("on Kiro CLI, a sync refused over a changed file names the folder it ran with", () => {
    const { dir, built, run } = composedAlpha("kiro", ".kiro");
    const owned = join(dir, ".kiro", "aidlc-common", "stages", "construction", "alpha-example-stage.md");
    writeFileSync(owned, `${readFileSync(owned, "utf-8")}\nlocal edit\n`);
    const refused = run("aidlc.ts", ["engine", "plugin", "sync", "--plugin-root", built]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      `then run \`${launch(".kiro")} engine plugin sync --plugin-root ${quoteCommandArgument(built)}\` again`,
    );
  });

  test("on Kiro CLI, a sync that leaves a plugin uncomposed names that plugin's folder command", () => {
    const dir = join(fresh("kiro-uncomposed"), "project");
    mkdirSync(dir, { recursive: true });
    cpSync(join(REPO_ROOT, "dist", "kiro", ".kiro"), join(dir, ".kiro"), { recursive: true });
    const built = plugin({ name: "alpha", harness: "kiro" });
    mkdirSync(join(built, "contributions", "construction"), { recursive: true });
    writeFileSync(join(built, "contributions", "construction", "build-and-test.md"), CONTRIBUTION);
    // A compose hook that merges nothing stands in for a composition lost
    // after the sync committed: alpha's record of what it added never lands.
    writeFileSync(join(built, "hooks", "compose.ts"), "export async function compose(): Promise<void> {}\n");
    const ran = spawnSync(
      process.execPath,
      [join(dir, ".kiro", "tools", "aidlc.ts"), "engine", "plugin", "sync", "--plugin-root", built],
      { cwd: dir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS), env: cleanEnv({}) },
    );
    expect(ran.status).toBe(1);
    expect(String(ran.stderr)).toContain(
      "plugin sync finished but alpha is not composed; " +
        `run ${launch(".kiro")} engine plugin sync --plugin-root ${quoteCommandArgument(built)} again`,
    );
  });

  test("on Kiro CLI, doctor's fix for what a refresh took out names the folder command", () => {
    const { dir, run } = composedAlpha("kiro", ".kiro");
    const stock = join(REPO_ROOT, "dist", "kiro", ".kiro");
    for (const rel of [join("tools", "data", "stage-graph.json"), join("aidlc-common", "stages", "construction", "build-and-test.md")]) {
      writeFileSync(join(dir, ".kiro", rel), readFileSync(join(stock, rel)));
    }
    const doctor = run("aidlc.ts", ["doctor", "--json"]);
    const checks = (JSON.parse(doctor.stdout) as { data: { checks: Array<{ label: string; pass: boolean; fix?: string }> } }).data.checks;
    const surface = checks.find((check) => check.label.startsWith("Composed plugin surface"));
    expect(surface?.pass).toBe(false);
    expect(surface?.fix).toContain(`then re-run \`${launch(".kiro")} engine plugin sync --plugin-root <alpha's folder>\`.`);
    const uncompiled = checks.find((check) => check.label.startsWith("Uncompiled stage files"));
    expect(uncompiled?.label).toContain(
      `plugin-owned files alpha-example-stage (alpha) require \`${launch(".kiro")} engine plugin sync --plugin-root <alpha's folder>\``,
    );
  });

  // The native aidlc picks the first harness installed, so with a second one
  // here the command names Kiro CLI's; with one it needs nothing more.
  test.each([["one harness folder", false], ["a .claude folder too", true]] as const)(
    "the native aidlc's command with %s",
    (_, withClaude) => {
      const { dir, run } = composedAlpha("kiro", ".kiro", "dist-release");
      if (withClaude) {
        cpSync(join(REPO_ROOT, "dist-release", "claude", ".claude"), join(dir, ".claude"), { recursive: true });
      }
      const off = run("aidlc.ts", ["engine", "plugin", "select", "aidlc"]);
      expect(off.status, off.stdout + off.stderr).toBe(0);
      expect(off.stdout).toContain(
        `turn alpha back on and it returns when you run \`aidlc engine plugin sync${withClaude ? " --harness-dir .kiro" : ""} ` +
          "--plugin-root <alpha's folder>`.",
      );
    },
  );

  test("native Claude Code's changed-file refusal stays the bare command, with a .kiro folder beside it", () => {
    const dir = join(fresh("claude-native"), "project");
    mkdirSync(dir, { recursive: true });
    for (const [harness, leaf] of [["claude", ".claude"], ["kiro", ".kiro"]]) {
      cpSync(join(REPO_ROOT, "dist-release", harness, leaf), join(dir, leaf), { recursive: true });
    }
    const built = plugin({ name: "alpha" });
    const sync = (): Ran => {
      const result = spawnSync(
        process.execPath,
        [join(dir, ".claude", "tools", "aidlc.ts"), "engine", "plugin", "sync", "--plugin-root", built],
        {
          cwd: dir,
          encoding: "utf-8",
          timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
          env: cleanEnv({ AIDLC_CLAUDE_PLUGIN_REGISTRY: join(dir, "no-registry.json") }),
        },
      );
      return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    };
    const composed = sync();
    expect(composed.status, composed.stdout + composed.stderr).toBe(0);
    const owned = join(dir, ".claude", "aidlc-common", "stages", "construction", "alpha-example-stage.md");
    writeFileSync(owned, `${readFileSync(owned, "utf-8")}\nlocal edit\n`);
    const refused = sync();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("then run `aidlc engine plugin sync` again; it puts the plugin's own version back.");
  });
});

// Kiro CLI and opencode compose only when the person runs sync, so the change
// that turns a paused plugin's base back on names that sync, once.
describe("t354 turning a paused plugin's base back on says how the plugin comes back", () => {
  // A copy of dist/<harness> (with dist/claude beside it when `withClaude`)
  // with zeta and alpha, which builds on zeta and adds to build-and-test,
  // composed from their folders; HOME is a scratch folder, so config writes no
  // settings outside the test. `run` calls the tools of `via`, the harness's
  // own by default.
  function composedPair(harness: "kiro" | "opencode", leaf: string, withClaude = false) {
    const base = fresh(`${harness}-resume`);
    const dir = join(base, "project");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    if (withClaude) cpSync(join(REPO_ROOT, "dist", "claude"), dir, { recursive: true });
    cpSync(join(REPO_ROOT, "dist", harness), dir, { recursive: true });
    const zeta = plugin({ name: "zeta", harness });
    const team = alpha({ harness });
    mkdirSync(join(team, "contributions", "construction"), { recursive: true });
    writeFileSync(join(team, "contributions", "construction", "build-and-test.md"), CONTRIBUTION);
    const run = (args: string[], via = leaf): Ran => {
      const result = spawnSync(process.execPath, [join(dir, via, "tools", "aidlc.ts"), ...args], {
        cwd: dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        env: cleanEnv({ HOME: home }),
      });
      return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    };
    for (const root of [zeta, team]) {
      const synced = run(["engine", "plugin", "sync", "--plugin-root", root]);
      expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    }
    return run;
  }
  const backLine = (leaf: string): string =>
    "zeta is on again, so alpha runs again; anything alpha adds to other stages and agents comes back when you run " +
    `\`${launch(leaf)} engine plugin sync --plugin-root <alpha's folder>\`.`;

  test.each([["kiro", ".kiro"], ["opencode", ".aidlc"]] as const)(
    "on %s, the select that turns zeta back on names the sync once",
    (harness, leaf) => {
      const run = composedPair(harness, leaf);
      const paused = run(["engine", "plugin", "select", "aidlc,alpha"]);
      expect(paused.status, paused.stdout + paused.stderr).toBe(0);
      const back = run(["engine", "plugin", "select", "aidlc,alpha,zeta"]);
      expect(back.status, back.stdout + back.stderr).toBe(0);
      expect(back.stdout).toContain(backLine(leaf));
      expect(run(["engine", "plugin", "select", "aidlc,alpha,zeta"]).stdout).not.toContain("is on again");
    },
  );

  test("on Kiro CLI, config project --plugins says it too", () => {
    const run = composedPair("kiro", ".kiro");
    const recorded = run(["config", "--from", join(REPO_ROOT, "dist", "kiro"), "--force", "--yes"]);
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const paused = run(["config", "project", "--plugins", "aidlc,alpha", "--yes"]);
    expect(paused.status, paused.stdout + paused.stderr).toBe(0);
    const back = run(["config", "project", "--plugins", "aidlc,alpha,zeta", "--yes"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain(backLine(".kiro"));
  });

  // "all" is the undo the tool prints after a pause from an all-on selection.
  test.each([[["--plugins", "all"]], [["--reset"]]] as const)(
    "on Kiro CLI, config project %p turns zeta back on and says it too",
    (form) => {
      const run = composedPair("kiro", ".kiro");
      const recorded = run(["config", "--from", join(REPO_ROOT, "dist", "kiro"), "--force", "--yes"]);
      expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
      const paused = run(["config", "project", "--plugins", "aidlc,alpha", "--yes"]);
      expect(paused.status, paused.stdout + paused.stderr).toBe(0);
      const back = run(["config", "project", ...form, "--yes"]);
      expect(back.status, back.stdout + back.stderr).toBe(0);
      expect(back.stdout).toContain(backLine(".kiro"));
    },
  );

  test("with .claude beside .kiro, config run from Claude Code's tool for Kiro CLI names Kiro CLI's folder", () => {
    const run = composedPair("kiro", ".kiro", true);
    const kiro = run(["config", "--from", join(REPO_ROOT, "dist", "kiro"), "--harness", "kiro-v2", "--force", "--yes"]);
    expect(kiro.status, kiro.stdout + kiro.stderr).toBe(0);
    const claude = run(["config", "--from", join(REPO_ROOT, "dist", "claude"), "--harness", "claude", "--force", "--yes"], ".claude");
    expect(claude.status, claude.stdout + claude.stderr).toBe(0);
    const paused = run(["config", "project", "--plugins", "aidlc,alpha", "--harness", "kiro-v2", "--yes"], ".claude");
    expect(paused.status, paused.stdout + paused.stderr).toBe(0);
    const back = run(["config", "project", "--plugins", "aidlc,alpha,zeta", "--harness", "kiro-v2", "--yes"], ".claude");
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain(
      `comes back when you run \`${launch(".claude")} engine plugin sync --harness-dir .kiro --plugin-root <alpha's folder>\`.`,
    );
  });
});
