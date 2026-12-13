import { existsSync } from "node:fs";
import { dirname, isAbsolute, posix, resolve } from "node:path";
import { intentRepos } from "./aidlc-lib.js";
import type { ReviewFinding } from "./aidlc-review-records.ts";
import { repoDir } from "./aidlc-workspace-manifest.ts";

function pathSegments(path: string): string[] {
  return posix.normalize(path.replaceAll("\\", "/").normalize("NFC").toLowerCase())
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
  return finding.location.split(" > ")[0].split(/[\s`'"()[\]<>{}|,;*]+/)
    .flatMap((word) => withoutAnchors(word.replace(/\.+$/, "")).find(named) ?? [])
    .map(pathSegments);
}

export function findingChangedAfterReview(
  projectDir: string,
  finding: Pick<ReviewFinding, "artifact" | "location">,
  changes: ReadonlyArray<{ changed: string[] | null }>,
): boolean {
  if (changes.some(({ changed }) => changed === null || changed.length === 0)) return true;
  const changed = changes.flatMap(({ changed }) => (changed ?? []).map(pathSegments));
  const places = namedPlaces(projectDir, finding, changed);
  return places.length === 0 || places.some((place) => changed.some((path) => samePlace(place, path)));
}
