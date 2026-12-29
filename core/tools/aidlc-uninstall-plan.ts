import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { VERSION_ID } from "./aidlc-channel.ts";
import { isGeneratedCompletion, renderCompletion, type Shell } from "./aidlc-completions.ts";
import { sha256File } from "./aidlc-distribution.ts";
import {
  binRoot,
  canonicalPolicyPath,
  commandPath,
  type InstalledRuntimeIntegrity,
  installRoot,
  PLUGIN_CATALOGUE_RECORD,
  pluginCatalogueRoot,
  readWindowsExeCommandMarker,
  versionsRoot,
  WINDOWS_EXE_COMMAND_ASIDE,
  windowsExeCommandPath,
  windowsPosixCommandPath,
  windowsPosixLauncherBodyIsOwned,
} from "./aidlc-install-paths.ts";
import { transactionState } from "./aidlc-transaction.ts";
import { FIRST_PARTY_MARKETPLACE } from "./aidlc-plugin-emit.ts";

export type UninstallPlan = {
  files: Array<{ path: string; expected: string }>;
  directories: string[];
  preserved: string[];
};

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function existsWithoutFollowing(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

// True only when the extensionless Git Bash launcher at `path` is a forwarder
// this installer renders (current OR a historical body). A foreign file, or a
// directory of the same name (readFileSync throws EISDIR), is NOT owned ->
// preserved on uninstall. Ownership is decided by the shared
// windowsPosixLauncherBodyIsOwned predicate, so install and uninstall can never
// disagree about which bodies are ours.
function posixLauncherOwnedByInstaller(path: string): boolean {
  try {
    return windowsPosixLauncherBodyIsOwned(readFileSync(path, "utf-8"));
  } catch {
    return false;
  }
}

export function assertSafeUninstallRoot(candidate = installRoot()): void {
  if (!isAbsolute(candidate) || hasControlCharacter(candidate)) {
    throw new Error("refusing uninstall from an ambiguous install directory");
  }
  const root = canonicalPolicyPath(candidate);
  if (existsWithoutFollowing(root) && !lstatSync(root).isDirectory()) {
    throw new Error(`refusing uninstall from a non-directory: ${root}`);
  }
  const userHome = canonicalPolicyPath(homedir());
  const systemRoots = process.platform === "win32"
    ? ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "LOCALAPPDATA", "APPDATA"]
      .flatMap((key) => process.env[key] ? [canonicalPolicyPath(process.env[key]!)] : [])
    : ["/usr", "/usr/local", "/opt", "/etc", "/var", "/tmp", "/var/tmp", "/bin", "/sbin", "/lib", "/lib64"];
  if (
    root === dirname(root) ||
    within(userHome, root) ||
    systemRoots.some((path) => root.toLowerCase() === path.toLowerCase()) ||
    [".git", ".hg", ".svn"].includes(basename(root).toLowerCase()) ||
    [".git", ".hg", ".svn"].some((name) => existsWithoutFollowing(join(root, name)))
  ) {
    throw new Error(`refusing uninstall from a shared or project directory: ${root}`);
  }
}

function noLinks(path: string, root: string): boolean {
  if (!within(path, root)) return false;
  const parts = relative(root, path).split(sep).filter(Boolean);
  let cursor = root;
  for (let index = 0; index <= parts.length; index++) {
    if (!existsWithoutFollowing(cursor)) return true;
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink() || (index < parts.length && !stat.isDirectory())) return false;
    if (index < parts.length) cursor = join(cursor, parts[index]);
  }
  return true;
}

const SMALL_FILE_BYTES = 1024 * 1024;

function smallRegularFile(path: string): Buffer | null {
  if (!existsWithoutFollowing(path)) return null;
  const stat = lstatSync(path);
  return stat.isFile() && stat.size <= SMALL_FILE_BYTES ? readFileSync(path) : null;
}

