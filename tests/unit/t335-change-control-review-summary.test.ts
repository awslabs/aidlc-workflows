// covers: function:freshReviewReceipts, function:checkSummaryConfirmationEvidence,
// function:recordAcceptedChanges, function:acceptedReviewChanges, function:renderReviewBrief,
// subcommand:aidlc-state:approve, subcommand:aidlc-state:gate-start,
// subcommand:aidlc-log:review, subcommand:aidlc-orchestrate:report,
// hook:aidlc-review-freeze, hook:aidlc-plan-approval-guard, audit:CHANGE_ACCEPTED, function:unitPlainName
//
// t335 - Guard Policy at the review-receipt and summary-confirmation
// checkpoints, and the checkpoints it never bypasses. Under `relaxed` (and
// `off`) a terminal review receipt whose reviewed content changed afterwards
// stays valid for the gate: the gate's report says once that the reviewed
// content changed and names the diff, one CHANGE_ACCEPTED row is written, and the
// reviewer's verdict is never altered. An output saved without the current
// summary confirmation is recorded and the stage continues. The review-freeze
// fence holds under strict and stands aside under relaxed and off, one
// GUARD_STOOD_ASIDE row each time; relaxed also says so in one line, off says
// nothing. Plan Approval additionally requires the initial human approval and
// artifacts before its lowered fence permits changed content; no value ever
// skips a human gate, the autonomous-mode plan stop, or a review in progress.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  artifactFilename,
  auditBlockField,
  checkSummaryConfirmationEvidence,
  decideFence,
  freshReviewReceipts,
  getField,
  GUARD_POLICY_FIELD,
  loadStageGraphAll,
  readAuditShardEvents,
  readAllAuditShards,
  setField,
  setGuardPolicyLine,
  markEngineTouch,
  engineTouchMarkerPath,
  humanTurnMarkerPath,
  markHumanTurn,
  sessionsDir,
  setGuardsOffLine,
  stateDigest,
  unitPlainName,
  writeActiveDirectiveMarker,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  renderTestingContract,
  resolveTestingPosture,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  recordArtifactWriteViaHook,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
  SYNC_FOLDER_WORDS,
  syncedFolderEnv,
  WORKER_BRIEF_SECTIONS_FIXTURE,
} from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

// The person's message, kept as the prompt hook keeps it: its id is what a
// review they asked for names (--person-asked --message <id>).
function personAsks(proj: string, words: string): string {
  const kept = saveMessage(proj, {
    session: null, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), source: "prompt", text: words, picker: null,
    words, settings: [], route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
  });
  appendAuditEntry("HUMAN_TURN", { "Message Id": kept.id }, proj);
  return kept.id;
}

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const TOOLS = join(AIDLC_SRC, "tools");
const HOOKS = join(AIDLC_SRC, "hooks");
const STATE_TOOL = join(TOOLS, "aidlc-state.ts");
const LOG_TOOL = join(TOOLS, "aidlc-log.ts");
const BRIEF_TOOL = join(TOOLS, "aidlc-review-brief.ts");
const ORCHESTRATE_TOOL = join(TOOLS, "aidlc-orchestrate.ts");
const FREEZE_HOOK = join(HOOKS, "aidlc-review-freeze.ts");
const GUARD_HOOK = join(HOOKS, "aidlc-plan-approval-guard.ts");
const STAGE = "requirements-analysis";
const REVIEWER = "aidlc-product-lead-agent";
const TEST_ENV = {
  AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
  AIDLC_SKIP_ARTIFACT_GUARD: "1",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  AIDLC_SKIP_REVIEWER_GATE_GUARD: "0",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
});

