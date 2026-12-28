// Shared resolution for required stage-rule content.
//
// The orchestration engine uses this module to transport rules through bounded
// load-steering directives. Dispatch hooks use the same resolver when they
// attach the exact bundle to a subagent brief, so the conductor-to-worker hop
// cannot drift from the engine-to-conductor hop.

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { git, hasRealGitEntry, isGitRepo } from "./aidlc-git.ts";
import {
  DEFAULT_SPACE,
  engineDir,
  readStateFile,
  removeRecordFileNoFollow,
  resolveWorkflowSelection,
  toPosix,
  writeEngineFileNoFollow,
} from "./aidlc-lib.ts";
import { isReadOnlyEngineProbe } from "./aidlc-locks.ts";
import { aidlcInvocation, aidlcToolInvocation, entrySkillInvocation, runtimeHarnessName, typedHarnessName } from "./aidlc-runtime-paths.ts";
import { leadRuleFiles } from "./aidlc-unit-teams.ts";
import {
  copyFrameworkPhaseRules,
  frameworkMemorySeedDir,
  type GraphStage,
  memoryDirFor,
  teamFileSeed,
} from "./aidlc-graph.ts";
import { installedAgentRules, withoutCarriedAgentRules } from "./aidlc-includes.ts";
import { withoutCommentBlocks } from "./aidlc-markdown.ts";

// `seed`: the framework's copy of a phase rule file, for a space that may lack
// its own (see restoreSpacePhaseRules).
// `lead`: one of the lead's files a team's build follows, read where it is
// (leadRuleFiles), its text null when it cannot be read now.
// `section`: AI-DLC's own rules for every agent, handed as they are (agentRules
// in aidlc-includes.ts); `carried`: the same text, which an org.md entry leaves
// out where a new project's org.md carries a copy of it. rulesContentEntries
// sets both or neither.
export type RuleEntry = {
  rel: string;
  abs: string;
  seed?: string;
  lead?: { text: string | null };
  section?: string;
  carried?: string;
};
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
  const teamSeed = !configuredMemoryDir && space === DEFAULT_SPACE ? teamFileSeed(projectDir) : null;
  const seedPhases = configuredMemoryDir || space === DEFAULT_SPACE
    ? null
    : join(frameworkMemorySeedDir(), "phases");
  // AI-DLC's own rules for every agent come first, from the install; a tree
  // without them (an earlier release's) hands org.md as it is.
  const rules = installedAgentRules(projectDir);
  const entries = (node.rules_in_context ?? []).map((rule) => {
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
    if (rules !== null && rule.scope === "org") entry.carried = rules.text;
    return entry;
  });
  // A team's build that follows the lead's rules too reads each of the lead's
  // files (their agreed practices, their project rules) where it is, just
  // before the team's own file of the same name, so theirs are on top. One
  // read from the lead's copy is named as the lead's: in a team's own
  // workspace the team's own file has the same path.
  let leads: ReturnType<typeof leadRuleFiles>;
  try {
    leads = leadRuleFiles(projectDir, readStateFile(projectDir));
  } catch {
    leads = [];
  }
  let out = entries;
  for (const lead of leads) {
    const rel = lead.fromCopy ? `the lead's ${lead.path}` : lead.path;
    if (out.some((entry) => entry.rel === rel)) continue;
    const name = lead.path.slice(lead.path.lastIndexOf("/") + 1);
    const own = out.findIndex((entry) => entry.rel.endsWith(`/memory/${name}`));
    const at = own >= 0 ? own : out.length;
    out = [...out.slice(0, at), { rel, abs: join(projectDir, lead.path), lead: { text: lead.text } }, ...out.slice(at)];
  }
  return rules === null ? out : [{ rel: rules.rel, abs: rules.abs, section: rules.text }, ...out];
}

// On Kiro CLI's agent JSON the brief cannot be rewritten, and a worker's
// preload has no room for more (Kiro reads at most 100,000 characters of an
// agent's resources), so the lead's rules a team's build follows go in one
// file of the work's own record that every brief names (leadRulesBriefLine);
// the Kiro adapter holds a dispatch whose brief does not. One name, so a line
// handed out before the lead changed a rule still reads the current text. A
// file of the active space's own memory is preloaded already and left out.
// Null when the build follows none that can be read now (the step says so
// once, leadRulesUnreadLine); `unsaved` when the file could not be written.
const LEAD_RULES_FILE = "lead-rules.md";

