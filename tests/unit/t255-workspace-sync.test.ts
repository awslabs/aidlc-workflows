// t255-workspace-sync: aidlc-workspace-sync reconciles a workspace root against
// an optional repos.json manifest, idempotently and without ever destroying work.
//
// covers: file:core/tools/aidlc-workspace-sync.ts, function:renameRetryingOnWindows
//
// The orphan-safety coverage is the load-bearing part: a reconcile tool that
// clones and removes sibling repos must never delete unrecoverable work.
//
// WHAT. `bun aidlc-workspace-sync.ts --project-dir <root>` reads <root>/repos.json
// and (1) regenerates the managed .gitignore block to /{name}/ lines, (2) writes
// aidlc.code-workspace listing "." + each child repo, (3) leaves child repos
// already on disk untouched. This test drives the real tool as a subprocess
// against a throwaway workspace and asserts those outputs + idempotency + the
// preserve-outside-the-gates contract + the no-manifest error exit.
//
// Clone and orphan-safety paths use local bare remotes, so branch selection,
// multi-clone rollback, live-ref/object verification, and corrupt-remote
// rejection all run offline. Stub dirs with only a .git subdir remain useful for
// non-destructive keep/render cases, while every removal case uses real repos.
// Mechanism: subprocess spawn of bun; zero LLM.

import {
  NATIVE_COMPILE_TIMEOUT_MS,
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveAction } from "../../core/tools/aidlc.ts";
import { parseWorkspaceManifest } from "../../core/tools/aidlc-workspace-manifest.ts";
import { maskUserinfo, renameRetryingOnWindows, withoutExtTransport } from "../../core/tools/aidlc-workspace-sync.ts";
import { extMarkerAddress } from "../harness/git-ext-marker.ts";

// Real git repos + bare remotes + a shimmed sleep 1 per case exceed bun's 5s default under load.
setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO_ROOT, "core", "tools", "aidlc-workspace-sync.ts");
const BUN = process.execPath;
const CODE_WORKSPACE_NAME = "aidlc.code-workspace";

const tmpRoots: string[] = [];
const gitConfigRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-git-config-"));
const emptyGitConfig = join(gitConfigRoot, "empty.gitconfig");
tmpRoots.push(gitConfigRoot);
writeFileSync(emptyGitConfig, "", "utf-8");

// Hermetic git env for the throwaway fixtures. A developer's global/system git
// config can carry a `core.hooksPath` pre-push hook (corp tooling), credential
// helpers, and push defaults that stall or reshape the offline push in
// makeRepo. Neutralize global + system config and disable interactive prompts
// so every git call the fixtures (and the tool subprocess) make is deterministic
// and offline. Threaded into the tool's env too so its internal git calls are
// equally hermetic.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_SYSTEM: emptyGitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

// A workspace with the two example repos ALREADY on disk (so no clone runs),
// plus whatever repos.json body the caller supplies.
function freshWorkspace(manifest: string, presentRepos = ["checkout-api", "checkout-web"]): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-t255-"));
  tmpRoots.push(dir);
  writeFileSync(join(dir, "repos.json"), manifest, "utf-8");
  for (const name of presentRepos) {
    mkdirSync(join(dir, name, ".git"), { recursive: true }); // looks like a clone
  }
  return dir;
}

// A workspace with only repos.json - no pre-created repo dirs. Use with
// makeRepo() to build real git checkouts for preflight-gate tests.
function freshRealWorkspace(manifest: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-t255-real-"));
  tmpRoots.push(dir);
  writeFileSync(join(dir, "repos.json"), manifest, "utf-8");
  return dir;
}

// Run the sync tool against a workspace root, with optional extra args (e.g.
// ["--force"]). The workspace root is passed explicitly via --project-dir so the
// tool resolves it deterministically regardless of the harness's own layout.
function runSync(
  root: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = GIT_ENV,
): { status: number; out: string } {
  const r = spawnSync(BUN, [SCRIPT, "--project-dir", root, ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: root,
    encoding: "utf-8",
    env,
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

async function runSyncAsync(
  root: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = GIT_ENV,
): Promise<{ status: number; out: string }> {
  const child = Bun.spawn([BUN, SCRIPT, "--project-dir", root, ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const [status, out, err] = await Promise.all([child.exited, stdout, stderr]);
  return { status, out: `${out}${err}` };
}

// Low-level git helper - throws on non-zero exit.
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd, encoding: "utf-8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}

// Create a real git checkout at <ws>/<name>. Bare remotes are placed in a
// separate mkdtemp dir OUTSIDE the workspace so sibling discovery (which scans
// the workspace root for dirs with a .git child) never picks them up as orphans.
// If withRemote is true, create a local bare repo as origin and push <branch>
// so the repo is "fully pushed" (recoverable by --force). Local files + local
// bare remote => fully offline.
function makeRepo(
  ws: string,
  name: string,
  opts: { branch?: string; withRemote?: boolean } = {},
): string {
  const { branch = "main", withRemote = true } = opts;
  const dir = join(ws, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "t255@example.com");
  git(dir, "config", "user.name", "t255");
  writeFileSync(join(dir, "README.md"), `# ${name}\n`, "utf-8");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  if (withRemote) {
    // Bare remote lives in a separate temp dir, never inside ws, so it's never
    // discovered as an orphan checkout by sibling discovery.
    const bareRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-bare-"));
    tmpRoots.push(bareRoot);
    const bare = join(bareRoot, `${name}.git`);
    mkdirSync(bare, { recursive: true });
    spawnSync("git", ["init", "-q", "--bare", bare], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: GIT_ENV });
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "-u", "origin", branch);
    // `push -u` sets upstream tracking but does NOT set refs/remotes/origin/HEAD,
    // which detectDefaultBranch() reads. Seed it explicitly so detection tests
    // exercise the real detection path (not the null-skip path). Seeding the
    // symbolic ref directly is more deterministic than `git remote set-head`.
    git(
      dir,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      `refs/remotes/origin/${branch}`,
    );
  }
  return dir;
}

type GitShimMode = "clone" | "quarantine" | "post-proof";

const WINDOWS_GIT_SHIM_SOURCE = [
  'import { spawnSync } from "node:child_process";',
  'import { writeFileSync } from "node:fs";',
  "",
  "const args = process.argv.slice(2);",
  "const realGit = process.env.AIDLC_TEST_REAL_GIT;",
  "const mode = process.env.AIDLC_TEST_GIT_SHIM_MODE;",
  'if (!realGit || !mode) throw new Error("missing Git shim environment");',
  "",
  "function signal(name: string): void {",
  "  const path = process.env[name];",
  '  if (!path) throw new Error("missing signal path: " + name);',
  '  writeFileSync(path, "", "utf-8");',
  "}",
  "",
  'const cwd = process.cwd().replaceAll("\\\\", "/");',
  'const inQuarantine = cwd.includes(".aidlc-workspace-sync-txn-") && cwd.includes("/orphans/");',
  'if (mode === "clone" && args[0] === "clone") {',
  '  signal("AIDLC_TEST_CLONE_STARTED");',
  "  await Bun.sleep(1000);",
  "}",
  'if (mode === "quarantine" && inQuarantine && args[0] === "-c" && args[2] === "status") {',
  '  signal("AIDLC_TEST_QUARANTINE_STARTED");',
  "  await Bun.sleep(1000);",
  "}",
  "",
  'const result = spawnSync(realGit, args, { env: process.env, stdio: "inherit" });',
  'if (mode === "post-proof" && inQuarantine && args[0] === "fsck") {',
  '  signal("AIDLC_TEST_FINAL_PROOF_DONE");',
  "  await Bun.sleep(1000);",
  "}",
  "if (result.error) throw result.error;",
  "process.exit(result.status ?? 1);",
  "",
].join("\n");
const WINDOWS_GIT_LAUNCHER_SOURCE = [
  "using System;",
  "using System.Diagnostics;",
  "using System.Threading;",
  "",
  "internal static class GitShimLauncher",
  "{",
  "    private static string ForwardedArguments()",
  "    {",
  "        string commandLine = Environment.CommandLine;",
  "        int index = 0;",
  '        if (commandLine.Length > 0 && commandLine[0] == \'"\')',
  "        {",
  "            index = commandLine.IndexOf('\"', 1);",
  "            index = index < 0 ? commandLine.Length : index + 1;",
  "        }",
  "        else",
  "        {",
  "            while (index < commandLine.Length && !char.IsWhiteSpace(commandLine[index])) index++;",
  "        }",
  "        while (index < commandLine.Length && char.IsWhiteSpace(commandLine[index])) index++;",
  "        return commandLine.Substring(index);",
  "    }",
  "",
  "    public static int Main()",
  "    {",
  '        string bun = Environment.GetEnvironmentVariable("AIDLC_TEST_BUN");',
  '        string helper = Environment.GetEnvironmentVariable("AIDLC_TEST_GIT_SHIM");',
  "        if (string.IsNullOrEmpty(bun) || string.IsNullOrEmpty(helper))",
  "        {",
  '            Console.Error.WriteLine("missing Git shim launcher environment");',
  "            return 2;",
  "        }",
  "        string forwarded = ForwardedArguments();",
  String.raw`        string arguments = "\"" + helper.Replace("\"", "\\\"") + "\"";`,
  '        if (forwarded.Length > 0) arguments += " " + forwarded;',
  "        try",
  "        {",
  "            using (Process child = new Process())",
  "            {",
  "                child.StartInfo = new ProcessStartInfo(bun, arguments)",
  "            {",
  "                UseShellExecute = false,",
  "                CreateNoWindow = true,",
  "                RedirectStandardOutput = true,",
  "                RedirectStandardError = true",
  "            };",
  "                child.Start();",
  "                Thread stdout = new Thread(() =>",
  "                    child.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput()));",
  "                Thread stderr = new Thread(() =>",
  "                    child.StandardError.BaseStream.CopyTo(Console.OpenStandardError()));",
  "                stdout.Start();",
  "                stderr.Start();",
  "                child.WaitForExit();",
  "                stdout.Join();",
  "                stderr.Join();",
  "                return child.ExitCode;",
  "            }",
  "        }",
  "        catch (Exception error)",
  "        {",
  "            Console.Error.WriteLine(error.Message);",
  "            return 1;",
  "        }",
  "    }",
  "}",
  "",
].join("\n");
let windowsGitLauncherCache: string | undefined;

const RACE_HELPER_SOURCE = [
  'import { existsSync, readdirSync, writeFileSync } from "node:fs";',
  'import { spawnSync } from "node:child_process";',
  'import { join } from "node:path";',
  "",
  "const [signal, action, workspace, checkoutName] = process.argv.slice(2);",
  'if (!signal || !action || !workspace || !checkoutName) throw new Error("missing race helper argument");',
  "",
  "function runGit(cwd: string, args: string[]): void {",
  '  const result = spawnSync("git", args, { cwd, env: process.env, stdio: "inherit" });',
  "  if (result.error) throw result.error;",
  "  if (result.status !== 0) process.exit(result.status ?? 1);",
  "}",
  "",
  "while (!existsSync(signal)) await Bun.sleep(10);",
  "// Windows-only: resolve the renamed transaction path after the signal (an",
  "// open cwd would have blocked the rename, so the helper starts in the",
  "// workspace root and finds the quarantined checkout by name).",
  "const transaction = readdirSync(workspace).find((name) =>",
  '  name.startsWith(".aidlc-workspace-sync-txn-"),',
  ");",
  'if (!transaction) throw new Error("quarantine transaction not found");',
  'const checkout = join(workspace, transaction, "orphans", checkoutName);',
  "function target(file: string): string {",
  "  return join(checkout, file);",
  "}",
  'if (action === "write-local") {',
  '  writeFileSync(target("late-local.txt"), "late local work\\n", "utf-8");',
  '} else if (action === "commit") {',
  '  writeFileSync(target("late-commit.txt"), "late commit\\n", "utf-8");',
  '  runGit(checkout, ["add", "late-commit.txt"]);',
  '  runGit(checkout, ["-c", "user.name=t255", "-c", "user.email=t255@example.com", "commit", "-q", "-m", "late commit"]);',
  '} else if (action === "write-after-proof") {',
  '  writeFileSync(target("after-proof.txt"), "after proof\\n", "utf-8");',
  "} else {",
  '  throw new Error("unknown race helper action: " + action);',
  "}",
  "",
].join("\n");

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function cachedWindowsGitLauncher(): string {
  if (windowsGitLauncherCache) return windowsGitLauncherCache;
  const sourceHash = createHash("sha256").update(WINDOWS_GIT_LAUNCHER_SOURCE).digest("hex");
  const key = createHash("sha256")
    .update(`${process.platform}\0${process.arch}\0${sourceHash}`)
    .digest("hex");
  const cacheRoot = join(tmpdir(), "aidlc-t255-git-launcher-cache");
  const binaryPath = join(cacheRoot, `${key}.exe`);
  const sourcePath = join(cacheRoot, `${key}.cs`);
  const lockPath = join(cacheRoot, `${key}.lock`);
  const compiler = join(
    process.env.WINDIR ?? "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  mkdirSync(cacheRoot, { recursive: true });

  if (!existsSync(binaryPath)) {
    const deadline = Date.now() + remainingOperationTimeoutMs(NATIVE_COMPILE_TIMEOUT_MS)!;
    let lock: number | undefined;
    while (lock === undefined) {
      try {
        lock = openSync(lockPath, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (existsSync(binaryPath)) break;
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for cached Windows Git launcher: ${lockPath}`);
        }
        sleepSync(100);
      }
    }
    if (lock !== undefined) {
      const temporaryBinary = join(cacheRoot, `${key}.${process.pid}.exe`);
      try {
        if (!existsSync(binaryPath)) {
          if (!existsSync(compiler)) {
            throw new Error(`Windows C# compiler not found: ${compiler}`);
          }
          writeFileSync(sourcePath, WINDOWS_GIT_LAUNCHER_SOURCE, "utf-8");
          const built = spawnSync(
            compiler,
            ["/nologo", "/optimize+", "/target:exe", `/out:${temporaryBinary}`, sourcePath],
            { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_COMPILE_TIMEOUT_MS) },
          );
          if (built.status !== 0) {
            throw new Error(`Windows Git launcher build failed: ${built.stderr || built.stdout}`);
          }
          renameSync(temporaryBinary, binaryPath);
        }
      } finally {
        closeSync(lock);
        rmSync(lockPath, { force: true });
        rmSync(temporaryBinary, { force: true });
      }
    }
  }

  windowsGitLauncherCache = binaryPath;
  return binaryPath;
}

if (process.platform === "win32") cachedWindowsGitLauncher();

function resolveCommand(command: string): string {
  const lookup = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: GIT_ENV,
  });
  const resolved = lookup.stdout?.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  if (lookup.status !== 0 || !resolved) {
    throw new Error(`could not resolve ${command}: ${lookup.stderr ?? ""}`);
  }
  return resolved;
}

