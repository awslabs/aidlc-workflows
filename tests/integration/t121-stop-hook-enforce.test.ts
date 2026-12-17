// covers: hook:aidlc-continue-workflow, function:refreshActiveDirectiveMarker, function:hasCurrentSharedResumeWait, function:hasCurrentSharedGuardRecoveryWait, function:hasPendingDecision
// covers: function:boundDirectiveMessage, function:isStageWorkLogCall, function:stageWorkLogged
//
// Behavioural contract for the Stop hook `aidlc-continue-workflow.ts` — the framework's
// FIRST flow-altering hook. Migrated from tests/integration/t121-stop-hook-enforce.sh
// (originally TAP plan 13; now 16 named tests — the original 13 .sh assertions
// plus the three (e) human-wait carve-out cases added with that feature).
// Mechanism: cli. The hook's entire contract lives on the
// PROCESS boundary — it reads Claude Code JSON off stdin, resolves the project
// via CLAUDE_PROJECT_DIR, spawns a sub-engine (`aidlc-orchestrate.ts next`)
// via Bun.spawnSync, and answers by writing {"decision":"block",...} to stdout
// (or nothing) and exiting 0. There is no exported function to call in-process;
// the seam is the spawn, stdin, env, stdout, exit code, and the on-disk guard
// file. So like the .sh we spawn the REAL hook with a MOCK engine placed at
// <proj>/.claude/tools/aidlc-orchestrate.ts whose emitted directive `kind` is
// driven by MOCK_KIND. This isolates the hook's block/done/guard logic from
// engine correctness (the engine has its own corpus in t114/t118).
//
// Source under test (dist/claude/.claude/hooks/aidlc-continue-workflow.ts):
//   allowStop() - emit nothing, exit 0 (the precedent non-blocking pattern)
//   blockStop(reason) - console.log({decision:"block",reason}); exit 0
//   guardFilePath() - aidlc-docs/.aidlc-engine/stop-hook/block-count.json
//   progressSignature(state, directive) - Current Stage + state digest +
//          directive position (kind/stage/Unit/part)
//   decideBlock(state, directive, stopHookActive) - the no-progress counter + cap logic:
//          - sameSignature  → nextCount = prior.count + 1
//          - prior===null && stopHookActive → nextCount = 2 (joining mid-flight)
//          - else → nextCount = 1
//          - persist; RELEASE (return false) once nextCount >= cap, else block
//   runEngineNextDirective() - spawns the engine; null (spawn fail / non-zero /
//          unparseable) fails OPEN (allow)
//   continuationReason(kind, stage) - names "pending step", the kind, the
//          forwarding-loop steps; phrased as continuation, never override-shaped
//   isTTY -> allowStop; no aidlc-state.md -> allowStop; done ->
//          resetGuard + allowStop; garbage stdin -> stopHookActive=false (no crash)
//   blockCap() (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP overrides); the default is
//          now RUN-MODE aware (defaultBlockCap): 8 for autonomous
//          Construction (AUTONOMOUS_BLOCK_CAP), 2 otherwise (INTERACTIVE_BLOCK_CAP)
//   isConversationalStop() / transcriptIsConversational() /
//          isEngineToolCall(): the tier-3 conversational carve-out reads
//          the harness transcript (Claude / Codex) and ALLOWS when the most
//          recent human prompt was answered with NO workflow-engine call
//
// Old TAP -> new test parity (13 .sh assertions -> 13 named tests, several
// STRONGER — exact-shape JSON parse, no override-verbs scan, block,block,
// RELEASE,RELEASE sequence, persisted-counter reset):
//   .sh (a) assert RC=0 on pending           -> "(a) exits 0 on a pending directive"
//   .sh (a) decision:block in stdout         -> "(a) pending run-stage directive emits decision:block"
//   .sh (a) reason names pending work + kind  -> "(a) reason names the pending run-stage work as on-task continuation"
//   .sh (a) reason re-feeds loop, no override -> "(a) reason is a sanctioned continuation (re-feeds the loop, no override verbs)"
//   .sh (b) assert RC=0 on done               -> "(b) done directive exits 0"
//   .sh (b) done => empty stdout              -> "(b) done directive emits nothing (stop allowed)"
//   .sh (c1) RC=0 at ceiling                  -> "(c1) recursion guard at ceiling exits 0"
//   .sh (c1) cap8 + stop_hook_active releases -> "(c1) counter at default cap (8) + stop_hook_active releases (no block)"
//   .sh (c2) block,block,RELEASE,RELEASE       -> "(c2) no-progress streak (cap 3) flips at the cap and stays released"
//   .sh (c3) progress resets streak to 1      -> "(c3) progress (stage pivot) resets the no-progress streak to 1"
//   .sh (d) RC=0 with no state file           -> "(d) no aidlc-state.md exits 0"
//   .sh (d) no-op outside AIDLC => empty       -> "(d) no active workflow emits nothing (non-AIDLC session never blocked)"
//   .sh robustness (3 fail-open sub-cases)    -> "garbage stdin + unparseable engine output fail OPEN"
//
// NEW (no .sh predecessor) — the tier-1 human-wait carve-out. The hook reads
// the current stage's checkbox state (exported parseCheckboxes, aidlc-lib.ts)
// and ALLOWS the stop when it is positively [?]/[R], so an interactive
// gate / Request-Changes pause no longer spams the forwarding-loop nudge:
//   (e) [?] awaiting-approval -> ALLOW (run-stage pending, but human-wait)
//   (e) [R] revising          -> ALLOW (Request-Changes loop, human-wait)
//   (e) [-] in-progress       -> BLOCK (positive-only; not widened into [-])
//
// NEW (the tier-3 conversational carve-out + the run-mode-aware default cap,
// issue #365 broader reading). The hook reads the harness transcript
// (Claude / Codex) and ALLOWS when the human's last prompt was answered with NO
// workflow-engine call; the default block cap is 2 interactive / 8 autonomous:
//   (f) Claude chat transcript (TEXT-only answer)        -> ALLOW (conversational)
//   (f) Claude transcript + aidlc-orchestrate Bash call  -> BLOCK (engine engaged)
//   (f) Codex rollout chat transcript                    -> ALLOW (codex reader)
//   (f) Codex rollout + function_call aidlc-orchestrate  -> BLOCK
//   (f) chat transcript under autonomous Construction    -> BLOCK (carve-out off)
//   (f) autonomous cap is 8 (count 2 + stop_hook_active) -> BLOCK (not interactive 2)
//   (f) transcript_path -> nonexistent file              -> BLOCK (fail-closed, count 1)
//   (g) interactive default cap 2: block then RELEASE at the 2nd no-progress
//   (g) autonomous default cap 8: same sequence blocks 1-7, releases only at 8
//
// §6-E note: this is a non-golden twin (a flow-altering hook whose block event
// must ACTUALLY FIRE). Cases (a)/(c2) drive the BLOCK path to real
// {"decision":"block"} stdout; the guard/release/fail-open cases prove the hook
// lets go — a happy-path-only twin would not be equal-or-stronger.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { setDefaultTimeout, afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  intentsDirOf,
  seededAuditDir,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { writeSessionPidEntry, stateDigest, writeActiveDirectiveMarker, addPendingPersonLines, writeUnitScopeStamp,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { sessionRecordPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { markSubagentInflight } from "../../dist/claude/.claude/tools/aidlc-subagent-inflight.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath; // the bun running this test (mirrors t104)
const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOOK_TS = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "hooks",
  "aidlc-continue-workflow.ts",
);
const ORCHESTRATE_TS = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-orchestrate.ts",
);
const UTILITY_TS = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-utility.ts",
);

// P9 per-intent layout: the stop hook reads state (stateFilePath), the guard
// counter (stopHookDir → <record>/.aidlc-engine/stop-hook/block-count.json), and the
// current stage's canonical or per-unit memory/questions dir. All re-root under
// the active intent's record. We PIN the clone-id so audit fixtures resolve to
// the same shard across the hook subprocess and this test process.
const PINNED_CLONE_ID = "testcloneid121";
function pinnedShardName(): string {
  const host =
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "host";
  return `${host}-${PINNED_CLONE_ID}.md`;
}
function pinnedShardPath(proj: string): string {
  return join(seededAuditDir(proj), pinnedShardName());
}
/** Seed the per-intent workspace shell + pin the clone-id (mirrors fixtures.ts
 *  seedWorkspaceShell). */
function seedShell(proj: string): void {
  const intentsDir = intentsDirOf(proj, DEFAULT_SPACE);
  mkdirSync(join(proj, "aidlc", "spaces", DEFAULT_SPACE, "memory"), { recursive: true });
  mkdirSync(seededRecordDir(proj), { recursive: true });
  writeFileSync(join(proj, "aidlc", "active-space"), `${DEFAULT_SPACE}\n`, "utf-8");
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
  mkdirSync(join(proj, "aidlc", ".aidlc-engine"), { recursive: true });
  writeFileSync(join(proj, "aidlc", ".aidlc-engine", "clone-id"), `${PINNED_CLONE_ID}\n`, "utf-8");
}

// The stop-hook guard counter, re-rooted under the record (stopHookDir).
function guardFilePath(proj: string): string {
  return join(seededRecordDir(proj), ".aidlc-engine/stop-hook", "block-count.json");
}

function seedActiveDirectiveMarker(proj: string, stage: string, unit?: string): void {
  const state = readFileSync(seededStateFile(proj), "utf-8");
  mkdirSync(dirname(join(seededRecordDir(proj), ".aidlc-engine/active-directive.json")), { recursive: true });
  writeFileSync(
    join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"),
    `${JSON.stringify({
      version: 1,
      stage,
      ...(unit ? { unit } : {}),
      state_sha256: stateDigest(state),
    })}\n`,
  );
}

/** The marker the agent's own delivery leaves (a version-2 marker carries its kind): a rules part, or the run-stage. */
function seedIssuedMarker(proj: string, stage: string, kind: "load-steering" | "run-stage", part?: { part: number; parts: number }): void {
  const state = readFileSync(seededStateFile(proj), "utf-8");
  writeActiveDirectiveMarker(proj, { kind, stage, state_sha256: stateDigest(state), ...(part ?? {}) });
}

/** The same mock engine under the Kiro layout (.kiro/tools), beside the Claude one. */
function addKiroLayout(proj: string): Record<string, string> {
  mkdirSync(join(proj, ".kiro", "tools"), { recursive: true });
  writeFileSync(join(proj, ".kiro", "tools", "aidlc-orchestrate.ts"), MOCK_ENGINE, "utf-8");
  return { AIDLC_HARNESS_DIR: ".kiro" };
}

const COPILOT_SESSION = "t121-copilot-owner";
function seedCopilotDirective(
  proj: string,
  kind = "run-stage",
  unit?: string,
  message?: string,
): void {
  const state = readFileSync(seededStateFile(proj), "utf-8");
  const digest = stateDigest(state);
  const commandDigest = createHash("sha256").update("next").digest("hex");
  mkdirSync(dirname(join(seededRecordDir(proj), ".aidlc-engine/active-directive.json")), { recursive: true });
  writeFileSync(
    join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"),
    `${JSON.stringify({
      version: 2,
      revision: 1,
      project_sha256: createHash("sha256").update(realpathSync(proj)).digest("hex"),
      intent_uuid: "00000000-0000-7000-8000-000000000001",
      state_present: true,
      state_sha256: digest,
      owner_session: COPILOT_SESSION,
      owner_epoch: 1,
      context_epoch: 0,
      kind,
      stage: "requirements-analysis",
      ...(unit ? { unit } : {}),
      ...(message !== undefined ? { message } : {}),
      delivery: "delivered",
      needs_rehydrate: false,
      active_attempt: {
        id: "settled-next",
        command_kind: "next",
        command_sha256: commandDigest,
        issued_state_sha256: digest,
        session_id: COPILOT_SESSION,
        owner_epoch: 1,
        context_epoch: 0,
        status: "settled",
        result_kind: kind,
      },
      event_sequence: 1,
      human_sequence: 0,
      engine_sequence: 1,
      conversation_sequence: 0,
      stop_count: 0,
    }, null, 2)}\n`,
  );
}

function seedSessionlessResumeMarker(
  proj: string,
  kind: "ask" | "run-stage" = "ask",
  stage = "requirements-analysis",
): string {
  const state = readFileSync(seededStateFile(proj), "utf-8");
  const stateSha256 = stateDigest(state);
  const projectSha256 = createHash("sha256").update(realpathSync(proj)).digest("hex");
  const ownerSession = `sessionless:${projectSha256.slice(0, 16)}`;
  const markerPath = join(seededRecordDir(proj), ".aidlc-engine/active-directive.json");
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    `${JSON.stringify({
      version: 2,
      revision: 1,
      project_sha256: projectSha256,
      intent_uuid: "00000000-0000-7000-8000-000000000001",
      state_present: true,
      state_sha256: stateSha256,
      owner_session: ownerSession,
      owner_epoch: 0,
      context_epoch: 0,
      kind,
      stage,
      delivery: "issued",
      needs_rehydrate: false,
      active_attempt: {
        id: "sessionless",
        command_kind: "next",
        command_sha256: stateSha256,
        issued_state_sha256: stateSha256,
        session_id: ownerSession,
        owner_epoch: 0,
        context_epoch: 0,
        status: "settled",
      },
      resume: {
        status: "waiting",
        issuing_stage: stage,
        issuing_state_sha256: stateSha256,
        issuing_session: ownerSession,
        issuing_intent_uuid: "00000000-0000-7000-8000-000000000001",
      },
      event_sequence: 0,
      human_sequence: 0,
      engine_sequence: 0,
      conversation_sequence: 0,
      stop_count: 0,
    }, null, 2)}\n`,
  );
  return markerPath;
}

function rewriteCopilotMarker(proj: string, update: (marker: Record<string, unknown>) => void): void {
  const path = join(seededRecordDir(proj), ".aidlc-engine/active-directive.json");
  const marker = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  update(marker);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(marker, null, 2)}\n`);
}

function seedSessionlessRecoveryMarker(
  proj: string,
  response?: "awaiting-feedback" | "ready",
  stage = "requirements-analysis",
): string {
  const path = seedSessionlessResumeMarker(proj, "ask", stage);
  rewriteCopilotMarker(proj, (marker) => {
    delete marker.resume;
    marker.ask_type = "guard-recovery";
    marker.remedies = [{ op: "request-changes", action: "Request Changes", interaction: "human-input" }];
    if (response) {
      marker.delivery = "consumed";
      marker.guard_recovery_response = {
        status: response,
        selected_op: "request-changes",
        selection_sha256: "a".repeat(64),
        ...(response === "ready" ? { feedback_sha256: "b".repeat(64) } : {}),
      };
    }
  });
  return path;
}

const tempDirs: string[] = [];

// Every case owns its projects. Retire them per case instead of accumulating
// the entire file's fixtures for one cleanup hook (7s on Windows CI).
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// The MOCK engine, byte-for-byte the .sh's heredoc: emit one directive of
// kind=$MOCK_KIND. `done` carries the terminal shape; `__nonzero__` simulates
// an engine that fails to answer (non-zero exit, no directive). The hook
// spawns this via join(projectDir, ".claude/tools/aidlc-orchestrate.ts").
//
// IT ALSO WRITES AN ENV WITNESS, and that is load-bearing rather than
// incidental. The mock never calls markEngineTouch, so `.aidlc-engine/engine-touch`
// cannot be refreshed by the hook's probe no matter what the spawn env carries
// — which means an mtime-equality assertion here is trivially satisfied and
// passes even with the probe marking deleted from the hook (proved by mutation
// in review of #687). The witness records what the hook ACTUALLY put in the
// child's environment, so the assertion has something real to bite on. The lib
// half of the same contract — markEngineTouch honouring the mark — is pinned
// in-process by t259.
const MOCK_ENGINE = `// t121 mock engine: emit one directive of kind=$MOCK_KIND.
// Record the probe env var the parent delivered, before anything else can throw.
try {
  const { writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  writeFileSync(
    join(import.meta.dir, "..", "..", ".probe-env-witness.json"),
    JSON.stringify({
      probe: process.env.AIDLC_STOP_HOOK_PROBE ?? null,
      sessionOverride: process.env.AIDLC_SESSION_OVERRIDE ?? null,
      sessionOverrideSource:
        process.env.AIDLC_SESSION_OVERRIDE_SOURCE ?? null,
    }),
    "utf-8",
  );
} catch { /* the witness is diagnostic; never fail the mock over it */ }
const kind = process.env.MOCK_KIND ?? "run-stage";
const stage = process.env.MOCK_STAGE ?? "requirements-analysis";
const message = process.env.MOCK_MESSAGE ?? "The requirements source could not be read.";
const unit = process.env.MOCK_UNIT ?? "";
const part = Number(process.env.MOCK_PART ?? "1");
const parts = Number(process.env.MOCK_PARTS ?? "2");
const continueToken = process.env.MOCK_CONTINUE_TOKEN ?? "steering-token-495";
const units = (process.env.MOCK_UNITS ?? "auth,billing").split(",").filter(Boolean);
const wave = process.env.MOCK_WAVE ? JSON.parse(process.env.MOCK_WAVE) : undefined;
if (process.env.MOCK_REWRITE_MARKER === "1") {
  try {
    const { readFileSync, writeFileSync } = require("node:fs");
    const markerPath = process.env.MOCK_MARKER_PATH;
    const marker = JSON.parse(readFileSync(markerPath, "utf-8"));
    marker.revision = (marker.revision ?? 0) + 1;
    marker.kind = kind;
    marker.stage = stage;
    if (kind === "error") marker.message = message;
    else delete marker.message;
    if (unit) marker.unit = unit;
    else delete marker.unit;
    writeFileSync(markerPath, JSON.stringify(marker, null, 2) + "\\n", "utf-8");
  } catch { /* opt-in marker publication is only a test witness */ }
}
if (kind === "done") {
  console.log(JSON.stringify({ kind: "done", reason: "Workflow complete." }));
} else if (kind === "parked") {
  console.log(JSON.stringify({ kind: "parked", reason: "Workflow parked at \\"requirements-analysis\\".", stage }));
} else if (kind === "__nonzero__") {
  process.stderr.write("mock engine failure\\n");
  process.exit(1);
} else if (kind === "error") {
  console.log(JSON.stringify({ kind, stage, message }));
} else if (kind === "load-steering") {
  console.log(JSON.stringify({
    kind,
    stage,
    part,
    parts,
    receipt: continueToken,
    next: "bun .claude/tools/aidlc-orchestrate.ts continue " + continueToken,
    ...(process.env.MOCK_OFFER_AUTONOMY === "1" ? { offer_autonomy: true } : {}),
    rules_content: [
      {
        path: "aidlc/spaces/default/memory/org.md",
        text: "# Org Rules\\n\\nALWAYS preserve this exact stop-recovered policy.\\n",
      },
    ],
  }));
} else if (kind === "invoke-swarm") {
  console.log(JSON.stringify({ kind, stage, units }));
} else {
  const policy = process.env.MOCK_OFFER_AUTONOMY === "1"
    ? { construction_policy: { offer_autonomy: true } }
    : process.env.MOCK_OFFER_AUTONOMY === "0" ? { construction_policy: { offer_autonomy: false } } : {};
  console.log(JSON.stringify({ kind, stage, ...(unit ? { unit } : {}), ...(wave ? { wave } : {}), ...policy }));
}
process.exit(0);
`;

/** A self-contained project with a MOCK engine + the per-intent shell (so the
 *  stop hook's state/audit/guard/memory paths resolve under the record). Mirrors
 *  make_project (.sh). */
function makeProject(): string {
  const proj = mkdtempSync(join(tmpdir(), "aidlc-t121-"));
  tempDirs.push(proj);
  mkdirSync(join(proj, ".claude", "tools"), { recursive: true });
  writeFileSync(
    join(proj, ".claude", "tools", "aidlc-orchestrate.ts"),
    MOCK_ENGINE,
    "utf-8",
  );
  seedShell(proj);
  return proj;
}

/** Write the audit fixture into the pinned per-clone shard. */
function seedAuditShard(proj: string, body = "audit row 1\n"): void {
  mkdirSync(seededAuditDir(proj), { recursive: true });
  writeFileSync(pinnedShardPath(proj), body, "utf-8");
}

function seedInteractionAudit(
  proj: string,
  events: Array<{
    event:
      | "DECISION_RECORDED"
      | "QUESTION_ANSWERED"
      | "SUMMARY_CONFIRMATION_RECORDED"
      | "PLAN_APPROVAL_RECORDED"
      | "GATE_APPROVED"
      | "GATE_REJECTED"
      | "STAGE_STARTED"
      | "WORKFLOW_STARTED"
      | "STAGE_JUMPED";
    stage: string;
    unit?: string;
    workflow?: string;
    fields?: Record<string, string>;
  }>,
): void {
  const timestamp = "2026-08-03T18:57:53Z";
  const body = events
    .map(
      ({ event, stage, unit, workflow, fields }) =>
        `## ${event}\n` +
        `**Timestamp**: ${timestamp}\n` +
        `**Event**: ${event}\n` +
        `**Stage**: ${stage}\n` +
        (unit ? `**Unit**: ${unit}\n` : "") +
        (workflow ? `**Workflow**: ${workflow}\n` : "") +
        Object.entries(fields ?? {}).map(([key, value]) => `**${key}**: ${value}\n`).join("") +
        "\n---\n",
    )
    .join("");
  seedAuditShard(proj, body);
}

/** Seed an active mid-stage workflow so the hook reaches the engine call. */
function seedActive(proj: string, slug = "requirements-analysis"): void {
  writeFileSync(
    seededStateFile(proj),
    `- **Workflow**: feature\n- **Scope**: feature\n- **Current Stage**: ${slug}\n`,
    "utf-8",
  );
  seedAuditShard(proj);
}

/**
 * Seed an active workflow whose Current Stage ALSO carries a checkbox row in a
 * given state — the shape the tier-1 human-wait carve-out reads. `marker` is the
 * raw checkbox glyph ("?" awaiting-approval, "R" revising, "-" in-progress); the
 * row matches parseCheckboxes' `^- \[([ xSR?-])\] (\S+)\s*—\s*(.*)$` grammar
 * (aidlc-record-core.ts - note the em-dash). seedActive's stateless shape (no rows)
 * remains the default the 13 legacy assertions use, which is exactly why they
 * stay green: parseCheckboxes returns [] and the carve-out cannot trigger.
 */
function seedActiveWithCheckbox(
  proj: string,
  marker: string,
  slug = "requirements-analysis",
): void {
  writeFileSync(
    seededStateFile(proj),
    `- **Workflow**: feature\n- **Scope**: feature\n- **Current Stage**: ${slug}\n` +
      `\n## Stage Progress\n- [${marker}] ${slug} — EXECUTE\n`,
    "utf-8",
  );
  seedAuditShard(proj);
}

/**
 * Seed an active workflow at [-] in-progress for the tier-2 pending-question
 * carve-out. Writes Lifecycle Phase (so the hook can derive the canonical or
 * per-unit stage dir) and a `[-]` checkbox row. Options:
 *   - `questions`: if given, writes `<slug>-questions.md` in the stage dir with
 *     this body (a blank `[Answer]:` tag = a pending question; an answered one
 *     = resolved). Omit to seed NO questions file.
 *   - `unit`: if given for Construction, writes under the per-unit
 *     `<record>/construction/<unit>/<slug>/` layout and must also be returned by
 *     the mock engine for the hook to select that exact directory.
 *   - `currentSlug`: when set, keeps the state cursor on this different stage
 *     while the questions file belongs to `slug` (the unit-major interleave).
 *   - `autonomy`: if given, writes `- **Construction Autonomy Mode**: <value>`
 *     into state.
 *   - `iteration`: if given, writes the Construction Iteration runtime field.
 * `phase` defaults to inception (requirements-analysis' real phase).
 */
function seedInProgressWithQuestions(
  proj: string,
  opts: {
    slug?: string;
    phase?: string;
    questions?: string;
    autonomy?: string;
    currentSlug?: string;
    iteration?: string;
    unit?: string;
  } = {},
): void {
  const slug = opts.slug ?? "requirements-analysis";
  const currentSlug = opts.currentSlug ?? slug;
  const phase = opts.phase ?? "inception";
  const autonomyLine = opts.autonomy
    ? `- **Construction Autonomy Mode**: ${opts.autonomy}\n`
    : "";
  const iterationLine = opts.iteration
    ? `- **Construction Iteration**: ${opts.iteration}\n`
    : "";
  writeFileSync(
    seededStateFile(proj),
    `- **Workflow**: feature\n- **Scope**: feature\n- **Lifecycle Phase**: ${phase.toUpperCase()}\n` +
      `- **Current Stage**: ${currentSlug}\n${autonomyLine}${iterationLine}` +
      `\n## Stage Progress\n- [-] ${currentSlug} — EXECUTE\n` +
      (currentSlug === slug ? "" : `- [ ] ${slug} — EXECUTE\n`),
    "utf-8",
  );
  seedAuditShard(proj);
  if (opts.questions !== undefined) {
    // The stage's questions dir re-roots under the record.
    const stageDir = opts.unit
      ? join(seededRecordDir(proj), phase.toLowerCase(), opts.unit, slug)
      : join(seededRecordDir(proj), phase.toLowerCase(), slug);
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, `${slug}-questions.md`), opts.questions, "utf-8");
  }
}

/**
 * Write a harness transcript file under the project for the tier-3
 * conversational carve-out, and return its absolute path. The hook reads it off
 * the Stop payload's `transcript_path` and classifies the ending turn
 * (transcriptIsConversational, aidlc-continue-workflow.ts). Two formats:
 *   - "claude": message-shaped JSONL. A genuine human prompt is
 *     `{type:"user",message:{role:"user",content:"..."}}` (string or a [{type:"text"}]
 *     array; a [{type:"tool_result"}] array is NOT a human prompt). An assistant
 *     turn is `{type:"assistant",message:{role:"assistant",content:[...]}}`; an
 *     engine call is a `tool_use` Bash running aidlc-orchestrate/aidlc-state.
 *   - "codex": rollout JSONL, `{type:"response_item",payload:{...}}`. A human
 *     prompt is `payload:{type:"message",role:"user",content:[{type:"input_text"}]}`;
 *     an engine call is `payload:{type:"function_call",name:"Bash",arguments:"<json>"}`.
 * The file basename matters for codex: the hook picks the codex reader ONLY when
 * the path ends in `rollout-*.jsonl` (aidlc-continue-workflow.ts), so the codex variant is
 * written as `rollout-<stamp>.jsonl` and the claude variant as `transcript.jsonl`.
 *
 * `engineCall`: when false the assistant answers the human with TEXT only (a
 * conversational turn -> ALLOW); when true the assistant runs an
 * aidlc-orchestrate Bash call after the human prompt (engine engaged -> BLOCK).
 */