export type LeadRulesBrief = { file: string } | { unsaved: true } | null;

export function leadRulesBrief(projectDir: string, options: { removeUnused?: boolean } = {}): LeadRulesBrief {
  let leads: ReturnType<typeof leadRuleFiles>;
  let dir: string;
  let own: string;
  try {
    leads = leadRuleFiles(projectDir, readStateFile(projectDir));
    dir = engineDir(projectDir);
    own = `aidlc/spaces/${resolveWorkflowSelection(projectDir).space}/memory/`;
  } catch {
    return null;
  }
  const kept = leads.filter((lead) => lead.fromCopy || !lead.path.startsWith(own));
  const where = new Map(kept.map((lead) => [lead.path, lead.fromCopy ? "as the plan the lead shared has it" : lead.path]));
  const { content } = readRuleBundle(kept.map((lead) => ({ rel: lead.path, abs: join(projectDir, lead.path), lead: { text: lead.text } })));
  const file = join(dir, LEAD_RULES_FILE);
  if (content.length === 0) {
    // A build that follows none of them now keeps no copy of them; one that
    // cannot read them just now keeps the last. Only a step removes it: a
    // brief handed out before may still name it at dispatch.
    if (options.removeUnused === true && kept.every((lead) => lead.text !== null) && existsSync(file)) {
      try {
        removeRecordFileNoFollow(dirname(dir), `${basename(dir)}/${LEAD_RULES_FILE}`);
      } catch {
        // Removed when the build next reads them.
      }
    }
    return null;
  }
  const text = content.map((rule) =>
    `<!-- The lead's ${rule.path.slice(rule.path.lastIndexOf("/") + 1)} (${where.get(rule.path)}). -->\n${rule.text.trimEnd()}\n`
  ).join("\n");
  let current: string | null;
  try {
    current = readFileSync(file, "utf-8");
  } catch {
    current = null;
  }
  if (current !== text) {
    try {
      writeEngineFileNoFollow(projectDir, LEAD_RULES_FILE, text);
    } catch {
      return { unsaved: true };
    }
  }
  return { file: toPosix(relative(resolve(projectDir), resolve(file))) };
}

/** The line every worker brief carries for the file leadRulesBrief wrote. */
export function leadRulesBriefLine(rel: string): string {
  return `Before you start, read ${rel} with your file tool, to its last line: the lead's rules this Unit's build follows; ` +
    "where they and your team's own rules differ, your team's own rules win.";
}

/** Said once on Kiro CLI (V2) when the lead's rules were read but their file
 *  could not be written: the specialists go on without them. */
export const LEAD_RULES_UNSAVED_LINE =
  "The lead's rules could not be saved for your team's specialists just now, so their work in this step follows your team's own rules.";

/** leadRulesBrief on Kiro CLI (V2) only, outside a read-only probe: every
 *  other harness's dispatch hook hands the lead's rules over itself. */
