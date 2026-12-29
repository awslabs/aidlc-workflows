// covers: hook:aidlc-continue-workflow, hook:aidlc-log-subagent, hook:aidlc-deliver-stage-rules, hook:aidlc-session-start, function:markSubagentInflight, function:completeSubagentInflight, function:matchSubagentInflight, function:inspectSubagentInflight, function:subagentInflightMarkerPath, function:SUBAGENT_INFLIGHT_TTL_MS, function:humanTurnMintAllowed, function:readSubagentInflightLedger, function:freshSubagentEntries, function:subagentSessionIdentity
//
// t327 - session-scoped background-subagent Stop-hook carve-out.
//
// Accepted background dispatches add one ledger entry for the dispatching
// session. Completion removes one matching entry, so overlapping workers and
// concurrent sessions remain isolated. Stop honours only a fresh entry for its
// own session, under autonomous Construction too while a person is there (an
// unattended driver keeps the block), and prunes stale entries. A resumed chat
// clears the entries its earlier process left; a compaction keeps them. A
// ledger an older version left at its old place is carried over once.
//
// Mechanism: cli. Dispatch, completion, and Stop assertions spawn the real
// shipped hooks; direct helper calls seed exact stale/autonomy states.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import {
  activeIntent,
  inspectSubagentInflight,
  markSubagentInflight,
  subagentInflightMarkerPath,
  SUBAGENT_INFLIGHT_TTL_MS,
  writeSessionBinding,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// Sequential dispatch/completion/Stop hooks include nested probes. These cases
// verify ledger ownership and enforcement, not process-startup latency.
setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOOKS_DIR = join(REPO_ROOT, "dist", "claude", ".claude", "hooks");
const STOP_HOOK = join(HOOKS_DIR, "aidlc-continue-workflow.ts");
const LOG_SUBAGENT_HOOK = join(HOOKS_DIR, "aidlc-log-subagent.ts");
const DELIVER_STAGE_RULES_HOOK = join(HOOKS_DIR, "aidlc-deliver-stage-rules.ts");
const SESSION_START_HOOK = join(HOOKS_DIR, "aidlc-session-start.ts");

const MOCK_ENGINE = `console.log(JSON.stringify({ kind: "run-stage", stage: "requirements-analysis" }));
process.exit(0);
`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
});

function makeProject(): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  mkdirSync(join(proj, ".claude", "tools"), { recursive: true });
  writeFileSync(
    join(proj, ".claude", "tools", "aidlc-orchestrate.ts"),
    MOCK_ENGINE,
    "utf-8",
  );
  return proj;
}

function seedActive(proj: string, opts: { autonomy?: string } = {}): void {
  const autonomyLine = opts.autonomy
    ? `- **Construction Autonomy Mode**: ${opts.autonomy}\n`
    : "";
  writeFileSync(
    seededStateFile(proj),
    `- **Workflow**: feature\n- **Scope**: feature\n- **Status**: Running\n- **Current Stage**: requirements-analysis\n${autonomyLine}`,
    "utf-8",
  );
}

function bindSession(proj: string, sessionId: string): void {
  const intent = activeIntent(proj, "default");
  expect(intent).not.toBeNull();
  writeSessionBinding(proj, sessionId, "default", intent, "switch");
}

function runHook(
  hook: string,
  proj: string,
  payload: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): { rc: number; out: string; err: string } {
  const timeoutMs = remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, {
    phase: "t327 hook",
  });
  const started = performance.now();
  const res = spawnSync(BUN, [hook], {
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env: {
      ...(process.env as Record<string, string>),
      CLAUDE_PROJECT_DIR: proj,
      CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "100",
      ...extraEnv,
    },
    timeout: timeoutMs,
  });
  // Empty output only authorizes a Stop when the hook completed successfully.
  // Keep process failures distinguishable from ledger or output mismatches.
  if (res.error || res.status !== 0) {
    throw new Error(`t327 hook failed: ${JSON.stringify({
      hook,
      elapsedMs: Math.round(performance.now() - started),
      timeoutMs,
      status: res.status,
      signal: res.signal,
      error: res.error?.message,
      stdout: res.stdout,
      stderr: res.stderr,
    })}`);
  }
  return {
    rc: res.status ?? -1,
    out: (res.stdout ?? "").trim(),
    err: (res.stderr ?? "").trim(),
  };
}

