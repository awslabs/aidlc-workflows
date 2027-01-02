// aidlc-source-output-tree.ts - what the source walk of today makes of what an
// earlier walk counted: a listing recorded before a folder left the source, read
// as today's walk would draw it (listingUnderBoundary, listingStands); whether a
// .NET build output folder the walk leaves out holds anything the walk from
// before that change would bind, and how much of that output the earlier walk
// takes in before it stops.
// When the output folders hold no files at all, only folders, redoing that
// earlier walk draws today's value again, so a changed-source comparison skips
// it. A restored project is not that case: `dotnet clean` keeps the restore
// outputs in obj/ (project.assets.json and the *.nuget.* files), so the earlier
// walk still runs there, as it must. This module imports nothing from
// aidlc-lib.ts, so aidlc-lib.ts can read it without an import cycle.

import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { nugetOwnsPackages, nugetPackagesFolders } from "./aidlc-nuget-packages.ts";

/** An entry of .aidlc-source-paths.json as the walk reads it, whatever way it was written. */
export function listedPath(entry: string): string {
  return entry.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
}

// Past this many folders the probe stops and answers as if it found a file.
const MAX_FOLDERS = 10_000;

/**
 * True when `entry` in `dir`, or anything beneath it, is not a folder: a file,
 * a symlink or a special file, each of which the walk records as a line. A tree
 * of folders with no files in them records none. A folder that
 * cannot be listed, or a tree of more than MAX_FOLDERS folders, also answers
 * true, so the comparison redoes the earlier walk as it did before. Each folder
 * is confirmed with lstat, as the walk records it: a Windows junction can list
 * as a folder and still be a link.
 */
export function holdsNonFolder(dir: string, entry: Dirent): boolean {
  const pending: Array<[string, Dirent]> = [[dir, entry]];
  let folders = 0;
  while (pending.length > 0) {
    const [parent, next] = pending.pop() as [string, Dirent];
    if (!next.isDirectory() || ++folders > MAX_FOLDERS) return true;
    const path = join(parent, next.name);
    let children: Dirent[];
    try {
      if (!lstatSync(path).isDirectory()) return true;
      children = readdirSync(path, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const child of children) pending.push([path, child]);
  }
  return false;
}

/**
 * Counts the .NET build output the earlier walk takes in, one call for each
 * file with its size. Null until more than `maxFiles` files or `maxBytes` bytes
 * have been met, then the limit that was passed, and the walk stops. `keep`
 * runs first: without the notes of what this walk read
 * (aidlc-source-file-record.ts), every later command would read the same files
 * up to the same stop. A note is about one file and is checked against that
 * file, so it holds however the walk that took it ended.
 */
export function earlierOutputLimit(
  maxFiles: number,
  maxBytes: number,
  keep: () => void,
): (size: number) => "budget-files" | "budget-bytes" | null {
  let files = 0;
  let bytes = 0;
  return (size) => {
    files += 1;
    bytes += size;
    if (files <= maxFiles && bytes <= maxBytes) return null;
    keep();
    return files > maxFiles ? "budget-files" : "budget-bytes";
  };
}

/** A listing's path keys (`<repo>\0<path>`) and their entries (`<mode> <sha>`). */
type Listing = ReadonlyMap<string, string>;

/** What today's walk leaves out. aidlc-lib.ts owns these tables and hands them over as it loads. */
interface SourceBoundary {
  /** Folders left out wherever they are. */
  names: ReadonlySet<string>;
  /** Folders left out beside the manifest file that names them. */
  rows: ReadonlyMap<string, ReadonlySet<string>>;
  /** .NET's output folders, left out beside a project file. */
  dotnetOutputs: ReadonlySet<string>;
  dotnetProject: RegExp;
  /** The file at a root whose `paths` bind a file under a row's or an output folder all the same. */
  registry: string;
  /** Whether a file is left out by its own name, or as AI-DLC's own setting. */
  leavesOutFile: (key: string) => boolean;
  sameEntry: (left: string | undefined, right: string | undefined) => boolean;
  /** Folders left out by their name too, unless the registry's `paths` name something in one. */
  outputs: ReadonlySet<string>;
}
let boundary: SourceBoundary;
export function handOverSourceBoundary(tables: SourceBoundary): void {
  boundary = tables;
}

/**
 * Why today's walk leaves a folder out of `dir`, which holds the entries
 * `names`: a tool's own by its name alone, which nothing brings back; a build's
 * output, or what a package manager fills beside its manifest, which the
 * registry's `paths` can; null where it leaves it in.
 */
export function leftOutAmong(names: readonly string[], dir: string): (name: string) => "a tool's own" | "a build's output" | "a package manager's" | null {
  const { names: always, outputs, rows, dotnetOutputs, dotnetProject } = boundary;
  const filled = new Set(names.flatMap((name) => [...rows.get(name) ?? []]));
  if (names.includes("packages") && nugetOwnsPackages(names, dir)) filled.add("packages");
  const dotnet = names.some((name) => dotnetProject.test(name));
  return (name) => always.has(name) ? "a tool's own"
    : outputs.has(name) || (dotnet && dotnetOutputs.has(name)) ? "a build's output"
      : filled.has(name) ? "a package manager's" : null;
}

// The `paths` of each registry a walk of this process read, by that file's own
// listing entry: a listing that holds the entry had the same `paths`.
const REGISTERED_PATHS = new Map<string, ReadonlySet<string>>();
export function rememberRegisteredPaths(entry: string | undefined, paths: ReadonlySet<string>): void {
  if (entry !== undefined) REGISTERED_PATHS.set(entry, paths);
}

function registeredUnder(paths: ReadonlySet<string>, path: string): boolean {
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (paths.has(path.slice(0, end))) return true;
  }
  return false;
}

