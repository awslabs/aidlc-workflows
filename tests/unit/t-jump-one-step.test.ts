// covers: subcommand:aidlc-jump:execute, audit:STAGE_JUMPED
//
// t-jump-one-step: a stage or phase jump the person asks for over running work
// is made by that `next`, which hands back the step it lands on, so the agent
// makes one engine call where it made three (a print naming the jump, the jump,
// then `next`). The jump's own line rides that step. Where the plan-approval
// guard judges the jump at its own door (Code Generation is the step on record)
// and on a read-only probe, `next` still names the jump command and changes
// nothing. On Claude Code's interactive CLI the line of a move forward (what it
// passed over and the way back) is shown by the shell hook right under the call
// that made it, and no step hands it to the agent.

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  FIXTURES_DIR,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAuditFile,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

const TOOL = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const CONSTRUCTION = join(FIXTURES_DIR, "state-construction.md");
const MID_IDEATION = join(FIXTURES_DIR, "state-mid-ideation.md");
// A state file's stage rows separate the slug from its action with an em dash.
const ROW = (mark: string, slug: string): string => `- [${mark}] ${slug} \u2014 EXECUTE`;
const JUMP_PRINT = /^Run `[^`]*aidlc-jump\.ts execute --target ([a-z-]+) --direction ([a-z]+) [^`]*` to perform the jump/;

let proj = "";
beforeAll(() => {
  resetAidlcEnv();
});
afterEach(() => {
  resetAidlcEnv();
  cleanupTestProject(proj);
  proj = "";
});

// The host session's own markers stay out: this is a project with no chat.
function cleanEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(CLAUDE|AIDLC_|CODEX|KIRO|COPILOT)/.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

// The one call the agent makes: `next <args>`, as it prints it.
function nextOnce(args: string[], extra: Record<string, string> = {}): Record<string, unknown> {
  const res = spawnSync(process.execPath, [TOOL, "next", "--project-dir", proj, ...args], {
    cwd: proj,
    encoding: "utf-8",
    env: cleanEnv(extra),
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "jump next" }),
  });
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

// That call followed through its rules parts, as the agent's `continue` calls do.
function nextToStep(args: string[]): Record<string, unknown> {
  const res = runOrchestrateNext(TOOL, proj, args, { cwd: proj, env: cleanEnv() });
  expect(res.status, res.out).toBe(0);
  return res.directive as Record<string, unknown>;
}

const state = (): string => readFileSync(seededStateFile(proj), "utf-8");
const field = (content: string, name: string): string =>
  new RegExp(`^- \\*\\*${name}\\*\\*:[ \\t]*(.*)$`, "m").exec(content)?.[1]?.trim() ?? "";
const events = (name: string) => readAuditShardEvents(proj).filter((row) => row.event === name);
const notices = (directive: Record<string, unknown>): string[] =>
  Array.isArray(directive.change_notices) ? (directive.change_notices as string[]) : [];

// The t25 seed with Code Generation as the step in hand.
function seedAtCodeGeneration(): void {
  seedStateFile(proj, CONSTRUCTION);
  let at = state();
  for (const slug of ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"]) {
    at = at.replace(ROW(slug === "functional-design" ? "-" : " ", slug), ROW("x", slug));
  }
  at = at
    .replace(ROW(" ", "code-generation"), ROW("-", "code-generation"))
    .replace("- **Current Stage**: functional-design", "- **Current Stage**: code-generation")
    .replace("- **In Progress**: functional-design", "- **In Progress**: code-generation");
  expect(field(at, "Current Stage")).toBe("code-generation");
  writeFileSync(seededStateFile(proj), at);
}