function runStopHook(
  proj: string,
  sessionId?: string,
): { rc: number; out: string } {
  // A run nobody attends: there the block and this carve-out still decide (an
  // attended, gated run ends its turn whether or not a subagent is in flight).
  const result = runHook(STOP_HOOK, proj, {
    stop_hook_active: false,
    ...(sessionId ? { session_id: sessionId } : {}),
  }, { AIDLC_UNATTENDED: "1" });
  return { rc: result.rc, out: result.out };
}

// A run a person is at (no AIDLC_UNATTENDED): under autonomous Construction
// the block still hands pending work back, so a wait on a background helper
// is the carve-out's to let end.
function runAttendedStopHook(
  proj: string,
  sessionId: string,
): { rc: number; out: string } {
  const result = runHook(STOP_HOOK, proj, {
    stop_hook_active: false,
    session_id: sessionId,
  }, { AIDLC_UNATTENDED: "0" });
  return { rc: result.rc, out: result.out };
}

function dispatchBackground(
  proj: string,
  sessionId: string,
  background = true,
): { rc: number; out: string; err: string } {
  return runHook(DELIVER_STAGE_RULES_HOOK, proj, {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    tool_name: "Task",
    tool_input: {
      subagent_type: "general-purpose",
      prompt: "Inspect the active stage.",
      run_in_background: background,
    },
  });
}

// Claude Code's PostToolUse payload for an Agent call. A background launch
// answers with status "async_launched"; a foreground one with "completed".
function confirmDispatch(
  proj: string,
  sessionId: string,
  toolInput: Record<string, unknown>,
  status: "async_launched" | "completed",
): { rc: number; out: string; err: string } {
  return runHook(DELIVER_STAGE_RULES_HOOK, proj, {
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    tool_name: "Agent",
    tool_input: toolInput,
    tool_response: status === "async_launched"
      ? { isAsync: true, status, agentId: "a08bafd0cac349cb0" }
      : { status, agentId: "afc7b63e09da847a8", content: [{ type: "text", text: "hi" }] },
  });
}

function completeBackground(
  proj: string,
  sessionId: string,
  agentId: string,
): { rc: number; out: string; err: string } {
  return runHook(LOG_SUBAGENT_HOOK, proj, {
    hook_event_name: "SubagentStop",
    session_id: sessionId,
    agent_type: "general-purpose",
    agent_id: agentId,
    last_assistant_message: "done",
  });
}