// The hash a completion file must still have to be removed: its own bytes when
// they are an untouched AI-DLC render (any release's), else this release's.
function completionExpected(path: string, shell: Shell, root: string): string {
  const own = `sha256:${createHash("sha256").update(renderCompletion(shell)).digest("hex")}`;
  try {
    const bytes = noLinks(path, root) ? smallRegularFile(path) : null;
    if (!bytes) return own;
    const text = bytes.toString("utf-8");
    return Buffer.from(text, "utf-8").equals(bytes) && isGeneratedCompletion(shell, text)
      ? `sha256:${createHash("sha256").update(bytes).digest("hex")}`
      : own;
  } catch {
    return own;
  }
}

// A release plugin folder carries the marker its build wrote, naming the
// plugin and harness of the folder it sits in.
const RELEASE_PLUGIN_MARKER = ".aidlc-plugin-projection.json";
const RELEASE_NAME = /^[a-z][a-z0-9-]*$/;

function realDirectory(path: string): boolean {
  return existsWithoutFollowing(path) && lstatSync(path).isDirectory();
}

function releasePluginFolder(tree: string, plugin: string, harness: string): boolean {
  try {
    const bytes = smallRegularFile(join(tree, RELEASE_PLUGIN_MARKER));
    const marker = bytes && JSON.parse(bytes.toString("utf-8")) as Record<string, unknown> | null;
    return !!marker && typeof marker === "object" && marker.schema === 1 &&
      marker.producer === "aidlc-plugin-build" && marker.plugin === plugin && marker.harness === harness;
  } catch {
    return false;
  }
}

// A file is still what an ownership row recorded: a regular file with the
// recorded bytes and mode (either one left out is not checked).
function ownedFile(path: string, stat: Stats, row: { sha256?: string; mode?: number }): boolean {
  return stat.isFile() &&
    (row.sha256 === undefined || sha256File(path) === row.sha256) &&
    (row.mode === undefined || (stat.mode & 0o777) === row.mode);
}

type Inventory = {
  schemaVersion: 1;
  version: string;
  files: Array<{ path: string; mode: number; sha256: string }>;
};

function inventoryPath(root: string, entry: string): string {
  if (
    !entry || entry.includes("\\") || entry.includes(":") || hasControlCharacter(entry) ||
    isAbsolute(entry) || entry.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("unsafe file path in installed ownership inventory");
  }
  const path = resolve(root, ...entry.split("/"));
  if (path === root || !within(path, root)) {
    throw new Error("installed ownership inventory leaves its version directory");
  }
  return path;
}

function readInventory(
  manifest: Record<string, unknown>,
  field: "installedFiles" | "installedRuntime",
  version: string,
  root: string,
): { inventory: Inventory; path: string; expected: string } | null {
  const metadata = manifest[field] as Record<string, unknown> | undefined;
  if (metadata === undefined) return null;
  const filename = field === "installedFiles" ? "installed-files.json" : "runtime-integrity.json";
  if (
    metadata?.schemaVersion !== 1 || metadata.baseline !== filename ||
    typeof metadata.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/.test(metadata.sha256)
  ) throw new Error(`invalid ${field} ownership metadata for ${version}`);
  const path = join(root, filename);
  if (!noLinks(path, root) || !existsSync(path) || !lstatSync(path).isFile()) {
    throw new Error(`cannot verify the ${field} ownership inventory for ${version}`);
  }
  const bytes = readFileSync(path);
  const expected = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (expected !== metadata.sha256) {
    throw new Error(`cannot verify the ${field} ownership inventory for ${version}`);
  }
  const inventory = JSON.parse(bytes.toString("utf-8")) as Inventory;
  if (inventory.schemaVersion !== 1 || inventory.version !== version || !Array.isArray(inventory.files)) {
    throw new Error(`invalid installed file inventory for ${version}`);
  }
  checkInventoryRows(inventory.files, field === "installedFiles" ? root : join(root, "runtime"), version);
  return { inventory, path, expected };
}

