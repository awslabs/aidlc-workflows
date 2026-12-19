#!/usr/bin/env bun
// aidlc-hermes-adapter.ts — the Hermes Agent hook shim (AUTHORED shell
// file; the aidlc-*.ts hook bodies beside it are PACKAGED core, byte-shared
// with the Claude Code harness). Modeled on copilot's aidlc-copilot-adapter.ts:
// ONE shim normalizes the harness payload to the ClaudeCodeHookInput shape
// and hands it to the named core hook, forwarding the result.
//
// Hermes Agent marks its commands with HERMES=1 in the environment.
// Hermes delivers standard hook payloads similar to other CLI agents.

import {
  existsSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";

const ADAPTER_DIR = dirname(new URL(import.meta.url).pathname);
const HARNESS_DIR = resolve(ADAPTER_DIR, "..");
const _PROJECT_DIR = process.cwd();
const CORE_HOOKS_DIR = join(HARNESS_DIR, "hooks");

// Target core hooks that this adapter forwards to
const CORE_HOOKS = {
  "session-start": "aidlc-session-start.ts",
  "record-human-turn": "aidlc-record-human-turn.ts",
  "guard-tool-call": "aidlc-guard-tool-call.ts",
  "post-tool": "aidlc-post-tool-use.ts",
  "validate-state": "aidlc-validate-state.ts",
  "subagent-start": "aidlc-subagent-start.ts",
  "log-subagent": "aidlc-log-subagent.ts",
  "stop": "aidlc-stop.ts",
  "continue-workflow": "aidlc-continue-workflow.ts",
} as const;

type HookTarget = keyof typeof CORE_HOOKS;

interface HermesHookInput {
  event: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: Record<string, unknown>;
  session_id?: string;
  agent_id?: string;
  parent_agent_id?: string;
  agent_name?: string;
  prompt?: string;
  stop_reason?: string;
  [key: string]: unknown;
}

function readStdin(): Promise<HermesHookInput> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
    process.stdin.on("error", reject);
  });
}

function runCoreHook(hookName: string, input: unknown): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const hookPath = join(CORE_HOOKS_DIR, CORE_HOOKS[hookName as HookTarget]);
  if (!existsSync(hookPath)) {
    return { stdout: "", stderr: `Core hook not found: ${hookPath}`, exitCode: 1 };
  }

  return new Promise((resolve) => {
    const proc = Bun.spawn(["bun", hookPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, AIDLC_HARNESS_NAME: "hermes" },
    });

    if (proc.stdin) {
      proc.stdin.write(JSON.stringify(input));
      proc.stdin.end();
    }

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk) => { stdout += new TextDecoder().decode(chunk); });
    proc.stderr?.on("data", (chunk) => { stderr += new TextDecoder().decode(chunk); });

    proc.exited.then((exitCode) => {
      resolve({ stdout, stderr, exitCode });
    });
  });
}

function normalizeHermesInput(input: HermesHookInput, _target: HookTarget): unknown {
  // Hermes delivers payloads similar to other CLI agents
  // The core hooks expect Claude-shaped input; we pass through mostly as-is
  // but ensure required fields are present
  
  const normalized = { ...input };
  
  // Ensure session_id exists
  if (!normalized.session_id) {
    normalized.session_id = process.env.HERMES_SESSION_ID || `hermes-${Date.now()}`;
  }
  
  // Normalize event names to match core hook expectations
  const eventMap: Record<string, string> = {
    "UserPromptSubmit": "user_prompt_submit",
    "PreToolUse": "pre_tool_use",
    "PostToolUse": "post_tool_use",
    "SessionStart": "session_start",
    "Stop": "stop",
    "SubagentStart": "subagent_start",
    "SubagentStop": "subagent_stop",
  };
  
  if (eventMap[normalized.event]) {
    normalized.event = eventMap[normalized.event];
  }
  
  // For tool calls, ensure file_path is present (Hermes uses path)
  if (normalized.tool_input?.path && !normalized.tool_input.file_path) {
    normalized.tool_input.file_path = normalized.tool_input.path;
  }
  
  return normalized;
}

function handleGuardToolCallResult(result: { stdout: string; stderr: string; exitCode: number }): void {
  // Core guard hooks return exit 2 + reason on stderr for a block
  // Hermes expects a JSON response on stdout for permissionDecision
  if (result.exitCode === 2 && result.stderr) {
    // Convert to Hermes deny format
    const denyResponse = {
      permissionDecision: "deny",
      permissionDecisionReason: result.stderr.trim(),
    };
    console.log(JSON.stringify(denyResponse));
    process.exit(0); // Exit 0 with JSON on stdout = deny
  } else if (result.exitCode === 0) {
    // Allow - print nothing or explicit allow
    const allowResponse = {
      permissionDecision: "allow",
    };
    console.log(JSON.stringify(allowResponse));
    process.exit(0);
  } else {
    // Error - let it through but log
    console.error(`Guard hook error: ${result.stderr}`);
    process.exit(result.exitCode);
  }
}

function handleSessionStartStopResult(result: { stdout: string; stderr: string; exitCode: number }): void {
  // SessionStart/Stop hooks may return data that Hermes needs
  // Core hooks print JSON to stdout; we forward it
  if (result.stdout) {
    console.log(result.stdout);
  }
  if (result.stderr) {
    console.error(result.stderr);
  }
  process.exit(result.exitCode);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: bun aidlc-hermes-adapter.ts <target>");
    console.error("Targets:", Object.keys(CORE_HOOKS).join(", "));
    process.exit(1);
  }

  const target = args[0] as HookTarget;
  if (!CORE_HOOKS[target]) {
    console.error(`Unknown target: ${target}`);
    console.error("Valid targets:", Object.keys(CORE_HOOKS).join(", "));
    process.exit(1);
  }

  const input = await readStdin();
  const normalized = normalizeHermesInput(input, target);
  const result = await runCoreHook(target, normalized);

  // Handle target-specific result processing
  switch (target) {
    case "guard-tool-call":
      handleGuardToolCallResult(result);
      break;
    case "session-start":
    case "stop":
      handleSessionStartStopResult(result);
      break;
    default:
      // For other hooks, forward stdout/stderr and exit code
      if (result.stdout) console.log(result.stdout);
      if (result.stderr) console.error(result.stderr);
      process.exit(result.exitCode);
  }
}

main().catch((err) => {
  console.error("Adapter error:", err);
  process.exit(1);
});