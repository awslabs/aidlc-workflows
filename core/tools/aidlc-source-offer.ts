// aidlc-source-offer.ts - what AI-DLC can offer where the project's files could
// not all be read: which folder, file or link to leave out, and why in words
// about the project. The walk says why it stopped (lastWorkspaceSourceFailure);
// where that was a size, the folder most of the files are in, or the one file that
// is most of it, is found here, by a count that opens no file of the project but the
// list and the small one that tells a folder AI-DLC is installed in.
// aidlc-source-words.ts says the lines and aidlc-source-list.ts writes the list on
// the person's word.

import { spawnSync } from "node:child_process";
import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  intentRepos,
  isSourceHarnessShellDir,
  lastWorkspaceSourceFailure,
  readRecordedSourceCheckouts,
  sourceCheckoutListingRel,
  sourceFingerprintRegistry,
} from "./aidlc-lib.ts";
import { UNCHECKED_BUILD_LEAD } from "./aidlc-record-core.ts";
import { inertPath, quoteCommandArgument } from "./aidlc-runtime-paths.ts";
import { leftOutAmong } from "./aidlc-source-output-tree.ts";
import { leaveOutCommand, OTHERS, SIZES, type Unnamed, type Unread } from "./aidlc-source-words.ts";
import { readWorkspaceRepos, repoDir } from "./aidlc-workspace-manifest.ts";

const within = (folder: string, path: string): boolean => path === folder || path.startsWith(`${folder}/`);

// ---- The count --------------------------------------------------------------
//
// It runs only where a line that names a folder is made, each time one is: a
// `next` that has to say why the plan cannot be asked about, the Stop hook's own
// look at that `next`, a step stopped for its time, doctor.

interface Count { files: number; folders: number; links: number; bytes: number }
type Kind = keyof Count;
// Enough to tell the folders apart in a project past every limit of the walk.
const COUNT_ENTRIES = 1_000_000;
const COUNT_MS = 20_000;
// A folder deeper than this is counted in the one above it.
const COUNT_DEPTH = 5;

interface Root {
  dir: string;
  /** The name a failure in it carries; none for the project's own folder. */
  repo?: string;
  /** How a path in it is named: `<repo>/`, `<label>@checkout/`, or nothing in the project's own folder. */
  prefix: string;
  shell: boolean;
  /** The folder above the work's repositories, of which the walk reads no folder itself. */
  roof: boolean;
  /** Repositories, which the walk reads on their own where they lie in another root, or not at all. */
  apart: readonly string[];
}

function rootsOf(projectDir: string): Root[] {
  const own = resolve(projectDir);
  const names = intentRepos(projectDir);
  const apart = names.length === 0 ? []
    : [...new Set([...names, ...readWorkspaceRepos(projectDir).entries.keys()])].map((name) => resolve(repoDir(projectDir, name)));
  const repos = names.map((repo): Root => {
    const dir = resolve(repoDir(projectDir, repo));
    return { dir, repo, prefix: dir === own ? "" : `${repo}/`, shell: dir === own, roof: false, apart };
  });
  return [
    // A repository mapped to the project's own folder is read in its place.
    ...(repos.some(({ dir }) => dir === own) ? [] : [{ dir: own, prefix: "", shell: true, roof: repos.length > 0, apart }]),
    ...repos,
    ...readRecordedSourceCheckouts(projectDir).map(({ label, real }): Root => {
      const repo = sourceCheckoutListingRel(label);
      return { dir: real, repo, prefix: `${repo}/`, shell: true, roof: false, apart: [] };
    }),
  ];
}

// The entries of the list's `paths`, each also by the folder it leads to where
// a link stands on the way: what they name is read whatever leaves it out.
function namedPaths(root: Root): string[] {
  return [...sourceFingerprintRegistry(root.dir, root.shell)?.paths ?? []].flatMap((entry) => {
    try {
      const real = relative(realpathSync(root.dir), realpathSync(join(root.dir, entry))).split(sep).join("/");
      return real === entry || real === "" || real.startsWith("..") ? [entry] : [entry, real];
    } catch {
      return [entry];
    }
  });
}

interface Largest { path: string; bytes: number }
const none = (): Count => ({ files: 0, folders: 0, links: 0, bytes: 0 });

