// How much instruction text a project puts into every chat, for each installed
// tool. Each reader below follows what the tool itself does with the project's
// own files; a file the tool loads only for some work (a Kiro `fileMatch`
// steering file, a Claude rule with `paths`, a Copilot `applyTo` narrower than
// every file, a Cursor rule without `alwaysApply`) is not counted, and neither
// is anything outside the project, such as a person's own user-level files.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { jsoncDocumentValue } from "./aidlc-distribution.ts";
import { frontmatterBlock } from "./aidlc-lib.ts";
import { agentRules, KIRO_IDE_STEERING } from "./aidlc-includes.ts";
import { HARNESS_PRODUCT_NAMES, type ModelHarness } from "./aidlc-model-policy.ts";
import { discoverProjectHarnesses } from "./aidlc-runtime-paths.ts";

export interface InstructionFile {
  path: string;
  chars: number;
  // The characters of it that are the project's: none in a file that is
  // AI-DLC's, and the lines AI-DLC did not ship in one that both write.
  own: number;
}

// Doctor warns above this many characters of the project's own. AI-DLC's files
// are left out of it: a fresh install would warn, and nobody should edit them.
export const ALWAYS_ON_WARN_CHARS = 40_000;
const LISTED_FILES = 3;
const FILE_MAX_BYTES = 4 * 1024 * 1024;
const IMPORT_HOPS = 4;
// Codex stops reading AGENTS.md here unless config.toml says otherwise.
const CODEX_DOC_MAX_BYTES = 32 * 1024;

function readText(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > FILE_MAX_BYTES) return null;
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function filesUnder(root: string, ends: string, recursive: boolean): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))
      .flatMap((entry) => {
        const path = join(root, entry.name);
        if (entry.isDirectory()) return recursive ? filesUnder(path, ends, true) : [];
        return entry.name.endsWith(ends) ? [path] : [];
      });
  } catch {
    return [];
  }
}

