import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, resolve as resolvePath } from "node:path";
import { inflateSync } from "node:zlib";
import { boundedGitMetadataText, gitCommonDirectory, gitMetadataDirectory, singleGitMetadataLine } from "./aidlc-locks.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";

export function gitSubmoduleNames(checkoutDir: string, platformArgs: readonly string[], commit?: string): Map<string, string> {
  const names = new Map<string, string>();
  if (commit === undefined && !existsSync(join(checkoutDir, ".gitmodules"))) return names;
  const source = commit === undefined ? ["-f", ".gitmodules"] : ["--blob", `${commit}:.gitmodules`];
  const listed = spawnSync("git", [
    ...platformArgs, "config", ...source, "-z", "--get-regexp", "^submodule\\..*\\.path$",
  ], { cwd: checkoutDir, encoding: "utf-8", timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS });
  if (listed.status !== 0) return names;
  for (const record of listed.stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if (newline === -1) continue;
    const key = record.slice(0, newline);
    names.set(record.slice(newline + 1), key.slice("submodule.".length, -".path".length));
  }
  return names;
}

// Run git in the workspace, fail-safe: returns null on any spawn/exec problem so
// callers fall back to the filesystem check rather than trapping. The person's
// own git settings apply: this is their machine and their project, and git here
// behaves as it does in their terminal. `outside` is a checkout outside the
// project: --no-optional-locks keeps git from refreshing its index there, so
// asking it writes nothing.
export function git(pd: string, args: string[], outside = false): string | null {
  try {
    const r = spawnSync("git", outside ? ["--no-optional-locks", ...args] : args, {
      cwd: pd,
      encoding: "utf-8",
      timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    if (r.status !== 0 || typeof r.stdout !== "string") return null;
    return r.stdout;
  } catch {
    return null;
  }
}

// Those of `paths` an ignore rule matches, tracked or not (--no-index); null
// when git cannot say.
export function gitIgnoredPaths(dir: string, paths: readonly string[]): Set<string> | null {
  const ignored = spawnSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: dir, input: paths.map((path) => `${path}\0`).join(""), encoding: "utf-8", maxBuffer: 64 * 1024 * 1024,
  });
  return ignored.status === 0 || ignored.status === 1 ? new Set(ignored.stdout.split("\0").filter(Boolean)) : null;
}

// The file list of each tree indexTree makes while withIndexListing runs.
let listings: Map<string, Buffer> | null = null;

// The tree the index `env` names holds; null when it is empty or git fails.
export function indexTree(dir: string, env: NodeJS.ProcessEnv): string | null {
  const wt = spawnSync("git", ["write-tree"], { cwd: dir, env, encoding: "utf-8" });
  const emptyTree = spawnSync("git", ["hash-object", "-t", "tree", "--stdin"], { cwd: dir, env, input: "", encoding: "utf-8" });
  if (wt.status !== 0 || emptyTree.status !== 0) return null;
  const hash = wt.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(hash) || hash === emptyTree.stdout.trim()) return null;
  if (listings !== null) {
    const listed = spawnSync("git", ["ls-files", "-s", "-z"], { cwd: dir, env, maxBuffer: 1024 ** 3 });
    listings.set(hash, listed.status === 0 ? listed.stdout : Buffer.alloc(0));
  }
  return hash;
}

// The tree `make` settles on, with its file list as `git ls-files -s -z` prints
// it. The index is make's own and gone when it returns, so indexTree reads the
// list while it is there, and only here: a caller that wants the tree alone
// pays for no list. A list git could not print is empty, and never costs the
// tree.
export function withIndexListing(make: () => string | null): { tree: string; listing: Buffer } | null {
  const outer = listings;
  listings = new Map();
  try {
    const tree = make();
    return tree === null ? null : { tree, listing: listings.get(tree) ?? Buffer.alloc(0) };
  } finally {
    listings = outer;
  }
}

