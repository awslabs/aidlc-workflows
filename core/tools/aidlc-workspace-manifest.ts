// Shared repos.json schema: which repos a workspace declares and where each
// one's checkout lives, and the lines a person reads about them, for workspace
// sync, doctor and the engine's one resolver (repoDir, here; aidlc-lib.ts
// exports it too). This module imports only modules that never import
// aidlc-lib.ts, so aidlc-lib.ts can read it without an import cycle.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { compareVersions } from "./aidlc-channel.ts";
import { appendJsoncArrayItem } from "./aidlc-distribution.ts";
import { normalizeDriveLetter, repoNameProblem, repoNameRefusal } from "./aidlc-runtime-paths.ts";
import { AIDLC_VERSION } from "./aidlc-version.ts";

export const REPOS_FILE = "repos.json";
export const REPOS_LOCAL_FILE = "repos.local.json";

// Where a workspace's repo list is, in the order it is read: aidlc/repos.json,
// checked in with the team's record, then the root repos.json an AI-DLC before
// 2.12 wrote. The one order for every reader, on disk and at a commit.
export const REPOS_MANIFEST_PLACES = ["aidlc/repos.json", "repos.json"] as const;
export type ReposManifestPlace = (typeof REPOS_MANIFEST_PLACES)[number];

// One person's own paths, beside the list's first place and read only there:
// no release shipped the file at the root. Never committed: AI-DLC's marked
// .gitignore block has an unanchored repos.local.json line, which matches here.
export const REPOS_LOCAL_PLACE =
  `${REPOS_MANIFEST_PLACES[0].slice(0, REPOS_MANIFEST_PLACES[0].lastIndexOf("/") + 1)}${REPOS_LOCAL_FILE}`;

// The repo list found first, given a way to read one of those paths (a file on
// disk, or `git show <commit>:<path>` for a workspace that is not here). Null
// when neither place holds one; an invalid list throws parseWorkspaceManifest's
// error, as a reader of the file on disk does.
export function workspaceManifestAt(
  read: (rel: ReposManifestPlace) => string | null,
): { path: ReposManifestPlace; text: string; manifest: WorkspaceManifest } | null {
  for (const path of REPOS_MANIFEST_PLACES) {
    const text = read(path);
    if (text !== null) return { path, text, manifest: parseWorkspaceManifest(text) };
  }
  return null;
}

function entryAt(path: string): ReturnType<typeof lstatSync> | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

// Something is at the path and it is not a regular file: a FIFO, a device, a
// folder, or a symlink to one. A symlink to a regular file is one.
export function notRegularFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === false;
  } catch {
    return false;
  }
}

// A repo list file's text (repos.json, repos.local.json), read only when it is
// a regular file. A FIFO would block the read and a device could exhaust
// memory, so anything else throws without being opened. A missing or
// unreadable file throws as readFileSync does.
export function readReposListFile(path: string): string {
  if (notRegularFile(path)) throw new Error(`${path} is not a regular file.`);
  return readFileSync(path, "utf-8");
}

// The workspace's repo list on disk, in REPOS_MANIFEST_PLACES order. With none
// yet, a new list goes in aidlc/ when the workspace has that folder, and at the
// root otherwise (no folder is made for it).
export function reposManifestPath(root: string): string {
  const inRecord = join(root, ...REPOS_MANIFEST_PLACES[0].split("/"));
  if (entryAt(inRecord)) return inRecord;
  const atRoot = join(root, REPOS_FILE);
  if (entryAt(atRoot)) return atRoot;
  return entryAt(join(root, "aidlc"))?.isDirectory() ? inRecord : atRoot;
}

// The release whose readers first look in aidlc/; one before it reads only the
// root.
const REPOS_IN_AIDLC_SINCE = { major: 2, minor: 12 };

// The update's own commit (unit commit-record --update): the message it takes
// when none was drafted, and the key of the file its message is drafted in.
export const UPDATE_COMMIT_MESSAGE = `Update AI-DLC to ${AIDLC_VERSION}`;
export const UPDATE_MESSAGE_KEY = `update-${AIDLC_VERSION}`;

// What the update's own commit is about, for the agent's draft of its message:
// AI-DLC's files (`files`), the list's move with them, or the move alone.
export function updateCommitAbout(files: boolean, moved: boolean): string {
  return files ? `AI-DLC's own files updated to ${AIDLC_VERSION}${moved ? " and the move of repos.json into aidlc/" : ""}` : "the move of repos.json into aidlc/";
}

