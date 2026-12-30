// A Unit whose Code Generation step is reopened: its project, and the steps the
// person and the agent take around it, on the real tools. Shared by the unit
// test files on a reopened Unit; each keeps its own cleanup and timeouts.
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "./test-budget.ts";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, runOrchestrateNext, seedAidlcMemory, seedBoltDag, seededRecordDir,
  seededStateFile, toPortablePath,
} from "./fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  artifactFilename, auditBlockField, findStageBySlug, hooksHealthDir, latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents, reviewArtifactFingerprint, sourceBaselineAuditFields, unitGateStatus, writeHookStatusFile,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

export const projects: string[] = [];

export const CG = "code-generation";
export const UNIT = "alpha";
export const REVIEWER = findStageBySlug(CG)!.reviewer!;
export const SESSION = "01995000-7a11-7000-8000-00000000b402";
export const DASH = "\u2014"; // the state file's stage-line separator, an em dash

export type Directive = {
  kind: string;
  stage?: string;
  unit?: string;
  ask_type?: string;
  message?: string;
  plan_approval?: { status?: string; feedback?: string };
  construction_checkpoint?: { unit: string; ready: boolean; verified: boolean };
};

// A solo unit-major walk with Unit checkpoints on, where Code Generation is the
// only Construction step, under the Guard Policy the report was seen with.
export function fixture(snapshot = false, current = CG, policy = "strict (set by you)"): string {
  const p = createTestProject();
  projects.push(p);
  seedAidlcMemory(p);
  const skipped = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"];
  writeFileSync(seededStateFile(p), `# AI-DLC State Tracking
## Project Information
- **Project**: Reopen a built Unit
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: classic
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Guard Policy**: ${policy}
- **Plan Approval**: on (set by you)
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${skipped.map((stage) => stage === current ? `- [-] ${stage} ${DASH} EXECUTE` : `- [S] ${stage} ${DASH} SKIP`).join("\n")}
- [${current === CG ? "-" : " "}] code-generation ${DASH} EXECUTE
- [ ] build-and-test ${DASH} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${current}
- **Status**: Running
`);
  seedBoltDag(p, [UNIT, "beta"]);
  mkdirSync(join(p, "src"), { recursive: true });
  for (const unit of [UNIT, "beta"]) writeFileSync(join(p, "src", `${unit}.ts`), `export const ${unit} = 1;\n`);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic", ...(snapshot ? sourceBaselineAuditFields(p, CG) : {}) }, p);
  recordCommand(p);
  return p;
}

// The Unit verification command, approved by the person as the neighbouring
// checkpoint tests record it.
export function recordCommand(p: string): void {
  const script = join(seededRecordDir(p), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); if(!fs.readFileSync('src/alpha.ts','utf8').includes('alpha'))process.exit(1);");
  const quote = (value: string) => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const session = "stage-reopen-command";
  const identity = ["--stage", CG, "--checkpoint", "verification-command", "--command", command, "--session", session];
  expect(tool(p, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"]).status).toBe(0);
  says(p, "Approve", session);
  for (const args of [["log", "answer", ...identity, "--details", "Approve"], ["state", "set-construction-verification-command", command]]) {
    const recorded = tool(p, args[0], args.slice(1));
    expect(recorded.status, recorded.out).toBe(0);
  }
}

// The tools as the agent runs them: no test switch stands in for the person.
export function agentEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_UNATTENDED: "0" };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  return env;
}