describe("t-jump-one-step: the jump is made by the `next` the person's request reaches", () => {
  test("a phase jump back from Construction returns Intent Capture's step in the same call", () => {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, CONSTRUCTION);
    seedAuditFile(proj);
    const first = nextOnce(["--phase", "ideation"]);
    expect(String(first.message ?? ""), JSON.stringify(first)).not.toMatch(JUMP_PRINT);
    expect(["load-steering", "run-stage"]).toContain(String(first.kind));
    expect(first.stage).toBe("intent-capture");
    // That one call made the jump: the state and the record moved with it.
    expect(field(state(), "Current Stage")).toBe("intent-capture");
    expect(field(state(), "Lifecycle Phase")).toBe("IDEATION");
    const jumped = events("STAGE_JUMPED");
    expect(jumped).toHaveLength(1);
    expect(jumped[0].block).toContain("**Direction**: BACKWARD");
    expect(jumped[0].block).toContain("**Target**: intent-capture");
  });

  test("the step it lands on carries the jump's own line, once", () => {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, CONSTRUCTION);
    const step = nextToStep(["--phase", "ideation"]);
    expect(step.kind).toBe("run-stage");
    expect(step.stage).toBe("intent-capture");
    const line = "Moved back to Intent Capture & Framing. You can return to Functional Design any time.";
    expect(notices(step).filter((notice) => notice === line)).toHaveLength(1);
  });

  test("in a chat, the backward line rides the step's lines for the person, said once", () => {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, CONSTRUCTION);
    const chat = { AIDLC_SESSION_OVERRIDE: "01995000-7a11-7000-8000-0000000000a5", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    // This chat's hooks are running.
    const health = join(seededRecordDir(proj), ".aidlc-engine", "hooks-health");
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "pre-tool-use.last"), new Date().toISOString());
    const res = runOrchestrateNext(TOOL, proj, ["--phase", "ideation"], { cwd: proj, env: cleanEnv(chat) });
    const step = res.directive as Record<string, unknown>;
    expect(step.kind, res.out).toBe("run-stage");
    expect(step.stage).toBe("intent-capture");
    const line = "Moved back to Intent Capture & Framing. You can return to Functional Design any time.";
    expect(notices(step).filter((notice) => notice === line)).toHaveLength(1);
    expect(String(step.narration ?? "")).not.toContain(line);
  });

  test("a forward stage jump returns that stage's step with the line naming what it skipped", () => {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, MID_IDEATION);
    const step = nextToStep(["--stage", "requirements-analysis"]);
    expect(step.kind).toBe("run-stage");
    expect(step.stage).toBe("requirements-analysis");
    expect(field(state(), "Current Stage")).toBe("requirements-analysis");
    const moved = notices(step).filter((notice) => notice.startsWith("Moved to Requirements Analysis; skipped "));
    expect(moved, JSON.stringify(notices(step))).toHaveLength(1);
    expect(moved[0]).toEndWith("You can go back to Feasibility & Constraints any time.");
    expect(events("STAGE_JUMPED")).toHaveLength(1);
    expect(events("STAGE_SKIPPED").length).toBeGreaterThan(0);
  });
});

describe("t-jump-one-step: where `next` still names the jump and changes nothing", () => {
  test("with Code Generation as the step, the guard's door stays: the print, the state untouched", () => {
    proj = createOrchestrationTestProject();
    seedAtCodeGeneration();
    const before = state();
    const print = nextOnce(["--stage", "requirements-analysis"]);
    expect(print.kind).toBe("print");
    expect(JUMP_PRINT.exec(String(print.message))?.slice(1)).toEqual(["requirements-analysis", "backward"]);
    expect(state()).toBe(before);
    expect(events("STAGE_JUMPED")).toHaveLength(0);
  });

  test("a route-check probe names the jump and writes nothing", () => {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, CONSTRUCTION);
    const before = state();
    const print = nextOnce(["--phase", "ideation"], { AIDLC_ROUTE_CHECK: "1" });
    expect(print.kind).toBe("print");
    expect(JUMP_PRINT.exec(String(print.message))?.slice(1)).toEqual(["intent-capture", "backward"]);
    expect(state()).toBe(before);
    expect(events("STAGE_JUMPED")).toHaveLength(0);
  });
});