// The commit of AI-DLC's own files at the person's own terminal, where the
// command itself is said: git's own, those paths only (CHECKOUT_STEPS in
// aidlc-unit.ts names it; it lives here, below that file, so this one can say it).
export function commitOwnCommand(message: string, paths: readonly string[]): string {
  return `git commit -m "${message}" ${paths.join(" ")}`;
}

// The move of a list git tracks as config's refresh would say it at the
// person's own terminal, with the command that shares it. That refresh leaves
// such a list at the root (moveReposManifestIntoAidlc), so aidlc-init.ts's
// branch that says it is not taken.
export function reposMovedAtTerminalLine(): string {
  return `AI-DLC moved repos.json into aidlc/ and did not commit the move; ` +
    `\`${commitOwnCommand("AI-DLC moved repos.json into aidlc/", [REPOS_FILE, `aidlc/${REPOS_FILE}`])}\` commits it. Teammates need AI-DLC ` +
    `${REPOS_IN_AIDLC_SINCE.major}.${REPOS_IN_AIDLC_SINCE.minor} or newer to find it there.`;
}

/** A release from before this layout: it reads repos.json only at the root and
 *  keeps AI-DLC's own files at the top of aidlc/, not in aidlc/.aidlc-engine/.
 *  The one reading of that for both lines said on going back. The release
 *  running now has the layout, and so does any newer one, whatever its number
 *  says (a preview built from main is numbered below 2.12). */
export function releaseBeforeLayout(release: string): boolean {
  const parts = /^(\d+)\.(\d+)\./.exec(release);
  if (parts === null) return false;
  try {
    if (compareVersions(release, AIDLC_VERSION) >= 0) return false;
  } catch {
    return false;
  }
  const [major, minor] = [Number(parts[1]), Number(parts[2])];
  return major < REPOS_IN_AIDLC_SINCE.major || (major === REPOS_IN_AIDLC_SINCE.major && minor < REPOS_IN_AIDLC_SINCE.minor);
}

// A file AI-DLC shares with the person, where it writes only its own marked part.
const SHARED_ROOT_FILES = new Set(["AGENTS.md", ".gitignore", ".gitattributes"]);

function joinWithAnd(parts: readonly string[]): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

// AI-DLC's files the update's own commit leaves, by path, ten at most before "and N more".
export function leftFilesNamed(paths: readonly string[]): string {
  const NAMED = 10;
  return paths.length <= NAMED ? joinWithAnd(paths) : joinWithAnd([...paths.slice(0, NAMED), `${paths.length - NAMED} more`]);
}

// The catch-up's one line after an update: the files of the project git tracks
// that the refresh changed (paths relative to the project, "/"-separated), by
// folder with each folder's count, a root file by its name. Null when nothing
// git tracks changed and no question is put. `update`: the question that offers
// the update's own commit (`unit commit-record --update`) on that branch,
// naming the files it leaves; with `moved`, that commit also moves the root
// repos.json into aidlc/, which nothing else moves, so only this question says
// it, and the move alone is a question of its own. `later`, where no question is
// put: the commit can run once their own git is ready, so the line says AI-DLC
// makes it when they say.
export function catchUpChangedLine(
  version: string,
  paths: readonly string[],
  moved: boolean,
  withMessage = false,
  update?: { branch: string; left: readonly string[] },
  later = false,
): string | null {
  const since = `${REPOS_IN_AIDLC_SINCE.major}.${REPOS_IN_AIDLC_SINCE.minor}`;
  // With the commit message the hook drafts, which the agent shows after the question.
  const message = withMessage ? " I'd use this commit message:" : "";
  if (paths.length === 0) {
    // The move alone where the record's commit does not run (a Unit's build): the update's own commit makes it.
    if (!moved || update === undefined) return null;
    return `AI-DLC now keeps repos.json in aidlc/, and this project's is at the root. Want me to move it there on ` +
      `${update.branch}, as one commit of its own? Nothing is pushed. Teammates need AI-DLC ${since} or newer to find it ` +
      `there.${message}`;
  }
  const folders = new Map<string, number>();
  const roots: string[] = [];
  for (const path of paths) {
    const slash = path.indexOf("/");
    if (slash < 0) roots.push(path);
    else folders.set(path.slice(0, slash), (folders.get(path.slice(0, slash)) ?? 0) + 1);
  }
  const ordered = [...folders].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : a > b ? 1 : 0));
  const parts = [
    ...ordered.map(([folder, n], at) => (at === 0 ? `${n} file${n === 1 ? "" : "s"} under ${folder}` : `${n} under ${folder}`)),
    ...[...roots].sort().map((file) => (SHARED_ROOT_FILES.has(file) ? `its part of ${file}` : file)),
  ];
  const head = `AI-DLC updated its own files in this project to ${version}: ${joinWithAnd(parts)} changed`;
  if (update !== undefined) {
    const one = paths.length === 1 && !moved;
    const single = update.left.length === 1;
    const left = update.left.length === 0 ? "" : ` I'd leave ${leftFilesNamed(update.left)} out, as I cannot be sure ` +
      `${single ? "it holds" : "they hold"} only AI-DLC's changes: ${single ? "it is" : "they are"} yours to look over and commit.`;
    return `${head}${moved ? ", and it now keeps repos.json in aidlc/" : ""}. Want me to commit ${one ? "it" : "them"} on ` +
      `${update.branch}, as one commit of ${one ? "its" : "their"} own${moved ? ", and move repos.json into aidlc/ in that commit" : ""}? ` +
      `Nothing is pushed.${left}${moved ? ` Teammates need AI-DLC ${since} or newer to find repos.json there.` : ""}${message}`;
  }
  const one = paths.length === 1;
  return `${head}. AI-DLC did not commit ${one ? "it" : "them"}.${later ? ` Say when you want me to commit ${one ? "it" : "them"}.` : ""}`;
}

