// t-claude-guard-group: on Claude Code the checks before a tool call run in ONE
// process, not four.
//
// covers: file:harness/claude/settings.json, file:tools/aidlc.ts, file:tools/aidlc-refusal-streak.ts, function:hookGroupMembers, function:noteRefusal, function:clearRefusalStreak, hook:aidlc-record-human-turn, hook:aidlc-state-transition-guard, hook:aidlc-reviewer-scope, hook:aidlc-review-freeze, hook:aidlc-plan-approval-guard
//
// WHAT. Claude Code starts the hooks of every matching PreToolUse group at
// once, each one its own engine load, so one Bash call started four guard
// processes plus fold-usage (the Claude half of #2066). One row now calls
// `engine hook guard-tool-call`, and the dispatcher runs the members in its own
// process, each member keeping the matcher its own row had, so a tool reaches
// exactly the checks it reached before.
//
// WHY SUBPROCESS. The group is a dispatcher route: the stdin, stdout, exit code
// and process identity ARE the contract, so every behavioural case drives the
// shipped `bun .claude/tools/aidlc.ts engine hook guard-tool-call`, with the
// copy tree's two Bun options, in a scratch project, as Claude Code runs it.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookGroupMembers, PRE_TOOL_USE_GROUP_TARGET } from "../../core/tools/aidlc-command.ts";
import { hooksTracedToCompletion } from "../../scripts/ci-update-from-previous.ts";
import { stateDigest, writeActiveDirectiveMarker } from "../../core/tools/aidlc-lib.ts";
import { addPendingPersonLines, pendingPersonLines } from "../../core/tools/aidlc-record-core.ts";
import { AIDLC_SRC, createTestProject, REPO_ROOT, seedAidlcMemory, seededStateFile } from "../harness/fixtures.ts";
import { COPY_LAUNCH_CONFIG, withCopyLaunchOptions } from "../harness/copy-launch.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const GROUP_COMMAND = withCopyLaunchOptions(
  `bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook ${PRE_TOOL_USE_GROUP_TARGET}`,
);

interface Settings {
  hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>>;
}

function shippedSettings(channel: "dist" | "dist-release" = "dist"): Settings {
  return JSON.parse(
    readFileSync(join(REPO_ROOT, channel, "claude", ".claude", "settings.json"), "utf-8"),
  ) as Settings;
}

function scratchProject(): string {
  const project = createTestProject();
  cpSync(AIDLC_SRC, join(project, ".claude"), { recursive: true });
  seedAidlcMemory(project);
  const state = `# AI-DLC State Tracking

## Project Information
- **Project**: guard group
- **Scope**: poc

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
`;
  writeFileSync(seededStateFile(project), state);
  writeActiveDirectiveMarker(project, {
    kind: "run-stage",
    stage: "code-generation",
    state_sha256: stateDigest(state),
  });
  return project;
}

/** Run the shipped group command (or another engine hook), as Claude Code's settings.json runs it. */
function runGroup(
  project: string,
  payload: Record<string, unknown>,
  traceDir?: string,
  hook: string = PRE_TOOL_USE_GROUP_TARGET,
): { stdout: string; stderr: string; code: number; pid: number } {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: project };
  if (traceDir) env.AIDLC_HOOK_TRACE_DIR = traceDir;
  delete env.AIDLC_PROJECT_DIR;
  delete env.AIDLC_DISABLE_PLAN_APPROVAL_GUARD;
  delete env.AIDLC_UNATTENDED;
  const r = spawnSync(
    "bun",
    [
      `--config=${join(project, ".claude", "tools", COPY_LAUNCH_CONFIG)}`,
      "--no-env-file",
      join(project, ".claude", "tools", "aidlc.ts"),
      "engine",
      "hook",
      hook,
    ],
    {
      cwd: project,
      env,
      input: JSON.stringify({ cwd: project, ...payload }),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    },
  );
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1, pid: r.pid ?? -1 };
}