describe("t-jump-one-step: a move forward's line, where Claude Code draws a hook's line", () => {
  const CHAT = "01995000-7a11-7000-8000-0000000000a6";
  const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const MOVE = "bun .claude/tools/aidlc.ts engine orchestrate next --stage requirements-analysis";
  const isMoved = (line: string): boolean =>
    line.startsWith("Moved to Requirements Analysis; skipped ") &&
    line.endsWith("You can go back to Feasibility & Constraints any time.");

  // Mid Ideation, in a chat whose hooks are running.
  function atFeasibility(): void {
    proj = createOrchestrationTestProject();
    seedStateFile(proj, MID_IDEATION);
    const health = join(seededRecordDir(proj), ".aidlc-engine", "hooks-health");
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "pre-tool-use.last"), new Date().toISOString());
  }

  // One engine call the agent makes in that chat, on the host `host` names.
  function call(args: string[], host: Record<string, string>): { stdout: string; step: Record<string, unknown> } {
    const res = spawnSync(process.execPath, [TOOL, ...args, "--project-dir", proj], {
      cwd: proj,
      encoding: "utf-8",
      env: cleanEnv({ AIDLC_SESSION_OVERRIDE: CHAT, AIDLC_SESSION_OVERRIDE_SOURCE: "payload", ...host }),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "jump call" }),
    });
    expect(res.status, res.stderr).toBe(0);
    return { stdout: res.stdout, step: JSON.parse(res.stdout.trim()) as Record<string, unknown> };
  }

  // The shell PostToolUse hook as Claude Code runs it after that call: what it prints.
  function afterCall(command: string, stdout: string, host: Record<string, string>): string {
    const res = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "rebuild-stage-graph"], {
      cwd: proj,
      encoding: "utf-8",
      env: cleanEnv({ CLAUDE_PROJECT_DIR: proj, ...host }),
      input: JSON.stringify({
        hook_event_name: "PostToolUse", session_id: CHAT, tool_name: "Bash", tool_input: { command },
        tool_response: { stdout, stderr: "", interrupted: false },
      }),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "jump hook" }),
    });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  }

  // The move as the agent makes it: `next`, then each `continue` its rules parts name, the hook after every call.
  function move(host: Record<string, string>): { steps: Array<Record<string, unknown>>; printed: string[] } {
    const steps: Array<Record<string, unknown>> = [];
    const printed: string[] = [];
    let made = call(["next", "--stage", "requirements-analysis"], host);
    let command = MOVE;
    for (;;) {
      steps.push(made.step);
      printed.push(afterCall(command, made.stdout, host));
      if (made.step.kind !== "load-steering" || typeof made.step.receipt !== "string") break;
      command = `bun .claude/tools/aidlc.ts engine orchestrate continue ${made.step.receipt}`;
      made = call(["continue", made.step.receipt], host);
    }
    expect(steps.at(-1)?.kind).toBe("run-stage");
    expect(steps.at(-1)?.stage).toBe("requirements-analysis");
    return { steps, printed };
  }

  const said = (steps: Array<Record<string, unknown>>): string[] =>
    steps.flatMap((step) => [...notices(step), String(step.narration ?? ""), String(step.message ?? "")]).filter(isMoved);

  test("on the interactive CLI no step hands the agent the line, and the hook after the move's call shows it once", () => {
    atFeasibility();
    const { steps, printed } = move(CLI);
    expect(said(steps), JSON.stringify(steps)).toEqual([]);
    // Right under the `next` that moved, as one line Claude Code draws for the person.
    expect(printed[0].split("\n").filter((line) => line !== "")).toHaveLength(1);
    const shown = (JSON.parse(printed[0]) as { systemMessage?: string }).systemMessage ?? "";
    expect(isMoved(shown), printed[0]).toBe(true);
    expect(printed[0]).toBe(`${JSON.stringify({ systemMessage: shown })}\n`);
    // Once: no later call shows it again, and no later step carries it.
    expect(printed.slice(1).every((out) => out === "")).toBe(true);
    expect(afterCall("git status --short", "", CLI)).toBe("");
    expect(said([call(["next"], CLI).step])).toEqual([]);
  });

  test("a call that ends in an engine error shows the error alone; the line waits and the next call shows it", () => {
    atFeasibility();
    // The move made by `next` whose hook never ran (the host stopped the turn first).
    const first = call(["next", "--stage", "requirements-analysis"], CLI);
    expect(said([first.step])).toEqual([]);
    const error = `${JSON.stringify({ kind: "error", message: "Unknown scope \"frobnicate\"." })}\n`;
    const relayed = afterCall("bun .claude/tools/aidlc.ts engine orchestrate next --scope frobnicate", error, CLI);
    expect(relayed).toContain("The workflow stopped with this error:");
    expect(relayed).not.toContain("Moved to Requirements Analysis");
    const shown = afterCall("git status --short", "", CLI);
    expect(isMoved((JSON.parse(shown) as { systemMessage?: string }).systemMessage ?? ""), shown).toBe(true);
    expect(afterCall("git status --short", "", CLI)).toBe("");
  });

  // Finished work still owes its lines: only a chat that has not joined the work stands aside.
  test("a line still waiting when the work has finished is shown by the next shell call", () => {
    atFeasibility();
    call(["next", "--stage", "requirements-analysis"], CLI);
    writeFileSync(seededStateFile(proj), state().replace(/^- \*\*Status\*\*: .*$/m, "- **Status**: Completed"));
    expect(field(state(), "Status")).toBe("Completed");
    const shown = afterCall("git status --short", "", CLI);
    expect(isMoved((JSON.parse(shown || "{}") as { systemMessage?: string }).systemMessage ?? ""), shown).toBe(true);
  });

  // Only a move forward's line is the hook's to show; a move back's rides the step it lands on, as before.
  test("on the interactive CLI a move back's line still rides the step once, and the hook shows nothing", () => {
    atFeasibility();
    seedStateFile(proj, CONSTRUCTION);
    const back = "Moved back to Intent Capture & Framing. You can return to Functional Design any time.";
    let made = call(["next", "--phase", "ideation"], CLI);
    const steps = [made.step];
    const printed = [afterCall("bun .claude/tools/aidlc.ts engine orchestrate next --phase ideation", made.stdout, CLI)];
    while (made.step.kind === "load-steering" && typeof made.step.receipt === "string") {
      const command = `bun .claude/tools/aidlc.ts engine orchestrate continue ${made.step.receipt}`;
      made = call(["continue", made.step.receipt], CLI);
      steps.push(made.step);
      printed.push(afterCall(command, made.stdout, CLI));
    }
    expect(steps.at(-1)?.stage).toBe("intent-capture");
    expect(steps.flatMap((step) => notices(step)).filter((line) => line === back), JSON.stringify(steps)).toHaveLength(1);
    expect(printed.every((out) => out === ""), JSON.stringify(printed)).toBe(true);
  });

  for (const [name, host] of [
    ["under the SDK", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ["with no entrypoint named", {}],
    ["in an unattended run", { ...CLI, AIDLC_UNATTENDED: "1" }],
    ["on Codex", { ...CLI, AIDLC_HARNESS_NAME: "codex" }],
  ] as Array<[string, Record<string, string>]>) {
    test(`${name} a step carries the line once, as before, and the hook shows nothing`, () => {
      atFeasibility();
      const { steps, printed } = move(host);
      expect(said(steps), JSON.stringify(steps)).toHaveLength(1);
      expect(printed.every((out) => out === ""), JSON.stringify(printed)).toBe(true);
    });
  }
});
