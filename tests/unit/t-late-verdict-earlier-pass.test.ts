// covers: function:freshReviewReceipts, subcommand:aidlc-state:approve, audit:REVIEW_COMPLETED
//
// #931: review receipts were read in the order they were written. A verdict
// recorded late for an earlier review pass (iteration 1, recorded after
// iteration 2's READY) became the newest receipt and took the place of the
// later pass's verdict, so the gate refused again for the opposite reason, and
// `--retry-pending` was gone: the late verdict had answered the request it
// retries. Now a verdict for an earlier pass than one already judged answers
// its own request and leaves the later pass's verdict standing, when the
// earlier pass was also asked for first. Verdicts for the same pass, a single
// receipt, and a pass asked after the later one was judged (a new attempt:
// Request Changes, a reopen, a Unit built again) read as before.
//
// The log tool no longer starts a pass while an earlier one waits for its
// verdict (REVIEW_VERDICT_PENDING), so the ledgers here are written the way a
// release before that guard wrote them: REVIEW_REQUESTED and REVIEW_COMPLETED
// rows bound by Artifact Fingerprint alone (appendAuditEntry), the shape a
// project carried across the upgrade still holds. Read back with
// freshReviewReceipts, and the stage's approval through the real state tool
// (DIST tree).

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  freshReviewReceipts,
  resolveStage,
  REVIEW_RECORDS_DIR,
  reviewArtifactFingerprint,
  reviewAttemptAccounting,
  reviewAttemptWindow,
  setGuardPolicyLine,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupTestProject,
  createTestProject,
  REPO_ROOT,
  seedAuditFile,
  seedBoltDagBatches,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";

process.env.AIDLC_DISABLE_SENSORS = "1";
setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const STATE_TOOL = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-state.ts");
const STAGE = "requirements-analysis";
const REVIEWER = "aidlc-product-lead-agent";
const UNIT_STAGE = "functional-design";
const UNIT_REVIEWER = "aidlc-architecture-reviewer-agent";
const UNITS = ["unit-alpha", "unit-beta"];
const NFR_STAGE = "nfr-requirements";

type Verdict = "READY" | "NOT-READY";
type Receipts = ReturnType<typeof freshReviewReceipts>;

const projects: string[] = [];
afterAll(() => {
  for (const p of projects) cleanupTestProject(p);
});

function project(): string {
  const p = createTestProject();
  projects.push(p);
  seedStateFile(p, "state-mid-inception.md");
  seedAuditFile(p);
  const sf = seededStateFile(p);
  // feature scope with Units Generation run: functional-design is reviewed per Unit.
  writeFileSync(
    sf,
    readFileSync(sf, "utf-8")
      .replace("- **Scope**: bugfix", "- **Scope**: feature")
      .replace("- [ ] units-generation — SKIP (bugfix scope)", "- [ ] units-generation — EXECUTE"),
  );
  seedBoltDagBatches(p, [UNITS]);
  const inception = join(seededRecordDir(p), "inception", STAGE);
  mkdirSync(inception, { recursive: true });
  writeFileSync(join(inception, "requirements.md"), "# Requirements\n\nfirst draft\n");
  writeFileSync(join(inception, "requirements-analysis-questions.md"), "# Questions\n");
  for (const unit of UNITS) {
    const design = join(seededRecordDir(p), "construction", unit, UNIT_STAGE);
    mkdirSync(design, { recursive: true });
    for (const name of ["entities.md", "rules.md", "traceability.json"]) writeFileSync(join(design, name), `# ${name}\n`);
    writeFileSync(join(design, "functional-spec.md"), "# Spec\n\nfirst draft\n");
    const nfr = join(seededRecordDir(p), "construction", unit, NFR_STAGE);
    mkdirSync(nfr, { recursive: true });
    for (const name of [
      "performance-requirements.md", "security-requirements.md", "scalability-requirements.md",
      "reliability-requirements.md", "observability-requirements.md", "tech-stack-decisions.md",
    ]) writeFileSync(join(nfr, name), `# ${name}\n`);
    writeFileSync(join(nfr, "traceability.json"), "{}\n");
  }
  return p;
}

