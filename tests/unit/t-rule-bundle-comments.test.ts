// covers: function:readRuleBundle, function:isSubstantiveRuleText, function:withoutCommentBlocks, hook:aidlc-deliver-stage-rules
//
// The rules a stage hands the agent, and a helper it dispatches, are the rule
// files' text without their HTML comment blocks: the notes the shipped
// templates leave for the person who edits them (#3542). Every line the team
// wrote reaches the agent byte for byte, a comment-looking line in their own
// code included; the files on disk are never written.
//
// A step hands AI-DLC's own rules for every agent first: the stage protocol's
// `## Rules every agent follows` section. A new project's org.md carries a copy
// of it for a teammate on an older AI-DLC; a step that hands the section leaves
// that copy out of org.md, only on an exact match (line endings aside), and a
// step without the section leaves nothing out.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphStage } from "../../core/tools/aidlc-graph.ts";
import { withoutCommentBlocks } from "../../core/tools/aidlc-markdown.ts";
import { placeRulesBlock, renderRulesBlock } from "../../core/tools/aidlc-plugin.ts";
import { isSubstantiveRuleText, readRuleBundle, rulesContentEntries } from "../../core/tools/aidlc-steering.ts";
import { augmentDispatchRules } from "../../dist/claude/.claude/hooks/aidlc-deliver-stage-rules.ts";
import {
  AGENT_RULES_HEADING,
  agentRulesLabel,
  agentRulesText,
  AIDLC_MEMORY_SRC,
  cleanupTestProject,
  REPO_ROOT,
  setupIntegrationProject,
  STAGE_PROTOCOL_SRC,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const TEMPLATES = join(REPO_ROOT, "core", "memory");
const made: string[] = [];
const projects: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  for (const proj of projects) cleanupTestProject(proj);
});

function template(name: string): string {
  return readFileSync(join(TEMPLATES, name), "utf-8");
}

// What the stage hands the agent for each file, by name; a name missing from
// the result was left out as holding no rule.
function deliver(files: Record<string, string>): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-rule-comments-"));
  made.push(dir);
  const entries = Object.entries(files).map(([name, text]) => {
    writeFileSync(join(dir, name), text, "utf-8");
    return { rel: name, abs: join(dir, name) };
  });
  const bundle = readRuleBundle(entries);
  expect(bundle.error).toBeNull();
  for (const [name, text] of Object.entries(files)) expect(readFileSync(join(dir, name), "utf-8")).toBe(text);
  return new Map(bundle.content.map((entry) => [entry.path, entry.text]));
}

// The shipped templates write each note as its own top-level comment block:
// the lines from one starting `<!--` through the line holding its `-->`.
function templateCommentLines(text: string): Set<number> {
  const lines = text.split(/\r?\n/);
  const inside = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<!--")) continue;
    let j = i;
    while (!lines[j].includes("-->")) j++;
    for (let k = i; k <= j; k++) inside.add(k);
    i = j;
  }
  return inside;
}

// The delivered text is the file without its comment blocks: the same
// non-blank lines outside them, in order and byte for byte (line endings
// included), no comment left, and no run of blank lines where one stood.
function expectWithoutTemplateComments(delivered: string | undefined, file: string): void {
  expect(delivered).toBeDefined();
  const text = delivered ?? "";
  const comments = templateCommentLines(file);
  const kept = file.split(/(?<=\n)/).filter((line, i) => !comments.has(i) && line.trim() !== "");
  expect(text.split(/(?<=\n)/).filter((line) => line.trim() !== "")).toEqual(kept);
  expect(text).not.toContain("<!--");
  expect(text).not.toMatch(/\n\r?\n\r?\n/);
}

const TEAM_LINES: Record<string, string> = {
  "## Way of Working": "We use trunk-based development; branches live one day at most.",
  "## Walking Skeleton": "We skip the walking skeleton; our pipeline is mature.",
  "## Testing Posture": "Every change ships with a unit test that fails first.",
  "## Guard Policy": "Mode: strict",
  "## Deployment": "We deploy on merge to staging.",
  "## Code Style": "- Prefer named exports over default exports",
  "## Forbidden": "- NEVER commit secrets or .env files (affirmed 2026-11-05)",
  "## Mandated": "- ALWAYS run the linter before a commit (affirmed 2026-11-05)",
  "## Corrections": "- Name each test after the behaviour it checks (learned 2026-11-05)",
};

