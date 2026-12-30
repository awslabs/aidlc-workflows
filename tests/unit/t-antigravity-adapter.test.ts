// covers: file:harness/antigravity/hooks/aidlc-antigravity-adapter.ts
//
// Contract tests for the Antigravity camelCase protojson hook adapter:
// SessionStart context injection, PreInvocation human-turn recording and atomic
// deduplication, PreToolUse tool mapping / ask_question gating / reviewer
// attribution ledger (concurrent chats, ambiguous spawns, nested delegation),
// PostToolUse cleanup, Stop continuation handling, and malformed-input safety.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT, seedWorkspaceShell, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";

let projectDir = "";
let adapterPath = "";

function runAdapter(
  target: string,
  payload: unknown,
  cwdOverride = projectDir,
): { code: number; json: Record<string, unknown> } {
  const res = Bun.spawnSync(["bun", adapterPath, target], {
    cwd: cwdOverride,
    stdin: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf-8"),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIDLC_PROJECT_DIR: projectDir },
  });
  const text = res.stdout.toString("utf-8").trim();
  return { code: res.exitCode ?? 1, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function seedRunningIntent(intent = "261225-test", status = "Running"): string {
  const intentsDir = join(projectDir, "aidlc", "spaces", "default", "intents");
  const intentDir = join(intentsDir, intent);
  mkdirSync(intentDir, { recursive: true });
  writeFileSync(join(intentsDir, "active-intent"), `${intent}\n`, "utf-8");
  writeFileSync(
    join(intentDir, "aidlc-state.md"),
    `# AI-DLC State\n- **Status**: ${status}\n- **Current Stage**: code-generation\n`,
    "utf-8",
  );
  return intentDir;
}

beforeAll(() => {
  projectDir = mkdtempSync(join(tmpdir(), "aidlc-antigravity-adapter-"));
  cpSync(join(REPO_ROOT, "dist", "antigravity", ".aidlc"), join(projectDir, ".aidlc"), {
    recursive: true,
  });
  cpSync(join(REPO_ROOT, "dist", "antigravity", ".agents"), join(projectDir, ".agents"), {
    recursive: true,
  });
  adapterPath = join(projectDir, ".aidlc", "hooks", "aidlc-antigravity-adapter.ts");
});

afterAll(() => {
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

describe("antigravity hook adapter contract", () => {
  test("malformed stdin emits explicit allow on PreToolUse and empty JSON elsewhere", () => {
    const guard = runAdapter("guard-tool-call", "{not-json");
    expect(guard.code).toBe(0);
    expect(guard.json).toEqual({ decision: "allow" });

    const pre = runAdapter("pre-invocation", "{not-json");
    expect(pre.code).toBe(0);
    expect(pre.json).toEqual({});
  });

  test("session-start emits valid injectSteps envelope", () => {
    const res = runAdapter("session-start", {
      hookEventName: "SessionStart",
      cwd: projectDir,
      workspacePaths: [projectDir],
      conversationId: "conv-session-1",
    });
    expect(res.code).toBe(0);
    expect(Object.keys(res.json)).toEqual(["injectSteps"]);
    const steps = res.json.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps[0].systemMessage.systemMessage).toContain("conv-session-1");
  });

  test("pre-invocation ignores non-zero invocationNum, deduplicates with initialNumSteps, and never drops when initialNumSteps is absent", () => {
    const skip = runAdapter("pre-invocation", {
      hookEventName: "PreInvocation",
      cwd: projectDir,
      conversationId: "conv-turn-1",
      invocationNum: 1,
      initialNumSteps: 4,
      lastUserInput: "hello",
    });
    expect(skip.code).toBe(0);
    expect(skip.json).toEqual({});

    runAdapter("pre-invocation", {
      hookEventName: "PreInvocation",
      cwd: projectDir,
      conversationId: "conv-turn-1",
      invocationNum: 0,
      initialNumSteps: 4,
      lastUserInput: "build an api",
    });
    runAdapter("pre-invocation", {
      hookEventName: "PreInvocation",
      cwd: projectDir,
      conversationId: "conv-turn-1",
      invocationNum: 0,
      initialNumSteps: 4,
      lastUserInput: "build an api",
    });
    // Without initialNumSteps, repeated replies must not be collapsed into one marker.
    runAdapter("pre-invocation", {
      hookEventName: "PreInvocation",
      cwd: projectDir,
      conversationId: "conv-turn-1",
      invocationNum: 0,
      lastUserInput: "Approve",
    });

    const turnDir = join(projectDir, "aidlc", ".aidlc-engine", "sessions", "antigravity-turns");
    expect(existsSync(turnDir)).toBe(true);
    expect(readdirSync(turnDir).filter((f) => f.endsWith(".seen")).length).toBe(1);
  });

  test("guard-tool-call denies ask_question only on an active Running workflow (anchored status)", () => {
    const idle = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      cwd: projectDir,
      conversationId: "conv-picker-idle",
      toolCall: { id: "call-idle", name: "ask_question", args: {} },
    });
    expect(idle.code).toBe(0);
    expect(idle.json.decision).toBe("allow");

    // Non-Running status mentioning Running in prose must still allow pickers.
    seedRunningIntent("261225-done", "Completed");
    const completed = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      cwd: projectDir,
      conversationId: "conv-picker-done",
      toolCall: { id: "call-done", name: "ask_question", args: {} },
    });
    expect(completed.code).toBe(0);
    expect(completed.json.decision).toBe("allow");

    // Active Running workflow denies ask_question with numbered-prose guidance.
    seedRunningIntent("261225-run", "Running");
    const active = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      cwd: projectDir,
      conversationId: "conv-picker-active",
      toolCall: { id: "call-active", name: "ask_question", args: {} },
    });
    expect(active.code).toBe(0);
    expect(active.json.decision).toBe("deny");
    expect(String(active.json.reason)).toContain("numbered prose");

    rmSync(join(projectDir, "aidlc", "spaces"), { recursive: true, force: true });
  });

  test("subagent ledger tracks spawn/clear and keeps known main conversations unattributed", () => {
    // Register two independent main conversations.
    runAdapter("session-start", { hookEventName: "SessionStart", conversationId: "main-a" });
    runAdapter("session-start", { hookEventName: "SessionStart", conversationId: "main-b" });

    // main-a spawns a reviewer subagent.
    const spawn = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      conversationId: "main-a",
      toolCall: { id: "sub-call-1", name: "invoke_subagent", args: { TypeName: "aidlc-architecture-reviewer-agent" } },
    });
    expect(spawn.code).toBe(0);
    expect(spawn.json.decision).toBe("allow");

    // Another known main conversation (main-b) is never blocked by main-a's spawn.
    const mainB = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      conversationId: "main-b",
      toolCall: { id: "read-b", name: "read_file", args: { Path: join(projectDir, "README.md") } },
    });
    expect(mainB.code).toBe(0);
    expect(mainB.json.decision).toBe("allow");

    // Ambiguous subagent conversation with a nested invoke_subagent call is denied.
    const nested = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      conversationId: "unknown-child",
      toolCall: { id: "nested-1", name: "invoke_subagent", args: { TypeName: "coder" } },
    });
    expect(nested.code).toBe(0);
    expect(nested.json.decision).toBe("deny");
    expect(String(nested.json.reason)).toContain("nested delegation");

    // Delegated/ambiguous subagents cannot bypass delegation fences via send_message,
    // while known main conversations remain allowed.
    const delegatedMsg = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      conversationId: "unknown-child",
      toolCall: { id: "msg-1", name: "send_message", args: { Recipient: "peer", Message: "hi" } },
    });
    expect(delegatedMsg.code).toBe(0);
    expect(delegatedMsg.json.decision).toBe("deny");
    expect(String(delegatedMsg.json.reason)).toContain("send_message");

    const mainMsg = runAdapter("guard-tool-call", {
      hookEventName: "PreToolUse",
      conversationId: "main-b",
      toolCall: { id: "msg-2", name: "send_message", args: { Recipient: "child", Message: "continue" } },
    });
    expect(mainMsg.code).toBe(0);
    expect(mainMsg.json.decision).toBe("allow");

    // PostToolUse clears the spawn record cleanly.
    const clear = runAdapter("post-tool", {
      hookEventName: "PostToolUse",
      conversationId: "main-a",
      toolCall: { id: "sub-call-1", name: "invoke_subagent", args: { TypeName: "aidlc-architecture-reviewer-agent" } },
    });
    expect(clear.code).toBe(0);
    expect(clear.json).toEqual({});

    const subagentDir = join(projectDir, "aidlc", ".aidlc-engine", "sessions", "antigravity-subagents");
    expect(readdirSync(subagentDir).filter((f) => f.startsWith("spawn-")).length).toBe(0);
  });

  test("stop honors terminal terminationReason and emits valid JSON", () => {
    const canceled = runAdapter("continue-workflow", {
      hookEventName: "Stop",
      cwd: projectDir,
      conversationId: "conv-stop-1",
      continuationActive: false,
      terminationReason: "USER_CANCELED",
    });
    expect(canceled.code).toBe(0);
    expect(canceled.json).toEqual({});

    const normal = runAdapter("continue-workflow", {
      hookEventName: "Stop",
      cwd: projectDir,
      conversationId: "conv-stop-1",
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(normal.code).toBe(0);
    expect(typeof normal.json).toBe("object");
  });

  test("hooks.json matches read_file, view_file, multi_replace_file_content, and send_message", () => {
    const hooks = JSON.parse(readFileSync(join(projectDir, ".agents", "hooks.json"), "utf-8")) as {
      aidlc: {
        PreToolUse: Array<{ matcher: string }>;
        PostToolUse: Array<{ matcher: string }>;
      };
    };
    const pre = hooks.aidlc.PreToolUse[0].matcher;
    const post = hooks.aidlc.PostToolUse[0].matcher;
    expect(pre).toContain("read_file");
    expect(pre).toContain("view_file");
    expect(pre).toContain("multi_replace_file_content");
    expect(pre).toContain("send_message");
    expect(post).toContain("multi_replace_file_content");
    expect(post).not.toContain("send_message");
  });

  test("mapTool extracts ReplacementChunks for multi_replace_file_content", async () => {
    const { mapTool } = (await import(adapterPath)) as {
      mapTool: (toolCall: { name: string; args: Record<string, unknown> }) => {
        name: string;
        input: Record<string, unknown>;
      };
    };
    const mapped = mapTool({
      name: "multi_replace_file_content",
      args: {
        TargetFile: "/tmp/example.ts",
        ReplacementChunks: [
          { TargetContent: "const a = 1;", ReplacementContent: "const a = 2;" },
          { TargetContent: "const b = 3;", ReplacementContent: "const b = 4;" },
        ],
      },
    });
    expect(mapped).toEqual({
      name: "Edit",
      input: {
        file_path: "/tmp/example.ts",
        old_string: "const a = 1;\nconst b = 3;",
        new_string: "const a = 2;\nconst b = 4;",
      },
    });
  });

  test("promptHookRanRecently falls back to pre-workflow record-human-turn heartbeat", async () => {
    const { promptHookRanRecently, hooksHealthReadDir } = (await import(
      join(projectDir, ".aidlc", "tools", "aidlc-lib.ts")
    )) as {
      promptHookRanRecently: (dir?: string) => boolean;
      hooksHealthReadDir: (dir: string) => string;
    };
    const workDir = mkdtempSync(join(tmpdir(), "aidlc-antigravity-turn1-"));
    try {
      seedWorkspaceShell(workDir);
      writeFileSync(seededStateFile(workDir), "# AI-DLC State\n- **Status**: Running\n", "utf-8");
      const ownHealth = hooksHealthReadDir(workDir);
      const preHealth = join(workDir, "aidlc", "spaces", "default", "intents", ".aidlc-engine", "hooks-health");
      expect(ownHealth).toBe(join(seededRecordDir(workDir), ".aidlc-engine", "hooks-health"));
      mkdirSync(preHealth, { recursive: true });
      writeFileSync(join(preHealth, "record-human-turn.last"), `${new Date().toISOString()}\n`, "utf-8");
      expect(promptHookRanRecently(workDir)).toBe(true);
      // An existing stale intent-local heartbeat must not be masked by preHealth.
      mkdirSync(ownHealth, { recursive: true });
      writeFileSync(join(ownHealth, "record-human-turn.last"), "2020-01-01T00:00:00.000Z\n", "utf-8");
      expect(promptHookRanRecently(workDir)).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