/**
 * What the walk reads of the root, "" for all of it, and what of that would go
 * with each folder if it were left out: a part that the list's `paths` name is
 * read all the same, so it counts for the whole and for no folder. Bytes only
 * where `largest` asks for the largest file that can be left out.
 */
function countIn(root: Root, largest: Largest | null, until: number): Map<string, Count> {
  const whole = none();
  const counts = new Map([["", whole]]);
  const excludes = sourceFingerprintRegistry(root.dir, root.shell)?.excludes;
  const named = namedPaths(root);
  // Nearest first, so a count that stops early has seen something of every
  // folder. `only`: left out but for what `paths` name in it.
  const waiting: { path: string; within: Count[]; only: boolean }[] = [{ path: "", within: [whole], only: false }];
  let entries = 0;
  for (let at = 0; at < waiting.length && entries < COUNT_ENTRIES && Date.now() < until; at++) {
    const { path, within: own, only } = waiting[at];
    let here: Dirent[];
    try {
      here = readdirSync(join(root.dir, path), { withFileTypes: true });
    } catch {
      continue;
    }
    const leftOut = leftOutAmong(here.map((entry) => entry.name), join(root.dir, path));
    const met = none();
    for (const entry of here) {
      if (++entries > COUNT_ENTRIES || Date.now() >= until) break;
      const child = path === "" ? entry.name : `${path}/${entry.name}`;
      const kept = named.some((name) => within(name, child));
      const read = kept || named.some((name) => within(child, name));
      const excluded = excludes?.has(child) === true;
      if ((only || excluded) && !read) continue;
      if (path === "" && root.shell && (["aidlc", ".aidlc"].includes(entry.name) || isSourceHarnessShellDir(root.dir, entry.name))) continue;
      const by = entry.isDirectory() || entry.isSymbolicLink() ? leftOut(entry.name) : null;
      if (by === "a tool's own" || (by !== null && !read)) continue;
      const into = kept ? whole : met;
      if (entry.isDirectory()) {
        if (!read && ((root.roof && path === "") || root.apart.includes(join(root.dir, child)))) continue;
        into.folders += 1;
        let counted = own;
        if (!kept && child.split("/").length <= COUNT_DEPTH) {
          const count = none();
          counts.set(child, count);
          counted = [...own, count];
        }
        waiting.push({ path: child, within: counted, only: !kept && (only || excluded || by !== null) });
      } else if (entry.isSymbolicLink()) {
        into.links += 1;
      } else {
        into.files += 1;
        if (largest !== null) {
          try {
            const { size } = lstatSync(join(root.dir, child));
            into.bytes += size;
            if (!kept && size > largest.bytes) Object.assign(largest, { path: child, bytes: size });
          } catch {
            // Gone since it was listed.
          }
        }
      }
    }
    for (const count of own) for (const kind of Object.keys(met) as Kind[]) count[kind] += met[kind];
  }
  return counts;
}

function childrenOf(counts: ReadonlyMap<string, Count>, folder: string, kind: Kind): string[] {
  const start = folder === "" ? "" : `${folder}/`;
  return [...counts.keys()].filter((path) => path !== "" && path.startsWith(start) && !path.slice(start.length).includes("/"))
    .sort((a, b) => (counts.get(b) as Count)[kind] - (counts.get(a) as Count)[kind]);
}

/** Down from `folder` while one folder below it holds more than `share` of `of`. */
function down(counts: ReadonlyMap<string, Count>, folder: string, kind: Kind, share: number, of?: number): string {
  const [largest] = childrenOf(counts, folder, kind);
  const held = of ?? (counts.get(folder) as Count)[kind];
  return largest === undefined || (counts.get(largest) as Count)[kind] <= held * share ? folder : down(counts, largest, kind, share, of);
}

function gitLeavesOut(root: Root, path: string): boolean {
  return spawnSync("git", ["-C", root.dir, "check-ignore", "-q", "--", path], { stdio: "ignore" }).status === 0;
}

/** A folder as the lines name it: its size, and whether git leaves it out (one git tracks is most likely the person's code). */
function sized(root: Root, path: string, count: Count, kind: Kind): string {
  return `${inertPath(root.prefix + path)} (${amount(count, kind)}${gitLeavesOut(root, path) ? ", ignored by git" : ""})`;
}

function amount(count: Count, kind: Kind): string {
  if (kind === "bytes") {
    const mb = count.bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
  }
  const name = { files: "file", folders: "folder", links: "link" }[kind];
  return `${count[kind].toLocaleString("en-US")} ${name}${count[kind] === 1 ? "" : "s"}`;
}

