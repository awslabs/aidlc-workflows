#!/usr/bin/env bun
// compose.ts — AIDLC plugin SessionStart compose hook and importable composer.
//
// Replaces the former compose.sh + compose-contributions.ts + compose-fragments.ts
// trio. Folding to one TS file removes the shell-portability bug class entirely:
// GNU-only `sed -i` becomes replaceAll; the `cp -rn || cp -r` no-clobber (which
// clobbers on BSD/coreutils>=9.2) becomes an existsSync guard + cpSync; every
// failure is caught and logged to the hooks-health file instead of swallowed by
// `2>/dev/null || true`.
//
// Runs on SessionStart (Claude/Codex/Cursor/Kiro IDE) or explicitly on Kiro CLI. Harness-agnostic:
//   PLUGIN_ROOT   ← CLAUDE_PLUGIN_ROOT | PLUGIN_ROOT | AIDLC_PLUGIN_ROOT |
//                   this file's parent plugin directory
//   PROJECT_DIR   ← CLAUDE_PROJECT_DIR | AIDLC_PROJECT_DIR | PWD  (Codex unsets the first)
//   HARNESS_LEAF  ← AIDLC_HARNESS_DIR  (".claude" default)
//
// Steps: (1) copy new stages/scopes/agents/knowledge/sensors/tools with
// {{HARNESS_DIR}} substitution, no-clobber; (2) merge contributions
// (produces/consumes/sensors set-union +
// prose fragments spliced) into stage SOURCE — durable across recompiles;
// (3) recompile the graph. Idempotent + short-circuits when nothing changed.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Started with plain Bun in a project (the plugin guide's typed Kiro composer
// command), Bun has loaded the project's .env files before this line. The
// installed tree in that folder owns which of their names AI-DLC ignores and
// drops them as its runtime-paths module loads (dropDotenvNames), so it loads
// before any name below is read. A folder with no tree loads nothing.
await import(join(process.cwd(), process.env.AIDLC_HARNESS_DIR || ".claude", "tools", "aidlc-runtime-paths.ts")).catch(() => {});

const PLUGIN_ROOT =
  process.env.CLAUDE_PLUGIN_ROOT ||
  process.env.PLUGIN_ROOT ||
  process.env.AIDLC_PLUGIN_ROOT ||
  dirname(dirname(fileURLToPath(import.meta.url)));
const PROJECT_DIR = resolve(
  process.env.CLAUDE_PROJECT_DIR ||
    process.env.AIDLC_PROJECT_DIR ||
    process.env.PWD ||
    process.cwd(),
);
const HARNESS_LEAF = process.env.AIDLC_HARNESS_DIR || ".claude";
const HARNESS_DIR = join(PROJECT_DIR, HARNESS_LEAF);
const HARNESS_NAME = (() => {
  const explicit = process.env.AIDLC_HARNESS_NAME?.trim();
  if (explicit) return explicit;
  try {
    const parsed = JSON.parse(
      readFileSync(join(HARNESS_DIR, "tools", "data", "harness.json"), "utf-8"),
    ) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
  } catch {
    // Legacy installs did not record a distribution name.
  }
  if (HARNESS_LEAF === ".aidlc") {
    if (existsSync(join(PROJECT_DIR, ".github", "hooks", "aidlc.json"))) return "copilot";
    const antiHooks = join(PROJECT_DIR, ".agents", "hooks.json");
    if (existsSync(antiHooks)) {
      try {
        const raw = readFileSync(antiHooks, "utf-8");
        if (raw.includes("aidlc-antigravity-adapter") || raw.includes("adapter antigravity")) {
          return "antigravity";
        }
      } catch {
        // ignore unreadable user-owned hooks.json
      }
    }
    return "opencode";
  }
  return HARNESS_LEAF.replace(/^\./, "");
})();
// Whether the .kiro tree is the KAS layout (Markdown agents, standalone hook
// JSON) rather than the agent-v1 JSON layout. Same reading as the runtime's
// kiroTreeLayout (core/tools/aidlc-runtime-paths.ts), which this template ships
// without: harness.json's kiroLayout, else the row name trees carried before it,
// else the conductor file. `kiro-ide` names only the KAS adapter.
const KIRO_KAS_LAYOUT = (() => {
  if (HARNESS_LEAF !== ".kiro") return false;
  if (process.env.AIDLC_HARNESS_NAME?.trim() === "kiro-ide") return true;
  try {
    const parsed = JSON.parse(
      readFileSync(join(HARNESS_DIR, "tools", "data", "harness.json"), "utf-8"),
    ) as { kiroLayout?: unknown; name?: unknown; distribution?: unknown };
    if (parsed.kiroLayout === "kas" || parsed.kiroLayout === "agent-v1") {
      return parsed.kiroLayout === "kas";
    }
    const row = typeof parsed.name === "string" ? parsed.name : parsed.distribution;
    if (row === "kiro-ide" || row === "kiro") return row === "kiro-ide";
  } catch {
    // A tree without readable metadata still has its conductor file.
  }
  return existsSync(join(HARNESS_DIR, "agents", "aidlc-aidlc.md")) || existsSync(join(HARNESS_DIR, "agents", "aidlc.md"));
})();
const IS_COPILOT = HARNESS_NAME === "copilot";
const IS_ANTIGRAVITY = HARNESS_NAME === "antigravity";
const IS_OPENCODE = HARNESS_NAME === "opencode";
const STAGES_DIR = join(HARNESS_DIR, "aidlc-common", "stages");
// The harness's skill-discovery root: Copilot's .github/skills, Codex's and
// Antigravity's .agents/skills, else <harnessDir>/skills.
const SKILLS_DIR = IS_COPILOT
  ? join(PROJECT_DIR, ".github", "skills")
  : IS_ANTIGRAVITY || (HARNESS_NAME === "codex" && !existsSync(join(HARNESS_DIR, "skills")))
    ? join(PROJECT_DIR, ".agents", "skills")
    : join(HARNESS_DIR, "skills");
const PHASES = ["initialization", "ideation", "inception", "construction", "operation"];
const SCOPE_TABLE_END = "<!-- END: compiled scope grid -->";
const STAGE_TABLE_END = "<!-- END: compiled stage graph -->";
type ParseStageFrontmatter = (raw: string) => Record<string, unknown>;
interface InstalledAidlcLib {
  hooksHealthDir?: (projectDir: string) => string;
  committedTextBytes?: (bytes: Buffer) => Buffer;
  writeHookStatusFile?: (healthDir: string, fileName: string, data: string) => boolean;
  removeHookStatusFile?: (healthDir: string, fileName: string) => boolean;
  parseStageFrontmatter?: ParseStageFrontmatter;
  acquireAuditLock?: (
    projectDir: string,
    maxRetries?: number,
    retryMs?: number,
  ) => boolean;
  releaseAuditLock?: (projectDir: string) => void;
  markdownBlocks?: (content: string) => { lines: Array<{ kind: string }> };
}
interface InstalledStageSchema {
  validateStageFrontmatter?: (
    obj: unknown,
  ) => { valid: boolean; errors?: string[] };
}

// Plugin prose gets core's invocation tokens (the INVOKE and TOOL_PREFIX ones) for the
// channel the installed tree was projected for; the installed module knows it.
type ProjectTokens = (text: string, harnessDir: string) => string;
// An installed tree from before projectInvocationTokens existed (not yet
// refreshed with `aidlc config`) still composes: compose runs under Bun, so the
// copy channel's dispatcher line works for that tree until it is refreshed.
// Token names are assembled, not written whole: this file ships verbatim in
// every installed tree, which must carry no unprojected invocation token.
const tokenName = (name: string): string => `{{${name}}}`;
const copyChannelTokens: ProjectTokens = (text, harnessDir) => text
  .replaceAll(tokenName("HARNESS_DIR"), harnessDir)
  .replaceAll(tokenName("INVOKE"), `bun ${harnessDir}/tools/aidlc.ts`)
  .replaceAll(tokenName("TOOL_PREFIX"), `bun ${harnessDir}/tools/`);
const projectPluginTokens: ProjectTokens = await import(join(HARNESS_DIR, "tools", "aidlc-command.ts"))
  .then((m) => typeof m.projectInvocationTokens === "function" ? m.projectInvocationTokens as ProjectTokens : copyChannelTokens)
  .catch(() => copyChannelTokens);
// The installed engine's quoting for a folder in a command compose prints; a
// tree without it gets the folder as it is.
const quoteArgument: (value: string) => string = await import(join(HARNESS_DIR, "tools", "aidlc-runtime-paths.ts"))
  .then((m) => typeof m.quoteCommandArgument === "function" ? (value: string) => m.quoteCommandArgument(value) as string : (value: string) => value)
  .catch(() => (value: string) => value);
// The installed tree's launch up to a tool's path, for a command compose names
// for the agent: with a copy launch's two Bun options when the tree holds their
// config file (copyLaunchPrefix), in the spelling of the harness the tree is,
// the one its allowlists pre-approve; plain bun in a tree from before that file.
const toolLaunch: string = await import(join(HARNESS_DIR, "tools", "aidlc-runtime-paths.ts"))
  .then((m) => typeof m.copyLaunchPrefix === "function" && typeof m.BUN_LAUNCH_CONFIG === "string" &&
      existsSync(join(HARNESS_DIR, "tools", m.BUN_LAUNCH_CONFIG))
    ? m.copyLaunchPrefix(HARNESS_LEAF, HARNESS_NAME) as string
    : "bun")
  .catch(() => "bun");
// The installed tree's Bun options for a tool it runs (bunLaunchFlags: its
// config by full path, and --no-env-file), so compose's own children keep the
// project's bunfig.toml and .env out; a tree from before them gives none.
const bunLaunchFlags: () => string[] = await import(join(HARNESS_DIR, "tools", "aidlc-runtime-paths.ts"))
  .then((m) => typeof m.bunLaunchFlags === "function" ? () => m.bunLaunchFlags() as string[] : () => [])
  .catch(() => () => []);
// The person runs AI-DLC as `aidlc`: the installed tree was set up for it
// (`aidlc plugin test` runs compose as Bun, in a copy of a native project). A
// tree from before projectInvocationTokens has only the compiled engine's word.
const NATIVE_CHANNEL = Boolean(process.env.AIDLC_COMPILED_EXECUTABLE?.trim()) ||
  projectPluginTokens(tokenName("INVOKE"), HARNESS_LEAF) === "aidlc";

let installedLibPromise: Promise<InstalledAidlcLib | null> | null = null;
let installedSchemaPromise: Promise<InstalledStageSchema | null> | null = null;
let composeOwnsWorkspaceLock = false;

function installedAidlcLib(): Promise<InstalledAidlcLib | null> {
  installedLibPromise ??= import(join(HARNESS_DIR, "tools", "aidlc-lib.ts"))
    .then((module) => module as InstalledAidlcLib)
    .catch(() => null);
  return installedLibPromise;
}

async function composeLockRetries(): Promise<number> {
  // Resolve from the installed engine: this template is copied into plugins,
  // so repository-relative imports would break emitted hooks.
  try {
    const budget = await import(join(HARNESS_DIR, "tools", "aidlc-runtime-budget.ts"));
    if (Number.isSafeInteger(budget.LONG_SUBPROCESS_TIMEOUT_MS) &&
      budget.LONG_SUBPROCESS_TIMEOUT_MS > 0) {
      return Math.ceil(budget.LONG_SUBPROCESS_TIMEOUT_MS / 100);
    }
  } catch { /* Older source installs do not contain the shared policy module. */ }
  return 9000; // Fifteen-minute compatibility backstop, at the existing 100ms cadence.
}

function installedStageSchema(): Promise<InstalledStageSchema | null> {
  installedSchemaPromise ??= import(join(HARNESS_DIR, "tools", "aidlc-stage-schema.ts"))
    .then((module) => module as InstalledStageSchema)
    .catch(() => null);
  return installedSchemaPromise;
}

function installedGraphSupportsInheritedLock(): boolean {
  try {
    return readFileSync(
      join(HARNESS_DIR, "tools", "aidlc-graph.ts"),
      "utf-8",
    ).includes("AIDLC_WORKSPACE_LOCK_OWNER_PID");
  } catch {
    return false;
  }
}

function slugFromPath(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop()!.replace(/\.md$/, "");
}

const SAFE_PLUGIN_KEY = /^[a-z][a-z0-9-]*$/;

function pluginNameFromRoot(): string {
  const supplied = process.env.AIDLC_PLUGIN_KEY?.trim();
  if (supplied && SAFE_PLUGIN_KEY.test(supplied)) return supplied;
  if (!PLUGIN_ROOT) return "plugin";
  // The plugin's own manifest names it whatever the host calls it; a build
  // from before it travelled with the plugin named the host package aidlc-<name>.
  try {
    const own = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".aidlc-plugin", "plugin.json"), "utf-8"));
    const name = typeof own?.name === "string" ? own.name.trim() : "";
    if (SAFE_PLUGIN_KEY.test(name)) return name;
  } catch { /* fall through to the host manifest */ }
  for (const md of [
    ".claude-plugin",
    ".codex-plugin",
    ".opencode-plugin",
    ".cursor-plugin",
    ".plugin",
    ".kiro-plugin",
  ]) {
    try {
      const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, md, "plugin.json"), "utf-8"));
      if (typeof m?.name === "string" && m.name.startsWith("aidlc-")) {
        const key = m.name.slice("aidlc-".length);
        if (SAFE_PLUGIN_KEY.test(key)) return key;
      }
    } catch { /* try next / fall through */ }
  }
  const fromContent = firstPluginFieldInPlugin();
  if (fromContent) return fromContent;
  const parts = PLUGIN_ROOT.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 2] || parts[parts.length - 1] || "plugin";
}

function firstPluginFieldInPlugin(): string | null {
  const roots = ["stages", "scopes", "contributions"];
  const visit = (dir: string): string | null => {
    if (!existsSync(dir)) return null;
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        const nested = visit(path);
        if (nested) return nested;
        continue;
      }
      if (!entry.endsWith(".md")) continue;
      const match = readFileSync(path, "utf-8").match(
        /^plugin:\s*([a-z][a-z0-9-]*)\s*$/m,
      );
      if (match) return match[1];
    }
    return null;
  };
  for (const root of roots) {
    const found = visit(join(PLUGIN_ROOT, root));
    if (found) return found;
  }
  return null;
}

// The plugin's stable IDENTITY, computed once up front so every per-plugin
// artifact (the drops file, the retry marker) is keyed the same way — including
// on the early-exit guards, which flush drops before the main body runs. NOT the
// plugin-root basename: a projection root is `dist/plugins/<name>/<harness>`, so
// its basename is the harness leaf (claude/kiro), shared by every plugin — keying
// on it would let two plugins on one harness clobber each other's drops/retry
// files. Transactional sync injects the normalized host-manifest key; direct
// compatibility composition derives the same key from that manifest.
const PLUGIN_NAME = pluginNameFromRoot();
const PLUGIN_KEY = PLUGIN_NAME.replace(/[^\w.-]/g, "_");

// Resolve the hooks-health dir from the INSTALLED tree so compose drops land
// exactly where core hooks write theirs (hooksHealthDir under docsRoot) and where
// --doctor scans, not a bespoke flat path, which nothing reads. Memoized; falls
// back to the workspace-level dir if the lib can't be loaded (e.g. a partial
// install), so a drop is never lost.
let _healthDir: string | null = null;
async function resolveHealthDir(): Promise<string> {
  if (_healthDir) return _healthDir;
  let dir: string;
  const lib = await installedAidlcLib();
  if (typeof lib?.hooksHealthDir === "function") {
    dir = lib.hooksHealthDir(PROJECT_DIR);
  } else {
    dir = join(PROJECT_DIR, "aidlc", "spaces", "default", "intents", ".aidlc-engine", "hooks-health");
  }
  _healthDir = dir;
  return dir;
}

// Buffer drops synchronously so callers stay sync; flush to disk once at the end
// (and eagerly on the pre-guard early exits). No silent failures. Each drop is
// tagged with a severity so --doctor can FAIL on a genuinely-degrading drop
// (a half-applied contribution, a failed compile) but treat a benign/expected one
// (a documented-deferred surface declared, a version-skew skip) as advisory. The
// severity is a leading `[degraded]`/`[advisory]` token on the reason field.
type DropSeverity = "degraded" | "advisory";
const _drops: string[] = [];
const _installedToolPayloadDrops: string[] = [];
let installedToolPayloadAuditRan = false;
function dropLine(reason: string, severity: DropSeverity): string {
  return `${new Date().toISOString()}\t[${severity}] ${reason.replace(/\r?\n/g, " ")}`;
}
function recordDrop(reason: string, severity: DropSeverity = "degraded"): void {
  _drops.push(dropLine(reason, severity));
}
function recordInstalledToolPayloadDrop(reason: string): void {
  _installedToolPayloadDrops.push(dropLine(reason, "advisory"));
}
// Flush drops as the CURRENT run's complete record: OVERWRITE (not append), and
// REMOVE the file when the run had none. So the drops file always reflects only
// the latest compose — it self-clears when the cause is fixed and re-composed,
// and can't grow unboundedly on a persistent collision. Doctor reading
// it therefore sees a live signal, not accumulated history.
// The drops file is PER-PLUGIN (`plugin-compose-<PLUGIN_KEY>.drops`), not a
// single shared file: SessionStart runs one compose per installed plugin against
// the same project, and an overwrite-per-run shared file let the LAST plugin win
// — a clean plugin's compose (or an early-exit guard) deleted another plugin's
// live degraded drop, so doctor went green. Per-plugin files isolate
// each plugin's signal; doctor globs `*.drops` and aggregates them all.
// The file goes through the installed engine's hook status writer and
// remover, which go through no link inside the record; an engine from before
// them keeps the plain write and removal until it is upgraded.
async function writeDropFile(healthDir: string, fileName: string, data: string): Promise<void> {
  const lib = await installedAidlcLib();
  if (typeof lib?.writeHookStatusFile === "function") {
    lib.writeHookStatusFile(healthDir, fileName, data);
    return;
  }
  mkdirSync(healthDir, { recursive: true });
  writeFileSync(join(healthDir, fileName), data, { flag: "w" });
}

async function removeDropFile(healthDir: string, fileName: string): Promise<void> {
  const lib = await installedAidlcLib();
  if (typeof lib?.removeHookStatusFile === "function") {
    lib.removeHookStatusFile(healthDir, fileName);
    return;
  }
  const dropFile = join(healthDir, fileName);
  if (existsSync(dropFile)) rmSync(dropFile, { force: true });
}

async function flushDrops(): Promise<void> {
  try {
    const healthDir = await resolveHealthDir();
    const dropName = `plugin-compose-${PLUGIN_KEY}.drops`;
    if (_drops.length === 0) {
      await removeDropFile(healthDir, dropName);
    } else {
      await writeDropFile(healthDir, dropName, _drops.map((l) => l + "\n").join(""));
    }
  } catch { /* truly non-fatal */ }
  _drops.length = 0;
}

