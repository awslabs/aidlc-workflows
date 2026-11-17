// PreToolUse + PostToolUse hook (every tool): fold the transcript's new turns
// into the durable usage ledger on EVERY llm call, not just at turn-end.
//
// Why. A non-final llm call always ends in a tool_use, so PostToolUse fires
// after every intermediate call; the final end_turn call has no tool_use and is
// caught by the Stop hook. Folding on BOTH keeps the usage ledger (and the
// statusline segment that reads it) current through the in-flight turn instead
// of lagging by a whole turn. PreToolUse also seals the completing assistant
// call before a lifecycle tool can advance Current Stage. The fold is cheap:
// the offset-aware reader parses
// only the bytes appended to each transcript file since the last fold, and its
// per-file cursor + HOLDBACK model make repeated folds idempotent (the last,
// not-yet-complete message-id group per file is held back - never counted until
// a later fold closes it or the Stop hook flushes - so no split-line group is
// double-counted or lost across a chunk boundary). Normal PreToolUse seals the
// main transcript; an engine-boundary PreToolUse flushes every source so
// completion rollups include final subagent calls; PostToolUse holds back; Stop
// flushes every source file.
//
// HARNESS SCOPE. This is the Claude-Code usage producer: the transcript reader
// in aidlc-usage.ts is Claude-Code-format-specific and this hook is wired only
// in the Claude harness's settings.json. Kiro / Codex / opencode wire no
// producer, so their ledger is never written and every usage consumer degrades
// silently to no-data.
//
// Contract. This hook OBSERVES only - it must never alter Claude Code's flow. It
// prints NOTHING on success (any stdout could be read as hook output), guards
// its own parse and state read (the ledger writers in aidlc-usage.ts guard
// theirs), and returns 0 on every path.

import { existsSync, readFileSync } from "node:fs";

