// covers: subcommand:aidlc-sensor-claim-sources, file:sensors/aidlc-claim-sources.md, function:authoritativeProjectDescription
//
// Deterministic process-boundary coverage for Intent Capture provenance.
// The sensor proves citation shape and source resolution. Semantic entailment
// remains the product-lead reviewer's job by design.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDLC_SRC, FIXTURES_DIR } from "../harness/fixtures.ts";
import { PROJECT_DESCRIPTION_FILE } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { questionEntryDigests } from "../../dist/claude/.claude/tools/aidlc-questions.ts";
import { seededRecordDir } from "../harness/fixtures.ts";
import { cleanupTuiProject, setupTuiProject } from "../harness/tui-fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SENSOR = join(AIDLC_SRC, "tools", "aidlc-sensor-claim-sources.ts");
const FIXTURE = join(FIXTURES_DIR, "intent-grounding", "passing");
const tempDirs: string[] = [];

interface SensorResult {
  pass: boolean;
  findings: string[];
  scanned_files: string[];
  questions_file: string;
  findings_count: number;
  reason?: string;
  message?: string;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeStageDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-t247-"));
  tempDirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  const memoryDir = join(dir, "aidlc", "spaces", "default", "memory");
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(join(dir, "aidlc", "active-space"), "default\n", "utf-8");
  writeFileSync(
    join(dir, "aidlc-state.md"),
    `# AI-DLC State Tracking

## Project Information
- **Project**: Build a local CLI that echoes supplied text.
- **Scope**: poc

## Workspace State
- **Project Root**: ${dir}
`,
    "utf-8",
  );
  writeFileSync(
    join(memoryDir, "project.md"),
    `# Project-Level Rules

## Forbidden

- Do not add network access.
`,
    "utf-8",
  );
  return dir;
}

// The agent's record of the Assumption Confirmation, as `log decision
// --question-kind assumption-confirmation` and `log answer` write it (null: asked,
// not answered yet). The sensor reads this, never the questions file's answer
// line. `kind` false writes the row as a record from before the kind existed.
function confirmOnRecord(dir: string, details: string | null, kind = true): void {
  const block = (event: string, fields: Record<string, string>) => [
    `## ${event}`, "**Timestamp**: 2026-10-23T00:00:00Z", `**Event**: ${event}`,
    ...Object.entries(fields).map(([name, value]) => `**${name}**: ${value}`), "", "---", "",
  ].join("\n");
  mkdirSync(join(dir, "audit"), { recursive: true });
  writeFileSync(join(dir, "audit", "t247.md"), [
    "# AI-DLC Audit Log", "",
    block("DECISION_RECORDED", {
      Stage: "intent-capture", Decision: "Do you accept these assumptions?",
      Options: "A. Accept assumptions,B. Convert to follow-up questions",
      ...(kind ? { "Question Kind": "assumption-confirmation" } : {}),
    }),
    ...(details === null ? [] : [block("QUESTION_ANSWERED", { Stage: "intent-capture", Details: details })]),
  ].join("\n"), "utf-8");
}