/**
 * The largest folders a look at the project reads, for the agent to ask about:
 * two at most, each with at least a tenth of the files. None when no folder
 * stands out.
 */
export function largestFoldersRead(projectDir: string): string[] {
  const roots = rootsOf(projectDir);
  const until = Date.now() + COUNT_MS;
  const found = roots.flatMap((root) => {
    const counts = countIn(root, null, until);
    return childrenOf(counts, "", "files").slice(0, 2).map((top) => {
      const path = down(counts, top, "files", 0.8);
      return { root, path, count: counts.get(path) as Count, all: (counts.get("") as Count).files };
    });
  });
  const all = [...new Map(found.map(({ root, all }) => [root.dir, all])).values()].reduce((sum, files) => sum + files, 0);
  const largest = found.filter(({ count }) => count.files > 0 && count.files * 10 >= all).sort((a, b) => b.count.files - a.count.files).slice(0, 2);
  return largest.map(({ root, path, count }) => sized(root, path, count, "files"));
}

// ---- The offer --------------------------------------------------------------

export interface UnreadSource extends Unread {
  /** The path to leave out, as the person reads it. */
  path: string;
}

/**
 * What can be offered for the look at the project that has just failed. Null
 * where leaving a path out mends nothing (the list itself cannot be used, no
 * path is named, or the list's own `paths` names it, which wins over `exclude`),
 * and where a size is the matter and nothing stands out (sizeAlone).
 */
export function unreadSource(projectDir: string): UnreadSource | null {
  const failure = lastWorkspaceSourceFailure();
  if (failure === null) return null;
  const size = SIZES[failure.code];
  const other = OTHERS[failure.code];
  if (size === undefined && other === undefined) return null;
  const roots = rootsOf(projectDir);
  const root = roots.find(({ repo }) => repo === failure.repo);
  if (root === undefined) return null;
  let path: string;
  let why: string;
  let kind: UnreadSource["kind"];
  if (size !== undefined) {
    const file = size.kind === "bytes" ? { path: "", bytes: 0 } : null;
    const counts = countIn(root, file, Date.now() + COUNT_MS);
    const all = (counts.get("") as Count)[size.kind];
    if (all === 0) return null;
    // A count that was cut short knows what it met, and no more.
    if (file !== null && file.bytes * 2 > all) {
      ({ path } = file);
      why = `${size.said}. Most of what it met is ${sized(root, path, { files: 1, folders: 0, links: 0, bytes: file.bytes }, size.kind)}`;
      kind = "file";
    } else {
      const most = down(counts, "", size.kind, 0.5, all);
      path = most !== "" ? most : down(counts, childrenOf(counts, "", size.kind)[0] ?? "", size.kind, 0.8);
      const held = counts.get(path) as Count;
      // One that holds little of it is not what stands in the way.
      if (path === "" || held[size.kind] * 10 < all) return null;
      why = `${size.said}. ${most !== "" ? "Most of what it met is in" : "The largest folder it met is"} ${sized(root, path, held, size.kind)}`;
      kind = "folder";
    }
  } else {
    const named = failure.path;
    if (named === undefined || named === "." || named === ".aidlc-source-paths.json") return null;
    path = linkOn(root.dir, named) ?? named;
    why = `${other}: ${inertPath(root.prefix + path)}`;
    try {
      kind = lstatSync(join(root.dir, path)).isSymbolicLink() ? "link" : "path";
    } catch {
      return null;
    }
  }
  const list = sourceFingerprintRegistry(root.dir, root.shell);
  if (list === null || [...list.paths].some((entry) => within(entry, path) || failure.path === entry)) return null;
  const shown = root.prefix + path;
  return {
    why, path: inertPath(shown), kind,
    repair: `If the person says that the ${size === undefined ? "path" : kind} is not their code, run ` +
      `\`${leaveOutCommand(quoteCommandArgument(shown))}\`, then run next.`,
  };
}

// The link a failure's path goes through. The walk names what a link leads to
// `<link>@target`, and a file below a link by the link's own path; either way
// the link is what can be left out.
function linkOn(root: string, path: string): string | null {
  const parts = path.split("/");
  for (let at = 1; at <= parts.length; at++) {
    const plain = parts.slice(0, at).join("/");
    for (const link of plain.endsWith("@target") ? [plain, plain.slice(0, -"@target".length)] : [plain]) {
      try {
        if (lstatSync(join(root, link)).isSymbolicLink()) return link;
      } catch {
        // Not a path of its own.
      }
    }
  }
  return null;
}