// The Current Stage slug from the state file - a minimal substring match,
// replicating aidlc-continue-workflow.ts's currentStageSlug so byStage keys agree. Returns ""
// when the field is absent.
function currentStageSlug(stateContent: string): string {
  const stageMatch = stateContent.match(/Current Stage\*{0,2}:?\s*`?([^\n`]*)`?/);
  return (stageMatch?.[1] ?? "").trim();
}

async function isLifecycleBoundaryToolCall(
  name: string,
  input: unknown,
): Promise<boolean> {
  const [{ isEngineToolCall, isShellToolName, shellCommandText }, { isLifecycleBoundaryCommand }] =
    await Promise.all([
      import("../tools/aidlc-lib.ts"),
      import("./aidlc-state-transition-guard.ts"),
    ]);
  if (!isShellToolName(name)) {
    return isEngineToolCall(name, input);
  }
  const command = shellCommandText(input);
  return command !== null && isLifecycleBoundaryCommand(command);
}

// Null-intent bindings a session records by staying out of a record or leaving
// one. "none" (nothing chose a record yet) still folds, as before any workflow.
const LEFT_WORKFLOW_SOURCES: ReadonlySet<string | undefined> = new Set([
  "unjoined", "archive", "space-switch-none",
]);

export async function run(input: string): Promise<number> {
  // Fast exit before the engine loads; a recorded bypass is honoured below by
  // usageTrackingDisabled(), which resolves the project setting too.
  if (
    Object.hasOwn(process.env, "AIDLC_DISABLE_USAGE_TRACKING") &&
    process.env.AIDLC_DISABLE_USAGE_TRACKING === "1"
  ) return 0;
  let sessionId = "";
  let transcriptPath: string | null = null;
  let hookEvent = "";
  let toolName = "";
  let toolInput: unknown;
  try {
    const raw: unknown = JSON.parse(input);
    if (raw !== null && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if (typeof obj.session_id === "string") sessionId = obj.session_id;
      hookEvent = typeof obj.hook_event_name === "string"
        ? obj.hook_event_name
        : "";
      toolName = typeof obj.tool_name === "string" ? obj.tool_name : "";
      toolInput = obj.tool_input;
      if (typeof obj.transcript_path === "string") transcriptPath = obj.transcript_path;
    }
  } catch {
    return 0;
  }
  if (!transcriptPath) return 0;
  const [
    {
      readActiveDirectiveMarker,
      resolveProjectDirFromHook,
      resolveWorkflowSelection,
      stateFilePathForSelection,
      validSessionId,
      workflowParticipation,
      writeCurrentSessionId,
    },
    {
      foldTranscriptIntoLedger,
      skipTranscriptUsage,
      usageTrace,
      usageTrackingDisabled,
      writeCurrentTranscriptPath,
    },
  ] = await Promise.all([
    import("../tools/aidlc-lib.ts"),
    import("../tools/aidlc-usage.ts"),
  ]);
  usageTrace("fold-imports-loaded");
  if (usageTrackingDisabled()) return 0;
  sessionId = validSessionId(sessionId) ?? "";
  const projectDir = resolveProjectDirFromHook(import.meta.url);
  const foldMode = hookEvent === "PreToolUse"
    ? await isLifecycleBoundaryToolCall(toolName, toolInput)
      ? "flush-all"
      : "seal-main"
    : "holdback";
  let currentStage: string | null = null;
  try {
    const selection = resolveWorkflowSelection(projectDir, {
      sessionId: sessionId || undefined,
    });
    // Usage in a conversation that has not joined this workflow is not its usage,
    // and a session bound to no record because it stayed out or left carries no
    // usage key. Its bytes are skipped, not held: a later join must not fold them.
    if (
      (selection.intent !== null && workflowParticipation(projectDir, selection) !== "participant") ||
      (selection.intent === null && selection.binding !== null &&
        LEFT_WORKFLOW_SOURCES.has(selection.binding.source))
    ) {
      usageTrace("fold-skip-begin");
      skipTranscriptUsage(projectDir, transcriptPath);
      usageTrace("fold-skip-end");
      return 0;
    }
    const statePath = stateFilePathForSelection(projectDir, selection);
    if (existsSync(statePath)) {
      // Under unit-major Current Stage stays on the block's first stage while
      // a later stage runs for a Unit; the active directive names that stage.
      const stateContent = readFileSync(statePath, "utf-8");
      currentStage = readActiveDirectiveMarker(projectDir, stateContent)?.stage ??
        (currentStageSlug(stateContent) || null);
    }
  } catch {
    currentStage = null;
  }

  if (sessionId) writeCurrentSessionId(projectDir, sessionId);
  writeCurrentTranscriptPath(projectDir, sessionId, transcriptPath);
  // PreToolUse seals the main assistant message. Before an engine call it also
  // closes completed subagent groups so lifecycle rollups include their final
  // calls; other PreToolUse events retain subagent holdback. PostToolUse is the
  // normal delayed-write fallback.
  usageTrace("fold-begin", { mode: foldMode });
  foldTranscriptIntoLedger(projectDir, transcriptPath, currentStage, foldMode, {
    sessionId,
  });
  usageTrace("fold-end");
  // A flush-all fold closes every source's last group, so the ledger is complete
  // enough to mirror into the committed share; the lighter folds would write a
  // share that the next flush immediately outgrows. A share failure must never
  // change this hook's output or exit code.
  if (foldMode === "flush-all") {
    try {
      const [{ writeUsageShare }, { intentUsageKey }] = await Promise.all([
        import("../tools/aidlc-usage-share.ts"),
        import("../tools/aidlc-usage.ts"),
      ]);
      writeUsageShare(projectDir, intentUsageKey(projectDir, sessionId || undefined));
    } catch (e) {
      try {
        const { recordHookDrop } = await import("../tools/aidlc-lib.ts");
        recordHookDrop(projectDir, "usage-share", e instanceof Error ? e.message : String(e));
      } catch {
        // Nothing left to report to.
      }
    }
  }
  return 0;
}

if (import.meta.main) {
  const input = process.stdin.isTTY ? "" : await Bun.stdin.text();
  process.exitCode = await run(input);
}
