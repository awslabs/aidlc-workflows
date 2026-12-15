// aidlc-workspace-sync.ts - reconcile a workspace against its optional
// repos.json manifest without deleting work that cannot be recovered.
//
// The framework already auto-discovers sibling code repos at runtime
// (discoverSiblingRepos), and that disk scan stays the source of truth: this
// tool does NOT change discovery. It adds a declared manifest so a team can
// clone the expected repo set on a fresh checkout, keep the managed .gitignore
// block current, and generate a VSCode multi-root workspace file. Manifest vs
// disk are reconciled here; disk wins at runtime.
//
// The full reconcile runs under a workspace lock that cannot be reaped while
// its owner is alive. Clones and generated files are staged under the workspace
// root, then installed with reversible renames and no-replace file links. Any
// apply error rolls those operations back before the command exits 1.
//
// --force authorizes orphan removal only after conservative preflight and
// immediate quarantine safety checks. Cached refs/remotes/* and advertised OIDs
// alone never prove recoverability: matching object graphs must be fetched into
// an isolated probe before removal.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { jsoncSettingValue } from "./aidlc-distribution.ts";
import { gitCommonDirOf } from "./aidlc-git.ts";
import { aidlcInvocation, discoverProjectHarnesses } from "./aidlc-runtime-paths.ts";
import {
  asksForHelp,
  discoverSiblingRepos,
  installWithoutReplacing,
  repoDir,
  repoIsWorkspace,
  printUsageAndExit,
  resolveProjectDir,
  withAuditLock,
} from "./aidlc-lib.ts";
import { reposManifestListsOnlyAddedWorkspace } from "./aidlc-workspace-repos.ts";
import { isProjectSubmodule } from "./aidlc-git.ts";
import { LAUNCHER_GLOBAL_FLAGS } from "./aidlc-command.ts";
import { routePolicyFor } from "./aidlc.ts";
import {
  displayRepoPath,
  noCloneAtSharedPlace,
  parseWorkspaceManifest,
  placeOfAnotherComputer,
  readReposListFile,
  readWorkspaceRepos,
  REPOS_LOCAL_PLACE,
  reposManifestPath,
  repoNotThereLine,
  type WorkspaceManifest,
  type WorkspaceRepoEntry,
  WORKSPACE_GITIGNORE_GATE_BEGIN as GATE_BEGIN,
  WORKSPACE_GITIGNORE_GATE_END as GATE_END,
  workspaceGitignoreEntries,
  workspaceManifestWith,
  withoutCredentials,
} from "./aidlc-workspace-manifest.ts";

const COLOR =
  !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const c = (code: string, value: string) =>
  COLOR ? `\x1b[${code}m${value}\x1b[0m` : value;
const green = (value: string) => c("32", value);
const yellow = (value: string) => c("33", value);
const red = (value: string) => c("31", value);
const dim = (value: string) => c("2", value);

const GITIGNORE_HEADER = [
  "# Child code repos are cloned in as siblings, each with its own git + origin.",
  "# The workspace tracks only the AI-DLC records under aidlc/, not the child source.",
];
const CODE_WORKSPACE_NAME = "aidlc.code-workspace";

class SyncFailure extends Error {}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface ReconcilePlan {
  toClone: WorkspaceRepoEntry[];
  toKeep: WorkspaceRepoEntry[];
  toRemove: string[];
  branchWarnings: string[];
  // Repos left as they are, each with the line that says why and what to do.
  notCloned: string[];
}

interface Move {
  from: string;
  to: string;
}

interface FileSnapshot {
  exists: boolean;
  content: string;
}

interface ManifestSnapshot {
  manifest: WorkspaceManifest;
  raw: string;
}

interface RemoteObjectCandidate {
  remote: string;
  ref: string;
}

interface RemoteObjectProof {
  label: string;
  oid: string;
  candidates: RemoteObjectCandidate[];
}