// Installed test/fixture payloads are a property of ONE harness's installed
// tools tree, not of whichever plugin happens to compose next. Legacy compose
// versions recorded no tool-file provenance, so audit them in an ownership-
// neutral file instead of blaming every current plugin through its per-plugin
// drops record. The record is keyed by the harness leaf: each compose scans
// only its own HARNESS_DIR/tools, so a clean compose on one harness (e.g.
// .codex) must never erase the advisory another harness (.claude) still needs.
// --doctor scans every *.drops file in the health dir, so scoped names stay
// visible.
const HARNESS_KEY = HARNESS_LEAF.replace(/^\./, "").replace(/[^\w.-]/g, "_") || "harness";
async function flushInstalledToolPayloadDrops(): Promise<void> {
  if (!installedToolPayloadAuditRan) return;
  try {
    const healthDir = await resolveHealthDir();
    const dropName = `plugin-compose-installed-tool-payloads-${HARNESS_KEY}.drops`;
    if (_installedToolPayloadDrops.length === 0) {
      await removeDropFile(healthDir, dropName);
    } else {
      await writeDropFile(healthDir, dropName, _installedToolPayloadDrops.map((line) => line + "\n").join(""));
    }
  } catch { /* truly non-fatal */ }
  _installedToolPayloadDrops.length = 0;
  installedToolPayloadAuditRan = false;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function installedOrchestratorSkillPath(): string {
  const harnessSkill = join(SKILLS_DIR, "aidlc", "SKILL.md");
  if (existsSync(harnessSkill)) return harnessSkill;
  const agentsSkill = join(PROJECT_DIR, ".agents", "skills", "aidlc", "SKILL.md");
  if (existsSync(agentsSkill)) return agentsSkill;
  return harnessSkill;
}

// The generated scope and stage tables live in tables.md beside the skill; an
// install from before that keeps them in SKILL.md itself.
function installedSkillTablesPath(): string {
  const skill = installedOrchestratorSkillPath();
  const tables = join(dirname(skill), "tables.md");
  return existsSync(tables) ? tables : skill;
}

function selectedPlugins(): Set<string> | null {
  try {
    const raw = readFileSync(join(HARNESS_DIR, "tools", "data", "harness.json"), "utf-8");
    const parsed = JSON.parse(raw) as { plugins?: unknown };
    if (!Object.hasOwn(parsed, "plugins")) return null;
    if (!Array.isArray(parsed.plugins)) return null;
    const names = parsed.plugins.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return new Set(names.map((s) => s.trim()));
  } catch {
    return null;
  }
}

function pluginEnabledBySelection(): boolean {
  // Keep in sync with aidlc-lib.ts stageEnabledBySelection.
  const selected = selectedPlugins();
  return selected === null || selected.has(PLUGIN_NAME);
}

export function selectCommandForPlugin(): string {
  const selected = selectedPlugins();
  const names = new Set<string>(selected ?? ["aidlc"]);
  names.add(PLUGIN_NAME);
  const selection = [...names].sort().join(",");
  return NATIVE_CHANNEL
    ? `aidlc engine plugin select ${selection}`
    : `${toolLaunch} ${HARNESS_LEAF}/tools/aidlc-utility.ts select-plugins ${selection}`;
}

// The engine command that adds this plugin's rules to the rule files.
// The engine's syncCommand rule (hostListsPlugins): only Claude Code and Codex
// list their plugins, so every other host's sync names the plugin's folder.
export function syncCommandForPlugin(): string {
  const sync = NATIVE_CHANNEL ? "aidlc engine plugin sync" : `${toolLaunch} ${HARNESS_LEAF}/tools/aidlc-plugin.ts sync`;
  return HARNESS_NAME === "claude" || HARNESS_NAME === "codex" ? sync : `${sync} --plugin-root ${quoteArgument(PLUGIN_ROOT)}`;
}

function installedToolCommand(tool: "utility" | "graph" | "runner", args: string[]): string[] {
  const executable = process.env.AIDLC_COMPILED_EXECUTABLE?.trim();
  if (!executable) {
    const files = {
      utility: "aidlc-utility.ts",
      graph: "aidlc-graph.ts",
      runner: "aidlc-runner-gen.ts",
    };
    return [process.execPath, ...bunLaunchFlags(), join(HARNESS_DIR, "tools", files[tool]), ...args];
  }
  if (tool === "utility") return [executable, "engine", "gen", ...args];
  if (tool === "graph") return [executable, "engine", "graph", ...args];
  if (args[0] === "write") return [executable, "engine", "gen", "runners", ...args.slice(1)];
  if (args[0] === "check") return [executable, "engine", "gen", "runners", "--check", ...args.slice(1)];
  if (args[0] === "scopes") return [executable, "engine", "gen", "runner-scopes", ...args.slice(1)];
  if (args[0] === "list") return [executable, "engine", "gen", "runner-list", ...args.slice(1)];
  throw new Error(`No compiled dispatcher route for aidlc-runner-gen ${args.join(" ")}`);
}

function installedToolEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Pin the RESOLVED project dir for spawned tools: a relative
    // CLAUDE_PROJECT_DIR inherited via process.env would re-resolve against
    // the child's cwd (landing on <proj>/<proj>), and a path-variant spelling
    // would key a different workspace-lock hash than the one this hook holds.
    // AIDLC_PROJECT_DIR outranks CLAUDE_PROJECT_DIR in resolveProjectDir.
    AIDLC_PROJECT_DIR: PROJECT_DIR,
    AIDLC_HARNESS_DIR: HARNESS_LEAF,
    AIDLC_HARNESS_NAME: HARNESS_NAME,
    AIDLC_STAGE_GRAPH: join(HARNESS_DIR, "tools", "data", "stage-graph.json"),
    AIDLC_SCOPE_GRID: join(HARNESS_DIR, "tools", "data", "scope-grid.json"),
    AIDLC_STAGES_DIR: STAGES_DIR,
    AIDLC_SENSORS_DIR: join(HARNESS_DIR, "sensors"),
    AIDLC_SCOPES_DIR: join(HARNESS_DIR, "scopes"),
    AIDLC_AGENTS_DIR: join(HARNESS_DIR, "agents"),
    AIDLC_RULES_DIR: join(PROJECT_DIR, "aidlc", "spaces", "default", "memory"),
    ...(composeOwnsWorkspaceLock
      ? { AIDLC_WORKSPACE_LOCK_OWNER_PID: String(process.pid) }
      : {}),
  };
}

function refreshSkillGeneratedRegion(
  verb: "scope-table" | "stage-table",
  endMarker: string,
): void {
  const skillMd = installedSkillTablesPath();
  if (!existsSync(skillMd)) {
    recordDrop(`${verb} refresh skipped: ${relative(PROJECT_DIR, skillMd)} not present in this install`, "advisory");
    return;
  }

  const before = readFileSync(skillMd, "utf-8").replace(/\r\n/g, "\n");
  const kind = verb === "stage-table" ? "stage graph" : "scope grid";
  const beginMatch = before.match(
    new RegExp(`<!-- BEGIN: compiled ${kind}[^\\n]* -->`),
  );
  if (!beginMatch || beginMatch.index === undefined) {
    recordDrop(`${verb} refresh skipped: ${basename(skillMd)} missing BEGIN marker`, "advisory");
    return;
  }
  const beginIdx = beginMatch.index;
  const endIdx = before.indexOf(endMarker, beginIdx);
  if (endIdx === -1) {
    recordDrop(`${verb} refresh failed: ${basename(skillMd)} missing END marker after BEGIN marker`);
    return;
  }

  const [command, ...args] = installedToolCommand("utility", [verb]);
  const r = spawnSync(command, args, {
    cwd: PROJECT_DIR,
    encoding: "utf-8",
    env: installedToolEnv(),
  });
  if (r.status !== 0) {
    recordDrop(`aidlc-utility ${verb} failed: ${(r.stderr || r.stdout || "").slice(0, 400)}`);
    return;
  }

  const region = (r.stdout || "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (
    !new RegExp(`<!-- BEGIN: compiled ${kind}[^\\n]* -->`).test(region) ||
    !region.includes(endMarker)
  ) {
    recordDrop(`aidlc-utility ${verb} emitted an invalid generated region`);
    return;
  }

  const after =
    before.slice(0, beginIdx) +
    region +
    before.slice(endIdx + endMarker.length);
  if (after !== before) writeFileSync(skillMd, after);
}

// Does the INSTALLED engine accept a frontmatter key? Probes the installed
// validator (not our own copy) so compose never writes a key an older shipped
// engine would reject — which would permanently break that install's graph
// compile with only a drops line as evidence. Run the installed
// validateStageFrontmatter against a minimal-but-valid stage carrying the key; if
// it rejects specifically because of that key, the merge is unsafe here. Fails
// OPEN (returns true) if the lib can't be loaded — a partial install already
// can't compile, so we don't add a second failure mode.
async function installedSchemaAccepts(key: string, sampleValue: unknown): Promise<boolean> {
  const schema = await installedStageSchema();
  if (typeof schema?.validateStageFrontmatter === "function") {
    try {
      const base: Record<string, unknown> = {
        slug: "probe-stage", phase: "construction", execution: "ALWAYS", condition: "always",
        lead_agent: "aidlc-quality-agent", support_agents: [], mode: "inline",
        produces: [], consumes: [], requires_stage: [], inputs: "x", outputs: "y",
      };
      const withKey = { ...base, [key]: sampleValue };
      const res = schema.validateStageFrontmatter(withKey);
      if (res.valid) return true;
      const errs: string[] = res.errors ?? [];
      return !errs.some((e) => e.includes(key));
    } catch {
      return true; // probe failed → don't block (see note above)
    }
  }
  return true; // module unavailable → don't block (see note above)
}

export async function compose(): Promise<void> {
if (!existsSync(join(HARNESS_DIR, "tools", "aidlc-graph.ts"))) {
  return; // not an AIDLC project — nothing to do (no drop: not our project)
}
// A set-but-wrong PLUGIN_ROOT (e.g. a mistyped path from a hand-run command)
// would otherwise pass the non-empty check and then find nothing to copy/merge —
// a silent no-op. Record it so it surfaces in --doctor rather than looking clean.
if (!existsSync(PLUGIN_ROOT)) {
  recordDrop(`plugin root does not exist: "${PLUGIN_ROOT}" — check the AIDLC_PLUGIN_ROOT path`);
  await flushDrops();
  return;
}

const lockLib = await installedAidlcLib();
if (
  typeof lockLib?.acquireAuditLock !== "function" ||
  typeof lockLib.releaseAuditLock !== "function" ||
  !installedGraphSupportsInheritedLock()
) {
  recordDrop(
    "plugin compose skipped: installed engine lacks shared compose/graph workspace-lock support; re-copy the current dist/<harness>/ shell and retry",
  );
  await flushDrops();
  return;
}
// A sibling compose can hold the lock across compilation and runner generation.
// Use the installed compound-work backstop without changing owner/reaper rules.
if (!lockLib.acquireAuditLock(PROJECT_DIR, await composeLockRetries())) {
  recordDrop("plugin compose skipped: could not acquire the shared workspace lock");
  await flushDrops();
  return;
}
composeOwnsWorkspaceLock = true;
try {
const composeFileSnapshots = new Map<string, Buffer | null>();
let composeTransactionOpen = true;
function writeComposeFile(path: string, data: string | Buffer): void {
  if (composeTransactionOpen && !composeFileSnapshots.has(path)) {
    composeFileSnapshots.set(path, existsSync(path) ? readFileSync(path) : null);
  }
  writeFileSync(path, data);
}
function removeComposeFile(path: string): void {
  if (!existsSync(path)) return;
  if (composeTransactionOpen && !composeFileSnapshots.has(path)) {
    composeFileSnapshots.set(path, readFileSync(path));
  }
  rmSync(path, { force: true });
}
function commitComposeWrites(): void {
  composeTransactionOpen = false;
  composeFileSnapshots.clear();
}
function rollbackComposeWrites(): void {
  if (!composeTransactionOpen) return;
  const failures: string[] = [];
  for (const [path, before] of [...composeFileSnapshots.entries()].reverse()) {
    try {
      if (before === null) rmSync(path, { force: true });
      else writeFileSync(path, before);
    } catch (e) {
      failures.push(`${relative(PROJECT_DIR, path)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  composeTransactionOpen = false;
  composeFileSnapshots.clear();
  if (failures.length > 0) {
    recordDrop(`compose rollback could not restore ${failures.join("; ")}`);
  }
}
// --- what this plugin installed ---------------------------------------------
// The same hash-proven record `aidlc engine plugin sync` writes and reads
// (tools/data/plugin-owned-<key>.json: project-relative forward-slash paths, a
// sha256 per file). It is what lets a re-compose tell the plugin's own older
// copy (replace it) from a copy the person changed (report it). Without it
// every differing file was a collision, so a plugin's fix to a sensor or tool
// never reached a project composed without sync in front (the Kiro CLI
// fallback, a hand run, the plugin test tool).
const ownedRecordPath = join(HARNESS_DIR, "tools", "data", `plugin-owned-${PLUGIN_KEY}.json`);
// A file's identity is its committed text (the installed engine's rule: CRLF
// reads as LF, so a checkout that turns line endings is no change). An engine
// without the rule compares raw bytes, as before.
const committedText: (bytes: Buffer) => Buffer =
  typeof lockLib.committedTextBytes === "function" ? lockLib.committedTextBytes : (bytes) => bytes;
const sha256Of = (bytes: Buffer): string => `sha256:${createHash("sha256").update(committedText(bytes)).digest("hex")}`;
// A record written before the rule holds the raw-bytes digest of a CRLF file;
// identical bytes are no change either, so that record proves the file too.
const recordedDigestMatches = (bytes: Buffer, recorded: string): boolean =>
  recorded === sha256Of(bytes) || recorded === `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const projectRelPosix = (path: string): string => relative(PROJECT_DIR, path).replace(/\\/g, "/");
let _priorOwned: Map<string, string> | null = null;
function priorOwned(): Map<string, string> {
  if (_priorOwned) return _priorOwned;
  const out = new Map<string, string>();
  try {
    const parsed = JSON.parse(readFileSync(ownedRecordPath, "utf-8")) as {
      schemaVersion?: unknown;
      name?: unknown;
      files?: unknown;
    };
    if (parsed.schemaVersion === 1 && parsed.name === PLUGIN_KEY && Array.isArray(parsed.files)) {
      for (const file of parsed.files as Array<{ path?: unknown; sha256?: unknown }>) {
        if (typeof file?.path === "string" && typeof file?.sha256 === "string") out.set(file.path, file.sha256);
      }
    }
  } catch {
    // No record yet: a first compose, or a project composed before the record
    // existed. Every differing file is then reported, never overwritten.
  }
  _priorOwned = out;
  return out;
}
// Files this run wrote, replaced, or found byte-identical to the plugin's copy.
const ownedThisRun = new Map<string, string>();
// The knowledge preflight: its marker line and the paragraph below it, where the
// after-preflight persona anchor lands. It is the one part of a plugin agent the
// plugin builder writes, and its wording moves with AI-DLC releases. 2.11.0 never
// recorded an agent the harness reshapes at install, so a file that is this copy
// everywhere but there is the plugin's own older copy; any other difference may
// be the person's, and stays theirs.
const KNOWLEDGE_PREFLIGHT = /^<!-- aidlc-delegated-knowledge-preflight -->\n[^\n]*\n/m;
function sameButKnowledgePreflight(installed: Buffer, current: Buffer): boolean {
  const own = committedText(current).toString("utf-8");
  const ownBlock = KNOWLEDGE_PREFLIGHT.exec(own);
  const theirs = committedText(installed).toString("utf-8");
  if (!ownBlock || !KNOWLEDGE_PREFLIGHT.test(theirs)) return false;
  return theirs.replace(KNOWLEDGE_PREFLIGHT, () => ownBlock[0]) === own;
}

if (!pluginEnabledBySelection()) {
  // The plugin test tool composes into a copy and sets this when the project
  // it copied does not have the plugin: the select knows only installed plugins.
  const installFirst = process.env.AIDLC_PLUGIN_TEST_NOT_INSTALLED === "1"
    ? `${PLUGIN_NAME} is not installed in this project yet: install it there first, then `
    : "";
  recordDrop(
    `plugin "${PLUGIN_NAME}" composed but is not enabled by tools/data/harness.json; ${installFirst}run \`${selectCommandForPlugin()}\` to expose its stages, scopes, and runners`,
    "advisory",
  );
}

// --- helpers ---------------------------------------------------------------

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

// Destination-tree walk for the installed-tools audit. Unlike walk(), which
// only ever traverses trusted projection sources, this walks the USER-writable
// installed tree, which can contain legacy junk including symlinks: lstat every
// entry and never follow a link, so a circular directory link cannot ELOOP and
// an external directory link cannot pull unrelated trees into the audit or
// escape the tools root. A symlink is returned as a leaf so name-based payload
// matching still sees a linked "tests" dir or "*.test.ts" file. An entry that
// vanishes mid-scan is skipped; a readdir failure propagates to the caller,
// which degrades the audit rather than aborting composition.
function walkInstalledNoFollow(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      continue; // vanished mid-scan
    }
    if (st.isDirectory()) out.push(...walkInstalledNoFollow(p));
    else out.push(p);
  }
  return out;
}

type CopyContext = { file: string; rel: string; content: string };
type CopyPrecheck = (ctx: CopyContext & { dest: string }) => boolean;
type CopyTransform = (ctx: CopyContext) => string;
type ExistingCopyAction = "compare" | "handled" | "written";
type ExistingCopyHandler = (
  ctx: CopyContext & { dest: string; installed: Buffer },
) => ExistingCopyAction;

function frontmatterName(content: string): string | null {
  return frontmatterScalar(content, "name");
}

function yamlScalarValue(raw: string): string | null {
  const value = raw.trim();
  const doubleQuoted = value.match(/^"((?:\\.|[^"])*)"(?:\s+#.*)?$/);
  if (doubleQuoted) {
    try {
      return JSON.parse(`"${doubleQuoted[1]}"`) as string;
    } catch {
      return doubleQuoted[1];
    }
  }
  const singleQuoted = value.match(/^'((?:''|[^'])*)'(?:\s+#.*)?$/);
  if (singleQuoted) return singleQuoted[1].replaceAll("''", "'");
  const bare = value.replace(/\s+#.*$/, "").trim();
  return bare || null;
}

// Read one top-level frontmatter scalar for parser-unavailable safety checks.
// Handles the quoted and unquoted forms accepted by the real YAML parser.
function frontmatterScalar(content: string, key: string): string | null {
  const match = frontmatter(content).match(
    new RegExp(`^${escapeRegExp(key)}:\\s*(.*?)\\s*$`, "m"),
  );
  if (!match) return null;
  return yamlScalarValue(match[1]);
}

function installedNameRoster(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const path = join(dir, file);
    try {
      if (statSync(path).isDirectory()) continue;
      const name = frontmatterName(readFileSync(path, "utf-8"));
      if (name && !out.has(name)) out.set(name, path);
    } catch {
      // Installed loader owns malformed-file handling. Compose only needs the
      // parseable names for no-clobber by frontmatter name.
    }
  }
  return out;
}

// Why a plugin's agent or scope file cannot join the installed ones, or null:
// its plugin identity, or a name an installed file already has.
function installedNameRefusal(
  installedByName: ReadonlyMap<string, string>,
  kind: "agents" | "scopes",
  { file, dest, content }: { file: string; dest: string; content: string },
): string | null {
  // `aidlc-` is core's namespace: a scope declaring an aidlc--prefixed
  // plugin: would generate a runner dir on core's `aidlc-<name>` path and
  // silently clobber it. Reject the file, mirroring the compile-side guard.
  const declaredPlugin = frontmatterScalar(content, "plugin");
  if (declaredPlugin?.startsWith("aidlc-")) {
    return `plugin "${PLUGIN_NAME}" ${kind} file "${relative(PLUGIN_ROOT, file)}" declares plugin "${declaredPlugin}"; the "aidlc-" prefix is reserved for core (it collides with core runner paths); not copied`;
  }
  if (declaredPlugin !== PLUGIN_NAME) {
    return `plugin "${PLUGIN_NAME}" ${kind} file "${relative(PLUGIN_ROOT, file)}" declares ${declaredPlugin ? `plugin "${declaredPlugin}"` : "no plugin identity"}; owned plugin content must match the host manifest identity; not copied`;
  }
  const name = frontmatterName(content);
  const collidingFile = name ? installedByName.get(name) : undefined;
  if (collidingFile && collidingFile !== dest) {
    return `plugin "${PLUGIN_NAME}" ${kind} file "${relative(PLUGIN_ROOT, file)}" declares name "${name}", colliding with installed file "${relative(PROJECT_DIR, collidingFile)}"; not copied`;
  }
  return null;
}

function installedNameCollisionPrecheck(dst: string, kind: "agents" | "scopes"): CopyPrecheck {
  const installedByName = installedNameRoster(dst);
  return (ctx) => {
    if (!ctx.file.endsWith(".md")) return true;
    const refusal = installedNameRefusal(installedByName, kind, ctx);
    if (refusal) {
      recordDrop(refusal, "degraded");
      return false;
    }
    const name = frontmatterName(ctx.content);
    if (name) installedByName.set(name, ctx.dest);
    return true;
  };
}

