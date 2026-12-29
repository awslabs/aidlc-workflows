// covers: subcommand:aidlc-state:approve
//
// t263 - the reviewer terminal-receipt ordering (the receipt-invalidation
// loop fix). The engine's receipt-freshness floor (verifyReviewerPrecondition)
// invalidates a REVIEW_COMPLETED receipt when a reviewed output
// is written after it - correct fail-closed behavior. But nothing in the
// protocol told the conductor to SEQUENCE around that floor, so a live
// conductor that applied reviewer recommendations AFTER recording the
// terminal receipt invalidated its own receipt, re-reviewed, re-edited, and
// oscillated until the session wedged at the gate (the t-tui-t73 standing
// red: the answer-gate 200s hang backstop fired every run).
//
// The fix is choreography prose + an error nudge, pinned here in every
// authored surface that carries it:
//   - stage-protocol-reviewer.md §12a step 3 READY branch: the receipt is terminal,
//     no reviewed-output writes after it; summary inputs have a separate boundary.
//     READY-riding suggestions are gate input
//     to quote, never edits to apply (they are not grounds for NOT-READY per
//     step 2, so they are not grounds for editing past the receipt either)
//   - all harness SKILL.md files conditionally load that shared module
//   - aidlc-state.ts reviewerPreconditionError: the refusal text names the
//     terminal ordering instead of only asking for a fresh receipt (the old
//     message re-triggered the loop: "get a fresh receipt" -> re-review ->
//     re-edit -> stale again)
//
// Mechanism = mixed: the prose pins are pure text invariants over authored +
// shipped files on disk (t234's idiom); ONE case spawns the real dist
// aidlc-state.ts through the write-after-receipt scenario and asserts the
// refusal carries the nudge at the process boundary (t115 R12's scenario,
// asserting the error text).

import { readConductorSurface } from "../harness/conductor-skill.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seedAidlcMemory,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";
import { readAllAuditShards } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const TOOLS_DIR = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const STATE_TOOL = join(TOOLS_DIR, "aidlc-state.ts");
const LOG_TOOL = join(TOOLS_DIR, "aidlc-log.ts");
const ORCHESTRATE_TOOL = join(TOOLS_DIR, "aidlc-orchestrate.ts");

const CORE_PROTOCOL = join(
  REPO_ROOT,
  "core",
  "aidlc-common",
  "protocols",
  "stage-protocol-reviewer.md",
);
const DIST_PROTOCOL = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "aidlc-common",
  "protocols",
  "stage-protocol-reviewer.md",
);

const ORDERING_PIN =
  "do not write reviewed outputs between recording it and gate approval; summary-owned questions follow the separate boundary above";
const SUGGESTION_PIN =
  "A suggestion is gate input, not a defect";
// A READY-riding suggestion must not reorder the gate: a live control run
// showed a conductor rendering "Request Changes (apply the reviewer's fix)"
// as the FIRST option after a READY-with-suggestion review, steering
// recommended-option drivers (and habituated humans) into rejecting a stage
// the reviewer passed.
const GATE_ORDER_PIN =
  "keep the §1 approval question's standard option order (Approve first, Request Changes second)";
const SKILL_PIN = "stage-protocol-reviewer.md";
const STALE_ERROR_PIN =
  "output document changed after aidlc-product-lead-agent reviewed it";
const TEST_ENV = {
  AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
  AIDLC_SKIP_ARTIFACT_GUARD: "1",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  AIDLC_SKIP_REVIEWER_GATE_GUARD: "0",
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) cleanupTestProject(d);
});

function run(tool: string, args: string[], p: string, env?: Record<string, string>) {
  const res = spawnSync(BUN, [tool, ...args, "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, ...(env ?? {}) },
  });
  return {
    status: res.status ?? -1,
    out: `${res.stdout ?? ""}${res.stderr ?? ""}`,
  };
}

function recordReview(
  p: string,
  verdict: "READY" | "NOT-READY",
): void {
  const reviewer = "aidlc-product-lead-agent";
  const iteration = 1;
  const dir = join(
    seededRecordDir(p),
    "inception",
    "requirements-analysis",
  );
  mkdirSync(dir, { recursive: true });
  for (const name of [
    "requirements.md",
    "requirements-analysis-questions.md",
  ]) {
    const path = join(dir, name);
    if (!existsSync(path)) writeFileSync(path, `# ${name}\n`);
  }
  const base = [
    "review",
    "--stage",
    "requirements-analysis",
    "--reviewer",
    reviewer,
    "--iteration",
    String(iteration),
  ];
  const requested = run(LOG_TOOL, base, p, TEST_ENV);
  expect(requested.status).toBe(0);
  const { reviewFile } = JSON.parse(requested.out) as { reviewFile: string };
  mkdirSync(dirname(join(p, reviewFile)), { recursive: true });
  writeFileSync(
    join(p, reviewFile),
    `**Verdict:** ${verdict}\n` +
      `**Reviewer:** ${reviewer}\n` +
      `**Iteration:** ${iteration}\n\n` +
      "### Findings\n\nNo blocking findings.\n",
    "utf-8",
  );
  expect(
    run(LOG_TOOL, [...base, "--verdict", verdict], p, TEST_ENV).status,
  ).toBe(0);
}