function git(dir: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): GitResult {
  const result = spawnSync("git", args, {
    cwd: dir,
    // Orphan checks enumerate the whole index before and after the move to recovery.
    maxBuffer: 512 * 1024 * 1024,
    encoding: "utf-8",
    ...(input === undefined ? {} : { input }),
    ...(env === undefined ? {} : { env }),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function readManifest(path: string): ManifestSnapshot {
  if (!existsSync(path)) {
    throw new SyncFailure(
      `no repos.json at ${path}. The manifest is optional; create one there ` +
        `with a "repos" array to enable clone/sync ` +
        `(see the User Guide: "Declaring the repo set"), then re-run.`,
    );
  }
  try {
    const raw = readReposListFile(path);
    return { manifest: parseWorkspaceManifest(raw), raw };
  } catch (err) {
    throw new SyncFailure((err as Error).message);
  }
}

function currentBranch(dir: string): string {
  const result = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.status !== 0) return "(unknown)";
  return result.stdout.trim() || "(unknown)";
}

function detectDefaultBranch(dir: string): string | null {
  const result = git(dir, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (result.status !== 0) return null;
  return result.stdout.trim().replace(/^origin\//, "") || null;
}

// The address a missing checkout is cloned from: its own `url`, null without
// one. A repos.json `org` is read and ignored: an address made from it may name
// a host the team never uses.
function cloneUrl(repo: WorkspaceRepoEntry): string | null {
  return repo.url ?? null;
}

/** The address a repo is cloned from: its url; null without one. */
export function workspaceCloneUrl(repo: WorkspaceRepoEntry): string | null {
  return cloneUrl(repo);
}

// What workspace-sync prints hides the userinfo of any address in it, so a
// token in a repos.json url stays off the screen and out of the agent's
// transcript; git still gets the address as written.
export function maskUserinfo(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#]*@/g, "$1***@");
}

// One more command-scope git setting, after the ones `env` holds (git reads
// GIT_CONFIG_COUNT and its numbered KEY and VALUE pairs), so it never takes
// the place of the person's own.
export function gitConfigAfter(env: NodeJS.ProcessEnv, key: string, value: string): NodeJS.ProcessEnv {
  const configured = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const index = Number.isSafeInteger(configured) && configured > 0 ? configured : 0;
  return { GIT_CONFIG_COUNT: String(index + 1), [`GIT_CONFIG_KEY_${index}`]: key, [`GIT_CONFIG_VALUE_${index}`]: value };
}

// git's ext transport runs the command an address names: in this env git
// never uses it, whatever the person's git setup allows. GIT_ALLOW_PROTOCOL
// outranks every protocol setting, so ext leaves that list too; a list of only
// ext stays set, and empty, so it still refuses what it refused.
export function withoutExtTransport(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = env.GIT_ALLOW_PROTOCOL;
  return {
    ...env,
    ...gitConfigAfter(env, "protocol.ext.allow", "never"),
    ...(allowed === undefined ? {} : { GIT_ALLOW_PROTOCOL: allowed.split(":").filter((name) => name !== "ext").join(":") }),
  };
}

// An address git's ext transport would take.
export function isExtAddress(address: string): boolean {
  return /^ext::/i.test(address);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function directoryHasContent(root: string): boolean {
  if (!existsSync(root)) return false;
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (!dir) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        pending.push(join(dir, entry.name));
      } else {
        return true;
      }
    }
  }
  return false;
}

function gitCommonDir(dir: string): string | null {
  const dirs = gitCommonDirOf(dir);
  return dirs.ok ? dirs.common : null;
}

function worktreeSafetyReasons(dir: string): string[] {
  const reasons: string[] = [];
  const status = git(dir, [
    "-c",
    "status.showUntrackedFiles=all",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored=matching",
  ]);
  if (status.status !== 0) {
    reasons.push("working tree state could not be verified");
  } else {
    const rows = status.stdout.split("\n").filter((row) => row.length > 0);
    if (rows.some((row) => row.startsWith("!!"))) reasons.push("ignored files");
    if (rows.some((row) => !row.startsWith("!!"))) reasons.push("dirty working tree");

    // Git status never reports empty untracked directories. A dry-run clean
    // supplies the complementary filesystem view without changing anything.
    const untracked = git(dir, ["clean", "--dry-run", "-d", "-x"]);
    if (untracked.status !== 0) {
      reasons.push("untracked filesystem entries could not be verified");
    } else if (rows.length === 0 && untracked.stdout.trim().length > 0) {
      reasons.push("untracked filesystem entries (including empty directories)");
    }
  }

  const stash = git(dir, ["stash", "list"]);
  if (stash.status !== 0) {
    reasons.push("stash state could not be verified");
  } else if (stash.stdout.trim().length > 0) {
    reasons.push("stashed changes");
  }

  const indexFlags = git(dir, ["ls-files", "-v"]);
  if (indexFlags.status !== 0) {
    reasons.push("index visibility flags could not be verified");
  } else if (/^(?:[a-z]|S) /m.test(indexFlags.stdout)) {
    reasons.push("assume-unchanged or skip-worktree files");
  }
  return reasons;
}

function localRemotePath(baseDir: string, url: string): string | null | undefined {
  if (/^file:/i.test(url)) {
    try {
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  if (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) ||
    (/^[^/\\]+:/.test(url) && !/^[A-Za-z]:[\\/]/.test(url))
  ) {
    return undefined;
  }
  if (url.startsWith("~")) return null;
  return resolve(baseDir, url);
}

function pathIsWithin(root: string, candidate: string): boolean | null {
  try {
    const child = relative(realpathSync(root), realpathSync(candidate));
    return (
      child === "" ||
      (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
    );
  } catch {
    return null;
  }
}

function localRemoteAlternateReasons(
  checkoutDir: string,
  remote: string,
  remoteDir: string,
): string[] {
  const objectPath = git(remoteDir, ["rev-parse", "--git-path", "objects"]);
  if (objectPath.status !== 0 || objectPath.stdout.trim().length === 0) {
    return [`remote '${remote}' object storage could not be verified`];
  }

  const pending = [resolve(remoteDir, objectPath.stdout.trim())];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const objectDir = pending.pop();
    if (!objectDir) continue;

    let canonical: string;
    try {
      canonical = realpathSync(objectDir);
    } catch {
      return [`remote '${remote}' object storage could not be verified`];
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);

    const contained = pathIsWithin(checkoutDir, canonical);
    if (contained === null) {
      return [`remote '${remote}' object storage could not be verified`];
    }
    if (contained) {
      return [
        `remote '${remote}' object alternates depend on recovery data inside the checkout`,
      ];
    }

    const alternatesPath = join(canonical, "info", "alternates");
    if (!existsSync(alternatesPath)) continue;
    let alternates: string[];
    try {
      alternates = readFileSync(alternatesPath, "utf-8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      return [`remote '${remote}' object alternates could not be verified`];
    }

    for (const entry of alternates) {
      let alternate = entry;
      if (entry.startsWith('"')) {
        try {
          const parsed: unknown = JSON.parse(entry);
          if (typeof parsed !== "string") throw new Error("not a string");
          alternate = parsed;
        } catch {
          return [`remote '${remote}' object alternates could not be verified`];
        }
      }
      pending.push(resolve(canonical, alternate));
    }
  }
  return [];
}

function remoteStorageReasons(
  dir: string,
  remote: string,
  remoteUrlBaseDir: string,
): string[] {
  const urls = git(dir, ["remote", "get-url", "--all", remote]);
  if (urls.status !== 0 || urls.stdout.trim().length === 0) {
    return [`remote '${remote}' storage location could not be verified`];
  }
  for (const url of urls.stdout.split("\n").filter((value) => value.length > 0)) {
    const candidate = localRemotePath(remoteUrlBaseDir, url);
    if (candidate === undefined) continue;
    if (candidate === null) {
      return [`remote '${remote}' local storage location could not be verified`];
    }
    const contained = pathIsWithin(dir, candidate);
    if (contained === null) {
      return [`remote '${remote}' local storage location could not be verified`];
    }
    if (contained) {
      return [`remote '${remote}' stores recovery data inside the checkout`];
    }
    const alternateReasons = localRemoteAlternateReasons(dir, remote, candidate);
    if (alternateReasons.length > 0) return alternateReasons;
  }
  return [];
}

function verifyRemoteObjectProofs(
  dir: string,
  proofs: RemoteObjectProof[],
  remoteUrlBaseDir: string,
): string[] {
  if (proofs.length === 0) return [];

  const probeRoot = mkdtempSync(join(tmpdir(), "aidlc-workspace-sync-proof-"));
  const probes = new Map<string, { dir: string; nextRef: number }>();
  const reasons: string[] = [];

  try {
    const probeFor = (
      remote: string,
    ): { dir: string; nextRef: number } | null => {
      const existing = probes.get(remote);
      if (existing) return existing;

      const url = git(dir, ["remote", "get-url", remote]);
      if (url.status !== 0 || url.stdout.trim().length === 0) return null;
      const configuredUrl = url.stdout.trim();
      const localPath = localRemotePath(remoteUrlBaseDir, configuredUrl);
      if (localPath === null) return null;
      const probeUrl = localPath ?? configuredUrl;

      const probeDir = join(probeRoot, `remote-${probes.size}.git`);
      const initialized = git(probeRoot, ["init", "--quiet", "--bare", probeDir]);
      if (initialized.status !== 0) return null;
      const added = git(probeDir, [
        "remote",
        "add",
        "source",
        probeUrl,
      ]);
      if (added.status !== 0) return null;

      const probe = { dir: probeDir, nextRef: 0 };
      probes.set(remote, probe);
      return probe;
    };

    const verifiedObjects = new Set<string>();
    for (const proof of proofs) {
      const oid = proof.oid.toLowerCase();
      if (verifiedObjects.has(oid)) continue;

      let verified = false;
      for (const candidate of proof.candidates) {
        const probe = probeFor(candidate.remote);
        if (!probe) continue;

        const sourceRef = candidate.ref.replace(/\^\{\}$/, "");
        const destinationRef = `refs/aidlc-proof/object-${probe.nextRef++}`;
        const fetched = git(probe.dir, [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "source",
          `+${sourceRef}:${destinationRef}`,
        ]);
        if (fetched.status !== 0) continue;

        const object = git(probe.dir, ["cat-file", "-e", `${oid}^{object}`]);
        if (object.status === 0) {
          verified = true;
          verifiedObjects.add(oid);
          break;
        }
      }

      if (!verified) {
        reasons.push(
          `live remotes advertised ${proof.label}, but its object graph could not be fetched`,
        );
      }
    }
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }

  return reasons;
}

function remoteRecoveryReasons(
  dir: string,
  remoteUrlBaseDir: string,
): string[] {
  const remotesResult = git(dir, ["remote"]);
  if (remotesResult.status !== 0) return ["remote refs could not be verified"];
  const remotes = remotesResult.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (remotes.length === 0) return ["no remote can recover the checkout"];

  const remoteRefs = new Map<string, Map<string, Set<string>>>();
  const remoteObjects = new Map<string, RemoteObjectCandidate[]>();
  for (const remote of remotes) {
    const storageReasons = remoteStorageReasons(dir, remote, remoteUrlBaseDir);
    if (storageReasons.length > 0) return storageReasons;
    const url = git(dir, ["remote", "get-url", remote]);
    if (url.status !== 0 || url.stdout.trim().length === 0) {
      return [`remote '${remote}' could not be queried`];
    }
    const configuredUrl = url.stdout.trim();
    const localPath = localRemotePath(remoteUrlBaseDir, configuredUrl);
    if (localPath === null) {
      return [`remote '${remote}' local storage location could not be verified`];
    }
    const result = git(dir, ["ls-remote", localPath ?? configuredUrl]);
    if (result.status !== 0) return [`remote '${remote}' could not be queried`];
    const refs = new Map<string, Set<string>>();
    for (const row of result.stdout.split("\n")) {
      const match = row.match(/^([0-9a-fA-F]+)\s+(.+)$/);
      if (!match) continue;
      const oid = match[1].toLowerCase();
      const ref = match[2];
      const objects = refs.get(ref) ?? new Set<string>();
      objects.add(oid);
      refs.set(ref, objects);
      const candidates = remoteObjects.get(oid) ?? [];
      candidates.push({ remote, ref });
      remoteObjects.set(oid, candidates);
    }
    remoteRefs.set(remote, refs);
  }

  const refsResult = git(dir, [
    "for-each-ref",
    "--format=%(refname)%09%(objectname)",
  ]);
  if (refsResult.status !== 0) return ["local refs could not be verified"];

  const unmatchedRefs: string[] = [];
  const localRoots: string[] = [];
  const proofs: RemoteObjectProof[] = [];
  for (const row of refsResult.stdout.split("\n")) {
    if (!row) continue;
    const [ref, oid] = row.split("\t");
    if (!ref || !oid || ref === "refs/stash") {
      continue;
    }

    if (ref.startsWith("refs/remotes/")) {
      const remote = [...remotes]
        .sort((a, b) => b.length - a.length)
        .find((name) => ref.startsWith(`refs/remotes/${name}/`));
      const branch = remote
        ? ref.slice(`refs/remotes/${remote}/`.length)
        : "";
      if (!remote || branch.length === 0 || branch === "HEAD") continue;

      const sourceRef = `refs/heads/${branch}`;
      if (remoteRefs.get(remote)?.has(sourceRef)) {
        proofs.push({
          label: ref,
          oid,
          candidates: [{ remote, ref: sourceRef }],
        });
      } else {
        unmatchedRefs.push(ref);
      }
      continue;
    }

    localRoots.push(oid);
    const candidates = remotes
      .filter((remote) => remoteRefs.get(remote)?.has(ref))
      .map((remote) => ({ remote, ref }));
    if (candidates.length === 0) {
      unmatchedRefs.push(ref);
    } else {
      proofs.push({ label: ref, oid, candidates });
    }
  }

  const head = git(dir, ["rev-parse", "HEAD"]);
  const headOid = head.stdout.trim();
  const headCandidates = remoteObjects.get(headOid.toLowerCase()) ?? [];
  if (head.status !== 0 || headCandidates.length === 0) {
    unmatchedRefs.push("HEAD");
  } else {
    proofs.push({ label: "HEAD", oid: headOid, candidates: headCandidates });
  }

  const reasons: string[] = [];
  if (unmatchedRefs.length > 0) {
    reasons.push(
      `unpushed commits or local refs absent from live remotes (${unique(unmatchedRefs).join(", ")})`,
    );
  }
  if (head.status === 0) localRoots.push(headOid);
  const reflogOnly = git(dir, [
    "rev-list",
    "--reflog",
    "--not",
    ...unique(localRoots),
  ]);
  if (reflogOnly.status !== 0) {
    reasons.push("reflog-only commits could not be verified");
  } else if (reflogOnly.stdout.trim().length > 0) {
    reasons.push("reflog-only commits");
  }
  reasons.push(...verifyRemoteObjectProofs(dir, proofs, remoteUrlBaseDir));
  return reasons;
}

function localObjectSafetyReasons(dir: string): string[] {
  const result = git(dir, [
    "fsck",
    "--full",
    "--unreachable",
    "--no-reflogs",
    "--no-progress",
  ]);
  if (result.status !== 0) return ["local Git object reachability could not be verified"];
  if (/^(?:dangling|unreachable) /m.test(`${result.stdout}\n${result.stderr}`)) {
    return ["unreachable local Git objects"];
  }
  return [];
}

function repositoryShapeReasons(dir: string): string[] {
  const reasons: string[] = [];
  try {
    if (lstatSync(dir).isSymbolicLink()) reasons.push("symbolic-link checkout");
    if (!lstatSync(join(dir, ".git")).isDirectory()) {
      reasons.push("linked worktree or submodule checkout");
    }
  } catch {
    reasons.push("checkout shape could not be verified");
  }

  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  try {
    if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(dir)) {
      reasons.push("checkout root could not be verified");
    }
  } catch {
    reasons.push("checkout root could not be verified");
  }

  const worktrees = git(dir, ["worktree", "list", "--porcelain"]);
  if (worktrees.status !== 0) {
    reasons.push("linked worktrees could not be verified");
  } else {
    const paths = worktrees.stdout
      .split("\n")
      .filter((row) => row.startsWith("worktree "))
      .map((row) => row.slice("worktree ".length));
    let onlyThisCheckout = paths.length === 1;
    if (onlyThisCheckout) {
      try {
        onlyThisCheckout = realpathSync(paths[0]) === realpathSync(dir);
      } catch {
        onlyThisCheckout = false;
      }
    }
    if (!onlyThisCheckout) reasons.push("secondary linked worktrees");
  }

  const tracked = git(dir, ["ls-files", "--stage"]);
  if (tracked.status !== 0) {
    reasons.push("submodule state could not be verified");
  } else if (tracked.stdout.split("\n").some((row) => row.startsWith("160000 "))) {
    reasons.push("submodule repositories");
  }
  const commonDir = gitCommonDir(dir);
  if (commonDir === null) {
    reasons.push("local Git object stores could not be verified");
  } else if (directoryHasContent(join(commonDir, "modules"))) {
    reasons.push("submodule repositories");
  }
  return reasons;
}

function lfsSafetyReasons(dir: string): string[] {
  const commonDir = gitCommonDir(dir);
  if (commonDir === null) return ["Git LFS object storage could not be verified"];
  if (directoryHasContent(join(commonDir, "lfs", "objects"))) {
    return ["local Git LFS objects"];
  }

  const files = git(dir, ["ls-files", "-z"]);
  if (files.status !== 0) return ["Git LFS attributes could not be verified"];
  if (files.stdout.length === 0) return [];
  const attributes = git(dir, ["check-attr", "-z", "--stdin", "filter"], files.stdout);
  if (attributes.status !== 0) return ["Git LFS attributes could not be verified"];
  const fields = attributes.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 1] === "filter" && fields[i + 2] === "lfs") {
      return ["Git LFS-managed files"];
    }
  }
  return [];
}

