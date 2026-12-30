// What a source walk noted of each file it hashed, so a later walk does not
// read a file again that has not changed since: its size, its times and its
// identity on the disk, and the hashes taken. A walk of the project's live tree
// in one of a step's own processes (keepSourceNotes) keeps one notes file per
// walked root and walk shape in the project's own
// aidlc/.aidlc-engine/source-files/ (git leaves it out: aidlc/.aidlc-engine/
// has its own .gitignore); a walk in any other process reads the notes and
// writes none. A walk that runs long saves them on the way too, since it can
// be cut off at any moment. A file whose identity is exactly what was noted, on
// the drive the notes folder is on, is not opened; any other file is read as
// before, so every walk returns what a full read returns. Deleting the folder
// only costs the next walk its reads.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { join, sep } from "node:path";
import { ATOMIC_TEMP_LEFT_MS, type FileIdentity, isReadOnlyEngineProbe, sameFileIdentity, writeFileAtomic } from "./aidlc-locks.ts";
import { committedTextParts } from "./aidlc-review-manifest.ts";
import { ensureWorkspaceEngineFolder, isRealFolder, realFolderChain, syncServiceHolding, WORKSPACE_ENGINE_DIR } from "./aidlc-runtime-paths.ts";
import { AIDLC_VERSION } from "./aidlc-version.ts";

export type SourceFileShas = { sha: string; raw?: string } | "vanished" | null;

// A source file's sha256 with its line endings read as LF (committedTextBytes),
// so a checkout that turns them is no change, and the raw bytes' digest when
// that differs. The file is read a chunk at a time, never whole; only one with
// a CR is read a second time, for its text form. "vanished" when the file is
// gone by the time it is opened (the directory listed it a moment earlier);
// null when it could not be read, or changed under the read. `afterStat` is a
// test seam that runs once the file's size and times are taken.
export function stableFileShas(
  path: string,
  afterStat?: () => void,
): { sha: string; raw?: string } | "vanished" | null {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "vanished";
      throw error;
    }
    const opened = fd;
    const before = fstatSync(opened);
    if (!before.isFile()) return null;
    afterStat?.();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    const chunks = function* (): Generator<Buffer> {
      for (position = 0; ; ) {
        const count = readSync(opened, buffer, 0, buffer.length, position);
        if (count === 0) return;
        position += count;
        yield buffer.subarray(0, count);
      }
    };
    const unchanged = (): boolean => {
      const after = fstatSync(opened);
      return before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs &&
        position === after.size;
    };
    const hash = createHash("sha256");
    let carriageReturn = false;
    for (const chunk of chunks()) {
      hash.update(chunk);
      carriageReturn ||= chunk.includes(13);
    }
    if (!unchanged()) return null;
    const raw = hash.digest("hex");
    if (!carriageReturn || process.env.AIDLC_TEST_RAW_LINE_ENDINGS === "1") return { sha: raw };
    const text = createHash("sha256");
    if (!committedTextParts(chunks(), (part) => text.update(part))) return { sha: raw };
    return unchanged() ? { sha: text.digest("hex"), raw } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The fingerprint already fails closed on any earlier read error.
      }
    }
  }
}

// The content id a source listing gives the file at `path`.
export function stableFileSha256(path: string): string | null {
  const shas = stableFileShas(path);
  return shas === null || shas === "vanished" ? null : shas.sha;
}

// Whether a file starts with `#!`, read from its first two bytes.
function fileStartsWithShebang(path: string, size: number): boolean {
  if (size < 2) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const sample = Buffer.alloc(2);
    return readSync(fd, sample, 0, 2, 0) === 2 &&
      sample[0] === 0x23 &&
      sample[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The later full read remains fail-closed.
      }
    }
  }
}

const NOTES_FOLDER = "source-files";
const HEADER = `aidlc-source-files 1 ${AIDLC_VERSION}`;
// A file whose newest time is closer than this to the moment its read began is
// read, not noted: a later change inside one step of a drive's clock could give
// it the same times. Drives that step in whole seconds (FAT, HFS+) keep no notes
// (changeTimeMoves); this also covers the clock difference that check allows.
const SETTLED_NS = 2_500_000_000n;
// How long a walk reads before it saves its notes on the way. The tool that
// runs the command can stop it, or the person can shut the laptop: what was
// saved by then is what the next walk need not read again.
const SAVE_EVERY_MS = 30_000;
// Linux drives whose times are this computer's own: a network or user-space
// drive can show a change made elsewhere late, so it is read every time.
const LOCAL_LINUX_TYPES = new Set([
  0xef53, // ext2, ext3, ext4
  0x58465342, // xfs
  0x9123683e, // btrfs
  0x01021994, // tmpfs
  0x794c7630, // overlay
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
  0x858458f6, // ramfs
]);

