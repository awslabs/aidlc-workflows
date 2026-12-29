// covers: function:isAutonomousSwarmStage, function:reviewArtifactSnapshot, function:renderReviewRequestCommand,
// function:validateReviewAppendix, function:reviewCompletionMatchesRequest,
// function:reviewRequestBindingFromBlock, function:reviewAppendedAfterRequest,
// function:reviewRequestArtifactsCurrent, function:reviewRequestBindingIsModern,
// function:legacyReviewAppendixEchoFields, function:reviewRecordRefFromBlock,
// function:reviewRecordDigest, function:serializeReviewRecord, function:reviewAttemptId,
// function:reviewRecordRelativePath, function:reviewDraftRelativePath,
// function:isReviewRecordRelativePath, function:readReviewRecord,
// function:latestReviewRecordRefs, function:mergeReviewRecordsFromDelta,
// function:reviewRecordMatchesCompletion, function:pairedReviewRecordForCompletion,
// function:completionCarriesVerifiedReview, function:stageGateReportCommand, function:stageReviewBriefCommand,
// function:learningsRitualRuns,
// function:reviewVerdictNote
//
// t271 — engine-enforced review iteration ceiling (aidlc-log review).
//
// Before this feature the §12a iteration cap was prose-only: a conductor that
// lost count (or got wedged in the receipt-invalidation loop) could dispatch
// reviews unbounded — the live failure behind the customer-reported 30-minute
// requirements stages. Now `aidlc-log review` (the REVIEW_REQUESTED half)
// refuses an --iteration beyond the stage's effective budget:
//   advisory  -> 1 (single pass IS the contract)
//   adversarial -> reviewer_max_iterations (default 2)
//   none      -> 0 (scope cap / override silenced the reviewer)
// and the refusal text teaches the terminal path instead of re-triggering a
// loop. Spawns the REAL dist CLI (module-root stage-graph.json carries
// review_class; the seeded state file carries Scope + Review Override).
//
// Boundary cases pinned: at-budget passes, over-budget refuses (rc 1, no
// audit row), REVIEW_COMPLETED (the --verdict half) is never budget-checked
// (a terminal receipt must always be recordable), request ordinals are owned
// by the audit ledger, inline per-unit work remains capped, and only a matching
// autonomous Bolt attempt receives the declared-class exemption.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { COPY_LAUNCH_CONFIG, withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  seedAidlcMemory,
  seedAuditFile,
  seedBoltDagBatches,
  seededAuditDir,
  seededRecordDir,
  seedStateFile,
  seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField,
  boltSlugForUnit,
  freshReviewReceipts,
  guardAttemptState,
  reviewRequestReplaces,
  latestReviewRecordRefs,
  markEngineTouch,
  markHumanTurn,
  MESSAGE_FILL,
  mergeReviewRecordsFromDelta,
  REVIEW_RECORD_MAX_BYTES,
  turnMarkersShowConversational,
  readAllAuditShards,
  readReviewRecord,
  reviewArtifactFingerprint,
  reviewArtifactSnapshot,
  type ReviewRecord,
  reviewRecordDigest,
  reviewRecordRelativePath,
  resolveStage,
  serializeReviewRecord,
  setGuardPolicyLine,
  toPosix,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readReviewArtifactContexts } from "../../dist/claude/.claude/tools/aidlc-review-brief.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const LOG_TOOL = join(
  import.meta.dir,
  "..",
  "..",
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-log.ts"
);
const AUDIT_TOOL = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-audit.ts");
const STAGE_GRAPH = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "data", "stage-graph.json");
const STATE_TOOL = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-state.ts");

