// aidlc-includes.ts: what each harness reads the AI-DLC method from.
//
// The AIDLC method (the layered practice files org/team/project + phase rules)
// lives ONCE at the workspace root under aidlc/spaces/<space>/memory/. Each
// harness pulls it into ambient context through its OWN native include,
// evaluated by the CLI *before* AIDLC's engine runs:
//   - Claude: an @-import stub at <harness>/rules/aidlc.md naming each method file.
//   - Kiro CLI: a `resources` glob in each agents/*.json.
//   - Kiro IDE: an always-included steering file holding the memory text
//     (Kiro IDE does not expand file references in steering; see
//     kiroIdeSteering below).
//   - opencode: the `instructions` glob in the project-root opencode.json.
//   - Cursor: standing + phase read pointers in <harness>/rules/*.mdc.
//   - Antigravity: standing + phase read pointers in <harness>/rules/*.md.
//   - Copilot: @-import lines in AI-DLC's part of the root AGENTS.md.
//   - Codex has no include: the engine hands each step its rules.
//
// Every include but Kiro IDE's (kiroIdeSteering reads the memory files
// themselves) names ONE fixed, git-ignored location,
// aidlc/.aidlc-engine/active-memory/ (ACTIVE_MEMORY_DIR): a copy of the active space's memory files that the
// engine refreshes (refreshActiveMemory) at session start, on a space switch,
// when a specialist is dispatched, and with each step whose rules
// it sends in full. So a space switch changes no tracked file: the committed
// includes are the same for every teammate, and each person's copy follows
// their own gitignored active-space cursor. (Why a copy and not a link: Windows
// cannot portably create links, and Kiro's resources glob does not walk a
// linked root.) The engine's own resolver reads aidlc/spaces/<space>/memory/
// directly and never needs the copy.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  assertProjectionPathHasNoSymlinks,
  jsonEntriesIsSafe,
  KIRO_IDE_STEERING,
  managedBlockIsSafe,
  managedBlockMarkers,
  mergeBlock,
  mergeJsonEntries,
  type ProjectionDescriptor,
  readRootIntegrations,
  type RootIntegration,
  rootBlockPath,
  rootIntegrationTarget,
  unionBlocks,
} from "./aidlc-distribution.ts";
import { keepSetupWrites, type SetupWrite } from "./aidlc-brought-files.ts";
import { activeSpace, isAidlcAgentFile, sessionsDir, writeFileAtomic } from "./aidlc-lib.ts";
import { extractMarkdownSection } from "./aidlc-markdown.ts";
import {
  discoverProjectHarnesses,
  kiroTreeLayout,
  resolveHarnessRoot,
  runtimeHarnessDir,
  runtimeHarnessName,
  workspaceEnginePath,
} from "./aidlc-runtime-paths.ts";

/** Workspace-relative POSIX memory path for a space: `aidlc/spaces/<space>/memory`.
 *  POSIX separators — these strings live in include files read identically on
 *  every OS. */
function spaceMemoryRel(space: string): string {
  return `aidlc/spaces/${space}/memory`;
}

// --- AI-DLC's own rules for every agent ---------------------------------------
//
// One section of the stage protocol: what every agent is told whatever a
// project's memory says (which language to write in, which words stay as they
// are, where a commit goes). It ships with the install, so every update brings
// the current text to every project, whose org.md no update writes. A step
// hands it first in its rules (rulesContentEntries), the engine's copy of
// org.md starts with it, and Kiro IDE's steering carries it in a block of its
// own. A new project's org.md carries the same text at its end for a teammate
// on an older AI-DLC, which reads org.md alone; wherever the section is handed,
// that copy is left out (withoutCarriedAgentRules), and nowhere else.

export const AGENT_RULES_HEADING = "## Rules every agent follows";
const AGENT_RULES_ANCHOR = "#rules-every-agent-follows";
// The note over the copy a new project's org.md carries, for the person who
// opens the file; the bundle drops it with every other comment.
const CARRIED_AGENT_RULES_NOTE =
  "<!-- AI-DLC's rules for its agents, kept here for teammates still on an older AI-DLC. A newer AI-DLC " +
  "brings its own current copy and leaves this one out. Leave it as it is; your own rules go in the sections above. -->";

/** The section, where it was read from, and the label it is handed under: the
 *  protocol's path with the section's anchor, so it never reads as the whole
 *  protocol (which the conductor is told to read once a session). */
export type AgentRules = { rel: string; abs: string; text: string };

/** The section from a stage protocol's text: its heading, then its body, with
 *  LF endings; null when the protocol has no such section. */