function run(tool: string, args: string[], project: string, env: NodeJS.ProcessEnv = TEST_ENV) {
  const result = spawnSync(BUN, [tool, ...args, "--project-dir", project], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: project, ...env },
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runHook(
  hook: string,
  project: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
  args: string[] = [],
) {
  const result = spawnSync(BUN, [hook, ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PROJECT_DIR: project, ...TEST_ENV, ...env },
    encoding: "utf-8",
  });
  return { code: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

type Mode = "strict" | "relaxed" | "off";

/** A mid-inception project (requirements-analysis in progress) on `mode`. The
 *  fixture still carries the retired `Change Control` line, as a record written
 *  by an earlier release does; the writer renames it in place. */
function project(mode: Mode): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  seedStateFile(proj, join(FIXTURES_DIR, "state-mid-inception.md"));
  const statePath = seededStateFile(proj);
  const state = setGuardPolicyLine(readFileSync(statePath, "utf-8"), `${mode} (set by you)`);
  expect(getField(state, GUARD_POLICY_FIELD)).toBe(`${mode} (set by you)`);
  expect(state).not.toContain("- **Change Control**:");
  writeFileSync(statePath, state);
  return proj;
}

function stageDir(proj: string): string {
  const dir = join(seededRecordDir(proj), "inception", STAGE);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function artifact(proj: string): string {
  return join(stageDir(proj), "requirements.md");
}

/** The output as the human line names it: relative to the project. */
function artifactRelative(proj: string): string {
  return relative(proj, artifact(proj)).replaceAll("\\", "/");
}

/** Replace only the fixture identity, preserving every other output byte.
 * Fixtures return portable roots; hook paths can use native separators and
 * CLI error envelopes can additionally JSON-escape those same roots. */
function replaceProjectRoot(output: string, from: string, to: string): string {
  for (const [source, target] of [[from, to], [join(from), join(to)]]) {
    output = output
      .replaceAll(JSON.stringify(source).slice(1, -1), JSON.stringify(target).slice(1, -1))
      .replaceAll(source, target);
  }
  return output;
}

function expectValidationError(stderr: string, path: string): void {
  const parsed = JSON.parse(stderr) as { error: string };
  expect(parsed.error).toContain(
    `Invalid Guard Policy Mode "sometimes" in ${path} (section: Guard Policy). Expected one of: strict, relaxed, off.`,
  );
}

function recordReadyReview(proj: string, iteration = 1): void {
  const dir = stageDir(proj);
  for (const name of ["requirements.md", `${STAGE}-questions.md`]) {
    const path = join(dir, name);
    if (!existsSync(path)) writeFileSync(path, `# ${name}\n`);
  }
  const base = ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", String(iteration)];
  const requested = run(LOG_TOOL, base, proj);
  expect(requested.status, requested.stderr).toBe(0);
  appendFileSync(
    join(dir, "requirements.md"),
    `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n### Findings\n\nNo blocking findings.\n`,
    "utf-8",
  );
  const completed = run(LOG_TOOL, [...base, "--verdict", "READY"], proj);
  expect(completed.status, completed.stderr).toBe(0);
}

function editReviewedArtifact(proj: string): void {
  appendFileSync(artifact(proj), "\nA requirement added after the review.\n", "utf-8");
  appendAuditEntry(
    "ARTIFACT_UPDATED",
    {
      File: artifact(proj),
      Tool: "Edit",
      Context: `inception > ${STAGE} > requirements.md`,
    },
    proj,
  );
}

function stage() {
  return loadStageGraphAll().find((entry) => entry.slug === STAGE)!;
}

function acceptedRows(proj: string) {
  return readAuditShardEvents(proj).filter((entry) => entry.event === "CHANGE_ACCEPTED");
}

function reviewCompletedRows(proj: string) {
  return readAuditShardEvents(proj).filter((entry) => entry.event === "REVIEW_COMPLETED");
}

function printedNotices(stdout: string): string[] {
  const notices: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object" || !("change_notices" in parsed)) continue;
    const carried = parsed.change_notices;
    if (!Array.isArray(carried)) continue;
    for (const notice of carried) if (typeof notice === "string") notices.push(notice);
  }
  return notices;
}

describe("t335 (1) review receipt: relaxed keeps the verdict and carries the change to the gate", () => {
  test("the scan keeps the READY verdict, names the changed artifact, and the row is written once at the gate", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    const gate = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(gate.status, gate.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([]);
    editReviewedArtifact(proj);

    const state = readFileSync(seededStateFile(proj), "utf-8");
    const receipts = freshReviewReceipts(proj, state, stage());
    expect(receipts.stageVerdict).toBe("READY");
    expect(receipts.stageStale).toBe(false);
    expect(receipts.acceptedChanges).toHaveLength(1);
    expect(receipts.acceptedChanges[0].checkpoint).toBe("review-receipt");
    expect(receipts.acceptedChanges[0].changed).toEqual([artifactRelative(proj)]);
    expect(receipts.acceptedChanges[0].notice).toBe(
      `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on.`,
    );
    // Reading is not recording: nothing is written until a transition runs.
    expect(acceptedRows(proj)).toHaveLength(0);

    // The gate re-presents (revalidates) and the approval both continue; the
    // ledger carries the change exactly once and the human hears it once.
    const revalidated = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(revalidated.status, revalidated.stderr).toBe(0);
    const notices = printedNotices(revalidated.stdout);
    expect(notices).toEqual([
      `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on.`,
    ]);
    let rows = acceptedRows(proj);
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Stage")).toBe(STAGE);
    expect(auditBlockField(rows[0].block, "Checkpoint")).toBe("review-receipt");
    expect(auditBlockField(rows[0].block, "Changed")).toBe(artifactRelative(proj));
    expect(auditBlockField(rows[0].block, "Recorded")).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(auditBlockField(rows[0].block, "Current")).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(auditBlockField(rows[0].block, "Recorded")).not.toBe(
      auditBlockField(rows[0].block, "Current"),
    );

    const approved = run(STATE_TOOL, ["approve", STAGE], proj);
    expect(approved.status, approved.stderr).toBe(0);
    expect(printedNotices(approved.stdout)).toEqual([]);
    rows = acceptedRows(proj);
    expect(rows).toHaveLength(1);
    const completed = reviewCompletedRows(proj);
    expect(completed).toHaveLength(1);
    expect(auditBlockField(completed[0].block, "Verdict")).toBe("READY");
    expect(readAllAuditShards(proj)).not.toContain("Recovery: stale-receipt");
  });

  // The change is said once, by the gate's report; the brief after it, whose
  // review found nothing, does not name the file.
  test("the gate presentation names what changed after the review, once", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    const gate = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(gate.status, gate.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([
      `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on.`,
    ]);
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "first"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).not.toContain("Changed after review");
    expect(brief.stdout).not.toContain("Reviewed content differs");
    expect(brief.stdout.split(artifactRelative(proj)).length - 1).toBe(0);
    // With nothing open the brief ends at its findings, and no line of it says the change.
    expect(brief.stdout).toEndWith("| - | - | - | No findings |\n");
  });

  // A live run (Codex, E15-X): the person took the offer, the re-check reviewed
  // exactly the changed requirements, and the gate after it still said they
  // changed after the review.
  test("a review after the change covered it: the gate says nothing about the change", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(1);
    const asked = personAsks(proj, "review it again");
    const again = ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "2", "--person-asked", "--message", asked];
    const requested = run(LOG_TOOL, again, proj);
    expect(requested.status, requested.stderr).toBe(0);
    appendFileSync(
      artifact(proj),
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 2\n\n### Findings\n\nNo blocking findings.\n`,
      "utf-8",
    );
    const completed = run(LOG_TOOL, [...again, "--verdict", "READY"], proj);
    expect(completed.status, completed.stderr).toBe(0);
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "revision"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).not.toContain("Changed after review");
    expect(brief.stdout).not.toContain("Reviewed content differs");
  });

  // The change stays unreviewed, and the brief's own finding about the re-check
  // is not one Approve records, so it keeps its status.
  test("a re-check that did not finish covers nothing: its finding stays open and the change is not said again", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    const asked = personAsks(proj, "review it again");
    const again = ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "2", "--person-asked", "--message", asked];
    for (const args of [again, [...again, "--retry-pending"], [...again, "--verdict", "NOT-READY"]]) {
      const logged = run(LOG_TOOL, args, proj);
      expect(logged.status, logged.stderr).toBe(0);
    }
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "revision"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).toContain("The review did not finish");
    expect(brief.stdout).toContain("| R-01 | Major | requirements.md > review completion | Unresolved |");
    expect(brief.stdout).not.toContain("Changed after review");
  });

  // A hand edit names no file, so its sentence is the one line, said once.
  test("a change with no paths keeps its sentence as the one line", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    appendFileSync(artifact(proj), "\nA requirement added by hand.\n", "utf-8");
    const gate = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(gate.status, gate.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([
      "The Requirements Analysis documents changed after they were reviewed; carrying on.",
    ]);
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "first"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).not.toContain("Reviewed content differs");
    expect(brief.stdout).not.toContain("carrying on");
  });

  // An edit made in an editor leaves no write record, so no file can be named:
  // the line names the stage's documents, never one of them that may not have
  // changed.
  test("a hand edit is said as the stage's documents, not one document's name", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    appendFileSync(artifact(proj), "\nA requirement added by hand.\n", "utf-8");
    const receipts = freshReviewReceipts(proj, readFileSync(seededStateFile(proj), "utf-8"), stage());
    expect(receipts.acceptedChanges).toHaveLength(1);
    expect(receipts.acceptedChanges[0].changed).toBeNull();
    expect(receipts.acceptedChanges[0].notice).toBe(
      "The Requirements Analysis documents changed after they were reviewed; carrying on.",
    );
  });

  // Requirements Analysis has one (advisory) review pass, so with it spent and
  // the document changed after it, the change line ends with the offer to have
  // the new approach checked (#1189).
  test("the engine's report carries the change line onto its directive", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    editReviewedArtifact(proj);
    const reported = run(
      ORCHESTRATE_TOOL,
      ["report", "--stage", STAGE, "--result", "awaiting-approval"],
      proj,
    );
    expect(reported.status, reported.stderr).toBe(0);
    const directive: unknown = JSON.parse(reported.stdout.trim().split("\n").pop() ?? "{}");
    expect(directive).toMatchObject({
      kind: "print",
      change_notices: [
        `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on. ` +
          "Do you want me to have the new approach checked before you decide?",
      ],
    });
    expect(acceptedRows(proj)).toHaveLength(1);
  });

  test("strict is today's refusal: the receipt is stale and the recovery review is owed", () => {
    const proj = project("strict");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    const state = readFileSync(seededStateFile(proj), "utf-8");
    const receipts = freshReviewReceipts(proj, state, stage());
    expect(receipts.stageVerdict).toBeNull();
    expect(receipts.stageStale).toBe(true);
    expect(receipts.stageWrittenPaths).toEqual([artifactRelative(proj)]);
    expect(receipts.acceptedChanges).toEqual([]);
    const refused = run(STATE_TOOL, ["approve", STAGE], proj);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(`output document changed after ${REVIEWER} reviewed it`);
    expect(refused.stderr).toContain(`Files written after that review: ${artifactRelative(proj)}.`);
    expect(refused.stderr).not.toContain("sync can change files");
    const home = createTestProject();
    tempDirs.push(home);
    const synced = run(STATE_TOOL, ["approve", STAGE], proj, { ...TEST_ENV, ...syncedFolderEnv(proj, home) });
    expect(synced.status).not.toBe(0);
    expect(synced.stderr).toContain(`${artifactRelative(proj)}. This project is in a`);
    expect(synced.stderr).toContain(`${SYNC_FOLDER_WORDS} Run one recovery review pass`);
    expect(acceptedRows(proj)).toHaveLength(0);
  });

  test("strict names only the files written after the newest review, not those the recovery review covered", () => {
    const proj = project("strict");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    recordReadyReview(proj, 2);
    const trace = join(stageDir(proj), "traceability.json");
    writeFileSync(trace, "{}\n", "utf-8");
    appendAuditEntry(
      "ARTIFACT_CREATED",
      { File: trace, Tool: "Write", Context: `inception > ${STAGE} > traceability.json` },
      proj,
    );
    const receipts = freshReviewReceipts(proj, readFileSync(seededStateFile(proj), "utf-8"), stage());
    expect(receipts.stageStale).toBe(true);
    expect(receipts.stageWrittenPaths).toEqual([relative(proj, trace).replaceAll("\\", "/")]);
    const spent = run(STATE_TOOL, ["approve", STAGE], proj);
    expect(spent.status).not.toBe(0);
    expect(spent.stderr).toContain(`changed again after the one recovery review by ${REVIEWER}.`);
    expect(spent.stderr).not.toContain("sync can change files");
    const home = createTestProject();
    tempDirs.push(home);
    const synced = run(STATE_TOOL, ["approve", STAGE], proj, { ...TEST_ENV, ...syncedFolderEnv(proj, home) });
    expect(synced.stderr).toContain(`changed again after the one recovery review by ${REVIEWER}.`);
    expect(synced.stderr).toContain(SYNC_FOLDER_WORDS);
  });

  test("the review-freeze fence holds under strict and stands aside, logged, under relaxed and off", () => {
    const stoodAside = (proj: string) =>
      readAuditShardEvents(proj).filter((entry) => entry.event === "GUARD_STOOD_ASIDE");
    const strictProject = project("strict");
    recordReadyReview(strictProject);
    expect(run(STATE_TOOL, ["gate-start", STAGE], strictProject).status).toBe(0);
    const blocked = runHook(FREEZE_HOOK, strictProject, {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: artifact(strictProject) },
    });
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("review-freeze");
    expect(stoodAside(strictProject)).toHaveLength(0);

    // relaxed and off lower this fence: the write goes through with one
    // GUARD_STOOD_ASIDE row; the receipt and its verdict are untouched. Relaxed
    // says so in one line; off says nothing, because off means off.
    for (const mode of ["relaxed", "off"] as const) {
      const proj = project(mode);
      recordReadyReview(proj);
      expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
      const passed = runHook(FREEZE_HOOK, proj, {
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: artifact(proj) },
      });
      expect(passed.code, mode).toBe(0);
      if (mode === "relaxed") {
        expect(passed.stdout, mode).toContain(
          "Continuing past the review-freeze check because it is off for this piece of work (guard policy relaxed (set by you)). Recorded in the audit trail",
        );
      } else {
        expect(passed.stdout, mode).toBe("");
      }
      const rows = stoodAside(proj);
      expect(rows, mode).toHaveLength(1);
      expect(auditBlockField(rows[0].block, "Guard")).toBe("review-freeze");
      expect(auditBlockField(rows[0].block, "Tool")).toBe("Write");
      expect(auditBlockField(rows[0].block, "Stage")).toBe(STAGE);
      expect(reviewCompletedRows(proj)).toHaveLength(1);
      expect(auditBlockField(reviewCompletedRows(proj)[0].block, "Verdict")).toBe("READY");
    }
  });

  test("under Guard Policy off, every write the freeze stands aside for says nothing, whatever set the policy", () => {
    const writes = 3;
    for (const policy of ["off (set by you)", "off (from scope classic)", "off (from team.md)"]) {
      const proj = project("off");
      const statePath = seededStateFile(proj);
      writeFileSync(statePath, setGuardPolicyLine(readFileSync(statePath, "utf-8"), policy));
      recordReadyReview(proj);
      expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
      for (let i = 0; i < writes; i++) {
        for (const harness of ["claude", "codex"]) {
          const passed = runHook(FREEZE_HOOK, proj, {
            hook_event_name: "PreToolUse",
            tool_name: "Write",
            tool_input: { file_path: artifact(proj) },
          }, { AIDLC_HARNESS_NAME: harness });
          expect(passed.code, `${policy} ${harness}`).toBe(0);
          expect(passed.stdout, `${policy} ${harness}`).toBe("");
          expect(passed.stderr, `${policy} ${harness}`).not.toContain("Continuing past");
        }
      }
      const rows = readAuditShardEvents(proj).filter((entry) => entry.event === "GUARD_STOOD_ASIDE");
      expect(rows, policy).toHaveLength(writes * 2);
    }
  });

  test("the review-freeze stand-aside line names the scope policy or per-work switch that lowered it", () => {
    const proj = project("relaxed");
    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      setGuardPolicyLine(
        setField(readFileSync(statePath, "utf-8"), "Scope", "classic"),
        "relaxed (from scope classic)",
      ),
    );
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    const payload = {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: artifact(proj) },
    };
    const scopePolicy = runHook(FREEZE_HOOK, proj, payload);
    expect(scopePolicy.code, scopePolicy.stderr).toBe(0);
    expect(scopePolicy.stdout).toContain("(guard policy relaxed (from scope classic))");

    writeFileSync(statePath, setGuardsOffLine(readFileSync(statePath, "utf-8"), ["review-freeze"]));
    const perWork = runHook(FREEZE_HOOK, proj, payload);
    expect(perWork.code, perWork.stderr).toBe(0);
    expect(perWork.stdout).toContain("off for this piece of work (set by you)");
    expect(perWork.stdout).not.toContain("guard policy relaxed");
  });

  test("stand-aside delivery uses a Claude systemMessage and a plain Codex line", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    const payload = {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: artifact(proj) },
    };
    const claude = runHook(FREEZE_HOOK, proj, payload, { AIDLC_HARNESS_NAME: "claude" });
    expect(claude.code, claude.stderr).toBe(0);
    expect(claude.stdout.trim().split("\n")).toHaveLength(1);
    const message = JSON.parse(claude.stdout);
    expect(message).toEqual({
      systemMessage: expect.stringMatching(/^Continuing past the review-freeze check/),
    });

    const codex = runHook(FREEZE_HOOK, proj, payload, { AIDLC_HARNESS_NAME: "codex" });
    expect(codex.code, codex.stderr).toBe(0);
    expect(codex.stdout).toBe(`${message.systemMessage}\n`);
  });

  test("a lowered review-freeze records the matching session's dispatch grant for a subagent", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    const sessionId = "dispatch-grant-session";

    markEngineTouch(proj);
    markHumanTurn(proj);
    const base = Math.floor(Date.now() / 1000) - 120;
    utimesSync(engineTouchMarkerPath(proj), base, base);
    utimesSync(humanTurnMarkerPath(proj), base + 60, base + 60);
    const dispatched = runHook(join(HOOKS, "aidlc-deliver-stage-rules.ts"), proj, {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      tool_name: "Task",
      tool_input: {
        subagent_type: "general-purpose",
        prompt: "Revise the reviewed requirements.",
        run_in_background: true,
      },
    });
    expect(dispatched.code, dispatched.stderr).toBe(0);

    // The dispatch stamp survives the engine resuming after the human's turn.
    utimesSync(engineTouchMarkerPath(proj), base + 90, base + 90);
    const passed = runHook(FREEZE_HOOK, proj, {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      agent_type: "general-purpose",
      tool_name: "Write",
      tool_input: { file_path: artifact(proj) },
    });
    expect(passed.code, passed.stderr).toBe(0);
    const rows = readAuditShardEvents(proj).filter((entry) =>
      entry.event === "GUARD_STOOD_ASIDE" &&
      auditBlockField(entry.block, "Guard") === "review-freeze"
    );
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Authority")).toBe("grant");
    expect(auditBlockField(rows[0].block, "Grant")).toBe("dispatch-stamp");
    expect(auditBlockField(rows[0].block, "Actor")).toBe("subagent");
  });

  test("two live dispatches under one session lend no grant: the ambiguous stamp reads as the narrower authority", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    const sessionId = "dispatch-shared-session";
    // Dispatch A under a human grant, then the engine moves on and dispatch B
    // is stamped with the instruction only. Both entries stay fresh.
    markEngineTouch(proj);
    markHumanTurn(proj);
    const base = Math.floor(Date.now() / 1000) - 120;
    utimesSync(engineTouchMarkerPath(proj), base, base);
    utimesSync(humanTurnMarkerPath(proj), base + 60, base + 60);
    const dispatch = (prompt: string) => runHook(join(HOOKS, "aidlc-deliver-stage-rules.ts"), proj, {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      tool_name: "Task",
      tool_input: { subagent_type: "general-purpose", prompt, run_in_background: true },
    });
    expect(dispatch("Revise the reviewed requirements.").code).toBe(0);
    utimesSync(engineTouchMarkerPath(proj), base + 90, base + 90);
    expect(dispatch("Continue the revision.").code).toBe(0);

    const passed = runHook(FREEZE_HOOK, proj, {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      agent_type: "general-purpose",
      tool_name: "Write",
      tool_input: { file_path: artifact(proj) },
    });
    expect(passed.code, passed.stderr).toBe(0);
    const rows = readAuditShardEvents(proj).filter((entry) =>
      entry.event === "GUARD_STOOD_ASIDE" &&
      auditBlockField(entry.block, "Guard") === "review-freeze"
    );
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Authority")).not.toBe("grant");
    expect(auditBlockField(rows[0].block, "Grant")).not.toBe("dispatch-stamp");
    expect(auditBlockField(rows[0].block, "Actor")).toBe("subagent");
  });

  test("an acceptance that cannot be recorded refuses the transition instead of continuing", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    // The ledger fault seam makes every Guard Policy append fail in the
    // spawned tool, so the contract is pinned independent of file modes and of
    // who runs the suite.
    const refused = run(STATE_TOOL, ["gate-start", STAGE], proj, {
      ...TEST_ENV,
      AIDLC_TEST_CHANGE_CONTROL_LEDGER_FAULT: "t335",
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(
      `Cannot continue: the accepted change for \\"${STAGE}\\" could not be recorded in the audit ledger (injected ledger fault: t335). Repair the ledger, then run the same command again.`,
    );
    expect(printedNotices(refused.stdout)).toEqual([]);
    expect(acceptedRows(proj)).toHaveLength(0);
    const recorded = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(1);
    // The config setter fails closed on the same ledger fault.
    const beforeConfig = readFileSync(seededStateFile(proj), "utf-8");
    const beforeConfigRows = readAuditShardEvents(proj).filter((row) => row.event === "GUARD_POLICY_SET");
    const changed = run(join(TOOLS, "aidlc-utility.ts"), ["config-change", "--guard-policy", "strict"], proj, {
      ...TEST_ENV,
      AIDLC_TEST_CHANGE_CONTROL_LEDGER_FAULT: "t335",
    });
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("injected ledger fault: t335");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(beforeConfig);
    expect(readAuditShardEvents(proj).filter((row) => row.event === "GUARD_POLICY_SET")).toEqual(beforeConfigRows);
  });

  test("off carries the change through the review checkpoint exactly as relaxed does", () => {
    const proj = project("off");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    const receipts = freshReviewReceipts(proj, readFileSync(seededStateFile(proj), "utf-8"), stage());
    expect(receipts.stageVerdict).toBe("READY");
    expect(receipts.stageStale).toBe(false);
    expect(receipts.acceptedChanges).toHaveLength(1);
    expect(receipts.acceptedChanges[0].notice).toBe(
      `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on.`,
    );
    expect(acceptedRows(proj)).toHaveLength(0);
    const revalidated = run(STATE_TOOL, ["gate-start", STAGE], proj);
    expect(revalidated.status, revalidated.stderr).toBe(0);
    expect(printedNotices(revalidated.stdout)).toEqual([
      `${artifactRelative(proj)} changed after the Requirements Analysis review; carrying on.`,
    ]);
    expect(acceptedRows(proj)).toHaveLength(1);
    expect(auditBlockField(acceptedRows(proj)[0].block, "Checkpoint")).toBe("review-receipt");
    const approved = run(STATE_TOOL, ["approve", STAGE], proj);
    expect(approved.status, approved.stderr).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(1);
    expect(reviewCompletedRows(proj)).toHaveLength(1);
    expect(auditBlockField(reviewCompletedRows(proj)[0].block, "Verdict")).toBe("READY");
  });
});

