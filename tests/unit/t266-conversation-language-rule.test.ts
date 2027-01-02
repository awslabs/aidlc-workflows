// covers: file:core/aidlc-common/protocols/stage-protocol.md file:core/memory/org.md function:augmentDispatchRules
//
// t266-conversation-language: the CONVERSATION-LANGUAGE rules (deterministic,
// no-LLM, no-network). They make human-readable artifacts follow the
// conversation language instead of defaulting to English (#288). They are
// AI-DLC's own rules for every agent: the `### Conversation language` part of
// the stage protocol's `## Rules every agent follows` section, which every step
// hands first. A new project's org.md carries a copy of the section for a
// teammate on an older AI-DLC.
//
// The rules are prose, so what CAN be pinned deterministically is the machinery
// around them: that they ship to every harness under the heading the engine
// reads, that the copy org.md carries is the section, that a delegated agent
// actually receives them once, and that what they say keeps its meaning.
//
// Six contracts land here:
//   (a) SHIP PARITY: the section sits under its fixed heading in the authored
//       protocol and in every harness's, with the same text (no harness token,
//       keyboard characters only, each bullet on one line); its sha256 is
//       pinned, because a project started on this release carries this text in
//       its org.md; both org.md projections of every harness are the authored
//       org.md with that copy at its end.
//   (b) WHAT TO WRITE in the language, and the protocol's structured-question
//       contract beside it.
//   (c) DELEGATED EXECUTION: a subagent never sees the conversation, so the
//       rules must arrive in its brief, once, before org.md; every harness ships
//       the surface that carries them.
//   (d) STABILITY AND TOKENS: the reply shapes that never change the language,
//       the fresh-session order, project-only saving, a source that always
//       exists, the fixed words, and no blanket English exception or
//       contradicting rule anywhere.
//   (e) PRECEDENCE: the brief outranks a saved rule, project.md outranks
//       team.md, and the bundle keeps the on-disk order those rules need.
//   (f) WRITE PATH: only the learnings step saves a switch, and no clause claims
//       the memory files for itself.
//
// MECHANISM. (a)/(b)/(d)/(f) read the shipped files directly. (c)/(e) SPAWN the
// real engine CLI to create an intent into a temp project, then call the
// shipped hook's exported pure entry in-process. Zero tokens, zero network.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_RULES_HEADING,
  agentRulesLabel,
  agentRulesText,
  REPO_ROOT,
  STAGE_PROTOCOL_SRC,
} from "../harness/fixtures.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";
import { augmentDispatchRules } from "../../dist/claude/.claude/hooks/aidlc-deliver-stage-rules.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const UTILITY = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-utility.ts");
const AUTHORED_ORG_MD = join(REPO_ROOT, "core", "memory", "org.md");
const AUTHORED_STAGE_PROTOCOL = STAGE_PROTOCOL_SRC;

// The section's sha256 as it ships now. A project started on this release
// carries this text at the end of its org.md, and the engine leaves that copy
// out only while it matches the section exactly. Before this pin changes, the
// earlier text has to join what the engine leaves out, or those projects'
// agents are handed the rules twice.
const AGENT_RULES_SHA256 = "d4112223dce308396bbce68f4bb4bbc7b1b7070eed8bc49b01874243723ecc78";

// The note a new project's org.md carries over its copy of the section.
const CARRIED_NOTE =
  "<!-- AI-DLC's rules for its agents, kept here for teammates still on an older AI-DLC. A newer AI-DLC " +
  "brings its own current copy and leaves this one out. Leave it as it is; your own rules go in the sections above. -->";

/** Reply shapes that carry no language, so a turn that is only one of them
 *  never changes the conversation language. */
const NO_SIGNAL_TURNS = [
  "`Approve`",
  "`Looks correct`",
  "an option letter or number",
  "pasted code",
  "a quoted error",
  "a path or identifier",
] as const;

/** Literals the fixed-word rule names. Each one is matched by one of AI-DLC's
 *  tools, so an agent that translated it would break a step; the rule also
 *  states the general principle, so this list pins the examples, not the set. */
const REQUIRED_TOKENS = [
  "`Approve`",
  "`Request Changes`",
  "`Approve Plan`",
  "`Looks correct`",
  "`Request changes`",
  "`[Answer]:`",
  "`Q<n>.`",
  "`A. Accept assumptions`",
  "`B. Convert to follow-up questions`",
  "`None.`",
  "`## Sources`",
  "`## Assumptions & Open Questions`",
  "`## Assumption Confirmation`",
  "`## Review`",
  "`## Initial Scope Signal`",
  "`## Consolidated Summary Confirmation`",
  "`[desc]`",
  "`[scope]`",
  "`[assumption]`",
  "`[Q<n>]`",
  "`[memory:M<n>]`",
  "`Initial description:`",
  "`Workflow-selected scope:`",
  "`workflow-selected`",
  "`**Collaborator:** <agent-slug>`",
  "`READY`",
  "`NOT-READY`",
  "`units`",
  "`depends_on`",
  "`repos`",
  "`Reached through`",
  "`interface`",
  "`existing:`",
  "`FR1`",
] as const;