function createGitShim(mode: GitShimMode, posixLines: string[]): NodeJS.ProcessEnv {
  const shimRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-git-shim-"));
  tmpRoots.push(shimRoot);
  const realGit = resolveCommand("git");
  const platformEnv: NodeJS.ProcessEnv = {};

  if (process.platform === "win32") {
    const helper = join(shimRoot, "git-shim.ts");
    writeFileSync(helper, WINDOWS_GIT_SHIM_SOURCE, "utf-8");
    linkSync(cachedWindowsGitLauncher(), join(shimRoot, "git.exe"));
    platformEnv.AIDLC_TEST_BUN = BUN;
    platformEnv.AIDLC_TEST_GIT_SHIM = helper;
    platformEnv.AIDLC_TEST_GIT_SHIM_MODE = mode;
  } else {
    const shim = join(shimRoot, "git");
    writeFileSync(shim, posixLines.join("\n"), "utf-8");
    chmodSync(shim, 0o755);
  }

  const env: NodeJS.ProcessEnv = {
    ...GIT_ENV,
    ...platformEnv,
    AIDLC_TEST_REAL_GIT: realGit,
  };
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === "path") delete env[name];
  }
  env.PATH = `${shimRoot}${delimiter}${process.env.PATH ?? ""}`;
  return env;
}

function slowGitEnv(signalPath: string): NodeJS.ProcessEnv {
  return {
    ...createGitShim(
      "clone",
      [
        "#!/bin/sh",
        'if [ "$1" = "clone" ]; then',
        '  : > "$AIDLC_TEST_CLONE_STARTED"',
        "  sleep 1",
        "fi",
        'exec "$AIDLC_TEST_REAL_GIT" "$@"',
        "",
      ],
    ),
    AIDLC_TEST_CLONE_STARTED: signalPath,
  };
}

function quarantineGitEnv(signalPath: string): NodeJS.ProcessEnv {
  return {
    ...createGitShim(
      "quarantine",
      [
        "#!/bin/sh",
        'case "$(pwd -P)" in',
        '  *".aidlc-workspace-sync-txn-"*"/orphans/"*)',
        '    if [ "$1" = "-c" ] && [ "$3" = "status" ]; then',
        '      : > "$AIDLC_TEST_QUARANTINE_STARTED"',
        "      sleep 1",
        "    fi",
        "    ;;",
        "esac",
        'exec "$AIDLC_TEST_REAL_GIT" "$@"',
        "",
      ],
    ),
    AIDLC_TEST_QUARANTINE_STARTED: signalPath,
  };
}

function postProofGitEnv(signalPath: string): NodeJS.ProcessEnv {
  return {
    ...createGitShim(
      "post-proof",
      [
        "#!/bin/sh",
        'case "$(pwd -P)" in',
        '  *".aidlc-workspace-sync-txn-"*"/orphans/"*)',
        '    if [ "$1" = "fsck" ]; then',
        '      "$AIDLC_TEST_REAL_GIT" "$@"',
        "      status=$?",
        '      : > "$AIDLC_TEST_FINAL_PROOF_DONE"',
        "      sleep 1",
        '      exit "$status"',
        "    fi",
        "    ;;",
        "esac",
        'exec "$AIDLC_TEST_REAL_GIT" "$@"',
        "",
      ],
    ),
    AIDLC_TEST_FINAL_PROOF_DONE: signalPath,
  };
}

const POSIX_RACE_WRITERS: Record<string, string> = {
  // Each writer holds the checkout open as its cwd across the quarantine
  // rename and mutates it through that live cwd (sh children inherit the cwd
  // fd, so relative paths follow the renamed inode). A bun helper cannot do
  // this: Bun caches process.cwd() and chdirs children to the stale path.
  "write-local":
    'while [ ! -e "$1" ]; do sleep 0.01; done; printf "late local work\\n" > late-local.txt',
  commit: [
    'while [ ! -e "$1" ]; do sleep 0.01; done',
    'printf "late commit\\n" > late-commit.txt',
    "git add late-commit.txt",
    'git -c user.name=t255 -c user.email=t255@example.com commit -q -m "late commit"',
  ].join("; "),
  "write-after-proof":
    'while [ ! -e "$1" ]; do sleep 0.01; done; printf "after proof\\n" > after-proof.txt',
};