// Said when the person sets a project to an earlier release (a pin, `aidlc
// use`): that release would not see the list where this one moved it.
export function reposListGoingBackLine(root: string, release: string): string | null {
  if (!releaseBeforeLayout(release) || !entryAt(join(root, "aidlc", REPOS_FILE))?.isFile() || entryAt(join(root, REPOS_FILE))) return null;
  const move = gitTracks(root, `aidlc/${REPOS_FILE}`) ? "git mv" : "mv";
  return `AI-DLC ${release} reads repos.json only at the project root; to keep your repo list on it, run ` +
    `\`${move} aidlc/repos.json repos.json\`.`;
}

// A root repos.json is AI-DLC's repo list only when it reads as one; any other
// file of that name is the project's own, never moved or counted as AI-DLC's.
function rootFileIsTheList(root: string): boolean {
  try {
    parseWorkspaceManifest(readReposListFile(join(root, REPOS_FILE)));
    return true;
  } catch {
    return false;
  }
}

// Whether the root repos.json key is AI-DLC's list rather than the project's
// source: it reads as the list, or it has gone where the move puts it.
export function rootReposManifestIsAidlcs(root: string): boolean {
  return rootFileIsTheList(root) || reposManifestMovedIntoAidlc(root);
}

function gitTracks(root: string, path: string): boolean {
  return spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", path], { stdio: "ignore", timeout: 10_000 })
    .status === 0;
}

// The one move: a root repos.json goes into aidlc/ with its bytes kept, by a
// plain rename. Config's refresh moves one git does not track. One git tracks
// moves only with `tracked`: the update's own commit makes it on the person's
// yes and takes it in an index of its own (commitRecord). Until then, and after
// a no, the list stays at the root, where it is still read, with nothing staged,
// so the person's own next commit carries nothing of it, and a teammate pulls
// the lead's commit of the move cleanly (an untracked aidlc/repos.json, or a
// staged one, would stop that pull). With a list already in aidlc/, both stay as
// they are and aidlc/'s is read; a root repos.json that does not read as the
// list stays the project's.
export function moveReposManifestIntoAidlc(root: string, tracked = false): { moved: boolean; tracked: boolean } {
  const from = join(root, REPOS_FILE);
  const to = join(root, "aidlc", REPOS_FILE);
  if (
    !entryAt(from)?.isFile() || !entryAt(join(root, "aidlc"))?.isDirectory() || entryAt(to) ||
    !rootFileIsTheList(root)
  ) {
    return { moved: false, tracked: false };
  }
  const inGit = gitTracks(root, REPOS_FILE);
  if (inGit && !tracked) return { moved: false, tracked: false };
  try {
    renameSync(from, to);
    return { moved: true, tracked: inGit };
  } catch {
    return { moved: false, tracked: false };
  }
}

// Whether a root repos.json git tracks is here now, read before a refresh run
// in another process, so the update's own commit can offer its move.
export function trackedReposManifestAtRoot(root: string): boolean {
  return entryAt(join(root, REPOS_FILE))?.isFile() === true && rootFileIsTheList(root) && gitTracks(root, REPOS_FILE);
}