export function agentRulesSection(protocol: string): string | null {
  const body = extractMarkdownSection(protocol, AGENT_RULES_HEADING).replace(/\r\n?/g, "\n").trimEnd();
  return body.trim() === "" ? null : `${AGENT_RULES_HEADING}\n${body}\n`;
}

/** The section as the install tree at `root` holds it; `dir` is that tree's
 *  harness folder, for the label. Null when the tree has no stage protocol or
 *  no section: nothing is handed then, and nothing is left out of org.md. */
export function agentRules(root: string, dir: string): AgentRules | null {
  const abs = join(root, "aidlc-common", "protocols", "stage-protocol.md");
  let protocol: string;
  try {
    protocol = readFileSync(abs, "utf-8");
  } catch {
    return null;
  }
  const text = agentRulesSection(protocol);
  return text === null ? null : { rel: `${dir}/aidlc-common/protocols/stage-protocol.md${AGENT_RULES_ANCHOR}`, abs, text };
}

/** The section as the running engine's install holds it. */
export function installedAgentRules(projectDir: string): AgentRules | null {
  try {
    return agentRules(resolveHarnessRoot({ projectDir }), runtimeHarnessDir(projectDir));
  } catch {
    return null;
  }
}

/** The section a chat may hold under `label`: the running install's, or the
 *  tree the label names (Kiro IDE's steering is written from its own tree). */
export function agentRulesUnder(projectDir: string, label: string): AgentRules | null {
  if (!label.endsWith(AGENT_RULES_ANCHOR)) return null;
  const installed = installedAgentRules(projectDir);
  if (installed?.rel === label) return installed;
  const dir = label.slice(0, label.indexOf("/"));
  const tree = dir === "" ? null : agentRules(join(projectDir, dir), dir);
  return tree?.rel === label ? tree : null;
}

/** What the packager writes at the end of a new project's org.md. */
export function carriedAgentRules(section: string): string {
  return `${CARRIED_AGENT_RULES_NOTE}\n\n${section}`;
}

/** `text` (an org.md) without the copy of `section` a new project's org.md
 *  carries. Only an exact copy goes, line endings aside: the section's lines,
 *  followed by nothing but blank lines before the next `##` heading or the end
 *  (a plugin's rules section may follow), together with the note and the blank
 *  line placed with it. Every other line keeps its bytes and its own ending. A
 *  copy the team changed, or wrote a line under, is left in whole. */
export function withoutCarriedAgentRules(text: string, section: string): string {
  const lines = text.split(/(?<=\n)/);
  const bare = (index: number): string => lines[index].replace(/\r?\n$/, "");
  const want = section.replace(/\n$/, "").split("\n");
  for (let at = 0; at + want.length <= lines.length; at++) {
    if (!want.every((line, offset) => bare(at + offset) === line)) continue;
    const end = at + want.length;
    let next = end;
    while (next < lines.length && bare(next).trim() === "") next++;
    if (next < lines.length && !bare(next).startsWith("## ")) return text;
    let start = at;
    if (start >= 2 && bare(start - 1) === "" && bare(start - 2) === CARRIED_AGENT_RULES_NOTE) start -= 2;
    if (start >= 1 && bare(start - 1).trim() === "") start -= 1;
    return [...lines.slice(0, start), ...lines.slice(end)].join("");
  }
  return text;
}

// --- Kiro IDE: the memory text in the always-included steering file ----------
//
// Kiro IDE does not expand `#[[file:...]]` references in steering (measured on
// 1.2.4, #2023): a reference file gives the chat seven literal lines and none of
// the rules. Inline text does reach it, captured once when the chat starts and
// kept through summaries and reloads. So the steering file holds the active
// space's memory TEXT, written here from the memory files (the only source; a
// person edits those, never this file). It is gitignored and written again at
// each session start, on a space switch, and by `next` once the files changed.
// A memory too large to put in every chat keeps the reference form, and the
// engine then sends the rules with each step, as it does on every tool.

export { KIRO_IDE_STEERING };

// The rule layers, in the order the memory resolver applies them; any other
// Markdown file beside them or under phases/ follows, sorted.
const MEMORY_LAYERS = [
  "org.md",
  "team.md",
  "project.md",
  "phases/ideation.md",
  "phases/inception.md",
  "phases/construction.md",
  "phases/operation.md",
];

// Inline text past this size would sit in every chat and every helper's
// context; the reference form is written instead.
const KIRO_IDE_INLINE_MAX_BYTES = 64 * 1024;

const KIRO_IDE_STEERING_HEAD = [
  "---",
  "inclusion: always",
  "---",
  "",
  "# AI-DLC Active Memory",
  "",
];

