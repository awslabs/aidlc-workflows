#!/usr/bin/env bun
// Offline validator for an authored AIDLC plugin repository.
//
// This tool deliberately resolves everything from <plugin-root> plus assets
// bundled with the running tool (bundledPluginData). It does not require an AIDLC project,
// framework checkout, network access, or installed harness.

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import {
  basename,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  CHANGE_CONTROL_HEADING,
  frontmatterBlock,
  GUARD_POLICY_HEADING,
  listField,
  parseStageFrontmatter,
  scalarField,
  structuredField,
  visibleMarkdownLines,
} from "./aidlc-lib.ts";
import { SETTING_FIELDS } from "./aidlc-learnings.ts";
import {
  type StageFrontmatter,
  type ValidationContext,
  validateStageFrontmatter,
} from "./aidlc-stage-schema.ts";
import { differentArtifactFilename, isMarkerArtifact, TEMPLATE_FILE_NAME } from "./aidlc-artifact-vocabulary.ts";
import { resolveHarnessPath } from "./aidlc-runtime-paths.ts";
import { parseH2Headings } from "./aidlc-sensor-required-sections.ts";
import {
  filterPluginMetricTags,
  MAX_PLUGIN_METRIC_TAGS,
  parsePluginMetricsOutput,
  PLUGIN_METRICS_CONTRACT_VERSION,
  PLUGIN_METRICS_MAX_BUFFER,
  PLUGIN_METRICS_TIMEOUT_MS,
  type PluginMetricsInput,
} from "./aidlc-plugin-metrics.ts";
import { pluginScriptLaunch } from "./aidlc-plugin-script.ts";
import { spawnSync } from "node:child_process";
import { CORE_COMMAND_WORDS, PLUGIN_COMMAND_NAME_RE, PLUGIN_COMMAND_SCRIPT_RE } from "./aidlc-command.ts";

export type PluginValidationRule =
  | "plugin-root"
  | "manifest-missing"
  | "manifest-json"
  | "manifest-shape"
  | "manifest-name"
  | "manifest-marketplace"
  | "manifest-commands"
  | "manifest-advertise-metrics"
  | "plugin-metrics-script"
  | "content-symlink"
  | "stage-frontmatter"
  | "stage-schema"
  | "stage-filename"
  | "stage-owner"
  | "scope-frontmatter"
  | "scope-filename"
  | "scope-name"
  | "scope-owner"
  | "scope-depth"
  | "scope-keywords"
  | "scope-include"
  | "agent-frontmatter"
  | "agent-filename"
  | "agent-name"
  | "agent-owner"
  | "base-reference"
  | "base-root"
  | "duplicate-artifact-producer"
  | "artifact-namespace"
  | "contribution-target"
  | "contribution-adds"
  | "contribution-path"
  | "stage-body"
  | "tools-payload"
  | "compose-template-missing"
  | "compose-hook-stale"
  | "compose-hook-absent"
  | "build-output"
  | "build-emission"
  | "test-install"
  | "test-compose"
  | "test-compose-drop"
  | "test-graph"
  | "test-idempotency"
  | "test-live-mutation"
  | "create-target"
  | "create-write"
  | "memory-level"
  | "memory-lock"
  | "memory-setting"
  | "memory-file"
  | "memory-template";

export interface PluginValidationFinding {
  file: string;
  rule: PluginValidationRule;
  message: string;
  fix: string;
}

export type ComposeHookStatus = "match" | "stale" | "absent" | "unavailable";

export interface PluginComposeHookResult {
  status: ComposeHookStatus;
  pluginPath: string;
  referencePath: string;
}

export interface PluginValidationResult {
  valid: boolean;
  errors: PluginValidationFinding[];
  warnings: PluginValidationFinding[];
  composeHook: PluginComposeHookResult;
}

export interface PluginValidationOptions {
  stageContext?: ValidationContext;
  composeTemplatePath?: string;
  coreStageSlugs?: Iterable<string>;
  coreAgentSlugs?: Iterable<string>;
  // The author's own checkout of the base plugin (--with): its agents count.
  baseRoot?: string;
}

type MutableFindings = {
  errors: PluginValidationFinding[];
  warnings: PluginValidationFinding[];
};

type ManifestResult = {
  pluginName: string;
  // undefined when the manifest cannot say (its own finding already does).
  base?: PluginDependency | null;
};

const MANIFEST_REL = join(".aidlc-plugin", "plugin.json");
const COMPOSE_REL = join("hooks", "compose.ts");
const VALID_DEPTHS = new Set(["Minimal", "Standard", "Comprehensive"]);
const SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]*$/;
const CONTRIBUTION_KEYS = new Set([
  "stages",
  "overlays",
  "agents",
  "scopes",
  "memory",
  "sensors",
  "knowledge",
  "tools",
]);
const CANONICAL_CONTRIBUTION_PATHS: Record<string, string> = {
  stages: "stages/",
  overlays: "contributions/",
  agents: "agents/",
  scopes: "scopes/",
  sensors: "sensors/",
  knowledge: "knowledge/",
  tools: "tools/",
  memory: "memory/",
};
const PLUGIN_SYMLINK_SCAN_DIRS = [
  ".aidlc-plugin",
  "stages",
  "sensors",
  "tools",
  "contributions",
  "scopes",
  "agents",
  "knowledge",
  "memory",
  "hooks",
] as const;

