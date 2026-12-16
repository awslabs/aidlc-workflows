// aidlc-source-output-tree.ts - whether a .NET build output folder the source
// walk leaves out holds anything the walk from before that change would bind.
// When the output folders hold no files at all, only folders, redoing that
// earlier walk draws today's value again, so a changed-source comparison skips
// it. A restored project is not that case: `dotnet clean` keeps the restore
// outputs in obj/ (project.assets.json and the *.nuget.* files), so the earlier
// walk still runs there, as it must. This module imports nothing from
// aidlc-lib.ts, so aidlc-lib.ts can read it without an import cycle.

import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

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