function memoryLayerFiles(memoryDir: string): string[] {
  const extra = (sub: string): string[] => {
    try {
      return readdirSync(join(memoryDir, sub), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => (sub ? `${sub}/${entry.name}` : entry.name))
        .filter((rel) => !MEMORY_LAYERS.includes(rel))
        .sort();
    } catch {
      return [];
    }
  };
  return [...MEMORY_LAYERS, ...extra(""), ...extra("phases")]
    .filter((rel) => {
      try {
        return lstatSync(join(memoryDir, rel)).isFile();
      } catch {
        return false;
      }
    });
}

function kiroIdeReferenceSteering(space: string): string {
  return [
    ...KIRO_IDE_STEERING_HEAD,
    "The following live workspace files are the active AI-DLC method and policy",
    "layers. They apply to the conductor and delegated agents.",
    "",
    ...MEMORY_LAYERS.map((rel) => `#[[file:${spaceMemoryRel(space)}/${rel}]]`),
    "",
  ].join("\n");
}

/** The memory files of `space` as inline blocks (`<memory-file path="...">`),
 *  with the project-relative path of each; null when the text cannot be put in
 *  a chat (a file that is not UTF-8, a memory too large, or no file at all).
 *  `only` limits it to those files (by their path under memory/). Where org.md
 *  is inlined, AI-DLC's own rules (`rules`) come just before it in a block of
 *  their own, and org.md's block leaves out the copy of them it carries. */
export function inlineMemoryFiles(
  projectDir: string,
  space: string,
  only?: readonly string[],
  rules: AgentRules | null = installedAgentRules(projectDir),
): { parts: string[]; inlined: string[]; bytes: number } | null {
  const rel = spaceMemoryRel(space);
  const memoryDir = join(projectDir, ...rel.split("/"));
  const parts: string[] = [];
  const inlined: string[] = [];
  let bytes = 0;
  const add = (path: string, text: string): boolean => {
    bytes += Buffer.byteLength(text, "utf-8");
    if (bytes > KIRO_IDE_INLINE_MAX_BYTES) return false;
    parts.push(`<memory-file path="${path}">\n${text}${text.endsWith("\n") ? "" : "\n"}</memory-file>\n`);
    inlined.push(path);
    return true;
  };
  for (const file of memoryLayerFiles(memoryDir).filter((name) => only === undefined || only.includes(name))) {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(memoryDir, file)));
    } catch {
      return null;
    }
    if (file === "org.md" && rules !== null) {
      if (!add(rules.rel, rules.text)) return null;
      text = withoutCarriedAgentRules(text, rules.text);
    }
    if (!add(`${rel}/${file}`, text)) return null;
  }
  return inlined.length === 0 ? null : { parts, inlined, bytes };
}

/** The steering file Kiro IDE should hold for `space`, and the memory files
 *  (project-relative) whose exact text it carries. `inlined` is empty when the
 *  text cannot be inlined (a file that is not UTF-8, or a memory too large).
 *  AI-DLC's own rules come from the Kiro tree the file belongs to (`kiroRoot`):
 *  the packager and config write the file into a tree this process does not
 *  run from. */
export function kiroIdeSteering(
  projectDir: string,
  space: string,
  kiroRoot: string = join(projectDir, ".kiro"),
): { text: string; inlined: string[] } {
  const rel = spaceMemoryRel(space);
  const rules = agentRules(kiroRoot, ".kiro");
  const inline = inlineMemoryFiles(projectDir, space, undefined, rules);
  if (inline === null) return { text: kiroIdeReferenceSteering(space), inlined: [] };
  const { parts, inlined } = inline;
  // The first line says where the blocks below come from, AI-DLC's own rules first where they are.
  const source = rules !== null && inlined.includes(rules.rel)
    ? `<!-- AI-DLC writes this file for every chat: first the rules for every agent that come with AI-DLC (from its ` +
      `stage protocol), then your files in ${rel}/. Edit those files for your own rules; this file is replaced. -->`
    : `<!-- AI-DLC writes this file from ${rel}/ for every chat. Do not edit it: edit those files instead. -->`;
  return {
    text: [
      ...KIRO_IDE_STEERING_HEAD,
      source,
      "",
      "The text of each file below is the active AI-DLC method and policy layers. They apply to the",
      "conductor and delegated agents.",
      "",
      parts.join("\n"),
    ].join("\n"),
    inlined,
  };
}

// The tree Kiro IDE (and Kiro CLI v3) runs; the Kiro CLI 2.0 tree shares `.kiro`.
function kiroIdeTree(projectDir: string): boolean {
  try {
    return runtimeHarnessName(projectDir, ".kiro") === "kiro-ide";
  } catch {
    return false;
  }
}

/** Write Kiro IDE's steering file for `space` when it differs from the memory
 *  files now. Returns whether it wrote. A no-op outside the Kiro IDE tree. */