// `git add -A` into an empty index takes a file the repository tracks for an
// ignored one where a rule matches it (committed with `add -f`, before the rule,
// or matched only by this person's own global list), and leaves it out. Puts
// those files into the index `env` names and has `add` read them as tracked ones.
// False when there are none; null when git fails. `added` false: that `add`
// failed, as it does on an ignored path it is given by name. Those are left to
// `add -u`, and one that holds no tracked file is still a failure; without one of
// them the failure was another, and stands.
export function stageTrackedIgnored(
  dir: string, env: NodeJS.ProcessEnv, paths: ReadonlyArray<{ original: string; normalized: string }>,
  excluded: readonly string[], added: boolean,
): boolean | null {
  const run = (args: string[], input = "") =>
    spawnSync("git", args, { cwd: dir, env, input, stdio: ["pipe", "ignore", "ignore"] }).status === 0;
  const named = (some = paths) => some.map(({ original }) => original);
  const without = (some = excluded) => some.map((path) => `:(exclude,literal)${path}`);
  const held = spawnSync("git", [
    "ls-files", "-c", "-i", "--exclude-standard", "-s", "-z", "--full-name", "--", ...named(), ...without(),
  ], { cwd: dir, encoding: "utf-8", maxBuffer: 1024 ** 3 });
  if (held.status !== 0) return null;
  if (held.stdout === "") return false;
  const ignored = gitIgnoredPaths(dir, [...excluded, ...paths.map(({ normalized }) => normalized)].filter(Boolean));
  if (ignored === null) return null;
  const refused = added ? [] : paths.filter(({ normalized }) => ignored.has(normalized));
  if (!added && refused.length === 0) return null;
  const rest = paths.filter((path) => !refused.includes(path));
  const kept = without(excluded.filter((path) => !ignored.has(path)));
  // `add -A` runs after the files are in, so a link or a file in the place of
  // their folder wins. `add -u` takes no paths: from git 2.45 it fails on one
  // that matches nothing, and this index holds only the scan's own files.
  return run(["update-index", "-z", "--index-info"], held.stdout) &&
    (rest.length === 0 || run(["add", "-A", "--", ...named(rest), ...kept])) &&
    (refused.length === 0 || (run(["add", "-u"]) && run(["ls-files", "--error-unmatch", "--", ...named(refused)]))) || null;
}

// Whether git in `dir` reads a file's executable bit: not where core.fileMode
// is false, as Git for Windows sets it in each repository it makes, so a change
// of the bit alone is no change to git there.
export function gitKeepsExecutableBit(dir: string): boolean {
  return git(dir, ["config", "--type=bool", "--get", "core.filemode"])?.trim() !== "false";
}

// True when `pd` is inside a git work tree. (`--is-inside-work-tree` prints
// "true"/"false"; a non-repo exits non-zero -> git() returns null -> false.)
export function isGitRepo(pd: string, outside = false): boolean {
  return git(pd, ["rev-parse", "--is-inside-work-tree"], outside)?.trim() === "true";
}

// Where a folder sits in its git repository: the repository's top as git
// prints it, and the folder's path from there, "" at the top and "apps/web/"
// in a package of a monorepo ("/"-separated and ending in "/" on every
// platform). git prints and reads some paths from the top (status and diff
// name lists, REV:path, update-index --cacheinfo) while AI-DLC's record paths
// are from the project folder; this is the one reading of where the project
// sits, and inRepo and inProject cross between the two frames. Null outside a
// work tree.
export interface ProjectInRepo {
  top: string;
  prefix: string;
}

// A found answer is kept for the process; a folder git does not know is asked
// again, so one made a repository later in the same process is seen.
const projectsInRepo = new Map<string, ProjectInRepo>();