function orphanLocalSafetyReasons(dir: string): string[] {
  return unique([
    ...worktreeSafetyReasons(dir),
    ...repositoryShapeReasons(dir),
    ...lfsSafetyReasons(dir),
    ...localObjectSafetyReasons(dir),
  ]);
}

function orphanSafetyReasons(
  dir: string,
  remoteUrlBaseDir = dir,
): string[] {
  return unique([
    ...orphanLocalSafetyReasons(dir),
    ...remoteRecoveryReasons(dir, remoteUrlBaseDir),
  ]);
}

function renderGitignore(
  existing: string,
  manifest: WorkspaceManifest,
): string {
  const entries = workspaceGitignoreEntries(manifest);
  const block = [GATE_BEGIN, ...entries, GATE_END].join("\n");
  const begin = existing.indexOf(GATE_BEGIN);
  const end = existing.indexOf(GATE_END);
  if (begin !== -1 && end !== -1 && end > begin) {
    return `${existing.slice(0, begin)}${block}${existing.slice(end + GATE_END.length)}`;
  }
  const prefix =
    existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  const separator = existing.length === 0 ? "" : "\n";
  return `${prefix}${separator}${GITIGNORE_HEADER.join("\n")}\n${block}\n`;
}

// In a multi-root window VS Code reads window-scoped settings, such as its
// agent request cap, from the workspace file rather than a folder's
// .vscode/settings.json, so a Copilot project's generated file carries the
// cap too (#1411). It is added once: only to a file with no settings yet (a
// new file, or one written before this release). A settings object already
// in the file is the team's and is kept as it is, so a key the team removes
// stays removed.
export const WORKSPACE_REQUEST_CAP_KEY = "chat.agent.maxRequests";

