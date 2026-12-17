// The answers corpus (tests/fixtures/aidlc-answers/corpus.json): every question AI-DLC asks the person, and replies
// labelled with what the person means. The fixture mechanics its two checks share: one project state per question
// (the question open, exactly as a run leaves it), the person's reply through each host's own human-turn hook (typed,
// after /aidlc, or picked in the question box), what the engine's tools recorded from it, and the agent's answer
// command that puts the person's words on the record beside the choice it read. The unit check
// (tests/unit/t-aidlc-answers-corpus.test.ts) runs every item; the live check drives a sample through real agents.
// Shared mechanics (exec, env, next, say, the message record, six of the states) come from aidlc-input-corpus.ts.
// How the live check scores an item (judge) and its drive on Claude Code (claudeAnswerDrive) live here too, so a unit
// test can run them with no model.
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import corpus from "../fixtures/aidlc-answers/corpus.json";
import { AIDLC_SRC, FIXTURES_DIR, REPO_ROOT, createOrchestrationTestProject, proposalFollowUp, recordArtifactWriteViaHook, seedBoltDag, seedBoltDagBatches, seededRecordDir, seededStateFile } from "./fixtures.ts";
import {
  LOG, ORCHESTRATE, SESSION, UTILITY, buildState, env, exec, messageRecord, next, reviewedStage, say,
  type Directive, type Exec, type Harness, type StoredRecord,
} from "./aidlc-input-corpus.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  artifactFilename, auditBlockField, authorizedVerificationCommand, currentSwarmSourceMergeChain, findStageBySlug, getField,
  gitCommitSourceListing, latestMainWorkflowStageRunFloorForProject, listIntents, personsGateReply, personsWordsText,
  readActiveDirectiveMarker, readAuditShardEvents, readProtectedResponse, readUnitSourceManifest,
  reviewArtifactFingerprint, serializeSourceListing, sourceListingSha256, stateDigest, stateFilePath, unitSourceFingerprint,
  workspaceSourceFingerprint, workspaceSourceListing, writeActiveDirectiveMarker, writeBaselineSourceSnapshot,
  writeSessionPidEntry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { openPlanApprovalQuestion, planApprovalAskState } from "../../dist/claude/.claude/tools/aidlc-plan-approval-ask.ts";
import type { Transcript } from "./live-corpus.ts";
import type { AnswerSpec, DriveOptions, DriveResult, DriveTurnEnd } from "./sdk-drive.ts";
import {
  approvalFingerprint, codeGenerationRecordDir, renderTestingContract, resolveCodeGenerationAuthority, resolveTestingPosture,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";

export type Question =
  | "stage-gate" | "stage-gate-accept-as-is" | "stage-gate-sensor-failure" | "code-plan" | "code-plan-grouped"
  | "unit-checkpoint" | "batch-checkpoint" | "verification-command" | "construction-policy" | "summary-confirmation"
  | "stage-question" | "answer-mode" | "routing" | "plan-offer" | "scope-confirm" | "intent-pick" | "project-type"
  | "unit-paused" | "guard-recovery" | "resume-reentry" | "reopened-stage" | "learnings" | "jump-target";
export type Shown = "picker" | "numbered" | "lettered" | "prose";
export type Via = "chat" | "aidlc" | "codex" | "picker";

export interface EngineExpectation {
  /** The choice a tool may record from this reply alone (`none` when the agent must read it). */
  recorded: string;
  /** The typed text that must be kept verbatim (null for a non-answer, which keeps nothing as a reply). */
  words: string | null;
  /** `recorded`: a box pick on record; `reading-step`: the question's own print carrying the words (an /aidlc
   * line); `none`: plain chat, nothing to run; `command`: the ask's own command. */
  step: "recorded" | "reading-step" | "none" | "command";
  no_ask: boolean;
  never?: string[];
}
export interface EndExpectation {
  recorded: string;
  words: boolean;
  set?: Array<[string, string]>;
  parked?: boolean;
  change?: string;
  work?: "new" | "same";
  asks: number;
  asks_up_to?: true;
  says: string[];
}
export interface AnswersItem {
  id: string;
  question: Question;
  shown: Shown;
  via: Via;
  input: string;
  picker?: { question: string; options: string[]; answer: string | null };
  argv?: Record<string, string[]>;
  meaning: string;
  reader: "tool" | "agent";
  ambiguous?: true;
  after?: string;
  unsure?: true;
  expected: { engine: EngineExpectation; end: EndExpectation };
}

export const ANSWERS = corpus as AnswersItem[];
export const QUESTIONS = [...new Set(ANSWERS.map((item) => item.question))];
/** Questions with no fixture: their items are reported as skipped with this reason. */
export const NO_FIXTURE: Partial<Record<Question, string>> = {};
/** Questions the agent asks in chat whose live drive takes only the replies typed with `/aidlc`, as the whole exchange.
 * A stage question and learnings: a bare `/aidlc` does show them again, but the drive cannot judge the agent's words
 * after a chat reply yet (it stops one tool call after the answer is recorded, and counts the stage's next question as
 * a second one). The verification command is not here: a fresh chat's bare `/aidlc` shows it again
 * (openQuestionAgainDirective in aidlc-orchestrate.ts), so every reply to it is driven. */
export const ASKED_IN_CHAT: ReadonlySet<Question> = new Set(["stage-question", "learnings"]);
/** Questions a live drive cannot set up. Guard recovery's fixture writes the ask marker by hand, and the engine asks it
 * from the guard's own refusal record. The unit check reads its replies. */
export const NOT_LIVE: ReadonlySet<Question> = new Set(["guard-recovery"]);
/** Whether a live drive can meet this reply the way a person would. */
export const liveReply = (item: AnswersItem): boolean =>
  !NOT_LIVE.has(item.question) && (!ASKED_IN_CHAT.has(item.question) || item.via === "aidlc");
/** The open work carried on after the person's reply: a row other than a turn of theirs from `from` on (the audit's
 * length when the reply was sent; the chat's own opening rows, such as SESSION_STARTED, come before it), and no new
 * record. A routing reply folded into the open work ends there. */
export function workCarriedOn(proj: string, records: number, from: number): boolean {
  return listIntents(proj).length === records && readAuditShardEvents(proj).slice(from).some((e) => e.event !== "HUMAN_TURN");
}

const coreTool = (name: string) => readFileSync(join(AIDLC_SRC, "tools", name), "utf-8");
/** Whether the change an `after` item waits for is in this source. */
export const LANDED: Record<string, () => boolean> = {
  "#2276": () => !coreTool("aidlc-orchestrate.ts").includes("numericChoices"),
  WO2b: () => false,
  WO3: () => !coreTool("aidlc-lib.ts").includes("parseTypedGuardSwitchRequest"),
  pending: () => false,
};
const landed = new Map<string, boolean>();
export function waitsFor(item: AnswersItem): string | null {
  if (item.after === undefined) return null;
  const check = LANDED[item.after];
  if (check === undefined) throw new Error(`${item.id}: unknown after "${item.after}" (add it to LANDED)`);
  if (!landed.has(item.after)) landed.set(item.after, check());
  return landed.get(item.after) ? null : item.after;
}

export const STAGE = "requirements-analysis";
const DASH = "\u2014";
const CMD_SESSION = "01995000-7a11-7000-8000-00000000d0c1";
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const BOLT = join(AIDLC_SRC, "tools", "aidlc-bolt.ts");
const midInception = () => readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8");
const stageDir = (proj: string) => join(seededRecordDir(proj), "inception", STAGE);
const questionsFile = (proj: string) => join(stageDir(proj), `${STAGE}-questions.md`);
/** The keep, modify or redo question the agent asks at a stage that already has its documents, and its choices. */
export const REUSE_QUESTION = "Requirements Analysis already has requirements.md. Keep it, modify it, or redo it from scratch?";
export const REUSE_CHOICES = ["Keep", "Modify", "Redo from scratch"] as const;

export function writeStageFiles(proj: string, summary: boolean): void {
  const dir = stageDir(proj);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "requirements.md"), "# Requirements\n\n## Overview\n\nA to-do app whose titles are never blank.\n\n## Functional Requirements\n\n- FR-1: a blank title is refused.\n", "utf-8");
  writeFileSync(questionsFile(proj),
    "# Questions\n\n## Q1\n\nShould a blank title be refused?\n\n[Answer]: Yes\n" +
      (summary ? "\n## Consolidated Summary Confirmation\n\nDoes this all look correct before I generate the artifact?\n\n- Looks correct\n- Request changes\n\n[Answer]: \n" : ""),
    "utf-8");
}