export function kiroLeadRulesBrief(projectDir: string, options: { removeUnused?: boolean } = { removeUnused: true }): LeadRulesBrief {
  return runtimeHarnessName(projectDir) === "kiro" && !isReadOnlyEngineProbe() ? leadRulesBrief(projectDir, options) : null;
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

// In place of ruleFileLine's line, a missing file of the default space's memory
// is offered back with one yes where git's own facts say that way works: the
// last commit, while git's index holds that same version or none; or AI-DLC's
// starting copy, where git holds no version of it anywhere (no commit, branch,
// stash, reflog or index entry) or the project is not in git. Any other version
// git holds, a `.git` in the project folder that git will not read, no starting
// copy inside the project, and a run nobody attends keep the line. The person's answer is the
// agent's to read; what a yes runs, and the command after it, are named here.
// The history, the costly read, is read only where the starting copy is there.
function ruleFileOffer(stage: string, rel: string, projectDir: string, carryOn: string): string | null {
  const memory = `aidlc/spaces/${DEFAULT_SPACE}/memory/`;
  if (process.env.AIDLC_UNATTENDED === "1" || !rel.startsWith(memory)) return null;
  const missing = `AI-DLC can't go on with ${stage}: ${rel} is missing`;
  const offer = (line: string, yes: string): string =>
    `Run nothing. Tell the person in one line: "${line}" If they say yes and the file is still missing, ${yes}; ` +
    `once the file is back, run \`${carryOn}\` and follow what it returns.`;
  const inGit = isGitRepo(projectDir);
  if (!inGit && hasRealGitEntry(projectDir)) return null;
  if (inGit) {
    const head = git(projectDir, ["rev-parse", "--verify", "--quiet", `HEAD:./${rel}`])?.trim() || null;
    const listed = git(projectDir, ["ls-files", "-s", "--", rel]);
    if (listed === null) return null;
    const staged = listed.trim().split(/\s+/)[1] ?? null;
    if (head !== null) {
      return staged === null || staged === head
        ? offer(`${missing}. Want me to bring it back from your last commit?`, `run \`git checkout HEAD -- ${rel}\``)
        : null;
    }
    if (staged !== null) return null;
  }
  const seed = startingCopy(projectDir, rel.slice(memory.length));
  if (seed === null) return null;
  const history = inGit ? git(projectDir, ["log", "--all", "--full-history", "--reflog", "-1", "--format=%H", "--", rel]) : "";
  if (history?.trim() !== "") return null;
  return offer(
    `${missing}, and git has no copy of it. Want me to put AI-DLC's starting copy there? ` +
      "It has none of your team's own rules in it.",
    `copy \`${seed}\` to \`${rel}\``,
  );
}

// AI-DLC's starting copy of a file of the default space's memory, the one its
// own tools carry (frameworkMemorySeedDir), named from the project folder; null
// unless it is a file inside the project.
function startingCopy(projectDir: string, name: string): string | null {
  try {
    const seed = realpathSync(join(frameworkMemorySeedDir(), name));
    const path = relative(realpathSync(projectDir), seed);
    return lstatSync(seed).isFile() && !path.startsWith("..") && !isAbsolute(path) ? toPosix(path) : null;
  } catch {
    return null;
  }
}

// `project`: the folder the entries were resolved against and the command that
// carries on after a yes. With it, the project's own missing file may be offered
// back (ruleFileOffer); `offer` says `error` holds that step's words for the agent.
export function readRuleBundle(
  entries: RuleEntry[],
  stage?: string,
  project?: { dir: string; carryOn: string },
): { content: RuleContent[]; error: string | null; offer?: true } {
  const content: RuleContent[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.rel)) continue;
    seen.add(entry.rel);
    let text: string;
    if (entry.section !== undefined) {
      content.push({ path: entry.rel, text: entry.section });
      continue;
    }
    // A lead's file that cannot be read now never stops the step: the step
    // goes on under the team's own rules, and says so once (routeNext).
    if (entry.lead !== undefined) {
      if (entry.lead.text === null) continue;
      const rules = withoutCommentBlocks(entry.lead.text);
      if (holdsRule(rules)) content.push({ path: entry.rel, text: rules });
      continue;
    }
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
        const offer = missing && stage !== undefined && project !== undefined &&
            resolve(entry.abs) === resolve(project.dir, entry.rel)
          ? ruleFileOffer(stage, entry.rel, project.dir, project.carryOn)
          : null;
        return offer === null
          ? { content: [], error: ruleFileLine(stage, entry.rel, error, missing) }
          : { content: [], error: offer, offer: true };
      }
      text = seeded;
    }
    // The templates' notes for the person who edits them are not rules: the
    // agent gets the rest of the file as it is, and the file stays as it is.
    const own = entry.carried === undefined ? text : withoutCarriedAgentRules(text, entry.carried);
    const rules = withoutCommentBlocks(own);
    if (holdsRule(rules)) content.push({ path: entry.rel, text: rules });
  }
  return { content, error: null };
}

export function resolvedRuleBundle(
  node: GraphStage,
  projectDir: string,
  space: string = resolveWorkflowSelection(projectDir).space,
): { content: RuleContent[]; error: string | null; offer?: true } {
  return readRuleBundle(rulesContentEntries(node, projectDir, space), node.name, {
    dir: projectDir,
    carryOn: `${aidlcToolInvocation("orchestrate")} next`,
  });
}