// Sensor manifests are discovered by a FLAT scan of <harness>/sensors/ that
// indexes ONLY basenames matching `aidlc-<id>.md` (aidlc-graph.ts loadSensors /
// SENSOR_FILE_REGEX; anything else is silently skipped). Unlike stages/scopes/
// agents, the sensor copy shipped no precheck, so a plugin manifest under any
// other name - or nested in a subdirectory the flat scan never reads - composed
// successfully but was never picked up by graph compile or sensor dispatch, so
// the author received no signal that the installed sensor could not fire.
// Reject such a manifest here - skip-and-drop with the required shape named, so
// the dead file never lands and --doctor surfaces the degraded drop.
const SENSOR_MANIFEST_NAME = /^aidlc-[a-z][a-z0-9-]*\.md$/;
function sensorManifestNamePrecheck(): CopyPrecheck {
  const sensorsRoot = join(PLUGIN_ROOT, "sensors");
  const targetRoot = join(HARNESS_DIR, "sensors");
  // null = the name is discoverable; otherwise the reason it is not.
  const undiscoverableReason = (relPosix: string): string | null => {
    const base = relPosix.split("/").pop()!;
    if (!relPosix.includes("/") && SENSOR_MANIFEST_NAME.test(base)) return null;
    return relPosix.includes("/")
      ? "it is nested in a subdirectory that the flat sensor scan never reads"
      : `"${base}" lacks the required "aidlc-" prefix`;
  };
  const drop = (relPosix: string, why: string, landed: boolean): void => {
    recordDrop(
      `plugin "${PLUGIN_NAME}" sensor manifest "${relPosix}" ${landed ? "is composed but never fires" : "would compose but never fire"}: ${why}, and sensor discovery indexes only "aidlc-<id>.md" manifests at the top of sensors/; rename it to "aidlc-<id>.md" (with a matching id)${landed ? ", remove the dead file, and re-run compose" : " and re-run compose - not copied"}`,
      "degraded",
    );
  };
  // copyTreeNoClobber runs no precheck on an existing destination it keeps, so an
  // undiscoverable manifest an OLDER (pre-guard) compose already landed would
  // never reach the precheck below. Audit those up front - otherwise an upgrade
  // leaves the dead sensor silently on disk forever (mirrors the stage guards).
  for (const file of walk(sensorsRoot).filter((p) => p.endsWith(".md"))) {
    const relPosix = relative(sensorsRoot, file).replace(/\\/g, "/");
    const why = undiscoverableReason(relPosix);
    if (why && existsSync(join(targetRoot, relPosix))) drop(relPosix, why, true);
  }
  return ({ file, rel }) => {
    if (!file.endsWith(".md")) return true;
    const relPosix = rel.replace(/\\/g, "/");
    const why = undiscoverableReason(relPosix);
    if (!why) return true;
    drop(relPosix, why, false);
    return false;
  };
}

function doctorScriptOwnershipPrecheck(): CopyPrecheck {
  const toolsRoot = join(PLUGIN_ROOT, "tools");
  const targetRoot = join(HARNESS_DIR, "tools");
  const foreignOwner = (relPosix: string): string | null => {
    const match = basename(relPosix).match(/^(.+)-doctor\.ts$/);
    return match && match[1] !== PLUGIN_NAME ? match[1] : null;
  };
  const drop = (relPosix: string, owner: string, landed: boolean): void => {
    recordDrop(
      `plugin "${PLUGIN_NAME}" doctor script "${relPosix}" names foreign plugin "${owner}"; doctor scripts must be named "${PLUGIN_NAME}-doctor.ts" so disabled plugins cannot install checks for another identity${landed ? " (the file is already installed; remove it and re-run compose)" : " - not copied"}`,
      "advisory",
    );
  };
  // Older compose versions may already have landed the foreign file. Audit that
  // state up front because copyTreeNoClobber runs no precheck on an existing file it keeps.
  for (const file of walk(toolsRoot).filter((p) => p.endsWith("-doctor.ts"))) {
    const relPosix = relative(toolsRoot, file).replace(/\\/g, "/");
    const owner = foreignOwner(relPosix);
    if (owner && existsSync(join(targetRoot, relPosix))) {
      drop(relPosix, owner, true);
    }
  }
  return ({ rel }) => {
    const relPosix = rel.replace(/\\/g, "/");
    const owner = foreignOwner(relPosix);
    if (!owner) return true;
    drop(relPosix, owner, false);
    return false;
  };
}

function toolsTestPayloadPrecheck(): CopyPrecheck {
  const targetRoot = join(HARNESS_DIR, "tools");
  const payloadDirs = new Set(["tests", "__tests__", "fixtures"]);
  const payloadReason = (relPosix: string): string | null => {
    const segments = relPosix.split("/");
    const payloadDir = segments.find((segment) => payloadDirs.has(segment));
    if (payloadDir) return `it uses the reserved "${payloadDir}/" test/fixture path`;
    const base = basename(relPosix);
    return /\.(?:test|spec)\.ts$/.test(base)
      ? `its basename "${base}" matches a co-located test pattern`
      : null;
  };
  const drop = (relPosix: string, why: string): void => {
    recordDrop(
      `plugin "${PLUGIN_NAME}" tool file "${relPosix}" is a test/fixture payload: ${why}; plugin tests and fixtures live in top-level "tests/", never inside "tools/" - not copied`,
      "advisory",
    );
  };
  // Audit the INSTALLED tree independently of the current source projection.
  // Older compose versions recorded no owning plugin for arbitrary tool files,
  // so these diagnostics deliberately do not attribute the path to PLUGIN_NAME.
  // The tree is user-writable: traversal never follows symlinks, and a failed
  // scan must neither abort composition nor let a partial (hence possibly
  // clean-looking) result erase the previous record for this harness.
  installedToolPayloadAuditRan = true;
  try {
    for (const file of walkInstalledNoFollow(targetRoot)) {
      const relPosix = relative(targetRoot, file).replace(/\\/g, "/");
      const why = payloadReason(relPosix);
      if (why) {
        recordInstalledToolPayloadDrop(
          `installed tool file "${relPosix}" is a test/fixture payload: ${why}; originating plugin is not recorded in legacy installs, so ownership is not attributed; remove the file and re-run compose`,
        );
      }
    }
  } catch (e) {
    installedToolPayloadAuditRan = false;
    _installedToolPayloadDrops.length = 0;
    recordDrop(
      `installed tools audit under "${HARNESS_LEAF}/tools" failed (${String(e)}); keeping the previous installed-payload record for this harness - fix the unreadable path and re-run compose`,
      "degraded",
    );
  }
  return ({ rel }) => {
    const relPosix = rel.replace(/\\/g, "/");
    const why = payloadReason(relPosix);
    if (!why) return true;
    drop(relPosix, why);
    return false;
  };
}

// A plugin persona reads the method from the engine's copy of the active
// space's memory (aidlc/.aidlc-engine/active-memory/, the same fixed path on every install),
// as the shipped personas do.
function projectOpencodeAgentMemory(raw: string): string {
  return raw
    .replaceAll(".aidlc/rules/aidlc-org.md", "aidlc/.aidlc-engine/active-memory/org.md")
    .replaceAll(".aidlc/rules/aidlc-team.md", "aidlc/.aidlc-engine/active-memory/team.md")
    .replaceAll(".aidlc/rules/aidlc-project.md", "aidlc/.aidlc-engine/active-memory/project.md")
    .replaceAll(".aidlc/rules/", "aidlc/.aidlc-engine/active-memory/")
    .replaceAll("aidlc/spaces/<active-space>/memory/", "aidlc/.aidlc-engine/active-memory/");
}

function projectCursorNativeAgent({ file, content }: CopyContext): string {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error(`${file}: plugin agent has no closed frontmatter block`);
  const fm = m[1]
    .split(/\r?\n/)
    .filter((line) => !/^(?:model|tier|effort|variant):/.test(line))
    .join("\n");
  return content.replace(m[0], () => `---\n${fm}\n---\n`);
}

function disallowedToolsValues(content: string): string[] {
  return [
    ...frontmatter(content).matchAll(/^disallowedTools:\s*(.*?)\s*$/gm),
  ].map((match) => match[1].trim());
}

// The frontmatter lines this install gives a plugin's agent: the dispatch
// surface its own personas carry, from the file the packager writes for the row
// (manifest-types.ts pluginAgentFrontmatter). An install without it gives none.
let _pluginAgentLines: string[] | null = null;
function pluginAgentLines(): string[] {
  if (_pluginAgentLines) return _pluginAgentLines;
  let lines: string[] = [];
  try {
    const raw = readFileSync(join(HARNESS_DIR, "tools", "data", "plugin-agent.md"), "utf-8").replace(/^\uFEFF/, "");
    const block = frontmatter(raw);
    if (block) lines = block.split(/\r?\n/);
  } catch {
    // An install that predates the file.
  }
  _pluginAgentLines = lines;
  return lines;
}

const topLevelKey = (line: string): string | null => line.match(/^([A-Za-z_][\w-]*):/)?.[1] ?? null;

// The install's lines an agent gets, by key: an author's own key stays theirs.
// The tools line, which grants the shell, comes only with the install's
// permissions, whose deny keeps a delegate off the engine commands the guard
// refuses it; beside the author's own permissions the tools are theirs to name.
function pluginAgentDispatchLines(declared: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let take = false;
  for (const line of pluginAgentLines()) {
    const key = topLevelKey(line);
    if (key !== null) {
      take = key === "tools"
        ? !declared.has("tools") && !declared.has("permissions")
        : !declared.has(key);
    }
    if (take) out.push(line);
  }
  return out;
}

// Why Kiro's agent roster cannot take this plugin agent file, or null.
function kiroNativeAgentRefusal(rel: string, content: string): string | null {
  if (!content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)) {
    return `plugin "${PLUGIN_NAME}" agent file "${rel}" has no closed frontmatter block; not copied to Kiro's agent roster`;
  }
  const disallowed = disallowedToolsValues(content);
  if (disallowed.length > 1) {
    return `plugin "${PLUGIN_NAME}" agent file "${rel}" declares multiple disallowedTools lines; Kiro accepts at most one disallowedTools: Task line; not copied`;
  }
  if (disallowed.length === 1 && !/^Task$/i.test(disallowed[0])) {
    return `plugin "${PLUGIN_NAME}" agent file "${rel}" cannot project disallowedTools "${disallowed[0]}" to Kiro; not copied`;
  }
  return null;
}

// A plugin agent as Kiro installs it: without the Claude-only disallowedTools
// and, unless `dispatch` is false (the copy the inline lead reads), with the
// install's dispatch lines. The frontmatter is written LF.
function projectKiroNativeAgent({ file, content }: CopyContext, dispatch = true): string {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error(`${file}: plugin agent has no closed frontmatter block`);
  const disallowed = disallowedToolsValues(content);
  if (
    disallowed.length > 1 ||
    (disallowed.length === 1 && !/^Task$/i.test(disallowed[0]))
  ) {
    throw new Error(`${file}: Kiro cannot project this disallowedTools declaration`);
  }
  const own = m[1]
    .split(/\r?\n/)
    .filter((line) => !/^disallowedTools:/.test(line));
  const declared = new Set(own.map(topLevelKey).filter((key): key is string => key !== null));
  const fm = [...own, ...(dispatch ? pluginAgentDispatchLines(declared) : [])].join("\n");
  return content.replace(m[0], () => `---\n${fm}\n---\n`);
}

function kiroNativeAgentPrecheck(): CopyPrecheck {
  return (ctx) => {
    const refusal = kiroNativeAgentRefusal(ctx.rel, ctx.content);
    if (refusal) recordDrop(refusal);
    return refusal === null;
  };
}

// An installed copy of a plugin agent that is this plugin's own older copy,
// though no record says so: the plugin's source as it was before Kiro's
// projection, or a projection from before this install's dispatch lines (a
// project composed before the ownership record, on 2.11.0 or earlier).
function olderKiroAgentCopy(installed: Buffer, content: string, file: string): boolean {
  const text = installed.toString("utf-8");
  if (frontmatterScalar(content, "plugin") !== PLUGIN_NAME || frontmatterScalar(text, "plugin") !== PLUGIN_NAME) {
    return false;
  }
  if (text === content && disallowedToolsValues(content).length > 0) return true;
  if (pluginAgentLines().length === 0) return false;
  try {
    return committedText(installed).equals(
      committedText(Buffer.from(projectKiroNativeAgent({ file, rel: file, content }, false))),
    );
  } catch {
    return false;
  }
}

function migrateExistingKiroAgent(
  ctx: CopyContext & { dest: string; installed: Buffer },
): ExistingCopyAction {
  if (!ctx.file.endsWith(".md")) return "compare";
  // This migration is deliberately narrower than ordinary plugin upgrades:
  // only this plugin's own unchanged older copy is rewritten. User edits, core
  // files, and another plugin's files stay under no-clobber.
  if (!olderKiroAgentCopy(ctx.installed, ctx.content, ctx.file)) return "compare";
  const disallowed = disallowedToolsValues(ctx.content);
  if (disallowed.length > 1) {
    const installedRel = relative(PROJECT_DIR, ctx.dest).replace(/\\/g, "/");
    recordDrop(
      `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" is already composed with multiple disallowedTools lines; fix the plugin source, remove "${installedRel}", and re-run compose`,
    );
    return "handled";
  }
  if (disallowed.length === 1 && !/^Task$/i.test(disallowed[0])) {
    const installedRel = relative(PROJECT_DIR, ctx.dest).replace(/\\/g, "/");
    recordDrop(
      `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" is already composed with unsupported disallowedTools "${disallowed[0]}"; fix the plugin source, remove "${installedRel}", and re-run compose`,
    );
    return "handled";
  }
  const projected = projectKiroNativeAgent(ctx);
  // An agent whose own keys leave nothing to add is already this copy.
  if (committedText(ctx.installed).equals(committedText(Buffer.from(projected)))) return "compare";
  writeComposeFile(ctx.dest, projected);
  return "written";
}

function opencodeNativeAgentPrecheck(dst: string): CopyPrecheck {
  const collision = installedNameCollisionPrecheck(dst, "agents");
  return (ctx) => {
    if (!collision(ctx)) return false;
    if (!ctx.content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" has no closed frontmatter block; not copied to OpenCode's native roster`,
      );
      return false;
    }
    const disallowed = frontmatter(ctx.content).match(/^disallowedTools:\s*(.*?)\s*$/m)?.[1];
    if (disallowed && !/^\s*Task\s*$/i.test(disallowed)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" cannot project disallowedTools "${disallowed}" to OpenCode; not copied`,
      );
      return false;
    }
    return true;
  };
}

const COPILOT_WORKER_TOOLS = ["read", "edit", "search", "execute", "web", "todo"] as const;

function copilotNativeAgentPrecheck(dst: string): CopyPrecheck {
  const collision = installedNameCollisionPrecheck(dst, "agents");
  return (ctx) => {
    if (!collision(ctx)) return false;
    if (!ctx.content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" has no closed frontmatter block; not copied to Copilot's native roster`,
      );
      return false;
    }
    const fm = frontmatter(ctx.content);
    const disallowed = fm.match(/^disallowedTools:\s*(.*?)\s*$/m)?.[1];
    if (!disallowed) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" must declare disallowedTools: Task for Copilot; not copied`,
      );
      return false;
    }
    if (!/^\s*Task\s*$/i.test(disallowed)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" cannot project disallowedTools "${disallowed}" to Copilot; not copied`,
      );
      return false;
    }
    if (/^tools:/m.test(fm)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" agent file "${ctx.rel}" declares both tools and disallowedTools; Copilot projection would be ambiguous`,
      );
      return false;
    }
    return true;
  };
}

function emitOpencodeNativeAgent({ file, content }: CopyContext): string {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error(`${file}: plugin agent has no closed frontmatter block`);
  let fm = m[1]
    .split(/\r?\n/)
    .filter((line) =>
      !/^disallowedTools:/.test(line) &&
      !/^mode:/.test(line) &&
      !/^tier:/.test(line) &&
      !/^effort:/.test(line)
    )
    .filter((line) => {
      const model = line.match(/^model:\s*(.*?)(?:\s+#.*)?\s*$/)?.[1];
      return model === undefined || model.includes("/");
    })
    .join("\n");
  if (/^permission:\s*$/m.test(fm)) {
    if (/^ {2}task:/m.test(fm)) {
      fm = fm.replace(/^ {2}task:.*$/m, "  task: deny");
    } else {
      fm = fm.replace(/^permission:\s*$/m, "permission:\n  task: deny");
    }
  } else {
    fm += "\npermission:\n  task: deny";
  }
  fm += "\nmode: subagent";
  return content.replace(m[0], () => `---\n${fm}\n---\n`);
}

function emitCopilotNativeAgent({ file, content }: CopyContext): string {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error(`${file}: plugin agent has no closed frontmatter block`);
  const fm = m[1]
    .split(/\r?\n/)
    .flatMap((line) => {
      if (/^(tier|model|effort):/.test(line)) return [];
      if (/^disallowedTools:/.test(line)) {
        return [`tools: [${COPILOT_WORKER_TOOLS.map((tool) => `"${tool}"`).join(", ")}]`];
      }
      return [line];
    })
    .join("\n");
  return content.replace(m[0], () => `---\n${fm}\n---\n`);
}

function combinePrechecks(...checks: Array<CopyPrecheck | undefined>): CopyPrecheck {
  return (ctx) => checks.every((check) => check === undefined || check(ctx));
}

// `agent-team` is accepted by the shared schema as a reserved future mode, but
// no shipped conductor can execute it. Reject new plugin stages on every
// harness until that runtime consumer exists. Existing no-clobber copies remain
// on disk and are health-reported so an upgrade never hides the unsafe stage.
async function unsupportedRuntimeModePrecheck(): Promise<CopyPrecheck> {
  const lib = await installedAidlcLib();
  const parse = typeof lib?.parseStageFrontmatter === "function"
    ? lib.parseStageFrontmatter
    : null;
  const parsedModeAndSlug = (
    content: string,
    rel: string,
  ): { mode: string | null; slug: string } => {
    let parsed: Record<string, unknown> | null = null;
    if (parse) {
      try {
        parsed = parse(content);
      } catch {
        // The installed schema precheck owns malformed-stage diagnostics.
      }
    }
    return {
      mode: typeof parsed?.mode === "string"
        ? parsed.mode
        : frontmatterScalar(content, "mode"),
      slug: typeof parsed?.slug === "string"
        ? parsed.slug
        : slugFromPath(rel),
    };
  };

  // copyTreeNoClobber runs no precheck on an existing destination it keeps. Audit
  // installed reserved modes up front so upgrades cannot leave one silently.
  const stagesRoot = join(PLUGIN_ROOT, "stages");
  for (const file of walk(stagesRoot).filter((path) => path.endsWith(".md"))) {
    const rel = relative(stagesRoot, file).replace(/\\/g, "/");
    const dest = join(STAGES_DIR, rel);
    if (!existsSync(dest)) continue;
    let installed = "";
    try {
      installed = readFileSync(dest, "utf-8");
    } catch {
      continue;
    }
    const { mode, slug } = parsedModeAndSlug(installed, rel);
    if (mode !== "agent-team") continue;
    recordDrop(
      `plugin "${PLUGIN_NAME}" stage "${slug}" is already composed with reserved mode "agent-team", which has no runtime consumer; change it to inline, subagent, pipeline, or mob, then remove/re-compose the installed stage`,
    );
  }

  return ({ file, rel, dest, content }) => {
    if (!file.endsWith(".md")) return true;
    const { mode, slug } = parsedModeAndSlug(content, rel);
    if (mode !== "agent-team") return true;
    if (existsSync(dest)) {
      recordDrop(
        `plugin "${PLUGIN_NAME}" stage "${slug}" is already composed with reserved mode "agent-team", which has no runtime consumer; change it to inline, subagent, pipeline, or mob, then remove/re-compose the installed stage`,
      );
      return true;
    }
    composeDroppedStageSlugs.add(slugFromPath(rel));
    composeDroppedStageSlugs.add(slug);
    recordDrop(
      `plugin "${PLUGIN_NAME}" stage "${slug}" uses reserved mode "agent-team" and was not composed: the mode has no runtime consumer yet; change it to inline, subagent, pipeline, or mob`,
    );
    return false;
  };
}

interface KiroPluginAgentPrechecks {
  stage: CopyPrecheck;
  agent: CopyPrecheck;
}

// OpenCode and Copilot dispatch from native Markdown rosters outside .aidlc.
// A plugin persona is the source for the native twin emitted later in this
// pass, so accept a stage reference only when that twin survives projection.
function nativeAgentsDir(): string {
  return join(PROJECT_DIR, IS_COPILOT ? ".github" : IS_ANTIGRAVITY ? ".aidlc" : ".opencode", "agents");
}

function pluginShipsViableNativeAgent(agent: string): boolean {
  if (IS_ANTIGRAVITY) return existsSync(join(PLUGIN_ROOT, "agents", `${agent}.md`));
  const file = join(PLUGIN_ROOT, "agents", `${agent}.md`);
  if (!existsSync(file)) return false;
  let content = "";
  try {
    content = readFileSync(file, "utf-8");
  } catch {
    return false;
  }
  if (!content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)) return false;
  const declaredPlugin = frontmatter(content).match(/^plugin:\s*(.+)$/m)?.[1].trim();
  if (declaredPlugin?.startsWith("aidlc-")) return false;
  const disallowed = frontmatter(content).match(/^disallowedTools:\s*(.*?)\s*$/m)?.[1];
  if (IS_COPILOT && !disallowed) return false;
  if (disallowed && !/^\s*Task\s*$/i.test(disallowed)) return false;
  if (IS_COPILOT && disallowed && /^tools:/m.test(frontmatter(content))) return false;
  const rosterDir = nativeAgentsDir();
  const name = frontmatterName(content);
  if (!name) return true;
  const collidingFile = installedNameRoster(rosterDir).get(name);
  return !collidingFile || collidingFile === join(rosterDir, `${agent}.md`);
}

function yamlIndent(line: string): number {
  return line.match(/^\s*/)?.[0].length ?? 0;
}

function inlineYamlListHasValue(raw: string): boolean {
  const value = raw.trim();
  if (!value.startsWith("[") || !value.endsWith("]")) return false;
  return value.slice(1, -1).split(",").some((item) => {
    const parsed = yamlScalarValue(item);
    return parsed !== null && parsed !== "null" && parsed !== "~";
  });
}

function blockYamlListHasValue(
  lines: string[],
  start: number,
  parentIndent: number,
  end = lines.length,
): boolean {
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = yamlIndent(line);
    if (indent <= parentIndent) break;
    const item = line.trimStart().match(/^-\s+(.+)$/)?.[1];
    if (item && yamlScalarValue(item)) return true;
  }
  return false;
}