interface Identity extends FileIdentity {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface Note extends Identity {
  readonly shas: { sha: string; raw?: string };
  shebang?: boolean;
  seen: boolean;
}

/** Test-only: set by a test in its own process, never read from the environment. */
interface SourceFileRecordTestHooks {
  // What the check of a drive answers (null: it cannot tell).
  changeTimeMoves?: boolean | null;
  // In place of SAVE_EVERY_MS: 0 saves before every file a walk reads.
  saveEveryMs?: number;
}
let testHooks: SourceFileRecordTestHooks | null = null;
export function _setSourceFileRecordTestHooksForTests(hooks: SourceFileRecordTestHooks | null): void {
  testHooks = hooks;
}

let keepsNotes = false;
/**
 * For the rest of this process, walks keep the notes they take. Called by a
 * step's own commands (next, report, the creation of the work and the state
 * changes the engine runs), which write the work's record anyway; every other
 * process reads the notes and keeps none, so a look that must change nothing
 * never writes them.
 */
export function keepSourceNotes(): void {
  keepsNotes = true;
}

export interface SourceFileRecord {
  /** The file's hashes, as stableFileShas gives them. */
  shas(path: string, afterStat?: () => void): SourceFileShas;
  /** The file's content id, as stableFileSha256 gives it. */
  sha256(path: string): string | null;
  /** Whether the file starts with `#!`. */
  startsWithShebang(path: string, size: number): boolean;
  /** At the end of a walk: writes the notes when it changed them, in a process that keeps them. */
  keep(): void;
}

const READS_EVERY_FILE: SourceFileRecord = {
  shas: stableFileShas,
  sha256: stableFileSha256,
  startsWithShebang: fileStartsWithShebang,
  keep: () => {},
};

function identityOf(path: string): Identity | null {
  try {
    const st = statSync(path, { bigint: true });
    if (!st.isFile()) return null;
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
  } catch {
    return null;
  }
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return sameFileIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function settled(identity: Identity, readBegan: bigint): boolean {
  const newest = identity.mtimeNs > identity.ctimeNs ? identity.mtimeNs : identity.ctimeNs;
  return readBegan - newest >= SETTLED_NS;
}

// Whether setting the folder's modified time back moves its change time by a
// fine step, on a clock that agrees with this computer's: true; false (a Linux
// drive not of a local type, or the change time did not move, or moved back
// with the modified time); or null (it could not tell: asked again by the next
// walk, and no notes are written meanwhile).
function changeTimeMoves(folder: string): boolean | null {
  if (testHooks?.changeTimeMoves !== undefined) return testHooks.changeTimeMoves;
  try {
    if (process.platform === "linux" && !LOCAL_LINUX_TYPES.has(Number(statfsSync(folder).type))) return false;
    const start = Date.now();
    utimesSync(folder, new Date(start - 60_000), new Date(start - 60_000));
    const before = statSync(folder, { bigint: true });
    Bun.sleepSync(25);
    utimesSync(folder, new Date(start - 120_000), new Date(start - 120_000));
    const after = statSync(folder, { bigint: true });
    const moved = after.ctimeNs - before.ctimeNs;
    // Not moved, or moved back with the modified time (a drive that shows that
    // time as its change time): no. A small step back is the clock: no answer.
    if (moved === 0n || moved <= -1_000_000_000n) return false;
    if (moved < 0n) return null;
    const clockMs = after.ctimeNs / 1_000_000n - BigInt(Date.now());
    if (clockMs > 1_000n || clockMs < -1_000n) return null;
    if (moved >= 1_000_000_000n || moved % 1_000_000_000n === 0n) return null;
    return true;
  } catch {
    return null;
  }
}

// Whether `path` lies under the folder `prefix` names (it ends with a separator).
function within(prefix: string, path: string): boolean {
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  return fold(path).startsWith(fold(prefix));
}

function noteLine(key: string, note: Note): string {
  const shebang = note.shebang === undefined ? "-" : note.shebang ? "1" : "0";
  return [note.size, note.mtimeNs, note.ctimeNs, note.ino, note.dev, note.shas.sha, note.shas.raw ?? "-", shebang, key].join("\t");
}

interface NotesFile {
  checked: { dev: bigint; moves: boolean } | null;
  notes: Map<string, Note>;
}

function readNotes(file: string, rootReal: string): NotesFile {
  const read: NotesFile = { checked: null, notes: new Map() };
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return read;
  }
  // The last line is the digest of everything before it: a damaged file is
  // not used at all.
  const sum = text.lastIndexOf("\nsum\t");
  const body = sum < 0 ? "" : text.slice(0, sum + 1);
  if (sum < 0 || text.slice(sum + 1) !== `sum\t${createHash("sha256").update(body).digest("hex")}\n`) return read;
  const lines = body.split("\n");
  if (lines[0] !== HEADER || lines[1] !== `root\t${rootReal}`) return read;
  const checked = /^checked\t(\d+)\t(yes|no)$/.exec(lines[2] ?? "");
  if (checked !== null) read.checked = { dev: BigInt(checked[1]), moves: checked[2] === "yes" };
  for (let at = 3; at < lines.length; at++) {
    const f = lines[at].split("\t");
    if (
      f.length !== 9 ||
      !/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3]) || !/^\d+$/.test(f[4]) ||
      !/^[0-9a-f]{64}$/.test(f[5]) || !/^(?:[0-9a-f]{64}|-)$/.test(f[6]) || !/^[10-]$/.test(f[7]) || f[8] === ""
    ) {
      continue;
    }
    read.notes.set(f[8], {
      size: BigInt(f[0]),
      mtimeNs: BigInt(f[1]),
      ctimeNs: BigInt(f[2]),
      ino: BigInt(f[3]),
      dev: BigInt(f[4]),
      shas: f[6] === "-" ? { sha: f[5] } : { sha: f[5], raw: f[6] },
      ...(f[7] === "-" ? {} : { shebang: f[7] === "1" }),
      seen: false,
    });
  }
  return read;
}

