#!/usr/bin/env bun
// aidlc-antigravity-adapter.ts — the Antigravity hook shim (AUTHORED shell
// file; core aidlc-*.ts hook bodies live beside it and stay byte-shared).
//
// Antigravity hooks use camelCase protojson stdin/stdout and run with cwd set
// to the folder containing hooks.json (.agents/). Each hooks.json command runs
// `cd .. &&` so process.cwd() is the project root. Key contract differences
// from Claude Code:
//   1. No UserPromptSubmit, SubagentStart, SubagentStop, or PreCompact events.
//      Human-turn recording rides PreInvocation at invocationNum === 0 using
//      lastUserInput, atomically deduplicated per (conversationId, step, hash).
//   2. PreToolUse denies via exit 0 + {"decision":"deny","reason":"..."} JSON
//      (never exit 2 + stderr). Stop continues via {"decision":"continue",
//      "reason":"..."}.
//   3. PostToolUse omits tool stdout (only toolCall + error arrive).
//   4. Subagent attribution rides invoke_subagent PreToolUse/PostToolUse with a
//      main-conversation marker registry so concurrent top-level chats are
//      never mis-attributed as delegated specialists.
//
// Usage (wired in .agents/hooks.json via `cd .. &&`):
//   bun .aidlc/hooks/aidlc-antigravity-adapter.ts <target>
// where <target> in session-start | pre-invocation | guard-tool-call |
//                   post-tool | continue-workflow

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decideFence,
  enterHookWorkflow,
  recordHookDrop,
  recordPreWorkflowHeartbeat,
  resolveWorkflowSelection,
  runHookHere,
  sessionsDir,
  stateFilePathForSelection,
  workflowParticipation,
  writeSessionPidAncestry,
} from "../tools/aidlc-lib.ts";
import { writeChatUnlessNamed } from "../tools/aidlc-record-core.ts";
import { bunLaunchFlags } from "../tools/aidlc-runtime-paths.ts";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const LEDGER_TTL_MS = 30 * 60 * 1000;
const TURN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TURN_MARKERS = 200;
const AMBIGUOUS_REVIEWER = "__aidlc_ambiguous_reviewer__";
const REVIEW_AGENT_RE = /^aidlc-(architecture-reviewer|product-lead)-agent$/;
const STOP_TERMINAL_REASONS = new Set([
  "USER_CANCELED",
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "TERMINAL_CUSTOM_HOOK",
]);