function validIdePermissionRule(
  lines: string[],
  start: number,
  end: number,
  itemIndent: number,
): boolean {
  let capability: string | null = null;
  let effect: string | null = null;
  let match = false;
  let mappingIndent: number | null = null;
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    let field = line.trimStart();
    let indent = yamlIndent(line);
    if (i === start) {
      const item = field.match(/^-\s*(.*)$/);
      if (!item) return false;
      field = item[1];
      if (!field) continue;
      indent = itemIndent + 2;
    } else if (indent <= itemIndent) {
      return false;
    }
    if (mappingIndent === null) mappingIndent = indent;
    if (indent < mappingIndent) return false;
    if (indent > mappingIndent) continue;

    const capabilityLine = field.match(/^capability:\s*(.*)$/);
    if (capabilityLine) {
      capability = yamlScalarValue(capabilityLine[1]);
      continue;
    }
    const effectLine = field.match(/^effect:\s*(.*)$/);
    if (effectLine) {
      effect = yamlScalarValue(effectLine[1]);
      continue;
    }
    const matchLine = field.match(/^match:\s*(.*)$/);
    if (matchLine) {
      match = matchLine[1].trim()
        ? inlineYamlListHasValue(matchLine[1])
        : blockYamlListHasValue(lines, i + 1, indent, end);
    }
  }
  return Boolean(capability && (effect === "allow" || effect === "ask" || effect === "deny") && match);
}

// Kiro IDE dispatches Markdown agents only when their frontmatter carries a
// non-empty tools grant and a permissions.rules list made entirely of
// capability/effect/match entries whose effect is allow, ask, or deny. Core's
// own personas carry all three: ask keeps the engine commands that change a
// setting asking the person. Fail closed on empty maps/lists, partial entries,
// and any other effect: those files exist but do not grant a usable dispatch
// surface.
function installedIdeAgentIsDispatchable(agentsDir: string, agent: string): boolean {
  let content = "";
  try {
    content = readFileSync(join(agentsDir, `${agent}.md`), "utf-8");
  } catch {
    return false;
  }
  return ideAgentIsDispatchable(content);
}

function ideAgentIsDispatchable(content: string): boolean {
  const fm = frontmatter(content);
  if (!fm) return false;
  const lines = fm.split(/\r?\n/);
  const toolsIndex = lines.findIndex((line) => /^tools:\s*/.test(line));
  if (toolsIndex < 0) return false;
  const toolsValue = lines[toolsIndex].replace(/^tools:\s*/, "");
  const toolsGranted = toolsValue.trim()
    ? inlineYamlListHasValue(toolsValue)
    : blockYamlListHasValue(lines, toolsIndex + 1, 0);
  if (!toolsGranted) return false;

  const permissionsIndex = lines.findIndex((line) => /^permissions:\s*/.test(line));
  if (permissionsIndex < 0) return false;
  if (lines[permissionsIndex].replace(/^permissions:\s*/, "").trim()) return false;
  const permissionsEnd = lines.findIndex(
    (line, index) => index > permissionsIndex && /^[A-Za-z_][\w.-]*\s*:/.test(line),
  );
  const blockEnd = permissionsEnd < 0 ? lines.length : permissionsEnd;
  const rulesIndex = lines.findIndex(
    (line, index) =>
      index > permissionsIndex &&
      index < blockEnd &&
      /^\s+rules:\s*/.test(line),
  );
  if (rulesIndex < 0) return false;
  const rulesValue = lines[rulesIndex].replace(/^\s+rules:\s*/, "");
  if (rulesValue.trim()) return false;

  const rulesIndent = yamlIndent(lines[rulesIndex]);
  let itemIndent = -1;
  const itemIndexes: number[] = [];
  for (let i = rulesIndex + 1; i < blockEnd; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = yamlIndent(line);
    if (indent <= rulesIndent) return false;
    if (line.trimStart().startsWith("-")) {
      if (itemIndent < 0) itemIndent = indent;
      if (indent === itemIndent) itemIndexes.push(i);
    } else if (itemIndent < 0 || indent <= itemIndent) {
      return false;
    }
  }
  if (itemIndexes.length === 0) return false;
  return itemIndexes.every((start, index) =>
    validIdePermissionRule(
      lines,
      start,
      itemIndexes[index + 1] ?? blockEnd,
      itemIndent,
    )
  );
}

// The copy of a plugin's own agent this compose writes to agentsDir, or null
// when it writes none: the plugin ships no such agent, the installed file is
// one the copy keeps (someone else's, or a copy the person changed), or the
// copy refuses the agent (its frontmatter, its plugin identity, or a name
// another installed agent already has).
function pluginKiroAgentCopy(agentsDir: string, agent: string): string | null {
  const source = join(PLUGIN_ROOT, "agents", `${agent}.md`);
  const rel = `${agent}.md`;
  const dest = join(agentsDir, rel);
  let content: string;
  try {
    content = projectPluginTokens(readFileSync(source, "utf-8"), HARNESS_LEAF);
  } catch {
    return null;
  }
  if (kiroNativeAgentRefusal(rel, content) !== null) return null;
  if (installedNameRefusal(installedNameRoster(agentsDir), "agents", { file: source, dest, content }) !== null) return null;
  const projected = projectKiroNativeAgent({ file: source, rel, content });
  // The agents copy (copyTreeNoClobber with migrateExistingKiroAgent) keeps an
  // installed file unless it is this plugin's own older or unchanged copy.
  if (existsSync(dest)) {
    const installed = readFileSync(dest);
    const kept = !olderKiroAgentCopy(installed, content, source) &&
      !["same", "replace"].includes(installedCopyAction(installed, Buffer.from(projected), dest));
    if (kept) return null;
  }
  return projected;
}

// Kiro CLI, Kiro IDE, Codex, OpenCode, and Copilot each require a native
// dispatch surface. The two Kiro variants share .kiro but are distinguished by
// the tree's layout (KIRO_KAS_LAYOUT): agent-v1 uses JSON + trustedAgents, while
// KAS uses capability-bearing Markdown and never reads the CLI conductor JSON.
async function kiroPluginAgentPrechecks(): Promise<KiroPluginAgentPrechecks | null> {
  if (
    HARNESS_LEAF !== ".kiro" &&
    HARNESS_LEAF !== ".codex" &&
    HARNESS_LEAF !== ".aidlc"
  ) {
    return null;
  }
  const isKiroIde = KIRO_KAS_LAYOUT;
  const isKiroCli = HARNESS_LEAF === ".kiro" && !isKiroIde;
  const surfaceExt = isKiroIde
    ? ".md"
    : HARNESS_LEAF === ".kiro"
      ? ".json"
      : HARNESS_LEAF === ".codex"
        ? ".toml"
        : ".md";
  const surfaceDir = HARNESS_LEAF === ".aidlc"
    ? nativeAgentsDir()
    : join(HARNESS_DIR, "agents");
  const trustedAgents = new Set<string>();
  if (isKiroCli) {
    try {
      const conductor = JSON.parse(
        readFileSync(join(HARNESS_DIR, "agents", "aidlc.json"), "utf-8"),
      ) as {
        toolsSettings?: { subagent?: { trustedAgents?: unknown } };
      };
      const configured = conductor.toolsSettings?.subagent?.trustedAgents;
      if (Array.isArray(configured)) {
        for (const agent of configured) {
          if (typeof agent === "string") trustedAgents.add(agent);
        }
      }
    } catch {
      // Empty set is fail-closed: a broken conductor cannot dispatch any agent.
    }
  }
  interface DispatchGap {
    agent: string;
    missingSurface: boolean;
    missingTrust: boolean;
  }
  const remediationFor = (gap: DispatchGap, isReviewer: boolean): string => {
    const requirements: string[] = [];
    if (gap.missingSurface) {
      requirements.push(
        isKiroIde
          ? `author ${HARNESS_LEAF}/agents/${gap.agent}.md with a non-empty tools: grant and well-formed permissions.rules capability/effect/match entries`
          : HARNESS_LEAF === ".kiro"
            ? `author ${HARNESS_LEAF}/agents/${gap.agent}.json (agent-v1 JSON)`
            : HARNESS_LEAF === ".codex"
              ? `author ${HARNESS_LEAF}/agents/${gap.agent}.toml (the shipped aidlc-*-agent.toml shape)`
              : IS_COPILOT
                ? `author .github/agents/${gap.agent}.md (a Copilot custom agent with closed frontmatter)`
                : IS_ANTIGRAVITY
                  ? `author .aidlc/agents/${gap.agent}.md (Antigravity persona file referenced inline or in invoke_subagent briefs)`
                  : `author .opencode/agents/${gap.agent}.md (an OpenCode subagent with closed frontmatter)`,
      );
    }
    if (gap.missingTrust) {
      requirements.push(
        `add "${gap.agent}" to toolsSettings.subagent.trustedAgents in ${HARNESS_LEAF}/agents/aidlc.json`,
      );
    }
    const alternative = isReviewer
      ? "remove the stage's reviewer: field"
      : "change the stage's mode to inline";
    return `${requirements.join(" and ")}, or ${alternative}`;
  };

  const stagesRoot = join(PLUGIN_ROOT, "stages");
  const stageFiles = walk(stagesRoot).filter((path) => path.endsWith(".md"));
  if (stageFiles.length === 0) return null;

  // Existing stages cannot be deleted by a no-clobber compose hook, but they
  // still need a degraded health row when unsafe. Otherwise an install upgraded
  // from the pre-guard composer remains silently wedged forever.
  const alreadyComposed = (rel: string): boolean => existsSync(join(STAGES_DIR, rel));
  // The self-heal probe below filters expected graph slugs by FILENAME STEM,
  // so bookkeeping must record the stem (the frontmatter slug is recorded too
  // for human-readable drop correlation, but the stem is load-bearing).
  const recordDroppedStage = (rel: string, slug: string | null): void => {
    composeDroppedStageSlugs.add(slugFromPath(rel));
    if (slug) composeDroppedStageSlugs.add(slug);
  };

  const lib = await installedAidlcLib();
  const parse = typeof lib?.parseStageFrontmatter === "function"
    ? lib.parseStageFrontmatter
    : null;
  if (!parse) {
    // Without the installed parser, accept only an explicitly inline,
    // reviewer-free stage. This scalar fallback handles quoted YAML values and
    // fails closed on reserved, unknown, or missing modes.
    const rejected = new Set<string>();
    for (const file of stageFiles) {
      let raw = "";
      try {
        raw = readFileSync(file, "utf-8");
      } catch {
        continue;
      }
      const rel = relative(stagesRoot, file).replace(/\\/g, "/");
      const mode = frontmatterScalar(raw, "mode");
      const reviewer = frontmatterScalar(raw, "reviewer");
      if (mode === "inline" && !reviewer) continue;
      if (alreadyComposed(rel)) {
        recordDrop(
          `plugin "${PLUGIN_NAME}" stage "${rel}" is already composed but its mode/reviewer dispatch safety cannot be validated because the installed stage parser is unavailable; restore tools/aidlc-lib.ts and re-run compose, then remediate or remove the installed stage`,
        );
        continue;
      }
      rejected.add(rel);
      recordDroppedStage(rel, null);
      recordDrop(
        `plugin "${PLUGIN_NAME}" stage "${rel}" is not explicitly inline and reviewer-free and was not composed: the installed stage parser is unavailable, so its agent references cannot be validated for ${HARNESS_LEAF} dispatch; re-copy your dist/<harness>/ shell (restoring tools/aidlc-lib.ts) and re-run compose — explicitly inline stages and personas composed normally`,
      );
    }
    return {
      stage: ({ rel }) => !rejected.has(rel.replace(/\\/g, "/")),
      agent: () => true,
    };
  }

  const rejectedStageFiles = new Set<string>();
  for (const file of stageFiles) {
    let parsed: Record<string, unknown>;
    try {
      parsed = parse(readFileSync(file, "utf-8"));
    } catch {
      continue;
    }
    const mode = typeof parsed.mode === "string" ? parsed.mode : "";
    const rel = relative(stagesRoot, file).replace(/\\/g, "/");
    const slug = typeof parsed.slug === "string"
      ? parsed.slug
      : slugFromPath(rel);
    const supportAgents = Array.isArray(parsed.support_agents)
      ? parsed.support_agents.filter((agent): agent is string => typeof agent === "string")
      : [];
    // Inline is the only topology that does not dispatch the stage body.
    // Treat every other parsed mode as dispatched so future schema modes
    // inherit agent surface/trust validation automatically.
    const dispatches = mode !== "inline";

    // The reviewer dispatches on EVERY gated stage — the conductor's §12a step
    // fires whenever directive.reviewer is present, independent of the stage's
    // body mode — so it is checked even on inline stages. Lead + supports
    // dispatch only under a dispatched body topology.
    const leadAgent = typeof parsed.lead_agent === "string" ? parsed.lead_agent : "";
    const reviewer = typeof parsed.reviewer === "string" ? parsed.reviewer : "";
    const dispatchedAgents = [
      ...(dispatches ? [leadAgent, ...supportAgents] : []),
      reviewer,
    ];
    const gaps = new Map<string, DispatchGap>();
    for (const agent of dispatchedAgents) {
      if (!agent || gaps.has(agent)) continue;
      // The agents copy runs after this check, so a plugin's own agent is
      // judged on the copy it is about to write.
      const pluginCopy = isKiroIde ? pluginKiroAgentCopy(surfaceDir, agent) : null;
      const gap = {
        agent,
        missingSurface: isKiroIde
          ? !(pluginCopy === null ? installedIdeAgentIsDispatchable(surfaceDir, agent) : ideAgentIsDispatchable(pluginCopy))
          : !existsSync(join(surfaceDir, `${agent}${surfaceExt}`)) &&
            !(HARNESS_LEAF === ".aidlc" && pluginShipsViableNativeAgent(agent)),
        missingTrust: isKiroCli && !trustedAgents.has(agent),
      };
      if (gap.missingSurface || gap.missingTrust) gaps.set(agent, gap);
    }
    if (gaps.size === 0) continue;

    const existing = alreadyComposed(rel);
    if (!existing) {
      rejectedStageFiles.add(rel);
      recordDroppedStage(rel, slug);
    }
    for (const gap of gaps.values()) {
      const agent = gap.agent;
      const isReviewerOnly =
        agent === reviewer && !(dispatches && (agent === leadAgent || supportAgents.includes(agent)));
      const role = isReviewerOnly ? "as reviewer" : `with mode "${mode}"`;
      recordDrop(
        `plugin "${PLUGIN_NAME}" stage "${slug}" references agent "${agent}" ${role} and ${existing ? "is already composed but remains undispatchable" : "was not composed"}: ${remediationFor(gap, isReviewerOnly)}`,
      );
    }
  }

  return {
    stage: ({ rel }) => !rejectedStageFiles.has(rel.replace(/\\/g, "/")),
    // Markdown personas remain useful to accepted inline stages even when a
    // different stage that references the same persona was rejected.
    agent: () => true,
  };
}

// Validate a plugin stage file against the INSTALLED engine's schema before
// copying it into the install. Compile is all-or-nothing - aidlc-graph.ts
// throws on the first schema-invalid stage file - so one bad copy (e.g. a
// stale plugin tree still authoring the renamed bundle: key) would brick the
// install's EVERY later graph compile until the file is hand-deleted.
// Skip-and-drop instead, naming the file and the validator's errors, so the
// bad stage never lands and the rest of the plugin composes normally. A
// frontmatter-only stage (empty body) is dropped the same way: it compiles
// and routes while being behaviorally dead. Fails OPEN (copies) when the
// installed lib can't be loaded - a partial install already can't compile,
// so we don't add a second failure mode.
// Slugs a compose precheck refused, so the "did my stages reach the compiled
// graph?" self-heal probe below does not see a deliberately-dropped stage as a
// failed compile and force a recompile every session.
const composeDroppedStageSlugs = new Set<string>();
async function installedStageSchemaPrecheck(): Promise<CopyPrecheck> {
  let parse: ParseStageFrontmatter | null = null;
  let validate: ((obj: unknown) => { valid: boolean; errors?: string[] }) | null = null;
  const [lib, schema] = await Promise.all([
    installedAidlcLib(),
    installedStageSchema(),
  ]);
  if (
    typeof lib?.parseStageFrontmatter === "function" &&
    typeof schema?.validateStageFrontmatter === "function"
  ) {
    parse = lib.parseStageFrontmatter;
    validate = schema.validateStageFrontmatter;
  }
  return ({ file, rel, content }) => {
    if (!file.endsWith(".md")) return true;
    let errors: string[] = [];
    if (parse && validate) {
      try {
        const res = validate(parse(content));
        errors = res.valid ? [] : (res.errors ?? ["schema validation failed"]);
      } catch (e) {
        errors = [e instanceof Error ? e.message : String(e)];
      }
    }
    if (errors.length === 0) {
      const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      if (body.trim().length === 0) {
        errors = ["stage body is empty after the frontmatter fence (a behaviorally dead stage)"];
      }
    }
    // Mirror compile's ownership invariants (aidlc-graph.ts) - they are
    // compile-time THROWS, so a landed file violating them bricks the whole
    // graph compile exactly like a schema-invalid one.
    if (errors.length === 0) {
      const declaredPlugin = frontmatterScalar(content, "plugin");
      const declaredSlug = frontmatterScalar(content, "slug") ?? "";
      if (declaredPlugin === "aidlc") {
        errors = ['declares plugin "aidlc"; omit plugin for core stages'];
      } else if (declaredPlugin?.startsWith("aidlc-")) {
        errors = [`declares plugin "${declaredPlugin}"; the "aidlc-" prefix is reserved for core (a plugin named aidlc-<x> collides with core runner paths)`];
      } else if (declaredPlugin !== PLUGIN_NAME) {
        errors = [`declares ${declaredPlugin ? `plugin "${declaredPlugin}"` : "no plugin identity"}; owned plugin content must match the host manifest identity "${PLUGIN_NAME}"`];
      } else if (declaredPlugin && !declaredSlug.startsWith(`${declaredPlugin}-`)) {
        errors = [`slug "${declaredSlug}" does not start with "${declaredPlugin}-" (plugin-owned stage slugs must carry the plugin prefix)`];
      }
    }
    if (errors.length === 0) return true;
    composeDroppedStageSlugs.add(slugFromPath(rel));
    recordDrop(
      `plugin "${PLUGIN_NAME}" stage file "${rel}" not composed: ${errors.join("; ")} - fix the plugin's stage file and re-run compose`,
    );
    return false;
  };
}