function questionsBody(answer: string): string {
  return [
    "# Requirements Questions",
    "",
    "## Q1",
    "",
    "- Keep the login flow.",
    "",
    "## Consolidated Summary Confirmation",
    "",
    "- Looks correct",
    "- Request changes",
    "",
    `[Answer]: ${answer}`,
    "",
  ].join("\n");
}

const SUMMARY_ENV = {
  ...TEST_ENV,
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "0",
  AIDLC_SKIP_REVIEWER_GATE_GUARD: "1",
};

function confirm(proj: string, questions: string): void {
  writeFileSync(questions, questionsBody(""));
  const decision = run(
    LOG_TOOL,
    [
      "decision",
      "--stage",
      STAGE,
      "--checkpoint",
      "summary-confirmation",
      "--questions-file",
      questions,
      "--decision",
      "Does this all look correct?",
    ],
    proj,
    {},
  );
  expect(decision.status, decision.stderr).toBe(0);
  appendAuditEntry("HUMAN_TURN", {}, proj);
  writeFileSync(questions, questionsBody("Looks correct"));
  const answered = run(
    LOG_TOOL,
    [
      "answer",
      "--stage",
      STAGE,
      "--checkpoint",
      "summary-confirmation",
      "--questions-file",
      questions,
      "--details",
      "Looks correct",
    ],
    proj,
    {},
  );
  expect(answered.status, answered.stderr).toBe(0);
}