describe("t327 background-subagent Stop-hook carve-out", () => {
  test("fresh entry authorizes only its own session", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    bindSession(proj, "session-b");
    expect(markSubagentInflight(proj, "session-a")).toBe(true);

    expect(runStopHook(proj, "session-a").out).not.toContain(
      '"decision":"block"',
    );
    expect(runStopHook(proj, "session-b").out).toContain(
      '"decision":"block"',
    );
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);
  });

  test("no entry keeps pending run-stage enforcement active", () => {
    const proj = makeProject();
    seedActive(proj);

    const result = runStopHook(proj, "session-a");
    expect(result.rc).toBe(0);
    expect(result.out).toContain('"decision":"block"');
  });

  test("entry under autonomous Construction with nobody there does not authorize a stop", () => {
    const proj = makeProject();
    seedActive(proj, { autonomy: "autonomous" });
    expect(markSubagentInflight(proj, "session-a")).toBe(true);

    expect(runStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
  });

  test("entry under autonomous Construction lets the turn end while a person is there", () => {
    const proj = makeProject();
    seedActive(proj, { autonomy: "autonomous" });
    bindSession(proj, "session-a");
    bindSession(proj, "session-b");
    // Claude Code launches the reviewer in the background and answers
    // async_launched; the dispatch hook records it for session-a.
    const input = { subagent_type: "general-purpose", prompt: "Review the active stage." };
    expect(confirmDispatch(proj, "session-a", input, "async_launched").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);

    // The agent waits for its own helper: the turn ends, nothing is handed back.
    expect(runAttendedStopHook(proj, "session-a")).toEqual({ rc: 0, out: "" });
    // Another chat has no helper out: its pending work is still handed back.
    expect(runAttendedStopHook(proj, "session-b").out).toContain(
      '"decision":"block"',
    );

    // The helper is done: the work is handed back again, as autonomous
    // Construction carries on by itself.
    expect(completeBackground(proj, "session-a", "a08bafd0cac349cb0").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
    expect(runAttendedStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
  });

  test("an entry left by a chat that quit while its helper worked is dropped when the chat resumes", () => {
    const proj = makeProject();
    seedActive(proj, { autonomy: "autonomous" });
    bindSession(proj, "session-a");
    // The person quit while a helper worked: no SubagentStop came for it.
    expect(markSubagentInflight(proj, "session-a")).toBe(true);
    expect(runHook(SESSION_START_HOOK, proj, {
      hook_event_name: "SessionStart",
      source: "resume",
      session_id: "session-a",
    }).rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);

    // In the resumed chat a new helper goes out and comes back.
    const input = { subagent_type: "general-purpose", prompt: "Review the active stage." };
    expect(confirmDispatch(proj, "session-a", input, "async_launched").rc).toBe(0);
    expect(runAttendedStopHook(proj, "session-a")).toEqual({ rc: 0, out: "" });
    expect(completeBackground(proj, "session-a", "a08bafd0cac349cb0").rc).toBe(0);
    // Nothing is left over, so the work is handed back again.
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
    expect(runAttendedStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
  });

  test("a compaction keeps the entry of a helper still at work", () => {
    const proj = makeProject();
    seedActive(proj, { autonomy: "autonomous" });
    bindSession(proj, "session-a");
    expect(markSubagentInflight(proj, "session-a")).toBe(true);
    expect(runHook(SESSION_START_HOOK, proj, {
      hook_event_name: "SessionStart",
      source: "compact",
      session_id: "session-a",
    }).rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);
    expect(runAttendedStopHook(proj, "session-a")).toEqual({ rc: 0, out: "" });
  });

  test("stale entry is pruned and does not authorize a stop", () => {
    const proj = makeProject();
    seedActive(proj);
    expect(markSubagentInflight(proj, "session-a")).toBe(true);
    const path = subagentInflightMarkerPath(proj);
    const ledger = JSON.parse(readFileSync(path, "utf-8")) as {
      entries: Array<{ startedAtMs: number }>;
    };
    ledger.entries[0].startedAtMs =
      Date.now() - SUBAGENT_INFLIGHT_TTL_MS - 60 * 60 * 1000;
    writeFileSync(path, `${JSON.stringify(ledger)}\n`, "utf-8");

    expect(runStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
    expect(existsSync(path)).toBe(false);
  });

  test("a helper sent before an update, recorded at the old place, still lets its turn end, and its completion clears it", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    // What an earlier release wrote: a fresh entry for the helper still at
    // work and a stale one nobody cleared.
    const oldPlace = join(proj, "aidlc", ".aidlc-subagent-inflight");
    const startedAtMs = Date.now() - 60 * 1000;
    writeFileSync(oldPlace, `${JSON.stringify({
      version: 1,
      entries: [
        { sessionId: "session-a", startedAtMs },
        { sessionId: "session-b", startedAtMs: Date.now() - SUBAGENT_INFLIGHT_TTL_MS - 60 * 60 * 1000 },
      ],
    })}\n`, "utf-8");
    const entries = () => (JSON.parse(readFileSync(subagentInflightMarkerPath(proj), "utf-8")) as {
      entries: Array<{ sessionId: string | null; startedAtMs: number }>;
    }).entries;

    expect(runStopHook(proj, "session-a").out).not.toContain('"decision":"block"');
    expect(existsSync(oldPlace)).toBe(false);
    expect(entries()).toEqual([{ sessionId: "session-a", startedAtMs }]);
    // The next turn end does not carry it again.
    expect(runStopHook(proj, "session-a").out).not.toContain('"decision":"block"');
    expect(entries()).toEqual([{ sessionId: "session-a", startedAtMs }]);

    expect(completeBackground(proj, "session-a", "a08bafd0cac349cb0").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
    expect(existsSync(oldPlace)).toBe(false);
    expect(runStopHook(proj, "session-a").out).toContain('"decision":"block"');
  });

  test("only accepted background dispatches add ledger entries", () => {
    const foreground = makeProject();
    seedActive(foreground);
    expect(dispatchBackground(foreground, "session-a", false).rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(foreground))).toBe(false);

    const background = makeProject();
    seedActive(background);
    const result = dispatchBackground(background, "session-a");
    expect(result.rc).toBe(0);
    expect(result.err).toBe("");
    expect(inspectSubagentInflight(background)).toMatchObject({
      freshCount: 1,
      staleCount: 0,
      malformed: false,
    });
  });

  test("a background launch without the flag is confirmed after the call", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    // Current Claude Code runs an Agent in the background with no
    // run_in_background field; the dispatch hook cannot see that beforehand.
    const input = { subagent_type: "general-purpose", prompt: "Inspect the active stage." };
    expect(runHook(DELIVER_STAGE_RULES_HOOK, proj, {
      hook_event_name: "PreToolUse",
      session_id: "session-a",
      tool_name: "Agent",
      tool_input: input,
    }).rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);

    const confirmed = confirmDispatch(proj, "session-a", input, "async_launched");
    expect(confirmed).toEqual({ rc: 0, out: "", err: "" });
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);
    expect(runStopHook(proj, "session-a").out).not.toContain('"decision":"block"');

    expect(completeBackground(proj, "session-a", "a08bafd0cac349cb0").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
  });

  test("a flagged launch counts once and a foreground completion not at all", () => {
    const proj = makeProject();
    seedActive(proj);
    const flagged = {
      subagent_type: "general-purpose",
      prompt: "Inspect the active stage.",
      run_in_background: true,
    };
    expect(dispatchBackground(proj, "session-a").rc).toBe(0);
    expect(confirmDispatch(proj, "session-a", flagged, "async_launched").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);

    const foreground = makeProject();
    seedActive(foreground);
    const input = { subagent_type: "general-purpose", prompt: "Inspect the active stage." };
    expect(confirmDispatch(foreground, "session-a", input, "completed").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(foreground))).toBe(false);
  });

  test("one completion preserves another worker in the same session", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    expect(dispatchBackground(proj, "session-a").rc).toBe(0);
    expect(dispatchBackground(proj, "session-a").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(2);

    expect(completeBackground(proj, "session-a", "worker-a").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);
    expect(runStopHook(proj, "session-a").out).not.toContain(
      '"decision":"block"',
    );

    expect(completeBackground(proj, "session-a", "worker-b").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
    expect(runStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
  });

  test("one of Claude Code's own model calls stops: the helper at work keeps its entry, and the turn may still end", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    expect(dispatchBackground(proj, "session-a").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);

    // No agent type, and a transcript path Claude Code never writes.
    expect(runHook(LOG_SUBAGENT_HOOK, proj, {
      hook_event_name: "SubagentStop",
      session_id: "session-a",
      agent_type: "",
      agent_id: "a7c31e5b90d24f816",
      agent_transcript_path: join(proj, "chat", "subagents", "agent-a7c31e5b90d24f816.jsonl"),
      last_assistant_message: "Reading the requirements",
    }).rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);
    expect(runStopHook(proj, "session-a").out).not.toContain('"decision":"block"');

    expect(completeBackground(proj, "session-a", "worker-a").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
    expect(runStopHook(proj, "session-a").out).toContain('"decision":"block"');
  });

  test("completion and authorization remain isolated across sessions", () => {
    const proj = makeProject();
    seedActive(proj);
    bindSession(proj, "session-a");
    bindSession(proj, "session-b");
    expect(dispatchBackground(proj, "session-a").rc).toBe(0);
    expect(dispatchBackground(proj, "session-b").rc).toBe(0);
    expect(inspectSubagentInflight(proj).freshCount).toBe(2);

    expect(runStopHook(proj, "session-a").out).not.toContain(
      '"decision":"block"',
    );
    expect(runStopHook(proj, "session-b").out).not.toContain(
      '"decision":"block"',
    );
    expect(runStopHook(proj, "session-c").out).toContain(
      '"decision":"block"',
    );

    expect(completeBackground(proj, "session-a", "worker-a").rc).toBe(0);
    expect(runStopHook(proj, "session-a").out).toContain(
      '"decision":"block"',
    );
    expect(runStopHook(proj, "session-b").out).not.toContain(
      '"decision":"block"',
    );
    expect(inspectSubagentInflight(proj).freshCount).toBe(1);

    expect(completeBackground(proj, "session-b", "worker-b").rc).toBe(0);
    expect(existsSync(subagentInflightMarkerPath(proj))).toBe(false);
  });
});
