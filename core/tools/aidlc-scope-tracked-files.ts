// The files of a CodeKB scope that the repository tracks although an ignore
// rule matches them: committed with `git add -f`, or committed before the rule
// was written. They are part of the code, and `git add` into the empty scratch
// index codekbScopeFingerprint uses takes them for ignored ones.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { join, posix } from "node:path";

const LISTING_MAX_BYTES = 1024 * 1024 * 1024;

/** One analyzed path: as the scan wrote it, and repo-relative ("" is the root). */
export interface ScopePath {
  original: string;
  normalized: string;
}

export interface TrackedIgnoredScope {
  /** The tracked files an ignore rule matches, to stage by name. */
  files: string[];
  /** The analyzed paths still to give `git add`, which fails on an ignored one. */
  toAdd: ScopePath[];
}

/**
 * The given repo-relative paths an ignore rule matches, whether or not the
 * repository tracks them. Null when git cannot say.
 */
export function gitIgnoredPaths(repoDir: string, paths: string[]): Set<string> | null {
  if (paths.length === 0) return new Set();
  const ignored = spawnSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: repoDir,
    input: paths.map((path) => `${path}\0`).join(""),
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ignored.status !== 0 && ignored.status !== 1) return null;
  return new Set(ignored.stdout.split("\0").filter(Boolean));
}

/**
 * Split a scope into what `git add` takes and the tracked files it would leave
 * out. A named path that is ignored and holds no tracked file stays in `toAdd`,
 * so `add` fails on it as before. Null when git cannot list the files.
 */
export function trackedIgnoredScope(
  repoDir: string,
  paths: ScopePath[],
  excludedPaths: string[],
): TrackedIgnoredScope | null {
  const listed = spawnSync(
    "git",
    [
      "ls-files", "-z", "-c", "-i", "--exclude-standard", "--",
      ...paths.map(({ original }) => original),
      ...excludedPaths.map((path) => `:(exclude,literal)${path}`),
    ],
    { cwd: repoDir, encoding: "utf-8", maxBuffer: LISTING_MAX_BYTES },
  );
  if (listed.status !== 0) return null;
  // An unmerged path is listed once per stage.
  const files = onDisk(repoDir, [...new Set(listed.stdout.split("\0").filter(Boolean))]);
  if (files.length === 0) return { files, toAdd: paths };
  const ignored = gitIgnoredPaths(repoDir, paths.map(({ normalized }) => normalized).filter(Boolean));
  if (ignored === null) return null;
  const toAdd = paths.filter(({ normalized }) =>
    !ignored.has(normalized) ||
    !files.some((file) => file === normalized || file.startsWith(`${normalized}/`))
  );
  return { files, toAdd };
}

// The tracked files with content of their own in the working tree. One that was
// deleted, that a folder replaced, or that is now reached through a link has
// none, and `git add` leaves it out too. A tracked submodule is a folder with
// its own .git.
function onDisk(repoDir: string, files: string[]): string[] {
  const linked = new Map<string, boolean>([[".", false]]);
  const throughLink = (dir: string): boolean => {
    const known = linked.get(dir);
    if (known !== undefined) return known;
    const result = throughLink(posix.dirname(dir)) ||
      lstatSync(join(repoDir, dir), { throwIfNoEntry: false })?.isSymbolicLink() === true;
    linked.set(dir, result);
    return result;
  };
  return files.filter((file) => {
    if (throughLink(posix.dirname(file))) return false;
    const stat = lstatSync(join(repoDir, file), { throwIfNoEntry: false });
    if (stat === undefined) return false;
    return stat.isDirectory() ? existsSync(join(repoDir, file, ".git")) : stat.isFile() || stat.isSymbolicLink();
  });
}

/** Stage the files as they are on disk into the index `env` names, ignored or not. */
export function stageFilesByName(repoDir: string, files: string[], env: NodeJS.ProcessEnv): boolean {
  if (files.length === 0) return true;
  // Read from stdin: a list of any length, and no path is taken for a pattern.
  const staged = spawnSync("git", ["update-index", "--add", "-z", "--stdin"], {
    cwd: repoDir,
    env,
    input: files.map((file) => `${file}\0`).join(""),
    stdio: ["pipe", "ignore", "ignore"],
  });
  return staged.status === 0;
}
