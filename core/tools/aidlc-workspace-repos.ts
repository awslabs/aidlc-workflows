// Where a workspace's repos sit, for the checks that only reach inside the
// project and for the offer to write repos.json. repoDir, in
// aidlc-workspace-manifest.ts and exported by aidlc-lib.ts, is the one
// resolver; this module builds on it.

import { createHash } from "node:crypto";
import { mkdirSync, lstatSync, readFileSync, realpathSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import {
  attemptEventDefinitelyBefore,
  auditBlockField,
  intentRepos,
  isoTimestamp,
  parseCheckboxes,
  parseRefsList,
  readAuditShardEvents,
  repoDir,
  repoIsWorkspace,
  sessionsDir,
  sortAttemptEvents,
  type UnitsRepoChange,
  unitsRepoChangeAcceptance,
  writeFileAtomic,
} from "./aidlc-lib.ts";
import { readReposListFile, readWorkspaceRepos, reposManifestPath } from "./aidlc-workspace-manifest.ts";

// The checkouts repos.json and repos.local.json place at a path of their own.
function mappedRepoDirs(projectDir: string): string[] {
  const dirs: string[] = [];
  for (const entry of readWorkspaceRepos(projectDir).entries.values()) {
    if (entry.path !== undefined) dirs.push(repoDir(projectDir, entry.name));
  }
  return dirs;
}

// A real path with any Windows 8.3 short name expanded: Bun's realpathSync
// keeps the short name, realpathSync.native expands it. Where native cannot
// answer (some volumes, such as a RAM disk), the realpathSync answer stands;
// no test can make native fail.
function expandedRealPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return realpathSync(path);
  }
}

// A repo the person mapped counts as the project, wherever it sits: the one
// rule for every "only inside the project" check. A target is inside when the
// path as written, or the real path of its deepest existing ancestor, lies under
// the workspace or under a mapped repo (so a link from outside into one counts
// as inside; a dangling link resolves to nothing and counts as inside too).
export function insideProject(projectDir: string, target: string): boolean {
  const within = (path: string, dir: string): boolean => {
    const rel = relative(dir, path);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
  };
  try {
    const roots: string[] = [];
    for (const root of [projectDir, ...mappedRepoDirs(projectDir)]) {
      const lexical = resolvePath(root);
      roots.push(lexical);
      try {
        roots.push(expandedRealPath(lexical));
      } catch {
        // A mapped repo not cloned yet has only its lexical path.
      }
    }
    const targetAbs = resolvePath(target);
    if (roots.some((root) => within(targetAbs, root))) return true;
    const suffix: string[] = [];
    let cursor = targetAbs;
    while (lstatSync(cursor, { throwIfNoEntry: false }) === undefined) {
      const parent = dirname(cursor);
      if (parent === cursor) return true;
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
    const real = join(expandedRealPath(cursor), ...suffix);
    return roots.some((root) => within(real, root));
  } catch {
    return true;
  }
}

// Where a workspace-relative target is: `<repo>/<path>` in a repo repos.json
// maps elsewhere, as a child repo's target is spelled; anything else from the
// workspace (`../payments-api/...` reaches a repo mapped beside it). Whether it
// stays inside is insideProject's to say.
export function workspaceTargetPath(projectDir: string, target: string): string {
  const [first, ...rest] = target.split("/");
  if (rest.length > 0 && readWorkspaceRepos(projectDir).entries.get(first)?.path !== undefined) {
    return resolvePath(repoDir(projectDir, first), rest.join("/"));
  }
  return resolvePath(projectDir, target);
}

// The other way: a target in a repo repos.json maps elsewhere, spelled
// `<repo>/<path>` as a plan names it, with that repo's folder. Null for any
// other target, and for a mapped folder that is the workspace or holds it.
export function mappedRepoTarget(projectDir: string, target: string): { spelled: string; root: string } | null {
  const within = (path: string, dir: string): string | null => {
    const rel = relative(dir, path);
    return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) ? rel : null;
  };
  const workspace = resolvePath(projectDir);
  const targetAbs = resolvePath(target);
  for (const entry of readWorkspaceRepos(projectDir).entries.values()) {
    if (entry.path === undefined) continue;
    const root = resolvePath(repoDir(projectDir, entry.name));
    if (root === workspace || within(workspace, root) !== null) continue;
    const rel = within(targetAbs, root);
    if (rel !== null) return { spelled: `${entry.name}/${rel.split(sep).join("/")}`, root };
  }
  return null;
}