// Every row of an ownership inventory names one distinct safe path under
// fileRoot, with a mode and a sha256; throws at the first that does not.
function checkInventoryRows(rows: Inventory["files"], fileRoot: string, version: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      !row || typeof row.path !== "string" || !Number.isInteger(row.mode) ||
      row.mode < 0 || row.mode > 0o777 ||
      typeof row.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/.test(row.sha256)
    ) throw new Error(`invalid installed file entry for ${version}`);
    const file = inventoryPath(fileRoot, row.path);
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) throw new Error(`duplicate installed file entry for ${version}`);
    seen.add(key);
  }
}

// Unowned paths are named by whoever wrote them, and an agent may read this
// output. Show each JSON-escaped and bounded, as doctor does for repository
// names, so a name carrying newlines or instruction-shaped text stays data.
const LISTED_UNOWNED_PATHS = 20;
const UNOWNED_PATH_CHARS = 240;

export function untrustedPathList(paths: readonly string[]): string[] {
  const shown = paths.slice(0, LISTED_UNOWNED_PATHS).map((path) =>
    JSON.stringify(path.length > UNOWNED_PATH_CHARS ? `${path.slice(0, UNOWNED_PATH_CHARS)}...` : path)
  );
  const more = paths.length - shown.length;
  return more > 0 ? [...shown, `(and ${more} more)`] : shown;
}

// The record the last plugin catalogue refresh wrote; null when there is none,
// or a row is not a valid inventory row.
export function readPluginCatalogueRecord(): InstalledRuntimeIntegrity | null {
  const root = resolve(installRoot());
  const catalogue = resolve(pluginCatalogueRoot());
  try {
    const path = join(catalogue, PLUGIN_CATALOGUE_RECORD);
    const bytes = noLinks(path, root) && realDirectory(catalogue) ? smallRegularFile(path) : null;
    const record = bytes && JSON.parse(bytes.toString("utf-8")) as InstalledRuntimeIntegrity | null;
    if (
      record?.schemaVersion !== 1 || typeof record.version !== "string" ||
      !VERSION_ID.test(record.version) || !Array.isArray(record.files)
    ) return null;
    checkInventoryRows(record.files, catalogue, record.version);
    return record;
  } catch {
    return null;
  }
}

// What in the plugin catalogue is AI-DLC's: each recorded file that still
// matches, and the record. Anything else there stays, and a catalogue without
// a record is kept whole. Uninstall and the catalogue refresh both ask this.
export function pluginCatalogueOwnership(): UninstallPlan {
  const root = resolve(installRoot());
  const catalogue = resolve(pluginCatalogueRoot());
  const owned: UninstallPlan = { files: [], directories: [], preserved: [] };
  if (!existsWithoutFollowing(catalogue)) return owned;
  const record = readPluginCatalogueRecord();
  if (!record || !noLinks(catalogue, root) || !realDirectory(catalogue)) {
    owned.preserved.push(catalogue);
    return owned;
  }
  const rows = new Map(record.files.map((row) => [inventoryPath(catalogue, row.path), row]));
  const recordPath = join(catalogue, PLUGIN_CATALOGUE_RECORD);
  const visit = (directory: string): void => {
    owned.directories.push(directory);
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      const row = rows.get(path);
      if (stat.isDirectory()) visit(path);
      else if (path === recordPath && ownedFile(path, stat, {})) owned.files.push({ path, expected: sha256File(path) });
      else if (row && ownedFile(path, stat, row)) owned.files.push({ path, expected: row.sha256 });
      else owned.preserved.push(path);
    }
  };
  visit(catalogue);
  return owned;
}

/**
 * The person's answers and AI-DLC's say-once marks and records in the install
 * root, by name. Uninstall keeps them for a reinstall and --purge removes them.
 * A file AI-DLC writes into the root by itself and leaves off this list is
 * reported as one it did not install. The Windows plan check and its scheduler
 * read the same list.
 */
export const INSTALL_ROOT_ANSWERS = [
  "aidlc.settings.json", "update-check.json", "pins.json", "default-harness", "channel",
  "kiro-ide-workflows", "kiro-cli-workflows", "kiro-ide-settings-error-told", "kiro-ide-terminal",
  "kiro-ide-terminal-dropped", "kiro-ide-terminal-warned", "kiro-ide-terminal-shell",
] as const;