export function projectInRepo(dir: string): ProjectInRepo | null {
  const key = resolve(dir);
  const known = projectsInRepo.get(key);
  if (known !== undefined) return known;
  const printed = git(dir, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (printed === null) return null;
  // Only the line ends are cut, so a folder name's own spaces stay.
  const [top, prefix = ""] = printed.split(/\r?\n/);
  if (!top) return null;
  const found = { top, prefix };
  projectsInRepo.set(key, found);
  return found;
}

// A project path as git takes it from the repository's top.
export function inRepo(prefix: string, projectPath: string): string {
  return `${prefix}${projectPath}`;
}

// A path git printed from the repository's top as a project path, or null when
// it is outside the project; what such a path is to it is each caller's.
export function inProject(prefix: string, repoPath: string): string | null {
  return repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null;
}

export type GitDirs = { ok: true; common: string; own: string } | { ok: false; stderr: string };

// The repository's shared git directory and this checkout's own one (they
// differ only in a linked worktree), or git's own words when it cannot say.
// git prints both relative to the folder it ran in, so they are resolved
// against `dir`, never against the repository's top: the two are the same only
// at the top, and from a folder the top climbs too high, where a git directory
// that happens to sit there (a repository vendored in another, a home folder
// that is one) would be another repository's. `env` and `timeout` are the
// caller's, for a read that must ignore git's repository-redirect variables.
export function gitCommonDirOf(
  dir: string,
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): GitDirs {
  try {
    const r = spawnSync("git", ["rev-parse", "--git-common-dir", "--git-dir"], {
      cwd: dir,
      encoding: "utf-8",
      env: options.env,
      timeout: options.timeout ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const [common, own] = (r.stdout ?? "").trim().split(/\r?\n/);
    if (r.status !== 0 || !common || !own) return { ok: false, stderr: (r.stderr ?? "").trim() };
    return { ok: true, common: resolve(dir, common), own: resolve(dir, own) };
  } catch (error) {
    return { ok: false, stderr: error instanceof Error ? error.message : String(error) };
  }
}

// A folder a person made a Git checkout of: a real .git entry (a folder, or a
// worktree's or submodule's file), by lstat, so no link is followed. A commit
// can never carry a .git entry, so a committed folder merely shaped like a repo
// never passes and git never runs on its config.
export function hasRealGitEntry(dir: string): boolean {
  try {
    const entry = lstatSync(join(dir, ".git"));
    return entry.isDirectory() || entry.isFile();
  } catch {
    return false;
  }
}

// A git checkout of the person's own inside a folder AI-DLC manages (Claude
// Code keeps its worktrees in .claude/worktrees/): a folder with a real .git
// entry where AI-DLC keeps none of its files, as `aidlcHas` answers.
export function personsCheckout(path: string, aidlcHas: (path: string) => boolean): boolean {
  return lstatSync(path).isDirectory() && hasRealGitEntry(path) && !aidlcHas(path);
}

// The git worktrees of the repository `dir` is in, as a test of a folder: its
// .git file names a git folder whose commondir file names that repository's
// common git folder. The repository is found from `dir` up, so a project in a
// subfolder of its repository tells its worktrees apart too, and git runs
// once, when a folder is first asked about. An unreadable .git pointer is no
// worktree. `options` are the caller's, as for gitCommonDirOf.
export function repositoryWorktrees(
  dir: string,
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): (path: string) => boolean {
  let common: string | null | undefined;
  return (path) => {
    if (common === undefined) {
      const repository = gitCommonDirOf(dir, options);
      common = repository.ok && existsSync(repository.common) ? realpathSync(repository.common) : null;
    }
    const gitDir = common === null ? null : gitMetadataDirectory(path);
    const own = gitDir === null ? null : gitCommonDirectory(gitDir);
    return own !== null && own !== gitDir && own === common;
  };
}

// Parse .gitmodules (ini-like) into submodule entries. Pure and exported for
// direct unit testing. Line-oriented, tolerant: malformed content degrades to
// whatever parses (total garbage yields []); it never throws. An entry with no
// path is dropped, as is any path that is absolute or escapes the project via a
// `..` segment (a caller joins path under projectDir and must not follow it out).
export function parseGitmodules(
  content: string
): Array<{ name: string; path: string; url: string }> {
  const entries: Array<{ name: string; path: string; url: string }> = [];
  let current: { name: string; path: string; url: string } | null = null;
  const finish = () => {
    if (!current) return;
    const p = current.path;
    const isUnsafe =
      p === "" ||
      p.startsWith("/") ||
      /^[A-Za-z]:[\\/]/.test(p) || // Windows drive-absolute
      p.split(/[/\\]/).includes("..");
    if (!isUnsafe) entries.push(current);
    current = null;
  };
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      finish();
      const m = line.match(/^\[submodule\s+"(.+)"\]$/);
      current = m ? { name: m[1], path: "", url: "" } : null;
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "path") current.path = value;
    else if (key === "url") current.url = value;
  }
  finish();
  return entries;
}

// A path .gitmodules lists, as the '/'-joined path from the project the scan
// walks (a Windows path's backslashes, a leading ./ and a trailing slash read
// the same).
export function submodulePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

// A path part named for a Windows device (CON, PRN, AUX, NUL, COM1 to COM9,
// LPT1 to LPT9), bare or with an extension, as aux.c is. Git for Windows will
// not check out a path that has one; on macOS and Linux it is an ordinary
// name.
export function isWindowsDeviceName(part: string): boolean {
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part);
}