/** The over-broad phrasings a review rejected. Any of these coming back means
 *  the English exception has widened from "parsed syntax" to "whole file". */
const FORBIDDEN_BLANKETS = [
  "any other tool-read file",
  "machine-parsed state files",
  "Machine-facing files stay fully English",
] as const;

/** A `## Mandated` entry of org.md that legislates artifact language. */
const LANGUAGE_RULE_LABEL = /^\*\*(?:Conversation language|Language)\b[^*]*\*\*/;

/** Prose that would countermand the rules while leaving them in place. Not an
 *  exhaustive filter; the closed shape of the section is the real guard. */
const CONTRADICTIONS = [
  /\bALWAYS\s+write\s+(?:\w+\s+){0,3}(?:in\s+)?English\b/i,
  /\brules?\s+above\s+(?:are|is)\s+advisory\b/i,
  /\bregardless\s+of\s+the\s+conversation\s+language\b/i,
  /\bdefault\s+to\s+English\b/i,
] as const;

/** Visible lines under an H2 of a memory file, reduced the way the
 *  claim-sources sensor reduces them: bullet marker stripped, trimmed, blanks,
 *  blockquotes and comments dropped. */
function sectionEntries(body: string, heading: string): string[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end))
    .map((line) => line.replace(/^ {0,3}(?:[-*+]|\d+\.)\s+/, "").trim())
    .filter((line) => line.length > 0 && !/^>/.test(line) && !/^<!--/.test(line));
}

/** The section as a harness's own stage protocol holds it. */
function treeAgentRules(engineRoot: string): string {
  return agentRulesText(readFileSync(join(engineRoot, "aidlc-common", "protocols", "stage-protocol.md"), "utf-8"));
}

/** Both org.md projections of a shipped harness: the engine-bundled seed used by
 *  the engine-only-install self-heal, and the workspace shell users copy. */
function orgMdProjections(): Array<{ label: string; path: string; engineRoot: string }> {
  const out: Array<{ label: string; path: string; engineRoot: string }> = [];
  for (const harness of HARNESS_MATRIX) {
    out.push({
      label: `${harness.name} memory-seed`,
      path: join(harness.engineRoot, "tools", "data", "memory-seed", "org.md"),
      engineRoot: harness.engineRoot,
    });
    out.push({
      label: `${harness.name} workspace shell`,
      path: join(harness.distRoot, "aidlc", "spaces", "default", "memory", "org.md"),
      engineRoot: harness.engineRoot,
    });
  }
  return out;
}

/** The authored org.md and every shipped projection, each without the copy of
 *  the section it carries, so a check of the organization's own text never
 *  reads AI-DLC's rules as one of its entries. */
function orgTexts(): Array<{ label: string; text: string }> {
  const carried = `\n${CARRIED_NOTE}\n\n${agentRulesText()}`;
  return [
    { label: "core/memory/org.md", text: readFileSync(AUTHORED_ORG_MD, "utf-8") },
    ...orgMdProjections().map(({ label, path }) => ({ label, text: readFileSync(path, "utf-8").replace(carried, "") })),
  ];
}

/** A named `###` part of the section. */
function sectionPart(name: string): string {
  const text = agentRulesText();
  const head = `\n### ${name}\n`;
  const at = text.indexOf(head);
  expect(at, `the section has its ### ${name} part`).toBeGreaterThan(-1);
  const rest = text.slice(at + head.length);
  const end = rest.indexOf("\n### ");
  return end === -1 ? rest : rest.slice(0, end);
}

/** The Conversation language part's top-level bullets, nested examples joined in. */
function languageBullets(): string[] {
  return sectionPart("Conversation language")
    .split(/\n(?=- )/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("- "))
    .map((entry) => entry.slice(2));
}

function bullet(lead: string): string {
  const found = languageBullets().find((entry) => entry.startsWith(lead));
  expect(found, `the Conversation language part has the bullet that starts "${lead}"`).toBeDefined();
  return found ?? "";
}

const CONDUCTOR = "Conductor:";
const SAVING = "Save a switch";
const DELEGATED = "Delegated lead, support or reviewer:";
const WHAT_TO_WRITE = "Write in that language";
const FIXED_WORDS = "Keep exactly as written";
const BRIEF_RULE = "write in the language your brief's `Conversation language:` line names";
const PROJECT_OVER_TEAM =
  "use a language rule in project.md (the last one under `## Corrections` when there are several), then one in team.md";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A project with one piece of work, made by the engine itself.