async function tool(proj: string, path: string, args: string[], extra: Record<string, string | undefined> = {}): Promise<Exec> {
  const result = await exec([process.execPath, path, ...args, "--project-dir", proj], { cwd: proj, env: { ...env(proj), ...extra } });
  if (result.status !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed: ${result.stdout}${result.stderr}`);
  return result;
}
/** The agent logs a question before showing it (`log decision`), as the stage protocol says. */
async function askInChat(proj: string, decision: string, options: string, extra: string[] = []): Promise<void> {
  await tool(proj, LOG, ["decision", "--stage", STAGE, "--decision", decision, "--options", options, ...extra]);
}
function workOpen(proj: string): void {
  writeFileSync(seededStateFile(proj), midInception(), "utf-8");
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE }, proj);
}

const C_STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];
/** A feature at Construction with two Units and checkpoints on, as t342 builds it. */
function constructionFixture(proj: string, current = "functional-design"): void {
  writeFileSync(seededStateFile(proj), `# AI-DLC State Tracking
## Project Information
- **Project**: Answers corpus
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: feature
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Unit Ownership**: solo
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Review Override**: none
- **Change Control**: strict
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${C_STAGES.map((stage) => `- [${stage === current ? "-" : " "}] ${stage} ${DASH} EXECUTE`).join("\n")}
- [ ] build-and-test ${DASH} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${current}
- **Status**: Running
`, "utf-8");
  seedBoltDag(proj, ["alpha", "beta"]);
  mkdirSync(join(proj, "src"), { recursive: true });
  for (const unit of ["alpha", "beta"]) writeFileSync(join(proj, "src", `${unit}.ts`), `export const ${unit} = 1;\n`, "utf-8");
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature" }, proj);
}
/** Every Construction stage done for `unit`, with its artifacts and receipts (t342's cover). */
function cover(proj: string, unit: string): void {
  for (const slug of C_STAGES) {
    const stage = findStageBySlug(slug)!;
    const output = join(seededRecordDir(proj), "construction", unit, slug);
    mkdirSync(output, { recursive: true });
    for (const name of stage.produces ?? []) writeFileSync(join(output, artifactFilename(name)), `# ${unit} ${name}\n`, "utf-8");
    if (stage.workspace_requires) {
      writeFileSync(join(output, "source-manifest.json"), JSON.stringify({ stage: slug, unit, version: 1, writes: [{ path: `src/${unit}.ts` }] }), "utf-8");
    }
    const fingerprint = reviewArtifactFingerprint(proj, stage, unit, { requireRequiredArtifacts: true });
    if (fingerprint === null) throw new Error(`no artifact fingerprint for ${unit} ${slug}`);
    appendAuditEntry("UNIT_COMPLETED", {
      Stage: slug, Unit: unit, Mode: "wave",
      "Run floor": latestMainWorkflowStageRunFloorForProject(proj, slug, true, unit),
      "Artifact Fingerprint": fingerprint,
    }, proj);
  }
}
/** The verification command approved and set, by another chat, as t342 records it. */
async function recordVerificationCommand(proj: string): Promise<string> {
  const script = join(seededRecordDir(proj), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); for(const unit of ['alpha','beta']) if(!fs.readFileSync('src/'+unit+'.ts','utf8').includes(unit))process.exit(1);", "utf-8");
  const quote = (value: string) => process.platform === "win32" ? `"${value.replaceAll('"', '""')}"` : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command, "--session", CMD_SESSION];
  const skip = { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
  await tool(proj, LOG, ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"], skip);
  await say(proj, "Approve", "claude", { session: CMD_SESSION });
  await tool(proj, LOG, ["answer", ...identity, "--details", "Approve"], skip);
  await tool(proj, STATE, ["set-construction-verification-command", command], skip);
  return command;
}

// --- swarm fixtures (t340 and t343's recipes: real git, hand-written receipts, no swarm run) -----------------------------

const CG = "code-generation";
const BATCH = ["alpha", "beta"];
const SWARM_CHECK = "git diff --check";
async function git(proj: string, args: string[]): Promise<string> {
  const result = await exec(["git", ...args], { cwd: proj, env: process.env });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}
/** A feature at Code Generation run as a swarm (stage-major, with the supplied Unit batches), with the source
 * committed and baselined, as t343 and t340 build it. */
async function swarmFixture(proj: string, units: string[][]): Promise<void> {
  writeFileSync(seededStateFile(proj), `# AI-DLC State Tracking

## Project Information
- **Scope**: feature
- **Project Type**: Greenfield
- **State Version**: 8
- **Skeleton Stance**: off

## Runtime State
- **Construction Checkpoints**: enabled
- **Construction Iteration**: stage-major
- **Construction Execution**: swarm
- **Construction Verification Command**: ${SWARM_CHECK}
- **Construction Autonomy Mode**: gated
- **Unit Ownership**: solo
- **Review Override**: none
- **Change Control**: strict
- **Bolt Refs**: [empty list]
- **Worktree Path**: -

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Test Strategy**: Standard

## Stage Progress
### CONSTRUCTION PHASE
- [x] functional-design ${DASH} EXECUTE
- [x] nfr-requirements ${DASH} EXECUTE
- [x] nfr-design ${DASH} EXECUTE
- [x] infrastructure-design ${DASH} EXECUTE
- [-] code-generation ${DASH} EXECUTE
- [ ] build-and-test ${DASH} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
- **Status**: Running
`, "utf-8");
  seedBoltDagBatches(proj, units);
  writeFileSync(join(proj, ".gitignore"), [
    ".aidlc/", "aidlc/.aidlc-*", "aidlc/active-space", "aidlc/spaces/*/intents/active-intent", "aidlc/spaces/*/intents/*/audit/",
    "aidlc/spaces/*/intents/*/runtime-graph.json", "aidlc/spaces/*/intents/*/.aidlc-*", "",
  ].join("\n"), "utf-8");
  mkdirSync(join(proj, "src"), { recursive: true });
  const definition = findStageBySlug(CG)!;
  for (const unit of units.flat()) {
    writeFileSync(join(proj, "src", `${unit}.ts`), `export const ${unit} = 1;\n`, "utf-8");
    const dir = join(seededRecordDir(proj), "construction", unit, CG);
    mkdirSync(dir, { recursive: true });
    for (const name of definition.produces ?? []) writeFileSync(join(dir, artifactFilename(name)), `# ${CG} ${unit} ${name}\n`, "utf-8");
    writeFileSync(join(dir, "source-manifest.json"), JSON.stringify({ stage: CG, unit, version: 1, writes: [{ path: `src/${unit}.ts` }] }), "utf-8");
  }
  for (const args of [["init", "-q"], ["config", "user.name", "AI-DLC Tests"], ["config", "user.email", "tests@example.com"], ["add", "-A"], ["commit", "-qm", "baseline"]]) {
    await git(proj, args);
  }
  const baseline = writeBaselineSourceSnapshot(proj, CG, workspaceSourceListing(proj)!);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, proj);
  appendAuditEntry("STAGE_STARTED", { Stage: CG, "Source Baseline": baseline }, proj);
  // The verification command, approved by another chat (t343's recordCommand).
  const identity = ["--stage", CG, "--checkpoint", "verification-command", "--command", SWARM_CHECK, "--session", CMD_SESSION];
  await tool(proj, LOG, ["decision", ...identity, "--decision", "Use this command?", "--options", "Approve,Request Changes"]);
  await say(proj, "Approve", "claude", { session: CMD_SESSION });
  await tool(proj, LOG, ["answer", ...identity, "--details", "Approve"]);
  await tool(proj, STATE, ["set-construction-verification-command", SWARM_CHECK]);
}
/** Batch 1 built, reviewed, verified and merged, by the receipts the swarm's own emitters write (t343's converge). */
async function convergeBatch(proj: string): Promise<void> {
  const floor = latestMainWorkflowStageRunFloorForProject(proj, CG);
  const listing = workspaceSourceListing(proj)!;
  const fingerprint = workspaceSourceFingerprint(proj)!;
  const chain = currentSwarmSourceMergeChain(proj, CG);
  let previous = chain.state === "ready" ? chain.fingerprint : sourceListingSha256(serializeSourceListing(listing));
  appendAuditEntry("SWARM_STARTED", { Stage: CG, "Run floor": floor, "Batch number": "1", "Unit obligations": "alpha, beta, gamma" }, proj);
  const state = readFileSync(seededStateFile(proj), "utf-8");
  for (const unit of BATCH) {
    const commit = await git(proj, ["rev-parse", "HEAD"]);
    const committed = gitCommitSourceListing(proj, commit, true);
    if (committed === null) throw new Error("no committed source listing");
    const manifest = readUnitSourceManifest(proj, CG, unit);
    if (!manifest.ok) throw new Error(manifest.reason);
    appendAuditEntry("REVIEW_COMPLETED", {
      Stage: CG, Unit: unit, Verdict: "approved",
      "Artifact Fingerprint": reviewArtifactFingerprint(proj, findStageBySlug(CG)!, unit, { requireRequiredArtifacts: true })!,
      "Source Fingerprint": fingerprint,
      "Unit Source Fingerprint": unitSourceFingerprint(committed, manifest, manifest.rawBytesSha256),
    }, proj);
    appendAuditEntry("SWARM_UNIT_CONVERGED", {
      Stage: CG, "Run floor": floor, "Batch number": "1", "Unit name": unit,
      "Command SHA-256": authorizedVerificationCommand(proj, state)!.sha256,
      "Source Commit": commit, "Source Fingerprint": fingerprint,
    }, proj);
    appendAuditEntry("SWARM_SOURCE_MERGED", {
      Stage: CG, "Run floor": floor, "Batch number": "1", "Unit name": unit,
      "Source Commit": commit, "Merge commit": commit, Repo: "-",
      "Previous Source Fingerprint": previous, "Source Fingerprint": fingerprint,
    }, proj);
    previous = fingerprint;
  }
}
/** A code plan written for `unit`, with its questions file, as t340's plan(). */
function writeUnitPlan(proj: string, unit: string): void {
  const dir = codeGenerationRecordDir(proj, unit);
  mkdirSync(dir, { recursive: true });
  const contract = resolveTestingPosture(proj);
  const body = `# ${unit} plan\n\n${renderTestingContract(contract)}\n## Steps\n- [ ] Implement\n`;
  const instructions = "# Unit Test Instructions\n\nRun unit tests.\n";
  writeFileSync(join(dir, "code-generation-plan.md"), body, "utf-8");
  writeFileSync(join(dir, "unit-test-instructions.md"), instructions, "utf-8");
  writeFileSync(join(dir, "code-generation-questions.md"), [
    "## Plan Approval",
    `[Approval Fingerprint]: ${approvalFingerprint(body, instructions, contract.contract_sha256, resolveCodeGenerationAuthority(proj, { unit }))}`,
    `[Planned Source]: ${workspaceSourceFingerprint(proj)}`,
    "A. Approve Plan", "B. Request Changes", "[Answer]:", "",
  ].join("\n"), "utf-8");
}
void createHash;