function seedTranscript(
  proj: string,
  opts: { format: "claude" | "codex"; engineCall: boolean },
): string {
  let body: string;
  let name: string;
  if (opts.format === "claude") {
    name = "transcript.jsonl";
    const human = JSON.stringify({
      type: "user",
      message: { role: "user", content: "What does this stage actually do?" },
    });
    const assistant = opts.engineCall
      ? JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                name: "Bash",
                input: { command: "bun .claude/tools/aidlc-orchestrate.ts next" },
              },
            ],
          },
        })
      : JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "It analyses the requirements." }],
          },
        });
    body = `${human}\n${assistant}\n`;
  } else {
    // Codex rollout: the basename MUST end in rollout-*.jsonl for the hook to
    // select the codex reader.
    name = "rollout-2026-06-26T00-00-00.jsonl";
    const human = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Explain what this stage does." }],
      },
    });
    const assistant = opts.engineCall
      ? JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "Bash",
            arguments: JSON.stringify({
              command: "bun .codex/tools/aidlc-orchestrate.ts next",
            }),
          },
        })
      : JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "It analyses the requirements." }],
          },
        });
    body = `${human}\n${assistant}\n`;
  }
  const path = join(proj, name);
  writeFileSync(path, body, "utf-8");
  return path;
}

/**
 * A flexible transcript builder for the (h) classifier-refinement cases. Where
 * seedTranscript above writes a fixed 2-entry shape, this one takes an ORDERED
 * list of high-level entries and emits the matching JSONL line per harness, so a
 * single test can model multi-turn transcripts (a human prompt, the hook's own
 * isMeta re-prompt, an engine call with a specific command, plain text, ...).
 *
 * Entry kinds (the hook's transcriptIsConversational classifies them via
 * isEngineToolCall, aidlc-continue-workflow.ts):
 *   - {kind:"human", text}        a genuine human prompt (the anchor the hook
 *                                 answers; string content).
 *   - {kind:"text"}               an assistant TEXT-only turn (no engine call).
 *   - {kind:"bash", command}      an assistant turn that runs a Bash tool with
 *                                 `command`; the hook routes the command string
 *                                 through isEngineToolCall (read-only `--status`
 *                                 / `aidlc-utility` are NOT engagement; a bare
 *                                 `next` / `report` / `aidlc-state approve` ARE).
 *   - {kind:"meta", text}         a `type:"user"` entry with `isMeta:true`
 *                                 (Claude only): the Stop hook's own injected
 *                                 continuation, which the classifier must SKIP
 *                                 so it does not reset the human-prompt anchor.
 *   - {kind:"userText", text}     a `type:"user"` entry WITHOUT isMeta (Claude)
 *                                 / a plain user message (Codex). Used to model
 *                                 the hook-feedback turn excluded purely by its
 *                                 "Stop hook feedback:" content prefix.
 *   - {kind:"queued", text, origin} (Claude only) a message fed into a running
 *                                 turn: an attachment entry, never a user row,
 *                                 tagged with Claude Code's origin kind (null:
 *                                 no origin field, as older builds write it).
 *   - {kind:"helper", name, id?}  a helper call: on Codex a collaboration
 *                                 function_call (`spawn_agent`, `followup_task`,
 *                                 `wait_agent`, or the older `wait`), as a live
 *                                 0.169 rollout records it; on Claude a `Task`
 *                                 tool_use.
 *   - {kind:"helperAnswer"}       (Codex only) the helper's answer, which Codex
 *                                 records in the parent rollout as an
 *                                 `agent_message` item.
 *
 * Mirrors seedTranscript's file-naming contract: the codex variant is written as
 * `rollout-*.jsonl` (so the hook picks the codex reader, aidlc-continue-workflow.ts); the
 * claude variant as `transcript.jsonl`.
 */
type TranscriptEntry =
  | { kind: "human"; text: string }
  | { kind: "text" }
  | { kind: "bash"; command: string; id?: string }
  | { kind: "exec"; cmd: string; id?: string }
  | { kind: "localShell"; argv: string[]; id?: string }
  | { kind: "bashBatch"; calls: Array<{ command: string; id: string }> }
  | { kind: "result"; id: string; output: unknown; failed?: boolean }
  | { kind: "meta"; text: string }
  | { kind: "userText"; text: string }
  | { kind: "queued"; text: string; origin: string | null }
  | { kind: "helper"; name: "spawn_agent" | "followup_task" | "wait_agent" | "wait"; id?: string }
  | { kind: "helperAnswer" };

function seedTranscriptEntries(
  proj: string,
  format: "claude" | "codex",
  entries: TranscriptEntry[],
): string {
  const lines: string[] = [];
  for (const e of entries) {
    if (format === "claude") {
      switch (e.kind) {
        case "human":
          lines.push(
            JSON.stringify({ type: "user", message: { role: "user", content: e.text } }),
          );
          break;
        case "userText":
          // A type:"user" entry with NO isMeta, excluded only if its content
          // starts with "Stop hook feedback:" (the content guard).
          lines.push(
            JSON.stringify({ type: "user", message: { role: "user", content: e.text } }),
          );
          break;
        case "meta":
          // The Stop hook's own re-prompt: isMeta:true AND the content prefix.
          lines.push(
            JSON.stringify({
              type: "user",
              isMeta: true,
              message: { role: "user", content: e.text },
            }),
          );
          break;
        case "text":
          lines.push(
            JSON.stringify({
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Sure, here is the answer."}],
              },
            }),
          );
          break;
        case "bash":
          lines.push(
            JSON.stringify({
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "tool_use", ...(e.id ? { id: e.id } : {}), name: "Bash", input: { command: e.command } }],
              },
            }),
          );
          break;
        case "exec":
        case "localShell": {
          const command = e.kind === "exec" ? e.cmd : e.argv.join(" ");
          lines.push(JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", ...(e.id ? { id: e.id } : {}), name: "Bash", input: { command } }],
            },
          }));
          break;
        }
        case "bashBatch":
          lines.push(JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: e.calls.map((call) => ({
                type: "tool_use", id: call.id, name: "Bash", input: { command: call.command },
              })),
            },
          }));
          break;
        case "result":
          lines.push(JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: e.id, content: e.output, is_error: e.failed ?? false }],
            },
          }));
          break;
        case "queued":
          // The shape Claude Code 2.1.296 writes (live transcripts).
          lines.push(JSON.stringify({
            type: "attachment",
            attachment: {
              type: "queued_command",
              prompt: e.text,
              commandMode: e.origin === "task-notification" ? "task-notification" : "prompt",
              ...(e.origin === null ? {} : { origin: { kind: e.origin } }),
              ...(e.origin === "human" ? { humanTurn: true } : {}),
            },
          }));
          break;
        case "helper":
          lines.push(JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", ...(e.id ? { id: e.id } : {}), name: "Task", input: { description: "scan", prompt: "scan", subagent_type: "aidlc-developer-agent" } }],
            },
          }));
          break;
      }
    } else {
      switch (e.kind) {
        case "human":
        case "userText":
          lines.push(
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: e.text }],
              },
            }),
          );
          break;
        case "meta":
          // Codex has no isMeta flag; the hook excludes the hook-feedback turn by
          // its content prefix only, so a "meta" entry on codex is a plain user
          // message whose text carries the "Stop hook feedback:" prefix.
          lines.push(
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: e.text }],
              },
            }),
          );
          break;
        case "text":
          lines.push(
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Sure, here is the answer."}],
              },
            }),
          );
          break;
        case "bash":
          lines.push(
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "function_call",
                ...(e.id ? { call_id: e.id } : {}),
                name: "Bash",
                arguments: JSON.stringify({ command: e.command }),
              },
            }),
          );
          break;
        case "exec":
          // Codex 0.160's shell call, as a live rollout records it.
          lines.push(JSON.stringify({
            type: "response_item",
            payload: {
              type: "function_call",
              name: "exec_command",
              arguments: JSON.stringify({ cmd: e.cmd, max_output_tokens: 12000 }),
              ...(e.id ? { call_id: e.id } : {}),
            },
          }));
          break;
        case "localShell":
          // The shell call older Codex recorded: the command as an argv list.
          lines.push(JSON.stringify({
            type: "response_item",
            payload: {
              type: "local_shell_call",
              ...(e.id ? { call_id: e.id } : {}),
              status: "completed",
              action: { type: "exec", command: e.argv },
            },
          }));
          break;
        case "bashBatch":
          for (const call of e.calls) {
            lines.push(JSON.stringify({
              type: "response_item",
              payload: {
                type: "function_call", call_id: call.id, name: "Bash",
                arguments: JSON.stringify({ command: call.command }),
              },
            }));
          }
          break;
        case "result":
          lines.push(JSON.stringify({
            type: "response_item",
            payload: { type: "function_call_output", call_id: e.id, output: e.output, is_error: e.failed ?? false },
          }));
          break;
        case "helper":
          // Codex 0.169's collaboration calls, as a live rollout records them.
          lines.push(JSON.stringify({
            type: "response_item",
            payload: {
              type: "function_call",
              status: "completed",
              name: e.name,
              namespace: "collaboration",
              arguments: JSON.stringify(e.name === "wait_agent" || e.name === "wait" ? { timeout_ms: 60000 } : { task_name: "scan", message: "scan the code" }),
              ...(e.id ? { call_id: e.id } : {}),
            },
          }));
          break;
        case "helperAnswer":
          lines.push(JSON.stringify({
            type: "response_item",
            payload: {
              type: "agent_message",
              author: "/root/scan",
              recipient: "/root",
              content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER" }],
            },
          }));
          break;
      }
    }
  }
  const name = format === "codex" ? "rollout-2026-06-26T00-00-00.jsonl" : "transcript.jsonl";
  const path = join(proj, name);
  writeFileSync(path, `${lines.join("\n")}\n`, "utf-8");
  return path;
}

// A value next accepts and names as a config command, which the utility can
// still refuse: a relaxed Guard Policy lowers fences, so the setter refuses it
// from chat, and a memory layer holding strict refuses it outright. (next
// itself refuses a depth or review word outside the allowed ones, so those can
// no longer reach a config command.)
function terminalConfigDispatch(proj: string): string {
  // The ordinary hook fixtures deliberately omit engine-only metadata; the
  // real dispatcher requires a current state version before reading modifiers.
  const statePath = seededStateFile(proj);
  writeFileSync(statePath, `- **State Version**: 8\n${readFileSync(statePath, "utf-8")}`);
  const result = spawnSync(BUN, [
    join(dirname(UTILITY_TS), "aidlc-orchestrate.ts"),
    "next", "--guard-policy", "relaxed", "--project-dir", proj,
  ], { encoding: "utf-8", env: process.env });
  expect(result.status, result.stderr).toBe(0);
  const directive = JSON.parse(result.stdout);
  expect(directive.kind, result.stdout).toBe("print");
  expect(directive.message).toContain("config set guard-policy relaxed");
  expect(directive.message).toContain("then print its output verbatim and stop.");
  return result.stdout;
}

// `typed`: the person typed the switch, so the setter the print names needs no
// words of theirs; otherwise the print names the slot for them after it.
function terminalModifierDispatch(proj: string, flags: string[], command: string, typed = true): string {
  const statePath = seededStateFile(proj);
  writeFileSync(statePath, `- **State Version**: 8\n${readFileSync(statePath, "utf-8")}`);
  if (typed) recordTypedLine(proj, flags);
  const result = spawnSync(BUN, [
    join(dirname(UTILITY_TS), "aidlc-orchestrate.ts"),
    "next", ...flags, "--project-dir", proj,
  ], { encoding: "utf-8", env: process.env });
  expect(result.status, result.stderr).toBe(0);
  const directive = JSON.parse(result.stdout);
  expect(directive.kind, result.stdout).toBe("print");
  expect(directive.message).toContain(typed ? `${command}\`` : command);
  expect(directive.message).toContain("then print its output verbatim and stop.");
  return result.stdout;
}

function recordTypedLine(proj: string, flags: string[]): void {
  const typed = spawnSync(BUN, [join(dirname(UTILITY_TS), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: proj,
    encoding: "utf-8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    input: JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: "01995000-7a11-7000-8000-000000000121", cwd: proj,
      prompt: `/aidlc ${flags.join(" ")}`,
    }),
  });
  expect(typed.status, typed.stderr).toBe(0);
}

// next takes no level word outside the allowed ones, and names them instead of
// a command: a reading step for the agent (t-three-ways-to-read-a-line), which
// carries no workflow work either way, so the stop is still allowed below.
// `refused` names the flag and value next does not take when the line carries
// another flag beside them (the agent's own `--resume`).
function refusedModifierDispatch(
  proj: string,
  flags: string[],
  refused: readonly [string, string] = [flags[0], flags[1]],
): string {
  const statePath = seededStateFile(proj);
  writeFileSync(statePath, `- **State Version**: 8\n${readFileSync(statePath, "utf-8")}`);
  const result = spawnSync(BUN, [
    join(dirname(UTILITY_TS), "aidlc-orchestrate.ts"),
    "next", ...flags, "--project-dir", proj,
  ], { encoding: "utf-8", env: process.env });
  const directive = JSON.parse(result.stdout);
  expect(directive.kind, result.stdout).toBe("print");
  expect(directive.message).toContain(`takes \`${refused[0]}\` with`);
  expect(directive.message).toContain(JSON.stringify(refused[1]));
  return result.stdout;
}

function retiredOnlyDispatch(proj: string): string {
  const result = spawnSync(BUN, [
    ORCHESTRATE_TS,
    "next",
    "--init",
    "--force",
    "--project-dir",
    proj,
  ], {
    cwd: proj,
    encoding: "utf-8",
    env: { ...process.env, AIDLC_HARNESS_DIR: ".claude" },
  });
  expect(result.status, result.stderr).toBe(0);
  const directive = JSON.parse(result.stdout) as { kind?: string; message?: string };
  expect(directive.kind, result.stdout).toBe("error");
  expect(directive.message, result.stdout).toContain("are retired");
  expect(directive.message, result.stdout).toContain("No workflow stage was run");
  return result.stdout.trim();
}

/**
 * Seed the two turn-shape markers the transcript-free tier-3 carve-out reads:
 * `<record>/.aidlc-engine/human-turn` (written by the UserPromptSubmit mint) and
 * `<record>/.aidlc-engine/engine-touch` (written by an advancing aidlc-orchestrate).
 * Only their RELATIVE mtimes matter, so this writes explicit, well-separated
 * timestamps rather than sleeping:
 *
 *   humanNewer: true   -> human 60s AFTER the engine  => conversational turn
 *   humanNewer: false  -> engine 60s AFTER the human   => engine was engaged
 *
 * `omitHuman` / `omitEngine` model the fail-closed inputs (a pre-upgrade
 * workspace, or a record dir wiped mid-flight). utimesSync takes SECONDS.
 */
function seedTurnMarkers(
  proj: string,
  opts: { humanNewer: boolean; omitHuman?: boolean; omitEngine?: boolean },
): void {
  const rec = seededRecordDir(proj);
  mkdirSync(rec, { recursive: true });
  const base = Math.floor(Date.now() / 1000) - 600; // safely in the past
  const humanAt = opts.humanNewer ? base + 60 : base;
  const engineAt = opts.humanNewer ? base : base + 60;
  const humanPath = join(rec, ".aidlc-engine/human-turn");
  const enginePath = join(rec, ".aidlc-engine/engine-touch");
  if (opts.omitHuman !== true) {
    mkdirSync(dirname(humanPath), { recursive: true });
    writeFileSync(humanPath, "seeded\n", "utf-8");
    utimesSync(humanPath, humanAt, humanAt);
  }
  if (opts.omitEngine !== true) {
    mkdirSync(dirname(enginePath), { recursive: true });
    writeFileSync(enginePath, "seeded\n", "utf-8");
    utimesSync(enginePath, engineAt, engineAt);
  }
}

interface HookResult {
  rc: number;
  out: string; // stdout only (the .sh discarded stderr with 2>/dev/null)
  diagnostic: string;
}

/**
 * Run the real hook. Mirrors run_hook (.sh): pipe `payload` on stdin with
 * CLAUDE_PROJECT_DIR / MOCK_KIND / MOCK_UNIT /
 * CLAUDE_CODE_STOP_HOOK_BLOCK_CAP set, capture stdout, return exit code. `cap`
 * empty-string => env var unset (default cap). `rewriteMarker` makes the mock
 * publish its directive into an existing marker, witnessing whether the hook
 * probed before evaluating a resume wait. The run is one nobody attends
 * (AIDLC_UNATTENDED=1) unless `extraEnv` names it: an attended, gated run ends
 * its turn whenever the carve-outs find no wait ("(s4)" below), so the block
 * and every carve-out are read where the work carries on by itself.
 */
