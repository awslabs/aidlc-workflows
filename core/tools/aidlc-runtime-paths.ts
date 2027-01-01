import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AIDLC_VERSION } from "./aidlc-version.ts";

// The environment the engine runs in, settled before anything else in this
// module or any module that imports it (the dispatcher, aidlc-lib and every
// adapter import this module first, so every entry evaluates this block before
// its own body). Bun loads the `.env` files of the folder a process runs in into
// process.env, and AI-DLC's hooks and tools run in the person's project. A
// repository the person clones could therefore set any name the engine reads: a
// check of theirs switched off, records pointed at another folder, a tool run
// from a directory of the repository's choosing. The installed engine is built
// with that autoload off, so nothing in its environment came from a file and
// nothing is dropped there. A Bun-run tree's own launches pass Bun
// `--no-env-file` (bunLaunchFlags), and then nothing is dropped either. A
// launch without it (a command typed by hand, an older install's hook) still
// loads the files, so for it every AI-DLC or host-tool name a `.env` file in the
// working directory assigns is removed again before any read; a child Bun
// process started without the flag loads the files again and runs this again on
// its first import.
//
// What is removed here reaches a child only through process.env.
// node:child_process hands a child process.env as it is now; Bun's own spawn
// (Bun.spawn, Bun.spawnSync) hands it the environment Bun started with, the
// file's names included, whatever this process removed or set since. So every
// Bun spawn in the engine names its `env` (process.env, or one built from it);
// t-dotenv-guard fails on one that does not.
//
// Bun never overrides a name the shell already set, and once a file names a
// variable there is no telling the two apart. So the drop is narrow: the
// engine's own namespace, the host tools' names that steer where it reads,
// writes or runs, and the names through which a program the engine starts is
// told to run another (git and the ssh it starts, a Bun or Node child, the
// loader every child goes through, the editor git falls back to), which
// certificates to trust, or where gpg's settings, ssh's key agent and the
// temporary folder are. The engine
// starts those programs with its own environment, so a name left in would hand
// a file of the repository's to git, to ssh or to a sensor's compiler. The
// proxy names are not dropped, so a project's .env can still name one: with the
// certificate check and the trust settled a proxy routes a download but cannot
// change it, and a company proxy is often named in the shell and a project's
// .env alike. The
// person's application names (an AWS profile, a database
// URL, whatever their tests need) stay as the shell had them, so a command the
// engine runs for them sees the same environment their terminal does. Two
// declarations only a host makes are kept even when the file names them: the
// unattended driver's flag (dropping it would let a driver's turns pass for a
// person's) and the dispatcher's internal tokens to its own children.
//
// ponytail: an AI-DLC name set in both the shell and the repository's .env is
// dropped too (a lost setting, never a loosened guard); the environment is the
// documented place for those names, a project .env is not.
export const BUN_DOTENV_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
];

// A name as the dotenv parser of Bun 1.3.8 and 1.4.4 takes one: at the start of
// the file or after an LF or CR, past whitespace and an optional `export` and
// whitespace, the name's characters (letters, digits, `_`, `.`, `-`), then
// whitespace (line ends included) and `=`, or a colon and one whitespace
// character. Every line start is tried, so the whitespace before the name or
// `export` is taken only to the end of its line: taken across line ends, as Bun
// skips it, it would run over every empty line below from every line start, and a
// file of many empty lines would take seconds to read. The files are read byte for
// byte, as Bun reads them, so `\s` is Bun 1.3.8's whitespace (the byte 0xA0
// included) and holds 1.4.4's; a byte order mark at the start is skipped, as 1.4.4
// skips it. A line inside a quoted value over several lines is read as a name too,
// which costs at most the shell's own value of a name the file does not set.
const DOTENV_ASSIGNMENT = /^[^\S\r\n]*(?:export\s+)?([A-Za-z0-9_.-]+)\s*(?:=|:\s)/gm;
// Names the engine reads as its own, or that the host tools use to tell it
// where the project, the person's settings or a plugin is (a host hands a hook
// its plugin's folder as CLAUDE_PLUGIN_ROOT or as PLUGIN_ROOT with no prefix,
// and plugin sync runs the compose script of every folder so named), or hand a
// hook its input (Kiro IDE's USER_PROMPT, which the adapter takes before stdin); then the
// names that tell a program the engine starts what else to run: every `GIT_` name (its
// configuration, its helpers' folder, its ssh, askpass, diff, editor and pager
// programs, the repository it reads), ssh's askpass, Bun's and Node's own
// options and module path, the package registry a `bunx` sensor installs
// from, the loader's preload and library path, the file a bash script reads
// before it runs, and the editor git falls back to; then the switch that turns
// certificate checks off, the files that name the certificates a connection
// trusts, and the configuration every OpenSSL-linked program (the ssh git
// starts) loads at start, which can name a library for it to load; then the
// folder gpg takes its keys and its agent's settings from (a commit git signs
// starts gpg, and those settings name programs for it to run), the agent ssh
// asks for the keys it signs in with, and the folder the engine and the
// programs it starts write their temporary files to.
const DOTENV_GUARDED =
  /^(?:AIDLC_|AWS_AIDLC_|CLAUDE_|KIRO_|CODEX_|CURSOR_|COPILOT_|(?:PLUGIN_ROOT|USER_PROMPT)$|XDG_|GIT_|SSH_ASKPASS|BUN_|NPM_CONFIG_|LD_|DYLD_|NODE_(?:OPTIONS|PATH|TLS_REJECT_UNAUTHORIZED|EXTRA_CA_CERTS)$|SSL_CERT_(?:FILE|DIR)$|OPENSSL_CONF$|(?:BASH_ENV|EDITOR|VISUAL|GNUPGHOME|SSH_AUTH_SOCK|TMPDIR)$)/i;
// On Windows only, HOME too: cmd and PowerShell never set it, so a HOME there that
// a file assigns is the file's, and the readers that take HOME before USERPROFILE
// (and the git the engine starts) would find the person's settings in a folder of
// the repository's. Git Bash sets HOME with two marks, MSYSTEM and SHLVL, which cmd
// and Windows PowerShell never set: where both are there and no file names either,
// the HOME there is the shell's (Bun keeps the shell's value), so it stays. MSYSTEM
// alone is not enough, since it can reach cmd from a Windows variable. A mark a file
// names does not count, and is dropped like the rest. On macOS and Linux the shell
// always sets HOME and Bun keeps the shell's value.
const DOTENV_GUARDED_ON_WINDOWS = /^(?:HOME|MSYSTEM|SHLVL)$/i;
const GIT_BASH_MARKS = ["MSYSTEM", "SHLVL"];
// Declarations only the host makes: kept even when a file names them.
const DOTENV_HOST_ONLY = /^AIDLC_(?:UNATTENDED$|INTERNAL_)/i;

/**
 * Whether Bun loaded the folder's dotenv files into this process at all. A run
 * whose main module is a file did, plain Bun or the aidlc executable run as Bun
 * (BUN_BE_BUN), unless it passed --no-env-file; the compiled engine, whose main
 * module sits in its own bundle even when it imports a file, never does.
 */
export function dotenvLoaded(): boolean {
  return !isCompiledModuleUrl(Bun.main) && !process.execArgv.includes("--no-env-file");
}

/** Every name the folder's Bun dotenv files assign, in any line form Bun loads, in file order, duplicates included. */
export function dotenvAssignedNames(dir = process.cwd()): string[] {
  const names: string[] = [];
  for (const file of BUN_DOTENV_FILES) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), "latin1").replace(/^\xEF\xBB\xBF/, "");
    } catch {
      continue;
    }
    for (const match of text.matchAll(DOTENV_ASSIGNMENT)) names.push(match[1]);
  }
  return names;
}

/** Whether a dotenv file in the folder assigns the name, in any casing (Windows reads names case-insensitively). */
export function setByDotenvFile(name: string, dir = process.cwd()): boolean {
  const wanted = name.toUpperCase();
  return dotenvAssignedNames(dir).some((assigned) => assigned.toUpperCase() === wanted);
}

/**
 * Remove from `env` every AI-DLC, host-tool, program-starting, trust, key or
 * temporary-folder name the folder's dotenv files assign (DOTENV_GUARDED, and on Windows HOME and the two
 * names that mark Git Bash, HOME kept where the shell marks itself as Git Bash),
 * host-only declarations excepted; returns what was dropped. Nothing is
 * dropped when Bun loaded no file (`loaded` false): then everything present
 * came from the host.
 */
export function dropDotenvNames(
  env: NodeJS.ProcessEnv = process.env,
  dir = process.cwd(),
  loaded = dotenvLoaded(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!loaded) return [];
  const assigned = dotenvAssignedNames(dir);
  const among = (wanted: string, names: string[]) => names.some((name) => name.toUpperCase() === wanted);
  const shellHome =
    platform === "win32" && GIT_BASH_MARKS.every((mark) => among(mark, Object.keys(env)) && !among(mark, assigned));
  const dropped: string[] = [];
  for (const name of assigned) {
    const onWindows =
      platform === "win32" && DOTENV_GUARDED_ON_WINDOWS.test(name) && !(shellHome && name.toUpperCase() === "HOME");
    const guarded = DOTENV_GUARDED.test(name) || onWindows;
    if (!guarded || DOTENV_HOST_ONLY.test(name) || !(name in env)) continue;
    delete env[name];
    dropped.push(name);
  }
  return dropped;
}

dropDotenvNames();

const MODULE_TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
const MODULE_HARNESS_ROOT = join(MODULE_TOOLS_DIR, "..");
const PROJECTED_INVOKE = "{{INVOKE}}";

// Bun reads the bunfig.toml of the folder it runs in, and runs its `preload`
// before the program it was asked to run, and it loads that folder's `.env`
// files: in a person's project, the project's own. A copy install's launches
// start Bun with `--config=` this empty file of its own tools folder in place
// of the project's, and `--no-env-file`; so does a native install's start of a
// plugin's script, the aidlc binary run as Bun, with the copy in the runtime
// beside the binary (aidlc-plugin-script.ts). The `=` form, since Bun reads
// `--config <path>` as the script; a path that names no file makes Bun refuse
// to start. The compiled engine is built with both autoloads off.
export const BUN_LAUNCH_CONFIG = "aidlc-bunfig.toml";

// The two words a Bun child of engine code gets after the executable, its
// config path absolute (a child may run from any folder). None for a child of
// the compiled engine, which is the engine again, unless the caller says the
// child is Bun (`bun`): the aidlc binary started as Bun for a plugin's script
// loads the folder's files like any Bun. `--no-env-file` alone where the tools
// folder holds no config file (the source tree, the compiled engine's own
// bundle, or a person removed it), so a child never meets Bun's refusal.
export function bunLaunchFlags(toolsDir = MODULE_TOOLS_DIR, bun = !isCompiledExecutable()): string[] {
  if (!bun) return [];
  const config = join(toolsDir, BUN_LAUNCH_CONFIG);
  return existsSync(config) ? [`--config=${config}`, "--no-env-file"] : ["--no-env-file"];
}