// The move the update's own commit takes, by its two paths; none otherwise.
// HEAD has the list at the root and none in aidlc/, and either the move is
// still to make (git shows the root list as HEAD has it, in the index and the
// working tree, nothing is at aidlc/repos.json and git would take it there), so
// a change of the person's to the list, staged or not, is never moved or
// committed for them; or it was made and not committed (the root has none now
// and aidlc/'s holds HEAD's bytes).
export function reposMoveToCommit(root: string): string[] {
  const paths = [REPOS_FILE, `aidlc/${REPOS_FILE}`];
  // No optional locks: a commit the person starts meanwhile never meets this one's index lock.
  const run = (args: string[]) =>
    spawnSync("git", ["--no-optional-locks", "-C", root, ...args], { encoding: "utf-8", timeout: 10_000 });
  const id = (args: string[]): string => run(args).stdout?.trim() ?? "";
  const was = id(["rev-parse", "--verify", "--quiet", `HEAD:./${REPOS_FILE}`]);
  if (was === "" || id(["rev-parse", "--verify", "--quiet", `HEAD:./aidlc/${REPOS_FILE}`]) !== "") return [];
  if (entryAt(join(root, REPOS_FILE))) {
    const status = run(["status", "--porcelain", "--", ...paths]);
    const toMake = status.status === 0 && status.stdout === "" && !entryAt(join(root, "aidlc", REPOS_FILE)) &&
      entryAt(join(root, "aidlc"))?.isDirectory() === true && rootFileIsTheList(root) &&
      run(["check-ignore", "-q", "--", paths[1]]).status === 1;
    return toMake ? paths : [];
  }
  if (!entryAt(join(root, "aidlc", REPOS_FILE))?.isFile()) return [];
  return id(["hash-object", "--", paths[1]]) === was ? paths : [];
}

export function reposManifestMovedIntoAidlc(root: string): boolean {
  return !entryAt(join(root, REPOS_FILE)) && entryAt(join(root, "aidlc", REPOS_FILE))?.isFile() === true;
}

export interface WorkspaceRepoEntry {
  name: string;
  branch?: string;
  url?: string;
  // Where the checkout lives: relative to the workspace (it may point outside
  // it), absolute, or "." for the workspace folder itself.
  path?: string;
}

export interface WorkspaceManifest {
  org?: string;
  repos: WorkspaceRepoEntry[];
}

export const WORKSPACE_GITIGNORE_GATE_BEGIN =
  "# >>> aidlc workspace-sync managed (do not edit inside; regenerated from repos.json) >>>";
export const WORKSPACE_GITIGNORE_GATE_END =
  "# <<< aidlc workspace-sync managed <<<";
export const WORKSPACE_RECOVERY_GITIGNORE =
  "/.aidlc-workspace-sync-recovery-*/";
// The staging folder a clone runs in; one is left behind when the clone is cut
// off (a host's command timeout).
export const WORKSPACE_STAGING_GITIGNORE =
  "/.aidlc-workspace-sync-txn-*/";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripWorkspaceManifestComments(raw: string): string {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    const next = raw[i + 1];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      output += "  ";
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        output += " ";
        i++;
      }
      if (i < raw.length) output += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      output += "  ";
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "*" && raw[i + 1] === "/") {
          output += "  ";
          i++;
          closed = true;
          break;
        }
        output += raw[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (!closed) throw new Error("repos.json contains an unterminated block comment.");
      continue;
    }

    output += char;
  }

  return output;
}