function stageOf(slug: string) {
  const stage = resolveStage(slug);
  if (!stage) throw new Error(`${slug} missing from the stage graph`);
  return stage;
}

/** One pass's half: the request, or its verdict, bound to the outputs as they are now. */
function row(p: string, kind: "request" | Verdict, iteration: number, unit?: string): void {
  const slug = unit ? UNIT_STAGE : STAGE;
  const fingerprint = reviewArtifactFingerprint(p, stageOf(slug), unit);
  if (fingerprint === null) throw new Error(`${slug} outputs missing`);
  const fields: Record<string, string> = {
    Stage: slug,
    Reviewer: unit ? UNIT_REVIEWER : REVIEWER,
    Iteration: String(iteration),
    ...(unit ? { Unit: unit } : {}),
    "Artifact Fingerprint": fingerprint,
  };
  if (kind === "request") appendAuditEntry("REVIEW_REQUESTED", fields, p);
  else appendAuditEntry("REVIEW_COMPLETED", { ...fields, Verdict: kind }, p);
}

/** A late verdict: recorded now, about the outputs as pass `iteration` saw them. */
function lateVerdict(p: string, verdict: Verdict, iteration: number, requested: string, unit?: string): void {
  const fields: Record<string, string> = {
    Stage: unit ? UNIT_STAGE : STAGE,
    Reviewer: unit ? UNIT_REVIEWER : REVIEWER,
    Iteration: String(iteration),
    ...(unit ? { Unit: unit } : {}),
    "Artifact Fingerprint": requested,
    Verdict: verdict,
  };
  appendAuditEntry("REVIEW_COMPLETED", fields, p);
}

function fingerprintNow(p: string, unit?: string): string {
  const fingerprint = reviewArtifactFingerprint(p, stageOf(unit ? UNIT_STAGE : STAGE), unit);
  if (fingerprint === null) throw new Error("outputs missing");
  return fingerprint;
}

function repair(p: string, text: string, unit?: string): void {
  if (unit) writeFileSync(join(seededRecordDir(p), "construction", unit, UNIT_STAGE, "functional-spec.md"), `# Spec\n\n${text}\n`);
  else writeFileSync(join(seededRecordDir(p), "inception", STAGE, "requirements.md"), `# Requirements\n\n${text}\n`);
}

function receipts(p: string, slug: string, reviewClass?: "advisory" | "adversarial"): Receipts {
  return freshReviewReceipts(p, readFileSync(seededStateFile(p), "utf-8"), stageOf(slug), reviewClass ? { reviewClass } : {});
}

function approve(p: string): { status: number; out: string } {
  const sf = seededStateFile(p);
  writeFileSync(sf, readFileSync(sf, "utf-8").replace("- [-] requirements-analysis — EXECUTE", "- [?] requirements-analysis — EXECUTE"));
  const r = spawnSync(process.execPath, [STATE_TOOL, "approve", STAGE, "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: p,
      AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
  });
  return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** The issue's ledger: pass 1 asked, repaired with no verdict, pass 2 asked and judged. Returns pass 1's fingerprint. */
function holeThenSecondPass(p: string, second: Verdict, unit?: string): string {
  row(p, "request", 1, unit);
  const first = fingerprintNow(p, unit);
  repair(p, "repaired draft", unit);
  row(p, "request", 2, unit);
  row(p, second, 2, unit);
  return first;
}

/** A Unit pass's half on any per-Unit stage. */
function unitRow(p: string, slug: string, kind: "request" | Verdict, iteration: number, unit: string): void {
  const fingerprint = reviewArtifactFingerprint(p, stageOf(slug), unit);
  if (fingerprint === null) throw new Error(`${slug} outputs missing`);
  const fields = { Stage: slug, Reviewer: UNIT_REVIEWER, Iteration: String(iteration), Unit: unit, "Artifact Fingerprint": fingerprint };
  if (kind === "request") appendAuditEntry("REVIEW_REQUESTED", fields, p);
  else appendAuditEntry("REVIEW_COMPLETED", { ...fields, Verdict: kind }, p);
}

function reworkNfr(p: string, unit: string, text: string): void {
  writeFileSync(join(seededRecordDir(p), "construction", unit, NFR_STAGE, "security-requirements.md"), `# Security\n\n${text}\n`);
}

/** Pass 1 NOT-READY, repaired, pass 2 READY: a whole, in-order attempt. */
function twoPasses(p: string, slug: string, unit: string): void {
  unitRow(p, slug, "request", 1, unit);
  unitRow(p, slug, "NOT-READY", 1, unit);
  if (slug === NFR_STAGE) reworkNfr(p, unit, "repaired");
  else repair(p, "repaired", unit);
  unitRow(p, slug, "request", 2, unit);
  unitRow(p, slug, "READY", 2, unit);
}

function nextSecond(): void {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === second) {}
}

