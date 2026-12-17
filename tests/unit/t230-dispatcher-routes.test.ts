// covers: hook:aidlc-continue-workflow
// covers: tool:aidlc, function:renderCommandHelp, function:typedHarnessHosts, tool:aidlc-sensor, tool:aidlc-swarm, hook:aidlc-validate-state, hook:aidlc-review-freeze, hook:aidlc-statusline
// covers: function:kiroLayoutOf, function:kiroTreeLayout, function:installedKiroLayout
import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  ENGINE_NAMESPACE_HELP,
  PUBLIC_COMMANDS,
  ROUTES,
  SYSTEM_NAMESPACE_HELP,
  TOOLS,
  type Route,
  renderAllHelp,
  renderCommandHelp,
  renderEngineHelp,
  renderHumanHelp,
  renderNamespaceHelp,
  resolveAction,
  resolveHookPath,
  normalizeTopLevelConfigVerbs,
  routeOptions,
  routePolicyFor,
  routePositionals,
  SIMPLE_PUBLIC_GRAMMARS,
} from "../../core/tools/aidlc.ts";
import { validatePublicConfigArgs } from "../../core/tools/aidlc-init.ts";
import { PUBLIC_LIFECYCLE_GRAMMARS } from "../../core/tools/aidlc-lifecycle.ts";
import { launcherRouteUsesPin } from "../../core/tools/aidlc-command.ts";
import {
  projectPinTargetPath,
  targetTriple,
} from "../../core/tools/aidlc-install-paths.ts";
import {
  discoverableRuntimeHarness,
  discoverProjectHarnesses,
  isCompiledModuleUrl,
  kiroLayoutOf,
  kiroTreeLayout,
  runtimeHarnessDir,
  typedHarnessName,
} from "../../core/tools/aidlc-runtime-paths.ts";
import { installedKiroLayout } from "../../core/tools/aidlc-lib.ts";
import { parseSensorManifest } from "../../core/tools/aidlc-sensor-schema.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import {
  cleanupTestProject,
  createTestProject,
  seedAidlcMemory,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { setupTuiProject } from "../harness/tui-fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUN = process.execPath;
const CORE_TOOLS_DIR = join(REPO_ROOT, "core", "tools");
const DIST_TOOLS_DIR = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const RELEASE_TOOLS_DIR = join(REPO_ROOT, "dist-release", "claude", ".claude", "tools");
const DISPATCHER = join(CORE_TOOLS_DIR, "aidlc.ts");

type RunResult = {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
};

type RouteDestination = {
  key: string;
  path: string;
};

function firstPassthroughTarget(route: Route, form: string): string {
  const stripped = form === route.group
    ? ""
    : form.startsWith(`${route.group} `)
    ? form.slice(route.group.length + 1)
    : form;
  return /^[A-Za-z0-9_-]+/.exec(stripped)?.[0] ?? "<root>";
}

function routeDestinations(route: Route): RouteDestination[] {
  const path = (verb: string): string =>
    route.group === "top" ? verb : `${route.group} ${verb}`;
  if (route.kind === "custom") {
    return route.verbs.map((verb) => ({
      key: `custom:${route.id}::${verb}`,
      path: path(verb),
    }));
  }
  if (route.kind === "routing-only") {
    if (route.routeOnly === "tool-passthrough" && route.tool) {
      return (route.all ?? route.verbs).map((form) => {
        const target = firstPassthroughTarget(route, form);
        return {
          key: `${route.tool}::${target}`,
          path: path(target),
        };
      });
    }
    return [{
      key: `${route.routeOnly ?? route.id}::${route.id}`,
      path: route.group,
    }];
  }
  if (route.kind === "top-prefix") {
    return [{
      key: `${route.tool ?? route.id}::${route.prefix?.join(" ") ?? ""}`,
      path: route.verbs[0],
    }];
  }
  if (route.kind === "top-help") {
    return [{ key: `help::${route.namespace}`, path: route.verbs[0] }];
  }
  return route.verbs.map((verb) => ({
    key: `${route.tool ?? route.id}::${
      route.kind === "noun-map"
        ? route.targets?.[verb] ?? verb
        : [...(route.prefix ?? []), verb].join(" ")
    }`,
    path: path(verb),
  }));
}

function duplicateDestinations(routes: readonly Route[]): Array<[string, string[]]> {
  const destinations = new Map<string, string[]>();
  for (const route of routes) {
    for (const destination of routeDestinations(route)) {
      destinations.set(destination.key, [
        ...(destinations.get(destination.key) ?? []),
        destination.path,
      ]);
    }
  }
  return [...destinations.entries()].filter(([, paths]) => paths.length > 1);
}

const tempProjects = new Set<string>();
let compiledRoot: string | null = null;
let compiledDispatcher: string | null = null;

afterAll(() => {
  for (const project of tempProjects) cleanupTestProject(project);
  if (compiledRoot) rmSync(compiledRoot, { recursive: true, force: true });
});

function makeProject(): string {
  const project = createTestProject();
  const dataDir = join(project, ".claude", "tools", "data");
  mkdirSync(dataDir, { recursive: true });
  cpSync(
    join(REPO_ROOT, "dist", "claude", ".claude", "tools", "data", "aidlc-stamp.json"),
    join(dataDir, "aidlc-stamp.json"),
  );
  tempProjects.add(project);
  return project;
}