// The team's lines, each right under its heading, as the gate writes them.
function withTeamLines(text: string, lines: Record<string, string> = TEAM_LINES): string {
  let out = text;
  for (const [heading, line] of Object.entries(lines)) {
    const at = out.indexOf(`${heading}\n`);
    expect(at, heading).toBeGreaterThanOrEqual(0);
    const after = at + heading.length + 1;
    out = `${out.slice(0, after)}\n${line}\n${out.slice(after)}`;
  }
  return out;
}

describe("the rules a stage delivers leave out the templates' comments", () => {
  test("a stock team.md and project.md deliver nothing", () => {
    const delivered = deliver({ "team.md": template("team.md"), "project.md": template("project.md") });
    expect([...delivered.keys()]).toEqual([]);
  });

  test("a team.md with the team's lines delivers every one and no template comment text", () => {
    const team = withTeamLines(template("team.md"));
    const delivered = deliver({ "team.md": team }).get("team.md");
    expectWithoutTemplateComments(delivered, team);
    for (const line of Object.values(TEAM_LINES)) expect(delivered).toContain(`\n${line}\n`);
    expect(delivered).toContain("> This team's affirmed practices and corrections.");
    expect(delivered).not.toContain("Affirmed during practices-discovery");
    expect(delivered?.endsWith(`## Corrections\n\n${TEAM_LINES["## Corrections"]}\n`)).toBe(true);
  });

  test("project.md and org.md are delivered without their notes", () => {
    const project = withTeamLines(template("project.md"), { "## Tech Stack": "TypeScript on Bun; PostgreSQL 16." });
    const org = template("org.md");
    const delivered = deliver({ "org.md": org, "project.md": project });
    expectWithoutTemplateComments(delivered.get("org.md"), org);
    expectWithoutTemplateComments(delivered.get("project.md"), project);
    expect(delivered.get("org.md")).toContain("## Guard Policy\n\n## Deployment\n");
    expect(delivered.get("org.md")?.endsWith("## Corrections\n")).toBe(true);
  });

  test("a rule inside a comment-looking block the team wrote stays", () => {
    const team = [
      "# Team-Level Rules",
      "",
      "## Code Style",
      "",
      "<!-- Team-specific conventions beyond the linter. -->",
      "",
      "```html",
      "<!-- Every page starts with this licence header -->",
      "```",
      "",
      "    <!-- an indented example, kept as code -->",
      "",
      "<!-- note --> NEVER inline styles",
      "- Prefer named exports (learned 2026-11-01) <!-- cid:intent:code-generation:abc -->",
      "",
      "> <!-- quoted note -->",
      "> ALWAYS keep the changelog current",
      "",
      "<!-- a note",
      "over three",
      "lines -->",
      "",
      "## Corrections",
      "",
    ].join("\n");
    expect(deliver({ "team.md": team }).get("team.md")).toBe([
      "# Team-Level Rules",
      "",
      "## Code Style",
      "",
      "```html",
      "<!-- Every page starts with this licence header -->",
      "```",
      "",
      "    <!-- an indented example, kept as code -->",
      "",
      "<!-- note --> NEVER inline styles",
      "- Prefer named exports (learned 2026-11-01) <!-- cid:intent:code-generation:abc -->",
      "",
      "> ALWAYS keep the changelog current",
      "",
      "## Corrections",
      "",
    ].join("\n"));
  });

  test("a comment left open keeps every line after it, and a note between two lines leaves both", () => {
    const open = "## Forbidden\n\n<!-- a note never closed\n- NEVER force-push main\n";
    expect(deliver({ "team.md": open }).get("team.md")).toBe(open);
    const between = "## Mandated\n\n- ALWAYS tag releases\n<!-- Format: - ALWAYS [behavior] -->\n- ALWAYS sign commits\n";
    expect(deliver({ "team.md": between }).get("team.md")).toBe("## Mandated\n\n- ALWAYS tag releases\n- ALWAYS sign commits\n");
  });

  test("a CRLF team.md keeps CRLF on every line it delivers, with or without a BOM", () => {
    const lf = withTeamLines(template("team.md"));
    const crlf = lf.replaceAll("\n", "\r\n");
    const delivered = deliver({ "team.md": crlf }).get("team.md") ?? "";
    expectWithoutTemplateComments(delivered, crlf);
    expect(delivered.replaceAll("\r\n", "")).not.toContain("\n");
    const plain = deliver({ "team.md": lf }).get("team.md") ?? "";
    expect(delivered).toBe(plain.replaceAll("\n", "\r\n"));
    // The file is read as UTF-8, which takes a byte order mark off, as it always has.
    expect(deliver({ "team.md": `\uFEFF${lf}` }).get("team.md")).toBe(plain);
  });

  test("a team.md holding only comments, its own included, delivers nothing", () => {
    const team = `${template("team.md")}\n<!-- NEVER deploy on a Friday -->\n`;
    expect([...deliver({ "team.md": team }).keys()]).toEqual([]);
    expect(isSubstantiveRuleText(team)).toBe(false);
  });

  test("what holds a rule is read by structure", () => {
    expect(isSubstantiveRuleText("## Code Style\n\n    <!-- indented code -->\n")).toBe(true);
    expect(isSubstantiveRuleText("## Code Style\n\n- <!-- an empty item's note -->\n")).toBe(false);
    expect(isSubstantiveRuleText("## Code Style\n\n```\n<!-- a fenced sample -->\n```\n")).toBe(true);
  });
});

