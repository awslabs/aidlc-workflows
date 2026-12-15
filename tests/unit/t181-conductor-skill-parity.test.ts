// covers: conductor-skill:per-harness-freshness
//
// t181 — PER-HARNESS CONDUCTOR-SKILL FRESHNESS GATE. Mechanism: none
// (readFileSync over harness/*/skills/aidlc/SKILL.md, zero spawn, zero LLM, zero
// tokens). Technique: deterministic closed predicate over the shared,
// manifest-discovered harness matrix, so a new harness cannot escape the gate.
//
// WHY THIS EXISTS (the P11 "RESOLVE (2)" obligation): the workspace refactor
// (per-intent layout, --init retirement, intent/space verbs, multi-repo --repo,
// the "offer a second intent" conductor prose) updated every authored conductor
// SKILL — EXCEPT harness/kiro-ide/skills/aidlc/SKILL.md, which was a stale fork
// byte-identical to kiro CLI's SKILL at origin/main and never re-synced across the
// 43-commit stack. It shipped GREEN because NO test reads a per-harness conductor
// SKILL: package determinism cannot detect a self-consistent but stale authored
// SKILL. This gate closes that hole in BOTH directions:
//   (a) NEGATIVE — the retired `/aidlc --init` command (a bare `--init` flag
//       token; `git init`/`npm init` are NOT the aidlc command, same predicate as
//       t174) must be ABSENT from every shipped conductor SKILL.
//   (b) POSITIVE — the workspace-anchor vocabulary (`intent-create`, `--repo`,
//       "offer a second intent", "intent and space verbs") must be PRESENT in
//       every shipped conductor SKILL. Catches a future fork that drops `--init`
//       yet still lacks the new verbs.
//
// Every manifest-discovered authored SKILL carries the full vocabulary and none
// carries a bare `--init`, so the POSITIVE set needs no per-harness carve-out.
// The gate asserts the shipped AUTHORED surface
// (harness/<h>/skills/aidlc/SKILL.md), the FIRST surface that defines a
// harness's orchestrator vocabulary; dist is regenerated from that source, so
// gating the authored source covers every tree.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { cleanupTestProject, createTestProject, REPO_ROOT, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { conductorSkillPaths, readConductorSurface } from "../harness/conductor-skill.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";

/** Authored conductor SKILLs for every manifest-discovered distribution. */
function harnessSkills(): string[] {
  return HARNESS_MATRIX
    .map((harness) => `harness/${harness.name}/skills/aidlc/SKILL.md`)
    .sort();
}

/** Authored question-rendering annexes for every shipped distribution. */
function harnessQuestionAnnexes(): string[] {
  return HARNESS_MATRIX
    .map(
      (harness) =>
        `harness/${harness.name}/skills/aidlc/question-rendering.md`,
    )
    .sort();
}


// A bare `--init` flag token: `--init` not preceded by another flag char — the
// retired aidlc command. NOT `git init`/`npm init` (no leading hyphen). Same
// predicate as t174's `--init` scan.
const BARE_INIT = /(^|[^-\w])--init\b/;

// The workspace-anchor conductor vocabulary every shipped SKILL must define.
const REQUIRED_TOKENS = [
  "intent-create", // the creation verb a print names before `next` (replaced `init`)
  "offer a second intent", // P4-completion new-work conductor prose
  "intent and space verbs", // frontmatter utilities tail
];

// The narration layer: the engine authors a spoken line on the directive and
// every harness relays it. The failure this pins is asymmetric and silent - the
// field is emitted harness-independently (aidlc-orchestrate.ts), so a SKILL that
// lacks the relay rule drops it on the floor and the harness keeps narrating its
// own internals with nothing red. That is exactly how it shipped Claude-only
// before this pin existed.
const NARRATION_TOKENS = [
  "narration", // the field name the relay rule is written around
  "**Quiet in between.**", // the resting-state rule between tool calls
  "**SAY:**", // the marker whose quoted text is the only speakable prose
  "the very first turn", // the one moment no carrier reaches
];

const LEARNINGS_QUESTION_TOKENS = [
  "take the **section 13 learnings step**",
  "otherwise it asks nothing and you go straight to step 4",
  "--correction '<their change>'",
  "`--correction-file`",
  "`Yes, for this project` / `Yes, for the team` / `No`",
  "--question-kind learnings-note",
  "Never infer their answer.",
];

// The in-session configuration steps ride the engine's own --config print
// (aidlc-orchestrate.ts), so every harness gets them from one place.
const CONFIG_PRINT_TOKENS = [
  "--show --json",
  "<explicit value flags> --yes",
  "Never invent values",
  "advance, resume, or run any workflow stage",
];

const APPROVAL_REPORT_TOKEN = '--result approved --user-input "Approve"';

// The stage step's row says what the agent does, never which field to branch on:
// the step itself carries the files to read, the brief's lines and the branch
// instructions (t-steps-carry-their-words), and the row points at them.
const ENSEMBLE_TOKENS = [
  "Say the step's line for the person first, in the same message as your first reads",
  "do what the step's reading instruction says: one file at a time, waiting for every result",
  "nothing is loaded until you have read it",
  "an isolated run, or the ordinary step with its gate (a settled swarm and a wave follow the module the step names)",
  'deliver the stage\'s rules per `stage-protocol.md` § "For subagent stages" step 2',
  "paste the step's brief lines into every agent brief",
  "--result skipped --reason '<specific reason>'",
];

const COMPOSER_ROUTE_TOKENS = [
  "**Composition-moment authority.**",
  "apply ONLY to front/report composition",
  "mode: in-flight",
  "`nearest_stock` is advisory",
  "`changes.skip` / `changes.add` arrays",
  "no stock grid or scope-registry write is allowed",
];

const KIRO_TASK_LIST_TOKEN =
  '{command:"create", task_list_description:"...", tasks:[{task_description:"..."}]}';

const KIRO_SUBAGENT_TOKEN =
  '{mode:"blocking", task:"...", stages:[{name:"...", role:"aidlc-...", prompt_template:"..."}]}';

const KIRO_DIARY_TOKENS = [
  "**Kiro diary write discipline.**",
  "output-only targets, never context",
  "NEVER call a read tool or shell read/existence command on them at any point",
  "replace only the exact canonical heading line",
  "This preserves all existing entries without reading them",
  "Do not use a shell append that creates a duplicate heading",
  "do not read back to verify an update",
  "Do not probe, bootstrap, or initialize it",
  "`directive.memory_path` stays engine-created and output-only on this path",
  "`directive.memory_path` is engine-created and output-only",
  "include the Kiro diary write discipline verbatim",
  "Every `entry.unit_memory_path` is engine-created and output-only",
];

const RETIRED_KIRO_DIARY_TOKENS = [
  "initializing the diary",
  "initialize the diary at `directive.memory_path`",
  "First checking the diary exists",
];

const SUMMARY_STOP_SKILL_TOKENS = [
  "before running the stage body or writing its outputs",
  "checkpoint-specific `aidlc-log.ts decision` / `answer` pair with `--single`",
  "only after that separate human turn and receipt",
  '`--unit "<directive.unit>"`',
  "`--single`",
  '**"What should change?"**',
];

const SUMMARY_STOP_ANNEX_TOKENS = [
  "## Mandatory consolidated-summary checkpoint",
  "both options without A/B file-letter prefixes",
  "and a blank",
  "END THE TURN",
  "`[Answer]: Looks correct`",
  "`[Answer]: A. Looks correct`, `[Answer]: 1. Looks correct`",
  "a self-selected answer",
  "receipt command succeeds",
  "checkpoint-specific `aidlc-log.ts decision`",
  "checkpoint-specific `aidlc-log.ts answer`",
  '**"What should change?"**',
];

function stageTableRows(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.indexOf("## Stage Graph");
  if (start < 0) return [];
  // tables.md ends with the stage graph; a rule after it ends it otherwise.
  const end = lines.findIndex((line, index) => index > start && line === "---");
  return lines
    .slice(start, end < 0 ? lines.length : end)
    .filter((line) => line.startsWith("|"))
    .slice(2);
}

// An approved code plan is the plan. A resumed build once rewrote it before
// building (and dropped an approved step), because the stage file's work order
// always started at writing the plan. Every conductor SKILL, the stage file and
// its reference say an approved plan is built as it is.
describe("an approved code plan is built as it is", () => {
  const flat = (rel: string) => readConductorSurface(rel).replace(/\s+/g, " ");

  test("every conductor SKILL builds an approved plan as it is", () => {
    // The step says whether to plan, revise, repair or build (plan_note); the skill keeps only the one rule.
    const keep = "do what it says, and never rewrite an approved plan unless the person asks.";
    const missing = harnessSkills().filter((rel) => !flat(rel).includes(keep));
    expect(missing).toEqual([]);
    // The old sentence said only "builds (Step 4)", with nothing on the plan.
    expect(harnessSkills().filter((rel) => flat(rel).includes("`approved` builds (Step 4);"))).toEqual([]);
  });

  test("the stage file and its reference skip the plan steps once the plan is approved", () => {
    const stage = flat("core/aidlc-common/stages/construction/code-generation.md");
    const reference = flat("docs/reference/04-stages/construction.md");
    for (const [rel, body] of [["code-generation.md", stage], ["construction.md", reference]] as const) {
      expect(body, rel).toContain(
        "When the directive already carries `plan_approval.status: \"approved\"` (a resumed or continued build), " +
          "the plan and test instructions on disk are the approved ones: skip Steps 2 and 3 and build them as they are. " +
          "Never rewrite an approved plan or its test instructions; change them only when the person asks",
      );
      expect(body, rel).toContain(
        "The developer's one change there is ticking each step's box in the plan as it finishes that step",
      );
    }
    expect(stage).toContain(
      "When the directive already carries `plan_approval.status: \"approved\"`, this plan is written and approved: " +
        "do not rewrite it or the test instructions; go to Step 4.",
    );
  });

  // The questions file invites the person to answer on its `[Answer]:` line and
  // say done. A tool reads that line on an exact "done"; every other way they
  // say it is the conductor's to read, so the stage rule has to tell it to look
  // there whatever words they use. No unit test can drive the conductor's
  // reading, so the sentence itself is pinned (and a live run exercises it).
  test("the stage file sends the conductor to the questions file in the person's own words", () => {
    expect(flat("core/aidlc-common/stages/construction/code-generation.md")).toContain(
      "When the person says they answered in the file, in whatever words they use " +
        "(\"done\", \"I put my answer in the file\", \"my answer is in the questions file\"), " +
        "their answer is on the `[Answer]:` line of `questions_path`: read it and record the choice they made, " +
        "exactly as you would a reply typed in chat; never ask them to type it again in chat.",
    );
  });
});