export function refreshKiroIdeSteering(projectDir: string, space: string): boolean {
  if (!kiroIdeTree(projectDir)) return false;
  const path = join(projectDir, ...KIRO_IDE_STEERING.split("/"));
  const { text } = kiroIdeSteering(projectDir, space);
  if (readSafe(path) === text) return false;
  try {
    assertProjectionPathHasNoSymlinks(projectDir, KIRO_IDE_STEERING);
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, text);
    return true;
  } catch {
    // The chat gets the rules with each step instead.
    return false;
  }
}

// The steering file was committed before it carried the memory text. Git keeps
// tracking it after the .gitignore line lands, so every memory edit shows it
// as changed. Asked once per clone.
const TRACKED_STEERING_ASKED = "kiro-ide-steering-tracked-asked";

/** The one line the session start gives the agent when this clone's git still
 *  tracks Kiro IDE's steering file, or "" (also once it was asked, outside the
 *  Kiro IDE tree, or with no git). */
export function trackedKiroIdeSteeringAsk(projectDir: string): string {
  if (!kiroIdeTree(projectDir)) return "";
  const marker = join(sessionsDir(projectDir), TRACKED_STEERING_ASKED);
  if (existsSync(marker)) return "";
  const listed = spawnSync("git", ["ls-files", "--error-unmatch", "--", KIRO_IDE_STEERING], {
    cwd: projectDir,
    stdio: "ignore",
    timeout: 5000,
    windowsHide: true,
  });
  // 0 tracked, 1 not tracked; anything else (no repository yet) asks later.
  if (listed.error || (listed.status !== 0 && listed.status !== 1)) return "";
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileAtomic(marker, `${new Date().toISOString()}\n`);
  } catch {
    // Not asked rather than asked in every chat.
    return "";
  }
  if (listed.status !== 0) return "";
  return "ASK ONCE: after you answer the person's message, ask them this in their language: " +
    `"Your repo tracks ${KIRO_IDE_STEERING}, which AI-DLC now rebuilds for each chat. ` +
    'Do you want me to stop tracking it? Your memory files stay as they are." ' +
    `On yes, run \`git rm --cached -- ${KIRO_IDE_STEERING}\` (the file stays on disk) and say it is done. ` +
    "On no, leave it. Do not ask again.";
}

// --- The copy harness includes read ------------------------------------------

/** Where the harness includes read the active space's method from: a copy of
 *  `aidlc/spaces/<space>/memory/`, git-ignored and refreshed by the engine. */
export const ACTIVE_MEMORY_DIR = "aidlc/.aidlc-engine/active-memory";
/** Where an earlier release's includes read it. Right after `aidlc update`, a
 *  chat already open (no session start yet) runs this release against those
 *  includes, so the copy is written there too until the refresh re-points them. */
export const EARLIER_ACTIVE_MEMORY_DIR = "aidlc/active-memory";

// The file each harness's include is in, as AI-DLC ships it (opencode.json is
// looked up as its integration target).
const INCLUDE_FILES = [".claude/rules/aidlc.md", ".kiro/agents/aidlc.json", "AGENTS.md", ".cursor/rules/aidlc.mdc"];

/** Each copy folder the project's installed includes name, by their text:
 *  this release's, an earlier release's, or both while one harness is
 *  refreshed and another is not; this release's when none names either. */
export function activeMemoryCopyDirs(projectDir: string): string[] {
  const texts = [...INCLUDE_FILES, rootIntegrationTarget(projectDir, "opencode.json")]
    .map((rel) => readSafe(join(projectDir, rel)) ?? "");
  const workers = kiroWorkerResources(projectDir);
  const named = [ACTIVE_MEMORY_DIR, EARLIER_ACTIVE_MEMORY_DIR]
    .filter((dir) => texts.some((text) => text.includes(`${dir}/`)) || workers.includes(`file://${dir}/**/*.md`));
  return named.length > 0 ? named : [ACTIVE_MEMORY_DIR];
}

/** Whether `name` is a Kiro CLI roster worker in `agentsDir`: the shared
 *  delivery hook's installed Markdown roster, plugin personas included, with
 *  the composer exempt. JSON-only helpers are not, even under the aidlc-
 *  prefix. The one test for both the dispatch check and the copy folders. */
export function isKiroRosterWorker(agentsDir: string, name: string): boolean {
  const persona = join(agentsDir, `${name}.md`);
  return /^[a-z0-9][a-z0-9-]*-agent$/.test(name) && name !== "aidlc-composer-agent" &&
    existsSync(persona) && isAidlcAgentFile(persona);
}