// Time goes by with nothing run: every later command and hook of the project runs on that later clock (later-clock.ts).
const minutesLater = new Map<string, number>();
export function minutesPass(p: string, minutes: number): void {
  minutesLater.set(p, (minutesLater.get(p) ?? 0) + minutes);
}
export function laterClock(p: string): NodeJS.ProcessEnv {
  const minutes = minutesLater.get(p);
  if (!minutes) return {};
  const preload = `--preload=${join(import.meta.dir, "later-clock.ts").replaceAll("\\", "/")}`;
  return { BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} ${preload}`.trim(), TEST_MINUTES_LATER: String(minutes) };
}

// What the plan-approval hook leaves before each shell call of the agent. Starting the hook for every command would
// double the processes of a case, so its beat is written here, until the case lets the hooks stop or runs them itself.
const noHooks = new Set<string>();
function hookRan(p: string): void {
  if (noHooks.has(p)) return;
  const at = new Date(Date.now() + (minutesLater.get(p) ?? 0) * 60_000);
  writeHookStatusFile(hooksHealthDir(p), "plan-approval-guard.last", at.toISOString());
}

// The chat goes on with no hook running, the last of them so many minutes ago.
export function hooksStop(p: string, minutes = 0): void {
  noHooks.add(p);
  minutesPass(p, minutes);
}

// The hook the host runs before a tool call, asked about that call. The call itself runs after it with no other beat,
// however long the host waits in between.
export function hookBefore(p: string, command: string, session = SESSION): void {
  hookBeforeCall(p, "Bash", { command }, session);
}

export function hookBeforeCall(p: string, tool_name: string, tool_input: Record<string, string>, session = SESSION): void {
  noHooks.add(p);
  const env: NodeJS.ProcessEnv = { ...agentEnv(), ...laterClock(p), AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p };
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "guard-tool-call"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p, env,
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, cwd: p, tool_name, tool_input }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

export function tool(p: string, name: string, args: string[]) {
  hookRan(p);
  const result = spawnSync(process.execPath, [
    join(AIDLC_SRC, `tools/aidlc-${name}.ts`), ...args, "--project-dir", p,
  ], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...agentEnv(), ...laterClock(p) } });
  const last = (result.stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(last); } catch { json = null; }
  return { status: result.status, json, stdout: String(result.stdout), out: `${result.stdout}${result.stderr}` };
}

export function says(p: string, prompt: string, session = SESSION): void {
  const env: NodeJS.ProcessEnv = { ...agentEnv(), ...laterClock(p), AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p };
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

// The person answers "1" at the plan question; the agent records the choice it read.
export function approves(p: string): void {
  says(p, "1");
  const recorded = tool(p, "log", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"]);
  expect(recorded.status, recorded.out).toBe(0);
}

export function next(p: string, args: string[] = []): Directive {
  hookRan(p);
  const result = runOrchestrateNext(join(AIDLC_SRC, "tools/aidlc-orchestrate.ts"), p, args, { env: { ...agentEnv(), ...laterClock(p) } });
  expect(result.directive, result.out).not.toBeNull();
  return result.directive as Directive;
}

export const stageDir = (p: string, unit = UNIT): string => join(seededRecordDir(p), "construction", unit, CG);

// The plan and test instructions, the same bytes every time it is written.
export function writePlan(p: string, extra = "", unit = UNIT): void {
  mkdirSync(stageDir(p, unit), { recursive: true });
  writeFileSync(
    join(stageDir(p, unit), "code-generation-plan.md"),
    `# Code Generation Plan\n\n## Summary\n\n- Builds: ${unit}\n- Touches: src/${unit}.ts\n` +
      `- Tests: 1 unit test\n\n## Steps\n\n- [ ] Step 1: write ${unit}\n${extra}\n` +
      renderTestingContract(resolveTestingPosture(p)),
    "utf-8",
  );
  writeFileSync(join(stageDir(p, unit), "unit-test-instructions.md"),
    `# Unit Test Instructions\n\nRun \`bun test src/${unit}.test.ts\`.\n`, "utf-8");
}

// The engine's own Plan Approval question, answered by the person.
export function approvePlan(p: string): void {
  const ask = next(p);
  expect(ask.kind, JSON.stringify(ask).slice(0, 800)).toBe("ask");
  expect(ask.ask_type).toBe("plan-approval");
  approves(p);
  expect(next(p).plan_approval, "plan approved").toEqual({ status: "approved" });
}