// A blank string is a value the person has not set yet.
function setString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function checkPath(file: string, name: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${file} entry "${name}": "path" must be a string.`);
  return setString(value);
}

export function parseWorkspaceManifest(raw: string): WorkspaceManifest {
  let value: unknown;
  try {
    value = JSON.parse(stripWorkspaceManifestComments(raw));
  } catch (err) {
    throw new Error(`repos.json is not valid JSON: ${(err as Error).message}`);
  }

  if (!isObject(value) || !Array.isArray(value.repos)) {
    throw new Error('repos.json must have an array "repos".');
  }
  if ("org" in value && typeof value.org !== "string") {
    throw new Error('repos.json "org" must be a string when set.');
  }

  const repos: WorkspaceRepoEntry[] = [];
  const names = new Set<string>();
  for (const entry of value.repos) {
    if (!isObject(entry) || typeof entry.name !== "string" || entry.name.length === 0) {
      throw new Error('every repos.json entry needs a non-empty string "name".');
    }
    if (repoNameProblem(entry.name) !== null) {
      throw new Error(repoNameRefusal("repos.json entry", entry.name));
    }
    if (names.has(entry.name)) {
      throw new Error(`repos.json contains duplicate repo name "${entry.name}".`);
    }
    names.add(entry.name);

    if (
      "branch" in entry &&
      (typeof entry.branch !== "string" || entry.branch.trim().length === 0)
    ) {
      throw new Error(
        `repos.json entry "${entry.name}": "branch" must be a non-empty string when set.`,
      );
    }
    if ("url" in entry && typeof entry.url !== "string") {
      throw new Error(`repos.json entry "${entry.name}": "url" must be a string when set.`);
    }
    const url = setString(entry.url);
    const path = checkPath("repos.json", entry.name, entry.path);

    repos.push({
      name: entry.name,
      ...(typeof entry.branch === "string" ? { branch: entry.branch } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(path !== undefined ? { path } : {}),
    });
  }
  const org = setString(value.org);
  return { ...(org !== undefined ? { org } : {}), repos };
}

export interface LocalRepoOverrides {
  overrides: Map<string, Pick<WorkspaceRepoEntry, "path" | "url" | "branch">>;
  // One line each for what the file holds that is not read.
  ignored: string[];
}

const LOCAL_FIELDS = new Set(["name", "path", "url", "branch"]);

// repos.local.json: the same shape as repos.json, read only for `path`, `url`
// and `branch` of the repos repos.json lists. It never adds a repo.
export function parseLocalRepoOverrides(raw: string, manifest: WorkspaceManifest): LocalRepoOverrides {
  let value: unknown;
  try {
    value = JSON.parse(stripWorkspaceManifestComments(raw));
  } catch (err) {
    throw new Error(`repos.local.json is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(value) || !Array.isArray(value.repos)) {
    throw new Error('repos.local.json must have an array "repos".');
  }
  const listed = new Set(manifest.repos.map((repo) => repo.name));
  const overrides: LocalRepoOverrides["overrides"] = new Map();
  const ignored: string[] = [];
  for (const key of Object.keys(value)) {
    if (key !== "repos") ignored.push(`repos.local.json sets "${key}", which only repos.json can set, so it is ignored.`);
  }
  for (const entry of value.repos) {
    if (!isObject(entry) || typeof entry.name !== "string" || entry.name.length === 0) {
      ignored.push('An entry in repos.local.json has no "name", so it is ignored.');
      continue;
    }
    const name = entry.name;
    if (!listed.has(name)) {
      ignored.push(`repos.local.json names ${name}, which repos.json does not list, so it is ignored.`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!LOCAL_FIELDS.has(key)) {
        ignored.push(`repos.local.json sets "${key}" for ${name}; only path, url and branch are read there, so it is ignored.`);
      }
    }
    const path = typeof entry.path === "string" ? setString(entry.path) : undefined;
    const url = typeof entry.url === "string" ? setString(entry.url) : undefined;
    const branch = typeof entry.branch === "string" ? setString(entry.branch) : undefined;
    overrides.set(name, {
      ...(path !== undefined ? { path } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(branch !== undefined ? { branch } : {}),
    });
  }
  return { overrides, ignored };
}

export interface WorkspaceRepos {
  // Null when the workspace has no repos.json, or one that cannot be read.
  manifest: WorkspaceManifest | null;
  error?: string;
  localError?: string;
  // repos.json's entries with the person's repos.local.json applied.
  entries: Map<string, WorkspaceRepoEntry>;
  // Which file gave an entry its path.
  pathSource: Map<string, typeof REPOS_FILE | typeof REPOS_LOCAL_FILE>;
  ignored: string[];
}

function fileStamp(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "absent";
  }
}

// Read once per change of either file: repoDir runs on hot paths.
const cache = new Map<string, { stamp: string; repos: WorkspaceRepos }>();

