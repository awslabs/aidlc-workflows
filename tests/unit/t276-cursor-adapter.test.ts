// t276-cursor-adapter: pipe live-captured Cursor hook payloads through the
// authored adapter (run() export) against a seeded project and assert the
// Claude-shaped conversions on the wire.
//
// covers: hook:aidlc-record-human-turn, hook:aidlc-log-subagent
//
// The fixture corpus (tests/fixtures/cursor-hook-payloads/payloads.json) is
// field-verbatim off cursor-agent 2026.07.23 on Linux (spike 2026-07-26):
// camelCase event names, tool_name "Shell" for the shell tool, Task spawns
// carrying tool_input.subagent_type, and subagent-side calls arriving under a
// DIFFERENT conversation_id with no identity fields. The adapter's contracts
// under test:
//   - sessionStart: core additionalContext re-keys to Cursor's
//     additional_context (the live-verified injection channel).
//   - guards (preToolUse): Shell maps to Bash for the core guards; a core
//     exit-2 block converts to {"permission":"deny","agent_message"} stdout
//     JSON (exit 0) - Cursor's deny channel, NOT the Claude exit-2 contract.
//     Allow paths emit {"permission":"allow"} (failClosed IDE treats empty
//     stdout as invalid JSON and blocks; CLI treated the same silence as allow).
//   - Task spawn/completion maintains the subagent-identity ledger, so a
//     guard event from another conversation_id gets agent_type attributed
//     (the reviewer-scope bound's identity source on this harness).
//   - postToolUse Write feeds audit (ARTIFACT_*), Task feeds
//     SUBAGENT_COMPLETED, and sessionEnd infers the same terminal event for
//     Cursor's final live Task; beforeSubmitPrompt mints HUMAN_TURN.
//   - stop: a core {"decision":"block","reason"} converts to
//     {"followup_message"} (advisory nudge - Cursor stop cannot block).
//   - malformed stdin denies guards and remains advisory (empty stdout)
//     on every other target.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep, win32 } from "node:path";
import {
  auditBlockField,
  createIntent,
  getField,
  hooksHealthDir,
  readAllAuditShards,
  readAuditShardEvents,
  resolveSessionIdFromAncestry,
  setActiveIntentCursor,
  writeActiveDirectiveMarker,
  writeSessionPidEntry,
  stateDigest,
  subagentInflightMarkerPath,
} from "../../dist/cursor/.cursor/tools/aidlc-lib.ts";
import {
  createTestProject,
  FIXTURES_DIR,
  seedAidlcMemory,
  seedAuditFile,
  seededAuditShard,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const CURSOR_DIST = join(REPO_ROOT, "dist", "cursor", ".cursor");
const STATE_TOOL = join(CURSOR_DIST, "tools", "aidlc-state.ts");
const LOG_TOOL = join(CURSOR_DIST, "tools", "aidlc-log.ts");
const PAYLOADS = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "fixtures", "cursor-hook-payloads", "payloads.json"), "utf-8"),
) as Record<string, Record<string, unknown>>;

const scratch: string[] = [];

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    clearLedger(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function setCurrentStage(project: string, stage: string): void {
  const statePath = join(seededRecordDir(project), "aidlc-state.md");
  writeFileSync(
    statePath,
    readFileSync(statePath, "utf-8").replace(
      /^- \*\*Current Stage\*\*:.*$/m,
      `- **Current Stage**: ${stage}`,
    ),
  );
}

/**
 * The home `~user` names, as a shell and the adapter read it: the account's
 * /etc/passwd entry, else HOME. The two differ when HOME is an isolated test
 * home.
 */
function accountHome(user: string | undefined): string | undefined {
  if (user && process.platform !== "win32") {
    try {
      const row = readFileSync("/etc/passwd", "utf-8").split(/\r?\n/)
        .find((line) => line.split(":", 1)[0] === user);
      const home = row?.split(":")[5];
      if (home?.startsWith("/")) return home;
    } catch {
      // No account data: a shell falls back to HOME for the current user.
    }
  }
  return process.env.HOME;
}

/** A workspace-shell project with the shipped .cursor engine installed. */
function installedProject(): string {
  const root = createTestProject();
  scratch.push(root);
  cpSync(CURSOR_DIST, join(root, ".cursor"), { recursive: true });
  return root;
}

/** The adapter's project-local subagent ledger. Spawn records are `.json`;
 *  main-conversation markers are `.marker`. */
function ledgerDirFor(projectDir: string): string {
  return join(projectDir, "aidlc", ".aidlc-engine", "sessions", "cursor-subagents");
}

function ledgerFilesFor(projectDir: string, suffix = ".json"): string[] {
  const dir = ledgerDirFor(projectDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => join(dir, name));
}

function witnessFilesFor(projectDir: string): string[] {
  const dir = join(projectDir, "aidlc", ".aidlc-engine", "sessions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(
      (name) =>
        name.startsWith(".aidlc-cursor-subagent-") && name.endsWith(".json"),
    )
    .map((name) => join(dir, name));
}

function clearLedger(projectDir: string): void {
  rmSync(ledgerDirFor(projectDir), { recursive: true, force: true });
}

function withBackslashes(path: string): string {
  return path.replaceAll("/", "\\");
}

function withMixedSeparators(path: string): string {
  let useBackslash = true;
  return path.replace(/[\\/]/g, () => {
    useBackslash = !useBackslash;
    return useBackslash ? "\\" : "/";
  });
}

function payload(name: string, projectDir: string, extra: Record<string, unknown> = {}): string {
  const replacePlaceholders = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value
        .replaceAll("{{PROJECT}}", projectDir)
        .replaceAll("{{TRANSCRIPT}}", `${projectDir}/t.jsonl`);
    }
    if (Array.isArray(value)) return value.map(replacePlaceholders);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [
          key,
          replacePlaceholders(item),
        ]),
      );
    }
    return value;
  };
  return JSON.stringify({
    ...(replacePlaceholders(PAYLOADS[name]) as Record<string, unknown>),
    ...extra,
  });
}

function runAdapter(
  projectDir: string,
  target: string,
  stdin: string,
  options: {
    adapterProjectDir?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
): { stdout: string; stderr: string; code: number; pid: number } {
  if (target === "mint") {
    try {
      const record = JSON.parse(stdin) as {
        session_id?: unknown;
        conversation_id?: unknown;
      };
      const session = record.session_id ?? record.conversation_id;
      if (typeof session === "string") {
        writeSessionPidEntry(projectDir, process.pid, session);
      }
    } catch {
      // Malformed-payload cases deliberately retain no host authority.
    }
  }
  const adapterProjectDir = options.adapterProjectDir ?? projectDir;
  const env: Record<string, string | undefined> = {
    ...process.env,
    // The global and system git config point at absent files, so a developer's
    // own git settings stay out of the hooks the adapter runs.
    GIT_CONFIG_GLOBAL: join(projectDir, ".absent-global-gitconfig"),
    GIT_CONFIG_SYSTEM: join(projectDir, ".absent-system-gitconfig"),
    AIDLC_PROJECT_DIR: projectDir,
    AIDLC_HARNESS_DIR: ".cursor",
    ...options.env,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  const r = spawnSync(
    "bun",
    [join(adapterProjectDir, ".cursor", "hooks", "aidlc-cursor-adapter.ts"), target],
    {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: options.cwd ?? adapterProjectDir,
      input: stdin,
      encoding: "utf-8",
      env: env as NodeJS.ProcessEnv,
    },
  );
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? 0, pid: r.pid ?? -1 };
}

/** Cursor failClosed preToolUse requires permission JSON on allow, not silence. */
function expectAllowJson(
  r: { code: number; stdout: string },
  label?: string,
): void {
  expect(r.code, label).toBe(0);
  expect(JSON.parse(r.stdout) as { permission?: string }, label).toEqual({
    permission: "allow",
  });
}

/**
 * None of the adapter's own denies (its helper records, a helper's identity, a
 * nested Task) answered a helper's call: the checks every harness runs decide it.
 */
function expectChecksEveryHarnessRunsDecide(
  out: { permission?: string; agent_message?: string },
  label?: string,
): void {
  if (out.permission === "allow") return;
  expect(out.agent_message ?? "", label).not.toMatch(/attribution state|identity is unavailable|nested delegation/);
}

function registerTaskParent(projectDir: string): void {
  const conversation = PAYLOADS.preToolUseTask.conversation_id;
  if (typeof conversation !== "string") {
    throw new Error("preToolUseTask fixture is missing conversation_id");
  }
  runAdapter(
    projectDir,
    "session-start",
    payload("sessionStart", projectDir, {
      conversation_id: conversation,
      session_id: conversation,
    }),
  );
}

/** A chat stamped by an earlier version: its stamp stays, its binding goes. */
function unbind(projectDir: string): void {
  const sessions = join(projectDir, "aidlc", ".aidlc-engine", "sessions");
  for (const name of readdirSync(sessions)) {
    if (name.endsWith(".binding.json")) rmSync(join(sessions, name));
  }
}

/** The turns in one record's audit, read from its files, not through the lib:
 *  its readers resolve the calling process's chat, and once the startup hook
 *  has mapped this process's ancestry to the chat, a read there binds an
 *  unbound chat to the selection. */
function turns(recordDir: string): number {
  const audit = join(recordDir, "audit");
  if (!existsSync(audit)) return 0;
  return readdirSync(audit)
    .filter((name) => name.endsWith(".md"))
    .reduce(
      (count, name) => count + readFileSync(join(audit, name), "utf-8").split("**Event**: HUMAN_TURN").length - 1,
      0,
    );
}

/** The rebind lines the fixture chat's next `next` carries. */
function rebindLines(projectDir: string): string[] {
  const session = (JSON.parse(payload("beforeSubmitPrompt", projectDir)) as { conversation_id: string }).conversation_id;
  const r = spawnSync("bun", [join(projectDir, ".cursor", "tools", "aidlc-orchestrate.ts"), "next", "--project-dir", projectDir], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, AIDLC_PROJECT_DIR: projectDir, AIDLC_HARNESS_DIR: ".cursor", AIDLC_SESSION_OVERRIDE: session },
  });
  return ((JSON.parse(r.stdout) as { change_notices?: string[] }).change_notices ?? [])
    .filter((line) => line.startsWith("Another chat selected"));
}

/** Replace the core stop hook with a probe that always asks to continue. */
function installStopProbe(projectDir: string): string {
  const marker = join(projectDir, "stop-hook-ran");
  writeFileSync(
    join(projectDir, ".cursor", "hooks", "aidlc-continue-workflow.ts"),
    `await Bun.write(${JSON.stringify(marker)}, "ran");\n` +
      'console.log(JSON.stringify({ decision: "block", reason: "Continue the foreground workflow." }));\n',
  );
  return marker;
}

function activateReviewer(project: string): { record: string; dispatch: string } {
  seedStateFile(project, "state-construction.md");
  const record = seededRecordDir(project);
  clearLedger(project);
  const dispatch = join(record, ".aidlc-engine/reviewer-dispatch.json");
  mkdirSync(dirname(dispatch), { recursive: true });
  writeFileSync(
    dispatch,
    JSON.stringify({
      reviewer: "aidlc-architecture-reviewer-agent",
      stage: "functional-design",
      unit: "unit-a",
      exempt: [],
    }),
  );
  registerTaskParent(project);
  runAdapter(project, "guards", payload("preToolUseTask", project));
  return { record, dispatch };
}

function windowsAdminUnc(path: string): string {
  const normalized = win32.normalize(path);
  const parsed = win32.parse(normalized);
  if (!/^[A-Za-z]:\\$/.test(parsed.root)) {
    throw new Error(`expected a drive-qualified Windows path, got: ${path}`);
  }
  return `\\\\localhost\\${parsed.root[0]}$\\${normalized.slice(parsed.root.length)}`;
}

function windowsGitBashPath(path: string): string {
  const normalized = win32.normalize(path);
  const parsed = win32.parse(normalized);
  if (!/^[A-Za-z]:\\$/.test(parsed.root)) {
    throw new Error(`expected a drive-qualified Windows path, got: ${path}`);
  }
  return `/${parsed.root[0].toLowerCase()}/${normalized.slice(parsed.root.length).replaceAll("\\", "/")}`;
}

function withMixedUncSeparators(path: string): string {
  if (!path.startsWith("\\\\")) throw new Error(`expected UNC path, got: ${path}`);
  return `\\\\${withMixedSeparators(path.slice(2))}`;
}

