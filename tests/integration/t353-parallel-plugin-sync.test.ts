// t353-parallel-plugin-sync: SessionStart runs every installed plugin's sync hook at once.
//
// covers: file:core/tools/aidlc-plugin.ts
//
// WHAT. Several plugins that overlay the same stages are synced by separate
// processes started together, as a host does at session start. Each sync must
// leave its own plugin composed, so every plugin's record and stage fragment
// is present afterwards and no hook exits non-zero. The same holds for a team
// plugin, its base and test-pro where the host lists its plugins: the team
// plugin's sync composes its base first while the base's own sync does too,
// and afterwards plugin list says every one is current.
//
// A sync stopped partway (a session closed, Ctrl-C, the terminal gone) leaves
// no copy of the project in the temp folder, and another sync running then
// keeps its own and finishes. Claude Code stops a SessionStart hook with SIGTERM
// to its process group; a terminal sends SIGINT or SIGHUP to its group. Each
// stop is sent once the sync has reached the step the case names.
//
// WHY PROCESSES. The race is between a sync's copy of the project and another
// sync's commit; only separate processes contend for the project lock the way
// session-start hooks do.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLAUDE_DIST = join(REPO_ROOT, "dist", "claude");
const TOOLS = join(CLAUDE_DIST, ".claude", "tools");
const TEST_PRO = join(REPO_ROOT, "dist", "plugins", "test-pro", "claude");
const COMPOSE_HOOK = join(TEST_PRO, "hooks", "compose.ts");
const KEYS = ["alpha", "beta", "gamma", "delta"];
const ROUNDS = 3;
const TEMP: string[] = [];

afterEach(() => {
  for (const path of TEMP.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  TEMP.push(path);
  return path;
}

// A plugin that adds one fragment to each of two stages every plugin shares.
function overlayPlugin(parent: string, key: string): string {
  const root = join(parent, `plugin-${key}`);
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  mkdirSync(join(root, "contributions", "construction"), { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  writeFileSync(
    join(root, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: `aidlc-${key}`, version: "0.1.0" })}\n`,
  );
  writeFileSync(
    join(root, ".aidlc-plugin-projection.json"),
    `${JSON.stringify({ schema: 1, producer: "aidlc-plugin-build", plugin: key, harness: "claude" })}\n`,
  );
  cpSync(COMPOSE_HOOK, join(root, "hooks", "compose.ts"));
  for (const target of ["nfr-design", "build-and-test"]) {
    writeFileSync(
      join(root, "contributions", "construction", `${target}.md`),
      [
        "---",
        `target: ${target}`,
        `plugin: ${key}`,
        "fragments:",
        "  - anchor: end-of-steps",
        "    order: 100",
        "---",
        "",
        "## fragment: end-of-steps",
        "",
        `### Step (${key}): marker ${key}-${target}`,
        "",
      ].join("\n"),
    );
  }
  return root;
}

// A plugin from the plugin create scaffold, building on what `dependencies`
// names, built by the shipped builder.
function builtPlugin(parent: string, name: string, dependencies: string[]): string {
  const source = join(parent, "src", name);
  const created = spawnSync(process.execPath, [join(TOOLS, "aidlc-plugin-create.ts"), name, source], { encoding: "utf-8" });
  expect(created.status, created.stdout + created.stderr).toBe(0);
  const manifestPath = join(source, ".aidlc-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
  manifest.dependencies = dependencies;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const out = join(parent, "build", name);
  const built = spawnSync(process.execPath, [join(TOOLS, "aidlc-plugin-build.ts"), source, "claude", out], { encoding: "utf-8" });
  expect(built.status, built.stdout + built.stderr).toBe(0);
  return out;
}

// A session-start hook names only its own plugin's root.
function hookEnv(project: string, pluginRoot: string | null, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: project,
    AIDLC_HARNESS_DIR: ".claude",
    AIDLC_HARNESS_NAME: "claude",
    ...extra,
  };
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.PLUGIN_ROOT;
  delete env.AIDLC_PLUGIN_ROOT;
  if (pluginRoot !== null) env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  return env;
}

function runSync(
  project: string,
  pluginRoot: string,
  extra: Record<string, string> = {},
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      [join(project, ".claude", "tools", "aidlc-plugin.ts"), "sync"],
      { cwd: project, env: hookEnv(project, pluginRoot, extra) },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolveRun({ code: code ?? 1, stderr }));
  });
}

