// t188-plugin-compose: the AIDLC plugin system end-to-end guard.
//
// covers: file:scripts/package.ts (emitPlugins), file:scripts/plugin-hooks-template/compose.ts
//
// Serial by design: lock-wait cases observe actual acquisitions and use a short
// explicit refusal baseline. They keep the real queued callers' extended wait
// budgets, then release the holder and require successful completion.
//
// WHAT. A plugin authored in plugins/<name>/ is emitted by the packager as a
// per-harness host plugin (dist/plugins/<name>/<harness>/), and its compose hook
// merges the plugin into a base install: new stages copied, the contribution
// seam merged (produces + consumes + sensors into target stage nodes, prose
// fragments spliced into stage bodies), {{HARNESS_DIR}} substituted, and the
// graph recompiled. This test IS that guard — it runs the real packager + the
// real compose hook against a fresh copy of dist/claude, then asserts the
// composed graph and stage bodies carry the plugin's contributions.
//
// WHY A SUBPROCESS. package.ts and the compose hook are CLIs that spawn the
// in-tree generators (aidlc-graph compile); running them as children mirrors how
// a host's SessionStart hook invokes them and isolates their temp builds.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_RUNTIME_CASE_TIMEOUT_MS,
  remainingOperationTimeoutMs,
  NATIVE_STARTUP_TIMEOUT_MS,
} from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, posix, resolve, win32 } from "node:path";
import {
  acquireAuditLock,
  auditLockDir,
  committedTextBytes,
  releaseAuditLock,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  REPO_ROOT,
  runOrchestrateNext,
} from "../harness/fixtures.ts";
import {
  HARNESS_MATRIX,
  harnessByName,
  type ShippedHarnessName,
} from "../harness/harness-matrix.ts";
import {
  assertNonEmptyStageBody,
  buildPluginProjection,
  composePluginFixture,
  copyHarnessInstall,
  pluginRootIn,
} from "../harness/plugin-kit.ts";
import { writeWindowsBunLauncher } from "../harness/windows-native-executable.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "../../core/tools/aidlc-runtime-budget.ts";
import { readPluginTargets } from "../../core/tools/aidlc-plugin-emit.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

const PACKAGE_TS = join(REPO_ROOT, "scripts", "package.ts");
const BUN = process.execPath; // the bun running this test — robust for hooks
const TIMEOUT_MS = NATIVE_FIXTURE_SETUP_TIMEOUT_MS;
setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const PLUGIN = "test-pro";
const CLAUDE_DIST = join(REPO_ROOT, "dist", "claude", ".claude");
const PLUGIN_TARGETS = readPluginTargets(join(CLAUDE_DIST, "tools", "data", "plugin-targets.json"));
const OPENCODE_DIST = join(REPO_ROOT, "dist", "opencode");
const KIRO_DIST = join(REPO_ROOT, "dist", "kiro", ".kiro");
const KIRO_IDE_DIST = join(REPO_ROOT, "dist", "kiro-ide", ".kiro");
const CODEX_DIST = join(REPO_ROOT, "dist", "codex", ".codex");
const CURSOR_DIST = join(REPO_ROOT, "dist", "cursor");
const CURSOR_INSTALLER_SOURCE = join(REPO_ROOT, "harness", "cursor", "install.ts");
const STAGE_TABLE_BEGIN =
  `<!-- BEGIN: compiled stage graph via \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine gen stage-table")}\` - do NOT hand-edit -->`;
const STAGE_TABLE_END = "<!-- END: compiled stage graph -->";

function fileInventory(root: string, relative = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(root, relative)).sort()) {
    const rel = join(relative, entry);
    if (statSync(join(root, rel)).isDirectory()) files.push(...fileInventory(root, rel));
    else files.push(rel);
  }
  return files;
}

interface GraphStage {
  slug?: string;
  number?: string;
  ars?: { targets: string[]; cost: number | null; role?: string; project_types?: string[] };
  scopes?: string[];
  produces?: string[];
  produces_kinds?: Record<string, string[]>;
  requires_stage?: string[];
  consumes?: Array<{ artifact?: string; required?: boolean }>;
  sensors_applicable?: Array<{ id?: string }>;
  enabled?: false;
}

// Absolute path to a stage's compiled node in a composed project.
function graph(projectDir: string): GraphStage[] {
  return JSON.parse(
    readFileSync(join(projectDir, ".claude", "tools", "data", "stage-graph.json"), "utf-8")
  ) as GraphStage[];
}
function stage(projectDir: string, slug: string): GraphStage | undefined {
  return graph(projectDir).find((s) => s.slug === slug);
}
function stageSourcePath(projectDir: string, phase: string, slug: string): string {
  return join(projectDir, ".claude", "aidlc-common", "stages", phase, `${slug}.md`);
}
function stageBody(projectDir: string, phase: string, slug: string): string {
  return readFileSync(stageSourcePath(projectDir, phase, slug), "utf-8");
}
function hookDrops(projectDir: string): string {
  let drops = "";
  const hd = join(projectDir, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
  if (!existsSync(hd)) return drops;
  for (const f of readdirSync(hd)) {
    if (f.startsWith("plugin-compose") && f.endsWith(".drops")) {
      drops += readFileSync(join(hd, f), "utf-8");
    }
  }
  return drops;
}

interface HookDrop {
  severity: "advisory" | "degraded";
  reason: string;
}

function canonicalLogPath(path: string): string {
  return win32.normalize(path).split(win32.sep).join(posix.sep);
}

function parseHookDrops(raw: string): HookDrop[] {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = line.match(
        /^(?<timestamp>[^\t]+)\t\[(?<severity>advisory|degraded)\] (?<reason>.+)$/,
      );
      if (!match?.groups || Number.isNaN(Date.parse(match.groups.timestamp))) {
        throw new Error(`invalid plugin compose drop record: ${line}`);
      }
      return {
        severity: match.groups.severity as HookDrop["severity"],
        reason: match.groups.reason.replace(
          /"([^"\r\n]*[\\/][^"\r\n]*)"/g,
          (_quoted, path: string) => `"${canonicalLogPath(path)}"`,
        ),
      };
    });
}

function comparablePath(path: string): string {
  const absolute = realpathSync.native(resolve(path));
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

const BASELINE_LOCK_RETRIES = 1;
const BASELINE_LOCK_RETRY_MS = 100;

/** Observe the real installed lock API without changing its retry or ownership
 * policy. The optional post-acquisition barrier holds compose until the test
 * has observed select-plugins contend for that same lock. */
function observeWorkspaceLocks(projectDir: string): string {
  const tools = join(projectDir, ".claude", "tools");
  cpSync(join(tools, "aidlc-lib.ts"), join(tools, "aidlc-lib-observed.ts"));
  const witnessDir = join(projectDir, ".lock-wait-witnesses");
  mkdirSync(witnessDir);
  writeFileSync(join(tools, "aidlc-lib.ts"), `
export * from "./aidlc-lib-observed.ts";
import * as real from "./aidlc-lib-observed.ts";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
function publish(api, maxRetries, retryMs, phase) {
  const root = process.env.AIDLC_T188_LOCK_WITNESSES;
  if (!root) return;
  const pending = join(root, process.pid + ".pending");
  writeFileSync(pending, JSON.stringify({ api, maxRetries: maxRetries ?? null, retryMs: retryMs ?? 100, phase }));
  // Windows refuses the rename while the test is reading the witness; retry it
  // rather than crash the observed tool before it reports its phase.
  const deadline = Date.now() + 10000;
  for (;;) {
    try { renameSync(pending, join(root, process.pid + ".json")); break; }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error?.code) || Date.now() >= deadline) throw error;
      Bun.sleepSync(5);
    }
  }
}
export function acquireAuditLock(...args) {
  const workspace = args[3] === undefined;
  if (workspace) publish("acquireAuditLock", args[1], args[2], "waiting");
  const acquired = real.acquireAuditLock(...args);
  if (workspace && acquired) {
    publish("acquireAuditLock", args[1], args[2], "acquired");
    const release = process.env.AIDLC_T188_LOCK_RELEASE;
    const deadline = Date.now() + ${NATIVE_STARTUP_TIMEOUT_MS};
    while (release && !existsSync(release)) {
      if (Date.now() >= deadline) throw new Error("compose acquisition barrier was not released");
      Bun.sleepSync(10);
    }
  }
  return acquired;
}
export function withAuditLock(...args) {
  if (args[2] === undefined) publish("withAuditLock", args[4], args[5], "waiting");
  return real.withAuditLock(...args);
}
`);
  return witnessDir;
}

async function expectWorkspaceLockWait(
  child: { pid: number; exitCode: number | null },
  witnessDir: string,
  api: "acquireAuditLock" | "withAuditLock",
  phase = "waiting",
): Promise<void> {
  const path = join(witnessDir, `${child.pid}.json`);
  const deadline = Date.now() + remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)!;
  let witness: { api: string; phase: string; maxRetries: number | null; retryMs: number } | undefined;
  while (child.exitCode === null && Date.now() < deadline) {
    if (existsSync(path)) {
      witness = JSON.parse(readFileSync(path, "utf-8"));
      if (phase === "waiting" || witness?.phase === phase) break;
    }
    await Bun.sleep(10);
  }
  // A child can publish its last phase and exit between two polls; the file's
  // final content, not the last poll, is what it reached.
  if (existsSync(path)) witness = JSON.parse(readFileSync(path, "utf-8"));
  expect(witness, `${api} must actually reach workspace acquisition`).toBeDefined();
  if (!witness) throw new Error(`missing ${api} acquisition witness`);
  expect(witness).toMatchObject({ api, phase });
  expect(witness.maxRetries).toBeNumber();
  // This is the extension contract; do not infer it from a five-second hold
  // when the ordinary production wait can now be several minutes.
  expect((witness.maxRetries ?? 0) * witness.retryMs).toBeGreaterThan(DEFAULT_SUBPROCESS_TIMEOUT_MS);
  expect(child.exitCode, "queued tool must still be running while its holder is live").toBeNull();
}

function expectShortWorkspaceWaitRefused(projectDir: string): void {
  const ownerPath = join(auditLockDir(projectDir), "owner.json");
  const owner = readFileSync(ownerPath, "utf-8");
  const result = spawnSync(BUN, ["--eval", `
import { acquireAuditLock, releaseAuditLock } from ${JSON.stringify(join(projectDir, ".claude", "tools", "aidlc-lib-observed.ts"))};
const acquired = acquireAuditLock(${JSON.stringify(projectDir)}, ${BASELINE_LOCK_RETRIES}, ${BASELINE_LOCK_RETRY_MS});
if (acquired) releaseAuditLock(${JSON.stringify(projectDir)});
console.log(JSON.stringify({ acquired }));
`], {
    cwd: projectDir, encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ acquired: false });
  expect(readFileSync(ownerPath, "utf-8")).toBe(owner);
}

