// Shared resolution for required stage-rule content.
//
// The orchestration engine uses this module to transport rules through bounded
// load-steering directives. Dispatch hooks use the same resolver when they
// attach the exact bundle to a subagent brief, so the conductor-to-worker hop
// cannot drift from the engine-to-conductor hop.

import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  anyIntentRecordExists,
  DEFAULT_SPACE,
  resolveWorkflowSelection,
  toPosix,
} from "./aidlc-lib.ts";
import { aidlcInvocation, entrySkillInvocation, runtimeHarnessName, typedHarnessName } from "./aidlc-runtime-paths.ts";
import {
  copyFrameworkPhaseRules,
  frameworkMemorySeedDir,
  type GraphStage,
  memoryDirFor,
} from "./aidlc-graph.ts";
import { withoutCommentBlocks } from "./aidlc-markdown.ts";

// `seed`: the framework's copy of a phase rule file, for a space that may lack
// its own (see restoreSpacePhaseRules).
export type RuleEntry = { rel: string; abs: string; seed?: string };
export type RuleContent = { path: string; text: string };

// These are explanatory preambles in the shipped empty team/project templates,
// not policy, in today's wording and the earlier one a team's own files keep.
// Match exact lines so any authored blockquote remains substantive.
const TEMPLATE_PREAMBLE_LINES = new Set([
  "> This team's affirmed practices and corrections. Loaded after `org.md` as",
  "> strict-additive guidance; contradictions with broader policy are rejected.",
  "> strict-additive guidance.",
  "> Populated by the practices-discovery affirmation gate. Edit at the gate,",
  "> not directly.",
  "> Project-specific specialisation and corrections. Loaded after `org.md` and",
  "> `team.md` as strict-additive guidance; contradictions with broader policy",
  "> are rejected. Populated by practices-discovery and the self-learning loop.",
  "> `team.md` as strict-additive guidance.",
  "> Populated by practices-discovery and the self-learning loop.",
  ">",
  "> Use sparingly: most teams don't need a project layer. Reach for it",
  "> only when this specific project needs stable, durable guidance beyond the",
  "> team practice (for example, package-specific release checks or an additional",
  "> regression suite for a legacy component).",
]);

// A rule template is substantive once a body line is left after its comment
// blocks go (withoutCommentBlocks, by the Markdown reader's structure).
// Blockquotes are policy-capable Markdown and count unless they are one of the
// exact shipped template preamble lines above.
export function isSubstantiveRuleText(text: string): boolean {
  return holdsRule(withoutCommentBlocks(text));
}

// The same test on text whose comment blocks are already out.
function holdsRule(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (trimmed === "") return false;
    if (trimmed.startsWith("#")) return false;
    if (TEMPLATE_PREAMBLE_LINES.has(trimmed)) return false;
    if (/^-{3,}$/.test(trimmed)) return false;
    return true;
  });
}

// Resolve graph display paths against the active space. AIDLC_RULES_DIR keeps
// its existing precedence for fixture-driven callers.
export function rulesContentEntries(
  node: GraphStage,
  projectDir: string,
  space: string = resolveWorkflowSelection(projectDir).space,
): RuleEntry[] {
  const configuredMemoryDir = process.env.AIDLC_RULES_DIR;
  const memoryDir = configuredMemoryDir
    ? isAbsolute(configuredMemoryDir)
      ? configuredMemoryDir
      : resolve(projectDir, configuredMemoryDir)
    : memoryDirFor(projectDir, space);
  // The graph names team.md and project.md before the project's first piece of
  // work puts them in the default space; until then a missing one is read from
  // the bundled copy that work delivers, which holds no rule. After it, one
  // missing is the team's to put back.
  const teamSeed = !configuredMemoryDir && space === DEFAULT_SPACE && !anyIntentRecordExists(projectDir)
    ? frameworkMemorySeedDir()
    : null;
  const seedPhases = configuredMemoryDir || space === DEFAULT_SPACE
    ? null
    : join(frameworkMemorySeedDir(), "phases");
  return (node.rules_in_context ?? []).map((rule) => {
    const marker = "/memory/";
    const index = rule.path.indexOf(marker);
    if (index < 0) {
      return {
        rel: rule.path,
        abs: join(projectDir, rule.path),
      };
    }
    const subpath = rule.path.slice(index + marker.length);
    const entry: RuleEntry = {
      rel: toPosix(join("aidlc", "spaces", space, "memory", subpath)),
      abs: join(memoryDir, subpath),
    };
    if (teamSeed && (rule.scope === "team" || rule.scope === "project") && missingFile(entry.abs)) {
      entry.abs = join(teamSeed, subpath);
    }
    if (seedPhases && subpath.startsWith("phases/")) {
      entry.seed = join(seedPhases, subpath.slice("phases/".length));
    }
    return entry;
  });
}