function copilotProject(root: string): boolean {
  try {
    return discoverProjectHarnesses(root).some((harness) => harness.distribution === "copilot");
  } catch {
    return false;
  }
}

function renderCodeWorkspace(manifest: WorkspaceManifest, existing: string | null, copilot: boolean): string {
  const folders = [
    { path: "." },
    ...manifest.repos
      .filter((repo) => repo.path === undefined || !/^\.[\\/]*$/.test(repo.path))
      .map((repo) => ({ path: displayRepoPath(repo.path ?? repo.name) })),
  ];
  const kept = existing === null ? undefined : jsoncSettingValue(existing, "settings");
  const settings = kept ?? (copilot ? { [WORKSPACE_REQUEST_CAP_KEY]: 200 } : undefined);
  return `${JSON.stringify(settings === undefined ? { folders } : { folders, settings }, null, 2)}\n`;
}

function validateOutputPath(path: string): void {
  try {
    if (!lstatSync(path).isFile()) {
      throw new SyncFailure(`${path} exists but is not a regular file`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function snapshotOutput(path: string): FileSnapshot {
  validateOutputPath(path);
  if (!pathEntryExists(path)) return { exists: false, content: "" };
  return { exists: true, content: readFileSync(path, "utf-8") };
}

function assertOutputUnchanged(path: string, snapshot: FileSnapshot): void {
  validateOutputPath(path);
  const exists = pathEntryExists(path);
  if (
    exists !== snapshot.exists ||
    (exists && readFileSync(path, "utf-8") !== snapshot.content)
  ) {
    throw new SyncFailure(
      `${path} changed while workspace-sync was staging; no generated files were replaced`,
    );
  }
}

// `raw` null: there was no repos.json, and there must still be none.
function assertManifestUnchanged(path: string, raw: string | null): void {
  if (raw === null) {
    if (pathEntryExists(path)) {
      throw new SyncFailure(`${path} appeared while workspace-sync was staging; the stale plan was not applied`);
    }
    return;
  }
  let current: string;
  try {
    current = readFileSync(path, "utf-8");
  } catch {
    throw new SyncFailure(
      `${path} changed while workspace-sync was staging; the stale plan was not applied`,
    );
  }
  if (current !== raw) {
    throw new SyncFailure(
      `${path} changed while workspace-sync was staging; the stale plan was not applied`,
    );
  }
}

// Every token up to `--` is read, in order, before anything else is: a help
// request prints the usage and any other token this command does not take, a
// flag or a word, is refused, so `--help`, a guessed flag or a word such as
// `status` never runs a sync. This command takes no words of the person's, so
// asksForHelp may read each token, not only the first. The launcher's own
// flags, which the dispatcher hands on after the command's, are taken and left
// alone, all but --offline: the launcher refuses it for this command before
// the tool runs, so a direct run with it is refused here too. An empty
// argument, which a script hands on for an empty quoted variable, holds no
// word and is left alone. A refused token is named up to its `=`, so a value
// typed or pasted after it is never printed back, and with any address's
// userinfo hidden; a word is quoted as typed.
function parseFlags(argv: string[]): {
  force: boolean;
  writeManifest: boolean;
  projectDir?: string;
  help: boolean;
  refused?: string;
} {
  let force = false;
  let writeManifest = false;
  let help = false;
  let projectDir: string | undefined;
  let refused: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (asksForHelp([arg])) {
      help = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--write-manifest") {
      writeManifest = true;
    } else if (arg === "--project-dir") {
      projectDir = argv[++i];
    } else if (arg.startsWith("--project-dir=")) {
      projectDir = arg.slice("--project-dir=".length);
    } else if (arg !== "" && (arg === "--offline" || !LAUNCHER_GLOBAL_FLAGS.has(arg))) {
      const masked = maskUserinfo(arg);
      const equals = masked.indexOf("=");
      const name = equals < 0 ? masked : masked.slice(0, equals + 1);
      refused ??= arg.startsWith("-") ? name : `"${name}"`;
    }
  }
  return { force, writeManifest, projectDir, help, refused };
}

function isEmptyDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

// The form after the command is the route's first, the sync itself, as
// `aidlc system --help` prints it; its second form is AI-DLC's own step
// (--write-manifest).
function syncUsage(): string {
  const route = ["system", "workspace-sync"];
  return `usage: ${[aidlcInvocation(), ...route, ...(routePolicyFor(route)?.all?.slice(0, 1) ?? [])].join(" ")}`;
}

function preflight(
  root: string,
  manifest: WorkspaceManifest,
  force: boolean,
): ReconcilePlan | null {
  const resolved = readWorkspaceRepos(root).entries;
  const manifestNames = new Set(manifest.repos.map((repo) => repo.name));
  const declaredDirs = new Set(manifest.repos.map((repo) => resolve(repoDir(root, repo.name))));
  const toClone: WorkspaceRepoEntry[] = [];
  const toKeep: WorkspaceRepoEntry[] = [];
  const toRemove: string[] = [];
  const broken: string[] = [];
  const unsafe: string[] = [];
  const needForce: string[] = [];
  const branchWarnings: string[] = [];
  const notCloned: string[] = [];

  for (const declared of manifest.repos) {
    // The person's own path, url and branch (repos.local.json) win for their disk.
    const repo = resolved.get(declared.name) ?? declared;
    const dir = repoDir(root, repo.name);
    // Said before its url is asked about, and the rest of the list syncs.
    if (leftAsItIs(root, repo.name)) {
      // The sync runs in a terminal, where nobody hears "tell me": the way that needs no one comes after it.
      notCloned.push(
        repoNotThereLine(root, repo.name) +
          (placeOfAnotherComputer(root, repo.name) ? ` Or give its path on this computer in ${REPOS_LOCAL_PLACE}.` : ""),
      );
      continue;
    }
    if (!repoIsWorkspace(root, repo.name) && (!pathEntryExists(dir) || isEmptyDirectory(dir))) {
      if (cloneUrl(repo) === null) {
        notCloned.push(
          `${repoNotThereLine(root, repo.name)} repos.json gives it no "url" to clone it from: ` +
            `add its "url" in repos.json, or in ${REPOS_LOCAL_PLACE} for your own copy.`,
        );
        continue;
      }
      toClone.push(repo);
      continue;
    }
    let isSymlink = false;
    try {
      isSymlink = lstatSync(dir).isSymbolicLink();
    } catch {
      // The following .git check reports the unstable path as broken.
    }
    if (isSymlink || !existsSync(join(dir, ".git"))) {
      broken.push(
        `${repo.name} exists at ${displayRepoPath(dir)} but is not a git checkout there. ` +
          `Remove or fix ${dir}, then re-run.`,
      );
      continue;
    }
    toKeep.push(repo);
    const branch = currentBranch(dir);
    if (branch !== "(unknown)") {
      const expected = repo.branch ?? detectDefaultBranch(dir);
      if (expected && branch !== expected) {
        const source = repo.branch ? "repos.json" : "origin default";
        branchWarnings.push(
          `${repo.name} is on '${branch}' but ${source} is '${expected}'`,
        );
      }
    }
  }

  for (const name of discoverSiblingRepos(root)) {
    if (manifestNames.has(name)) continue;
    const dir = join(root, name);
    // A checkout repos.json declares under another name, by its path, is not an orphan.
    if (declaredDirs.has(resolve(dir))) continue;
    const reasons = orphanSafetyReasons(dir);
    if (reasons.length > 0) {
      unsafe.push(
        `${name} is an orphan (not in repos.json) with ${reasons.join(", ")}. ` +
          `Preserve or remove ${dir} manually.`,
      );
    } else if (force) {
      toRemove.push(name);
    } else {
      needForce.push(
        `${name} is a recoverable orphan (not in repos.json) - re-run with --force to remove.`,
      );
    }
  }

  if (broken.length + unsafe.length + needForce.length > 0) {
    console.error(red("\n✗ workspace-sync blocked - no changes made:\n"));
    for (const message of broken) console.error(red(`  [broken]     ${message}`));
    for (const message of unsafe) console.error(red(`  [unsafe]     ${message}`));
    for (const message of needForce) {
      console.error(red(`  [need-force] ${message}`));
    }
    if (branchWarnings.length > 0) {
      console.error("\n  Branch warnings (advisory):");
      for (const warning of branchWarnings) {
        console.error(yellow(`  ⚠ ${warning}`));
      }
    }
    return null;
  }
  return { toClone, toKeep, toRemove, branchWarnings, notCloned };
}

// A repo the shared list puts at a place where AI-DLC makes no clone, with no
// checkout there: the sync says it and leaves it as it is. A checkout already
// there is used.
function leftAsItIs(root: string, name: string): boolean {
  return !repoIsWorkspace(root, name) && noCloneAtSharedPlace(root, name) && !existsSync(join(repoDir(root, name), ".git"));
}

// The list the managed .gitignore block and aidlc.code-workspace are written
// from, by the sync and by add-repo alike: repos.json less each repo left as it
// is where something that is no checkout already holds its place, so the block
// never hides what is in that folder. A place with nothing there keeps its
// entry, as a repo with no url does, and so does one this computer cannot look
// at (a parent that is a file, or a folder it may not enter): the block stays
// the reading of repos.json except where it would hide a folder.
export function generatedList(root: string, manifest: WorkspaceManifest): WorkspaceManifest {
  const held = (dir: string): boolean => {
    try {
      return pathEntryExists(dir) && !isEmptyDirectory(dir);
    } catch {
      return false;
    }
  };
  return { ...manifest, repos: manifest.repos.filter((repo) => !(leftAsItIs(root, repo.name) && held(repoDir(root, repo.name)))) };
}

// Windows refuses to rename a folder while another program has a file in it
// open (a virus scan of a fresh clone is the usual one), so a move waits a few
// seconds for it to let go; never over something already at the target.
const WINDOWS_MOVE_RETRY_MS = 3_000;
const WINDOWS_MOVE_RETRY_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export function renameRetryingOnWindows(from: string, to: string): void {
  if (process.platform !== "win32") {
    renameSync(from, to);
    return;
  }
  const deadline = Date.now() + WINDOWS_MOVE_RETRY_MS;
  for (;;) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!WINDOWS_MOVE_RETRY_CODES.has(code) || pathEntryExists(to) || Date.now() >= deadline) throw err;
      Bun.sleepSync(50);
    }
  }
}