/**
 * `recorded` as today's walk would draw it: less each path today's listing lacks
 * that a rule leaves out, a file by its name or anything in a tool's folder. A
 * folder's name decides alone where the walk goes by the name. Beside a manifest
 * it decides only where the record shows that the engine moved the folder out and
 * not the person: the manifest and the registry are today's, and the path is not
 * registered. `then` is the whole project's listing of the record's own moment,
 * for a `recorded` that holds only a Unit's files; null where none is here, and
 * then such a folder's files stay in. For a .NET output today's registry answers
 * where that one cannot be told: those outputs left in 2.11.0, and a release
 * before 2.11.1 kept no whole listing with a Unit's review. NuGet's packages/ goes
 * with them: it stands in the same projects, and a Unit would else stand with its
 * bin/ in the record and be asked about for its packages/. `theirs` says which
 * paths the person left out themselves since (leftOutInTheirWords).
 */
export function listingUnderBoundary(
  recorded: Listing,
  current: Listing,
  then: () => Listing | null,
  theirs: (key: string) => boolean = () => false,
): Map<string, string> {
  let whole: Listing | null | undefined;
  const was = (key: string): string | undefined => {
    whole = whole === undefined ? then() : whole;
    return whole?.get(key);
  };
  let projects: Set<string> | null = null;
  const besideDotnetProject = (folder: string): boolean => {
    if (projects === null) {
      projects = new Set();
      for (const key of current.keys()) {
        const name = Math.max(key.lastIndexOf("/"), key.indexOf("\0")) + 1;
        if (boundary.dotnetProject.test(key.slice(name))) projects.add(key.slice(0, name));
      }
    }
    return projects.has(folder);
  };
  // NuGet's packages/ has no manifest of one name for a row: its own module says which folder it is, by what stands beside
  // it today and, where a listing of the whole project is here, stood there then. The restored package itself is looked for
  // in the record: a reviewed commit's listing is today's walk of it, which leaves the folder out.
  let nuget: ReadonlyArray<(folder: string) => boolean> | null = null;
  const nugetOwns = (folder: string): boolean => {
    whole = whole === undefined ? then() : whole;
    nuget ??= (whole === null ? [current] : [current, whole]).map((beside) => nugetPackagesFolders(beside, recorded));
    return nuget.every((owns) => owns(folder));
  };
  // By the registry then: null where the record cannot say, with no whole listing or another registry. Or by today's.
  const registered = (key: string, today = false): boolean | null => {
    const start = key.indexOf("\0") + 1;
    const first = key.indexOf("/", start);
    // A recorded checkout's files are listed as `<label>@checkout/<path>`, under its own registry.
    for (const root of first !== -1 && key.slice(start, first).endsWith("@checkout") ? [start, first + 1] : [start]) {
      const file = key.slice(0, root) + boundary.registry;
      const now = current.get(file);
      const before = today ? now : was(file);
      if ((!today && whole === null) || !boundary.sameEntry(before, now)) return null;
      if (now === undefined) continue;
      const paths = REGISTERED_PATHS.get(now);
      if (paths === undefined) return null;
      if (registeredUnder(paths, key.slice(root).replace(/@target(?=\/|$)/g, ""))) return true;
    }
    return false;
  };
  const leavesOutFolder = (folder: string, name: string, key: string): boolean => {
    if (boundary.names.has(name)) return true;
    for (const [manifest, dirs] of boundary.rows) {
      if (
        dirs.has(name) && current.has(folder + manifest) &&
        (recorded.has(folder + manifest) || was(folder + manifest) !== undefined) && registered(key) === false
      ) return true;
    }
    const dotnets = boundary.dotnetOutputs.has(name) ? besideDotnetProject(folder) : name === "packages" && nugetOwns(folder);
    return dotnets && (registered(key) ?? registered(key, true)) === false;
  };
  const leavesOut = (key: string, entry: string): boolean => {
    if (/^100(?:644|755) /.test(entry) && boundary.leavesOutFile(key)) return true;
    let at = key.indexOf("\0") + 1;
    for (;;) {
      const end = key.indexOf("/", at);
      const part = end === -1 ? key.slice(at) : key.slice(at, end);
      // What a link leads to outside the project is listed under `<link>@target`.
      const link = part.endsWith("@target") ? part.slice(0, -"@target".length) : null;
      const behind = link !== null && recorded.get(key.slice(0, at) + link)?.startsWith("120000 ") === true;
      // A last part is a folder where it is a link or a repository of its own.
      if (
        (end !== -1 || behind || /^1[26]0000 /.test(entry)) &&
        leavesOutFolder(key.slice(0, at), behind ? link as string : part, key)
      ) return true;
      if (end === -1) return false;
      at = end + 1;
    }
  };
  const kept = new Map<string, string>();
  for (const [key, entry] of recorded) {
    if (current.has(key) || !(theirs(key) || leavesOut(key, entry))) kept.set(key, entry);
  }
  return kept;
}