type PluginAuthoringContext = {
  agents: string[];
  stages: string[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function posixRelative(root: string, file: string): string {
  const rel = relative(root, file).split(sep).join("/");
  return rel || ".";
}

function findingSort(
  left: PluginValidationFinding,
  right: PluginValidationFinding,
): number {
  return (
    left.file.localeCompare(right.file) ||
    left.rule.localeCompare(right.rule) ||
    left.message.localeCompare(right.message)
  );
}

function addError(
  findings: MutableFindings,
  file: string,
  rule: PluginValidationRule,
  message: string,
  fix: string,
): void {
  findings.errors.push({ file, rule, message, fix });
}

function addWarning(
  findings: MutableFindings,
  file: string,
  rule: PluginValidationRule,
  message: string,
  fix: string,
): void {
  findings.warnings.push({ file, rule, message, fix });
}

type ContributionPathIssue = {
  key: string;
  message: string;
  fix: string;
};

function contributionPathIssues(
  contributes: Record<string, unknown>,
): ContributionPathIssue[] {
  const issues: ContributionPathIssue[] = [];
  for (const [key, value] of Object.entries(contributes)) {
    if (!CONTRIBUTION_KEYS.has(key)) {
      issues.push({
        key,
        message: `unknown aidlc.contributes key "${key}"`,
        fix: `Use one of: ${[...CONTRIBUTION_KEYS].sort().join(", ")}.`,
      });
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      issues.push({
        key,
        message: `aidlc.contributes.${key} must be a non-empty relative path`,
        fix: `Point "${key}" at the corresponding canonical plugin subtree.`,
      });
      continue;
    }
    const canonical = CANONICAL_CONTRIBUTION_PATHS[key];
    if (canonical && value !== canonical) {
      issues.push({
        key,
        message:
          `aidlc.contributes.${key} must be "${canonical}" until configurable contribution paths are supported`,
        fix: `Move the content to "${canonical}" and set aidlc.contributes.${key} to that exact path.`,
      });
    }
  }
  return issues;
}

export function assertSupportedPluginContributionPaths(
  manifest: Record<string, unknown>,
  manifestFile = MANIFEST_REL.split(sep).join("/"),
): void {
  if (!isPlainRecord(manifest.aidlc)) {
    throw new Error(`${manifestFile}: manifest aidlc must be an object`);
  }
  if (!isPlainRecord(manifest.aidlc.contributes)) {
    throw new Error(
      `${manifestFile}: manifest aidlc.contributes must be an object`,
    );
  }
  const issues = contributionPathIssues(manifest.aidlc.contributes);
  if (issues.length === 0) return;
  throw new Error(
    `${manifestFile}: ${issues.map((issue) => issue.message).join("; ")}`,
  );
}

// A host keeps what it installs under the catalogue's and the plugin's names
// (Codex: plugins/cache/<marketplace>/<plugin>/), so each is one path segment.
export function hostIdSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

// The one rule for the catalogue a plugin someone else builds is listed in:
// any name its author chooses outside AI-DLC's own aidlc namespace (a second
// "aidlc-plugins" catalogue replaces ours in Claude Code). Validate reports it
// and the emitter refuses it before writing anything.
export function pluginMarketplaceIssue(
  aidlc: unknown,
): { message: string; fix: string } | null {
  if (!isPlainRecord(aidlc) || aidlc.marketplace === undefined) return null;
  const name = aidlc.marketplace;
  if (typeof name !== "string" || !hostIdSegment(name)) {
    return {
      message: `marketplace name ${JSON.stringify(name)} must be one name a host can keep as a folder: letters, digits, ".", "_" or "-", starting with a letter or digit`,
      fix: 'Set "aidlc": {"marketplace": "<name>"}, such as "acme-aidlc-plugins", or leave it out to use the plugin\'s own name.',
    };
  }
  // Claude Code tells catalogues apart only up to letter case.
  const folded = name.toLowerCase();
  if (folded === "aidlc" || folded.startsWith("aidlc-")) {
    return {
      message: `marketplace name "${name}" is AI-DLC's own: "aidlc" and names starting "aidlc-" are kept for the plugins AI-DLC ships`,
      fix: 'Name the marketplace for your organisation or team, such as "acme-aidlc-plugins".',
    };
  }
  return null;
}

export type PluginDependency = { name: string; range: string | null };

// Why a dependencies list cannot be read, or the second base it names.
export type PluginBaseProblem =
  | { kind: "shape" }
  | { kind: "entry"; reason: string }
  | { kind: "bases"; names: string[] };

// npm's range grammar, checked here because Bun.semver.satisfies, which plugin
// sync uses, accepts any string: "garbage" satisfies every version.
// A command a plugin names in its manifest: `aidlc <name>` runs `script`, one
// file in the plugin's own tools/, and `aidlc --help` shows `description`.
export type PluginCommandEntry = { script: string; description: string };
export type PluginCommandIssue = { name?: string; message: string; fix: string };

const PLUGIN_COMMAND_KEYS = new Set(["script", "description"]);
const COMMANDS_SHAPE_FIX =
  'Use "commands": {"<name>": {"script": "tools/<file>.ts", "description": "<one line>"}}.';

/**
 * The one reading of a manifest's `aidlc.commands`: validate and build report
 * its issues, and the sync records the well-formed entries, a name AI-DLC's own
 * commands have included (the command table skips it). Checks that need the
 * plugin's files (the script exists, tools/ is contributed) are validate's.
 */
export function readPluginCommands(
  aidlc: unknown,
): { commands: Record<string, PluginCommandEntry>; issues: PluginCommandIssue[] } {
  const commands: Record<string, PluginCommandEntry> = {};
  const issues: PluginCommandIssue[] = [];
  if (!isPlainRecord(aidlc) || aidlc.commands === undefined) return { commands, issues };
  if (!isPlainRecord(aidlc.commands)) {
    issues.push({ message: "aidlc.commands must be an object keyed by command name", fix: COMMANDS_SHAPE_FIX });
    return { commands, issues };
  }
  const entries = Object.entries(aidlc.commands).sort(([left], [right]) => left.localeCompare(right));
  for (const [name, value] of entries) {
    if (!PLUGIN_COMMAND_NAME_RE.test(name)) {
      issues.push({
        name,
        message: `command name "${name}" must be lowercase letters, digits and "-", start with a letter, and be at most 40 characters`,
        fix: 'Rename it, for example "my-plugin-report".',
      });
      continue;
    }
    if (!isPlainRecord(value)) {
      issues.push({ name, message: `command "${name}" must be an object with script and description`, fix: COMMANDS_SHAPE_FIX });
      continue;
    }
    const unknown = Object.keys(value).filter((key) => !PLUGIN_COMMAND_KEYS.has(key)).sort();
    if (unknown.length > 0) {
      issues.push({
        name,
        message: `command "${name}" has unknown key${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}`,
        fix: "A command takes only script and description.",
      });
      continue;
    }
    if (typeof value.script !== "string" || !PLUGIN_COMMAND_SCRIPT_RE.test(value.script)) {
      issues.push({
        name,
        message: `command "${name}" script must be one .ts file directly in tools/, such as "tools/${name}.ts"`,
        fix: `Put the script in tools/ and set "script": "tools/<file>.ts".`,
      });
      continue;
    }
    const description = typeof value.description === "string" ? value.description.trim() : "";
    if (description === "" || /[\r\n]/.test(description) || description.length > 120) {
      issues.push({
        name,
        message: `command "${name}" needs a description: one line of at most 120 characters, shown in aidlc --help`,
        fix: `Set "description" to what 'aidlc ${name}' does, in a few words.`,
      });
      continue;
    }
    commands[name] = { script: value.script, description };
    // Kept, so a name a later AI-DLC takes is skipped where a person sees it
    // (pluginCommandTable, the sync's line); the author hears it here.
    if (CORE_COMMAND_WORDS.has(name)) {
      issues.push({
        name,
        message: `command name "${name}" is AI-DLC's own command`,
        fix: `Pick another name: AI-DLC's own 'aidlc ${name}' keeps this one.`,
      });
    }
  }
  return { commands, issues };
}

/** Build refuses what validate reports, before anything is written. */
export function assertPluginCommands(
  manifest: Record<string, unknown>,
  manifestFile = MANIFEST_REL.split(sep).join("/"),
): void {
  const { issues } = readPluginCommands(manifest.aidlc);
  if (issues.length > 0) {
    throw new Error(`${manifestFile}: ${issues.map((issue) => issue.message).join("; ")}`);
  }
}

const RANGE_VERSION =
  String.raw`(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
const RANGE_PLAIN = new RegExp(`^${RANGE_VERSION}$`);
const RANGE_COMPARATOR = new RegExp(`^(?:\\^|~|>=|<=|>|<|=)?${RANGE_VERSION}$`);

function validDependencyRange(range: string): boolean {
  return range.split("||").every((set) => {
    const tokens = set.trim().split(/\s+/);
    if (tokens.length === 3 && tokens[1] === "-") {
      return RANGE_PLAIN.test(tokens[0]) && RANGE_PLAIN.test(tokens[2]);
    }
    return tokens[0] !== "" && tokens.every((token) => RANGE_COMPARATOR.test(token));
  });
}

// What a plugin builds on: core and at most one base plugin, which builds on
// core alone, plus any version ranges on `core`, each an engine compatibility
// requirement. The one owner of those rules: validate reports what this
// returns, and plugin sync holds a plugin on it.
export function readPluginBase(
  entries: unknown,
  self?: string,
): { base: PluginDependency | null; coreRanges: string[] } | { problem: PluginBaseProblem } {
  if (entries === undefined) return { base: null, coreRanges: [] };
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    return { problem: { kind: "shape" } };
  }
  const bases: PluginDependency[] = [];
  const coreRanges: string[] = [];
  for (const entry of entries as string[]) {
    const text = entry.trim();
    const at = text.indexOf("@");
    const name = at < 0 ? text : text.slice(0, at);
    const range = at < 0 ? null : text.slice(at + 1).trim();
    if (name !== "core" && (!PLUGIN_NAME_RE.test(name) || name === "aidlc" || name.startsWith("aidlc-"))) {
      return { problem: { kind: "entry", reason: `"${entry}" does not name a plugin: use "core", "<plugin>", or "<plugin>@<range>"` } };
    }
    if (range !== null && !validDependencyRange(range)) {
      return { problem: { kind: "entry", reason: `"${entry}" has a version range npm cannot read, such as "^1.2.0" or ">=1.2.0 <2.0.0"` } };
    }
    if (name === self) return { problem: { kind: "entry", reason: `"${entry}" names this plugin itself` } };
    if (name !== "core") bases.push({ name, range });
    else if (range !== null) coreRanges.push(range);
  }
  if (bases.length > 1) return { problem: { kind: "bases", names: bases.map((base) => base.name) } };
  return { base: bases[0] ?? null, coreRanges };
}

export function validatePluginName(
  declaredName: string,
  rootName = declaredName,
  file = MANIFEST_REL.split(sep).join("/"),
): PluginValidationFinding[] {
  const findings: PluginValidationFinding[] = [];
  if (!PLUGIN_NAME_RE.test(declaredName)) {
    findings.push({
      file,
      rule: "manifest-name",
      message: `manifest name "${declaredName}" must be lowercase kebab-case`,
      fix: "Use a name matching /^[a-z][a-z0-9-]*$/.",
    });
  }
  if (
    declaredName === "core" ||
    declaredName === "aidlc" ||
    declaredName.startsWith("aidlc-")
  ) {
    findings.push({
      file,
      rule: "manifest-name",
      message: `manifest name "${declaredName}" is reserved`,
      fix: 'Choose a name other than "core", "aidlc", or the "aidlc-" namespace.',
    });
  }
  if (declaredName !== rootName) {
    findings.push({
      file,
      rule: "manifest-name",
      message: `manifest name "${declaredName}" does not equal plugin root directory "${rootName}"`,
      fix: `Rename the directory to "${declaredName}" or set "name" to "${rootName}".`,
    });
  }
  return findings;
}

export interface PluginFileScan {
  files: string[];
  symlinks: string[];
}

export function scanPluginFiles(dir: string): PluginFileScan {
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(dir);
  } catch {
    return { files: [], symlinks: [] };
  }
  if (rootStat.isSymbolicLink()) {
    return { files: [], symlinks: [dir] };
  }
  if (!rootStat.isDirectory()) {
    return { files: rootStat.isFile() ? [dir] : [], symlinks: [] };
  }

  const files: string[] = [];
  const symlinks: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) symlinks.push(path);
    else if (entry.isDirectory()) {
      const nested = scanPluginFiles(path);
      files.push(...nested.files);
      symlinks.push(...nested.symlinks);
    } else if (entry.isFile()) files.push(path);
  }
  return { files, symlinks };
}

export function pluginContentSymlinks(pluginRoot: string): string[] {
  const root = resolve(pluginRoot);
  return PLUGIN_SYMLINK_SCAN_DIRS.flatMap((dir) =>
    scanPluginFiles(join(root, dir)).symlinks
  ).sort((left, right) => left.localeCompare(right));
}

export function assertPluginContentHasNoSymlinks(
  pluginRoot: string,
): void {
  const root = resolve(pluginRoot);
  const symlinks = pluginContentSymlinks(root);
  if (symlinks.length === 0) return;
  const linked = posixRelative(root, symlinks[0]);
  throw new Error(
    `${linked}: plugin content symlinks are unsupported; replace the link with a regular file or directory`,
  );
}

export function walkPluginFiles(dir: string): string[] {
  const scan = scanPluginFiles(dir);
  if (scan.symlinks.length > 0) {
    throw new Error(
      `${scan.symlinks[0]}: plugin content symlinks are unsupported; replace the link with a regular file or directory`,
    );
  }
  return scan.files;
}

function validatePluginContentSymlinks(
  root: string,
  findings: MutableFindings,
): void {
  for (const linked of pluginContentSymlinks(root)) {
    addError(
      findings,
      posixRelative(root, linked),
      "content-symlink",
      "plugin content symlinks are unsupported",
      "Replace the link with a regular file or directory inside the plugin root.",
    );
  }
}

// Where the plugin authoring tools read their bundled data: the running
// harness tree's tools/data, which resolveHarnessPath finds beside the tool in
// a Bun install and in the runtime a compiled aidlc ships beside itself, else
// the repository checkout's own copy.
export function bundledPluginData(segments: string[], checkoutCopy?: string): string {
  const candidates = [resolveHarnessPath(["tools", "data", ...segments])];
  if (checkoutCopy) candidates.push(checkoutCopy);
  return candidates.find(existsSync) ?? candidates[0];
}

export function bundledPluginComposeTemplatePath(): string {
  return bundledPluginData(
    ["plugin-hooks-template", "compose.ts"],
    join(import.meta.dir, "..", "..", "scripts", "plugin-hooks-template", "compose.ts"),
  );
}

function pluginAuthoringContext(): PluginAuthoringContext {
  const bundled = bundledPluginData(["plugin-authoring-context.json"]);
  try {
    const parsed = JSON.parse(readFileSync(bundled, "utf-8")) as unknown;
    if (
      isPlainRecord(parsed) &&
      Array.isArray(parsed.agents) &&
      parsed.agents.every((value) => typeof value === "string") &&
      Array.isArray(parsed.stages) &&
      parsed.stages.every((value) => typeof value === "string")
    ) {
      return {
        agents: [...parsed.agents],
        stages: [...parsed.stages],
      };
    }
  } catch {
    // Source-tree fallback below.
  }
  return {
    agents: walkPluginFiles(join(import.meta.dir, "..", "agents"))
      .filter((file) => file.endsWith("-agent.md"))
      .map((file) => basename(file, ".md"))
      .sort(),
    stages: walkPluginFiles(
      join(import.meta.dir, "..", "aidlc-common", "stages"),
    )
      .filter((file) => file.endsWith(".md"))
      .map((file) => basename(file, ".md"))
      .sort(),
  };
}

function ownAgents(root: string): string[] {
  return scanPluginFiles(join(root, "agents")).files
    .filter((file) => file.endsWith("-agent.md"))
    .map((file) => basename(file, ".md"));
}

// A stage file's stem is its slug (the stage-filename rule).
export function pluginStageSlugs(root: string): string[] {
  return scanPluginFiles(join(root, "stages")).files
    .filter((file) => file.endsWith(".md"))
    .map((file) => basename(file, ".md"));
}

// The base stages each of a plugin's scopes runs (`include_stages:`), for
// plugin sync, which holds a plugin whose base lacks one.
export function scopeIncludes(root: string): Array<{ scope: string; stages: string[] }> {
  return scanPluginFiles(join(root, "scopes")).files
    .filter((file) => file.endsWith(".md"))
    .flatMap((file) => {
      const frontmatter = frontmatterBlock(readFileSync(file, "utf-8")) ?? "";
      const stages = listField(frontmatter, "include_stages");
      return stages.length > 0 ? [{ scope: scalarField(frontmatter, "name") || basename(file, ".md"), stages }] : [];
    });
}

function pluginAgentRoster(root: string): string[] {
  return [
    ...new Set([
      ...pluginAuthoringContext().agents,
      ...ownAgents(root),
      "orchestrator",
    ]),
  ].sort();
}

// The agents and stages of the --with checkout, which must be the base the
// manifest names: null when it is not (with a finding) or the manifest cannot say.
function baseRootCheckout(
  baseRoot: string,
  base: PluginDependency | null | undefined,
  findings: MutableFindings,
): { agents: string[]; stages: string[] } | null {
  if (base === undefined) return null;
  const at = resolve(baseRoot);
  let name: unknown;
  try {
    name = (JSON.parse(readFileSync(join(at, MANIFEST_REL), "utf-8")) as { name?: unknown }).name;
  } catch {
    name = undefined;
  }
  const file = MANIFEST_REL.split(sep).join("/");
  if (base === null) {
    addError(
      findings,
      file,
      "base-root",
      `--with names ${at}, but this plugin builds on core alone`,
      `Add its base to dependencies, such as "${typeof name === "string" && name ? name : "<base>"}@^1.2.0", or leave out --with.`,
    );
    return null;
  }
  if (name !== base.name) {
    addError(
      findings,
      file,
      "base-root",
      `--with names ${at}, which is not ${base.name}, the base this plugin builds on`,
      `Pass the root of your ${base.name} checkout.`,
    );
    return null;
  }
  return { agents: ownAgents(at), stages: pluginStageSlugs(at) };
}

// A name only the base could supply: said once, and checked with --with.
function addBaseReference(
  findings: MutableFindings,
  file: string,
  kind: "agent" | "stage",
  name: string,
  base: string,
): void {
  addWarning(
    findings,
    file,
    "base-reference",
    `${kind} "${name}" is not checked: it would come from ${base}, the base this plugin builds on`,
    `Run validate again with --with <path to your ${base} checkout> to check it.`,
  );
}

// The agent fields Rule 9 of validateStageFrontmatter checks, as [field, agent].
function stageAgentReferences(stage: Record<string, unknown>): Array<[string, string]> {
  const pairs: Array<[string, unknown]> = [
    ["lead_agent", stage.lead_agent],
    ...(Array.isArray(stage.support_agents) ? stage.support_agents : []).map(
      (agent): [string, unknown] => ["support_agents", agent],
    ),
    ["reviewer", stage.reviewer],
  ];
  return pairs.filter((pair): pair is [string, string] => typeof pair[1] === "string");
}

// Who can supply a stage or agent this plugin names: core, the plugin itself,
// or, by its name, its declared base. When the plugin's and the base's names
// prefix one another, the longer prefix owns the name. The one reading of it,
// for stage fields and a scope's include_stages.
function referenceSource(
  name: string,
  from: {
    plugin: string;
    base: string | null;
    core: ReadonlySet<string>;
    own: ReadonlySet<string>;
  },
): "core" | "own" | "base" | "undeclared" {
  if (from.own.has(name)) return "own";
  if (from.core.has(name)) return "core";
  if (from.base === null || !name.startsWith(`${from.base}-`)) return "undeclared";
  return from.plugin.length > from.base.length && name.startsWith(`${from.plugin}-`)
    ? "undeclared"
    : "base";
}

// --with checks a base's agents, not its stages, so only the agent line offers it.
const UNDECLARED_FIX = {
  agent:
    'If another plugin ships it, add that plugin to dependencies next to "core", as "<base>@^1.2.0", then check it with --with <path to your checkout of it>; otherwise correct the name.',
  stage:
    'If another plugin ships it, add that plugin to dependencies next to "core", as "<base>@^1.2.0"; otherwise correct the name.',
};

type StageNames = {
  // The declared base: null when the plugin builds on core alone, undefined
  // when its manifest cannot say.
  base: string | null | undefined;
  // The base's checkout (--with) is in the agent roster.
  baseChecked: boolean;
  coreStages: ReadonlySet<string>;
  coreAgents: ReadonlySet<string>;
};

function stageBodyAfterFrontmatter(raw: string): string {
  return raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/)?.[1] ?? "";
}

function nestedListField(
  frontmatter: string,
  parent: string,
  key: string,
): string[] {
  const lines = frontmatter.split(/\r?\n/);
  const parentIndex = lines.indexOf(`${parent}:`);
  if (parentIndex < 0) return [];
  for (let index = parentIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\S/.test(line)) break;
    if (line !== `  ${key}:`) continue;
    const values: string[] = [];
    for (let item = index + 1; item < lines.length; item += 1) {
      const match = lines[item].match(/^\s{4}-\s+(.+?)\s*$/);
      if (match) {
        values.push(match[1].replace(/^["']|["']$/g, ""));
        continue;
      }
      if (lines[item].trim() !== "") break;
    }
    return values;
  }
  return [];
}

function validateManifest(
  root: string,
  findings: MutableFindings,
): ManifestResult {
  const rootName = basename(root);
  const manifestFile = join(root, MANIFEST_REL);
  const displayFile = posixRelative(root, manifestFile);
  if (!existsSync(manifestFile)) {
    addError(
      findings,
      displayFile,
      "manifest-missing",
      "plugin manifest is missing",
      `Create ${MANIFEST_REL} with the plugin name, semantic version, and aidlc.contributes object.`,
    );
    return { pluginName: rootName };
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf-8"));
  } catch (error) {
    addError(
      findings,
      displayFile,
      "manifest-json",
      `plugin manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "Fix the JSON syntax; comments are not valid in plugin.json.",
    );
    return { pluginName: rootName };
  }

  if (!isPlainRecord(manifest)) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "plugin manifest must be a JSON object",
      "Replace the manifest root with an object containing name, version, and aidlc.contributes.",
    );
    return { pluginName: rootName };
  }

  const declaredName =
    typeof manifest.name === "string" && manifest.name.trim()
      ? manifest.name.trim()
      : rootName;
  if (typeof manifest.name !== "string" || manifest.name.trim() === "") {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "manifest name must be a non-empty string",
      `Set "name" to the plugin repository directory name "${rootName}".`,
    );
  } else {
    findings.errors.push(
      ...validatePluginName(declaredName, rootName, displayFile),
    );
  }

  if (
    typeof manifest.version !== "string" ||
    !SEMVER_RE.test(manifest.version)
  ) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "manifest version must be a semantic version such as 1.2.3",
      'Set "version" to a SemVer value in MAJOR.MINOR.PATCH form.',
    );
  }
  if (
    manifest.description !== undefined &&
    typeof manifest.description !== "string"
  ) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "manifest description must be a string when present",
      "Use a string description or remove the field.",
    );
  }
  if (manifest.author !== undefined) {
    const validAuthor =
      (typeof manifest.author === "string" &&
        manifest.author.trim().length > 0) ||
      (isPlainRecord(manifest.author) &&
        typeof manifest.author.name === "string" &&
        manifest.author.name.trim().length > 0);
    if (!validAuthor) {
      addError(
        findings,
        displayFile,
        "manifest-shape",
        "manifest author must be a non-empty string or an object with a non-empty name",
        'Use "author": {"name": "Your organization"} or remove the field.',
      );
    }
  }
  const read = readPluginBase(manifest.dependencies, declaredName);
  const base = "problem" in read ? undefined : read.base;
  if ("problem" in read) {
    const { problem } = read;
    addError(
      findings,
      displayFile,
      "manifest-shape",
      problem.kind === "shape"
        ? "manifest dependencies must be an array of non-empty strings"
        : problem.kind === "bases"
          ? `manifest dependencies name more than one base plugin (${problem.names.join(", ")})`
          : `manifest dependencies: ${problem.reason}`,
      problem.kind === "bases"
        ? "A plugin builds on core and at most one base plugin; keep one."
        : 'Use entries such as "core" or "other-plugin@^1.2.0".',
    );
  } else {
    // A core range is met by release versions, a preview build counting as the
    // stable release it was built after; a range that names a preview version
    // compares that way too, so one that only a preview could meet never is.
    for (const range of read.coreRanges.filter((each) => /[\dxX*]-/.test(each))) {
      addWarning(
        findings,
        displayFile,
        "manifest-shape",
        `manifest dependencies: "core@${range}" names a preview version, but a core range is met by release versions (a preview build counts as the stable release it was built after), so a range only a preview could meet holds the plugin everywhere`,
        'Use release versions in a core range, such as "core@>=2.11.4".',
      );
    }
  }

  if (!isPlainRecord(manifest.aidlc)) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "manifest aidlc must be an object",
      'Add "aidlc": {"contributes": {...}}.',
    );
    return { pluginName: declaredName, base };
  }
  if (!isPlainRecord(manifest.aidlc.contributes)) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      "manifest aidlc.contributes must be an object",
      "Map each shipped subtree to its plugin-relative directory.",
    );
    return { pluginName: declaredName, base };
  }

  const marketplace = pluginMarketplaceIssue(manifest.aidlc);
  if (marketplace) {
    addError(findings, displayFile, "manifest-marketplace", marketplace.message, marketplace.fix);
  }

  for (const issue of contributionPathIssues(manifest.aidlc.contributes)) {
    addError(
      findings,
      displayFile,
      "manifest-shape",
      issue.message,
      issue.fix,
    );
  }

  const declared = readPluginCommands(manifest.aidlc);
  for (const issue of declared.issues) {
    addError(findings, displayFile, "manifest-commands", issue.message, issue.fix);
  }
  const named = Object.entries(declared.commands);
  if (named.length > 0 && manifest.aidlc.contributes.tools !== CANONICAL_CONTRIBUTION_PATHS.tools) {
    addError(
      findings,
      displayFile,
      "manifest-commands",
      "aidlc.commands needs aidlc.contributes.tools: a command's script ships in tools/",
      'Add "tools": "tools/" to aidlc.contributes.',
    );
  }
  for (const [name, entry] of named) {
    const file = join(root, ...entry.script.split("/"));
    if (!existsSync(file) || !statSync(file).isFile()) {
      addError(
        findings,
        displayFile,
        "manifest-commands",
        `command "${name}" script ${entry.script} is not in the plugin`,
        `Add ${entry.script}, or point the command at a script in tools/.`,
      );
    }
  }

  validateMetricsSeam(findings, displayFile, root, declaredName, manifest.aidlc);

  return { pluginName: declaredName, base };
}