function spawnRaceHelper(
  workspace: string,
  checkout: string,
  signalPath: string,
  action: "write-local" | "commit" | "write-after-proof",
  env: NodeJS.ProcessEnv,
) {
  if (process.platform !== "win32") {
    return Bun.spawn(["sh", "-c", POSIX_RACE_WRITERS[action], "sh", signalPath], {
      cwd: checkout,
      env,
      stdout: "ignore",
      stderr: "pipe",
    });
  }
  const helper = join(dirname(signalPath), "race-helper.ts");
  writeFileSync(helper, RACE_HELPER_SOURCE, "utf-8");
  return Bun.spawn([BUN, helper, signalPath, action, workspace, basename(checkout)], {
    cwd: workspace,
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
}

async function waitForPath(path: string): Promise<void> {
  const deadline = Date.now() + remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)!;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

const MANIFEST = `{
  // starter
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" },
    { "name": "checkout-web", "branch": "main" }
  ]
}
`;

describe("t255 workspace-sync - reconcile checkout against repos.json", () => {
  test("JSON comments do not rewrite comment-like content inside strings", () => {
    const manifest = parseWorkspaceManifest(`{
      // a real comment
      "org": "acme",
      "repos": [{
        "name": "checkout-api",
        "url": "https://example.com/a/*literal*/checkout-api.git" /* inline */
      }]
    }`);
    expect(manifest.repos[0].url).toBe(
      "https://example.com/a/*literal*/checkout-api.git",
    );
  });

  test("writes aidlc.code-workspace listing the root plus each child repo", () => {
    const ws = freshWorkspace(MANIFEST);
    expect(runSync(ws).status).toBe(0);
    const cw = JSON.parse(readFileSync(join(ws, "aidlc.code-workspace"), "utf-8"));
    expect(cw.folders).toEqual([
      { path: "." },
      { path: "checkout-api" },
      { path: "checkout-web" },
    ]);
  });

  test("a Copilot project's workspace file carries VS Code's request cap once, and keeps the team's settings", () => {
    // A multi-root window reads window-scoped settings from the workspace
    // file, so the cap in .vscode/settings.json does not reach it (#1411).
    const ws = freshWorkspace(MANIFEST);
    const stamp = join(ws, ".aidlc", "tools", "data");
    mkdirSync(stamp, { recursive: true });
    writeFileSync(join(stamp, "aidlc-stamp.json"), readFileSync(join(REPO_ROOT, "dist", "copilot", ".aidlc", "tools", "data", "aidlc-stamp.json")));
    const file = join(ws, "aidlc.code-workspace");
    const settings = () => JSON.parse(readFileSync(file, "utf-8")).settings;
    expect(runSync(ws).status).toBe(0);
    expect(settings()).toEqual({ "chat.agent.maxRequests": 200 });
    // A file with no settings yet gets it too.
    writeFileSync(file, `${JSON.stringify({ folders: [{ path: "." }] }, null, 2)}\n`);
    expect(runSync(ws).status).toBe(0);
    expect(settings()).toEqual({ "chat.agent.maxRequests": 200 });
    // The team's own settings, its value, and its removal of the key all stay.
    for (const team of [{ "chat.agent.maxRequests": 75, "editor.tabSize": 2 }, { "editor.tabSize": 2 }, {}]) {
      writeFileSync(file, `${JSON.stringify({ folders: [{ path: "." }], settings: team }, null, 2)}\n`);
      expect(runSync(ws).status, JSON.stringify(team)).toBe(0);
      expect(settings(), JSON.stringify(team)).toEqual(team);
      expect(JSON.parse(readFileSync(file, "utf-8")).folders, JSON.stringify(team)).toHaveLength(3);
    }
  });

  test("a project without Copilot gets no settings in its workspace file", () => {
    const ws = freshWorkspace(MANIFEST);
    expect(runSync(ws).status).toBe(0);
    expect(JSON.parse(readFileSync(join(ws, "aidlc.code-workspace"), "utf-8")).settings).toBeUndefined();
  });

  test("writes a managed .gitignore block of /{name}/ entries", () => {
    const ws = freshWorkspace(MANIFEST);
    expect(runSync(ws).status).toBe(0);
    const gi = readFileSync(join(ws, ".gitignore"), "utf-8");
    expect(gi).toContain("# >>> aidlc workspace-sync managed");
    expect(gi).toContain("\n/.aidlc-workspace-sync-recovery-*/\n");
    // The staging folder a clone cut off by a host timeout leaves behind.
    expect(gi).toContain("\n/.aidlc-workspace-sync-txn-*/\n");
    expect(gi).toContain("\n/checkout-api/\n");
    expect(gi).toContain("\n/checkout-web/\n");
    expect(gi).toContain("# <<< aidlc workspace-sync managed <<<");
  });

  test("a repo folder named with a space gets its own managed line, which git reads as that folder", () => {
    const ws = freshWorkspace('{ "org": "acme", "repos": [{ "name": "my lib" }] }', ["my lib"]);
    expect(runSync(ws).status).toBe(0);
    expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toContain("\n/my lib/\n");
    git(ws, "init", "-q");
    writeFileSync(join(ws, "my lib", "a.txt"), "x\n", "utf-8");
    writeFileSync(join(ws, "my libs.txt"), "x\n", "utf-8");
    const ignored = (path: string) => spawnSync("git", ["-C", ws, "check-ignore", "-q", path], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    }).status;
    expect(ignored("my lib/a.txt")).toBe(0);
    expect(ignored("my libs.txt")).toBe(1);
  });

  test("is idempotent and preserves hand-owned lines outside the gates", () => {
    const ws = freshWorkspace(MANIFEST);
    expect(runSync(ws).status).toBe(0);
    // A human appends their own ignore rule after the managed block.
    const giPath = join(ws, ".gitignore");
    writeFileSync(giPath, `${readFileSync(giPath, "utf-8")}\n# mine\n*.log\n`, "utf-8");
    const afterEdit = readFileSync(giPath, "utf-8");
    // Re-run: managed block unchanged, hand-owned lines survive.
    expect(runSync(ws).status).toBe(0);
    const afterRerun = readFileSync(giPath, "utf-8");
    expect(afterRerun).toBe(afterEdit);
    expect(afterRerun).toContain("# mine\n*.log\n");
  });

  test("replaced generated files are retained for recovery", () => {
    const ws = freshWorkspace(MANIFEST);
    expect(runSync(ws).status).toBe(0);
    const oldGitignore = readFileSync(join(ws, ".gitignore"), "utf-8");
    const oldWorkspace = readFileSync(join(ws, CODE_WORKSPACE_NAME), "utf-8");
    writeFileSync(
      join(ws, "repos.json"),
      `{
  "org": "acme",
  "repos": [
    { "name": "checkout-web", "branch": "main" },
    { "name": "checkout-api", "branch": "main" }
  ]
}`,
      "utf-8",
    );

    expect(runSync(ws).status).toBe(0);
    const recovery = readdirSync(ws).find((name) =>
      name.startsWith(".aidlc-workspace-sync-recovery-"),
    );
    expect(recovery).toBeDefined();
    const backups = join(ws, recovery!, "generated-file-backups");
    expect(readFileSync(join(backups, "gitignore"), "utf-8")).toBe(oldGitignore);
    expect(readFileSync(join(backups, CODE_WORKSPACE_NAME), "utf-8")).toBe(
      oldWorkspace,
    );
  });

  test("leaves a child repo that is already on disk untouched (no re-clone)", () => {
    const ws = freshWorkspace(MANIFEST);
    // Sentinel inside an existing repo dir - survives iff sync does not touch it.
    writeFileSync(join(ws, "checkout-api", "sentinel.txt"), "keep me", "utf-8");
    const r = runSync(ws);
    expect(r.status).toBe(0);
    expect(r.out).toContain("already on disk");
    expect(readFileSync(join(ws, "checkout-api", "sentinel.txt"), "utf-8")).toBe("keep me");
  });

  test("exits non-zero with a clear message when repos.json is missing", () => {
    const ws = mkdtempSync(join(tmpdir(), "aidlc-t255-nomani-"));
    tmpRoots.push(ws);
    const r = runSync(ws);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("repos.json");
  });

  test("fails clearly when a child dir exists but is not a git checkout", () => {
    // Present dir with files and NO .git - a broken state sync must not
    // silently accept. (An empty folder is a place to clone into.)
    const ws = freshWorkspace(MANIFEST, []);
    mkdirSync(join(ws, "checkout-api"), { recursive: true });
    writeFileSync(join(ws, "checkout-api", "notes.txt"), "not a repo\n", "utf-8");
    const r = runSync(ws);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("not a git checkout");
  });

  // --- Preflight gate: orphan detection, dirty/unpushed refusal, branch warns ---

  test("orphan clean+pushed BLOCKS without --force", () => {
    // repos.json lists only checkout-api; checkout-web is a real clean+pushed
    // orphan. Without --force the tool must refuse and make zero changes.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");

    const r = runSync(ws);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("checkout-web");
    expect(r.out).toContain("--force");
    // Orphan dir was NOT removed (atomic: no changes made)
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(existsSync(join(ws, "aidlc.code-workspace"))).toBe(false);
  });

  test("orphan clean+pushed is removed from the active set and retained for recovery", () => {
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");

    const r = runSync(ws, ["--force"]);
    expect(r.status).toBe(0);
    expect(existsSync(join(ws, "checkout-web"))).toBe(false);
    const recovery = readdirSync(ws).find((name) =>
      name.startsWith(".aidlc-workspace-sync-recovery-"),
    );
    expect(recovery).toBeDefined();
    expect(
      readFileSync(join(ws, recovery!, "checkout-web", "README.md"), "utf-8"),
    ).toContain("# checkout-web");
    const gi = readFileSync(join(ws, ".gitignore"), "utf-8");
    expect(gi).toContain("/checkout-api/");
    expect(gi).not.toContain("/checkout-web/");
    const cw = JSON.parse(readFileSync(join(ws, "aidlc.code-workspace"), "utf-8"));
    expect(cw.folders).toEqual([{ path: "." }, { path: "checkout-api" }]);
  });

  test("a large tracked-file listing still lets a clean pushed orphan move to recovery", () => {
    const ws = freshRealWorkspace('{"repos":[]}');
    const repo = makeRepo(ws, "large");
    // Repeat the paths in Git's output without requiring thousands of loose objects.
    const prefix = "tracked-".repeat(15);
    for (let i = 0; i < 9000; i++) writeFileSync(join(repo, prefix + i), "");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "large tracked index");
    git(repo, "push", "-q");

    const result = runSync(ws, ["--force"]);
    expect(result.status, result.out).toBe(0);
    const recovery = readdirSync(ws).find((name) => name.startsWith(".aidlc-workspace-sync-recovery-"));
    expect(recovery).toBeDefined();
    expect(existsSync(join(ws, recovery!, "large", prefix + 8999))).toBe(true);
  });

  test("dirty orphan BLOCKS even with --force", () => {
    // checkout-web is an orphan with an uncommitted file - dirty state means
    // it cannot be auto-removed even under --force (unrecoverable).
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");
    writeFileSync(join(ws, "checkout-web", "dirty.txt"), "uncommitted change", "utf-8");

    const r = runSync(ws, ["--force"]);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(r.out).toContain("checkout-web");
    expect(r.out).toContain("dirty working tree");
  });

  test("unpushed orphan BLOCKS even with --force", () => {
    // checkout-web has commits not yet pushed to origin - unrecoverable, so
    // --force must still refuse.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");
    writeFileSync(join(ws, "checkout-web", "extra.md"), "unpushed", "utf-8");
    git(join(ws, "checkout-web"), "add", "-A");
    git(join(ws, "checkout-web"), "commit", "-q", "-m", "unpushed commit");

    const r = runSync(ws, ["--force"]);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(r.out).toContain("checkout-web");
    expect(r.out).toContain("unpushed commits");
  });

  test("branch mismatch exits 2 (synced-with-warnings) and does not switch branch", () => {
    // checkout-api is on feature/x but the manifest's branch is main - advisory
    // only; run must exit 2 (applied-with-warnings) and leave the branch as-is.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "feature/x" });

    const r = runSync(ws);
    expect(r.status).toBe(2);
    expect(r.out).toContain("feature/x");
    expect(r.out).toContain("main");
    // The advisory names its source: repos.json (the explicit branch is set).
    expect(r.out).toContain("repos.json");
    expect(r.out).toContain("NOT fully in sync");
    // The warning/yellow path is also escape-free when captured (non-TTY) - this
    // exercises the color gate on the exit-2 path, not just the green success path.
    expect(r.out).not.toContain("\x1b[");
    const head = git(join(ws, "checkout-api"), "rev-parse", "--abbrev-ref", "HEAD");
    expect(head).toBe("feature/x");
  });

  test("detached-HEAD orphan with unpushed commit BLOCKS even with --force", () => {
    // Regression test for the detached-HEAD data-loss hole.
    // Build a clean+pushed orphan (all branches fully pushed), then detach HEAD
    // and make an extra commit reachable only from HEAD (no branch points to it).
    // Under a naive `--branches` query that commit is invisible → wrongly removed.
    // Under the `--branches HEAD` query it is caught → blocks as expected.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web"); // orphan: pushed+clean so far

    const webDir = join(ws, "checkout-web");
    // Detach HEAD (still pointing at the pushed commit - clean, no unpushed branches)
    git(webDir, "checkout", "--detach");
    // Now make a commit reachable only from HEAD (no branch)
    writeFileSync(join(webDir, "detached.md"), "detached-head commit", "utf-8");
    git(webDir, "add", "-A");
    git(webDir, "commit", "-q", "-m", "detached HEAD commit not on any branch");

    const r = runSync(ws, ["--force"]);
    expect(r.status).not.toBe(0);
    // Orphan dir MUST survive - the detached commit would be destroyed otherwise
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(r.out).toContain("checkout-web");
    expect(r.out).toContain("unpushed commits");
  });

  test("stashed orphan BLOCKS even with --force", () => {
    // checkout-web is an orphan that is clean+pushed on its branch, but has a
    // stash entry. Stashed work is local-only and not recoverable from remote,
    // so --force must still refuse.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");

    const webDir = join(ws, "checkout-web");
    // Modify a tracked file and stash it - working tree is clean but stash list is non-empty
    writeFileSync(join(webDir, "README.md"), "stashed change\n", "utf-8");
    git(webDir, "stash");

    const r = runSync(ws, ["--force"]);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(r.out).toContain("checkout-web");
    expect(r.out).toContain("stashed changes");
  });

  test("ignored, config-hidden, and index-hidden files BLOCK --force removal", () => {
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`;

    const ignoredWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ignoredWs, "checkout-api");
    const ignoredRepo = makeRepo(ignoredWs, "checkout-web");
    writeFileSync(join(ignoredRepo, ".gitignore"), "secret.env\n", "utf-8");
    git(ignoredRepo, "add", ".gitignore");
    git(ignoredRepo, "commit", "-q", "-m", "ignore local secret");
    git(ignoredRepo, "push", "-q", "origin", "main");
    writeFileSync(join(ignoredRepo, "secret.env"), "do not delete\n", "utf-8");
    const ignored = runSync(ignoredWs, ["--force"]);
    expect(ignored.status).toBe(1);
    expect(ignored.out).toContain("ignored files");
    expect(existsSync(join(ignoredRepo, "secret.env"))).toBe(true);

    const hiddenWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(hiddenWs, "checkout-api");
    const hiddenRepo = makeRepo(hiddenWs, "checkout-web");
    git(hiddenRepo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(hiddenRepo, ".hidden-local"), "do not delete\n", "utf-8");
    const hidden = runSync(hiddenWs, ["--force"]);
    expect(hidden.status).toBe(1);
    expect(hidden.out).toContain("dirty working tree");
    expect(existsSync(join(hiddenRepo, ".hidden-local"))).toBe(true);

    const indexWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(indexWs, "checkout-api");
    const indexRepo = makeRepo(indexWs, "checkout-web");
    git(indexRepo, "update-index", "--assume-unchanged", "README.md");
    writeFileSync(join(indexRepo, "README.md"), "hidden tracked edit\n", "utf-8");
    const indexHidden = runSync(indexWs, ["--force"]);
    expect(indexHidden.status).toBe(1);
    expect(indexHidden.out).toContain("assume-unchanged");
    expect(readFileSync(join(indexRepo, "README.md"), "utf-8")).toBe(
      "hidden tracked edit\n",
    );
  });

  test("empty untracked directories BLOCK --force removal", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    mkdirSync(join(orphan, "local-empty-dir"));

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("untracked filesystem entries");
    expect(existsSync(join(orphan, "local-empty-dir"))).toBe(true);
  });

  test("live remote queries reject stale refs, local tags, and reflog-only commits", () => {
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`;

    const staleWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(staleWs, "checkout-api");
    const staleRepo = makeRepo(staleWs, "checkout-web");
    const staleRemote = git(staleRepo, "remote", "get-url", "origin");
    git(staleRemote, "update-ref", "-d", "refs/heads/main");
    const stale = runSync(staleWs, ["--force"]);
    expect(stale.status).toBe(1);
    expect(stale.out).toContain("live remotes");
    expect(existsSync(staleRepo)).toBe(true);

    const tagWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(tagWs, "checkout-api");
    const tagRepo = makeRepo(tagWs, "checkout-web");
    git(tagRepo, "tag", "local-release");
    const tag = runSync(tagWs, ["--force"]);
    expect(tag.status).toBe(1);
    expect(tag.out).toContain("refs/tags/local-release");
    expect(existsSync(tagRepo)).toBe(true);

    const reflogWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(reflogWs, "checkout-api");
    const reflogRepo = makeRepo(reflogWs, "checkout-web");
    writeFileSync(join(reflogRepo, "only-in-reflog"), "local commit\n", "utf-8");
    git(reflogRepo, "add", "only-in-reflog");
    git(reflogRepo, "commit", "-q", "-m", "local then reset");
    git(reflogRepo, "reset", "-q", "--hard", "origin/main");
    const reflog = runSync(reflogWs, ["--force"]);
    expect(reflog.status).toBe(1);
    expect(reflog.out).toContain("reflog-only commits");
    expect(existsSync(reflogRepo)).toBe(true);
  });

  test("a tracking ref whose server-side branch vanished BLOCKS removal", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    git(orphan, "checkout", "-q", "-b", "remote-only");
    writeFileSync(join(orphan, "remote-only.txt"), "remote branch\n", "utf-8");
    git(orphan, "add", "remote-only.txt");
    git(orphan, "commit", "-q", "-m", "remote-only branch");
    git(orphan, "push", "-q", "-u", "origin", "remote-only");
    git(orphan, "checkout", "-q", "main");
    git(orphan, "branch", "-D", "remote-only");
    const remote = git(orphan, "remote", "get-url", "origin");
    git(remote, "update-ref", "-d", "refs/heads/remote-only");
    git(orphan, "reflog", "expire", "--expire=now", "--all");

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("refs/remotes/origin/remote-only");
    expect(existsSync(orphan)).toBe(true);
  });

  test("an advertised ref whose objects cannot be fetched BLOCKS removal", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const remote = git(orphan, "remote", "get-url", "origin");

    // Keep refs/heads/main intact so ls-remote still advertises the matching
    // OID, but remove the object store that would make the checkout recoverable.
    rmSync(join(remote, "objects"), { recursive: true, force: true });
    mkdirSync(join(remote, "objects", "info"), { recursive: true });
    mkdirSync(join(remote, "objects", "pack"), { recursive: true });

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("object graph could not be fetched");
    expect(existsSync(orphan)).toBe(true);
  });

  test("unreachable local Git objects BLOCK removal", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const dangling = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: orphan,
      encoding: "utf-8",
      env: GIT_ENV,
      input: "local-only object\n",
    });
    expect(dangling.status).toBe(0);

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("unreachable local Git objects");
    expect(existsSync(orphan)).toBe(true);
  });

  test("a remote stored inside its checkout cannot authorize deletion", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web", { withRemote: false });
    git(orphan, "remote", "add", "origin", ".");

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("stores recovery data inside the checkout");
    expect(existsSync(orphan)).toBe(true);
  });

  test("a local remote whose alternates depend on the orphan BLOCKS removal", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web", { withRemote: false });
    const externalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-alternate-"));
    tmpRoots.push(externalRoot);
    const remote = join(externalRoot, "remote.git");
    git(externalRoot, "init", "--quiet", "--bare", remote);
    mkdirSync(join(remote, "objects", "info"), { recursive: true });
    writeFileSync(
      join(remote, "objects", "info", "alternates"),
      `${join(orphan, ".git", "objects")}\n`,
      "utf-8",
    );
    mkdirSync(join(remote, "refs", "heads"), { recursive: true });
    writeFileSync(
      join(remote, "refs", "heads", "main"),
      `${git(orphan, "rev-parse", "HEAD")}\n`,
      "utf-8",
    );
    git(orphan, "remote", "add", "origin", remote);

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("object alternates depend on recovery data");
    expect(existsSync(orphan)).toBe(true);
  });

  test("relative local remote URLs are resolved from the checkout before probing", () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const absoluteRemote = git(orphan, "remote", "get-url", "origin");
    git(orphan, "remote", "set-url", "origin", relative(orphan, absoluteRemote));

    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(0);
    expect(existsSync(orphan)).toBe(false);
    expect(
      readdirSync(ws).some((name) =>
        name.startsWith(".aidlc-workspace-sync-recovery-"),
      ),
    ).toBe(true);
  });

  test("secondary worktrees, submodules, and LFS object stores BLOCK removal", () => {
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`;

    const worktreeWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(worktreeWs, "checkout-api");
    const worktreeRepo = makeRepo(worktreeWs, "checkout-web");
    const linkedRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-linked-"));
    tmpRoots.push(linkedRoot);
    git(worktreeRepo, "worktree", "add", "-q", "-b", "secondary", join(linkedRoot, "wt"));
    const worktree = runSync(worktreeWs, ["--force"]);
    expect(worktree.status).toBe(1);
    expect(worktree.out).toContain("secondary linked worktrees");
    expect(existsSync(worktreeRepo)).toBe(true);

    const subSourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const subSource = makeRepo(subSourceWs, "sub-source");
    const subRemote = git(subSource, "remote", "get-url", "origin");
    git(subRemote, "symbolic-ref", "HEAD", "refs/heads/main");
    const submoduleWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(submoduleWs, "checkout-api");
    const submoduleRepo = makeRepo(submoduleWs, "checkout-web");
    git(
      submoduleRepo,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      subRemote,
      "vendor/sub",
    );
    git(submoduleRepo, "commit", "-q", "-am", "add submodule");
    git(submoduleRepo, "push", "-q", "origin", "main");
    const submodule = runSync(submoduleWs, ["--force"]);
    expect(submodule.status).toBe(1);
    expect(submodule.out).toContain("submodule repositories");
    expect(existsSync(submoduleRepo)).toBe(true);

    const lfsWs = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(lfsWs, "checkout-api");
    const lfsRepo = makeRepo(lfsWs, "checkout-web");
    const lfsObject = join(lfsRepo, ".git", "lfs", "objects", "aa", "bb");
    mkdirSync(lfsObject, { recursive: true });
    writeFileSync(join(lfsObject, "local-object"), "not uploaded\n", "utf-8");
    const lfs = runSync(lfsWs, ["--force"]);
    expect(lfs.status).toBe(1);
    expect(lfs.out).toContain("local Git LFS objects");
    expect(existsSync(lfsRepo)).toBe(true);
  });

  test("unsafe, nested, and duplicate manifest names fail before any clone", () => {
    const cases = [
      {
        repos: [{ name: "../escaped", url: "/does/not/matter" }],
        message: "its name is not one folder's name",
      },
      {
        repos: [{ name: "nested/repo", url: "/does/not/matter" }],
        message: "its name is not one folder's name",
      },
      {
        repos: [{ name: "same" }, { name: "same" }],
        message: "duplicate repo name",
      },
    ];
    for (const entry of cases) {
      const ws = freshRealWorkspace(
        JSON.stringify({ org: "acme", repos: entry.repos }),
      );
      const escaped = join(ws, "..", "escaped");
      const existedBefore = existsSync(escaped);
      const result = runSync(ws);
      expect(result.status).toBe(1);
      expect(result.out).toContain(entry.message);
      expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
      expect(existsSync(escaped)).toBe(existedBefore);
    }
  });

  test("failed later clone leaves no earlier clone or generated files", () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [
          { name: "checkout-api", branch: "main", url: remote },
          {
            name: "checkout-web",
            branch: "main",
            url: join(sourceWs, "missing.git"),
          },
        ],
      }),
    );
    const result = runSync(ws);
    expect(result.status).toBe(1);
    expect(result.out).toContain("git clone failed for checkout-web");
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
    expect(existsSync(join(ws, "checkout-web"))).toBe(false);
    expect(existsSync(join(ws, ".gitignore"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a .gitignore edit during a slow clone aborts without losing the edit", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [{ name: "checkout-api", branch: "main", url: remote }],
      }),
    );
    const original = "# hand-owned\n";
    writeFileSync(join(ws, ".gitignore"), original, "utf-8");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const running = runSyncAsync(ws, [], slowGitEnv(signal));
    await waitForPath(signal);
    const edited = `${original}# concurrent edit\n`;
    writeFileSync(join(ws, ".gitignore"), edited, "utf-8");

    const result = await running;
    expect(result.status).toBe(1);
    expect(result.out).toContain("changed while workspace-sync was staging");
    expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toBe(edited);
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a repos.json edit during a slow clone invalidates the staged plan", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [{ name: "checkout-api", branch: "main", url: remote }],
      }),
    );
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const running = runSyncAsync(ws, [], slowGitEnv(signal));
    await waitForPath(signal);
    const edited = '{ "org": "acme", "repos": [] }\n';
    writeFileSync(join(ws, "repos.json"), edited, "utf-8");

    const result = await running;
    expect(result.status).toBe(1);
    expect(result.out).toContain("stale plan was not applied");
    expect(readFileSync(join(ws, "repos.json"), "utf-8")).toBe(edited);
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a recovery-name collision never removes the prior recovery directory", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [{ name: "checkout-api", branch: "main", url: remote }],
      }),
    );
    writeFileSync(join(ws, ".gitignore"), "# prior\n", "utf-8");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const running = runSyncAsync(ws, [], slowGitEnv(signal));
    await waitForPath(signal);
    const transaction = readdirSync(ws).find((name) =>
      name.startsWith(".aidlc-workspace-sync-txn-"),
    );
    expect(transaction).toBeDefined();
    const recovery = join(
      ws,
      transaction!.replace(
        ".aidlc-workspace-sync-txn-",
        ".aidlc-workspace-sync-recovery-",
      ),
    );
    mkdirSync(recovery);
    writeFileSync(join(recovery, "prior.txt"), "retain me\n", "utf-8");

    const result = await running;
    expect(result.status).toBe(1);
    expect(readFileSync(join(recovery, "prior.txt"), "utf-8")).toBe("retain me\n");
    expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toBe("# prior\n");
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
  });

  test("a later install failure rolls back an orphan already moved", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [
          { name: "checkout-api", branch: "main", url: remote },
        ],
      }),
    );
    const orphan = makeRepo(ws, "checkout-web");
    writeFileSync(join(ws, ".gitignore"), "# original\n", "utf-8");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const running = runSyncAsync(ws, ["--force"], slowGitEnv(signal));
    await waitForPath(signal);
    const transaction = readdirSync(ws).find((name) =>
      name.startsWith(".aidlc-workspace-sync-txn-"),
    );
    expect(transaction).toBeDefined();
    const backups = join(ws, transaction!, "backups");
    if (process.platform === "win32") {
      mkdirSync(join(backups, "gitignore"));
    } else {
      chmodSync(backups, 0o500);
    }

    const result = await running;
    expect(result.status).toBe(1);
    expect(existsSync(orphan)).toBe(true);
    expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toBe("# original\n");
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a fresh clone checks out the explicitly declared branch", () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    git(source, "checkout", "-q", "-b", "develop");
    writeFileSync(join(source, "develop.txt"), "develop\n", "utf-8");
    git(source, "add", "develop.txt");
    git(source, "commit", "-q", "-m", "develop");
    git(source, "push", "-q", "-u", "origin", "develop");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [
          { name: "checkout-api", branch: "develop", url: remote },
        ],
      }),
    );
    const result = runSync(ws);
    expect(result.status).toBe(0);
    expect(git(join(ws, "checkout-api"), "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "develop",
    );
    expect(existsSync(join(ws, "checkout-api", "develop.txt"))).toBe(true);
  });

  test("a token in a clone address is masked on screen while git gets the address whole", () => {
    const sourceWs = freshRealWorkspace('{ "org": "fake-org", "repos": [] }');
    const remote = git(makeRepo(sourceWs, "source"), "remote", "get-url", "origin");
    const plainRemote = git(makeRepo(sourceWs, "plain"), "remote", "get-url", "origin");
    const tokenUrl = "https://t255-user:FAKE-TOKEN-t255@example.invalid/fake-org/checkout-api.git";
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "fake-org",
        repos: [
          { name: "checkout-api", branch: "main", url: tokenUrl },
          { name: "checkout-web", branch: "main", url: plainRemote },
        ],
      }),
    );
    // git rewrites only this exact address to the local remote, so the clone
    // succeeds offline only when git received it with its userinfo.
    const result = runSync(ws, [], {
      ...GIT_ENV,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: tokenUrl,
    });
    expect(result.out).not.toContain("FAKE-TOKEN");
    expect(result.out).toContain(
      "cloning checkout-api from https://***@example.invalid/fake-org/checkout-api.git (branch main) into " +
        `${join(ws, "checkout-api").replaceAll("\\", "/")} ...`,
    );
    expect(result.out).toContain(`cloning checkout-web from ${plainRemote} (branch main) into ${join(ws, "checkout-web").replaceAll("\\", "/")} ...`);
    expect(result.status).toBe(0);
    expect(git(join(ws, "checkout-api"), "config", "--get", "remote.origin.url")).toBe(tokenUrl);
  });

  // The org makes no address: a repo listed by name alone is not cloned, and
  // git never hears of github.com under the org. The rewrite sends that address
  // to a real repo, so a clone of it would go through.
  test("a repo listed by name alone under an org is not cloned, and one line asks for its url", () => {
    const sourceWs = freshRealWorkspace('{ "repos": [] }');
    const remote = git(makeRepo(sourceWs, "source"), "remote", "get-url", "origin");
    const ws = freshRealWorkspace(JSON.stringify({ org: "acme", repos: [{ name: "checkout-api" }] }));
    const result = runSync(ws, [], {
      ...GIT_ENV,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: "git@github.com:acme/checkout-api.git",
    });
    expect(result.status, result.out).toBe(2);
    expect(result.out).toContain('repos.json gives it no "url" to clone it from: add its "url" in repos.json, or in ');
    expect(result.out).not.toContain('"org"');
    expect(result.out).not.toContain("github.com");
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
  });

  test("clone-failure text from git hides userinfo; addresses without it print unchanged", () => {
    expect(
      maskUserinfo(
        "fatal: unable to access 'https://t255-user:FAKE-TOKEN-t255@example.invalid/fake-org/repo.git/': Could not resolve host",
      ),
    ).toBe("fatal: unable to access 'https://***@example.invalid/fake-org/repo.git/': Could not resolve host");
    expect(maskUserinfo("https://FAKE-TOKEN-t255@example.invalid/fake-org/repo.git")).toBe(
      "https://***@example.invalid/fake-org/repo.git",
    );
    expect(maskUserinfo("http://t255-user:p@ss-FAKE-TOKEN@127.0.0.1:9/repo.git")).toBe(
      "http://***@127.0.0.1:9/repo.git",
    );
    for (const address of [
      "git@github.com:fake-org/repo.git",
      "https://example.invalid/fake-org/repo@v1.git",
      "/srv/git/repo.git",
      "C:\\git\\repo.git",
      "file:///srv/git/repo.git",
    ]) {
      expect(maskUserinfo(address)).toBe(address);
    }
  });

  test("orphan changes during a slow clone abort the transaction", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [
          { name: "checkout-api", branch: "main", url: remote },
        ],
      }),
    );
    const orphan = makeRepo(ws, "checkout-web");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const running = runSyncAsync(ws, ["--force"], slowGitEnv(signal));
    await waitForPath(signal);
    writeFileSync(join(orphan, "late-local.txt"), "created during clone\n", "utf-8");
    const result = await running;
    expect(result.status).toBe(1);
    expect(result.out).toContain("changed after preflight");
    expect(existsSync(join(orphan, "late-local.txt"))).toBe(true);
    expect(existsSync(join(ws, "checkout-api"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("an open-directory writer during quarantine cannot lose its file", async () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "quarantine-started");
    const env = quarantineGitEnv(signal);

    // POSIX holds cwd open across the rename. Windows resolves the quarantined
    // path after the signal because an open cwd would prevent the rename.
    const writer = spawnRaceHelper(ws, orphan, signal, "write-local", env);
    const running = runSyncAsync(ws, ["--force"], env);
    const [result, writerStatus] = await Promise.all([running, writer.exited]);

    expect(writerStatus).toBe(0);
    expect(result.status).toBe(1);
    expect(result.out).toContain("changed during quarantine");
    expect(readFileSync(join(orphan, "late-local.txt"), "utf-8")).toBe(
      "late local work\n",
    );
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a clean commit made during quarantine is caught by the repeated remote proof", async () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "quarantine-started");
    const env = quarantineGitEnv(signal);
    const writer = spawnRaceHelper(ws, orphan, signal, "commit", env);

    const running = runSyncAsync(ws, ["--force"], env);
    const [result, writerStatus] = await Promise.all([running, writer.exited]);
    expect(writerStatus).toBe(0);
    expect(result.status).toBe(1);
    expect(result.out).toContain("changed during quarantine");
    expect(result.out).toContain("unpushed commits");
    expect(existsSync(join(orphan, "late-commit.txt"))).toBe(true);
  });

  test("a write after the final proof remains in the retained recovery copy", async () => {
    const ws = freshRealWorkspace(`{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`);
    makeRepo(ws, "checkout-api");
    const orphan = makeRepo(ws, "checkout-web");
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "final-proof-done");
    const env = postProofGitEnv(signal);
    const writer = spawnRaceHelper(ws, orphan, signal, "write-after-proof", env);

    const running = runSyncAsync(ws, ["--force"], env);
    const [result, writerStatus] = await Promise.all([running, writer.exited]);
    expect(writerStatus).toBe(0);
    expect(result.status).toBe(0);
    expect(existsSync(orphan)).toBe(false);

    const recovery = readdirSync(ws).find((name) =>
      name.startsWith(".aidlc-workspace-sync-recovery-"),
    );
    expect(recovery).toBeDefined();
    expect(
      readFileSync(join(ws, recovery!, "checkout-web", "after-proof.txt"), "utf-8"),
    ).toBe("after proof\n");
  });

  test("concurrent syncs serialize a shared clone destination", async () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({
        org: "acme",
        repos: [
          { name: "checkout-api", branch: "main", url: remote },
        ],
      }),
    );
    const signalRoot = mkdtempSync(join(tmpdir(), "aidlc-t255-signal-"));
    tmpRoots.push(signalRoot);
    const signal = join(signalRoot, "clone-started");
    const env = {
      ...slowGitEnv(signal),
      // A live sync can legitimately exceed the generic stale threshold.
      // Keep this tiny so the test proves another sync cannot reap it by age.
      AIDLC_LOCK_STALE_MS: "25",
    };
    const first = runSyncAsync(ws, [], env);
    await waitForPath(signal);
    const second = runSyncAsync(ws, [], env);
    const [one, two] = await Promise.all([first, second]);
    expect(one.status).toBe(0);
    expect(two.status).toBe(0);
    expect(git(join(ws, "checkout-api"), "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "main",
    );
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(true);
  });

  test("invalid generated-file destination cannot delete an approved orphan", () => {
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [{ "name": "checkout-api", "branch": "main" }]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api");
    makeRepo(ws, "checkout-web");
    mkdirSync(join(ws, ".gitignore"));
    const result = runSync(ws, ["--force"]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("not a regular file");
    expect(existsSync(join(ws, "checkout-web"))).toBe(true);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("dangling generated-file symlinks are rejected without replacement", () => {
    for (const name of [".gitignore", CODE_WORKSPACE_NAME]) {
      const ws = freshWorkspace(MANIFEST);
      const output = join(ws, name);
      symlinkSync(join(ws, "missing-target"), output);

      const result = runSync(ws);
      expect(result.status).toBe(1);
      expect(result.out).toContain("not a regular file");
      expect(lstatSync(output).isSymbolicLink()).toBe(true);
      expect(existsSync(join(ws, "missing-target"))).toBe(false);
    }
  });

  test("output contains no ANSI escape codes when captured (non-TTY = no color)", () => {
    // runSync uses spawnSync which has no TTY attached, so COLOR must be false
    // and all output must be plain text - this protects every toContain() assertion
    // in this suite from silently breaking if the TTY gate is ever mis-wired.
    const ws = freshWorkspace(MANIFEST);
    const r = runSync(ws);
    expect(r.out).not.toContain("\x1b[");
  });

  // --- Optional `branch`: detection fallback + validation --------------------

  test("omitted branch, on detected default → no warning (exit 0)", () => {
    // No "branch" in the entry; origin/HEAD → main and the checkout is on main,
    // so the detected-default fallback finds no drift.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "main" });

    const r = runSync(ws);
    expect(r.status).toBe(0);
    expect(r.out).toContain("workspace in sync");
    // No branch advisory of any kind.
    expect(r.out).not.toContain("is on");
    expect(r.out).not.toContain("\x1b[");
  });

  test("omitted branch, off the detected default → warning (exit 2)", () => {
    // origin/HEAD → main, but HEAD is checked out on feature/x. With "branch"
    // omitted the expected branch is the detected origin default → drift warns.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    // Origin default stays main; move HEAD onto a second branch.
    makeRepo(ws, "checkout-api", { branch: "main" });
    const dir = join(ws, "checkout-api");
    git(dir, "checkout", "-q", "-b", "feature/x");

    const r = runSync(ws);
    expect(r.status).toBe(2);
    expect(r.out).toContain("feature/x");
    expect(r.out).toContain("main");
    // Source label for the omitted case names the origin default, not repos.json.
    expect(r.out).toContain("origin default");
    expect(r.out).toContain("NOT fully in sync");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
    expect(r.out).not.toContain("\x1b[");
  });

  test("omitted branch, default undetectable → no warning (exit 0)", () => {
    // No origin (withRemote:false) ⇒ symbolic-ref refs/remotes/origin/HEAD fails
    // ⇒ detectDefaultBranch returns null ⇒ the check is skipped entirely.
    // The repo is on a SENTINEL branch no fabrication would return, so if
    // detectDefaultBranch were broken to invent a default (e.g. "main") instead
    // of returning null, expected would differ from the checkout → a warning
    // would fire → exit 2 → this test fails. That is what makes it bite on the
    // null-skip invariant rather than a coincidental match.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "hotfix/sentinel", withRemote: false });

    const r = runSync(ws);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("is on");
    expect(r.out).not.toContain("\x1b[");
  });

  test("explicit branch set, matching checkout → no warning (exit 0)", () => {
    // Explicit branch develop, checkout on develop → set-path compares against
    // the literal branch (independent of origin's default).
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "develop" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "develop" });

    const r = runSync(ws);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("is on");
    expect(r.out).not.toContain("\x1b[");
  });

  test("explicit branch set, differing checkout → warning names repos.json (exit 2)", () => {
    // Manifest expects main; origin default AND checkout are feature/x. The
    // explicit branch wins over the detected default → warns, source repos.json.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "branch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "feature/x" });

    const r = runSync(ws);
    expect(r.status).toBe(2);
    expect(r.out).toContain("feature/x");
    expect(r.out).toContain("main");
    // Source label proves the explicit branch was used, not the origin default.
    expect(r.out).toContain("repos.json");
    expect(r.out).not.toContain("origin default");
    expect(r.out).not.toContain("\x1b[");
  });

  test("validation rejects a non-string / empty branch when present", () => {
    // Empty-string branch and wrong-type branch both fail in readManifest,
    // before any git call - exit 1, and no aidlc.code-workspace is written.
    for (const bad of ['{ "name": "checkout-api", "branch": "" }', '{ "name": "checkout-api", "branch": 123 }']) {
      const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    ${bad}
  ]
}`;
      const ws = freshWorkspace(SINGLE_MANIFEST, ["checkout-api"]);
      const r = runSync(ws);
      expect(r.status).toBe(1);
      expect(r.out).toContain("branch");
      expect(r.out).toContain("checkout-api");
      // Validation fails before any mutation.
      expect(existsSync(join(ws, "aidlc.code-workspace"))).toBe(false);
    }
  });

  test("legacy defaultBranch key is ignored gracefully (exit 0)", () => {
    // The old key is unknown JSON - parses fine and behaves as "branch
    // omitted": checkout on the detected origin default → no warning.
    const SINGLE_MANIFEST = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "defaultBranch": "main" }
  ]
}`;
    const ws = freshRealWorkspace(SINGLE_MANIFEST);
    makeRepo(ws, "checkout-api", { branch: "main" });

    const r = runSync(ws);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("is on");
    expect(r.out).not.toContain("\x1b[");
  });

  test("per-entry url override is accepted (validated, not derived from org)", () => {
    // A non-empty "url" is valid and does not trip validation; a blank "url"
    // counts as not set, so the org default applies. The clone path itself is
    // covered with local bare remotes, so we only assert the validation
    // contract here.
    const GOOD = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "url": "git@example.com:team/checkout-api.git" }
  ]
}`;
    const wsGood = freshWorkspace(GOOD, ["checkout-api"]);
    expect(runSync(wsGood).status).toBe(0);

    const BAD = `{
  "org": "acme",
  "repos": [
    { "name": "checkout-api", "url": "" }
  ]
}`;
    const wsBlank = freshWorkspace(BAD, ["checkout-api"]);
    expect(parseWorkspaceManifest(BAD).repos).toEqual([{ name: "checkout-api" }]);
    expect(runSync(wsBlank).status).toBe(0);
  });
});

// Windows refuses to rename a folder while another program has a file in it
// open; the move waits a few seconds for it to let go, and never over a target
// that is already there.
describe("t255 workspace-sync - a folder move on Windows", () => {
  test.skipIf(process.platform !== "win32")(
    "on Windows a move waits for a program holding a file inside to let go, and never retries over an existing target",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "aidlc-t255-move-"));
      tmpRoots.push(root);
      const held = join(root, "staged");
      mkdirSync(join(held, "src"), { recursive: true });
      const file = join(held, "src", "api.ts");
      writeFileSync(file, "export const api = 1;\n", "utf-8");
      const opened = join(root, "opened");
      const holder = (path: string, ms: number) => {
        const child = spawn("powershell", [
          "-NoProfile",
          "-Command",
          `$f = [IO.File]::Open('${path}', 'Open', 'Read', 'Read'); New-Item -ItemType File '${opened}' | Out-Null; ` +
            `Start-Sleep -Milliseconds ${ms}; $f.Close()`,
        ]);
        return new Promise<void>((done) => child.on("exit", () => done()));
      };

      const released = holder(file, 1_000);
      await waitForPath(opened);
      expect(() => renameSync(held, join(root, "plain"))).toThrow();
      renameRetryingOnWindows(held, join(root, "installed"));
      expect(existsSync(join(root, "installed", "src", "api.ts"))).toBe(true);
      await released;

      rmSync(opened, { force: true });
      const target = join(root, "taken");
      mkdirSync(join(target, "kept"), { recursive: true });
      const releasedAgain = holder(join(root, "installed", "src", "api.ts"), 2_000);
      await waitForPath(opened);
      const started = Date.now();
      expect(() => renameRetryingOnWindows(join(root, "installed"), target)).toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(existsSync(join(target, "kept"))).toBe(true);
      await releasedAgain;
    },
  );
});

// Another sync, a second chat or another computer can put a file or a clone at
// a name between this sync's look and its install. Nothing of theirs is
// replaced; this sync rolls back and says what happened in one line.
describe("t255 workspace-sync - another writer at the moment of install", () => {
  // Runs the tool in a child whose node:fs puts the other writer's file or
  // folder in place at the named moment, then lets the real call meet it.
  function syncWithWriter(ws: string, moment: "claim" | "clone-move"): { status: number; out: string } {
    const r = spawnSync(BUN, ["--eval", `
      import { mock } from "bun:test";
      import { basename, join } from "node:path";
      const fs = { ...await import("node:fs") };
      let done = false;
      const other = (path, write) => {
        if (done) return;
        done = true;
        write(String(path));
      };
      mock.module("node:fs", () => ({
        ...fs,
        openSync(path, flags, ...rest) {
          if (${JSON.stringify(moment)} === "claim" && flags === "wx" && basename(String(path)) === ".gitignore") {
            other(path, (p) => fs.writeFileSync(p, "# theirs\\n"));
          }
          return fs.openSync(path, flags, ...rest);
        },
        linkSync(from, to) {
          if (${JSON.stringify(moment)} === "claim" && basename(String(to)) === ".gitignore") {
            other(to, (p) => fs.writeFileSync(p, "# theirs\\n"));
          }
          return fs.linkSync(from, to);
        },
        renameSync(from, to) {
          if (${JSON.stringify(moment)} === "clone-move" && basename(String(to)) === "checkout-api" &&
              String(from).includes("clones")) {
            other(to, (p) => { fs.mkdirSync(p); fs.writeFileSync(join(p, "theirs"), "x"); });
          }
          return fs.renameSync(from, to);
        },
      }));
      const sync = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});
      sync.main(["--project-dir", ${JSON.stringify(ws)}]);
    `], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: ws,
      encoding: "utf-8",
      env: GIT_ENV,
    });
    return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  test("a generated file another writer makes as this sync installs it is kept, and this sync rolls back", () => {
    const ws = freshWorkspace(MANIFEST);
    const result = syncWithWriter(ws, "claim");
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain(
      `${join(realpathSync(ws), ".gitignore")} changed while workspace-sync was staging; no generated files were replaced`,
    );
    expect(result.out).not.toContain("EEXIST");
    expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toBe("# theirs\n");
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  test("a clone another sync puts in place after this sync's look is kept, and this sync rolls back", () => {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const source = makeRepo(sourceWs, "source");
    const remote = git(source, "remote", "get-url", "origin");
    const ws = freshRealWorkspace(
      JSON.stringify({ org: "acme", repos: [{ name: "checkout-api", branch: "main", url: remote }] }),
    );
    const result = syncWithWriter(ws, "clone-move");
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("checkout-api appeared while sync was staging; no changes were applied");
    expect(result.out).not.toMatch(/ENOTEMPTY|EPERM|EEXIST/);
    expect(readdirSync(join(ws, "checkout-api"))).toEqual(["theirs"]);
    expect(existsSync(join(ws, ".gitignore"))).toBe(false);
    expect(existsSync(join(ws, CODE_WORKSPACE_NAME))).toBe(false);
  });

  // A sync stopped between claiming a generated file's name and renaming its
  // bytes over the claim leaves that file empty. The next sync renders from
  // the empty file, as from a missing one, and keeps the empty one with its
  // recovery files; the person's own lines from before the stopped sync are in
  // that sync's .aidlc-workspace-sync-txn-* folder.
  for (const name of [".gitignore", CODE_WORKSPACE_NAME]) {
    test(`an empty ${name} a stopped sync left is written whole by the next sync`, () => {
      const ws = freshWorkspace(MANIFEST);
      writeFileSync(join(ws, name), "");
      const result = runSync(ws);
      expect(result.status, result.out).toBe(0);
      expect(result.out).toContain("prior generated files retained at");
      expect(readFileSync(join(ws, ".gitignore"), "utf-8")).toContain("/checkout-api/");
      expect(JSON.parse(readFileSync(join(ws, CODE_WORKSPACE_NAME), "utf-8")).folders).toEqual([
        { path: "." }, { path: "checkout-api" }, { path: "checkout-web" },
      ]);
      const recovery = readdirSync(ws).find((entry) => entry.startsWith(".aidlc-workspace-sync-recovery-"));
      const kept = join(ws, recovery!, "generated-file-backups", name === ".gitignore" ? "gitignore" : name);
      expect(readFileSync(kept, "utf-8")).toBe("");
    });
  }

  test("an empty repos.json an add-repo left is never read as no repos, and nothing changes", () => {
    const ws = freshWorkspace("");
    const result = runSync(ws);
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain("repos.json is not valid JSON");
    expect(readdirSync(ws).sort()).toEqual(["checkout-api", "checkout-web", "repos.json"]);
  });
});

// An agent asks a tool for its usage out of habit: `--help`, a guessed
// `--dry-run` or `status`, or a mistyped flag must never run the sync. Each
// case uses a workspace whose repos.json lists a repo on a local bare remote, so a sync
// would clone it and write .gitignore and aidlc.code-workspace: anything but a
// sync leaves only repos.json.
describe("t255 workspace-sync - its own flags", () => {
  const USAGE_TAIL = " system workspace-sync [--force] [--project-dir <path>]";

  function workspaceASyncWouldChange(): string {
    const sourceWs = freshRealWorkspace('{ "org": "acme", "repos": [] }');
    const remote = git(makeRepo(sourceWs, "source"), "remote", "get-url", "origin");
    return freshRealWorkspace(
      JSON.stringify({ org: "acme", repos: [{ name: "checkout-api", url: remote }] }),
    );
  }

  function runTool(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
    const r = spawnSync(BUN, [SCRIPT, ...args], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd,
      encoding: "utf-8",
      env: GIT_ENV,
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  for (const help of ["--help", "-h", "help"]) {
    test(`${help} prints the usage and changes nothing`, () => {
      const ws = workspaceASyncWouldChange();
      const result = runTool(["--project-dir", ws, help], ws);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith("usage: ");
      expect(lines[0]).toEndWith(USAGE_TAIL);
      expect(result.stderr).toBe("");
      expect(readdirSync(ws)).toEqual(["repos.json"]);
    });
  }

  // A word is refused as a flag is, quoted as typed; `/?` is the Windows help
  // habit, and a folder typed without --project-dir keeps its backslashes.
  for (const [token, named] of [
    ["--dry-run", "--dry-run"],
    ["--forse", "--forse"],
    ["status", '"status"'],
    ["/?", '"/?"'],
    ["C:\\work\\shop", '"C:\\work\\shop"'],
  ]) {
    test(`${token}, which it does not take, is refused by name and changes nothing`, () => {
      const ws = workspaceASyncWouldChange();
      const result = runTool(["--project-dir", ws, token], ws);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const lines = result.stderr.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(`✗ workspace-sync does not take ${named}; nothing was changed`);
      expect(lines[1]).toStartWith("usage: ");
      expect(lines[1]).toEndWith(USAGE_TAIL);
      expect(result.stdout).toBe("");
      expect(readdirSync(ws)).toEqual(["repos.json"]);
    });
  }

  test("a made-up flag with a value is refused by its name alone, and the value is never printed", () => {
    const ws = workspaceASyncWouldChange();
    const result = runTool(["--project-dir", ws, "--api-token=sk-not-a-real-value"], ws);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr.split("\n")[0]).toBe("✗ workspace-sync does not take --api-token=; nothing was changed");
    expect(result.stdout + result.stderr).not.toContain("sk-not-a-real-value");
    expect(readdirSync(ws)).toEqual(["repos.json"]);
  });

  // A token whose own text ends in `=`, as a padded one does, is hidden before
  // the name is cut at its first `=`.
  for (const token of ["sk-not-a-real-token", "not-a-real-token=="]) {
    test(`an address typed as a word is refused with its userinfo (${token}) hidden, as everything the sync prints`, () => {
      const ws = workspaceASyncWouldChange();
      const result = runTool(["--project-dir", ws, `https://someone:${token}@example.com/org/repo.git`], ws);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr.split("\n")[0]).toBe(
        '✗ workspace-sync does not take "https://***@example.com/org/repo.git"; nothing was changed',
      );
      expect(result.stdout + result.stderr).not.toContain(token.replace(/=+$/, ""));
      expect(readdirSync(ws)).toEqual(["repos.json"]);
    });
  }

  test("--help beside a flag it does not take prints the usage", () => {
    const ws = workspaceASyncWouldChange();
    const result = runTool(["--forse", "--help", "--project-dir", ws], ws);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trimEnd()).toEndWith(USAGE_TAIL);
    expect(readdirSync(ws)).toEqual(["repos.json"]);
  });

  test("--help or -h after another flag and before -- prints the usage; after -- it is not read", () => {
    for (const help of ["--help", "-h"]) {
      const ws = workspaceASyncWouldChange();
      const result = runTool(["--project-dir", ws, "--force", help, "--", "--dry-run"], ws);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.trimEnd()).toEndWith(USAGE_TAIL);
      expect(readdirSync(ws)).toEqual(["repos.json"]);

      const after = workspaceASyncWouldChange();
      const synced = runSync(after, ["--force", "--", help]);
      expect(synced.status, synced.out).toBe(0);
      expect(existsSync(join(after, "checkout-api", ".git"))).toBe(true);
    }
  });

  test("a plain sync through the dispatcher, with the dispatcher's own flags handed on, still runs", () => {
    for (const line of [
      ["system", "workspace-sync", "--quiet"],
      ["--json", "system", "workspace-sync", "--force"],
    ]) {
      const ws = workspaceASyncWouldChange();
      const action = resolveAction([...line, "--project-dir", ws]);
      if (action.type !== "delegate") throw new Error(`${line.join(" ")}: ${JSON.stringify(action)}`);
      expect(action.tool).toBe("aidlc-workspace-sync.ts");
      const result = runTool(action.args, ws);
      expect(result.status, `${action.args.join(" ")}\n${result.stdout}${result.stderr}`).toBe(0);
      expect(existsSync(join(ws, "checkout-api", ".git"))).toBe(true);
    }
  });

  test("every flag the launcher hands on is taken, and the sync runs", () => {
    const ws = workspaceASyncWouldChange();
    const result = runSync(ws, ["--quiet", "--json", "--no-color", "--yes", "--verbose"]);
    expect(result.status, result.out).toBe(0);
    expect(existsSync(join(ws, "checkout-api", ".git"))).toBe(true);
  });

  // The launcher refuses --offline for this command before it reaches the
  // tool, so a direct run with it is refused as a flag the tool does not take.
  test("the tool run directly with --offline is refused and clones nothing", () => {
    const ws = workspaceASyncWouldChange();
    const result = runTool(["--project-dir", ws, "--offline"], ws);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const lines = result.stderr.trimEnd().split("\n");
    expect(lines[0]).toBe("✗ workspace-sync does not take --offline; nothing was changed");
    expect(lines[1]).toEndWith(USAGE_TAIL);
    expect(readdirSync(ws)).toEqual(["repos.json"]);
  });

  test("nothing after -- is read, so the sync runs", () => {
    const ws = workspaceASyncWouldChange();
    const result = runSync(ws, ["--", "--dry-run"]);
    expect(result.status, result.out).toBe(0);
    expect(existsSync(join(ws, "checkout-api", ".git"))).toBe(true);
  });

  test("an empty argument, as a script hands on an empty quoted variable, is passed over and the sync runs", () => {
    const ws = workspaceASyncWouldChange();
    const result = runSync(ws, ["", "--force"]);
    expect(result.status, result.out).toBe(0);
    expect(existsSync(join(ws, "checkout-api", ".git"))).toBe(true);
  });
});