export function build(p: string, { ticked = false, finished = true } = {}): void {
  // The build starts on the approved plan before its review is requested.
  const begun = tool(p, "testing-posture", ["begin", "--unit", UNIT]);
  expect(begun.status, begun.out).toBe(0);
  const stage = findStageBySlug(CG)!;
  const output = stageDir(p);
  mkdirSync(output, { recursive: true });
  if (ticked) {
    const plan = join(output, "code-generation-plan.md");
    writeFileSync(plan, readFileSync(plan, "utf-8").replaceAll("- [ ] Step", "- [x] Step"));
  }
  // The plan and its test instructions stay as approved; the build writes the rest.
  for (const name of stage.produces ?? []) {
    const file = artifactFilename(name);
    if (file === "code-generation-plan.md" || file === "unit-test-instructions.md") continue;
    writeFileSync(join(output, file), `# ${UNIT} ${name}\n`);
  }
  writeFileSync(join(output, "source-manifest.json"), JSON.stringify({
    stage: CG, unit: UNIT, version: 1, writes: [{ path: `src/${UNIT}.ts` }],
  }));
  if (!finished) return;
  appendAuditEntry("UNIT_COMPLETED", {
    Stage: CG, Unit: UNIT, Mode: "wave",
    "Run floor": latestMainWorkflowStageRunFloorForProject(p, CG, true, UNIT),
    "Artifact Fingerprint": reviewArtifactFingerprint(p, stage, UNIT, { requireRequiredArtifacts: true })!,
  }, p);
}

export function reviewReady(p: string, iteration: number): void {
  const args = ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", String(iteration)];
  const requested = tool(p, "log", args);
  expect(requested.status, requested.out).toBe(0);
  const file = String(requested.json?.reviewFile);
  mkdirSync(dirname(join(p, file)), { recursive: true });
  writeFileSync(join(p, file), `**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n` +
    "### Findings\n\nNo blocking findings.\n");
  const recorded = tool(p, "log", [...args, "--verdict", "READY"]);
  expect(recorded.status, recorded.out).toBe(0);
}

export function checkpoint(p: string, action: string, extra: string[] = []) {
  return tool(p, "bolt", ["checkpoint", "--unit", UNIT, "--kind", "unit", "--action", action, "--session", SESSION, ...extra]);
}

// The person turns Plan Approval off after approving the plan: the field the
// switch writes.
export function planApprovalOff(p: string): void {
  writeFileSync(seededStateFile(p), readFileSync(seededStateFile(p), "utf-8")
    .replace("- **Plan Approval**: on (set by you)", "- **Plan Approval**: off (set by you)"));
}

// The person asks to redo the step: the agent reports their Redo and runs the
// reopen it prints, exactly as printed.
export function redo(p: string): void {
  says(p, "redo code generation for alpha");
  const reported = tool(p, "orchestrate", ["report", "--result", "resumed", "--choice", "redo"]);
  expect(reported.status, reported.out).toBe(0);
  const message = String(reported.json?.message ?? reported.out);
  const command = /reopen --target \S+ --stages \S+ --units \S+ --via redo --scope \S+/.exec(message)?.[0];
  expect(command, message).toBeDefined();
  const reopened = tool(p, "jump", command!.split(" "));
  expect(reopened.status, reopened.out).toBe(0);
  const row = readAuditShardEvents(p).filter((event) => event.event === "GATE_REJECTED").at(-1);
  expect(auditBlockField(row?.block ?? "", "Reopen")).toBe("redo");
}

// `/aidlc --stage code-generation --unit alpha`: `next` prints the reopen it
// wants run; run exactly that command's arguments. After a checkpoint Request
// Changes the Unit's step is already open again, so `next` routes it instead
// of printing a reopen; that routed step is returned.
export function reopenFromStage(p: string): Directive | null {
  const printed = next(p, ["--stage", CG, "--unit", UNIT]);
  if (printed.kind !== "print") return printed;
  const command = /reopen --target \S+ --stages \S+ --units \S+ --scope \S+/.exec(printed.message ?? "")?.[0];
  expect(command, printed.message).toBeDefined();
  const reopened = tool(p, "jump", command!.split(" "));
  expect(reopened.status, reopened.out).toBe(0);
  return null;
}