function move(from: string, to: string, moves: Move[]): void {
  try {
    renameRetryingOnWindows(from, to);
  } catch (err) {
    // A folder another sync put there meanwhile is kept (ENOTEMPTY, or EPERM
    // or EEXIST on Windows), and this sync rolls back.
    if (pathEntryExists(to)) {
      throw new SyncFailure(`${basename(to)} appeared while sync was staging; no changes were applied`);
    }
    throw err;
  }
  moves.push({ from, to });
}

function rollbackMoves(moves: Move[]): string[] {
  const failures: string[] = [];
  for (const operation of [...moves].reverse()) {
    if (!pathEntryExists(operation.to)) {
      failures.push(`${operation.to} is missing; cannot restore ${operation.from}`);
      continue;
    }
    if (pathEntryExists(operation.from)) {
      failures.push(`${operation.from} is occupied; recovery data remains at ${operation.to}`);
      continue;
    }
    try {
      renameRetryingOnWindows(operation.to, operation.from);
    } catch (err) {
      failures.push(
        `${operation.to} -> ${operation.from}: ${(err as Error).message}`,
      );
    }
  }
  return failures;
}

function installStagedFile(from: string, to: string, moves: Move[]): void {
  try {
    installWithoutReplacing(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new SyncFailure(`${to} changed while workspace-sync was staging; no generated files were replaced`);
  }
  moves.push({ from, to });
}

// git's own reason, without its "Cloning into <staging folder>" progress line.
export class CloneFailure extends SyncFailure {
  constructor(message: string, readonly reason: string) {
    super(message);
  }
}

// Each clone into its staging folder, said with the folder it is installed in.
function cloneIntoStage(
  root: string,
  staged: StagedClones,
  repos: WorkspaceRepoEntry[],
  log: (line: string) => void,
): void {
  for (const repo of repos) {
    const destination = staged.stagePaths.get(repo.name) ?? "";
    const url = cloneUrl(repo) ?? "";
    log(
      `  cloning ${repo.name} from ${maskUserinfo(url)}` +
        (repo.branch ? ` (branch ${repo.branch})` : "") +
        ` into ${displayRepoPath(cloneDestination(root, staged, repo.name))} ...`,
    );
    const args = ["clone"];
    if (repo.branch) args.push("--branch", repo.branch);
    args.push("--", url, destination);
    const result = git(root, args, undefined, withoutExtTransport(process.env));
    if (result.status !== 0) {
      const reason = maskUserinfo(
        result.stderr.split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("Cloning into ")).join(" ").trim(),
      ) || "check the clone URL and credentials";
      throw new CloneFailure(
        `git clone failed for ${repo.name} (exit ${result.status}): ` +
          (maskUserinfo(result.stderr.trim()) || "check the clone URL and credentials"),
        reason,
      );
    }
    if (repo.branch && currentBranch(destination) !== repo.branch) {
      throw new SyncFailure(
        `staged clone ${repo.name} did not check out declared branch '${repo.branch}'`,
      );
    }
  }
}

interface OutputSnapshots {
  gitignore: FileSnapshot;
  codeWorkspace: FileSnapshot;
}

function snapshotOutputs(root: string): OutputSnapshots {
  return {
    gitignore: snapshotOutput(join(root, ".gitignore")),
    codeWorkspace: snapshotOutput(join(root, CODE_WORKSPACE_NAME)),
  };
}

// Where each clone waits for its install, and the staging folders made beside
// a checkout repos.json puts outside the workspace. `targets` holds a folder a
// caller named for a clone (add-repo's --path, which repos.json lists only once
// the install writes it); any other clone goes where repoDir puts it.
interface StagedClones {
  transactionDir: string;
  stagePaths: Map<string, string>;
  outsideStages: OutsideStage[];
  targets: Map<string, string>;
}