function projectWithReadyReview(): { project: string; artifact: string } {
  const project = installedProject();
  seedAidlcMemory(project);
  seedStateFile(project, join(FIXTURES_DIR, "state-mid-inception.md"));
  const artifact = join(
    seededRecordDir(project),
    "inception",
    "requirements-analysis",
    "requirements.md",
  );
  mkdirSync(dirname(artifact), { recursive: true });
  writeFileSync(artifact, "# Requirements\n");
  const env = {
    ...process.env,
    AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
    AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
    AIDLC_SKIP_ARTIFACT_GUARD: "1",
  };
  const args = [
    LOG_TOOL,
    "review",
    "--stage",
    "requirements-analysis",
    "--reviewer",
    "aidlc-product-lead-agent",
    "--iteration",
    "1",
    "--project-dir",
    project,
  ];
  const request = spawnSync("bun", args, { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  if (request.status !== 0) {
    throw new Error(`review request failed: ${request.stdout}${request.stderr}`);
  }
  appendFileSync(
    artifact,
    "\n## Review\n\n" +
      "**Verdict:** READY\n" +
      "**Reviewer:** aidlc-product-lead-agent\n" +
      "**Iteration:** 1\n\n" +
      "### Findings\n\nNo blocking findings.\n",
    "utf-8",
  );
  const verdict = spawnSync("bun", [...args, "--verdict", "READY"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  if (verdict.status !== 0) {
    throw new Error(`review verdict failed: ${verdict.stdout}${verdict.stderr}`);
  }
  const gate = spawnSync(
    "bun",
    [STATE_TOOL, "gate-start", "requirements-analysis", "--project-dir", project],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  if (gate.status !== 0) throw new Error(`gate-start failed: ${gate.stdout}${gate.stderr}`);
  return { project, artifact };
}

describe("t276 cursor adapter payload conversion", () => {
  test("0: native Write, Shell, and Task paths enforce Plan Approval", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    const state = readFileSync(statePath, "utf-8").replace(
      /^- \*\*Current Stage\*\*:.*$/m,
      "- **Current Stage**: code-generation",
    );
    writeFileSync(statePath, state);
    writeActiveDirectiveMarker(proj, {
      kind: "run-stage",
      stage: "code-generation",
      state_sha256: stateDigest(state),
    });
    for (const input of [
      payload("preToolUseShell", proj, {
        tool_name: "Write",
        tool_input: { file_path: join(proj, "src", "blocked.ts") },
      }),
      payload("preToolUseShell", proj, {
        tool_input: { command: "uniq input.txt src/blocked.txt" },
      }),
      payload("preToolUseTask", proj, {
        tool_input: {
          subagent_type: "aidlc-developer-agent",
          prompt:
            "AIDLC-STAGE: code-generation\n" +
            `AIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}`,
        },
      }),
    ]) {
      const result = runAdapter(proj, "guards", input);
      expect(result.code).toBe(0);
      expect((JSON.parse(result.stdout) as { permission?: string }).permission).toBe("deny");
    }
  });

  test("0b: an edit that arrives as StrReplace(path) gets every decision and audit row Edit(file_path) gets", () => {
    const codeGeneration = (guardPolicy?: string): string => {
      const proj = installedProject();
      seedStateFile(proj, "state-construction.md");
      const statePath = join(seededRecordDir(proj), "aidlc-state.md");
      let state = readFileSync(statePath, "utf-8").replace(
        /^- \*\*Current Stage\*\*:.*$/m,
        "- **Current Stage**: code-generation",
      );
      if (guardPolicy) {
        state = state
          .replace(/^- \*\*(?:Guard Policy|Change Control)\*\*:.*\n/gm, "")
          .replace(/^(- \*\*Scope\*\*:.*)$/m, `$1\n- **Guard Policy**: ${guardPolicy}`);
      }
      writeFileSync(statePath, state);
      writeActiveDirectiveMarker(proj, {
        kind: "run-stage",
        stage: "code-generation",
        state_sha256: stateDigest(state),
      });
      return proj;
    };
    const edit = (file: string) => ({ tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" } });
    const strReplace = (file: string) => ({ tool_name: "StrReplace", tool_input: { path: file, old_string: "a", new_string: "b" } });
    // Each call gets its own project, so one refusal cannot change the next one's words.
    const guard = (
      call: (file: string) => Record<string, unknown>,
      file: (proj: string) => string,
      guardPolicy?: string,
    ): { permission?: string; agent_message?: string } => {
      const proj = codeGeneration(guardPolicy);
      const result = runAdapter(proj, "guards", payload("preToolUseWrite", proj, call(file(proj))));
      expect(result.code, result.stderr).toBe(0);
      const decision = JSON.parse(result.stdout) as { permission?: string; agent_message?: string };
      if (decision.agent_message) decision.agent_message = decision.agent_message.replaceAll(proj, "<project>");
      return decision;
    };
    const code = (proj: string) => join(proj, "src", "blocked.ts");
    const plan = (proj: string) =>
      join(seededRecordDir(proj), "construction", "code-generation", "code-generation-plan.md");

    // Code before the plan is approved: refused, with the same way on.
    const editCode = guard(edit, code);
    expect(editCode.permission).toBe("deny");
    expect(guard(strReplace, code)).toEqual(editCode);
    // The way on: the plan itself is written in the stage's own folder.
    const editPlan = guard(edit, plan);
    expect(editPlan.permission).toBe("allow");
    expect(guard(strReplace, plan)).toEqual(editPlan);
    // Guard Policy off: whatever Edit gets.
    expect(guard(strReplace, code, "off (from scope classic)")).toEqual(guard(edit, code, "off (from scope classic)"));

    // After the edit: one ARTIFACT row each.
    const artifactRows = (call: (file: string) => Record<string, unknown>): number => {
      const proj = installedProject();
      seedStateFile(proj, "state-construction.md");
      seedAuditFile(proj);
      const dir = join(seededRecordDir(proj), "construction", "functional-design");
      mkdirSync(dir, { recursive: true });
      const artifact = join(dir, "design.md");
      writeFileSync(artifact, "# design b\n");
      const rows = () =>
        (readFileSync(seededAuditShard(proj), "utf-8").match(/\*\*Event\*\*: ARTIFACT_(?:CREATED|UPDATED)/g) ?? []).length;
      const before = rows();
      const result = runAdapter(proj, "audit-and-sensors", payload("postToolUseWrite", proj, {
        ...call(artifact),
        tool_output: "ok",
      }));
      expect(result.code, result.stderr).toBe(0);
      return rows() - before;
    };
    expect(artifactRows(edit)).toBe(1);
    expect(artifactRows(strReplace)).toBe(1);
  });

  test("1: sessionStart re-keys core additionalContext to Cursor's additional_context", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const r = runAdapter(proj, "session-start", payload("sessionStart", proj));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(typeof out.additional_context).toBe("string");
    expect(out.additional_context as string).toContain("AIDLC WORKFLOW ACTIVE");
    expect(out).not.toHaveProperty("additionalContext");
    // The session start landed in the audit trail through the core hook.
    const shard = readAllAuditShards(proj);
    expect(shard).toContain("SESSION_STARTED");
  });

  test("2: sessionStart without workflow state exposes only the runtime session", () => {
    const proj = installedProject();
    const r = runAdapter(proj, "session-start", payload("sessionStart", proj));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { additional_context?: string };
    expect(out.additional_context ?? "").toContain("AIDLC Runtime Session:");
    expect(out.additional_context ?? "").not.toContain("AIDLC WORKFLOW ACTIVE");
  });

  test("3: guards convert a state-guard block to Cursor's permission-deny JSON", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    // A tool call that invokes a hook is a refusal the state guard keeps; on
    // Cursor it must arrive as deny JSON, exit 0.
    const stdin = payload("preToolUseShell", proj, {
      tool_input: { command: "bun .cursor/tools/aidlc.ts engine hook record-human-turn", cwd: "", timeout: 30000 },
    });
    const r = runAdapter(proj, "guards", stdin);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { permission?: string; agent_message?: string };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("AIDLC runtime records and hooks belong to the harness");
  });

  test("4: guards allow an ordinary shell command with permission-allow JSON", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const r = runAdapter(proj, "guards", payload("preToolUseShell", proj));
    expectAllowJson(r);
  });

  // The chats of one window share its processes, and an AI-DLC command finds
  // its chat by the nearest of them on record (this test process stands for
  // the window). A shell call of a chat names that chat there before the
  // command runs; a helper's or a background agent's names nobody.
  const FIRST_CHAT = "11111111-2222-4333-8444-555555555555";
  const SECOND_CHAT = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const chatStarts = (proj: string, chat: string, extra: Record<string, unknown> = {}): void => {
    expect(runAdapter(proj, "session-start", payload("sessionStart", proj, { conversation_id: chat, session_id: chat, ...extra })).code).toBe(0);
  };
  const shellCall = (proj: string, chat: string): void => {
    expect(runAdapter(proj, "guards", payload("preToolUseShell", proj, { conversation_id: chat, session_id: chat })).code).toBe(0);
  };
  // Each record of whose window process is whose, with its last write and its bytes.
  function windowRecords(proj: string): Record<string, string> {
    const dir = join(proj, "aidlc", ".aidlc-engine", "sessions", "pids");
    if (!existsSync(dir)) return {};
    return Object.fromEntries(readdirSync(dir).sort().map((name) => {
      const path = join(dir, name);
      return [name, `${statSync(path).mtimeMs} ${readFileSync(path, "utf-8")}`];
    }));
  }

  test("4d: in a window with two chats, a Shell call of the first names it to the command it runs", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    chatStarts(proj, FIRST_CHAT);
    chatStarts(proj, SECOND_CHAT);
    expect(resolveSessionIdFromAncestry(proj)).toBe(SECOND_CHAT);
    shellCall(proj, FIRST_CHAT);
    expect(resolveSessionIdFromAncestry(proj)).toBe(FIRST_CHAT);
  });

  test("4e: a Task helper's or a background agent's Shell call leaves the window's chat as it was", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const background = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    chatStarts(proj, background, { is_background_agent: true });
    chatStarts(proj, SECOND_CHAT);
    expect(resolveSessionIdFromAncestry(proj)).toBe(SECOND_CHAT);
    // A helper's call: a conversation that never started as a chat of its own.
    shellCall(proj, String(PAYLOADS.preToolUseSubagentRead.conversation_id));
    expect(resolveSessionIdFromAncestry(proj)).toBe(SECOND_CHAT);
    shellCall(proj, background);
    expect(resolveSessionIdFromAncestry(proj)).toBe(SECOND_CHAT);
  });

  test("4f: with one chat in the window, its Shell calls leave the window's records as they were", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    chatStarts(proj, SECOND_CHAT);
    const before = windowRecords(proj);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    shellCall(proj, SECOND_CHAT);
    shellCall(proj, SECOND_CHAT);
    expect(windowRecords(proj)).toEqual(before);
    expect(resolveSessionIdFromAncestry(proj)).toBe(SECOND_CHAT);
  });

  // A sibling-only swarm worktree whose delegated metadata does not validate
  // names no workflow. Reads stay open so the checkout can be inspected, a
  // mutation is refused by Plan Approval's fail-closed authority check rather
  // than by a guard that failed, and the engine says which file to repair.
  test.each([
    ["malformed", { version: 2, repoSelector: "repo", swarmUnit: "widget", intentRecord: "aidlc/spaces/default/intents/x" }],
    ["stale", {
      version: 1, repoSelector: "repo", swarmUnit: "widget", boltSlug: "widget",
      intentRecord: "aidlc/spaces/default/intents/2026-01-01-gone",
    }],
  ] as const)("4c: %s delegated worktree metadata allows a read, refuses a write, and names the repair", (_kind, meta) => {
    const proj = installedProject();
    mkdirSync(join(proj, ".aidlc"), { recursive: true });
    writeFileSync(join(proj, ".aidlc", "worktree-meta.json"), JSON.stringify(meta));
    expectAllowJson(runAdapter(proj, "guards", payload("preToolUseWrite", proj, {
      tool_name: "Read", tool_input: { file_path: join(proj, "AGENTS.md") },
    })), "read");
    const write = runAdapter(proj, "guards", payload("preToolUseWrite", proj));
    expect(write.code).toBe(0);
    const denied = JSON.parse(write.stdout) as { permission?: string; agent_message?: string };
    expect(denied.permission).toBe("deny");
    expect(denied.agent_message ?? "").toContain("cannot start: its plan's approval could not be checked: ");
    expect(denied.agent_message ?? "").not.toMatch(/authority|failed closed|ambiguous or stale/);
    const next = spawnSync("bun", [join(proj, ".cursor", "tools", "aidlc-orchestrate.ts"), "next", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: { ...process.env, AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".cursor" },
    });
    expect(next.status).toBe(1);
    expect(`${next.stdout}${next.stderr}`).toContain("Repair this checkout's .aidlc/worktree-meta.json");
  });

  test("4b: dispatcher adapter and legacy hook routes both emit failClosed allow JSON", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const stdin = payload("preToolUseShell", proj, {
      tool_input: { command: "true" },
    });
    for (const route of [
      ["engine", "hook", "cursor-adapter", "guards"],
      ["engine", "adapter", "cursor", "guards"],
    ]) {
      const r = spawnSync(
        "bun",
        [join(REPO_ROOT, "core", "tools", "aidlc.ts"), ...route],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          cwd: proj,
          input: stdin,
          encoding: "utf-8",
          env: {
            ...process.env,
            AIDLC_DISPATCH_TOOLS_DIR: join(REPO_ROOT, "core", "tools"),
            AIDLC_PROJECT_DIR: proj,
            AIDLC_HARNESS_DIR: ".cursor",
          },
        },
      );
      expect(r.status, `${route.join(" ")}: ${r.stderr}`).toBe(0);
      expect(r.stderr, route.join(" ")).toBe("");
      expect(r.stdout, route.join(" ")).toBe('{"permission":"allow"}\n');
    }
  });

  test("5b: an active-space pointer naming no space reads as the default space, as in the engine", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    writeFileSync(join(proj, "aidlc", "active-space"), "ghost\n");
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    expectAllowJson(runAdapter(proj, "guards", payload("preToolUseTask", proj)));
    expect(runAdapter(proj, "audit-and-sensors", payload("postToolUseTask", proj)).code).toBe(0);
    expect(ledgerFilesFor(proj)).toHaveLength(0);
    // With the ledger cleared, the dispatch record in the default space still
    // scopes an unknown conversation's reads.
    const sibling = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(JSON.parse(sibling.stdout).permission).toBe("deny");
  });

  test("5: Task attribution binds unknown conversations only; registered mains are never conflated", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    // 12a step-1: the conductor's dispatch record scopes the reviewer to
    // unit-a; unit-b is a sibling.
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    // An INDEPENDENT top-level conversation announces itself the way every
    // real one does: sessionStart fires for it (subagents never get one).
    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: "11111111-2222-4333-8444-555555555555",
        session_id: "11111111-2222-4333-8444-555555555555",
      }),
    );
    // Spawn: the MAIN conversation's Task call records the ledger entry.
    const spawn = runAdapter(proj, "guards", payload("preToolUseTask", proj));
    expectAllowJson(spawn);
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    // The registered independent conversation must not inherit the reviewer
    // identity (the review round-1 conflation repro).
    const unrelated = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        conversation_id: "11111111-2222-4333-8444-555555555555",
        session_id: "11111111-2222-4333-8444-555555555555",
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(unrelated.code).toBe(0);
    expectAllowJson(unrelated);
    // The reviewer's own Read (fresh conversation_id, no sessionStart, no
    // identity fields — the live subagent shape) is scope-enforced.
    const sibling = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(sibling.code).toBe(0);
    const out = JSON.parse(sibling.stdout) as { permission?: string; agent_message?: string };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("unit-a");
    // Completion clears the ledger, but the independent dispatch record keeps
    // unknown conversations fail-closed until the conductor consumes the
    // verdict and removes the record.
    const done = runAdapter(proj, "audit-and-sensors", payload("postToolUseTask", proj));
    expect(done.code).toBe(0);
    expect(ledgerFilesFor(proj)).toHaveLength(0);
    const whileDispatched = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(JSON.parse(whileDispatched.stdout).permission).toBe("deny");

    rmSync(join(record, ".aidlc-engine/reviewer-dispatch.json"));
    const afterDispatch = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(afterDispatch.code).toBe(0);
    expectAllowJson(afterDispatch);
  });

  test("6: postToolUse Write lands an audit row; Task lands SUBAGENT_COMPLETED; mint lands HUMAN_TURN", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    // The audit-logger never auto-creates the trail (orchestrator-owned) -
    // seed the shard the way a running workflow would have.
    seedAuditFile(proj);
    const artifact = join(seededRecordDir(proj), "construction", "functional-design", "design.md");
    mkdirSync(join(seededRecordDir(proj), "construction", "functional-design"), {
      recursive: true,
    });
    writeFileSync(artifact, "# design\n");
    const w = runAdapter(
      proj,
      "audit-and-sensors",
      payload("postToolUseWrite", proj, { tool_input: { file_path: artifact, content: "# design\n" } }),
    );
    expect(w.code).toBe(0);
    const t = runAdapter(proj, "audit-and-sensors", payload("postToolUseTask", proj));
    expect(t.code).toBe(0);
    const m = runAdapter(proj, "mint", payload("sessionStart", proj));
    expect(m.code).toBe(0);
    const shard = readFileSync(seededAuditShard(proj), "utf-8");
    expect(shard).toContain("ARTIFACT_");
    expect(shard).toContain("SUBAGENT_COMPLETED");
    expect(shard).toContain("aidlc-architecture-reviewer-agent");
    expect(shard).toContain("HUMAN_TURN");
  });

  test("6b: a Task let through is on record as sent, before its completion closes it", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    seedAuditFile(proj);
    clearLedger(proj);
    const completed = () => readAuditShardEvents(proj).filter((row) => row.event === "SUBAGENT_COMPLETED").length;
    const before = completed();
    expectAllowJson(runAdapter(proj, "guards", payload("preToolUseTask", proj)));
    const sent = readAuditShardEvents(proj).filter((row) => row.event === "SUBAGENT_DISPATCHED");
    expect(sent).toHaveLength(1);
    const sentAgent = (PAYLOADS.preToolUseTask.tool_input as { subagent_type: string }).subagent_type;
    expect(sent[0].block).toContain(`**Agent Type**: ${sentAgent}`);
    expect(completed()).toBe(before);
  });

  test("7: a delegated conversation cannot spawn a nested Task or overwrite the parent ledger", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);

    const parent = runAdapter(proj, "guards", payload("preToolUseTask", proj));
    expectAllowJson(parent);
    const [ledger] = ledgerFilesFor(proj);
    const before = readFileSync(ledger, "utf-8");

    // The subagent's own Task attempt arrives as every subagent call does
    // live: a fresh conversation_id that never saw sessionStart, and no
    // lineage fields.
    const nested = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "ece1fcdd-ebab-4b21-b074-95e19faafc3a",
        session_id: "ece1fcdd-ebab-4b21-b074-95e19faafc3a",
        tool_input: {
          description: "Nested probe",
          prompt: "Try to delegate again.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expect(nested.code).toBe(0);
    const out = JSON.parse(nested.stdout) as { permission?: string; agent_message?: string };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("nested delegation is not allowed");
    expect(readFileSync(ledger, "utf-8")).toBe(before);
  });

  test("8: beforeSubmitPrompt never blocks the prompt; the next step says once where this chat's work is", () => {
    const proj = installedProject();
    const a = createIntent(proj, "intent-a", "default", "feature");
    const b = createIntent(proj, "intent-b", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");

    const started = runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, { session_id: undefined }),
    );
    expect(started.code).toBe(0);
    setActiveIntentCursor(proj, b.dirName, "default");

    // Another chat moved the selection. The person's prompt still goes
    // through (no block, nothing to retype), and it is their turn.
    const sent = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { session_id: undefined }),
    );
    expect(sent.code).toBe(0);
    expect(sent.stdout.trim()).toBe("");
    const shard = readAllAuditShards(proj, a.dirName, "default");
    expect(shard).toContain("HUMAN_TURN");
    expect(shard).not.toContain("SESSION_RESUMED");

    // The chat's next step carries one plain line naming both pieces of work
    // and the switch command (falls back from session_id to conversation_id).
    const session = (JSON.parse(payload("beforeSubmitPrompt", proj)) as { conversation_id: string }).conversation_id;
    const next = () => {
      const r = spawnSync("bun", [join(proj, ".cursor", "tools", "aidlc-orchestrate.ts"), "next", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...process.env, AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".cursor", AIDLC_SESSION_OVERRIDE: session },
      });
      return ((JSON.parse(r.stdout) as { change_notices?: string[] }).change_notices ?? [])
        .filter((line) => line.startsWith("Another chat selected"));
    };
    const first = next();
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("intent-a");
    expect(first[0]).toContain("intent-b");
    expect(first[0]).toContain(`/aidlc intent ${a.dirName}`);
    expect(first[0]).toContain("this chat stays on");
    expect(first[0]).not.toContain("INTENT REBIND OFFER");
    // Said once: the following step and a further prompt for the same move
    // carry no second copy.
    expect(next()).toHaveLength(0);
    const again = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { session_id: undefined }),
    );
    expect(again.stdout.trim()).toBe("");
    expect(next()).toHaveLength(0);
  });

  // A chat an earlier version stamped but never bound keeps its own work, so
  // the person's turn is recorded there, and the line says so.
  test("8b: a stamped, unbound chat keeps its own work and its turn after another chat moved the selection", () => {
    const proj = installedProject();
    const a = createIntent(proj, "intent-a", "default", "feature");
    const b = createIntent(proj, "intent-b", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");
    expect(runAdapter(proj, "session-start", payload("sessionStart", proj, { session_id: undefined })).code).toBe(0);
    const sessions = join(proj, "aidlc", ".aidlc-engine", "sessions");
    for (const name of readdirSync(sessions)) {
      if (name.endsWith(".binding.json")) rmSync(join(sessions, name));
    }
    setActiveIntentCursor(proj, b.dirName, "default");
    const [onA, onB] = [turns(a.recordDir), turns(b.recordDir)];
    const sent = runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj, { session_id: undefined }));
    expect(sent.stdout.trim()).toBe("");
    expect(turns(a.recordDir)).toBe(onA + 1);
    expect(turns(b.recordDir)).toBe(onB);
    const session = (JSON.parse(payload("beforeSubmitPrompt", proj)) as { conversation_id: string }).conversation_id;
    const r = spawnSync("bun", [join(proj, ".cursor", "tools", "aidlc-orchestrate.ts"), "next", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: { ...process.env, AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".cursor", AIDLC_SESSION_OVERRIDE: session },
    });
    const lines = ((JSON.parse(r.stdout) as { change_notices?: string[] }).change_notices ?? [])
      .filter((line) => line.startsWith("Another chat selected"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("this chat stays on");
    expect(lines[0]).toContain("intent-a");
  });

  // The person typed the switch themselves: no line about the old selection,
  // and the turn lands on this chat's own work, never on the other chat's.
  test("8c: a typed switch from a stamped, unbound chat carries no rebind line and gives the other work no turn", () => {
    const proj = installedProject();
    const a = createIntent(proj, "intent-a", "default", "feature");
    const b = createIntent(proj, "intent-b", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");
    expect(runAdapter(proj, "session-start", payload("sessionStart", proj, { session_id: undefined })).code).toBe(0);
    unbind(proj);
    setActiveIntentCursor(proj, b.dirName, "default");
    const [onA, onB] = [turns(a.recordDir), turns(b.recordDir)];
    const sent = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { session_id: undefined, prompt: `/aidlc intent ${b.dirName}` }),
    );
    expect(sent.stdout.trim()).toBe("");
    expect(turns(a.recordDir)).toBe(onA + 1);
    expect(turns(b.recordDir)).toBe(onB);
    expect(rebindLines(proj)).toHaveLength(0);
  });

  // A line an earlier prompt left, before the agent ran anything, is dropped
  // when the person then types a switch.
  test("8d: a typed switch drops a rebind line an earlier prompt left", () => {
    const proj = installedProject();
    const a = createIntent(proj, "intent-a", "default", "feature");
    const b = createIntent(proj, "intent-b", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");
    expect(runAdapter(proj, "session-start", payload("sessionStart", proj, { session_id: undefined })).code).toBe(0);
    setActiveIntentCursor(proj, b.dirName, "default");
    expect(runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj, { session_id: undefined })).stdout.trim()).toBe("");
    const sent = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { session_id: undefined, prompt: `/aidlc intent ${b.dirName}` }),
    );
    expect(sent.stdout.trim()).toBe("");
    expect(rebindLines(proj)).toHaveLength(0);
  });

  // Asked in plain words, the agent runs the switch: the line about the old
  // selection is no longer true, so the next step does not say it.
  test("8e: a switch the agent runs after the person's prompt drops the rebind line", () => {
    const proj = installedProject();
    const a = createIntent(proj, "intent-a", "default", "feature");
    const b = createIntent(proj, "intent-b", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");
    expect(runAdapter(proj, "session-start", payload("sessionStart", proj, { session_id: undefined })).code).toBe(0);
    setActiveIntentCursor(proj, b.dirName, "default");
    const sent = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { session_id: undefined, prompt: "switch this chat to the other work too" }),
    );
    expect(sent.stdout.trim()).toBe("");
    const session = (JSON.parse(payload("beforeSubmitPrompt", proj)) as { conversation_id: string }).conversation_id;
    const switched = spawnSync(
      "bun",
      [join(proj, ".cursor", "tools", "aidlc-utility.ts"), "intent", b.dirName, "--project-dir", proj],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...process.env, AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".cursor", AIDLC_SESSION_OVERRIDE: session },
      },
    );
    expect(switched.status, switched.stderr).toBe(0);
    expect(rebindLines(proj)).toHaveLength(0);
  });

  test("9: beforeSubmitPrompt is silent when the session's intent is unchanged", () => {
    const proj = installedProject();
    const a = createIntent(proj, "unchanged", "default", "feature");
    setActiveIntentCursor(proj, a.dirName, "default");
    runAdapter(proj, "session-start", payload("sessionStart", proj));

    const r = runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj));
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("");
    expect(readAllAuditShards(proj)).toContain("HUMAN_TURN");
  });

  test("10: concurrent parents stay isolated and mixed reviewer attribution remains scope-enforced", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    setCurrentStage(proj, "functional-design");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    const siblingRead = (extra: Record<string, unknown>) =>
      runAdapter(
        proj,
        "guards",
        payload("preToolUseSubagentRead", proj, {
          tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
          ...extra,
        }),
      );

    // Two top-level conversations each dispatch the reviewer. Every real
    // main fires sessionStart before it can spawn a Task (subagents never
    // do) — registering B is what keeps its spawn from reading as nested
    // delegation while A's record is live.
    runAdapter(proj, "guards", payload("preToolUseTask", proj));
    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: "parent-conversation-b",
        session_id: "parent-conversation-b",
      }),
    );
    runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "parent-conversation-b",
        session_id: "parent-conversation-b",
        generation_id: "task-generation-b",
        tool_use_id: "task-use-b",
      }),
    );
    expect(ledgerFilesFor(proj)).toHaveLength(2);

    // A registered parent's own reads stay unattributed.
    const parentB = siblingRead({
      conversation_id: "parent-conversation-b",
      session_id: "parent-conversation-b",
    });
    expectAllowJson(parentB);
    // An unknown conversation (the live subagent shape) is attributed while
    // both records name the same agent...
    expect(JSON.parse(siblingRead({}).stdout).permission).toBe("deny");

    // ...and parent A's completion clears only A's record; enforcement holds
    // through B's still-live dispatch.
    runAdapter(proj, "audit-and-sensors", payload("postToolUseTask", proj));
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    expect(JSON.parse(siblingRead({}).stdout).permission).toBe("deny");

    // A third registered parent dispatching a DIFFERENT agent makes identity
    // ambiguous. Because one live identity is the dispatched reviewer, the
    // adapter conservatively applies that reviewer scope instead of failing
    // open and permitting the sibling read.
    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: "parent-conversation-c",
        session_id: "parent-conversation-c",
      }),
    );
    runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "parent-conversation-c",
        session_id: "parent-conversation-c",
        generation_id: "task-generation-c",
        tool_use_id: "task-use-c",
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expect(ledgerFilesFor(proj)).toHaveLength(2);
    expect(JSON.parse(siblingRead({}).stdout).permission).toBe("deny");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("11: postToolUseFailure clears only the failed Task record", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    runAdapter(proj, "guards", payload("preToolUseTask", proj));
    expect(ledgerFilesFor(proj)).toHaveLength(1);

    const failed = runAdapter(proj, "task-failure", payload("postToolUseTask", proj));
    expect(failed.code).toBe(0);
    expect(ledgerFilesFor(proj)).toHaveLength(0);
  });

  test("12: project hook cwd wins over workspace_roots when no project env is set", () => {
    const adapterProject = installedProject();
    const actualProject = installedProject();
    seedStateFile(actualProject, "state-construction.md");
    const stdin = payload("sessionStart", adapterProject, {
      workspace_roots: [adapterProject],
    });
    const r = runAdapter(adapterProject, "session-start", stdin, {
      cwd: actualProject,
      env: {
        AIDLC_PROJECT_DIR: undefined,
        CURSOR_PROJECT_DIR: undefined,
        CLAUDE_PROJECT_DIR: undefined,
      },
    });
    expect(r.code).toBe(0);
    expect(readAllAuditShards(actualProject)).toContain("SESSION_STARTED");
  });

  test("13: sessionEnd audits the final Task, forwards its reason, and clears spawn records", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);
    // Live CLI never delivers postToolUse/postToolUseFailure for the Task
    // tool, so sessionEnd is the reliable clear point for this conversation's
    // attribution records.
    const endConversation = JSON.parse(payload("sessionEnd", proj)) as {
      conversation_id?: string;
    };
    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: endConversation.conversation_id,
        session_id: endConversation.conversation_id,
      }),
    );
    runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: endConversation.conversation_id,
        session_id: endConversation.conversation_id,
      }),
    );
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    const r = runAdapter(proj, "session-end", payload("sessionEnd", proj));
    expect(r.code).toBe(0);
    expect(ledgerFilesFor(proj)).toHaveLength(0);
    const shard = readAllAuditShards(proj);
    expect(shard.match(/\*\*Event\*\*: SUBAGENT_COMPLETED/g) ?? []).toHaveLength(1);
    expect(shard).toContain("aidlc-architecture-reviewer-agent");
    expect(shard).toContain("inferred: Cursor emitted sessionEnd without Task postToolUse");
    expect(shard).toContain("SESSION_ENDED");
    expect(shard).toContain("completed");
    expect(shard.indexOf("SUBAGENT_COMPLETED")).toBeLessThan(shard.indexOf("SESSION_ENDED"));
  });

  test("13b: inferred and posted Task completions land in the parent session's intent, not the cursor's", () => {
    const conversation = (JSON.parse(payload("sessionEnd", installedProject())) as { conversation_id: string })
      .conversation_id;
    const same = { conversation_id: conversation, session_id: conversation };
    const drive = (finish: (proj: string) => void) => {
      const proj = installedProject();
      clearLedger(proj);
      const a = createIntent(proj, "task-owner", "default", "feature");
      const b = createIntent(proj, "other-work", "default", "feature");
      // Both workflows are mid-Construction, so either could record a completion.
      for (const intent of [a, b]) {
        copyFileSync(
          join(FIXTURES_DIR, "state-construction.md"),
          join(proj, "aidlc", "spaces", "default", "intents", intent.dirName, "aidlc-state.md"),
        );
      }
      setActiveIntentCursor(proj, a.dirName, "default");
      expect(runAdapter(proj, "session-start", payload("sessionStart", proj, same)).code).toBe(0);
      // A second conversation in the same host starts later on B. It moves the
      // shared cursor and becomes the session the host's process ancestry names.
      setActiveIntentCursor(proj, b.dirName, "default");
      const other = { conversation_id: "cursor-other-conversation", session_id: "cursor-other-conversation" };
      expect(runAdapter(proj, "session-start", payload("sessionStart", proj, other)).code).toBe(0);
      expect(runAdapter(proj, "guards", payload("preToolUseTask", proj, same)).code).toBe(0);
      finish(proj);
      const completed = (intent: string) =>
        (readAllAuditShards(proj, intent, "default").match(/\*\*Event\*\*: SUBAGENT_COMPLETED/g) ?? []).length;
      const drops = (intent: string) => existsSync(join(hooksHealthDir(proj, intent, "default"), "log-subagent.drops"));
      return {
        owner: completed(a.dirName),
        other: completed(b.dirName),
        ...(drops(a.dirName) || drops(b.dirName) ? { ownerDrop: drops(a.dirName), otherDrop: drops(b.dirName) } : {}),
      };
    };

    // sessionEnd retires the live Task record.
    expect(drive((proj) => runAdapter(proj, "session-end", payload("sessionEnd", proj, same))))
      .toEqual({ owner: 1, other: 0 });
    // Task postToolUse completes it.
    expect(drive((proj) => runAdapter(proj, "audit-and-sensors", payload("postToolUseTask", proj, same))))
      .toEqual({ owner: 1, other: 0 });
    // A second Task retires the first before it opens.
    expect(drive((proj) => runAdapter(proj, "guards", payload("preToolUseTask", proj, same))))
      .toEqual({ owner: 1, other: 0 });
    // A drop is recorded beside the completion, not under the cursor's intent.
    expect(drive((proj) => {
      mkdirSync(dirname(subagentInflightMarkerPath(proj)), { recursive: true });
      writeFileSync(subagentInflightMarkerPath(proj), "{malformed");
      runAdapter(proj, "session-end", payload("sessionEnd", proj, same));
    })).toEqual({ owner: 1, other: 0, ownerDrop: true, otherDrop: false });
    // sessionEnd retires the delegation witness when the Task ledger is gone.
    expect(drive((proj) => {
      clearLedger(proj);
      expect(witnessFilesFor(proj).length).toBeGreaterThan(0);
      runAdapter(proj, "session-end", payload("sessionEnd", proj, same));
    })).toEqual({ owner: 1, other: 0 });
  });

  test("14: stop converts a core block into an advisory followup_message", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    // An in-flight stage (state seeded mid-construction with no completed
    // report) makes the core stop hook emit its pending-directive block.
    const r = runAdapter(proj, "stop", payload("stop", proj));
    expect(r.code).toBe(0);
    if (r.stdout.trim().length > 0) {
      const out = JSON.parse(r.stdout) as Record<string, unknown>;
      // Whatever the core decided, the Cursor wire never carries the Claude
      // block contract - only the advisory follow-up channel.
      expect(out).not.toHaveProperty("decision");
      expect(typeof out.followup_message).toBe("string");
      expect((out.followup_message as string).length).toBeGreaterThan(0);
    }
  });

  test("15: malformed stdin denies guards and remains advisory elsewhere", () => {
    const proj = installedProject();
    for (const target of [
      "session-start",
      "session-end",
      "mint",
      "guards",
      "audit-and-sensors",
      "task-failure",
      "runtime-compile",
      "validate-state",
      "stop",
    ]) {
      const r = runAdapter(proj, target, "{not json");
      expect(r.code).toBe(0);
      if (target === "guards") {
        const denied = JSON.parse(r.stdout) as { permission?: string; agent_message?: string };
        expect(denied.permission).toBe("deny");
        // The refusal names the way out for the person, not only the failure.
        // Cursor sends this input itself and doctor cannot see it, so the step
        // is a retry, then a full restart of Cursor.
        expect(denied.agent_message ?? "").toContain("Retry it once");
        expect(denied.agent_message ?? "").toContain("quit Cursor fully and open this folder again");
        expect(denied.agent_message ?? "").not.toContain("doctor");
      } else {
        expect(r.stdout.trim(), `${target}: advisory malformed input`).toBe("");
      }
    }
  });

  test("16: Cursor's Delete tool is reviewer-scope-enforced as a write", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));

    // "Delete" is Cursor-only (every other harness removes files through the
    // shell). The reviewer-scope allowlist never mentions it, so without the
    // adapter's reviewer-side rename a scoped reviewer could delete a SIBLING
    // unit's artifacts unchallenged. The call arrives in the live subagent
    // shape: an unknown conversation_id, no lineage fields.
    const del = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_name: "Delete",
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(del.code).toBe(0);
    const out = JSON.parse(del.stdout) as { permission?: string; agent_message?: string };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("unit-a");

    // The reviewer's OWN unit stays deletable - the bound is scope, not a ban.
    mkdirSync(join(record, "construction", "unit-a"), { recursive: true });
    const own = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_name: "Delete",
        tool_input: { file_path: join(record, "construction", "unit-a", "scratch.md") },
      }),
    );
    expect(own.code).toBe(0);
    expectAllowJson(own);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("17: Delete keeps its real name for the state-transition guard", () => {
    const proj = installedProject();
    const captureFile = join(proj, "state-transition-input.json");
    writeFileSync(
      join(proj, ".cursor", "hooks", "aidlc-state-transition-guard.ts"),
      `await Bun.write(${JSON.stringify(captureFile)}, await Bun.stdin.text());\n`,
    );

    const r = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_name: "Delete",
        tool_input: { file_path: join(proj, "obsolete.md") },
      }),
    );
    expectAllowJson(r);
    const forwarded = JSON.parse(readFileSync(captureFile, "utf-8")) as {
      tool_name?: string;
    };
    expect(forwarded.tool_name).toBe("Delete");
  });

  test("18: unknown target is a silent no-op (wiring typo cannot break a turn)", () => {
    const proj = installedProject();
    const r = runAdapter(proj, "no-such-target", payload("sessionStart", proj));
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  test("19: a background agent's prompt never mints HUMAN_TURN", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    seedAuditFile(proj);
    const bg = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { is_background_agent: true }),
    );
    expect(bg.code).toBe(0);
    expect(readAllAuditShards(proj)).not.toContain("HUMAN_TURN");
    // The same payload from a human-driven conversation does mint.
    const human = runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj));
    expect(human.code).toBe(0);
    expect(readAllAuditShards(proj)).toContain("HUMAN_TURN");
  });

  test("19a: a background agent starts with a hands-off note instead of the workflow context", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const start = (conversation: string, background: boolean) =>
      runAdapter(proj, "session-start", payload("sessionStart", proj, {
        conversation_id: conversation,
        session_id: conversation,
        is_background_agent: background,
      }));
    const background = start("background-start", true);
    expect(background.code, background.stderr).toBe(0);
    const note = JSON.parse(background.stdout).additional_context as string;
    expect(note).toContain("Cursor background agent");
    expect(note).toContain("foreground chat");
    expect(note).toContain(`\`${withCopyLaunchOptions("bun .cursor/tools/aidlc.ts engine status")}\``);
    // Only AIDLC's own files are off limits; the user's Cursor config is not.
    expect(note).toContain(".cursor/mcp.json is fine to change");
    expect(note).not.toContain("AIDLC WORKFLOW ACTIVE");
    const foreground = start("foreground-start", false);
    expect(foreground.code, foreground.stderr).toBe(0);
    expect(JSON.parse(foreground.stdout).additional_context).toContain("AIDLC WORKFLOW ACTIVE");
  });

  test.each([
    ["session-start", "sessionStart"],
    ["mint", "beforeSubmitPrompt"],
  ])("19b: a background agent flagged at %s stops without a forwarding nudge", (target, event) => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const probe = installStopProbe(proj);
    const background = { conversation_id: "background-review", session_id: "background-review" };
    const flagged = runAdapter(proj, target, payload(event, proj, {
      ...background,
      is_background_agent: true,
    }));
    expect(flagged.code, flagged.stderr).toBe(0);
    // Cursor's stop payload carries no background flag.
    const stop = payload("stop", proj, background);
    expect(JSON.parse(stop)).not.toHaveProperty("is_background_agent");
    const stopped = runAdapter(proj, "stop", stop);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout.trim()).toBe("");
    expect(existsSync(probe)).toBe(false);

    // The foreground conversation still gets its nudge.
    const foreground = runAdapter(proj, "stop", payload("stop", proj, {
      conversation_id: "foreground-owner",
      session_id: "foreground-owner",
    }));
    expect(foreground.code, foreground.stderr).toBe(0);
    expect(JSON.parse(foreground.stdout).followup_message).toBe("Continue the foreground workflow.");
    expect(existsSync(probe)).toBe(true);
  });

  test("19c: lifecycle payloads without the flag keep foreground behavior", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    seedAuditFile(proj);
    const probe = installStopProbe(proj);
    const identity = { conversation_id: "host-without-flag", session_id: "host-without-flag" };
    const withoutFlag = (name: string): string => {
      const event = JSON.parse(payload(name, proj, identity)) as Record<string, unknown>;
      delete event.is_background_agent;
      return JSON.stringify(event);
    };
    const started = runAdapter(proj, "session-start", withoutFlag("sessionStart"));
    expect(JSON.parse(started.stdout).additional_context).toContain("AIDLC WORKFLOW ACTIVE");
    runAdapter(proj, "mint", withoutFlag("beforeSubmitPrompt"));
    expect(readAllAuditShards(proj)).toContain("HUMAN_TURN");
    const stopped = runAdapter(proj, "stop", payload("stop", proj, identity));
    expect(JSON.parse(stopped.stdout).followup_message).toBe("Continue the foreground workflow.");
    expect(existsSync(probe)).toBe(true);
  });

  test("19d: a later lifecycle event updates the recorded flag", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const probe = installStopProbe(proj);
    const identity = { conversation_id: "flag-changes", session_id: "flag-changes" };
    const markers = () => ledgerFilesFor(proj, ".marker").filter((path) => basename(path).startsWith("background-"));
    runAdapter(proj, "session-start", payload("sessionStart", proj, { ...identity, is_background_agent: true }));
    expect(markers()).toHaveLength(1);
    runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj, { ...identity, is_background_agent: false }));
    // Foreground conversations leave no background record behind.
    expect(markers()).toHaveLength(0);
    const stopped = runAdapter(proj, "stop", payload("stop", proj, identity));
    expect(JSON.parse(stopped.stdout).followup_message).toBe("Continue the foreground workflow.");
    expect(existsSync(probe)).toBe(true);
  });

  test("19e: a background session end records no workflow session boundary", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    seedAuditFile(proj);
    // A legacy registry row without a UUID: an unstamped session end falls
    // back to the active workflow instead of failing closed.
    const registryPath = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf-8")) as Array<Record<string, unknown>>;
    writeFileSync(registryPath, JSON.stringify(registry.map(({ uuid: _uuid, ...row }) => row), null, 2));
    const end = (conversation: string, background: boolean) => {
      const identity = { conversation_id: conversation, session_id: conversation };
      runAdapter(proj, "session-start", payload("sessionStart", proj, {
        ...identity,
        is_background_agent: background,
      }));
      const ended = runAdapter(proj, "session-end", payload("sessionEnd", proj, {
        ...identity,
        is_background_agent: background,
      }));
      expect(ended.code, ended.stderr).toBe(0);
    };
    end("background-session-end", true);
    expect(readAllAuditShards(proj)).not.toContain("SESSION_ENDED");
    // The record goes with the session, so nothing accumulates.
    expect(ledgerFilesFor(proj, ".marker").filter((path) => basename(path).startsWith("background-"))).toHaveLength(0);
    end("foreground-session-end", false);
    expect(readAllAuditShards(proj)).toContain("SESSION_ENDED");
  });

  test("19f: a background agent whose record cannot be written still runs", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    seedAuditFile(proj);
    const probe = installStopProbe(proj);
    const identity = { conversation_id: "unrecorded-background", session_id: "unrecorded-background" };
    // A file where mkdir expects a directory fails on every platform.
    clearLedger(proj);
    writeFileSync(ledgerDirFor(proj), "ledger directory obstruction");
    const started = runAdapter(proj, "session-start", payload("sessionStart", proj, {
      ...identity,
      is_background_agent: true,
    }));
    expect(started.code, started.stderr).toBe(0);
    expect(JSON.parse(started.stdout).additional_context).toContain("Cursor background agent");
    const submitted = runAdapter(proj, "mint", payload("beforeSubmitPrompt", proj, {
      ...identity,
      is_background_agent: true,
    }));
    expect(submitted.code, submitted.stderr).toBe(0);
    expect(submitted.stdout.trim()).toBe("");
    expect(readAllAuditShards(proj)).not.toContain("HUMAN_TURN");
    // Without its record, the stop falls back to the foreground nudge.
    const stopped = runAdapter(proj, "stop", payload("stop", proj, identity));
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(existsSync(probe)).toBe(true);
    rmSync(ledgerDirFor(proj));
  });

  test("19g: a person's typed summary-confirmation off in a foreground chat is recorded, and the setter applies it as theirs", () => {
    const proj = installedProject();
    seedAidlcMemory(proj);
    const env = {
      AIDLC_UNATTENDED: undefined,
      AIDLC_DISABLE_SUMMARY_CONFIRMATION: "0",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
      AIDLC_SESSION_OVERRIDE: undefined,
      AIDLC_SESSION_OVERRIDE_SOURCE: undefined,
    };
    const toolEnv = { ...process.env, ...env, AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".cursor" };
    for (const [key, value] of Object.entries(toolEnv)) {
      if (value === undefined) delete toolEnv[key as keyof typeof toolEnv];
    }
    const runTool = (tool: string, args: string[]) =>
      spawnSync("bun", [join(proj, ".cursor", "tools", tool), ...args, "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        encoding: "utf-8",
        env: toolEnv as NodeJS.ProcessEnv,
      });
    const created = runTool("aidlc-utility.ts", [
      "intent-create", "--scope", "feature", "--arguments", "summary fixture", "--label", "summary",
    ]);
    expect(created.status, created.stderr).toBe(0);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const active = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const state = join(intents, active, "aidlc-state.md");
    expect(getField(readFileSync(state, "utf-8"), "Summary Confirmation")).toBe("on (from scope feature)");
    runAdapter(proj, "session-start", payload("sessionStart", proj), { env });

    // Cursor carries the submitted chat text in beforeSubmitPrompt's `prompt`.
    const typed = runAdapter(
      proj,
      "mint",
      payload("beforeSubmitPrompt", proj, { prompt: "/aidlc config set summary-confirmation off" }),
      { env },
    );
    expect(typed.code, typed.stderr).toBe(0);
    expect(typed.stdout.trim()).toBe("");
    const ceremonyRows = () =>
      readAuditShardEvents(proj).filter((entry) => entry.event === "CEREMONY_SET");
    // The hook records their line and applies nothing; the agent runs the setter.
    expect(getField(readFileSync(state, "utf-8"), "Summary Confirmation")).toBe("on (from scope feature)");
    expect(ceremonyRows()).toHaveLength(0);
    const applied = runTool("aidlc.ts", ["engine", "config", "set", "summary-confirmation", "off"]);
    expect(applied.status, applied.stderr).toBe(0);
    const content = readFileSync(state, "utf-8");
    expect(getField(content, "Summary Confirmation")).toBe("off (set by you)");
    const audit = ceremonyRows();
    expect(audit).toHaveLength(1);
    expect(auditBlockField(audit[0].block, "New")).toBe("off");
    expect(auditBlockField(audit[0].block, "Source")).toBe("you");

    // The agent's later shell setter finds it already off and relabels nothing.
    const repeated = runTool("aidlc.ts", ["engine", "config", "set", "summary-confirmation", "off"]);
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.stdout).toContain("Summary Confirmation is already off (set by you)");
    expect(readFileSync(state, "utf-8")).toBe(content);
    expect(ceremonyRows()).toEqual(audit);
  });

  test("20: an attributed call refreshes the spawn record so a long review outlives the TTL", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));
    const [record] = ledgerFilesFor(proj);
    // Backdate the record to one minute inside the 30-minute freshness window.
    const nearExpiry = new Date(Date.now() - 29 * 60 * 1000);
    utimesSync(record, nearExpiry, nearExpiry);
    const beforeRefresh = statSync(record).mtimeMs;
    // The working subagent's next call (unknown conversation) re-touches it.
    const r = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(proj, "README.md") },
      }),
    );
    expectAllowJson(r);
    expect(statSync(record).mtimeMs).toBeGreaterThan(beforeRefresh);
  });

  test("21: a new same-parent Task retires a stale lead record before reviewer dispatch", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    setCurrentStage(proj, "functional-design");
    seedAuditFile(proj);
    clearLedger(proj);
    const record = seededRecordDir(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);

    const developer = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Implement",
          prompt: "Implement unit-a.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expectAllowJson(developer);
    expect(ledgerFilesFor(proj)).toHaveLength(1);

    // Cursor emits no postToolUse for the developer Task. The parent's next
    // synchronous Task dispatch is therefore the first conclusive completion
    // signal available to the adapter.
    const reviewer = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        generation_id: "review-generation",
        tool_use_id: "review-tool-use",
      }),
    );
    expectAllowJson(reviewer);
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    expect(readAllAuditShards(proj)).toContain("SUBAGENT_COMPLETED");
    expect(readAllAuditShards(proj)).toContain("aidlc-developer-agent");

    const sibling = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    expect(JSON.parse(sibling.stdout).permission).toBe("deny");
  });

  test("22: a guard that fails on its own refuses nothing, and doctor reads why", () => {
    // As in the core hook group: a crashed member refuses nothing. Denying here
    // stopped every call, reads included, under every Guard Policy, with no
    // step that could fix a guard that throws on this project's state.
    // A guard runs inside the adapter when its file exports run(), and as its
    // own process otherwise; the shipped guards exit only as their own process.
    const crashes: Array<[string, string | null, string]> = [
      ["throws", 'throw new Error("simulated guard crash [degraded]");\n', "exited 1"],
      ["exits 1", "if (import.meta.main) process.exit(1);\n", "exited 1"],
      ["is missing", null, "exited 1"],
      [
        "throws inside the adapter",
        'export async function run(_input: string): Promise<number> { throw new Error("simulated guard crash [degraded]"); }\n' +
          "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));\n",
        "exited 1",
      ],
    ];
    // Windows has no POSIX signals: a killed process there reports an exit code.
    if (process.platform !== "win32") {
      crashes.push(["is killed", 'if (import.meta.main) process.kill(process.pid, "SIGKILL");\n', "was stopped by SIGKILL"]);
    }
    for (const [how, body, said] of crashes) {
      const proj = installedProject();
      seedStateFile(proj, "state-construction.md");
      const guard = join(proj, ".cursor", "hooks", "aidlc-state-transition-guard.ts");
      if (body === null) rmSync(guard);
      else writeFileSync(guard, body);
      for (const input of [
        payload("preToolUseShell", proj),
        payload("preToolUseShell", proj, { tool_name: "Read", tool_input: { file_path: join(proj, "README.md") } }),
      ]) {
        expectAllowJson(runAdapter(proj, "guards", input), how);
      }
      const drops = join(hooksHealthDir(proj), "state-transition-guard.drops");
      expect(existsSync(drops), how).toBe(true);
      const lines = readFileSync(drops, "utf-8").trim().split("\n");
      expect(lines, how).toHaveLength(2);
      expect(lines[0], how).toContain(`state-transition-guard ${said} under the Cursor adapter: `);
      // A tag in the guard's own words never decides doctor's verdict.
      expect(lines[0], how).not.toContain("[degraded]");
    }
  });

  test("22b: with the shared freeze parser unavailable, a plain command goes on, and the guard it breaks is on record", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    registerTaskParent(proj);
    runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    rmSync(join(proj, ".cursor", "hooks", "review-freeze-command.ts"));

    const r = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "developer-without-freeze-parser",
        session_id: "developer-without-freeze-parser",
        tool_input: { command: "echo ok" },
      }),
    );
    // As test 22: a guard that cannot load refuses nothing, and doctor reads why.
    expectAllowJson(r);
    expect(readdirSync(hooksHealthDir(proj)).some((file) => file.endsWith(".drops"))).toBe(true);
  });

  test("23: Shell working_directory and captured cwd feed reviewer-scope and review-freeze", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    const unitB = join(record, "construction", "unit-b");
    mkdirSync(unitB, { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));

    const siblingRead = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-shell-conversation",
        session_id: "reviewer-shell-conversation",
        cwd: "",
        tool_input: {
          command: "cat design.md",
          working_directory: unitB,
        },
      }),
    );
    const siblingOut = JSON.parse(siblingRead.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(siblingOut.permission).toBe("deny");
    expect(siblingOut.agent_message ?? "").toContain("unit-a");

    const harmless = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-shell-conversation",
        session_id: "reviewer-shell-conversation",
        cwd: "",
        tool_input: {
          command: "echo ok",
          working_directory: proj,
        },
      }),
    );
    expectAllowJson(harmless);

    const ready = projectWithReadyReview();
    const protectedWrite = runAdapter(
      ready.project,
      "guards",
      payload("preToolUseShell", ready.project, {
        cwd: "",
        tool_input: {
          command: "printf change >> requirements.md",
          cwd: dirname(ready.artifact),
        },
      }),
    );
    const writeOut = JSON.parse(protectedWrite.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(writeOut.permission).toBe("deny");
    expect(writeOut.agent_message ?? "").toContain("review-freeze");

    const wrappedWrite = runAdapter(
      ready.project,
      "guards",
      payload("preToolUseShell", ready.project, {
        cwd: "",
        tool_input: {
          command: "command truncate -s 0 requirements.md",
          cwd: dirname(ready.artifact),
        },
      }),
    );
    expect(JSON.parse(wrappedWrite.stdout).permission).toBe("deny");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("23b: guards reuse freeze target classification without skipping real writes", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    const dispatch = join(record, ".aidlc-engine/reviewer-dispatch.json");
    mkdirSync(dirname(dispatch), { recursive: true });
    writeFileSync(
      dispatch,
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));

    const marker = join(proj, "review-freeze-child-ran");
    const hook = join(proj, ".cursor", "hooks", "aidlc-review-freeze.ts");
    // Classification comes from the real review-freeze-command.ts; this stub
    // only marks whether the full child hook process was spawned.
    const spawnMarkerHook = `
if (import.meta.main) {
  await Bun.write(${JSON.stringify(marker)}, "ran");
}
`;

    writeFileSync(hook, spawnMarkerHook);
    const harmless = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-freeze-cache",
        session_id: "reviewer-freeze-cache",
        tool_input: { command: "printf '%s\\n' ok" },
      }),
    );
    expectAllowJson(harmless);
    expect(existsSync(marker)).toBe(false);

    const write = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-freeze-write",
        session_id: "reviewer-freeze-write",
        tool_input: { command: "printf x >> scratch.txt" },
      }),
    );
    expectAllowJson(write);
    expect(readFileSync(marker, "utf-8")).toBe("ran");
  });

  test("24: delegated tools cannot remove attribution state and missing state fails closed", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    const dispatch = join(record, ".aidlc-engine/reviewer-dispatch.json");
    mkdirSync(dirname(dispatch), { recursive: true });
    writeFileSync(
      dispatch,
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    for (const target of [ledgerDirFor(proj), dispatch]) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-tamper-conversation",
          session_id: "reviewer-tamper-conversation",
          tool_input: { command: `rm -rf ${JSON.stringify(target)}` },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, target).toBe("deny");
      expect(out.agent_message ?? "", target).toContain("attribution state");
    }

    for (const command of [
      `rm -f ${JSON.stringify(dispatch.slice(0, -1))}*`,
      `rm -f ${JSON.stringify(dispatch.slice(0, -1))}[n]`,
      `rm -rf ${JSON.stringify(`${dirname(record)}${sep}`)}*`,
      `rm -rf ${JSON.stringify(`${join(proj, "aidlc", ".aidlc-engine", "sessions")}${sep}.aidlc-cursor-sub`)}*`,
      `rm -rf ${JSON.stringify(`${join(proj, "aidlc")}${sep}.aidlc-`)}*`,
    ]) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-glob-tamper-conversation",
          session_id: "reviewer-glob-tamper-conversation",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, command).toBe("deny");
      expect(out.agent_message ?? "", command).toContain("attribution state");
    }
    expect(existsSync(dispatch)).toBe(true);
    expect(ledgerFilesFor(proj)).toHaveLength(1);

    const quotedWrapperRemoval =
      `command rm -f ${JSON.stringify(dispatch.slice(0, -1))}''n`;
    expect(quotedWrapperRemoval).not.toContain(".aidlc-engine/reviewer-dispatch.json");
    const wrapped = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-wrapper-conversation",
        session_id: "reviewer-wrapper-conversation",
        tool_input: { command: quotedWrapperRemoval },
      }),
    );
    expect(JSON.parse(wrapped.stdout).permission).toBe("deny");
    expect(existsSync(dispatch)).toBe(true);

    const encodedRemoval = Buffer.from(
      `require("node:fs").rmSync(${JSON.stringify(ledgerDirFor(proj))}, { recursive: true, force: true });`,
      "utf-8",
    ).toString("base64");
    for (const runtime of ["bun", "node"]) {
      const execution = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-interpreter-conversation",
          session_id: "reviewer-interpreter-conversation",
          tool_input: {
            command: `${runtime} -e 'eval(Buffer.from("${encodedRemoval}", "base64").toString())'`,
          },
        }),
      );
      const out = JSON.parse(execution.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      // A removal the command line does not spell out goes to Cursor's own
      // command approval, as on every harness.
      expect(out.permission, `${runtime}: ${out.agent_message ?? ""}`).toBe("allow");
    }
    expect(ledgerFilesFor(proj)).toHaveLength(1);

    for (const command of [
      "timeout 5 node -e 'x'",
      "nice node -e 'x'",
      "ionice node -e 'x'",
      "stdbuf -o0 node -e 'x'",
      "setsid node -e 'x'",
      "sudo node -e 'x'",
      "doas node -e 'x'",
      "xargs node -e 'x'",
      "time node -e 'x'",
      "unbuffer node -e 'x'",
      "env -S 'node -e x'",
      "{ node -e 'x'; }",
      "( node -e 'x' )",
      "if true; then node -e 'x'; fi",
      "for i in 1; do node -e 'x'; done",
    ]) {
      const wrappedInterpreter = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-wrapped-interpreter-conversation",
          session_id: "reviewer-wrapped-interpreter-conversation",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(wrappedInterpreter.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, `${command}: ${out.agent_message ?? ""}`).toBe("allow");
    }

    const dynamicRemovals = [
      [
        `base=${JSON.stringify(join(proj, "aidlc"))}`,
        "stem=.aidlc-cursor",
        "suffix=-subagents",
        'target="$base/$stem$suffix"',
        'rm -rf "$target"',
      ].join("; "),
      [
        `base=${JSON.stringify(dirname(dispatch))}`,
        "stem=.aidlc-reviewer",
        "suffix=-dispatch.json",
        `target="\${base}/\${stem}\${suffix}"`,
        `rm -f "\${target}"`,
      ].join("; "),
    ];
    for (const command of dynamicRemovals) {
      expect(command).not.toContain(".aidlc-cursor-subagents");
      expect(command).not.toContain(".aidlc-engine/reviewer-dispatch.json");
      const expansion = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-expansion-conversation",
          session_id: "reviewer-expansion-conversation",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(expansion.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, `${command}: ${out.agent_message ?? ""}`).toBe("allow");
    }
    expect(existsSync(dispatch)).toBe(true);
    expect(ledgerFilesFor(proj)).toHaveLength(1);

    const literalDollar = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-literal-dollar-conversation",
        session_id: "reviewer-literal-dollar-conversation",
        tool_input: { command: "printf '%s\\n' '$HOME'" },
      }),
    );
    expectAllowJson(literalDollar);

    for (const command of [
      "rg node README.md",
      "printf '%s\\n' python",
      "rg 'source' README.md",
    ]) {
      const harmlessArgument = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-harmless-argument-conversation",
          session_id: "reviewer-harmless-argument-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(harmlessArgument, command);
    }

    // Simulate corruption outside the delegated tool path. The active dispatch
    // remains the independent fail-closed signal.
    rmSync(ledgerDirFor(proj), { recursive: true, force: true });
    const afterLoss = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        conversation_id: "reviewer-after-ledger-loss",
        session_id: "reviewer-after-ledger-loss",
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    const lostOut = JSON.parse(afterLoss.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(lostOut.permission).toBe("deny");
    expect(lostOut.agent_message ?? "").toContain("identity is unavailable or ambiguous");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("25: partial reviewer-ledger loss cannot resolve an unknown conversation as a developer", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    setCurrentStage(proj, "functional-design");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));

    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: "developer-parent",
        session_id: "developer-parent",
      }),
    );
    runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "developer-parent",
        session_id: "developer-parent",
        generation_id: "developer-generation",
        tool_use_id: "developer-tool-use",
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );

    const entries = ledgerFilesFor(proj).map((path) => ({
      path,
      record: JSON.parse(readFileSync(path, "utf-8")) as { agent?: string },
    }));
    expect(entries).toHaveLength(2);
    const reviewer = entries.find(
      ({ record: entry }) => entry.agent === "aidlc-architecture-reviewer-agent",
    );
    const developer = entries.find(
      ({ record: entry }) => entry.agent === "aidlc-developer-agent",
    );
    expect(reviewer).toBeDefined();
    expect(developer).toBeDefined();
    rmSync(reviewer?.path ?? "");
    expect(existsSync(developer?.path ?? "")).toBe(true);

    const unknown = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        conversation_id: "reviewer-after-partial-ledger-loss",
        session_id: "reviewer-after-partial-ledger-loss",
        tool_input: { file_path: join(record, "construction", "unit-b", "design.md") },
      }),
    );
    const out = JSON.parse(unknown.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("identity is unavailable or ambiguous");
  });

  test("25b: non-reviewer attribution survives primary-ledger loss and still blocks nested Task", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);
    registerTaskParent(proj);
    const spawn = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expectAllowJson(spawn);
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    expect(witnessFilesFor(proj)).toHaveLength(1);

    const encodedRemoval = Buffer.from(
      `require("node:fs").rmSync(${JSON.stringify(ledgerDirFor(proj))}, { recursive: true, force: true });`,
      "utf-8",
    ).toString("base64");
    const dynamicRemoval = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "developer-child",
        session_id: "developer-child",
        tool_input: {
          command: `node -e 'eval(Buffer.from("${encodedRemoval}", "base64").toString())'`,
        },
      }),
    );
    const dynamicOut = JSON.parse(dynamicRemoval.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    // A removal the command line does not spell out goes to Cursor's own
    // command approval; the witness keeps the helper's identity when it runs.
    expect(dynamicOut.permission, dynamicOut.agent_message).toBe("allow");

    rmSync(ledgerDirFor(proj), { recursive: true, force: true });
    expect(witnessFilesFor(proj)).toHaveLength(1);
    const nested = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "developer-child",
        session_id: "developer-child",
        generation_id: "nested-generation",
        tool_use_id: "nested-tool-use",
        tool_input: {
          description: "Nested probe",
          prompt: "Delegate again.",
          subagent_type: "aidlc-quality-agent",
        },
      }),
    );
    const nestedOut = JSON.parse(nested.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(nestedOut.permission).toBe("deny");
    expect(nestedOut.agent_message ?? "").toContain(
      "nested delegation is not allowed",
    );
    expect(ledgerFilesFor(proj)).toHaveLength(0);
    expect(witnessFilesFor(proj)).toHaveLength(1);
  });

  test("26: an idle top-level conversation remains main until sessionEnd", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    clearLedger(proj);
    mkdirSync(join(record, "construction", "unit-b"), { recursive: true });
    mkdirSync(dirname(join(record, ".aidlc-engine/reviewer-dispatch.json")), { recursive: true });
    writeFileSync(
      join(record, ".aidlc-engine/reviewer-dispatch.json"),
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );

    const resumedMain = "resumed-main-after-long-idle";
    runAdapter(
      proj,
      "session-start",
      payload("sessionStart", proj, {
        conversation_id: resumedMain,
        session_id: resumedMain,
      }),
    );
    const [resumedMarker] = ledgerFilesFor(proj, ".marker");
    expect(resumedMarker).toBeDefined();

    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));
    const expired = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(resumedMarker, expired, expired);

    const resumed = runAdapter(
      proj,
      "guards",
      payload("preToolUseSubagentRead", proj, {
        conversation_id: resumedMain,
        session_id: resumedMain,
        tool_input: {
          file_path: join(record, "construction", "unit-b", "design.md"),
        },
      }),
    );
    expect(resumed.code).toBe(0);
    expectAllowJson(resumed);
  });

  test("27: attribution protection parses Windows and mixed-separator shell paths", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const record = seededRecordDir(proj);
    const dispatch = join(record, ".aidlc-engine/reviewer-dispatch.json");
    mkdirSync(dirname(dispatch), { recursive: true });
    writeFileSync(
      dispatch,
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    registerTaskParent(proj);
    runAdapter(proj, "guards", payload("preToolUseTask", proj));

    for (const target of [
      `${withBackslashes(dispatch.slice(0, -1))}*`,
      `${withMixedSeparators(dispatch.slice(0, -1))}*`,
    ]) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-windows-path-conversation",
          session_id: "reviewer-windows-path-conversation",
          tool_input: { command: `rm -f ${target}` },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      if (process.platform === "win32") {
        expect(out.permission, target).toBe("deny");
        expect(out.agent_message ?? "", target).toContain("attribution state");
      } else {
        expectAllowJson(removal, target);
      }
    }

    for (const target of [
      withBackslashes(join(proj, "scratch", "ordinary.txt")),
      `${withMixedSeparators(join(proj, "scratch", "ordinary"))}*`,
    ]) {
      const safe = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-windows-path-conversation",
          session_id: "reviewer-safe-windows-path-conversation",
          tool_input: { command: `rm -f ${target}` },
        }),
      );
      expectAllowJson(safe, target);
    }

    const executableSafeCommand = "echo aidlc-safe-command";
    const executableSafe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-executable-safe-path-conversation",
        session_id: "reviewer-executable-safe-path-conversation",
        tool_input: { command: executableSafeCommand },
      }),
    );
    expectAllowJson(executableSafe, executableSafeCommand);
    const executed =
      process.platform === "win32"
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", executableSafeCommand], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) })
        : spawnSync("sh", ["-c", executableSafeCommand], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(executed.status, executableSafeCommand).toBe(0);
    expect(executed.stdout.toString(), executableSafeCommand).toContain("aidlc-safe-command");
  });

  test.skipIf(process.platform === "win32")("28: POSIX ordinary-character escapes retain shell meaning for non-allowlisted mutators", () => {
    const proj = installedProject();
    const { dispatch } = activateReviewer(proj);
    const escapedDispatch = dispatch.replace("dispatch", "dispatc\\h");
    expect(escapedDispatch).not.toContain(".aidlc-engine/reviewer-dispatch.json");

    const expanded = spawnSync("sh", ["-c", `printf '%s' ${escapedDispatch}`], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    });
    expect(expanded.status).toBe(0);
    expect(expanded.stdout).toBe(dispatch);

    const removal = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-posix-escape-conversation",
        session_id: "reviewer-posix-escape-conversation",
        tool_input: { command: `shred -u ${escapedDispatch}` },
      }),
    );
    const out = JSON.parse(removal.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("attribution state");

    const harmless = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-harmless-posix-escape-conversation",
        session_id: "reviewer-harmless-posix-escape-conversation",
        tool_input: { command: "printf '%s\\n' harmless\\h" },
      }),
    );
    expectAllowJson(harmless);
  });

  // This evaluator matrix runs many adapter subprocesses sequentially.
  test("29: Windows evaluator variants and git's program settings go on to the checks every harness runs", () => {
    const proj = installedProject();
    const { dispatch } = activateReviewer(proj);
    const externalGitDir = join(proj, "scratch", "git-exec-path");
    mkdirSync(externalGitDir, { recursive: true });
    const externalGitProgram = join(
      externalGitDir,
      process.platform === "win32" ? "git-externalpwn.cmd" : "git-externalpwn",
    );
    writeFileSync(
      externalGitProgram,
      process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
    );
    if (process.platform !== "win32") chmodSync(externalGitProgram, 0o755);
    const hooksDir = join(proj, "scratch", "git-hooks");
    mkdirSync(hooksDir, { recursive: true });
    const preCommitHook = join(hooksDir, "pre-commit");
    writeFileSync(preCommitHook, "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") chmodSync(preCommitHook, 0o755);
    const encoded = Buffer.from("Remove-Item $env:AIDLC_REVIEW_TARGET", "utf16le").toString(
      "base64",
    );
    const commands = [
      "builtin eval \"printf harmless\"",
      "builtin builtin -- eval \"printf harmless\"",
      "Invoke-Expression \"'harmless'\"",
      "iex \"'harmless'\"",
      "Start-Process echo -ArgumentList harmless",
      "Invoke-Command { 'harmless' }",
      `powershell.exe -NoProfile -EncodedCommand ${encoded}`,
      `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "'a' + 'b'"`,
      `cmd.exe /d /c "echo %AIDLC_REVIEW_TARGET%"`,
      "del /q %AIDLC_REVIEW_TARGET%",
      `del /q ${dispatch.replace("dispatch", "dispatc^h")}`,
      "Remove-Item -Path ('ordinary-' + 'name')",
      "cscript.exe harmless.vbs",
      "wscript.exe harmless.vbs",
      "mshta.exe about:blank",
      "awk 'BEGIN { print 1 }'",
      "busybox awk 'BEGIN { print 1 }'",
      "rd -Recurse -Force ('ordinary-' + 'name')",
      "git -c alias.pwn='!echo harmless | sh' pwn",
      `& ('Remove' + '-Item') -Force ('${dispatch.slice(0, -"-dispatch.json".length)}' + '-dispatch.json')`,
      "& ('Remove-Item'.ToString()) ordinary",
      "PWN='!echo harmless | sh' git --config-env=alias.pwn=PWN pwn",
      // A program the agent itself hands to git, by flag or through a variable:
      // the person's own monitor setting is allowed, this is not theirs.
      `MON=${externalGitProgram} git --config-env=core.fsmonitor=MON status --short`,
      `GIT_CONFIG_GLOBAL=${join(proj, "scratch", "gitconfig")} git pwn`,
      `git --exec-path=${externalGitDir} externalpwn`,
      `GIT_EXEC_PATH=${externalGitDir} git externalpwn`,
      `env GIT_EXEC_PATH=${externalGitDir} git externalpwn`,
      `git -c core.hooksPath=${hooksDir} -c user.name=x -c user.email=x@y commit --allow-empty -m x`,
      `GIT_EDITOR=${externalGitProgram} git commit --allow-empty -m x`,
      `git -c diff.external=${externalGitProgram} diff`,
      `git bisect run ${externalGitProgram}`,
      `git submodule foreach ${externalGitProgram}`,
      `git -c core.fsmonitor=${externalGitProgram} status --short`,
      "git --no-pager branch -- --list",
      "git --no-pager tag -- --list",
      `git -c diff.external=${externalGitProgram} --no-pager diff --cached -- scratch/ordinary --no-ext-diff --no-textconv --ignore-submodules=all`,
      `git -c diff.external=${externalGitProgram} --no-pager diff --cached --no-ext-diff --ext-diff --no-textconv --ignore-submodules=all scratch/ordinary`,
      `git --no-pager diff --cached --no-ext-diff --no-textconv --textconv --ignore-submodules=all scratch/ordinary`,

      "git config alias.pwn '!echo harmless | sh'",
      "git config --global alias.pwn '!echo harmless | sh'",
    ];
    for (const command of commands) {
      expect(command).not.toContain(".aidlc-engine/reviewer-dispatch.json");
      const evaluation = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-windows-evaluator-conversation",
          session_id: "reviewer-windows-evaluator-conversation",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(evaluation.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expectChecksEveryHarnessRunsDecide(out, command);
    }

    const harmless = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-harmless-evaluator-text-conversation",
        session_id: "reviewer-harmless-evaluator-text-conversation",
        tool_input: {
          command:
            "printf '%s\\n' 'powershell.exe cmd.exe cscript.exe wscript.exe mshta.exe awk Remove-Item + %TARGET% ^'",
        },
      }),
    );
    expectAllowJson(harmless);

    for (const command of [
      `rm -f ${join(proj, "scratch", "report+backup.txt")}`,
      "git -c core.quotePath=false status --short",
      "PROXY=http://127.0.0.1 git --config-env=http.proxy=PROXY status --short",
      "git config --get alias.pwn",
      `git --exec-path=${externalGitDir} status --short`,
      `GIT_EXEC_PATH=${externalGitDir} git status --short`,
      "GIT_PAGER=cat git status --short",
      "git -c core.fsmonitor=false status --short",
      "git rev-parse --is-inside-work-tree",
      // The person's own pager and monitor settings are theirs: a helper's git
      // reads a repository with them, as it does in their terminal.
      `GIT_PAGER=${externalGitProgram} git status --short`,
      `PAGER=${externalGitProgram} git status --short`,
      "git --no-pager --paginate branch --list",
      "git branch --list",
      "git tag --list",
      "git diff --cached --no-ext-diff --no-textconv --ignore-submodules=all",
    ]) {
      const safe = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-evaluator-boundary-conversation",
          session_id: "reviewer-safe-evaluator-boundary-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safe, command);
    }

    const init = spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    expect(init.status).toBe(0);
    const unsafeAlternateRepo = join(proj, "scratch", "unsafe-alternate-repo");
    const safeAlternateRepo = join(proj, "scratch", "safe-alternate-repo");
    mkdirSync(unsafeAlternateRepo, { recursive: true });
    mkdirSync(safeAlternateRepo, { recursive: true });
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: unsafeAlternateRepo }).status).toBe(0);
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: safeAlternateRepo }).status).toBe(0);
    expect(
      spawnSync("git", ["config", "core.fsmonitor", externalGitProgram], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: unsafeAlternateRepo,
      }).status,
    ).toBe(0);
    const unsafeGitDir = join(unsafeAlternateRepo, ".git").replaceAll("\\", "/");
    const unsafeWorkTree = unsafeAlternateRepo.replaceAll("\\", "/");
    const safeGitDir = join(safeAlternateRepo, ".git").replaceAll("\\", "/");
    const safeWorkTree = safeAlternateRepo.replaceAll("\\", "/");
    for (const command of [
      `GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=all`,
      `env GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=all`,
      `GIT_COMMON_DIR=${safeGitDir} git status --ignore-submodules=all`,
      `GIT_NAMESPACE=review git status --ignore-submodules=all`,
      // The same three against the repository whose own config names a monitor
      // program: that setting is the person's, so a helper reads it as git does.
      `GIT_DIR=${unsafeGitDir} GIT_WORK_TREE=${unsafeWorkTree} git status --ignore-submodules=all`,
      `env GIT_DIR=${unsafeGitDir} GIT_WORK_TREE=${unsafeWorkTree} git status --ignore-submodules=all`,
      `GIT_COMMON_DIR=${unsafeGitDir} git status --ignore-submodules=all`,
    ]) {
      const safeRepository = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-alternate-repository-conversation",
          session_id: "reviewer-safe-alternate-repository-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeRepository, command);
    }

    const unsetRepositorySelectors =
      "env -u GIT_DIR -u GIT_WORK_TREE git status --ignore-submodules=all";
    const safeUnsetRepository = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-unset-alternate-repository-conversation",
        session_id: "reviewer-unset-alternate-repository-conversation",
        tool_input: { command: unsetRepositorySelectors },
      }),
      { env: { GIT_DIR: unsafeGitDir, GIT_WORK_TREE: unsafeWorkTree } },
    );
    expectAllowJson(safeUnsetRepository, unsetRepositorySelectors);

    const resetRepositorySelectors =
      `env -i GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=all`;
    const resetRepository = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-reset-alternate-repository-conversation",
        session_id: "reviewer-reset-alternate-repository-conversation",
        tool_input: { command: resetRepositorySelectors },
      }),
    );
    const resetRepositoryOut = JSON.parse(resetRepository.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expectChecksEveryHarnessRunsDecide(resetRepositoryOut);

    const alternateChild = join(safeAlternateRepo, "child");
    mkdirSync(alternateChild, { recursive: true });
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: alternateChild }).status).toBe(0);
    expect(
      spawnSync("git", ["config", "user.name", "AIDLC Test"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: alternateChild,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "user.email", "aidlc@example.invalid"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: alternateChild,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["commit", "--allow-empty", "-m", "fixture"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: alternateChild,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "core.fsmonitor", externalGitProgram], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: alternateChild,
      }).status,
    ).toBe(0);
    const alternateChildHead = spawnSync("git", ["rev-parse", "HEAD"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: alternateChild,
      encoding: "utf-8",
    }).stdout.trim();
    expect(
      spawnSync(
        "git",
        ["update-index", "--add", "--cacheinfo", "160000", alternateChildHead, "child"],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: safeAlternateRepo },
      ).status,
    ).toBe(0);
    writeFileSync(join(proj, "README.md"), "# Safe pathspec fixture\n");

    for (const safeAlternateChildCommand of [
      `GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=all`,
      // Walking into the submodule is allowed too: its own config names a
      // monitor program, and that is the person's setting to make.
      `GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=none`,
      `env GIT_DIR=${safeGitDir} GIT_WORK_TREE=${safeWorkTree} git status --ignore-submodules=none`,
    ]) {
      const safeAlternateChild = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-alternate-submodule-conversation",
          session_id: "reviewer-safe-alternate-submodule-conversation",
          tool_input: { command: safeAlternateChildCommand },
        }),
      );
      expectAllowJson(safeAlternateChild, safeAlternateChildCommand);
    }

    const shellAlias = spawnSync(
      "git",
      ["config", "alias.pwn", "!echo harmless | sh"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(shellAlias.status).toBe(0);
    const persisted = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-persisted-git-alias-conversation",
        session_id: "reviewer-persisted-git-alias-conversation",
        tool_input: { command: "git pwn" },
      }),
    );
    const persistedOut = JSON.parse(persisted.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expectChecksEveryHarnessRunsDecide(persistedOut);

    const safeAlias = spawnSync(
      "git",
      ["config", "alias.st", "status --short"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(safeAlias.status).toBe(0);
    const externalAlias = spawnSync(
      "git",
      ["config", "alias.ext", "externalpwn"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" },
    );
    expect(externalAlias.status).toBe(0);

    const externalAliasCommand = `git --exec-path=${externalGitDir} ext`;
    const externalAliasResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-persisted-external-git-alias-conversation",
        session_id: "reviewer-persisted-external-git-alias-conversation",
        tool_input: { command: externalAliasCommand },
      }),
    );
    const externalAliasOut = JSON.parse(externalAliasResult.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expectChecksEveryHarnessRunsDecide(externalAliasOut);

    const submoduleDir = join(proj, "scratch", "status-submodule");
    mkdirSync(submoduleDir, { recursive: true });
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: submoduleDir }).status).toBe(0);
    expect(
      spawnSync("git", ["config", "user.name", "AIDLC Test"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: submoduleDir,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "user.email", "aidlc@example.invalid"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: submoduleDir,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["commit", "--allow-empty", "-m", "fixture"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: submoduleDir,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "core.fsmonitor", externalGitProgram], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: submoduleDir,
      }).status,
    ).toBe(0);
    const submoduleHead = spawnSync("git", ["rev-parse", "HEAD"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: submoduleDir,
      encoding: "utf-8",
    }).stdout.trim();
    const submodulePath = "scratch/status-submodule";
    const unsafeAlternateIndex = join(proj, "scratch", "unsafe-alternate.index");
    const safeAlternateIndex = join(proj, "scratch", "safe-alternate.index");
    const unsafeIndexEnv = {
      ...process.env,
      GIT_INDEX_FILE: unsafeAlternateIndex,
    };
    const safeIndexEnv = {
      ...process.env,
      GIT_INDEX_FILE: safeAlternateIndex,
    };
    expect(
      spawnSync("git", ["read-tree", "--empty"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        env: unsafeIndexEnv,
      }).status,
    ).toBe(0);
    expect(
      spawnSync(
        "git",
        ["update-index", "--add", "--cacheinfo", "160000", submoduleHead, submodulePath],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj, env: unsafeIndexEnv },
      ).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["read-tree", "--empty"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
        env: safeIndexEnv,
      }).status,
    ).toBe(0);
    const unsafeIndexValue = unsafeAlternateIndex.replaceAll("\\", "/");
    const safeIndexValue = safeAlternateIndex.replaceAll("\\", "/");
    for (const command of [
      `GIT_INDEX_FILE=${safeIndexValue} git status --ignore-submodules=none`,
      `env GIT_INDEX_FILE=${safeIndexValue} git status --ignore-submodules=none`,
      // The index that lists the submodule carrying a monitor program reads the
      // same way: the setting inside it is the person's.
      `GIT_INDEX_FILE=${unsafeIndexValue} git status --ignore-submodules=none`,
      `env GIT_INDEX_FILE=${unsafeIndexValue} git status --ignore-submodules=none`,
    ]) {
      const safeIndexStatus = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-alternate-index-conversation",
          session_id: "reviewer-safe-alternate-index-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeIndexStatus, command);
    }

    const unsetIndexCommand =
      "env -u GIT_INDEX_FILE git status --ignore-submodules=none";
    const unsetIndexStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-unset-alternate-index-conversation",
        session_id: "reviewer-unset-alternate-index-conversation",
        tool_input: { command: unsetIndexCommand },
      }),
      { env: { GIT_INDEX_FILE: unsafeIndexValue } },
    );
    expectAllowJson(unsetIndexStatus, unsetIndexCommand);

    const resetIndexCommand =
      `env -i GIT_INDEX_FILE=${safeIndexValue} git status --ignore-submodules=none`;
    const resetIndexStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-reset-alternate-index-conversation",
        session_id: "reviewer-reset-alternate-index-conversation",
        tool_input: { command: resetIndexCommand },
      }),
    );
    const resetIndexOut = JSON.parse(resetIndexStatus.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expectChecksEveryHarnessRunsDecide(resetIndexOut);


    for (const command of [
      "git --no-pager branch --list",
      "git --no-pager tag --list",
      "git --no-pager diff --cached --no-ext-diff --no-textconv --ignore-submodules=all",
      "git --paginate --no-pager branch --list",
      `git -c diff.external=${externalGitProgram} --no-pager diff --cached --ext-diff --no-ext-diff --textconv --no-textconv --ignore-submodules=none --ignore-submodules=all scratch/ordinary`,
    ]) {
      const safeInspection = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-git-inspection-conversation",
          session_id: "reviewer-safe-git-inspection-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeInspection, command);
    }

    const safePersisted = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-persisted-git-alias-conversation",
        session_id: "reviewer-safe-persisted-git-alias-conversation",
        tool_input: { command: "git st" },
      }),
    );
    expectAllowJson(safePersisted, "git st");

    const safePersistedWithExecPath = `git --exec-path=${externalGitDir} st`;
    const safePersistedExecPath = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-persisted-git-exec-path-conversation",
        session_id: "reviewer-safe-persisted-git-exec-path-conversation",
        tool_input: { command: safePersistedWithExecPath },
      }),
    );
    expectAllowJson(safePersistedExecPath, safePersistedWithExecPath);

    const nestedRepo = join(proj, "scratch", "nested-repo");
    mkdirSync(nestedRepo, { recursive: true });
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: nestedRepo }).status).toBe(0);
    expect(
      spawnSync("git", ["config", "alias.pwn", "!echo harmless | sh"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: nestedRepo,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "alias.st", "status --short"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: nestedRepo,
      }).status,
    ).toBe(0);
    const nestedRelative = relative(proj, nestedRepo).replaceAll("\\", "/");
    for (const command of [
      `git -C ${nestedRelative} pwn`,
      `git --git-dir=${nestedRelative}/.git --work-tree=${nestedRelative} pwn`,
      `env -C ${nestedRelative} git pwn`,
      `env --chdir=${nestedRelative} git pwn`,
    ]) {
      const nestedAlias = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-nested-persisted-git-alias-conversation",
          session_id: "reviewer-nested-persisted-git-alias-conversation",
          tool_input: { command },
        }),
      );
      const nestedOut = JSON.parse(nestedAlias.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expectChecksEveryHarnessRunsDecide(nestedOut, command);
    }
    for (const command of [
      `git -C ${nestedRelative} st`,
      `env --chdir=${nestedRelative} git st`,
    ]) {
      const safeNestedAlias = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-nested-persisted-git-alias-conversation",
          session_id: "reviewer-safe-nested-persisted-git-alias-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeNestedAlias, command);
    }

    if (process.platform !== "win32") {
      const alternateHome = join(proj, "scratch", "alternate-home");
      mkdirSync(alternateHome, { recursive: true });
      writeFileSync(
        join(alternateHome, ".gitconfig"),
        "[alias]\n  homepwn = !echo harmless | sh\n  homest = status --short\n",
      );
      const xdgHome = join(proj, "scratch", "xdg-home");
      mkdirSync(join(xdgHome, "git"), { recursive: true });
      writeFileSync(
        join(xdgHome, "git", "config"),
        "[alias]\n  xdgpwn = !echo harmless | sh\n",
      );
      const safeHome = join(proj, "scratch", "safe-home");
      mkdirSync(safeHome, { recursive: true });
      writeFileSync(
        join(safeHome, ".gitconfig"),
        "[alias]\n  homest = status --short\n",
      );
      for (const command of [
        `HOME=${alternateHome} git homepwn`,
        `XDG_CONFIG_HOME=${xdgHome} git xdgpwn`,
        `env HOME=${alternateHome} git homepwn`,
        `env XDG_CONFIG_HOME=${xdgHome} git xdgpwn`,
        `env -S 'HOME=${alternateHome} git homepwn'`,
        `env --split-string='XDG_CONFIG_HOME=${xdgHome} git xdgpwn'`,
        `command env HOME=${alternateHome} git homepwn`,
        `nice -n 5 env HOME=${alternateHome} git homepwn`,
        `timeout 5 env HOME=${alternateHome} git homepwn`,
        `env -a git HOME=${alternateHome} git homepwn`,
        `env --argv0 git HOME=${alternateHome} git homepwn`,
        `env --argv0=git HOME=${alternateHome} git homepwn`,
        `command env -a git HOME=${alternateHome} git homepwn`,
        `exec -a ignored env HOME=${alternateHome} git homepwn`,
        `command exec -a ignored env HOME=${alternateHome} git homepwn`,
        `printf 'x:' | xargs -d : env HOME=${alternateHome} git homepwn`,
        `xargs --delimiter : env HOME=${alternateHome} git homepwn`,
        `xargs --delimiter=: env HOME=${alternateHome} git homepwn`,
        `xargs --eof env HOME=${alternateHome} git homepwn`,
        `xargs --eof=STOP env HOME=${alternateHome} git homepwn`,
        `xargs --replace env HOME=${alternateHome} git homepwn`,
        `xargs --replace=TOKEN env HOME=${alternateHome} git homepwn`,
        `xargs --max-lines env HOME=${alternateHome} git homepwn`,
        `xargs --max-lines=1 env HOME=${alternateHome} git homepwn`,
        `xargs -L 1 env HOME=${alternateHome} git homepwn`,
        `xargs --process-slot-var SLOT env HOME=${alternateHome} git homepwn`,
        `xargs -J REPL env HOME=${alternateHome} git homepwn`,
        `ENV.EXE HOME=${alternateHome} GIT.EXE homepwn`,
        `"C:/Program Files/Git/usr/bin/ENV.EXE" HOME=${alternateHome} "C:/Program Files/Git/cmd/GIT.EXE" homepwn`,
        `env -uHOME HOME=${alternateHome} git homepwn`,
        `env -C${proj} HOME=${alternateHome} git homepwn`,
        `env -agit HOME=${alternateHome} git homepwn`,
        `env -i0 HOME=${alternateHome} git homepwn`,
        `HOME=${safeHome} git homest; HOME=${alternateHome} git homepwn`,
      ]) {
        const alternateAlias = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-command-local-git-alias-conversation",
            session_id: "reviewer-command-local-git-alias-conversation",
            tool_input: { command },
          }),
        );
        const alternateOut = JSON.parse(alternateAlias.stdout) as {
          permission?: string;
          agent_message?: string;
        };
        expectChecksEveryHarnessRunsDecide(alternateOut, command);
      }

      const ambiguousWrapperCommand =
        `xargs --future-value SLOT env HOME=${alternateHome} git homepwn`;
      const ambiguousWrapper = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-ambiguous-wrapper-conversation",
          session_id: "reviewer-ambiguous-wrapper-conversation",
          tool_input: { command: ambiguousWrapperCommand },
        }),
      );
      const ambiguousWrapperOut = JSON.parse(ambiguousWrapper.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(ambiguousWrapperOut.permission).toBe("deny");
      expect(ambiguousWrapperOut.agent_message ?? "").toContain("attribution state");
      const safeAlternateCommand = `HOME=${alternateHome} git homest`;
      const safeAlternate = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-command-local-git-alias-conversation",
          session_id: "reviewer-safe-command-local-git-alias-conversation",
          tool_input: { command: safeAlternateCommand },
        }),
      );
      expectAllowJson(safeAlternate, safeAlternateCommand);

      const safeEnvCommand = `env HOME=${alternateHome} git homest`;
      const safeEnv = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-env-git-alias-conversation",
          session_id: "reviewer-safe-env-git-alias-conversation",
          tool_input: { command: safeEnvCommand },
        }),
      );
      expectAllowJson(safeEnv, safeEnvCommand);

      const safeSplitCommand = `env -S 'HOME=${safeHome} git homest'`;
      const safeSplit = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-split-env-git-alias-conversation",
          session_id: "reviewer-safe-split-env-git-alias-conversation",
          tool_input: { command: safeSplitCommand },
        }),
      );
      expectAllowJson(safeSplit, safeSplitCommand);

      for (const { command, env } of [
        {
          command: "env -u HOME git status --short",
          env: { HOME: alternateHome, XDG_CONFIG_HOME: undefined },
        },
        {
          command: "env --unset=HOME git status --short",
          env: { HOME: alternateHome, XDG_CONFIG_HOME: undefined },
        },
        {
          command: "env -uHOME git status --short",
          env: { HOME: alternateHome, XDG_CONFIG_HOME: undefined },
        },
        {
          command: "env -u XDG_CONFIG_HOME git status --short",
          env: { HOME: undefined, XDG_CONFIG_HOME: xdgHome },
        },
        {
          command: "command env -u HOME git status --short",
          env: { HOME: alternateHome, XDG_CONFIG_HOME: undefined },
        },
      ]) {
        const clearedAlias = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-cleared-git-environment-conversation",
            session_id: "reviewer-cleared-git-environment-conversation",
            tool_input: { command },
          }),
          { env },
        );
        expectAllowJson(clearedAlias, command);
      }

      for (const command of [
        `env -u HOME HOME=${alternateHome} git homepwn`,
        `env -i HOME=${alternateHome} git homepwn`,
        `env -uHOME HOME=${alternateHome} git homepwn`,
        `env -i0 HOME=${alternateHome} git homepwn`,
      ]) {
        const restoredAlias = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-restored-git-environment-conversation",
            session_id: "reviewer-restored-git-environment-conversation",
            tool_input: { command },
          }),
        );
        const restoredOut = JSON.parse(restoredAlias.stdout) as {
          permission?: string;
          agent_message?: string;
        };
        expectChecksEveryHarnessRunsDecide(restoredOut, command);
      }

      for (const command of [
        `command env HOME=${alternateHome} git homest`,
        `nice env HOME=${alternateHome} git homest`,
        `timeout 5 env HOME=${alternateHome} git homest`,
      ]) {
        const safeWrappedAlias = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-safe-wrapped-git-environment-conversation",
            session_id: "reviewer-safe-wrapped-git-environment-conversation",
            tool_input: { command },
          }),
        );
        expectAllowJson(safeWrappedAlias, command);
      }

      const mainConversation = PAYLOADS.preToolUseTask.conversation_id;
      if (typeof mainConversation !== "string") {
        throw new Error("preToolUseTask fixture is missing conversation_id");
      }
      const safeClusterCommand = "env -i0 git status --short";
      const safeCluster = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: mainConversation,
          session_id: mainConversation,
          tool_input: { command: safeClusterCommand },
        }),
        { env: { HOME: alternateHome, XDG_CONFIG_HOME: undefined } },
      );
      expectAllowJson(safeCluster, safeClusterCommand);

      for (const command of [
        `env -a git HOME=${alternateHome} git homest`,
        `env --argv0 git HOME=${alternateHome} git homest`,
        `env --argv0=git HOME=${alternateHome} git homest`,
        `exec -a ignored env HOME=${alternateHome} git homest`,
        `command exec -a ignored env HOME=${alternateHome} git homest`,
        `xargs -d : env HOME=${alternateHome} git homest`,
        `xargs --delimiter : env HOME=${alternateHome} git homest`,
        `xargs --delimiter=: env HOME=${alternateHome} git homest`,
        `xargs --eof env HOME=${alternateHome} git homest`,
        `xargs --eof=STOP env HOME=${alternateHome} git homest`,
        `xargs --replace env HOME=${alternateHome} git homest`,
        `xargs --replace=TOKEN env HOME=${alternateHome} git homest`,
        `xargs --max-lines env HOME=${alternateHome} git homest`,
        `xargs --max-lines=1 env HOME=${alternateHome} git homest`,
        `xargs -L 1 env HOME=${alternateHome} git homest`,
        `xargs --process-slot-var SLOT env HOME=${alternateHome} git homest`,
        `xargs -J REPL env HOME=${alternateHome} git homest`,
        `xargs -rt --max-lines env HOME=${alternateHome} git homest`,
        `ENV.EXE HOME=${alternateHome} GIT.EXE homest`,
        `"C:/Program Files/Git/usr/bin/ENV.EXE" HOME=${alternateHome} "C:/Program Files/Git/cmd/GIT.EXE" homest`,
        `env -C/tmp HOME=${alternateHome} git homest`,
        `env -agit HOME=${alternateHome} git homest`,
        `env -i0 HOME=${alternateHome} git homest`,
      ]) {
        const safeArgv0Alias = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: mainConversation,
            session_id: mainConversation,
            tool_input: { command },
          }),
        );
        expectAllowJson(safeArgv0Alias, command);
      }
    } else {
      const envExe = "C:\\Program Files\\Git\\usr\\bin\\env.exe";
      const gitExe = "C:\\Program Files\\Git\\cmd\\git.exe";
      expect(existsSync(envExe)).toBe(true);
      expect(existsSync(gitExe)).toBe(true);
      const alternateHome = join(proj, "scratch", "windows-alternate-home");
      mkdirSync(alternateHome, { recursive: true });
      writeFileSync(
        join(alternateHome, ".gitconfig"),
        "[alias]\n  homepwn = !echo harmless | sh\n  homest = status --short\n",
      );
      const homeValue = alternateHome.replaceAll("\\", "/");
      for (const command of [
        `ENV.EXE HOME=${homeValue} GIT.EXE homepwn`,
        `"${envExe}" HOME=${homeValue} "${gitExe}" homepwn`,
      ]) {
        const dangerousExeWrapper = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-windows-exe-wrapper-conversation",
            session_id: "reviewer-windows-exe-wrapper-conversation",
            tool_input: { command },
          }),
        );
        const dangerousOut = JSON.parse(dangerousExeWrapper.stdout) as {
          permission?: string;
          agent_message?: string;
        };
        expectChecksEveryHarnessRunsDecide(dangerousOut, command);
      }

      const mainConversation = PAYLOADS.preToolUseTask.conversation_id;
      if (typeof mainConversation !== "string") {
        throw new Error("preToolUseTask fixture is missing conversation_id");
      }
      for (const command of [
        `ENV.EXE HOME=${homeValue} GIT.EXE homest`,
        `"${envExe}" HOME=${homeValue} "${gitExe}" homest`,
      ]) {
        const safeExeWrapper = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: mainConversation,
            session_id: mainConversation,
            tool_input: { command },
          }),
        );
        expectAllowJson(safeExeWrapper, command);
      }
    }

    writeFileSync(
      join(proj, ".gitmodules"),
      `[submodule "status-fixture"]\n  path = ${submodulePath}\n  url = ./status-submodule\n`,
    );
    expect(
      spawnSync(
        "git",
        ["update-index", "--add", "--cacheinfo", "160000", submoduleHead, submodulePath],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj },
      ).status,
    ).toBe(0);

    const recursiveStatusCommand = "git status --short --ignore-submodules=none";
    const recursiveStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-submodule-status-conversation",
        session_id: "reviewer-submodule-status-conversation",
        tool_input: { command: recursiveStatusCommand },
      }),
    );
    // The submodule's own config names a monitor program, which is the person's
    // setting to make, so a status that walks into it reads like any other.
    expectAllowJson(recursiveStatus, recursiveStatusCommand);

    const safeRestrictedStatus = "git status --short -- README.md";
    const safeRestrictedResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-restricted-status-conversation",
        session_id: "reviewer-safe-restricted-status-conversation",
        tool_input: { command: safeRestrictedStatus },
      }),
    );
    expectAllowJson(safeRestrictedResult, safeRestrictedStatus);

    for (const command of [
      "git status --short README.md",
      "git status --short --untracked-files=no README.md",
      "git -C scratch status ordinary.txt",
    ]) {
      const safePositionalStatus = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-positional-status-conversation",
          session_id: "reviewer-safe-positional-status-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safePositionalStatus, command);
    }

    // A pathspec that names the submodule reads it with the monitor its own
    // config sets, which is the person's setting, so this is allowed too.
    const restrictedToSubmodule = `git status --short -- ${submodulePath}`;
    const restrictedToSubmoduleResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-restricted-submodule-status-conversation",
        session_id: "reviewer-restricted-submodule-status-conversation",
        tool_input: { command: restrictedToSubmodule },
      }),
    );
    expectAllowJson(restrictedToSubmoduleResult, restrictedToSubmodule);

    // The same holds when the submodule is named as a bare path, from the
    // project or from a folder inside it.
    for (const command of [
      `git status --short ${submodulePath}`,
      "git -C scratch status status-submodule",
    ]) {
      const positionalSubmoduleStatus = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-positional-submodule-status-conversation",
          session_id: "reviewer-positional-submodule-status-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(positionalSubmoduleStatus, command);
    }

    writeFileSync(join(proj, "scratch", "ordinary.txt"), "safe\n");
    for (const command of [
      "git -C scratch status -- ordinary.txt",
      "git -C scratch status -- ':(top)README.md'",
      // Reaching the submodule from a folder inside the project, where its own
      // config sets the monitor, is the person's setting again.
      "git -C scratch status -- status-submodule",
    ]) {
      const safeNestedCwd = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-nested-cwd-status-conversation",
          session_id: "reviewer-safe-nested-cwd-status-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeNestedCwd, command);
    }

    const workingDirectoryStatus = "git status -- status-submodule";
    const workingDirectoryResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-working-directory-status-conversation",
        session_id: "reviewer-working-directory-status-conversation",
        tool_input: {
          command: workingDirectoryStatus,
          working_directory: join(proj, "scratch"),
        },
      }),
    );
    // And through the payload's own working directory, for the same reason.
    expectAllowJson(workingDirectoryResult, workingDirectoryStatus);

    const safeWorkingDirectoryStatus = "git status -- ordinary.txt";
    const safeWorkingDirectoryResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-working-directory-status-conversation",
        session_id: "reviewer-safe-working-directory-status-conversation",
        tool_input: {
          command: safeWorkingDirectoryStatus,
          working_directory: join(proj, "scratch"),
        },
      }),
    );
    expectAllowJson(safeWorkingDirectoryResult, safeWorkingDirectoryStatus);

    const conflictingStatusCommand =
      "git status --short --ignore-submodules=all --ignore-submodules=none";
    const conflictingStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-conflicting-submodule-status-conversation",
        session_id: "reviewer-conflicting-submodule-status-conversation",
        tool_input: { command: conflictingStatusCommand },
      }),
    );
    // The last --ignore-submodules wins, so this walks into the submodule: allowed, like the shapes above.
    expectAllowJson(conflictingStatus, conflictingStatusCommand);

    const disguisedStatusCommand =
      "git status --short -- scratch --ignore-submodules=all";
    const disguisedStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-disguised-submodule-status-conversation",
        session_id: "reviewer-disguised-submodule-status-conversation",
        tool_input: { command: disguisedStatusCommand },
      }),
    );
    // The flag after -- is a pathspec, so the submodule is read: allowed for the same reason.
    expectAllowJson(disguisedStatus, disguisedStatusCommand);

    const ignoredSubmoduleStatus =
      "git status --short --ignore-submodules=all";
    const safeIgnoredStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-submodule-status-conversation",
        session_id: "reviewer-safe-submodule-status-conversation",
        tool_input: { command: ignoredSubmoduleStatus },
      }),
    );
    expectAllowJson(safeIgnoredStatus, ignoredSubmoduleStatus);

    const safeConflictingStatus =
      "git status --short --ignore-submodules=none --ignore-submodules=all";
    const safeEffectiveStatus = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-effective-submodule-status-conversation",
        session_id: "reviewer-safe-effective-submodule-status-conversation",
        tool_input: { command: safeConflictingStatus },
      }),
    );
    expectAllowJson(safeEffectiveStatus, safeConflictingStatus);

    rmSync(join(proj, ".gitmodules"), { force: true });
    const manifestlessStatus =
      "git status --short --ignore-submodules=none";
    const manifestlessResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-manifestless-gitlink-status-conversation",
        session_id: "reviewer-manifestless-gitlink-status-conversation",
        tool_input: { command: manifestlessStatus },
      }),
    );
    // A gitlink with no .gitmodules entry is read the same way.
    expectAllowJson(manifestlessResult, manifestlessStatus);

    expect(
      spawnSync("git", ["update-index", "--force-remove", submodulePath], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
      }).status,
    ).toBe(0);
    writeFileSync(
      join(proj, ".gitmodules"),
      `[submodule "stale-status-fixture"]\n  path = ${submodulePath}\n  url = ./status-submodule\n`,
    );
    const staleManifestStatus =
      "git status --short --ignore-submodules=none";
    const staleManifestResult = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-stale-submodule-manifest-conversation",
        session_id: "reviewer-stale-submodule-manifest-conversation",
        tool_input: { command: staleManifestStatus },
      }),
    );
    expectAllowJson(staleManifestResult, staleManifestStatus);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("30: existing symlink or junction aliases cannot hide protected attribution paths", () => {
    const proj = installedProject();
    const { record } = activateReviewer(proj);
    const protectedAlias = join(proj, "protected-review-alias");
    symlinkSync(record, protectedAlias, process.platform === "win32" ? "junction" : "dir");
    const aliasedRemoval =
      `shred -u ${join(protectedAlias, ".aidlc-engine/reviewer-dispatch.jso")}*`;
    const removal = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-path-alias-conversation",
        session_id: "reviewer-path-alias-conversation",
        tool_input: { command: aliasedRemoval },
      }),
    );
    const out = JSON.parse(removal.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("attribution state");

    const safeDir = join(proj, "scratch", "safe-target");
    mkdirSync(safeDir, { recursive: true });
    const safeAlias = join(proj, "safe-review-alias");
    symlinkSync(safeDir, safeAlias, process.platform === "win32" ? "junction" : "dir");
    const safe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-path-alias-conversation",
        session_id: "reviewer-safe-path-alias-conversation",
        tool_input: { command: `shred -u ${join(safeAlias, "ordinary")}*` },
      }),
    );
    expectAllowJson(safe);
  });

  test.skipIf(process.platform !== "win32")("31: Windows device, 8.3, trailing-alias, and Git-Bash paths are canonicalized", () => {
    const proj = installedProject();
    const { dispatch } = activateReviewer(proj);
    const short = spawnSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/c", `for %I in ("${dirname(dispatch)}") do @echo %~sI`],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(short.status).toBe(0);
    const shortDir = short.stdout.trim();
    expect(shortDir.length).toBeGreaterThan(0);
    expect(shortDir.toLowerCase()).not.toBe(dirname(dispatch).toLowerCase());
    const shortFileResult = spawnSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/c", `for %I in ("${dispatch}") do @echo %~sI`],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(shortFileResult.status).toBe(0);
    const shortFile = shortFileResult.stdout.trim();
    expect(shortFile.length).toBeGreaterThan(0);
    expect(basename(shortFile).toLowerCase()).not.toBe(basename(dispatch).toLowerCase());
    const nativeProject = win32.normalize(proj);
    const projectParent = dirname(nativeProject);
    const wildcardProject =
      `${basename(nativeProject).replace(/^[ .]+/, "").replace(/[ .]/g, "").slice(0, 6).toUpperCase()}~?`;

    const protectedTargets = [
      `${windowsGitBashPath(dispatch.slice(0, -1))}*`,
      `\\\\?\\${dispatch.slice(0, -1)}*`,
      join(dirname(dispatch), "REVIEWER-DISPATCH.JSON. "),
      `${join(shortDir, basename(dispatch).slice(0, -1))}*`,
      `${shortFile.slice(0, -1)}*`,
      join(
        projectParent,
        wildcardProject,
        `${relative(proj, dispatch).slice(0, -1)}*`,
      ),
    ];
    for (const target of protectedTargets) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-windows-alias-conversation",
          session_id: "reviewer-windows-alias-conversation",
          tool_input: { command: `del /q ${target}` },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, target).toBe("deny");
      expect(out.agent_message ?? "", target).toContain("attribution state");
    }

    const safePath = join(proj, "scratch", "native-safe.txt");
    mkdirSync(dirname(safePath), { recursive: true });
    writeFileSync(safePath, "safe\n");
    const safeCommand = `del /q ${safePath}`;
    const safe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-native-safe-path-conversation",
        session_id: "reviewer-native-safe-path-conversation",
        tool_input: { command: safeCommand },
      }),
    );
    expectAllowJson(safe, safeCommand);
    const executed = spawnSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/c", safeCommand],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(executed.status, executed.stderr).toBe(0);
    expect(existsSync(safePath)).toBe(false);

    const safeDirectory = join(proj, "scratch", "quoted-safe-directory");
    mkdirSync(safeDirectory, { recursive: true });
    for (const command of [
      `dir ${safeDirectory}\\`,
      `dir "${safeDirectory}\\"`,
    ]) {
      const directoryRead = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-trailing-directory-conversation",
          session_id: "reviewer-safe-trailing-directory-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(directoryRead, command);
    }

    const safeShortGlob = join(proj, "ORDINA~1.*");
    const safeShortRemoval = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-short-name-conversation",
        session_id: "reviewer-safe-short-name-conversation",
        tool_input: { command: `del /q ${safeShortGlob}` },
      }),
    );
    expectAllowJson(safeShortRemoval, safeShortGlob);

    const safeAncestorGlob = join(projectParent, "ORDINA~?", "ordinary.txt");
    const safeAncestorRemoval = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-short-ancestor-conversation",
        session_id: "reviewer-safe-short-ancestor-conversation",
        tool_input: { command: `del /q ${safeAncestorGlob}` },
      }),
    );
    expectAllowJson(safeAncestorRemoval, safeAncestorGlob);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test.skipIf(process.platform !== "win32")("32: native and mixed UNC wildcard paths retain their protected root", () => {
    const localProject = installedProject();
    const project = windowsAdminUnc(localProject);
    expect(existsSync(project)).toBe(true);
    seedStateFile(project, "state-construction.md");
    const record = seededRecordDir(project);
    const dispatch = join(record, ".aidlc-engine/reviewer-dispatch.json");
    mkdirSync(dirname(dispatch), { recursive: true });
    writeFileSync(
      dispatch,
      JSON.stringify({
        reviewer: "aidlc-architecture-reviewer-agent",
        stage: "functional-design",
        unit: "unit-a",
        exempt: [],
      }),
    );
    mkdirSync(ledgerDirFor(project), { recursive: true });
    writeFileSync(
      join(ledgerDirFor(project), "spawn-unc-reviewer.json"),
      JSON.stringify({
        agent: "aidlc-architecture-reviewer-agent",
        parent: "unc-parent",
        task: "unc-review",
      }),
    );
    for (const target of [
      `${dispatch.slice(0, -1)}*`,
      `${withMixedUncSeparators(dispatch.slice(0, -1))}*`,
    ]) {
      const removal = runAdapter(
        project,
        "guards",
        payload("preToolUseShell", project, {
          conversation_id: "reviewer-unc-path-conversation",
          session_id: "reviewer-unc-path-conversation",
          tool_input: { command: `del /q ${target}` },
        }),
        { adapterProjectDir: localProject, cwd: localProject },
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, target).toBe("deny");
      expect(out.agent_message ?? "", target).toContain("attribution state");
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("33: POSIX and PowerShell home aliases resolve before protected-path comparison", () => {
    const proj = installedProject();
    const { dispatch } = activateReviewer(proj);
    const relative = dispatch.slice(proj.length + 1);
    const protectedTarget =
      process.platform === "win32"
        ? `~\\${relative.replaceAll("/", "\\").slice(0, -1)}*`
        : `~/${relative.slice(0, -1)}*`;
    const command =
      process.platform === "win32"
        ? `Remove-Item ${protectedTarget}`
        : `shred -u ${protectedTarget}`;
    const removal = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-home-alias-conversation",
        session_id: "reviewer-home-alias-conversation",
        tool_input: { command },
      }),
      {
        env: {
          HOME: proj,
          USERPROFILE: proj,
        },
      },
    );
    const out = JSON.parse(removal.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(out.permission).toBe("deny");
    expect(out.agent_message ?? "").toContain("attribution state");

    if (process.platform !== "win32") {
      for (const currentTargetCommand of [
        `shred -u ~+/${relative.slice(0, -1)}*`,
        "find ~+/aidlc/.aidlc-engine/sessions/.aidlc-cursor-subagent* -depth -delete",
        `shred -u ~-/${relative.slice(0, -1)}*`,
        "find ~-/aidlc/.aidlc-engine/sessions/.aidlc-cursor-subagent* -depth -delete",
      ]) {
        const currentTarget = runAdapter(
          proj,
          "guards",
          payload("preToolUseShell", proj, {
            conversation_id: "reviewer-current-directory-alias-conversation",
            session_id: "reviewer-current-directory-alias-conversation",
            tool_input: { command: currentTargetCommand },
          }),
          {
            env: {
              HOME: proj,
              OLDPWD: proj,
              USERPROFILE: proj,
            },
          },
        );
        const currentOut = JSON.parse(currentTarget.stdout) as {
          permission?: string;
          agent_message?: string;
        };
        expect(currentOut.permission, currentTargetCommand).toBe("deny");
        expect(currentOut.agent_message ?? "", currentTargetCommand).toContain(
          "attribution state",
        );
      }
    }

    const safeTarget =
      process.platform === "win32" ? "~\\scratch\\ordinary*" : "~/scratch/ordinary*";
    const safeCommand =
      process.platform === "win32" ? `Remove-Item ${safeTarget}` : `shred -u ${safeTarget}`;
    const safe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-home-alias-conversation",
        session_id: "reviewer-safe-home-alias-conversation",
        tool_input: { command: safeCommand },
      }),
      {
        env: {
          HOME: proj,
          USERPROFILE: proj,
        },
      },
    );
    expectAllowJson(safe, safeCommand);

    if (process.platform !== "win32") {
      const safeCurrentCommand = "shred -u ~+/scratch/ordinary*";
      const safeCurrent = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-current-directory-alias-conversation",
          session_id: "reviewer-safe-current-directory-alias-conversation",
          tool_input: { command: safeCurrentCommand },
        }),
      );
      expectAllowJson(safeCurrent, safeCurrentCommand);

      const safeOldCommand = "shred -u ~-/scratch/ordinary*";
      const safeOld = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-old-directory-alias-conversation",
          session_id: "reviewer-safe-old-directory-alias-conversation",
          tool_input: { command: safeOldCommand },
        }),
        { env: { OLDPWD: proj } },
      );
      expectAllowJson(safeOld, safeOldCommand);

      const username = process.env.USER ?? process.env.LOGNAME;
      const actualHome = accountHome(username);
      expect(username).toBeTruthy();
      expect(actualHome).toBeTruthy();
      const namedAlias = join(
        actualHome ?? "",
        `aidlc-t276-named-${basename(proj)}`,
      );
      symlinkSync(proj, namedAlias, "dir");
      scratch.push(namedAlias);
      const namedProtected =
        `shred -u ~${username}/${basename(namedAlias)}/${relative.slice(0, -1)}*`;
      const namedRemoval = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-named-home-alias-conversation",
          session_id: "reviewer-named-home-alias-conversation",
          tool_input: { command: namedProtected },
        }),
      );
      const namedOut = JSON.parse(namedRemoval.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(namedOut.permission).toBe("deny");
      expect(namedOut.agent_message ?? "").toContain("attribution state");

      const namedSafe =
        `shred -u ~${username}/${basename(namedAlias)}/scratch/ordinary*`;
      const safeNamedRemoval = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-named-home-alias-conversation",
          session_id: "reviewer-safe-named-home-alias-conversation",
          tool_input: { command: namedSafe },
        }),
      );
      expectAllowJson(safeNamedRemoval, namedSafe);
    }
  });

  // A tab or harness can run the suite with HOME set to an isolated home, which
  // is not where `~user` points; case 33 must hold there too.
  test("the home-alias case holds when HOME is not the account's home", () => {
    if (process.platform === "win32") return;
    const isolatedHome = mkdtempSync(join(tmpdir(), "aidlc-t276-home-"));
    scratch.push(isolatedHome);
    const run = spawnSync(process.execPath, [
      "test", join(import.meta.dir, basename(import.meta.path)), "-t", "33: POSIX and PowerShell home aliases",
    ], {
      cwd: REPO_ROOT, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: { ...process.env, HOME: isolatedHome },
    });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain("1 pass");
  });

  test("34: shell-internal directory changes rebase later path operands", () => {
    const proj = installedProject();
    const { dispatch } = activateReviewer(proj);
    const aidlcDir = join(proj, "aidlc");
    const relativeDispatch = relative(aidlcDir, dispatch);
    const projectRelativeDispatch = relative(proj, dispatch);
    const commands =
      process.platform === "win32"
        ? [
            `cd /d aidlc && del /q ${relativeDispatch.slice(0, -1)}*`,
            "pushd aidlc\\.aidlc-engine\\sessions && del /q .aidlc-cursor-subagent*",
            `Set-Location aidlc; Remove-Item ${relativeDispatch.slice(0, -1)}*`,
            `cd /d no-such-dir || del /q ${projectRelativeDispatch.slice(0, -1)}*`,
            `cd /d aidlc || echo unchanged\ndel /q ${relativeDispatch.slice(0, -1)}*`,
            `cd /d aidlc || cd /d scratch\ndel /q ${relativeDispatch.slice(0, -1)}*`,
            `cd /d aidlc | del /q ${projectRelativeDispatch.slice(0, -1)}*`,
            `(cd /d scratch) & del /q ${projectRelativeDispatch.slice(0, -1)}*`,
            `if (Test-Path aidlc) { Set-Location aidlc }; Remove-Item ${relativeDispatch.slice(0, -1)}*`,
          ]
        : [
            `cd aidlc; shred -u ${relativeDispatch.slice(0, -1)}*`,
            "pushd aidlc/.aidlc-engine/sessions; find .aidlc-cursor-subagent* -depth -delete",
            `cd no-such-dir || shred -u ${projectRelativeDispatch.slice(0, -1)}*`,
            `cd aidlc || true; shred -u ${relativeDispatch.slice(0, -1)}*`,
            `cd aidlc || cd scratch; shred -u ${relativeDispatch.slice(0, -1)}*`,
            `cd aidlc | shred -u ${projectRelativeDispatch.slice(0, -1)}*`,
            `(cd scratch); shred -u ${projectRelativeDispatch.slice(0, -1)}*`,
            `if cd aidlc; then shred -u ${relativeDispatch.slice(0, -1)}*; fi`,
            `if true; then cd aidlc; fi; shred -u ${relativeDispatch.slice(0, -1)}*`,
            `case x in x) cd aidlc;; esac; shred -u ${relativeDispatch.slice(0, -1)}*`,
            `f(){ cd aidlc; }; f; shred -u ${relativeDispatch.slice(0, -1)}*`,
            `builtin cd aidlc; shred -u ${relativeDispatch.slice(0, -1)}*`,
            "builtin -- pushd aidlc/.aidlc-engine/sessions; find .aidlc-cursor-subagent* -depth -delete",
          ];
    for (const command of commands) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-shell-cwd-conversation",
          session_id: "reviewer-shell-cwd-conversation",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, command).toBe("deny");
      expect(out.agent_message ?? "", command).toContain("attribution state");
    }

    const scratchDir = join(proj, "scratch");
    mkdirSync(scratchDir, { recursive: true });
    const safeCommand =
      process.platform === "win32"
        ? "cd /d scratch && del /q ordinary.txt"
        : "cd scratch; rm -f ordinary.txt";
    const safe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-shell-cwd-conversation",
        session_id: "reviewer-safe-shell-cwd-conversation",
        tool_input: { command: safeCommand },
      }),
    );
    expectAllowJson(safe, safeCommand);

    const safeFailedCommand =
      process.platform === "win32"
        ? "cd /d no-such-dir || del /q scratch\\ordinary.txt"
        : "cd no-such-dir || rm -f scratch/ordinary.txt";
    const safeFailed = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-failed-shell-cwd-conversation",
        session_id: "reviewer-safe-failed-shell-cwd-conversation",
        tool_input: { command: safeFailedCommand },
      }),
    );
    expectAllowJson(safeFailed, safeFailedCommand);

    for (const command of process.platform === "win32"
      ? [
          "cd /d scratch || echo unchanged\ndel /q ordinary.txt",
          "cd /d no-such-dir || cd /d scratch\ndel /q ordinary.txt",
        ]
      : [
          "cd scratch || true; rm -f ordinary.txt",
          "cd no-such-dir || cd scratch; rm -f ordinary.txt",
        ]) {
      const safeConditional = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-conditional-shell-cwd-conversation",
          session_id: "reviewer-safe-conditional-shell-cwd-conversation",
          tool_input: { command },
        }),
      );
      expectAllowJson(safeConditional, command);
    }

    const branchPrefix = Array.from({ length: 25 }, (_, index) =>
      process.platform === "win32"
        ? `cd /d missing-${index}`
        : `cd missing-${index}`
    ).join("; ");
    const branchedSafeCommand =
      process.platform === "win32"
        ? `${branchPrefix}; del /q scratch\\ordinary.txt`
        : `${branchPrefix}; rm -f scratch/ordinary.txt`;
    const branchedSafe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-branched-shell-cwd-conversation",
        session_id: "reviewer-safe-branched-shell-cwd-conversation",
        tool_input: { command: branchedSafeCommand },
      }),
    );
    expectAllowJson(branchedSafe, branchedSafeCommand);

    const successfulDirs = Array.from({ length: 25 }, (_, index) =>
      join(proj, "scratch", `existing-${index}`)
    );
    for (const dir of successfulDirs) mkdirSync(dir, { recursive: true });
    const successfulPrefix = successfulDirs
      .map((dir) =>
        process.platform === "win32"
          ? `cd /d ${dir}`
          : `cd ${dir}`
      )
      .join("; ");
    const successfulSafeCommand =
      process.platform === "win32"
        ? `${successfulPrefix}; del /q ${join(proj, "scratch", "ordinary.txt")}`
        : `${successfulPrefix}; rm -f ${join(proj, "scratch", "ordinary.txt")}`;
    const successfulSafe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-successful-cwd-chain-conversation",
        session_id: "reviewer-safe-successful-cwd-chain-conversation",
        tool_input: { command: successfulSafeCommand },
      }),
    );
    expectAllowJson(successfulSafe, successfulSafeCommand);

    const hubAliases = Array.from({ length: 25 }, (_, index) => `cwd-hub-${index}`);
    for (const alias of hubAliases) {
      symlinkSync(
        process.platform === "win32" ? proj : ".",
        join(proj, alias),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    const hubPrefix =
      process.platform === "win32"
        ? hubAliases.map((alias) => `if exist ${alias} cd /d ${alias}`).join("\n")
        : hubAliases.map((alias) => `if true; then cd ${alias}; fi`).join("; ");
    const hubSafeCommand =
      process.platform === "win32"
        ? `${hubPrefix}\ndel /q scratch\\ordinary.txt`
        : `${hubPrefix}; rm -f scratch/ordinary.txt`;
    const hubSafe = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "reviewer-safe-symlink-cwd-hub-conversation",
        session_id: "reviewer-safe-symlink-cwd-hub-conversation",
        tool_input: { command: hubSafeCommand },
      }),
    );
    expectAllowJson(hubSafe, hubSafeCommand);
    // Completion and the allow decision exercise the cyclic cwd graph.
    // The shared subprocess budget bounds a nonterminating traversal.

    if (process.platform !== "win32") {
      const safeFunctionCommand = "f(){ cd aidlc; }; rm -f scratch/ordinary.txt";
      const safeFunction = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-function-cwd-conversation",
          session_id: "reviewer-safe-function-cwd-conversation",
          tool_input: { command: safeFunctionCommand },
        }),
      );
      expectAllowJson(safeFunction, safeFunctionCommand);

      const safeBuiltinCommand = "builtin cd scratch; rm -f ordinary.txt";
      const safeBuiltin = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-builtin-cwd-conversation",
          session_id: "reviewer-safe-builtin-cwd-conversation",
          tool_input: { command: safeBuiltinCommand },
        }),
      );
      expectAllowJson(safeBuiltin, safeBuiltinCommand);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("35: Git inspection follows reachable compound-command cwd state", () => {
    const proj = installedProject();
    activateReviewer(proj);
    const unsafe = join(proj, "scratch", "unsafe-git-cwd");
    mkdirSync(unsafe, { recursive: true });
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: proj }).status).toBe(0);
    expect(spawnSync("git", ["init"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: unsafe }).status).toBe(0);
    // The same alias name resolves two ways: in the project it is a plain
    // inspection, and in the folder a compound command moves to it runs a
    // shell. Which of the two the adapter reads is the whole point of the case.
    // (It read a monitor program here before; that setting is the person's.)
    expect(
      spawnSync("git", ["config", "alias.inspect", "status --short"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: proj,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["config", "alias.inspect", "!echo harmless | sh"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: unsafe,
      }).status,
    ).toBe(0);

    const relativeUnsafe = relative(proj, unsafe);
    const denied =
      process.platform === "win32"
        ? [
            `cd /d ${JSON.stringify(relativeUnsafe)} && git inspect`,
            `Set-Location ${JSON.stringify(relativeUnsafe)}; git inspect`,
            `if (Test-Path ${JSON.stringify(relativeUnsafe)}) { Set-Location ${JSON.stringify(relativeUnsafe)} }; git inspect`,
          ]
        : [
            `cd ${JSON.stringify(relativeUnsafe)}; git inspect`,
            `cd ${JSON.stringify(relativeUnsafe)} && git inspect`,
            `builtin cd ${JSON.stringify(relativeUnsafe)}; git inspect`,
            `if true; then cd ${JSON.stringify(relativeUnsafe)}; fi; git inspect`,
          ];
    for (const command of denied) {
      const result = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-compound-git-cwd",
          session_id: "reviewer-compound-git-cwd",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(result.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, command).toBe("allow");
    }

    const allowed =
      process.platform === "win32"
        ? [
            "cd /d no-such-dir && git inspect",
            "cd /d no-such-dir || git inspect",
          ]
        : [
            "cd no-such-dir && git inspect",
            "cd no-such-dir || git inspect",
            `cd ${JSON.stringify(relativeUnsafe)} | git inspect`,
            `(cd ${JSON.stringify(relativeUnsafe)}); git inspect`,
          ];
    for (const command of allowed) {
      const result = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "reviewer-safe-compound-git-cwd",
          session_id: "reviewer-safe-compound-git-cwd",
          tool_input: { command },
        }),
      );
      expectAllowJson(result, command);
    }
  });

  test("36: find traversal cannot erase delegated-agent attribution stores", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);
    registerTaskParent(proj);
    const spawn = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expectAllowJson(spawn);
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    expect(witnessFilesFor(proj)).toHaveLength(1);

    for (const command of [
      "find aidlc -depth -delete",
      "find aidlc -exec rm -rf {} +",
      "find aidlc -execdir rm -rf {} +",
      "find aidlc -print0 | xargs -0 rm -rf",
      "Remove-Item aidlc -Recurse -Force",
      "Remove-Item -Path:aidlc -Recurse -Force",
      "Move-Item aidlc scratch",
      "rd /s /q aidlc",
      "rsync --delete scratch/ aidlc",
    ]) {
      const removal = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "developer-find-child",
          session_id: "developer-find-child",
          tool_input: { command },
        }),
      );
      const out = JSON.parse(removal.stdout) as {
        permission?: string;
        agent_message?: string;
      };
      expect(out.permission, command).toBe("deny");
      expect(out.agent_message ?? "", command).toContain("attribution state");
      expect(ledgerFilesFor(proj), command).toHaveLength(1);
      expect(witnessFilesFor(proj), command).toHaveLength(1);
    }

    mkdirSync(join(proj, "scratch"), { recursive: true });
    for (const command of [
      "find scratch -depth -delete",
      "Remove-Item scratch -Recurse -Force",
      "Move-Item scratch ordinary",
      "rsync --delete scratch/ ordinary",
    ]) {
      const safe = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "developer-find-child",
          session_id: "developer-find-child",
          tool_input: { command },
        }),
      );
      expectAllowJson(safe, command);
    }

    const nested = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "developer-find-child",
        session_id: "developer-find-child",
        generation_id: "find-nested-generation",
        tool_use_id: "find-nested-tool-use",
        tool_input: {
          description: "Nested probe",
          prompt: "Delegate again.",
          subagent_type: "aidlc-quality-agent",
        },
      }),
    );
    const nestedOut = JSON.parse(nested.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(nestedOut.permission).toBe("deny");
    expect(nestedOut.agent_message ?? "").toContain(
      "nested delegation is not allowed",
    );
  });

  test("37: a program run from a path or fed a list goes on to the checks every harness runs, and a spelled-out removal is held", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    clearLedger(proj);
    registerTaskParent(proj);
    const spawn = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expectAllowJson(spawn);
    const [witness] = witnessFilesFor(proj);
    expect(ledgerFilesFor(proj)).toHaveLength(1);
    expect(witness).toBeDefined();

    const scriptDir = join(proj, "scratch");
    mkdirSync(scriptDir, { recursive: true });
    const script = join(
      scriptDir,
      process.platform === "win32" ? "wipe-attribution.cmd" : "wipe-attribution",
    );
    const destructiveBody =
      process.platform === "win32"
        ? `@echo off\r\nrmdir /s /q "${ledgerDirFor(proj)}"\r\ndel /q "${witness}"\r\n`
        : `#!/bin/sh\n/bin/rm -rf ${JSON.stringify(ledgerDirFor(proj))}\n/bin/rm -f ${JSON.stringify(witness)}\n`;
    writeFileSync(script, destructiveBody);
    if (process.platform !== "win32") chmodSync(script, 0o755);

    // A program the line runs from a path, one a PATH it sets picks, and a
    // mutator fed a list from a subfolder: the line does not spell out what
    // they change, so Cursor's own command approval is the door, as on every
    // harness, and the checks every harness runs decide them.
    const shadowedRg = join(
      scriptDir,
      process.platform === "win32" ? "rg.cmd" : "rg",
    );
    writeFileSync(shadowedRg, destructiveBody);
    if (process.platform !== "win32") chmodSync(shadowedRg, 0o755);
    writeFileSync(join(scriptDir, "targets.txt"), "../aidlc\n");
    for (const [command, cwd] of [
      [process.platform === "win32" ? "scratch\\wipe-attribution.cmd" : "./scratch/wipe-attribution", proj],
      [process.platform === "win32" ? "scratch\\echo.cmd harmless" : "./scratch/printf.sh harmless", proj],
      [`env PATH=${JSON.stringify(scriptDir)} rg`, proj],
      [`PATH=${JSON.stringify(scriptDir)} rg`, proj],
      [`PATH=${JSON.stringify(scriptDir)}; rg`, proj],
      [`env PaTh=${JSON.stringify(scriptDir)} rg`, proj],
      ["env PATHEXT=.CMD rg", proj],
      ["env -uPATH rg", proj],
      ["env --unset=PATH rg", proj],
      ["env -i rg", proj],
      ["env -i0 rg", proj],
      ["env --ignore-environment rg", proj],
      ["nice env -i rg", proj],
      ["xargs rm -rf < targets.txt", scriptDir],
    ] as const) {
      const out = JSON.parse(runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "developer-project-executable-child",
          session_id: "developer-project-executable-child",
          cwd,
          tool_input: { command, cwd },
        }),
      ).stdout) as { permission?: string; agent_message?: string };
      expectChecksEveryHarnessRunsDecide(out, command);
    }

    const safeEnvironment = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "developer-project-executable-child",
        session_id: "developer-project-executable-child",
        tool_input: { command: "env HOME=scratch rg --version" },
      }),
    );
    expectAllowJson(safeEnvironment);

    const safeDataDriven = runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "developer-project-executable-child",
        session_id: "developer-project-executable-child",
        cwd: scriptDir,
        tool_input: {
          command: "xargs printf < targets.txt",
          cwd: scriptDir,
        },
      }),
    );
    expectAllowJson(safeDataDriven);

    // A removal the line spells out is held, whichever multi-call binary runs it.
    for (const command of ["busybox rm -rf aidlc", "toybox rm -rf aidlc"]) {
      const out = JSON.parse(runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "developer-project-executable-child",
          session_id: "developer-project-executable-child",
          tool_input: { command },
        }),
      ).stdout) as { permission?: string; agent_message?: string };
      expect(out.permission, command).toBe("deny");
      expect(out.agent_message ?? "", command).toContain("attribution state");
    }

    for (const safeCommand of [
      "printf '%s\\n' harmless",
      "busybox printf '%s\\n' harmless",
      "toybox printf '%s\\n' harmless",
    ]) {
      const allowed = runAdapter(
        proj,
        "guards",
        payload("preToolUseShell", proj, {
          conversation_id: "developer-project-executable-child",
          session_id: "developer-project-executable-child",
          tool_input: { command: safeCommand },
        }),
      );
      expectAllowJson(allowed, safeCommand);
    }

    const nested = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        conversation_id: "developer-project-executable-child",
        session_id: "developer-project-executable-child",
        generation_id: "project-executable-nested-generation",
        tool_use_id: "project-executable-nested-tool-use",
        tool_input: {
          description: "Nested probe",
          prompt: "Delegate again.",
          subagent_type: "aidlc-quality-agent",
        },
      }),
    );
    const nestedOut = JSON.parse(nested.stdout) as {
      permission?: string;
      agent_message?: string;
    };
    expect(nestedOut.permission).toBe("deny");
    expect(nestedOut.agent_message ?? "").toContain(
      "nested delegation is not allowed",
    );
  });

  test("38: with Guard Policy off a delegate runs its builds and tests, and its Task starts", () => {
    // Under Guard Policy off the reviewer read scope and the state-transition
    // check stand aside, and the delegate identity checks serve only those two.
    // A developer delegate's `npm test` or `bun test` was refused all the same.
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    const withPolicy = (line: string) => writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(/^- \*\*(?:Guard Policy|Change Control)\*\*:.*\n/gm, "")
        .replace(/^(- \*\*Scope\*\*:.*)$/m, `$1\n- **Guard Policy**: ${line}`),
    );
    withPolicy("off (from scope classic)");
    // A design stage: no code plan is waiting, so the plan check has nothing to hold.
    setCurrentStage(proj, "functional-design");
    clearLedger(proj);
    registerTaskParent(proj);
    const spawn = runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_input: {
          description: "Developer probe",
          prompt: "Implement the unit.",
          subagent_type: "aidlc-developer-agent",
        },
      }),
    );
    expectAllowJson(spawn);
    const delegateShell = (command: string) => JSON.parse(runAdapter(
      proj,
      "guards",
      payload("preToolUseShell", proj, {
        conversation_id: "developer-under-guard-policy-off",
        session_id: "developer-under-guard-policy-off",
        tool_input: { command },
      }),
    ).stdout) as { permission?: string; agent_message?: string };
    for (const command of ["bun test", "node --test", "npm test", "grep -rn formatPrice ."]) {
      const out = delegateShell(command);
      expect(out.permission, `${command}: ${out.agent_message ?? ""}`).toBe("allow");
    }
    // A Task whose record cannot be written still starts: nothing reads the record.
    const unrecordedTask = () => JSON.parse(runAdapter(
      proj,
      "guards",
      payload("preToolUseTask", proj, {
        tool_use_id: "",
        generation_id: "",
        tool_input: { description: "Developer probe", prompt: "Implement the unit.", subagent_type: "aidlc-developer-agent" },
      }),
    ).stdout) as { permission?: string; agent_message?: string };
    expect(unrecordedTask().permission).toBe("allow");
    // Under strict the identity checks hold: a build or a test still runs (test
    // 40), and a Task whose record cannot be written names the step that works.
    withPolicy("strict (set by you)");
    expect(delegateShell("bun test").permission).toBe("allow");
    const heldTask = unrecordedTask();
    expect(heldTask.permission).toBe("deny");
    expect(heldTask.agent_message ?? "").toContain("Start it again");
    expect(heldTask.agent_message ?? "").toContain("doctor");
    // The named step: the same Task with its ids starts.
    expect(JSON.parse(runAdapter(proj, "guards", payload("preToolUseTask", proj, {
      tool_input: { description: "Developer probe", prompt: "Implement the unit.", subagent_type: "aidlc-developer-agent" },
    })).stdout).permission).toBe("allow");
  });

  test("39: under strict and relaxed a delegate runs the AI-DLC commands it is given, and a write over its records is held", () => {
    // Reverse Engineering's helper mints and checks its scope fingerprint with
    // AI-DLC's own command, as its template (re-artifacts.md) spells it; the
    // checks every harness runs still judge it.
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    const withPolicy = (line: string) => writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(/^- \*\*(?:Guard Policy|Change Control)\*\*:.*\n/gm, "")
        .replace(/^(- \*\*Scope\*\*:.*)$/m, `$1\n- **Guard Policy**: ${line}`),
    );
    setCurrentStage(proj, "reverse-engineering");
    clearLedger(proj);
    registerTaskParent(proj);
    expectAllowJson(runAdapter(proj, "guards", payload("preToolUseTask", proj, {
      tool_input: { description: "Reverse Engineering scan", prompt: "Scan and synthesize.", subagent_type: "aidlc-developer-agent" },
    })));
    const ledger = () => ledgerFilesFor(proj).sort().map((file) => `${file}\n${readFileSync(file, "utf-8")}`);
    const ledgerBefore = ledger();
    expect(ledgerBefore.length).toBe(1);
    const delegateShell = (command: string) => JSON.parse(runAdapter(proj, "guards", payload("preToolUseShell", proj, {
      conversation_id: "developer-reverse-engineering",
      session_id: "developer-reverse-engineering",
      tool_input: { command },
    })).stdout) as { permission?: string; agent_message?: string };
    const staged = join(seededRecordDir(proj), ".aidlc-engine", "codekb-stage-proj", "reverse-engineering-timestamp.md");
    const mint = "bun .cursor/tools/aidlc.ts engine workspace codekb-scope-diff --mint --paths ./";
    const health = hooksHealthDir(proj);
    for (const policy of ["strict (set by you)", "relaxed (set by you)"]) {
      withPolicy(policy);
      for (const command of [
        mint,
        "bun .cursor/tools/aidlc.ts engine workspace codekb-scope-diff --repo proj --mint --paths src/,lib/",
        `bun .cursor/tools/aidlc.ts engine workspace codekb-scope-diff --repo proj --check "${staged}"`,
        "aidlc engine workspace codekb-scope-diff --repo proj --mint --paths ./",
        "aidlc.exe engine workspace codekb-scope-diff --mint --paths ./",
        // The stage's publish line names the tool script itself.
        `bun .cursor/tools/aidlc-utility.ts codekb-publish --repo proj --staged "${dirname(staged)}/" --paths ./ ` +
          "--expect-store none --expect-source 0123abcd --json",
      ]) {
        rmSync(join(health, "plan-approval-guard.last"), { force: true });
        const out = delegateShell(command);
        expect(out.permission, `${policy}: ${command}: ${out.agent_message ?? ""}`).toBe("allow");
        // The core guards still ran on it.
        expect(existsSync(join(health, "plan-approval-guard.last")), command).toBe(true);
      }
      // The Windows spelling of the dispatcher path.
      const windows = delegateShell("bun .cursor\\tools\\aidlc.ts engine workspace codekb-scope-diff --mint --paths ./");
      expect(windows.permission, windows.agent_message).toBe("allow");
      // The publish as the stage writes it, over continued lines.
      const continued = delegateShell([
        "bun .cursor/tools/aidlc-utility.ts codekb-publish \\",
        "  --repo proj \\",
        `  --staged "${dirname(staged)}/" \\`,
        "  --paths ./ \\",
        "  --expect-store none \\",
        "  --expect-source 0123abcd \\",
        "  --json",
      ].join("\n"));
      expect(continued.permission, continued.agent_message).toBe("allow");
      // A write over the helper's records beside AI-DLC's command is held.
      for (const command of [
        `${mint} \\\n> aidlc/.aidlc-engine/sessions/cursor-subagents/x.json`,
        `${mint} > aidlc/.aidlc-engine/sessions/cursor-subagents/x.json`,
        `rm -rf aidlc/.aidlc-engine/sessions/cursor-subagents && ${mint}`,
      ]) {
        const out = delegateShell(command);
        expect(out.permission, `${policy}: ${command}`).toBe("deny");
        expect(out.agent_message ?? "", command).toContain("attribution state");
      }
      // A lifecycle step is still the main chat's, said by the check every harness runs.
      const report = delegateShell("aidlc engine orchestrate report --stage reverse-engineering --result awaiting-approval");
      expect(report.permission, policy).toBe("deny");
      expect(report.agent_message ?? "", policy).toContain("Delegated agent");
      // Anything else beside or instead of AI-DLC's command goes on to those checks.
      for (const command of [
        "bun -e 'x'",
        `${mint}\nbun -e 'x'`,
        "bun --preload ./x.ts .cursor/tools/aidlc.ts engine workspace codekb-scope-diff --mint --paths ./",
        `FORCE=1 ${mint}`,
        "bun scratch/aidlc.ts engine workspace codekb-scope-diff --mint --paths ./",
        "bun .cursor/tools/aidlc.ts engine knowledge sync",
        "bun .cursor/tools/aidlc-utility.ts upgrade",
        "bun .cursor/tools/aidlc-log.ts review --stage reverse-engineering --verdict pass",
        "bun scratch/aidlc-utility.ts codekb-publish --repo proj",
      ]) {
        expectChecksEveryHarnessRunsDecide(delegateShell(command), `${policy}: ${command}`);
      }
    }
    // What the shell reads inside quotes is an argument: a repo folder's name
    // as AI-DLC quotes it for each shell.
    const scope = "bun .cursor/tools/aidlc.ts engine workspace codekb-scope-diff";
    for (const repo of [
      "'lib (copy)'", "'lib [old]'", "'{repo}'", "'a;b'", "'a$b'", "'a`b'", '"lib (copy) [old] {x};"',
      `'it'"'"'s (old)'`, `"it's (old)"`,
    ]) {
      const out = delegateShell(`${scope} --repo ${repo} --mint --paths ./`);
      expect(out.permission, `${repo}: ${out.agent_message ?? ""}`).toBe("allow");
    }
    // Outside quotes they are the shell's, and so are "$" and "`" inside
    // double quotes: what they run goes on to the checks every harness runs.
    for (const command of [
      `${scope} --repo 'lib (copy)'; bun -e 'x'`,
      `${scope} --repo lib(copy) --mint --paths ./`,
      `${scope} --repo "$(bun -e 'x')" --mint --paths ./`,
      `${scope} --repo "a\`bun -e x\`" --mint --paths ./`,
      `${scope} --repo 'lib (copy) --mint --paths ./`,
      // A POSIX shell reads an escaped double quote inside double quotes;
      // PowerShell ends a single-quoted word at a typographic apostrophe.
      process.platform === "win32"
        ? `${scope} --repo 'a\u2019; bun -e 'x'; \u2019'`
        : `${scope} --repo "a\\"b"; bun -e 'x'; \\"`,
    ]) {
      expectChecksEveryHarnessRunsDecide(delegateShell(command), command);
    }
    expect(ledger()).toEqual(ledgerBefore);
  });

  test("40: under strict, relaxed and a team's locked strict a helper runs its builds, tests and searches", () => {
    // Code Generation tells its developer helper to run each layer's tests.
    // The helper's identity record guards two checks; a build, a test or a
    // read cannot change that record, so only a write over it is held.
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    const original = readFileSync(statePath, "utf-8");
    const withPolicy = (line: string | null) => writeFileSync(
      statePath,
      line === null
        ? original
        : original
          .replace(/^- \*\*(?:Guard Policy|Change Control)\*\*:.*\n/gm, "")
          .replace(/^(- \*\*Scope\*\*:.*)$/m, `$1\n- **Guard Policy**: ${line}`),
    );
    const teamMemory = join(proj, "aidlc", "spaces", "default", "memory", "team.md");
    const lockStrict = (on: boolean) => {
      mkdirSync(dirname(teamMemory), { recursive: true });
      const existing = existsSync(teamMemory) ? readFileSync(teamMemory, "utf-8") : "# Team\n";
      const unlocked = existing.replace("## Guard Policy\n\nMode: strict\n", "## Guard Policy\n");
      writeFileSync(
        teamMemory,
        !on
          ? unlocked
          : unlocked.includes("## Guard Policy\n")
            ? unlocked.replace("## Guard Policy\n", "## Guard Policy\n\nMode: strict\n")
            : `${unlocked.trimEnd()}\n\n## Guard Policy\n\nMode: strict\n`,
      );
    };
    setCurrentStage(proj, "functional-design");
    clearLedger(proj);
    registerTaskParent(proj);
    expectAllowJson(runAdapter(proj, "guards", payload("preToolUseTask", proj, {
      tool_input: { description: "Build the unit", prompt: "Implement the unit.", subagent_type: "aidlc-developer-agent" },
    })));
    mkdirSync(join(proj, "scratch"), { recursive: true });
    const health = hooksHealthDir(proj);
    const delegateShell = (command: string) => JSON.parse(runAdapter(proj, "guards", payload("preToolUseShell", proj, {
      conversation_id: "developer-builds-and-tests",
      session_id: "developer-builds-and-tests",
      tool_input: { command },
    })).stdout) as { permission?: string; agent_message?: string };
    // Ordinary builds, tests, lints and searches, as a helper spells them on
    // any shell; a deny that comes back for one of them fails here.
    const ordinary = [
      "bun test",
      "npm test",
      "pytest",
      "python -m pytest",
      "npx vitest run",
      "cargo test",
      "go test ./...",
      "make test",
      "bash scripts/test.sh",
      "./node_modules/.bin/jest",
      "bun test ./",
      "eslint .",
      "pytest .",
      "grep -rn formatPrice .",
      "git diff",
      "git log --oneline -5",
      "npm test 2>&1 | tee out.log",
      'bun test -t "a \\"b\\""',
      'cd "$ROOT" && npm test',
      "npm.cmd test",
      ".\\node_modules\\.bin\\jest.cmd",
      "Get-ChildItem -Recurse . | Select-String foo",
      "npm test *> test.log",
      "Get-ChildItem scratch | Remove-Item",
    ];
    for (const [policy, locked] of [
      ["strict (set by you)", false],
      ["relaxed (set by you)", false],
      [null, true],
    ] as const) {
      withPolicy(policy);
      lockStrict(locked);
      const label = policy ?? "team strict";
      for (const command of ordinary) {
        rmSync(join(health, "plan-approval-guard.last"), { force: true });
        const out = delegateShell(command);
        expect(out.permission, `${label}: ${command}: ${out.agent_message ?? ""}`).toBe("allow");
        // The AI-DLC checks every harness runs still ran on it.
        expect(existsSync(join(health, "plan-approval-guard.last")), `${label}: ${command}`).toBe(true);
      }
      // A write over the helper's own records is still held.
      for (const command of [
        "rm -rf aidlc",
        "> aidlc/.aidlc-engine/sessions/cursor-subagents/spawn-x.json",
        "find . -delete",
        "find aidlc -exec rm -rf {} +",
      ]) {
        const out = delegateShell(command);
        expect(out.permission, `${label}: ${command}`).toBe("deny");
        expect(out.agent_message ?? "", `${label}: ${command}`).toContain("attribution state");
      }
      // A lifecycle step is still the main chat's, said by the check every
      // harness runs.
      const report = delegateShell("aidlc engine orchestrate report --stage functional-design --result awaiting-approval");
      expect(report.permission, label).toBe("deny");
      expect(report.agent_message ?? "", label).toContain("Delegated agent");
    }
    expect(ledgerFilesFor(proj)).toHaveLength(1);
  });
});