describe("t353 parallel plugin sync", () => {
  test("hooks started together leave every plugin composed", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const scratch = temp("aidlc-parallel-sync-");
      const project = join(scratch, "project");
      cpSync(CLAUDE_DIST, project, { recursive: true });
      const roots = KEYS.map((key) => overlayPlugin(scratch, key));

      const results = await Promise.all(roots.map((root) => runSync(project, root)));

      expect(results.map((result) => result.code), results.map((r) => r.stderr).join("\n")).toEqual(KEYS.map(() => 0));
      const stages = join(project, ".claude", "aidlc-common", "stages", "construction");
      for (const key of KEYS) {
        expect(existsSync(join(project, ".claude", "tools", "data", `plugin-compose-${key}.json`))).toBe(true);
        for (const target of ["nfr-design", "build-and-test"]) {
          expect(readFileSync(join(stages, `${target}.md`), "utf-8")).toContain(`marker ${key}-${target}`);
        }
      }
    }
  });

  test("a team plugin, its base and test-pro started together where the host lists its plugins all end current", async () => {
    const scratch = temp("aidlc-parallel-layered-");
    const installed: Record<string, string> = {
      zeta: builtPlugin(scratch, "zeta", ["core"]),
      alpha: builtPlugin(scratch, "alpha", ["core", "zeta@^0.1.0"]),
      "test-pro": TEST_PRO,
    };
    const registry = join(scratch, "installed_plugins.json");
    const settings = join(scratch, "settings.json");
    // Each record carries the version its copy's own manifest says, as Claude Code's does.
    const plugins = Object.fromEntries(Object.entries(installed).map(([name, root]) => [
      `aidlc-${name}@aidlc-plugins`,
      [{ scope: "user", installPath: root, version: (JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf-8")) as { version: string }).version }],
    ]));
    writeFileSync(registry, `${JSON.stringify({ version: 2, plugins }, null, 2)}\n`);
    writeFileSync(settings, "{}\n");
    const host = { AIDLC_CLAUDE_PLUGIN_REGISTRY: registry, AIDLC_CLAUDE_SETTINGS: settings };
    for (let round = 0; round < ROUNDS; round++) {
      const project = join(scratch, `project-${round}`);
      cpSync(CLAUDE_DIST, project, { recursive: true });

      const results = await Promise.all(Object.values(installed).map((root) => runSync(project, root, host)));

      expect(results.map((result) => result.code), results.map((r) => r.stderr).join("\n")).toEqual([0, 0, 0]);
      const listed = spawnSync(process.execPath, [join(project, ".claude", "tools", "aidlc-plugin.ts"), "list", "--json"], {
        cwd: project,
        encoding: "utf-8",
        env: hookEnv(project, null, host),
      });
      const statuses = (JSON.parse(listed.stdout) as { data: { statuses: Array<{ key: string; state: string }> } }).data.statuses;
      expect(statuses.map((status) => `${status.key} ${status.state}`).sort()).toEqual([
        "alpha current",
        "test-pro current",
        "zeta current",
      ]);
    }
  });
});

// A sync stopped partway, the way a person stops one.
const POSIX = process.platform !== "win32";
const STOPS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
// Files under aidlc/ that keep the copy going long enough for a stop sent as
// it starts to land inside it (a file takes about 70 microseconds to copy).
const COPY_FILES = 3000;

interface StartedSync {
  tmp: string;
  reached: string;
  release: string;
  child: ChildProcess;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output(): string;
}

// Every file of a project, by path and content: what a stopped sync leaves as it was.
function projectDigest(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), name);
      else hash.update(`${name}\0`).update(readFileSync(join(dir, entry.name))).update("\0");
    }
  };
  walk(root, "");
  return hash.digest("hex");
}

function stagingFolders(tmp: string): string[] {
  return readdirSync(tmp).filter((name) => name.startsWith("aidlc-plugin-sync-")).sort();
}

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(2);
  }
}

function stoppableProject(scratch: string, name: string, copyFiles = 0): string {
  const project = join(scratch, name);
  cpSync(CLAUDE_DIST, project, { recursive: true });
  for (let i = 0; i < copyFiles; i++) {
    const folder = join(project, "aidlc", "t353-bulk", `d${Math.floor(i / 100)}`);
    if (i % 100 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `f${i % 100}.md`), "x");
  }
  return project;
}