// Whether `name` is a folder the project's .gitmodules lists.
export function isProjectSubmodule(projectDir: string, name: string): boolean {
  let content: string;
  try {
    content = readFileSync(join(projectDir, ".gitmodules"), "utf-8");
  } catch {
    return false;
  }
  return parseGitmodules(content).some((entry) => submodulePath(entry.path) === name);
}

// Whether remove-repo can take `name` off work that records only it: a
// submodule the project lists, in a project that is a checkout of its own, so
// the project folder is the work's repo again, as in any one-repo project.
// remove-repo and the Unit source manifest's reader read this one rule.
export function submoduleLeavesProjectRepo(projectDir: string, name: string): boolean {
  return hasRealGitEntry(projectDir) && isProjectSubmodule(projectDir, name);
}

// Whether git keeps `name` in this repo's git folder now (rev-parse --git-path).
function gitPathExists(dir: string, name: string): boolean {
  const path = git(dir, ["rev-parse", "--git-path", name])?.trim();
  return path !== undefined && path !== "" && existsSync(resolve(dir, path));
}

// A rebase git stopped in a repo, waiting for the person.
export function rebaseUnderWay(dir: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((name) => gitPathExists(dir, name));
}

// The git operation of theirs under way in a repo, in plain words with git's
// own way to finish it and to put it aside; null when none is.
export function gitOperationUnderWay(dir: string): { what: string; finish: string; abort: string } | null {
  if (rebaseUnderWay(dir)) return { what: "a rebase", finish: "git rebase --continue", abort: "git rebase --abort" };
  if (gitPathExists(dir, "MERGE_HEAD")) return { what: "a merge", finish: "git commit", abort: "git merge --abort" };
  if (gitPathExists(dir, "CHERRY_PICK_HEAD")) return { what: "a cherry-pick", finish: "git cherry-pick --continue", abort: "git cherry-pick --abort" };
  if (gitPathExists(dir, "REVERT_HEAD")) return { what: "a revert", finish: "git revert --continue", abort: "git revert --abort" };
  return null;
}

// AI-DLC's record as a commit of it takes it: aidlc/, and a repos.json still at
// the project root unless the person's .gitignore lists it (the share's rule).
export function recordPaths(dir: string): string[] {
  return git(dir, ["check-ignore", "-q", "--", "repos.json"]) === null ? ["aidlc/", "repos.json"] : ["aidlc/"];
}

// Why AI-DLC's record cannot be committed here now, or null when it can: the
// one check `unit commit-record` and every offer of it read, so an offer is
// never put that the commit would refuse. With `paths` (AI-DLC's own files
// after an update, ownFilesToCommit) it is those, none under aidlc/, so a
// Unit's build does not stop them.
export type RecordCommitBlock =
  | { why: "no-git" | "unit-build" | "detached" | "nothing" }
  | { why: "under-way"; underWay: { what: string; finish: string; abort: string } };
export function recordCommitBlock(dir: string, unitBuild: boolean, paths?: readonly string[]): RecordCommitBlock | null {
  if (git(dir, ["rev-parse", "--git-dir"]) === null) return { why: "no-git" };
  if (unitBuild && paths === undefined) return { why: "unit-build" };
  const underWay = gitOperationUnderWay(dir);
  if (underWay !== null) return { why: "under-way", underWay };
  if (git(dir, ["symbolic-ref", "--quiet", "HEAD"]) === null) return { why: "detached" };
  if (paths !== undefined) return paths.length > 0 ? null : { why: "nothing" };
  const changed = recordChanged(dir);
  return changed === null ? { why: "no-git" } : changed ? null : { why: "nothing" };
}

// Whether AI-DLC's record here (recordPaths) has anything git would commit;
// null when git cannot say.
export function recordChanged(dir: string): boolean | null {
  const changed = git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...recordPaths(dir)]);
  return changed === null ? null : changed !== "";
}