export const eventTrail = (p: string): string[] => readAuditShardEvents(p).map((row) => {
  const unit = auditBlockField(row.block, "Unit");
  const reopen = auditBlockField(row.block, "Reopen");
  return `${row.event}${unit ? ` unit=${unit}` : ""}${reopen ? ` Reopen=${reopen}` : ""}`;
});

export function builtAndVerified(p: string): void {
  writePlan(p);
  approvePlan(p);
  build(p);
  reviewReady(p, 1);
  const verified = checkpoint(p, "verify");
  expect(verified.json?.verified, verified.out).toBe(true);
}

// The person approves the plan the engine asks about; the Unit is built,
// reviewed and approved at its checkpoint, which closes its gate.
export function approveAndFinish(p: string): void {
  approves(p);
  expect(next(p).plan_approval).toEqual({ status: "approved" });
  build(p);
  reviewReady(p, 1);
  expect(checkpoint(p, "verify").json?.verified).toBe(true);
  expect(checkpoint(p, "ask").status).toBe(0);
  says(p, "Approve");
  const approved = checkpoint(p, "approve", ["--user-input", "Approve"]);
  expect(approved.status, approved.out).toBe(0);
  expect(unitGateStatus(p, CG, UNIT, "unit-end")).toBe("approved");
}

export const summary = (d: Directive): string =>
  JSON.stringify({ kind: d.kind, stage: d.stage, unit: d.unit, ask_type: d.ask_type, plan_approval: d.plan_approval });

// A Unit approved by mistake and looked at again.
// Every scope but enterprise ships the plan check lowered: an approved plan that changes is built with no new question.
export const SHIPPED = "off (from scope classic)";

export const LOOK = "I did not mean to approve that, show me code generation again";

// The Unit's code and its plan, ticks included: what a look at it must leave as it is.
export const work = (p: string): string[] => [join(p, "src", `${UNIT}.ts`), join(stageDir(p), "code-generation-plan.md")]
  .map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));

// A project staged once in a test file and copied for each case that starts
// there: the staging runs the engine's commands, the copy does not. The staged
// one is kept until the file is done (removeStaged), since the approved check
// command names its script there.
const staged = new Map<string, string>();
export function stagedCopy(key: string, stage: () => string): string {
  let from = staged.get(key);
  if (from === undefined) {
    from = stage();
    projects.splice(projects.indexOf(from), 1);
    staged.set(key, from);
  }
  const copy = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-"))));
  cpSync(from, copy, { recursive: true, preserveTimestamps: true });
  projects.push(copy);
  return copy;
}

export function removeStaged(): void {
  for (const from of staged.values()) cleanupTestProject(from);
  staged.clear();
}

// The Unit built, reviewed and approved at its checkpoint.
export function approvedAtItsCheckpoint(plan: "on" | "off", units = [UNIT], policy?: string): string {
  return stagedCopy(JSON.stringify([plan, units, policy]), () => {
    const p = fixture(true, CG, policy);
    seedBoltDag(p, units);
    if (plan === "off") planApprovalOff(p);
    writePlan(p);
    if (plan === "on") approvePlan(p);
    else expect(next(p).plan_approval?.status).toBe("approved");
    build(p, { ticked: true });
    reviewReady(p, 1);
    checkpointApproved(p);
    return p;
  });
}