interface AntigravityToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface AntigravityHookInput {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  stepIdx?: number;
  toolCall?: AntigravityToolCall;
  error?: string;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

interface SubagentEntry {
  agent: string;
  parent: string;
  callId: string;
  startedAt: number;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function emitJson(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function firstString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

export function mapTool(toolCall?: AntigravityToolCall): { name: string; input: Record<string, unknown> } {
  const rawName = toolCall?.name ?? "";
  const args = toolCall?.args ?? {};
  switch (rawName) {
    case "run_command":
      return { name: "Bash", input: { command: firstString(args, ["CommandLine", "command"]) ?? "" } };
    case "write_file":
    case "write_to_file":
      return {
        name: "Write",
        input: {
          file_path: firstString(args, ["Path", "TargetFile", "file_path", "path"]) ?? "",
          content: firstString(args, ["Content", "CodeContent", "content"]) ?? "",
        },
      };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const chunks = Array.isArray(args.ReplacementChunks)
        ? (args.ReplacementChunks as Array<Record<string, unknown>>)
        : [];
      const chunkOld = chunks
        .map((chunk) => (typeof chunk?.TargetContent === "string" ? chunk.TargetContent : ""))
        .filter((part) => part.length > 0)
        .join("\n");
      const chunkNew = chunks
        .map((chunk) => (typeof chunk?.ReplacementContent === "string" ? chunk.ReplacementContent : ""))
        .filter((part) => part.length > 0)
        .join("\n");
      return {
        name: "Edit",
        input: {
          file_path: firstString(args, ["Path", "TargetFile", "file_path", "path"]) ?? "",
          old_string: firstString(args, ["Target", "TargetContent", "old_string"]) ?? chunkOld,
          new_string: firstString(args, ["Replacement", "ReplacementContent", "new_string"]) ?? chunkNew,
        },
      };
    }
    case "read_file":
    case "view_file":
      return {
        name: "Read",
        input: {
          file_path: firstString(args, ["Path", "AbsolutePath", "file_path", "path"]) ?? "",
        },
      };
    case "invoke_subagent":
      return {
        name: "Task",
        input: {
          subagent_type: firstString(args, ["TypeName", "Role", "subagent_type"]) ?? "",
          description: firstString(args, ["Role", "description"]) ?? "",
          prompt: firstString(args, ["Prompt", "prompt"]) ?? "",
        },
      };
    default:
      return { name: rawName, input: args };
  }
}

export async function run(
  target: string,
  input: string,
  _extraArgs: string[] = [],
): Promise<number> {
  let payload: AntigravityHookInput = {};
  if (input.trim().length > 0) {
    try {
      payload = JSON.parse(input) as AntigravityHookInput;
    } catch {
      if (target === "guard-tool-call") {
        emitJson({ decision: "allow" });
        return 0;
      }
      if (target !== "continue-workflow") {
        emitJson({});
        return 0;
      }
    }
  }

  // hooks.json runs `cd .. &&` from .agents/, so process.cwd() is the trusted
  // project root; payload.cwd is never preferred over it so a sub-directory or
  // sibling-worktree call cannot redirect guards away from .aidlc/ and aidlc/.
  const projectDirRaw =
    process.env.AIDLC_PROJECT_DIR ??
    process.cwd() ??
    payload.workspacePaths?.[0] ??
    payload.cwd ??
    ".";
  const projectDir = isAbsolute(projectDirRaw)
    ? projectDirRaw
    : resolve(process.cwd(), projectDirRaw);
  const sessionId = payload.conversationId ?? "";
  const projectPins: Record<string, string> = {
    AIDLC_PROJECT_DIR: projectDir,
    CLAUDE_PROJECT_DIR: projectDir,
    ...(sessionId ? { AIDLC_ANTIGRAVITY_SESSION_ID: sessionId } : {}),
  };
  const projectEnv = { ...process.env, ...projectPins };

  function dropContext(): { intent?: string; space?: string } {
    try {
      const sel = resolveWorkflowSelection(projectDir, sessionId ? { sessionId } : {});
      if (sel.intent !== null) return { intent: sel.intent, space: sel.space };
    } catch {
      // fall back to default record
    }
    return {};
  }

  function recordFailure(
    hook: string,
    result: { stderr: string; code: number; signal: string | null },
  ): void {
    const how = result.signal === null ? `exited ${result.code}` : `was stopped by ${result.signal}`;
    const line = result.stderr.trim().slice(0, 240) || "no error output";
    const ctx = dropContext();
    recordHookDrop(
      projectDir,
      hook,
      `${hook} ${how} under the Antigravity adapter: ${line}`,
      ctx.intent,
      ctx.space,
    );
  }

  function runCore(
    hookFile: string,
    stdinText: string,
  ): { stdout: string; stderr: string; code: number; signal: string | null } {
    const executable = process.env.AIDLC_COMPILED_EXECUTABLE;
    const hook = hookFile.replace(/^aidlc-|\.ts$/g, "");
    const authorityToken = hook === "record-human-turn" ? randomUUID() : "";
    const command = executable
      ? authorityToken
        ? [executable, "--internal-aidlc-record-human-turn", join(HOOKS_DIR, hookFile)]
        : [executable, "engine", "hook", hook]
      : authorityToken
        ? [
            process.execPath,
            ...bunLaunchFlags(),
            join(HOOKS_DIR, "..", "tools", "aidlc.ts"),
            "--internal-aidlc-record-human-turn",
            join(HOOKS_DIR, hookFile),
          ]
        : [process.execPath, ...bunLaunchFlags(), join(HOOKS_DIR, hookFile)];
    const r = Bun.spawnSync(command, {
      stdin: Buffer.from(stdinText, "utf-8"),
      stdout: "pipe",
      stderr: "pipe",
      cwd: projectDir,
      env: authorityToken
        ? { ...projectEnv, AIDLC_INTERNAL_HUMAN_TURN_TOKEN: authorityToken }
        : projectEnv,
    });
    return {
      stdout: r.stdout?.toString() ?? "",
      stderr: r.stderr?.toString() ?? "",
      code: r.exitCode ?? 1,
      signal: r.exitCode === null ? (r.signalCode ?? "a signal") : null,
    };
  }

  async function runGuard(
    hookFile: string,
    stdinText: string,
  ): Promise<{ stdout: string; stderr: string; code: number; signal: string | null }> {
    const here = await runHookHere(join(HOOKS_DIR, hookFile), stdinText, projectPins);
    return here === null ? runCore(hookFile, stdinText) : { ...here, signal: null };
  }

  async function blockedByGuard(hookFile: string, stdinText: string): Promise<boolean> {
    const r = await runGuard(hookFile, stdinText);
    if (r.code === 0) return false;
    if (r.code !== 2) {
      recordFailure(hookFile.replace(/^aidlc-|\.ts$/g, ""), r);
      return false;
    }
    emitJson({
      decision: "deny",
      reason: r.stderr.trim() || "Blocked by AI-DLC guard hook.",
    });
    return true;
  }

  const subagentDir = join(sessionsDir(projectDir), "antigravity-subagents");
  const turnDir = join(sessionsDir(projectDir), "antigravity-turns");

  function mainMarker(id: string): string {
    return join(subagentDir, `main-${digest(id)}.marker`);
  }

  function registerMain(): void {
    if (!sessionId) return;
    try {
      mkdirSync(subagentDir, { recursive: true });
      const path = mainMarker(sessionId);
      const now = new Date();
      try {
        utimesSync(path, now, now);
      } catch {
        writeFileSync(path, "", "utf8");
      }
    } catch {
      // best effort
    }
  }

  function isKnownMain(id: string): boolean {
    if (!id) return false;
    try {
      const path = mainMarker(id);
      if (!statSync(path).isFile()) return false;
      utimesSync(path, new Date(), new Date());
      return true;
    } catch {
      return false;
    }
  }

  function delegateChecksStandAside(): boolean {
    const workflow = enterHookWorkflow(projectDir, sessionId || undefined);
    try {
      return (["reviewer-scope", "state-transition"] as const).every(
        (fence) => decideFence(projectDir, fence).decision === "stand-aside",
      );
    } catch {
      return false;
    } finally {
      workflow.restore();
    }
  }

  function writeSpawn(agent: string, callId: string): boolean {
    if (!sessionId || !callId || !agent) return false;
    registerMain();
    const targetFile = join(subagentDir, `spawn-${digest(sessionId)}-${digest(callId)}.json`);
    const pendingFile = `${targetFile}.${process.pid}.tmp`;
    const entry: SubagentEntry = { agent, parent: sessionId, callId, startedAt: Date.now() };
    try {
      mkdirSync(subagentDir, { recursive: true });
      writeFileSync(pendingFile, JSON.stringify(entry), "utf8");
      renameSync(pendingFile, targetFile);
      runCore(
        "aidlc-log-subagent.ts",
        JSON.stringify({
          hook_event_name: "SubagentStart",
          agent_type: agent,
          session_id: sessionId,
        }),
      );
      return true;
    } catch {
      rmSync(pendingFile, { force: true });
      rmSync(targetFile, { force: true });
      return false;
    }
  }

  function clearSpawn(callId: string): string {
    if (!sessionId) return "";
    if (callId) {
      const file = join(subagentDir, `spawn-${digest(sessionId)}-${digest(callId)}.json`);
      if (!existsSync(file)) return "";
      try {
        const entry = JSON.parse(readFileSync(file, "utf8")) as Partial<SubagentEntry>;
        rmSync(file, { force: true });
        return typeof entry.agent === "string" ? entry.agent : "";
      } catch {
        rmSync(file, { force: true });
        return "";
      }
    }
    if (!existsSync(subagentDir)) return "";
    let lastAgent = "";
    for (const file of readdirSync(subagentDir)) {
      if (!file.startsWith("spawn-") || !file.endsWith(".json")) continue;
      const full = join(subagentDir, file);
      try {
        const entry = JSON.parse(readFileSync(full, "utf8")) as Partial<SubagentEntry>;
        if (entry.parent === sessionId) {
          lastAgent = typeof entry.agent === "string" ? entry.agent : lastAgent;
          rmSync(full, { force: true });
        }
      } catch {
        rmSync(full, { force: true });
      }
    }
    return lastAgent;
  }

  function activeSubagent(): string {
    if (!sessionId || isKnownMain(sessionId) || !existsSync(subagentDir)) return "";
    const live: Array<{ path: string; entry: SubagentEntry }> = [];
    let unreadable = false;
    for (const file of readdirSync(subagentDir)) {
      if (!file.startsWith("spawn-") || !file.endsWith(".json")) continue;
      const full = join(subagentDir, file);
      try {
        if (Date.now() - statSync(full).mtimeMs > LEDGER_TTL_MS) {
          rmSync(full, { force: true });
          continue;
        }
        const entry = JSON.parse(readFileSync(full, "utf8")) as SubagentEntry;
        if (!entry.agent || !entry.parent || !entry.callId) {
          unreadable = true;
          continue;
        }
        if (entry.parent === sessionId) return "";
        live.push({ path: full, entry });
      } catch {
        unreadable = true;
      }
    }
    if (unreadable) return AMBIGUOUS_REVIEWER;
    if (live.length === 0) return "";
    const now = new Date();
    for (const { path } of live) {
      try {
        utimesSync(path, now, now);
      } catch {
        // best effort
      }
    }
    const agents = new Set(live.map((item) => item.entry.agent));
    if (agents.size === 1) return [...agents][0];
    const reviewers = [...agents].filter((name) => REVIEW_AGENT_RE.test(name));
    return reviewers.length === 1 ? reviewers[0] : AMBIGUOUS_REVIEWER;
  }

  function pruneTurnMarkers(): void {
    try {
      const files = readdirSync(turnDir)
        .filter((name) => name.endsWith(".seen"))
        .map((name) => {
          const full = join(turnDir, name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      const cutoff = Date.now() - TURN_TTL_MS;
      for (let i = 0; i < files.length; i++) {
        if (i >= MAX_TURN_MARKERS || files[i].mtime < cutoff) {
          rmSync(files[i].full, { force: true });
        }
      }
    } catch {
      // best effort
    }
  }

  function workflowIsRunning(): boolean {
    try {
      const selection = resolveWorkflowSelection(
        projectDir,
        sessionId ? { sessionId } : {},
      );
      if (selection.intent === null) return false;
      if (workflowParticipation(projectDir, selection) === "outsider") return false;
      const statePath = stateFilePathForSelection(projectDir, selection);
      if (!statePath || !existsSync(statePath)) return false;
      const match = /^- \*\*Status\*\*:\s*(\S+)\s*$/m.exec(readFileSync(statePath, "utf8"));
      return match?.[1] === "Running";
    } catch {
      return false;
    }
  }

  const mapped = mapTool(payload.toolCall);
  const callId = payload.toolCall?.id ?? "";

  function claudeShaped(eventName: string, agent: string): string {
    return JSON.stringify({
      hook_event_name: eventName,
      tool_name: mapped.name,
      tool_input: mapped.input,
      cwd: projectDir,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(callId ? { tool_use_id: callId } : {}),
      ...(agent && agent !== AMBIGUOUS_REVIEWER ? { agent_type: agent } : {}),
    });
  }

  switch (target) {
    case "session-start": {
      registerMain();
      recordPreWorkflowHeartbeat(projectDir, "antigravity");
      const r = runCore(
        "aidlc-session-start.ts",
        JSON.stringify({
          hook_event_name: "SessionStart",
          source: "startup",
          ...(sessionId ? { session_id: sessionId } : {}),
        }),
      );
      if (r.code !== 0) recordFailure("session-start", r);
      try {
        const parsed = JSON.parse(r.stdout) as { additionalContext?: string };
        if (parsed.additionalContext) {
          emitJson({
            injectSteps: [{ systemMessage: { systemMessage: parsed.additionalContext } }],
          });
          return 0;
        }
      } catch {
        // fail open with empty object
      }
      emitJson({});
      return 0;
    }

    case "pre-invocation": {
      if (payload.invocationNum !== 0 || !payload.lastUserInput?.trim()) {
        emitJson({});
        return 0;
      }
      registerMain();
      recordPreWorkflowHeartbeat(projectDir, "antigravity");
      // Without both conversationId and initialNumSteps, never deduplicate so
      // repeated replies ("1", "Approve") in different turns are never dropped.
      let marker: string | null = null;
      if (sessionId && typeof payload.initialNumSteps === "number") {
        mkdirSync(turnDir, { recursive: true });
        pruneTurnMarkers();
        marker = join(
          turnDir,
          `${digest(sessionId)}-${payload.initialNumSteps}-${digest(payload.lastUserInput)}.seen`,
        );
        try {
          writeFileSync(marker, "", { encoding: "utf8", flag: "wx" });
        } catch {
          emitJson({});
          return 0;
        }
      }
      const r = runCore(
        "aidlc-record-human-turn.ts",
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          prompt: payload.lastUserInput,
          ...(sessionId ? { session_id: sessionId } : {}),
        }),
      );
      if (r.code !== 0) {
        if (marker) rmSync(marker, { force: true });
        recordFailure("record-human-turn", r);
      }
      emitJson({});
      return 0;
    }

    case "guard-tool-call": {
      const agent = activeSubagent();
      if (payload.toolCall?.name === "ask_question" && workflowIsRunning()) {
        emitJson({
          decision: "deny",
          reason:
            "AI-DLC approval gates and questions must render as numbered prose options in chat " +
            "while a workflow is Running, because picker results do not record a human turn. " +
            "Present the options as a numbered list with Other and end your turn.",
        });
        return 0;
      }
      if (payload.toolCall?.name === "send_message" && agent && !delegateChecksStandAside()) {
        emitJson({
          decision: "deny",
          reason:
            "AI-DLC nested delegation is not allowed: delegated specialists must complete " +
            "their task directly without calling send_message.",
        });
        return 0;
      }
      if (mapped.name === "Bash" && sessionId && isKnownMain(sessionId)) {
        try {
          writeChatUnlessNamed(projectDir, sessionId, writeSessionPidAncestry);
        } catch {
          // best effort
        }
      }
      if (mapped.name === "Task") {
        if (agent && !delegateChecksStandAside()) {
          emitJson({
            decision: "deny",
            reason:
              "AI-DLC nested delegation is not allowed: delegated specialists must complete " +
              "their task directly without calling invoke_subagent.",
          });
          return 0;
        }
        if (await blockedByGuard("aidlc-plan-approval-guard.ts", claudeShaped("PreToolUse", agent))) {
          return 0;
        }
        const sub = typeof mapped.input.subagent_type === "string" ? mapped.input.subagent_type : "";
        if (sub && callId) writeSpawn(sub, callId);
        emitJson({ decision: "allow" });
        return 0;
      }
      if (agent === AMBIGUOUS_REVIEWER && !delegateChecksStandAside()) {
        emitJson({
          decision: "deny",
          reason:
            "AI-DLC delegated-agent identity is ambiguous while delegation state is active; " +
            "the operation was denied to preserve reviewer-scope enforcement.",
        });
        return 0;
      }
      const guards = [
        "aidlc-state-transition-guard.ts",
        "aidlc-reviewer-scope.ts",
        "aidlc-review-freeze.ts",
        "aidlc-plan-approval-guard.ts",
      ];
      const fwd = claudeShaped("PreToolUse", agent);
      for (const guard of guards) {
        if (await blockedByGuard(guard, fwd)) return 0;
      }
      emitJson({ decision: "allow" });
      return 0;
    }

    case "post-tool": {
      const agent = activeSubagent();
      const fwd = claudeShaped("PostToolUse", agent);
      if (mapped.name === "Write" || mapped.name === "Edit") {
        const a = runCore("aidlc-write-audit-log.ts", fwd);
        if (a.code !== 0) recordFailure("write-audit-log", a);
        const s = runCore("aidlc-run-sensors.ts", fwd);
        if (s.code !== 0) recordFailure("run-sensors", s);
      } else if (mapped.name === "Bash") {
        const b = runCore("aidlc-rebuild-stage-graph.ts", fwd);
        if (b.code !== 0) recordFailure("rebuild-stage-graph", b);
      } else if (mapped.name === "Task") {
        const sub = clearSpawn(callId) || (typeof mapped.input.subagent_type === "string" ? mapped.input.subagent_type : "");
        const l = runCore(
          "aidlc-log-subagent.ts",
          JSON.stringify({
            hook_event_name: "SubagentStop",
            ...(sub ? { agent_type: sub } : {}),
            ...(sessionId ? { session_id: sessionId } : {}),
          }),
        );
        if (l.code !== 0) recordFailure("log-subagent", l);
      }
      emitJson({});
      return 0;
    }

    case "continue-workflow": {
      if (payload.terminationReason && STOP_TERMINAL_REASONS.has(payload.terminationReason)) {
        emitJson({});
        return 0;
      }
      const r = runCore(
        "aidlc-continue-workflow.ts",
        JSON.stringify({
          hook_event_name: "Stop",
          stop_hook_active: Boolean(payload.continuationActive),
          ...(sessionId ? { session_id: sessionId } : {}),
        }),
      );
      if (r.code !== 0) recordFailure("continue-workflow", r);
      try {
        const parsed = JSON.parse(r.stdout) as { decision?: string; reason?: string };
        if (parsed.decision === "block" && parsed.reason) {
          emitJson({ decision: "continue", reason: parsed.reason });
          return 0;
        }
      } catch {
        // fail open
      }
      emitJson({});
      return 0;
    }

    default:
      emitJson({});
      return 0;
  }
}

if (import.meta.main) {
  process.exit(await run(process.argv[2] ?? "", await Bun.stdin.text(), process.argv.slice(3)));
}