function runReview(
  proj: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  const stage = args[args.indexOf("--stage") + 1];
  const reviewer = args[args.indexOf("--reviewer") + 1];
  const iteration = Number(args[args.indexOf("--iteration") + 1]);
  const unitIndex = args.indexOf("--unit");
  const unit = unitIndex === -1 ? undefined : args[unitIndex + 1];
  const definition = resolveStage(stage);
  let reviewArtifact: string | null = null;
  if (definition?.review_artifact) {
    const dir =
      definition.for_each === "unit-of-work"
        ? join(
            seededRecordDir(proj),
            "construction",
            unit ?? "unit-alpha",
            stage,
          )
        : join(seededRecordDir(proj), definition.phase, stage);
    reviewArtifact = join(dir, `${definition.review_artifact}.md`);
    mkdirSync(dir, { recursive: true });
    if (!existsSync(reviewArtifact)) {
      writeFileSync(reviewArtifact, `# ${definition.review_artifact}\n`, "utf-8");
    }
  }
  const verdictIndex = args.indexOf("--verdict");
  if (
    verdictIndex === -1 &&
    !args.includes("--retry-pending") &&
    extraEnv.AIDLC_TEST_KEEP_REVIEW !== "1" &&
    reviewArtifact !== null
  ) {
    const current = readFileSync(reviewArtifact, "utf-8");
    const reviewStart = current.search(/^## Review[ \t]*$/m);
    if (reviewStart !== -1) {
      writeFileSync(
        reviewArtifact,
        `${current.slice(0, reviewStart).replace(/\s+$/, "")}\n`,
        "utf-8",
      );
    }
  }
  const slotKey = `${proj}\u0000${stage}\u0000${unit ?? ""}\u0000${iteration}`;
  if (verdictIndex !== -1 && reviewArtifact !== null) {
    const verdictValue = args[verdictIndex + 1].toUpperCase() as "READY" | "NOT-READY";
    if (extraEnv.AIDLC_TEST_EMBEDDED === "1") {
      // The deprecated migration path: a reviewer that still appends to the
      // artifact after the request.
      if (!/^## Review[ \t]*$/m.test(readFileSync(reviewArtifact, "utf-8"))) {
        appendFileSync(
          reviewArtifact,
          reviewAppendix(reviewer, iteration, verdictValue),
          "utf-8",
        );
      }
    } else if (extraEnv.AIDLC_TEST_NO_REVIEW_FILE !== "1") {
      // The record path: the review goes to the slot the request named.
      const reviewFile = reviewSlots.get(slotKey);
      if (reviewFile !== undefined) {
        const absolute = join(proj, reviewFile);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(
          absolute,
          reviewAppendix(reviewer, iteration, verdictValue).trimStart(),
          "utf-8",
        );
      }
    }
  }
  const res = spawnSync(
    process.execPath,
    [LOG_TOOL, "review", ...args],
    {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1",
        AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
        ...extraEnv,
      },
    }
  );
  if (verdictIndex === -1 && (res.status ?? -1) === 0) {
    try {
      const parsed = JSON.parse((res.stdout ?? "").trim().split("\n").at(-1) ?? "{}") as {
        reviewFile?: string;
      };
      if (typeof parsed.reviewFile === "string") reviewSlots.set(slotKey, parsed.reviewFile);
    } catch {
      // not JSON: nothing to remember
    }
  }
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

// The review slot each successful request (or retry) named, per project and
// scope, so a later verdict in the same test writes its review there.
const reviewSlots = new Map<string, string>();

function runAudit(proj: string, args: string[]) {
  const res = spawnSync(process.execPath, [AUDIT_TOOL, ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runState(proj: string, args: string[]) {
  const res = spawnSync(process.execPath, [STATE_TOOL, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: proj,
      AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

// state-mid-inception.md: Scope bugfix (review_cap advisory), Current Stage
// requirements-analysis (declared advisory anyway). For adversarial cases we
// flip the scope field to `feature` (uncapped).
const ORCHESTRATE_TOOL = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-orchestrate.ts");

function orchestrate(proj: string, args: string[]) {
  const result = spawnSync(process.execPath, [ORCHESTRATE_TOOL, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
    env: { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The guard-recovery step a refusal carries inside its error text. */
function refusalAsk(stderr: string): { agent_work?: boolean; remedies: { op: string; requiresHuman: boolean; action: string }[] } {
  const line = stderr.split("\n").find((entry) => entry.startsWith("{")) ?? "{}";
  const error = String((JSON.parse(line) as { error?: string }).error ?? "");
  const at = error.indexOf('{"kind":"ask"');
  expect(at, error).toBeGreaterThanOrEqual(0);
  return JSON.parse(error.slice(at));
}

function seedProject(scope: "bugfix" | "feature" | "classic" | "express"): string {
  const proj = createTestProject();
  seedStateFile(proj, "state-mid-inception.md");
  seedAuditFile(proj);
  if (scope !== "bugfix") {
    const sf = seededStateFile(proj);
    writeFileSync(
      sf,
      readFileSync(sf, "utf8").replace(
        "- **Scope**: bugfix",
        `- **Scope**: ${scope}`
      ).replace(
        "- [ ] units-generation — SKIP (bugfix scope)",
        "- [ ] units-generation — EXECUTE",
      ),
    );
  }
  seedBoltDagBatches(proj, [["unit-alpha"]]);
  const stageArtifacts: Array<[string, string[]]> = [
    [
      join(seededRecordDir(proj), "inception", "requirements-analysis"),
      ["requirements.md", "requirements-analysis-questions.md"],
    ],
    [
      join(
        seededRecordDir(proj),
        "construction",
        "unit-alpha",
        "functional-design",
      ),
      ["entities.md", "rules.md", "functional-spec.md", "traceability.json"],
    ],
    [
      join(
        seededRecordDir(proj),
        "construction",
        "unit-alpha",
        "code-generation",
      ),
      [
        "code-generation-plan.md",
        "unit-test-instructions.md",
        "code-summary.md",
        "traceability.json",
      ],
    ],
  ];
  for (const [dir, names] of stageArtifacts) {
    mkdirSync(dir, { recursive: true });
    for (const name of names) {
      writeFileSync(join(dir, name), `# ${name}\n`, "utf-8");
    }
  }
  writeSourceManifest(proj, "unit-alpha");
  return proj;
}

function writeSourceManifest(proj: string, unit: string): void {
  const dir = join(
    seededRecordDir(proj),
    "construction",
    unit,
    "code-generation",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "source-manifest.json"),
    `${JSON.stringify(
      { stage: "code-generation", unit, version: 1, writes: [] },
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

function writeReviewedArtifact(
  proj: string,
  stage:
    | "requirements-analysis"
    | "functional-design"
    | "code-generation",
  content: string,
  unit?: string,
): string {
  const dir =
    stage === "requirements-analysis"
      ? join(seededRecordDir(proj), "inception", stage)
      : join(seededRecordDir(proj), "construction", unit ?? "unit-alpha", stage);
  mkdirSync(dir, { recursive: true });
  const path = join(
    dir,
    stage === "requirements-analysis"
      ? "requirements.md"
      : stage === "functional-design"
        ? "functional-spec.md"
      : "code-generation-plan.md",
  );
  writeFileSync(path, content, "utf-8");
  if (stage === "code-generation" && unit) {
    const dagDir = join(seededRecordDir(proj), "inception", "units-generation");
    mkdirSync(dagDir, { recursive: true });
    writeFileSync(
      join(dagDir, "unit-of-work-dependency.md"),
      `\`\`\`yaml\nunits:\n  - name: ${unit}\n    depends_on: []\n\`\`\`\n`,
      "utf-8",
    );
    writeSourceManifest(proj, unit);
  }
  return path;
}

function auditBlocks(proj: string, event: string): string[] {
  return readAllAuditShards(proj)
    .replace(/\r\n/g, "\n")
    .split(/\n---\n/)
    .filter((block) => auditBlockField(block, "Event") === event);
}

// A request row as a release before per-request review files wrote it: the
// same row without its Review File field.
function asRecordedBeforeOwnReviewFiles(proj: string): void {
  const dir = seededAuditDir(proj);
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".md"))) {
    const path = join(dir, name);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^\*\*Review File\*\*: .*\r?\n/gm, ""));
  }
}

function reviewAppendix(
  reviewer: string,
  iteration: number,
  verdict: "READY" | "NOT-READY",
  findings = "No blocking findings.",
  reviewChallenge?: string,
): string {
  return (
    "\n## Review\n\n" +
    `**Verdict:** ${verdict}\n` +
    `**Reviewer:** ${reviewer}\n` +
    `**Iteration:** ${iteration}\n` +
    (reviewChallenge === undefined
      ? "\n"
      : `**Request Challenge:** ${reviewChallenge}\n\n`) +
    `### Findings\n\n${findings}\n`
  );
}

describe("t271 review iteration ceiling", () => {
  test("autonomous and historical Bolt boundaries cannot authorize a ghost unit", () => {
    for (const autonomy of [false, true]) {
      const proj = seedProject("feature");
      writeReviewedArtifact(proj, "code-generation", "plan\n", "unit-alpha");
      if (autonomy) {
        const state = seededStateFile(proj);
        writeFileSync(
          state,
          `${readFileSync(state, "utf-8")}\n- **Construction Autonomy Mode**: autonomous\n`,
        );
      }
      appendAuditEntry("BOLT_STARTED", {
        "Bolt names": "ghost",
        "Batch number": "1",
        "Walking skeleton": "false",
        "Bolt slug": "ghost",
      }, proj);
      const ghost = runReview(proj, [
        "--stage", "code-generation",
        "--reviewer", "aidlc-architecture-reviewer-agent",
        "--unit", "ghost",
        "--iteration", "1",
      ]);
      expect(ghost.status).not.toBe(0);
      expect(ghost.stderr).toContain("not present in the authoritative unit DAG");
    }
  });

  test("a fresh STAGE_STARTED clears an earlier cross-shard boundary ambiguity", () => {
    const proj = seedProject("feature");
    const auditDir = seededAuditDir(proj);
    mkdirSync(auditDir, { recursive: true });
    const tieSecond = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const block = (event: string, extra: string) =>
      `# AI-DLC Audit Log\n\n## ${event}\n**Timestamp**: ${tieSecond}\n**Event**: ${event}\n${extra}\n---\n`;
    writeFileSync(join(auditDir, "tie-a.md"), block("WORKFLOW_STARTED", "**Scope**: feature"));
    writeFileSync(
      join(auditDir, "tie-b.md"),
      block("GATE_REJECTED", "**Stage**: requirements-analysis"),
    );
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("STAGE_STARTED", {
      Stage: "requirements-analysis",
      Agent: "aidlc-product-agent",
    }, proj);
    const review = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ]);
    expect(review.status).toBe(0);
  });

  test("advisory stage: iteration 1 passes, iteration 2 refused with terminal guidance", () => {
    const proj = seedProject("feature"); // requirements-analysis declares advisory
    const first = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const ok = runReview(proj, first);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("REVIEW_REQUESTED");
    // The request opens an empty slot whose folder already exists, so the
    // reviewer writes one file and makes no folder.
    const slot = (JSON.parse(ok.stdout.trim().split("\n").at(-1) ?? "{}") as { reviewFile?: string }).reviewFile;
    expect(typeof slot).toBe("string");
    expect(existsSync(dirname(join(proj, slot as string)))).toBe(true);
    expect(existsSync(join(proj, slot as string))).toBe(false);
    // The pass is spent once its review returns (a pending one is still
    // waiting, which has its own refusal below).
    expect(runReview(proj, [...first, "--verdict", "READY"]).status).toBe(0);

    const over = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "2",
    ]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 1 review pass");
    // The refusal must teach the terminal path, not re-trigger a review loop.
    expect(over.stderr).toContain("include the findings in the approval summary");
    const audit = readAllAuditShards(proj);
    const rows = audit.match(/\*\*Event\*\*: REVIEW_REQUESTED/g) ?? [];
    expect(rows.length).toBe(1);
  });

  // #2400: on Kiro IDE the verdict came back with no step, the agent ended its
  // turn after READY, and the gate was never shown. The verdict's output names
  // the one next step, with its exact command.
  describe("a recorded verdict names the agent's next step", () => {
    const note = (stdout: string): string | undefined =>
      (JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { agent_note?: string }).agent_note;
    const RA = ["--stage", "requirements-analysis", "--reviewer", "aidlc-product-lead-agent", "--iteration", "1"];
    const NO_LEARNINGS = { AIDLC_DISABLE_LEARNINGS: "1" };
    // The gate's review brief is named with its command, so an agent that does
    // not hold the reviewer protocol (after a compaction, live on Copilot) does
    // not guess at the tool.
    const BRIEF_FIRST = "aidlc-review-brief.ts review --stage requirements-analysis --why first";
    // The skill's completion sequence runs stage-completion verification
    // before the summary, the learnings question and the gate's report.
    const verifiesFirst = (step: string | undefined, ...after: string[]): void => {
      const verify = step?.indexOf("run stage-completion verification") ?? -1;
      expect(verify, step).toBeGreaterThanOrEqual(0);
      for (const later of after) expect(step?.indexOf(later) ?? -1, `${later} in ${step}`).toBeGreaterThan(verify);
    };
    function verdictNote(
      box: string,
      verdict: "READY" | "NOT-READY",
      env: Record<string, string> = {},
      between?: (proj: string) => void,
    ): { proj: string; step: string | undefined } {
      const proj = seedProject("feature");
      const sf = seededStateFile(proj);
      writeFileSync(sf, readFileSync(sf, "utf-8").replace("- [-] requirements-analysis", `- [${box}] requirements-analysis`));
      const requested = runReview(proj, RA, env);
      expect(requested.status, requested.stderr).toBe(0);
      between?.(proj);
      const recorded = runReview(proj, [...RA, "--verdict", verdict], env);
      expect(recorded.status, recorded.stderr).toBe(0);
      return { proj, step: note(recorded.stdout) };
    }

    test("in progress: the gate's report after the last pass, and the turn is the stage's work", () => {
      for (const verdict of ["READY", "NOT-READY"] as const) {
        const { step } = verdictNote("-", verdict, NO_LEARNINGS, (proj) => {
          // The person's reply arrives; on the hosts with no transcript the
          // Stop hook reads the turn from the marks.
          markHumanTurn(proj);
          expect(turnMarkersShowConversational(proj)).toBe(true);
        });
        expect(step, verdict).toContain("say the completion summary, then run");
        expect(step).toContain("report --stage requirements-analysis --result awaiting-approval");
        verifiesFirst(step, "completion summary", "report --stage", BRIEF_FIRST);
        expect(step?.indexOf(BRIEF_FIRST) ?? -1).toBeGreaterThan(step?.indexOf("report --stage") ?? -1);
        expect(step).not.toContain("learnings");
        // Agent-facing only: no verdict token.
        expect(step).not.toContain("READY");
      }
      const { proj } = verdictNote("-", "READY", NO_LEARNINGS, (p) => markHumanTurn(p));
      expect(turnMarkersShowConversational(proj)).toBe(false);
    });

    // The learnings step asks only after a correction, which is the agent's to
    // read, so the step names it before the gate's own report.
    test("with the learnings ceremony on, the learnings step comes first, then the gate's report", () => {
      const { step } = verdictNote("-", "READY");
      expect(step).toContain("take the learnings step");
      expect(step).toContain("report --stage requirements-analysis --result awaiting-approval");
      verifiesFirst(step, "completion summary", "take the learnings step", "report --stage", BRIEF_FIRST);
    });

    test("an open gate is shown again, and a revision's gate with --result revised after the learnings step", () => {
      const open = verdictNote("?", "READY").step;
      expect(open).toContain("report --stage requirements-analysis --result awaiting-approval");
      verifiesFirst(open, "report --stage", BRIEF_FIRST);
      const revised = verdictNote("R", "READY").step;
      expect(revised).toContain("report --stage requirements-analysis --result revised");
      verifiesFirst(revised, "take the learnings step", "report --stage",
        "aidlc-review-brief.ts review --stage requirements-analysis --why revision");
    });

    // The step's brief command runs as named: it prints the gate's brief, adds
    // no audit row, and hands back no step of its own, so nothing loops.
    test("the review brief the step names runs as written and prints the gate's brief", () => {
      const { proj, step } = verdictNote("-", "READY", NO_LEARNINGS);
      const named = [...(step ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]).find((c) => c.includes("aidlc-review-brief.ts"));
      expect(named, step).toBeDefined();
      const words = (named as string).split(" ");
      const launch = withCopyLaunchOptions("bun .claude/tools/aidlc-review-brief.ts").split(" ");
      expect(words.slice(0, launch.length)).toEqual(launch);
      const before = (readAllAuditShards(proj).match(/\*\*Event\*\*: ERROR_LOGGED/g) ?? []).length;
      // The tree this file's tools run from holds the config file beside the script, as the project's would.
      const tools = dirname(LOG_TOOL);
      const ran = spawnSync(process.execPath, [
        `--config=${join(tools, COPY_LAUNCH_CONFIG)}`, "--no-env-file", join(tools, "aidlc-review-brief.ts"), ...words.slice(launch.length),
      ], {
        cwd: proj,
        encoding: "utf-8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
      expect(ran.stdout).toContain("**Stage:** Requirements Analysis");
      expect(ran.stdout).not.toContain('"kind"');
      expect((readAllAuditShards(proj).match(/\*\*Event\*\*: ERROR_LOGGED/g) ?? []).length).toBe(before);
    });

    // A backward jump starts the stage's attempt again, and the brief at its
    // gate says what the jump changed and invalidated only as the stale brief,
    // so the step names that one (the reviewer protocol's own choice).
    test("after a backward jump the stage's review names the stale brief", () => {
      const proj = seedProject("feature");
      const sf = seededStateFile(proj);
      writeFileSync(sf, readFileSync(sf, "utf-8")
        .replace("- [-] requirements-analysis", "- [x] requirements-analysis")
        .replace("- [ ] units-generation", "- [-] units-generation")
        .replace("- **Current Stage**: requirements-analysis", "- **Current Stage**: units-generation"));
      const jumped = spawnSync(process.execPath, [
        join(dirname(LOG_TOOL), "aidlc-jump.ts"), "execute", "--target", "requirements-analysis",
        "--direction", "backward", "--scope", "feature", "--project-dir", proj,
      ], {
        cwd: proj,
        encoding: "utf-8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(jumped.status, `${jumped.stdout}${jumped.stderr}`).toBe(0);
      const requested = runReview(proj, RA, NO_LEARNINGS);
      expect(requested.status, requested.stderr).toBe(0);
      const recorded = runReview(proj, [...RA, "--verdict", "READY"], NO_LEARNINGS);
      expect(recorded.status, recorded.stderr).toBe(0);
      expect(note(recorded.stdout)).toContain("aidlc-review-brief.ts review --stage requirements-analysis --why stale");
    });

    // Their words come first, so on a terminal verdict too nothing runs
    // before `next`: a stop is not preceded by verification.
    test("when the person wrote while the review ran, the step is next first, and an approval in their words is recorded, not asked again", () => {
      for (const prompt of ["looks fine, approve it", "stop"]) {
        const { step } = verdictNote("-", "READY", NO_LEARNINGS, (proj) => {
          const replied = spawnSync(process.execPath, [join(dirname(LOG_TOOL), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
            cwd: proj, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "" },
            input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-wrote", prompt }),
          });
          expect(replied.status, `${replied.stdout}${replied.stderr}`).toBe(0);
        });
        expect(step, prompt).toMatch(/^The person wrote since the review was requested: run `[^`]*orchestrate next`/);
        expect(step, prompt).not.toContain("stage-completion verification");
        expect(step, prompt).toContain("record it with their words rather than asking again");
        expect(step, prompt).not.toContain("Do not ask the approval question");
        expect(step, prompt).not.toContain("--result");
      }
    });

    // With reviews off, a review the person asked for is admitted past the
    // zero-pass budget; its verdict still names the step back to their gate.
    test("with reviews off, a review the person asked for names the gate's report", () => {
      const proj = seedProject("feature");
      const sf = seededStateFile(proj);
      writeFileSync(sf, `${readFileSync(sf, "utf-8")}\n- **Review Override**: none\n`);
      const asked = spawnSync(process.execPath, [join(dirname(LOG_TOOL), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        cwd: proj, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "" },
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-asked", prompt: "please have it reviewed" }),
      });
      expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
      const message = auditBlockField(auditBlocks(proj, "HUMAN_TURN").at(-1)!, "Message Id")!;
      const requested = runReview(proj, [...RA, "--person-asked", "--message", message], NO_LEARNINGS);
      expect(requested.status, requested.stderr).toBe(0);
      expect(readAllAuditShards(proj)).toContain("**Person Asked**: true");
      const recorded = runReview(proj, [...RA, "--verdict", "NOT-READY"], NO_LEARNINGS);
      expect(recorded.status, recorded.stderr).toBe(0);
      const step = note(recorded.stdout);
      expect(step).toContain("report --stage requirements-analysis --result awaiting-approval");
      expect(step).not.toContain("--iteration 2");
    });

    test("a review of a stage no longer in flight has no step and leaves the turn as it was", () => {
      const { proj, step } = verdictNote("x", "READY", NO_LEARNINGS, (p) => {
        markEngineTouch(p);
        Bun.sleepSync(20);
        markHumanTurn(p);
      });
      expect(step).toBeUndefined();
      expect(turnMarkersShowConversational(proj)).toBe(true);
    });

    test("an adversarial pass with one left names the next pass; an autonomous Construction gate names none", () => {
      const iterationOnly = { AIDLC_SKIP_SOURCE_FRESHNESS: "1" };
      const first = ["--stage", "code-generation", "--reviewer", "aidlc-architecture-reviewer-agent", "--iteration", "1"];
      for (const autonomous of [false, true]) {
        const proj = seedProject("feature");
        const sf = seededStateFile(proj);
        // Autonomy governs the gates after the first Construction one, so an
        // earlier design stage was approved by the person.
        let state = readFileSync(sf, "utf-8").replace("- [ ] code-generation", "- [-] code-generation");
        if (autonomous) {
          state = `${state.replace("- [ ] functional-design — SKIP (bugfix scope)", "- [x] functional-design — EXECUTE")}\n` +
            "- **Construction Autonomy Mode**: autonomous\n";
        }
        writeFileSync(sf, state);
        expect(runReview(proj, first, iterationOnly).status).toBe(0);
        const recorded = runReview(proj, [...first, "--verdict", autonomous ? "READY" : "NOT-READY"], iterationOnly);
        expect(recorded.status, recorded.stderr).toBe(0);
        if (autonomous) {
          expect(note(recorded.stdout)).toBeUndefined();
        } else {
          expect(note(recorded.stdout)).toContain("--iteration 2");
          expect(note(recorded.stdout)).not.toContain("--result");
          // Verification follows the last pass, not this one.
          expect(note(recorded.stdout)).not.toContain("stage-completion verification");
        }
      }
    });

    // A Unit's verdict named no step either, so on Kiro IDE the turn
    // could end before the Unit's completion or its checkpoint. What follows a
    // Unit is its route's, so the step is `next`.
    describe("a Unit's verdict", () => {
      const CG = ["--stage", "code-generation", "--reviewer", "aidlc-architecture-reviewer-agent", "--unit", "unit-alpha"];
      function unitVerdict(
        verdict: "READY" | "NOT-READY",
        options: { box?: string; between?: (proj: string) => void } = {},
      ): string | undefined {
        const proj = seedProject("feature");
        const sf = seededStateFile(proj);
        writeFileSync(sf, readFileSync(sf, "utf-8").replace("- [ ] code-generation", `- [${options.box ?? "-"}] code-generation`));
        writeReviewedArtifact(proj, "code-generation", "plan\n", "unit-alpha");
        const pass = [...CG, "--iteration", "1"];
        expect(runReview(proj, pass).status).toBe(0);
        options.between?.(proj);
        const recorded = runReview(proj, [...pass, "--verdict", verdict]);
        expect(recorded.status, recorded.stderr).toBe(0);
        return note(recorded.stdout);
      }

      test("with no further pass, names next and nothing of a stage's gate", () => {
        const step = unitVerdict("READY");
        expect(step).toMatch(/^No further review pass follows: run `[^`]*orchestrate next` and follow the step it returns/);
        expect(step).not.toContain("--result");
        expect(step).not.toContain("stage-completion verification");
        expect(step).not.toContain("READY");
      });

      test("with a pass left, names the Unit's next pass", () => {
        const step = unitVerdict("NOT-READY");
        expect(step).toContain("--unit unit-alpha");
        expect(step).toContain("--iteration 2");
        expect(step).not.toContain("orchestrate next");
      });

      test("when the person wrote while it ran, names next first, with their words", () => {
        const step = unitVerdict("READY", {
          between: (proj) => {
            const replied = spawnSync(process.execPath, [join(dirname(LOG_TOOL), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
              cwd: proj, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "" },
              input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-unit-wrote", prompt: "looks fine, approve it" }),
            });
            expect(replied.status, `${replied.stdout}${replied.stderr}`).toBe(0);
          },
        });
        expect(step).toMatch(/^The person wrote since the review was requested: run `[^`]*orchestrate next`/);
      });

      test("of a stage no longer in flight names none", () => {
        expect(unitVerdict("READY", { box: "x" })).toBeUndefined();
      });

      // A unit-major walk keeps Current Stage on the first per-Unit stage, and
      // a later one's own box stays pending while its Units are worked.
      test("of a later stage of a unit-major walk, its box still pending, names next", () => {
        expect(unitVerdict("READY", { box: " " })).toMatch(/^No further review pass follows: run `[^`]*orchestrate next`/);
      });

      // A team's route hands the stage body back to a Unit with no completion
      // receipt, so a Unit still open on the stage records its completion first.
      test("of a Unit still open on its stage, records its completion before next", () => {
        const step = unitVerdict("READY", {
          between: (proj) => appendAuditEntry("UNIT_STARTED", {
            Stage: "code-generation", Unit: "unit-alpha", "Run floor": "unstarted#0",
          }, proj),
        });
        expect(step).toMatch(
          /^No further review pass follows: record this Unit's completion with `[^`]*state unit complete --stage code-generation --unit unit-alpha`, then run `[^`]*orchestrate next`/,
        );
      });

      test("of autonomous unit-major Code Generation, outside a swarm Bolt, names next", () => {
        const proj = seedProject("feature");
        const sf = seededStateFile(proj);
        writeFileSync(sf, readFileSync(sf, "utf8")
          .replace("- [ ] code-generation", "- [-] code-generation")
          .replace("## Runtime State\n", "## Runtime State\n- **Construction Iteration**: unit-major\n- **Construction Autonomy Mode**: autonomous\n"));
        writeReviewedArtifact(proj, "code-generation", "plan\n", "unit-alpha");
        const pass = [...CG, "--iteration", "1"];
        expect(runReview(proj, pass).status).toBe(0);
        const recorded = runReview(proj, [...pass, "--verdict", "READY"]);
        expect(recorded.status, recorded.stderr).toBe(0);
        expect(note(recorded.stdout)).toMatch(/^No further review pass follows: run `[^`]*orchestrate next`/);
      });

      // A swarm batch and a wave go on through their own loop (the referee's
      // check and finalize; the wave's other entries and `unit complete
      // --wave`), so a `next` there would run ahead of it.
      test("in a swarm Bolt names none, though a pass is left", () => {
        const proj = seedProject("feature");
        const sf = seededStateFile(proj);
        writeFileSync(sf, readFileSync(sf, "utf8")
          .replace("- [ ] code-generation", "- [-] code-generation")
          .replace("- **Test Strategy**: Minimal", "- **Test Strategy**: Minimal\n- **Review Override**: none\n- **Construction Autonomy Mode**: autonomous"));
        appendAuditEntry("BOLT_STARTED", {
          "Bolt names": "unit-alpha",
          "Batch number": "1",
          "Walking skeleton": "false",
          "Bolt slug": "unit-alpha",
        }, proj);
        writeSourceManifest(proj, "unit-alpha");
        const iterationOnly = { AIDLC_SKIP_SOURCE_FRESHNESS: "1" };
        const pass = [...CG, "--iteration", "1"];
        // Admitted with reviews off: the swarm's own declared class, so a second pass is left.
        expect(runReview(proj, pass, iterationOnly).status).toBe(0);
        const recorded = runReview(proj, [...pass, "--verdict", "NOT-READY"], iterationOnly);
        expect(recorded.status, recorded.stderr).toBe(0);
        expect(note(recorded.stdout)).toBeUndefined();
      });

      test("of a design stage a stage-major walk may run as a wave names none; unit by unit it names next", () => {
        for (const unitMajor of [false, true]) {
          const proj = seedProject("feature");
          const sf = seededStateFile(proj);
          let state = readFileSync(sf, "utf-8").replace(/^- \[S\] functional-design .*$/m, "- [-] functional-design \u2014 EXECUTE");
          if (unitMajor) state = state.replace("## Runtime State\n", "## Runtime State\n- **Construction Iteration**: unit-major\n");
          writeFileSync(sf, state);
          writeReviewedArtifact(proj, "functional-design", "# spec\n", "unit-alpha");
          const pass = ["--stage", "functional-design", "--reviewer", "aidlc-architecture-reviewer-agent", "--unit", "unit-alpha", "--iteration", "1"];
          expect(runReview(proj, pass).status).toBe(0);
          const recorded = runReview(proj, [...pass, "--verdict", "READY"]);
          expect(recorded.status, recorded.stderr).toBe(0);
          if (unitMajor) expect(note(recorded.stdout), "unit-major").toContain("orchestrate next");
          else expect(note(recorded.stdout), "stage-major").toBeUndefined();
        }
      });
    });
  });

  test("a gate rejection resets the ordinal, so a stale --iteration is corrected rather than refused as over budget", () => {
    // Regression: the budget was measured against the CALLER's `--iteration` as
    // well as against the engine's own `expected`. A gate rejection is an attempt
    // boundary, so after one the next request is ordinal 1 again - but a conductor
    // that kept counting asks for 2, and on an advisory stage (budget 1) that
    // claim alone produced REVIEW_BUDGET_EXHAUSTED. Its guidance sends the
    // conductor to the gate, which then refuses for REVIEW_EVIDENCE_MISSING
    // because the revision path needs the very receipt the refusal forbade, and
    // the only remedy left discards the attempt. Measured on a live run.
    const proj = seedProject("feature"); // requirements-analysis declares advisory
    const base = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
    ];
    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "1", "--verdict", "READY"]).status,
    ).toBe(0);

    // Timestamps are second-precision, and a rejection sharing a second with the
    // review it invalidates is the tie the attempt reducer warns about. Wait it out
    // so this case pins the ordinal reset, not the tiebreak.
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("GATE_REJECTED", {
      Stage: "requirements-analysis",
      Feedback: "add the missing section",
    }, proj);

    const stale = runReview(proj, [...base, "--iteration", "2"]);
    expect(stale.status).not.toBe(0);
    // The refusal names the ordinal to retry with, and does NOT claim the budget
    // is spent - the caller's arithmetic was wrong, the budget was not.
    expect(stale.stderr).toContain("the next iteration is 1");
    expect(stale.stderr).not.toContain("allows 1 review pass");

    // And the corrected ordinal is accepted, which is what the revision path needs.
    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
  });

  test("advisory stale receipt gets one recovery request at the next ordinal", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const base = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
    ];

    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "1", "--verdict", "READY"]).status,
    ).toBe(0);
    writeReviewedArtifact(proj, "requirements-analysis", "changed requirements\n");

    const retry = runReview(proj, [
      ...base,
      "--iteration", "2",
      "--retry-pending",
    ]);
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain(
      "completed before the stage output or project source changed",
    );
    expect(retry.stderr).toContain("--iteration 2");

    const wrongOrdinal = runReview(proj, [...base, "--iteration", "1"]);
    expect(wrongOrdinal.status).not.toBe(0);
    expect(wrongOrdinal.stderr).toContain("next iteration is 2");

    const recovery = runReview(proj, [...base, "--iteration", "2"]);
    expect(recovery.status).toBe(0);
    expect(recovery.stdout).toContain('"recovery":"stale-receipt"');
    expect(readAllAuditShards(proj)).toContain("**Recovery**: stale-receipt");

    const pendingRetry = runReview(proj, [
      ...base,
      "--iteration", "2",
      "--retry-pending",
    ]);
    expect(pendingRetry.status).toBe(0);
    expect(pendingRetry.stdout).toContain('"retry":"pending-request"');
    expect(pendingRetry.stdout).not.toContain('"recovery"');

    const recovered = runReview(proj, [...base, "--iteration", "2", "--verdict", "READY"]);
    expect(recovered.status).toBe(0);
    // The recovery pass re-checked a changed output: its gate's brief is the stale one.
    const recoveredStep = (JSON.parse(recovered.stdout.trim().split("\n").at(-1) ?? "{}") as { agent_note?: string }).agent_note;
    expect(recoveredStep).toContain("aidlc-review-brief.ts review --stage requirements-analysis --why stale");
    writeReviewedArtifact(proj, "requirements-analysis", "changed again\n");

    const spent = runReview(proj, [...base, "--iteration", "3"]);
    expect(spent.status).not.toBe(0);
    expect(spent.stderr).toContain("one recovery review was already used");
    expect(spent.stderr).toContain("human Request Changes decision");
    expect(spent.stderr).toContain("human's behalf");
  });

  test("adversarial stale receipt gets one recovery request after the full budget", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "code-generation",
      "reviewed implementation plan\n",
      "unit-alpha",
    );
    const base = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
    ];

    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(
      runReview(
        proj,
        [...base, "--iteration", "1", "--verdict", "NOT-READY"],
      ).status,
    ).toBe(0);
    expect(runReview(proj, [...base, "--iteration", "2"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "2", "--verdict", "READY"]).status,
    ).toBe(0);

    writeReviewedArtifact(
      proj,
      "code-generation",
      "changed implementation plan\n",
      "unit-alpha",
    );
    const recovery = runReview(proj, [...base, "--iteration", "3"]);
    expect(recovery.status).toBe(0);
    expect(recovery.stdout).toContain('"recovery":"stale-receipt"');
  });

  test("an early adversarial READY makes the next ordinal the recovery", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "code-generation",
      "reviewed implementation plan\n",
      "unit-alpha",
    );
    const base = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
    ];

    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "1", "--verdict", "READY"]).status,
    ).toBe(0);
    writeReviewedArtifact(
      proj,
      "code-generation",
      "changed after early READY\n",
      "unit-alpha",
    );

    const recovery = runReview(proj, [...base, "--iteration", "2"]);
    expect(recovery.status).toBe(0);
    expect(recovery.stdout).toContain('"recovery":"stale-receipt"');
    expect(readAllAuditShards(proj)).toContain("**Recovery**: stale-receipt");
    expect(
      runReview(proj, [...base, "--iteration", "2", "--verdict", "READY"]).status,
    ).toBe(0);

    writeReviewedArtifact(
      proj,
      "code-generation",
      "changed after recovery\n",
      "unit-alpha",
    );
    const retry = runReview(proj, [
      ...base,
      "--iteration", "3",
      "--retry-pending",
    ]);
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain(
      "one recovery review was already used",
    );
    expect(retry.stderr).not.toContain("Start the one recovery pass");
  });

  test("adversarial stage: budget is reviewer_max_iterations (2), iteration 3 refused", () => {
    const proj = seedProject("feature");
    const iterationOnly = { AIDLC_SKIP_SOURCE_FRESHNESS: "1" };
    // code-generation declares adversarial, cap 2 — and feature scope has no cap.
    for (const n of ["1", "2"]) {
      const request = [
        "--stage", "code-generation",
        "--reviewer", "aidlc-architecture-reviewer-agent",
        "--iteration", n,
      ];
      const ok = runReview(proj, request, iterationOnly);
      expect(ok.status).toBe(0);
      expect(
        runReview(proj, [...request, "--verdict", "NOT-READY"], iterationOnly).status,
      ).toBe(0);
    }
    const over = runReview(proj, [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--iteration", "3",
    ], iterationOnly);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 2 review passes");
    expect(over.stderr).toContain("approval gate");
  });

  test("scope review_cap lowers an adversarial budget to 1 (bugfix)", () => {
    const proj = seedProject("bugfix");
    // Spend the one pass the cap allows FIRST. Without it the attempt's next
    // ordinal is still 1, so asking for 2 is a wrong ordinal rather than an
    // exhausted budget - and this case is about the cap, not about arithmetic.
    // The pass is spent once its review returns; a pending one is still waiting.
    const first = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, first).status).toBe(0);
    const returned = runReview(proj, [...first, "--verdict", "NOT-READY"]);
    expect(returned.status, returned.stderr).toBe(0);
    const over = runReview(proj, [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--iteration", "2",
    ]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 1 review pass");
  });

  test("Review Override none refuses even iteration 1", () => {
    const proj = seedProject("feature");
    const sf = seededStateFile(proj);
    const state = readFileSync(sf, "utf8");
    writeFileSync(
      sf,
      state.replace(
        "- **Scope**: feature",
        "- **Scope**: feature\n- **Review Override**: none"
      )
    );
    const refused = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("allows 0 review passes");
  });

  // A stage this work runs with no review (express's review_cap none, a Review
  // Override of none): an agent that asks for one anyway is answered with its
  // own way on, the gate, and the person is asked nothing. Copilot's agent did
  // this on express in the 2.11.1 testing, and the person was asked what to
  // change in requirements nobody had found a problem with.
  for (const [label, scope, override] of [
    ["express", "express", false],
    ["a Review Override of none", "feature", true],
  ] as const) {
    test(`${label}: a review the stage does not run is refused with the gate as the agent's own step, then the gate opens`, () => {
      const proj = seedProject(scope);
      try {
        if (override) {
          const sf = seededStateFile(proj);
          writeFileSync(sf, readFileSync(sf, "utf8").replace(`- **Scope**: ${scope}`, `- **Scope**: ${scope}\n- **Review Override**: none`));
        }
        const request = ["--stage", "requirements-analysis", "--reviewer", "aidlc-product-lead-agent", "--iteration", "1"];
        const refused = runReview(proj, request);
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain("allows 0 review passes. This stage runs no review in this work: open the approval gate.");
        expect(refused.stderr).not.toContain("unresolved findings");
        const ask = refusalAsk(refused.stderr);
        expect(ask.agent_work, refused.stderr).toBe(true);
        expect(ask.remedies.map((remedy) => [remedy.op, remedy.requiresHuman])).toEqual([["present-findings-at-gate", false]]);
        expect(ask.remedies[0].action).toBe("This stage runs no review in this work: open its approval gate for the human.");
        expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(0);
        // The step it names, then next: the gate, never the stage body or a review again.
        seedAidlcMemory(proj);
        const opened = orchestrate(proj, ["report", "--stage", "requirements-analysis", "--result", "awaiting-approval"]);
        expect(opened.status, `${opened.stdout}${opened.stderr}`).toBe(0);
        expect(opened.stdout).toContain("Recorded awaiting-approval");
        const after = orchestrate(proj, ["next"]);
        const step = JSON.parse(after.stdout) as { kind: string; stage?: string; gate_only?: boolean; reviewer?: string };
        expect(step.stage, after.stdout).toBe("requirements-analysis");
        expect(step.gate_only, after.stdout).toBe(true);
        expect(step.reviewer).toBeUndefined();
        // Asked again at the open gate, the review is still refused.
        const again = runReview(proj, request);
        expect(again.status).not.toBe(0);
        expect(again.stderr).toContain("allows 0 review passes");
        expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(0);
      } finally {
        cleanupTestProject(proj);
      }
    });
  }

  // Only the budget refusal hands over the gate: a review asked for before the
  // summary is confirmed is refused for the summary, and the gate, which would
  // refuse it for the same reason, is not offered, first time or again.
  test("a Review Override of none: a review refused for the summary offers no gate", () => {
    const proj = seedProject("feature");
    try {
      const sf = seededStateFile(proj);
      writeFileSync(sf, readFileSync(sf, "utf8").replace("- **Scope**: feature", "- **Scope**: feature\n- **Review Override**: none"));
      const request = ["--stage", "requirements-analysis", "--reviewer", "aidlc-product-lead-agent", "--iteration", "1"];
      for (const attempt of [1, 2]) {
        const refused = runReview(proj, request, { AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "0" });
        expect(refused.status, `attempt ${attempt}`).not.toBe(0);
        expect(refused.stderr).not.toContain("allows 0 review passes");
        const ops = refusalAsk(refused.stderr).remedies.map((remedy) => remedy.op);
        expect(ops, `attempt ${attempt}: ${refused.stderr}`).toContain("reconfirm-summary");
        expect(ops).not.toContain("present-approval-gate");
        expect(ops).not.toContain("present-findings-at-gate");
      }
      expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(0);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("a resumed classic intent keeps one advisory pass gated and the cap-exempt pre-merge reviewer", () => {
    const proj = seedProject("classic");
    try {
      const first = [
        "--stage", "code-generation",
        "--reviewer", "aidlc-architecture-reviewer-agent",
        "--unit", "unit-alpha",
        "--iteration", "1",
      ];
      // Classic's advisory cap allows exactly one gated pass; spend it first so
      // the refusal below is about the budget, not a wrong ordinal.
      expect(runReview(proj, first).status).toBe(0);
      expect(runReview(proj, [...first, "--verdict", "NOT-READY"]).status).toBe(0);
      const request = [...first.slice(0, -1), "2"];
      const gated = runReview(proj, request);
      expect(gated.status).not.toBe(0);
      expect(gated.stderr).toContain("allows 1 review pass");

      const sf = seededStateFile(proj);
      writeFileSync(
        sf,
        `${readFileSync(sf, "utf-8")}\n- **Construction Autonomy Mode**: autonomous\n`,
      );
      appendAuditEntry("BOLT_STARTED", {
        "Bolt names": "unit-alpha",
        "Batch number": "1",
        "Walking skeleton": "false",
        "Bolt slug": "unit-alpha",
      }, proj);
      writeSourceManifest(proj, "unit-alpha");
      // The autonomous pre-merge review is exempt from the scope cap and opens
      // its own attempt, so its ordinal starts again at 1.
      const resumed = runReview(proj, first);
      expect(resumed.status, resumed.stderr).toBe(0);
      const completed = runReview(proj, [...first, "--verdict", "READY"]);
      expect(completed.status, completed.stderr).toBe(0);
      const audit = readAllAuditShards(proj);
      expect(audit).toContain("**Event**: REVIEW_REQUESTED");
      expect(audit).toContain("**Event**: REVIEW_COMPLETED");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("inline per-unit reviews remain subject to scope caps", () => {
    const proj = seedProject("bugfix");
    const dagDir = join(seededRecordDir(proj), "inception", "units-generation");
    mkdirSync(dagDir, { recursive: true });
    writeFileSync(
      join(dagDir, "unit-of-work-dependency.md"),
      "```yaml\nunits:\n  - name: unit-alpha\n    depends_on: []\n```\n",
      "utf-8",
    );
    const ok = runReview(proj, [
      "--stage", "functional-design",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "1",
    ]);
    expect(ok.status).toBe(0);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, proj);
    // The Bolt boundary opens a fresh attempt, so the pass above no longer counts
    // against this one. Spend this attempt's single pass before asking for a
    // second, or the refusal would be about the ordinal rather than the cap.
    // The pass is spent once its review returns; a pending one is still waiting.
    const spent = [
      "--stage", "functional-design",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "1",
    ];
    expect(runReview(proj, spent).status).toBe(0);
    const returned = runReview(proj, [...spent, "--verdict", "NOT-READY"]);
    expect(returned.status, returned.stderr).toBe(0);
    const over = runReview(proj, [
      "--stage", "functional-design",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "2",
    ]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 1 review pass");
    // A spent pass keeps its own way on; only a stage that runs no review names the gate.
    expect(over.stderr).not.toContain("runs no review");
  });

  test("a matching autonomous Bolt attempt uses the declared class", () => {
    const proj = seedProject("feature");
    const iterationOnly = { AIDLC_SKIP_SOURCE_FRESHNESS: "1" };
    const sf = seededStateFile(proj);
    writeFileSync(
      sf,
      readFileSync(sf, "utf8").replace(
        "- **Test Strategy**: Minimal",
        "- **Test Strategy**: Minimal\n- **Review Override**: none\n- **Construction Autonomy Mode**: autonomous",
      ),
    );
    seedBoltDagBatches(proj, [["unit-alpha"]]);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, proj);
    writeSourceManifest(proj, "unit-alpha");
    for (const iteration of ["1", "2"]) {
      const request = [
        "--stage", "code-generation",
        "--reviewer", "aidlc-architecture-reviewer-agent",
        "--unit", "unit-alpha",
        "--iteration", iteration,
      ];
      const ok = runReview(proj, request, iterationOnly);
      expect(ok.status).toBe(0);
      expect(
        runReview(proj, [...request, "--verdict", "NOT-READY"], iterationOnly).status,
      ).toBe(0);
    }
    const over = runReview(proj, [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "3",
    ], iterationOnly);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 2 review passes");

    appendAuditEntry("BOLT_FAILED", {
      "Bolt slug": "unit-alpha",
      Reason: "review-failed",
    }, proj);
    const afterFailure = runReview(proj, [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "1",
    ], iterationOnly);
    expect(afterFailure.status).not.toBe(0);
    expect(afterFailure.stderr).toContain("allows 0 review passes");
  });

  test("an advisory autonomous Bolt remains single-pass", () => {
    const proj = seedProject("feature");
    const sf = seededStateFile(proj);
    writeFileSync(
      sf,
      readFileSync(sf, "utf8").replace(
        "- **Test Strategy**: Minimal",
        "- **Test Strategy**: Minimal\n- **Construction Autonomy Mode**: autonomous",
      ),
    );
    seedBoltDagBatches(proj, [["unit-alpha"]]);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, proj);
    writeSourceManifest(proj, "unit-alpha");

    const graph = JSON.parse(readFileSync(STAGE_GRAPH, "utf-8")) as Array<Record<string, unknown>>;
    const codeGeneration = graph.find((stage) => stage.slug === "code-generation");
    if (!codeGeneration) throw new Error("code-generation missing from test stage graph");
    codeGeneration.review_class = "advisory";
    codeGeneration.reviewer_max_iterations = 2;
    const graphPath = join(proj, "advisory-stage-graph.json");
    writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`);
    const env = { AIDLC_STAGE_GRAPH: graphPath };

    const single = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "1",
    ];
    expect(runReview(proj, single, env).status).toBe(0);
    // The pass is spent once its review returns; a pending one is still waiting.
    const returned = runReview(proj, [...single, "--verdict", "NOT-READY"], env);
    expect(returned.status, returned.stderr).toBe(0);
    const refused = runReview(proj, [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "2",
    ], env);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("allows 1 review pass");
    expect(refused.stderr).toContain("Do not ask the reviewer again");
  });

  test("an autonomous Bolt with spent recovery halts before claim or merge", () => {
    const proj = seedProject("feature");
    const sf = seededStateFile(proj);
    writeFileSync(
      sf,
      readFileSync(sf, "utf8").replace(
        "- **Test Strategy**: Minimal",
        "- **Test Strategy**: Minimal\n- **Construction Autonomy Mode**: autonomous",
      ),
    );
    seedBoltDagBatches(proj, [["unit-alpha"]]);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, proj);
    writeReviewedArtifact(
      proj,
      "code-generation",
      "reviewed implementation plan\n",
      "unit-alpha",
    );
    const base = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
    ];

    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "1", "--verdict", "READY"]).status,
    ).toBe(0);
    writeReviewedArtifact(
      proj,
      "code-generation",
      "changed before recovery\n",
      "unit-alpha",
    );
    expect(runReview(proj, [...base, "--iteration", "2"]).status).toBe(0);
    expect(
      runReview(proj, [...base, "--iteration", "2", "--verdict", "READY"]).status,
    ).toBe(0);
    writeReviewedArtifact(
      proj,
      "code-generation",
      "changed after recovery\n",
      "unit-alpha",
    );

    const spent = runReview(proj, [...base, "--iteration", "3"]);
    expect(spent.status).not.toBe(0);
    expect(spent.stderr).toContain("Do not put autonomous Unit");
    expect(spent.stderr).toContain("do not run finalize or merge");
    expect(spent.stderr).toContain("aidlc-bolt.ts abort");
    expect(spent.stderr).toContain("engine swarm prepare");
    expect(spent.stderr).not.toContain("approval gate");
  });

  test("a failed dispatch can retry its unmatched request without consuming an iteration", () => {
    const proj = seedProject("feature");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);

    const retry = runReview(proj, [...request, "--retry-pending"]);
    expect(retry.status).toBe(0);
    expect(retry.stdout).toContain('"retry":"pending-request"');
    const auditAfterRetry = readAllAuditShards(proj);
    expect(auditAfterRetry.match(/\*\*Event\*\*: REVIEW_REQUESTED/g)?.length).toBe(2);
    expect(auditAfterRetry).toContain("**Retry**: pending-request");

    const completed = runReview(proj, [...request, "--verdict", "READY"]);
    expect(completed.status).toBe(0);

    const noLongerPending = runReview(proj, [...request, "--retry-pending"]);
    expect(noLongerPending.status).not.toBe(0);
    expect(noLongerPending.stderr).toContain("no pending request with that number exists");

    const overBudget = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "2",
    ], { AIDLC_TEST_KEEP_REVIEW: "1" });
    expect(overBudget.status).not.toBe(0);
    expect(overBudget.stderr).toContain("allows 1 review pass");
  });

  test("REVIEW_COMPLETED must pair to an unmatched request iteration", () => {
    const proj = seedProject("feature");
    const unpaired = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "5",
      "--verdict", "READY",
    ]);
    expect(unpaired.status).not.toBe(0);
    expect(unpaired.stderr).toContain("no pending request with that number exists");

    expect(runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ]).status).toBe(0);
    const done = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
      "--verdict", "READY",
    ]);
    expect(done.status).toBe(0);
    expect(done.stdout).toContain("REVIEW_COMPLETED");
    const duplicate = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
      "--verdict", "READY",
    ]);
    expect(duplicate.status).not.toBe(0);
    expect(duplicate.stderr).toContain("no pending request with that number exists");
  });

  test("missing and malformed request iterations are refused", () => {
    for (const iteration of [undefined, "0", "-1", "1.5", "not-a-number"]) {
      const proj = seedProject("feature");
      const args = [
        "--stage", "requirements-analysis",
        "--reviewer", "aidlc-product-lead-agent",
      ];
      if (iteration !== undefined) args.push("--iteration", iteration);
      const refused = runReview(proj, args);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("--iteration <positive integer>");
      expect(readAllAuditShards(proj)).not.toContain("**Event**: REVIEW_REQUESTED");
    }
  });

  test("a normal request is refused while another iteration is unmatched", () => {
    const proj = seedProject("feature");
    const args = (iteration: string) => [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--iteration", iteration,
    ];
    expect(runReview(proj, args("1")).status).toBe(0);
    const duplicate = runReview(proj, args("1"));
    expect(duplicate.status).not.toBe(0);
    expect(duplicate.stderr).toContain("still waiting for a verdict");
    const concurrentNext = runReview(proj, args("2"));
    expect(concurrentNext.status).not.toBe(0);
    expect(concurrentNext.stderr).toContain("still waiting for a verdict");

    expect(
      runReview(proj, [...args("1"), "--verdict", "NOT-READY"]).status,
    ).toBe(0);
    expect(runReview(proj, args("2")).status).toBe(0);
    const rows =
      readAllAuditShards(proj).match(/\*\*Event\*\*: REVIEW_REQUESTED/g) ?? [];
    expect(rows.length).toBe(2);
  });

  test("a review recorded from the review file binds the request id, the record digest, and the unchanged artifact", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    const requestRun = runReview(proj, request);
    expect(requestRun.status).toBe(0);
    const requestOutput = JSON.parse(requestRun.stdout) as {
      requestId: string;
      reviewFile: string;
    };
    expect(requestOutput.requestId).toMatch(/^review:[0-9a-f]{32}$/);
    // The request's own slot, named by its id.
    expect(requestOutput.reviewFile).toMatch(
      /\/\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.[0-9a-f]{32}\.review\.md$/,
    );
    expect(requestOutput.reviewFile).toContain(`/1.${requestOutput.requestId.slice("review:".length)}.review.md`);
    const requested = auditBlocks(proj, "REVIEW_REQUESTED")[0];
    const requestFingerprint = auditBlockField(
      requested,
      "Artifact Fingerprint",
    );
    expect(requestFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(auditBlockField(requested, "Request Id")).toBe(requestOutput.requestId);
    // The request pins no appendix boundary: nothing will be appended.
    expect(auditBlockField(requested, "Review Appendix Artifact")).toBeNull();
    expect(auditBlockField(requested, "Review Appendix Offset")).toBeNull();

    const completedRun = runReview(proj, [...request, "--verdict", "READY"]);
    expect(completedRun.status, completedRun.stderr).toBe(0);
    const completedOutput = JSON.parse(completedRun.stdout) as { reviewRecord: string };
    expect(completedOutput.reviewRecord).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    expect(existsSync(join(proj, requestOutput.reviewFile))).toBe(false);
    expect(readFileSync(artifact, "utf-8")).toBe("reviewed requirements\n");

    const completed = auditBlocks(proj, "REVIEW_COMPLETED")[0];
    expect(auditBlockField(completed, "Request Fingerprint")).toBe(
      requestFingerprint,
    );
    expect(auditBlockField(completed, "Artifact Fingerprint")).toBe(
      requestFingerprint,
    );
    expect(auditBlockField(completed, "Request Id")).toBe(requestOutput.requestId);
    expect(auditBlockField(completed, "Review Record")).toBe(
      completedOutput.reviewRecord,
    );
    const recordPath = join(seededRecordDir(proj), completedOutput.reviewRecord);
    const recordBytes = readFileSync(recordPath);
    const recordDigest = auditBlockField(completed, "Review Record Digest") as string;
    expect(recordDigest).toBe(reviewRecordDigest(recordBytes));
    const record = JSON.parse(recordBytes.toString("utf-8")) as ReviewRecord;
    expect(record.verdict).toBe("READY");
    expect(record.reviewer).toBe("aidlc-product-lead-agent");
    expect(record.iteration).toBe(1);
    expect(record.request_id).toBe(requestOutput.requestId);
    expect(record.artifact_fingerprint).toBe(requestFingerprint as string);
    expect(record.body).toContain("**Verdict:** READY");

    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from stage graph");
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(receipts.stageVerdict).toBe("READY");
    expect(latestReviewRecordRefs(proj, stage).get("")).toMatchObject({
      path: completedOutput.reviewRecord,
      digest: recordDigest,
      completion: completed,
    });

    // A record edited after the fact no longer hashes to its row: it is not
    // the review any more.
    writeFileSync(recordPath, recordBytes.toString("utf-8").replace("READY", "NOT-READY"));
    expect(
      readReviewRecord(proj, { path: completedOutput.reviewRecord, digest: recordDigest }),
    ).toBeNull();
    writeFileSync(recordPath, recordBytes);

    appendFileSync(artifact, "\npost-receipt mutation\n", "utf-8");
    const stale = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(stale.stageVerdict).toBeNull();
    expect(stale.stageStale).toBe(true);
  });

  // A live Copilot run: the reviewer wrote a whole READY review with one
  // `## What I verified` heading, the logger refused it, and the conductor ran
  // the reviewer again (16 more minutes). Such a review records as
  // written, with only that heading line made `###`.
  const r1Review = (verdictLine = "**Verdict:** READY", heading = "## What I verified") => [
    "**Reviewer:** aidlc-product-lead-agent",
    "",
    verdictLine,
    "",
    "**Iteration:** 1",
    "",
    "Advisory review of the stage.",
    "",
    heading,
    "",
    "- **Reported defect is fixed.** The end comparison now keeps the last day.",
    "",
    "### Findings",
    "",
    "**Prior findings**",
    "",
    "| ID | Now | Severity | Note |",
    "|---|---|---|---|",
    "",
    "**New findings**",
    "",
    "| Severity | Location | Finding | Required action |",
    "|---|---|---|---|",
    "",
  ].join("\n");
  const requestHeadingReview = () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status, requested.stderr).toBe(0);
    const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
    mkdirSync(dirname(join(proj, reviewFile)), { recursive: true });
    const record = (review: string) => {
      writeFileSync(join(proj, reviewFile), review, "utf-8");
      return runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    };
    return { proj, record };
  };

  test("a whole review with a ## heading records the first time, with only that heading made ###", () => {
    const { proj, record } = requestHeadingReview();
    const recorded = record(r1Review());
    expect(recorded.status, recorded.stderr).toBe(0);
    const completed = auditBlocks(proj, "REVIEW_COMPLETED");
    expect(completed).toHaveLength(1);
    expect(auditBlockField(completed[0], "Verdict")).toBe("READY");
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
    const { reviewRecord } = JSON.parse(recorded.stdout) as { reviewRecord: string };
    const body = (JSON.parse(readFileSync(join(seededRecordDir(proj), reviewRecord), "utf-8")) as ReviewRecord).body;
    expect(body).toBe(r1Review("**Verdict:** READY", "### What I verified"));
    expect(auditBlockField(completed[0], "Review Headings Made Level 3")).toBe("line 9: ## What I verified");
  });

  test("only the heading markers change: a byte order mark, line endings and an opening ## Review are kept", () => {
    const { proj, record } = requestHeadingReview();
    const original = "\uFEFF## Review\r\n\r\n" + r1Review().replaceAll("\n", "\r\n").replace("Advisory", "# Advisory notes\r\n\r\nAdvisory");
    const recorded = record(original);
    expect(recorded.status, recorded.stderr).toBe(0);
    const { reviewRecord } = JSON.parse(recorded.stdout) as { reviewRecord: string };
    const body = (JSON.parse(readFileSync(join(seededRecordDir(proj), reviewRecord), "utf-8")) as ReviewRecord).body;
    expect(body).toBe(
      original.replace("\r\n# Advisory notes", "\r\n### Advisory notes").replace("## What I verified", "### What I verified"),
    );
    expect(body.startsWith("\uFEFF## Review\r\n")).toBe(true);
    const completed = auditBlocks(proj, "REVIEW_COMPLETED");
    expect(auditBlockField(completed[0], "Review Headings Made Level 3")).toBe(
      "line 9: # Advisory notes; line 13: ## What I verified",
    );
  });

  test("a ## heading right after a table is made ### too", () => {
    const { proj, record } = requestHeadingReview();
    // Straight after the last table row, with no blank line between.
    const review = `${r1Review()}## Notes after the table\n\nMore notes.\n`;
    const recorded = record(review);
    expect(recorded.status, recorded.stderr).toBe(0);
    const { reviewRecord } = JSON.parse(recorded.stdout) as { reviewRecord: string };
    const body = (JSON.parse(readFileSync(join(seededRecordDir(proj), reviewRecord), "utf-8")) as ReviewRecord).body;
    expect(body).toBe(
      review.replace("## What I verified", "### What I verified").replace("\n## Notes after", "\n### Notes after"),
    );
    expect(auditBlockField(auditBlocks(proj, "REVIEW_COMPLETED")[0], "Review Headings Made Level 3")).toBe(
      "line 9: ## What I verified; line 24: ## Notes after the table",
    );
  });

  test("a heading never hides another defect, and heading forms that cannot be made ### still refuse", () => {
    const { proj, record } = requestHeadingReview();
    const wrongVerdict = record(r1Review("**Verdict:** NOT-READY"));
    expect(wrongVerdict.status).not.toBe(0);
    expect(wrongVerdict.stderr).toContain("exactly one canonical verdict line matching --verdict");
    for (const heading of [
      "What I verified\n---------------",
      "> ## What I verified",
      "<h2>What I verified</h2>",
    ]) {
      const refused = record(r1Review("**Verdict:** READY", heading));
      expect(refused.status, heading).not.toBe(0);
      expect(refused.stderr, heading).toMatch(/no (later )?rendered (HTML )?H1 or H2 heading/);
    }
    // A heading-shaped line in code is not a heading and is kept as written.
    const fenced = record(r1Review("**Verdict:** READY", "```\n## What I verified\n```"));
    expect(fenced.status, fenced.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
  });

  test("a changed or missing named review record cannot authorize approval", () => {
    for (const damage of ["changed", "missing"] as const) {
      const proj = seedProject("feature");
      writeReviewedArtifact(
        proj,
        "requirements-analysis",
        "reviewed requirements\n",
      );
      const request = [
        "--stage", "requirements-analysis",
        "--reviewer", "aidlc-product-lead-agent",
        "--iteration", "1",
      ];
      const requested = runReview(proj, request);
      expect(requested.status, requested.stderr).toBe(0);
      const requestOutput = JSON.parse(requested.stdout) as { reviewFile: string };
      mkdirSync(dirname(join(proj, requestOutput.reviewFile)), { recursive: true });
      writeFileSync(
        join(proj, requestOutput.reviewFile),
        reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
          "| ID | Severity | Location | Finding | Required action | Status |\n" +
            "|---|---|---|---|---|---|\n" +
            "| R-01 | High | requirements.md | Missing case | Add it | New |",
        ).trimStart(),
        "utf-8",
      );
      const completed = runReview(proj, [...request, "--verdict", "READY"], {
        AIDLC_TEST_NO_REVIEW_FILE: "1",
      });
      expect(completed.status, completed.stderr).toBe(0);
      const recordRef = JSON.parse(completed.stdout) as { reviewRecord: string };
      const recordPath = join(seededRecordDir(proj), recordRef.reviewRecord);
      if (damage === "changed") {
        appendFileSync(recordPath, " ", "utf-8");
      } else {
        unlinkSync(recordPath);
      }

      const stage = resolveStage("requirements-analysis");
      if (!stage) throw new Error("requirements-analysis missing from stage graph");
      const receipts = freshReviewReceipts(
        proj,
        readFileSync(seededStateFile(proj), "utf-8"),
        stage,
        { reviewClass: "advisory" },
      );
      expect(receipts.stageVerdict).toBeNull();
      expect(receipts.stagePending).toEqual({
        state: "retry-required",
        iteration: 1,
        recovery: false,
        verificationFailed: true,
      });
      expect(latestReviewRecordRefs(proj, stage).has("")).toBe(false);
      expect(readReviewArtifactContexts(proj, stage)).toHaveLength(0);

      const statePath = seededStateFile(proj);
      writeFileSync(
        statePath,
        readFileSync(statePath, "utf-8").replace(
          "- [-] requirements-analysis — EXECUTE",
          "- [?] requirements-analysis — EXECUTE",
        ),
      );
      const approval = runState(proj, ["approve", "requirements-analysis"]);
      expect(approval.status).not.toBe(0);
      expect(`${approval.stdout}${approval.stderr}`).toContain(
        "the recorded review could not be verified and the review must be run again",
      );
      expect(`${approval.stdout}${approval.stderr}`).toContain("--retry-pending");
      const refusal = JSON.parse(`${approval.stdout}${approval.stderr}`) as {
        error: string;
      };
      expect(refusal.error).toContain('"ask_type":"guard-recovery"');
      expect(refusal.error).toContain('"executableNow":true');
    }
  });

  test("a pre-appendix legacy pair still carries its verdict while a recordless modern completion does not", () => {
    const legacyProj = seedProject("feature");
    writeReviewedArtifact(
      legacyProj,
      "requirements-analysis",
      "legacy reviewed requirements\n",
    );
    const legacyStage = resolveStage("requirements-analysis");
    if (!legacyStage) throw new Error("requirements-analysis missing from stage graph");
    const legacyFingerprint = reviewArtifactFingerprint(legacyProj, legacyStage);
    if (legacyFingerprint === null) throw new Error("requirements artifact missing");
    const legacyFields = {
      Stage: "requirements-analysis",
      Reviewer: "aidlc-product-lead-agent",
      Iteration: "1",
      "Artifact Fingerprint": legacyFingerprint,
    };
    appendAuditEntry("REVIEW_REQUESTED", legacyFields, legacyProj);
    appendAuditEntry(
      "REVIEW_COMPLETED",
      { ...legacyFields, Verdict: "READY" },
      legacyProj,
    );
    const legacyReceipts = freshReviewReceipts(
      legacyProj,
      readFileSync(seededStateFile(legacyProj), "utf-8"),
      legacyStage,
      { reviewClass: "advisory" },
    );
    expect(legacyReceipts.stageVerdict).toBe("READY");
    expect(legacyReceipts.stagePending).toBeNull();

    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status, requested.stderr).toBe(0);
    const requestOutput = JSON.parse(requested.stdout) as { requestId: string };
    const requestBlock = auditBlocks(proj, "REVIEW_REQUESTED")[0];
    const fingerprint = auditBlockField(requestBlock, "Artifact Fingerprint") as string;
    appendAuditEntry(
      "REVIEW_COMPLETED",
      {
        Stage: "requirements-analysis",
        Reviewer: "aidlc-product-lead-agent",
        Iteration: "1",
        Verdict: "READY",
        "Request Fingerprint": fingerprint,
        "Artifact Fingerprint": fingerprint,
        "Request Id": requestOutput.requestId,
      },
      proj,
    );

    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from stage graph");
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(receipts.stageVerdict).toBeNull();
    expect(receipts.stagePending).toEqual({
      state: "retry-required",
      iteration: 1,
      recovery: false,
      verificationFailed: true,
    });
    expect(latestReviewRecordRefs(proj, stage).has("")).toBe(false);
    expect(readReviewArtifactContexts(proj, stage)).toHaveLength(0);

    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(
        "- [-] requirements-analysis — EXECUTE",
        "- [?] requirements-analysis — EXECUTE",
      ),
    );
    const approval = runState(proj, ["approve", "requirements-analysis"]);
    expect(approval.status).not.toBe(0);
    expect(`${approval.stdout}${approval.stderr}`).toContain(
      "the recorded review could not be verified and the review must be run again",
    );
    expect(`${approval.stdout}${approval.stderr}`).toContain("--retry-pending");
  });

  test("a tolerated embedded completion is copied into its named record", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status).toBe(0);
    const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
    const requestFingerprint = auditBlockField(
      auditBlocks(proj, "REVIEW_REQUESTED")[0],
      "Artifact Fingerprint",
    );

    const reviewFinding = "Copy the appendix finding into the record.";
    const findings = [
      "| ID | Severity | Location | Finding | Required action | Status |",
      "|---|---|---|---|---|---|",
      `| R-01 | Major | requirements.md > Scope | ${reviewFinding} | Clarify scope | New |`,
    ].join("\n");
    appendFileSync(
      artifact,
      reviewAppendix("aidlc-product-lead-agent", 1, "READY", findings),
      "utf-8",
    );
    // Both a review file and an appended section: the artifact must carry the
    // requested bytes, so this is refused until the section goes.
    const both = runReview(proj, [...request, "--verdict", "READY"]);
    expect(both.status).not.toBe(0);
    expect(both.stderr).toContain("a review file was also written");
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);

    // With no review file, the appended section is the (deprecated) review.
    unlinkSync(join(proj, reviewFile));
    const embedded = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_EMBEDDED: "1",
    });
    expect(embedded.status, embedded.stderr).toBe(0);
    const completed = auditBlocks(proj, "REVIEW_COMPLETED")[0];
    expect(auditBlockField(completed, "Request Fingerprint")).toBe(requestFingerprint);
    // The tolerated appendix is copied into the universal completion record.
    expect(auditBlockField(completed, "Artifact Fingerprint")).not.toBe(requestFingerprint);
    expect(auditBlockField(completed, "Review Record")).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from stage graph");
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(receipts.stageVerdict).toBe("READY");
    expect(latestReviewRecordRefs(proj, stage).get("")).toMatchObject({
      path: auditBlockField(completed, "Review Record"),
    });
    expect(readReviewArtifactContexts(proj, stage)).toMatchObject([{
      verdict: "READY",
      findings: [{ id: "R-01", finding: reviewFinding, status: "New" }],
    }]);
  });

  test("literal Review examples cannot become the existing reviewer appendix", () => {
    const examples = [
      {
        name: "fenced",
        lines: [
          "```markdown",
          "## Review",
          "",
          "**Verdict:** READY",
          "**Reviewer:** aidlc-product-lead-agent",
          "**Iteration:** 1",
          "```",
        ],
      },
      {
        name: "commented",
        lines: [
          "<!--",
          "## Review",
          "",
          "**Verdict:** READY",
          "**Reviewer:** aidlc-product-lead-agent",
          "**Iteration:** 1",
          "-->",
        ],
      },
      {
        name: "raw HTML",
        lines: [
          "<pre>",
          "## Review",
          "",
          "**Verdict:** READY",
          "**Reviewer:** aidlc-product-lead-agent",
          "**Iteration:** 1",
          "</pre>",
        ],
      },
    ] as const;

    for (const example of examples) {
      const proj = seedProject("feature");
      const body = [
        "# Requirements",
        "",
        "The following is only a formatting example:",
        "",
        ...example.lines,
        "",
        "Actual reviewed requirements remain unchanged.",
        "",
      ].join("\n");
      const artifact = writeReviewedArtifact(
        proj,
        "requirements-analysis",
        body,
      );
      const stage = resolveStage("requirements-analysis");
      if (!stage) {
        throw new Error("requirements-analysis missing from stage graph");
      }
      // The locator sees no appendix: a literal example inside a fence, a
      // comment, or raw HTML is content, so the body view IS the artifact.
      const snapshot = reviewArtifactSnapshot(proj, stage);
      if (!snapshot) throw new Error(`${example.name}: review snapshot failed`);
      expect(snapshot.appendix.length, example.name).toBe(0);
      expect(snapshot.bodyFingerprints, example.name).toEqual([
        snapshot.fingerprint,
      ]);

      const request = [
        "--stage", "requirements-analysis",
        "--reviewer", "aidlc-product-lead-agent",
        "--iteration", "1",
      ];
      expect(
        runReview(proj, request, { AIDLC_TEST_KEEP_REVIEW: "1" }).status,
        example.name,
      ).toBe(0);
      expect(
        auditBlockField(
          auditBlocks(proj, "REVIEW_REQUESTED")[0],
          "Artifact Fingerprint",
        ),
        example.name,
      ).toBe(snapshot.fingerprint);

      // No review was written for the request, and the example is not one:
      // the verdict is refused and the artifact is untouched.
      const unchanged = runReview(
        proj,
        [...request, "--verdict", "READY"],
        { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
      );
      expect(unchanged.status, example.name).not.toBe(0);
      expect(unchanged.stderr, example.name).toContain("no review was written");
      expect(auditBlocks(proj, "REVIEW_COMPLETED"), example.name).toHaveLength(
        0,
      );
      expect(readFileSync(artifact, "utf-8"), example.name).toBe(body);
    }
  });

  test("--retry-pending cannot rebaseline changed review input into a READY receipt", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    expect(runReview(proj, request).status).toBe(0);
    writeFileSync(
      artifact,
      `changed while reviewer was running\n${reviewAppendix(
        "aidlc-product-lead-agent",
        1,
        "READY",
      )}`,
      "utf-8",
    );

    const staleVerdict = runReview(proj, [...request, "--verdict", "READY"]);
    expect(staleVerdict.status).not.toBe(0);
    expect(staleVerdict.stderr).toContain(
      "output documents changed after review iteration 1 started",
    );

    const retry = runReview(proj, [...request, "--retry-pending"]);
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain("cannot rebaseline changed content");
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
  });

  test("a pending review is still waiting for its verdict, not out of passes", () => {
    const proj = seedProject("feature");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
    ];
    expect(runReview(proj, [...request, "--iteration", "1"]).status).toBe(0);
    const next = runReview(proj, [...request, "--iteration", "2"]);
    expect(next.status).not.toBe(0);
    expect(next.stderr).toContain("iteration 1 is still waiting for a verdict");
    expect(next.stderr).not.toContain("include the findings in the approval summary");
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
  });

  test("a review interrupted before its verdict, whose outputs then changed, is requested again at the same pass", () => {
    // An interrupt: the reviewer was cut off, the outputs were rewritten, and the
    // one pass was spent on a request that could never finish.
    const proj = seedProject("bugfix");
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
    ];
    const first = runReview(proj, [...request, "--iteration", "1"]);
    expect(first.status, first.stderr).toBe(0);
    const { requestId } = JSON.parse(first.stdout) as { requestId: string };
    writeFileSync(artifact, "requirements rewritten after the request\n", "utf-8");

    // Neither the retry nor the next pass number leaves the conductor stuck:
    // both name the one request that works.
    const retry = runReview(proj, [...request, "--iteration", "1", "--retry-pending"]);
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain("cannot rebaseline changed content");
    expect(retry.stderr).toContain("request it again instead");
    // The command names the project the request belongs to, so it also works
    // when the review runs against a Bolt worktree from the main workspace.
    expect(retry.stderr).toMatch(/--iteration 1 --project-dir \S/);
    expect(retry.stderr).toContain(basename(proj));
    const second = runReview(proj, [...request, "--iteration", "2"]);
    expect(second.status).not.toBe(0);
    expect(second.stderr).toContain("is requested again as iteration 1");
    expect(second.stderr).toMatch(/--iteration 1 --project-dir \S/);
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);

    const state = readFileSync(seededStateFile(proj), "utf-8");
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis not in the stage graph");
    const before = guardAttemptState(proj, state, stage).attempt;
    expect(before.nextReview?.iteration).toBe(1);
    expect(before.nextReview?.request).toMatch(/ review --stage requirements-analysis --reviewer \S+ --iteration 1 --project-dir \S/);
    expect(before.pendingReview).toBeUndefined();

    const again = runReview(proj, [...request, "--iteration", "1"]);
    expect(again.status, again.stderr).toBe(0);
    const reply = JSON.parse(again.stdout) as { requestId: string; replaces?: string };
    expect(reply.replaces).toBe(requestId);
    expect(reply.requestId).not.toBe(requestId);
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(2);
    expect(auditBlockField(requests[1], "Iteration")).toBe("1");
    expect(auditBlockField(requests[1], "Replaces Request Id")).toBe(requestId);
    expect(auditBlockField(requests[1], "Artifact Fingerprint")).not.toBe(
      auditBlockField(requests[0], "Artifact Fingerprint"),
    );

    const verdict = runReview(proj, [...request, "--iteration", "1", "--verdict", "READY"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    const over = runReview(proj, [...request, "--iteration", "2"]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 1 review pass");
  });

  test("an interrupted per-unit review whose outputs changed reads as the same pass to request again", () => {
    // Wave entries, gate refusals and the guard recovery all read this one
    // projection, so none of them sends the conductor to a retry that cannot work.
    const proj = seedProject("bugfix");
    const dagDir = join(seededRecordDir(proj), "inception", "units-generation");
    mkdirSync(dagDir, { recursive: true });
    writeFileSync(
      join(dagDir, "unit-of-work-dependency.md"),
      "```yaml\nunits:\n  - name: unit-alpha\n    depends_on: []\n```\n",
      "utf-8",
    );
    const request = [
      "--stage", "functional-design",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
      "--iteration", "1",
    ];
    const first = runReview(proj, request);
    expect(first.status, first.stderr).toBe(0);
    const stage = resolveStage("functional-design");
    if (!stage) throw new Error("functional-design missing from stage graph");
    const read = () =>
      freshReviewReceipts(proj, readFileSync(seededStateFile(proj), "utf-8"), stage, {
        reviewClass: "advisory",
      }).unitPending.get("unit-alpha");
    expect(read()).toMatchObject({ state: "retry-required", iteration: 1 });
    writeReviewedArtifact(proj, "functional-design", "spec rewritten after the request\n", "unit-alpha");
    expect(read()).toMatchObject({ state: "outstanding", iteration: 1 });

    const again = runReview(proj, request);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain('"replaces"');
    // The replacement is pending like any request; interrupted in turn, it is
    // requested again at the same pass.
    expect(read()).toMatchObject({ state: "retry-required", iteration: 1 });
    writeReviewedArtifact(proj, "functional-design", "spec rewritten twice\n", "unit-alpha");
    expect(read()).toMatchObject({ state: "outstanding", iteration: 1 });
    const third = runReview(proj, request);
    expect(third.status, third.stderr).toBe(0);
    expect(third.stdout).toContain('"replaces"');
    expect(read()).toMatchObject({ state: "retry-required", iteration: 1 });
    const verdict = runReview(proj, [...request, "--verdict", "READY"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    expect(read()).toBeUndefined();
  });

  test("a source walk that cannot be read never turns an interrupted review into a new request", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "code-generation", "reviewed implementation plan\n", "unit-alpha");
    const base = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--unit", "unit-alpha",
    ];
    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    // The reviewer is cut off and the plan changes before its verdict.
    writeReviewedArtifact(proj, "code-generation", "changed implementation plan\n", "unit-alpha");
    const stage = resolveStage("code-generation");
    if (!stage) throw new Error("code-generation missing from stage graph");
    const read = (options: { sourceState?: null } = {}) =>
      freshReviewReceipts(proj, readFileSync(seededStateFile(proj), "utf-8"), stage, {
        reviewClass: "adversarial",
        ...options,
      }).unitPending.get("unit-alpha");
    expect(read()).toMatchObject({ state: "outstanding", iteration: 1 });
    // Without a readable source walk nothing proves the source changed, so the
    // request keeps waiting instead of being replaced.
    expect(read({ sourceState: null })).toMatchObject({ state: "retry-required", iteration: 1 });
  });

  test("replacing the recovery review keeps it the attempt's one recovery", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const base = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
    ];
    expect(runReview(proj, [...base, "--iteration", "1"]).status).toBe(0);
    expect(runReview(proj, [...base, "--iteration", "1", "--verdict", "READY"]).status).toBe(0);
    writeReviewedArtifact(proj, "requirements-analysis", "changed requirements\n");
    const recovery = runReview(proj, [...base, "--iteration", "2"]);
    expect(recovery.status, recovery.stderr).toBe(0);
    expect(recovery.stdout).toContain('"recovery":"stale-receipt"');

    // The recovery reviewer is cut off and the outputs change again.
    writeReviewedArtifact(proj, "requirements-analysis", "changed during the recovery review\n");
    const again = runReview(proj, [...base, "--iteration", "2"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain('"recovery":"stale-receipt"');
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(3);
    expect(auditBlockField(requests[2], "Replaces Request Id")).toBe(
      auditBlockField(requests[1], "Request Id"),
    );
    expect(auditBlockField(requests[2], "Recovery")).toBe("stale-receipt");
    expect(auditBlockField(requests[2], "Recovery Cause")).toBe(
      auditBlockField(requests[1], "Recovery Cause"),
    );

    const verdict = runReview(proj, [...base, "--iteration", "2", "--verdict", "NOT-READY"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    writeReviewedArtifact(proj, "requirements-analysis", "changed once more\n");
    const spent = runReview(proj, [...base, "--iteration", "3"]);
    expect(spent.status).not.toBe(0);
    expect(spent.stderr).toContain("one recovery review was already used");
  });

  test("a row replaces the pending request only when it names that request", () => {
    const binding = { requestId: "review:" + "a".repeat(32) } as unknown as Parameters<
      typeof reviewRequestReplaces
    >[1] extends infer P ? P extends { binding: infer B } ? B : never : never;
    const pending = { binding };
    const row = (named: string) => `**Event**: REVIEW_REQUESTED\n**Replaces Request Id**: ${named}\n`;
    expect(reviewRequestReplaces(row("review:" + "a".repeat(32)), pending)).toBe(true);
    expect(reviewRequestReplaces(row("review:" + "b".repeat(32)), pending)).toBe(false);
    expect(reviewRequestReplaces(row("none"), pending)).toBe(false);
    expect(reviewRequestReplaces(row("review:" + "a".repeat(32)), undefined)).toBe(false);
    expect(reviewRequestReplaces("**Event**: REVIEW_REQUESTED\n", pending)).toBe(false);
    const legacy = { binding: { requestId: null } as unknown as typeof binding };
    expect(reviewRequestReplaces(row("none"), legacy)).toBe(true);
  });

  test("a late review of the replaced request cannot complete the replacement", () => {
    const proj = seedProject("bugfix");
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const first = runReview(proj, request);
    expect(first.status, first.stderr).toBe(0);
    const firstSlot = (JSON.parse(first.stdout) as { reviewFile: string }).reviewFile;
    writeFileSync(artifact, "requirements rewritten after the request\n", "utf-8");
    const again = runReview(proj, request);
    expect(again.status, again.stderr).toBe(0);
    const secondSlot = (JSON.parse(again.stdout) as { reviewFile: string }).reviewFile;
    expect(secondSlot).not.toBe(firstSlot);

    // The first reviewer, cut off earlier, writes its review of the old bytes late.
    const late = join(proj, firstSlot);
    mkdirSync(dirname(late), { recursive: true });
    writeFileSync(late, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    const stale = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("no review was written for iteration 1");
    expect(stale.stderr).toContain(secondSlot);
    // Named explicitly, the replaced request's file is still not this request's.
    const named = runReview(
      proj,
      [...request, "--verdict", "READY", "--review-file", firstSlot],
      { AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(named.status).not.toBe(0);
    expect(named.stderr).toContain("is not the review file for iteration 1");
    expect(named.stderr).toContain(secondSlot);
    // Nor does a copy of it elsewhere in the record, or (where file names keep
    // their case) a case variant of the replacement's own file name.
    const copied = join(seededRecordDir(proj), "copied-review.md");
    writeFileSync(copied, readFileSync(late));
    const variant = secondSlot.replace(/[0-9a-f]{32}/, (hex) => hex.toUpperCase());
    const caseSensitive = !existsSync(join(proj, firstSlot.toUpperCase()));
    if (caseSensitive) writeFileSync(join(proj, variant), readFileSync(late));
    for (const candidate of caseSensitive ? [toPosix(relative(proj, copied)), variant] : [toPosix(relative(proj, copied))]) {
      const other = runReview(
        proj,
        [...request, "--verdict", "READY", "--review-file", candidate],
        { AIDLC_TEST_NO_REVIEW_FILE: "1" },
      );
      expect(other.status, candidate).not.toBe(0);
      expect(other.stderr, candidate).toContain("is not the review file for iteration 1");
    }
    if (caseSensitive) unlinkSync(join(proj, variant));
    // The pass's shared file, where a release before per-request files had its
    // reviewer write, is never read for a replacement.
    const shared = join(proj, dirname(secondSlot), "1.review.md");
    writeFileSync(shared, readFileSync(late));
    const viaShared = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(viaShared.status).not.toBe(0);
    expect(viaShared.stderr).toContain("no review was written for iteration 1");
    unlinkSync(shared);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);

    const recorded = runReview(proj, [...request, "--verdict", "READY"]);
    expect(recorded.status, recorded.stderr).toBe(0);
  });

  test("a review requested before an update finds its review in the pass's shared file", () => {
    const proj = seedProject("bugfix");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status, requested.stderr).toBe(0);
    const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
    expect(auditBlockField(auditBlocks(proj, "REVIEW_REQUESTED")[0], "Review File")).toBe(
      toPosix(relative(seededRecordDir(proj), join(proj, reviewFile))),
    );
    asRecordedBeforeOwnReviewFiles(proj);
    const shared = join(proj, dirname(reviewFile), "1.review.md");
    mkdirSync(dirname(shared), { recursive: true });
    // Such a request is reviewed in the shared file only: a review in the
    // per-request file it never named, or any other file, is not its review.
    writeFileSync(join(proj, reviewFile), reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    const decoy = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(decoy.status).not.toBe(0);
    expect(decoy.stderr).toContain("no review was written for iteration 1");
    expect(decoy.stderr).toContain(toPosix(relative(proj, shared)));
    for (const named of [reviewFile, toPosix(relative(proj, join(seededRecordDir(proj), "inside-review.md")))]) {
      writeFileSync(join(proj, named), reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
      const other = runReview(proj, [...request, "--verdict", "READY", "--review-file", named], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
      expect(other.status, named).not.toBe(0);
      expect(other.stderr, named).toContain("is not the review file for iteration 1");
    }
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    // The reviewer, dispatched by the earlier release, wrote the shared file.
    writeFileSync(shared, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    const recorded = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
    expect(existsSync(shared)).toBe(false);
  });

  test("a retried review requested before an update finds its review in the pass's shared file", () => {
    const proj = seedProject("bugfix");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    const retried = runReview(proj, [...request, "--retry-pending"]);
    expect(retried.status, retried.stderr).toBe(0);
    const { reviewFile } = JSON.parse(retried.stdout) as { reviewFile: string };
    asRecordedBeforeOwnReviewFiles(proj);
    const shared = join(proj, dirname(reviewFile), "1.review.md");
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    const recorded = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(recorded.status, recorded.stderr).toBe(0);
  });

  test("a shared file left in the pass never completes a request that names its own review file", () => {
    const proj = seedProject("bugfix");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    for (const extra of [[], ["--retry-pending"]]) {
      const requested = runReview(proj, [...request, ...extra]);
      expect(requested.status, requested.stderr).toBe(0);
      const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
      const shared = join(proj, dirname(reviewFile), "1.review.md");
      mkdirSync(dirname(shared), { recursive: true });
      writeFileSync(shared, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
      const refused = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
      expect(refused.status, extra.join(" ")).not.toBe(0);
      expect(refused.stderr, extra.join(" ")).toContain("no review was written for iteration 1");
      expect(refused.stderr).toContain(reviewFile);
    }
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
  });

  test("a verdict after the outputs changed asks for the same pass again, never a restore", () => {
    const proj = seedProject("bugfix");
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    writeFileSync(artifact, "requirements rewritten after the request\n", "utf-8");
    const verdict = runReview(proj, [...request, "--verdict", "READY"]);
    expect(verdict.status).not.toBe(0);
    expect(verdict.stderr).toContain("Request it again so the reviewer reviews what is there now");
    expect(verdict.stderr).not.toContain("Restore the bytes");
    const command = /`([^`]*review[^`]*--iteration 1[^`]*)`/.exec(verdict.stderr)?.[1];
    expect(command, verdict.stderr).toBeDefined();
    expect(command).toContain("--stage requirements-analysis");
    const again = runReview(proj, request);
    expect(again.status, again.stderr).toBe(0);
    expect(auditBlockField(auditBlocks(proj, "REVIEW_REQUESTED")[1], "Iteration")).toBe("1");
    expect(readFileSync(artifact, "utf-8")).toBe("requirements rewritten after the request\n");
    const recorded = runReview(proj, [...request, "--verdict", "READY"]);
    expect(recorded.status, recorded.stderr).toBe(0);
  });

  test("a review interrupted twice is requested again at the same pass each time", () => {
    const proj = seedProject("bugfix");
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis not in the stage graph");
    const attempt = () =>
      guardAttemptState(proj, readFileSync(seededStateFile(proj), "utf-8"), stage).attempt;
    expect(runReview(proj, request).status).toBe(0);
    writeFileSync(artifact, "first rewrite\n", "utf-8");
    expect(runReview(proj, request).status).toBe(0);
    // The replacement is cut off too, and the outputs change again.
    writeFileSync(artifact, "second rewrite\n", "utf-8");
    expect(attempt().nextReview?.iteration).toBe(1);
    const retry = runReview(proj, [...request, "--retry-pending"]);
    expect(retry.status).not.toBe(0);
    expect(retry.stderr).toContain("request it again instead");

    const third = runReview(proj, request);
    expect(third.status, third.stderr).toBe(0);
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(3);
    expect(auditBlockField(requests[2], "Replaces Request Id")).toBe(
      auditBlockField(requests[1], "Request Id"),
    );
    expect(auditBlockField(requests[2], "Iteration")).toBe("1");
    const verdict = runReview(proj, [...request, "--verdict", "READY"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    const over = runReview(proj, [...request.slice(0, -1), "2"]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain("allows 1 review pass");
  });

  test("an incomplete review retries once, and the retry reopens the review slot", () => {
    const proj = seedProject("feature");
    const original = "reviewed requirements\n";
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      original,
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    const requested = runReview(proj, request);
    expect(requested.status).toBe(0);
    const { requestId, reviewFile } = JSON.parse(requested.stdout) as {
      requestId: string;
      reviewFile: string;
    };
    const originalFingerprint = auditBlockField(
      auditBlocks(proj, "REVIEW_REQUESTED")[0],
      "Artifact Fingerprint",
    );
    // The reviewer was cut off after starting its review file.
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    writeFileSync(draft, "## Review\n\nfinding without verdict\n", "utf-8");
    const partial = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(partial.status).not.toBe(0);
    expect(partial.stderr).toContain("exactly one canonical verdict line");

    const retry = runReview(proj, [...request, "--retry-pending"]);
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('"retry":"pending-request"');
    expect(retry.stdout).toContain(`"requestId":"${requestId}"`);
    expect(existsSync(draft)).toBe(false);
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(2);
    expect(auditBlockField(requests[1], "Artifact Fingerprint")).toBe(
      originalFingerprint,
    );
    expect(auditBlockField(requests[1], "Request Id")).toBe(requestId);
    const secondRetry = runReview(proj, [...request, "--retry-pending"]);
    expect(secondRetry.status).not.toBe(0);
    expect(secondRetry.stderr).toContain(
      "already used its one pending-request retry",
    );
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(2);

    expect(runReview(proj, [...request, "--verdict", "READY"]).status).toBe(0);
    expect(readFileSync(artifact, "utf-8")).toBe(original);
  });

  test("a symlinked .aidlc-engine/reviews container refuses the request and the completion, touching nothing outside", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const outside = join(createTestProject(), "elsewhere");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.md"), "keep\n", "utf-8");
    mkdirSync(dirname(join(seededRecordDir(proj), ".aidlc-engine/reviews")), { recursive: true });
    symlinkSync(outside, join(seededRecordDir(proj), ".aidlc-engine/reviews"));
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status).not.toBe(0);
    expect(requested.stderr).toContain("is a symlink");
    expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(0);
    expect(readdirSync(outside)).toEqual(["keep.md"]);
    // With the link removed the request opens; re-linked, the completion cannot
    // write its record through it either.
    unlinkSync(join(seededRecordDir(proj), ".aidlc-engine/reviews"));
    const opened = runReview(proj, request);
    expect(opened.status, opened.stderr).toBe(0);
    const { reviewFile } = JSON.parse(opened.stdout) as { reviewFile: string };
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    writeFileSync(draft, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    renameSync(join(seededRecordDir(proj), ".aidlc-engine/reviews"), join(proj, "detached-reviews"));
    mkdirSync(dirname(join(seededRecordDir(proj), ".aidlc-engine/reviews")), { recursive: true });
    symlinkSync(outside, join(seededRecordDir(proj), ".aidlc-engine/reviews"));
    const completed = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(completed.status).not.toBe(0);
    expect(completed.stderr).toContain("is a symlink");
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    expect(readdirSync(outside)).toEqual(["keep.md"]);
    unlinkSync(join(seededRecordDir(proj), ".aidlc-engine/reviews"));
    renameSync(join(proj, "detached-reviews"), join(seededRecordDir(proj), ".aidlc-engine/reviews"));
    const recorded = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  });

  test("a review file that is not a plain file is refused, never read through", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status).toBe(0);
    const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    // A genuine review elsewhere on disk, reached only through a symlink.
    const elsewhere = join(proj, "elsewhere-review.md");
    writeFileSync(elsewhere, reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(), "utf-8");
    symlinkSync(elsewhere, draft);
    const viaSlotLink = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(viaSlotLink.status).not.toBe(0);
    expect(viaSlotLink.stderr).toContain("is not a plain readable file");
    unlinkSync(draft);
    const viaFlagLink = runReview(
      proj,
      [...request, "--verdict", "READY", "--review-file", "elsewhere-link.md"],
      { AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(viaFlagLink.status).not.toBe(0);
    // An explicit review file outside the active intent record is not the
    // reviewer's output: neither another project, nor the project root, nor a
    // path that climbs out of the record.
    const outside = join(createTestProject(), "outside-review.md");
    writeFileSync(outside, readFileSync(elsewhere), "utf-8");
    for (const [name, candidate] of [
      ["another project", outside],
      ["project root", "elsewhere-review.md"],
      ["climbing out", toPosix(join(relative(proj, seededRecordDir(proj)), "..", "..", "escape.md"))],
    ] as const) {
      const refused = runReview(
        proj,
        [...request, "--verdict", "READY", "--review-file", candidate],
        { AIDLC_TEST_NO_REVIEW_FILE: "1" },
      );
      expect(refused.status, name).not.toBe(0);
      expect(refused.stderr, name).toContain("outside the active intent record");
    }
    // Inside the record, a file that is not this request's own review file is
    // refused too: a request with an id is reviewed in its own file only.
    const inside = join(seededRecordDir(proj), "inside-review.md");
    writeFileSync(inside, readFileSync(elsewhere), "utf-8");
    const notOwn = runReview(
      proj,
      [...request, "--verdict", "READY", "--review-file", toPosix(relative(proj, inside))],
      { AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(notOwn.status).not.toBe(0);
    expect(notOwn.stderr).toContain("is not the review file for iteration 1");
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    const attemptDir = dirname(draft);
    const detached = `${attemptDir}.real`;
    renameSync(attemptDir, detached);
    symlinkSync(detached, attemptDir, "dir");
    writeFileSync(join(detached, `${reviewFile.split("/").at(-1)}`), readFileSync(elsewhere), "utf-8");
    const viaDirLink = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(viaDirLink.status).not.toBe(0);
    expect(viaDirLink.stderr).toContain("symlink");
    unlinkSync(attemptDir);
    renameSync(detached, attemptDir);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    writeFileSync(draft, readFileSync(elsewhere), "utf-8");
    const completed = runReview(
      proj,
      [
        ...request,
        "--verdict",
        "READY",
        "--review-file",
        reviewFile,
      ],
      { AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(completed.status, completed.stderr).toBe(0);
    expect(readFileSync(artifact, "utf-8")).toBe("reviewed requirements\n");
  });

  test("a retried incomplete review records the NOT-READY fallback with an empty record", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    // Before the retry the fallback is not open: a missing review is incomplete.
    const early = runReview(proj, [...request, "--verdict", "NOT-READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(early.status).not.toBe(0);
    expect(early.stderr).toContain("no review was written");
    expect(runReview(proj, [...request, "--retry-pending"]).status).toBe(0);
    // A READY verdict is never a fallback.
    const ready = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(ready.status).not.toBe(0);
    const fallback = runReview(proj, [...request, "--verdict", "NOT-READY"], {
      AIDLC_TEST_NO_REVIEW_FILE: "1",
    });
    expect(fallback.status, fallback.stderr).toBe(0);
    const completed = auditBlocks(proj, "REVIEW_COMPLETED")[0];
    expect(auditBlockField(completed, "Verdict")).toBe("NOT-READY");
    const recordPath = auditBlockField(completed, "Review Record");
    expect(recordPath).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    const record = JSON.parse(
      readFileSync(join(seededRecordDir(proj), recordPath as string), "utf-8"),
    ) as ReviewRecord;
    expect(record.body).toBe("");
    expect(record.findings).toEqual([]);
  });

  test("a verdict line repeated word for word records: a reviewer told to end with the verdict line writes it twice", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(proj, "requirements-analysis", "reviewed requirements\n");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const requested = runReview(proj, request);
    expect(requested.status, requested.stderr).toBe(0);
    const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    writeFileSync(
      draft,
      `${reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart()}\n**Verdict:** READY\n`,
      "utf-8",
    );
    const recorded = runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  });

  test("only one owned canonical Review section may occupy the appended suffix", () => {
    const cases = [
      {
        name: "semantic bytes before heading",
        suffix:
          "\nUnreviewed acceptance criteria.\n" +
          reviewAppendix("aidlc-product-lead-agent", 1, "READY"),
        error: "must begin with only blank lines",
      },
      {
        name: "duplicate review section",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          reviewAppendix("aidlc-product-lead-agent", 1, "READY"),
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "later H1 section",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\n# Unreviewed Top Level\n\nSemantic content.\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "indented later H1 section",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\n   # Unreviewed Top Level\n\nSemantic content.\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "later setext H1",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\nUnreviewed Top Level\n====================\n\nSemantic content.\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "later setext H2",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\nUnreviewed Top Level\n--------------------\n\nSemantic content.\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "indented later setext H2",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\nUnreviewed Top Level\n   --------------------\n\nSemantic content.\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "rendered HTML H1",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\n<h1>Unreviewed Top Level</h1>\n\nSemantic content.\n",
        error: "no rendered HTML H1 or H2 heading",
      },
      {
        name: "nested rendered HTML H2",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          '\n<section><H2 class="replacement">Unreviewed</H2></section>\n',
        error: "no rendered HTML H1 or H2 heading",
      },
      {
        name: "multiline rendered HTML H1",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          '\n<h1\n class="replacement">Unreviewed</h1>\n',
        error: "no rendered HTML H1 or H2 heading",
      },
      {
        name: "inline code cannot open a fake HTML comment",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\nLiteral `<!--`\n# Unreviewed Top Level\n-->\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "list continuation code cannot open a fake HTML comment",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\n- Literal `<!--\n  continued`\n\n# Unreviewed Top Level\n-->\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "blockquote continuation code cannot open a fake HTML comment",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\n> Literal `<!--\n> continued`\n\n# Unreviewed Top Level\n-->\n",
        error: "no later rendered H1 or H2 heading",
      },
      {
        name: "multiline code cannot cross into a list HTML heading",
        suffix:
          reviewAppendix("aidlc-product-lead-agent", 1, "READY") +
          "\nLiteral `not code across blocks\n- <h1>Unreviewed</h1>\n`\n",
        error: "no rendered HTML H1 or H2 heading",
      },
      {
        name: "renderer sentinel injection",
        suffix: [
          "",
          "## Review",
          "",
          "\u0001Verdict:\u0002 READY",
          "\u0001Reviewer:\u0002 aidlc-product-lead-agent",
          "\u0001Iteration:\u0002 1",
          "",
        ].join("\n"),
        error: "exactly one canonical verdict line",
      },
      {
        name: "malformed verdict",
        suffix: reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
        ).replace("**Verdict:** READY", "**Verdict:** READY enough"),
        error: "exactly one canonical verdict line",
      },
      {
        name: "conflicting duplicate verdict",
        suffix: reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
        ).replace(
          "**Verdict:** READY",
          "**Verdict:** READY\n**Verdict:** NOT-READY",
        ),
        error: "exactly one canonical verdict line",
      },
      {
        name: "forged reviewer",
        suffix: reviewAppendix("aidlc-architecture-reviewer-agent", 1, "READY"),
        error: "Reviewer line matching the requested reviewer",
      },
      {
        name: "wrong iteration",
        suffix: reviewAppendix("aidlc-product-lead-agent", 2, "READY"),
        error: "Iteration line matching the request",
      },
      {
        name: "conflicting duplicate reviewer",
        suffix: reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
        ).replace(
          "**Reviewer:** aidlc-product-lead-agent",
          "**Reviewer:** aidlc-product-lead-agent\n**Reviewer:** aidlc-architecture-reviewer-agent",
        ),
        error: "exactly one Reviewer line",
      },
      {
        name: "conflicting indented duplicate reviewer",
        suffix: reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
        ).replace(
          "**Reviewer:** aidlc-product-lead-agent",
          "**Reviewer:** aidlc-product-lead-agent\n   **Reviewer:** aidlc-architecture-reviewer-agent",
        ),
        error: "exactly one Reviewer line",
      },
      {
        name: "conflicting duplicate iteration",
        suffix: reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
        ).replace(
          "**Iteration:** 1",
          "**Iteration:** 1\n**Iteration:** 2",
        ),
        error: "exactly one Iteration line",
      },
    ] as const;

    // Every case is run twice: as the review file (the record path, where the
    // whole file is the section and prose before the heading makes the heading
    // a later H2) and as the deprecated appended section (where the section
    // must open with the heading). In a review file a plain `#` or `##` line
    // is recorded as `###` and the check decides on those bytes, so a review
    // that is whole apart from those lines records with none left. A section
    // repeated whole is not one of those: made `###`, it is a second Review
    // section, refused by name (the record would read the first one's findings
    // only).
    const demotedInAReviewFile = new Set<string>([
      "semantic bytes before heading",
      "later H1 section",
      "indented later H1 section",
      "inline code cannot open a fake HTML comment",
      "list continuation code cannot open a fake HTML comment",
      "blockquote continuation code cannot open a fake HTML comment",
    ]);
    // A review file is its request's own slot, so a reviewer that writes
    // another round than the request's (the count starts again after a
    // rejection or a jump) still records, with the request's round. The
    // appended section has no slot: its Iteration line is what ties it to the
    // request, and it is still refused.
    const ownRoundInAReviewFile = "wrong iteration";
    for (const scenario of cases) {
      for (const path of ["record", "embedded"] as const) {
        const proj = seedProject("feature");
        const artifact = writeReviewedArtifact(
          proj,
          "requirements-analysis",
          "reviewed requirements\n",
        );
        const request = [
          "--stage", "requirements-analysis",
          "--reviewer", "aidlc-product-lead-agent",
          "--iteration", "1",
        ];
        const requested = runReview(proj, request);
        expect(requested.status, `${scenario.name} (${path})`).toBe(0);
        let expectedError: string = scenario.error;
        if (path === "record") {
          const { reviewFile } = JSON.parse(requested.stdout) as { reviewFile: string };
          const draft = join(proj, reviewFile);
          mkdirSync(dirname(draft), { recursive: true });
          writeFileSync(draft, scenario.suffix, "utf-8");
          if (scenario.name === "semantic bytes before heading") {
            expectedError = "no later rendered H1 or H2 heading";
          }
          if (scenario.name === "duplicate review section") {
            expectedError = "the review has two Review sections; keep one and write it whole";
          }
          // A review file signed by another agent is that agent's review: the
          // refusal names the requested reviewer to dispatch, not a line to fix.
          if (scenario.name === "forged reviewer") {
            expectedError = "is signed by aidlc-architecture-reviewer-agent, and this review was requested from aidlc-product-lead-agent";
          }
        } else {
          appendFileSync(artifact, scenario.suffix, "utf-8");
          if (
            scenario.name === "semantic bytes before heading" ||
            scenario.name === "duplicate review section" ||
            scenario.error.includes("H1 or H2 heading")
          ) {
            // Prose or a first section before the terminal section, or a later
            // top-level heading that makes the section non-terminal, all mean
            // the requested bytes changed: the section is not an appendix.
            expectedError = "output documents changed";
          }
        }
        const completed = runReview(proj, [...request, "--verdict", "READY"], {
          AIDLC_TEST_NO_REVIEW_FILE: "1",
        });
        if (path === "record" && demotedInAReviewFile.has(scenario.name)) {
          expect(completed.status, `${scenario.name} (${path}): ${completed.stderr}`).toBe(0);
          expect(auditBlocks(proj, "REVIEW_COMPLETED"), `${scenario.name} (${path})`).toHaveLength(1);
          const { reviewRecord } = JSON.parse(completed.stdout) as { reviewRecord: string };
          const body = (JSON.parse(
            readFileSync(join(seededRecordDir(proj), reviewRecord), "utf-8"),
          ) as ReviewRecord).body;
          expect(
            body.split("\n").filter((line) =>
              /^ {0,3}#{1,2}(?=[ \t]|$)/.test(line) && !/^## Review[ \t]*$/.test(line)
            ),
            `${scenario.name} (${path})`,
          ).toEqual([]);
          continue;
        }
        if (path === "record" && scenario.name === ownRoundInAReviewFile) {
          expect(completed.status, `${scenario.name} (${path}): ${completed.stderr}`).toBe(0);
          const recorded = auditBlocks(proj, "REVIEW_COMPLETED");
          expect(recorded, `${scenario.name} (${path})`).toHaveLength(1);
          expect(auditBlockField(recorded[0], "Verdict"), `${scenario.name} (${path})`).toBe("READY");
          expect(auditBlockField(recorded[0], "Iteration"), `${scenario.name} (${path})`).toBe("1");
          const { reviewRecord } = JSON.parse(completed.stdout) as { reviewRecord: string };
          expect((JSON.parse(
            readFileSync(join(seededRecordDir(proj), reviewRecord), "utf-8"),
          ) as ReviewRecord).iteration, `${scenario.name} (${path})`).toBe(1);
          continue;
        }
        expect(completed.status, `${scenario.name} (${path})`).not.toBe(0);
        expect(completed.stderr, `${scenario.name} (${path})`).toContain(expectedError);
        expect(
          auditBlocks(proj, "REVIEW_COMPLETED"),
          `${scenario.name} (${path})`,
        ).toHaveLength(0);
      }
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS); // Native Windows runs every crafted suffix through spawned Bun CLIs.

  test("fenced and inline examples cannot conflict with review ownership", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    appendFileSync(
      artifact,
      reviewAppendix(
        "aidlc-product-lead-agent",
        1,
        "READY",
        [
          "The tool emitted these literal examples:",
          "",
          "```markdown",
          "# Example H1",
          "Example setext",
          "==============",
          "<h2>Example HTML heading</h2>",
          "**Verdict:** NOT-READY",
          "**Reviewer:** aidlc-architecture-reviewer-agent",
          "**Iteration:** 99",
          "```",
          "",
          "~~~text",
          "## Another example",
          "**Reviewer:** not-authority",
          "~~~",
          "",
          "Inline code such as `<h1>Example</h1>` is not rendered authority.",
          "",
          "<!--",
          "<h1>Commented example</h1>",
          "**Reviewer:** commented-not-authority",
          "-->",
        ].join("\n"),
      ),
      "utf-8",
    );
    const completed = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_EMBEDDED: "1",
    });
    expect(completed.status, completed.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  });

  test("multiline code spans cannot hide or erase canonical ownership fields", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    appendFileSync(
      artifact,
      [
        "",
        "## Review",
        "",
        "### Findings",
        "",
        "Literal `<!--",
        "continued -->` remains code.",
        "",
        "**Verdict:** READY",
        "**Reviewer:** aidlc-product-lead-agent",
        "**Iteration:** 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    const completed = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_EMBEDDED: "1",
    });
    expect(completed.status, completed.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);
  });

  test("an empty primary artifact still takes a review record, and a section appended to it as the deprecated form", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    const requested = auditBlocks(proj, "REVIEW_REQUESTED")[0];
    expect(auditBlockField(requested, "Request Id")).toMatch(/^review:[0-9a-f]{32}$/);
    expect(auditBlockField(requested, "Review Appendix Offset")).toBeNull();
    // Deprecated: the whole file becomes the appended section.
    appendFileSync(
      artifact,
      reviewAppendix("aidlc-product-lead-agent", 1, "READY").trimStart(),
      "utf-8",
    );
    const completed = runReview(proj, [...request, "--verdict", "READY"], {
      AIDLC_TEST_EMBEDDED: "1",
    });
    expect(completed.status, completed.stderr).toBe(0);
    expect(auditBlockField(auditBlocks(proj, "REVIEW_COMPLETED")[0], "Review Record")).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
  });

  test("readable review numbering does not overwrite an existing copy across a gap", () => {
    const proj = seedProject("feature");
    const reviews = join(
      seededRecordDir(proj),
      "inception",
      "requirements-analysis",
      "reviews",
    );
    mkdirSync(reviews, { recursive: true });
    writeFileSync(join(reviews, "review-01.md"), "first review\n", "utf-8");
    writeFileSync(join(reviews, "review-03.md"), "keep this review\n", "utf-8");
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    const completed = runReview(proj, [...request, "--verdict", "READY"]);
    expect(completed.status, completed.stderr).toBe(0);
    const output = JSON.parse(
      completed.stdout.trim().split("\n").at(-1) ?? "{}",
    ) as { reviewMarkdown?: string };
    expect(output.reviewMarkdown).toEndWith("/reviews/review-04.md");
    expect(readFileSync(join(reviews, "review-03.md"), "utf-8")).toBe(
      "keep this review\n",
    );
    expect(readFileSync(join(reviews, "review-04.md"), "utf-8")).toContain(
      "**Verdict:** READY",
    );
  });

  test("review_artifact, not produces order, names the plugin, kind-filtered, and no-DAG reviewed artifact", () => {
    const noDag = createTestProject();
    seedStateFile(noDag, "state-mid-inception.md");
    seedAuditFile(noDag);
    for (const unit of ["zeta", "alpha"]) {
      const dir = join(
        seededRecordDir(noDag),
        "construction",
        unit,
        "plugin-review-stage",
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "plugin-preface.md"), "plugin output\n", "utf-8");
      writeFileSync(join(dir, "primary.md"), `${unit} primary\n`, "utf-8");
    }
    const pluginStage = {
      slug: "plugin-review-stage",
      phase: "construction",
      for_each: "unit-of-work",
      review_artifact: "primary",
      produces: ["plugin-preface", "primary"],
    };
    const pluginSnapshot = reviewArtifactSnapshot(noDag, pluginStage);
    expect(pluginSnapshot?.reviewArtifact).toBe(
      "construction/alpha/plugin-review-stage/primary.md",
    );

    const kindProject = seedProject("feature");
    const kindDir = join(
      seededRecordDir(kindProject),
      "construction",
      "unit-alpha",
      "functional-design",
    );
    mkdirSync(kindDir, { recursive: true });
    writeFileSync(join(kindDir, "functional-spec.md"), "spec unit\n", "utf-8");
    const functional = resolveStage("functional-design");
    if (!functional) throw new Error("functional-design missing from graph");
    const kindSnapshot = reviewArtifactSnapshot(
      kindProject,
      functional,
      "unit-alpha",
    );
    expect(kindSnapshot?.reviewArtifact).toBe(
      "construction/unit-alpha/functional-design/functional-spec.md",
    );
  });

  test("a controlled atomic replacement invalidates the coherent artifact snapshot", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const requested = reviewArtifactSnapshot(proj, stage);
    if (!requested) throw new Error("request snapshot failed");
    appendFileSync(
      artifact,
      reviewAppendix("aidlc-product-lead-agent", 1, "READY"),
      "utf-8",
    );
    const replacement = `${artifact}.replacement`;
    writeFileSync(
      replacement,
      `replacement content\n${reviewAppendix(
        "aidlc-product-lead-agent",
        1,
        "READY",
      )}`,
      "utf-8",
    );
    let replaced = false;
    const raced = reviewArtifactSnapshot(proj, stage, undefined, {
      snapshotObserver: ({ logicalPath }) => {
        if (!replaced && logicalPath === requested.reviewArtifact) {
          if (process.platform === "win32") {
            // Windows may refuse replacing the already-open destination.
            // Mutate the already-open file instead; the stable descriptor/path
            // identity check must reject this race too.
            writeFileSync(artifact, readFileSync(replacement));
          } else {
            renameSync(replacement, artifact);
          }
          replaced = true;
        }
      },
    });
    expect(replaced).toBe(true);
    expect(raced).toBeNull();
    expect(readFileSync(artifact, "utf-8")).toContain("replacement content");
  });

  test("review snapshots reject symlinked and hardlinked artifact leaves", () => {
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");

    for (const alias of ["symlink", "hardlink"] as const) {
      for (const name of [
        "requirements.md",
        "requirements-analysis-questions.md",
      ]) {
        const proj = seedProject("feature");
        const artifact = join(
          seededRecordDir(proj),
          "inception",
          "requirements-analysis",
          name,
        );
        const external = join(proj, `external-${alias}-${name}`);
        const canary = `external ${alias} canary\n`;
        writeFileSync(external, canary, "utf-8");
        unlinkSync(artifact);
        if (alias === "symlink") {
          try {
            symlinkSync(external, artifact);
          } catch {
            continue; // Windows without symlink privilege.
          }
        } else {
          linkSync(external, artifact);
        }

        expect(reviewArtifactSnapshot(proj, stage)).toBeNull();
        expect(reviewArtifactFingerprint(proj, stage)).toBeNull();
        const request = spawnSync(
          process.execPath,
          [
            LOG_TOOL,
            "review",
            "--stage",
            "requirements-analysis",
            "--reviewer",
            "aidlc-product-lead-agent",
            "--iteration",
            "1",
            "--project-dir",
            proj,
          ],
          {
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
            encoding: "utf-8",
            env: {
              ...process.env,
              AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
            },
          },
        );
        expect(request.status).not.toBe(0);
        expect(readFileSync(external, "utf-8")).toBe(canary);
        expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(0);
      }
    }
  });

  test("malformed completion rows do not consume a pending modern request", () => {
    const proj = seedProject("feature");
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "reviewed requirements\n",
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    expect(runReview(proj, request).status).toBe(0);
    const requested = auditBlocks(proj, "REVIEW_REQUESTED")[0];
    appendAuditEntry(
      "REVIEW_COMPLETED",
      {
        Stage: "requirements-analysis",
        Reviewer: "aidlc-product-lead-agent",
        Iteration: "1",
        Verdict: "READY",
        "Request Fingerprint":
          auditBlockField(requested, "Artifact Fingerprint") ?? "",
        "Artifact Fingerprint":
          auditBlockField(requested, "Artifact Fingerprint") ?? "",
        // Request Id intentionally omitted: the row cannot pair with the request.
        "Review Record": ".aidlc-engine/reviews/requirements-analysis/stage/0123456789abcdef/1.json",
        // Review Record Digest intentionally omitted: a half-named record is no record.
      },
      proj,
    );
    const valid = runReview(proj, [...request, "--verdict", "READY"]);
    expect(valid.status, valid.stderr).toBe(0);
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(2);
    expect(readFileSync(artifact, "utf-8")).toBe("reviewed requirements\n");

    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(receipts.stageVerdict).toBe("READY");
  });

  test("legacy equal-fingerprint request/completion rows remain readable", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "legacy reviewed requirements\n",
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const fingerprint = reviewArtifactFingerprint(proj, stage);
    if (!fingerprint) throw new Error("legacy fingerprint failed");
    const identity = {
      Stage: "requirements-analysis",
      Reviewer: "aidlc-product-lead-agent",
      Iteration: "1",
      "Artifact Fingerprint": fingerprint,
      "Review Appendix Artifact":
        "inception/requirements-analysis/requirements.md",
      "Review Appendix Offset": "0",
    };
    appendAuditEntry("REVIEW_REQUESTED", identity, proj);
    appendAuditEntry(
      "REVIEW_COMPLETED",
      { ...identity, Verdict: "READY" },
      proj,
    );
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
      { reviewClass: "advisory" },
    );
    expect(receipts.stageVerdict).toBe("READY");
  });

  test("one pending retry upgrades a valid legacy request to a modern binding", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "legacy pending requirements\n",
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const fingerprint = reviewArtifactFingerprint(proj, stage);
    if (!fingerprint) throw new Error("legacy fingerprint failed");
    appendAuditEntry(
      "REVIEW_REQUESTED",
      {
        Stage: "requirements-analysis",
        Reviewer: "aidlc-product-lead-agent",
        Iteration: "1",
        "Artifact Fingerprint": fingerprint,
      },
      proj,
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const upgraded = runReview(proj, [...request, "--retry-pending"]);
    expect(upgraded.status, upgraded.stderr).toBe(0);
    expect(upgraded.stdout).toContain('"upgrade":"legacy-request"');
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(2);
    expect(auditBlockField(requests[1], "Upgrade")).toBe("legacy-request");
    // The modern binding is the request id; a fieldless legacy row never had
    // an appendix boundary to echo.
    expect(auditBlockField(requests[1], "Request Id")).toMatch(/^review:[0-9a-f]{32}$/);
    expect(auditBlockField(requests[1], "Review Appendix Artifact")).toBeNull();

    const secondRetry = runReview(proj, [...request, "--retry-pending"]);
    expect(secondRetry.status).not.toBe(0);
    expect(secondRetry.stderr).toContain(
      "already used its one pending-request retry",
    );
    expect(runReview(proj, [...request, "--verdict", "READY"]).status).toBe(0);
  });

  test("a historical field-light retry gets one bounded modernizing dispatch", () => {
    const proj = seedProject("feature");
    writeReviewedArtifact(
      proj,
      "requirements-analysis",
      "legacy retried requirements\n",
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const fingerprint = reviewArtifactFingerprint(proj, stage);
    if (!fingerprint) throw new Error("legacy fingerprint failed");
    const legacy = {
      Stage: "requirements-analysis",
      Reviewer: "aidlc-product-lead-agent",
      Iteration: "1",
      "Artifact Fingerprint": fingerprint,
    };
    appendAuditEntry("REVIEW_REQUESTED", legacy, proj);
    appendAuditEntry(
      "REVIEW_REQUESTED",
      { ...legacy, Retry: "pending-request" },
      proj,
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];
    const upgraded = runReview(proj, [...request, "--retry-pending"]);
    expect(upgraded.status, upgraded.stderr).toBe(0);
    expect(upgraded.stdout).toContain('"upgrade":"legacy-request"');
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(3);
    expect(auditBlockField(requests[2], "Upgrade")).toBe("legacy-request");
    expect(auditBlockField(requests[2], "Request Id")).toMatch(/^review:[0-9a-f]{32}$/);
    expect(auditBlockField(requests[2], "Review Appendix Offset")).toBeNull();

    const secondRetry = runReview(proj, [...request, "--retry-pending"]);
    expect(secondRetry.status).not.toBe(0);
    expect(secondRetry.stderr).toContain(
      "already used its one pending-request retry",
    );
    expect(runReview(proj, [...request, "--verdict", "READY"]).status).toBe(0);
  });

  test("a pending legacy request that saw an old appendix completes only from a review file, after one modernizing retry", () => {
    const proj = seedProject("feature");
    const body = "legacy challenge requirements\n";
    const oldAppendix = reviewAppendix(
      "aidlc-product-lead-agent",
      1,
      "READY",
    );
    writeReviewedArtifact(
      proj,
      "requirements-analysis",
      `${body}${oldAppendix}`,
    );
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const snapshot = reviewArtifactSnapshot(proj, stage);
    if (!snapshot) throw new Error("review snapshot failed");
    // A request the appendix protocol wrote: it fingerprinted the bytes before
    // the section it allowed and pinned that a section already existed.
    appendAuditEntry(
      "REVIEW_REQUESTED",
      {
        Stage: "requirements-analysis",
        Reviewer: "aidlc-product-lead-agent",
        Iteration: "1",
        "Artifact Fingerprint": snapshot.bodyFingerprints[0],
        "Review Appendix Artifact": snapshot.reviewArtifact,
        "Review Appendix Offset": String(Buffer.byteLength(body)),
        "Review Appendix Prior Digest": `sha256:${"c".repeat(64)}`,
        "Review Appendix Prior Length": String(
          Buffer.byteLength(oldAppendix.replace(/^\s+/, "")),
        ),
      },
      proj,
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    // The old section is not fresh evidence and there is no review file yet.
    const legacyCompletion = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(legacyCompletion.status).not.toBe(0);
    expect(legacyCompletion.stderr).toContain("no review was written");

    // One retry modernizes the request: it gains a request id, keeps its
    // fingerprint, echoes its appendix binding, and is marked as upgraded.
    const upgraded = runReview(proj, [...request, "--retry-pending"]);
    expect(upgraded.status, upgraded.stderr).toBe(0);
    expect(upgraded.stdout).toContain('"upgrade":"legacy-request"');
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(2);
    const requestId = auditBlockField(requests[1], "Request Id");
    expect(requestId).toMatch(/^review:[0-9a-f]{32}$/);
    expect(upgraded.stdout).toContain(`"requestId":"${requestId}"`);
    expect(auditBlockField(requests[1], "Artifact Fingerprint")).toBe(
      snapshot.bodyFingerprints[0],
    );
    expect(auditBlockField(requests[1], "Review Appendix Artifact")).toBe(
      snapshot.reviewArtifact,
    );
    expect(auditBlockField(requests[1], "Review Challenge")).toBeNull();

    // The review file completes it; the completion names its record and still
    // pairs with the legacy request through the echoed fields.
    const completed = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1" },
    );
    expect(completed.status, completed.stderr).toBe(0);
    const completion = auditBlocks(proj, "REVIEW_COMPLETED")[0];
    expect(auditBlockField(completion, "Request Id")).toBe(requestId);
    expect(auditBlockField(completion, "Review Record")).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    expect(auditBlockField(completion, "Review Appendix Artifact")).toBe(
      snapshot.reviewArtifact,
    );
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
    );
    expect(receipts.stageVerdict).toBe("READY");
  });

  test("malformed pending requests are safely invalidated and do not consume their ordinal", () => {
    for (const malformed of ["partial appendix", "invalid source"] as const) {
      const proj = seedProject("feature");
      writeReviewedArtifact(
        proj,
        "requirements-analysis",
        `${malformed} requirements\n`,
      );
      const stage = resolveStage("requirements-analysis");
      if (!stage) throw new Error("requirements-analysis missing from graph");
      const fingerprint = reviewArtifactFingerprint(proj, stage);
      if (!fingerprint) throw new Error("request fingerprint failed");
      appendAuditEntry(
        "REVIEW_REQUESTED",
        {
          Stage: "requirements-analysis",
          Reviewer: "aidlc-product-lead-agent",
          Iteration: "1",
          "Artifact Fingerprint": fingerprint,
          ...(malformed === "partial appendix"
            ? {
                "Review Appendix Artifact":
                  "inception/requirements-analysis/requirements.md",
                // Offset intentionally absent, so the row has no valid binding.
              }
            : { "Source Fingerprint": "sha256:not-valid" }),
        },
        proj,
      );
      const request = [
        "--stage", "requirements-analysis",
        "--reviewer", "aidlc-product-lead-agent",
        "--iteration", "1",
      ];
      const fresh = runReview(proj, request);
      expect(fresh.status, `${malformed}: ${fresh.stderr}`).toBe(0);
      expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(2);
      expect(runReview(proj, [...request, "--verdict", "READY"]).status).toBe(0);
    }
  });

  test("--unit requires an authoritative DAG or a matching active or merged Bolt", () => {
    const noDag = createTestProject();
    seedStateFile(noDag, "state-mid-inception.md");
    seedAuditFile(noDag);
    const base = [
      "--stage", "code-generation",
      "--reviewer", "aidlc-architecture-reviewer-agent",
      "--iteration", "1",
    ];

    const absent = runReview(noDag, [...base, "--unit", "ghost"]);
    expect(absent.status).not.toBe(0);
    expect(absent.stderr).toContain("no authoritative unit DAG exists");
    expect(readAllAuditShards(noDag)).not.toContain("**Event**: REVIEW_REQUESTED");

    const boltBacked = createTestProject();
    seedStateFile(boltBacked, "state-mid-inception.md");
    seedAuditFile(boltBacked);
    appendAuditEntry("STAGE_STARTED", {
      Stage: "code-generation",
    }, boltBacked);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "2fa",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": boltSlugForUnit("2fa"),
    }, boltBacked);
    writeSourceManifest(boltBacked, "2fa");
    const boltReview = runReview(boltBacked, [...base, "--unit", "2fa"]);
    expect(boltReview.status, boltReview.stderr).toBe(0);

    const mismatchedBolt = createTestProject();
    seedStateFile(mismatchedBolt, "state-mid-inception.md");
    seedAuditFile(mismatchedBolt);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, mismatchedBolt);
    const mismatched = runReview(mismatchedBolt, [...base, "--unit", "ghost"]);
    expect(mismatched.status).not.toBe(0);
    expect(mismatched.stderr).toContain(
      "no matching active or merged Bolt attempt",
    );

    const closedBolt = createTestProject();
    seedStateFile(closedBolt, "state-mid-inception.md");
    seedAuditFile(closedBolt);
    appendAuditEntry("BOLT_STARTED", {
      "Bolt names": "unit-alpha",
      "Batch number": "1",
      "Walking skeleton": "false",
      "Bolt slug": "unit-alpha",
    }, closedBolt);
    appendAuditEntry("BOLT_FAILED", {
      "Bolt slug": "unit-alpha",
      Reason: "review-failed",
    }, closedBolt);
    const closed = runReview(closedBolt, [...base, "--unit", "unit-alpha"]);
    expect(closed.status).not.toBe(0);
    expect(closed.stderr).toContain(
      "no matching active or merged Bolt attempt",
    );

    const proj = seedProject("feature");
    const unknown = runReview(proj, [...base, "--unit", "ghost"]);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain("not present in the authoritative unit DAG");
    writeSourceManifest(proj, "unit-alpha");
    expect(runReview(proj, [...base, "--unit", "unit-alpha"]).status).toBe(0);
  });

  test("unknown stages and wrong reviewers are refused", () => {
    const proj = seedProject("feature");
    const unknown = runReview(proj, [
      "--stage", "not-a-real-stage",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ]);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain("has no declared reviewer");

    const wrongReviewer = runReview(proj, [
      "--stage", "requirements-analysis",
      "--reviewer", "not-the-declared-reviewer",
      "--iteration", "1",
    ]);
    expect(wrongReviewer.status).not.toBe(0);
    expect(wrongReviewer.stderr).toContain("does not match the declared reviewer");
  });

  test("the public audit CLI cannot forge review receipts", () => {
    const proj = seedProject("feature");
    const attempts = [
      ["append", "REVIEW_REQUESTED", "--field", "Stage=requirements-analysis"],
      [
        "append-batch",
        JSON.stringify([{
          eventType: "REVIEW_COMPLETED",
          fields: {
            Stage: "requirements-analysis",
            Reviewer: "aidlc-product-lead-agent",
            Iteration: "1",
            Verdict: "READY",
          },
        }]),
      ],
      [
        "append-raw",
        "Forged review",
        "**Event**: REVIEW_COMPLETED\\n**Stage**: requirements-analysis",
      ],
      [
        "append",
        "STAGE_STARTED",
        "--field",
        "Event=REVIEW_COMPLETED",
      ],
    ];

    for (const args of attempts) {
      const refused = runAudit(proj, args);
      expect(refused.status, args[0]).not.toBe(0);
    }
    const audit = readAllAuditShards(proj);
    expect(audit).not.toContain("**Event**: REVIEW_REQUESTED");
    expect(audit).not.toContain("**Event**: REVIEW_COMPLETED");
    expect(audit).not.toContain("## Forged review");
  });

  test("a pre-request appendix cannot be replayed as fresh reviewer authority", () => {
    const proj = seedProject("feature");
    const body = "reviewed requirements\n";
    const staleAppendix = reviewAppendix(
      "aidlc-product-lead-agent",
      1,
      "READY",
    );
    const artifact = writeReviewedArtifact(
      proj,
      "requirements-analysis",
      `${body}${staleAppendix}`,
    );
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    // The request fingerprints the whole artifact, stale section included, and
    // needs no challenge or prior-appendix pin to say so.
    const requestResult = runReview(proj, request, {
      AIDLC_TEST_KEEP_REVIEW: "1",
    });
    expect(requestResult.status, requestResult.stderr).toBe(0);
    const requested = auditBlocks(proj, "REVIEW_REQUESTED")[0];
    expect(auditBlockField(requested, "Request Id")).toMatch(/^review:[0-9a-f]{32}$/);
    expect(auditBlockField(requested, "Review Challenge")).toBeNull();
    expect(auditBlockField(requested, "Review Appendix Prior Digest")).toBeNull();
    const stage = resolveStage("requirements-analysis");
    if (!stage) throw new Error("requirements-analysis missing from graph");
    const requestedSnapshot = reviewArtifactSnapshot(proj, stage);
    if (!requestedSnapshot) throw new Error("review snapshot failed");
    expect(auditBlockField(requested, "Artifact Fingerprint")).toBe(
      requestedSnapshot.fingerprint,
    );

    // No artifact byte changed after the request: the pre-existing canonical
    // section is not fresh evidence, and no review was written.
    const replay = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(replay.status).not.toBe(0);
    expect(replay.stderr).toContain("no review was written");
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(0);
    expect(readFileSync(artifact, "utf-8")).toBe(`${body}${staleAppendix}`);

    // Shifting, extending, or mutating the stale section changes the reviewed
    // bytes: the body before the section is not the requested artifact.
    for (const [name, content] of [
      ["shifted", `${body}\n${staleAppendix}`],
      ["extended", `${body}${staleAppendix}\nUnrelated post-request note.\n`],
      ["mutated", `${body}${staleAppendix.replace("No blocking findings.", "No blocking findings!")}`],
      [
        "replaced",
        `${body}${reviewAppendix(
          "aidlc-product-lead-agent",
          1,
          "READY",
          "Fresh reviewer pass over the requested bytes.",
        )}`,
      ],
    ] as const) {
      writeFileSync(artifact, content, "utf-8");
      const refused = runReview(
        proj,
        [...request, "--verdict", "READY"],
        { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
      );
      expect(refused.status, name).not.toBe(0);
      expect(refused.stderr, name).toContain("output documents changed");
      expect(auditBlocks(proj, "REVIEW_COMPLETED"), name).toHaveLength(0);
    }

    // The review goes to its record; the artifact keeps the exact requested
    // bytes, stale section and all, as inert content.
    writeFileSync(artifact, `${body}${staleAppendix}`, "utf-8");
    const fresh = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1" },
    );
    expect(fresh.status, fresh.stderr).toBe(0);
    const completed = auditBlocks(proj, "REVIEW_COMPLETED")[0];
    expect(auditBlockField(completed, "Request Fingerprint")).toBe(
      requestedSnapshot.fingerprint,
    );
    expect(auditBlockField(completed, "Artifact Fingerprint")).toBe(
      requestedSnapshot.fingerprint,
    );
    expect(auditBlockField(completed, "Review Record")).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    expect(auditBlockField(completed, "Review Record Digest")).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
    expect(readFileSync(artifact, "utf-8")).toBe(`${body}${staleAppendix}`);
    const receipts = freshReviewReceipts(
      proj,
      readFileSync(seededStateFile(proj), "utf-8"),
      stage,
    );
    expect(receipts.stageVerdict).toBe("READY");
  });

  test("an attempt reset cannot reuse the previous attempt's review for the same reviewer, iteration, and verdict", () => {
    const proj = seedProject("feature");
    const body = "reviewed requirements\n";
    const artifact = writeReviewedArtifact(proj, "requirements-analysis", body);
    const request = [
      "--stage", "requirements-analysis",
      "--reviewer", "aidlc-product-lead-agent",
      "--iteration", "1",
    ];

    // Attempt 1, the deprecated embedded input form: request -> reviewer appends ->
    // READY receipt and a universal review record, while the artifact retains the section.
    expect(runReview(proj, request).status).toBe(0);
    expect(
      runReview(proj, [...request, "--verdict", "READY"], { AIDLC_TEST_EMBEDDED: "1" }).status,
    ).toBe(0);
    const attemptOneAppendix = readFileSync(artifact, "utf-8").slice(
      body.length,
    );
    expect(attemptOneAppendix).toContain("## Review");
    const attemptOneRecord = auditBlockField(
      auditBlocks(proj, "REVIEW_COMPLETED")[0],
      "Review Record",
    );
    expect(attemptOneRecord).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );

    // Attempt reset: ordinals restart at 1 while the attempt-1 section is
    // still present in the artifact.
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) {}
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, proj);
    appendAuditEntry("STAGE_STARTED", {
      Stage: "requirements-analysis",
      Agent: "aidlc-product-agent",
    }, proj);

    expect(
      runReview(proj, request, { AIDLC_TEST_KEEP_REVIEW: "1" }).status,
    ).toBe(0);
    const requests = auditBlocks(proj, "REVIEW_REQUESTED");
    expect(requests).toHaveLength(2);
    // The new request's artifact fingerprint covers the whole file, section
    // included; each request has its own id.
    expect(auditBlockField(requests[1], "Request Id")).not.toBe(
      auditBlockField(requests[0], "Request Id"),
    );
    expect(auditBlockField(requests[1], "Artifact Fingerprint")).not.toBe(
      auditBlockField(requests[0], "Artifact Fingerprint"),
    );

    // Same reviewer, same iteration ordinal, same verdict, zero byte changes:
    // the attempt-1 section is not attempt-2 reviewer evidence, and no review
    // was written for attempt 2's request.
    const replay = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(replay.status).not.toBe(0);
    expect(replay.stderr).toContain("no review was written");
    expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(1);

    // Deleting attempt 1's section and writing a fresh one changes the
    // requested bytes; the reset attempt's review belongs in its record.
    writeFileSync(
      artifact,
      `${body}${reviewAppendix(
        "aidlc-product-lead-agent",
        1,
        "READY",
        "Re-reviewed after the attempt reset.",
      )}`,
      "utf-8",
    );
    const rewritten = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1", AIDLC_TEST_NO_REVIEW_FILE: "1" },
    );
    expect(rewritten.status).not.toBe(0);
    expect(rewritten.stderr).toContain("output documents changed");
    writeFileSync(artifact, `${body}${attemptOneAppendix}`, "utf-8");
    const fresh = runReview(
      proj,
      [...request, "--verdict", "READY"],
      { AIDLC_TEST_KEEP_REVIEW: "1" },
    );
    expect(fresh.status, fresh.stderr).toBe(0);
    const completions = auditBlocks(proj, "REVIEW_COMPLETED");
    expect(completions).toHaveLength(2);
    expect(auditBlockField(completions[1], "Review Record")).toMatch(
      /^\.aidlc-engine\/reviews\/requirements-analysis\/stage\/[0-9a-f]{16}\/1\.json$/,
    );
    // Two attempts, two records slots: the reset attempt's record does not
    // overwrite anything attempt 1 could have written.
    expect(auditBlockField(completions[1], "Request Id")).toBe(
      auditBlockField(requests[1], "Request Id"),
    );
  });

  test("an audit merge carries a review record only with a completion that descends from its request, verified, once", () => {
    const worktreeRoot = join(createTestProject(), "wt-record");
    const mainRoot = join(createTestProject(), "main-record");
    mkdirSync(worktreeRoot, { recursive: true });
    mkdirSync(mainRoot, { recursive: true });
    const requestId = `review:${"a".repeat(32)}`;
    const artifactFingerprint = `sha256:${"b".repeat(64)}`;
    const record: ReviewRecord = {
      version: 1,
      stage: "code-generation",
      unit: "alpha",
      workflow: null,
      attempt: "0123456789abcdef",
      iteration: 1,
      reviewer: "aidlc-architecture-reviewer-agent",
      verdict: "READY",
      request_id: requestId,
      request_challenge: null,
      artifact_fingerprint: artifactFingerprint,
      source_fingerprint: null,
      unit_source_fingerprint: null,
      findings: [],
      body: "## Review\n\n**Verdict:** READY\n",
      recorded_at: "2026-09-02T00:00:00Z",
    };
    const bytes = serializeReviewRecord(record);
    const path = reviewRecordRelativePath("code-generation", "alpha", record.attempt, 1);
    const source = join(worktreeRoot, ...path.split("/"));
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, bytes, "utf-8");
    const digest = reviewRecordDigest(bytes);
    const block = (event: string, fields: Record<string, string>, extra = ""): string =>
      [
        `## ${event}`,
        "**Timestamp**: 2026-09-02T00:00:01Z",
        `**Event**: ${event}`,
        ...Object.entries(fields).map(([key, value]) => `**${key}**: ${value}`),
        ...(extra ? [extra] : []),
        "",
        "---",
        "",
      ].join("\n");
    const scope = {
      Stage: "code-generation",
      Reviewer: "aidlc-architecture-reviewer-agent",
      Unit: "alpha",
      Iteration: "1",
    };
    const request = (overrides: Record<string, string> = {}): string =>
      block("REVIEW_REQUESTED", {
        ...scope,
        "Artifact Fingerprint": artifactFingerprint,
        "Request Id": requestId,
        ...overrides,
      });
    const completion = (overrides: Record<string, string> = {}, extra = ""): string =>
      block(
        "REVIEW_COMPLETED",
        {
          ...scope,
          Verdict: "READY",
          "Request Fingerprint": artifactFingerprint,
          "Artifact Fingerprint": artifactFingerprint,
          "Request Id": requestId,
          "Review Record": path,
          "Review Record Digest": digest,
          ...overrides,
        },
        extra,
      );
    const paired = request() + completion();
    const mainCopy = join(mainRoot, ...path.split("/"));

    // Descent, not presence: a completion that names a record must pair with a
    // request in the same delta on every identity field, or the merge refuses.
    for (const [name, delta] of [
      ["no request", completion()],
      ["different request id", request({ "Request Id": `review:${"c".repeat(32)}` }) + completion()],
      ["different reviewer", request({ Reviewer: "aidlc-product-lead-agent" }) + completion()],
      ["different unit", request({ Unit: "beta" }) + completion()],
      ["different workflow", request({ Workflow: "single-stage:code-generation" }) + completion()],
      ["different iteration", request({ Iteration: "2" }) + completion()],
      ["different fingerprint", request({ "Artifact Fingerprint": `sha256:${"d".repeat(64)}` }) + completion()],
      ["completion id differs", request() + completion({ "Request Id": `review:${"c".repeat(32)}` })],
      ["digest missing", request() + completion().replace(`**Review Record Digest**: ${digest}\n`, "")],
    ] as const) {
      expect(() => mergeReviewRecordsFromDelta(delta, worktreeRoot, mainRoot), name).toThrow(
        /does not descend from a REVIEW_REQUESTED row/,
      );
      expect(existsSync(mainCopy), name).toBe(false);
    }
    // A repeated field on either row is refused before any pairing is attempted.
    for (const [name, delta] of [
      ["duplicate request id on the request", request().replace("\n---\n", `\n**Request Id**: review:${"c".repeat(32)}\n---\n`) + completion()],
      ["duplicate record on the completion", request() + completion({}, `**Review Record**: ${path}`)],
      ["duplicate unit on the completion", request() + completion({}, "**Unit**: beta")],
    ] as const) {
      expect(() => mergeReviewRecordsFromDelta(delta, worktreeRoot, mainRoot), name).toThrow(
        /repeated field/,
      );
      expect(existsSync(mainCopy), name).toBe(false);
    }
    // A modern request cannot be answered without its named record. A legacy
    // request remains recordless, and its completion still consumes that request.
    const recordlessCompletion = completion().replace(
      `**Review Record**: ${path}\n**Review Record Digest**: ${digest}\n`,
      "",
    );
    expect(() =>
      mergeReviewRecordsFromDelta(request() + recordlessCompletion, worktreeRoot, mainRoot),
    ).toThrow(/record-era REVIEW_COMPLETED row without a verifiable review record/);
    const legacyRequest = request({
      "Review Appendix Artifact": "construction/alpha/code-generation/code-generation-plan.md",
      "Review Appendix Offset": "0",
    }).replace(`**Request Id**: ${requestId}\n`, "");
    const legacyCompletion = recordlessCompletion
      .replace(`**Request Id**: ${requestId}\n`, "")
      .replace(
        `**Artifact Fingerprint**: ${artifactFingerprint}\n`,
        `**Artifact Fingerprint**: ${artifactFingerprint}\n` +
          "**Review Appendix Artifact**: construction/alpha/code-generation/code-generation-plan.md\n" +
          "**Review Appendix Offset**: 0\n",
      );
    expect(
      mergeReviewRecordsFromDelta(legacyRequest + legacyCompletion, worktreeRoot, mainRoot),
    ).toEqual({ copied: [], present: [] });
    // A genuine record from another scope, named with its true digest by a
    // paired row, is still not the review of that row.
    const otherRecord = serializeReviewRecord({ ...record, unit: "beta" });
    const otherPath = reviewRecordRelativePath("code-generation", "beta", record.attempt, 1);
    const otherSource = join(worktreeRoot, ...otherPath.split("/"));
    mkdirSync(dirname(otherSource), { recursive: true });
    writeFileSync(otherSource, otherRecord, "utf-8");
    expect(() =>
      mergeReviewRecordsFromDelta(
        request() + completion({ "Review Record": otherPath, "Review Record Digest": reviewRecordDigest(otherRecord) }),
        worktreeRoot,
        mainRoot,
      ),
    ).toThrow(/is not the review its REVIEW_COMPLETED row describes/);
    expect(existsSync(join(mainRoot, ...otherPath.split("/")))).toBe(false);
    // The same holds for every binding the record carries: a record whose
    // source fingerprint or legacy challenge disagrees with its row is not it.
    for (const [name, mutated] of [
      ["source", { ...record, source_fingerprint: "a".repeat(64) }],
      ["unit source", { ...record, unit_source_fingerprint: `sha256:${"e".repeat(64)}` }],
      ["challenge", { ...record, request_challenge: `review:${"f".repeat(32)}` }],
    ] as const) {
      const mutatedBytes = serializeReviewRecord(mutated);
      writeFileSync(source, mutatedBytes, "utf-8");
      expect(() =>
        mergeReviewRecordsFromDelta(
          request() + completion({ "Review Record Digest": reviewRecordDigest(mutatedBytes) }),
          worktreeRoot,
          mainRoot,
        ),
        name,
      ).toThrow(/is not the review its REVIEW_COMPLETED row describes/);
    }
    writeFileSync(source, bytes, "utf-8");

    // Pairing is by request id: a later request for the same scope with its own
    // id does not capture this completion, and the completion still pairs with
    // the request it descends from.
    const laterRequest = request({ "Request Id": `review:${"9".repeat(32)}` });
    expect(mergeReviewRecordsFromDelta(request() + laterRequest + completion(), worktreeRoot, mainRoot)).toEqual({
      copied: [path],
      present: [],
    });
    unlinkSync(mainCopy);

    // The paired delta copies once; a retry finds the same bytes present.
    expect(mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toEqual({
      copied: [path],
      present: [],
    });
    expect(readFileSync(mainCopy, "utf-8")).toBe(bytes);
    expect(mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toEqual({
      copied: [],
      present: [path],
    });

    // Main already holds a different record at that path: refuse, never overwrite.
    writeFileSync(mainCopy, bytes.replace("READY", "NOT-READY"), "utf-8");
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(/different bytes/);
    writeFileSync(mainCopy, bytes, "utf-8");
    // A main-side container that became a symlink is refused, not written through.
    unlinkSync(mainCopy);
    const mainAttemptDir = dirname(mainCopy);
    const mainDetached = `${mainAttemptDir}.real`;
    renameSync(mainAttemptDir, mainDetached);
    symlinkSync(mainDetached, mainAttemptDir, "dir");
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(/symlink/);
    unlinkSync(mainAttemptDir);
    renameSync(mainDetached, mainAttemptDir);
    writeFileSync(mainCopy, bytes, "utf-8");

    // The worktree record must be exactly what its row pinned: a regular file,
    // not a hardlink or a symlinked container, within the size a record can have.
    writeFileSync(source, bytes.replace("READY", "NOT-READY"), "utf-8");
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(/does not match the digest/);
    writeFileSync(source, bytes, "utf-8");
    const alias = `${source}.alias`;
    linkSync(source, alias);
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(/hardlink/);
    unlinkSync(alias);
    const attemptDir = dirname(source);
    const detached = `${attemptDir}.real`;
    renameSync(attemptDir, detached);
    symlinkSync(detached, attemptDir, "dir");
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(/symlink/);
    unlinkSync(attemptDir);
    renameSync(detached, attemptDir);
    const oversize = `${bytes}${" ".repeat(REVIEW_RECORD_MAX_BYTES)}`;
    writeFileSync(source, oversize, "utf-8");
    expect(() =>
      mergeReviewRecordsFromDelta(
        request() + completion({ "Review Record Digest": reviewRecordDigest(oversize) }),
        worktreeRoot,
        mainRoot,
      ),
    ).toThrow(/above the .*-byte limit/);
    unlinkSync(source);
    expect(() => mergeReviewRecordsFromDelta(paired, worktreeRoot, mainRoot)).toThrow(
      /unreadable in the worktree/,
    );
  });
});