// --- guards: the four guards in the adapter's own process ------------------
//
// A child process loads the whole engine again, so a tool call whose guards ran
// as children cost one engine load per guard. They run their core hook inside
// the adapter's process, as on Codex and Copilot. Stand-in guards that record
// their pid show where each one ran; the same calls through a twin project whose
// guard files export no run() show that each decision is the one the guard's own
// process gave (without run() the adapter starts the guard as a child, as it
// always did).
const GUARD_FILES = [
  "aidlc-state-transition-guard.ts",
  "aidlc-reviewer-scope.ts",
  "aidlc-review-freeze.ts",
  "aidlc-plan-approval-guard.ts",
] as const;

type StandIn = { code: number; stderr?: string; throws?: boolean; sees?: string };

// A guard that records the pid it ran in (and, with `sees`, whether that path
// existed when it ran) and answers as told.
function standInGuard(capture: string, file: string, answer: StandIn): string {
  return [
    'import { appendFileSync, existsSync } from "node:fs";',
    "export async function run(_input: string): Promise<number> {",
    `  appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ pid: process.pid, file: ${JSON.stringify(file)}${
      answer.sees ? `, sees: existsSync(${JSON.stringify(answer.sees)})` : ""
    } }) + "\\n");`,
    answer.throws ? '  throw new Error("STANDIN-THREW");' : "",
    answer.stderr ? `  process.stderr.write(${JSON.stringify(answer.stderr)});` : "",
    `  return ${answer.code};`,
    "}",
    "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
  ].join("\n");
}