describe("the stage brief and a dispatched helper get the same rules", () => {
  test("next and the dispatch hook carry team.md without its template notes", () => {
    const proj = setupIntegrationProject();
    projects.push(proj);
    const teamPath = join(proj, "aidlc", "spaces", "default", "memory", "team.md");
    const onDisk = withTeamLines(readFileSync(teamPath, "utf-8"));
    writeFileSync(teamPath, onDisk, "utf-8");

    const contents: Array<{ path: string; text: string }> = [];
    const step = (args: string[]) => {
      const res = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-orchestrate.ts"), ...args, "--project-dir", proj], {
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout.trim()) as { kind: string; receipt?: string; rules_content?: typeof contents };
    };
    let directive = step(["next", "--scope", "mvp", "--stage", "requirements-analysis"]);
    for (let hops = 0; ; hops++) {
      contents.push(...(directive.rules_content ?? []));
      if (directive.kind !== "load-steering") break;
      expect(hops).toBeLessThan(20);
      directive = step(["continue", directive.receipt ?? ""]);
    }
    expect(directive.kind).toBe("run-stage");
    const team = contents.filter((c) => c.path === "aidlc/spaces/default/memory/team.md").map((c) => c.text).join("");
    expectWithoutTemplateComments(team, onDisk);
    expect(contents.some((c) => c.text.includes("<!--"))).toBe(false);
    expect(readFileSync(teamPath, "utf-8")).toBe(onDisk);

    const dispatched = augmentDispatchRules(
      "task",
      { subagent_type: "aidlc-product-agent", prompt: "Run .claude/aidlc-common/stages/inception/requirements-analysis.md." },
      proj,
    );
    expect(dispatched.error ?? null).toBeNull();
    const prompt = String(dispatched.updatedInput?.prompt ?? "");
    expect(prompt).toContain(team);
    expect(prompt).not.toContain("Affirmed during practices-discovery");
  });
});

const AGENT_RULES = AGENT_RULES_HEADING;
const PROTOCOL = STAGE_PROTOCOL_SRC;
const SECTION_LABEL = agentRulesLabel(".claude");
const ORG = "aidlc/spaces/default/memory/org.md";
const SHIPPED_ORG = join(AIDLC_MEMORY_SRC, "spaces", "default", "memory", "org.md");
const ORG_STAGE = {
  name: "requirements-analysis",
  slug: "requirements-analysis",
  rules_in_context: [{ path: ORG, scope: "org" }],
} as unknown as GraphStage;