// A plugin whose compose says it has started (with its process number), waits
// for the test's word, then composes as test-pro's compose does.
function waitingPlugin(parent: string, key: string, first: string[] = []): string {
  const root = overlayPlugin(parent, key);
  renameSync(join(root, "hooks", "compose.ts"), join(root, "hooks", "compose-stock.ts"));
  writeFileSync(
    join(root, "hooks", "compose.ts"),
    [
      'import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "export async function compose(): Promise<void> {",
      ...first,
      "  writeFileSync(process.env.T353_REACHED!, String(process.pid));",
      "  while (!existsSync(process.env.T353_RELEASE!)) await Bun.sleep(10);",
      '  const stock = await import(join(import.meta.dir, "compose-stock.ts"));',
      "  await stock.compose();",
      "}",
      "if (import.meta.main) await compose();",
      "",
    ].join("\n"),
  );
  return root;
}

// The sync in a process group of its own, as a host starts its hook.
function startSync(
  scratch: string,
  project: string,
  plugin: string,
  extra: Record<string, string> = {},
  bunArgs: string[] = [],
): StartedSync {
  const tmp = join(scratch, "tmp");
  mkdirSync(tmp, { recursive: true });
  const name = project.slice(scratch.length + 1);
  const reached = join(scratch, `${name}.reached`);
  const release = join(scratch, `${name}.release`);
  const child = spawn(process.execPath, [...bunArgs, join(project, ".claude", "tools", "aidlc-plugin.ts"), "sync"], {
    cwd: project,
    detached: true,
    env: hookEnv(project, plugin, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, T353_REACHED: reached, T353_RELEASE: release, ...extra }),
  });
  STARTED_GROUPS.push(child.pid!);
  let output = "";
  child.stdout!.on("data", (chunk) => { output += String(chunk); });
  child.stderr!.on("data", (chunk) => { output += String(chunk); });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveEnd) => {
    child.on("close", (code, signal) => resolveEnd({ code, signal }));
  });
  return { tmp, reached, release, child, ended, output: () => output };
}

const STARTED_GROUPS: number[] = [];