// That Unit reopened: its own step, or the stage from Build and Test.
export function lookedAtAgain(
  plan: "on" | "off", asked: "the Unit" | "the stage", units = [UNIT], policy?: string,
): { p: string; before: string[] } {
  const p = approvedAtItsCheckpoint(plan, units, policy);
  const before = work(p);
  // Records keep whole seconds: the reopen comes in a later one than the approval.
  Bun.sleepSync(1100);
  if (asked === "the stage") {
    expect(next(p).stage).toBe("build-and-test");
    says(p, LOOK);
    expect(next(p, ["--stage", CG]).stage).toBe(CG);
  } else {
    says(p, LOOK);
    expect(reopenFromStage(p)).toBeNull();
  }
  return { p, before };
}

export function checkpointApproved(p: string): void {
  expect(checkpoint(p, "verify").json?.verified).toBe(true);
  expect(checkpoint(p, "ask").status).toBe(0);
  says(p, "Approve");
  const approved = checkpoint(p, "approve", ["--user-input", "Approve"]);
  expect(approved.status, approved.out).toBe(0);
  expect(unitGateStatus(p, CG, UNIT, "unit-end")).toBe("approved");
}

export function planApprovedAgain(p: string): void {
  const ask = next(p);
  expect(ask.ask_type, JSON.stringify(ask).slice(0, 800)).toBe("plan-approval");
  approves(p);
  expect(next(p).plan_approval).toEqual({ status: "approved" });
}

export function reviewWaits(p: string, unit = UNIT): void {
  const early = tool(p, "log", ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", unit, "--iteration", "1"]);
  expect(early.status, early.out).not.toBe(0);
  expect(early.out).toContain("Start the approved build");
}

export function reviewedAndApprovedAsItIs(p: string, before: string[]): void {
  reviewReady(p, 1);
  for (const action of ["start", "complete"]) {
    const recorded = tool(p, "state", ["unit", action, "--stage", CG, "--unit", UNIT]);
    expect(recorded.status, recorded.out).toBe(0);
  }
  checkpointApproved(p);
  expect(work(p)).toEqual(before);
}

// The approved Unit whose plan has its Testing Contract rendered again before the look: the block moves, and with it
// nothing else, a step, or the test instructions. With no copy of the approved plan here, as on a teammate's clone.
export function lookAfterTheContractMoved(
  policy: string, moved: "the test strategy" | "a testing rule", changed: "nothing" | "a step" | "the test instructions", copyHere = true,
): { p: string; code: string } {
  const p = approvedAtItsCheckpoint("on", [UNIT], policy);
  const was = resolveTestingPosture(p).contract_sha256;
  if (moved === "the test strategy") {
    says(p, "/aidlc --test-strategy comprehensive");
    const set = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "config", "set", "test-strategy", "comprehensive"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: p,
      env: { ...agentEnv(), AIDLC_PROJECT_DIR: p, CLAUDE_PROJECT_DIR: p },
    });
    expect(set.status, `${set.stdout}${set.stderr}`).toBe(0);
  } else {
    const team = join(p, "aidlc/spaces/default/memory/team.md");
    const text = readFileSync(team, "utf-8");
    const rule = "Every module has a test of its own.\n";
    writeFileSync(team, text.includes("## Testing Posture\n")
      ? text.replace("## Testing Posture\n", `## Testing Posture\n\n${rule}`) : `${text}\n## Testing Posture\n\n${rule}`);
  }
  expect(resolveTestingPosture(p).contract_sha256).not.toBe(was);
  const code = work(p)[0];
  Bun.sleepSync(1100);
  says(p, LOOK);
  expect(reopenFromStage(p)).toBeNull();
  if (changed === "a step") writePlan(p, "- [ ] Step 2: add a null check to alpha\n");
  if (changed === "the test instructions") {
    const file = join(stageDir(p), "unit-test-instructions.md");
    writeFileSync(file, `${readFileSync(file, "utf-8")}\nRun it twice.\n`);
  }
  if (!copyHere) {
    const copies = readdirSync(p, { recursive: true, encoding: "utf-8" })
      .filter((name) => /(?:^|[\\/])approved-[0-9a-f]{64}\.json$/.test(name));
    expect(copies.length).toBeGreaterThan(0);
    for (const name of copies) unlinkSync(join(p, name));
  }
  planApprovedAgain(p);
  return { p, code };
}