// Part of the org.md a project set up on 2.8.0 still holds: its header, its
// Way of Working in the project's own voice, the language rule with the ID
// form it gave, and its Corrections note.
const ORG_2_8_0 = [
  "# Org-Level Rules",
  "",
  "> Framework defaults. Read with `team.md` and `project.md` from the active",
  "> space. The resolver loads every applicable layer; narrower layers add",
  "> specialisation and must not contradict broader policy.",
  "",
  "## Way of Working",
  "",
  "We use **trunk-based development**. All work merges to `main` via",
  "short-lived feature branches (typically resolved within 1-2 days).",
  "Long-lived branches accumulate merge debt; we avoid them.",
  "",
  "## Mandated",
  "",
  "- **Conversation language \u2014 preserved tokens**: Any literal a stage file or the stage protocol " +
    "spells in backticks and tells you to write exactly is a fixed token \u2014 keep it English, character " +
    "for character, and localize only the prose around it. This covers option labels and sentinel " +
    "VALUES, not just syntax: `[Answer]:` tags with their option letters, the mandatory final option " +
    "`X. Other (please specify)`, the assumption-confirmation options `A. Accept assumptions` / `B. " +
    "Convert to follow-up questions` (the engine compares the filled answer against the literal), the " +
    "`None.` / `None` sentinels under `## Assumptions & Open Questions` and `## Positions`, the " +
    "`AGREE:` / `OBJECT:` position prefixes, and the `**Collaborator:** <agent-slug>` first line the " +
    "engine matches exactly before it accepts a stage. Glossing such a literal when you PRESENT it to " +
    "the human is fine; what you WRITE into an artifact is the literal itself. Also preserved: the " +
    "source-register tags `[desc]`, `[scope]`, `[assumption]`, `[Q<n>]`, `[memory:M<n>]` with their " +
    "literal prefixes (`Initial description:`, `Workflow-selected scope:`); the H2 headings the " +
    "claim-sources sensor matches verbatim (`## Sources`, `## Assumptions & Open Questions`, `## " +
    "Assumption Confirmation`, `## Review`) plus any other H2 taken from a stage template, which the " +
    "`required-sections` sensor matches verbatim whenever a template is supplied (the framework ships " +
    "none, so a team's `aidlc/spaces/<active-space>/memory/templates/` is what arms that check); the " +
    "reviewer verdicts `READY` and `NOT-READY`; YAML keys and enum values inside fenced blocks " +
    "(`units`, `name`, `kind`, `depends_on`, `service | spec | ui | packaging | library`); the field " +
    "labels, status values, and checkbox states of `aidlc-state.md` and the audit shards; the " +
    "verbatim initial description decoded from `<record>/project-description.json` (the `**Project**` " +
    "state field is only its safe single-line preview); stable IDs (`FR-1`, `ENT-001`, `BR1.1`); enum " +
    "and classification values; code and identifiers; file paths; mermaid keywords; and " +
    "cross-references.",
  "",
  "## Corrections",
  "",
  "<!-- Self-learning loop appends here. -->",
  "",
].join("\n");