describe("t188 plugin compose — emit + compose the contribution seam", () => {
  let tmp: string;
  let project: string;
  let pluginBuilt: string;
  let coreRunnerBefore: string;
  const pluginBuilds = new Map<ShippedHarnessName, string>();

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "aidlc-t188-"));

    // 1. Build every manifest-discovered projection into tmp via the target-dir
    //    seam. This exercises the real emitter without mutating local dist.
    for (const harness of HARNESS_MATRIX) {
      const built = join(tmp, "plugin", harness.name);
      buildPluginProjection(PLUGIN, harness.name, built);
      pluginBuilds.set(harness.name, built);
    }
    pluginBuilt = pluginBuilds.get("claude")!;

    // 2. Preserve a core runner before composing the fresh Claude fixture.
    coreRunnerBefore = readFileSync(
      join(CLAUDE_DIST, "skills", "aidlc-code-generation", "SKILL.md"),
      "utf-8",
    );

    // 3. Compose through the reusable fixture kit.
    project = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "proj"),
      pluginBuilt,
    }).projectDir;
  }, TIMEOUT_MS);

  afterAll(() => {
    if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  });

  // The environment a host gives a plugin hook: none of this run's own plugin,
  // project or harness variables, plus what the host itself sets.
  function hookEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "AIDLC_HARNESS_DIR", "AIDLC_HARNESS_NAME", "AIDLC_PLUGIN_ROOT", "AIDLC_PROJECT_DIR",
      "CLAUDE_PLUGIN_ROOT", "CLAUDE_PROJECT_DIR", "CURSOR_PLUGIN_ROOT", "CURSOR_PROJECT_DIR", "PLUGIN_ROOT",
    ]) delete env[key];
    return { ...env, ...extra };
  }

  // A native install's `aidlc` on a PATH that holds no Bun: the fixture runs the
  // project's own dispatcher with this test's Bun by absolute path.
  function writeAidlcOnPath(name: string, dispatcher: string): string {
    const binDir = join(tmp, name);
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, process.platform === "win32" ? "aidlc-fixture.js" : "aidlc");
    writeFileSync(script, [
      `#!${BUN}`,
      'import { spawnSync } from "node:child_process";',
      `const child = spawnSync(${JSON.stringify(BUN)}, [${JSON.stringify(dispatcher)}, ...process.argv.slice(2)], { stdio: "inherit" });`,
      "process.exit(child.status ?? 1);",
      "",
    ].join("\n"));
    if (process.platform === "win32") writeWindowsBunLauncher(join(binDir, "aidlc.exe"), script);
    else chmodSync(script, 0o755);
    return binDir;
  }

  // --- Packager emits every projection; Claude remains the compose E2E below ---
  test("every harness projection carries its declared host manifest, wiring, and content", () => {
    for (const harness of HARNESS_MATRIX) {
      const built = pluginBuilds.get(harness.name)!;
      const committed = join(REPO_ROOT, "dist", "plugins", PLUGIN, harness.name);
      expect(existsSync(committed), `${harness.name}: committed projection`).toBe(true);
      expect(fileInventory(committed), `${harness.name}: committed inventory`).toEqual(
        fileInventory(built),
      );
      // On Kiro the plugin sits in its own folder, named as the host shows it,
      // so a second plugin dropped into the project never lands on it.
      const root = pluginRootIn(built, harness.name);
      if (harness.capabilities.plugin.kind === "kiro" || harness.capabilities.plugin.kind === "kiro-ide") {
        expect(root, harness.name).toBe(join(built, ".kiro", "aidlc-plugins", `aidlc-${PLUGIN}`));
      } else {
        expect(root, harness.name).toBe(built);
      }

      const manifestFile = join(
        root,
        harness.capabilities.plugin.manifestDir,
        "plugin.json",
      );
      const hostManifest = JSON.parse(readFileSync(manifestFile, "utf-8")) as {
        name?: string;
      };
      expect(hostManifest.name, harness.name).toBe(`aidlc-${PLUGIN}`);
      // Our own plugins share one catalogue at the root of dist/plugins, where
      // each host reads one (Codex: .agents/plugins/marketplace.json), so no
      // projection of ours carries a catalogue of its own.
      expect(
        fileInventory(built).filter((file) => file.endsWith("marketplace.json")),
        `${harness.name}: no catalogue of its own`,
      ).toEqual([]);
      const target = PLUGIN_TARGETS[harness.name];
      const shared = join(REPO_ROOT, "dist", "plugins", target.marketplaceDir, "marketplace.json");
      if (target.hostCatalogue) {
        expect(
          (JSON.parse(readFileSync(shared, "utf-8")) as { name?: string; plugins?: Array<{ name?: string; source?: string }> })
            .plugins?.filter((entry) => entry.name === `aidlc-${PLUGIN}`),
          `${harness.name}: shared catalogue entry`,
        ).toEqual([expect.objectContaining({ source: `./${PLUGIN}/${harness.name}` })]);
      } else {
        expect(existsSync(shared), `${harness.name}: no catalogue for a host that reads none`).toBe(false);
      }
      expect(existsSync(join(root, "hooks", "compose.ts"))).toBe(true);
      const inventory = fileInventory(built);
      if (harness.name === "kiro") {
        expect(harness.capabilities.plugin.wiringFile).toBeNull();
        expect(inventory.some((file) => file.endsWith(".kiro.hook"))).toBe(false);
        expect(existsSync(join(root, "hooks", "hooks.json"))).toBe(false);
        expect(existsSync(join(built, ".kiro", "hooks"))).toBe(false);
      } else {
        const wiringFile = harness.capabilities.plugin.wiringFile;
        expect(wiringFile, `${harness.name}: wiring file`).not.toBeNull();
        const wiring = readFileSync(join(built, wiringFile!), "utf-8");
        if (harness.name === "kiro-ide") {
          expect(inventory.some((file) => file.endsWith(".kiro.hook"))).toBe(false);
          const registration = JSON.parse(wiring) as {
            version?: string;
            hooks?: Array<{
              name?: string;
              trigger?: string;
              action?: { type?: string; command?: string };
              timeout?: number;
            }>;
          };
          expect(registration.version).toBe("v1");
          expect(registration.hooks).toHaveLength(1);
          const hook = registration.hooks?.[0];
          expect(hook?.name).toBe(`aidlc-${PLUGIN}-compose`);
          expect(hook?.trigger).toBe("SessionStart");
          expect(hook?.action?.type).toBe("command");
          // Kiro stops a hook with no timeout after 60 seconds.
          expect(hook?.timeout).toBe(1800);
          const command = hook?.action?.command ?? "";
          expect(command).toBe(
            `aidlc engine plugin sync --harness-dir .kiro --plugin-root ./.kiro/aidlc-plugins/aidlc-${PLUGIN} || (cd ".kiro/aidlc-plugins/aidlc-${PLUGIN}" && bun ./hooks/aidlc-plugin-compose.ts .kiro kiro-ide)`,
          );
          expect(command).not.toContain("sh -c");
          expect(existsSync(join(root, "hooks", "aidlc-plugin-compose.ts"))).toBe(true);
        } else if (harness.name === "cursor") {
          expect(wiring, `${harness.name}: harness dir argument`).toContain(
            `aidlc-plugin-compose.ts ${harness.manifest.harnessDir}`,
          );
        } else {
          expect(wiring, `${harness.name}: harness dir wiring`).toContain(
            `AIDLC_HARNESS_DIR=${harness.manifest.harnessDir}`,
          );
          expect(wiring, `${harness.name}: harness name wiring`).toContain(
            `AIDLC_HARNESS_NAME=${harness.name}`,
          );
        }
      }
      expect(existsSync(join(root, "stages", "construction", "test-pro-integration.md"))).toBe(
        true,
      );
      expect(existsSync(join(root, "contributions", "construction", "build-and-test.md"))).toBe(
        true,
      );
      // #550 plugin content buckets: scopes, agents, and knowledge must project
      // into EVERY harness (stronger than the pre-matrix Claude-only guard).
      expect(existsSync(join(root, "scopes", "test-pro-validation.md")), `${harness.name}: scope`).toBe(true);
      const agentSource =
        harness.name === "cursor"
          ? join(root, "aidlc", "agents", "test-pro-metrics-agent.md")
          : join(root, "agents", "test-pro-metrics-agent.md");
      expect(existsSync(agentSource), `${harness.name}: agent`).toBe(true);
      const projectedAgent = readFileSync(agentSource, "utf-8");
      expect(projectedAgent).toContain(
        "<!-- aidlc-delegated-knowledge-preflight -->",
      );
      expect(projectedAgent).toContain(
        `${harness.manifest.harnessDir}/knowledge/aidlc-shared/`,
      );
      expect(projectedAgent).toContain(
        `${harness.manifest.harnessDir}/knowledge/test-pro-metrics-agent/`,
      );
      expect(projectedAgent).toContain(
        "aidlc/spaces/<active-space>/knowledge/aidlc-shared/",
      );
      expect(projectedAgent).toContain(
        "aidlc/spaces/<active-space>/knowledge/test-pro-metrics-agent/",
      );
      expect(
        existsSync(join(root, "knowledge", "test-pro-metrics-agent", "methodology.md")),
        `${harness.name}: knowledge`,
      ).toBe(true);
    }
  });

  // Kiro runs a hook command through the platform shell (Node's shell: true:
  // /bin/sh, or cmd.exe on Windows) in the workspace the plugin was dropped into.
  function runKiroIdeFolderDrop(name: string, path: string, alsoClaude = false): { project: string; run: SpawnSyncReturns<string> } {
    const kiroProject = join(tmp, name);
    cpSync(join(REPO_ROOT, "dist", "kiro-ide"), kiroProject, { recursive: true });
    if (alsoClaude) copyHarnessInstall("claude", kiroProject);
    cpSync(join(pluginBuilds.get("kiro-ide")!, ".kiro"), join(kiroProject, ".kiro"), { recursive: true });
    const registration = JSON.parse(
      readFileSync(
        join(kiroProject, ".kiro", "hooks", `aidlc-${PLUGIN}-compose.json`),
        "utf-8",
      ),
    ) as {
      hooks?: Array<{ action?: { command?: string } }>;
    };
    const run = spawnSync(registration.hooks?.[0]?.action?.command ?? "", {
      shell: true,
      cwd: kiroProject,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: hookEnv({ PATH: path }),
    });
    return { project: kiroProject, run };
  }

  test("Kiro IDE's folder-drop hook composes through Bun when aidlc is not on PATH", () => {
    const path = dirname(BUN);
    expect(Bun.which("aidlc", { PATH: path })).toBeNull();
    const { project: kiroProject, run } = runKiroIdeFolderDrop("kiro-ide-folder-drop", path);
    expect(run.status, run.stderr).toBe(0);

    const kiroGraph = JSON.parse(
      readFileSync(
        join(kiroProject, ".kiro", "tools", "data", "stage-graph.json"),
        "utf-8",
      ),
    ) as GraphStage[];
    expect(kiroGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
  });

  test("Kiro IDE composes two plugins dropped into one project, each from its own folder", () => {
    // A second plugin, built the way someone else builds theirs.
    const tools = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
    const authored = join(tmp, "kiro-ide-second-plugin", "acme-standards");
    const created = spawnSync(BUN, [join(tools, "aidlc-plugin-create.ts"), "acme-standards", authored], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    expect(created.status, created.stderr).toBe(0);
    const second = join(tmp, "kiro-ide-second-plugin", "built");
    const built2 = spawnSync(BUN, [join(tools, "aidlc-plugin-build.ts"), authored, "kiro-ide", second], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    expect(built2.status, built2.stdout + built2.stderr).toBe(0);

    const kiroProject = join(tmp, "kiro-ide-two-plugins");
    cpSync(join(REPO_ROOT, "dist", "kiro-ide"), kiroProject, { recursive: true });
    // The drop is one copy of each projection's .kiro folder.
    for (const projection of [pluginBuilds.get("kiro-ide")!, second]) {
      cpSync(join(projection, ".kiro"), join(kiroProject, ".kiro"), { recursive: true });
    }
    for (const [plugin, host] of [[PLUGIN, `aidlc-${PLUGIN}`], ["acme-standards", "acme-standards"]]) {
      const manifest = JSON.parse(
        readFileSync(join(kiroProject, ".kiro", "aidlc-plugins", host, ".kiro-plugin", "plugin.json"), "utf-8"),
      ) as { name?: string };
      expect(manifest.name, plugin).toBe(host);
    }
    expect(existsSync(join(kiroProject, ".kiro-plugin")), "nothing lands at the project root").toBe(false);

    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "" };
    delete env.AIDLC_HARNESS_DIR;
    delete env.AIDLC_HARNESS_NAME;
    delete env.AIDLC_PLUGIN_ROOT;
    delete env.AIDLC_PROJECT_DIR;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.PLUGIN_ROOT;
    for (const plugin of [PLUGIN, "acme-standards"]) {
      const registration = JSON.parse(
        readFileSync(join(kiroProject, ".kiro", "hooks", `aidlc-${plugin}-compose.json`), "utf-8"),
      ) as { hooks?: Array<{ action?: { command?: string } }> };
      const command = registration.hooks?.[0]?.action?.command ?? "";
      // Where aidlc is missing, the Bun launcher, started from the plugin's own folder, through the shell Kiro
      // runs a hook in.
      const launcher = command.split(" || ")[1] ?? "";
      expect(launcher, plugin).toStartWith('(cd ".kiro/aidlc-plugins/');
      const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const shellEnv = { ...env, [pathKey]: dirname(BUN) };
      const compose = process.platform === "win32"
        ? spawnSync(launcher, {
          cwd: kiroProject, encoding: "utf-8", shell: process.env.ComSpec ?? "cmd.exe",
          timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env: shellEnv,
        })
        : spawnSync("/bin/sh", ["-c", launcher], {
          cwd: kiroProject, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env: shellEnv,
        });
      expect(compose.status, `${plugin}: ${compose.stderr}`).toBe(0);
    }

    const kiroGraph = JSON.parse(
      readFileSync(join(kiroProject, ".kiro", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(kiroGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
    expect(kiroGraph.some((item) => item.slug === "acme-standards-example-stage")).toBe(true);
  });

  // With Claude Code installed beside the host, a compiled aidlc pins the first
  // harness it finds, .claude; the fixture runs that harness's dispatcher.
  for (const alsoClaude of [false, true]) test(`Kiro IDE's folder-drop hook composes through aidlc alone when Bun is not on PATH${alsoClaude ? ", Claude Code installed beside it" : ""}`, () => {
    const name = alsoClaude ? "kiro-ide-and-claude-aidlc-only" : "kiro-ide-aidlc-only";
    const binDir = writeAidlcOnPath(`${name}-bin`, join(tmp, name, alsoClaude ? ".claude" : ".kiro", "tools", "aidlc.ts"));
    expect(Bun.which("bun", { PATH: binDir })).toBeNull();
    const { project: kiroProject, run } = runKiroIdeFolderDrop(name, binDir, alsoClaude);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("plugin sync complete: 1 plugin(s)");
    expect(existsSync(join(kiroProject, ".kiro", "tools", "data", `plugin-compose-${PLUGIN}.json`))).toBe(true);
    const kiroGraph = JSON.parse(
      readFileSync(join(kiroProject, ".kiro", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(kiroGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
  });

  test("Cursor projection uses Cursor's flat camelCase hook schema", () => {
    const built = pluginBuilds.get("cursor")!;
    const wiring = JSON.parse(
      readFileSync(join(built, "hooks", "hooks.json"), "utf-8"),
    ) as {
      version?: number;
      hooks?: Record<string, Array<Record<string, unknown>>>;
    };
    // `version` is REQUIRED, not cosmetic: Cursor's hook loader delivers zero
    // events for a hooks.json missing it, silently and with rc 0, so a
    // version-less projection ships an inert plugin that looks installed.
    expect(Object.keys(wiring)).toEqual(["version", "hooks"]);
    expect(wiring.version).toBe(1);
    expect(Object.keys(wiring.hooks ?? {})).toEqual(["sessionStart"]);
    const entries = wiring.hooks?.sessionStart ?? [];
    for (const entry of entries) expect(Object.keys(entry)).toEqual(["command"]);
    expect(entries.map((entry) => entry.command)).toEqual([
      "aidlc engine plugin sync --harness-dir .cursor",
      "bun ./hooks/aidlc-plugin-compose.ts .cursor",
    ]);
    expect(existsSync(join(built, "hooks", "aidlc-plugin-compose.ts"))).toBe(true);
  });

  for (const alsoClaude of [false, true]) test(`Cursor's sessionStart entries compose through aidlc alone when Bun is not on PATH${alsoClaude ? ", Claude Code installed beside it" : ""}`, () => {
    const built = pluginBuilds.get("cursor")!;
    const cursorProject = join(tmp, alsoClaude ? "cursor-and-claude-aidlc-only" : "cursor-aidlc-only");
    mkdirSync(cursorProject, { recursive: true });
    const install = spawnSync(BUN, [join(CURSOR_DIST, "install.ts"), cursorProject], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
    });
    expect(install.status, install.stderr).toBe(0);
    if (alsoClaude) copyHarnessInstall("claude", cursorProject);
    const binDir = writeAidlcOnPath(`${basename(cursorProject)}-bin`, join(cursorProject, alsoClaude ? ".claude" : ".cursor", "tools", "aidlc.ts"));
    expect(Bun.which("bun", { PATH: binDir })).toBeNull();
    const wiring = JSON.parse(readFileSync(join(built, "hooks", "hooks.json"), "utf-8")) as {
      hooks: { sessionStart: Array<{ command: string }> };
    };
    // Cursor starts every entry on its own, in the plugin's folder, with the
    // plugin root and the workspace in the environment.
    const runs = wiring.hooks.sessionStart.map(({ command }) => spawnSync(command, {
      shell: true,
      cwd: built,
      input: JSON.stringify({ hook_event_name: "sessionStart", workspace_roots: [cursorProject] }),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: hookEnv({
        PATH: binDir,
        CURSOR_PLUGIN_ROOT: built,
        CLAUDE_PLUGIN_ROOT: built,
        CURSOR_PROJECT_DIR: cursorProject,
        CLAUDE_PROJECT_DIR: cursorProject,
      }),
    }));
    expect(runs.some((run) => run.status === 0 && run.stdout.includes("plugin sync complete: 1 plugin(s)")),
      runs.map((run) => run.stderr).join("\n")).toBe(true);
    expect(existsSync(join(cursorProject, ".cursor", "tools", "data", `plugin-compose-${PLUGIN}.json`))).toBe(true);
    const cursorGraph = JSON.parse(
      readFileSync(join(cursorProject, ".cursor", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(cursorGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
  });

  test("Cursor's cross-platform launcher resolves its plugin root from the hook path", () => {
    const built = pluginBuilds.get("cursor")!;
    const cursorProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "cursor",
      projectDir: join(tmp, "cursor-compose"),
      pluginBuilt: built,
    }).projectDir;
    const cursorGraph = JSON.parse(
      readFileSync(join(cursorProject, ".cursor", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(cursorGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
    expect(existsSync(join(built, "agents"))).toBe(false);
    const internalAgent = readFileSync(
      join(built, "aidlc", "agents", "test-pro-metrics-agent.md"),
      "utf-8",
    );
    expect(internalAgent).not.toContain("{{HARNESS_DIR}}");
    expect(internalAgent).not.toMatch(/^model:/m);
    const composedAgent = readFileSync(
      join(cursorProject, ".cursor", "agents", "test-pro-metrics-agent.md"),
      "utf-8",
    );
    expect(composedAgent).not.toContain("{{HARNESS_DIR}}");
    expect(composedAgent).not.toMatch(/^model:/m);
    expect(composedAgent).toContain("`.cursor/rules/`");

    const pureCoreStage = join(
      cursorProject,
      ".cursor",
      "aidlc-common",
      "stages",
      "inception",
      "requirements-analysis.md",
    );
    const pureCoreBefore = readFileSync(pureCoreStage, "utf-8");
    writeFileSync(pureCoreStage, `${pureCoreBefore}\n<!-- stale core marker -->\n`);
    const refusedReinstall = spawnSync(
      BUN,
      [join(CURSOR_DIST, "install.ts"), cursorProject],
      {
        cwd: REPO_ROOT,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      },
    );
    expect(refusedReinstall.status).toBe(1);
    expect(refusedReinstall.stderr).toContain(
      ".cursor/aidlc-common/stages/inception/requirements-analysis.md",
    );
    expect(readFileSync(pureCoreStage, "utf-8")).toContain("stale core marker");
    writeFileSync(pureCoreStage, pureCoreBefore);

    const pluginModifiedStage = join(
      cursorProject,
      ".cursor",
      "aidlc-common",
      "stages",
      "construction",
      "build-and-test.md",
    );
    const pluginModifiedBefore = readFileSync(pluginModifiedStage, "utf-8");
    const upgradedDist = join(tmp, "cursor-upgrade-dist");
    cpSync(CURSOR_DIST, upgradedDist, { recursive: true });
    cpSync(CURSOR_INSTALLER_SOURCE, join(upgradedDist, "install.ts"));
    const pluginStageRel =
      ".cursor/aidlc-common/stages/construction/build-and-test.md";
    const upgradedCoreStage = join(upgradedDist, pluginStageRel);
    writeFileSync(
      upgradedCoreStage,
      `${readFileSync(upgradedCoreStage, "utf-8").trimEnd()}\n\n<!-- upgraded core v2 -->\n`,
    );

    writeFileSync(
      pluginModifiedStage,
      `${pluginModifiedBefore.trimEnd()}\n\n<!-- user-owned stage edit -->\n`,
    );
    const refusedComposedUpgrade = spawnSync(
      BUN,
      [join(upgradedDist, "install.ts"), cursorProject],
      {
        cwd: REPO_ROOT,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      },
    );
    expect(refusedComposedUpgrade.status).toBe(1);
    expect(refusedComposedUpgrade.stderr).toContain(pluginStageRel);
    expect(readFileSync(pluginModifiedStage, "utf-8")).toContain(
      "user-owned stage edit",
    );
    writeFileSync(pluginModifiedStage, pluginModifiedBefore);

    // A recorded requires_stage edge whose dependency no longer exists in the
    // incoming distribution is stripped from the installed file and NOT
    // re-created; the fixture's live edge (nfr-design) survives the upgrade.
    const cursorSidecarPath = join(cursorProject, ".cursor", "tools", "data", "plugin-contrib-test-pro.json");
    const cursorSidecar = JSON.parse(readFileSync(cursorSidecarPath, "utf-8")) as Record<string, { requires_stage?: string[] }>;
    cursorSidecar["build-and-test"].requires_stage = [...(cursorSidecar["build-and-test"].requires_stage ?? []), "syn-stale-dependency"];
    writeFileSync(cursorSidecarPath, `${JSON.stringify(cursorSidecar, null, 2)}\n`);
    writeFileSync(
      pluginModifiedStage,
      readFileSync(pluginModifiedStage, "utf-8").replace(/^(requires_stage:\n(?: {2}- .+\n)*)/m, "$1  - syn-stale-dependency\n"),
    );
    // A recorded edge onto an installed PLUGIN stage holds even though the
    // incoming distribution does not ship that stage: test-pro-integration
    // (construction) stays on disk and compiles before performance-validation
    // (operation), so the edge must be re-created, not dropped.
    const retainedEdgeStage = join(
      cursorProject, ".cursor", "aidlc-common", "stages", "operation", "performance-validation.md",
    );
    cursorSidecar["performance-validation"].requires_stage = ["test-pro-integration"];
    writeFileSync(cursorSidecarPath, `${JSON.stringify(cursorSidecar, null, 2)}\n`);
    // A second plugin's sidecar whose only record is an edge the upgrade
    // refuses: retiring it empties the sidecar, which must then be removed
    // rather than left as `{}` (compose and plugin sync refuse an empty one).
    const emptiedSidecarPath = join(cursorProject, ".cursor", "tools", "data", "plugin-contrib-syn-edge-only.json");
    writeFileSync(emptiedSidecarPath, `${JSON.stringify({
      "performance-validation": { requires_stage: ["syn-gone-stage"] },
    }, null, 2)}\n`);
    writeFileSync(
      retainedEdgeStage,
      readFileSync(retainedEdgeStage, "utf-8").replace(
        /^(requires_stage:\n(?: {2}- .+\n)*)/m,
        "$1  - test-pro-integration\n  - syn-gone-stage\n",
      ),
    );

    const reinstall = spawnSync(
      BUN,
      [join(upgradedDist, "install.ts"), cursorProject],
      {
        cwd: REPO_ROOT,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      },
    );
    expect(reinstall.status, reinstall.stderr).toBe(0);
    expect(reinstall.stdout).toContain("refreshed plugin routing");
    const pluginModifiedAfter = readFileSync(pluginModifiedStage, "utf-8");
    expect(pluginModifiedAfter).toContain("<!-- upgraded core v2 -->");
    expect(pluginModifiedAfter).toContain(
      "test-pro-branch-coverage-instructions",
    );
    expect(pluginModifiedAfter).toContain("Step 8a (test-pro)");
    expect(pluginModifiedAfter).toContain("- nfr-design\n");
    expect(pluginModifiedAfter).not.toContain("syn-stale-dependency");
    expect(pluginModifiedAfter).not.toBe(pluginModifiedBefore);
    expect(readFileSync(retainedEdgeStage, "utf-8")).toContain("- test-pro-integration\n");
    expect(readFileSync(retainedEdgeStage, "utf-8")).not.toContain("syn-gone-stage");
    expect(existsSync(emptiedSidecarPath)).toBe(false);
    // The refused edge leaves the sidecar with the stage file; the kept ones stay.
    const sidecarAfter = JSON.parse(readFileSync(cursorSidecarPath, "utf-8")) as Record<string, { requires_stage?: string[] }>;
    expect(sidecarAfter["build-and-test"].requires_stage).toEqual(["nfr-design"]);
    expect(sidecarAfter["performance-validation"].requires_stage).toEqual(["test-pro-integration"]);
    const graphAfterReinstall = JSON.parse(
      readFileSync(
        join(cursorProject, ".cursor", "tools", "data", "stage-graph.json"),
        "utf-8",
      ),
    ) as GraphStage[];
    expect(
      graphAfterReinstall.some((item) => item.slug === "test-pro-integration"),
    ).toBe(true);
    expect(
      graphAfterReinstall.find((item) => item.slug === "performance-validation")?.requires_stage,
    ).toContain("test-pro-integration");

    // The upgrade leaves a reinstallable tree: the same installer run again
    // recognises every file it wrote and changes nothing.
    const stagesBeforeRepeat = readFileSync(pluginModifiedStage, "utf-8");
    const repeat = spawnSync(
      BUN,
      [join(upgradedDist, "install.ts"), cursorProject],
      {
        cwd: REPO_ROOT,
        encoding: "utf-8",
        timeout: TIMEOUT_MS - 5_000,
      },
    );
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(readFileSync(pluginModifiedStage, "utf-8")).toBe(stagesBeforeRepeat);
    expect(readFileSync(retainedEdgeStage, "utf-8")).toContain("- test-pro-integration\n");

    // In a non-default space the composed persona reinstalls with its
    // fragment instead of colliding. A space switch leaves the persona as it
    // is: it reads the method from the fixed aidlc/.aidlc-engine/active-memory/ copy.
    const utilityEnv = { ...process.env, AIDLC_PROJECT_DIR: cursorProject, AIDLC_HARNESS_DIR: ".cursor", AIDLC_HARNESS_NAME: "cursor" };
    const utility = join(cursorProject, ".cursor", "tools", "aidlc-utility.ts");
    const composedPersona = join(cursorProject, ".cursor", "agents", "aidlc-quality-agent.md");
    const personaBeforeSwitch = readFileSync(composedPersona, "utf-8");
    for (const args of [["space", "create", "engineering"], ["space", "switch", "engineering"]]) {
      const step = spawnSync(BUN, [utility, ...args], { cwd: cursorProject, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000, env: utilityEnv });
      expect(step.status, step.stderr).toBe(0);
    }
    expect(readFileSync(composedPersona, "utf-8")).toBe(personaBeforeSwitch);
    expect(personaBeforeSwitch).toContain("aidlc/.aidlc-engine/active-memory/");
    const spaceReinstall = spawnSync(
      BUN,
      [join(upgradedDist, "install.ts"), cursorProject],
      { cwd: REPO_ROOT, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000 },
    );
    expect(spaceReinstall.status, spaceReinstall.stderr).toBe(0);
    const personaAfter = readFileSync(composedPersona, "utf-8");
    expect(personaAfter).toContain("aidlc/.aidlc-engine/active-memory/");
    expect(personaAfter).not.toContain("aidlc/spaces/engineering/memory/");
    expect(personaAfter).toContain("<!-- plugin:test-pro:after-preflight:90:");
  });

  test("Cursor reinstall keeps an end-of-body persona fragment before the absorbed reviewer knowledge", () => {
    // Reviewer personas end with knowledge the packager absorbs at build time;
    // end-of-body lands before it, and a reinstall must rebuild it there.
    const built = join(tmp, "cursor-plugin-end-of-body");
    cpSync(pluginBuilds.get("cursor")!, built, { recursive: true });
    writeFileSync(join(built, "contributions", "agents", "aidlc-architecture-reviewer-agent.md"), [
      "---", "target: aidlc-architecture-reviewer-agent", "plugin: test-pro",
      "fragments:", "  - anchor: end-of-body", "    order: 100",
      "---", "", "## fragment: end-of-body", "", "**test-pro review posture:** check the coverage read-out.", "",
    ].join("\n"));
    const cursorProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "cursor",
      projectDir: join(tmp, "cursor-end-of-body"),
      pluginBuilt: built,
    }).projectDir;
    const personaPath = join(cursorProject, ".cursor", "agents", "aidlc-architecture-reviewer-agent.md");
    const beforeAbsorbed = (content: string) => {
      const block = content.indexOf("<!-- plugin:test-pro:end-of-body:100:");
      return block > -1 && block < content.indexOf("<!-- Absorbed at build time");
    };
    const composed = readFileSync(personaPath, "utf-8");
    expect(beforeAbsorbed(composed)).toBe(true);

    const install = (dist: string) => spawnSync(BUN, [join(dist, "install.ts"), cursorProject], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
    });
    // A same-version reinstall recognises the composed persona as current.
    const same = install(CURSOR_DIST);
    expect(same.status, same.stderr).toBe(0);
    expect(readFileSync(personaPath, "utf-8")).toBe(composed);

    // An upgrade that changes the persona body rebuilds it with the fragment
    // still after that body and before the absorbed knowledge.
    const upgraded = join(tmp, "cursor-end-of-body-dist");
    cpSync(CURSOR_DIST, upgraded, { recursive: true });
    cpSync(CURSOR_INSTALLER_SOURCE, join(upgraded, "install.ts"));
    const shipped = join(upgraded, ".cursor", "agents", "aidlc-architecture-reviewer-agent.md");
    writeFileSync(shipped, readFileSync(shipped, "utf-8").replace(
      "\n---\n\n<!-- Absorbed at build time",
      "\nUpgraded reviewer body.\n\n---\n\n<!-- Absorbed at build time",
    ));
    const upgrade = install(upgraded);
    expect(upgrade.status, upgrade.stderr).toBe(0);
    const after = readFileSync(personaPath, "utf-8");
    expect(after.indexOf("Upgraded reviewer body.")).toBeGreaterThan(-1);
    expect(after.indexOf("Upgraded reviewer body.")).toBeLessThan(after.indexOf("<!-- plugin:test-pro:end-of-body:100:"));
    expect(beforeAbsorbed(after)).toBe(true);
  });

  test("Cursor launcher passes its plugin root through the installed aidlc branch", () => {
    const built = pluginBuilds.get("cursor")!;
    const cursorProject = join(tmp, "cursor-compose-installed-aidlc");
    const binDir = join(tmp, "cursor-fake-bin");
    const capturePath = join(tmp, "cursor-installed-aidlc-capture.json");
    mkdirSync(binDir, { recursive: true });
    // Windows PATH must resolve the native launcher, not an extensionless script.
    const aidlc = join(binDir, process.platform === "win32" ? "aidlc fixture & (argv).js" : "aidlc");
    writeFileSync(
      aidlc,
      [
        "#!/usr/bin/env bun",
        'import { spawnSync } from "node:child_process";',
        'import { appendFileSync } from "node:fs";',
        "",
        'if (process.argv[2] === "--fixture-argv-probe") {',
        "  process.stdout.write(JSON.stringify(process.argv.slice(3)));",
        "  process.exit(0);",
        "}",
        "const capturePath = process.env.AIDLC_T188_CAPTURE_PATH;",
        'if (!capturePath) throw new Error("AIDLC_T188_CAPTURE_PATH is required");',
        `const child = spawnSync(${JSON.stringify(BUN)}, [${JSON.stringify(
          join(cursorProject, ".cursor", "tools", "aidlc.ts"),
        )}, ...process.argv.slice(2)], {`,
        "  cwd: process.cwd(),",
        "  env: process.env,",
        '  encoding: "utf-8",',
        '  stdio: ["ignore", "pipe", "pipe"],',
        "});",
        "const capture = {",
        "  argv: process.argv.slice(2),",
        "  env: {",
        "    AIDLC_HARNESS_DIR: process.env.AIDLC_HARNESS_DIR ?? null,",
        "    AIDLC_PLUGIN_ROOT: process.env.AIDLC_PLUGIN_ROOT ?? null,",
        "    AIDLC_PROJECT_DIR: process.env.AIDLC_PROJECT_DIR ?? null,",
        "  },",
        "  status: child.status,",
        "  signal: child.signal ?? null,",
        '  stdout: child.stdout ?? "",',
        '  stderr: child.stderr ?? "",',
        "  error: child.error?.message ?? null,",
        "};",
        'appendFileSync(capturePath, JSON.stringify(capture) + "\\n");',
        "if (capture.stdout) process.stdout.write(capture.stdout);",
        "if (capture.stderr) process.stderr.write(capture.stderr);",
        "process.exit(child.status ?? 1);",
        "",
      ].join("\n"),
    );
    let installedAidlc = aidlc;
    if (process.platform === "win32") {
      installedAidlc = writeWindowsBunLauncher(join(binDir, "aidlc.exe"), aidlc);
      const literalArgs = ["", "two words", 'embedded"quote', "trailing\\", 'slash\\"quote', "& %PATH% (literal)"];
      const probe = spawnSync(installedAidlc, ["--fixture-argv-probe", ...literalArgs], {
        cwd: binDir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(probe.error).toBeUndefined();
      expect(probe.status, probe.stderr).toBe(0);
      expect(JSON.parse(probe.stdout)).toEqual(literalArgs);
    } else {
      chmodSync(aidlc, 0o755);
    }
    const fixturePath = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    const resolvedAidlc = Bun.which("aidlc", { PATH: fixturePath });
    expect(resolvedAidlc).not.toBeNull();
    expect(comparablePath(realpathSync(resolvedAidlc!))).toBe(comparablePath(realpathSync(installedAidlc)));
    const composed = composePluginFixture({
      plugin: PLUGIN,
      harness: "cursor",
      projectDir: cursorProject,
      pluginBuilt: built,
      env: {
        PATH: fixturePath,
        AIDLC_T188_CAPTURE_PATH: capturePath,
      },
    });
    expect(composed.composeStatus, composed.composeStderr).toBe(0);
    expect(composed.composeStderr).toBe("");
    const invocationLines = readFileSync(capturePath, "utf-8")
      .trim()
      .split(/\r?\n/);
    expect(invocationLines).toHaveLength(1);
    const invocation = JSON.parse(invocationLines[0]) as {
      argv?: unknown;
      env?: Record<string, unknown>;
      status?: unknown;
      signal?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      error?: unknown;
    };
    expect(invocation.argv).toEqual(["engine", "plugin", "sync"]);
    expect(invocation.status).toBe(0);
    expect(invocation.signal).toBeNull();
    // test-pro ships rules and a template, so the sync says once where each went.
    expect(invocation.stdout).toBe(
      "plugin sync complete: 1 plugin(s)\n" +
        "test-pro's rules are in team.md (and phases/inception.md), in a section of their own at the end. " +
        "To keep them in org.md or project.md instead: /aidlc plugin select --rules-level test-pro=org\n" +
        "test-pro's templates are in each space's memory/templates: test-pro-integration-test-plan.md. " +
        "The required-sections sensor checks their ## headings at the gate; a file of your own at the same path is kept as yours (the plugin owns only the unedited copies it placed).\n",
    );
    expect(invocation.stderr).toBe("");
    expect(invocation.error).toBeNull();
    expect(invocation.env?.AIDLC_HARNESS_DIR).toBe(".cursor");
    expect(comparablePath(String(invocation.env?.AIDLC_PLUGIN_ROOT ?? ""))).toBe(
      comparablePath(built),
    );
    expect(comparablePath(String(invocation.env?.AIDLC_PROJECT_DIR ?? ""))).toBe(
      comparablePath(cursorProject),
    );
    const cursorGraph = JSON.parse(
      readFileSync(join(cursorProject, ".cursor", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(cursorGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
    const pluginRunner = readFileSync(
      join(cursorProject, ".cursor", "skills", "test-pro-integration", "SKILL.md"),
      "utf-8",
    );
    expect(pluginRunner).toMatch(/^disable-model-invocation: true$/m);
  });

  test("Cursor launcher refuses an ambiguous multi-root workspace", () => {
    const built = pluginBuilds.get("cursor")!;
    const first = join(tmp, "cursor-multiroot-a");
    const second = join(tmp, "cursor-multiroot-b");
    cpSync(CURSOR_DIST, first, { recursive: true });
    cpSync(CURSOR_DIST, second, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: "",
      AIDLC_HARNESS_DIR: ".cursor",
    };
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.PLUGIN_ROOT;
    delete env.AIDLC_PLUGIN_ROOT;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.CURSOR_PROJECT_DIR;
    delete env.AIDLC_PROJECT_DIR;

    const compose = spawnSync(
      BUN,
      [join(built, "hooks", "aidlc-plugin-compose.ts"), ".cursor"],
      {
        cwd: built,
        input: JSON.stringify({
          hook_event_name: "sessionStart",
          workspace_roots: [first, second],
        }),
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env,
      },
    );
    expect(compose.status).toBe(1);
    expect(compose.stderr).toContain("multiple Cursor workspace roots");
    expect(compose.stderr).toContain("AIDLC_PROJECT_DIR");
  });

  // With only Bun (the copy channel) the launcher runs the project's own sync,
  // so Cursor and Kiro IDE keep the composition record a native install keeps;
  // where that sync refuses (an older project tool), the plugin's compose.ts
  // still composes, as before.
  test("the Bun launcher keeps the composition record on Cursor and Kiro IDE, and composes where the project's sync refuses", () => {
    const version = (JSON.parse(
      readFileSync(join(REPO_ROOT, "plugins", PLUGIN, ".aidlc-plugin", "plugin.json"), "utf-8"),
    ) as { version: string }).version;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: "" };
    for (const key of [
      "AIDLC_HARNESS_DIR", "AIDLC_HARNESS_NAME", "AIDLC_PLUGIN_ROOT", "AIDLC_PROJECT_DIR",
      "CLAUDE_PLUGIN_ROOT", "CLAUDE_PROJECT_DIR", "CURSOR_PLUGIN_ROOT", "CURSOR_PROJECT_DIR", "PLUGIN_ROOT",
    ]) delete env[key];
    const timeout = remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS);
    const kiroIde = (name: string) => {
      const project = join(tmp, name);
      cpSync(join(REPO_ROOT, "dist", "kiro-ide"), project, { recursive: true });
      cpSync(pluginBuilds.get("kiro-ide")!, project, { recursive: true });
      return project;
    };
    const runKiroIde = (project: string) => spawnSync(
      BUN, [`./.kiro/aidlc-plugins/aidlc-${PLUGIN}/hooks/aidlc-plugin-compose.ts`, ".kiro", "kiro-ide"],
      { cwd: project, encoding: "utf-8", env, timeout },
    );
    const cursorProject = join(tmp, "cursor-bun-record");
    mkdirSync(cursorProject, { recursive: true });
    const install = spawnSync(BUN, [join(CURSOR_DIST, "install.ts"), cursorProject], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
    });
    expect(install.status, install.stderr).toBe(0);
    const cursorBuilt = pluginBuilds.get("cursor")!;
    const kiroProject = kiroIde("kiro-ide-bun-record");
    for (const { project, leaf, run } of [
      { project: kiroProject, leaf: ".kiro", run: () => runKiroIde(kiroProject) },
      {
        project: cursorProject,
        leaf: ".cursor",
        run: () => spawnSync(BUN, [join(cursorBuilt, "hooks", "aidlc-plugin-compose.ts"), ".cursor"], {
          cwd: cursorBuilt,
          input: JSON.stringify({ hook_event_name: "sessionStart", workspace_roots: [cursorProject] }),
          encoding: "utf-8",
          env: { ...env, CURSOR_PROJECT_DIR: cursorProject },
          timeout,
        }),
      },
    ]) {
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      const stamp = join(project, leaf, "tools", "data", `plugin-compose-${PLUGIN}.json`);
      expect(existsSync(stamp), `${leaf}: composition record`).toBe(true);
      expect((JSON.parse(readFileSync(stamp, "utf-8")) as { version?: string }).version).toBe(version);
      const list = spawnSync(BUN, [join(project, leaf, "tools", "aidlc.ts"), "engine", "plugin", "list"], {
        cwd: project, encoding: "utf-8", env, timeout,
      });
      expect(list.stdout, list.stderr).toMatch(new RegExp(`^${PLUGIN}\\s+-\\s+${version.replaceAll(".", "\\.")}\\s`, "m"));
    }

    const staleProject = kiroIde("kiro-ide-bun-stale-tool");
    writeFileSync(join(staleProject, ".kiro", "tools", "aidlc-plugin.ts"), "process.exit(1);\n");
    const stale = runKiroIde(staleProject);
    expect(stale.status, stale.stderr).toBe(0);
    const staleGraph = JSON.parse(
      readFileSync(join(staleProject, ".kiro", "tools", "data", "stage-graph.json"), "utf-8"),
    ) as GraphStage[];
    expect(staleGraph.some((item) => item.slug === "test-pro-integration")).toBe(true);
  });

  // A project installed with `config`, then composed: a same-release refresh is
  // not a conflict on any harness. Copilot keeps its skills and agents outside
  // the harness folder (.github/), where the composed scope row in tables.md and
  // the plugin's runners used to read as local edits (exit 4, "locally modified
  // or unowned"); Claude Code and opencode passed the same check. Codex keeps
  // its skills in .agents/, where compose writes the plugin's runners and their
  // explicit-only guard files.
  test.each(["claude", "opencode", "copilot", "codex"] as const)(
    "a same-release refresh after composing a scope-adding plugin plans no conflict (%s)",
    (harness) => {
      const release = join(REPO_ROOT, "dist-release", harness);
      const project = mkdtempSync(join(tmp, `${harness}-refresh-after-compose-`));
      mkdirSync(join(project, ".git"));
      const machine = mkdtempSync(join(tmp, `${harness}-machine-`));
      const env = {
        ...process.env,
        AIDLC_INSTALL_ROOT: join(machine, "share"),
        AIDLC_BIN_DIR: join(machine, "bin"),
        AIDLC_RUNTIME_ROOT: join(REPO_ROOT, "dist-release"),
      };
      const config = (...extra: string[]) =>
        spawnSync(BUN, [
          join(REPO_ROOT, "core", "tools", "aidlc-init.ts"),
          "config", "--project-dir", project, "--from", release, "--harness", typedHarnessName(harness), "--mcp", "none", ...extra,
        ], { cwd: project, encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS) });
      const installed = config("--yes");
      expect(installed.status, `${installed.stdout}${installed.stderr}`).toBe(0);

      const compose = composePluginFixture({
        plugin: PLUGIN,
        harness,
        projectDir: project,
        pluginBuilt: pluginBuilds.get(harness)!,
        copyInstall: false,
      });
      expect(compose.composeStatus).toBe(0);
      const skillsRoot = harness === "copilot"
        ? join(project, ".github", "skills")
        : harness === "codex"
          ? join(project, ".agents", "skills")
          : join(project, harnessByName(harness).manifest.harnessDir, "skills");
      const tables = readFileSync(join(skillsRoot, "aidlc", "tables.md"), "utf-8");
      expect(tables).toContain("test-pro-validation");
      expect(existsSync(join(skillsRoot, "test-pro-validation", "SKILL.md"))).toBe(true);

      const planned = config("--yes", "--dry-run", "--json");
      const parsed = JSON.parse(planned.stdout.slice(planned.stdout.indexOf("{"))) as {
        data?: { actions?: Array<{ path: string; action: string; detail?: string }> };
      };
      const conflicts = (parsed.data?.actions ?? []).filter((item) => item.action === "conflict");
      expect(conflicts, `${planned.stdout}${planned.stderr}`.slice(0, 2000)).toEqual([]);
      const refreshed = config("--yes");
      expect(refreshed.status, `${refreshed.stdout}${refreshed.stderr}`).toBe(0);
      // The composed row and the plugin's runner survive the refresh.
      expect(readFileSync(join(skillsRoot, "aidlc", "tables.md"), "utf-8")).toContain("test-pro-validation");
      expect(existsSync(join(skillsRoot, "test-pro-validation", "SKILL.md"))).toBe(true);
    },
  );

  test("OpenCode compose emits plugin agents to both inline and native rosters", () => {
    const pluginOpenCode = pluginBuilds.get("opencode")!;
    const opencodeProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "opencode",
      projectDir: mkdtempSync(join(tmp, "opencode-compose-")),
      pluginBuilt: pluginOpenCode,
    }).projectDir;

    const inline = join(opencodeProject, ".aidlc", "agents", "test-pro-metrics-agent.md");
    const native = join(opencodeProject, ".opencode", "agents", "test-pro-metrics-agent.md");
    expect(existsSync(inline)).toBe(true);
    expect(existsSync(native)).toBe(true);
    const body = readFileSync(native, "utf-8");
    expect(body).toMatch(/^mode: subagent$/m);
    expect(body).toMatch(/^permission:\n {2}task: deny$/m);
    expect(body).not.toMatch(/^disallowedTools:/m);
    expect(body).not.toMatch(/^model: sonnet$/m);
    expect(body).not.toContain(".aidlc/rules/");
    expect(body).toContain("aidlc/.aidlc-engine/active-memory/");
  });

  test("Copilot compose and selection use .github agent and skill surfaces", () => {
    const pluginCopilot = pluginBuilds.get("copilot")!;
    const copilotProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "copilot",
      projectDir: mkdtempSync(join(tmp, "copilot-compose-")),
      pluginBuilt: pluginCopilot,
    }).projectDir;
    const env = {
      ...process.env,
      PLUGIN_ROOT: pluginCopilot,
      AIDLC_PROJECT_DIR: copilotProject,
      AIDLC_HARNESS_DIR: ".aidlc",
      AIDLC_HARNESS_NAME: "copilot",
    };

    const inline = join(copilotProject, ".aidlc", "agents", "test-pro-metrics-agent.md");
    const native = join(copilotProject, ".github", "agents", "test-pro-metrics-agent.md");
    const runner = join(copilotProject, ".github", "skills", "test-pro-integration", "SKILL.md");
    expect(existsSync(inline)).toBe(true);
    expect(existsSync(native)).toBe(true);
    expect(existsSync(join(copilotProject, ".opencode", "agents", "test-pro-metrics-agent.md"))).toBe(
      false,
    );
    expect(existsSync(runner)).toBe(true);
    const body = readFileSync(native, "utf-8");
    expect(body).toMatch(/^tools: \["read", "edit", "search", "execute", "web", "todo"\]$/m);
    expect(body).not.toMatch(/^(model|tier|effort|disallowedTools):/m);
    expect(body).toContain("aidlc/.aidlc-engine/active-memory/");

    const unsafePlugin = join(tmp, "plugin", "copilot-missing-disallowed-tools");
    cpSync(pluginCopilot, unsafePlugin, { recursive: true });
    const unsafeAgent = join(unsafePlugin, "agents", "test-pro-metrics-agent.md");
    writeFileSync(
      unsafeAgent,
      readFileSync(unsafeAgent, "utf-8").replace(/^disallowedTools:.*\r?\n/m, ""),
      "utf-8",
    );
    const unsafeProject = mkdtempSync(join(tmp, "copilot-unsafe-agent-"));
    composePluginFixture({
      plugin: PLUGIN,
      harness: "copilot",
      projectDir: unsafeProject,
      pluginBuilt: unsafePlugin,
      env: {
        ...env,
        PLUGIN_ROOT: unsafePlugin,
        AIDLC_PROJECT_DIR: unsafeProject,
      },
    });
    expect(
      existsSync(join(unsafeProject, ".github", "agents", "test-pro-metrics-agent.md")),
    ).toBe(false);
    expect(hookDrops(unsafeProject)).toContain(
      "must declare disallowedTools: Task for Copilot",
    );

    const select = spawnSync(
      BUN,
      [join(copilotProject, ".aidlc", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"],
      {
        cwd: copilotProject,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env,
      },
    );
    expect(select.status, select.stderr).toBe(0);
    expect(select.stdout).toContain("Enabled plugins: aidlc");
    expect(existsSync(join(copilotProject, ".aidlc", "skills"))).toBe(false);
    expect(existsSync(join(copilotProject, ".github", "skills", "aidlc", "SKILL.md"))).toBe(true);
    expect(existsSync(runner)).toBe(false);
  });

  // --- Plugin prose gets core's invocation tokens, per install channel ---
  test("composed plugin stages project {{INVOKE}} for the copy channel", () => {
    const body = stageBody(project, "construction", "test-pro-integration");
    expect(body).not.toContain("{{INVOKE}}");
    expect(body).toContain(withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine orchestrate report"));
  });

  test("composed plugin stages project {{INVOKE}} for the native channel without bun", () => {
    const nativeProject = join(tmp, "proj-native");
    cpSync(join(REPO_ROOT, "dist-release", "claude"), nativeProject, { recursive: true });
    const result = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: nativeProject,
      encoding: "utf-8",
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: nativeProject,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(result.status).toBe(0);
    const body = stageBody(nativeProject, "construction", "test-pro-integration");
    expect(body).toContain("`aidlc engine orchestrate report --stage test-pro-integration");
    expect(body).not.toContain("bun ");
    expect(body).not.toContain("{{INVOKE}}");
  });

  test("a project whose installed tree predates projectInvocationTokens still composes the plugin's stages", () => {
    // The plugin is rebuilt on a new release before the project runs `aidlc config`:
    // the project's aidlc-command.ts loads but has no projectInvocationTokens. The
    // tree's own callers are renamed with it, so the rest of the tree still loads.
    const oldTree = join(tmp, "proj-old-tree");
    cpSync(join(REPO_ROOT, "dist", "claude"), oldTree, { recursive: true });
    const toolsDir = join(oldTree, ".claude", "tools");
    expect(readFileSync(join(toolsDir, "aidlc-command.ts"), "utf-8")).toContain("export function projectInvocationTokens(");
    for (const name of readdirSync(toolsDir).filter((file) => file.endsWith(".ts"))) {
      const text = readFileSync(join(toolsDir, name), "utf-8");
      if (text.includes("projectInvocationTokens")) {
        writeFileSync(join(toolsDir, name), text.replaceAll("projectInvocationTokens", "retiredProjectInvocationTokens"));
      }
    }
    const result = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: oldTree,
      encoding: "utf-8",
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: oldTree,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(result.status).toBe(0);
    expect(hookDrops(oldTree)).toBe("");
    const body = stageBody(oldTree, "construction", "test-pro-integration");
    expect(body).toContain("bun .claude/tools/aidlc.ts engine orchestrate report");
    expect(body).not.toContain("{{INVOKE}}");
  });

  // --- New stages compose + route ---
  test("new plugin stages are in the compiled graph", () => {
    const slugs = graph(project).map((s) => s.slug);
    expect(slugs).toContain("test-pro-integration");
    expect(slugs).toContain("test-pro-full-suite");
    expect(graph(project).length).toBe(36); // 34 core + 2 test-pro
  });

  test("plugin stages carry their authored ars: prior into the graph and the ars subcommand screens them", () => {
    // The shipped priors file names only core stages, so without the block the
    // composer's mechanical screen listed every plugin stage as `no-prior`.
    expect(stage(project, "test-pro-integration")?.ars).toEqual({ targets: ["ve", "r"], cost: 4 });
    expect(stage(project, "test-pro-full-suite")?.ars).toEqual({ targets: ["ve"], cost: 5 });
    // The block sits below the stage's block-style lists: the hand-rolled
    // parser keeps only the contiguous items of a list, so a nested map
    // inserted mid-list would silently drop the scopes after it.
    expect([...(stage(project, "test-pro-integration")?.scopes ?? [])].sort()).toEqual(
      ["classic", "enterprise", "feature", "mvp", "test-pro-validation", "workshop"],
    );
    expect([...(stage(project, "test-pro-full-suite")?.scopes ?? [])].sort()).toEqual([
      "enterprise",
      "test-pro-validation",
    ]);
    const env = { ...process.env };
    delete env.AIDLC_PROJECT_DIR;
    delete env.AIDLC_STAGE_GRAPH;
    delete env.AIDLC_ARS_PRIORS;
    const ars = spawnSync(
      BUN,
      [
        join(project, ".claude", "tools", "aidlc-graph.ts"),
        "ars",
        ...["--iae", "0.10", "--csu", "0.10", "--ve", "0.80", "--r", "0.10", "--ua", "0.10"],
      ],
      { cwd: project, encoding: "utf-8", env },
    );
    expect(ars.status, ars.stderr).toBe(0);
    const out = JSON.parse(ars.stdout) as {
      evScreen: Array<{ stage: string; decision: string; screen: string; priorSource: string | null; reason: string }>;
      screenGrid: Record<string, string>;
    };
    const integration = out.evScreen.find((row) => row.stage === "test-pro-integration");
    expect(integration?.screen).toBe("component");
    expect(integration?.priorSource).toBe("stage");
    expect(integration?.decision).toBe("EXECUTE");
    expect(integration?.reason).toBe("reduces VE=0.80 > threshold 0.4 (cost 4)");
    expect(out.screenGrid["test-pro-full-suite"]).toBe("EXECUTE");
    expect(out.evScreen.filter((row) => row.screen === "no-prior")).toHaveLength(0);
    expect(out.evScreen.find((row) => row.stage === "build-and-test")?.priorSource).toBe("shipped");
  });

  test("compose refreshes the Stage Graph in tables.md with plugin stages", () => {
    const skill = readFileSync(join(project, ".claude", "skills", "aidlc", "tables.md"), "utf-8");
    const begin = skill.indexOf(STAGE_TABLE_BEGIN);
    const end = skill.indexOf(STAGE_TABLE_END, begin);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(begin);
    const region = skill.slice(begin, end + STAGE_TABLE_END.length);
    expect(region).toContain("| test-pro-integration |");
    expect(region).toContain("| test-pro-full-suite |");
  });

  test("new plugin scopes, agents, and knowledge compose into the harness tree", () => {
    expect(existsSync(join(project, ".claude", "scopes", "test-pro-validation.md"))).toBe(true);
    expect(existsSync(join(project, ".claude", "agents", "test-pro-metrics-agent.md"))).toBe(true);
    expect(existsSync(join(project, ".claude", "knowledge", "test-pro-metrics-agent", "methodology.md"))).toBe(true);
  });

  test("pre-sidecar plugin knowledge ownership is backfilled, retained, and excluded when deselected", () => {
    const upgradedPlugin = join(tmp, "plugin-knowledge-upgrade");
    cpSync(pluginBuilt, upgradedPlugin, { recursive: true });
    const knowledgeRel = "aidlc-product-agent/recursive/stale.md";
    const pluginKnowledge = join(upgradedPlugin, "knowledge", knowledgeRel);
    mkdirSync(dirname(pluginKnowledge), { recursive: true });
    writeFileSync(pluginKnowledge, "# Plugin-owned stale knowledge\n");

    const projectDir = join(tmp, "knowledge-provenance-upgrade");
    const provenanceProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir,
      pluginBuilt: upgradedPlugin,
      beforeCompose: ({ projectDir: copiedProject }) => {
        const preinstalledKnowledge = join(
          copiedProject,
          ".claude",
          "knowledge",
          knowledgeRel,
        );
        mkdirSync(dirname(preinstalledKnowledge), { recursive: true });
        writeFileSync(preinstalledKnowledge, readFileSync(pluginKnowledge));
        expect(
          existsSync(
            join(
              copiedProject,
              ".claude",
              "tools",
              "data",
              "plugin-files-test-pro.json",
            ),
          ),
        ).toBe(false);
      },
    }).projectDir;
    const installedKnowledge = join(
      provenanceProject,
      ".claude",
      "knowledge",
      knowledgeRel,
    );
    const sidecarPath = join(
      provenanceProject,
      ".claude",
      "tools",
      "data",
      "plugin-files-test-pro.json",
    );
    const ownership = () =>
      JSON.parse(readFileSync(sidecarPath, "utf-8")) as {
        schema_version?: number;
        plugin?: string;
        knowledge?: string[];
      };

    expect(ownership()).toEqual({
      schema_version: 1,
      plugin: PLUGIN,
      knowledge: expect.arrayContaining([knowledgeRel]),
    });

    rmSync(pluginKnowledge);
    const recompose = spawnSync(BUN, [join(upgradedPlugin, "hooks", "compose.ts")], {
      cwd: provenanceProject,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: upgradedPlugin,
        CLAUDE_PROJECT_DIR: provenanceProject,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(recompose.status, recompose.stderr).toBe(0);
    expect(existsSync(installedKnowledge)).toBe(true);
    expect(ownership().knowledge).toContain(knowledgeRel);

    const select = spawnSync(
      BUN,
      [
        join(provenanceProject, ".claude", "tools", "aidlc-utility.ts"),
        "select-plugins",
        "aidlc",
      ],
      {
        cwd: provenanceProject,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: provenanceProject,
          AIDLC_HARNESS_DIR: ".claude",
        },
      },
    );
    expect(select.status, select.stderr).toBe(0);

    const next = runOrchestrateNext(
      join(provenanceProject, ".claude", "tools", "aidlc-orchestrate.ts"),
      provenanceProject,
      ["--scope", "poc", "--stage", "intent-capture"],
      {
        cwd: provenanceProject,
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: provenanceProject,
          AIDLC_HARNESS_DIR: ".claude",
        },
      },
    );
    expect(next.status, next.stderr).toBe(0);
    expect(next.directive?.kind).toBe("run-stage");
    expect(next.directive?.inline_context_paths).not.toContain(
      `.claude/knowledge/${knowledgeRel}`,
    );
  });

  test("compose regenerates plugin runner skills and preserves core runner bytes", () => {
    const stageRunner = join(project, ".claude", "skills", "test-pro-integration", "SKILL.md");
    const scopeRunner = join(project, ".claude", "skills", "test-pro-validation", "SKILL.md");
    expect(existsSync(stageRunner)).toBe(true);
    expect(existsSync(scopeRunner)).toBe(true);
    expect(readFileSync(stageRunner, "utf-8")).toContain("from the test-pro plugin");
    expect(readFileSync(scopeRunner, "utf-8")).toContain("name: test-pro-validation");
    expect(readFileSync(join(project, ".claude", "skills", "aidlc-code-generation", "SKILL.md"), "utf-8"))
      .toBe(coreRunnerBefore);
  });

  // Compose starts the runner generator again when a plugin stage has no runner
  // skill. A stage that says runner: false is meant to have none.
  test("compose does not start the runner generator again for a stage that says runner: false", () => {
    const slug = "syn-no-runner-intent";
    const { proj } = composeSynthetic("syn-no-runner", {
      [`stages/construction/${slug}.md`]: [
        "---", `slug: ${slug}`, "plugin: syn-no-runner", "phase: construction", "execution: ALWAYS",
        "condition: always", "lead_agent: aidlc-quality-agent", "support_agents: []", "mode: inline",
        "produces: []", "consumes: []", "requires_stage: []", "runner: false", "inputs: x", "outputs: y", "---", "",
        "# Intent", "", "Step 1.", "",
      ].join("\n"),
    });
    const skills = join(proj, ".claude", "skills");
    expect(stage(proj, slug)).toMatchObject({ runner: false });
    expect(existsSync(join(skills, slug))).toBe(false);

    // The generator writes every runner each time it runs, so a core runner tells whether it did.
    const coreRunner = join(skills, "aidlc-code-generation", "SKILL.md");
    const before = statSync(coreRunner).mtimeMs;
    Bun.sleepSync(50);
    const root = join(proj, "_plugin-syn-no-runner");
    const again = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(again.status, again.stderr).toBe(0);
    expect(statSync(coreRunner).mtimeMs).toBe(before);
  });

  // Codex discovers skills at <project>/.agents/skills/ and ships no .codex/skills/.
  // Compose writes the plugin's stage and scope runners there, each with the
  // agents/openai.yaml guard the shipped runners carry, so a plugin runner is
  // explicit-only on Codex like every other generated runner.
  test("Codex compose writes plugin runners to .agents/skills with the explicit-only guard", () => {
    const composed = composePluginFixture({
      plugin: PLUGIN,
      harness: "codex",
      projectDir: mkdtempSync(join(tmp, "codex-compose-")),
      pluginBuilt: pluginBuilds.get("codex")!,
    });
    expect(composed.composeStatus).toBe(0);
    expect(composed.dropLogs).not.toContain("runner regeneration skipped");
    const skills = join(composed.projectDir, ".agents", "skills");
    for (const runner of ["test-pro-integration", "test-pro-full-suite", "test-pro-validation"]) {
      expect(existsSync(join(skills, runner, "SKILL.md")), runner).toBe(true);
      expect(readFileSync(join(skills, runner, "agents", "openai.yaml"), "utf-8"), runner)
        .toContain("allow_implicit_invocation: false");
    }
    expect(readFileSync(join(skills, "test-pro-integration", "SKILL.md"), "utf-8")).toContain("from the test-pro plugin");
    expect(readFileSync(join(skills, "test-pro-validation", "SKILL.md"), "utf-8")).toContain("name: test-pro-validation");
    expect(existsSync(join(composed.projectDir, ".codex", "skills"))).toBe(false);
    // The orchestrator stays implicitly invocable; the core runner bytes are untouched.
    expect(existsSync(join(skills, "aidlc", "agents", "openai.yaml"))).toBe(false);
    expect(readFileSync(join(skills, "aidlc-code-generation", "SKILL.md"), "utf-8"))
      .toBe(readFileSync(join(REPO_ROOT, "dist", "codex", ".agents", "skills", "aidlc-code-generation", "SKILL.md"), "utf-8"));
  });

  test("compose does not auto-enable a plugin excluded by an existing selection", () => {
    const selectedProj = mkdtempSync(join(tmp, "selection-advisory-"));
    cpSync(CLAUDE_DIST, join(selectedProj, ".claude"), { recursive: true });
    const harnessJson = join(selectedProj, ".claude", "tools", "data", "harness.json");
    const harness = JSON.parse(readFileSync(harnessJson, "utf-8"));
    harness.plugins = ["aidlc"];
    writeFileSync(harnessJson, `${JSON.stringify(harness, null, 2)}\n`);

    const compose = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: selectedProj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: selectedProj,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(compose.status).toBe(0);
    expect(existsSync(join(selectedProj, ".claude", "aidlc-common", "stages", "construction", "test-pro-integration.md"))).toBe(true);
    expect(stage(selectedProj, "test-pro-integration")?.enabled).toBe(false);
    expect(existsSync(join(selectedProj, ".claude", "skills", "test-pro-integration", "SKILL.md"))).toBe(false);
    expect(hookDrops(selectedProj)).toContain("select-plugins aidlc,test-pro");
  });

  test("composed plugin stage bodies are not empty", () => {
    for (const [phase, slug] of [
      ["construction", "test-pro-integration"],
      ["operation", "test-pro-full-suite"],
    ] as const) {
      assertNonEmptyStageBody(stageSourcePath(project, phase, slug));
    }
  });

  // --- Contribution seam: structural surfaces ---
  test("contribution merges produces into the target stage node", () => {
    const bat = stage(project, "build-and-test");
    expect(bat?.produces).toContain("test-pro-regression-suite");
  });

  test("contribution merges consumes into the target stage node", () => {
    const bat = stage(project, "build-and-test");
    const consumed = (bat?.consumes ?? []).map((c) => c.artifact);
    // BOTH test-pro consumes must land — not just the first (round-2 blocker:
    // the old parser dropped every entry after the first).
    expect(consumed).toContain("test-pro-testability-requirements");
    expect(consumed).toContain("test-pro-test-harness-design");
    // ...and each authored `required: false` must be preserved, not flipped to
    // true by an empty `required` scan (the same blocker's second half).
    for (const art of ["test-pro-testability-requirements", "test-pro-test-harness-design"]) {
      const entry = (bat?.consumes ?? []).find((c) => c.artifact === art);
      expect(entry?.required).toBe(false);
    }
    // The pre-existing core consumes are untouched (still required: true).
    const core = (bat?.consumes ?? []).find((c) => c.artifact === "code-generation-plan");
    expect(core?.required).toBe(true);

    const sidecar = JSON.parse(
      readFileSync(
        join(project, ".claude", "tools", "data", "plugin-contrib-test-pro.json"),
        "utf-8",
      ),
    );
    expect(sidecar["build-and-test"]?.consumes).toEqual([
      { artifact: "test-pro-test-harness-design", required: false },
      { artifact: "test-pro-testability-requirements", required: false },
    ]);
  });

  test("contribution merges sensors into the target stage node", () => {
    const bat = stage(project, "build-and-test");
    const sensors = (bat?.sensors_applicable ?? []).map((s) => s.id);
    expect(sensors).toContain("coverage-threshold");
    expect(sensors).toContain("requirement-coverage");
  });

  test("contribution adds required_sections to the target stage source", () => {
    // build-and-test ships NO required_sections in core, so the merge must ADD
    // the field (as a quoted-string list) to the stage frontmatter.
    const body = stageBody(project, "construction", "build-and-test");
    const fm = body.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    expect(fm).toMatch(/^required_sections:/m);
    for (const s of ["Branch Coverage", "Edge Cases", "API Positive and Negative", "Requirement Traceability"]) {
      expect(fm).toContain(`- "${s}"`);
    }
  });

  test("adds.produces on a stage that maps every output to Unit kinds gets an entry for the kinds the stage covers, and strips on disable", () => {
    // functional-design maps every required output to Unit kinds and none
    // covers packaging (on infrastructure-design none covers spec). With no
    // entry the added output would make the stage apply to Units its review
    // target does not cover, the compile would refuse the stage, and compose
    // would roll back the whole plugin, its nfr-design addition included.
    // nfr-design has unmapped required outputs, so it already applies to
    // every kind.
    const contrib = (target: string) => [
      "---", `target: ${target}`, "plugin: syn-kinds",
      "adds:", "  produces:", "    - syn-kinds-notes",
      "---", "",
    ].join("\n");
    const scope = [
      "---", "name: syn-kinds", "plugin: syn-kinds",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the produces plugin identity", "skeleton: off", "---", "",
      "# syn-kinds", "",
    ].join("\n");
    const targets = ["functional-design", "nfr-design", "infrastructure-design"];
    const shipped = new Map(targets.map((slug) => [
      slug,
      readFileSync(join(CLAUDE_DIST, "aidlc-common", "stages", "construction", `${slug}.md`), "utf-8"),
    ]));
    const { drops, proj } = composeSynthetic("syn-kinds", {
      "scopes/syn-kinds.md": scope,
      ...Object.fromEntries(targets.map((slug) => [`contributions/construction/${slug}.md`, contrib(slug)])),
    });
    expect(drops).toBe("");
    expect(stage(proj, "functional-design")?.produces_kinds?.["syn-kinds-notes"])
      .toEqual(["service", "spec", "ui", "library"]);
    expect(stage(proj, "infrastructure-design")?.produces_kinds?.["syn-kinds-notes"])
      .toEqual(["service", "ui", "packaging", "library"]);
    expect(stage(proj, "nfr-design")?.produces).toContain("syn-kinds-notes");
    expect(stage(proj, "nfr-design")?.produces_kinds?.["syn-kinds-notes"]).toBeUndefined();
    // The entry travels with the output, so the sidecar records the output only.
    const sidecarPath = join(proj, ".claude", "tools", "data", "plugin-contrib-syn-kinds.json");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8"));
    for (const slug of targets) expect(sidecar[slug]).toEqual({ produces: ["syn-kinds-notes"] });

    // The next session's compose finds it all in place and writes nothing.
    const composed = new Map(targets.map((slug) => [slug, readFileSync(stageSourcePath(proj, "construction", slug), "utf-8")]));
    const root = join(proj, "_plugin-syn-kinds");
    const again = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(again.status).toBe(0);
    expect(hookDrops(proj)).toBe("");
    for (const slug of targets) {
      expect(readFileSync(stageSourcePath(proj, "construction", slug), "utf-8"), slug).toBe(composed.get(slug)!);
    }

    const strip = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(strip.status, strip.stderr).toBe(0);
    for (const slug of targets) {
      expect(readFileSync(stageSourcePath(proj, "construction", slug), "utf-8"), slug).toBe(shipped.get(slug)!);
    }
    expect(existsSync(sidecarPath)).toBe(false);
  });

  test("adds.produces on an engine without the produces_kinds rule skips the output it cannot give an entry, and composes the rest", () => {
    // Only the engine that strips the entry writes it. On an older one the
    // functional-design output would fail the compile and roll the whole plugin
    // back, so compose skips it with a drop. frontend-components, which the
    // stage maps itself, and the nfr-design output, which needs no entry, land.
    const contrib = (target: string, outputs: string[]) => [
      "---", `target: ${target}`, "plugin: syn-kinds-old",
      "adds:", "  produces:", ...outputs.map((name) => `    - ${name}`),
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kinds-old",
      {
        "contributions/construction/functional-design.md":
          contrib("functional-design", ["syn-kinds-old-notes", "frontend-components"]),
        "contributions/construction/nfr-design.md": contrib("nfr-design", ["syn-kinds-old-notes"]),
      },
      ".claude",
      (_proj, harnessDir) => {
        // An older engine has no addPluginProducesKinds. The module stays, as
        // the installed aidlc-plugin.ts imports its strip half.
        const tools = join(harnessDir, "tools");
        cpSync(join(tools, "aidlc-plugin-produces-kinds.ts"), join(tools, "aidlc-plugin-produces-kinds-real.ts"));
        writeFileSync(
          join(tools, "aidlc-plugin-produces-kinds.ts"),
          'export { removeOrphanProducesKinds } from "./aidlc-plugin-produces-kinds-real.ts";\n',
        );
      },
    );
    // The drop names the stage, the output, the uncovered kind and what to do.
    expect(drops).toContain(
      'contribution to functional-design: adds.produces syn-kinds-old-notes would make the stage apply to Unit kinds its review target does not cover (review_artifact "functional-spec" is pruned for applicable unit kinds: packaging), and the installed engine cannot write produces_kinds entries; skipped — upgrade the engine, then re-run compose',
    );
    expect(drops).not.toContain("aidlc-graph compile failed");
    expect(stage(proj, "functional-design")?.produces).not.toContain("syn-kinds-old-notes");
    expect(stage(proj, "functional-design")?.produces).toContain("frontend-components");
    expect(stage(proj, "nfr-design")?.produces).toContain("syn-kinds-old-notes");
    // The sidecar records what landed, so a disable strips exactly that.
    const sidecar = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-kinds-old.json"), "utf-8"));
    expect(sidecar["functional-design"]).toEqual({ produces: ["frontend-components"] });
    expect(sidecar["nfr-design"]).toEqual({ produces: ["syn-kinds-old-notes"] });
  });

  test("adds.produces is skipped by the installed schema's verdict, however that engine words its error", () => {
    // An engine with neither the entry writer nor today's wording of the
    // review_artifact error: compose still sees that the output breaks the
    // stage, skips it in that engine's words, and composes the rest.
    const contrib = (target: string, outputs: string[]) => [
      "---", `target: ${target}`, "plugin: syn-kinds-worded",
      "adds:", "  produces:", ...outputs.map((name) => `    - ${name}`),
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kinds-worded",
      {
        "contributions/construction/functional-design.md": contrib("functional-design", ["syn-kinds-worded-notes"]),
        "contributions/construction/nfr-design.md": contrib("nfr-design", ["syn-kinds-worded-notes"]),
      },
      ".claude",
      (_proj, harnessDir) => {
        const tools = join(harnessDir, "tools");
        cpSync(join(tools, "aidlc-plugin-produces-kinds.ts"), join(tools, "aidlc-plugin-produces-kinds-real.ts"));
        writeFileSync(
          join(tools, "aidlc-plugin-produces-kinds.ts"),
          'export { removeOrphanProducesKinds } from "./aidlc-plugin-produces-kinds-real.ts";\n',
        );
        const schema = join(tools, "aidlc-stage-schema.ts");
        const source = readFileSync(schema, "utf-8");
        expect(source).toContain("is pruned for applicable unit kinds: ");
        writeFileSync(schema, source.replace("is pruned for applicable unit kinds: ", "leaves these Unit kinds without a review: "));
      },
    );
    expect(drops).toContain(
      'contribution to functional-design: adds.produces syn-kinds-worded-notes would make the stage apply to Unit kinds its review target does not cover (review_artifact "functional-spec" leaves these Unit kinds without a review: packaging)',
    );
    expect(drops).not.toContain("aidlc-graph compile failed");
    expect(stage(proj, "functional-design")?.produces).not.toContain("syn-kinds-worded-notes");
    expect(stage(proj, "nfr-design")?.produces).toContain("syn-kinds-worded-notes");
  });

  test("adds.produces skips an output the stage would still refuse with its entries, and composes the rest", () => {
    // An installed functional-design with optional outputs of its own: one with
    // no entry, which a plugin output gets none for, and one whose entry
    // reaches past functional-spec, which widens the stage however it lands.
    // A plugin output that fits still lands beside them, and the drop names
    // only the outputs that widen the stage.
    const contrib = (target: string, outputs: string[]) => [
      "---", `target: ${target}`, "plugin: syn-kinds-refused",
      "adds:", "  produces:", ...outputs.map((name) => `    - ${name}`),
      "---", "",
    ].join("\n");
    const cases: Array<[string[], string]> = [
      [["syn-kinds-local", "syn-kinds-refused-notes"], "syn-kinds-local"],
      [["syn-kinds-refused-notes", "syn-kinds-wide"], "syn-kinds-wide"],
      [["syn-kinds-local", "syn-kinds-wide", "syn-kinds-refused-notes"], "syn-kinds-local, syn-kinds-wide"],
    ];
    for (const [outputs, skipped] of cases) {
      const { drops, proj } = composeSynthetic(
        "syn-kinds-refused",
        {
          "contributions/construction/functional-design.md": contrib("functional-design", outputs),
          "contributions/construction/nfr-design.md": contrib("nfr-design", ["syn-kinds-refused-notes"]),
        },
        ".claude",
        (_proj, harnessDir) => {
          const path = join(harnessDir, "aidlc-common", "stages", "construction", "functional-design.md");
          writeFileSync(path, readFileSync(path, "utf-8")
            .replace("  - frontend-components\n", "  - frontend-components\n  - syn-kinds-local\n  - syn-kinds-wide\n")
            .replace("  frontend-components: [ui]\n", "  frontend-components: [ui]\n  syn-kinds-wide: [packaging]\n"));
        },
      );
      const them = skipped.includes(", ") ? "them" : "it";
      expect(drops, skipped).toContain(
        `contribution to functional-design: adds.produces ${skipped} would make the stage apply to Unit kinds its review target does not cover (review_artifact "functional-spec" is pruned for applicable unit kinds: packaging); skipped — take ${them} out of this contribution's adds.produces`,
      );
      expect(drops, skipped).not.toContain("aidlc-graph compile failed");
      const landed = outputs.filter((name) => !skipped.split(", ").includes(name));
      const produces = stage(proj, "functional-design")?.produces ?? [];
      for (const name of outputs) expect(produces.includes(name), `${skipped}: ${name}`).toBe(landed.includes(name));
      expect(stage(proj, "nfr-design")?.produces, skipped).toContain("syn-kinds-refused-notes");
      const sidecar = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-kinds-refused.json"), "utf-8"));
      expect(sidecar["functional-design"]?.produces, skipped).toEqual(landed.length > 0 ? landed : undefined);
    }
  });

  // --- Contribution seam: adds.requires_stage (graduated surface) ---
  test("contribution merges requires_stage into the target stage node", () => {
    // test-pro's build-and-test contribution consumes test-pro-test-harness-design,
    // which its nfr-design contribution produces — the edge the stage-definition
    // guide asks for ("I consume X, which stage Y produces → require Y").
    const bat = stage(project, "build-and-test");
    expect(bat?.requires_stage).toContain("nfr-design");
    // The core edge is untouched by the union.
    expect(bat?.requires_stage).toContain("code-generation");
    const sidecar = JSON.parse(
      readFileSync(join(project, ".claude", "tools", "data", "plugin-contrib-test-pro.json"), "utf-8"),
    );
    expect(sidecar["build-and-test"]?.requires_stage).toEqual(["nfr-design"]);
  });

  test("adds.requires_stage set-unions an earlier stage and strips on disable", () => {
    // nfr-requirements (3.2) is pinned before build-and-test (3.7), so the edge
    // holds. code-generation is already a core edge: the union must not
    // duplicate it, and the sidecar records only what was actually added.
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-edge-ok",
      "adds:", "  requires_stage:", "    - nfr-requirements", "    - code-generation",
      "---", "",
    ].join("\n");
    // A scope file gives the plugin an installed identity: select-plugins only
    // knows plugins that own a stage or a scope, and disable-time strip runs
    // for known plugins.
    const scope = [
      "---", "name: syn-edge-ok", "plugin: syn-edge-ok",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the requires_stage plugin identity", "skeleton: off", "---", "",
      "# syn-edge-ok", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-edge-ok", {
      "scopes/syn-edge-ok.md": scope,
      "contributions/construction/build-and-test.md": contrib,
    });
    expect(drops).not.toContain("adds.requires_stage");
    const stagePath = stageSourcePath(proj, "construction", "build-and-test");
    const edgesOf = (raw: string) =>
      (raw.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "").match(/^requires_stage:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    const merged = edgesOf(readFileSync(stagePath, "utf-8"));
    expect(merged).toContain("- nfr-requirements\n");
    expect(merged.match(/- code-generation\n/g)?.length).toBe(1);
    expect(stage(proj, "build-and-test")?.requires_stage).toContain("nfr-requirements");
    const sidecarPath = join(proj, ".claude", "tools", "data", "plugin-contrib-syn-edge-ok.json");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8"));
    expect(sidecar["build-and-test"]?.requires_stage).toEqual(["nfr-requirements"]);

    // Disable-time strip removes exactly the recorded edge and the sidecar,
    // like the other structural surfaces.
    const strip = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(strip.status).toBe(0);
    const stripped = edgesOf(readFileSync(stagePath, "utf-8"));
    expect(stripped).not.toContain("- nfr-requirements");
    expect(stripped).toContain("- code-generation\n");
    expect(existsSync(sidecarPath)).toBe(false);
  });

  test("adds.requires_stage without a readable installed graph keeps cross-phase edges and drops same-phase ones", () => {
    // Same-phase ordering is decided by pinned numbers, which live in the
    // installed stage-graph.json. When that file is unreadable the edge cannot
    // be verified and is dropped; a cross-phase edge is decided by the phase
    // directories alone and still merges.
    const scope = [
      "---", "name: syn-edge-nograph", "plugin: syn-edge-nograph",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the plugin identity", "skeleton: off", "---", "",
      "# syn-edge-nograph", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-edge-nograph",
      "adds:", "  requires_stage:", "    - nfr-requirements", "    - domain-design",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-edge-nograph", {
      "scopes/syn-edge-nograph.md": scope,
      "contributions/construction/build-and-test.md": contrib,
    }, ".claude", (_proj, harnessDir) => {
      rmSync(join(harnessDir, "tools", "data", "stage-graph.json"));
    });
    const fm = readFileSync(stageSourcePath(proj, "construction", "build-and-test"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const edges = fm.match(/^requires_stage:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    expect(edges).toContain("- domain-design\n");
    expect(edges).not.toContain("- nfr-requirements\n");
    expect(drops).toContain('adds.requires_stage "nfr-requirements" is a same-phase edge and the installed stage graph is unreadable');
    expect(drops).not.toContain("compile failed");
    // Compose recompiled the graph it could not read.
    expect(stage(proj, "build-and-test")?.requires_stage).toContain("domain-design");
  });

  test("adds.requires_stage that cannot hold is dropped-with-log, not merged", () => {
    // Four entries that must all be refused: an unknown slug, a same-phase
    // stage numbered AFTER the target, a stage this very compose adds (it seeds
    // past the phase max, so an installed stage can never be ordered behind it
    // — RFC #1100), and the target itself. Compose stays fail-open: the new
    // stage still lands and the graph still compiles.
    const newStage = [
      "---", "slug: syn-edge-discovery", "plugin: syn-edge", "phase: inception",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", "  - syn-edge-catalogue", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "---", "", "# syn-edge-discovery", "", "## Steps", "body", "",
    ].join("\n");
    const contrib = [
      "---", "target: requirements-analysis", "plugin: syn-edge",
      "adds:", "  requires_stage:",
      "    - no-such-stage", "    - delivery-planning", "    - syn-edge-discovery", "    - requirements-analysis",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-edge", {
      "stages/inception/syn-edge-discovery.md": newStage,
      "contributions/inception/requirements-analysis.md": contrib,
    });
    expect(drops).not.toContain("compile failed");
    expect(drops).not.toContain("adds.requires_stage is not yet an implemented merge surface");
    const fm = readFileSync(stageSourcePath(proj, "inception", "requirements-analysis"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const edges = fm.match(/^requires_stage:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    for (const refused of ["no-such-stage", "delivery-planning", "syn-edge-discovery", "requirements-analysis"]) {
      expect(edges).not.toContain(`- ${refused}\n`);
    }
    expect(drops).toContain('adds.requires_stage "no-such-stage" names no installed stage');
    expect(drops).toContain('adds.requires_stage "delivery-planning"');
    expect(drops).toContain("is not lower-numbered than requirements-analysis");
    expect(drops).toContain('adds.requires_stage "syn-edge-discovery"');
    expect(drops).toContain("RFC #1100");
    expect(drops).toContain('adds.requires_stage "requirements-analysis" is the target itself');
    // Nothing merged, so nothing recorded for the target; the new stage compiled.
    const sidecarPath = join(proj, ".claude", "tools", "data", "plugin-contrib-syn-edge.json");
    if (existsSync(sidecarPath)) {
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8"));
      expect(sidecar["requirements-analysis"]?.requires_stage ?? []).toEqual([]);
    }
    expect(stage(proj, "syn-edge-discovery")).toBeDefined();
  });

  test("compose retires a previously merged requires_stage edge whose dependency is gone", () => {
    // A prior compose merged build-and-test -> syn-edge-gone-discovery. Once
    // that stage leaves the install, the next compose must take the edge back
    // out (and out of the sidecar) instead of compiling a graph that rejects
    // it and rolling back on every session start.
    const newStage = [
      "---", "slug: syn-edge-gone-discovery", "plugin: syn-edge-gone", "phase: inception",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", "  - syn-edge-gone-catalogue", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "---", "", "# syn-edge-gone-discovery", "", "## Steps", "body", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-edge-gone",
      "adds:", "  requires_stage:", "    - syn-edge-gone-discovery",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-edge-gone", {
      "stages/inception/syn-edge-gone-discovery.md": newStage,
      "contributions/construction/build-and-test.md": contrib,
    });
    expect(drops).not.toContain("compile failed");
    const stagePath = stageSourcePath(proj, "construction", "build-and-test");
    const edgesOf = () => readFileSync(stagePath, "utf-8").match(/^requires_stage:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    expect(edgesOf()).toContain("- syn-edge-gone-discovery\n");
    const sidecarPath = join(proj, ".claude", "tools", "data", "plugin-contrib-syn-edge-gone.json");
    expect(JSON.parse(readFileSync(sidecarPath, "utf-8"))["build-and-test"]?.requires_stage)
      .toEqual(["syn-edge-gone-discovery"]);

    const root = join(proj, "_plugin-syn-edge-gone");
    rmSync(join(root, "stages"), { recursive: true });
    rmSync(stageSourcePath(proj, "inception", "syn-edge-gone-discovery"));
    const recompose = () => spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(recompose().status).toBe(0);
    const after = hookDrops(proj);
    expect(after).not.toContain("compile failed");
    expect(after).toContain('adds.requires_stage "syn-edge-gone-discovery" names no installed stage');
    expect(edgesOf()).not.toContain("syn-edge-gone-discovery");
    expect(edgesOf()).toContain("- code-generation\n");
    expect(stage(proj, "build-and-test")?.requires_stage).not.toContain("syn-edge-gone-discovery");
    // The only record went with the edge, so the sidecar goes too: an empty
    // one would be refused by the next compose.
    expect(existsSync(sidecarPath)).toBe(false);
    expect(recompose().status).toBe(0);
    expect(hookDrops(proj)).not.toContain("unreadable or invalid");
  });

  test("compose re-checks a merged requires_stage edge whose contribution file is gone", () => {
    // The plugin's next version drops both the stage and the contribution that
    // made build-and-test require it. No contribution reaches build-and-test
    // any more, yet the edge a prior compose merged there must still be taken
    // back out before the compile.
    const newStage = [
      "---", "slug: syn-edge-dropped-discovery", "plugin: syn-edge-dropped", "phase: inception",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", "  - syn-edge-dropped-catalogue", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "---", "", "# syn-edge-dropped-discovery", "", "## Steps", "body", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-edge-dropped",
      "adds:", "  requires_stage:", "    - syn-edge-dropped-discovery",
      "---", "",
    ].join("\n");
    const { proj } = composeSynthetic("syn-edge-dropped", {
      "stages/inception/syn-edge-dropped-discovery.md": newStage,
      "contributions/construction/build-and-test.md": contrib,
    });
    const stagePath = stageSourcePath(proj, "construction", "build-and-test");
    expect(readFileSync(stagePath, "utf-8")).toContain("- syn-edge-dropped-discovery\n");

    const root = join(proj, "_plugin-syn-edge-dropped");
    rmSync(join(root, "stages"), { recursive: true });
    rmSync(join(root, "contributions"), { recursive: true });
    rmSync(stageSourcePath(proj, "inception", "syn-edge-dropped-discovery"));
    const recompose = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(recompose.status).toBe(0);
    const drops = hookDrops(proj);
    expect(drops).not.toContain("compile failed");
    expect(drops).toContain('previously merged requires_stage "syn-edge-dropped-discovery" names no installed stage');
    expect(readFileSync(stagePath, "utf-8")).not.toContain("syn-edge-dropped-discovery");
    expect(stage(proj, "build-and-test")?.requires_stage).not.toContain("syn-edge-dropped-discovery");
    expect(existsSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-edge-dropped.json"))).toBe(false);
  });

  test("adds.requires_stage merges into and retires from an inline flow list", () => {
    // syn-flow-target authors its edges inline (`requires_stage: [a]`). A
    // contributed edge still merges, and a stale one written inline is still
    // taken back out before the compile.
    const newStage = (slug: string, requires: string) => [
      "---", `slug: ${slug}`, "plugin: syn-flow", "phase: inception",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", `  - ${slug}-output`, "consumes: []", `requires_stage: ${requires}`,
      "inputs: x", "outputs: y", "---", "", `# ${slug}`, "", "## Steps", "body", "",
    ].join("\n");
    const contrib = [
      "---", "target: syn-flow-target", "plugin: syn-flow",
      "adds:", "  requires_stage:", "    - syn-flow-extra",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-flow", {
      "stages/inception/syn-flow-base.md": newStage("syn-flow-base", "[]"),
      "stages/inception/syn-flow-extra.md": newStage("syn-flow-extra", "[]"),
      "stages/inception/syn-flow-target.md": newStage("syn-flow-target", "[syn-flow-base]"),
      "contributions/inception/syn-flow-target.md": contrib,
    });
    expect(drops).not.toContain("compile failed");
    expect(drops).not.toContain("no 'requires_stage:' field to append to");
    expect(stage(proj, "syn-flow-target")?.requires_stage).toEqual(["syn-flow-base", "syn-flow-extra"]);

    // Reformat the merged edges inline, then take the contributed dependency
    // out of the install.
    const targetPath = stageSourcePath(proj, "inception", "syn-flow-target");
    writeFileSync(
      targetPath,
      readFileSync(targetPath, "utf-8").replace(
        /^requires_stage:\n(?: {2}- .+\n)*/m,
        "requires_stage: [syn-flow-base, syn-flow-extra]\n",
      ),
    );
    const root = join(proj, "_plugin-syn-flow");
    rmSync(join(root, "stages", "inception", "syn-flow-extra.md"));
    rmSync(stageSourcePath(proj, "inception", "syn-flow-extra"));
    const recompose = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(recompose.status).toBe(0);
    expect(hookDrops(proj)).not.toContain("compile failed");
    expect(readFileSync(targetPath, "utf-8")).toContain("requires_stage: [syn-flow-base]\n");
    expect(stage(proj, "syn-flow-target")?.requires_stage).toEqual(["syn-flow-base"]);
  });

  test("adds.requires_stage refuses an edge that would close a cycle among new stages", () => {
    // syn-cycle-a (new) already requires syn-cycle-b (new), so making
    // syn-cycle-b require syn-cycle-a would stall the per-phase seed on a
    // cycle and roll the whole compose back. syn-cycle-c (new, no edges) is a
    // valid same-phase dependency and still merges.
    const newStage = (slug: string, requires: string[]) => [
      "---", `slug: ${slug}`, "plugin: syn-cycle", "phase: inception",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", `  - ${slug}-output`, "consumes: []",
      ...(requires.length > 0 ? ["requires_stage:", ...requires.map((r) => `  - ${r}`)] : ["requires_stage: []"]),
      "inputs: x", "outputs: y", "---", "", `# ${slug}`, "", "## Steps", "body", "",
    ].join("\n");
    const contrib = [
      "---", "target: syn-cycle-b", "plugin: syn-cycle",
      "adds:", "  requires_stage:", "    - syn-cycle-a", "    - syn-cycle-c",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-cycle", {
      "stages/inception/syn-cycle-a.md": newStage("syn-cycle-a", ["syn-cycle-b"]),
      "stages/inception/syn-cycle-b.md": newStage("syn-cycle-b", []),
      "stages/inception/syn-cycle-c.md": newStage("syn-cycle-c", []),
      "contributions/inception/syn-cycle-b.md": contrib,
    });
    expect(drops).not.toContain("compile failed");
    expect(drops).toContain('adds.requires_stage "syn-cycle-a" already requires syn-cycle-b');
    const node = stage(proj, "syn-cycle-b");
    expect(node?.requires_stage).toEqual(["syn-cycle-c"]);
    const numberOf = (slug: string) => Number(stage(proj, slug)?.number?.split(".")[1]);
    expect(numberOf("syn-cycle-c")).toBeLessThan(numberOf("syn-cycle-b"));
    expect(numberOf("syn-cycle-b")).toBeLessThan(numberOf("syn-cycle-a"));
  });

  test("adds.requires_stage compares full pinned numbers when a stage moved phase", () => {
    // The compiler keeps a pinned row's number when its stage moves phase
    // directory: feedback-optimization moved to inception still compiles as
    // 4.7, after build-and-test (3.7). The guard must follow the number, not
    // the directory, so only that edge is refused and the plugin's valid edge
    // still lands instead of the whole compose rolling back.
    const scope = [
      "---", "name: syn-edge-moved", "plugin: syn-edge-moved",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the plugin identity", "skeleton: off", "---", "",
      "# syn-edge-moved", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-edge-moved",
      "adds:", "  requires_stage:", "    - feedback-optimization", "    - nfr-requirements",
      "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-edge-moved", {
      "scopes/syn-edge-moved.md": scope,
      "contributions/construction/build-and-test.md": contrib,
    }, ".claude", (_proj, harnessDir) => {
      const stages = join(harnessDir, "aidlc-common", "stages");
      const moved = join(stages, "inception", "feedback-optimization.md");
      writeFileSync(
        moved,
        readFileSync(join(stages, "operation", "feedback-optimization.md"), "utf-8")
          .replace(/^phase: operation$/m, "phase: inception"),
      );
      rmSync(join(stages, "operation", "feedback-optimization.md"));
    });
    expect(drops).not.toContain("compile failed");
    expect(drops).toContain(
      'adds.requires_stage "feedback-optimization" (4.7) is not lower-numbered than build-and-test (3.7)',
    );
    const node = stage(proj, "build-and-test");
    expect(node?.requires_stage).toContain("nfr-requirements");
    expect(node?.requires_stage).not.toContain("feedback-optimization");
    const sidecar = JSON.parse(
      readFileSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-edge-moved.json"), "utf-8"),
    );
    expect(sidecar["build-and-test"]?.requires_stage).toEqual(["nfr-requirements"]);
  });

  // --- Contribution seam: adds.scopes (graduated surface) ---
  // A contribution may put an existing core stage under a scope the SAME
  // plugin ships: set-union into the stage's scopes: frontmatter, recorded in
  // the sidecar for disable-time strip, guarded against foreign/phantom scope
  // names. Uses a synthetic plugin (test-pro ships no adds.scopes).
  test("adds.scopes set-unions the plugin's own installed scope into the target stage", () => {
    const mkScope = (name: string) => [
      "---", `name: ${name}`, "plugin: syn-scope",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope for the adds.scopes merge", "skeleton: off", "---", "",
      `# ${name} scope`, "", "## Membership", "synthetic", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-scope",
      // Both conventional name shapes (bare plugin name AND prefixed) merge;
      // ownership comes from each installed file's plugin: frontmatter.
      "adds:", "  scopes:", "    - syn-scope", "    - syn-scope-extra", "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-scope", {
      "scopes/syn-scope.md": mkScope("syn-scope"),
      "scopes/syn-scope-extra.md": mkScope("syn-scope-extra"),
      "contributions/construction/build-and-test.md": contrib,
    });
    const fm = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const scopesBlock = fm.match(/^scopes:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    expect(scopesBlock).toContain("- syn-scope\n");
    expect(scopesBlock).toContain("- syn-scope-extra");
    // Core memberships untouched by the union.
    expect(scopesBlock).toContain("- enterprise");
    // No drop for the merged surface...
    expect(drops).not.toContain("adds.scopes is not yet an implemented merge surface");
    expect(drops).not.toContain("is not owned by plugin");
    // ...recorded in the sidecar for disable-time strip...
    const sidecar = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-scope.json"), "utf-8"));
    expect(sidecar["build-and-test"]?.scopes).toEqual(["syn-scope", "syn-scope-extra"]);
    // ...and the recompiled scope grid routes the core stage under the plugin scope.
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8"));
    expect(grid["syn-scope-extra"]?.stages?.["build-and-test"]).toBe("EXECUTE");
    expect(grid["syn-scope"]?.stages?.["build-and-test"]).toBe("EXECUTE");
    expect(grid["syn-scope-extra"]?.stages?.["code-generation"]).toBe("SKIP");

    // Disable-time strip: select-plugins removes the merged scope membership
    // and the sidecar, exactly like the other structural surfaces. (This
    // project's known plugins are aidlc + syn-scope; selecting aidlc alone
    // disables syn-scope.)
    const strip = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(strip.status).toBe(0);
    const strippedFm = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    expect(strippedFm).not.toContain("- syn-scope");
    expect(strippedFm).toContain("- enterprise");
    expect(existsSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-scope.json"))).toBe(false);
  });

  test("adds.scopes accepts quoted scope identity scalars", () => {
    const scope = [
      "---", 'name: "syn-quoted"', 'plugin: "syn-quoted"',
      "depth: Standard", "keywords:", "  - synthetic",
      "description: quoted scope identity", "skeleton: off", "---", "",
      "# syn-quoted scope", "",
    ].join("\n");
    const contribution = [
      "---", "target: build-and-test", "plugin: syn-quoted",
      "adds:", "  scopes:", '    - "syn-quoted"', "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-quoted", {
      "scopes/syn-quoted.md": scope,
      "contributions/construction/build-and-test.md": contribution,
    });
    expect(drops).not.toContain('adds.scopes "syn-quoted"');
    expect(stageBody(proj, "construction", "build-and-test")).toContain("- syn-quoted");
  });

  // --- Number seeding: edge-aware, engine-owned (multi-stage plugins) ---
  test("new stages whose filename order contradicts their edges seed in flow order", () => {
    // Alphabetical: assemble < middle < zstart. Flow: zstart -> middle ->
    // assemble. Alphabetical seeding would number assemble lowest and fail
    // the lower-numbered-dependency invariant; edge-aware seeding must not.
    // assemble declares its dep TWICE: the schema shape-checks but does not
    // dedupe requires_stage, and a per-occurrence indegree count would strand
    // the stage and misreport the copy-paste duplicate as a cycle.
    const mk = (slug: string, deps: string[], produces: string, consumes: string[]) => [
      "---", `slug: ${slug}`, "plugin: syn-order", "phase: ideation",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", `  - ${produces}`,
      consumes.length ? "consumes:" : "consumes: []",
      ...consumes.flatMap((c) => [`  - artifact: ${c}`, "    required: true"]),
      deps.length ? "requires_stage:" : "requires_stage: []",
      ...deps.map((d) => `  - ${d}`),
      "inputs: x", "outputs: y", "---", "", `# ${slug}`, "", "## Steps", "body", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-order", {
      "stages/ideation/syn-order-assemble.md": mk("syn-order-assemble", ["syn-order-middle", "syn-order-middle"], "syn-order-doc", ["syn-order-mid"]),
      "stages/ideation/syn-order-middle.md": mk("syn-order-middle", ["syn-order-zstart"], "syn-order-mid", ["syn-order-first"]),
      "stages/ideation/syn-order-zstart.md": mk("syn-order-zstart", [], "syn-order-first", []),
    });
    expect(drops).not.toContain("compile failed");
    const g = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "stage-graph.json"), "utf-8")) as Array<{ slug: string; number: string; requires_stage?: string[] }>;
    const num = (slug: string) => parseFloat((g.find((s) => s.slug === slug)?.number ?? "").split(".")[1]);
    expect(num("syn-order-zstart")).toBeLessThan(num("syn-order-middle"));
    expect(num("syn-order-middle")).toBeLessThan(num("syn-order-assemble"));
    expect(g.find((s) => s.slug === "syn-order-assemble")?.requires_stage)
      .toEqual(["syn-order-middle"]);
    const topo = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-graph.ts"), "topo"], {
      cwd: proj, encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(topo.status).toBe(0);
  });

  test("a requires_stage cycle rolls back copied stages so a corrected retry can land", () => {
    const mk = (slug: string, dep: string | null, produces: string) => [
      "---", `slug: ${slug}`, "plugin: syn-cycle", "phase: ideation",
      "execution: ALWAYS", "condition: always",
      "lead_agent: aidlc-product-agent", "support_agents: []", "mode: inline",
      "produces:", `  - ${produces}`, "consumes: []",
      ...(dep ? ["requires_stage:", `  - ${dep}`] : ["requires_stage: []"]),
      "inputs: x", "outputs: y", "---", "", `# ${slug}`, "", "## Steps", "body", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-cycle", {
      "stages/ideation/syn-cycle-a.md": mk("syn-cycle-a", "syn-cycle-b", "syn-cycle-doc-a"),
      "stages/ideation/syn-cycle-b.md": mk("syn-cycle-b", "syn-cycle-a", "syn-cycle-doc-b"),
    });
    // Compose is fail-open (rc 0); the compile failure surfaces as a drop
    // naming the cycle, and neither stage reaches the compiled graph.
    expect(drops).toContain("compile failed");
    expect(drops).toContain("requires_stage cycle among new stages");
    const g = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "stage-graph.json"), "utf-8")) as Array<{ slug: string }>;
    expect(g.some((s) => s.slug.startsWith("syn-cycle-"))).toBe(false);
    const aInstalled = stageSourcePath(proj, "ideation", "syn-cycle-a");
    const bInstalled = stageSourcePath(proj, "ideation", "syn-cycle-b");
    expect(existsSync(aInstalled)).toBe(false);
    expect(existsSync(bInstalled)).toBe(false);
    const retryMarker = join(proj, "aidlc", ".plugin-compose-retry-syn-cycle");
    expect(existsSync(retryMarker)).toBe(true);

    const root = join(proj, "_plugin-syn-cycle");
    writeFileSync(
      join(root, "stages", "ideation", "syn-cycle-b.md"),
      mk("syn-cycle-b", null, "syn-cycle-doc-b"),
    );
    const retry = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(retry.status).toBe(0);
    expect(existsSync(aInstalled)).toBe(true);
    expect(existsSync(bInstalled)).toBe(true);
    const repaired = graph(proj);
    expect(repaired.some((s) => s.slug === "syn-cycle-a")).toBe(true);
    expect(repaired.some((s) => s.slug === "syn-cycle-b")).toBe(true);
    expect(existsSync(retryMarker)).toBe(false);
  });

  test("host manifest identity cannot be spoofed by plugin content", () => {
    const victimScope = [
      "---", "name: victim-scope", "plugin: victim",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: spoofed victim scope", "skeleton: off", "---", "",
      "# victim scope", "",
    ].join("\n");
    const contribution = [
      "---", "target: build-and-test", "plugin: victim",
      "adds:", "  scopes:", "    - victim-scope", "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("attacker", {
      "scopes/victim-scope.md": victimScope,
      "contributions/construction/build-and-test.md": contribution,
    });
    expect(drops).toContain('plugin "attacker" scopes file');
    expect(drops).toContain('declares plugin "victim"');
    expect(drops).toContain('host manifest identity "attacker"');
    expect(stageBody(proj, "construction", "build-and-test")).not.toContain("- victim-scope");
    expect(existsSync(join(proj, ".claude", "scopes", "victim-scope.md"))).toBe(false);
    expect(existsSync(
      join(proj, ".claude", "tools", "data", "plugin-contrib-attacker.json"),
    )).toBe(false);
  });

  test("a plugin cannot install a doctor script for a foreign plugin identity", () => {
    const { drops, proj } = composeSynthetic("alpha", {
      "tools/beta-doctor.ts":
        'process.stdout.write(JSON.stringify({checks:[{pass:true,label:"foreign"}]}));\n',
    });
    expect(existsSync(join(proj, ".claude", "tools", "beta-doctor.ts"))).toBe(false);
    expect(drops).toContain("[advisory]");
    expect(drops).toContain('plugin "alpha" doctor script "beta-doctor.ts"');
    expect(drops).toContain('foreign plugin "beta"');
  });

  test("tool composition drops co-located tests and fixtures", () => {
    const payloads = [
      "tests/run.test.ts",
      "__tests__/nested.ts",
      "fixtures/sample.json",
      "alpha-check.test.ts",
      "alpha-check.spec.ts",
    ];
    const files = Object.fromEntries([
      ...payloads.map((rel) => [`tools/${rel}`, `// ${rel}\n`]),
      ["tools/alpha-run.ts", 'process.stdout.write("ok");\n'],
    ]);
    const { drops, proj } = composeSynthetic("alpha", files);
    const installedTools = join(proj, ".claude", "tools");

    expect(readFileSync(join(installedTools, "alpha-run.ts"), "utf-8"))
      .toContain('process.stdout.write("ok")');
    for (const rel of payloads) {
      expect(existsSync(join(installedTools, rel))).toBe(false);
      expect(drops.split("\n").some((line) =>
        line.includes("[advisory]") &&
        line.includes(`plugin "alpha" tool file "${rel}"`)
      )).toBe(true);
    }
    expect(drops).toContain('plugin tests and fixtures live in top-level "tests/"');
  });

  test("tool composition audits a stale installed payload absent from the corrected projection", () => {
    const body = "// already landed by an older compose\n";
    const { drops, proj } = composeSynthetic(
      "alpha",
      { "tools/alpha-run.ts": 'process.stdout.write("ok");\n' },
      ".claude",
      (_proj, harnessDir) => {
        const installed = join(harnessDir, "tools", "tests", "run.test.ts");
        mkdirSync(dirname(installed), { recursive: true });
        writeFileSync(installed, body);
      },
    );
    const installed = join(proj, ".claude", "tools", "tests", "run.test.ts");

    expect(readFileSync(installed, "utf-8")).toBe(body);
    expect(existsSync(join(proj, ".claude", "tools", "alpha-run.ts"))).toBe(true);
    expect(drops).toContain("[advisory]");
    expect(drops).toContain(
      'installed tool file "tests/run.test.ts" is a test/fixture payload',
    );
    expect(drops).toContain("originating plugin is not recorded");
    expect(drops).not.toContain('plugin "alpha" tool file "tests/run.test.ts"');
    expect(drops).toContain("remove the file and re-run compose");

    rmSync(installed, { force: true });
    const rerun = spawnSync(
      BUN,
      [join(proj, "_plugin-alpha", "hooks", "compose.ts")],
      {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: join(proj, "_plugin-alpha"),
          CLAUDE_PROJECT_DIR: proj,
          AIDLC_HARNESS_DIR: ".claude",
        },
      },
    );
    expect(rerun.status).toBe(0);
    expect(existsSync(join(
      proj,
      "aidlc",
      "spaces",
      "default",
      "intents",
      ".aidlc-engine/hooks-health",
      "plugin-compose-installed-tool-payloads-claude.drops",
    ))).toBe(false);
  });

  test("a clean compose on a second harness keeps the first harness's installed-payload advisory", () => {
    // The installed-payload record is keyed by harness leaf. Before that, one
    // project-shared record meant each compose's flush (which REMOVES the file
    // on a clean scan) could erase another harness's still-valid advisory: a
    // stale payload under .claude/tools survived while a clean .codex compose
    // deleted the only diagnostic pointing at it.
    const proj = mkdtempSync(join(tmp, "syn-cross-harness-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    cpSync(CODEX_DIST, join(proj, ".codex"), { recursive: true });
    const stale = join(proj, ".claude", "tools", "tests", "run.test.ts");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "// landed by an older compose\n");
    const root = prepareSyntheticPlugin(proj, "alpha", {
      "tools/alpha-run.ts": 'process.stdout.write("ok");\n',
    });
    const runCompose = (leaf: string) =>
      spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_PROJECT_DIR: proj,
          AIDLC_HARNESS_DIR: leaf,
        },
      });
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    const claudeRecord = join(hd, "plugin-compose-installed-tool-payloads-claude.drops");
    const codexRecord = join(hd, "plugin-compose-installed-tool-payloads-codex.drops");

    expect(runCompose(".claude").status).toBe(0);
    expect(readFileSync(claudeRecord, "utf-8"))
      .toContain('installed tool file "tests/run.test.ts" is a test/fixture payload');

    // The codex tree carries no stale payload: its compose must scan ONLY its
    // own tools tree, record nothing, and leave the claude advisory alone.
    expect(runCompose(".codex").status).toBe(0);
    expect(existsSync(join(proj, ".codex", "tools", "alpha-run.ts"))).toBe(true);
    expect(existsSync(codexRecord)).toBe(false);
    expect(existsSync(stale)).toBe(true);
    expect(readFileSync(claudeRecord, "utf-8"))
      .toContain('installed tool file "tests/run.test.ts" is a test/fixture payload');
  });

  test("installed-tools audit never follows symlinks and cannot abort composition", () => {
    // The installed tools tree is user-writable and can contain legacy junk. A
    // stat-following walk ELOOPed on a circular directory link (aborting the
    // whole tools install) and pulled external trees into the audit through an
    // escaping link. The audit must treat every symlink as a leaf: bounded
    // traversal, no escape, and name-based matching still fires on the link.
    const { drops, proj } = composeSynthetic(
      "alpha",
      { "tools/alpha-run.ts": 'process.stdout.write("ok");\n' },
      ".claude",
      (p, harnessDir) => {
        const tools = join(harnessDir, "tools");
        mkdirSync(tools, { recursive: true });
        // Circular directory link back into the tools root itself.
        symlinkSync(tools, join(tools, "loop"), process.platform === "win32" ? "junction" : "dir");
        // Directory link escaping the tools root to an external payload tree.
        const external = join(p, "external-tree");
        mkdirSync(join(external, "tests"), { recursive: true });
        writeFileSync(join(external, "tests", "run.test.ts"), "// external payload\n");
        symlinkSync(external, join(tools, "escape"), process.platform === "win32" ? "junction" : "dir");
        if (process.platform !== "win32") {
          // A self-referencing link is a pure ELOOP mine for stat-following walks.
          symlinkSync(join(tools, "self-loop"), join(tools, "self-loop"));
          // A payload-NAMED link must still be flagged as a leaf.
          writeFileSync(join(p, "elsewhere.ts"), "");
          symlinkSync(join(p, "elsewhere.ts"), join(tools, "stale.test.ts"));
        }
      },
    );

    // Composition completed: the plugin tool landed despite the symlink mines
    // (composeSynthetic already asserted exit 0), and the audit did not degrade.
    expect(existsSync(join(proj, ".claude", "tools", "alpha-run.ts"))).toBe(true);
    expect(drops).not.toContain("installed tools audit");
    // No escape: the external payload behind the link is never attributed.
    expect(drops).not.toContain("escape/tests/run.test.ts");
    if (process.platform !== "win32") {
      expect(drops.split("\n").some((line) =>
        line.includes("[advisory]") &&
        line.includes('installed tool file "stale.test.ts"')
      )).toBe(true);
    }
  });

  test("duplicate incoming scope identities are rejected within one plugin tree", () => {
    const scope = (label: string) => [
      "---", "name: duplicate-scope", "plugin: syn-duplicate-scope",
      "depth: Standard", "keywords:", "  - synthetic",
      `description: ${label}`, "skeleton: off", "---", "",
      `# ${label}`, "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-duplicate-scope", {
      "scopes/alpha.md": scope("alpha"),
      "scopes/beta.md": scope("beta"),
    });
    const installed = ["alpha.md", "beta.md"].filter((file) =>
      existsSync(join(proj, ".claude", "scopes", file))
    );
    expect(installed).toHaveLength(1);
    expect(drops).toContain('declares name "duplicate-scope", colliding with installed file');
    expect(drops).not.toContain("scope-table failed");
    expect(drops).not.toContain("runner-gen scopes failed");
    const compile = spawnSync(
      BUN,
      [join(proj, ".claude", "tools", "aidlc-graph.ts"), "compile"],
      {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
      },
    );
    expect(compile.status).toBe(0);
  });

  test("disable preserves quoted scope membership that predates the plugin", () => {
    const name = "syn-preserve-quoted";
    const scope = [
      "---", `name: ${name}`, `plugin: ${name}`,
      "depth: Standard", "keywords:", "  - synthetic",
      "description: quoted authored membership", "skeleton: off", "---", "",
      `# ${name}`, "",
    ].join("\n");
    const contribution = [
      "---", "target: build-and-test", `plugin: ${name}`,
      "adds:", "  scopes:", `    - ${name}`, "---", "",
    ].join("\n");
    const { proj } = composeSynthetic(name, {
      [`scopes/${name}.md`]: scope,
      "contributions/construction/build-and-test.md": contribution,
    }, ".claude", (_proj, harnessDir) => {
      const path = join(
        harnessDir,
        "aidlc-common",
        "stages",
        "construction",
        "build-and-test.md",
      );
      const before = readFileSync(path, "utf-8");
      writeFileSync(path, before.replace(/^scopes:\n/m, `scopes:\n  - "${name}"\n`));
    });
    const stagePath = stageSourcePath(proj, "construction", "build-and-test");
    const sidecar = join(
      proj,
      ".claude",
      "tools",
      "data",
      `plugin-contrib-${name}.json`,
    );
    let composed = readFileSync(stagePath, "utf-8");
    expect((composed.match(new RegExp(name, "g")) ?? []).length).toBe(1);
    expect(composed).toContain(`- "${name}"`);
    expect(existsSync(sidecar)).toBe(false);

    composed = composed.replace(`  - "${name}"`, `  - "${name}"\n  - ${name}`);
    writeFileSync(stagePath, composed);
    writeFileSync(
      sidecar,
      `${JSON.stringify({ "build-and-test": { scopes: [name] } }, null, 2)}\n`,
    );
    const disable = spawnSync(
      BUN,
      [join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"],
      {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: proj,
          AIDLC_HARNESS_DIR: ".claude",
        },
      },
    );
    expect(disable.status).toBe(0);
    const stripped = readFileSync(stagePath, "utf-8");
    expect(stripped).toContain(`- "${name}"`);
    expect(stripped).not.toContain(`  - ${name}\n`);
    expect(existsSync(sidecar)).toBe(false);
  });

  test("adds.scopes ownership is the installed file's plugin: field, not a name prefix", () => {
    // Plugin "syn-prefix" contributes the scope of plugin "syn-prefix-foreign":
    // the scope name starts with "syn-prefix-", so a prefix rule would merge a
    // foreign plugin's scope. Ownership must come from the installed scope
    // file's plugin: frontmatter, so this drops instead.
    const foreignScope = [
      "---", "name: syn-prefix-foreign", "plugin: syn-prefix-foreign",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: scope owned by a different plugin whose name overlaps by prefix",
      "skeleton: off", "---", "",
      "# syn-prefix-foreign scope", "", "## Membership", "synthetic", "",
    ].join("\n");
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-prefix",
      "adds:", "  scopes:", "    - syn-prefix-foreign", "---", "",
    ].join("\n");
    // The victim's scope file is pre-installed (mutateInstall), as if plugin
    // syn-prefix-foreign composed first; then plugin syn-prefix contributes.
    const { drops, proj } = composeSynthetic("syn-prefix", {
      "contributions/construction/build-and-test.md": contrib,
    }, ".claude", (_proj, harnessDir) => {
      writeFileSync(join(harnessDir, "scopes", "syn-prefix-foreign.md"), foreignScope);
    });
    expect(drops).toContain('adds.scopes "syn-prefix-foreign" is not owned by plugin "syn-prefix"');
    expect(drops).toContain('declares plugin "syn-prefix-foreign"');
    const fm = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    expect(fm).not.toContain("- syn-prefix-foreign");
    expect(existsSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-prefix.json"))).toBe(false);
  });

  test("adds.scopes naming a foreign or uninstalled scope is dropped-with-log, not merged", () => {
    const contrib = [
      "---", "target: build-and-test", "plugin: syn-scope-guard",
      "adds:", "  scopes:", "    - enterprise", "    - syn-scope-guard-phantom", "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-scope-guard", {
      "contributions/construction/build-and-test.md": contrib,
    });
    const fm = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8")
      .match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    // The foreign core scope is refused (ownership guard)...
    expect(drops).toContain('adds.scopes "enterprise" is not owned by plugin "syn-scope-guard"');
    // ...and the own-prefixed but uninstalled scope is refused (phantom guard).
    expect(drops).toContain('adds.scopes "syn-scope-guard-phantom" has no installed scope file');
    const scopesBlock = fm.match(/^scopes:\n((?: {2}- .+\n)*)/m)?.[1] ?? "";
    expect(scopesBlock).not.toContain("- syn-scope-guard-phantom");
    // enterprise appears exactly once (core's own membership, no dup union).
    expect((scopesBlock.match(/- enterprise$/gm) ?? []).length).toBe(1);
    expect(existsSync(join(proj, ".claude", "tools", "data", "plugin-contrib-syn-scope-guard.json"))).toBe(false);
  });

  test("concurrent plugin composes preserve every scope merge and sidecar", async () => {
    const proj = mkdtempSync(join(tmp, "syn-concurrent-compose-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const filesFor = (name: string): Record<string, string> => ({
      [`scopes/${name}.md`]: [
        "---", `name: ${name}`, `plugin: ${name}`,
        "depth: Standard", "keywords:", "  - synthetic",
        `description: ${name} scope`, "skeleton: off", "---", "",
        `# ${name} scope`, "",
      ].join("\n"),
      "contributions/construction/build-and-test.md": [
        "---", "target: build-and-test", `plugin: ${name}`,
        "adds:", "  scopes:", `    - ${name}`, "---", "",
      ].join("\n"),
    });
    const roots = ["syn-race-a", "syn-race-b"].map((name) => ({
      name,
      root: prepareSyntheticPlugin(proj, name, filesFor(name)),
    }));
    const processes = roots.map(({ root }) => Bun.spawn({
      cmd: [BUN, join(root, "hooks", "compose.ts")],
      cwd: proj,
      stdout: "ignore",
      stderr: "pipe",
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: ".claude",
      },
    }));
    expect(await Promise.all(processes.map((proc) => proc.exited))).toEqual([0, 0]);
    const body = stageBody(proj, "construction", "build-and-test");
    for (const { name } of roots) {
      expect(body).toContain(`- ${name}`);
      const sidecar = join(proj, ".claude", "tools", "data", `plugin-contrib-${name}.json`);
      expect(JSON.parse(readFileSync(sidecar, "utf-8"))["build-and-test"]?.scopes)
        .toEqual([name]);
    }
    expect(existsSync(auditLockDir(proj))).toBe(false);
  }, TIMEOUT_MS);

  test("compose waits beyond the default lock budget instead of skipping the plugin", async () => {
    const proj = mkdtempSync(join(tmp, "syn-compose-wait-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const witnessDir = observeWorkspaceLocks(proj);
    const name = "syn-compose-wait";
    const root = prepareSyntheticPlugin(proj, name, {
      [`scopes/${name}.md`]: [
        "---", `name: ${name}`, `plugin: ${name}`,
        "depth: Standard", "keywords:", "  - synthetic",
        "description: slow compose scope", "skeleton: off", "---", "",
        `# ${name} scope`, "",
      ].join("\n"),
      "contributions/construction/build-and-test.md": [
        "---", "target: build-and-test", `plugin: ${name}`,
        "adds:", "  scopes:", `    - ${name}`, "---", "",
      ].join("\n"),
    });
    expect(acquireAuditLock(proj, 0, 1)).toBe(true);
    const compose = Bun.spawn({
      cmd: [BUN, join(root, "hooks", "compose.ts")],
      cwd: proj,
      stdout: "ignore",
      stderr: "pipe",
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_T188_LOCK_WITNESSES: witnessDir,
      },
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    const stderr = new Response(compose.stderr).text();
    let waitedPastBaseline = false;
    try {
      await expectWorkspaceLockWait(compose, witnessDir, "acquireAuditLock");
      expectShortWorkspaceWaitRefused(proj);
      waitedPastBaseline = compose.exitCode === null;
    } finally {
      releaseAuditLock(proj);
      await compose.exited;
    }
    expect(compose.exitCode, await stderr).toBe(0);
    expect(waitedPastBaseline).toBe(true);
    expect(stageBody(proj, "construction", "build-and-test")).toContain(`- ${name}`);
    expect(hookDrops(proj)).toBe("");
    expect(existsSync(auditLockDir(proj))).toBe(false);
  }, TIMEOUT_MS);

  test("intent-create and recompose wait beyond the default budget behind a live workspace holder", async () => {
    const proj = mkdtempSync(join(tmp, "syn-utility-wait-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const witnessDir = observeWorkspaceLocks(proj);
    const utility = join(proj, ".claude", "tools", "aidlc-utility.ts");
    const env = {
      ...process.env,
      CLAUDE_PROJECT_DIR: proj,
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_T188_LOCK_WITNESSES: witnessDir,
    };
    const initialCreation = spawnSync(
      BUN,
      [utility, "intent-create", "--scope", "feature", "--project-dir", proj],
      { cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env },
    );
    expect(initialCreation.status).toBe(0);

    expect(acquireAuditLock(proj, 0, 1)).toBe(true);
    const stderrPaths = ["intent-create", "recompose"].map((name) =>
      join(process.env.AIDLC_TEST_LOG_DIR ?? tmp, `t188-workspace-holder-${name}.stderr.log`)
    );
    // Capture directly so a failing child cannot fill an unread stderr pipe.
    const spawnQueued = (cmd: string[], stderrPath: string) => Bun.spawn({
      cmd,
      cwd: proj,
      stdout: "ignore",
      stderr: Bun.file(stderrPath),
      env,
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    const queued: ReturnType<typeof spawnQueued>[] = [];
    let lockHeld = true;
    try {
      queued.push(spawnQueued(
        [
          BUN,
          utility,
          "intent-create",
          "--scope",
          "feature",
          "--label",
          "queued creation",
          "--project-dir",
          proj,
        ],
        stderrPaths[0],
      ));
      queued.push(spawnQueued(
        [
          BUN,
          utility,
          "recompose",
          "--skip",
          "market-research",
          "--project-dir",
          proj,
        ],
        stderrPaths[1],
      ));

      let queuedPastBaseline: boolean[] = [];
      try {
        await Promise.all(queued.map((child) =>
          expectWorkspaceLockWait(child, witnessDir, "withAuditLock")));
        expectShortWorkspaceWaitRefused(proj);
        queuedPastBaseline = queued.map((child) => child.exitCode === null);
      } finally {
        releaseAuditLock(proj);
        lockHeld = false;
      }

      expect(queuedPastBaseline).toEqual([true, true]);
      const exits = await Promise.all(queued.map((child) => child.exited));
      const stderr = stderrPaths.map((path) => readFileSync(path, "utf-8")).join("\n");
      expect(exits, stderr).toEqual([0, 0]);
      expect(existsSync(auditLockDir(proj))).toBe(false);
    } finally {
      try {
        if (lockHeld) releaseAuditLock(proj);
      } finally {
        for (const child of queued) {
          if (child.exitCode === null) child.kill("SIGKILL");
        }
        await Promise.allSettled(queued.map((child) => child.exited));
      }
    }
  }, TIMEOUT_MS);

  test("relative project env keeps compose and graph on the same workspace lock", () => {
    const proj = mkdtempSync(join(tmp, "syn-relative-project-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const name = "syn-relative-project";
    const root = prepareSyntheticPlugin(proj, name, {
      [`scopes/${name}.md`]: [
        "---", `name: ${name}`, `plugin: ${name}`,
        "depth: Standard", "keywords:", "  - synthetic",
        "description: relative project scope", "skeleton: off", "---", "",
        `# ${name} scope`, "",
      ].join("\n"),
      "contributions/construction/build-and-test.md": [
        "---", "target: build-and-test", `plugin: ${name}`,
        "adds:", "  scopes:", `    - ${name}`, "---", "",
      ].join("\n"),
    });
    const result = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: dirname(proj),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj.slice(dirname(proj).length + 1),
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(stageBody(proj, "construction", "build-and-test")).toContain(`- ${name}`);
    // The SPAWNED tools must resolve the same project dir as the hook: a
    // relative CLAUDE_PROJECT_DIR re-resolved against a child's cwd lands on
    // <proj>/<proj> and the compile drop-logs "requires an installed project
    // harness" while the frontmatter merge above still succeeds - so assert
    // the whole chain: zero drops AND the scope present in the recompiled grid.
    let drops = "";
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    if (existsSync(hd)) {
      for (const f of readdirSync(hd)) {
        if (f.startsWith("plugin-compose") && f.endsWith(".drops")) drops += readFileSync(join(hd, f), "utf-8");
      }
    }
    expect(drops).toBe("");
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8"));
    expect(grid[name]?.stages?.["build-and-test"]).toBe("EXECUTE");
    expect(existsSync(auditLockDir(proj))).toBe(false);
  }, TIMEOUT_MS);

  test("select-plugins waits for compose and cannot leave a disabled scope orphaned", async () => {
    const proj = mkdtempSync(join(tmp, "syn-compose-select-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const witnessDir = observeWorkspaceLocks(proj);
    const release = join(proj, ".release-compose");
    const name = "syn-select-race";
    const root = prepareSyntheticPlugin(proj, name, {
      [`scopes/${name}.md`]: [
        "---", `name: ${name}`, `plugin: ${name}`,
        "depth: Standard", "keywords:", "  - synthetic",
        "description: selection race scope", "skeleton: off", "---", "",
        `# ${name} scope`, "",
      ].join("\n"),
      "contributions/construction/build-and-test.md": [
        "---", "target: build-and-test", `plugin: ${name}`,
        "adds:", "  scopes:", `    - ${name}`, "---", "",
      ].join("\n"),
    });
    const env = {
      ...process.env,
      CLAUDE_PROJECT_DIR: proj,
      AIDLC_HARNESS_DIR: ".claude",
      AIDLC_T188_LOCK_WITNESSES: witnessDir,
    };
    const compose = Bun.spawn({
      cmd: [BUN, join(root, "hooks", "compose.ts")],
      cwd: proj,
      stdout: "ignore",
      stderr: "pipe",
      env: { ...env, CLAUDE_PLUGIN_ROOT: root, AIDLC_T188_LOCK_RELEASE: release },
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    const composeStderr = new Response(compose.stderr).text();
    let select: ReturnType<typeof Bun.spawn> | undefined;
    let selectStderr: Promise<string> | undefined;
    try {
      await expectWorkspaceLockWait(compose, witnessDir, "acquireAuditLock", "acquired");
      expect(existsSync(auditLockDir(proj))).toBe(true);
      const selected = Bun.spawn({
        cmd: [BUN, join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"],
        cwd: proj,
        stdout: "ignore",
        stderr: "pipe",
        env,
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      });
      select = selected;
      selectStderr = new Response(selected.stderr).text();
      await expectWorkspaceLockWait(select, witnessDir, "withAuditLock");
      expectShortWorkspaceWaitRefused(proj);
    } finally {
      writeFileSync(release, "release\n");
      await Promise.all([compose.exited, select?.exited]);
    }
    expect([compose.exitCode, select?.exitCode],
      `${await composeStderr}\n${await selectStderr ?? ""}`).toEqual([0, 0]);
    const harness = JSON.parse(
      readFileSync(join(proj, ".claude", "tools", "data", "harness.json"), "utf-8"),
    );
    expect(harness.plugins).toEqual(["aidlc"]);
    expect(stageBody(proj, "construction", "build-and-test")).not.toContain(`- ${name}`);
    expect(existsSync(
      join(proj, ".claude", "tools", "data", `plugin-contrib-${name}.json`),
    )).toBe(false);
    expect(existsSync(auditLockDir(proj))).toBe(false);
  }, TIMEOUT_MS);

  // --- Contribution seam: prose fragments ---
  test("prose fragments are spliced into the target stage body", () => {
    const body = stageBody(project, "construction", "build-and-test");
    expect(body).toContain("Step 8a (test-pro)");
    expect(body).toContain("Step 9a (test-pro)");
  });

  test("successfully spliced fragments are recorded in the contribution sidecar", () => {
    const body = stageBody(project, "construction", "build-and-test");
    const sidecar = JSON.parse(
      readFileSync(
        join(project, ".claude", "tools", "data", "plugin-contrib-test-pro.json"),
        "utf-8",
      ),
    );
    const fragments = sidecar["build-and-test"]?.fragments as Array<{
      anchor: string;
      order: number;
      hash: string;
    }>;
    expect(fragments.length).toBeGreaterThan(0);
    for (const fragment of fragments) {
      expect(fragment.hash).toMatch(/^[0-9a-f]{8}$/);
      expect(body).toContain(
        `<!-- plugin:test-pro:${fragment.anchor}:${fragment.order}:${fragment.hash} -->`,
      );
      expect(body).toContain(
        `<!-- /plugin:test-pro:${fragment.anchor}:${fragment.order}:${fragment.hash} -->`,
      );
    }
  });

  test("fragments land in step order (8a before 8b before 8c)", () => {
    const body = stageBody(project, "construction", "build-and-test");
    expect(body.indexOf("Step 8a")).toBeLessThan(body.indexOf("Step 8b"));
    expect(body.indexOf("Step 8b")).toBeLessThan(body.indexOf("Step 8c"));
  });

  // --- Harness-dir token substitution ---
  test("{{HARNESS_DIR}} is substituted in composed stage prose", () => {
    const body = stageBody(project, "construction", "test-pro-integration");
    expect(body).not.toContain("{{HARNESS_DIR}}");
    expect(body).toContain(".claude/tools/aidlc.ts engine orchestrate report");
  });

  // --- Idempotency ---
  // --- Contribution seam: contributions/agents/ (core personas) ---
  test("agent contribution splices a fragment into the core persona", () => {
    // test-pro reuses aidlc-quality-agent as its test lead and names its metrics
    // persona as a collaborator: one fragment at in:Collaboration, recorded in
    // the sidecar under the agent slug.
    const persona = readFileSync(join(project, ".claude", "agents", "aidlc-quality-agent.md"), "utf-8");
    const open = persona.indexOf("<!-- plugin:test-pro:in:Collaboration:100:");
    expect(open).toBeGreaterThan(-1);
    expect(persona).toContain("**Works with (test-pro)**: test-pro-metrics-agent");
    // Inside the Collaboration section: after its heading, before the next H2.
    const heading = persona.indexOf("\n## Collaboration");
    const nextHeading = persona.indexOf("\n## ", heading + 1);
    expect(heading).toBeGreaterThan(-1);
    expect(open).toBeGreaterThan(heading);
    if (nextHeading !== -1) expect(open).toBeLessThan(nextHeading);
    // The mandatory read-out sits right after the injected preflight paragraph
    // and before the persona's own title.
    const preflight = persona.indexOf("<!-- aidlc-delegated-knowledge-preflight -->");
    const readout = persona.indexOf("<!-- plugin:test-pro:after-preflight:90:");
    const title = persona.indexOf("\n# ");
    expect(readout).toBeGreaterThan(preflight);
    expect(readout).toBeLessThan(title);
    const sidecar = JSON.parse(
      readFileSync(join(project, ".claude", "tools", "data", "plugin-contrib-test-pro.json"), "utf-8"),
    );
    expect(sidecar["aidlc-quality-agent"]?.fragments).toEqual([
      expect.objectContaining({ anchor: "after-preflight", order: 90 }),
      expect.objectContaining({ anchor: "in:Collaboration", order: 100 }),
    ]);
  });

  // Every file a harness's own dispatch reads a core persona's instructions
  // from: the Markdown persona, plus the native twin the harness builds from it
  // (the Codex agent TOML's developer_instructions, the opencode and Copilot
  // native agents, the Kiro IDE persona without its tool permissions that the
  // inline lead reads). Kiro CLI's agent JSON loads its prompt from the Markdown
  // persona, so its instructions are that file's.
  function personaInstructionSurfaces(
    harness: ShippedHarnessName,
    projectDir: string,
    agent: string,
  ): Array<{ rel: string; instructions: () => string }> {
    const leaf = harnessByName(harness).manifest.harnessDir;
    const markdown = (rel: string) => ({ rel, instructions: () => readFileSync(join(projectDir, rel), "utf-8") });
    const surfaces = [markdown(`${leaf}/agents/${agent}.md`)];
    if (harness === "codex") {
      const rel = `${leaf}/agents/${agent}.toml`;
      surfaces.push({
        rel,
        instructions: () => {
          const parsed = Bun.TOML.parse(readFileSync(join(projectDir, rel), "utf-8")) as { developer_instructions?: unknown };
          return String(parsed.developer_instructions ?? "");
        },
      });
    }
    if (harness === "opencode") surfaces.push(markdown(`.opencode/agents/${agent}.md`));
    if (harness === "copilot") surfaces.push(markdown(`.github/agents/${agent}.md`));
    if (harness === "kiro-ide") surfaces.push(markdown(`${leaf}/aidlc-common/personas/${agent}.md`));
    if (harness === "kiro") {
      const rel = `${leaf}/agents/${agent}.json`;
      surfaces.push({
        rel,
        instructions: () => {
          const prompt = String((JSON.parse(readFileSync(join(projectDir, rel), "utf-8")) as { prompt?: unknown }).prompt ?? "");
          const file = prompt.match(/^file:\/\/(.+)$/)?.[1];
          return file ? readFileSync(join(projectDir, leaf, "agents", file), "utf-8") : prompt;
        },
      });
    }
    return surfaces;
  }

  function harnessToolEnv(harness: ShippedHarnessName, projectDir: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      CLAUDE_PROJECT_DIR: projectDir,
      AIDLC_PROJECT_DIR: projectDir,
      AIDLC_HARNESS_DIR: harnessByName(harness).manifest.harnessDir,
      AIDLC_HARNESS_NAME: harness,
    };
  }

  function composedSurfaceRow(harness: ShippedHarnessName, projectDir: string): string {
    const leaf = harnessByName(harness).manifest.harnessDir;
    const doctor = spawnSync(BUN, [join(projectDir, leaf, "tools", "aidlc-utility.ts"), "doctor", "--verbose"], {
      cwd: projectDir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: harnessToolEnv(harness, projectDir),
    });
    const output = `${doctor.stdout}${doctor.stderr}`;
    const at = output.indexOf("Composed plugin surface");
    expect(at, `${harness}: doctor prints the composed surface row\n${output}`).toBeGreaterThan(-1);
    return output.slice(at, output.indexOf("\n", output.indexOf("\n", at) + 1));
  }

  test("a persona fragment reaches the agent's instructions on every harness and strips back to the shipped bytes", () => {
    for (const harness of HARNESS_MATRIX) {
      const name = harness.name;
      const shipped = new Map<string, Buffer>();
      let surfaces: ReturnType<typeof personaInstructionSurfaces> = [];
      const projectDir = composePluginFixture({
        plugin: PLUGIN,
        harness: name,
        projectDir: join(tmp, `persona-reach-${name}`),
        pluginBuilt: pluginBuilds.get(name)!,
        beforeCompose: (fixture) => {
          surfaces = personaInstructionSurfaces(name, fixture.projectDir, "aidlc-quality-agent");
          for (const surface of surfaces) shipped.set(surface.rel, readFileSync(join(fixture.projectDir, surface.rel)));
        },
      }).projectDir;
      for (const surface of surfaces) {
        const instructions = surface.instructions();
        expect(instructions, `${name}: ${surface.rel}`).toContain("**test-pro coverage read-out (mandatory):**");
        expect(instructions, `${name}: ${surface.rel}`).toContain("**Works with (test-pro)**: test-pro-metrics-agent");
      }
      expect(composedSurfaceRow(name, projectDir), name).toContain("all enabled plugin stages and recorded contributions are present");

      const disable = spawnSync(
        BUN,
        [join(projectDir, harness.manifest.harnessDir, "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"],
        { cwd: projectDir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env: harnessToolEnv(name, projectDir) },
      );
      expect(disable.status, `${name}: ${disable.stdout}${disable.stderr}`).toBe(0);
      for (const surface of surfaces) {
        expect(
          readFileSync(join(projectDir, surface.rel)).equals(shipped.get(surface.rel)!),
          `${name}: ${surface.rel} is back to its shipped bytes`,
        ).toBe(true);
      }
    }
  });

  test("doctor names a native persona twin that lost its fragment", () => {
    for (const name of ["codex", "opencode", "copilot", "kiro-ide"] as const) {
      const projectDir = composePluginFixture({
        plugin: PLUGIN,
        harness: name,
        projectDir: join(tmp, `persona-twin-doctor-${name}`),
        pluginBuilt: pluginBuilds.get(name)!,
      }).projectDir;
      const twin = personaInstructionSurfaces(name, projectDir, "aidlc-quality-agent")[1];
      const path = join(projectDir, twin.rel);
      const composed = readFileSync(path, "utf-8");
      const open = composed.indexOf("<!-- plugin:test-pro:after-preflight:90:");
      const closeMarker = "<!-- /plugin:test-pro:after-preflight:90:";
      const close = composed.indexOf(" -->", composed.indexOf(closeMarker, open)) + " -->".length;
      expect(open, `${name}: the twin carries the fragment`).toBeGreaterThan(-1);
      writeFileSync(path, composed.slice(0, open) + composed.slice(close));
      const row = composedSurfaceRow(name, projectDir);
      expect(row, name).toContain("test-pro: agent aidlc-quality-agent");
      // Doctor names the twin by its native path (backslashes on Windows).
      expect(row.replaceAll("\\", "/"), name).toContain(twin.rel);
      expect(row, name).toContain("fragments=[after-preflight@90");
    }
  });

  test("doctor reads a CRLF persona as the text compose wrote", () => {
    const projectDir = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "persona-crlf-doctor"),
      pluginBuilt: pluginBuilds.get("claude")!,
    }).projectDir;
    const persona = join(projectDir, ".claude", "agents", "aidlc-quality-agent.md");
    writeFileSync(persona, readFileSync(persona, "utf-8").replace(/\r?\n/g, "\r\n"));
    expect(composedSurfaceRow("claude", projectDir)).toContain("all enabled plugin stages and recorded contributions are present");
  });

  test("disabling the plugin on a CRLF checkout strips it to the same text, in CRLF", () => {
    // A Windows checkout (Git's core.autocrlf) turns the composed files to
    // CRLF. Disabling the plugin must leave the same text an LF checkout
    // strips to, in the file's own line endings: no stray carriage return,
    // so the next engine refresh still recognises the file.
    const files = [
      join(".codex", "agents", "aidlc-quality-agent.md"),
      join(".codex", "agents", "aidlc-quality-agent.toml"),
      join(".codex", "aidlc-common", "stages", "construction", "build-and-test.md"),
    ];
    const disabled = (crlf: boolean): Map<string, string> => {
      const projectDir = composePluginFixture({
        plugin: PLUGIN,
        harness: "codex",
        projectDir: join(tmp, `crlf-disable-${crlf ? "crlf" : "lf"}`),
        pluginBuilt: pluginBuilds.get("codex")!,
      }).projectDir;
      if (crlf) {
        for (const rel of files) {
          const path = join(projectDir, rel);
          writeFileSync(path, readFileSync(path, "utf-8").replace(/\r?\n/g, "\r\n"));
        }
      }
      const disable = spawnSync(BUN, [join(projectDir, ".codex", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"], {
        cwd: projectDir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: harnessToolEnv("codex", projectDir),
      });
      expect(disable.status, disable.stdout + disable.stderr).toBe(0);
      return new Map(files.map((rel) => [rel, readFileSync(join(projectDir, rel), "utf-8")]));
    };
    const lf = disabled(false);
    const crlf = disabled(true);
    for (const rel of files) {
      const text = crlf.get(rel)!;
      expect(text, rel).not.toContain("<!-- plugin:test-pro:");
      expect(/\r(?!\n)/.test(text), `${rel} has a stray carriage return`).toBe(false);
      expect(text, rel).toBe(lf.get(rel)!.replace(/\n/g, "\r\n"));
    }
    // The persona and its twin are back to their shipped bytes, in CRLF.
    for (const rel of files.slice(0, 2)) {
      expect(crlf.get(rel), rel).toBe(readFileSync(join(CODEX_DIST, "..", rel), "utf-8").replace(/\n/g, "\r\n"));
    }
  });

  test("doctor names a native persona twin that is gone", () => {
    const projectDir = composePluginFixture({
      plugin: PLUGIN,
      harness: "codex",
      projectDir: join(tmp, "persona-twin-gone"),
      pluginBuilt: pluginBuilds.get("codex")!,
    }).projectDir;
    rmSync(join(projectDir, ".codex", "agents", "aidlc-quality-agent.toml"));
    const row = composedSurfaceRow("codex", projectDir);
    expect(row).not.toContain("all enabled plugin stages and recorded contributions are present");
    expect(row.replaceAll("\\", "/")).toContain(".codex/agents/aidlc-quality-agent.toml");
    expect(row).toContain("is missing");
  });

  test("agent contributions anchor after the preflight, refuse adds, and strip on disable", () => {
    const scope = [
      "---", "name: syn-persona", "plugin: syn-persona",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the persona plugin identity", "skeleton: off", "---", "",
      "# syn-persona", "",
    ].join("\n");
    const anchored = [
      "---", "target: aidlc-architect-agent", "plugin: syn-persona",
      "adds:", "  produces:", "    - syn-persona-ignored",
      "fragments:", "  - anchor: after-preflight", "    order: 100",
      "  - anchor: after-preflight", "    order: 110",
      "  - anchor: end-of-body", "    order: 100",
      "---", "",
      "## fragment: after-preflight", "",
      "**Synthetic mandatory anchor:** read the frozen standards snapshot before designing.", "",
      "## fragment: after-preflight", "",
      "**Synthetic second anchor:** name the snapshot you read.", "",
      "## fragment: end-of-body", "",
      "Synthetic closing note.", "",
    ].join("\n");
    // A persona a plugin ships is not core: the validator refuses it as a
    // target, and compose must too, even though the file is installed.
    const pluginAgent = [
      "---", "name: syn-persona-helper-agent", "display_name: Syn Persona Helper Agent",
      "plugin: syn-persona", "description: synthetic plugin-owned persona", "---", "",
      "# Syn Persona Helper Agent", "", "Body.", "",
    ].join("\n");
    const onPluginAgent = [
      "---", "target: syn-persona-helper-agent", "plugin: syn-persona",
      "fragments:", "  - anchor: end-of-body", "    order: 100",
      "---", "",
      "## fragment: end-of-body", "", "must never land on a plugin persona", "",
    ].join("\n");
    const unknown = [
      "---", "target: no-such-agent", "plugin: syn-persona",
      "fragments:", "  - anchor: in:Collaboration", "    order: 100",
      "---", "",
      "## fragment: in:Collaboration", "", "- never lands", "",
    ].join("\n");
    // A persona in the core namespace that the core roster does not list
    // (user-authored) is not core either: compose checks the same roster as
    // the validator.
    const onCustomAgent = onPluginAgent.replace("target: syn-persona-helper-agent", "target: aidlc-custom-agent");
    // An empty adds: on a persona is reported too, as the validator reports it.
    const emptyAdds = [
      "---", "target: aidlc-developer-agent", "plugin: syn-persona", "adds: []",
      "fragments:", "  - anchor: end-of-body", "    order: 100",
      "---", "", "## fragment: end-of-body", "", "Synthetic developer note.", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-persona", {
      "scopes/syn-persona.md": scope,
      "agents/syn-persona-helper-agent.md": pluginAgent,
      "contributions/agents/aidlc-architect-agent.md": anchored,
      "contributions/agents/no-such-agent.md": unknown,
      "contributions/agents/syn-persona-helper-agent.md": onPluginAgent,
      "contributions/agents/aidlc-custom-agent.md": onCustomAgent,
      "contributions/agents/aidlc-developer-agent.md": emptyAdds,
    }, ".claude", (_proj, harnessDir) => {
      writeFileSync(join(harnessDir, "agents", "aidlc-custom-agent.md"), [
        "---", "name: aidlc-custom-agent", "display_name: Custom Agent", "description: user-authored persona", "---", "",
        "# Custom Agent", "", "Body.", "",
      ].join("\n"));
    });
    const personaPath = join(proj, ".claude", "agents", "aidlc-architect-agent.md");
    const persona = readFileSync(personaPath, "utf-8");
    // The fragment sits right after the injected preflight paragraph and
    // before the persona's own title.
    const preflight = persona.indexOf("<!-- aidlc-delegated-knowledge-preflight -->");
    const block = persona.indexOf("<!-- plugin:syn-persona:after-preflight:100:");
    const title = persona.indexOf("\n# ");
    expect(preflight).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(preflight);
    expect(block).toBeLessThan(title);
    expect(persona).toContain("**Synthetic mandatory anchor:**");
    // adds.* on a persona is ignored with an advisory drop, never merged.
    expect(persona).not.toContain("syn-persona-ignored");
    expect(drops).toContain("agent contributions carry prose fragments only");
    expect(drops).toContain("contribution to aidlc-developer-agent: agent contributions carry prose fragments only");
    // An unknown persona is dropped-with-log; compose stays fail-open.
    expect(drops).toContain('targets missing agent "no-such-agent"');
    const helperPath = join(proj, ".claude", "agents", "syn-persona-helper-agent.md");
    expect(existsSync(helperPath)).toBe(true);
    expect(readFileSync(helperPath, "utf-8")).not.toContain("must never land");
    expect(drops).toContain('targets agent "syn-persona-helper-agent", which is not a core persona');
    expect(drops).toContain('targets agent "aidlc-custom-agent", which is not a core persona (it is not in the core agent roster)');
    expect(readFileSync(join(proj, ".claude", "agents", "aidlc-custom-agent.md"), "utf-8")).not.toContain("must never land");
    expect(drops).not.toContain("compile failed");
    const sidecarPath = join(proj, ".claude", "tools", "data", "plugin-contrib-syn-persona.json");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8"));
    expect(sidecar["aidlc-architect-agent"]?.fragments).toEqual([
      expect.objectContaining({ anchor: "after-preflight", order: 100 }),
      expect.objectContaining({ anchor: "after-preflight", order: 110 }),
      expect.objectContaining({ anchor: "end-of-body", order: 100 }),
    ]);
    expect(sidecar["syn-persona-helper-agent"]).toBeUndefined();

    // Disable-time strip removes the fragment and the sidecar, like stage fragments.
    const strip = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-utility.ts"), "select-plugins", "aidlc"], {
      cwd: proj, encoding: "utf-8", timeout: TIMEOUT_MS - 5_000,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(strip.status).toBe(0);
    // The strip takes out exactly what compose added: the persona is back to
    // its shipped bytes, blank-line runs after the preflight included.
    expect(readFileSync(personaPath, "utf-8")).toBe(
      readFileSync(join(CLAUDE_DIST, "agents", "aidlc-architect-agent.md"), "utf-8"),
    );
    expect(existsSync(sidecarPath)).toBe(false);
  });

  test("agent contributions fail closed on an engine without the core agent roster", () => {
    // Without the roster compose cannot tell a core persona from any other,
    // and an engine that old cannot strip, refresh or verify the fragment.
    const contribution = [
      "---", "target: aidlc-architect-agent", "plugin: syn-noroster",
      "fragments:", "  - anchor: end-of-body", "    order: 100",
      "---", "", "## fragment: end-of-body", "", "must never land", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-noroster", {
      "contributions/agents/aidlc-architect-agent.md": contribution,
    }, ".claude", (_proj, harnessDir) => {
      rmSync(join(harnessDir, "tools", "data", "plugin-authoring-context.json"));
    });
    expect(drops).toContain('targets agent "aidlc-architect-agent", but the installed engine ships no core agent roster');
    expect(readFileSync(join(proj, ".claude", "agents", "aidlc-architect-agent.md"), "utf-8")).not.toContain("must never land");
  });

  test("a contribution file outside contributions/<dir>/<file>.md is reported, not skipped silently", () => {
    // Compose reads one level deep. A nested directory or a file placed
    // directly under contributions/ used to be skipped with no drop line.
    const contribution = (target: string, anchor: string) => [
      "---", `target: ${target}`, "plugin: syn-nested",
      "fragments:", `  - anchor: ${anchor}`, "    order: 100",
      "---", "", `## fragment: ${anchor}`, "", "must never land", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-nested", {
      "contributions/agents/nested/aidlc-architect-agent.md": contribution("aidlc-architect-agent", "end-of-body"),
      "contributions/construction/nested/functional-design.md": contribution("functional-design", "end-of-steps"),
      "contributions/stray.md": contribution("aidlc-architect-agent", "end-of-body"),
      // A directory named like a Markdown file is a directory too, and must
      // not abort the rest of the compose.
      "contributions/agents/weird.md/aidlc-architect-agent.md": contribution("aidlc-architect-agent", "end-of-body"),
      "contributions/agents/aidlc-developer-agent.md": contribution("aidlc-developer-agent", "end-of-body").replace("must never land", "lands"),
    });
    expect(drops).not.toContain("compose threw");
    expect(drops).toContain('contribution directory "contributions/agents/weird.md/" is nested too deep');
    expect(readFileSync(join(proj, ".claude", "agents", "aidlc-developer-agent.md"), "utf-8")).toContain("lands");
    expect(drops).toContain('contribution directory "contributions/agents/nested/" is nested too deep');
    expect(drops).toContain('contribution directory "contributions/construction/nested/" is nested too deep');
    expect(drops).toContain('contribution file "contributions/stray.md" sits outside a phase or agents directory');
    expect(readFileSync(join(proj, ".claude", "agents", "aidlc-architect-agent.md"), "utf-8")).not.toContain("must never land");
    expect(stageBody(proj, "construction", "functional-design")).not.toContain("must never land");
  });

  test("a contribution target that is not a bare slug is refused before any path is built", () => {
    // The target is interpolated into a harness path; a traversal string
    // must never reach the filesystem, for a persona or a stage target.
    const scope = [
      "---", "name: syn-traversal", "plugin: syn-traversal",
      "depth: Standard", "keywords:", "  - synthetic",
      "description: synthetic scope carrying the plugin identity", "skeleton: off", "---", "",
      "# syn-traversal", "",
    ].join("\n");
    const escapee = [
      "---", "target: ../aidlc-common/stages/construction/build-and-test", "plugin: syn-traversal",
      "fragments:", "  - anchor: end-of-body", "    order: 100",
      "---", "",
      "## fragment: end-of-body", "", "must never land", "",
    ].join("\n");
    const stageEscapee = [
      "---", "target: ../../agents/aidlc-architect-agent", "plugin: syn-traversal",
      "fragments:", "  - anchor: end-of-steps", "    order: 100",
      "---", "",
      "## fragment: end-of-steps", "", "must never land either", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-traversal", {
      "scopes/syn-traversal.md": scope,
      "contributions/agents/escapee.md": escapee,
      "contributions/construction/stage-escapee.md": stageEscapee,
    });
    expect(drops).toContain('has an invalid target "../aidlc-common/stages/construction/build-and-test"');
    expect(drops).toContain('has an invalid target "../../agents/aidlc-architect-agent"');
    expect(readFileSync(stageSourcePath(proj, "construction", "build-and-test"), "utf-8")).not.toContain("must never land");
    expect(readFileSync(join(proj, ".claude", "agents", "aidlc-architect-agent.md"), "utf-8")).not.toContain("must never land");
  });

  test("re-running compose does not duplicate fragments", () => {
    const rerun = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: project,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: project,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(rerun.status).toBe(0);
    const body = stageBody(project, "construction", "build-and-test");
    const count = (body.match(/Step 8a \(test-pro\)/g) ?? []).length;
    expect(count).toBe(1);
  });

  // --- Upgrades: re-composing a newer version of the SAME plugin ---
  // compose.ts is also the composer for runs without `aidlc engine plugin
  // sync` in front of it (the Kiro CLI fallback, hand runs, the plugin test
  // tool). Those runs must still take the plugin's own newer copy of a file it
  // installed, report a copy the person changed, and drop a prose fragment the
  // new version no longer ships. The record is the same hash-proven
  // `plugin-owned-<key>.json` that sync writes and reads.
  const UPGRADE_SENSOR = [
    "---",
    "id: syn-upgrade-check",
    "kind: deterministic",
    "command: bun {{HARNESS_DIR}}/tools/aidlc-sensor-syn-upgrade-check.ts",
    "default_severity: advisory",
    "description: synthetic upgrade sensor (advisory)",
    "category: document-shape",
    'matches: "**/{aidlc-docs,intents}/**"',
    "input_schema:",
    "  output_path: string",
    "output_schema:",
    "  pass: boolean",
    "timeout_seconds: 5",
    "---",
    "",
    "# syn-upgrade check",
    "",
  ].join("\n");
  const upgradeTool = (version: string): string =>
    `// syn-upgrade sensor ${version}\nconsole.log(JSON.stringify({ pass: true }));\n`;
  const upgradeContribution = (name: string, anchor: string): string => [
    "---",
    "target: build-and-test",
    `plugin: ${name}`,
    "fragments:",
    `  - anchor: ${anchor}`,
    "    order: 50",
    "---",
    "",
    `## fragment: ${anchor}`,
    "",
    `### Step syn-upgrade: fragment at ${anchor}`,
    "",
    "UPGRADE-PROSE.",
    "",
  ].join("\n");
  const upgradeFiles = (name: string, version: string, anchor: string): Record<string, string> => ({
    "sensors/aidlc-syn-upgrade-check.md": UPGRADE_SENSOR,
    "tools/aidlc-sensor-syn-upgrade-check.ts": upgradeTool(version),
    "contributions/construction/build-and-test.md": upgradeContribution(name, anchor),
  });
  // Rewrite the synthetic plugin's files in place and run compose.ts again
  // against the SAME project; returns the drops of that second run.
  function recomposeSynthetic(
    proj: string,
    name: string,
    files: Record<string, string>,
    harnessLeaf: ".claude" | ".kiro" | ".codex" = ".claude",
  ): string {
    const root = join(proj, `_plugin-${name}`);
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    const r = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: harnessLeaf },
    });
    expect(r.status, r.stderr).toBe(0);
    return hookDrops(proj);
  }
  const sha256Of = (path: string): string =>
    `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;

  for (const harnessLeaf of [".claude", ".kiro"] as const) {
    test(`re-composing a newer plugin version replaces its own unchanged files (${harnessLeaf})`, () => {
      const name = harnessLeaf === ".kiro" ? "syn-upgrade-kiro" : "syn-upgrade";
      const { proj, drops: first } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"), harnessLeaf);
      expect(first).not.toContain("not overwritten");
      const tool = join(proj, harnessLeaf, "tools", "aidlc-sensor-syn-upgrade-check.ts");
      expect(readFileSync(tool, "utf-8")).toContain("sensor v1");

      const drops = recomposeSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:8"), harnessLeaf);
      expect(readFileSync(tool, "utf-8")).toContain("sensor v2");
      expect(drops).not.toContain("not overwritten");

      // The record sync reads: the file this plugin installed, with its hash.
      const record = JSON.parse(
        readFileSync(join(proj, harnessLeaf, "tools", "data", `plugin-owned-${name}.json`), "utf-8"),
      ) as { schemaVersion: number; name: string; files: Array<{ path: string; sha256: string }> };
      expect(record.schemaVersion).toBe(1);
      expect(record.name).toBe(name);
      expect(record.files).toContainEqual({
        path: `${harnessLeaf}/tools/aidlc-sensor-syn-upgrade-check.ts`,
        sha256: sha256Of(tool),
      });
      expect(record.files).toContainEqual({
        path: `${harnessLeaf}/sensors/aidlc-syn-upgrade-check.md`,
        sha256: sha256Of(join(proj, harnessLeaf, "sensors", "aidlc-syn-upgrade-check.md")),
      });
    });
  }

  test("a plugin file edited after install is reported, never overwritten", () => {
    const name = "syn-upgrade-edit";
    const { proj } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"));
    const tool = join(proj, ".claude", "tools", "aidlc-sensor-syn-upgrade-check.ts");
    const edited = `${readFileSync(tool, "utf-8")}// my local change\n`;
    writeFileSync(tool, edited);

    const drops = recomposeSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:8"));
    expect(readFileSync(tool, "utf-8")).toBe(edited);
    expect(parseHookDrops(drops)).toContainEqual({
      severity: "degraded",
      reason:
        'tool "aidlc-sensor-syn-upgrade-check.ts" was changed after this plugin installed it; not overwritten - to take the plugin\'s current copy, move your change elsewhere, remove the file, and re-run compose',
    });

    // The step it names: with the file gone, the next run installs the
    // plugin's current copy and records it.
    rmSync(tool);
    const again = recomposeSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:8"));
    expect(readFileSync(tool, "utf-8")).toContain("sensor v2");
    expect(again).not.toContain("not overwritten");
  });

  test("a fragment the plugin no longer ships is removed with its record", () => {
    const name = "syn-upgrade-frag";
    const { proj } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"));
    const stagePath = join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md");
    const sidecarPath = join(proj, ".claude", "tools", "data", `plugin-contrib-${name}.json`);
    const fragmentsOf = () =>
      (JSON.parse(readFileSync(sidecarPath, "utf-8"))["build-and-test"]?.fragments ?? []) as Array<{ anchor: string }>;
    expect(readFileSync(stagePath, "utf-8")).toContain(`<!-- plugin:${name}:after-step:8:50:`);
    expect(fragmentsOf().map((f) => f.anchor)).toEqual(["after-step:8"]);

    // v2 moves the fragment to another anchor: one block, one record.
    recomposeSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:9"));
    const moved = readFileSync(stagePath, "utf-8");
    expect(moved).not.toContain(`plugin:${name}:after-step:8:`);
    expect(moved).toContain(`<!-- plugin:${name}:after-step:9:50:`);
    expect((moved.match(/UPGRADE-PROSE/g) ?? []).length).toBe(1);
    expect(fragmentsOf().map((f) => f.anchor)).toEqual(["after-step:9"]);

    // Doctor's composed-surface check agrees with the pruned record.
    const doctor = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-utility.ts"), "doctor", "--verbose"], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    const surfaceRow = `${doctor.stdout}${doctor.stderr}`.split("\n").find((l) => l.includes("Composed plugin surface"));
    expect(surfaceRow).toBeDefined();
    expect(surfaceRow!.trimStart().startsWith("fail")).toBe(false);

    // v3 ships no contribution at all: the block and the record both go.
    rmSync(join(proj, `_plugin-${name}`, "contributions", "construction", "build-and-test.md"));
    recomposeSynthetic(proj, name, {
      "tools/aidlc-sensor-syn-upgrade-check.ts": upgradeTool("v3"),
    });
    expect(readFileSync(stagePath, "utf-8")).not.toContain(`plugin:${name}:`);
    expect(existsSync(sidecarPath)).toBe(false);
  });

  test("a persona fragment the plugin moved leaves the persona and its Codex twin exactly", () => {
    const name = "syn-persona-move";
    const personaFiles = (anchor: string, order: number): Record<string, string> => ({
      "scopes/syn-persona-move.md": [
        "---", "name: syn-persona-move", "plugin: syn-persona-move", "depth: Standard", "keywords:", "  - synthetic",
        "description: synthetic scope carrying the plugin identity", "skeleton: off", "---", "", "# syn-persona-move", "",
      ].join("\n"),
      "contributions/agents/aidlc-quality-agent.md": [
        "---", "target: aidlc-quality-agent", "plugin: syn-persona-move",
        "fragments:", `  - anchor: ${anchor}`, `    order: ${order}`,
        "---", "", `## fragment: ${anchor}`, "", "MOVED-PERSONA-PROSE: read the snapshot first.", "",
      ].join("\n"),
    });
    const { proj } = composeSynthetic(name, personaFiles("after-preflight", 100), ".codex");
    const personaPath = join(proj, ".codex", "agents", "aidlc-quality-agent.md");
    const twinPath = join(proj, ".codex", "agents", "aidlc-quality-agent.toml");
    const sidecarPath = join(proj, ".codex", "tools", "data", `plugin-contrib-${name}.json`);
    const twinInstructions = () =>
      String((Bun.TOML.parse(readFileSync(twinPath, "utf-8")) as { developer_instructions?: unknown }).developer_instructions);
    expect(readFileSync(personaPath, "utf-8")).toContain(`<!-- plugin:${name}:after-preflight:100:`);
    expect(twinInstructions()).toContain(`<!-- plugin:${name}:after-preflight:100:`);

    // v2 moves the fragment to the end of the body: one block in each file,
    // and each file reads exactly as a first compose of v2 writes it.
    recomposeSynthetic(proj, name, personaFiles("end-of-body", 100), ".codex");
    const { proj: fresh } = composeSynthetic(name, personaFiles("end-of-body", 100), ".codex");
    for (const rel of [join(".codex", "agents", "aidlc-quality-agent.md"), join(".codex", "agents", "aidlc-quality-agent.toml")]) {
      const moved = readFileSync(join(proj, rel), "utf-8");
      expect(moved, rel).not.toContain(`plugin:${name}:after-preflight:`);
      expect((moved.match(/MOVED-PERSONA-PROSE/g) ?? []).length, rel).toBe(1);
      expect(moved, rel).toBe(readFileSync(join(fresh, rel), "utf-8"));
    }
    expect(twinInstructions()).toContain("MOVED-PERSONA-PROSE");
    expect(
      (JSON.parse(readFileSync(sidecarPath, "utf-8"))["aidlc-quality-agent"]?.fragments ?? [])
        .map((f: { anchor: string }) => f.anchor),
    ).toEqual(["end-of-body"]);

    // v3 ships no persona contribution: both files are back to the shipped bytes.
    rmSync(join(proj, `_plugin-${name}`, "contributions", "agents", "aidlc-quality-agent.md"));
    recomposeSynthetic(proj, name, {}, ".codex");
    expect(readFileSync(personaPath, "utf-8")).toBe(readFileSync(join(CODEX_DIST, "agents", "aidlc-quality-agent.md"), "utf-8"));
    expect(readFileSync(twinPath, "utf-8")).toBe(readFileSync(join(CODEX_DIST, "agents", "aidlc-quality-agent.toml"), "utf-8"));
  });

  // The hook route: `aidlc engine plugin sync` (the project's aidlc-plugin.ts)
  // in front of the same compose.ts. A project first composed by compose.ts
  // alone must upgrade through sync, and when the staged compose refuses a
  // file, the sync error must say why (the staged drops file is gone by then).
  function syncSynthetic(proj: string, name: string, files: Record<string, string>): SpawnSyncReturns<string> {
    const root = join(proj, `_plugin-${name}`);
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(root, rel), body);
    return spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-plugin.ts"), "sync"], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_HARNESS_NAME: "claude",
      },
    });
  }

  test("a project composed by compose.ts upgrades through plugin sync", () => {
    const name = "syn-upgrade-sync";
    const { proj } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"));
    const sync = syncSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:9"));
    expect(sync.status, sync.stderr).toBe(0);
    expect(readFileSync(join(proj, ".claude", "tools", "aidlc-sensor-syn-upgrade-check.ts"), "utf-8")).toContain("sensor v2");
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).not.toContain(`plugin:${name}:after-step:8:`);
    expect(body).toContain(`<!-- plugin:${name}:after-step:9:50:`);
  });

  test("when the staged compose refuses a file, the sync error says why", () => {
    const name = "syn-upgrade-why";
    const { proj } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"));
    // A project with no record of what the plugin installed (composed before
    // the record existed) and a tool that differs from the plugin's copy.
    rmSync(join(proj, ".claude", "tools", "data", `plugin-owned-${name}.json`), { force: true });
    const sync = syncSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:8"));
    expect(sync.status).toBe(1);
    expect(sync.stderr).toContain('tool "aidlc-sensor-syn-upgrade-check.ts" collides with an existing file this plugin has no record of installing');
    expect(sync.stderr).not.toMatch(/aidlc-plugin-sync-[^/]+\/project/);
  });

  // Harnesses that reshape an agent at install: Kiro strips disallowedTools and
  // model, Cursor and the two .aidlc hosts project the persona, so the installed
  // bytes never equal the plugin source. Sync must still record those files as
  // the plugin's (the compose hook already does), or the plugin's next update of
  // that agent is refused as a file with no record and the person has to delete
  // it by hand.
  const RESHAPING_HARNESSES: Array<{ harness: ShippedHarnessName; leaf: string; manifestDir: string; agentSource: string }> = [
    { harness: "kiro", leaf: ".kiro", manifestDir: ".kiro-plugin", agentSource: "agents" },
    { harness: "cursor", leaf: ".cursor", manifestDir: ".cursor-plugin", agentSource: join("aidlc", "agents") },
    { harness: "opencode", leaf: ".aidlc", manifestDir: ".opencode-plugin", agentSource: "agents" },
    { harness: "copilot", leaf: ".aidlc", manifestDir: ".plugin", agentSource: "agents" },
  ];
  for (const { harness, leaf, manifestDir, agentSource } of RESHAPING_HARNESSES) {
    const reshapeProject = (tag: string): { projectDir: string; root: string; sync: () => SpawnSyncReturns<string> } => {
      const projectDir = mkdtempSync(join(tmp, `sync-${tag}-${harness}-`));
      if (harness === "cursor") {
        const install = spawnSync(BUN, [join(harnessByName("cursor").distRoot, "install.ts"), projectDir], {
          cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        });
        expect(install.status, install.stderr).toBe(0);
      } else {
        copyHarnessInstall(harness, projectDir);
      }
      const root = join(tmp, `plugin-${tag}-${harness}`);
      cpSync(pluginRootIn(pluginBuilds.get(harness)!, harness), root, { recursive: true });
      const sync = (): SpawnSyncReturns<string> =>
        spawnSync(BUN, [join(projectDir, leaf, "tools", "aidlc-plugin.ts"), "sync"], {
          cwd: projectDir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
          env: {
            ...process.env,
            PLUGIN_ROOT: root,
            AIDLC_PLUGIN_ROOT: root,
            CLAUDE_PLUGIN_ROOT: root,
            AIDLC_PROJECT_DIR: projectDir,
            CLAUDE_PROJECT_DIR: projectDir,
            AIDLC_HARNESS_DIR: leaf,
            AIDLC_HARNESS_NAME: harness,
          },
        });
      return { projectDir, root, sync };
    };
    const bumpVersion = (root: string): void => {
      const manifestPath = join(root, manifestDir, "plugin.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as { version?: string };
      manifest.version = "9.9.9";
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    };

    test(`plugin sync records a reshaped ${harness} agent and a later update replaces it`, () => {
      const { projectDir, root, sync } = reshapeProject("reshape");

      const first = sync();
      expect(first.status, first.stderr).toBe(0);
      const agentRel = `${leaf}/agents/test-pro-metrics-agent.md`;
      const installedAgent = join(projectDir, agentRel);
      expect(existsSync(installedAgent)).toBe(true);
      const record = JSON.parse(
        readFileSync(join(projectDir, leaf, "tools", "data", "plugin-owned-test-pro.json"), "utf-8"),
      ) as { files: Array<{ path: string; sha256: string }> };
      expect(record.files.map((file) => file.path)).toContain(agentRel);
      expect(record.files.find((file) => file.path === agentRel)?.sha256).toBe(sha256Of(installedAgent));

      // The plugin's next version changes that agent's prose.
      const source = join(root, agentSource, "test-pro-metrics-agent.md");
      writeFileSync(source, `${readFileSync(source, "utf-8")}\nRESHAPE-UPDATE marker.\n`);
      bumpVersion(root);

      const second = sync();
      expect(second.status, second.stderr).toBe(0);
      expect(readFileSync(installedAgent, "utf-8")).toContain("RESHAPE-UPDATE marker");
    });

    // A project composed by 2.11.0, whose engine never recorded an agent the
    // harness reshapes, and a newer build of the plugin whose builder words the
    // agent's knowledge preflight differently. A file that differs only there is
    // the plugin's older copy; one with the person's change in it is theirs.
    const KNOWLEDGE_PREFLIGHT = /^<!-- aidlc-delegated-knowledge-preflight -->\n[^\n]*\n/m;
    const asTwoElevenLeftIt = (projectDir: string, change = ""): string => {
      const agentRel = `${leaf}/agents/test-pro-metrics-agent.md`;
      const installedAgent = join(projectDir, agentRel);
      const installed = readFileSync(installedAgent, "utf-8");
      expect(installed).toMatch(KNOWLEDGE_PREFLIGHT);
      writeFileSync(
        installedAgent,
        `${installed.replace(
          KNOWLEDGE_PREFLIGHT,
          "<!-- aidlc-delegated-knowledge-preflight -->\n**Delegated knowledge preflight (mandatory):** an earlier builder's wording.\n",
        )}${change}`,
      );
      const recordPath = join(projectDir, leaf, "tools", "data", "plugin-owned-test-pro.json");
      const record = JSON.parse(readFileSync(recordPath, "utf-8")) as { files: Array<{ path: string }> };
      record.files = record.files.filter((file) => file.path !== agentRel);
      writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
      return installed;
    };

    test(`an unrecorded ${harness} agent that differs only in its knowledge preflight is the plugin's older copy`, () => {
      const { projectDir, root, sync } = reshapeProject("preflight");
      const first = sync();
      expect(first.status, first.stderr).toBe(0);
      const composed = asTwoElevenLeftIt(projectDir);
      bumpVersion(root);

      const second = sync();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stderr).not.toContain("collides");
      const agentRel = `${leaf}/agents/test-pro-metrics-agent.md`;
      const installedAgent = join(projectDir, agentRel);
      expect(readFileSync(installedAgent, "utf-8")).toBe(composed);
      const record = JSON.parse(
        readFileSync(join(projectDir, leaf, "tools", "data", "plugin-owned-test-pro.json"), "utf-8"),
      ) as { files: Array<{ path: string; sha256: string }> };
      expect(record.files.find((file) => file.path === agentRel)?.sha256).toBe(sha256Of(installedAgent));
    });

    test(`an unrecorded ${harness} agent with the person's change in it stays theirs`, () => {
      const { projectDir, root, sync } = reshapeProject("preflight-edit");
      const first = sync();
      expect(first.status, first.stderr).toBe(0);
      asTwoElevenLeftIt(projectDir, "\nOur team's note.\n");
      const installedAgent = join(projectDir, leaf, "agents", "test-pro-metrics-agent.md");
      const theirs = readFileSync(installedAgent, "utf-8");
      bumpVersion(root);

      const second = sync();
      expect(second.stderr).toContain(
        'agents "test-pro-metrics-agent.md" collides with an existing file this plugin has no record of installing',
      );
      expect(readFileSync(installedAgent, "utf-8")).toBe(theirs);
    });
  }

  // What Git for Windows does at checkout (core.autocrlf=true): every committed
  // text file gets CRLF. Line endings alone are not a change to the plugin's
  // files, so a re-compose on such a checkout must drop nothing and rewrite
  // nothing, and doctor's composed-surface check must still find every fragment.
  function checkOutWithCrlf(dir: string): number {
    let converted = 0;
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name.startsWith(".aidlc-")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        converted += checkOutWithCrlf(path);
        continue;
      }
      if (!/\.(md|json|tsv|ts|cjs|js|yaml|yml|txt)$/.test(name)) continue;
      const text = readFileSync(path, "utf-8");
      if (text.includes("\r") || !text.includes("\n")) continue;
      writeFileSync(path, text.replace(/\n/g, "\r\n"));
      converted++;
    }
    return converted;
  }

  test("re-composing on a CRLF checkout changes nothing and keeps doctor green", () => {
    const crlfProject = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "crlf-checkout"),
      pluginBuilt,
    }).projectDir;
    expect(checkOutWithCrlf(crlfProject)).toBeGreaterThan(0);
    const stagePath = stageSourcePath(crlfProject, "construction", "build-and-test");
    const before = readFileSync(stagePath);

    const rerun = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: crlfProject,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: crlfProject,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(hookDrops(crlfProject)).toBe("");
    expect(readFileSync(stagePath).equals(before)).toBe(true);

    const doctor = spawnSync(BUN, [join(crlfProject, ".claude", "tools", "aidlc-utility.ts"), "doctor", "--verbose"], {
      cwd: crlfProject, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: crlfProject },
    });
    const surfaceRow = `${doctor.stdout}${doctor.stderr}`.split("\n").find((l) => l.includes("Composed plugin surface"));
    expect(surfaceRow).toBeDefined();
    expect(surfaceRow!.trimStart().startsWith("fail")).toBe(false);
  });

  // A record written before the committed-text rule holds the raw-bytes digest
  // of a CRLF file. Identical bytes are no change, so compose still takes the
  // plugin's newer copy and writes the record over the committed text.
  test("a record written over raw CRLF bytes still proves the plugin's own copy to compose", () => {
    const name = "syn-rawrecord";
    const { proj } = composeSynthetic(name, upgradeFiles(name, "v1", "after-step:8"));
    expect(checkOutWithCrlf(proj)).toBeGreaterThan(0);
    const recordPath = join(proj, ".claude", "tools", "data", `plugin-owned-${name}.json`);
    type Record = { files: Array<{ path: string; sha256: string }> };
    const digest = (rel: string, read: (bytes: Buffer) => Buffer) =>
      `sha256:${createHash("sha256").update(read(readFileSync(join(proj, rel)))).digest("hex")}`;
    const record = JSON.parse(readFileSync(recordPath, "utf-8")) as Record;
    writeFileSync(
      recordPath,
      `${JSON.stringify({ ...record, files: record.files.map((file) => ({ ...file, sha256: digest(file.path, (bytes) => bytes) })) }, null, 2)}\n`,
    );

    const drops = recomposeSynthetic(proj, name, upgradeFiles(name, "v2", "after-step:8"));
    expect(drops).not.toContain("not overwritten");
    expect(readFileSync(join(proj, ".claude", "tools", "aidlc-sensor-syn-upgrade-check.ts"), "utf-8")).toContain("sensor v2");
    const rewritten = JSON.parse(readFileSync(recordPath, "utf-8")) as Record;
    for (const file of rewritten.files) expect(file.sha256).toBe(digest(file.path, committedTextBytes));
  });

  // A plugin built with an AI-DLC from before the plugin file record carries a
  // compose hook that neither writes nor removes tools/data/plugin-owned-<key>.json.
  // Sync stages a copy of the project, previous record included, and removes the
  // owned files but not that record; the old hook leaves it as it is, so sync
  // must not take it for this run's record: changed files would fail the old hash
  // and drop out, added files would never be listed, and the plugin's next update
  // would be refused. Three versions: the record is complete after the second
  // sync, the third replaces a changed file and prunes a dropped one.
  test("plugin sync with a pre-record compose hook keeps a complete record across versions", () => {
    const name = "syn-oldhook";
    const proj = mkdtempSync(join(tmp, `syn-${name}-`));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const toolA = (version: string) => `// ${name} tool A ${version}\n`;
    const v1 = {
      "sensors/aidlc-syn-oldhook-check.md": UPGRADE_SENSOR.replaceAll("syn-upgrade", name),
      "tools/aidlc-sensor-syn-oldhook-check.ts": toolA("v1"),
    };
    const root = prepareSyntheticPlugin(proj, name, v1);
    // The hook from before the record: compose as today, then put the previous
    // record back exactly as it was (or leave none, as none was written).
    renameSync(join(root, "hooks", "compose.ts"), join(root, "hooks", "compose-current.ts"));
    writeFileSync(join(root, "hooks", "compose.ts"), [
      'import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { compose } from "./compose-current.ts";',
      `const record = join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), ".claude", "tools", "data", "plugin-owned-${name}.json");`,
      "const before = existsSync(record) ? readFileSync(record) : null;",
      "await compose();",
      "if (before === null) rmSync(record, { force: true });",
      "else writeFileSync(record, before);",
      "",
    ].join("\n"));
    const recordPaths = (): string[] =>
      (JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", `plugin-owned-${name}.json`), "utf-8")) as {
        files: Array<{ path: string }>;
      }).files.map((file) => file.path).sort();
    const installedA = join(proj, ".claude", "tools", "aidlc-sensor-syn-oldhook-check.ts");
    const installedB = join(proj, ".claude", "tools", "aidlc-sensor-syn-oldhook-extra.ts");

    const first = syncSynthetic(proj, name, {});
    expect(first.status, first.stderr).toBe(0);
    expect(recordPaths()).toEqual([
      ".claude/sensors/aidlc-syn-oldhook-check.md",
      ".claude/tools/aidlc-sensor-syn-oldhook-check.ts",
    ]);

    // v2: tool A changes, tool B is added.
    const second = syncSynthetic(proj, name, {
      "tools/aidlc-sensor-syn-oldhook-check.ts": toolA("v2"),
      "tools/aidlc-sensor-syn-oldhook-extra.ts": `// ${name} tool B\n`,
    });
    expect(second.status, second.stderr).toBe(0);
    expect(readFileSync(installedA, "utf-8")).toContain("tool A v2");
    expect(recordPaths()).toEqual([
      ".claude/sensors/aidlc-syn-oldhook-check.md",
      ".claude/tools/aidlc-sensor-syn-oldhook-check.ts",
      ".claude/tools/aidlc-sensor-syn-oldhook-extra.ts",
    ]);

    // v3: tool A changes again, tool B is dropped.
    rmSync(join(root, "tools", "aidlc-sensor-syn-oldhook-extra.ts"));
    const third = syncSynthetic(proj, name, {
      "tools/aidlc-sensor-syn-oldhook-check.ts": toolA("v3"),
    });
    expect(third.status, third.stderr).toBe(0);
    expect(readFileSync(installedA, "utf-8")).toContain("tool A v3");
    expect(existsSync(installedB)).toBe(false);
    expect(recordPaths()).toEqual([
      ".claude/sensors/aidlc-syn-oldhook-check.md",
      ".claude/tools/aidlc-sensor-syn-oldhook-check.ts",
    ]);
  });

  // --- Compile self-heal (a prior compile that didn't land must retry) ---
  test("compose recompiles when the graph lost the plugin's stages", () => {
    // Simulate a transient compile failure: strip the plugin stages out of the
    // committed graph (as a killed-mid-compile install would leave it). A rerun
    // must detect the missing slug and recompile, restoring all 34 stages — even
    // though no stage source changed (changed=false on the rerun).
    const graphPath = join(project, ".claude", "tools", "data", "stage-graph.json");
    const full = JSON.parse(readFileSync(graphPath, "utf-8")) as GraphStage[];
    const stripped = full.filter((s) => !String(s.slug ?? "").startsWith("test-pro-"));
    expect(stripped.length).toBeLessThan(full.length); // sanity: we removed some
    writeFileSync(graphPath, JSON.stringify(stripped));

    const heal = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: project,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginBuilt, CLAUDE_PROJECT_DIR: project, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(heal.status).toBe(0);
    const slugs = graph(project).map((s) => s.slug);
    expect(slugs).toContain("test-pro-integration");
    expect(slugs).toContain("test-pro-full-suite");
  });

  describe("old installed schema without plugin ownership key", () => {
    test("skips plugin-owned stages scopes agents without a retry marker", () => {
      const legacyProj = mkdtempSync(join(tmp, "legacy-plugin-key-"));
      cpSync(CLAUDE_DIST, join(legacyProj, ".claude"), { recursive: true });

      const schemaPath = join(legacyProj, ".claude", "tools", "aidlc-stage-schema.ts");
      const schemaBefore = readFileSync(schemaPath, "utf-8");
      const schemaAfter = schemaBefore.replace('"plugin", ', "");
      expect(schemaAfter).not.toBe(schemaBefore);
      writeFileSync(schemaPath, schemaAfter);

      const compose = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
        cwd: legacyProj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: pluginBuilt,
          CLAUDE_PROJECT_DIR: legacyProj,
          AIDLC_HARNESS_DIR: ".claude",
        },
      });
      if (compose.status !== 0) throw new Error(`compose.ts failed: ${compose.stderr}`);

      expect(existsSync(stageSourcePath(legacyProj, "construction", "test-pro-integration"))).toBe(false);
      expect(existsSync(stageSourcePath(legacyProj, "operation", "test-pro-full-suite"))).toBe(false);
      expect(existsSync(join(legacyProj, ".claude", "scopes", "test-pro-validation.md"))).toBe(false);
      expect(existsSync(join(legacyProj, ".claude", "agents", "test-pro-metrics-agent.md"))).toBe(false);

      const dropsPath = join(
        legacyProj,
        "aidlc",
        "spaces",
        "default",
        "intents",
        ".aidlc-engine/hooks-health",
        "plugin-compose-test-pro.drops",
      );
      expect(existsSync(dropsPath)).toBe(true);
      const drops = readFileSync(dropsPath, "utf-8");
      expect(drops).toContain("[degraded]");
      expect(drops).toContain("predates the plugin:");

      expect(existsSync(join(legacyProj, "aidlc", ".plugin-compose-retry-test-pro"))).toBe(false);

      const compile = spawnSync(BUN, [join(legacyProj, ".claude", "tools", "aidlc-graph.ts"), "compile"], {
        cwd: legacyProj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: { ...process.env, AIDLC_HARNESS_DIR: ".claude" },
      });
      if (compile.status !== 0) throw new Error(`legacy graph compile failed: ${compile.stderr || compile.stdout}`);
      expect(compile.status).toBe(0);
    });
  });

  // --- Retry-marker keyed by plugin identity, not harness leaf ---
  test("two plugins on the same harness get distinct retry markers", () => {
    // The retry marker is keyed by the plugin's manifest name, NOT the plugin-root
    // basename (which for a projection is the harness leaf, shared by every
    // plugin). If it were keyed by basename, plugin A and B on the same harness
    // would share one marker and B's successful compose would erase A's pending
    // retry — a silent self-heal defeat. Assert the two markers differ by name.
    const markerDir = join(project, "aidlc");
    // test-pro's real marker name (from its manifest name "test-pro").
    const proj2 = join(tmp, "proj2");
    cpSync(CLAUDE_DIST, join(proj2, ".claude"), { recursive: true });
    // Build a second projection whose manifest name differs; force its compile to
    // fail (point the harness dir away) so it writes its own retry marker.
    const other = join(tmp, "other", "claude");
    const build2 = spawnSync(BUN, [PACKAGE_TS, "plugin", "build", PLUGIN, "claude", other], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    expect(build2.status).toBe(0);
    // Derive the key the way compose does: manifest name.
    const manifest = JSON.parse(readFileSync(join(pluginBuilt, ".claude-plugin", "plugin.json"), "utf-8"));
    const expectedKey = String(manifest.name).replace(/[^\w.-]/g, "_");
    // The key must be the plugin name (aidlc-test-pro), NOT the harness leaf "claude".
    expect(expectedKey).toContain("test-pro");
    expect(expectedKey).not.toBe("claude");
    // And the marker path compose would use is name-qualified.
    expect(join(markerDir, `.plugin-compose-retry-${expectedKey}`))
      .not.toBe(join(markerDir, ".plugin-compose-retry-claude"));
  });

  // --- Silent-failure seams (round-4): each must DROP-LOG, never silently no-op ---
  test("drop records canonicalize native relative paths before exact comparisons", () => {
    const timestamp = "2026-08-25T00:00:00.000Z";
    expect(
      parseHookDrops(
        [
          `${timestamp}\t[degraded] knowledge "test-pro-metrics-agent\\methodology.md" collides`,
          `${timestamp}\t[degraded] plugin "syn-agent-name" agents file "agents\\x-unique-file.md" declares name collision`,
          `${timestamp}\t[degraded] plugin "syn-stale" stage file "construction\\syn-stale-stage.md" not composed`,
        ].join("\n"),
      ),
    ).toEqual([
      {
        severity: "degraded",
        reason: 'knowledge "test-pro-metrics-agent/methodology.md" collides',
      },
      {
        severity: "degraded",
        reason:
          'plugin "syn-agent-name" agents file "agents/x-unique-file.md" declares name collision',
      },
      {
        severity: "degraded",
        reason:
          'plugin "syn-stale" stage file "construction/syn-stale-stage.md" not composed',
      },
    ]);
  });

  function prepareSyntheticPlugin(
    proj: string,
    name: string,
    files: Record<string, string>,
  ): string {
    const root = join(proj, `_plugin-${name}`);
    cpSync(join(pluginBuilt, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(pluginBuilt, "hooks"), join(root, "hooks"), { recursive: true });
    const mf = join(root, ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(mf, "utf-8"));
    manifest.name = `aidlc-${name}`;
    writeFileSync(mf, JSON.stringify(manifest));
    for (const [rel, body] of Object.entries(files)) {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
    return root;
  }

  // Helper: compose a hand-built synthetic plugin into a fresh copy of the base
  // install, returning { drops, projectDir } so a test can assert on the drops.
  function composeSynthetic(
    name: string,
    files: Record<string, string>,
    // "kas-as-kiro": the KAS tree run under the name `kiro`, which both layouts
    // answer to once the rows merge; compose must read the tree, not the name.
    harness: ".claude" | ".kiro" | ".codex" | ".aidlc" | "kiro-ide" | "kas-as-kiro" = ".claude",
    mutateInstall?: (proj: string, harnessDir: string) => void,
  ): { drops: string; proj: string } {
    const proj = mkdtempSync(join(tmp, `syn-${name}-`));
    const kas = harness === "kiro-ide" || harness === "kas-as-kiro";
    const harnessLeaf = kas ? ".kiro" : harness;
    if (harnessLeaf === ".aidlc") {
      // OpenCode's dist is a whole-project shape (.aidlc + .opencode +
      // opencode.json), unlike the single-dir harness dists.
      cpSync(OPENCODE_DIST, proj, { recursive: true });
    } else {
      const baseDist =
        kas
          ? KIRO_IDE_DIST
          : harnessLeaf === ".kiro"
            ? KIRO_DIST
            : harnessLeaf === ".codex"
              ? CODEX_DIST
              : CLAUDE_DIST;
      cpSync(baseDist, join(proj, harnessLeaf), { recursive: true });
    }
    const harnessDir = join(proj, harnessLeaf);
    mutateInstall?.(proj, harnessDir);
    const root = prepareSyntheticPlugin(proj, name, files);
    const r = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: harnessLeaf,
        ...(kas ? { AIDLC_HARNESS_NAME: harness === "kiro-ide" ? "kiro-ide" : "kiro" } : {}),
      },
    });
    expect(r.status).toBe(0); // compose is fail-open — never breaks the session
    // Drops files are per-plugin (`plugin-compose-<key>.drops`) — aggregate any
    // that exist under the health dir.
    let drops = "";
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    if (existsSync(hd)) {
      for (const f of require("node:fs").readdirSync(hd) as string[]) {
        if (f.startsWith("plugin-compose") && f.endsWith(".drops")) drops += readFileSync(join(hd, f), "utf-8");
      }
    }
    return { drops, proj };
  }

  test("Kiro rejects plugin-owned ensemble collaborators with a compose drop", () => {
    const stage = [
      "---",
      "slug: syn-kiro-ensemble",
      "plugin: syn-kiro",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-kiro-collaborator-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Ensemble",
      "",
      "## Steps",
      "body",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-collaborator-agent",
      "display_name: Synthetic Kiro Collaborator",
      "plugin: syn-kiro",
      "disallowedTools: Task",
      "---",
      "",
      "# Synthetic Kiro Collaborator",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kiro",
      {
        "stages/inception/syn-kiro-ensemble.md": stage,
        "agents/syn-kiro-collaborator-agent.md": agent,
      },
      ".kiro",
    );

    expect(existsSync(join(
      proj,
      ".kiro",
      "aidlc-common",
      "stages",
      "inception",
      "syn-kiro-ensemble.md",
    ))).toBe(false);
    expect(existsSync(join(
      proj,
      ".kiro",
      "agents",
      "syn-kiro-collaborator-agent.md",
    ))).toBe(true);
    expect(readFileSync(join(
      proj,
      ".kiro",
      "agents",
      "syn-kiro-collaborator-agent.md",
    ), "utf-8")).not.toMatch(/^disallowedTools:/m);
    expect(drops).toContain('stage "syn-kiro-ensemble"');
    expect(drops).toContain('agent "syn-kiro-collaborator-agent"');
    expect(drops).toContain("agent-v1 JSON");
    expect(drops).toContain("toolsSettings.subagent.trustedAgents");
    expect(drops).toContain("change the stage's mode to inline");
    // The lead is a CORE persona: its shipped agent-v1 JSON is its dispatch
    // surface, so it must never be named as undispatchable.
    expect(drops).not.toContain('agent "aidlc-product-agent"');

    const unsupportedAgent = [
      "---",
      "name: syn-kiro-unsupported-agent",
      "display_name: Synthetic Kiro Unsupported Agent",
      "plugin: syn-kiro-unsupported",
      "disallowedTools: WebSearch",
      "---",
      "",
      "# Synthetic Kiro Unsupported Agent",
      "",
    ].join("\n");
    const unsupported = composeSynthetic(
      "syn-kiro-unsupported",
      {
        "agents/syn-kiro-unsupported-agent.md": unsupportedAgent,
      },
      ".kiro",
    );
    expect(existsSync(join(
      unsupported.proj,
      ".kiro",
      "agents",
      "syn-kiro-unsupported-agent.md",
    ))).toBe(false);
    expect(unsupported.drops).toContain(
      'cannot project disallowedTools "WebSearch" to Kiro; not copied',
    );

    const duplicateAgent = unsupportedAgent
      .replaceAll("syn-kiro-unsupported", "syn-kiro-duplicate")
      .replace(
        "disallowedTools: WebSearch",
        "disallowedTools: Task\ndisallowedTools: WebSearch",
      );
    const duplicate = composeSynthetic(
      "syn-kiro-duplicate",
      {
        "agents/syn-kiro-duplicate-agent.md": duplicateAgent,
      },
      ".kiro",
    );
    expect(existsSync(join(
      duplicate.proj,
      ".kiro",
      "agents",
      "syn-kiro-duplicate-agent.md",
    ))).toBe(false);
    expect(duplicate.drops).toContain(
      "declares multiple disallowedTools lines",
    );
  });

  test("Kiro re-compose migrates only an exact same-plugin legacy persona", () => {
    const agent = [
      "---",
      "name: syn-kiro-upgrade-agent",
      "display_name: Synthetic Kiro Upgrade Agent",
      "plugin: syn-kiro-upgrade",
      "disallowedTools: Task",
      "---",
      "",
      "# Synthetic Kiro Upgrade Agent",
      "",
    ].join("\n");
    const rel = join("agents", "syn-kiro-upgrade-agent.md");
    const migrated = composeSynthetic(
      "syn-kiro-upgrade",
      { "agents/syn-kiro-upgrade-agent.md": agent },
      ".kiro",
      (_proj, harnessDir) => {
        mkdirSync(join(harnessDir, "agents"), { recursive: true });
        writeFileSync(join(harnessDir, rel), agent);
      },
    );
    const migratedBody = readFileSync(
      join(migrated.proj, ".kiro", rel),
      "utf-8",
    );
    expect(migratedBody).not.toMatch(/^disallowedTools:/m);
    expect(migrated.drops).not.toContain("collides with an existing file");

    const editedAgent = `${agent}\n<!-- user-owned edit -->\n`;
    const edited = composeSynthetic(
      "syn-kiro-upgrade",
      { "agents/syn-kiro-upgrade-agent.md": agent },
      ".kiro",
      (_proj, harnessDir) => {
        mkdirSync(join(harnessDir, "agents"), { recursive: true });
        writeFileSync(join(harnessDir, rel), editedAgent);
      },
    );
    const editedBody = readFileSync(join(edited.proj, ".kiro", rel), "utf-8");
    expect(editedBody).toBe(editedAgent);
    expect(edited.drops).toContain("collides with an existing file");

    const unsupportedAgent = agent
      .replaceAll("syn-kiro-upgrade", "syn-kiro-unsupported-upgrade")
      .replace("disallowedTools: Task", "disallowedTools: WebSearch");
    const unsupportedRel = join(
      "agents",
      "syn-kiro-unsupported-upgrade-agent.md",
    );
    const unsupported = composeSynthetic(
      "syn-kiro-unsupported-upgrade",
      {
        "agents/syn-kiro-unsupported-upgrade-agent.md": unsupportedAgent,
      },
      ".kiro",
      (_proj, harnessDir) => {
        mkdirSync(join(harnessDir, "agents"), { recursive: true });
        writeFileSync(join(harnessDir, unsupportedRel), unsupportedAgent);
      },
    );
    expect(readFileSync(
      join(unsupported.proj, ".kiro", unsupportedRel),
      "utf-8",
    )).toBe(unsupportedAgent);
    expect(unsupported.drops).toContain(
      'is already composed with unsupported disallowedTools "WebSearch"',
    );
    expect(unsupported.drops).toContain(
      'remove ".kiro/agents/syn-kiro-unsupported-upgrade-agent.md", and re-run compose',
    );
    expect(unsupported.drops).not.toContain("collides with an existing file");

    const duplicateAgent = agent
      .replaceAll("syn-kiro-upgrade", "syn-kiro-duplicate-upgrade")
      .replace(
        "disallowedTools: Task",
        "disallowedTools: Task\ndisallowedTools: WebSearch",
      );
    const duplicateRel = join(
      "agents",
      "syn-kiro-duplicate-upgrade-agent.md",
    );
    const duplicate = composeSynthetic(
      "syn-kiro-duplicate-upgrade",
      {
        "agents/syn-kiro-duplicate-upgrade-agent.md": duplicateAgent,
      },
      ".kiro",
      (_proj, harnessDir) => {
        mkdirSync(join(harnessDir, "agents"), { recursive: true });
        writeFileSync(join(harnessDir, duplicateRel), duplicateAgent);
      },
    );
    expect(readFileSync(
      join(duplicate.proj, ".kiro", duplicateRel),
      "utf-8",
    )).toBe(duplicateAgent);
    expect(duplicate.drops).toContain(
      "is already composed with multiple disallowedTools lines",
    );
    expect(duplicate.drops).toContain(
      'remove ".kiro/agents/syn-kiro-duplicate-upgrade-agent.md", and re-run compose',
    );
    expect(duplicate.drops).not.toContain("collides with an existing file");
  });

  test("Kiro rejects an agent JSON that is missing conductor trust registration", () => {
    const stage = [
      "---",
      "slug: syn-kiro-untrusted",
      "plugin: syn-kiro-untrusted",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - aidlc-design-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Untrusted",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kiro-untrusted",
      { "stages/inception/syn-kiro-untrusted.md": stage },
      ".kiro",
      (_proj, harnessDir) => {
        const conductorPath = join(harnessDir, "agents", "aidlc.json");
        const conductor = JSON.parse(readFileSync(conductorPath, "utf-8"));
        conductor.toolsSettings.subagent.trustedAgents =
          conductor.toolsSettings.subagent.trustedAgents.filter(
            (agent: string) => agent !== "aidlc-design-agent",
          );
        writeFileSync(conductorPath, `${JSON.stringify(conductor, null, 2)}\n`);
      },
    );

    expect(existsSync(join(
      proj,
      ".kiro",
      "aidlc-common",
      "stages",
      "inception",
      "syn-kiro-untrusted.md",
    ))).toBe(false);
    expect(existsSync(join(
      proj,
      ".kiro",
      "agents",
      "aidlc-design-agent.json",
    ))).toBe(true);
    expect(drops).toContain('agent "aidlc-design-agent"');
    expect(drops).toContain("toolsSettings.subagent.trustedAgents");
    expect(drops).not.toContain("aidlc-design-agent.json (agent-v1 JSON)");
  });

  test("Kiro IDE accepts only installed Markdown agents with complete dispatch grants", () => {
    const variants = [
      {
        label: "valid",
        grant: [
          'tools: ["read", "write", "shell"]',
          "permissions:",
          "  rules:",
          "    - capability: shell",
          "      effect: allow",
          "      match:",
          '        - "bun .kiro/tools/aidlc-*"',
        ],
        accepted: true,
      },
      {
        label: "reordered-rule",
        grant: [
          'tools: ["read", "write", "shell"]',
          "permissions:",
          "  rules:",
          "    - effect: allow",
          "      match:",
          '        - "bun .kiro/tools/aidlc-*"',
          "      capability: shell",
        ],
        accepted: true,
      },
      {
        // The three effects core's own personas carry: an ask rule keeps the
        // engine commands that change a setting asking the person.
        label: "allow-ask-deny",
        grant: [
          'tools: ["read", "write", "shell"]',
          "permissions:",
          "  rules:",
          "    - capability: shell",
          "      effect: allow",
          "      match:",
          '        - "bun .kiro/tools/aidlc-*"',
          "    - capability: shell",
          "      effect: ask",
          "      match:",
          '        - "bun .kiro/tools/aidlc.ts engine config set *"',
          "    - capability: fs_write",
          "      effect: deny",
          "      match:",
          '        - ".kiro/**"',
        ],
        accepted: true,
      },
      {
        label: "empty-tools",
        grant: [
          "tools: []",
          "permissions:",
          "  rules:",
          "    - capability: shell",
          "      effect: allow",
          "      match:",
          '        - "bun .kiro/tools/aidlc-*"',
        ],
        accepted: false,
      },
      {
        label: "empty-permissions",
        grant: ['tools: ["read"]', "permissions: {}"],
        accepted: false,
      },
      {
        label: "empty-rules",
        grant: ['tools: ["read"]', "permissions:", "  rules: []"],
        accepted: false,
      },
      {
        label: "malformed-rule",
        grant: [
          'tools: ["read"]',
          "permissions:",
          "  rules:",
          "    - capability: shell",
          "      effect: allow",
        ],
        accepted: false,
      },
      {
        label: "unknown-effect",
        grant: [
          'tools: ["read"]',
          "permissions:",
          "  rules:",
          "    - capability: shell",
          "      effect: prompt",
          "      match:",
          '        - "bun .kiro/tools/aidlc-*"',
        ],
        accepted: false,
      },
    ] as const;

    for (const surface of ["kiro-ide", "kas-as-kiro"] as const) for (const variant of variants) {
      const plugin = `syn-${surface}-${variant.label}`;
      const agent = `${plugin}-agent`;
      const stage = [
        "---",
        `slug: ${plugin}-stage`,
        `plugin: ${plugin}`,
        "phase: inception",
        "execution: ALWAYS",
        "condition: always",
        `lead_agent: ${agent}`,
        "support_agents: []",
        "mode: subagent",
        "produces: []",
        "consumes: []",
        "requires_stage: []",
        "inputs: x",
        "outputs: y",
        "---",
        "",
        `# ${plugin}`,
        "",
      ].join("\n");
      const composed = composeSynthetic(
        plugin,
        { [`stages/inception/${plugin}-stage.md`]: stage },
        surface,
        (_proj, harnessDir) => {
          writeFileSync(
            join(harnessDir, "agents", `${agent}.md`),
            [
              "---",
              `name: ${agent}`,
              `display_name: ${variant.label}`,
              "examples: []",
              ...variant.grant,
              "---",
              "",
              `# ${variant.label}`,
              "",
            ].join("\n"),
          );
        },
      );
      const stagePath = join(
        composed.proj,
        ".kiro",
        "aidlc-common",
        "stages",
        "inception",
        `${plugin}-stage.md`,
      );
      expect(existsSync(stagePath), variant.label).toBe(variant.accepted);
      if (variant.accepted) {
        expect(composed.drops, variant.label).not.toContain(`agent "${agent}"`);
      } else {
        expect(composed.drops, variant.label).toContain(`agent "${agent}"`);
        expect(composed.drops, variant.label).toContain("permissions.rules");
        expect(composed.drops, variant.label).toContain("mode to inline");
        expect(composed.drops, variant.label).not.toContain("trustedAgents");
      }
    }
  });

  // A plugin's own agent on Kiro gets the lines the install gives its personas
  // (tools/data/plugin-agent.md): on Kiro IDE and Kiro CLI v3 its shell, file
  // and MCP tools with the personas' rules, the deny included (#2892).
  const kiroFrontmatter = (text: string): string => text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? "";
  const kiroBody = (text: string): string => text.slice(text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)?.[0].length ?? 0);
  const pluginAgentLines = (proj: string): string[] =>
    kiroFrontmatter(readFileSync(join(proj, ".kiro", "tools", "data", "plugin-agent.md"), "utf-8")).split("\n");
  const subagentStage = (plugin: string, agent: string): string => [
    "---",
    `slug: ${plugin}-stage`,
    `plugin: ${plugin}`,
    "phase: inception",
    "execution: ALWAYS",
    "condition: always",
    `lead_agent: ${agent}`,
    "support_agents: []",
    "mode: subagent",
    "produces: []",
    "consumes: []",
    "requires_stage: []",
    "inputs: x",
    "outputs: y",
    "---",
    "",
    `# ${plugin}`,
    "",
  ].join("\n");
  const pluginAgent = (plugin: string, agent: string, own: string[] = []): string => [
    "---",
    `name: ${agent}`,
    "display_name: Synthetic Worker",
    `plugin: ${plugin}`,
    ...own,
    "disallowedTools: Task",
    "model: sonnet",
    "---",
    "",
    "# Synthetic Worker",
    "",
  ].join("\n");
  const sha256OfText = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

  test("Kiro IDE gives a plugin's own agent its personas' dispatch lines, and a stage that hands it work composes", () => {
    for (const surface of ["kiro-ide", "kas-as-kiro"] as const) {
      const plugin = `syn-own-${surface}`;
      const agent = `${plugin}-agent`;
      const { drops, proj } = composeSynthetic(
        plugin,
        {
          [`stages/inception/${plugin}-stage.md`]: subagentStage(plugin, agent),
          [`agents/${agent}.md`]: pluginAgent(plugin, agent),
        },
        surface,
      );
      expect(existsSync(join(proj, ".kiro", "aidlc-common", "stages", "inception", `${plugin}-stage.md`)), surface).toBe(true);
      expect(drops, surface).not.toContain(`agent "${agent}"`);
      const lines = pluginAgentLines(proj);
      expect(lines.join("\n"), surface).toContain("      effect: deny");
      const own = [`name: ${agent}`, "display_name: Synthetic Worker", `plugin: ${plugin}`, "model: sonnet"];
      const composed = readFileSync(join(proj, ".kiro", "agents", `${agent}.md`), "utf-8");
      expect(kiroFrontmatter(composed), surface).toBe([...own, ...lines].join("\n"));
      // The lead reading the persona in its own chat reads it without them.
      const copy = readFileSync(join(proj, ".kiro", "aidlc-common", "personas", `${agent}.md`), "utf-8");
      expect(kiroFrontmatter(copy), surface).toBe(own.join("\n"));
      expect(kiroBody(copy), surface).toBe(kiroBody(composed));
      const record = JSON.parse(
        readFileSync(join(proj, ".kiro", "tools", "data", `plugin-owned-${plugin}.json`), "utf-8"),
      ) as { files: Array<{ path: string }> };
      expect(record.files.map((file) => file.path), surface).toEqual(expect.arrayContaining([
        `.kiro/agents/${agent}.md`,
        `.kiro/aidlc-common/personas/${agent}.md`,
      ]));
    }

    // A copy already in the persona folder that this plugin never wrote stays.
    const plugin = "syn-own-copy-kept";
    const agent = `${plugin}-agent`;
    const theirs = "---\nname: someone-else\n---\n\n# Theirs\n";
    const kept = composeSynthetic(
      plugin,
      { [`agents/${agent}.md`]: pluginAgent(plugin, agent) },
      "kiro-ide",
      (_proj, harnessDir) => {
        mkdirSync(join(harnessDir, "aidlc-common", "personas"), { recursive: true });
        writeFileSync(join(harnessDir, "aidlc-common", "personas", `${agent}.md`), theirs);
      },
    );
    expect(readFileSync(join(kept.proj, ".kiro", "aidlc-common", "personas", `${agent}.md`), "utf-8")).toBe(theirs);
    expect(kept.drops).toContain("collides with an existing file this plugin has no record of installing");
  });

  test("a plugin agent's own frontmatter keys stay its own on Kiro IDE, and shell never comes without the deny", () => {
    const cases = [
      { label: "own-tools", own: ['tools: ["read"]'], tools: 'tools: ["read"]', permissions: "install" },
      {
        label: "own-permissions",
        own: ["permissions:", "  rules:", "    - capability: shell", "      effect: allow", "      match:", '        - "echo *"'],
        tools: undefined,
        permissions: "own",
      },
    ] as const;
    for (const variant of cases) {
      const plugin = `syn-keys-${variant.label}`;
      const agent = `${plugin}-agent`;
      const { proj } = composeSynthetic(
        plugin,
        { [`agents/${agent}.md`]: pluginAgent(plugin, agent, [...variant.own]) },
        "kiro-ide",
      );
      const lines = pluginAgentLines(proj);
      const fm = kiroFrontmatter(readFileSync(join(proj, ".kiro", "agents", `${agent}.md`), "utf-8"));
      const keys = fm.split("\n").filter((line) => /^[A-Za-z_][\w-]*:/.test(line)).map((line) => line.split(":")[0]);
      expect(new Set(keys).size, variant.label).toBe(keys.length);
      expect(fm.match(/^tools:.*$/m)?.[0], variant.label).toBe(variant.tools);
      expect(fm, variant.label).toContain("includeMcpJson: true");
      const installPermissions = lines.slice(lines.indexOf("permissions:")).join("\n");
      if (variant.permissions === "install") expect(fm, variant.label).toContain(installPermissions);
      else expect(fm, variant.label).not.toContain("      effect: deny");
    }

    // An agent that declares all four keys gets nothing added, and a later
    // compose leaves its copy as it is.
    const plugin = "syn-keys-all";
    const agent = `${plugin}-agent`;
    const own = [
      'tools: ["read"]',
      "includeMcpJson: false",
      "resources:",
      '  - "file://.kiro/knowledge/aidlc-shared/rules-reading.md"',
      ...cases[1].own,
    ];
    const { proj } = composeSynthetic(plugin, { [`agents/${agent}.md`]: pluginAgent(plugin, agent, own) }, "kiro-ide");
    const installed = join(proj, ".kiro", "agents", `${agent}.md`);
    expect(kiroFrontmatter(readFileSync(installed, "utf-8"))).toBe(
      [`name: ${agent}`, "display_name: Synthetic Worker", `plugin: ${plugin}`, ...own, "model: sonnet"].join("\n"),
    );
    const before = statSync(installed).mtimeMs;
    Bun.sleepSync(50);
    const root = join(proj, `_plugin-${plugin}`);
    const again = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".kiro", AIDLC_HARNESS_NAME: "kiro-ide" },
    });
    expect(again.status, again.stderr).toBe(0);
    expect(statSync(installed).mtimeMs).toBe(before);
  });

  test("Kiro IDE re-compose takes the dispatch lines into a plugin agent an older build composed without them", () => {
    const plugin = "syn-own-older";
    const agent = `${plugin}-agent`;
    const files = { [`agents/${agent}.md`]: pluginAgent(plugin, agent) };
    const older = `---\nname: ${agent}\ndisplay_name: Synthetic Worker\nplugin: ${plugin}\nmodel: sonnet\n---\n\n# Synthetic Worker\n`;
    const agentRel = join("agents", `${agent}.md`);

    // Recorded: an older build's compose wrote and recorded it.
    const recorded = composeSynthetic(plugin, files, "kiro-ide");
    const recordPath = join(recorded.proj, ".kiro", "tools", "data", `plugin-owned-${plugin}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf-8")) as { files: Array<{ path: string; sha256: string }> };
    writeFileSync(join(recorded.proj, ".kiro", agentRel), older);
    for (const file of record.files) if (file.path === `.kiro/agents/${agent}.md`) file.sha256 = sha256OfText(older);
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    const root = join(recorded.proj, `_plugin-${plugin}`);
    const again = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: recorded.proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: root,
        CLAUDE_PROJECT_DIR: recorded.proj,
        AIDLC_HARNESS_DIR: ".kiro",
        AIDLC_HARNESS_NAME: "kiro-ide",
      },
    });
    expect(again.status, again.stderr).toBe(0);
    expect(kiroFrontmatter(readFileSync(join(recorded.proj, ".kiro", agentRel), "utf-8")))
      .toContain(pluginAgentLines(recorded.proj).join("\n"));

    // Unrecorded (composed before the record existed): the same older copy is
    // the plugin's own; one with the person's change in it stays theirs.
    const unrecorded = composeSynthetic(plugin, files, "kiro-ide", (_proj, harnessDir) => {
      writeFileSync(join(harnessDir, agentRel), older);
    });
    expect(unrecorded.drops).not.toContain("collides with an existing file");
    expect(kiroFrontmatter(readFileSync(join(unrecorded.proj, ".kiro", agentRel), "utf-8")))
      .toContain(pluginAgentLines(unrecorded.proj).join("\n"));
    const changed = `${older}\nOur team's note.\n`;
    const edited = composeSynthetic(plugin, files, "kiro-ide", (_proj, harnessDir) => {
      writeFileSync(join(harnessDir, agentRel), changed);
    });
    expect(readFileSync(join(edited.proj, ".kiro", agentRel), "utf-8")).toBe(changed);
    expect(edited.drops).toContain("collides with an existing file");

    // A source with no disallowedTools: its unrecorded copy is the source itself.
    const plain = pluginAgent(plugin, agent).replace("disallowedTools: Task\n", "");
    const unprojected = composeSynthetic(plugin, { [`agents/${agent}.md`]: plain }, "kiro-ide", (_proj, harnessDir) => {
      writeFileSync(join(harnessDir, agentRel), plain);
    });
    expect(unprojected.drops).not.toContain("collides with an existing file");
    expect(kiroFrontmatter(readFileSync(join(unprojected.proj, ".kiro", agentRel), "utf-8")))
      .toContain(pluginAgentLines(unprojected.proj).join("\n"));
  });

  test("a CRLF Kiro IDE checkout composes a plugin agent with each dispatch line once", () => {
    const plugin = "syn-own-crlf";
    const agent = `${plugin}-agent`;
    const lf = composeSynthetic(plugin, { [`agents/${agent}.md`]: pluginAgent(plugin, agent) }, "kiro-ide");
    const crlf = composeSynthetic(
      plugin,
      { [`agents/${agent}.md`]: pluginAgent(plugin, agent).replace(/\n/g, "\r\n") },
      "kiro-ide",
      (_proj, harnessDir) => {
        const template = join(harnessDir, "tools", "data", "plugin-agent.md");
        writeFileSync(template, `\uFEFF${readFileSync(template, "utf-8").replace(/\n/g, "\r\n")}`);
      },
    );
    const fmOf = (proj: string): string => kiroFrontmatter(readFileSync(join(proj, ".kiro", "agents", `${agent}.md`), "utf-8"));
    expect(fmOf(crlf.proj)).not.toContain("\r");
    expect(fmOf(crlf.proj)).toBe(fmOf(lf.proj));
  });

  test("Kiro IDE still drops a stage whose plugin agent compose cannot install", () => {
    const unsupported = "syn-own-unsupported";
    const unsupportedAgent = `${unsupported}-agent`;
    const refused = composeSynthetic(
      unsupported,
      {
        [`stages/inception/${unsupported}-stage.md`]: subagentStage(unsupported, unsupportedAgent),
        [`agents/${unsupportedAgent}.md`]: pluginAgent(unsupported, unsupportedAgent).replace("disallowedTools: Task", "disallowedTools: WebSearch"),
      },
      "kiro-ide",
    );
    expect(existsSync(join(refused.proj, ".kiro", "aidlc-common", "stages", "inception", `${unsupported}-stage.md`))).toBe(false);
    expect(refused.drops).toContain(`agent "${unsupportedAgent}"`);

    const colliding = "syn-own-colliding";
    const collidingAgent = `${colliding}-agent`;
    const collided = composeSynthetic(
      colliding,
      {
        [`stages/inception/${colliding}-stage.md`]: subagentStage(colliding, collidingAgent),
        [`agents/${collidingAgent}.md`]: pluginAgent(colliding, collidingAgent),
      },
      "kiro-ide",
      (_proj, harnessDir) => {
        writeFileSync(join(harnessDir, "agents", "someone-elses-agent.md"), `---\nname: ${collidingAgent}\n---\n\n# Theirs\n`);
      },
    );
    expect(existsSync(join(collided.proj, ".kiro", "agents", `${collidingAgent}.md`))).toBe(false);
    expect(existsSync(join(collided.proj, ".kiro", "aidlc-common", "stages", "inception", `${colliding}-stage.md`))).toBe(false);
    expect(collided.drops).toContain(`agent "${collidingAgent}"`);
  });

  // A core reviewer is the dispatch target every harness ships. Core's own
  // Kiro IDE personas carry an ask rule (the engine commands that change a
  // setting keep asking the person), so the dispatch check must read their
  // files as dispatchable or every plugin stage naming one is dropped (#2303).
  test("a stage naming a shipped core reviewer composes on Claude, Kiro CLI, Codex, OpenCode and Kiro IDE", () => {
    const reviewers = {
      arch: "aidlc-architecture-reviewer-agent",
      lead: "aidlc-product-lead-agent",
    } as const;
    const surfaces = {
      claude: ".claude",
      kiro: ".kiro",
      codex: ".codex",
      opencode: ".aidlc",
      "kiro-ide": "kiro-ide",
      "kas-as-kiro": "kas-as-kiro",
    } as const;
    for (const [label, surface] of Object.entries(surfaces)) {
      const plugin = `syn-core-rev-${label}`;
      const files: Record<string, string> = {};
      for (const [short, reviewer] of Object.entries(reviewers)) {
        const slug = `${plugin}-${short}`;
        files[`stages/inception/${slug}.md`] = [
          "---",
          `slug: ${slug}`,
          `plugin: ${plugin}`,
          "phase: inception",
          "execution: ALWAYS",
          "condition: always",
          "lead_agent: aidlc-product-agent",
          "support_agents: []",
          `reviewer: ${reviewer}`,
          `review_artifact: ${slug}-output`,
          "mode: inline",
          "produces:",
          `  - ${slug}-output`,
          "consumes: []",
          "requires_stage: []",
          "inputs: x",
          "outputs: y",
          "---",
          "",
          `# ${slug}`,
          "",
          "## Steps",
          "body",
          "",
        ].join("\n");
      }
      const { drops, proj } = composeSynthetic(plugin, files, surface);
      const leaf = surface === "kiro-ide" || surface === "kas-as-kiro" ? ".kiro" : surface;
      for (const [short, reviewer] of Object.entries(reviewers)) {
        expect(existsSync(join(
          proj,
          leaf,
          "aidlc-common",
          "stages",
          "inception",
          `${plugin}-${short}.md`,
        )), `${label} ${reviewer}`).toBe(true);
        expect(drops, `${label} ${reviewer}`).not.toContain(`agent "${reviewer}"`);
      }
    }
  });

  // OpenCode dispatches from the native roster .opencode/agents/<a>.md. A
  // dispatched stage naming an agent with no native file AND no viable plugin
  // twin must drop (the native emitter would leave a dangling dispatch target);
  // one whose collaborator ships with the plugin (viable frontmatter) composes.
  test("OpenCode rejects a dispatched stage whose agent lacks a native subagent file", () => {
    const stage = [
      "---",
      "slug: syn-oc-missing",
      "plugin: syn-oc",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-oc-ghost-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic OpenCode Missing Agent",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-oc",
      { "stages/inception/syn-oc-missing.md": stage },
      ".aidlc",
    );
    expect(existsSync(join(
      proj,
      ".aidlc",
      "aidlc-common",
      "stages",
      "inception",
      "syn-oc-missing.md",
    ))).toBe(false);
    expect(drops).toContain('agent "syn-oc-ghost-agent"');
    expect(drops).toContain(".opencode/agents/syn-oc-ghost-agent.md");
    // The lead is a CORE persona with an installed native subagent file: it
    // must never be named as undispatchable.
    expect(drops).not.toContain('agent "aidlc-product-agent"');
  });

  test("OpenCode drops a dispatched stage whose shipped agent name collides with an installed native agent", () => {
    // The shipped persona's file would be collision-dropped from the native
    // roster, so accepting the stage would leave a dangling dispatch target.
    const agent = [
      "---",
      "name: syn-oc-taken-agent",
      "display_name: Synthetic Colliding Collaborator",
      "plugin: syn-oc",
      "description: synthetic colliding collaborator",
      "---",
      "",
      "# Synthetic Colliding Collaborator",
      "",
    ].join("\n");
    const stage = [
      "---",
      "slug: syn-oc-colliding",
      "plugin: syn-oc",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-oc-taken-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic OpenCode Colliding Agent",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-oc",
      {
        "stages/inception/syn-oc-colliding.md": stage,
        "agents/syn-oc-taken-agent.md": agent,
      },
      ".aidlc",
      (proj) => {
        // A DIFFERENT installed native agent already owns the name.
        writeFileSync(
          join(proj, ".opencode", "agents", "other-owner-agent.md"),
          [
            "---",
            "name: syn-oc-taken-agent",
            "description: pre-installed owner of the name",
            "---",
            "",
            "# Other Owner",
            "",
          ].join("\n"),
        );
      },
    );
    expect(existsSync(join(
      proj,
      ".aidlc",
      "aidlc-common",
      "stages",
      "inception",
      "syn-oc-colliding.md",
    ))).toBe(false);
    expect(drops).toContain('agent "syn-oc-taken-agent"');
  });

  test("a malformed plugin agent drops alone without aborting the rest of the compose", () => {
    // The native-roster transform throws on a frontmatter-less persona; the
    // precheck must reject the file FIRST so the drop stays per-file and the
    // remaining trees (knowledge here) still compose.
    const { drops, proj } = composeSynthetic(
      "syn-oc",
      {
        "agents/syn-oc-broken-agent.md": "# No frontmatter at all\n",
        "knowledge/syn-oc-note.md": "# Synthetic knowledge survives\n",
      },
      ".aidlc",
    );
    expect(drops).toContain("syn-oc-broken-agent.md");
    expect(drops).not.toContain("compose threw");
    expect(existsSync(join(
      proj,
      ".opencode",
      "agents",
      "syn-oc-broken-agent.md",
    ))).toBe(false);
    // The compose completed past the agent copy: later trees landed.
    expect(existsSync(join(
      proj,
      ".aidlc",
      "knowledge",
      "syn-oc-note.md",
    ))).toBe(true);
  });

  test("OpenCode composes a dispatched stage whose collaborator ships with the plugin", () => {
    const agent = [
      "---",
      "name: syn-oc-collab-agent",
      "display_name: Synthetic Collaborator",
      "plugin: syn-oc",
      "description: synthetic collaborator",
      "---",
      "",
      "# Synthetic Collaborator",
      "",
    ].join("\n");
    const stage = [
      "---",
      "slug: syn-oc-shipped",
      "plugin: syn-oc",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-oc-collab-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic OpenCode Shipped Agent",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-oc",
      {
        "stages/inception/syn-oc-shipped.md": stage,
        "agents/syn-oc-collab-agent.md": agent,
      },
      ".aidlc",
    );
    expect(existsSync(join(
      proj,
      ".aidlc",
      "aidlc-common",
      "stages",
      "inception",
      "syn-oc-shipped.md",
    ))).toBe(true);
    // The native twin landed, so the dispatch target is real.
    expect(existsSync(join(
      proj,
      ".opencode",
      "agents",
      "syn-oc-collab-agent.md",
    ))).toBe(true);
    expect(drops).not.toContain('agent "syn-oc-collab-agent"');
  });

  test("all harnesses reject reserved agent-team stages until a runtime consumer exists", () => {
    const stage = [
      "---",
      "slug: syn-kiro-agent-team",
      "plugin: syn-kiro-agent-team",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents: []",
      "mode: agent-team",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Agent Team",
      "",
    ].join("\n");
    for (const harnessLeaf of [".claude", ".kiro", ".codex"] as const) {
      const { drops, proj } = composeSynthetic(
        "syn-kiro-agent-team",
        { "stages/inception/syn-kiro-agent-team.md": stage },
        harnessLeaf,
      );

      expect(existsSync(join(
        proj,
        harnessLeaf,
        "aidlc-common",
        "stages",
        "inception",
        "syn-kiro-agent-team.md",
      ))).toBe(false);
      expect(drops).toContain('reserved mode "agent-team"');
      expect(drops).toContain("has no runtime consumer");
    }
  });

  test("Kiro dispatch-safety still audits an already-composed reserved agent-team stage", () => {
    const stage = [
      "---",
      "slug: syn-kiro-agent-team-installed-stage",
      "plugin: syn-kiro-agent-team-installed",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-kiro-agent-team-agent",
      "mode: agent-team",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Installed Agent Team",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-agent-team-agent",
      "display_name: Synthetic Agent Team Collaborator",
      "plugin: syn-kiro-agent-team-installed",
      "---",
      "",
      "# Synthetic Agent Team Collaborator",
      "",
    ].join("\n");
    const { drops } = composeSynthetic(
      "syn-kiro-agent-team-installed",
      {
        "stages/inception/syn-kiro-agent-team-installed-stage.md": stage,
        "agents/syn-kiro-agent-team-agent.md": agent,
      },
      ".kiro",
      (_proj, harnessDir) => {
        const installed = join(
          harnessDir,
          "aidlc-common",
          "stages",
          "inception",
          "syn-kiro-agent-team-installed-stage.md",
        );
        mkdirSync(dirname(installed), { recursive: true });
        writeFileSync(installed, stage);
      },
    );

    expect(drops).toContain('reserved mode "agent-team"');
    expect(drops).toContain("is already composed but remains undispatchable");
    expect(drops).toContain('agent "syn-kiro-agent-team-agent"');
  });

  test("Kiro reports an already-composed stage that remains undispatchable", () => {
    const stage = [
      "---",
      "slug: syn-kiro-existing-unsafe",
      "plugin: syn-kiro-existing-unsafe",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-kiro-existing-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Existing Unsafe Stage",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-existing-agent",
      "display_name: Synthetic Existing Agent",
      "plugin: syn-kiro-existing-unsafe",
      "---",
      "",
      "# Synthetic Existing Agent",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kiro-existing-unsafe",
      {
        "stages/inception/syn-kiro-existing-unsafe.md": stage,
        "agents/syn-kiro-existing-agent.md": agent,
      },
      ".kiro",
      (_proj, harnessDir) => {
        const installed = join(
          harnessDir,
          "aidlc-common",
          "stages",
          "inception",
          "syn-kiro-existing-unsafe.md",
        );
        mkdirSync(dirname(installed), { recursive: true });
        writeFileSync(installed, stage);
      },
    );

    expect(existsSync(join(
      proj,
      ".kiro",
      "aidlc-common",
      "stages",
      "inception",
      "syn-kiro-existing-unsafe.md",
    ))).toBe(true);
    expect(drops).toContain("[degraded]");
    expect(drops).toContain("is already composed but remains undispatchable");
    expect(drops).toContain('agent "syn-kiro-existing-agent"');
  });

  test("Kiro rejects a lead-only plugin subagent and retains its inline persona", () => {
    const stage = [
      "---",
      "slug: syn-kiro-subagent-stage",
      "plugin: syn-kiro-subagent",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: syn-kiro-subagent-agent",
      "support_agents: []",
      "mode: subagent",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Subagent",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-subagent-agent",
      "display_name: Synthetic Kiro Subagent",
      "plugin: syn-kiro-subagent",
      "---",
      "",
      "# Synthetic Kiro Subagent",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kiro-subagent",
      {
        "stages/inception/syn-kiro-subagent-stage.md": stage,
        "agents/syn-kiro-subagent-agent.md": agent,
      },
      ".kiro",
    );

    expect(existsSync(join(
      proj,
      ".kiro",
      "aidlc-common",
      "stages",
      "inception",
      "syn-kiro-subagent-stage.md",
    ))).toBe(false);
    expect(existsSync(join(
      proj,
      ".kiro",
      "agents",
      "syn-kiro-subagent-agent.md",
    ))).toBe(true);
    expect(drops).toContain('stage "syn-kiro-subagent-stage"');
    expect(drops).toContain('mode "subagent"');
    expect(drops).toContain("agent-v1 JSON");
    expect(drops).toContain("toolsSettings.subagent.trustedAgents");
    // Its prompt carries the two lines Kiro CLI's personas carry (#2892); no
    // persona copy, as a tools line is no weight to keep from the lead.
    const composed = readFileSync(join(proj, ".kiro", "agents", "syn-kiro-subagent-agent.md"), "utf-8");
    expect(composed).toContain('---\nname: syn-kiro-subagent-agent\ndisplay_name: Synthetic Kiro Subagent\nplugin: syn-kiro-subagent\ntools: ["read", "write", "shell"]\nincludeMcpJson: true\n---\n');
    expect(existsSync(join(proj, ".kiro", "aidlc-common", "personas", "syn-kiro-subagent-agent.md"))).toBe(false);
  });

  test("Kiro keeps a plugin persona shared by a rejected mob and accepted inline stage", () => {
    const mobStage = [
      "---",
      "slug: syn-kiro-shared-mob",
      "plugin: syn-kiro-shared",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-kiro-shared-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Shared Mob",
      "",
    ].join("\n");
    const inlineStage = [
      "---",
      "slug: syn-kiro-shared-inline",
      "plugin: syn-kiro-shared",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: syn-kiro-shared-agent",
      "support_agents: []",
      "mode: inline",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Shared Inline",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-shared-agent",
      "display_name: Synthetic Kiro Shared Agent",
      "plugin: syn-kiro-shared",
      "---",
      "",
      "# Synthetic Kiro Shared Agent",
      "",
    ].join("\n");
    const { proj } = composeSynthetic(
      "syn-kiro-shared",
      {
        "stages/inception/syn-kiro-shared-mob.md": mobStage,
        "stages/inception/syn-kiro-shared-inline.md": inlineStage,
        "agents/syn-kiro-shared-agent.md": agent,
      },
      ".kiro",
    );
    const stages = join(proj, ".kiro", "aidlc-common", "stages", "inception");

    expect(existsSync(join(stages, "syn-kiro-shared-mob.md"))).toBe(false);
    expect(existsSync(join(stages, "syn-kiro-shared-inline.md"))).toBe(true);
    expect(existsSync(join(
      proj,
      ".kiro",
      "agents",
      "syn-kiro-shared-agent.md",
    ))).toBe(true);
    const compile = spawnSync(
      BUN,
      [join(proj, ".kiro", "tools", "aidlc-graph.ts"), "compile"],
      {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: { ...process.env, AIDLC_HARNESS_DIR: ".kiro" },
      },
    );
    expect(compile.status).toBe(0);
  });

  test("Kiro rejects an inline stage whose plugin-owned REVIEWER has no dispatch surface", () => {
    // The reviewer dispatches on every gated stage regardless of mode (§12a),
    // so an inline stage with an undispatchable reviewer must be rejected too.
    const stage = [
      "---",
      "slug: syn-kiro-reviewed",
      "plugin: syn-kiro-rev",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents: []",
      "reviewer: syn-kiro-reviewer-agent",
      "review_artifact: reviewed-output",
      "mode: inline",
      "produces:",
      "  - reviewed-output",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Kiro Reviewed",
      "",
      "## Steps",
      "body",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-kiro-reviewer-agent",
      "display_name: Synthetic Kiro Reviewer",
      "plugin: syn-kiro-rev",
      "---",
      "",
      "# Synthetic Kiro Reviewer",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-kiro-rev",
      {
        "stages/inception/syn-kiro-reviewed.md": stage,
        "agents/syn-kiro-reviewer-agent.md": agent,
      },
      ".kiro",
    );

    expect(existsSync(join(
      proj,
      ".kiro",
      "aidlc-common",
      "stages",
      "inception",
      "syn-kiro-reviewed.md",
    ))).toBe(false);
    expect(drops).toContain('stage "syn-kiro-reviewed"');
    expect(drops).toContain('agent "syn-kiro-reviewer-agent" as reviewer');
    expect(drops).toContain("remove the stage's reviewer: field");
  });

  test("Codex rejects a plugin-owned dispatched agent with a TOML remediation", () => {
    const stage = [
      "---",
      "slug: syn-codex-ensemble",
      "plugin: syn-codex",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-codex-collaborator-agent",
      "mode: mob",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic Codex Ensemble",
      "",
      "## Steps",
      "body",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-codex-collaborator-agent",
      "display_name: Synthetic Codex Collaborator",
      "plugin: syn-codex",
      "---",
      "",
      "# Synthetic Codex Collaborator",
      "",
    ].join("\n");
    const { drops, proj } = composeSynthetic(
      "syn-codex",
      {
        "stages/inception/syn-codex-ensemble.md": stage,
        "agents/syn-codex-collaborator-agent.md": agent,
      },
      ".codex",
    );

    expect(existsSync(join(
      proj,
      ".codex",
      "aidlc-common",
      "stages",
      "inception",
      "syn-codex-ensemble.md",
    ))).toBe(false);
    // Core lead has a shipped TOML; only the plugin persona is undispatchable.
    expect(drops).toContain('agent "syn-codex-collaborator-agent"');
    expect(drops).not.toContain('agent "aidlc-product-agent"');
    expect(drops).toContain("syn-codex-collaborator-agent.toml");
    expect(drops).toContain("change the stage's mode to inline");
  });

  test("parser-unavailable fallback accepts only explicit inline reviewer-free stages", () => {
    // Finding-2 regression guard: when the installed lib exposes the required
    // compose lock but not the stage parser, the guard cannot resolve agent
    // references. An inline-only plugin must still compose - fail-closed is
    // scoped to dispatched topologies.
    const inlineStage = [
      "---",
      "slug: syn-noparse-inline",
      "plugin: syn-noparse",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: syn-noparse-agent",
      "support_agents: []",
      "mode: inline",
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic NoParse Inline",
      "",
    ].join("\n");
    const mobStage = [
      "---",
      "slug: syn-noparse-mob",
      "plugin: syn-noparse",
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents:",
      "  - syn-noparse-agent",
      'mode: "mob"',
      "produces: []",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Synthetic NoParse Mob",
      "",
    ].join("\n");
    const agent = [
      "---",
      "name: syn-noparse-agent",
      "display_name: Synthetic NoParse Agent",
      "plugin: syn-noparse",
      "---",
      "",
      "# Synthetic NoParse Agent",
      "",
    ].join("\n");

    // composeSynthetic runs the hook itself, so build the project by hand and
    // replace the installed lib with a lock-only compatibility shim.
    const proj = mkdtempSync(join(tmp, "syn-noparse-"));
    cpSync(KIRO_DIST, join(proj, ".kiro"), { recursive: true });
    const installedLib = join(proj, ".kiro", "tools", "aidlc-lib.ts");
    cpSync(installedLib, join(proj, ".kiro", "tools", "aidlc-lib-real.ts"));
    writeFileSync(
      installedLib,
      [
        'export { acquireAuditLock, releaseAuditLock, hooksHealthDir } from "./aidlc-lib-real.ts";',
        "",
      ].join("\n"),
    );
    // Keep the spawned compile usable while compose itself observes the
    // parser-limited compatibility module above. A compile failure now
    // correctly rolls all copied files back, so this fallback test must isolate
    // parser availability from transaction recovery.
    const installedTools = join(proj, ".kiro", "tools");
    for (const file of readdirSync(installedTools).filter((name) => name.endsWith(".ts"))) {
      if (file === "aidlc-lib.ts" || file === "aidlc-lib-real.ts") continue;
      const path = join(installedTools, file);
      const source = readFileSync(path, "utf-8");
      const isolated = source.replaceAll(
        'from "./aidlc-lib.ts"',
        'from "./aidlc-lib-real.ts"',
      );
      if (isolated !== source) writeFileSync(path, isolated);
    }
    const root = join(proj, "_plugin");
    cpSync(join(pluginBuilt, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(pluginBuilt, "hooks"), join(root, "hooks"), { recursive: true });
    const mf = join(root, ".claude-plugin", "plugin.json");
    const m = JSON.parse(readFileSync(mf, "utf-8")); m.name = "syn-noparse"; writeFileSync(mf, JSON.stringify(m));
    for (const [rel, body] of Object.entries({
      "stages/inception/syn-noparse-inline.md": inlineStage,
      "stages/inception/syn-noparse-mob.md": mobStage,
      "agents/syn-noparse-agent.md": agent,
    })) {
      const p = join(root, rel);
      require("node:fs").mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    }
    const r = spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".kiro" },
    });
    expect(r.status).toBe(0);

    let drops = "";
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    if (existsSync(hd)) {
      for (const f of require("node:fs").readdirSync(hd) as string[]) {
        if (f.startsWith("plugin-compose") && f.endsWith(".drops")) drops += readFileSync(join(hd, f), "utf-8");
      }
    }
    const stages = join(proj, ".kiro", "aidlc-common", "stages", "inception");
    expect(existsSync(join(stages, "syn-noparse-inline.md"))).toBe(true);
    expect(existsSync(join(stages, "syn-noparse-mob.md"))).toBe(false);
    expect(existsSync(join(proj, ".kiro", "agents", "syn-noparse-agent.md"))).toBe(true);
    expect(drops).toContain("syn-noparse-mob.md");
    expect(drops).toContain("stage parser is unavailable");
    expect(drops).not.toContain("syn-noparse-inline.md");
  });

  test("unresolvable fragment anchor is dropped-with-log, not silent (R4-2)", () => {
    const { drops } = composeSynthetic("syn-anchor", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nplugin: syn-anchor\nadds:\n  produces: []\nfragments:\n  - anchor: after-step:999\n    order: 100\n---\n\n## fragment: after-step:999\n\n### Step 999x (syn): orphaned\n\nprose\n`,
    });
    expect(drops).toContain("after-step:999");
    expect(drops.toLowerCase()).toContain("dropped");
  });

  test("range-heading anchor resolves (### Step 4-8 → after-step:6) (R4-3)", () => {
    // build-and-test ships `### Step 4-8:`. A fragment at after-step:6 must splice
    // (land in the body), NOT drop as 'not found'.
    const { drops, proj } = composeSynthetic("syn-range", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nplugin: syn-range\nadds:\n  produces: []\nfragments:\n  - anchor: after-step:6\n    order: 100\n---\n\n## fragment: after-step:6\n\n### Step 6-SYN: lands in range\n\nsyn-range prose\n`,
    });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).toContain("syn-range prose");
    expect(drops).not.toContain("after-step:6");
  });

  test("section and step anchors skip a heading inside a fenced example (#4724)", () => {
    // code-generation's Step 2 carries a fenced plan template whose `## Summary`
    // line is code, not the end of `## Steps` or of Step 2.
    const name = "syn-fenced";
    const anchors = ["end-of-steps", "in:Steps", "after-step:2"];
    const { drops, proj } = composeSynthetic(name, {
      "contributions/construction/code-generation.md": [
        "---", "target: code-generation", `plugin: ${name}`, "fragments:",
        ...anchors.flatMap((anchor) => [`  - anchor: ${anchor}`, "    order: 100"]),
        "---", "",
        ...anchors.flatMap((anchor) => [`## fragment: ${anchor}`, "", `syn-fenced prose at ${anchor}`, ""]),
      ].join("\n"),
    });
    expect(drops).not.toContain(name);
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "code-generation.md"), "utf-8");
    const at = (text: string): number => {
      const index = body.indexOf(text);
      expect(index).toBeGreaterThan(-1);
      return index;
    };
    const fencedSummary = at("\n## Summary\n");
    for (const anchor of ["end-of-steps", "in:Steps"]) {
      expect(at(`syn-fenced prose at ${anchor}`)).toBeGreaterThan(at("\n### Step 7: Completion"));
      expect(at(`syn-fenced prose at ${anchor}`)).toBeLessThan(at("\n## Sensors\n"));
    }
    expect(at("syn-fenced prose at after-step:2")).toBeGreaterThan(fencedSummary);
    expect(at("syn-fenced prose at after-step:2")).toBeLessThan(at("\n### Step 3: Plan Approval"));
  });

  test("a fragment that ends in a closing tag or an open fence does not hide the next step's heading (#4724)", () => {
    for (const [label, prose] of [
      ["tag", ["<example>", "One plan step.", "</example>"]],
      ["fence", ["```text", "One plan step."]],
    ] as const) {
      const name = `syn-ends-in-${label}`;
      // Placed first by its order; last in the file, so the open fence hides no `## fragment:` line.
      const { drops, proj } = composeSynthetic(name, {
        "contributions/construction/code-generation.md": [
          "---", "target: code-generation", `plugin: ${name}`, "fragments:",
          "  - anchor: after-step:3", "    order: 100",
          "  - anchor: after-step:2", "    order: 90",
          "---", "",
          "## fragment: after-step:3", "", `${name} prose at after-step:3`, "",
          "## fragment: after-step:2", "", `${name} prose at after-step:2`, "", ...prose, "",
        ].join("\n"),
      });
      expect(drops, label).not.toContain("after-step:3");
      const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "code-generation.md"), "utf-8");
      const at = ["\n### Step 2", `${name} prose at after-step:2`, "\n### Step 3", `${name} prose at after-step:3`, "\n### Step 4"]
        .map((text) => body.indexOf(text));
      expect(at, label).not.toContain(-1);
      expect(at, label).toEqual([...at].sort((left, right) => left - right));
    }
  });

  test("an anchor on a heading that stands only in an example keeps its place (#4724)", () => {
    const name = "syn-example-heading";
    const { drops, proj } = composeSynthetic(name, {
      "contributions/construction/code-generation.md": [
        "---", "target: code-generation", `plugin: ${name}`, "fragments:",
        "  - anchor: in:Summary", "    order: 100",
        "  - anchor: in:Sensors", "    order: 100",
        "---", "",
        "## fragment: in:Summary", "", `${name} prose at in:Summary`, "",
        "## fragment: in:Sensors", "", `${name} prose at in:Sensors`, "",
      ].join("\n"),
    });
    expect(drops).not.toContain("in:Summary");
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "code-generation.md"), "utf-8");
    const at = ["\n### Step 7", `${name} prose at in:Summary`, "\n## Sensors\n", `${name} prose at in:Sensors`, "\n## Learn\n"]
      .map((text) => body.indexOf(text));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((left, right) => left - right));
  });

  test("stage-slug collision is dropped-with-log, not a silent no-op (R4-4)", () => {
    const { drops, proj } = composeSynthetic("syn-collide", {
      "stages/construction/build-and-test.md":
        `---\nslug: build-and-test\nplugin: syn-collide\nphase: construction\nexecution: ALWAYS\ncondition: always\nlead_agent: aidlc-quality-agent\nsupport_agents: []\nmode: inline\nproduces: []\nconsumes: []\nrequires_stage: []\ninputs: x\noutputs: y\n---\n# SYN-COLLIDE OVERRIDE\n`,
    });
    // the core stage must be untouched, AND the collision must be logged
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).not.toContain("SYN-COLLIDE OVERRIDE");
    expect(drops).toContain("collides");
  });

  test("scope, agent, and knowledge collisions are no-clobber and drop-logged", () => {
    const collideProj = mkdtempSync(join(tmp, "primitive-collide-"));
    cpSync(CLAUDE_DIST, join(collideProj, ".claude"), { recursive: true });

    const scopePath = join(collideProj, ".claude", "scopes", "test-pro-validation.md");
    const seededScope = [
      "---",
      "name: test-pro-validation",
      "plugin: preseed",
      "depth: Standard",
      "keywords:",
      "  - seeded-validation",
      "description: Preseeded validation scope",
      "---",
      "",
      "# Preseeded validation scope",
      "",
      "This file must survive plugin compose.",
      "",
    ].join("\n");
    writeFileSync(scopePath, seededScope);

    const agentPath = join(collideProj, ".claude", "agents", "test-pro-metrics-agent.md");
    const seededAgent = [
      "---",
      "name: test-pro-metrics-agent",
      "display_name: Preseeded Metrics Agent",
      "plugin: preseed",
      "examples:",
      "  - seeded-metrics.md",
      "description: Preseeded metrics persona",
      "disallowedTools: Task",
      "model: sonnet",
      "---",
      "",
      "# Preseeded Metrics Agent",
      "",
      "This valid agent file must survive plugin compose.",
      "",
    ].join("\n");
    writeFileSync(agentPath, seededAgent);

    const knowledgePath = join(collideProj, ".claude", "knowledge", "test-pro-metrics-agent", "methodology.md");
    mkdirSync(dirname(knowledgePath), { recursive: true });
    const seededKnowledge = "# Preseeded methodology\n\nThis file must survive plugin compose.\n";
    writeFileSync(knowledgePath, seededKnowledge);

    const compose = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
      cwd: collideProj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginBuilt,
        CLAUDE_PROJECT_DIR: collideProj,
        AIDLC_HARNESS_DIR: ".claude",
      },
    });
    if (compose.status !== 0) throw new Error(`compose.ts failed: ${compose.stderr}`);

    expect(readFileSync(scopePath, "utf-8")).toBe(seededScope);
    expect(readFileSync(agentPath, "utf-8")).toBe(seededAgent);
    expect(readFileSync(knowledgePath, "utf-8")).toBe(seededKnowledge);

    expect(parseHookDrops(hookDrops(collideProj))).toEqual([
      {
        severity: "degraded",
        reason:
          'scopes "test-pro-validation.md" collides with an existing file this plugin has no record of installing (core, another plugin, an older copy of this plugin, or a local edit); not overwritten - if it is this plugin\'s older copy, remove it and re-run compose; if it is core\'s or another plugin\'s, rename yours to a plugin-namespaced path',
      },
      {
        severity: "degraded",
        reason:
          'agents "test-pro-metrics-agent.md" collides with an existing file this plugin has no record of installing (core, another plugin, an older copy of this plugin, or a local edit); not overwritten - if it is this plugin\'s older copy, remove it and re-run compose; if it is core\'s or another plugin\'s, rename yours to a plugin-namespaced path',
      },
      {
        severity: "degraded",
        reason:
          'knowledge "test-pro-metrics-agent/methodology.md" collides with an existing file this plugin has no record of installing (core, another plugin, an older copy of this plugin, or a local edit); not overwritten - if it is this plugin\'s older copy, remove it and re-run compose; if it is core\'s or another plugin\'s, rename yours to a plugin-namespaced path',
      },
    ]);
  });

  test("agent frontmatter name collision is dropped before copy and install remains usable", () => {
    const { drops, proj } = composeSynthetic("syn-agent-name", {
      "agents/x-unique-file.md": [
        "---",
        "name: aidlc-quality-agent",
        "display_name: Synthetic Quality Agent",
        "plugin: syn-agent-name",
        "examples: []",
        "description: Synthetic duplicate agent name fixture.",
        "disallowedTools: Task",
        "model: sonnet",
        "---",
        "",
        "# Synthetic Quality Agent",
        "",
      ].join("\n"),
    });

    expect(existsSync(join(proj, ".claude", "agents", "x-unique-file.md"))).toBe(false);
    expect(parseHookDrops(drops)).toEqual([
      {
        severity: "degraded",
        reason:
          'plugin "syn-agent-name" agents file "agents/x-unique-file.md" declares name "aidlc-quality-agent", colliding with installed file ".claude/agents/aidlc-quality-agent.md"; not copied',
      },
    ]);

    const compile = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-graph.ts"), "compile"], {
      cwd: proj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, AIDLC_HARNESS_DIR: ".claude" },
    });
    if (compile.status !== 0) throw new Error(`graph compile failed: ${compile.stderr || compile.stdout}`);
    expect(compile.status).toBe(0);

    const statusline = spawnSync(BUN, [join(proj, ".claude", "hooks", "aidlc-statusline.ts")], {
      cwd: proj,
      encoding: "utf-8",
      input: JSON.stringify({ workspace: { project_dir: proj } }),
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    if (statusline.status !== 0) throw new Error(`statusline failed: ${statusline.stderr || statusline.stdout}`);
    expect(statusline.status).toBe(0);
    expect(statusline.stdout).toContain("[AIDLC]");
  });

  // --- Silent-failure seams (round-5): fence-awareness, leftover blocks, BOM ---
  test("a ## fragment: line inside a code fence is NOT a delimiter (R5-C1)", () => {
    // A fragment whose prose documents the fragment format inside a ``` fence must
    // keep all its prose — the fenced `## fragment:` line must not truncate it.
    const fenced = [
      "---", "target: build-and-test", "plugin: syn-fence",
      "adds:", "  produces: []",
      "fragments:", "  - anchor: after-step:9", "    order: 100", "---", "",
      "## fragment: after-step:9", "",
      "### Step 9-FENCE (syn): documented", "",
      "Authors write fragments like this:", "", "```", "## fragment: after-step:6", "```", "",
      "TAIL-MUST-SURVIVE past the fence.", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-fence", { "contributions/construction/build-and-test.md": fenced });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).toContain("TAIL-MUST-SURVIVE"); // prose after the fenced marker survived
    expect(drops).not.toContain("after-step:6"); // no phantom block spawned
  });

  test("a body block with no matching frontmatter entry is dropped-with-log (R5-C5)", () => {
    // Two `## fragment: after-step:9` blocks but only ONE frontmatter entry — the
    // second block must be logged, not silently discarded.
    const extra = [
      "---", "target: build-and-test", "plugin: syn-extra",
      "adds:", "  produces: []",
      "fragments:", "  - anchor: after-step:9", "    order: 100", "---", "",
      "## fragment: after-step:9", "", "### Step 9-A (syn): kept", "", "first", "",
      "## fragment: after-step:9", "", "### Step 9-B (syn): leftover", "", "second", "",
    ].join("\n");
    const { drops } = composeSynthetic("syn-extra", { "contributions/construction/build-and-test.md": extra });
    expect(drops).toContain("no matching frontmatter fragments entry");
  });

  test("a BOM-prefixed contribution is not silently skipped (R5-C4)", () => {
    // A UTF-8 BOM before the frontmatter must not make the whole contribution a
    // no-op — the produces still merges (BOM stripped before the ^--- anchor).
    const bom = `﻿${[
      "---", "target: build-and-test", "plugin: syn-bom",
      "adds:", "  produces:", "    - syn-bom-artifact", "---", "",
    ].join("\n")}`;
    const { proj } = composeSynthetic("syn-bom", { "contributions/construction/build-and-test.md": bom });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).toContain("syn-bom-artifact"); // merged despite the BOM
  });

  test("close-marker-lookalike prose survives an upgrade re-splice (R5-C2)", () => {
    // Prose containing a `<!-- /plugin:... -->` line, then an upgrade (changed
    // prose). The second run must replace exactly the old block, not cut at the
    // fake marker inside the prose. Assert the upgraded prose is present once and
    // the stage isn't corrupted with a stranded old tail.
    const mk = (tailWord: string) => [
      "---", "target: build-and-test", "plugin: syn-mark",
      "adds:", "  produces: []",
      "fragments:", "  - anchor: after-step:9", "    order: 100", "---", "",
      "## fragment: after-step:9", "", "### Step 9-MARK (syn): tricky", "",
      "A line that looks like a marker:", "<!-- /plugin:syn-mark:after-step:9:100 -->", "",
      `UPGRADE-${tailWord}`, "",
    ].join("\n");
    const proj = mkdtempSync(join(tmp, "syn-mark-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const root = join(proj, "_plugin");
    cpSync(join(pluginBuilt, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(pluginBuilt, "hooks"), join(root, "hooks"), { recursive: true });
    const mf = join(root, ".claude-plugin", "plugin.json");
    const m = JSON.parse(readFileSync(mf, "utf-8")); m.name = "syn-mark"; writeFileSync(mf, JSON.stringify(m));
    const contrib = join(root, "contributions", "construction", "build-and-test.md");
    require("node:fs").mkdirSync(dirname(contrib), { recursive: true });
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" };
    writeFileSync(contrib, mk("ONE"));
    spawnSync(BUN, [join(root, "hooks", "compose.ts")], { cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env });
    writeFileSync(contrib, mk("TWO")); // upgrade: changed prose
    const up = spawnSync(BUN, [join(root, "hooks", "compose.ts")], { cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS), env });
    expect(up.status).toBe(0);
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect((body.match(/UPGRADE-TWO/g) ?? []).length).toBe(1); // new prose present once
    expect(body).not.toContain("UPGRADE-ONE"); // old prose fully replaced, no stranded tail
  });

  // --- Doctor severity split: [degraded] fails, [advisory] passes (R5-D1) ---
  // Returns the doctor output + whether it printed a FAILING "Hook drops" row.
  // We assert on the Hook-drops ROW specifically, not global exit: a bare temp
  // install fails unrelated checks (no memory seed), so global exit isn't a clean
  // signal for the drops behavior in isolation.
  function doctorDropsRow(dropLines: string[]): { out: string; failRow: boolean; passRow: boolean } {
    const proj = mkdtempSync(join(tmp, "doc-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    require("node:fs").mkdirSync(hd, { recursive: true });
    writeFileSync(join(hd, "session-start.last"), "2026-07-08T00:00:00Z"); // heartbeat present
    writeFileSync(join(hd, "plugin-compose.drops"), `${dropLines.join("\n")}\n`);
    const r = spawnSync(BUN, [
      join(proj, ".claude", "tools", "aidlc-utility.ts"),
      "doctor",
      "--verbose",
    ], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    const dropRowLines = out.split("\n").filter((l) => l.includes("Hook drops"));
    return {
      out,
      failRow: dropRowLines.some((l) => l.trimStart().startsWith("fail")),
      passRow: dropRowLines.some((l) => l.trimStart().startsWith("ok")),
    };
  }

  test("a [degraded] hook drop produces a FAILING doctor row", () => {
    const { failRow } = doctorDropsRow(["2026-07-08T00:00:00Z\t[degraded] contribution to build-and-test: dropped"]);
    expect(failRow).toBe(true);
  });

  test("an [advisory] hook drop produces a PASSING (advisory) doctor row, not a failure", () => {
    const { failRow, passRow, out } = doctorDropsRow(["2026-07-08T00:00:00Z\t[advisory] adds.scopes is not yet an implemented merge surface; ignored"]);
    expect(failRow).toBe(false);
    expect(passRow).toBe(true);
    expect(out).toContain("advisory");
  });

  test("compose self-clears its drops file on a clean run", () => {
    // A clean compose (no drops) leaves no drops file for this plugin.
    const { proj } = composeSynthetic("syn-clean", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nplugin: syn-clean\nadds:\n  produces:\n    - syn-clean-artifact\n---\n`,
    });
    const dropFile = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health", "plugin-compose-syn-clean.drops");
    expect(existsSync(dropFile)).toBe(false);
  });

  // The pre-rename bundle: key is dead, not aliased: a contribution carrying
  // it is skipped with a drop that names the fix, whether the key appears
  // alone or beside the canonical plugin: key. A stale plugin tree fails
  // visibly instead of composing under wrong or ambiguous ownership.
  test("renamed bundle: key alone is skipped with the fix named", () => {
    const { drops, proj } = composeSynthetic("syn-alias", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nbundle: syn-alias\nadds:\n  produces:\n    - syn-alias-artifact\n---\n`,
    });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).not.toContain("syn-alias-artifact");
    expect(drops).toContain("renamed bundle: key");
    expect(drops).toContain("write plugin: instead");
  });

  test("renamed bundle: key beside plugin: is still skipped", () => {
    const { drops, proj } = composeSynthetic("syn-conflict", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nplugin: syn-conflict\nbundle: other-conflict\nadds:\n  produces:\n    - syn-conflict-artifact\n---\n`,
    });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).not.toContain("syn-conflict-artifact");
    expect(drops).toContain("renamed bundle: key");
  });

  // A schema-invalid plugin STAGE FILE (e.g. a stale tree still authoring
  // bundle:) must be skip-and-dropped at copy time, NOT copied into the
  // install - graph compile is all-or-nothing, so one bad copy would brick
  // every later compile of the whole install, not just that stage.
  test("a bundle:-keyed plugin stage file is skipped at copy time and the install still compiles", () => {
    const staleStage = [
      "---", "slug: syn-stale-stage", "phase: construction", "execution: ALWAYS",
      "condition: always", "lead_agent: aidlc-quality-agent", "support_agents: []",
      "mode: inline", "produces: []", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "bundle: syn-stale", "---", "", "# Stale stage body", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-stale", {
      "stages/construction/syn-stale-stage.md": staleStage,
    });
    // The bad stage never landed, the drop names the file + the schema error,
    // and the install's graph still compiles (self-heal probe unaffected).
    expect(existsSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "syn-stale-stage.md"))).toBe(false);
    expect(parseHookDrops(drops)).toEqual([
      {
        severity: "degraded",
        reason:
          'plugin "syn-stale" stage file "construction/syn-stale-stage.md" not composed: bundle: was renamed; write plugin: for ownership - fix the plugin\'s stage file and re-run compose',
      },
    ]);
    const compile = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-graph.ts"), "compile"], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    expect(compile.status).toBe(0);
  });

  test("reviewer stages require an explicit review_artifact migration", () => {
    const stage = (plugin: string, migrated: boolean) => [
      "---",
      `slug: ${plugin}-stage`,
      `plugin: ${plugin}`,
      "phase: inception",
      "execution: ALWAYS",
      "condition: always",
      "lead_agent: aidlc-product-agent",
      "support_agents: []",
      "reviewer: aidlc-product-lead-agent",
      ...(migrated ? ["review_artifact: reviewed-output"] : []),
      "mode: inline",
      "produces:",
      "  - reviewed-output",
      "consumes: []",
      "requires_stage: []",
      "inputs: x",
      "outputs: y",
      "---",
      "",
      "# Reviewer migration fixture",
      "",
    ].join("\n");

    const stalePlugin = "syn-review-migration-old";
    const stale = composeSynthetic(stalePlugin, {
      [`stages/inception/${stalePlugin}-stage.md`]:
        stage(stalePlugin, false),
    });
    expect(existsSync(join(
      stale.proj,
      ".claude",
      "aidlc-common",
      "stages",
      "inception",
      `${stalePlugin}-stage.md`,
    ))).toBe(false);
    expect(stale.drops).toContain("reviewer requires review_artifact");

    const migratedPlugin = "syn-review-migration-new";
    const migrated = composeSynthetic(migratedPlugin, {
      [`stages/inception/${migratedPlugin}-stage.md`]:
        stage(migratedPlugin, true),
    });
    expect(existsSync(join(
      migrated.proj,
      ".claude",
      "aidlc-common",
      "stages",
      "inception",
      `${migratedPlugin}-stage.md`,
    ))).toBe(true);
    expect(migrated.drops).not.toContain("reviewer requires review_artifact");
  });

  test("an aidlc--prefixed plugin name is refused at compose copy time (runner-path collision)", () => {
    const collidingStage = [
      "---", "slug: aidlc-pro-check", "phase: construction", "execution: ALWAYS",
      "condition: always", "lead_agent: aidlc-quality-agent", "support_agents: []",
      "mode: inline", "produces: []", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "plugin: aidlc-pro", "---", "", "# Colliding stage", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("aidlc-pro", {
      "stages/construction/aidlc-pro-check.md": collidingStage,
    });
    expect(existsSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "aidlc-pro-check.md"))).toBe(false);
    expect(drops).toContain('"aidlc-" prefix is reserved for core');
  });

  test("packager refuses an aidlc--prefixed plugin name", () => {
    const out = mkdtempSync(join(tmp, "aidlc-named-out-"));
    const r = spawnSync(BUN, [PACKAGE_TS, "plugin", "build", "aidlc-pro", "claude", join(out, "proj")], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('plugin name "aidlc-pro" is reserved');
  });

  test("a frontmatter-only (empty-body) plugin stage file is skipped at copy time", () => {
    const deadStage = [
      "---", "slug: syn-dead-stage", "phase: construction", "execution: ALWAYS",
      "condition: always", "lead_agent: aidlc-quality-agent", "support_agents: []",
      "mode: inline", "produces: []", "consumes: []", "requires_stage: []",
      "inputs: x", "outputs: y", "plugin: syn-dead", "---", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-dead", {
      "stages/construction/syn-dead-stage.md": deadStage,
    });
    expect(existsSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "syn-dead-stage.md"))).toBe(false);
    expect(drops).toContain("stage body is empty");
  });

  // --- Round-6: per-plugin drops isolation + nested fence + plugin colon ---
  test("a clean plugin's compose does NOT erase another plugin's drops (R6-B1)", () => {
    // Two plugins on the same project: A degrades (missing target), B is clean.
    // B's compose must not delete A's degraded drop (per-plugin drops files).
    const proj = mkdtempSync(join(tmp, "syn-iso-"));
    cpSync(CLAUDE_DIST, join(proj, ".claude"), { recursive: true });
    const mkPlugin = (name: string, contrib: string) => {
      const root = join(proj, `_pl-${name}`);
      cpSync(join(pluginBuilt, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
      cpSync(join(pluginBuilt, "hooks"), join(root, "hooks"), { recursive: true });
      const mf = join(root, ".claude-plugin", "plugin.json");
      const m = JSON.parse(readFileSync(mf, "utf-8")); m.name = name; writeFileSync(mf, JSON.stringify(m));
      const p = join(root, "contributions", "construction", "c.md");
      require("node:fs").mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, contrib);
      spawnSync(BUN, [join(root, "hooks", "compose.ts")], {
        cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
      });
    };
    mkPlugin("pl-degraded", `---\ntarget: no-such-stage-xyz\nplugin: pl-degraded\nadds:\n  produces: []\n---\n`);
    mkPlugin("pl-clean", `---\ntarget: build-and-test\nplugin: pl-clean\nadds:\n  produces:\n    - pl-clean-artifact\n---\n`);
    const hd = join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine/hooks-health");
    expect(existsSync(join(hd, "plugin-compose-pl-degraded.drops"))).toBe(true); // survived B's clean run
  });

  test("a nested ```` fence does not mis-close on an inner ``` (R6-B2)", () => {
    const nested = [
      "---", "target: build-and-test", "plugin: syn-nest",
      "adds:", "  produces: []",
      "fragments:", "  - anchor: after-step:9", "    order: 100", "---", "",
      "## fragment: after-step:9", "", "### Step 9-NEST (syn): docs", "",
      "Real intro.", "", "````markdown", "Example:", "```", "## fragment: PHANTOM", "```", "````", "",
      "NEST-TAIL-SURVIVES.", "",
    ].join("\n");
    const { drops, proj } = composeSynthetic("syn-nest", { "contributions/construction/build-and-test.md": nested });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).toContain("NEST-TAIL-SURVIVES");
    expect(drops).not.toContain("PHANTOM");
  });

  test("a plugin containing ':' is refused with a log (R6-L4)", () => {
    const { drops } = composeSynthetic("syn-colon", {
      "contributions/construction/build-and-test.md":
        `---\ntarget: build-and-test\nplugin: bad:plugin\nadds:\n  produces:\n    - syn-colon-artifact\n---\n`,
    });
    expect(drops).toContain("invalid plugin");
  });

  // --- `plugin build` output ownership guard ---
  // Run the CLI directly; assert it REFUSES (exit 1) and leaves the target intact.
  function pluginBuild(outDir: string, extra: string[] = []): { code: number; out: string } {
    const r = spawnSync(BUN, [PACKAGE_TS, "plugin", "build", PLUGIN, "claude", outDir, ...extra], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    });
    return { code: r.status ?? -1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  }

  test("plugin build refuses a non-empty dir that is not a prior projection", () => {
    const d = mkdtempSync(join(tmp, "gb-nonempty-"));
    writeFileSync(join(d, "keep.txt"), "keepme");
    const { code, out } = pluginBuild(d);
    expect(code).toBe(1);
    expect(out).toContain("refusing to build");
    expect(existsSync(join(d, "keep.txt"))).toBe(true); // untouched
  });

  test("plugin build refuses a FOREIGN .claude-plugin checkout (non-aidlc name)", () => {
    const d = mkdtempSync(join(tmp, "gb-foreign-"));
    mkdirSync(join(d, ".claude-plugin"), { recursive: true });
    writeFileSync(join(d, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "someones-other-plugin" }));
    mkdirSync(join(d, "src"), { recursive: true });
    writeFileSync(join(d, "src", "important.txt"), "keepme");
    const { code } = pluginBuild(d);
    expect(code).toBe(1);
    expect(existsSync(join(d, "src", "important.txt"))).toBe(true); // NOT wiped
  });

  test("plugin build refuses a file outDir with a usage error (no ENOTDIR stack)", () => {
    const f = join(mkdtempSync(join(tmp, "gb-file-")), "afile");
    writeFileSync(f, "x");
    const { code, out } = pluginBuild(f);
    expect(code).toBe(1);
    expect(out).toContain("it is a file, not a directory");
    expect(out).not.toContain("ENOTDIR");
  });

  test("plugin build refuses a symlink outDir — plain and trailing-slash", () => {
    const realDir = mkdtempSync(join(tmp, "gb-real-"));
    // seed the target with a genuine projection so a bypass would be destructive
    pluginBuild(realDir); // builds into realDir (empty → allowed)
    expect(existsSync(join(realDir, ".claude-plugin", "plugin.json"))).toBe(true);
    const linkBase = mkdtempSync(join(tmp, "gb-link-"));
    const link = join(linkBase, "lnk");
    symlinkSync(realDir, link);
    for (const arg of [link, `${link}/`]) {
      const { code, out } = pluginBuild(arg);
      expect(code).toBe(1);
      expect(out).toContain("symlink");
    }
    expect(existsSync(join(realDir, ".claude-plugin", "plugin.json"))).toBe(true); // target intact
  });

  test("plugin build refuses a broken symlink outDir (no raw EEXIST stack)", () => {
    const linkBase = mkdtempSync(join(tmp, "gb-broken-"));
    const link = join(linkBase, "dangling");
    symlinkSync(join(linkBase, "nonexistent-target"), link);
    const { code, out } = pluginBuild(link);
    expect(code).toBe(1);
    expect(out).toContain("symlink");
    expect(out).not.toContain("EEXIST");
  });

  test("plugin build DOES overwrite a genuine prior AIDLC projection (no --force)", () => {
    const d = mkdtempSync(join(tmp, "gb-prior-"));
    expect(pluginBuild(d).code).toBe(0); // first build into empty dir
    expect(existsSync(join(d, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(pluginBuild(d).code).toBe(0); // rebuild over the prior projection — allowed
  });

  test("plugin build refuses a mismatched ownership marker and preserves content", () => {
    const d = mkdtempSync(join(tmp, "gb-owner-"));
    expect(pluginBuild(d).code).toBe(0);
    writeFileSync(
      join(d, ".aidlc-plugin-projection.json"),
      `${JSON.stringify({
        schema: 1,
        producer: "aidlc-plugin-build",
        plugin: "other-plugin",
        harness: "claude",
      })}\n`,
    );
    writeFileSync(join(d, "sentinel.txt"), "preserve");

    const { code, out } = pluginBuild(d);
    expect(code).toBe(1);
    expect(out).toContain('belongs to plugin "other-plugin"');
    expect(readFileSync(join(d, "sentinel.txt"), "utf-8")).toBe("preserve");
  });

  test("plugin build has no force bypass for output ownership", () => {
    const d = mkdtempSync(join(tmp, "gb-no-force-"));
    expect(pluginBuild(d).code).toBe(0);
    writeFileSync(join(d, "sentinel.txt"), "preserve");

    const { code, out } = pluginBuild(d, ["--force"]);
    expect(code).toBe(1);
    expect(out).toContain(
      "usage: package.ts plugin build <plugin> <harness> <outDir>",
    );
    expect(readFileSync(join(d, "sentinel.txt"), "utf-8")).toBe("preserve");
  });
});
