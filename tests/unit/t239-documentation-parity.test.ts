import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import codexOnboardingFills from "../../harness/codex/onboarding.fills.ts";
import { renderOnboarding } from "../../scripts/onboarding.ts";
import { type Tier, TIER_PROJECTIONS, TIERS } from "../../core/tools/aidlc-tiers.ts";
import { guardStandAsideSpeaks, knowledgeDir, parseStageFrontmatter } from "../../core/tools/aidlc-lib.ts";
import { compareVersions } from "../../core/tools/aidlc-channel.ts";
import { validateStageFrontmatter } from "../../core/tools/aidlc-stage-schema.ts";
import { harnessIdFromTyped } from "../../core/tools/aidlc-runtime-paths.ts";
import { copyChannelOmits, projectionFiles } from "../../core/tools/aidlc-distribution.ts";
import { readConductorSurface } from "../harness/conductor-skill.ts";

const ROOT = join(import.meta.dir, "..", "..");
const at = (...parts: string[]): string => join(ROOT, ...parts);
const read = (...parts: string[]): string => readFileSync(at(...parts), "utf8");
const normalized = (text: string): string => text.replace(/\s+/g, " ").trim();

function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from < 0) throw new Error(`missing start marker: ${start}`);
  const to = text.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`missing end marker after ${start}: ${end}`);
  return text.slice(from, to);
}

function quotedTokens(block: string, pattern = /"([A-Z][A-Z0-9_]*)"/g): string[] {
  return [...new Set([...block.matchAll(pattern)].map((match) => match[1]))].sort();
}

function filesBelow(root: string, suffix: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) files.push(...filesBelow(path, suffix));
    else if (entry.endsWith(suffix)) files.push(path);
  }
  return files.sort();
}

function numberWord(value: number): string {
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  return words[value] ?? String(value);
}

function codeList(values: string[]): string {
  const quoted = values.map((value) => `\`${value}\``);
  if (quoted.length < 2) return quoted[0] ?? "";
  return `${quoted.slice(0, -1).join(", ")}, and ${quoted.at(-1)}`;
}

type GuardPolicyWord = "strict" | "relaxed" | "off";
const GUARD_POLICY_WORDS: GuardPolicyWord[] = ["strict", "relaxed", "off"];

// The scope loader's order (loadScopeMetadataAll in aidlc-lib.ts): guard_policy,
// then the retired change_control, then strict when neither line is present.
function scopeGuardPolicy(scope: string): GuardPolicyWord {
  const file = read("core", "scopes", `aidlc-${scope}.md`);
  const value =
    frontmatterScalar(file, "guard_policy") ?? frontmatterScalar(file, "change_control") ?? "strict";
  if (!GUARD_POLICY_WORDS.includes(value as GuardPolicyWord)) {
    throw new Error(`invalid Guard Policy in core/scopes/aidlc-${scope}.md: ${value}`);
  }
  return value as GuardPolicyWord;
}

