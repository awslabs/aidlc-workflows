// aidlc-separate-project.ts - a folder not set up in a repo below an AI-DLC
// project that does not list the repo (#4410). Doctor names that project and
// offers both ways, since the repo may be one of its repos not listed yet or a
// project of its own: its state is then never read as this folder's.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { projectPathOverlapsMachineRoots } from "./aidlc-install-paths.ts";
import { CONFLICT_START, intentsRegistryPath, listIntents, listSpaces, registryList } from "./aidlc-record-core.ts";
import { enclosingProjectDir } from "./aidlc-runtime-paths.ts";
import { readWorkspaceRepos, repoDir } from "./aidlc-workspace-manifest.ts";

export type SeparateParentProject = { dir: string; intents: number };

function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function sameFolder(left: string, right: string): boolean {
  const canonical = (path: string) => {
    const folder = real(path).replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    return process.platform === "win32" ? folder.toLowerCase() : folder;
  };
  return canonical(left) === canonical(right);
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// The AI-DLC project above `dir` when it does not list `dir`'s repo: `dir` is
// not a project itself and sits in a git repo of its own below that project,
// one the project does not name in repos.json or in an intent's repos, such as
// a repo cloned under the folder of an earlier project. Null while the project
// has no intents (a fresh workspace names none of its repos yet), and for a
// project, a plain folder of one, a repo the workspace names, a linked
// worktree or submodule whose git folder is inside the project (a checkout of
// the project's own repo or of a repo it names), a folder under the project's
// `.aidlc/worktrees/`, a folder in no project, a project that holds AI-DLC's
// own machine folders, and when the project's repo list or intent registry
// cannot be read, since a repo it names may then be missed.
export function separateParentProject(dir: string): SeparateParentProject | null {
  try {
    const parent = enclosingProjectDir(dir);
    if (parent === null || projectPathOverlapsMachineRoots(parent)) return null;
    if (within(join(parent, ".aidlc", "worktrees"), resolve(dir))) return null;
    const repos: string[] = [];
    for (let current = resolve(dir); !sameFolder(current, parent); current = dirname(current)) {
      if (existsSync(join(current, ".git"))) repos.push(current);
      if (dirname(current) === current) return null;
    }
    // The repo right below the project decides; the ones inside it are its own.
    const outermost = repos.at(-1);
    if (outermost === undefined) return null;
    const gitFile = join(outermost, ".git");
    if (statSync(gitFile).isFile()) {
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitFile, "utf-8"))?.[1];
      if (gitdir === undefined || within(real(parent), real(resolve(outermost, gitdir)))) return null;
    }
    const workspaceRepos = readWorkspaceRepos(parent);
    if (workspaceRepos.error !== undefined || workspaceRepos.localError !== undefined) return null;
    const named = new Set(workspaceRepos.entries.keys());
    let intents = 0;
    for (const space of listSpaces(parent)) {
      const registry = intentsRegistryPath(parent, space.name);
      if (existsSync(registry)) {
        const text = readFileSync(registry, "utf-8");
        if (registryList(text) === null && !CONFLICT_START.test(text)) return null;
      }
      for (const intent of listIntents(parent, space.name)) {
        intents++;
        for (const name of intent.repos ?? []) named.add(name);
      }
    }
    if (intents === 0) return null;
    for (const name of named) {
      const checkout = repoDir(parent, name);
      if (repos.some((repo) => sameFolder(repo, checkout))) return null;
    }
    return { dir: parent, intents };
  } catch {
    return null;
  }
}

// The line doctor says for a project above that does not list this repo. The
// repo may be one of its repos not listed yet or a project of its own, so it
// offers both ways.
export function separateParentProjectLine(parent: SeparateParentProject, invoke: string): string {
  const folder = resolve(parent.dir).replace(/\p{Cc}/gu, "?");
  return "This folder is not set up for AI-DLC. " +
    `The AI-DLC project at ${folder} (${parent.intents} intent${parent.intents === 1 ? "" : "s"}) ` +
    "is above it and does not list this repo. " +
    `If this repo is part of that project, work from ${folder}; ` +
    `if it is a project of its own, run \`${invoke} config\` here.`;
}