function frontmatterValue(text: string, key: string): string | null {
  const match = frontmatterBlock(text)?.match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, "m"));
  return match ? (match[1] ?? "").replace(/^(["'])(.*)\1$/, "$2") : null;
}

// Files that are AI-DLC's whole; config and doctor treat an edit there as a conflict.
function aidlcFile(path: string): boolean {
  return path !== KIRO_IDE_STEERING &&
    (path === ".claude/CLAUDE.md" || /^\.(?:aidlc|codex)\/onboarding\.md$/.test(path) ||
      /^\.(?:claude|kiro|cursor)\/(?:.*\/)?aidlc[-./]/.test(path));
}

// The lines of the text AI-DLC puts in the files it shares with the project:
// its block of AGENTS.md, the rules every space starts with, and its own rules.
function shippedLines(harnessRoot: string, harnessDir: string): ReadonlySet<string> {
  const data = join(harnessRoot, "tools", "data");
  const texts = [
    readText(join(data, "root-blocks", "agents")),
    ...filesUnder(join(data, "memory-seed"), ".md", true).map(readText),
    agentRules(harnessRoot, harnessDir)?.text ?? null,
  ];
  return new Set(texts.flatMap((text) => (text ?? "").split(/\r?\n/)));
}

// Lines AI-DLC writes around those texts: its markers, and the tags of Kiro's steering copy.
const AIDLC_LINE = /^(?:<!-- (?:BEGIN|END) AI-DLC:|<\/?memory-file\b|<!-- AI-DLC )/;

function withoutFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
}

class Loaded {
  readonly files: InstructionFile[] = [];
  private readonly seen = new Set<string>();

  constructor(readonly projectDir: string, private readonly shipped: ReadonlySet<string>) {}

  /** Counts `path` once, however many ways the tool reaches it. */
  add(path: string, text: string | null = readText(path)): boolean {
    if (text === null) return false;
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      // Counted under the path it was read by.
    }
    if (this.seen.has(real)) return false;
    this.seen.add(real);
    const rel = relative(this.projectDir, path).split(sep).join("/");
    // AI-DLC introduces Kiro's steering copy in words of its own, before the first file.
    const shared = rel === KIRO_IDE_STEERING ? text.slice(text.search(/<memory-file\b|$(?![\s\S])/)) : text;
    const own = aidlcFile(rel) ? [] : shared.split(/(?<=\n)/).filter((line) => {
      const bare = line.replace(/\r?\n$/, "");
      return bare.trim() !== "" && !this.shipped.has(bare) && !AIDLC_LINE.test(bare);
    });
    this.files.push({ path: rel, chars: text.length, own: own.join("").length });
    return true;
  }

  /** `path` and the files its `@path` lines bring in with it. */
  addWithImports(path: string, shown: (text: string) => string = (text) => text, hops = IMPORT_HOPS): void {
    const text = readText(path);
    if (text === null || !this.add(path, shown(text)) || hops === 0) return;
    const prose = shown(text)
      .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?^[ \t]*\1[ \t]*$/gm, "")
      .replace(/`[^`\n]*`/g, "");
    for (const match of prose.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)) {
      const target = (match[1] ?? "").replaceAll("\\ ", " ");
      const imported = resolve(dirname(path), target);
      const rel = relative(this.projectDir, imported);
      if (target.startsWith("~") || rel.startsWith("..") || isAbsolute(rel)) continue;
      this.addWithImports(imported, shown, hops - 1);
    }
  }
}

// Claude Code drops a rule's frontmatter and the HTML comments that stand on lines of their own.
const claudeText = (text: string): string =>
  withoutFrontmatter(text).replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*(?:\r?\n|$)/gm, "");

function claude(loaded: Loaded): void {
  const at = (...parts: string[]): string => join(loaded.projectDir, ...parts);
  for (const path of [at("CLAUDE.md"), at(".claude", "CLAUDE.md"), at("CLAUDE.local.md")]) {
    loaded.addWithImports(path, claudeText);
  }
  // Claude Code reads AGENTS.md itself only where no CLAUDE.md is.
  if (loaded.files.length === 0) {
    for (const path of [at("AGENTS.md"), at(".claude", "AGENTS.md")]) loaded.addWithImports(path, claudeText);
  }
  for (const path of filesUnder(at(".claude", "rules"), ".md", true)) {
    if (frontmatterValue(readText(path) ?? "", "paths") === null) loaded.addWithImports(path, claudeText);
  }
}

function kiroIde(loaded: Loaded): void {
  loaded.add(join(loaded.projectDir, "AGENTS.md"));
  for (const path of filesUnder(join(loaded.projectDir, ".kiro", "steering"), ".md", false)) {
    const text = readText(path);
    if (text !== null && ["always", "", null].includes(frontmatterValue(text, "inclusion"))) loaded.add(path, text);
  }
}

// Kiro CLI on its V2 engine gives a custom agent the files its `resources` name.
function kiroCli(loaded: Loaded): void {
  let resources: unknown;
  try {
    resources = JSON.parse(readText(join(loaded.projectDir, ".kiro", "agents", "aidlc.json")) ?? "{}").resources;
  } catch {
    return;
  }
  for (const resource of Array.isArray(resources) ? resources : []) {
    if (typeof resource === "string" && resource.startsWith("file://")) addPattern(loaded, resource.slice("file://".length));
  }
}

function copilot(loaded: Loaded): void {
  loaded.addWithImports(join(loaded.projectDir, "AGENTS.md"));
  loaded.add(join(loaded.projectDir, ".github", "copilot-instructions.md"));
  for (const path of filesUnder(join(loaded.projectDir, ".github", "instructions"), ".instructions.md", true)) {
    const text = readText(path);
    const globs = frontmatterValue(text ?? "", "applyTo")?.split(",").map((glob) => glob.trim()) ?? [];
    if (globs.some((glob) => glob === "**" || glob === "**/*")) loaded.add(path, text);
  }
}

function codex(loaded: Loaded): void {
  const config = readText(join(loaded.projectDir, ".codex", "config.toml")) ?? "";
  const limit = Number(config.match(/^project_doc_max_bytes[ \t]*=[ \t]*(\d+)/m)?.[1] ?? CODEX_DOC_MAX_BYTES);
  for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
    const text = readText(join(loaded.projectDir, name));
    if (!text?.trim()) continue;
    loaded.add(join(loaded.projectDir, name), Buffer.from(text).subarray(0, limit).toString("utf-8"));
    break;
  }
  // The project's config.toml carries this file's text into every session.
  loaded.add(join(loaded.projectDir, ".codex", "onboarding.md"));
}

function cursor(loaded: Loaded): void {
  loaded.add(join(loaded.projectDir, "AGENTS.md"));
  for (const path of filesUnder(join(loaded.projectDir, ".cursor", "rules"), ".mdc", true)) {
    const text = readText(path);
    if (text !== null && frontmatterValue(text, "alwaysApply") === "true") loaded.add(path, text);
  }
}

function opencode(loaded: Loaded): void {
  if (!loaded.add(join(loaded.projectDir, "AGENTS.md"))) loaded.add(join(loaded.projectDir, "CLAUDE.md"));
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const config = jsoncDocumentValue(readText(join(loaded.projectDir, name)) ?? "") as { instructions?: unknown } | undefined;
    for (const entry of Array.isArray(config?.instructions) ? config.instructions : []) {
      if (typeof entry === "string" && !/^https?:/.test(entry)) addPattern(loaded, entry);
    }
  }
}

function addPattern(loaded: Loaded, pattern: string): void {
  if (isAbsolute(pattern) || pattern.startsWith("~") || pattern.split("/").includes("..")) return;
  if (!/[*?[{]/.test(pattern)) {
    loaded.add(join(loaded.projectDir, pattern));
    return;
  }
  // A pattern that starts with `**` would walk the whole repository.
  if (pattern.startsWith("**")) return;
  try {
    for (const rel of [...new Bun.Glob(pattern).scanSync({ cwd: loaded.projectDir, dot: true })].sort()) {
      loaded.add(join(loaded.projectDir, rel));
    }
  } catch {
    // A folder the pattern names is not there.
  }
}

const READERS: Readonly<Record<ModelHarness, { load: (loaded: Loaded) => void; conditional: string }>> = {
  claude: { load: claude, conditional: "move what only some files need into .claude/rules/ with a `paths:` list" },
  kiro: { load: kiroCli, conditional: "take what only some work needs out of `resources` in .kiro/agents/aidlc.json" },
  "kiro-ide": {
    load: kiroIde,
    conditional: "give a steering file that only some work needs `inclusion: fileMatch`, `auto` or `manual`",
  },
  codex: { load: codex, conditional: "move what only one folder needs into an AGENTS.md in that folder" },
  cursor: { load: cursor, conditional: "give a rule that only some work needs `alwaysApply: false` with `globs` or a `description`" },
  copilot: { load: copilot, conditional: "move what only some files need into .github/instructions/ with a narrower `applyTo`" },
  opencode: { load: opencode, conditional: "take what only some work needs out of `instructions` in opencode.json" },
};

/** The project files the tool `distribution` puts into every chat, largest first. */
export function alwaysOnInstructions(projectDir: string, harnessDir: string, distribution: ModelHarness): InstructionFile[] {
  const loaded = new Loaded(projectDir, shippedLines(join(projectDir, harnessDir), harnessDir));
  READERS[distribution].load(loaded);
  return loaded.files.sort((left, right) => right.chars - left.chars || left.path.localeCompare(right.path));
}

interface InstructionRow {
  pass: boolean;
  severity?: "warn";
  label: string;
  fix?: string;
}

/** One doctor row for each installed tool. A large total is a warning, never a failure. */
export function alwaysOnInstructionChecks(projectDir: string): InstructionRow[] {
  const number = (value: number): string => value.toLocaleString("en-US");
  return discoverProjectHarnesses(projectDir).flatMap((harness): InstructionRow[] => {
    if (!Object.hasOwn(READERS, harness.distribution)) return [];
    const distribution = harness.distribution as ModelHarness;
    const files = alwaysOnInstructions(projectDir, harness.harnessDir, distribution);
    const sum = (key: "chars" | "own"): number => files.reduce((total, file) => total + file[key], 0);
    const own = sum("own");
    const label = `Always-on instructions (${HARNESS_PRODUCT_NAMES[distribution]}): ${number(sum("chars"))} characters ` +
      `in every chat, ${number(own)} of them this project's own`;
    if (own <= ALWAYS_ON_WARN_CHARS) return [{ pass: true, label }];
    const largest = files.filter((file) => file.own > 0).sort((left, right) => right.own - left.own)
      .slice(0, LISTED_FILES).map((file) => `${file.path} (${number(file.own)})`).join(", ");
    return [{
      pass: false,
      severity: "warn",
      label: `${label}; the largest: ${largest}`,
      fix: `to send less, ${READERS[distribution].conditional}`,
    }];
  });
}