describe("t181 per-harness conductor-SKILL freshness gate (P11 RESOLVE-2)", () => {
  const skills = harnessSkills();
  const CLAUDE_SKILL = "harness/claude/skills/aidlc/SKILL.md";
  const CODEX_SKILL = "harness/codex/skills/aidlc/SKILL.md";
  const DEVIN_SKILL = "harness/devin/skills/aidlc/SKILL.md";
  const KIRO_IDE_SKILL = "harness/kiro-ide/skills/aidlc/SKILL.md";
  const KIRO_SKILL = "harness/kiro/skills/aidlc/SKILL.md";
  // The skills whose first command is `next --entry`: their prompt hook keeps the typed line for the engine to read.
  const ENTRY_SKILLS = [CLAUDE_SKILL, CODEX_SKILL, DEVIN_SKILL, KIRO_IDE_SKILL, KIRO_SKILL];
  // Kiro CLI on V2 hands its prompt hook the skill body with `$ARGUMENTS` replaced, never the typed line, so that
  // skill writes it once, on a line of its own that no command carries.
  const KIRO_TYPED_LINE = "What they typed after `/aidlc`, which AI-DLC keeps on record and which goes on no command: " +
    "<aidlc-typed>$ARGUMENTS</aidlc-typed>";
  const FIRST_COMMAND_CARRIES_NONE = "The first `next --entry` carries none of the person's words, which AI-DLC reads " +
    "from its own record.";

  test("the matrix-derived harness-SKILL set covers every shipped tree", () => {
    expect(skills.length).toBe(HARNESS_MATRIX.length);
    for (const rel of skills) expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(true);
  });

  test("no shipped conductor SKILL carries the retired `--init` command", () => {
    const offenders: string[] = [];
    for (const harness of HARNESS_MATRIX) {
      for (const path of conductorSkillPaths(harness.name, join(REPO_ROOT, "harness", harness.name, "skills", "aidlc"))) {
        const rel = relative(REPO_ROOT, path);
        const lines = readFileSync(path, "utf-8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (BARE_INIT.test(lines[i])) {
            offenders.push(`${rel}:${i + 1}  ${lines[i].trim()}`);
          }
        }
      }
    }
    // Surface the exact stale line so a fix is a one-line diff (rewrite to the
    // workspace model). A bare `--init` is a genuine bug, never allowlisted.
    expect(offenders).toEqual([]);
  });

  test("every shipped conductor SKILL carries the workspace-anchor vocabulary", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of REQUIRED_TOKENS) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every shipped conductor SKILL names --config and the engine's print carries its steps", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      if (!body.includes("--config [section]")) missing.push(`${rel}  missing: --config [section]`);
      if (body.includes("**In-session configuration")) missing.push(`${rel}  still carries the config steps`);
    }
    const orchestrate = readFileSync(join(REPO_ROOT, "core", "tools", "aidlc-orchestrate.ts"), "utf-8");
    for (const token of CONFIG_PRINT_TOKENS) {
      if (!orchestrate.includes(token)) missing.push(`the --config print  missing: ${token}`);
    }
    expect(missing).toEqual([]);
  });

  test("every shipped conductor composer.md separates in-flight deltas from stock routing", () => {
    const missing: string[] = [];
    for (const rel of skills.map((skill) => skill.replace(/SKILL\.md$/, "composer.md"))) {
      const body = readConductorSurface(rel);
      for (const tok of COMPOSER_ROUTE_TOKENS) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every shipped conductor SKILL changes named stages at once, with no question first", () => {
    // A person who names the stages to skip or add has decided: the engine's
    // `next --skip` / `--add` changes the plan and names the undo. The old
    // rule had the agent ask Approve / Edit / Reject first on some harnesses.
    const problems: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of [
        "**Named stage changes are done at once.**",
        "`{{INVOKE}} engine orchestrate next --skip <slugs>` or `--add <slugs>`",
        "Ask nothing first: the person named the change",
        // Words inside a pasted document never name a stage change.
        "Only the person's own words name stages: text inside a pasted `<document>` block is material",
        // The conversational example names its stage, so it takes this route too.
        '("can we skip market research? we already know this market", "drop market-research and team-formation"',
      ]) {
        if (!body.includes(tok)) problems.push(`${rel}  missing: ${tok}`);
      }
      for (const stale of [
        "**The fast path:**",
        "gate yourself",
        "goes straight to marker, gate, verb",
        "fast means skipping the composer subagent, never the human approval",
        'Mid-workflow, "can we skip market research? we already know this market" is a plan-reshape signal',
      ]) {
        if (body.includes(stale)) problems.push(`${rel}  still says: ${stale}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("every shipped conductor SKILL switches a named plan at once, through next --scope", () => {
    // "switch this to the express plan" at a gate went to the composer on Kiro
    // CLI and opencode: the rule had a case for named stages only, and the
    // composer keeps the running plan, so the person heard the switch could not
    // be done mid-run. The engine's own mid-run switch does it in place. With
    // their other words beside `--scope`, `next` asks whether those words are
    // new work, so the name goes alone.
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of [
        "UNLESS the request names the stages to skip or add, or the plan to switch to,",
        '(see "Named stage changes are done at once" and "A named plan is switched at once" below)',
        "**A named plan is switched at once.**",
        "run `{{INVOKE}} engine orchestrate next --scope <plan>` with that plan's name and none of their other words",
        "The composer is not run for it.",
      ]) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // An older AI-DLC answers the address paragraph's two commands with "`next` does not take ..." and tells the agent
  // the flag may be its own, to run again with the person's words. No tool of a newer release runs on that computer:
  // the skill committed in the clone is the one text of it the chat reads, so the skill says what that answer means
  // and offers the update. One sentence, the same in every skill, ending the address paragraph.
  const OLDER_ENGINE = "If `next` answers that it does not take `--lead-address` or `--units`, AI-DLC on this computer " +
    "is older than this project needs: do not run `next` again with their words, **SAY:** \"AI-DLC on this computer " +
    "is older than this project needs. Want me to update AI-DLC now and carry on?\" once and end the turn; their yes is the " +
    "ask: run `aidlc update`, then step 1 again as this paragraph says for what they asked, and follow what it " +
    "returns; any other answer leaves it as it is.";

  test("every shipped conductor SKILL sends an ask of which Units they can take, with no address, to next --units, in the same words", () => {
    // A teammate who asks, inside their own build, which Units they can take (as the board line in a Unit's build
    // tells them to) reaches the Units only by this sentence; without it a stage of the build reads their words as
    // part of that work or new work. One sentence in every skill, in the paragraph that holds the address route,
    // with only the sentence for an older AI-DLC after it.
    const route = "When they ask in their own words what they can take, or to take a Unit, and give no address, run step 1 as " +
      "`{{INVOKE}} engine orchestrate next --units`, with nothing else of their words.";
    const wrong: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const lines = body.split("\n").filter((line) => line.includes("next --units"));
      const times = body.split(route).length - 1;
      if (times !== 1 || lines.length !== 1) {
        wrong.push(`${rel}  carries the sentence ${times} times and next --units on ${lines.length} lines`);
      } else if (!lines[0].endsWith(`${route} ${OLDER_ENGINE}`) || !lines[0].includes("next --lead-address '<that address>'")) {
        wrong.push(`${rel}  the sentence does not end the address paragraph`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("every shipped conductor SKILL offers the update once when next does not take the address or the Units flag, in the same words", () => {
    const wrong: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const times = body.split(OLDER_ENGINE).length - 1;
      const line = body.split("\n").find((text) => text.includes("next --lead-address '<that address>'")) ?? "";
      if (times !== 1) wrong.push(`${rel}  carries the sentence ${times} times`);
      else if (!line.endsWith(OLDER_ENGINE)) wrong.push(`${rel}  the sentence does not end the address paragraph`);
    }
    expect(wrong).toEqual([]);
  });

  test("every shipped conductor SKILL sends --help through the loop's first step, not the command-line help", () => {
    // A live agent sometimes answered /aidlc --help with `aidlc --help`, the
    // terminal tool's help. The clause sits on step 1 itself, so a harness's
    // own steps before the loop (opencode's bare-invocation resume probe) still
    // come first.
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const step = body.split("\n").find((line) => line.trimStart().startsWith("1. directive = the JSON printed by running"));
      // The step 1 of Claude Code, Codex and Kiro IDE takes no argument at all: what they typed, `--help` included, the engine reads.
      const help = ENTRY_SKILLS.includes(rel)
        ? "whatever they typed: `{{INVOKE}} --help` is the command-line tool's own help"
        : "`--help` goes here too, like every other argument: `{{INVOKE}} --help` is the command-line tool's own help";
      if (!step?.includes(help)) missing.push(rel);
      if (body.includes("Every invocation starts here")) missing.push(`${rel}  still overrides the steps before the loop`);
    }
    expect(missing).toEqual([]);
  });

  // Kiro IDE's agent quoted "/aidlc classic: ..." whole as one argument, so the
  // person was asked which plan to use after naming it. Every SKILL that passes
  // the request on verbatim has the agent give a named plan its own argument.
  // On Claude Code, Codex and Kiro the first command carries none of their
  // words, so the engine reads the plan they named from their typed line.
  test("every shipped conductor SKILL gives a plan the person named its own argument", () => {
    const passOn = "Pass `$ARGUMENTS` through to the first `next` verbatim - the engine parses flags";
    const named = "The one thing you read first is whether the request opens with the name of a plan, as in " +
      "`/aidlc classic Build a notes app` or `/aidlc express: add a version flag`: give that name its own argument before the rest, " +
      "which you quote as usual (`next classic 'Build a notes app'`), so the person is not asked for the plan they already named; " +
      "when the opening word is part of what they want built (`/aidlc classic car rental website`), it stays in the request.";
    const missing = skills.flatMap((rel) => {
      const body = readConductorSurface(rel);
      if (ENTRY_SKILLS.includes(rel)) return body.includes(FIRST_COMMAND_CARRIES_NONE) ? [] : [`${rel}: no first-command rule`];
      if (!body.includes(passOn)) return [`${rel}: no pass-on rule`];
      return body.includes(named) ? [] : [rel];
    });
    expect(missing).toEqual([]);
  });

  // AI-DLC's first command no longer carries the person's words: the engine
  // reads their typed line from its own record. Only step 1 and the sentence
  // that says what it carries name the flag, which is never offered to the
  // person (the description and the argument hint list what they type).
  test("the Claude, Codex and Kiro skills' first command carries none of the person's words", () => {
    for (const rel of ENTRY_SKILLS) {
      const body = readFileSync(join(REPO_ROOT, rel), "utf-8");
      const lines = body.split("\n");
      const step = lines.find((line) => line.trimStart().startsWith("1. directive = the JSON printed by running"));
      // The Kiro CLI (V2) step keeps a comma before "bare": an older V2 hook reads the words of a step line that
      // closes "` bare (no shell capture" as the person's, and so would take `--entry` for them.
      const bare = rel === KIRO_SKILL ? "`, bare" : "` bare";
      expect(step, rel).toContain(`running \`{{INVOKE}} engine orchestrate next --entry${bare} (no shell capture, no pipe), whatever they typed:`);
      expect(body, rel).toContain(FIRST_COMMAND_CARRIES_NONE);
      // One command with no exception: no sentence sends anything of theirs after `next`.
      expect(body, rel).not.toContain("goes after `next`");
      expect(body, rel).not.toContain("in place of `--entry`");
      expect(lines.filter((line) => line.includes("$ARGUMENTS")), rel).toEqual(rel === KIRO_SKILL ? [KIRO_TYPED_LINE] : []);
      expect(body, rel).not.toContain("as separate arguments, never re-quoted into one string");
      expect(lines.filter((line) => line.includes("--entry")), rel).toEqual([step as string, lines.find((line) => line.includes(FIRST_COMMAND_CARRIES_NONE)) as string]);
    }
    for (const rel of skills.filter((r) => !ENTRY_SKILLS.includes(r))) {
      expect(readConductorSurface(rel), rel).not.toContain("--entry");
    }
  });

  // Claude Code shows the stop note to the person ("Stop hook feedback", or
  // "Stop hook error" before 2.1.163), so it
  // is one plain line with no command; what the agent does with it lives here.
  test("every shipped conductor SKILL says what to do when a stop note ends its turn", () => {
    const clause = "**When AI-DLC carries on by itself.** Under autonomous Construction, or in a run nobody attends, if you end your turn while this work " +
      "still needs you, AI-DLC stops it with one line: \"AI-DLC is carrying on with <stage>.\" (or \"AI-DLC is carrying on.\"); in any run, it stops it " +
      "with \"The last AI-DLC step stopped on a problem: ...\" when its last step hit one.";
    const forYou = "it is for you, not for the person (some tools show it to them too), so say nothing about it.";
    const waiting = "If you had just asked the person a question in your own words and are waiting for their answer, record it with " +
      "`{{INVOKE}} engine log decision --stage <stage> --decision '<the question>' --options '<the choices>'`";
    const missing = skills.flatMap((rel) => {
      const body = readConductorSurface(rel);
      return [
        ...(body.includes(clause) ? [] : [`${rel}: clause`]),
        ...(body.includes(forYou) ? [] : [`${rel}: for you`]),
        ...(body.includes("For a problem, follow the `error` row.") ? [] : [`${rel}: problem`]),
        ...(body.includes(waiting) ? [] : [`${rel}: waiting`]),
        ...(body.includes("adding `--unit \"<directive.unit>\"` in team-owned Unit work") ? [] : [`${rel}: unit`]),
        ...(body.includes("never mark a stage done or approved just to end the turn.") ? [] : [`${rel}: never`]),
        ...(body.includes("When your turn is stopped with a note") ? [`${rel}: second stop-note paragraph`] : []),
      ];
    });
    expect(missing).toEqual([]);
  });

  // The line comes only where the work carries on by itself or nobody attends,
  // so no tool has a person waiting to be told it: no skill has the agent say
  // it, and the question step ends the turn in silence on every tool.
  test("no skill has the agent say the stop note's line", () => {
    const problems: string[] = [];
    const silent = "and end your turn without asking it again or saying anything else.";
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      if (body.includes("first say the carrying-on line to them once")) problems.push(`${rel}: must not say the line`);
      if (!body.includes(silent)) problems.push(`${rel}: question step says nothing`);
    }
    expect(problems).toEqual([]);
  });

  test("every shipped conductor SKILL names its utilities as arguments to next, never commands of their own", () => {
    // A live Kiro IDE agent asked to show the settings ran `aidlc --config`, a
    // command that does not exist, because the utility list in the skill's
    // description read like the command-line tool's own commands. Every utility
    // goes to the loop's first `next`, as step 1 says.
    const lead =
      "Utilities, each an argument to `{{INVOKE}} engine orchestrate next` and never a command of its own: --status, --doctor, --config [section],";
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const frontmatter = body.slice(0, body.indexOf("\n---", 4)).replace(/\s+/g, " ");
      if (!frontmatter.includes(lead)) missing.push(`${rel}  utility list does not say where the utilities go`);
      if (/\{\{INVOKE\}\} --config\b/.test(body)) missing.push(`${rel}  names --config as a command of its own`);
    }
    expect(missing).toEqual([]);
  });

  test("every SKILL and the onboarding switch a check when the person asks, with no typing for them", () => {
    // A live Claude chat followed the onboarding's old "name the exact command
    // for them to type" over the SKILL's rule and refused a plain request.
    const problems: string[] = [];
    // "Re-approve when files change" is the policy, read one way on every
    // tool, and the setter's line reaches the person before anything else.
    const PHRASE_AND_LINE = [
      "\"Stop asking me to re-approve when files change\" is Guard Policy `relaxed`, not one check; when Guard " +
        "Policy is already `off`, say in one line that it is already off and change nothing.",
      "say the line the command prints, word for word, in your reply in that same turn, before any question, " +
        "picker or next step",
      // Arden, 2026-10-08: widening is offered as a plain question the agent
      // then acts on, never as words for the person to say. A live run had the
      // agent end with "If you want it off for the whole project instead, say
      // so and I'll set it there", which is the old "say X to get Y" shape.
      // The switch's own line carries that question, after the check is off,
      // and only where a wider place would change something (the tool decides:
      // t-switch-offers-wider-place); the agent asks it once and acts on a yes.
      "When the line ends with a question offering a wider place, that question is the only one: it is asked by " +
        "saying the line, or by one picker carrying the same question instead, never both, and when they say yes, set " +
        "it there yourself with the command from the table; a line that ends with no question asks nothing.",
      // The two work-only cases the question must skip, beside a check that has
      // a wider place.
      "Guard Policy is set for a piece of work only; with none open, say so in one line.",
      "| state transition | `guard.state-transition` | none |",
      "| review freeze | `guard.review-freeze` | `AIDLC_DISABLE_REVIEW_FREEZE_HOOK` |",
    ];
    // The wording this replaced, in any shipped prose.
    const WIDEN_SAY = "say in one sentence how to widen it";
    const prose = [
      ...skills,
      "core/templates/onboarding-harness.md",
      ...HARNESS_MATRIX.map((harness) => `harness/${harness.name}/onboarding.fills.ts`),
    ];
    // The onboarding every chat loads is the one place for the checks (#1330):
    // a plain chat turn has only it, and the skill no longer repeats it.
    for (const rel of skills) {
      if (readConductorSurface(rel).includes("**The person's checks, off or on when they ask.**")) {
        problems.push(`${rel}  repeats the onboarding's checks`);
      }
    }
    const onboarding = readFileSync(join(REPO_ROOT, "core/templates/onboarding-harness.md"), "utf-8");
    const table = (body: string) => {
      const start = body.indexOf("| Check | This piece of work: key | This project or machine: switch |");
      return start < 0 ? "" : body.slice(start, body.indexOf("\n\n", start));
    };
    for (const tok of [
      "never refuse, never ask them to type it",
      "Asking for the guards or the checks as a whole to be off (\"turn the guards off\") is Guard Policy `off`",
      ...PHRASE_AND_LINE,
      "Where it applies is what they say: this piece of work, this project, or this machine.",
      "`{{INVOKE}} config flags --bypass <switch> --local --yes --message <id>`",
      "`{{INVOKE}} engine config set <key> <on|off> --message <id>`",
    ]) {
      if (!onboarding.includes(tok)) problems.push(`core/templates/onboarding-harness.md  missing: ${tok}`);
    }
    for (const rel of prose) {
      if (readConductorSurface(rel).includes(WIDEN_SAY)) {
        problems.push(`${rel}  still carries: ${WIDEN_SAY}`);
      }
    }
    if (table(onboarding) === "") problems.push("core/templates/onboarding-harness.md  has no check table");
    for (const rel of skills) {
      if (table(readConductorSurface(rel)) !== "") problems.push(`${rel}  repeats the check table`);
    }
    for (const rel of prose) {
      const body = readConductorSurface(rel);
      for (const stale of [
        "never the agent's",
        "command for them to type",
        "never turn it off yourself",
        "never lower one yourself",
      ]) {
        if (body.includes(stale)) problems.push(`${rel}  still says: ${stale}`);
      }
    }
    // The docs describe the same route: a chat request is the person's too.
    for (const rel of [
      "docs/guide/12-cli-commands.md",
      "docs/guide/13-customization.md",
      "docs/guide/glossary.md",
      "docs/harness-engineering/05-rules-and-the-loop.md",
      "docs/reference/06-hooks-and-tools.md",
      "docs/reference/12-state-machine.md",
    ]) {
      const body = readConductorSurface(rel);
      for (const stale of [
        "have the person type the switch",
        "a person must type the exact policy switch",
        "The key is the person's typed switch.",
        "The CLI setters do not lower fences from chat",
        "CLI setters do not lower from chat on their own",
        "needs the person's typed switch, like a fence",
        "refuse any\nexplicit lowering from `you` unless it is a no-op",
      ]) {
        if (body.includes(stale)) problems.push(`${rel}  still says: ${stale}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("every shipped conductor SKILL relays engine-authored narration", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of NARRATION_TOKENS) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // The agent passes a step and goes on: the line it carries is said before
  // the step's own work, or the person sees a long wait with no word.
  test("every shipped conductor SKILL says a print's and a run-stage's narration first", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of [
        "| `print` | When the directive carries `narration`, say it first.",
        "Say the step's line for the person first, in the same message as your first reads",
      ]) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // Kiro CLI shows every word the agent writes between tool calls: a live run
  // showed "The request carries a change_notices line I must relay to you",
  // a literal SAY: "..." and "that's the review freeze fence".
  test("what the person reads carries no marker, field name, or check machinery", () => {
    const notice = "Say a notice as a plain sentence of your own with nothing in front of it: never name the field, " +
      "never say you were asked to pass it on, never call a check a fence, and add no reason of your own for carrying on.";
    const speech = 'So a message never starts with "SAY:", never puts the sentence in quotation marks, and never ' +
      "names a field, a directive, a protocol, or a fence.";
    const missing = skills.flatMap((rel) => {
      const body = readConductorSurface(rel);
      return [
        ...(body.includes(notice) ? [] : [`${rel}: change_notices`]),
        ...(body.includes(speech) ? [] : [`${rel}: speaking`]),
      ];
    });
    expect(missing).toEqual([]);
  });

  // The agent repeats the names its instructions give a step: a live run read
  // "This is a run-then-continue print.", "This is a load-steering transport"
  // and "**SAY:** Let me get started on ..." to the person. The step is still
  // described; it has no name of its own to repeat, and the first turn's line
  // is an instruction with the sentence, no marker.
  test("a step's shape and a rules part have no name to repeat, and the first turn's line has no marker", () => {
    const firstTurn = "That turn, say one sentence about the user's own request and nothing about what is about to " +
      'run: "Let me get started on [the user\'s request, in their own words]."';
    const named = ["run-then-continue", "**terminal**", "directive is transport, not stage work", '**SAY:** "Let me get started'];
    const missing = skills.flatMap((rel) => {
      const body = readConductorSurface(rel);
      return [
        ...named.filter((words) => body.includes(words)).map((words) => `${rel}: still says ${words}`),
        ...(body.includes(firstTurn) ? [] : [`${rel}: the first turn's line`]),
        ...(body.includes("When it names a command to run and then `next`") ? [] : [`${rel}: a print that goes on`]),
      ];
    });
    expect(missing).toEqual([]);
  });

  // A print says itself when to stop ("print its output verbatim, then stop"),
  // and loop step 3 stops on that; "Jump accepted. Run `next --stage ...`" says
  // nothing of the kind, and the agent acts on what that `next` returns. A stop
  // in the row would end the turn there with the jump not made.
  test("the print row adds no stop of its own", () => {
    const stopping = skills.filter((rel) => {
      const row = readConductorSurface(rel).split("\n").find((line) => line.startsWith("| `print` |"));
      return row === undefined || /\bstop/i.test(row);
    });
    expect(stopping).toEqual([]);
  });

  test("the narration rule is worded identically across every harness", () => {
    // Byte-alignment, not just presence: the rule is authored once and ported,
    // so a per-harness reword is drift. Extracted by its own anchors rather than
    // line numbers, which move as each SKILL gains harness-specific prose.
    const blocks = new Map<string, string[]>();
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const start = body.indexOf("**Saying what is happening");
      const end = body.indexOf("**Isolated stage-runner branch.**");
      expect(start, `${rel} lacks the narration rule`).toBeGreaterThan(-1);
      expect(end, `${rel} lacks the isolated-run anchor`).toBeGreaterThan(start);
      // The one sentence on whether the agent says the Stop note's line
      // differs by tool on purpose (pinned by "only the skills of tools that
      // hide the stop note have the agent say its line"); the rest is shared,
      // the question case first on every tool.
      const block = body.slice(start, end).trim().replace(
        /; and it is for you, not for the person \(some tools show it to them too\), so say nothing about it|\s*Otherwise [A-Za-z ]+ does not show the note to the person, so if you carry on with the work[^\n]*?and nothing else about the note\./,
        "",
      );
      const seen = blocks.get(block) ?? [];
      seen.push(rel);
      blocks.set(block, seen);
    }
    // One distinct block text => every harness agrees.
    expect([...blocks.values()].map((v) => v.sort())).toHaveLength(1);
  });

  test("every shipped conductor SKILL says only the person parks", () => {
    const failures: string[] = [];
    for (const harness of HARNESS_MATRIX) {
      const rel = `harness/${harness.name}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      for (const token of [
        "Only the person parks: never park on your own to hand them a decision",
        "Carry on with the next stage, or ask your question and wait for their answer in this conversation.",
        // An agent that has driven many stages in one turn must not invent a
        // check-in about carrying on; its own real questions stay allowed.
        "Never ask the person whether to continue, pause or take a break, however long the run has been; they can say stop at any time.",
      ]) {
        if (!body.includes(token)) failures.push(`${rel}  missing: ${token}`);
      }
      // No line sends the agent to park on its own instead.
      if (body.includes("park instead")) failures.push(`${rel}  still says: park instead`);
    }
    expect(failures).toEqual([]);
  });

  test("every shipped conductor SKILL carries new work on in the same chat, with no stop or restart", () => {
    const failures: string[] = [];
    // The engine's creation step says to go on, and its clean-chat line is an offer, said once.
    const orchestrate = readFileSync(join(REPO_ROOT, "core", "tools", "aidlc-orchestrate.ts"), "utf-8");
    for (const token of ["then re-run \\`next\\` to continue.", "To start this in a clean chat instead, "]) {
      if (!orchestrate.includes(token)) failures.push(`core/tools/aidlc-orchestrate.ts  missing: ${token}`);
    }
    for (const harness of HARNESS_MATRIX) {
      const rel = `harness/${harness.name}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      for (const stale of [
        "**run-then-stop**",
        "STOP and hand off to a fresh session",
        "(or restart Claude Code)",
        "restart Codex CLI",
        "restart Kiro CLI",
        "restart OpenCode",
        "to begin the new intent with a clean slate",
        "run it, then re-run `next` to land on the new intent's first stage",
      ]) {
        if (body.includes(stale)) failures.push(`${rel}  still says: ${stale}`);
      }
    }
    expect(failures).toEqual([]);
  });

  // A live run showed a plan offer of about 200 lines (scores and a 33-row
  // stage table) before the person could say "go ahead". The offer is short,
  // and the tables come when asked.
  test("the plan offer is short, with the stage table and scores on request", () => {
    const short = "**Keep the offer short: a plain recommendation and the plan, with the details on request.**";
    const missing = skills.flatMap((rel) => {
      // The plan offer's rules live in the composer.md beside SKILL.md.
      const body = [rel, rel.replace(/SKILL\.md$/, "composer.md")]
        .map((file) => readConductorSurface(file))
        .join("\n");
      return [
        ...(body.includes(short) ? [] : [`${rel}: short offer`]),
        ...(body.includes("the scores and per-stage reasoning must be on screen before the user decides")
          ? [`${rel}: tables before deciding`] : []),
      ];
    });
    expect(missing).toEqual([]);
    const orchestrate = readFileSync(join(REPO_ROOT, "core/tools/aidlc-orchestrate.ts"), "utf-8");
    expect(orchestrate).not.toContain("Render the proposal to the human as THREE blocks");
    expect(orchestrate).toContain("Render the proposal to the human as a SHORT offer");
  });

  // A live run: the person approved a plan that skips Units Generation while
  // three stages it keeps use what it makes, and the validator's warning stayed
  // with the stage table, off screen. The plan's own gaps reach the offer once,
  // in one line; the tables still come when asked.
  test("a stage the plan skips that a stage it keeps uses is said once on the offer", () => {
    const line = "When the `summary` carries `skipped_inputs`";
    const missing = skills.flatMap((rel) => {
      const composer = readFileSync(join(REPO_ROOT, rel.replace(/SKILL\.md$/, "composer.md")), "utf-8");
      return [
        ...(composer.split(line).length === 2 ? [] : [`${rel}: the skipped_inputs line, once`]),
        ...(composer.includes("Apart from the `skipped_inputs` line, the composer's stage-decision table")
          ? [] : [`${rel}: the tables stay on request apart from that line`]),
      ];
    });
    expect(missing).toEqual([]);
  });

  // The person approves a depth with the plan, so the plan line names it, from
  // the validator's summary in the words the engine's dispatch gives.
  test("the plan line names the depth the work is created at, as the dispatch print words it", () => {
    const missing = skills.flatMap((rel) => {
      const composer = readFileSync(join(REPO_ROOT, rel.replace(/SKILL\.md$/, "composer.md")), "utf-8");
      return [
        ...(composer.includes("\"Plan: <scopeName>, <N> stages, <G> approval questions, <depth> depth (<detail>)\"")
          ? [] : [`${rel}: the plan line's depth`]),
        ...(composer.includes("\"A custom plan based on <baseScope>, <N> stages, <G> approval questions, <depth> depth (<detail>)\"")
          ? [] : [`${rel}: the custom plan line's depth`]),
        ...((rel.startsWith("harness/devin/")
          ? composer.includes("Use a depth the dispatch names explicitly, not a conflicting `summary.depth`")
          : composer.includes("with <depth> the summary's `depth` and <detail> its words as the dispatch print's plan line gives them; where that line names no depth, leave both out"))
          ? [] : [`${rel}: where the depth and its words come from`]),
      ];
    });
    expect(missing).toEqual([]);
  });

  test("Codex conductor guidance uses its native $aidlc invocation", () => {
    const body = ["SKILL.md", "composer.md"]
      .map((file) => readFileSync(join(REPO_ROOT, "harness/codex/skills/aidlc", file), "utf-8"))
      .join("\n");
    for (const stale of [
      "`/aidlc --resume`",
      "fresh `/aidlc`",
      "`/aidlc intent",
      "`/aidlc space",
      "on `/aidlc compose",
      "second `/aidlc` invocation",
    ]) {
      expect(body).not.toContain(stale);
    }
  });

  test("every shipped conductor SKILL asks the learnings question only after a correction, with its three options", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of LEARNINGS_QUESTION_TOKENS) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every shipped conductor SKILL lets the person drive: read the reply, record their choice, never ask them to repeat", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const token of [
        "## The Person Drives",
        "Never make them repeat themselves, retype an option, or confirm what they already said.",
        "fix it in one step",
        APPROVAL_REPORT_TOKEN,
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
      if ((body.match(/never ask them to retype a choice/g) ?? []).length < 2) {
        missing.push(`${rel}  missing the own-words rule at the summary and the gate`);
      }
      for (const stale of ["--user-input '<their reply>'", "the engine reads it in their own words"]) {
        if (body.includes(stale)) missing.push(`${rel}  still says: ${stale}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // From a live enterprise run: a Request Changes on the code plan that touched a Testing Posture the run's own
  // Practices Discovery had recorded was not recorded, the agent citing this rule. A team's locked setting is refused
  // by the tool that owns it, with the one line naming the file; the prose is not a second owner.
  test("no shipped conductor SKILL or the stage protocol tells the agent a rule in team memory wins over the person", () => {
    const found: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      if (body.includes("A rule the team recorded in memory")) found.push(rel);
    }
    expect(found).toEqual([]);
  });

  // From live runs: on "please review Unit 1 again" the agent reviewed in chat,
  // hand-wrote a review file, or started the stage again, because the rule lived
  // only in the reviewer protocol, which a mid-chat request never opens. The
  // request says the person asked (--person-asked), a yes to the approval's
  // offer of a check included, so it runs past the stage's passes.
  test("every shipped conductor SKILL and the protocol record a review the person asks for through AI-DLC", () => {
    const missing: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      for (const token of [
        "When they ask for a review of a stage or of a Unit",
        "record it through AI-DLC the first time they ask, under every Guard Policy",
        "engine log review --stage <slug> --reviewer <the stage's reviewer> --iteration <next> --person-asked`",
        'or yes to "Do you want me to have the new approach checked before you decide?")',
        "aidlc-common/protocols/stage-protocol-reviewer.md` says.",
        "Never review it in chat yourself, never write a review file by hand, never start the stage again with " +
          "`next --stage` to get one, and never offer to change the Guard Policy for it.",
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // From live runs: at an open plan question, "from here on, build one unit at a
  // time" was not carried out. The setters lived only in the Construction
  // module, which an ask does not open: one agent said it already worked that
  // way, the others went looking for the command.
  test("every shipped conductor SKILL names the setters for a change to how Construction runs", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      for (const token of [
        "A change to how Construction runs is its setter:",
        "`{{INVOKE}} engine state set-construction-iteration <unit-major|stage-major>`",
        "`{{INVOKE}} engine state set-construction-checkpoints <enabled|disabled>`",
        "`{{INVOKE}} engine state set-construction-execution <serial|swarm>`",
        "say the setter's notice line and keep the gate open.",
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
    }
    expect(missing).toEqual([]);
  });

  // From a live Kiro CLI run: "from here on, build one unit at a time; I'll
  // approve the design after" at a gate. The engine takes the agent's Approve
  // whatever the wording, so the guidance is what keeps a request that holds no
  // approval from answering the gate.
  test("every shipped conductor SKILL and the protocol keep the gate open for a request with no approval in it", () => {
    const missing: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      if (!/no approval in it[^.]*is not the gate's answer/i.test(body) || !body.includes("keep the gate open for their answer")) {
        missing.push(`${rel}  missing: a request with no approval in it is not the gate's answer`);
      }
    }
    expect(missing).toEqual([]);
  });

  // A misread at Plan Approval is fixed by recording the choice they meant, so
  // they never answer the question twice; "Review the plan" reopens it only
  // after a wrong approval.
  test("every shipped conductor SKILL and the protocol correct a Plan Approval misread with the choice they meant", () => {
    const missing: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      if (!/at Plan Approval, record the choice they meant: Approve Plan corrects a Request Changes you recorded, and after a wrong approval, "Review the plan" brings the question back\./i.test(body)) {
        missing.push(`${rel}  missing: a misread Request Changes is corrected with Approve Plan`);
      }
      if (/at Plan Approval, record "Review the plan"(\.| and the question comes back)/i.test(body)) {
        missing.push(`${rel}  still sends a misread back through "Review the plan"`);
      }
    }
    expect(missing).toEqual([]);
  });

  // A live mob lead read "the lead only on mob" as its persona only and never
  // opened the project's knowledge file, so every copy names the knowledge too.
  test("every shipped conductor SKILL and the protocol have a mob's lead read its knowledge, not only its persona", () => {
    const missing: string[] = [];
    // The protocol keeps the rule; the skills point at the step's reading instruction, whose list the engine
    // already ordered (the step carries the lead's persona; the list is the lead's knowledge).
    for (const rel of ["core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      if (!/On `mob`, the roster holds the lead's knowledge only, because supports are dispatched: read all of it\./.test(body)) {
        missing.push(`${rel}  missing: a mob's lead reads all of its knowledge`);
      }
    }
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      if (!body.includes("do what the step's reading instruction says: one file at a time, waiting for every result")) {
        missing.push(`${rel}  missing: the step's reading instruction, one file at a time`);
      }
    }
    const stale = [/the lead only on `mob`/, /the roster contains the lead only/, /the lead only for `mob`/];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (/\.(md|ts)$/.test(entry.name)) {
          const body = readFileSync(join(REPO_ROOT, child), "utf-8").replace(/(\s|\/\/|\*)+/g, " ");
          for (const pattern of stale) if (pattern.test(body)) missing.push(`${child}  still says: ${pattern}`);
        }
      }
    };
    for (const root of ["core/aidlc-common", "core/tools", "core/templates", "docs", "harness"]) walk(root);
    expect(missing).toEqual([]);
  });

  // The human-turn hook keeps a Plan Approval reply and records only an exact
  // pick; the agent records the choice it read. A copy that still says the hook
  // reads the reply sends the agent to `next` with nothing recorded, and the
  // question comes back.
  test("no protocol, doc, or tool still says the hook records a Plan Approval answer", () => {
    const stale = [
      /human-turn hook reads it: "approve all"/,
      /human-turn hook records (the answer|one approval per Unit)/,
      /only the human-turn hook records/,
      /hook records the reply in the person's own words and takes the fingerprint itself/,
      /records nothing and the hook asks you to ask/,
    ];
    const roots = ["core/aidlc-common", "core/tools", "core/hooks", "core/templates", "docs", "harness"];
    const found: string[] = [];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (/\.(md|ts)$/.test(entry.name)) {
          const body = readFileSync(join(REPO_ROOT, child), "utf-8").replace(/(\s|\/\/|\*)+/g, " ");
          for (const pattern of stale) if (pattern.test(body)) found.push(`${child}  still says: ${pattern}`);
        }
      }
    };
    for (const root of roots) walk(root);
    expect(found).toEqual([]);
    const grouped = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol-construction.md"), "utf-8")
      .split("### Grouped Plan Approval")[1]?.split(/\n#{2,3} /)[0] ?? "";
    expect(grouped).toContain("engine log answer --stage code-generation --checkpoint plan-approval");
    expect(grouped).toContain('--units "<unit>,<unit>"');
  });

  // At the code plan question what to change is the agent's --details after
  // the choice; no copy says the engine keeps their words there for it.
  // The skills' Construction setter sentence names --message exactly when the
  // setter takes it: a sentence ahead of its engine has the agent run a command
  // the setter refuses.
  test("every SKILL's Construction setters carry --message exactly when the setter takes it", () => {
    const proj = createTestProject();
    try {
      mkdirSync(dirname(seededStateFile(proj)), { recursive: true });
      writeFileSync(seededStateFile(proj),
        "# AI-DLC State Tracking\n\n## Project Information\n- **Project**: t181\n- **State Version**: 8\n- **Lifecycle Phase**: CONSTRUCTION\n");
      const run = spawnSync(process.execPath, [
        join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-state.ts"),
        "set-construction-checkpoints", "disabled", "--message", "m0000000", "--project-dir", proj,
      ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
      const said = `${run.stdout}${run.stderr}`;
      expect(said, "the setter ran against a state file").not.toContain("State file not found");
      const takesMessage = !/requires exactly one value/.test(said);
      const named = "set-construction-execution <serial|swarm>`, each with `--message <id>`";
      const wrong = skills.filter((rel) => readConductorSurface(rel).includes(named) !== takesMessage);
      expect(wrong, `the setter ${takesMessage ? "takes" : "refuses"} --message`).toEqual([]);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("no protocol or SKILL says Plan Approval keeps the person's words as what to change", () => {
    const found: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      if (/Plan Approval\), pass only the choice/.test(body)) found.push(rel);
    }
    expect(found).toEqual([]);
  });

  // When the person asks to change a check or the Guard Policy, the agent runs
  // the setter; no copy tells them to type a switch, and none still says a
  // tool reads the meaning of their words.
  test("no protocol, doc, tool or SKILL has the person type a setter the agent runs", () => {
    const stale = [
      /raise or lower by typing/i,
      /ask(ing)? the person to type that switch themselves/,
      /have the person type/,
      /Ask the user to type/,
      /types the lowering switch/,
      /infers the person's meaning/,
      /asks you to do it yourself/,
      /ask the person to confirm in one reply/,
      /--user-input '<their reply>'/,
      /does not run the lowering setter/,
      /exact command for you to type/,
      /until you type the lowering switch/,
      /does not lower from chat on its own/,
      /a person must type the exact policy switch/,
      /a plain-chat request for strict/,
    ];
    const roots = ["core/aidlc-common", "core/tools", "core/hooks", "core/agents", "core/knowledge", "core/templates", "docs", "harness"];
    const found: string[] = [];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (/\.(md|ts)$/.test(entry.name)) {
          const body = readFileSync(join(REPO_ROOT, child), "utf-8").replace(/(\s|\/\/|\*)+/g, " ");
          for (const pattern of stale) if (pattern.test(body)) found.push(`${child}  still says: ${pattern}`);
        }
      }
    };
    for (const root of roots) walk(root);
    expect(found).toEqual([]);
    for (const rel of skills) {
      // The composer gate's setters live in the composer.md beside SKILL.md.
      const body = [rel, rel.replace(/SKILL\.md$/, "composer.md")]
        .map((file) => readConductorSurface(file))
        .join("\n");
      for (const setter of [
        "run `{{INVOKE}} engine config set guard-policy <value> --message <id>` yourself",
        "running `{{INVOKE}} engine config set summary-confirmation off --message <id>` yourself",
      ]) {
        if (!body.includes(setter)) found.push(`${rel}  missing: ${setter}`);
      }
    }
    expect(found).toEqual([]);
  });

  const CMD_SHELL_SKILLS = ["harness/copilot/skills/aidlc/SKILL.md", "harness/opencode/skills/aidlc/SKILL.md"];
  // The person's own words never reach a shell inside double quotes, where a
  // $(...), a backtick, or $NAME they typed would run.
  test("every shipped conductor SKILL and the protocol single-quote the person's words on a command line", () => {
    const missing: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel);
      if (!/put them in single\s+quotes, never double quotes/.test(body)) missing.push(`${rel}  missing the quoting rule`);
      if (!body.includes("'\\''")) missing.push(`${rel}  missing the '\\'' escape`);
      // Copilot's terminal can be cmd.exe, and opencode's shell on Windows is cmd.exe unless its settings name
      // another: cmd.exe does not group single quotes.
      if (CMD_SHELL_SKILLS.includes(rel) && !body.includes("In cmd.exe, which does not group single quotes, put them in double quotes instead")) {
        missing.push(`${rel}  missing the cmd.exe double-quote form`);
      }
      // The remedy's op travels in the choice's own command, single-quoted by the engine (shellArg).
      if (rel.endsWith("SKILL.md") && !body.includes("record it with that choice's command")) {
        missing.push(`${rel}  missing: the recovery pick runs the choice's command`);
      }
      // Which words a double-quoted placeholder still carries is t-free-text-single-quoted's lint.
      if (/<the remedy's action>/.test(body)) missing.push(`${rel}  still says <the remedy's action>`);
    }
    expect(missing).toEqual([]);
  });

  test("every shipped conductor SKILL carries the ensemble execution contract", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const tok of ENSEMBLE_TOKENS) {
        if (!body.includes(tok)) missing.push(`${rel}  missing: ${tok}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("conditional swarm module keeps autonomous review logging on the main tool", () => {
    const body = readFileSync(
      join(
        REPO_ROOT,
        "core",
        "aidlc-common",
        "protocols",
        "stage-protocol-swarm.md",
      ),
      "utf-8",
    );
    expect(body).toContain('--project-dir "<worktree>"');
    expect(body).not.toMatch(
      /bun "<worktree>\/\.[^/]+\/tools\/aidlc-log\.ts"/,
    );
  });

  // A live Claude Code run: the collapsed tool-call titles the person reads were
  // "Continue loading the stage rules", "Ask the workflow for the next step",
  // "Render prior review findings for the reviewer brief", "Close the reviewer
  // read-scope window". Claude Code is the only shipped tool whose shell tool
  // takes a one-line title the person sees, so the sentence lives in its skill.
  test("the Claude skill says a tool call's title is in the person's words", () => {
    // In this tool's own section, not the shared narration block the other
    // cases hold byte-identical: only Claude Code's shell tool takes a title.
    const body = readFileSync(join(REPO_ROOT, "harness/claude/skills/aidlc/SKILL.md"), "utf-8");
    expect(body).toContain(
      "**Tool-call titles (Claude Code).** The one-line title you give a tool call is read by the person: say what " +
        "the call does for their project (\"Checking what this step needs\", \"Saving your answers\", \"Starting " +
        "the design review\"), never a field, a directive, a step's id, or a word from this skill.",
    );
    for (const rel of skills.filter((r) => r !== "harness/claude/skills/aidlc/SKILL.md")) {
      expect(readConductorSurface(rel), rel).not.toContain("**Tool-call titles");
    }
  });

  test("every harness Stage Graph table matches the canonical generated table", () => {
    const canonicalRel = "harness/claude/skills/aidlc/tables.md";
    const canonical = stageTableRows(
      readFileSync(join(REPO_ROOT, canonicalRel), "utf-8"),
    );
    expect(canonical.length).toBeGreaterThan(0);
    for (const rel of skills.map((skill) => skill.replace(/SKILL\.md$/, "tables.md"))) {
      expect(stageTableRows(readConductorSurface(rel)), rel)
        .toEqual(canonical);
    }
  });

  test("Kiro conductor SKILLs pin the native todo_list schema", () => {
    const missing: string[] = [];
    for (const harness of ["kiro", "kiro-ide"]) {
      const rel = `harness/${harness}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      if (!body.includes(KIRO_TASK_LIST_TOKEN)) {
        missing.push(`${rel}  missing: ${KIRO_TASK_LIST_TOKEN}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("Kiro conductor SKILLs pin the native subagent crew schema", () => {
    const missing: string[] = [];
    for (const harness of ["kiro", "kiro-ide"]) {
      const rel = `harness/${harness}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      if (!body.includes(KIRO_SUBAGENT_TOKEN)) {
        missing.push(`${rel}  missing: ${KIRO_SUBAGENT_TOKEN}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("Kiro conductor SKILLs never read, probe, or initialize engine-created stage diaries", () => {
    const persona = readFileSync(
      join(REPO_ROOT, "core", "aidlc-common", "conductor.md"),
      "utf-8",
    );
    expect(persona).toContain("The engine creates `memory.md`");
    expect(persona).toContain("NEVER probe for `memory.md`");
    expect(persona).toContain("append timestamped bullets");

    const failures: string[] = [];
    const bodies = new Map<string, string>();
    for (const harness of ["kiro", "kiro-ide"]) {
      const rel = `harness/${harness}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      bodies.set(harness, body);
      for (const token of KIRO_DIARY_TOKENS) {
        if (!body.includes(token)) failures.push(`${rel}  missing: ${token}`);
      }
      for (const token of RETIRED_KIRO_DIARY_TOKENS) {
        if (body.includes(token)) failures.push(`${rel}  retired: ${token}`);
      }
    }
    expect(failures).toEqual([]);

    const cli = bodies.get("kiro") as string;
    const ide = bodies.get("kiro-ide") as string;
    for (const anchor of [
      "**Isolated stage-runner branch.**",
      "| `run-stage` |",
      "**Per-unit batch waves.**",
    ]) {
      const nextAnchor =
        anchor === "**Isolated stage-runner branch.**"
          ? "For an isolated run's reviewer"
          : anchor === "| `run-stage` |"
            ? "| `ask` |"
            : "### Harness notes";
      const cliStart = cli.indexOf(anchor);
      const ideStart = ide.indexOf(anchor);
      expect(cliStart, `Kiro CLI missing ${anchor}`).toBeGreaterThan(-1);
      expect(ideStart, `Kiro IDE missing ${anchor}`).toBeGreaterThan(-1);
      expect(
        cli.slice(cliStart, cli.indexOf(nextAnchor, cliStart)).trim(),
        `${anchor} diary contract drifted between Kiro CLI and IDE`,
      ).toBe(ide.slice(ideStart, ide.indexOf(nextAnchor, ideStart)).trim());
    }
  });
  test("Kiro CLI conductor surfaces defer rule delivery to the native-preload protocol", () => {
    const citation = '`stage-protocol.md` § "For subagent stages" step 2';
    const residualPaste = /\bpaste\b[^.\n]*(?:rule|steering) bundle[^.\n]*\bverbatim\b|\b(?:complete|accumulated) (?:rule|steering) bundle verbatim\b|briefs with artifacts by path and rules as the accumulated load-steering bundle/i;
    for (const [skillRoot, protocolRoot] of [
      ["harness/kiro/skills/aidlc", "core/aidlc-common/protocols"],
      ["dist/kiro/.kiro/skills/aidlc", "dist/kiro/.kiro/aidlc-common/protocols"],
    ]) {
      const read = (rel: string) => readConductorSurface(rel);
      const protocol = read(`${protocolRoot}/stage-protocol.md`);
      expect(protocol).toContain("Kiro CLI `resources`");
      expect(protocol).toContain("through that preload instead of pasting it");

      const skill = read(`${skillRoot}/SKILL.md`);
      expect(skill, skillRoot).not.toMatch(residualPaste);
      const instruction = skill.split("\n").find((line) => line.startsWith("| `run-stage` |"));
      expect(instruction, `${skillRoot}: run-stage`).toContain(citation);
      expect(read(`${protocolRoot}/stage-protocol-wave.md`), protocolRoot).toContain(citation);

      const ensemble = read(`${protocolRoot}/stage-protocol-ensemble.md`);
      // The Kiro CLI subsection runs to the next heading; a shipped tree
      // carries only its own tool's subsection, so that may be the end.
      const cliStart = ensemble.indexOf("### Kiro CLI\n");
      expect(cliStart).toBeGreaterThan(-1);
      const next = ensemble.slice(cliStart + 1).search(/\n#{2,3} /);
      const binding = ensemble.slice(cliStart, next === -1 ? undefined : cliStart + 1 + next);
      expect(binding, protocolRoot).toContain(citation);
      expect(binding, protocolRoot).not.toMatch(residualPaste);

      const construction = read(`${protocolRoot}/stage-protocol-construction.md`);
      expect(construction, protocolRoot).not.toMatch(residualPaste);
    }
  });

  // Step 2 is the one owner of how a brief gets the stage's rules, the
  // `rules_held` case included: there the directive carries only the bundle's
  // digest, so a paste order cannot be met. Every recipe that dispatches
  // defers to step 2 instead of restating a paste order.
  test("step 2 owns brief rule delivery, rules_held included, and every dispatch recipe defers to it", () => {
    const citation = '`stage-protocol.md` § "For subagent stages" step 2';
    const stalePaste =
      /\bpastes? the (?:accumulated|complete) (?:rule|steering) bundle\b|\b(?:complete|accumulated) (?:rule|steering) bundle verbatim\b|rules as the accumulated `?(?:load-)?steering`? bundle|verbatim paste otherwise|and the accumulated steering bundle\)|paths-only briefs/i;
    const read = (path: string) => readConductorSurface(path);
    const section = (path: string, start: string, end: string) => {
      const body = read(path);
      const from = body.indexOf(start);
      expect(from, `${path}: ${start}`).toBeGreaterThan(-1);
      const to = body.indexOf(end, from + start.length);
      return body.slice(from, to === -1 ? undefined : to).replace(/\s+/g, " ");
    };
    const expectStepTwo = (path: string, heading: string) => {
      const step = section(path, heading, "\n3. ");
      expect(step, path).toContain("`run-stage.rules_content`, or the accumulated `load-steering` parts");
      expect(step, path).toContain("Kiro CLI `resources`");
      expect(step, path).toContain(
        "When `run-stage` carries `rules_held` instead of `rules_content`, the chat already holds the bundle and the directive does not repeat it: paste nothing for the rules and name `directive.stage_file` in the brief",
      );
      expect(step, path).not.toMatch(/Paste the accumulated/);
    };
    const expectDefers = (path: string, recipe: string) => {
      expect(recipe, path).toContain(citation);
      expect(recipe, path).not.toMatch(stalePaste);
    };

    expectStepTwo(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol.md"), "### For subagent stages:");
    expectStepTwo(join(REPO_ROOT, "docs/reference/04-stage-protocol.md"), "### Subagent Stages");
    const docs = (rel: string) => join(REPO_ROOT, rel);
    expectDefers(docs("docs/reference/03-orchestrator.md"), section(docs("docs/reference/03-orchestrator.md"), "3. **Prepare briefs:", "\n4. "));
    expectDefers(docs("docs/reference/15-stage-definition.md"), section(docs("docs/reference/15-stage-definition.md"), "- `subagent` — hub-and-spoke.", "\n- `pipeline`"));
    expectDefers(docs("docs/reference/17-skill-system.md"), section(docs("docs/reference/17-skill-system.md"), "| `run-stage` |", "\n"));

    const ensembleBindings = ["Claude Code", "Kiro CLI", "Kiro IDE", "Codex CLI", "Cursor", "opencode", "GitHub Copilot", "Devin CLI"];
    const trees = [
      { label: "core", protocols: docs("core/aidlc-common/protocols"), stages: docs("core/aidlc-common/stages"), skills: [] as string[] },
      ...HARNESS_MATRIX.map((harness) => ({
        label: harness.name,
        protocols: join(harness.engineRoot, "aidlc-common", "protocols"),
        stages: join(harness.engineRoot, "aidlc-common", "stages"),
        skills: [
          join(REPO_ROOT, "harness", harness.name, "skills", "aidlc", "SKILL.md"),
          join(harness.skillsRoot, "aidlc", "SKILL.md"),
        ],
      })),
    ];
    for (const tree of trees) {
      if (tree.label !== "core") expectStepTwo(join(tree.protocols, "stage-protocol.md"), "### For subagent stages:");
      const stories = join(tree.stages, "inception", "user-stories.md");
      expectDefers(stories, section(stories, "**Round 1 — dispatch the mob.**", "\n\n"));

      // The authored module carries every binding; a shipped tree only its own.
      const ensemble = join(tree.protocols, "stage-protocol-ensemble.md");
      expectDefers(ensemble, section(ensemble, "- **`mode: subagent`**", "\n- **`mode: "));
      const present = ensembleBindings.filter((name) => read(ensemble).includes(`\n### ${name}\n`));
      expect(present.length, ensemble).toBe(tree.label === "core" ? ensembleBindings.length : 1);
      for (const name of present) {
        expectDefers(ensemble, section(ensemble, `\n### ${name}\n`, "\n---"));
      }
      expect(read(join(tree.protocols, "stage-protocol-construction.md")), tree.label).not.toMatch(stalePaste);

      if (tree.label !== "core") expect(read(join(tree.protocols, "stage-protocol-wave.md")), tree.label).toContain(citation);
      for (const skill of tree.skills) {
        expect(read(skill), skill).not.toMatch(stalePaste);
        const line = read(skill).split("\n").find((entry) => entry.startsWith("| `run-stage` |"));
        expect(line, `${skill}: run-stage`).toBeDefined();
        expect(line, `${skill}: run-stage`).toContain(citation);
      }
    }
  });


  // A Unit approval after a re-check or a redo the person asked for asks once:
  // its line takes the place of the usual question, never follows it.
  test("a re-checked or redone Unit's approval is one question", () => {
    const construction = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol-checkpoint.md"), "utf-8")
      .replace(/\s+/g, " ");
    expect(construction).toContain(
      'its line takes the place of "Approve this completed <unit>?" after "Verified with `<full command>` (exit 0).", ' +
        "so the person is asked once:",
    );
    expect(construction).toContain(
      "When `rechecked.redone` is true, the person asked for that work to be redone, so the line is instead " +
        "\"<unit>'s design was redone and its review says <verdict>. Approve it?\"",
    );
    expect(construction).not.toContain("its line after the verified sentence is");
  });

  test("every conductor stops for summary confirmation before artifact work", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const token of SUMMARY_STOP_SKILL_TOKENS) {
        if (!body.includes(token)) {
          missing.push(`${rel}  missing: ${token}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("every conductor distinguishes its rendered escape from an unmatched reply", () => {
    const missing: string[] = [];
    for (const harness of HARNESS_MATRIX) {
      const rel = `harness/${harness.name}/skills/aidlc/SKILL.md`;
      const body = readConductorSurface(rel);
      if (harness.name === "codex") {
        const token =
          "native **None of the above** escape or the numbered-prose **Other** escape with no words of their own";
        if ((body.match(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length < 2) {
          missing.push(`${rel}  missing native/prose Codex escape branches`);
        }
        if (!body.includes("active track supplies exactly one escape")) {
          missing.push(`${rel}  missing Codex de-duplication rule`);
        }
      } else if ((body.match(/If the reply is \*\*Other\*\*/g) ?? []).length < 2) {
        missing.push(`${rel}  missing summary/approval Other branches`);
      }
      if (!body.includes("semantic choice")) {
        missing.push(`${rel}  missing semantic-choice distinction`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("Codex conductor names both renderer-defined escape response shapes", () => {
    const skill = readFileSync(
      join(REPO_ROOT, "harness/codex/skills/aidlc/SKILL.md"),
      "utf-8",
    );
    const annex = readFileSync(
      join(REPO_ROOT, "harness/codex/skills/aidlc/question-rendering.md"),
      "utf-8",
    );
    expect(annex).toContain('"None of the above" escape with a notes field');
    expect(skill).toContain("native **None of the above** escape");
    expect(skill).toContain("numbered-prose **Other** escape");
    expect(skill).toContain("active track supplies exactly one escape");
  });

  // The own-words tip names the free-text row as the person's tool shows it:
  // Claude Code's picker calls it "Type something", never "Other".
  test("the own-words tip names the escape row in each tool's own words", () => {
    const read = (rel: string) => readConductorSurface(rel);
    const protocol = read("core/aidlc-common/protocols/stage-protocol.md");
    expect(protocol).not.toContain("Select 'Other' on any question");
    expect(protocol).toContain(`"Pick "[the escape's label]" on any question to answer in your own words or talk it through."`);
    // The agent reads the protocol, not always the annex, so the protocol names Claude Code's row too.
    expect(protocol).toContain(`Claude Code's picker: "Type something"`);
    expect(read("harness/claude/skills/aidlc/question-rendering.md"))
      .toContain(`"Pick "Type\n  something" on any question to answer in your own words or talk it through."`);
    expect(read("harness/codex/skills/aidlc/question-rendering.md")).toContain(`"Pick "None of the above" on any question`);
    expect(read("harness/devin/skills/aidlc/question-rendering.md").replace(/\s+/g, " "))
      .toContain(`Pick "Other" on any question`);
    expect(read("docs/reference/04-stage-protocol.md")).not.toContain("Select 'Other'");
  });

  // On Devin the question box is often all the person sees: the annex must say
  // the decision's context goes at the top of the question text (and the
  // composer gate's offer with it), the escape row is "Other" or declining the
  // question, and a declined question is no answer.
  test("the Devin annex puts what the person decides on in the question", () => {
    const annex = readFileSync(
      join(REPO_ROOT, "harness/devin/skills/aidlc/question-rendering.md"),
      "utf-8",
    );
    const normalised = annex.replace(/\s+/g, " ");
    for (const token of [
      "## What the person decides on goes in the question",
      "goes at the top of that",
      "start the picker’s `question` with “<Stage Name> Complete”",
      "every stage approval, including reviewer-backed, revised, and reopened gates",
      "tool's decision brief (including its `**Confirming:**` line)",
      "the review brief exactly as its tool printed",
      "lines and `plan_path`, then the step's `question`",
      "exactly the `--decision` text they were logged with",
      'Pick "Other" on any question, or decline it and tell me, to answer in your own words or talk it through.',
      "A declined question comes back as a refused call",
    ]) {
      expect(normalised).toContain(token);
    }
    const composer = readFileSync(
      join(REPO_ROOT, "harness/devin/skills/aidlc/composer.md"),
      "utf-8",
    );
    expect(composer.replace(/\s+/g, " ")).toContain(
      "at the top of an approve/edit/reject gate's `ask_user_question` question text",
    );
  });

  test("every question renderer pins the mandatory summary checkpoint", () => {
    const missing: string[] = [];
    for (const rel of harnessQuestionAnnexes()) {
      const body = readConductorSurface(rel);
      if (rel === "harness/devin/skills/aidlc/question-rendering.md") {
        const summary = body.split("## Mandatory consolidated-summary checkpoint\n")[1]?.split("\n## ")[0];
        expect(summary).toBeDefined();
        expect(summary).toContain("[Question Format]({{HARNESS_DIR}}/aidlc-common/protocols/stage-protocol.md#3-question-format)");
        expect(summary).toContain("Step 3a");
        expect(summary).toContain("[summary protocol module]({{HARNESS_DIR}}/aidlc-common/protocols/stage-protocol-summary.md)");
        expect(summary).toContain("[Conversation event logging checklist]({{HARNESS_DIR}}/aidlc-common/protocols/stage-protocol.md#mandatory-conversation-event-logging-checklist)");
        const protocol = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol.md"), "utf-8");
        const start = protocol.indexOf("## 3. Question Format\n");
        const end = protocol.indexOf("\n## 4.", start);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        const questions = protocol.slice(start, end).replace(/\s+/g, " ");
        for (const token of [
          "Consolidated Summary Confirmation", "blank `[Answer]:`",
          "Step 3b", "Step 3c", "checkpoint from Step 3a",
        ]) expect(questions).toContain(token);
        const summaryModule = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol-summary.md"), "utf-8").replace(/\s+/g, " ");
        for (const token of [
          "file-letter prefixes", "blank `[Answer]:`",
          "`[Answer]: Looks correct`", "`[Answer]: Request changes`",
          "`[Answer]: A. Looks correct`", "`[Answer]: 1. Looks correct`",
          "{{INVOKE}} engine log decision", "{{INVOKE}} engine log answer",
          '--checkpoint summary-confirmation --questions-file "<questions-path>"',
          '`--unit "<directive.unit>"`', "`--single`", "a self-selected answer",
          "no reply of theirs since you recorded it", "same `--unit` / `--single` identity",
          '**"What should change?"**', "END THE TURN", "Do not revise anything until",
          "reset the confirmation entry to a blank `[Answer]:`", "re-present the summary",
          "receipt command succeeds", "before re-saving artifacts or requesting review",
          "Consolidated Summary Confirmation",
        ]) expect(summaryModule).toContain(token);
        const logging = protocol.split("### MANDATORY: Conversation event logging checklist\n")[1]?.split("\n### ")[0]?.replace(/\s+/g, " ");
        expect(logging).toBeDefined();
        expect(logging).toContain("Once `decision` succeeds, render that question and END THE TURN");
        expect(logging).toContain("only the human's next interaction may be followed by `answer`");
        expect(protocol).toContain("questions -> artifact -> reviewer (if declared) -> learnings (only when the directive lists the `learnings` protocol module) -> gate");
        expect(body).not.toContain("[Answer]: Looks correct");
        expect(body).not.toContain("aidlc-log.ts decision");
        continue;
      }
      for (const token of SUMMARY_STOP_ANNEX_TOKENS) {
        if (!body.includes(token)) {
          missing.push(`${rel}  missing: ${token}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("every conductor SKILL shows the pick question and waits, even for one piece of work", () => {
    // An agent that picks the only piece of work itself carries the person into
    // work they never chose, and "not now" is lost.
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      if (!body.includes("even one that lists a single piece of work is asked and waited for")) missing.push(rel);
    }
    expect(missing).toEqual([]);
  });

  // A live run asked "Does this all look correct" while the summary sat folded
  // inside tool output: the person must read what they confirm.
  test("the summary the person confirms is on screen with its question, on every harness", () => {
    const protocol = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol-summary.md"), "utf-8");
    expect(protocol).toContain(
      "The person confirms what they can read: the bullets sit in the question itself, or right above it in the same " +
        "message, as the question-rendering annex shows; never only in a tool's output or a file.",
    );
    const missing = harnessQuestionAnnexes().filter((rel) => {
      const body = readConductorSurface(rel);
      const checkpoint = body.slice(body.indexOf("## Mandatory consolidated-summary checkpoint"));
      return !checkpoint.includes("- <each answer, as a summary bullet>");
    });
    expect(missing).toEqual([]);
  });

  test("Kiro renders engine asks without a second routing query or replacement prompt", () => {
    const missing: string[] = [];
    for (const harness of ["kiro", "kiro-ide"]) {
      const skillRel = `harness/${harness}/skills/aidlc/SKILL.md`;
      const annexRel = `harness/${harness}/skills/aidlc/question-rendering.md`;
      const skill = readConductorSurface(skillRel);
      const annex = readFileSync(join(REPO_ROOT, annexRel), "utf-8");
      // The question arrives rendered (numbers, Other and the reply hint are the
      // step's); the row and the annex say to show it as given and act on a pick.
      for (const token of [
        "never replace it, drop or add a choice, add a recommendation, or run another tool or read state first",
        "Say the step's numbered question as given",
        'a trailing "or tell me" does not replace it',
        "needs the piece of work named first",
        'is only `4` or `Other`, your whole message is **"What would you like me to do instead?"**: call no tool and end your turn',
        "`next '<their words>'`",
        "with their words unchanged",
      ]) {
        if (!skill.includes(token)) missing.push(`${skillRel}  missing: ${token}`);
      }
      // Kiro read this paragraph's own words to the person ("A reply of only 4 or Other for a new-work-routing ask
      // does not describe a route. I ask exactly the required follow-up"), and a label in its place came back as
      // "The person picked Other with nothing more.": the paragraph has no label, and the question is the message.
      for (const words of ["Typed new-work Other response", "does not describe a route", "`new-work-routing` ask"]) {
        if (skill.includes(words)) missing.push(`${skillRel}  still says: ${words}`);
      }
      for (const token of [
        "## Questions AI-DLC asks",
        "Print it as given and END THE TURN",
        "`**Other** - describe what you want instead`",
        "Every such render is invalid",
        "never use `report` for a question's answer",
      ]) {
        if (!annex.includes(token)) missing.push(`${annexRel}  missing: ${token}`);
      }
      // The Other-then-words forwarding through bare `next '<words>'` is the new-work routing question's route and
      // lives in the skill's Other paragraph, scoped to that ask; the annex's section on every question never carries
      // it, so an Other answer at a paused Unit or the project-type question is read for what it means, not forwarded.
      if (annex.includes("`next '<their words>'`")) missing.push(`${annexRel}  carries the routing-only forwarding`);
    }
    expect(missing).toEqual([]);
  });

  test("the guard-recovery rendering clause is byte-identical across every harness", () => {
    // The clause is authored once and ported: the router and every enforcing tool
    // emit the same typed ask, so every conductor must render it the same way.
    // Both the sentence inside the `ask` row and the execution paragraph below the
    // directive table are extracted by their own anchors and compared as bytes.
    const sentences = new Map<string, string[]>();
    const paragraphs = new Map<string, string[]>();
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      const askRow = body
        .split("\n")
        .find((line) => line.startsWith("| `ask` |"));
      expect(askRow, `${rel} lacks the ask row`).toBeDefined();
      const sentenceStart = (askRow as string).indexOf(
        "A guard's question (its ways on):",
      );
      const sentenceEnd = (askRow as string).indexOf(
        "take no engine action until they answer.",
      );
      expect(sentenceStart, `${rel} lacks the guard-recovery sentence`).toBeGreaterThan(-1);
      expect(sentenceEnd, `${rel} lacks the terminal-ask rule`).toBeGreaterThan(sentenceStart);
      const sentence = (askRow as string).slice(
        sentenceStart,
        sentenceEnd + "take no engine action until they answer.".length,
      );
      sentences.set(sentence, [...(sentences.get(sentence) ?? []), rel]);
      const paragraph = body
        .split("\n")
        .find((line) => line.startsWith("**Guard-recovery execution.**"));
      expect(paragraph, `${rel} lacks the guard-recovery execution paragraph`).toBeDefined();
      paragraphs.set(paragraph as string, [
        ...(paragraphs.get(paragraph as string) ?? []),
        rel,
      ]);
    }
    expect([...sentences.values()].map((v) => v.sort())).toHaveLength(1);
    expect([...paragraphs.values()].map((v) => v.sort())).toHaveLength(1);
  });

  test("every conductor carries on after a done that says the workflow continues, identically", () => {
    // #1411: a report's done that did not finish the workflow was read as the
    // end, so the person heard "complete" mid-workflow and the chat stopped.
    // The done row and the loop's STOP rule are authored once and ported.
    const rows = new Map<string, string[]>();
    const stopRules = new Map<string, string[]>();
    for (const rel of skills) {
      const lines = readConductorSurface(rel).split("\n");
      const row = lines.find((line) => line.startsWith("| `done` |"));
      const stopRule = lines.find((line) => line.startsWith("  3. Before any further `next` or `report`:"));
      expect(row, `${rel} lacks the done row`).toBeDefined();
      expect(stopRule, `${rel} lacks the loop's STOP rule`).toBeDefined();
      rows.set(row as string, [...(rows.get(row as string) ?? []), rel]);
      stopRules.set(stopRule as string, [...(stopRules.get(stopRule as string) ?? []), rel]);
    }
    expect([...rows.values()].map((v) => v.sort())).toHaveLength(1);
    expect([...stopRules.values()].map((v) => v.sort())).toHaveLength(1);
    const [row] = [...rows.keys()];
    const [stopRule] = [...stopRules.keys()];
    for (const token of [
      "`directive.workflow_continues === true`",
      "run bare `{{INVOKE}} engine orchestrate next` at once",
      "without a completion summary",
      // The person's own request wins: "approve, and let's stop there" parks.
      "also asked to stop the workflow there for now",
      "not to pause on one decision inside the work",
      "run `{{INVOKE}} engine orchestrate park --person-asked` instead",
      "Otherwise the workflow (or single-stage run) is complete: present the completion summary and STOP the loop.",
    ]) expect(row, token).toContain(token);
    expect(stopRule).toContain("if it is `done` without `directive.workflow_continues`");
    expect(stopRule).toContain("`park --person-asked` instead when the person asked in that same reply to stop the workflow there for now");
    expect(stopRule).not.toMatch(/if `directive\.kind` is `done`/);
    const docsRow = readFileSync(join(REPO_ROOT, "docs/reference/17-skill-system.md"), "utf-8")
      .split("\n")
      .find((line) => line.startsWith("| `done` |"));
    expect(docsRow).toContain("`workflow_continues: true`");
  });

  test("every conductor's parked row keeps an answer the report recorded before parking", () => {
    // "Approve, but let's stop there for today" approves the gate, then the
    // engine parks: the conductor must not tell the person nothing was done.
    for (const rel of skills) {
      const row = readConductorSurface(rel).split("\n").find((line) => line.startsWith("| `parked` |"));
      expect(row, `${rel} lacks the parked row`).toBeDefined();
      expect(row, rel).toContain("a `report` that answers `parked` recorded the person's answer first");
      expect(row, rel).not.toContain("No stage was advanced and nothing was marked complete.");
    }
  });

  test("no conductor routes an engine ask answer through a generic report", () => {
    // The ask row once ended "For every other ask, feed the human's answer back
    // on the next `report`", so conductors reported scope-confirm and compose
    // answers and invented results the engine rejects. Only a redo, jump, or
    // start-fresh request on re-entry reports; every engine ask names its route
    // and commands.
    const failures: string[] = [];
    const askRowOf = (rel: string): string =>
      readConductorSurface(rel)
        .split("\n")
        .find((line) => line.startsWith("| `ask` |")) ?? "";
    for (const rel of skills) {
      const askRow = askRowOf(rel);
      if (/feed the human's (?:next-message )?answer back on the next `report`/.test(askRow)) {
        failures.push(`${rel}  routes ordinary asks through report`);
      }
      // The question follows the person's language like its choices do, so a
      // non-English conversation never gets an English question over
      // translated options.
      if (askRow.includes("render `directive.question` exactly")) {
        failures.push(`${rel}  keeps the question in English`);
      }
      // Every question carries its choices and each choice its command (t-steps-carry-their-words), so the
      // row names no route field: a pick runs the choice's command, and nothing goes through report.
      for (const token of [
        "Show it with its choices as given, in the conversation's language",
        "runs that choice's command",
        "act on the step it returns, or run `{{INVOKE}} engine orchestrate next` when it returns none",
        "needs the piece of work named first",
        "Never answer a question through `report`.",
      ]) {
        if (!askRow.includes(token)) failures.push(`${rel}  missing: ${token}`);
      }
    }
    const docsRow = askRowOf("docs/reference/17-skill-system.md");
    if (!docsRow.includes("`response_route`")) failures.push("17-skill-system.md ask row  missing: `response_route`");
    if (docsRow.includes("Ordinary asks return through `report")) {
      failures.push("17-skill-system.md ask row  routes ordinary asks through report");
    }
    expect(failures).toEqual([]);
  });

  // A live Codex run quoted the skill file at most gates. The skills now never
  // quote AI-DLC's instructions on their own, answer the person who asks about
  // one, and the work's own files keep their paths.
  // The person's Plan Approval pick is matched on the choice labels, so they
  // stay exactly as given even when the rest of the question is translated.
  test("every conductor keeps the Plan Approval choice labels exactly as given", () => {
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      expect(body, rel).toContain(
        "keep their labels exactly as given, in any language: the person's pick is matched on them",
      );
    }
  });

  // A live run heard the engine's change line once, then the agent's own build
  // summary told it again ("the note-store piece you already approved now has
  // changed files. Your approval of it still stands."): the engine's sentence
  // is the whole account, then and later.
  test("every conductor says a change line once and never retells it later", () => {
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      expect(body, rel).toContain(
        "Never add a second account of the change, then or later: no summary, recap, gate message or closing line of yours tells it again in other words or adds that an approval still stands.",
      );
      expect(body, rel).not.toContain("Never add a second account of the change, never turn");
    }
  });

  test("every conductor quotes AI-DLC's instructions only when asked and still names the work's own files", () => {
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      expect(body, rel).toContain(
        "any other AI-DLC instruction file to them on your own; when they ask about one, answer them. The work's own files, such as a plan to approve, and a file AI-DLC asks the person to change, such as where a setting is locked, are still named by path.",
      );
      expect(body, rel).not.toContain("any other AI-DLC file to them.");
    }
  });

  test("every conductor distinguishes recovery work from separate human feedback", () => {
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      for (const token of [
        "branch on its `interaction`",
        "`command`: execute the exact returned `command`",
        "`human-input`: render the action's follow-up and END THE TURN",
        "`external-work`: perform the described `action`",
        "as a structured question per `question-rendering.md` whose options are concrete changes",
        "when the reply that picked it already says what should change, record the pick as",
        "their next reply is the feedback",
        "their exact text",
        "Never reconstruct a command from prose, invent missing arguments",
        "process its returned directive through the table above",
        "whose last line is a guard-recovery ask JSON follows the same ask contract",
        "say in one plain sentence what did not work and name the choices the ask still offers",
        "and stop that recovery attempt",
        "a question with no ways on is terminal",
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every conductor names a step when it stops: a malformed directive, an engine error, a failed remedy", () => {
    // Each of these stops used to leave the person with no next step.
    const missing: string[] = [];
    for (const rel of skills) {
      const body = readConductorSurface(rel);
      // Each names the doctor the way that harness's entry is typed.
      const entry = rel.includes("/codex/") ? "$aidlc" : "/aidlc";
      for (const token of [
        `and that ${entry} --doctor shows what to fix, after which they can ask you to carry on) and stop`,
        `names no step for the person, add one line: ${entry} --doctor shows what to fix.`,
        `(or ${entry} --doctor when it offers none)`,
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
      expect(body, rel).not.toContain("surface the actual error and stop");
    }
    expect(missing).toEqual([]);
  });

  test("prose renderers remap file-backed source letters to numbered prose", () => {
    const missing: string[] = [];
    for (const harness of ["cursor", "kiro", "kiro-ide"]) {
      const skillRel = `harness/${harness}/skills/aidlc/SKILL.md`;
      const annexRel =
        `harness/${harness}/skills/aidlc/question-rendering.md`;
      const skill = readConductorSurface(skillRel);
      const annex = readFileSync(join(REPO_ROOT, annexRel), "utf-8");
      if (!skill.includes("per `question-rendering.md`")) {
        missing.push(`${skillRel}  does not send questions to the annex`);
      }
      if (!annex.includes("remap those choices to numbered prose")) {
        missing.push(`${annexRel}  missing numbered file-choice rule`);
      }
      if (!annex.includes("Never present file letters as response keys")) {
        missing.push(`${annexRel}  missing no-letter response rule`);
      }
      if (!annex.includes("1. **Looks correct**")) {
        missing.push(`${annexRel}  missing numbered Looks correct option`);
      }
      if (!annex.includes("options have no source letters")) {
        missing.push(`${annexRel}  missing file-label exception`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every prose question renderer starts a fresh local numbering scope", () => {
    const missing: string[] = [];
    for (const harness of [
      "copilot",
      "codex",
      "cursor",
      "kiro",
      "kiro-ide",
      "opencode",
    ]) {
      const rel = `harness/${harness}/skills/aidlc/question-rendering.md`;
      const body = readConductorSurface(rel);
      if (!body.includes("start every question at `1`")) {
        missing.push(`${rel}  missing fresh numbering`);
      }
      if (!/Use unordered\s+bullets/.test(body)) {
        missing.push(`${rel}  missing summary-list separation`);
      }
      if (!/Visible `1`\s+maps/.test(body)) {
        missing.push(`${rel}  missing visible-key mapping`);
      }
    }
    expect(missing).toEqual([]);
  });

  // The person's reply is read for what they meant: a change request that says
  // what to change is the feedback, an answer in their own words is the answer,
  // a choice they leave to the agent is decided, and a choice already made is
  // not asked again. Pin every copy so an old wording cannot come back.
  test("questions take what the person already said", () => {
    const stale: string[] = [];
    const files = [
      ...harnessQuestionAnnexes(),
      "harness/cursor/skills/aidlc/SKILL.md",
      "core/aidlc-common/protocols/stage-protocol.md",
      "core/aidlc-common/protocols/stage-protocol-reviewer.md",
      "core/aidlc-common/stages/inception/requirements-analysis.md",
      "core/hooks/aidlc-review-freeze.ts",
      "core/tools/aidlc-lib.ts",
      "core/tools/aidlc-record-core.ts",
      "docs/reference/17-skill-system.md",
      "docs/reference/04-stage-protocol.md",
    ];
    for (const rel of files) {
      const text = readConductorSurface(rel).replace(/\s+/g, " ");
      for (const old of [
        'On Request changes, ask **"What should change?"**',
        'If the user requests changes, ask **"What should change?"**',
        'withdraws active summary authorization; ask "What should change?"',
        "Ask the human what should change, then record",
        'Ask "What should change?" for stage',
        "then re-ask for a final pick",
        "treat it as a request to discuss that question further",
        "ask what outcome they care about most",
        "When a user defers to AI judgment, reframe",
        'Request Changes needs a separate answer to "What should change?"',
        // A choice left to the agent was recorded as the person's own answer.
        "record it as their answer with a note that they left it to you",
        "records it as their answer with a note that they left it to the agent",
      ]) {
        if (text.includes(old)) stale.push(`${rel}  still says: ${old}`);
      }
    }
    for (const rel of harnessQuestionAnnexes()) {
      const text = readConductorSurface(rel).replace(/\s+/g, " ");
      if (!text.includes("already says what should change, those words are the feedback")) {
        stale.push(`${rel}  missing: a change request that says what to change is the feedback`);
      }
    }
    // A guard-recovery ask is not put to a person who already asked for changes.
    for (const rel of harnessSkills()) {
      const text = readConductorSurface(rel).replace(/\s+/g, " ");
      if (!text.includes("that is their choice of the `request-changes` remedy: follow it with their words instead of presenting the ask")) {
        stale.push(`${rel}  missing: a change request already made selects the request-changes remedy`);
      }
    }
    const protocol = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol.md"), "utf-8")
      .replace(/\s+/g, " ");
    for (const rule of [
      'When a user leaves a choice to you ("up to you", "whatever you think is best", or "choose the recommended answers" for this stage), decide',
      "--on-instruction --message <id>`, with `<id>` the message of theirs that left it to you",
      '**SAY:** "You left <the question> to me, so I chose <the choice>. Say if you want something else."',
      '**SAY:** "Approvals are still yours: I\'ll stop at each stage for you to approve."',
      // "Do not ask me anything" beside the choice waives the summary confirmation
      // and the learnings step for the work; an isolated run reads only its own
      // scope's summary setting, so it still asks.
      "Outside an isolated `--single` run, when the message that left the questions to you also says not to ask them anything",
      "it waives the summary confirmation and the learnings step (which asks what to keep for next time) for this piece of work",
      "run `{{INVOKE}} engine config set summary-confirmation off --learnings off --message <id>` with that message's id",
      "When the person's request already chose",
      "answers in their own words, those words are their answer",
    ]) {
      if (!protocol.includes(rule)) stale.push(`stage-protocol.md  missing: ${rule}`);
    }
    expect(stale).toEqual([]);
  });

  test("a fresh questions file groups its questions by who would answer them", () => {
    // A stage's questions mixed the product owner's with the developer's in the
    // stage file's topic order, so each person read every question to find
    // theirs. The protocol now names the trade on each question and keeps each
    // trade's questions together, behind the questions they depend on.
    const protocol = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol.md"), "utf-8")
      .replace(/\s+/g, " ");
    const missing = [
      "name for each question the one trade whose decision it is, after the question number",
      "Only `Q<n>.` is fixed; the trade, like the title, is in the conversation language.",
      "`## Q<n>. [<trade>] <title>`",
      "the question that decides comes first, even when a trade then appears twice",
      "The stage file's topic order is what to cover, not the order to write;",
      "anyone may answer any question, and it never skips one or leaves it to you",
      "never reorder or renumber an existing questions file (a redo the person asked for starts a fresh one)",
      "give a follow-up question the next unused number and its trade, at the end",
    ].filter((rule) => !protocol.includes(rule));
    expect(missing).toEqual([]);
  });

  test("a question put to the person shows the trade its heading names", () => {
    // Claude Code's picker and Kiro CLI's numbered batch both showed `Q1 — <question>`
    // while the file said `## Q1. [Product owner] ...`: the trade reached the file
    // only, because no rule said to show it when the question is asked.
    const protocol = readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol.md"), "utf-8")
      .replace(/\s+/g, " ");
    const missing = [
      "Each ordinary question you ask the person, whether or not it is in the file yet, shows the trade its heading names or will name in front of the question text",
      "a heading without a trade shows none",
      "Present questions as structured questions in batches, each with the trade its heading names in front of its text (Step 1; none when the heading has none;",
    ].filter((rule) => !protocol.includes(rule));
    expect(missing).toEqual([]);
  });

  test("a bare re-entry carries on: no surface offers the old resume menu", () => {
    // A new session's bare /aidlc used to stop on a Resume / Redo / Jump / Start
    // Fresh menu although the person wanted to carry on. Every copy of that rule
    // is gone; a person who wants redo, jump, or start fresh says so.
    const surfaces = [
      ...skills,
      ...harnessQuestionAnnexes().filter((rel) => existsSync(join(REPO_ROOT, rel))),
      "core/hooks/aidlc-session-start.ts",
      "core/tools/aidlc-runner-gen.ts",
      "core/tools/aidlc-orchestrate.ts",
      "core/tools/aidlc-jump.ts",
      "core/tools/aidlc-directive.ts",
      "core/aidlc-common/protocols/stage-protocol.md",
      "core/aidlc-common/protocols/stage-protocol-recovery.md",
      "core/knowledge/aidlc-shared/audit-format.md",
      // The neutral onboarding every harness ships, always loaded or injected.
      "core/templates/onboarding.md",
      ...[...new Bun.Glob("dist/*/**/{AGENTS,CLAUDE}.md").scanSync({ cwd: REPO_ROOT, dot: true })].sort(),
      "README.md",
      ...[...new Bun.Glob("docs/**/*.md").scanSync({ cwd: REPO_ROOT })].sort(),
    ];
    const stale: string[] = [];
    for (const rel of surfaces) {
      const text = readConductorSurface(rel);
      for (const old of [
        /prompt-rendered resume menu/i,
        /Resume \/ Redo \/\s*Jump \/ Start Fresh/i,
        /standard resume options/i,
        /four resume options/i,
        /on the resume menu/i,
        /answer to the resume menu/i,
        /resume menu is prompt-rendered/i,
        /offers resume options/i,
        /four-option menu/i,
        /presents four options/i,
        /skips this menu/i,
        /Redo menu/,
        /Offer to resume from the last incomplete stage/i,
        /offers? to resume from (the )?last/i,
        /result resumed --user-input/,
        /choice <redo\|jump\|fresh> --user-input/,
        /--description "<the new work>"/,
        /skip this probe and menu/i,
        /offers to resume or redo/i,
        /offering a resume menu/i,
        // The conductor reads the person's words; the engine routes only the
        // typed choice.
        /the engine routes their words/i,
        // Status shows no receipt-less history either.
        /Receipt-less histories are reported as untracked/i,
        /the resume menu's/i,
      ]) {
        if (old.test(text)) stale.push(`${rel}  ${old.source}`);
      }
    }
    expect(stale).toEqual([]);
    // Always-loaded onboarding waits for the person: it never starts work itself.
    expect(readFileSync(join(REPO_ROOT, "core/templates/onboarding.md"), "utf-8")).toContain(
      "If found, load prior context and wait for the person: when they invoke AI-DLC, the work carries on",
    );
  });

  test("a re-entry request is typed by the conductor and the hint is one SAY line", () => {
    // The conductor reads redo, jump, or start fresh from the person's words and
    // passes the choice; the engine never classifies their words.
    const typed = "report --result resumed --choice <redo|jump|fresh>` with the choice you read from their words";
    const missing = skills.filter((rel) => !readConductorSurface(rel).includes(typed));
    expect(missing).toEqual([]);
    const recovery = readFileSync(
      join(REPO_ROOT, "core/aidlc-common/protocols/stage-protocol-recovery.md"),
      "utf-8",
    );
    // The engine says where the work picks up, on the first step's narration.
    expect(recovery).toContain("carries the pick-up line in its `narration`");
    expect(recovery).not.toContain("Say redo, jump to a stage, or start fresh");
    expect(recovery).toContain("--choice <redo|jump|fresh>`");
    expect(recovery).toContain("at an approval gate too");
    expect(recovery).not.toContain("Offer to resume from the last incomplete stage");
  });

  test("opencode's bare re-entry carries on too, in the tree opencode users get", () => {
    // opencode has no channel for the session-start hook's context, so its own
    // skill carries the re-entry rule: a bare /aidlc on active work, at a waiting
    // approval included, enters with next --resume and asks no menu question.
    for (const rel of [
      "harness/opencode/skills/aidlc/SKILL.md",
      "dist/opencode/.aidlc/skills/aidlc/SKILL.md",
    ]) {
      const text = readConductorSurface(rel);
      const start = text.indexOf("**Bare session re-entry on opencode.**");
      expect(start, rel).toBeGreaterThan(-1);
      const rule = text.slice(start, text.indexOf("\n\n", start)).replace(/\s+/g, " ");
      expect(rule, rel).toContain("If it reports an active workflow, carry on with it: enter the loop with `next --resume`, with no resume menu");
      expect(rule, rel).toContain("including its one SAY line");
      expect(rule, rel).toContain("(at an approval gate too, where it is that request and not the gate's answer)");
      expect(rule, rel).not.toMatch(/menu and STOP|Start Fresh|--user-input/);
    }
  });

  test("at an approval gate a redo, jump, or fresh request is that request, not the gate's answer", () => {
    // The SAY line invites these requests at a gate too, so every place that
    // reads a gate reply gives them precedence over Request Changes.
    const gateToo = "start fresh (at an approval gate too, where it is that request and not the gate's answer), call `report --result resumed";
    const missing = skills.filter((rel) => !readConductorSurface(rel).includes(gateToo));
    expect(missing).toEqual([]);
    const protocol = (name: string) =>
      readFileSync(join(REPO_ROOT, "core/aidlc-common/protocols", name), "utf-8").replace(/\s+/g, " ");
    expect(protocol("stage-protocol-recovery.md")).toContain(
      "At an approval gate such a request is not the gate's answer: report it this way, never as Request Changes.",
    );
    expect(protocol("stage-protocol.md")).toContain(
      "A reply that asks to redo the whole stage, jump to a stage, or start fresh is not a gate answer",
    );
    expect(
      readFileSync(join(REPO_ROOT, "core/hooks/aidlc-session-start.ts"), "utf-8"),
    ).toContain("(at an approval gate too, where it is that request and not the gate's answer)");
  });

  // Text a shell would act on never goes on the command line at all: every
  // SKILL and the protocol send it through the record's answer-text file.
  test("every shipped conductor SKILL and the protocol send shell-unsafe answer text through a file", () => {
    const missing: string[] = [];
    for (const rel of [...skills, "core/aidlc-common/protocols/stage-protocol.md"]) {
      const body = readConductorSurface(rel).replace(/\s+/g, " ");
      for (const token of [
        "goes in a file instead, so no shell reads it at all",
        "`<record>/.aidlc-engine/answer-text/answer.txt` and pass `--details-file .aidlc-engine/answer-text/answer.txt`",
      ]) {
        if (!body.includes(token)) missing.push(`${rel}  missing: ${token}`);
      }
    }
    expect(missing).toEqual([]);
  });

});