describe("t255 workspace-sync - git's ext transport is never used", () => {
  // git reads GIT_ALLOW_PROTOCOL over every protocol setting, so ext leaves
  // that list too; the rest of the person's setup is kept as it is.
  test("the person's command-scope settings and protocol list are kept, and ext is set to never after them", () => {
    const theirs = {
      PATH: "p",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "1",
      GIT_CONFIG_KEY_1: "c.d",
      GIT_CONFIG_VALUE_1: "2",
    };
    expect(withoutExtTransport({ ...theirs, GIT_ALLOW_PROTOCOL: "file:ext:https:codecommit" })).toEqual({
      ...theirs,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_2: "protocol.ext.allow",
      GIT_CONFIG_VALUE_2: "never",
      GIT_ALLOW_PROTOCOL: "file:https:codecommit",
    });
    expect(withoutExtTransport({ PATH: "p" })).toEqual({
      PATH: "p",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "protocol.ext.allow",
      GIT_CONFIG_VALUE_0: "never",
    });
    // A list of only ext stays set, and empty: it refuses every transport, as it refused all but ext.
    expect(withoutExtTransport({ GIT_ALLOW_PROTOCOL: "ext" }).GIT_ALLOW_PROTOCOL).toBe("");
  });

  test("git then refuses an ext address and runs nothing, reads a local repository, and hands a named helper's address to that helper", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t255-ext-"));
    tmpRoots.push(root);
    const ext = extMarkerAddress(root);
    const bare = join(root, "plans.git");
    expect(spawnSync("git", ["init", "-q", "--bare", bare], { env: GIT_ENV }).status).toBe(0);
    const env = withoutExtTransport({ ...GIT_ENV, GIT_ALLOW_PROTOCOL: "file:ext:aidlcnone" });
    const lsRemote = (address: string) => spawnSync("git", ["ls-remote", address], { cwd: root, env, encoding: "utf-8" });
    const refused = lsRemote(ext.address);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("transport 'ext' not allowed");
    expect(existsSync(ext.marker)).toBe(false);
    const local = lsRemote(bare);
    expect(local.status, local.stderr).toBe(0);
    // No helper of that name is installed: git looks for one, which it never does for a transport it refuses.
    const helper = lsRemote("aidlcnone::x");
    expect(helper.stderr).not.toContain("not allowed");
    expect(helper.stderr).toContain("remote-aidlcnone");
  });
});