export function readWorkspaceRepos(root: string): WorkspaceRepos {
  const manifestPath = reposManifestPath(root);
  const localPath = join(root, ...REPOS_LOCAL_PLACE.split("/"));
  const stamp = `${manifestPath}|${fileStamp(manifestPath)}|${fileStamp(localPath)}`;
  const cached = cache.get(root);
  if (cached?.stamp === stamp) return cached.repos;
  const repos: WorkspaceRepos = { manifest: null, entries: new Map(), pathSource: new Map(), ignored: [] };
  let raw: string | null = null;
  try {
    raw = readReposListFile(manifestPath);
  } catch (err) {
    // No repos.json: every repo lives at <workspace>/<name>. One that is there
    // but is not a regular file is not read, and says so.
    if (notRegularFile(manifestPath)) repos.error = (err as Error).message;
  }
  if (raw !== null) {
    try {
      repos.manifest = parseWorkspaceManifest(raw);
    } catch (err) {
      repos.error = (err as Error).message;
    }
  }
  if (repos.manifest !== null) {
    for (const entry of repos.manifest.repos) {
      repos.entries.set(entry.name, { ...entry });
      if (entry.path !== undefined) repos.pathSource.set(entry.name, REPOS_FILE);
    }
    let localRaw: string | null = null;
    try {
      localRaw = readReposListFile(localPath);
    } catch (err) {
      // No personal overrides; a file there that is not a regular file is not read.
      if (notRegularFile(localPath)) repos.localError = (err as Error).message;
    }
    if (localRaw !== null) {
      try {
        const local = parseLocalRepoOverrides(localRaw, repos.manifest);
        repos.ignored.push(...local.ignored);
        for (const [name, override] of local.overrides) {
          const entry = repos.entries.get(name);
          if (!entry) continue;
          Object.assign(entry, override);
          if (override.path !== undefined) repos.pathSource.set(name, REPOS_LOCAL_FILE);
        }
      } catch (err) {
        repos.localError = (err as Error).message;
      }
    }
  }
  cache.set(root, { stamp, repos });
  return repos;
}

// Where a repos.json `path` puts a checkout, read against the workspace: the one
// reading repoDir and add-repo --path use. A path written on Windows
// ("..\\billing") reads the same on every platform.
export function mappedRepoDir(projectDir: string, path: string): string {
  return normalizeDriveLetter(resolve(projectDir, path.replace(/\\/g, "/")));
}

// Where a repo's checkout lives: the one resolver. The `path` repos.json (or
// one person's repos.local.json) gives it, against the workspace ("." is the
// workspace itself); else the immediate child `<workspace>/<name>`.
// A path written on Windows ("..\\billing") reads the same on every platform.
// It does NOT validate that the dir exists or is a git repo (the caller does,
// where the git op runs).
export function repoDir(projectDir: string, repoName: string): string {
  const mapped = readWorkspaceRepos(projectDir).entries.get(repoName)?.path;
  return mapped === undefined ? join(projectDir, repoName) : mappedRepoDir(projectDir, mapped);
}

// A path as the person wrote it, with forward slashes, for the lines they read.
export function displayRepoPath(path: string): string {
  return path.replaceAll("\\", "/");
}

// What this person's repos.local.json holds that is not read, one line each.
export function localRepoOverrideLines(projectDir: string): string[] {
  const repos = readWorkspaceRepos(projectDir);
  return [
    ...(repos.localError === undefined ? [] : [`${repos.localError} Your own paths in it are not used until it reads.`]),
    ...repos.ignored,
  ];
}

// What the person reads when a repo's checkout is not where AI-DLC looks.
export function repoNotThereLine(projectDir: string, repoName: string): string {
  const repos = readWorkspaceRepos(projectDir);
  const source = repos.pathSource.get(repoName);
  const where = displayRepoPath(source === undefined ? repoName : repos.entries.get(repoName)?.path ?? repoName);
  if (source === REPOS_LOCAL_FILE) {
    return `${repoName} is not at ${where}, where repos.local.json puts it. Clone it there, or change its path in ${REPOS_LOCAL_PLACE}.`;
  }
  // Nothing is cloned at another computer's place, so the person is asked where theirs is instead.
  if (source === REPOS_FILE && placeOfAnotherComputer(projectDir, repoName)) {
    return `repos.json puts ${repoName} at ${where}, which is not a place on this computer. Tell me where you keep it here, or where to clone it.`;
  }
  const dotFolder = sharedDotFolder(projectDir, repoName);
  if (dotFolder !== null) {
    return `${repoName} is not at ${displayRepoPath(repoDir(projectDir, repoName))}${source === REPOS_FILE ? ", where repos.json puts it," : ","} ` +
      `and AI-DLC does not clone it there: ${dotFolder} starts with a dot, and folders like that are where tools keep their own settings. ` +
      `To have your copy there, or anywhere else, give its path in ${REPOS_LOCAL_PLACE}.`;
  }
  if (source === REPOS_FILE) {
    return `${repoName} is not at ${where}, where repos.json puts it. Clone it there, or give its path in ${REPOS_LOCAL_PLACE}.`;
  }
  return repos.entries.has(repoName)
    ? `${repoName} is not at ${where} in this workspace. Clone it there, or give its path in ${REPOS_LOCAL_PLACE}.`
    : `${repoName} is not at ${where} in this workspace. Clone it there, or list it in repos.json with its path.`;
}