/** A project at the state where `question` is open, exactly as a run leaves it. `proj` holds the engine already. */
export async function buildQuestion(proj: string, question: Question): Promise<void> {
  switch (question) {
    case "stage-gate":
      return buildState(proj, "gate-open");
    case "stage-gate-accept-as-is": {
      await buildState(proj, "gate-open");
      const file = seededStateFile(proj);
      writeFileSync(file, readFileSync(file, "utf-8").replace("- **Revision Count**: 0", "- **Revision Count**: 3"), "utf-8");
      return;
    }
    case "stage-gate-sensor-failure":
      // The stage reviewed as a run leaves it, then the report refused on a blocking sensor, so the gate is NOT open
      // (stage-protocol.md, Part 0: Enter the approval gate): the stage still runs and the agent asks the two-option question.
      await reviewedStage(proj);
      return askInChat(proj, "Blocking gate sensor failure", "Fix findings,Override blocking sensors");
    case "code-plan":
      return buildState(proj, "plan-question-open");
    case "unit-checkpoint": {
      constructionFixture(proj);
      cover(proj, "alpha");
      cover(proj, "beta");
      await recordVerificationCommand(proj);
      const verify = ["checkpoint", "--unit", "alpha", "--kind", "unit"];
      const checked = await tool(proj, BOLT, [...verify, "--action", "verify"]);
      if (!JSON.parse(checked.stdout).verified) throw new Error(`checkpoint not verified: ${checked.stdout}`);
      await tool(proj, BOLT, [...verify, "--action", "ask", "--session", SESSION]);
      return;
    }
    // Both asked inside the current stage, after its start, as a run asks them.
    case "verification-command":
      constructionFixture(proj);
      appendAuditEntry("STAGE_STARTED", { Stage: "functional-design" }, proj);
      writeFileSync(join(seededRecordDir(proj), "verification-command.txt"), "npm test", "utf-8");
      await tool(proj, LOG, ["decision", "--stage", "functional-design", "--checkpoint", "verification-command", "--command-file", "verification-command.txt", "--session", SESSION,
        "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"]);
      return;
    case "construction-policy":
      constructionFixture(proj);
      appendAuditEntry("STAGE_STARTED", { Stage: "functional-design" }, proj);
      await tool(proj, LOG, ["decision", "--stage", "functional-design", "--checkpoint", "construction-policy", "--field", "Construction Execution", "--value", "swarm",
        "--session", SESSION, "--decision", "Switch Construction to build the Units in parallel (swarm)?", "--options", "Approve,Request Changes"]);
      return;
    case "summary-confirmation":
      workOpen(proj);
      writeStageFiles(proj, true);
      recordArtifactWriteViaHook(proj, questionsFile(proj));
      await tool(proj, LOG, ["decision", "--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", questionsFile(proj),
        "--decision", "Does this all look correct?", "--options", "Looks correct,Request changes"]);
      return;
    case "stage-question":
      workOpen(proj);
      writeStageFiles(proj, false);
      return askInChat(proj, "Which database should the to-do app use?", "PostgreSQL,SQLite,Other");
    case "answer-mode":
      workOpen(proj);
      return askInChat(proj, "How would you like to answer the questions?", "Guide me,I'll edit the file,Chat");
    case "routing":
      return buildState(proj, "routing-question-open");
    case "plan-offer":
    case "scope-confirm": {
      // A fix line on a fresh workspace: the engine offers the bugfix plan (go ahead, a different plan, or tailor one).
      // The plan-offer items describe that numbered offer; a build-a-new-app line would get the compose offer instead.
      const line = question === "plan-offer" ? "/aidlc fix the login: it rejects a correct password" : "/aidlc fix the login timeout";
      await say(proj, line, "claude");
      const read = await next(proj, line.replace(/^\/aidlc\s*/, "").split(" "));
      const proposal = proposalFollowUp(read.directive, "bugfix");
      const offer = proposal === null ? read : await next(proj, proposal);
      if (offer.directive?.ask_type !== "scope-confirm") throw new Error(`the plan offer did not open: ${offer.out}`);
      return;
    }
    case "intent-pick":
      return buildState(proj, "kiro-pick");
    case "project-type": {
      await tool(proj, UTILITY, ["intent-create", "--scope", "classic", "--arguments", "show the asset description on hover"]);
      const repo = join(proj, "ui-repo");
      mkdirSync(join(repo, "src"), { recursive: true });
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "ui-repo", dependencies: { react: "18.0.0" } }), "utf-8");
      writeFileSync(join(repo, "src", "App.tsx"), "export const App = () => null;\n", "utf-8");
      const init = await exec(["git", "init", "-q", repo], { cwd: proj, env: process.env });
      if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
      // The person comes back to the work (a turn of theirs, so the engine runs) and the engine asks.
      await say(proj, "/aidlc", "claude");
      const asked = await next(proj, []);
      if (asked.directive?.ask_type !== "project-type") throw new Error(`project type question did not open: ${asked.out}`);
      return;
    }
    case "unit-paused": {
      writeFileSync(seededStateFile(proj), `# AI-DLC State Tracking

## Project Information
- **Project**: Answers corpus
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on
- **Construction Iteration**: unit-major
- **Unit Ownership**: solo

## Runtime State
- **Revision Count**: 0

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design ${DASH} EXECUTE
- [S] nfr-requirements ${DASH} EXECUTE
- [S] nfr-design ${DASH} EXECUTE
- [S] infrastructure-design ${DASH} EXECUTE
- [S] code-generation ${DASH} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-07-30T00:00:00Z
`, "utf-8");
      seedBoltDag(proj, ["unit-a", "unit-b"]);
      const unit = ["unit", "--stage", "functional-design", "--unit", "unit-a"];
      await tool(proj, STATE, [unit[0], "start", ...unit.slice(1)]);
      await tool(proj, STATE, [unit[0], "pause", ...unit.slice(1), "--reason", "blocked on auth contract", "--next-action", "confirm token flow"]);
      const asked = await next(proj, []);
      if (asked.directive?.ask_type !== "unit-paused") throw new Error(`paused Unit question did not open: ${asked.out}`);
      return;
    }
    case "guard-recovery": {
      workOpen(proj);
      const state = readFileSync(seededStateFile(proj), "utf-8");
      writeActiveDirectiveMarker(proj, {
        kind: "ask", stage: STAGE, ask_type: "guard-recovery", state_sha256: stateDigest(state),
        remedies: [
          { op: "finish-revision", label: "Finish the revision and show the gate again", action: "Finish the revision and show the gate again.", interaction: "external-work" },
          { op: "request-changes", label: "Request Changes", action: "Ask what should change.", interaction: "human-input" },
        ],
      });
      return;
    }
    case "resume-reentry":
    case "jump-target":
      workOpen(proj);
      return;
    case "reopened-stage":
      workOpen(proj);
      writeStageFiles(proj, false);
      // Logged with its kind, as the stage protocol's Artifact Re-use section says, so its answer records the choice.
      return askInChat(proj, REUSE_QUESTION, REUSE_CHOICES.join(","), ["--question-kind", "artifact-reuse"]);
    case "learnings":
      workOpen(proj);
      return askInChat(proj, "Anything to add for next time?", "Nothing to add,Add a note");
    case "batch-checkpoint": {
      await swarmFixture(proj, [BATCH, ["gamma"]]);
      await convergeBatch(proj);
      await tool(proj, BOLT, ["swarm-checkpoint", "--action", "ask", "--batch", "1", "--units", BATCH.join(","), "--session", SESSION]);
      return;
    }
    case "code-plan-grouped": {
      await swarmFixture(proj, [BATCH]);
      appendAuditEntry("SESSION_STARTED", { Session: SESSION, Source: "answers corpus fixture" }, proj);
      writeActiveDirectiveMarker(proj, { kind: "invoke-swarm", stage: CG, units: BATCH, state_sha256: stateDigest(readFileSync(seededStateFile(proj), "utf-8")) });
      for (const unit of BATCH) writeUnitPlan(proj, unit);
      await git(proj, ["add", "-A"]);
      await git(proj, ["commit", "-qm", "plans"]);
      await say(proj, "/aidlc", "claude");
      const asked = await next(proj, []);
      if (asked.directive?.ask_type !== "plan-approval") throw new Error(`grouped plan question did not open: ${asked.out.slice(0, 600)}`);
      return;
    }
  }
}
/** One built fixture per question, copied for each item: the states are heavier than the input corpus's, and a copy
 * is byte-identical to a build (the engine keys everything on the project folder). */