/**
 * Where a size is the matter and there is no one folder or file to name for it:
 * which size, and what the agent does once they named one. Null for every other
 * look that failed.
 */
export function sizeAlone(unread: UnreadSource | null): Unnamed | null {
  const why = unread !== null ? undefined : SIZES[lastWorkspaceSourceFailure()?.code ?? ""]?.said;
  return why === undefined ? null : {
    why,
    repair: `If the person says that a folder or a file in the project is not their code, run \`${leaveOutCommand("<folder or file>")}\`, then run next.`,
  };
}

/** What is said of the path itself: what a yes means, or the other way to mend it. */
const ifNotTheirs = ({ kind }: UnreadSource): string => kind === "folder" || kind === "file"
  ? `If that ${kind} is not your code, I can leave it out; what changes in it is then no longer checked or reviewed.`
  : "If it is not your code, I can leave it out, or you can put it right.";

/** The offer where the plan question, their approval or an approved plan needs the files: `lead` says which, `ahead` what else they should know first, `approved` that they have approved it. */
export function planSourceOffer(
  lead: string, unread: UnreadSource | null, ahead: string | null, approved = false, alone: Unnamed | null = null,
): string | null {
  const found = unread ?? alone;
  return found === null ? null : `${lead} ${found.why}. ` +
    `${unread === null ? "If a folder or a file in your project is not your code, tell me which and I'll leave it out." : ifNotTheirs(unread)} ` +
    (ahead === null ? "" : `${ahead} `) +
    (approved
      ? "If you want it built anyway, say so, and it is built with no check of the project's files."
      : "If you want the plan built anyway, say so, and it is recorded as your approval with no check of the project's files.");
}

/** The offer as a build starts without the check. */
export function buildSourceOffer(unread: UnreadSource | null): string | null {
  return unread === null ? null : `${UNCHECKED_BUILD_LEAD}${unread.why}. If ${unread.kind === "folder" || unread.kind === "file" ? `that ${unread.kind}` : "it"} ` +
    "is not your code, tell me and I'll leave it out, so they can be checked from then on.";
}

/** That start without the offer, where it goes out with a later step of the engine: the reason alone. */
export function buildStartLine(unread: UnreadSource | null): string {
  return `${UNCHECKED_BUILD_LEAD}${SIZES[lastWorkspaceSourceFailure()?.code ?? ""]?.said ?? unread?.why}.`;
}

/** Whether that offer names what is no longer checked once `path` is left out: the path itself or one in it. */
export function buildOfferNames(line: string, path: string): boolean {
  return line.startsWith(UNCHECKED_BUILD_LEAD) &&
    ["met is in ", "met is ", ": "].some((before) => [" (", "/", ". If it is not"].some((after) => line.includes(before + path + after)));
}

/**
 * Whether a waiting line is that offer and what it names, or a folder around it,
 * stands left out in the list by now, whichever chat or hand wrote it there. The
 * list is read once, and only for such a line; one that cannot be used leaves
 * nothing out.
 */
export function buildOfferOver(projectDir: string): (line: string) => boolean {
  let leftOut: string[] | undefined;
  const read = (): string[] => {
    try {
      return rootsOf(projectDir).flatMap(({ dir, prefix, shell }) =>
        [...sourceFingerprintRegistry(dir, shell)?.excludes ?? []].map((entry) => inertPath(prefix + entry)));
    } catch {
      return []; // The offer is said.
    }
  };
  return (line) => {
    if (!line.startsWith(UNCHECKED_BUILD_LEAD)) return false;
    leftOut ??= read();
    return leftOut.some((path) => buildOfferNames(line, path));
  };
}

/** The offer in doctor's row, which has the reason and the path before it. */
export function doctorSourceOffer(unread: UnreadSource | null, alone: Unnamed | null = null): string | null {
  return unread === null ? (alone === null ? null : "If a folder or a file in this project is not your code, ask the assistant in chat to leave it out.")
    : `If ${unread.path} is not your code, ask the assistant in chat to leave it out${unread.kind === "link" ? ", or remove the link" : ""}.`;
}