const RULES_ENV = ["AIDLC_RUNTIME_HARNESS_ROOT", "AIDLC_HARNESS_DIR", "AIDLC_RULES_DIR"] as const;
const savedRulesEnv = Object.fromEntries(RULES_ENV.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of RULES_ENV) {
    const value = savedRulesEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const agentRules = (): string => agentRulesText();

const crlf = (text: string): string => text.replace(/\r?\n/g, "\r\n");

const timesHanded = (content: Array<{ text: string }>): number =>
  content.map((entry) => entry.text).join("").split(AGENT_RULES).length - 1;

// What a stage that reads org.md hands the agent in a project whose org.md is
// `org`, with `protocol` as the installed stage protocol when it is not the
// one AI-DLC ships. The file on disk stays as it was.
function stageRules(org: string, protocol?: string): Array<{ path: string; text: string }> {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-agent-rules-"));
  made.push(dir);
  process.env.AIDLC_HARNESS_DIR = ".claude";
  delete process.env.AIDLC_RULES_DIR;
  delete process.env.AIDLC_RUNTIME_HARNESS_ROOT;
  if (protocol !== undefined) {
    const root = join(dir, ".claude");
    mkdirSync(join(root, "aidlc-common", "protocols"), { recursive: true });
    writeFileSync(join(root, "aidlc-common", "protocols", "stage-protocol.md"), protocol, "utf-8");
    process.env.AIDLC_RUNTIME_HARNESS_ROOT = root;
  }
  const memory = join(dir, "aidlc", "spaces", "default", "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "org.md"), org, "utf-8");
  const bundle = readRuleBundle(rulesContentEntries(ORG_STAGE, dir, "default"));
  expect(bundle.error).toBeNull();
  expect(readFileSync(join(memory, "org.md"), "utf-8")).toBe(org);
  return bundle.content;
}

describe("a step hands AI-DLC's own rules first, and org.md without the copy it carries", () => {
  test("a new project's org.md: the section once and first, then org.md as the team edits it", () => {
    const content = stageRules(readFileSync(SHIPPED_ORG, "utf-8"));
    expect(content.map((entry) => entry.path)).toEqual([SECTION_LABEL, ORG]);
    expect(content[0].text).toBe(agentRules());
    expect(content[1].text).toBe(withoutCommentBlocks(template("org.md")));
    expect(timesHanded(content)).toBe(1);
  });

  test("a CRLF checkout of both files still matches: the copy is left out once and every other line keeps its CRLF", () => {
    const content = stageRules(crlf(readFileSync(SHIPPED_ORG, "utf-8")), crlf(readFileSync(PROTOCOL, "utf-8")));
    expect(content.map((entry) => entry.path)).toEqual([SECTION_LABEL, ORG]);
    expect(content[0].text).toBe(agentRules());
    expect(content[1].text).toBe(withoutCommentBlocks(crlf(template("org.md"))));
    expect(timesHanded(content)).toBe(1);
  });

  test("a stage protocol without the section: nothing is left out of org.md", () => {
    const org = `${template("org.md")}\n${agentRules()}`;
    const protocol = readFileSync(PROTOCOL, "utf-8").replace(`\n${AGENT_RULES}\n`, "\n## Some other section\n");
    expect(protocol).not.toContain(AGENT_RULES);
    expect(stageRules(org, protocol)).toEqual([{ path: ORG, text: withoutCommentBlocks(org) }]);
  });

  test("a copy the team changed, by a word or by a line under it, is handed whole after the section", () => {
    const rules = agentRules();
    const changed = rules.replace("Make a branch for it only when they ask for one", "Make a branch for every commit");
    expect(changed).not.toBe(rules);
    for (const org of [`${template("org.md")}\n${changed}`, `${template("org.md")}\n${rules}- Squash before you push.\n`]) {
      expect(stageRules(org)).toEqual([
        { path: SECTION_LABEL, text: rules },
        { path: ORG, text: withoutCommentBlocks(org) },
      ]);
    }
  });

  test("an org-level plugin rules section after the copy: the copy is left out once and the plugin's section stays whole", () => {
    const block = renderRulesBlock("test-pro", "- Run the contract tests before a merge.\n");
    const org = placeRulesBlock(`${template("org.md")}\n${agentRules()}`, "test-pro", block);
    expect(org.endsWith(block)).toBe(true);
    const content = stageRules(org);
    expect(content.map((entry) => entry.path)).toEqual([SECTION_LABEL, ORG]);
    expect(content[1].text).toBe(withoutCommentBlocks(`${template("org.md")}\n${block}`));
    expect(timesHanded(content)).toBe(1);
  });

  test("an older project's org.md is handed as it is, after the section, and stays as it is", () => {
    expect(stageRules(ORG_2_8_0)).toEqual([
      { path: SECTION_LABEL, text: agentRules() },
      { path: ORG, text: withoutCommentBlocks(ORG_2_8_0) },
    ]);
  });
});