// `keepUnverifiedVersions`: uninstall goes through on a version whose ownership
// inventory cannot be verified, keeping and listing that version as it does one
// with no manifest; prune still stops on it.
export function buildUninstallPlan(
  purge: boolean,
  options: { keepUnverifiedVersions?: boolean } = {},
): UninstallPlan {
  assertSafeUninstallRoot();
  const root = resolve(installRoot());
  const command = resolve(commandPath());
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const preserved = new Set<string>();
  const addParents = (file: string): void => {
    for (let dir = dirname(file); within(dir, root); dir = dirname(dir)) {
      directories.add(dir);
      if (dir === root) break;
    }
  };
  const addFile = (path: string, expected?: string, mode?: number): void => {
    if (!noLinks(path, root)) {
      preserved.add(path);
      return;
    }
    if (!existsWithoutFollowing(path)) return;
    if (!ownedFile(path, lstatSync(path), { sha256: expected, mode })) {
      preserved.add(path);
      return;
    }
    files.set(path, expected ?? sha256File(path));
    addParents(path);
  };
  const scanRemaining = (directory: string): void => {
    if (!noLinks(directory, root)) {
      preserved.add(directory);
      return;
    }
    if (!existsWithoutFollowing(directory)) return;
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      if (!files.has(directory)) preserved.add(directory);
      return;
    }
    directories.add(directory);
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const child = lstatSync(path);
      if (child.isDirectory() && !child.isSymbolicLink()) scanRemaining(path);
      else if (!files.has(path)) preserved.add(path);
    }
  };

  // A version installed before full file inventories existed records only its
  // runtime. The plugin folders its release unpacked beside it carry that
  // release's marker, so they go with the version; anything else stays.
  const addReleasePluginFolders = (version: string): void => {
    const plugins = join(version, "plugins");
    if (!noLinks(plugins, root) || !realDirectory(plugins)) return;
    const addTree = (directory: string): void => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (stat.isDirectory()) addTree(path);
        else if (stat.isFile()) addFile(path);
      }
    };
    // The one catalogue the release's plugins share sits in dot folders beside
    // them; a catalogue whose every entry is one of the release's own marked
    // folders goes with the version, and any other file there stays.
    const releaseCatalogue = (path: string): boolean => {
      try {
        const bytes = smallRegularFile(path);
        const catalogue = bytes && JSON.parse(bytes.toString("utf-8")) as { name?: unknown; plugins?: unknown } | null;
        if (!catalogue || catalogue.name !== FIRST_PARTY_MARKETPLACE) return false;
        const entries = catalogue.plugins;
        return Array.isArray(entries) && entries.length > 0 && entries.every((entry) => {
          const source = (entry as { source?: unknown } | null)?.source;
          const match = typeof source === "string" ? /^\.\/([^/]+)\/([^/]+)$/.exec(source) : null;
          return !!match && RELEASE_NAME.test(match[1]) && RELEASE_NAME.test(match[2]) &&
            realDirectory(join(plugins, match[1], match[2])) &&
            releasePluginFolder(join(plugins, match[1], match[2]), match[1], match[2]);
        });
      } catch {
        return false;
      }
    };
    const addCatalogues = (directory: string): void => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (stat.isDirectory()) addCatalogues(path);
        else if (stat.isFile() && name === "marketplace.json" && releaseCatalogue(path)) addFile(path);
      }
    };
    for (const folder of readdirSync(plugins)) {
      const catalogueRoot = join(plugins, folder);
      if (folder.startsWith(".") && noLinks(catalogueRoot, root) && realDirectory(catalogueRoot)) addCatalogues(catalogueRoot);
    }
    for (const plugin of readdirSync(plugins)) {
      const pluginRoot = join(plugins, plugin);
      if (!RELEASE_NAME.test(plugin) || !realDirectory(pluginRoot)) continue;
      for (const harness of readdirSync(pluginRoot)) {
        const tree = join(pluginRoot, harness);
        if (RELEASE_NAME.test(harness) && realDirectory(tree) && releasePluginFolder(tree, plugin, harness)) {
          addTree(tree);
        }
      }
    }
  };

  const versions = resolve(versionsRoot());
  if (existsWithoutFollowing(versions)) {
    if (!noLinks(versions, root) || !lstatSync(versions).isDirectory()) {
      preserved.add(versions);
    } else {
      directories.add(versions);
      for (const name of readdirSync(versions)) {
        const version = join(versions, name);
        if (!VERSION_ID.test(name) || !noLinks(version, root) || !lstatSync(version).isDirectory()) {
          preserved.add(version);
          continue;
        }
        const manifestPath = join(version, "version.json");
        if (!noLinks(manifestPath, root) || !existsSync(manifestPath) || !lstatSync(manifestPath).isFile()) {
          preserved.add(version);
          continue;
        }
        const manifestBytes = readFileSync(manifestPath);
        const manifestExpected = `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`;
        // An unreadable manifest is no ownership evidence: keep the version
        // for review, exactly like a manifest whose identity does not match.
        let manifest: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(manifestBytes.toString("utf-8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            manifest = parsed as Record<string, unknown>;
          }
        } catch {
          manifest = null;
        }
        if (manifest?.schemaVersion !== 1 || manifest.version !== name) {
          preserved.add(version);
          continue;
        }
        let full: ReturnType<typeof readInventory>;
        let inventory: ReturnType<typeof readInventory>;
        try {
          full = readInventory(manifest, "installedFiles", name, version);
          inventory = full ?? readInventory(manifest, "installedRuntime", name, version);
        } catch (error) {
          if (!options.keepUnverifiedVersions) throw error;
          preserved.add(version);
          continue;
        }
        if (!inventory) {
          preserved.add(version);
          continue;
        }
        const fileRoot = full ? version : join(version, "runtime");
        for (const row of inventory.inventory.files) {
          addFile(inventoryPath(fileRoot, row.path), row.sha256, row.mode);
        }
        if (!full) {
          const executable = process.platform === "win32" ? "aidlc.exe" : "aidlc";
          const executablePath = join(version, executable);
          const executableHash = noLinks(executablePath, root) && existsSync(executablePath) &&
              lstatSync(executablePath).isFile()
            ? sha256File(executablePath)
            : null;
          const assets = Array.isArray(manifest.assets) ? manifest.assets : [];
          const binary = assets.find((asset) =>
            asset && typeof asset.name === "string" && asset.name.startsWith("aidlc-") &&
            asset.kind === "binary" && typeof asset.sha256 === "string" &&
            /^[a-f0-9]{64}$/.test(asset.sha256) &&
            executableHash === `sha256:${asset.sha256}`
          );
          if (binary) addFile(executablePath, `sha256:${binary.sha256}`);
          addReleasePluginFolders(version);
        }
        addFile(inventory.path, inventory.expected);
        addFile(manifestPath, manifestExpected);
        scanRemaining(version);
      }
    }
  }

  const catalogue = pluginCatalogueOwnership();
  for (const { path, expected } of catalogue.files) {
    files.set(path, expected);
    addParents(path);
  }
  for (const directory of catalogue.directories) directories.add(directory);
  for (const path of catalogue.preserved) preserved.add(path);

  const known = [
    "active-version", "active-executable", "rollback-version", "aidlc-shim.ps1", "windows-path.json", "launcher-sha256",
    ...(purge ? INSTALL_ROOT_ANSWERS : []),
  ];
  for (const name of known) addFile(join(root, ...name.split("/")));
  for (const [shell, name] of Object.entries({
    bash: "aidlc.bash", zsh: "_aidlc", fish: "aidlc.fish", powershell: "aidlc.ps1",
  })) {
    const path = join(root, "completions", name);
    addFile(path, completionExpected(path, shell as Shell, root));
  }
  if (existsWithoutFollowing(command)) {
    const stat = lstatSync(command);
    const parent = resolve(binRoot());
    if (
      noLinks(dirname(command), parent) &&
      (stat.isFile() || (process.platform !== "win32" && stat.isSymbolicLink()))
    ) {
      files.set(command, transactionState(command));
      if (within(command, root)) addParents(command);
    } else {
      preserved.add(command);
    }
  }
  // The extensionless Git Bash launcher on Windows lives beside aidlc.cmd in
  // bin/. It is an ordinary file (not part of the launch chain), so removing
  // it needs no special ordering. Only plan it for removal when it is
  // installer-owned (content matches the forwarder we render); a foreign or
  // user-authored bin/aidlc, or a directory of that name, is left in
  // `preserved` rather than silently deleted. Without listing it here the
  // owned file would be swept into `preserved` by the bin-directory scan below
  // and left behind on uninstall.
  //
  // bin/ can sit OUTSIDE installRoot() when AIDLC_BIN_DIR is set, so ownership
  // is checked against binRoot() (the launcher's own parent) exactly like the
  // aidlc.cmd block above — addFile()'s noLinks(_, installRoot) gate would
  // wrongly route an out-of-tree launcher to `preserved`. We insert into
  // `files` directly and only `addParents` when the file is within installRoot.
  const posixCommand = windowsPosixCommandPath();
  if (posixCommand !== null && existsWithoutFollowing(posixCommand)) {
    const resolved = resolve(posixCommand);
    const stat = lstatSync(resolved);
    if (
      noLinks(dirname(resolved), resolve(binRoot())) &&
      stat.isFile() &&
      posixLauncherOwnedByInstaller(resolved)
    ) {
      files.set(resolved, transactionState(resolved));
      if (within(resolved, root)) addParents(resolved);
    } else {
      preserved.add(resolved);
    }
  }
  // bin\aidlc.exe when it is the copy AI-DLC wrote (the marker's sha256), and
  // the replaced copies renamed aside beside it; another aidlc.exe is kept.
  const exe = windowsExeCommandPath();
  const exeBin = exe === null ? null : dirname(resolve(exe));
  if (exeBin !== null && existsWithoutFollowing(exeBin) && noLinks(exeBin, resolve(binRoot()))) {
    const marker = readWindowsExeCommandMarker();
    for (const name of readdirSync(exeBin)) {
      const path = join(exeBin, name);
      if (name !== "aidlc.exe" && !WINDOWS_EXE_COMMAND_ASIDE.test(name)) continue;
      const state = lstatSync(path).isFile() ? transactionState(path) : null;
      if (state !== null && (name !== "aidlc.exe" || state === marker)) {
        files.set(path, state);
        if (within(path, root)) addParents(path);
      } else {
        preserved.add(path);
      }
    }
  }
  for (const folder of ["completions", "reservations", "bin"]) {
    const path = join(root, folder);
    if (existsWithoutFollowing(path) && noLinks(path, root) && lstatSync(path).isDirectory()) {
      directories.add(path);
      for (const name of readdirSync(path)) {
        const file = join(path, name);
        if (!files.has(file) && file !== command) preserved.add(file);
      }
    }
  }
  directories.add(root);
  const keptSettings = new Set<string>(INSTALL_ROOT_ANSWERS);
  for (const directory of directories) {
    if (within(directory, versions)) continue;
    if (!noLinks(directory, root)) {
      preserved.add(directory);
      continue;
    }
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (files.has(path) || directories.has(path) ||
        (!purge && directory === root && keptSettings.has(name))) continue;
      preserved.add(path);
    }
  }
  const priority = (path: string): number =>
    path === command || dirname(path) === root
      ? 3
      : ["aidlc", "aidlc.exe", "version.json", "installed-files.json", PLUGIN_CATALOGUE_RECORD].includes(basename(path))
      ? 2
      : 0;
  return {
    files: [...files].map(([path, expected]) => ({ path, expected }))
      .sort((a, b) => priority(a.path) - priority(b.path) || a.path.localeCompare(b.path)),
    directories: [...directories].sort((a, b) => b.length - a.length || a.localeCompare(b)),
    preserved: [...preserved].sort(),
  };
}