function registerPinFixture(
  project: string,
  machine: string,
  version: string,
  executable: string,
): void {
  const target = projectPinTargetPath(project);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${executable}\n`);
  mkdirSync(machine, { recursive: true });
  writeFileSync(
    join(machine, "pins.json"),
    `${JSON.stringify({ [realpathSync(project)]: version }, null, 2)}\n`,
  );
}

function makeUnselectedKiroProject(): string {
  const project = setupTuiProject({
    harness: "kiro",
    withState: "state-mid-ideation.md",
  });
  tempProjects.add(project);
  const utility = join(project, ".kiro", "tools", "aidlc-utility.ts");
  const created = run(
    [
      BUN,
      utility,
      "intent-create",
      "--scope",
      "poc",
      "--label",
      "second fixture",
      "--project-dir",
      project,
    ],
    project,
  );
  expect(created.exitCode, created.stderr.toString()).toBe(0);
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
  return project;
}

function childEnv(projectDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...extra,
    CLAUDE_PROJECT_DIR: projectDir,
  };
  delete env.AIDLC_SENSORS_DIR;
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  return env;
}

function run(
  cmd: string[],
  projectDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
  stdin?: string,
): RunResult {
  const result = spawnSync(cmd[0], cmd.slice(1), {
    cwd: projectDir,
    env: childEnv(projectDir, extraEnv),
    input: stdin,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  if (result.error) throw result.error;
  return {
    exitCode: result.status,
    stdout: Buffer.from(result.stdout ?? new Uint8Array()),
    stderr: Buffer.from(result.stderr ?? new Uint8Array()),
  };
}

function direct(
  tool: string,
  args: string[],
  projectDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
): RunResult {
  return run([BUN, join(CORE_TOOLS_DIR, tool), ...args], projectDir, extraEnv);
}

function viaDispatcher(args: string[], projectDir: string, extraEnv: NodeJS.ProcessEnv = {}, stdin?: string): RunResult {
  return run(
    [BUN, DISPATCHER, ...args],
    projectDir,
    { AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR, ...extraEnv },
    stdin,
  );
}

function expectSameRun(actual: RunResult, expected: RunResult, label: string): void {
  expect(actual.exitCode, `${label} exit`).toBe(expected.exitCode);
  expect(actual.stdout.equals(expected.stdout), `${label} stdout\nactual:\n${actual.stdout}\nexpected:\n${expected.stdout}`).toBe(true);
  expect(actual.stderr.equals(expected.stderr), `${label} stderr\nactual:\n${actual.stderr}\nexpected:\n${expected.stderr}`).toBe(true);
}

// The dev run names a projected tool's launch the way the copy tree prints it, and the
// source dispatcher's own the way the source prints it.
function asCompiledInvocation(result: RunResult): RunResult {
  const named = (bytes: Buffer) => Buffer.from(bytes.toString("utf-8")
    .replaceAll(withCopyLaunchOptions("bun .claude/tools/aidlc.ts"), "aidlc")
    .replaceAll("bun .claude/tools/aidlc.ts", "aidlc"));
  return { ...result, stdout: named(result.stdout), stderr: named(result.stderr) };
}

function entriesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const abs = join(root, entry);
    const rel = relative(root, abs).replace(/\\/g, "/");
    const st = statSync(abs);
    if (st.isDirectory()) {
      out.push(`${rel}/`);
      for (const child of entriesUnder(abs)) out.push(`${rel}/${child}`);
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

function materializedCompiledDispatcher(): string {
  if (compiledDispatcher) return compiledDispatcher;
  compiledRoot = mkdtempSync(join(tmpdir(), "aidlc-t230-"));
  const targetRoot = join(compiledRoot, "$bunfs");
  const targetTools = join(targetRoot, "tools");
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), targetRoot, { recursive: true });
  cpSync(CORE_TOOLS_DIR, targetTools, { recursive: true });
  compiledDispatcher = join(targetTools, "aidlc.ts");
  return compiledDispatcher;
}

function viaImportedCompiledMain(
  args: string[],
  projectDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
): RunResult {
  const dispatcherUrl = pathToFileURL(materializedCompiledDispatcher()).href;
  const code = [
    `const mod = await import(${JSON.stringify(dispatcherUrl)});`,
    `await mod.main(${JSON.stringify(args)});`,
    "process.exit(process.exitCode ?? 0);",
  ].join("\n");
  return run(
    [BUN, "--eval", code],
    projectDir,
    { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR, ...extraEnv },
  );
}

function writeMinimalState(projectDir: string, stage = "intent-capture"): void {
  writeFileSync(
    seededStateFile(projectDir),
    [
      "# AI-DLC State Tracking",
      "## Current Status",
      "- **Lifecycle Phase**: IDEATION",
      `- **Current Stage**: ${stage}`,
      "- **Status**: Running",
      "- **Active Agent**: aidlc-product-agent",
      "- **Depth**: Standard",
      "- **Test Strategy**: Standard",
      "## Stage Progress",
      "- [ ] Intent Capture [intent-capture]",
      "",
    ].join("\n"),
    "utf-8",
  );
}

describe("t230 dispatcher route parity", () => {
  const cases: Array<{
    name: string;
    routerArgs: string[];
    tool: string;
    toolArgs: string[];
    fixture?: boolean;
    env?: NodeJS.ProcessEnv;
  }> = [
    {
      name: "compose translates to orchestrate next compose",
      routerArgs: ["engine", "orchestrate", "next", "compose"],
      tool: "aidlc-orchestrate.ts",
      toolArgs: ["next", "compose"],
    },
    {
      name: "continue passes through to orchestrate",
      routerArgs: ["engine", "orchestrate", "continue", "invalid-token"],
      tool: "aidlc-orchestrate.ts",
      toolArgs: ["continue", "invalid-token"],
    },
    {
      name: "version prints binary and runtime versions",
      routerArgs: ["version"],
      tool: "aidlc.ts",
      toolArgs: ["version"],
    },
    {
      name: "state set-status maps to utility",
      routerArgs: ["engine", "state", "set-status"],
      tool: "aidlc-utility.ts",
      toolArgs: ["set-status"],
    },
    {
      name: "state init maps to utility",
      routerArgs: ["engine", "state", "init"],
      tool: "aidlc-utility.ts",
      toolArgs: ["state-init"],
    },
    {
      name: "audit fork maps to audit-fork",
      routerArgs: ["engine", "audit", "fork"],
      tool: "aidlc-audit.ts",
      toolArgs: ["audit-fork"],
    },
    {
      name: "audit merge maps to audit-merge",
      routerArgs: ["engine", "audit", "merge"],
      tool: "aidlc-audit.ts",
      toolArgs: ["audit-merge"],
    },
    {
      name: "intent list maps through workspace parser",
      routerArgs: ["engine", "intent", "list"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent"],
      fixture: true,
    },
    {
      name: "intent list json maps through workspace parser",
      routerArgs: ["engine", "intent", "list", "--json"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "--json"],
      fixture: true,
    },
    {
      name: "intent switch maps through workspace parser",
      routerArgs: ["engine", "intent", "switch", "fixture-8000000000000001"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "switch", "fixture-8000000000000001"],
      fixture: true,
    },
    {
      name: "intent create maps through workspace parser",
      routerArgs: ["engine", "intent", "create"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent-create"],
    },
    {
      // An unknown target keeps the row a pure routing check: both runs fail
      // identically without archiving the fixture intent.
      name: "intent archive maps through workspace parser with its trailing flags",
      routerArgs: ["engine", "intent", "archive", "no-such-intent", "--reason", "routing check"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "archive", "no-such-intent", "--reason", "routing check"],
      fixture: true,
    },
    {
      name: "intent unarchive maps through workspace parser",
      routerArgs: ["engine", "intent", "unarchive", "no-such-intent"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "unarchive", "no-such-intent"],
      fixture: true,
    },
    {
      name: "intent delete maps through workspace parser",
      routerArgs: ["engine", "intent", "delete", "no-such-intent"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "delete", "no-such-intent"],
      fixture: true,
    },
    {
      // The yes is a global flag the dispatcher hands back to the utility.
      name: "intent delete maps through workspace parser with its yes",
      routerArgs: ["engine", "intent", "delete", "no-such-intent", "--yes"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "delete", "no-such-intent", "--yes"],
      fixture: true,
    },
    {
      name: "intent add-repo maps through workspace parser with its name",
      routerArgs: ["engine", "intent", "add-repo", "no-such-repo"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "add-repo", "no-such-repo"],
      fixture: true,
    },
    {
      name: "intent add-checkout maps through workspace parser with its path",
      routerArgs: ["engine", "intent", "add-checkout", "no-such-checkout"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "add-checkout", "no-such-checkout"],
      fixture: true,
    },
    {
      name: "intent remove-checkout maps through workspace parser with its path",
      routerArgs: ["engine", "intent", "remove-checkout", "no-such-checkout"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "remove-checkout", "no-such-checkout"],
      fixture: true,
    },
    {
      name: "intent remove-repo maps through workspace parser with its name",
      routerArgs: ["engine", "intent", "remove-repo", "no-such-repo"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "remove-repo", "no-such-repo"],
      fixture: true,
    },
    {
      name: "intent set-repos maps through workspace parser with its names",
      routerArgs: ["engine", "intent", "set-repos", "repo-a,repo-b"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "set-repos", "repo-a,repo-b"],
      fixture: true,
    },
    {
      name: "intent add-repo maps through workspace parser with every flag kept",
      routerArgs: ["engine", "intent", "add-repo", "payments", "--url", "/x/payments.git", "--reason", "a b"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "add-repo", "payments", "--url", "/x/payments.git", "--reason", "a b"],
      fixture: true,
    },
    {
      name: "intent set-repos --all maps through workspace parser",
      routerArgs: ["engine", "intent", "set-repos", "--all"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "set-repos", "--all"],
      fixture: true,
    },
    {
      name: "intent list --all maps through workspace parser",
      routerArgs: ["engine", "intent", "list", "--all"],
      tool: "aidlc-utility.ts",
      toolArgs: ["intent", "--all"],
      fixture: true,
    },
    {
      name: "space list maps through workspace parser",
      routerArgs: ["engine", "space", "list"],
      tool: "aidlc-utility.ts",
      toolArgs: ["space"],
      fixture: true,
    },
    {
      name: "space switch maps through workspace parser",
      routerArgs: ["engine", "space", "switch", "default"],
      tool: "aidlc-utility.ts",
      toolArgs: ["space", "switch", "default"],
      fixture: true,
    },
    {
      name: "scope change maps to utility",
      routerArgs: ["engine", "scope", "change"],
      tool: "aidlc-utility.ts",
      toolArgs: ["scope-change"],
    },
    {
      name: "scope detect maps to utility",
      routerArgs: ["engine", "scope", "detect"],
      tool: "aidlc-utility.ts",
      toolArgs: ["detect-scope"],
    },
    {
      name: "scope resolve-env maps to utility",
      routerArgs: ["engine", "scope", "resolve-env"],
      tool: "aidlc-utility.ts",
      toolArgs: ["resolve-env-scope"],
    },
    {
      name: "config get maps to config-get",
      routerArgs: ["engine", "config", "get", "depth"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-get", "depth"],
      fixture: true,
    },
    // The person's own terminal form: `config set|get|list` with no `engine`
    // routes to the same utility verbs (it used to fail as an unknown section).
    {
      name: "top-level config get maps to config-get",
      routerArgs: ["config", "get", "depth"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-get", "depth"],
      fixture: true,
    },
    {
      name: "top-level config list maps to config-list",
      routerArgs: ["config", "list"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-list"],
      fixture: true,
    },
    {
      name: "top-level config set maps to config-change",
      routerArgs: ["config", "set", "guard.review-freeze", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--guard.review-freeze", "off"],
      fixture: true,
    },
    {
      name: "config list maps to config-list",
      routerArgs: ["engine", "config", "list"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-list"],
      fixture: true,
    },
    {
      name: "config depth maps to config-change",
      routerArgs: ["engine", "config", "set", "depth", "minimal"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--depth", "minimal"],
      fixture: true,
    },
    {
      name: "config test strategy maps to config-change",
      routerArgs: ["engine", "config", "set", "test-strategy", "standard"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--test-strategy", "standard"],
      fixture: true,
    },
    {
      name: "config review maps to config-change",
      routerArgs: ["engine", "config", "set", "review", "advisory"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--review", "advisory"],
      fixture: true,
    },
    {
      name: "config guard-policy maps to config-change",
      routerArgs: ["engine", "config", "set", "guard-policy", "relaxed"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--guard-policy", "relaxed"],
      fixture: true,
    },
    {
      // Retired spelling, read as guard-policy for one release; both routes
      // print the same one-line rename notice.
      name: "config change-control maps to config-change",
      routerArgs: ["engine", "config", "set", "change-control", "relaxed"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--change-control", "relaxed"],
      fixture: true,
    },
    {
      name: "config guard.plan-approval maps to config-change",
      routerArgs: ["engine", "config", "set", "guard.plan-approval", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--guard.plan-approval", "off"],
      fixture: true,
    },
    {
      name: "config sensors maps to config-change",
      routerArgs: ["engine", "config", "set", "sensors", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--sensors", "off"],
      fixture: true,
    },
    {
      name: "config learnings maps to config-change",
      routerArgs: ["engine", "config", "set", "learnings", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--learnings", "off"],
      fixture: true,
    },
    {
      name: "config collaborators maps to config-change",
      routerArgs: ["engine", "config", "set", "collaborators", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--collaborators", "off"],
      fixture: true,
    },
    {
      name: "config summary confirmation maps to config-change",
      routerArgs: ["engine", "config", "set", "summary-confirmation", "off"],
      tool: "aidlc-utility.ts",
      toolArgs: ["config-change", "--summary-confirmation", "off"],
      fixture: true,
    },
    {
      name: "plugin select maps to select-plugins",
      routerArgs: ["engine", "plugin", "select"],
      tool: "aidlc-utility.ts",
      toolArgs: ["select-plugins"],
      fixture: true,
    },
    {
      name: "plugin list maps to dedicated plugin state",
      routerArgs: ["engine", "plugin", "list"],
      tool: "aidlc-plugin.ts",
      toolArgs: ["list"],
      fixture: true,
    },
    {
      name: "plugin sync maps to dedicated transactional sync",
      routerArgs: ["engine", "plugin", "sync"],
      tool: "aidlc-plugin.ts",
      toolArgs: ["sync"],
      fixture: true,
    },
    {
      name: "config maps to its project lifecycle delegate",
      routerArgs: ["config"],
      tool: "aidlc-init.ts",
      toolArgs: ["config"],
    },
    {
      name: "plugin validate maps to plugin-validate",
      routerArgs: ["plugin", "validate", ".", "--json"],
      tool: "aidlc-utility.ts",
      toolArgs: ["plugin-validate", ".", "--json"],
      fixture: true,
    },
    {
      name: "plugin build maps to plugin-build",
      routerArgs: ["plugin", "build", "claude", "out", "--plugin-root", "."],
      tool: "aidlc-utility.ts",
      toolArgs: ["plugin-build", "claude", "out", "--plugin-root", "."],
      fixture: true,
    },
    {
      name: "plugin test maps to plugin-test",
      routerArgs: ["plugin", "test", "--help"],
      tool: "aidlc-utility.ts",
      toolArgs: ["plugin-test", "--help"],
      fixture: true,
    },
    {
      name: "update maps to its machine lifecycle delegate",
      routerArgs: ["update"],
      tool: "aidlc-lifecycle.ts",
      toolArgs: ["update"],
      fixture: true,
      env: { AIDLC_OFFLINE: "1" },
    },
    {
      name: "gen runners maps to runner write",
      routerArgs: ["engine", "gen", "runners"],
      tool: "aidlc-runner-gen.ts",
      toolArgs: ["write"],
    },
    {
      name: "gen runners check maps to runner check",
      routerArgs: ["engine", "gen", "runners", "--check"],
      tool: "aidlc-runner-gen.ts",
      toolArgs: ["check"],
    },
    {
      name: "gen runner-list maps to runner list",
      routerArgs: ["engine", "gen", "runner-list"],
      tool: "aidlc-runner-gen.ts",
      toolArgs: ["list"],
    },
    {
      name: "gen runner-scopes maps to runner scopes",
      routerArgs: ["engine", "gen", "runner-scopes", "--check"],
      tool: "aidlc-runner-gen.ts",
      toolArgs: ["scopes", "--check"],
    },
    {
      name: "gen stage-table maps to utility",
      routerArgs: ["engine", "gen", "stage-table", "--check"],
      tool: "aidlc-utility.ts",
      toolArgs: ["stage-table", "--check"],
    },
    {
      name: "gen scope-table maps to utility",
      routerArgs: ["engine", "gen", "scope-table", "--check"],
      tool: "aidlc-utility.ts",
      toolArgs: ["scope-table", "--check"],
    },
    {
      name: "workspace detect maps to utility detect",
      routerArgs: ["engine", "workspace", "detect"],
      tool: "aidlc-utility.ts",
      toolArgs: ["detect"],
      fixture: true,
    },
    {
      name: "workspace reclassify maps to utility reclassify",
      routerArgs: ["engine", "workspace", "reclassify", "--project-type", "brownfield"],
      tool: "aidlc-utility.ts",
      toolArgs: ["reclassify", "--project-type", "brownfield"],
      fixture: true,
    },
    {
      name: "workspace codekb maps to utility codekb-path",
      routerArgs: ["engine", "workspace", "codekb"],
      tool: "aidlc-utility.ts",
      toolArgs: ["codekb-path"],
      fixture: true,
    },
    {
      name: "sensor passthrough preserves bytes",
      routerArgs: ["engine", "sensor", "list"],
      tool: "aidlc-sensor.ts",
      toolArgs: ["list"],
    },
  ];

  for (const item of cases) {
    test(`${item.name}`, () => {
      const projectDir = item.fixture ? makeProject() : REPO_ROOT;
      const routed = viaDispatcher(item.routerArgs, projectDir, item.env);
      const old = direct(item.tool, item.toolArgs, projectDir, item.env);
      expectSameRun(routed, old, item.name);
    });
  }

  test("an engine subcommand honours --help instead of running it (#3493)", () => {
    const projectDir = makeProject();
    const plugin = viaDispatcher(["engine", "plugin", "sync", "--help"], projectDir);
    expect(plugin.exitCode, plugin.stdout.toString()).toBe(0);
    expect(plugin.stdout.toString()).toContain("usage: aidlc engine plugin");
    expect(plugin.stdout.toString()).toContain("--rules-level");
    expect(plugin.stderr.toString()).toBe("");

    const runtime = viaDispatcher(["engine", "runtime", "compile", "--help"], projectDir);
    expect(runtime.exitCode, runtime.stdout.toString()).toBe(0);
    expect(runtime.stdout.toString()).toContain("Usage: aidlc-runtime");
    expect(runtime.stderr.toString()).toBe("");
  });

  // The commands Reverse Engineering's repo question hands the agent, through
  // the entry it names: the list is recorded exactly, and --all keeps every repo.
  test("intent set-repos through the dispatcher sets the list, and --all keeps every repo", () => {
    const projectDir = makeProject();
    seedStateFile(projectDir, "state-mid-inception.md");
    const registry = join(projectDir, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
    rows[0].repos = ["repo-a", "repo-b", "repo-c"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    for (const repo of ["repo-a", "repo-b", "repo-c"]) mkdirSync(join(projectDir, repo, ".git"), { recursive: true });
    const recorded = () => JSON.parse(readFileSync(registry, "utf-8"))[0] as { repos: string[]; repos_named?: boolean };

    const all = viaDispatcher(["engine", "intent", "set-repos", "--all"], projectDir);
    expect(all.exitCode, `${all.stdout}${all.stderr}`).toBe(0);
    expect(all.stdout.toString().trim()).toBe("This work covers all 3 of its repositories.");
    expect(recorded()).toMatchObject({ repos: ["repo-a", "repo-b", "repo-c"], repos_named: true });

    const some = viaDispatcher(["engine", "intent", "set-repos", "repo-a,repo-c"], projectDir);
    expect(some.exitCode, `${some.stdout}${some.stderr}`).toBe(0);
    expect(some.stdout.toString().trim()).toBe("This work now covers repo-a and repo-c. repo-b can be added back any time.");
    expect(recorded().repos).toEqual(["repo-a", "repo-c"]);
  });

  // The person's own address and the agent's quoted reason, through the entry
  // the agent runs: the clone lands and the words are recorded whole.
  test("intent add-repo --url through the dispatcher clones the repo and records the quoted reason", () => {
    const projectDir = makeProject();
    seedStateFile(projectDir, "state-mid-inception.md");
    const registry = join(projectDir, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
    rows[0].repos = ["repo-a"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    mkdirSync(join(projectDir, "repo-a", ".git"), { recursive: true });
    const source = mkdtempSync(join(tmpdir(), "aidlc-t230-remote-"));
    tempProjects.add(source);
    const gitRun = (cwd: string, args: string[]): void => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd,
        encoding: "utf-8",
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    mkdirSync(join(source, "work"));
    writeFileSync(join(source, "work", "api.ts"), "export const api = 1;\n");
    gitRun(join(source, "work"), ["init", "-q"]);
    gitRun(join(source, "work"), ["add", "-A"]);
    gitRun(join(source, "work"), ["commit", "-qm", "seed"]);
    gitRun(source, ["clone", "-q", "--bare", "work", "payments.git"]);
    const bare = join(source, "payments.git");

    // The packaged tree: recording the new repo's listing reads the stage graph.
    const added = viaDispatcher(
      ["engine", "intent", "add-repo", "payments", "--url", bare, "--reason", "the consent API lives there"],
      projectDir,
      { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR },
    );
    expect(added.exitCode, `${added.stdout}${added.stderr}`).toBe(0);
    expect(added.stdout.toString()).toContain(`Cloned payments from ${bare} and added it to this piece of work's repos.`);
    expect(existsSync(join(projectDir, "payments", "api.ts"))).toBe(true);
    expect((JSON.parse(readFileSync(registry, "utf-8"))[0] as { repos: string[] }).repos).toEqual(["payments", "repo-a"]);
    const audit = readdirSync(join(seededRecordDir(projectDir), "audit"))
      .map((file) => readFileSync(join(seededRecordDir(projectDir), "audit", file), "utf-8"))
      .join("\n");
    expect(audit).toContain("**Reason**: the consent API lives there");
  });

  test("space create mutates the same observable tree as space-create", () => {
    const directProject = makeProject();
    const routedProject = makeProject();
    const old = direct("aidlc-utility.ts", ["space-create", "router-space"], directProject);
    const routed = viaDispatcher(["engine", "space", "create", "router-space"], routedProject);

    expectSameRun(routed, old, "space create");
    expect(entriesUnder(join(routedProject, "aidlc", "spaces", "router-space"))).toEqual(
      entriesUnder(join(directProject, "aidlc", "spaces", "router-space")),
    );
  });

  test("config set forwards all settings and selectors without mutating unselected workflows", () => {
    const projectDir = makeProject();
    writeMinimalState(projectDir);
    const currentState = readFileSync(seededStateFile(projectDir), "utf-8") +
      "- **Review Override**: none\n" +
      "- **Change Control**: strict (set by you)\n" +
      "- **Sensors**: on (set by you)\n" +
      "- **Learnings**: on (set by you)\n" +
      "- **Summary Confirmation**: on (set by you)\n";
    writeFileSync(seededStateFile(projectDir), currentState);
    const selectedSpace = "ceremony-space";
    const selectedIntent = "selected-8000000000000002";
    const selectedSpaceDir = join(projectDir, "aidlc", "spaces", selectedSpace);
    cpSync(join(projectDir, "aidlc", "spaces", "default"), selectedSpaceDir, { recursive: true });
    const selectedRecord = join(selectedSpaceDir, "intents", selectedIntent);
    cpSync(seededRecordDir(projectDir), selectedRecord, { recursive: true });

    const changed = viaDispatcher([
      "engine", "config", "set", "depth", "minimal",
      "--test-strategy", "comprehensive", "--review", "advisory",
      "--guard-policy", "relaxed", "--sensors", "off", "--learnings", "off",
      "--summary-confirmation", "off", "--guard.state-transition", "off",
      "--intent", selectedIntent, "--space", selectedSpace,
    ], projectDir);
    expect(changed.exitCode, changed.stderr.toString()).toBe(0);
    const selectedState = readFileSync(join(selectedRecord, "aidlc-state.md"), "utf-8");
    for (const [field, value] of [
      // Nobody asked for any of them, so each is the command's.
      ["Depth", "Minimal"], ["Test Strategy", "Comprehensive"], ["Review Override", "advisory"],
      ["Guard Policy", "relaxed (set by a command)"], ["Guards Off", "state-transition (set by a command)"],
      ["Sensors", "off (set by a command)"],
      ["Learnings", "off (set by a command)"], ["Summary Confirmation", "off (set by a command)"],
    ]) expect(selectedState).toContain(`- **${field}**: ${value}\n`);
    // The record's retired Change Control line was renamed in place, not duplicated.
    expect(selectedState).not.toContain("- **Change Control**:");
    const settingsAudit = readdirSync(join(selectedRecord, "audit"))
      .filter((name) => name.endsWith(".md"))
      .map((name) => readFileSync(join(selectedRecord, "audit", name), "utf-8"))
      .join("\n");
    expect([...settingsAudit.matchAll(/\*\*Event\*\*: (DEPTH_CHANGED|TEST_STRATEGY_CHANGED|REVIEW_CLASS_CHANGED|GUARD_POLICY_SET|CHANGE_CONTROL_SET|GUARD_DISABLED|CEREMONY_SET)\n/g)]
      .map((match) => match[1]).sort()).toEqual([
        "CEREMONY_SET", "CEREMONY_SET", "CEREMONY_SET",
        "DEPTH_CHANGED", "GUARD_DISABLED", "GUARD_POLICY_SET", "REVIEW_CLASS_CHANGED", "TEST_STRATEGY_CHANGED",
      ]);

    for (const [cliKey, field, auditKey] of [
      ["sensors", "Sensors", "sensors"],
      ["learnings", "Learnings", "learnings"],
      ["summary-confirmation", "Summary Confirmation", "summary_confirmation"],
    ]) {
      const result = viaDispatcher([
        "engine", "config", "set", cliKey, "off",
        "--intent", selectedIntent, "--space", selectedSpace,
      ], projectDir);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readFileSync(join(selectedRecord, "aidlc-state.md"), "utf-8"))
        .toContain(`- **${field}**: off (set by a command)`);
      const auditDir = join(selectedRecord, "audit");
      const audit = readdirSync(auditDir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => readFileSync(join(auditDir, name), "utf-8"))
        .join("\n");
      const rows = audit.split("\n---\n").filter((row) =>
        row.includes("**Event**: CEREMONY_SET\n") && row.includes(`**Key**: ${auditKey}\n`)
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain("**Old**: on\n");
      expect(rows[0]).toContain("**New**: off\n");
      expect(rows[0]).toContain("**Source**: command\n");
    }
    expect(readFileSync(join(selectedRecord, "aidlc-state.md"), "utf-8")).toBe(selectedState);
    expect(readFileSync(seededStateFile(projectDir), "utf-8")).toBe(currentState);
    expect(readFileSync(seededStateFile(projectDir, selectedSpace), "utf-8"))
      .toBe(currentState);
  });

  test("public audit routes refuse forged ceremony settings", () => {
    const projectDir = makeProject();
    const recordBefore = entriesUnder(seededRecordDir(projectDir));
    for (const args of [
      ["append", "CEREMONY_SET", "--field", "Key=sensors", "--field", "New=off"],
      ["append-batch", JSON.stringify([{ eventType: "CEREMONY_SET", fields: { Key: "sensors", New: "off" } }])],
      ["append-raw", "Ceremony Set", "**Event**: CEREMONY_SET\n**Key**: sensors\n**New**: off"],
    ]) {
      const result = viaDispatcher(["engine", "audit", ...args], projectDir, {
        AIDLC_ALLOW_DIRECT_AUDIT_EVENTS: "0",
      });
      expect(result.exitCode).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("CEREMONY_SET");
      expect(entriesUnder(seededRecordDir(projectDir))).toEqual(recordBefore);
    }
  });

  test("legacy top-level engine forms are rejected", () => {
    for (const args of [
      ["state", "get", "Current Stage"],
      ["graph", "artifacts"],
      ["space", "list"],
      ["space-create", "legacy-space"],
      ["init"],
      ["upgrade"],
      ["rollback"],
      ["versions", "list"],
      ["harness", "list"],
      ["package", "verify", "/tmp/release"],
      ["plugin", "list"],
      ["completions", "bash"],
    ]) {
      const routed = viaDispatcher(args, REPO_ROOT);
      expect(routed.exitCode, args.join(" ")).toBe(2);
      expect(routed.stderr.toString()).toContain(`error: unknown command '${args[0]}'`);
    }
  });

  test("semantic intent create receives project mutation policy", () => {
    const projectDir = makeProject();
    const result = viaDispatcher(
      ["engine", "intent", "create", "--scope", "poc"],
      projectDir,
      { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).not.toContain("does not permit filesystem mutation");
    const intentsDir = join(projectDir, "aidlc", "spaces", "default", "intents");
    const activeIntent = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
    const state = readFileSync(join(intentsDir, activeIntent, "aidlc-state.md"), "utf-8");
    expect(state).toContain("- **Scope**: poc");
  });

  test("engine project roots cannot overlap machine install or command paths", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t230-machine-project-"));
    tempProjects.add(root);
    const install = join(root, "install");
    const bin = join(root, "bin");
    mkdirSync(install, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const candidates = [
      root,
      install,
      join(install, "retained-runtime"),
      bin,
    ];
    for (const project of candidates) {
      mkdirSync(join(project, ".git"), { recursive: true });
    }
    if (process.platform !== "win32") {
      const target = join(install, "aliased-runtime");
      mkdirSync(join(target, ".git"), { recursive: true });
      const alias = join(root, "project-alias");
      symlinkSync(target, alias, "dir");
      candidates.push(alias);

      const ancestorAliasRoot = mkdtempSync(
        join(tmpdir(), "aidlc-t230-machine-project-alias-"),
      );
      tempProjects.add(ancestorAliasRoot);
      const ancestorAlias = join(ancestorAliasRoot, "project");
      symlinkSync(root, ancestorAlias, "dir");
      candidates.push(ancestorAlias);
    }

    for (const project of candidates) {
      const result = viaDispatcher(
        [
          "engine",
          "intent",
          "create",
          "--scope",
          "poc",
          "--project-dir",
          project,
        ],
        REPO_ROOT,
        {
          AIDLC_INSTALL_ROOT: install,
          AIDLC_BIN_DIR: bin,
        },
      );
      expect(result.exitCode, project).toBe(1);
      expect(result.stderr.toString()).toContain(
        "Start the session from your project's folder.",
      );
      expect(existsSync(join(project, "aidlc", "spaces"))).toBe(false);
    }

    const aliasProject = candidates[0];
    for (const args of [
      ["--claim", "machine-unit"],
      ["--release", "machine-unit"],
    ]) {
      const result = viaDispatcher(
        [...args, "--project-dir", aliasProject],
        REPO_ROOT,
        {
          AIDLC_INSTALL_ROOT: install,
          AIDLC_BIN_DIR: bin,
        },
      );
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "cannot use an AI-DLC machine install or command directory as its project directory",
      );
    }

    writeFileSync(join(aliasProject, ".aidlc-version"), "9.9.9\n");
    const pinnedStatus = viaDispatcher(
      ["engine", "status", "--project-dir", aliasProject],
      REPO_ROOT,
      {
        AIDLC_INSTALL_ROOT: install,
        AIDLC_BIN_DIR: bin,
      },
    );
    expect(pinnedStatus.exitCode).toBe(1);
    expect(`${pinnedStatus.stdout}${pinnedStatus.stderr}`).toContain(
      "Start the session from your project's folder.",
    );
    expect(`${pinnedStatus.stdout}${pinnedStatus.stderr}`).not.toContain(
      "pin is not registered",
    );

    const parentProject = mkdtempSync(
      join(tmpdir(), "aidlc-t230-machine-parent-project-"),
    );
    tempProjects.add(parentProject);
    mkdirSync(join(parentProject, ".git"));
    const nestedInstall = join(parentProject, "aidlc");
    const nestedBin = join(root, "parent-project-bin");
    mkdirSync(nestedInstall, { recursive: true });
    const parentResult = viaDispatcher(
      [
        "engine",
        "intent",
        "create",
        "--scope",
        "poc",
        "--project-dir",
        parentProject,
      ],
      REPO_ROOT,
      {
        AIDLC_INSTALL_ROOT: nestedInstall,
        AIDLC_BIN_DIR: nestedBin,
      },
    );
    expect(parentResult.exitCode).toBe(1);
    expect(`${parentResult.stdout}${parentResult.stderr}`).toContain(
      "Start the session from your project's folder.",
    );
    expect(existsSync(join(nestedInstall, "spaces"))).toBe(false);

    if (process.platform !== "win32") {
      const symlinkProject = mkdtempSync(
        join(tmpdir(), "aidlc-t230-machine-symlink-parent-"),
      );
      const externalMachine = mkdtempSync(
        join(tmpdir(), "aidlc-t230-machine-symlink-target-"),
      );
      tempProjects.add(symlinkProject);
      tempProjects.add(externalMachine);
      mkdirSync(join(symlinkProject, ".git"));
      const linkedInstall = join(symlinkProject, "aidlc");
      symlinkSync(externalMachine, linkedInstall, "dir");
      // The root may be configured through the project's symlink or by its
      // real path; either way the engine's writes under <project>/aidlc would
      // land in the machine tree, so both spellings must be refused.
      for (const installRoot of [linkedInstall, externalMachine]) {
        const symlinkResult = viaDispatcher(
          [
            "engine",
            "intent",
            "create",
            "--scope",
            "poc",
            "--project-dir",
            symlinkProject,
          ],
          REPO_ROOT,
          {
            AIDLC_INSTALL_ROOT: installRoot,
            AIDLC_BIN_DIR: join(root, "symlink-project-bin"),
          },
        );
        expect(symlinkResult.exitCode, installRoot).toBe(1);
        expect(`${symlinkResult.stdout}${symlinkResult.stderr}`).toContain(
          "Start the session from your project's folder.",
        );
        expect(existsSync(join(externalMachine, "spaces"))).toBe(false);
      }
    }
  });

  test("literal or equals-form --project-dir cannot route engine writes into a machine root", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t230-machine-spelling-"));
    tempProjects.add(root);
    const install = join(root, "install");
    const runtime = join(install, "versions", "2.7.0", "runtime", "claude");
    mkdirSync(join(runtime, ".git"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    const projectDir = makeProject();
    const registry = join(
      projectDir,
      "aidlc",
      "spaces",
      "default",
      "intents",
      "intents.json",
    );
    const registryBefore = readFileSync(registry, "utf-8");
    const env = {
      AIDLC_INSTALL_ROOT: install,
      AIDLC_BIN_DIR: join(root, "bin"),
      AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR,
    };

    const equals = viaDispatcher(
      ["engine", "intent", "create", "--scope", "poc", `--project-dir=${runtime}`],
      projectDir,
      env,
    );
    expect(equals.exitCode).toBe(2);
    expect(equals.stderr.toString()).toContain(
      "--project-dir takes a separate path value; use --project-dir <path>",
    );

    for (const literal of [
      ["--", "--project-dir", runtime],
      ["--", `--project-dir=${runtime}`],
    ]) {
      const result = viaDispatcher(
        ["engine", "intent", "create", "--scope", "poc", ...literal],
        projectDir,
        env,
      );
      expect(result.exitCode, literal.join(" ")).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "intent-create does not accept positional arguments",
      );
    }
    expect(existsSync(join(runtime, "aidlc", "spaces"))).toBe(false);
    expect(readFileSync(registry, "utf-8")).toBe(registryBefore);
  });

  test("optional-project public commands run from a home directory that contains the machine roots", () => {
    const home = mkdtempSync(join(tmpdir(), "aidlc-t230-home-project-"));
    tempProjects.add(home);
    const env = {
      HOME: home,
      AIDLC_INSTALL_ROOT: join(home, ".local", "share", "aidlc"),
      AIDLC_BIN_DIR: join(home, ".local", "bin"),
      AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR,
    };
    // Doctor's verdict depends on the host; the contract here is that the
    // diagnostics run at all instead of being refused as a machine directory.
    const doctor = viaDispatcher(["doctor", "--json"], home, env);
    const report = JSON.parse(doctor.stdout.toString()) as {
      message: string;
      data?: { checks?: unknown[] };
    };
    expect(report.message).not.toContain(
      "cannot use an AI-DLC machine install or command directory",
    );
    expect(report.data?.checks?.length ?? 0).toBeGreaterThan(0);

    const models = viaDispatcher(["config", "models", "--show"], home, env);
    const output = `${models.stdout}${models.stderr}`;
    expect(output).not.toContain(
      "cannot use an AI-DLC machine install or command directory",
    );
    expect(models.exitCode, output).toBe(0);
    // The project itself may still never live inside a machine root.
    const inside = viaDispatcher(
      ["doctor", "--json", "--project-dir", join(home, ".local", "share", "aidlc")],
      home,
      env,
    );
    expect(inside.exitCode).toBe(1);
    expect(`${inside.stdout}${inside.stderr}`).toContain(
      "cannot use an AI-DLC machine install or command directory",
    );
  });

  // Every entry outside .git, each file with its bytes.
  const folderListing = (dir: string): string[] =>
    readdirSync(dir, { recursive: true }).map(String)
      .filter((rel) => rel.split(/[\\/]/)[0] !== ".git")
      .sort()
      .map((rel) => statSync(join(dir, rel)).isDirectory() ? `${rel}/` : `${rel}: ${readFileSync(join(dir, rel), "utf-8")}`);

  // A folder with no AI-DLC project in it is the person's own: the doctor
  // reads it and leaves it as it was, on disk and in git.
  test("doctor where there is no AI-DLC project leaves an empty folder and a git project as they were", () => {
    const empty = mkdtempSync(join(tmpdir(), "aidlc-t230-doctor-empty-"));
    const repo = mkdtempSync(join(tmpdir(), "aidlc-t230-doctor-repo-"));
    tempProjects.add(empty);
    tempProjects.add(repo);
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
    writeFileSync(join(repo, "README.md"), "hello\n");
    for (const args of [["init", "-q"], ["add", "README.md"], ["commit", "-qm", "first"]]) {
      expect(git(...args).status, args.join(" ")).toBe(0);
    }
    // As typed in a terminal: a chat's own variables would have it record that chat.
    const terminal = {
      CLAUDECODE: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDE_PID: "",
      CODEX_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      KIRO_SESSION_ID: "",
      AIDLC_SESSION_OVERRIDE: "",
    };
    for (const dir of [empty, repo]) {
      const before = folderListing(dir);
      const doctor = viaDispatcher(["doctor"], dir, terminal);
      expect(doctor.stdout.toString(), dir).toContain("AI-DLC doctor");
      expect(folderListing(dir), dir).toEqual(before);
    }
    expect(git("status", "--porcelain", "--ignored").stdout).toBe("");
  });

  test("doctor in a fresh clone of a project still makes AI-DLC's own copy of the space's method, kept out of git", () => {
    // What a clone holds: the committed aidlc/ and harness files, and none of
    // the engine folder, which git never carries. The seed is copied here
    // without one, since an earlier test in the same checkout can leave one in it.
    const project = mkdtempSync(join(tmpdir(), "aidlc-t230-doctor-clone-"));
    tempProjects.add(project);
    const seed = join(REPO_ROOT, "dist", "claude", "aidlc");
    cpSync(seed, join(project, "aidlc"), { recursive: true, filter: (src) => src !== join(seed, ".aidlc-engine") });
    const dataDir = join(project, ".claude", "tools", "data");
    mkdirSync(dataDir, { recursive: true });
    cpSync(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "data", "aidlc-stamp.json"), join(dataDir, "aidlc-stamp.json"));
    const engine = join(project, "aidlc", ".aidlc-engine");
    expect(existsSync(engine)).toBe(false);
    const doctor = viaDispatcher(["doctor"], project);
    expect(doctor.stdout.toString()).toContain("AI-DLC doctor");
    expect(readFileSync(join(engine, ".gitignore"), "utf-8")).toBe("*\n");
    const memory = join(project, "aidlc", "spaces", "default", "memory");
    const files = (dir: string): string[] =>
      readdirSync(dir, { recursive: true }).map(String).filter((rel) => rel.endsWith(".md")).sort();
    expect(files(join(engine, "active-memory"))).toEqual(files(memory));
  });

  test("host hooks stand aside in a folder that holds the machine roots, and AI-DLC itself names the step", () => {
    const home = mkdtempSync(join(tmpdir(), "aidlc-t230-home-hooks-"));
    tempProjects.add(home);
    const bin = join(home, ".local", "bin");
    const env = {
      HOME: home,
      AIDLC_INSTALL_ROOT: join(home, ".local", "share", "aidlc"),
      AIDLC_BIN_DIR: bin,
    };
    const payload = JSON.stringify({
      session_id: "t230-home-hooks",
      cwd: home,
      tool_name: "bash",
      tool_input: { command: "echo hi" },
    });

    // AI-DLC never runs here, so the person's other work goes on: Copilot's
    // tool guard gives no decision (its own permission rules apply), and
    // Cursor's failClosed guard gets an explicit allow.
    for (const args of [
      ["engine", "adapter", "copilot", "guard-tool-call"],
      ["engine", "hook", "copilot-adapter", "guard-tool-call"],
    ]) {
      const result = viaDispatcher(args, home, env, payload);
      expect(result.exitCode, args.join(" ")).toBe(0);
      expect(result.stdout.toString(), args.join(" ")).toBe("");
      expect(result.stderr.toString(), args.join(" ")).toBe("");
    }
    const cursor = viaDispatcher(["engine", "adapter", "cursor", "guards"], home, env, payload);
    expect(cursor.exitCode).toBe(0);
    expect(JSON.parse(cursor.stdout.toString())).toEqual({ permission: "allow" });

    // Every other host route stands aside quietly too.
    for (const args of [
      ["engine", "hook", "plan-approval-guard"],
      ["engine", "adapter", "copilot", "session-start"],
      ["engine", "statusline"],
    ]) {
      const result = viaDispatcher(args, home, env, payload);
      expect(result.exitCode, args.join(" ")).toBe(0);
      expect(result.stdout.toString(), args.join(" ")).toBe("");
      expect(result.stderr.toString(), args.join(" ")).toBe("");
    }
    expect(existsSync(join(home, "aidlc"))).toBe(false);

    // Asked for AI-DLC itself there, the engine says the one step.
    const asked = viaDispatcher(["engine", "orchestrate", "next"], home, env);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr.toString()).toContain(
      `AI-DLC can't run in ${home}. Start the session from your project's folder.`,
    );
    expect(existsSync(join(home, "aidlc"))).toBe(false);

    // A project that is itself named as the install stands aside the same way.
    const project = makeProject();
    const named = viaDispatcher(
      ["engine", "adapter", "copilot", "guard-tool-call"],
      project,
      { AIDLC_INSTALL_ROOT: project, AIDLC_BIN_DIR: bin },
      payload,
    );
    expect(named.exitCode).toBe(0);
    expect(named.stdout.toString()).toBe("");
  });

  test("--project-dir is global and may be interleaved with workspace tokens", () => {
    const projectDir = makeProject();
    const routed = viaDispatcher(
      ["engine", "space", "--project-dir", projectDir, "create", "interleaved-space"],
      REPO_ROOT,
    );

    expect(routed.exitCode).toBe(0);
    expect(existsSync(join(projectDir, "aidlc", "spaces", "interleaved-space"))).toBe(true);
  });

  test("duplicate --project-dir values fail before either project is mutated", () => {
    const trusted = makeProject();
    const target = makeProject();
    const result = viaDispatcher([
      "--project-dir",
      trusted,
      "engine",
      "space",
      "create",
      "must-not-exist",
      "--project-dir",
      target,
    ], REPO_ROOT);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain(
      "--project-dir may be specified only once",
    );
    expect(existsSync(join(trusted, "aidlc", "spaces", "must-not-exist"))).toBe(false);
    expect(existsSync(join(target, "aidlc", "spaces", "must-not-exist"))).toBe(false);
  });

  test("literal --project-dir task text cannot reroute compose policy", () => {
    const projectDir = makeProject();
    const literalDir = mkdtempSync(join(tmpdir(), "aidlc-t230-literal-project-"));
    tempProjects.add(literalDir);
    const result = viaDispatcher(
      ["compose", "--", "--project-dir", literalDir],
      projectDir,
      { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR },
    );

    expect(`${result.stdout}${result.stderr}`).not.toContain(
      "requires an installed project harness or recognized project directory",
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  // Config in that folder sets it up as a new project: the step when it is the
  // person's project before setup, the wrong one when they meant another. So
  // natively the refusal names config for that exact folder, then the two steps
  // that reach another one; the copy channel has no aidlc command. Our own
  // options are read before the person's words, so the flag goes right after
  // the tool (Bun under the name aidlc stands in for the native command). The
  // hook is the first-run path: its registrations run before any setup there.
  test("a project-required command from a folder that is not a project names the step that works", () => {
    const project = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "aidlc-t230-outside-"));
    tempProjects.add(outside);
    const launcherDir = mkdtempSync(join(tmpdir(), "aidlc-t230-launcher-"));
    tempProjects.add(launcherDir);
    const launcher = join(launcherDir, process.platform === "win32" ? "aidlc.exe" : "aidlc");
    try {
      linkSync(BUN, launcher);
    } catch {
      cpSync(BUN, launcher);
    }
    // The command under the name aidlc reads its data (the plans `next` lists
    // for the words) from the runtime beside it, as an install lays it out.
    cpSync(join(REPO_ROOT, "dist-release", "claude"), join(launcherDir, "runtime", "claude"), { recursive: true });
    const env = { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR };
    const payload = JSON.stringify({
      session_id: "t230-outside",
      cwd: outside,
      tool_name: "bash",
      tool_input: { command: "echo hi" },
    });
    for (const [tool, after] of [[BUN, "aidlc.ts"], [launcher, "aidlc"]]) {
      const config = after === "aidlc"
        ? `run aidlc config in ${outside} if that folder is your project; otherwise `
        : "";
      for (
        const command of [
          ["engine", "plugin", "list"],
          ["next", "add", "a", "login", "page"],
          ["engine", "hook", "guard-tool-call"],
        ]
      ) {
        const label = `${after} ${command.join(" ")}`;
        const stdin = command[1] === "hook" ? payload : undefined;
        const refused = run([tool, DISPATCHER, ...command], outside, env, stdin);
        expect(refused.exitCode, label).toBe(1);
        expect(refused.stderr.toString(), label).toContain(
          "requires an installed project harness or recognized project directory; " +
            `${config}run it from the project folder, or add --project-dir <path> right after ${after}\n`,
        );
        if (!config) expect(refused.stderr.toString(), label).not.toContain("aidlc config");
        const named = run([tool, DISPATCHER, "--project-dir", project, ...command], outside, env, stdin);
        expect(named.exitCode, `${label}: ${named.stderr}`).toBe(0);
      }
    }
  });
});