describe("t335 (2) summary confirmation: relaxed continues with a row", () => {

  function evidence(proj: string) {
    const prior = process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
    delete process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD;
    try {
      return checkSummaryConfirmationEvidence(proj, stage(), {
        stateContent: readFileSync(seededStateFile(proj), "utf-8"),
      });
    } finally {
      if (prior !== undefined) process.env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD = prior;
    }
  }

  test("an output saved before the confirmation is accepted once and the gate opens", () => {
    const proj = project("relaxed");
    const questions = join(stageDir(proj), `${STAGE}-questions.md`);
    writeFileSync(artifact(proj), "# Requirements\n");
    recordArtifactWriteViaHook(proj, artifact(proj), "Write");
    confirm(proj, questions);

    const checked = evidence(proj);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.acceptedChanges).toHaveLength(1);
    expect(checked.acceptedChanges?.[0]).toMatchObject({
      checkpoint: "summary-confirmation",
      stage: STAGE,
      unit: null,
      changed: [artifactRelative(proj)],
      notice: `${artifactRelative(proj)} was saved before you confirmed the current summary; carrying on.`,
    });
    expect(acceptedRows(proj)).toHaveLength(0);

    const gate = run(STATE_TOOL, ["gate-start", STAGE], proj, SUMMARY_ENV);
    expect(gate.status, gate.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([
      `${artifactRelative(proj)} was saved before you confirmed the current summary; carrying on.`,
    ]);
    const rows = acceptedRows(proj);
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Checkpoint")).toBe("summary-confirmation");
    expect(auditBlockField(rows[0].block, "Changed")).toBe(artifactRelative(proj));
    expect(auditBlockField(rows[0].block, "Recorded")).toMatch(/^[0-9a-f]{64}$/);
    expect(auditBlockField(rows[0].block, "Current")).toBe("unstamped");
    // Told once: revalidating the open gate writes nothing more.
    const again = run(STATE_TOOL, ["gate-start", STAGE], proj, SUMMARY_ENV);
    expect(again.status, again.stderr).toBe(0);
    expect(printedNotices(again.stdout)).toEqual([]);
    expect(acceptedRows(proj)).toHaveLength(1);
    // The confirmation and its receipt stand untouched.
    expect(
      readAuditShardEvents(proj).filter((entry) => entry.event === "SUMMARY_CONFIRMATION_RECORDED"),
    ).toHaveLength(1);
  });

  test("a misnamed questions file is refused for its name, a missing one for being missing", () => {
    const proj = project("relaxed");
    const record = (questions: string) => run(
      LOG_TOOL,
      [
        "decision",
        "--stage",
        STAGE,
        "--checkpoint",
        "summary-confirmation",
        "--questions-file",
        questions,
        "--decision",
        "Does this all look correct?",
      ],
      proj,
      {},
    );
    const misnamed = join(stageDir(proj), "questions.md");
    writeFileSync(misnamed, questionsBody(""));
    const named = record(misnamed);
    expect(named.status).not.toBe(0);
    expect(named.stderr).toContain("must be the stage's <slug>-questions.md file");
    expect(named.stderr).not.toContain("does not exist");

    const missing = record(join(stageDir(proj), `${STAGE}-questions.md`));
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("questions file does not exist");
  });

  test("off accepts the early save the same way as relaxed", () => {
    const proj = project("off");
    const questions = join(stageDir(proj), `${STAGE}-questions.md`);
    writeFileSync(artifact(proj), "# Requirements\n");
    recordArtifactWriteViaHook(proj, artifact(proj), "Write");
    confirm(proj, questions);
    const checked = evidence(proj);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.acceptedChanges).toHaveLength(1);
    expect(checked.acceptedChanges?.[0]).toMatchObject({
      checkpoint: "summary-confirmation",
      notice: `${artifactRelative(proj)} was saved before you confirmed the current summary; carrying on.`,
    });
    const gate = run(STATE_TOOL, ["gate-start", STAGE], proj, SUMMARY_ENV);
    expect(gate.status, gate.stderr).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(1);
  });

  test("strict is today's refusal", () => {
    const proj = project("strict");
    const questions = join(stageDir(proj), `${STAGE}-questions.md`);
    writeFileSync(artifact(proj), "# Requirements\n");
    recordArtifactWriteViaHook(proj, artifact(proj), "Write");
    confirm(proj, questions);
    const checked = evidence(proj);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.refusal?.code).toBe("SUMMARY_ARTIFACT_UNAUTHORIZED");
    expect(checked.message).toContain("was last saved before the confirmed answers");
    const refused = run(STATE_TOOL, ["gate-start", STAGE], proj, SUMMARY_ENV);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("was last saved before the confirmed answers");
    expect(acceptedRows(proj)).toHaveLength(0);
  });

  test("an output with no recorded write is missing evidence, not a change: refused under both values", () => {
    for (const mode of ["strict", "relaxed"] as const) {
      const proj = project(mode);
      const questions = join(stageDir(proj), `${STAGE}-questions.md`);
      confirm(proj, questions);
      // The output exists on disk but no ARTIFACT_* row records who saved it.
      writeFileSync(artifact(proj), "# Requirements\n");
      const checked = evidence(proj);
      expect(checked.ok, mode).toBe(false);
      if (checked.ok) return;
      expect(checked.refusal?.code).toBe("SUMMARY_ARTIFACT_UNAUTHORIZED");
      expect(checked.message).toContain("has no recorded write");
      expect(acceptedRows(proj)).toHaveLength(0);
    }
  });
});

