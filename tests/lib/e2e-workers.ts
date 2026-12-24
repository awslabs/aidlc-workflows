import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync,
  statfsSync, writeFileSync,
} from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { resolveTuiRuntime, selectedTuiBackend } from "../harness/tui-runtime.ts";
import { ensurePrivateRoot } from "../harness/tui-record-file.ts";
import {
  FILE_DEADLINE_ENV,
  remainingCleanupTimeoutMs,
  NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  NATIVE_PROCESS_CLEANUP_TIMEOUT_MS,
} from "../harness/test-budget.ts";
import type { IsolatedProcessRetirement } from "./e2e-process.ts";
import { e2eTemporaryRootName, retainDeferredCodexFixtures } from "./e2e-deferred-cleanup.ts";

export interface E2eWorker {
  id: number;
  root: string;
  socket: string;
  sourceRoot?: string;
}

export interface E2eWorkerPool {
  root: string;
  workers: E2eWorker[];
  sourceRevision: string;
  sourceDirty: boolean;
  reset(worker: E2eWorker): Promise<void>;
  dispose(preserve: boolean): Promise<void>;
}

// Enclose the terminal client's cleanup deadline plus startup/confirmation I/O.
const NATIVE_CLEANUP_MS = NATIVE_STARTUP_TIMEOUT_MS + NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS;
const transportReceipts = new WeakMap<NodeJS.ProcessEnv, string>();
const nativeRoots = new Map<string, string>();
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function removeWorkerTree(path: string, env = process.env): Promise<void> {
  const deadline = Date.now() + remainingCleanupTimeoutMs(NATIVE_PROCESS_CLEANUP_TIMEOUT_MS, { env });
  for (;;) {
    try { await rm(path, { recursive: true, force: true }); return; }
    catch (error) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !["EBUSY", "ENOTEMPTY", "EPERM", "EACCES", "EMFILE", "ENFILE"].includes(
        (error as NodeJS.ErrnoException).code ?? "")) throw error;
      await pause(Math.min(100, remaining));
    }
  }
}

/** Keep headroom for results and runtime fixtures before admitting more work. */
export function assertE2eDiskSpace(path: string, additionalBytes = 0): void {
  const reserve = Number(process.env.AIDLC_E2E_MIN_FREE_BYTES ?? 512 * 1024 * 1024);
  if (!Number.isSafeInteger(reserve) || reserve < 0) {
    throw new Error("AIDLC_E2E_MIN_FREE_BYTES must be a nonnegative safe integer");
  }
  const stats = statfsSync(path);
  const available = stats.bavail * stats.bsize;
  const required = reserve + additionalBytes;
  if (available < required) {
    throw new Error(`insufficient e2e storage at ${path}: ${available} bytes available, ${required} required; no further tests admitted`);
  }
}

function allocatedCopyBytes(path: string, sourceRoot: string): number {
  const stat = snapshotStat(sourceRoot, path);
  if (!stat) throw new Error(`e2e snapshot source disappeared while sizing: ${path}`);
  if (stat.isSymbolicLink()) return 4096;
  if (!stat.isDirectory()) return Math.max(4096, Math.ceil(stat.size / 4096) * 4096);
  return 4096 + readdirSync(path).reduce((sum, entry) => sum + allocatedCopyBytes(join(path, entry), sourceRoot), 0);
}

let shortRoot: string | undefined;

/**
 * The temp folder for a test project whose depth must be a person's, whatever
 * the runner's own TEMP: on Windows the shorter writable one of the user's and
 * the system's temp folder, elsewhere tmpdir(). windows-latest's user temp puts
 * a test project 85 to 120 characters deep, where config says the folder is too
 * deep for AI-DLC's records.
 */