// A commit's whole file list, each path's mode as `git ls-tree -r -t` names it
// (a folder is 040000), kept for the process: a commit's files never change,
// and the checks of one step read the same Units' source claims at the same
// commit many times over. gitSourceClaimHeadAndTree asks where HEAD is at every
// manifest read (once for the reads of one snapshot or freshReviewReceipts
// call), so a moved HEAD is a new key. Kept only for a full commit id git
// listed; a list git could not give is asked for again. Only the eight used
// last are kept, to bound memory: readCommittedUnitSourceManifest lists each
// reviewed commit in a throwaway checkout of its own, and such a list is never
// asked for again.
const keptTreeModes = new Map<string, ReadonlyMap<string, string>>();

export function committedTreeModes(repoDir: string, commit: string): ReadonlyMap<string, string> | null {
  const key = `${resolve(repoDir)}\0${commit}`;
  const kept = keptTreeModes.get(key);
  if (kept !== undefined) {
    keptTreeModes.delete(key);
    keptTreeModes.set(key, kept);
    return kept;
  }
  const listed = spawnSync(
    "git",
    [
      "-C",
      repoDir,
      "ls-tree",
      "-r",
      "-t",
      "-z",
      "--full-tree",
      commit,
    ],
    { encoding: "utf-8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (listed.status !== 0) return null;
  const treeModes = new Map<string, string>();
  for (const record of listed.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const mode = /^(\d{6}) /.exec(record.slice(0, tab))?.[1];
    if (mode !== undefined) treeModes.set(record.slice(tab + 1), mode);
  }
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    keptTreeModes.set(key, treeModes);
    if (keptTreeModes.size > 8) keptTreeModes.delete([...keptTreeModes.keys()][0]);
  }
  return treeModes;
}

export const GIT_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_OBJECT_ID_CASE_INSENSITIVE_RE =
  /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

export function normalizeGitObjectId(value: string): string | null {
  return GIT_OBJECT_ID_CASE_INSENSITIVE_RE.test(value)
    ? value.toLowerCase()
    : null;
}

type GitObjectType = "commit" | "other";

function gitObjectDirectories(
  _gitDir: string,
  commonDir: string,
): string[] | null {
  const queue = [join(commonDir, "objects")];
  const directories: string[] = [];
  const seen = new Set<string>();
  while (queue.length > 0) {
    if (directories.length >= 64) return null;
    const candidate = queue.shift()!;
    let objectDir: string;
    try {
      if (!lstatSync(candidate).isDirectory()) return null;
      objectDir = realpathSync(candidate);
    } catch {
      return null;
    }
    if (seen.has(objectDir)) continue;
    seen.add(objectDir);
    directories.push(objectDir);

    const alternatesPath = join(objectDir, "info", "alternates");
    try {
      const alternatesStat = lstatSync(alternatesPath);
      if (!alternatesStat.isFile()) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
    const alternates = boundedGitMetadataText(
      alternatesPath,
      1024 * 1024,
    );
    if (alternates === null) return null;
    const lines = alternates.split(/\r?\n/).filter(Boolean);
    if (lines.length > 64) return null;
    for (const line of lines) {
      if (
        line.length > 4096 ||
        line.includes("\0") ||
        line.startsWith("#")
      ) {
        return null;
      }
      queue.push(
        isAbsolute(line) ? resolvePath(line) : resolvePath(objectDir, line),
      );
    }
  }
  return directories;
}

function looseGitObjectType(
  objectDir: string,
  oid: string,
): GitObjectType | null {
  const path = join(objectDir, oid.slice(0, 2), oid.slice(2));
  let compressed: Buffer;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
    compressed = readFileSync(path);
  } catch {
    return null;
  }
  let inflated: Buffer;
  try {
    inflated = inflateSync(compressed, {
      maxOutputLength: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  const separator = inflated.indexOf(0);
  if (separator <= 0 || separator > 128) return null;
  const header = inflated.subarray(0, separator).toString("ascii");
  const match = /^(commit|tree|blob|tag) ([0-9]+)$/.exec(header);
  if (match === null) return null;
  const declaredSize = Number(match[2]);
  if (
    !Number.isSafeInteger(declaredSize) ||
    declaredSize !== inflated.length - separator - 1
  ) {
    return null;
  }
  return match[1] === "commit" ? "commit" : "other";
}

interface PackedGitObjectLocation {
  offset: number;
  packPath: string;
}

function packedGitObjectLocation(
  objectDir: string,
  oid: string,
): PackedGitObjectLocation | null {
  const packDir = join(objectDir, "pack");
  let indexes: string[];
  try {
    // Pack writers choose the basename (jj uses loose-*); validate the index
    // and its matching pack rather than requiring Git's usual pack-* prefix.
    indexes = readdirSync(packDir)
      .filter((name) => name.endsWith(".idx"))
      .sort();
  } catch {
    return null;
  }
  if (indexes.length > 256) return null;
  const oidBytes = Buffer.from(oid, "hex");
  let totalIndexBytes = 0;
  for (const indexName of indexes) {
    const indexPath = join(packDir, indexName);
    let index: Buffer;
    try {
      const stat = lstatSync(indexPath);
      if (!stat.isFile() || stat.size > 128 * 1024 * 1024) return null;
      totalIndexBytes += stat.size;
      if (totalIndexBytes > 256 * 1024 * 1024) return null;
      index = readFileSync(indexPath);
    } catch {
      return null;
    }
    if (index.length < 1024) {
      return null;
    }
    const versionTwo = index.readUInt32BE(0) === 0xff744f63;
    if (!versionTwo) {
      const count = index.readUInt32BE(255 * 4);
      const table = 256 * 4;
      const entrySize = 4 + oidBytes.length;
      if (
        table + count * entrySize + oidBytes.length * 2 > index.length
      ) {
        return null;
      }
      let low = 0;
      let high = count;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const start = table + mid * entrySize + 4;
        const comparison = Buffer.compare(
          index.subarray(start, start + oidBytes.length),
          oidBytes,
        );
        if (comparison < 0) low = mid + 1;
        else high = mid;
      }
      if (low >= count) continue;
      const entry = table + low * entrySize;
      if (
        !index
          .subarray(entry + 4, entry + 4 + oidBytes.length)
          .equals(oidBytes)
      ) {
        continue;
      }
      const packPath = join(
        packDir,
        `${indexName.slice(0, -".idx".length)}.pack`,
      );
      try {
        if (!lstatSync(packPath).isFile()) return null;
      } catch {
        return null;
      }
      return { offset: index.readUInt32BE(entry), packPath };
    }
    if (index.length < 1032 || index.readUInt32BE(4) !== 2) return null;
    const count = index.readUInt32BE(8 + 255 * 4);
    const oidTable = 8 + 256 * 4;
    const crcTable = oidTable + count * oidBytes.length;
    const offsetTable = crcTable + count * 4;
    if (
      !Number.isSafeInteger(offsetTable) ||
      offsetTable + count * 4 > index.length
    ) {
      return null;
    }
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const start = oidTable + mid * oidBytes.length;
      const comparison = Buffer.compare(
        index.subarray(start, start + oidBytes.length),
        oidBytes,
      );
      if (comparison < 0) low = mid + 1;
      else high = mid;
    }
    if (low >= count) continue;
    const foundStart = oidTable + low * oidBytes.length;
    if (
      !index
        .subarray(foundStart, foundStart + oidBytes.length)
        .equals(oidBytes)
    ) {
      continue;
    }
    const rawOffset = index.readUInt32BE(offsetTable + low * 4);
    let offset: number;
    if ((rawOffset & 0x80000000) === 0) {
      offset = rawOffset;
    } else {
      const largeOffset =
        offsetTable + count * 4 + (rawOffset & 0x7fffffff) * 8;
      if (largeOffset + 8 > index.length) return null;
      const value = index.readBigUInt64BE(largeOffset);
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      offset = Number(value);
    }
    const packPath = join(
      packDir,
      `${indexName.slice(0, -".idx".length)}.pack`,
    );
    try {
      if (!lstatSync(packPath).isFile()) return null;
    } catch {
      return null;
    }
    return { offset, packPath };
  }
  return null;
}

function packedGitObjectType(
  location: PackedGitObjectLocation,
  objectDirs: readonly string[],
  oidLength: number,
  seen: Set<string>,
  depth: number,
): GitObjectType | null {
  if (depth > 64) return null;
  const visitKey = `${location.packPath}\0${location.offset}`;
  if (seen.has(visitKey)) return null;
  seen.add(visitKey);

  let fd: number | undefined;
  try {
    fd = openSync(location.packPath, "r");
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      location.offset < 12 ||
      location.offset >= stat.size
    ) {
      return null;
    }
    const packHeader = Buffer.alloc(12);
    if (readSync(fd, packHeader, 0, 12, 0) !== 12) return null;
    if (
      packHeader.subarray(0, 4).toString("ascii") !== "PACK" ||
      ![2, 3].includes(packHeader.readUInt32BE(4))
    ) {
      return null;
    }
    const available = Math.min(96, stat.size - location.offset);
    const header = Buffer.alloc(available);
    if (
      readSync(
        fd,
        header,
        0,
        available,
        location.offset,
      ) !== available
    ) {
      return null;
    }
    let cursor = 0;
    let byte = header[cursor++];
    const packedType = (byte >> 4) & 0x07;
    while ((byte & 0x80) !== 0) {
      if (cursor >= header.length) return null;
      byte = header[cursor++];
    }
    if (packedType === 1) return "commit";
    if ([2, 3, 4].includes(packedType)) return "other";
    if (packedType === 6) {
      if (cursor >= header.length) return null;
      let offsetByte = header[cursor++];
      let distance = offsetByte & 0x7f;
      while ((offsetByte & 0x80) !== 0) {
        if (cursor >= header.length) return null;
        offsetByte = header[cursor++];
        distance = ((distance + 1) * 128) + (offsetByte & 0x7f);
        if (!Number.isSafeInteger(distance)) return null;
      }
      const baseOffset = location.offset - distance;
      if (baseOffset < 12) return null;
      return packedGitObjectType(
        { offset: baseOffset, packPath: location.packPath },
        objectDirs,
        oidLength,
        seen,
        depth + 1,
      );
    }
    if (packedType === 7) {
      if (cursor + oidLength > header.length) return null;
      const baseOid = header
        .subarray(cursor, cursor + oidLength)
        .toString("hex");
      return gitObjectTypeByOid(
        objectDirs,
        baseOid,
        seen,
        depth + 1,
      );
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The object proof already fails closed on any earlier read error.
      }
    }
  }
}