describe("t230 version-aware startup", () => {
  test("stable launcher pin classification matches every registered route", () => {
    for (const route of ROUTES) {
      const verb = route.verbs[0]?.split(/\s+/)[0] ?? "";
      const argv = route.namespace === "public"
        ? (route.group === "top" ? [verb] : [route.group, verb])
        : route.group === "top"
        ? [route.namespace, verb]
        : [route.namespace, route.group, verb];
      expect(
        launcherRouteUsesPin(argv),
        `${route.id}: ${argv.join(" ")}`,
      ).toBe(route.pinPolicy === "pinned");
    }
    for (const alias of ["--claim", "--release"]) {
      expect(launcherRouteUsesPin([alias, "unit-a"]), alias).toBe(true);
    }
  });

  test("legacy unit aliases retain pinned policy on normal projects", () => {
    const project = makeProject();
    for (const alias of ["--claim", "--release"]) {
      const result = viaDispatcher([alias, "unit-a"], project);
      const output = `${result.stdout}${result.stderr}`;
      expect(output).not.toContain("launcher pin policy drift");
      expect(output).not.toContain(
        "cannot use an AI-DLC machine install or command directory",
      );
      expect(output).not.toContain("AI-DLC can't run in");
    }
  });

  test("unpinned engine routes refuse a project from another major", () => {
    const project = makeProject();
    const stampPath = join(project, ".claude", "tools", "data", "aidlc-stamp.json");
    mkdirSync(dirname(stampPath), { recursive: true });
    cpSync(join(DIST_TOOLS_DIR, "data", "aidlc-stamp.json"), stampPath);
    const stamp = JSON.parse(readFileSync(stampPath, "utf-8")) as { frameworkVersion: string };
    stamp.frameworkVersion = "99.0.0";
    writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`);
    const result = viaDispatcher(["engine", "status", "--json"], project);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual(expect.objectContaining({
      schemaVersion: 1,
      ok: false,
      code: 1,
      message: expect.stringContaining("is incompatible with selected engine"),
      remediation: "aidlc use <installed-version> or aidlc config",
    }));
  });

  test("pinned dispatch rejects a path-only incomplete retained release", () => {
    const project = makeProject();
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-machine-"));
    const versionRoot = join(machine, "versions", "9.9.9");
    mkdirSync(join(versionRoot, "runtime", "claude"), { recursive: true });
    const executable = join(
      versionRoot,
      process.platform === "win32" ? "aidlc.exe" : "aidlc",
    );
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(project, ".aidlc-version"), "9.9.9\n");
    registerPinFixture(project, machine, "9.9.9", executable);
    const result = viaDispatcher(["engine", "status"], project, {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("not installed completely");
  });

  test("pinned validation is read-only and invalidates on executable content change", () => {
    const project = makeProject();
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-pin-cache-"));
    const root = join(machine, "versions", AIDLC_VERSION);
    const executable = join(root, process.platform === "win32" ? "aidlc.exe" : "aidlc");
    mkdirSync(root, { recursive: true });
    cpSync(join(REPO_ROOT, "dist-release", "claude"), join(root, "runtime", "claude"), {
      recursive: true,
    });
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(root, "version.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        version: AIDLC_VERSION,
        distributions: [{ name: "claude" }],
        assets: [{
          name: `aidlc-${targetTriple()}${process.platform === "win32" ? ".exe" : ""}`,
          sha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
        }],
      }, null, 2)}\n`,
    );
    writeFileSync(join(project, ".aidlc-version"), `${AIDLC_VERSION}\n`);
    registerPinFixture(project, machine, AIDLC_VERSION, executable);
    const env = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    };
    const inputA = JSON.stringify({ session_id: "t230-pin-cache-a" });
    const first = viaDispatcher( ["engine", "hook", "validate-state"], project, env, inputA);
    expect(first.exitCode, first.stderr.toString()).toBe(0);
    expect(existsSync(join(machine, "pin-resolution-cache"))).toBe(false);

    writeFileSync(executable, `${readFileSync(executable, "utf-8")}# changed\n`);
    const changed = viaDispatcher( ["engine", "hook", "validate-state"], project, env, inputA);
    expect(changed.exitCode).toBe(1);
    expect(changed.stderr.toString()).toContain("not installed completely");
  });

  test.skipIf(process.platform === "win32")(
    "pinned dispatch holds a retained-version reservation until the child exits",
    () => {
      const project = makeProject();
      const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-dispatch-reservation-"));
      const version = "9.9.8";
      const root = join(machine, "versions", version);
      const executable = join(root, "aidlc");
      const marker = join(project, "reservation-observed.txt");
      mkdirSync(root, { recursive: true });
      cpSync(join(REPO_ROOT, "dist-release", "claude"), join(root, "runtime", "claude"), {
        recursive: true,
      });
      const runtimeStampPath = join(
        root,
        "runtime",
        "claude",
        ".claude",
        "tools",
        "data",
        "aidlc-stamp.json",
      );
      const runtimeStamp = JSON.parse(readFileSync(runtimeStampPath, "utf-8")) as {
        frameworkVersion: string;
      };
      runtimeStamp.frameworkVersion = version;
      writeFileSync(runtimeStampPath, `${JSON.stringify(runtimeStamp, null, 2)}\n`);
      writeFileSync(
        executable,
        `#!/bin/sh\nif find "$AIDLC_INSTALL_ROOT/reservations" -type f -print -quit 2>/dev/null | grep -q .; then printf 'reserved\\n' > ${JSON.stringify(marker)}; else printf 'missing\\n' > ${JSON.stringify(marker)}; fi\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "version.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          version,
          distributions: [{ name: "claude" }],
          assets: [{
            name: `aidlc-${targetTriple()}`,
            sha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
          }],
        }, null, 2)}\n`,
      );
      writeFileSync(join(project, ".aidlc-version"), `${version}\n`);
      registerPinFixture(project, machine, version, executable);

      const result = viaDispatcher(["engine", "status"], project, {
        AIDLC_INSTALL_ROOT: machine,
        AIDLC_BIN_DIR: join(machine, "bin"),
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readFileSync(marker, "utf-8")).toBe("reserved\n");
      expect(readdirSync(join(machine, "reservations"))).toEqual([]);
    },
  );

  // A project pinned to another release runs that release, which reads its
  // own files where it keeps them: the dispatcher hands every route over
  // before anything of this release could move them into aidlc/.aidlc-engine/.
  test.skipIf(process.platform === "win32")(
    "a pinned project's hook, command, statusline and doctor move none of its engine files",
    () => {
      const project = makeProject();
      const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-pinned-layout-"));
      const version = "9.9.7";
      const root = join(machine, "versions", version);
      const executable = join(root, "aidlc");
      mkdirSync(root, { recursive: true });
      cpSync(join(REPO_ROOT, "dist-release", "claude"), join(root, "runtime", "claude"), { recursive: true });
      const runtimeStampPath = join(root, "runtime", "claude", ".claude", "tools", "data", "aidlc-stamp.json");
      const runtimeStamp = JSON.parse(readFileSync(runtimeStampPath, "utf-8")) as { frameworkVersion: string };
      runtimeStamp.frameworkVersion = version;
      writeFileSync(runtimeStampPath, `${JSON.stringify(runtimeStamp, null, 2)}\n`);
      writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(
        join(root, "version.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          version,
          distributions: [{ name: "claude" }],
          assets: [{
            name: `aidlc-${targetTriple()}`,
            sha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
          }],
        }, null, 2)}\n`,
      );
      writeFileSync(join(project, ".aidlc-version"), `${version}\n`);
      registerPinFixture(project, machine, version, executable);
      const earlier = {
        ".aidlc-clone-id": "0a1b2c3d4e5f\nhost-one\n",
        ".aidlc-sessions/s-one.binding.json": '{"space":"default"}\n',
        ".aidlc-unit-scope.json": '{"version":1,"unit":"u1"}\n',
      };
      for (const [rel, bytes] of Object.entries(earlier)) writeFileSync(join(project, "aidlc", rel), bytes);
      // The files the fixture's shell put in the engine folder: none is added.
      const engineFolder = join(project, "aidlc", ".aidlc-engine");
      const listed = (): string[] => existsSync(engineFolder)
        ? readdirSync(engineFolder, { recursive: true }).map(String)
          .filter((rel) => statSync(join(engineFolder, rel)).isFile()).sort()
        : [];
      const before = listed();
      const env = { AIDLC_INSTALL_ROOT: machine, AIDLC_BIN_DIR: join(machine, "bin") };
      for (const [argv, input] of [
        [["engine", "hook", "validate-state"], JSON.stringify({ session_id: "s-one" })],
        [["engine", "status"], undefined],
        [["engine", "statusline"], JSON.stringify({ session_id: "s-one", workspace: { current_dir: project } })],
        // Doctor runs this release's checks in the pinned project.
        [["doctor"], undefined],
      ] as const) {
        const result = viaDispatcher([...argv], project, env, input);
        if (argv[0] !== "doctor") expect(result.exitCode, `${argv.join(" ")}: ${result.stderr.toString()}`).toBe(0);
        expect(listed(), argv.join(" ")).toEqual(before);
        for (const [rel, bytes] of Object.entries(earlier)) {
          expect(readFileSync(join(project, "aidlc", rel), "utf-8"), `${argv.join(" ")}: ${rel}`).toBe(bytes);
        }
      }
    },
  );

  // `kiro` reaches the same KAS adapter once the rows share that name: the
  // installed tree's layout, not the adapter name, keeps stdin unread.
  for (const harness of ["kiro-ide", "kiro"] as const) test(`Kiro IDE adapter routing never waits for its open stdin pipe (engine adapter ${harness})`, async () => {
    const project = makeProject();
    cpSync(
      join(REPO_ROOT, "dist", "kiro-ide", ".kiro"),
      join(project, ".kiro"),
      { recursive: true },
    );
    const child = spawn(
      BUN,
      [DISPATCHER, "engine", "adapter", harness, "mint", "--project-dir", project],
      {
        cwd: project,
        env: childEnv(project, {
          AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR,
          USER_PROMPT: "{}",
          VSCODE_PID: "23002",
        }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit));
    try {
      const outcome = await Promise.race([
        exited,
        new Promise<"timeout">((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout("timeout"),
            remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS));
        }),
      ]);
      expect(outcome, stderr).not.toBe("timeout");
      expect(outcome, stderr).toBe(0);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin.destroy();
      await exited;
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t230 dispatcher global flag translation", () => {
  // The dispatcher's own flags are its own only while it is still reading the
  // route and the subcommand's verb. Once a word of the person's has appeared,
  // every token is the subcommand's argv, so a flag that looks like one of ours
  // among their words stays exactly where they typed it: nothing of theirs is
  // taken, resolved into a path, or moved to the end of their sentence.
  test("a flag of ours among the person's own words stays where they typed it", () => {
    const words = ["next", "add", "a", "--project-dir", "flag", "to", "the", "CLI"];
    expect(resolveAction(["engine", "orchestrate", ...words])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: words,
    });
    const global = ["next", "add", "a", "--json", "flag", "to", "the", "CLI"];
    expect(resolveAction(["engine", "orchestrate", ...global])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: global,
    });
    // A sentence of theirs that opens with a workspace noun is still theirs:
    // only that command's own shape makes the line the command.
    const noun = ["next", "space", "is", "what", "i", "want", "--project-dir", "x"];
    expect(resolveAction(["engine", "orchestrate", ...noun])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: noun,
    });
  });

  // What is wrong with one of our own options is the person's to act on only
  // where our options are read. Among their own words the same token is a word
  // of theirs, so the line keeps the request they typed instead of answering
  // them about an option they never used.
  test("a mistake in one of our options is still their word among their words", () => {
    for (const words of [
      ["next", "add", "a", "--project-dir=/x", "flag", "to", "the", "CLI"],
      ["next", "drop", "the", "--project-dir"],
      ["next", "rename", "--project-dir", "/x", "and", "--project-dir", "/y"],
    ]) {
      expect(resolveAction(["engine", "orchestrate", ...words])).toEqual({
        type: "delegate",
        tool: "aidlc-orchestrate.ts",
        args: words,
      });
    }
    // Where our options are read, each one is still answered as before.
    const said = (argv: string[]): string => {
      const action = resolveAction(argv);
      return action.type === "error" ? action.message : `resolved as ${action.type}`;
    };
    expect(said(["--project-dir=/x", "doctor"]))
      .toBe("aidlc: --project-dir takes a separate path value; use --project-dir <path>\n");
    expect(said(["doctor", "--project-dir"])).toBe("aidlc: --project-dir requires a path value\n");
    expect(said(["--project-dir", "/x", "--project-dir", "/y", "doctor"]))
      .toBe("aidlc: --project-dir may be specified only once\n");
  });

  // A flag `next` takes with no value takes no word, so the word after it is
  // theirs and a flag of ours after it is one of their words too, on the
  // request route and on the shortcuts that stand for it.
  test("a flag of ours after a flag that takes no value and a word of theirs stays where they typed it", () => {
    for (const words of [
      ["next", "--new-intent", "fix", "--project-dir", "handling"],
      ["next", "--resume", "fix", "--verbose", "output"],
      ["next", "--new-intent", "help", "me", "add", "--project-dir", "handling"],
    ]) {
      expect(resolveAction(["engine", "orchestrate", ...words])).toEqual({
        type: "delegate",
        tool: "aidlc-orchestrate.ts",
        args: words,
      });
    }
    for (const shortcut of [["--resume", "fix"], ["--scope", "bugfix", "fix"]]) {
      expect(resolveAction([...shortcut, "--project-dir", "handling"])).toEqual({
        type: "delegate",
        tool: "aidlc-orchestrate.ts",
        args: ["next", ...shortcut, "--project-dir", "handling"],
      });
    }
    // With no word of theirs on the line the option is still ours.
    expect(resolveAction(["--resume", "--project-dir", "relative/project"])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: ["next", "--project-dir", resolve(process.cwd(), "relative/project"), "--resume"],
    });
  });

  // Every reader of the line takes the same boundary, not just the resolver:
  // the project policy and the delegate's environment read it too, and before
  // this they resolved the person's own word as the folder to work in. Then an
  // ordinary request came back refused as if the project were not installed,
  // and the run wrote a folder named after their word. This drives the real
  // dispatcher, because a resolver-level check cannot see either reader.
  test("a request naming one of our options is not refused as a bad project", () => {
    const project = makeProject();
    const words = ["next", "add", "a", "--project-dir", "flag", "to", "the", "CLI"];
    const run = viaDispatcher(words, project);
    const output = `${run.stdout}${run.stderr}`;
    expect(output).not.toContain("requires an installed project harness");
    expect(output).not.toContain("recognized project directory");
    expect(existsSync(join(project, "flag"))).toBe(false);
    // The same line with no option-shaped word of theirs is the control.
    const control = viaDispatcher(["next", "add", "a", "flag", "to", "the", "CLI"], project);
    expect(run.exitCode).toBe(control.exitCode);
  });

  /** The delegate's own argv, or a loud failure when the route resolved elsewhere. */
  const delegateArgs = (argv: string[]): string[] => {
    const action = resolveAction(argv);
    if (action.type !== "delegate") throw new Error(`${argv.join(" ")} resolved as ${action.type}`);
    return action.args;
  };
  const projectDirOf = (argv: string[]): string | undefined => {
    const action = resolveAction(argv);
    return "projectDir" in action ? action.projectDir : undefined;
  };

  test("the orderings every caller uses keep working", () => {
    // Ours before the route.
    expect(delegateArgs(["--project-dir", "/tmp/example", "engine", "orchestrate", "next"]))
      .toEqual(["next", "--project-dir", "/tmp/example"]);
    // Ours inside the route, before the verb.
    expect(delegateArgs(["engine", "config", "--project-dir", "/tmp/example", "set", "depth", "minimal"]))
      .toEqual(["config-change", "--depth", "minimal", "--project-dir", "/tmp/example"]);
    // Ours straight after the subcommand's verb.
    expect(delegateArgs(["engine", "bolt", "start", "--project-dir", "relative/project"]))
      .toEqual(["start", "--project-dir", resolve(process.cwd(), "relative/project")]);
    // A top-level command's own flag, which follows a route word, not a word of theirs.
    expect(delegateArgs(["doctor", "--json"])).toEqual(["doctor", "--json"]);
    // A workspace command on the request route, whole: it is that command, so
    // our option is ours wherever it sits and a relative path still resolves.
    // Its own option goes right after `next`, which is where the delegate
    // reads it: ahead of anything that could be a word of theirs.
    expect(delegateArgs([
      "engine", "orchestrate", "next", "space", "--project-dir", "relative/project", "create", "teamB",
    ])).toEqual([
      "next", "--project-dir", resolve(process.cwd(), "relative/project"), "space", "create", "teamB",
    ]);
    expect(delegateArgs(["next", "intent", "--project-dir", "relative/project"]))
      .toEqual(["next", "--project-dir", resolve(process.cwd(), "relative/project"), "intent"]);
    // A command of the engine's own in a fixed shape: no word of theirs rides
    // on it, and its own grammar refuses an extra token, so our option is ours
    // wherever it sits. t229 drives these two through the real dispatcher.
    expect(delegateArgs(["engine", "intent", "switch", "archive", "--project-dir", "/tmp/example"]))
      .toEqual(["intent", "switch", "archive", "--project-dir", "/tmp/example"]);
    expect(delegateArgs(["engine", "space", "switch", "teamB", "--project-dir", "relative/project"]))
      .toEqual(["space", "switch", "teamB", "--project-dir", resolve(process.cwd(), "relative/project")]);
    // One route word that stands for two: still a route word, so the flag after
    // it is ours and a relative path still resolves against where they are.
    expect(delegateArgs(["compose", "--project-dir", "relative/project"]))
      .toEqual(["next", "--project-dir", resolve(process.cwd(), "relative/project"), "compose"]);
    // A name the person gave, with our flag after it: the delegated tool reads
    // the flag itself, so the path reaches it whole either way.
    expect(delegateArgs(["engine", "intent", "add-repo", "app-b", "--project-dir", "/elsewhere"]))
      .toEqual(["intent", "add-repo", "app-b", "--project-dir", "/elsewhere"]);
    expect(delegateArgs(["config", "models", "--agent", "developer", "--effort", "high", "--project", "--yes"]))
      .toEqual(["config", "models", "--agent", "developer", "--effort", "high", "--project", "--yes"]);
    // The hooks, adapters and the statusline: their argv is this engine's own.
    expect(projectDirOf(["engine", "hook", "record-human-turn", "--project-dir", "/tmp/example"]))
      .toBe("/tmp/example");
    expect(projectDirOf(["engine", "adapter", "kiro-ide", "record-human-turn", "--project-dir", "/tmp/example"]))
      .toBe("/tmp/example");
    // `--json` on a read-only command of ours still reaches the dispatcher.
    const version = resolveAction(["version", "--json"]) as { type: string; json?: boolean };
    expect(version.type).toBe("version");
    expect(version.json).toBe(true);
  });

  // A leading `compose` after `next` is the engine's own verb, as the
  // orchestrator's launcher reads it, so both take the same folder.
  test("a folder after `next compose` is ours in front of their words and theirs among them", () => {
    expect(resolveAction(["engine", "orchestrate", "next", "compose", "--project-dir", "/tmp/example", "--", "their words"]))
      .toEqual({
        type: "delegate",
        tool: "aidlc-orchestrate.ts",
        args: ["next", "compose", "--project-dir", "/tmp/example", "--", "their words"],
      });
    const words = ["next", "compose", "fix", "the", "--project-dir", "handling"];
    expect(resolveAction(["engine", "orchestrate", ...words])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: words,
    });
  });

  test("extracts --project-dir before noun/verb parsing and restores it for delegation", () => {
    expect(resolveAction(["engine", "space", "--project-dir", "/tmp/example", "create", "teamB"])).toEqual({
      type: "delegate",
      tool: "aidlc-utility.ts",
      args: ["space-create", "teamB", "--project-dir", "/tmp/example"],
    });
    expect(resolveAction(["--project-dir", "/tmp/example", "space-create", "teamC"]).type)
      .toBe("error");
    expect(resolveAction(["engine", "bolt", "start", "--project-dir", "relative/project"])).toEqual({
      type: "delegate",
      tool: "aidlc-bolt.ts",
      args: ["start", "--project-dir", resolve(process.cwd(), "relative/project")],
    });
    expect(resolveAction(["--json", "system", "versions", "list"])).toEqual({
      type: "delegate",
      tool: TOOLS.lifecycle,
      args: ["versions", "list", "--json"],
    });
  });

  test("places global --project-dir before the literal task delimiter", () => {
    expect(
      resolveAction(["--project-dir", "/tmp/example", "compose", "--", "--scope", "migration"]),
    ).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: [
        "next",
        "compose",
        "--project-dir",
        "/tmp/example",
        "--",
        "--scope",
        "migration",
      ],
    });
    // Without an explicit flag the dispatcher pins its own resolved directory
    // ahead of the delimiter, so a delegate scanning argv for --project-dir
    // finds that first; the literal text after `--` is untouched.
    expect(resolveAction(["compose", "--", "--project-dir", "/tmp/literal"])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: [
        "next",
        "compose",
        "--project-dir",
        process.cwd(),
        "--",
        "--project-dir",
        "/tmp/literal",
      ],
    });
    expect(resolveAction(["compose", "--", "--scope", "migration"])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: ["next", "compose", "--project-dir", process.cwd(), "--", "--scope", "migration"],
    });
    expect(resolveAction(["compose", "--project-dir=/tmp/equals"])).toEqual({
      type: "error",
      code: 2,
      message: "aidlc: --project-dir takes a separate path value; use --project-dir <path>\n",
    });
    expect(resolveAction([
      "--project-dir",
      "/tmp/example",
      "compose",
      "--",
      "--project-dir",
      "/tmp/literal",
    ])).toEqual({
      type: "delegate",
      tool: "aidlc-orchestrate.ts",
      args: [
        "next",
        "compose",
        "--project-dir",
        "/tmp/example",
        "--",
        "--project-dir",
        "/tmp/literal",
      ],
    });
  });

  test("install-profile receives only the deliberate user-home mutation scope", () => {
    const projectDir = makeProject();
    const home = mkdtempSync(join(tmpdir(), "aidlc-t230-profile-home-"));
    tempProjects.add(home);
    const profile = join(home, ".profile");
    const bin = join(home, ".local", "bin");
    const result = viaDispatcher(
      [
        "system",
        "lifecycle",
        "install-profile",
        "--profile",
        profile,
        "--bin-dir",
        bin,
      ],
      projectDir,
      {
        HOME: home,
        AIDLC_INSTALL_ROOT: join(home, ".local", "share", "aidlc"),
        AIDLC_BIN_DIR: bin,
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(readFileSync(profile, "utf-8")).toContain("# BEGIN AI-DLC:PATH");

    const replacementBin = join(home, "bin-replacement");
    const replaced = viaDispatcher(
      [
        "system",
        "lifecycle",
        "install-profile",
        "--profile",
        profile,
        "--bin-dir",
        replacementBin,
      ],
      projectDir,
      {
        HOME: home,
        AIDLC_INSTALL_ROOT: join(home, ".local", "share", "aidlc"),
        AIDLC_BIN_DIR: bin,
      },
    );
    expect(replaced.exitCode, replaced.stderr.toString()).toBe(0);
    const updated = readFileSync(profile, "utf-8");
    expect(updated.match(/^# BEGIN AI-DLC:PATH$/gm)).toHaveLength(1);
    expect(updated.match(/^# END AI-DLC:PATH$/gm)).toHaveLength(1);
    // The profile is shell source: literal Windows backslashes are escaped
    // inside its double-quoted PATH assignment.
    expect(updated).toContain(`export PATH="${replacementBin.replaceAll("\\", "\\\\")}:$PATH"`);
    expect(updated).not.toContain(`export PATH="${bin.replaceAll("\\", "\\\\")}:$PATH"`);
  });

  test("install-profile cannot overwrite machine control files", () => {
    const projectDir = makeProject();
    const home = mkdtempSync(join(tmpdir(), "aidlc-t230-profile-machine-"));
    tempProjects.add(home);
    const install = join(home, ".local", "share", "aidlc");
    const bin = join(home, ".local", "bin");
    const profile = join(install, "active-version");
    mkdirSync(install, { recursive: true });
    writeFileSync(profile, `${AIDLC_VERSION}\n`);
    const result = viaDispatcher(
      [
        "system",
        "lifecycle",
        "install-profile",
        "--profile",
        profile,
        "--bin-dir",
        bin,
      ],
      projectDir,
      {
        HOME: home,
        AIDLC_INSTALL_ROOT: install,
        AIDLC_BIN_DIR: bin,
      },
    );

    expect(result.exitCode).toBe(4);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "user-home mutation scope cannot mutate machine path",
    );
    expect(readFileSync(profile, "utf-8")).toBe(`${AIDLC_VERSION}\n`);
  });

  test("install-profile rejects malformed marker layouts without writing", () => {
    const projectDir = makeProject();
    const home = mkdtempSync(join(tmpdir(), "aidlc-t230-profile-markers-"));
    tempProjects.add(home);
    const profile = join(home, ".profile");
    const bin = join(home, ".local", "bin");
    const cases = [
      "# END AI-DLC:PATH\nkeep-this-line\n# BEGIN AI-DLC:PATH\n",
      "# BEGIN AI-DLC:PATH\none\n# END AI-DLC:PATH\n# BEGIN AI-DLC:PATH\ntwo\n# END AI-DLC:PATH\n",
      "# BEGIN AI-DLC:PATH\nmissing-end\n",
      "prefix # BEGIN AI-DLC:PATH suffix\n# END AI-DLC:PATH\n",
    ];
    for (const content of cases) {
      writeFileSync(profile, content);
      const result = viaDispatcher(
        [
          "system",
          "lifecycle",
          "install-profile",
          "--profile",
          profile,
          "--bin-dir",
          bin,
        ],
        projectDir,
        {
          HOME: home,
          AIDLC_INSTALL_ROOT: join(home, ".local", "share", "aidlc"),
          AIDLC_BIN_DIR: bin,
        },
      );
      expect(result.exitCode, content).toBe(4);
      expect(`${result.stdout}${result.stderr}`).toContain(
        "profile AI-DLC PATH markers are missing, duplicated, or malformed",
      );
      expect(readFileSync(profile, "utf-8")).toBe(content);
    }
  });

  test("carries --project-dir into routing-only actions", () => {
    const projectDir = "/tmp/routed-project";
    for (const action of [
      resolveAction( ["engine", "hook", "validate-state", "--project-dir", projectDir]),
      resolveAction( ["engine", "statusline", "--project-dir", projectDir]),
      resolveAction( ["engine", "adapter", "codex", "validate-state", "--project-dir", projectDir]),
    ]) {
      expect("projectDir" in action ? action.projectDir : undefined).toBe(projectDir);
    }
  });

  test("a compiled engine pins the host's project for routes it loads from its payload", () => {
    // A host that sets no project variable names the project by the directory
    // it launches in. The statusline and the adapters resolve a project from
    // their host first, and the Bun dispatcher derives it from its own path.
    const keys = ["AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "KIRO_PROJECT_DIR"] as const;
    const saved = keys.map((key) => [key, process.env[key]] as const);
    const pinned = (argv: string[], compiled: boolean) => {
      const action = resolveAction(argv, compiled);
      return "projectDir" in action ? action.projectDir : undefined;
    };
    const payloadRoutes = [
      ["engine", "hook", "record-human-turn"],
      ["engine", "__sensor-script-file", "linter"],
    ];
    try {
      for (const key of keys) delete process.env[key];
      for (const argv of payloadRoutes) {
        expect(pinned(argv, true), argv.join(" ")).toBe(process.cwd());
        expect(pinned(argv, false), argv.join(" ")).toBeUndefined();
      }
      for (
        const argv of [
          ["engine", "statusline"],
          ["engine", "adapter", "codex", "validate-state"],
          ["engine", "adapter", "kiro", "record-human-turn"],
          ["engine", "adapter", "kiro-ide", "record-human-turn"],
        ]
      ) {
        expect(pinned(argv, true), argv.join(" ")).toBeUndefined();
      }
      process.env.CLAUDE_PROJECT_DIR = "/tmp/host-project";
      expect(pinned(payloadRoutes[0], true)).toBe("/tmp/host-project");
      expect(pinned([...payloadRoutes[0], "--project-dir", "/tmp/routed-project"], true))
        .toBe("/tmp/routed-project");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("pin policy is route-aware when --project-dir precedes the command", () => {
    const projectDir = makeProject();
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-pin-machine-"));
    tempProjects.add(machine);
    const versionRoot = join(machine, "versions", "99.0.0");
    const executable = join(
      versionRoot,
      process.platform === "win32" ? "aidlc.exe" : "aidlc",
    );
    mkdirSync(versionRoot, { recursive: true });
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(projectDir, ".aidlc-version"), "99.0.0\n");
    registerPinFixture(projectDir, machine, "99.0.0", executable);
    const machineEnv = {
      AIDLC_INSTALL_ROOT: machine,
      AIDLC_BIN_DIR: join(machine, "bin"),
    };

    const active = viaDispatcher(
      ["--project-dir", projectDir, "version"],
      projectDir,
      machineEnv,
    );
    expect(active.exitCode).toBe(0);
    expect(active.stdout.toString()).toMatch(
      /^aidlc \d+\.\d+\.\d+ \(runtime \d+\.\d+\.\d+\)\n$/,
    );
    expect(active.stderr.toString()).not.toContain("this project requires");

    const pinned = viaDispatcher(
      ["--json", "--project-dir", projectDir, "engine", "status"],
      projectDir,
      machineEnv,
    );
    expect(pinned.exitCode).toBe(1);
    expect(pinned.stderr.toString()).toBe("");
    expect(JSON.parse(pinned.stdout.toString())).toEqual(expect.objectContaining({
      schemaVersion: 1,
      ok: false,
      code: 1,
      message: "this project requires 99.0.0, which is not installed completely",
      remediation: "aidlc config --pin 99.0.0",
    }));

    const bootstrap = viaDispatcher(
      [
        "--project-dir",
        projectDir,
        "system",
        "lifecycle",
        "install-apply",
        "--from",
        join(projectDir, "missing-release"),
      ],
      projectDir,
      machineEnv,
    );
    expect(bootstrap.exitCode).toBe(4);
    expect(bootstrap.stderr.toString()).not.toContain("this project requires");

    const versions = viaDispatcher(
      ["--json", "system", "versions", "list"],
      projectDir,
      { AIDLC_INSTALL_ROOT: join(projectDir, "empty-machine") },
    );
    expect(versions.exitCode).toBe(0);
    expect(versions.stdout.toString()).not.toContain("this project requires");
  });

  test("sensor worker routes by registered id, never by caller-supplied path", () => {
    expect(resolveAction(["engine", "__sensor-script-file", "linter"])).toEqual({
      type: "sensor-script-file",
      id: "linter",
      args: [],
    });
    expect(resolveAction(["engine", "__sensor-script-file", "/tmp/aidlc-sensor-evil.ts"]).type).toBe("error");
  });
});

const UNEXERCISED_DELEGATES: Partial<Record<string, string>> = {
  "aidlc-doctor.ts": "The only route has networkPolicy 'interactive-bounded'.",
  "aidlc-init.ts": "The only route has networkPolicy 'explicit-only'.",
  "aidlc-workspace-sync.ts": "The only route has networkPolicy 'required'.",
};

// Generalize the former four-case list: #1070's review-brief was routed and tested
// directly, yet unreachable through the compiled dispatcher. Per-command lists
// only guard what someone remembered to list.
function compiledParityCases(): Array<{ tool: string; routeId: string; argv: string[] }> {
  const cases: Array<{ tool: string; routeId: string; argv: string[] }> = [];
  tools: for (const tool of Object.values(TOOLS)) {
    for (const route of ROUTES) {
      if (
        (route.tool !== tool && route.kind !== "custom") ||
        route.networkPolicy !== "forbidden"
      ) continue;

      const nsPrefix = route.namespace === "public" ? [] : [route.namespace];
      const top = route.kind === "top-passthrough" ||
        route.kind === "top-prefix" || route.kind === "top-help";
      for (const verb of route.verbs) {
        const argv = [
          ...nsPrefix,
          ...(top ? [] : [route.group]),
          ...(verb.startsWith("<") ? [] : verb.split(" ")),
        ];
        const action = resolveAction(argv);
        if (action.type !== "delegate" || action.tool !== tool) continue;
        cases.push({ tool, routeId: route.id, argv });
        continue tools;
      }
    }
  }
  return cases;
}

describe("t230 dispatcher dev and compiled in-process modes", () => {
  test("compiled URL detection recognizes Bun virtual roots on Unix and Windows", () => {
    expect(isCompiledModuleUrl("file:///$bunfs/root/aidlc.ts")).toBe(true);
    expect(isCompiledModuleUrl("file:///B:/%7EBUN/root/aidlc.exe")).toBe(true);
    expect(isCompiledModuleUrl("B:\\~BUN\\root\\aidlc.exe")).toBe(true);
    expect(isCompiledModuleUrl("file:///workspace/core/tools/aidlc.ts")).toBe(false);
  });

  const cases = compiledParityCases();

  test("every delegate is exercised or explicitly excused", () => {
    expect(new Set([
      ...cases.map((item) => item.tool),
      ...Object.keys(UNEXERCISED_DELEGATES),
    ])).toEqual(new Set(Object.values(TOOLS)));
    expect(cases.filter((item) => UNEXERCISED_DELEGATES[item.tool])).toEqual([]);
  });

  for (const { tool, routeId, argv } of cases) {
    const title = `${tool} via ${routeId}: imported compiled main matches spawned dev dispatcher`;
    test(title, () => {
      expect(resolveAction(argv)).toMatchObject({ type: "delegate", tool });
      const projectDir = makeProject();
      const root = mkdtempSync(join(tmpdir(), "aidlc-t230-compiled-sandbox-"));
      tempProjects.add(root);
      const env = {
        AIDLC_INSTALL_ROOT: join(root, "install"),
        AIDLC_BIN_DIR: join(root, "bin"),
        AIDLC_OFFLINE: "1",
      };
      const dev = viaDispatcher(argv, projectDir, { AIDLC_DISPATCH_TOOLS_DIR: DIST_TOOLS_DIR, ...env });
      const compiled = viaImportedCompiledMain(argv, projectDir, env);
      expect(compiled.stderr.toString()).not.toContain("has no in-process delegate");
      expect(compiled.stderr.toString()).not.toContain("does not export main");
      // Each mode names the command its person types (aidlcInvocation): the
      // compiled engine `aidlc`, the projected Bun tree its own dispatcher.
      expectSameRun(compiled, asCompiledInvocation(dev), title);
    });
  }

  test("compiled main discovers an OpenCode project from shipped harness metadata", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-opencode-"));
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-opencode-machine-"));
    tempProjects.add(projectDir);
    tempProjects.add(machine);
    cpSync(join(REPO_ROOT, "dist", "opencode"), projectDir, { recursive: true });
    const result = viaImportedCompiledMain(
      ["doctor", "--project-dir", projectDir, "--json"],
      projectDir,
      {
        AIDLC_BIN_DIR: join(machine, "bin"),
        AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR,
        AIDLC_HARNESS_DIR: "",
        AIDLC_INSTALL_ROOT: machine,
      },
    );
    const report = JSON.parse(result.stdout.toString()) as {
      data: { checks: Array<{ label: string }> };
    };
    const labels = report.data.checks.map((check) => check.label);
    expect(labels.some((label) => label.includes("opencode.json or opencode.jsonc present")))
      .toBe(true);
    expect(labels.some((label) => label.includes(".claude/settings.json"))).toBe(false);
  });

  test("compiled main run by Codex in a project that also holds Claude Code reads the Codex install", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-codex-beside-claude-"));
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-codex-beside-claude-machine-"));
    tempProjects.add(projectDir);
    tempProjects.add(machine);
    cpSync(join(REPO_ROOT, "dist", "claude"), projectDir, { recursive: true });
    cpSync(join(REPO_ROOT, "dist", "codex"), projectDir, { recursive: true });
    const doctorLabels = (env: NodeJS.ProcessEnv): string[] => {
      const result = viaImportedCompiledMain(
        ["doctor", "--project-dir", projectDir, "--json"],
        projectDir,
        {
          AIDLC_BIN_DIR: join(machine, "bin"),
          AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR,
          AIDLC_HARNESS_DIR: "",
          AIDLC_HARNESS_NAME: "",
          AIDLC_INSTALL_ROOT: machine,
          CODEX_SESSION_ID: "",
          CODEX_THREAD_ID: "",
          // The shell these tests run in may be a Claude Code chat's.
          CLAUDECODE: "",
          CLAUDE_CODE_SESSION_ID: "",
          ...env,
        },
      );
      const report = JSON.parse(result.stdout.toString()) as {
        data: { checks: Array<{ label: string }> };
      };
      return report.data.checks.map((check) => check.label);
    };
    // Codex sets CODEX_SESSION_ID in every shell command its model runs.
    const codex = doctorLabels({ CODEX_SESSION_ID: "019a0000-0000-7000-8000-000000000230" });
    expect(codex.some((label) => label.startsWith("config.toml present"))).toBe(true);
    expect(codex).not.toContain("settings.json present");
    // Any other caller keeps the first install, as before.
    const other = doctorLabels({});
    expect(other).toContain("settings.json present");
    expect(other.some((label) => label.startsWith("config.toml present"))).toBe(false);
  });

  test("a Codex session picks the project's Codex install only when there is one and no harness is named", () => {
    // Codex's mark, as its manifest declares it (hostShell).
    const writeHarness = (projectDir: string, distribution: string, hostShell?: string[]): void => {
      const dataDir = join(projectDir, `.${distribution}`, "tools", "data");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        join(dataDir, "harness.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          name: distribution,
          distribution,
          harnessDir: `.${distribution}`,
          ...(hostShell ? { hostShell: { env: hostShell } } : {}),
        })}\n`,
      );
    };
    const both = mkdtempSync(join(tmpdir(), "aidlc-t230-codex-session-both-"));
    const claudeOnly = mkdtempSync(join(tmpdir(), "aidlc-t230-codex-session-claude-"));
    tempProjects.add(both);
    tempProjects.add(claudeOnly);
    writeHarness(both, "claude");
    writeHarness(both, "codex", ["CODEX_SESSION_ID", "CODEX_THREAD_ID"]);
    writeHarness(claudeOnly, "claude");
    const pick = (projectDir: string, env: NodeJS.ProcessEnv) => discoverableRuntimeHarness(projectDir, env)?.harnessDir;
    expect(pick(both, {})).toBe(".claude");
    expect(pick(both, { CODEX_SESSION_ID: "  " })).toBe(".claude");
    expect(pick(both, { CODEX_SESSION_ID: "019a0000-0000-7000-8000-000000000231" })).toBe(".codex");
    expect(pick(both, { CODEX_THREAD_ID: "019a0000-0000-7000-8000-000000000232" })).toBe(".codex");
    expect(pick(claudeOnly, { CODEX_SESSION_ID: "019a0000-0000-7000-8000-000000000231" })).toBe(".claude");
    expect(pick(both, { AIDLC_HARNESS_DIR: ".claude", CODEX_SESSION_ID: "019a0000-0000-7000-8000-000000000231" }))
      .toBe(".claude");
  });

  test("a Kiro tree's layout comes from its declaration, then its row name, then its conductor", () => {
    // Each shipped row declares its layout in harness.json.
    expect(kiroTreeLayout(join(REPO_ROOT, "dist", "kiro", ".kiro"))).toBe("agent-v1");
    expect(kiroTreeLayout(join(REPO_ROOT, "dist", "kiro-ide", ".kiro"))).toBe("kas");
    // The declaration wins over the row name, so a `kiro` row can be either layout.
    expect(kiroLayoutOf({ name: "kiro", kiroLayout: "kas" })).toBe("kas");
    expect(kiroLayoutOf({ name: "kiro-ide", kiroLayout: "agent-v1" })).toBe("agent-v1");
    // Trees installed before the field existed: the row name was the layout.
    expect(kiroLayoutOf({ name: "kiro-ide", distribution: "kiro-ide" })).toBe("kas");
    expect(kiroLayoutOf({ distribution: "kiro" })).toBe("agent-v1");
    expect(kiroLayoutOf({ name: "claude", kiroLayout: "elsewhere" })).toBeNull();
    // Without readable metadata the conductor file decides.
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-kiro-layout-"));
    tempProjects.add(projectDir);
    const tree = join(projectDir, ".kiro");
    mkdirSync(join(tree, "agents"), { recursive: true });
    expect(kiroTreeLayout(tree)).toBeNull();
    writeFileSync(join(tree, "agents", "aidlc.json"), "{}\n");
    expect(kiroTreeLayout(tree)).toBe("agent-v1");
    writeFileSync(join(tree, "agents", "aidlc-aidlc.md"), "---\nname: aidlc\n---\n");
    expect(kiroTreeLayout(tree)).toBe("kas");
    // A project installed before the conductor file was renamed still reads as the same tree.
    rmSync(join(tree, "agents", "aidlc-aidlc.md"));
    writeFileSync(join(tree, "agents", "aidlc.md"), "---\nname: aidlc\n---\n");
    expect(kiroTreeLayout(tree)).toBe("kas");
    mkdirSync(join(tree, "tools", "data"), { recursive: true });
    writeFileSync(join(tree, "tools", "data", "harness.json"), "{");
    expect(kiroTreeLayout(tree)).toBe("kas");
  });

  test("a project's Kiro layout trusts the KAS adapter's own name and reads the tree for `kiro`", () => {
    const saved = { name: process.env.AIDLC_HARNESS_NAME, dir: process.env.AIDLC_HARNESS_DIR };
    const restore = (key: "AIDLC_HARNESS_NAME" | "AIDLC_HARNESS_DIR", value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    try {
      process.env.AIDLC_HARNESS_DIR = ".kiro";
      for (const [row, expected] of [
        ["kiro-ide", { "kiro-ide": "kas", kiro: "kas", unset: "kas", claude: null }],
        ["kiro", { "kiro-ide": "kas", kiro: "agent-v1", unset: "agent-v1", claude: null }],
      ] as const) {
        const projectDir = mkdtempSync(join(tmpdir(), `aidlc-t230-installed-${row}-`));
        tempProjects.add(projectDir);
        cpSync(join(REPO_ROOT, "dist", row, ".kiro"), join(projectDir, ".kiro"), { recursive: true });
        for (const [name, layout] of Object.entries(expected)) {
          restore("AIDLC_HARNESS_NAME", name === "unset" ? undefined : name);
          expect(installedKiroLayout(projectDir), `${row} tree, AIDLC_HARNESS_NAME=${name}`).toBe(layout);
        }
      }
      process.env.AIDLC_HARNESS_DIR = ".claude";
      delete process.env.AIDLC_HARNESS_NAME;
      expect(installedKiroLayout(mkdtempSync(join(tmpdir(), "aidlc-t230-installed-claude-")))).toBeNull();
    } finally {
      restore("AIDLC_HARNESS_NAME", saved.name);
      restore("AIDLC_HARNESS_DIR", saved.dir);
    }
  });

  test("project harness discovery accepts a metadata-declared future harness", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-future-harness-"));
    tempProjects.add(projectDir);
    const dataDir = join(projectDir, ".future", "tools", "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "harness.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        distribution: "future",
        harnessDir: ".future",
      })}\n`,
    );
    expect(runtimeHarnessDir(projectDir)).toBe(".future");
    expect(discoverProjectHarnesses(projectDir)).toEqual([{
      distribution: "future",
      harnessDir: ".future",
      root: join(projectDir, ".future"),
    }]);
  });

  test("project harness discovery tolerates foreign metadata and preserves legacy precedence", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-harness-discovery-"));
    tempProjects.add(projectDir);

    const writeHarness = (
      directory: string,
      value: Record<string, unknown> | string,
    ): void => {
      const dataDir = join(projectDir, directory, "tools", "data");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        join(dataDir, "harness.json"),
        typeof value === "string" ? value : `${JSON.stringify(value)}\n`,
      );
    };
    writeHarness(".foreign", "{");
    writeHarness(".claude.bak", {
      schemaVersion: 1,
      distribution: "claude",
      harnessDir: ".claude",
    });
    writeHarness(".aidlc", {
      schemaVersion: 1,
      distribution: "opencode",
      harnessDir: ".aidlc",
    });
    writeHarness(".codex", {
      schemaVersion: 1,
      distribution: "codex",
      harnessDir: ".codex",
    });
    writeHarness(".claude", { harnessDir: ".claude", rulesSubdir: "rules" });

    expect(discoverProjectHarnesses(projectDir).map((item) => item.distribution))
      .toEqual(["claude", "codex", "opencode"]);
    expect(runtimeHarnessDir(projectDir)).toBe(".claude");
  });

  // A directory the user can enter but not list (execute without read
  // permission). Windows ignores these modes, and root bypasses them.
  const unreadableModesApply = process.platform !== "win32" && process.getuid?.() !== 0;

  test.skipIf(!unreadableModesApply)("compiled main runs a harness-free command from an unreadable working directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "aidlc-t230-unreadable-cwd-"));
    const machine = mkdtempSync(join(tmpdir(), "aidlc-t230-unreadable-machine-"));
    tempProjects.add(cwd);
    tempProjects.add(machine);
    chmodSync(cwd, 0o311);
    try {
      const result = viaImportedCompiledMain(["version"], cwd, {
        AIDLC_BIN_DIR: join(machine, "bin"),
        AIDLC_DISPATCH_TOOLS_DIR: CORE_TOOLS_DIR,
        AIDLC_HARNESS_DIR: "",
        AIDLC_HARNESS_NAME: "",
        AIDLC_INSTALL_ROOT: machine,
      });
      expect(result.stderr.toString()).not.toContain("EACCES");
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain(`aidlc ${AIDLC_VERSION}`);
    } finally {
      chmodSync(cwd, 0o755);
    }
  });

  test.skipIf(!unreadableModesApply)("an unreadable working directory resolves no harness instead of a default one", () => {
    const cwd = mkdtempSync(join(tmpdir(), "aidlc-t230-unreadable-discovery-"));
    tempProjects.add(cwd);
    chmodSync(cwd, 0o311);
    try {
      // Discovery itself stays strict for callers that need the project.
      expect(() => discoverProjectHarnesses(cwd)).toThrow("EACCES");
      expect(() => runtimeHarnessDir(cwd)).toThrow("EACCES");
      expect(discoverableRuntimeHarness(cwd)).toBeNull();
    } finally {
      chmodSync(cwd, 0o755);
    }
    // A readable project still resolves its own harness, whichever it is.
    const project = mkdtempSync(join(tmpdir(), "aidlc-t230-readable-kiro-"));
    tempProjects.add(project);
    const dataDir = join(project, ".kiro", "tools", "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "harness.json"),
      `${JSON.stringify({ schemaVersion: 1, distribution: "kiro", harnessDir: ".kiro" })}\n`,
    );
    expect(discoverableRuntimeHarness(project)?.harnessDir).toBe(".kiro");
  });

  test("compiled main pins the Kiro harness name before unselected routing", () => {
    const projectDir = makeUnselectedKiroProject();
    const compiled = viaImportedCompiledMain(
      [
        // Ahead of the person's words, as the release build gate and every
        // other caller of this engine build it.
        "next",
        "--project-dir",
        projectDir,
        "poc",
        "Create a tiny TypeScript command-line program that prints Hello World.",
      ],
      projectDir,
    );
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
    const directive = JSON.parse(compiled.stdout.toString()) as {
      kind?: string;
      ask_type?: string;
      available_intents?: string[];
    };
    expect(directive.kind).toBe("ask");
    expect(directive.ask_type).toBe("new-work-routing");
    expect(directive.available_intents).toHaveLength(2);
  });
});

describe("t230 native review-brief dispatch", () => {
  let executable: string;
  let projectDir: string;
  let otherCwd: string;
  let artifact: string;
  let questions: string;
  let finding: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t230-native-"));
    tempProjects.add(root);
    executable = join(root, process.platform === "win32" ? "aidlc.exe" : "aidlc");
    // Compile the release projection that build-binaries.ts ships once; the
    // $bunfs import fixture above cannot establish that the native executable
    // reaches its bundled delegate.
    const built = spawnSync(
      BUN,
      ["build", "--compile", join(RELEASE_TOOLS_DIR, "aidlc.ts"), "--outfile", executable],
      { cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) },
    );
    if (built.error) throw built.error;
    expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);
    cpSync(join(REPO_ROOT, "dist-release"), join(root, "runtime"), { recursive: true });

    projectDir = makeProject();
    seedAidlcMemory(projectDir);
    seedStateFile(projectDir, "state-mid-inception.md");
    const stageDir = join(seededRecordDir(projectDir), "inception", "requirements-analysis");
    mkdirSync(stageDir, { recursive: true });
    const artifactPath = join(stageDir, "requirements.md");
    const questionsPath = join(stageDir, "requirements-analysis-questions.md");
    artifact = relative(projectDir, artifactPath).replaceAll("\\", "/");
    questions = relative(projectDir, questionsPath).replaceAll("\\", "/");
    finding = `| R-01 | Minor | ${artifact} > FR-1 | Deadline is missing | Add a delivery date | New |`;
    writeFileSync(artifactPath, [
      "# Requirements",
      "",
      "## Review",
      "",
      "**Verdict:** NOT-READY",
      "**Reviewer:** aidlc-product-lead-agent",
      "**Iteration:** 1",
      "",
      "### Findings",
      "",
      "| ID | Severity | Location | Finding | Required action | Status |",
      "|---|---|---|---|---|---|",
      finding,
      "",
    ].join("\n"));
    writeFileSync(questionsPath, "# Questions\n\n## Q1: Delivery scope\n[Answer]: A command-line application.\n");

    otherCwd = join(root, "unrelated-cwd");
    mkdirSync(otherCwd);
    env = {
      // Both forms read the same generated graph; project content must still
      // resolve from --project-dir despite both project envs pointing at cwd.
      AIDLC_RUNTIME_HARNESS_ROOT: dirname(DIST_TOOLS_DIR),
      AIDLC_PROJECT_DIR: otherCwd,
      PATH: "",
    };
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  function native(args: string[]): RunResult {
    return run(
      [executable, "engine", "review-brief", ...args, "--project-dir", projectDir],
      otherCwd,
      { ...env, AIDLC_DISPATCH_TOOLS_DIR: "" },
    );
  }

  for (const harness of HARNESS_MATRIX) {
    test(`${harness.name}: native Stop recovery and steering commands run without Bun on PATH`, () => {
      const project = createTestProject();
      tempProjects.add(project);
      const harnessDir = harness.manifest.harnessDir;
      cpSync(
        join(REPO_ROOT, "dist-release", harness.name),
        project,
        { recursive: true },
      );
      seedAidlcMemory(project);
      seedStateFile(project, "state-mid-ideation.md");
      const options = {
        cwd: project,
        env: {
          ...process.env,
          PATH: "",
          AIDLC_PROJECT_DIR: project,
          CLAUDE_PROJECT_DIR: project,
          AIDLC_HARNESS_DIR: harnessDir,
          AIDLC_HARNESS_NAME: harness.name,
          AIDLC_RUNTIME_HARNESS_ROOT: join(project, harnessDir),
        },
        encoding: "utf-8" as const,
        timeout: 20_000,
      };
      // The block is for a run nobody attends (an attended, gated run ends its
      // turn), so the native Stop is read there.
      const stopped = spawnSync(executable, ["engine", "hook", "continue-workflow"], {
        ...options, env: { ...options.env, AIDLC_UNATTENDED: "1" }, input: "{}",
      });
      expect(stopped.status, `${stopped.stdout}\n${stopped.stderr}`).toBe(0);
      const feedback = JSON.parse(stopped.stdout) as { decision: string; reason: string };
      expect(feedback.decision).toBe("block");
      // The Stop note is one plain line the person reads; the shipped skill
      // names the agent's step for it, here one fresh `next`, and each rules
      // part then names its own `continue`.
      expect(feedback.reason).toStartWith("AI-DLC is carrying on");
      const skillPath = [join(harnessDir, "skills", "aidlc", "SKILL.md"), join(".agents", "skills", "aidlc", "SKILL.md"), join(".github", "skills", "aidlc", "SKILL.md")]
        .map((rel) => join(project, rel))
        .find((path) => existsSync(path));
      expect(skillPath, harness.name).toBeDefined();
      const recovery = /run one fresh `(aidlc engine orchestrate next)`/.exec(readFileSync(skillPath!, "utf-8"))?.[1];
      expect(recovery, harness.name).toBeDefined();
      let command = recovery!;
      let kind = "";
      for (let part = 0; part < 20; part++) {
        const [launcher, ...argv] = command.split(/\s+/);
        expect(launcher).toBe("aidlc");
        const resumed = spawnSync(executable, argv, options);
        expect(resumed.status, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
        const directive = JSON.parse(resumed.stdout) as { kind: string; next?: string };
        kind = directive.kind;
        if (kind !== "load-steering") break;
        expect(directive.next).toMatch(/^aidlc engine orchestrate continue \S+$/);
        command = directive.next!;
      }
      expect(kind).toBe("run-stage");
    }, 60_000);
  }

  for (const command of ["review", "context", "summary"]) {
    test(`${command} matches Bun output from another cwd without Bun on PATH`, () => {
      const args = [command, "--stage", "requirements-analysis"];
      if (command === "review") args.push("--why", "first");
      if (command === "summary") args.push("--questions-file", questions);
      const source = viaDispatcher(
        ["engine", "review-brief", ...args, "--project-dir", projectDir],
        otherCwd,
        env,
      );
      expect(source.exitCode, source.stderr.toString()).toBe(0);
      expect(source.stderr.toString()).toBe("");
      const result = native(args);
      expectSameRun(result, source, `native review-brief ${command}`);
      const output = result.stdout.toString();
      if (command === "summary") {
        expect(output).toContain("**Stage:** Requirements Analysis");
        expect(output).toContain(`**Confirming:** Consolidated answers in \`${questions}\``);
        expect(output).toContain(`before generating \`${artifact}\``);
        expect(output).toContain("**Looks correct**");
        expect(output).toContain("**Request changes**");
      } else {
        expect(output).toContain(`**Review artifact:** \`${artifact}\``);
        if (command === "context") {
          // The reviewer re-checks the open finding, with no status column
          // and an empty human reason.
          expect(output).toContain("**Open findings to re-check**");
          expect(output).toContain(
            `| R-01 | Minor | ${artifact} > FR-1 | Deadline is missing | Add a delivery date |  |`,
          );
        } else {
          // The person's brief: a narrow row, and the full text on its own line.
          expect(output).toContain(`| R-01 | Minor | ${artifact.split("/").at(-1)} > FR-1 | New |`);
          expect(output).toContain("> R-01 Finding: Deadline is missing");
          expect(output).toContain("> R-01 Required action: Add a delivery date");
        }
        if (command === "review") {
          expect(output).toContain("**Stage:** Requirements Analysis");
          expect(output).toContain("**Review outcome:** Concerns remain for your decision.");
          expect(output).not.toContain("Why now");
          // The gate's line says what a plain Approve leaves open, and its question lists the choices.
          expect(output).not.toContain("**Decision options:**");
        }
      }
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  test("missing --stage reaches the native renderer's argument error", () => {
    const result = native(["review", "--why", "first"]);
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(JSON.parse(result.stderr.toString())).toEqual({
      error: "Missing --stage <slug>.",
    });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t230 dispatcher route completeness", () => {
  test("every route declares the complete normative execution policy", () => {
    for (const route of ROUTES) {
      expect(["public", "engine", "system"]).toContain(route.namespace);
      expect(["public", "hidden", "legacy"]).toContain(route.visibility);
      expect(["none", "optional", "required"]).toContain(route.projectRequirement);
      expect(["active", "inspect", "pinned"]).toContain(route.pinPolicy);
      expect(["forbidden", "explicit-only", "interactive-bounded", "required"])
        .toContain(route.networkPolicy);
      expect(["none", "project", "machine", "project-and-machine", "user-home"])
        .toContain(route.mutationScope);
      expect(route.outputModes.length).toBeGreaterThan(0);
    }
    for (const route of ROUTES.filter((candidate) => candidate.namespace === "engine")) {
      expect(route.networkPolicy, route.id).toBe("forbidden");
      expect(["none", "project"], route.id).toContain(route.mutationScope);
    }
    expect(ROUTES.find((route) => route.id === "top-doctor"))
      .toEqual(expect.objectContaining({
        tool: "aidlc-doctor.ts",
        pinPolicy: "active",
        mutationScope: "project-and-machine",
      }));
    expect(ROUTES.find((route) => route.id === "top-use"))
      .toEqual(expect.objectContaining({ pinPolicy: "active", mutationScope: "machine" }));
    const publicPolicy = new Map(
      ROUTES.filter((route) => route.visibility === "public")
        .map((route) => [route.id, {
          networkPolicy: route.networkPolicy,
          mutationScope: route.mutationScope,
        }]),
    );
    expect(Object.fromEntries(publicPolicy)).toEqual(expect.objectContaining({
      "top-config": { networkPolicy: "explicit-only", mutationScope: "project-and-machine" },
      "top-update": { networkPolicy: "explicit-only", mutationScope: "machine" },
      "top-use": { networkPolicy: "explicit-only", mutationScope: "machine" },
      "top-uninstall": { networkPolicy: "forbidden", mutationScope: "machine" },
    }));
    expect(
      ROUTES.filter((route) => route.visibility === "public")
        .some((route) => route.mutationScope === "project-and-machine"),
    ).toBe(true);
    expect(
      ROUTES.filter((route) => route.visibility === "public" && route.id !== "top-help")
        .map((route) => route.id)
        .sort(),
    ).toEqual([
      "top-config",
      "top-doctor",
      "top-uninstall",
      "top-update",
      "top-use",
      "top-version",
    ]);
    for (const noun of ["state", "audit", "graph", "runtime", "sensor", "plugin"]) {
      expect(
        ROUTES.filter((route) => route.namespace === "engine" && route.group === noun)
          .every((route) => route.pinPolicy === "pinned"),
      )
        .toBe(true);
    }
    expect(Object.fromEntries(
      ROUTES.filter((route) => route.namespace === "system")
        .map((route) => [route.id, {
          networkPolicy: route.networkPolicy,
          mutationScope: route.mutationScope,
        }]),
    )).toEqual({
      "config-global": { networkPolicy: "forbidden", mutationScope: "machine" },
      "system-lifecycle": {
        networkPolicy: "explicit-only",
        mutationScope: "machine",
      },
      "top-completions": { networkPolicy: "forbidden", mutationScope: "none" },
      "top-rollback": { networkPolicy: "forbidden", mutationScope: "machine" },
      "versions-install": { networkPolicy: "explicit-only", mutationScope: "machine" },
      "versions-list": { networkPolicy: "forbidden", mutationScope: "none" },
      "versions-prune": { networkPolicy: "forbidden", mutationScope: "machine" },
      "workspace-sync": { networkPolicy: "required", mutationScope: "project" },
    });
  });

  test("top-level config set|get|list are the engine's verbs for route policy and pin dispatch", () => {
    // main() rewrites them before route policy, so in a project pinned to
    // another release the pinned engine writes the work's settings, and the
    // launcher's pin classification (launcherRouteUsesPin) agrees.
    for (const argv of [
      ["config", "set", "guard.review-freeze", "off"],
      ["config", "get", "depth"],
      ["config", "list"],
      ["--project-dir", "/tmp/example", "config", "set", "depth", "minimal", "--json"],
    ]) {
      const normalized = normalizeTopLevelConfigVerbs(argv);
      expect(normalized, argv.join(" ")).toEqual([...argv.slice(0, argv.indexOf("config")), "engine", ...argv.slice(argv.indexOf("config"))]);
      expect(routePolicyFor(normalized), argv.join(" ")).toEqual(expect.objectContaining({ id: "config", pinPolicy: "pinned" }));
      expect(launcherRouteUsesPin(normalized), argv.join(" ")).toBe(true);
    }
    // The install sections keep their own route.
    for (const argv of [["config"], ["config", "models", "--show"], ["config", "--pin", "2.10.0"], ["engine", "config", "list"]]) {
      expect(normalizeTopLevelConfigVerbs(argv), argv.join(" ")).toEqual(argv);
    }
  });

  test("aliases and system delegates resolve policy from the route registry", () => {
    expect(routePolicyFor(["--status"])?.id).toBe("top-status");
    expect(routePolicyFor(["--project-dir", "/tmp/example", "engine", "graph", "compile"]))
      .toEqual(expect.objectContaining({ id: "graph", pinPolicy: "pinned" }));
    expect(routePolicyFor(["system", "lifecycle", "install-apply", "--quiet"])?.id)
      .toBe("system-lifecycle");
    expect(routePolicyFor( ["engine", "hook", "validate-state", "--project-dir", "/tmp/example"]))
      .toEqual(expect.objectContaining({ id: "hook", pinPolicy: "pinned" }));
    const semanticRoutes: Array<[string[], string]> = [
      [["engine", "state", "set-status"], "state-utility"],
      [["engine", "state", "init"], "state-utility"],
      [["engine", "scope", "change"], "scope"],
      [["engine", "scope", "detect"], "scope"],
      [["engine", "scope", "resolve-env"], "scope"],
      [["engine", "orchestrate", "help"], "engine-orchestrate-help"],
      [["engine", "workspace", "detect"], "workspace"],
      [["engine", "workspace", "reclassify"], "workspace"],
      [["engine", "workspace", "codekb"], "workspace"],
      [["engine", "workspace", "codekb-scope-diff"], "workspace"],
      [["engine", "gen", "stage-table"], "gen"],
      [["engine", "gen", "scope-table"], "gen"],
      [["engine", "gen", "runners"], "gen"],
      [["engine", "gen", "runner-list"], "gen"],
      [["engine", "gen", "runner-scopes"], "gen"],
      [["engine", "plugin", "select"], "plugin"],
      [["engine", "plugin", "list"], "plugin"],
      [["engine", "plugin", "sync"], "plugin"],
      [["engine", "intent", "birth"], "intent"],
      [["engine", "intent", "list"], "intent"],
      [["engine", "space", "create"], "space"],
      [["engine", "space", "list"], "space"],
      [["engine", "config", "get"], "config"],
      [["engine", "config", "list"], "config"],
      [["engine", "config", "set", "depth"], "config"],
      [["engine", "status"], "top-status"],
      [["engine", "recompose"], "top-recompose"],
      [["engine", "now"], "top-now"],
      [["engine", "skill-text"], "top-skill-text"],
    ];
    for (const [args, routeId] of semanticRoutes) {
      expect(routePolicyFor(args)?.id, args.join(" ")).toBe(routeId);
    }
    expect(routePolicyFor(["system", "workspace-sync"])?.id).toBe("workspace-sync");
    expect(routePolicyFor(["--claim", "unit-a"])?.id).toBe("unit");
    expect(routePolicyFor(["--release", "unit-a"])?.id).toBe("unit");
    expect(routePolicyFor(["engine", "sensor-claim-sources"])?.id)
      .toBe("engine-sensor-claim-sources");
    expect(routePolicyFor(["engine", "utility", "status"])).toBeNull();
    expect(routePolicyFor(["engine", "runner-gen", "write"])).toBeNull();
  });

  test("system namespace resolves only the moved per-user installation handlers", () => {
    expect(resolveAction(["system", "lifecycle", "install-apply"])).toEqual({
      type: "delegate",
      tool: TOOLS.lifecycle,
      args: ["install-apply"],
    });
    expect(resolveAction(["system", "versions", "list"])).toEqual({
      type: "delegate",
      tool: TOOLS.lifecycle,
      args: ["versions", "list"],
    });
    expect(resolveAction(["system", "rollback", "--list"])).toEqual({
      type: "delegate",
      tool: TOOLS.lifecycle,
      args: ["rollback", "--list"],
    });
    expect(resolveAction(["system", "config", "global", "list"])).toEqual({
      type: "delegate",
      tool: TOOLS.machineConfig,
      args: ["global", "list"],
    });
    expect(resolveAction(["system", "machine-config", "global", "list"]).type)
      .toBe("error");
    expect(resolveAction(["system", "completions", "bash"])).toEqual({
      type: "delegate",
      tool: TOOLS.completions,
      args: ["bash"],
    });
  });

  test("dissolved aliases resolve through their single semantic paths", () => {
    expect(resolveAction(["engine", "orchestrate", "help"])).toEqual({
      type: "delegate",
      tool: TOOLS.utility,
      args: ["help"],
    });
    expect(resolveAction(["engine", "scope", "help"]).type).toBe("error");
    expect(resolveAction(["engine", "workspace", "codekb-scope-diff", "--repo", "api"]))
      .toEqual({
        type: "delegate",
        tool: TOOLS.utility,
        args: ["codekb-scope-diff", "--repo", "api"],
      });
    expect(resolveAction(["engine", "status"])).toEqual({
      type: "delegate",
      tool: TOOLS.utility,
      args: ["status"],
    });
    expect(resolveAction(["engine", "now"])).toEqual({
      type: "delegate",
      tool: TOOLS.utility,
      args: ["now"],
    });
    expect(resolveAction(["engine", "skill-text"])).toEqual({
      type: "delegate",
      tool: TOOLS.utility,
      args: ["skill-text"],
    });
    expect(resolveAction(["engine", "recompose", "--skip", "market-research"]))
      .toEqual({
        type: "delegate",
        tool: TOOLS.utility,
        args: ["recompose", "--skip", "market-research"],
      });
    expect(resolveAction(["engine", "gen", "runners", "--check"])).toEqual({
      type: "delegate",
      tool: TOOLS.runnerGen,
      args: ["check"],
    });
  });

  test("projected tool subcommands are represented in the route table", () => {
    expect(resolveAction(["engine", "graph", "ars", "--iae", "0.5"])).toEqual({
      type: "delegate",
      tool: TOOLS.graph,
      args: ["ars", "--iae", "0.5"],
    });
    expect(resolveAction(["engine", "log", "review", "--stage", "user-stories"]))
      .toEqual({
        type: "delegate",
        tool: TOOLS.log,
        args: ["review", "--stage", "user-stories"],
      });
  });

  test("public, engine, and system namespaces have no duplicate destinations", () => {
    for (const namespace of ["public", "engine", "system"] as const) {
      expect(
        duplicateDestinations(ROUTES.filter((route) => route.namespace === namespace)),
        namespace,
      ).toEqual([]);
    }
  });

  test("destination metric resolves tool passthrough forms", () => {
    const configRoute = ROUTES.find((route) => route.id === "config-global");
    expect(configRoute).toBeDefined();
    const retiredTwin: Route = {
      ...configRoute!,
      id: "retired-system-machine-config",
      group: "machine-config",
      kind: "routing-only",
      classification: "routing-only",
      verbs: ["<command>"],
      routeOnly: "tool-passthrough",
      all: ["global <get|set|clear|list> [args]"],
    };
    expect(duplicateDestinations([configRoute!, retiredTwin])).toEqual([
      [
        `${TOOLS.machineConfig}::global`,
        ["config global", "machine-config global"],
      ],
    ]);
  });

  test("trusted engine namespace refuses every machine or network lifecycle path", () => {
    for (const args of [
      ["engine", "update"],
      ["engine", "use", "1.2.3"],
      ["engine", "uninstall", "--yes"],
      ["engine", "rollback", "--list"],
      ["engine", "versions", "list"],
      ["engine", "harness", "list"],
      ["engine", "config", "global", "list"],
      ["engine", "config", "set", "offline", "on", "--global"],
      ["engine", "lifecycle", "install-apply"],
      ["engine", "machine-config", "global", "list"],
      ["engine", "workspace-sync"],
      ["engine", "completions", "bash"],
    ]) {
      expect(resolveAction(args).type, args.join(" ")).toBe("error");
      expect(routePolicyFor(args), args.join(" ")).toBeNull();
    }
  });

  test("unsupported output modes are refused before delegate execution", () => {
    const projectDir = makeProject();
    const result = viaDispatcher(["version", "--quiet"], projectDir);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString("utf-8")).toBe("top-version does not support --quiet\n");
    expect(result.stderr.toString("utf-8")).toBe("");
  });

  test("version --json reports binary and runtime versions", () => {
    const result = viaDispatcher(["version", "--json"], REPO_ROOT);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      schemaVersion: 1,
      binaryVersion: AIDLC_VERSION,
      runtimeVersion: AIDLC_VERSION,
    });
  });

  test("unknown commands render one JSON failure before delegation", () => {
    const projectDir = makeProject();
    const result = viaDispatcher(["unknown-command", "--json"], projectDir);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({
      schemaVersion: 1,
      ok: false,
      code: 2,
      status: "usage",
      message: "unknown command or noun 'unknown-command'; try 'bun .claude/tools/aidlc.ts --help'",
    });
  });

  test("missing global flag values are usage errors", () => {
    const result = viaDispatcher(["status", "--project-dir"], REPO_ROOT);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("aidlc: --project-dir requires a path value\n");
  });

  test("engine help is generated from the route table", async () => {
    const text = await renderEngineHelp();
    expect(text).toContain("Engine machinery");
    const actualGroups = new Set(
      text.split("\n")
        .filter((line) => /^ {2}\S/.test(line))
        .map((line) => /^ {2}([^:]+?)(?::|$)/.exec(line)?.[1])
        .filter((group): group is string => Boolean(group)),
    );
    const expectedGroups = new Set(
      ROUTES.filter((route) => route.namespace === "engine")
        .map((route) => route.group === "top" ? route.id.replace(/^top-/, "") : route.group),
    );
    expect(actualGroups).toEqual(expectedGroups);
    expect(actualGroups.has("utility")).toBe(false);
    expect(actualGroups.has("runner-gen")).toBe(false);
    expect(text).toContain("  state:\n    records:");
    expect(text).toContain("    lifecycle:");
    expect(text).toContain("    gates:");
    expect(text).toContain("    fork/merge:");
    expect(text).toContain("    parking:");
    expect(text).toContain("  status: [args]");
    expect(text).toContain("  recompose: [args]");
    expect(text).toContain("  statusline\n");
    expect(text).toContain("  adapter: <harness> <target> [args]");
    expect(text).not.toContain("statusline: statusline");
    expect(text).not.toContain("adapter: adapter ");

    for (const file of [
      "aidlc-claim-sources.md",
      "aidlc-linter.md",
      "aidlc-required-sections.md",
      "aidlc-traceability.md",
      "aidlc-type-check.md",
      "aidlc-upstream-coverage.md",
      "aidlc-xref-links.md",
    ]) {
      const manifest = parseSensorManifest(
        readFileSync(join(REPO_ROOT, "core", "sensors", file), "utf-8"),
      );
      expect(text).toContain(`  sensor-${manifest.id}: ${manifest.description}`);
    }
  });

  test("every dispatcher tool target exists beside the dispatcher", () => {
    for (const tool of Object.values(TOOLS)) {
      expect(existsSync(join(CORE_TOOLS_DIR, tool)), tool).toBe(true);
    }
  });

  test("every main-exported tool is reachable from a route", () => {
    const mainExportedTools = [
      "aidlc-attest.ts",
      "aidlc-audit.ts",
      "aidlc-bolt.ts",
      "aidlc-graph.ts",
      "aidlc-jump.ts",
      "aidlc-knowledge.ts",
      "aidlc-learnings.ts",
      "aidlc-log.ts",
      "aidlc-orchestrate.ts",
      "aidlc-runner-gen.ts",
      "aidlc-runtime.ts",
      "aidlc-sensor-claim-sources.ts",
      "aidlc-sensor-linter.ts",
      "aidlc-sensor-type-check.ts",
      "aidlc-state.ts",
      "aidlc-utility.ts",
      "aidlc-worktree.ts",
      "aidlc-workspace-sync.ts",
      "aidlc-sensor.ts",
      "aidlc-swarm.ts",
      "aidlc-validate.ts",
      "aidlc-sensor-required-sections.ts",
      "aidlc-sensor-upstream-coverage.ts",
    ].sort();
    const routeTargets = new Set(ROUTES.flatMap((route) => (route.tool ? [route.tool] : [])));
    if (ROUTES.some((route) => route.group === "sensor" && route.verbs.includes("fire"))) {
      routeTargets.add("aidlc-sensor-claim-sources.ts");
      routeTargets.add("aidlc-sensor-linter.ts");
      routeTargets.add("aidlc-sensor-required-sections.ts");
      routeTargets.add("aidlc-sensor-type-check.ts");
      routeTargets.add("aidlc-sensor-upstream-coverage.ts");
    }
    const missing = mainExportedTools.filter((tool) => !routeTargets.has(tool));
    expect(missing).toEqual([]);
  });
});