// A built Unit sent back at its checkpoint, whose new plan the person has reviewed before it is built ("the look").
export const STRICT = "strict (set by you)";
export const RELAXED = "relaxed (set by you)";
export const LOOK_FIRST = "Before you build it, have the reviewer look at the new plan and tell me what it finds";

export type Step = Directive & { gate?: boolean; narration?: string; unit_record_step?: string };
export const step = (p: string, args: string[] = []): Step => next(p, args);

export const requests = (p: string): string[] => readAuditShardEvents(p)
  .filter((row) => row.event === "REVIEW_REQUESTED").map((row) => row.block);

export const planFile = (p: string): string => join(stageDir(p), "code-generation-plan.md");
const sourceFile = (p: string): string => join(p, "src", `${UNIT}.ts`);

export function editState(p: string, from: string, to: string): void {
  const state = seededStateFile(p);
  const text = readFileSync(state, "utf-8");
  expect(text).toContain(from);
  writeFileSync(state, text.replace(from, to));
}

export interface SendBack {
  planApproval?: "on" | "off";
  /** Classic caps its reviews at one pass; most scopes do not, and Code Generation then has two. */
  passes?: 1 | 2;
  /** The code changed after the Unit's last review and the change was accepted, before it is sent back. */
  fixedBefore?: boolean;
  /** Sent back to look at it once more: the plan gets a note and no step. */
  nothingToBuild?: boolean;
}