// One repo however a clone spells its address: scheme, user, token, the
// default port, host case, a trailing slash and `.git` aside, so `git@host:o/r`,
// `ssh://git@host/o/r` and `https://host/o/r.git` are one. A local path or
// file:// URL is its absolute path.
export function gitAddressKey(address: string): string {
  const value = address.trim().replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  if (!/^file:\/\//i.test(value)) {
    const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@]*@)?([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(value);
    if (url) {
      const scheme = url[1].toLowerCase();
      const port = url[3] && !(url[3] === "22" && scheme.includes("ssh")) && !(url[3] === "443" && scheme === "https") &&
          !(url[3] === "80" && scheme === "http")
        ? `:${url[3]}`
        : "";
      return `${url[2].toLowerCase()}${port}${url[4] ?? ""}`;
    }
    // scp-style host:path; a one-letter "host" is a Windows drive.
    const scp = /^(?:[^@/\\]+@)?([^/\\:]{2,}):(?!\/\/)(.+)$/.exec(value);
    if (scp) return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, "")}`;
  }
  const path = /^file:\/\//i.test(value) ? decodeURIComponent(value.slice("file://".length)).replace(/^\/([a-z]:)/i, "$1") : value;
  const absolute = resolvePath(path).replace(/\\/g, "/");
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

// The offer to write repos.json is made once per clone (decision 21).
const REPOS_OFFER_FILE = "repos-offer.json";

export function reposManifestOffered(projectDir: string): boolean {
  return existsSync(join(sessionsDir(projectDir), REPOS_OFFER_FILE));
}

export function noteReposManifestOffered(projectDir: string): void {
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileAtomic(join(sessionsDir(projectDir), REPOS_OFFER_FILE), `${JSON.stringify({ offered_at: isoTimestamp() })}\n`);
  } catch {
    // Without the mark the offer comes once more.
  }
}

// The repos.json add-repo made in this clone, by the sha256 of what it wrote.
// One a person wrote, or changed since, never matches it.
const REPOS_WRITTEN_FILE = "repos-written.json";

function textDigest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf-8").digest("hex")}`;
}

export function noteReposManifestWritten(projectDir: string, text: string): void {
  try {
    mkdirSync(sessionsDir(projectDir), { recursive: true });
    writeFileAtomic(
      join(sessionsDir(projectDir), REPOS_WRITTEN_FILE),
      `${JSON.stringify({ digest: textDigest(text), written_at: isoTimestamp() })}\n`,
    );
  } catch {
    // Without the mark the file counts as the person's: the offer stands back, as before.
  }
}

// repos.json is the one add-repo made here for the workspace folder itself (a
// Unit's file at the workspace root), unchanged since: it lists only the
// workspace, so the offer to list the repos found here still stands for it,
// and --write-manifest adds them to it. A repos.json the person wrote is never
// this one.
export function reposManifestListsOnlyAddedWorkspace(projectDir: string): boolean {
  try {
    const mark = JSON.parse(readFileSync(join(sessionsDir(projectDir), REPOS_WRITTEN_FILE), "utf-8")) as { digest?: unknown };
    if (mark.digest !== textDigest(readReposListFile(reposManifestPath(projectDir)))) return false;
  } catch {
    return false;
  }
  const manifest = readWorkspaceRepos(projectDir).manifest;
  return manifest !== null && manifest.repos.length > 0 && manifest.repos.every((repo) => repoIsWorkspace(projectDir, repo.name));
}

export function unitsRepoChange(
  projectDir: string,
  stateContent: string,
  intent?: string,
  space?: string,
): UnitsRepoChange | null {
  if (parseCheckboxes(stateContent).find((box) => box.slug === "units-generation")?.state !== "completed") return null;
  const events = readAuditShardEvents(projectDir, intent, space);
  const approval = sortAttemptEvents(events.filter((row) =>
    row.event === "STAGE_COMPLETED" && auditBlockField(row.block, "Stage") === "units-generation")).at(-1);
  if (approval === undefined) return null;
  const current = intentRepos(projectDir, intent, space);
  const approved = new Set(current);
  // A row in the same second on another shard counts as after the approval.
  for (const row of sortAttemptEvents(events.filter((candidate) =>
    candidate.event === "INTENT_REPOS_CHANGED" && !attemptEventDefinitelyBefore(candidate, approval))).reverse()) {
    // The workspace's own row: the work covered that folder before, so the Units' repos did not change by it.
    if (auditBlockField(row.block, "Listed At") === ".") continue;
    for (const name of parseRefsList(auditBlockField(row.block, "Added") ?? "")) approved.delete(name);
    for (const name of parseRefsList(auditBlockField(row.block, "Removed") ?? "")) approved.add(name);
  }
  const before = [...approved].sort();
  const added = current.filter((name) => !approved.has(name));
  const removed = before.filter((name) => !current.includes(name));
  if (added.length === 0 && removed.length === 0) return null;
  const change = { approvedAt: approval.timestamp, approved: before, current, added, removed };
  const accepted = unitsRepoChangeAcceptance(change, "");
  return events.some((row) =>
      row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === accepted.checkpoint &&
      auditBlockField(row.block, "Recorded") === accepted.recorded && auditBlockField(row.block, "Current") === accepted.current)
    ? null
    : change;
}