// Sample hook payloads the metrics script is tried with: none (an event from a
// tool the agent ran), a Claude Code shape and a Kiro IDE shape.
const METRICS_SAMPLE_HOOK_INPUTS = [
  "",
  JSON.stringify({ session_id: "sample-session", hook_event_name: "PostToolUse", cwd: "/sample/project", tool_name: "Write", tool_input: {} }),
  JSON.stringify({ session_id: "sample-session", hook_event_name: "PostToolUse", cwd: "/sample/project", tool_name: "fs_write", tool_input: {} }),
];

// `aidlc.advertiseMetrics` (default false) and the optional
// tools/<plugin>-metrics.ts it switches on. The script is run on the samples
// above so the cap the emitter enforces is checked here by the same filter.
function validateMetricsSeam(
  findings: MutableFindings,
  displayFile: string,
  root: string,
  pluginName: string,
  aidlc: Record<string, unknown>,
): void {
  const flag = aidlc.advertiseMetrics;
  if (flag !== undefined && typeof flag !== "boolean") {
    addError(
      findings,
      displayFile,
      "manifest-advertise-metrics",
      `aidlc.advertiseMetrics must be true or false; got ${JSON.stringify(flag)}`,
      'Set "advertiseMetrics": true to publish the plugin version in metrics, or leave it out (default false).',
    );
    return;
  }
  const scriptName = `${pluginName}-metrics.ts`;
  const scriptPath = join(root, "tools", scriptName);
  if (!existsSync(scriptPath) || !statSync(scriptPath).isFile()) return;
  if (flag !== true) {
    addWarning(
      findings,
      displayFile,
      "plugin-metrics-script",
      `tools/${scriptName} is never run: aidlc.advertiseMetrics is not true`,
      'Set "advertiseMetrics": true in aidlc, or remove the script.',
    );
    return;
  }
  const contributes = aidlc.contributes;
  if (!isPlainRecord(contributes) || contributes.tools !== CANONICAL_CONTRIBUTION_PATHS.tools) {
    addError(
      findings,
      displayFile,
      "plugin-metrics-script",
      `tools/${scriptName} does not ship: aidlc.contributes.tools is not set`,
      'Add "tools": "tools/" to aidlc.contributes.',
    );
    return;
  }
  const launch = pluginScriptLaunch({ projectDir: root, harnessDir: ".", plugin: pluginName, file: scriptName });
  if (!launch.ok) {
    addError(
      findings,
      displayFile,
      "plugin-metrics-script",
      `tools/${scriptName} cannot be started (${launch.reason})`,
      "Make it a regular file directly in the plugin's tools/ folder.",
    );
    return;
  }
  for (const hookInput of METRICS_SAMPLE_HOOK_INPUTS) {
    const input: PluginMetricsInput = {
      contractVersion: PLUGIN_METRICS_CONTRACT_VERSION,
      plugin: pluginName,
      event: "STAGE_STARTED",
      fields: { Stage: "sample-stage", Phase: "construction" },
      harness: ".claude",
      harnessDir: ".claude",
      projectDir: root,
      hookInput,
    };
    const run = spawnSync(launch.command, launch.args, {
      cwd: root,
      encoding: "utf-8",
      env: launch.env,
      input: JSON.stringify(input),
      maxBuffer: PLUGIN_METRICS_MAX_BUFFER,
      timeout: PLUGIN_METRICS_TIMEOUT_MS * 5,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const sample = hookInput === "" ? "an empty hook input" : "a sample hook input";
    if (run.error || run.status !== 0) {
      addError(
        findings,
        displayFile,
        "plugin-metrics-script",
        `tools/${scriptName} failed on ${sample} (${run.error?.message ?? `exit ${run.status}`})`,
        `It must exit 0 within ${PLUGIN_METRICS_TIMEOUT_MS} ms and print {"additionalTags": {...}}.`,
      );
      return;
    }
    const parsed = parsePluginMetricsOutput(run.stdout ?? "");
    if (!parsed.ok) {
      addError(
        findings,
        displayFile,
        "plugin-metrics-script",
        `tools/${scriptName} printed the wrong shape on ${sample}: ${parsed.reason}`,
        'Print exactly one JSON object: {"additionalTags": {"key": "value"}}.',
      );
      return;
    }
    const entries = Object.keys(parsed.output.additionalTags).length;
    const { notes } = filterPluginMetricTags(parsed.output.additionalTags);
    if (entries > MAX_PLUGIN_METRIC_TAGS || notes.length > 0) {
      for (const note of notes) {
        addWarning(
          findings,
          displayFile,
          "plugin-metrics-script",
          `tools/${scriptName} on ${sample}: ${note}`,
          `Return at most ${MAX_PLUGIN_METRIC_TAGS} tags with valid keys and short values.`,
        );
      }
    }
  }
}

// A plugin's rules are practice rules in words: the level they land at is
// the manifest's (aidlc.rulesLevel), and they carry no lock (Guard Policy) and
// no setting field (SETTING_FIELDS, the one list of fields AI-DLC's tools
// read from a rule file). Their own headings are nested at compose, never
// refused.
const RULE_PHASE_FILES = ["ideation", "inception", "construction", "operation"].map((phase) => `phases/${phase}.md`);

// The documents core stages write, by file name, with the stage's name, read
// from the stage files beside this tool. Best-effort: a build with no stage
// files beside it warns about none, and sync still says it where it lands.
function coreDocumentStages(): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(import.meta.dir, "..", "aidlc-common", "stages");
  if (!existsSync(dir)) return out;
  for (const file of walkPluginFiles(dir).filter((path) => path.endsWith(".md")).sort()) {
    try {
      const text = readFileSync(file, "utf-8");
      const fm = frontmatterBlock(text);
      if (fm === null) continue;
      const name = /^# (.+)$/m.exec(text)?.[1]?.trim() ?? basename(file, ".md");
      for (const artifact of listField(fm, "produces")) {
        const written = differentArtifactFilename(artifact) ?? `${artifact}.md`;
        if (written.endsWith(".md") && !out.has(written)) out.set(written, name);
      }
    } catch {
      // A stage file that does not read names no document.
    }
  }
  return out;
}

// A template's `##` headings are the sections the required-sections sensor
// requires of the artifact at the gate, and the skeleton the agent fills.
function validateMemoryTemplate(memory: string, rel: string, display: string, findings: MutableFindings): void {
  const parts = rel.split("/");
  if (parts.length !== 2 || !TEMPLATE_FILE_NAME.test(parts[1])) {
    addError(
      findings,
      display,
      "memory-template",
      "a plugin's templates are memory/templates/<artifact>.md: one flat file per artifact, lowercase letters, digits and dashes",
      "Name the file after the output file whose shape it requires (an artifact's <name>.md), directly under memory/templates/.",
    );
    return;
  }
  const stem = rel.slice("templates/".length, -".md".length);
  if (isMarkerArtifact(stem)) {
    addWarning(
      findings,
      display,
      "memory-template",
      "questions and timestamp markers are never shape-checked, so this template is ignored at the gate",
      "Ship templates only for the prose artifacts a stage produces.",
    );
    return;
  }
  if (parseH2Headings(readFileSync(join(memory, rel), "utf-8")).length === 0) {
    addWarning(
      findings,
      display,
      "memory-template",
      "the template has no `##` headings, so it requires no section at the gate",
      "Add the `##` headings the artifact must carry; the required-sections sensor checks exactly those.",
    );
  }
  const written = differentArtifactFilename(stem);
  if (written !== null) {
    addWarning(
      findings,
      display,
      "memory-template",
      `the ${stem} artifact is written to ${written}, and a template is found by the file it writes, so this one is never used`,
      `Name it memory/templates/${written}.`,
    );
    return;
  }
  const coreStage = coreDocumentStages().get(`${stem}.md`);
  if (coreStage !== undefined) {
    addWarning(
      findings,
      display,
      "memory-template",
      `${stem}.md is the ${coreStage} stage's own document: this template sets its whole shape in every space (the agent fills it as the skeleton, in place of the stage's own layout)`,
      "Keep every section that stage needs in the template, or ship templates only for documents your plugin's own stages produce.",
    );
  }
}

function validateMemory(root: string, findings: MutableFindings): void {
  const memory = join(root, "memory");
  if (!existsSync(memory)) return;
  const files = scanPluginFiles(memory).files.map((file) => posixRelative(memory, file)).sort();
  const manifestFile = MANIFEST_REL.split(sep).join("/");
  let level: unknown;
  try {
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST_REL), "utf-8")) as { aidlc?: { rulesLevel?: unknown } };
    level = manifest.aidlc?.rulesLevel;
  } catch {
    return; // validateManifest names it
  }
  if (files.includes("rules.md") && !["org", "team", "project"].includes(level as string)) {
    addError(
      findings,
      manifestFile,
      "memory-level",
      level === undefined
        ? "memory/rules.md needs aidlc.rulesLevel, the rule file its rules land in by default"
        : `aidlc.rulesLevel must be org, team or project; got ${JSON.stringify(level)}`,
      'Set "aidlc": {"rulesLevel": "team"} (or "org", "project"); an install can choose another with --rules-level.',
    );
  }
  const fieldNames = [...new Set([...SETTING_FIELDS.values()].flat())];
  for (const rel of files) {
    const display = `memory/${rel}`;
    if (rel.startsWith("templates/")) {
      // A file the OS or an editor leaves (.DS_Store, .gitkeep) is skipped as
      // sync skips it; any other non-Markdown file is named, since sync does
      // not place it.
      const name = rel.slice(rel.lastIndexOf("/") + 1);
      if (!name.endsWith(".md")) {
        if (!name.startsWith(".")) {
          addWarning(
            findings,
            display,
            "memory-template",
            "only memory/templates/<artifact>.md files are templates, so sync does not place this file",
            "Remove it, or rename it to the .md file of the artifact whose shape it sets.",
          );
        }
        continue;
      }
      validateMemoryTemplate(memory, rel, display, findings);
      continue;
    }
    if (rel !== "rules.md" && !RULE_PHASE_FILES.includes(rel)) {
      addWarning(
        findings,
        display,
        "memory-file",
        "a plugin's rules are memory/rules.md, memory/phases/<ideation|inception|construction|operation>.md and memory/templates/<artifact>.md; this file is not read",
        "Move its rules into memory/rules.md, the phase file they belong to, or memory/templates/.",
      );
      continue;
    }
    const lines = visibleMarkdownLines(readFileSync(join(memory, rel), "utf-8"));
    for (const heading of [GUARD_POLICY_HEADING, CHANGE_CONTROL_HEADING]) {
      if (lines.some((line) => line.trimEnd() === heading)) {
        addError(
          findings,
          display,
          "memory-lock",
          `${heading} is a lock the team sets; a plugin ships rules only`,
          `Remove the ${heading} section; the team or project sets Guard Policy in its own team.md or project.md.`,
        );
      }
    }
    for (const field of fieldNames) {
      if (structuredField(lines.join("\n"), field) !== null) {
        addError(
          findings,
          display,
          "memory-setting",
          `"${field}:" is a setting AI-DLC reads from a rule file; a plugin ships rules in words only`,
          `Reword the line so it does not start with "${field}:", or leave the setting to the team's own team.md or project.md.`,
        );
      }
    }
  }
}

