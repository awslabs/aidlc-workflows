// aidlc-nuget-packages.ts - whether a packages/ folder the source walk meets is
// NuGet's restore folder, which the walk leaves out like Composer's vendor/
// (#4466). A packages.config beside it, or a .nuget/ folder holding it, marks it
// outright. A solution does not: JS monorepos keep their workspaces under
// packages/ beside a root App.sln, and some .NET repos keep projects there. So
// beside a solution, packages/ counts only in the shape packages.config restore
// writes, packages/<Id>.<Version>/<Id>.<Version>.nupkg. This module imports
// nothing from aidlc-lib.ts, so aidlc-lib.ts can read it without an import cycle.

import { readdirSync } from "node:fs";
import { basename, join } from "node:path";

const PACKAGES_CONFIG_RE = /^packages\.config$/i;
const SOLUTION_RE = /\.slnx?$/i;
const NUPKG_RE = /\.nupkg$/i;
const NUGET_FOLDER_RE = /^\.nuget$/i;

/** True when packages/ in `dir`, a folder whose entries are `names`, is NuGet's. */
export function nugetOwnsPackages(names: readonly string[], dir: string): boolean {
  if (NUGET_FOLDER_RE.test(basename(dir)) || names.some((name) => PACKAGES_CONFIG_RE.test(name))) return true;
  return names.some((name) => SOLUTION_RE.test(name)) && holdsRestoredPackage(join(dir, "packages"));
}

// A folder under `packages` holds a .nupkg. It stops at the first one, which in
// a restored folder is the first package; a missing folder answers false.
function holdsRestoredPackage(packages: string): boolean {
  let subs: string[];
  try {
    subs = readdirSync(packages);
  } catch {
    return false;
  }
  return subs.some((sub) => {
    try {
      return readdirSync(join(packages, sub)).some((name) => NUPKG_RE.test(name));
    } catch {
      return false;
    }
  });
}

/**
 * For a recorded source listing read under today's walk: whether packages/ in
 * the folder `prefix` names (a listing key up to and including its trailing
 * slash or the `\0` after its repo) is NuGet's. Beside a packages.config in
 * `current`, or inside a .nuget/ folder, it is; beside a solution in `current`,
 * only when `recorded` holds a restored .nupkg in it, as the walk checks on disk.
 */
export function nugetPackagesFolders(
  current: ReadonlyMap<string, unknown>,
  recorded: ReadonlyMap<string, unknown>,
): (prefix: string) => boolean {
  const marked = new Set<string>();
  const solutions = new Set<string>();
  for (const key of current.keys()) {
    const name = Math.max(key.lastIndexOf("/"), key.indexOf("\0")) + 1;
    if (PACKAGES_CONFIG_RE.test(key.slice(name))) marked.add(key.slice(0, name));
    if (SOLUTION_RE.test(key.slice(name))) solutions.add(key.slice(0, name));
  }
  for (const key of recorded.keys()) {
    const restored = /^(.*[\0/])packages\/[^/]+\/[^/]+$/.exec(key)?.[1];
    if (restored !== undefined && solutions.has(restored) && NUPKG_RE.test(key)) marked.add(restored);
  }
  return (prefix) => marked.has(prefix) || /[\0/]\.nuget\/$/i.test(prefix);
}

/**
 * `kept`, a recorded listing read under today's walk, less each path `current`
 * lacks under NuGet's packages/ (nugetPackagesFolders), so evidence recorded
 * before that folder left the source names no package file as changed.
 */
export function withoutNugetPackageFiles(
  kept: Map<string, string>,
  current: ReadonlyMap<string, unknown>,
  recorded: ReadonlyMap<string, unknown>,
): Map<string, string> {
  const nuget = nugetPackagesFolders(current, recorded);
  for (const key of kept.keys()) {
    if (current.has(key)) continue;
    let at = key.indexOf("\0") + 1;
    for (let end = key.indexOf("/", at); end !== -1; at = end + 1, end = key.indexOf("/", at)) {
      if (key.slice(at, end) === "packages" && nuget(key.slice(0, at))) {
        kept.delete(key);
        break;
      }
    }
  }
  return kept;
}