// Whether repos.json gives a repo an address to clone it from: its own url,
// at a place where AI-DLC makes a clone (noCloneAtSharedPlace).
export function repoCloneable(projectDir: string, repoName: string): boolean {
  return readWorkspaceRepos(projectDir).entries.get(repoName)?.url !== undefined && !noCloneAtSharedPlace(projectDir, repoName);
}

// The place the shared repos.json gives a repo is another computer's: an
// absolute path whose parent folder is not on this one (on Windows a path
// from "/" is the drive's root). No clone is offered or made there; a path
// whose parent is here, as a team that keeps one layout has it, is a place.
export function placeOfAnotherComputer(projectDir: string, repoName: string): boolean {
  const repos = readWorkspaceRepos(projectDir);
  const path = repos.pathSource.get(repoName) === REPOS_FILE ? repos.entries.get(repoName)?.path : undefined;
  if (path === undefined || !(isAbsolute(path) || /^([A-Za-z]:)?[\\/]/.test(path))) return false;
  return !existsSync(dirname(mappedRepoDir(projectDir, path)));
}

// The folder whose name starts with a dot that the shared repos.json puts a
// repo in, by its `path` or, with none, by its name; null when there is none.
// Such a folder is where tools keep their own settings (a harness folder in
// the workspace, a tool's folder in a home), so no clone from the shared list
// goes there; one person's own repos.local.json path is theirs and is not
// read here. A workspace can sit in such a folder itself (a worktree a tool
// keeps in its own folder), so the folders counted are those below the
// workspace for a place inside it, those below its parent folder for a place
// beside it, and every folder of the path for any other place.
function sharedDotFolder(projectDir: string, repoName: string): string | null {
  const repos = readWorkspaceRepos(projectDir);
  if (!repos.entries.has(repoName) || repos.pathSource.get(repoName) === REPOS_LOCAL_FILE) return null;
  const place = repoDir(projectDir, repoName);
  const below = (folder: string): string[] | null => {
    const rel = relative(folder, place);
    const parts = rel.split(/[\\/]/);
    return isAbsolute(rel) || parts[0] === ".." ? null : parts;
  };
  const workspace = resolve(projectDir);
  const parts = below(workspace) ?? below(dirname(workspace)) ?? place.split(/[\\/]/);
  return parts.find((part) => part.startsWith(".") && part !== "..") ?? null;
}

// Whether the place the shared repos.json gives a repo is one where AI-DLC
// offers and makes no clone: another computer's (placeOfAnotherComputer), or
// a folder whose name starts with a dot (sharedDotFolder). The one check for
// every clone and every offer of one.
export function noCloneAtSharedPlace(projectDir: string, repoName: string): boolean {
  return placeOfAnotherComputer(projectDir, repoName) || sharedDotFolder(projectDir, repoName) !== null;
}

// With this person's repos.local.json unreadable: what is wrong, and where the
// repos its paths may move are looked for until it reads. Null when it reads.
export function localUnreadableLine(projectDir: string, repoNames: string[]): string | null {
  const error = readWorkspaceRepos(projectDir).localError;
  if (error === undefined) return null;
  const one = repoNames.length === 1;
  const them = one ? repoNames[0] : `${repoNames.slice(0, -1).join(", ")} and ${repoNames.at(-1)}`;
  return `${error.replace(/([^.!?])$/, "$1.")} Your own paths in it are not used until it reads, so ${them} ` +
    `${one ? "is" : "are"} looked for where repos.json puts ${one ? "it" : "them"} for now.`;
}

// Where a repo's clone goes, as its lines say it: the folder it resolves to,
// so a person sees where it lands and a command naming it runs from anywhere.
export function repoClonePath(projectDir: string, name: string): string {
  return displayRepoPath(repoDir(projectDir, name));
}

// The offer, when repos.json can clone a repo that is not where it puts it.
// It asks too where the person may keep one already, where repos.json or the
// default gives the place (their own repos.local.json's place is one they gave).
export function repoCloneOfferLine(projectDir: string, repoNames: string[]): string {
  const repos = readWorkspaceRepos(projectDir);
  const where = (name: string): string => {
    const source = repos.pathSource.get(name);
    const at = repoClonePath(projectDir, name);
    return source === undefined ? `${name} is not at ${at} yet` : `${name} is not at ${at} yet, where ${source} puts it`;
  };
  const one = repoNames.length === 1;
  const ask = repoNames.some((name) => repos.pathSource.get(name) !== REPOS_LOCAL_FILE)
    ? ` If you already have ${one ? "it" : "one"} somewhere else on this computer, tell me where instead.`
    : "";
  return one
    ? `${where(repoNames[0])}. Do you want me to clone it there?${ask}`
    : `${repoNames.map(where).join("; ")}. Do you want me to clone them there?${ask}`;
}