// What a copy does with a file already at its destination, given the copy it
// would write there (null when it can write none): keep it ("same", the copy
// as committed), replace it (this plugin's own copy, unchanged since it was
// installed), or leave it, whether nothing records it as the plugin's
// ("unrecorded") or the person changed it ("changed").
function installedCopyAction(installed: Buffer, current: Buffer | null, dest: string): "same" | "replace" | "unrecorded" | "changed" {
  if (current !== null && committedText(installed).equals(committedText(current))) return "same";
  const recorded = priorOwned().get(projectRelPosix(dest));
  if (recorded === undefined) return current !== null && sameButKnowledgePreflight(installed, current) ? "replace" : "unrecorded";
  return recordedDigestMatches(installed, recorded) ? "replace" : "changed";
}

// No-clobber copy of one tree into another, with {{HARNESS_DIR}} substitution on
// .md prose. Never overwrites core, another plugin, or a copy the person changed;
// the one existing dest it replaces is this plugin's own earlier copy, unchanged
// since it was installed. Returns true if anything was written.
// `kind` labels the tree for the collision drop-log: any other
// dest that already exists with DIFFERENT content is a real collision (a plugin
// trying to ship a file that shadows core or another plugin) and is dropped-with-
// log: silently skipping it made a plugin "override" a no-op with no evidence.
// An identical dest is a benign idempotent re-run (no log).
function copyTreeNoClobber(
  src: string,
  dst: string,
  kind: string,
  precheck?: CopyPrecheck,
  transform?: CopyTransform,
  existingHandler?: ExistingCopyHandler,
  composedPaths?: Set<string>,
): boolean {
  if (!existsSync(src)) return false;
  let wrote = false;
  for (const file of walk(src)) {
    const rel = relative(src, file);
    const dest = join(dst, rel);
    let buf = readFileSync(file);
    if (file.endsWith(".md")) {
      buf = Buffer.from(projectPluginTokens(buf.toString("utf-8"), HARNESS_LEAF));
    }
    // The plugin's own earlier copy, unchanged since it was installed, that this
    // run replaces; put back if a precheck refuses the new copy.
    let replacing: Buffer | null = null;
    if (existsSync(dest)) {
      // no-clobber: never replace core, another plugin, or a copy the person
      // changed. Log only a genuine content collision, not an identical
      // idempotent re-copy. The installed copy was written transformed, so
      // transform before comparing; a source the transform rejects cannot equal
      // any installed copy.
      const installed = readFileSync(dest);
      const existingAction = existingHandler?.({
        file,
        rel,
        dest,
        content: buf.toString("utf-8"),
        installed,
      }) ?? "compare";
      if (existingAction === "written") {
        composedPaths?.add(rel.replace(/\\/g, "/"));
        ownedThisRun.set(projectRelPosix(dest), sha256Of(readFileSync(dest)));
        wrote = true;
        continue;
      }
      if (existingAction === "handled") continue;
      let current: Buffer | null = buf;
      if (transform) {
        try {
          current = Buffer.from(transform({ file, rel, content: buf.toString("utf-8") }));
        } catch {
          current = null;
        }
      }
      const action = installedCopyAction(installed, current, dest);
      if (action === "same") {
        composedPaths?.add(rel.replace(/\\/g, "/"));
        ownedThisRun.set(projectRelPosix(dest), sha256Of(installed));
        continue;
      }
      if (action === "unrecorded") {
        recordDrop(`${kind} "${rel}" collides with an existing file this plugin has no record of installing (core, another plugin, an older copy of this plugin, or a local edit); not overwritten - if it is this plugin's older copy, remove it and re-run compose; if it is core's or another plugin's, rename yours to a plugin-namespaced path`);
        continue;
      }
      if (action === "changed") {
        recordDrop(`${kind} "${rel}" was changed after this plugin installed it; not overwritten - to take the plugin's current copy, move your change elsewhere, remove the file, and re-run compose`);
        continue;
      }
      // Remove the old copy first so the prechecks below judge a fresh copy,
      // exactly as they would on a first install.
      replacing = installed;
      removeComposeFile(dest);
    }
    // Precheck BEFORE transform, on the pre-transform text: the precheck is
    // the skip-and-drop gate for exactly the shapes a transform throws on
    // (emitOpencodeNativeAgent on a frontmatter-less persona), so transforming
    // first turns a one-file drop into an aborted compose. It also keeps the
    // precheck's shape checks live — the emitter strips disallowedTools, so a
    // post-transform precheck could never reject an un-projectable value.
    if (precheck && !precheck({ file, rel, dest, content: buf.toString("utf-8") })) {
      if (replacing) writeComposeFile(dest, replacing);
      continue;
    }
    if (transform) {
      buf = Buffer.from(transform({ file, rel, content: buf.toString("utf-8") }));
    }
    mkdirSync(join(dest, ".."), { recursive: true });
    writeComposeFile(dest, buf);
    composedPaths?.add(rel.replace(/\\/g, "/"));
    ownedThisRun.set(projectRelPosix(dest), sha256Of(buf));
    wrote = true;
  }
  return wrote;
}

function findStageFile(slug: string): string | null {
  for (const phase of PHASES) {
    const p = join(STAGES_DIR, phase, `${slug}.md`);
    if (existsSync(p)) return p;
  }
  return null;
}

// Personas are a flat directory; a contribution under contributions/agents/
// targets one by its slug (the file stem, which equals the frontmatter name).
function findAgentFile(slug: string): string | null {
  const p = join(HARNESS_DIR, "agents", `${slug}.md`);
  return existsSync(p) ? p : null;
}

// The harness-native twins of a core persona: the files a harness's own
// dispatch reads instead of the Markdown persona, built from it at package
// time (the Codex agent TOML, the opencode and Copilot native agents), and the
// Kiro IDE persona without its tool permissions, which the inline lead reads.
// They take the same fragments, so a plugin's instruction reaches the agent on
// every harness. Kiro CLI's agent JSON loads its prompt from the Markdown
// persona, and the other harnesses dispatch from it directly.
function personaTwinFiles(slug: string): Array<{ path: string; toml: boolean }> {
  const twin = HARNESS_LEAF === ".codex"
    ? { path: join(HARNESS_DIR, "agents", `${slug}.toml`), toml: true }
    : HARNESS_LEAF === ".aidlc"
      ? { path: join(nativeAgentsDir(), `${slug}.md`), toml: false }
      : HARNESS_LEAF === ".kiro"
        ? { path: join(HARNESS_DIR, "aidlc-common", "personas", `${slug}.md`), toml: false }
        : null;
  return twin && existsSync(twin.path) ? [twin] : [];
}

// A Codex twin holds the persona in one TOML multi-line basic string
// (developer_instructions). Fragment work runs on that string's text, so every
// anchor resolves inside it; null when the file has no such string.
function editTomlInstructions(content: string, edit: (body: string) => string): string | null {
  const open = /^developer_instructions = """\n/m.exec(content);
  if (!open) return null;
  const start = open.index + open[0].length;
  const end = content.indexOf('"""', start);
  if (end === -1 || content[end - 1] !== "\n") return null;
  const body = edit(content.slice(start, end));
  return content.slice(0, start) + (body.endsWith("\n") ? body : `${body}\n`) + content.slice(end);
}

// Fragment prose inside that string: a backslash or a run of three quotes
// would change or end it, so both are escaped (TOML reads them back as written).
function tomlBasicText(prose: string): string {
  return prose.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"');
}

// Cut one sentinel-marked block together with the separator spliceFragment
// inserted with it, and nothing else, so the file's own bytes survive: a block
// owns the blank line to the block after it, else the one from the block
// before it, else its two surrounding newlines. The same rule as
// cutPluginFragment in aidlc-plugin.ts, which disable and prune use.
function cutFragmentBlock(content: string, start: number, end: number): string {
  if (content.startsWith("\n\n<!-- plugin:", end)) return content.slice(0, start) + content.slice(end + 2);
  const before = content.slice(0, start);
  const previousClose = before.lastIndexOf("<!-- /plugin:");
  if (previousClose !== -1 && /^<!-- \/plugin:[^\n]* -->\n\n$/.test(before.slice(previousClose))) {
    return content.slice(0, start - 2) + content.slice(end);
  }
  const from = content[start - 1] === "\n" ? start - 1 : start;
  const to = content[end] === "\n" ? end + 1 : end;
  return content.slice(0, from) + content.slice(to);
}

// Read half: a single frontmatter split (LF/CRLF tolerant) shared by every read
// in this file, so a robustness fix lands once. Contribution frontmatter is a
// distinct shape (target/adds/fragments) from stage frontmatter, so it stays local rather
// than importing aidlc-lib's stage parser.
function frontmatter(content: string): string {
  return content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
}

// Append items to a top-level list field, or replace the inline-empty `field: []`
// form with a block. Idempotent.
// Returns the (possibly unchanged) content; logs when a field is absent entirely.
// `added` (when given) collects the values THIS call actually wrote - the
// contribution sidecar records actually-added entries, never declared ones, so
// a later removal can't strip a value core (or another plugin) already had.
function mergeListField(content: string, field: string, items: string[], target: string, added?: string[]): string {
  items = [...new Set(items)];
  if (items.length === 0) return content;
  const emptyRe = new RegExp(`^${field}:\\s*\\[\\s*\\]\\s*$`, "m");
  if (emptyRe.test(content)) {
    added?.push(...items);
    return content.replace(emptyRe, `${field}:\n` + items.map((i) => `  - ${i}`).join("\n"));
  }
  // A non-empty inline flow list (`field: [a, b]`) is rewritten as a block so
  // the additions land like every other merge.
  const flowRe = flowListRe(field);
  const flow = content.match(flowRe);
  if (flow) {
    const existing = flowListValues(flow[1]);
    const toAdd = items.filter((i) => !existing.includes(i));
    if (toAdd.length === 0) return content;
    added?.push(...toAdd);
    return content.replace(flowRe, `${field}:\n` + [...existing, ...toAdd].map((i) => `  - ${i}`).join("\n"));
  }
  const blockRe = new RegExp(`^(${field}:\\n(?:  - .+\\n)*)`, "m");
  const m = content.match(blockRe);
  if (!m) {
    recordDrop(`contribution to ${target}: no '${field}:' field to append to (adds dropped)`);
    return content;
  }
  const existing = new Set(
    [...m[1].matchAll(/^ {2}- (.+)$/gm)]
      .map((x) => yamlScalarValue(x[1]))
      .filter((value): value is string => value !== null),
  );
  const toAdd = items.filter((i) => !existing.has(i));
  if (toAdd.length === 0) return content;
  added?.push(...toAdd);
  return content.replace(blockRe, m[1] + toAdd.map((i) => `  - ${i}`).join("\n") + "\n");
}

// A top-level inline flow list with at least one entry: `field: [a, b]`.
function flowListRe(field: string): RegExp {
  return new RegExp(`^${field}:[ \\t]*\\[(.*\\S.*)\\][ \\t]*$`, "m");
}
function flowListValues(raw: string): string[] {
  return raw.split(",").map((item) => yamlScalarValue(item)).filter((value): value is string => Boolean(value));
}

// A stage's own `requires_stage:` entries, block or inline-flow form.
function stageRequires(content: string): string[] {
  const fm = frontmatter(content.replace(/\r\n/g, "\n"));
  const flow = fm.match(flowListRe("requires_stage"));
  if (flow) return flowListValues(flow[1]);
  return [...(fm.match(/^requires_stage:\n((?:[ \t]+- .+\n?)*)/m)?.[1] ?? "").matchAll(/^[ \t]+- (.+)$/gm)]
    .map((x) => yamlScalarValue(x[1]))
    .filter((value): value is string => Boolean(value));
}

// Remove items from a top-level list field (block or flow form), leaving
// `field: []` when none remain. The inverse of mergeListField.
function removeListField(content: string, field: string, items: readonly string[]): string {
  if (items.length === 0) return content;
  const flowRe = flowListRe(field);
  const flow = content.match(flowRe);
  if (flow) {
    const values = flowListValues(flow[1]);
    const kept = values.filter((value) => !items.includes(value));
    if (kept.length === values.length) return content;
    return content.replace(flowRe, `${field}: [${kept.join(", ")}]`);
  }
  const blockRe = new RegExp(`^(${field}:\\n(?:  - .+\\n)*)`, "m");
  const m = content.match(blockRe);
  if (!m) return content;
  const lines = [...m[1].matchAll(/^ {2}- (.+)$/gm)];
  const kept = lines.filter((x) => !items.includes(yamlScalarValue(x[1]) ?? ""));
  if (kept.length === lines.length) return content;
  return content.replace(
    blockRe,
    kept.length > 0 ? `${field}:\n${kept.map((x) => x[0]).join("\n")}\n` : `${field}: []\n`,
  );
}

// Append consumes objects (artifact + required + optional conditional_on).
// Handles block + `consumes: []`.
type ConsumeEntry = { artifact: string; required: boolean; conditional_on?: string };
function mergeConsumes(content: string, entries: ConsumeEntry[], target: string, added?: ConsumeEntry[]): string {
  if (entries.length === 0) return content;
  const render = (e: ConsumeEntry) =>
    `  - artifact: ${e.artifact}\n    required: ${e.required}` +
    (e.conditional_on ? `\n    conditional_on: ${e.conditional_on}` : "");
  const emptyRe = /^consumes:\s*\[\s*\]\s*$/m;
  if (emptyRe.test(content)) {
    added?.push(...entries.map((entry) => ({ ...entry })));
    return content.replace(emptyRe, "consumes:\n" + entries.map(render).join("\n"));
  }
  // Each entry is `- artifact:` plus every following indented continuation line
  // (`required:`, `conditional_on:`). Matching those continuations is what keeps
  // an append AFTER the last core entry — omit `conditional_on` and the block
  // ends early, splicing the new entry INSIDE a core entry and stealing its
  // brownfield gate. The new entries land past the whole block.
  const blockRe = /^(consumes:\n(?: {2}- artifact:.*\n(?: {4}(?:required|conditional_on):.*\n)*)*)/m;
  const m = content.match(blockRe);
  if (!m) {
    recordDrop(`contribution to ${target}: no 'consumes:' field to append to`);
    return content;
  }
  const existing = new Set([...m[1].matchAll(/- artifact:\s*([\w-]+)/g)].map((x) => x[1]));
  const toAdd = entries.filter((e) => !existing.has(e.artifact));
  if (toAdd.length === 0) return content;
  added?.push(...toAdd.map((entry) => ({ ...entry })));
  return content.replace(blockRe, m[1] + toAdd.map(render).join("\n") + "\n");
}