describe("t230 dispatcher help and errors", () => {
  test("bare aidlc, -h, and --help are identical successful help", () => {
    const expected = renderHumanHelp();
    for (const args of [[], ["-h"], ["--help"]]) {
      const result = viaDispatcher(args, REPO_ROOT);
      expect(result.exitCode, args.join(" ") || "bare").toBe(0);
      expect(result.stdout.toString("utf-8")).toBe(expected);
      expect(result.stderr.toString("utf-8")).toBe("");
    }
  });

  test("all six public commands have side-effect-free registry-derived help", () => {
    const projectDir = makeProject();
    const machineRoot = join(projectDir, "machine-help-probe");
    const env = {
      AIDLC_INSTALL_ROOT: machineRoot,
      AIDLC_BIN_DIR: join(machineRoot, "bin"),
      AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9",
      AIDLC_OFFLINE: "0",
      AIDLC_DISPATCH_TOOLS_DIR: join(projectDir, "missing-tools"),
    };
    const usage: Record<(typeof PUBLIC_COMMANDS)[number], string> = {
      config: "config <section> [flags]",
      doctor: "doctor [options]",
      version: "version [--json]",
      update: "update [options]",
      use: "use <version> [options]",
      uninstall: "uninstall [options]",
    };
    for (const command of PUBLIC_COMMANDS) {
      const rendered = renderCommandHelp(command);
      expect(rendered).toContain(usage[command]);
      const route = ROUTES.find((candidate) =>
        candidate.namespace === "public" &&
        candidate.group === "top" &&
        candidate.verbs.includes(command)
      );
      expect(route).toBeDefined();
      expect(rendered).toContain("USAGE");
      expect(rendered).toContain(usage[command]);
      expect(rendered).toContain("--help");

      for (const args of [[command, "--help"], [command, "-h"]]) {
        const dev = viaDispatcher(args, projectDir, env);
        expect(dev.exitCode, args.join(" ")).toBe(0);
        expect(dev.stdout.toString("utf-8")).toBe(rendered);
        expect(dev.stderr.toString("utf-8")).toBe("");
      }

      const compiled = viaImportedCompiledMain(
        [command, "--help"],
        projectDir,
        env,
      );
      expect(compiled.exitCode, `compiled ${command}`).toBe(0);
      expect(compiled.stdout.toString("utf-8")).toBe(
        rendered.replaceAll("bun .claude/tools/aidlc.ts", "aidlc"),
      );
      expect(compiled.stderr.toString("utf-8")).toBe("");
    }
    expect(entriesUnder(machineRoot)).toEqual([]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("every option a public command accepts is listed with a summary", () => {
    const optionRow = (
      rendered: string,
      form: string,
    ): string | undefined =>
      rendered.split("\n").find((line) =>
        line.startsWith(`  ${form}`) &&
        /^\s{2,}/.test(line.slice(form.length + 2))
      );
    for (const command of PUBLIC_COMMANDS) {
      // `config` keeps hand-written help: its own flags span six sections and
      // `aidlc config <section> --help` is the full per-section reference.
      if (command === "config") continue;
      const route = ROUTES.find((candidate) =>
        candidate.namespace === "public" &&
        candidate.group === "top" &&
        candidate.verbs.includes(command)
      );
      expect(route, command).toBeDefined();
      const rendered = renderCommandHelp(command);
      const options = routeOptions(route as Route, command);
      expect(options.length, `${command} options`).toBeGreaterThan(0);
      for (const option of options) {
        const form = option.metavar
          ? `${option.flag} <${option.metavar}>`
          : option.flag;
        const row = optionRow(rendered, form);
        expect(row, `${command} help is missing a row for ${form}`)
          .toBeDefined();
        expect(
          (row as string).slice(form.length + 2).trim().length,
          `${command} ${form} has no summary`,
        ).toBeGreaterThan(0);
      }
      for (const placeholder of routePositionals(route as Route, command)) {
        const row = optionRow(rendered, placeholder);
        expect(row, `${command} help is missing an argument row for ${placeholder}`)
          .toBeDefined();
        expect(
          (row as string).slice(placeholder.length + 2).trim().length,
          `${command} ${placeholder} has no summary`,
        ).toBeGreaterThan(0);
      }
    }
  });

  // The verb's usage form is its one list of options: help prints a row for
  // each, with what it does, and the handler takes exactly these (t327).
  test("plugin test help has one row per option its usage form names, each with a meaning", () => {
    const route = ROUTES.find((candidate) => candidate.id === "plugin-author") as Route;
    const help = viaDispatcher(["plugin", "test", "--help"], REPO_ROOT);
    expect(help.exitCode, help.stderr.toString()).toBe(0);
    const rows = help.stdout.toString().split("\n").filter((line) => /^ {2}--/.test(line));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((line) => line.trim().split(/\s{2,}/)[0]).sort()).toEqual(
      routeOptions(route, "test").map((option) =>
        option.metavar ? `${option.flag} <${option.metavar}>` : option.flag
      ).sort(),
    );
    for (const row of rows) expect(row.trim().split(/\s{2,}/)[1]?.length ?? 0, row).toBeGreaterThan(0);
  });

  test("command help names every flag either public parser accepts", () => {
    // `--project-dir` is dispatcher plumbing for tests and hooks. Routes do
    // spell it (`top-config`, `workspace-sync`), but no public command's help
    // names it, so it is excluded here deliberately rather than by oversight.
    const plumbing = new Set(["--project-dir"]);
    type PublicGrammar = { values: ReadonlySet<string>; bare: ReadonlySet<string> };
    const grammars: Record<string, PublicGrammar> = {
      ...PUBLIC_LIFECYCLE_GRAMMARS,
      ...SIMPLE_PUBLIC_GRAMMARS,
    };
    // The `aidlc system` lifecycle verbs print their route's form for --help,
    // so the form names every flag their grammar takes (--no-color as well
    // as --project-dir is plumbing there).
    const systemForms: Record<string, string> = {
      rollback: "top-rollback",
      "versions install": "versions-install",
      "versions prune": "versions-prune",
    };
    // Both parsers, so neither can gain a flag help does not name.
    expect(Object.keys(grammars).sort()).toEqual([
      "doctor",
      "rollback",
      "uninstall",
      "update",
      "use",
      "version",
      "versions install",
      "versions prune",
    ]);
    for (const [command, grammar] of Object.entries(grammars)) {
      if (systemForms[command]) {
        const form = ROUTES.find((route) => route.id === systemForms[command])?.all?.[0] ?? "";
        for (const flag of [...grammar.values, ...grammar.bare]) {
          if (plumbing.has(flag) || flag === "--no-color") continue;
          expect(
            new RegExp(`[\\s\\[|]${flag}[\\s\\]|]`).test(` ${form} `),
            `system ${command} usage omits the accepted flag ${flag}`,
          ).toBe(true);
        }
        continue;
      }
      const rendered = renderCommandHelp(
        command as (typeof PUBLIC_COMMANDS)[number],
      );
      const rows = rendered.split("\n");
      for (const flag of [...grammar.values, ...grammar.bare]) {
        if (plumbing.has(flag)) continue;
        const listed = rows.some((line) =>
          new RegExp(`^ {2}${flag}(\\s|$)`).test(line)
        );
        expect(listed, `${command} help omits the accepted flag ${flag}`)
          .toBe(true);
      }
    }
  });

  test("top-level config help consumes every root value flag without doing work", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "aidlc-t230-config-help-"));
    tempProjects.add(sandbox);
    const projectDir = join(sandbox, "project");
    const machineRoot = join(sandbox, "machine");
    mkdirSync(projectDir);
    const env = {
      AIDLC_INSTALL_ROOT: machineRoot,
      AIDLC_BIN_DIR: join(machineRoot, "bin"),
      AIDLC_DISPATCH_TOOLS_DIR: join(sandbox, "missing-tools"),
      AIDLC_OFFLINE: "0",
    };
    const cases: Array<[string, string]> = [
      ["--from", join(sandbox, "missing-release")],
      ["--harness", "claude"],
      ["--mcp", "none"],
      ["--pin", "9.9.9"],
      ["--release-base-url", "http://127.0.0.1:9"],
      ["--ca-bundle", join(sandbox, "missing-ca.pem")],
      ["--plan-token", "not-a-real-plan-token"],
      ["--project-dir", projectDir],
    ];
    const expected = renderCommandHelp("config");
    for (const [flag, value] of cases) {
      const args = [
        "config",
        flag,
        value,
        ...(flag === "--project-dir" ? [] : ["--project-dir", projectDir]),
        "--help",
      ];
      const result = viaDispatcher(args, projectDir, env);
      expect(result.exitCode, flag).toBe(0);
      expect(result.stdout.toString("utf-8"), flag).toBe(expected);
      expect(result.stderr.toString("utf-8"), flag).toBe("");
      expect(entriesUnder(projectDir), flag).toEqual([]);
      expect(entriesUnder(machineRoot), flag).toEqual([]);
    }
  });

  test("all public commands reject malformed grammar before delegation or writes", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "aidlc-t230-public-grammar-"));
    tempProjects.add(sandbox);
    const projectDir = join(sandbox, "project");
    const machineRoot = join(sandbox, "machine");
    mkdirSync(projectDir);
    const env = {
      AIDLC_INSTALL_ROOT: machineRoot,
      AIDLC_BIN_DIR: join(machineRoot, "bin"),
      AIDLC_DISPATCH_TOOLS_DIR: join(sandbox, "missing-tools"),
      AIDLC_RELEASE_BASE_URL: "http://127.0.0.1:9",
      AIDLC_OFFLINE: "0",
    };
    const cases: Array<{
      command: (typeof PUBLIC_COMMANDS)[number];
      category: string;
      args: string[];
      message: string;
    }> = [
      { command: "config", category: "unknown", args: ["config", "--wat"], message: "unknown config option --wat" },
      { command: "config", category: "stray", args: ["config", "extra"], message: "unknown config section" },
      { command: "config", category: "missing", args: ["config", "--from"], message: "--from requires a value" },
      { command: "config", category: "duplicate", args: ["config", "--force", "--force"], message: "--force may be specified only once" },
      { command: "config", category: "incompatible", args: ["config", "--json", "--quiet"], message: "mutually exclusive" },
      { command: "doctor", category: "unknown", args: ["doctor", "--wat"], message: "unknown doctor option --wat" },
      { command: "doctor", category: "stray", args: ["doctor", "extra"], message: "unexpected doctor positional" },
      { command: "doctor", category: "missing", args: ["doctor", "--output"], message: "--output requires a value" },
      { command: "doctor", category: "duplicate", args: ["doctor", "--verbose", "--verbose"], message: "--verbose may be specified only once" },
      { command: "doctor", category: "incompatible", args: ["doctor", "--json", "--quiet"], message: "mutually exclusive" },
      { command: "doctor", category: "structured-export", args: ["doctor", "--json", "--export"], message: "--export cannot be combined" },
      { command: "version", category: "unknown", args: ["version", "--wat"], message: "unknown version option --wat" },
      { command: "version", category: "stray", args: ["version", "extra"], message: "unexpected version positional" },
      { command: "version", category: "missing", args: ["version", "--project-dir"], message: "--project-dir requires a path value" },
      { command: "version", category: "duplicate", args: ["version", "--json", "--json"], message: "--json may be specified only once" },
      { command: "version", category: "incompatible", args: ["version", "--quiet"], message: "does not support --quiet" },
      { command: "update", category: "unknown", args: ["update", "--wat"], message: "unknown update option --wat" },
      { command: "update", category: "stray", args: ["update", "extra"], message: "unexpected update positional" },
      { command: "update", category: "missing", args: ["update", "--version"], message: "--version requires a value" },
      { command: "update", category: "duplicate", args: ["update", "--check", "--check"], message: "--check may be specified only once" },
      { command: "update", category: "incompatible", args: ["update", "--check", "--dry-run"], message: "--check cannot be combined" },
      { command: "use", category: "unknown", args: ["use", "1.2.3", "--wat"], message: "unknown use option --wat" },
      { command: "use", category: "stray", args: ["use", "1.2.3", "extra"], message: "unexpected use positional" },
      { command: "use", category: "missing", args: ["use", "1.2.3", "--from"], message: "--from requires a value" },
      { command: "use", category: "duplicate", args: ["use", "1.2.3", "--offline", "--offline"], message: "--offline may be specified only once" },
      { command: "use", category: "incompatible", args: ["use", "1.2.3", "--json", "--quiet"], message: "mutually exclusive" },
      { command: "use", category: "ordering", args: ["use", "--from", "./release", "1.2.3"], message: "version before options" },
      { command: "uninstall", category: "unknown", args: ["uninstall", "--wat"], message: "unknown uninstall option --wat" },
      { command: "uninstall", category: "stray", args: ["uninstall", "extra"], message: "unexpected uninstall positional" },
      { command: "uninstall", category: "missing", args: ["uninstall", "--project-dir"], message: "--project-dir requires a path value" },
      { command: "uninstall", category: "duplicate", args: ["uninstall", "--purge", "--purge"], message: "--purge may be specified only once" },
      { command: "uninstall", category: "incompatible", args: ["uninstall", "--json", "--quiet"], message: "mutually exclusive" },
    ];
    for (const item of cases) {
      const result = viaDispatcher(item.args, projectDir, env);
      const output = `${result.stdout}${result.stderr}`;
      expect(result.exitCode, `${item.command} ${item.category}: ${output}`).toBe(2);
      expect(output, `${item.command} ${item.category}`).toContain(item.message);
      expect(entriesUnder(projectDir), `${item.command} ${item.category}`).toEqual([]);
      expect(entriesUnder(machineRoot), `${item.command} ${item.category}`).toEqual([]);
    }

    const typo = viaDispatcher(
      ["uninstall", "--pruge", "--dry-run", "--yes", "--json"],
      projectDir,
      env,
    );
    expect(typo.exitCode).toBe(2);
    expect(JSON.parse(typo.stdout.toString("utf-8")).message).toBe(
      "unknown uninstall option --pruge",
    );
    expect(entriesUnder(projectDir)).toEqual([]);
    expect(entriesUnder(machineRoot)).toEqual([]);

    for (const [alias, command] of [
      ["--doctor", "doctor"],
      ["--version", "version"],
    ] as const) {
      const malformed = viaDispatcher([alias, "--wat"], projectDir, env);
      expect(malformed.exitCode, alias).toBe(2);
      expect(`${malformed.stdout}${malformed.stderr}`, alias).toContain(
        `unknown ${command} option --wat`,
      );
      const help = viaDispatcher([alias, "--help"], projectDir, env);
      expect(help.exitCode, `${alias} help`).toBe(0);
      expect(help.stdout.toString("utf-8"), `${alias} help`).toBe(
        renderCommandHelp(command),
      );
      expect(entriesUnder(projectDir), alias).toEqual([]);
      expect(entriesUnder(machineRoot), alias).toEqual([]);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("root config grammar isolates scaffold, pin, and unpin options", () => {
    const cases: Array<{
      flag: string;
      tokens: string[];
      allowed: Array<"scaffold" | "pin" | "unpin">;
      // What a scaffold run says instead of "not valid" when it is refused.
      scaffoldError?: string;
    }> = [
      { flag: "--mcp", tokens: ["--mcp", "none"], allowed: ["scaffold"] },
      { flag: "--harness", tokens: ["--harness", "claude"], allowed: ["scaffold"] },
      { flag: "--force", tokens: ["--force"], allowed: ["scaffold"] },
      { flag: "--plan-token", tokens: ["--plan-token", "token"], allowed: ["scaffold"] },
      { flag: "--from", tokens: ["--from", "/tmp/release"], allowed: ["scaffold", "pin"] },
      { flag: "--download", tokens: ["--download"], allowed: ["scaffold"] },
      {
        flag: "--release-base-url",
        tokens: ["--release-base-url", "https://example.invalid"],
        allowed: ["pin"],
        scaffoldError: "--release-base-url requires --download",
      },
      {
        flag: "--ca-bundle",
        tokens: ["--ca-bundle", "/tmp/ca.pem"],
        allowed: ["pin"],
        scaffoldError: "--ca-bundle requires --download",
      },
      { flag: "--offline", tokens: ["--offline"], allowed: ["pin"] },
    ];
    const modes = {
      scaffold: ["config"],
      pin: ["config", "--pin", "1.2.3"],
      unpin: ["config", "--unpin"],
    } as const;
    for (const item of cases) {
      for (const [mode, prefix] of Object.entries(modes) as Array<
        [keyof typeof modes, readonly string[]]
      >) {
        const error = validatePublicConfigArgs([...prefix, ...item.tokens]);
        if (item.allowed.includes(mode)) {
          expect(error, `${mode} ${item.flag}`).toBeNull();
        } else if (mode === "scaffold" && item.scaffoldError) {
          expect(error, `${mode} ${item.flag}`).toBe(item.scaffoldError);
        } else {
          expect(error, `${mode} ${item.flag}`).toContain(
            `${item.flag} is not valid with config`,
          );
        }
      }
    }
    expect(
      validatePublicConfigArgs(["config", "--pin", "1.2.3", "--unpin"]),
    ).toBe("--pin and --unpin are mutually exclusive");
    // The release settings choose where --download fetches from.
    expect(validatePublicConfigArgs([
      "config", "--download", "--release-base-url", "https://example.invalid", "--ca-bundle", "/tmp/ca.pem",
    ])).toBeNull();
    expect(validatePublicConfigArgs(["config", "--download", "--from", "/tmp/release"]))
      .toBe("--download and --from are mutually exclusive");
  });

  test("config help names top-level flags and section help still passes through", async () => {
    const projectDir = makeProject();
    const config = viaDispatcher(["config", "--help"], projectDir);
    expect(config.exitCode).toBe(0);
    const text = config.stdout.toString("utf-8");
    for (const section of ["models", "runtime", "providers", "trust", "flags", "project"]) {
      expect(text).toMatch(new RegExp(`^  ${section}\\s+`, "m"));
      const sectionHelp = viaDispatcher(
        ["config", section, "--help"],
        projectDir,
      );
      expect(sectionHelp.exitCode, section).toBe(0);
      const sectionText = sectionHelp.stdout.toString("utf-8");
      const copyInvocation = "bun .claude/tools/aidlc.ts";
      expect(sectionText, section).toContain(
        `${copyInvocation} config ${section} [flags]`,
      );
      expect(sectionText, section).toContain(
        `${copyInvocation} config ${section} --show`,
      );
      expect(sectionText, section).toContain(
        `Run '${copyInvocation} config ${section}`,
      );
      const compiledSection = viaImportedCompiledMain(
        ["config", section, "--help"],
        projectDir,
      );
      expect(compiledSection.exitCode, `compiled ${section}`).toBe(0);
      expect(compiledSection.stdout.toString("utf-8")).toBe(
        sectionText.replaceAll(copyInvocation, "aidlc"),
      );
      expect(compiledSection.stderr.toString("utf-8")).toBe("");
    }
    for (const flag of [
      "--pin",
      "--show",
      "--dry-run",
      "--yes",
    ]) {
      expect(text).toContain(flag);
    }
    // --harness and every name it takes: one harness/<name>/manifest.ts is one
    // distribution of the release (what `aidlc versions list` shows), named as
    // --harness takes it, in the words the setup picker shows for that tool.
    expect(text).toMatch(/^ {2}--harness <name> {2}\S/m);
    const lines = text.split("\n");
    const start = lines.indexOf("HARNESSES");
    expect(start, "config help has a HARNESSES list").toBeGreaterThan(0);
    const rows = lines.slice(start + 1, lines.indexOf("", start)).map((line) => line.trim().split(/\s{2,}/));
    const ids = readdirSync(join(REPO_ROOT, "harness"))
      .filter((name) => existsSync(join(REPO_ROOT, "harness", name, "manifest.ts")))
      .sort();
    const expected: string[][] = [];
    for (const id of ids) {
      const manifest = (await import(join(REPO_ROOT, "harness", id, "manifest.ts"))).default as {
        productName: string;
        choiceName?: string;
        choiceNote?: string;
      };
      const words = manifest.choiceName ?? manifest.productName;
      expected.push([typedHarnessName(id), manifest.choiceNote ? `${words} (${manifest.choiceNote})` : words]);
    }
    expect(rows).toEqual(expected);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("human help stays short and hides plumbing nouns", () => {
    const text = renderHumanHelp();
    expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(30);
    expect(text).toContain("SET UP A PROJECT");
    expect(text).toContain("MANAGE THE MACHINE INSTALL");
    expect(text).toContain("EXAMPLES");
    expect(text).toContain("LEARN MORE");
    expect(text).not.toContain("  $ ");
    for (const command of ["config", "doctor", "update", "use", "version", "uninstall"]) {
      expect(text).toContain(`  ${command}`);
    }
    for (const noun of [
      "state",
      "audit",
      "graph",
      "runtime",
      "sensor",
      "swarm",
      "bolt",
      "worktree",
      "jump",
      "log",
      "learnings",
      "validate",
      "hook",
      "statusline",
      "adapter",
      "system",
    ]) {
      expect(text).not.toContain(`  ${noun}:`);
      expect(text).not.toContain(`${noun} <`);
    }
  });

  test("engine help labels the namespace as machinery", () => {
    const text = renderNamespaceHelp(ENGINE_NAMESPACE_HELP);
    expect(text).toContain("Engine machinery - generated harness surfaces only; not for human scripts:");
    expect(text).toContain("  state:");
    expect(text).not.toContain("Commands:");
  });

  test("system help is hidden and defines system as this user's installation", () => {
    const text = renderNamespaceHelp(SYSTEM_NAMESPACE_HELP);
    expect(resolveAction(["system", "--help"])).toEqual({
      type: "help",
      scope: "system",
    });
    expect(text).toContain("bun .claude/tools/aidlc.ts system <noun> <verb> [args]");
    expect(text).toContain(
      "Operations on this user's aidlc installation; never system-wide (root only with --allow-root):",
    );
    expect(text).toContain("  rollback: [<version>|--version <version>|--list]");
    expect(text).toContain("  completions: <bash|zsh|fish|powershell>");
    expect(text).toContain("  lifecycle: install-apply");
    expect(text).toContain("install-profile --profile <path>");
    expect(text).not.toContain("machine-config");
    expect(text).toContain("  workspace-sync: [--force] [--project-dir <path>]");
    expect(text).not.toContain("--harness");
    expect(text).not.toContain("lifecycle: \n");
    expect(renderHumanHelp()).not.toContain("system");
  });

  test("help --all reveals both hidden namespaces without changing default help", () => {
    const defaultHelp = renderHumanHelp();
    const expanded = renderAllHelp();
    expect(resolveAction(["help", "--all"])).toEqual({
      type: "help",
      scope: "all",
    });
    expect(expanded).toStartWith(defaultHelp.trimEnd());
    expect(expanded).toContain("Hidden namespaces:");
    expect(expanded).toContain(
      "engine  Generated harness surfaces only; not for human scripts. Run: bun .claude/tools/aidlc.ts engine --help",
    );
    expect(expanded).toContain(
      "system  This user's installation; unsupported interface. Run: bun .claude/tools/aidlc.ts system --help",
    );
    expect(defaultHelp).not.toContain("Hidden namespaces:");
    expect(defaultHelp).not.toContain("aidlc engine --help");
    expect(defaultHelp).not.toContain("aidlc system --help");
  });

  test("removed alias nouns are routing errors", () => {
    for (const args of [
      ["engine", "utility", "status"],
      ["engine", "runner-gen", "write"],
      ["system", "machine-config", "global", "list"],
    ]) {
      expect(resolveAction(args).type, args.join(" ")).toBe("error");
    }
  });

  test("unknown top-level command points to the nearest help node", () => {
    const res = viaDispatcher(["bogus"], REPO_ROOT);
    expect(res.exitCode).toBe(2);
    expect(res.stdout.toString("utf-8")).toBe("");
    expect(res.stderr.toString("utf-8")).toBe(
      "error: unknown command 'bogus'\n\nusage: bun .claude/tools/aidlc.ts <command> [flags]\n" +
        "For the full list, run 'bun .claude/tools/aidlc.ts --help'.\n",
    );
    const suggestion = viaDispatcher(["confg"], REPO_ROOT);
    expect(suggestion.exitCode).toBe(2);
    expect(suggestion.stderr.toString("utf-8")).toBe(
      "error: unknown command 'confg'\n\n  tip: did you mean 'config'?\n\n" +
        "usage: bun .claude/tools/aidlc.ts <command> [flags]\n" +
        "For the full list, run 'bun .claude/tools/aidlc.ts --help'.\n",
    );
  });

  test("unknown config sections use the contextual suggestion", () => {
    const result = viaDispatcher(["config", "modles"], makeProject(), {
      AIDLC_TEST_CONFIG_TTY: "1",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString("utf-8")).toBe("");
    expect(result.stderr.toString("utf-8")).toBe(
        "error: unknown config section 'modles'\n\n" +
        "  tip: did you mean 'models'?\n\n" +
        "usage: bun .claude/tools/aidlc.ts config <section> [flags]\n" +
        "For the full list, run 'bun .claude/tools/aidlc.ts config --help'.\n",
    );
  });

  test("unknown engine noun verb points to engine help", () => {
    const res = viaDispatcher(["engine", "state", "bogus"], REPO_ROOT);
    expect(res.exitCode).toBe(2);
    expect(res.stdout.toString("utf-8")).toBe("");
    expect(res.stderr.toString("utf-8")).toBe(
      "aidlc: unknown verb 'bogus' for engine noun 'state'; try 'bun .claude/tools/aidlc.ts engine --help'\n",
    );
  });

  test("a system noun with no verb points to system help, not engine help", () => {
    const res = viaDispatcher(["system", "versions"], REPO_ROOT);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toString("utf-8")).toBe(
      "aidlc: missing verb for system noun 'versions'; try 'bun .claude/tools/aidlc.ts system --help'\n",
    );
  });

  test("plugin help and invalid plugin verbs use the shared noun grammar", () => {
    const help = viaDispatcher(["engine", "plugin", "help"], REPO_ROOT);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString("utf-8")).toMatch(/^ {2}plugin select \[names\] +set enabled plugins$/m);
    expect(help.stdout.toString("utf-8")).not.toContain("Engine machinery");

    const invalid = viaDispatcher(["engine", "plugin", "remove"], REPO_ROOT);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString("utf-8")).toBe(
      "`bun .claude/tools/aidlc.ts engine plugin remove` is not a plugin command; the plugin commands are select, list, sync, validate and build\n",
    );
  });

  test("formerly stubbed routes now reach utility handlers", () => {
    const projectDir = makeProject();
    writeMinimalState(projectDir);
    const cases = [
      ["engine", "config", "get", "depth"],
      ["engine", "config", "list"],
      ["engine", "plugin", "sync"],
      ["engine", "plugin", "list"],
      ["config"],
    ];
    for (const args of cases) {
      const res = viaDispatcher(args, projectDir);
      expect(res.exitCode, args.join(" ")).not.toBe(3);
    }
  });

  test("mutable commands reject a project with no installed harness", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-no-harness-"));
    tempProjects.add(projectDir);

    const plugin = viaDispatcher(
      ["engine", "plugin", "select", "aidlc", "--project-dir", projectDir],
      REPO_ROOT,
    );
    expect(plugin.exitCode).not.toBe(0);
    expect(plugin.stderr.toString("utf-8")).toContain("requires an installed project harness");

    const graph = viaDispatcher(
      ["engine", "graph", "compile", "--project-dir", projectDir],
      REPO_ROOT,
    );
    expect(graph.exitCode).not.toBe(0);
    expect(graph.stderr.toString("utf-8")).toContain("requires an installed project harness");
    expect(existsSync(join(projectDir, ".claude"))).toBe(false);
  });
});