// A compose a stopped sync left running, on a build where it is left.
function killStartedGroups(): void {
  for (const group of STARTED_GROUPS.splice(0)) {
    try {
      process.kill(POSIX ? -group : group, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

describe("t353 a sync in a checkout that has been used", () => {
  afterEach(killStartedGroups);
  // A used checkout keeps a Claude Code turn waiting to be settled, and the
  // staged copy carries it. Compose holds the staged copy's workspace lock
  // while its table generators run; one that settled turns first would wait on
  // that lock while compose waits on it (#4579).
  test("finishes with a Claude Code turn waiting to be settled, which it leaves as it was", async () => {
    const scratch = temp("aidlc-used-sync-");
    const project = join(scratch, "project");
    cpSync(CLAUDE_DIST, project, { recursive: true });
    const pending = join(project, "aidlc", ".aidlc-engine", "sessions", "claude-turns", "chat-4579.json");
    mkdirSync(join(pending, ".."), { recursive: true });
    writeFileSync(pending, "[]\n");
    // A generator that waited would wait this long, past the deadline below.
    const sync = startSync(scratch, project, overlayPlugin(scratch, "used"), { AIDLC_AUDIT_LOCK_TIMEOUT_MS: "1200000" });
    const deadline = Bun.sleep(180_000).then(() => "deadline" as const);

    const ended = await Promise.race([sync.ended, deadline]);

    expect(ended, sync.output()).toEqual({ code: 0, signal: null });
    expect(readFileSync(join(project, ".claude", "aidlc-common", "stages", "construction", "nfr-design.md"), "utf-8"))
      .toContain("marker used-nfr-design");
    expect(readFileSync(pending, "utf-8")).toBe("[]\n");
    expect(stagingFolders(sync.tmp)).toEqual([]);
  });
});

describe("t353 a stopped plugin sync", () => {
  afterEach(killStartedGroups);

  for (const stop of STOPS) {
    test.skipIf(!POSIX)(`a sync stopped during the copy by ${stop} leaves no staging folder of its own`, async () => {
      const scratch = temp("aidlc-stopped-sync-");
      const plugin = waitingPlugin(scratch, "slow");
      const project = stoppableProject(scratch, "project", COPY_FILES);
      const before = projectDigest(project);
      const sync = startSync(scratch, project, plugin);
      await until("the sync is copying", () =>
        stagingFolders(sync.tmp).some((name) => existsSync(join(sync.tmp, name, "project"))));
      process.kill(-sync.child.pid!, stop);
      // A compose started after the stop composes and ends, so a sync that
      // goes on is seen here, not as a wait.
      writeFileSync(sync.release, "");

      const ended = await sync.ended;
      expect(stagingFolders(sync.tmp)).toEqual([]);
      expect(ended).toEqual({ code: null, signal: stop });
      expect(existsSync(sync.reached), "the stop landed after the copy").toBe(false);
      expect(sync.output()).toBe("");
      expect(projectDigest(project)).toBe(before);
    });

    test.skipIf(!POSIX)(`a sync stopped during compose by ${stop} leaves no staging folder of its own`, async () => {
      const scratch = temp("aidlc-stopped-sync-");
      const plugin = waitingPlugin(scratch, "slow");
      const project = stoppableProject(scratch, "project");
      const before = projectDigest(project);
      const sync = startSync(scratch, project, plugin);
      await until("compose has started", () => existsSync(sync.reached));
      process.kill(-sync.child.pid!, stop);

      const ended = await sync.ended;
      expect(stagingFolders(sync.tmp)).toEqual([]);
      expect(ended).toEqual({ code: null, signal: stop });
      expect(sync.output()).toBe("");
      expect(projectDigest(project)).toBe(before);
    });
  }

  test.skipIf(!POSIX)("a sync stopped by SIGTERM to itself alone, while its compose runs, removes its folder when the compose ends", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow");
    const project = stoppableProject(scratch, "project");
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin);
    await until("compose has started", () => existsSync(sync.reached));
    process.kill(sync.child.pid!, "SIGTERM");
    writeFileSync(sync.release, "");

    const ended = await sync.ended;
    expect(stagingFolders(sync.tmp)).toEqual([]);
    expect(ended).toEqual({ code: null, signal: "SIGTERM" });
    expect(sync.output()).toBe("");
    expect(projectDigest(project)).toBe(before);
  });

  test.skipIf(!POSIX)("a second sync running at the same time keeps its staging folder and finishes", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const first = waitingPlugin(scratch, "first");
    const second = waitingPlugin(scratch, "second");
    const stopped = stoppableProject(scratch, "stopped");
    const going = stoppableProject(scratch, "going");
    const before = projectDigest(stopped);
    const a = startSync(scratch, stopped, first);
    await until("the first compose has started", () => existsSync(a.reached));
    const aFolders = stagingFolders(a.tmp);
    const b = startSync(scratch, going, second);
    await until("the second compose has started", () => existsSync(b.reached));
    const bFolders = stagingFolders(b.tmp).filter((name) => !aFolders.includes(name));
    expect(bFolders.length).toBe(1);
    process.kill(-a.child.pid!, "SIGTERM");

    expect(await a.ended).toEqual({ code: null, signal: "SIGTERM" });
    expect(stagingFolders(a.tmp)).toEqual(bFolders);
    writeFileSync(b.release, "");
    expect(await b.ended).toEqual({ code: 0, signal: null });
    expect(b.output()).toBe("plugin sync complete: 1 plugin(s)\n");
    expect(existsSync(join(going, ".claude", "tools", "data", "plugin-compose-second.json"))).toBe(true);
    expect(stagingFolders(b.tmp)).toEqual([]);
    expect(projectDigest(stopped)).toBe(before);
  });

  // Windows too: a sync that is not stopped prints and leaves what it did before.
  test("a sync that ends by itself, composed or refused, says what it said before and leaves no staging folder", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const composed = startSync(scratch, stoppableProject(scratch, "composed"), overlayPlugin(scratch, "plain"));
    expect(await composed.ended).toEqual({ code: 0, signal: null });
    expect(composed.output()).toBe("plugin sync complete: 1 plugin(s)\n");
    expect(stagingFolders(composed.tmp)).toEqual([]);

    const broken = overlayPlugin(scratch, "broken");
    writeFileSync(join(broken, "hooks", "compose.ts"), 'process.stderr.write("compose broke\\n");\nprocess.exit(1);\n');
    const project = stoppableProject(scratch, "refused");
    const before = projectDigest(project);
    const refused = startSync(scratch, project, broken);
    expect(await refused.ended).toEqual({ code: 1, signal: null });
    expect(refused.output()).toBe(`aidlc engine plugin: ${join(broken, "hooks", "compose.ts")}: compose broke\n`);
    expect(stagingFolders(refused.tmp)).toEqual([]);
    expect(projectDigest(project)).toBe(before);
  });

  test.skipIf(!POSIX)("a sync on the native channel, stopped by SIGTERM to its group while compose runs in process, leaves no staging folder of its own", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow");
    const project = stoppableProject(scratch, "project");
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin, { AIDLC_COMPILED_EXECUTABLE: process.execPath });
    await until("compose has started", () => existsSync(sync.reached));
    process.kill(-sync.child.pid!, "SIGTERM");

    const ended = await sync.ended;
    expect(readFileSync(sync.reached, "utf-8"), "compose runs inside the sync").toBe(String(sync.child.pid));
    expect(stagingFolders(sync.tmp)).toEqual([]);
    expect(ended).toEqual({ code: null, signal: "SIGTERM" });
    expect(sync.output()).toBe("");
    expect(projectDigest(project)).toBe(before);
  });

  // A program that runs the sync inside its own process may keep a listener of
  // its own for the stop, and the signal the sync sends itself then ends
  // nothing: the sync still ends, with the shell's code for that signal.
  test.skipIf(!POSIX)("a stopped sync in a process that keeps its own listener for the stop still ends and leaves the project as it was", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow");
    const project = stoppableProject(scratch, "project");
    const listener = join(scratch, "keeps-sigterm.ts");
    writeFileSync(listener, 'process.on("SIGTERM", () => {});\n');
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin, {}, ["--preload", listener]);
    await until("compose has started", () => existsSync(sync.reached));
    process.kill(sync.child.pid!, "SIGTERM");
    writeFileSync(sync.release, "");

    const ended = await sync.ended;
    expect(stagingFolders(sync.tmp)).toEqual([]);
    expect(ended).toEqual({ code: 143, signal: null });
    expect(sync.output()).toBe("");
    expect(projectDigest(project)).toBe(before);
  });

  // Windows holds no stop: a sync ended there as a host ends a hook's tree
  // (taskkill /T /F) leaves its folder, as it always has.
  test.skipIf(POSIX)("on Windows a sync ended while its compose runs leaves its folder as before", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow");
    const project = stoppableProject(scratch, "project");
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin);
    await until("compose has started", () => existsSync(sync.reached));
    const ended = spawnSync("taskkill", ["/PID", String(sync.child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    expect(ended.status).toBe(0);
    await sync.ended;

    expect(stagingFolders(sync.tmp).length).toBe(1);
    expect(projectDigest(project)).toBe(before);
  });

  // Where a process may not signal itself, the sync still ends, with the same
  // code, and never goes on over the copy it removed.
  test.skipIf(!POSIX)("a stopped sync that cannot signal itself still ends and leaves the project as it was", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow");
    const project = stoppableProject(scratch, "project");
    const denied = join(scratch, "no-signal-to-self.ts");
    writeFileSync(denied, [
      "const kill = process.kill.bind(process);",
      "process.kill = ((pid: number, signal?: string | number) => {",
      '  if (pid === process.pid && typeof signal === "string") throw new Error("this process may not signal itself");',
      "  return kill(pid, signal);",
      "}) as typeof process.kill;",
      "",
    ].join("\n"));
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin, {}, ["--preload", denied]);
    await until("compose has started", () => existsSync(sync.reached));
    process.kill(sync.child.pid!, "SIGTERM");
    writeFileSync(sync.release, "");

    const ended = await sync.ended;
    expect(stagingFolders(sync.tmp)).toEqual([]);
    expect(ended).toEqual({ code: 143, signal: null });
    expect(sync.output()).toBe("");
    expect(projectDigest(project)).toBe(before);
  });

  // A folder only root can remove is one a non-root run cannot.
  test.skipIf(!POSIX || process.getuid?.() === 0)("a stopped sync whose staging folder cannot be removed still ends by the signal and leaves the project as it was", async () => {
    const scratch = temp("aidlc-stopped-sync-");
    const plugin = waitingPlugin(scratch, "slow", [
      '  const locked = join(process.env.AIDLC_PROJECT_DIR!, "aidlc", "t353-locked");',
      "  mkdirSync(locked, { recursive: true });",
      '  writeFileSync(join(locked, "kept.md"), "kept");',
      "  chmodSync(locked, 0o500);",
    ]);
    const project = stoppableProject(scratch, "project");
    const before = projectDigest(project);
    const sync = startSync(scratch, project, plugin);
    await until("compose has started", () => existsSync(sync.reached));
    process.kill(sync.child.pid!, "SIGTERM");
    writeFileSync(sync.release, "");

    const ended = await sync.ended;
    const left = stagingFolders(sync.tmp);
    try {
      expect(ended).toEqual({ code: null, signal: "SIGTERM" });
      expect(left.length).toBe(1);
      expect(sync.output()).toBe("");
      expect(projectDigest(project)).toBe(before);
    } finally {
      for (const name of left) {
        const locked = join(sync.tmp, name, "project", "aidlc", "t353-locked");
        if (existsSync(locked)) chmodSync(locked, 0o700);
      }
    }
  });
});