// A staging folder beside a checkout outside the workspace, and the repo it
// was made to clone.
export interface OutsideStage {
  dir: string;
  repo: string;
}

const OUTSIDE_STAGE_PREFIX = ".aidlc-workspace-sync-clone-";
// mkdtemp's own six characters after the prefix.
const OUTSIDE_STAGE_SUFFIX_LENGTH = 6;

// A staging folder outside the workspace that is still there after a run,
// said once, after the run's own result or failure line. AI-DLC removes only a
// folder it just made; one it could not remove, or an earlier run left, is the
// person's to delete.
const stagingLeft = new Set<string>();
// Whether a folder this run made is among them (not only an earlier run's): a
// refusal then never says nothing was changed.
let stagingLeftThisRun = false;

export function stagingLeftByThisRun(): boolean {
  return stagingLeftThisRun;
}

export function stagingLeftLine(dir: string, repo: string): string {
  return `AI-DLC could not remove the temporary folder ${dir} it made to clone ${repo}; nothing in it is needed, so you can delete it.`;
}

export function takeStagingLeftLines(): string[] {
  const lines = [...stagingLeft];
  stagingLeft.clear();
  stagingLeftThisRun = false;
  return lines;
}

export function removeOutsideStages(
  stages: readonly OutsideStage[],
  remove: (dir: string) => void = (dir) => rmSync(dir, { recursive: true, force: true }),
): void {
  for (const stage of stages) {
    try {
      remove(stage.dir);
    } catch {
      stagingLeft.add(stagingLeftLine(stage.dir, stage.repo));
      stagingLeftThisRun = true;
    }
  }
}

// The one read for a folder an earlier run left beside this checkout (a run
// stopped mid-clone runs no code to say it): the parent folder's own names. A
// folder the person cannot list says nothing and still takes the clone.
function noteEarlierStages(parent: string, repo: string): void {
  const prefix = `${OUTSIDE_STAGE_PREFIX}${repo}-`;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(prefix) && name.length === prefix.length + OUTSIDE_STAGE_SUFFIX_LENGTH) {
      stagingLeft.add(stagingLeftLine(join(parent, name), repo));
    }
  }
}

function cloneDestination(root: string, staged: StagedClones, name: string): string {
  return staged.targets.get(name) ?? repoDir(root, name);
}

// The slow part: a transaction folder under the root holding each clone, so
// every later move is a rename on one filesystem. A clone is staged on the
// volume its checkout goes to: inside the transaction for a repo in the
// workspace, in a staging folder beside the destination for one repos.json
// puts elsewhere. It takes no lock of its own.
function stagePlan(
  root: string,
  repos: WorkspaceRepoEntry[],
  log: (line: string) => void,
  targets: ReadonlyMap<string, string> = new Map(),
): StagedClones {
  const transactionDir = mkdtempSync(join(root, ".aidlc-workspace-sync-txn-"));
  const staged: StagedClones = { transactionDir, stagePaths: new Map(), outsideStages: [], targets: new Map(targets) };
  try {
    for (const dir of ["clones", "generated", "backups", "orphans"]) {
      mkdirSync(join(transactionDir, dir));
    }
    for (const repo of repos) {
      const destination = cloneDestination(root, staged, repo.name);
      const rel = relative(root, destination);
      if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
        staged.stagePaths.set(repo.name, join(transactionDir, "clones", repo.name));
      } else {
        mkdirSync(dirname(destination), { recursive: true });
        noteEarlierStages(dirname(destination), repo.name);
        const stage = mkdtempSync(join(dirname(destination), `${OUTSIDE_STAGE_PREFIX}${repo.name}-`));
        staged.outsideStages.push({ dir: stage, repo: repo.name });
        staged.stagePaths.set(repo.name, join(stage, repo.name));
      }
    }
    cloneIntoStage(root, staged, repos, log);
    return staged;
  } catch (err) {
    removeTransaction(staged);
    throw err;
  }
}

function removeTransaction(staged: StagedClones): void {
  removeOutsideStages(staged.outsideStages);
  try {
    rmSync(staged.transactionDir, { recursive: true, force: true });
  } catch {
    // Left under a name the managed .gitignore block ignores.
  }
}

function applyPlan(
  root: string,
  manifest: WorkspaceManifest,
  manifestPath: string,
  manifestRaw: string,
  plan: ReconcilePlan,
): void {
  const before = snapshotOutputs(root);
  const staged = stagePlan(root, plan.toClone, console.log);
  const { recoveryDir, retainedRecovery, listed } = commitPlan(
    root,
    manifest,
    { path: manifestPath, raw: manifestRaw, next: null },
    plan,
    staged,
    before,
    (line) => console.error(yellow(line)),
  );
  reportApplied(root, listed, plan, staged, recoveryDir, retainedRecovery);
}