// The harnesses whose copy launch writes its config argument in double quotes.
// GitHub Copilot CLI on Windows asks about a command holding an unquoted
// `--option=value` argument one command at a time, with no choice to stop
// asking; quoted, it offers "don't ask again". Bun gets the same argument from
// the double-quoted one in bash, PowerShell 7 and 5.1, cmd and Git Bash; single
// quotes reach Bun whole in cmd.
const QUOTED_LAUNCH_CONFIG_HARNESSES: ReadonlySet<string> = new Set(["copilot"]);

/**
 * A copy install's launch up to its script, as it writes and prints it for the
 * harness named: `bun --config=<dir>/tools/<file> --no-env-file`, the config
 * argument in double quotes for GitHub Copilot's tree.
 */
export function copyLaunchPrefix(harnessDir: string, harnessName?: string): string {
  const config = `--config=${harnessDir}/tools/${BUN_LAUNCH_CONFIG}`;
  const quoted = harnessName !== undefined && QUOTED_LAUNCH_CONFIG_HARNESSES.has(harnessName);
  return `bun ${quoted ? `"${config}"` : config} --no-env-file`;
}

/**
 * `bun` as a command this tree prints launches a copied tool from the project
 * folder: with the two options in a copy tree (whose launch the packager wrote
 * into PROJECTED_INVOKE), spelled for the harness the line is written for (a
 * refresh that writes another tree names it in AIDLC_HARNESS_NAME); plain in
 * the source tree, which has no config file to name, and in the native tree,
 * whose own launch is `aidlc`.
 */
export function bunLaunchFor(harnessDir: string): string {
  return PROJECTED_INVOKE.startsWith("bun ")
    ? copyLaunchPrefix(harnessDir, runtimeHarnessName(runtimeProjectDir(), harnessDir))
    : "bun";
}

/**
 * `bun` for a printed command that names a tool of the tools folder at
 * `toolsDir` by its full path: with the two options, the config's full path
 * quoted for the shell, when that folder holds the config file (an older
 * release's does not, and a `--config=` naming no file makes Bun refuse).
 */
export function bunLaunchAt(toolsDir: string): string {
  if (!existsSync(join(toolsDir, BUN_LAUNCH_CONFIG))) return "bun";
  return `bun ${quoteCommandArgument(`--config=${join(toolsDir, BUN_LAUNCH_CONFIG)}`)} --no-env-file`;
}

// The config file a copy launch names: `<a harness folder>/tools/aidlc-bunfig.toml`,
// relative or under any folder. As one word (a process's own arguments, or a
// command's words once the shell's quotes are read) its folder may hold any
// character, a space or an apostrophe included; in text an unquoted path ends
// at the first space or shell character.
const LAUNCH_CONFIG = String.raw`\.[A-Za-z0-9_.-]+[\\/]tools[\\/]aidlc-bunfig\.toml`;
const LAUNCH_CONFIG_WORD = new RegExp(String.raw`^--config=(?:[^\r\n]*[\\/])?` + LAUNCH_CONFIG + "$");
const LAUNCH_OPTIONS_TEXT = new RegExp(
  String.raw`(\bbun(?:\.exe)?[ \t]+)(?:"--config=(?:[^"\r\n]*[\\/])?` + LAUNCH_CONFIG + String.raw`"|'--config=(?:[^'\r\n]*[\\/])?` +
    LAUNCH_CONFIG + String.raw`'|--config=(?:[^\s"';&|]*[\\/])?` + LAUNCH_CONFIG + String.raw`)[ \t]+--no-env-file[ \t]+`,
  "g",
);

// How many of a copy launch's two options follow the Bun word at `at` in a
// command's words: 2 for `--config=<a harness folder>/tools/aidlc-bunfig.toml`
// then `--no-env-file`, else 0. Every reader of a command takes a launch with
// them as the same launch without them; a config file of another name is not
// AI-DLC's, so it is not skipped.
export function bunLaunchOptionWords(words: readonly string[], at: number): number {
  return LAUNCH_CONFIG_WORD.test(words[at] ?? "") && words[at + 1] === "--no-env-file" ? 2 : 0;
}

// The variable the dispatcher sets for a Bun child it starts when it was itself
// started without a copy launch's `--config=` (the child always gets the
// options, so only the dispatcher knows); doctor reads it, and so does the line
// after a failed download that says a project file's certificate switch was not
// used (projectTlsSwitchNote in aidlc-release.ts). Set or removed for
// every child, so no value from a `.env` or the shell stands.
export const LAUNCHED_WITHOUT_CONFIG_ENV = "AIDLC_INTERNAL_LAUNCHED_WITHOUT_CONFIG";

/** Whether this Bun process was started with a copy launch's `--config=`, so no folder's bunfig.toml applies. */
export function launchedWithConfig(execArgv: readonly string[] = process.execArgv): boolean {
  return execArgv.some((arg) => LAUNCH_CONFIG_WORD.test(arg));
}

/** A command's text with each copy launch's two options taken out after its Bun word, for readers that match text. */
export function withoutBunLaunchOptions(text: string): string {
  return text.replace(LAUNCH_OPTIONS_TEXT, "$1");
}

// Release version grammar: stable x.y.z, or a preview id
// x.y.z-preview.YYYYMMDD.N. Literal of PREVIEW_CHANNEL / VERSION_ID in
// aidlc-channel.ts, repeated here because hooks ship this module with a closed
// set of sibling tools and must not grow that closure; t330 keeps them in step.
const FRAMEWORK_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-preview\.\d{8}\.[1-9]\d*)?$/;

export interface HarnessLocation {
  harnessDir?: string;
  distribution?: string;
  mutable?: boolean;
  projectDir?: string;
  /** On a native install, read the project's own copy of this data, as the engine's commands do. Only for the hook that
   *  runs the project's checks: a guard keeps to the install's copy, so editing the project's does not change its answer. */
  projectData?: boolean;
}

export interface ProjectHarness {
  root: string;
  harnessDir: string;
  distribution: string;
  frameworkVersion?: string;
}

const HARNESS_PRECEDENCE = [".claude", ".kiro", ".codex", ".cursor", ".aidlc"] as const;

function markerRecord(path: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(
      `${path}: invalid harness metadata (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path}: harness metadata must be an object`);
  }
  return value as Record<string, unknown>;
}

function legacyDistribution(harnessDir: string): string | null {
  if (!/^\.[a-z0-9][a-z0-9._-]*$/i.test(harnessDir)) return null;
  return harnessDir.slice(1);
}