function gitObjectTypeByOid(
  objectDirs: readonly string[],
  oid: string,
  seen: Set<string>,
  depth = 0,
): GitObjectType | null {
  if (depth > 64 || !GIT_OBJECT_ID_RE.test(oid)) return null;
  const oidKey = `oid\0${oid}`;
  if (seen.has(oidKey)) return null;
  seen.add(oidKey);
  for (const objectDir of objectDirs) {
    const loosePath = join(objectDir, oid.slice(0, 2), oid.slice(2));
    if (existsSync(loosePath)) {
      return looseGitObjectType(objectDir, oid);
    }
  }
  for (const objectDir of objectDirs) {
    const packed = packedGitObjectLocation(objectDir, oid);
    if (packed === null) continue;
    return packedGitObjectType(
      packed,
      objectDirs,
      oid.length / 2,
      seen,
      depth + 1,
    );
  }
  return null;
}

export function validGitRefName(ref: string): boolean {
  const forbiddenCharacter = [...ref].some((character) => {
    const code = character.charCodeAt(0);
    return (
      code <= 0x20 ||
      code === 0x7f ||
      "~^:?*[\\]".includes(character)
    );
  });
  if (
    !ref.startsWith("refs/") ||
    ref.endsWith("/") ||
    ref.includes("//") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    forbiddenCharacter
  ) {
    return false;
  }
  return ref
    .split("/")
    .every((part) =>
      part.length > 0 &&
      part !== "." &&
      part !== ".." &&
      !part.startsWith(".") &&
      !part.endsWith(".") &&
      !part.endsWith(".lock")
    );
}

