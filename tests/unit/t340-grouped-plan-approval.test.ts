// covers: function:validateCodeGenerationForkApproval, function:evaluateCodeGenerationApproval,
// function:beginCodeGeneration, hook:aidlc-plan-approval-guard, subcommand:aidlc-orchestrate:next,
// subcommand:aidlc-swarm:prepare, function:bindCodeGenerationWorktreeApproval

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename, auditBlockField, clearPlanApprovalReceipt, findStageBySlug, latestMainWorkflowStageRunFloorForProject,
  authorizedVerificationCommand,
  readAuditShardEvents, readPlanApprovalReceipt, readUnitSourceManifest, reviewArtifactFingerprint,
  serializeSourceListing, sourceListingSha256, stateDigest, unitSourceFingerprint,
  workspaceSourceFingerprint, workspaceSourceListing, workspaceSourceState, writeActiveDirectiveMarker, writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  approvalFingerprint, beginCodeGeneration, codeGenerationRecordDir, evaluateCodeGenerationApproval,
  renderTestingContract, resolveCodeGenerationAuthority, resolveTestingPosture, validateCodeGenerationForkApproval,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  approveSwarmCheckpoint, resolveSwarmCheckpoint,
} from "../../dist/claude/.claude/tools/aidlc-swarm-checkpoints.ts";
import {
  AIDLC_SRC, cleanupTestProject, resetAidlcEnv, runOrchestrateNext, seedBoltDagBatches,
  seededRecordDir, seededStateFile, setupIntegrationProject,
} from "../harness/fixtures.ts";
import {
  approvePlan, cleanupCheckpointFixtures, fixtureWithSource, prepare, wt,
} from "../harness/swarm-checkpoint.ts";

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_PROCESS_CLEANUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

// Every case builds approved Git fixtures and runs multiple real CLI commands.
// Use one buffered fixture profile instead of shorter per-case overrides.
setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();
const projects: string[] = [];
const STAGE = "code-generation";
const UNITS = ["alpha", "beta"];
const SESSION = "grouped-successor";
const outsideDirs: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
  cleanupCheckpointFixtures();
  while (outsideDirs.length) rmSync(outsideDirs.pop()!, { recursive: true, force: true });
}, NATIVE_PROCESS_CLEANUP_TIMEOUT_MS);

// A committed link to a file or folder outside the project, or to nothing yet:
// a monorepo's `../shared` config, an output not built yet. A commit holds the
// link, never what it leads to.
const OUTSIDE_LINKS = {
  "an absolute file link outside the project": (code: string, outside: string) =>
    symlinkSync(join(outside, "shared.json"), join(code, "config", "shared.json")),
  "a relative file link outside the project": (code: string, outside: string) =>
    symlinkSync(relative(join(code, "config"), join(outside, "shared.json")), join(code, "config", "shared.json")),
  "an absolute folder link outside the project": (code: string, outside: string) =>
    symlinkSync(join(outside, "lib"), join(code, "vendor-lib"), "dir"),
  "a dangling link": (code: string) => symlinkSync("not-built-yet.json", join(code, "config", "generated.json")),
};
type OutsideLink = keyof typeof OUTSIDE_LINKS;

function addOutsideLink(code: string, link: OutsideLink): string {
  const outside = mkdtempSync(join(tmpdir(), "t340-outside-"));
  outsideDirs.push(outside);
  writeFileSync(join(outside, "shared.json"), "{ \"shared\": true }\n");
  writeFileSync(join(outside, "other.json"), "{ \"other\": true }\n");
  mkdirSync(join(outside, "lib"));
  writeFileSync(join(outside, "lib", "util.ts"), "export const util = 1;\n");
  mkdirSync(join(code, "config"), { recursive: true });
  OUTSIDE_LINKS[link](code, outside);
  return outside;
}