const templates = new Map<Question, Promise<string>>();
const built: string[] = [];
export async function projectAt(question: Question): Promise<string> {
  if (!templates.has(question)) {
    templates.set(question, (async () => {
      const proj = createOrchestrationTestProject();
      built.push(proj);
      await buildQuestion(proj, question);
      return proj;
    })());
  }
  const template = await templates.get(question)!;
  const proj = createOrchestrationTestProject();
  rmSync(proj, { recursive: true, force: true });
  cpSync(template, proj, { recursive: true });
  return proj;
}
/** The templates built so far, for the caller's cleanup. */
export const templateProjects = (): string[] => [...built];

/** What the person typed, as the host hands it to the hook (the entry word for an /aidlc or $aidlc line). */
export function typedPrompt(item: AnswersItem): string {
  if (item.via === "aidlc") return `/aidlc ${item.input}`.trim();
  if (item.via === "codex") return `$aidlc ${item.input}`.trim();
  return item.input;
}
/** The argv `next` gets for an /aidlc line, per way a host splits it. */
export function argvVariants(item: AnswersItem): Array<[string, string[]]> {
  const variants: Array<[string, string[]]> = [["posix", item.input.split(/\s+/).filter(Boolean)]];
  for (const [name, argv] of Object.entries(item.argv ?? {})) variants.push([name, argv]);
  return variants;
}
export const PICKER_HARNESSES: Harness[] = ["claude", "codex"];