// On Kiro CLI's agent-JSON layout every worker preloads the copy through the
// resources of its own agents/<name>.json, and a refresh keeps the files Kiro
// upgraded, so a worker can name another folder than aidlc.json does. Only
// roster workers count (isKiroRosterWorker): a person's own agent reading a
// copy folder does not make AI-DLC manage it. Kiro's `.json.bak` backups, and JSON a move to the Markdown layout left,
// are not read.
function kiroWorkerResources(projectDir: string): string[] {
  if (kiroTreeLayout(join(projectDir, ".kiro")) !== "agent-v1") return [];
  let names: string[];
  try {
    names = readdirSync(join(projectDir, ".kiro", "agents"), { withFileTypes: true })
      // A linked agent file is read where it points, as Kiro reads it.
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .filter((name) => isKiroRosterWorker(join(projectDir, ".kiro", "agents"), name.slice(0, -".json".length)));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const resources: unknown = (JSON.parse(readSafe(join(projectDir, ".kiro", "agents", name)) ?? "{}") as { resources?: unknown }).resources;
      return Array.isArray(resources) ? resources.filter((entry): entry is string => typeof entry === "string") : [];
    } catch {
      return [];
    }
  });
}

/** The copy folder this harness's own include names (its chat reads that one). */
export function chatActiveMemoryCopyDir(projectDir: string, harness: string): string {
  const file = harness === "opencode"
    ? rootIntegrationTarget(projectDir, "opencode.json")
    : { claude: ".claude/rules/aidlc.md", kiro: ".kiro/agents/aidlc.json", copilot: "AGENTS.md", cursor: ".cursor/rules/aidlc.mdc" }[harness];
  const text = file === undefined ? "" : readSafe(join(projectDir, file)) ?? "";
  return text.includes(`${EARLIER_ACTIVE_MEMORY_DIR}/`) ? EARLIER_ACTIVE_MEMORY_DIR : ACTIVE_MEMORY_DIR;
}

function activeMemoryCopyDir(projectDir: string, dir: string = ACTIVE_MEMORY_DIR): string {
  return join(projectDir, ...dir.split("/"));
}

function spaceMemoryDir(projectDir: string, space: string): string {
  return join(projectDir, ...spaceMemoryRel(space).split("/"));
}

const COPY_HEADER_START = "<!-- AI-DLC keeps this copy in step with ";

// A file AI-DLC copied: its first line is the copy header.
function isCopiedFile(path: string): boolean {
  return (utf8Text(path) ?? "").startsWith(COPY_HEADER_START);
}

/** The first line of every copied file: the file to edit, so an edit made in
 *  the copy (by a person, or an agent that found it through an include path) is
 *  never lost without notice; the next refresh replaces the copy. */
export function activeMemoryCopyHeader(space: string, rel: string): string {
  return `${COPY_HEADER_START}${spaceMemoryRel(space)}/${rel}. Edit that file; this copy is replaced. -->\n`;
}

// A file's text, or null when it is not UTF-8 (then it is not copied).
function utf8Text(path: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return null;
  }
}

// org.md's copy starts with AI-DLC's own rules, so every include that reads it
// (Claude Code's import, Copilot's lines, Cursor's rule, Kiro CLI's and
// opencode's globs) holds them, in a project of any age; its first line says
// so, in words that still start as every copy's first line does.
function copiedText(projectDir: string, space: string, rel: string): string | null {
  const text = utf8Text(join(spaceMemoryDir(projectDir, space), rel));
  if (text === null) return null;
  const rules = rel === "org.md" ? installedAgentRules(projectDir) : null;
  if (rules === null) return `${activeMemoryCopyHeader(space, rel)}${text}`;
  return `${COPY_HEADER_START}${spaceMemoryRel(space)}/org.md: first its own rules for its agents, then that file. ` +
    `Edit that file for your own rules; this copy is replaced. -->\n${rules.text}\n${withoutCarriedAgentRules(text, rules.text)}`;
}

/** The copy's files that are not the memory files of `space` now, by their path
 *  under memory/: missing or different ones (the header line included), and ones
 *  the space no longer has, except, in the earlier folder, a person's own file
 *  AI-DLC did not copy there. Empty when the copy is current. */
export function activeMemoryCopyDrift(projectDir: string, space: string, dir: string = ACTIVE_MEMORY_DIR): string[] {
  const source = spaceMemoryDir(projectDir, space);
  const copy = activeMemoryCopyDir(projectDir, dir);
  const wanted = memoryLayerFiles(source).filter((rel) => utf8Text(join(source, rel)) !== null);
  return [
    ...wanted.filter((rel) => utf8Text(join(copy, rel)) !== copiedText(projectDir, space, rel)),
    // The earlier folder can hold a person's own files beside the copy: one
    // the space does not have and AI-DLC did not copy is theirs, left as it is.
    ...memoryLayerFiles(copy).filter((rel) =>
      !wanted.includes(rel) && (dir !== EARLIER_ACTIVE_MEMORY_DIR || isCopiedFile(join(copy, rel)))
    ),
  ];
}