export function shortTemporaryRoot(): string {
  if (shortRoot !== undefined) return shortRoot;
  const user = tmpdir();
  shortRoot = user;
  if (process.platform !== "win32") return shortRoot;
  const system = join(process.env.SystemRoot || "C:\\Windows", "Temp");
  const length = (root: string): number => {
    try {
      return realpathSync(root).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  if (length(system) >= length(user)) return shortRoot;
  try {
    rmdirSync(mkdtempSync(join(system, "aidlc-probe-")));
    shortRoot = system;
  } catch {
    // Not writable here: the user's temp folder stays the root.
  }
  return shortRoot;
}

// Each file's fixtures sit under shortTemporaryRoot() first, so a test whose
// subject is not the folder's depth meets a folder like a person's. A live
// Codex leg keeps the runner's own TEMP and nothing else: Codex's Windows
// sandbox refuses AI-DLC's writes under %SystemRoot%, where no person's
// project lives, so falling back there would only fail later.
function defaultTemporaryRoots(): string[] {
  if (process.platform !== "win32") return [tmpdir(), "/var/tmp"];
  if (process.env.AIDLC_CODEX_EXEC_LIVE === "1") return [tmpdir()];
  return [shortTemporaryRoot(), tmpdir(), join(process.env.SystemRoot || "C:\\Windows", "Temp")];
}

// The root's name is plain and never reused by this runner: a project under
// folders with random names is not where a person's project sits, and an agent
// building a path from such a folder can drop one of them. Never reused, so a
// late writer from an earlier file, or a folder Windows is still deleting, is
// never the next file's. A name already there (a folder or a link) is passed
// over, so a file only ever works in a folder it made.
let rootCount = 0;
const ROOT_NAME_TRIES = 1000;

/** Some applications discover .git markers even when Git rejects the marker.
 * Avoid both valid repositories and incomplete markers without modifying them. */
export async function createE2eTemporaryRoot(candidates?: string[]): Promise<string> {
  for (const candidate of new Set(candidates ?? defaultTemporaryRoots())) {
    let base: string;
    try {
      base = await realpath(candidate);
    } catch {
      continue;
    }
    let insideRepository = false;
    for (let parent = base; ; parent = dirname(parent)) {
      if (existsSync(join(parent, ".git"))) { insideRepository = true; break; }
      if (dirname(parent) === parent) break;
    }
    if (insideRepository) continue;
    try {
      for (let tries = 0; tries < ROOT_NAME_TRIES; tries++) {
        const root = join(base, e2eTemporaryRootName(++rootCount));
        try {
          await mkdir(root, { mode: 0o700 });
          return root;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      throw new Error(`isolated e2e found ${ROOT_NAME_TRIES} fixture folder names already taken in ${base}`);
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  throw new Error("isolated e2e needs a writable OS temporary directory outside Git markers");
}

function command(
  bin: string, args: string[], cwd: string, env = process.env,
  timeout = NATIVE_STARTUP_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(bin, args, {
      cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => accept({ code: code ?? 1, stdout, stderr }));
  });
}

async function git(args: string[], cwd: string): Promise<string> {
  const result = await command("git", args, cwd);
  if (result.code !== 0) throw new Error(`e2e worker git ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}

function dependencyRoot(source: string): string | undefined {
  for (let dir = source; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules"))) return join(dir, "node_modules");
    if (dirname(dir) === dir) return undefined;
  }
}

async function linkDependencies(source: string | undefined, target: string): Promise<void> {
  if (source) await symlink(await realpath(source), join(target, "node_modules"), "junction");
}

function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** lstat of a descendant alone still follows ancestor links. Walk from the
 * checkout before each size/copy access, allowing only a preserved leaf link. */
function snapshotStat(sourceRoot: string, path: string) {
  const root = resolve(sourceRoot);
  const file = resolve(path);
  if (!insideRoot(root, file)) throw new Error(`e2e snapshot path escapes checkout: ${path}`);
  const parts = relative(root, file).split(sep).filter(Boolean);
  let component = root;
  for (let index = 0; ; index++) {
    const stat = lstatSync(component, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (index === parts.length) {
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(component);
        if (isAbsolute(target) || win32.isAbsolute(target) || !insideRoot(root, resolve(dirname(component), target))) {
          throw new Error(`e2e snapshot refuses a shared or escaping symlink: ${component}`);
        }
      }
      return stat;
    }
    if (stat.isSymbolicLink()) throw new Error(`e2e snapshot refuses a symlink/reparse-point ancestor: ${component}`);
    if (!stat.isDirectory()) throw new Error(`e2e snapshot ancestor is not a directory: ${component}`);
    component = join(component, parts[index]);
  }
}

/** Preserve link bytes without letting a private checkout alias a shared target. */
async function copySnapshotEntry(from: string, to: string, sourceRoot: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter(path) {
      if (!snapshotStat(sourceRoot, path)) throw new Error(`e2e snapshot source disappeared while copying: ${path}`);
      return true;
    },
  });
}

/** Resolve caller-owned inputs before the test moves to its worker checkout. */
export function normalizeE2eExternalPaths(
  inherited: NodeJS.ProcessEnv, sourceRoot: string,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  const seed = env.AIDLC_KIRO_IDE_SEED;
  if (seed && !isAbsolute(seed) && !win32.isAbsolute(seed)) {
    env.AIDLC_KIRO_IDE_SEED = resolve(sourceRoot, seed);
  }
  for (const key of [
    "AIDLC_BUN_BIN", "AIDLC_NODE_BIN", "AIDLC_KIRO_IDE_BIN",
    "AIDLC_CODEX_BIN", "AIDLC_COPILOT_BIN", "AIDLC_OPENCODE_BIN", "AIDLC_CURSOR_BIN",
  ]) {
    const value = env[key];
    if (
      value && !isAbsolute(value) && !win32.isAbsolute(value) &&
      (/[\\/]/.test(value) || value.startsWith(".") || /^[A-Za-z]:/.test(value))
    ) env[key] = resolve(sourceRoot, value);
  }
  return env;
}

/**
 * Freeze authored bytes once, including uncommitted changes, then give each
 * worker its own checkout and generated trees. Only dependencies and Git
 * objects are shared; mutable fixtures, dist and Git indexes are independent.
 */
export async function prepareE2eWorkers(
  source: string, runDir: string, count: number,
): Promise<E2eWorkerPool> {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("e2e worker count must be positive");
  // Windows fixture consumers do not all support extended-length paths. A deep
  // report directory must not determine the checkout path they have to copy.
  const root = process.platform === "win32"
    ? await mkdtemp(join(process.env.SystemRoot || "C:\\Windows", "Temp", "ae-"))
    : join(runDir, "e2e-workers");
  const snapshot = join(root, "snapshot");
  await mkdir(root, { recursive: true });
  const sourceRevision = (await git(["rev-parse", "HEAD"], source)).trim();
  const sourceDirty = (await git(["status", "--porcelain"], source)).trim().length > 0;
  const dependencies = dependencyRoot(source);
  try {
    // Directory-only ignore rules can expose a node_modules symlink as an
    // untracked path. Dependencies are linked explicitly after authored copies.
    const paths = [...new Set((await git(
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], source,
    )).split("\0").filter((path) =>
      path !== "" && path !== "node_modules" && !path.startsWith("node_modules/"),
    ))];
    const copyPaths = paths.filter((path) => snapshotStat(source, resolve(source, path)));
    const generatedPaths = ["dist", "dist-release"].filter((path) => existsSync(join(source, path)));
    const copyBytes = [...copyPaths, ...generatedPaths].reduce(
      (sum, path) => sum + allocatedCopyBytes(join(source, path), source), 0,
    );
    assertE2eDiskSpace(root, copyBytes * (count + 1));
    assertE2eDiskSpace(runDir);
    writeFileSync(join(runDir, "e2e-worker-storage.json"), `${JSON.stringify({
      root, workers: count, snapshotBytes: copyBytes, retained: true,
    }, null, 2)}\n`);
    // Default local cloning reuses object files, falling back to copies across
    // filesystems, without adding --shared alternate-reference layers.
    // Git rebases relative alternates incorrectly when locally cloning a linked
    // worktree. Transport cloning that source preserves its selected HEAD and
    // resolves borrowed objects before making the independent snapshot.
    const [gitDir, commonDir] = (await git(
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], source,
    )).trimEnd().split("\n");
    const transport = resolve(gitDir) !== resolve(commonDir) &&
      existsSync(join(commonDir, "objects", "info", "alternates"));
    await git([
      "clone", "--quiet", ...(transport ? ["--no-local"] : []), "--no-checkout", source, snapshot,
    ], source);
    await git(["read-tree", "HEAD"], snapshot);
    for (const path of paths) {
      const from = resolve(source, path);
      if (!snapshotStat(source, from)) continue; // Keep dangling links; omit deleted files.
      const destination = resolve(snapshot, path);
      if (!insideRoot(snapshot, destination)) {
        throw new Error(`e2e snapshot path escapes checkout: ${path}`);
      }
      await mkdir(dirname(destination), { recursive: true });
      await copySnapshotEntry(from, destination, source);
    }
    for (const generated of generatedPaths) {
      await copySnapshotEntry(join(source, generated), join(snapshot, generated), source);
    }
    const workers: E2eWorker[] = [];
    const namespace = `aidlc-e2e-${process.pid}-${randomUUID().slice(0, 8)}`;
    // Copying sequentially bounds disk pressure; execution begins once the
    // snapshot is complete, never while another worker is regenerating it.
    const populate = async (workerRoot: string): Promise<void> => {
      await git(["clone", "--quiet", "--no-checkout", snapshot, workerRoot], source);
      await git(["read-tree", "HEAD"], workerRoot);
      for (const entry of readdirSync(snapshot)) {
        if (entry === ".git" || entry === "node_modules") continue;
        await copySnapshotEntry(join(snapshot, entry), join(workerRoot, entry), snapshot);
      }
      await linkDependencies(dependencies, workerRoot);
    };
    for (let id = 1; id <= count; id++) {
      const workerRoot = join(root, `worker-${id}`);
      await populate(workerRoot);
      workers.push({ id, root: workerRoot, socket: `${namespace}-${id}`, sourceRoot: resolve(source) });
    }
    return {
      root,
      workers,
      sourceRevision,
      sourceDirty,
      async reset(worker) {
        if (!workers.includes(worker)) throw new Error("Cannot reset a worker outside this pool");
        // The caller confirms process/transport retirement before reusing a slot.
        // Restore the whole checkout, including ignored generated files and .git.
        await removeWorkerTree(worker.root);
        await populate(worker.root);
      },
      async dispose(preserve) {
        if (!preserve) await removeWorkerTree(root);
        writeFileSync(join(runDir, "e2e-worker-storage.json"), `${JSON.stringify({
          root, workers: count, snapshotBytes: copyBytes, retained: preserve,
        }, null, 2)}\n`);
      },
    };
  } catch (error) {
    await removeWorkerTree(root);
    throw error;
  }
}

/** Artifact ancestors may be shared; native launch evidence must not be. */
export function createE2eNativeRoot(artifactDir: string): string {
  const scope = resolve(artifactDir);
  const existing = nativeRoots.get(scope);
  if (existing) {
    ensurePrivateRoot(existing, "explicit");
    return existing;
  }
  const failures: unknown[] = [];
  for (const base of new Set([
    tmpdir(),
    process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "Temp") : "/var/tmp",
  ])) {
    let parent: string | undefined;
    try {
      parent = mkdtempSync(join(base, "aidlc-tui-root-"));
      const root = join(parent, "tui-bun");
      // A child directory also gets an explicit private DACL on Windows.
      ensurePrivateRoot(root, "explicit");
      nativeRoots.set(scope, root);
      return root;
    } catch (error) {
      if (parent) rmSync(parent, { recursive: true, force: true });
      failures.push(error);
    }
  }
  // The runner prints only the aggregate's message, so carry each base's reason.
  const reasons = failures.map((error) => `- ${error instanceof Error ? error.message : String(error)}`);
  throw new AggregateError(failures, `e2e needs an OS temporary directory with trusted native root ancestors:\n${reasons.join("\n")}`);
}

export async function e2eWorkerEnvironment(
  worker: E2eWorker, file: string, artifactDir: string, inherited: NodeJS.ProcessEnv,
  freshHome = false,
): Promise<NodeJS.ProcessEnv> {
  // Never inherit the operator's native namespace or trust artifact ancestors.
  // Keep launch records outside TEMP until authenticated cleanup has completed.
  const nativeEnv: NodeJS.ProcessEnv = {
    ...normalizeE2eExternalPaths(inherited, worker.sourceRoot ?? process.cwd()),
    AIDLC_TEST_WORKER_ROOT: artifactDir,
    AIDLC_TUI_BUN_ROOT: createE2eNativeRoot(artifactDir),
  };
  // Re-running a file may reuse its artifact directory. Confirm any previous
  // daemon's retirement before the test can start another generation there.
  await cleanupNativeTransports(worker, nativeEnv);
  // Fixtures without their own .git must not inherit the runner checkout's
  // repository or parent application instructions. Logs can live in the
  // checkout; temporary projects must live outside it.
  const temp = await createE2eTemporaryRoot();
  const home = join(temp, "home");
  const profile = freshHome ? join(home, ".claude") : join(artifactDir, "claude-config");
  await Promise.all([mkdir(temp, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(artifactDir, { recursive: true })]);
  const env: NodeJS.ProcessEnv = {
    ...nativeEnv,
    AIDLC_TEST_PACKAGE_READY: "1",
    AIDLC_TEST_WORKER_ID: String(worker.id),
    AIDLC_TEST_WORKER_ROOT: artifactDir,
    AIDLC_TEST_WORKER_PROCESS_GROUP: process.platform === "win32" ? "0" : "1",
    AIDLC_TEST_LOG_DIR: artifactDir,
    AIDLC_TEST_NAME: basename(file),
    AIDLC_TUI_TMUX_SOCKET: worker.socket,
    CLAUDE_CONFIG_DIR: profile,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    AIDLC_KIRO_IDE_DIAGNOSTICS: join(artifactDir, "kiro-ide.ndjson"),
    AIDLC_KIRO_IDE_SCREENSHOT: join(artifactDir, "kiro-ide.png"),
  };
  if (freshHome) {
    const directories = {
      HOME: home, USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
      XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"),
      CODEX_HOME: join(home, ".codex"), OPENCODE_CONFIG_DIR: join(home, ".config", "opencode"),
    };
    await Promise.all(Object.values(directories).map(path => mkdir(path, { recursive: true })));
    Object.assign(env, directories);
    // Preserve broker routing without sharing a mutable configuration file.
    if (nativeEnv.AWS_CONFIG_FILE) {
      const aws = join(home, ".aws");
      await mkdir(aws, { recursive: true });
      env.AWS_CONFIG_FILE = join(aws, "config");
      await cp(nativeEnv.AWS_CONFIG_FILE, env.AWS_CONFIG_FILE);
    }
  }
  // An inherited explicit trace path would make unrelated workers overwrite it.
  delete env.AIDLC_SDK_TRACE_FILE;
  // The Windows live legs switch on the hook phase trace (scripts/ci-live-sandbox.ts);
  // each file's hooks write into its own artifacts, so a stall names its test.
  if (env.AIDLC_TEST_HOOK_TRACE === "1") env.AIDLC_HOOK_TRACE_DIR = join(artifactDir, "hook-trace");
  return env;
}

/** Preserve failed fixtures with the durable log artifacts after transports stop. */
export async function finishE2eTemporaryFiles(
  env: NodeJS.ProcessEnv, artifactDir: string, preserve: boolean,
  retirement?: IsolatedProcessRetirement,
): Promise<string | undefined> {
  let deferred: string | undefined;
  if (env.AIDLC_TUI_BUN_ROOT) {
    const root = privateNativeRoot(env)!;
    const receipt = transportReceipts.get(env);
    if (receipt === undefined || receipt !== nativeInventorySignature(root)) {
      throw new Error(`e2e transport cleanup is unconfirmed or changed; fixtures retained: ${root}`);
    }
    if (resolve(artifactDir) !== resolve(env.AIDLC_TEST_WORKER_ROOT!)) {
      throw new Error("e2e native evidence destination differs from the file's artifact scope");
    }
    deferred = await retainDeferredCodexFixtures(env, artifactDir, retirement);
    // Archives are diagnostics, never a live namespace: copied inode identities
    // cannot authorize commands. Copy before deleting either root or fixtures.
    await cp(root, join(artifactDir, "tui-bun"), { recursive: true });
    await removeWorkerTree(dirname(root), env);
    nativeRoots.delete(resolve(artifactDir));
    transportReceipts.delete(env);
  } else {
    deferred = await retainDeferredCodexFixtures(env, artifactDir, retirement);
  }
  if (deferred) return deferred;
  const source = env.TEMP!;
  if (!preserve) {
    await removeWorkerTree(source, env);
    return;
  }
  const destination = join(artifactDir, "retained-fixtures");
  try {
    await rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(source, destination, { recursive: true });
    await removeWorkerTree(source, env);
  }
  return destination;
}

function privateNativeRoot(env: NodeJS.ProcessEnv): string | undefined {
  const root = env.AIDLC_TUI_BUN_ROOT;
  if (!root) {
    if (selectedTuiBackend(env) === "bun") throw new Error("e2e native cleanup requires an explicit private AIDLC_TUI_BUN_ROOT");
    return undefined;
  }
  if (!env.AIDLC_TEST_WORKER_ROOT ||
    resolve(root) !== nativeRoots.get(resolve(env.AIDLC_TEST_WORKER_ROOT))) {
    throw new Error("e2e native cleanup refuses a root outside the file's artifact scope");
  }
  if (!lstatSync(root).isDirectory()) {
    throw new Error(`e2e native cleanup requires a real private directory: ${root}`);
  }
  return resolve(root);
}

/** Native roots contain hashed session directories and persistent OS lock files.
 * Refuse links/unexpected entries instead of following them into another scope. */
function nativeSessionIds(root: string): string[] {
  const ids = new Set<string>();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = /^([a-f0-9]{32})(\.lock)?$/.exec(entry.name);
    if (!match || entry.isSymbolicLink() ||
      (match[2] ? !entry.isFile() : !entry.isDirectory())) {
      throw new Error(`unexpected entry in e2e native root: ${join(root, entry.name)}`);
    }
    ids.add(match[1]);
  }
  return [...ids].sort();
}

function nativeRecordText(root: string, id: string): string | null {
  const directory = join(root, id);
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error(`e2e native session is not a real directory: ${directory}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; // Lock only; start has not made its directory.
    throw error;
  }
  const path = join(directory, "session.json");
  try {
    if (!lstatSync(path).isFile()) throw new Error(`e2e native record is not a regular file: ${path}`);
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (readdirSync(directory).length === 0) return null; // Interrupted before publication/spawn.
      throw new Error(`e2e native record missing from nonempty session; cleanup unconfirmed: ${directory}`);
    }
    throw error;
  }
}

function nativeInventorySignature(root: string): string {
  return JSON.stringify([root, nativeSessionIds(root).map((id) => [id, nativeRecordText(root, id)])]);
}

async function cleanupNativeTransports(worker: E2eWorker, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const root = privateNativeRoot(env);
  if (!root) return undefined;
  const ids = nativeSessionIds(root);
  if (!ids.length) return nativeInventorySignature(root);
  const [{ bunSessionPaths, requestBunSessionStop }, { acquireNativeLock }, { nativeCleanupDeadlineMs }] = await Promise.all([
    import("../harness/tui-bun-backend.ts"), import("../harness/tui-process-identity.ts"),
    import("../harness/tui-bun-process.ts"),
  ]);
  const nativeEnv: NodeJS.ProcessEnv = { ...env, AIDLC_TUI_BACKEND: "bun", AIDLC_KEEP_TEMP: "1" };
  const runtime = resolveTuiRuntime(join(worker.root, "tests", "harness", "tui-drive.ts"), { env: nativeEnv });
  const confirmed = new Map<string, string | null>();
  const results = await Promise.allSettled(ids.map(async (id) => {
    const deadline = nativeCleanupDeadlineMs(NATIVE_CLEANUP_MS, undefined, env);
    const cleanupEnv = { ...nativeEnv, [FILE_DEADLINE_ENV]: String(deadline) };
    let unlock: (() => void) | undefined;
    // start publishes its record before spawning the detached daemon. Its lock
    // closes on client death, so cleanup can distinguish an interrupted launch
    // before publication from one whose daemon has not reached IPC readiness.
    while (!unlock) {
      try { unlock = await acquireNativeLock(join(root, `${id}.lock`)); }
      catch (error) {
        if (!String(error).includes("native lock already in progress") || Date.now() >= deadline) throw error;
        await pause(Math.max(0, Math.min(100, deadline - Date.now())));
      }
    }
    try {
      const initial = nativeRecordText(root, id);
      if (initial === null) { confirmed.set(id, null); return; }
      let token: string | undefined;
      const readRecord = () => {
        const text = nativeRecordText(root, id);
        if (text === null) throw new Error(`e2e native record disappeared: ${join(root, id)}`);
        const record = JSON.parse(text) as {
          schema?: number; backend?: string; session?: string; token?: string;
          endpoint?: string; cleanupComplete?: boolean;
        };
        if (record?.schema !== 1 || record.backend !== "bun" ||
          typeof record.session !== "string" || typeof record.token !== "string" ||
          record.token.length < 20) throw new Error(`invalid e2e native record: ${join(root, id)}`);
        const paths = bunSessionPaths(record.session, nativeEnv);
        if (paths.directory !== join(root, id) || paths.endpoint !== record.endpoint ||
          (token !== undefined && token !== record.token)) {
          throw new Error(`e2e native session ownership changed: ${join(root, id)}`);
        }
        token = record.token;
        return { record, text };
      };
      let lastFailure = "native daemon did not become ready";
      do {
        const { record } = readRecord();
        // The direct publication keeps the client's exact directory/token
        // checks and never needs a new subprocess allowance just to signal.
        if (requestBunSessionStop(record.session!, cleanupEnv, deadline) !== record.token) {
          throw new Error(`e2e native session ownership changed before stop: ${join(root, id)}`);
        }
        readRecord();
        if (Date.now() >= deadline) break;
        const killed = await command(runtime.bin, [
          ...runtime.prefix, "kill", "--session", record.session!,
        ], worker.root, cleanupEnv, Math.max(1, deadline - Date.now()));
        readRecord(); // A missing/replaced record must never become a no-op success.
        const killedAt = Date.now();
        if (killed.code === 0 && killedAt < deadline) {
          const remaining = Math.max(1, deadline - Date.now());
          const dead = await command(runtime.bin, [
            ...runtime.prefix, "wait-dead", "--session", record.session!,
            "--timeout-ms", String(remaining),
          ], worker.root, cleanupEnv, remaining);
          const final = readRecord();
          if (dead.code === 0 && final.record.cleanupComplete === true) {
            confirmed.set(id, final.text);
            return;
          }
          lastFailure = dead.stderr.trim() || "native cleanupComplete was not confirmed";
        } else if (killed.code === 0) {
          lastFailure = "the cleanup deadline passed before retirement could be confirmed";
        } else {
          lastFailure = killed.stderr.trim() || `native kill exited ${killed.code}`;
        }
        // kill writes the native stop marker if IPC is not ready. Retry through
        // the driver; never infer retirement from a missing endpoint or PID.
        await pause(Math.max(0, Math.min(100, deadline - Date.now())));
      } while (Date.now() < deadline);
      throw new Error(`e2e native cleanup unconfirmed: ${join(root, id)}: ${lastFailure}`);
    } finally { unlock(); }
  }));
  const failures = results.flatMap((result) => result.status === "rejected" ? [String(result.reason)] : []);
  if (failures.length) throw new Error(failures.join("\n"));
  if (JSON.stringify(nativeSessionIds(root)) !== JSON.stringify(ids) ||
    ids.some((id) => nativeRecordText(root, id) !== confirmed.get(id))) {
    throw new Error(`e2e native sessions changed during cleanup; fixtures retained: ${root}`);
  }
  return nativeInventorySignature(root);
}

/** Reap only transports belonging to this worker; never target app names. */
export async function cleanupE2eTransports(worker: E2eWorker, env: NodeJS.ProcessEnv): Promise<void> {
  transportReceipts.delete(env);
  const receipt = await cleanupNativeTransports(worker, env);
  const backend = selectedTuiBackend(env);
  if (backend === "tmux") {
    try {
      const result = await command("tmux", ["-L", worker.socket, "kill-server"], worker.root, env, remainingCleanupTimeoutMs(NATIVE_CLEANUP_MS, { env }));
      if (result.code !== 0 && !/no server running|no such file|error connecting/i.test(result.stderr)) {
        throw new Error(`e2e tmux cleanup failed: ${result.stderr}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (receipt !== undefined) transportReceipts.set(env, receipt);
    return;
  }
  if (receipt !== undefined) transportReceipts.set(env, receipt);
}