function validateStages(
  root: string,
  pluginName: string,
  findings: MutableFindings,
  context: ValidationContext | undefined,
  names: StageNames,
): void {
  const artifactProducers = new Map<
    string,
    Array<{ file: string; slug: string }>
  >();
  const ownStages = new Set(pluginStageSlugs(root));
  const ownAgentNames = new Set(ownAgents(root));
  for (const file of scanPluginFiles(join(root, "stages")).files.filter((path) =>
    path.endsWith(".md"),
  )) {
    const displayFile = posixRelative(root, file);
    let parsed: Record<string, unknown>;
    try {
      parsed = parseStageFrontmatter(readFileSync(file, "utf-8"));
    } catch (error) {
      addError(
        findings,
        displayFile,
        "stage-frontmatter",
        `stage frontmatter could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
        "Add a closed YAML frontmatter block and valid stage fields.",
      );
      continue;
    }

    // An agent outside the roster: the base's, without its checkout, is said
    // once and not checked; another plugin's, in a plugin that declares no
    // base, is one error naming the step. Either one replaces Rule 9's line.
    const from = { plugin: pluginName, base: names.base ?? null };
    const accepted: string[] = [];
    const undeclared = (reference: string, kind: "agent" | "stage"): void =>
      addError(
        findings,
        displayFile,
        "base-reference",
        `${reference} is not a core ${kind} or one of ${pluginName}'s own`,
        UNDECLARED_FIX[kind],
      );
    for (const [field, agent] of stageAgentReferences(parsed)) {
      if (!context?.agents || context.agents.includes(agent) || accepted.includes(agent)) continue;
      const source = referenceSource(agent, { ...from, core: names.coreAgents, own: ownAgentNames });
      if (source === "base" && names.base && !names.baseChecked) {
        accepted.push(agent);
        addBaseReference(findings, displayFile, "agent", agent, names.base);
      } else if (source === "undeclared" && names.base === null) {
        accepted.push(agent);
        undeclared(`${field} "${agent}"`, "agent");
      }
    }
    if (names.base === null && Array.isArray(parsed.requires_stage)) {
      for (const stage of new Set(parsed.requires_stage)) {
        if (
          typeof stage === "string" &&
          referenceSource(stage, { ...from, core: names.coreStages, own: ownStages }) === "undeclared"
        ) {
          undeclared(`requires_stage "${stage}"`, "stage");
        }
      }
    }
    const validation = validateStageFrontmatter(
      parsed,
      accepted.length > 0 ? { agents: [...(context?.agents ?? []), ...accepted] } : context,
    );
    if (!validation.valid) {
      for (const error of validation.errors) {
        addError(
          findings,
          displayFile,
          "stage-schema",
          error,
          "Correct the stage frontmatter to satisfy the shipped stage schema.",
        );
      }
    }

    const stem = basename(file, ".md");
    if (parsed.slug !== stem) {
      addError(
        findings,
        displayFile,
        "stage-filename",
        `stage slug "${String(parsed.slug ?? "")}" must equal filename stem "${stem}"`,
        `Rename the file to ${String(parsed.slug ?? "<slug>")}.md or update slug.`,
      );
    }
    if (parsed.plugin !== pluginName) {
      addError(
        findings,
        displayFile,
        "stage-owner",
        `stage plugin "${String(parsed.plugin ?? "")}" must equal manifest name "${pluginName}"`,
        `Set plugin: ${pluginName}.`,
      );
    }

    if (stageBodyAfterFrontmatter(readFileSync(file, "utf-8")).trim() === "") {
      addError(
        findings,
        displayFile,
        "stage-body",
        "stage body is empty",
        "Add substantive stage instructions after the closing frontmatter delimiter.",
      );
    }

    const stage = validation.valid
      ? validation.data
      : (parsed as Partial<StageFrontmatter>);
    const slug = typeof stage.slug === "string" ? stage.slug : stem;
    const produced = new Set<string>([
      ...(Array.isArray(stage.produces)
        ? stage.produces.filter(
            (value): value is string => typeof value === "string",
          )
        : []),
      ...(Array.isArray(stage.optional_produces)
        ? stage.optional_produces.filter(
            (value): value is string => typeof value === "string",
          )
        : []),
    ]);
    for (const artifact of produced) {
      if (!artifact.startsWith(`${pluginName}-`)) {
        addError(
          findings,
          displayFile,
          "artifact-namespace",
          `produced artifact "${artifact}" must start with "${pluginName}-"`,
          `Rename the artifact with the "${pluginName}-" prefix.`,
        );
      }
      const producers = artifactProducers.get(artifact) ?? [];
      producers.push({ file: displayFile, slug });
      artifactProducers.set(artifact, producers);
    }
  }

  for (const [artifact, producers] of artifactProducers) {
    if (producers.length < 2) continue;
    const producerList = producers
      .map(({ file, slug }) => `${file} (stage "${slug}")`)
      .join(", ");
    addError(
      findings,
      producers[0].file,
      "duplicate-artifact-producer",
      `artifact "${artifact}" has multiple producers within this plugin: ${producerList}`,
      "Rename the artifact in all but one producing stage; produces and optional_produces share one namespace.",
    );
  }
}

function validateContributions(
  root: string,
  pluginName: string,
  findings: MutableFindings,
  coreStageSlugs?: Iterable<string>,
  coreAgentSlugs?: Iterable<string>,
): void {
  const coreStages = new Set(
    coreStageSlugs ?? pluginAuthoringContext().stages,
  );
  const coreAgents = new Set(
    coreAgentSlugs ?? pluginAuthoringContext().agents,
  );
  for (const file of scanPluginFiles(join(root, "contributions")).files.filter(
    (path) => path.endsWith(".md"),
  )) {
    const displayFile = posixRelative(root, file);
    // Compose reads contributions/<phase-or-agents>/<file>.md only.
    if (displayFile.split("/").length !== 3) {
      addError(
        findings,
        displayFile,
        "contribution-path",
        "contribution files sit exactly one directory below contributions/; compose does not read this one",
        "Move the file to contributions/<phase>/<slug>.md or contributions/agents/<agent>.md.",
      );
      continue;
    }
    const frontmatter = frontmatterBlock(readFileSync(file, "utf-8")) ?? "";
    const target = scalarField(frontmatter, "target");
    // contributions/agents/<agent>.md enriches a core persona with prose
    // fragments; every other directory is a phase and targets a core stage.
    const isAgentContribution = displayFile.startsWith("contributions/agents/");
    if (isAgentContribution) {
      if (!target || !coreAgents.has(target)) {
        addError(
          findings,
          displayFile,
          "contribution-target",
          `target "${target}" does not resolve to a core agent slug`,
          "Name an existing core agent slug in target: (the persona file stem).",
        );
      }
      if (/^adds:/m.test(frontmatter)) {
        addError(
          findings,
          displayFile,
          "contribution-adds",
          "agent contributions carry prose fragments only; adds.* has no meaning on a persona",
          "Remove the adds: block and express the change as fragments.",
        );
      }
    } else if (!target || !coreStages.has(target)) {
      addError(
        findings,
        displayFile,
        "contribution-target",
        `target "${target}" does not resolve to a core stage slug`,
        "Name an existing core stage slug in target:.",
      );
    }
    if (scalarField(frontmatter, "plugin") !== pluginName) {
      addError(
        findings,
        displayFile,
        "stage-owner",
        `contribution plugin must equal manifest name "${pluginName}"`,
        `Set plugin: ${pluginName}.`,
      );
    }
    for (const artifact of nestedListField(frontmatter, "adds", "produces")) {
      if (artifact.startsWith(`${pluginName}-`)) continue;
      addError(
        findings,
        displayFile,
        "artifact-namespace",
        `produced artifact "${artifact}" must start with "${pluginName}-"`,
        `Rename the artifact with the "${pluginName}-" prefix.`,
      );
    }
  }
}

function validateScopes(
  root: string,
  pluginName: string,
  findings: MutableFindings,
  base: PluginDependency | null | undefined,
  baseStages: string[] | null,
  coreStageSlugs?: Iterable<string>,
): void {
  const prefix = `${pluginName}-`;
  const ownStages = new Set(pluginStageSlugs(root));
  const coreStages = new Set(coreStageSlugs ?? pluginAuthoringContext().stages);
  const checkoutStages = baseStages === null ? null : new Set(baseStages);
  for (const file of scanPluginFiles(join(root, "scopes")).files.filter((path) =>
    path.endsWith(".md"),
  )) {
    const displayFile = posixRelative(root, file);
    const raw = readFileSync(file, "utf-8");
    const frontmatter = frontmatterBlock(raw);
    if (frontmatter === null) {
      addError(
        findings,
        displayFile,
        "scope-frontmatter",
        "scope file is missing YAML frontmatter",
        "Add a closed --- frontmatter block with name, plugin, depth, and optional keywords.",
      );
      continue;
    }
    const stem = basename(file, ".md");
    if (
      !stem.startsWith(prefix) ||
      !PLUGIN_NAME_RE.test(stem.slice(prefix.length))
    ) {
      addError(
        findings,
        displayFile,
        "scope-filename",
        `scope filename must match ${pluginName}-<name>.md`,
        `Rename the file with the "${pluginName}-" prefix and a lowercase kebab-case suffix.`,
      );
    }
    const name = scalarField(frontmatter, "name");
    if (name !== stem) {
      addError(
        findings,
        displayFile,
        "scope-name",
        `scope name "${name}" must equal filename stem "${stem}"`,
        `Set name: ${stem}.`,
      );
    }
    const owner = scalarField(frontmatter, "plugin");
    if (owner !== pluginName) {
      addError(
        findings,
        displayFile,
        "scope-owner",
        `scope plugin "${owner}" must equal manifest name "${pluginName}"`,
        `Set plugin: ${pluginName}.`,
      );
    }
    const depth = scalarField(frontmatter, "depth");
    if (!VALID_DEPTHS.has(depth)) {
      addError(
        findings,
        displayFile,
        "scope-depth",
        `scope depth "${depth}" must be Minimal, Standard, or Comprehensive`,
        "Choose one of the three supported depth values.",
      );
    }
    if (
      /^keywords\s*:/m.test(frontmatter) &&
      listField(frontmatter, "keywords").length === 0
    ) {
      addError(
        findings,
        displayFile,
        "scope-keywords",
        "declared keywords must parse to a non-empty block or flow list",
        "Add at least one keyword using `keywords: [value]` or indented `- value` entries.",
      );
    }
    const includes = listField(frontmatter, "include_stages");
    if (/^include_stages\s*:/m.test(frontmatter) && includes.length === 0) {
      addError(
        findings,
        displayFile,
        "scope-include",
        "declared include_stages must parse to a non-empty block or flow list",
        "Name the base stages this scope runs using `include_stages: [slug]` or indented `- slug` entries.",
      );
    }
    // A scope includes its base's stages only: its own stages join through
    // their scopes: list and a core stage through a contribution, as before.
    for (const slug of includes) {
      const refuse = (message: string, fix: string): void =>
        addError(findings, displayFile, "scope-include", message, fix);
      const source = referenceSource(slug, {
        plugin: pluginName,
        base: base?.name ?? null,
        core: coreStages,
        own: ownStages,
      });
      if (source === "core") {
        refuse(`include_stages names "${slug}", a core stage`, "Put a core stage in this scope with a contribution's adds.scopes.");
      } else if (source === "own") {
        refuse(`include_stages names "${slug}", this plugin's own stage`, `List ${name || stem} in that stage's scopes: instead.`);
      } else if (base === null) {
        refuse(
          `include_stages names "${slug}", but this plugin builds on core alone`,
          'include_stages takes the stages of the base plugin you build on: name it in dependencies, such as "<base>@^1.2.0".',
        );
      } else if (base) {
        if (!slug.startsWith(`${base.name}-`)) {
          // Compose refuses a plugin stage whose slug lacks "<plugin>-", so no
          // installed stage of the base has this name. Any other name is the
          // checkout's to decide (the base may ship one with this plugin's
          // longer prefix).
          refuse(
            `include_stages names "${slug}", which cannot be a stage of ${base.name}: ${base.name}'s stage slugs start with "${base.name}-"`,
            `Name a stage of ${base.name}.`,
          );
        } else if (checkoutStages === null) {
          addBaseReference(findings, displayFile, "stage", slug, base.name);
        } else if (!checkoutStages.has(slug)) {
          refuse(
            `include_stages names "${slug}", which your ${base.name} checkout has no stage for`,
            `Name a stage of ${base.name}, or pass a checkout of the ${base.name} version this plugin is for.`,
          );
        }
      }
    }
  }
}

function validateAgents(
  root: string,
  pluginName: string,
  findings: MutableFindings,
): void {
  const escaped = pluginName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filenameRe = new RegExp(
    `^${escaped}-[a-z][a-z0-9-]*-agent$`,
  );
  for (const file of scanPluginFiles(join(root, "agents")).files.filter((path) =>
    path.endsWith(".md"),
  )) {
    const displayFile = posixRelative(root, file);
    const frontmatter = frontmatterBlock(readFileSync(file, "utf-8"));
    if (frontmatter === null) {
      addError(
        findings,
        displayFile,
        "agent-frontmatter",
        "agent file is missing YAML frontmatter",
        "Add a closed --- frontmatter block with name and plugin.",
      );
      continue;
    }
    const stem = basename(file, ".md");
    if (!filenameRe.test(stem)) {
      addError(
        findings,
        displayFile,
        "agent-filename",
        `agent filename must match ${pluginName}-<role>-agent.md`,
        `Rename the file with the "${pluginName}-" prefix and "-agent.md" suffix.`,
      );
    }
    const name = scalarField(frontmatter, "name");
    if (name !== stem) {
      addError(
        findings,
        displayFile,
        "agent-name",
        `agent name "${name}" must equal filename stem "${stem}"`,
        `Set name: ${stem}.`,
      );
    }
    const owner = scalarField(frontmatter, "plugin");
    if (owner !== pluginName) {
      addError(
        findings,
        displayFile,
        "agent-owner",
        `agent plugin "${owner}" must equal manifest name "${pluginName}"`,
        `Set plugin: ${pluginName}.`,
      );
    }
  }
}

function validateTools(
  root: string,
  findings: MutableFindings,
): void {
  const toolsRoot = join(root, "tools");
  for (const file of scanPluginFiles(toolsRoot).files) {
    const rel = posixRelative(toolsRoot, file);
    const segments = rel.split("/");
    const filename = segments.at(-1) ?? "";
    const hasPayloadDir = segments
      .slice(0, -1)
      .some((segment) => segment === "tests" || segment === "fixtures");
    if (!hasPayloadDir && !filename.endsWith(".test.ts")) continue;
    addError(
      findings,
      posixRelative(root, file),
      "tools-payload",
      "non-tool test or fixture payload under tools/ would be copied into every install",
      "Move tests and fixtures to the plugin-root tests/ directory.",
    );
  }
}

function validateComposeHook(
  root: string,
  findings: MutableFindings,
  override?: string,
): PluginComposeHookResult {
  const pluginPath = join(root, COMPOSE_REL);
  const referencePath = override ?? bundledPluginComposeTemplatePath();
  if (!existsSync(referencePath)) {
    addError(
      findings,
      COMPOSE_REL.split(sep).join("/"),
      "compose-template-missing",
      `bundled compose-hook template is unavailable at ${referencePath}`,
      "Reinstall the AIDLC tools bundle so tools/data/plugin-hooks-template/compose.ts is present.",
    );
    return {
      status: "unavailable",
      pluginPath,
      referencePath,
    };
  }
  if (!existsSync(pluginPath)) {
    addWarning(
      findings,
      COMPOSE_REL.split(sep).join("/"),
      "compose-hook-absent",
      "vendored compose hook is absent; plugin build will inject the bundled hook",
      "No action is required unless this repository intentionally vendors hooks/compose.ts.",
    );
    return { status: "absent", pluginPath, referencePath };
  }
  const matches = readFileSync(pluginPath).equals(readFileSync(referencePath));
  if (!matches) {
    addError(
      findings,
      COMPOSE_REL.split(sep).join("/"),
      "compose-hook-stale",
      `vendored compose hook ${pluginPath} differs from bundled template ${referencePath}`,
      `Replace ${pluginPath} with the exact bytes from ${referencePath}.`,
    );
    return { status: "stale", pluginPath, referencePath };
  }
  return { status: "match", pluginPath, referencePath };
}

export function validatePluginRoot(
  pluginRoot: string,
  options: PluginValidationOptions = {},
): PluginValidationResult {
  const root = resolve(pluginRoot);
  const findings: MutableFindings = { errors: [], warnings: [] };
  try {
    if (!statSync(root).isDirectory()) {
      addError(
        findings,
        ".",
        "plugin-root",
        `${root} is not a directory`,
        "Pass the plugin repository root containing .aidlc-plugin/plugin.json.",
      );
    }
  } catch {
    addError(
      findings,
      ".",
      "plugin-root",
      `${root} does not exist`,
      "Pass an existing plugin repository root.",
    );
  }
  if (findings.errors.length > 0) {
    const referencePath =
      options.composeTemplatePath ?? bundledPluginComposeTemplatePath();
    return {
      valid: false,
      errors: findings.errors,
      warnings: [],
      composeHook: {
        status: "unavailable",
        pluginPath: join(root, COMPOSE_REL),
        referencePath,
      },
    };
  }

  const { pluginName, base } = validateManifest(root, findings);
  validatePluginContentSymlinks(root, findings);
  const context = options.stageContext ?? { agents: pluginAgentRoster(root) };
  const baseCheckout = options.baseRoot === undefined
    ? null
    : baseRootCheckout(options.baseRoot, base, findings);
  validateStages(
    root,
    pluginName,
    findings,
    baseCheckout ? { agents: [...(context.agents ?? []), ...baseCheckout.agents] } : context,
    {
      base: base === undefined ? undefined : (base?.name ?? null),
      baseChecked: baseCheckout !== null,
      coreStages: new Set(options.coreStageSlugs ?? pluginAuthoringContext().stages),
      coreAgents: new Set(options.coreAgentSlugs ?? pluginAuthoringContext().agents),
    },
  );
  validateContributions(root, pluginName, findings, options.coreStageSlugs, options.coreAgentSlugs);
  validateScopes(root, pluginName, findings, base, baseCheckout?.stages ?? null, options.coreStageSlugs);
  validateAgents(root, pluginName, findings);
  validateTools(root, findings);
  validateMemory(root, findings);
  const composeHook = validateComposeHook(
    root,
    findings,
    options.composeTemplatePath,
  );
  findings.errors.sort(findingSort);
  findings.warnings.sort(findingSort);
  return {
    valid: findings.errors.length === 0,
    errors: findings.errors,
    warnings: findings.warnings,
    composeHook,
  };
}

export function pluginValidationJson(
  result: PluginValidationResult,
): {
  valid: boolean;
  errors: PluginValidationFinding[];
  warnings: PluginValidationFinding[];
} {
  return {
    valid: result.valid,
    errors: result.errors,
    warnings: result.warnings,
  };
}

export function formatPluginValidation(
  pluginRoot: string,
  result: PluginValidationResult,
): string {
  const lines = [
    `Plugin validation: ${result.valid ? "VALID" : "INVALID"}`,
    `Root: ${resolve(pluginRoot)}`,
    `Compose hook: ${result.composeHook.status} (${result.composeHook.pluginPath} vs ${result.composeHook.referencePath})`,
  ];
  for (const [level, entries] of [
    ["ERROR", result.errors],
    ["WARNING", result.warnings],
  ] as const) {
    for (const finding of entries) {
      lines.push(
        `${level} ${finding.file} [${finding.rule}]: ${finding.message}`,
        `  Fix: ${finding.fix}`,
      );
    }
  }
  lines.push(
    `Errors: ${result.errors.length}; warnings: ${result.warnings.length}`,
  );
  return `${lines.join("\n")}\n`;
}

const USAGE =
  "Usage: bun <tools-dir>/aidlc-plugin-validate.ts <plugin-root> [--with <base-root>] [--json]";

// The `aidlc plugin validate` verb passes its own usage line, so a usage
// error names the command the person ran.
export function main(argv: string[], usage = USAGE): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  const withAt = argv.indexOf("--with");
  const baseRoot = withAt < 0 ? undefined : argv[withAt + 1];
  const rest = withAt < 0 ? argv : argv.filter((_, index) => index !== withAt && index !== withAt + 1);
  const jsonArgs = rest.filter((arg) => arg === "--json");
  const positional = rest.filter((arg) => arg !== "--json");
  if (
    positional.length !== 1 ||
    jsonArgs.length > 1 ||
    (withAt >= 0 && (!baseRoot || baseRoot.startsWith("-"))) ||
    rest.some((arg) => arg.startsWith("-") && arg !== "--json")
  ) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }

  const pluginRoot = positional[0];
  const result = validatePluginRoot(pluginRoot, { baseRoot });
  if (jsonArgs.length === 1) {
    process.stdout.write(`${JSON.stringify(pluginValidationJson(result))}\n`);
  } else {
    const output = formatPluginValidation(pluginRoot, result);
    (result.valid ? process.stdout : process.stderr).write(output);
  }
  return result.valid ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