/** Write the memory files of `space` into the copy, file by file, and remove
 *  copied files the space no longer has. Returns whether anything changed.
 *  Best effort: a file that cannot be copied leaves the chat to the rules the
 *  engine sends with each step, and never a write through a link. */
export function refreshActiveMemoryCopy(projectDir: string, space: string): boolean {
  const dirs = activeMemoryCopyDirs(projectDir);
  let changed = dirs.includes(EARLIER_ACTIVE_MEMORY_DIR) ? false : removeEarlierActiveMemoryCopy(projectDir);
  for (const dir of dirs) {
    // The engine folder and its .gitignore come first, and only where aidlc/ is:
    // a folder with no project in it (the doctor runs anywhere) gets nothing.
    if (dir === ACTIVE_MEMORY_DIR) workspaceEnginePath(projectDir);
    if (writeActiveMemoryCopy(projectDir, space, dir)) changed = true;
  }
  return changed;
}

// The earlier release's copy once no include names it: only files AI-DLC wrote
// there (their first line is the copy header), then each emptied folder.
function removeEarlierActiveMemoryCopy(projectDir: string): boolean {
  const copy = activeMemoryCopyDir(projectDir, EARLIER_ACTIVE_MEMORY_DIR);
  if (!lstatSync(copy, { throwIfNoEntry: false })?.isDirectory()) return false;
  let removed = false;
  for (const rel of memoryLayerFiles(copy)) {
    if (!isCopiedFile(join(copy, rel))) continue;
    try {
      rmSync(join(copy, rel));
      removed = true;
    } catch {
      // Tried again at the next refresh.
    }
  }
  for (const folder of [join(copy, "phases"), copy]) {
    try {
      rmdirSync(folder);
      removed = true;
    } catch {
      // Not empty, or not there.
    }
  }
  return removed;
}

function writeActiveMemoryCopy(projectDir: string, space: string, dir: string): boolean {
  const drift = activeMemoryCopyDrift(projectDir, space, dir);
  if (drift.length === 0) return false;
  const copy = activeMemoryCopyDir(projectDir, dir);
  let changed = false;
  for (const rel of drift) {
    const target = join(copy, rel);
    // A person's own file in the earlier folder under a rule's name is theirs:
    // never replaced (the chat reads it until they move it).
    if (dir === EARLIER_ACTIVE_MEMORY_DIR && existsSync(target) && !isCopiedFile(target)) continue;
    try {
      assertProjectionPathHasNoSymlinks(projectDir, `${dir}/${rel}`);
      const text = copiedText(projectDir, space, rel);
      if (text === null) {
        rmSync(target, { force: true });
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileAtomic(target, text);
      }
      changed = true;
    } catch {
      // This file stays as it was.
    }
  }
  return changed;
}

/** Bring what the harnesses read for `space` up to date: the memory copy, and
 *  on the Kiro IDE tree the steering file that carries the memory text.
 *  Returns the workspace-relative paths written. `space` omitted means the
 *  active-space cursor (cursorless: `default`). */
export function refreshActiveMemory(projectDir: string, space?: string): string[] {
  const sp = space ?? activeSpace(projectDir);
  const written: string[] = [];
  if (refreshActiveMemoryCopy(projectDir, sp)) written.push(...activeMemoryCopyDirs(projectDir));
  if (refreshKiroIdeSteering(projectDir, sp)) written.push(KIRO_IDE_STEERING);
  return written;
}

function readSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