// Everything after the clones: the checks that nothing moved while they ran,
// the renames into place, repos.json when `manifestFile.next` is set, the
// generated files, and the rollback of all of it on any error. `listed` is
// the list the generated files were written from.
function commitPlan(
  root: string,
  manifest: WorkspaceManifest,
  manifestFile: { path: string; raw: string | null; next: string | null },
  plan: ReconcilePlan,
  staged: StagedClones,
  before: OutputSnapshots,
  warn: (line: string) => void,
): { recoveryDir: string; retainedRecovery: boolean; listed: WorkspaceManifest } {
  const { transactionDir, stagePaths, outsideStages } = staged;
  const manifestPath = manifestFile.path;
  const manifestRaw = manifestFile.raw;
  const liveGitignore = join(root, ".gitignore");
  const liveCodeWorkspace = join(root, CODE_WORKSPACE_NAME);
  const gitignoreBefore = before.gitignore;
  const codeWorkspaceBefore = before.codeWorkspace;
  const listed = generatedList(root, manifest);
  const gitignore = renderGitignore(gitignoreBefore.content, listed);
  const codeWorkspace = renderCodeWorkspace(
    listed,
    codeWorkspaceBefore.exists ? codeWorkspaceBefore.content : null,
    copilotProject(root),
  );
  const clonesDir = join(transactionDir, "clones");
  const generatedDir = join(transactionDir, "generated");
  const backupsDir = join(transactionDir, "backups");
  const orphansDir = join(transactionDir, "orphans");

  const stagedGitignore = join(generatedDir, "gitignore");
  const stagedCodeWorkspace = join(generatedDir, CODE_WORKSPACE_NAME);
  const stagedManifest = join(generatedDir, "repos.json");
  // Empty folders a clone goes into: removed just before the install, put back
  // on a rollback.
  const emptiedTargets: string[] = [];
  const moves: Move[] = [];
  const recoveryDir = join(
    root,
    basename(transactionDir).replace(
      ".aidlc-workspace-sync-txn-",
      ".aidlc-workspace-sync-recovery-",
    ),
  );
  let retainedRecovery = false;
  let recoveryDirCreated = false;
  let committed = false;
  let cleanupTransaction = true;
  try {
    writeFileSync(stagedGitignore, gitignore, "utf-8");
    writeFileSync(stagedCodeWorkspace, codeWorkspace, "utf-8");
    if (manifestFile.next !== null) writeFileSync(stagedManifest, manifestFile.next, "utf-8");

    for (const repo of plan.toClone) {
      const destination = cloneDestination(root, staged, repo.name);
      if (pathEntryExists(destination) && !isEmptyDirectory(destination)) {
        throw new SyncFailure(
          `${repo.name} appeared while sync was staging; no changes were applied`,
        );
      }
    }
    assertManifestUnchanged(manifestPath, manifestRaw);
    assertOutputUnchanged(liveGitignore, gitignoreBefore);
    assertOutputUnchanged(liveCodeWorkspace, codeWorkspaceBefore);

    // Slow clones happen before this second proof. Move each orphan immediately
    // after remote revalidation, then repeat the full local + remote proof from
    // quarantine. Relative remote URLs still resolve from the original checkout
    // path. Path-based writers cannot modify the moved tree; writers holding an
    // open directory handle are caught by the quarantined-tree proof.
    for (const name of plan.toRemove) {
      const source = join(root, name);
      const reasons = orphanSafetyReasons(source);
      if (reasons.length > 0) {
        throw new SyncFailure(
          `${name} changed after preflight (${reasons.join(", ")}); no changes were applied`,
        );
      }
      const quarantined = join(orphansDir, name);
      move(source, quarantined, moves);
      const quarantinedReasons = orphanSafetyReasons(quarantined, source);
      if (pathEntryExists(source)) {
        quarantinedReasons.push("checkout path reappeared during quarantine");
      }
      if (quarantinedReasons.length > 0) {
        throw new SyncFailure(
          `${name} changed during quarantine (${unique(quarantinedReasons).join(", ")}); no changes were applied`,
        );
      }
    }

    assertManifestUnchanged(manifestPath, manifestRaw);
    assertOutputUnchanged(liveGitignore, gitignoreBefore);
    assertOutputUnchanged(liveCodeWorkspace, codeWorkspaceBefore);
    const replaceGitignore =
      !gitignoreBefore.exists || gitignoreBefore.content !== gitignore;
    const replaceCodeWorkspace =
      !codeWorkspaceBefore.exists || codeWorkspaceBefore.content !== codeWorkspace;
    if (replaceGitignore && gitignoreBefore.exists) {
      move(liveGitignore, join(backupsDir, "gitignore"), moves);
      if (readFileSync(join(backupsDir, "gitignore"), "utf-8") !== gitignoreBefore.content) {
        throw new SyncFailure(
          `${liveGitignore} changed while workspace-sync was staging; no generated files were replaced`,
        );
      }
    }
    if (replaceCodeWorkspace && codeWorkspaceBefore.exists) {
      move(liveCodeWorkspace, join(backupsDir, CODE_WORKSPACE_NAME), moves);
      if (
        readFileSync(join(backupsDir, CODE_WORKSPACE_NAME), "utf-8") !==
        codeWorkspaceBefore.content
      ) {
        throw new SyncFailure(
          `${liveCodeWorkspace} changed while workspace-sync was staging; no generated files were replaced`,
        );
      }
    }
    if (manifestFile.next !== null && manifestRaw !== null) {
      move(manifestPath, join(backupsDir, "repos.json"), moves);
      if (readFileSync(join(backupsDir, "repos.json"), "utf-8") !== manifestRaw) {
        throw new SyncFailure(
          `${manifestPath} changed while workspace-sync was staging; the stale plan was not applied`,
        );
      }
    }
    for (const repo of plan.toClone) {
      const destination = cloneDestination(root, staged, repo.name);
      if (isEmptyDirectory(destination)) {
        rmdirSync(destination);
        emptiedTargets.push(destination);
      } else {
        mkdirSync(dirname(destination), { recursive: true });
      }
      move(stagePaths.get(repo.name) ?? join(clonesDir, repo.name), destination, moves);
    }
    if (manifestFile.next !== null) {
      installStagedFile(stagedManifest, manifestPath, moves);
    }
    if (replaceGitignore) {
      installStagedFile(stagedGitignore, liveGitignore, moves);
    }
    if (replaceCodeWorkspace) {
      installStagedFile(stagedCodeWorkspace, liveCodeWorkspace, moves);
    }

    if (
      plan.toRemove.length > 0 ||
      directoryHasContent(backupsDir)
    ) {
      mkdirSync(recoveryDir);
      recoveryDirCreated = true;
      for (const name of plan.toRemove) {
        move(join(orphansDir, name), join(recoveryDir, name), moves);
      }
      if (directoryHasContent(backupsDir)) {
        move(
          backupsDir,
          join(recoveryDir, "generated-file-backups"),
          moves,
        );
      }
      retainedRecovery = true;
    }
    committed = true;
  } catch (err) {
    const rollbackFailures = rollbackMoves(moves);
    for (const target of emptiedTargets) {
      if (!pathEntryExists(target)) mkdirSync(target);
    }
    if (rollbackFailures.length > 0) {
      cleanupTransaction = false;
      throw new SyncFailure(
        `${(err as Error).message}. Rollback was incomplete; recovery data remains at ` +
          `${transactionDir}: ${rollbackFailures.join("; ")}`,
      );
    }
    if (recoveryDirCreated && pathEntryExists(recoveryDir)) {
      try {
        rmSync(recoveryDir, { recursive: true, force: true });
      } catch {
        cleanupTransaction = false;
      }
    }
    throw err;
  } finally {
    // A staging folder outside holds only this run's clone, never recovery data.
    removeOutsideStages(outsideStages);
    if (cleanupTransaction) {
      try {
        rmSync(transactionDir, { recursive: true, force: true });
      } catch (err) {
        if (committed) {
          warn(
            `  ⚠ committed successfully but could not remove transaction debris at ${transactionDir}: ${(err as Error).message}`,
          );
        }
      }
    }
  }
  return { recoveryDir, retainedRecovery, listed };
}

function reportApplied(
  root: string,
  manifest: WorkspaceManifest,
  plan: ReconcilePlan,
  staged: StagedClones,
  recoveryDir: string,
  retainedRecovery: boolean,
): void {
  for (const repo of plan.toKeep) {
    console.log(`  ${green("✓")} ${repo.name} already on disk - leaving untouched`);
  }
  for (const repo of plan.toClone) {
    console.log(
      `  ${green("✓")} cloned ${repo.name} into ${displayRepoPath(cloneDestination(root, staged, repo.name))}` +
        (repo.branch ? ` on '${repo.branch}'` : ""),
    );
  }
  for (const name of plan.toRemove) {
    console.log(
      `  ${green("✓")} removed ${name} from the active workspace; recovery retained at ` +
        `${join(recoveryDir, name)}`,
    );
  }
  if (retainedRecovery && directoryHasContent(join(recoveryDir, "generated-file-backups"))) {
    console.log(
      `  ${green("✓")} prior generated files retained at ` +
        `${join(recoveryDir, "generated-file-backups")}`,
    );
  }
  console.log(
    `  ${green("✓")} .gitignore managed block → ${workspaceGitignoreEntries(manifest).length - 2} repo dir(s) inside the workspace`,
  );
  console.log(
    `  ${green("✓")} ${CODE_WORKSPACE_NAME} → ${manifest.repos.length} repo root(s)`,
  );
}

// --- One repo joining a piece of work (`intent add-repo`) --------------------
// The reconcile's own clone and install, split at the lock: the clone runs with
// no lock held (it can take minutes, and the workspace lock is the one every
// file write's audit row waits on); the install runs inside the caller's.

export interface StagedWorkspaceRepo {
  clones: StagedClones;
  repo: WorkspaceRepoEntry;
}

/**
 * Clone `repo` from its `url` into a staging folder on the volume its checkout
 * goes to: `target` when the caller names the folder, else where repoDir puts
 * it. Throws CloneFailure.
 */
export function stageWorkspaceRepo(root: string, repo: WorkspaceRepoEntry, target?: string): StagedWorkspaceRepo {
  const targets = new Map(target === undefined ? [] : [[repo.name, target]]);
  return { clones: stagePlan(root, [repo], () => {}, targets), repo };
}

