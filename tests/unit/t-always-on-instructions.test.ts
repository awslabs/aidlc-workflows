// covers: function:alwaysOnInstructions, function:alwaysOnInstructionChecks
//
// Doctor says how much instruction text each installed tool puts into every
// chat, and how much of it is the project's own (#4628). A fresh install has
// none of its own on any tool, whatever AI-DLC ships; a file the tool loads
// only for some work is never counted; and a large total warns without failing.

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALWAYS_ON_WARN_CHARS,
  alwaysOnInstructionChecks,
  alwaysOnInstructions,
} from "../../core/tools/aidlc-instruction-size.ts";
import type { ModelHarness } from "../../core/tools/aidlc-model-policy.ts";
import { collectDoctorReport } from "../../core/tools/aidlc-utility.ts";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
const DIRS: Record<ModelHarness, string> = {
  claude: ".claude",
  codex: ".codex",
  copilot: ".aidlc",
  cursor: ".cursor",
  kiro: ".kiro",
  "kiro-ide": ".kiro",
  opencode: ".aidlc",
};
const HARNESSES = Object.keys(DIRS) as ModelHarness[];

const projects: string[] = [];
afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true });
});

function install(...harnesses: ModelHarness[]): string {
  const project = mkdtempSync(join(tmpdir(), "aidlc-always-on-"));
  projects.push(project);
  for (const harness of harnesses) cpSync(join(DIST, harness), project, { recursive: true });
  cpSync(join(project, "aidlc/spaces/default/memory"), join(project, "aidlc/.aidlc-engine/active-memory"), { recursive: true });
  return project;
}

function put(project: string, path: string, text: string): void {
  mkdirSync(dirname(join(project, path)), { recursive: true });
  writeFileSync(join(project, path), text);
}

function own(project: string, harness: ModelHarness): Record<string, number> {
  return Object.fromEntries(
    alwaysOnInstructions(project, DIRS[harness], harness).filter((file) => file.own > 0).map((file) => [file.path, file.own]),
  );
}

describe("always-on instructions", () => {
  for (const harness of HARNESSES) {
    test(`${harness}: a fresh install has text in every chat and none of it is the project's`, () => {
      const project = install(harness);
      expect(alwaysOnInstructions(project, DIRS[harness], harness).reduce((sum, file) => sum + file.chars, 0)).toBeGreaterThan(10_000);
      expect(own(project, harness)).toEqual({});
      const rows = alwaysOnInstructionChecks(project);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.pass).toBe(true);
      expect(rows[0]?.label).toEndWith(", 0 of them this project's own");
    });
  }

  test("Kiro: steering counts unless its inclusion makes it conditional", () => {
    const project = install("kiro-ide");
    put(project, ".kiro/steering/plain.md", "abc");
    put(project, ".kiro/steering/always.md", "---\ninclusion: always\n---\nabc");
    put(project, ".kiro/steering/match.md", "---\ninclusion: fileMatch\nfileMatchPattern: '*.java'\n---\nabc");
    put(project, ".kiro/steering/manual.md", "---\ninclusion: manual\n---\nabc");
    put(project, ".kiro/steering/auto.md", '---\ninclusion: "auto"\nname: a\ndescription: b\n---\nabc');
    expect(Object.keys(own(project, "kiro-ide")).sort()).toEqual([".kiro/steering/always.md", ".kiro/steering/plain.md"]);
  });

  test("Claude Code: rules without paths and imports count, comments and paths rules do not", () => {
    const project = install("claude");
    put(project, "CLAUDE.md", "<!-- a note for people -->\nSee @docs/style.md and `@docs/not-imported.md`\n");
    put(project, "docs/style.md", "Use tabs. @more.md\n");
    put(project, "docs/more.md", "@style.md\n");
    put(project, "docs/not-imported.md", "never");
    put(project, ".claude/rules/api/all.md", "Always.\n");
    put(project, ".claude/rules/api/java.md", "---\npaths:\n  - '**/*.java'\n---\nOnly Java.\n");
    expect(own(project, "claude")).toEqual({
      "CLAUDE.md": "See @docs/style.md and `@docs/not-imported.md`\n".length,
      "docs/style.md": "Use tabs. @more.md\n".length,
      "docs/more.md": "@style.md\n".length,
      ".claude/rules/api/all.md": "Always.\n".length,
    });
  });

  test("Copilot, Cursor and opencode count only what they load for every file", () => {
    const project = install("copilot");
    put(project, ".github/copilot-instructions.md", "abc");
    put(project, ".github/instructions/all.instructions.md", '---\napplyTo: "**"\n---\nabc');
    put(project, ".github/instructions/java.instructions.md", '---\napplyTo: "**/*.java,**/*.kt"\n---\nabc');
    expect(Object.keys(own(project, "copilot")).sort())
      .toEqual([".github/copilot-instructions.md", ".github/instructions/all.instructions.md"]);

    const cursor = install("cursor");
    put(cursor, ".cursor/rules/all.mdc", "---\nalwaysApply: true\n---\nabc");
    put(cursor, ".cursor/rules/some.mdc", "---\nglobs: '*.ts'\nalwaysApply: false\n---\nabc");
    expect(Object.keys(own(cursor, "cursor"))).toEqual([".cursor/rules/all.mdc"]);

    const opencode = install("opencode");
    put(opencode, "opencode.json", '{ "instructions": ["docs/*.md", "https://example.com/rules.md", "../outside.md"] }');
    put(opencode, "docs/a.md", "abc");
    expect(own(opencode, "opencode")).toEqual({ "docs/a.md": 3 });
  });

  test("Codex: the override replaces AGENTS.md, and counts only as far as Codex reads it", () => {
    const project = install("codex");
    put(project, "AGENTS.override.md", "x".repeat(50_000));
    expect(own(project, "codex")).toEqual({ "AGENTS.override.md": 32 * 1024 });
  });

  test("a large total of the project's own warns, names the files, and does not fail doctor", async () => {
    const project = install("kiro-ide", "claude");
    put(project, ".kiro/steering/aws.md", "a".repeat(ALWAYS_ON_WARN_CHARS));
    const kiro = (): ReturnType<typeof alwaysOnInstructionChecks>[number] | undefined =>
      alwaysOnInstructionChecks(project).find((row) => row.label.startsWith("Always-on instructions (Kiro)"));
    expect(kiro()?.pass).toBe(true);

    put(project, ".kiro/steering/java.md", "b");
    expect(kiro()?.severity).toBe("warn");
    expect(kiro()?.label).toEndWith("40,001 of them this project's own; the largest: .kiro/steering/aws.md (40,000), .kiro/steering/java.md (1)");
    expect(kiro()?.fix).toContain("inclusion: fileMatch");

    // The other tool installed here does not load Kiro's steering.
    const report = await collectDoctorReport(project);
    const rows = report.checks.filter((check) => check.label.startsWith("Always-on instructions"));
    expect(rows.map((row) => row.severity ?? "ok").sort()).toEqual(["ok", "warn"]);
  });
});