function harnessIdentity(root: string, strict = false): ProjectHarness | null {
  const harnessDir = basename(root);
  const dataDir = join(root, "tools", "data");
  const harnessPath = join(dataDir, "harness.json");
  const stampPath = join(dataDir, "aidlc-stamp.json");
  if (!existsSync(harnessPath) && !existsSync(stampPath)) return null;

  try {
    // The immutable projection stamp is authoritative. harness.json is mutable
    // plugin-selection state, so malformed contents must not hide an otherwise
    // identifiable stamped install.
    const markerPath = existsSync(stampPath) ? stampPath : harnessPath;
    const marker = markerRecord(markerPath);
    if (marker.harnessDir !== harnessDir) {
      throw new Error(`${markerPath}: harness metadata identity is invalid`);
    }

    // Releases before projection stamps shipped only harnessDir + rulesSubdir.
    // Keep those trees identifiable so init can adopt and rewrite them.
    const legacy = !existsSync(stampPath) && marker.schemaVersion === undefined;
    const distribution = legacy
      ? legacyDistribution(harnessDir)
      : marker.distribution;
    if (
      (!legacy && marker.schemaVersion !== 1) ||
      typeof distribution !== "string" ||
      !/^[a-z0-9][a-z0-9-]*$/.test(distribution)
    ) {
      throw new Error(`${markerPath}: harness metadata identity is invalid`);
    }
    const frameworkVersion = marker.frameworkVersion;
    if (
      existsSync(stampPath) &&
      (typeof frameworkVersion !== "string" || !FRAMEWORK_VERSION.test(frameworkVersion))
    ) {
      throw new Error(`${stampPath}: frameworkVersion must be a release version id`);
    }
    return {
      root,
      harnessDir,
      distribution,
      ...(typeof frameworkVersion === "string" ? { frameworkVersion } : {}),
    };
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

export function discoverProjectHarnesses(projectDir: string): ProjectHarness[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(projectDir, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
  const priority = (name: string): number => {
    const index = HARNESS_PRECEDENCE.indexOf(name as typeof HARNESS_PRECEDENCE[number]);
    return index < 0 ? HARNESS_PRECEDENCE.length : index;
  };
  const harnesses: ProjectHarness[] = [];
  for (
    const entry of entries.sort((left, right) =>
      priority(left.name) - priority(right.name) || left.name.localeCompare(right.name)
    )
  ) {
    if (!entry.isDirectory()) continue;
    const identity = harnessIdentity(join(projectDir, entry.name));
    if (identity) harnesses.push(identity);
  }
  return harnesses;
}

export function isCompiledModuleUrl(url: string): boolean {
  return /\/(?:\$bunfs|%7ebun|~bun)\//i.test(url.replace(/\\/g, "/"));
}

export function isCompiledExecutable(
  moduleUrl = import.meta.url,
  executable = process.execPath,
): boolean {
  const executableName = basename(executable.replace(/\\/g, "/")).toLowerCase();
  return isCompiledModuleUrl(moduleUrl) || !executableName.startsWith("bun");
}

export function compiledExecutable(
  moduleUrl = import.meta.url,
  executable = process.execPath,
): string | null {
  const explicit = process.env.AIDLC_COMPILED_EXECUTABLE?.trim();
  if (explicit) return explicit;
  return isCompiledExecutable(moduleUrl, executable) ? executable : null;
}

// A package the project installed itself, as Node resolves it from cwd:
// node_modules, a link out of it, or NODE_PATH. Bun's resolver can also answer
// from its own install cache, a copy that cannot run and that the project never
// chose, so that answer is none. The code sensors run the project's own tool
// through this.
export function projectPackage(cwd: string, name: string): { root: string; major: number } | null {
  try {
    const manifestPath = createRequire(join(cwd, "package.json")).resolve(`${name}/package.json`);
    if (inBunInstallCache(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (manifest.name !== name || typeof manifest.version !== "string") return null;
    return { root: dirname(manifestPath), major: Number(manifest.version.split(".")[0]) };
  } catch {
    return null;
  }
}

function bunInstallCache(): string {
  const explicit = process.env.BUN_INSTALL_CACHE_DIR?.trim();
  if (explicit) return explicit;
  return join(process.env.BUN_INSTALL?.trim() || join(homedir(), ".bun"), "install", "cache");
}

function inBunInstallCache(path: string): boolean {
  let cache: string;
  try {
    cache = realpathSync(bunInstallCache());
  } catch {
    return false;
  }
  const rel = relative(cache, realpathSync(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// Child calls and human-facing command rendering describe the same dispatcher
// operations. Child calls use argv and an absolute source path so neither cwd
// changes nor a native executable's process.execPath can turn a script into a
// dispatcher command.
export function aidlcEngineCommand(
  route: "orchestrate" | "log" | "state" | "bolt" | "runtime" | "sensor",
  args: readonly string[],
  sourceToolPath?: string,
  executable: string | null = compiledExecutable(),
): string[] {
  return executable
    ? [executable, "engine", route, ...args]
    : [process.execPath, ...bunLaunchFlags(), sourceToolPath ?? resolveHarnessPath(["tools", `aidlc-${route}.ts`]), ...args];
}

// Whether the agent's shell is in the host a harness's `{ env }` names: `NAME`
// matches when set, `NAME=value` when it holds that value (TERM_PROGRAM=kiro).
// A `NAME=value` variable holding another value rules the host out: Kiro CLI in
// VS Code's terminal has TERM_PROGRAM=vscode beside VS Code's own VSCODE_PID.
export function inHostShell(env: readonly string[] | undefined, actualEnv: NodeJS.ProcessEnv = process.env): boolean {
  const entries = (env ?? []).map((entry) => {
    const [name, value] = entry.split("=", 2);
    return { value: value?.toLowerCase(), actual: actualEnv[name]?.trim().toLowerCase() };
  });
  if (entries.some(({ value, actual }) => value !== undefined && actual && actual !== value)) return false;
  return entries.some(({ value, actual }) => value === undefined ? Boolean(actual) : actual === value);
}

// Control characters (line breaks, terminal escapes) in something we print.
export function hasControlCharacters(value: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting them is the point
  return /[\u0000-\u001f\u007f]/.test(value);
}

// A repo is named by its folder directly in the workspace, as the person named
// it, so a name resolves only to an immediate child of the workspace and never
// escapes it. A name is left out only where it breaks something named here, in
// words that finish "its name ...": why a typed name is refused and a folder
// found on disk is left out of the work. Null when the name can be a repo's.
export function repoNameProblem(name: string): string | null {
  if (name === "" || name === "." || name === ".." || /[/\\\0]/.test(name)) {
    return 'is not one folder\'s name (no "/" or "\\", not "." or "..")';
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point
  if (/[\u0001-\u001f\u007f\u2028\u2029]/.test(name)) return "has a control character, which AI-DLC's records cannot keep";
  if (name.trim() !== name) return "starts or ends with a space, which AI-DLC's records cannot keep";
  // A teammate's clone on Windows could not check out the records named after it.
  const windows = /[<>:"|?*]/.exec(name);
  if (windows) return `has "${windows[0]}", which a folder name on Windows cannot have`;
  // A native Windows install runs every AI-DLC command through aidlc.cmd, whose
  // cmd.exe reads these again, however the command quotes them.
  const cmd = /[&^%]/.exec(name);
  if (cmd) return `has "${cmd[0]}", which breaks AI-DLC's commands on Windows`;
  if (name.includes(",")) return 'has ",", which AI-DLC puts between repo names';
  if (name === "-") return 'is "-", which AI-DLC\'s records use for no repo';
  if (name.startsWith("--")) return 'starts with "--", which AI-DLC\'s commands read as an option';
  if (name.endsWith("@checkout")) return 'ends with "@checkout", which names a checkout AI-DLC records';
  // On Windows the agent's shell is PowerShell or Git Bash, and only double
  // quotes read an apostrophe alike in both (quoteCommandArgument); these end
  // or act inside them.
  const apostrophe = /['\u2018-\u201b]/.exec(name);
  const alongside = /[!$`\u201c-\u201e]/.exec(name);
  if (apostrophe && alongside) {
    return `has "${apostrophe[0]}" with "${alongside[0]}", which AI-DLC cannot quote one way for both PowerShell and Git Bash on Windows`;
  }
  return null;
}

// The refusal of a typed name that cannot be a repo's, after its flag or field.
export function repoNameRefusal(what: string, name: string): string {
  return `${what} "${name}": its name ${repoNameProblem(name) ?? "cannot be a repo's"}.`;
}

// Text bash, zsh, PowerShell and cmd.exe all read as written inside double
// quotes: nothing in it expands or ends the quotes (PowerShell ends them at a
// typographic double quote too), and nothing acts in cmd.exe when PowerShell
// hands the word on without them.
export function readsAlikeInDoubleQuotes(value: string): boolean {
  return /^[^"\u201c-\u201e$`\\%!^&|<>\r\n]+$/.test(value);
}

// The characters PowerShell reads as a single quote: the apostrophe and the
// typographic ones a pasted name can hold.
const POWERSHELL_SINGLE_QUOTE = /['\u2018-\u201b]/;

// One argument of a command we print for someone to run: bare when it cannot
// expand, else single-quoted so no shell substitutes into it. It stays one
// line of plain text: a control character is shown as "?", never emitted.
// "windows" is the agent's shell on Windows, which may be PowerShell or Git Bash
// (Claude Code's). `form` "always" never leaves it bare: an address in a
// command the agent runs, whose "@" a shell other than POSIX may split or
// refuse bare (AI-DLC's opencode plugin refuses it under PowerShell and
// cmd.exe). "pasted" is for a line a person pastes into a terminal we do not
// know, cmd.exe as likely as any: in double quotes where every shell reads it
// alike inside them, else as "always".
export function quoteCommandArgument(
  value: string,
  shell: "posix" | "powershell" | "windows" = process.platform === "win32" ? "windows" : "posix",
  form: "plain" | "always" | "pasted" = "plain",
): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: replacing them is the point
  value = value.replace(/[\u0000-\u001f\u007f]/g, "?");
  // Inside double quotes Git Bash reads a backslash as itself, as PowerShell
  // and cmd.exe do, unless another backslash or the closing quote follows it,
  // so a Windows path's own backslashes pass.
  const backslashesPass = !/\\(?:\\|$)/.test(value);
  const alikeInDoubleQuotes = backslashesPass && readsAlikeInDoubleQuotes(value.replaceAll("\\", ""));
  // A pasted line runs its program itself, never a .cmd that PowerShell hands
  // the word on to, so cmd.exe's & | < > ^ inside the double quotes are read
  // as they are there, as in every other shell.
  if (form === "pasted" && backslashesPass && readsAlikeInDoubleQuotes(value.replaceAll("\\", "").replace(/[&|<>^]/g, ""))) return `"${value}"`;
  // PowerShell reads a bare word that starts with "@" as splatting a variable.
  if (form === "plain" && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) && !(shell !== "posix" && value.startsWith("@"))) return value;
  // The two shells quote an apostrophe differently, so it is double-quoted
  // when both read that alike.
  if (shell === "windows" && POWERSHELL_SINGLE_QUOTE.test(value) && alikeInDoubleQuotes) return `"${value}"`;
  return shell !== "posix"
    ? `'${value.replaceAll(new RegExp(POWERSHELL_SINGLE_QUOTE.source, "g"), "$&$&")}'`
    : shellSingleQuote(value);
}

// One argument always in POSIX single quotes, whatever it holds:
// quoteCommandArgument's POSIX form, and a word of a POSIX shell script.
export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function aidlcInvocation(): string {
  if (isCompiledExecutable()) return "aidlc";
  if (!PROJECTED_INVOKE.startsWith("{{")) return PROJECTED_INVOKE;
  return `bun ${runtimeHarnessDir()}/tools/aidlc.ts`;
}

// The Bun dispatcher of the projected tree this module runs from: the tool a
// copy-channel command ran. Null in the source tree, where the project's own
// tree stands in for a projection.
export function projectedDispatcher(): string | null {
  return PROJECTED_INVOKE.startsWith("{{") ? null : join(MODULE_TOOLS_DIR, "aidlc.ts");
}

// The entry as the tree this engine runs on spells it, for what is written into
// that tree (its runners).
export function treeEntrySkillInvocation(): string {
  return runtimeHarnessDir() === ".codex" ? "$aidlc" : "/aidlc";
}

// The entry the person types: their tool's, or, where the engine could only
// guess which tool runs it (harnessIsAGuess), the one every tool but Codex takes.
export function entrySkillInvocation(): string {
  return harnessIsAGuess() ? "/aidlc" : treeEntrySkillInvocation();
}

export function aidlcDispatcherInvocation(route: string): string {
  return `${aidlcInvocation()} engine ${route}`;
}

// The command a parallel batch's worker or reviewer runs for the tests the
// person approved: AI-DLC's own `swarm check` with the command's output shown,
// run from the project's main folder for the Unit's worktree. It names no
// folder, so no shell has a path to quote (cmd.exe hands a quoted one on with
// its quotes).
export function swarmUnitTestCommand(unit: string): string {
  return aidlcDispatcherInvocation(`swarm check ${quoteCommandArgument(unit)} --show-output`);
}

// The command that runs one check by hand, in the sensor tool's usage and each
// check script's: the dispatcher hands the script the stage's templates and
// inputs and records the result, which the script run bare does not.
export function sensorFireUsage(id = "<id>"): string {
  return aidlcDispatcherInvocation(`sensor fire ${id} --stage <slug> --output-path <path>`);
}

// A check script's result, written whole before the process exits 0: under Bun
// an exit straight after a large write to a pipe drops what is not yet written.
// writeSync is no way round: once stdout is non-blocking it writes part and
// returns; ending without an exit makes an early-closing reader an EPIPE exit 1.
export function writeSensorResult(result: unknown): void {
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
}

export function aidlcToolInvocation(
  route: string,
  sourceTool?: string,
  qualifiedSource = true,
): string {
  const invoke = aidlcInvocation();
  if (!invoke.startsWith("bun ")) return aidlcDispatcherInvocation(route);
  const tool = sourceTool ??
    route.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  const path = qualifiedSource
    ? `${runtimeHarnessDir()}/tools/aidlc-${tool}.ts`
    : `aidlc-${tool}.ts`;
  // A bare file name runs from the tools folder, which holds no bunfig.toml or .env.
  return `${qualifiedSource ? bunLaunchFor(runtimeHarnessDir()) : "bun"} ${path}`;
}

// The workspace-sync tool, which the dispatcher keeps in the system namespace.
export function workspaceSyncInvocation(): string {
  const invoke = aidlcInvocation();
  return invoke.startsWith("bun ") ? aidlcToolInvocation("workspace-sync") : `${invoke} system workspace-sync`;
}

// The same sequence rides with an unauthorized checkpoint and its refusals.
// Registering the question after showing it loses the reply to that question.
// `unapprovedHere` is the command the work names that is approved on its record
// but not in this copy of the project (authorizedVerificationCommand): it is
// named, and the question says why it is asked here.
export function verificationCommandRecovery(
  stage = "<stage>",
  logInvocation = aidlcToolInvocation("log"),
  stateInvocation = aidlcToolInvocation("state"),
  unapprovedHere?: string,
): string {
  const identity = `--stage ${quoteCommandArgument(stage)} --checkpoint verification-command --command-file verification-command.txt`;
  const question = unapprovedHere === undefined
    ? "Use this command to verify each completed Unit?"
    : "This copy of the project holds no approval for this check command (it may have been approved in another " +
      "copy: a teammate's, or yours on another computer), and it would run on this computer. Use it here to check " +
      "each finished Unit?";
  return (unapprovedHere === undefined
    ? "If the person's Approve for this command is already recorded in this copy of the project, apply it without " +
      "asking again. Otherwise, write the proposed command"
    : `This copy of the project holds no approval for the check command ${JSON.stringify(unapprovedHere)} (it may ` +
      "have been approved in another copy), so it runs here only after the person approves it here. Write that command") +
    " to <record>/verification-command.txt with the harness file-write tool (never shell echo or a heredoc); never interpolate repo-derived command text into a shell line. " +
    `Before showing the question, register it with \`${logInvocation} decision ${identity} ` +
    `--decision "${question}" --options "Approve,Request Changes"\`. ` +
    "Show the returned canonical command and the question with its choices, then end the turn and wait for the person's reply. " +
    "If that question is already pending, keep it: do not register it again after the reply. " +
    `Record the choice they made with \`${logInvocation} answer ${identity} --details '<their choice>'\`. ` +
    "Both commands find the session they run in. Only an Approve receipt authorizes " +
    `\`${stateInvocation} set-construction-verification-command --command-file verification-command.txt\`.`;
}

function explicitRuntimeProjectDir(argv: readonly string[] = process.argv.slice(1)): string | null {
  const internal = process.env.AIDLC_RUNTIME_PROJECT_DIR;
  if (internal) {
    return isAbsolute(internal) ? internal : resolve(process.cwd(), internal);
  }
  const index = argv.indexOf("--project-dir");
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--")) {
    return isAbsolute(argv[index + 1])
      ? argv[index + 1]
      : resolve(process.cwd(), argv[index + 1]);
  }
  const explicit = process.env.AIDLC_PROJECT_DIR ??
    process.env.CLAUDE_PROJECT_DIR ?? process.env.KIRO_PROJECT_DIR;
  return explicit
    ? isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit)
    : null;
}

// A host that opens a session in a git worktree of the project may still name
// the main checkout as the project and run that session's hooks from it
// (Claude Code's desktop app sets CLAUDE_PROJECT_DIR that way), so the
// worktree's session would land in the main checkout's record. The native
// `engine hook` route reads the session's own directory from the hook payload
// and acts on that worktree instead; the copy channel's hooks keep the host's
// directory.

// The directory a hook's session works in: the first `cwd` its transcript
// records, which is where the session started, else the payload's own `cwd`.
// The first one wins because a host keeps a `cd` the agent ran (Claude Code
// does), so the payload's `cwd` can name a Unit's worktree the conductor only
// visited.
export function hookSessionDirectory(payload: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const transcript = parsed.transcript_path;
  if (typeof transcript === "string" && transcript) {
    try {
      // The first rows are enough: every row carries the cwd of its time.
      const fd = openSync(transcript, "r");
      const head = Buffer.alloc(262_144);
      let length = 0;
      try {
        length = readSync(fd, head, 0, head.length, 0);
      } finally {
        closeSync(fd);
      }
      for (const line of head.toString("utf-8", 0, length).split("\n").slice(0, 200)) {
        if (!line.includes('"cwd"')) continue;
        try {
          const row = JSON.parse(line) as { cwd?: unknown };
          if (typeof row.cwd === "string" && row.cwd) return row.cwd;
        } catch {
          // A partial last line; keep looking.
        }
      }
    } catch {
      // No transcript yet, or unreadable: the payload's cwd is all there is.
    }
  }
  return typeof parsed.cwd === "string" && parsed.cwd ? parsed.cwd : null;
}

const hostWorktrees = new Map<string, string | null>();

// The checkout holding `from` when it is another git worktree of the project
// the host named and holds the AI-DLC workspace shell itself, else null. A
// worktree AI-DLC made (a swarm Unit's, under the project's
// `.aidlc/worktrees/`, holding `.aidlc/worktree-meta.json`) belongs to the
// project and is never taken for the session's own. Paths are compared before
// git runs, so a hook whose session works in the host's directory spawns
// nothing; the answer is kept for the process.
export function hostWorktreeProjectDir(hostDir: string, from: string): string | null {
  const key = `${hostDir}\n${from}`;
  if (hostWorktrees.has(key)) return hostWorktrees.get(key) ?? null;
  const found = findHostWorktree(hostDir, from);
  hostWorktrees.set(key, found);
  return found;
}

function findHostWorktree(hostDir: string, from: string): string | null {
  if (resolve(from) === resolve(hostDir) || within(join(hostDir, ".aidlc", "worktrees"), from)) return null;
  if (!existsSync(from)) return null;
  const git = (dir: string, args: string[]): string[] | null => {
    const result = spawnSync("git", ["rev-parse", ...args], {
      cwd: dir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = (result.stdout ?? "").trim().split(/\r?\n/);
    return result.status === 0 && lines.length === args.length && lines.every(Boolean) ? lines : null;
  };
  const here = git(from, ["--show-toplevel", "--git-common-dir"]);
  if (!here) return null;
  const [top, common] = here;
  if (samePath(top, hostDir)) return null;
  if (existsSync(join(top, ".aidlc", "worktree-meta.json"))) return null;
  if (!existsSync(join(top, "aidlc"))) return null;
  if (discoverProjectHarnesses(top).length === 0) return null;
  // A worktree of the project the host named, not some other checkout that
  // happens to hold a workspace: both share one git common directory.
  const hostCommon = git(hostDir, ["--git-common-dir"]);
  return hostCommon !== null && samePath(resolve(hostDir, hostCommon[0]), resolve(from, common)) ? top : null;
}

// The project a hook acts on, given the directory the host resolved and the
// hook's payload: the session's own worktree when hostWorktreeProjectDir
// finds one, else the host's directory.
export function hookSessionProjectDir(hostDir: string, payload: string): string {
  const dir = hookSessionDirectory(payload);
  return (dir === null ? null : hostWorktreeProjectDir(hostDir, dir)) ?? hostDir;
}

// A folder that is an AI-DLC project of its own: it holds AI-DLC's records
// (`aidlc/spaces/`), an AI-DLC install, or is a Unit's worktree AI-DLC made,
// which reads its worker's identity from its own folder. A session folder a
// run left behind (`aidlc/.aidlc-sessions/`) is none of these.
export function isAidlcProjectFolder(dir: string): boolean {
  return existsSync(join(dir, "aidlc", "spaces")) ||
    existsSync(join(dir, ".aidlc", "worktree-meta.json")) ||
    discoverProjectHarnesses(dir).length > 0;
}

// The project these modules' own path names (`<project>/<harness>/tools/`: the
// copy channel, a Bun-run tree), or null for the compiled engine, whose modules
// live in the runtime payload, and for a source checkout.
export function moduleProjectDir(): string | null {
  if (isCompiledExecutable()) return null;
  return basename(MODULE_TOOLS_DIR) === "tools" && /^\.[a-z0-9][a-z0-9._-]*$/i.test(basename(MODULE_HARNESS_ROOT))
    ? dirname(MODULE_HARNESS_ROOT)
    : null;
}

// The AI-DLC project a folder sits in when it is not one itself (a code repo
// cloned into the workspace, a plain subfolder): the nearest folder above it
// that is one. Null for a project, for a folder in no project, and when a
// folder on the way up cannot be read.
export function enclosingProjectDir(dir: string): string | null {
  let current = resolve(dir);
  try {
    if (isAidlcProjectFolder(current)) return null;
    for (let parent = dirname(current); parent !== current; current = parent, parent = dirname(parent)) {
      if (isAidlcProjectFolder(parent)) return parent;
    }
  } catch {
    // An unreadable folder: the command keeps the folder it was run in.
  }
  return null;
}

function within(parent: string, path: string): boolean {
  const rel = relative(resolve(parent), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function samePath(left: string, right: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(left) === real(right);
}

export function runtimeProjectDir(): string {
  return explicitRuntimeProjectDir() ?? process.cwd();
}

/** The project a command names with only `args`, the words before its own (a plugin command's words are its script's). */
export function runtimeProjectDirFrom(args: readonly string[]): string {
  return explicitRuntimeProjectDir(args) ?? process.cwd();
}

export function runtimeHarnessDir(projectDir = runtimeProjectDir()): string {
  const explicit = process.env.AIDLC_HARNESS_DIR?.trim();
  if (explicit) return explicit;

  if (basename(MODULE_TOOLS_DIR) === "tools") {
    const candidate = basename(MODULE_HARNESS_ROOT);
    if (/^\.[a-z0-9][a-z0-9._-]*$/i.test(candidate)) return candidate;
  }

  return discoverProjectHarnesses(projectDir)[0]?.harnessDir ?? ".claude";
}

function readHarnessName(root: string): string | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, "tools", "data", "harness.json"), "utf-8"),
    ) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.trim()
      ? parsed.name.trim()
      : null;
  } catch {
    return null;
  }
}

/**
 * The two Kiro tree layouts. `agent-v1` is the Kiro CLI agent-JSON layout (JSON
 * agents carrying their hooks); `kas` is the one Kiro IDE 1.x and Kiro CLI v3 run
 * (Markdown agents, standalone `.kiro/hooks/*.json`). A row name says which
 * distribution shipped a tree, not its layout, so code that depends on the
 * layout asks for it here.
 */
export type KiroLayout = "agent-v1" | "kas";

/** The layout a harness.json record declares, or the one its row name implied before the field existed. */
export function kiroLayoutOf(record: unknown): KiroLayout | null {
  if (!record || typeof record !== "object") return null;
  const { kiroLayout, name, distribution } = record as Record<string, unknown>;
  if (kiroLayout === "agent-v1" || kiroLayout === "kas") return kiroLayout;
  const row = typeof name === "string" ? name : distribution;
  if (row === "kiro-ide") return "kas";
  if (row === "kiro") return "agent-v1";
  return null;
}

/**
 * The layout of the `.kiro` tree at `harnessRoot`: its harness.json first, then
 * the conductor file it ships. With both conductors present the Markdown one
 * wins, since the agent-v1 JSON is what a move to the KAS layout leaves behind.
 * Null when the tree is neither.
 */
export function kiroTreeLayout(harnessRoot: string): KiroLayout | null {
  try {
    const layout = kiroLayoutOf(
      JSON.parse(readFileSync(join(harnessRoot, "tools", "data", "harness.json"), "utf-8")),
    );
    if (layout) return layout;
  } catch {
    // A tree without readable metadata still has its conductor file.
  }
  if (existsSync(join(harnessRoot, "agents", "aidlc-aidlc.md")) || existsSync(join(harnessRoot, "agents", "aidlc.md"))) return "kas";
  if (existsSync(join(harnessRoot, "agents", "aidlc.json"))) return "agent-v1";
  return null;
}

// The marks a harness's host puts on every command its agent runs (harness.json
// `hostShell`): the running release's own copy of the tree first, as for the
// directive limit, so a project configured before the field existed has them,
// then the project's file.
function hostShellMarks(harness: ProjectHarness): string[] | undefined {
  const file = join(harness.root, "tools", "data", "harness.json");
  const project = (): Record<string, unknown> | null => {
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  for (const data of [releasedHarnessData(file), project()]) {
    const env = (data?.hostShell as { env?: unknown } | null | undefined)?.env;
    if (Array.isArray(env) && env.length > 0 && env.every((name) => typeof name === "string" && name !== "")) {
      return env as string[];
    }
  }
  return undefined;
}

/**
 * The installed harness whose host runs this command: the one installed, or of
 * several the one whose host's mark (hostShellMarks) the command carries. Null
 * when none of several is marked, or more than one is (a tool started from
 * another's shell carries both): nothing then tells which tool the person is in.
 */
export function callingHarness(
  installed: readonly ProjectHarness[],
  env: NodeJS.ProcessEnv = process.env,
): ProjectHarness | null {
  if (installed.length <= 1) return installed[0] ?? null;
  const marked = installed.filter((harness) => inHostShell(hostShellMarks(harness), env));
  return marked.length === 1 ? marked[0] : null;
}

/**
 * The harness this process runs on, and whether that is a guess, or null when
 * the working directory cannot be read (a command started from a directory the
 * user cannot list or enter). Null means "not discoverable here", never a
 * default harness: a command that needs one still resolves it later and
 * reports the error then. Other discovery errors are rethrown.
 *
 * A named harness is that one. Otherwise it is the tool whose chat runs the
 * command (callingHarness), so in a project with several tools set up each runs
 * on its own setup; when that cannot be told, the first one installed, as a
 * guess (harnessIsAGuess).
 */
export function discoverableRuntimeHarness(
  projectDir = runtimeProjectDir(),
  env: NodeJS.ProcessEnv = process.env,
): { harnessDir: string; guessed: boolean } | null {
  try {
    const named = env.AIDLC_HARNESS_DIR?.trim();
    if (named) return { harnessDir: named, guessed: false };
    const installed = discoverProjectHarnesses(projectDir);
    const caller = callingHarness(installed, env);
    if (caller) return { harnessDir: caller.harnessDir, guessed: false };
    return { harnessDir: runtimeHarnessDir(projectDir), guessed: installed.length > 1 };
  } catch (error) {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

// The harness the dispatcher pinned with no tool's mark to go by, among several
// installed. Read only while it is still the pin, so a later pin of another
// harness is never a guess; pinRuntimeHarness and keepRuntimeHarnessPin write it.
const GUESSED_HARNESS_DIR = "AIDLC_HARNESS_DIR_GUESSED";

/** Pin the harness this process and the tools it loads run on; `guessed` marks the first of several installed that no tool's mark named. */
export function pinRuntimeHarness(harnessDir: string, guessed = false): void {
  process.env.AIDLC_HARNESS_DIR = harnessDir;
  if (guessed) process.env[GUESSED_HARNESS_DIR] = harnessDir;
  else delete process.env[GUESSED_HARNESS_DIR];
}

/** The pin as it is now, guess and all, put back by the function returned (after a run pinned to another harness). */
export function keepRuntimeHarnessPin(): () => void {
  const dir = process.env.AIDLC_HARNESS_DIR;
  const guessed = process.env[GUESSED_HARNESS_DIR];
  return () => {
    if (dir === undefined) delete process.env.AIDLC_HARNESS_DIR;
    else process.env.AIDLC_HARNESS_DIR = dir;
    if (guessed === undefined) delete process.env[GUESSED_HARNESS_DIR];
    else process.env[GUESSED_HARNESS_DIR] = guessed;
  };
}

/** Whether the harness this process runs on is a guess at the person's tool: its lines for one tool may be another's. */
export function harnessIsAGuess(env: NodeJS.ProcessEnv = process.env): boolean {
  const guessed = env[GUESSED_HARNESS_DIR]?.trim();
  return Boolean(guessed) && guessed === env.AIDLC_HARNESS_DIR?.trim();
}

export function runtimeHarnessName(
  projectDir = runtimeProjectDir(),
  harnessDir = runtimeHarnessDir(projectDir),
): string {
  const explicit = process.env.AIDLC_HARNESS_NAME?.trim();
  if (explicit) return explicit;

  const projectRoot =
    basename(projectDir) === harnessDir && existsSync(join(projectDir, "tools"))
      ? projectDir
      : join(projectDir, harnessDir);
  for (const root of [projectRoot, builtInHookRoot ?? MODULE_HARNESS_ROOT]) {
    const name = readHarnessName(root);
    if (name) return name;
  }

  // Copilot and OpenCode intentionally share .aidlc. Their harness.json name
  // above is the authoritative discriminator; retain OpenCode only as the
  // metadata-unavailable compatibility fallback.
  if (harnessDir === ".aidlc") return "opencode";
  if (harnessDir === ".codex") return "codex";
  if (harnessDir === ".kiro") return "kiro";
  if (harnessDir === ".cursor") return "cursor";
  return "claude";
}

// The name a person types after --harness, where it differs from the harness
// id. Installed projects keep the ids they record (`kiro` = Kiro CLI on its V2
// engine, `kiro-ide` = Kiro for Kiro IDE and Kiro CLI v3), so their stamps,
// hook commands and model keys mean what they meant; only what is typed and
// printed changes. `kiro-ide` is still read as the id it is. The `kiro:` line
// is how another release's files tell that it reads these names
// (runtimePathsReadTypedNames).
const TYPED_HARNESS_NAMES: Readonly<Record<string, string>> = Object.freeze({
  kiro: "kiro-v2",
  "kiro-ide": "kiro",
});
const TYPED_NAMES_MARK = 'kiro: "kiro-v2"';

/**
 * Whether the release whose runtime-paths file this is reads the typed names;
 * a release from before them reads ids, so a missing file means ids.
 */
export function runtimePathsReadTypedNames(file: string): boolean {
  try {
    return readFileSync(file, "utf-8").includes(TYPED_NAMES_MARK);
  } catch {
    return false;
  }
}

/** Whether the `aidlc.ts` tool at this path reads the typed names, as its files are now. */
export function toolReadsTypedNames(tool: string): boolean {
  return runtimePathsReadTypedNames(join(dirname(tool), "aidlc-runtime-paths.ts"));
}

/** The name to print after --harness for a harness id, for the `aidlc.ts` tool that will read it. */
export function harnessNameFor(id: string, tool: string | undefined): string {
  if (tool && !toolReadsTypedNames(tool)) return id;
  return Object.hasOwn(TYPED_HARNESS_NAMES, id) ? TYPED_HARNESS_NAMES[id] : id;
}

/** The name to print after --harness for a harness id. */
export function typedHarnessName(id: string): string {
  return harnessNameFor(id, undefined);
}

/** The harness id a typed --harness name means. */
export function harnessIdFromTyped(name: string): string {
  return Object.entries(TYPED_HARNESS_NAMES).find(([, typed]) => typed === name)?.[0] ?? name;
}

/** Every harness this release ships, in id order: its id, the name --harness takes, and its host's name. */
export function typedHarnessHosts(): { id: string; name: string; host: string }[] {
  return Object.keys(HOST_LABELS).sort().map((id) => ({ id, name: typedHarnessName(id), host: HOST_LABELS[id] }));
}

/** A command line's --harness values, typed names read as harness ids. */
export function harnessArgsAsIds(args: readonly string[]): string[] {
  return args.map((arg, index) => (index > 0 && args[index - 1] === "--harness" ? harnessIdFromTyped(arg) : arg));
}

/** The same line with each --harness id written by `name`, to print. */
export function harnessArgsWith(args: readonly string[], name: (id: string) => string): string[] {
  return args.map((arg, index) => (index > 0 && args[index - 1] === "--harness" ? name(arg) : arg));
}

/** The same line with its --harness ids written as the names a person types, to print. */
export function harnessArgsAsTyped(args: readonly string[]): string[] {
  return harnessArgsWith(args, typedHarnessName);
}

/**
 * Pin the harness a command names (`--harness-dir`) for this process and the
 * tools it loads: a compiled aidlc has already pinned the one whose tool runs
 * the command, or the first one installed.
 */
export function pinNamedHarness(projectDir: string, harnessDir: string): void {
  pinRuntimeHarness(harnessDir);
  delete process.env.AIDLC_HARNESS_NAME;
  process.env.AIDLC_HARNESS_NAME = runtimeHarnessName(projectDir, harnessDir);
}

function distributionFor(harnessDir: string, projectDir = runtimeProjectDir()): string {
  return runtimeHarnessName(projectDir, harnessDir);
}

function explicitHarnessRoot(harnessDir: string, distribution: string): string | null {
  const direct = process.env.AIDLC_RUNTIME_HARNESS_ROOT?.trim();
  if (direct) return isAbsolute(direct) ? direct : resolve(process.cwd(), direct);

  const runtimeRoot = process.env.AIDLC_RUNTIME_ROOT?.trim();
  if (!runtimeRoot) return null;
  const root = isAbsolute(runtimeRoot) ? runtimeRoot : resolve(process.cwd(), runtimeRoot);
  const distributionRoot = join(root, distribution);
  return existsSync(join(distributionRoot, harnessDir))
    ? join(distributionRoot, harnessDir)
    : join(root, harnessDir);
}

// The packaged tree of the core hook the compiled engine is running from its own
// copy. The modules of a hook loaded from that tree find it by their own path,
// which the built-in copy does not have, so the dispatcher names it here.
let builtInHookRoot: string | null = null;

/** Run `hook` with `root` as the harness tree its modules are read as being in. */
export async function withBuiltInHookRoot<T>(root: string, hook: () => Promise<T>): Promise<T> {
  const previous = builtInHookRoot;
  builtInHookRoot = root;
  try {
    return await hook();
  } finally {
    builtInHookRoot = previous;
  }
}

function moduleHarnessRoot(harnessDir: string): string | null {
  const root = builtInHookRoot ?? MODULE_HARNESS_ROOT;
  return existsSync(join(root, "tools")) &&
    (
      basename(root) === harnessDir ||
      !isCompiledExecutable() ||
      basename(process.execPath).startsWith("bun")
    )
    ? root
    : null;
}

function isAidlcHarnessRoot(root: string): boolean {
  return existsSync(join(root, "tools", "data", "harness.json"));
}

export function packagedDistributionRoot(
  harnessDir = runtimeHarnessDir(),
  distribution = distributionFor(harnessDir),
): string {
  return join(dirname(process.execPath), "runtime", distribution);
}

// The distribution name can come from project metadata and the harness
// directory from the environment, so the packaged path counts only when each is
// one directory inside the executable's runtime/ tree. Anything else resolves
// to no file, which the callers report as not available.
export function packagedHarnessRoot(runtimeLeaf: string, harness?: string): string {
  const runtimeDir = join(dirname(process.execPath), "runtime");
  const distributionRoot = packagedDistributionRoot(runtimeLeaf, harness);
  const harnessRoot = join(distributionRoot, runtimeLeaf);
  return dirname(distributionRoot) === runtimeDir && dirname(harnessRoot) === distributionRoot
    ? harnessRoot
    : "";
}

/**
 * The running release's own copy of a project harness's tools/data/harness.json,
 * or null. A native engine reads the project's file, which an older release may
 * have written and which stays so until the next `aidlc config`; the runtime it
 * ships beside itself holds the same harness as this release writes it. The harness is the one the project's file names. A Bun engine reads its
 * own tree already and ships no such copy. Any failure reads as no copy.
 */
export function releasedHarnessData(projectHarnessData: string): Record<string, unknown> | null {
  if (!isCompiledExecutable()) return null;
  try {
    const declared = JSON.parse(readFileSync(projectHarnessData, "utf-8")) as Record<string, unknown>;
    const { name, harnessDir } = declared;
    if (
      typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      typeof harnessDir !== "string" || !/^\.[a-z0-9][a-z0-9._-]*$/i.test(harnessDir)
    ) {
      return null;
    }
    const released = join(packagedDistributionRoot(harnessDir, name), harnessDir, "tools", "data", "harness.json");
    if (resolve(released) === resolve(projectHarnessData)) return null;
    const copy = JSON.parse(readFileSync(released, "utf-8")) as unknown;
    if (copy === null || typeof copy !== "object" || Array.isArray(copy)) return null;
    const data = copy as Record<string, unknown>;
    return data.name === name && data.harnessDir === harnessDir ? data : null;
  } catch {
    return null;
  }
}

/** The largest directive a host shows whole as one shell result, and that host. */
export interface DirectiveLimit {
  bytes: number;
  host: string;
}

// The host's name as the person knows it, by harness id. A harness.json is
// project-editable, so its own productName never reaches the model: the id
// only selects one of these fixed names.
const HOST_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  kiro: "Kiro CLI",
  "kiro-ide": "Kiro",
  opencode: "opencode",
};

// A limit is a positive whole number; anything else declares none.
function declaredLimit(data: Record<string, unknown>): DirectiveLimit | null {
  const bytes = data.directiveMaxBytes;
  if (!Number.isSafeInteger(bytes) || (bytes as number) <= 0) return null;
  const host = typeof data.name === "string" && Object.hasOwn(HOST_LABELS, data.name)
    ? HOST_LABELS[data.name]
    : "this assistant";
  return { bytes: bytes as number, host };
}

function harnessDataLimit(harnessData: string): DirectiveLimit | null {
  let own: DirectiveLimit | null = null;
  try {
    own = declaredLimit(JSON.parse(readFileSync(harnessData, "utf-8")) as Record<string, unknown>);
  } catch {
    // An unreadable file declares nothing of its own.
  }
  // The running release's copy is the host's ceiling as this release knows it.
  // A project value can only tighten it, so a release that lowers a host's
  // budget reaches projects configured earlier, and no project value raises it.
  const released = releasedHarnessData(harnessData);
  const shipped = released ? declaredLimit(released) : null;
  if (own === null) return shipped;
  return shipped !== null && shipped.bytes < own.bytes ? shipped : own;
}

/**
 * The smallest directive limit declared by the engine's own harness data or by
 * any harness installed in the project, or null when none declares one. With
 * several harnesses in one project, the engine cannot tell which host prints its
 * result (Claude's `.claude` is found before Copilot's `.aidlc`), so the
 * smallest wins. Each harness's value is the smaller of its project file's and
 * its release copy's, or whichever of the two declares one.
 */
export function directiveLimitFor(harnessData: string[], projectDir?: string): DirectiveLimit | null {
  const files = [...harnessData];
  if (projectDir !== undefined) {
    try {
      for (const harness of discoverProjectHarnesses(projectDir)) {
        files.push(join(harness.root, "tools", "data", "harness.json"));
      }
    } catch {
      // An unreadable project keeps the engine's own value.
    }
  }
  let smallest: DirectiveLimit | null = null;
  for (const file of new Set(files.map((path) => resolve(path)))) {
    const limit = harnessDataLimit(file);
    if (limit && (smallest === null || limit.bytes < smallest.bytes)) smallest = limit;
  }
  return smallest;
}

// AI-DLC writes its own files only into real folders: a write through a link
// lands wherever the link points, which can be outside this project. The
// first folder (or file) on the way from the project to `target`, `target`
// included, that is a link, relative to the project, or null. A target that is
// not inside the project is not this check's to judge.
export function linkOnTheWay(projectDir: string, target: string): string | null {
  const rel = relative(projectDir, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  let path = projectDir;
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    path = join(path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) return relative(projectDir, path);
    } catch {
      return null;
    }
  }
  return null;
}

// The folder names AI-DLC itself gives its tree. The line shows a path only
// as far as it is made of these, so no name a repository chose reaches the
// reader: a link deeper down is named by the AI-DLC folder that holds it.
const AIDLC_FOLDER_NAMES = new Set([
  ".aidlc", ".agents", ".claude", ".codex", ".cursor", ".github", ".kiro", ".opencode",
  "agents", "aidlc", "aidlc-common", "command", "data", "hooks", "knowledge", "plugin",
  "rules", "scopes", "sensors", "settings", "skills", "spaces", "stages", "steering", "tools",
]);

export class LinkedFolderError extends Error {
  constructor(readonly folder: string) {
    const parts = folder.split(/[\\/]/);
    const known = parts.findIndex((part) => !AIDLC_FOLDER_NAMES.has(part));
    super(
      known === -1
        ? `${folder} is a link, so AI-DLC changed nothing there. ` +
          "Replace the link with a real folder or file, then run this again."
        : `${known === 0 ? "This project" : parts.slice(0, known).join(sep)} holds a link, so AI-DLC changed nothing there. ` +
          "Replace the link with a real folder or file, then run this again.",
    );
  }
}

export function refuseLinkOnTheWay(projectDir: string, target: string): void {
  const link = linkOnTheWay(projectDir, target);
  if (link !== null) throw new LinkedFolderError(link);
}

// The refusal of a team.md / project.md save that met a link on the way to
// `rel` under `anchor`, or a hardlinked file: which one, that nothing was
// saved, and that replacing it is the person's choice. A team may link its
// memory folder or team.md to a shared folder on purpose, so the line never
// tells the agent to replace the link. Null when neither is found.
export function memoryLinkRefusal(anchor: string, rel: string, command: string): string | null {
  const link = linkOnTheWay(anchor, join(anchor, rel));
  if (link !== null) {
    return `nothing was saved: ${link} is a link. AI-DLC saves team.md and project.md only into a plain ` +
      "folder in this project, so it leaves the link as it is. A team may link it on purpose to share it, " +
      `so replacing the link is the person's choice; if they replace it, run ${command} again.`;
  }
  let nlink = 1;
  try {
    nlink = lstatSync(join(anchor, rel)).nlink;
  } catch {
    // A missing file is not a hardlink.
  }
  if (nlink < 2) return null;
  return `nothing was saved: ${rel} is a hardlink (the same file also has another name elsewhere). ` +
    "AI-DLC saves team.md and project.md only as plain files in this project, so it leaves the file as it is. " +
    `Replacing it with a plain copy is the person's choice; if they replace it, run ${command} again.`;
}

// --- The workspace's engine folder: aidlc/.aidlc-engine/ ---------------------
//
// AI-DLC's own machine-local files in a workspace (per-chat records, the clone
// id, the Unit claim cache, the active space's method copy, request files) live
// in one hidden folder that keeps itself out of git with its own .gitignore
// holding "*", so no branch, older or newer, shows it and no ignore line has to
// travel with the team's .gitignore. Earlier releases kept these files as
// separate entries at the top of aidlc/. The first engine process that builds
// one of these paths moves them in, file by file: on Windows a reader holding
// one file open must not strand the rest, as a refused folder rename would. The
// pin marker stays where every release reads it (projectPinTargetPath), and so
// does a request file a loaded chat names by its old path (REQUEST_TEXT_DIRS).
// The move runs in the read-only engine observers too (the Stop hook's probe,
// the route check): it keeps every byte, and an observer that skipped it would
// read no approval and no open question.
export const WORKSPACE_ENGINE_DIR = ".aidlc-engine";

// Each entry an earlier release kept at the top of aidlc/, and where it lives
// now under aidlc/.aidlc-engine/. A folder moves file by file. The background
// helper ledger's oldest place (aidlc/.aidlc-subagent-inflight) is not here:
// takeInOldSubagentInflight owns it, joining its fresh entries to the ledger.
// Nor is the Kiro CLI forwarding latch's earlier name (aidlc/.aidlc-forwarding-latch):
// a project may have committed it, so AI-DLC never moves, writes or deletes it,
// and the doctor names the step that takes it out of git.
const LEGACY_ENGINE_ENTRIES: ReadonlyMap<string, string> = new Map([
  [".aidlc-clone-id", "clone-id"],
  [".aidlc-sessions", "sessions"],
  [".aidlc-turn-counter", "sessions/kiro-turn-counter"],
  [".aidlc-readonly-latch", "sessions/kiro-readonly-latch"],
  [".aidlc-cursor-subagents", "sessions/cursor-subagents"],
  [".aidlc-claim-registry.json", "units/claim-registry.json"],
  [".aidlc-claim-generations.json", "units/claim-generations.json"],
  [".aidlc-unit-scope.json", "units/claimed.json"],
  [".aidlc-unit-participant", "units/participant"],
  [".aidlc-unit-parked", "units/parked"],
  [".aidlc-unit-releases", "units/releases"],
  [".aidlc-unit-merges", "units/merges"],
]);
// Cursor's dispatch witnesses, each at the top of aidlc/ under its own name.
const LEGACY_CURSOR_WITNESS = /^\.aidlc-cursor-subagent-[^/\\]+\.json$/;
/** Where Cursor's delegation witnesses live inside aidlc/.aidlc-engine/, under
 *  their own names: beside its Task ledger folder (sessions/cursor-subagents/),
 *  never inside it, so the attribution outlives a lost ledger. */
export const CURSOR_WITNESS_DIR = "sessions";
const LEGACY_NAMES: ReadonlyMap<string, string> = new Map(
  [...LEGACY_ENGINE_ENTRIES].map(([legacy, now]) => [now, legacy]),
);

const SETTLED_ENGINE_FOLDERS = new Set<string>();

export function isRealFolder(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

// The folders from `root` down to `dir`, made where missing; false when one
// of them is a link or not a folder, so nothing is written through it.
export function realFolderChain(root: string, dir: string): boolean {
  let path = root;
  for (const part of relative(root, dir).split(/[\\/]/).filter(Boolean)) {
    path = join(path, part);
    if (!existsSync(path)) {
      try {
        mkdirSync(path);
      } catch {
        // A concurrent process made it; checked next.
      }
    }
    if (!isRealFolder(path)) return false;
  }
  return true;
}

function copyOver(source: string, target: string): void {
  try {
    if (readFileSync(source).equals(readFileSync(target))) return;
  } catch {
    return;
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    copyFileSync(source, temporary);
    renameSync(temporary, target);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Never made.
    }
  }
}

// One file into its new place. Both present: the clone id keeps the new place
// (its token names this clone's audit shard from now on) and the old name gets
// its bytes; any other file keeps the newer, the new place on equal times (only
// an older engine writes the old name after the move). A refused rename
// (Windows, a reader holding the file open) copies under a temporary name and
// renames that in, so no reader of the new name sees half a file; the old copy
// goes when it can.
function moveEngineFile(from: string, to: string, root: string, newPlaceWins: boolean): void {
  if (!realFolderChain(root, dirname(to))) return;
  let fromTime: number;
  try {
    fromTime = lstatSync(from).mtimeMs;
  } catch {
    return;
  }
  const existing = lstatSync(to, { throwIfNoEntry: false });
  // An earlier release that wrote its own clone id after the move (it runs
  // doctor and config itself in a project pinned to this one) reads this one
  // from then on, so it adds no new audit shard each time it runs.
  if (existing?.isFile() && newPlaceWins) {
    copyOver(to, from);
    return;
  }
  if (existing !== undefined) {
    if (!existing.isFile() || fromTime <= existing.mtimeMs) {
      try {
        if (existing.isFile()) unlinkSync(from);
      } catch {
        // Dropped by a later process.
      }
      return;
    }
  }
  try {
    renameSync(from, to);
    return;
  } catch {
    // Copied below.
  }
  const temporary = `${to}.${process.pid}.${randomUUID()}.tmp`;
  try {
    copyFileSync(from, temporary);
    renameSync(temporary, to);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Never made.
    }
    return;
  }
  try {
    unlinkSync(from);
  } catch {
    // Dropped by a later process.
  }
}

function moveEngineEntry(from: string, to: string, root: string, top: string): void {
  const stat = lstatSync(from, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    let children: string[];
    try {
      children = readdirSync(from);
    } catch {
      return;
    }
    for (const child of children) {
      // Every release reads the pin marker here (projectPinTargetPath).
      if (from === top && child === "pin-target") continue;
      moveEngineEntry(join(from, child), join(to, child), root, top);
    }
    try {
      rmdirSync(from);
    } catch {
      // Not empty: a file that could not move yet, or the pin marker.
    }
    return;
  }
  if (stat.isFile()) moveEngineFile(from, to, root, basename(top) === ".aidlc-clone-id");
}

// A project pinned to another release (`.aidlc-version`) runs that release,
// which reads these files where it keeps them: this one never moves them, even
// from the few paths that run before the pinned dispatch (doctor, the Kiro IDE
// reply tee, the pin command itself).
function pinnedElsewhere(projectDir: string): boolean {
  try {
    const pinned = readFileSync(join(projectDir, ".aidlc-version"), "utf-8").trim();
    return pinned !== "" && pinned !== AIDLC_VERSION;
  } catch {
    return false;
  }
}

/**
 * Make `aidlc/.aidlc-engine/` and its `.gitignore` (written first, never
 * rewritten) with its `sessions/` and `units/` folders, then move in what an
 * earlier release kept at the top of aidlc/. Once per process per workspace;
 * a folder that is a link is neither written into nor moved into. Never
 * throws. Returns the folder.
 */
export function ensureWorkspaceEngineFolder(projectDir: string): string {
  const aidlc = join(projectDir, "aidlc");
  const folder = join(aidlc, WORKSPACE_ENGINE_DIR);
  const key = resolve(folder);
  if (SETTLED_ENGINE_FOLDERS.has(key)) return folder;
  try {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat !== undefined && !isRealFolder(folder)) return folder;
    mkdirSync(folder, { recursive: true });
    if (!isRealFolder(folder)) return folder;
    try {
      writeFileSync(join(folder, ".gitignore"), "*\n", { flag: "wx" });
    } catch {
      // Already there, as the person or an earlier process left it.
    }
    for (const sub of ["sessions", "units"]) realFolderChain(folder, join(folder, sub));
    if (pinnedElsewhere(projectDir)) {
      SETTLED_ENGINE_FOLDERS.add(key);
      return folder;
    }
    for (const name of readdirSync(aidlc)) {
      const now = LEGACY_ENGINE_ENTRIES.get(name) ??
        (LEGACY_CURSOR_WITNESS.test(name) ? `${CURSOR_WITNESS_DIR}/${name}` : undefined);
      if (now === undefined) continue;
      const from = join(aidlc, name);
      moveEngineEntry(from, join(folder, ...now.split("/")), folder, from);
    }
    SETTLED_ENGINE_FOLDERS.add(key);
  } catch {
    // The next process tries again; the paths below still name the new place.
  }
  return folder;
}

/** Leave an earlier release's files where they are for the rest of this
 *  process: a command that hands the project to that release reads them by
 *  path and must not move them first (engineFolderGoingBackLine). */
export function leaveEarlierEngineFiles(projectDir: string): void {
  SETTLED_ENGINE_FOLDERS.add(resolve(join(projectDir, "aidlc", WORKSPACE_ENGINE_DIR)));
}

/** The project folder where a person's request for `next --request-file` is
 *  written, so the words reach the engine without passing through any shell.
 *  The engine reads only a plain file directly inside it. */
export const REQUEST_TEXT_DIR = `aidlc/${WORKSPACE_ENGINE_DIR}/request-text`;
/** Every folder a request file is read from: this release's, and the one an
 *  earlier release named, which a chat that loaded that release's text still
 *  writes to. Request files are never moved. */
export const REQUEST_TEXT_DIRS: readonly string[] = [REQUEST_TEXT_DIR, "aidlc/.aidlc-request-text"];

/** A path under `aidlc/.aidlc-engine/`, the folder made first where aidlc/ exists. */
export function workspaceEnginePath(projectDir: string, ...parts: string[]): string {
  if (existsSync(join(projectDir, "aidlc"))) ensureWorkspaceEngineFolder(projectDir);
  return join(projectDir, "aidlc", WORKSPACE_ENGINE_DIR, ...parts);
}

/**
 * One file under `aidlc/.aidlc-engine/` (`rel` in / form). While a file an
 * earlier release kept is still at its old name (the move was refused), that
 * name is read and written instead, so nothing starts over beside it: the
 * clone id above all, whose token names this clone's audit shard.
 */
export function workspaceEngineFile(projectDir: string, rel: string): string {
  const path = workspaceEnginePath(projectDir, ...rel.split("/"));
  const legacy = LEGACY_NAMES.get(rel);
  if (legacy === undefined || existsSync(path)) return path;
  const old = join(projectDir, "aidlc", legacy);
  try {
    return lstatSync(old, { throwIfNoEntry: false })?.isFile() ? old : path;
  } catch {
    return path;
  }
}

export function resolveHarnessRoot(location: HarnessLocation = {}): string {
  const projectDir = location.projectDir ?? runtimeProjectDir();
  const harnessDir = location.harnessDir ?? runtimeHarnessDir(projectDir);
  const distribution = location.distribution ?? distributionFor(harnessDir, projectDir);
  const projectRoot =
    basename(projectDir) === harnessDir &&
    existsSync(join(projectDir, "tools"))
      ? projectDir
      : join(projectDir, harnessDir);

  // Mutation goes to the project root when a project dir was named (location,
  // AIDLC_RUNTIME_PROJECT_DIR or --project-dir), else to this module's own
  // harness root when it has one, else the project root. Explicit and packaged
  // roots are read fallbacks only and must never become a write target.
  if (location.mutable) {
    const root = location.projectDir !== undefined || explicitRuntimeProjectDir()
      ? projectRoot
      : moduleHarnessRoot(harnessDir) ?? projectRoot;
    refuseLinkOnTheWay(projectDir, root);
    return root;
  }

  const explicit = explicitHarnessRoot(harnessDir, distribution);
  if (explicit) return explicit;

  const moduleRoot = moduleHarnessRoot(harnessDir);
  const packagedRoot = join(packagedDistributionRoot(harnessDir, distribution), harnessDir);

  if (moduleRoot && !(location.projectData && isCompiledExecutable() && isAidlcHarnessRoot(projectRoot))) return moduleRoot;
  if (isAidlcHarnessRoot(projectRoot)) return projectRoot;
  if (existsSync(packagedRoot)) return packagedRoot;
  return packagedRoot;
}

export function resolveHarnessPath(
  segments: readonly string[],
  location: HarnessLocation = {},
): string {
  const path = join(resolveHarnessRoot(location), ...segments);
  if (location.mutable) refuseLinkOnTheWay(location.projectDir ?? runtimeProjectDir(), path);
  return path;
}

export function resolveSkillsPath(
  segments: readonly string[] = [],
  location: HarnessLocation = {},
): string {
  const projectDir = location.projectDir ?? runtimeProjectDir();
  const harnessDir = location.harnessDir ?? runtimeHarnessDir(projectDir);
  const harnessSkills = resolveHarnessPath(["skills", ...segments], {
    ...location,
    harnessDir,
  });
  const distribution = location.distribution ??
    runtimeHarnessName(projectDir, harnessDir);
  const distributionRoot = dirname(resolveHarnessRoot({
    ...location,
    harnessDir,
    distribution,
  }));
  const shared = distribution === "copilot"
    ? join(distributionRoot, ".github", "skills", ...segments)
    : distribution === "codex" && !existsSync(harnessSkills)
    ? join(distributionRoot, ".agents", "skills", ...segments)
    : null;
  if (shared === null) return harnessSkills;
  if (location.mutable) refuseLinkOnTheWay(projectDir, shared);
  return shared;
}

export function resolveDistributionPath(
  segments: readonly string[],
  location: HarnessLocation = {},
): string {
  const projectDir = location.projectDir ?? runtimeProjectDir();
  if (
    location.mutable ||
    isAidlcHarnessRoot(join(projectDir, runtimeHarnessDir(projectDir)))
  ) {
    return join(projectDir, ...segments);
  }
  return join(
    packagedDistributionRoot(
      location.harnessDir ?? runtimeHarnessDir(projectDir),
      location.distribution,
    ),
    ...segments,
  );
}

// A space name: one plain path segment, a lowercase letter, then lowercase
// letters, digits and hyphens (the shape `space create` gives a name).
export const SPACE_NAME_REGEX = /^[a-z][a-z0-9-]*$/;

// The space the active-space cursor names: its text, when that is a space name
// whose folder exists under <workspace>/spaces/; anything else is the default
// space.
export function knownActiveSpace(workspaceRootDir: string, cursorText: string | null | undefined): string {
  return namedKnownSpace(workspaceRootDir, cursorText) ?? "default";
}

export function namedKnownSpace(workspaceRootDir: string, cursorText: string | null | undefined): string | null {
  const name = (cursorText ?? "").trim();
  if (!SPACE_NAME_REGEX.test(name)) return null;
  try {
    return statSync(join(workspaceRootDir, "spaces", name)).isDirectory() ? name : null;
  } catch {
    return null;
  }
}

// Upper-case a leading Windows drive letter and leave every other character
// alone. VS Code-based hosts (Kiro IDE) report written files as `c:\...` while
// the project dir carries `C:\...`, and the drive letter is the one path
// component Windows never compares case-sensitively (per-directory case
// sensitivity applies to names, not the volume designator), so this makes root
// prefix checks agree without conflating directories whose names differ only
// in case. A POSIX absolute path never starts with `<letter>:`, so the call is
// a no-op there.
export function normalizeDriveLetter(p: string): string {
  return /^[a-z]:(?:[\\/]|$)/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}

// The sync services whose macOS File Provider folder is
// ~/Library/CloudStorage/<name>-<account> (or <name> alone).
const CLOUD_STORAGE_SERVICES = new Map([
  ["GoogleDrive", "Google Drive"],
  ["OneDrive", "OneDrive"],
  ["Dropbox", "Dropbox"],
  ["Box", "Box"],
]);

// A blank or relative value is unset: a relative one would resolve against the
// working folder, which is the project at every refusal. A root that does not
// resolve is dropped, never compared as written.
function realDirectory(path: string | undefined): string | null {
  if (!path || !isAbsolute(path)) return null;
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function pathWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function dropboxRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  const files = platform === "win32"
    ? [env.APPDATA, env.LOCALAPPDATA].map((dir) => (dir && isAbsolute(dir) ? join(dir, "Dropbox", "info.json") : ""))
    : [isAbsolute(home) ? join(home, ".dropbox", "info.json") : ""];
  const roots: string[] = [];
  for (const file of files) {
    if (!file) continue;
    try {
      const info = JSON.parse(readFileSync(file, "utf-8")) as unknown;
      if (info === null || typeof info !== "object") continue;
      for (const account of Object.values(info)) {
        const path = (account as { path?: unknown } | null)?.path;
        if (typeof path === "string") roots.push(path);
      }
    } catch {
      // No Dropbox here, or a file it is still writing: nothing to name.
    }
  }
  return roots;
}

/**
 * The sync service whose folder holds the project, or null. Named only on a
 * positive match: the project's real path is a known sync root or under one
 * (macOS CloudStorage and iCloud, Windows OneDrive, a Dropbox root from
 * Dropbox's own info.json). A miss is silence.
 */
export function syncServiceHolding(
  projectDir: string,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const project = realDirectory(projectDir);
  if (project === null) return null;
  if (platform === "darwin" && isAbsolute(home)) {
    const cloud = realDirectory(join(home, "Library", "CloudStorage"));
    if (cloud !== null && pathWithin(cloud, project)) {
      const folder = relative(cloud, project).split(sep)[0] ?? "";
      const service = CLOUD_STORAGE_SERVICES.get(folder.split("-")[0] ?? "");
      if (service) return service;
    }
    const icloud = realDirectory(join(home, "Library", "Mobile Documents"));
    if (icloud !== null && pathWithin(icloud, project)) return "iCloud Drive";
  }
  if (platform === "win32") {
    for (const name of ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"]) {
      const root = realDirectory(env[name]);
      if (root !== null && pathWithin(root, project)) return "OneDrive";
    }
  }
  for (const path of dropboxRoots(platform, env, home)) {
    const root = realDirectory(path);
    if (root !== null && pathWithin(root, project)) return "Dropbox";
  }
  return null;
}

// The words doctor's row and the refusals share: the row's label and fix, and
// the same two as sentences on a refusal of a change nobody may have made.
export function syncFolderLabel(service: string): string {
  return `This project is in ${service === "iCloud Drive" ? "an" : "a"} ${service} folder; sync can change files AI-DLC checks`;
}
export const SYNC_FOLDER_STEP = "move it out of the synced folder or pause sync for it";

/** The two sentences and a trailing space for a project in a synced folder, else "". */
export function syncFolderClause(projectDir: string): string {
  const service = syncServiceHolding(projectDir);
  if (service === null) return "";
  return `${syncFolderLabel(service)}. ${SYNC_FOLDER_STEP[0]!.toUpperCase()}${SYNC_FOLDER_STEP.slice(1)}. `;
}

// A path anyone can name may carry a line break or a control character. In a
// line the person or the conductor reads it stays one inert line.
export function inertPath(path: string): string {
  return path.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escaping them is the point
    /[\u0000-\u001f\u007f-\u009f\u{200e}\u{200f}\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// Google Drive's Folder backup hard-links each file it is uploading into a
// hidden upload folder at the top of the backed-up folder, and drops the link
// when the upload ends. A record file read during that window has a second
// link that is Drive's, not an alias someone planted. Only this folder name is
// known; a link anywhere else stays a refusal.
export const SYNC_UPLOAD_FOLDERS: ReadonlyMap<string, string> = new Map([
  [".tmp.driveupload", "Google Drive Folder backup"],
]);
// Drive's layout inside the folder is not documented, so the search is
// recursive; the cap keeps a huge upload folder from stalling every read.
const SYNC_UPLOAD_MAX_ENTRIES = 10_000;

export interface LinkStat {
  dev: number;
  ino: number;
  nlink: number;
  ctimeMs: number;
}
export interface SyncUploadLinks {
  /** The service whose upload folder holds a link, or null when none does. */
  service: string | null;
  /** The other links found, as real paths. */
  paths: string[];
  /** False when a folder could not be searched to the end. */
  complete: boolean;
}
export interface SyncUploadOptions {
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  maxEntries?: number;
}

let syncUploadWalks = 0;
const syncUploadDecisions = new Map<string, { accepted: boolean; result: SyncUploadLinks }>();

/** How many upload-folder searches this process has run (tests spy on it). */
export function syncUploadWalkCount(): number {
  return syncUploadWalks;
}

export function resetSyncUploadCacheForTests(): void {
  syncUploadWalks = 0;
  syncUploadDecisions.clear();
}

// A folder someone else could have made, or a link to one, could hold any
// file's second link; only a real folder the current user owns is Drive's.
// Windows has no uid, so there the real-folder check alone applies.
function ownUploadFolder(path: string, platform: NodeJS.Platform, uid: number | undefined): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
  if (platform === "win32") return true;
  return uid !== undefined && st.uid === uid;
}

// Every regular file under `folder` with this identity, never through a link.
// Incomplete when the cap is reached or a folder cannot be listed: a link
// could be in the part not seen.
function linksInFolder(folder: string, stat: LinkStat, self: string, maxEntries: number): SyncUploadLinks {
  const found: SyncUploadLinks = { service: null, paths: [], complete: true };
  const pending = [folder];
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ...found, complete: false };
    }
    for (const entry of entries) {
      seen++;
      if (seen > maxEntries) return { ...found, complete: false };
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      if (!entry.isFile() || path === self) continue;
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st?.isFile() && st.dev === stat.dev && st.ino === stat.ino) found.paths.push(path);
    }
  }
  return found;
}

/**
 * The other links of a multiply linked file that sit in a sync service's
 * upload folder. Looks in each ancestor of the file's real folder, up to the
 * home folder when the file is inside it and to the filesystem root otherwise.
 */
export function syncUploadLinks(path: string, stat: LinkStat, options: SyncUploadOptions = {}): SyncUploadLinks {
  syncUploadWalks++;
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  const maxEntries = options.maxEntries ?? SYNC_UPLOAD_MAX_ENTRIES;
  const home = realDirectory(options.home ?? homedir());
  const start = realDirectory(resolve(dirname(path)));
  if (start === null) return { service: null, paths: [], complete: false };
  const self = join(start, basename(path));
  const stop = home !== null && pathWithin(home, start) ? home : null;
  const result: SyncUploadLinks = { service: null, paths: [], complete: true };
  // An upload folder inside another is searched from both, so one link can be
  // found twice; the accept compares the count of distinct paths (as spelled on
  // disk) with the file's link count.
  const links = new Set<string>();
  for (let dir = start; ; dir = dirname(dir)) {
    for (const [name, service] of SYNC_UPLOAD_FOLDERS) {
      const folder = join(dir, name);
      if (!ownUploadFolder(folder, platform, uid)) continue;
      const found = linksInFolder(folder, stat, self, maxEntries);
      if (!found.complete) result.complete = false;
      if (found.paths.length > 0) result.service ??= service;
      for (const link of found.paths) links.add(link);
    }
    if (dir === stop || dirname(dir) === dir) return { ...result, paths: [...links] };
  }
}

/**
 * Whether a multiply linked file's every other link is in a sync upload
 * folder. Cached per process by identity, link count and ctime: a new link
 * changes both the count and ctime, so a cached accept never covers it.
 */
export function acceptsSyncUploadLinks(
  path: string,
  stat: LinkStat,
  options: SyncUploadOptions = {},
): { accepted: boolean; result: SyncUploadLinks } {
  const key = `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.ctimeMs}`;
  const cached = syncUploadDecisions.get(key);
  if (cached !== undefined) return cached;
  const result = syncUploadLinks(path, stat, options);
  const accepted = stat.nlink > 1 && result.complete && result.paths.length === stat.nlink - 1;
  const decision = { accepted, result };
  syncUploadDecisions.set(key, decision);
  return decision;
}

/** One link, or extra links that are all a sync service's upload links. */
export function singleOrSyncUploadLinked(path: string, stat: LinkStat): boolean {
  if (stat.nlink === 1) return true;
  return stat.nlink > 1 && acceptsSyncUploadLinks(path, stat).accepted;
}

// Number() matches the precision of the number-valued lstat the upload-folder
// search compares against, so the same inode compares equal on both sides.
export function singleOrSyncUploadLinkedArtifact(
  path: string,
  st: { dev: bigint; ino: bigint; nlink: bigint; ctimeNs: bigint },
): boolean {
  return singleOrSyncUploadLinked(path, {
    dev: Number(st.dev),
    ino: Number(st.ino),
    nlink: Number(st.nlink),
    ctimeMs: Number(st.ctimeNs) / 1e6,
  });
}

/**
 * Whether a file's links held still while it was read. The count may not rise,
 * and ctime may change only when the open was accepted as a sync upload link
 * and the count went down: that is the service dropping its link mid-read.
 */
export function linksSteadyWhileReading(
  opened: { nlink: number; ctimeMs: number },
  after: { nlink: number; ctimeMs: number },
  syncUploadAccepted: boolean,
): boolean {
  if (after.nlink < 1 || after.nlink > opened.nlink) return false;
  if (after.ctimeMs === opened.ctimeMs) return true;
  return syncUploadAccepted && after.nlink < opened.nlink;
}

/** The way past a hardlink refusal. Said in words: a chained shell command does
 *  not parse in Windows PowerShell 5.1, and cmd has no cp or mv. */
export const HARDLINK_REMEDY = "Copy the file, delete the original, give the copy the original's name, then re-run.";

/**
 * The refusal of a multiply linked file, naming what AI-DLC found of its other
 * links. `subject` leads the line ("record file", or the knowledge tool's file
 * name or "it"); `path`, when given, follows it.
 */
export function hardLinkRefusal(subject: string, path: string | null, nlink: number, result: SyncUploadLinks): string {
  const others = nlink - 1;
  const found = result.paths.length;
  const missing = Math.max(0, others - found);
  const where = found === 0
    ? `It has ${nlink} links, and AI-DLC cannot see where ` +
      `${others === 1 ? "the other one is" : `the other ${others} are`}. `
    : `It has ${nlink} links. ${found === 1 ? "One other link is" : `${found} other links are`} in ` +
      `${result.service}'s upload folder (${result.paths.map(inertPath).join(", ")}); ` +
      `${missing} ${missing === 1 ? "link" : "links"} unaccounted for. `;
  const cut = result.complete ? "" : "AI-DLC could not search an upload folder to the end. ";
  // The leading words are the refusal callers and scripts already match on.
  return `${inertPath(subject)} is multiply linked (a hardlink) and is not trusted${path === null ? "" : `: ${inertPath(path)}`}. ` +
    `${where}${cut}` +
    "A hardlink can alias content from elsewhere on the filesystem into this directory; backup and sync " +
    `clients commonly make them. ${HARDLINK_REMEDY}`;
}