/** The pass the log tool asks for next (its request numbering). */
function nextPass(p: string, slug: string, unit: string): number {
  const state = readFileSync(seededStateFile(p), "utf-8");
  const stage = stageOf(slug);
  return reviewAttemptAccounting(p, reviewAttemptWindow(p, state, stage), state, stage, UNIT_REVIEWER, unit, undefined).requestCount + 1;
}

/** `aidlc-jump reopen --target functional-design --stages functional-design,nfr-requirements --units <unit>`. */
function reopenWithNfr(p: string, unit: string): void {
  appendAuditEntry("GATE_REJECTED", {
    Stage: UNIT_STAGE,
    "Gate Stages": `${UNIT_STAGE}, ${NFR_STAGE}`,
    "Gate Scope": "unit-end",
    Unit: unit,
    Reopen: "jump",
    Feedback: `Reopened Functional Design for unit ${unit}`,
  }, p);
}

function expectStageStands(r: Receipts, verdict: Verdict, iteration: number): void {
  expect(r.stageVerdict).toBe(verdict);
  expect(r.stageIteration).toBe(iteration);
  expect(r.stagePending).toBeNull();
  expect(r.stageStale).toBe(false);
  expect(r.awaitingVerdict?.size).toBe(0);
}

describe("#931 a verdict recorded late for an earlier pass", () => {
  test("the hole in the trail still holds the stage back until pass 1 is answered", () => {
    const p = project();
    holeThenSecondPass(p, "READY");
    const r = receipts(p, STAGE, "adversarial");
    expect(r.stageVerdict).toBeNull();
    expect(r.stagePending).toEqual({ state: "outstanding", iteration: 1, recovery: false });
    expect(r.awaitingVerdict?.has("")).toBe(true);
  });

  test("a late below-budget NOT-READY for pass 1 leaves pass 2's READY standing", () => {
    const p = project();
    const first = holeThenSecondPass(p, "READY");
    lateVerdict(p, "NOT-READY", 1, first);
    expectStageStands(receipts(p, STAGE, "adversarial"), "READY", 2);
  });

  test("a late terminal NOT-READY for pass 1 does not make pass 2's READY stale, and the stage approves", () => {
    const p = project();
    const first = holeThenSecondPass(p, "READY");
    lateVerdict(p, "NOT-READY", 1, first);
    // requirements-analysis is advisory: one pass, so pass 1's NOT-READY is terminal.
    expectStageStands(receipts(p, STAGE), "READY", 2);
    const approved = approve(p);
    expect(approved.status, approved.out).toBe(0);
    expect(readFileSync(seededStateFile(p), "utf-8")).toContain("- [x] requirements-analysis");
  });

  test("a late READY for pass 1 does not lift pass 2's NOT-READY", () => {
    const p = project();
    const first = holeThenSecondPass(p, "NOT-READY");
    lateVerdict(p, "READY", 1, first);
    expectStageStands(receipts(p, STAGE, "adversarial"), "NOT-READY", 2);
  });

  test("off: a late pass 1 whose written review is not here names nothing kept over pass 2", () => {
    const p = project();
    const sf = seededStateFile(p);
    writeFileSync(sf, setGuardPolicyLine(readFileSync(sf, "utf-8"), "off (set by you)"));
    // Rows as the log tool writes them, each naming a written review this
    // checkout does not have (another clone recorded them).
    const pass = (iteration: number, fingerprint: string, verdict?: Verdict): void => {
      const fields = {
        Stage: STAGE,
        Reviewer: REVIEWER,
        Iteration: String(iteration),
        "Artifact Fingerprint": fingerprint,
        "Request Id": `review:${String(iteration).repeat(32)}`,
      };
      if (verdict === undefined) {
        appendAuditEntry("REVIEW_REQUESTED", fields, p);
        return;
      }
      appendAuditEntry("REVIEW_COMPLETED", {
        ...fields,
        Verdict: verdict,
        "Review Record": `${REVIEW_RECORDS_DIR}/${STAGE}/stage/${"a".repeat(16)}/${iteration}.json`,
        "Review Record Digest": `sha256:${String(iteration).repeat(64)}`,
      }, p);
    };
    const first = fingerprintNow(p);
    pass(1, first);
    repair(p, "repaired draft");
    const second = fingerprintNow(p);
    pass(2, second);
    pass(2, second, "READY");
    pass(1, first, "NOT-READY");
    const r = receipts(p, STAGE, "adversarial");
    expectStageStands(r, "READY", 2);
    const kept = r.acceptedChanges.filter((change) => change.checkpoint === "review-receipt");
    expect(kept.map((change) => change.recorded)).toEqual([`sha256:${"2".repeat(64)}`]);
  });

  test("a later pass still takes over from an earlier one", () => {
    const p = project();
    row(p, "request", 1);
    row(p, "NOT-READY", 1);
    repair(p, "repaired draft");
    row(p, "request", 2);
    row(p, "READY", 2);
    expectStageStands(receipts(p, STAGE, "adversarial"), "READY", 2);
  });

  test("two verdicts for the same pass: the one written last stands, as before", () => {
    for (const [earlier, later] of [["READY", "NOT-READY"], ["NOT-READY", "READY"]] as const) {
      const p = project();
      row(p, "request", 1);
      row(p, earlier, 1);
      row(p, "request", 1);
      row(p, later, 1);
      expectStageStands(receipts(p, STAGE), later, 1);
    }
  });

  test("a single receipt reads as before", () => {
    for (const verdict of ["READY", "NOT-READY"] as const) {
      const p = project();
      row(p, "request", 1);
      row(p, verdict, 1);
      expectStageStands(receipts(p, STAGE), verdict, 1);
    }
    const p = project();
    row(p, "request", 1);
    row(p, "NOT-READY", 1);
    const r = receipts(p, STAGE, "adversarial");
    expect(r.stageVerdict).toBeNull();
    expect(r.stagePending).toEqual({ state: "repair-required", iteration: 1, recovery: false });
  });

  test("after Request Changes, pass 1 of the new attempt is read, not set below the old pass 2", () => {
    const p = project();
    holeThenSecondPass(p, "READY");
    // Second-precision timestamps: the rejection must not share a second with
    // the receipts it ends.
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("GATE_REJECTED", { Stage: STAGE, Feedback: "add the missing case" }, p);
    repair(p, "second attempt");
    row(p, "request", 1);
    row(p, "NOT-READY", 1);
    const r = receipts(p, STAGE);
    expect(r.stageVerdict).toBe("NOT-READY");
    expect(r.stageIteration).toBe(1);
  });

  test("per Unit: a late verdict for one Unit's pass 1 leaves its pass 2, and another Unit's pass 1 is its own", () => {
    const [alpha, beta] = UNITS;
    const p = project();
    const first = holeThenSecondPass(p, "READY", alpha);
    row(p, "request", 1, beta);
    lateVerdict(p, "NOT-READY", 1, first, alpha);
    row(p, "READY", 1, beta);
    const r = receipts(p, UNIT_STAGE);
    expect(r.unitVerdicts.get(alpha)).toBe("READY");
    expect(r.unitIterations.get(alpha)).toBe(2);
    expect(r.unitVerdicts.get(beta)).toBe("READY");
    expect(r.unitIterations.get(beta)).toBe(1);
    expect(r.unitPending.size).toBe(0);
    expect(r.unitStale.size).toBe(0);
    expect(r.awaitingVerdict?.size).toBe(0);
  });

  test("per Unit: a Unit sent back on its own starts its passes again", () => {
    const [alpha] = UNITS;
    const p = project();
    const sf = seededStateFile(p);
    writeFileSync(sf, `${readFileSync(sf, "utf-8")}\n- **Construction Iteration**: unit-major\n`);
    holeThenSecondPass(p, "READY", alpha);
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("GATE_REJECTED", { Stage: UNIT_STAGE, Unit: alpha, Feedback: "add the missing rule" }, p);
    row(p, "request", 1, alpha);
    row(p, "NOT-READY", 1, alpha);
    const r = receipts(p, UNIT_STAGE);
    expect(r.unitVerdicts.has(alpha)).toBe(false);
    expect(r.unitPending.get(alpha)).toEqual({ state: "repair-required", iteration: 1, recovery: false });
  });

  // A new attempt the log tool numbers from pass 1 again, at a row that is no
  // boundary for the receipts: its pass 1 was asked after the old pass 2 was
  // judged, so it is a new judgment, not a late one.
  test("per Unit: a reopen naming this stage in Gate Stages starts its passes again", () => {
    const [alpha] = UNITS;
    const p = project();
    twoPasses(p, NFR_STAGE, alpha);
    nextSecond();
    reopenWithNfr(p, alpha);
    nextSecond();
    expect(nextPass(p, NFR_STAGE, alpha)).toBe(1);
    unitRow(p, NFR_STAGE, "request", 1, alpha);
    unitRow(p, NFR_STAGE, "NOT-READY", 1, alpha);
    const r = receipts(p, NFR_STAGE);
    expect(r.unitVerdicts.has(alpha)).toBe(false);
    expect(r.unitPending.get(alpha)).toEqual({ state: "repair-required", iteration: 1, recovery: false });
  });

  test("per Unit: after a reopen and a rework, the new pass 1 READY stands and is not stale", () => {
    const [alpha] = UNITS;
    const p = project();
    twoPasses(p, NFR_STAGE, alpha);
    nextSecond();
    reopenWithNfr(p, alpha);
    nextSecond();
    reworkNfr(p, alpha, "reworked after the reopen");
    unitRow(p, NFR_STAGE, "request", 1, alpha);
    unitRow(p, NFR_STAGE, "READY", 1, alpha);
    const r = receipts(p, NFR_STAGE);
    expect(r.unitVerdicts.get(alpha)).toBe("READY");
    expect(r.unitIterations.get(alpha)).toBe(1);
    expect(r.unitStale.has(alpha)).toBe(false);
  });

  test("per Unit: a review after the Unit's Bolt completed starts its passes again", () => {
    const [alpha] = UNITS;
    const p = project();
    appendAuditEntry("BOLT_STARTED", { Stage: UNIT_STAGE, "Bolt names": alpha }, p);
    nextSecond();
    twoPasses(p, UNIT_STAGE, alpha);
    nextSecond();
    appendAuditEntry("BOLT_COMPLETED", { Stage: UNIT_STAGE, "Bolt names": alpha }, p);
    nextSecond();
    expect(nextPass(p, UNIT_STAGE, alpha)).toBe(1);
    unitRow(p, UNIT_STAGE, "request", 1, alpha);
    unitRow(p, UNIT_STAGE, "NOT-READY", 1, alpha);
    const r = receipts(p, UNIT_STAGE);
    expect(r.unitVerdicts.has(alpha)).toBe(false);
    expect(r.unitPending.get(alpha)).toEqual({ state: "repair-required", iteration: 1, recovery: false });
  });

  test("per Unit: a Unit built again starts its passes again", () => {
    const [alpha] = UNITS;
    const p = project();
    holeThenSecondPass(p, "READY", alpha);
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("BOLT_STARTED", { Stage: UNIT_STAGE, "Bolt names": alpha }, p);
    row(p, "request", 1, alpha);
    row(p, "NOT-READY", 1, alpha);
    const r = receipts(p, UNIT_STAGE);
    expect(r.unitVerdicts.has(alpha)).toBe(false);
    expect(r.unitPending.get(alpha)).toEqual({ state: "repair-required", iteration: 1, recovery: false });
  });
});