/** A member hook replaced by a recorder, so the process it runs in is visible. */
function standIn(
  project: string,
  hook: string,
  capture: string,
  answer: { code: number; stderr?: string; throws?: boolean },
): void {
  const body = [
    'import { appendFileSync } from "node:fs";',
    "export async function run(_input: string): Promise<number> {",
    `  appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ pid: process.pid, hook: ${JSON.stringify(hook)} }) + "\\n");`,
    answer.throws ? '  throw new Error("STANDIN-THREW");' : "",
    answer.stderr ? `  process.stderr.write(${JSON.stringify(answer.stderr)});` : "",
    `  return ${answer.code};`,
    "}",
    "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
  ].join("\n");
  writeFileSync(join(project, ".claude", "hooks", `aidlc-${hook}.ts`), body, "utf-8");
}

function recorded(capture: string): Array<{ pid: number; hook: string }> {
  if (!existsSync(capture)) return [];
  return readFileSync(capture, "utf-8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number; hook: string });
}

const MEMBERS = hookGroupMembers(PRE_TOOL_USE_GROUP_TARGET) ?? [];

describe("t-claude-guard-group settings.json wiring", () => {
  test("one PreToolUse row carries the checks, and no row names a member on its own", () => {
    for (const channel of ["dist", "dist-release"] as const) {
      const pre = shippedSettings(channel).hooks.PreToolUse ?? [];
      const rows = pre.filter((group) =>
        group.hooks.some((hook) => hook.command.endsWith(` engine hook ${PRE_TOOL_USE_GROUP_TARGET}`))
      );
      expect(rows, channel).toHaveLength(1);
      expect(rows[0]?.hooks, channel).toHaveLength(1);
      for (const member of MEMBERS) {
        expect(
          pre.some((group) =>
            group.hooks.some((hook) => hook.command.endsWith(` engine hook ${member.hook}`))
          ),
          `${channel} ${member.hook}`,
        ).toBe(false);
      }
    }
  });

  // The question box rides the row too, for the code plan question's lines;
  // no member runs for it.
  test("the row matches exactly the tools its members match, the question box, and nothing else", () => {
    const pre = shippedSettings().hooks.PreToolUse ?? [];
    const row = pre.find((group) => group.hooks.some((hook) => hook.command === GROUP_COMMAND));
    expect(row).toBeDefined();
    const rowMatcher = new RegExp(`^(?:${row?.matcher})$`);
    const everyTool = [
      "Read", "NotebookRead", "Edit", "MultiEdit", "Write", "NotebookEdit", "LS", "Glob", "Grep",
      "Bash", "PowerShell", "Task", "Agent", "WebFetch", "TodoWrite", "AskUserQuestion",
    ];
    for (const tool of everyTool) {
      const anyMember = MEMBERS.some((member) => new RegExp(member.matcher).test(tool));
      expect(anyMember && tool === "AskUserQuestion", tool).toBe(false);
      expect(rowMatcher.test(tool), tool).toBe(anyMember || tool === "AskUserQuestion");
    }
  });

  test("the usage fold and the subagent rule delivery keep their own rows", () => {
    const pre = shippedSettings().hooks.PreToolUse ?? [];
    const foldRow = pre.find((group) =>
      group.hooks.some((hook) => hook.command.endsWith(" engine hook fold-usage"))
    );
    expect(foldRow?.matcher).toBe("*");
    const rulesRow = pre.find((group) =>
      group.hooks.some((hook) => hook.command.endsWith(" engine hook deliver-stage-rules"))
    );
    expect(rulesRow?.matcher).toBe("Task|Agent");
  });

  test("the subagent rule delivery also runs as every agent starts, in both channels", () => {
    for (const channel of ["dist", "dist-release"] as const) {
      const start = shippedSettings(channel).hooks.SubagentStart ?? [];
      const row = start.find((group) =>
        group.hooks.some((hook) => hook.command.endsWith(" engine hook deliver-stage-rules"))
      );
      expect(row?.matcher, channel).toBe("");
    }
  });
});

describe("t-claude-guard-group one process", () => {
  test("a shell call runs every member in the group's own process, in order", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) standIn(project, member.hook, capture, { code: 0 });
      const r = runGroup(project, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
      expect(r.code, r.stderr).toBe(0);
      const runs = recorded(capture);
      expect(runs.map((run) => run.hook)).toEqual(MEMBERS.map((member) => member.hook));
      expect(r.pid).toBeGreaterThan(0);
      expect(runs.map((run) => run.pid)).toEqual(MEMBERS.map(() => r.pid));
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a read reaches the same checks it reached before, and not the plan-approval guard", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) standIn(project, member.hook, capture, { code: 0 });
      const r = runGroup(project, {
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: join(project, "README.md") },
      });
      expect(r.code, r.stderr).toBe(0);
      const ran = recorded(capture).map((run) => run.hook);
      expect(ran).toEqual(
        MEMBERS.filter((member) => new RegExp(member.matcher).test("Read")).map((member) => member.hook),
      );
      expect(ran).not.toContain("plan-approval-guard");
      expect(ran.length).toBeGreaterThan(0);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a dispatch reaches only the checks its own row matched", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) standIn(project, member.hook, capture, { code: 0 });
      const r = runGroup(project, {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { subagent_type: "aidlc-quality-agent", prompt: "review" },
      });
      expect(r.code, r.stderr).toBe(0);
      expect(recorded(capture).map((run) => run.hook)).toEqual(
        MEMBERS.filter((member) => new RegExp(member.matcher).test("Task")).map((member) => member.hook),
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a check that throws fails alone; the others run and a refusal still reaches the agent", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) {
        if (member.hook === "reviewer-scope") standIn(project, member.hook, capture, { code: 0, throws: true });
        else if (member.hook === "review-freeze") {
          standIn(project, member.hook, capture, { code: 2, stderr: "STANDIN-FREEZE: that file is frozen.\n" });
        } else standIn(project, member.hook, capture, { code: 0 });
      }
      const r = runGroup(project, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("STANDIN-FREEZE");
      expect(r.stderr).not.toContain("STANDIN-THREW");
      expect(recorded(capture).map((run) => run.hook)).toEqual(MEMBERS.map((member) => member.hook));
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a member's refusal is relayed as Claude's own deny decision, with its words", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) {
        standIn(
          project,
          member.hook,
          capture,
          member.hook === "state-transition-guard"
            ? { code: 2, stderr: "STANDIN-STATE: use report instead.\n" }
            : { code: 0 },
        );
      }
      const r = runGroup(project, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
      expect(r.code).toBe(2);
      const decision = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string };
      };
      expect(decision.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      expect(decision.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput?.permissionDecisionReason).toContain("STANDIN-STATE");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("t-claude-guard-group the real checks still refuse", () => {
  test("a tool call that invokes a hook is refused through the group, with the check's own words", () => {
    const project = scratchProject();
    try {
      const r = runGroup(project, {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "bun .claude/tools/aidlc.ts engine hook record-human-turn" },
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("AIDLC runtime records and hooks belong to the harness");
      expect(r.stderr).toContain("Use the engine commands for workflow work");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a session record named in code is denied with how to read it, said once", () => {
    const project = scratchProject();
    try {
      const r = runGroup(project, {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: `python3 -c "print(open('aidlc/.aidlc-engine/sessions/messages/a.json').read())"` },
      });
      expect(r.code).toBe(2);
      const decision = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      expect(decision.hookSpecificOutput?.permissionDecision).toBe("deny");
      const step = "To read one of these files, use your file-reading tool or run `cat <file>` by itself, not inside code such as python -c or bash -c.";
      expect((decision.hookSpecificOutput?.permissionDecisionReason ?? "").split(step)).toHaveLength(2);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("an ordinary shell command passes with nothing said", () => {
    const project = scratchProject();
    try {
      const r = runGroup(project, {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git status --short" },
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe("");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

// #4698: on Windows Claude Code also runs shell commands through its
// PowerShell tool. The group hands each member such a call as the Bash call
// the members know, marked as run in PowerShell, so each reads it as
// PowerShell runs it; a Bash call reaches them as it always did.
describe("t-claude-guard-group the PowerShell tool", () => {
  const powerShell = (command: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name: "PreToolUse",
    tool_name: "PowerShell",
    tool_input: { command },
    ...extra,
  });
  const bash = (command: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    ...extra,
  });

  test("every member reads a PowerShell call as a Bash call marked as PowerShell; a Bash call is unchanged", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "inputs.ndjson");
      for (const member of MEMBERS) {
        writeFileSync(
          join(project, ".claude", "hooks", `aidlc-${member.hook}.ts`),
          [
            'import { appendFileSync } from "node:fs";',
            "export async function run(input: string): Promise<number> {",
            `  appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ hook: ${JSON.stringify(member.hook)}, input: JSON.parse(input) }) + "\\n");`,
            "  return 0;",
            "}",
          ].join("\n"),
          "utf-8",
        );
      }
      const seen = () => {
        const lines = existsSync(capture) ? readFileSync(capture, "utf-8").trim().split("\n").filter(Boolean) : [];
        rmSync(capture, { force: true });
        return lines.map((line) => JSON.parse(line) as { hook: string; input: Record<string, unknown> });
      };
      const ps = runGroup(project, powerShell("Get-ChildItem"));
      expect(ps.code, ps.stderr).toBe(0);
      const psInputs = seen();
      expect(psInputs.map((entry) => entry.hook)).toEqual(MEMBERS.map((member) => member.hook));
      for (const { input } of psInputs) {
        expect(input.tool_name).toBe("Bash");
        expect(input.aidlc_shell).toBe("powershell");
        expect(input.tool_input).toEqual({ command: "Get-ChildItem" });
      }
      const sh = runGroup(project, bash("ls"));
      expect(sh.code, sh.stderr).toBe(0);
      const shInputs = seen();
      expect(shInputs.map((entry) => entry.hook)).toEqual(MEMBERS.map((member) => member.hook));
      for (const { input } of shInputs) {
        expect(input.tool_name).toBe("Bash");
        expect(input).not.toHaveProperty("aidlc_shell");
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("runtime integrity: a PowerShell write to a hook is refused, a PowerShell read passes", () => {
    const project = scratchProject();
    try {
      const write = runGroup(project, powerShell("Set-Content -Path .claude\\hooks\\aidlc-review-freeze.ts -Value x"));
      expect(write.code).toBe(2);
      expect(write.stderr).toContain("AIDLC runtime records and hooks belong to the harness");
      const read = runGroup(project, powerShell("Get-Content README.md"));
      expect(read.code, read.stderr).toBe(0);
      expect(read.stdout).toBe("");
      // The Bash spelling is refused as before.
      expect(runGroup(project, bash("echo x > .claude/hooks/aidlc-review-freeze.ts")).code).toBe(2);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("state transitions: a helper's PowerShell lifecycle command is refused, its other commands pass", () => {
    const project = scratchProject();
    try {
      const helper = { agent_type: "aidlc-product-lead-agent" };
      const refused = runGroup(project, powerShell("& 'C:\\tools\\AIDLC.CMD' next --resume", helper));
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("only the main workflow session can change stage status or routing");
      const passed = runGroup(project, powerShell("Get-Content README.md", helper));
      expect(passed.code, passed.stderr).toBe(0);
      expect(runGroup(project, bash("aidlc next --resume", helper)).code).toBe(2);
      expect(runGroup(project, bash("git status --short", helper)).code).toBe(0);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
  test("plan approval: a PowerShell write waits for the code plan, a PowerShell read runs", () => {
    const project = scratchProject();
    try {
      const write = runGroup(project, powerShell("Set-Content -Path src\\app.ts -Value x"));
      expect(write.code).toBe(2);
      expect(write.stderr).toContain("code-generation-plan.md is missing or empty");
      const read = runGroup(project, powerShell("Get-Content src\\app.ts"));
      expect(read.code, read.stderr).toBe(0);
      expect(runGroup(project, bash("echo x > src/app.ts")).code).toBe(2);
      expect(runGroup(project, bash("cat src/app.ts")).code).toBe(0);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("t-claude-guard-group the release check reads the group as a hook that ran", () => {
  // The Preview and stable Release workflows run scripts/ci-update-from-previous.ts,
  // which runs every hook command the refreshed project wires and requires its
  // phase trace to show the hook loaded and ended with code 0
  // (hooksTracedToCompletion). A registration that runs its members in this
  // process has to leave that same shape, or a release would fail its update
  // check on every OS while the person sees nothing wrong. The check's own
  // predicate is imported here so it cannot drift from what the group traces.
  test("the check's own predicate sees the group load and finish, as it does a single hook", () => {
    const project = scratchProject();
    try {
      const trace = join(project, "trace-allow");
      // The check pipes `{}`: no tool name, so every member runs and judges it.
      const r = runGroup(project, {}, trace);
      expect(r.code, r.stderr).toBe(0);
      expect([...hooksTracedToCompletion(trace)]).toEqual([PRE_TOOL_USE_GROUP_TARGET]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a refused call does not read as a clean run, as a single hook's refusal does not", () => {
    const project = scratchProject();
    try {
      const capture = join(project, "members.ndjson");
      for (const member of MEMBERS) {
        standIn(
          project,
          member.hook,
          capture,
          member.hook === "review-freeze"
            ? { code: 2, stderr: "STANDIN-FREEZE: that file is frozen.\n" }
            : { code: 0 },
        );
      }
      const trace = join(project, "trace-refuse");
      const r = runGroup(project, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }, trace);
      expect(r.code).toBe(2);
      expect([...hooksTracedToCompletion(trace)]).toEqual([]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("t-claude-guard-group the same refusal over and over stops the turn", () => {
  // #1344: an agent that retries a refused call instead of reading the refusal
  // burns tokens until someone notices. The fifth identical refusal in a row
  // in one chat stops Claude Code's turn (`continue: false`) and tells the
  // person why; anything in between starts the count over.
  const SESSION = "refusal-streak-session";

  /** Every member lets the call through, but review-freeze refuses any command naming REFUSE. */
  function refusingFreeze(project: string): void {
    for (const member of MEMBERS) {
      standIn(project, member.hook, join(project, "members.ndjson"), { code: 0 });
    }
    writeFileSync(
      join(project, ".claude", "hooks", "aidlc-review-freeze.ts"),
      [
        "export async function run(input: string): Promise<number> {",
        "  const command = String(JSON.parse(input).tool_input?.command ?? \"\");",
        "  if (!command.includes(\"REFUSE\")) return 0;",
        "  process.stderr.write(\"STANDIN-FREEZE: that file is frozen.\\n\");",
        "  return 2;",
        "}",
        "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
      ].join("\n"),
      "utf-8",
    );
  }

  function call(project: string, command: string, session: string | null = SESSION, description?: string) {
    const r = runGroup(project, {
      hook_event_name: "PreToolUse",
      ...(session === null ? {} : { session_id: session }),
      tool_name: "Bash",
      tool_input: { command, ...(description === undefined ? {} : { description }) },
    });
    const decision = r.stdout.trim()
      ? JSON.parse(r.stdout) as {
        continue?: boolean;
        stopReason?: string;
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      }
      : null;
    return { code: r.code, stderr: r.stderr, decision };
  }

  test("the fifth identical refusal in a row stops the turn with a line for the person, and the count starts over", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      for (let i = 1; i <= 4; i++) {
        const r = call(project, "touch REFUSE");
        expect(r.code, r.stderr).toBe(2);
        expect(r.decision?.hookSpecificOutput?.permissionDecision, `refusal ${i}`).toBe("deny");
        expect(r.decision?.continue, `refusal ${i}`).toBeUndefined();
      }
      const fifth = call(project, "touch REFUSE");
      expect(fifth.code).toBe(2);
      expect(fifth.decision?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(fifth.decision?.hookSpecificOutput?.permissionDecisionReason).toContain("STANDIN-FREEZE");
      expect(fifth.decision?.continue).toBe(false);
      expect(fifth.decision?.stopReason).toBe(
        "AI-DLC stopped the agent: it tried the same Bash call 5 times in a row, and AI-DLC refused it each time for the same reason. Ask the agent why, or tell it what to do next.",
      );
      // After the stop the person decides; the agent's next try is counted from one.
      const sixth = call(project, "touch REFUSE");
      expect(sixth.decision?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(sixth.decision?.continue).toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a line this chat keeps for the person waits through that stop, and the stop says nothing of it", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      const kept = ["The review left one point open: Functional Design R-01 (major: It is not covered).", "beta's work is in the shared line now."];
      expect(addPendingPersonLines(project, SESSION, kept, { forReply: true, tool: true })).toBe(true);
      for (let i = 0; i < 4; i++) call(project, "touch REFUSE");
      expect(call(project, "touch REFUSE").decision?.stopReason).toBe(
        "AI-DLC stopped the agent: it tried the same Bash call 5 times in a row, and AI-DLC refused it each time for the same reason. Ask the agent why, or tell it what to do next.",
      );
      expect(pendingPersonLines(project, SESSION).lines).toEqual(kept);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a message the person writes starts the count over, so the agent's first try after it never stops the turn", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      for (let i = 0; i < 4; i++) expect(call(project, "touch REFUSE").decision?.continue).toBeUndefined();
      // The agent ends its turn asking in prose; the person answers.
      const said = runGroup(project, {
        hook_event_name: "UserPromptSubmit",
        session_id: SESSION,
        prompt: "Leave that file alone and carry on with the rest.",
      }, undefined, "record-human-turn");
      expect(said.code, said.stderr).toBe(0);
      for (let i = 1; i <= 4; i++) {
        const r = call(project, "touch REFUSE");
        expect(r.decision?.hookSpecificOutput?.permissionDecision).toBe("deny");
        expect(r.decision?.continue, `refusal ${i} after the person wrote`).toBeUndefined();
      }
      // The agent's own loop after their answer still stops at five.
      expect(call(project, "touch REFUSE").decision?.continue).toBe(false);
      // A message in another chat leaves this chat's count alone.
      for (let i = 0; i < 4; i++) call(project, "touch REFUSE");
      runGroup(project, { hook_event_name: "UserPromptSubmit", session_id: `${SESSION}-other`, prompt: "hello" }, undefined, "record-human-turn");
      expect(call(project, "touch REFUSE").decision?.continue).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a call let through between refusals starts the count over", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      for (let i = 0; i < 4; i++) expect(call(project, "touch REFUSE").decision?.continue).toBeUndefined();
      const allowed = call(project, "ls");
      expect(allowed.code, allowed.stderr).toBe(0);
      for (let i = 0; i < 4; i++) {
        const r = call(project, "touch REFUSE");
        expect(r.decision?.hookSpecificOutput?.permissionDecision).toBe("deny");
        expect(r.decision?.continue, `refusal ${i + 1} after the allowed call`).toBeUndefined();
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("the usage fold that runs beside the group on every call, and a reworded description, do not start the count over", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      let last: ReturnType<typeof call> | null = null;
      for (let i = 1; i <= 5; i++) {
        const fold = runGroup(project, {
          hook_event_name: "PreToolUse",
          session_id: SESSION,
          tool_name: "Bash",
          tool_input: { command: "touch REFUSE" },
        }, undefined, "fold-usage");
        expect(fold.code, fold.stderr).toBe(0);
        last = call(project, "touch REFUSE", SESSION, `try number ${i}`);
        if (i < 5) expect(last.decision?.continue, `refusal ${i}`).toBeUndefined();
      }
      expect(last?.decision?.continue).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("different refused calls, or calls from another chat, do not add up", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      for (let i = 0; i < 6; i++) {
        const r = call(project, i % 2 === 0 ? "touch REFUSE-a" : "touch REFUSE-b");
        expect(r.decision?.continue, `alternating refusal ${i + 1}`).toBeUndefined();
      }
      for (let i = 0; i < 6; i++) {
        const r = call(project, "touch REFUSE", `${SESSION}-${i % 2}`);
        expect(r.decision?.continue, `two chats, refusal ${i + 1}`).toBeUndefined();
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a payload with no chat to count in never stops", () => {
    const project = scratchProject();
    try {
      refusingFreeze(project);
      for (let i = 0; i < 6; i++) {
        const r = call(project, "touch REFUSE", null);
        expect(r.decision?.hookSpecificOutput?.permissionDecision).toBe("deny");
        expect(r.decision?.continue, `refusal ${i + 1}`).toBeUndefined();
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