function projectWithWork(prefix: string): string {
  const proj = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(proj);
  const creation = spawnSync(
    BUN,
    [UTILITY, "intent-create", "--scope", "poc", "--arguments", "x", "--project-dir", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
  );
  expect(creation.status, `intent-create failed: ${creation.stdout}\n${creation.stderr}`).toBe(0);
  return proj;
}

function dispatched(proj: string, prompt: string): string {
  const result = augmentDispatchRules("task", { subagent_type: "aidlc-product-agent", prompt }, proj);
  expect(result.error ?? null, "dispatch rewrite produced no error").toBeNull();
  expect(result.changed, "the hook rewrote the delegated prompt").toBe(true);
  return String(result.updatedInput?.prompt ?? "");
}

describe("t266 conversation-language rules", () => {
  // === (a) SHIP PARITY =====================================================
  test("a: the stage protocol holds the section under the heading the engine reads, in the source and every harness", () => {
    for (const { label, root } of [
      { label: "core", root: join(REPO_ROOT, "core") },
      ...HARNESS_MATRIX.map((harness) => ({ label: harness.name, root: harness.engineRoot })),
    ]) {
      const protocol = readFileSync(join(root, "aidlc-common", "protocols", "stage-protocol.md"), "utf-8");
      const headings = protocol.replace(/\r\n/g, "\n").split("\n").filter((line) => line.trimEnd() === AGENT_RULES_HEADING);
      expect(headings.length, `${label}'s stage protocol has one "${AGENT_RULES_HEADING}" heading`).toBe(1);
      expect(treeAgentRules(root), `${label}'s section is the authored one`).toBe(agentRulesText());
    }
    expect(AGENT_RULES_HEADING).toBe("## Rules every agent follows");
  });

  test("a: the section's text is pinned, because a project started on this release carries it in its org.md", () => {
    expect(
      createHash("sha256").update(agentRulesText(), "utf-8").digest("hex"),
      "the section changed: projects started on the release that shipped the pinned text carry it in their org.md, " +
        "so that text has to join what the engine leaves out before this pin moves",
    ).toBe(AGENT_RULES_SHA256);
  });

  test("a: the section holds no harness token and only keyboard characters, each bullet on one line", () => {
    const text = agentRulesText();
    expect(text).not.toContain("{{HARNESS_DIR}}");
    expect(/^[\x20-\x7e\n]*$/.test(text), "the section is plain keyboard text").toBe(true);
    for (const line of sectionPart("Conversation language").split("\n")) {
      if (line === "") continue;
      expect(/^(?:- | {2}- )/.test(line), `a bullet or a nested example, never a wrapped line: ${JSON.stringify(line)}`).toBe(true);
    }
    expect(sectionPart("Commits").trim().split("\n").length, "the commit rule is one paragraph on one line").toBe(1);
  });

  test("a: every harness's org.md is the authored one with the section carried at its end, for an older AI-DLC", () => {
    const authored = readFileSync(AUTHORED_ORG_MD, "utf-8");
    expect(authored).not.toContain(AGENT_RULES_HEADING);
    expect(sectionEntries(authored, "Mandated").filter((entry) => LANGUAGE_RULE_LABEL.test(entry))).toEqual([]);
    const projections = orgMdProjections();
    expect(projections.length).toBe(HARNESS_MATRIX.length * 2);
    for (const { label, path, engineRoot } of projections) {
      expect(readFileSync(path, "utf-8"), `${label} is core/memory/org.md with the section carried at its end`).toBe(
        `${authored}\n${CARRIED_NOTE}\n\n${treeAgentRules(engineRoot)}`,
      );
    }
  });

  // === (b) WHAT TO WRITE ===================================================
  test("b: what to write in the language covers documents, questions, the rules agents write, and chat", () => {
    const rule = bullet(WHAT_TO_WRITE);
    for (const required of [
      "documents, plans, reviews",
      "questions (their prompt, header, option descriptions and follow-ups)",
      "the practices and rules you write for team.md and project.md",
      "chat, status and progress lines",
      "Keep the person's own words exactly as they wrote them.",
    ]) {
      expect(rule.includes(required), `what-to-write rule names: ${required}`).toBe(true);
    }
  });

  test("b: structured questions localize prose while preserving verbatim labels", () => {
    const body = readFileSync(AUTHORED_STAGE_PROTOCOL, "utf-8");
    const start = body.indexOf("### Structured questions (harness-neutral contract)");
    const end = body.indexOf("\n### ", start + 4);
    expect(start, "the structured-questions section exists").toBeGreaterThan(-1);
    const section = body.slice(start, end === -1 ? body.length : end);

    expect(section).toContain("The `prompt`, `header`, and `options[].description` fields");
    expect(section).toContain("plus any free-text follow-up");
    expect(section).toContain("render them in the\nresolved conversation language");
    expect(section).toContain("An `options[].label` literal that this\nprotocol spells verbatim");
    for (const label of [
      "`Approve`",
      "`Request Changes`",
      "`Accept as-is`",
      "`X. Other (please specify)`",
    ]) {
      expect(section, `structured-question contract preserves ${label}`).toContain(label);
    }
    expect(section).toContain("is a preserved token and\nstays English");
  });

  // === (c) DELEGATED EXECUTION =============================================
  test("c: a delegated dispatch carries the section once, before org.md", () => {
    const proj = projectWithWork("aidlc-t266-");
    const prompt = dispatched(proj, "Execute the current stage and write its artifacts.");
    // A subagent cannot see the conversation; the bundle is how it learns the
    // language rules at all.
    expect(prompt.split(AGENT_RULES_HEADING).length - 1, "the section reaches the delegated brief once").toBe(1);
    const rules = prompt.indexOf(`### ${agentRulesLabel(".claude")}\n${agentRulesText()}`);
    const org = prompt.indexOf("### aidlc/spaces/default/memory/org.md\n");
    expect(rules, "the section arrives under its label").toBeGreaterThan(-1);
    expect(org, "org.md arrives too").toBeGreaterThan(rules);
  });

  // (c) proves the hook rewrite path, but only through the CLAUDE copy of the
  // hook. Claude, Codex, and opencode all use that path; Kiro CLI has no
  // input-rewrite channel, and Kiro IDE does not register this hook because
  // tool-argument delivery is not uniform across supported generations, so both
  // rely on PRELOAD instead. Two ways this could silently regress while (c)
  // stays green: a harness ships a stale or diverged hook, or a Kiro manifest
  // stops projecting the memory glob. Check the delivered artifact itself in
  // both cases rather than its mere presence.
  test("c2: every harness ships a surface that delivers active memory to delegated agents", () => {
    // The glob Kiro agent configs must preload: the engine's copy of the active
    // space's memory (aidlc-includes.ts ACTIVE_MEMORY_DIR). Exact string, not a
    // substring: `r.includes("memory")` would accept `file://docs/memory-notes.md`
    // and any other path that merely has the word in it.
    const MEMORY_GLOB = "file://aidlc/.aidlc-engine/active-memory/**/*.md";
    const authoredHook = readFileSync(
      join(REPO_ROOT, "core", "hooks", "aidlc-deliver-stage-rules.ts"),
      "utf-8",
    );

    for (const harness of HARNESS_MATRIX) {
      const hook = join(harness.engineRoot, "hooks", "aidlc-deliver-stage-rules.ts");
      expect(existsSync(hook), `${harness.name} ships the dispatch-rules hook`).toBe(true);
      // Byte parity with the authored hook is what carries (c)'s proof across
      // harnesses: the rewrite exercised there is literally this code.
      expect(
        readFileSync(hook, "utf-8"),
        `${harness.name}'s hook matches core/hooks/aidlc-deliver-stage-rules.ts, so (c) covers it`,
      ).toBe(authoredHook);

      if (!harness.capabilities.kiroAgentJson) continue;
      // Kiro's preload path: EVERY agent config must name the active-space
      // memory glob, or that agent starts a stage without the rule layer.
      const agentsDir = join(harness.engineRoot, "agents");
      const configs = readdirSync(agentsDir).filter((f) => f.endsWith(".json"));
      expect(configs.length, `${harness.name} ships agent configs`).toBeGreaterThan(0);
      for (const file of configs) {
        const raw: unknown = JSON.parse(readFileSync(join(agentsDir, file), "utf-8"));
        const resources = (raw as { resources?: unknown }).resources;
        const list = Array.isArray(resources) ? resources.filter((r): r is string => typeof r === "string") : [];
        expect(
          list,
          `${harness.name}/${file} preloads the active-space memory tree`,
        ).toContain(MEMORY_GLOB);
      }
      // A glob is only a promise. The copy it reads starts with the section the
      // engine writes there; the shipped org.md it copies also carries the
      // section, for a teammate whose older AI-DLC writes the copy as org.md is.
      const globbed = "aidlc/spaces/default/memory/org.md";
      const preloaded = join(harness.distRoot, globbed);
      expect(
        existsSync(preloaded),
        `${harness.name}'s memory glob is written from a real org.md (${globbed})`,
      ).toBe(true);
      expect(
        readFileSync(preloaded, "utf-8").includes(treeAgentRules(harness.engineRoot)),
        `${harness.name}'s preloaded org.md carries the section`,
      ).toBe(true);
    }
  });

  // (c2) covers the DELEGATE side. It does not cover the CONDUCTOR, and on Kiro
  // IDE it does not even cover the right file: the agent-v1 JSONs it inspects
  // are a Kiro CLI compatibility surface the IDE ignores, while the IDE's actual
  // binding surface is the always-included steering file. This test walks
  // `memoryInclude` instead (the per-harness seam aidlc-includes.ts re-points on
  // a space switch) and proves each one reaches the org.md that ships the rules
  // IN THAT HARNESS'S OWN SYNTAX. It matters for the conductor specifically
  // because the rules oblige it to put `Conversation language:` in every brief:
  // an obligation it never sees is an obligation it cannot honour.
  test("c3: every harness's conductor-facing memory include reaches the rules", () => {
    const MEMORY_DIR = "aidlc/spaces/default/memory";
    // The git-ignored copy of the active space's memory every include reads
    // (aidlc-includes.ts ACTIVE_MEMORY_DIR).
    const COPY_DIR = "aidlc/.aidlc-engine/active-memory";
    const seen = new Set<string>();

    for (const harness of HARNESS_MATRIX) {
      const include = harness.capabilities.memoryInclude;
      seen.add(include);
      const shippedOrgMd = join(harness.distRoot, MEMORY_DIR, "org.md");
      expect(
        existsSync(shippedOrgMd),
        `${harness.name} ships the workspace-shell org.md the include must reach`,
      ).toBe(true);

      // Each arm names the surface, then the exact reference it must carry.
      // Substring-on-"memory" is deliberately avoided: `docs/memory-notes.md`
      // would satisfy it while binding nothing.
      let surface: string;
      let required: string;
      switch (include) {
        case "claude-import":
          // Claude @-imports resolve relative to the importing file; from
          // .claude/rules/ the workspace root is ../../.
          surface = join(harness.engineRoot, "rules", "aidlc.md");
          required = `@../../${COPY_DIR}/org.md`;
          break;
        case "codex-engine":
          // Codex has no ambient include: the engine hands each step the rules
          // the compiled graph names, read from the active space.
          surface = join(harness.engineRoot, "tools", "data", "stage-graph.json");
          required = `"${MEMORY_DIR}/org.md"`;
          break;
        case "copilot-agents-md":
          surface = join(harness.distRoot, "AGENTS.md");
          required = `@${COPY_DIR}/org.md`;
          break;
        case "cursor-rule":
          surface = join(harness.engineRoot, "rules", "aidlc.mdc");
          required = `- ${COPY_DIR}/org.md`;
          break;
        case "antigravity-rule":
          surface = join(harness.engineRoot, "rules", "aidlc.md");
          required = `- ${COPY_DIR}/org.md`;
          break;
        case "kiro-steering":
          // The IDE's real surface: an always-included steering file that
          // carries the memory text itself (Kiro IDE does not expand
          // #[[file:...]] references in steering), AI-DLC's own rules first.
          surface = join(harness.engineRoot, "steering", "aidlc-active-memory.md");
          required = `<memory-file path="${MEMORY_DIR}/org.md">`;
          break;
        case "kiro-resources":
          // Kiro CLI: the conductor is itself an agent config, so its own
          // resources list is the include. Named explicitly, not any config.
          surface = join(harness.engineRoot, "agents", "aidlc.json");
          required = `file://${COPY_DIR}/**/*.md`;
          break;
        case "opencode-instructions":
          surface = join(harness.distRoot, "opencode.json");
          required = `${COPY_DIR}/**/*.md`;
          break;
        default:
          throw new Error(
            `${harness.name} declares memoryInclude "${include}" with no assertion here: ` +
              "add an arm so a new harness cannot ship an unproven conductor include",
          );
      }

      expect(existsSync(surface), `${harness.name} ships its ${include} surface`).toBe(true);
      const body = readFileSync(surface, "utf-8");
      expect(
        body.includes(required),
        `${harness.name}'s ${include} surface must carry ${required}`,
      ).toBe(true);

      // An always-included file is only always-included if it says so.
      if (include === "kiro-steering") {
        expect(
          /^---\n(?:.*\n)*?inclusion:\s*always\n(?:.*\n)*?---/.test(body),
          `${harness.name}'s steering file declares inclusion: always`,
        ).toBe(true);
        expect(
          body.includes(`<memory-file path="${agentRulesLabel(".kiro")}">\n${treeAgentRules(harness.engineRoot)}</memory-file>`),
          `${harness.name}'s steering file carries the section in its own block`,
        ).toBe(true);
        expect(body.split(AGENT_RULES_HEADING).length - 1, `${harness.name}'s steering file carries the section once`).toBe(1);
      }
      if (include === "cursor-rule") {
        expect(
          /^---\n(?:.*\n)*?alwaysApply:\s*true\n(?:.*\n)*?---/.test(body),
          `${harness.name}'s standing rule declares alwaysApply: true`,
        ).toBe(true);
      }
      if (include === "antigravity-rule") {
        expect(
          /^---\n(?:.*\n)*?trigger:\s*always_on\n(?:.*\n)*?---/.test(body),
          `${harness.name}'s standing rule declares trigger: always_on`,
        ).toBe(true);
      }

      // The reference is a promise; the file it points at carries the rules
      // for a teammate on an older AI-DLC, and the engine's copy starts with them.
      expect(
        readFileSync(shippedOrgMd, "utf-8").includes(treeAgentRules(harness.engineRoot)),
        `${harness.name}'s ${include} target org.md carries the section`,
      ).toBe(true);
    }

    // Every declared include kind was exercised, so the switch above cannot
    // quietly stop covering a harness that changes its seam.
    expect(seen.size, "every memoryInclude kind in the matrix was asserted").toBe(
      new Set(HARNESS_MATRIX.map((h) => h.capabilities.memoryInclude)).size,
    );
  });

  // === (d) STABILITY AND TOKENS ============================================
  test("d: a reply with no language in it never changes the language, and only the person switches it", () => {
    const rule = bullet(CONDUCTOR);
    for (const shape of NO_SIGNAL_TURNS) {
      expect(rule.includes(shape), `the conductor's rule names the no-signal reply "${shape}"`).toBe(true);
    }
    expect(rule).toContain("never changes it.");
    expect(rule).toContain(
      "Only the person asking to switch changes it, at once, for everything written after and every later brief.",
    );
  });

  // The guarantee's scope is the session: a resumed session starts with no
  // language signal in its context, so the conductor works the language out
  // again, in a total order that never ends in English, before any work goes
  // out, and that is not a switch.
  test("d: a new session works the language out again before any work, in a set order, and asks rather than using English", () => {
    const rule = bullet(CONDUCTOR);
    const lead = "At the first turn of a new session, before you hand out any work, work it out again from, in order:";
    expect(rule).toContain(lead);
    let at = rule.indexOf(lead);
    for (const step of [
      "the saved rule in project.md",
      "the language of the documents this work already produced",
      "the person's first description of the work",
      "if none tells, ask the person instead of using English",
    ]) {
      const next = rule.indexOf(step, at);
      expect(next, `the fresh-session order names, in its place: ${step}`).toBeGreaterThan(at);
      at = next;
    }
    expect(rule).toContain("Working it out again is not a switch: do not announce or save it.");
    for (const { label, text } of [{ label: "the section", text: agentRulesText() }, ...orgTexts()]) {
      expect(text.includes("holds for the whole workflow"), `${label} must not promise continuity across a session boundary`).toBe(false);
    }
  });

  // Cross-file precedence: a team.md rule always reaches a delegate before a
  // project.md one in the bundle, so position cannot settle which wins. Saving
  // is project-only, and project outranks team by rule, not by position.
  test("d: a switch is saved to project.md only, and project.md outranks team.md for a delegated agent", () => {
    expect(bullet(SAVING)).toContain("as one rule under `## Corrections` in project.md, never in team.md");
    const delegated = bullet(DELEGATED);
    expect(delegated).toContain(PROJECT_OVER_TEAM);
  });

  // Sources that read files can all come up empty: a greenfield run of a stage
  // whose `consumes` are all brownfield-only reaches its delegated lead with no
  // upstream document. The brief line and the person's first description are
  // the sources that always exist.
  test("d: a delegated agent always has a source for the language", () => {
    expect(bullet(CONDUCTOR)).toContain(
      "put the line `Conversation language: <language>` in every brief you hand a delegated lead, support or reviewer",
    );
    const delegated = bullet(DELEGATED);
    for (const source of [BRIEF_RULE, "the person's first description of the work (`<record>/project-description.json`)", "then the documents you were handed"]) {
      expect(delegated.includes(source), `a delegated agent's order names: ${source}`).toBe(true);
    }
  });

  test("d: the fixed-word rule keeps its general sentence and names the words AI-DLC's tools read", () => {
    const rule = bullet(FIXED_WORDS);
    expect(rule).toContain(
      "every literal a stage file or the stage protocol spells in backticks and tells you to write exactly, and translate only the prose around it",
    );
    expect(rule).toContain("of a question's option labels, only those the protocol spells so stay English");
    expect(rule).toContain("You may gloss such a literal when you show it to the person; what you write into a document is the literal itself.");
    for (const token of REQUIRED_TOKENS) {
      expect(rule.includes(token), `the fixed-word rule names ${token}`).toBe(true);
    }
  });

  test("d: the English exception never widens back to whole files", () => {
    for (const { label, text } of [{ label: "the section", text: agentRulesText() }, ...orgTexts()]) {
      for (const blanket of FORBIDDEN_BLANKETS) {
        expect(text.includes(blanket), `${label} must not reintroduce the whole-file English exception "${blanket}"`).toBe(false);
      }
    }
  });

  // The rules are prose read by a model, so a contradiction on disk is not an
  // additive rule; it is an instruction nobody can follow. Pin the closed shape
  // of the section, and keep org.md's own text free of a language rule.
  test("d: nothing countermands the rules (negative space)", () => {
    const text = agentRulesText();
    expect(text.split("\n").filter((line) => line.startsWith("### "))).toEqual(["### Conversation language", "### Commits"]);
    expect(languageBullets()).toHaveLength(5);
    for (const lead of [CONDUCTOR, SAVING, DELEGATED, WHAT_TO_WRITE, FIXED_WORDS]) bullet(lead);
    for (const pattern of CONTRADICTIONS) {
      expect(pattern.test(text), `the section countermands itself (${pattern})`).toBe(false);
    }
    for (const { label, text: org } of orgTexts()) {
      const entries = sectionEntries(org, "Mandated");
      expect(entries.filter((entry) => LANGUAGE_RULE_LABEL.test(entry)), `${label} holds no language rule of its own`).toEqual([]);
      for (const entry of entries) {
        for (const pattern of CONTRADICTIONS) {
          expect(pattern.test(entry), `${label}: a ## Mandated entry countermands the rules (${pattern})`).toBe(false);
        }
      }
    }
  });

  // === (e) PRECEDENCE =======================================================
  // The brief is authoritative for delegated work because the conductor writes
  // it from the live conversation on every dispatch, so it can never be staler
  // than a file on disk; a saved rule is the fallback for a brief that states no
  // language.
  test("e: the brief outranks a saved rule in what a delegated agent reads", () => {
    const delegated = bullet(DELEGATED);
    const brief = delegated.indexOf(BRIEF_RULE);
    const saved = delegated.indexOf("With no such line, use a language rule in project.md");
    expect(brief, "the brief line comes first").toBeGreaterThan(-1);
    expect(saved, "a saved rule is the fallback").toBeGreaterThan(brief);
  });

  test("e: two saved language rules plus an explicit switch still resolve", () => {
    // An existing saved language, then an explicit switch, then a delegated
    // stage. The rules are prose, so what is verifiable here is the DELIVERY
    // contract: the delegate receives both rules on disk, the brief line, and
    // the rule that decides between them, in one prompt, in the order the
    // tie-break needs. Whether the model then writes English is out of reach of
    // a deterministic test.
    const proj = projectWithWork("aidlc-t266-switch-");

    // Both rules as the learnings step leaves them: it appends, so a switch
    // saved after an earlier language rule does not replace it.
    const projectMd = join(proj, "aidlc", "spaces", "default", "memory", "project.md");
    expect(existsSync(projectMd), "the active space ships project.md").toBe(true);
    const superseded = "Conversation language: Japanese.";
    const current = "Conversation language: English.";
    const body = readFileSync(projectMd, "utf-8");
    expect(body.includes("## Corrections"), "project.md ships ## Corrections").toBe(true);
    writeFileSync(projectMd, body.replace("## Corrections", `## Corrections\n\n- ${superseded}\n- ${current}`), "utf-8");

    // The person has since asked for English, so the conductor states English.
    const briefLine = "Conversation language: English";
    const prompt = dispatched(proj, `${briefLine}\n\nExecute the current stage and write its artifacts.`);
    expect(prompt.includes(briefLine), "the brief line survives").toBe(true);
    expect(prompt.includes(superseded), "the superseded saved rule is delivered too (it is still on disk)").toBe(true);
    expect(prompt.includes(current), "the current saved rule is delivered").toBe(true);
    expect(prompt.includes(BRIEF_RULE), "the delegate also receives the rule that resolves the conflict").toBe(true);

    // The tie-break ("the last one under `## Corrections`") is only decidable if
    // the bundle keeps the on-disk order of that section.
    const supersededAt = prompt.indexOf(superseded);
    const currentAt = prompt.indexOf(current);
    expect(supersededAt, "the superseded rule is located in the bundle").toBeGreaterThan(-1);
    expect(currentAt, "the current rule is located in the bundle").toBeGreaterThan(-1);
    expect(supersededAt < currentAt, "the bundle keeps `## Corrections` order, so the last one is decidable").toBe(true);

    // The precedence must not be positional: with the brief line at the END of
    // the prompt the same things still arrive.
    const trailingPrompt = dispatched(proj, `Execute the current stage and write its artifacts.\n\n${briefLine}`);
    for (const required of [briefLine, superseded, current, BRIEF_RULE]) {
      expect(trailingPrompt.includes(required), `brief position does not change delivery: ${JSON.stringify(required)}`).toBe(true);
    }
    expect(
      trailingPrompt.indexOf(superseded) < trailingPrompt.indexOf(current),
      "`## Corrections` order survives wherever the brief line sits",
    ).toBe(true);
  });

  // The split case: two rules in two files, no brief line (the only case a saved
  // rule decides at all). The bundle delivers team before project, so a
  // positional reading picks the wrong language, and the delegate needs the
  // stated precedence in the same prompt.
  test("e3: a team-level language rule never outranks the project-level one it precedes", () => {
    const proj = projectWithWork("aidlc-t266-split-");
    const memory = join(proj, "aidlc", "spaces", "default", "memory");
    const teamMd = join(memory, "team.md");
    const projectMd = join(memory, "project.md");
    expect(existsSync(teamMd), "the active space ships team.md").toBe(true);
    expect(existsSync(projectMd), "the active space ships project.md").toBe(true);

    const teamDefault = "Conversation language: Japanese.";
    const projectCurrent = "Conversation language: English.";
    for (const [path, entry] of [
      [teamMd, teamDefault],
      [projectMd, projectCurrent],
    ] as const) {
      const body = readFileSync(path, "utf-8");
      expect(body.includes("## Corrections"), `${path} ships ## Corrections`).toBe(true);
      writeFileSync(path, body.replace("## Corrections", `## Corrections\n\n- ${entry}`), "utf-8");
    }

    const prompt = dispatched(proj, "Execute the current stage and write its artifacts.");
    expect(prompt.includes(teamDefault), "the team-level default is delivered").toBe(true);
    expect(prompt.includes(projectCurrent), "the project-level rule is delivered").toBe(true);
    const teamAt = prompt.indexOf(teamDefault);
    const projectAt = prompt.indexOf(projectCurrent);
    expect(teamAt < projectAt, "the bundle puts team before project, so position is not recency").toBe(true);
    for (const clause of [PROJECT_OVER_TEAM, "never in team.md"]) {
      expect(prompt.includes(clause), `the delegate receives the cross-file precedence: ${JSON.stringify(clause)}`).toBe(true);
    }
  });

  // The (e) pair proves delivery. What is checkable of the conductor's own part
  // is that the obligation exists, names the conductor, and holds on every brief
  // after a switch; delivery of it to the conductor's context is (c3).
  test("e2: the explicit-switch obligation binds the conductor, not just delegates", () => {
    const rule = bullet(CONDUCTOR);
    expect(rule.startsWith("Conductor:"), "the rule addresses the conductor by name").toBe(true);
    expect(rule).toContain("in every brief you hand a delegated lead, support or reviewer");
    expect(rule).toContain("at once, for everything written after and every later brief");
  });

  // === (f) WRITE PATH ======================================================
  // A live run once hand-edited project.md to save a switch after the person
  // answered "Nothing to add", which skipped the learnings step (its audit
  // event, its duplicate key, its conflict check) and overrode the person's
  // answer. The learnings step is the only way a switch is saved, a direct edit
  // is never one, and an unsaved switch still holds for the session.
  test("f: only the learnings step saves a switch; a direct memory edit is never one", () => {
    const rule = bullet(SAVING);
    expect(rule).toContain("Save a switch only when the learnings step offers it");
    expect(rule).toContain("never edit a memory file yourself to record it");
    expect(rule).toContain("When it is not saved, keep using the new language for the rest of the session.");
    for (const { label, text } of [{ label: "the section", text: agentRulesText() }, ...orgTexts()]) {
      for (const phrase of ["record the switch as a single-line rule under", "ONLY sanctioned write path into"]) {
        expect(text.includes(phrase), `${label} must not contain "${phrase}"`).toBe(false);
      }
    }
  });

  // Negative space for the write path: an unscoped claim over the memory files
  // would countermand the writers a stage runs by contract (practices-discovery
  // runs `aidlc-state.ts practices-promote`, which writes team.md and
  // project.md). So every sentence that names a memory file beside a write verb
  // has to be about a language switch.
  test("f2: no sentence of the section claims the memory files for itself", () => {
    const MEMORY_REFS = ["aidlc/spaces/<active-space>/memory/", "memory tree", "memory file", "memory directory"];
    const WRITE_VERB = /\b(write|writes|writing|wrote|edit|edits|editing)\b/i;
    const LANGUAGE_SCOPE = /\bswitch\b/i;
    // Sentence-bounded, with the full stops inside inline code (`project.md`)
    // masked so they cannot end a sentence.
    const DOT = String.fromCharCode(0xe000);
    const sentencesOf = (entry: string): string[] =>
      entry
        .replace(/`[^`]*`/g, (code) => code.replaceAll(".", DOT))
        .split(/\.\s+/)
        .map((sentence) => sentence.replaceAll(DOT, ".").trim())
        .filter((sentence) => sentence.length > 0);

    let scanned = 0;
    for (const entry of languageBullets()) {
      for (const sentence of sentencesOf(entry)) {
        if (!MEMORY_REFS.some((ref) => sentence.includes(ref))) continue;
        if (!WRITE_VERB.test(sentence)) continue;
        scanned += 1;
        expect(LANGUAGE_SCOPE.test(sentence), `an unscoped write claim over the memory files: "${sentence}"`).toBe(true);
      }
    }
    // The scoped claim in the saving rule must be one of the sites seen, so a
    // reword that drops it cannot make this test vacuous.
    expect(scanned, "at least the saving rule's claim was scanned").toBeGreaterThan(0);
  });
});