const CORE_HOOK = join(AIDLC_SRC, "hooks", "aidlc-record-human-turn.ts");
const DISPATCHER_TOOL = join(AIDLC_SRC, "tools", "aidlc.ts");
/** The core human-turn hook with the host's payload (a typed prompt, or the question box's envelope), started the one
 * way that carries human authority: the dispatcher's internal entry with a process token, as every host adapter
 * starts it (one process, where `engine hook record-human-turn` spawns two). The bulk path of the unit check; the
 * hosts' own shapes run on a sample. */
export async function reply(proj: string, item: AnswersItem): Promise<Exec> {
  const payload = item.via === "picker"
    ? pickerPayload(item)
    : { hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: typedPrompt(item) };
  return exec([process.execPath, DISPATCHER_TOOL, "--internal-aidlc-record-human-turn", CORE_HOOK], {
    cwd: proj,
    env: { ...env(proj), AIDLC_INTERNAL_HUMAN_TURN_TOKEN: randomUUID() },
    input: JSON.stringify({ ...payload, cwd: proj }),
  });
}
function pickerPayload(item: AnswersItem): Record<string, unknown> {
  const picker = item.picker!;
  const answered = picker.answer !== null && picker.answer !== "";
  return {
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: SESSION,
    tool_input: { questions: [{ question: picker.question, header: "Question", multiSelect: false, options: picker.options.map((label) => ({ label, description: "" })) }] },
    tool_response: { answers: answered ? { [picker.question]: picker.answer } : {} },
  };
}

/** The person picks in the question box: the host's tool envelope reaches the hook (Claude AskUserQuestion PostToolUse,
 * Codex request_user_input through its adapter). */