// --- AI-DLC's part of the team's root files ---------------------------------
//
// A copy runtime leaves the team's .gitignore and AGENTS.md out (a copy would
// replace them) and ships AI-DLC's part of each in root-blocks. Where config
// never ran (no harness in the project has its install record), this adds that
// part with config's own rule, at the same two moments as the includes: where
// mergeBlock puts it, or as the whole file when there is none. A part that is
// exactly what a release shipped is brought up to date; a part the team
// changed, and every file config or the Cursor installer manages, is left as
// it is. Best-effort: a file that cannot be read or merged is skipped, never
// corrupted, and nothing outside the project is read or written.
export function addRootBlocks(projectDir: string): string[] {
  const written: string[] = [];
  // What these writes did to each file, kept as config keeps its own, so the
  // build's approval does not count them as the build's (keepSetupWrites).
  const setupWrites: SetupWrite[] = [];
  const { blocks, entries } = aidlcRootParts(projectDir);
  for (const [path, part] of blocks) {
    if (part.configured) continue;
    const target = join(projectDir, path);
    let current = "";
    let present = false;
    try {
      assertProjectionPathHasNoSymlinks(projectDir, path);
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) continue;
      if (stat) {
        const bytes = readFileSync(target);
        current = bytes.toString("utf-8");
        if (!Buffer.from(current, "utf-8").equals(bytes)) continue;
        present = true;
      }
    } catch {
      continue;
    }
    // A file the Cursor installer manages already holds AI-DLC's part, under
    // that installer's own markers; it stays the installer's to update.
    if (/^(?:# |<!-- )BEGIN AIDLC [A-Z]+/m.test(current)) continue;
    const merged = mergeBlock(path, current, part.shipped, part.marker, part.legacy);
    if (merged.error || merged.value === undefined || merged.value === current) continue;
    if (merged.currentHash && !merged.currentBlockShipped) continue;
    try {
      assertProjectionPathHasNoSymlinks(projectDir, path);
      writeFileAtomic(target, merged.value);
      written.push(path);
      setupWrites.push({ path, found: present ? Buffer.from(current, "utf-8") : null, left: Buffer.from(merged.value, "utf-8") });
    } catch {
      // Leave the file as it was; the next session or config tries again.
    }
  }
  keepSetupWrites(projectDir, setupWrites, false);
  for (const [key, part] of entries) {
    if (part.configured) continue;
    // The team's file (the opencode.jsonc a team keeps, for opencode.json).
    const path = rootIntegrationTarget(projectDir, key);
    const target = join(projectDir, path);
    let current = "";
    try {
      assertProjectionPathHasNoSymlinks(projectDir, path);
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > MAX_ENTRY_FILE_BYTES)) continue;
      if (stat) {
        const bytes = readFileSync(target);
        current = bytes.toString("utf-8");
        if (!Buffer.from(current, "utf-8").equals(bytes)) continue;
      }
    } catch {
      continue;
    }
    // With no record, only entries that name AI-DLC's own folders are read
    // as AI-DLC's; the team's keys and values stay theirs.
    const merged = mergeJsonEntries(current, part.text, { kind: "none" });
    if ("conflict" in merged || merged.text === current) continue;
    try {
      assertProjectionPathHasNoSymlinks(projectDir, path);
      writeFileAtomic(target, merged.text);
      written.push(path);
    } catch {
      // Leave the file as it was; the next session or config tries again.
    }
  }
  dropOwnWorkingFilesIgnore(projectDir);
  return written;
}

// While the lead's plan has not reached a teammate's clone (leadsPlanNotHere),
// AI-DLC's part of the root .gitignore is not written there, as the lead's
// share may bring that file. AI-DLC's own working files then keep out of git
// by a file of their own in aidlc/: the aidlc/ entries of that part, anchored
// there, and the file itself. It hides only what the root part hides, so the
// teammate's own record shows and commits as anywhere; a file already there is
// left as it is, and dropOwnWorkingFilesIgnore removes this one once the root
// part is in.
const OWN_WORKING_FILES_IGNORE = "aidlc/.gitignore";

function ownWorkingFilesIgnoreText(shipped: string): string | null {
  const entries = shipped.split(/\r?\n/)
    .map((line) => /^(?:\*\*\/)?aidlc\/(\S.*)$/.exec(line.trim())?.[1])
    .filter((entry): entry is string => entry !== undefined);
  return entries.length === 0
    ? null
    : `# AI-DLC: its own working files here\n${[...entries, ".gitignore"].map((entry) => `/${entry}`).join("\n")}\n`;
}

export function ignoreOwnWorkingFiles(projectDir: string): void {
  const text = ownWorkingFilesIgnoreText(aidlcRootParts(projectDir).blocks.get(".gitignore")?.shipped ?? "");
  if (text === null) return;
  const target = join(projectDir, ...OWN_WORKING_FILES_IGNORE.split("/"));
  try {
    assertProjectionPathHasNoSymlinks(projectDir, OWN_WORKING_FILES_IGNORE);
    if (lstatSync(target, { throwIfNoEntry: false })) return;
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, text);
  } catch {
    // Unwritten: git shows these files until the plan is here and the root part is written.
  }
}