// The plan the send-back leaves stands approved, its first step still ticked, and its build has not started.
export function sentBack(policy: string, how: SendBack = {}): string {
  return stagedCopy(JSON.stringify(["sent back", policy, how]), () => {
    const p = fixture(true, CG, policy);
    seedBoltDag(p, [UNIT]);
    if (how.planApproval === "off") planApprovalOff(p);
    if (how.passes === 2) editState(p, "## Runtime State\n", "## Runtime State\n- **Review Override**: adversarial\n");
    writePlan(p);
    if (how.planApproval === "off") expect(next(p).plan_approval?.status).toBe("approved");
    else approvePlan(p);
    build(p, { ticked: true });
    reviewReady(p, 1);
    if (how.fixedBefore) writeFileSync(sourceFile(p), `export const ${UNIT} = 1; // a finding fixed\n`);
    expect(checkpoint(p, "verify").json?.verified).toBe(true);
    expect(checkpoint(p, "ask").status).toBe(0);
    const change = how.nothingToBuild ? "look at alpha once more, its code stays." : "add a null check to alpha.";
    says(p, `Request changes: ${change}`);
    const rejected = checkpoint(p, "reject", ["--user-input", "Request Changes", "--reason", change]);
    expect(rejected.status, rejected.out).toBe(0);
    // Records keep whole seconds: what follows comes in a later one than the send-back.
    Bun.sleepSync(1100);
    next(p);
    writePlan(p, how.nothingToBuild ? "\nThe code stays as it is.\n" : "- [ ] Step 2: add a null check to alpha\n");
    writeFileSync(planFile(p), readFileSync(planFile(p), "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
    // The plan check as most scopes ship it builds a changed plan with no new question.
    if (policy === STRICT) planApprovedAgain(p);
    else expect(next(p).plan_approval?.status).toBe("approved");
    return p;
  });
}

const reviewArgs = (iteration: number): string[] =>
  ["review", "--stage", CG, "--reviewer", REVIEWER, "--unit", UNIT, "--iteration", String(iteration)];

// A review request the engine takes; the file its reviewer writes.
export function reviewAsked(p: string, iteration: number, extra: string[] = []): string {
  const asked = tool(p, "log", [...reviewArgs(iteration), ...extra]);
  expect(asked.status, asked.out).toBe(0);
  expect(asked.json?.emitted, asked.out).toBe("REVIEW_REQUESTED");
  return join(p, String(asked.json?.reviewFile));
}

export function verdictGiven(p: string, iteration: number, file: string, verdictIs: "READY" | "NOT-READY" = "READY"): void {
  mkdirSync(dirname(file), { recursive: true });
  const findings = verdictIs === "READY" ? "No blocking findings." :
    "| ID | Severity | Location | Finding | Required action | Status |\n|---|---|---|---|---|---|\n" +
    "| R-01 | Major | code-generation-plan.md > Steps | The null check has no test. | Add one. | New |";
  writeFileSync(file, `**Verdict:** ${verdictIs}\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n### Findings\n\n${findings}\n`);
  const verdict = tool(p, "log", [...reviewArgs(iteration), "--verdict", verdictIs]);
  expect(verdict.status, verdict.out).toBe(0);
}

export function reviewed(p: string, iteration: number, extra: string[] = [], verdictIs: "READY" | "NOT-READY" = "READY"): void {
  verdictGiven(p, iteration, reviewAsked(p, iteration, extra), verdictIs);
}

// What the person types to have the plan reviewed, as the agent hands it on: the request's flags.
export function personAsksForIt(p: string, words = LOOK_FIRST, session = SESSION): string[] {
  says(p, words, session);
  const turn = readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN").at(-1);
  return ["--person-asked", "--message", auditBlockField(turn?.block ?? "", "Message Id") as string];
}

// The agent's own commands in the person's chat, so a request keeps their words.
export function inTheirChat<T>(run: () => T, session = SESSION): T {
  process.env.AIDLC_SESSION_OVERRIDE = session;
  try {
    return run();
  } finally {
    delete process.env.AIDLC_SESSION_OVERRIDE;
  }
}

// The new plan reviewed on the person's word, its build still to come.
export function planReviewedFirst(policy: string, how: SendBack & { verdict?: "READY" | "NOT-READY" } = {}): string {
  const { verdict = "READY", ...back } = how;
  return stagedCopy(JSON.stringify(["looked at", policy, how]), () => {
    const p = sentBack(policy, back);
    const asked = personAsksForIt(p);
    inTheirChat(() => reviewed(p, 1, asked, verdict));
    return p;
  });
}

export function changeBuilt(p: string): void {
  writeFileSync(sourceFile(p), `export const ${UNIT} = 2;\n`);
  build(p, { ticked: true, finished: false });
}

export function buildStarted(p: string): void {
  const begun = tool(p, "testing-posture", ["begin", "--unit", UNIT]);
  expect(begun.status, begun.out).toBe(0);
}

// A command that tries the Unit's code. With the exit status printed behind it the line holds an expansion, so the
// plan-approval hook cannot read it whole and counts it as a change of the build.
export const TESTS = `node --test test/${UNIT}.test.js`;
export const TESTS_AND_STATUS = `${TESTS}; echo "EXIT:$?"`;

// The start of the build of a Unit sent back opens the ticks its plan kept.
export const keepsItsTicks = (p: string): boolean => readFileSync(planFile(p), "utf-8").includes("- [x] Step");

export function developerSent(p: string): void {
  const brief = tool(p, "testing-posture", ["brief", "--unit", UNIT]);
  expect(brief.status, brief.out).toBe(0);
  hookBeforeCall(p, "Task", { subagent_type: "aidlc-developer-agent", prompt: brief.stdout });
}

export function handsTheBuildOut(d: Step): void {
  expect(d, JSON.stringify(d).slice(0, 800)).toMatchObject({
    kind: "run-stage", stage: CG, unit: UNIT, gate: false, plan_approval: { status: "approved" },
  });
  expect(d.unit_record_step).toBeUndefined();
  expect(d.narration).toStartWith(`Generating ${UNIT}'s code for `);
}

export function owesItsCompletion(p: string, args: string[] = []): string {
  const owed = step(p, args);
  expect(String(owed.unit_record_step), JSON.stringify(owed).slice(0, 800)).toContain("its completion is not recorded");
  return String(owed.unit_record_step);
}