describe("t335 (4) an invalid memory Mode is the validation error at the checkpoint", () => {
  function declareInvalidMode(proj: string): string {
    const path = join(proj, "aidlc", "spaces", "default", "memory", "project.md");
    const content = readFileSync(path, "utf-8");
    expect(content).toContain("## Guard Policy\n");
    writeFileSync(path, content.replace("## Guard Policy\n", "## Guard Policy\n\nMode: sometimes\n"));
    return path;
  }


  test("the summary checkpoint names the file and the allowed values, not a swallowed strict refusal", () => {
    const proj = project("relaxed");
    const questions = join(stageDir(proj), `${STAGE}-questions.md`);
    // An output saved before the confirmation: the governed branch, which under
    // a swallowed strict would be the unauthorized-output refusal.
    writeFileSync(artifact(proj), "# Requirements\n");
    recordArtifactWriteViaHook(proj, artifact(proj), "Write");
    confirm(proj, questions);
    const path = declareInvalidMode(proj);
    const refused = run(STATE_TOOL, ["gate-start", STAGE], proj, SUMMARY_ENV);
    expect(refused.status).not.toBe(0);
    expectValidationError(refused.stderr, path);
    expect(refused.stderr).not.toContain("was last saved before the confirmed answers");
    expect(acceptedRows(proj)).toHaveLength(0);
  });

  test("the review checkpoint names the file and the allowed values, not a stale-receipt refusal", () => {
    const proj = project("relaxed");
    recordReadyReview(proj);
    expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
    editReviewedArtifact(proj);
    const path = declareInvalidMode(proj);
    const refused = run(STATE_TOOL, ["approve", STAGE], proj);
    expect(refused.status).not.toBe(0);
    expectValidationError(refused.stderr, path);
    expect(refused.stderr).not.toContain("changed after");
    expect(acceptedRows(proj)).toHaveLength(0);
  });

  test("a checkpoint that met no input change reads nothing: the invalid value does not stop it", () => {
    // The setting is read only where an input changed after an approval. An
    // output saved after the confirmation, and a reviewed output left alone,
    // pass the same gate with the invalid memory value in place.
    const summary = project("relaxed");
    confirm(summary, join(stageDir(summary), `${STAGE}-questions.md`));
    writeFileSync(artifact(summary), "# Requirements\n");
    recordArtifactWriteViaHook(summary, artifact(summary), "Write");
    declareInvalidMode(summary);
    const opened = run(STATE_TOOL, ["gate-start", STAGE], summary, SUMMARY_ENV);
    expect(opened.status, opened.stderr).toBe(0);
    expect(opened.stderr).not.toContain("Invalid Guard Policy Mode");

    const review = project("relaxed");
    recordReadyReview(review);
    declareInvalidMode(review);
    const gate = run(STATE_TOOL, ["gate-start", STAGE], review);
    expect(gate.status, gate.stderr).toBe(0);
    expect(gate.stderr).not.toContain("Invalid Guard Policy Mode");
  });
});

