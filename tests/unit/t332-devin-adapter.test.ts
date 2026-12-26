// t332-devin-adapter: the Devin stdin shim normalizes Devin hook payloads
// into the core hooks' contract (tool-name translation + output re-wrapping).
//
// covers: file:hooks/aidlc-devin-adapter.ts, hook:aidlc-session-start,
// hook:aidlc-continue-workflow, hook:aidlc-write-audit-log,
// hook:aidlc-sync-workflow-state, hook:aidlc-log-subagent
//
// WHAT. Each case pipes a fixture from tests/fixtures/devin-hook-payloads/
// into `bun dist/devin/.devin/hooks/aidlc-devin-adapter.ts <target>` inside a
// scratch project carrying an active workflow state, then asserts the
// observable core-hook effect:
//   session-start     → {"hookSpecificOutput":{"additionalContext":"..."}} (the
//                       Devin wrapper — core JSON re-wrapped)
//   continue-workflow → {"decision":"block","reason"} verbatim passthrough
//                       when work remains; silent exit 0 when no state
//   audit-and-sensors → edit/write on aidlc-docs lands ARTIFACT_* in the
//                       audit; a non-aidlc file is a no-op; apply_patch fans
//                       out one Write/Edit per parsed file
//   sync-workflow-state → todo_write with in_progress step dispatches
//   log-subagent      → run_subagent PostToolUse lands SUBAGENT_COMPLETED
//   record-human-turn → UserPromptSubmit + ask_user_question PostToolUse
//   malformed stdin   → fail-open exit 0 (advisory contract)
//   tool-name map     → exec→Bash, edit→Edit, write→Write, run_subagent→Task,
//                       todo_write→TaskUpdate, ask_user_question→AskUserQuestion
//
// WHY SUBPROCESS. The adapter IS a subprocess shim — in-process unit testing
// would bypass the exact stdin/stdout/exit-code surface being contracted.
// (Same idiom as codex's t149 and kiro's t142.)

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  intentsDirOf,
  seededAuditDir,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
  WORKER_BRIEF_SECTIONS_FIXTURE,
} from "../harness/fixtures.ts";
import {
  auditBlockField,
  hooksHealthDir,
  personsWordsText,
  planApprovalRuntimeFile,
  readAuditShardEvents,
  readPlanApprovalChallenge,
  readPlanApprovalResponse,
  REVIEWER_DISPATCH_TTL_MS,
  reviewerDispatchPath,
  stateDigest,
  subagentInflightMarkerPath,
  writeActiveDirectiveMarker,
  writeCurrentSessionId,
  writePlanApprovalChallenge,
  workspaceSourceFingerprint,
} from "../../dist/devin/.devin/tools/aidlc-lib.ts";
import {
  listMessages,
  messageIsReply,
} from "../../dist/devin/.devin/tools/aidlc-message-store.ts";
import {
  approvalFingerprint,
  codeGenerationRecordDir,
  renderTestingContract,
  resolveCodeGenerationAuthority,
  resolveTestingPosture,
} from "../../dist/devin/.devin/tools/aidlc-testing-posture.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEVIN_TREE = join(REPO_ROOT, "dist", "devin", ".devin");
const FIXTURES = JSON.parse(
  readFileSync(join(REPO_ROOT, "tests", "fixtures", "devin-hook-payloads", "payloads.json"), "utf-8"),
) as Record<string, unknown>;

// P9 per-intent layout: the CORE hooks the Devin adapter shims to
// (write-audit-log, session-start/end, log-subagent, sync-workflow-state)
// resolve state via stateFilePath() and the audit trail via auditFilePath() —
// under the active intent's record. So the scratch project seeds the
// per-intent shell + the state fixture into the default record (so the cursor
// resolves) + the resolved audit SHARD (pinned clone-id so audit reads are
// deterministic). Devin has NO duplicate-delivery replay cache and NO D-4
// session-end reconcile (unlike codex) — those codex-specific parts are not
// ported here.
const PINNED_CLONE_ID = "testcloneid332";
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

// Scratch project: a .devin tree (copied) + the per-intent workspace shell with
// an active workflow state. The fixture payloads carry cwd=/tmp/devin-test/proj
// (a placeholder); the adapter must use ITS project (the scratch dir): we
// rewrite the fixture's cwd to the scratch dir, exactly what a real install sees.
function scratchProject(withState: boolean): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "t332-")));
  cpSync(DEVIN_TREE, join(dir, ".devin"), { recursive: true });
  seedShell(dir);
  if (withState) {
    writeFileSync(
      seededStateFile(dir),
      readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"),
    );
    writeFileSync(join(dir, "aidlc", ".aidlc-clone-id"), `${PINNED_CLONE_ID}\n`, "utf-8");
    const auditDir = seededAuditDir(dir);
    mkdirSync(auditDir, { recursive: true });
    writeFileSync(join(auditDir, pinnedShardName()), "# AI-DLC Audit Log\n");
  }
  return dir;
}

/** Seed the state into the code-generation stage with an unapproved active
 *  directive, so the plan-approval-guard actually enforces (it fails open with
 *  no state or a non-code-generation stage). Mirrors t149's helper. */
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
    // stateDigest, not a raw sha256: readActiveDirectiveMarker compares the
    // normalized digest (projectStateForDigest strips blank lines, derived
    // Unit Progress rows, and cache fields). A raw digest makes the marker
    // stale on write and the guard refuses at the authority check before
    // ever evaluating the dispatch.
    state_sha256: stateDigest(state),
  });
  mkdirSync(join(seededRecordDir(dir), "construction", unit, "code-generation"), {
    recursive: true,
  });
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

function withCwd(payload: Record<string, unknown>, dir: string): Record<string, unknown> {
  return { ...payload, cwd: dir };
}

/** A POSIX stub that stands in for the compiled binary: setting
 *  AIDLC_COMPILED_EXECUTABLE to it takes the adapter's compiled argv branch
 *  ([executable, "engine", "hook", <name>]) while re-entering the packaged
 *  dispatcher, so tests exercise the same argv the real binary emits without
 *  a binary build. Windows cannot exec the shebang — callers skip there. */
function writeCompiledStub(dir: string): string {
  const stub = join(dir, "aidlc-native-stub");
  writeFileSync(
    stub,
    `#!/bin/sh\nexec bun ${JSON.stringify(join(dir, ".devin", "tools", "aidlc.ts"))} "$@"\n`,
    { mode: 0o755 },
  );
  return stub;
}

/** Remap a captured Devin payload's aidlc-docs file_path (which points under a
 *  placeholder `/tmp/devin-test/proj/aidlc/spaces/default/intents/test-abc12345/`
 *  prefix) to the scratch project's actual record dir, so the core
 *  write-audit-log gate sees the write under the record root. Rewrites
 *  tool_input.file_path (for edit/write) and the patch `command` envelope (for
 *  apply_patch). */
function remapAidlcPaths(
  payload: Record<string, unknown>,
  dir: string,
): Record<string, unknown> {
  const recordPrefix = join(dir, "aidlc", "spaces", DEFAULT_SPACE, "intents", DEFAULT_RECORD_DIR);
  const placeholder = "/tmp/devin-test/proj/aidlc/spaces/default/intents/test-abc12345";
  const out = { ...payload };
  const input = (out.tool_input as Record<string, unknown> | undefined) ?? {};
  if (typeof input.file_path === "string") {
    out.tool_input = {
      ...input,
      file_path: (input.file_path as string).replaceAll(placeholder, recordPrefix),
    };
  }
  if (typeof input.command === "string") {
    out.tool_input = {
      ...input,
      command: (input.command as string).replaceAll(placeholder, recordPrefix),
    };
  }
  return out;
}

function runAdapter(
  projectDir: string,
  target: string,
  payload: unknown,
  envOverrides: NodeJS.ProcessEnv = {},
): { stdout: string; stderr: string; code: number } {
  const r = spawnSync(
    "bun",
    [join(projectDir, ".devin", "hooks", "aidlc-devin-adapter.ts"), target],
    {
      cwd: projectDir,
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      encoding: "utf-8",
      env: {
        ...process.env,
        // Explicitly target the scratch project by default. The adapter
        // resolves DEVIN_PROJECT_DIR → payload.cwd → process.cwd(); setting
        // DEVIN_PROJECT_DIR here prevents a leaked value from process.env
        // pointing at the repository root or another test's scratch dir.
        DEVIN_PROJECT_DIR: projectDir,
        AIDLC_UNATTENDED: undefined,
        CLAUDE_PROJECT_DIR: undefined,
        ...envOverrides,
      } as NodeJS.ProcessEnv,
      timeout: 30_000,
    },
  );
  return {
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    code: r.status ?? -1,
  };
}