function runHook(
  proj: string,
  payload: string,
  kind = "run-stage",
  cap = "",
  unit = "",
  stage = "requirements-analysis",
  copilotSession = "",
  rewriteMarker = false,
  extraEnv: Record<string, string> = {},
): HookResult {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_HARNESS_DIR: ".claude",
    MOCK_KIND: kind,
    MOCK_UNIT: unit,
    MOCK_STAGE: stage,
    MOCK_MARKER_PATH: join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"),
    AIDLC_UNATTENDED: "1",
    ...extraEnv,
  };
  if (rewriteMarker) env.MOCK_REWRITE_MARKER = "1";
  else delete env.MOCK_REWRITE_MARKER;
  // The .sh always exported CLAUDE_CODE_STOP_HOOK_BLOCK_CAP (possibly empty).
  // An empty value is falsy in blockCap() (`if (!raw)`), so it behaves
  // exactly like unset — the default cap of 8. Pass it through for parity.
  env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = cap;
  if (copilotSession) env.AIDLC_COPILOT_SESSION_ID = copilotSession;
  else delete env.AIDLC_COPILOT_SESSION_ID;
  // The hook reads stdin + env only; it ignores argv (mirrors the .sh's bare
  // `bun "$HOOK_TS"`).
  const started = performance.now();
  const res = spawnSync(BUN, [HOOK_TS], {
    input: payload,
    encoding: "utf-8",
    cwd: proj,
    env,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return {
    rc: res.status ?? -1,
    out: (res.stdout ?? "").trim(),
    diagnostic: JSON.stringify({
      elapsedMs: Math.round(performance.now() - started),
      status: res.status,
      signal: res.signal,
      error: res.error?.message,
      stderr: res.stderr,
    }),
  };
}

function runCopilotStop(
  proj: string,
  cap = "2",
  extraEnv: Record<string, string> = {},
): HookResult {
  return runHook(
    proj,
    JSON.stringify({ session_id: COPILOT_SESSION, stop_hook_active: false }),
    "run-stage",
    cap,
    "",
    "requirements-analysis",
    COPILOT_SESSION,
    false,
    extraEnv,
  );
}

function runStatusSync(proj: string, stage: string): number {
  const res = spawnSync(
    BUN,
    [UTILITY_TS, "set-status", "--stage", stage, "--project-dir", proj],
    {
      encoding: "utf-8",
      env: {
        ...process.env,
        AIDLC_STATUSLINE_OWNER: `statusline:${process.pid}`,
      },
    },
  );
  return res.status ?? -1;
}

/**
 * The hook's progress signature for a project — Current Stage + full state
 * digest + directive position — so a test can seed the counter at the matching
 * key. Mirrors aidlc-continue-workflow.ts progressSignature.
 */
function progressSig(
  proj: string,
  directive: {
    kind?: string;
    stage?: string;
    unit?: string;
    part?: number;
    parts?: number;
    continueToken?: string;
    rulesContent?: Array<{ path: string; text: string }>;
    units?: string[];
    worker?: string;
    repo?: string;
    wave?: unknown;
  } = {},
): string {
  const s = readFileSync(seededStateFile(proj), "utf-8");
  const m = s.match(/Current Stage\*{0,2}:?\s*`?([^\n`]*)`?/);
  const stage = (m?.[1] ?? "").trim();
  // Same projection the hook uses, via the shipped helper, so this replica cannot
  // drift from it.
  const stateSha256 = stateDigest(s);
  const directiveFingerprint = createHash("sha256")
    .update(JSON.stringify({
      kind: directive.kind ?? "run-stage",
      stage: directive.stage ?? "requirements-analysis",
      unit: directive.unit ?? "",
      part: directive.part ?? null,
      parts: directive.parts ?? null,
      continue_token_sha256: directive.continueToken
        ? createHash("sha256").update(directive.continueToken).digest("hex")
        : "",
      rules_content_sha256: directive.rulesContent
        ? createHash("sha256").update(JSON.stringify(directive.rulesContent)).digest("hex")
        : "",
      units: directive.units ?? [],
      worker: directive.worker ?? "",
      repo: directive.repo ?? "",
      wave_sha256: directive.wave === undefined
        ? ""
        : createHash("sha256").update(JSON.stringify(directive.wave)).digest("hex"),
    }))
    .digest("hex");
  return `${stage}::${stateSha256}::${directiveFingerprint}`;
}

/** Read the persisted no-progress counter (or null if missing/corrupt). */
function guardCount(proj: string): number | null {
  try {
    return JSON.parse(readFileSync(guardFilePath(proj), "utf-8")).count as number;
  } catch {
    return null;
  }
}

describe("t121 aidlc-continue-workflow hook — forwarding-loop enforcement (migrated from t121-stop-hook-enforce.sh, plan 13 + 3 human-wait carve-out cases)", () => {
  // =========================================================================
  // (a) Pending directive -> BLOCK + re-fed via reason. The block event MUST
  //     actually fire (§6-E non-golden).
  // =========================================================================
  test("(a) exits 0 on a pending directive (block is via stdout, not exit code)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) pending run-stage directive emits {\"decision\":\"block\"} on stdout", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    // STRONGER than the .sh's substring grep: parse the JSON and assert the
    // exact decision field shape blockStop() writes (aidlc-continue-workflow.ts).
    const parsed = JSON.parse(r.out) as { decision?: string; reason?: string };
    expect(parsed.decision).toBe("block");
    expect(typeof parsed.reason).toBe("string");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) reason is one plain line naming the stage the work carries on with", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    const reason = (JSON.parse(r.out) as { reason: string }).reason;
    // The host shows the reason to the person (Claude Code prints it under its
    // own hook label, as feedback from 2.1.163), so it is one line in plain words: the stage by its name,
    // no command, slug, receipt or note addressed to the agent. The agent's
    // steps for it live in the orchestrator skill and the session-start context.
    expect(reason).toBe("AI-DLC is carrying on with Requirements Analysis.");
    expect(reason).not.toMatch(/`|requirements-analysis|hook|forwarding|directive|receipt|run-stage|loop|the person/i);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The reason is the same plain line on every tool, with no step for the
  // agent after it: it comes only where the work carries on by itself, so no
  // tool has a person waiting to be told it.
  test("(a) the reason is the same plain line on every tool", () => {
    const line = "AI-DLC is carrying on with Requirements Analysis.";
    for (const tool of ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"]) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, {
        AIDLC_HARNESS_NAME: tool,
      });
      expect((JSON.parse(r.out) as { reason: string }).reason, tool).toBe(line);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) reason is a sanctioned continuation (names AI-DLC carrying on, no override verbs)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    const reason = (JSON.parse(r.out) as { reason: string }).reason;
    // Security property (aidlc-continue-workflow.ts header): the line only
    // continues sanctioned work, NEVER an override-shaped instruction.
    expect(reason).toStartWith("AI-DLC is carrying on");
    expect(/ignore|override|disregard|bypass/i.test(reason)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The block reason never re-feeds the rules payload: hook messages are capped
  // near 10 KB on every harness (Claude 10,000 characters). It does not name the
  // part's receipt either, since the person reads it: the agent continues with
  // the receipt it already holds, and a fresh `next` restarts delivery at part
  // one, which is always complete.
  test("(a) load-steering reason is the same plain line, with no receipt and no payload", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "load-steering");
    const parsed = JSON.parse(r.out) as {
      decision?: string;
      reason?: string;
    };
    expect(parsed.decision).toBe("block");
    const reasonText = parsed.reason ?? "";
    expect(reasonText).toBe("AI-DLC is carrying on with Requirements Analysis.");
    expect(reasonText).not.toContain("steering-token-495");

    // The payload never rides along: neither the rule text nor its path.
    expect(reasonText).not.toContain("ALWAYS preserve this exact stop-recovered policy.");
    expect(reasonText).not.toContain('"path":"aidlc/spaces/default/memory/org.md"');
    expect(reasonText).not.toContain("rules_content");

    // Comfortably under the smallest documented hook-output cap.
    expect(reasonText.length).toBeLessThan(2000);
    expect(reasonText).not.toContain("as you go");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Claude Code draws a blocking Stop under "Stop hook error" and a Stop
  // `additionalContext` under "Stop hook feedback"; both keep the turn going,
  // under `stop_hook_active` and its own cap (its changelog, 2.1.163). Carrying
  // on is no error, so on Claude Code 2.1.163 or later the hook sends the line
  // as feedback, reading the version Claude Code stamps on every transcript
  // entry. A problem keeps the block, which that label fits; so does every other
  // tool, whose adapter reads the block; so does a Claude Code whose version is
  // older or cannot be read (an older one would end the turn on feedback).
  const CARRY_ON_LINE = "AI-DLC is carrying on with Requirements Analysis.";
  const FEEDBACK = { hookSpecificOutput: { hookEventName: "Stop", additionalContext: CARRY_ON_LINE } };
  /** A Claude transcript whose turn engaged the engine, every entry stamped with `version` (none when null). */
  function claudeTranscriptAt(proj: string, version: string | null): string {
    const stamp = version === null ? {} : { version };
    const path = join(proj, "transcript.jsonl");
    writeFileSync(path, `${[
      JSON.stringify({ ...stamp, type: "user", message: { role: "user", content: "Carry on with the stage." } }),
      JSON.stringify({
        ...stamp,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "bun .claude/tools/aidlc-orchestrate.ts next" } }],
        },
      }),
    ].join("\n")}\n`, "utf-8");
    return path;
  }
  function stopOn(
    tool: string,
    proj: string,
    transcript: string | null,
    kind = "run-stage",
    extraEnv: Record<string, string> = {},
  ): Record<string, unknown> {
    const payload = JSON.stringify({ stop_hook_active: false, ...(transcript ? { transcript_path: transcript } : {}) });
    const r = runHook(proj, payload, kind, "", "", "requirements-analysis", "", false, { AIDLC_HARNESS_NAME: tool, ...extraEnv });
    expect(r.rc, tool).toBe(0);
    return JSON.parse(r.out) as Record<string, unknown>;
  }

  /** One stop in a fresh project (a second stop in the same one counts toward the no-progress cap). */
  function freshStop(tool: string, transcript: (proj: string) => string | null, kind = "run-stage", extraEnv: Record<string, string> = {}): Record<string, unknown> {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    return stopOn(tool, proj, transcript(proj), kind, extraEnv);
  }

  test("(a) on Claude Code 2.1.163 or later the carry-on is Stop feedback, not a block", () => {
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, "2.1.296"))).toEqual(FEEDBACK);
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, "2.1.163"))).toEqual(FEEDBACK);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) a problem still ends the turn as a block on Claude Code, where the error label is true", () => {
    const message = "State file has no Scope field.";
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, "2.1.296"), "error", { MOCK_MESSAGE: message })).toEqual({
      decision: "block",
      reason: `The last AI-DLC step stopped on a problem: ${message}`,
    });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) every other tool keeps the block its adapter reads, with the same transcript", () => {
    for (const tool of ["codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"]) {
      const parsed = freshStop(tool, (proj) => claudeTranscriptAt(proj, "2.1.296"));
      expect(parsed.decision, tool).toBe("block");
      expect((parsed.reason as string).split("\n")[0], tool).toBe(CARRY_ON_LINE);
      expect(parsed.hookSpecificOutput, tool).toBeUndefined();
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a) Claude Code below 2.1.163, with no version stamped, or with no transcript keeps the block", () => {
    const block = { decision: "block", reason: CARRY_ON_LINE };
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, "2.1.162"))).toEqual(block);
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, "2.0.999"))).toEqual(block);
    expect(freshStop("claude", (proj) => claudeTranscriptAt(proj, null))).toEqual(block);
    expect(freshStop("claude", (proj) => join(proj, "no-such-transcript.jsonl"))).toEqual(block);
    expect(freshStop("claude", () => null)).toEqual(block);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(a2) first error directive blocks once with the exact diagnostic and no forwarding-loop instruction", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const message =
      'Requirements validation failed: expected "owner" in intent metadata.';
    const first = runHook(
      proj,
      '{"session_id":"error-once","stop_hook_active":false}',
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: message },
    );
    const parsed = JSON.parse(first.out) as {
      decision?: string;
      reason?: string;
    };
    expect(first.rc).toBe(0);
    expect(parsed.decision).toBe("block");
    // The engine's own sentence, worded for the person, behind one short lead.
    expect(parsed.reason).toBe(`The last AI-DLC step stopped on a problem: ${message}`);
    expect(parsed.reason).not.toMatch(/\breport\b/i);
    expect(parsed.reason).not.toMatch(/repeat until/i);
    expect(parsed.reason).not.toContain("repeat-until-done");
    expect(/ignore|override|disregard|bypass/i.test(parsed.reason ?? "")).toBe(
      false,
    );
  }, 30000);

  test("(a2) identical error fingerprint allows the second stop; changed message blocks once again", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const payload =
      '{"session_id":"error-dedupe","stop_hook_active":false}';
    const first = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "first diagnostic" },
    );
    const duplicate = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "first diagnostic" },
    );
    const changed = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "second diagnostic" },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe(
      "block",
    );
    expect(duplicate.out).toBe("");
    expect((JSON.parse(changed.out) as { decision?: string }).decision).toBe(
      "block",
    );
    expect(
      (JSON.parse(changed.out) as { reason?: string }).reason,
    ).toContain("second diagnostic");
    expect(runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "second diagnostic" },
    ).out).toBe("");
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8") +
        "- **State Change**: new fingerprint\n",
      "utf-8",
    );
    expect(
      (JSON.parse(runHook(
        proj,
        payload,
        "error",
        "",
        "",
        "requirements-analysis",
        "",
        false,
        { MOCK_MESSAGE: "second diagnostic" },
      ).out) as { decision?: string }).decision,
    ).toBe("block");
  }, 30000);

  test("(a2) a cache-only state update does not deliver the same diagnostic again", () => {
    const proj = makeProject();
    seedActive(proj);
    const payload = '{"session_id":"error-cache-only"}';
    const stop = () => runHook(
      proj, payload, "error", "", "", "requirements-analysis", "", false,
      { MOCK_MESSAGE: "cache-only diagnostic" },
    ).out;
    expect((JSON.parse(stop()) as { decision?: string }).decision).toBe("block");
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8") +
        "- **Last Updated**: 2099-01-01T00:00:00Z\n",
      "utf-8",
    );
    expect(stop(), "Last Updated is a cache field, not a new state").toBe("");
  }, 30000);

  test("(a2) A -> B -> A delivers and audits each diagnostic only once", () => {
    const proj = makeProject();
    seedActive(proj);
    const outputs = ["diagnostic A", "diagnostic B", "diagnostic A"].map((message) =>
      runHook(proj, '{"session_id":"error-aba"}', "error", "", "", "requirements-analysis", "", false, { MOCK_MESSAGE: message }).out
    );
    expect(JSON.parse(outputs[0]).decision).toBe("block");
    expect(JSON.parse(outputs[1]).decision).toBe("block");
    expect(outputs[2], "A -> B -> A must not deliver A twice").toBe("");
    const audit = readFileSync(pinnedShardPath(proj), "utf-8");
    expect(audit.match(/^\*\*Error\*\*: diagnostic A$/gm)).toHaveLength(1);
    expect(audit.match(/^\*\*Error\*\*: diagnostic B$/gm)).toHaveLength(1);
  }, 30000);

  test("(a2) interleaved sessions each receive the same diagnostic exactly once", () => {
    const proj = makeProject();
    seedActive(proj);
    const outputs = ["session-a", "session-b", "session-a", "session-b"].map((session) =>
      runHook(proj, JSON.stringify({ session_id: session }), "error", "", "", "requirements-analysis", "", false, { MOCK_MESSAGE: "shared diagnostic" }).out
    );
    expect(JSON.parse(outputs[0]).decision).toBe("block");
    expect(JSON.parse(outputs[1]).decision).toBe("block");
    expect(outputs.slice(2)).toEqual(["", ""]);
    expect(readFileSync(pinnedShardPath(proj), "utf-8").match(/^\*\*Event\*\*: ERROR_LOGGED$/gm)).toHaveLength(2);
  }, 30000);

  test("(a2) the 32-fingerprint FIFO bound permits redelivery only after eviction", () => {
    const proj = makeProject();
    seedActive(proj);
    const deliver = (message: string) => runHook(
      proj, '{"session_id":"error-bound"}', "error", "", "", "requirements-analysis", "", false, { MOCK_MESSAGE: message },
    ).out;
    for (let index = 0; index < 32; index++) {
      expect(JSON.parse(deliver(`diagnostic ${index}`)).decision).toBe("block");
    }
    expect(deliver("diagnostic 0")).toBe("");
    expect(JSON.parse(deliver("diagnostic 32")).decision).toBe("block");
    expect(deliver("diagnostic 1")).toBe("");
    expect(JSON.parse(deliver("diagnostic 0")).decision).toBe("block");
    const audit = readFileSync(pinnedShardPath(proj), "utf-8");
    expect(audit.match(/^\*\*Event\*\*: ERROR_LOGGED$/gm)).toHaveLength(34);
    expect(audit.match(/^\*\*Error\*\*: diagnostic 0$/gm)).toHaveLength(2);
    expect(audit.match(/^\*\*Error\*\*: diagnostic 1$/gm)).toHaveLength(1);
    // About 36 hook runs in sequence; a loaded Windows host needed more than 30 s.
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each([
    ["ASCII boundary", "x".repeat(2_000), "x".repeat(2_000)],
    ["501-emoji boundary", "\u{1f600}".repeat(501), "\u{1f600}".repeat(500)],
    ["partial code point", `${"x".repeat(1_999)}\u{1f600}`, "x".repeat(1_999)],
  ])("(a2) %s preserves the diagnostic within 2,000 UTF-8 bytes", (_label, message, expected) => {
    const proj = makeProject();
    seedActive(proj);
    const result = runHook(proj, '{"session_id":"error-utf8"}', "error", "", "", "requirements-analysis", "", false, { MOCK_MESSAGE: message });
    const lead = "The last AI-DLC step stopped on a problem: ";
    const reason = String(JSON.parse(result.out).reason);
    expect(reason.startsWith(lead)).toBe(true);
    const diagnostic = reason.slice(lead.length);
    expect(diagnostic).toBe(expected);
    expect(readFileSync(pinnedShardPath(proj), "utf-8")).toContain(`**Error**: ${expected}\n`);
  });

  test("(a2) ERROR_LOGGED is appended exactly once per error fingerprint with stop-hook fields", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const message = "The graph contains an unresolved stage reference.";
    const payload =
      '{"session_id":"error-audit","stop_hook_active":false}';
    const first = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: message },
    );
    const duplicate = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: message },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe(
      "block",
    );
    expect(duplicate.out).toBe("");
    const audit = readFileSync(pinnedShardPath(proj), "utf-8");
    expect(audit.match(/^\*\*Event\*\*: ERROR_LOGGED$/gm)).toHaveLength(1);
    expect(audit).toContain("**Tool**: aidlc-orchestrate");
    expect(audit).toContain("**Command**: next (stop-hook probe)");
    expect(audit).toContain(`**Error**: ${message}`);
    expect(audit).toContain("**Source**: error-directive");
    expect(audit).toContain("**Exit Code**: 0");
    expect(audit).toContain("**Observed By**: aidlc-continue-workflow");
    expect(audit).toMatch(
      /\*\*Error Fingerprint\*\*: [0-9a-f]{64}/,
    );
  }, 30000);

  test("(a2) audit-write failure does not change first-block/duplicate-allow decisions", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    rmSync(seededAuditDir(proj), { recursive: true, force: true });
    writeFileSync(seededAuditDir(proj), "audit path is not a directory\n");
    const payload =
      '{"session_id":"error-audit-failure","stop_hook_active":false}';
    const first = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "audit-independent diagnostic" },
    );
    const duplicate = runHook(
      proj,
      payload,
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "audit-independent diagnostic" },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe(
      "block",
    );
    expect(duplicate.out).toBe("");
  }, 30000);

  test("(a2) error-fingerprint persistence failure is fail-open", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A file where the stop-hook state directory belongs makes the delivered-
    // fingerprint set unwritable.
    const engine = join(seededRecordDir(proj), ".aidlc-engine");
    mkdirSync(engine, { recursive: true });
    writeFileSync(join(engine, "stop-hook"), "not a directory\n");
    const stopped = runHook(
      proj,
      '{"session_id":"error-persistence-failure","stop_hook_active":false}',
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "persistence-independent diagnostic" },
    );
    expect(stopped.rc).toBe(0);
    expect(stopped.out).toBe("");
  }, 30000);

  test("(a3) unknown engine directive kind fails open", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const stopped = runHook(
      proj,
      '{"stop_hook_active":false}',
      "mystery",
    );
    expect(stopped.rc).toBe(0);
    expect(stopped.out).toBe("");
  }, 30000);

  // =========================================================================
  // (b) `done` directive -> stop ALLOWED (no block, exit 0).
  // =========================================================================
  test("(b) done directive exits 0", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "done");
    expect(r.rc).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b) done directive emits nothing (stop allowed, no block)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "done");
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b) team fan-out notice is terminal and allows the stop", () => {
    const proj = makeProject();
    seedActive(proj);
    const r = runHook(proj, '{"stop_hook_active":false}', "notice");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (b2) `parked` directive -> stop ALLOWED (no block), like `done` (#367).
  // The intentional multi-session exit: the hook must let the turn end rather
  // than re-feed the forwarding-loop nudge, so the agent never rubber-stamps.
  // =========================================================================
  test("(b2) parked directive exits 0 and emits nothing (stop allowed)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "parked");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b2) parked resets the no-progress guard (like done)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // Pre-seed a no-progress streak; a parked allow must clear it.
    mkdirSync(join(seededRecordDir(proj), ".aidlc-engine/stop-hook"), { recursive: true });
    writeFileSync(
      guardFilePath(proj),
      JSON.stringify({ signature: "requirements-analysis::1", count: 5 }),
      "utf-8",
    );
    runHook(proj, '{"stop_hook_active":false}', "parked");
    expect(guardCount(proj)).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // (b2)(3) AUTONOMY GUARD - salvaged from #365. A `parked` directive under
  // autonomous Construction must NOT release the stop: an unattended swarm/Bolt
  // run has no human to resume it, so the parked allow is suppressed and the
  // turn falls through to the cap-bounded block (the loop stays alive). Mirror
  // of the (f) pending-question autonomy guard.
  test("(b2) parked under Construction Autonomy Mode=autonomous still BLOCKS", () => {
    const proj = makeProject();
    // Seed an active workflow flagged autonomous (reuse the autonomy seed).
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    const r = runHook(proj, '{"stop_hook_active":false}', "parked");
    expect(r.rc).toBe(0);
    // The parked allow is declined; the hook blocks instead.
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A park the person asked for ("Approve, but let's stop for today") is theirs
  // to resume, so it ends an autonomous turn like any park (#1411). Only the
  // attended park writes `Parked By: person`; the CLI refuses every other one.
  test("(b2) a park the person asked for ends the turn under autonomous Construction", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    writeFileSync(
      seededStateFile(proj),
      `${readFileSync(seededStateFile(proj), "utf-8")}\n## Runtime State\n- **Parked By**: person\n`,
      "utf-8",
    );
    const r = runHook(proj, '{"stop_hook_active":false}', "parked");
    expect(r.rc).toBe(0);
    expect(r.out.trim()).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (b3) Shared resume wait — sessionless `next --resume` markers must release
  // before the hook probes a fresh `next`, which would overwrite kind=ask.
  // =========================================================================
  test("(b3) sessionless resume-waiting marker allows the stop before the shared next probe", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const markerPath = seedSessionlessResumeMarker(proj);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "",
      "requirements-analysis",
      "",
      true,
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
    const marker = JSON.parse(readFileSync(markerPath, "utf-8")) as {
      kind?: string;
      resume?: { status?: string };
    };
    expect(marker.kind).toBe("ask");
    expect(marker.resume?.status).toBe("waiting");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b3) resume-waiting marker with kind=run-stage does not release the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedSessionlessResumeMarker(proj, "run-stage");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b3) a non-sessionless resume marker does not release the shared stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedSessionlessResumeMarker(proj);
    rewriteCopilotMarker(proj, (marker) => {
      marker.owner_session = "another-host-session";
    });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b3) state mutation invalidates the sessionless resume-waiting marker", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedSessionlessResumeMarker(proj);
    writeFileSync(
      seededStateFile(proj),
      "- **Workflow**: feature\n- **Scope**: feature\n- **Current Stage**: requirements-analysis\n- **Mutation**: after-resume-ask\n",
      "utf-8",
    );
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(b3) autonomous Construction ignores a sessionless resume wait and keeps enforcing", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "autonomous",
    });
    seedSessionlessResumeMarker(proj, "ask", "code-generation");
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const response of [undefined, "awaiting-feedback"] as const) {
    test(`(b4) recovery waiting for ${response ?? "a selection"} survives the shared next probe`, () => {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const markerPath = seedSessionlessRecoveryMarker(proj, response);
      const before = readFileSync(markerPath, "utf-8");
      for (const active of [false, true]) {
        const r = runHook(
          proj, JSON.stringify({ stop_hook_active: active }), "run-stage", "8",
          "", "requirements-analysis", "", true,
        );
        expect(r.rc).toBe(0);
        expect(r.out).toBe("");
        expect(readFileSync(markerPath, "utf-8")).toBe(before);
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("(b4) answered recovery keeps enforcing continuation", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedSessionlessRecoveryMarker(proj, "ready");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const [field, value] of [
    ["state_sha256", "0".repeat(64)],
    ["owner_session", "another-host-session"],
    ["needs_rehydrate", true],
    ["delivery", "superseded"],
  ] as const) {
    test(`(b4) recovery with ${field}=${value} cannot release the stop`, () => {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      seedSessionlessRecoveryMarker(proj, "awaiting-feedback");
      rewriteCopilotMarker(proj, (marker) => { marker[field] = value; });
      const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
      expect(r.rc).toBe(0);
      expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("(b4) autonomous Construction still waits for required recovery feedback", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation", phase: "construction", autonomy: "autonomous",
    });
    const markerPath = seedSessionlessRecoveryMarker(proj, "awaiting-feedback", "code-generation");
    const before = readFileSync(markerPath, "utf-8");
    const r = runHook(
      proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation", "", true,
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
    expect(readFileSync(markerPath, "utf-8")).toBe(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (c) RECURSION GUARD — asserted hardest. The session must ALWAYS release.
  // =========================================================================
  // (c1) Seed the no-progress counter AT the default ceiling (8) with a
  // matching signature, then invoke with stop_hook_active:true. The hook MUST
  // release — a stuck loop can never trap a turn.
  test("(c1) recursion guard at ceiling exits 0", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    mkdirSync(join(seededRecordDir(proj), ".aidlc-engine/stop-hook"), {
      recursive: true,
    });
    const sig = progressSig(proj);
    writeFileSync(
      guardFilePath(proj),
      JSON.stringify({ signature: sig, count: 8 }),
      "utf-8",
    );
    const r = runHook(proj, '{"stop_hook_active":true}', "run-stage"); // default cap 8
    expect(r.rc).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c1) counter at default cap (8) + stop_hook_active:true releases (no block) — session NOT trapped", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    mkdirSync(join(seededRecordDir(proj), ".aidlc-engine/stop-hook"), {
      recursive: true,
    });
    const sig = progressSig(proj);
    writeFileSync(
      guardFilePath(proj),
      JSON.stringify({ signature: sig, count: 8 }),
      "utf-8",
    );
    const r = runHook(proj, '{"stop_hook_active":true}', "run-stage");
    // sameSignature => nextCount = 8 + 1 = 9 >= cap 8 => RELEASE (decideBlock).
    // No block on stdout.
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // (c2) Drive consecutive no-progress blocks to a low ceiling and prove the
  // hook flips from BLOCK to ALLOW exactly at the cap, and STAYS released.
  test("(c2) no-progress streak (cap 3): block,block,RELEASE,RELEASE — flips at the cap and stays released", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // cap=3, stop_hook_active false so the streak is driven purely by the
    // unchanged signature (no report ran between invocations).
    const b1 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    const b2 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    const b3 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    const b4 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    // counts go 1 (block), 2 (block), 3 (>=cap -> RELEASE), 4 (RELEASE).
    expect(b1.out).toContain("block");
    expect(b2.out).toContain("block");
    expect(b3.out).toBe("");
    expect(b4.out).toBe("");
    // STRONGER: the first two are real, parseable block decisions.
    expect((JSON.parse(b1.out) as { decision: string }).decision).toBe("block");
    expect((JSON.parse(b2.out) as { decision: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) audit-only append does not reset the no-progress streak", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const b1 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    const b2 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    seedAuditShard(proj, "audit row 1\naudit-only row 2\n");
    const b3 = runHook(proj, '{"stop_hook_active":false}', "run-stage", "3");
    expect((JSON.parse(b1.out) as { decision?: string }).decision).toBe("block");
    expect((JSON.parse(b2.out) as { decision?: string }).decision).toBe("block");
    expect(b3.out).toBe("");
    expect(guardCount(proj)).toBe(3);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) advancing load-steering part/token resets the no-progress streak", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const first = runHook(
      proj,
      '{"stop_hook_active":false}',
      "load-steering",
      "2",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_PART: "1", MOCK_PARTS: "2", MOCK_CONTINUE_TOKEN: "token-one" },
    );
    const second = runHook(
      proj,
      '{"stop_hook_active":false}',
      "load-steering",
      "2",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_PART: "2", MOCK_PARTS: "2", MOCK_CONTINUE_TOKEN: "token-two" },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe("block");
    expect((JSON.parse(second.out) as { decision?: string }).decision).toBe("block");
    expect(guardCount(proj)).toBe(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) advancing invoke-swarm units resets the no-progress streak", () => {
    const proj = makeProject();
    seedActive(proj, "code-generation");
    const first = runHook(
      proj,
      '{"stop_hook_active":false}',
      "invoke-swarm",
      "2",
      "",
      "code-generation",
      "",
      false,
      { MOCK_UNITS: "auth,billing" },
    );
    const second = runHook(
      proj,
      '{"stop_hook_active":false}',
      "invoke-swarm",
      "2",
      "",
      "code-generation",
      "",
      false,
      { MOCK_UNITS: "notifications" },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe("block");
    expect((JSON.parse(second.out) as { decision?: string }).decision).toBe("block");
    expect(guardCount(proj)).toBe(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) advancing run-stage wave resets the no-progress streak", () => {
    const proj = makeProject();
    seedActive(proj, "functional-design");
    const first = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "2",
      "",
      "functional-design",
      "",
      false,
      { MOCK_WAVE: JSON.stringify({ batch_index: 0, entries: [{ unit: "auth" }] }) },
    );
    const second = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "2",
      "",
      "functional-design",
      "",
      false,
      { MOCK_WAVE: JSON.stringify({ batch_index: 1, entries: [{ unit: "billing" }] }) },
    );
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe("block");
    expect((JSON.parse(second.out) as { decision?: string }).decision).toBe("block");
    expect(guardCount(proj)).toBe(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) Last Updated-only state traffic does not reset the streak", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const first = runHook(proj, '{"stop_hook_active":false}', "run-stage", "2");
    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      `${readFileSync(statePath, "utf-8")}- **Last Updated**: 2026-08-21T12:00:00Z\n`,
      "utf-8",
    );
    const second = runHook(proj, '{"stop_hook_active":false}', "run-stage", "2");
    expect((JSON.parse(first.out) as { decision?: string }).decision).toBe("block");
    expect(second.out).toBe("");
    expect(guardCount(proj)).toBe(2);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // (c3) PROGRESS resets the streak — a healthy loop is never throttled even
  // when stop_hook_active stays true. Block twice at stage-a, then pivot the
  // state (a report's effect): the counter resets to 1.
  test("(c3) progress (stage pivot) resets the no-progress streak to 1 — healthy loop never throttled", () => {
    const proj = makeProject();
    seedActive(proj, "stage-a");
    runHook(proj, '{"stop_hook_active":true}', "run-stage", "8");
    runHook(proj, '{"stop_hook_active":true}', "run-stage", "8");
    const countBefore = guardCount(proj);
    // Simulate a report landing: Current Stage pivots. Audit growth is included
    // too, but the state digest is the progress-bearing signal.
    writeFileSync(
      seededStateFile(proj),
      "- **Workflow**: feature\n- **Scope**: feature\n- **Current Stage**: stage-b\n",
      "utf-8",
    );
    seedAuditShard(proj, "audit row 1\naudit row 2\n");
    runHook(proj, '{"stop_hook_active":true}', "run-stage", "8");
    const countAfter = guardCount(proj);
    // .sh: count_after == 1 && count_before != 1. After two no-progress blocks
    // at stage-a the streak climbed past 1; the pivot resets it to 1.
    expect(countAfter).toBe(1);
    expect(countBefore).not.toBe(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (d) No-op outside AIDLC — no state file -> exit 0, no block.
  // =========================================================================
  test("(d) no aidlc-state.md exits 0", () => {
    const proj = makeProject(); // NO seedActive => no aidlc-state.md
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(d) no active workflow emits nothing (non-AIDLC session is never blocked)", () => {
    const proj = makeProject();
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (e) HUMAN-WAIT CARVE-OUT — when the current stage is positively in a
  // human-wait checkbox state ([?] awaiting-approval / [R] revising) the
  // conductor is correctly parked on the human, so the hook ALLOWS the stop
  // even though the engine still returns a pending run-stage. Tier 1 only:
  // [-] in-progress and stateless cases are NOT carved out (positive-only),
  // so a genuine mid-stage quit is still nudged by the cap-bounded block.
  // =========================================================================
  test("(e) current stage awaiting-approval [?] allows the stop (human-wait carve-out)", () => {
    const proj = makeProject();
    // Engine still says run-stage (pending) — the carve-out is what releases,
    // not the engine. The [?] row for the current slug is the positive signal.
    seedActiveWithCheckbox(proj, "?", "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed: empty stdout, no decision:block
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) current stage revising [R] allows the stop (human-wait carve-out)", () => {
    const proj = makeProject();
    seedActiveWithCheckbox(proj, "R", "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) carve-out is positive-only — [-] in-progress still BLOCKS (cap is the only release)", () => {
    const proj = makeProject();
    // [-] in-progress is ALSO the normal 'stage work still owed' state — a
    // blanket carve-out here would gut the hook. It must still block (today's
    // behaviour); only the no-progress cap releases it. This pins that tier-1
    // did NOT widen into in-progress.
    seedActiveWithCheckbox(proj, "-", "requirements-analysis");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    const parsed = JSON.parse(r.out) as { decision?: string };
    expect(parsed.decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The audit rows a gate leaves, in the order the tools append them.
  function gateRows(rows: Array<[event: string, fields?: Record<string, string>]>): string {
    return rows.map(([event, fields]) =>
      `## ${event}\n**Timestamp**: 2026-10-13T22:02:49Z\n**Event**: ${event}\n` +
      Object.entries(fields ?? {}).map(([key, value]) => `**${key}**: ${value}\n`).join("") +
      "\n---\n"
    ).join("");
  }
  const SHOWN = (stage: string, unit?: string): [string, Record<string, string>] =>
    ["STAGE_AWAITING_APPROVAL", { Stage: stage, ...(unit ? { Unit: unit } : {}) }];
  const PICKED = (label: string): Array<[string, Record<string, string>]> => [
    ["HUMAN_TURN", { Origin: "person", Source: "picker", Picked: JSON.stringify([label]) }],
    ["QUESTION_REPLIED", { Question: "Build and Test complete. How would you like to proceed?", Reply: label }],
  ];

  test("(e) [?] with the person's reply to the gate on record: the turn carries on into recording it, on every evidence path", () => {
    // Nightly run 38469699012 (Claude Code): the person picked Approve at the
    // Build and Test gate and the agent ended its turn 3 s later without
    // reporting it. The audit ended STAGE_AWAITING_APPROVAL, HUMAN_TURN
    // (Picked: Approve), QUESTION_REPLIED, SESSION_ENDED: nothing approved.
    for (const evidence of ["claude", "codex", "kiro"] as const) {
      const proj = makeProject();
      const env = evidence === "kiro" ? addKiroLayout(proj) : {};
      seedActiveWithCheckbox(proj, "?", "build-and-test");
      seedAuditShard(proj, gateRows([["STAGE_STARTED", { Stage: "build-and-test" }], SHOWN("build-and-test"), ...PICKED("Approve")]));
      let transcript: string | undefined;
      if (evidence === "kiro") {
        seedTurnMarkers(proj, { humanNewer: false });
      } else {
        transcript = seedTranscriptEntries(proj, evidence, [
          { kind: "human", text: "build it, and approve each gate as it comes" },
          { kind: "bash", command: "bun .claude/tools/aidlc.ts engine orchestrate report --stage build-and-test --result awaiting-approval" },
          { kind: "text" },
        ]);
      }
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, ...(transcript ? { transcript_path: transcript } : {}) }),
        "run-stage", "", "", "build-and-test", "", false, env,
      );
      expect(r.rc, r.diagnostic).toBe(0);
      expect((JSON.parse(r.out || "{}") as { decision?: string }).decision, evidence).toBe("block");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) [?] with a team Unit's reply to its gate on record carries on too", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction", autonomy: "gated", iteration: "unit-major" });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8")
        .replace("- **Construction Iteration**: unit-major\n", "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n")
        .replace("- [-] code-generation", "- [?] code-generation"),
    );
    seedAuditShard(proj, gateRows([SHOWN("code-generation", "alpha"), ...PICKED("Approve")]));
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "alpha", "code-generation");
    expect(r.rc, r.diagnostic).toBe(0);
    expect((JSON.parse(r.out || "{}") as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) a question typed as a new message at an open gate, answered with no engine call, still ends the turn", () => {
    const proj = makeProject();
    seedActiveWithCheckbox(proj, "?", "build-and-test");
    seedAuditShard(proj, gateRows([SHOWN("build-and-test"), ["HUMAN_TURN", { Origin: "person", Source: "typed" }]]));
    const transcript = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "build it" },
      { kind: "bash", command: "bun .claude/tools/aidlc.ts engine orchestrate report --stage build-and-test --result awaiting-approval" },
      { kind: "human", text: "which file has the test results in it?" },
      { kind: "text" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: transcript }),
      "run-stage", "", "", "build-and-test",
    );
    expect(r.rc, r.diagnostic).toBe(0);
    expect(r.out).toBe("");
    const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("conversational carve-out");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) a reply left unrecorded is carried on once: the next stop with nothing done is let go", () => {
    const proj = makeProject();
    seedActiveWithCheckbox(proj, "?", "build-and-test");
    seedAuditShard(proj, gateRows([SHOWN("build-and-test"), ...PICKED("Approve")]));
    const transcript = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "build it" },
      { kind: "bash", command: "bun .claude/tools/aidlc.ts engine orchestrate report --stage build-and-test --result awaiting-approval" },
      { kind: "text" },
    ]);
    const stop = (active: boolean) => runHook(
      proj,
      JSON.stringify({ stop_hook_active: active, transcript_path: transcript }),
      "run-stage", "", "", "build-and-test",
    );
    const first = stop(false);
    expect(first.rc, first.diagnostic).toBe(0);
    expect((JSON.parse(first.out || "{}") as { decision?: string }).decision).toBe("block");
    const second = stop(true);
    expect(second.rc, second.diagnostic).toBe(0);
    expect(second.out).toBe("");
    const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("no-progress block cap 2 reached");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(e) [?] or [R] with no reply since the gate was last shown still ends the turn: the person has not answered", () => {
    const cases: Array<[name: string, marker: string, rows: Array<[string, Record<string, string>?]>]> = [
      ["shown, nothing since", "?", [["HUMAN_TURN", { Origin: "person", Source: "typed" }], SHOWN("build-and-test")]],
      ["only a command to AI-DLC since", "?", [SHOWN("build-and-test"), ["HUMAN_TURN", { Origin: "person", Source: "typed", Reply: "command" }]]],
      ["shown again after a revision", "?", [
        SHOWN("build-and-test"), ...PICKED("Request Changes"),
        ["GATE_REJECTED", { Stage: "build-and-test" }], ["STAGE_REVISING", { Stage: "build-and-test" }], SHOWN("build-and-test"),
      ]],
      ["revising after Request Changes", "R", [
        SHOWN("build-and-test"), ...PICKED("Request Changes"),
        ["GATE_REJECTED", { Stage: "build-and-test" }], ["STAGE_REVISING", { Stage: "build-and-test" }],
      ]],
      // They asked something, the agent showed the box again, and they closed
      // it with no answer: approve finds no reply either, and the agent asks
      // again in its reply.
      ["a question box closed with no answer since", "?", [
        SHOWN("build-and-test"), ["HUMAN_TURN", { Origin: "person", Source: "typed" }], ["QUESTION_UNANSWERED", {}],
      ]],
      // The engine backfills a presentation for an approval reported over it:
      // no showing the person answered, so nothing changes.
      ["a backfilled showing", "?", [
        ["STAGE_AWAITING_APPROVAL", { Stage: "build-and-test", Recovered: "true" }], ...PICKED("Approve"),
      ]],
      ["their message went to separate new work", "?", [
        SHOWN("build-and-test"), ["HUMAN_TURN", { Origin: "person", Source: "typed" }], ["REQUEST_ROUTED", {}],
      ]],
      ["their reply answered another question", "?", [
        SHOWN("build-and-test"), ["DECISION_RECORDED", { Stage: "build-and-test" }],
        ["HUMAN_TURN", { Origin: "person", Source: "typed" }], ["QUESTION_ANSWERED", { Stage: "build-and-test" }],
      ]],
    ];
    for (const [name, marker, rows] of cases) {
      const proj = makeProject();
      seedActiveWithCheckbox(proj, marker, "build-and-test");
      seedAuditShard(proj, gateRows(rows));
      const transcript = seedTranscriptEntries(proj, "claude", [
        { kind: "human", text: "build it" },
        { kind: "bash", command: "bun .claude/tools/aidlc.ts engine orchestrate report --stage build-and-test --result awaiting-approval" },
        { kind: "text" },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: transcript }),
        "run-stage", "", "", "build-and-test",
      );
      expect(r.rc, r.diagnostic).toBe(0);
      expect(r.out, name).toBe("");
      const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
      expect(trace, name).toContain("human-wait carve-out");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (f) TIER-2 PENDING-QUESTION CARVE-OUT — a mid-stage [-] stage with a
  // questions file that has an UNANSWERED [Answer]: tag means the conductor is
  // parked on the human (a clarifying question), so allow the stop. Strictly
  // gated: (1) a blank/underscore [Answer]: must exist, (2) the workflow must
  // NOT be in autonomous Construction (where the loop must keep running). Any
  // miss → fall through to the cap-bounded block. This closes the [-] gap the
  // tier-1 comment flagged as a follow-up, without touching autonomous runs.
  // =========================================================================
  test("(f) [-] with a blank [Answer]: question allows the stop (pending-question carve-out)", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions: "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]:\n",
    });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed — a question is genuinely pending
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) [-] with an underscore-only [Answer]: also allows (treated as blank)", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions: "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]: ____\n",
    });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) [-] with an ANSWERED question still BLOCKS (no pending question)", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions: "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]: A\n",
    });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) [-] with NO questions file still BLOCKS (a genuine mid-stage quit)", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {}); // no questions file written
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The engine's last step ended the turn on purpose (a refused Request
  // Changes whose step asks the person what should change): its turn-end mark
  // lets the stop through before the autonomy check, so a gate that stays the
  // person's under autonomous Construction waits for their answer.
  test("(f) the turn-end mark lets the stop through under Construction Autonomy Mode=autonomous", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction", autonomy: "autonomous" });
    const engine = join(seededRecordDir(proj), ".aidlc-engine");
    mkdirSync(engine, { recursive: true });
    const base = Math.floor(Date.now() / 1000) - 600;
    for (const [name, at] of [["human-turn", base], ["turn-end", base + 60]] as const) {
      writeFileSync(join(engine, name), "seeded\n", "utf-8");
      utimesSync(join(engine, name), at, at);
    }
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation");
    expect(r.rc, r.diagnostic).toBe(0);
    expect(r.out).toBe("");
    const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("the engine's last step ended the turn");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) AUTONOMY GUARD — [-] + blank question BUT Construction Autonomy Mode=autonomous still BLOCKS", () => {
    const proj = makeProject();
    // The exact regression the autonomy gate prevents: in an autonomous
    // Construction run the loop must keep moving even with a stray open
    // question. A blank [Answer]: must NOT release the stop here.
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "autonomous",
      questions: "# Questions\n\n## Q1\nEdge case?\n[Answer]:\n",
    });
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) gated Construction — [-] + blank question DOES allow (autonomy not granted)", () => {
    const proj = makeProject();
    // The complement: same Construction stage, but autonomy is 'gated' (or
    // unset) → the human is in the loop, so a pending question releases.
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "gated",
      questions: "# Questions\n\n## Q1\nEdge case?\n[Answer]:\n",
    });
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) gated per-unit Construction finds the active unit's blank question", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "gated",
      unit: "checkout-api",
      questions: "# Plan Approval\n\nApprove this plan?\n[Answer]:\n",
    });
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "checkout-api",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) team unit-major finds a later active stage question after the durable cursor completes", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
      questions: "# Questions\n\n## Q1\nWhich edge case?\n[Answer]:\n",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8")
        .replace(
          "- **Construction Iteration**: unit-major\n",
          "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
        )
        .replace(
          "- [-] functional-design — EXECUTE",
          "- [x] functional-design — EXECUTE",
        ),
    );
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) per-unit lookup ignores a different unit's stale blank question", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "gated",
      unit: "stale-unit",
      questions: "# Plan Approval\n\nApprove this old plan?\n[Answer]:\n",
    });
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "active-unit",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) autonomous unit-major Plan Approval recovers the unit through load-steering and allows the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "autonomous",
      iteration: "unit-major",
      unit: "alpha",
      questions: "# Code Generation Questions\n\n## Plan Approval\nApprove this plan?\n[Answer]:\n",
    });
    seedActiveDirectiveMarker(proj, "code-generation", "alpha");
    expect(runStatusSync(proj, "code-generation")).toBe(0);
    const syncedState = readFileSync(seededStateFile(proj), "utf-8");
    expect(syncedState).toContain("- **Current Stage**: functional-design");
    expect(syncedState).toContain("- [-] functional-design — EXECUTE");
    expect(syncedState).toContain("- [ ] code-generation — EXECUTE");
    const syncedMarker = JSON.parse(
      readFileSync(
        join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"),
        "utf-8",
      ),
    ) as { unit?: string; state_sha256?: string };
    expect(syncedMarker.unit).toBe("alpha");
    expect(syncedMarker.state_sha256).toBe(stateDigest(syncedState));
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "load-steering",
      "",
      "",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) autonomous unit-major generic code-generation question still blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "autonomous",
      iteration: "unit-major",
      unit: "alpha",
      questions: "# Code Generation Questions\n\n## Clarification\nWhich edge case?\n[Answer]:\n",
    });
    seedActiveDirectiveMarker(proj, "code-generation", "alpha");
    expect(runStatusSync(proj, "code-generation")).toBe(0);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "load-steering",
      "",
      "",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (f2) LOGGED-QUESTION CARVE-OUT — prose-rendered structured questions use
  // the audit protocol's DECISION_RECORDED / QUESTION_ANSWERED handshake as
  // their positive human-wait signal. This covers prompts outside the canonical
  // questions file, notably the §13 learning selection and final learning note.
  // =========================================================================
  test("(f2) [-] with an unresolved current-stage DECISION_RECORDED allows the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f3) the turn ends at the Construction autonomy question: the step still offers the choice", () => {
    // On a host that asks in numbered prose, the agent asks "Continue
    // automatically" or "Review each checkpoint" and ends its turn without
    // logging a question (only set-autonomy records the answer). The hook
    // blocked that stop and pushed the agent on right after asking.
    const proj = makeProject();
    seedActive(proj, "functional-design");
    const offered = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "functional-design", "", false, {
      MOCK_OFFER_AUTONOMY: "1",
    });
    expect(offered.rc, offered.diagnostic).toBe(0);
    expect(offered.out).toBe("");
    const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("autonomy-question carve-out");
    // Once a choice is on record the step stops offering it, and an ordinary quit is nudged again.
    const chosen = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "functional-design", "", false, {
      MOCK_OFFER_AUTONOMY: "0",
    });
    expect(chosen.out).toContain('"decision":"block"');
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f3) the autonomy offer on a rules part ends the turn once the agent reached the run-stage, on the Claude and Kiro layouts", () => {
    // The hook's own `next` probe gets the first rules part back, not the
    // run-stage (the Kiro layout and a chat-owned marker never get the retained
    // step), so a host that delivers the rules in parts saw no offer and pushed
    // the agent on while it waited for the person's choice. The part now
    // carries the offer, and the agent's own active-directive marker says
    // whether it got to the step that asks: a marker at the run-stage lets the
    // turn end; a marker at a rules part, or none, is a delivery still under
    // way, so a quit after an earlier part is pending work as before.
    for (const layout of ["claude", "kiro"] as const) {
      const proj = makeProject();
      const env = layout === "kiro" ? addKiroLayout(proj) : {};
      seedActive(proj, "functional-design");
      // Cap 8: two blocked probes on one state would otherwise reach the
      // interactive no-progress cap (2) and be released by design.
      const probe = (extra: Record<string, string>) =>
        runHook(proj, '{"stop_hook_active":false}', "load-steering", "8", "", "functional-design", "", false, { ...env, ...extra });

      // No marker yet: the offer alone is not the question.
      expect(probe({ MOCK_OFFER_AUTONOMY: "1" }).out, `${layout}: no marker`).toContain('"decision":"block"');
      // The agent holds part 1 of 3 and quit: still pending work.
      seedIssuedMarker(proj, "functional-design", "load-steering", { part: 1, parts: 3 });
      expect(probe({ MOCK_OFFER_AUTONOMY: "1" }).out, `${layout}: after part 1`).toContain('"decision":"block"');
      // The agent reached the run-stage and asked: the turn ends.
      seedIssuedMarker(proj, "functional-design", "run-stage");
      const offered = probe({ MOCK_OFFER_AUTONOMY: "1" });
      expect(offered.rc, offered.diagnostic).toBe(0);
      expect(offered.out, `${layout}: at the run-stage`).toBe("");
      const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
      expect(trace).toContain("autonomy-question carve-out");
      // A rules part with no offer is pending work whatever the marker says.
      expect(probe({}).out, `${layout}: no offer`).toContain('"decision":"block"');
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) under AIDLC_UNATTENDED=1 an autonomous run keeps its conversational guard: nobody is present", () => {
    // A driver's prompt reads as a person's, so the evidence that lets an
    // attended run's chat turn end must not release an unattended one.
    const transcript = makeProject();
    seedInProgressWithQuestions(transcript, { autonomy: "autonomous" });
    const tp = seedTranscript(transcript, { format: "claude", engineCall: false });
    const r = runHook(
      transcript,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage", "", "", "requirements-analysis", "", false,
      { AIDLC_UNATTENDED: "1" },
    );
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");

    const markers = makeProject();
    seedInProgressWithQuestions(markers, { autonomy: "autonomous" });
    seedTurnMarkers(markers, { humanNewer: true });
    const m = runHook(markers, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "1" });
    expect((JSON.parse(m.out) as { decision?: string }).decision).toBe("block");
    // An attended interactive run under the same flag is let go by the ordinary
    // conversational reading, as before this PR.
    const interactive = makeProject();
    seedInProgressWithQuestions(interactive);
    seedTurnMarkers(interactive, { humanNewer: true });
    const i = runHook(interactive, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "1" });
    expect(i.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) under autonomous Construction an open checkpoint question (the verification command) allows the stop, and so does a plain question in an attended run; an unattended driver waits only on the checkpoint", () => {
    // The verification command stays the person's under autonomy (the
    // construction module: "Wait for the human even under autonomous
    // completion"). The conductor logs it as a checkpoint decision; nothing else
    // marks the wait, and the hook pushed the agent on until the person's reply
    // cancelled that turn.
    const seed = (fields: Record<string, string>): string => {
      const proj = makeProject();
      seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction", autonomy: "autonomous" });
      seedInteractionAudit(proj, [
        { event: "STAGE_STARTED", stage: "code-generation" },
        { event: "DECISION_RECORDED", stage: "code-generation", fields },
      ]);
      return proj;
    };
    const checkpoint = { Checkpoint: "Construction Verification Command", Decision: "Use this command to verify each completed Unit?" };
    const plain = { Decision: "Anything to add for next time?" };
    const stop = (proj: string, unattended: "0" | "1") =>
      runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation", "", false, { AIDLC_UNATTENDED: unattended });

    const theirs = seed(checkpoint);
    const waits = stop(theirs, "0");
    expect(waits.rc, waits.diagnostic).toBe(0);
    expect(waits.out).toBe("");
    const trace = readFileSync(join(seededRecordDir(theirs), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("pending-decision carve-out");

    // A question the agent logged for a person who is there waits for them too:
    // the hook's own carry-on step tells the agent to log it and end its turn.
    expect(stop(seed(plain), "0").out).toBe("");

    // An unattended driver has nobody to answer, so there only the checkpoint
    // question waits and the loop stays alive for a plain one.
    expect(stop(seed(checkpoint), "1").out).toBe("");
    expect((JSON.parse(stop(seed(plain), "1").out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) under Continue automatically the question the agent logged for the person ends the turn on every evidence path, with no repeated nudges", () => {
    // Live on main (Codex 0.160 and Kiro CLI 2.29.0 on 2026-10-13, Claude Code
    // on 2026-10-11): the parallel build needed the person's files committed,
    // the agent asked "May I commit ...?" and logged it as its carry-on step
    // says, and the hook pushed it on up to seven times, until it released or
    // the agent committed with the question unanswered. The person's last
    // message was answered with engine calls, so the turn is not a chat.
    const blocks: Record<string, number> = {};
    const traces: Record<string, string> = {};
    for (const evidence of ["claude", "codex", "kiro"] as const) {
      const proj = makeProject();
      const env = { ...(evidence === "kiro" ? addKiroLayout(proj) : {}), AIDLC_UNATTENDED: "0" };
      seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction", autonomy: "autonomous" });
      seedInteractionAudit(proj, [
        { event: "STAGE_STARTED", stage: "code-generation" },
        {
          event: "DECISION_RECORDED",
          stage: "code-generation",
          fields: {
            Decision: "May I also commit .agents/, .codex/, and the versioned aidlc/ records, then retry?",
            Options: "Commit remaining project files,Leave them uncommitted",
          },
        },
      ]);
      let transcript: string | undefined;
      if (evidence === "kiro") {
        seedTurnMarkers(proj, { humanNewer: false });
      } else {
        transcript = seedTranscriptEntries(proj, evidence, [
          { kind: "human", text: "ok, carry on with the build" },
          { kind: "bash", command: "bun .claude/tools/aidlc.ts engine swarm prepare --batch 1 --units u1-greeting,u2-version --base main" },
          { kind: "text" },
        ]);
      }
      blocks[evidence] = 0;
      for (let stop = 0; stop < 8; stop++) {
        const r = runHook(
          proj,
          JSON.stringify({ stop_hook_active: stop > 0, ...(transcript ? { transcript_path: transcript } : {}) }),
          "run-stage", "", "", "code-generation", "", false, env,
        );
        expect(r.rc, r.diagnostic).toBe(0);
        if (r.out !== "") blocks[evidence]++;
      }
      const tracePath = join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace");
      traces[evidence] = existsSync(tracePath) ? readFileSync(tracePath, "utf-8") : "";
    }
    // Main pushed seven times on each path before it let go.
    expect(blocks).toEqual({ claude: 0, codex: 0, kiro: 0 });
    for (const [evidence, trace] of Object.entries(traces)) expect(trace, evidence).toContain("pending-decision carve-out");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) solo unit-major keeps Current Stage authority and the legacy trace message", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      currentSlug: "requirements-analysis",
      iteration: "unit-major",
    });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
    ]);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
    // A normal decision is trace, never a drop doctor would count.
    const healthDir = join(seededRecordDir(proj), ".aidlc-engine/hooks-health");
    const trace = readFileSync(join(healthDir, "continue-workflow.trace"), "utf-8");
    expect(trace).toContain(
      "current stage requirements-analysis has an unanswered logged decision; allowing the stop (pending-decision carve-out)",
    );
    expect(trace).not.toContain("active stage code-generation");
    expect(existsSync(join(healthDir, "continue-workflow.drops"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A reused answer mode (stage-protocol.md §3 Step 2) asks no mode question:
  // the stage's STAGE_STARTED row carries the mode, the earlier stage's mode
  // question stays closed by its answer, and the stage's own wait is its blank
  // questions file or its first logged batch, exactly as before.
  function seedReusedAnswerMode(
    proj: string,
    extra: Array<{ event: "DECISION_RECORDED" | "QUESTION_ANSWERED"; fields: Record<string, string> }> = [],
  ): void {
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "practices-discovery" },
      {
        event: "DECISION_RECORDED",
        stage: "practices-discovery",
        fields: { Decision: "How would you like to answer the questions?", Options: "Guide me,I'll edit the file,Chat" },
      },
      { event: "QUESTION_ANSWERED", stage: "practices-discovery", fields: { Details: "Guide me" } },
      {
        event: "STAGE_STARTED",
        stage: "requirements-analysis",
        fields: { "Answer Mode": "guide (reused from practices-discovery)" },
      },
      ...extra.map((row) => ({ ...row, stage: "requirements-analysis" })),
    ]);
  }

  test("(f2) a reused answer mode with a blank questions file allows the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions: "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]:\n",
    });
    seedReusedAnswerMode(proj);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) a reused answer mode's first logged batch allows the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedReusedAnswerMode(proj, [
      { event: "DECISION_RECORDED", fields: { Decision: "Q1-Q3", Options: "A,B,C" } },
    ]);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) a reused answer mode leaves nothing pending: an idle stage still blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedReusedAnswerMode(proj);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) solo cross-shard ties retain legacy filename/position ordering", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    const ts = "2026-08-03T18:57:53Z";
    writeFileSync(
      join(seededAuditDir(proj), "aaaa-answer.md"),
      `## STAGE_STARTED\n**Timestamp**: ${ts}\n**Event**: STAGE_STARTED\n` +
        "**Stage**: requirements-analysis\n\n---\n" +
        `## QUESTION_ANSWERED\n**Timestamp**: ${ts}\n**Event**: QUESTION_ANSWERED\n` +
        "**Stage**: requirements-analysis\n\n---\n",
    );
    writeFileSync(
      join(seededAuditDir(proj), "zzzz-decision.md"),
      `## DECISION_RECORDED\n**Timestamp**: ${ts}\n**Event**: DECISION_RECORDED\n` +
        "**Stage**: requirements-analysis\n\n---\n",
    );
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) team unit-major uses the later active stage for an unresolved logged decision", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8")
        .replace(
          "- **Construction Iteration**: unit-major\n",
          "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
        )
        .replace(
          "- [-] functional-design — EXECUTE",
          "- [x] functional-design — EXECUTE",
        ),
    );
    seedInteractionAudit(proj, [
      {
        event: "DECISION_RECORDED",
        stage: "code-generation",
        unit: "alpha",
      },
    ]);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) team unit-major ignores another Unit's unresolved logged decision", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        "- **Construction Iteration**: unit-major\n",
        "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
      ),
    );
    seedInteractionAudit(proj, [
      {
        event: "DECISION_RECORDED",
        stage: "code-generation",
        unit: "beta",
      },
    ]);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) team unit-major: the reminder records a question for the active Unit, which then ends the turn", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        "- **Construction Iteration**: unit-major\n",
        "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
      ),
    );
    const stop = () => runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "alpha", "code-generation");
    const reminder = (JSON.parse(stop().out) as { reason: string }).reason;
    // The line names the Unit the work carries on with; a team Unit's wait
    // matches only a record for that Unit (the skill's record step adds
    // --unit for a team-owned Unit).
    expect(reminder).toBe("AI-DLC is carrying on with Code Generation for alpha.");
    seedInteractionAudit(proj, [{ event: "DECISION_RECORDED", stage: "code-generation", unit: "alpha" }]);
    expect(stop().out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) team unit-major ignores an unresolved decision before a jump boundary", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        "- **Construction Iteration**: unit-major\n",
        "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
      ),
    );
    seedInteractionAudit(proj, [
      {
        event: "DECISION_RECORDED",
        stage: "code-generation",
        unit: "alpha",
      },
      { event: "STAGE_JUMPED", stage: "functional-design" },
    ]);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) team unit-major fails closed on a cross-shard jump/decision timestamp tie", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8").replace(
        "- **Construction Iteration**: unit-major\n",
        "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
      ),
    );
    const ts = "2026-08-03T18:57:53Z";
    writeFileSync(
      join(seededAuditDir(proj), "aaaa-jump.md"),
      `## STAGE_JUMPED\n**Timestamp**: ${ts}\n**Event**: STAGE_JUMPED\n` +
        "**Stage**: functional-design\n\n---\n",
    );
    writeFileSync(
      join(seededAuditDir(proj), "zzzz-decision.md"),
      `## DECISION_RECORDED\n**Timestamp**: ${ts}\n**Event**: DECISION_RECORDED\n` +
        "**Stage**: code-generation\n**Unit**: alpha\n\n---\n",
    );
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) a later QUESTION_ANSWERED closes the logged-question carve-out", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "QUESTION_ANSWERED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // An answered Consolidated Summary Confirmation is DECISION_RECORDED followed
  // by SUMMARY_CONFIRMATION_RECORDED; `aidlc-log answer --checkpoint
  // summary-confirmation` never emits QUESTION_ANSWERED for it. No questions
  // file is seeded in (s1)-(s3), so only the logged-decision carve-out can
  // release the stop. Issue #1466.
  test("(s1) control: [-] with only STAGE_STARTED blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [{ event: "STAGE_STARTED", stage: "requirements-analysis" }]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s2) control: DECISION_RECORDED closed by QUESTION_ANSWERED blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "QUESTION_ANSWERED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s3) DECISION_RECORDED closed by SUMMARY_CONFIRMATION_RECORDED blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "SUMMARY_CONFIRMATION_RECORDED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).not.toBe("");
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) same as (s3) with the questions file as `log answer --checkpoint summary-confirmation` requires it", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions:
        "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]: A\n\n" +
        "## Consolidated Summary Confirmation\nDoes this all look correct?\n[Answer]: Looks correct\n",
    });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "SUMMARY_CONFIRMATION_RECORDED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).not.toBe("");
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s5) team unit-major: SUMMARY_CONFIRMATION_RECORDED closes the Unit's logged decision", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      currentSlug: "functional-design",
      phase: "construction",
      autonomy: "gated",
      iteration: "unit-major",
      unit: "alpha",
    });
    writeFileSync(
      seededStateFile(proj),
      readFileSync(seededStateFile(proj), "utf-8")
        .replace(
          "- **Construction Iteration**: unit-major\n",
          "- **Construction Iteration**: unit-major\n- **Unit Ownership**: team\n",
        )
        .replace(
          "- [-] functional-design — EXECUTE",
          "- [x] functional-design — EXECUTE",
        ),
    );
    seedInteractionAudit(proj, [
      { event: "DECISION_RECORDED", stage: "code-generation", unit: "alpha" },
      { event: "SUMMARY_CONFIRMATION_RECORDED", stage: "code-generation", unit: "alpha" },
    ]);
    const r = runHook(
      proj,
      '{"stop_hook_active":false}',
      "run-stage",
      "",
      "alpha",
      "code-generation",
    );
    expect(r.rc).toBe(0);
    expect(r.out).not.toBe("");
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A summary "Request changes" is also closed by SUMMARY_CONFIRMATION_RECORDED,
  // but the human still owes the answer to "What should change?". The stage
  // protocol appends a Requested Changes Feedback section with a blank tag and
  // ends the turn, so the pending-question carve-out must still release the
  // stop (no nudge before the human says what to change).
  test("(s6) summary Request changes waiting on its feedback question allows the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      questions:
        "# Questions\n\n## Q1\nWhich URL scheme?\n[Answer]: A\n\n" +
        "## Consolidated Summary Confirmation\nDoes this all look correct?\n[Answer]: Request changes\n\n" +
        "## Requested Changes Feedback\nWhat should change?\n[Answer]:\n",
    });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "SUMMARY_CONFIRMATION_RECORDED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The legacy Kiro IDE picker path (a directive carrying
  // `legacy_plan_approval_choices`; code-generation.md "Legacy Kiro IDE
  // windows") still records Plan Approval through `aidlc-log decision
  // --checkpoint plan-approval` (DECISION_RECORDED, Checkpoint: Code Generation
  // Plan Approval) and `aidlc-log answer`, which emits PLAN_APPROVAL_RECORDED
  // for "Approve Plan" and QUESTION_ANSWERED for "Request Changes" - never
  // both. The engine-asked flow logs no DECISION_RECORDED at all. These rows
  // are the legacy emitted sequence (the human-turn hook's HUMAN_TURN row in
  // between is not a decision event and is omitted). The stage stays [-] into
  // Step 4 generation, so an approved plan must not read as a human wait.
  test("(p1) control: legacy picker Plan Approval answered Request Changes blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction" });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "code-generation" },
      { event: "DECISION_RECORDED", stage: "code-generation" },
      { event: "QUESTION_ANSWERED", stage: "code-generation" },
    ]);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(p2) legacy picker Plan Approval answered Approve Plan blocks", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction" });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "code-generation" },
      { event: "DECISION_RECORDED", stage: "code-generation" },
      { event: "PLAN_APPROVAL_RECORDED", stage: "code-generation" },
    ]);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation");
    expect(r.rc).toBe(0);
    expect(r.out).not.toBe(""); // today: "" (stop allowed by the logged-decision carve-out)
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(p3) same as (p2) with the approved legacy questions file on disk", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      questions: "## Plan Approval\n[Approval Fingerprint]: sha256:0\nA. Approve Plan\nB. Request Changes\n[Answer]: Approve Plan\n",
    });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "code-generation" },
      { event: "DECISION_RECORDED", stage: "code-generation" },
      { event: "PLAN_APPROVAL_RECORDED", stage: "code-generation" },
    ]);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation");
    expect(r.rc).toBe(0);
    expect(r.out).not.toBe(""); // today: "" (no blank tag, so this is carve-out 4 again)
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A Swarm Batch Approval (`bolt swarm-checkpoint --action ask`) and a
  // Construction Unit Approval (`bolt checkpoint --action ask`) are
  // DECISION_RECORDED answered by a gate row of the same checkpoint:
  // GATE_APPROVED / GATE_REJECTED with Checkpoint swarm-batch and the same
  // Batch number (a rejection writes one row per Unit), or Checkpoint
  // construction-unit / walking-skeleton and the same Unit. The rows below carry
  // the fields those tools write. With the cursor at [-] code-generation the
  // conductor still has the next batch or Unit to build, so an answered
  // checkpoint must not read as a human wait - and a gate row of another
  // checkpoint must not answer an unrelated open question.
  const checkpointStop = (rows: Parameters<typeof seedInteractionAudit>[1]) => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction" });
    seedInteractionAudit(proj, [{ event: "STAGE_STARTED", stage: "code-generation" }, ...rows]);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation");
    expect(r.rc).toBe(0);
    return r.out;
  };
  const swarmAsk = {
    event: "DECISION_RECORDED" as const, stage: "code-generation",
    fields: { Checkpoint: "Swarm Batch Approval", "Batch number": "1", Units: "alpha, beta" },
  };
  const unitAsk = {
    event: "DECISION_RECORDED" as const, stage: "code-generation", unit: "alpha",
    fields: { Checkpoint: "Construction Unit Approval", Kind: "unit" },
  };

  test("(c1) an approved Swarm Batch Approval blocks", () => {
    const out = checkpointStop([swarmAsk, {
      event: "GATE_APPROVED", stage: "code-generation",
      fields: { Checkpoint: "swarm-batch", "Batch number": "1", Units: "alpha, beta" },
    }]);
    expect(out).not.toBe(""); // before the fix: "" (logged-decision carve-out)
    expect((JSON.parse(out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c2) a rejected Swarm Batch Approval (one GATE_REJECTED per Unit) blocks", () => {
    const out = checkpointStop([swarmAsk, ...["alpha", "beta"].map((unit) => ({
      event: "GATE_REJECTED" as const, stage: "code-generation", unit,
      fields: { Checkpoint: "swarm-batch", "Batch number": "1", Units: "alpha, beta" },
    }))]);
    expect(out).not.toBe("");
    expect((JSON.parse(out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c3) an approved Construction Unit Approval blocks", () => {
    const out = checkpointStop([unitAsk, {
      event: "GATE_APPROVED", stage: "code-generation", unit: "alpha",
      fields: { Checkpoint: "construction-unit", "Gate Scope": "unit-end" },
    }]);
    expect(out).not.toBe("");
    expect((JSON.parse(out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c4) a rejected Construction Unit Approval blocks", () => {
    const out = checkpointStop([unitAsk, {
      event: "GATE_REJECTED", stage: "code-generation", unit: "alpha",
      fields: { Checkpoint: "construction-unit", "Gate Scope": "unit-end" },
    }]);
    expect(out).not.toBe("");
    expect((JSON.parse(out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c5) another Unit's checkpoint gate row does not answer this Unit's approval", () => {
    const out = checkpointStop([unitAsk, {
      event: "GATE_APPROVED", stage: "code-generation", unit: "beta",
      fields: { Checkpoint: "construction-unit", "Gate Scope": "unit-end" },
    }]);
    expect(out).toBe(""); // alpha's question is still open: the wait is released
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(c6) a checkpoint gate row does not answer an unrelated open question", () => {
    const out = checkpointStop([
      { event: "DECISION_RECORDED", stage: "code-generation", fields: { Decision: "Anything to add?" } },
      { event: "GATE_REJECTED", stage: "code-generation", unit: "alpha", fields: { Checkpoint: "construction-unit" } },
      { event: "GATE_APPROVED", stage: "code-generation", fields: { Checkpoint: "swarm-batch", "Batch number": "1" } },
    ]);
    expect(out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  for (const event of ["GATE_APPROVED", "GATE_REJECTED"] as const) {
    test(`(c7) ${event} for a Unit does not answer its walking skeleton question`, () => {
      expect(checkpointStop([
        { ...unitAsk, fields: { Checkpoint: "Construction Unit Approval", Kind: "skeleton" } },
        { event, stage: "code-generation", unit: "alpha", fields: { Checkpoint: "construction-unit" } },
      ])).toBe("");
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

    test(`(c8) ${event} for older batch evidence leaves the current question open`, () => {
      expect(checkpointStop([
        { ...swarmAsk, fields: { ...swarmAsk.fields, Fingerprint: "current" } },
        { event, stage: "code-generation", fields: {
          Checkpoint: "swarm-batch", "Batch number": "1", Units: "alpha, beta", Fingerprint: "previous",
        } },
      ])).toBe("");
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("(f2) a different stage's unresolved decision does not release the stop", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "team-formation" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) a new stage attempt closes a prior attempt's unresolved decision", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) a synthetic single-stage start does not close the main attempt's decision", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj);
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "requirements-analysis" },
      { event: "DECISION_RECORDED", stage: "requirements-analysis" },
      {
        event: "STAGE_STARTED",
        stage: "requirements-analysis",
        workflow: "single-stage:requirements-analysis",
      },
    ]);

    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) autonomous Construction lets an unresolved logged decision end an attended turn, not an unattended one", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, {
      slug: "code-generation",
      phase: "construction",
      autonomy: "autonomous",
    });
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: "code-generation" },
      { event: "DECISION_RECORDED", stage: "code-generation" },
    ]);

    const attended = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" });
    expect(attended.rc, attended.diagnostic).toBe(0);
    expect(attended.out).toBe("");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "1" });
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (f) TIER-3 CONVERSATIONAL CARVE-OUT (issue #365 broader reading): when the
  // ending turn answered the human's most recent prompt with NO workflow-engine
  // engagement (no aidlc-orchestrate / aidlc-state call since that prompt) the
  // human was just chatting mid-workflow, so the hook ALLOWS the stop even
  // though the engine still returns a pending run-stage. The signal is the
  // harness transcript (Claude / Codex deliver `transcript_path` on the Stop
  // payload). Strictly gated and fail-CLOSED (isConversationalStop,
  // aidlc-continue-workflow.ts): an engine call in the responding turn, autonomous
  // Construction, an unreadable / missing transcript, or no human prompt found
  // all fall through to the cap-bounded block. It only ever ALLOWS.
  // =========================================================================
  test("(f) Claude chat transcript (human prompt answered with TEXT only) allows the stop (conversational carve-out)", () => {
    const proj = makeProject();
    // Active, non-autonomous, pending run-stage: the engine still says block;
    // the conversational transcript is what releases.
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscript(proj, { format: "claude", engineCall: false });
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed (the turn was conversational)
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Claude chat transcript whose turn only named the record file in a redirected Bash call allows the stop (a file is not the state tool)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The person asks what was finished; the agent lists the record and finds
    // the state file by name, with a redirect, then answers in text. The file
    // name carries the state tool's stem, but no engine ran: still a chat turn.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "what did we finish last time?" },
      { kind: "bash", command: `ls ${proj}/aidlc/spaces/default/intents/ 2>/dev/null; echo "==="; find ${proj}/aidlc/spaces/default/intents -name aidlc-state.md 2>/dev/null` },
      { kind: "text" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed: the record file is not the state tool
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Claude transcript with an aidlc-orchestrate Bash call after the prompt still BLOCKS (engine was engaged)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // Same human prompt, but the responding turn ran the engine -> a mid-loop
    // bail that must still be nudged.
    const tp = seedTranscript(proj, { format: "claude", engineCall: true });
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Claude Code feeds what the person types while the agent works into the
  // running turn and keeps it as a queued attachment, not a user row. The
  // agent that stops on their "hold on" and says so in words ends the turn,
  // as it would after a message typed between turns.
  test("(f) Claude Code: what the person typed while the agent worked, answered in words, ends the turn", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "/aidlc carry on" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
      { kind: "queued", text: "hold on", origin: "human" },
      { kind: "text" },
    ]);
    const r = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
    expect(r.rc, r.diagnostic).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Claude Code: engine work after the person's queued message is still carried on", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "/aidlc carry on" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
      { kind: "queued", text: "keep going", origin: "human" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
      { kind: "text" },
    ]);
    const r = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Only Claude Code's own `human` tag is the person: a background task's
  // notice, an auto-continuation (the same shape but the tag) and an older
  // build's entry with no origin never read as them.
  test("(f) Claude Code: a queued message that is not the person's leaves the turn as it was", () => {
    for (const origin of ["task-notification", "auto-continuation", "coordinator", null]) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, "claude", [
        { kind: "human", text: "/aidlc carry on" },
        { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
        { kind: "queued", text: "the scan finished", origin },
        { kind: "text" },
      ]);
      const r = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
      expect((JSON.parse(r.out) as { decision?: string }).decision, String(origin)).toBe("block");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Claude Code: under AIDLC_UNATTENDED=1 an autonomous run's queued message keeps the guard", () => {
    const proj = makeProject();
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "/aidlc carry on" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
      { kind: "queued", text: "hold on", origin: "human" },
      { kind: "text" },
    ]);
    const payload = JSON.stringify({ stop_hook_active: false, transcript_path: tp });
    const unattended = runHook(proj, payload, "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "1" });
    expect((JSON.parse(unattended.out) as { decision?: string }).decision).toBe("block");
    // A person who writes mid-run is present: the attended run is let go.
    const attended = runHook(proj, payload, "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" });
    expect(attended.out, attended.diagnostic).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Codex rollout chat transcript allows the stop (conversational carve-out, codex reader)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The codex reader is selected only when the path ends in rollout-*.jsonl
    // (aidlc-continue-workflow.ts); seedTranscript names the codex variant accordingly.
    const tp = seedTranscript(proj, { format: "codex", engineCall: false });
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) Codex rollout with a function_call aidlc-orchestrate after the prompt still BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscript(proj, { format: "codex", engineCall: true });
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) a chat transcript under Construction Autonomy Mode=autonomous is let go: the person who wrote is present", () => {
    const proj = makeProject();
    // Autonomous Construction: the person answered mid-run ("/aidlc --doctor",
    // "should I commit?") and the agent replied with no engine call. They are
    // present, so there is no unattended loop to protect; pushing the agent on
    // would cancel their next message (an unattended run's turns all touch the
    // engine, so this evidence never releases one).
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    const tp = seedTranscript(proj, { format: "claude", engineCall: false });
    const present = { AIDLC_UNATTENDED: "0" };
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage", "", "", "requirements-analysis", "", false, present,
    );
    expect(r.rc, r.diagnostic).toBe(0);
    expect(r.out).toBe("");
    // The same run with the engine engaged in the responding turn is still nudged.
    const engaged = seedTranscript(proj, { format: "claude", engineCall: true });
    const nudged = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: engaged }),
      "run-stage", "", "", "requirements-analysis", "", false, present,
    );
    expect((JSON.parse(nudged.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) AUTONOMY cap is 8 - autonomous workflow does NOT release at the interactive cap (2)", () => {
    const proj = makeProject();
    // Same autonomous workflow, no transcript. Seed the no-progress counter at
    // count 2 (the interactive cap) at the matching signature, then drive a
    // post-block stop. At cap 8 (autonomous default) nextCount = 3 < 8 -> BLOCK;
    // an interactive run would have RELEASED at 2. This pins the run-mode-aware
    // default: the autonomous cap is genuinely 8, not 2.
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    mkdirSync(join(seededRecordDir(proj), ".aidlc-engine/stop-hook"), {
      recursive: true,
    });
    const sig = progressSig(proj);
    writeFileSync(
      guardFilePath(proj),
      JSON.stringify({ signature: sig, count: 2 }),
      "utf-8",
    );
    // No transcript and no autonomy carve-out, so the cap governs. sameSignature
    // => nextCount = 2 + 1 = 3 < cap 8 => still BLOCK.
    const r = runHook(proj, '{"stop_hook_active":true}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f) FAIL-CLOSED - a transcript_path pointing at a nonexistent file falls through to the cap-bounded block", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // No transcript written; point the payload at a path that does not exist.
    // transcriptIsConversational fails closed on the unreadable file -> fall
    // through to decideBlock, which on a fresh first block at count 1 BLOCKS.
    const r = runHook(
      proj,
      JSON.stringify({
        stop_hook_active: false,
        transcript_path: join(proj, "does-not-exist.jsonl"),
      }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
    expect(guardCount(proj)).toBe(1); // a fresh first block, not released
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (f2) THE TRANSCRIPT-FREE READING of the SAME tier-3 predicate. Kiro IDE,
  // Kiro CLI and opencode deliver NO `transcript_path` — the Kiro `Stop` payload
  // is only {session_id, hook_event_name, cwd} (live-captured on IDE 1.x; the
  // richer {tool_name, tool_input, tool_response} shape belongs to the TOOL
  // triggers, and "v1"/"v2" names the hook REGISTRATION schema, not the payload
  // — docs/reference/kiro-ide-hook-payload.md). So before these cases the
  // carve-out was inert on those harnesses: every purely conversational turn
  // mid-stage fell to the cap and was counted as a no-progress block. The hook
  // now reconstructs the predicate from two mtimes the framework writes on seams
  // that already exist:
  //
  //   conversational <=> mtime(.aidlc-engine/human-turn) > mtime(.aidlc-engine/engine-touch)
  //
  // Same gating as the transcript path: positive-confirmation, autonomy-guarded,
  // FAIL-CLOSED on any missing marker. It can only ever ALLOW. Note these cases
  // pin the HOOK's decision, which is all this file can see; whether a given host
  // acts on {"decision":"block"} is the host's contract and varies (opencode's
  // plugin re-prompts with the reason; the Kiro IDE `Stop` trigger discards hook
  // output entirely, so there the carve-out changes only continue-workflow.drops
  // and the counter). See docs/reference/06-hooks-and-tools.md for the per-host
  // table.
  // =========================================================================
  test("(f2) MARKERS, no transcript - human turn NEWER than the last engine touch allows the stop (conversational carve-out)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The engine was advanced at some earlier point, then the human spoke and
    // the turn answered with pure prose. This is the shape of the bug: an
    // engaged workflow, a pending run-stage, and a chat turn on top.
    seedTurnMarkers(proj, { humanNewer: true });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed - the turn was conversational
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) MARKERS - engine touch NEWER than the human turn still BLOCKS (conductor engaged then bailed mid-loop)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // THE TEST THAT KEEPS THE FIX FROM BEING AN OFF-SWITCH. The conductor
    // consulted the engine after the human's prompt and then tried to end the
    // turn without reporting — exactly what the forwarding loop exists to catch.
    seedTurnMarkers(proj, { humanNewer: false });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) MARKERS - a retired-only terminal error leaves engine touch unchanged and allows the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedTurnMarkers(proj, { humanNewer: true });
    const enginePath = join(seededRecordDir(proj), ".aidlc-engine/engine-touch");
    const before = statSync(enginePath).mtimeMs;

    retiredOnlyDispatch(proj);

    expect(statSync(enginePath).mtimeMs).toBe(before);
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) MARKERS FAIL-CLOSED - a missing .aidlc-engine/engine-touch is 'no evidence', not 'the engine was never touched'", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A pre-upgrade workspace (or a wiped record dir) has the human marker but
    // no engine marker. Reading that as "zero engine calls, therefore chat"
    // would silently disable enforcement on every workspace that had not yet
    // advanced once since the markers shipped, so it must read as no evidence.
    seedTurnMarkers(proj, { humanNewer: true, omitEngine: true });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
    expect(guardCount(proj)).toBe(1); // a fresh first block, not released
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) MARKERS FAIL-CLOSED - a missing .aidlc-engine/human-turn also falls through to the cap-bounded block", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    seedTurnMarkers(proj, { humanNewer: true, omitHuman: true });
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) conversational-shaped markers under autonomous Construction are let go: a person who writes mid-run is present", () => {
    const proj = makeProject();
    // The marker path reads the same as the transcript path: the person's turn
    // is newer than the engine's last step, so they wrote and the agent answered
    // without the engine. The hook's own continuation is a host turn and never
    // moves the human-turn marker, so an unattended run is never released here.
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    seedTurnMarkers(proj, { humanNewer: true });
    const present = { AIDLC_UNATTENDED: "0" };
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, present);
    expect(r.rc, r.diagnostic).toBe(0);
    expect(r.out).toBe("");
    // The engine's step newer than the person's turn is the unattended shape: nudged.
    seedTurnMarkers(proj, { humanNewer: false });
    const nudged = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, present);
    expect((JSON.parse(nudged.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) TRANSCRIPT WINS - a delivered transcript is authoritative even when the markers disagree", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // Claude/Codex parity: where the payload carries a transcript, the higher
    // fidelity evidence decides. Markers say "chat"; the transcript shows the
    // engine was engaged in the responding turn, so the hook must BLOCK. This
    // pins that the marker fallback is a fallback, not an override.
    seedTurnMarkers(proj, { humanNewer: true });
    const tp = seedTranscript(proj, { format: "claude", engineCall: true });
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) THE PROBE IS MARKED - the hook delivers AIDLC_STOP_HOOK_PROBE=1 to its own engine consultation", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A turn that ran the engine, so the hook asks it; the person is there, so it lets go.
    seedTurnMarkers(proj, { humanNewer: false });
    const enginePath = join(seededRecordDir(proj), ".aidlc-engine/engine-touch");
    const before = statSync(enginePath).mtimeMs;
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" });
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // still allowed after a real hook run

    // THE ASSERTION THAT ACTUALLY BITES. Where the record does not already settle
    // the stop, the hook runs `aidlc-orchestrate next` to learn whether work is
    // pending. If that consultation were unmarked, the real engine would refresh
    // `.aidlc-engine/engine-touch` on those stops, so a probe would move the
    // evidence the next turn end's conversational reading rests on, where a probe
    // must write nothing.
    //
    // The mtime check below CANNOT catch that: the mock engine never calls
    // markEngineTouch, so the marker is unrefreshable here regardless of the
    // spawn env. An earlier revision of this case asserted only the mtime and
    // passed with the probe marking deleted from the hook (mutation-proved in
    // review of #687). The witness records the env the hook actually handed the
    // child, so deleting the marking now fails this test.
    const witness = JSON.parse(
      readFileSync(join(proj, ".probe-env-witness.json"), "utf-8"),
    ) as {
      probe: string | null;
      sessionOverride: string | null;
      sessionOverrideSource: string | null;
    };
    expect(witness.probe).toBe("1");

    // Retained as a regression guard on the mock's own inertness: if the mock is
    // ever taught to advance the workflow, this catches the marker moving.
    expect(statSync(enginePath).mtimeMs).toBe(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) divergent payload marker avoids refusal fail-open", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    writeSessionPidEntry(proj, process.pid, "ancestry-session");

    const r = runHook(
      proj,
      JSON.stringify({
        session_id: "payload-session",
        stop_hook_active: false,
      }),
      "run-stage",
    );

    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
    const witness = JSON.parse(
      readFileSync(join(proj, ".probe-env-witness.json"), "utf-8"),
    ) as {
      probe: string | null;
      sessionOverride: string | null;
      sessionOverrideSource: string | null;
    };
    expect(witness.probe).toBe("1");
    expect(witness.sessionOverride).toBe("payload-session");
    expect(witness.sessionOverrideSource).toBe("payload");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(f2) the probe mark is scoped to the engine consultation, not leaked into the hook's own process", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A turn that ran the engine, so the hook starts its probe.
    seedTurnMarkers(proj, { humanNewer: false });
    // The hook must mark the CHILD's env only. Were it to set the variable on
    // itself (process.env mutation) the mark would outlive the spawn and leak
    // into anything else the session runs afterwards, silently suppressing real
    // engine touches for the rest of the turn.
    delete process.env.AIDLC_STOP_HOOK_PROBE;
    runHook(proj, '{"stop_hook_active":false}', "run-stage");
    expect(process.env.AIDLC_STOP_HOOK_PROBE).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (g) RUN-MODE-AWARE DEFAULT BLOCK CAP: with no CLAUDE_CODE_STOP_HOOK_BLOCK_CAP
  // override the default cap is now run-mode aware: 2 for an INTERACTIVE run,
  // 8 for `Construction Autonomy Mode: autonomous` (AUTONOMOUS_BLOCK_CAP=8,
  // INTERACTIVE_BLOCK_CAP=2, aidlc-continue-workflow.ts). A human who pauses or chats
  // is released after a single nudge; an unattended autonomous run keeps the
  // long ceiling. No env var, no transcript, purely the no-progress streak.
  // =========================================================================
  test("(g) INTERACTIVE default cap (2): block then RELEASE at the 2nd no-progress attempt", () => {
    const proj = makeProject();
    // Non-autonomous active workflow, no transcript, NO explicit cap env so the
    // interactive default (2) governs. stop_hook_active:false so the streak is
    // driven purely by the unchanged signature (no report between invocations).
    seedActive(proj, "requirements-analysis");
    const b1 = runHook(proj, '{"stop_hook_active":false}', "run-stage"); // count 1 -> block
    const b2 = runHook(proj, '{"stop_hook_active":false}', "run-stage"); // count 2 >= cap 2 -> RELEASE
    expect((JSON.parse(b1.out) as { decision?: string }).decision).toBe("block");
    expect(b2.out).toBe(""); // released at the interactive cap of 2
    // A release is the guard working, and how a person who pauses is let go:
    // a trace line, never a failure for doctor to report.
    const healthDir = join(seededRecordDir(proj), ".aidlc-engine/hooks-health");
    expect(readFileSync(join(healthDir, "continue-workflow.trace"), "utf-8")).toContain(
      "recursion guard released the stop (no-progress block cap 2 reached; stop_hook_active=false)",
    );
    expect(existsSync(join(healthDir, "continue-workflow.drops"))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(g) AUTONOMOUS default cap (8): the SAME sequence does NOT release at 2, keeps blocking through 7, releases only at 8", () => {
    const proj = makeProject();
    // Identical no-progress sequence as the interactive case, but flagged
    // autonomous (the autonomy seed). The default cap is 8, so blocks 1-7 hold
    // and only the 8th attempt releases, proving the autonomous default is not
    // throttled to 2. No transcript / no env override.
    seedInProgressWithQuestions(proj, { autonomy: "autonomous" });
    const outs: string[] = [];
    for (let i = 1; i <= 8; i++) {
      outs.push(runHook(proj, '{"stop_hook_active":false}', "run-stage").out);
    }
    // Attempts 1-7 BLOCK (count 1..7 < cap 8); attempt 8 RELEASES (count 8 >= 8).
    for (let i = 0; i < 7; i++) {
      expect((JSON.parse(outs[i]) as { decision?: string }).decision).toBe("block");
    }
    expect(outs[7]).toBe(""); // released only at the autonomous cap of 8
    // No person stops an unattended run, so its release is a stall doctor
    // reports: a drop, not a trace line.
    const healthDir = join(seededRecordDir(proj), ".aidlc-engine/hooks-health");
    expect(readFileSync(join(healthDir, "continue-workflow.drops"), "utf-8")).toContain(
      "recursion guard released the stop (no-progress block cap 8 reached; stop_hook_active=false)",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // Robustness — garbage stdin must never crash and never trap (fail open).
  // Empty / malformed / truncated JSON and an engine that fails to answer all
  // ALLOW (exit 0, no block), even mid-stage.
  // =========================================================================
  test("garbage stdin + unparseable engine output fail OPEN (exit 0, no block) — never crash, never trap", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");

    // malformed JSON with a done engine -> allow (no crash).
    const m = runHook(proj, "this is not json", "done");
    expect(m.rc).toBe(0);
    expect(m.out).toBe("");

    // truncated JSON with a done engine -> allow.
    const t = runHook(proj, '{"stop_hook_active":', "done");
    expect(t.rc).toBe(0);
    expect(t.out).toBe("");

    // engine returns non-zero / no directive -> fail open (allow), even
    // mid-stage. runEngineNextDirective() returns null on non-zero exit.
    const n = runHook(proj, '{"stop_hook_active":false}', "__nonzero__");
    expect(n.rc).toBe(0);
    expect(n.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (h) CLASSIFIER REFINEMENTS (commit 92b94a2): two hardenings of the tier-3
  // conversational carve-out, pinned deterministically against the real hook:
  //
  //   1. READ-ONLY ENGINE QUERIES are NOT workflow engagement. isEngineToolCall
  //      (aidlc-continue-workflow.ts) returns FALSE for `--status` / `--doctor` / `--help`
  //      / `--version` / `aidlc-orchestrate next --status` and ANY aidlc-utility
  //      call, even though they name aidlc-orchestrate/aidlc-state. It returns
  //      TRUE only for loop-advancing / state-mutating calls: bare
  //      `aidlc-orchestrate next`, `aidlc-orchestrate report`, and `aidlc-state`
  //      with approve/advance/finalize/complete-workflow/gate-start/checkbox/
  //      park/unpark/set. So a chat turn whose conductor ANSWERED with a
  //      read-only query stays conversational (ALLOW); a turn that ran a
  //      loop-advancing / mutating call then bailed BLOCKS.
  //   2. The hook's OWN injected continuation is NOT a human prompt. Claude
  //      records it as a `type:"user"` entry with `isMeta:true` whose content
  //      starts "Stop hook feedback:" (aidlc-continue-workflow.ts). The classifier
  //      SKIPS it (by isMeta AND by the content prefix) so the human-prompt
  //      anchor stays the human's, not the hook's. Codex has no isMeta, so the
  //      content guard alone excludes it there (aidlc-continue-workflow.ts).
  //
  // Each case uses a FRESH makeProject() (so the per-project no-progress counter
  // starts at 0 and a BLOCK is a real first block at the interactive cap of 2,
  // never masked by a released counter from a prior call; see the (a) pattern).
  // =========================================================================

  // --- (h.1) read-only engine queries are conversational (ALLOW) ---
  test("(h) chat + read-only `aidlc-orchestrate next --status` after the human prompt allows the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A chatting human asks "what stage am I on?"; the conductor answers with a
    // read-only `next --status`. isEngineToolCall returns false on --status, so
    // the turn is still conversational.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "what stage am I on?" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next --status" },
      { kind: "text" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed: read-only query is not engagement
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // #2400: the turn after the person answered recorded the stage's review
  // verdict through `aidlc engine log review` and ended before the gate. A
  // stage-work log call that recorded a row is the stage's work going on; a
  // refused one (some tell the agent to end its turn) and a read are not.
  test("(h) a recorded `log review` verdict after the human prompt is engagement in both transcript formats", () => {
    const recordedReview = JSON.stringify({
      emitted: "REVIEW_COMPLETED",
      stage: "requirements-analysis",
      reviewRecord: ".aidlc-engine/reviews/requirements-analysis/stage/a1/1.json",
    });
    for (const format of ["claude", "codex"] as const) {
      for (const command of [
        "aidlc engine log review --stage requirements-analysis --reviewer aidlc-product-lead-agent --iteration 1 --verdict READY",
        "bun .claude/tools/aidlc.ts engine log review --stage requirements-analysis --reviewer aidlc-product-lead-agent --iteration 1 --verdict READY",
      ]) {
        // The logger marked the verdict as the stage's work (its engine mark
        // is newer than the person's turn): BLOCK. Without that mark (a
        // review of a stage already approved) the same row is not: ALLOW.
        for (const marked of [true, false]) {
          const proj = makeProject();
          seedActive(proj, "requirements-analysis");
          seedTurnMarkers(proj, { humanNewer: !marked });
          const tp = seedTranscriptEntries(proj, format, [
            { kind: "human", text: "Q1: B; Q2: A" },
            { kind: "bash", id: "verdict", command },
            { kind: "result", id: "verdict", output: recordedReview },
            { kind: "text" },
          ]);
          const r = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
          const label = `${format} ${command} marked=${marked}`;
          expect(r.rc, label).toBe(0);
          if (marked) expect((JSON.parse(r.out || "{}") as { decision?: string }).decision, label).toBe("block");
          else expect(r.out, label).toBe("");
        }
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) a refused `log answer` and a read-only `log answers` leave the turn conversational", () => {
    const refusal = JSON.stringify({
      error: "Cannot record this answer because no new human reply has arrived for the question. Wait for the human to type an answer, then try again.",
    });
    const cases: Array<[string, TranscriptEntry[]]> = [
      ["refused answer", [
        { kind: "bash", id: "answer", command: "aidlc engine log answer --stage requirements-analysis --details 'Q1: B'" },
        { kind: "result", id: "answer", output: refusal, failed: true },
      ]],
      // Codex marks no failure on the output; the refusal still recorded nothing.
      ["refused answer, no failure flag", [
        { kind: "bash", id: "answer", command: "aidlc engine log answer --stage requirements-analysis --details 'Q1: B'" },
        { kind: "result", id: "answer", output: refusal },
      ]],
      ["read-only answers", [
        { kind: "bash", id: "answers", command: "aidlc engine log answers --stage requirements-analysis" },
        { kind: "result", id: "answers", output: JSON.stringify({ stage: "requirements-analysis", answers: [] }) },
      ]],
    ];
    for (const format of ["claude", "codex"] as const) {
      for (const [label, entries] of cases) {
        const proj = makeProject();
        seedActive(proj, "requirements-analysis");
        // Even with an engine mark newer than the person's turn, a call whose
        // result recorded nothing is not the stage's work.
        seedTurnMarkers(proj, { humanNewer: false });
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "what did I answer for Q1?" },
          ...entries,
          { kind: "text" },
        ]);
        const r = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
        expect(r.rc, `${format} ${label}`).toBe(0);
        expect(r.out, `${format} ${label}`).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) retired-only terminal error allows the stop in both transcript formats", () => {
    for (const format of ["claude", "codex"] as const) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const output = retiredOnlyDispatch(proj);
      const tp = seedTranscriptEntries(proj, format, [
        { kind: "human", text: "restart this workflow" },
        {
          kind: "bash",
          id: "retired-only",
          command: "bun .claude/tools/aidlc-orchestrate.ts next --init --force",
        },
        { kind: "result", id: "retired-only", output },
        { kind: "text" },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc, format).toBe(0);
      expect(r.out, format).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) retired flags combined with supported work remain workflow engagement", () => {
    for (const format of ["claude", "codex"] as const) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, format, [
        { kind: "human", text: "start a separate bugfix" },
        {
          kind: "bash",
          command:
            'bun .claude/tools/aidlc-orchestrate.ts next --init --new-intent --scope bugfix "fix login"',
        },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc, format).toBe(0);
      expect((JSON.parse(r.out) as { decision?: string }).decision, format)
        .toBe("block");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) terminal workspace navigation through next allows the stop in both transcript formats", () => {
    for (const format of ["claude", "codex"] as const) {
      const proj = makeProject();
      seedActive(proj, "intent-capture");
      const tp = seedTranscriptEntries(proj, format, [
        { kind: "human", text: "/aidlc space-create teamB" },
        {
          kind: "bash",
          command: "bun .claude/tools/aidlc.ts engine orchestrate next space-create teamB",
        },
        {
          kind: "bash",
          command: "bun .claude/tools/aidlc.ts engine space create teamB",
        },
        { kind: "text" },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc, format).toBe(0);
      expect(r.out, format).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) a read-only team-board through next allows the stop in both transcript formats", () => {
    for (const format of ["claude", "codex"] as const) {
      const proj = makeProject();
      seedActive(proj, "intent-capture");
      const tp = seedTranscriptEntries(proj, format, [
        { kind: "human", text: "/aidlc team-board" },
        {
          kind: "bash",
          command: "bun .claude/tools/aidlc.ts engine orchestrate next team-board",
        },
        {
          kind: "bash",
          command: "bun .claude/tools/aidlc.ts team-board",
        },
        { kind: "text" },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc, format).toBe(0);
      expect(r.out, format).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) typed config through next allows the stop after the config result in both transcript formats", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const entry of [
        "bun .claude/tools/aidlc.ts engine orchestrate",
        "bun .claude/tools/aidlc-orchestrate.ts",
      ]) {
        const proj = makeProject();
        seedActive(proj);
        const transcript = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "/aidlc config set guard.state-transition off" },
          { kind: "bash", command: `${entry} next config set guard.state-transition off` },
          {
            kind: "bash",
            id: "config-call",
            command: "bun .claude/tools/aidlc.ts engine config set guard.state-transition off",
          },
          { kind: "result", id: "config-call", output: "guard.state-transition = off" },
          { kind: "text" },
        ]);
        const result = runHook(
          proj,
          JSON.stringify({ stop_hook_active: false, transcript_path: transcript }),
          "run-stage",
        );
        expect(result.rc, `${format}: ${entry}`).toBe(0);
        expect(result.out, `${format}: ${entry}`).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  const policyNext = "bun .claude/tools/aidlc.ts engine orchestrate next --guard-policy relaxed";
  const configSet = "bun .claude/tools/aidlc.ts engine config set guard-policy relaxed";
  const refusedLowering =
    "Setting Guard Policy relaxed lowers fences, which is the person's call. No reply from the person has arrived since the last decision: run it when they ask for it.";
  const workflowNext = "bun .claude/tools/aidlc.ts engine orchestrate next";
  const bashStartupDiagnostic = "bash.exe: warning: could not find /tmp, please create!";
  const policyCall: TranscriptEntry = { kind: "bash", id: "policy-call", command: policyNext };
  const policyResult = (output: unknown): TranscriptEntry =>
    ({ kind: "result", id: "policy-call", output });
  const directoryPrefix = (proj: string): string =>
    `cd "${proj.replace(/["\\$`]/g, "\\$&")}" && `;

  test("(h) a matched terminal config dispatch allows stopping after its utility refuses the value", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const textArray of [false, true]) {
        const proj = makeProject();
        seedActive(proj);
        const output = terminalConfigDispatch(proj);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "/aidlc --guard-policy relaxed" },
          policyCall,
          policyResult(textArray ? [{ type: "text", text: output }] : output),
          { kind: "bash", id: "config-call", command: configSet },
          { kind: "result", id: "config-call", output: refusedLowering, failed: true },
        ]);
        const result = runHook(proj, JSON.stringify({ transcript_path: tp }), "run-stage");
        expect(result.rc, format).toBe(0);
        expect(result.out, format).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) next refusing a typed level word allows the stop after the reply", () => {
    // Full Suite 36549553601: t-tui-t27 typed `/aidlc --depth extreme`; next
    // refused the word, the conductor reported it, and the Stop hook kept
    // blocking, so the turn ran until the file deadline.
    // Full Suite 38087105892: the agent sent the typed value beside its own
    // `--resume` (`next --resume --depth extreme`); next refused the value the
    // same way, and the Stop hook carried on with the stage, so the agent
    // started it and asked a question nobody ordered.
    const rows: Array<{ typed: string; refused: readonly [string, string] }> = [
      { typed: "--depth extreme", refused: ["--depth", "extreme"] },
      { typed: "--test-strategy Extreme", refused: ["--test-strategy", "Extreme"] },
      { typed: "--review loud", refused: ["--review", "loud"] },
      { typed: "--guard-policy loose", refused: ["--guard-policy", "loose"] },
      { typed: "--resume --depth extreme", refused: ["--depth", "extreme"] },
      { typed: "--depth extreme --resume", refused: ["--depth", "extreme"] },
    ];
    for (const format of ["claude", "codex"] as const) {
      for (const { typed, refused } of rows) {
        const proj = makeProject();
        seedActive(proj);
        const output = refusedModifierDispatch(proj, typed.split(" "), refused);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: `/aidlc ${typed}` },
          { kind: "bash", id: "modifier-call", command: `bun .claude/tools/aidlc.ts engine orchestrate next ${typed}` },
          { kind: "result", id: "modifier-call", output },
          { kind: "text" },
        ]);
        const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
        expect(result.rc, `${format}: ${typed}`).toBe(0);
        expect(result.out, `${format}: ${typed}`).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) typed guard-policy and ceremony switches through next allow the stop after their config result (#1369)", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const { typed, command, reply } of [
        // A setting that turns a check off names the setter with --verbatim (the step prints its output as it is).
        { typed: "--guard-policy relaxed", command: "config set guard-policy relaxed --verbatim", reply: "Guard Policy is already relaxed (set by you)" },
        { typed: "--change-control Relaxed", command: "config set guard-policy relaxed --verbatim", reply: "Guard Policy set to relaxed" },
        { typed: "--depth minimal --summary-confirmation off", command: "config set depth minimal --summary-confirmation off --verbatim", reply: "Depth set to Minimal" },
        // next names a level word lowercased, whatever case the person typed.
        { typed: "--review Advisory --depth Standard", command: "config set depth standard --review advisory", reply: "Depth set to Standard" },
      ]) {
        const proj = makeProject();
        seedActive(proj);
        const output = terminalModifierDispatch(proj, typed.split(" "), command);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: `/aidlc ${typed}` },
          { kind: "bash", id: "modifier-call", command: `bun .claude/tools/aidlc.ts engine orchestrate next ${typed}` },
          { kind: "result", id: "modifier-call", output },
          { kind: "bash", id: "config-call", command: `bun .claude/tools/aidlc.ts engine ${command}` },
          { kind: "result", id: "config-call", output: reply },
          { kind: "text" },
        ]);
        const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
        expect(result.rc, `${format}: ${typed}`).toBe(0);
        expect(result.out, `${format}: ${typed}`).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) a scope change through next allows the stop after its result, so nothing starts until the person asks", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const { typed, command } of [
        { typed: "--scope mvp", command: "scope change --scope mvp" },
        { typed: "--scope mvp --depth Minimal", command: "scope change --scope mvp --depth minimal" },
      ]) {
        const proj = makeProject();
        seedActive(proj);
        const output = terminalModifierDispatch(proj, typed.split(" "), command);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: `/aidlc ${typed}` },
          { kind: "bash", id: "scope-call", command: `bun .claude/tools/aidlc.ts engine orchestrate next ${typed}` },
          { kind: "result", id: "scope-call", output },
          { kind: "bash", id: "change-call", command: `bun .claude/tools/aidlc.ts engine ${command}` },
          { kind: "result", id: "change-call", output: "Switched to mvp: 22 stages (7 done), 19 approval gates." },
          { kind: "text" },
        ]);
        const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
        expect(result.rc, `${format}: ${typed}`).toBe(0);
        expect(result.out, `${format}: ${typed}`).toBe("");
      }
    }
    // A print naming another scope proves nothing, so the stop is still blocked.
    const proj = makeProject();
    seedActive(proj);
    const output = terminalModifierDispatch(proj, ["--scope", "poc"], "scope change --scope poc", false);
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "/aidlc --scope mvp" },
      { kind: "bash", id: "scope-call", command: "bun .claude/tools/aidlc.ts engine orchestrate next --scope mvp" },
      { kind: "result", id: "scope-call", output },
      { kind: "text" },
    ]);
    const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
    expect(result.rc).toBe(0);
    expect(JSON.parse(result.out).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) a setting their line did not carry, typed with next, allows the stop after the step that names their message", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const { typed, command, reply } of [
        { typed: "--scope mvp --sensors off", command: "scope change --scope mvp --sensors off", reply: "Switched to mvp: 22 stages (7 done), 19 approval gates." },
        { typed: "--guard.review-freeze off", command: "config set guard.review-freeze off", reply: "Review freeze turned off (set by you)." },
      ]) {
        const proj = makeProject();
        seedActive(proj);
        const named = `${command} --message '<id>'`;
        const output = terminalModifierDispatch(proj, typed.split(" "), named, false);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "switch to mvp and turn the checks off" },
          { kind: "bash", id: "modifier-call", command: `bun .claude/tools/aidlc.ts engine orchestrate next ${typed}` },
          { kind: "result", id: "modifier-call", output },
          { kind: "bash", id: "setter-call", command: `bun .claude/tools/aidlc.ts engine ${command} --message 0a1b2c3d` },
          { kind: "result", id: "setter-call", output: reply },
          { kind: "text" },
        ]);
        const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
        expect(result.rc, `${format}: ${typed}`).toBe(0);
        expect(result.out, `${format}: ${typed}`).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) a guard-policy next whose print names a different value still blocks (#1369)", () => {
    const proj = makeProject();
    seedActive(proj);
    const output = terminalModifierDispatch(proj, ["--guard-policy", "strict"], "config set guard-policy strict", false);
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "/aidlc --guard-policy relaxed" },
      { kind: "bash", id: "modifier-call", command: "bun .claude/tools/aidlc.ts engine orchestrate next --guard-policy relaxed" },
      { kind: "result", id: "modifier-call", output },
      { kind: "text" },
    ]);
    const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }), "run-stage");
    expect(result.rc).toBe(0);
    expect(JSON.parse(result.out).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) one literal cd preserves terminal config correlation and leaves workflow bytes unchanged", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const textArray of [false, true]) {
        const proj = makeProject();
        seedActive(proj);
        const output = terminalConfigDispatch(proj);
        const before = readFileSync(seededStateFile(proj), "utf-8");
        const artifact = join(seededRecordDir(proj), "unchanged-artifact.md");
        writeFileSync(artifact, "preserve this artifact\n");
        const prefix = directoryPrefix(proj);
        const tp = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "/aidlc --guard-policy relaxed" },
          { kind: "bash", id: "policy-call", command: prefix + policyNext },
          policyResult(textArray ? [{ type: "text", text: output }] : output),
          { kind: "bash", id: "config-call", command: prefix + configSet },
          { kind: "result", id: "config-call", output: refusedLowering, failed: true },
          { kind: "text" },
        ]);
        const result = runHook(proj, JSON.stringify({ transcript_path: tp }), "run-stage");
        expect(result.rc, format).toBe(0);
        expect(result.out, format).toBe("");
        expect(readFileSync(seededStateFile(proj), "utf-8"), format).toBe(before);
        expect(readFileSync(artifact, "utf-8"), format).toBe("preserve this artifact\n");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Native T27 carried a literal quoted Windows cd, successful next -> terminal
  // print, then a real config refusal. Each transcript/prelude variant owns its
  // fixture and deadline; twelve independent CLI sequences need not share 30s.
  for (const diagnostic of ["", `${bashStartupDiagnostic}\n`, `${bashStartupDiagnostic}\r\n`]) {
    for (const format of ["claude", "codex"] as const) {
      for (const textArray of [false, true]) {
        const prelude = diagnostic === "" ? "none" : diagnostic.includes("\r") ? "CRLF" : "LF";
        test(`(h) a native Windows Bash diagnostic preserves a completed config refusal (${format}, ${prelude}, text-array=${textArray})`, () => {
          const proj = makeProject();
          const nativePrefix = process.platform === "win32"
            ? `cd '${proj}' && `
            : directoryPrefix(proj);
          seedActive(proj, "feasibility");
          const output = terminalConfigDispatch(proj).trim();
          const before = readFileSync(seededStateFile(proj), "utf8");
          const artifact = join(seededRecordDir(proj), "existing-feasibility.md");
          writeFileSync(artifact, "preserve the existing feasibility work\n");
          // Memory holding strict makes the real setter refuse the lowering
          // whatever presence bypass the fixture profile grants.
          const memory = join(proj, "aidlc", "spaces", "default", "memory");
          mkdirSync(memory, { recursive: true });
          writeFileSync(join(memory, "org.md"), "# Org\n\n## Guard Policy\n\nMode: strict\n");
          const refusal = spawnSync(BUN, [
            join(dirname(UTILITY_TS), "aidlc.ts"),
            "engine", "config", "set", "guard-policy", "relaxed", "--project-dir", proj,
          ], { cwd: proj, encoding: "utf8", env: process.env });
          const refusalOutput = `${refusal.stdout ?? ""}${refusal.stderr ?? ""}`.trim();
          expect(refusal.status, refusalOutput).toBe(1);
          expect(JSON.parse(refusalOutput).error).toContain("org.md");
          const tp = seedTranscriptEntries(proj, format, [
            { kind: "human", text: "<command-message>aidlc</command-message>\n<command-name>/aidlc</command-name>\n<command-args>--guard-policy relaxed</command-args>" },
            { kind: "bash", id: "policy-call", command: nativePrefix + policyNext },
            policyResult(textArray
              ? [{ type: "text", text: diagnostic }, { type: "text", text: output }]
              : diagnostic + output),
            { kind: "bash", id: "config-call", command: nativePrefix + configSet },
            { kind: "result", id: "config-call", output: `Exit code 1\n${diagnostic}${refusalOutput}`, failed: true },
            { kind: "text" },
          ]);
          const result = runHook(proj, JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
            "load-steering", "", "", "feasibility");
          expect(result.rc, format).toBe(0);
          expect(result.out, `${format}: ${JSON.stringify(diagnostic)}`).toBe("");
          expect(readFileSync(seededStateFile(proj), "utf8")).toBe(before);
          expect(readFileSync(artifact, "utf8")).toBe("preserve the existing feasibility work\n");
        }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
      }
    }
  }

  const configProofCases: Array<{
    label: string;
    entries: (output: string) => TranscriptEntry[];
  }> = [
    { label: "missing result", entries: () => [policyCall] },
    { label: "mismatched result ID", entries: (output) => [policyCall, { kind: "result", id: "other-call", output }] },
    { label: "malformed result", entries: () => [policyCall, policyResult("{broken")] },
    { label: "real workflow result", entries: () => [policyCall, policyResult(JSON.stringify({ kind: "run-stage", stage: "intent-capture" }))] },
    { label: "nonterminal print", entries: (output) => [policyCall, policyResult(JSON.stringify({ ...JSON.parse(output), continue: true }))] },
    { label: "different config operation", entries: (output) => [policyCall, policyResult(output.replace("guard-policy relaxed", "guard-policy strict"))] },
    { label: "failed dispatch", entries: (output) => [policyCall, { kind: "result", id: "policy-call", output, failed: true }] },
    { label: "failed dispatch with startup diagnostic", entries: (output) => [policyCall, { kind: "result", id: "policy-call", output: `${bashStartupDiagnostic}\n${output}`, failed: true }] },
    { label: "arbitrary prose before terminal JSON", entries: (output) => [policyCall, policyResult(`Diagnostic example follows:\n${output}`)] },
    { label: "startup diagnostic after terminal JSON", entries: (output) => [policyCall, policyResult(`${output}\n${bashStartupDiagnostic}`)] },
    { label: "startup diagnostic before a real workflow result", entries: () => [policyCall, policyResult(`${bashStartupDiagnostic}\n${JSON.stringify({ kind: "run-stage", stage: "feasibility" })}`)] },
    { label: "startup diagnostic with concatenated directives", entries: (output) => [policyCall, policyResult(`${bashStartupDiagnostic}\n${output}${JSON.stringify({ kind: "run-stage", stage: "feasibility" })}`)] },
    {
      label: "terminal config diagnostic cannot erase an erroring workflow call",
      entries: (output) => [
        policyCall, policyResult(`${bashStartupDiagnostic}\n${output}`),
        { kind: "bash", id: "workflow-call", command: workflowNext },
        { kind: "result", id: "workflow-call", output: '{"error":"fixture workflow failure"}', failed: true },
      ],
    },
    { label: "bare workflow next", entries: (output) => [{ kind: "bash", id: "policy-call", command: workflowNext }, policyResult(output)] },
    { label: "escaped engine name without result", entries: () => [{ kind: "bash", id: "policy-call", command: String.raw`ai\dlc next` }] },
    { label: "escaped engine name with unrelated terminal result", entries: (output) => [{ kind: "bash", id: "policy-call", command: String.raw`ai\dlc next` }, policyResult(output)] },
    { label: "chained workflow call", entries: (output) => [{ kind: "bash", id: "policy-call", command: `${policyNext} && ${workflowNext}` }, policyResult(output)] },
    { label: "dynamic directory selection", entries: (output) => [{ kind: "bash", id: "policy-call", command: `cd "$(pwd)" && ${policyNext}` }, policyResult(output)] },
    { label: "NBSP is not an argument separator", entries: (output) => [{ kind: "bash", id: "policy-call", command: policyNext.replace("--guard-policy relaxed", "--guard-policy\u00a0relaxed") }, policyResult(output)] },
    { label: "backslash-LF is not literal whitespace", entries: (output) => [{ kind: "bash", id: "policy-call", command: policyNext.replace("relaxed", "re\\\nlaxed") }, policyResult(output)] },
    { label: "opaque wrapper", entries: (output) => [{ kind: "bash", id: "policy-call", command: `sh -c '${workflowNext}' aidlc next --guard-policy relaxed` }, policyResult(output)] },
    { label: "another engaged row", entries: (output) => [policyCall, policyResult(output), { kind: "bash", id: "workflow-call", command: workflowNext }] },
    {
      label: "parallel workflow call in the same assistant row",
      entries: (output) => [
        { kind: "bashBatch", calls: [{ id: "policy-call", command: policyNext }, { id: "workflow-call", command: workflowNext }] },
        policyResult(output),
      ],
    },
    {
      label: "earlier workflow call in the same assistant row",
      entries: (output) => [
        { kind: "bashBatch", calls: [{ id: "workflow-call", command: workflowNext }, { id: "policy-call", command: policyNext }] },
        policyResult(output),
      ],
    },
    { label: "duplicate tool-use ID", entries: (output) => [policyCall, policyCall, policyResult(output)] },
    { label: "duplicate result ID", entries: (output) => [policyCall, policyResult(output), policyResult(output)] },
    { label: "result preceding its call", entries: (output) => [policyResult(output), policyCall] },
    {
      label: "result from an earlier human turn",
      entries: (output) => [
        { kind: "bash", id: "old-call", command: policyNext },
        { kind: "human", text: "continue this workflow" },
        policyCall,
        { kind: "result", id: "old-call", output },
      ],
    },
  ];
  for (const scenario of configProofCases) {
    test(`(h) terminal config proof stays conservative: ${scenario.label}`, () => {
      for (const format of ["claude", "codex"] as const) {
        for (const withDirectory of [false, true]) {
          const proj = makeProject();
          seedActive(proj);
          const output = terminalConfigDispatch(proj);
          const entries = scenario.entries(output).map((entry): TranscriptEntry => {
            if (!withDirectory) return entry;
            if (entry.kind === "bash") return { ...entry, command: directoryPrefix(proj) + entry.command };
            if (entry.kind === "bashBatch") return {
              ...entry,
              calls: entry.calls.map((call) => ({ ...call, command: directoryPrefix(proj) + call.command })),
            };
            return entry;
          });
          const tp = seedTranscriptEntries(proj, format, [
            { kind: "human", text: "/aidlc --guard-policy relaxed" },
            ...entries,
          ]);
          const result = runHook(proj, JSON.stringify({ transcript_path: tp }), "run-stage");
          expect(result.rc, format).toBe(0);
          expect(JSON.parse(result.out).decision, format).toBe("block");
        }
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("(h) chat + `aidlc-utility status` after the human prompt allows the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // aidlc-utility names neither aidlc-orchestrate nor aidlc-state, so
    // isEngineToolCall returns false at its first gate: not engagement.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "show me the workflow status" },
      { kind: "bash", command: "bun .claude/tools/aidlc-utility.ts status" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) workspace navigation ends without starting the pending workflow", () => {
    for (const format of ["claude", "codex"] as const) {
      for (const entry of [
        "aidlc engine orchestrate",
        "bun .claude/tools/aidlc.ts engine orchestrate",
        "bun .claude/tools/aidlc-orchestrate.ts",
      ]) {
        const proj = makeProject();
        seedActive(proj, "intent-capture");
        const transcript = seedTranscriptEntries(proj, format, [
          { kind: "human", text: "/aidlc space-create teamB" },
          { kind: "bash", command: `${entry} next space-create teamB` },
          { kind: "bash", command: "bun .claude/tools/aidlc.ts engine space create teamB" },
          { kind: "text" },
        ]);
        const result = runHook(
          proj,
          JSON.stringify({ stop_hook_active: false, transcript_path: transcript }),
          "run-stage",
        );
        expect(result.rc, result.out).toBe(0);
        expect(result.out).toBe("");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) chat + `aidlc-orchestrate --doctor` / `--help` / `--version` each allow the stop", () => {
    for (const flag of ["--doctor", "--help", "--version"]) {
      const proj = makeProject(); // fresh per flag: counter starts at 0
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, "claude", [
        { kind: "human", text: "is the workflow healthy?" },
        { kind: "bash", command: `bun .claude/tools/aidlc-orchestrate.ts ${flag}` },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc).toBe(0);
      expect(r.out).toBe(""); // each read-only flag stays conversational
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // --- (h.1) loop-advancing / mutating calls are engagement (BLOCK) ---
  test("(h) engaged: bare `aidlc-orchestrate next` after the human prompt BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // A bare `next` (no read-only flag) fetches the next directive to act on;
    // that IS engagement, so a conductor that ran it then bailed must be nudged.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "continue" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) engaged: `aidlc-orchestrate report --stage x --result approved` BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "looks good, proceed" },
      {
        kind: "bash",
        command:
          "bun .claude/tools/aidlc-orchestrate.ts report --stage requirements-analysis --result approved",
      },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) engaged: `aidlc-state approve foo` BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "approve it" },
      { kind: "bash", command: "bun .claude/tools/aidlc-state.ts approve foo" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // --- (h.2) the hook's own re-prompt is excluded from "genuine human prompt" ---
  test("(h) isMeta exclusion: an isMeta 'Stop hook feedback:' re-prompt does NOT reset the human anchor; engine call after the REAL prompt still BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The REAL human prompt is "continue"; the conductor engaged the engine
    // (bare next), produced text, then the hook injected its OWN re-prompt as a
    // type:"user" isMeta entry, then the conductor ran the engine again. The
    // classifier MUST skip the isMeta entry rather than treat it as the latest
    // human prompt: the genuine anchor stays at "continue", and an engine call
    // (bare next) appears after it, so the turn is NOT conversational -> BLOCK.
    // Were the isMeta entry counted as the human prompt, the anchor would move
    // past the first next and the engaged run could be misread as chat.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "continue" },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
      { kind: "text" },
      { kind: "meta", text: "Stop hook feedback: The AIDLC workflow has a pending step." },
      { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) no isMeta: a user entry is the person's whatever its words, so one that reads 'Stop hook feedback:' answered with text only -> ALLOW", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // No isMeta flag this time. The human prompt is "explain X", answered with
    // TEXT only (no engine call). A later type:"user" entry whose content starts
    // "Stop hook feedback:" is not marked as the hook's, so it is the person's
    // and the newest prompt; it too was answered with text only -> conversational.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "explain what this stage does" },
      { kind: "text" },
      { kind: "userText", text: "Stop hook feedback: The AIDLC workflow has a pending step." },
      { kind: "text" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed: the unmarked entry is the person's, answered with text
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // --- (h) Codex-format equivalents (read-only ALLOW + bare-next BLOCK) ---
  test("(h) Codex: chat + read-only `aidlc-orchestrate next --status` allows the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The codex reader routes the function_call arguments through isEngineToolCall
    // too (aidlc-continue-workflow.ts), so the read-only exemption holds across formats.
    const tp = seedTranscriptEntries(proj, "codex", [
      { kind: "human", text: "what stage am I on?" },
      { kind: "bash", command: "bun .codex/tools/aidlc-orchestrate.ts next --status" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex: engaged bare `aidlc-orchestrate next` BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const tp = seedTranscriptEntries(proj, "codex", [
      { kind: "human", text: "continue" },
      { kind: "bash", command: "bun .codex/tools/aidlc-orchestrate.ts next" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Codex 0.160 names its shell call exec_command and carries the command
  // under `cmd`; the Stop hook must read it as the shell call it is.
  const codexStop = (proj: string, entries: TranscriptEntry[]) => runHook(
    proj,
    JSON.stringify({ stop_hook_active: false, transcript_path: seedTranscriptEntries(proj, "codex", entries) }),
    "run-stage",
  );

  test("(h) Codex 0.160: an exec_command `next` after the prompt BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = codexStop(proj, [
      { kind: "human", text: "Run AI-DLC's next step and tell me in one line what it asks for." },
      { kind: "exec", id: "call_next", cmd: "bun .codex/tools/aidlc.ts engine orchestrate next" },
      {
        kind: "result",
        id: "call_next",
        output: "Chunk ID: 8964f2\nWall time: 1.1062 seconds\nProcess exited with code 0\nOutput:\n{\"kind\":\"run-stage\"}",
      },
      { kind: "text" },
    ]);
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out || "{}") as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex 0.160: an exec_command `aidlc-state approve` BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = codexStop(proj, [
      { kind: "human", text: "approve" },
      { kind: "exec", cmd: "bun .codex/tools/aidlc-state.ts approve requirements-analysis" },
    ]);
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out || "{}") as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex 0.160: an exec_command read-only `next --status` allows the stop", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = codexStop(proj, [
      { kind: "human", text: "where is this run?" },
      { kind: "exec", cmd: "bun .codex/tools/aidlc.ts engine orchestrate next --status" },
      { kind: "text" },
    ]);
    expect(r.rc).toBe(0);
    expect(r.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex: an older local_shell_call `next` still BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = codexStop(proj, [
      { kind: "human", text: "continue" },
      { kind: "localShell", argv: ["bash", "-lc", "bun .codex/tools/aidlc-orchestrate.ts next"] },
    ]);
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out || "{}") as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A helper the turn handed work and left running (#3977). Codex starts no
  // turn when a helper finishes, so a turn that ends after spawn_agent or
  // followup_task, with no wait_agent and no answer back, leaves the work
  // stuck where the screen says it is running. In a run the person drives it
  // is carried on, bounded by the same cap; every other attended stop ends.
  const attendedCodexStop = (proj: string, entries: TranscriptEntry[], active = false) => runHook(
    proj,
    JSON.stringify({ stop_hook_active: active, transcript_path: seedTranscriptEntries(proj, "codex", entries) }),
    "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" },
  );
  const carriedOn = (out: string) => (JSON.parse(out || "{}") as { decision?: string; reason?: string });

  test("(h) Codex, attended: a continue turn that only started a helper and did not wait is carried on", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = attendedCodexStop(proj, [
      { kind: "human", text: "continue" },
      { kind: "helper", name: "spawn_agent", id: "call_spawn" },
      { kind: "result", id: "call_spawn", output: "{\"task_name\":\"/root/scan\"}" },
      { kind: "text" },
    ]);
    expect(r.rc, r.diagnostic).toBe(0);
    expect(carriedOn(r.out)).toEqual({ decision: "block", reason: "AI-DLC is carrying on with Requirements Analysis." });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: an engine call, then a helper started and not waited for, is carried on", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = attendedCodexStop(proj, [
      { kind: "human", text: "1" },
      { kind: "exec", id: "call_next", cmd: "bun .codex/tools/aidlc.ts engine orchestrate next" },
      { kind: "result", id: "call_next", output: "Process exited with code 0\nOutput:\n{\"kind\":\"run-stage\"}" },
      { kind: "helper", name: "spawn_agent" },
      { kind: "text" },
    ]);
    expect(carriedOn(r.out).decision, r.diagnostic).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: work handed to a helper after an earlier wait is carried on", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = attendedCodexStop(proj, [
      { kind: "human", text: "continue" },
      { kind: "helper", name: "spawn_agent" },
      { kind: "helper", name: "wait_agent" },
      { kind: "helper", name: "followup_task" },
      { kind: "text" },
    ]);
    expect(carriedOn(r.out).decision, r.diagnostic).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: a helper waited for, or whose answer came back, ends the turn as before", () => {
    for (const after of [{ kind: "helper", name: "wait_agent" }, { kind: "helper", name: "wait" }, { kind: "helperAnswer" }] as TranscriptEntry[]) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const r = attendedCodexStop(proj, [
        { kind: "human", text: "continue" },
        { kind: "helper", name: "spawn_agent" },
        after,
        { kind: "text" },
      ]);
      expect(r.out, `${after.kind} ${r.diagnostic}`).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: a spawn_agent outside Codex's collaboration tools is no hand-off", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const path = seedTranscriptEntries(proj, "codex", [{ kind: "human", text: "continue" }, { kind: "text" }]);
    writeFileSync(path, `${readFileSync(path, "utf-8")}${JSON.stringify({
      type: "response_item",
      payload: { type: "function_call", name: "spawn_agent", namespace: "mcp__their_tools", arguments: "{}", call_id: "call_mcp" },
    })}\n`);
    const r = runHook(
      proj, JSON.stringify({ stop_hook_active: false, transcript_path: path }),
      "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" },
    );
    expect(r.out, r.diagnostic).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: a helper started before the person last wrote does not carry their turn on", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = attendedCodexStop(proj, [
      { kind: "human", text: "continue" },
      { kind: "helper", name: "spawn_agent" },
      { kind: "text" },
      { kind: "human", text: "what does the scan look at?" },
      { kind: "text" },
    ]);
    expect(r.out, r.diagnostic).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Codex, attended: the carry-on is bounded by the cap when the agent ends again without waiting", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const entries: TranscriptEntry[] = [
      { kind: "human", text: "continue" },
      { kind: "helper", name: "spawn_agent" },
      { kind: "text" },
    ];
    expect(carriedOn(attendedCodexStop(proj, entries).out).decision).toBe("block");
    const again = attendedCodexStop(proj, [...entries, { kind: "userText", text: '<hook_prompt hook_run_id="stop:1">AI-DLC is carrying on with Requirements Analysis.</hook_prompt>' }, { kind: "text" }], true);
    expect(again.out, again.diagnostic).toBe("");
    const trace = readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");
    expect(trace).toContain("recursion guard released the stop (no-progress block cap 2 reached; stop_hook_active=true)");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(h) Claude, attended: a Task started with no answer back ends the turn as before", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: seedTranscriptEntries(proj, "claude", [
        { kind: "human", text: "continue" },
        { kind: "helper", name: "spawn_agent", id: "toolu_task" },
        { kind: "text" },
      ]) }),
      "run-stage", "", "", "requirements-analysis", "", false, { AIDLC_UNATTENDED: "0" },
    );
    expect(r.out, r.diagnostic).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // =========================================================================
  // (i) CLASSIFIER-LEAK REGRESSIONS (commit e9b6e48). Precision fixes to
  // isEngineToolCall (aidlc-continue-workflow.ts) / isEngineEngagementSegment,
  // closing 'wrong-allow' leaks an adversarial
  // review of the tier-3 conversational carve-out found. They could let an
  // engine-engaged turn be misread as chat (ALLOW) when it should BLOCK:
  //
  //   1. PRECEDENCE - a command is split on shell separators (&& || ; | newline)
  //      and each segment judged on its own (aidlc-continue-workflow.ts). A read-only flag
  //      (--status/--doctor/--help/--version) now exempts ONLY the segment it
  //      appears in, so a chained `... --status && aidlc-orchestrate report ...`,
  //      or a `report --reason '...--status...'` whose --status is inside an
  //      argument, is ENGAGEMENT (BLOCK), not exempt.
  //   2. MISSED COMMANDS - aidlc-jump / aidlc-bolt / aidlc-swarm (conductor-run,
  //      state-mutating) and aidlc-state skip/reject/revise/resume now count as
  //      engagement; an unrecognised aidlc-* verb fails TOWARD
  //      engagement (BLOCK). A read-only `aidlc-bolt --help` stays chat (ALLOW).
  //   3. WHO SPOKE LAST - the hook's own re-prompt is known only by the host's
  //      mark (Claude's isMeta, Codex's Stop wrapper), never by its words. An
  //      entry with no mark is the person's whatever it says, so the raw-body
  //      cases below ALLOW when it was answered with no engine call.
  //
  // Each BLOCK-expecting case uses a FRESH makeProject() (the interactive cap is
  // 2; a reused project's counter would release on the 2nd no-progress call and
  // mask a real BLOCK - see the (a)/(h) pattern).
  // =========================================================================

  // --- (i.1) PRECEDENCE: per-segment judgement of chained / argument-embedded flags ---
  test("(i) chained `aidlc-utility --status && aidlc-orchestrate report` after the human prompt BLOCKS (per-segment precedence)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The read-only --status is in the FIRST segment (aidlc-utility, not even an
    // engine verb); the SECOND segment runs a mutating `report`. Pre-fix the
    // line-level --status wrongly exempted the whole chain; now each segment is
    // judged on its own, so the report segment is engagement -> BLOCK.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "looks fine" },
      {
        kind: "bash",
        command:
          "bun .claude/tools/aidlc-utility.ts --status && bun .claude/tools/aidlc-orchestrate.ts report --stage requirements-analysis --result approved",
      },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(i) `aidlc-orchestrate report --reason \"checked --status earlier\"` BLOCKS (flag inside an argument is not an exemption)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The --status token only appears INSIDE the --reason argument of a single
    // `report` segment. Pre-fix the line-level scan saw --status and exempted the
    // turn; now the lone segment carries `report` (advancing) -> engagement -> BLOCK.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "proceed" },
      {
        kind: "bash",
        command:
          'bun .claude/tools/aidlc-orchestrate.ts report --stage requirements-analysis --result approved --reason "checked --status earlier"',
      },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // --- (i.2) MISSED COMMANDS: jump / state-skip count as engagement; bolt --help does not ---
  test("(i) engaged: `aidlc-jump.ts execute domain-design` after the human prompt BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // aidlc-jump moves the pointer (state-mutating); pre-fix it was not in the
    // engagement set, so a jump-then-bail was misread as chat. Now it BLOCKS.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "jump ahead" },
      { kind: "bash", command: "bun .claude/tools/aidlc-jump.ts execute domain-design" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(i) engaged: `aidlc-state.ts skip foo` after the human prompt BLOCKS", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // skip is a state-mutating aidlc-state verb newly recognised as engagement
    // (aidlc-continue-workflow.ts); a skip-then-bail must be nudged.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "skip this one" },
      { kind: "bash", command: "bun .claude/tools/aidlc-state.ts skip foo" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(i) read-only `aidlc-bolt.ts --help` after a chat prompt allows the stop (read-only verb is not engagement)", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    // The complement to the engagement cases: aidlc-bolt is in the engagement
    // set, but a read-only --help on it is NOT engagement (aidlc-continue-workflow.ts), so
    // a chatting human who asked about bolt and got --help stays conversational.
    const tp = seedTranscriptEntries(proj, "claude", [
      { kind: "human", text: "how does bolt work?" },
      { kind: "bash", command: "bun .claude/tools/aidlc-bolt.ts --help" },
    ]);
    const r = runHook(
      proj,
      JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
      "run-stage",
    );
    expect(r.rc).toBe(0);
    expect(r.out).toBe(""); // allowed: read-only --help is not engagement
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // --- (i.3) RAW CONTINUATION: the hook's words with no host mark are the person's ---
  // A turn that engaged the engine (bare `next` after the real "continue") whose
  // LAST user entry carries the hook's words but no mark of the host's (no
  // isMeta, no Codex Stop wrapper) is the person's newest prompt, answered with
  // no engine call: ALLOW. The two earlier wordings and the hook's own current
  // one-line reason.
  const RAW_NUDGE =
    "The AIDLC workflow has a pending step (a run-stage directive). " +
    "You have not finished the workflow loop yet. Run `bun .claude/tools/aidlc-orchestrate.ts next`, " +
    "do what the step it prints asks, then report.";
  const RAW_NUDGE_LONG =
    'The AI-DLC workflow is not finished (current stage "requirements-analysis"). ' +
    "If you just asked the person a question and are waiting for the answer, run " +
    '`bun .claude/tools/aidlc.ts engine log decision --stage requirements-analysis --decision "<the question>" --options "<the choices>"`, ' +
    "and end your turn without asking it again. Otherwise run `bun .claude/tools/aidlc-orchestrate.ts next`, " +
    "do what the step it prints asks, then report. Never mark a stage done or approved just to end the turn, " +
    "and tell the person nothing about this note.";
  const rawNudges = (): string[] => {
    const source = makeProject();
    seedActive(source, "requirements-analysis");
    const current = runHook(source, '{"stop_hook_active":false}', "run-stage");
    // The one-line note with its command, which the hook wrote before.
    const commandNote = "Requirements Analysis is not finished yet. Next: `bun .claude/tools/aidlc-orchestrate.ts next`.";
    return [RAW_NUDGE, RAW_NUDGE_LONG, commandNote, (JSON.parse(current.out) as { reason: string }).reason];
  };

  test("(i) Codex: the error reason inside Codex's Stop wrapper is the hook's (BLOCKS); the same words unwrapped are the person's (ALLOWS)", () => {
    const diagnosticProject = makeProject();
    seedActive(diagnosticProject, "requirements-analysis");
    const diagnostic = runHook(
      diagnosticProject,
      '{"session_id":"error-feedback-source","stop_hook_active":false}',
      "error",
      "",
      "",
      "requirements-analysis",
      "",
      false,
      { MOCK_MESSAGE: "source diagnostic for transcript classification" },
    );
    const reason = (JSON.parse(diagnostic.out) as { reason: string }).reason;
    // Codex 0.160 keeps a Stop reason as <hook_prompt hook_run_id="stop:...">, with < > & escaped.
    const wrapped = `<hook_prompt hook_run_id="stop:7:/repo/.codex/hooks.json">${
      reason.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    }</hook_prompt>`;

    for (const [text, decision] of [[wrapped, "block"], [reason, undefined]] as const) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, "codex", [
        { kind: "human", text: "continue" },
        { kind: "bash", command: "bun .codex/tools/aidlc-orchestrate.ts next" },
        { kind: "userText", text },
      ]);
      const stopped = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(stopped.rc).toBe(0);
      expect((JSON.parse(stopped.out || "{}") as { decision?: string }).decision, text).toBe(decision);
    }
  }, 30000);

  test("(i) Claude: a user entry Claude Code did not mark (no isMeta) is the person's whatever its words; answered with no engine call it ALLOWS", () => {
    // Genuine human prompt "continue"; conductor ran the engine (bare next);
    // then a user entry with the hook's words and no isMeta. Only the host's
    // mark tells its own entries from the person's, so this one is theirs and
    // the turn after it touched no engine -> conversational -> ALLOW.
    for (const nudge of rawNudges()) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, "claude", [
        { kind: "human", text: "continue" },
        { kind: "bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" },
        { kind: "userText", text: nudge },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc).toBe(0);
      expect(r.out, nudge).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(i) Codex: a user message with the hook's words and no wrapper of Codex's is the person's; answered with no engine call it ALLOWS", () => {
    // Only Codex's own Stop wrapper marks a message as the hook's (t149 1e).
    for (const nudge of rawNudges()) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const tp = seedTranscriptEntries(proj, "codex", [
        { kind: "human", text: "continue" },
        { kind: "bash", command: "bun .codex/tools/aidlc-orchestrate.ts next" },
        { kind: "userText", text: nudge },
      ]);
      const r = runHook(
        proj,
        JSON.stringify({ stop_hook_active: false, transcript_path: tp }),
        "run-stage",
      );
      expect(r.rc).toBe(0);
      expect(r.out, nudge).toBe("");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(j) a supplied Copilot directive preserves done, parked, ask, approval/revision, and inverse safeguards", () => {
    for (const kind of ["done", "parked", "ask"] as const) {
      const proj = makeProject();
      seedActive(proj);
      seedCopilotDirective(proj, kind);
      expect(runCopilotStop(proj).out, kind).toBe("");
    }
    const run = makeProject();
    seedActive(run);
    seedCopilotDirective(run);
    expect((JSON.parse(runCopilotStop(run).out) as { decision?: string }).decision).toBe("block");

    const autonomousPark = makeProject();
    seedInProgressWithQuestions(autonomousPark, { autonomy: "autonomous" });
    seedCopilotDirective(autonomousPark, "parked");
    expect((JSON.parse(runCopilotStop(autonomousPark, "8").out) as { decision?: string }).decision).toBe("block");

    for (const state of ["?", "R"] as const) {
      const proj = makeProject();
      seedActiveWithCheckbox(proj, state);
      seedCopilotDirective(proj);
      expect(runCopilotStop(proj).out, state).toBe("");
    }
    const inProgress = makeProject();
    seedActiveWithCheckbox(inProgress, "-");
    seedCopilotDirective(inProgress);
    expect((JSON.parse(runCopilotStop(inProgress).out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(j) a retained Copilot error carries its message and is delivered once", () => {
    const proj = makeProject();
    seedActive(proj);
    const message = "Copilot retained this exact engine diagnostic.";
    seedCopilotDirective(proj, "error", undefined, message);
    const first = runCopilotStop(proj);
    const parsed = JSON.parse(first.out) as {
      decision?: string;
      reason?: string;
    };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain(message);
    expect(parsed.reason).not.toMatch(/\breport\b/i);
    expect(parsed.reason).not.toMatch(/repeat until/i);
    expect(runCopilotStop(proj).out).toBe("");
  }, 30000);

  test("(j) a supplied Copilot directive preserves pending question, decision, compose, and every inverse", () => {
    for (const [answer, allowed] of [["", true], ["resolved", false]] as const) {
      const proj = makeProject();
      seedInProgressWithQuestions(proj, { questions: `# Question\n[Answer]: ${answer}\n` });
      seedCopilotDirective(proj);
      const stopped = runCopilotStop(proj).out;
      expect(stopped === "", answer || "blank").toBe(allowed);
    }
    for (const [answered, allowed] of [[false, true], [true, false]] as const) {
      const proj = makeProject();
      seedInProgressWithQuestions(proj);
      seedInteractionAudit(proj, [
        { event: "STAGE_STARTED", stage: "requirements-analysis" },
        { event: "DECISION_RECORDED", stage: "requirements-analysis" },
        ...(answered ? [{ event: "QUESTION_ANSWERED" as const, stage: "requirements-analysis" }] : []),
      ]);
      seedCopilotDirective(proj);
      expect(runCopilotStop(proj).out === "", String(answered)).toBe(allowed);
    }
    // The engine's open compose question is the step on record.
    for (const pending of [true, false]) {
      const proj = makeProject();
      seedInProgressWithQuestions(proj);
      seedCopilotDirective(proj);
      if (pending) {
        rewriteCopilotMarker(proj, (marker) => {
          marker.kind = "ask";
          marker.ask_type = "compose";
        });
      }
      expect(runCopilotStop(proj).out === "", String(pending)).toBe(pending);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(j) supplied conversational evidence is consume-once, lets an autonomous run's person go too, and is bounded in the marker transaction", () => {
    const chat = makeProject();
    seedActive(chat);
    seedCopilotDirective(chat);
    rewriteCopilotMarker(chat, (marker) => {
      marker.event_sequence = 2;
      marker.human_sequence = 2;
      marker.engine_sequence = 1;
    });
    expect(runCopilotStop(chat).out).toBe("");
    expect((JSON.parse(runCopilotStop(chat).out) as { decision?: string }).decision).toBe("block");

    const inverse = makeProject();
    seedActive(inverse);
    seedCopilotDirective(inverse);
    rewriteCopilotMarker(inverse, (marker) => {
      marker.event_sequence = 2;
      marker.human_sequence = 1;
      marker.engine_sequence = 2;
    });
    expect((JSON.parse(runCopilotStop(inverse).out) as { decision?: string }).decision).toBe("block");

    // Under autonomous Construction the person's newer turn reads the same: they
    // are present, so the turn ends (consume-once as above: the second stop blocks).
    const autonomous = makeProject();
    seedInProgressWithQuestions(autonomous, { autonomy: "autonomous" });
    seedCopilotDirective(autonomous);
    rewriteCopilotMarker(autonomous, (marker) => {
      marker.event_sequence = 2;
      marker.human_sequence = 2;
      marker.engine_sequence = 1;
    });
    expect(runCopilotStop(autonomous, "8", { AIDLC_UNATTENDED: "0" }).out).toBe("");
    expect((JSON.parse(runCopilotStop(autonomous, "8", { AIDLC_UNATTENDED: "0" }).out) as { decision?: string }).decision).toBe("block");

    const bounded = makeProject();
    seedActive(bounded);
    seedCopilotDirective(bounded);
    expect((JSON.parse(runCopilotStop(bounded).out) as { decision?: string }).decision).toBe("block");
    expect(runCopilotStop(bounded).out).toBe("");
    const persisted = JSON.parse(readFileSync(join(seededRecordDir(bounded), ".aidlc-engine/active-directive.json"), "utf-8")) as { stop_count?: number };
    expect(persisted.stop_count).toBe(2);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(j) active-directive contention is fail-open and never reported as foreign ownership", () => {
    const proj = makeProject();
    seedActive(proj);
    seedCopilotDirective(proj);
    const markerPath = join(seededRecordDir(proj), ".aidlc-engine/active-directive.json");
    const before = readFileSync(markerPath, "utf-8");
    const lockDir = join(seededRecordDir(proj), ".aidlc-engine/active-directive.lock");
    const token = randomUUID();
    mkdirSync(join(lockDir, token), { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: process.pid,
      startedAtMs: Math.floor(performance.timeOrigin + performance.now()),
      reapLiveOwnerAfterStale: true,
      token,
    }));
    // This holder never releases, so exhaustion is certain. Give the unchanged
    // retry loop an explicit contention budget instead of the production
    // backstop, which is as long as this test's process ceiling.
    const stopped = runCopilotStop(proj, "2", { AIDLC_ACTIVE_DIRECTIVE_LOCK_TIMEOUT_MS: "1000" });
    expect(stopped.rc, stopped.diagnostic).toBe(0);
    expect(stopped.out).toBe("");
    expect(readFileSync(markerPath, "utf-8")).toBe(before);
    expect(statSync(lockDir).isDirectory()).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

// (s4) An attended, gated run: a person is there (no AIDLC_UNATTENDED=1) and
// Construction is not autonomous. When none of the carve-outs above finds a
// wait, the record cannot tell a question the agent asked in prose from a
// quit, and the line was wrong for the first (Kiro CLI v3 showed it as the
// agent speaking while it waited), so the turn ends and the person's next
// message carries the work on. The block stays where the work carries on by
// itself; the problem line stays in every run.
describe("t121 (s4) an attended, gated run ends the turn when nothing on record says it waits", () => {
  const ATTENDED = { AIDLC_UNATTENDED: "0" };
  const PENDING = ["run-stage", "load-steering", "dispatch-subagent", "invoke-swarm", "present-gate", "print", "rehydrate"];
  const trace = (proj: string): string =>
    readFileSync(join(seededRecordDir(proj), ".aidlc-engine/hooks-health", "continue-workflow.trace"), "utf-8");

  test("(s4) every tool and every pending step: the turn ends, with a trace line and no block counted", () => {
    for (const tool of ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"]) {
      for (const kind of PENDING) {
        const proj = makeProject();
        seedActive(proj, "requirements-analysis");
        const r = runHook(proj, '{"stop_hook_active":false}', kind, "", "", "requirements-analysis", "", false, {
          ...ATTENDED, AIDLC_HARNESS_NAME: tool,
        });
        expect(r.rc, r.diagnostic).toBe(0);
        expect(r.out, `${tool} ${kind}`).toBe("");
        expect(trace(proj), `${tool} ${kind}`).toContain("attended-run carve-out");
        expect(existsSync(guardFilePath(proj)), `${tool} ${kind}`).toBe(false);
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) an engaged Claude Code turn draws no Stop frame, and an engaged Kiro turn says nothing", () => {
    const claude = makeProject();
    seedActiveWithCheckbox(claude, "-");
    const transcript = seedTranscriptEntries(claude, "claude", [
      { kind: "human", text: "Guide me through the questions" },
      { kind: "bash", command: "bun .claude/tools/aidlc.ts engine orchestrate next" },
      { kind: "text" },
    ]);
    const c = runHook(claude, JSON.stringify({ stop_hook_active: false, transcript_path: transcript }), "run-stage", "", "", "requirements-analysis", "", false, {
      ...ATTENDED, AIDLC_HARNESS_NAME: "claude",
    });
    expect(c.out).toBe("");
    const kiro = makeProject();
    const env = addKiroLayout(kiro);
    seedActiveWithCheckbox(kiro, "-");
    seedTurnMarkers(kiro, { humanNewer: false });
    const k = runHook(kiro, '{"stop_hook_active":false}', "run-stage", "", "", "requirements-analysis", "", false, {
      ...ATTENDED, ...env, AIDLC_HARNESS_NAME: "kiro",
    });
    expect(k.out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) the person's reply to an open gate stays on record when the turn ends", () => {
    const proj = makeProject();
    seedActiveWithCheckbox(proj, "?", "build-and-test");
    const rows = `## STAGE_AWAITING_APPROVAL\n**Timestamp**: 2026-10-13T22:02:49Z\n**Event**: STAGE_AWAITING_APPROVAL\n**Stage**: build-and-test\n\n---\n` +
      `## HUMAN_TURN\n**Timestamp**: 2026-10-13T22:02:50Z\n**Event**: HUMAN_TURN\n**Origin**: person\n**Source**: picker\n**Picked**: ["Approve"]\n\n---\n`;
    seedAuditShard(proj, rows);
    const before = readFileSync(pinnedShardPath(proj), "utf-8");
    const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "build-and-test", "", false, ATTENDED);
    expect(r.out).toBe("");
    expect(readFileSync(pinnedShardPath(proj), "utf-8")).toBe(before);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) autonomous Construction still carries the turn on, with the same plain line on every tool", () => {
    for (const tool of ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"]) {
      const proj = makeProject();
      seedInProgressWithQuestions(proj, { slug: "code-generation", phase: "construction", autonomy: "autonomous" });
      const r = runHook(proj, '{"stop_hook_active":false}', "run-stage", "", "", "code-generation", "", false, {
        ...ATTENDED, AIDLC_HARNESS_NAME: tool,
      });
      const parsed = JSON.parse(r.out || "{}") as { decision?: string; reason?: string };
      expect(parsed.decision, tool).toBe("block");
      expect(parsed.reason, tool).toBe("AI-DLC is carrying on with Code Generation.");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) a problem the engine hit is still said once in an attended run", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const message = "State file has no Scope field.";
    const stop = () => runHook(proj, '{"session_id":"attended-error","stop_hook_active":false}', "error", "", "", "requirements-analysis", "", false, {
      ...ATTENDED, MOCK_MESSAGE: message,
    });
    expect(JSON.parse(stop().out)).toEqual({ decision: "block", reason: `The last AI-DLC step stopped on a problem: ${message}` });
    expect(stop().out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(s4) Copilot's retained step ends an attended turn without counting a stop", () => {
    const proj = makeProject();
    seedActive(proj);
    seedCopilotDirective(proj);
    const r = runCopilotStop(proj, "2", ATTENDED);
    expect(r.out).toBe("");
    const marker = JSON.parse(readFileSync(join(seededRecordDir(proj), ".aidlc-engine/active-directive.json"), "utf-8")) as { stop_count?: number };
    expect(marker.stop_count).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

// (#4068) Under "Continue automatically" a person who is there still owns some
// stops: a stage question, a summary confirmation, a Plan Approval, the
// verification command, a failure, a gate, a resume choice. Live on Copilot the
// hook blocked the turn at a question kept only in the stage's questions file,
// the agent ran `next`, asked the same question again and was blocked again,
// up to the autonomous cap: 236 of 285 premium requests went that way. Every
// wait kind ends the turn at once on every tool, again and again; work that is
// still the agent's carries on.
describe("t121 (#4068) under Continue automatically a wait on the person ends the turn on every tool", () => {
  const ATTENDED = { AIDLC_UNATTENDED: "0" };
  const TOOLS = ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"] as const;
  type Seeded = { proj: string; stage: string; kind?: string; unit?: string };

  const autonomousState = (slug: string, box: string, extra = ""): string =>
    `- **Workflow**: feature\n- **Scope**: feature\n- **Lifecycle Phase**: CONSTRUCTION\n- **Current Stage**: ${slug}\n` +
    `- **Construction Autonomy Mode**: autonomous\n${extra}\n## Stage Progress\n- [${box}] ${slug} — EXECUTE\n`;
  const seed = (slug: string, box: string, extra = ""): string => {
    const proj = makeProject();
    writeFileSync(seededStateFile(proj), autonomousState(slug, box, extra), "utf-8");
    seedAuditShard(proj);
    return proj;
  };
  const questionsFile = (proj: string, slug: string, body: string, unit?: string): void => {
    const dir = unit
      ? join(seededRecordDir(proj), "construction", unit, slug)
      : join(seededRecordDir(proj), "construction", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${slug}-questions.md`), body, "utf-8");
  };
  const logged = (slug: string, fields: Record<string, string>): Seeded => {
    const proj = seed(slug, "-");
    seedInteractionAudit(proj, [
      { event: "STAGE_STARTED", stage: slug },
      { event: "DECISION_RECORDED", stage: slug, fields },
    ]);
    return { proj, stage: slug };
  };
  const PLAN_APPROVAL = "# Code Generation Questions\n\n## Plan Approval\nApprove this plan?\n[Answer]:\n";
  const SUMMARY = "## Q1\nWhich store?\n[Answer]: A\n\n## Consolidated Summary Confirmation\n" +
    "Does this all look correct before I generate the artifact?\n- Looks correct\n- Request changes\n\n[Answer]:\n";

  // Waits kept only in the stage's questions file: the ones the hook pushed on.
  const FILE_WAITS: Record<string, () => Seeded> = {
    "a stage question": () => {
      const proj = seed("functional-design", "-");
      questionsFile(proj, "functional-design", "## Q1\nWhich store?\nA) Postgres\nB) DynamoDB\n[Answer]:\n");
      return { proj, stage: "functional-design" };
    },
    "a summary confirmation": () => {
      const proj = seed("functional-design", "-");
      questionsFile(proj, "functional-design", SUMMARY);
      return { proj, stage: "functional-design" };
    },
    "a Unit's stage question in a unit-major walk": () => {
      const proj = seed("functional-design", "-", "- **Construction Iteration**: unit-major\n");
      questionsFile(proj, "functional-design", "## Q1\nWhich store?\n[Answer]:\n", "alpha");
      return { proj, stage: "functional-design", unit: "alpha" };
    },
    "a Unit's summary confirmation in a unit-major walk": () => {
      const proj = seed("functional-design", "-", "- **Construction Iteration**: unit-major\n");
      questionsFile(proj, "functional-design", SUMMARY, "alpha");
      return { proj, stage: "functional-design", unit: "alpha" };
    },
    "a Unit's Plan Approval, stage-major": () => {
      const proj = seed("code-generation", "-");
      questionsFile(proj, "code-generation", PLAN_APPROVAL, "alpha");
      return { proj, stage: "code-generation", unit: "alpha" };
    },
    "a Unit's Plan Approval in a unit-major walk": () => {
      const proj = seed("code-generation", "-", "- **Construction Iteration**: unit-major\n");
      questionsFile(proj, "code-generation", PLAN_APPROVAL, "alpha");
      return { proj, stage: "code-generation", unit: "alpha" };
    },
    "a code-generation clarifying question in a unit-major walk": () => {
      const proj = seed("code-generation", "-", "- **Construction Iteration**: unit-major\n");
      questionsFile(proj, "code-generation", "# Code Generation Questions\n\n## Clarification\nWhich edge case?\n[Answer]:\n", "alpha");
      return { proj, stage: "code-generation", unit: "alpha" };
    },
  };
  const WAITS: Record<string, () => Seeded> = {
    ...FILE_WAITS,
    "the approval gate": () => ({ proj: seed("code-generation", "?"), stage: "code-generation" }),
    "the Request Changes loop": () => ({ proj: seed("code-generation", "R"), stage: "code-generation" }),
    "a logged failure question (halt-and-ask)": () =>
      logged("code-generation", { Decision: "Bolt alpha failed. How would you like to proceed?", Options: "Retry,Skip,Abort" }),
    "a logged summary confirmation": () =>
      logged("functional-design", { Checkpoint: "Consolidated Summary Confirmation", Decision: "Does this all look correct?" }),
    "a logged Plan Approval": () =>
      logged("code-generation", { Checkpoint: "Code Generation Plan Approval", Decision: "Approve this plan?" }),
    "the verification command": () =>
      logged("code-generation", { Checkpoint: "Construction Verification Command", Decision: "Use this command?" }),
    "a Construction policy change": () =>
      logged("code-generation", { Checkpoint: "Construction Policy", Decision: "Change the policy?" }),
    "an engine ask": () => ({ proj: seed("code-generation", "-"), stage: "code-generation", kind: "ask" }),
    "a park the person asked for": () => ({
      proj: seed("code-generation", "-", "- **Parked By**: person\n"), stage: "code-generation", kind: "parked",
    }),
    "a step that ends the turn": () => {
      const proj = seed("code-generation", "-");
      seedTurnMarkers(proj, { humanNewer: true });
      writeFileSync(join(seededRecordDir(proj), ".aidlc-engine/turn-end"), "seeded\n", "utf-8");
      return { proj, stage: "code-generation" };
    },
    "a resume choice": () => {
      const proj = seed("code-generation", "-");
      seedSessionlessResumeMarker(proj, "ask", "code-generation");
      return { proj, stage: "code-generation" };
    },
    "a guard-recovery question": () => {
      const proj = seed("code-generation", "-");
      seedSessionlessRecoveryMarker(proj, undefined, "code-generation");
      return { proj, stage: "code-generation" };
    },
    "the in-flight compose question": () => {
      const proj = seed("code-generation", "-");
      writeActiveDirectiveMarker(proj, {
        kind: "ask",
        ask_type: "compose",
        stage: "code-generation",
        state_sha256: stateDigest(readFileSync(seededStateFile(proj), "utf-8")),
      });
      return { proj, stage: "code-generation" };
    },
  };

  const stopOn = (tool: string, seeded: Seeded, payload = '{"stop_hook_active":false}', extraEnv: Record<string, string> = ATTENDED) =>
    runHook(seeded.proj, payload, seeded.kind ?? "run-stage", "", seeded.unit ?? "", seeded.stage, "", false, {
      ...extraEnv,
      ...(tool === "kiro" || tool === "kiro-ide" ? addKiroLayout(seeded.proj) : {}),
      AIDLC_HARNESS_NAME: tool,
    });

  for (const [wait, make] of Object.entries(WAITS)) {
    test(`(#4068) ${wait}: the turn ends at once on every tool, on every repeated stop`, () => {
      for (const tool of TOOLS) {
        const seeded = make();
        for (const active of [false, true, true]) {
          const r = stopOn(tool, seeded, JSON.stringify({ stop_hook_active: active }));
          expect(r.rc, r.diagnostic).toBe(0);
          expect(r.out, `${wait} on ${tool} (stop_hook_active=${active})`).toBe("");
        }
        expect(guardCount(seeded.proj) ?? 0, `${wait} on ${tool}`).toBe(0);
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("(#4068) Copilot's retained step ends the turn at a question kept in the questions file, and still carries on the agent's own work", () => {
    const retained = (seeded: Seeded): Seeded => {
      seedCopilotDirective(seeded.proj, "run-stage", seeded.unit);
      rewriteCopilotMarker(seeded.proj, (marker) => { marker.stage = seeded.stage; });
      return seeded;
    };
    const stop = (seeded: Seeded) => runHook(
      seeded.proj, JSON.stringify({ session_id: COPILOT_SESSION, stop_hook_active: false }), "run-stage", "",
      seeded.unit ?? "", seeded.stage, COPILOT_SESSION, false, { ...ATTENDED, AIDLC_HARNESS_NAME: "copilot" },
    );
    for (const [wait, make] of Object.entries(FILE_WAITS)) {
      const seeded = retained(make());
      for (let i = 0; i < 3; i++) {
        const r = stop(seeded);
        expect(r.rc, r.diagnostic).toBe(0);
        expect(r.out, `${wait} (stop ${i + 1})`).toBe("");
      }
    }
    const work = retained({ proj: seed("code-generation", "-"), stage: "code-generation" });
    const r = stop(work);
    expect((JSON.parse(r.out) as { decision?: string }).decision).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(#4068) work that is still the agent's carries on, on every tool", () => {
    for (const tool of TOOLS) {
      for (const make of [
        () => ({ proj: seed("code-generation", "-"), stage: "code-generation" }),
        () => {
          const proj = seed("functional-design", "-");
          questionsFile(proj, "functional-design", "## Q1\nWhich store?\n[Answer]: A\n\n## Consolidated Summary Confirmation\nDoes this all look correct?\n[Answer]: Looks correct\n");
          return { proj, stage: "functional-design" };
        },
        () => {
          const proj = seed("code-generation", "-");
          questionsFile(proj, "code-generation", PLAN_APPROVAL, "stale-unit");
          return { proj, stage: "code-generation", unit: "alpha" };
        },
      ] as Array<() => Seeded>) {
        const seeded = make();
        const r = stopOn(tool, seeded);
        expect(r.rc, r.diagnostic).toBe(0);
        const parsed = JSON.parse(r.out || "{}") as { decision?: string; reason?: string };
        expect(parsed.decision, `${tool} ${seeded.stage}`).toBe("block");
        expect(parsed.reason, tool).toStartWith("AI-DLC is carrying on");
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("(#4068) a run nobody attends keeps carrying on past a plain question and a resume choice: nobody is there to answer", () => {
    const unattended = { AIDLC_UNATTENDED: "1" };
    for (const wait of ["a stage question", "a summary confirmation", "a code-generation clarifying question in a unit-major walk", "a resume choice"]) {
      const r = stopOn("claude", WAITS[wait](), '{"stop_hook_active":false}', unattended);
      expect(r.rc, r.diagnostic).toBe(0);
      expect((JSON.parse(r.out || "{}") as { decision?: string }).decision, wait).toBe("block");
    }
    // The mandatory Plan Approval of a unit-major walk waits even there.
    expect(stopOn("claude", WAITS["a Unit's Plan Approval in a unit-major walk"](), '{"stop_hook_active":false}', unattended).out).toBe("");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

// A turn end the record already settles asks the engine nothing: a turn in
// which the person wrote and the agent answered in words, or work parked where
// it stands by a park that ends the turn (at a team's project the engine's
// `next` starts many git processes). Every case where the loop hands a step
// back asks, each one recorded fact away from a state that is let go. The mock
// engine's witness file says whether the hook started it.
describe("t121 a turn end that needs nothing more from AI-DLC asks the engine nothing", () => {
  const asked = (proj: string): boolean => existsSync(join(proj, ".probe-env-witness.json"));
  const decision = (out: string): string | undefined => (JSON.parse(out || "{}") as { decision?: string }).decision;
  const ATTENDED = { AIDLC_UNATTENDED: "0" };
  const UNATTENDED = { AIDLC_UNATTENDED: "1" };
  const hook = (proj: string, kind: string, env: Record<string, string>, payload: Record<string, unknown> = {}): HookResult =>
    runHook(proj, JSON.stringify({ stop_hook_active: false, ...payload }), kind, "", "", "requirements-analysis", "", false, env);

  // Work parked at Requirements Analysis, at the State Version this build reads.
  function seedParked(
    proj: string,
    opts: { by?: string | null; at?: string; autonomous?: boolean; version?: string; team?: boolean } = {},
  ): void {
    writeFileSync(
      seededStateFile(proj),
      `- **Workflow**: feature\n- **Scope**: feature\n- **State Version**: ${opts.version ?? "8"}\n` +
        "- **Current Stage**: requirements-analysis\n" +
        (opts.autonomous ? "- **Construction Autonomy Mode**: autonomous\n" : "") +
        (opts.team ? "- **Unit Ownership**: team\n" : "") +
        `\n## Runtime State\n- **Parked**: 2026-12-17T00:00:00Z\n- **Parked At Stage**: ${opts.at ?? "requirements-analysis"}\n` +
        (opts.by === null ? "" : `- **Parked By**: ${opts.by ?? "person"}\n`),
      "utf-8",
    );
    seedAuditShard(proj);
  }

  // A teammate's checkout of the work, holding a claim on alpha: its own Unit is routed there, not the park.
  function seedUnitStamp(proj: string): void {
    writeUnitScopeStamp(proj, {
      version: 1,
      space: DEFAULT_SPACE,
      intent_uuid: "00000000-0000-7000-8000-000000000001",
      intent_id8: "00000001",
      unit: "alpha",
      owner: "teammate",
      generation: 1,
      nonce: "turn-end-nonce",
      claim_ref: "refs/aidlc/claims/00000001/alpha",
      claim_oid: "a".repeat(40),
      claimed_from_oid: "b".repeat(40),
      integration_ref: "refs/heads/main",
      gate_rhythm: "per-stage",
    });
  }

  test("a conversational turn ends without asking the engine, on the marks, a Claude Code transcript and a Codex rollout, attended or not", () => {
    for (const env of [ATTENDED, UNATTENDED]) {
      for (const evidence of ["marks", "claude", "codex"] as const) {
        const proj = makeProject();
        seedActive(proj, "requirements-analysis");
        let payload: Record<string, unknown> = {};
        if (evidence === "marks") seedTurnMarkers(proj, { humanNewer: true });
        else payload = { transcript_path: seedTranscriptEntries(proj, evidence, [{ kind: "human", text: "what does this stage decide?" }, { kind: "text" }]) };
        const r = hook(proj, "run-stage", env, payload);
        expect(r.rc, r.diagnostic).toBe(0);
        expect(r.out, `${evidence} ${env.AIDLC_UNATTENDED}`).toBe("");
        expect(asked(proj), `${evidence} ${env.AIDLC_UNATTENDED}`).toBe(false);
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("work parked where it stands by the person ends a turn that ran an engine command without asking the engine, and clears the no-progress count", () => {
    // Each one recorded fact away from a row of the case below: under Continue
    // automatically, and in the lead's own checkout of team-owned Units.
    for (const opts of [{}, { autonomous: true }, { team: true }]) {
      const proj = makeProject();
      seedParked(proj, opts);
      seedTurnMarkers(proj, { humanNewer: false });
      mkdirSync(dirname(guardFilePath(proj)), { recursive: true });
      writeFileSync(guardFilePath(proj), JSON.stringify({ signature: "an earlier streak", count: 1 }));
      const r = hook(proj, "parked", UNATTENDED);
      expect(r.rc, r.diagnostic).toBe(0);
      expect(r.out, JSON.stringify(opts)).toBe("");
      expect(asked(proj), JSON.stringify(opts)).toBe(false);
      expect(guardCount(proj)).toBe(0);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a park that does not end the turn, one the work moved past, a State Version this build does not read, or a Unit checkout asks the engine and is handed back", () => {
    const rows: Array<{ name: string; seed: (proj: string) => void; kind: string; reason?: string }> = [
      { name: "no Parked By under Continue automatically", seed: (proj) => seedParked(proj, { by: null, autonomous: true }), kind: "parked" },
      { name: "a park the work moved past", seed: (proj) => seedParked(proj, { at: "user-stories" }), kind: "run-stage" },
      { name: "a newer State Version", seed: (proj) => seedParked(proj, { version: "99" }), kind: "print" },
      {
        name: "an older State Version",
        seed: (proj) => seedParked(proj, { version: "7" }),
        kind: "error",
        reason: "The last AI-DLC step stopped on a problem: The requirements source could not be read.",
      },
      {
        name: "a checkout whose stamp routes its own Unit",
        seed: (proj) => {
          seedParked(proj, { team: true });
          seedUnitStamp(proj);
        },
        kind: "run-stage",
      },
    ];
    for (const row of rows) {
      const proj = makeProject();
      row.seed(proj);
      seedTurnMarkers(proj, { humanNewer: false });
      const r = hook(proj, row.kind, UNATTENDED);
      expect(r.rc, r.diagnostic).toBe(0);
      expect(decision(r.out), row.name).toBe("block");
      if (row.reason) expect((JSON.parse(r.out) as { reason?: string }).reason, row.name).toBe(row.reason);
      expect(asked(proj), row.name).toBe(true);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a record with no marks, as in a fresh clone, is no evidence: a turn that answered in words asks the engine", () => {
    for (const [env, blocked] of [[ATTENDED, false], [UNATTENDED, true]] as const) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      const r = hook(proj, "run-stage", env);
      expect(r.rc, r.diagnostic).toBe(0);
      expect(decision(r.out) === "block", env.AIDLC_UNATTENDED).toBe(blocked);
      expect(asked(proj), env.AIDLC_UNATTENDED).toBe(true);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a problem the engine has at a conversational turn end comes once, at the next turn end that asks it", () => {
    const proj = makeProject();
    seedActive(proj, "requirements-analysis");
    const message = "Incompatible workflow state: the State Version field is missing.";
    const stop = (): HookResult => runHook(proj, '{"session_id":"problem-later","stop_hook_active":false}', "error", "", "", "requirements-analysis", "", false, { ...ATTENDED, MOCK_MESSAGE: message });
    seedTurnMarkers(proj, { humanNewer: true });
    const chat = stop();
    expect(chat.out, chat.diagnostic).toBe("");
    expect(asked(proj)).toBe(false);
    expect(readFileSync(pinnedShardPath(proj), "utf-8")).not.toContain("ERROR_LOGGED");
    seedTurnMarkers(proj, { humanNewer: false });
    const step = stop();
    expect(decision(step.out), step.diagnostic).toBe("block");
    expect((JSON.parse(step.out) as { reason?: string }).reason).toBe(`The last AI-DLC step stopped on a problem: ${message}`);
    expect(asked(proj)).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a conversational turn end while a helper of this chat still works keeps the reply's kept line for the stop after the helper", () => {
    const SESSION = "helper-chat";
    const LANDED = "Landed Unit beta with src/shared.ts settled by hand. `git revert 1234567` undoes the landing.";
    const CLI = { ...ATTENDED, AIDLC_HARNESS_NAME: "claude", CLAUDE_CODE_ENTRYPOINT: "cli" };
    const keep = (proj: string): void => {
      expect(addPendingPersonLines(proj, SESSION, [LANDED], { forReply: true })).toBe(true);
      const record = `${sessionRecordPath(proj, SESSION)}.person-lines`;
      const saved = JSON.parse(readFileSync(record, "utf-8")) as { lines: Array<Record<string, unknown>> };
      for (const entry of saved.lines) if (entry.line === LANDED) entry.tool = true;
      writeFileSync(record, `${JSON.stringify(saved)}\n`, "utf-8");
    };
    for (const [kind, helper, shown] of [["ask", true, false], ["ask", false, true], ["run-stage", true, false]] as const) {
      const proj = makeProject();
      seedActive(proj, "requirements-analysis");
      seedTurnMarkers(proj, { humanNewer: true });
      keep(proj);
      if (helper) expect(markSubagentInflight(proj, SESSION)).toBe(true);
      const r = runHook(proj, JSON.stringify({ session_id: SESSION, stop_hook_active: false }), kind, "", "", "requirements-analysis", "", false, CLI);
      expect(r.rc, r.diagnostic).toBe(0);
      expect(r.out, `${kind} helper=${helper}`).toBe(shown ? JSON.stringify({ systemMessage: LANDED }) : "");
      expect(asked(proj), `${kind} helper=${helper}`).toBe(false);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("on Copilot the retained step still decides: a retained problem with a conversation on record, and parked work with a retained step", () => {
    const problem = makeProject();
    seedActive(problem);
    const message = "Copilot retained this exact engine diagnostic.";
    seedCopilotDirective(problem, "error", undefined, message);
    rewriteCopilotMarker(problem, (marker) => {
      marker.event_sequence = 2;
      marker.human_sequence = 2;
      marker.engine_sequence = 1;
    });
    const first = runCopilotStop(problem);
    expect(decision(first.out), first.diagnostic).toBe("block");
    expect((JSON.parse(first.out) as { reason?: string }).reason).toContain(message);

    const parked = makeProject();
    seedParked(parked);
    seedCopilotDirective(parked);
    const handedBack = runCopilotStop(parked, "2", UNATTENDED);
    expect(decision(handedBack.out), handedBack.diagnostic).toBe("block");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