// Notes files of roots no longer on disk, and temp files a killed process
// left, are removed from the folder when a walk writes its own.
function sweep(folder: string, own: string): void {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(folder, name);
    try {
      if (name === own) continue;
      if (name.endsWith(".tmp")) {
        if (Date.now() - statSync(path).mtimeMs > ATOMIC_TEMP_LEFT_MS) unlinkSync(path);
        continue;
      }
      if (!name.endsWith(".txt")) continue;
      const fd = openSync(path, "r");
      const head = Buffer.alloc(8192);
      const count = readSync(fd, head, 0, head.length, 0);
      closeSync(fd);
      const root = /^[^\n]*\nroot\t([^\n]*)\n/.exec(head.subarray(0, count).toString("utf-8"))?.[1];
      if (root !== undefined) {
        try {
          statSync(root);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") unlinkSync(path);
        }
      }
    } catch {
      // Left for the next walk.
    }
  }
}

/**
 * The notes for one walk of `rootReal`, or a record that reads every file
 * when the walk is not of the project's live tree (no project given), the
 * project is in a synced folder, the notes folder lies inside what this walk
 * reads (`leftOut` says what the walk leaves out, as a path below the root),
 * or a test switch changes what a read returns.
 */
export function openSourceFileRecord(
  projectDir: string | undefined,
  rootReal: string,
  shape: string,
  leftOut: (rel: string) => boolean,
): SourceFileRecord {
  if (projectDir === undefined || process.env.AIDLC_TEST_RAW_LINE_ENDINGS === "1") return READS_EVERY_FILE;
  const aidlc = join(projectDir, "aidlc");
  const engine = join(aidlc, WORKSPACE_ENGINE_DIR);
  if (!isRealFolder(aidlc) || !isRealFolder(engine)) return READS_EVERY_FILE;
  let engineReal: string;
  try {
    engineReal = realpathSync(engine);
  } catch {
    return READS_EVERY_FILE;
  }
  const folder = join(engineReal, NOTES_FOLDER);
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (within(prefix, folder) && !leftOut(folder.slice(prefix.length).split(sep).join("/"))) return READS_EVERY_FILE;
  if (syncServiceHolding(projectDir) !== null) return READS_EVERY_FILE;
  let engineDev: bigint;
  try {
    engineDev = statSync(engineReal, { bigint: true }).dev;
  } catch {
    return READS_EVERY_FILE;
  }
  const name = `${createHash("sha256").update(`${rootReal}\0${shape}`).digest("hex").slice(0, 24)}.txt`;
  const file = join(folder, name);
  const read = isRealFolder(folder) ? readNotes(file, rootReal) : { checked: null, notes: new Map<string, Note>() };
  const checked = read.checked !== null && read.checked.dev === engineDev ? read.checked.moves : null;
  if (checked === false) return READS_EVERY_FILE;
  const notes = read.notes;
  const loaded = notes.size;
  let changed = false;
  let moves: boolean | null = checked;
  let unsaved = false;
  let savedAt = Date.now();
  // A walk that has finished (`whole`) knows every file there is, so the lines
  // of any other go. One that is still going keeps the lines of the files it has
  // not reached, as the file on disk has them now and not as they were when it
  // began: another walk may have saved more since.
  const write = (whole: boolean): void => {
    ensureWorkspaceEngineFolder(projectDir);
    if (!realFolderChain(engineReal, folder)) return;
    moves ??= changeTimeMoves(folder);
    // No answer yet: no walk could use the notes, so none are written and
    // the next save asks again.
    if (moves === null) return;
    const lines = [HEADER, `root\t${rootReal}`, `checked\t${engineDev}\t${moves ? "yes" : "no"}`];
    if (moves) {
      if (!whole) {
        for (const [key, note] of readNotes(file, rootReal).notes) {
          if (!notes.get(key)?.seen) lines.push(noteLine(key, note));
        }
      }
      for (const [key, note] of notes) if (note.seen) lines.push(noteLine(key, note));
    }
    if (whole) sweep(folder, name);
    const body = `${lines.join("\n")}\n`;
    writeFileAtomic(file, `${body}sum\t${createHash("sha256").update(body).digest("hex")}\n`);
  };
  const saveOnTheWay = (): void => {
    if (!unsaved || moves === false || !keepsNotes || isReadOnlyEngineProbe()) return;
    if (Date.now() - savedAt < (testHooks?.saveEveryMs ?? SAVE_EVERY_MS)) return;
    unsaved = false;
    try {
      write(false);
    } catch {
      // The walk goes on: the next save, or the end, writes them.
    }
    savedAt = Date.now();
  };
  const keyOf = (path: string): string | null => {
    const key = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return key === "" || /[\t\n\r]/.test(key) ? null : key;
  };
  const shas = (path: string, afterStat?: () => void): SourceFileShas => {
    if (afterStat !== undefined) return stableFileShas(path, afterStat);
    saveOnTheWay();
    const key = keyOf(path);
    const readBegan = nowNs();
    const before = key === null ? null : identityOf(path);
    if (key === null || before === null || before.dev !== engineDev) return stableFileShas(path);
    const note = notes.get(key);
    if (checked === true && note !== undefined && sameIdentity(note, before)) {
      note.seen = true;
      return note.shas.raw === undefined ? { sha: note.shas.sha } : { sha: note.shas.sha, raw: note.shas.raw };
    }
    const taken = stableFileShas(path);
    const after = identityOf(path);
    if (taken !== null && taken !== "vanished" && after !== null && sameIdentity(before, after) && settled(after, readBegan)) {
      notes.set(key, { ...after, shas: taken, seen: true });
      changed = true;
      unsaved = true;
    } else if (note !== undefined) {
      notes.delete(key);
      changed = true;
    }
    return taken;
  };
  return {
    shas,
    sha256: (path) => {
      const taken = shas(path);
      return taken === null || taken === "vanished" ? null : taken.sha;
    },
    startsWithShebang: (path, size) => {
      const key = keyOf(path);
      const note = key === null ? undefined : notes.get(key);
      if (note?.seen && note.shebang !== undefined) return note.shebang;
      const value = fileStartsWithShebang(path, size);
      if (note?.seen) {
        note.shebang = value;
        changed = true;
      }
      return value;
    },
    keep: () => {
      if (!keepsNotes || isReadOnlyEngineProbe()) return;
      let met = 0;
      for (const note of notes.values()) if (note.seen) met += 1;
      try {
        if (!changed && met === loaded && checked !== null) return;
        write(true);
      } catch {
        // Notes that cannot be written only cost the next walk its reads.
      }
    },
  };
}