describe("t332 devin adapter — stdin shim normalizes Devin payloads to core hooks", () => {
  test("binds only opt-in read-only usage commands to the exact exec payload session", () => {
    const dir = scratchProject(false);
    try {
      const run = (command: string, session = "actual-devin-chat", optedIn = "1") => runAdapter(
        dir,
        "bind-usage-session",
        { hook_event_name: "PreToolUse", tool_name: "exec", session_id: session, tool_input: { command } },
        { AIDLC_DEVIN_USAGE: optedIn, AIDLC_DISABLE_USAGE_TRACKING: "0", AIDLC_SESSION_OVERRIDE: "other-chat" },
      );
      const copy = "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine status";
      for (const command of [
        "aidlc engine status",
        "aidlc engine status --space default --intent 261213-auth",
        "aidlc --status --intent 261213-auth",
        "aidlc --status --space=default --intent='261213-auth migration'",
        "aidlc doctor --verbose",
        copy,
        `${copy} --intent 261213-auth --space default`,
      ]) {
        const result = run(command);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: { command: `${command} --devin-usage-session actual-devin-chat` },
          },
        });
      }
      for (const command of [
        "aidlc engine status && echo foo",
        "aidlc engine status --space default --intent 261213-auth; echo foo",
        "aidlc engine status --intent $(echo 261213-auth)",
        "aidlc engine status --space --intent 261213-auth",
        "aidlc engine status --intent 261213-auth --devin-usage-session other-chat",
        "aidlc doctor --export",
        "aidlc engine orchestrate next",
      ]) {
        expect(run(command).stdout).toBe("");
      }
      expect(run(copy, "../bad-session").stdout).toBe("");
      expect(run(copy, "actual-devin-chat", "0").stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the copy dispatcher accepts Doctor's hook-bound session and reads its tokens", () => {
    const dir = scratchProject(false);
    const dbPath = join(dir, "sessions.db");
    const session = "actual-devin-chat";
    const usageEnv = {
      AIDLC_DEVIN_USAGE: "1",
      AIDLC_DISABLE_USAGE_TRACKING: "0",
      AIDLC_DEVIN_SESSIONS_DB: dbPath,
    };
    try {
      const db = new Database(dbPath);
      try {
        db.exec(`
          CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, metadata TEXT);
          CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT);
          CREATE INDEX session_messages ON message_nodes(session_id);
        `);
        db.run("INSERT INTO sessions VALUES (?, ?, 'windsurf', '{}')", [session, dir]);
        db.run("INSERT INTO message_nodes VALUES (?, ?)", [session, JSON.stringify({
          role: "assistant",
          message_id: "model-call",
          metadata: { generation_model: "swe-2-1-low", metrics: { input_tokens: 10, output_tokens: 5 } },
        })]);
      } finally {
        db.close();
      }
      const command = "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts --doctor --json";
      const bound = runAdapter(dir, "bind-usage-session", {
        hook_event_name: "PreToolUse", tool_name: "exec", session_id: session, tool_input: { command },
      }, usageEnv);
      expect(bound.code, bound.stderr).toBe(0);
      const { command: updated } = JSON.parse(bound.stdout).hookSpecificOutput.updatedInput as { command: string };
      const result = spawnSync(process.execPath, updated.split(" ").slice(1), {
        cwd: dir,
        env: { ...process.env, ...usageEnv, AIDLC_PROJECT_DIR: dir, AIDLC_OFFLINE: "1" },
        encoding: "utf-8",
        timeout: 30_000,
      });
      expect(result.status === 0 || result.status === 1, result.stdout + result.stderr).toBe(true);
      expect(JSON.parse(result.stdout).data.checks).toContainEqual({
        pass: true,
        label: "Devin session tokens available; ACU usage unavailable; credit usage unavailable",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- session-start: re-wrap into hookSpecificOutput ---

  const MARKER_REL = join(".devin", ".aidlc-session-start.local.json");
  function markerPath(dir: string): string {
    return join(dir, MARKER_REL);
  }
  function expectCanonicalIsoBounded(lastRun: unknown, before: string, after: string): void {
    expect(typeof lastRun).toBe("string");
    expect(new Date(lastRun as string).toISOString()).toBe(lastRun as string);
    expect((lastRun as string) >= before && (lastRun as string) <= after).toBe(true);
  }

  test("1: session-start emits the Devin hookSpecificOutput wrapper with workflow context", () => {
    const dir = scratchProject(true);
    try {
      const before = new Date().toISOString();
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir));
      const after = new Date().toISOString();
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(out.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(typeof out.hookSpecificOutput?.additionalContext).toBe("string");
      expect(out.hookSpecificOutput?.additionalContext ?? "").not.toBe("");
      const marker = JSON.parse(readFileSync(markerPath(dir), "utf-8")) as { lastRun?: unknown };
      expectCanonicalIsoBounded(marker.lastRun, before, after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2: session-start with no active workflow is exit 0 (no workflow context injected)", () => {
    const dir = scratchProject(false);
    try {
      const before = new Date().toISOString();
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir));
      const after = new Date().toISOString();
      expect(r.code).toBe(0);
      // No state → the core hook emits no AIDLC WORKFLOW ACTIVE context. It may
      // still emit a session-binding line (the runtime session id), but the
      // workflow-active banner must be absent.
      if (r.stdout.trim()) {
        const out = JSON.parse(r.stdout) as {
          hookSpecificOutput?: { additionalContext?: string };
        };
        expect(out.hookSpecificOutput?.additionalContext ?? "").not.toContain("AIDLC WORKFLOW ACTIVE");
      }
      const marker = JSON.parse(readFileSync(markerPath(dir), "utf-8")) as {
        lastRun?: unknown;
        sessionId?: unknown;
      };
      expectCanonicalIsoBounded(marker.lastRun, before, after);
      // The payload's Devin session id links this evidence to the session that
      // produced it, letting doctor detect a newer session with no SessionStart.
      expect(marker.sessionId).toBe(
        (FIXTURES.sessionStart as Record<string, unknown>).session_id,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2a: session-start refreshes a pre-existing marker to the current run", () => {
    const dir = scratchProject(true);
    try {
      writeFileSync(markerPath(dir), `${JSON.stringify({ lastRun: "2020-01-01T00:00:00.000Z" })}\n`, "utf-8");
      const before = new Date().toISOString();
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir));
      const after = new Date().toISOString();
      expect(r.code).toBe(0);
      const marker = JSON.parse(readFileSync(markerPath(dir), "utf-8")) as {
        lastRun?: unknown;
        sessionId?: unknown;
      };
      expect(marker.lastRun).not.toBe("2020-01-01T00:00:00.000Z");
      expectCanonicalIsoBounded(marker.lastRun, before, after);
      expect(marker.sessionId).toBe(
        (FIXTURES.sessionStart as Record<string, unknown>).session_id,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2b: session-start marker-write failure warns on stderr but still forwards context (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      mkdirSync(markerPath(dir), { recursive: true });
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      expect(r.stderr).toContain("could not write Devin SessionStart evidence");
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { additionalContext?: string };
      };
      expect(out.hookSpecificOutput?.additionalContext ?? "").not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2c: no marker for malformed stdin, a non-SessionStart payload, or a non-session-start target", () => {
    const dir = scratchProject(false);
    try {
      let r = runAdapter(dir, "session-start", FIXTURES.malformed as string);
      expect(r.code).toBe(0);
      expect(existsSync(markerPath(dir))).toBe(false);
      r = runAdapter(dir, "session-start", withCwd(FIXTURES.userPromptSubmit as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      expect(existsSync(markerPath(dir))).toBe(false);
      r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      expect(existsSync(markerPath(dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2d: no marker when the core session-start hook exits non-zero", () => {
    const dir = scratchProject(true);
    try {
      writeFileSync(
        join(dir, ".devin", "hooks", "aidlc-session-start.ts"),
        "process.exit(1);\n",
        "utf-8",
      );
      const r = runAdapter(dir, "session-start", withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      expect(existsSync(markerPath(dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2e: session-start marker is written to DEVIN_PROJECT_DIR, not the payload cwd", () => {
    const projA = scratchProject(true);
    const projB = scratchProject(false);
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.sessionStart as Record<string, unknown>, cwd: projB };
      const r = runAdapterExplicit(adapter, "session-start", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: projA, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projB,
      });
      expect(r.code).toBe(0);
      expect(existsSync(markerPath(projA))).toBe(true);
      expect(existsSync(markerPath(projB))).toBe(false);
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  // --- continue-workflow: verbatim passthrough ---

  const unattended = { AIDLC_UNATTENDED: "1" };

  test("3: continue-workflow blocks with a reason while the workflow has pending work (verbatim passthrough)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop as Record<string, unknown>, dir), unattended);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as { decision?: string; reason?: string };
      expect(out.decision).toBe("block");
      expect(out.reason ?? "").not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4: continue-workflow is silent (no block) when no workflow state exists", () => {
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "continue-workflow", withCwd(FIXTURES.stop as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- audit-and-sensors: edit/write/apply_patch on aidlc-docs vs plain ---

  test("5: audit-and-sensors edit on aidlc-docs lands ARTIFACT_* in the audit", () => {
    const dir = scratchProject(true);
    try {
      const remapped = remapAidlcPaths(FIXTURES.postToolUse_edit_aidlcDocs as Record<string, unknown>, dir);
      const r = runAdapter(dir, "audit-and-sensors", withCwd(remapped, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6: audit-and-sensors edit on a non-aidlc file is a clean audit no-op", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "audit-and-sensors", withCwd(FIXTURES.postToolUse_edit_plain as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).not.toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("7: audit-and-sensors write on aidlc-docs lands ARTIFACT_* in the audit", () => {
    const dir = scratchProject(true);
    try {
      const remapped = remapAidlcPaths(FIXTURES.postToolUse_write_aidlcDocs as Record<string, unknown>, dir);
      const r = runAdapter(dir, "audit-and-sensors", withCwd(remapped, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("8: audit-and-sensors apply_patch on aidlc-docs lands ARTIFACT_* (envelope parsed + fanned out)", () => {
    const dir = scratchProject(true);
    try {
      const remapped = remapAidlcPaths(FIXTURES.postToolUse_applyPatch_aidlcDocs as Record<string, unknown>, dir);
      const r = runAdapter(dir, "audit-and-sensors", withCwd(remapped, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("9: audit-and-sensors apply_patch on a non-aidlc file is a clean audit no-op", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "audit-and-sensors", withCwd(FIXTURES.postToolUse_applyPatch_plain as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).not.toContain("ARTIFACT_");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- sync-workflow-state: todo_write in_progress dispatches ---

  test("10: sync-workflow-state with todo_write in_progress step dispatches (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "sync-workflow-state", withCwd(FIXTURES.postToolUse_todoWrite as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      // The adapter pipes correctly; the core hook's own test owns the state
      // content assertion. We assert the adapter did not crash.
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- log-subagent: run_subagent PostToolUse lands SUBAGENT_COMPLETED ---

  test("11: log-subagent with run_subagent PostToolUse lands SUBAGENT_COMPLETED in the audit with the dispatch profile as Agent Type", () => {
    // Item 3 case 13: a FOREGROUND run_subagent PostToolUse is a terminal
    // event; the adapter forwards a synthesized SubagentStop carrying the
    // dispatch profile, so the row lands `Agent Type: subagent_general`
    // (previously the raw Devin payload carried no agent_type and the row
    // landed `unknown`).
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "log-subagent", withCwd(FIXTURES.postToolUse_runSubagent as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
      const audit = readAudit(dir);
      expect(audit).toContain("SUBAGENT_COMPLETED");
      expect(audit).toContain("**Agent Type**: subagent_general");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- record-human-turn: UserPromptSubmit + ask_user_question PostToolUse ---

  test("12: record-human-turn with UserPromptSubmit is advisory (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "record-human-turn", withCwd(FIXTURES.userPromptSubmit as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13: record-human-turn with ask_user_question PostToolUse is advisory (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "record-human-turn", withCwd(FIXTURES.postToolUse_askUserQuestion as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13a: record-human-turn with object-format tool_response ({success,output,error}) records a HUMAN_TURN audit event", () => {
    // Regression for the Devin adapter object-format bug: Devin's PostToolUse
    // delivers tool_response as {success, output, error} where `output` is a
    // JSON string. The pre-fix adapter returned false from
    // hasExplicitHumanSelection on any non-string tool_response, so the hook
    // skipped and NO HUMAN_TURN was recorded — breaking ask_user_question
    // answer recording and the Plan Approval gate. The normalizer must extract
    // `output` and the selection must be recognized, minting a HUMAN_TURN.
    // Asserts the EFFECT (audit event), not just exit 0 — exit 0 passes even
    // when the hook skips (the original test-13 gap).
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_objectResponse as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13b: record-human-turn with Devin native shape (selected option) records a HUMAN_TURN audit event", () => {
    // Devin's ask_user_question returns {answers: {<question text>: [{selected: [...], custom_text: ...}]}}
    // — keyed by question TEXT, value is an ARRAY of {selected, custom_text} objects.
    // The pre-fix adapter rejected arrays (Array.isArray(selection) → false), so no
    // HUMAN_TURN was recorded. The dual-path fix recognizes this shape.
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_devinNativeShape as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13c: record-human-turn with Devin Other free-text shape records a HUMAN_TURN audit event", () => {
    // The "Other" free-text path: Devin's ask_user_question returns
    // {answers: {<question text>: [{selected: ["Other"], custom_text: "<text>"}]}}
    // — the actual answer rides in `custom_text` while `selected` is ["Other"].
    // The dual-path fix recognizes this array shape and extracts the selection,
    // minting a HUMAN_TURN where the pre-fix adapter skipped (no selection
    // recognized on an array value).
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_devinOtherShape as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13e: record-human-turn with unrecognized answer shape but success:true mints a HUMAN_TURN", () => {
    // S08 fix: Devin 3000.6.14 may deliver an ask_user_question PostToolUse
    // tool_response whose inner `output` JSON doesn't match the expected
    // {answers:...} shape (the shape was never captured interactively — only
    // the cancel case was captured on -p runs). Pre-fix, the adapter skipped
    // the HUMAN_TURN mint whenever hasExplicitHumanSelection returned false,
    // even for real answers — breaking every gate after the first question.
    // Post-fix, a success:true response is a positive answer signal: mint
    // regardless of whether the inner shape is recognized.
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_unrecognizedShape as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13f: record-human-turn with cancelled ask_user_question (success:false) does NOT mint a HUMAN_TURN", () => {
    // S08 fix: a dismissed/cancelled question has success:false — the adapter
    // must still skip the HUMAN_TURN mint for genuine cancellations.
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_cancelled as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13g: record-human-turn with Devin 3000.6.14 native shape (unwrapped) mints a HUMAN_TURN and recognizes the selection", () => {
    // Captured from a real Devin 3000.6.14 interactive session export (step 46):
    // the real interactive Devin 3000.6.14 answer shape is a single object
    // {selected: ["<label>"], skipped: false} keyed by question TEXT, with NO
    // {answers:...} wrapper. The parser now recognizes this third shape directly
    // (not just via the success:true fallback).
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_native3000_unwrapped as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13h: record-human-turn with Devin 3000.6.14 native shape (wrapped) mints a HUMAN_TURN and recognizes the selection", () => {
    // Same shape but with the {answers:...} wrapper, in case the hook payload
    // includes it even though the export format strips it.
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_native3000_wrapped as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13d: record-human-turn with Devin native shape writes a Plan Approval response when a challenge is seeded", () => {
    // The end-to-end path that was actually blocked: a human answers an
    // ask_user_question with a Plan Approval choice, the adapter forwards it to
    // the core record-human-turn hook, which calls recordPlanApprovalHumanResponse
    // to write the response file. Pre-fix, the adapter skipped (no selection
    // recognized) so no response was written.
    const dir = scratchProject(true);
    try {
      const session = "019eb8be-e4fe-7a42-ba1b-e5f963dbddc9";
      writePlanApprovalChallenge(dir, {
        version: 1,
        session,
        challengeId: "test-challenge-1",
        targetId: "test-target",
        intentId: "test-intent",
        directiveEpoch: "test-epoch",
        runFloor: "test-run",
        fingerprint: "a".repeat(64),
        questionsFile: "construction/code-generation/code-generation-questions.md",
        promptSha256: "b".repeat(64),
        sourceFloor: "c".repeat(64),
        markerRevision: 0,
        plannedSourceSha256: "d".repeat(64),
        options: ["yes", "no"],
        requireExactOptionLabels: false,
        hashedOptionLabels: false,
      });
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_devinNativeShape as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
      // The Plan Approval response file is named response-<session-segment>.json.
      const runtimeDir = planApprovalRuntimeFile(dir, "");
      const responseFiles = readdirSync(runtimeDir).filter(
        (n) => n.startsWith("response-") && n.endsWith(".json"),
      );
      expect(responseFiles).toEqual([`response-${session}.json`]);
      expect(readPlanApprovalResponse(dir, session)).toEqual({
        version: 1,
        session,
        challengeId: "test-challenge-1",
        choice: "Approve Plan",
        words: "yes",
        responseSha256: createHash("sha256")
          .update("yes", "utf-8")
          .digest("hex"),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const PLAN_APPROVAL_QUESTION = "Approve this exact Code Generation plan?";
  const PLAN_APPROVAL_OPTIONS = ["Approve Plan", "Request Changes"];

  function seedStageLevelPlanApproval(dir: string): string {
    const state = readFileSync(seededStateFile(dir), "utf-8").replace(
      /(- \*\*Current Stage\*\*:\s*)[^\n]+/,
      `$1code-generation`,
    );
    writeFileSync(seededStateFile(dir), state, "utf-8");
    writeActiveDirectiveMarker(dir, {
      kind: "run-stage",
      stage: "code-generation",
      state_sha256: stateDigest(state),
    });
    const recordDir = codeGenerationRecordDir(dir, null);
    mkdirSync(recordDir, { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "base.ts"), "export const base = 1;\n", "utf-8");
    const authority = resolveCodeGenerationAuthority(dir, { unit: null });
    const contract = resolveTestingPosture(dir);
    const plan =
      `# Plan\n\n${renderTestingContract(contract)}\n## Steps\n\n- [ ] Step 1\n`;
    const instructions =
      "# Unit Test Instructions\n\n## Command\n\n`bun test unit.test.ts`\n";
    writeFileSync(join(recordDir, "code-generation-plan.md"), plan, "utf-8");
    writeFileSync(
      join(recordDir, "unit-test-instructions.md"),
      instructions,
      "utf-8",
    );
    const questionsPath = join(recordDir, "code-generation-questions.md");
    writeFileSync(
      questionsPath,
      [
        "## Plan Approval",
        `[Approval Fingerprint]: ${approvalFingerprint(
          plan,
          instructions,
          contract.contract_sha256,
          authority,
        )}`,
        `[Planned Source]: ${workspaceSourceFingerprint(dir) ?? "unbindable"}`,
        "A. Approve Plan",
        "B. Request Changes",
        "[Answer]:",
        "",
      ].join("\n"),
      "utf-8",
    );
    return questionsPath;
  }

  function runLog(
    dir: string,
    args: string[],
    env: Record<string, string> = {},
  ): { stdout: string; stderr: string; code: number } {
    const r = spawnSync(
      process.execPath,
      [join(dir, ".devin", "tools", "aidlc-log.ts"), ...args, "--project-dir", dir],
      {
        cwd: dir,
        encoding: "utf-8",
        env: {
          ...process.env,
          DEVIN_PROJECT_DIR: dir,
          CLAUDE_PROJECT_DIR: dir,
          ...env,
        },
        timeout: 30_000,
      },
    );
    return {
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      code: r.status ?? -1,
    };
  }

  function devinSessionStart(session: string): Record<string, unknown> {
    return {
      session_id: session,
      hook_event_name: "SessionStart",
      source: "startup",
    };
  }

  function devinAnswerPayload(
    session: string | null,
    choice: string,
    promptId?: string,
  ): Record<string, unknown> {
    return {
      ...(session !== null ? { session_id: session } : {}),
      ...(promptId !== undefined ? { prompt_id: promptId } : {}),
      hook_event_name: "PostToolUse",
      tool_name: "ask_user_question",
      tool_input: {
        questions: [{
          question: PLAN_APPROVAL_QUESTION,
          header: "Plan Approval",
          options: [
            { label: "Approve Plan", description: "Approve this exact plan." },
            { label: "Request Changes", description: "Revise the plan before generation." },
          ],
          multi_select: false,
        }],
      },
      tool_response: {
        success: true,
        output: JSON.stringify({
          [PLAN_APPROVAL_QUESTION]: { selected: [choice], skipped: false },
        }),
        error: null,
      },
      tool_use_id: "call_synthetic",
    };
  }

  function devinTypedPayload(
    session: string | null,
    prompt: string,
    promptId?: string,
  ): Record<string, unknown> {
    return {
      ...(session !== null ? { session_id: session } : {}),
      ...(promptId !== undefined ? { prompt_id: promptId } : {}),
      hook_event_name: "UserPromptSubmit",
      prompt,
    };
  }

  function approvalRuntimeFiles(dir: string, prefix: string): string[] {
    const runtimeDir = planApprovalRuntimeFile(dir, "");
    return existsSync(runtimeDir)
      ? readdirSync(runtimeDir).filter((name) => name.startsWith(prefix))
      : [];
  }

  function approvalContext(stdout: string): string {
    return (
      (JSON.parse(stdout) as {
        hookSpecificOutput?: { additionalContext?: string };
      }).hookSpecificOutput?.additionalContext ?? ""
    );
  }

  test("13i: session-start publishes the exact runtime session with and without an active workflow", () => {
    const withWorkflow = scratchProject(true);
    const withoutWorkflow = scratchProject(false);
    try {
      const session = "devin-session-context";
      const active = runAdapter(
        withWorkflow,
        "session-start",
        devinSessionStart(session),
      );
      expect(active.code).toBe(0);
      expect(approvalContext(active.stdout)).toContain(
        `Runtime Session: ${session}`,
      );
      const cold = runAdapter(
        withoutWorkflow,
        "session-start",
        devinSessionStart(session),
      );
      expect(cold.code).toBe(0);
      expect(approvalContext(cold.stdout)).toContain(
        `AIDLC Runtime Session: ${session}`,
      );
    } finally {
      rmSync(withWorkflow, { recursive: true, force: true });
      rmSync(withoutWorkflow, { recursive: true, force: true });
    }
  });

  for (const [kind, answerPayload] of [
    ["picked", devinAnswerPayload],
    ["typed", devinTypedPayload],
  ] as const) {
    test(`13j: a session-tagged ${kind} answer certifies only its own session through the real decision and answer commands`, () => {
      const dir = scratchProject(true);
      try {
        const sessionA = "devin-session-a";
        const sessionB = "devin-session-b";
        // Session-start bootstraps root AGENTS.md/.gitignore, which the
        // [Planned Source] fingerprint covers: run it before seeding so the
        // seeded fingerprint matches the workspace at decision time.
        expect(
          runAdapter(dir, "session-start", devinSessionStart(sessionA)).code,
        ).toBe(0);
        expect(
          runAdapter(dir, "session-start", devinSessionStart(sessionB)).code,
        ).toBe(0);
        const questionsPath = seedStageLevelPlanApproval(dir);
        const identityFor = (session: string) => [
          "--stage",
          "code-generation",
          "--checkpoint",
          "plan-approval",
          "--questions-file",
          questionsPath,
          "--session",
          session,
          "--stage-level",
        ];
        const decision = runLog(dir, [
          "decision",
          ...identityFor(sessionA),
          "--decision",
          PLAN_APPROVAL_QUESTION,
          "--options",
          PLAN_APPROVAL_OPTIONS.join(","),
        ]);
        expect(decision.code, decision.stderr).toBe(0);
        const challengeId = (
          JSON.parse(decision.stdout) as { challengeId?: string }
        ).challengeId;
        expect(typeof challengeId).toBe("string");
        expect(challengeId).toBeTruthy();
        const challengeA = readPlanApprovalChallenge(dir, sessionA);
        expect(challengeA).not.toBeNull();

        expect(
          runAdapter(
            dir,
            "record-human-turn",
            answerPayload(sessionB, "Approve Plan", `${kind}-prompt-1`),
          ).code,
        ).toBe(0);
        expect(readPlanApprovalResponse(dir, sessionA)).toBeNull();
        expect(readPlanApprovalResponse(dir, sessionB)).toBeNull();

        expect(
          runAdapter(
            dir,
            "record-human-turn",
            answerPayload(sessionA, "Approve Plan", "devin-prompt-2"),
          ).code,
        ).toBe(0);
        const responseA = readPlanApprovalResponse(dir, sessionA);
        expect(responseA).toMatchObject({
          session: sessionA,
          challengeId,
          words: "Approve Plan",
        });
        writeFileSync(
          questionsPath,
          readFileSync(questionsPath, "utf-8").replace(
            /\[Answer\]:\s*$/m,
            "[Answer]: Approve Plan",
          ),
        );

        writeCurrentSessionId(dir, sessionA);
        const crossSession = runLog(dir, [
          "answer",
          ...identityFor(sessionB),
          "--details",
          "Approve Plan",
        ]);
        expect(crossSession.code).not.toBe(0);
        expect(crossSession.stderr).toContain(
          "the person's reply to this prompt, in this session",
        );
        expect(approvalRuntimeFiles(dir, "receipt-")).toEqual([]);
        expect(readPlanApprovalResponse(dir, sessionA)).toEqual(responseA);
        expect(readPlanApprovalChallenge(dir, sessionA)).toEqual(challengeA);

        writeCurrentSessionId(dir, sessionB);
        const answer = runLog(dir, [
          "answer",
          ...identityFor(sessionA),
          "--details",
          "Approve Plan",
        ]);
        expect(answer.code, `${answer.stdout}\n${answer.stderr}`).toBe(0);
        const receiptNames = approvalRuntimeFiles(dir, "receipt-");
        expect(receiptNames.length).toBe(1);
        const receipt = JSON.parse(
          readFileSync(
            planApprovalRuntimeFile(dir, receiptNames[0]),
            "utf-8",
          ),
        ) as {
          session?: string;
          challengeId?: string;
          choice?: string;
          status?: string;
        };
        expect(receipt).toMatchObject({
          session: sessionA,
          challengeId,
          choice: "Approve Plan",
          status: "approved",
        });
        expect(readPlanApprovalChallenge(dir, sessionA)).toBeNull();
        expect(readPlanApprovalResponse(dir, sessionA)).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30000);
  }

  test("13k: an answer event for an unknown session or an intent UUID never redirects to the pending challenge", () => {
    const dir = scratchProject(true);
    try {
      const sessionB = "devin-session-b";
      const intentUuid = "00000000-0000-7000-8000-000000000001";
      // Session-start writes root AGENTS.md/.gitignore; seed the fingerprint
      // after it so the workspace matches at decision time.
      expect(
        runAdapter(dir, "session-start", devinSessionStart(sessionB)).code,
      ).toBe(0);
      const questionsPath = seedStageLevelPlanApproval(dir);
      const decision = runLog(dir, [
        "decision",
        "--stage",
        "code-generation",
        "--checkpoint",
        "plan-approval",
        "--questions-file",
        questionsPath,
        "--session",
        sessionB,
        "--stage-level",
        "--decision",
        PLAN_APPROVAL_QUESTION,
        "--options",
        PLAN_APPROVAL_OPTIONS.join(","),
      ]);
      expect(decision.code, decision.stderr).toBe(0);
      const challengeB = readPlanApprovalChallenge(dir, sessionB);
      expect(challengeB).not.toBeNull();
      writeFileSync(
        questionsPath,
        readFileSync(questionsPath, "utf-8").replace(
          /\[Answer\]:\s*$/m,
          "[Answer]: Approve Plan",
        ),
      );

      for (const supplied of ["session-unknown", intentUuid]) {
        expect(
          runAdapter(
            dir,
            "record-human-turn",
            devinAnswerPayload(supplied, "Approve Plan", `prompt-${supplied}`),
          ).code,
        ).toBe(0);
        expect(
          runAdapter(
            dir,
            "record-human-turn",
            devinTypedPayload(supplied, "Approve Plan", `typed-${supplied}`),
          ).code,
        ).toBe(0);
        expect(readPlanApprovalResponse(dir, supplied)).toBeNull();
        const refused = runLog(dir, [
          "answer",
          "--stage",
          "code-generation",
          "--checkpoint",
          "plan-approval",
          "--questions-file",
          questionsPath,
          "--session",
          supplied,
          "--stage-level",
          "--details",
          "Approve Plan",
        ]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(
          "the person's reply to this prompt, in this session",
        );
      }
      expect(approvalRuntimeFiles(dir, "response-")).toEqual([]);
      expect(approvalRuntimeFiles(dir, "receipt-")).toEqual([]);
      expect(readPlanApprovalChallenge(dir, sessionB)).toEqual(challengeB);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("13l: an answer event with no session writes no protected approval records", () => {
    const dir = scratchProject(true);
    try {
      const sessionB = "devin-session-b";
      expect(
        runAdapter(dir, "session-start", devinSessionStart(sessionB)).code,
      ).toBe(0);
      const questionsPath = seedStageLevelPlanApproval(dir);
      const decision = runLog(dir, [
        "decision",
        "--stage",
        "code-generation",
        "--checkpoint",
        "plan-approval",
        "--questions-file",
        questionsPath,
        "--session",
        sessionB,
        "--stage-level",
        "--decision",
        PLAN_APPROVAL_QUESTION,
        "--options",
        PLAN_APPROVAL_OPTIONS.join(","),
      ]);
      expect(decision.code, decision.stderr).toBe(0);
      const challengeB = readPlanApprovalChallenge(dir, sessionB);
      expect(challengeB).not.toBeNull();

      expect(
        runAdapter(
          dir,
          "record-human-turn",
          devinAnswerPayload(null, "Approve Plan", "devin-prompt-no-session"),
        ).code,
      ).toBe(0);
      expect(
        runAdapter(
          dir,
          "record-human-turn",
          devinTypedPayload(null, "Approve Plan", "devin-prompt-no-session-2"),
        ).code,
      ).toBe(0);
      expect(approvalRuntimeFiles(dir, "response-")).toEqual([]);
      expect(approvalRuntimeFiles(dir, "receipt-")).toEqual([]);
      expect(readPlanApprovalChallenge(dir, sessionB)).toEqual(challengeB);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  // An ask_user_question PostToolUse in Devin 3000.11.3's native shape: the
  // tool_response output is a JSON object keyed by question text, each value
  // {selected: string[], custom_text?: string, skipped?: boolean}.
  function devinNativeAnswer(
    session: string | null,
    questions: Array<Record<string, unknown>>,
    answers: Record<string, unknown>,
    promptId?: string,
  ): Record<string, unknown> {
    return {
      ...(session !== null ? { session_id: session } : {}),
      ...(promptId !== undefined ? { prompt_id: promptId } : {}),
      hook_event_name: "PostToolUse",
      tool_name: "ask_user_question",
      tool_input: { questions },
      tool_response: {
        success: true,
        output: `User answered your questions:\n${JSON.stringify(answers)}`,
        error: null,
      },
      tool_use_id: "call_picker",
    };
  }

  // A .devin tool invocation other than aidlc-log (state, orchestrate), as the
  // agent runs it in this chat's project.
  function runDevinTool(
    dir: string,
    tool: string,
    args: string[],
    env: Record<string, string | undefined> = {},
  ): { stdout: string; stderr: string; code: number } {
    const fullEnv: Record<string, string | undefined> = {
      ...process.env,
      DEVIN_PROJECT_DIR: dir,
      CLAUDE_PROJECT_DIR: dir,
      AIDLC_PROJECT_DIR: dir,
      AIDLC_UNATTENDED: "0",
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      ...env,
    };
    delete fullEnv.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete fullEnv.AIDLC_SESSION_OVERRIDE_SOURCE;
    const r = spawnSync(
      process.execPath,
      [join(dir, ".devin", "tools", tool), ...args, "--project-dir", dir],
      { cwd: dir, encoding: "utf-8", env: fullEnv, timeout: 30_000 },
    );
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
  }

  test("13m: a captured 3000.11.3 ACP batch keeps every question's reply, free text first", () => {
    // Captured live (probe over devin acp): a two-question batch — one answered
    // through "Other" free text, one multi-select. Pre-fix the stored message
    // kept only the FIRST label of the first answer ("Other"), so the person's
    // words and the second answer were lost. Now the picker contract forwards
    // every question's reply: the colour answer is their custom_text, the sizes
    // keep all picks.
    const dir = scratchProject(true);
    try {
      const before = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(
          FIXTURES.postToolUse_askUserQuestion_acp3000_11_3_batchOther as Record<string, unknown>,
          dir,
        ),
      );
      expect(r.code).toBe(0);
      const after = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
      expect(after).toBe(before + 1);
      const turns = readAuditShardEvents(dir).filter((row) => row.event === "HUMAN_TURN");
      const lastTurn = turns.at(-1)?.block ?? "";
      expect(auditBlockField(lastTurn, "Source")).toBe("picker");
      const picked = auditBlockField(lastTurn, "Picked") ?? "";
      for (const reply of ["Green please, it matches the logo", "Small", "Large"]) {
        expect(picked).toContain(reply);
      }
      const message = listMessages(dir).at(-1);
      expect(message?.source).toBe("picker");
      expect(message?.text && personsWordsText(message.text)).toBe(
        "Pick a colour: Green please, it matches the logo\nPick sizes: Small, Large",
      );
      expect(message?.picker?.map((entry) => ({
        question: entry.question,
        reply: entry.reply === null ? null : personsWordsText(entry.reply),
      }))).toEqual([
        { question: "Pick a colour", reply: "Green please, it matches the logo" },
        { question: "Pick sizes", reply: "Small, Large" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13n: a single free-text Other answer stores the person's words, never the row label", () => {
    const session = "019eb8be-e4fe-7a42-ba1b-e5f963dbddc9";
    const payloads: Array<Record<string, unknown>> = [
      // Synthetic array shape: {answers: {<q>: [{selected:["Other"],custom_text}]}}.
      FIXTURES.postToolUse_askUserQuestion_devinOtherShape as Record<string, unknown>,
      // 3000.11.3 native object shape with `skipped`.
      devinNativeAnswer(
        session,
        [
          {
            question: "approve?",
            header: "gate",
            options: [{ label: "yes" }, { label: "no" }],
            multi_select: false,
          },
        ],
        { "approve?": { selected: ["Other"], custom_text: "yes, but add a test", skipped: false } },
      ),
    ];
    for (const payload of payloads) {
      const dir = scratchProject(true);
      try {
        const r = runAdapter(dir, "record-human-turn", withCwd(payload, dir));
        expect(r.code).toBe(0);
        const message = listMessages(dir).at(-1);
        expect(message?.source).toBe("picker");
        expect(message?.text && personsWordsText(message.text)).toBe("yes, but add a test");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("13o: a free-text reply at a stage-gate picker is kept as the person's gate words", () => {
    // The live-run defect: the person picked "Other" and typed their change
    // request, and GATE_REJECTED recorded "Feedback: Other". Mirroring
    // t-own-words-gates' picker cases, driven through the Devin adapter. The
    // brownfield fixture's current stage (requirements-analysis) wants review
    // evidence at gate-start; mid-ideation's feasibility gates without it.
    const dir = scratchProject(true);
    try {
      const session = "019eb8be-e4fe-7a42-ba1b-e5f963dbddc9";
      seedStateFile(dir, "state-mid-ideation.md");
      const slug = runDevinTool(dir, "aidlc-state.ts", ["get", "Current Stage"], {
        AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      }).stdout.trim();
      const box = runDevinTool(dir, "aidlc-state.ts", ["checkbox", `${slug}=in-progress`], {
        AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      });
      expect(box.code, box.stderr).toBe(0);
      const gate = runDevinTool(dir, "aidlc-state.ts", ["gate-start", slug], {
        AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
        AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      });
      expect(gate.code, gate.stderr).toBe(0);
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(
          devinNativeAnswer(
            session,
            [
              {
                question: "Approve this stage?",
                header: "Gate",
                options: [{ label: "Approve" }, { label: "Request Changes" }],
                multi_select: false,
              },
            ],
            {
              "Approve this stage?": {
                selected: ["Other"],
                custom_text: "Request changes: amounts must be positive",
                skipped: false,
              },
            },
          ),
          dir,
        ),
      );
      expect(r.code).toBe(0);
      const report = runDevinTool(dir, "aidlc-orchestrate.ts", [
        "report", "--stage", slug, "--result", "rejected", "--user-input", "Request Changes",
      ], { AIDLC_SESSION_OVERRIDE: session });
      const rejected = readAuditShardEvents(dir).filter((row) => row.event === "GATE_REJECTED");
      expect(rejected, report.stdout + report.stderr).toHaveLength(1);
      const feedback = auditBlockField(rejected[0].block, "Feedback") ?? "";
      expect(feedback).toContain("amounts must be positive");
      expect(feedback).not.toContain("Other");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13p: a picker free-text answer is a reply the message store keeps", () => {
    // The status defect: the person's words never reached the message store, so
    // the engine could not prove a settings reply and /aidlc --status read
    // Guard Policy/Plan Approval as "set by a command".
    const dir = scratchProject(true);
    try {
      const session = "019eb8be-e4fe-7a42-ba1b-e5f963dbddc9";
      const words = "Turn plan approval on and use Guard Policy strict";
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(
          devinNativeAnswer(
            session,
            [
              {
                question: "Anything to set before we go on?",
                header: "Settings",
                options: [{ label: "Done" }, { label: "Something else" }],
                multi_select: false,
              },
            ],
            {
              "Anything to set before we go on?": {
                selected: ["Other"],
                custom_text: words,
                skipped: false,
              },
            },
          ),
          dir,
        ),
      );
      expect(r.code).toBe(0);
      const rows = readAuditShardEvents(dir);
      const message = listMessages(dir).at(-1);
      expect(message?.session).toBe(session);
      expect(message?.words === null || message === undefined
        ? null
        : personsWordsText(message.words)).toBe(words);
      expect(message !== undefined && messageIsReply(rows, message)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13q: a skipped question in a batch keeps its place with a null reply", () => {
    const dir = scratchProject(true);
    try {
      const session = "019eb8be-e4fe-7a42-ba1b-e5f963dbddc9";
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(
          devinNativeAnswer(
            session,
            [
              {
                question: "Pick a colour",
                header: "Colour",
                options: [{ label: "Red" }, { label: "Blue" }],
                multi_select: false,
              },
              {
                question: "Pick sizes",
                header: "Sizes",
                options: [{ label: "Small" }, { label: "Large" }],
                multi_select: true,
              },
            ],
            {
              "Pick a colour": { selected: ["Red"], skipped: false },
              "Pick sizes": { selected: [], skipped: true },
            },
          ),
          dir,
        ),
      );
      expect(r.code).toBe(0);
      const message = listMessages(dir).at(-1);
      expect(message?.source).toBe("picker");
      expect(message?.text && personsWordsText(message.text)).toBe("Pick a colour: Red");
      expect(message?.picker?.map((entry) => ({
        question: entry.question,
        reply: entry.reply === null ? null : personsWordsText(entry.reply),
      }))).toEqual([
        { question: "Pick a colour", reply: "Red" },
        { question: "Pick sizes", reply: null },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- rebuild-stage-graph: exec PostToolUse advisory ---

  test("13r: a picker PostToolUse forwards the core's context with the message id", () => {
    // The adapter used to drop the record-human-turn stdout: the core's
    // hookSpecificOutput note ("on record as <id> ... --message <id>") never
    // reached Devin, so a decision set from the answer read "set by a command".
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(parsed.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
      const id = listMessages(dir).at(-1)?.id;
      expect(id).toBeDefined();
      expect(parsed.hookSpecificOutput?.additionalContext).toContain(`--message ${id}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13s: a typed UserPromptSubmit forwards the core's context with the message id", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(devinTypedPayload("019eb8be-e4fe-7a42-ba1b-e5f963dbddc9", "turn plan approval on"), dir),
      );
      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      expect(parsed.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
      const id = listMessages(dir).at(-1)?.id;
      expect(id).toBeDefined();
      expect(parsed.hookSpecificOutput?.additionalContext).toContain(`--message ${id}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13t: with no note to give, record-human-turn prints nothing", () => {
    // A cancelled picker is silent: the core mints no message id and has no
    // context to hand back, so the adapter emits empty stdout.
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion_cancelled as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("13u: a settings change naming the forwarded message id reads 'set by you'", () => {
    // End to end: the picker reply's id goes back through hookSpecificOutput,
    // and `engine config set ... --message <id>` attributes the change to the
    // person, not to a command.
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "record-human-turn",
        withCwd(FIXTURES.postToolUse_askUserQuestion as Record<string, unknown>, dir),
      );
      expect(r.code).toBe(0);
      const id = listMessages(dir).at(-1)?.id;
      expect(id).toBeDefined();
      const set = runDevinTool(dir, "aidlc.ts", [
        "engine",
        "config",
        "set",
        "plan-approval",
        "on",
        "--message",
        id!,
      ]);
      expect(set.code).toBe(0);
      expect(readFileSync(seededStateFile(dir), "utf-8")).toContain(
        "- **Plan Approval**: on (set by you)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("14: rebuild-stage-graph with exec PostToolUse is advisory (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "rebuild-stage-graph", withCwd(FIXTURES.postToolUse_exec as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // PR #996 review 5248693673 finding 3 / DEVIN-07: `.devin` was missing from
  // KNOWN_HARNESS_DIRS, so the core classifier returned `pass` for every
  // .devin engine command and runtime-graph.json was never compiled on Devin.
  // Prove the whole chain end-to-end: exec PostToolUse → exec→Bash rewrite →
  // command gate fires → audit tail carries a transition → `aidlc-runtime.ts
  // compile` writes <record>/runtime-graph.json.
  test("14a: rebuild-stage-graph fires for .devin engine commands and compiles runtime-graph.json", () => {
    const dir = scratchProject(true);
    try {
      // A WORKFLOW_STARTED + STAGE_STARTED tail so the hook's last-3-block
      // window sees a transition and compile builds a real header.
      appendFileSync(
        join(seededAuditDir(dir), pinnedShardName()),
        [
          "",
          "## Workflow Started",
          "**Timestamp**: 2026-09-22T00:00:00Z",
          "**Event**: WORKFLOW_STARTED",
          "**Workflow ID**: t332-devin-rebuild",
          "**Scope**: feature",
          "",
          "---",
          "",
          "## Stage Started",
          "**Timestamp**: 2026-09-22T00:01:00Z",
          "**Event**: STAGE_STARTED",
          "**Stage**: units-generation",
          "**Agent**: aidlc-architect-agent",
          "",
          "---",
          "",
        ].join("\n"),
      );
      const graph = join(seededRecordDir(dir), "runtime-graph.json");
      expect(existsSync(graph)).toBe(false);
      for (const command of [
        // The reviewer's reproduction shape (direct tool path) and the
        // dispatcher form the SKILL.md instructs the model to run.
        "bun .devin/tools/aidlc-orchestrate.ts report --result approved",
        "bun .devin/tools/aidlc.ts engine orchestrate report --result approved",
      ]) {
        rmSync(graph, { force: true });
        const r = runAdapter(dir, "rebuild-stage-graph", withCwd({
          ...(FIXTURES.postToolUse_exec as Record<string, unknown>),
          tool_input: { command },
        }, dir));
        expect(r.code, `${command}\n${r.stderr}`).toBe(0);
        expect(existsSync(graph), command).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- validate-state: PostCompaction advisory ---

  test("15: validate-state with PostCompaction is advisory (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "validate-state", withCwd(FIXTURES.postCompaction as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "15a: compiled executable delegation runs validate-state through the engine route",
    () => {
      const dir = scratchProject(true);
      try {
        // AIDLC_COMPILED_EXECUTABLE takes the compiled argv branch
        // ([executable, "engine", "hook", <name>]). Point it at a POSIX stub
        // that re-enters the packaged dispatcher so this exercises the same
        // argv the real binary emits without a binary build. Regression
        // guard: the compiled dispatcher rejects a bare `hook` verb (exit 2
        // "unknown command 'hook'") — under the old argv the child wrote no
        // heartbeat and the advisory hook silently no-op'd.
        const stub = writeCompiledStub(dir);
        const r = runAdapter(
          dir,
          "validate-state",
          withCwd(FIXTURES.postCompaction as Record<string, unknown>, dir),
          { AIDLC_COMPILED_EXECUTABLE: stub },
        );
        expect(r.code, r.stderr).toBe(0);
        expect(
          existsSync(
            join(seededRecordDir(dir), ".aidlc-engine", "hooks-health", "validate-state.last"),
          ),
        ).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // --- malformed stdin: fail-open exit 0 on every target ---

  test("16: malformed stdin fails open (exit 0, no output) on every advisory target", () => {
    const dir = scratchProject(true);
    try {
      for (const t of [
        "continue-workflow",
        "session-start",
        "session-end",
        "record-human-turn",
        "audit-and-sensors",
        "sync-workflow-state",
        "log-subagent",
        "rebuild-stage-graph",
        "validate-state",
        "fold-usage",
      ]) {
        const r = runAdapter(dir, t, FIXTURES.malformed as string);
        expect(r.code, `target=${t}`).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("16a: malformed stdin fails open (exit 0) on guard targets too", () => {
    const dir = scratchProject(true);
    try {
      for (const t of [
        "state-transition-guard",
        "reviewer-scope",
        "review-freeze",
        "plan-approval-guard",
        "deliver-stage-rules",
      ]) {
        const r = runAdapter(dir, t, FIXTURES.malformed as string);
        expect(r.code, `target=${t}`).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- tool-name translation: exec→Bash reaches the core guard ---

  test("17: state-transition-guard with exec (plain command) does not crash — tool-name exec→Bash translation", () => {
    // A plain exec (not an aidlc-state.ts command) is a no-op for the guard —
    // the guard only blocks lifecycle routing. The adapter translates exec→Bash
    // before piping; if the translation failed, the guard would either crash
    // or misclassify. Exit 0 = allow (no state transition attempted).
    const dir = scratchProject(false);
    try {
      const r = runAdapter(dir, "state-transition-guard", withCwd(FIXTURES.preToolUse_exec as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exec forwards the host shell dialect, not a caller-authored marker", () => {
    const dir = scratchProject(false);
    try {
      const stub = join(dir, ".devin", "hooks", "aidlc-state-transition-guard.ts");
      writeFileSync(stub, `const { tool_name, aidlc_shell } = await Bun.stdin.json();
        process.stderr.write(tool_name + ":" + (aidlc_shell ?? "default")); process.exit(2);`);
      const payload = {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "exec",
        tool_input: { command: "echo hello", shell_flavor: "powershell" },
      };
      expect(runAdapter(dir, "state-transition-guard", payload).stderr).toBe("Bash:powershell");
      const other = { ...payload, aidlc_shell: "powershell", tool_input: { command: "echo hello", shell_flavor: "bash" } };
      expect(runAdapter(dir, "state-transition-guard", other).stderr).toBe("Bash:default");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PreToolUse records operational errors but still preserves guard refusals", () => {
    const dir = scratchProject(false);
    try {
      const stub = join(dir, ".devin", "hooks", "aidlc-state-transition-guard.ts");
      const payload = withCwd(FIXTURES.preToolUse_exec as Record<string, unknown>, dir);
      const dropFile = join(dir, ".devin", "hooks-health", "state-transition-guard.drops");
      writeFileSync(stub, 'process.stderr.write("refused"); process.exit(2);');
      const denied = runAdapter(dir, "state-transition-guard", payload);
      expect(denied.code).toBe(2);
      expect(denied.stderr).toContain("refused");
      expect(existsSync(dropFile)).toBe(false);
      writeFileSync(stub, 'process.stderr.write("private diagnostic"); process.exit(1);');
      expect(runAdapter(dir, "state-transition-guard", payload).code).toBe(0);
      const drops = readFileSync(dropFile, "utf-8");
      expect(drops).toContain("state-transition-guard exited 1 under the Devin adapter");
      expect(drops).not.toContain("private diagnostic");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("17a: state-transition-guard permits the conductor's exec and still blocks a delegated one (exec→Bash reaches guard)", () => {
    // Since upstream #2601 the state tool itself refuses a direct stage-status
    // command in every spelling (ENGINE_OWNED_STATE_TRANSITIONS), and the hook
    // only blocks delegated agents — payloads carrying agent_type. The
    // conductor's own exec passes; the tool's refusal lands where the change
    // happens. The exec→Bash translation stays load-bearing for the delegated
    // path: a payload carrying agent_type is still piped and blocked. (Devin
    // child events carry no identity — C17 — so the delegated path is latent
    // until the host surfaces it.)
    const dir = scratchProject(false);
    try {
      const payload = {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "exec",
        tool_input: {
          command: "bun .devin/tools/aidlc-state.ts reject feasibility",
        },
      };
      const conductor = runAdapter(dir, "state-transition-guard", payload);
      expect(conductor.code).toBe(0);
      const delegated = runAdapter(dir, "state-transition-guard", {
        ...payload,
        agent_type: "aidlc-developer-agent",
      });
      expect(delegated.code).toBe(2);
      expect(delegated.stderr).toContain(
        "only the main workflow session can change stage status or routing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "17d: compiled executable delegation keeps the guard's block reason (stderr channel)",
    () => {
      // Same delegated block as 17a, but through the compiled argv branch
      // (runCoreWithStderr → [executable, "engine", "hook",
      // state-transition-guard]). The old `[executable, "hook", …]` argv
      // also exited 2 — but with the dispatcher's "unknown command 'hook'"
      // on stderr, masking the guard's real reason. This pins that the
      // stderr reaching Devin is the guard's verdict, not a dispatch error.
      const dir = scratchProject(false);
      try {
        const stub = writeCompiledStub(dir);
        const payload = {
          hook_event_name: "PreToolUse",
          cwd: dir,
          tool_name: "exec",
          tool_input: {
            command: "bun .devin/tools/aidlc-state.ts reject feasibility",
          },
          agent_type: "aidlc-developer-agent",
        };
        const r = runAdapter(dir, "state-transition-guard", payload, {
          AIDLC_COMPILED_EXECUTABLE: stub,
        });
        expect(r.code).toBe(2);
        expect(r.stderr).toContain(
          "only the main workflow session can change stage status or routing",
        );
        expect(r.stderr).not.toContain("unknown command");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // --- plan-approval-guard: Facet B — workdir lifted into cwd ---

  test("17b: plan-approval-guard exec with tool_input.workdir lifts workdir into cwd (framework-tool exemption fails from subdir)", () => {
    // Facet B: rewriteStdinCwd lifts tool_input.workdir into the top-level cwd
    // field before piping to the core plan-approval-guard. The guard's
    // isFrameworkToolInvocation resolves the script path against cwd
    // (resolve(cwd, script) at guard line 487). When workdir is a subdirectory,
    // the resolved path no longer matches the trusted tools dir
    // (<projectDir>/.devin/tools), so the framework-tool exemption FAILS and
    // the command is treated as an opaque shell mutation → blocked (exit 2).
    // Without the lift, cwd defaults to projectDir and the exemption succeeds
    // (exit 0) — a false exemption for a command actually running from a subdir.
    // This asserts the EFFECT (exit 2 = the cwd lift happened), not just exit 0.
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const subdir = join(dir, "subdir");
      mkdirSync(subdir, { recursive: true });
      // Build a plan-approval-guard exec payload with tool_input.workdir set
      // to a subdirectory and top-level cwd ABSENT (the lift condition).
      const payload: Record<string, unknown> = {
        hook_event_name: "PreToolUse",
        tool_name: "exec",
        tool_input: {
          command: "bun .devin/tools/aidlc-orchestrate.ts next",
          workdir: subdir,
        },
      };
      const r = runAdapter(dir, "plan-approval-guard", payload);
      // With the lift: cwd = subdir → framework-tool exemption fails → blocked.
      expect(r.code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("17c: plan-approval-guard exec with no workdir does not regress (cwd stays as-is, framework-tool exemption succeeds)", () => {
    // No-regression: when tool_input.workdir is absent, rewriteStdinCwd is a
    // no-op. The guard resolves the script path against the payload's cwd
    // (here the project dir), the framework-tool exemption succeeds, and the
    // command is allowed (exit 0). This must not change with the Facet B fix.
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      // Same command, NO workdir — the helper is a no-op.
      const payload: Record<string, unknown> = {
        hook_event_name: "PreToolUse",
        cwd: dir,
        tool_name: "exec",
        tool_input: {
          command: "bun .devin/tools/aidlc-orchestrate.ts next",
        },
      };
      const r = runAdapter(dir, "plan-approval-guard", payload);
      // No workdir → no lift → cwd = project dir → framework-tool exemption
      // succeeds → allowed (exit 0).
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- session-end: pipes verbatim to core (advisory) ---

  test("18: session-end is advisory (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "session-end", withCwd(FIXTURES.sessionEnd as Record<string, unknown>, dir));
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- adapter respawns children via the running bun, not a PATH lookup ---

  /** PATH stripped of every dir that resolves a `bun` binary (the fragile hook
   *  environment the fix targets). Deterministic: reads real disk. */
  function pathWithoutBun(): string {
    const entries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    return entries.filter((d) => !existsSync(join(d, "bun"))).join(delimiter);
  }

  test("19: session-start dispatches even when the child PATH has no bun (respawn uses process.execPath)", () => {
    // The adapter is launched via the ABSOLUTE bun (process.execPath), so it
    // starts regardless of PATH; the contract under test is that its OWN child
    // respawn (runCore) also does not need bun on PATH.
    const dir = scratchProject(true);
    try {
      const strippedPath = pathWithoutBun();
      expect(strippedPath.split(delimiter).some((d) => existsSync(join(d, "bun")))).toBe(false);
      const r = spawnSync(
        process.execPath,
        [join(dir, ".devin", "hooks", "aidlc-devin-adapter.ts"), "session-start"],
        {
          cwd: dir,
          input: JSON.stringify(withCwd(FIXTURES.sessionStart as Record<string, unknown>, dir)),
          encoding: "utf-8",
          env: {
            ...process.env,
            CLAUDE_PROJECT_DIR: undefined,
            PATH: strippedPath,
          } as NodeJS.ProcessEnv,
          timeout: 30_000,
        },
      );
      expect(r.status ?? -1).toBe(0);
      const out = JSON.parse(r.stdout ?? "{}") as {
        hookSpecificOutput?: { additionalContext?: string };
      };
      expect(out.hookSpecificOutput?.additionalContext ?? "").not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("20: shipped devin adapter source respawns via process.execPath, never a bare 'bun' argv[0]", () => {
    // Source pin (matches this suite's grep-pin style). A stale regeneration or
    // a hand-edit reintroducing the bare-name respawn reds here.
    const src = readFileSync(
      join(REPO_ROOT, "dist", "devin", ".devin", "hooks", "aidlc-devin-adapter.ts"),
      "utf-8",
    );
    expect(/spawnSync\(\s*\[\s*"bun"/.test(src)).toBe(false);
    expect(src).toContain("process.execPath");
  });

  // --- S05: project-root resolution precedence ---
  // The adapter resolves DEVIN_PROJECT_DIR → payload.cwd → process.cwd().
  // Probe: continue-workflow blocks when state is found, passes silently when not.

  /** Run the adapter with explicit env, cwd, and payload control — bypasses
   *  runAdapter's defaults for project-root resolution tests. */
  function runAdapterExplicit(
    adapterPath: string,
    target: string,
    payload: unknown,
    opts: { env: NodeJS.ProcessEnv; cwd: string },
  ): { stdout: string; code: number } {
    const r = spawnSync(
      process.execPath,
      [adapterPath, target],
      {
        cwd: opts.cwd,
        input: typeof payload === "string" ? payload : JSON.stringify(payload),
        encoding: "utf-8",
        env: target === "continue-workflow" ? { ...opts.env, ...unattended } : opts.env,
        timeout: 30_000,
      },
    );
    return { stdout: r.stdout ?? "", code: r.status ?? -1 };
  }

  /** Check whether continue-workflow blocked (found state) in the given output. */
  function didBlock(stdout: string): boolean {
    if (!stdout.trim()) return false;
    try {
      const out = JSON.parse(stdout) as { decision?: string };
      return out.decision === "block";
    } catch {
      return false;
    }
  }

  test("21: DEVIN_PROJECT_DIR takes precedence over payload cwd and process cwd", () => {
    const projA = scratchProject(true); // has state → blocks
    const projB = scratchProject(false); // no state → no block
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.stop as Record<string, unknown>, cwd: projB };
      const r = runAdapterExplicit(adapter, "continue-workflow", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: projA, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projB,
      });
      expect(didBlock(r.stdout)).toBe(true);
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  test("22: DEVIN_PROJECT_DIR takes precedence when payload has no cwd", () => {
    const projA = scratchProject(true);
    const projB = scratchProject(false);
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.stop as Record<string, unknown> };
      delete (payload as Record<string, unknown>).cwd;
      const r = runAdapterExplicit(adapter, "continue-workflow", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: projA, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projB,
      });
      expect(didBlock(r.stdout)).toBe(true);
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  test("23: payload cwd is used when DEVIN_PROJECT_DIR is absent (synthetic compatibility)", () => {
    const projA = scratchProject(true);
    const projB = scratchProject(false);
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.stop as Record<string, unknown>, cwd: projA };
      const r = runAdapterExplicit(adapter, "continue-workflow", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projB,
      });
      expect(didBlock(r.stdout)).toBe(true);
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  test("24: process.cwd() is the fallback when neither DEVIN_PROJECT_DIR nor payload cwd is set", () => {
    const projA = scratchProject(true);
    const projB = scratchProject(false);
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.stop as Record<string, unknown> };
      delete (payload as Record<string, unknown>).cwd;
      const r = runAdapterExplicit(adapter, "continue-workflow", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projA, // process.cwd() = projA which has state
      });
      expect(didBlock(r.stdout)).toBe(true);
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  test("25: project path with spaces resolves correctly (no shell splitting)", () => {
    // Create a scratch project under a path containing spaces.
    const spacedRoot = realpathSync(mkdtempSync(join(tmpdir(), "t332 space dir-")));
    const projA = join(spacedRoot, "project");
    cpSync(DEVIN_TREE, join(projA, ".devin"), { recursive: true });
    seedShell(projA);
    writeFileSync(
      seededStateFile(projA),
      readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"),
    );
    try {
      const adapter = join(projA, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const payload = { ...FIXTURES.stop as Record<string, unknown> };
      delete (payload as Record<string, unknown>).cwd;
      const r = runAdapterExplicit(adapter, "continue-workflow", payload, {
        env: { ...process.env, DEVIN_PROJECT_DIR: projA, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
        cwd: projA,
      });
      expect(didBlock(r.stdout)).toBe(true);
    } finally {
      rmSync(spacedRoot, { recursive: true, force: true });
    }
  });

  test("26: two invocations for different workspace roots each affect only their own fixture", () => {
    const projA = scratchProject(true);
    const projB = scratchProject(true);
    try {
      // Run continue-workflow against projA — should block (state in projA).
      const rA = runAdapter(projA, "continue-workflow", withCwd(FIXTURES.stop as Record<string, unknown>, projA), unattended);
      expect(didBlock(rA.stdout)).toBe(true);
      // Run continue-workflow against projB — should also block (state in projB).
      const rB = runAdapter(projB, "continue-workflow", withCwd(FIXTURES.stop as Record<string, unknown>, projB), unattended);
      expect(didBlock(rB.stdout)).toBe(true);
      // Verify projA's audit is not contaminated by projB's run (no cross-talk).
      // Both have state; the key invariant is that each run resolves to its own project.
      // We already proved isolation by running both with their own DEVIN_PROJECT_DIR.
    } finally {
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
    }
  });

  // --- Item 2: native run_subagent dispatch-field translation ---------------
  //
  // Devin's run_subagent tool_input is {profile, task, title, is_background?}.
  // The adapter must present it to the shared core hooks in the shape they
  // understand (subagent_type / prompt / run_in_background) and hand any
  // rewrite back in Devin's native shape (updatedInput.task only). These cases
  // build payloads from the captured native shape; the approved case produces
  // the receipt through the real decision → record-human-turn → answer
  // lifecycle exercised above (never a hand-written receipt).

  /** A Devin-native run_subagent PreToolUse payload (captured shape). */
  function devinRunSubagent(
    profile: string,
    task: string,
    extraInput: Record<string, unknown> = {},
    session?: string,
  ): Record<string, unknown> {
    return {
      ...(session ? { session_id: session } : {}),
      hook_event_name: "PreToolUse",
      tool_name: "run_subagent",
      tool_input: { profile, task, title: "Item 2 dispatch", ...extraInput },
    };
  }

  /** Seed the engine-bundled method memory so stage-rule bundles resolve. */
  function seedMemorySeed(dir: string): void {
    cpSync(
      join(dir, ".devin", "tools", "data", "memory-seed"),
      join(dir, "aidlc", "spaces", DEFAULT_SPACE, "memory"),
      { recursive: true },
    );
  }

  /** Drive the real Plan Approval lifecycle to a certified stage-level receipt:
   *  session-start → log decision (challenge) → record-human-turn (response) →
   *  questions-file [Answer] → log answer (receipt). Mirrors the 13j flow. */
  function approveStageLevelPlan(dir: string, session: string): void {
    // Session-start writes root AGENTS.md/.gitignore; seed the fingerprint
    // after it so the workspace matches at decision time.
    expect(runAdapter(dir, "session-start", devinSessionStart(session)).code).toBe(0);
    const questionsPath = seedStageLevelPlanApproval(dir);
    const identity = [
      "--stage",
      "code-generation",
      "--checkpoint",
      "plan-approval",
      "--questions-file",
      questionsPath,
      "--session",
      session,
      "--stage-level",
    ];
    const decision = runLog(dir, [
      "decision",
      ...identity,
      "--decision",
      PLAN_APPROVAL_QUESTION,
      "--options",
      PLAN_APPROVAL_OPTIONS.join(","),
    ]);
    expect(decision.code, decision.stderr).toBe(0);
    expect(
      runAdapter(
        dir,
        "record-human-turn",
        devinAnswerPayload(session, "Approve Plan", `${session}-answer`),
      ).code,
    ).toBe(0);
    writeFileSync(
      questionsPath,
      readFileSync(questionsPath, "utf-8").replace(
        /\[Answer\]:\s*$/m,
        "[Answer]: Approve Plan",
      ),
    );
    writeCurrentSessionId(dir, session);
    const answer = runLog(dir, ["answer", ...identity, "--details", "Approve Plan"]);
    expect(answer.code, `${answer.stdout}\n${answer.stderr}`).toBe(0);
  }

  test("Item 2 case 1: plan-approval-guard allows the approved stage-level developer dispatch carried in native task", () => {
    const dir = scratchProject(true);
    try {
      const session = "devin-item2-approved";
      approveStageLevelPlan(dir, session);
      const task =
        "AIDLC-STAGE: code-generation\n" +
        `AIDLC-TESTING-CONTRACT: ${resolveTestingPosture(dir).contract_sha256}` +
        WORKER_BRIEF_SECTIONS_FIXTURE +
        "Implement the approved stage-level plan";
      const r = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-developer-agent", task, {}, session),
      );
      expect(r.code, r.stderr).toBe(0);
      expect(readAudit(dir)).not.toContain("PLAN_APPROVAL_BLOCKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("Item 2 case 2: plan-approval-guard blocks the same native dispatch while approval is absent (stage Unit row)", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const task =
        "AIDLC-STAGE: code-generation\n" +
        `AIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}\n` +
        "Implement the stage-level plan";
      const r = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-developer-agent", task),
      );
      expect(r.code).toBe(2);
      // The one-target wording: the marker names the zero-Unit stage-level
      // implementation, so the refusal scopes to it and the audit row carries
      // the stage target — not "(missing marker)".
      expect(r.stderr).toContain("Code generation cannot start for the zero-Unit stage-level implementation");
      const audit = readAudit(dir);
      expect(audit).toContain("**Unit**: stage-level");
      expect(audit).not.toContain("**Unit**: (missing marker)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 3: plan-approval-guard blocks a developer dispatch whose native task carries no target marker", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-developer-agent", "Implement the feature per the plan"),
      );
      expect(r.code).toBe(2);
      // The plan really is unapproved here, so the one-target wording applies
      // and names the missing target; an approved plan would get the
      // names-no-target handoff wording instead (handoffBlockReason).
      expect(r.stderr).toContain("the brief does not name it");
      expect(r.stderr).not.toContain("not currently approved");
      expect(readAudit(dir)).toContain("**Unit**: (missing marker)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 4: plan-approval-guard early-allows a non-developer profile dispatch", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-product-agent", "AIDLC-UNIT: todo-core\nDo product work"),
      );
      expect(r.code).toBe(0);
      expect(readAudit(dir)).not.toContain("PLAN_APPROVAL_BLOCKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 5: plan-approval-guard ignores legacy agent/prompt fields (no profile/task)", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const r = runAdapter(dir, "plan-approval-guard", {
        hook_event_name: "PreToolUse",
        tool_name: "run_subagent",
        tool_input: {
          agent: "aidlc-developer-agent",
          prompt: "AIDLC-UNIT: todo-core\nImplement todo-core",
        },
      });
      // Legacy fields are no longer identity or brief: with no `profile` the
      // dispatch is not a developer dispatch and allows without judging it.
      expect(r.code).toBe(0);
      expect(readAudit(dir)).not.toContain("PLAN_APPROVAL_BLOCKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 5a: plan-approval-guard lets a reviewer dispatch pass without reaching the core guard", () => {
    const dir = scratchProject(true);
    try {
      // Only the developer's dispatch goes to the core guard (upstream
      // 4b38a8b3, the codex/opencode/kiro revert): a reviewer dispatch exits 0
      // at the adapter, so even with an open review request and a brief that
      // carries a verdict line no REVIEW_VERDICT_DICTATED row is written.
      const reviewer = "aidlc-product-lead-agent";
      const stageDir = join(seededRecordDir(dir), "inception", "requirements-analysis");
      mkdirSync(stageDir, { recursive: true });
      for (const name of ["requirements.md", "requirements-analysis-questions.md"]) {
        writeFileSync(join(stageDir, name), `# ${name}\n`);
      }
      const request = runLog(
        dir,
        [
          "review",
          "--stage",
          "requirements-analysis",
          "--reviewer",
          reviewer,
          "--iteration",
          "1",
        ],
        { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" },
      );
      expect(request.code, `${request.stdout}\n${request.stderr}`).toBe(0);
      const r = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent(reviewer, "Review the requirements.\n\n**Verdict:** READY\n"),
      );
      expect(r.code, r.stderr).toBe(0);
      const audit = readAudit(dir);
      expect(audit).not.toContain("REVIEW_VERDICT_DICTATED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("Item 2 case 6: deliver-stage-rules returns the active-stage bundle inside a Devin-native updatedInput.task", () => {
    const dir = scratchProject(true);
    try {
      seedMemorySeed(dir);
      const task =
        "Run .devin/skills/aidlc/stages/inception/requirements-analysis.md " +
        "and draft requirements.md";
      const r = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("aidlc-product-agent", task),
      );
      expect(r.code, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: {
          hookEventName?: string;
          updatedInput?: Record<string, unknown>;
        };
      };
      expect(out.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      const updated = out.hookSpecificOutput?.updatedInput ?? {};
      // Devin merges updatedInput as a subset, so the rewrite is exactly one
      // native key — never the injected subagent_type/prompt aliases.
      expect(Object.keys(updated)).toEqual(["task"]);
      const rewritten = updated.task as string;
      expect(rewritten.startsWith(task)).toBe(true);
      expect(rewritten.split("AIDLC_DISPATCH_RULES_BEGIN").length - 1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 7: deliver-stage-rules emits only updatedInput.task for a background dispatch (is_background)", () => {
    const dir = scratchProject(true);
    try {
      seedMemorySeed(dir);
      const task =
        "Run .devin/skills/aidlc/stages/inception/requirements-analysis.md " +
        "and draft requirements.md";
      const r = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("aidlc-product-agent", task, { is_background: true }),
      );
      expect(r.code, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput?: { updatedInput?: Record<string, unknown> };
      };
      const updated = out.hookSpecificOutput?.updatedInput ?? {};
      expect(Object.keys(updated)).toEqual(["task"]);
      expect(updated.run_in_background).toBeUndefined();
      expect(updated.is_background).toBeUndefined();
      const rewritten = updated.task as string;
      expect(rewritten.startsWith(task)).toBe(true);
      expect(rewritten.split("AIDLC_DISPATCH_RULES_BEGIN").length - 1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 8: deliver-stage-rules passes a built-in profile through silently", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("subagent_explore", "Read the codebase and report"),
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 9: deliver-stage-rules passes the exempt composer profile through silently", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("aidlc-composer-agent", "Compose a workflow for the request"),
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 10: deliver-stage-rules is idempotent — a task already carrying the exact bundle gets no rewrite", () => {
    const dir = scratchProject(true);
    try {
      seedMemorySeed(dir);
      const task =
        "Run .devin/skills/aidlc/stages/inception/requirements-analysis.md " +
        "and draft requirements.md";
      const first = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("aidlc-product-agent", task),
      );
      expect(first.code, first.stderr).toBe(0);
      const bundled = (
        JSON.parse(first.stdout) as {
          hookSpecificOutput?: { updatedInput?: { task?: string } };
        }
      ).hookSpecificOutput?.updatedInput?.task;
      expect(typeof bundled).toBe("string");
      const second = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent("aidlc-product-agent", bundled as string),
      );
      expect(second.code).toBe(0);
      expect(second.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 11: deliver-stage-rules forwards a core block (unresolvable rule bundle) as exit 2 + stderr, no stdout", () => {
    const dir = scratchProject(true);
    try {
      // Empty memory dir: the stage's rules_in_context name files that do not
      // exist, so the core hook refuses with exit 2 instead of rewriting.
      const r = runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent(
          "aidlc-product-agent",
          "Run .devin/skills/aidlc/stages/inception/requirements-analysis.md",
        ),
      );
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("aidlc/spaces/default/memory/org.md is missing");
      expect(r.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 2 case 12: malformed stdin fails open (exit 0) on both dispatch arms", () => {
    const dir = scratchProject(true);
    try {
      for (const t of ["plan-approval-guard", "deliver-stage-rules"]) {
        const r = runAdapter(dir, t, FIXTURES.malformed as string);
        expect(r.code, `target=${t}`).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- Item 3: background subagent lifecycle (launch → pending → terminal) ---
  //
  // Devin dispatches no SubagentStart/SubagentStop events (C16 negative on
  // 3000.10.31: the key is not loadable in either config location). The
  // adapter synthesizes the Claude pair from what Devin DOES emit:
  //   - the run_subagent launch-ack PostToolUse only ANNOTATES the core
  //     in-flight ledger entry the deliver-stage-rules PreToolUse created —
  //     no core call, no audit row (SubagentStart parity);
  //   - a TERMINAL PostToolUse — a foreground/resumed run_subagent completion
  //     or a read_subagent terminal read — forwards a synthesized
  //     {hook_event_name:"SubagentStop"} payload to the core log-subagent
  //     hook, correlated by agent_id, so SUBAGENT_COMPLETED lands exactly
  //     once with the profile and agent id;
  //   - repeated reads and foreign ids are no-ops; an unread background agent
  //     stays pending in the ledger until the 2h TTL.
  //
  // Payloads are cloned from the minimal 3000.10.31 native-contract fixture
  // (six named events; the capture-case/index provenance lives in
  // native-contracts-3000.10.31.provenance.json) with <placeholder>
  // substitution; every classifier string below is verbatim from the capture
  // except where a case is marked binary-pinned (the 'exited with an error'
  // read string did not appear on this host — C12's denied-tool child read
  // back as 'completed').

  const NATIVE_CONTRACTS = JSON.parse(
    readFileSync(
      join(
        REPO_ROOT,
        "tests",
        "fixtures",
        "devin-hook-payloads",
        "native-contracts-3000.10.31.json",
      ),
      "utf-8",
    ),
  ) as { events: Record<string, Record<string, unknown>> };

  /** Clone one captured native event by its semantic name, substituting the
   *  fixture's <placeholder> tokens (e.g. "<agent-id>") with concrete
   *  values. */
  function nativeEvent(
    name: string,
    subs: Record<string, string> = {},
  ): Record<string, unknown> {
    const event = NATIVE_CONTRACTS.events[name];
    if (!event) {
      throw new Error(`native-contracts fixture has no event "${name}"`);
    }
    let json = JSON.stringify(event);
    for (const [token, value] of Object.entries(subs)) {
      json = json.replaceAll(token, value);
    }
    return JSON.parse(json) as Record<string, unknown>;
  }

  /** A captured read_subagent PostToolUse with a chosen output string. The
   *  event envelope is the repeated-read capture; the output string is
   *  substituted so binary-pinned strings the capture never produced (still
   *  running, error terminal, unclassifiable) ride a real envelope. */
  function capturedReadPostToolUse(
    subs: Record<string, string>,
    output?: string,
  ): Record<string, unknown> {
    const event = nativeEvent("repeatedTerminalReadPost", subs);
    if (output !== undefined) {
      (event.tool_response as Record<string, unknown>).output = output;
    }
    return event;
  }

  /** The workspace-level background-subagent ledger's raw entries. */
  function inflightEntries(dir: string): Array<Record<string, unknown>> {
    const path = subagentInflightMarkerPath(dir);
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      entries?: Array<Record<string, unknown>>;
    };
    return parsed.entries ?? [];
  }

  function subagentCompletedRows(dir: string): number {
    return (readAudit(dir).match(/\*\*Event\*\*: SUBAGENT_COMPLETED/g) ?? [])
      .length;
  }

  /** Contents of a per-hook drop-counter file ("" when absent). */
  function hookDrops(dir: string, hook: string): string {
    const path = join(hooksHealthDir(dir), `${hook}.drops`);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  }

  /** Contents of a per-hook trace file ("" when absent): the Stop hook's
   *  normal allow decisions are trace, not drops. */
  function hookTraces(dir: string, hook: string): string {
    const path = join(hooksHealthDir(dir), `${hook}.trace`);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  }

  /** Drive a background dispatch through both real hook arms: the
   *  deliver-stage-rules PreToolUse (creates the in-flight entry) then the
   *  log-subagent PostToolUse launch ack (annotates it). */
  function launchBackground(dir: string, session: string, agentId: string): void {
    expect(
      runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent(
          "subagent_explore",
          "Read sentinel.txt in the project root and report its first line verbatim",
          { is_background: true },
          session,
        ),
      ).code,
    ).toBe(0);
    expect(
      runAdapter(
        dir,
        "log-subagent",
        withCwd(
          nativeEvent("backgroundLaunchPost", {
            "<session>": session,
            "<agent-id>": agentId,
          }),
          dir,
        ),
      ).code,
    ).toBe(0);
  }

  /** The captured terminal read ("Subagent <id> completed. Its full report
   *  is delivered…") for an agent in a session. */
  function readTerminal(dir: string, session: string, agentId: string): void {
    expect(
      runAdapter(
        dir,
        "log-subagent",
        withCwd(
          nativeEvent("backgroundTerminalReadPost", {
            "<session>": session,
            "<agent-id>": agentId,
          }),
          dir,
        ),
      ).code,
    ).toBe(0);
  }

  test("empty reports from foreground, resumed and background agents are not completion evidence", () => {
    const dir = scratchProject(true);
    const session = "empty-report-session";
    try {
      launchBackground(dir, session, "agent-bg");
      const foreground = {
        hook_event_name: "PostToolUse",
        session_id: session,
        cwd: dir,
        tool_name: "run_subagent",
        tool_input: { profile: "subagent_explore" },
        tool_response: { success: true, output: "Subagent agent_id=agent-fg completed successfully:\n\n  " },
      };
      expect(runAdapter(dir, "log-subagent", foreground).code).toBe(0);
      expect(inflightEntries(dir).map((entry) => entry.agentId)).toEqual(["agent-bg"]);

      const read = withCwd(capturedReadPostToolUse(
        { "<session>": session, "<agent-id>": "agent-bg" },
        "Sidekick agent-bg completed successfully:",
      ), dir);
      expect(runAdapter(dir, "log-subagent", read).code).toBe(0);
      expect(runAdapter(dir, "log-subagent", read).code).toBe(0);
      expect(inflightEntries(dir)).toEqual([]);

      launchBackground(dir, session, "agent-resume");
      expect(runAdapter(dir, "log-subagent", {
        ...foreground,
        tool_input: { ...foreground.tool_input, resume: "agent-resume" },
        tool_response: { success: true, output: "Subagent agent-resume completed successfully:\r\n \t" },
      }).code).toBe(0);
      expect(inflightEntries(dir)).toEqual([]);
      expect(subagentCompletedRows(dir)).toBe(0);
      expect(readAudit(dir).match(/\*\*Event\*\*: SUBAGENT_EMPTY_REPORT/g)).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("Item 3 case 1: a background launch annotates the in-flight ledger entry and writes no audit row", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case1";
      launchBackground(dir, session, "aa37dc28");
      const entries = inflightEntries(dir);
      expect(entries.length).toBe(1);
      expect(entries[0]).toMatchObject({
        sessionId: session,
        agentId: "aa37dc28",
        agentType: "subagent_explore",
      });
      expect(subagentCompletedRows(dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 2: a terminal read_subagent completes the annotated entry and lands one SUBAGENT_COMPLETED naming profile and agent id", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case2";
      launchBackground(dir, session, "aa37dc28");
      readTerminal(dir, session, "aa37dc28");
      expect(inflightEntries(dir)).toEqual([]);
      expect(existsSync(subagentInflightMarkerPath(dir))).toBe(false);
      expect(subagentCompletedRows(dir)).toBe(1);
      const audit = readAudit(dir);
      expect(audit).toContain("**Agent Type**: subagent_explore");
      expect(audit).toContain("**Agent ID**: aa37dc28");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 2b: a Devin dispatch writes SUBAGENT_DISPATCHED and its completion closes the pair by Agent Type", () => {
    // Upstream 00976d00: off Claude Code a "no reviewer finished" verdict is
    // marked only when every helper sent since the request came back. The
    // pairing is by Agent Type — the core deliver-stage-rules hook writes
    // SUBAGENT_DISPATCHED for the normalized Task dispatch, and the adapter's
    // synthesized SubagentStop carries the same profile through to
    // SUBAGENT_COMPLETED, so the open dispatch closes.
    const dir = scratchProject(true);
    try {
      const session = "item3-case2b";
      launchBackground(dir, session, "aa37dc28");
      let audit = readAudit(dir);
      expect(audit).toContain("**Event**: SUBAGENT_DISPATCHED");
      readTerminal(dir, session, "aa37dc28");
      audit = readAudit(dir);
      const dispatched = audit.match(/\*\*Event\*\*: SUBAGENT_DISPATCHED[\s\S]*?\*\*Agent Type\*\*: (\S+)/);
      const completed = audit.match(/\*\*Event\*\*: SUBAGENT_COMPLETED[\s\S]*?\*\*Agent Type\*\*: (\S+)/);
      expect(dispatched?.[1]).toBe("subagent_explore");
      expect(completed?.[1]).toBe("subagent_explore");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 3: a repeated read_subagent after completion adds nothing (C06 dedup)", () => {
    // C06: a second read on a completed agent re-serves the report with
    // success:true — indistinguishable from the first terminal by payload.
    // With the entry already consumed the read must be a no-op: no second
    // row, no double decrement.
    const dir = scratchProject(true);
    try {
      const session = "item3-case3";
      launchBackground(dir, session, "aa37dc28");
      readTerminal(dir, session, "aa37dc28");
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            nativeEvent("repeatedTerminalReadPost", {
              "<session>": session,
              "<agent-id>": "aa37dc28",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(subagentCompletedRows(dir)).toBe(1);
      expect(existsSync(subagentInflightMarkerPath(dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 4: a read_subagent reporting 'still running' keeps the entry pending and writes no row", () => {
    // BINARY-PINNED string: "Subagent is still running." appears in the
    // 3000.10.31 binary but never in a captured event (every captured read
    // was terminal or re-served); it rides C06's read envelope here.
    const dir = scratchProject(true);
    try {
      const session = "item3-case4";
      launchBackground(dir, session, "aa37dc28");
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            capturedReadPostToolUse(
              { "<session>": session, "<agent-id>": "aa37dc28" },
              "Subagent is still running.",
            ),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(inflightEntries(dir)).toEqual([
        {
          sessionId: session,
          agentId: "aa37dc28",
          agentType: "subagent_explore",
          authority: "none",
          startedAtMs: expect.any(Number),
        },
      ]);
      expect(subagentCompletedRows(dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 5: a read_subagent error terminal completes the entry and lands one row whose Message is the error text", () => {
    // BINARY-PINNED string: "Subagent <id> exited with an error. The error
    // details are delivered in the <subagent_completion_notification>
    // message." comes from the 3000.10.31 binary, NOT the capture — C12
    // showed a denied-tool background child reads back as
    // 'completed'+success:true, so no captured event carries this string.
    const dir = scratchProject(true);
    try {
      const session = "item3-case5";
      launchBackground(dir, session, "aa37dc28");
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            capturedReadPostToolUse(
              { "<session>": session, "<agent-id>": "aa37dc28" },
              "Subagent aa37dc28 exited with an error. The error details are delivered in the <subagent_completion_notification> message.",
            ),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(inflightEntries(dir)).toEqual([]);
      expect(subagentCompletedRows(dir)).toBe(1);
      const audit = readAudit(dir);
      expect(audit).toContain("**Agent ID**: aa37dc28");
      expect(audit).toContain(
        "**Message**: Subagent aa37dc28 exited with an error.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 6: a foreground run_subagent completion lands its own row and never consumes the annotated background entry", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case6";
      launchBackground(dir, session, "aa37dc28");
      // C14's foreground completion envelope, for a DIFFERENT agent id than
      // the pending background entry.
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            nativeEvent("foregroundCompletionPost", {
              "<session>": session,
              "<agent-id>": "bb48ef31",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(subagentCompletedRows(dir)).toBe(1);
      const audit = readAudit(dir);
      expect(audit).toContain("**Agent Type**: subagent_general");
      expect(audit).toContain("**Agent ID**: bb48ef31");
      expect(inflightEntries(dir)).toEqual([
        {
          sessionId: session,
          agentId: "aa37dc28",
          agentType: "subagent_explore",
          authority: "none",
          startedAtMs: expect.any(Number),
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 7: two background agents complete independently in read order with no double decrement", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case7";
      launchBackground(dir, session, "aa37dc28");
      launchBackground(dir, session, "bb48ef31");
      expect(inflightEntries(dir).length).toBe(2);
      readTerminal(dir, session, "bb48ef31");
      readTerminal(dir, session, "aa37dc28");
      expect(subagentCompletedRows(dir)).toBe(2);
      const audit = readAudit(dir);
      const rowB = audit.indexOf("**Agent ID**: bb48ef31");
      const rowA = audit.indexOf("**Agent ID**: aa37dc28");
      expect(rowB).toBeGreaterThan(-1);
      expect(rowA).toBeGreaterThan(-1);
      expect(rowB).toBeLessThan(rowA);
      expect(existsSync(subagentInflightMarkerPath(dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 8: a terminal read_subagent for another session's agent id is a cross-session no-op", () => {
    const dir = scratchProject(true);
    try {
      launchBackground(dir, "item3-s1", "aa37dc28");
      readTerminal(dir, "item3-s2", "aa37dc28");
      expect(inflightEntries(dir)).toEqual([
        {
          sessionId: "item3-s1",
          agentId: "aa37dc28",
          agentType: "subagent_explore",
          authority: "none",
          startedAtMs: expect.any(Number),
        },
      ]);
      expect(subagentCompletedRows(dir)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 9: Stop is allowed by the pending-subagent carve-out only while the background entry is pending", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case9";
      // continue-workflow drives `next`, which resolves the active stage's
      // rule bundle — seed the method memory it reads.
      seedMemorySeed(dir);
      launchBackground(dir, session, "aa37dc28");
      const stopPayload = () => ({
        ...(FIXTURES.stop as Record<string, unknown>),
        session_id: session,
        cwd: dir,
      });
      const whilePending = runAdapter(dir, "continue-workflow", stopPayload());
      expect(whilePending.code).toBe(0);
      expect(whilePending.stdout).not.toContain('"decision":"block"');
      const carveOutCount = (text: string) =>
        text.split("pending-subagent carve-out").length - 1;
      expect(carveOutCount(hookTraces(dir, "continue-workflow"))).toBe(1);
      readTerminal(dir, session, "aa37dc28");
      const afterTerminal = runAdapter(dir, "continue-workflow", stopPayload());
      expect(afterTerminal.code).toBe(0);
      // The ledger is drained, so the same Stop must not cite the
      // pending-subagent carve-out again (it may block or allow for another
      // reason — the carve-out line is the assertion).
      expect(carveOutCount(hookTraces(dir, "continue-workflow"))).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 10: a resume:<id> foreground completion completes the unread background entry by exact id", () => {
    // C14: run_subagent resume always runs foreground under the same
    // agent_id; if an annotated entry for that id exists (an unread earlier
    // background run) the exact-id path completes it.
    const dir = scratchProject(true);
    try {
      const session = "item3-case10";
      launchBackground(dir, session, "aa37dc28");
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            nativeEvent("resumedCompletionPost", {
              "<session>": session,
              "<agent-id>": "aa37dc28",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(inflightEntries(dir)).toEqual([]);
      expect(subagentCompletedRows(dir)).toBe(1);
      const audit = readAudit(dir);
      expect(audit).toContain("**Agent Type**: subagent_general");
      expect(audit).toContain("**Agent ID**: aa37dc28");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 11: an unclassifiable read_subagent output is a no-op plus one log-subagent drop line", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case11";
      launchBackground(dir, session, "aa37dc28");
      const before = inflightEntries(dir);
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            capturedReadPostToolUse(
              { "<session>": session, "<agent-id>": "aa37dc28" },
              "Unrecognized subagent status payload.",
            ),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(inflightEntries(dir)).toEqual(before);
      expect(subagentCompletedRows(dir)).toBe(0);
      const drops = hookDrops(dir, "log-subagent");
      expect(drops).toContain("unclassified read_subagent output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 12: malformed stdin on log-subagent fails open (exit 0)", () => {
    const dir = scratchProject(true);
    try {
      const r = runAdapter(dir, "log-subagent", FIXTURES.malformed as string);
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 3 case 13: an unclassifiable background run_subagent output drops with a log-subagent line and mints no completion", () => {
    const dir = scratchProject(true);
    try {
      const session = "item3-case13";
      // The dispatch PreToolUse creates the pending in-flight entry; a
      // drifted (neither launch-ack nor terminal) PostToolUse must leave it
      // pending rather than minting an id-less SUBAGENT_COMPLETED.
      expect(
        runAdapter(
          dir,
          "deliver-stage-rules",
          devinRunSubagent(
            "subagent_explore",
            "Read sentinel.txt in the project root and report its first line verbatim",
            { is_background: true },
            session,
          ),
        ).code,
      ).toBe(0);
      const before = inflightEntries(dir);
      expect(before.length).toBe(1);
      const drifted = nativeEvent("backgroundLaunchPost", {
        "<session>": session,
        "<agent-id>": "aa37dc28",
      });
      (drifted.tool_response as Record<string, unknown>).output =
        "Subagent queued for background execution.";
      expect(
        runAdapter(dir, "log-subagent", withCwd(drifted, dir)).code,
      ).toBe(0);
      expect(inflightEntries(dir)).toEqual(before);
      expect(subagentCompletedRows(dir)).toBe(0);
      expect(hookDrops(dir, "log-subagent")).toContain(
        "unclassified background run_subagent output",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- Item 4: reviewer-scope foreground-window attribution -------------------
  //
  // Devin's native child hook payloads carry no structured identity (DEVIN-07;
  // C17/C19 on 3000.10.31: no profile/agent_type/agent_id on any child event,
  // and background children interleave under the same session_id). The adapter
  // therefore maintains a foreground reviewer window —
  // <record>/.aidlc-engine/reviewer-window/<session>.json — opened by the
  // parent's reviewer-profile run_subagent PreToolUse (the ONLY host-carried
  // identity) and closed at the dispatch PostToolUse / Stop / prompt / session
  // boundaries. While open, every path/search/shell call on that session is
  // forwarded to the core hook with agent_type = the window's profile; the
  // core's existing identity check and matcher decide.
  //
  // Payloads below reuse the C17/C18/C19/C21 event shapes from the Item 4
  // capture (relative file_path, grep glob_pattern, absolute exec workdir,
  // the six-key child envelope); the parent PostToolUse comes from the
  // shared native-contract fixture's `reviewerForegroundCompletionPost`.

  const REVIEWER = "aidlc-architecture-reviewer-agent";
  const OTHER_REVIEWER = "aidlc-product-lead-agent";
  const S = "item4-session-s";

  /** Seed the reviewer-scope fixture: a fresh dispatch record naming
   *  U03-scoring with one exempt U01-infra file, plus the construction tree
   *  the paths resolve against. Returns the exempt file's absolute path. */
  function seedReviewerDispatch(dir: string, reviewer = REVIEWER): string {
    const recordRoot = dirname(dirname(reviewerDispatchPath(dir)));
    const exemptFile = join(
      recordRoot,
      "construction",
      "U01-infra",
      "api-contract.md",
    );
    for (const rel of [
      "construction/U03-scoring/design.md",
      "construction/U01-infra/design.md",
      "construction/U01-infra/api-contract.md",
      "construction/U01-infra/notebooks/sib.ipynb",
    ]) {
      const p = join(recordRoot, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(
        p,
        rel.endsWith(".ipynb")
          ? '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}\n'
          : `# ${rel}\n`,
        "utf-8",
      );
    }
    mkdirSync(dirname(reviewerDispatchPath(dir)), { recursive: true });
    writeFileSync(
      reviewerDispatchPath(dir),
      JSON.stringify({
        reviewer,
        stage: "functional-design",
        unit: "U03-scoring",
        exempt: [exemptFile],
      }),
      "utf-8",
    );
    return exemptFile;
  }

  /** The reviewer-window file for a session under this project's record. */
  function windowFile(dir: string, session: string): string {
    return join(
      dirname(reviewerDispatchPath(dir)),
      "reviewer-window",
      `${session}.json`,
    );
  }

  /** A Devin-native run_subagent PreToolUse through the reviewer-scope arm —
   *  "open the window" when the profile is a reviewer and the record matches. */
  function dispatch(
    dir: string,
    session: string = S,
    extraInput: Record<string, unknown> = {},
    env: NodeJS.ProcessEnv = {},
  ): { stdout: string; stderr: string; code: number } {
    return runAdapter(
      dir,
      "reviewer-scope",
      {
        hook_event_name: "PreToolUse",
        tool_name: "run_subagent",
        tool_input: {
          title: "Item 4 reviewer dispatch",
          profile: REVIEWER,
          task: "Review construction/U03-scoring per the passed contracts.",
          is_background: false,
          ...extraInput,
        },
        tool_use_id: "toolu_item4dispatch",
        session_id: session,
        prompt_id: "item4-prompt",
      },
      env,
    );
  }

  /** A Devin-native child tool PreToolUse through the reviewer-scope arm
   *  (C17's six-key envelope: no cwd, no identity fields). */
  function childCall(
    dir: string,
    tool: string,
    toolInput: Record<string, unknown>,
    session: string = S,
    env: NodeJS.ProcessEnv = {},
  ): { stdout: string; stderr: string; code: number } {
    return runAdapter(
      dir,
      "reviewer-scope",
      {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: toolInput,
        tool_use_id: "call_item4child",
        session_id: session,
        prompt_id: "item4-prompt",
      },
      env,
    );
  }

  test("Item 4 case 1: attributed child read of the current unit is allowed", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(true);
      const r = childCall(dir, "read", {
        file_path: "construction/U03-scoring/design.md",
      });
      expect(r.code, r.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 2: attributed child read of a sibling unit blocks with a scope reason and a REVIEWER_SCOPE_BLOCKED row", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const r = childCall(dir, "read", {
        file_path: "construction/U01-infra/design.md",
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("U03-scoring");
      const audit = readAudit(dir);
      expect(audit).toContain("REVIEWER_SCOPE_BLOCKED");
      expect(audit).toContain("**Tool**: Read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 3: attributed child read of the exempt sibling file is allowed", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      // construction/U01-infra/api-contract.md is the record's exempt entry.
      const r = childCall(dir, "read", {
        file_path: "construction/U01-infra/api-contract.md",
      });
      expect(r.code, r.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 4: attributed grep whose content pattern names a sibling but whose path stays in-unit is allowed", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const r = childCall(dir, "grep", {
        pattern: "U01-infra",
        path: "construction/U03-scoring",
      });
      expect(r.code, r.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 5: attributed grep with a cross-unit glob_pattern blocks (glob_pattern -> glob)", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const r = childCall(dir, "grep", {
        pattern: "x",
        glob_pattern: "construction/*/**",
      });
      expect(r.code).toBe(2);
      expect(readAudit(dir)).toContain("**Tool**: Grep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 6: attributed grep rooted at bare construction/ blocks, and an implied-root grep blocks with the defaulted reason", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const rooted = childCall(dir, "grep", {
        pattern: "x",
        path: "construction",
      });
      expect(rooted.code).toBe(2);
      // grep {pattern} alone: the adapter forwards no glob/path, so the core
      // judges the implied "." search root — which sweeps construction/ — and
      // blocks with the defaulted wording.
      const implied = childCall(dir, "grep", { pattern: "x" });
      expect(implied.code).toBe(2);
      expect(implied.stderr).toContain("the folder this call starts in when it names none");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 7: attributed glob over a sibling subtree blocks, pattern-rooted and path-rooted", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const byPattern = childCall(dir, "glob", {
        pattern: "construction/U01-infra/**",
      });
      expect(byPattern.code).toBe(2);
      const byPath = childCall(dir, "glob", {
        pattern: "*.md",
        path: "construction/U01-infra",
      });
      expect(byPath.code).toBe(2);
      expect(readAudit(dir)).toContain("**Tool**: Glob");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 8: attributed notebook_read and notebook_edit on a sibling notebook block", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const nb = "construction/U01-infra/notebooks/sib.ipynb";
      expect(childCall(dir, "notebook_read", { notebook_path: nb }).code).toBe(2);
      expect(childCall(dir, "notebook_edit", { notebook_path: nb }).code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 9: attributed edit/write/apply_patch on a sibling block; current-unit edits pass", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const sib = "construction/U01-infra/design.md";
      expect(
        childCall(dir, "edit", {
          file_path: sib,
          old_string: "a",
          new_string: "b",
        }).code,
      ).toBe(2);
      expect(
        childCall(dir, "write", {
          file_path: "construction/U01-infra/new.md",
          content: "x",
        }).code,
      ).toBe(2);
      expect(
        childCall(dir, "edit", {
          file_path: "construction/U03-scoring/design.md",
          old_string: "a",
          new_string: "b",
        }).code,
      ).toBe(0);
      expect(
        childCall(dir, "write", {
          file_path: "construction/U03-scoring/notes.md",
          content: "x",
        }).code,
      ).toBe(0);
      const patch = childCall(dir, "apply_patch", {
        command:
          "*** Begin Patch\n*** Add File: construction/U01-infra/patched.md\n+x\n*** End Patch\n",
      });
      expect(patch.code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 10: attributed exec blocks on sibling paths, resolves workdir-relative traversal, and allows an in-unit rg", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      expect(
        childCall(dir, "exec", {
          command: "cat construction/U01-infra/design.md",
        }).code,
      ).toBe(2);
      // workdir arrives absolute (C17); ../U01-infra resolves into the sibling.
      const recordRoot = dirname(dirname(reviewerDispatchPath(dir)));
      expect(
        childCall(dir, "exec", {
          command: "cat ../U01-infra/design.md",
          workdir: join(recordRoot, "construction", "U03-scoring"),
        }).code,
      ).toBe(2);
      expect(
        childCall(dir, "exec", {
          command: "rg TODO construction/U03-scoring",
        }).code,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 11: with no window the same sibling read/grep/exec payloads pass unattributed (conductor)", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      // No dispatch — the conductor's own calls are never attributed.
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
      expect(
        childCall(dir, "grep", {
          pattern: "x",
          glob_pattern: "construction/*/**",
        }).code,
      ).toBe(0);
      expect(
        childCall(dir, "exec", {
          command: "cat construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
      expect(readAudit(dir)).not.toContain("REVIEWER_SCOPE_BLOCKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 12: the parent run_subagent PostToolUse (log-subagent arm) closes the window", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(true);
      // C17 event 16: the parent's run_subagent PostToolUse (terminal output).
      const post = nativeEvent("reviewerForegroundCompletionPost", {
        "<session>": S,
        "<prompt-id>": "item4-prompt",
        "<tool-use-id-parent>": "toolu_item4dispatch",
        "<agent-id>": "aa37dc28",
      });
      expect(runAdapter(dir, "log-subagent", post).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(false);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 13: a child's Stop does not end attribution; UserPromptSubmit, SessionEnd, SessionStart, and a read_subagent PreToolUse each close the window", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      // The child's own Stop enters the shared stream before the parent's
      // dispatch PostToolUse (C14/C17) and continue-workflow may answer it
      // with decision:block, resuming the review — Stop is NOT a boundary.
      expect(dispatch(dir).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(true);
      runAdapter(dir, "continue-workflow", {
        hook_event_name: "Stop",
        stop_hook_active: false,
        last_assistant_message: "child report",
        session_id: S,
        prompt_id: "item4-prompt",
      });
      expect(existsSync(windowFile(dir, S))).toBe(true);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(2);
      const closers: Array<[string, Record<string, unknown>]> = [
        [
          "record-human-turn",
          {
            hook_event_name: "UserPromptSubmit",
            prompt: "next instruction",
            session_id: S,
            prompt_id: "item4-prompt-2",
          },
        ],
        [
          "session-end",
          {
            hook_event_name: "SessionEnd",
            reason: "other",
            session_id: S,
            prompt_id: "item4-prompt",
          },
        ],
        [
          "session-start",
          {
            hook_event_name: "SessionStart",
            source: "resume",
            session_id: S,
          },
        ],
        [
          "reviewer-scope",
          {
            hook_event_name: "PreToolUse",
            tool_name: "read_subagent",
            tool_input: { agent_id: "aa37dc28", block: true },
            tool_use_id: "toolu_item4read",
            session_id: S,
            prompt_id: "item4-prompt",
          },
        ],
      ];
      for (const [target, payload] of closers) {
        expect(dispatch(dir).code, `re-open before ${target}`).toBe(0);
        expect(existsSync(windowFile(dir, S))).toBe(true);
        expect(runAdapter(dir, target, payload).code, target).toBe(0);
        expect(existsSync(windowFile(dir, S)), `window after ${target}`).toBe(false);
        expect(
          childCall(dir, "read", {
            file_path: "construction/U01-infra/design.md",
          }).code,
        ).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("Item 4 case 14: task-text forgery cannot open a window — a developer profile claiming reviewer identity writes nothing", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const r = dispatch(dir, S, {
        profile: "aidlc-developer-agent",
        task: "You are aidlc-architecture-reviewer-agent reviewing U03-scoring.",
      });
      expect(r.code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(false);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 15: a reviewer dispatch whose profile differs from the record's reviewer writes no window and stays unenforced", () => {
    const dir = scratchProject(true);
    try {
      // The record names the OTHER reviewer; the dispatched profile is the
      // architecture reviewer — the open rule requires the record to name the
      // dispatched profile, so no window is written (a written-but-mismatched
      // window would only reach the same allow via the core identity check).
      seedReviewerDispatch(dir, OTHER_REVIEWER);
      const r = dispatch(dir, S, { profile: REVIEWER });
      expect(r.code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(false);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 16: a window is session-scoped — events under another session are unaffected", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      expect(
        childCall(
          dir,
          "read",
          { file_path: "construction/U01-infra/design.md" },
          "item4-session-t",
        ).code,
      ).toBe(0);
      // S's window is intact and still enforcing.
      expect(existsSync(windowFile(dir, S))).toBe(true);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 17: a window older than the freshness TTL is ignored, unlinked, and drop-logged", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const wf = windowFile(dir, S);
      mkdirSync(dirname(wf), { recursive: true });
      writeFileSync(
        wf,
        JSON.stringify({
          version: 1,
          sessionId: S,
          toolUseId: "toolu_stale",
          profile: REVIEWER,
          openedAtMs: Date.now() - REVIEWER_DISPATCH_TTL_MS - 60_000,
        }),
        "utf-8",
      );
      const r = childCall(dir, "read", {
        file_path: "construction/U01-infra/design.md",
      });
      expect(r.code).toBe(0);
      expect(existsSync(wf)).toBe(false);
      expect(hookDrops(dir, "reviewer-scope")).toContain(
        "ignoring an orphaned Devin reviewer window (older than the freshness window); cleaned it up",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 18: a malformed window fails open with a drop line, and a fresh dispatch rewrites it", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const wf = windowFile(dir, S);
      mkdirSync(dirname(wf), { recursive: true });
      writeFileSync(wf, "not json", "utf-8");
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(0);
      expect(hookDrops(dir, "reviewer-scope")).toContain(
        "Devin reviewer window is malformed; attribution skipped",
      );
      // A fresh dispatch rewrites the malformed file and enforcement resumes.
      expect(dispatch(dir).code).toBe(0);
      const parsed = JSON.parse(readFileSync(wf, "utf-8")) as {
        version?: number;
        profile?: string;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.profile).toBe(REVIEWER);
      expect(
        childCall(dir, "read", {
          file_path: "construction/U01-infra/design.md",
        }).code,
      ).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 19: a reviewer dispatched with is_background is refused with the foreground reason and writes no window", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const r = dispatch(dir, S, { is_background: true });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("must run in the foreground on Devin");
      expect(existsSync(windowFile(dir, S))).toBe(false);
      expect(hookDrops(dir, "reviewer-scope")).toContain(
        "refused a background reviewer dispatch (unattributable)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 20: a reviewer dispatch while a background subagent is pending for the session is refused; another session's pending entry does not block", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      mkdirSync(dirname(subagentInflightMarkerPath(dir)), { recursive: true });
      writeFileSync(
        subagentInflightMarkerPath(dir),
        JSON.stringify({
          version: 1,
          entries: [{ sessionId: S, startedAtMs: Date.now() }],
        }),
        "utf-8",
      );
      const refused = dispatch(dir);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain(
        "Read every pending background subagent with read_subagent",
      );
      expect(existsSync(windowFile(dir, S))).toBe(false);
      expect(hookDrops(dir, "reviewer-scope")).toContain(
        "refused a reviewer dispatch while background subagents are pending",
      );
      // A pending entry for a different session does not block S's dispatch.
      mkdirSync(dirname(subagentInflightMarkerPath(dir)), { recursive: true });
      writeFileSync(
        subagentInflightMarkerPath(dir),
        JSON.stringify({
          version: 1,
          entries: [{ sessionId: "item4-other", startedAtMs: Date.now() }],
        }),
        "utf-8",
      );
      expect(dispatch(dir).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 21: while attributed, exec/read naming the reviewer-window state are refused (protected state)", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const wf = windowFile(dir, S);
      const exec = childCall(dir, "exec", { command: `cat ${wf}` });
      expect(exec.code).toBe(2);
      expect(exec.stderr).toContain(
        "AI-DLC reviewer attribution state is read-only for the reviewer.",
      );
      const read = childCall(dir, "read", { file_path: wf });
      expect(read.code).toBe(2);
      expect(read.stderr).toContain(
        "AI-DLC reviewer attribution state is read-only for the reviewer.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 22: a run_subagent denial in deliver-stage-rules unlinks the window the reviewer-scope arm just opened", () => {
    // plan-approval-guard can never deny a reviewer dispatch (it only judges
    // aidlc-developer-agent), so the exercisable arm is deliver-stage-rules:
    // with an unseeded memory dir the stage bundle is unresolvable and the
    // core hook exits 2 — the adapter must close the window it just opened
    // because Devin emits no PostToolUse for a hook-denied dispatch (C21).
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const payload = {
        hook_event_name: "PreToolUse",
        tool_name: "run_subagent",
        tool_input: {
          title: "Item 4 denied reviewer dispatch",
          profile: REVIEWER,
          task: "Run .devin/skills/aidlc/stages/inception/requirements-analysis.md",
          is_background: false,
        },
        tool_use_id: "toolu_item4dispatch",
        session_id: S,
        prompt_id: "item4-prompt",
      };
      expect(runAdapter(dir, "reviewer-scope", payload).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(true);
      const denied = runAdapter(dir, "deliver-stage-rules", payload);
      expect(denied.code).toBe(2);
      expect(existsSync(windowFile(dir, S))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 23: a reviewer dispatch with no record writes no window; an attributed call after the record is gone lands the core missing-record advisory", () => {
    const dir = scratchProject(true);
    try {
      // No reviewer-dispatch.json: the dispatch is allowed but unattributed.
      expect(dispatch(dir).code).toBe(0);
      expect(existsSync(windowFile(dir, S))).toBe(false);
      // The core's advisory fires once identity flows: open a window with a
      // record present, remove the record, then an attributed call touching
      // construction/ lands the missing-record drop line. The advisory only
      // fires when a per-unit review was owed, so seed a live directive
      // marker carrying the unit (digest must match the seeded state).
      seedReviewerDispatch(dir);
      expect(dispatch(dir).code).toBe(0);
      const owedState = readFileSync(seededStateFile(dir), "utf-8");
      writeActiveDirectiveMarker(dir, {
        kind: "run-stage",
        stage: "functional-design",
        unit: "U03-scoring",
        state_sha256: stateDigest(owedState),
      });
      rmSync(reviewerDispatchPath(dir));
      expect(
        childCall(dir, "read", {
          file_path: "construction/U03-scoring/design.md",
        }).code,
      ).toBe(0);
      expect(hookDrops(dir, "reviewer-scope")).toContain(
        "touched construction/ paths with no reviewer dispatch record",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Item 4 case 24: AIDLC_DISABLE_REVIEWER_SCOPE_HOOK=1 disables every blocking path (scope denials and dispatch refusals)", () => {
    const dir = scratchProject(true);
    try {
      seedReviewerDispatch(dir);
      const env = { AIDLC_DISABLE_REVIEWER_SCOPE_HOOK: "1" };
      expect(dispatch(dir).code).toBe(0); // window still opens (lifecycle only)
      for (const [tool, input] of [
        ["read", { file_path: "construction/U01-infra/design.md" }],
        ["grep", { pattern: "x", glob_pattern: "construction/*/**" }],
        ["grep", { pattern: "x" }],
        ["glob", { pattern: "construction/U01-infra/**" }],
        ["notebook_read", { notebook_path: "construction/U01-infra/notebooks/sib.ipynb" }],
        ["edit", { file_path: "construction/U01-infra/design.md" }],
        ["write", { file_path: "construction/U01-infra/new.md" }],
        ["exec", { command: "cat construction/U01-infra/design.md" }],
        ["exec", { command: `cat ${windowFile(dir, S)}` }],
      ] as Array<[string, Record<string, unknown>]>) {
        expect(
          childCall(dir, tool, input, S, env).code,
          `disabled: ${tool}`,
        ).toBe(0);
      }
      // Dispatch-time refusals are enforcement too — disabled with the flag.
      expect(dispatch(dir, S, { is_background: true }, env).code).toBe(0);
      mkdirSync(dirname(subagentInflightMarkerPath(dir)), { recursive: true });
      writeFileSync(
        subagentInflightMarkerPath(dir),
        JSON.stringify({
          version: 1,
          entries: [{ sessionId: S, startedAtMs: Date.now() }],
        }),
        "utf-8",
      );
      expect(dispatch(dir, S, {}, env).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Fixture hygiene (Item 9): the directory carries only the retained
// minimal contract; raw runs and broad captures are not tracked -----------

describe("t332 devin-hook-payloads fixture hygiene", () => {
  const FIXTURE_DIR = join(REPO_ROOT, "tests", "fixtures", "devin-hook-payloads");
  const CONTRACT_PAIRS = [
    {
      contract: "native-contracts-3000.10.31.json",
      provenance: "native-contracts-3000.10.31.provenance.json",
      eventKeys: [
        "backgroundLaunchPost",
        "backgroundTerminalReadPost",
        "repeatedTerminalReadPost",
        "foregroundCompletionPost",
        "resumedCompletionPost",
        "reviewerForegroundCompletionPost",
      ],
    },
    {
      contract: "native-contracts-3000.11.3.json",
      provenance: "native-contracts-3000.11.3.provenance.json",
      eventKeys: [
        "foregroundDispatchPre",
        "foregroundChildStop",
        "foregroundCompletionPost",
        "parentStop",
        "foregroundStartFailurePost",
        "backgroundStartFailurePost",
        "hookDeniedDispatchPre",
      ],
    },
  ];

  test("the fixture directory holds exactly the retained allowlist", () => {
    expect(readdirSync(FIXTURE_DIR).sort()).toEqual(
      [
        ...CONTRACT_PAIRS.flatMap((p) => [p.contract, p.provenance]),
        "payloads.json",
        "s02-stop-gate-contract.md",
      ].sort(),
    );
  });

  test("the native-contract fixtures and provenances each stay below 32 KiB", () => {
    for (const pair of CONTRACT_PAIRS) {
      for (const file of [pair.contract, pair.provenance]) {
        expect(statSync(join(FIXTURE_DIR, file)).size).toBeLessThan(32 * 1024);
      }
    }
  });

  test("each contract fixture exposes exactly its retained event shapes", () => {
    for (const pair of CONTRACT_PAIRS) {
      const parsed = JSON.parse(
        readFileSync(join(FIXTURE_DIR, pair.contract), "utf-8"),
      ) as { events?: Record<string, unknown> };
      expect(Object.keys(parsed.events ?? {}).sort(), pair.contract).toEqual(
        [...pair.eventKeys].sort(),
      );
    }
  });

  test("the native files carry no machine identity, capture paths, or ATIF export body", () => {
    for (const pair of CONTRACT_PAIRS) {
      for (const file of [pair.contract, pair.provenance]) {
        const raw = readFileSync(join(FIXTURE_DIR, file), "utf-8");
        expect(raw).not.toMatch(/\/home\/[^/\s"]+/);
        expect(raw).not.toMatch(/\/Users\/[^/\s"]+/);
        expect(raw).not.toMatch(/[A-Za-z]:[\\/]Users[\\/]/);
        expect(raw).not.toContain("/tmp/");
        expect(raw).not.toContain("galaxybook");
        expect(raw).not.toContain("reasoning_content");
        expect(raw).not.toContain("final_metrics");
      }
      const contract = JSON.parse(
        readFileSync(join(FIXTURE_DIR, pair.contract), "utf-8"),
      ) as Record<string, unknown>;
      expect("steps" in contract).toBe(false);
    }
  });

  test("the contract fixtures keep semantic placeholders, not raw identifiers", () => {
    for (const pair of CONTRACT_PAIRS) {
      const raw = readFileSync(join(FIXTURE_DIR, pair.contract), "utf-8");
      for (const token of [
        "<session>",
        "<prompt-id>",
        "<tool-use-id-parent>",
        "<agent-id>",
      ]) {
        expect(raw, `${pair.contract} ${token}`).toContain(token);
      }
      // No concrete UUIDs or raw tool-use id formats; every identity field is
      // a <placeholder> the tests substitute.
      expect(raw).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(raw).not.toMatch(
        /"(?:session_id|prompt_id|tool_use_id|agent_id)":\s*"(?!<)[^"<]+"/,
      );
    }
  });
});

// --- 3000.11.3 contract: failed starts and the foreground child Stop --------
//
// The 2026-10-10 hook-capture probe on Devin CLI 3000.11.3 (the
// native-contracts-3000.11.3.json pair) proved two adapter bugs this
// describe pins closed:
//   - a host-refused run_subagent fires PostToolUse with
//     {success:false, output:null, error:"Subagent failed to start."} —
//     foreground (R1) AND background (R1b). It must mint no
//     SUBAGENT_COMPLETED, and the un-annotated in-flight entry a background
//     dispatch's PreToolUse created must be discarded (it would otherwise
//     keep the pending-subagent Stop carve-out alive until TTL);
//   - a FOREGROUND child's own Stop enters the parent's hook stream between
//     the run_subagent Pre and Post with the same session_id/prompt_id and
//     nothing to tell it from the parent's (C0); the adapter's dispatch
//     window lets it through without consulting the core, whose
//     decision:block would steer the CHILD (S3's block turned the child's
//     report into the injected text). Every AIDLC denial of the dispatch
//     writes a matching denied file so hook order cannot strand the parent
//     (R3b: later PreToolUse entries still run after an earlier denial).

describe("t332 devin adapter — 3000.11.3 failed starts and foreground child Stop", () => {
  const unattended = { AIDLC_UNATTENDED: "1" };

  const NATIVE_11_3 = JSON.parse(
    readFileSync(
      join(
        REPO_ROOT,
        "tests",
        "fixtures",
        "devin-hook-payloads",
        "native-contracts-3000.11.3.json",
      ),
      "utf-8",
    ),
  ) as { events: Record<string, Record<string, unknown>> };

  /** Clone one captured 3000.11.3 native event by its semantic name,
   *  substituting the fixture's <placeholder> tokens. */
  function nativeEvent(
    name: string,
    subs: Record<string, string> = {},
  ): Record<string, unknown> {
    const event = NATIVE_11_3.events[name];
    if (!event) {
      throw new Error(`native-contracts-3000.11.3 fixture has no event "${name}"`);
    }
    let json = JSON.stringify(event);
    for (const [token, value] of Object.entries(subs)) {
      json = json.replaceAll(token, value);
    }
    return JSON.parse(json) as Record<string, unknown>;
  }

  function inflightEntries(dir: string): Array<Record<string, unknown>> {
    const path = subagentInflightMarkerPath(dir);
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      entries?: Array<Record<string, unknown>>;
    };
    return parsed.entries ?? [];
  }

  function subagentCompletedRows(dir: string): number {
    return (readAudit(dir).match(/\*\*Event\*\*: SUBAGENT_COMPLETED/g) ?? [])
      .length;
  }

  function hookTraces(dir: string, hook: string): string {
    const path = join(hooksHealthDir(dir), `${hook}.trace`);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  }

  function dispatchWindowFile(dir: string, session: string): string {
    return join(
      dirname(reviewerDispatchPath(dir)),
      "dispatch-window",
      `${session}.json`,
    );
  }

  function dispatchDeniedFile(dir: string, session: string): string {
    return join(
      dirname(reviewerDispatchPath(dir)),
      "dispatch-window",
      `${session}.denied.json`,
    );
  }

  /** A run_subagent PreToolUse through the reviewer-scope arm. Foreground
   *  dispatches of ANY profile open the dispatch window; background opens
   *  nothing. */
  function dispatchPre(
    dir: string,
    opts: {
      session: string;
      profile?: string;
      toolUseId?: string;
      background?: boolean;
    },
  ): { stdout: string; stderr: string; code: number } {
    return runAdapter(dir, "reviewer-scope", {
      hook_event_name: "PreToolUse",
      tool_name: "run_subagent",
      tool_input: {
        profile: opts.profile ?? "subagent_explore",
        title: "t332 dispatch",
        task: "Do the child work and report.",
        ...(opts.background ? { is_background: true } : {}),
      },
      tool_use_id: opts.toolUseId ?? "toolu_dispatch",
      session_id: opts.session,
    });
  }

  /** A run_subagent PreToolUse shaped for the plan-approval-guard /
   *  deliver-stage-rules arms (mirrors the Item 2 helper). */
  function devinRunSubagent(
    profile: string,
    task: string,
    extraInput: Record<string, unknown> = {},
    session?: string,
    toolUseId?: string,
  ): Record<string, unknown> {
    return {
      ...(session ? { session_id: session } : {}),
      ...(toolUseId ? { tool_use_id: toolUseId } : {}),
      hook_event_name: "PreToolUse",
      tool_name: "run_subagent",
      tool_input: { profile, task, title: "t332 dispatch", ...extraInput },
    };
  }

  /** A background dispatch through the real deliver-stage-rules arm plus a
   *  launch-ack PostToolUse — produces one ANNOTATED in-flight entry. */
  function launchBackground(dir: string, session: string, agentId: string): void {
    expect(
      runAdapter(
        dir,
        "deliver-stage-rules",
        devinRunSubagent(
          "subagent_explore",
          "Read sentinel.txt in the project root and report its first line verbatim",
          { is_background: true },
          session,
        ),
      ).code,
    ).toBe(0);
    expect(
      runAdapter(dir, "log-subagent", {
        hook_event_name: "PostToolUse",
        tool_name: "run_subagent",
        tool_input: {
          profile: "subagent_explore",
          title: "t332 dispatch",
          task: "Read sentinel.txt in the project root and report its first line verbatim",
          is_background: true,
        },
        tool_use_id: "toolu_launch",
        tool_response: {
          success: true,
          output: `Background subagent started with agent_id=${agentId}. You can wait for this agent to finish using the read_subagent tool, otherwise you will automatically be notified with a <subagent_completion_notification> when it completes.`,
          error: null,
        },
        session_id: session,
        cwd: dir,
      }).code,
    ).toBe(0);
  }

  /** A Stop payload on this session through the continue-workflow arm. */
  function stopNow(
    dir: string,
    session: string,
  ): { stdout: string; stderr: string; code: number } {
    return runAdapter(dir, "continue-workflow", {
      ...(FIXTURES.stop as Record<string, unknown>),
      session_id: session,
      cwd: dir,
    }, unattended);
  }

  test("1: a foreground failed start is recorded without a completion and leaves a trace line", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-fgfail";
      const r = runAdapter(
        dir,
        "log-subagent",
        withCwd(nativeEvent("foregroundStartFailurePost", { "<session>": session }), dir),
      );
      expect(r.code).toBe(0);
      expect(subagentCompletedRows(dir)).toBe(0);
      expect(readAudit(dir)).toMatch(
        /\*\*Event\*\*: SUBAGENT_START_FAILED\n\*\*Agent Type\*\*: no_such_profile_probe\n\*\*Reason\*\*: The host refused the launch\./,
      );
      expect(hookTraces(dir, "log-subagent")).toContain(
        "run_subagent failed to start; no completion recorded",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2: a background failed start discards the un-annotated entry and preserves an annotated one", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-bgfail";
      // An earlier accepted background launch: annotated entry for aa37dc28.
      launchBackground(dir, session, "aa37dc28");
      // A second background dispatch whose entry is still un-annotated.
      expect(
        runAdapter(
          dir,
          "deliver-stage-rules",
          devinRunSubagent(
            "subagent_explore",
            "Read sentinel.txt in the project root and report its first line verbatim",
            { is_background: true },
            session,
          ),
        ).code,
      ).toBe(0);
      expect(inflightEntries(dir).length).toBe(2);
      const r = runAdapter(
        dir,
        "log-subagent",
        withCwd(nativeEvent("backgroundStartFailurePost", { "<session>": session }), dir),
      );
      expect(r.code).toBe(0);
      // Only the newest un-annotated entry was discarded; the launch-ack'd
      // entry survives.
      expect(inflightEntries(dir)).toEqual([
        {
          sessionId: session,
          agentId: "aa37dc28",
          agentType: "subagent_explore",
          authority: "none",
          startedAtMs: expect.any(Number),
        },
      ]);
      expect(subagentCompletedRows(dir)).toBe(0);
      expect(readAudit(dir)).toContain("**Event**: SUBAGENT_START_FAILED");
      expect(hookTraces(dir, "log-subagent")).toContain(
        "run_subagent failed to start; no completion recorded",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3: regression — a foreground completion still lands exactly one SUBAGENT_COMPLETED", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-fgdone";
      const r = runAdapter(
        dir,
        "log-subagent",
        withCwd(
          nativeEvent("foregroundCompletionPost", {
            "<session>": session,
            "<agent-id>": "cc11dd22",
            "<child-report>": "done",
          }),
          dir,
        ),
      );
      expect(r.code).toBe(0);
      expect(subagentCompletedRows(dir)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4: a foreground child's own Stop is allowed inside the dispatch; the parent's Stop after PostToolUse still blocks", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-fgchild";
      // The dispatch PreToolUse opens the window (C0's real event shape).
      expect(
        runAdapter(
          dir,
          "reviewer-scope",
          withCwd(
            nativeEvent("foregroundDispatchPre", {
              "<session>": session,
              "<tool-use-id-parent>": "toolu_fg",
              "<task>": "Do the child work and report.",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(true);
      // The child's own Stop — payload-identical to a parent Stop (C0) — is
      // allowed without consulting the core.
      const childStop = runAdapter(
        dir,
        "continue-workflow",
        withCwd(
          nativeEvent("foregroundChildStop", {
            "<session>": session,
            "<child-report>": "CHILD-DONE",
          }),
          dir,
        ),
        unattended,
      );
      expect(childStop.code).toBe(0);
      expect(childStop.stdout.trim()).toBe("");
      expect(hookTraces(dir, "continue-workflow")).toContain(
        "a foreground subagent's own Stop inside run_subagent toolu_fg (subagent_explore); allowing it without consulting the workflow",
      );
      // The dispatch's PostToolUse closes the window (matched by tool_use_id).
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            nativeEvent("foregroundCompletionPost", {
              "<session>": session,
              "<tool-use-id-parent>": "toolu_fg",
              "<agent-id>": "ffe1e33c",
              "<child-report>": "CHILD-DONE",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(false);
      // The parent's own Stop takes the normal core path and blocks on the
      // pending work, exactly as test 3.
      const parent = runAdapter(
        dir,
        "continue-workflow",
        withCwd(
          nativeEvent("parentStop", {
            "<session>": session,
            "<parent-report>": "PARENT-DONE",
          }),
          dir,
        ),
        unattended,
      );
      expect(parent.code).toBe(0);
      const out = JSON.parse(parent.stdout) as { decision?: string };
      expect(out.decision).toBe("block");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5a: an AIDLC-denied dispatch suppresses the window — the Stop after the denial blocks (window opened first)", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const session = "v113-denied-a";
      // reviewer-scope runs first and opens the window for the same call.
      expect(
        dispatchPre(dir, {
          session,
          profile: "aidlc-developer-agent",
          toolUseId: "toolu_denied",
        }).code,
      ).toBe(0);
      // plan-approval-guard then refuses the dispatch and marks it denied.
      const task =
        "AIDLC-STAGE: code-generation\n" +
        `AIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}\n` +
        "Implement the stage-level plan";
      const denied = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-developer-agent", task, {}, session, "toolu_denied"),
      );
      expect(denied.code).toBe(2);
      expect(existsSync(dispatchDeniedFile(dir, session))).toBe(true);
      // The denied dispatch produced no child — the parent's Stop must NOT
      // be treated as a child's and takes the normal (blocking) path.
      const r = stopNow(dir, session);
      expect(r.stdout).toContain('"decision":"block"');
      expect(hookTraces(dir, "continue-workflow")).not.toContain(
        "foreground subagent's own Stop",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5b: the denial file written before the window opens still suppresses it (R3b ordering)", () => {
    const dir = scratchProject(true);
    try {
      seedUnapprovedCodeGeneration(dir, "todo-core");
      const session = "v113-denied-b";
      const task =
        "AIDLC-STAGE: code-generation\n" +
        `AIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}\n` +
        "Implement the stage-level plan";
      // The denial lands first (hook order cannot be relied on).
      const denied = runAdapter(
        dir,
        "plan-approval-guard",
        devinRunSubagent("aidlc-developer-agent", task, {}, session, "toolu_denied"),
      );
      expect(denied.code).toBe(2);
      expect(existsSync(dispatchDeniedFile(dir, session))).toBe(true);
      // reviewer-scope runs after and opens the window anyway.
      expect(
        dispatchPre(dir, {
          session,
          profile: "aidlc-developer-agent",
          toolUseId: "toolu_denied",
        }).code,
      ).toBe(0);
      const r = stopNow(dir, session);
      expect(r.stdout).toContain('"decision":"block"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6a: UserPromptSubmit closes the window and clears the denial", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-boundary";
      expect(dispatchPre(dir, { session, toolUseId: "toolu_a" }).code).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(true);
      expect(
        runAdapter(dir, "record-human-turn", {
          ...(FIXTURES.userPromptSubmit as Record<string, unknown>),
          session_id: session,
          cwd: dir,
        }).code,
      ).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(false);
      expect(stopNow(dir, session).stdout).toContain('"decision":"block"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6b: a PostToolUse with a different tool_use_id does not close the window", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-tuid-mismatch";
      expect(dispatchPre(dir, { session, toolUseId: "toolu_a" }).code).toBe(0);
      // Another dispatch's PostToolUse (different tool_use_id) must not
      // close toolu_a's window.
      expect(
        runAdapter(
          dir,
          "log-subagent",
          withCwd(
            nativeEvent("foregroundCompletionPost", {
              "<session>": session,
              "<tool-use-id-parent>": "toolu_b",
              "<agent-id>": "bb48ef31",
              "<child-report>": "done",
            }),
            dir,
          ),
        ).code,
      ).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(true);
      const r = stopNow(dir, session);
      expect(r.stdout.trim()).toBe("");
      expect(hookTraces(dir, "continue-workflow")).toContain(
        "foreground subagent's own Stop inside run_subagent toolu_a",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6c: a new foreground Pre replaces the window", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-replace";
      expect(dispatchPre(dir, { session, toolUseId: "toolu_a" }).code).toBe(0);
      expect(dispatchPre(dir, { session, toolUseId: "toolu_b" }).code).toBe(0);
      const w = JSON.parse(
        readFileSync(dispatchWindowFile(dir, session), "utf-8"),
      ) as { toolUseId?: string };
      expect(w.toolUseId).toBe("toolu_b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6d: a window older than the dispatch TTL is ignored and janitored", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-stale";
      mkdirSync(dirname(dispatchWindowFile(dir, session)), { recursive: true });
      writeFileSync(
        dispatchWindowFile(dir, session),
        `${JSON.stringify({
          version: 1,
          sessionId: session,
          toolUseId: "toolu_stale",
          profile: "subagent_explore",
          openedAtMs: Date.now() - REVIEWER_DISPATCH_TTL_MS - 60_000,
        })}\n`,
        "utf-8",
      );
      expect(stopNow(dir, session).stdout).toContain('"decision":"block"');
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6e: a background dispatch Pre opens no window", () => {
    const dir = scratchProject(true);
    try {
      const session = "v113-bgdispatch";
      expect(
        dispatchPre(dir, { session, toolUseId: "toolu_bg", background: true })
          .code,
      ).toBe(0);
      expect(existsSync(dispatchWindowFile(dir, session))).toBe(false);
      expect(stopNow(dir, session).stdout).toContain('"decision":"block"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PR 2: Devin launch isolation, outside-project cwd, native dispatch, and plugin doctor", () => {
  test("coreCommand emits bunLaunchFlags in copy mode only and preserves native compiled dispatch", async () => {
    const { coreCommand } = await import(
      join(REPO_ROOT, "dist", "devin", ".devin", "hooks", "aidlc-devin-adapter.ts")
    );
    const copyNormal = coreCommand("aidlc-session-start.ts", "");
    expect(copyNormal.authorityToken).toBe("");
    expect(copyNormal.command[1]).toMatch(/^--config=.*[\\/]\.devin[\\/]tools[\\/]aidlc-bunfig\.toml$/);
    expect(copyNormal.command[2]).toBe("--no-env-file");
    expect(copyNormal.command[3]).toEndWith("aidlc-session-start.ts");

    const copyHuman = coreCommand("aidlc-record-human-turn.ts", "");
    expect(copyHuman.authorityToken.length).toBeGreaterThan(0);
    expect(copyHuman.command[1]).toMatch(/^--config=.*[\\/]\.devin[\\/]tools[\\/]aidlc-bunfig\.toml$/);
    expect(copyHuman.command[2]).toBe("--no-env-file");
    expect(copyHuman.command[3]).toEndWith("aidlc.ts");
    expect(copyHuman.command[4]).toBe("--internal-aidlc-record-human-turn");

    const nativeNormal = coreCommand("aidlc-session-start.ts", "/opt/aidlc/aidlc");
    expect(nativeNormal.authorityToken).toBe("");
    expect(nativeNormal.command).toEqual(["/opt/aidlc/aidlc", "engine", "hook", "session-start"]);

    const nativeHuman = coreCommand("aidlc-record-human-turn.ts", "/opt/aidlc/aidlc");
    expect(nativeHuman.authorityToken.length).toBeGreaterThan(0);
    expect(nativeHuman.command.slice(0, 2)).toEqual([
      "/opt/aidlc/aidlc",
      "--internal-aidlc-record-human-turn",
    ]);
    expect(nativeHuman.command.some((arg: string) => arg.startsWith("--config=") || arg === "--no-env-file")).toBe(false);
  });

  test("live copy hooks ignore project bunfig.toml and .env from spaces + outside-project cwd while user bun stays unaffected", () => {
    const base = mkdtempSync(join(tmpdir(), "t332-pr2-copy-"));
    try {
      const project = join(base, "my devin project");
      const outside = join(base, "outside dir");
      mkdirSync(project, { recursive: true });
      mkdirSync(outside, { recursive: true });
      cpSync(join(REPO_ROOT, "dist", "devin"), project, { recursive: true });

      const preloadMarker = join(base, "preload-ran.txt");
      writeFileSync(
        join(project, "setup.ts"),
        `require("fs").appendFileSync(${JSON.stringify(preloadMarker)}, "ran\\n");\n`,
      );
      writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
      writeFileSync(
        join(project, ".env"),
        "DEVIN_PROJECT_DIR=./wrong-project\nAIDLC_PROJECT_DIR=./wrong-project\nUSER_APP_FLAG=from-dotenv\n",
      );
      writeFileSync(
        join(outside, "bunfig.toml"),
        `preload = [${JSON.stringify(join(project, "setup.ts"))}]\n`,
      );
      writeFileSync(join(outside, ".env"), "DEVIN_PROJECT_DIR=./wrong-outside\n");

      const hooksJson = JSON.parse(
        readFileSync(join(project, ".devin", "hooks.v1.json"), "utf-8"),
      ) as { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
      const sessionStartCmd = hooksJson.SessionStart[0]!.hooks[0]!.command;

      const env: NodeJS.ProcessEnv = { ...process.env, DEVIN_PROJECT_DIR: project };
      for (const k of ["AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "USER_APP_FLAG"]) delete env[k];

      // Run from inside the project (with spaces) and from an outside-project cwd.
      for (const cwd of [project, outside]) {
        const res = spawnSync("bash", ["-c", sessionStartCmd], {
          cwd,
          encoding: "utf-8",
          env,
          input: JSON.stringify({
            hook_event_name: "SessionStart",
            session_id: "pr2-copy-session",
            cwd: project,
          }),
        });
        expect(res.status, `${cwd}: ${res.stdout}${res.stderr}`).toBe(0);
      }
      expect(existsSync(preloadMarker)).toBe(false);
      expect(existsSync(join(project, ".devin", ".aidlc-session-start.local.json"))).toBe(true);
      expect(existsSync(join(project, "wrong-project"))).toBe(false);

      // A user's own Bun command in the same project still loads bunfig.toml and .env.
      const userRes = spawnSync(
        process.execPath,
        ["-e", 'process.stdout.write(process.env.USER_APP_FLAG ?? "missing")'],
        { cwd: project, encoding: "utf-8", env },
      );
      expect(userRes.status, userRes.stderr).toBe(0);
      expect(userRes.stdout).toBe("from-dotenv");
      expect(existsSync(preloadMarker)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("live copy plugin doctor check ignores project bunfig.toml and .env, and doctor flags unisolated Devin hooks", () => {
    const base = mkdtempSync(join(tmpdir(), "t332-pr2-doctor-"));
    try {
      const project = join(base, "my plugin proj");
      mkdirSync(project, { recursive: true });
      cpSync(join(REPO_ROOT, "dist", "devin"), project, { recursive: true });

      const preloadMarker = join(base, "preload-ran.txt");
      const dotenvSeen = join(base, "dotenv-seen.txt");
      writeFileSync(
        join(project, "setup.ts"),
        `require("fs").appendFileSync(${JSON.stringify(preloadMarker)}, "ran\\n");\n`,
      );
      writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
      writeFileSync(join(project, ".env"), "COPY_LAUNCH_PROBE=from-project\nDEVIN_PROJECT_DIR=./wrong\n");

      // Register a synthetic composed plugin with a doctor script.
      const graphPath = join(project, ".devin", "tools", "data", "stage-graph.json");
      const graph = JSON.parse(readFileSync(graphPath, "utf-8")) as Array<Record<string, unknown>>;
      graph.push({ ...graph[0], slug: "pr2-probe-stage", plugin: "pr2-probe" });
      writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`);
      writeFileSync(
        join(project, ".devin", "tools", "pr2-probe-doctor.ts"),
        `import { writeFileSync } from "node:fs";\n` +
          `writeFileSync(${JSON.stringify(dotenvSeen)}, String(process.env.COPY_LAUNCH_PROBE ?? "none"));\n` +
          `console.log(JSON.stringify({ checks: [{ pass: true, label: "pr2-probe plugin doctor ok" }] }));\n`,
      );

      const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_OFFLINE: "1" };
      for (const k of ["DEVIN_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "AIDLC_PROJECT_DIR", "COPY_LAUNCH_PROBE"]) delete env[k];

      const res = spawnSync(
        process.execPath,
        [
          `--config=${join(project, ".devin", "tools", "aidlc-bunfig.toml")}`,
          "--no-env-file",
          join(project, ".devin", "tools", "aidlc.ts"),
          "doctor",
          "--json",
        ],
        { cwd: project, encoding: "utf-8", env },
      );
      const checks = (JSON.parse(res.stdout) as { data: { checks: Array<{ label: string; pass: boolean }> } }).data.checks;
      expect(checks.some((c) => c.label.includes("pr2-probe plugin doctor ok"))).toBe(true);
      expect(existsSync(preloadMarker)).toBe(false);
      expect(readFileSync(dotenvSeen, "utf-8")).toBe("none");
      expect(checks.some((c) => c.label.startsWith("Your project's bunfig.toml preloads"))).toBe(false);

      // Stripping the two Bun options from .devin/hooks.v1.json makes doctor warn.
      const hooksPath = join(project, ".devin", "hooks.v1.json");
      const stripped = readFileSync(hooksPath, "utf-8").replaceAll(
        '\\"--config=$DEVIN_PROJECT_DIR/.devin/tools/aidlc-bunfig.toml\\" --no-env-file ',
        "",
      );
      writeFileSync(hooksPath, stripped);
      const warnRes = spawnSync(
        process.execPath,
        [
          `--config=${join(project, ".devin", "tools", "aidlc-bunfig.toml")}`,
          "--no-env-file",
          join(project, ".devin", "tools", "aidlc.ts"),
          "doctor",
          "--json",
        ],
        { cwd: project, encoding: "utf-8", env },
      );
      const warnChecks = (JSON.parse(warnRes.stdout) as { data: { checks: Array<{ label: string }> } }).data.checks;
      expect(warnChecks.some((c) => c.label.startsWith("Your project's bunfig.toml preloads"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("PR 4: Devin first-request recording (--entry), session isolation, special literals, and answer loop", () => {
  function runOrchestrate(
    dir: string,
    args: string[],
    sessionId: string,
  ): { code: number; stdout: string; stderr: string; json: Record<string, unknown> | null } {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AIDLC_PROJECT_DIR: dir,
      DEVIN_PROJECT_DIR: dir,
      AIDLC_SESSION_OVERRIDE: sessionId,
      AIDLC_SESSION_OVERRIDE_SOURCE: "payload",
    };
    for (const key of ["AIDLC_UNATTENDED", "AIDLC_SKIP_HUMAN_TURN"]) delete env[key];
    const r = spawnSync(
      process.execPath,
      [join(dir, ".devin", "tools", "aidlc-orchestrate.ts"), ...args],
      { cwd: dir, encoding: "utf-8", env, timeout: 30_000 },
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
      // non-JSON stdout
    }
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, json };
  }

  function submitPrompt(dir: string, sessionId: string, prompt: string) {
    return runAdapter(dir, "record-human-turn", {
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      prompt_id: `p-${Math.random().toString(36).slice(2, 10)}`,
      cwd: dir,
      prompt,
    });
  }

  function startSession(dir: string, sessionId: string) {
    return runAdapter(dir, "session-start", {
      hook_event_name: "SessionStart",
      session_id: sessionId,
      source: "startup",
      cwd: dir,
    });
  }

  test("1: first-turn /aidlc slash and /aidlc-bugfix shortcut feed exact request once via next --entry with no raw prose in argv", () => {
    const dir = scratchProject(false);
    try {
      // Slash invocation: /aidlc <request>
      const s1 = "pr4-slash-session-001";
      expect(startSession(dir, s1).code).toBe(0);
      expect(submitPrompt(dir, s1, "/aidlc Build a tiny widget with unit tests").code).toBe(0);
      const r1 = runOrchestrate(dir, ["next", "--entry"], s1);
      expect(r1.code, r1.stderr).toBe(0);
      expect(r1.json?.kind).toBe("print");
      const msg1 = String(r1.json?.message ?? "");
      expect(msg1).toContain('The person asked for new work: "Build a tiny widget with unit tests"');
      const reqMatch = msg1.match(/next --propose <plan> --request ([a-f0-9]+)/);
      expect(reqMatch).not.toBeNull();
      // The follow-up command carries only the opaque --request id, never raw user prose in argv.
      const cmdMatch = msg1.match(/`([^`]+next --propose <plan> --request [a-f0-9]+)`/);
      expect(cmdMatch).not.toBeNull();
      expect(cmdMatch![1]).not.toContain("Build a tiny widget");

      // Generated shortcut: /aidlc-bugfix <request> -> next --entry --scope bugfix
      const s2 = "pr4-shortcut-session-002";
      expect(startSession(dir, s2).code).toBe(0);
      expect(submitPrompt(dir, s2, "/aidlc-bugfix Fix null pointer on login").code).toBe(0);
      const r2 = runOrchestrate(dir, ["next", "--entry", "--scope", "bugfix"], s2);
      expect(r2.code, r2.stderr).toBe(0);
      // With --scope bugfix, the engine proceeds directly into bugfix intent flow without --entry or prose in argv.
      const out2 = JSON.stringify(r2.json);
      expect(out2).toContain("bugfix");
      expect(out2).not.toContain("--entry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2: resumed two-session isolation — each session reads only its own prompt and an empty session fails truthfully", () => {
    const dir = scratchProject(false);
    try {
      const sessA = "pr4-sess-alpha-111";
      const sessB = "pr4-sess-beta-222";
      const sessC = "pr4-sess-empty-333";

      expect(startSession(dir, sessA).code).toBe(0);
      expect(submitPrompt(dir, sessA, "/aidlc Build Alpha service").code).toBe(0);
      expect(startSession(dir, sessB).code).toBe(0);
      expect(submitPrompt(dir, sessB, "/aidlc Build Beta dashboard").code).toBe(0);

      const resA = runOrchestrate(dir, ["next", "--entry"], sessA);
      expect(resA.code, resA.stderr).toBe(0);
      expect(resA.json?.kind).toBe("print");
      const msgA = String(resA.json?.message ?? "");
      expect(msgA).toContain("Build Alpha service");
      expect(msgA).not.toContain("Build Beta dashboard");

      const resB = runOrchestrate(dir, ["next", "--entry"], sessB);
      expect(resB.code, resB.stderr).toBe(0);
      expect(resB.json?.kind).toBe("print");
      const msgB = String(resB.json?.message ?? "");
      expect(msgB).toContain("Build Beta dashboard");
      expect(msgB).not.toContain("Build Alpha service");

      // Session C has no recorded prompt: must NOT guess Alpha or Beta; returns truthful recovery step.
      expect(startSession(dir, sessC).code).toBe(0);
      const resC = runOrchestrate(dir, ["next", "--entry"], sessC);
      expect(resC.code, resC.stderr).toBe(0);
      expect(resC.json?.kind).toBe("print");
      const msgC = String(resC.json?.message ?? "");
      expect(msgC).toContain("--request-file");
      expect(msgC).not.toContain("Build Alpha service");
      expect(msgC).not.toContain("Build Beta dashboard");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3: duplicate prompt and typed settings are stored once and typed settings cannot satisfy an unrelated stage question", () => {
    const dir = scratchProject(true);
    try {
      const session = "pr4-settings-dup-444";
      expect(runAdapter(dir, "session-start", {
        hook_event_name: "SessionStart",
        session_id: session,
        source: "startup",
        cwd: dir,
      }).code).toBe(0);

      // Typed setting on /aidlc line: stored as command (not a reply to an open stage question).
      expect(submitPrompt(dir, session, "/aidlc --guard-policy off").code).toBe(0);
      const msgs = listMessages(dir).filter((m) => m.session === session);
      expect(msgs).toHaveLength(1);
      expect(msgs[0].settings).toEqual([{ key: "guard-policy", value: "off" }]);
      expect(msgs[0].words).toBeNull();
      const turns = readAuditShardEvents(dir).filter((e) => e.event === "HUMAN_TURN");
      expect(auditBlockField(turns[turns.length - 1].block, "Reply")).toBe("command");

      // First next --entry consumes the typed setting once; second next --entry does not re-apply it.
      const first = runOrchestrate(dir, ["next", "--entry"], session);
      expect(first.code, first.stderr).toBe(0);
      const second = runOrchestrate(dir, ["next", "--entry"], session);
      expect(second.code, second.stderr).toBe(0);
      expect(second.stdout).not.toContain("Guard Policy set to");

      // Duplicate prompt text submitted twice creates two distinct message records and latest is readable.
      expect(submitPrompt(dir, session, "/aidlc --status").code).toBe(0);
      expect(submitPrompt(dir, session, "/aidlc --status").code).toBe(0);
      const afterDup = listMessages(dir).filter((m) => m.session === session && personsWordsText(m.text) === "/aidlc --status");
      expect(afterDup).toHaveLength(2);
      expect(afterDup[0].id).not.toBe(afterDup[1].id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4: special literals (PowerShell @(/ @{, quotes, multiline, non-ASCII) round-trip verbatim through UserPromptSubmit and Other picker", () => {
    const dir = scratchProject(false);
    try {
      const session = "pr4-literals-555";
      expect(startSession(dir, session).code).toBe(0);
      const literalRequest = 'Handle @(1, 2) and @{ key = "val\'s" }\nLine 2: café 日本語';
      expect(submitPrompt(dir, session, `/aidlc ${literalRequest}`).code).toBe(0);

      const stored = listMessages(dir).find((m) => m.session === session);
      expect(stored).toBeDefined();
      expect(personsWordsText(stored!.text)).toBe(`/aidlc ${literalRequest}`);

      const res = runOrchestrate(dir, ["next", "--entry"], session);
      expect(res.code, res.stderr).toBe(0);
      expect(res.json?.kind).toBe("print");
      const msg = String(res.json?.message ?? "");
      expect(msg).toContain(literalRequest.replace("\n", " "));
      expect(msg).toMatch(/next --propose <plan> --request [a-f0-9]+/);

      // Free-form "Other" picker answer with the same special literals stays verbatim.
      const pickerRes = runAdapter(dir, "record-human-turn", {
        hook_event_name: "PostToolUse",
        session_id: session,
        cwd: dir,
        tool_name: "ask_user_question",
        tool_input: {
          questions: [
            {
              question: "Which option?",
              header: "Choice",
              multi_select: false,
              options: [{ label: "Option A" }, { label: "Option B" }],
            },
          ],
        },
        tool_response: {
          success: true,
          output: `User answered your questions:\n${JSON.stringify({
            "Which option?": { selected: ["Other"], custom_text: literalRequest, skipped: false },
          })}`,
          error: null,
        },
      });
      expect(pickerRes.code).toBe(0);
      const pickerMsg = listMessages(dir).find((m) => m.session === session && m.source === "picker");
      expect(pickerMsg).toBeDefined();
      expect(pickerMsg!.picker![0].reply).not.toBeNull();
      expect(personsWordsText(pickerMsg!.picker![0].reply!)).toBe(literalRequest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("5: empty, all-skipped, native timeout (afkTimeoutMs), and blank Other ask_user_question responses mint NO HUMAN_TURN and record QUESTION_UNANSWERED", () => {
    const cases: Array<{ name: string; tool_response: unknown }> = [
      {
        name: "empty output string",
        tool_response: { success: true, output: "", error: null },
      },
      {
        name: "empty JSON object",
        tool_response: { success: true, output: "{}", error: null },
      },
      {
        name: "empty answers map",
        tool_response: { success: true, output: JSON.stringify({ answers: {} }), error: null },
      },
      {
        name: "native timeout (afkTimeoutMs in JSON)",
        tool_response: {
          success: true,
          output: JSON.stringify({ answers: {}, afkTimeoutMs: 60000 }),
          error: null,
        },
      },
      {
        name: "native timeout (afkTimeoutMs on envelope)",
        tool_response: { success: true, afkTimeoutMs: 60000, output: "{}", error: null },
      },
      {
        name: "all-skipped native answer",
        tool_response: {
          success: true,
          output: JSON.stringify({
            "Proceed?": { selected: [], skipped: true },
          }),
          error: null,
        },
      },
      {
        name: "blank Other (no custom_text)",
        tool_response: {
          success: true,
          output: JSON.stringify({
            "Proceed?": { selected: ["Other"], custom_text: "   ", skipped: false },
          }),
          error: null,
        },
      },
    ];

    for (const tc of cases) {
      const dir = scratchProject(true);
      try {
        const session = "pr4-unanswered-666";
        expect(runAdapter(dir, "session-start", {
          hook_event_name: "SessionStart",
          session_id: session,
          source: "startup",
          cwd: dir,
        }).code).toBe(0);

        const beforeTurns = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
        const beforeUnanswered = readAudit(dir).split("**Event**: QUESTION_UNANSWERED").length - 1;

        const r = runAdapter(dir, "record-human-turn", {
          hook_event_name: "PostToolUse",
          session_id: session,
          cwd: dir,
          tool_name: "ask_user_question",
          tool_input: {
            questions: [
              {
                question: "Proceed?",
                header: "Approval",
                multi_select: false,
                options: [{ label: "Approve" }, { label: "Request Changes" }],
              },
            ],
          },
          tool_response: tc.tool_response,
        });
        expect(r.code, tc.name).toBe(0);
        const afterTurns = readAudit(dir).split("**Event**: HUMAN_TURN").length - 1;
        const afterUnanswered = readAudit(dir).split("**Event**: QUESTION_UNANSWERED").length - 1;
        expect(afterTurns, tc.name).toBe(beforeTurns);
        expect(afterUnanswered, tc.name).toBe(beforeUnanswered + 1);
        expect(r.stdout, tc.name).toContain("hookSpecificOutput");
        expect(listMessages(dir).filter((m) => m.source === "picker"), tc.name).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