// A copy runs its tools through `bun <harness>/tools/aidlc.ts`, which spawns
// each tool. Input piped to the command reaches the tool, read to its end even
// when the writer is slow, as in the compiled binary.
describe("t230 a tool run through the dispatcher reads piped input", () => {
  test("validate-grid reads a proposal written slowly to stdin", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "aidlc-t230-stdin-"));
    tempProjects.add(projectDir);
    cpSync(join(REPO_ROOT, "dist", "claude"), projectDir, { recursive: true });
    const graph = JSON.parse(
      readFileSync(join(projectDir, ".claude", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as Array<{ slug: string }>;
    const proposal = JSON.stringify({ stages: Object.fromEntries(graph.map(({ slug }) => [slug, "EXECUTE"])) });
    // A pipe, as a shell or a script's subprocess gives it.
    const child = Bun.spawn([
      BUN,
      join(projectDir, ".claude", "tools", "aidlc.ts"),
      "engine", "graph", "validate-grid", "--project-type", "greenfield", "--proposal", "/dev/stdin",
    ], { cwd: projectDir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const half = Math.floor(proposal.length / 2);
    child.stdin.write(proposal.slice(0, half));
    child.stdin.flush();
    await new Promise((wait) => setTimeout(wait, 400));
    child.stdin.write(proposal.slice(half));
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, `${stdout}${stderr}`).toBe(0);
    expect(JSON.parse(stdout).valid, stdout).toBe(true);
  });
});

describe("t230 dispatcher hook routing", () => {
  test("adapter routing separates harness, target, and extra arguments", () => {
    const codex = resolveAction( ["engine", "adapter", "codex", "session-start"]);
    expect(codex.type).toBe("adapter");
    if (codex.type === "adapter") {
      expect(codex.harness).toBe("codex");
      expect(codex.target).toBe("session-start");
      expect(codex.extraArgs).toEqual([]);
      expect(codex.path.endsWith("aidlc-codex-adapter.ts")).toBe(true);
    }

    const copilot = resolveAction(["engine", "adapter", "copilot", "session-start"]);
    expect(copilot.type).toBe("adapter");
    if (copilot.type === "adapter") {
      expect(copilot.harness).toBe("copilot");
      expect(copilot.target).toBe("session-start");
      expect(copilot.extraArgs).toEqual([]);
      expect(copilot.path.endsWith("aidlc-copilot-adapter.ts")).toBe(true);
    }

    // The spelling 2.8.0 wrote into every native Copilot project. It is
    // project-owned wiring, so the dispatcher must keep resolving it to the
    // adapter action (target and extra args intact) for `aidlc update` alone
    // to restore those projects.
    const legacy = resolveAction([
      "engine",
      "hook",
      "copilot-adapter",
      "guard-tool-call",
      "aidlc-product-lead-agent",
    ]);
    expect(legacy.type).toBe("adapter");
    if (legacy.type === "adapter") {
      expect(legacy.harness).toBe("copilot");
      expect(legacy.target).toBe("guard-tool-call");
      expect(legacy.extraArgs).toEqual(["aidlc-product-lead-agent"]);
      expect(legacy.path.endsWith("aidlc-copilot-adapter.ts")).toBe(true);
    }

    const cursor = resolveAction(["engine", "adapter", "cursor", "validate-state"]);
    expect(cursor.type).toBe("adapter");
    if (cursor.type === "adapter") {
      expect(cursor.harness).toBe("cursor");
      expect(cursor.target).toBe("validate-state");
      expect(cursor.extraArgs).toEqual([]);
      expect(cursor.path.endsWith("aidlc-cursor-adapter.ts")).toBe(true);
    }

    const kiro = resolveAction([
      "engine",
      "adapter",
      "kiro",
      "reviewer-scope",
      "aidlc-product-lead-agent",
    ]);
    expect(kiro.type).toBe("adapter");
    if (kiro.type === "adapter") {
      expect(kiro.harness).toBe("kiro");
      expect(kiro.target).toBe("reviewer-scope");
      expect(kiro.extraArgs).toEqual(["aidlc-product-lead-agent"]);
      expect(kiro.path.endsWith("aidlc-kiro-adapter.ts")).toBe(true);
    }
  });

  test("hook validate-state dispatches to run(input) and writes heartbeat", () => {
    const projectDir = makeProject();
    const res = viaDispatcher( ["engine", "hook", "validate-state"], projectDir, {}, "{}");

    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString("utf-8")).toBe("");
    const heartbeat = "validate-state.last";
    expect(
      existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", heartbeat)) ||
        existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", heartbeat)),
    ).toBe(true);
  });

  test("hook review-freeze dispatches to run(input) and writes heartbeat", () => {
    const projectDir = makeProject();
    const res = viaDispatcher( ["engine", "hook", "review-freeze"], projectDir, {}, "{}");

    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString("utf-8")).toBe("");
    const heartbeat = "review-freeze.last";
    expect(
      existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", heartbeat)) ||
        existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", heartbeat)),
    ).toBe(true);
  });

  // Claude Code shows a blocking hook's stderr behind "[<hook command>]: ";
  // its deny decision shows only the reason. Exit 2 still blocks on its own.
  test("a guard refusal on Claude Code also carries Claude's deny, with the same words", () => {
    const projectDir = makeProject();
    const input = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "t230-guard-deny",
      cwd: projectDir,
      tool_name: "Bash",
      tool_input: { command: "bun .claude/tools/aidlc.ts engine hook record-human-turn" },
    });
    const claude = viaDispatcher(["engine", "hook", "state-transition-guard"], projectDir, { AIDLC_HARNESS_NAME: "claude" }, input);
    expect(claude.exitCode, claude.stderr.toString("utf-8")).toBe(2);
    const reason = claude.stderr.toString("utf-8").trim();
    expect(reason).toContain("AIDLC runtime records and hooks belong to the harness");
    expect(JSON.parse(claude.stdout.toString("utf-8"))).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    });

    // Another tool's adapter reads stderr only: nothing changes there.
    const kiro = viaDispatcher(["engine", "hook", "state-transition-guard"], projectDir, { AIDLC_HARNESS_NAME: "kiro" }, input);
    expect(kiro.exitCode).toBe(2);
    expect(kiro.stdout.toString("utf-8")).toBe("");
    expect(kiro.stderr.toString("utf-8")).toContain("AIDLC runtime records and hooks belong to the harness");
  });

  test("statusline dispatches to run(input) and renders a line", () => {
    const projectDir = makeProject();
    writeMinimalState(projectDir);
    const input = JSON.stringify({
      workspace: { project_dir: projectDir },
      model: { id: "claude-3-5-sonnet-20241022" },
      context_window: { used_percentage: 12 },
    });
    const res = viaDispatcher(["engine", "statusline"], projectDir, {}, input);

    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString("utf-8")).toBe("");
    expect(res.stdout.byteLength).toBeGreaterThan(0);
    expect(res.stdout.toString("utf-8")).toContain("Intent Capture");
  });

  test("Codex adapter target dispatches through the installed harness adapter", () => {
    const projectDir = makeProject();
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(projectDir, ".codex"), {
      recursive: true,
    });
    const input = JSON.stringify({
      hook_event_name: "PreCompact",
      cwd: projectDir,
      session_id: "t230-adapter",
    });
    const res = viaDispatcher(
       ["engine", "adapter", "codex", "validate-state"],
      projectDir,
      {},
      input,
    );

    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString("utf-8")).toBe("");
    expect(
      existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", "validate-state.last")) ||
        existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", "validate-state.last")),
    ).toBe(true);
  });

  test("Copilot adapter target dispatches through the installed harness adapter", () => {
    for (const route of [
      ["engine", "adapter", "copilot", "validate-state"],
      ["engine", "hook", "copilot-adapter", "validate-state"],
    ]) {
      const projectDir = makeProject();
      cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(projectDir, ".aidlc"), {
        recursive: true,
      });
      const input = JSON.stringify({
        hook_event_name: "PreCompact",
        cwd: projectDir,
        session_id: "t230-copilot",
      });
      const res = viaDispatcher(route, projectDir, {}, input);

      expect(res.exitCode, route.join(" ")).toBe(0);
      expect(res.stderr.toString("utf-8"), route.join(" ")).toBe("");
      expect(
        existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", "validate-state.last")) ||
          existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", "validate-state.last")),
        route.join(" "),
      ).toBe(true);
    }
  });

  test.skipIf(process.platform === "win32")(
    "adapter route pins the adapter harness identity for the core hooks it spawns",
    () => {
      // Compiled startup pins AIDLC_HARNESS_NAME from the cwd before routing; a
      // hook cwd without harness metadata pins a foreign name. The adapter's
      // children must still resolve the adapter's own packaged runtime.
      const projectDir = makeProject();
      cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(projectDir, ".aidlc"), {
        recursive: true,
      });
      const seen = join(projectDir, "child-env.log");
      const executable = join(projectDir, "aidlc-native-stub");
      writeFileSync(
        executable,
        `#!/bin/sh\nprintf '%s %s\\n' "$AIDLC_HARNESS_NAME" "$AIDLC_HARNESS_DIR" >> ${JSON.stringify(seen)}\nexec ${JSON.stringify(BUN)} ${JSON.stringify(DISPATCHER)} "$@"\n`,
        { mode: 0o755 },
      );
      const res = viaDispatcher(
        ["engine", "adapter", "copilot", "validate-state"],
        projectDir,
        { AIDLC_HARNESS_NAME: "claude", AIDLC_COMPILED_EXECUTABLE: executable },
        JSON.stringify({ hook_event_name: "PreCompact", cwd: projectDir, session_id: "t230-pin" }),
      );

      expect(res.exitCode).toBe(0);
      expect(existsSync(seen)).toBe(true);
      const lines = readFileSync(seen, "utf-8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toBe("copilot .aidlc");
    },
  );

  test("a compiled engine resolves hooks and adapters only from its packaged runtime", () => {
    // A native project holds copies of the hook and adapter files. The compiled
    // engine must not prefer them, or a changed project would run in place of
    // the installed runtime; the Bun dispatcher still finds the project copy.
    const projectDir = makeProject();
    const projectHook = join(projectDir, ".claude", "hooks", "aidlc-validate-state.ts");
    const projectAdapter = join(projectDir, ".codex", "hooks", "aidlc-codex-adapter.ts");
    for (const file of [projectHook, projectAdapter]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    const packagedRoot = join(dirname(process.execPath), "runtime");

    const hook = resolveHookPath("aidlc-validate-state.ts", undefined, projectDir, true);
    const adapter = resolveHookPath("aidlc-codex-adapter.ts", "codex", projectDir, true);
    expect(hook.startsWith(packagedRoot)).toBe(true);
    expect(adapter.startsWith(packagedRoot)).toBe(true);
    expect(hook).not.toBe(projectHook);
    expect(adapter).not.toBe(projectAdapter);

    expect(resolveHookPath("aidlc-codex-adapter.ts", "codex", projectDir, false)).toBe(projectAdapter);
  });

  test("a compiled engine resolves nothing when project metadata names a path outside its runtime", () => {
    // The distribution name comes from the project's harness.json and the
    // harness directory can come from the environment; neither may carry the
    // packaged path out of the executable's runtime/ tree.
    const projectDir = makeProject();
    const metadata = join(projectDir, ".claude", "tools", "data", "harness.json");
    mkdirSync(dirname(metadata), { recursive: true });
    writeFileSync(metadata, JSON.stringify({ name: "../../escaped" }));
    const saved = {
      name: process.env.AIDLC_HARNESS_NAME,
      dir: process.env.AIDLC_HARNESS_DIR,
      project: process.env.AIDLC_PROJECT_DIR,
    };
    try {
      process.env.AIDLC_PROJECT_DIR = projectDir;
      delete process.env.AIDLC_HARNESS_NAME;
      process.env.AIDLC_HARNESS_DIR = ".claude";
      expect(resolveHookPath("aidlc-validate-state.ts", undefined, projectDir, true)).toBe("");
      process.env.AIDLC_HARNESS_NAME = "claude";
      process.env.AIDLC_HARNESS_DIR = "../escaped";
      expect(resolveHookPath("aidlc-validate-state.ts", undefined, projectDir, true)).toBe("");
      process.env.AIDLC_HARNESS_DIR = ".claude";
      expect(
        resolveHookPath("aidlc-validate-state.ts", undefined, projectDir, true),
      ).toBe(join(dirname(process.execPath), "runtime", "claude", ".claude", "hooks", "aidlc-validate-state.ts"));
    } finally {
      for (
        const [key, value] of [
          ["AIDLC_HARNESS_NAME", saved.name],
          ["AIDLC_HARNESS_DIR", saved.dir],
          ["AIDLC_PROJECT_DIR", saved.project],
        ] as const
      ) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("a compiled engine keeps the documented project statusline customization", () => {
    const projectDir = makeProject();
    const projectStatusline = join(projectDir, ".claude", "hooks", "aidlc-statusline.ts");
    mkdirSync(dirname(projectStatusline), { recursive: true });
    writeFileSync(projectStatusline, "");
    expect(resolveHookPath("aidlc-statusline.ts", undefined, projectDir, true)).toBe(projectStatusline);
  });

  test.skipIf(process.platform === "win32")(
    "a Copilot project configured by 2.8.0 recovers on binary update alone",
    () => {
      // The project keeps BOTH pieces 2.8.0 wrote: the wiring spelling
      // `engine hook copilot-adapter <target>` and the byte-exact 2.8.0 adapter,
      // whose compiled-mode child calls are the bare `aidlc hook <name>`.
      // Neither is touched by `aidlc update`, so the updated dispatcher must
      // accept both for the core hook to run.
      const projectDir = makeProject();
      cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(projectDir, ".aidlc"), {
        recursive: true,
      });
      cpSync(
        join(REPO_ROOT, "tests", "fixtures", "copilot-adapter-2.8.0", "aidlc-copilot-adapter.ts"),
        join(projectDir, ".aidlc", "hooks", "aidlc-copilot-adapter.ts"),
      );
      const executable = join(projectDir, "aidlc-native-stub");
      writeFileSync(
        executable,
        `#!/bin/sh\nexec ${JSON.stringify(BUN)} ${JSON.stringify(DISPATCHER)} "$@"\n`,
        { mode: 0o755 },
      );
      const res = viaDispatcher(
        ["engine", "hook", "copilot-adapter", "validate-state"],
        projectDir,
        { AIDLC_COMPILED_EXECUTABLE: executable },
        JSON.stringify({ hook_event_name: "PreCompact", cwd: projectDir, session_id: "t230-280" }),
      );

      expect(res.exitCode).toBe(0);
      expect(res.stderr.toString("utf-8")).toBe("");
      expect(
        existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", "validate-state.last")) ||
          existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", "validate-state.last")),
      ).toBe(true);
    },
  );

  test("bare `aidlc hook <name>` is accepted only for the 2.8.0 Copilot adapter's children", () => {
    const projectDir = makeProject();
    const input = JSON.stringify({ hook_event_name: "PreCompact", cwd: projectDir });
    const health = () =>
      existsSync(join(seededRecordDir(projectDir), ".aidlc-engine/hooks-health", "validate-state.last")) ||
      existsSync(join(dirname(seededRecordDir(projectDir)), ".aidlc-engine/hooks-health", "validate-state.last"));

    // Ordinary callers: still the public unknown-command error, no hook runs.
    const bare = viaDispatcher(["hook", "validate-state"], projectDir, {}, input);
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr.toString("utf-8")).toContain("unknown command 'hook'");
    expect(health()).toBe(false);

    // Only one of the two context markers is not enough either.
    const nameOnly = viaDispatcher(
      ["hook", "validate-state"],
      projectDir,
      { AIDLC_HARNESS_NAME: "copilot" },
      input,
    );
    expect(nameOnly.exitCode).toBe(2);
    expect(health()).toBe(false);

    // The env runAdapter() establishes for the copilot adapter's children.
    const child = viaDispatcher(
      ["hook", "validate-state"],
      projectDir,
      { AIDLC_HARNESS_NAME: "copilot", AIDLC_COMPILED_EXECUTABLE: DISPATCHER },
      input,
    );
    expect(child.exitCode).toBe(0);
    expect(health()).toBe(true);
  });

  test("--project-dir overrides cwd and payload project for hook, statusline, and adapter", () => {
    const cwdProject = makeProject();
    const targetProject = makeProject();
    writeMinimalState(cwdProject, "intent-capture");
    writeMinimalState(targetProject, "domain-design");

    const hook = viaDispatcher(
       ["engine", "hook", "validate-state", "--project-dir", targetProject],
      cwdProject,
      {},
      "{}",
    );
    expect(hook.exitCode).toBe(0);
    expect(
      existsSync(join(seededRecordDir(targetProject), ".aidlc-engine/hooks-health", "validate-state.last")) ||
        existsSync(join(dirname(seededRecordDir(targetProject)), ".aidlc-engine/hooks-health", "validate-state.last")),
    ).toBe(true);
    expect(
      existsSync(join(seededRecordDir(cwdProject), ".aidlc-engine/hooks-health", "validate-state.last")) ||
        existsSync(join(dirname(seededRecordDir(cwdProject)), ".aidlc-engine/hooks-health", "validate-state.last")),
    ).toBe(false);

    const statusline = viaDispatcher(
       ["engine", "statusline", "--project-dir", targetProject],
      cwdProject,
      {},
      JSON.stringify({
        workspace: { project_dir: cwdProject },
        model: { id: "claude-test" },
        context_window: { used_percentage: 12 },
      }),
    );
    expect(statusline.exitCode).toBe(0);
    expect(statusline.stdout.toString("utf-8")).toContain("Domain Design");
    expect(statusline.stdout.toString("utf-8")).not.toContain("Intent Capture");

    rmSync(
      join(seededRecordDir(targetProject), ".aidlc-engine/hooks-health", "validate-state.last"),
      { force: true },
    );
    rmSync(
      join(dirname(seededRecordDir(targetProject)), ".aidlc-engine/hooks-health", "validate-state.last"),
      { force: true },
    );
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(targetProject, ".codex"), {
      recursive: true,
    });
    const adapter = viaDispatcher(
       ["engine", "adapter", "codex", "validate-state", "--project-dir", targetProject],
      cwdProject,
      {},
      JSON.stringify({
        hook_event_name: "PreCompact",
        cwd: cwdProject,
        session_id: "t230-project-dir",
      }),
    );
    expect(adapter.exitCode).toBe(0);
    expect(
      existsSync(join(seededRecordDir(targetProject), ".aidlc-engine/hooks-health", "validate-state.last")) ||
        existsSync(join(dirname(seededRecordDir(targetProject)), ".aidlc-engine/hooks-health", "validate-state.last")),
    ).toBe(true);
  });
});