function eventCount(p: string, event: string): number {
  return readAllAuditShards(p)
    .split("\n")
    .filter((line) => line === `**Event**: ${event}`).length;
}

describe("t263 reviewer terminal-receipt ordering (receipt-invalidation loop fix)", () => {
  test("stage-protocol-reviewer.md §12a READY branch orders the terminal receipt last", () => {
    for (const path of [CORE_PROTOCOL, DIST_PROTOCOL]) {
      const src = readFileSync(path, "utf-8");
      expect(src).toContain(ORDERING_PIN);
      // Writable summary inputs preserve the receipt only for confirmation
      // bookkeeping; explicitly reviewed questions still freeze in full.
      expect(src).toMatch(
        /Only confirmation\s+bookkeeping preserves the review fingerprint; substantive question edits\s+invalidate its content binding even though the human Q&A write is permitted\./,
      );
      expect(src).toMatch(
        /If `review_artifact` explicitly names a questions\s+artifact, it remains fully byte-bound and frozen, including its answer line\./,
      );
      expect(src).toContain("Without `summary_confirmation`, there is no question exception.");
      expect(src).toContain(SUGGESTION_PIN);
      expect(src).toContain(GATE_ORDER_PIN);
    }
  });

  // The agent's own exception to the terminal receipt, bounded: under relaxed
  // or off its own points are fixed and re-checked once before the gate, never
  // under strict, never for a Unit, never the text of a plan the person approved.
  test("stage-protocol-reviewer.md names the agent's own points before the gate, and their bounds", () => {
    for (const path of [CORE_PROTOCOL, DIST_PROTOCOL]) {
      const src = readFileSync(path, "utf-8").replace(/\s+/g, " ");
      expect(src).toContain("**Your own points before the gate.**");
      expect(src).toContain("Never under `strict`, and never for a Unit's own review: the step names no re-check there.");
      expect(src).toContain("or in the text of a plan or test instructions the person approved");
    }
  });

  test("every authored harness SKILL.md loads the ordering module", () => {
    for (const harness of [
      "claude",
      "kiro",
      "kiro-ide",
      "codex",
      "opencode",
      "cursor",
      "copilot",
    ]) {
      const src = readConductorSurface(join(REPO_ROOT, "harness", harness, "skills", "aidlc", "SKILL.md"));
      expect(src).toContain(SKILL_PIN);
    }
  });

  test("write-after-receipt refusal names the terminal ordering (CLI boundary)", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    recordReview(p, "READY");
    expect(
      run(
        STATE_TOOL,
        ["gate-start", "requirements-analysis"],
        p,
        TEST_ENV,
      ).status,
    ).toBe(0);
    // The loop's trigger: a declared produces[] write AFTER the terminal receipt.
    appendAuditEntry("ARTIFACT_UPDATED", {
      File: join(
        seededRecordDir(p),
        "inception",
        "requirements-analysis",
        "requirements.md",
      ),
      Tool: "Edit",
      Context: "inception > requirements-analysis > requirements.md",
    }, p);

    const refused = run(
      STATE_TOOL,
      ["approve", "requirements-analysis"],
      p,
      TEST_ENV,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain(STALE_ERROR_PIN);
    expect(refused.out).toContain("one recovery review pass");
    expect(refused.out).toContain("Request Changes decision resets the review attempt");
  });

  test("gate-start refuses a reviewer-bearing stage before review", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    const refused = run(
      STATE_TOOL,
      ["gate-start", "requirements-analysis"],
      p,
      TEST_ENV,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("Cannot present");
    expect(refused.out).toContain("requirements-analysis");
    expect(refused.out).toContain("aidlc-product-lead-agent");
    expect(refused.out).toContain("aidlc-log.ts review --stage requirements-analysis");
  });

  test("gate-start accepts a fresh terminal reviewer receipt", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    recordReview(p, "READY");
    const accepted = run(
      STATE_TOOL,
      ["gate-start", "requirements-analysis"],
      p,
      TEST_ENV,
    );
    expect(accepted.status).toBe(0);
    expect(accepted.out).toContain('"new_state":"awaiting-approval"');
  });

  test("an already-open legacy gate is revalidated instead of trusted", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    expect(
      run(
        STATE_TOOL,
        ["gate-start", "requirements-analysis"],
        p,
        { ...TEST_ENV, AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" },
      ).status,
    ).toBe(0);
    expect(eventCount(p, "STAGE_AWAITING_APPROVAL")).toBe(1);

    const refused = run(
      ORCHESTRATE_TOOL,
      [
        "report",
        "--stage",
        "requirements-analysis",
        "--result",
        "awaiting-approval",
      ],
      p,
      TEST_ENV,
    );
    // The refusal is a typed guard-recovery ask naming the missing review
    // evidence, not an error the conductor has to interpret.
    expect(refused.out).toContain('"kind":"ask"');
    expect(refused.out).toContain('"ask_type":"guard-recovery"');
    expect(refused.out).toContain('"reason_codes":["REVIEW_EVIDENCE_MISSING"]');
    expect(eventCount(p, "STAGE_AWAITING_APPROVAL")).toBe(1);
  });

  test("an already-open reviewed gate revalidates without a duplicate event", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    recordReview(p, "READY");
    expect(
      run(
        STATE_TOOL,
        ["gate-start", "requirements-analysis"],
        p,
        TEST_ENV,
      ).status,
    ).toBe(0);
    const revalidated = run(
      ORCHESTRATE_TOOL,
      [
        "report",
        "--stage",
        "requirements-analysis",
        "--result",
        "awaiting-approval",
      ],
      p,
      TEST_ENV,
    );
    expect(revalidated.out).toContain("gate evidence revalidated");
    expect(eventCount(p, "STAGE_AWAITING_APPROVAL")).toBe(1);
  });

  test("rejecting directly from active records no approval gate", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    const rejected = run(
      ORCHESTRATE_TOOL,
      [
        "report",
        "--stage",
        "requirements-analysis",
        "--result",
        "rejected",
        "--user-input",
        "Revise the evidence",
      ],
      p,
      TEST_ENV,
    );
    expect(rejected.out).toContain("Recorded rejected for");
    expect(rejected.out).toContain("requirements-analysis");
    expect(eventCount(p, "STAGE_AWAITING_APPROVAL")).toBe(0);
    expect(eventCount(p, "GATE_REJECTED")).toBe(1);
    expect(eventCount(p, "STAGE_REVISING")).toBe(1);
    expect(readFileSync(join(seededRecordDir(p), "aidlc-state.md"), "utf-8"))
      .toContain("- [R] requirements-analysis");
  });

  // A Request Changes that changed nothing keeps its review instead
  // (t-unchanged-request-changes-keeps-review).
  test("revise after a revision that changed the document refuses without a fresh post-rejection reviewer receipt", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    recordReview(p, "READY");
    expect(
      run(
        STATE_TOOL,
        ["gate-start", "requirements-analysis"],
        p,
        TEST_ENV,
      ).status,
    ).toBe(0);
    expect(
      run(
        STATE_TOOL,
        ["reject", "requirements-analysis", "--feedback", "revise it"],
        p,
        TEST_ENV,
      ).status,
    ).toBe(0);
    appendAuditEntry("ARTIFACT_UPDATED", {
      File: join(seededRecordDir(p), "inception", "requirements-analysis", "requirements.md"),
      Tool: "Edit",
      Context: "inception > requirements-analysis > requirements.md",
    }, p);

    const refused = run(
      STATE_TOOL,
      ["revise", "requirements-analysis"],
      p,
      TEST_ENV,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("Cannot present");
    expect(refused.out).toContain("requirements-analysis");
    expect(refused.out).toContain("aidlc-product-lead-agent");
    expect(refused.out).toContain("aidlc-log.ts review --stage requirements-analysis");
  });

  test("approve keeps the existing completion-path refusal wording", () => {
    const p = createTestProject();
    tempDirs.push(p);
    seedAidlcMemory(p);
    seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));

    expect(
      run(
        STATE_TOOL,
        ["gate-start", "requirements-analysis"],
        p,
        { ...TEST_ENV, AIDLC_SKIP_REVIEWER_GATE_GUARD: "1" },
      ).status,
    ).toBe(0);
    const refused = run(
      STATE_TOOL,
      ["approve", "requirements-analysis"],
      p,
      TEST_ENV,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("Cannot complete");
    expect(refused.out).toContain("requirements-analysis");
    expect(refused.out).toContain("has not reviewed the current output");
    expect(refused.out).toContain("After recording the verdict");
    expect(refused.out).not.toContain(
      "Cannot present",
    );
  });
});