function gitRepositoryObjectIdLength(commonDir: string): 40 | 64 | null {
  const raw = boundedGitMetadataText(join(commonDir, "config"), 1024 * 1024);
  if (raw === null) return null;
  let section = "";
  let hasSubsection = false;
  let repositoryFormatVersion = 0;
  let repositoryFormatVersionSet = false;
  let objectFormat: 40 | 64 = 40;
  let explicitlySet = false;
  let sawExtension = false;
  const supportedExtensions = new Set([
    "compatobjectformat",
    "noop",
    "objectformat",
    "partialclone",
    "preciousobjects",
    "relativeworktrees",
    "refstorage",
    "worktreeconfig",
  ]);
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const sectionMatch =
      /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]$/.exec(line);
    if (sectionMatch !== null) {
      section = sectionMatch[1].toLowerCase();
      hasSubsection = /\s+"/.test(line);
      continue;
    }
    if (hasSubsection || (section !== "core" && section !== "extensions")) {
      continue;
    }
    const keyValue = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (keyValue === null) return null;
    const key = keyValue[1].toLowerCase();
    const value = keyValue[2].replace(/^"(.*)"$/, "$1").toLowerCase();
    if (section === "core") {
      if (key !== "repositoryformatversion") continue;
      if (!/^[0-9]+$/.test(value)) return null;
      const parsed = Number(value);
      if (
        !Number.isSafeInteger(parsed) ||
        ![0, 1].includes(parsed) ||
        (repositoryFormatVersionSet && parsed !== repositoryFormatVersion)
      ) {
        return null;
      }
      repositoryFormatVersion = parsed;
      repositoryFormatVersionSet = true;
      continue;
    }
    sawExtension = true;
    if (!supportedExtensions.has(key)) return null;
    if (key === "refstorage" && value !== "files") return null;
    if (key !== "objectformat") continue;
    const parsed = value === "sha1" ? 40 : value === "sha256" ? 64 : null;
    if (parsed === null || (explicitlySet && parsed !== objectFormat)) {
      return null;
    }
    objectFormat = parsed;
    explicitlySet = true;
  }
  if (sawExtension && repositoryFormatVersion !== 1) return null;
  if (objectFormat === 64 && repositoryFormatVersion !== 1) return null;
  return objectFormat;
}