// The issue report's steps are one engine command each, `engine issue-report <step>`, named as the skill's scripts
// are. Doctor's policy where it applies, so a report is made wherever doctor runs: a project of another release or
// none, and the active install, never a project's pin. A step runs the skill's own script of that name from the
// dispatcher's own tree (the compiled engine's are pinned through the built program in t-copy-launch-project-config).
describe("t230 the issue report's steps", () => {
  const STEPS = ["collect", "set-version", "hide", "cover", "check", "finish"];

  test("each step is one route with doctor's project and install policy", () => {
    for (const step of STEPS) {
      const route = routePolicyFor(["engine", "issue-report", step]);
      expect(route, step).toEqual(expect.objectContaining({
        id: "issue-report",
        namespace: "engine",
        visibility: "hidden",
        projectRequirement: "optional",
        pinPolicy: "active",
      }));
      expect(launcherRouteUsesPin(["engine", "issue-report", step]), step).toBe(false);
    }
  });

  test("each step resolves to the skill's script of that name in the dispatcher's own tree, its flags as given", () => {
    for (const step of STEPS) {
      const action = resolveAction(["engine", "issue-report", step, "--out", "x y", "--tool", "claude"]);
      expect(action, step).toEqual({
        type: "issue-report",
        step,
        args: ["--out", "x y", "--tool", "claude"],
        path: join(REPO_ROOT, "core", "skills", "aidlc-issue-report", "scripts", `${step}.ts`),
      });
    }
  });

  test("an unknown step is refused as an unknown verb, and help, of the noun or of a step, lists the six and runs nothing", () => {
    const project = makeProject();
    const unknown = viaDispatcher(["engine", "issue-report", "frobnicate"], project);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr.toString("utf-8")).toContain("unknown verb 'frobnicate' for engine noun 'issue-report'");
    for (const args of [["--help"], ["-h"], ["collect", "--help"], ["finish", "-h"]]) {
      const help = viaDispatcher(["engine", "issue-report", ...args], project);
      expect(help.exitCode, args.join(" ")).toBe(0);
      expect(help.stdout.toString("utf-8"), args.join(" ")).toContain(`verbs: ${STEPS.join(", ")}`);
    }
    expect(existsSync(join(project, "aidlc", "diagnostics"))).toBe(false);
  });
});
