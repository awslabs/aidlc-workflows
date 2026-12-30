import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import { intentRepos, type RecordedSourceCheckout, readRecordedSourceCheckouts } from "./aidlc-lib.js";
import type { ReviewFinding } from "./aidlc-review-records.ts";
import { inertPath } from "./aidlc-runtime-paths.ts";
import { repoDir } from "./aidlc-workspace-manifest.ts";

// Changed escapes control and direction characters with inertPath.
function pathSegments(path: string): string[] {
  return posix.normalize(inertPath(path.normalize("NFC")).replaceAll("\\", "/").toLowerCase())
    .split("/")
    .filter((part) => part !== "" && part !== ".");
}

function holds(outer: readonly string[], inner: readonly string[]): boolean {
  return inner.length > 0 &&
    outer.some((_, start) => inner.every((part, offset) => outer[start + offset] === part));
}

function samePlace(a: readonly string[], b: readonly string[]): boolean {
  return holds(a, b) || holds(b, a);
}

function withoutAnchors(word: string): string[] {
  const cuts = [word];
  for (let cut = Math.max(word.lastIndexOf(":"), word.lastIndexOf("#")); cut > 0;) {
    cuts.push(word.slice(0, cut));
    cut = Math.max(word.lastIndexOf(":", cut - 1), word.lastIndexOf("#", cut - 1));
  }
  return cuts;
}

// security: reviewer text never sends a network share or an overlong word to the disk
function locationWords(finding: Pick<ReviewFinding, "location">): string[] {
  const head = finding.location.split(" > ")[0];
  const quoted = head.match(/`[^`]+`/g)?.map((span) => span.slice(1, -1)) ?? [];
  return [...quoted, ...head.split(/[\s`'"()[\]<>{}|,;*]+/)]
    .filter((word) => word.length <= 300 && !/^[\\/]{2}/.test(word));
}

function namedPlaces(
  projectDir: string,
  finding: Pick<ReviewFinding, "artifact" | "location">,
  changed: readonly string[][],
): string[][] {
  const bases = [
    projectDir,
    resolve(projectDir, dirname(finding.artifact)),
    ...intentRepos(projectDir).map((repo) => repoDir(projectDir, repo)),
  ];
  const named = (word: string): boolean =>
    pathSegments(word).length > 0 &&
    (changed.some((path) => samePlace(pathSegments(word), path)) ||
      (isAbsolute(word) ? existsSync(word) : bases.some((base) => existsSync(resolve(base, word)))));
  const linkedTo = (word: string): string[] => {
    try {
      const at = (isAbsolute(word) ? [word] : bases.map((base) => resolve(base, word))).find(existsSync);
      const real = at === undefined ? at : realpathSync(at);
      return real === undefined || real === at ? [] : [real];
    } catch {
      return [];
    }
  };
  return locationWords(finding)
    .flatMap((word) => withoutAnchors(word.replace(/\.+$/, "")).find(named) ?? [])
    .flatMap((word) => [word, ...linkedTo(word)])
    .map(pathSegments);
}

// Changed names a record document only when the engine recorded its write.
function namesRecordDocument(projectDir: string, finding: Pick<ReviewFinding, "artifact" | "location">): boolean {
  // case folded, since a file system that ignores case also finds AIDLC/
  const record = pathSegments(resolve(projectDir, "aidlc"));
  const bases = [projectDir, resolve(projectDir, dirname(finding.artifact))];
  return locationWords(finding)
    .flatMap((word) => withoutAnchors(word.replace(/\.+$/, "")))
    .filter((word) => word !== "")
    .some((word) => (isAbsolute(word) ? [word] : bases.map((base) => resolve(base, word))).some((at) => {
      const parts = pathSegments(at);
      return parts.length > record.length && record.every((part, index) => parts[index] === part) && existsSync(at);
    }));
}

function walkListingSpellings(projectDir: string, checkouts: readonly RecordedSourceCheckout[], path: string): string[] {
  const [head, ...rest] = path.split("/");
  const checkout = checkouts.find((each) => `${each.label}@checkout` === head);
  const inCheckout = checkout === undefined || rest.length === 0
    ? []
    : [resolve(projectDir, checkout.path, ...rest), resolve(checkout.real, ...rest)];
  return [
    path,
    ...(/@target(?=\/|$)/.test(path) ? [path.replace(/@target(?=\/|$)/g, "")] : []),
    ...inCheckout.flatMap((at) => [at, relative(projectDir, at)]),
  ];
}

export function findingChangedAfterReview(
  projectDir: string,
  finding: Pick<ReviewFinding, "artifact" | "location">,
  changes: ReadonlyArray<{ changed: string[] | null }>,
): boolean {
  if (changes.some(({ changed }) => changed === null || changed.length === 0)) return true;
  if (namesRecordDocument(projectDir, finding)) return true;
  // Changed lists repo code as `<repo name>/<path>`, whatever folder holds the repo.
  const repos = intentRepos(projectDir).map((repo) => ({ repo, dir: repoDir(projectDir, repo) }));
  const checkouts = readRecordedSourceCheckouts(projectDir);
  const changed = changes.flatMap(({ changed }) => (changed ?? []).flatMap((path) =>
    walkListingSpellings(projectDir, checkouts, path)).flatMap((path) => {
    const [head, ...rest] = path.split("/");
    const repo = repos.find((place) => place.repo === head);
    if (repo === undefined || rest.length === 0) return [pathSegments(path)];
    const at = resolve(repo.dir, rest.join("/"));
    const fromProject = relative(projectDir, at);
    return [path, fromProject, ...(isAbsolute(fromProject) || fromProject.startsWith("..") ? [at] : [])]
      .map(pathSegments);
  }));
  const named = namedPlaces(projectDir, finding, changed);
  return named.length === 0 || named.some((place) => changed.some((path) => samePlace(place, path)));
}