// Once AI-DLC's part is in the root .gitignore (written here, or brought by a
// pull), the file ignoreOwnWorkingFiles wrote has done its work: it is removed
// while it holds exactly what that wrote, so the root file's rules, the team's
// own among them, reach these paths again. A file anyone changed stays.
export function dropOwnWorkingFilesIgnore(projectDir: string): void {
  const target = join(projectDir, ...OWN_WORKING_FILES_IGNORE.split("/"));
  try {
    if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) return;
    const part = aidlcRootParts(projectDir).blocks.get(".gitignore");
    if (!part) return;
    const { begin, end } = managedBlockMarkers(".gitignore", part.marker);
    const root = readSafe(join(projectDir, ".gitignore")) ?? "";
    if (!root.includes(begin) || !root.includes(end)) return;
    if (readSafe(target) !== ownWorkingFilesIgnoreText(part.shipped)) return;
    assertProjectionPathHasNoSymlinks(projectDir, OWN_WORKING_FILES_IGNORE);
    rmSync(target);
  } catch {
    // Kept: it hides only what the root part hides.
  }
}

// AI-DLC's part of each root file it shares with the team, as this project's
// harnesses ship it in root-blocks: a managed block (the shipped text, its
// marker, the whole-file hashes of earlier releases) or a JSON file's entries,
// keyed by the root file, and whether config ran for it (then config keeps
// it). addRootBlocks writes them; publish and land read them to tell AI-DLC's
// own write from the person's change.
export interface AidlcRootParts {
  blocks: Map<string, { shipped: string; marker: string; legacy: string[]; configured: boolean }>;
  entries: Map<string, { text: string; configured: boolean }>;
}

export function aidlcRootParts(projectDir: string): AidlcRootParts {
  const parts = new Map<string, {
    integration: RootIntegration;
    contributors: Array<{ distribution: string; text: string }>;
    legacy: Set<string>;
    configured: boolean;
  }>();
  // AI-DLC's part of a team's JSON file (opencode.json), from root-blocks.
  const entryParts = new Map<string, { distribution: string; text: string; configured: boolean }>();
  let harnesses: ReturnType<typeof discoverProjectHarnesses>;
  try {
    harnesses = discoverProjectHarnesses(projectDir);
  } catch {
    return { blocks: new Map(), entries: new Map() };
  }
  for (const harness of harnesses) {
    const data = join(harness.root, "tools", "data");
    let descriptor: ProjectionDescriptor;
    try {
      descriptor = JSON.parse(readFileSync(join(data, "aidlc-projection.json"), "utf-8")) as ProjectionDescriptor;
      if (descriptor.harnessDir !== harness.harnessDir || descriptor.distribution !== harness.distribution) continue;
    } catch {
      continue;
    }
    const configured = existsSync(join(data, "aidlc-manifest.json"));
    const integrations = readRootIntegrations(descriptor.rootIntegrations);
    for (const integration of (Array.isArray(integrations) ? integrations : []) as RootIntegration[]) {
      if (integration?.policy === "json-entries" && jsonEntriesIsSafe(integration)) {
        const partPath = rootBlockPath(harness.root, integration);
        try {
          assertProjectionPathHasNoSymlinks(projectDir, relative(projectDir, partPath).split(sep).join("/"));
        } catch {
          continue;
        }
        const text = readSafe(partPath);
        const known = entryParts.get(integration.path);
        if (text !== null && (!known || harness.distribution.localeCompare(known.distribution) < 0)) {
          entryParts.set(integration.path, { distribution: harness.distribution, text, configured: configured || Boolean(known?.configured) });
        } else if (known) {
          known.configured ||= configured;
        }
        continue;
      }
      // Config's own check on a managed block: a path inside the project and a
      // plain marker, and no symlink on the way to the copy in root-blocks.
      if (integration?.policy !== "managed-block" || !managedBlockIsSafe(integration)) continue;
      const blockPath = rootBlockPath(harness.root, integration);
      try {
        assertProjectionPathHasNoSymlinks(projectDir, relative(projectDir, blockPath).split(sep).join("/"));
      } catch {
        continue;
      }
      const text = readSafe(blockPath);
      if (text === null) continue;
      const part = parts.get(integration.path) ?? {
        integration,
        contributors: [],
        legacy: new Set<string>(),
        configured: false,
      };
      part.contributors.push({ distribution: harness.distribution, text });
      for (const hash of integration.legacySignatures?.wholeFileHashes ?? []) part.legacy.add(hash);
      part.configured ||= configured;
      parts.set(integration.path, part);
    }
  }
  const blocks: AidlcRootParts["blocks"] = new Map();
  for (const [path, part] of parts) {
    blocks.set(path, {
      shipped: part.integration.shared === "union"
        ? unionBlocks(part.contributors)
        : [...part.contributors].sort((left, right) => left.distribution.localeCompare(right.distribution))[0].text,
      marker: part.integration.marker || basename(path),
      legacy: [...part.legacy],
      configured: part.configured,
    });
  }
  return { blocks, entries: entryParts };
}

// A team settings file this large is not one AI-DLC adds its part to at session start.
const MAX_ENTRY_FILE_BYTES = 1024 * 1024;
