// t149-codex-hook-adapter: the Codex stdin shim normalizes live-captured
// payloads into the core hooks' contract.
//
// covers: file:hooks/aidlc-continue-workflow.ts, file:hooks/aidlc-session-start.ts, file:hooks/aidlc-sync-workflow-state.ts, file:hooks/aidlc-log-subagent.ts, file:hooks/aidlc-write-audit-log.ts, hook:aidlc-plan-approval-guard, function:hasExplicitHumanSelection, function:emptyPickerResult, audit:QUESTION_UNANSWERED
//
// WHAT. Each case pipes a fixture from tests/fixtures/codex-hook-payloads/
// (field-verbatim captures off Codex CLI 0.137.0 — the spike corpus at
// tmp/codex-dist/payload-corpus/) into
// `bun dist/codex/.codex/hooks/aidlc-codex-adapter.ts <target>` inside a
// scratch project carrying an active workflow state, then asserts the
// observable core-hook effect:
//   stop              → {"decision":"block"} when the engine says work
//                       remains (verbatim passthrough — shared contract);
//                       silent exit 0 when no workflow state exists.
//   session-start     → {"hookSpecificOutput":{...additionalContext}} (the
//                       Codex wrapper — core JSON re-wrapped, E1-verified).
//   audit-and-sensors → apply_patch envelope parsed; an aidlc-docs Add File
//                       lands ARTIFACT_CREATED in the audit; a non-aidlc
//                       file is a no-op.
//   sync-workflow-state        → update_plan in_progress step with "[slug]" suffix
//                       dispatches set-status (Current Stage updates).
//   log-subagent      → SUBAGENT_COMPLETED in the audit.
//   duplicate delivery → the second identical stdin replays the first
//                       response (the ×2 idempotency contract) — the audit
//                       gains NO second row; the Stop check runs again (9d, 9e).
//   malformed stdin   → fail-open exit 0 (advisory contract).
//   record-human-turn -> a subagent's prompt (it carries agent_id) is not the
//                       person's turn: no HUMAN_TURN, no kept words (#1411).
//   record-human-turn -> a question box that ran out ({"answers":{}}) records
//                       QUESTION_UNANSWERED, which spends the turn before it,
//                       and tells the agent to ask again.
//   record-human-turn -> a box with one question left blank is still the
//                       person's turn, and their other picks are on record.
//
// WHY SUBPROCESS. The adapter IS a subprocess shim — in-process unit testing
// would bypass the exact stdin/stdout/exit-code surface being contracted.
// (Same idiom as kiro's t142.)

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { personsWordsText } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createIntent,
  engineDir,
  helperSessionRoot,
  humanActedSinceGate,
  humanTurnMarkerPath,
  humanTurnState,
  personsGateReply,
  readSessionBinding,
  sessionsDir,
  setActiveIntentCursor,
  setActiveSpaceCursor,
  writeSessionBinding,
  writeSessionPidEntry,
  writeActiveDirectiveMarker,
  stateDigest,
} from "../../core/tools/aidlc-lib.ts";
import {
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  intentsDirOf,
  seedAidlcMemory,
  seededAuditDir,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { codexRefusal } from "../harness/codex-hook-answer.ts";
import { envWithoutCommandOnPath } from "../harness/test-command-paths.ts";
// In-process unit test of the codex adapter's exported selection parser.
// Imported from the dist tree (the same tree the subprocess tests above
// exercise) — dist/codex/.codex/hooks/aidlc-codex-adapter.ts already
// carries the Devin ask_user_question shape fix.
import { hasExplicitHumanSelection } from "../../dist/codex/.codex/hooks/aidlc-codex-adapter.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CODEX_TREE = join(REPO_ROOT, "dist", "codex", ".codex");
const FIXTURES = JSON.parse(
  readFileSync(join(REPO_ROOT, "tests", "fixtures", "codex-hook-payloads", "payloads.json"), "utf-8"),
) as Record<string, Record<string, unknown>>;

// P9 per-intent layout: the CORE hooks the Codex adapter shims to (write-audit-log,
// session-start/end, log-subagent, set-status) resolve state via stateFilePath()
// and the audit trail via auditFilePath() — under the active intent's record. So
// the scratch project seeds the per-intent shell + the state fixture into the
// default record (so the cursor resolves) + the resolved audit SHARD (pinned
// clone-id so audit reads are deterministic).
// The Codex adapter's session heartbeat lives with the core session stamps at
// aidlc/.aidlc-engine/sessions/, independent of the active-intent cursor. That lets a
// new session reconcile its predecessor after a second intent became active.
const PINNED_CLONE_ID = "testcloneid149";
function pinnedShardName(): string {
  const host =
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "host";
  return `${host}-${PINNED_CLONE_ID}.md`;
}

/** Seed the per-intent workspace shell into an arbitrary dir (mirrors
 *  fixtures.ts seedWorkspaceShell). */
function seedShell(dir: string): void {
  const intentsDir = intentsDirOf(dir, DEFAULT_SPACE);
  mkdirSync(join(dir, "aidlc", "spaces", DEFAULT_SPACE, "memory"), { recursive: true });
  mkdirSync(seededRecordDir(dir), { recursive: true });
  writeFileSync(join(dir, "aidlc", "active-space"), `${DEFAULT_SPACE}\n`, "utf-8");
  writeFileSync(join(intentsDir, "active-intent"), `${DEFAULT_RECORD_DIR}\n`, "utf-8");
  writeFileSync(
    join(intentsDir, "intents.json"),
    `${JSON.stringify(
      [{ uuid: "00000000-0000-7000-8000-000000000001", slug: DEFAULT_RECORD_DIR.replace(/-[0-9a-f]+$/, ""), status: "in-flight" }],
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

// Scratch project: a .codex tree (copied) + the per-intent workspace shell with
// an active workflow state. cwd in the fixture payloads points at the spike rig —
// the adapter must use ITS project (the scratch dir): we rewrite the fixture's
// cwd to the scratch dir, exactly what a real install sees.
// A plan-approval-guard stand-in that records what the adapter forwards.
function recordingGuard(capture: string): string {
  return [
    'import { appendFileSync } from "node:fs";',
    "export async function run(input: string): Promise<number> {",
    `  appendFileSync(${JSON.stringify(capture)}, input + "\\n");`,
    "  return 0;",
    "}",
    "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
  ].join("\n");
}

function forwardedSessions(capture: string): unknown[] {
  return readFileSync(capture, "utf-8").trim().split("\n")
    .map((line) => (JSON.parse(line) as { session_id?: unknown }).session_id);
}

function scratchProject(withState: boolean): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "t149-")));
  cpSync(CODEX_TREE, join(dir, ".codex"), { recursive: true });
  seedShell(dir);
  seedAidlcMemory(dir);
  if (withState) {
    writeFileSync(
      seededStateFile(dir),
      readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"),
    );
    mkdirSync(join(dir, "aidlc", ".aidlc-engine"), { recursive: true });
    writeFileSync(join(dir, "aidlc", ".aidlc-engine", "clone-id"), `${PINNED_CLONE_ID}\n`, "utf-8");
    const auditDir = seededAuditDir(dir);
    mkdirSync(auditDir, { recursive: true });
    writeFileSync(join(auditDir, pinnedShardName()), "# AI-DLC Audit Log\n");
  }
  return dir;
}

/** Concatenate every audit shard (clone-id-name-agnostic read). */
function readAudit(dir: string): string {
  const auditDir = seededAuditDir(dir);
  let names: string[];
  try {
    names = readdirSync(auditDir);
  } catch {
    return "";
  }
  return names
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((n) => readFileSync(join(auditDir, n), "utf-8"))
    .join("\n");
}

function readRecordAudit(dir: string, record: string): string {
  const auditDir = join(intentsDirOf(dir, DEFAULT_SPACE), record, "audit");
  let names: string[];
  try {
    names = readdirSync(auditDir);
  } catch {
    return "";
  }
  return names
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => readFileSync(join(auditDir, name), "utf-8"))
    .join("\n");
}

function withCwd(payload: Record<string, unknown>, dir: string): Record<string, unknown> {
  return { ...payload, cwd: dir };
}

function seedUnapprovedCodeGeneration(dir: string, unit: string): void {
  const state = readFileSync(seededStateFile(dir), "utf-8").replace(
    /(- \*\*Current Stage\*\*:\s*)[^\n]+/,
    `$1code-generation`,
  );
  writeFileSync(seededStateFile(dir), state, "utf-8");
  writeActiveDirectiveMarker(dir, {
    kind: "run-stage",
    stage: "code-generation",
    unit,
    state_sha256: stateDigest(state),
  });
  mkdirSync(join(seededRecordDir(dir), "construction", unit, "code-generation"), {
    recursive: true,
  });
}

function activeRecord(dir: string): string {
  return readFileSync(
    join(intentsDirOf(dir, DEFAULT_SPACE), "active-intent"),
    "utf-8",
  ).trim();
}

function runIntentCreate(
  dir: string,
  description: string,
  sessionId?: string,
): { code: number; stdout: string } {
  const result = spawnSync(
    "bun",
    [
      join(dir, ".codex", "tools", "aidlc-utility.ts"),
      "intent-create",
      "--scope",
      "poc",
      "--arguments",
      description,
      "--project-dir",
      dir,
    ],
    {
      cwd: dir,
      encoding: "utf-8",
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: undefined,
        ...(sessionId ? { AIDLC_SESSION_OVERRIDE: sessionId, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" } : {}),
      } as NodeJS.ProcessEnv,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    },
  );
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
  };
}

/** Remap a captured apply_patch payload's `aidlc-docs/` paths (a verbatim
 *  pre-workspace capture) to the active intent's record-relative prefix, so the
 *  per-intent write-audit-log gate sees the write under the record root. Rewrites
 *  both the patch `command` envelope and the `tool_response` listing. */
function remapApplyPatchPaths(
  payload: Record<string, unknown>,
  recordPrefix: string,
): Record<string, unknown> {
  const out = { ...payload };
  const input = (out.tool_input as Record<string, unknown> | undefined) ?? {};
  if (typeof input.command === "string") {
    out.tool_input = {
      ...input,
      command: input.command.replaceAll("aidlc-docs/", `${recordPrefix}/`),
    };
  }
  if (typeof out.tool_response === "string") {
    out.tool_response = out.tool_response.replaceAll("aidlc-docs/", `${recordPrefix}/`);
  }
  return out;
}

function runAdapter(
  projectDir: string,
  target: string,
  payload: unknown,
  envOverrides: NodeJS.ProcessEnv = {},
): { stdout: string; stderr: string; code: number; pid: number } {
  if (target === "record-human-turn" && payload !== null && typeof payload === "object") {
    const session = (payload as { session_id?: unknown }).session_id;
    if (typeof session === "string") writeSessionPidEntry(projectDir, process.pid, session);
  }
  const r = spawnSync(
    "bun",
    [join(projectDir, ".codex", "hooks", "aidlc-codex-adapter.ts"), target],
    {
      cwd: projectDir,
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      encoding: "utf-8",
      env: {
        ...process.env,
        AIDLC_UNATTENDED: undefined,
        CLAUDE_PROJECT_DIR: undefined,
        CODEX_THREAD_ID: undefined,
        CODEX_SESSION_ID: undefined,
        // The Stop hook's block is for a run nobody attends (and autonomous
        // Construction), so its cases read it there; an attended, gated run
        // ends its turn (1g).
        ...(target === "continue-workflow" ? { AIDLC_UNATTENDED: "1" } : {}),
        ...envOverrides,
      } as NodeJS.ProcessEnv,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    },
  );
  return {
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    code: r.status ?? -1,
    pid: r.pid ?? -1,
  };
}

function structuredSelectionPayload(
  dir: string,
  toolResponse: unknown,
  turn = "structured-turn",
): Record<string, unknown> {
  return {
    hook_event_name: "PostToolUse",
    session_id: "codex-structured-session",
    turn_id: turn,
    cwd: dir,
    tool_name: "request_user_input",
    tool_input: {
      questions: [{ id: "decision", question: "Approve?", options: ["Approve", "Reject"] }],
    },
    tool_response: toolResponse,
    tool_use_id: `request-${turn}`,
  };
}

function humanTurnCount(dir: string): number {
  return readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
}

describe("t149 Codex structured request_user_input presence", () => {
  test("an unattended structured selection does not mint HUMAN_TURN", () => {
    const dir = scratchProject(true);
    try {
      const unattended = structuredSelectionPayload(
        dir,
        JSON.stringify({ answers: { decision: { answers: ["Approve"] } } }),
        "unattended-turn",
      );
      expect(
        runAdapter(dir, "record-human-turn", unattended, {
          AIDLC_UNATTENDED: "1",
        }).code,
      ).toBe(0);
      expect(humanTurnCount(dir)).toBe(0);

      const attended = structuredSelectionPayload(
        dir,
        JSON.stringify({ answers: { decision: { answers: ["Approve"] } } }),
        "attended-turn",
      );
      expect(runAdapter(dir, "record-human-turn", attended).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an explicit nested selection mints exactly one HUMAN_TURN across duplicate delivery", () => {
    const dir = scratchProject(true);
    try {
      const payload = structuredSelectionPayload(dir, JSON.stringify({
        answers: { decision: { answers: ["Approve"] } },
      }));
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      expect(humanActedSinceGate(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("what the person put in the box is on record word for word, question by question", () => {
    const dir = scratchProject(true);
    try {
      const words = "Reject: keep the old login page until the new one is tested";
      const payload = structuredSelectionPayload(dir, JSON.stringify({
        answers: { decision: { answers: [words] } },
      }));
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      const replied = readAudit(dir).split("\n## ").filter((block) => block.includes("**Event**: QUESTION_REPLIED"));
      expect(replied).toHaveLength(1);
      expect(replied[0]).toContain("**Question**: Approve?");
      expect(replied[0]).toContain(`**Reply**: ${words}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Codex's box lets the person move past a question and submit with it
  // unanswered: that question comes back as an empty list beside their other
  // picks (captured on Codex CLI 0.164.0).
  test("a box with one question left blank is the person's turn, and their pick is on record", () => {
    const dir = scratchProject(true);
    try {
      const payload = {
        ...structuredSelectionPayload(dir, JSON.stringify({
          answers: { colour: { answers: [] }, fruit: { answers: ["Pear"] } },
        }), "blank-question-turn"),
        tool_input: {
          questions: [
            { header: "Colour", id: "colour", question: "Favourite colour?", options: [{ label: "Red", description: "Choose Red." }, { label: "Blue", description: "Choose Blue." }] },
            { header: "Fruit", id: "fruit", question: "Favourite fruit?", options: [{ label: "Apple", description: "Choose Apple." }, { label: "Pear", description: "Choose Pear." }] },
          ],
        },
      };
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      const replied = readAudit(dir).split("\n## ").filter((block) => block.includes("**Event**: QUESTION_REPLIED"));
      expect(replied).toHaveLength(1);
      expect(replied[0]).toContain("**Question**: Favourite fruit?");
      expect(replied[0]).toContain("**Reply**: Pear");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("substantive Codex answer arrays mint, including opaque question IDs and cancellation words in prose", () => {
    for (const [index, answer] of ["Approve", "cancel the standing order via cron"].entries()) {
      const dir = scratchProject(true);
      try {
        const payload = structuredSelectionPayload(
          dir,
          JSON.stringify({
            answers: { [index === 0 ? "error" : "decision"]: { answers: [answer] } },
          }),
          `direct-${index}`,
        );
        expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
        expect(humanTurnCount(dir)).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("an explicit Abort option the person picked is their pick, and mints", () => {
    const dir = scratchProject(true);
    try {
      const payload = structuredSelectionPayload(
        dir,
        JSON.stringify({ answers: { decision: { answers: ["Abort"] } } }),
        "explicit-abort",
      );
      const question = ((payload.tool_input as { questions: Array<{ options: string[] }> }).questions[0]);
      question.options.push("Abort");
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Codex hands the hook nothing when its box is interrupted (measured
  // 2026-10-12: no PostToolUse at all) and `{"answers":{}}` when it runs out, so
  // a cancellation word in a box's answers is one the person typed there.
  test("a cancellation word the person typed into the box is their word, and mints", () => {
    for (const [index, answers] of [["Approve", "Dismissed"], ["Abort"], ["cancel"]].entries()) {
      const dir = scratchProject(true);
      try {
        const payload = structuredSelectionPayload(
          dir,
          JSON.stringify({ answers: { decision: { answers } } }),
          `typed-cancellation-word-${index}`,
        );
        expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
        expect(humanTurnCount(dir), answers.join(", ")).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("empty, timed-out, auto-resolved, error, and malformed responses do not mint", () => {
    const responses: unknown[] = [
      "{}",
      JSON.stringify({ status: "completed", answer: "Cancelled" }),
      JSON.stringify({ status: "cancelled", answer: "Approve" }),
      JSON.stringify({ answers: { decision: { answers: ["Approve"] } }, timedOut: true }),
      JSON.stringify({ answers: { decision: { answers: ["Approve"] } }, auto_resolved: true }),
      JSON.stringify({ answers: { decision: { answers: ["Approve"] } }, error: "transport failed" }),
      JSON.stringify({ answers: {} }),
      JSON.stringify({ answers: { decision: { answers: [] } } }),
      JSON.stringify({ answers: { decision: { answers: ["   "] } } }),
      JSON.stringify({ answer: "Approve" }),
      JSON.stringify({ selection: "Approve" }),
      "{malformed-json",
      { answers: { decision: { answers: ["Approve"] } } },
      null,
    ];
    const dir = scratchProject(true);
    try {
      for (const [index, response] of responses.entries()) {
        const payload = structuredSelectionPayload(dir, response, `rejected-${index}`);
        expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      }
      expect(humanTurnCount(dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a valid selection outside an active workflow is a no-op", () => {
    const dir = scratchProject(false);
    try {
      const payload = structuredSelectionPayload(dir, JSON.stringify({
        answers: { decision: { answers: ["Approve"] } },
      }));
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Measured live on Codex 0.160.0: the person typed a remark, the agent put
  // the next question in the box, the box ran out ({"answers":{}}), and an
  // answer the agent then logged was taken on the remark's turn.
  test("a box that runs out spends the remark before it, so the agent cannot answer for the person", () => {
    const dir = scratchProject(true);
    const answer = (details: string) => spawnSync(
      "bun",
      [join(dir, ".codex", "tools", "aidlc.ts"), "engine", "log", "answer", "--stage", "requirements-analysis", "--details", details],
      {
        cwd: dir,
        encoding: "utf-8",
        // The fixture guard profile skips presence; this case is about presence.
        env: {
          ...process.env,
          AIDLC_UNATTENDED: undefined,
          AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
          CLAUDE_PROJECT_DIR: undefined,
        } as NodeJS.ProcessEnv,
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      },
    );
    const typed = (turn: string, prompt: string) => runAdapter(dir, "record-human-turn", {
      hook_event_name: "UserPromptSubmit",
      session_id: "codex-structured-session",
      turn_id: turn,
      cwd: dir,
      prompt,
    });
    try {
      expect(typed("remark", "Can you ask me that one in the question box?").code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);

      const expired = structuredSelectionPayload(dir, JSON.stringify({ answers: {} }), "expired");
      const ran = runAdapter(dir, "record-human-turn", expired);
      expect(ran.code, ran.stderr).toBe(0);
      const context = JSON.parse(ran.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(context.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
      expect(context.hookSpecificOutput?.additionalContext).toContain("Ask the same question again");
      expect(context.hookSpecificOutput?.additionalContext).toContain("never pick an answer for the person");
      const annex = readFileSync(
        join(REPO_ROOT, "dist", "codex", ".agents", "skills", "aidlc", "question-rendering.md"),
        "utf-8",
      );
      expect(annex.replace(/\s+/g, " ")).toContain(
        "ask the same question again in your reply as numbered prose, not in the box, and end the turn; never pick an answer for the person",
      );
      // Duplicate delivery replays the response and records one row.
      expect(runAdapter(dir, "record-human-turn", expired).code).toBe(0);
      expect(readAudit(dir).split("**Event**: QUESTION_UNANSWERED").length - 1).toBe(1);
      expect(humanTurnCount(dir)).toBe(1);
      expect(humanTurnState(dir)).toBe("consumed");

      const refused = answer("A");
      expect(refused.status).not.toBe(0);
      expect(`${refused.stdout}${refused.stderr}`).toContain("no new human reply has arrived");
      expect(readAudit(dir)).not.toContain("**Event**: QUESTION_ANSWERED");

      // The person's own reply when they come back works as before.
      expect(typed("reply", "A").code).toBe(0);
      const recorded = answer("A");
      expect(recorded.status, recorded.stderr).toBe(0);
      expect(recorded.stdout).toContain("QUESTION_ANSWERED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t149 Codex typed guard switch", () => {
  test("a typed $aidlc summary-confirmation off prompt is recorded, and the setter the agent runs turns it off as the person's choice", () => {
    const dir = scratchProject(true);
    try {
      const typed = runAdapter(dir, "record-human-turn", {
        hook_event_name: "UserPromptSubmit",
        session_id: "codex-typed-session",
        turn_id: "typed-summary-off",
        cwd: dir,
        prompt: "$aidlc config set summary-confirmation off",
      });
      expect(typed.code, typed.stderr).toBe(0);
      // The hook applies nothing; the agent reads the line and runs the setter.
      expect(readFileSync(seededStateFile(dir), "utf-8")).not.toContain("- **Summary Confirmation**: off (set by you)");
      expect(readAudit(dir)).not.toContain("**Event**: CEREMONY_SET");
      const setter = () => spawnSync(
        "bun",
        [join(dir, ".codex", "tools", "aidlc.ts"), "engine", "config", "set", "summary-confirmation", "off"],
        {
          cwd: dir,
          encoding: "utf-8",
          env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        },
      );
      const lowered = setter();
      expect(lowered.status, lowered.stderr).toBe(0);
      const state = readFileSync(seededStateFile(dir), "utf-8");
      expect(state).toContain("- **Summary Confirmation**: off (set by you)");
      const audit = readAudit(dir);
      const ceremonyRows = audit.split("**Event**: CEREMONY_SET").slice(1);
      expect(ceremonyRows).toHaveLength(1);
      expect(ceremonyRows[0]).toContain("**Source**: you");

      // An agent-run repeat is a no-op: the saved line is already the person's off.
      const repeated = setter();
      expect(repeated.status, repeated.stderr).toBe(0);
      expect(repeated.stdout).toContain("Summary Confirmation is already off (set by you)");
      expect(readFileSync(seededStateFile(dir), "utf-8")).toBe(state);
      expect(readAudit(dir).split("**Event**: CEREMONY_SET").slice(1)).toEqual(ceremonyRows);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The hook applies nothing: the line is recorded whole, with its settings as
  // the engine's own parser reads them, and the agent runs the setter `next`
  // names. No note travels for it.
  test("a typed switch is recorded whole and applies nothing; no Guard Policy note travels", () => {
    const dir = scratchProject(true);
    try {
      const typed = runAdapter(dir, "record-human-turn", {
        hook_event_name: "UserPromptSubmit",
        session_id: "codex-typed-session",
        turn_id: "typed-fence-off",
        cwd: dir,
        prompt: "$aidlc --guard.review-freeze off fix the parser",
      });
      expect(typed.code, typed.stderr).toBe(0);
      // Nothing to say about the line: no note at all, or none about a switch.
      expect(typed.stdout).not.toContain("AIDLC Guard Policy");
      expect(typed.stdout).not.toContain("never run a setter for it");
      const [record] = listMessages(dir);
      expect(record.settings).toEqual([{ key: "guard.review-freeze", value: "off" }]);
      expect(record.words && personsWordsText(record.words)).toBe("fix the parser");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Codex 0.164.0 offers request_user_input_async beside its box on some models
// (every gpt-6 model in its catalog). An answer given there comes back as a new
// prompt in Codex's own reply envelope (codex-rs context-fragments
// answered_question.rs at rust-v0.164.0; LIVE_REPLY is a live capture): the
// person's turn, kept and read like a reply they typed in the chat, as their
// answer alone.
describe("t149 Codex async question box", () => {
  const SESSION = "019f0000-0000-7000-8000-00000000a51c";
  const OPEN = "<send_user_message_question_reply>";
  const CLOSE = "</send_user_message_question_reply>";
  const QUESTION = "How should I revise the tests in the code plan? The current plan checks Ada, Grace, a name containing a space, and a Unicode name.";
  const ANSWER = "Keep the existing Ada test unchanged";
  const LIVE_REPLY =
    `${OPEN}\n[{"answer":"${ANSWER}","question":"${QUESTION}",` +
    `"questionItemId":"[\\"request_user_input_async\\",\\"call_6973fa1c636951b6bd14f7d43cafd1e0\\",0]"}]\n${CLOSE}`;
  const entry = (answer: unknown, question = QUESTION, index = 0) => ({
    answer,
    question,
    questionItemId: JSON.stringify(["request_user_input_async", "call_6973fa1c636951b6bd14f7d43cafd1e0", index]),
  });
  const envelope = (entries: unknown, newline = "\n") => `${OPEN}${newline}${JSON.stringify(entries)}${newline}${CLOSE}`;
  let turn = 0;

  function prompt(dir: string, text: string, turnId?: string): { code: number; stderr: string } {
    turn += 1;
    return runAdapter(dir, "record-human-turn", {
      hook_event_name: "UserPromptSubmit",
      session_id: SESSION,
      turn_id: turnId ?? `019f0000-0000-7000-8000-a51c${String(turn).padStart(8, "0")}`,
      transcript_path: null,
      cwd: dir,
      model: "global.openai.gpt-6-astra",
      permission_mode: "default",
      prompt: text,
    });
  }

  function keptTexts(dir: string): string[] {
    return listMessages(dir).map((record) => personsWordsText(record.text));
  }

  test("an answer in Codex's async question box is the person's turn, kept and read at the gate as their own words", () => {
    const dir = scratchProject(true);
    try {
      const stage = "requirements-analysis";
      writeFileSync(
        join(seededAuditDir(dir), pinnedShardName()),
        `${readFileSync(join(seededAuditDir(dir), pinnedShardName()), "utf-8")}\n## Stage Awaiting Approval\n` +
          `**Timestamp**: 2026-10-25T19:47:00Z\n**Event**: STAGE_AWAITING_APPROVAL\n**Stage**: ${stage}\n\n---\n`,
      );
      const sent = prompt(dir, LIVE_REPLY);
      expect(sent.code, sent.stderr).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      const [record] = listMessages(dir);
      expect(record.source).toBe("prompt");
      expect(personsWordsText(record.text)).toBe(ANSWER);
      expect(record.words && personsWordsText(record.words)).toBe(ANSWER);
      expect(personsGateReply(dir, SESSION, stage).words).toBe(ANSWER);
      expect(readAudit(dir)).not.toContain(OPEN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an envelope with several answers keeps each, one per line, in the order Codex sent them", () => {
    const dir = scratchProject(true);
    try {
      prompt(dir, envelope([entry("Postgres", "Which database?", 0), entry("Keep the old login page until the new one is tested", "Anything else?", 1)]));
      expect(keptTexts(dir)).toEqual(["Postgres\nKeep the old login page until the new one is tested"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an answer that holds Codex's closing marker, or CRLF around the body, is still one answer, unwrapped", () => {
    const dir = scratchProject(true);
    try {
      const marked = `Name the tag ${CLOSE} in the README`;
      prompt(dir, envelope([entry(marked)]));
      prompt(dir, envelope([entry("Approve Plan")], "\r\n"));
      expect(keptTexts(dir).sort()).toEqual(["Approve Plan", marked].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a switch the person typed in the async box's own field is on record as typed", () => {
    const dir = scratchProject(true);
    try {
      prompt(dir, envelope([entry("$aidlc --guard.review-freeze off fix the parser")]));
      const [record] = listMessages(dir);
      expect(record.settings).toEqual([{ key: "guard.review-freeze", value: "off" }]);
      expect(record.words && personsWordsText(record.words)).toBe("fix the parser");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the envelope delivered twice is one turn", () => {
    const dir = scratchProject(true);
    try {
      prompt(dir, LIVE_REPLY, "019f0000-0000-7000-8000-a51c0000d001");
      prompt(dir, LIVE_REPLY, "019f0000-0000-7000-8000-a51c0000d001");
      expect(humanTurnCount(dir)).toBe(1);
      expect(keptTexts(dir)).toEqual([ANSWER]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Only Codex's envelope around the whole prompt, with its JSON body, is
  // Codex's. Anything else is what the person sent, kept as it came,
  // including Codex's own no-marker form for an over-long question id.
  test("a prompt that only looks like Codex's envelope is kept as it came", () => {
    const dir = scratchProject(true);
    try {
      const lookalikes = [
        `what is this? ${LIVE_REPLY}`,
        `${LIVE_REPLY} why does it show up?`,
        `${OPEN}\n[{"answer":"Approve Plan",}]\n${CLOSE}`,
        envelope(entry("Approve Plan")),
        envelope([]),
        envelope([{ question: QUESTION }]),
        envelope([entry(42)]),
        envelope([entry("Approve Plan"), "Request Changes"]),
        `${OPEN}\n[{"answer":"Approve Plan"}]`,
        `> ${QUESTION}\n\n${ANSWER}`,
      ];
      for (const said of lookalikes) prompt(dir, said);
      expect(keptTexts(dir).sort()).toEqual([...lookalikes].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #1411: Codex runs UserPromptSubmit for every user input in a thread,
// including a subagent's: the brief spawn_agent sends, and every follow-up the
// agent sends it, arrive as `prompt` under the ROOT session id. Codex marks
// them: a thread-spawned subagent's payload carries agent_id and agent_type,
// the root thread's never does (codex-rs hook_runtime.rs
// thread_spawn_subagent_hook_context; upstream test
// subagent_start_replaces_session_start_and_injects_context). Only what the
// person types in the main chat is their turn.
describe("t149 Codex subagent prompts are not the person's turn", () => {
  const ROOT_SESSION = "019f0000-0000-7000-8000-000000001411";
  const BRIEF =
    "You are performing an ADVISORY architecture review of the NFR Requirements stage.\n" +
    "Read the stage artifacts and return your findings. Approve if nothing blocks. t149-brief-marker";
  let turn = 0;

  function prompt(
    dir: string,
    text: string,
    subagent = false,
    transcriptPath: string | null = null,
  ): { code: number; stderr: string } {
    turn += 1;
    return runAdapter(dir, "record-human-turn", {
      hook_event_name: "UserPromptSubmit",
      session_id: ROOT_SESSION,
      turn_id: `019f0000-0000-7000-8000-${String(turn).padStart(12, "0")}`,
      transcript_path: transcriptPath,
      cwd: dir,
      model: "gpt-5.5",
      permission_mode: "default",
      prompt: text,
      ...(subagent
        ? { agent_id: "019f0000-0000-7000-8000-0000000c4114", agent_type: "aidlc-architecture-reviewer-agent" }
        : {}),
    });
  }

  function appendEvent(dir: string, event: string, stage: string): void {
    writeFileSync(
      join(seededAuditDir(dir), pinnedShardName()),
      `${readFileSync(join(seededAuditDir(dir), pinnedShardName()), "utf-8")}\n## ${event}\n` +
        `**Timestamp**: 2026-08-03T18:57:53Z\n**Event**: ${event}\n**Stage**: ${stage}\n\n---\n`,
    );
  }

  function keptWords(dir: string): string {
    const wordsDir = join(engineDir(dir), "gate-words");
    return existsSync(wordsDir)
      ? readdirSync(wordsDir).map((name) => readFileSync(join(wordsDir, name), "utf-8")).join("\n")
      : "";
  }

  test("a subagent's brief records no turn; the person's prompt, typed while it runs, does", () => {
    const dir = scratchProject(true);
    try {
      appendEvent(dir, "STAGE_STARTED", "requirements-analysis");
      const brief = prompt(dir, BRIEF, true);
      expect(brief.code, brief.stderr).toBe(0);
      // A follow-up the agent sends the running subagent is the agent too.
      prompt(dir, "Also read the NFR design notes before you answer.", true);
      expect(humanTurnCount(dir)).toBe(0);
      expect(humanTurnState(dir)).toBe("none");
      expect(keptWords(dir)).toBe("");
      expect(existsSync(humanTurnMarkerPath(dir))).toBe(false);

      const typed = prompt(dir, "Also check the p99 latency budget, please.");
      expect(typed.code, typed.stderr).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      expect(humanTurnState(dir)).toBe("acted");
      expect(keptWords(dir)).toContain("Also check the p99 latency budget, please.");
      expect(existsSync(humanTurnMarkerPath(dir))).toBe(true);

      // The person's own words count in the main chat whatever they say, even
      // the brief's exact text.
      prompt(dir, BRIEF);
      expect(humanTurnCount(dir)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a subagent's brief is never read as the person's own words at a gate", () => {
    const dir = scratchProject(true);
    try {
      const gate = { stage: "requirements-analysis", acceptAsIs: false };
      appendEvent(dir, "STAGE_AWAITING_APPROVAL", gate.stage);
      prompt(dir, BRIEF, true);
      expect(personsGateReply(dir, ROOT_SESSION, gate.stage).words).toBeNull();
      prompt(dir, "Please add a p99 latency budget of 200 ms.");
      prompt(dir, BRIEF, true);
      expect(personsGateReply(dir, ROOT_SESSION, gate.stage).words).toBe("Please add a p99 latency budget of 200 ms.");
      expect(keptWords(dir)).not.toContain("t149-brief-marker");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Codex's internal reviewers (the /review reviewer, Guardian auto-review)
  // run as their own threads under the root session id with no agent_id; the
  // transcript_path Codex sends names the thread whose input it is
  // (rollout-<timestamp>-<thread id>.jsonl), and the root thread's id is the
  // session id (codex-rs core/src/session/session.rs, rollout_file_name.rs).
  test("input to another Codex thread (an internal reviewer) is not the person's turn", () => {
    const dir = scratchProject(true);
    try {
      const sessions = "/home/person/.codex/sessions/2026/10/01";
      const reviewer = `${sessions}/rollout-2026-10-01T09-15-02-019f0000-0000-7000-8000-00000000beef.jsonl`;
      const root = `${sessions}/rollout-2026-10-01T09-00-00-${ROOT_SESSION}.jsonl`;
      prompt(dir, "Review the current code changes and report prioritized findings.", false, reviewer);
      expect(humanTurnCount(dir)).toBe(0);
      expect(keptWords(dir)).toBe("");
      // The root thread's own rollout, an uppercase spelling of it, a reverted
      // root's rollout, and no transcript at all are the main chat.
      prompt(dir, "Approve", false, root);
      prompt(dir, "Approve", false, root.toUpperCase().replace("/HOME/PERSON/.CODEX/SESSIONS", sessions));
      prompt(dir, "Approve", false, root.replace(".jsonl", "_019f0000-0000-7000-8000-0000000000aa.jsonl"));
      prompt(dir, "Approve", false, null);
      expect(humanTurnCount(dir)).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an approval after only a subagent's prompt is refused until the person replies", () => {
    const dir = scratchProject(true);
    try {
      // A gate with no reviewer, so presence is the only check in play.
      writeFileSync(
        seededStateFile(dir),
        readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-mid-ideation.md"), "utf-8"),
      );
      const stage = "feasibility";
      const state = (args: string[]) => {
        const r = spawnSync("bun", [join(dir, ".codex", "tools", "aidlc-state.ts"), ...args, "--project-dir", dir], {
          cwd: dir,
          encoding: "utf-8",
          env: {
            ...process.env,
            AIDLC_SKIP_ARTIFACT_GUARD: "1",
            AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
            AIDLC_SKIP_HUMAN_PRESENCE_GUARD: undefined,
            AIDLC_UNATTENDED: undefined,
            AIDLC_PROJECT_DIR: undefined,
            CLAUDE_PROJECT_DIR: undefined,
          } as NodeJS.ProcessEnv,
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        });
        return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
      };
      const opened = state(["gate-start", stage]);
      expect(opened.code, opened.out).toBe(0);
      prompt(dir, "Approve", true);
      const refused = state(["approve", stage, "--user-input", "Approve"]);
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("no new human reply has been received");
      expect(readAudit(dir)).not.toContain("**Event**: GATE_APPROVED");

      prompt(dir, "Approve");
      const approved = state(["approve", stage, "--user-input", "Approve"]);
      expect(approved.code, approved.out).toBe(0);
      expect(readAudit(dir).split("**Event**: GATE_APPROVED").length - 1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("t149 Codex hook adapter (live-captured payload fixtures)", () => {
  test("0: a Bash command keeps its own words, and the chat's session still routes the person's turn", () => {
    const dir = scratchProject(true);
    try {
      writeSessionBinding(
        dir,
        "codex-command-session",
        DEFAULT_SPACE,
        DEFAULT_RECORD_DIR,
        "switch",
      );
      const other = createIntent(dir, "cursor-other", DEFAULT_SPACE, "feature");
      writeFileSync(
        join(intentsDirOf(dir, DEFAULT_SPACE), other.dirName, "aidlc-state.md"),
        readFileSync(seededStateFile(dir), "utf-8"),
      );
      setActiveIntentCursor(dir, other.dirName, DEFAULT_SPACE);
      // Codex gives the command this session as CODEX_THREAD_ID and the tools
      // read it there (case 0c), so the registered PreToolUse group has nothing
      // to write into the command: a rewrite would start it with `export` and
      // the shipped rules/default.rules prefixes (`git worktree`, `bun
      // .codex/tools/`) would never match it, so every git write escalated.
      const command = "bun .codex/tools/aidlc-orchestrate.ts next";
      const r = runAdapter(dir, "guard-tool-call", {
        hook_event_name: "PreToolUse",
        session_id: "codex-command-session",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command },
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");

      const humanTurn = runAdapter(dir, "record-human-turn", {
        hook_event_name: "UserPromptSubmit",
        session_id: "codex-command-session",
        turn_id: "bound-human-turn",
        cwd: dir,
      });
      expect(humanTurn.code, humanTurn.stderr).toBe(0);
      expect(readRecordAudit(dir, DEFAULT_RECORD_DIR)).toContain(
        "**Event**: HUMAN_TURN",
      );
      expect(readRecordAudit(dir, other.dirName)).not.toContain(
        "**Event**: HUMAN_TURN",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("0c: a Codex command's tool works on the record its thread is bound to", () => {
    const dir = scratchProject(true);
    try {
      writeSessionBinding(dir, "codex-command-session", DEFAULT_SPACE, DEFAULT_RECORD_DIR, "switch");
      const other = createIntent(dir, "codex-other", DEFAULT_SPACE, "feature");
      writeFileSync(
        join(intentsDirOf(dir, DEFAULT_SPACE), other.dirName, "aidlc-state.md"),
        readFileSync(seededStateFile(dir), "utf-8"),
      );
      setActiveIntentCursor(dir, other.dirName, DEFAULT_SPACE);
      // The whole delivery, the way the agent takes it: a step may arrive as
      // rule parts (or the conductor persona for a chat that does not hold it)
      // before the run-stage that names the record.
      const next = (thread: string | undefined) => {
        const run = (argv: string[]) => {
          const r = spawnSync("bun", [join(dir, ".codex", "tools", "aidlc-orchestrate.ts"), ...argv], {
            cwd: dir,
            encoding: "utf-8",
            env: {
              ...process.env,
              AIDLC_SESSION_OVERRIDE: undefined,
              AIDLC_SESSION_OVERRIDE_SOURCE: undefined,
              CLAUDE_PROJECT_DIR: undefined,
              CODEX_SESSION_ID: undefined,
              CODEX_THREAD_ID: thread,
            } as NodeJS.ProcessEnv,
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          });
          return `${r.stdout ?? ""}${r.stderr ?? ""}`;
        };
        let out = run(["next"]);
        let whole = out;
        for (let hop = 0; hop < 10; hop++) {
          let step: { kind?: unknown; receipt?: unknown };
          try {
            step = JSON.parse(out.trim()) as { kind?: unknown; receipt?: unknown };
          } catch {
            break;
          }
          if (step.kind !== "load-steering" || typeof step.receipt !== "string") break;
          out = run(["continue", step.receipt]);
          whole += out;
        }
        return whole;
      };
      expect(next("codex-command-session")).toContain(`intents/${DEFAULT_RECORD_DIR}/`);
      expect(next(undefined)).toContain(`intents/${other.dirName}/`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("0d: Codex's own session names are protected like the session override", () => {
    const guard = readFileSync(join(REPO_ROOT, "core", "hooks", "runtime-integrity.ts"), "utf-8");
    expect(guard).toContain('"CODEX_THREAD_ID",');
    expect(guard).toContain('"CODEX_SESSION_ID",');
  });

  test("1: stop blocks with a reason while the workflow has pending work (verbatim contract)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop, dir));
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as { decision?: string; reason?: string };
      expect(out.decision).toBe("block");
      expect(out.reason ?? "").not.toBe("");
      // The reason passes through verbatim: one plain line the person can
      // read, with no command (the Codex skill names the harness-local step).
      expect(out.reason ?? "").toStartWith("AI-DLC is carrying on");
      expect(out.reason).not.toContain("aidlc-orchestrate");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Claude Code shows a Stop hook's whole note to the person ("Stop hook
  // error: ..."): the note is one line they can read, naming where the work
  // carries on, with no command (the agent's steps are in the Codex skill).
  test("1b: the stop note is one line the person can read, naming where the work carries on", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop, dir));
      const out = JSON.parse(r.stdout) as { decision?: string; reason?: string };
      expect(out.decision).toBe("block");
      expect(out.reason).toBe("AI-DLC is carrying on with Requirements Analysis.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The step a tool that hides the note gets after the line (Kiro CLI,
  // opencode, Kiro IDE), in its wording now (it names the install's park) and
  // the one before; the matcher knows both by their opening and close.
  const OLD_AGENT_STEP =
    "If you had just asked the person a question, record it with `log decision` and end your turn saying nothing. " +
    "Otherwise, if you carry on with the work, first say that line to the person once, on its own line; " +
    "it is AI-DLC's line, not the person's, and confirms nothing, so record nothing as theirs because of it. " +
    "Say nothing else about this note.";
  const AGENT_STEP = OLD_AGENT_STEP.replace(
    "Otherwise,",
    "If the person asked you to stop or pause, run `bun .kiro/tools/aidlc-orchestrate.ts park --person-asked` and end your turn. Otherwise,",
  );

  // A turn whose person engaged the work, then a user-role message, then an
  // answer with no engine call: blocks when that message is the hook's own
  // note, and ends the turn when it is the person's.
  function stopAfterMessage(dir: string, message: string): string {
    const entry = (payload: Record<string, unknown>) => JSON.stringify({ type: "response_item", payload });
    const transcript = join(dir, "rollout-2026-06-26T00-00-00.jsonl");
    writeFileSync(transcript, [
      entry({ type: "message", role: "user", content: [{ type: "input_text", text: "ok, continue the workflow" }] }),
      entry({ type: "function_call", name: "Bash", arguments: JSON.stringify({ command: "bun .codex/tools/aidlc-orchestrate.ts next" }) }),
      entry({ type: "message", role: "user", content: [{ type: "input_text", text: message }] }),
      entry({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Two questions are still open." }] }),
    ].join("\n") + "\n", "utf-8");
    return runAdapter(dir, "continue-workflow", withCwd({ ...FIXTURES.stop, transcript_path: transcript }, dir)).stdout.trim();
  }

  // A user message Codex did not wrap as a hook's is a message of the person's,
  // whatever its words: no text match tells the hook's own lines from theirs,
  // so an answer to it with no engine call ends the turn. Each line the hook
  // writes, and the earlier one-line note, alike.
  test("1c: a message with the stop note's words and no wrapper of Codex's is the person's", () => {
    for (const note of [
      "AI-DLC is carrying on with Requirements Analysis.",
      "AI-DLC is carrying on with Code Generation for alpha.",
      "AI-DLC is carrying on.",
      `AI-DLC is carrying on with Code Generation for alpha.\n${AGENT_STEP}`,
      `AI-DLC is carrying on with Code Generation for alpha.\n${OLD_AGENT_STEP}`,
      "Requirements Analysis is not finished yet. Next: `bun .codex/tools/aidlc-orchestrate.ts next`.",
      "Code Generation for alpha is not finished yet. Next: finish its steps, then `aidlc engine orchestrate report --stage code-generation --result <outcome>`.",
    ]) {
      const dir = scratchProject(true);
      try {
        expect(stopAfterMessage(dir, note), note).toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // A person's own message that starts like a note but is not one of the
  // hook's own lines (no command in the older form, no stage the hook names
  // in the new one) is the person talking: an answer to it with no engine call
  // ends the turn.
  test("1d: a person's message shaped like the note is still the person", () => {
    for (const said of [
      "Requirements Analysis is not finished yet. Next: explain what is missing.",
      "AI-DLC is carrying on with the old plan.",
      "AI-DLC is carrying on with Requirements Analysis for the whole team.",
      `AI-DLC is carrying on with Requirements Analysis.\n${AGENT_STEP} Why does it keep saying that?`,
      `Why? AI-DLC is carrying on with Requirements Analysis.\n${AGENT_STEP}`,
      `AI-DLC is carrying on with the old plan.\n${AGENT_STEP}`,
    ]) {
      const dir = scratchProject(true);
      try {
        expect(stopAfterMessage(dir, said), said).toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // Codex 0.160 stores the Stop reason as a user message wrapped in its own
  // <hook_prompt hook_run_id="stop:..."> tag, with < > & escaped (live run:
  // engine call, a reply, the blocked stop, the wrapped note, then a reply
  // with no engine call). The wrapped note is still the hook's, so that reply
  // does not make the turn chat: the stop blocks again.
  function stopAfterHookPrompt(dir: string, wrapped: string): string {
    const entry = (payload: Record<string, unknown>) => JSON.stringify({ type: "response_item", payload });
    const transcript = join(dir, "rollout-2026-10-06T09-26-38.jsonl");
    writeFileSync(transcript, [
      entry({ type: "message", role: "user", content: [{ type: "input_text", text: "Run AI-DLC's next step and tell me in one line what it asks for." }] }),
      entry({ type: "function_call", name: "Bash", arguments: JSON.stringify({ command: "bun .codex/tools/aidlc.ts engine orchestrate next" }) }),
      entry({ type: "message", role: "assistant", content: [{ type: "output_text", text: "AI-DLC asks the developer to analyze the existing code before Requirements Analysis." }] }),
      entry({ type: "message", role: "user", content: [{ type: "input_text", text: wrapped }] }),
      entry({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Still waiting on the developer." }] }),
    ].join("\n") + "\n", "utf-8");
    return runAdapter(dir, "continue-workflow", withCwd({ ...FIXTURES.stop, transcript_path: transcript }, dir)).stdout.trim();
  }
  const hookPrompt = (dir: string, inner: string) =>
    `<hook_prompt hook_run_id="stop:14:${dir}/.codex/hooks.json">${inner}</hook_prompt>`;
  // The live note, word for word as the rollout stored it.
  const LIVE_WRAPPED_NOTE =
    'The AI-DLC workflow is not finished (current stage "reverse-engineering"). If you just asked the person a question and are waiting for the answer, run `bun .codex/tools/aidlc.ts engine log decision --stage reverse-engineering --decision "&lt;the question&gt;" --options "&lt;the choices&gt;"`, adding any `--single`, `--checkpoint` or `--questions-file` flags that question\'s own instructions use, and end your turn without asking it again. Otherwise run `bun .codex/tools/aidlc-orchestrate.ts next`, do what the step it prints asks, then run `bun .codex/tools/aidlc-orchestrate.ts report --stage &lt;stage&gt; --result &lt;outcome&gt;`; repeat until it answers `done`. If the person asked to stop here, run `bun .codex/tools/aidlc-orchestrate.ts park`. Never mark a stage done or approved just to end the turn, and tell the person nothing about this note.';

  test("1e: a message Codex wrapped as a Stop hook's is the hook's, whatever is inside, so a reply with no engine call is still sent on", () => {
    for (const inner of [
      LIVE_WRAPPED_NOTE,
      "please explain the plan",
      "AI-DLC is carrying on with Requirements Analysis.",
      "AI-DLC is carrying on with Feedback &amp; Optimization.",
      "AI-DLC is carrying on.",
      `AI-DLC is carrying on with Requirements Analysis.\n${AGENT_STEP}`,
      "Requirements Analysis is not finished yet. Next: `bun .codex/tools/aidlc-orchestrate.ts next`.",
    ]) {
      const dir = scratchProject(true);
      try {
        const out = stopAfterHookPrompt(dir, hookPrompt(dir, inner));
        expect((JSON.parse(out || "{}") as { decision?: string }).decision, inner).toBe("block");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // Only Codex's Stop wrapper around the whole message is the hook's. A
  // person's message with the tag and words of their own, or another wrapper,
  // stays the person's: the answer to it with no engine call ends the turn.
  test("1f: a person's message that only looks like Codex's wrapper is still the person", () => {
    for (const said of [
      (dir: string) => `${hookPrompt(dir, "AI-DLC is carrying on with Requirements Analysis.")} why does this keep showing up?`,
      (dir: string) => `what is this? ${hookPrompt(dir, "AI-DLC is carrying on with Requirements Analysis.")}`,
      () => '<hook_prompt hook_run_id="session:1">AI-DLC is carrying on with Requirements Analysis.</hook_prompt>',
      () => "<hook_prompt>AI-DLC is carrying on with Requirements Analysis.</hook_prompt>",
    ]) {
      const dir = scratchProject(true);
      try {
        const message = said(dir);
        expect(stopAfterMessage(dir, message), message).toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // In an attended run the turn that engaged the work and then asked in prose
  // ends with no note: the question stays on screen for the person.
  test("1g: in an attended run an engaged turn ends with no stop note", () => {
    const dir = scratchProject(true);
    try {
      const transcript = join(dir, "rollout-2026-10-22T00-00-00.jsonl");
      const entry = (payload: Record<string, unknown>) => JSON.stringify({ type: "response_item", payload });
      writeFileSync(transcript, [
        entry({ type: "message", role: "user", content: [{ type: "input_text", text: "Guide me through the questions" }] }),
        entry({ type: "function_call", name: "Bash", arguments: JSON.stringify({ command: "bun .codex/tools/aidlc-orchestrate.ts next" }) }),
        entry({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Who reads the greeting? 1. A person 2. A script" }] }),
      ].join("\n") + "\n", "utf-8");
      const r = runAdapter(dir, "continue-workflow", withCwd({ ...FIXTURES.stop, transcript_path: transcript }, dir), { AIDLC_UNATTENDED: "0" });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2: stop is silent (no block) when no workflow state exists", () => {
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop, dir));
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2a: state-transition guard preserves exit 2 and stderr", () => {
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "state-transition-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "Bash",
        tool_input: {
          command:
            "bun .codex/tools/aidlc.ts engine hook record-human-turn",
        },
      });
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("AIDLC runtime records and hooks belong to the harness");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2b: spawn_agent dispatch carries the exact active-stage rule bundle", () => {
    const dir = scratchProject(true);
    try {
      cpSync(
        join(REPO_ROOT, "dist", "codex", "aidlc"),
        join(dir, "aidlc"),
        { recursive: true },
      );
      const r = runAdapter(dir, "deliver-stage-rules", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "spawn_agent",
        tool_input: {
          agent_type: "aidlc-product-agent",
          message:
            "Run .codex/aidlc-common/stages/inception/user-stories.md.",
        },
      });
      expect(r.code, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: {
          hookEventName?: string;
          permissionDecision?: string;
          updatedInput?: { message?: string };
        };
      };
      expect(out.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      expect(out.hookSpecificOutput?.permissionDecision).toBe("allow");
      const message = out.hookSpecificOutput?.updatedInput?.message ?? "";
      expect(message).toContain("first-class");
      expect(message).toContain("Given/When/Then");
      expect(message).toContain("AIDLC_DISPATCH_RULES_BEGIN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2b2: plan-approval guard calls carry the payload session id", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "guard-input.jsonl");
      writeFileSync(join(dir, ".codex", "hooks", "aidlc-plan-approval-guard.ts"), recordingGuard(capture), "utf-8");
      const env = { AIDLC_COMPILED_EXECUTABLE: "" };
      for (const payload of [
        {
          tool_name: "apply_patch",
          tool_input: { command: "*** Begin Patch\n*** Add File: src/a.ts\n+a\n*** End Patch\n" },
        },
        { tool_name: "spawn_agent", tool_input: { agent_type: "aidlc-developer-agent", message: "AIDLC-UNIT: todo-core" } },
        { tool_name: "Bash", tool_input: { command: "echo hi" } },
      ]) {
        const r = runAdapter(
          dir,
          "plan-approval-guard",
          { hook_event_name: "PreToolUse", cwd: dir, session_id: "S-CODEX", ...payload },
          env,
        );
        expect(r.code).toBe(0);
      }
      expect(forwardedSessions(capture)).toEqual(["S-CODEX", "S-CODEX", "S-CODEX"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2c: plan-approval guard reads the spawn target from tool_input.agent_type", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        agent_type: "aidlc-quality-agent",
        tool_name: "spawn_agent",
        tool_input: {
          agent_type: "aidlc-developer-agent",
          message: "AIDLC-UNIT: todo-core\nImplement todo-core",
        },
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("Code generation cannot start");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2cc: native Codex apply_patch and Bash mutation payloads reach plan approval", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const patch = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "apply_patch",
        tool_input: {
          command:
            "*** Begin Patch\n*** Add File: src/blocked.ts\n+blocked\n*** End Patch\n",
        },
      });
      expect(patch.code).toBe(2);
      expect(patch.stderr).toContain("Code generation cannot");

      const shell = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command: "git diff --output=src/blocked.diff" },
      });
      expect(shell.code).toBe(2);
      expect(shell.stderr).toContain("Code generation cannot");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2e: plan-approval-guard lifts tool_input.workdir into the top-level cwd (Facet B parity)", () => {
    // Facet B parity: the codex adapter's rewriteStdinCwd lifts
    // tool_input.workdir into the top-level cwd the core guard reads
    // (parsed.cwd in its isFrameworkToolInvocation). The guard's
    // isFrameworkToolInvocation resolves a `bun .codex/tools/aidlc-*.ts`
    // script against cwd (resolve(cwd, script) at line 488); the
    // framework-tool exemption succeeds only when that resolves into the
    // project's .codex/tools. With the lift, cwd = the workdir; without it,
    // an absent top-level cwd falls back to the project dir (where
    // .codex/tools exists). So a workdir pointing at a directory with NO
    // .codex/tools proves the lift happened: the exemption fails and the
    // unapproved code-generation command blocks (exit 2). The control below
    // pins that the same command is exempt (exit 0) when cwd resolves to the
    // project dir — i.e. the block is caused by the cwd lift, not the command.
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const command = "bun .codex/tools/aidlc-orchestrate.ts next";

      // Lifted: top-level cwd intentionally absent, workdir = a dir with no
      // .codex/tools. The adapter must lift workdir into cwd, so the guard
      // resolves the script against /tmp/subdir → exemption fails → block.
      const lifted = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command, workdir: "/tmp/subdir" },
      });
      expect(lifted.code).toBe(2);
      expect(lifted.stderr).toContain("Code generation cannot");

      // Control: top-level cwd = the project dir, no workdir. The guard
      // resolves the script against the project dir (.codex/tools exists)
      // → exemption succeeds → allow (exit 0).
      const control = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command },
      });
      expect(control.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2d: another spawn target is not blocked when its message mentions the developer agent", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "spawn_agent",
        tool_input: {
          agent_type: "aidlc-quality-agent",
          message: "Review aidlc-developer-agent output for todo-core",
        },
      });
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2d: state-transition guard blocks lifecycle routing from a Codex subagent", () => {
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "state-transition-guard", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "Bash",
        agent_type: "aidlc-product-lead-agent",
        tool_input: {
          command: "bun .codex/tools/aidlc-orchestrate.ts next --resume",
        },
      });
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("only the main workflow session can change stage status or routing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3: session-start emits the Codex hookSpecificOutput wrapper with workflow context", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart, dir));
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(out.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(out.hookSpecificOutput?.additionalContext).toContain("AIDLC WORKFLOW ACTIVE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // P9: the adapter resolves an apply_patch Add/Update File path from the payload's
  // cwd, the project dir here (harness/codex/hooks/aidlc-codex-adapter.ts patchedFiles) and
  // forwards it to the core write-audit-log, which now logs a write ONLY when the
  // path is under the active intent's record root (docsRoot()). The captured
  // fixture is a verbatim pre-workspace run whose paths are `aidlc-docs/<rel>`;
  // a real post-P9 Codex run emits the per-intent record path. So we remap the
  // captured prefix to the active intent's record-relative prefix before driving
  // the adapter — the workspace analog of the old flat capture.
  test("4: apply_patch Add File under the intent record lands ARTIFACT_CREATED in the audit", () => {
    const dir = scratchProject(true);
    try {
      const recordPrefix = `aidlc/spaces/${DEFAULT_SPACE}/intents/${DEFAULT_RECORD_DIR}`;
      const remapped = remapApplyPatchPaths(
        FIXTURES.postToolUse_applyPatch_aidlcDocs,
        recordPrefix,
      );
      const r = runAdapter(dir, "audit-and-sensors", withCwd(remapped, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("ARTIFACT_");
      expect(audit).toContain("intent-capture");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5: apply_patch on a non-aidlc file is a clean audit no-op", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "audit-and-sensors",
        withCwd(FIXTURES.postToolUse_applyPatch_plain, dir),
      );
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).not.toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6: update_plan in_progress step with [slug] suffix syncs the state file", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "sync-workflow-state",
        withCwd(FIXTURES.postToolUse_updatePlan_slug, dir),
      );
      expect(r.code).toBe(0);
      const after = readFileSync(seededStateFile(dir), "utf-8");
      expect(/\*\*Current Stage\*\*:\s*intent-capture/.test(after)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("7: update_plan without a [slug] suffix is a clean no-op", () => {
    const dir = scratchProject(true);
    try {
      const before = readFileSync(seededStateFile(dir), "utf-8");
      const r = runAdapter(dir, "sync-workflow-state", withCwd(FIXTURES.postToolUse_updatePlan, dir));
      expect(r.code).toBe(0);
      const after = readFileSync(seededStateFile(dir), "utf-8");
      expect(after).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("8: log-subagent emits SUBAGENT_COMPLETED to the audit", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "log-subagent", withCwd(FIXTURES.subagentStop, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("SUBAGENT_COMPLETED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("9: duplicate delivery replays the response without a second audit row (×2 idempotency)", () => {
    const dir = scratchProject(true);
    try {
      const payload = withCwd(FIXTURES.subagentStop, dir);
      const r1 = runAdapter(dir, "log-subagent", payload);
      const r2 = runAdapter(dir, "log-subagent", payload);
      expect(r1.code).toBe(0);
      expect(r2.code).toBe(0);
      expect(r2.stdout).toBe(r1.stdout);
      const audit = readAudit(dir);
      const rows = audit.match(/SUBAGENT_COMPLETED/g) ?? [];
      expect(rows.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("9b: the replay cache lives in the project's own aidlc/.aidlc-engine/sessions/, keeps at most 64 slots under 5 minutes old, and writes nothing in the OS temp folder", () => {
    const dir = scratchProject(true);
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "t149-temp-")));
    try {
      const payload = withCwd(FIXTURES.subagentStop, dir);
      const tempEnv = { TMPDIR: temp, TEMP: temp, TMP: temp };
      const cache = join(sessionsDir(dir), "codex-dedupe");
      // Left from earlier deliveries: one slot past the age bound, and a burst
      // of 70 fresh ones a minute old (a live run made 1247 in 27 minutes).
      const stale = join(cache, "stale-slot");
      mkdirSync(stale, { recursive: true });
      const past = new Date(Date.now() - 6 * 60 * 1000);
      utimesSync(stale, past, past);
      const minuteAgo = new Date(Date.now() - 60 * 1000);
      for (let i = 0; i < 70; i++) {
        const fresh = join(cache, `fresh-${String(i).padStart(2, "0")}`);
        mkdirSync(fresh);
        utimesSync(fresh, minuteAgo, minuteAgo);
      }
      const r1 = runAdapter(dir, "log-subagent", payload, tempEnv);
      const r2 = runAdapter(dir, "log-subagent", payload, tempEnv);
      expect(r1.code).toBe(0);
      expect(r2.code).toBe(0);
      // The duplicate still replays the first run under the bound.
      expect(r2.stdout).toBe(r1.stdout);
      expect((readAudit(dir).match(/SUBAGENT_COMPLETED/g) ?? []).length).toBe(1);
      // Nothing of the person's outside the project.
      expect(readdirSync(temp).filter((name) => name.startsWith("aidlc-codex-"))).toEqual([]);
      // The stale slot is gone, the burst is cut to the newest, the slot that
      // served this delivery is among them with its response.
      const slots = readdirSync(cache);
      expect(slots).not.toContain("stale-slot");
      expect(slots.length).toBe(64);
      const slot = slots.find((name) => !name.startsWith("fresh-"));
      if (slot === undefined) throw new Error(`no slot for the delivery in ${slots.join(",")}`);
      expect(existsSync(join(cache, slot, "response.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(temp, { recursive: true, force: true });
    }
  });

  // A person who types the same words again while the turn is still closing
  // lands in the same Codex turn: Codex 0.162.1 sends that UserPromptSubmit,
  // and the Stop after it, with stdin byte-identical to the first. The agent
  // has spoken in between; a Codex duplicate of the UserPromptSubmit that comes
  // with its original finds no new assistant message in the rollout. The Stop
  // check runs on every delivery, so the rollout changes nothing for it (9d). The rollout carries what 0.162.1
  // writes around each message: the user's line and the agent_message event
  // that repeats the assistant's words.
  const REPEAT_SESSION = "019eb8c2-aa02-72e1-9ab4-53e67fca5d63";
  function rolloutWith(dir: string, assistantMessages: string[], beingWritten = ""): string {
    const path = join(dir, `rollout-2026-10-19T09-57-33-${REPEAT_SESSION}.jsonl`);
    const lines = [
      { type: "session_meta", payload: { id: REPEAT_SESSION } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "1" }] } },
      ...assistantMessages.flatMap((text) => [
        { type: "event_msg", payload: { type: "agent_message", message: text, role: "assistant" } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
      ]),
    ].map((entry) => JSON.stringify(entry));
    writeFileSync(path, `${lines.join("\n")}\n${beingWritten}`, "utf-8");
    return path;
  }

  test("9c: the same words typed again after the agent spoke record a second HUMAN_TURN; a duplicate delivery records none", () => {
    const dir = scratchProject(true);
    try {
      const payload = {
        hook_event_name: "UserPromptSubmit",
        session_id: REPEAT_SESSION,
        turn_id: "same-running-turn",
        cwd: dir,
        transcript_path: rolloutWith(dir, ["Which deck? 1. Basics 2. Advanced"]),
        prompt: "1",
      };
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      // The agent's next message still being written does not count yet.
      rolloutWith(dir, ["Which deck? 1. Basics 2. Advanced"], '{"type":"response_item","payload":{"type":"message","role":"assistant"');
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(1);
      rolloutWith(dir, ["Which deck? 1. Basics 2. Advanced", "How often? 1. Daily 2. Weekly"]);
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(2);
      expect(runAdapter(dir, "record-human-turn", payload).code).toBe(0);
      expect(humanTurnCount(dir)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("9d: a Stop identical to an earlier one runs the stop check again, whether or not the agent has spoken", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "repeat-runs.ndjson");
      writeFileSync(
        join(dir, ".codex", "hooks", "aidlc-continue-workflow.ts"),
        standInHook(capture, "aidlc-continue-workflow.ts", { code: 0 }),
        "utf-8",
      );
      const stop = withCwd({ ...FIXTURES.stop, session_id: REPEAT_SESSION, transcript_path: rolloutWith(dir, ["1"]) }, dir);
      runAdapter(dir, "continue-workflow", stop);
      runAdapter(dir, "continue-workflow", stop);
      expect(recordedRuns(capture)).toHaveLength(2);
      rolloutWith(dir, ["1", "1"]);
      runAdapter(dir, "continue-workflow", stop);
      runAdapter(dir, "continue-workflow", stop);
      expect(recordedRuns(capture)).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // After a block, Codex sends the same Stop input again while the agent only
  // runs tools or says nothing. Each of those Stops reaches the core hook, so
  // its no-progress count climbs to the cap and the stuck loop lets go.
  test("9e: identical Stops after a block reach the no-progress cap and let go", () => {
    const dir = scratchProject(true);
    try {
      const guard = join(seededRecordDir(dir), ".aidlc-engine", "stop-hook", "block-count.json");
      const env = { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "4" };
      const first = withCwd(FIXTURES.stop, dir);
      const again = withCwd({ ...FIXTURES.stop, stop_hook_active: true }, dir);
      const outcomes: string[] = [];
      const counts: number[] = [];
      for (const stop of [first, again, again, again, again]) {
        const r = runAdapter(dir, "continue-workflow", stop, env);
        expect(r.code).toBe(0);
        outcomes.push(r.stdout.includes('"decision":"block"') ? "block" : "allow");
        counts.push((JSON.parse(readFileSync(guard, "utf-8")) as { count: number }).count);
      }
      expect(counts).toEqual([1, 2, 3, 4, 5]);
      expect(outcomes).toEqual(["block", "block", "block", "allow", "allow"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("10: session-start reconciles an unclosed prior session as inferred SESSION_ENDED (D-4)", () => {
    const dir = scratchProject(false);
    try {
      rmSync(intentsDirOf(dir, DEFAULT_SPACE), { recursive: true, force: true });
      const health = sessionsDir(dir);
      const priorPayload = withCwd(
        {
          ...FIXTURES.sessionStart,
          session_id: "prior-session-0000",
          source: "startup",
        },
        dir,
      );

      // Codex starts before a workflow exists. The adapter must retain both its
      // heartbeat and current-session marker so the first creation can bind it.
      expect(runAdapter(dir, "session-start", priorPayload).code).toBe(0);
      expect(
        JSON.parse(readFileSync(join(health, "codex-session.json"), "utf-8")).session_id,
      ).toBe("prior-session-0000");
      expect(readFileSync(join(health, ".current-session"), "utf-8").trim()).toBe(
        "prior-session-0000",
      );

      const firstCreate = runIntentCreate(dir, "first intent");
      expect(firstCreate.code).toBe(0);
      expect(
        runAdapter(
          dir,
          "rebuild-stage-graph",
          withCwd(
            {
              ...FIXTURES.postToolUse_bash,
              session_id: "prior-session-0000",
              tool_input: {
                command:
                  "bun .codex/tools/aidlc.ts engine intent create --scope poc",
              },
              tool_response: firstCreate.stdout,
            },
            dir,
          ),
        ).code,
      ).toBe(0);
      const prior = activeRecord(dir);
      // Another conversation creates the second intent.
      expect(runIntentCreate(dir, "second intent", "next-session-0001").code).toBe(0);
      const current = activeRecord(dir);
      expect(current).not.toBe(prior);

      const nextPayload = withCwd(
        {
          ...FIXTURES.sessionStart,
          session_id: "next-session-0001",
          source: "startup",
        },
        dir,
      );
      const r = runAdapter(dir, "session-start", nextPayload);
      expect(r.code).toBe(0);
      const priorAudit = readRecordAudit(dir, prior);
      const currentAudit = readRecordAudit(dir, current);
      expect(priorAudit).toContain("SESSION_ENDED");
      expect(priorAudit).toContain("inferred");
      expect(priorAudit).toContain("prior-session-0000");
      expect(currentAudit).not.toContain("SESSION_ENDED");
      expect(currentAudit).toContain("SESSION_STARTED");
      // The heartbeat now names the new session.
      const hb = JSON.parse(readFileSync(join(health, "codex-session.json"), "utf-8")) as {
        session_id: string;
      };
      expect(hb.session_id).toBe("next-session-0001");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("11: compact-source session-start re-injects the mission without a new session audit row", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "session-start",
        withCwd({ ...FIXTURES.sessionStart, source: "compact" }, dir),
      );
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(out.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(out.hookSpecificOutput?.additionalContext).toContain("AIDLC WORKFLOW ACTIVE");
      // source=compact emits NO session audit row (PreCompact owns it).
      const audit = readAudit(dir);
      expect(audit).not.toContain("SESSION_STARTED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("11a: two compact starts with a state change between them render FRESH context (replay-cache exemption)", () => {
    // Codex SessionStart input has no turn_id: two DISTINCT compactions in one
    // session are byte-identical stdin, which the ×2 replay cache would treat
    // as a duplicate and answer with the FIRST compaction's stale context.
    // Compact-source session-start bypasses the cache, so the second render
    // must reflect the state as it stands NOW.
    const dir = scratchProject(true);
    try {
      const payload = withCwd({ ...FIXTURES.sessionStart, source: "compact" }, dir);
      const r1 = runAdapter(dir, "session-start", payload);
      expect(r1.code).toBe(0);
      const ctx1 =
        (JSON.parse(r1.stdout) as { hookSpecificOutput?: { additionalContext?: string } })
          .hookSpecificOutput?.additionalContext ?? "";
      expect(ctx1).toContain("requirements-analysis");
      // The workflow moves on between compactions.
      const stateFile = seededStateFile(dir);
      writeFileSync(
        stateFile,
        readFileSync(stateFile, "utf-8").replaceAll("requirements-analysis", "code-generation"),
      );
      const r2 = runAdapter(dir, "session-start", payload);
      expect(r2.code).toBe(0);
      const ctx2 =
        (JSON.parse(r2.stdout) as { hookSpecificOutput?: { additionalContext?: string } })
          .hookSpecificOutput?.additionalContext ?? "";
      expect(ctx2).toContain("code-generation");
      expect(ctx2).not.toContain("requirements-analysis");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13: session-start FORWARDS session_id — core hook stamps the per-session→intent record (M3 rebind wiring)", () => {
    // The genuine M3 fix: Codex now forwards session_id alongside its real
    // `source`, so the core hook's P8 stamp/rebind path is reachable. Proof:
    // create an intent (so the live cursor resolves a uuid), fire startup with
    // the fixture session_id, and assert the per-session stamp file
    // aidlc/.aidlc-engine/sessions/<session_id> was WRITTEN with that uuid. Without
    // the forwarded session_id the core hook's `if (sessionId)` block is inert
    // and no stamp file appears.
    const dir = scratchProject(true);
    try {
      const created = createIntent(dir, "codex-rebind", "default");
      const sid = String(FIXTURES.sessionStart.session_id);
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart, dir));
      expect(r.code).toBe(0);
      const stampPath = join(dir, "aidlc", ".aidlc-engine", "sessions", sid);
      expect(existsSync(stampPath)).toBe(true);
      expect(readFileSync(stampPath, "utf-8").trim()).toBe(created.uuid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("14: session-start with source=resume OFFERS a rebind after a cursor drift (full P8 path on Codex)", () => {
    // The clean win: Codex carries a real `source`, so with session_id wired
    // the resume-rebind OFFER fires. Seed a drift — stamp the session to intent
    // A, then move the live cursor to intent B — then fire a resume-shaped
    // session-start and assert the wrapped additionalContext carries the offer.
    const dir = scratchProject(true);
    try {
      const sid = String(FIXTURES.sessionStart.session_id);
      const a = createIntent(dir, "intent-a", "default");
      // Stamp the session to A via a startup fire (the core hook stamps the
      // live cursor's uuid — currently A).
      runAdapter(dir, "session-start", withCwd({ ...FIXTURES.sessionStart, source: "startup" }, dir));
      const stampPath = join(dir, "aidlc", ".aidlc-engine", "sessions", sid);
      expect(readFileSync(stampPath, "utf-8").trim()).toBe(a.uuid);
      // Move the live cursor to B in another space (the drift the resume must
      // detect). Cross-space correction must remain two skill invocations;
      // joining `$aidlc` calls with shell syntax turns the second into args.
      // Another conversation creates B. Without its session id, createIntent
      // binds whichever session the test process's ancestry names, and once
      // the 1 s ancestry cache has expired (a slow host) that is this session,
      // which then follows B and is never offered the rebind.
      const b = createIntent(dir, "intent-b", "team-b", undefined, undefined, "codex-other-session");
      expect(readSessionBinding(dir, sid)?.intent).toBe(a.dirName);
      setActiveIntentCursor(dir, b.dirName, "team-b");
      setActiveSpaceCursor(dir, "team-b");
      const r = runAdapter(
        dir,
        "session-start",
        withCwd({ ...FIXTURES.sessionStart, source: "resume" }, dir),
      );
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { additionalContext?: string };
      };
      const ctx = out.hookSpecificOutput?.additionalContext ?? "";
      expect(ctx).toContain("INTENT REBIND OFFER");
      expect(ctx).toContain("intent-a");
      expect(ctx).toContain("first run `$aidlc space default`");
      expect(ctx).toContain(`$aidlc intent ${a.dirName}`);
      expect(ctx).not.toContain(`/aidlc intent ${a.dirName}`);
      expect(ctx).not.toContain("&&");
      expect(readFileSync(stampPath, "utf-8").trim()).toBe(a.uuid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("12: malformed stdin fails open (exit 0, no output) on every target", () => {
    const dir = scratchProject(true);
    try {
      for (const t of [
        "continue-workflow",
        "session-start",
        "audit-and-sensors",
        "sync-workflow-state",
        "log-subagent",
        "deliver-stage-rules",
      ]) {
        const r = runAdapter(dir, t, "{not json");
        expect(r.code).toBe(0);
        expect(r.stdout.trim()).toBe("");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- Stop-hook conversational carve-out on Codex (issue #365 cross-harness) ---
  //
  // Codex's stop adapter (case "continue-workflow", aidlc-codex-adapter.ts) pipes the
  // RAW stdin verbatim to the core hook, and Codex's stop payload carries a real
  // transcript_path (a date-sharded `rollout-*.jsonl`) + stop_hook_active. So the
  // core hook's conversational carve-out (tier 3, aidlc-continue-workflow.ts) fires
  // from the actual transcript, classifying the ending turn:
  //   - human's last prompt answered with NO loop-advancing engine call -> ALLOW.
  //   - a loop-advancing aidlc-orchestrate call after that prompt -> BLOCK.
  //   - a READ-ONLY query (next --status) is NOT engagement -> still ALLOW.
  // The core hook detects the Codex format by the rollout-*.jsonl path shape
  // (aidlc-continue-workflow.ts), so the transcript file the test writes MUST be named
  // rollout-*.jsonl and live in the scratch dir (the adapter reads a REAL file).
  // The seeded brownfield-feature state (Current Stage requirements-analysis [-],
  // not [?]/[R], no questions file) yields a pending run-stage and trips none of
  // the OTHER carve-outs, so the conversational classifier alone governs the
  // decision.

  /** Write a Codex rollout transcript (response_item shape) and return its path.
   *  `assistant` is either a plain message turn or a function_call turn - the two
   *  shapes the core hook's Codex reader classifies (aidlc-continue-workflow.ts). */
  function writeCodexTranscript(
    dir: string,
    humanPrompt: string,
    assistant:
      | { kind: "message"; text: string }
      | { kind: "call"; name: string; command: string }
      | { kind: "rows"; payloads: Array<Record<string, unknown>> },
  ): string {
    const lines: string[] = [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: humanPrompt }] },
      }),
    ];
    if (assistant.kind === "message") {
      lines.push(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: assistant.text }],
          },
        }),
      );
    } else if (assistant.kind === "rows") {
      for (const payload of assistant.payloads) {
        lines.push(JSON.stringify({ type: "response_item", payload }));
      }
    } else {
      lines.push(
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: assistant.name,
            arguments: JSON.stringify({ command: assistant.command }),
          },
        }),
      );
    }
    // The path MUST match the core hook's Codex-format detector
    // (/[/\\]rollout-[^/\\]*\.jsonl$/), so name it rollout-*.jsonl.
    const path = join(dir, "rollout-2026-06-26T00-00-00.jsonl");
    writeFileSync(path, `${lines.join("\n")}\n`, "utf-8");
    return path;
  }

  /** Build the Codex stop payload pointing at a real transcript file, in the
   *  same withCwd shape the other stop tests use (the adapter pipes it verbatim,
   *  so cwd selects the scratch project's state). */
  function codexStopWithTranscript(dir: string, transcriptPath: string): Record<string, unknown> {
    return withCwd({ ...FIXTURES.stop, transcript_path: transcriptPath }, dir);
  }

  test("13: CONVERSATIONAL ALLOW - Codex stop allows when the human's last prompt was answered with no engine call", () => {
    const dir = scratchProject(true);
    try {
      const transcript = writeCodexTranscript(dir, "what stage am I on?", {
        kind: "message",
        text: "You are on requirements-analysis.",
      });
      const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
      expect(r.code).toBe(0);
      // Conversational ending turn -> ALLOW (silent, no decision:block).
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("14: ENGAGED BLOCK - Codex stop blocks when a loop-advancing aidlc-orchestrate call followed the human prompt", () => {
    const dir = scratchProject(true);
    try {
      const transcript = writeCodexTranscript(dir, "ok, continue the workflow", {
        kind: "call",
        name: "Bash",
        command: "bun .codex/tools/aidlc-orchestrate.ts next",
      });
      const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as { decision?: string; reason?: string };
      // The conductor engaged the workflow then quit mid-loop -> still nudged.
      expect(out.decision).toBe("block");
      expect(out.reason ?? "").not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("15: READ-ONLY ALLOW - Codex stop allows when the only post-prompt call was a read-only status query (not engagement)", () => {
    const dir = scratchProject(true);
    try {
      const transcript = writeCodexTranscript(dir, "what stage am I on?", {
        kind: "call",
        name: "Bash",
        command: "bun .codex/tools/aidlc-orchestrate.ts next --status",
      });
      const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
      expect(r.code).toBe(0);
      // A read-only query does NOT engage the loop -> conversational ALLOW.
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Codex 0.160 records a shell call as function_call "exec_command" with the
  // command under `cmd` (copied from a live rollout). Older Codex recorded
  // local_shell_call with the command as an argv list, and "shell" with a
  // `command` list; both must still read as engine calls.
  const execCommand = (callId: string, cmd: string): Record<string, unknown> => ({
    type: "function_call",
    id: `fc_${callId}`,
    name: "exec_command",
    arguments: JSON.stringify({ cmd, max_output_tokens: 12000 }),
    call_id: callId,
    internal_chat_message_metadata_passthrough: { turn_id: "01a11036-03b0-7ba2-876b-d1999e5c1f53" },
  });
  const execOutput = (callId: string, output: string): Record<string, unknown> => ({
    type: "function_call_output",
    id: `fco_${callId}`,
    call_id: callId,
    output: `Chunk ID: 8964f2\nWall time: 1.1062 seconds\nProcess exited with code 0\nOriginal token count: 40\nOutput:\n${output}`,
  });

  test("15b: ENGAGED BLOCK - a Codex 0.160 exec_command call to the engine after the human prompt blocks the stop", () => {
    const dir = scratchProject(true);
    try {
      const transcript = writeCodexTranscript(dir, "Run AI-DLC's next step and tell me in one line what it asks for.", {
        kind: "rows",
        payloads: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will check AI-DLC's next step.\n" }] },
          execCommand("call_262608d5c75b5a868164fa3422add761", "bun .codex/tools/aidlc.ts engine orchestrate next"),
          execOutput("call_262608d5c75b5a868164fa3422add761", '{"kind":"run-stage","stage":"requirements-analysis"}'),
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "AI-DLC asks to analyse the requirements." }] },
        ],
      });
      const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout || "{}") as { decision?: string; reason?: string };
      expect(out.decision).toBe("block");
      expect(out.reason ?? "").not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("15c: READ-ONLY ALLOW - a Codex 0.160 exec_command status query is still not engagement", () => {
    const dir = scratchProject(true);
    try {
      const transcript = writeCodexTranscript(dir, "Quick check: ask AI-DLC where this run is and tell me in one line.", {
        kind: "rows",
        payloads: [
          execCommand("call_6adb0608467758fa994697f8a3d4778b", "bun .codex/tools/aidlc.ts engine orchestrate next --status"),
          execOutput("call_6adb0608467758fa994697f8a3d4778b", '{"kind":"print","message":"Run status"}'),
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "You are on requirements-analysis." }] },
        ],
      });
      const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("15d: ENGAGED BLOCK - older Codex local_shell_call and shell calls to the engine still block the stop", () => {
    const shapes: Array<Record<string, unknown>> = [
      {
        type: "local_shell_call",
        call_id: "call_local_1",
        status: "completed",
        action: { type: "exec", command: ["bash", "-lc", "bun .codex/tools/aidlc-orchestrate.ts next"] },
      },
      {
        type: "function_call",
        name: "shell",
        call_id: "call_shell_1",
        arguments: JSON.stringify({ command: ["bash", "-lc", "bun .codex/tools/aidlc-orchestrate.ts next"] }),
      },
    ];
    for (const shape of shapes) {
      const dir = scratchProject(true);
      try {
        const transcript = writeCodexTranscript(dir, "ok, continue the workflow", { kind: "rows", payloads: [shape] });
        const r = runAdapter(dir, "continue-workflow", codexStopWithTranscript(dir, transcript));
        expect(r.code, String(shape.type)).toBe(0);
        const out = JSON.parse(r.stdout || "{}") as { decision?: string };
        expect(out.decision, String(shape.type)).toBe("block");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // --- Adapter respawns children via the running bun, not a PATH lookup ---
  //
  // The Codex adapter dispatches every core lifecycle hook (runCore) by spawning
  // a child bun process. A bare-name "bun" argv[0] inherits the hook
  // environment's $PATH; on a minimal environment that PATH often lacks the bun
  // install dir, so the child spawn fails ENOENT and the whole hook layer dies.
  // The fix reuses the exact bun running the adapter (process.execPath).

  test("16: session-start dispatches even when the child PATH has no bun (respawn uses process.execPath)", () => {
    // The adapter is launched via the ABSOLUTE bun (process.execPath), so it
    // starts regardless of PATH; the contract under test is that its OWN child
    // respawn (runCore) also does not need bun on PATH. Under the old bare-"bun"
    // argv[0] this session-start would ENOENT in runCore and emit nothing.
    const dir = scratchProject(true);
    try {
      const strippedEnv = envWithoutCommandOnPath("bun");
      const strippedPath = strippedEnv.PATH ?? "";
      // Premise guard: bun must genuinely be unresolvable on the stripped PATH.
      expect(strippedPath.split(delimiter).some((d) => existsSync(join(d, "bun")))).toBe(false);
      expect(Bun.which("bun", { PATH: strippedPath })).toBeNull();
      const r = spawnSync(
        process.execPath,
        [join(dir, ".codex", "hooks", "aidlc-codex-adapter.ts"), "session-start"],
        {
          cwd: dir,
          input: JSON.stringify(withCwd(FIXTURES.sessionStart, dir)),
          encoding: "utf-8",
          env: {
            ...strippedEnv,
            CLAUDE_PROJECT_DIR: undefined,
          } as NodeJS.ProcessEnv,
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        },
      );
      expect(r.status ?? -1).toBe(0);
      const out = JSON.parse(r.stdout ?? "{}") as {
        hookSpecificOutput?: { additionalContext?: string };
      };
      // The core hook ran (its output made it back through the child respawn).
      expect(out.hookSpecificOutput?.additionalContext ?? "").toContain("AIDLC WORKFLOW ACTIVE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("17: shipped codex adapter source respawns via process.execPath, never a bare 'bun' argv[0]", () => {
    // Source pin (matches this suite's grep-pin style). A stale regeneration or a
    // hand-edit reintroducing the bare-name respawn reds here.
    const src = readFileSync(
      join(REPO_ROOT, "dist", "codex", ".codex", "hooks", "aidlc-codex-adapter.ts"),
      "utf-8",
    );
    expect(/spawnSync\(\s*\[\s*"bun"/.test(src)).toBe(false);
    expect(src).toContain("process.execPath");
  });
});

// In-process unit tests of the codex adapter's exported selection parser.
// These call hasExplicitHumanSelection directly (no subprocess) to pin the
// Devin ask_user_question answer shape recognition alongside the existing
// Claude Code shape. The function is imported from the SOURCE tree
// (harness/codex/hooks/aidlc-codex-adapter.ts) — the Devin-shape fix lands
// there first; dist/ is regenerated by package.ts. explicitHumanSelectionText
// is NOT exported, so only the boolean gate is tested in-process here; the
// text-extraction path is covered indirectly by the record-human-turn
// subprocess tests above.
describe("t149 codex adapter — hasExplicitHumanSelection recognizes Devin's ask_user_question shape", () => {
  // Shared tool_input: a single question keyed by id "approve" with text
  // "approve?" and offered labels "yes"/"no". The Devin shape keys its answers
  // by question TEXT; the Claude Code shape keys by question id.
  const toolInput = {
    questions: [
      {
        id: "approve",
        question: "approve?",
        header: "gate",
        options: [{ label: "yes" }, { label: "no" }],
      },
    ],
  };

  test("recognizes Devin native shape (predefined option)", () => {
    const toolResponse = {
      success: true,
      output: JSON.stringify({
        answers: { "approve?": [{ selected: ["yes"], custom_text: "" }] },
      }),
      error: null,
    };
    expect(hasExplicitHumanSelection(toolResponse, toolInput)).toBe(true);
  });

  test("recognizes Devin Other free-text shape", () => {
    const toolResponse = {
      success: true,
      output: JSON.stringify({
        answers: {
          "approve?": [{ selected: ["Other"], custom_text: "yes, but add a test" }],
        },
      }),
      error: null,
    };
    expect(hasExplicitHumanSelection(toolResponse, toolInput)).toBe(true);
  });

  test("still recognizes Claude Code shape (no regression)", () => {
    const toolResponse = {
      success: true,
      output: JSON.stringify({
        answers: { approve: { answers: ["yes"] } },
      }),
      error: null,
    };
    expect(hasExplicitHumanSelection(toolResponse, toolInput)).toBe(true);
  });

  test("rejects an empty Devin selection", () => {
    const toolResponse = {
      success: true,
      output: JSON.stringify({
        answers: { "approve?": [{ selected: [], custom_text: "" }] },
      }),
      error: null,
    };
    expect(hasExplicitHumanSelection(toolResponse, toolInput)).toBe(false);
  });

  test("keeps 'cancelled' as the person's word", () => {
    // isNonAnswer matches only a reply with no words in it (upstream #2336):
    // "cancelled" is a word a person typed, so it counts as an explicit
    // selection. Real Devin cancellations arrive as success:false or
    // skipped:true, handled by isAskUserQuestionCancellation / the skipped
    // check — not by judging this word.
    const toolResponse = {
      success: true,
      output: JSON.stringify({
        answers: { "approve?": [{ selected: ["cancelled"], custom_text: "" }] },
      }),
      error: null,
    };
    expect(hasExplicitHumanSelection(toolResponse, toolInput)).toBe(true);
  });
});

// --- guard-tool-call: the five PreToolUse checks in one process (#2066) ------
//
// Codex ran five PreToolUse handlers per shell call, and four of them spawned a
// child engine for the core hook: nine engine loads for one `ls`. hooks.json now
// wires one matcher-free group, and the adapter runs the members in its own
// process. These cases drive the group through the real adapter subprocess and,
// where process identity matters, swap a core hook for a stand-in that records
// the pid it ran in.
function standInHook(
  capture: string,
  hook: string,
  answer: { code: number; stderr?: string; throws?: boolean },
): string {
  return [
    'import { appendFileSync } from "node:fs";',
    "export async function run(_input: string): Promise<number> {",
    `  appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ pid: process.pid, hook: ${JSON.stringify(hook)} }) + "\\n");`,
    answer.throws ? '  throw new Error("STANDIN-THREW");' : "",
    answer.stderr ? `  process.stderr.write(${JSON.stringify(answer.stderr)});` : "",
    `  return ${answer.code};`,
    "}",
    "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
  ].join("\n");
}

function recordedRuns(capture: string): Array<{ pid: number; hook: string }> {
  if (!existsSync(capture)) return [];
  return readFileSync(capture, "utf-8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number; hook: string });
}

const GUARD_HOOKS = [
  "aidlc-state-transition-guard.ts",
  "aidlc-reviewer-scope.ts",
  "aidlc-review-freeze.ts",
  "aidlc-plan-approval-guard.ts",
] as const;

function shellCall(dir: string, command: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    cwd: dir,
    session_id: "codex-command-session",
    tool_name: "Bash",
    tool_input: { command },
    ...extra,
  };
}

describe("t149 Codex guard-tool-call runs the four PreToolUse checks in one process", () => {
  test("1: an ordinary shell command passes with nothing printed, its words as the agent wrote them", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "guard-tool-call", shellCall(dir, "ls"));
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2: a tool call that invokes a hook is refused with the state-transition guard's own words", () => {
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "guard-tool-call", shellCall(dir, "bun .codex/tools/aidlc.ts engine hook record-human-turn"));
      expect(codexRefusal(r)).toContain("AIDLC runtime records and hooks belong to the harness");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3: dispatching the developer before plan approval is refused with the plan-approval guard's words", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(dir, "guard-tool-call", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        agent_type: "aidlc-quality-agent",
        tool_name: "spawn_agent",
        tool_input: { agent_type: "aidlc-developer-agent", message: "AIDLC-UNIT: todo-core\nImplement todo-core" },
      });
      expect(codexRefusal(r)).toContain("Code generation cannot start");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4: the four core checks run inside the adapter's own process, in order", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "guard-runs.ndjson");
      for (const hook of GUARD_HOOKS) {
        writeFileSync(join(dir, ".codex", "hooks", hook), standInHook(capture, hook, { code: 0 }), "utf-8");
      }
      const r = runAdapter(dir, "guard-tool-call", shellCall(dir, "echo hi"));
      expect(r.code, r.stderr).toBe(0);
      const runs = recordedRuns(capture);
      expect(runs.map((run) => run.hook)).toEqual([...GUARD_HOOKS]);
      expect(r.pid).toBeGreaterThan(0);
      expect(runs.map((run) => run.pid)).toEqual(GUARD_HOOKS.map(() => r.pid));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5: a check that throws fails alone; the others still run and a refusal still reaches the agent", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "guard-runs.ndjson");
      const answers: Record<string, { code: number; stderr?: string; throws?: boolean }> = {
        "aidlc-state-transition-guard.ts": { code: 0 },
        "aidlc-reviewer-scope.ts": { code: 0, throws: true },
        "aidlc-review-freeze.ts": { code: 2, stderr: "STANDIN-FREEZE-REFUSAL: the reviewed file is frozen.\n" },
        "aidlc-plan-approval-guard.ts": { code: 0 },
      };
      for (const hook of GUARD_HOOKS) {
        writeFileSync(join(dir, ".codex", "hooks", hook), standInHook(capture, hook, answers[hook]), "utf-8");
      }
      const r = runAdapter(dir, "guard-tool-call", shellCall(dir, "echo hi"));
      expect(codexRefusal(r)).toContain("STANDIN-FREEZE-REFUSAL");
      // The one that threw does not hide the refusal, and the members after it ran.
      expect(recordedRuns(capture).map((run) => run.hook)).toEqual([...GUARD_HOOKS]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6: the duplicate delivery replays the refusal without running the checks again", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "guard-runs.ndjson");
      for (const hook of GUARD_HOOKS) {
        writeFileSync(
          join(dir, ".codex", "hooks", hook),
          standInHook(capture, hook, hook === "aidlc-review-freeze.ts" ? { code: 2, stderr: "STANDIN-FREEZE-REFUSAL\n" } : { code: 0 }),
          "utf-8",
        );
      }
      const payload = shellCall(dir, "echo twice", { tool_use_id: "call-twice" });
      const first = runAdapter(dir, "guard-tool-call", payload);
      const second = runAdapter(dir, "guard-tool-call", payload);
      expect(codexRefusal(first)).toContain("STANDIN-FREEZE-REFUSAL");
      expect(second).toEqual({ ...first, pid: second.pid });
      expect(recordedRuns(capture)).toHaveLength(GUARD_HOOKS.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("7: rebuild-stage-graph runs its core hook inside the adapter's process", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "rebuild-runs.ndjson");
      writeFileSync(
        join(dir, ".codex", "hooks", "aidlc-rebuild-stage-graph.ts"),
        standInHook(capture, "aidlc-rebuild-stage-graph.ts", { code: 0 }),
        "utf-8",
      );
      const r = runAdapter(dir, "rebuild-stage-graph", withCwd(FIXTURES.postToolUse_bash, dir));
      expect(r.code, r.stderr).toBe(0);
      const runs = recordedRuns(capture);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.pid).toBe(r.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Since Codex CLI 0.166.0 a shell call's hook payload carries the call's own
// working folder as cwd (a repository beside the project, a repo inside a
// workspace), while Codex still starts the hook in the session's folder. The
// project is that start folder: the call is judged against the person's work,
// and nothing of AI-DLC's is written into the other folder.
describe("t149 Codex: a shell call run in another folder is judged in the project", () => {
  const ROOT_SESSION = "01a12051-e539-79b1-b035-e277202dc7e9";
  const HELPER_THREAD = "01a12051-f83f-7e91-8a6c-9025a2eb68e2";
  const besideFolder = (): string => realpathSync(mkdtempSync(join(tmpdir(), "t149-beside-")));

  test("1: a write into the project's code from a folder beside it waits for the plan as from the project, and leaves nothing beside it", () => {
    const dir = scratchProject(true);
    const beside = besideFolder();
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const write = `printf blocked > ../${basename(dir)}/src/blocked.ts`;
      const fromBeside = runAdapter(dir, "guard-tool-call", shellCall(beside, write));
      const fromProject = runAdapter(dir, "guard-tool-call", shellCall(dir, write));
      expect(codexRefusal(fromProject)).toContain("Code generation cannot");
      expect(codexRefusal(fromBeside)).toBe(codexRefusal(fromProject));
      expect(existsSync(join(beside, "aidlc"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(beside, { recursive: true, force: true });
    }
  });

  test("1b: with plan approval off for the work, the write from beside gets the project's own words, which never ask the person", () => {
    const dir = scratchProject(true);
    const beside = besideFolder();
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const state = readFileSync(seededStateFile(dir), "utf-8")
        .replace(/(- \*\*Scope\*\*:[^\n]*\n)/, "$1- **Plan Approval**: off (set by you)\n");
      writeFileSync(seededStateFile(dir), state, "utf-8");
      writeActiveDirectiveMarker(dir, {
        kind: "run-stage",
        stage: "code-generation",
        unit: "todo-core",
        state_sha256: stateDigest(state),
      });
      const write = `printf blocked > ../${basename(dir)}/src/blocked.ts`;
      const fromBeside = runAdapter(dir, "guard-tool-call", shellCall(beside, write));
      const fromProject = runAdapter(dir, "guard-tool-call", shellCall(dir, write));
      expect(codexRefusal(fromProject)).toContain("plan approval is off for this work, so it starts the build without asking anyone");
      expect(codexRefusal(fromBeside)).toBe(codexRefusal(fromProject));
      expect(codexRefusal(fromBeside)).not.toContain("asks the person");
      expect(existsSync(join(beside, "aidlc"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(beside, { recursive: true, force: true });
    }
  });

  test("2: a helper's shell call in a folder beside the project notes the helper in the project", () => {
    const dir = scratchProject(true);
    const beside = besideFolder();
    try {
      const r = runAdapter(
        dir,
        "guard-tool-call",
        shellCall(beside, "git status --short", { session_id: ROOT_SESSION, agent_id: HELPER_THREAD }),
      );
      expect(r.code, r.stderr).toBe(0);
      expect(helperSessionRoot(dir, HELPER_THREAD)).toBe(ROOT_SESSION);
      expect(existsSync(join(beside, "aidlc"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(beside, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")(
    "3: on Windows a payload that writes the project's drive letter in the other case names the same project",
    () => {
      const dir = scratchProject(true);
      try {
        seedUnapprovedCodeGeneration(dir, "todo-core");
        const drive = dir.slice(0, 1);
        const spelled = `${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}${dir.slice(1)}`;
        const patch = runAdapter(dir, "guard-tool-call", {
          hook_event_name: "PreToolUse",
          cwd: spelled,
          session_id: "codex-command-session",
          tool_name: "apply_patch",
          tool_input: { command: "*** Begin Patch\n*** Add File: src/blocked.ts\n+blocked\n*** End Patch\n" },
        });
        const shell = runAdapter(dir, "guard-tool-call", shellCall(spelled, "git diff --output=src/blocked.diff"));
        expect(codexRefusal(patch)).toContain("Code generation cannot");
        expect(codexRefusal(shell)).toContain("Code generation cannot");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

// On Windows Codex runs a call whose PreToolUse hook exits 2 (measured on Codex
// CLI 0.167.1), and holds one answered with exit 0 and a permissionDecision
// deny, showing the model the same reason. So on Windows (win32) the adapter's
// two PreToolUse answers say a refusal that way, in the same words; on Linux and
// macOS they stay exit 2 with the reason on stderr.
describe("t149 Codex on Windows: a refusal is the deny JSON Codex holds, in the same words", () => {
  const windows = process.platform === "win32";
  const words = (reason: string) =>
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })}\n`;

  test("1: refusalAnswer turns exit 2 into the deny JSON on win32 only, stdout replaced", async () => {
    const { refusalAnswer } = await import(join(CODEX_TREE, "hooks", "aidlc-codex-adapter.ts"));
    const refused = { stdout: "", code: 2, stderr: "Refused: line one.\nline two.\n" };
    expect(refusalAnswer(refused, "win32")).toEqual({ stdout: words("Refused: line one.\nline two."), code: 0, stderr: "" });
    expect(refusalAnswer({ ...refused, stdout: "{\"x\":1}\n" }, "win32").stdout).toBe(words("Refused: line one.\nline two."));
    for (const platform of ["linux", "darwin"]) expect(refusalAnswer(refused, platform)).toEqual(refused);
    const allowed = { stdout: "{\"hookSpecificOutput\":{}}\n", code: 0, stderr: "" };
    expect(refusalAnswer(allowed, "win32")).toEqual(allowed);
  });

  test("2: the guard's refusal on this platform: the deny JSON on Windows, exit 2 elsewhere, and the replay the same", () => {
    const dir = scratchProject(false);
    try {
      const payload = shellCall(dir, "bun .codex/tools/aidlc.ts engine hook record-human-turn", { tool_use_id: "call-held" });
      const first = runAdapter(dir, "guard-tool-call", payload);
      const reason = codexRefusal(first) ?? "";
      expect(reason).toContain("AIDLC runtime records and hooks belong to the harness");
      if (windows) {
        expect({ code: first.code, stderr: first.stderr, stdout: first.stdout })
          .toEqual({ code: 0, stderr: "", stdout: words(reason.replace(/\r?\n$/, "")) });
      } else {
        expect({ code: first.code, stderr: first.stderr, stdout: first.stdout }).toEqual({ code: 2, stderr: reason, stdout: "" });
      }
      const second = runAdapter(dir, "guard-tool-call", payload);
      expect(second).toEqual({ ...first, pid: second.pid });
      // The registered command answers the same, stdout exactly the JSON.
      const registered = spawnSync(
        "bun",
        [join(dir, ".codex", "tools", "aidlc.ts"), "engine", "adapter", "codex", "guard-tool-call"],
        {
          cwd: dir,
          input: JSON.stringify(shellCall(dir, "bun .codex/tools/aidlc.ts engine hook record-human-turn", { tool_use_id: "call-registered" })),
          encoding: "utf-8",
          env: { ...process.env, CLAUDE_PROJECT_DIR: undefined, CODEX_THREAD_ID: undefined } as NodeJS.ProcessEnv,
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        },
      );
      expect({ code: registered.status, stdout: registered.stdout, stderr: registered.stderr })
        .toEqual(windows ? { code: 0, stdout: first.stdout, stderr: "" } : { code: 2, stdout: "", stderr: reason });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3: deliver-stage-rules refuses the same way on Windows", () => {
    const dir = scratchProject(true);
    try {
      const capture = join(dir, "deliver-runs.ndjson");
      writeFileSync(
        join(dir, ".codex", "hooks", "aidlc-deliver-stage-rules.ts"),
        standInHook(capture, "aidlc-deliver-stage-rules.ts", { code: 2, stderr: "STANDIN-RULES-REFUSAL: the subagent was not started.\n" }),
        "utf-8",
      );
      const r = runAdapter(dir, "deliver-stage-rules", {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "spawn_agent",
        tool_input: { agent_type: "aidlc-product-agent", message: "Run the stage." },
      });
      expect(codexRefusal(r)).toBe("STANDIN-RULES-REFUSAL: the subagent was not started.\n");
      expect({ code: r.code, stderr: r.stderr }).toEqual(
        windows ? { code: 0, stderr: "" } : { code: 2, stderr: "STANDIN-RULES-REFUSAL: the subagent was not started.\n" },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