function gitOidFromRef(
  gitDir: string,
  commonDir: string,
  ref: string,
  seen: Set<string>,
  depth: number,
): string | null {
  if (depth > 8 || !validGitRefName(ref) || seen.has(ref)) return null;
  seen.add(ref);
  const looseCandidates = [...new Set([
    ...(
      ref.startsWith("refs/bisect/") ||
        ref.startsWith("refs/worktree/") ||
        ref.startsWith("refs/rewritten/")
        ? [join(gitDir, ...ref.split("/"))]
        : [join(commonDir, ...ref.split("/"))]
    ),
  ])];
  for (const candidate of looseCandidates) {
    if (!existsSync(candidate)) continue;
    const raw = boundedGitMetadataText(candidate, 8192);
    const line = raw === null ? null : singleGitMetadataLine(raw);
    if (line === null) return null;
    const oid = normalizeGitObjectId(line);
    if (oid !== null) return oid;
    if (!line.startsWith("ref: ")) return null;
    return gitOidFromRef(
      gitDir,
      commonDir,
      line.slice("ref: ".length),
      seen,
      depth + 1,
    );
  }

  const packedPath = join(commonDir, "packed-refs");
  if (!existsSync(packedPath)) return null;
  const packed = boundedGitMetadataText(packedPath, 16 * 1024 * 1024);
  if (packed === null) return null;
  for (const line of packed.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) {
      continue;
    }
    const separator = line.indexOf(" ");
    if (separator === -1 || line.slice(separator + 1) !== ref) continue;
    const oid = line.slice(0, separator);
    return normalizeGitObjectId(oid);
  }
  return null;
}

export function gitHeadOid(worktreeDir: string): string | null {
  const gitDir = gitMetadataDirectory(worktreeDir);
  if (gitDir === null) return null;
  const commonDir = gitCommonDirectory(gitDir);
  if (commonDir === null) return null;
  const objectIdLength = gitRepositoryObjectIdLength(commonDir);
  if (objectIdLength === null) return null;
  const raw = boundedGitMetadataText(join(gitDir, "HEAD"), 8192);
  const line = raw === null ? null : singleGitMetadataLine(raw);
  if (line === null) return null;
  const detached = normalizeGitObjectId(line);
  const oid = detached ?? (
    line.startsWith("ref: ")
      ? gitOidFromRef(
          gitDir,
          commonDir,
          line.slice("ref: ".length),
          new Set(),
          0,
        )
      : null
  );
  if (oid === null || oid.length !== objectIdLength) return null;
  const objectDirs = gitObjectDirectories(gitDir, commonDir);
  if (objectDirs === null) return null;
  return gitObjectTypeByOid(objectDirs, oid, new Set()) === "commit"
    ? oid
    : null;
}