/**
 * Move the staged clone to its name, holding the workspace lock. With a
 * repos.json (`raw`, or a new one in `next`), also write `next` when set and
 * refresh the .gitignore block and aidlc.code-workspace from it, as a reconcile
 * does, all rolled back on any error.
 */
export function installWorkspaceRepo(
  root: string,
  staged: StagedWorkspaceRepo,
  manifest: { raw: string | null; next: string | null },
): void {
  const target = cloneDestination(root, staged.clones, staged.repo.name);
  const text = manifest.next ?? manifest.raw;
  let committing = false;
  // Removed once, so a refusal and its line name what is still there.
  let cleaned = false;
  try {
    if (pathEntryExists(target) && !isEmptyDirectory(target)) {
      removeTransaction(staged.clones);
      cleaned = true;
      throw new SyncFailure(
        `${staged.repo.name} appeared while it was being cloned; ${stagingLeftByThisRun() ? "nothing in the workspace was changed" : "nothing was changed"}`,
      );
    }
    if (text === null) {
      if (isEmptyDirectory(target)) rmdirSync(target);
      else mkdirSync(dirname(target), { recursive: true });
      move(staged.clones.stagePaths.get(staged.repo.name) ?? "", target, []);
      return;
    }
    const parsed = parseWorkspaceManifest(text);
    const before = snapshotOutputs(root);
    committing = true;
    commitPlan(
      root,
      parsed,
      { path: reposManifestPath(root), ...manifest },
      { toClone: [staged.repo], toKeep: [], toRemove: [], branchWarnings: [], notCloned: [] },
      staged.clones,
      before,
      () => {},
    );
  } finally {
    // commitPlan removes its own transaction folder.
    if (!committing && !cleaned) removeTransaction(staged.clones);
  }
}

/**
 * repos.json written as `manifest.next` for a repo already on disk, holding the
 * workspace lock: the same install as a clone's with nothing to clone, so the
 * .gitignore block and aidlc.code-workspace follow it, all rolled back on any
 * error.
 */
export function installWorkspaceManifest(root: string, manifest: { raw: string | null; next: string }): void {
  const parsed = parseWorkspaceManifest(manifest.next);
  const before = snapshotOutputs(root);
  commitPlan(
    root,
    parsed,
    { path: reposManifestPath(root), ...manifest },
    { toClone: [], toKeep: [], toRemove: [], branchWarnings: [], notCloned: [] },
    stagePlan(root, [], () => {}),
    before,
    () => {},
  );
}

export function discardStagedWorkspaceRepo(staged: StagedWorkspaceRepo): void {
  removeTransaction(staged.clones);
}

function reconcile(root: string, force: boolean): number {
  const manifestPath = reposManifestPath(root);
  const { manifest, raw: manifestRaw } = readManifest(manifestPath);
  console.log(
    dim(
      `aidlc workspace-sync: reconciling ${root} against repos.json (${manifest.repos.length} repo(s))` +
        (force ? " [--force]" : ""),
    ),
  );
  const plan = preflight(root, manifest, force);
  if (!plan) return 1;
  applyPlan(root, manifest, manifestPath, manifestRaw, plan);
  const advisories = [...plan.notCloned, ...readWorkspaceRepos(root).ignored, ...plan.branchWarnings];
  const localError = readWorkspaceRepos(root).localError;
  if (localError !== undefined) advisories.unshift(`${localError} Your own paths in it are not used until it reads.`);
  for (const warning of advisories) {
    console.log(yellow(`  ⚠ ${warning}`));
  }
  if (advisories.length === 0) {
    console.log(green("✓ workspace in sync"));
    return 0;
  }
  console.log(
    yellow(
      `⚠ workspace synced, but NOT fully in sync - ${advisories.length} warning(s) above`,
    ),
  );
  return 2;
}

// The address a checkout's origin points to, read and never changed; null when
// it has none. A caller writing it to repos.json leaves its credential out.
export function originUrl(dir: string): string | null {
  const result = git(dir, ["remote", "get-url", "origin"]);
  const url = result.stdout.trim();
  return result.status === 0 && url !== "" ? url : null;
}

// repos.json written from the repos found here: each child repo, or the
// workspace itself (`"path": "."`) when it is the one code repo, with the
// address its own origin points to (read, never changed; any user and token
// left out), blank when it has none. The one add-repo made for the workspace
// folder itself gains the repos found here that the offer named.
function writeManifest(root: string): number {
  const manifestPath = reposManifestPath(root);
  const shown = relative(root, manifestPath).replaceAll("\\", "/");
  const origin = (dir: string): string => withoutCredentials(originUrl(dir) ?? "");
  if (pathEntryExists(manifestPath)) {
    const raw = reposManifestListsOnlyAddedWorkspace(root) ? readReposListFile(manifestPath) : null;
    const manifest = raw === null ? null : parseWorkspaceManifest(raw);
    const found = manifest === null ? [] : discoverSiblingRepos(root)
      .filter((name) => !isProjectSubmodule(root, name) && !manifest.repos.some((repo) => repo.name === name));
    const next = found.reduce<string | null>(
      (text, name) => text === null ? null : workspaceManifestWith(text, { name, url: origin(join(root, name)), path: name }),
      raw,
    );
    if (raw === null || next === null || found.length === 0) {
      console.log(`${shown} is already here; nothing was written.`);
      return 0;
    }
    writeFileSync(manifestPath, next, "utf-8");
    const blank = found.filter((name) => origin(join(root, name)) === "");
    console.log(
      `Added ${found.join(", ")} to ${shown}: each one's folder and the address its origin points to.` +
        (blank.length > 0 ? ` ${blank.join(", ")} has no origin, so its "url" is blank for now.` : ""),
    );
    return 0;
  }
  const children = discoverSiblingRepos(root);
  const repos = children.length > 0
    ? children.map((name) => ({ name, url: origin(join(root, name)), path: name }))
    : existsSync(join(root, ".git"))
    ? [{ name: basename(resolve(root)), url: origin(root), path: "." }]
    : [];
  if (repos.length === 0) {
    console.log("No repos were found here, so repos.json was not written.");
    return 0;
  }
  writeFileSync(manifestPath, `${JSON.stringify({ repos }, null, 2)}\n`, "utf-8");
  const blank = repos.filter((repo) => repo.url === "").map((repo) => repo.name);
  console.log(
    `Wrote ${shown} with ${repos.map((repo) => repo.name).join(", ")}: each one's folder and the address its ` +
      "origin points to." +
      (blank.length > 0 ? ` ${blank.join(", ")} has no origin, so its "url" is blank for now.` : ""),
  );
  return 0;
}

export function main(argv: string[]): void {
  const { force, writeManifest: writeOnly, projectDir, help, refused } = parseFlags(argv);
  if (help) printUsageAndExit(syncUsage());
  if (refused !== undefined) {
    console.error(red(`✗ workspace-sync does not take ${refused}; nothing was changed`));
    console.error(syncUsage());
    process.exit(1);
  }
  const root = resolveProjectDir(projectDir);
  let exitCode = 1;
  try {
    exitCode = withAuditLock(
      root,
      () => writeOnly ? writeManifest(root) : reconcile(root, force),
      undefined,
      undefined,
      50,
      100,
      false,
    );
  } catch (err) {
    console.error(red(`✗ ${(err as Error).message}`));
  }
  for (const line of takeStagingLeftLines()) console.error(yellow(`  ⚠ ${line}`));
  process.exit(exitCode);
}

if (import.meta.main) main(process.argv.slice(2));