describe("t335 (5) a team-owned Unit gate runs the same checkpoint", () => {
  const UNIT_STAGE = "functional-design";
  const UNIT_REVIEWER = "aidlc-architecture-reviewer-agent";
  const UNIT = "alpha";
  const UNIT_ENV = { ...TEST_ENV, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" };

  /** A Construction project under team ownership, one Unit, functional-design in progress. */
  function teamProject(mode: Mode): string {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    writeFileSync(
      seededStateFile(proj),
      [
        "# AI-DLC State Tracking",
        "",
        "## Project Information",
        "- **Project**: team unit change control test",
        "- **Project Type**: Greenfield",
        "- **Scope**: feature",
        "- **State Version**: 8",
        "- **Skeleton Stance**: on",
        "",
        "## Runtime State",
        "- **Revision Count**: 0",
        "- **Construction Iteration**: unit-major",
        "- **Unit Ownership**: team",
        "",
        "## Scope Configuration",
        "- **Stages to Execute**: all",
        "- **Stages to Skip**: none",
        "- **Depth**: Standard",
        "- **Test Strategy**: Standard",
        `- **Guard Policy**: ${mode} (set by you)`,
        "",
        "## Stage Progress",
        "",
        "### CONSTRUCTION PHASE",
        `- [-] ${UNIT_STAGE} \u2014 EXECUTE`,
        "- [ ] nfr-requirements \u2014 EXECUTE",
        "- [ ] nfr-design \u2014 EXECUTE",
        "- [ ] infrastructure-design \u2014 EXECUTE",
        "- [ ] code-generation \u2014 EXECUTE",
        "- [ ] build-and-test \u2014 EXECUTE",
        "",
        "## Current Status",
        "- **Lifecycle Phase**: CONSTRUCTION",
        `- **Current Stage**: ${UNIT_STAGE}`,
        "- **Status**: Running",
        "- **Last Updated**: 2026-08-20T00:00:00Z",
        "",
      ].join("\n"),
    );
    seedBoltDag(proj, [UNIT]);
    return proj;
  }

  function unitDir(proj: string): string {
    const dir = join(seededRecordDir(proj), "construction", UNIT, UNIT_STAGE);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function reviewedUnitArtifact(proj: string): string {
    return join(unitDir(proj), "functional-spec.md");
  }

  function settleUnit(proj: string): void {
    const started = run(STATE_TOOL, ["unit", "start", "--stage", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(started.status, started.stderr).toBe(0);
    for (const name of ["entities", "rules", "functional-spec", "traceability"]) {
      writeFileSync(join(unitDir(proj), artifactFilename(name)), `# ${name} for ${UNIT}\n`);
    }
    const completed = run(STATE_TOOL, ["unit", "complete", "--stage", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(completed.status, completed.stderr).toBe(0);
    const base = ["review", "--stage", UNIT_STAGE, "--reviewer", UNIT_REVIEWER, "--unit", UNIT, "--iteration", "1"];
    const requested = run(LOG_TOOL, base, proj, UNIT_ENV);
    expect(requested.status, requested.stderr).toBe(0);
    appendFileSync(
      reviewedUnitArtifact(proj),
      `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${UNIT_REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`,
      "utf-8",
    );
    const done = run(LOG_TOOL, [...base, "--verdict", "READY"], proj, UNIT_ENV);
    expect(done.status, done.stderr).toBe(0);
  }

  function editReviewedUnitArtifact(proj: string): void {
    appendFileSync(reviewedUnitArtifact(proj), "\nA rule added after the review.\n", "utf-8");
    appendAuditEntry(
      "ARTIFACT_UPDATED",
      {
        File: reviewedUnitArtifact(proj),
        Tool: "Edit",
        Unit: UNIT,
        Context: `construction > ${UNIT} > ${UNIT_STAGE} > functional-spec.md`,
      },
      proj,
    );
  }

  // The settled review and repeated gate checks span multiple CLI processes.
  test("relaxed keeps the Unit's verdict, writes the row for the Unit once, and tells the human", () => {
    const proj = teamProject("relaxed");
    settleUnit(proj);
    editReviewedUnitArtifact(proj);
    const gate = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(gate.status, gate.stderr).toBe(0);
    const relativeArtifact = relative(proj, reviewedUnitArtifact(proj)).replaceAll("\\", "/");
    expect(printedNotices(gate.stdout)).toEqual([
      `${relativeArtifact} changed after the alpha Unit was reviewed; carrying on.`,
    ]);
    const rows = acceptedRows(proj);
    expect(rows).toHaveLength(1);
    expect(auditBlockField(rows[0].block, "Unit")).toBe(UNIT);
    expect(unitPlainName("u1-note-store")).toBe("note store");
    expect(unitPlainName("payments_api")).toBe("payments api");
    expect(auditBlockField(rows[0].block, "Checkpoint")).toBe("review-receipt");
    // The verdict stands as recorded; the gate presented again writes nothing more.
    expect(reviewCompletedRows(proj)).toHaveLength(1);
    const again = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(again.status, again.stderr).toBe(0);
    expect(printedNotices(again.stdout)).toEqual([]);
    expect(acceptedRows(proj)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Each Unit's kept change was said once, when it was kept: neither the Unit's
  // own brief nor the stage's final gate says it again.
  test("a Unit's kept change is said once, when it is kept, and no brief repeats it", () => {
    const proj = teamProject("relaxed");
    settleUnit(proj);
    editReviewedUnitArtifact(proj);
    const gate = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(gate.status, gate.stderr).toBe(0);
    const relativeArtifact = relative(proj, reviewedUnitArtifact(proj)).replaceAll("\\", "/");
    // Another Unit's change, already said once when it was kept.
    appendAuditEntry(
      "CHANGE_ACCEPTED",
      {
        Stage: UNIT_STAGE,
        Unit: "beta",
        Checkpoint: "review-receipt",
        Changed: "src/beta.js",
        Details: "src/beta.js changed after Unit beta's review; carrying on.",
      },
      proj,
    );
    const own = run(BRIEF_TOOL, ["review", "--stage", UNIT_STAGE, "--unit", UNIT, "--why", "first"], proj, UNIT_ENV);
    expect(own.status, own.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([
      `${relativeArtifact} changed after the alpha Unit was reviewed; carrying on.`,
    ]);
    expect(own.stdout).not.toContain("Changed after review");
    expect(own.stdout).not.toContain("src/beta.js");
    const final = run(BRIEF_TOOL, ["review", "--stage", UNIT_STAGE, "--why", "first"], proj, UNIT_ENV);
    expect(final.status, final.stderr).toBe(0);
    expect(final.stdout).not.toContain("Changed after review");
    expect(final.stdout).not.toContain("src/beta.js");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("strict is today's refusal for the Unit", () => {
    const proj = teamProject("strict");
    settleUnit(proj);
    editReviewedUnitArtifact(proj);
    const refused = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(`Refusing gate for unit \\"${UNIT}\\"`);
    expect(acceptedRows(proj)).toHaveLength(0);
  });

  test("a hand edit of the Unit's document is said as its stage's documents", () => {
    const proj = teamProject("relaxed");
    settleUnit(proj);
    appendFileSync(reviewedUnitArtifact(proj), "\nA rule added by hand.\n", "utf-8");
    const gate = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(gate.status, gate.stderr).toBe(0);
    expect(printedNotices(gate.stdout)).toEqual([
      "The alpha Unit's Functional Design documents changed after they were reviewed; carrying on.",
    ]);
    expect(acceptedRows(proj)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an invalid memory Mode is the validation error at the Unit gate", () => {
    const proj = teamProject("relaxed");
    settleUnit(proj);
    editReviewedUnitArtifact(proj);
    const path = join(proj, "aidlc", "spaces", "default", "memory", "project.md");
    expect(readFileSync(path, "utf-8")).toContain("## Guard Policy\n");
    writeFileSync(
      path,
      readFileSync(path, "utf-8").replace("## Guard Policy\n", "## Guard Policy\n\nMode: sometimes\n"),
    );
    const refused = run(STATE_TOOL, ["gate-start", UNIT_STAGE, "--unit", UNIT], proj, UNIT_ENV);
    expect(refused.status).not.toBe(0);
    expectValidationError(refused.stderr, path);
    expect(refused.stderr).not.toContain("Refusing gate for unit");
    expect(acceptedRows(proj)).toHaveLength(0);
  });
});

describe("t335 (3) never relaxed: the human gate, the plan stop, and an in-progress review refuse identically; the two lowered fences stand aside", () => {
  function pair(build: (mode: Mode) => { proj: string; out: string }) {
    const strict = build("strict");
    const relaxed = build("relaxed");
    const off = build("off");
    return {
      strict: strict.out,
      relaxed: replaceProjectRoot(relaxed.out, relaxed.proj, strict.proj),
      off: replaceProjectRoot(off.out, off.proj, strict.proj),
    };
  }

  test("a human gate: approving without a human turn refuses identically, under off too", () => {
    const outcomes: Record<string, string> = {};
    let strictProj = "";
    for (const mode of ["strict", "relaxed", "off"] as const) {
      const proj = project(mode);
      if (mode === "strict") strictProj = proj;
      recordReadyReview(proj);
      expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
      const refused = run(STATE_TOOL, ["approve", STAGE, "--user-input", "Approve"], proj, {
        ...TEST_ENV,
        AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
      });
      expect(refused.status, mode).not.toBe(0);
      outcomes[mode] = refused.stderr.replaceAll(proj, strictProj);
    }
    expect(outcomes.relaxed).toBe(outcomes.strict);
    expect(outcomes.off).toBe(outcomes.strict);
    expect(outcomes.strict).toContain("no new human reply has been received");
  });

  test.each(["strict", "relaxed", "off"] as const)("Plan Approval under %s requires initial artifacts and a human before permitting continuation", (mode) => {
    const proj = project(mode);
    const env = { ...testGuardEnvironment(process.env, "production"), AIDLC_UNATTENDED: "0" };
    const statePath = seededStateFile(proj);
    const state = readFileSync(statePath, "utf-8")
      .replace(/^- \*\*Current Stage\*\*:.*$/m, "- **Current Stage**: code-generation")
      .replace("- [ ] code-generation", "- [-] code-generation");
    writeFileSync(statePath, state);
    mkdirSync(join(proj, "src"));
    writeFileSync(join(proj, "src", "base.ts"), "export const base = true;\n");
    writeActiveDirectiveMarker(proj, {
      kind: "run-stage", stage: "code-generation", state_sha256: stateDigest(state),
    });
    const contract = resolveTestingPosture(proj);
    const dispatch = () => runHook(GUARD_HOOK, proj, {
      hook_event_name: "PreToolUse",
      tool_name: "Task",
      tool_input: {
        subagent_type: "aidlc-developer-agent",
        prompt: `AIDLC-STAGE: code-generation\nAIDLC-TESTING-CONTRACT: ${contract.contract_sha256}${WORKER_BRIEF_SECTIONS_FIXTURE}`,
      },
      cwd: proj,
    }, env);
    const approvalRows = () => readAuditShardEvents(proj)
      .filter((entry) => entry.event === "PLAN_APPROVAL_RECORDED");
    const stoodAside = () => readAuditShardEvents(proj).filter((entry) =>
      entry.event === "GUARD_STOOD_ASIDE" && auditBlockField(entry.block, "Guard") === "plan-approval");
    const assertFence = () => {
      expect(decideFence(proj, "plan-approval").fenceSetting).toBe(mode === "strict" ? "on" : "off");
      expect(readFileSync(statePath, "utf-8")).toBe(state);
    };
    const assertBlocked = (reason: string) => {
      assertFence();
      const blocked = dispatch();
      expect(blocked.code, blocked.stderr).toBe(2);
      expect(blocked.stderr).toContain(reason);
      if (mode !== "strict") {
        expect(blocked.stderr).toContain(" The plan-approval setting is unchanged.");
      }
      expect(blocked.stdout).toBe("");
      expect(approvalRows()).toHaveLength(0);
      expect(stoodAside()).toHaveLength(0);
      assertFence();
    };
    assertBlocked("code-generation-plan.md");
    const dir = join(seededRecordDir(proj), "construction", "code-generation");
    mkdirSync(dir, { recursive: true });
    const plan = join(dir, "code-generation-plan.md");
    writeFileSync(plan, `# Plan\n\nImplement the fix.\n\n${renderTestingContract(contract)}`);
    assertBlocked("unit-test-instructions.md");
    writeFileSync(join(dir, "unit-test-instructions.md"), "# Tests\n\nRun the regression suite.\n");
    const questions = join(dir, "code-generation-questions.md");
    writeFileSync(questions, "## Plan Approval\n[Answer]:\n");
    const fingerprint = run(join(TOOLS, "aidlc-testing-posture.ts"),
      ["fingerprint", "--stage-level"], proj, env);
    expect(fingerprint.status, fingerprint.stderr).toBe(0);
    writeFileSync(questions,
      `## Plan Approval\n${fingerprint.stdout.trim()}\nA. Approve Plan\nB. Request Changes\n[Answer]:\n`);
    assertBlocked("the plan is not approved yet");

    const session = `t335-plan-${mode}`;
    appendAuditEntry("SESSION_STARTED", { Source: "startup", Session: session }, proj);
    const identity = ["--stage", "code-generation", "--checkpoint", "plan-approval",
      "--questions-file", questions, "--session", session, "--stage-level"];
    const decision = run(LOG_TOOL, ["decision", ...identity,
      "--decision", "Approve this exact Code Generation plan?", "--options", "Approve Plan,Request Changes"], proj, env);
    expect(decision.status, decision.stderr).toBe(0);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace("[Answer]:", "[Answer]: Approve Plan"));
    const selfAnswered = run(LOG_TOOL, ["answer", ...identity, "--details", "Approve Plan"], proj, env);
    expect(selfAnswered.status, selfAnswered.stdout).not.toBe(0);
    expect(selfAnswered.stderr).toContain("requires the person's reply to this prompt, in this session");
    // The answer line written in the file approves nothing: the engine's receipt decides.
    assertBlocked("the plan is not approved yet");
    const human = runHook(join(TOOLS, "aidlc.ts"), proj, {
      hook_event_name: "UserPromptSubmit", session_id: session, cwd: proj, prompt: "Approve Plan",
    }, env, ["engine", "hook", "record-human-turn"]);
    expect(human.code, human.stderr).toBe(0);
    const answer = run(LOG_TOOL, ["answer", ...identity, "--details", "Approve Plan"], proj, env);
    expect(answer.status, answer.stderr).toBe(0);
    const approvals = approvalRows();
    expect(approvals).toHaveLength(1);
    const receiptDir = join(sessionsDir(proj), "plan-approval");
    const receipts = () => Object.fromEntries(readdirSync(receiptDir)
      .filter((name) => /^receipt-.*\.json$/.test(name))
      .map((name) => [name, JSON.parse(readFileSync(join(receiptDir, name), "utf-8"))]));
    const approvedReceipts = receipts();
    expect(Object.keys(approvedReceipts)).toHaveLength(1);
    const [receiptName, receipt] = Object.entries(approvedReceipts)[0];
    expect(receipt.choice).toBe("Approve Plan");
    expect(receipt.session).toBe(session);
    expect(receipt.status).toBe("approved");
    expect(receipt.override).toBeUndefined();
    const approvedQuestions = readFileSync(questions, "utf-8");
    const generation = dispatch();
    expect(generation.code, generation.stderr).toBe(0);
    expect(generation.stdout).toBe("");
    expect(stoodAside()).toHaveLength(0);

    appendFileSync(plan, "\nAlso cover the adjacent edge case.\n");
    const continuation = dispatch();
    expect(continuation.code, continuation.stderr).toBe(mode === "strict" ? 2 : 0);
    if (mode === "relaxed") {
      expect(continuation.stdout).toContain(
        "Continuing past the plan re-approval check because it is off for this piece of work (guard policy relaxed (set by you)). Recorded in the audit trail: dispatch of aidlc-developer-agent",
      );
    } else if (mode === "off") {
      // Off means off: the row records the pass and nothing is said.
      expect(continuation.stdout).not.toContain("Continuing past");
    }
    expect(stoodAside()).toHaveLength(mode === "strict" ? 0 : 1);
    expect(approvalRows()).toEqual(approvals);
    expect(readFileSync(questions, "utf-8")).toBe(approvedQuestions);
    expect(receipts()).toEqual({ [receiptName]: { ...receipt, status: "generation" } });
    assertFence();
  });

  test("the autonomous-mode plan stop: an autonomous swarm prepare without approved plans refuses identically", () => {
    const outcome = pair((mode) => {
      const proj = project(mode);
      const statePath = seededStateFile(proj);
      let state = readFileSync(statePath, "utf-8").replace(
        /^- \*\*Current Stage\*\*:.*$/m,
        "- **Current Stage**: code-generation",
      );
      state = setField(state, "Construction Autonomy Mode", "autonomous");
      if (!state.includes("**Construction Autonomy Mode**")) {
        state = state.replace(
          /^(- \*\*Revision Count\*\*:.*)$/m,
          "$1\n- **Construction Autonomy Mode**: autonomous",
        );
      }
      writeFileSync(statePath, state);
      const refused = run(
        join(TOOLS, "aidlc-swarm.ts"),
        ["prepare", "--batch", "1", "--units", "alpha"],
        proj,
      );
      expect(refused.status).not.toBe(0);
      return { proj, out: `${refused.stdout}${refused.stderr}` };
    });
    expect(outcome.relaxed).toBe(outcome.strict);
    expect(outcome.off).toBe(outcome.strict);
    expect(outcome.strict.length).toBeGreaterThan(0);
  });

  test("the observer barrier: a framework record write during the human's answer is judged identically; only the output write follows the fence", () => {
    const outcomes: Record<string, { forged: string; write: number }> = {};
    let strictProj = "";
    for (const mode of ["strict", "relaxed", "off"] as const) {
      const proj = project(mode);
      if (mode === "strict") strictProj = proj;
      recordReadyReview(proj);
      expect(run(STATE_TOOL, ["gate-start", STAGE], proj).status).toBe(0);
      const blocked = runHook(FREEZE_HOOK, proj, {
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: join(stageDir(proj), ".aidlc-engine/reviews", "forged.json") },
      });
      const write = runHook(FREEZE_HOOK, proj, {
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: artifact(proj) },
      });
      outcomes[mode] = {
        forged: `${blocked.code}\n${blocked.stderr.replaceAll(proj, strictProj)}`,
        write: write.code,
      };
    }
    expect(outcomes.relaxed.forged).toBe(outcomes.strict.forged);
    expect(outcomes.off.forged).toBe(outcomes.strict.forged);
    expect(outcomes.strict.write).toBe(2);
    expect(outcomes.relaxed.write).toBe(0);
    expect(outcomes.off.write).toBe(0);
  });

  test("the review-freeze hook judges a write during a review in progress identically under every value", () => {
    const outcome = pair((mode) => {
      const proj = project(mode);
      const dir = stageDir(proj);
      for (const name of ["requirements.md", `${STAGE}-questions.md`]) {
        writeFileSync(join(dir, name), `# ${name}\n`);
      }
      const requested = run(
        LOG_TOOL,
        ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "1"],
        proj,
      );
      expect(requested.status, requested.stderr).toBe(0);
      const inProgress = runHook(FREEZE_HOOK, proj, {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: artifact(proj) },
      });
      return { proj, out: `${inProgress.code}\n${inProgress.stderr}` };
    });
    expect(outcome.relaxed).toBe(outcome.strict);
    expect(outcome.off).toBe(outcome.strict);
  });
});

describe("t335 (6) the review command takes no workflow selector", () => {
  // The selection-aware Guard Policy surfaces are config-change, scope-change,
  // status, intent-create, aidlc-state.ts, and validate-grid. The review command
  // is not one of them: a selector is refused before anything is resolved,
  // written, or requested, with the sentence the conductor is told to act on.
  const REFUSAL =
    "The review command does not accept --intent/--space selectors. Switch to the target workspace first.";

  for (const selector of [["--space", "alt"], ["--intent", "some-intent"]]) {
    test(`${selector[0]} exits 1 with the exact sentence, requests nothing, writes no request file`, () => {
      const proj = project("relaxed");
      const dir = stageDir(proj);
      for (const name of ["requirements.md", `${STAGE}-questions.md`]) {
        writeFileSync(join(dir, name), `# ${name}\n`);
      }
      const refused = run(
        LOG_TOOL,
        ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "1", ...selector],
        proj,
      );
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stderr.trim().split("\n").pop()!)).toEqual({ error: REFUSAL });
      expect(refused.stdout).toBe("");
      expect(
        readAuditShardEvents(proj).filter((entry) => entry.event === "REVIEW_REQUESTED"),
      ).toHaveLength(0);
      expect(existsSync(join(seededRecordDir(proj), ".aidlc-engine/reviews"))).toBe(false);
    });
  }
});

// The agent's own fixes before the gate (stage-protocol-reviewer.md, "Your own
// points before the gate"). The one re-check after them covers the change, so
// the gate says nothing about it and shows the point the reviewer found fixed.
// A re-check that did not finish covers nothing: the change was recorded and
// said when it was asked again. A review the person asks for after a change
// stays theirs, never the agent's re-check.
describe("t335 the agent's own fixes before the gate", () => {
  const POINT = "| Minor | requirements.md > Sources | A source the requirements cite is missing from Sources | Add it to Sources |";
  const OFFER = "Do you want me to have the new approach checked before you decide?";
  const pass = (iteration: number) => ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", String(iteration)];

  function embeddedReview(iteration: number, rows: readonly string[], prior: readonly string[] = []): string {
    return `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n### Findings\n\n` +
      "**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n" + prior.map((row) => `${row}\n`).join("") +
      "\n**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n" +
      rows.map((row) => `${row}\n`).join("");
  }

  function reviewWithPoint(proj: string): void {
    const dir = stageDir(proj);
    for (const name of ["requirements.md", `${STAGE}-questions.md`]) {
      const path = join(dir, name);
      if (!existsSync(path)) writeFileSync(path, `# ${name}\n`);
    }
    expect(run(LOG_TOOL, pass(1), proj).status).toBe(0);
    appendFileSync(artifact(proj), embeddedReview(1, [POINT]), "utf-8");
    const completed = run(LOG_TOOL, [...pass(1), "--verdict", "READY"], proj);
    expect(completed.status, completed.stderr).toBe(0);
  }

  test("off: after the re-check the gate says nothing about the change, and the fixed point reads as fixed by the reviewer", () => {
    const proj = project("off");
    reviewWithPoint(proj);
    editReviewedArtifact(proj);
    const requested = run(LOG_TOOL, pass(2), proj);
    expect(requested.status, requested.stderr).toBe(0);
    appendFileSync(artifact(proj), embeddedReview(2, [], ["| R-01 | Fixed | Minor | Sources names it now |"]), "utf-8");
    const completed = run(LOG_TOOL, [...pass(2), "--verdict", "READY"], proj);
    expect(completed.status, completed.stderr).toBe(0);
    const reported = run(ORCHESTRATE_TOOL, ["report", "--stage", STAGE, "--result", "awaiting-approval"], proj);
    expect(reported.status, reported.stderr).toBe(0);
    const said = printedNotices(reported.stdout).join(" ");
    expect(said).not.toContain("carrying on");
    expect(reported.stdout).not.toContain(OFFER);
    expect(acceptedRows(proj)).toHaveLength(0);
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "first"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).not.toContain("Changed after review");
    expect(brief.stdout).not.toContain("**Changed upstream:**");
    expect(brief.stdout).toContain("Resolved (reviewer)");
  });

  test("off: a re-check that did not finish covers nothing, and the change was said when it was asked again", () => {
    const proj = project("off");
    reviewWithPoint(proj);
    editReviewedArtifact(proj);
    expect(run(LOG_TOOL, pass(2), proj).status).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(0);
    const retried = run(LOG_TOOL, [...pass(2), "--retry-pending"], proj);
    expect(retried.status, retried.stderr).toBe(0);
    expect(acceptedRows(proj)).toHaveLength(1);
    expect(printedNotices(retried.stdout).join(" ")).toContain("changed after the Requirements Analysis review; carrying on.");
    const fallback = run(LOG_TOOL, [...pass(2), "--verdict", "NOT-READY"], proj);
    expect(fallback.status, fallback.stderr).toBe(0);
    // No finished review saw the change, so the gate offers to have it checked.
    const reported = run(ORCHESTRATE_TOOL, ["report", "--stage", STAGE, "--result", "awaiting-approval"], proj);
    expect(reported.status, reported.stderr).toBe(0);
    expect(reported.stdout).toContain(OFFER);
    const brief = run(BRIEF_TOOL, ["review", "--stage", STAGE, "--why", "first"], proj);
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).toContain("The review did not finish");
    expect(brief.stdout).not.toContain("Resolved (reviewer)");
  });

  test("off: a review the person asks for after the change stays theirs, with their words on its row", () => {
    const proj = project("off");
    reviewWithPoint(proj);
    editReviewedArtifact(proj);
    const asked = personAsks(proj, "review it again");
    const requested = run(LOG_TOOL, [...pass(2), "--person-asked", "--message", asked], proj);
    expect(requested.status, requested.stderr).toBe(0);
    const row = readAuditShardEvents(proj).filter((entry) => entry.event === "REVIEW_REQUESTED").at(-1)!;
    expect(auditBlockField(row.block, "Person Asked")).toBe("true");
    expect(auditBlockField(row.block, "Recovery")).toBeNull();
  });
});