function run(dir: string, output = "intent-statement.md"): SensorResult {
  const result = spawnSync(
    process.execPath,
    [
      SENSOR,
      "--stage",
      "intent-capture",
      "--output-path",
      join(dir, output),
      "--deliverables",
      "intent-statement,stakeholder-map",
    ],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as SensorResult;
}

function replaceInFile(
  dir: string,
  file: string,
  search: string,
  replacement: string,
): void {
  const path = join(dir, file);
  const body = readFileSync(path, "utf-8");
  expect(body.includes(search), `${file} does not contain mutation target`).toBe(
    true,
  );
  writeFileSync(path, body.replace(search, replacement), "utf-8");
}

describe("t247 claim-sources sensor", () => {
  test("a record in another space is checked against that space's method, whatever the pointer says", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-t247-space-"));
    tempDirs.push(dir);
    const record = join(dir, "aidlc", "spaces", "team-b", "intents", "260101-echo");
    cpSync(FIXTURE, record, { recursive: true });
    const memoryDir = join(dir, "aidlc", "spaces", "team-b", "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "project.md"), "# Project-Level Rules\n\n## Forbidden\n\n- Do not add network access.\n");
    writeFileSync(join(dir, "aidlc", "active-space"), "ghost\n");
    writeFileSync(
      join(record, "aidlc-state.md"),
      `# AI-DLC State Tracking\n\n## Project Information\n- **Project**: Build a local CLI that echoes supplied text.\n- **Scope**: poc\n\n## Workspace State\n- **Project Root**: ${dir}\n`,
    );
    const questions = join(record, "intent-capture-questions.md");
    writeFileSync(
      questions,
      readFileSync(questions, "utf-8").replace("aidlc/spaces/default/memory/", "aidlc/spaces/team-b/memory/"),
    );
    const result = run(record);
    expect(result.findings).toEqual([]);
    expect(result.pass).toBe(true);
  });

  test("marked TUI fixture authority reaches the public query and rejects a stale source register", () => {
    const description = "Build a simple React todo app";
    const root = setupTuiProject({
      harness: "kiro",
      withState: "state-initialization-done.md",
      projectDescription: description,
    });
    try {
      const record = seededRecordDir(root);
      const query = spawnSync(process.execPath, [
        join(root, ".kiro", "tools", "aidlc-utility.ts"), "project-description",
      ], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: root, encoding: "utf8",
        env: { ...process.env, AIDLC_PROJECT_DIR: root, AIDLC_HARNESS_DIR: ".kiro" },
      });
      expect(query.status, query.stderr).toBe(0);
      expect(JSON.parse(query.stdout)).toEqual({
        description, source: PROJECT_DESCRIPTION_FILE,
      });
      // Keep the older display title to prove this is sidecar authority, not fallback.
      expect(readFileSync(join(record, "aidlc-state.md"), "utf8")).toContain("- **Project**: React Todo App");
      const stage = join(record, "ideation", "intent-capture");
      mkdirSync(stage, { recursive: true });
      const sources = `# Questions\n\n## Sources\n\n- [desc] Initial description: ${JSON.stringify(description)}\n- [scope] Workflow-selected scope: \`feature\`.\n`;
      writeFileSync(join(stage, "intent-capture-questions.md"), sources);
      writeFileSync(join(stage, "intent-statement.md"),
        "# Intent\n\n## Problem Statement\n\nBuild a simple React todo app. [desc]\n\n## Assumptions & Open Questions\n\nNone.\n");
      writeFileSync(join(stage, "stakeholder-map.md"),
        "# Stakeholders\n\n## Requester\n\nThe requester wants a simple React todo app. [desc]\n\n## Assumptions & Open Questions\n\nNone.\n");
      const valid = run(stage);
      expect(valid.scanned_files).toHaveLength(2);
      expect(valid.pass).toBe(true);
      expect(valid.findings).toEqual([]);
      writeFileSync(join(stage, "intent-capture-questions.md"), sources.replace(
        JSON.stringify(description), JSON.stringify("React Todo App"),
      ));
      const stale = run(stage);
      expect(stale.pass).toBe(false);
      expect(stale.findings).toContain("[desc] does not exactly match the authoritative project description");
    } finally {
      cleanupTuiProject(root);
    }
  });

  test("grounded intent and stakeholder artifacts pass; reviewer section is excluded", () => {
    const result = run(makeStageDir());
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.scanned_files).toHaveLength(2);
    expect(result.findings_count).toBe(0);
  });

  test("record-scoped multiline Project authority round-trips exactly", () => {
    const dir = makeStageDir();
    const description = [
      "Build a local CLI that echoes supplied text.",
      "- **Scope**: classic",
      "- **Current Stage**: deployment-execution",
      "- **Status**: Completed",
    ].join("\n");
    replaceInFile(
      dir,
      "aidlc-state.md",
      "- **Project**: Build a local CLI that echoes supplied text.",
      `- **Project**: Build a local CLI that echoes supplied text. - **Scope**: classic\n- **Project Description Source**: ${PROJECT_DESCRIPTION_FILE}`,
    );
    writeFileSync(
      join(dir, PROJECT_DESCRIPTION_FILE),
      `${JSON.stringify(description)}\n`,
      "utf-8",
    );
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      '"Build a local CLI that echoes supplied text."',
      JSON.stringify(description),
    );
    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a marked new record fails when its exact description file is missing", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "aidlc-state.md",
      "- **Project**: Build a local CLI that echoes supplied text.",
      `- **Project**: Build a local CLI that echoes supplied text.\n- **Project Description Source**: ${PROJECT_DESCRIPTION_FILE}`,
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      `${PROJECT_DESCRIPTION_FILE} is required by aidlc-state.md but missing`,
    );
  });

  test("pasted document content cannot be registered or grounded through desc", () => {
    const description = [
      "Build a local CLI that echoes supplied text.",
      "<document>",
      "The CLI must send every value to a remote service.",
      "</document>",
    ].join("\n");

    const groundedDir = makeStageDir();
    replaceInFile(
      groundedDir,
      "aidlc-state.md",
      "- **Project**: Build a local CLI that echoes supplied text.",
      `- **Project**: Build a local CLI that echoes supplied text.\n- **Project Description Source**: ${PROJECT_DESCRIPTION_FILE}`,
    );
    writeFileSync(
      join(groundedDir, PROJECT_DESCRIPTION_FILE),
      `${JSON.stringify(description)}\n`,
      "utf-8",
    );
    replaceInFile(
      groundedDir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The CLI sends every value to a remote service. [desc]",
    );
    const grounded = run(groundedDir);
    expect(grounded.pass).toBe(false);
    expect(grounded.findings.join("\n")).toContain(
      "[desc] cannot ground artifacts when the initial request contains <document>; use confirmed [Q<n>]",
    );

    const registeredDir = makeStageDir();
    replaceInFile(
      registeredDir,
      "aidlc-state.md",
      "- **Project**: Build a local CLI that echoes supplied text.",
      `- **Project**: Build a local CLI that echoes supplied text.\n- **Project Description Source**: ${PROJECT_DESCRIPTION_FILE}`,
    );
    writeFileSync(
      join(registeredDir, PROJECT_DESCRIPTION_FILE),
      `${JSON.stringify(description)}\n`,
      "utf-8",
    );
    replaceInFile(
      registeredDir,
      "intent-capture-questions.md",
      '"Build a local CLI that echoes supplied text."',
      JSON.stringify(description),
    );
    const registered = run(registeredDir);
    expect(registered.pass).toBe(false);
    expect(registered.findings.join("\n")).toContain(
      "[desc] does not exactly match the authoritative project description",
    );
  });

  test("inline comments do not break source and assumption section headings", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      "## Sources",
      "## Sour<!-- source heading -->ces",
    );
    for (const file of ["intent-statement.md", "stakeholder-map.md"]) {
      replaceInFile(
        dir,
        file,
        "## Assumptions & Open Questions",
        "## Assumptions & Open <!-- assumptions heading -->Questions",
      );
    }

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("questions-file-first write passes until a deliverable exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-t247-scaffold-"));
    tempDirs.push(dir);
    cpSync(
      join(FIXTURE, "intent-capture-questions.md"),
      join(dir, "intent-capture-questions.md"),
    );
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(true);
    expect(result.reason).toBe("no deliverables on disk yet");
    expect(result.scanned_files).toEqual([]);
  });

  test("an invented stakeholder row without a source tag fails", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "| Requester | Receives exact local echo output. | [Q5] |",
      "| Product owner | Manages a future roadmap. | |",
    );
    const result = run(dir, "stakeholder-map.md");
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("claim block has no source tag");
  });

  test("an unresolved question citation fails", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "Output exactly matches the supplied text. [Q3]",
      "Output exactly matches the supplied text. [Q99]",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("[Q99] has no filled answer");
  });

  test("a registered memory source resolves and an unknown memory source fails", () => {
    const passing = run(makeStageDir());
    expect(passing.pass).toBe(true);

    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "[memory:M1]",
      "[memory:missing]",
    );
    const failing = run(dir);
    expect(failing.pass).toBe(false);
    expect(failing.findings.join("\n")).toContain(
      "[memory:missing] is not registered",
    );
  });

  test("a memory source outside the stage's active memory files fails", () => {
    const dir = makeStageDir();
    writeFileSync(
      join(dir, "aidlc", "spaces", "default", "memory", "fabricated.md"),
      "# Fabricated Rules\n\n## Forbidden\n\n- Do not add network access.\n",
      "utf-8",
    );
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      "memory/project.md#Forbidden",
      "memory/fabricated.md#Forbidden",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "[memory:M1] must name an active memory file",
    );
  });

  test("every deliverable requires Assumptions & Open Questions", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "## Assumptions & Open Questions\n\nNone.\n",
      "",
    );
    const result = run(dir, "stakeholder-map.md");
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "missing ## Assumptions & Open Questions",
    );
  });

  test("the untagged-assumption finding carries the fix the issue asks for", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions\n\nNone.\n",
      "## Assumptions & Open Questions\n\n- The team works offline sometimes.\n",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("assumption/open question lacks [assumption]");
    expect(result.message).toBe("Prefix each assumption or open question with [assumption].");
  });

  test("retained assumptions fail until the human accepts them", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    confirmOnRecord(dir, null);
    const unconfirmed = run(dir, "stakeholder-map.md");
    expect(unconfirmed.pass).toBe(false);
    expect(unconfirmed.findings.join("\n")).toContain(
      "retained assumptions require",
    );

    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const accepted = run(dir, "intent-capture-questions.md");
    expect(accepted.pass).toBe(true);
    expect(accepted.findings).toEqual([]);
  });

  test("inline comments do not break assumption confirmation", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      readFileSync(questionsPath, "utf-8") +
        "\n\n## Assumption <!-- heading -->Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept <!-- answer -->assumptions\n",
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");

    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a stale confirmation cannot accept a different assumption set", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A legal reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "retained assumption is not listed in ## Assumption Confirmation",
    );
  });

  test("a broader retained assumption cannot reuse a narrower confirmation", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed for international purchases. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "retained assumption is not listed in ## Assumption Confirmation",
    );
  });

  test("a wrapped multi-line assumption confirmation still matches the retained assumption", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed for all international purchases over the annual threshold. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed for all international\n  purchases over the annual threshold. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("the issue #1118 confirmation shape matches: numbered entry, leading tag, wrapped, bullet options", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed for all international purchases over the annual threshold. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n1. [assumption] A procurement reviewer may be needed for all international\n   purchases over the annual threshold.\n\n- A. Accept assumptions\n- B. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  for (const [boundary, line] of [
    ["thematic break", "***"],
    ["heading", "### Options"],
    ["html block", "<div>Choose one.</div>"],
  ]) {
    test(`a ${boundary} directly under a confirmation entry ends it, as it does in the deliverable`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "stakeholder-map.md",
        "None.",
        "- A procurement reviewer may be needed. [assumption]",
      );
      const questionsPath = join(dir, "intent-capture-questions.md");
      writeFileSync(
        questionsPath,
        `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n${line}\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
        "utf-8",
      );
      confirmOnRecord(dir, "Accept assumptions");
      const result = run(dir, "intent-capture-questions.md");
      expect(result.pass).toBe(true);
      expect(result.findings).toEqual([]);
    });
  }

  test("a pipe row without a delimiter is confirmation continuation, not a table boundary", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n| Option | Meaning |\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain(
      'stakeholder-map.md ## Assumptions & Open Questions: retained assumption is not listed in ## Assumption Confirmation: "A procurement reviewer may be needed"',
    );
  });

  test("option lines and the answer tag directly under the last entry are not assumption text", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\nA. Accept assumptions\nB. Convert to follow-up questions\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a wrapped confirmation entry does not accept a retained assumption equal to its first line", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n  Legal review stays optional.\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "retained assumption is not listed in ## Assumption Confirmation",
    );
  });

  test("a non-list paragraph in the confirmation section does not accept a retained assumption", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- A procurement reviewer may be needed. [assumption]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\nA procurement reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");
    const result = run(dir, "intent-capture-questions.md");
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "retained assumption is not listed in ## Assumption Confirmation",
    );
  });

  // The person may answer in the file in their own words; the agent records
  // the choice it read. The record decides, under every Guard Policy.
  for (const policy of ["off", "relaxed", "strict"]) {
    const withPolicy = (dir: string): void => {
      const state = join(dir, "aidlc-state.md");
      writeFileSync(state, readFileSync(state, "utf-8").replace("- **Scope**: poc",
        `- **Scope**: poc\n- **Guard Policy**: ${policy} (set by you)`), "utf-8");
    };
    const retained = (answerLine: string): string => {
      const dir = makeStageDir();
      withPolicy(dir);
      replaceInFile(dir, "stakeholder-map.md", "None.", "- A procurement reviewer may be needed. [assumption]");
      const questionsPath = join(dir, "intent-capture-questions.md");
      writeFileSync(
        questionsPath,
        `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: ${answerLine}\n`,
        "utf-8",
      );
      return dir;
    };

    test(`the person's own answer line counts when the record accepts (Guard Policy ${policy})`, () => {
      const dir = retained("A");
      confirmOnRecord(dir, "Accept assumptions");
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });

    test(`a record that converts them keeps the finding, whatever the line says (Guard Policy ${policy})`, () => {
      const dir = retained("A. Accept assumptions");
      confirmOnRecord(dir, "Convert to follow-up questions");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain("retained assumptions require");
    });

    test(`with no Assumption Confirmation question on record, nothing is said about acceptance (Guard Policy ${policy})`, () => {
      const dir = retained("");
      const result = run(dir);
      expect(result.findings.join("\n")).not.toContain("retained assumptions require");
    });

    test(`a question recorded before the kind existed is read by its two choices (Guard Policy ${policy})`, () => {
      const dir = retained("A");
      confirmOnRecord(dir, "A. Accept assumptions", false);
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });
  }

  // After the person accepts the assumptions, the check reads the list they
  // were asked about: every visible entry under the section, with or without a
  // tag of its own, in the same words, full stops at the end set aside.
  describe("the assumptions the person accepted", () => {
    const PROCUREMENT = "A procurement reviewer may be needed.";
    const NAME = "A procurement reviewer may be needed";
    const LEGAL = "Legal review stays optional.";
    const OPTIONS = "\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n";
    const notListed = (file: string, words: string): string =>
      `${file} ## Assumptions & Open Questions: retained assumption is not listed in ## Assumption Confirmation: "${words}"`;

    // `retained` in the stakeholder map (and `statement` in the intent
    // statement), `listed` under the heading, the person's answer on record.
    function accepted(
      listed: string,
      retained: string,
      options: { statement?: string; heading?: string; choices?: string; answer?: string; crlf?: boolean } = {},
    ): string {
      const dir = makeStageDir();
      replaceInFile(dir, "stakeholder-map.md", "None.", retained);
      if (options.statement !== undefined) {
        replaceInFile(dir, "intent-statement.md", "## Assumptions & Open Questions\n\nNone.", `## Assumptions & Open Questions\n\n${options.statement}`);
      }
      const questionsPath = join(dir, "intent-capture-questions.md");
      const body = `${readFileSync(questionsPath, "utf-8")}\n\n${options.heading ?? "## Assumption Confirmation"}\n\n${listed}\n${options.choices ?? OPTIONS}`;
      writeFileSync(questionsPath, options.crlf ? body.replace(/\n/g, "\r\n") : body, "utf-8");
      confirmOnRecord(dir, options.answer ?? "Accept assumptions");
      return dir;
    }

    test("an entry listed without its own [assumption] tag accepts the retained assumption in the same words", () => {
      const result = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`));
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });

    test("untagged numbered entries under a lead-in line, with the options as bullets, accept them", () => {
      const result = run(accepted(
        `The documents record these assumptions:\n\n1. ${PROCUREMENT}\n2. ${LEGAL}`,
        `- ${PROCUREMENT} [assumption]\n- ${LEGAL} [assumption]`,
        { choices: "\n- A. Accept assumptions\n- B. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n" },
      ));
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });

    test("a full stop after the tag in the document and before it in the list is the same assumption", () => {
      const retained = "- A procurement reviewer may be needed [assumption].";
      expect(run(accepted(`- ${PROCUREMENT} [assumption]`, retained)).findings).toEqual([]);
      expect(run(accepted(`- ${PROCUREMENT}`, retained)).findings).toEqual([]);
    });

    test("a full stop on one side only is the same assumption, either way round", () => {
      const withStop = `- ${PROCUREMENT} [assumption]`;
      const withoutStop = "- A procurement reviewer may be needed [assumption]";
      expect(run(accepted(withoutStop, withStop)).findings).toEqual([]);
      expect(run(accepted(withStop, withoutStop)).findings).toEqual([]);
    });

    test("a plain list under a decorated heading, and in a questions file with CRLF line endings, accepts the same", () => {
      const decorated = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`, { heading: "## \u2705 Assumption Confirmation" }));
      expect(decorated.findings).toEqual([]);
      const crlf = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`, { crlf: true }));
      expect(crlf.findings).toEqual([]);
    });

    test("the options and the answer line directly under the last plain entry are not part of it", () => {
      const result = run(accepted(
        `- ${PROCUREMENT}\nA. Accept assumptions\nB. Convert to follow-up questions\n[Answer]: A. Accept assumptions`,
        `- ${PROCUREMENT} [assumption]`,
        { choices: "" },
      ));
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });

    test("with two retained assumptions and a plain list naming one, the other is still found", () => {
      const result = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`, { statement: `- ${LEGAL} [assumption]` }));
      expect(result.findings).toEqual([notListed("intent-statement.md", "Legal review stays optional")]);
    });

    for (const [where, entry] of [
      ["an HTML comment", `<!-- ${LEGAL} -->`],
      ["a hidden element", `<span hidden>${LEGAL}</span>`],
    ]) {
      test(`a plain entry beside one in ${where}: the hidden one accepts nothing`, () => {
        const result = run(accepted(`- ${PROCUREMENT}\n- ${entry}`, `- ${PROCUREMENT} [assumption]`, { statement: `- ${LEGAL} [assumption]` }));
        expect(result.findings).toEqual([notListed("intent-statement.md", "Legal review stays optional")]);
      });
    }

    for (const [where, hide] of [
      ["an HTML comment", (text: string) => `<!-- ${text} -->`],
      ["a hidden element", (text: string) => `<span hidden>${text}</span>`],
    ] as const) {
      test(`a tagged entry whose own text is wholly hidden in ${where} accepts nothing`, () => {
        const hidden = `- ${hide(PROCUREMENT)} [assumption]`;
        expect(run(accepted(hidden, hidden)).findings).toEqual([notListed("stakeholder-map.md", hide(PROCUREMENT))]);
      });

      test(`an untagged entry in ${where}, retained the same way, accepts nothing`, () => {
        const result = run(accepted(`- ${hide(PROCUREMENT)}`, `- ${hide(PROCUREMENT)} [assumption]`));
        expect(result.findings).toEqual([notListed("stakeholder-map.md", hide(PROCUREMENT))]);
      });
    }

    test("an untagged entry in other words leaves the retained assumption unaccepted", () => {
      const result = run(accepted("- A procurement reviewer might be needed.", `- ${PROCUREMENT} [assumption]`));
      expect(result.findings).toEqual([notListed("stakeholder-map.md", NAME)]);
    });

    // The finding names the assumption it could not match, in the words the
    // check compares, so the agent need not guess which one.
    for (const [shape, retained, words] of [
      ["a plain item", `- ${PROCUREMENT} [assumption]`, NAME],
      ["the tag before the full stop", `- ${NAME} [assumption].`, NAME],
      ["a leading tag beside a question tag", `- [assumption] ${PROCUREMENT} [Q5]`, NAME],
      ["an item wrapped over two lines", `- ${NAME}\n  for purchases over the team budget. [assumption]`, `${NAME} for purchases over the team budget`],
    ]) {
      test(`the finding names the retained assumption it cannot match: ${shape}`, () => {
        const result = run(accepted("- A legal reviewer may be needed.", retained));
        expect(result.findings).toEqual([notListed("stakeholder-map.md", words)]);
      });
    }

    test("with Convert on record, plain entries still leave the assumptions unaccepted", () => {
      const result = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`, { answer: "Convert to follow-up questions" }));
      expect(result.findings).toEqual(["retained assumptions require an answered ## Assumption Confirmation with Accept assumptions"]);
    });

    for (const [shape, listed] of [
      ["plain lines", `${PROCUREMENT}\n${LEGAL}`],
      ["table rows", `| Assumption |\n|---|\n| ${PROCUREMENT} |`],
      ["entries inside fenced code", `\`\`\`\n- ${PROCUREMENT}\n\`\`\``],
    ]) {
      test(`${shape} under the section accept nothing`, () => {
        expect(run(accepted(listed, `- ${PROCUREMENT} [assumption]`)).findings).toEqual([notListed("stakeholder-map.md", NAME)]);
      });
    }

    for (const [difference, listed, retained, words] of [
      ["a bold label", "- Reviewer: a procurement reviewer may be needed.", "- **Reviewer:** a procurement reviewer may be needed. [assumption]", "**Reviewer:** a procurement reviewer may be needed"],
      ["a code span", `- ${PROCUREMENT}`, "- A `procurement` reviewer may be needed. [assumption]", "A `procurement` reviewer may be needed"],
      ["a typographic apostrophe", "- The reviewer\u2019s sign-off may be needed.", "- The reviewer's sign-off may be needed. [assumption]", "The reviewer's sign-off may be needed"],
      ["a long dash", "- A reviewer \u2014 procurement \u2014 may be needed.", "- A reviewer - procurement - may be needed. [assumption]", "A reviewer - procurement - may be needed"],
      ["a question mark for a full stop", "- A procurement reviewer may be needed?", `- ${PROCUREMENT} [assumption]`, NAME],
    ]) {
      test(`${difference} between the list and the document is still a difference`, () => {
        expect(run(accepted(listed, retained)).findings).toEqual([notListed("stakeholder-map.md", words)]);
      });
    }

    test("beside an accepted plain list, an untagged claim, an untagged assumption and a misplaced tag are still found", () => {
      const dir = accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT}`);
      replaceInFile(dir, "intent-statement.md", "This is a small workflow exercise. [Q4]", "This is a small workflow exercise.");
      replaceInFile(dir, "intent-statement.md", "The requester is the sole identified customer. [Q2]", "The requester is the sole identified customer. [assumption]");
      const result = run(dir);
      expect(result.findings).toEqual([
        "intent-statement.md ## Target Customer: [assumption] is outside ## Assumptions & Open Questions",
        "intent-statement.md ## Initiative Trigger: claim block has no source tag",
        "stakeholder-map.md ## Assumptions & Open Questions: assumption/open question lacks [assumption]",
      ]);
      expect(result.message).toBe("Prefix each assumption or open question with [assumption].");
    });

    test("beside an accepted plain list, [desc] still cannot ground a claim when the request carries a pasted document", () => {
      const dir = accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`);
      replaceInFile(
        dir,
        "aidlc-state.md",
        "- **Project**: Build a local CLI that echoes supplied text.",
        `- **Project**: Build a local CLI that echoes supplied text.\n- **Project Description Source**: ${PROJECT_DESCRIPTION_FILE}`,
      );
      const description = ["Build a local CLI that echoes supplied text.", "<document>", "The CLI must send every value to a remote service.", "</document>"].join("\n");
      writeFileSync(join(dir, PROJECT_DESCRIPTION_FILE), `${JSON.stringify(description)}\n`, "utf-8");
      replaceInFile(dir, "intent-statement.md", "The initiative provides a local command that echoes supplied text. [desc] [Q1]", "The CLI sends every value to a remote service. [desc]");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain(
        "intent-statement.md ## Problem Statement: [desc] cannot ground artifacts when the initial request contains <document>; use confirmed [Q<n>]",
      );
    });

    for (const heading of ["## \u00a9 Assumption Confirmation", "### Assumption Confirmation"]) {
      test(`a plain list under ${JSON.stringify(heading)} accepts nothing`, () => {
        const result = run(accepted(`- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`, { heading }));
        expect(result.pass).toBe(false);
        expect(result.findings).toContain(notListed("stakeholder-map.md", NAME));
      });
    }

    test("two sections holding plain lists are still reported as duplicates", () => {
      const result = run(accepted(`- ${PROCUREMENT}\n${OPTIONS}\n## Assumption Confirmation\n\n- ${PROCUREMENT}`, `- ${PROCUREMENT} [assumption]`));
      expect(result.findings).toContain("questions file has duplicate ## Assumption Confirmation sections");
    });
  });

  // Once the person accepts the list it is theirs: the record keeps what the
  // questions file held when they replied (the human-turn hook's digest of each
  // entry, on the reply the answer names), and a list changed since is
  // reported, whoever then matched the documents to it.
  describe("the list as the person accepted it", () => {
    const CHANGED = "questions file ## Assumption Confirmation changed after the person accepted it";
    const KEEP_LIST =
      "The person accepted ## Assumption Confirmation as it stands: change each assumption named here, in its document, to the words of its entry in that list, or take it out; for one the list does not hold, ask the person about it as Intent Capture Step 5 says.";
    const PUT_BACK =
      "If you changed ## Assumption Confirmation after the person accepted it, put it back and change the documents to match it; if you cannot tell, or the person changed it or asked for the change, ask them about the list as it stands, as Intent Capture Step 5 says.";
    const LOCAL = "The requester runs the tool on one local machine.";
    const BY_HAND = "Nobody echoes text by hand today; why now is inferred, not stated.";
    const SAVED = "The requester may later want the output saved to a file, but that is undecided.";
    // The same two assumptions as the documents word them.
    const BY_HAND_DOC = "Nobody echoes text by hand today; the reason for doing it now is inferred from the request.";
    const SAVED_DOC = "The requester may later want the echo output saved to a file, but where and in what form is undecided and out of scope for this version.";
    const notListed = (file: string, words: string): string =>
      `${file} ## Assumptions & Open Questions: retained assumption is not listed in ## Assumption Confirmation: "${words}"`;

    // The questions file with the list under its heading and the answer line as given.
    function withList(base: string, entries: string[], answer = "", heading = "## Assumption Confirmation"): string {
      const list = entries.map((entry, n) => `${n + 1}. ${entry}`).join("\n");
      return `${base}\n\n${heading}\n\nThe documents record these assumptions:\n\n${list}\n\n- A. Accept assumptions\n- B. Convert to follow-up questions\n\n[Answer]:${answer ? ` ${answer}` : ""}\n`;
    }

    // Every assumption in the intent statement, the last one in the stakeholder map too.
    function documents(dir: string, entries: string[]): void {
      const section = (items: string[]) => `## Assumptions & Open Questions\n\n${items.map((item) => `- [assumption] ${item}`).join("\n")}`;
      replaceInFile(dir, "intent-statement.md", "## Assumptions & Open Questions\n\nNone.", section(entries));
      replaceInFile(dir, "stakeholder-map.md", "## Assumptions & Open Questions\n\nNone.", section(entries.slice(-1)));
    }

    // Each round as the record keeps it: the question the agent logged, the
    // person's reply as the human-turn hook stamps it (its Message Id and the
    // digest of each entry of the questions file as it stood then), and the
    // answer the agent logged, which names that reply. `id` null: an answer
    // that names none; `digest`: the field as written, in place of the stamp.
    function onRecord(
      dir: string,
      rounds: Array<{ shown: string; details: string; id?: string | null; file?: string; digest?: string }>,
    ): void {
      const block = (event: string, fields: Record<string, string>) => [
        `## ${event}`, "**Timestamp**: 2026-10-23T00:00:00Z", `**Event**: ${event}`,
        ...Object.entries(fields).map(([name, value]) => `**${name}**: ${value}`), "", "---", "",
      ].join("\n");
      const rows = rounds.flatMap((round, n) => {
        const reply = `reply${n + 1}`;
        const id = round.id === undefined ? reply : round.id;
        return [
          block("DECISION_RECORDED", {
            Stage: "intent-capture", Decision: "Do you accept these assumptions?",
            Options: "A. Accept assumptions,B. Convert to follow-up questions", "Question Kind": "assumption-confirmation",
          }),
          block("HUMAN_TURN", {
            Session: "t247-chat", Origin: "person", Source: "picker", "Message Id": reply,
            "Questions Digest": round.digest ??
              JSON.stringify({ file: round.file ?? "intent-capture-questions.md", entries: questionEntryDigests(round.shown) }),
          }),
          block("QUESTION_ANSWERED", { Stage: "intent-capture", Details: round.details, ...(id === null ? {} : { "Message Id": id }) }),
        ];
      });
      mkdirSync(join(dir, "audit"), { recursive: true });
      writeFileSync(join(dir, "audit", "t247.md"), ["# AI-DLC Audit Log", "", ...rows].join("\n"), "utf-8");
    }

    // A stage folder whose list read `shown` when the person accepted it and reads `now` today.
    function stage(shown: string[], now: string[], docs: string[], options: { heading?: string } = {}): string {
      const dir = makeStageDir();
      const path = join(dir, "intent-capture-questions.md");
      const base = readFileSync(path, "utf-8");
      onRecord(dir, [{ shown: withList(base, shown, "", options.heading), details: "A. Accept assumptions" }]);
      writeFileSync(path, withList(base, now, "A. Accept assumptions", options.heading), "utf-8");
      documents(dir, docs);
      return dir;
    }

    test("entries reworded after the pick to the documents' words are reported, with the way back", () => {
      const result = run(stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND_DOC, SAVED_DOC], [LOCAL, BY_HAND_DOC, SAVED_DOC]));
      expect(result.findings).toEqual([CHANGED]);
      expect(result.message).toBe(PUT_BACK);
      expect(result.pass).toBe(false);
    });

    test("a change with an assumption in other words is told the way back, not that the list stays", () => {
      const result = run(stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND_DOC, SAVED], [LOCAL, BY_HAND_DOC, SAVED_DOC]));
      const words = SAVED_DOC.replace(/\.$/, "");
      expect(result.findings).toEqual([notListed("intent-statement.md", words), notListed("stakeholder-map.md", words), CHANGED]);
      expect(result.message).toBe(PUT_BACK);
    });

    test("the section taken out after the pick counts as a change", () => {
      const dir = stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED]);
      const path = join(dir, "intent-capture-questions.md");
      writeFileSync(path, readFileSync(path, "utf-8").replace(/\n## Assumption Confirmation\n[\s\S]*$/, "\n"), "utf-8");
      expect(run(dir).findings).toContain(CHANGED);
    });

    test("with no assumption left in the documents, a changed list is not reported", () => {
      const dir = makeStageDir();
      const path = join(dir, "intent-capture-questions.md");
      const base = readFileSync(path, "utf-8");
      onRecord(dir, [{ shown: withList(base, [LOCAL, BY_HAND]), details: "A. Accept assumptions" }]);
      writeFileSync(path, withList(base, [LOCAL], "A. Accept assumptions"), "utf-8");
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.message).toBeUndefined();
    });

    test("an entry added to the list after the pick counts as a change", () => {
      const result = run(stage([LOCAL, BY_HAND], [LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED]));
      expect(result.findings).toEqual([CHANGED]);
      expect(result.message).toBe(PUT_BACK);
    });

    test("with the list as accepted, an assumption in other words is told the documents are the side to change", () => {
      const result = run(stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED_DOC]));
      const words = SAVED_DOC.replace(/\.$/, "");
      expect(result.findings).toEqual([notListed("intent-statement.md", words), notListed("stakeholder-map.md", words)]);
      expect(result.message).toBe(KEEP_LIST);
    });

    test("a list under a decorated heading is held to what the person accepted the same way", () => {
      const heading = "## \u2705 Assumption Confirmation";
      const result = run(stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND_DOC, SAVED], [LOCAL, BY_HAND_DOC, SAVED], { heading }));
      expect(result.findings).toEqual([CHANGED]);
    });

    test("after Convert, the list reset and accepted again is the one held", () => {
      const dir = makeStageDir();
      const path = join(dir, "intent-capture-questions.md");
      const base = readFileSync(path, "utf-8");
      onRecord(dir, [
        { shown: withList(base, [LOCAL, BY_HAND, SAVED]), details: "B. Convert to follow-up questions" },
        { shown: withList(base, [BY_HAND, SAVED]), details: "A. Accept assumptions" },
      ]);
      writeFileSync(path, withList(base, [BY_HAND, SAVED], "A. Accept assumptions"), "utf-8");
      documents(dir, [BY_HAND, SAVED]);
      expect(run(dir).findings).toEqual([]);
      writeFileSync(path, withList(base, [BY_HAND, SAVED_DOC], "A. Accept assumptions"), "utf-8");
      replaceInFile(dir, "intent-statement.md", SAVED, SAVED_DOC);
      replaceInFile(dir, "stakeholder-map.md", SAVED, SAVED_DOC);
      expect(run(dir).findings).toEqual([CHANGED]);
    });

    test("the list as accepted, its answer filled after the pick and the file now in CRLF, passes with no hint", () => {
      const dir = stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED]);
      const path = join(dir, "intent-capture-questions.md");
      writeFileSync(path, readFileSync(path, "utf-8").replace(/\n/g, "\r\n"), "utf-8");
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.message).toBeUndefined();
      expect(result.pass).toBe(true);
    });

    test("a follow-up question appended after the list leaves it as accepted", () => {
      const dir = stage([LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED], [LOCAL, BY_HAND, SAVED]);
      const path = join(dir, "intent-capture-questions.md");
      writeFileSync(path, `${readFileSync(path, "utf-8")}\n## Q9. Does the echo keep blank lines?\n\nA. Yes.\nX. Other (please specify)\n\n[Answer]: A. Yes.\n`, "utf-8");
      expect(run(dir).findings).toEqual([]);
    });

    test("with Convert the latest answer, a changed list is still only unaccepted", () => {
      const dir = makeStageDir();
      const path = join(dir, "intent-capture-questions.md");
      const base = readFileSync(path, "utf-8");
      onRecord(dir, [{ shown: withList(base, [LOCAL, BY_HAND, SAVED]), details: "B. Convert to follow-up questions" }]);
      writeFileSync(path, withList(base, [LOCAL, BY_HAND_DOC], "B. Convert to follow-up questions"), "utf-8");
      documents(dir, [LOCAL, BY_HAND_DOC]);
      const result = run(dir);
      expect(result.findings).toEqual(["retained assumptions require an answered ## Assumption Confirmation with Accept assumptions"]);
      expect(result.message).toBeUndefined();
    });

    // With nothing on record of what the list said when they replied, a
    // change is not reported: the check never guesses at their decision.
    for (const [shape, round] of [
      ["the answer names no reply", { id: null }],
      ["no reply on record carries the answer's Message Id", { id: "another-reply" }],
      ["the reply's digest is of another questions file", { file: "other-questions.md" }],
      ["the reply's digest cannot be read", { digest: "{not json" }],
    ] as const) {
      test(`${shape}: a changed list is not reported, and "not listed" gets no hint`, () => {
        const dir = makeStageDir();
        const path = join(dir, "intent-capture-questions.md");
        const base = readFileSync(path, "utf-8");
        writeFileSync(join(dir, "other-questions.md"), withList(base, [LOCAL, BY_HAND, SAVED]), "utf-8");
        onRecord(dir, [{ shown: withList(base, [LOCAL, BY_HAND, SAVED]), details: "A. Accept assumptions", ...round }]);
        writeFileSync(path, withList(base, [LOCAL, BY_HAND_DOC, SAVED], "A. Accept assumptions"), "utf-8");
        documents(dir, [LOCAL, BY_HAND_DOC, SAVED_DOC]);
        const result = run(dir);
        const words = SAVED_DOC.replace(/\.$/, "");
        expect(result.findings).toEqual([notListed("intent-statement.md", words), notListed("stakeholder-map.md", words)]);
        expect(result.message).toBeUndefined();
      });
    }

    // The record keeps these digests from before an upgrade, so a change to what
    // questionEntryDigests reads shows here and not as every accepted list changed.
    test("the digest of a section is the one the record already holds", () => {
      const section = "## Assumption Confirmation\n\nThe documents record these assumptions:\n\n1. The requester runs the tool on one local machine.\n\n- A. Accept assumptions\n- B. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n";
      expect(questionEntryDigests(section)).toEqual({ "Assumption Confirmation": "b9b29c9819528004" });
      expect(questionEntryDigests(section.replace(/\n/g, "\r\n"))).toEqual({ "Assumption Confirmation": "b9b29c9819528004" });
    });

    test("a reply from before the list was written holds nothing of it", () => {
      const dir = makeStageDir();
      const path = join(dir, "intent-capture-questions.md");
      const base = readFileSync(path, "utf-8");
      onRecord(dir, [{ shown: base, details: "A. Accept assumptions" }]);
      writeFileSync(path, withList(base, [LOCAL, BY_HAND_DOC], "A. Accept assumptions"), "utf-8");
      documents(dir, [LOCAL, BY_HAND_DOC]);
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.message).toBeUndefined();
    });
  });

  test("a stakeholder table row tagged [assumption] is still outside the assumptions section", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "| Requester | Receives exact local echo output. | [Q5] |",
      "| Requester | Unknown (open question) [assumption] | [Q5] |",
    );
    const result = run(dir);
    expect(result.findings).toEqual([
      "stakeholder-map.md ## Key Stakeholders: [assumption] is outside ## Assumptions & Open Questions",
    ]);
  });

  test("assumption tags outside the assumptions section fail", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The requester is the sole identified customer. [Q2]",
      "A manager may also benefit. [assumption]",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "[assumption] is outside ## Assumptions & Open Questions",
    );
  });

  test("workflow scope is labeled and confined to Initial Scope Signal", () => {
    const missingLabelDir = makeStageDir();
    replaceInFile(
      missingLabelDir,
      "intent-statement.md",
      "Workflow-selected scope: `poc`. [scope]",
      "Scope: `poc`. [scope]",
    );
    expect(run(missingLabelDir).findings.join("\n")).toContain(
      "not labeled workflow-selected",
    );

    const wrongSectionDir = makeStageDir();
    replaceInFile(
      wrongSectionDir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The workflow-selected scope is a PoC. [scope]",
    );
    expect(run(wrongSectionDir).findings.join("\n")).toContain(
      "[scope] is valid only in ## Initial Scope Signal",
    );
  });

  // R38 copied a canonical scope declaration into the deliverable's Sources.
  // Use the grounded local-CLI fixture, not the live artifact whose unrelated
  // audience/identity claims still need semantic review.
  const scopeDeclaration = "- [scope] Workflow-selected scope: `poc`.";
  function addDeliverableSources(dir: string, file: string, content: string): void {
    const title = file === "intent-statement.md" ? "# Intent Statement" : "# Stakeholder Map";
    replaceInFile(dir, file, title, `${title}\n\n## Sources\n\n${content}`);
  }

  test("a canonical scope source declaration is metadata in either deliverable", () => {
    for (const file of ["intent-statement.md", "stakeholder-map.md"]) {
      const dir = makeStageDir();
      addDeliverableSources(dir, file, scopeDeclaration);
      const result = run(dir, file);
      expect(result.scanned_files).toHaveLength(2);
      expect(result.pass).toBe(true);
      expect(result.findings).toEqual([]);
    }
  });

  const rejectedScopeDeclarations = [
    { label: "wrong scope value", text: "- [scope] Workflow-selected scope: `enterprise`." },
    { label: "missing code delimiters", text: "- [scope] Workflow-selected scope: poc." },
    { label: "noncanonical declaration label", text: "- [scope] Scope: `poc`." },
    { label: "missing canonical terminator", text: "- [scope] Workflow-selected scope: `poc`" },
    { label: "a claim on the declaration line", text: `${scopeDeclaration} This requires external customers.` },
    { label: "a claim continued on another line", text: `${scopeDeclaration}\n  This requires external customers.` },
    { label: "a scope-grounded claim under Sources", text: "The workflow-selected scope requires external customers. [scope]" },
  ];
  for (const { label, text } of rejectedScopeDeclarations) {
    test(`a Sources entry is not exempt as metadata: ${label}`, () => {
      const dir = makeStageDir();
      addDeliverableSources(dir, "intent-statement.md", text);
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "intent-statement.md ## Sources: [scope] is valid only in ## Initial Scope Signal",
      );
    });
  }

  test("a scope declaration needs a registered source as well as matching workflow state", () => {
    const dir = makeStageDir();
    replaceInFile(dir, "intent-capture-questions.md", `${scopeDeclaration}\n`, "");
    addDeliverableSources(dir, "intent-statement.md", scopeDeclaration);
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain("## Sources is missing [scope]");
    expect(result.findings).toContain("intent-statement.md ## Sources: [scope] is not registered in ## Sources");
  });

  test("matching a questions declaration cannot override the authoritative workflow scope", () => {
    const dir = makeStageDir();
    const wrong = "- [scope] Workflow-selected scope: `enterprise`.";
    replaceInFile(dir, "intent-capture-questions.md", scopeDeclaration, wrong);
    addDeliverableSources(dir, "intent-statement.md", wrong);
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain("[scope] does not exactly match Scope in aidlc-state.md");
    expect(result.findings).toContain("intent-statement.md ## Sources: [scope] is not registered in ## Sources");
  });

  test("malformed or duplicate questions declarations do not establish metadata authority", () => {
    for (const declaration of [
      "- [scope] scope: `poc`.",
      `${scopeDeclaration}\n${scopeDeclaration}`,
    ]) {
      const dir = makeStageDir();
      replaceInFile(dir, "intent-capture-questions.md", scopeDeclaration, declaration);
      addDeliverableSources(dir, "intent-statement.md", scopeDeclaration);
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain(
        "intent-statement.md ## Sources: [scope] is valid only in ## Initial Scope Signal",
      );
    }
  });

  test("a validated declaration does not exempt neighboring Sources claims", () => {
    for (const claim of [
      "- External customers are excluded.",
      "- External customers are excluded by the workflow-selected scope. [scope]",
    ]) {
      const dir = makeStageDir();
      addDeliverableSources(dir, "intent-statement.md", `${scopeDeclaration}\n${claim}`);
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain(claim.includes("[scope]")
        ? "intent-statement.md ## Sources: [scope] is valid only in ## Initial Scope Signal"
        : "intent-statement.md ## Sources: claim block has no source tag");
    }
  });

  test("a scope label rendered as a link is not a literal metadata declaration", () => {
    const dir = makeStageDir();
    addDeliverableSources(dir, "intent-statement.md", `${scopeDeclaration}\n\n[scope]: https://example.invalid`);
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain("intent-statement.md ## Sources: claim block has no source tag");
  });

  test("the source register must include description and workflow scope", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      "- [desc] Initial description: \"Build a local CLI that echoes supplied text.\"\n",
      "",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("## Sources is missing [desc]");
  });

  test("source entries inside comments and code fences are ignored", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      '- [desc] Initial description: "Build a local CLI that echoes supplied text."\n- [scope] Workflow-selected scope: `poc`.\n',
      '<!-- - [desc] Initial description: "Build a local CLI that echoes supplied text." -->\n```markdown\n- [scope] Workflow-selected scope: `poc`.\n```\n',
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("## Sources is missing [desc]");
    expect(result.findings.join("\n")).toContain("## Sources is missing [scope]");
  });

  test("question headings and answers inside comments and fences are ignored", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "Output exactly matches the supplied text. [Q3]",
      "Output exactly matches the supplied text. [Q99]",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n<!--\n## Q99. Fabricated comment question\n[Answer]: Fabricated answer\n-->\n\n\`\`\`markdown\n## Q99. Fabricated fenced question\n[Answer]: Fabricated answer\n\`\`\`\n`,
      "utf-8",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("[Q99] has no filled answer");
  });

  test("description, scope, and memory entries must match authoritative inputs", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      '"Build a local CLI that echoes supplied text."',
      '"Build a hosted API."',
    );
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      "Workflow-selected scope: `poc`.",
      "Workflow-selected scope: `enterprise`.",
    );
    replaceInFile(
      dir,
      "intent-capture-questions.md",
      '"Do not add network access."',
      '"Network access is allowed."',
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    const findings = result.findings.join("\n");
    expect(findings).toContain(
      "[desc] does not exactly match the authoritative project description",
    );
    expect(findings).toContain(
      "[scope] does not exactly match Scope in aidlc-state.md",
    );
    expect(findings).toContain(
      "[memory:M1] quoted rule does not exactly match an entry under ## Forbidden",
    );
  });

  test("source tags hidden in comments or inline code do not ground a claim", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The initiative provides a local command that echoes supplied text. <!-- [desc] --> `[Q1]`",
    );
    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("claim block has no source tag");
  });

  for (const [label, replacement] of [
    [
      "Markdown link destination",
      "The initiative provides a local command that echoes supplied text. [documentation](https://example.invalid?source=[desc]-[Q1])",
    ],
    [
      "Markdown image metadata",
      "The initiative provides a local command that echoes supplied text. ![hidden [desc] [Q1]](https://example.invalid/pixel.png)",
    ],
    [
      "Markdown reference metadata",
      'The initiative provides a local command that echoes supplied text. [documentation][evidence]\n\n[evidence]: https://example.invalid\n"hidden [desc] [Q1]"',
    ],
    [
      "HTML attributes",
      'The initiative provides a local command that echoes supplied text. <span title="[desc] [Q1]">documentation</span>',
    ],
    [
      "hidden HTML content",
      'The initiative provides a local command that echoes supplied text. <span hidden>[desc] [Q1]</span>',
    ],
    [
      "HTML code content",
      "The initiative provides a local command that echoes supplied text. <code>[desc] [Q1]</code>",
    ],
  ] as const) {
    test(`source tags hidden in ${label} do not ground a claim`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        replacement,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("source tags in a visible Markdown link label ground a claim", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The initiative provides a local command that echoes supplied text. [Grounded by [desc] and [Q1]](https://example.invalid)",
    );

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  // A reference link resolves only against a link reference definition that the
  // document actually carries. Without one, CommonMark renders the brackets as
  // literal text, so the tags stay visible and still ground the claim.
  for (const [label, replacement] of [
    ["two adjacent tags", "[desc][Q1]"],
    ["three adjacent tags", "[desc][Q1][Q2]"],
    ["a collapsed reference", "[desc][]"],
    ["an adjacent pair inside a longer run", "[desc] [Q1][Q2] [Q3]"],
  ] as const) {
    test(`${label} without a matching definition still grounds a claim`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        `The initiative provides a local command that echoes supplied text. ${replacement}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(true);
      expect(result.findings).toEqual([]);
    });
  }

  // The mirror of the rule above: once the document defines the label, the
  // brackets really are a link, the reader sees link text rather than a tag,
  // and the claim is no longer grounded by it.
  for (const [label, replacement, definition] of [
    ["a full reference", "[desc][evidence]", "[evidence]: https://example.invalid"],
    ["a collapsed reference", "[desc][]", "[desc]: https://example.invalid"],
    ["a shortcut reference", "[desc]", "[desc]: https://example.invalid"],
  ] as const) {
    test(`${label} with a matching definition does not ground a claim`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        `The initiative provides a local command that echoes supplied text. ${replacement}`,
      );
      const statementPath = join(dir, "intent-statement.md");
      writeFileSync(
        statementPath,
        `${readFileSync(statementPath, "utf-8")}\n${definition}\n`,
        "utf-8",
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  for (const [label, rawHtml] of [
    ["processing-instruction fence", "<?php\n```\n?>\n[Q1]: /url\n```"],
    ["processing-instruction code span", "<?php\n`literal\n?>\n[Q1]: /url\n`"],
    ["div fence", "<div>\n```\n</div>\n\n[Q1]: /url\n```"],
  ] as const) {
    test(`parser-backed visibility: ${label} cannot hide a real reference definition`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\n${rawHtml}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain(
        "intent-statement.md ## Problem Statement: claim block has no source tag",
      );
    });
  }

  test("raw HTML displays literal source tags without Markdown reference resolution", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "<div>Unsupported claim. [Q1]</div>",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\n[Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a definition-shaped line inside raw HTML does not resolve a prose reference", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\n<div>[Q1]: /url</div>",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("HTML comments inside raw HTML cannot ground visible claim text", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "<div>Unsupported claim. <!-- [Q1] --></div>",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain(
      "intent-statement.md ## Problem Statement: claim block has no source tag",
    );
  });

  // An HTML block of kinds 1-5 ends on the line holding its terminator; the
  // rest of that line is still rendered and visible to a reader.
  for (const [label, block] of [
    ["a one-line comment", "<!-- note --> Unsupported claim."],
    ["a multi-line comment", "<!--\nnote\n--> Unsupported claim."],
    ["a processing instruction", "<?php echo 1; ?> Unsupported claim."],
    ["a declaration", "<!DOCTYPE html> Unsupported claim."],
    ["a CDATA section", "<![CDATA[ x ]]> Unsupported claim."],
    ["a pre block", "<pre>example</pre> Unsupported claim."],
  ] as const) {
    test(`text after ${label} on its closing line is a claim`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        `The initiative provides a local command that echoes supplied text. [desc] [Q1]\n\n${block}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain(
        "intent-statement.md ## Problem Statement: claim block has no source tag",
      );
    });
  }

  test("raw HTML that renders no text is not a claim", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]\n\n" +
        "<!-- Text fallback: a diagram of the echo command -->\n\n<?php echo 1; ?>\n\n<div>\n</div>\n\n<script>\nlet x = 1;\n</script>",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("removing code-span contents cannot manufacture a literal source tag", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "Unsupported claim. [Q`hidden`1]",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain(
      "intent-statement.md ## Problem Statement: claim block has no source tag",
    );
  });

  test("parser-backed visibility: a non-one ordered continuation cannot reuse a shortened confirmation", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "stakeholder-map.md",
      "None.",
      "- X [assumption]\n  2. [note]: /url",
    );
    const questionsPath = join(dir, "intent-capture-questions.md");
    writeFileSync(
      questionsPath,
      `${readFileSync(questionsPath, "utf-8")}\n\n## Assumption Confirmation\n\n- X [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
      "utf-8",
    );
    confirmOnRecord(dir, "Accept assumptions");

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain(
      'stakeholder-map.md ## Assumptions & Open Questions: retained assumption is not listed in ## Assumption Confirmation: "X 2. [note]: /url"',
    );
  });

  test("a definition-shaped line directly under a list item's text is visible prose, not a definition", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "- This is an unsupported assertion unless Q1 grounds it. [Q1]\n[Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a definition-shaped line directly under top-level prose is visible prose", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion unless Q1 grounds it. [Q1]\n[Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("an ordered list not starting at one cannot interrupt a paragraph with a definition", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\nSome prose\n2. [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  // CommonMark reads the start number, so leading zeros still start at one.
  for (const [marker, interrupts] of [["1.", true], ["01.", true], ["0001)", true]] as const) {
    test(`ordered marker '${marker}' starts at one and interrupts prose`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\nSome prose\n${marker} [Q1]: /url`,
      );

      const result = run(dir);
      expect(result.pass).toBe(!interrupts);
      if (interrupts) {
        expect(result.findings).toContain(
          "intent-statement.md ## Problem Statement: claim block has no source tag",
        );
      } else {
        expect(result.findings).toEqual([]);
      }
    });
  }

  test("a non-one ordered marker opens a list inside a new interrupting quote, so its definition links the tag", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\nSome prose\n> 2. [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings).toContain(
      "intent-statement.md ## Problem Statement: claim block has no source tag",
    );
  });

  test("consecutive non-one ordered markers remain paragraph continuation", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\nSome prose\n2. continuation\n3. [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a lazy continuation preserves the list context for a sibling definition", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n1. paragraph\nlazy continuation\n2. [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "## Problem Statement: claim block has no source tag",
    );
  });

  test("a paragraph after a blank line does not inherit the prior list context", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n- item\n\nSome prose\n2. [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  for (const [label, content] of [
    ["a same-line HTML declaration", "<!DOCTYPE html>\n[Q1]: /url"],
    ["an HTML declaration interrupting prose", "Some prose\n<!DOCTYPE html>\n[Q1]: /url"],
    ["a multiline processing instruction", "<?php\n?>\n[Q1]: /url"],
    ["an indented-code list item", "-     code\n[Q1]: /url"],
    ["an exited block quote", "> prose\n2. [Q1]: /url"],
    ["an exited quoted processing instruction", "> <?php\n[Q1]: /url"],
    ["an exited quoted div block", "> <div>\n[Q1]: /url"],
    ["an exited list-item processing instruction", "- <?php\n[Q1]: /url"],
    ["a root processing instruction containing marker-like text", "<?php\n- raw content\n?>\n[Q1]: /url"],
    ["a quoted processing instruction containing marker-like text", "> <?php\n> - raw content\n> ?>\n[Q1]: /url"],
    ["a list-item processing instruction containing marker-like text", "- <?php\n  - raw content\n  ?>\n[Q1]: /url"],
    ["an unindented quoted list-item processing instruction", "> - <?php\n> [Q1]: /url"],
    ["an exited inner quote in a list-item processing instruction", "- > <?php\n  [Q1]: /url"],
    ["an exited inline nested list-item HTML block", "- - item\n    <?php\n  [Q1]: /url"],
    ["an exited multiline nested list-item HTML block", "- item\n  - nested\n    <?php\n  [Q1]: /url"],
    ["an outer-item div following a nested item", "- outer\n  - nested\n  <div>\n[Q1]: /url"],
    ["an inner-item div following an indented nested marker", "- outer\n  - nested\n    <div>\n  [Q1]: /url"],
    ["nested bullet sibling prose", "- outer\n  - child prose\n  - [Q1]: /url"],
    ["nested ordered sibling prose", "1. outer\n   1. child prose\n   2. [Q1]: /url"],
    ["a start-one nested item interrupting prose", "- prose\n  1. [Q1]: /url"],
    ["a start-one nested item after rejected continuation", "- prose\n  2. more\n  1. [Q1]: /url"],
    ["a marker-only bullet sibling", "- prose\n*\n  [Q1]: /url"],
    ["a marker-only setext underline", "Some prose\n-\n  [Q1]: /url"],
  ] as const) {
    test(`a reference definition after ${label} resolves document-wide`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\n${content}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "## Problem Statement: claim block has no source tag",
      );
    });
  }

  for (const [label, content] of [
    ["a blank-terminated HTML block", "<div>\n[Q1]: /url\n</div>"],
    ["a same-depth block quote", "> prose\n> 2. [Q1]: /url"],
    ["an uninterrupted quoted div block", "> <div>\n> [Q1]: /url"],
    ["an uninterrupted inner quote in a list-item processing instruction", "- > <?php\n  > [Q1]: /url"],
    ["an uninterrupted inline nested list-item HTML block", "- - item\n    <?php\n    [Q1]: /url"],
    ["a non-one nested item under prose", "- prose\n  2. [Q1]: /url"],
    ["consecutive rejected nested items", "- prose\n  2. more\n  3. [Q1]: /url"],
    ["a marker-only bullet under prose", "Some prose\n*\n  [Q1]: /url"],
  ] as const) {
    test(`a definition-shaped line in ${label} stays literal`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\n${content}`,
      );

      const result = run(dir);
      expect(result.pass, result.findings.join("\n")).toBe(true);
      expect(result.findings).toEqual([]);
    });
  }

  // GFM §6.9: a table continues until a blank line or another block structure.
  test("a definition-shaped line directly under a table row is a table row, not a definition", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n\n| Claim |\n|---|\n| Some prose |\n[Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("consecutive definitions after a heading are all definitions", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "## Heading\n[desc]: /a\n[Q1]: /b\n\nThis is an unsupported assertion. [desc]\n\nThis is another unsupported assertion. [Q1]",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(
      result.findings.filter((finding) => finding.includes("claim block has no source tag")),
    ).toHaveLength(2);
  });

  for (const rule of ["- - -", "* * *"]) {
    test(`a spaced thematic break '${rule}' before a definition does not hide the definition`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\n${rule}\n[Q1]: /url`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "## Problem Statement: claim block has no source tag",
      );
    });
  }

  for (const marker of ["+", "*", "1."]) {
    test(`a marker-only list item line '${marker}' before an indented definition does not hide the definition`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n\n${marker}\n  [Q1]: /url`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "## Problem Statement: claim block has no source tag",
      );
    });
  }

  test("a marker-only line under open prose is paragraph text, not a list item", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [Q1]\n+\n  [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass, result.findings.join("\n")).toBe(true);
    expect(result.findings).toEqual([]);
  });

  // Definition detection has to agree with CommonMark's definition grammar in
  // both directions. A line that only looks like a definition is prose the
  // reader sees, and a real definition stays real inside a container. Getting
  // either wrong lets unsourced or invisible-tag content through silently.
  for (const [label, line] of [
    ["an empty label", "[]: /url"],
    ["a whitespace-only label", "[   ]: /url"],
    ["an unescaped bracket in the label", "[a[b]]: /url"],
    ["trailing prose", "[evidence]: this is an unsupported assertion"],
    ["an unclosed angle-bracket destination", "[evidence]: <broken"],
    ["an unbalanced bare destination", "[evidence]: /foo(bar"],
    ["a bare destination closing a group it never opened", "[evidence]: /foo)bar"],
    ["an unescaped angle bracket in the destination", "[evidence]: <a<b>"],
    ["an inline title without separating whitespace", '[evidence]: <url>"title"'],
    ["a DEL control character in the destination", "[evidence]: foo\u007fbar"],
    [
      "an indented code block after a list marker",
      "-     [evidence]: https://example.invalid",
    ],
  ] as const) {
    test(`a definition-shaped line with ${label} is inspected as prose`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Assumptions & Open Questions",
        `${line}\n\n## Assumptions & Open Questions`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("a non-conforming destination directly under a real definition is still prose", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      "[evidence]: /ok\n[fabricated]: /foo(bar\n\n## Assumptions & Open Questions",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("claim block has no source tag");
  });

  test("an unescaped opening parenthesis inside a parenthesized title leaves the line as prose", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      "[evidence]: /url (ti(tle)\n\n## Assumptions & Open Questions",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain("claim block has no source tag");
  });

  test("a four-space-indented top-level definition is inspected as code", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "    [evidence]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a tab-indented top-level definition is inspected as code", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "\t[evidence]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("an inline title leaves the following quoted assertion visible", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      '[evidence]: /url "title"\n"This is an unsupported assertion."\n\n## Assumptions & Open Questions',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a multiline definition resolves shortcut references document-wide", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "The initiative provides a local command that echoes supplied text. [desc]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n[desc]:\n/url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a multiline destination inherits its parent list-item context", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [desc][Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n- [Q1]:\n  /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a reference title may span physical lines", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [desc][Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      '## Review\n[Q1]: /url "title\ncontinued"',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("reference-label length counts UTF-16 units", () => {
    const dir = makeStageDir();
    const astralLabel = String.fromCodePoint(0x1f600).repeat(500);
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      `This is an unsupported assertion. [Q1][${astralLabel}]`,
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      `## Review\n[${astralLabel}]: /url`,
    );

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  test("a bare destination nested 33 levels is inspected as prose", () => {
    const dir = makeStageDir();
    const destination = `a${"(".repeat(33)}b${")".repeat(33)}`;
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      `[evidence]: ${destination}`,
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("ordered-list items ending in a parenthesis are separate claims", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      '1) [evidence]: /url\n2) "This is an unsupported assertion."',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("an indented definition inherits its parent list-item context", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "- [desc]\n\n    [Q1]: /url\n\nThis is an unsupported assertion. [desc][Q1]",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a multiline reference label resolves after whitespace normalization", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [desc][foo bar]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n[foo\nbar]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("reference labels use Unicode full case folding", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "[ss]: /url\n\nThis is an unsupported assertion. [desc][\u1e9e]",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  for (const [label, definition] of [
    ["a list nested in a block quote", "> - [Q1]:\n>   /url"],
    ["a block quote nested in a list", "- > [Q1]:\n  > /url"],
    ["a tab-indented list continuation", "- [Q1]:\n\t/url"],
  ] as const) {
    test(`a multiline destination preserves ${label}`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [desc][Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n${definition}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("a multiline label cannot cross an ATX heading", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "[Q1\n## Unsupported assertion]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("a multiline title cannot cross a thematic break", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      '[Q1]: /url "title\n---\nThis is an unsupported assertion."',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("an HTML block interrupts a malformed multiline title", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      '[Q1]: /url "title\n<div>\nThis is an unsupported assertion."',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  test("an asterisk thematic break interrupts a malformed multiline title", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      '[Q1]: /url "title\n***\nThis is an unsupported assertion."',
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  for (const [label, definition, reference] of [
    ["destination", "[Q1]:\n    /url", "[desc][Q1]"],
    ["label", "[foo\n    bar]: /url", "[desc][foo bar]"],
  ] as const) {
    test(`a multiline reference ${label} permits lazy indentation`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        `This is an unsupported assertion. ${reference}`,
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n${definition}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("an outer block-quote blank preserves the active list item", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
      "This is an unsupported assertion. [desc][Q1]",
    );
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Review",
      "## Review\n> - [desc]\n>\n>     [Q1]: /url",
    );

    const result = run(dir);
    expect(result.pass).toBe(false);
    expect(result.findings.join("\n")).toContain(
      "claim block has no source tag",
    );
  });

  for (const [label, definition] of [
    ["a nested list", "- - [Q1]:\n    /url"],
    ["a nested list inside a block quote", "> - - [Q1]:\n>     /url"],
    ["a nested list around a block quote", "- > - [Q1]:\n  >   /url"],
    ["an elided list marker", "- [Q1]:\n/url"],
    ["an elided block-quote marker", "> [Q1]:\n/url"],
    ["elided quote and list markers", "> - [Q1]:\n    /url"],
  ] as const) {
    test(`a multiline destination preserves ${label}`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "This is an unsupported assertion. [desc][Q1]",
      );
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Review",
        `## Review\n${definition}`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("a bare destination nested 32 levels remains a definition", () => {
    const dir = makeStageDir();
    const destination = `a${"(".repeat(32)}b${")".repeat(32)}`;
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      `[evidence]: ${destination}\n\n## Assumptions & Open Questions`,
    );

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  for (const [label, definition] of [
    ["a block quote", "> [Q1]: https://example.invalid"],
    ["a list item", "- [Q1]: https://example.invalid"],
    ["a block quote inside a list item", "- > [Q1]: https://example.invalid"],
    ["a list item inside a block quote", "> - [Q1]: https://example.invalid"],
  ] as const) {
    test(`a definition inside ${label} still turns its reference into a link`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "The initiative provides a local command that echoes supplied text. [desc] [Q1]",
        "The initiative provides a local command that echoes supplied text. [desc][Q1]",
      );
      const statementPath = join(dir, "intent-statement.md");
      writeFileSync(
        statementPath,
        `${readFileSync(statementPath, "utf-8")}\n${definition}\n`,
        "utf-8",
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain(
        "claim block has no source tag",
      );
    });
  }

  test("a link reference definition is not itself a claim block", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      "[evidence]: https://example.invalid\n\n## Assumptions & Open Questions",
    );

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  const unsupported: Array<[string, string]> = [
    ["an entity-only claim", "&#85;&#110;&#115;&#117;&#112;&#112;&#111;&#114;&#116;&#101;&#100;&#46;"],
    ["an emoji-only claim", "\u{1F680}\u{1F680}\u{1F680}"],
    ["a punctuation-only claim", "!!!"],
    ["a destination with a backslash before a space", "[evidence]: a\\ b"],
    ["a table row under a header without letters", "| - | - |\n|---|---|\n| The CLI must also ship a GUI. | x |"],
    ["a tag inside a code span with nested backtick runs", "Unsupported claim. `x````` [Q1] y``z`"],
    ["a tag hidden by an unquoted style", "<div>Unsupported claim. <span style=display:none>[Q1]</span></div>"],
    ["a claim whose text spells the probe marker with an entity", "Unsupported claim aidlcprob&#101;99999z here."],
  ];
  for (const [name, claim] of unsupported) {
    test(`${name} is inspected`, () => {
      const dir = makeStageDir();
      replaceInFile(
        dir,
        "intent-statement.md",
        "## Assumptions & Open Questions",
        `${claim}\n\n## Assumptions & Open Questions`,
      );

      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings.join("\n")).toContain("claim block has no source tag");
    });
  }

  test("bare list markers and HTML that renders nothing are not claims", () => {
    const dir = makeStageDir();
    replaceInFile(
      dir,
      "intent-statement.md",
      "## Assumptions & Open Questions",
      "-\n  Grounded item. [Q1]\n\n>\n\n</custom>\n\n## Assumptions & Open Questions",
    );

    const result = run(dir);
    expect(result.pass).toBe(true);
    expect(result.findings).toEqual([]);
  });

  describe("decorated contract headings (issue #1385)", () => {
    const decorated: Array<[string, string, string, string]> = [
      ["questions Sources register", "intent-capture-questions.md", "## Sources", "## ℹ️ Sources"],
      ["question heading", "intent-capture-questions.md", "## Q1.", "## ❓ Q1."],
      ["deliverable assumptions section", "intent-statement.md", "## Assumptions & Open Questions", "## 📌 Assumptions & Open Questions"],
      ["Initial Scope Signal", "intent-statement.md", "## Initial Scope Signal", "## 🎯 Initial Scope Signal"],
      ["joined emoji run", "intent-capture-questions.md", "## Sources", "## ℹ️💡 Sources"],
      ["ZWJ-joined pair from the issue", "intent-capture-questions.md", "## Sources", "## ℹ️\u200D💡 Sources"],
      ["skin-tone modifier", "intent-capture-questions.md", "## Sources", "## 👍🏽 Sources"],
      ["ZWJ sequence", "intent-capture-questions.md", "## Sources", "## 👩‍💻 Sources"],
      ["keycap", "intent-capture-questions.md", "## Q1.", "## 1️⃣ Q1."],
      ["flag", "intent-capture-questions.md", "## Sources", "## 🇻🇳 Sources"],
      ["closing ATX run with decoration", "intent-capture-questions.md", "## Sources", "## ℹ️ Sources ##"],
      ["question heading that names its trade", "intent-capture-questions.md", "## Q1.", "## Q1. [Product owner]"],
    ];
    for (const [name, file, heading, replacement] of decorated) {
      test(`${name}: ${replacement} names the contract section`, () => {
        const dir = makeStageDir();
        replaceInFile(dir, file, heading, replacement);
        const result = run(dir);
        expect(result.findings).toEqual([]);
        expect(result.pass).toBe(true);
      });
    }

    test("a decorated Assumption Confirmation accepts the retained assumption", () => {
      const dir = makeStageDir();
      replaceInFile(dir, "stakeholder-map.md", "None.", "- A procurement reviewer may be needed. [assumption]");
      const questionsPath = join(dir, "intent-capture-questions.md");
      writeFileSync(
        questionsPath,
        `${readFileSync(questionsPath, "utf-8")}\n\n## ✅ Assumption Confirmation\n\n- A procurement reviewer may be needed. [assumption]\n\nA. Accept assumptions\nB. Convert to follow-up questions\n\n[Answer]: A. Accept assumptions\n`,
        "utf-8",
      );
      confirmOnRecord(dir, "Accept assumptions");
      const result = run(dir);
      expect(result.findings).toEqual([]);
      expect(result.pass).toBe(true);
    });

    test("findings quote the heading as written", () => {
      const dir = makeStageDir();
      replaceInFile(dir, "intent-statement.md", "## Initial Scope Signal", "## 🎯 Initial Scope Signal");
      replaceInFile(dir, "intent-statement.md", "- User-confirmed product boundary: proof of concept. [Q8]", "- An untagged boundary claim.");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain("intent-statement.md ## 🎯 Initial Scope Signal: claim block has no source tag");
    });

    const notDecoration: Array<[string, string, string]> = [
      ["copyright sign", "## Sources", "## © Sources"],
      ["trademark sign", "## Sources", "## ™ Sources"],
      ["playback symbol", "## Sources", "## ▶ Sources"],
      ["text-form information sign", "## Sources", "## ℹ Sources"],
    ];
    for (const [name, heading, replacement] of notDecoration) {
      test(`${name}: ${replacement} is not the Sources register`, () => {
        const dir = makeStageDir();
        replaceInFile(dir, "intent-capture-questions.md", heading, replacement);
        const result = run(dir);
        expect(result.pass).toBe(false);
        expect(result.findings).toContain("questions file is missing ## Sources");
      });
    }

    test("an emoji with no separating whitespace is not decoration", () => {
      const dir = makeStageDir();
      replaceInFile(dir, "intent-capture-questions.md", "## Q1.", "## ❓Q1.");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain("intent-statement.md ## Problem Statement: [Q1] has no filled answer");
    });

    test("an undecorated and a decorated Sources heading are duplicates", () => {
      const dir = makeStageDir();
      const questionsPath = join(dir, "intent-capture-questions.md");
      writeFileSync(questionsPath, `${readFileSync(questionsPath, "utf-8")}\n\n## ℹ️ Sources\n`, "utf-8");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain("questions file has duplicate ## Sources sections");
    });

    test("a decorated Review heading is not exempt from claim checks", () => {
      const dir = makeStageDir();
      replaceInFile(dir, "intent-statement.md", "## Review", "## 👀 Review");
      const result = run(dir);
      expect(result.pass).toBe(false);
      expect(result.findings).toContain("intent-statement.md ## 👀 Review: claim block has no source tag");
    });

    test("a memory citation still resolves only against the exact H2", () => {
      const dir = makeStageDir();
      const memoryPath = join(dir, "aidlc", "spaces", "default", "memory", "project.md");
      writeFileSync(memoryPath, readFileSync(memoryPath, "utf-8").replace("## Forbidden", "## 🔒 Forbidden"), "utf-8");
      const loose = run(dir);
      expect(loose.pass).toBe(false);
      expect(loose.findings).toContain("[memory:M1] memory source must contain exactly one ## Forbidden heading");

      replaceInFile(dir, "intent-capture-questions.md", "project.md#Forbidden", "project.md#🔒 Forbidden");
      const exact = run(dir);
      expect(exact.findings).toEqual([]);
      expect(exact.pass).toBe(true);
    });
  });
});