function git(pd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

function tool(pd: string, path: string, args: string[], input?: unknown) {
  const result = Bun.spawnSync([process.execPath, join(AIDLC_SRC, path), ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: pd, env: { ...process.env, CLAUDE_PROJECT_DIR: pd, AIDLC_PROJECT_DIR: pd },
    stdout: "pipe", stderr: "pipe",
    ...(input === undefined ? {} : { stdin: Buffer.from(JSON.stringify(input)) }),
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function recordCommand(pd: string, command: string): void {
  const route = ["--stage", STAGE, "--checkpoint", "verification-command", "--command", command, "--session", SESSION];
  const decision = tool(pd, "tools/aidlc-log.ts", [
    "decision", ...route, "--decision", "Use this command?", "--options", "Approve,Request Changes",
  ]);
  expect(decision.code, decision.err).toBe(0);
  const human = tool(pd, "tools/aidlc.ts", ["engine", "hook", "record-human-turn"], {
    hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: "Approve",
  });
  expect(human.code).toBe(0);
  const answer = tool(pd, "tools/aidlc-log.ts", ["answer", ...route, "--details", "Approve"]);
  expect(answer.code, answer.err).toBe(0);
  const applied = tool(pd, "tools/aidlc-state.ts", ["set-construction-verification-command", command]);
  expect(applied.code, applied.err).toBe(0);
}

function publish(pd: string, kind: "invoke-swarm" | "run-stage", units = UNITS): void {
  writeActiveDirectiveMarker(pd, {
    kind, stage: STAGE, units, ...(kind === "run-stage" ? { unit: units.at(-1) } : {}),
    state_sha256: stateDigest(readFileSync(seededStateFile(pd), "utf-8")),
  });
}

function plan(pd: string, unit: string): string {
  const dir = codeGenerationRecordDir(pd, unit);
  mkdirSync(dir, { recursive: true });
  for (const name of findStageBySlug(STAGE)!.produces ?? []) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${unit}: ${name}\n`);
  }
  writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({
    version: 1, stage: STAGE, unit, writes: [{ path: `src/${unit}.ts` }],
  }));
  const contract = resolveTestingPosture(pd);
  const body = `# ${unit} plan\n\n${renderTestingContract(contract)}\n## Steps\n- [ ] Implement\n`;
  const instructions = "# Unit Test Instructions\n\nRun unit tests.\n";
  writeFileSync(join(dir, "code-generation-plan.md"), body);
  writeFileSync(join(dir, "unit-test-instructions.md"), instructions);
  const questions = join(dir, "code-generation-questions.md");
  writeFileSync(questions, [
    "## Plan Approval",
    `[Approval Fingerprint]: ${approvalFingerprint(body, instructions, contract.contract_sha256, resolveCodeGenerationAuthority(pd, { unit }))}`,
    `[Planned Source]: ${workspaceSourceFingerprint(pd)}`,
    "A. Approve Plan", "B. Request Changes", "[Answer]:", "",
  ].join("\n"));
  return relative(pd, questions);
}

function approve(pd: string, grouped = true): void {
  const units = UNITS.map((unit) => ({ unit, questionsFile: plan(pd, unit) }));
  const file = join(seededRecordDir(pd), "approval-batch.json");
  writeFileSync(file, JSON.stringify({ batch: "services", units }));
  const selections = grouped ? [["--batch-file", relative(seededRecordDir(pd), file)]] : units.map((entry) =>
    ["--unit", entry.unit, "--questions-file", entry.questionsFile]);
  for (const selection of selections) {
    const route = ["--stage", STAGE, "--checkpoint", "plan-approval", "--session", SESSION, ...selection];
    const choice = grouped ? "Approve Plans" : "Approve Plan";
    const decision = tool(pd, "tools/aidlc-log.ts", [
      "decision", ...route, "--decision", "Approve reviewed plans?", "--options", `${choice},Request Changes`,
    ]);
    expect(decision.code, decision.err).toBe(0);
    const human = tool(pd, "tools/aidlc.ts", ["engine", "hook", "record-human-turn"], {
      hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: choice,
    });
    expect(human.code).toBe(0);
    for (const entry of units.filter((entry) => grouped || selection.includes(entry.unit))) {
      const path = join(pd, entry.questionsFile);
      writeFileSync(path, readFileSync(path, "utf-8").replace(/^\[Answer\]:.*$/m, "[Answer]: Approve Plan"));
    }
    const answer = tool(pd, "tools/aidlc-log.ts", ["answer", ...route, "--details", choice]);
    expect(answer.code, answer.err).toBe(0);
  }
}

// The Unit's worktree holds the link as committed (a relative one out of the
// project leads to nothing from there) and the approval delegated to it.
function delegated(pd: string): void {
  const child = wt(pd);
  expect(lstatSync(join(child, "config", "shared.json")).isSymbolicLink()).toBe(true);
  const approval = evaluateCodeGenerationApproval(child, { unit: "alpha" });
  expect(approval.ok, approval.reason).toBe(true);
  const authority = resolveCodeGenerationAuthority(child, { unit: "alpha" });
  const receipt = readPlanApprovalReceipt(child, {
    targetId: authority.targetId, runFloor: authority.runFloor, fingerprint: approval.approvalFingerprint!,
  });
  expect(receipt?.delegation?.unit).toBe("alpha");
}

function fixture(options: {
  dirty?: boolean; legacy?: boolean; grouped?: boolean; applicationSourceOnly?: boolean;
  link?: OutsideLink; retargetLink?: boolean;
} = {}): string {
  const pd = setupIntegrationProject();
  projects.push(pd);
  writeFileSync(seededStateFile(pd), `# State
## Project Information
- **Project**: Grouped Plan Approval
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8
- **Skeleton Stance**: off
## Runtime State
${options.legacy ? "" : "- **Construction Checkpoints**: enabled\n- **Construction Execution**: swarm"}
- **Construction Iteration**: stage-major
- **Construction Autonomy Mode**: ${options.legacy ? "autonomous" : "gated"}
- **Unit Ownership**: solo
- **Review Override**: none
- **Change Control**: ${options.legacy ? "relaxed" : "strict"}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
- [x] functional-design — EXECUTE
- [x] nfr-requirements — EXECUTE
- [x] nfr-design — EXECUTE
- [x] infrastructure-design — EXECUTE
- [-] code-generation — EXECUTE
- [ ] build-and-test — EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
- **Status**: Running
`);
  seedBoltDagBatches(pd, [UNITS]);
  mkdirSync(join(pd, "src"));
  for (const unit of UNITS) writeFileSync(join(pd, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
  const outside = options.link ? addOutsideLink(pd, options.link) : null;
  const sourceBefore = options.applicationSourceOnly ? workspaceSourceState(pd) : null;
  for (const args of [
    ["init", "-q"], ["config", "user.name", "AI-DLC Tests"], ["config", "user.email", "tests@example.com"],
    options.applicationSourceOnly ? ["add", "--", "src"] : ["add", "-A"],
    ["commit", "-qm", "baseline"],
  ]) git(pd, args);
  if (options.applicationSourceOnly) {
    expect(sourceBefore).not.toBeNull();
    expect([...sourceBefore!.listing.keys()]).toEqual(UNITS.map((unit) => `\0src/${unit}.ts`));
    expect(workspaceSourceFingerprint(pd)).toBe(sourceBefore!.fingerprint);
  }
  if (options.dirty) writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
  if (options.retargetLink && outside) {
    rmSync(join(pd, "config", "shared.json"));
    symlinkSync(join(outside, "other.json"), join(pd, "config", "shared.json"));
  }
  const baseline = writeBaselineSourceSnapshot(pd, STAGE, workspaceSourceListing(pd)!);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, pd);
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, "Source Baseline": baseline }, pd);
  if (options.legacy) appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
  appendAuditEntry("SESSION_STARTED", { Session: SESSION, Source: "t340 fixture" }, pd);
  if (!options.legacy) recordCommand(pd, "git diff --check");
  publish(pd, "invoke-swarm");
  approve(pd, options.grouped ?? !options.legacy);
  return pd;
}

function converge(pd: string, options: {
  units?: string[]; batch?: string; legacy?: boolean; unmerged?: boolean; startedUnits?: string[]; splitStarts?: boolean;
} = {}): void {
  const floor = latestMainWorkflowStageRunFloorForProject(pd, STAGE);
  const listing = workspaceSourceListing(pd)!;
  const fingerprint = workspaceSourceFingerprint(pd)!;
  const commit = git(pd, ["rev-parse", "HEAD"]);
  const command = authorizedVerificationCommand(pd, readFileSync(seededStateFile(pd), "utf-8"))!;
  let previous = sourceListingSha256(serializeSourceListing(listing));
  const start = (units: string[]) => appendAuditEntry("SWARM_STARTED", {
    Stage: STAGE, "Run floor": floor, "Batch number": "1",
    "Unit names": units.join(","), "Unit obligations": UNITS.join(","),
  }, pd);
  if (!options.splitStarts) start(options.startedUnits ?? UNITS);
  // These protected fixture appends stand in for native review/finalize/merge.
  // The real checkpoint validates their immutable source and artifact bindings.
  for (const unit of options.units ?? UNITS) {
    if (options.splitStarts) start([unit]);
    // Match the progress marks and reviewed plan bytes native finalize lands.
    // The review fingerprint below binds these bytes; Plan Approval binds the
    // executable body and must survive both permitted post-approval changes.
    const planPath = join(codeGenerationRecordDir(pd, unit), "code-generation-plan.md");
    writeFileSync(planPath, `${readFileSync(planPath, "utf-8").replace("- [ ] Implement", "- [x] Implement")}\n## Review\n\n**Verdict:** READY\n**Reviewer:** aidlc-architecture-reviewer-agent\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    const manifest = readUnitSourceManifest(pd, STAGE, unit);
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) throw new Error(manifest.reason);
    appendAuditEntry("REVIEW_COMPLETED", {
      Stage: STAGE, Unit: unit, Verdict: "approved",
      "Artifact Fingerprint": reviewArtifactFingerprint(pd, findStageBySlug(STAGE)!, unit, { requireRequiredArtifacts: true })!,
      "Source Fingerprint": fingerprint,
      "Unit Source Fingerprint": unitSourceFingerprint(listing, manifest, manifest.rawBytesSha256),
    }, pd);
    appendAuditEntry("SWARM_UNIT_CONVERGED", {
      Stage: STAGE, "Run floor": floor, "Batch number": options.batch ?? "1", "Unit name": unit,
      "Command SHA-256": command.sha256,
      ...(options.legacy ? {} : { "Source Commit": commit, "Source Fingerprint": fingerprint }),
    }, pd);
    if (!options.legacy && !options.unmerged) appendAuditEntry("SWARM_SOURCE_MERGED", {
      Stage: STAGE, "Run floor": floor, "Batch number": options.batch ?? "1", "Unit name": unit,
      "Source Commit": commit, "Merge commit": commit, Repo: "-",
      "Previous Source Fingerprint": previous, "Source Fingerprint": fingerprint,
    }, pd);
    previous = fingerprint;
  }
}

function next(pd: string) {
  const result = runOrchestrateNext(join(AIDLC_SRC, "tools/aidlc-orchestrate.ts"), pd);
  expect(result.status, result.out).toBe(0);
  expect(result.directive, result.out).not.toBeNull();
  return result.directive!;
}

function guard(pd: string, command: string) {
  return tool(pd, "hooks/aidlc-plan-approval-guard.ts", [], {
    hook_event_name: "PreToolUse", session_id: SESSION, cwd: pd,
    tool_name: "Bash", tool_input: { command },
  });
}

function gates(pd: string): number {
  return readAuditShardEvents(pd).filter((row) => row.event === "GATE_APPROVED" &&
    auditBlockField(row.block, "Checkpoint") === "swarm-batch").length;
}

describe("t340 grouped Plan Approval lifecycle and guard composition", () => {
  test("approved native and installed unified swarm commands pass PreToolUse and reach native authority checks", () => {
    const pd = fixture();
    const receipts = UNITS.map((unit) => {
      const authority = resolveCodeGenerationAuthority(pd, { unit });
      const approval = evaluateCodeGenerationApproval(pd, { unit });
      expect(approval.ok, approval.reason).toBe(true);
      if (!approval.approvalFingerprint) throw new Error("Fixture lacks approved grouped authority");
      const key = { targetId: authority.targetId, runFloor: authority.runFloor, fingerprint: approval.approvalFingerprint };
      return { key, receipt: readPlanApprovalReceipt(pd, key) };
    });
    const worktrees = git(pd, ["worktree", "list", "--porcelain"]);
    const source = workspaceSourceFingerprint(pd);
    for (const entry of ["aidlc", "bun .claude/tools/aidlc.ts"]) {
      for (const route of [
        "prepare --batch 1 --units alpha,beta --base main",
        'check alpha --check-cmd "git diff --check"',
        'finalize --batch 1 --units alpha,beta --claimed alpha,beta --check-cmd "git diff --check"',
        'finalize --batch 1 --units alpha,beta --claimed "" --check-cmd "git diff --check"',
      ]) {
        const command = `${entry} engine swarm ${route} --project-dir "${pd}"`;
        const result = guard(pd, command);
        expect(result.code, `${command}\n${result.out}\n${result.err}`).toBe(0);
      }
    }
    // Passing the hook does not grant a source baseline or a prepared child.
    // Exercise the installed entry point's own deterministic refusals.
    const invokeInstalled = (args: string[]) => {
      const result = Bun.spawnSync([
        process.execPath, join(pd, ".claude/tools/aidlc.ts"), "engine", "swarm", ...args, "--project-dir", pd,
      ], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: pd, env: { ...process.env, CLAUDE_PROJECT_DIR: pd, AIDLC_PROJECT_DIR: pd },
        stdout: "pipe", stderr: "pipe",
      });
      return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
    };
    const invalidBase = invokeInstalled([
      "prepare", "--batch", "1", "--units", "alpha,beta", "--base", "missing-approved-source-base",
    ]);
    expect(invalidBase.code, `${invalidBase.out}\n${invalidBase.err}`).not.toBe(0);
    expect(`${invalidBase.out}\n${invalidBase.err}`).toContain("prepare source preflight failed before creating worktrees");
    const unprepared = invokeInstalled(["check", "alpha", "--check-cmd", "git diff --check"]);
    expect(unprepared.code, `${unprepared.out}\n${unprepared.err}`).not.toBe(0);
    expect(`${unprepared.out}\n${unprepared.err}`).toContain("no worktree for unit");
    expect(git(pd, ["worktree", "list", "--porcelain"])).toBe(worktrees);
    expect(workspaceSourceFingerprint(pd)).toBe(source);
    for (const saved of receipts) expect(readPlanApprovalReceipt(pd, saved.key)).toEqual(saved.receipt);
    expect(readAuditShardEvents(pd).filter((row) =>
      row.event === "WORKTREE_CREATED" || row.event === "BOLT_STARTED")).toHaveLength(0);
  });

  // Each condition needs its own authority, and the foreign-project condition
  // needs two fixtures. Separate deadlines and cleanup avoid charging five Git
  // projects, their approval flows, and 30 guard processes to one 90s test.
  test.each(["missing all", "missing beta", "foreign Unit", "foreign project"] as const)(
    "swarm PreToolUse refuses missing approvals and foreign Unit or project targets in both command forms: %s",
    (condition) => {
      // Independent approvals leave alpha valid when beta's approval is gone,
      // so prepare/finalize must inspect every named member. Beta's goes as a
      // withdrawn approval leaves it: its receipt cleared and a later answer on
      // record (a committed approval alone stands in for a missing receipt).
      const pd = fixture({ grouped: condition !== "missing beta" });
      if (condition === "missing all" || condition === "missing beta") {
        const targets = condition === "missing all" ? UNITS : ["beta"];
        const keys = targets.map((unit) => {
          const authority = resolveCodeGenerationAuthority(pd, { unit });
          const fingerprint = evaluateCodeGenerationApproval(pd, { unit }).approvalFingerprint;
          if (!fingerprint) throw new Error("Fixture lacks an approval fingerprint");
          return { targetId: authority.targetId, runFloor: authority.runFloor, fingerprint };
        });
        for (const key of keys) clearPlanApprovalReceipt(pd, key);
        if (condition === "missing beta") {
          appendAuditEntry("QUESTION_ANSWERED", {
            Stage: STAGE, Checkpoint: "plan-approval", Details: "Request Changes", "Plan Target": keys[0].targetId,
            "Approval Fingerprint": keys[0].fingerprint,
          }, pd);
          expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok).toBe(true);
        }
        expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
      }
      if (condition === "missing all") {
        for (const entry of ["aidlc", "bun .claude/tools/aidlc.ts"]) {
          // A bolt command is the engine's own: an ad-hoc discard, the recovery
          // abort and a generation start are all judged by the bolt tool, not
          // by this guard, which holds only the build (the developer, the code).
          const abort = guard(pd,
            `${entry} engine bolt abort --name alpha --slug alpha --reason "Human Retry" --discard --project-dir "${pd}"`);
          expect(abort.code, `${entry}: ad-hoc discard\n${abort.out}\n${abort.err}`).toBe(0);
          const recovery = guard(pd,
            `${entry} engine bolt abort --name alpha --slug alpha --reason "stale review recovery exhausted" --discard`);
          expect(recovery.code, `${entry}: recovery abort\n${recovery.out}\n${recovery.err}`).toBe(0);
          const start = guard(pd,
            `${entry} engine bolt start --name alpha --slug alpha --batch 1 --worktree --project-dir "${pd}"`);
          expect(start.code, `${entry}: generation start\n${start.out}\n${start.err}`).toBe(0);
          for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(false);
        }
      }
      const targetProject = condition === "foreign project" ? fixture() : pd;
      const units = condition === "foreign Unit" ? "alpha,gamma" : "alpha,beta";
      const checkedUnit = condition === "foreign Unit" ? "gamma" : condition === "missing beta" ? "beta" : "alpha";
      const worktrees = git(pd, ["worktree", "list", "--porcelain"]);
      for (const entry of ["aidlc", "bun .claude/tools/aidlc.ts"]) {
        for (const route of [
          `prepare --batch 1 --units ${units} --base main`,
          `check ${checkedUnit} --check-cmd "git diff --check"`,
          `finalize --batch 1 --units ${units} --claimed ${units} --check-cmd "git diff --check"`,
        ]) {
          // The swarm tool binds each Unit's approval itself (swarm prepare
          // refuses a Unit without one); the guard passes its plain spelling.
          const command = `${entry} engine swarm ${route} --project-dir "${targetProject}"`;
          const result = guard(pd, command);
          expect(result.code, `${condition}: ${command}\n${result.out}\n${result.err}`).toBe(0);
        }
      }
      expect(git(pd, ["worktree", "list", "--porcelain"])).toBe(worktrees);
    },
  );

  test("a swarm command under a launcher runs while the plans hold, under a preload of a hook it waits; a project folder in the environment is the engine's own; beside it, a write is judged by where it lands", () => {
    const pd = fixture();
    const foreign = join(pd, "foreign-project");
    const route = `engine swarm prepare --batch 1 --units alpha,beta --base main --project-dir "${pd}"`;
    const refused: string[] = [];
    const judgedByTheirWrites: string[] = [];
    for (const entry of ["aidlc", "bun .claude/tools/aidlc.ts"]) {
      const command = `${entry} ${route}`;
      // A readable second command or a pipe writes nothing of the build: the
      // guard has nothing to hold. A redirection lands a file in the parent
      // checkout, which a parallel batch never writes: that door stays shut.
      judgedByTheirWrites.push(
        `${command} && printf done`,
        `${command}; printf done`,
        `${command} | cat`,
      );
      refused.push(
        `${command} > swarm-output.txt`,
        `${command} 2> swarm-error.txt`,
      );
      // A project folder named in the shell's own environment is the engine's to
      // judge (its --project-dir is on the line). A launcher such as `env` is a
      // wrapper, so its writes cannot be seen: while both plans hold it runs, as
      // in a serial build once the plan is approved.
      judgedByTheirWrites.push(
        `AIDLC_PROJECT_DIR="${foreign}" ${command}`,
        `CLAUDE_PROJECT_DIR="${foreign}" ${command}`,
        `env AIDLC_PROJECT_DIR="${foreign}" ${command}`,
      );
    }
    // A preload of a hook is runtime integrity's to refuse (a tool call cannot invoke
    // a hook), whatever the plans say.
    refused.push(
      `bun --preload .claude/hooks/aidlc-record-human-turn.ts .claude/tools/aidlc.ts ${route}`,
      `bun -r .claude/hooks/aidlc-record-human-turn.ts .claude/tools/aidlc.ts ${route}`,
    );
    for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(true);
    const worktrees = git(pd, ["worktree", "list", "--porcelain"]);
    for (const command of refused) {
      const result = guard(pd, command);
      expect(result.code, `${command}\n${result.out}\n${result.err}`).toBe(2);
    }
    for (const command of judgedByTheirWrites) {
      const result = guard(pd, command);
      expect(result.code, `${command}\n${result.out}\n${result.err}`).toBe(0);
    }
    expect(git(pd, ["worktree", "list", "--porcelain"])).toBe(worktrees);
    for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(true);
  });

  test("real checkpoint next and completion next preserve every grouped receipt and keep the review routes reachable", () => {
    // Include two-unit setup, both command forms, native approval, and completion.
    const pd = fixture({ applicationSourceOnly: true });
    for (const unit of UNITS) beginCodeGeneration(pd, { unit });
    converge(pd);
    const checkpoint = next(pd);
    expect(checkpoint.kind).toBe("run-stage");
    expect(checkpoint.swarm_checkpoint).toMatchObject({ batch: 1, units: UNITS, ready: true, approved: false });
    for (const unit of UNITS) {
      const approval = evaluateCodeGenerationApproval(pd, { unit });
      expect(approval.ok, approval.reason).toBe(true);
    }
    for (const entry of ["aidlc", "bun .claude/tools/aidlc.ts"]) {
      for (const action of ["status", "approve", "reject"]) {
        const result = guard(pd, `${entry} engine bolt swarm-checkpoint --action ${action} --batch 1 --units alpha,beta`);
        expect(result.code, result.err).toBe(0);
      }
    }
    expect(gates(pd)).toBe(0); // PreToolUse never grants checkpoint authority.
    expect(() => approveSwarmCheckpoint(pd, 1, UNITS)).toThrow("requires the person's reply to this question");
    expect(tool(pd, "tools/aidlc-bolt.ts", ["swarm-checkpoint", "--action", "ask", "--batch", "1", "--units", UNITS.join(","), "--session", SESSION]).code).toBe(0);
    const human = tool(pd, "tools/aidlc.ts", ["engine", "hook", "record-human-turn"], {
      hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: "Approve",
    });
    expect(human.code).toBe(0);
    expect(approveSwarmCheckpoint(pd, 1, UNITS, "Approve", SESSION).approved).toBe(true);
    const completion = next(pd);
    expect(completion.kind).toBe("run-stage");
    expect(completion.construction_policy).toMatchObject({ completion_only: true });
    for (const unit of UNITS) {
      const approval = evaluateCodeGenerationApproval(pd, { unit });
      expect(approval.ok, approval.reason).toBe(true);
    }
    expect(guard(pd, "aidlc engine orchestrate report --stage code-generation --result completed --approved").code).toBe(0);
  });

  test("split successful starts of the same approved group preserve its checkpoint successor", () => {
    // Keep the full installed runtime and approval flow, but avoid hashing its
    // excluded files into Git. The fixture verifies application identity stays
    // unchanged by this smaller committed baseline.
    const pd = fixture({ applicationSourceOnly: true });
    for (const unit of UNITS) beginCodeGeneration(pd, { unit });
    converge(pd, { splitStarts: true });
    const checkpoint = next(pd);
    expect(checkpoint.kind).toBe("run-stage");
    expect(checkpoint.swarm_checkpoint).toMatchObject({ batch: 1, units: UNITS, ready: true });
    for (const unit of UNITS) {
      const approval = evaluateCodeGenerationApproval(pd, { unit });
      expect(approval.ok, approval.reason).toBe(true);
    }
    // A later start for one member cannot reuse that member's earlier completion.
    appendAuditEntry("SWARM_STARTED", {
      Stage: STAGE, "Run floor": latestMainWorkflowStageRunFloorForProject(pd, STAGE),
      "Batch number": "1", "Unit names": "alpha", "Unit obligations": UNITS.join(","),
    }, pd);
    for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(false);
  });

  test("a proven pending subset retains the original group and still checks its completed peer's plan", () => {
    const pd = fixture();
    for (const unit of UNITS) beginCodeGeneration(pd, { unit });
    const authority = resolveCodeGenerationAuthority(pd, { unit: "beta" });
    const key = {
      targetId: authority.targetId, runFloor: authority.runFloor,
      fingerprint: evaluateCodeGenerationApproval(pd, { unit: "beta" }).approvalFingerprint!,
    };
    const receipt = readPlanApprovalReceipt(pd, key);
    converge(pd, { units: ["alpha"] });
    expect(next(pd)).toMatchObject({ kind: "invoke-swarm", units: ["beta"] });
    const approval = evaluateCodeGenerationApproval(pd, { unit: "beta" });
    expect(approval.ok, approval.reason).toBe(true);
    expect(readPlanApprovalReceipt(pd, key)).toEqual(receipt);
    // Completed peers are checked privately as part of the original group;
    // the public dispatch authority still follows the pending directive.
    expect(() => resolveCodeGenerationAuthority(pd, { unit: "alpha" })).toThrow("active swarm directive");
    const path = join(codeGenerationRecordDir(pd, "alpha"), "code-generation-plan.md");
    writeFileSync(path, readFileSync(path, "utf-8").replace("- [x] Implement", "- [x] Implement additional behavior"));
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
  });

  test.each(["unmerged", "legacy", "wrong-batch", "wrong-start-set", "later-start", "stale", "foreign"] as const)(
    "%s evidence cannot narrow a protected group to pending units", (kind) => {
      const pd = fixture();
      for (const unit of UNITS) beginCodeGeneration(pd, { unit });
      converge(pd, {
        units: ["alpha"],
        ...(kind === "unmerged" ? { unmerged: true } : {}),
        ...(kind === "legacy" ? { legacy: true } : {}),
        ...(kind === "wrong-batch" ? { batch: "2" } : {}),
        ...(kind === "wrong-start-set" ? { startedUnits: ["beta"] } : {}),
      });
      if (kind === "later-start") appendAuditEntry("SWARM_STARTED", {
        Stage: STAGE, "Run floor": latestMainWorkflowStageRunFloorForProject(pd, STAGE),
        "Batch number": "1", "Unit names": "alpha", "Unit obligations": UNITS.join(","),
      }, pd);
      if (kind === "stale") appendAuditEntry("STAGE_STARTED", { Stage: STAGE }, pd);
      publish(pd, "invoke-swarm", kind === "foreign" ? ["beta", "foreign"] : ["beta"]);
      expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
      expect(() => beginCodeGeneration(pd, { unit: "beta" })).toThrow();
    },
  );

  test.each(["missing", "partial", "wrong-batch", "wrong-start-set", "foreign-start-member"] as const)(
    "%s convergence cannot turn a run-stage marker into grouped authority", (kind) => {
      const pd = fixture({ applicationSourceOnly: true });
      for (const unit of UNITS) beginCodeGeneration(pd, { unit });
      if (kind !== "missing") converge(pd, {
        ...(kind === "partial" ? { units: ["beta"] } : {}),
        ...(kind === "wrong-batch" ? { batch: "2" } : {}),
        ...(kind === "wrong-start-set" ? { startedUnits: ["beta"] } : {}),
        ...(kind === "foreign-start-member" ? { startedUnits: [...UNITS, "foreign"] } : {}),
      });
      publish(pd, "run-stage");
      for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(false);
      // A completion is the engine's own command: the guard admits it, and
      // through the engine neither the stage's report nor a Unit's completion
      // records anything here (the plan's own step is pinned by
      // t-code-generation-completion-owner).
      for (const completion of [
        "aidlc engine orchestrate report --stage code-generation --result completed --approved",
        "aidlc engine state unit complete --stage code-generation --unit alpha",
      ]) {
        const admitted = guard(pd, completion);
        expect(admitted.code, `${completion}\n${admitted.err}`).toBe(0);
        expect(admitted.err, completion).toBe("");
      }
      const before = readFileSync(seededStateFile(pd), "utf-8");
      const reported = tool(pd, "tools/aidlc-orchestrate.ts", ["report", "--stage", STAGE, "--result", "completed"]);
      const unitComplete = tool(pd, "tools/aidlc-state.ts", ["unit", "complete", "--stage", STAGE, "--unit", "alpha"]);
      expect(unitComplete.code, unitComplete.out).not.toBe(0);
      expect(readFileSync(seededStateFile(pd), "utf-8"), `${reported.out}\n${unitComplete.err}`).toBe(before);
      const checkpoint = guard(pd, "aidlc engine bolt swarm-checkpoint --action status --batch 1 --units alpha,beta");
      expect(checkpoint.code, `${checkpoint.out}\n${checkpoint.err}`).toBe(0);
      expect(gates(pd)).toBe(0);
    },
  );

  test.each(["plan", "attempt", "workflow", "dag", "set"] as const)(
    "%s changes still invalidate the protected group", (kind) => {
      const pd = fixture();
      if (kind === "plan") {
        const file = join(codeGenerationRecordDir(pd, "alpha"), "code-generation-plan.md");
        writeFileSync(file, readFileSync(file, "utf-8").replace("- [ ] Implement", "- [ ] Implement additional behavior"));
      }
      if (kind === "attempt") appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Unit: "alpha" }, pd);
      if (kind === "workflow") appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", Reason: "new workflow" }, pd);
      if (kind === "dag") seedBoltDagBatches(pd, [["alpha"], ["beta"]]);
      if (kind === "set") publish(pd, "invoke-swarm", ["beta"]);
      expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
    },
  );

  // Approval is about the plans. Other code moving afterwards (another Unit
  // landing, a pull) leaves every Unit in the group approved.
  test("a source change alone leaves the protected group approved", () => {
    const pd = fixture();
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    for (const unit of UNITS) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(true);
  });

  test("legacy convergence rows cannot grant a native checkpoint approval", () => {
    const pd = fixture();
    for (const unit of UNITS) beginCodeGeneration(pd, { unit });
    converge(pd, { legacy: true });
    publish(pd, "run-stage");
    const before = gates(pd);
    expect(guard(pd, 'aidlc engine bolt swarm-checkpoint --action approve --batch 1 --units alpha,beta --user-input Approve').code).toBe(0);
    expect(resolveSwarmCheckpoint(pd, 1, UNITS).ready).toBe(false);
    expect(() => approveSwarmCheckpoint(pd, 1, UNITS, "Approve")).toThrow("not ready");
    expect(gates(pd)).toBe(before);
  });
});

describe("t340 initial worktree approval preflight", () => {
  test("same source and ancestor bases pass without changing receipts, source, audit, HEAD or worktrees", () => {
    const pd = fixture();
    const base = git(pd, ["rev-parse", "HEAD"]);
    validateCodeGenerationForkApproval(pd, "alpha", pd, null, base);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
    git(pd, ["add", "src/alpha.ts"]);
    git(pd, ["commit", "-qm", "approved source"]);
    approve(pd);
    const snapshot = () => JSON.stringify({
      head: git(pd, ["rev-parse", "HEAD"]), status: git(pd, ["status", "--porcelain"]),
      worktrees: git(pd, ["worktree", "list", "--porcelain"]), audit: readAuditShardEvents(pd),
      source: workspaceSourceFingerprint(pd),
      receipt: readPlanApprovalReceipt(pd, {
        targetId: "unit:alpha", runFloor: resolveCodeGenerationAuthority(pd, { unit: "alpha" }).runFloor,
        fingerprint: evaluateCodeGenerationApproval(pd, { unit: "alpha" }).approvalFingerprint!,
      }),
    });
    const before = snapshot();
    validateCodeGenerationForkApproval(pd, "alpha", pd, null, base);
    expect(snapshot()).toBe(before);
    const divergent = git(pd, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "different base history"]);
    expect(() => validateCodeGenerationForkApproval(pd, "alpha", pd, null, divergent)).toThrow("ancestor");
    expect(() => validateCodeGenerationForkApproval(pd, "alpha", join(pd, "src"), null, base)).toThrow("repository");
    expect(snapshot()).toBe(before);
  });

  test.each([false, true])("dirty approved source refuses before a child exists (legacy autonomous: %s)", (legacy) => {
    const pd = fixture({ dirty: true, legacy });
    const before = git(pd, ["worktree", "list", "--porcelain"]);
    const head = git(pd, ["rev-parse", "HEAD"]);
    expect(() => validateCodeGenerationForkApproval(pd, "alpha", pd, null, head)).toThrow("some changes in your project aren't committed, and each Unit starts from your last commit");
    expect(git(pd, ["worktree", "list", "--porcelain"])).toBe(before);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toContain("= 2");
    git(pd, ["add", "src/alpha.ts"]);
    git(pd, ["commit", "-qm", "approved parent source"]);
    expect(() => validateCodeGenerationForkApproval(pd, "alpha", pd, null, head)).not.toThrow();
  });

  test.skipIf(process.platform === "win32").each(Object.keys(OUTSIDE_LINKS) as OutsideLink[])(
    "%s, committed with the source, lets the approved source fork",
    (link) => {
      const pd = fixture({ link });
      expect(git(pd, ["ls-files", "-s"]).split("\n").filter((line) => line.startsWith("120000"))).toHaveLength(1);
      expect(git(pd, ["status", "--porcelain", "--", "src", "config", "vendor-lib"])).toBe("");
      const head = git(pd, ["rev-parse", "HEAD"]);
      expect(() => validateCodeGenerationForkApproval(pd, "alpha", pd, null, head)).not.toThrow();
    },
  );

  test.skipIf(process.platform === "win32")("a committed link pointed elsewhere and left uncommitted still refuses before a child exists", () => {
    const pd = fixture({ link: "an absolute file link outside the project", retargetLink: true });
    const before = git(pd, ["worktree", "list", "--porcelain"]);
    const head = git(pd, ["rev-parse", "HEAD"]);
    expect(git(pd, ["status", "--porcelain", "--", "config"])).toBe("M config/shared.json");
    expect(() => validateCodeGenerationForkApproval(pd, "alpha", pd, null, head)).toThrow("some changes in your project aren't committed, and each Unit starts from your last commit");
    expect(git(pd, ["worktree", "list", "--porcelain"])).toBe(before);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
  });

  test.skipIf(process.platform === "win32").each([
    "an absolute file link outside the project", "a relative file link outside the project",
  ] as const)("%s: prepare forks the Unit and hands its worktree the approval", (link) => {
    const pd = fixtureWithSource((code) => addOutsideLink(code, link));
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    expect(existsSync(wt(pd))).toBe(true);
    delegated(pd);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test.skipIf(process.platform === "win32").each([
    "an absolute file link outside the project", "a relative file link outside the project",
  ] as const)("%s: a kept worktree takes the plan approved again after main's code moved on", (link) => {
    const pd = fixtureWithSource((code) => addOutsideLink(code, link));
    const first = prepare(pd);
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
    git(pd, ["add", "src/alpha.ts"]);
    git(pd, ["commit", "-qm", "the person's change"]);
    approvePlan(pd, "alpha", "revised");
    const again = prepare(pd);
    expect(again.code, `${again.out}\n${again.err}`).toBe(0);
    expect(JSON.parse(again.out).units[0]).toMatchObject({ ok: true, retained: true, approval_transferred: true });
    expect(readFileSync(join(wt(pd), "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 2;\n");
    delegated(pd);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});