function missingFile(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

function readRuleText(path: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
}

// A space made by `space create` before #2419 got an empty memory/phases/, and
// a clone of it has no phases/ folder at all, so a stage that reads one of its
// phase rule files would stop. When this stage needs one the space lacks, the
// space gets the framework's copies, as a new space does, never over a file
// the team wrote. Until they are written (an observer writes nothing) the
// stage reads the framework's copy in its place. The default space ships its
// own files, so one missing there is the team's to put back. Returns the names
// written.
export function restoreSpacePhaseRules(entries: RuleEntry[], memoryDir: string): string[] {
  if (!entries.some((entry) => entry.seed && missingFile(entry.abs))) return [];
  try {
    return copyFrameworkPhaseRules(memoryDir);
  } catch {
    return [];
  }
}

// What a person is shown when `stage` cannot have one of its rules files: the
// stage, the file, and the way back. A caller with no stage in hand passes
// none, and the line then names no stage. A missing file of the default space's
// memory also comes back from AI-DLC's own copy on a native install, through
// config for the tool the person is in; a copy's config needs its release
// files, so there the line names the git ways only.
function ruleFileLine(stage: string | undefined, rel: string, error: unknown, missing: boolean): string {
  const carryOn = `type ${entrySkillInvocation()} to carry on.`;
  const head = stage === undefined ? "AI-DLC can't go on" : `AI-DLC can't go on with ${stage}`;
  if (missing) {
    const branch = `\`git checkout <the other branch> -- ${rel}\` if your team keeps it on another branch`;
    const invoke = aidlcInvocation();
    const config = invoke === "aidlc" && rel.startsWith(`aidlc/spaces/${DEFAULT_SPACE}/memory/`)
      ? `\`${invoke} config --harness ${typedHarnessName(runtimeHarnessName())} --yes\` for AI-DLC's starting copy`
      : null;
    return `${head}: its rules file ${rel} is missing from this project. To put it back: ` +
      `\`git checkout -- ${rel}\` if it was committed on this branch, ` +
      (config === null ? `or ${branch}. ` : `${branch}, or ${config}. `) + `Then ${carryOn}`;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof TypeError && code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
    return `${head}: it can't read its rules file ${rel}, because it isn't saved as UTF-8 ` +
      `text. Keep a copy of it, save it as UTF-8, then ${carryOn}`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `${head}: it isn't allowed to open its rules file ${rel}. Give yourself ` +
      `permission to read that file, then ${carryOn}`;
  }
  return `${head}: it can't read its rules file ${rel}. Check that it is a text file you ` +
    `can open, then ${carryOn}`;
}

export function readRuleBundle(
  entries: RuleEntry[],
  stage?: string,
): { content: RuleContent[]; error: string | null } {
  const content: RuleContent[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.rel)) continue;
    seen.add(entry.rel);
    let text: string;
    try {
      text = readRuleText(entry.abs);
    } catch (error) {
      // Only a missing file is put back from version control: one that is
      // there holds the team's edits, so it is repaired in place.
      const missing = missingFile(entry.abs);
      let seeded: string | null = null;
      if (missing && entry.seed) {
        try {
          seeded = readRuleText(entry.seed);
        } catch {
          seeded = null;
        }
      }
      if (seeded === null) {
        return { content: [], error: ruleFileLine(stage, entry.rel, error, missing) };
      }
      text = seeded;
    }
    // The templates' notes for the person who edits them are not rules: the
    // agent gets the rest of the file as it is, and the file stays as it is.
    const rules = withoutCommentBlocks(text);
    if (holdsRule(rules)) content.push({ path: entry.rel, text: rules });
  }
  return { content, error: null };
}

export function resolvedRuleBundle(
  node: GraphStage,
  projectDir: string,
  space: string = resolveWorkflowSelection(projectDir).space,
): { content: RuleContent[]; error: string | null } {
  return readRuleBundle(rulesContentEntries(node, projectDir, space), node.name);
}