// Merge required_sections (quoted-string values, e.g. "Branch Coverage"). Unlike
// produces/sensors, a core stage often has NO required_sections field, so this
// ADDS the field (before the closing frontmatter `---`) when absent, appends to
// the block form, and replaces the inline-empty `[]` form. Idempotent by value.
// `meta.created` is set when this call ADDED the field itself, so a later
// removal knows to delete the whole field rather than leave an empty block.
function mergeRequiredSections(content: string, items: string[], target: string, added?: string[], meta?: { created?: boolean }): string {
  if (items.length === 0) return content;
  const render = (list: string[]) => list.map((s) => `  - "${s}"`).join("\n");
  const emptyRe = /^required_sections:\s*\[\s*\]\s*$/m;
  if (emptyRe.test(content)) {
    added?.push(...items);
    return content.replace(emptyRe, "required_sections:\n" + render(items));
  }
  const blockRe = /^(required_sections:\n(?: {2}- .+\n)*)/m;
  const m = content.match(blockRe);
  if (m) {
    const existing = new Set([...m[1].matchAll(/^ {2}- (.+?)\s*$/gm)].map((x) => x[1].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")));
    const toAdd = items.filter((s) => !existing.has(s));
    if (toAdd.length === 0) return content;
    added?.push(...toAdd);
    return content.replace(blockRe, m[1] + render(toAdd) + "\n");
  }
  // Field absent — insert it just before the closing frontmatter `---`. The
  // closing fence may be followed by a newline OR sit at EOF (a stage file with
  // no trailing newline is valid) — `(?:\n|$)` tolerates both; requiring `\r?\n`
  // after `---` silently dropped the whole merge on a newline-less file.
  const fmClose = content.match(/^---\r?\n[\s\S]*?\n(---)(?:\r?\n|$)/);
  if (!fmClose) {
    recordDrop(`contribution to ${target}: cannot add required_sections (no frontmatter block)`);
    return content;
  }
  added?.push(...items);
  if (meta) meta.created = true;
  const insertAt = fmClose.index! + fmClose[0].lastIndexOf("---");
  return content.slice(0, insertAt) + "required_sections:\n" + render(items) + "\n" + content.slice(insertAt);
}

// An anchor's section ends at a real heading, and starts at one if one has the name: a
// `## ` line inside a fenced example is code. The installed engine's
// markdownBlocks is the one Markdown block interpreter (AGENTS.md); an engine
// from before it keeps the plain line match until it is upgraded.
// The whole rule stands at anchorHeadings in aidlc-init.ts; the two stay alike.
const installedMarkdownBlocks = (await installedAidlcLib())?.markdownBlocks;
let headingLinesCache: { content: string; kinds: string[] | null } | null = null;
function headingMatches(content: string, pattern: RegExp, from = 0): RegExpExecArray[] {
  const found = [...content.matchAll(pattern)].filter((m) => m.index! >= from);
  if (found.length === 0 || typeof installedMarkdownBlocks !== "function") return found;
  if (headingLinesCache?.content !== content) {
    let kinds: string[] | null = null;
    try {
      const own = installedMarkdownBlocks(content).lines;
      const stage = content.replace(/<!-- plugin:([^\n]+) -->[\s\S]*?<!-- \/plugin:\1 -->/g, (block) => block.replace(/[^\r\n]/g, ""));
      kinds = installedMarkdownBlocks(stage).lines.map((line, index) => (line.kind === "blank" ? own[index] : line).kind);
    } catch { /* plain match */ }
    headingLinesCache = { content, kinds };
  }
  const kinds = headingLinesCache.kinds;
  if (!kinds) return found;
  // markdownBlocks numbers lines after normalizing CR and CRLF to LF.
  const real = found.filter((m) => kinds[content.slice(0, m.index).match(/\r\n?|\n/g)?.length ?? 0] === "heading");
  return from > 0 ? real : [...real, ...found];
}

// Resolve a fragment anchor to a char offset. Anchors are validated + escaped
// so a malformed anchor is skipped-with-log, never a thrown regex. A
// valid anchor whose target heading is ABSENT also returns -1 but logs a distinct
// "not found" drop (a silent not-found would let a contribution's
// frontmatter `adds` land while its prose vanished: a half-applied merge).
function locateAnchor(content: string, anchor: string, target: string): number {
  const stepAnchor = (kind: "after" | "before"): number => {
    const n = anchor.slice(anchor.indexOf(":") + 1);
    if (!/^\d+$/.test(n)) { recordDrop(`contribution to ${target}: bad ${kind}-step anchor "${anchor}" (step must be an integer)`); return -1; }
    const want = Number(n);
    // Match a plain `### Step 7` OR a range heading `### Step 4-8:` that CONTAINS
    // `want` — core ships combined headings (e.g. build-and-test's `### Step 4-8:`),
    // and `^### Step 8\b` would never match "Step 4-8". Scan all step headings.
    let hit: { index: number; length: number } | null = null;
    for (const m of headingMatches(content, /^### Step (\d+)(?:-(\d+))?\b.*$/gm)) {
      const lo = Number(m[1]); const hi = m[2] ? Number(m[2]) : lo;
      if (want >= lo && want <= hi) { hit = { index: m.index!, length: m[0].length }; break; }
    }
    if (!hit) { recordDrop(`contribution to ${target}: ${kind}-step anchor "${anchor}" — no "### Step ${n}" heading found (a range like "### Step 4-8" counts); prose dropped`); return -1; }
    if (kind === "before") return hit.index;
    const next = headingMatches(content, /^#{2,3} /gm, hit.index + hit.length)[0];
    return next ? next.index! : content.length;
  };
  if (anchor.startsWith("after-step:")) return stepAnchor("after");
  if (anchor.startsWith("before-step:")) return stepAnchor("before");
  if (anchor === "end-of-steps") {
    const s = headingMatches(content, /^## Steps\b.*$/gm)[0];
    if (!s) { recordDrop(`contribution to ${target}: anchor "end-of-steps" — no "## Steps" section found; prose dropped`); return -1; }
    const next = headingMatches(content, /^## /gm, s.index! + s[0].length)[0];
    return next ? next.index! : content.length;
  }
  if (anchor.startsWith("in:")) {
    const comp = anchor.slice(3);
    if (!/^[\w -]+$/.test(comp)) { recordDrop(`contribution to ${target}: bad in: anchor "${anchor}"`); return -1; }
    const m = headingMatches(content, new RegExp(`^## ${escapeRegExp(comp)}\\b.*$`, "gm"))[0];
    if (!m) { recordDrop(`contribution to ${target}: in: anchor "${anchor}" — no "## ${comp}" section found; prose dropped`); return -1; }
    const next = headingMatches(content, /^## /gm, m.index! + m[0].length)[0];
    return next ? next.index! : content.length;
  }
  if (anchor === "after-preflight") {
    // Personas: right after the delegated-knowledge preflight the packager
    // injects at build time — its marker line and the one paragraph below it.
    const m = content.match(KNOWLEDGE_PREFLIGHT);
    if (!m) { recordDrop(`contribution to ${target}: anchor "after-preflight" — no delegated-knowledge preflight block found (the target must be a persona); prose dropped`); return -1; }
    return m.index! + m[0].length;
  }
  if (anchor === "end-of-body") {
    // The end of the authored body. Reviewer personas end with knowledge the
    // packager absorbs at build time; the fragment lands before that section
    // so the absorbed text stays last.
    const absorbed = content.indexOf("\n---\n\n<!-- Absorbed at build time");
    return absorbed === -1 ? content.length : absorbed;
  }
  recordDrop(`contribution to ${target}: unknown anchor "${anchor}"`);
  return -1;
}

// FNV-1a 32-bit hex — a dependency-free content fingerprint. Embedded in a
// fragment's sentinel so a plugin UPGRADE (rewritten prose) is detected and the
// old block replaced, rather than filtered as already-present forever.
function hashProse(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

interface Fragment { plugin: string; anchor: string; order: number; prose: string; }
interface FragmentRecord { anchor: string; order: number; hash: string; }

// Splice ONE fragment into stage source, idempotently and order-deterministically.
// Each spliced block is delimited by an open sentinel carrying (plugin, anchor,
// order, content-hash) and a matching close sentinel. Because blocks are
// self-delimiting we can (a) skip when the same block is already present, (b)
// replace it when only the hash changed (upgrade), and (c) insert a NEW block at
// its correct (order, plugin) slot among peer plugin blocks at the same anchor —
// so plugins composing in separate hook runs still interleave by (order, plugin),
// never by hook-firing order. Never relies on "the next heading" to bound a block.
function spliceFragment(
  content: string,
  f: Fragment,
  target: string,
  // How the prose is written into this file (a Codex twin escapes it); the
  // hash is always over the prose itself, so every file carries one marker.
  encode: (prose: string) => string = (prose) => prose,
): string {
  const hash = hashProse(f.prose);
  const pE = escapeRegExp(f.plugin), aE = escapeRegExp(f.anchor);
  // The close marker carries the SAME content hash as the open, so the block's
  // boundary is content-specific: a close-marker-lookalike line inside the prose
  // (which lacks the exact hash) can't be mistaken for the real close on an
  // upgrade re-splice (a hashless close matches the first occurrence, so prose
  // containing the marker would corrupt the block).
  const closeOf = (h: string) => `<!-- /plugin:${f.plugin}:${f.anchor}:${f.order}:${h} -->`;
  const block = `<!-- plugin:${f.plugin}:${f.anchor}:${f.order}:${hash} -->\n${encode(f.prose)}\n${closeOf(hash)}`;

  const mine = content.match(new RegExp(`<!-- plugin:${pE}:${aE}:${f.order}:([0-9a-f]+) -->`));
  if (mine) {
    const start = mine.index!;
    const oldClose = closeOf(mine[1]); // the OLD block's own hash-qualified close
    const end = content.indexOf(oldClose, start);
    if (end === -1) { recordDrop(`contribution to ${target}: fragment block for "${f.anchor}" order ${f.order} missing close marker; left as-is`); return content; }
    if (
      mine[1] === hash &&
      content.slice(start, end + oldClose.length) === block
    ) {
      return content;
    }
    return content.slice(0, start) + block + content.slice(end + oldClose.length);
  }

  // Insert at the ordered slot among peer plugin blocks at this anchor (any plugin).
  const peers: Array<{ order: number; plugin: string; start: number; end: number }> = [];
  for (const m of content.matchAll(new RegExp(`<!-- plugin:([^:]+):${aE}:(\\d+):([0-9a-f]+) -->`, "g"))) {
    const peerPlugin = m[1], pOrder = Number(m[2]), pHash = m[3];
    const close = `<!-- /plugin:${peerPlugin}:${f.anchor}:${pOrder}:${pHash} -->`;
    const cIdx = content.indexOf(close, m.index!);
    if (cIdx === -1) continue;
    peers.push({ order: pOrder, plugin: peerPlugin, start: m.index!, end: cIdx + close.length });
  }
  if (peers.length > 0) {
    const after = peers.find((p) => p.order > f.order || (p.order === f.order && p.plugin.localeCompare(f.plugin) > 0));
    if (after) return content.slice(0, after.start) + block + "\n\n" + content.slice(after.start);
    const lastEnd = Math.max(...peers.map((p) => p.end));
    return content.slice(0, lastEnd) + "\n\n" + block + content.slice(lastEnd);
  }

  const base = locateAnchor(content, f.anchor, target);
  if (base === -1) return content;
  return content.slice(0, base) + "\n" + block + "\n" + content.slice(base);
}

// --- main compose ----------------------------------------------------------

let changed = false;
try {
  const pluginKeySafe = await installedSchemaAccepts("plugin", "probe-name");
  const pluginFilesManifestPath = join(
    HARNESS_DIR,
    "tools",
    "data",
    `plugin-files-${PLUGIN_KEY}.json`,
  );
  const priorKnowledgeOwnership = (() => {
    try {
      const parsed = JSON.parse(
        readFileSync(pluginFilesManifestPath, "utf-8"),
      ) as {
        schema_version?: unknown;
        plugin?: unknown;
        knowledge?: unknown;
      };
      if (
        parsed.schema_version !== 1 ||
        parsed.plugin !== PLUGIN_NAME ||
        !Array.isArray(parsed.knowledge)
      ) {
        return new Set<string>();
      }
      return new Set(
        parsed.knowledge.filter((value): value is string =>
          typeof value === "string"
        ),
      );
    } catch {
      return new Set<string>();
    }
  })();
  const composedKnowledge = new Set<string>();

  // 1. Copy NEW primitives (no-clobber, token-substituted).
  // Plugin scopes and agents use the plugin prefix in place of core's `aidlc-`
  // prefix: scopes/<plugin>-<name>.md and agents/<plugin>-<role>-agent.md, with
  // the filename stem equal to frontmatter `name`.
  if (!pluginKeySafe) {
    recordDrop(
      "plugin-owned stages/scopes/agents not composed: installed engine predates the plugin: ownership key - re-copy your dist/<harness>/ shell, then re-run compose",
    );
  } else {
    const kiroAgentPrechecks = await kiroPluginAgentPrechecks();
    const stagePrecheck = combinePrechecks(
      await unsupportedRuntimeModePrecheck(),
      kiroAgentPrechecks?.stage,
      await installedStageSchemaPrecheck(),
    );
    changed = copyTreeNoClobber(join(PLUGIN_ROOT, "stages"), STAGES_DIR, "stage", stagePrecheck) || changed;
    const scopesDir = join(HARNESS_DIR, "scopes");
    const agentsDir = join(HARNESS_DIR, "agents");
    const pluginAgentsDir =
      HARNESS_LEAF === ".cursor"
        ? join(PLUGIN_ROOT, "aidlc", "agents")
        : join(PLUGIN_ROOT, "agents");
    changed = copyTreeNoClobber(join(PLUGIN_ROOT, "scopes"), scopesDir, "scopes", installedNameCollisionPrecheck(scopesDir, "scopes")) || changed;
    const composedAgents = new Set<string>();
    changed = copyTreeNoClobber(
      pluginAgentsDir,
      agentsDir,
      "agents",
      combinePrechecks(
        kiroAgentPrechecks?.agent,
        HARNESS_LEAF === ".kiro" ? kiroNativeAgentPrecheck() : undefined,
        installedNameCollisionPrecheck(agentsDir, "agents"),
      ),
      HARNESS_LEAF === ".aidlc"
        ? ({ content }) => projectOpencodeAgentMemory(content)
        : HARNESS_LEAF === ".cursor"
          ? projectCursorNativeAgent
          : HARNESS_LEAF === ".kiro"
            ? projectKiroNativeAgent
            : undefined,
      HARNESS_LEAF === ".kiro" ? migrateExistingKiroAgent : undefined,
      composedAgents,
    ) || changed;
    // Kiro IDE's dispatch lines are about 32 KB of tool permissions; the lead
    // reading a plugin's persona in its own chat reads it without them, from
    // the copy the inline roster prefers, as for core's personas.
    if (HARNESS_LEAF === ".kiro" && pluginAgentLines().some((line) => topLevelKey(line) === "permissions")) {
      changed = copyTreeNoClobber(
        pluginAgentsDir,
        join(HARNESS_DIR, "aidlc-common", "personas"),
        "persona copy",
        ({ rel }) => composedAgents.has(rel.replace(/\\/g, "/")),
        (ctx) => projectKiroNativeAgent(ctx, false),
      ) || changed;
    }
    if (IS_OPENCODE) {
      const rosterDir = nativeAgentsDir();
      changed = copyTreeNoClobber(
        join(PLUGIN_ROOT, "agents"),
        rosterDir,
        "OpenCode native agents",
        opencodeNativeAgentPrecheck(rosterDir),
        (ctx) => projectOpencodeAgentMemory(emitOpencodeNativeAgent(ctx)),
      ) || changed;
    } else if (IS_COPILOT) {
      const rosterDir = nativeAgentsDir();
      changed = copyTreeNoClobber(
        join(PLUGIN_ROOT, "agents"),
        rosterDir,
        "Copilot native agents",
        copilotNativeAgentPrecheck(rosterDir),
        (ctx) => projectOpencodeAgentMemory(emitCopilotNativeAgent(ctx)),
      ) || changed;
    }
  }
  const knowledgeSource = join(PLUGIN_ROOT, "knowledge");
  const knowledgeTarget = join(HARNESS_DIR, "knowledge");
  changed = copyTreeNoClobber(
    knowledgeSource,
    knowledgeTarget,
    "knowledge",
    undefined,
    undefined,
    undefined,
    composedKnowledge,
  ) || changed;
  // Composition is no-clobber: source removal does not remove an installed
  // file, so retain its prior provenance until the installed file is gone.
  // Byte-identical installed files also establish ownership for upgrades from
  // compose hooks that predated the ownership sidecar.
  const ownedKnowledge = new Set(
    [...priorKnowledgeOwnership].filter((rel) =>
      existsSync(join(knowledgeTarget, rel))
    ),
  );
  for (const rel of composedKnowledge) ownedKnowledge.add(rel);
  const pluginFilesManifest = `${
    JSON.stringify({
      schema_version: 1,
      plugin: PLUGIN_NAME,
      knowledge: [...ownedKnowledge].sort(),
    }, null, 2)
  }\n`;
  try {
    const current = existsSync(pluginFilesManifestPath)
      ? readFileSync(pluginFilesManifestPath, "utf-8")
      : null;
    if (current !== pluginFilesManifest) {
      mkdirSync(dirname(pluginFilesManifestPath), { recursive: true });
      writeComposeFile(pluginFilesManifestPath, pluginFilesManifest);
    }
  } catch (e) {
    recordDrop(
      `could not write plugin file ownership sidecar ${
        relative(PROJECT_DIR, pluginFilesManifestPath)
      }: ${e instanceof Error ? e.message : String(e)} - Minimal context may not recognize recursively composed knowledge`,
      "advisory",
    );
  }
  changed = copyTreeNoClobber(join(PLUGIN_ROOT, "sensors"), join(HARNESS_DIR, "sensors"), "sensor", sensorManifestNamePrecheck()) || changed;
  changed = copyTreeNoClobber(
    join(PLUGIN_ROOT, "tools"),
    join(HARNESS_DIR, "tools"),
    "tool",
    combinePrechecks(toolsTestPayloadPrecheck(), doctorScriptOwnershipPrecheck()),
  ) || changed;

  // Record what this plugin installed. Prior entries stay while their file
  // exists (an edited file keeps the hash the plugin installed, so the next
  // run can name the edit); entries for files that are gone drop out; this
  // run's files win. Under sync the same record is rewritten afterwards from
  // the staged project, in the same shape.
  {
    const files = new Map<string, string>();
    for (const [path, sha] of priorOwned()) {
      if (existsSync(join(PROJECT_DIR, path))) files.set(path, sha);
    }
    for (const [path, sha] of ownedThisRun) files.set(path, sha);
    const record = `${JSON.stringify({
      schemaVersion: 1,
      name: PLUGIN_KEY,
      files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })),
    }, null, 2)}\n`;
    try {
      const current = existsSync(ownedRecordPath) ? readFileSync(ownedRecordPath, "utf-8") : null;
      if (files.size > 0 && current !== record) {
        mkdirSync(dirname(ownedRecordPath), { recursive: true });
        writeComposeFile(ownedRecordPath, record);
      }
    } catch (e) {
      recordDrop(
        `could not write the plugin file record ${relative(PROJECT_DIR, ownedRecordPath)}: ${e instanceof Error ? e.message : String(e)} - the next compose cannot tell this plugin's own older copies from local edits`,
        "advisory",
      );
    }
  }

  // 2. Merge contributions into stage SOURCE (structural + prose fragments).
  // Probe ONCE whether the installed engine accepts required_sections — writing
  // it into a stage an older engine can't parse would break every later compile.
  const requiredSectionsSafe = await installedSchemaAccepts("required_sections", ["Probe Section"]);
  // An output added to a stage that maps every required output to Unit kinds
  // needs a produces_kinds entry, and only the installed engine writes it,
  // because only that engine's strip takes it out again and its refresh writes
  // it back. An output that would still fail the compile (for example, because
  // an older engine gives it no entry) is skipped with a drop, so the compile
  // does not fail and roll back the whole plugin. The drop names the stage, the
  // outputs, the kinds the review target does not cover, and what to change.
  type AddPluginProducesKinds = (content: string, added: readonly string[]) => string;
  const addPluginProducesKinds: AddPluginProducesKinds | null =
    await import(join(HARNESS_DIR, "tools", "aidlc-plugin-produces-kinds.ts"))
      .then((m) => typeof m.addPluginProducesKinds === "function" ? m.addPluginProducesKinds as AddPluginProducesKinds : null)
      .catch(() => null);
  const [installedLib, installedSchema] = await Promise.all([installedAidlcLib(), installedStageSchema()]);
  const parsedStage = (content: string): Record<string, unknown> | null => {
    if (typeof installedLib?.parseStageFrontmatter !== "function") return null;
    try {
      return installedLib.parseStageFrontmatter(content);
    } catch {
      return null;
    }
  };
  // The installed engine's schema errors for a stage; null when it has no
  // schema or the stage does not parse, and the graph compile then judges it.
  const stageErrors = (content: string): string[] | null => {
    const stage = parsedStage(content);
    if (stage === null || typeof installedSchema?.validateStageFrontmatter !== "function") return null;
    try {
      return installedSchema.validateStageFrontmatter(stage).errors ?? [];
    } catch {
      return null;
    }
  };
  // What an addition breaks, in the installed schema's own words: the errors
  // `after` has that the stage had before it. Compose never reads which rule
  // an error is, since another engine can word or add rules differently.
  const addedErrors = (before: readonly string[], after: string): string | null => {
    const fresh = (stageErrors(after) ?? []).filter((error) => !before.includes(error));
    return fresh.length > 0 ? fresh.join("; ") : null;
  };
  const giveProducesKinds = (content: string, added: string[]): string => {
    if (!addPluginProducesKinds || added.length === 0) return content;
    try {
      return addPluginProducesKinds(content, added);
    } catch {
      return content;
    }
  };
  const withProducesKinds = (target: string, before: string, merged: string, added: string[]): string => {
    const given = giveProducesKinds(merged, added);
    const beforeErrors = stageErrors(before);
    if (beforeErrors === null) return given;
    const gap = addedErrors(beforeErrors, given);
    if (gap === null) return given;
    // An output with no entry is what widens the stage. Merge only the outputs
    // that have one, one at a time, and keep each that leaves the stage within
    // its review target, so the drop names only the outputs that widen it.
    const kinds = parsedStage(given)?.produces_kinds;
    const mapped = added.filter((name) => typeof kinds === "object" && kinds !== null && Object.hasOwn(kinds, name));
    const landed: string[] = [];
    let kept = before;
    for (const name of mapped) {
      const one: string[] = [];
      const next = giveProducesKinds(mergeListField(kept, "produces", [name], target, one), one);
      if (one.length > 0 && addedErrors(beforeErrors, next) === null) {
        kept = next;
        landed.push(...one);
      }
    }
    const skipped = added.filter((name) => !landed.includes(name));
    const fix = addPluginProducesKinds
      ? `; skipped — take ${skipped.length === 1 ? "it" : "them"} out of this contribution's adds.produces`
      : ", and the installed engine cannot write produces_kinds entries; skipped — upgrade the engine, then re-run compose";
    recordDrop(`contribution to ${target}: adds.produces ${skipped.join(", ")} would make the stage apply to Unit kinds its review target does not cover (${gap})${fix}`);
    added.splice(0, added.length, ...landed);
    return kept;
  };
  const contribRoot = join(PLUGIN_ROOT, "contributions");
  // Per-plugin sidecar of what compose ACTUALLY merged into core stage source,
  // keyed by target stage. Structural additions need it for disable-time strip;
  // fragment records let doctor verify sentinel-marked prose after an engine
  // reinstall. Accumulated across re-runs: structural entries are unioned, while
  // a fragment upgrade replaces the prior hash for its (anchor, order) identity.
  type StageContribRecord = { produces?: string[]; sensors?: string[]; consumes?: Array<string | ConsumeEntry>; scopes?: string[]; requires_stage?: string[]; required_sections?: string[]; required_sections_created?: boolean; fragments?: FragmentRecord[] };
  type StringContribField = "produces" | "sensors" | "scopes" | "requires_stage" | "required_sections";
  const contribManifestPath = join(HARNESS_DIR, "tools", "data", `plugin-contrib-${PLUGIN_KEY}.json`);
  let contribManifestLoadError: string | null = null;
  const contribManifest: Record<string, StageContribRecord> = (() => {
    if (!existsSync(contribManifestPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(contribManifestPath, "utf-8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object");
      }
      if (Object.keys(parsed).length === 0) throw new Error("has no stage records");
      for (const [target, record] of Object.entries(parsed)) {
        if (!record || typeof record !== "object" || Array.isArray(record)) {
          throw new Error(`target ${target} must contain an object record`);
        }
      }
      return parsed as Record<string, StageContribRecord>;
    } catch (e) {
      contribManifestLoadError = e instanceof Error ? e.message : String(e);
      return {};
    }
  })();
  let contribManifestDirty = false;
  const contribRecord = (target: string): StageContribRecord => {
    const current = contribManifest[target];
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      contribManifest[target] = {};
    }
    return contribManifest[target];
  };
  const recordContrib = (target: string, field: StringContribField, values: string[]): void => {
    if (values.length === 0) return;
    const rec = contribRecord(target);
    const existing = rec[field];
    const prior = new Set(
      Array.isArray(existing)
        ? existing.filter((value): value is string => typeof value === "string")
        : [],
    );
    for (const v of values) prior.add(v);
    (rec[field] as string[]) = [...prior].sort();
  };
  // The inverse of recordContrib for values a prior compose recorded. A record
  // left with no contribution is deleted: doctor and plugin sync refuse one.
  const retireContrib = (target: string, field: StringContribField, values: string[]): void => {
    const rec = contribManifest[target];
    const existing = rec?.[field];
    if (!Array.isArray(existing)) return;
    const kept = existing.filter((value) => !values.includes(value));
    if (kept.length === existing.length) return;
    if (kept.length > 0) (rec[field] as string[]) = kept;
    else delete rec[field];
    contribManifestDirty = true;
    if (!Object.values(rec).some((value) => Array.isArray(value) && value.length > 0)) {
      delete contribManifest[target];
    }
  };
  const recordConsumes = (target: string, values: ConsumeEntry[]): void => {
    if (values.length === 0) return;
    const rec = contribRecord(target);
    const byArtifact = new Map<string, string | ConsumeEntry>();
    for (const value of Array.isArray(rec.consumes) ? rec.consumes : []) {
      if (typeof value === "string" && value.length > 0) {
        byArtifact.set(value, value);
      } else if (
        value !== null &&
        typeof value === "object" &&
        typeof value.artifact === "string" &&
        typeof value.required === "boolean" &&
        (value.conditional_on === undefined || typeof value.conditional_on === "string")
      ) {
        byArtifact.set(value.artifact, { ...value });
      }
    }
    for (const value of values) byArtifact.set(value.artifact, { ...value });
    rec.consumes = [...byArtifact.values()].sort((a, b) =>
      (typeof a === "string" ? a : a.artifact).localeCompare(
        typeof b === "string" ? b : b.artifact,
      )
    );
  };
  const recordFragment = (target: string, fragment: FragmentRecord): void => {
    const rec = contribRecord(target);
    const prior = Array.isArray(rec.fragments)
      ? rec.fragments.filter((entry): entry is FragmentRecord =>
          entry !== null &&
          typeof entry === "object" &&
          typeof entry.anchor === "string" &&
          Number.isSafeInteger(entry.order) &&
          typeof entry.hash === "string")
      : [];
    const next = [
      ...prior.filter((entry) =>
        entry.anchor !== fragment.anchor || entry.order !== fragment.order
      ),
      fragment,
    ].sort((a, b) =>
      a.anchor.localeCompare(b.anchor) || a.order - b.order || a.hash.localeCompare(b.hash)
    );
    if (JSON.stringify(prior) !== JSON.stringify(next)) {
      rec.fragments = next;
      contribManifestDirty = true;
    }
  };
  // Fragment keys seen across ALL contribution files this run, so a same
  // (target, plugin, anchor, order) arriving from a SECOND file drops-with-log
  // rather than silently last-writer-winning via the hash-upgrade path.
  const seenFragKeys = new Set<string>();
  // Contributions merge ONLY for an enabled plugin. Stage/scope/agent copies
  // are safe under a disabling selection (runtime loaders filter them), but
  // merged contributions land in CORE stage source where no selection filter
  // reaches - so composing them while disabled would weld a disabled plugin's
  // produces/sensors/prose into enabled stages (and undo select-plugins'
  // disable-time strip on the very next session start). The advisory drop at
  // the top of this run already names the select-plugins command to enable.
  if (contribManifestLoadError) {
    recordDrop(
      `contribution sidecar ${relative(PROJECT_DIR, contribManifestPath)} is unreadable or invalid (${contribManifestLoadError}); refusing to replace provenance from an already-composed stage - refresh the stock dist/<harness>/ engine, remove the invalid sidecar, then run plugin sync`,
    );
  }
  // A plugin's rules are written by the installed engine's plugin sync, which
  // runs this hook and then writes them. Run without sync, compose asks the
  // installed engine to write them; an engine without that leaves them.
  if (
    pluginEnabledBySelection() && existsSync(join(PLUGIN_ROOT, "memory")) &&
    process.env.AIDLC_PLUGIN_RULES_BY_SYNC !== "1"
  ) {
    // In its own process, so an engine tool that fails cannot stop compose.
    const tool = join(HARNESS_DIR, "tools", "aidlc-plugin.ts");
    const run = existsSync(tool)
      ? spawnSync(process.execPath, [...bunLaunchFlags(), tool, "rules", "--plugin-root", PLUGIN_ROOT], {
        cwd: PROJECT_DIR,
        encoding: "utf-8",
        // A person at a terminal reads the line as compose prints it.
        env: { ...installedToolEnv(), AIDLC_HARNESS_DIR: HARNESS_LEAF, ...(process.stdout.isTTY ? { AIDLC_PERSON_AT_TERMINAL: "1" } : {}) },
      })
      : null;
    if (run?.status === 0) {
      if (run.stdout.trim()) process.stdout.write(run.stdout);
    } else {
      recordDrop(`${PLUGIN_NAME}'s rules are not in the rule files yet: run ${syncCommandForPlugin()} to add them`, "advisory");
    }
  }
  const contribPhases =
    !contribManifestLoadError && pluginEnabledBySelection() && existsSync(contribRoot)
      ? readdirSync(contribRoot)
      : [];
  // Installed scope roster for the adds.scopes guards, keyed by frontmatter
  // `name:` (the runtime's scope identity — core files carry the `aidlc-`
  // stem prefix, so filename lookup would miss them). Snapshotted once here:
  // this plugin's own scope files were already copied in above, and
  // contributions must not conjure new scope files.
  const installedScopes = installedNameRoster(join(HARNESS_DIR, "scopes"));
  // Pinned stage numbers from the installed graph, for the adds.requires_stage
  // ordering guard. A stage THIS compose is adding has no row yet (the compiler
  // seeds it past its phase max), so an absent number is meaningful, not an
  // error. null when the graph is absent or unreadable.
  const installedNumbers = (() => {
    try {
      const rows = JSON.parse(readFileSync(join(HARNESS_DIR, "tools", "data", "stage-graph.json"), "utf-8")) as Array<{ slug?: string; number?: string }>;
      const numbers = new Map<string, [number, number]>();
      for (const row of rows) {
        const [prefix, index] = (row.number ?? "").split(".").map((n) => parseInt(n, 10));
        if (row.slug && Number.isFinite(prefix) && Number.isFinite(index)) numbers.set(row.slug, [prefix, index]);
      }
      return numbers;
    } catch {
      return null;
    }
  })();
  const pinnedNumber = (slug: string): [number, number] | null => installedNumbers?.get(slug) ?? null;
  const phasePrefix = (stageFile: string): number => PHASES.indexOf(basename(dirname(stageFile)));
  // Whether `from` reaches `to` through the requires_stage edges of the
  // unpinned stages in phase `prefix`: the batch the compiler seeds in edge
  // order, and rejects when those edges form a cycle.
  const reachesThroughNewStages = (from: string, to: string, prefix: number): boolean => {
    const seen = new Set<string>();
    const queue = [from];
    while (queue.length > 0) {
      const slug = queue.shift()!;
      if (slug === to) return true;
      if (seen.has(slug)) continue;
      seen.add(slug);
      const file = findStageFile(slug);
      if (!file || pinnedNumber(slug) !== null || phasePrefix(file) !== prefix) continue;
      queue.push(...stageRequires(readFileSync(file, "utf-8")));
    }
    return false;
  };
  // adds.requires_stage guard: why an edge from `target` onto `dep` cannot
  // hold, or null when it does. A refused edge is drop-logged, never merged —
  // merged, it would fail the compiler's edge-local invariant and roll the
  // whole compose back. The dependency must be an installed stage (core, or a
  // plugin stage already on disk) other than the target, and must compile
  // BEFORE it under the compiler's own rule: full pinned numbers compare
  // (prefix, then index), a pinned row keeps its number even after its stage
  // moves phase directory, and only an unpinned stage takes its prefix from
  // its phase directory. A stage THIS compose adds is unpinned and seeds past
  // its phase max, so an installed stage cannot require it within the same
  // phase (RFC #1100 tracks ordering a plugin stage before a core one); two
  // unpinned same-phase stages are seeded in edge order, so an edge between
  // them holds unless it closes a cycle. An edge to a stage a scope skips is
  // vacuous there, exactly like core's own edges across scopes.
  const requiresRefusal = (target: string, targetFile: string, dep: string): string | null => {
    if (dep === target) return "is the target itself";
    const depFile = findStageFile(dep);
    if (!depFile) return "names no installed stage (core or plugin)";
    const targetNumber = pinnedNumber(target);
    const depNumber = pinnedNumber(dep);
    const targetPrefix = targetNumber?.[0] ?? phasePrefix(targetFile);
    const depPrefix = depNumber?.[0] ?? phasePrefix(depFile);
    const notLowerNumbered = (d: [number, number], t: [number, number]) =>
      `(${d.join(".")}) is not lower-numbered than ${target} (${t.join(".")}); an edge must point at an earlier stage`;
    if (depPrefix < targetPrefix) return null;
    if (depPrefix > targetPrefix) {
      return depNumber && targetNumber
        ? notLowerNumbered(depNumber, targetNumber)
        : `is in a later phase than ${target}; an edge must point at an earlier stage`;
    }
    if (!installedNumbers) {
      return "is a same-phase edge and the installed stage graph is unreadable, so its ordering cannot be verified";
    }
    if (depNumber && targetNumber) {
      return depNumber[1] < targetNumber[1] ? null : notLowerNumbered(depNumber, targetNumber);
    }
    if (depNumber) return null;
    if (targetNumber) {
      return `is a new same-phase stage that compiles after ${target} (new stages seed past the phase max), so the edge cannot hold — ordering a plugin stage before an installed one is RFC #1100`;
    }
    return reachesThroughNewStages(dep, target, targetPrefix)
      ? `already requires ${target} through the new stages' own edges, so the edge would close a requires_stage cycle`
      : null;
  };
  // Edges a PRIOR compose merged are re-checked before this run's
  // contributions: a stage removed or renumbered since, or a contribution a
  // newer plugin version dropped, would otherwise leave an edge the compile
  // rejects and roll this whole compose back on every session start. A refused
  // edge leaves the stage and this plugin's record; if a contribution still
  // declares it, it merges again once it holds.
  if (!contribManifestLoadError && pluginEnabledBySelection()) {
    for (const [target, record] of Object.entries(contribManifest)) {
      const stageFile = findStageFile(target);
      if (!stageFile || !Array.isArray(record.requires_stage)) continue;
      const retired = record.requires_stage.filter((dep) => {
        const refusal = typeof dep === "string" ? requiresRefusal(target, stageFile, dep) : null;
        if (refusal) recordDrop(`contribution to ${target}: previously merged requires_stage "${dep}" ${refusal}; removed`);
        return refusal !== null;
      });
      if (retired.length === 0) continue;
      const content = readFileSync(stageFile, "utf-8").replace(/\r\n/g, "\n");
      const next = removeListField(content, "requires_stage", retired);
      if (next !== content) {
        writeComposeFile(stageFile, next);
        changed = true;
      }
      retireContrib(target, "requires_stage", retired);
    }
  }
  // The core persona roster the plugin validator checks targets against,
  // shipped with the installed engine; null on an engine that predates it or
  // a damaged install.
  const coreAgentRoster = (() => {
    try {
      const { agents } = JSON.parse(readFileSync(join(HARNESS_DIR, "tools", "data", "plugin-authoring-context.json"), "utf-8")) as { agents?: unknown };
      return Array.isArray(agents) && agents.every((agent) => typeof agent === "string") ? new Set<string>(agents) : null;
    } catch {
      return null;
    }
  })();
  // Compose reads contributions/<phase-or-agents>/<file>.md, one level deep:
  // a file placed higher or a directory nested lower is reported, not skipped
  // silently.
  const isDirectory = (path: string): boolean => {
    try { return statSync(path).isDirectory(); } catch { return false; }
  };
  for (const phase of contribPhases) {
    const phaseDir = join(contribRoot, phase);
    if (!isDirectory(phaseDir)) {
      if (phase.endsWith(".md")) recordDrop(`contribution file "contributions/${phase}" sits outside a phase or agents directory and was not read; move it to contributions/<phase>/ or contributions/agents/`);
      continue;
    }
    let files: string[];
    try { files = readdirSync(phaseDir); } catch { continue; }
    for (const file of files) {
      // A directory is never read, whatever its name (a "x.md" directory too).
      if (isDirectory(join(phaseDir, file))) {
        recordDrop(`contribution directory "contributions/${phase}/${file}/" is nested too deep and was not read; move its files up to contributions/${phase}/`);
        continue;
      }
      if (!file.endsWith(".md")) continue;
      // Normalize CRLF once so every downstream block/list regex is newline-safe;
      // strip a leading UTF-8 BOM and any leading blank lines so the `^---`
      // frontmatter anchor still matches a file saved with a BOM (common on
      // Windows) or a stray blank first line — otherwise the whole contribution
      // was silently skipped with no drop.
      const content = readFileSync(join(phaseDir, file), "utf-8")
        .replace(/\r\n/g, "\n").replace(/^﻿/, "").replace(/^\n+/, "");
      const fm = frontmatter(content);
      const target = frontmatterScalar(content, "target");
      // A .md in contributions/ with no parseable `target:` is a malformed
      // contribution — log it (a present-but-unknown target is already logged
      // below; a missing one was a silent bare continue).
      if (!target) { recordDrop(`contribution "${file}" has no parseable frontmatter target: — skipped (check for a BOM, a leading blank line, or a missing target: key)`); continue; }
      // The target is interpolated into a path under the harness dir, so it
      // must be a bare slug: no separators, no traversal. A contribution can
      // only ever reach <harness>/aidlc-common/stages/<phase>/<slug>.md or
      // <harness>/agents/<slug>.md.
      if (!/^[a-z0-9][a-z0-9-]*$/.test(target)) { recordDrop(`contribution "${file}" has an invalid target "${target}" (a stage or agent slug: lowercase letters, digits and dashes); skipped`); continue; }
      const plugin = frontmatterScalar(content, "plugin") ?? "";
      // `bundle:` was the pre-rename ownership key. It is dead, not aliased —
      // drop-log with the fix named so a stale plugin tree fails visibly
      // instead of composing under wrong or ambiguous ownership.
      if (/^bundle:\s*\S/m.test(fm)) {
        recordDrop(`contribution "${file}" uses the renamed bundle: key; write plugin: instead — skipped`);
        continue;
      }
      // `:` is the fragment-sentinel delimiter (<!-- plugin:<plugin>:anchor:order -->),
      // so a plugin containing `:` would break the peer-block scan's `[^:]+` and
      // silently misorder splices. Reject it up front.
      if (plugin.includes(":")) { recordDrop(`contribution "${file}" has an invalid plugin "${plugin}" (must not contain ':'); skipped`); continue; }
      if (plugin !== PLUGIN_NAME) {
        recordDrop(
          `contribution "${file}" declares ${plugin ? `plugin "${plugin}"` : "no plugin identity"}; owned plugin content must match the host manifest identity "${PLUGIN_NAME}"; skipped`,
        );
        continue;
      }
      // A contribution under contributions/agents/ targets a core persona
      // (<harness>/agents/<slug>.md) instead of a stage. Personas take prose
      // fragments only: their frontmatter is identity and tier, so the
      // structural adds.* surfaces have no meaning there and are ignored
      // with an advisory drop rather than merged into the wrong shape.
      const isAgentContribution = phase === "agents";
      const stageFile = isAgentContribution ? findAgentFile(target) : findStageFile(target);
      if (!stageFile) { recordDrop(`contribution "${file}" targets missing ${isAgentContribution ? "agent" : "stage"} "${target}"`); continue; }
      // Only a core persona takes contributions, checked against the same
      // roster as the validator. Without it, fail closed: an engine that
      // predates the roster also predates persona strip, refresh and doctor.
      if (isAgentContribution) {
        if (!coreAgentRoster) {
          recordDrop(`contribution "${file}" targets agent "${target}", but the installed engine ships no core agent roster (tools/data/plugin-authoring-context.json); upgrade the engine, then re-run compose; skipped`);
          continue;
        }
        if (!coreAgentRoster.has(target)) {
          recordDrop(`contribution "${file}" targets agent "${target}", which is not a core persona (it is not in the core agent roster); skipped`);
          continue;
        }
      }

      // structural: adds.produces / adds.sensors / adds.consumes
      const declaredAdds = fm.match(/^adds:\n([\s\S]*?)(?=^\S|$(?![\s\S]))/m)?.[1] ?? "";
      // Any adds: key on a persona is reported, adds: [] included, as the validator does.
      if (isAgentContribution && /^adds:/m.test(fm)) {
        recordDrop(`contribution to ${target}: agent contributions carry prose fragments only; adds.* has no meaning on a persona and was ignored`, "advisory");
      }
      const addsBlock = isAgentContribution ? "" : declaredAdds;
      // Drop-log a parse shortfall, mirroring the consumes parser: only 4-space
      // entries parse, so a mis-indented line would otherwise vanish with no log.
      const listOf = (f: string): string[] => {
        const declaredBlock = addsBlock.match(new RegExp(`^ {2}${f}:\\n((?:\\s+- .*\\n?)*)`, "m"))?.[1] ?? "";
        const parsed: string[] = [];
        for (const entry of declaredBlock.matchAll(/^ {4}- (.+?)\s*$/gm)) {
          const value = yamlScalarValue(entry[1]);
          if (value && /^[\w-]+$/.test(value)) parsed.push(value);
        }
        const declared = (declaredBlock.match(/^\s+- /gm) ?? []).length;
        if (declared > parsed.length) {
          recordDrop(`contribution to ${target}: parsed ${parsed.length} of ${declared} adds.${f} entries (check indentation - entries must be 4-space "    - kebab-name"); some dropped`);
        }
        return parsed;
      };
      const consumes = (() => {
        // Parse consumes per-entry, NOT by zipping two independent artifact/required
        // scans: a dash-less `required:`/`conditional_on:` continuation line must
        // bind to the artifact above it, or entry 2+ is dropped and required flips.
        // Each entry starts at `- artifact:` and owns every
        // following indented non-dash line until the next `- artifact:`.
        const block = addsBlock.match(/^ {2}consumes:\n((?: {4}-? .*\n?)*)/m)?.[1];
        if (!block) return [];
        const out: Array<{ artifact: string; required: boolean; conditional_on?: string }> = [];
        // Split on ANY-indent `- artifact:` (a YAML-legal 6-space list must still
        // yield one chunk per entry; a fixed 4-space anchor silently merged them).
        // Drop-log if entries outnumber chunks (a split that failed).
        for (const chunk of block.split(/^(?=\s*- artifact:)/m)) {
          const artifact = chunk.match(/-\s*artifact:\s*([\w-]+)/)?.[1];
          if (!artifact) continue;
          // `required` defaults to true ONLY when the key is genuinely absent;
          // an explicit `required: false` must survive.
          const reqRaw = chunk.match(/^\s*required:\s*(true|false)\b/m)?.[1];
          const conditional_on = chunk.match(/^\s*conditional_on:\s*(\w+)/m)?.[1];
          out.push({ artifact, required: reqRaw !== "false", ...(conditional_on ? { conditional_on } : {}) });
        }
        const declared = (block.match(/-\s*artifact:/g) ?? []).length;
        if (declared > out.length) {
          recordDrop(`contribution to ${target}: parsed ${out.length} of ${declared} consumes entries (check indentation); some dropped`);
        }
        return out;
      })();

      // Drop-log any adds.* key compose does not implement — no silent no-op.
      // Implemented merge surfaces: produces / sensors / consumes / scopes /
      // requires_stage / required_sections. A documented-but-deferred surface
      // is recorded as a drop so an author sees it had no effect, per the
      // no-silent-failures contract. (When a surface graduates, add it to
      // IMPLEMENTED_ADDS + a merge call below.)
      const IMPLEMENTED_ADDS = new Set(["produces", "sensors", "consumes", "scopes", "requires_stage", "required_sections"]);
      for (const km of addsBlock.matchAll(/^ {2}([a-z_]+):/gm)) {
        if (!IMPLEMENTED_ADDS.has(km[1])) {
          recordDrop(`contribution to ${target}: adds.${km[1]} is not yet an implemented merge surface (only produces/sensors/consumes/scopes/requires_stage/required_sections); ignored`, "advisory");
        }
      }

      // required_sections values are quoted strings ("Branch Coverage"), unlike
      // the kebab slugs in produces/sensors. Capture the whole value then strip
      // only a MATCHED pair of outer quotes — a `[^"]` class dropped any value
      // with an interior quote (`"Say "Hi" Section"`) silently.
      const requiredSections = (() => {
        const s = addsBlock.match(/^ {2}required_sections:\n((?: {4}- .*\n?)*)/m)?.[1];
        if (!s) return [];
        const out: string[] = [];
        for (const x of s.matchAll(/^ {4}- (.+?)\s*$/gm)) {
          const v = x[1].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1").trim();
          // An empty (or quote-only) value would merge a useless `- ""` into the
          // stage with no signal, so drop-log it instead.
          if (v === "") { recordDrop(`contribution to ${target}: empty required_sections value; dropped`); continue; }
          out.push(v);
        }
        return out;
      })();

      // Normalize CRLF up front so a merge never inserts LF lines into a CRLF
      // stage (mixed endings). Contribution content is already normalized above.
      let stageContent = readFileSync(stageFile, "utf-8").replace(/\r\n/g, "\n");
      const before = stageContent;
      const addedProduces: string[] = [], addedSensors: string[] = [], addedConsumes: ConsumeEntry[] = [], addedScopes: string[] = [], addedRequires: string[] = [], addedSections: string[] = [];
      const sectionsMeta: { created?: boolean } = {};
      // adds.scopes — set-union the target stage into this plugin's scopes.
      // Two guard rails, both drop-logged: the scope's identity file must
      // already be installed (a name with no scopes/*.md declaring it
      // resolves as an all-SKIP phantom with no diagnostic), and that file's
      // `plugin:` frontmatter must name THIS plugin exactly — welding a core
      // stage into a core or foreign-plugin scope changes selection semantics
      // the other owner never agreed to. Ownership comes from the installed
      // file's declared owner, NOT a name-prefix rule: a plugin named `a`
      // must not pass for plugin `a-b`'s scope `a-b-x` (dash prefixes overlap
      // across plugin names). A core scope declares no `plugin:` and never
      // merges. Resolution is by frontmatter `name:` (the runtime's scope
      // identity), not filename — core files carry the `aidlc-` stem prefix.
      const mergeableScopes = listOf("scopes").filter((s) => {
        const scopeFile = installedScopes.get(s);
        if (!scopeFile) {
          recordDrop(`contribution to ${target}: adds.scopes "${s}" has no installed scope file (no scopes/*.md declares name "${s}"); dropped`);
          return false;
        }
        const owner = frontmatterScalar(readFileSync(scopeFile, "utf-8"), "plugin");
        if (owner !== PLUGIN_NAME) {
          recordDrop(`contribution to ${target}: adds.scopes "${s}" is not owned by plugin "${PLUGIN_NAME}" (installed ${basename(scopeFile)} declares ${owner ? `plugin "${owner}"` : "no plugin: field (core-owned)"}; only this plugin's own scopes merge); dropped`);
          return false;
        }
        return true;
      });
      // adds.requires_stage — set-union ordering edges the guard accepts.
      const mergeableRequires = listOf("requires_stage").filter((dep) => {
        const refusal = requiresRefusal(target, stageFile, dep);
        if (refusal) recordDrop(`contribution to ${target}: adds.requires_stage "${dep}" ${refusal}; dropped`);
        return refusal === null;
      });
      const beforeProduces = stageContent;
      stageContent = mergeListField(stageContent, "produces", listOf("produces"), target, addedProduces);
      if (addedProduces.length > 0) {
        stageContent = withProducesKinds(target, beforeProduces, stageContent, addedProduces);
      }
      stageContent = mergeListField(stageContent, "sensors", listOf("sensors"), target, addedSensors);
      stageContent = mergeListField(stageContent, "scopes", mergeableScopes, target, addedScopes);
      stageContent = mergeConsumes(stageContent, consumes, target, addedConsumes);
      stageContent = mergeListField(stageContent, "requires_stage", mergeableRequires, target, addedRequires);
      // Only merge required_sections if the installed engine accepts the key —
      // otherwise skip + drop-log rather than break the install's next compile.
      if (requiredSections.length > 0 && !requiredSectionsSafe) {
        recordDrop(`contribution to ${target}: installed engine does not accept 'required_sections' (older dist); skipped its merge — re-copy your dist/<harness> shell to enable it`, "advisory");
      } else {
        stageContent = mergeRequiredSections(stageContent, requiredSections, target, addedSections, sectionsMeta);
      }
      recordContrib(target, "produces", addedProduces);
      recordContrib(target, "sensors", addedSensors);
      recordConsumes(target, addedConsumes);
      recordContrib(target, "scopes", addedScopes);
      recordContrib(target, "requires_stage", addedRequires);
      recordContrib(target, "required_sections", addedSections);
      if (sectionsMeta.created) {
        contribRecord(target).required_sections_created = true;
      }
      if (addedProduces.length || addedSensors.length || addedConsumes.length || addedScopes.length || addedRequires.length || addedSections.length) {
        contribManifestDirty = true;
      }

      // prose fragments — paired to their `## fragment: <anchor>` body block BY
      // ANCHOR LABEL, not array index. Positional pairing silently mismatched
      // prose to anchors when the body order differed from the frontmatter order
      // Multiple fragments may target the same anchor (test-pro has two at
      // after-step:9), so pair per-anchor FIFO: the i-th frontmatter entry for
      // anchor A takes the i-th body block labelled A. A frontmatter entry with no
      // matching body block (or vice versa) is dropped-with-log, not silently
      // cross-paired to some other anchor's prose.
      const body = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/)?.[1] ?? "";
      const fragMeta = [...(fm.match(/^fragments:\n([\s\S]*?)(?=^\S|$(?![\s\S]))/m)?.[1] ?? "")
        .matchAll(/-\s*anchor:\s*(\S+)\s*\n\s*order:\s*(\d+)/g)].map((m) => ({ anchor: m[1], order: Number(m[2]) }));
      // Split the body into `## fragment: <anchor>` blocks with a FENCE-AWARE line
      // scanner, not a global regex: a `## fragment:` line INSIDE a ``` code fence
      // (exactly how an author documents the fragment format) must NOT be treated
      // as a delimiter — the regex form truncated the block there and spawned
      // phantom blocks, silently dropping trailing real prose.
      const blocksByAnchor = new Map<string, string[]>();
      {
        let curAnchor: string | null = null; let curLines: string[] = [];
        let inFence = false; let fenceChar = ""; let fenceLen = 0;
        const flush = () => { if (curAnchor !== null) (blocksByAnchor.get(curAnchor) ?? blocksByAnchor.set(curAnchor, []).get(curAnchor)!).push(curLines.join("\n").trim()); };
        for (const line of body.split("\n")) {
          // CommonMark fence rules: a closing fence is the SAME char, length >=
          // the opener, and carries no info string. Tracking only the char (not
          // the length) let an inner ``` close an outer ```` — so documenting the
          // fragment format with a nested fence corrupted the block.
          const fence = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
          if (fence) {
            const ch = fence[2][0]; const len = fence[2].length; const info = fence[3].trim();
            if (!inFence) { inFence = true; fenceChar = ch; fenceLen = len; }
            else if (ch === fenceChar && len >= fenceLen && info === "") { inFence = false; fenceChar = ""; fenceLen = 0; }
          }
          const hdr = !inFence && line.match(/^## fragment:\s*(\S+)\s*$/);
          if (hdr) { flush(); curAnchor = hdr[1]; curLines = []; continue; }
          if (curAnchor !== null) curLines.push(line);
        }
        flush();
      }
      const frags: Fragment[] = [];
      for (const meta of fragMeta) {
        const queue = blocksByAnchor.get(meta.anchor);
        const prose = projectPluginTokens(queue && queue.length > 0 ? queue.shift()! : "", HARNESS_LEAF);
        if (!prose) { recordDrop(`contribution to ${target}: fragment anchor "${meta.anchor}" order ${meta.order} has no matching "## fragment: ${meta.anchor}" prose block; dropped`); continue; }
        frags.push({ ...meta, plugin, prose });
      }
      // Leftover body blocks with no matching frontmatter entry are dropped-with-
      // log. An empty leftover (blank prose) is ignored, not logged.
      for (const [anchor, remaining] of blocksByAnchor) {
        for (const leftover of remaining) {
          if (leftover) recordDrop(`contribution to ${target}: "## fragment: ${anchor}" prose block has no matching frontmatter fragments entry; dropped`);
        }
      }

      // Splice each fragment at its ordered (order, plugin) slot. A same
      // (target, plugin, anchor, order) collision — whether within this file OR
      // from an earlier contribution file this run — drops-with-log rather than
      // silently overwriting (the hash-upgrade path would otherwise let a second
      // file replace the first, winner decided by readdir order). Aligned with
      // the "collision is an error" doc claim.
      const ordered = [...frags].sort((a, b) => a.order - b.order || a.plugin.localeCompare(b.plugin));
      const spliced: Fragment[] = [];
      for (const f of ordered) {
        const key = `${target}:${f.plugin}:${f.anchor}:${f.order}`;
        if (seenFragKeys.has(key)) { recordDrop(`contribution to ${target}: duplicate fragment ${f.plugin}:${f.anchor}:${f.order} (same plugin/anchor/order, possibly across files); dropped`); continue; }
        seenFragKeys.add(key);
        stageContent = spliceFragment(stageContent, f, target);
        const fragment = { anchor: f.anchor, order: f.order, hash: hashProse(f.prose) };
        const open = `<!-- plugin:${f.plugin}:${fragment.anchor}:${fragment.order}:${fragment.hash} -->`;
        const close = `<!-- /plugin:${f.plugin}:${fragment.anchor}:${fragment.order}:${fragment.hash} -->`;
        const openIdx = stageContent.indexOf(open);
        if (openIdx !== -1 && stageContent.indexOf(close, openIdx + open.length) !== -1) {
          recordFragment(target, fragment);
          spliced.push(f);
        }
      }

      if (stageContent !== before) {
        writeComposeFile(stageFile, stageContent);
        changed = true;
      }
      // The persona's native twins take the fragments that landed in it, in the same order.
      if (isAgentContribution) {
        for (const twin of personaTwinFiles(target)) {
          const label = `${target} (${relative(PROJECT_DIR, twin.path).replace(/\\/g, "/")})`;
          const current = readFileSync(twin.path, "utf-8").replace(/\r\n/g, "\n");
          const spliceAll = (text: string): string =>
            spliced.reduce((acc, f) => spliceFragment(acc, f, label, twin.toml ? tomlBasicText : undefined), text);
          const next = twin.toml ? editTomlInstructions(current, spliceAll) : spliceAll(current);
          if (next === null) {
            recordDrop(`contribution to ${label}: the file has no developer_instructions string, so its fragments were not added there`);
            continue;
          }
          if (next !== current) {
            writeComposeFile(twin.path, next);
            changed = true;
          }
        }
      }
    }
  }

  // Fragments this plugin recorded earlier but did not ship this run (moved to
  // another anchor, renumbered, or dropped) leave the stage and the record, so
  // a moved fragment appears once and doctor's composed-surface check agrees.
  // Gated like the merge itself: a readable sidecar and an enabled plugin.
  if (!contribManifestLoadError && pluginEnabledBySelection()) {
    for (const [target, rec] of Object.entries(contribManifest)) {
      if (!Array.isArray(rec.fragments) || rec.fragments.length === 0) continue;
      const stale = rec.fragments.filter((f) =>
        f !== null && typeof f === "object" && typeof f.anchor === "string" &&
        Number.isSafeInteger(f.order) && typeof f.hash === "string" &&
        !seenFragKeys.has(`${target}:${PLUGIN_NAME}:${f.anchor}:${f.order}`));
      if (stale.length === 0) continue;
      // The sidecar is project data: a key that is not a plain stage or agent
      // slug is not resolved to a path.
      const plainSlug = /^[a-z0-9][a-z0-9-]*$/.test(target);
      const stageFile = plainSlug ? findStageFile(target) : null;
      const personaFile = plainSlug && !stageFile ? findAgentFile(target) : null;
      if (personaFile) {
        // A persona and its native twins lose exactly the block compose added,
        // so each reads as a first compose of this version writes it.
        const files = [{ path: personaFile, toml: false }, ...personaTwinFiles(target)];
        for (const file of files) {
          const current = readFileSync(file.path, "utf-8").replace(/\r\n/g, "\n");
          const cutStale = (text: string): string => {
            let content = text;
            for (const f of stale) {
              const open = `<!-- plugin:${PLUGIN_NAME}:${f.anchor}:${f.order}:${f.hash} -->`;
              const close = `<!-- /plugin:${PLUGIN_NAME}:${f.anchor}:${f.order}:${f.hash} -->`;
              const start = content.indexOf(open);
              const end = start === -1 ? -1 : content.indexOf(close, start + open.length);
              if (start !== -1 && end !== -1) content = cutFragmentBlock(content, start, end + close.length);
            }
            return content;
          };
          const next = file.toml ? editTomlInstructions(current, cutStale) ?? current : cutStale(current);
          if (next !== current) {
            writeComposeFile(file.path, next);
            changed = true;
          }
        }
      }
      if (stageFile) {
        let content = readFileSync(stageFile, "utf-8").replace(/\r\n/g, "\n");
        const before = content;
        for (const f of stale) {
          const open = `<!-- plugin:${PLUGIN_NAME}:${f.anchor}:${f.order}:${f.hash} -->`;
          const close = `<!-- /plugin:${PLUGIN_NAME}:${f.anchor}:${f.order}:${f.hash} -->`;
          const start = content.indexOf(open);
          const end = start === -1 ? -1 : content.indexOf(close, start + open.length);
          if (start === -1 || end === -1) continue;
          // Close the seam the block leaves: one blank line, as before the splice.
          const head = content.slice(0, start).replace(/\n*$/, "\n");
          const tail = content.slice(end + close.length).replace(/^\n*/, "");
          content = tail ? `${head}\n${tail}` : head;
        }
        if (content !== before) {
          writeComposeFile(stageFile, content);
          changed = true;
        }
      }
      rec.fragments = rec.fragments.filter((f) => !stale.includes(f));
      if (rec.fragments.length === 0) delete rec.fragments;
      if (Object.keys(rec).length === 0) delete contribManifest[target];
      contribManifestDirty = true;
    }
  }

  // Persist structural and fragment provenance when this run changes it.
  // A prose-only plugin therefore leaves a sidecar that doctor can verify after
  // a fresh engine distribution overwrites the composed stage source.
  if (contribManifestDirty) {
    try {
      mkdirSync(join(HARNESS_DIR, "tools", "data"), { recursive: true });
      // An empty sidecar is refused on the next load, so the last retired
      // record takes the file with it.
      if (Object.keys(contribManifest).length === 0) removeComposeFile(contribManifestPath);
      else writeComposeFile(contribManifestPath, `${JSON.stringify(contribManifest, null, 2)}\n`);
    } catch (e) {
      recordDrop(`could not write the contribution sidecar ${relative(PROJECT_DIR, contribManifestPath)}: ${e instanceof Error ? e.message : String(e)} - doctor cannot verify the composed surface and disabling this plugin will not strip its merged contributions`);
      rollbackComposeWrites();
    }
  }

  // 3. Recompile when something changed OR when a prior compile did not land —
  //    a transient failure (disk full, killed mid-session-start) must self-heal
  //    next session. Under the no-clobber + sentinel + compare-before-write gates
  //    `changed` stays false on reruns, so gating on `changed` alone would make a
  //    failed compile permanent. Detect it by checking the
  //    compiled graph actually contains this plugin's stage slugs.
  const pluginStages: Array<{ slug: string; phase: string }> = [];
  for (const phase of PHASES) {
    const dir = join(PLUGIN_ROOT, "stages", phase);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (f.endsWith(".md")) pluginStages.push({ slug: f.slice(0, -3), phase });
  }
  // A compose-dropped stage never landed on disk, so it can never reach the
  // graph - expecting it there would force a futile recompile every session.
  const pluginSlugs = pluginStages.map((s) => s.slug).filter((s) => !composeDroppedStageSlugs.has(s));
  const graphPath = join(HARNESS_DIR, "tools", "data", "stage-graph.json");
  const readGraph = (): Array<{ slug?: string; plugin?: string; phase?: string; enabled?: boolean }> | null => {
    try {
      return JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{ slug?: string; plugin?: string; phase?: string; enabled?: boolean }>;
    } catch { return null; }
  };
  const graphMissingPluginStage = (() => {
    if (!pluginEnabledBySelection()) return false;
    if (pluginSlugs.length === 0) return false;
    const graph = readGraph();
    if (graph === null) return true; // unreadable/absent graph — compile
    const present = new Set(
      graph
        .filter((s) => s.enabled !== false)
        .map((s) => s.slug),
    );
    return pluginSlugs.some((s) => !present.has(s));
  })();
  const skillsDirExists = existsSync(SKILLS_DIR);
  const missingPluginStageRunner = (() => {
    if (!skillsDirExists || pluginSlugs.length === 0 || graphMissingPluginStage) return false;
    const graph = readGraph();
    if (graph === null) return false;
    const pluginSlugSet = new Set(pluginSlugs);
    return graph.some((s) =>
      typeof s.slug === "string" &&
      pluginSlugSet.has(s.slug) &&
      typeof s.plugin === "string" &&
      s.plugin.length > 0 &&
      s.enabled !== false &&
      s.phase !== "initialization" &&
      !existsSync(join(SKILLS_DIR, s.slug, "SKILL.md"))
    );
  })();
  // A contributions-only plugin has no stage slug to detect a missing compile, so
  // the graph-slug check can't see its failed recompile. A persisted retry marker
  // covers that case: written on compile failure, deleted on success, and any
  // presence forces a retry next run — so a transient failure self-heals for
  // stage-carrying AND contributions-only plugins alike. The marker is
  // PROJECT-side (never in PLUGIN_ROOT, which may be read-only / under dist/), and
  // keyed by the plugin's identity (PLUGIN_KEY, computed up front) so two plugins
  // on one harness never share a marker.
  const retryMarker = join(PROJECT_DIR, "aidlc", `.plugin-compose-retry-${PLUGIN_KEY}`);
  const retryPending = existsSync(retryMarker);
  let recompiled = false;
  if (changed || graphMissingPluginStage || retryPending) {
    const [command, ...args] = installedToolCommand("graph", ["compile"]);
    const r = spawnSync(command, args, {
      cwd: PROJECT_DIR,
      encoding: "utf-8",
      env: installedToolEnv(),
    });
    if (r.status !== 0) {
      recordDrop(`aidlc-graph compile failed: ${(r.stderr || "").slice(0, 400)}`);
      rollbackComposeWrites();
      if (pluginKeySafe) {
        try { mkdirSync(join(PROJECT_DIR, "aidlc"), { recursive: true }); writeFileSync(retryMarker, new Date().toISOString() + "\n"); } catch { /* best-effort */ }
      }
    } else {
      commitComposeWrites();
      recompiled = true;
      if (retryPending) {
        try { rmSync(retryMarker, { force: true }); } catch { /* best-effort */ }
      }
      refreshSkillGeneratedRegion("stage-table", STAGE_TABLE_END);
      refreshSkillGeneratedRegion("scope-table", SCOPE_TABLE_END);
    }
  }

  const pluginShipsScopes = existsSync(join(PLUGIN_ROOT, "scopes"));
  if (recompiled || missingPluginStageRunner) {
    if (!skillsDirExists) {
      recordDrop(`runner regeneration skipped: ${relative(PROJECT_DIR, SKILLS_DIR).replaceAll("\\", "/")} not present in this install`, "advisory");
    } else {
      const runnerEnv = installedToolEnv();
      const runRunnerGen = (args: string[], label: string): boolean => {
        const [command, ...commandArgs] = installedToolCommand("runner", args);
        const r = spawnSync(command, commandArgs, {
          cwd: PROJECT_DIR,
          encoding: "utf-8",
          env: runnerEnv,
        });
        if (r.status !== 0) {
          recordDrop(`aidlc-runner-gen ${label} failed: ${(r.stderr || r.stdout || "").slice(0, 400)}`);
          return false;
        }
        return true;
      };
      runRunnerGen(["write"], "write");
      if (pluginShipsScopes) runRunnerGen(["scopes"], "scopes");
    }
  }
  commitComposeWrites();
} catch (e) {
  rollbackComposeWrites();
  recordDrop(`compose threw: ${e instanceof Error ? e.message : String(e)}`);
  // Non-fatal: never break the user's session over a compose failure.
}
} finally {
  await flushInstalledToolPayloadDrops();
  composeOwnsWorkspaceLock = false;
  lockLib.releaseAuditLock(PROJECT_DIR);
}

// Flush any recorded drops to the installed hooks-health dir (--doctor surfaces
// them). Best-effort — flushDrops swallows its own errors.
await flushDrops();
}

if (import.meta.main) await compose();
