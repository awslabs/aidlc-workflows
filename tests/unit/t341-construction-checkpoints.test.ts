// covers: function:checkpointPolicyEnabled, function:hostEnvelopeTurnText, function:resolveConstructionCheckpoint,
// function:verifyConstructionCheckpoint, function:approveConstructionCheckpoint,
// function:rejectConstructionCheckpoint, audit:GATE_APPROVED, audit:GATE_REJECTED
// covers: function:authorizedVerificationCommand, function:verificationCommandDetails, audit:VERIFICATION_COMMAND_RECORDED, subcommand:aidlc-state:set-construction-verification-command
// covers: function:recordProtectedHumanResponse, hook:aidlc-record-human-turn
// covers: audit:CHECKPOINT_VERIFICATION_RECORDED
// covers: function:readVerificationCommandFile
// covers: function:askConstructionCheckpoint, function:mintProtectedQuestion
// covers: function:withdrawProtectedQuestions, function:protectedTargetDigest, function:requireProtectedResponse

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, spyOn, test, setDefaultTimeout } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  approveConstructionCheckpoint,
  checkpointPolicyEnabled,
  loadConstructionEvidence,
  rejectConstructionCheckpoint,
  resolveConstructionCheckpoint,
  verifyConstructionCheckpoint,
  verificationTimeoutMs,
} from "../../dist/claude/.claude/tools/aidlc-construction-checkpoints.ts";
import {
  approvedConstructionUnits,
  authorizedVerificationCommand,
  verificationCommandRecovery,
  recordRelativeFileName,
  verificationCommandDetails,
  artifactFilename,
  auditBlockField,
  humanActedSinceGate,
  readProtectedQuestion,
  readProtectedResponse,
  writeProtectedResponse,
  mintProtectedQuestion,
  protectedQuestionRelativePath,
  protectedTargetDigest,
  requireProtectedResponse,
  readPlanApprovalChallenge,
  readPlanApprovalResponse,
  writePlanApprovalChallenge,
  writePlanApprovalResponse,
  planApprovalChallengeRelativePath,
  resolveSessionIdFromAncestry,
  type PlanApprovalRuntimeChallenge,
  findStageBySlug,
  latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents,
  writeSessionPidEntry,
  readUnitSourceManifest,
  reviewArtifactFingerprint,
  setField,
  unitMajorConstructionStageSlugs,
  workspaceSourceFingerprint,
  workspaceSourceListing,
  writeUnitSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupTestProject,
  AIDLC_SRC,
  createTestProject,
  resetAidlcEnv,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededAuditShard,
  seededStateFile,
  toPortablePath,
} from "../harness/fixtures.ts";
import { readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { OPEN_QUESTIONS_FIELD, turnQuestionFields } from "../../dist/claude/.claude/tools/aidlc-questions.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

const STAGES = [
  "functional-design", "nfr-requirements", "nfr-design",
  "infrastructure-design", "code-generation",
];

function state(autonomous = false, iteration = "unit-major"): string {
  return `# AI-DLC State Tracking

## Project Information
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Construction Checkpoints**: enabled
- **Construction Iteration**: ${iteration}
- **Construction Autonomy Mode**: ${autonomous ? "autonomous" : "gated"}
- **Review Override**: none
- **Change Control**: strict
- **Unit Ownership**: solo

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none

## Stage Progress
### CONSTRUCTION PHASE
- [x] functional-design — EXECUTE
- [-] nfr-requirements — EXECUTE
- [ ] nfr-design — EXECUTE
- [ ] infrastructure-design — EXECUTE
- [ ] code-generation — EXECUTE
- [ ] build-and-test — EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: nfr-requirements
- **Status**: Running
`;
}

function artifact(project: string, unit: string, slug: string, name?: string): string {
  return join(seededRecordDir(project), "construction", unit, slug,
    artifactFilename(name ?? findStageBySlug(slug)!.produces![0]));
}

function complete(project: string, unit: string): void {
  for (const slug of STAGES) {
    const definition = findStageBySlug(slug)!;
    const fingerprint = reviewArtifactFingerprint(project, definition, unit, { requireRequiredArtifacts: true });
    expect(fingerprint).not.toBeNull();
    appendAuditEntry("UNIT_COMPLETED", {
      Stage: slug, Unit: unit, Mode: "wave",
      "Run floor": latestMainWorkflowStageRunFloorForProject(project, slug, true, unit),
      "Artifact Fingerprint": fingerprint!,
    }, project);
  }
}

// `before` runs on the bare folder before anything the evidence is bound to is written.
function project(autonomous = false, iteration = "unit-major", before?: (dir: string) => void): string {
  const dir = createTestProject();
  projects.push(dir);
  before?.(dir);
  seedAidlcMemory(dir);
  writeFileSync(seededStateFile(dir), state(autonomous, iteration));
  seedBoltDag(dir, ["alpha", "beta"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  for (const unit of ["alpha", "beta"]) {
    writeFileSync(join(dir, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
    for (const slug of STAGES) {
      const definition = findStageBySlug(slug)!;
      const output = join(seededRecordDir(dir), "construction", unit, slug);
      mkdirSync(output, { recursive: true });
      for (const name of definition.produces ?? []) {
        writeFileSync(join(output, artifactFilename(name)), `# ${slug}: ${unit}: ${name}\n`);
      }
      if (definition.workspace_requires) {
        writeFileSync(join(output, "source-manifest.json"), JSON.stringify({
          stage: slug, unit, version: 1, writes: [{ path: `src/${unit}.ts` }],
        }));
      }
    }
  }
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, dir);
  if (autonomous) appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, dir);
  complete(dir, "alpha");
  complete(dir, "beta");
  return dir;
}

function human(project: string, kind: "unit" | "skeleton" = "unit", prompt = "Approve"): void {
  const asked = cli(project, "bolt", ["checkpoint", "--action", "ask", "--unit", "alpha", "--kind", kind, "--session", "t341-checkpoint"]);
  expect(asked.code, asked.out).toBe(0);
  submitCommandChoice(project, "t341-checkpoint", prompt);
}

function writeCheck(project: string, body: string): string {
  // An actual project command, invoked through the platform's native shell.
  // The script lives in the framework record so changing test behavior does
  // not itself change the Unit's claimed application source.
  // A space makes shell quoting necessary on every test host.
  const script = join(seededRecordDir(project), "checkpoint check.cjs");
  writeFileSync(script, body);
  const quote = (value: string): string => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(script)}`;
}

function cli(project: string, tool: string, args: string[], env = process.env) {
  const result = childProcess.spawnSync(process.execPath, [
    join(AIDLC_SRC, `tools/aidlc-${tool}.ts`), ...args, "--project-dir", project,
  ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

function submitCommandChoice(project: string, session: string, prompt: string, env = process.env): void {
  const submitted = childProcess.spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8", cwd: project,
    env: { ...env, AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project },
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(submitted.status, `${submitted.stdout}${submitted.stderr}`).toBe(0);
}

function recordCommand(project: string, command: string): string {
  if (authorizedVerificationCommand(project, readFileSync(seededStateFile(project), "utf-8"))?.command === command) return "";
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command, "--session", "t341-command"];
  for (const args of [
    ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"],
    ["answer", ...identity, "--details", "Approve"],
  ]) {
    const result = cli(project, "log", args, { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    expect(result.code, result.out).toBe(0);
    if (args[0] === "decision") submitCommandChoice(project, "t341-command", "Approve");
  }
  const result = cli(project, "state", ["set-construction-verification-command", command]);
  expect(result.code, result.out).toBe(0);
  return result.out;
}

async function pass(project: string, kind: "unit" | "skeleton" = "unit", unit = "alpha") {
  const command = writeCheck(project,
    "const fs = require('node:fs');\n" +
    "if (!fs.readFileSync('src/alpha.ts', 'utf8').includes('alpha')) process.exit(3);\n" +
    "console.log('integrated check passed');\n");
  recordCommand(project, command);
  const result = await verifyConstructionCheckpoint(project, unit, kind);
  expect(result.errors).toEqual([]);
  expect(result.verified, JSON.stringify(result.verification)).toBe(true);
  return result;
}

function approvals(project: string) {
  return readAuditShardEvents(project).filter((row) => row.event === "GATE_APPROVED");
}

// Audit rows keep whole seconds, so rows written in one second have no order between them (in two copies of the
// project, or a reply and the decision that used it); the next step waits for a later second.
function afterSecondOf(timestamp: string): void {
  while (new Date().toISOString().replace(/\.\d{3}Z$/, "Z") <= timestamp) Bun.sleepSync(50);
}

describe("t341 Construction checkpoint verification and evidence", () => {
  test("verification budgets are finite and retain the thirty-minute default", () => {
    expect(verificationTimeoutMs()).toBe(1_800_000);
    expect(verificationTimeoutMs(2_147_483_647)).toBe(2_147_483_647);
    for (const value of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
      expect(() => verificationTimeoutMs(value)).toThrow("--timeout-ms");
    }
  });

  test("timeout retires a shell, runner and writing descendant before returning", async () => {
    const dir = project();
    const heartbeat = join(seededRecordDir(dir), "timeout-heartbeat.txt");
    const sentinel = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const leaf = `const fs = require('node:fs'); setInterval(() => fs.appendFileSync(${JSON.stringify(heartbeat)}, 'tick\\n'), 20);`;
    const command = writeCheck(dir, `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], {stdio: 'inherit'}); setInterval(() => {}, 1000);`);
    // A trailing builtin keeps Bash alive instead of replacing it with the runner.
    recordCommand(dir, process.platform === "win32" ? command : `${command}; :`);
    try {
      const run = cli(dir, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "verify", "--timeout-ms", "1000"]);
      expect(run.code, run.out).toBe(1);
      const failed = JSON.parse(run.out);
      expect(failed.verified).toBe(false);
      expect(failed.verification!.error).toContain("timed out after 1000 ms");
      expect(failed.verification!.error).toMatch(/cleanup (completed|incomplete)/);
      const output = readFileSync(heartbeat, "utf8");
      expect(output.length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(readFileSync(heartbeat, "utf8")).toBe(output);
      expect(sentinel.exitCode).toBe(null);
      expect(() => process.kill(sentinel.pid!, 0)).not.toThrow();
      expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint")).toThrow("Verify");
    } finally {
      sentinel.kill("SIGKILL");
    }
  });

  test.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL", "SIGKILL-after-SIGTERM"] as const)(
    "%s retires the owned group when verification is stopped", async (stop) => {
      const signal = stop === "SIGKILL-after-SIGTERM" ? "SIGKILL" : stop;
      const dir = project();
      const root = seededRecordDir(dir);
      const heartbeat = join(root, "signal-heartbeat.txt");
      const received = join(root, "received-signal.txt");
      const pids = join(root, "signal-pids.txt");
      const leaf = `const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
        for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {
          fs.appendFileSync(${JSON.stringify(received)}, sig + '\\n'); if (${stop !== "SIGKILL-after-SIGTERM"}) process.exit(0);
        });
        setInterval(() => fs.appendFileSync(${JSON.stringify(heartbeat)}, 'tick\\n'), 20);`;
      const command = writeCheck(dir, `const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
        for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {});
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], {stdio: 'inherit'});
        setInterval(() => {}, 1000);`);
      recordCommand(dir, `${command}; :`);
      const sentinel = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const verifier = childProcess.spawn(process.execPath, [join(AIDLC_SRC, "tools/aidlc-bolt.ts"),
        "checkpoint", "--unit", "alpha", "--action", "verify", "--timeout-ms", "10000", "--project-dir", dir],
        { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      verifier.stdout!.on("data", (bytes) => { output += bytes.toString(); });
      verifier.stderr!.on("data", (bytes) => { output += bytes.toString(); });
      const finished = new Promise<number | null>((resolve) => verifier.on("close", resolve));
      let ceiling: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(heartbeat) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(fs.existsSync(heartbeat)).toBe(true);
        // TERM/KILL model a harness stopping its group; INT/HUP target the verifier itself.
        if (stop === "SIGKILL-after-SIGTERM") {
          process.kill(-verifier.pid!, "SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        process.kill((signal === "SIGTERM" || signal === "SIGKILL") ? -verifier.pid! : verifier.pid!, signal);
        const code = await Promise.race([finished, new Promise<never>((_, reject) => {
          ceiling = setTimeout(() => reject(new Error("interrupted verifier did not return")), 5000);
        })]);
        if (signal === "SIGKILL") {
          expect(code).toBe(null);
          expect(verifier.signalCode).toBe("SIGKILL");
        } else {
          expect(code, output).toBe(1);
          expect(readFileSync(received, "utf8")).toContain(signal);
        }
        const failed = resolveConstructionCheckpoint(dir, "alpha", "unit");
        expect(failed.verified).toBe(false);
        if (signal === "SIGKILL") expect(failed.verification!.finished_at).toBe(null);
        else expect(failed.verification!.error).toContain(`interrupted by ${signal}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const before = readFileSync(heartbeat, "utf8");
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(readFileSync(heartbeat, "utf8")).toBe(before);
        expect(sentinel.exitCode).toBe(null);
        expect(() => process.kill(sentinel.pid!, 0)).not.toThrow();
      } finally {
        if (ceiling !== undefined) clearTimeout(ceiling);
        sentinel.kill("SIGKILL");
        try { process.kill(-verifier.pid!, "SIGKILL"); } catch { /* already closed */ }
        if (fs.existsSync(pids)) for (const pid of readFileSync(pids, "utf8").trim().split("\n")) {
          try { process.kill(Number(pid), "SIGKILL"); } catch { /* already retired */ }
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")("cleanup failure is explicit and cannot verify the checkpoint", async () => {
    const dir = project();
    recordCommand(dir, "while :; do :; done");
    const kill = process.kill.bind(process);
    const denied = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0) throw Object.assign(new Error("group termination denied"), { code: "EPERM" });
      return kill(pid, signal);
    });
    try {
      const failed = await verifyConstructionCheckpoint(dir, "alpha", "unit", { timeoutMs: 500 });
      expect(failed.verified).toBe(false);
      expect(failed.verification!.error).toContain("Process cleanup incomplete");
      expect(failed.verification!.error).toContain("group termination denied");
    } finally {
      denied.mockRestore();
    }
  });

  test("the timeout override permits an approved check to finish", async () => {
    const dir = project();
    recordCommand(dir, writeCheck(dir, "setTimeout(() => console.log('finished'), 200);"));
    const invalid = cli(dir, "bolt", ["checkpoint", "--unit", "alpha", "--action", "status", "--timeout-ms", "1500"]);
    expect(invalid.code).not.toBe(0);
    expect(invalid.out).toContain("goes with --action verify");
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const listeners = signals.map((signal) => process.listenerCount(signal));
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit", { timeoutMs: 1500 });
    expect(signals.map((signal) => process.listenerCount(signal))).toEqual(listeners);
    expect(result.verified).toBe(true);
    expect(result.verification!.stdout_tail).toContain("finished");
  });

  test("routing evidence cannot carry approval across a different state or intent record", async () => {
    const dir = project();
    await pass(dir, "skeleton");
    human(dir, "skeleton");
    expect(approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint").approved).toBe(true);
    const evidence = loadConstructionEvidence(dir);
    expect(approvedConstructionUnits(dir, evidence.state, evidence).has("alpha")).toBe(true);

    const other = project();
    expect(resolveConstructionCheckpoint(other, "alpha", "skeleton", evidence.state, evidence).approved).toBe(false);
    expect(approvedConstructionUnits(other, evidence.state, evidence).has("alpha")).toBe(false);

    writeFileSync(join(dir, "src", "alpha.ts"), "export const alpha = 2;\n");
    const changedState = setField(evidence.state, "Current Stage", "code-generation");
    writeFileSync(seededStateFile(dir), changedState);
    expect(resolveConstructionCheckpoint(dir, "alpha", "skeleton", undefined, evidence).approved).toBe(false);
    expect(approvedConstructionUnits(dir, changedState, evidence).has("alpha")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("refreshing unchanged completion evidence or rerunning the same check preserves approval", async () => {
    const dir = project();
    await pass(dir);
    human(dir);
    const approved = approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint");
    complete(dir, "alpha");
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    const repeated = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(repeated.fingerprint).toBe(approved.fingerprint);
    expect(repeated.approved).toBe(true);
    // A new command keeps the approval given under the earlier one.
    recordCommand(dir, "exit 0");
    const kept = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(kept.verified).toBe(true);
    expect(kept.approved).toBe(true);
    // Checking the Unit again with the new command asks for its approval again.
    const differentCheck = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(differentCheck.verified).toBe(true);
    expect(differentCheck.approved).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("revoking autonomy preserves completed approvals and restores future human gates", async () => {
    const dir = project(true);
    await pass(dir, "unit", "alpha");
    expect(approveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    const count = approvals(dir).length;
    expect(approveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    expect(approvals(dir)).toHaveLength(count);
    writeFileSync(seededStateFile(dir), setField(readFileSync(seededStateFile(dir), "utf-8"), "Construction Autonomy Mode", "gated"));
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "gated" }, dir);
    const previous = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(previous.approved).toBe(true);
    expect(resolveConstructionCheckpoint(dir, "beta", "unit").human_required).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("exact policy opt-in, authoritative Unit, and complete in-scope stage set", async () => {
    expect(checkpointPolicyEnabled("")).toBe(false);
    expect(checkpointPolicyEnabled("- **Scope**: feature\n- **Construction Checkpoints**: enabled")).toBe(true);
    // A plan whose Construction writes no workspace code has no checkpoint:
    // infra builds its IaC in Code Generation, so here the plan skips it.
    expect(checkpointPolicyEnabled(
      "- **Scope**: infra\n- **Construction Checkpoints**: enabled\n\n## Stage Progress\n### CONSTRUCTION PHASE\n" +
        "- [ ] nfr-requirements — EXECUTE\n- [ ] code-generation — SKIP\n- [ ] build-and-test — SKIP\n",
    )).toBe(false);
    expect(checkpointPolicyEnabled("- **Construction Checkpoints**: enabled-ish")).toBe(false);
    const dir = project();
    const resolved = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(resolved.stages).toEqual(STAGES);
    expect(resolved.stages).toEqual(unitMajorConstructionStageSlugs("feature", state(), true));
    expect(resolved.ready, resolved.errors.join("\n")).toBe(true);
    expect(resolved.verified).toBe(false);
    expect(resolved.approved).toBe(false);
    for (const unit of ["missing", "Alpha", "alpha ", "../alpha"]) {
      expect(() => resolveConstructionCheckpoint(dir, unit, "unit")).toThrow();
      await expect(verifyConstructionCheckpoint(dir, unit, "unit")).rejects.toThrow();
    }
    writeFileSync(seededStateFile(dir), state().replace("- **Construction Checkpoints**: enabled\n", ""));
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").enabled).toBe(false);
    await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow("not ready");
  });

  test("persists bounded diagnostics and full output digests, and a failed check revokes approval", async () => {
    const dir = project();
    const verified = await pass(dir);
    const rawProof = readFileSync(verified.proof_path, "utf-8");
    const proof = JSON.parse(rawProof);
    const output = "integrated check passed\n";
    expect(proof.version).toBe(4);
    expect(proof).not.toHaveProperty("command");
    expect(proof.command_sha256).toBe(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))!.sha256);
    expect(proof.command_label).toBe(verified.verification_command);
    expect(proof.exit_code).toBe(0);
    expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update(output).digest("hex"));
    expect(verified.verification!.stdout_bytes).toBe(Buffer.byteLength(output));
    expect(verified.verification!.stderr_bytes).toBe(0);
    expect(verified.verification!.stderr_sha256).toBe(createHash("sha256").update("").digest("hex"));
    expect(verified.verification!.stdout_tail).toBe(output);
    expect(verified.verification!.stderr_tail).toBe("");
    // The returned path can mix native and portable separators on Windows.
    expect(normalize(verified.proof_path)).toBe(join(seededRecordDir(dir), ".aidlc-construction-checkpoints", "alpha", "unit.json"));
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    const marker = `FAILURE_MARKER_${randomUUID()}`;
    const diagnostic = "discarded output prefix\n" + "x".repeat(10 * 1024) + `\x1b[31m${marker}\n`;
    recordCommand(dir, writeCheck(dir,
      `process.stdout.write(${JSON.stringify(diagnostic)});\n` +
      `process.stderr.write(${JSON.stringify(diagnostic)}); process.exitCode = 7;\n`));
    const failed = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(failed.verified).toBe(false);
    expect(failed.approved).toBe(false);
    expect(failed.verification!.exit_code).toBe(7);
    expect(failed.verification!.stdout_bytes).toBe(Buffer.byteLength(diagnostic));
    expect(failed.verification!.stderr_bytes).toBe(Buffer.byteLength(diagnostic));
    expect(failed.verification!.stdout_sha256).toBe(createHash("sha256").update(diagnostic).digest("hex"));
    expect(failed.verification!.stderr_sha256).toBe(failed.verification!.stdout_sha256);
    for (const tail of [failed.verification!.stdout_tail, failed.verification!.stderr_tail]) {
      expect(tail.length).toBeLessThanOrEqual(2048);
      expect(tail).toBe("x".repeat(2048 - marker.length - 6) + `\ufffd[31m${marker}\n`);
      expect(tail).not.toContain("\x1b");
    }
    expect(failed.verification!.stderr_tail).toContain(marker);
    const status = cli(dir, "bolt", ["checkpoint", "--action", "status", "--unit", "alpha", "--kind", "unit"]);
    expect(status.code, status.out).toBe(0);
    expect(JSON.parse(status.out).verification.stderr_tail).toBe(failed.verification!.stderr_tail);
    expect(readFileSync(failed.proof_path, "utf-8")).not.toContain("discarded output prefix");
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint")).toThrow("did not pass, so alpha is not approved yet");
    for (const cmd of ["", " \n\t", "a".repeat(1025), "echo\0bad"]) {
      expect(() => verificationCommandDetails(cmd)).toThrow("nonblank");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each([1, 2, 3])("legacy v%i proofs revoke verification and prior approval without throwing", async (version) => {
    const dir = project();
    const verified = await pass(dir);
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    const proof = { ...verified.verification!, version, stdout_tail: undefined, stderr_tail: undefined };
    writeFileSync(verified.proof_path, JSON.stringify(proof));
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(current.ready).toBe(true);
    expect(current.verified).toBe(false);
    expect(current.approved).toBe(false);
    expect(current.verification).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("missing, non-string, and oversized proof tails invalidate verification", async () => {
    const dir = project();
    const verified = await pass(dir);
    for (const field of ["stdout_tail", "stderr_tail"]) {
      for (const value of [undefined, null, "x".repeat(2049)]) {
        writeFileSync(verified.proof_path, JSON.stringify({ ...verified.verification!, [field]: value }));
        const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
        expect(current.verified).toBe(false);
        expect(current.verification).toBeNull();
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("output summaries bind captured bytes without lossy UTF-8 decoding", async () => {
    const dir = project();
    const stdout = Buffer.from([0x61, 0xc3, 0xa9, 0xff, 0x00, 0x09, 0x0d, 0x7f, 0xc2, 0x85, 0x0a]);
    const stderr = Buffer.from([0xfe, 0x0a]);
    recordCommand(dir, writeCheck(dir,
      `process.stdout.write(Buffer.from(${JSON.stringify([...stdout])}));\n` +
      `process.stderr.write(Buffer.from(${JSON.stringify([...stderr])}));\n`));
    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    expect(verified.verification!.stdout_bytes).toBe(stdout.length);
    expect(verified.verification!.stderr_bytes).toBe(stderr.length);
    expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update(stdout).digest("hex"));
    expect(verified.verification!.stderr_sha256).toBe(createHash("sha256").update(stderr).digest("hex"));
    expect(verified.verification!.stdout_tail).toBe("aé\ufffd\ufffd\t\ufffd\ufffd\ufffd\n");
    expect(verified.verification!.stderr_tail).toBe("\ufffd\n");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("tails truncate bytes at UTF-8 boundaries while preserving complete multibyte output", async () => {
    const dir = project();
    const stdoutSuffix = "é".repeat(1022) + "\n";
    const stdout = "\u{1f642}" + stdoutSuffix;
    const stderr = "€" + "x".repeat(2045);
    recordCommand(dir, writeCheck(dir,
      `process.stdout.write(${JSON.stringify(stdout)});\n` +
      `process.stderr.write(${JSON.stringify(stderr)});\n`));
    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    expect(verified.verification!.stdout_tail).toBe(stdoutSuffix);
    expect(verified.verification!.stderr_tail).toBe(stderr);
    expect(verified.verification!.stdout_bytes).toBe(Buffer.byteLength(stdout));
    expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update(stdout).digest("hex"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.skipIf(process.platform === "win32" || !fs.existsSync("/bin/bash"))(
    "Bash project checks verify, while a failed pipeline revokes prior approval",
    async () => {
      const dir = project();
      const command = 'set -o pipefail; checks=(src/alpha.ts); ' +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Bash expands the array in the project check.
        '[[ -f "${checks[0]}" ]] && cat <(printf "%s\\n" "bash check passed")';
      recordCommand(dir, command);
      const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
      expect(verified.verified).toBe(true);
      expect(verified.approved).toBe(false);
      expect(verified.verification!.command_sha256).toBe(createHash("sha256").update(command).digest("hex"));
      expect(verified.verification!.exit_code).toBe(0);
      expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update("bash check passed\n").digest("hex"));
      expect(verified.verification!.stdout_bytes).toBe(Buffer.byteLength("bash check passed\n"));
      expect(verified.verification!.stderr_bytes).toBe(0);
      expect(verified.verification!.evidence_unchanged).toBe(true);
      human(dir);
      expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
      recordCommand(dir, "set -o pipefail; false | true");
      const failed = await verifyConstructionCheckpoint(dir, "alpha", "unit");
      expect(failed.verification!.exit_code).toBe(1);
      expect(failed.verification!.evidence_unchanged).toBe(true);
      expect(failed.verified).toBe(false);
      expect(failed.approved).toBe(false);
      expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint")).toThrow("did not pass, so alpha is not approved yet");
      expect(approvals(dir)).toHaveLength(1);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  );

  test.skipIf(process.platform === "win32")("falls back to sh when Bash is absent", async () => {
    const dir = project();
    const existsSync = fs.existsSync;
    const bashAbsent = spyOn(fs, "existsSync").mockImplementation((path) =>
      path === "/bin/bash" ? false : existsSync(path));
    const spawn = spyOn(childProcess, "spawn");
    try {
      const command = 'test -f src/alpha.ts && printf "%s\\n" "POSIX fallback passed"';
      recordCommand(dir, command);
      const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
      expect(spawn).toHaveBeenCalledWith("/bin/sh", ["-c", expect.any(String), "aidlc-check", "/bin/sh", "-c", command], expect.objectContaining({ cwd: dir }));
      expect(verified.verified).toBe(true);
      expect(verified.approved).toBe(false);
      expect(verified.verification!.exit_code).toBe(0);
      expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update("POSIX fallback passed\n").digest("hex"));
      expect(verified.verification!.stdout_bytes).toBe(Buffer.byteLength("POSIX fallback passed\n"));
      expect(verified.verification!.evidence_unchanged).toBe(true);
    } finally {
      spawn.mockRestore();
      bashAbsent.mockRestore();
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an edit during an otherwise passing check cannot mint a verification", async () => {
    const dir = project();
    const command = writeCheck(dir,
      "require('node:fs').appendFileSync('src/alpha.ts', '// changed during verification\\n');\n");
    recordCommand(dir, command);
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(result.verification!.exit_code).toBe(0);
    expect(result.verification!.evidence_unchanged).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.approved).toBe(false);
    // It ran twice and changed the files both times; the proof says what to do.
    const receipts = readAuditShardEvents(dir).filter((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED");
    expect(receipts.map((row) => auditBlockField(row.block, "Verified"))).toEqual(["false", "false"]);
    expect(result.verification!.error).toBe(
      "The check changed this Unit's files each time it ran, so no one version of them passed. " +
        "Use a check that leaves the files as they are, then verify again.",
    );
    // The step it names works: a check that leaves the files alone verifies.
    expect((await pass(dir)).verified).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an approved Unit keeps its approval when the person approves a new command, and the next Unit is checked with it", async () => {
    const dir = project();
    await pass(dir);
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    const newCommand = `${writeCheck(dir, "console.log('new check passed');\n")} --new`;
    const setter = JSON.parse(recordCommand(dir, newCommand).trim().split("\n").at(-1)!);
    expect(setter.notice).toBe(`Using \`${newCommand}\` from here on.`);
    const kept = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(kept.approved).toBe(true);
    expect(kept.verified).toBe(true);
    const next = await verifyConstructionCheckpoint(dir, "beta", "unit");
    expect(next.verified, JSON.stringify(next.verification)).toBe(true);
    expect(next.verification!.command_sha256).toBe(verificationCommandDetails(newCommand).sha256);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a check that formats the Unit's files once verifies on its second run", async () => {
    const dir = project();
    recordCommand(dir, writeCheck(dir,
      "const fs = require('node:fs');\n" +
      "const text = fs.readFileSync('src/alpha.ts', 'utf8');\n" +
      "if (!text.includes('// formatted')) fs.writeFileSync('src/alpha.ts', text + '// formatted\\n');\n" +
      "console.log('formatted and checked');\n"));
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(result.verified, JSON.stringify(result.verification)).toBe(true);
    expect(result.verification!.evidence_unchanged).toBe(true);
    expect(result.verification!.error).toBeNull();
    expect(readFileSync(join(dir, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 1;\n// formatted\n");
    const receipts = readAuditShardEvents(dir).filter((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED");
    expect(receipts.map((row) => auditBlockField(row.block, "Verified"))).toEqual(["false", "true"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a fixer that fails once it fixed the Unit's files verifies on its second run", async () => {
    const dir = project();
    recordCommand(dir, writeCheck(dir,
      "const fs = require('node:fs');\n" +
      "const text = fs.readFileSync('src/alpha.ts', 'utf8');\n" +
      "if (!text.includes('// fixed')) { fs.writeFileSync('src/alpha.ts', text + '// fixed\\n'); process.exit(1); }\n" +
      "console.log('clean');\n"));
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(result.verified, JSON.stringify(result.verification)).toBe(true);
    expect(result.verification!.exit_code).toBe(0);
    const receipts = readAuditShardEvents(dir).filter((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED");
    expect(receipts.map((row) => auditBlockField(row.block, "Verified"))).toEqual(["false", "true"]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a fixer that changes the Unit's files and fails on both runs names the step that works", async () => {
    const dir = project();
    recordCommand(dir, writeCheck(dir,
      "require('node:fs').appendFileSync('src/alpha.ts', '// touched\\n');\n" +
      "process.exit(1);\n"));
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(result.verified).toBe(false);
    expect(result.verification!.exit_code).toBe(1);
    expect(result.verification!.error).toBe(
      "The check changed this Unit's files each time it ran, so no one version of them passed. " +
        "Use a check that leaves the files as they are, then verify again.",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a passing check that prints more than a megabyte still verifies", async () => {
    const dir = project();
    const size = 3 * 1024 * 1024;
    recordCommand(dir, writeCheck(dir,
      `process.stdout.write('a'.repeat(${size}) + '\\nverbose suite passed\\n');\n` +
      `process.stderr.write('w'.repeat(${size}));\n`));
    const result = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(result.verified, JSON.stringify({ ...result.verification })).toBe(true);
    const expected = `${"a".repeat(size)}\nverbose suite passed\n`;
    expect(result.verification!.exit_code).toBe(0);
    expect(result.verification!.error).toBeNull();
    expect(result.verification!.stdout_bytes).toBe(Buffer.byteLength(expected));
    expect(result.verification!.stdout_sha256).toBe(createHash("sha256").update(expected).digest("hex"));
    expect(result.verification!.stdout_tail.endsWith("verbose suite passed\n")).toBe(true);
    expect(result.verification!.stdout_tail.length).toBe(2048);
    expect(result.verification!.stderr_bytes).toBe(size);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("stage artifacts, claimed source, and manifest edits invalidate verification", async () => {
    const dir = project();
    await pass(dir);
    const path = artifact(dir, "alpha", "functional-design");
    const original = readFileSync(path, "utf-8");
    writeFileSync(path, `${original}\nChanged requirement\n`);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    // A document changed after its stage completed is checked again as it is
    // now, and the person is asked about it (t-checkpoint-wave-edit).
    expect((await verifyConstructionCheckpoint(dir, "alpha", "unit"))).toMatchObject({ verified: true, approved: false });
    writeFileSync(path, original);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    await pass(dir);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(true);
    writeFileSync(join(dir, "src", "alpha.ts"), "export const alpha = 2;\n");
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    await pass(dir);
    const manifest = join(seededRecordDir(dir), "construction", "alpha", "code-generation", "source-manifest.json");
    writeFileSync(manifest, `${readFileSync(manifest, "utf-8")}\n`);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("missing outputs, missing completion, and unbindable source fail closed", async () => {
    const dir = project();
    rmSync(artifact(dir, "alpha", "nfr-design"));
    const missing = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(missing.ready).toBe(false);
    expect(missing.errors.join("\n")).toContain("required outputs");
    await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow("not ready");
    const other = project();
    appendAuditEntry("UNIT_STARTED", {
      Stage: "functional-design", Unit: "alpha",
      "Run floor": latestMainWorkflowStageRunFloorForProject(other, "functional-design", true, "alpha"),
    }, other);
    expect(resolveConstructionCheckpoint(other, "alpha", "unit").ready).toBe(false);
    const unbound = project();
    rmSync(join(seededRecordDir(unbound), "construction", "alpha", "code-generation", "source-manifest.json"));
    expect(resolveConstructionCheckpoint(unbound, "alpha", "unit").errors.join("\n")).toContain("source manifest");
  });
});

describe("t341 tool-owned checkpoint verification receipts", () => {
  test("a hand-written v4 proof cannot approve a checkpoint without its verifier receipt", async () => {
    const dir = project();
    recordCommand(dir, "exit 0");
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    const emptyDigest = createHash("sha256").update("").digest("hex");
    const timestamp = new Date().toISOString();
    mkdirSync(join(seededRecordDir(dir), ".aidlc-construction-checkpoints", "alpha"), { recursive: true });
    writeFileSync(current.proof_path, JSON.stringify({
      version: 4, id: randomUUID(), kind: "unit", unit: "alpha", fingerprint: current.fingerprint,
      command_sha256: verificationCommandDetails("exit 0").sha256, command_label: "exit 0",
      started_at: timestamp, finished_at: timestamp, exit_code: 0, signal: null,
      stdout_bytes: 0, stderr_bytes: 0, stdout_sha256: emptyDigest, stderr_sha256: emptyDigest,
      stdout_tail: "", stderr_tail: "",
      error: null, evidence_unchanged: true, verified: true,
    }));
    const forged = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(forged.ready).toBe(true);
    expect(forged.verification?.verified).toBe(true);
    expect(forged.verified).toBe(false);
    expect(forged.approved).toBe(false);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint"))
      .toThrow("CHECKPOINT_VERIFICATION_RECORDED");
    expect(approvals(dir)).toEqual([]);

    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    const receipt = readAuditShardEvents(dir).find((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED")!;
    for (const [key, value] of Object.entries({
      Unit: "alpha", Kind: "unit", Stage: "code-generation", Stages: STAGES.join(", "),
      "Verification Id": verified.verification!.id, Fingerprint: verified.fingerprint,
      "Command SHA-256": verificationCommandDetails("exit 0").sha256,
      "Exit Code": "0", Verified: "true", "Run floor": verified.run_floor,
    })) expect(auditBlockField(receipt.block, key)).toBe(value);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(true);
    human(dir);
    const approved = approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint");
    expect(approved.approved).toBe(true);
    expect(auditBlockField(approvals(dir).at(-1)!.block, "Verification Id")).toBe(verified.verification!.id);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the latest receipt must authorize this proof id, not a previous successful proof", async () => {
    const dir = project();
    const verified = await pass(dir);
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    appendAuditEntry("CHECKPOINT_VERIFICATION_RECORDED", {
      Unit: "alpha", Kind: "unit", Stage: "code-generation", Stages: STAGES.join(", "),
      "Verification Id": randomUUID(), Fingerprint: verified.fingerprint,
      "Command SHA-256": verified.verification!.command_sha256,
      "Exit Code": "0", Verified: "true", "Run floor": verified.run_floor,
    }, dir);
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(current.verified).toBe(false);
    expect(current.approved).toBe(false);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint"))
      .toThrow("CHECKPOINT_VERIFICATION_RECORDED");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a failed verifier receipt cannot be upgraded by editing its proof JSON", async () => {
    const dir = project();
    recordCommand(dir, "exit 7");
    const failed = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(failed.verified).toBe(false);
    const receipt = readAuditShardEvents(dir).find((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED")!;
    expect(auditBlockField(receipt.block, "Verification Id")).toBe(failed.verification!.id);
    expect(auditBlockField(receipt.block, "Exit Code")).toBe("7");
    expect(auditBlockField(receipt.block, "Verified")).toBe("false");
    writeFileSync(failed.proof_path, JSON.stringify({ ...failed.verification!, exit_code: 0, verified: true }));
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint"))
      .toThrow("did not pass, so alpha is not approved yet");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a proof written before an audit append failure remains unverified", async () => {
    const dir = project();
    const previous = await pass(dir);
    const shard = readAuditShardEvents(dir)[0].shard;
    const originalOpen = fs.openSync;
    const failedAppend = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (path === shard && typeof flags === "number" && (flags & fs.constants.O_APPEND) !== 0) {
        throw Object.assign(new Error("Audit shard is not writable"), { code: "EACCES" });
      }
      return originalOpen(path, flags, mode);
    });
    try {
      await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow("Audit shard is not writable");
    } finally {
      failedAppend.mockRestore();
    }
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(current.verification!.id).not.toBe(previous.verification!.id);
    expect(current.verification!.verified).toBe(true);
    expect(current.verified).toBe(false);
    expect(current.approved).toBe(false);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint"))
      .toThrow("CHECKPOINT_VERIFICATION_RECORDED");
    expect((await verifyConstructionCheckpoint(dir, "alpha", "unit")).verified).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a prior-attempt receipt cannot authorize a proof after a stage jump", async () => {
    const dir = project();
    const verified = await pass(dir);
    appendAuditEntry("STAGE_JUMPED", { Stage: "code-generation" }, dir);
    complete(dir, "alpha");
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(current.ready).toBe(true);
    expect(current.run_floor).not.toBe(verified.run_floor);
    expect(current.verified).toBe(false);
    expect(current.approved).toBe(false);
    // Even replacing the proof's fingerprint cannot move its receipt to this attempt.
    writeFileSync(current.proof_path, JSON.stringify({ ...verified.verification!, fingerprint: current.fingerprint }));
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint"))
      .toThrow("CHECKPOINT_VERIFICATION_RECORDED");
    expect((await verifyConstructionCheckpoint(dir, "alpha", "unit")).verified).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("public audit append cannot mint a verifier receipt", () => {
    const dir = project();
    const refused = cli(dir, "audit", ["append", "CHECKPOINT_VERIFICATION_RECORDED", "--field", "Verified=true"]);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("reserved");
    expect(readAuditShardEvents(dir).some((row) => row.event === "CHECKPOINT_VERIFICATION_RECORDED")).toBe(false);
  });
});

describe("t341 verification command consent", () => {
  test("command files cross the shell boundary without evaluating repo-derived text", () => {
    const dir = project();
    const marker = join(dir, "backtick-marker");
    const marker2 = join(dir, "substitution-marker");
    const command = `echo \`touch ${marker}\` $(touch ${marker2}) 'q' "dq" ; | >`;
    writeFileSync(join(seededRecordDir(dir), "verification-command.txt"), `  ${command}\n`);
    const shellCli = (tool: string, args: string) => {
      const result = childProcess.spawnSync(
        `"${process.execPath}" "${join(AIDLC_SRC, `tools/aidlc-${tool}.ts`)}" ${args} --project-dir "${dir}"`,
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", shell: true },
      );
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    };
    const identity = '--stage code-generation --checkpoint verification-command --command-file verification-command.txt --session t341-command-file';
    shellCli("log", `decision ${identity} --decision "Use this command?" --options "Approve,Request Changes"`);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(marker2)).toBe(false);
    submitCommandChoice(dir, "t341-command-file", "Approve");
    shellCli("log", `answer ${identity} --details Approve`);
    shellCli("state", "set-construction-verification-command --command-file verification-command.txt");
    const authorization = authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))!;
    expect(authorization.command).toBe(command);
    expect(authorization.sha256).toBe(createHash("sha256").update(command).digest("hex"));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(marker2)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a command with dollar signs replaces an earlier command byte for byte", () => {
    const dir = project();
    const stateFile = seededStateFile(dir);
    // An earlier command is on record, so the setter replaces the line instead of adding it.
    const earlier = "- **Construction Verification Command**: exit 0";
    writeFileSync(stateFile, readFileSync(stateFile, "utf-8").replace("- **Unit Ownership**: solo", `- **Unit Ownership**: solo\n${earlier}`));
    expect(readFileSync(stateFile, "utf-8")).toContain(earlier);
    const command = "printf '%s' \"$1\" \"$&\" \"$`\" \"$'\" $$ $(true)";
    writeFileSync(join(seededRecordDir(dir), "verification-command.txt"), `${command}\n`);
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command-file", "verification-command.txt", "--session", "t341-dollar-command"];
    const decided = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
    expect(decided.code, decided.out).toBe(0);
    submitCommandChoice(dir, "t341-dollar-command", "Approve");
    const answered = cli(dir, "log", ["answer", ...identity, "--details", "Approve"]);
    expect(answered.code, answered.out).toBe(0);

    const recorded = cli(dir, "state", ["set-construction-verification-command", "--command-file", "verification-command.txt"]);
    expect(recorded.code, recorded.out).toBe(0);

    const authorization = authorizedVerificationCommand(dir, readFileSync(stateFile, "utf-8"))!;
    expect(authorization.command).toBe(command);
    expect(authorization.sha256).toBe(createHash("sha256").update(command).digest("hex"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a trailing file newline has the same authorization as a direct command", () => {
    const dir = project();
    writeFileSync(join(seededRecordDir(dir), "verification-command.txt"), "bun test\n");
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command-file"];
    const decision = cli(dir, "log", ["decision", ...identity, "--command", "bun test", "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
    expect(decision.code, decision.out).toBe(0);
    submitCommandChoice(dir, "t341-command-file", "Approve");
    const answer = cli(dir, "log", ["answer", ...identity, "--command-file", "verification-command.txt", "--details", "Approve"]);
    expect(answer.code, answer.out).toBe(0);
    const setter = cli(dir, "state", ["set-construction-verification-command", "--command-file", "verification-command.txt"]);
    expect(setter.code, setter.out).toBe(0);
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))).toEqual(verificationCommandDetails("bun test"));
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("decision and answer require exactly one command transport; the setter rejects mixed or missing input", () => {
    const dir = project();
    writeFileSync(join(seededRecordDir(dir), "verification-command.txt"), "bun test\n");
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command-file"];
    for (const transport of [[], ["--command", "bun test", "--command-file", "verification-command.txt"]]) {
      for (const action of [["decision", "--decision", "Use this command?", "--options", "Approve,Request Changes"], ["answer", "--details", "Approve"]]) {
        const refused = cli(dir, "log", [...action, ...identity, ...transport]);
        expect(refused.code).not.toBe(0);
        expect(refused.out).toContain("exactly one of --command or --command-file");
      }
    }
    for (const args of [[], ["--command-file"], ["bun test", "--command-file", "verification-command.txt"]]) {
      expect(cli(dir, "state", ["set-construction-verification-command", ...args]).code).not.toBe(0);
    }
    expect(readAuditShardEvents(dir).some((row) => row.event === "DECISION_RECORDED" || row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A live run on Windows wrote the file to <record>/verification-command.txt and
  // named it that way, from the project folder; the record prefix was joined
  // twice and the file was not found (#2451). It is the same file, so it is read
  // under that name, with either slash, and in full; a name that climbs out of
  // the record is not.
  test("the record's command file named from the project folder, or in full, is the same file", () => {
    const dir = project();
    const root = seededRecordDir(dir);
    writeFileSync(join(root, "verification-command.txt"), "bun test\n");
    const fromProject = relative(dir, join(root, "verification-command.txt"));
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command-file"];
    for (const file of [fromProject, fromProject.replaceAll("/", "\\"), `./${fromProject}`, `.\\${fromProject.replaceAll("/", "\\")}`, join(root, "verification-command.txt")]) {
      const decision = cli(dir, "log", ["decision", ...identity, "--command-file", file, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
      expect(decision.code, `${file}: ${decision.out}`).toBe(0);
    }
    submitCommandChoice(dir, "t341-command-file", "Approve");
    const answer = cli(dir, "log", ["answer", ...identity, "--command-file", fromProject, "--details", "Approve"]);
    expect(answer.code, answer.out).toBe(0);
    const setter = cli(dir, "state", ["set-construction-verification-command", "--command-file", fromProject.replaceAll("/", "\\")]);
    expect(setter.code, setter.out).toBe(0);
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))).toEqual(verificationCommandDetails("bun test"));
    writeFileSync(join(dir, "outside.txt"), "bun test\n");
    for (const file of [`${relative(dir, root)}/../../outside.txt`, "outside.txt", join(dir, "outside.txt")]) {
      const refused = cli(dir, "state", ["set-construction-verification-command", "--command-file", file]);
      expect(refused.code, file).not.toBe(0);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The one helper the command, answer-text and batch readers share: every
  // spelling of a file in the record is its record-relative name, and a `..`
  // part or a file outside the record is left for the reader to refuse.
  test("recordRelativeFileName names a record file the same way however it is spelled", () => {
    const dir = project();
    const root = seededRecordDir(dir);
    const fromProject = relative(dir, join(root, "plan", "batch.json"));
    const back = (path: string) => path.replaceAll("/", "\\");
    for (const spelled of [
      "plan/batch.json", "./plan/batch.json", "plan/./batch.json", back("./plan/batch.json"),
      fromProject, back(fromProject), `./${fromProject}`, `.\\${back(fromProject)}`, join(root, "plan", "batch.json"),
    ]) {
      expect(recordRelativeFileName(dir, root, spelled), spelled).toBe("plan/batch.json");
    }
    for (const [spelled, left] of [
      ["plan/../batch.json", "plan/../batch.json"],
      [`${fromProject}/../../x.json`, `${fromProject}/../../x.json`.replaceAll("\\", "/")],
      ["outside.json", "outside.json"],
    ]) {
      expect(recordRelativeFileName(dir, root, spelled), spelled).toBe(left);
    }
  });

  test("command files must stay in the record without symlinks and satisfy byte and command limits", () => {
    const dir = project();
    const root = seededRecordDir(dir);
    writeFileSync(join(root, "command.txt"), "bun test\n");
    // The file byte cap rejects oversized input before command validation.
    writeFileSync(join(root, "oversize.txt"), "界".repeat(6000));
    writeFileSync(join(root, "long-command.txt"), "x".repeat(1025));
    writeFileSync(join(root, "multiline.txt"), "bun test\nbun run build");
    mkdirSync(join(root, "commands"));
    writeFileSync(join(root, "commands", "command.txt"), "bun test\n");
    symlinkSync(join(root, "commands"), join(root, "redirect"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(join(root, "command.txt"), join(root, "command-link.txt"));
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command-file"];
    for (const file of [
      "commands/../command.txt",
      "redirect/command.txt",
      "command-link.txt",
      "oversize.txt",
      "long-command.txt",
      "multiline.txt",
    ]) {
      for (const [tool, args] of [
        ["log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]],
        ["log", ["answer", ...identity, "--details", "Approve"]],
        ["state", ["set-construction-verification-command"]],
      ] as const) {
        const refused = cli(dir, tool, [...args, "--command-file", file]);
        expect(refused.code).not.toBe(0);
      }
    }
    expect(readAuditShardEvents(dir).some((row) => row.event === "DECISION_RECORDED" || row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Like t47-failure-injection, this uses a readable, unwritable audit shard.
  // Native Windows does not enforce chmod's write denial.
  for (const choice of ["Approve", "Request Changes"] as const) {
    (process.platform === "win32" ? test.skip : test)(`an audit append failure preserves ${choice} for exactly one successful retry`, () => {
      const dir = project();
      const session = "t341-retry";
      const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "bun test", "--session", session];
      const decision = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
      expect(decision.code, decision.out).toBe(0);
      submitCommandChoice(dir, session, choice);
      const challenge = readProtectedQuestion(dir, session);
      const response = readProtectedResponse(dir, session);
      expect(challenge).not.toBeNull();
      // A typed reply is kept as their words; the conductor records the choice it read.
      expect(response?.words).toBe(choice);
      expect(response?.choice).toBeUndefined();
      const shard = seededAuditShard(dir);
      const before = readFileSync(shard, "utf-8");
      const answer = ["answer", ...identity, "--details", choice];
      fs.chmodSync(shard, 0o444);
      try {
        const failed = cli(dir, "log", answer);
        expect(failed.code, failed.out).not.toBe(0);
        expect(failed.out).toMatch(/EACCES|EPERM|permission denied/i);
      } finally {
        fs.chmodSync(shard, 0o644);
      }
      expect(readFileSync(shard, "utf-8")).toBe(before);
      expect(readProtectedQuestion(dir, session)).toEqual(challenge);
      expect(readProtectedResponse(dir, session)).toEqual(response);
      const retry = cli(dir, "log", answer);
      expect(retry.code, retry.out).toBe(0);
      const event = choice === "Approve" ? "VERIFICATION_COMMAND_RECORDED" : "QUESTION_ANSWERED";
      expect(JSON.parse(retry.out).emitted).toBe(event);
      expect(readProtectedQuestion(dir, session)).toBeNull();
      expect(readProtectedResponse(dir, session)).toBeNull();
      expect(cli(dir, "log", answer).code).not.toBe(0);
      const receipts = readAuditShardEvents(dir).filter((row) => row.event === event);
      expect(receipts).toHaveLength(1);
      expect(auditBlockField(receipts[0].block, "User Input")).toBe(choice);
    }, 30_000);
  }

  test("missing receipt, hand-written field, and mismatched command cannot execute or write proof", async () => {
    const dir = project();
    const path = resolveConstructionCheckpoint(dir, "alpha", "unit").proof_path;
    const refused = async () => {
      await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow("VERIFICATION_COMMAND_RECORDED");
      expect(resolveConstructionCheckpoint(dir, "alpha", "unit").command_authorized).toBe(false);
      expect(fs.existsSync(path)).toBe(false);
    };
    await refused();
    writeFileSync(seededStateFile(dir), readFileSync(seededStateFile(dir), "utf-8").replace(
      "## Runtime State", "## Runtime State\n- **Construction Verification Command**: exit 0",
    ));
    await refused();
    recordCommand(dir, "exit 0");
    writeFileSync(seededStateFile(dir), setField(readFileSync(seededStateFile(dir), "utf-8"), "Construction Verification Command", "exit 1"));
    await refused();
    const generic = cli(dir, "state", ["set", "Construction Verification Command=exit 0"], {
      ...process.env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
    });
    expect(generic.code).not.toBe(0);
    expect(generic.out).toContain("set-construction-verification-command");
    const supplied = cli(dir, "bolt", ["checkpoint", "--action", "verify", "--unit", "alpha", "--check-cmd", "exit 0"]);
    expect(supplied.code).not.toBe(0);
    expect(supplied.out).toContain("verification-command");
    const setter = cli(dir, "state", ["set-construction-verification-command", "exit 2"]);
    expect(setter.code).not.toBe(0);
    expect(setter.out).toContain("Command SHA-256");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("answers require the pending digest and this session's offered choice even under autonomy", () => {
    const dir = project(true);
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    // The person typed their reply before the agent logged the question: no
    // decision has used it, so it is the reply the answer stands on.
    submitCommandChoice(dir, "t341-command", "Approve", env);
    const decision = cli(dir, "log", ["decision", ...identity, "--command", "exit 0", "--decision", "Use this command?", "--options", "Approve,Request Changes"], env);
    expect(decision.code, decision.out).toBe(0);
    const mismatch = cli(dir, "log", ["answer", ...identity, "--command", "exit 1", "--details", "Approve"], env);
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.out).toContain("Command SHA-256");
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
    const approved = cli(dir, "log", ["answer", ...identity, "--command", "exit 0", "--details", "Approve"], env);
    expect(approved.code, approved.out).toBe(0);
    const receipts = readAuditShardEvents(dir).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED");
    expect(receipts).toHaveLength(1);
    expect(auditBlockField(receipts[0].block, "Session")).toBe("t341-command");
    const replay = cli(dir, "log", ["answer", ...identity, "--command", "exit 0", "--details", "Approve"], env);
    expect(replay.code).not.toBe(0);
    expect(readAuditShardEvents(dir).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toHaveLength(1);
    const nextDecision = cli(dir, "log", ["decision", ...identity, "--command", "exit 2", "--decision", "Use another command?", "--options", "Approve,Request Changes"], env);
    expect(nextDecision.code, nextDecision.out).toBe(0);
    expect(cli(dir, "log", ["answer", ...identity, "--command", "exit 2", "--details", "Approve"], env).code).not.toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A typed reply is the conductor's to read: its record of Request Changes
  // authorizes nothing, and a choice the question did not offer is refused.
  test("a typed Request Changes is recorded as the conductor read it, and authorizes no command", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    submitCommandChoice(dir, "t341-command", "Request Changes", env);
    expect(readProtectedResponse(dir, "t341-command")?.choice).toBeUndefined();
    expect(cli(dir, "log", ["answer", ...identity, "--details", "Maybe"], env).code).not.toBe(0);
    const recorded = cli(dir, "log", ["answer", ...identity, "--details", "Request Changes"], env);
    expect(recorded.code, recorded.out).toBe(0);
    expect(recorded.out).not.toContain("The person picked");
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // #4065: the question shown in Portuguese or Japanese is answered by the
  // number as shown; the number names the choice the engine offered there.
  test.each([
    ["1. Aprovar", "1", true], ["1。承認", "1。", true], ["Approve", "Approve", true], ["2. Solicitar alterações", "2", false],
  ] as const)("a reply of %s is recorded by its number as shown", (words, details, approves) => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    submitCommandChoice(dir, "t341-command", words, env);
    const recorded = cli(dir, "log", ["answer", ...identity, "--details", details], env);
    expect(recorded.code, recorded.out).toBe(0);
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(approves);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each(["3", "2. Approve", "Aprovar", "1. Aprovar", "1. Solicitar alterações"])("--details %s at the command question records nothing", (details) => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    submitCommandChoice(dir, "t341-command", "sim", env);
    const refused = cli(dir, "log", ["answer", ...identity, "--details", details], env);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("never ask them to type the English label");
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the presence bypass cannot substitute for a reply, and a question is kept as the person's words", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    const answer = ["answer", ...identity, "--details", "Approve"];
    expect(cli(dir, "log", answer, env).code).not.toBe(0);
    expect(cli(dir, "log", answer, { ...env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" }).code).not.toBe(0);
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
    // Their question is kept verbatim, with no choice read into it: the agent answers it.
    submitCommandChoice(dir, "t341-command", "What does this command do?", env);
    expect(readProtectedResponse(dir, "t341-command")?.words).toBe("What does this command do?");
    expect(readProtectedResponse(dir, "t341-command")?.choice).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a reply sent from Kiro Crew is kept as its own turn; text ahead of Crew's request header is not", () => {
    // Kiro Crew delivers its context blocks and the person's turn as one prompt
    // (captured 2026-10-04). Only the text after the last request header is
    // the person's reply; a replayed "Approve" ahead of it must not bind.
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const crew = (turn: string) =>
      "[AGENT SYSTEM PROMPT]\nconductor\n[END AGENT SYSTEM PROMPT]\n\n" +
      "[SESSION CONTEXT -- background reference only, NOT a task to act on.]\n[END OF SESSION CONTEXT]\n\n" +
      "[CONVERSATION HISTORY -- recent session replay]\nUser: Approve\n" +
      "[CURRENT USER REQUEST -- respond to this]\nApprove\n[END CONVERSATION HISTORY]\n\n" +
      `[REPLY FORMAT RULES]\n(rules)[CURRENT USER REQUEST -- respond to this]\n${turn}`;
    expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    submitCommandChoice(dir, "t341-command", crew("What does this command do?"), env);
    // Only their own turn is kept: no replayed "Approve" is read into it.
    expect(readProtectedResponse(dir, "t341-command")?.words).toBe("What does this command do?");
    expect(readProtectedResponse(dir, "t341-command")?.choice).toBeUndefined();
    const answer = ["answer", ...identity, "--details", "Approve"];
    submitCommandChoice(dir, "t341-command", crew("Approve"), env);
    expect(readProtectedResponse(dir, "t341-command")?.words).toBe("What does this command do?\nApprove");
    expect(readProtectedResponse(dir, "t341-command")?.choice).toBeUndefined();
    const approved = cli(dir, "log", answer, env);
    expect(approved.code, approved.out).toBe(0);
    expect(readAuditShardEvents(dir).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("one session's answer cannot satisfy another session's pending challenge", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    for (const session of ["t341-session-A", "t341-session-B"]) {
      expect(cli(dir, "log", ["decision", ...identity, "--session", session, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
    }
    submitCommandChoice(dir, "t341-session-A", "Approve", env);
    const answer = ["answer", ...identity, "--session", "t341-session-B", "--details", "Approve"];
    const refused = cli(dir, "log", answer, env);
    expect(refused.code).not.toBe(0);
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
    submitCommandChoice(dir, "t341-session-B", "Approve", env);
    expect(cli(dir, "log", answer, env).code).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("re-minting the same command takes the reply already typed; replayed hook bytes back nothing", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const decision = (command: string) =>
      ["decision", ...identity, "--command", command, "--decision", "Use this command?", "--options", "Approve,Request Changes"];
    const answer = (command: string) => ["answer", ...identity, "--command", command, "--details", "Approve"];
    const receipts = () => readAuditShardEvents(dir).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED");
    expect(cli(dir, "log", decision("exit 0"), env).code).toBe(0);
    submitCommandChoice(dir, "t341-command", "Approve", env);
    const previous = readProtectedResponse(dir, "t341-command")!;
    // Asked again, the question takes the Approve no decision has used: they are not asked twice.
    expect(cli(dir, "log", decision("exit 0"), env).code).toBe(0);
    const again = cli(dir, "log", answer("exit 0"), env);
    expect(again.code, again.out).toBe(0);
    expect(receipts()).toHaveLength(1);
    // That Approve is used now: the hook's bytes replayed for the next question back nothing.
    expect(cli(dir, "log", decision("exit 2"), env).code).toBe(0);
    writeProtectedResponse(dir, previous);
    expect(cli(dir, "log", answer("exit 2"), env).code).not.toBe(0);
    expect(receipts()).toHaveLength(1);
    submitCommandChoice(dir, "t341-command", "Approve", env);
    expect(cli(dir, "log", answer("exit 2"), env).code).toBe(0);
    expect(receipts()).toHaveLength(2);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("decision and answer require the invoking session even with presence bypassed", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0"];
    const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    for (const args of [
      ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"],
      ["answer", ...identity, "--details", "Approve"],
    ]) {
      const refused = cli(dir, "log", args, env);
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("--session");
    }
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Like a Unit's checkpoint, the command question finds the session it runs
  // in, so the agent never goes looking for one (on Kiro that was a permission
  // prompt to read the person's environment).
  test("asking and answering the command question need no --session", () => {
    const dir = project();
    const own = "t341-own-command-session";
    const env = { ...process.env, AIDLC_SESSION_OVERRIDE: own, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0"];
    const asked = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env);
    expect(asked.code, asked.out).toBe(0);
    expect(readProtectedQuestion(dir, own)).not.toBeNull();
    submitCommandChoice(dir, own, "Approve", env);
    const answered = cli(dir, "log", ["answer", ...identity, "--details", "Approve"], env);
    expect(answered.code, answered.out).toBe(0);
    expect(readAuditShardEvents(dir).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED")
      .map((row) => auditBlockField(row.block, "Session"))).toEqual([own]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("no shipped step or doc asks the agent for a session to ask or answer the command question", () => {
    const root = join(import.meta.dir, "..", "..");
    const files = (dir: string): string[] => fs.readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return files(rel);
      return /\.(md|ts)$/.test(entry.name) ? [rel] : [];
    });
    const asksForSession = /--checkpoint verification-command\b.*--session/;
    // The guides say it in prose that wraps, so the old wording is matched across lines too.
    const proseAsksForSession = /session ID\s+for\s+both\s+log\s+calls/;
    const hits = ["core", "harness", "docs"].flatMap(files).filter((rel) => {
      const text = readFileSync(join(root, rel), "utf-8");
      return text.split("\n").some((line) => asksForSession.test(line)) || proseAsksForSession.test(text);
    });
    expect(hits).toEqual([]);
  });

  test("numbered and Recommended-decorated choices retain the Plan Approval matching rules", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    for (const [prompt, choice, event] of [
      ["1", "Approve", "VERIFICATION_COMMAND_RECORDED"],
      ["2", "Request Changes", "QUESTION_ANSWERED"],
      ["Approve (Recommended)", "Approve", "VERIFICATION_COMMAND_RECORDED"],
    ]) {
      expect(cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env).code).toBe(0);
      submitCommandChoice(dir, "t341-command", prompt, env);
      const answered = cli(dir, "log", ["answer", ...identity, "--details", choice], env);
      expect(answered.code, answered.out).toBe(0);
      expect(JSON.parse(answered.out).emitted).toBe(event);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Request Changes consumes the question without authorizing a command; other answers refuse", () => {
    const dir = project();
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", "t341-command"];
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    const decision = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"], env);
    expect(decision.code, decision.out).toBe(0);
    submitCommandChoice(dir, "t341-command", "Request Changes", env);
    const invalid = cli(dir, "log", ["answer", ...identity, "--details", "CONDUCTOR DEFAULT Approve"], env);
    expect(invalid.code).not.toBe(0);
    const rejected = cli(dir, "log", ["answer", ...identity, "--details", "Request Changes"], env);
    expect(rejected.code, rejected.out).toBe(0);
    expect(rejected.out).toContain("QUESTION_ANSWERED");
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
    const answered = readAuditShardEvents(dir).filter((row) => row.event === "QUESTION_ANSWERED");
    expect(answered).toHaveLength(1);
    expect(auditBlockField(answered[0].block, "User Input")).toBe("Request Changes");
    const configured = setField(readFileSync(seededStateFile(dir), "utf-8"), "Construction Verification Command", "exit 0");
    expect(authorizedVerificationCommand(dir, configured)).toBeNull();
    expect(cli(dir, "log", ["answer", ...identity, "--details", "Request Changes"], env).code).not.toBe(0);
    expect(cli(dir, "log", ["answer", ...identity, "--details", "Approve"], env).code).not.toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // "yes, but use npm run test:ci instead": the agent writes the command their yes names into the file and records
  // an Approve. The command stands in their reply exactly, so that reply approves it: nothing is asked again.
  // No case here runs a check command; the commands are only recorded.
  const SHOWN = "npm test";
  const NAMED = "npm run test:ci";
  const YES_BUT = `yes, but use ${NAMED} instead`;
  const COMMAND_CHAT = "t341-command";
  const commandIdentity = ["--stage", "code-generation", "--checkpoint", "verification-command",
    "--command-file", "verification-command.txt", "--session", COMMAND_CHAT];
  const NOT_PENDING = "No matching pending DECISION_RECORDED with the same Command SHA-256";
  const personEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    return env;
  };
  const handIn = (dir: string, command: string) =>
    writeFileSync(join(seededRecordDir(dir), "verification-command.txt"), `${command}\n`);
  // The question's id on the record.
  function askAbout(dir: string, command: string, env: NodeJS.ProcessEnv): string {
    handIn(dir, command);
    const asked = cli(dir, "log", ["decision", ...commandIdentity, "--decision", "Use this command to verify each completed Unit?",
      "--options", "Approve,Request Changes"], env);
    expect(asked.code, asked.out).toBe(0);
    return JSON.parse(asked.out).question_id;
  }
  const openHere = (dir: string) => turnQuestionFields(dir, COMMAND_CHAT)[OPEN_QUESTIONS_FIELD] ?? "";
  const commandRows = (dir: string, event: string) => readAuditShardEvents(dir).filter((row) => row.event === event &&
    auditBlockField(row.block, "Checkpoint") === "Construction Verification Command");
  const labels = (dir: string, event: string) => commandRows(dir, event).map((row) => auditBlockField(row.block, "Command Label"));

  test("a yes that names another command approves that command in one step, with their reply kept beside it", () => {
    const dir = project();
    const env = personEnv();
    const question = askAbout(dir, SHOWN, env);
    expect(openHere(dir)).toContain(question);
    submitCommandChoice(dir, COMMAND_CHAT, YES_BUT, env);
    handIn(dir, NAMED);
    const answered = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve"], env);
    expect(answered.code, answered.out).toBe(0);
    expect(JSON.parse(answered.out).emitted).toBe("VERIFICATION_COMMAND_RECORDED");
    const receipts = commandRows(dir, "VERIFICATION_COMMAND_RECORDED");
    expect(receipts.map((row) => auditBlockField(row.block, "Command Label"))).toEqual([NAMED]);
    expect(auditBlockField(receipts[0].block, "User Input")).toBe("Approve");
    expect(auditBlockField(receipts[0].block, "Person Reply")).toBe(YES_BUT);
    expect(readMessage(dir, auditBlockField(receipts[0].block, "Message Id") ?? "")).not.toBeNull();
    // The one question they were asked is the one their reply answered: none asked again, none left open.
    expect(labels(dir, "DECISION_RECORDED")).toEqual([SHOWN]);
    expect(commandRows(dir, "QUESTION_ANSWERED")).toEqual([]);
    expect(readProtectedQuestion(dir, COMMAND_CHAT)).toBeNull();
    expect(openHere(dir)).not.toContain(question);
    const set = cli(dir, "state", ["set-construction-verification-command", "--command-file", "verification-command.txt"]);
    expect(set.code, set.out).toBe(0);
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))?.command).toBe(NAMED);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A reply that names no command, a command not in their words letter for letter and as whole words (a command cut
  // inside a word of the one they named, or their command inside a longer word), no reply yet, or a change request:
  // the answer is refused as it always was, nothing is recorded, and the question stays open to ask about it.
  test("a command their reply does not name exactly is refused as before, and the question stays open", () => {
    const env = personEnv();
    for (const [reply, handedIn, details] of [
      ["yes, but use the CI script instead", NAMED, "Approve"],
      [YES_BUT, `${NAMED} --coverage`, "Approve"],
      [YES_BUT, NAMED.toUpperCase(), "Approve"],
      [YES_BUT, "npm run test", "Approve"],
      [`yes, but use p${NAMED} instead`, NAMED, "Approve"],
      [`yes, but use ${NAMED}.sh instead`, NAMED, "Approve"],
      [null, NAMED, "Approve"],
      [YES_BUT, NAMED, "Request Changes"],
    ] as const) {
      const dir = project();
      const where = `${JSON.stringify(reply)} ${handedIn} ${details}`;
      askAbout(dir, SHOWN, env);
      if (reply !== null) submitCommandChoice(dir, COMMAND_CHAT, reply, env);
      handIn(dir, handedIn);
      const refused = cli(dir, "log", ["answer", ...commandIdentity, "--details", details], env);
      expect(refused.code, where).not.toBe(0);
      expect(refused.out, where).toContain(NOT_PENDING);
      expect(commandRows(dir, "VERIFICATION_COMMAND_RECORDED"), where).toEqual([]);
      expect(commandRows(dir, "QUESTION_ANSWERED"), where).toEqual([]);
      expect(readProtectedQuestion(dir, COMMAND_CHAT), where).not.toBeNull();
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a plain Approve records the command shown; that reply, once used, names no command for the next question", () => {
    const dir = project();
    const env = personEnv();
    askAbout(dir, SHOWN, env);
    submitCommandChoice(dir, COMMAND_CHAT, YES_BUT, env);
    const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN")!;
    const message = auditBlockField(turn.block, "Message Id")!;
    afterSecondOf(turn.timestamp);
    // The agent read their reply as an Approve of the command shown: that question used it.
    const shown = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve"], env);
    expect(shown.code, shown.out).toBe(0);
    expect(labels(dir, "VERIFICATION_COMMAND_RECORDED")).toEqual([SHOWN]);
    // A new question about another command has no reply of theirs yet: refused as before. With that message named,
    // it is refused too, as a reply already used (which refusal says so is the reply's own check).
    askAbout(dir, "bun test", env);
    handIn(dir, NAMED);
    const unnamed = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve"], env);
    expect(unnamed.code, unnamed.out).not.toBe(0);
    expect(unnamed.out).toContain(NOT_PENDING);
    const named = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve", "--message", message], env);
    expect(named.code, named.out).not.toBe(0);
    expect(labels(dir, "VERIFICATION_COMMAND_RECORDED")).toEqual([SHOWN]);
    expect(readProtectedQuestion(dir, COMMAND_CHAT)).not.toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Another question asked in the same chat after the command question takes their next reply, whatever command it
  // names: the answer for that command is refused and nothing is recorded.
  test("a reply to another question asked after it approves no command it names", () => {
    const dir = project();
    const env = personEnv();
    askAbout(dir, SHOWN, env);
    const policy = cli(dir, "log", ["decision", "--stage", "code-generation", "--checkpoint", "construction-policy",
      "--field", "Construction Iteration", "--value", "stage-major", "--session", COMMAND_CHAT,
      "--decision", "Build the Units stage by stage?", "--options", "Approve,Request Changes"], env);
    expect(policy.code, policy.out).toBe(0);
    submitCommandChoice(dir, COMMAND_CHAT, `yes, and use ${NAMED}`, env);
    handIn(dir, NAMED);
    const refused = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve"], env);
    expect(refused.code, refused.out).not.toBe(0);
    expect(commandRows(dir, "VERIFICATION_COMMAND_RECORDED")).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The tool checks only that the command stands, letter for letter and as whole words, in the reply that answers the
  // question; that the reply approves it is the agent's reading. So their command in code or quote marks, in
  // brackets, before closing punctuation, at the start of the reply, after an occurrence inside a longer word, in the
  // first of two replies to the question, or in a reply typed before the question was logged approves the command
  // handed in.
  test("the command handed in stands in any reply that answers the question, as the agent read it", () => {
    const env = personEnv();
    for (const [replies, handedIn, typedFirst] of [
      [[`yes, but use \`${NAMED}\` instead`], NAMED, false],
      [[`yes, but use '${NAMED}' instead`], NAMED, false],
      [[`yes, but use "${NAMED}" instead`], NAMED, false],
      [[`yes, but use [${NAMED}] instead`], NAMED, false],
      [[`yes, but use ${NAMED}.`], NAMED, false],
      [[`yes, ${NAMED}, please`], NAMED, false],
      [[`yes, ${NAMED}; it runs the CI tests`], NAMED, false],
      [[`yes, use ${NAMED}!`], NAMED, false],
      [[`${NAMED}? yes`], NAMED, false],
      [[`(${NAMED}) yes`], NAMED, false],
      [[`not ${NAMED}-old, use ${NAMED}`], NAMED, false],
      [[`would ${NAMED} work instead?`, "yes, go with that"], NAMED, false],
      [[YES_BUT], NAMED, true],
    ] as const) {
      const dir = project();
      const where = `${JSON.stringify(replies)} ${handedIn}${typedFirst ? " typed first" : ""}`;
      if (typedFirst) for (const reply of replies) submitCommandChoice(dir, COMMAND_CHAT, reply, env);
      askAbout(dir, SHOWN, env);
      if (!typedFirst) for (const reply of replies) submitCommandChoice(dir, COMMAND_CHAT, reply, env);
      handIn(dir, handedIn);
      const answered = cli(dir, "log", ["answer", ...commandIdentity, "--details", "Approve"], env);
      expect(answered.code, `${where}: ${answered.out}`).toBe(0);
      expect(labels(dir, "VERIFICATION_COMMAND_RECORDED"), where).toEqual([handedIn]);
      expect(labels(dir, "DECISION_RECORDED"), where).toEqual([SHOWN]);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("canonical command bytes survive dollar substitutions without abbreviating the label", async () => {
    const dir = project();
    recordCommand(dir, "exit 0");
    // Keep the dollar replacement patterns in the authorized command and its
    // output without depending on POSIX printf, single quotes, or comments.
    const literal = "$& $` $1 $$";
    const argument = process.platform === "win32" ? `"${literal}"` : `'${literal}'`;
    const command = `${writeCheck(dir, "process.stdout.write(process.argv[2]);\n")} ${argument} ${"x".repeat(150)}`;
    recordCommand(dir, `  ${command}  `);
    const authorization = authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))!;
    expect(authorization.command).toBe(command);
    expect(authorization.sha256).toBe(createHash("sha256").update(command).digest("hex"));
    expect(authorization.label).toBe(command);
    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    expect(verified.verification!.stdout_sha256).toBe(createHash("sha256").update("$& $` $1 $$").digest("hex"));
    for (const invalid of ["echo a\necho b", "echo\rb", "echo\tb", "echo\u001bb"]) {
      const refused = cli(dir, "state", ["set-construction-verification-command", invalid]);
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("control characters");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the full 300-character command is displayed before consent and retained in its receipt and proof", async () => {
    const dir = project();
    const command = `echo ${"benign".repeat(20)}${" ".repeat(166)}&& exit 0`;
    const sha256 = createHash("sha256").update(command).digest("hex");
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", `  ${command}  `, "--session", "visible-command"];
    const decision = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
    expect(decision.code, decision.out).toBe(0);
    expect(JSON.parse(decision.out)).toMatchObject({ command, command_sha256: sha256 });
    submitCommandChoice(dir, "visible-command", "Approve");
    const answer = cli(dir, "log", ["answer", ...identity, "--details", "Approve"]);
    expect(answer.code, answer.out).toBe(0);
    expect(JSON.parse(answer.out).command_sha256).toBe(sha256);
    const receipt = readAuditShardEvents(dir).find((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    expect(auditBlockField(receipt.block, "Command Label")).toBe(command);
    expect(cli(dir, "state", ["set-construction-verification-command", command]).code).toBe(0);
    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    expect(verified.verification!.command_label).toBe(command);
    expect(verified.verification_command).toBe(command);
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("1024-character commands work end to end; oversized legacy state and proofs fail closed", async () => {
    const dir = project();
    const command = `echo ${"x".repeat(1019)}`;
    recordCommand(dir, command);
    const verified = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(verified.verified).toBe(true);
    expect(verified.verification!.command_label).toBe(command);
    const oversized = `${command}x`;
    const refused = cli(dir, "log", ["decision", "--stage", "code-generation", "--checkpoint", "verification-command", "--command", oversized,
      "--session", "too-long", "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("1024");
    const stateContent = readFileSync(seededStateFile(dir), "utf-8");
    const rows = readAuditShardEvents(dir).map((row) => row.event === "VERIFICATION_COMMAND_RECORDED"
      ? { ...row, block: row.block.replace(verified.verification!.command_sha256, createHash("sha256").update(oversized).digest("hex")) }
      : row);
    expect(authorizedVerificationCommand(dir, setField(stateContent, "Construction Verification Command", oversized), rows)).toBeNull();
    writeFileSync(verified.proof_path, JSON.stringify({ ...verified.verification, command_label: oversized }));
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("display-spoofing characters are rejected by command input and persisted proof readers", async () => {
    const dir = project();
    const verified = await pass(dir);
    for (const character of ["\u200b", "\u202e", "\u2028", "\u2029", "\u00a0"]) {
      for (const command of [`echo${character}safe`, `${character}echo safe${character}`]) {
        expect(() => verificationCommandDetails(command)).toThrow("display-spoofing characters");
      }
      const command = `echo${character}safe`;
      const refused = cli(dir, "log", ["decision", "--stage", "code-generation", "--checkpoint", "verification-command", "--command", command,
        "--session", "spoofed-command", "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("display-spoofing characters");
      writeFileSync(verified.proof_path, JSON.stringify({ ...verified.verification, command_label: command }));
      expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("authorization rejects workflow restarts and ambiguous or superseding receipts, ignoring isolated rows", () => {
    const dir = project();
    recordCommand(dir, "exit 0");
    const content = readFileSync(seededStateFile(dir), "utf-8");
    const rows = readAuditShardEvents(dir);
    const receipt = rows.findLast((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    const different = {
      ...receipt, shard: "later.md", timestamp: "2099-01-01T00:00:00Z",
      block: receipt.block.replace(verificationCommandDetails("exit 0").sha256, verificationCommandDetails("exit 1").sha256),
    };
    expect(authorizedVerificationCommand(dir, content, rows)?.command).toBe("exit 0");
    expect(authorizedVerificationCommand(dir, state(), rows)).toBeNull();
    expect(authorizedVerificationCommand(dir, content, [...rows, different])).toBeNull();
    expect(authorizedVerificationCommand(dir, content, [...rows, {
      ...different, block: `${different.block}\n**Workflow**: single-stage:code-generation\n`,
    }])?.command).toBe("exit 0");
    expect(authorizedVerificationCommand(dir, content, [...rows, {
      ...receipt, shard: "tied.md",
    }])).toBeNull();
    expect(authorizedVerificationCommand(dir, content, [...rows, {
      ...different, event: "WORKFLOW_STARTED", block: "**Event**: WORKFLOW_STARTED\n",
    }])).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("public audit append cannot mint a verification-command receipt", () => {
    const dir = project();
    const refused = cli(dir, "audit", ["append", "VERIFICATION_COMMAND_RECORDED", "--field", "Command SHA-256=forged"]);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("reserved");
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
  });
});

// Another copy of the project, made the way a teammate gets one: a git clone of
// what was committed. It has the state's command and every audit shard, and
// none of the engine folder, where a copy keeps the person's own messages. Git
// reads the runner's config file (or the case's), and every folder is the case's own.
describe("t341 a check command approved in another copy of the project", () => {
  const ELSEWHERE_QUESTION = "This copy of the project holds no approval for this check command (it may have been " +
    "approved in another copy: a teammate's, or yours on another computer), and it would run on this computer. " +
    "Use it here to check each finished Unit?";
  const NOT_HERE = "This copy of the project holds no approval for the check command";
  const CHAT = "t341-teammate";

  function folder(): string {
    const dir = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-"))));
    projects.push(dir);
    return dir;
  }

  // The runner's own git config file (signing off, long paths on Windows), else one of the case's own; who commits
  // comes from the environment, so no config file needs a name in it.
  function gitEnv(root: string): NodeJS.ProcessEnv {
    let config = process.env.GIT_CONFIG_GLOBAL;
    if (!config) {
      config = join(root, "gitconfig");
      if (!fs.existsSync(config)) {
        writeFileSync(config, `[commit]\n\tgpgsign = false\n${process.platform === "win32" ? "[core]\n\tlongpaths = true\n" : ""}`);
      }
    }
    const who = { name: "A Teammate", email: "teammate@example.invalid" };
    return {
      ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
    };
  }

  function git(root: string, cwd: string, args: string[]): void {
    const result = childProcess.spawnSync("git", args, {
      cwd, encoding: "utf-8", env: gitEnv(root), timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  }

  // How many times the case's check ran: it passes and adds one line to the case's own marker file.
  function runs(marker: string): number {
    return fs.existsSync(marker) ? readFileSync(marker, "utf-8").split("\n").filter(Boolean).length : 0;
  }

  // The command approved and committed in one copy, then that copy cloned into another folder of the case's.
  function approvedThenCloned(): { here: string; there: string; command: string; marker: string } {
    const root = folder();
    const here = project(false, "unit-major", (dir) => git(root, dir, ["init", "-q"]));
    const marker = join(root, "runs.txt");
    const command = writeCheck(here, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
    recordCommand(here, command);
    git(root, here, ["add", "-A"]);
    git(root, here, ["commit", "-q", "-m", "the approved check command"]);
    const there = join(root, "clone");
    git(root, root, ["clone", "-q", here, there]);
    return { here, there, command, marker };
  }

  function commandQuestions(project: string): number {
    return readAuditShardEvents(project).filter((row) => row.event === "DECISION_RECORDED" &&
      auditBlockField(row.block, "Checkpoint") === "Construction Verification Command").length;
  }

  // This copy's own list of the check commands approved in it, in its engine folder, which no commit carries.
  function approvedList(project: string): string {
    return join(project, "aidlc", ".aidlc-engine", "approved-check-commands");
  }

  function listed(project: string): string[] {
    return fs.existsSync(approvedList(project))
      ? readFileSync(approvedList(project), "utf-8").split(/\r?\n/).filter(Boolean) : [];
  }

  // The answer, as recordCommand gives it, after the question and the person's reply through the hook.
  function askAndReply(project: string, command: string, reply: string): string[] {
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command,
      "--session", "t341-command"];
    const asked = cli(project, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?",
      "--options", "Approve,Request Changes"], { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    expect(asked.code, asked.out).toBe(0);
    submitCommandChoice(project, "t341-command", reply);
    return ["answer", ...identity, "--details", reply];
  }

  test("in another copy the command is shown and asked about once, then runs", async () => {
    const { there, command, marker } = approvedThenCloned();
    const content = () => readFileSync(seededStateFile(there), "utf-8");
    await expect(verifyConstructionCheckpoint(there, "alpha", "unit")).rejects.toThrow(NOT_HERE);
    expect(runs(marker)).toBe(0);
    expect(authorizedVerificationCommand(there, content())).toBeNull();
    // The receipt that came with the project put nothing on this copy's list.
    expect(fs.existsSync(approvedList(there))).toBe(false);
    const step = resolveConstructionCheckpoint(there, "alpha", "unit");
    expect(step.command_authorized).toBe(false);
    expect(step.verification_command).toBe(command);
    // Asked once: the question, the person's Approve through the hook, the answer, then the setter.
    const receipt = readAuditShardEvents(there).findLast((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    afterSecondOf(receipt.timestamp);
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command,
      "--session", CHAT];
    const bypass = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    const asked = cli(there, "log", ["decision", ...identity, "--decision", ELSEWHERE_QUESTION,
      "--options", "Approve,Request Changes"], bypass);
    expect(asked.code, asked.out).toBe(0);
    submitCommandChoice(there, CHAT, "Approve");
    const answered = cli(there, "log", ["answer", ...identity, "--details", "Approve"], bypass);
    expect(answered.code, answered.out).toBe(0);
    const set = cli(there, "state", ["set-construction-verification-command", command]);
    expect(set.code, set.out).toBe(0);
    expect(listed(there)).toEqual([verificationCommandDetails(command).sha256]);
    expect(authorizedVerificationCommand(there, content())?.command).toBe(command);
    const questions = commandQuestions(there);
    expect((await verifyConstructionCheckpoint(there, "alpha", "unit")).verified).toBe(true);
    expect(runs(marker)).toBe(1);
    expect((await verifyConstructionCheckpoint(there, "alpha", "unit")).verified).toBe(true);
    expect(runs(marker)).toBe(2);
    expect(commandQuestions(there)).toBe(questions);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Asked about the command that came with the project, the person says yes and names another one: their reply
  // approves the one they named, here, with no second question. Nothing runs in this case.
  test("in another copy a yes that names another command approves that command here in one step", () => {
    const { there, command, marker } = approvedThenCloned();
    const receipt = readAuditShardEvents(there).findLast((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    afterSecondOf(receipt.timestamp);
    const named = "npm run test:ci";
    const file = join(seededRecordDir(there), "verification-command.txt");
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command",
      "--command-file", "verification-command.txt", "--session", CHAT];
    const bypass = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    const questions = commandQuestions(there);
    writeFileSync(file, `${command}\n`);
    const asked = cli(there, "log", ["decision", ...identity, "--decision", ELSEWHERE_QUESTION,
      "--options", "Approve,Request Changes"], bypass);
    expect(asked.code, asked.out).toBe(0);
    submitCommandChoice(there, CHAT, `yes, but use ${named} instead`);
    writeFileSync(file, `${named}\n`);
    const answered = cli(there, "log", ["answer", ...identity, "--details", "Approve"], bypass);
    expect(answered.code, answered.out).toBe(0);
    const set = cli(there, "state", ["set-construction-verification-command", "--command-file", "verification-command.txt"]);
    expect(set.code, set.out).toBe(0);
    expect(JSON.parse(set.out).notice).toBe(`Using \`${named}\` from here on.`);
    expect(listed(there)).toEqual([verificationCommandDetails(named).sha256]);
    expect(authorizedVerificationCommand(there, readFileSync(seededStateFile(there), "utf-8"))?.command).toBe(named);
    // The one question asked here, the one their reply answered.
    expect(commandQuestions(there)).toBe(questions + 1);
    expect(runs(marker)).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a side-by-side check in another copy names the command to ask about, and runs nothing", () => {
    const { there, marker } = approvedThenCloned();
    const checked = cli(there, "swarm", ["check", "alpha"]);
    expect(checked.code).not.toBe(0);
    expect(checked.out).toContain(NOT_HERE);
    expect(runs(marker)).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a run nobody attends uses the approval that came with the project", () => {
    const { there, command } = approvedThenCloned();
    const content = readFileSync(seededStateFile(there), "utf-8");
    const before = process.env.AIDLC_UNATTENDED;
    process.env.AIDLC_UNATTENDED = "1";
    try {
      expect(authorizedVerificationCommand(there, content)?.command).toBe(command);
    } finally {
      if (before === undefined) delete process.env.AIDLC_UNATTENDED;
      else process.env.AIDLC_UNATTENDED = before;
    }
    expect(authorizedVerificationCommand(there, content)).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an approval given here runs with no question, also once its message is gone: this copy's list holds it", async () => {
    const dir = project();
    const command = writeCheck(dir, "process.exit(0);\n");
    // As recordCommand records it, with the answer a second after the reply: in one second the store reads the
    // reply as not yet used by any decision, and keeps it for that.
    const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command,
      "--session", "t341-command"];
    const bypass = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    const asked = cli(dir, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?",
      "--options", "Approve,Request Changes"], bypass);
    expect(asked.code, asked.out).toBe(0);
    submitCommandChoice(dir, "t341-command", "Approve");
    afterSecondOf(readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN")!.timestamp);
    const answered = cli(dir, "log", ["answer", ...identity, "--details", "Approve"], bypass);
    expect(answered.code, answered.out).toBe(0);
    const set = cli(dir, "state", ["set-construction-verification-command", command]);
    expect(set.code, set.out).toBe(0);
    const receipt = readAuditShardEvents(dir).findLast((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    const id = auditBlockField(receipt.block, "Message Id")!;
    expect(readMessage(dir, id)).not.toBeNull();
    expect(listed(dir)).toEqual([verificationCommandDetails(command).sha256]);
    // Two days on, with no Unit check run here, the message the approval names is older than the store keeps a
    // message, and the next one prunes it: the list still holds the approval.
    const record = join(dir, "aidlc", ".aidlc-engine", "sessions", "messages", `${id}.json`);
    const stored = JSON.parse(readFileSync(record, "utf-8")) as Record<string, unknown>;
    writeFileSync(record, `${JSON.stringify({ ...stored, at: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString() })}\n`);
    submitCommandChoice(dir, "t341-command", "Thanks, carry on");
    expect(readMessage(dir, id)).toBeNull();
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))?.command).toBe(command);
    expect((await verifyConstructionCheckpoint(dir, "alpha", "unit")).verified).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A copy from a release before the list: it has none, and its Unit checks' proofs stand in for it.
  test("a copy with no list yet counts its own Unit check with the command, and its first approval here starts the list with it", async () => {
    const dir = project();
    const first = writeCheck(dir, "process.exit(0);\n");
    recordCommand(dir, first);
    const checked = await verifyConstructionCheckpoint(dir, "alpha", "unit");
    expect(checked.verified).toBe(true);
    fs.renameSync(approvedList(dir), `${approvedList(dir)}.set-aside`);
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))?.command).toBe(first);
    // A proof of another command does not stand in for this one.
    const other = "0".repeat(64);
    const proof = JSON.parse(readFileSync(checked.proof_path, "utf-8")) as Record<string, unknown>;
    writeFileSync(checked.proof_path, `${JSON.stringify({ ...proof, command_sha256: other }, null, 2)}\n`);
    expect(authorizedVerificationCommand(dir, readFileSync(seededStateFile(dir), "utf-8"))).toBeNull();
    recordCommand(dir, "exit 0");
    expect(listed(dir).sort()).toEqual([verificationCommandDetails("exit 0").sha256, other].sort());
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a teammate's newer approval of the same command does not ask here again", () => {
    const dir = project();
    recordCommand(dir, "exit 0");
    const content = readFileSync(seededStateFile(dir), "utf-8");
    const rows = readAuditShardEvents(dir);
    const receipt = rows.findLast((row) => row.event === "VERIFICATION_COMMAND_RECORDED")!;
    const theirs = {
      ...receipt, shard: "teammate.md", shardIndex: rows.length, timestamp: "2099-01-01T00:00:00Z",
      block: receipt.block.replace(/^\*\*Message Id\*\*: .*$/m, "**Message Id**: 0badc0de")
        .replace(/^\*\*Session\*\*: .*$/m, "**Session**: their-chat"),
    };
    expect(authorizedVerificationCommand(dir, content, [...rows, theirs])?.command).toBe("exit 0");
    // Their approval in a copy that never approved the command: not approved there.
    expect(authorizedVerificationCommand(project(), content, [...rows.filter((row) => row !== receipt), theirs])).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an approval counts here only when its command's hash is on this copy's list", () => {
    const dir = project();
    recordCommand(dir, "exit 0");
    const content = readFileSync(seededStateFile(dir), "utf-8");
    const sha256 = verificationCommandDetails("exit 0").sha256;
    expect(authorizedVerificationCommand(dir, content)?.command).toBe("exit 0");
    // The receipt's message, chat and words are all this copy's; with another hash only on the list, it is not.
    writeFileSync(approvedList(dir), `${"0".repeat(64)}\n`);
    expect(authorizedVerificationCommand(dir, content)).toBeNull();
    writeFileSync(approvedList(dir), "not a hash\n");
    expect(authorizedVerificationCommand(dir, content)).toBeNull();
    // A list saved with Windows line ends still reads.
    writeFileSync(approvedList(dir), `${"0".repeat(64)}\r\n${sha256}\r\n`);
    expect(authorizedVerificationCommand(dir, content)?.command).toBe("exit 0");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a Request Changes adds nothing to this copy's list", () => {
    const dir = project();
    const answer = askAndReply(dir, "exit 0", "Request Changes");
    const answered = cli(dir, "log", answer, { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    expect(answered.code, answered.out).toBe(0);
    expect(fs.existsSync(approvedList(dir))).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The list line is written before the receipt: one the list cannot take records no approval, and the question
  // and the person's reply stay for the same answer.
  test("an answer whose list cannot be written records no approval, and the same answer records it once it can", () => {
    const dir = project();
    const answer = askAndReply(dir, "exit 0", "Approve");
    const bypass = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    // A folder of the case's own where the list goes: no file can be written there.
    mkdirSync(approvedList(dir));
    const refused = cli(dir, "log", answer, bypass);
    expect(refused.code).not.toBe(0);
    expect(readAuditShardEvents(dir).some((row) => row.event === "VERIFICATION_COMMAND_RECORDED")).toBe(false);
    // Put back: the folder moved aside inside the case's own project.
    fs.renameSync(approvedList(dir), `${approvedList(dir)}.set-aside`);
    const answered = cli(dir, "log", answer, bypass);
    expect(answered.code, answered.out).toBe(0);
    expect(listed(dir)).toEqual([verificationCommandDetails("exit 0").sha256]);
    expect(commandQuestions(dir)).toBe(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("the step's note names a command approved elsewhere and carries the question about it", () => {
    const named = verificationCommandRecovery("code-generation", "aidlc log", "aidlc state", "npm test");
    expect(named).toContain(`${NOT_HERE} "npm test" (it may have been approved in another copy), so it runs here ` +
      "only after the person approves it here.");
    expect(named).toContain(`--decision "${ELSEWHERE_QUESTION}"`);
    expect(named).not.toContain("apply it without asking again");
    const plain = verificationCommandRecovery("code-generation", "aidlc log", "aidlc state");
    expect(plain).toContain(
      "If the person's Approve for this command is already recorded in this copy of the project, apply it without asking again.",
    );
    expect(plain).toContain('--decision "Use this command to verify each completed Unit?"');
  });
});

describe("t341 human authority, attempt boundaries, and scoped approval", () => {
  test("skeleton always needs the person's reply and a fresh human, including under autonomy", async () => {
    const dir = project(true);
    expect((await pass(dir, "skeleton")).human_required).toBe(true);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "skeleton")).toThrow("requires the person's reply to this question");
    expect(() => approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint")).toThrow();
    expect(approvals(dir)).toEqual([]);
    // The conductor read their approval; the receipt carries their own words.
    human(dir, "skeleton", "looks right, ship it");
    const approved = approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint");
    expect(approved.approved).toBe(true);
    const gate = approvals(dir).at(-1)!;
    expect(auditBlockField(gate.block, "Person Reply")).toBe("looks right, ship it");
    for (const [key, value] of Object.entries({
      Unit: "alpha", Stage: "code-generation", Stages: STAGES.join(", "),
      "Gate Scope": "unit-end", Checkpoint: "walking-skeleton",
      Fingerprint: approved.fingerprint, "Run floor": approved.run_floor,
    })) expect(auditBlockField(gate.block, key)).toBe(value);
    await pass(dir, "skeleton");
    expect(() => approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint")).toThrow("--action ask");
    expect(approvals(dir)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The person's reply to this question is their presence: a decision the
  // agent recorded after it never makes them answer the question again.
  test("a reply on record for the question records the agent's reading without a second reply", async () => {
    const dir = project();
    await pass(dir, "skeleton");
    human(dir, "skeleton", "looks right, ship it");
    appendAuditEntry("QUESTION_ANSWERED", { Stage: "code-generation", Details: "an unrelated answer" }, dir);
    const approved = approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint");
    expect(approved.approved).toBe(true);
    expect(auditBlockField(approvals(dir).at(-1)!.block, "Person Reply")).toBe("looks right, ship it");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Two replies under the question: the decision's words are both, and its row names both messages, oldest first,
  // ending with the latest, as a stage gate's row names its window.
  const turnMessages = (dir: string) => readAuditShardEvents(dir).filter((row) => row.event === "HUMAN_TURN")
    .map((row) => auditBlockField(row.block, "Message Id"));

  test("an approval on two replies names both messages its words came in", async () => {
    const dir = project();
    await pass(dir, "skeleton");
    human(dir, "skeleton", "looks right");
    submitCommandChoice(dir, "t341-checkpoint", "ship it");
    approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint");
    const gate = approvals(dir).at(-1)!;
    const ids = turnMessages(dir).slice(-2);
    expect(auditBlockField(gate.block, "Message Ids")).toBe(ids.join(","));
    expect(auditBlockField(gate.block, "Message Id")).toBe(ids[1]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a change request on two replies names both messages its words came in", async () => {
    const dir = project();
    await pass(dir, "skeleton");
    human(dir, "skeleton", "not yet");
    submitCommandChoice(dir, "t341-checkpoint", "the title should say Orders");
    rejectConstructionCheckpoint(dir, "alpha", "skeleton", "Request Changes", "Rename the title to Orders", "t341-checkpoint");
    const rejected = readAuditShardEvents(dir).filter((row) => row.event === "GATE_REJECTED").at(-1)!;
    const ids = turnMessages(dir).slice(-2);
    expect(auditBlockField(rejected.block, "Message Ids")).toBe(ids.join(","));
    expect(auditBlockField(rejected.block, "Message Id")).toBe(ids[1]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a question with no reply yet waits for one, and none open names the ask", async () => {
    const dir = project();
    await pass(dir, "skeleton");
    expect(() => approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint"))
      .toThrow("no such question is open");
    const asked = cli(dir, "bolt", ["checkpoint", "--action", "ask", "--unit", "alpha", "--kind", "skeleton", "--session", "t341-checkpoint"]);
    expect(asked.code, asked.out).toBe(0);
    expect(() => approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint"))
      .toThrow("none is on record yet");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("ordinary checkpoints autoapprove only under a recorded autonomous grant", async () => {
    const dir = project(true);
    expect((await pass(dir)).human_required).toBe(false);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    expect(auditBlockField(approvals(dir).at(-1)!.block, "Autonomous")).toBe("true");
    const gated = project();
    await pass(gated);
    writeFileSync(seededStateFile(gated), setField(readFileSync(seededStateFile(gated), "utf-8"),
      "Construction Autonomy Mode", "autonomous"));
    expect(() => approveConstructionCheckpoint(gated, "alpha", "unit")).toThrow("requires the person's reply to this question");
    human(gated);
    expect(approveConstructionCheckpoint(gated, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("later unrelated Unit source/artifact changes preserve prior approval", async () => {
    const dir = project(true);
    await pass(dir);
    const approved = approveConstructionCheckpoint(dir, "alpha", "unit");
    writeFileSync(join(dir, "src", "beta.ts"), "export const beta = 42;\n");
    writeFileSync(artifact(dir, "beta", "functional-design"), "# Beta changed\n");
    const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
    expect(current.fingerprint).toBe(approved.fingerprint);
    expect(current.verified).toBe(true);
    expect(current.approved).toBe(true);
    writeFileSync(join(dir, "src", "alpha.ts"), "export const alpha = 42;\n");
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("stage-major skeleton approval survives later stage starts", async () => {
    const dir = project(true, "stage-major");
    await pass(dir, "skeleton");
    human(dir, "skeleton");
    const approved = approveConstructionCheckpoint(dir, "alpha", "skeleton", "Approve", "t341-checkpoint");
    for (const Stage of STAGES) appendAuditEntry("STAGE_STARTED", { Stage }, dir);
    writeFileSync(join(dir, "src", "beta.ts"), "export const beta = 2;\n");
    const current = resolveConstructionCheckpoint(dir, "alpha", "skeleton");
    expect(current.fingerprint).toBe(approved.fingerprint);
    expect(current.approved).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("workflow restarts and jumps revoke proof even with identical artifacts", async () => {
    for (const event of ["WORKFLOW_STARTED", "STAGE_JUMPED"]) {
      const dir = project(true);
      await pass(dir);
      approveConstructionCheckpoint(dir, "alpha", "unit");
      appendAuditEntry(event, { Stage: "functional-design" }, dir);
      const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
      expect(current.verified).toBe(false);
      expect(current.approved).toBe(false);
      expect(current.ready).toBe(false);
      complete(dir, "alpha");
      expect(resolveConstructionCheckpoint(dir, "alpha", "unit").verified).toBe(false);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("rejection needs a human even in autonomy and resets only that Unit's stages", async () => {
    const dir = project(true);
    await pass(dir);
    approveConstructionCheckpoint(dir, "alpha", "unit");
    await pass(dir, "unit", "beta");
    approveConstructionCheckpoint(dir, "beta", "unit");
    expect(() => rejectConstructionCheckpoint(dir, "alpha", "unit", "Request Changes", "Fix alpha", "t341-checkpoint")).toThrow();
    expect(readAuditShardEvents(dir).filter((entry) => entry.event === "GATE_REJECTED")).toEqual([]);
    human(dir, "unit", "Request Changes");
    // With no reason passed, the person's own words are the reason; one on more than one line is refused.
    expect(() => rejectConstructionCheckpoint(dir, "alpha", "unit", "Request Changes", "first\nsecond", "t341-checkpoint")).toThrow("reason");
    const priorFloor = latestMainWorkflowStageRunFloorForProject(dir, STAGES[0], true, "beta");
    const rejected = rejectConstructionCheckpoint(dir, "alpha", "unit", "Request Changes", "Fix alpha", "t341-checkpoint");
    expect(rejected.approved).toBe(false);
    expect(rejected.verified).toBe(false);
    const row = readAuditShardEvents(dir).filter((entry) => entry.event === "GATE_REJECTED").at(-1)!;
    expect(auditBlockField(row.block, "Gate Stages")).toBe(STAGES.join(", "));
    expect(auditBlockField(row.block, "Unit")).toBe("alpha");
    expect(auditBlockField(row.block, "Feedback")).toBe("Fix alpha");
    for (const slug of STAGES) {
      expect(latestMainWorkflowStageRunFloorForProject(dir, slug, true, "alpha")).toStartWith("GATE_REJECTED:");
      expect(latestMainWorkflowStageRunFloorForProject(dir, slug, true, "beta")).toBe(priorFloor);
    }
    expect(resolveConstructionCheckpoint(dir, "beta", "unit").approved).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("proof and source manifest paths refuse symlink redirection", async () => {
    const dir = project();
    const root = seededRecordDir(dir);
    const destination = join(root, "redirect");
    mkdirSync(destination);
    symlinkSync(destination, join(root, ".aidlc-construction-checkpoints"), process.platform === "win32" ? "junction" : "dir");
    await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow();
    // Unlink the junction itself; Bun's rmSync can fail on Windows junctions.
    fs.unlinkSync(join(root, ".aidlc-construction-checkpoints"));
    expect(fs.existsSync(destination)).toBe(true);
    const manifest = join(root, "construction", "alpha", "code-generation", "source-manifest.json");
    writeFileSync(join(destination, "manifest.json"), readFileSync(manifest));
    rmSync(manifest);
    symlinkSync(join(destination, "manifest.json"), manifest);
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").ready).toBe(false);
  });
});

describe("t341 review evidence is independent of project check success", () => {
  // Two Units that both add code to one shared file, each reviewed on its own
  // build, as a Unit-by-Unit walk over a small change does.
  function shareFile(dir: string): void {
    writeFileSync(join(dir, "src", "shared.ts"), "export const shared = 1;\n");
    for (const unit of ["alpha", "beta"]) {
      for (const slug of STAGES) {
        if (!findStageBySlug(slug)!.workspace_requires) continue;
        writeFileSync(join(seededRecordDir(dir), "construction", unit, slug, "source-manifest.json"), JSON.stringify({
          stage: slug, unit, version: 1, writes: [{ path: `src/${unit}.ts` }, { path: "src/shared.ts" }],
        }));
      }
    }
  }

  function reviewUnit(dir: string, unit: string): void {
    for (const slug of STAGES) {
      const definition = findStageBySlug(slug)!;
      if (!definition.reviewer) continue;
      const fields: Record<string, string> = {
        Stage: slug, Unit: unit, Reviewer: definition.reviewer, Iteration: "1",
        "Artifact Fingerprint": reviewArtifactFingerprint(dir, definition, unit)!,
      };
      if (definition.workspace_requires) {
        const listing = workspaceSourceListing(dir)!;
        const manifest = readUnitSourceManifest(dir, slug, unit);
        if (!manifest.ok) throw new Error(manifest.reason);
        fields["Source Fingerprint"] = workspaceSourceFingerprint(dir)!;
        fields["Unit Source Fingerprint"] = writeUnitSourceSnapshot(dir, slug, unit,
          listing, manifest, manifest.rawBytesSha256);
      }
      appendAuditEntry("REVIEW_REQUESTED", fields, dir);
      appendAuditEntry("REVIEW_COMPLETED", {
        ...fields, Verdict: "READY",
        ...(fields["Source Fingerprint"] ? { "Request Source Fingerprint": fields["Source Fingerprint"] } : {}),
      }, dir);
    }
  }

  for (const changeControl of ["strict", "relaxed", "off"]) {
    const edit = changeControl === "strict" ? "asks again" : "is accepted too";
    test(`a later Unit's reviewed build of a shared file keeps an approved Unit approved; a person's edit ${edit} (${changeControl})`, async () => {
      const dir = project();
      writeFileSync(seededStateFile(dir), setField(setField(state(), "Review Override", "advisory"),
        "Change Control", changeControl));
      shareFile(dir);
      reviewUnit(dir, "alpha");
      expect((await pass(dir)).ready).toBe(true);
      human(dir);
      const approved = approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint");
      expect(approved.approved).toBe(true);
      // beta's own build adds to the shared file, and beta's review records it.
      writeFileSync(join(dir, "src", "shared.ts"), "export const shared = 1;\nexport const beta = 2;\n");
      reviewUnit(dir, "beta");
      const current = resolveConstructionCheckpoint(dir, "alpha", "unit");
      expect(current.errors).toEqual([]);
      expect(current.fingerprint).toBe(approved.fingerprint);
      expect(current.approved).toBe(true);
      expect(current.rereview).toBeFalsy();
      // An edit after that matches no review. Under relaxed and off it is an
      // accepted change and alpha's approval stands; under strict the
      // checkpoint names the one review that re-checks alpha's code.
      writeFileSync(join(dir, "src", "shared.ts"), "export const shared = 3;\n");
      const edited = resolveConstructionCheckpoint(dir, "alpha", "unit");
      if (changeControl !== "strict") {
        expect(edited.errors).toEqual([]);
        expect(edited.fingerprint).toBe(approved.fingerprint);
        expect(edited.approved).toBe(true);
        expect(edited.rereview).toBeFalsy();
        return;
      }
      expect(edited.approved).toBe(false);
      expect(edited.errors).toEqual(["code-generation: current artifact/source-bound terminal review evidence is required."]);
      expect(edited.rereview).toMatchObject({ stage: "code-generation", iteration: 2 });
      expect(edited.rereview?.command).toContain("--unit alpha --iteration 2");
      await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow(edited.rereview!.command);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("requires current paired reviews; relaxed accepts a later edit of claimed source, strict re-checks it", async () => {
    const dir = project();
    writeFileSync(seededStateFile(dir), setField(state(), "Review Override", "advisory"));
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").ready).toBe(false);
    for (const slug of STAGES) {
      const definition = findStageBySlug(slug)!;
      if (!definition.reviewer) continue;
      const fields: Record<string, string> = {
        Stage: slug, Unit: "alpha", Reviewer: definition.reviewer, Iteration: "1",
        "Artifact Fingerprint": reviewArtifactFingerprint(dir, definition, "alpha")!,
      };
      if (definition.workspace_requires) {
        const listing = workspaceSourceListing(dir)!;
        const manifest = readUnitSourceManifest(dir, slug, "alpha");
        expect(manifest.ok).toBe(true);
        if (!manifest.ok) throw new Error(manifest.reason);
        fields["Source Fingerprint"] = workspaceSourceFingerprint(dir)!;
        fields["Unit Source Fingerprint"] = writeUnitSourceSnapshot(dir, slug, "alpha",
          listing, manifest, manifest.rawBytesSha256);
      }
      appendAuditEntry("REVIEW_REQUESTED", fields, dir);
      appendAuditEntry("REVIEW_COMPLETED", {
        ...fields, Verdict: "READY",
        ...(fields["Source Fingerprint"] ? { "Request Source Fingerprint": fields["Source Fingerprint"] } : {}),
      }, dir);
    }
    const verified = await pass(dir);
    expect(verified.ready).toBe(true);
    human(dir);
    expect(approveConstructionCheckpoint(dir, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    writeFileSync(join(dir, "src", "beta.ts"), "export const beta = 99;\n");
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    writeFileSync(seededStateFile(dir), setField(readFileSync(seededStateFile(dir), "utf-8"),
      "Change Control", "relaxed"));
    writeFileSync(join(dir, "src", "alpha.ts"), "export const alpha = 99;\n");
    expect(resolveConstructionCheckpoint(dir, "alpha", "unit").approved).toBe(true);
    writeFileSync(seededStateFile(dir), setField(readFileSync(seededStateFile(dir), "utf-8"),
      "Change Control", "strict"));
    await expect(verifyConstructionCheckpoint(dir, "alpha", "unit")).rejects.toThrow("review");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t341 response-bound checkpoint decisions", () => {
  const session = "checkpoint-consent";
  const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" };
  const route = (kind = "unit", id = session) => ["checkpoint", "--unit", "alpha", "--kind", kind, "--session", id];

  test("an unverified checkpoint cannot ask or pre-collect consent for a later verification", async () => {
    const pd = project();
    recordCommand(pd, "exit 0");
    expect(resolveConstructionCheckpoint(pd, "alpha", "unit")).toMatchObject({ ready: true, verified: false });
    const asked = cli(pd, "bolt", [...route(), "--action", "ask"], env);
    expect(asked.code).not.toBe(0);
    expect(asked.out).toMatch(/verify.*first/i);
    submitCommandChoice(pd, session, "Approve", env);
    expect((await verifyConstructionCheckpoint(pd, "alpha", "unit")).verified).toBe(true);
    const approve = () => cli(pd, "bolt", [...route(), "--action", "approve", "--user-input", "Approve"], env);
    expect(approve().code).not.toBe(0);
    expect(approvals(pd)).toEqual([]);
    expect(cli(pd, "bolt", [...route(), "--action", "ask"], env).code).toBe(0);
    submitCommandChoice(pd, session, "Approve", env);
    expect(approve().code).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("re-verifying identical evidence withdraws every session's question and binds fresh consent to the new proof", async () => {
    const pd = project();
    const first = await pass(pd);
    for (const id of [session, "another-checkpoint-session"]) {
      expect(cli(pd, "bolt", [...route("unit", id), "--action", "ask"], env).code).toBe(0);
      submitCommandChoice(pd, id, "Approve", env);
    }
    const previous = readProtectedQuestion(pd, session)!;
    const response = readProtectedResponse(pd, session)!;
    const checked = await verifyConstructionCheckpoint(pd, "alpha", "unit");
    expect(checked.verified).toBe(true);
    expect(checked.fingerprint).toBe(first.fingerprint);
    expect(checked.verification!.id).not.toBe(first.verification!.id);
    for (const id of [session, "another-checkpoint-session"]) {
      expect(readProtectedQuestion(pd, id)).toBeNull();
      expect(readProtectedResponse(pd, id)).toBeNull();
      submitCommandChoice(pd, id, "Approve", env);
      expect(readProtectedResponse(pd, id)).toBeNull();
      expect(cli(pd, "bolt", [...route("unit", id), "--action", "approve", "--user-input", "Approve"], env).code).not.toBe(0);
    }
    // Restoring the retired mailbox cannot turn the old proof into current consent.
    writeFileSync(join(pd, protectedQuestionRelativePath(pd, session)), JSON.stringify(previous));
    writeProtectedResponse(pd, response);
    expect(cli(pd, "bolt", [...route(), "--action", "approve", "--user-input", "Approve"], env).code).not.toBe(0);
    expect(approvals(pd)).toEqual([]);
    expect(cli(pd, "bolt", [...route(), "--action", "ask"], env).code).toBe(0);
    submitCommandChoice(pd, session, "Approve", env);
    expect(cli(pd, "bolt", [...route(), "--action", "approve", "--user-input", "Approve"], env).code).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a failed re-verification withdraws an unanswered checkpoint before it executes", async () => {
    const pd = project();
    await pass(pd);
    expect(cli(pd, "bolt", [...route(), "--action", "ask"], env).code).toBe(0);
    writeCheck(pd, "process.exit(1);\n");
    expect((await verifyConstructionCheckpoint(pd, "alpha", "unit")).verified).toBe(false);
    expect(readProtectedQuestion(pd, session)).toBeNull();
    submitCommandChoice(pd, session, "Approve", env);
    expect(readProtectedResponse(pd, session)).toBeNull();
    expect(cli(pd, "bolt", [...route(), "--action", "ask"], env).code).not.toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each(["unit", "skeleton"])("%s refuses a prompt from before the question, cross-session choices, and consumed responses", async (kind) => {
    const pd = project();
    await pass(pd, kind as "unit" | "skeleton");
    submitCommandChoice(pd, session, "hello", env);
    const decide = (id = session) => cli(pd, "bolt", [...route(kind, id), "--action", "approve", "--user-input", "Approve"], env);
    expect(decide().code).not.toBe(0);
    expect(approvals(pd)).toEqual([]);
    const asked = cli(pd, "bolt", [...route(kind), "--action", "ask"], env);
    expect(asked.code, asked.out).toBe(0);
    expect(decide().code).not.toBe(0);
    submitCommandChoice(pd, "other-session", "Approve", env);
    expect(decide().code).not.toBe(0);
    submitCommandChoice(pd, session, "Approve", env);
    expect(decide("other-session").code).not.toBe(0);
    expect(approvals(pd)).toEqual([]);
    const approved = decide();
    expect(approved.code, approved.out).toBe(0);
    expect(JSON.parse(approved.out).approved).toBe(true);
    expect(readProtectedQuestion(pd, session)).toBeNull();
    expect(readProtectedResponse(pd, session)).toBeNull();
    submitCommandChoice(pd, session, "hello", env);
    expect(decide().code).not.toBe(0);
    expect(approvals(pd)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("re-presentation rotates consent and changed evidence must be presented again", async () => {
    const pd = project();
    await pass(pd);
    const ask = () => {
      const result = cli(pd, "bolt", [...route(), "--action", "ask"], env);
      expect(result.code, result.out).toBe(0);
    };
    const approve = () => cli(pd, "bolt", [...route(), "--action", "approve", "--user-input", "Approve"], env);
    ask();
    submitCommandChoice(pd, session, "Approve", env);
    const old = readProtectedResponse(pd, session)!;
    ask();
    writeProtectedResponse(pd, old);
    expect(approve().code).not.toBe(0);
    submitCommandChoice(pd, session, "Approve", env);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
    complete(pd, "alpha");
    await pass(pd);
    const stale = approve();
    expect(stale.code).not.toBe(0);
    expect(stale.out).toContain("--action ask");
    expect(approvals(pd)).toEqual([]);
    ask();
    submitCommandChoice(pd, session, "Approve", env);
    expect(approve().code).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an audit append failure retains the one-shot response for a safe retry", async () => {
    const pd = project();
    await pass(pd);
    human(pd);
    const shard = readAuditShardEvents(pd)[0].shard;
    const originalOpen = fs.openSync;
    const failedAppend = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (path === shard && typeof flags === "number" && (flags & fs.constants.O_APPEND) !== 0) {
        throw Object.assign(new Error("Audit shard is not writable"), { code: "EACCES" });
      }
      return originalOpen(path, flags, mode);
    });
    try {
      expect(() => approveConstructionCheckpoint(pd, "alpha", "unit", "Approve", "t341-checkpoint")).toThrow("Audit shard is not writable");
    } finally {
      failedAppend.mockRestore();
    }
    expect(approvals(pd)).toEqual([]);
    expect(approveConstructionCheckpoint(pd, "alpha", "unit", "Approve", "t341-checkpoint").approved).toBe(true);
    expect(readProtectedResponse(pd, "t341-checkpoint")).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("presence bypass never replaces a response", async () => {
    const pd = project(true);
    await pass(pd);
    const bypass = { ...env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
    const reject = () => cli(pd, "bolt", [...route(), "--action", "reject", "--user-input", "Request Changes", "--reason", "Fix alpha"], bypass);
    expect(reject().code).not.toBe(0);
    expect(cli(pd, "bolt", [...route(), "--action", "approve", "--user-input", "Approve"], bypass).code).not.toBe(0);
    const autonomous = cli(pd, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "approve"], env);
    expect(autonomous.code, autonomous.out).toBe(0);
    expect(cli(pd, "bolt", [...route(), "--action", "ask"], env).code).toBe(0);
    submitCommandChoice(pd, session, "Request Changes", env);
    expect(reject().code).toBe(0);
    expect(readProtectedResponse(pd, session)).toBeNull();
    expect(readAuditShardEvents(pd).filter((row) => row.event === "GATE_REJECTED")).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test.each(["verification-first", "policy-first"])("one reply answers only the active protected question: %s", (order) => {
    const pd = project();
    const verification = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "exit 0", "--session", session];
    const policy = ["--stage", "code-generation", "--checkpoint", "construction-policy", "--field", "Construction Iteration", "--value", "stage-major", "--session", session];
    const [first, second] = order === "verification-first" ? [verification, policy] : [policy, verification];
    for (const identity of [first, second]) {
      const asked = cli(pd, "log", ["decision", ...identity, "--decision", "Approve this proposal?", "--options", "Approve,Request Changes"], env);
      expect(asked.code, asked.out).toBe(0);
      if (identity === first) submitCommandChoice(pd, session, "Approve", env);
    }
    const activePolicy = order === "verification-first";
    expect(readProtectedQuestion(pd, session)?.kind).toBe(activePolicy ? "construction-policy" : "verification-command");
    expect(readProtectedResponse(pd, session)).toBeNull();
    submitCommandChoice(pd, session, "Approve", env);
    expect(readProtectedResponse(pd, session)?.words).toBe("Approve");
    const answer = (identity: string[]) => cli(pd, "log", ["answer", ...identity, "--details", "Approve"], env);
    // Try the retired question both before and after consuming the active one.
    expect(answer(first).code).not.toBe(0);
    const accepted = answer(second);
    expect(accepted.code, accepted.out).toBe(0);
    expect(answer(first).code).not.toBe(0);
    const receipts = readAuditShardEvents(pd).filter((row) => ["VERIFICATION_COMMAND_RECORDED", "CONSTRUCTION_POLICY_RECORDED"].includes(row.event));
    expect(receipts.map((row) => row.event)).toEqual([activePolicy ? "CONSTRUCTION_POLICY_RECORDED" : "VERIFICATION_COMMAND_RECORDED"]);
    expect(humanActedSinceGate(pd)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t341 protected question interleaving", () => {
  const session = "protected-interleaving";
  const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" };
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", "bun test", "--session", session];
  const prompt = "Use this exact verification command?";
  const ask = (pd: string) => {
    const result = cli(pd, "log", ["decision", ...identity, "--decision", prompt, "--options", "Approve,Request Changes"], env);
    expect(result.code, result.out).toBe(0);
    return JSON.parse(result.out) as { challengeFile: string; challengeId: string };
  };
  const answer = (pd: string) => cli(pd, "log", ["answer", ...identity, "--details", "Approve"], env);
  const receipts = (pd: string) => readAuditShardEvents(pd).filter((row) => row.event === "VERIFICATION_COMMAND_RECORDED");

  test.each(["same-session", "unknown-session", "lifecycle-gate"])("%s withdraws the pending question before an unrelated Approve", (interleaving) => {
    const pd = project();
    if (interleaving === "lifecycle-gate") {
      writeFileSync(seededStateFile(pd), readFileSync(seededStateFile(pd), "utf-8").replace(
        "## Stage Progress", "## Stage Progress\n### INCEPTION PHASE\n- [-] delivery-planning — EXECUTE",
      ));
      const output = join(seededRecordDir(pd), "inception", "delivery-planning");
      mkdirSync(output, { recursive: true });
      for (const name of findStageBySlug("delivery-planning")!.produces ?? []) {
        writeFileSync(join(output, artifactFilename(name)), `# ${name}\n`);
      }
    }
    ask(pd);
    // An unrelated session's consent is retained only when the new question has
    // a known owner. A gate or unresolved owner retires every session's mailbox.
    const other = mintProtectedQuestion(pd, { kind: "verification-command", session: "other", target: { commandSha256: "a".repeat(64) } });
    submitCommandChoice(pd, "other", "Approve", env);
    if (interleaving === "lifecycle-gate") {
      const gate = cli(pd, "state", ["gate-start", "delivery-planning"], {
        ...env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1", AIDLC_SKIP_REVIEWER_GATE_GUARD: "1",
        AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      });
      expect(gate.code, gate.out).toBe(0);
      expect(readAuditShardEvents(pd).some((row) => row.event === "STAGE_AWAITING_APPROVAL" && auditBlockField(row.block, "Stage") === "delivery-planning")).toBe(true);
    } else {
      if (interleaving === "unknown-session") expect(resolveSessionIdFromAncestry(pd)).toBeNull();
      const unrelated = cli(pd, "log", ["decision", "--stage", "code-generation", "--decision", "Approve the unrelated naming proposal?",
        ...(interleaving === "same-session" ? ["--session", session] : [])], env);
      expect(unrelated.code, unrelated.out).toBe(0);
    }
    expect(readProtectedQuestion(pd, session)).toBeNull();
    expect(readProtectedQuestion(pd, "other")?.challengeId ?? null).toBe(interleaving === "same-session" ? other.challengeId : null);
    expect(readProtectedResponse(pd, "other")?.words ?? null).toBe(interleaving === "same-session" ? "Approve" : null);
    submitCommandChoice(pd, session, "Approve", env);
    expect(readProtectedResponse(pd, session)).toBeNull();
    const refused = answer(pd);
    expect(refused.code, refused.out).not.toBe(0);
    expect(refused.out).toContain("verification-command");
    expect(receipts(pd)).toEqual([]);
    ask(pd);
    submitCommandChoice(pd, session, "Approve", env);
    const accepted = answer(pd);
    expect(accepted.code, accepted.out).toBe(0);
    expect(receipts(pd)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("rendered question text binds picker replies; absent text falls back to the exclusive question", () => {
    const pd = project();
    const submit = (toolInput?: unknown) => {
      const result = childProcess.spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: pd, encoding: "utf-8", env: { ...env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: session,
          tool_input: toolInput, tool_response: { answers: { choice: "Approve" } } }),
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    };
    const decision = ask(pd);
    expect(decision.challengeFile).toBe(protectedQuestionRelativePath(pd, session));
    expect(decision.challengeId).toMatch(/^[a-f0-9]{32}$/);
    for (const input of [
      { questions: [{ question: "Approve the unrelated proposal?" }] },
      { question: `${prompt} ` },
      { questions: [{ question: "Unrelated?" }, { question: prompt }] },
    ]) {
      submit(input);
      expect(readProtectedResponse(pd, session)).toBeNull();
      expect(answer(pd).code).not.toBe(0);
    }
    expect(receipts(pd)).toEqual([]);
    for (const input of [{ questions: [{ question: prompt }] }, { question: prompt }, undefined]) {
      ask(pd);
      submit(input);
      expect(readProtectedResponse(pd, session)?.choice).toBe("Approve");
      const accepted = answer(pd);
      expect(accepted.code, accepted.out).toBe(0);
    }
    expect(receipts(pd)).toHaveLength(3);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // From a live Claude Code run: the agent recorded the question, then asked it
  // in the picker with the command added. The person's Approve there was not
  // kept, so the checkpoint asked again, refused that picker too, and they had
  // to type it: three answers to one question.
  test("a picker approval answers the question however the agent worded it; several picks or other options do not", () => {
    const pd = project();
    const shown = `${prompt} \`bun test\``;
    const pick = (labels: string[], picked: string | string[], multiSelect = false, question = shown) => {
      const result = childProcess.spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: pd, encoding: "utf-8", env: { ...env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: session,
          tool_input: { questions: [{ question, multiSelect, options: labels.map((label) => ({ label })) }] },
          tool_response: { answers: { [question]: picked } } }),
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    };
    ask(pd);
    pick(["Approve", "Request Changes"], "Approve", true);
    pick(["Yes", "No"], "Yes");
    // A picker sharing one label with the question is some other question,
    // whichever option the person picked there.
    pick(["Approve", "Rename it"], "Rename it");
    pick(["Approve", "Rename it"], "Approve");
    // Nor is a picker offering only one of its choices, or one twice.
    pick(["Approve"], "Approve");
    pick(["Approve", "Approve", "Request Changes"], "Approve");
    // Under the exact recorded question too, a picker offering another option
    // is some other question.
    pick(["Approve", "Rename it"], "Rename it", false, prompt);
    // Several picks are no one choice, even under the exact recorded question.
    pick(["Approve", "Request Changes"], "Approve", true, prompt);
    pick(["Approve", "Request Changes"], ["Approve", "Request Changes"], false, prompt);
    expect(readProtectedResponse(pd, session)).toBeNull();
    expect(answer(pd).code).not.toBe(0);
    expect(receipts(pd)).toEqual([]);
    pick(["Approve (Recommended)", "Request Changes"], "Approve");
    expect(readProtectedResponse(pd, session)?.choice).toBe("Approve");
    const accepted = answer(pd);
    expect(accepted.code, accepted.out).toBe(0);
    expect(receipts(pd)).toHaveLength(1);
    // Recorded once, the command is the one every later checkpoint runs, so no checkpoint asks for it again.
    const setter = cli(pd, "state", ["set-construction-verification-command", "bun test"], env);
    expect(setter.code, setter.out).toBe(0);
    expect(authorizedVerificationCommand(pd, readFileSync(seededStateFile(pd), "utf-8"))?.command).toBe("bun test");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Codex retains rendered question text when forwarding a structured selection", () => {
    const pd = project();
    const adapter = join(AIDLC_SRC, "../../codex/.codex/hooks/aidlc-codex-adapter.ts");
    ask(pd);
    // A picker offering none of the question's choices pairs by its text, so
    // the unrelated one is refused only when the adapter forwards that text.
    for (const [question, labels] of [["An unrelated question?", ["Yes", "No"]], [prompt, ["Approve", "Request Changes"]]] as const) {
      const submitted = childProcess.spawnSync(process.execPath, [adapter, "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: pd, encoding: "utf-8", env: { ...env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd },
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "request_user_input", session_id: session,
          tool_input: { questions: [{ id: "choice", question, options: labels.map((label) => ({ label })) }] },
          tool_response: JSON.stringify({ answers: { choice: { answers: [labels[0]] } } }) }),
      });
      expect(submitted.status, `${submitted.stdout}${submitted.stderr}`).toBe(0);
      if (question !== prompt) {
        expect(readProtectedResponse(pd, session)).toBeNull();
        expect(answer(pd).code).not.toBe(0);
        expect(receipts(pd)).toEqual([]);
      }
    }
    const accepted = answer(pd);
    expect(accepted.code, accepted.out).toBe(0);
    expect(receipts(pd)).toHaveLength(1);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Plan Approval and protected questions replace each other's challenge and response; conflicts record neither", () => {
    const pd = project();
    const plan: PlanApprovalRuntimeChallenge = {
      version: 1, session, challengeId: "plan-challenge", targetId: "stage:code-generation", intentId: "intent",
      runFloor: "floor", fingerprint: "sha256:plan", questionsFile: "questions.md", promptSha256: "sha256:prompt",
      directiveEpoch: "epoch", sourceFloor: "source", markerRevision: 1, plannedSourceSha256: "sha256:source",
      options: ["Approve Plan", "Request Changes"], requireExactOptionLabels: true, hashedOptionLabels: false,
    };
    writePlanApprovalChallenge(pd, plan);
    writePlanApprovalResponse(pd, { version: 1, session, challengeId: plan.challengeId, choice: "Approve Plan", responseSha256: "a".repeat(64) });
    ask(pd);
    expect(readPlanApprovalChallenge(pd, session)).toBeNull();
    expect(readPlanApprovalResponse(pd, session)).toBeNull();
    submitCommandChoice(pd, session, "Approve", env);
    expect(readProtectedResponse(pd, session)?.words).toBe("Approve");
    writePlanApprovalChallenge(pd, plan);
    expect(readProtectedQuestion(pd, session)).toBeNull();
    expect(readProtectedResponse(pd, session)).toBeNull();
    submitCommandChoice(pd, session, "Approve Plan", env);
    expect(readPlanApprovalResponse(pd, session)?.words).toBe("Approve Plan");
    // Ordinary decisions deliberately do not withdraw mature Plan Approval.
    const ordinary = cli(pd, "log", ["decision", "--stage", "code-generation", "--decision", "Another question?", "--session", session], env);
    expect(ordinary.code, ordinary.out).toBe(0);
    expect(readPlanApprovalChallenge(pd, session)?.challengeId).toBe(plan.challengeId);
    ask(pd);
    writeFileSync(join(pd, planApprovalChallengeRelativePath(pd, session)), JSON.stringify(plan));
    submitCommandChoice(pd, session, "Approve", env);
    expect(readPlanApprovalChallenge(pd, session)).toBeNull();
    expect(readPlanApprovalResponse(pd, session)).toBeNull();
    expect(readProtectedQuestion(pd, session)).toBeNull();
    expect(readProtectedResponse(pd, session)).toBeNull();
    expect(answer(pd).code).not.toBe(0);
    expect(receipts(pd)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("target digests canonicalize nested keys but bind content and ordered members", () => {
    const pd = project();
    const target = { units: ["alpha", "beta"], commandSha256s: { beta: "b", alpha: "a" } };
    mintProtectedQuestion(pd, { kind: "checkpoint-approval", session, target });
    submitCommandChoice(pd, session, "Approve", env);
    const reordered = { commandSha256s: { alpha: "a", beta: "b" }, units: ["alpha", "beta"] };
    expect(protectedTargetDigest(reordered)).toBe(protectedTargetDigest(target));
    for (const changed of [{ ...target, units: ["beta", "alpha"] }, { ...target, commandSha256s: { alpha: "changed", beta: "b" } }]) {
      expect(() => requireProtectedResponse(pd, session, {
        kind: "checkpoint-approval", targetDigest: protectedTargetDigest(changed), choice: "Approve",
      })).toThrow("--action ask");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t341 a checkpoint finds the session it runs in", () => {
  const own = "t341-own-session";
  const inSession = { ...process.env, AIDLC_SESSION_OVERRIDE: own, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
  const route = (action: string, ...extra: string[]) =>
    ["checkpoint", "--action", action, "--unit", "alpha", "--kind", "unit", ...extra];

  test("asking and approving need no --session", async () => {
    const pd = project();
    await pass(pd);
    const asked = cli(pd, "bolt", route("ask"), inSession);
    expect(asked.code, asked.out).toBe(0);
    expect(readProtectedQuestion(pd, own)).not.toBeNull();
    submitCommandChoice(pd, own, "Approve");
    const approved = cli(pd, "bolt", route("approve", "--user-input", "Approve"), inSession);
    expect(approved.code, approved.out).toBe(0);
    expect(approvals(pd).map((row) => auditBlockField(row.block, "Session"))).toEqual([own]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a blank --session is the same as none", async () => {
    const pd = project();
    await pass(pd);
    const asked = cli(pd, "bolt", route("ask", "--session", " "), inSession);
    expect(asked.code, asked.out).toBe(0);
    expect(readProtectedQuestion(pd, own)).not.toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a session that cannot be found is named in one line, and nothing is asked", async () => {
    const pd = project();
    await pass(pd);
    const { AIDLC_SESSION_OVERRIDE: _session, AIDLC_SESSION_OVERRIDE_SOURCE: _source, ...outside } = process.env;
    const asked = cli(pd, "bolt", route("ask"), outside);
    expect(asked.code).not.toBe(0);
    expect(asked.out).toContain("Could not tell which session this is.");
    expect(readAuditShardEvents(pd).filter((row) => row.event === "DECISION_RECORDED" &&
      auditBlockField(row.block, "Checkpoint") === "Construction Unit Approval")).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("two sessions claiming the process get the resolver's own way out, and nothing is asked", async () => {
    const pd = project();
    await pass(pd);
    writeSessionPidEntry(pd, process.pid, "t341-owner");
    const { AIDLC_SESSION_OVERRIDE_SOURCE: _source, ...rest } = process.env;
    const asked = cli(pd, "bolt", route("ask"), { ...rest, AIDLC_SESSION_OVERRIDE: "t341-other" });
    expect(asked.code).not.toBe(0);
    expect(asked.out).toContain("conflicts with the owning conversation");
    expect(asked.out).toContain("t341-owner");
    expect(asked.out).not.toContain("Could not tell which session this is.");
    expect(readProtectedQuestion(pd, "t341-other")).toBeNull();
    expect(readProtectedQuestion(pd, "t341-owner")).toBeNull();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // When no session can be found, the agent retries the same action with the
  // session it asked in; the reply the person already gave is never asked again.
  test.each([
    ["approve", "Approve", "GATE_APPROVED"],
    ["reject", "Request Changes", "GATE_REJECTED"],
  ] as const)("with no session to find, a recorded reply to %s goes through on a retry with --session", async (action, reply, event) => {
    const pd = project();
    await pass(pd);
    const { AIDLC_SESSION_OVERRIDE: _session, AIDLC_SESSION_OVERRIDE_SOURCE: _source, ...outside } = process.env;
    const named = "t341-named-session";
    const asked = cli(pd, "bolt", route("ask", "--session", named), outside);
    expect(asked.code, asked.out).toBe(0);
    submitCommandChoice(pd, named, reply, outside);
    const answer = ["--user-input", reply, ...(action === "reject" ? ["--reason", "rename the store"] : [])];
    const missed = cli(pd, "bolt", route(action, ...answer), outside);
    expect(missed.code).not.toBe(0);
    expect(missed.out).toContain("Could not tell which session this is.");
    expect(missed.out).not.toContain("Re-ask");
    expect(readProtectedResponse(pd, named)).not.toBeNull();
    const retried = cli(pd, "bolt", route(action, ...answer, "--session", named), outside);
    expect(retried.code, retried.out).toBe(0);
    expect(readAuditShardEvents(pd).filter((row) => row.event === event)
      .map((row) => auditBlockField(row.block, "Session"))).toEqual([named]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The checkpoint finds its own session, so no shipped step or doc may tell the
  // agent to pass one: an agent told to pass one goes looking for it, and on Kiro
  // that was a permission prompt to read the person's environment.
  test("no shipped step or doc asks the agent for a session to ask, approve, or reject a checkpoint", () => {
    const root = join(import.meta.dir, "..", "..");
    const files = (dir: string): string[] => fs.readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return files(rel);
      return /\.(md|ts)$/.test(entry.name) ? [rel] : [];
    });
    const asksForSession = /checkpoint --action (?:ask|approve|reject)\b.*--session/;
    const hits = ["core", "harness", "docs"].flatMap(files).filter((rel) =>
      readFileSync(join(root, rel), "utf-8").split("\n").some((line) => asksForSession.test(line)));
    expect(hits).toEqual([]);
  });
});
