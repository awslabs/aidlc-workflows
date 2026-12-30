// The inline context roster: the persona and shipped knowledge files the
// conductor must read for a stage. The orchestrator names them in a run-stage
// directive's inline_context_paths; doctor probes the same roster against
// ignore rules that would deny those reads, so both answer from one source.

import {
  closeSync,
  constants as fsConstants,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join, relative } from "node:path";
import type { GraphStage } from "./aidlc-graph.ts";
import { errorMessage, isPluginEnabled, toPosix } from "./aidlc-lib.ts";

// Knowledge remains path-loaded until the future retrieval layer lands. We do
// a cheap read preflight so an unreadable file produces an actionable warning
// instead of a path the conductor cannot use.
function assertReadableUtf8(path: string): void {
  assertRegularFile(path);
  const bytes = readFileSync(path);
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// The roster's files are regular files; a symlink counts when its target is
// one. A symlink to a FIFO or a device would block a read or exhaust memory.
export function assertRegularFile(path: string): void {
  if (!statSync(path).isFile()) throw new Error("not a regular file");
}

// `preflight` throws for a file the roster must skip. The engine's default reads
// it as UTF-8; doctor passes `assertRegularFile`, a stat-only check, so it
// never reads a checkout's files.
export function markdownFilesUnder(
  absDir: string,
  relativeDir: string,
  warnings: string[],
  preflight: (path: string) => void = assertReadableUtf8,
): Array<{ abs: string; rel: string }> {
  if (!existsSync(absDir)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch (e) {
    warnings.push(
      `Warning: optional persona/knowledge directory "${toPosix(relativeDir)}" is unreadable (${errorMessage(e)}). ` +
        "Fix the directory or its permissions; this stage will continue without that context.",
    );
    return [];
  }
  const files: Array<{ abs: string; rel: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const absPath = join(absDir, entry.name);
    const relativePath = toPosix(join(relativeDir, entry.name));
    if (entry.isDirectory()) {
      files.push(...markdownFilesUnder(absPath, relativePath, warnings, preflight));
    } else if (
      (entry.isFile() || entry.isSymbolicLink()) &&
      entry.name.endsWith(".md")
    ) {
      try {
        preflight(absPath);
      } catch (e) {
        warnings.push(
          `Warning: optional persona/knowledge file "${relativePath}" is unreadable or invalid UTF-8 (${errorMessage(e)}). ` +
            "Fix the file, encoding, or permissions; this stage will continue without that context.",
        );
        continue;
      }
      files.push({ abs: absPath, rel: relativePath });
    }
  }
  return files;
}

// The agents whose persona + knowledge the CONDUCTOR itself must hold for a
// stage: lead + supports on inline stages, lead only on a mob (supports are
// dispatched), none on fully-dispatched subagent/pipeline topologies. Shared
// by the roster builder and the deliver-once derivation so both agree on
// "who is inline here".
export function inlineAgentsFor(node: GraphStage): string[] {
  const inlineAgents = node.mode === "inline"
    ? [node.lead_agent, ...(node.support_agents ?? [])]
    : node.mode === "mob"
      ? [node.lead_agent]
      : [];
  return [...new Set(inlineAgents)].filter((agent) => agent !== "orchestrator");
}

// Conductor-owned context is a concrete file roster, not an instruction inferred
// from lead/support names. Inline stages load lead + supports; mob stages keep the
// lead inline but dispatch every support, so only the lead belongs in this roster.
// Fully-dispatched subagent/pipeline stages carry no inline context.
//
// Returns {abs, rel, agent} entries: `rel` is the display path the directive
// names, `abs` where the file lives, `agent` the roster member the file
// belongs to (null for the aidlc-shared tree, which belongs to every agent) -
// the deliver-once derivation filters on it. inlineContextPaths below is the
// path-only projection the directive's roster field carries.
// `persona` marks a persona file, which the roster lists before any knowledge;
// `methodology` the shipped knowledge, which it lists last.
export type InlineContextEntry = { abs: string; rel: string; agent: string | null; persona?: true; methodology?: true };
type PluginKnowledgeOwners = ReadonlyMap<string, ReadonlySet<string>>;

// Minimal scopes still load every active-space rule, persona, stage file,
// consume, and user/team knowledge file. The only pruning here is shipped
// framework knowledge whose subject belongs to another stage. Standard and
// Comprehensive depth keep the full methodology roster.
const MINIMAL_INLINE_KNOWLEDGE: Readonly<
  Record<string, Readonly<Record<string, ReadonlySet<string>>>>
> = {
  "intent-capture": {
    "aidlc-shared": new Set([
      "ai-dlc-principles.md",
      "rules-reading.md",
      "verification.md",
    ]),
    "aidlc-product-agent": new Set([
      "requirements-elicitation.md",
      "requirements-guide.md",
    ]),
    "aidlc-architect-agent": new Set(["architecture-guide.md"]),
  },
  "requirements-analysis": {
    "aidlc-shared": new Set([
      "ai-dlc-principles.md",
      "brownfield.md",
      "rules-reading.md",
      "verification.md",
    ]),
    "aidlc-product-agent": new Set([
      "requirements-elicitation.md",
      "requirements-guide.md",
    ]),
  },
};

// The stages that check whether they have anything to deploy or observe before
// the shipped methodology is read: each skips when there is nothing, a call its
// own steps make from the project's files, and its methodology serves only a
// stage that goes on. The team's knowledge and the support personas are still
// read first, since the team's word can be what says there is a target;
// knowledge a plugin adds to the agent's folder waits with the methodology. A list
// here rather than a stage key: a copy on 2.8.0 to 2.11.0 refreshes with its
// own validator, which stops on a stage key it does not know.
export const APPLIES_BEFORE_METHODOLOGY: ReadonlySet<string> = new Set([
  "deployment-pipeline",
  "deployment-execution",
  "observability-setup",
]);

const SHIPPED_INLINE_KNOWLEDGE: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  "aidlc-shared": new Set([
    "adding-a-repo.md",
    "ai-dlc-principles.md",
    "brownfield.md",
    "rules-reading.md",
    "verification.md",
  ]),
  "aidlc-product-agent": new Set([
    "corner-checklist.md",
    "market-research-methods.md",
    "prioritization-frameworks.md",
    "product-guide.md",
    "requirements-elicitation.md",
    "requirements-guide.md",
    "user-story-patterns.md",
  ]),
  "aidlc-architect-agent": new Set([
    "adr-template.md",
    "architecture-guide.md",
    "architecture-patterns.md",
    "ddd-patterns.md",
    "functional-design-guide.md",
    "nfr-design-guide.md",
    "nfr-design-patterns.md",
    "nfr-requirements-guide.md",
  ]),
};

// The shipped reference docs for formats the engine itself writes: the audit
// taxonomy, the worktree info schema, and the state, memory and knowledge
// README templates. They ship beside the methodology but never join a roster,
// at any depth: each place that needs one names it by path and the agent reads
// it there. A dispatched agent's knowledge preflight leaves them out the same way.
export const SHIPPED_FORMAT_DOCS: ReadonlySet<string> = new Set([
  "audit-format.md",
  "knowledge-readme-template.md",
  "memory-template.md",
  "state-template.md",
  "worktree-info-schema.md",
]);

// The shared folder as a dispatched agent's preflight names it.
export function sharedKnowledgeWithoutFormatDocs(harnessDir: string): string {
  const docs = [...SHIPPED_FORMAT_DOCS].map((doc) => `\`${doc}\``);
  return `\`${harnessDir}/knowledge/aidlc-shared/\` (all but its format references ` +
    `${docs.slice(0, -1).join(", ")} and ${docs[docs.length - 1]}: a step that needs one names it)`;
}

// How a Kiro helper finds and reads the files the preflight names, shared by the
// packager and the plugin builder. The preflight names folders, and when a
// helper lists them with a shell line, Kiro can ask the person to approve it.
export function kiroKnowledgePreflightClause(harnessDir: string): string {
  if (harnessDir !== ".kiro") return "";
  return (
    `To find them, list each of these folders with your file tool, one folder per call, and any folder inside one ` +
    `the same way; a folder that is not there has nothing to load, and a shell line that lists, searches or reads them ` +
    `can stop and ask the person to approve it. ` +
    `Kiro shows only part of a long file: read each one with your file tool in parts of at most 200 lines ` +
    `(offset and limit), from the first line to the last; a read that comes back cut short is not all of it. `
  );
}

// Roster metadata read from a checkout (compiled graph, selection, ownership
// records): only a regular file that is not a symlink and fits the cap. A FIFO,
// device, symlink, or oversized file yields null instead of blocking or
// exhausting the reader; O_NOFOLLOW and O_NONBLOCK, where the platform has
// them, close the gap between the lstat and the open.
export function readBoundedRegularFile(path: string, maxBytes: number): string | null {
  try {
    if (!lstatSync(path).isFile()) return null;
  } catch {
    return null;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    // Read at most one byte past the size fstat reported: a file that grows
    // while it is read is rejected instead of read past the cap.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const read = readSync(fd, buffer, length, buffer.byteLength - length, length);
      if (read === 0) break;
      length += read;
    }
    return length > stat.size ? null : buffer.subarray(0, length).toString("utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A directive's inline_context_paths is capped by serialized size; paths past
// the cap are omitted (the orchestrator warns) and never sent to the agent.
export const INLINE_CONTEXT_PATHS_MAX_BYTES = 8 * 1024;

// The one line the person reads when optional persona or knowledge files did
// not fit the list: about their work, with no field name and no byte cap.
export function omittedContextWarning(_omitted: number): string {
  return "Some of this step's optional reference files were left out to fit; the work goes on without them.";
}

export function capInlineContextPaths(allPaths: readonly string[]): { paths: string[]; omitted: number } {
  const paths: string[] = [];
  for (const path of allPaths) {
    const candidate = [...paths, path];
    if (Buffer.byteLength(JSON.stringify(candidate), "utf-8") > INLINE_CONTEXT_PATHS_MAX_BYTES) break;
    paths.push(path);
  }
  return { paths, omitted: allPaths.length - paths.length };
}

const PLUGIN_FILES_RECORD_MAX_BYTES = 1024 * 1024;

function pluginKnowledgeOwners(
  harnessRoot: string,
  warnings: string[],
): PluginKnowledgeOwners {
  const dataDir = join(harnessRoot, "tools", "data");
  if (!existsSync(dataDir)) return new Map();
  const owners = new Map<string, Set<string>>();
  let files: string[];
  try {
    files = readdirSync(dataDir)
      .filter((name) =>
        name.startsWith("plugin-files-") && name.endsWith(".json")
      )
      .sort();
  } catch (e) {
    warnings.push(
      `Warning: plugin knowledge ownership data "${toPosix(dataDir)}" is unreadable (${errorMessage(e)}). ` +
        "Minimal context will continue without plugin provenance.",
    );
    return owners;
  }
  for (const name of files) {
    const path = join(dataDir, name);
    try {
      const text = readBoundedRegularFile(path, PLUGIN_FILES_RECORD_MAX_BYTES);
      if (text === null) throw new Error("not a regular file of at most 1 MiB");
      const parsed = JSON.parse(text) as {
        schema_version?: unknown;
        plugin?: unknown;
        knowledge?: unknown;
      };
      if (
        parsed.schema_version !== 1 ||
        typeof parsed.plugin !== "string" ||
        !Array.isArray(parsed.knowledge)
      ) {
        throw new Error("expected schema_version 1, plugin, and knowledge[]");
      }
      for (const value of parsed.knowledge) {
        if (
          typeof value !== "string" ||
          value.length === 0 ||
          value.startsWith("/") ||
          value.split("/").includes("..")
        ) {
          throw new Error("knowledge paths must be relative path segments");
        }
        const rel = toPosix(join("knowledge", value));
        const pathOwners = owners.get(rel) ?? new Set<string>();
        pathOwners.add(parsed.plugin);
        owners.set(rel, pathOwners);
      }
    } catch (e) {
      warnings.push(
        `Warning: plugin knowledge ownership file "${toPosix(path)}" is invalid (${errorMessage(e)}). ` +
          "Re-run plugin composition before relying on Minimal context pruning.",
      );
    }
  }
  return owners;
}

function selectShippedInlineKnowledge(
  files: Array<{ abs: string; rel: string }>,
  stage: string,
  owner: string,
  depth: string | null,
  harnessRoot: string,
  pluginOwners: PluginKnowledgeOwners,
): Array<{ abs: string; rel: string }> {
  if (depth?.trim().toLowerCase() !== "minimal") return files;
  const selected = MINIMAL_INLINE_KNOWLEDGE[stage]?.[owner];
  if (!selected) return files;
  const shipped = SHIPPED_INLINE_KNOWLEDGE[owner];
  return files.filter((file) => {
    const harnessRelative = toPosix(relative(harnessRoot, file.abs));
    const pathOwners = pluginOwners.get(harnessRelative);
    if (pathOwners) {
      return [...pathOwners].some((plugin) => isPluginEnabled(plugin));
    }
    const ownerRelative = toPosix(relative(
      join(harnessRoot, "knowledge", owner),
      file.abs,
    ));
    return shipped?.has(ownerRelative) !== true ||
      selected.has(ownerRelative);
  });
}

// The persona and shipped knowledge files the conductor must hold for a stage,
// under an explicit harness root: `harnessRoot` is where the files live and
// `harnessPrefix` the display prefix a directive names them by. Depth "minimal"
// prunes shipped knowledge that belongs to another stage; any other depth keeps
// the full methodology roster. No depth carries the format docs. The
// orchestrator adds user/team knowledge on top.
export function shippedInlineContextEntries(
  node: GraphStage,
  harnessRoot: string,
  harnessPrefix: string,
  warnings: string[] = [],
  depth: string | null = null,
  preflight: (path: string) => void = assertReadableUtf8,
): InlineContextEntry[] {
  const agents = inlineAgentsFor(node);
  if (agents.length === 0) return [];
  const entries: InlineContextEntry[] = [];
  // Ownership records only steer Minimal pruning, so other depths skip reading them.
  const pluginOwners: PluginKnowledgeOwners = depth?.trim().toLowerCase() === "minimal"
    ? pluginKnowledgeOwners(harnessRoot, warnings)
    : new Map();

  for (const agent of agents) {
    // Where the agent file carries the harness's dispatch fields (Kiro IDE's
    // tool permissions), the persona without them ships as a copy: read that.
    const folder = existsSync(join(harnessRoot, "aidlc-common", "personas", `${agent}.md`))
      ? ["aidlc-common", "personas"]
      : ["agents"];
    const persona = join(harnessRoot, ...folder, `${agent}.md`);
    const rel = toPosix(join(harnessPrefix, ...folder, `${agent}.md`));
    if (!existsSync(persona)) {
      warnings.push(
        `Warning: optional persona/knowledge file "${rel}" is missing. ` +
          "Restore the file; this stage will continue without that context.",
      );
      continue;
    }
    try {
      preflight(persona);
    } catch (e) {
      warnings.push(
        `Warning: optional persona/knowledge file "${rel}" is unreadable or invalid UTF-8 (${errorMessage(e)}). ` +
          "Fix the file, encoding, or permissions; this stage will continue without that context.",
      );
      continue;
    }
    entries.push({
      abs: persona,
      rel,
      agent,
      persona: true,
    });
  }
  const sharedRoot = join(harnessRoot, "knowledge", "aidlc-shared");
  entries.push(
    ...selectShippedInlineKnowledge(
      markdownFilesUnder(
        sharedRoot,
        join(harnessPrefix, "knowledge", "aidlc-shared"),
        warnings,
        preflight,
      ).filter((file) => !SHIPPED_FORMAT_DOCS.has(toPosix(relative(sharedRoot, file.abs)))),
      node.slug,
      "aidlc-shared",
      depth,
      harnessRoot,
      pluginOwners,
    ).map((f) => ({ ...f, agent: null })),
  );
  for (const agent of agents) {
    entries.push(
      ...selectShippedInlineKnowledge(
        markdownFilesUnder(
          join(harnessRoot, "knowledge", agent),
          join(harnessPrefix, "knowledge", agent),
          warnings,
          preflight,
        ),
        node.slug,
        agent,
        depth,
        harnessRoot,
        pluginOwners,
      ).map((f) => ({ ...f, agent })),
    );
  }

  return entries;
}