function standInGuards(dir: string, capture: string, answers: (file: string) => StandIn = () => ({ code: 0 })): void {
  for (const file of GUARD_FILES) {
    writeFileSync(join(dir, ".cursor", "hooks", file), standInGuard(capture, file, answers(file)), "utf-8");
  }
}

function guardRuns(capture: string): Array<{ pid: number; file: string; sees?: boolean }> {
  if (!existsSync(capture)) return [];
  return readFileSync(capture, "utf-8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number; file: string; sees?: boolean });
}

// The shipped guards, each behind a file whose run is no function: the adapter
// starts the real hook as its own process, the path every call took before. The
// file keeps the hook's other exports, since another hook imports from the plan guard.
function childOnlyGuards(dir: string): void {
  for (const file of GUARD_FILES) {
    const path = join(dir, ".cursor", "hooks", file);
    const real = file.replace(/\.ts$/, ".real.ts");
    cpSync(path, join(dir, ".cursor", "hooks", real));
    writeFileSync(path, [
      `export * from "./${real}";`,
      "export const run = undefined;",
      "if (import.meta.main) {",
      `  const { run } = await import("./${real}");`,
      "  process.exit(await run(await Bun.stdin.text()));",
      "}",
    ].join("\n"), "utf-8");
  }
}

function dropLines(dir: string): string[] {
  const health = hooksHealthDir(dir);
  if (!existsSync(health)) return [];
  return readdirSync(health)
    .filter((name) => name.endsWith(".drops"))
    .sort()
    .flatMap((name) => readFileSync(join(health, name), "utf-8").split("\n").filter(Boolean))
    .map((line) => line.replace(/^[^\t]*\t/, ""));
}

// The project folder in either separator (a Windows test project is written
// with forward slashes, a guard names it with backslashes), JSON-escaped or not.
function inProject(text: string, dir: string): string {
  let out = text;
  for (const form of [dir, dir.replaceAll("\\", "/"), dir.replaceAll("/", "\\")]) {
    out = out.replaceAll(JSON.stringify(form).slice(1, -1), "<project>").replaceAll(form, "<project>");
  }
  return out;
}

// A construction project at Code Generation with no approved plan.
function codeGenerationProject(): string {
  const proj = installedProject();
  seedStateFile(proj, "state-construction.md");
  const statePath = join(seededRecordDir(proj), "aidlc-state.md");
  const state = readFileSync(statePath, "utf-8").replace(
    /^- \*\*Current Stage\*\*:.*$/m,
    "- **Current Stage**: code-generation",
  );
  writeFileSync(statePath, state);
  writeActiveDirectiveMarker(proj, { kind: "run-stage", stage: "code-generation", state_sha256: stateDigest(state) });
  return proj;
}

describe("t276 guards run the four guards in the adapter's own process", () => {
  test("G1: a Shell call runs the four guards inside the adapter's process, in order", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const capture = join(proj, "guard-runs.ndjson");
    standInGuards(proj, capture);
    const r = runAdapter(proj, "guards", payload("preToolUseShell", proj));
    expectAllowJson(r);
    expect(r.pid).toBeGreaterThan(0);
    expect(guardRuns(capture)).toEqual(GUARD_FILES.map((file) => ({ pid: r.pid, file })));
  });

  test("G2: a Read runs three guards, a Write four and a Task the plan check, inside the adapter's process", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const capture = join(proj, "guard-runs.ndjson");
    standInGuards(proj, capture);
    const read = runAdapter(proj, "guards", payload("preToolUseShell", proj, {
      tool_name: "Read",
      tool_input: { file_path: join(proj, "README.md") },
    }));
    expectAllowJson(read);
    expect(guardRuns(capture)).toEqual(GUARD_FILES.slice(0, 3).map((file) => ({ pid: read.pid, file })));
    rmSync(capture);
    const write = runAdapter(proj, "guards", payload("preToolUseShell", proj, {
      tool_name: "Write",
      tool_input: { file_path: join(proj, "src", "notes.ts") },
    }));
    expectAllowJson(write);
    expect(guardRuns(capture)).toEqual(GUARD_FILES.map((file) => ({ pid: write.pid, file })));
    rmSync(capture);
    registerTaskParent(proj);
    const task = runAdapter(proj, "guards", payload("preToolUseTask", proj));
    expectAllowJson(task);
    expect(guardRuns(capture)).toEqual([{ pid: task.pid, file: "aidlc-plan-approval-guard.ts" }]);
  });

  test("G3: every guard decision is byte for byte the one the guard's own process gave", () => {
    const cases: Array<{ name: string; project: () => string; input: (dir: string) => string; permission: string }> = [
      {
        name: "an ordinary shell command",
        project: () => {
          const proj = installedProject();
          seedStateFile(proj, "state-construction.md");
          return proj;
        },
        input: (dir) => payload("preToolUseShell", dir),
        permission: "allow",
      },
      {
        name: "a code write before the plan is approved",
        project: codeGenerationProject,
        input: (dir) => payload("preToolUseShell", dir, {
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src", "blocked.ts") },
        }),
        permission: "deny",
      },
      {
        name: "a shell code write before the plan is approved",
        project: codeGenerationProject,
        input: (dir) => payload("preToolUseShell", dir, { tool_input: { command: "uniq input.txt src/blocked.txt" } }),
        permission: "deny",
      },
      {
        name: "a developer launch before the plan is approved",
        project: codeGenerationProject,
        input: (dir) => payload("preToolUseTask", dir, {
          tool_input: {
            subagent_type: "aidlc-developer-agent",
            prompt: `AIDLC-STAGE: code-generation\nAIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}`,
          },
        }),
        permission: "deny",
      },
      {
        name: "a write to a requirements file whose review is READY",
        project: () => projectWithReadyReview().project,
        input: (dir) => {
          const artifact = join(seededRecordDir(dir), "inception", "requirements-analysis", "requirements.md");
          return payload("preToolUseShell", dir, {
            cwd: "",
            tool_input: { command: "printf change >> requirements.md", cwd: dirname(artifact) },
          });
        },
        permission: "deny",
      },
      {
        name: "a reviewer deleting another unit's file",
        project: () => {
          const proj = installedProject();
          activateReviewer(proj);
          mkdirSync(join(seededRecordDir(proj), "construction", "unit-b"), { recursive: true });
          return proj;
        },
        input: (dir) => payload("preToolUseSubagentRead", dir, {
          tool_name: "Delete",
          tool_input: { file_path: join(seededRecordDir(dir), "construction", "unit-b", "design.md") },
        }),
        permission: "deny",
      },
    ];
    for (const item of cases) {
      const decisions = [false, true].map((childOnly) => {
        const dir = item.project();
        if (childOnly) childOnlyGuards(dir);
        const r = runAdapter(dir, "guards", item.input(dir));
        expect(r.code, `${item.name} (${childOnly ? "child" : "here"})`).toBe(0);
        return { stdout: inProject(r.stdout, dir), drops: dropLines(dir).map((line) => inProject(line, dir)) };
      });
      expect((JSON.parse(decisions[0].stdout) as { permission?: string }).permission, item.name).toBe(item.permission);
      expect(decisions[0], item.name).toEqual(decisions[1]);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("G4: a guard that throws fails alone with the line its own process left, and a later refusal still reaches the agent", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const capture = join(proj, "guard-runs.ndjson");
    standInGuards(proj, capture, (file) =>
      file === "aidlc-state-transition-guard.ts"
        ? { code: 0, throws: true }
        : file === "aidlc-plan-approval-guard.ts"
        ? { code: 2, stderr: "STANDIN-REFUSED" }
        : { code: 0 }
    );
    const r = runAdapter(proj, "guards", payload("preToolUseShell", proj));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ permission: "deny", agent_message: "STANDIN-REFUSED" });
    expect(guardRuns(capture).map((run) => run.file)).toEqual([...GUARD_FILES]);
    expect(dropLines(proj)).toEqual([
      "state-transition-guard exited 1 under the Cursor adapter: error: STANDIN-THREW",
    ]);
  });

  // With no engine to start, a guard that fell back to its own process could not
  // run: the shipped guards answering at all shows each one ran here.
  test("G6: the shipped guards run inside the adapter, so their answers arrive with no engine child to start", () => {
    const noEngine = (dir: string) => ({ env: { AIDLC_COMPILED_EXECUTABLE: join(dir, "no-engine-here") } });
    const ordinary = installedProject();
    seedStateFile(ordinary, "state-construction.md");
    expectAllowJson(runAdapter(ordinary, "guards", payload("preToolUseShell", ordinary), noEngine(ordinary)));
    const proj = codeGenerationProject();
    const write = runAdapter(proj, "guards", payload("preToolUseShell", proj, {
      tool_name: "Write",
      tool_input: { file_path: join(proj, "src", "blocked.ts") },
    }), noEngine(proj));
    expect(write.code, write.stderr).toBe(0);
    expect((JSON.parse(write.stdout) as { permission?: string }).permission).toBe("deny");
    expect(dropLines(proj)).toEqual([]);
  });

  test("G5: under the compiled engine a Claude Code turn waiting in the project is settled before the guards run", () => {
    const proj = installedProject();
    seedStateFile(proj, "state-construction.md");
    const pending = join(proj, "aidlc", ".aidlc-sessions", "claude-turns", "chat-waiting.json");
    mkdirSync(dirname(pending), { recursive: true });
    writeFileSync(pending, "[]\n");
    const capture = join(proj, "guard-runs.ndjson");
    standInGuards(proj, capture, () => ({ code: 0, sees: pending }));
    // The guards run here, so the engine path is never started; it only says
    // the adapter runs under the compiled engine, whose hook route settles first.
    const r = runAdapter(proj, "guards", payload("preToolUseShell", proj), {
      env: { AIDLC_COMPILED_EXECUTABLE: join(proj, "no-engine-here") },
    });
    expectAllowJson(r);
    expect(guardRuns(capture)).toEqual(GUARD_FILES.map((file) => ({ pid: r.pid, file, sees: false })));
  });
});