function nameList(text: string): string[] {
  return text
    .replace(/`/g, "")
    .split(/,\s*(?:and\s+)?|\s+and\s+/)
    .map((name) => name.trim())
    .filter(Boolean)
    .sort();
}

/** "strict on A, B, and C, off on D, and relaxed on the other seven" (or
 *  "...; relaxed on the rest") as the text after each policy word. */
function policyClauses(sentence: string): Map<string, string> {
  const marks = [...sentence.matchAll(/\b(strict|relaxed|off) on /g)];
  const clauses = new Map<string, string>();
  marks.forEach((mark, index) => {
    const start = (mark.index ?? 0) + mark[0].length;
    const end = index + 1 < marks.length ? (marks[index + 1].index ?? sentence.length) : sentence.length;
    clauses.set(mark[1], sentence.slice(start, end).replace(/(?:[\s,;.]|\band\b)+$/, ""));
  });
  return clauses;
}

function agentTokens(text: string): string[] {
  return [...new Set([...text.matchAll(/aidlc-[a-z-]+-agent/g)].map((match) => match[0]))]
    .sort();
}

function documentedDistNames(text: string): string[] {
  return [
    ...new Set([
      ...[...text.matchAll(/(?:dist|runtime)\/([a-z][a-z-]+)\//g)].map(
        (match) => match[1],
      ),
      // A typed name reads as the harness id it selects (`kiro` is kiro-ide).
      ...[...text.matchAll(/--harness\s+([a-z][a-z0-9-]+)/g)].map(
        (match) => harnessIdFromTyped(match[1]),
      ),
    ]),
  ].sort();
}

function markdownCells(line: string): string[] {
  return line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function frontmatterScalar(text: string, field: string): string | null {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  if (frontmatter === undefined) return null;
  const match = new RegExp(`^${field}:\\s*(\\S.*?)\\s*$`, "m").exec(frontmatter);
  return match?.[1] ?? null;
}

function eventCountClaimPattern(value: number): RegExp {
  return new RegExp(
    String.raw`(?:\b${value}(?=-event\b|\s+events?\b|\s+event\s+(?:types?|taxonomy|audit(?:\s+trail)?))|\b(?:audit\s+)?event\s+types?\s*\|\s*${value}\b)`,
    "i",
  );
}

function eventCountClaims(line: string): number[] {
  const claims = [
    ...line.matchAll(
      /\b(\d+)(?=-event\b|\s+events?\b|\s+event\s+(?:types?|taxonomy|audit(?:\s+trail)?))/gi,
    ),
    ...line.matchAll(/\b(?:audit\s+)?event\s+types?\s*\|\s*(\d+)\b/gi),
  ];
  return claims.map((match) => Number(match[1]));
}

const auditSource = read("core", "tools", "aidlc-audit.ts");
const auditSetBlock = sliceBetween(
  auditSource,
  "const VALID_EVENT_TYPES = new Set([",
  "]);",
);
const eventTypes = quotedTokens(auditSetBlock);

const harnessRoot = at("harness");
const harnessNames = readdirSync(harnessRoot)
  .filter((name) => existsSync(join(harnessRoot, name, "manifest.ts")))
  .map((dir) => {
    const manifest = read("harness", dir, "manifest.ts");
    const match = manifest.match(/\bname:\s*"([^"]+)"/);
    if (!match) throw new Error(`manifest has no name: harness/${dir}/manifest.ts`);
    expect(match[1]).toBe(dir);
    return match[1];
  })
  .sort();

const harnessLabels: Record<string, string> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex CLI",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  kiro: "Kiro CLI",
  "kiro-ide": "Kiro IDE",
  opencode: "opencode",
};

const agentNames = readdirSync(at("core", "agents"))
  .filter((name) => /^aidlc-.+-agent\.md$/.test(name))
  .map((name) => basename(name, ".md"))
  .sort();
const scopeNames = readdirSync(at("core", "scopes"))
  .filter((name) => /^aidlc-.+\.md$/.test(name))
  .map((name) => name.replace(/^aidlc-/, "").replace(/\.md$/, ""))
  .sort();
const scopeGrid = JSON.parse(
  read("dist", "claude", ".claude", "tools", "data", "scope-grid.json"),
) as Record<string, { stages: Record<string, string> }>;
// A scope's size as the person reads it: the stages it runs after
// Initialization, of the stages after it (`/aidlc --help`, and the plan offer on
// existing code).
const afterSetup = (JSON.parse(read("dist", "claude", ".claude", "tools", "data", "stage-graph.json")) as Array<{
  slug: string;
  phase: string;
}>).filter((stage) => stage.phase !== "initialization").map((stage) => stage.slug);
const runsAfterSetup = (stages: Record<string, string>): number =>
  afterSetup.filter((slug) => stages[slug] === "EXECUTE").length;
const reviewerNames = [
  ...new Set(
    filesBelow(at("core", "aidlc-common", "stages"), ".md").flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/^reviewer:\s*(aidlc-[a-z-]+-agent)\s*$/gm)].map(
        (match) => match[1],
      ),
    ),
  ),
].sort();
const composerNames: string[] = agentNames.filter((name) => name === "aidlc-composer-agent");
const domainNames = agentNames.filter(
  (name) => !reviewerNames.includes(name) && !composerNames.includes(name),
);

const engineSource = read("core", "tools", "aidlc-orchestrate.ts");
const engineMain = sliceBetween(
  engineSource,
  "export function main(argv: string[]): void {",
  "if (import.meta.main)",
);
const engineCommands = [...engineMain.matchAll(/case "([^"]+)":/g)].map((match) => match[1]);

describe("documentation parity derives current behavior from authored implementation", () => {
  test("provider docs use the interactive keep-current label", () => {
    const guides = [
      read("docs", "guide", "01-getting-started.md"),
      read("docs", "guide", "15-troubleshooting.md"),
      read("docs", "guide", "18-install-and-lifecycle.md"),
    ];
    for (const guide of guides) {
      expect(guide).toContain("keep current");
      expect(guide).not.toContain("Keep current provider and model");
    }
  });

  test("reviewer-tier prose matches the harness projections", () => {
    expect(TIER_PROJECTIONS.balanced.claude).toEqual({
      model: "sonnet",
      effort: "medium",
    });
    expect(TIER_PROJECTIONS.balanced.codex).toEqual({
      model: null,
      effort: "medium",
    });
    expect(TIER_PROJECTIONS.balanced.opencode).toEqual({
      model: null,
      variant: "medium",
    });
    for (const path of [
      ["docs", "guide", "06-agents.md"],
      ["docs", "guide", "agents", "architect-agent.md"],
      ["docs", "harness-engineering", "03-adding-an-agent.md"],
      ["docs", "reference", "agents", "README.md"],
      ["harness", "codex", "emit.ts"],
    ]) {
      const text = normalized(read(...path));
      expect(text, path.join("/")).not.toContain(
        "pins a mid-size model at medium effort on claude code, codex, and opencode",
      );
      expect(text, path.join("/")).not.toContain(
        "a mid-size model at reduced effort on claude code, codex, and opencode",
      );
      expect(text, path.join("/")).not.toContain("balanced pins both");
    }
  });

  test("event count and user-guide taxonomy match VALID_EVENT_TYPES", () => {
    expect(eventTypes.length).toBe(145);

    const guide = read("docs", "guide", "10-state-and-audit.md");
    const guideTaxonomy = sliceBetween(
      guide,
      `### ${eventTypes.length}-event taxonomy`,
      "### What gets logged and when",
    );
    const guideEvents = [
      ...new Set([...guideTaxonomy.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1])),
    ].sort();
    expect(guideEvents).toEqual(eventTypes);

    // The taxonomy's CATEGORY count is a second claim in the same prose, and the
    // event-count regex above does not match a "N categories" phrasing — so it
    // could drift while every other pin stayed green. Derive it three ways and
    // require agreement: the prose number, the number of table rows, and the sum
    // of the per-row counts (which must total the event count).
    const guideCategoryRows = [
      ...guideTaxonomy.matchAll(/^\| \*\*[^*]+\*\* \| +(\d+) \|/gm),
    ].map((match) => Number(match[1]));
    const guideCategoryClaim = guideTaxonomy.match(/organized into (\d+) categories/);
    expect(guideCategoryClaim, "the taxonomy must state its category count").not.toBeNull();
    expect(Number(guideCategoryClaim?.[1])).toBe(guideCategoryRows.length);
    expect(guideCategoryRows.reduce((sum, n) => sum + n, 0)).toBe(eventTypes.length);

    for (const path of [
      ["README.md"],
      ["docs", "guide", "00-introduction.md"],
      ["docs", "guide", "glossary.md"],
      ["docs", "guide", "08-knowledge.md"],
      ["docs", "reference", "00-overview.md"],
      ["docs", "reference", "01-architecture.md"],
      ["docs", "reference", "10-knowledge-system.md"],
      ["docs", "reference", "13-runtime-graph.md"],
      ["docs", "reference", "17-skill-system.md"],
    ]) {
      expect(
        read(...path),
        `${path.join("/")} must carry a numeric event-count claim matching the registry`,
      ).toMatch(eventCountClaimPattern(eventTypes.length));
    }

    const staleClaims = [at("README.md"), ...filesBelow(at("docs"), ".md")].flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) =>
          eventCountClaims(line)
            .filter((claim) => claim !== eventTypes.length)
            .map((claim) => ({ file, line, index: index + 1, claim })),
        ),
    );
    expect(staleClaims).toEqual([]);
  });

  test("documented harness roster matches every implementation manifest", () => {
    expect(harnessNames).toEqual([
      "antigravity",
      "claude",
      "codex",
      "copilot",
      "cursor",
      "kiro",
      "kiro-ide",
      "opencode",
    ]);
    expect(Object.keys(harnessLabels).sort()).toEqual(harnessNames);

    const readmeRoster = sliceBetween(
      read("README.md"),
      "## Pick your harness",
      "## Recommended Model",
    );
    expect(documentedDistNames(readmeRoster)).toEqual(harnessNames);

    const harnessIndex = sliceBetween(
      read("docs", "guide", "harnesses", "README.md"),
      "Pick your harness:",
      "This set is open:",
    );
    const indexLabels = [...harnessIndex.matchAll(/\| \*\*([^*]+)\*\*/g)]
      .map((match) => match[1])
      .sort();
    expect(indexLabels).toEqual(Object.values(harnessLabels).sort());

    const glossaryDistribution = read("docs", "guide", "glossary.md")
      .split("\n")
      .find((line) => line.startsWith("| **Distribution** |"));
    expect(glossaryDistribution).toBeDefined();
    expect(documentedDistNames(glossaryDistribution ?? "")).toEqual(harnessNames);

    const buildModel = sliceBetween(
      read("docs", "harness-engineering", "00-overview.md"),
      "## The build model:",
      "## When you cross into the Developer Reference",
    );
    expect(documentedDistNames(buildModel)).toEqual(harnessNames);

    for (const doc of [
      read("docs", "guide", "glossary.md"),
      read("docs", "reference", "01-architecture.md"),
      read("docs", "reference", "14-claude-features.md"),
    ]) {
      for (const name of harnessNames) expect(doc).toContain(harnessLabels[name]);
    }
  });

  test("Kiro IDE documentation names only IDE-native enforcement and configuration surfaces", () => {
    const skill = readConductorSurface(join("harness", "kiro-ide", "skills", "aidlc", "SKILL.md"));
    // The dispatch-record rule is per Unit, in the per-Unit review module.
    const reviewerProtocol = read(
      "core",
      "aidlc-common",
      "protocols",
      "stage-protocol-reviewer-unit.md",
    );
    const questionRendering = read(
      "harness",
      "kiro-ide",
      "skills",
      "aidlc",
      "question-rendering.md",
    );
    const ideHooks = at("harness", "kiro-ide", "hooks");

    expect(existsSync(join(ideHooks, "aidlc-reviewer-scope.kiro.hook"))).toBe(false);
    expect(existsSync(join(ideHooks, "aidlc-reviewer-scope.json"))).toBe(false);
    expect(skill).toContain("stage-protocol-reviewer.md");
    expect(reviewerProtocol).toContain(
      "On a harness without reviewer-scope enforcement (Kiro IDE today)",
    );
    expect(skill).not.toContain(".aidlc-engine/reviewer-dispatch.json");
    expect(skill).not.toContain("kiro-cli");
    expect(questionRendering).toContain("Kiro IDE has no structured-question tool");
    expect(questionRendering).not.toContain("Kiro CLI");

    const primitiveMap = sliceBetween(
      read("docs", "reference", "14-claude-features.md"),
      "| AI-DLC Concept |",
      "\n\nThe deterministic engine",
    );
    const rows = primitiveMap
      .split("\n")
      .filter((line) => line.startsWith("| **"))
      .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
    const ideCell = (label: string): string => {
      const row = rows.find((candidate) => candidate[0].startsWith(`**${label}**`));
      if (!row) throw new Error(`missing primitive-map row: ${label}`);
      return row[3];
    };

    expect(ideCell("Agent personas")).toContain("`tools:`/`permissions.rules`");
    expect(ideCell("Agent personas")).not.toContain("agent configs");
    expect(ideCell("Standing rules")).toContain("always-included steering");
    expect(ideCell("Standing rules")).not.toContain("`rules_in_context`");
    expect(ideCell("Permissions / config")).toContain("`permissions.rules`");
    expect(ideCell("Permissions / config")).toContain("settings/cli.json");

    const steering = read(
      "harness",
      "kiro-ide",
      "steering",
      "aidlc-active-memory.md",
    );
    expect(steering).toMatch(/^---\ninclusion: always\n---/);
    expect(steering).toContain(
      "#[[file:aidlc/spaces/default/memory/org.md]]",
    );
    const includesSource = read("core", "tools", "aidlc-includes.ts");
    expect(includesSource).toContain("export function refreshKiroIdeSteering");
    expect(includesSource).toContain("export function refreshActiveMemory");
  });

  // A block can run again over an install (a project copied before 2.11.0, or whose setup command never ran), so
  // it must not save the shipped cli.json over the project's saved one; config stops on a project cli.json it did
  // not write, but merges Kiro CLI (V2)'s mcp.json per server, so that file is left in place for config instead of
  // being copied over. These read the block's text; they do not run it.
  for (const [tree, row, heading] of [
    ["kiro-ide", "Kiro", "### Versioned manual-copy alternative"],
    ["kiro", "Kiro CLI (V2)", "#### Kiro CLI (V2) versioned manual-copy alternative"],
  ]) {
    test(`the ${row} manual-copy block keeps the project's own copy of every settings file the runtime ships`, () => {
      const page = read("docs", "guide", "harnesses", "kiro.md");
      expect(page.indexOf(heading), `kiro.md has the heading ${heading}`).toBeGreaterThan(-1);
      const fence = page.indexOf("```bash", page.indexOf(heading));
      const lines = page
        .slice(fence, page.indexOf("```", fence + "```bash".length))
        .split(/\r?\n/)
        .map((line) => line.trim());
      const into = /^cp -R "([^"]+)\/\." your-project\/\.kiro\/$/;
      const copy = lines.findIndex((line) => into.test(line));
      expect(copy, `${row}: the block copies a folder's contents into your-project/.kiro/`).toBeGreaterThan(-1);
      expect(lines.filter((line) => into.test(line)), `${row}: one copy into your-project/.kiro/`).toHaveLength(1);
      const source = lines[copy].match(into)?.[1] ?? "";
      const before = lines.slice(0, copy);
      const runtime = `$RUNTIME_ROOT/${tree}/.kiro`;
      expect(
        source === runtime || before.includes(`cp -R "${runtime}/." "${source}/"`),
        `${row}: the copy into .kiro/ comes from ${runtime}`,
      ).toBe(true);
      // The copy runtime is dist/<tree> without the files copyChannelOmits names (scripts/package-release.ts).
      const omitted = copyChannelOmits(projectionFiles(at("dist", tree)).descriptor);
      const shipped = readdirSync(at("dist", tree, ".kiro", "settings"))
        .filter((name) => !omitted.has(`.kiro/settings/${name}`))
        .sort();
      expect(shipped, `${tree} ships .kiro/settings/cli.json`).toContain("cli.json");
      for (const name of shipped) {
        if (name === "cli.json") {
          const guard = before.indexOf(
            "if [ -f your-project/.kiro/settings/cli.json ] && [ ! -f your-project/cli.json.before-aidlc ]; then",
          );
          expect(guard, `${row}: cli.json is saved only when no saved copy exists yet`).toBeGreaterThan(-1);
          expect(before.slice(guard + 1, guard + 3)).toEqual([
            "cp your-project/.kiro/settings/cli.json your-project/cli.json.before-aidlc",
            "fi",
          ]);
          expect(lines.filter((line) => line.includes("before-aidlc")), `${row}: the guarded save is the only one`).toHaveLength(2);
          expect(lines.some((line) => line.includes("--force")), `${row}: nothing forces config`).toBe(false);
        } else if (name === "mcp.json") {
          expect(source, `${row}: the copy into .kiro/ comes from a folder without settings/mcp.json`).not.toBe(runtime);
          const made = before.indexOf(`if ${source.replace(/^\$/, "")}="$(mktemp -d)"; then`);
          const fill = before.indexOf(`cp -R "${runtime}/." "${source}/"`);
          const empty = before.indexOf(`rm -f "${source}/settings/mcp.json"`);
          expect(made, `${row}: the temporary folder comes from mktemp, and nothing runs on it when mktemp fails`).toBeGreaterThan(-1);
          expect(fill, `${row}: the temporary folder is filled from the runtime's .kiro/`).toBeGreaterThan(made);
          expect(empty, `${row}: settings/mcp.json is removed from it after that`).toBeGreaterThan(fill);
          expect(lines.slice(copy + 1, copy + 3), `${row}: the temporary folder is removed after the copy`).toEqual([
            `rm -rf "${source}"`,
            "fi",
          ]);
        } else {
          throw new Error(`${row}: the runtime ships .kiro/settings/${name}; add the block's step for it and check it here`);
        }
      }
    });

    // The block's copy replaces .kiro/tools/data/harness.json, where the plugin choices and setup answers live, so a
    // project already set up moves to a newer release with the setup command alone. It names no --harness: the
    // project's own tool reads that name first, and before 2.11.4 `kiro` named Kiro CLI (V2) and `kiro-v2` was unknown.
    test(`the ${row} manual-copy section moves a set-up project to a newer release with the setup command alone`, () => {
      // The copy runtime ships the file the plugin choices and setup answers are kept in.
      const omitted = copyChannelOmits(projectionFiles(at("dist", tree)).descriptor);
      expect(existsSync(at("dist", tree, ".kiro", "tools", "data", "harness.json"))).toBe(true);
      expect(omitted.has(".kiro/tools/data/harness.json"), `${tree}: the copy runtime ships harness.json`).toBe(false);
      const page = read("docs", "guide", "harnesses", "kiro.md");
      expect(page.indexOf(heading), `kiro.md has the heading ${heading}`).toBeGreaterThan(-1);
      const rest = page.slice(page.indexOf(heading) + heading.length);
      // The next heading, of level 2 to 6, ends the section; no block in it holds a comment.
      const end = rest.search(/\n#{2,6} /);
      const section = end === -1 ? rest : rest.slice(0, end);
      const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1].trim());
      expect(blocks.length, `${row}: the copy block, then the refresh command`).toBeGreaterThanOrEqual(2);
      expect(blocks[1]).toBe('bun .kiro/tools/aidlc.ts config --from "$RUNTIME_ROOT"');
      const prose = section.replace(/\s+/g, " ");
      expect(prose).toContain("do not run the block again");
      expect(prose).toContain("whose setup command ran on AI-DLC 2.11.0 or later");
    });
  }

  test("documented agent roster matches agent files and reviewer frontmatter", () => {
    expect(agentNames.length).toBe(14);
    expect(domainNames.length).toBe(11);
    expect(reviewerNames.length).toBe(2);
    expect(composerNames.length).toBe(1);

    const index = read("docs", "reference", "agents", "README.md");
    const roster = sliceBetween(index, "## The 14 Agents", "## Shared Configuration");
    expect(agentTokens(roster)).toEqual(agentNames);

    for (const doc of [
      read("README.md"),
      read("core", "templates", "onboarding-harness.md"),
      read("docs", "guide", "06-agents.md"),
    ]) {
      expect(doc).toContain(String(agentNames.length));
      expect(doc).toContain(String(domainNames.length));
      expect(doc).toContain(String(reviewerNames.length));
      expect(doc.toLowerCase()).toContain("composer");
    }

    const canonicalSurfaces = [
      ["docs", "guide", "agents", "README.md"],
      ["docs", "reference", "04-stage-protocol.md"],
      ["docs", "reference", "diagrams.md"],
    ];
    const composition =
      `The full ${agentNames.length}-agent roster comprises ` +
      `${domainNames.length} domain agents, ${reviewerNames.length} review-only agents, ` +
      "and the adaptive-workflows composer.";
    for (const path of canonicalSurfaces) {
      expect(
        normalized(read(...path)),
        `${path.join("/")} must distinguish the full roster from its domain-agent view`,
      ).toContain(composition);
    }

    const deepDiveTable = sliceBetween(
      read("docs", "guide", "agents", "README.md"),
      "| # | Agent | Domain |",
      "\n---",
    );
    expect(agentTokens(deepDiveTable)).toEqual(domainNames);

    const protocolDomainRoster = sliceBetween(
      read("docs", "reference", "04-stage-protocol.md"),
      `### The ${domainNames.length} Domain Agents`,
      "\n---",
    );
    expect(agentTokens(protocolDomainRoster)).toEqual(domainNames);

    const diagramSection = sliceBetween(
      read("docs", "reference", "diagrams.md"),
      "## 6. Agent Collaboration Map",
      "## 7. Execution Model",
    );
    const diagram = sliceBetween(diagramSection, "```mermaid", "```");
    expect(agentTokens(diagram)).toEqual(domainNames);
  });

  test("agent tool matrices describe expected use rather than access grants", () => {
    for (const name of agentNames) {
      const source = read("core", "agents", `${name}.md`);
      const frontmatter = sliceBetween(source, "---\n", "\n---");
      expect(frontmatter, `${name} must inherit the session toolset`).not.toMatch(/^tools:/m);
    }

    const index = read("docs", "reference", "agents", "README.md");
    const expectedTools = sliceBetween(
      index,
      "### Tools each persona is expected to exercise",
      "### Agent Tiers",
    );
    const comparison = sliceBetween(
      index,
      "## Agent Comparison Matrix",
      "## Phase Participation",
    );
    const agentSystem = sliceBetween(
      read("docs", "reference", "05-agent-system.md"),
      "## Agent Comparison Matrix",
      "## Phase Participation",
    );
    const hookTools = sliceBetween(
      read("docs", "reference", "06-hooks-and-tools.md"),
      "### Agent Tool Restrictions",
      "## Deterministic Utility Tool",
    );

    expect(index).toContain("every agent inherits the **full session toolset**");
    expect(expectedTools).toContain("not a per-agent grant");
    expect(comparison).toContain("Bash Expected Use");
    expect(comparison).toContain("WebSearch Expected Use");
    expect(comparison).toContain("does not grant or withhold access");
    expect(agentSystem).toContain("Bash Expected Use");
    expect(agentSystem).toContain("WebSearch Expected Use");
    expect(hookTools).toContain("Agents Expected to Exercise It");
    expect(`${expectedTools}\n${comparison}\n${agentSystem}\n${hookTools}`).not.toMatch(
      /\b(?:Bash|WebSearch) access\b/i,
    );
  });

  test("engine docs match the subcommands in aidlc-orchestrate main", () => {
    expect(engineCommands).toEqual([
      "next",
      "continue",
      "report",
      "park",
      "team-board",
      "wait",
    ]);
    const expected =
      `exactly ${numberWord(engineCommands.length)} subcommands: ${codeList(engineCommands)}`;

    for (const path of [
      ["core", "templates", "onboarding-harness.md"],
      ["docs", "guide", "glossary.md"],
      ["docs", "harness-engineering", "00-overview.md"],
      ["docs", "reference", "03-orchestrator.md"],
      ["docs", "reference", "11-contributing.md"],
      ["docs", "reference", "17-skill-system.md"],
    ]) {
      expect(
        normalized(read(...path)),
        `${path.join("/")} must list the complete engine command surface`,
      ).toContain(expected);
    }
  });

  test("workflow profiles enumerate every shipped core scope", () => {
    const profiles = read("docs", "guide", "workflow-profiles.md");
    const documented = [...profiles.matchAll(/^## `([a-z][a-z-]+)`$/gm)]
      .map((match) => match[1])
      .sort();
    expect(documented).toEqual(scopeNames);

    const cliGuide = read("docs", "guide", "12-cli-commands.md");
    for (const scope of scopeNames) {
      expect(profiles).toContain(`/aidlc ${scope}`);
      expect(cliGuide).toContain(`/aidlc ${scope}`);
    }

    const quickChooser = sliceBetween(
      profiles,
      "## Quick chooser",
      "Stage counts describe the static route.",
    );
    const rows = quickChooser
      .split("\n")
      .filter((line) => /^\| \*\*/.test(line))
      .map((line) => {
        const cells = markdownCells(line);
        expect(cells.length, line).toBe(6);
        const command = cells[5].match(/^`\/aidlc ([a-z][a-z-]+)`$/);
        expect(command, `invalid quick-chooser command: ${cells[5]}`).not.toBeNull();
        return {
          scope: command![1],
          stages: cells[2],
          depth: cells[3],
          testStrategy: cells[4],
        };
      });
    expect(rows).toHaveLength(scopeNames.length);
    expect([...new Set(rows.map((row) => row.scope))].sort()).toEqual(scopeNames);

    for (const row of rows) {
      const stages = scopeGrid[row.scope]?.stages;
      expect(stages, `missing compiled grid entry for ${row.scope}`).toBeDefined();
      expect(row.stages, `${row.scope} stage count`).toBe(`${runsAfterSetup(stages)} / ${afterSetup.length}`);

      const scopeFile = read("core", "scopes", `aidlc-${row.scope}.md`);
      const depth = frontmatterScalar(scopeFile, "depth");
      if (depth === null) {
        throw new Error(`missing depth in core/scopes/aidlc-${row.scope}.md`);
      }
      expect(row.depth, `${row.scope} depth`).toBe(depth);
      expect(row.testStrategy, `${row.scope} test strategy`).toBe(
        frontmatterScalar(scopeFile, "testStrategy") ?? depth,
      );
    }
  });

  test("onboarding and the scope-save example give a scope's size after setup", () => {
    const onboarding = read("docs", "guide", "onboarding.md");
    const rows = [...onboarding.matchAll(/^\| [^|]+ \| `([a-z][a-z-]+)` \| (\d+ \/ \d+) \|$/gm)];
    expect(rows.length, "the onboarding scope table lists at least one scope").toBeGreaterThan(0);
    for (const [, scope, count] of rows) {
      const stages = scopeGrid[scope]?.stages;
      expect(stages, `missing compiled grid entry for ${scope}`).toBeDefined();
      expect(count, `${scope} stage count`).toBe(`${runsAfterSetup(stages)} / ${afterSetup.length}`);
    }
    expect(normalized(onboarding)).toContain(`A full \`feature\` runs all ${runsAfterSetup(scopeGrid.feature.stages)} stages after setup.`);
    // The example saves a plan running mvp; the line counts what that scope runs after setup.
    expect(read("docs", "guide", "12-cli-commands.md")).toContain(
      `Saved as scope quick-fix (${runsAfterSetup(scopeGrid.mvp.stages)} stages, `,
    );
  });

  test("no guide page says a redo deletes the stage's artifacts", () => {
    // A redo or a jump resets progress marks, not files: the artifacts stay on disk.
    const stale = /\bredo\b[^.]*\bartifacts (?:are )?deleted/i;
    const copies = filesBelow(at("docs", "guide"), ".md").filter((file) =>
      stale.test(normalized(readFileSync(file, "utf8"))),
    );
    expect(copies).toEqual([]);
  });

  test("the bugfix walkthrough's end state has Code Generation where a run with no Units writes it", () => {
    // Without Units Generation there is no Unit folder: Code Generation writes <record>/construction/code-generation/.
    expect(scopeGrid.bugfix.stages["units-generation"]).not.toBe("EXECUTE");
    const walkthrough = sliceBetween(
      read("docs", "guide", "16-worked-examples.md"),
      "## Bugfix Walkthrough",
      "## Feature Walkthrough",
    );
    const tree = sliceBetween(walkthrough, "### End state", "\n### ").split(/\r?\n/);
    const indent = (line: string): number => line.length - line.trimStart().length;
    const construction = tree.findIndex((line) => line.trim() === "construction/");
    expect(construction, "the end state lists construction/").toBeGreaterThan(-1);
    const next = tree[construction + 1] ?? "";
    expect(next.trimStart(), "the first entry under construction/").toMatch(/^code-generation\//);
    expect(indent(next), "code-generation/ sits right under construction/").toBe(indent(tree[construction]) + 2);
  });

  test("each scope summary's skipped stages match its compiled plan", () => {
    const graph = JSON.parse(read("dist", "claude", ".claude", "tools", "data", "stage-graph.json")) as Array<{
      slug: string;
      phase: string;
    }>;
    const operation = graph.filter((stage) => stage.phase === "operation").map((stage) => stage.slug);
    const design = [
      "user-stories",
      "refined-mockups",
      "domain-design",
      "units-generation",
      "contract-design",
      "delivery-planning",
      "functional-design",
      "nfr-requirements",
      "nfr-design",
      "infrastructure-design",
    ];
    let summaries = 0;
    for (const section of read("docs", "guide", "05-scopes-and-depth.md").split(/^(?=### )/m)) {
      const scope = /^### ([a-z][a-z-]+)\r?\n/.exec(section)?.[1];
      const stages = scope === undefined ? undefined : scopeGrid[scope]?.stages;
      if (stages === undefined) continue;
      summaries += 1;
      const runs = (slug: string): boolean => stages[slug] === "EXECUTE";
      const text = normalized(section);
      const operationRuns = operation.filter(runs).length;
      if (/\bmost Operation stages\b/.test(text)) {
        expect(operationRuns > 0 && operationRuns < operation.length, `${scope}: "most Operation stages"`).toBe(true);
      }
      if (/\ball (?:\d+ )?Operation stages\b/i.test(text)) expect(operationRuns, `${scope}: "all Operation stages"`).toBe(0);
      if (/\bfrom intent capture\b/i.test(text)) expect(runs("intent-capture"), `${scope}: "from intent capture"`).toBe(true);
      if (/\bmost design and architecture stages\b/.test(text)) {
        expect(design.some(runs), `${scope}: "most design and architecture stages"`).toBe(true);
      }
    }
    expect(summaries, "the scopes page has a summary per shipped scope").toBe(Object.keys(scopeGrid).length);
  });

  test("the guide's add-a-skipped-stage choice is the one the stage protocol offers", () => {
    const protocol = read("core", "aidlc-common", "protocols", "stage-protocol.md");
    const offer = /- label: ([^\n]*\[Skipped Stage\][^\n]*)\r?\n\s*description: ([^\n]*)/.exec(protocol);
    expect(offer, "stage-protocol.md offers to add a skipped stage").not.toBeNull();
    const guide = normalized(read("docs", "guide", "07-interaction-modes.md"));
    const [, label, description] = offer as RegExpExecArray;
    for (const shown of [label.trim().replace("[Skipped Stage]", "Market Research"), description.trim().replace("[stage]", "Market Research")]) {
      expect(guide.includes(shown), `07-interaction-modes.md shows "${shown}"`).toBe(true);
    }
  });

  test("the knowledge guide's paths are the folder knowledgeDir resolves", () => {
    const project = mkdtempSync(join(tmpdir(), "t239-knowledge-"));
    let resolved: string;
    try {
      resolved = relative(project, knowledgeDir(project, "default")).replace(/\\/g, "/");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
    expect(resolved).toBe("aidlc/spaces/default/knowledge");
    const page = read("docs", "guide", "08-knowledge.md");
    expect(normalized(page)).toContain(`${resolved.replace("/default/", "/<space>/")}/`);
    // The Knowledge chapter, and the guide that sends people there to save their team knowledge.
    const short = [
      ["08-knowledge.md", page],
      ["writing-inputs/technical-environment-guide.md", read("docs", "guide", "writing-inputs", "technical-environment-guide.md")],
    ].flatMap(([name, text]) =>
      text
        .split(/\r?\n/)
        .filter((line) => /(?:^|[^\w./-])aidlc\/knowledge\//.test(line))
        .map((line) => `${name}: ${line.trim()}`),
    );
    expect(short, "lines naming aidlc/knowledge/, a folder nothing reads").toEqual([]);
  });

  test("the stand-aside bullet says what guardStandAsideSpeaks decides", () => {
    const bullet = normalized(
      sliceBetween(read("docs", "guide", "13-customization.md"), "- **It stands aside.**", "- **It holds.**"),
    );
    const speaks = GUARD_POLICY_WORDS.filter((policy) => guardStandAsideSpeaks({ policy }));
    const silent = GUARD_POLICY_WORDS.filter((policy) => !guardStandAsideSpeaks({ policy }));
    for (const policy of speaks) expect(bullet, `${policy} says one line`).toMatch(new RegExp(`Under Guard Policy [^,]*\`${policy}\``));
    for (const policy of silent) expect(bullet, `${policy} says nothing`).toContain(`Under \`${policy}\` there is no line`);
  });

  test("no copy says the Construction checkpoint re-check holds under every Guard Policy", () => {
    // It runs under strict only; relaxed and off accept the change with one line.
    const stale = /exception holds under every (?:Guard Policy|value)/;
    const copies = [...filesBelow(at("docs"), ".md"), ...filesBelow(at("core", "aidlc-common", "protocols"), ".md")]
      .filter((file) => stale.test(readFileSync(file, "utf8").replace(/\s+/g, " ")));
    expect(copies).toEqual([]);
  });

  test("no copy says headless copilot -p runs need GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS", () => {
    // Trust alone runs the hooks in `copilot -p` on Copilot CLI 1.0.74 and 1.0.96, and `=1` does nothing.
    const copies = [...filesBelow(at("docs"), ".md"), at("README.md")]
      .filter((file) => readFileSync(file, "utf8").includes("GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS"));
    expect(copies).toEqual([]);
    expect(normalized(read("docs", "guide", "15-troubleshooting.md"))).toContain(
      'A headless `copilot -p` run never asks: start `copilot` in the folder once and choose "Yes, and remember ' +
        'this folder for future sessions".',
    );
  });

  test("no page says AI-DLC's .gitignore block keeps .vscode out of git while no shipped block names it", () => {
    const blocks = [
      ...readdirSync(at("harness")).map((name) => at("harness", name, "dot-gitignore")).filter((file) => existsSync(file)),
      at("core", "tools", "aidlc-gitignore.ts"),
    ];
    expect(blocks.length, "the shipped .gitignore blocks").toBeGreaterThan(1);
    if (blocks.some((file) => /vscode/i.test(readFileSync(file, "utf8")))) return;
    const stale = /block keeps `?\.vscode/;
    const copies = [...filesBelow(at("docs"), ".md"), at("README.md")].filter((file) =>
      stale.test(normalized(readFileSync(file, "utf8"))),
    );
    expect(copies).toEqual([]);
  });

  test("the Kiro page does not say there is no init command while Kiro installs ship /aidlc-init", () => {
    for (const tree of ["kiro", "kiro-ide"]) {
      expect(existsSync(at("dist", tree, ".kiro", "skills", "aidlc-init", "SKILL.md")), `${tree} ships aidlc-init`).toBe(true);
    }
    const deniesInit = /\bno init command\b/i.test(normalized(read("docs", "guide", "harnesses", "kiro.md")));
    expect(deniesInit, "docs/guide/harnesses/kiro.md says there is no init command").toBe(false);
  });

  test("no page says to finish open work before running aidlc config", () => {
    // A refresh is done while work is open (Install and Lifecycle, Refresh Safety); nothing waits for it to finish.
    const stale = /\b(?:finish|complete) (?:the |all |your )?active workflows?,? then run `aidlc config/i;
    const copies = [...filesBelow(at("docs"), ".md"), at("README.md")].filter((file) =>
      stale.test(normalized(readFileSync(file, "utf8"))),
    );
    expect(copies).toEqual([]);
  });

  test("the Copilot pages name every VS Code setting config adds", () => {
    const keys = Object.keys(JSON.parse(read("harness", "copilot", "dot-vscode-settings.json")) as Record<string, unknown>);
    expect(keys.length, "Copilot ships VS Code settings").toBeGreaterThan(0);
    const row = read("docs", "guide", "18-install-and-lifecycle.md")
      .split(/\r?\n/)
      .find((line) => line.startsWith("| `.vscode/settings.json` | Copilot |"));
    expect(row, "the install chapter's .vscode/settings.json row").toBeDefined();
    const bullet = normalized(
      sliceBetween(read("docs", "guide", "harnesses", "copilot.md"), "- **`.vscode/settings.json`**", "## Prerequisites"),
    );
    for (const key of keys) {
      expect(row?.includes(`\`${key}\``), `install chapter row names ${key}`).toBe(true);
      expect(bullet.includes(`\`${key}\``), `copilot.md .vscode/settings.json bullet names ${key}`).toBe(true);
    }
  });

  test("no harness page says the manual-copy runtime it describes needs no Bun", () => {
    // The copy runtime is the Bun projection: its setup, hooks and tools run through Bun.
    const said = /versioned (?:release )?runtimes? (?:are self-contained|use `aidlc`|invoke `aidlc`|dispatch through)/;
    let pages = 0;
    for (const file of filesBelow(at("docs", "guide", "harnesses"), ".md")) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("aidlc-copy-runtime") || !/(?:^|&& |`)bun [^\s`]+\.ts\b/m.test(text)) continue;
      const bullets = [...text.matchAll(/^- \*\*bun\*\*[^\n]*(?:\r?\n {2}[^\n]*)*/gm)].map((match) => normalized(match[0]));
      if (bullets.length === 0) continue;
      pages += 1;
      for (const bullet of bullets) expect(said.test(bullet), `${basename(file)}: ${bullet}`).toBe(false);
      expect(normalized(text).includes("versioned runtime uses the native"), `${basename(file)} says the copy runtime uses aidlc`).toBe(false);
    }
    expect(pages, "harness pages with a manual-copy runtime").toBeGreaterThanOrEqual(5);
  });

  test("no copy command copies a folder into an existing one of the same name", () => {
    // GNU cp -r "src/" dst/ nests src inside an existing dst; "src/." copies its contents on every platform.
    const nesting = /\bcp\s+-[rR]\s+(?:"[^"\n]*[^."\n]\/"|[^\s"]*[^.\s"]\/)\s/;
    // These keep their folder copy: their contents would replace a project's own files (the next case).
    const folderCopies = [
      ["codex-cli.md", '"$RUNTIME_ROOT/codex/aidlc/"'],
      ["opencode.md", '"$RUNTIME_ROOT/opencode/aidlc/"'],
    ];
    const keepsFolderCopy = (file: string, line: string): boolean =>
      folderCopies.some(([page, source]) => basename(file) === page && line.includes(source));
    const lines = [...filesBelow(at("docs"), ".md"), at("README.md")].flatMap((file) =>
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((line) => nesting.test(line) && !keepsFolderCopy(file, line))
        .map((line) => `${basename(file)}: ${line.trim()}`),
    );
    expect(lines).toEqual([]);
  });

  test("the opencode and Codex copy steps do not copy a runtime folder over files a project may own", () => {
    // A team writes its phase rules into the space's phases/*.md, which the copy runtime ships (it leaves out only
    // team.md, project.md and active-space). A contents copy would replace them with no word.
    const owned: Array<[string, string, string[]]> = [
      ["codex-cli.md", "codex/aidlc", ["spaces/default/memory/phases/construction.md"]],
      ["opencode.md", "opencode/aidlc", ["spaces/default/memory/phases/construction.md"]],
    ];
    for (const [page, folder, names] of owned) {
      const shipped = names.filter((name) => existsSync(at("dist", folder, name)));
      if (shipped.length === 0) continue;
      const contentsCopy = new RegExp(`\\bcp\\s+-[rR]\\s+"\\$RUNTIME_ROOT/${folder.replace(".", "\\.")}/\\."`);
      const text = read("docs", "guide", "harnesses", page);
      expect(contentsCopy.test(text), `${page} copies the runtime's ${folder}/ over the project's ${shipped.join(", ")}`).toBe(false);
    }
  });

  test("the Codex copy step saves the project's own .codex files, then copies the runtime's contents", () => {
    // The runtime's .codex/ ships names a project's own Codex setup uses; the step saves them first and puts
    // config.toml back for the copy's setup to merge, so the contents copy is safe on every platform.
    const owned = ["config.toml", "hooks.json", "rules/default.rules"].filter((name) =>
      existsSync(at("dist", "codex", ".codex", name)),
    );
    expect(owned.length, "the Codex runtime ships its config.toml, hooks.json and rules").toBeGreaterThan(0);
    const lines = read("docs", "guide", "harnesses", "codex-cli.md").split(/\r?\n/).map((line) => line.trim());
    const copy = lines.findIndex((line) => /^cp\s+-R\s+"\$RUNTIME_ROOT\/codex\/\.codex\/\."\s+your-project\/\.codex\/$/.test(line));
    expect(copy, "codex-cli.md copies the runtime's .codex/ contents").toBeGreaterThan(-1);
    const before = lines.slice(0, copy);
    const words = before.join(" ").split(/[\s;"]+/);
    for (const name of owned) expect(words, `the step saves ${name} before the copy`).toContain(name === "config.toml" ? "your-project/.codex/config.toml" : name);
    // The saves stay inside .codex/, so a project that keeps .codex/ out of git keeps them out too, and outside
    // .codex/rules/, which Codex reads.
    const saved = "your-project/.codex/before-aidlc/";
    const targets = before.flatMap((line) => [...line.matchAll(/^cp\s+\S+\s+"?(your-project\/[^"\s]+)"?$/g)].map((m) => m[1]));
    expect(targets.length, "the step saves the project's files before the copy").toBeGreaterThan(0);
    for (const target of targets) expect(target.startsWith(saved), `the save target ${target} is in ${saved}`).toBe(true);
    // A re-copy must not write the shipped hooks.json or default.rules over the project's own saved copy.
    const keepsSaved = before.some((line) => line.includes(`! -f "${saved}$(basename "$f")"`));
    expect(keepsSaved, "hooks.json and default.rules are saved only when no saved copy exists yet").toBe(true);
    const restores = lines.slice(copy).some((line) => line.startsWith(`cp ${saved}config.toml your-project/.codex/config.toml`));
    expect(restores, "the step puts the project's config.toml back after the copy").toBe(true);
  });

  test("the docs home page carries README's note on the two Kiro names", () => {
    const note = read("README.md")
      .split(/\r?\n/)
      .find((line) => line.includes("read the two Kiro names the other way"));
    if (note === undefined) return;
    expect(normalized(read("docs", "README.md")).includes(normalized(note)), "docs/README.md carries the note").toBe(true);
  });

  test("a review the person asks for is recorded under every Guard Policy, and no copy reads as needing strict", () => {
    const reviewer = readFileSync(at("core", "aidlc-common", "protocols", "stage-protocol-reviewer.md"), "utf8")
      .replace(/\s+/g, " ");
    expect(reviewer).toContain(
      "**A review the person asks for.** When the person asks for a review of a stage, or of a Unit they already " +
        "approved, record it through AI-DLC the first time they ask, under every Guard Policy",
    );
    expect(reviewer).toContain("Never write a review file by hand, and never offer to change the Guard Policy to get a review.");
    expect(reviewer).toContain(
      "the engine asks for no recovery review on its own (a review the person asks for still runs, as above)",
    );
    // A live agent read this pairing as "no recorded review under relaxed or off".
    const stale = /the receipt stays valid and no recovery review is requested/;
    const copies = [...filesBelow(at("docs"), ".md"), ...filesBelow(at("core", "aidlc-common"), ".md")]
      .filter((file) => stale.test(readFileSync(file, "utf8").replace(/\s+/g, " ")));
    expect(copies).toEqual([]);
  });

  test("documented Guard Policy defaults match every core scope's frontmatter", () => {
    const policies = new Map(scopeNames.map((scope) => [scope, scopeGuardPolicy(scope)]));
    const byPolicy = (value: string): string[] =>
      scopeNames.filter((scope) => policies.get(scope) === value);

    // Each clause names its scopes, or covers the remainder ("the rest",
    // "the other seven"); every policy that some scope uses must appear.
    const expectClauses = (label: string, sentence: string): void => {
      const clauses = policyClauses(normalized(sentence));
      const named = new Set<string>();
      let remainder: { value: string; body: string } | null = null;
      for (const [value, body] of clauses) {
        if (/^the (?:rest|other \w+)$/.test(body)) {
          remainder = { value, body };
          continue;
        }
        const names = nameList(body);
        expect(names, `${label}: ${value}`).toEqual(byPolicy(value));
        for (const name of names) named.add(name);
      }
      if (remainder !== null) {
        const rest = scopeNames.filter((scope) => !named.has(scope));
        expect(rest, `${label}: ${remainder.value} (remainder)`).toEqual(byPolicy(remainder.value));
        const count = /^the other (\w+)$/.exec(remainder.body)?.[1];
        if (count !== undefined) {
          expect(count, `${label}: remainder count`).toBe(numberWord(rest.length));
        }
      }
      for (const value of GUARD_POLICY_WORDS) {
        if (byPolicy(value).length > 0) expect(clauses.has(value), `${label}: names ${value}`).toBe(true);
      }
    };

    expectClauses(
      "05-scopes-and-depth summary",
      sliceBetween(read("docs", "guide", "05-scopes-and-depth.md"), "a default Guard Policy value (", "; see [Guard Policy]"),
    );
    expectClauses(
      "04-scopes guard_policy row",
      sliceBetween(read("docs", "harness-engineering", "04-scopes.md"), "The shipped defaults are ", ". A memory layer"),
    );
    expectClauses(
      "composer knowledge",
      sliceBetween(
        normalized(read("core", "knowledge", "aidlc-composer-agent", "composing.md")),
        "the core defaults are ",
        "; a plugin scope",
      ),
    );

    const defaults = sliceBetween(
      read("docs", "guide", "13-customization.md"),
      "#### Defaults per scope",
      "#### The three places to set it",
    );
    const rows = defaults
      .split("\n")
      .filter((line) => /^\| [a-z]/.test(line))
      .map((line) => markdownCells(line));
    const tabled = new Map(rows.map(([names, value]) => [value, nameList(names)]));
    expect(tabled.size, "13-customization table: one row per value").toBe(rows.length);
    for (const value of GUARD_POLICY_WORDS) {
      expect(tabled.get(value) ?? [], `13-customization table: ${value}`).toEqual(byPolicy(value));
    }
    const shipsOff = /^(.+?) ships? with `off`\./m.exec(defaults);
    if (byPolicy("off").length > 0) {
      expect(shipsOff, "13-customization names the scopes that ship off").not.toBeNull();
      expect(nameList(shipsOff![1]), "13-customization ships-off sentence").toEqual(byPolicy("off"));
    } else {
      expect(shipsOff, "13-customization says a scope ships off, but none does").toBeNull();
    }

    // A per-scope section that states its default must state the right one.
    const perScope = (label: string, text: string, heading: RegExp): void => {
      for (const section of text.split(/^(?=#{2,3} )/m)) {
        const scope = heading.exec(section)?.[1];
        const expected = scope === undefined ? undefined : policies.get(scope);
        if (expected === undefined) continue;
        const claims = normalized(section).matchAll(
          /Guard Policy(?:\]\([^)]*\))? defaults to (strict|relaxed|off)\b/g,
        );
        for (const claim of claims) expect(claim[1], `${label} ${scope}`).toBe(expected);
      }
    };
    perScope("workflow-profiles", read("docs", "guide", "workflow-profiles.md"), /^## `([a-z][a-z-]+)`/);
    perScope("05-scopes-and-depth", read("docs", "guide", "05-scopes-and-depth.md"), /^### ([a-z][a-z-]+)\n/);
  });

  test("workspace CLI docs follow the implemented public and hidden routes", () => {
    const lib = read("core", "tools", "aidlc-lib.ts");
    const workspaceBlock = sliceBetween(
      lib,
      "export const WORKSPACE_VERBS: ReadonlySet<string> = new Set([",
      "]);",
    );
    const workspaceVerbs = quotedTokens(workspaceBlock, /"([a-z][a-z-]+)"/g);
    expect(workspaceVerbs).toEqual(["intent", "space", "space-create"]);

    const cliGuide = read("docs", "guide", "12-cli-commands.md");
    for (const verb of workspaceVerbs) expect(cliGuide).toContain(`/aidlc ${verb}`);
    const hiddenUtilityRoutes = new Map([
      ["codekb-path", "aidlc engine workspace codekb"],
      ["select-plugins", "aidlc config"],
    ]);
    for (const [verb, route] of hiddenUtilityRoutes) {
      expect(workspaceVerbs).not.toContain(verb);
      expect(cliGuide).toContain(route);
    }
    expect(workspaceVerbs).not.toContain("codekb-scope-diff");
    expect(workspaceVerbs).not.toContain("codekb-snapshot");
    expect(workspaceVerbs).not.toContain("codekb-publish");
    expect(cliGuide).toContain("direct utility invocation");
    expect(cliGuide).toContain("not an `/aidlc codekb-scope-diff` command");

    const helpTail = sliceBetween(
      read("core", "tools", "aidlc-utility.ts"),
      "const HELP_TEXT_TAIL = `",
      "`;",
    );
    for (const verb of hiddenUtilityRoutes.keys()) expect(helpTail).not.toContain(verb);
  });

  test("Codex onboarding fills and rendered output name the emitted agent TOML directory", () => {
    const rendered = renderOnboarding(
      read("core", "templates", "onboarding-harness.md"),
      codexOnboardingFills,
    );
    for (const body of [rendered, read("dist", "codex", ".codex", "onboarding.md")]) {
      expect(body).toContain("`.codex/agents/` TOMLs");
      expect(body).not.toContain("transposed into `.agents/` TOMLs");
    }
  });

  test("private package metadata names the multi-harness repository", () => {
    const pkg = JSON.parse(read("package.json")) as {
      name: string;
      description: string;
      repository: { url: string; directory?: string };
    };
    expect(pkg.name).toBe("aidlc-workflows-dev");
    expect(pkg.description).toContain("multi-harness");
    expect(pkg.repository.url).toBe("https://github.com/awslabs/aidlc-workflows");
    expect(pkg.repository.directory).toBeUndefined();
    expect(read("bun.lock")).toContain(`"name": "${pkg.name}"`);
  });

  // A count on this line is one every PR that adds a tool has to change, and
  // two such PRs merge clean against main and go red only in the queue.
  test("README tool inventory names the authored aidlc tools without a count", () => {
    const line = read("README.md")
      .split(/\r?\n/)
      .find((text) => text.startsWith("- `core/tools/` - "));
    expect(line).toBeDefined();
    expect(line).toContain("aidlc-*.ts engine and authoring tools");
    expect(line?.slice(0, line.indexOf("aidlc-*.ts"))).not.toMatch(/\d/);
  });

  test("documented model-pinning tier projections match TIER_PROJECTIONS", () => {
    // The authored table is the single source of truth; every prose copy of it
    // is derived here rather than trusted. The cell convention is shared by
    // both surfaces: `model: <m>` then either a pinned effort or the explicit
    // statement that the key is absent.
    const claudeCell = (tier: Tier): string => {
      const { model, effort } = TIER_PROJECTIONS[tier].claude;
      return effort === null
        ? `\`model: ${model}\`, no \`effort:\` line`
        : `\`model: ${model}\`, \`effort: ${effort}\``;
    };
    const codexCell = (tier: Tier): string => {
      const { model, effort } = TIER_PROJECTIONS[tier].codex;
      if (model === null && effort === null) {
        return "no `model`/`model_reasoning_effort` keys";
      }
      if (model === null) {
        return `model omitted, \`model_reasoning_effort = "${effort}"\``;
      }
      return effort === null
        ? `\`model = "${model}"\`, reasoning effort omitted`
        : `\`model = "${model}"\`, \`model_reasoning_effort = "${effort}"\``;
    };
    const opencodeCell = (tier: Tier): string => {
      const { model, variant } = TIER_PROJECTIONS[tier].opencode;
      if (model === null && variant === null) {
        return "no `model:`/`variant:` keys";
      }
      if (model === null) return `model omitted, \`variant: ${variant}\``;
      return variant === null
        ? `\`model: ${model}\`, variant omitted`
        : `\`model: ${model}\`, \`variant: ${variant}\``;
    };

    const agentSystemTable = sliceBetween(
      read("docs", "reference", "05-agent-system.md"),
      "| Tier | Claude Code (.md frontmatter) |",
      "Key facts behind the table:",
    );
    const claudeSurfaces: [string, string][] = [
      [
        "docs/reference/05-agent-system.md",
        agentSystemTable,
      ],
      [
        "docs/reference/14-claude-features.md",
        sliceBetween(
          read("docs", "reference", "14-claude-features.md"),
          "| Tier | Agents | Claude Code projection | Rationale |",
          "An omitted `effort:` key",
        ),
      ],
    ];

    for (const tier of TIERS) {
      for (const [label, table] of claudeSurfaces) {
        const row = table.split("\n").find((line) => line.startsWith(`| \`${tier}\``));
        expect(row, `${label} must carry a row for the ${tier} tier`).toBeDefined();
        expect(
          normalized(row as string),
          `${label} must state the shipped Claude projection for ${tier}`,
        ).toContain(normalized(claudeCell(tier)));
      }

      const agentSystemRow = agentSystemTable
        .split("\n")
        .find((line) => line.startsWith(`| \`${tier}\``));
      expect(agentSystemRow, `agent-system must carry a row for the ${tier} tier`).toBeDefined();
      const cells = markdownCells(agentSystemRow as string);
      expect(
        normalized(cells[2]),
        `agent-system must state the shipped Codex projection for ${tier}`,
      ).toContain(normalized(codexCell(tier)));
      expect(
        normalized(cells[5]),
        `agent-system must state the shipped opencode projection for ${tier}`,
      ).toContain(normalized(opencodeCell(tier)));
    }

    // Effort-stepping claims. `judgment` is the only tier that inherits the
    // session effort; any doc calling a single tier the only downgrade is wrong
    // the moment a second tier pins one.
    const pinned = TIERS.filter((tier) => TIER_PROJECTIONS[tier].claude.effort !== null);
    expect(pinned.length, "expected at least one tier to pin a Claude effort").toBeGreaterThan(0);
    if (pinned.length > 1) {
      const narrativePaths = [
        ["core", "tools", "aidlc-tiers.ts"],
        ["docs", "guide", "13-customization.md"],
        ["docs", "harness-engineering", "03-adding-an-agent.md"],
        ["docs", "reference", "05-agent-system.md"],
        ["docs", "reference", "14-claude-features.md"],
        ["docs", "reference", "agents", "README.md"],
        ["harness", "codex", "emit.ts"],
        ["scripts", "package.ts"],
        ["tests", "unit", "t216-agent-tier-projection.test.ts"],
      ];
      for (const path of narrativePaths) {
        const text = normalized(read(...path));
        for (const claim of [
          "a mid-size model, session effort",
          "only for templated work",
          "the one deliberate downgrade",
          "the one tier that steps effort down",
          "absence is the contract for judgment and balanced",
          "absence is deliberate for the first two tiers",
          "templated agents additionally reduce effort",
          "balanced -> `model: sonnet` with no effort pin",
          "mid-size model at session effort suffices",
          "balanced pins a model but inherits effort",
          "inherit contract for judgment/balanced agents",
          "effort: is pinned for templated agents and ABSENT everywhere else",
        ]) {
          expect(
            text,
            `${path.join("/")} must not claim a single stepped-down tier while ${codeList([...pinned])} all pin an effort`,
          ).not.toContain(claim);
        }
      }
    }

    // Two tier names that project identically must say so, or a reader infers
    // two rungs where the shipped projection has one.
    const sortDeep = (value: unknown): unknown =>
      value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value as object)
              .sort()
              .map((key) => [key, sortDeep((value as Record<string, unknown>)[key])]),
          )
        : value;
    const identical =
      JSON.stringify(sortDeep(TIER_PROJECTIONS.balanced)) ===
      JSON.stringify(sortDeep(TIER_PROJECTIONS.templated));
    const agentSystem = normalized(read("docs", "reference", "05-agent-system.md"));
    const equivalenceNote = "`balanced` and `templated` currently project IDENTICALLY in every harness";
    if (identical) {
      expect(
        agentSystem,
        "balanced and templated project identically, so the reference must say so",
      ).toContain(normalized(equivalenceNote));
    } else {
      expect(
        agentSystem,
        "balanced and templated no longer project identically, so the equivalence note must go",
      ).not.toContain(normalized(equivalenceNote));
    }
  });

  test("documented ars: examples are valid stage frontmatter as written", () => {
    // Authors copy these blocks into a stage: each must parse whole, comments
    // included, keep every documented child, and validate.
    const stage = (block: string): string =>
      `---\nslug: syn-example\nphase: construction\nexecution: ALWAYS\ncondition: x\nlead_agent: aidlc-quality-agent\nmode: inline\n${block}inputs: a\noutputs: b\n---\n`;
    for (const doc of ["docs/reference/15-stage-definition.md", "docs/harness-engineering/10-authoring-a-plugin.md"]) {
      const blocks = [...read(doc).matchAll(/```yaml\n(ars:\n[\s\S]*?)```/g)].map((match) => match[1]);
      expect(blocks.length, doc).toBeGreaterThan(0);
      for (const block of blocks) {
        const parsed = parseStageFrontmatter(stage(block)) as { ars?: Record<string, unknown> };
        const result = validateStageFrontmatter(parsed);
        expect(result.valid ? [] : result.errors, `${doc}:\n${block}`).toEqual([]);
        const documented = [...block.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]);
        expect(Object.keys(parsed.ars ?? {}).sort(), doc).toEqual([...new Set(documented)].sort());
      }
    }
  });

  test("documented agent stage-involvement matrix matches stage frontmatter", () => {
    const lead = new Map<string, number>();
    const support = new Map<string, number>();
    const bump = (map: Map<string, number>, key: string): void => {
      map.set(key, (map.get(key) ?? 0) + 1);
    };

    for (const path of filesBelow(at("core", "aidlc-common", "stages"), ".md")) {
      const frontmatter = sliceBetween(readFileSync(path, "utf8"), "---", "\n---");
      const leadAgent = frontmatter.match(/^lead_agent:\s*(\S+)$/m)?.[1];
      if (leadAgent?.startsWith("aidlc-")) bump(lead, leadAgent);
      const block = frontmatter.match(/^support_agents:\s*\n((?:[ \t]*-[ \t]*\S+[ \t]*\n?)+)/m)?.[1];
      for (const entry of block?.split("\n") ?? []) {
        const agent = entry.replace(/^[ \t]*-[ \t]*/, "").trim();
        if (agent.startsWith("aidlc-")) bump(support, agent);
      }
    }
    expect(lead.size, "expected lead_agent frontmatter on the stage set").toBeGreaterThan(0);

    const matrixPaths = [
      ["docs", "reference", "05-agent-system.md"],
      ["docs", "reference", "agents", "README.md"],
    ];
    const matrices = matrixPaths.map((path) => {
      const matrix = sliceBetween(
        read(...path),
        "| Agent | Bash Expected Use | WebSearch Expected Use | Tier | Lead Stages | Support Stages |",
        "**Observations:**",
      );
      const rows = matrix
        .split("\n")
        .map((line) => line.split("|").map((cell) => cell.trim()))
        .filter((cells) => cells[1]?.startsWith("aidlc-"));
      expect(rows.length, `${path.join("/")} must have one row per domain-expert agent`).toBe(11);
      return { path, rows };
    });

    for (const { path, rows } of matrices) {
      for (const cells of rows) {
        const agent = cells[1];
        const expectedLead = lead.get(agent) ?? 0;
        const expectedSupport = support.get(agent) ?? 0;
        expect(
          [Number(cells[5]), Number(cells[6]), Number(cells[7])],
          `${path.join("/")} ${agent} matrix row`,
        ).toEqual([expectedLead, expectedSupport, expectedLead + expectedSupport]);
      }
    }

    // The "broadest involvement" observation is a claim about the same numbers,
    // and it drifted independently of the table it summarises.
    const totals = matrices[0].rows.map((cells) => ({
      agent: cells[1],
      total: Number(cells[7]),
    }));
    const broadestTotal = Math.max(...totals.map((row) => row.total));
    const broadest = totals.filter((row) => row.total === broadestTotal);
    for (const path of matrixPaths) {
      const observations = sliceBetween(read(...path), "**Observations:**", "\n---");
      expect(
        broadest.some((row) =>
          normalized(observations).includes(
            `${row.agent} has the broadest stage involvement (${row.total} stages`,
          ),
        ),
        `${path.join("/")} must name a broadest agent with ${broadestTotal} stages`,
      ).toBe(true);
    }
    const agentGuide = normalized(read("docs", "guide", "06-agents.md"));
    expect(
      broadest.some(
        (row) =>
          agentGuide.includes(row.agent) &&
          agentGuide.includes(`(${row.total} stages across 3 phases)`),
      ),
      `the guide must name a broadest agent with ${broadestTotal} stages`,
    ).toBe(true);
  });

  test("the stage reference's scope listings are the compiled plans", () => {
    const order = (JSON.parse(read("dist", "claude", ".claude", "tools", "data", "stage-graph.json")) as Array<{
      slug: string;
    }>).map((stage) => stage.slug);
    const listings = filesBelow(at("docs", "reference", "04-stages"), ".md").flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/^\$ aidlc engine graph scope ([a-z][a-z-]*)\r?\n([\s\S]*?)^```/gm)].map(
        ([, scope, body]) => ({ where: `${basename(file)} ${scope}`, scope, lines: body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) }),
      ),
    );
    expect(listings.length, "the stage reference shows at least one compiled plan").toBeGreaterThan(0);
    for (const { where, scope, lines } of listings) {
      expect(scopeGrid[scope], `${where}: a shipped scope`).toBeDefined();
      const plan = order.filter((slug) => scopeGrid[scope].stages[slug] === "EXECUTE");
      // A "..." line stands for stages left out; every other line is the plan's next stage.
      let next = 0;
      let skipped = false;
      for (const line of lines) {
        if (line === "...") {
          skipped = true;
          continue;
        }
        const found = plan.indexOf(line, next);
        expect(found, `${where}: ${line} is on the plan, in order`).toBeGreaterThanOrEqual(next);
        if (!skipped) expect(line, `${where}: the stage after ${plan[next - 1] ?? "the start"}`).toBe(plan[next]);
        next = found + 1;
        skipped = false;
      }
      if (!skipped) expect(next, `${where}: the listing ends where the plan ends`).toBe(plan.length);
    }
    for (const slug of ["code-generation", "build-and-test"]) expect(scopeGrid.infra.stages[slug]).toBe("EXECUTE");
    const construction = normalized(read("docs", "reference", "04-stages", "construction.md"));
    expect(/infra (?:runs no Code Generation|has neither)/.test(construction), "construction.md says infra skips them").toBe(false);
  });

  test("the stage reference's Refined Mockups condition is the stage's own", () => {
    const condition = String(parseStageFrontmatter(read("core", "aidlc-common", "stages", "inception", "refined-mockups.md")).condition);
    const metadata = sliceBetween(read("docs", "reference", "04-stages", "inception.md"), "## Stage 2.5: Refined Mockups", "### Purpose");
    const row = metadata.match(/^\| Condition\s*\| (.*?) \|\r?$/m)?.[1];
    expect(row).toBe(`CONDITIONAL -- ${condition[0].toLowerCase()}${condition.slice(1)}`);
  });

  test("the plugin chapter does not call a plugin's house rules deferred", () => {
    // The reference plugin ships house rules, and its own tests validate and compose it.
    const manifest = JSON.parse(read("plugins", "test-pro", ".aidlc-plugin", "plugin.json")) as {
      aidlc?: { contributes?: Record<string, string> };
    };
    expect(manifest.aidlc?.contributes?.memory).toBe("memory/");
    expect(existsSync(at("plugins", "test-pro", "memory", "rules.md"))).toBe(true);
    const chapter = normalized(read("docs", "reference", "18-plugin-mechanism.md"));
    expect(/rejects a `memory` contribution/.test(chapter), "the chapter says validate rejects memory").toBe(false);
    expect(/merge of a plugin's `memory\/` subtree/.test(chapter), "the chapter lists memory as deferred").toBe(false);
  });

  test("the stage reference says support agents take part only when collaborators are on", () => {
    const shipsOn = scopeNames.filter(
      (scope) => frontmatterScalar(read("core", "scopes", `aidlc-${scope}.md`), "collaborators") === "on",
    );
    expect(shipsOn.length, "a shipped scope runs with collaborators off").toBeLessThan(scopeNames.length);
    const phases = new Set(
      filesBelow(at("core", "aidlc-common", "stages"), ".md")
        .filter((file) => /^support_agents:[ \t]*\r?\n[ \t]+-[ \t]+aidlc-/m.test(readFileSync(file, "utf8")))
        .map((file) => file.split(/[\\/]/).at(-2) ?? ""),
    );
    expect(phases.size, "stages that declare support agents").toBeGreaterThan(0);
    for (const phase of phases) {
      const page = normalized(read("docs", "reference", "04-stages", `${phase}.md`));
      expect(page.includes("collaborators"), `docs/reference/04-stages/${phase}.md names the collaborators setting`).toBe(true);
    }
    for (const file of filesBelow(at("docs", "reference", "04-stages"), ".md")) {
      for (const clause of normalized(readFileSync(file, "utf8")).matchAll(/shipped on only for ([^;)]+)/g)) {
        expect(nameList(clause[1]), `${basename(file)}: shipped on only for`).toEqual(shipsOn);
      }
    }
    const compliance = read("docs", "reference", "05-agent-system.md")
      .split(/\r?\n/)
      .find((line) => line.startsWith("- aidlc-compliance-agent operates"));
    expect(compliance?.includes("collaborators"), "05-agent-system.md: the compliance agent needs collaborators").toBe(true);
  });

  test("every agent page that lists support stages says they need collaborators", () => {
    const shipsOn = scopeNames.filter(
      (scope) => frontmatterScalar(read("core", "scopes", `aidlc-${scope}.md`), "collaborators") === "on",
    );
    const supporters = new Set<string>();
    for (const file of filesBelow(at("core", "aidlc-common", "stages"), ".md")) {
      const { support_agents } = parseStageFrontmatter(readFileSync(file, "utf8")) as { support_agents?: unknown };
      for (const agent of Array.isArray(support_agents) ? support_agents : []) {
        if (typeof agent === "string" && agent.startsWith("aidlc-")) supporters.add(agent);
      }
    }
    expect(supporters.size, "stages that declare support agents").toBeGreaterThan(0);
    const pages = [
      { folder: ["docs", "guide", "agents"], heading: "## Stages Supported" },
      { folder: ["docs", "reference", "agents"], heading: "### Support Stages" },
    ];
    for (const agent of supporters) {
      for (const { folder, heading } of pages) {
        const page = [...folder, `${agent.replace(/^aidlc-/, "")}.md`];
        const text = read(...page);
        const start = text.indexOf(`\n${heading}\n`);
        expect(start, `${page.join("/")} has a ${heading} section`).toBeGreaterThan(-1);
        const intro = normalized(text.slice(start + heading.length + 2, text.indexOf("\n|", start)));
        expect(intro.includes("only when collaborators are on"), `${page.join("/")}: support stages need collaborators`).toBe(
          true,
        );
        const clause = intro.match(/shipped on only for ([^;)]+)/)?.[1];
        expect(nameList(clause ?? ""), `${page.join("/")}: shipped on only for`).toEqual(shipsOn);
      }
    }
  });

  test("the pages that name the scopes running no Operation stage name every one", () => {
    const graph = JSON.parse(read("dist", "claude", ".claude", "tools", "data", "stage-graph.json")) as Array<{
      slug: string;
      phase: string;
    }>;
    const operation = graph.filter((stage) => stage.phase === "operation").map((stage) => stage.slug);
    const none = Object.keys(scopeGrid)
      .filter((scope) => operation.every((slug) => scopeGrid[scope].stages[slug] !== "EXECUTE"))
      .sort();
    expect(none.length, "scopes that run no Operation stage").toBeGreaterThan(0);
    for (const path of [
      ["docs", "reference", "diagrams.md"],
      ["docs", "guide", "04-phases-and-stages.md"],
    ]) {
      const text = normalized(read(...path));
      const claims = [...text.matchAll(/([^.();]*) run none of them/g)];
      expect(claims.length, `${path.at(-1)} names the scopes with no Operation stage`).toBeGreaterThan(0);
      for (const claim of claims) expect(nameList(claim[1]), `${path.at(-1)}`).toEqual(none);
      expect(text.includes("entire phase may be skipped for"), `${path.at(-1)} still says may be skipped`).toBe(false);
    }
  });

  test("facilitator guide quotes current scope sizes, depth defaults, and doctor rows", () => {
    const guide = read("docs", "guide", "facilitator-guide.md");
    const flat = normalized(guide);
    const stageCount = (scope: string): string => {
      const stages = scopeGrid[scope]?.stages;
      if (!stages) throw new Error(`missing compiled grid entry for ${scope}`);
      return `${runsAfterSetup(stages)} / ${afterSetup.length}`;
    };

    const rows = [...guide.matchAll(/^\| [^|]+ \| `\/aidlc ([a-z][a-z-]+) [^`]*` \| (\d+ \/ \d+) \|$/gm)];
    expect(rows.length, "the side-task table lists at least one scope").toBeGreaterThan(0);
    for (const [, scope, count] of rows) expect(count, `${scope} stage count`).toBe(stageCount(scope));
    // The guide reads the replies row as a warning; that holds only while
    // doctor prints it as one.
    expect(read("core", "tools", "aidlc-utility.ts")).toMatch(
      /severity: "warn",\s*label: `Your replies are not being recorded: /,
    );
    expect(flat).toContain(`\`feature\` runs every stage (${stageCount("feature")})`);
    const [classicRan, classicTotal] = stageCount("classic").split(" / ");
    expect(flat).toContain(`\`classic\`, the default, runs ${classicRan} of ${classicTotal} stages`);
    expect(flat).toContain(`It is a ${stageCount("workshop").split(" / ")[0]}-stage run`);

    const depthNames = (start: string, end: string): string[] =>
      [...sliceBetween(flat, start, end).matchAll(/`([a-z][a-z-]+)`/g)].map((match) => match[1]);
    const depthOf = (scope: string): string | null =>
      frontmatterScalar(read("core", "scopes", `aidlc-${scope}.md`), "depth");
    const minimal = depthNames("<the work>`.", "already default to `Minimal`");
    const standard = depthNames("already default to `Minimal`.", "default to `Standard`");
    expect(minimal.length).toBeGreaterThan(0);
    expect(standard.length).toBeGreaterThan(0);
    for (const scope of minimal) expect(depthOf(scope), `${scope} depth`).toBe("Minimal");
    for (const scope of standard) expect(depthOf(scope), `${scope} depth`).toBe("Standard");

    const protocol = read("core", "aidlc-common", "protocols", "stage-protocol.md");
    expect(protocol).toContain("| Minimal | ~2-4 per stage |");
    expect(protocol).toContain("| Standard | ~5-8 per stage |");
    expect(flat).toContain("it aims for about 2 to 4");
    expect(flat).toContain("a stage aims for about 5 to 8 questions");

    // Every doctor, setup-check, and refusal phrase the guide quotes is one the
    // tools still print.
    const printed = [
      read("core", "tools", "aidlc-utility.ts"),
      read("core", "tools", "aidlc-doctor.ts"),
      read("core", "tools", "aidlc-init.ts"),
      read("core", "tools", "aidlc-model-policy.ts"),
      read("core", "tools", "aidlc-config-diagnostics.ts"),
      read("core", "tools", "aidlc-plugin.ts"),
      read("core", "tools", "aidlc-state.ts"),
      read("core", "hooks", "aidlc-plan-approval-guard.ts"),
    ].join("\n");
    for (const phrase of [
      "Setup check - ",
      "hook PATH ready",
      "on this shell's PATH only",
      "every agent uses your ",
      "session's model and effort",
      "Runtime hook PATH",
      "Hooks last fired: ",
      "Hooks have never executed although this workflow has progressed",
      "Hook heartbeat data",
      "Your replies are not being recorded: ",
      "AI-DLC is not on the build step",
      "a change goes through only inside one Unit's own prepared worktree",
      "Select Construction Execution: serial",
      "AIDLC_DISABLE_PLAN_APPROVAL_GUARD",
    ]) {
      expect(flat, `guide quotes ${phrase}`).toContain(phrase.trim());
      expect(printed, `tools print ${phrase}`).toContain(phrase);
    }

    // The claims these pages used to make are gone. Doctor no longer warns
    // about plugins on a host that keeps no plugin list.
    expect(flat).not.toContain("Plugins: 1 need attention");
    expect(flat).not.toContain("run sync through the host SessionStart adapter");
    const onboarding = read("docs", "guide", "onboarding.md");
    expect(onboarding).not.toContain("never trapped");
    expect(onboarding).not.toContain("None is a bug");
    expect(read("docs", "reference", "06-hooks-and-tools.md")).not.toContain("can never trap the session");
    expect(read("docs", "guide", "harnesses", "copilot.md")).not.toContain("the doctor pins the floor");
  });

  test("every version a page tells you to switch or pin to is one the native install can select", () => {
    // 2.8.0 is the first release published with native binaries; `aidlc use`
    // and `aidlc config --pin` stop with "No published native release" on one
    // before it.
    const pages = [...filesBelow(at("docs"), ".md"), at("README.md")];
    const named: string[] = [];
    for (const page of pages) {
      for (const match of readFileSync(page, "utf8").matchAll(/(?:aidlc use|--pin) (\d+\.\d+\.\d+(?:-preview\.\d{8}\.\d+)?)/g)) {
        named.push(match[1]);
        expect(compareVersions(match[1], "2.8.0"), `${basename(page)} names ${match[0]}`).toBeGreaterThanOrEqual(0);
      }
    }
    expect(named.length).toBeGreaterThan(0);
  });
});