// The lines repos.json's managed .gitignore block holds: the recovery folder
// and each declared repo whose checkout sits inside the workspace (by its own
// path in repos.json, never one person's override), never the workspace itself.
export function workspaceGitignoreEntries(manifest: WorkspaceManifest): string[] {
  const lines = [WORKSPACE_RECOVERY_GITIGNORE, WORKSPACE_STAGING_GITIGNORE];
  for (const repo of manifest.repos) {
    if (repo.path === undefined) {
      lines.push(`/${repo.name}/`);
      continue;
    }
    if (isAbsolute(repo.path) || /^[A-Za-z]:[\\/]/.test(repo.path)) continue;
    const inside = normalize(repo.path).replaceAll("\\", "/").replace(/\/+$/, "");
    if (inside === "." || inside === ".." || inside.startsWith("../") || inside === "") continue;
    lines.push(`/${inside}/`);
  }
  return [...new Set(lines)];
}

// repos.json after `entry` joins it: one entry added in place, the file's
// comments and layout kept (an `org` in it stays), or a new file listing it,
// with no `org`, when there is none. Null when the text has no `repos` array to
// add to.
export function workspaceManifestWith(raw: string | null, entry: WorkspaceRepoEntry): string | null {
  if (raw === null) return `${JSON.stringify({ repos: [entry] }, null, 2)}\n`;
  return appendJsoncArrayItem(raw, "repos", entry);
}

// The owner in a hosted address that has a host, an owner and a name
// (`https://host/<owner>/<name>.git`, `git@host:<owner>/<name>.git`): an
// address a teammate can clone too, so a first add from it starts repos.json.
// Null for a local path or any other shape.
export function hostedAddressOwner(url: string): string | null {
  const hosted =
    /^(?!file:)[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^\s/?#@]*@)?[^\s/?#@]+\/([^\s/?#]+)\/[^\s/?#]+$/i.exec(url) ??
    /^(?:[^\s@/:]+@)?[^\s/:@]{2,}:([^\s/:\\][^\s/]*)\/[^\s/]+$/.exec(url);
  return hosted?.[1] ?? null;
}

// The address as repos.json may hold it, a file the team commits: an http(s)
// address loses its whole userinfo (usually a token), any other its password;
// an ssh user name such as `git@` is no secret and stays.
export function withoutCredentials(url: string): string {
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#]*)@/, (whole, scheme: string, info: string) =>
    /^https?:\/\/$/i.test(scheme)
      ? scheme
      : info.includes(":")
        ? `${scheme}${info.slice(0, info.indexOf(":"))}@`
        : whole);
}

// A repo of the workspace as git cloned it here: the listing `read` makes of
// the commit the clone checked out, which the first entry of the repo's HEAD
// reflog (git's own record of the clone) names, so whatever was changed or
// committed there since still reads as a change, but a file as its remote
// branch holds it, pushed or pulled, is nobody's (remoteBranchCopies). A clone
// that writes links as plain files (core.symlinks false, Git for Windows'
// default) checked each link out as a file holding its text, so the listing
// has it as that file, its target unread. Null when git keeps no record of a
// clone there. Kept per folder and commit for the process.
const clonedListings = new Map<string, Map<string, string> | null>();
export function clonedRepoListing(
  dir: string,
  read: (commit: string, followLinks: boolean) => ReadonlyMap<string, string> | null,
): Map<string, string> | null {
  const git = (args: string[]): string | null => {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const first = git(["reflog", "show", "--format=%H %gs", "HEAD"])?.split(/\r?\n/).filter(Boolean).at(-1);
  const commit = first === undefined ? null : /^([0-9a-f]{40}|[0-9a-f]{64}) clone: /.exec(first)?.[1] ?? null;
  if (commit === null) return null;
  const key = `${resolve(dir)}\0${commit}`;
  if (!clonedListings.has(key)) {
    const plainLinks = git(["config", "--bool", "core.symlinks"]) === "false";
    const listing = read(commit, !plainLinks);
    clonedListings.set(key, listing === null ? null : new Map([...listing].map(([path, entry]) =>
      [path, plainLinks && entry.startsWith("120000 ") ? `100644 ${entry.slice(7)}` : entry])));
  }
  return clonedListings.get(key) ?? null;
}