// A message of the person's after the review is not, by itself, a request for
// another pass: the agent says the person asked (--person-asked) and names the
// message they asked in (--message), which the engine proves theirs and sent
// after the review was last requested. Each message goes through the real
// human-turn hook, as a typed prompt.
describe("a pass past the cap runs only when the person asked for it", () => {
  const ENTRY = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc.ts");
  const REVIEWER = "aidlc-product-lead-agent";
  const pass = (n: number) => ["--stage", "requirements-analysis", "--reviewer", REVIEWER, "--iteration", String(n)];
  const FLAG_STEP = `If the person asked for this review, run the same command again with --person-asked --message <id>${MESSAGE_FILL}`;
  const OTHERWISE = "Otherwise do not ask the reviewer again; include the findings in the approval summary for the human.";
  // The engine's times are to the second, and a message in the same second as
  // the review's request is not sent after it.
  const tick = () => Bun.sleepSync(1100);

  // Returns the id of the message the hook kept for the turn.
  function typed(proj: string, prompt: string): string {
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    delete env.AIDLC_UNATTENDED;
    const res = spawnSync(process.execPath, [ENTRY, "engine", "hook", "record-human-turn"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8", cwd: proj, env,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-person", prompt }),
    });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    const id = auditBlockField(auditBlocks(proj, "HUMAN_TURN").at(-1) ?? "", "Message Id");
    expect(id).not.toBeNull();
    return id as string;
  }

  // Classic: one advisory pass, NOT-READY; the next message comes a second later.
  function reviewedOnce(): string {
    const proj = seedProject("classic");
    expect(runReview(proj, pass(1)).status).toBe(0);
    expect(runReview(proj, [...pass(1), "--verdict", "NOT-READY"]).status).toBe(0);
    tick();
    return proj;
  }

  for (const words of ["ok", "what now?", "/aidlc"]) {
    test(`after the person types ${JSON.stringify(words)}, the agent's own second pass is its step, naming the flag`, () => {
      const proj = reviewedOnce();
      try {
        typed(proj, words);
        const own = runReview(proj, pass(2));
        expect(own.status).not.toBe(0);
        expect(own.stderr).toContain(FLAG_STEP);
        expect(own.stderr).toContain(OTHERWISE);
        expect(own.stderr).not.toContain("guard-recovery");
        expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
      } finally {
        cleanupTestProject(proj);
      }
    });
  }

  test("a review the person asks for runs with --person-asked and their message, and its row records that they asked, in their words", () => {
    const proj = reviewedOnce();
    try {
      const words = "Please have the reviewer look at the requirements again";
      const message = typed(proj, words);
      // The flag alone names no message: the step names the one to add.
      const unnamed = runReview(proj, [...pass(2), "--person-asked"], { AIDLC_SESSION_OVERRIDE: "t271-person" });
      expect(unnamed.status).not.toBe(0);
      expect(unnamed.stderr).toContain(`${FLAG_STEP} (${message}, sent `);
      const asked = runReview(proj, [...pass(2), "--person-asked", "--message", message], { AIDLC_SESSION_OVERRIDE: "t271-person" });
      expect(asked.status, asked.stderr).toBe(0);
      const row = auditBlocks(proj, "REVIEW_REQUESTED").at(-1)!;
      expect(auditBlockField(row, "Iteration")).toBe("2");
      expect(auditBlockField(row, "Person Asked")).toBe("true");
      expect(auditBlockField(row, "Person Reply")).toBe(words);
      // The verdict half takes the same flag and records as usual.
      const verdict = runReview(proj, [...pass(2), "--person-asked", "--verdict", "NOT-READY"]);
      expect(verdict.status, verdict.stderr).toBe(0);
      expect(auditBlocks(proj, "REVIEW_COMPLETED")).toHaveLength(2);
      // Nothing said since: the flag lifts nothing, and today's refusal stands,
      // whether it names no message or the one sent before this review.
      for (const named of [[], ["--message", message]]) {
        const again = runReview(proj, [...pass(3), "--person-asked", ...named]);
        expect(again.status).not.toBe(0);
        expect(again.stderr).toContain("this stage allows 1 review pass");
        expect(again.stderr).toContain("guard-recovery");
        expect(again.stderr).not.toContain("--person-asked");
      }
      expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(2);
    } finally {
      cleanupTestProject(proj);
    }
  });

  // The agent sent the person's request without the flag and with a pass that
  // is not the next one: the one refusal names both, so following it lands
  // the review (a second refusal would end that request on every harness).
  test("a request missing the flag and naming the wrong pass is answered in one step that names both", () => {
    const proj = reviewedOnce();
    try {
      const message = typed(proj, "Please have the reviewer look at the requirements again");
      const own = runReview(proj, pass(3));
      expect(own.status).not.toBe(0);
      const step = /run the same command again with (--person-asked --message <id>(?: --iteration (\d+))?),/.exec(own.stderr);
      expect(step?.[1], own.stderr).toBe("--person-asked --message <id> --iteration 2");
      const followed = runReview(proj, [...pass(Number(step?.[2] ?? 3)), "--person-asked", "--message", message]);
      expect(followed.status, followed.stderr).toBe(0);
      expect(auditBlockField(auditBlocks(proj, "REVIEW_REQUESTED").at(-1)!, "Person Asked")).toBe("true");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("--person-asked with nothing said since the review: the refusal is today's", () => {
    const proj = reviewedOnce();
    try {
      const own = runReview(proj, [...pass(2), "--person-asked"]);
      expect(own.status).not.toBe(0);
      expect(own.stderr).toContain("this stage allows 1 review pass");
      expect(own.stderr).toContain("guard-recovery");
      expect(own.stderr).not.toContain("--person-asked");
      expect(auditBlocks(proj, "REVIEW_REQUESTED")).toHaveLength(1);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("within the stage's passes the flag lifts nothing, so the row does not say the person asked", () => {
    const proj = seedProject("classic");
    try {
      const message = typed(proj, "Review the requirements");
      expect(runReview(proj, [...pass(1), "--person-asked", "--message", message]).status).toBe(0);
      expect(auditBlockField(auditBlocks(proj, "REVIEW_REQUESTED").at(-1)!, "Person Asked")).toBeNull();
    } finally {
      cleanupTestProject(proj);
    }
  });
});

// The agent's own fixes before the gate (stage-protocol-reviewer.md, "Your own
// points before the gate"). Under Guard Policy relaxed or off, a stage's review
// that left a point open names one re-check of the agent's own fixes first in
// its step. The engine admits that re-check as the one recovery pass after the
// kept change, as a Unit's, writes no CHANGE_ACCEPTED for the change it reviews,
// opens the plain brief after it, and refuses a request after it to the agent
// alone, with `next` as its step. Strict, a Unit's own review and a review the
// person asked for name no re-check.
describe("the agent's own fixes before the gate", () => {
  const RA = ["--stage", "requirements-analysis", "--reviewer", "aidlc-product-lead-agent"];
  const NO_LEARNINGS = { AIDLC_DISABLE_LEARNINGS: "1" };
  const POINT = "| Minor | requirements.md > Sources | A source the requirements cite is missing from Sources | Add it to Sources |";
  const RECHECK_FIRST = "No further review pass follows, with one exception to take first: ";
  const RECHECK = 'if an open point is yours to fix (stage-protocol-reviewer.md, "Your own points before the gate")';
  const ACCEPTED_REFUSAL =
    'Cannot start another review for "requirements-analysis": its review receipt stands and the change is accepted, ' +
    "so no further review is owed.";
  const lastJson = (stdout: string): { agent_note?: string; change_notices?: string[] } =>
    JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
  const stepOf = (stdout: string): string => String(lastJson(stdout).agent_note ?? "");
  // A refusal's words as the agent reads them: the error of its JSON line, unescaped.
  const refusalWords = (stderr: string): string =>
    String((JSON.parse(stderr.split("\n").find((line) => line.startsWith("{")) ?? "{}") as { error?: string }).error ?? "");
  const slot = (proj: string, iteration: number): string =>
    reviewSlots.get(`${proj}\u0000requirements-analysis\u0000\u0000${iteration}`) ?? "";

  function onPolicy(policy: "off" | "relaxed" | "strict", guardsOn = false): string {
    const proj = seedProject("bugfix");
    const sf = seededStateFile(proj);
    let state = setGuardPolicyLine(readFileSync(sf, "utf-8"), `${policy} (set by you)`);
    if (guardsOn) state = state.replace(/^(- \*\*Guard Policy\*\*:.*)$/m, "$1\n- **Guards On**: review-freeze (set by you)");
    writeFileSync(sf, state);
    return proj;
  }

  function reviewText(iteration: number, rows: readonly string[], prior: readonly string[] = []): string {
    return `## Review\n\n**Verdict:** READY\n**Reviewer:** aidlc-product-lead-agent\n**Date:** 2026-01-01T00:00:00Z\n` +
      `**Iteration:** ${iteration}\n\n### Findings\n\n**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n` +
      prior.map((row) => `${row}\n`).join("") +
      "\n**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n" +
      rows.map((row) => `${row}\n`).join("") + "\n### Summary\n\nReady.\n";
  }

  // The reviewer's file for the pass the request opened, then its verdict.
  function verdictOf(proj: string, iteration: number, rows: readonly string[], prior: readonly string[] = [],
    env: Record<string, string> = NO_LEARNINGS) {
    const file = slot(proj, iteration);
    expect(file, `no review file for pass ${iteration}`).not.toBe("");
    writeFileSync(join(proj, file), reviewText(iteration, rows, prior), "utf-8");
    const recorded = runReview(proj, [...RA, "--iteration", String(iteration), "--verdict", "READY"],
      { ...env, AIDLC_TEST_NO_REVIEW_FILE: "1" });
    expect(recorded.status, recorded.stderr).toBe(0);
    return recorded;
  }

  function firstPass(proj: string, rows: readonly string[] = [POINT], env: Record<string, string> = NO_LEARNINGS) {
    const requested = runReview(proj, [...RA, "--iteration", "1"], env);
    expect(requested.status, requested.stderr).toBe(0);
    return verdictOf(proj, 1, rows, [], env);
  }

  // The agent's own fix: a write to the reviewed document after its verdict.
  function fixOwnPoint(proj: string, words = "\nSources: the reporter's issue.\n"): void {
    const path = join(seededRecordDir(proj), "inception", "requirements-analysis", "requirements.md");
    appendFileSync(path, words, "utf-8");
    appendAuditEntry("ARTIFACT_UPDATED", {
      File: path, Tool: "Edit", Context: "inception > requirements-analysis > requirements.md",
    }, proj);
  }

  // Pass 1 with a point open, the agent's fix, and the re-check with its verdict.
  function throughRecheck(proj: string) {
    firstPass(proj);
    fixOwnPoint(proj);
    const recheck = runReview(proj, [...RA, "--iteration", "2"], NO_LEARNINGS);
    expect(recheck.status, recheck.stderr).toBe(0);
    const rechecked = verdictOf(proj, 2, [], ["| R-01 | Fixed | Minor | Sources names it now |"]);
    return { recheck, rechecked };
  }

  function nextStep(proj: string, env: Record<string, string> = NO_LEARNINGS): { kind?: string; message?: string } {
    seedAidlcMemory(proj);
    const result = spawnSync(process.execPath, [ORCHESTRATE_TOOL, "next", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj, ...env },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    return JSON.parse((result.stdout ?? "").trim().split("\n").at(-1) ?? "{}");
  }

  for (const policy of ["off", "relaxed"] as const) {
    test(`${policy}: a point left open names one re-check of the agent's own fixes first, and the engine admits it once`, () => {
      const proj = onPolicy(policy);
      try {
        const step = stepOf(firstPass(proj).stdout);
        expect(step.startsWith(RECHECK_FIRST), step).toBe(true);
        expect(step).toContain(`${RECHECK}, fix only those and request one re-check of your fixes with \``);
        expect(step).toContain("`, then follow its verdict's step instead. Otherwise run stage-completion verification, then ");
        expect(step).toContain("--iteration 2");
        expect(step.indexOf("--iteration 2")).toBeLessThan(
          step.indexOf("report --stage requirements-analysis --result awaiting-approval"));
        fixOwnPoint(proj);
        const recheck = runReview(proj, [...RA, "--iteration", "2"], NO_LEARNINGS);
        expect(recheck.status, recheck.stderr).toBe(0);
        expect(recheck.stdout).toContain('"recovery":"stale-receipt"');
        const request = auditBlocks(proj, "REVIEW_REQUESTED").at(-1)!;
        expect(auditBlockField(request, "Recovery")).toBe("stale-receipt");
        expect(auditBlockField(request, "Recovery Cause")).toBe("artifact");
        // The re-check reviews the change: it is not recorded or said as kept.
        expect(auditBlocks(proj, "CHANGE_ACCEPTED")).toHaveLength(0);
        expect(lastJson(recheck.stdout).change_notices).toBeUndefined();
        const after = stepOf(verdictOf(proj, 2, [], ["| R-01 | Fixed | Minor | Sources names it now |"]).stdout);
        expect(after).toContain("aidlc-review-brief.ts review --stage requirements-analysis --why first");
        expect(after).not.toContain("--why stale");
        expect(after).not.toContain(RECHECK);
        expect(auditBlocks(proj, "CHANGE_ACCEPTED")).toHaveLength(0);
      } finally {
        cleanupTestProject(proj);
      }
    });

    test(`${policy}: a request after the re-check is refused to the agent alone, with next as its step`, () => {
      for (const editedAgain of [true, false]) {
        const proj = onPolicy(policy);
        try {
          throughRecheck(proj);
          if (editedAgain) fixOwnPoint(proj, "\nOne more line after the re-check.\n");
          const again = runReview(proj, [...RA, "--iteration", "3"], NO_LEARNINGS);
          expect(again.status, `edited again: ${editedAgain}`).not.toBe(0);
          const words = refusalWords(again.stderr);
          expect(words).toContain(ACCEPTED_REFUSAL);
          expect(words).toMatch(/orchestrate(?:\.ts)? next/);
          // No guard streak: a repeat never turns into the person's question.
          expect(words).not.toContain('{"kind":"ask"');
          const repeated = runReview(proj, [...RA, "--iteration", "3"], NO_LEARNINGS);
          expect(repeated.status).not.toBe(0);
          const repeatedWords = refusalWords(repeated.stderr);
          expect(repeatedWords).toContain(ACCEPTED_REFUSAL);
          expect(repeatedWords).not.toContain('{"kind":"ask"');
          expect(readAllAuditShards(proj)).not.toContain("REVIEW_BUDGET_EXHAUSTED");
          // A change kept after the re-check is said on the refusal, once.
          if (editedAgain) expect(words).toContain("carrying on.");
          else expect(words).not.toContain("carrying on.");
        } finally {
          cleanupTestProject(proj);
        }
      }
    });

    test(`${policy}: a re-check asked again because its reviewer did not run records the change and says it`, () => {
      const proj = onPolicy(policy);
      try {
        firstPass(proj);
        fixOwnPoint(proj);
        const recheck = runReview(proj, [...RA, "--iteration", "2"], NO_LEARNINGS);
        expect(recheck.status, recheck.stderr).toBe(0);
        expect(auditBlocks(proj, "CHANGE_ACCEPTED")).toHaveLength(0);
        const retried = runReview(proj, [...RA, "--iteration", "2", "--retry-pending"], NO_LEARNINGS);
        expect(retried.status, retried.stderr).toBe(0);
        // The slot is spent at the first request, so an unfinished re-check never hides the change.
        expect(auditBlocks(proj, "CHANGE_ACCEPTED")).toHaveLength(1);
        expect((lastJson(retried.stdout).change_notices ?? []).join(" ")).toContain("carrying on.");
      } finally {
        cleanupTestProject(proj);
      }
    });
  }

  test("off: with nothing changed, a second pass is refused for the budget", () => {
    const proj = onPolicy("off");
    try {
      firstPass(proj);
      const again = runReview(proj, [...RA, "--iteration", "2"], NO_LEARNINGS);
      expect(again.status).not.toBe(0);
      const words = refusalWords(again.stderr);
      expect(words).toContain('Cannot request review pass 2 for "requirements-analysis" because this stage allows 1 review pass.');
      expect(words).toContain("Do not ask the reviewer again; include the findings in the approval summary for the human.");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("no clause: nothing open, the review freeze switched back on, an open gate, Guard Policy strict", () => {
    const cases: Array<[string, () => string, readonly string[]]> = [
      ["nothing open", () => onPolicy("off"), []],
      ["the review freeze switched on under off", () => onPolicy("off", true), [POINT]],
      ["strict", () => onPolicy("strict"), [POINT]],
    ];
    for (const [label, make, rows] of cases) {
      const proj = make();
      try {
        const step = stepOf(firstPass(proj, rows).stdout);
        expect(step, label).not.toContain(RECHECK);
        expect(step.startsWith("No further review pass follows: run stage-completion verification, then "), `${label}: ${step}`).toBe(true);
      } finally {
        cleanupTestProject(proj);
      }
    }
    // A verdict at an open gate is the gate shown again, never the re-check.
    const proj = onPolicy("off");
    try {
      const requested = runReview(proj, [...RA, "--iteration", "1"], NO_LEARNINGS);
      expect(requested.status, requested.stderr).toBe(0);
      const sf = seededStateFile(proj);
      writeFileSync(sf, readFileSync(sf, "utf-8").replace("- [-] requirements-analysis", "- [?] requirements-analysis"));
      const step = stepOf(verdictOf(proj, 1, [POINT]).stdout);
      expect(step).toContain("report --stage requirements-analysis --result awaiting-approval");
      expect(step).not.toContain(RECHECK);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("a Unit's own review names next as its step, with no re-check", () => {
    const proj = onPolicy("off");
    try {
      const sf = seededStateFile(proj);
      writeFileSync(sf, `${readFileSync(sf, "utf-8").replace("- [ ] code-generation", "- [-] code-generation")}\n` +
        "- **Construction Checkpoints**: enabled\n");
      writeReviewedArtifact(proj, "code-generation", "plan\n", "unit-alpha");
      const pass = ["--stage", "code-generation", "--reviewer", "aidlc-architecture-reviewer-agent", "--unit", "unit-alpha",
        "--iteration", "1"];
      expect(runReview(proj, pass).status).toBe(0);
      const file = reviewSlots.get(`${proj}\u0000code-generation\u0000unit-alpha\u00001`) ?? "";
      expect(file).not.toBe("");
      writeFileSync(join(proj, file), reviewText(1, ["| Minor | code-summary.md | Step 4 is done but not ticked | Tick it |"])
        .replace("aidlc-product-lead-agent", "aidlc-architecture-reviewer-agent"), "utf-8");
      const recorded = runReview(proj, [...pass, "--verdict", "READY"], { AIDLC_TEST_NO_REVIEW_FILE: "1" });
      expect(recorded.status, recorded.stderr).toBe(0);
      const step = stepOf(recorded.stdout);
      expect(step).toMatch(/^No further review pass follows: run `[^`]*orchestrate next` and follow the step it returns/);
      expect(step).not.toContain(RECHECK);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("off: next between the verdict and the gate names the re-check first, until it has run", () => {
    const proj = onPolicy("off");
    try {
      firstPass(proj);
      const replay = nextStep(proj);
      expect(String(replay.message ?? "").startsWith(RECHECK_FIRST), JSON.stringify(replay)).toBe(true);
      expect(String(replay.message)).toContain("--iteration 2");
      fixOwnPoint(proj);
      const recheck = runReview(proj, [...RA, "--iteration", "2"], NO_LEARNINGS);
      expect(recheck.status, recheck.stderr).toBe(0);
      // The re-check spent the one recovery: a point it leaves open goes to the gate.
      const rechecked = stepOf(verdictOf(proj, 2, [POINT], ["| R-01 | Still applies | Minor | Sources still lacks it |"]).stdout);
      expect(rechecked).not.toContain(RECHECK);
      expect(rechecked).toContain("report --stage requirements-analysis --result awaiting-approval");
      expect(String(nextStep(proj).message ?? "")).not.toContain(RECHECK);
      // The person asks for one more review, and gets it; the step after it offers no re-check.
      const asked = spawnSync(process.execPath, [join(dirname(LOG_TOOL), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        cwd: proj, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "" },
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-own-fixes", prompt: "have it reviewed once more" }),
      });
      expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
      const message = auditBlockField(auditBlocks(proj, "HUMAN_TURN").at(-1)!, "Message Id")!;
      const third = runReview(proj, [...RA, "--iteration", "3", "--person-asked", "--message", message], NO_LEARNINGS);
      expect(third.status, third.stderr).toBe(0);
      verdictOf(proj, 3, [POINT], ["| R-01 | Still applies | Minor | Sources still lacks it |"]);
      const later = nextStep(proj);
      expect(String(later.message ?? ""), JSON.stringify(later)).not.toContain(RECHECK);
      expect(String(later.message)).toContain("report --stage requirements-analysis --result awaiting-approval");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("off: a review the person asks for, with the one re-check unspent, names no re-check in its step", () => {
    const proj = onPolicy("off");
    try {
      firstPass(proj);
      const asked = spawnSync(process.execPath, [join(dirname(LOG_TOOL), "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        cwd: proj, encoding: "utf-8", env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "" },
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t271-own-fixes", prompt: "have it reviewed again" }),
      });
      expect(asked.status, `${asked.stdout}${asked.stderr}`).toBe(0);
      const message = auditBlockField(auditBlocks(proj, "HUMAN_TURN").at(-1)!, "Message Id")!;
      const second = runReview(proj, [...RA, "--iteration", "2", "--person-asked", "--message", message], NO_LEARNINGS);
      expect(second.status, second.stderr).toBe(0);
      expect(auditBlockField(auditBlocks(proj, "REVIEW_REQUESTED").at(-1)!, "Recovery")).toBeNull();
      const step = stepOf(verdictOf(proj, 2, [POINT], ["| R-01 | Still applies | Minor | Sources still lacks it |"]).stdout);
      expect(step).not.toContain(RECHECK);
      expect(step).toContain("report --stage requirements-analysis --result awaiting-approval");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("off: once the learnings question is answered, next goes on to the gate with no re-check", () => {
    const proj = onPolicy("off");
    try {
      // The stage's start, from which `next` reads its learnings question and answer.
      appendAuditEntry("STAGE_STARTED", { Stage: "requirements-analysis" }, proj);
      firstPass(proj, [POINT], {});
      const decision = spawnSync(process.execPath, [LOG_TOOL, "decision", "--stage", "requirements-analysis",
        "--decision", "Anything to add for next time?", "--options", "Nothing to add,Add a note",
        "--question-kind", "learnings-note", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
      });
      expect(decision.status, `${decision.stdout}${decision.stderr}`).toBe(0);
      const answer = spawnSync(process.execPath, [LOG_TOOL, "answer", "--stage", "requirements-analysis",
        "--details", "Nothing to add", "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
      });
      expect(answer.status, `${answer.stdout}${answer.stderr}`).toBe(0);
      const step = nextStep(proj, {});
      const message = String(step.message ?? "");
      expect(message, JSON.stringify(step)).not.toContain(RECHECK);
      // It goes on to the gate's report, not to the learnings question again.
      expect(message).toContain("report --stage requirements-analysis --result awaiting-approval");
      expect(message).not.toContain("take the learnings step");
    } finally {
      cleanupTestProject(proj);
    }
  });
});