/**
 * Whether the value recorded with the listing `recorded` stands: `recorded`, less
 * what today's walk leaves out, is today's listing (its part under `claims`, for a
 * Unit's), and at least one path was left out, so nothing but a rule (or, by
 * `theirs`, the person's own word) moved. The
 * commit of a repository inside is in the listing and in no value. Reads only.
 */
export function listingStands(
  recorded: Listing,
  current: Listing,
  then: () => Listing | null,
  claims: (key: string) => boolean = () => true,
  theirs?: (key: string) => boolean,
): boolean {
  let lacks = false;
  for (const key of recorded.keys()) {
    if (!current.has(key)) {
      lacks = true;
      break;
    }
  }
  if (!lacks) return false;
  const drawn = listingUnderBoundary(recorded, current, then, theirs);
  if (drawn.size === recorded.size) return false;
  const commit = (entry: string | undefined): boolean => entry === undefined || entry.startsWith("160000 ");
  for (const [key, entry] of drawn) {
    const now = current.get(key);
    if (!boundary.sameEntry(entry, now) && !(commit(entry) && commit(now))) return false;
  }
  for (const [key, entry] of current) {
    if (!drawn.has(key) && claims(key) && !commit(entry)) return false;
  }
  return true;
}

/**
 * A look before a kept listing is read whole: whether its text (a line per path,
 * `<repo>\t<path>\t<mode>\t<sha>`) names a path today's listing lacks. Without
 * one nothing left the source since. A field written escaped reads as lacking, so
 * the whole read decides there.
 */
export function namesPathOutside(text: string, current: Listing): boolean {
  for (let at = 0; at < text.length; at = text.indexOf("\n", at) + 1) {
    const path = text.indexOf("\t", at) + 1;
    if (!current.has(`${text.slice(at, path - 1)}\0${text.slice(path, text.indexOf("\t", path))}`)) return true;
    if (text.indexOf("\n", at) === -1) break;
  }
  return false;
}