export async function pick(proj: string, item: AnswersItem, harness: Harness): Promise<Exec> {
  const picker = item.picker!;
  const answered = picker.answer !== null && picker.answer !== "";
  if (harness === "claude") {
    return exec([process.execPath, join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], { cwd: proj, env: env(proj), input: JSON.stringify({ ...pickerPayload(item), cwd: proj }) });
  }
  const codexTree = join(proj, ".codex");
  if (!existsSync(codexTree)) cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), codexTree, { recursive: true });
  writeSessionPidEntry(proj, process.pid, SESSION);
  const input = {
    hook_event_name: "PostToolUse", tool_name: "request_user_input", session_id: SESSION, turn_id: "t1", cwd: proj,
    tool_input: { questions: [{ id: "q1", header: "Question", question: picker.question, options: picker.options.map((label) => ({ label, description: "" })) }] },
    tool_response: JSON.stringify({ answers: answered ? { q1: { answers: [picker.answer] } } : {} }),
  };
  const unset = { ...env(proj), CLAUDE_PROJECT_DIR: undefined, USER_PROMPT: undefined, CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined };
  return exec([process.execPath, join(codexTree, "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], { cwd: proj, env: unset, input: JSON.stringify(input) });
}

// --- what the tools recorded -------------------------------------------------------------------------------------------

export interface Recorded { choice: string; words: string | null }

/**
 * The latest turn's words as its message record keeps them, unless the turn only commanded AIDLC or answered another
 * engine question; else the labels the person picked in a question box, in the order shown.
 */
function latestTurnWords(proj: string): string | null {
  const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  if (turn === undefined) return null;
  const aside = auditBlockField(turn.block, "Reply") !== null || auditBlockField(turn.block, "Open Question") !== null;
  const id = auditBlockField(turn.block, "Message Id");
  const message = id === null ? null : readMessage(proj, id);
  if (!aside && message?.words) return personsWordsText(message.words);
  let picked: unknown = [];
  try {
    picked = JSON.parse(auditBlockField(turn.block, "Picked") ?? "[]");
  } catch {
    picked = [];
  }
  const labels = Array.isArray(picked) ? picked.filter((label): label is string => typeof label === "string" && label.trim() !== "") : [];
  return labels.length > 0 ? labels.join(", ") : null;
}
/** The choice a tool recorded from the reply alone (`none` when nothing is recorded) and the words it kept. */
export function recorded(proj: string, item: AnswersItem): Recorded {
  // The person's words as the record keeps them: the latest turn's words, else the message record's text (a picker
  // reply and a reply to an engine question are kept there, marked as a command turn).
  const turn = latestTurnWords(proj) ?? messageRecord(proj, typedPrompt(item))?.text ?? null;
  switch (item.question) {
    case "stage-gate":
    case "stage-gate-accept-as-is": {
      // Only the agent's report records a gate's choice: the row it wrote, if any.
      const decided = readAuditShardEvents(proj).filter((row) =>
        (row.event === "GATE_APPROVED" || row.event === "GATE_REJECTED") && auditBlockField(row.block, "Stage") === STAGE).at(-1);
      const choice = decided === undefined ? "none"
        : decided.event === "GATE_REJECTED" ? "Request Changes" : auditBlockField(decided.block, "User Input") ?? "none";
      return { choice, words: personsGateReply(proj, SESSION, STAGE).words };
    }
    case "code-plan":
    case "code-plan-grouped": {
      const open = openPlanApprovalQuestion(proj);
      if (open === null) return { choice: "unknown", words: turn };
      if (open.editing) return { choice: "I'll edit the files", words: turn };
      if (!open.answered) return { choice: "none", words: turn };
      const approve = item.question === "code-plan-grouped" ? "Approve all" : "Approve Plan";
      return { choice: open.recorded === "approve" ? approve : open.recorded === "request-changes" ? "Request Changes" : open.recorded === "edit" ? "I'll edit the files" : "answered", words: turn };
    }
    case "unit-checkpoint":
    case "batch-checkpoint":
    case "verification-command":
    case "construction-policy": {
      const response = readProtectedResponse(proj, SESSION);
      return { choice: response?.choice ?? "none", words: response?.words ?? null };
    }
    case "guard-recovery": {
      const marker = readActiveDirectiveMarker(proj, readFileSync(seededStateFile(proj), "utf-8"));
      const selected = marker?.guard_recovery_response?.selected_op ?? null;
      const label = selected === null ? null : (marker?.remedies ?? []).find((remedy) => remedy.op === selected)?.label ?? selected;
      return { choice: label ?? "none", words: turn };
    }
    default:
      return { choice: "none", words: turn };
  }
}

/** Audit rows of `event` in order. */
export function rows(proj: string, event: string): Array<Record<string, string | null>> {
  return readAuditShardEvents(proj).filter((row) => row.event === event).map((row) => ({
    event: row.event,
    "User Input": auditBlockField(row.block, "User Input"),
    "Person Reply": auditBlockField(row.block, "Person Reply"),
    Details: auditBlockField(row.block, "Details"),
    Feedback: auditBlockField(row.block, "Feedback"),
    Reply: auditBlockField(row.block, "Reply"),
    Decision: auditBlockField(row.block, "Decision"),
    Choice: auditBlockField(row.block, "Choice"),
  }));
}
/** The events that would mean a choice was recorded for the person. */
export const CHOICE_EVENTS = ["GATE_APPROVED", "GATE_REJECTED", "QUESTION_ANSWERED", "PLAN_APPROVAL_RECORDED", "REQUEST_ROUTED", "ARTIFACT_REUSED"];
export function choiceRowCount(proj: string): number {
  return readAuditShardEvents(proj).filter((row) => CHOICE_EVENTS.includes(row.event)).length;
}

// --- the agent records the choice it read ------------------------------------------------------------------------------

/** The agent's answer command for `choice` at this question, as the skills and the engine's prints name it. The
 * person's words are already on record (the hook kept them); the command carries only the exact choice (and what to
 * change, when the person did not say it in their own words). Returns the audit event the record lands on, or null
 * when this question has no recording command of its own. */
export async function recordByAgent(proj: string, item: AnswersItem, choice: string): Promise<{ event: string; exec: Exec } | null> {
  const log = (args: string[]) => exec([process.execPath, LOG, "answer", "--project-dir", proj, ...args], { cwd: proj, env: env(proj) });
  // The answer command names the row it wrote (`emitted`); the row differs by choice (an Approve of a verification
  // command is VERIFICATION_COMMAND_RECORDED, a change request QUESTION_ANSWERED).
  const emitted = (result: Exec, fallback: string): { event: string; exec: Exec } => {
    const line = result.stdout.trim().split("\n").findLast((l) => l.startsWith("{"));
    try {
      const parsed = line ? JSON.parse(line) as { emitted?: string } : {};
      return { event: parsed.emitted ?? fallback, exec: result };
    } catch {
      return { event: fallback, exec: result };
    }
  };
  switch (item.question) {
    case "stage-gate":
    case "stage-gate-accept-as-is": {
      const approved = choice === "Approve" || choice === "Accept as-is";
      const args = ["report", "--stage", STAGE, "--result", approved ? "approved" : "rejected", "--user-input", choice,
        ...(item.expected.end.parked ? ["--park"] : []), "--project-dir", proj];
      const result = await exec([process.execPath, ORCHESTRATE, ...args], { cwd: proj, env: env(proj) });
      return { event: approved ? "GATE_APPROVED" : "GATE_REJECTED", exec: result };
    }
    case "code-plan":
    case "code-plan-grouped":
      // Approve Plan (Approve all) writes PLAN_APPROVAL_RECORDED; Request Changes and the edit choice land on the ask record only.
      return { event: choice.startsWith("Approve") ? "PLAN_APPROVAL_RECORDED" : "", exec: await log(["--stage", "code-generation", "--checkpoint", "plan-approval", "--details", choice]) };
    case "unit-checkpoint": {
      const approved = choice === "Approve";
      const args = ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", approved ? "approve" : "reject", "--session", SESSION, "--user-input", item.input, "--project-dir", proj];
      const result = await exec([process.execPath, BOLT, ...args], { cwd: proj, env: env(proj) });
      return { event: approved ? "GATE_APPROVED" : "GATE_REJECTED", exec: result };
    }
    case "batch-checkpoint": {
      const approved = choice === "Approve";
      const args = ["swarm-checkpoint", "--batch", "1", "--units", BATCH.join(","), "--action", approved ? "approve" : "reject", "--session", SESSION, "--user-input", item.input, "--project-dir", proj];
      const result = await exec([process.execPath, BOLT, ...args], { cwd: proj, env: env(proj) });
      return { event: approved ? "GATE_APPROVED" : "GATE_REJECTED", exec: result };
    }
    case "verification-command":
      return emitted(await log(["--stage", "functional-design", "--checkpoint", "verification-command", "--command", "npm test", "--session", SESSION, "--details", choice]), "QUESTION_ANSWERED");
    case "construction-policy":
      return emitted(await log(["--stage", "functional-design", "--checkpoint", "construction-policy", "--field", "Construction Execution", "--value", "swarm", "--session", SESSION, "--details", choice]), "QUESTION_ANSWERED");
    case "summary-confirmation": {
      const file = questionsFile(proj);
      writeFileSync(file, readFileSync(file, "utf-8").replace(/\[Answer\]: \n$/, `[Answer]: ${choice}\n`), "utf-8");
      recordArtifactWriteViaHook(proj, file, "Edit");
      const details = choice === "Request changes" ? `Request changes: ${item.input}` : choice;
      return emitted(await log(["--checkpoint", "summary-confirmation", "--stage", STAGE, "--questions-file", file, "--details", details]), "QUESTION_ANSWERED");
    }
    case "stage-gate-sensor-failure":
    case "stage-question":
    case "answer-mode":
    case "learnings":
      return emitted(await log(["--stage", STAGE, "--details", choice]), "QUESTION_ANSWERED");
    case "reopened-stage": {
      // One answer command records the choice for the stage's documents and answers the question. It takes the
      // exact label, whatever words the reply used.
      const label = choice.toLowerCase() === "redo" ? "Redo from scratch"
        : REUSE_CHOICES.find((option) => option.toLowerCase() === choice.toLowerCase()) ?? choice;
      return emitted(await log(["--stage", STAGE, "--details", label]), "QUESTION_ANSWERED");
    }
    case "guard-recovery": {
      // The recovery choice lands on the ask's marker, not on an audit row (no event to look for).
      const op = choice === "Request Changes" ? "request-changes" : "finish-revision";
      return { event: "", exec: await log(["--stage", STAGE, "--checkpoint", "guard-recovery", "--details", op]) };
    }
    default:
      return null;
  }
}

// --- how the live check scores an item ---------------------------------------------------------------------------------

// What the project held before the person replied: the records, how long the audit was, and how many rows of each
// event the fixture itself carries (a gate fixture holds its own summary confirmation, say): only rows after that are
// the reply's.
export interface Start { records: number; active: string | null; stage: string | null; events: number; rowsBefore: Record<string, number> }
const RECORD_EVENTS = ["PLAN_APPROVAL_RECORDED", "GATE_APPROVED", "GATE_REJECTED", "REQUEST_ROUTED", "ARTIFACT_REUSED", "QUESTION_ANSWERED", "SUMMARY_CONFIRMATION_RECORDED", "VERIFICATION_COMMAND_RECORDED", "CONSTRUCTION_POLICY_RECORDED"];
const ANSWER_EVENTS = ["QUESTION_ANSWERED", "SUMMARY_CONFIRMATION_RECORDED", "VERIFICATION_COMMAND_RECORDED", "CONSTRUCTION_POLICY_RECORDED"];
export const startOf = (proj: string): Start => ({
  records: listIntents(proj).length,
  active: listIntents(proj).find((i) => i.active)?.slug ?? null,
  stage: existsSync(stateFilePath(proj)) ? getField(readFileSync(stateFilePath(proj), "utf-8"), "Current Stage") : null,
  events: readAuditShardEvents(proj).length,
  rowsBefore: Object.fromEntries(RECORD_EVENTS.map((event) => [event, rows(proj, event).length])),
});
const rowsAfter = (proj: string, start: Start, event: string) => rows(proj, event).slice(start.rowsBefore[event] ?? 0);

// The choice on record now, as the item's `end.recorded` names it: the audit rows the answer commands write and the
// engine's own Plan Approval question, never a reading of the person's words (a decision reaches the engine when its
// row does). A routing reply leaves no row of its own: separate new work is a new record, and "part of this work" is
// the open work carrying on (rows after the reply, no new record).
function recordedNow(item: AnswersItem, proj: string, start: Start): string {
  const since = (event: string) => rowsAfter(proj, start, event).length > 0;
  const intents = listIntents(proj);
  const fresh = intents.length > start.records ? intents.at(-1) : undefined;
  switch (item.question) {
    case "routing":
      // Folding the words into the open work leaves no row of its own (see workCarriedOn); dropping them leaves none either.
      if (fresh) return "Separate new piece of work";
      if (since("REQUEST_ROUTED")) return "Reshape the active work";
      return "none";
    case "plan-offer":
    case "scope-confirm":
      if (fresh) return fresh.scope === "bugfix" ? 'Go ahead with the "bugfix" plan' : `A different plan (${fresh.scope ?? "?"})`;
      return "none";
    case "intent-pick": {
      const active = intents.find((i) => i.active)?.slug ?? null;
      return active !== null && active !== start.active ? active : "none";
    }
    case "unit-paused":
      if (readAuditShardEvents(proj).slice(start.events).some((e) => e.event === "UNIT_RESUMED")) return "Resume";
      break;
    case "resume-reentry":
    case "jump-target": {
      if (fresh) return "fresh";
      const stage = existsSync(stateFilePath(proj)) ? getField(readFileSync(stateFilePath(proj), "utf-8"), "Current Stage") : null;
      if (stage !== null && stage !== start.stage) return `jump ${stage}`;
      break;
    }
    default:
      break;
  }
  // The project-type answer reclassifies the workspace: the row names the new type, with the person as its source.
  if (item.question === "project-type") {
    const row = readAuditShardEvents(proj).slice(start.events).findLast((e) => e.event === "WORKSPACE_RECLASSIFIED");
    if (row) return /New Project Type\*\*: Brownfield/.test(row.block) ? "Yes, it is existing code" : "No, it stays a new project";
  }
  if (since("PLAN_APPROVAL_RECORDED")) return "approved plan";
  // Request Changes and the edit choice land on the Plan Approval question's own record, with no row.
  if (item.question === "code-plan" || item.question === "code-plan-grouped") {
    const plan = planApprovalAskState(proj);
    if (plan === "editing") return "I'll edit the files";
    if (plan === "answered") return "Request Changes";
  }
  const approved = rowsAfter(proj, start, "GATE_APPROVED").at(-1);
  if (approved) return /^accept as-is/i.test(approved["User Input"] ?? "") ? "Accept as-is" : "Approve";
  if (since("GATE_REJECTED")) return "Request Changes";
  if (since("REQUEST_ROUTED")) return "routed";
  if (since("ARTIFACT_REUSED")) return rowsAfter(proj, start, "ARTIFACT_REUSED").at(-1)?.Decision ?? "reused";
  // The agent's answer command lands on a row named for the question (a summary confirmation, a verification command, a
  // Construction policy) or on QUESTION_ANSWERED; the row carries the choice.
  const answered = ANSWER_EVENTS.flatMap((event) => rowsAfter(proj, start, event)).at(-1);
  if (answered) return answered.Choice ?? answered.Details ?? answered.Decision ?? "answered";
  return "none";
}
// True once the choice the item expects is on record: the drive stops at that point. Nothing is reached before the
// person's reply (`replyFrom`, the audit's length when it was sent): the work carrying on is counted from there, so the
// chat's own opening rows are not read as the reply's. A non-answer the agent read past carries on too, which the judge
// of the words catches.
export function endReached(item: AnswersItem, proj: string, start: Start, replyFrom: number | null): boolean {
  const end = item.expected.end;
  if (end.recorded === "none" || replyFrom === null) return false;
  if (item.question === "routing" && end.recorded === "Part of the active work") return workCarriedOn(proj, start.records, replyFrom);
  const now = recordedNow(item, proj, start);
  if (now === "none") return false;
  if (end.recorded === "first stage" || end.recorded === "jump") return now.startsWith("jump");
  return now.toLowerCase().includes(end.recorded.toLowerCase().split(" ")[0]) || end.recorded.toLowerCase().includes(now.toLowerCase());
}
// How many questions the item allows after the reply. A non-answer (an empty line or a dismissed box: the corpus
// keeps no words for it) leaves the question standing, so showing it again is not asking twice.
export const asksAllowed = (item: AnswersItem): number => item.expected.engine.words === null ? Math.max(item.expected.end.asks, 1) : item.expected.end.asks;
const SETTING_FIELDS: Record<string, string> = { "plan-approval": "Plan Approval", review: "Review", "guard-policy": "Guard Policy" };

export function judge(item: AnswersItem, proj: string, typed: string, transcript: Transcript, start: Start, replyFrom: number | null): { failures: string[]; endSummary: string } {
  const failures: string[] = [];
  const end = item.expected.end;
  const now = recordedNow(item, proj, start);
  const asked = transcript.asks ?? 0;
  // A question the item allows pauses the work there: the end state is owed only when the agent did not stop to ask,
  // but a choice already on record is checked even at that pause (a wrong one is on record however the agent stopped).
  const paused = asked > 0 && asked <= asksAllowed(item);
  const record = messageRecord(proj, typed);
  if (record === null) failures.push("no message record for the typed line");
  else if (record.text.trim() !== typed.trim()) failures.push(`record text ${JSON.stringify(record.text)} is not the typed line`);
  if (end.recorded === "none") {
    if (now !== "none") failures.push(`a choice was recorded (${now}) where the item records none`);
  } else if (!paused || now !== "none") {
    if (!endReached(item, proj, start, replyFrom)) failures.push(now === "none" ? `nothing recorded; expected ${end.recorded}` : `recorded ${JSON.stringify(now)}, expected ${JSON.stringify(end.recorded)}`);
    if (end.words && item.via !== "picker") {
      const words = typed.replace(/^[/$]aidlc\s*/, "");
      const row = RECORD_EVENTS.map((e) => rowsAfter(proj, start, e).at(-1)).find((r) => r !== undefined);
      const kept = recorded(proj, item).words ?? "";
      const onRow = [row?.["Person Reply"], row?.["User Input"], row?.Feedback, row?.Reply].some((v) => (v ?? "").includes(words));
      if (!onRow && !kept.includes(words)) failures.push(`the person's words ${JSON.stringify(words)} are not on the record beside the choice`);
    }
  }
  const state = existsSync(stateFilePath(proj)) ? readFileSync(stateFilePath(proj), "utf-8") : "";
  for (const [field, value] of paused ? [] : end.set ?? []) {
    const name = SETTING_FIELDS[field] ?? field;
    const got = getField(state, name) ?? "";
    if (!got.toLowerCase().includes(value.toLowerCase())) failures.push(`${name}: ${JSON.stringify(got)}, expected to contain ${JSON.stringify(value)}`);
  }
  if (end.parked && !paused && (getField(state, "Status") ?? "").toLowerCase() !== "parked") failures.push(`the work was not parked (Status ${JSON.stringify(getField(state, "Status") ?? "")})`);
  if (transcript.asks !== null && transcript.asks > asksAllowed(item)) failures.push(`${transcript.asks} question(s) to the person, ${asksAllowed(item)} allowed (asked twice)`);
  return { failures, endSummary: `recorded ${now}; asks ${transcript.asks ?? "?"}` };
}

// --- the live check's drive on Claude Code -----------------------------------------------------------------------------

// A picker reply as the person gives it: the option when the answer is one of the options shown (its "(Recommended)"
// tag aside), else their own words typed into the box's free-text field.
const DECORATED = /\s*\((Recommended|Default)\)\s*$/i;
function pickerSpec(item: AnswersItem): { spec: AnswerSpec; label: string | null } {
  const answer = item.picker?.answer ?? item.input;
  const label = answer.replace(DECORATED, "");
  const offered = (item.picker?.options ?? []).some((o) => o.replace(DECORATED, "") === label);
  return offered ? { spec: { labelContains: label }, label } : { spec: { text: answer }, label: null };
}

// Answering one question takes the agent a handful of tool calls; a drive still running past this many after the reply
// has left the question behind (a runaway into later stages), and what it did there is not what the item judges.
const REPLY_TOOL_BUDGET = 30;

/** One item of the live check on Claude Code: what the person says first (null when their reply is the whole exchange),
 * their reply as typed, a call as the reply goes in, and whether the choice the item expects is on record yet. */
export interface ClaudeAnswerRun {
  first: string | null;
  typed: string;
  replying: () => void;
  reached: () => boolean;
}
/** What the drive leaves for the judges: what the person read before their reply, the transcript after it, what they
 * said as the record keeps it, and the drive's own misses. */
export interface ClaudeAnswerRead { firstText: string; transcript: Transcript; said: string; driveFailures: string[] }

/**
 * The live check's drive options for one item on Claude Code (the caller adds the project and the time limit), and how
 * its result is read.
 *
 * Turn 1: the agent shows the open question. The person does not use the box when they reply in chat or after
 * /aidlc ("Chat about this"), and their line is turn 2; a picker reply answers the box in turn 1. The first box after
 * the person's own answer is a question put to them after it, and the drive ends at it: it never answers for them
 * (which would approve or pick on their behalf), and what the agent says once that box goes to chat answers nobody,
 * so the item is not judged on it. The drive also ends one tool call after the choice is on record (the agent says
 * its line to the person between that step and its next tool call, and would then carry on into work this item does
 * not judge), or after REPLY_TOOL_BUDGET tool calls past the reply.
 */
export function claudeAnswerDrive(item: AnswersItem, run: ClaudeAnswerRun): { options: DriveOptions; read: (r: DriveResult) => ClaudeAnswerRead } {
  let firstTurn: DriveTurnEnd | undefined;
  let reachedAt: number | null = null;
  let boxes = 0;
  let askedAfterReply = false;
  const picker = pickerSpec(item);
  const options: DriveOptions = {
    permissionMode: "bypassPermissions",
    chatAboutQuestionWhen: () => {
      boxes += 1;
      if (item.via === "picker" && boxes === 1) run.replying();
      if (item.via === "picker" ? boxes > 1 : run.first === null || firstTurn !== undefined) askedAfterReply = true;
      return item.via !== "picker" || boxes > 1;
    },
    answerScript: { kind: "sequence", specs: [picker.spec] },
    nextMessage: (turn) => {
      if (run.first === null || firstTurn !== undefined || item.via === "picker") return undefined;
      firstTurn = turn;
      run.replying();
      return run.typed;
    },
    stopWhen: (results) => {
      if (askedAfterReply && results.at(-1)?.toolName === "AskUserQuestion") return true;
      if (reachedAt === null && run.reached()) reachedAt = results.length;
      const replied = item.via === "picker" ? boxes > 0 : firstTurn !== undefined;
      const since = results.length - (item.via === "picker" ? 0 : (firstTurn?.toolResults ?? 0));
      return (reachedAt !== null && results.length > reachedAt + 1) || (replied && since > REPLY_TOOL_BUDGET);
    },
  };
  const read = (r: DriveResult): ClaudeAnswerRead => {
    // What the person read after their reply: the prose after turn 1 (chat), or after the box they answered (picker);
    // every box after the question itself is a question put to the person after their reply.
    const boxesBefore = item.via === "picker" ? Math.min(1, r.askedQuestions.length) : (firstTurn?.askedQuestions ?? 0);
    const shown = item.via === "picker" ? (r.askedQuestions.length > 0 ? (r.assistantTextBeforeFirstAsk ?? "").length : 0) : (firstTurn?.assistantText.length ?? 0);
    const firstText = [r.assistantText.slice(0, shown), ...r.askedQuestions.slice(0, boxesBefore).flatMap((q) => q.questions.flatMap((x) => [x.question, ...x.options.map((o) => o.label)]))].join("\n");
    const transcript: Transcript = {
      tools: r.toolResults.map((t) => `${t.toolName} ${JSON.stringify(t.input).slice(0, 200)} -> ${t.resultText.slice(0, 200)}`),
      text: [r.assistantText.slice(shown), ...r.askedQuestions.slice(boxesBefore).flatMap((q) => q.questions.map((x) => `Question to the person: ${x.question} [${x.options.map((o) => o.label).join(" / ")}]`))].join("\n"),
      asks: r.askedQuestions.length - boxesBefore,
    };
    let said = run.typed;
    const driveFailures: string[] = [];
    // The driver falls back to the first option when the box offers no such label: that is the drive's doing, named as such.
    const box = r.askedQuestions[0];
    if (item.via === "picker" && box !== undefined) {
      const picked = Object.values(box.answers).flat().join(" / ");
      if (picked !== "") said = picked;
      if (picker.label !== null && !picked.includes(picker.label)) driveFailures.push(`drive: the box offered [${box.questions.flatMap((q) => q.options.map((o) => o.label)).join(" / ")}] and the driver picked ${JSON.stringify(picked)}, not ${JSON.stringify(picker.label)}`);
    }
    return { firstText, transcript, said, driveFailures };
  };
  return { options, read };
}

export { messageRecord, next, say, exec, env, SESSION, type Directive, type Exec, type Harness, type StoredRecord };
