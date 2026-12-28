// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report, audit:GATE_APPROVED, audit:STAGE_AWAITING_APPROVAL, function:approvesTogetherStages, function:approvedTogetherCover, function:planChangeDirective, function:openGateApprovesTogether
//
// CLI-contract test: when Construction runs one Unit at a time (unit-major) and
// Unit checkpoints are off, the per-Unit stages' approvals that come due after
// the last Unit is built are ONE question, not one per stage. mechanism = cli.
//
// What the person sees: after alpha and beta are built, one question names every
// stage still waiting ("Functional Design, NFR Requirements, NFR Design,
// Infrastructure Design and Code Generation are complete for alpha and beta. How
// would you like to proceed?"), and one Approve approves each of them with their
// words. A change request approves nothing. A stage that cannot be approved yet
// stops the run there, and once it is fixed the approval already given covers it.
//
// Pinned here:
//   1. the first late gate carries the engine-computed list and its question;
//   2. opening that gate names the stage after the last listed one;
//   3. one person turn and one approval approve every listed stage;
//  3b. each stage approved with it carries that approval's words, whatever shard an older one sits in;
//  3e. where the plan ends with the last listed stage, the gate's line on open points says that the work ends;
//   4. a change request approves nothing;
//   5. a stage that cannot be approved yet stops there; fixed, it needs no new ask;
//  5b. on Kiro IDE that stage opens its gate as the step says, its approval report runs, and the approval covers it;
//   6. checkpoints on, stage-major, and a lone remaining stage keep today's flow;
//   7. no shipped prose still describes the late per-stage cascade;
//   8. a reply another question used, or a question put since, approves nothing;
//  8b. a message sent before a listed stage's output was last written approves nothing;
//   9. autonomous Construction and team-owned Units keep one turn, one gate, and the line on open points at such a
//      late gate does not say that the agent still builds;
//  10. the learnings question surfaces each listed stage; any other stage is still refused;
//  11. "skip Functional Design and approve the rest": the skip step names the approval of the
//      rest, which approves them together; a skip alone leaves them to their question;
//  13. a review of a listed stage recorded after the one answer that raises a finding ends what
//      that answer covers for that stage: its gate, the one question for it and the rest, shows
//      the finding before it is approved (under strict after a change asked at the gate; under
//      strict and under the feature scope's own off after a review done late); a clean review
//      does not end it, nor a review of another listed stage, nor an earlier pass when the
//      latest is clean; only a finding the one question never showed open counts: one shown there
//      and still open (another Unit's, or kept open since at the same or a lower severity) does
//      not, one raised in severity since or fixed before it and back since does;
//  14. the one question's brief and its line list every listed stage's open findings before the
//      answer, each labelled by its stage; a fix asked as they approve goes with the stage whose
//      finding it names (a bare id the first stage carries is its own), a resumed report too; a fix
//      naming two findings or none goes back to the agent before anything is approved, and its
//      corrected report records the approval on the same reply; rejecting a later stage's
//      finding there leaves the question open, the agent told the two ways that answer decides it.
//
// SOURCE UNDER TEST (dist/claude/.claude/tools/): aidlc-orchestrate.ts next and
// report, aidlc-state.ts gate-start and approve, through the spawned engine.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  recordArtifactWriteViaHook,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seedBoltDag,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  approvesTogetherStages,
  artifactFilename,
  auditBlockField,
  latestMainWorkflowStageRunFloorForProject,
  readAuditShardEvents,
  resolveGuardPolicy,
  setGuardPolicyLine,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  renderTestingContract,
  resolveTestingPosture,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const KIRO_IDE_TREE = join(REPO_ROOT, "dist", "kiro-ide", ".kiro");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const LEARNINGS = join(AIDLC_SRC, "tools", "aidlc-learnings.ts");
const RUNTIME = join(AIDLC_SRC, "tools", "aidlc-runtime.ts");

const UNITS = ["alpha", "beta"];
const BLOCK = [
  "functional-design",
  "nfr-requirements",
  "nfr-design",
  "infrastructure-design",
  "code-generation",
];
const NAMES = [
  "Functional Design",
  "NFR Requirements",
  "NFR Design",
  "Infrastructure Design",
  "Code Generation",
];
const ONE_QUESTION =
  "Functional Design, NFR Requirements, NFR Design, Infrastructure Design and Code Generation " +
  "are complete for alpha and beta. How would you like to proceed?";

// Each per-unit construction stage's produces[] (stage frontmatter).
const PRODUCES: Record<string, string[]> = {
  "functional-design": ["entities", "rules", "functional-spec", "frontend-components", "traceability"],
  "nfr-requirements": [
    "performance-requirements",
    "security-requirements",
    "scalability-requirements",
    "reliability-requirements",
    "observability-requirements",
    "tech-stack-decisions",
    "traceability",
  ],
  "nfr-design": [
    "performance-design",
    "security-design",
    "scalability-design",
    "reliability-design",
    "observability-design",
    "logical-components",
    "traceability",
  ],
  "infrastructure-design": ["infrastructure-specification", "monitoring-design", "cicd-pipeline", "traceability"],
  "code-generation": ["code-generation-plan", "unit-test-instructions", "code-summary", "traceability"],
};
const REVIEW_ARTIFACTS: Record<string, string> = {
  "functional-design": "functional-spec",
  "nfr-requirements": "security-requirements",
  "nfr-design": "security-design",
  "infrastructure-design": "cicd-pipeline",
  "code-generation": "code-generation-plan",
};

// The state file's checkbox separator (an em dash), spelled as an escape here.
const SEP = "\u2014";

// A plan of the person's own that ends with the last per-Unit stage.
const PLAN_ENDS_WITH_BLOCK = [
  ...BLOCK.map((slug, i) => `- [${i === 0 ? "-" : " "}] ${slug} ${SEP} EXECUTE`),
  ...[
    "build-and-test", "ci-pipeline", "deployment-pipeline", "environment-provisioning", "deployment-execution",
    "observability-setup", "incident-response", "performance-validation", "feedback-optimization",
  ].map((slug) => `- [ ] ${slug} ${SEP} SKIP`),
].join("\n");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) cleanupTestProject(tempDirs.pop());
});

interface Directive {
  kind?: string;
  stage?: string;
  unit?: string;
  gate?: unknown;
  next_stage?: string | null;
  approve_together?: {
    stages?: { slug?: string; name?: string }[];
    units?: string[];
    prompt?: string;
  };
  [k: string]: unknown;
}

// A Construction-phase state after every Unit is built, with Current Stage at
// the first per-Unit stage. `checkpoints` adds the checkpoint field; with
// `stageMajor` the iteration field is left out (stage-major).
function constructionState(opts: {
  checkpoints?: "enabled" | "disabled";
  stageMajor?: boolean;
  autonomous?: boolean;
  team?: boolean;
  current?: string;
  checkboxes?: string;
}): string {
  const checkboxes = opts.checkboxes ??
    `- [-] functional-design ${SEP} EXECUTE
- [ ] nfr-requirements ${SEP} EXECUTE
- [ ] nfr-design ${SEP} EXECUTE
- [ ] infrastructure-design ${SEP} EXECUTE
- [ ] code-generation ${SEP} EXECUTE
- [ ] build-and-test ${SEP} EXECUTE`;
  const iteration = opts.stageMajor ? "" : "- **Construction Iteration**: unit-major\n";
  const checkpoints = opts.checkpoints ? `- **Construction Checkpoints**: ${opts.checkpoints}\n` : "";
  const autonomy = opts.autonomous ? "- **Construction Autonomy Mode**: autonomous\n" : "";
  const team = opts.team ? "- **Unit Ownership**: team\n" : "";
  return `# AI-DLC State Tracking

## Project Information
- **Project**: late design gates test
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: 8
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0
${iteration}${checkpoints}${autonomy}${team}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### CONSTRUCTION PHASE
${checkboxes}

### INCEPTION PHASE
- [-] domain-design ${SEP} EXECUTE

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${opts.current ?? "functional-design"}
- **Status**: Running
`;
}

function coverUnit(proj: string, unit: string, slug: string): void {
  const dir = join(seededRecordDir(proj), "construction", unit, slug);
  mkdirSync(dir, { recursive: true });
  for (const name of PRODUCES[slug]) {
    writeFileSync(join(dir, artifactFilename(name)), `# ${name} for ${unit}\n`);
  }
}

// With `finding`, the review is READY with that one Minor finding, written to
// the record slot the request names.
function logReviewReady(proj: string, stage: string, unit: string, finding?: string): void {
  const reviewer = "aidlc-architecture-reviewer-agent";
  const artifact = join(
    seededRecordDir(proj),
    "construction",
    unit,
    stage,
    artifactFilename(REVIEW_ARTIFACTS[stage]),
  );
  if (stage === "code-generation") {
    writeFileSync(
      join(seededRecordDir(proj), "construction", unit, stage, "source-manifest.json"),
      `${JSON.stringify({ stage, unit, version: 1, writes: [] }, null, 2)}\n`,
    );
  }
  const args = [
    LOG, "review", "--stage", stage, "--reviewer", reviewer, "--unit", unit,
    "--iteration", "1", "--project-dir", proj,
  ];
  const env = { ...process.env, AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1" };
  const opts = { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" as const, env };
  const request = spawnSync(BUN, args, opts);
  if ((request.status ?? -1) !== 0) {
    throw new Error(`review request failed: ${request.stdout ?? ""}${request.stderr ?? ""}`);
  }
  if (finding === undefined) {
    appendFileSync(
      artifact,
      "\n## Review\n\n**Verdict:** READY\n" +
        `**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`,
      "utf-8",
    );
  } else {
    const { reviewFile } = JSON.parse(request.stdout) as { reviewFile: string };
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    writeFileSync(
      draft,
      `## Review\n\n**Verdict:** READY\n**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\n` +
        "**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n" +
        `| Minor | ${relative(proj, artifact).replaceAll("\\", "/")} > section | ${finding} | Say how |\n` +
        "\n### Summary\n\nReady.\n",
      "utf-8",
    );
  }
  const verdict = spawnSync(BUN, [...args, "--verdict", "READY"], opts);
  if ((verdict.status ?? -1) !== 0) {
    throw new Error(`review verdict failed: ${verdict.stdout ?? ""}${verdict.stderr ?? ""}`);
  }
}

// A Unit's built Code Generation step: a ready plan beside its instructions,
// and the start and completion receipts the build records in this attempt.
function buildUnit(proj: string, unit: string): void {
  const dir = join(seededRecordDir(proj), "construction", unit, "code-generation");
  writeFileSync(
    join(dir, "code-generation-plan.md"),
    "# Code Generation Plan\n\n## Steps\n\n- [x] Step 1: build `src/" + unit + ".ts`\n\n" +
      renderTestingContract(resolveTestingPosture(proj)),
  );
  writeFileSync(join(dir, "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun the tests.\n");
  const floor = latestMainWorkflowStageRunFloorForProject(proj, "code-generation", true, unit);
  for (const event of ["UNIT_STARTED", "UNIT_COMPLETED"]) {
    appendAuditEntry(event, { Stage: "code-generation", Unit: unit, "Run floor": floor }, proj);
  }
}

// Every Unit built and reviewed, except the (stage, unit) pairs in `unreviewed`.
function seedBuiltProject(
  opts: Parameters<typeof constructionState>[0] = {},
  unreviewed: [string, string][] = [],
): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  seedAidlcMemory(proj);
  writeFileSync(seededStateFile(proj), constructionState(opts));
  seedBoltDag(proj, UNITS);
  for (const unit of UNITS) {
    for (const stage of BLOCK) coverUnit(proj, unit, stage);
  }
  for (const unit of UNITS) {
    // Built first, so each review is of the files as they stand.
    buildUnit(proj, unit);
    for (const stage of BLOCK) {
      if (!unreviewed.some(([s, u]) => s === stage && u === unit)) logReviewReady(proj, stage, unit);
    }
  }
  return proj;
}

function engineEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Not a Git checkout; source freshness is exercised end to end elsewhere.
    AIDLC_SKIP_SOURCE_FRESHNESS: "1",
  };
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  // The person's turn is what one approval stands on: keep the presence check on.
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  return env;
}

function runNext(proj: string): Directive {
  const r = runOrchestrateNext(ORCH, proj, [], { env: engineEnv() });
  if (r.directive === null) {
    throw new Error(`next did not emit parseable JSON. status=${r.status}\n${r.stdout}\n${r.stderr}`);
  }
  return r.directive as Directive;
}

function runReport(proj: string, args: string[]): Directive {
  const r = spawnSync(BUN, [ORCH, "report", ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: engineEnv(),
  });
  try {
    return JSON.parse((r.stdout ?? "").trim()) as Directive;
  } catch {
    throw new Error(`report did not emit parseable JSON. status=${r.status}\n${r.stdout}\n${r.stderr}`);
  }
}

// The agent puts a question to the person (log decision, before showing it, as
// the protocol has it); with `answered`, the person then replies and that reply
// answers it (log answer). An answer needs a reply sent after its question.
function logQuestion(proj: string, stage: string, answered: boolean): void {
  const opts = { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" as const, env: engineEnv() };
  const asked = spawnSync(BUN, [
    LOG, "decision", "--stage", stage, "--decision", "Which name should the order entity use?",
    "--options", "Order,Purchase", "--project-dir", proj,
  ], opts);
  if ((asked.status ?? -1) !== 0) throw new Error(`log decision failed: ${asked.stdout ?? ""}${asked.stderr ?? ""}`);
  if (!answered) return;
  personReplies(proj);
  const answer = spawnSync(BUN, [LOG, "answer", "--stage", stage, "--details", "Purchase", "--project-dir", proj], opts);
  if ((answer.status ?? -1) !== 0) throw new Error(`log answer failed: ${answer.stdout ?? ""}${answer.stderr ?? ""}`);
}

// The person replies, as the prompt hook records it.
function personReplies(proj: string): void {
  appendAuditEntry("HUMAN_TURN", {}, proj);
}

function rows(proj: string, event: string): { stage: string | null; block: string }[] {
  return readAuditShardEvents(proj)
    .filter((row) => row.event === event)
    .map((row) => ({ stage: auditBlockField(row.block, "Stage"), block: row.block }));
}

function currentStage(proj: string): string | undefined {
  return /\*\*Current Stage\*\*:\s*(\S+)/.exec(readFileSync(seededStateFile(proj), "utf-8"))?.[1];
}

const SESSION = "01995000-7a11-7000-8000-00000000c0de";

function chatEnv(proj: string): NodeJS.ProcessEnv {
  return { ...engineEnv(), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_SESSION_OVERRIDE: SESSION };
}

// What the person types at the question, through the human-turn hook every harness uses.
function says(proj: string, prompt: string): void {
  const res = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...chatEnv(proj), AIDLC_UNATTENDED: "0" },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  if ((res.status ?? -1) !== 0) throw new Error(`human-turn hook failed: ${res.stdout ?? ""}${res.stderr ?? ""}`);
}

// The agent runs a command the engine's step names, as it names it.
function runNamed(proj: string, command: string): Directive {
  const words = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]);
  expect(words[0]).toBe("bun");
  // A copy tree starts Bun with its own config and --no-env-file before the
  // script: the config comes from the build under test, as the tool does.
  const options: string[] = [];
  let at = 1;
  for (; String(words[at]).startsWith("--"); at++) {
    options.push(words[at].startsWith("--config=")
      ? `--config=${join(AIDLC_SRC, "tools", words[at].replace(/^--config=\.claude\/tools\//, ""))}`
      : words[at]);
  }
  const tool = join(AIDLC_SRC, "tools", String(words[at]).replace(/^\.claude\/tools\//, ""));
  const r = spawnSync(BUN, [...options, tool, ...words.slice(at + 1), "--project-dir", proj], {
    cwd: proj,
    env: chatEnv(proj),
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, `${command}\n${r.stdout}${r.stderr}`).toBe(0);
  return JSON.parse((r.stdout ?? "").split("\n").find((line) => line.trim().startsWith("{")) ?? "{}") as Directive;
}

function openFirstGate(proj: string): { gate: Directive; opened: Directive } {
  const gate = runNext(proj);
  const opened = runReport(proj, ["--stage", "functional-design", "--result", "awaiting-approval"]);
  return { gate, opened };
}

describe("t-late-design-gates-one-approval: one question for the late stage approvals", () => {
  test("1: the first late gate carries every waiting stage and one question naming them", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    const gate = runNext(proj);
    expect(gate).toMatchObject({ kind: "run-stage", stage: "functional-design", gate: true, unit: "beta" });
    expect(gate.approve_together?.stages?.map((s) => s.slug)).toEqual(BLOCK);
    expect(gate.approve_together?.stages?.map((s) => s.name)).toEqual(NAMES);
    expect(gate.approve_together?.units).toEqual(UNITS);
    expect(gate.approve_together?.prompt).toBe(ONE_QUESTION);
  });

  test("1b: a workflow without the checkpoint field gets the same one question", () => {
    const proj = seedBuiltProject();
    expect(runNext(proj).approve_together?.prompt).toBe(ONE_QUESTION);
  });

  test("2: the gate's record and its question name the same stages; the next stage follows the last", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    const { gate, opened } = openFirstGate(proj);
    expect(opened.kind).toBe("print");
    expect(opened.next_stage).toBe("Build and Test");
    const open = rows(proj, "STAGE_AWAITING_APPROVAL").filter((r) => r.stage === "functional-design");
    expect(open.length).toBe(1);
    const recorded = (auditBlockField(open[0].block, "Approves Together") ?? "").split(", ");
    expect(recorded).toEqual(gate.approve_together?.stages?.map((s) => s.slug ?? "") ?? []);
    const names = gate.approve_together?.stages?.map((s) => s.name) ?? [];
    expect(gate.approve_together?.prompt?.startsWith(`${names.slice(0, -1).join(", ")} and ${names.at(-1)} are complete`))
      .toBe(true);
  });

  test("3: one reply and one approval approve every listed stage with the person's words", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    openFirstGate(proj);
    personReplies(proj);
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind).toBe("done");
    const approved = rows(proj, "GATE_APPROVED");
    expect(approved.map((r) => r.stage)).toEqual(BLOCK);
    for (const row of approved) expect(auditBlockField(row.block, "User Input")).toBe("Approve");
    for (const row of approved.slice(1)) {
      expect(auditBlockField(row.block, "Approved Together With")).toBe("functional-design");
    }
    expect(rows(proj, "GATE_REJECTED").length).toBe(0);
    expect(currentStage(proj)).toBe("build-and-test");
  });

  // A team clone keeps a teammate's shard beside this one, read in name order,
  // not time order: an older approval of the first stage there is not this one.
  test("3b: the stages approved together carry this approval's words, whatever shard an older approval sits in", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    openFirstGate(proj);
    const audit = join(seededRecordDir(proj), "audit");
    writeFileSync(join(audit, "zzzz-teammate.md"), [
      "# AI-DLC Audit Log", "",
      "## Gate Approved",
      "**Timestamp**: 2020-01-01T00:00:00Z",
      "**Event**: GATE_APPROVED",
      "**Stage**: functional-design",
      "**User Input**: Approve",
      "**Person Reply**: an approval from before the reopen",
      "**Message Id**: 0ldc0de0",
      "", "---", "",
    ].join("\n"));
    says(proj, "approve them all");
    const done = runNamed(proj, "bun .claude/tools/aidlc-orchestrate.ts report --stage functional-design --result approved --user-input Approve");
    expect(done.kind, JSON.stringify(done).slice(0, 300)).toBe("done");
    const approved = rows(proj, "GATE_APPROVED").filter((r) => auditBlockField(r.block, "Timestamp") !== "2020-01-01T00:00:00Z");
    expect(approved.map((r) => r.stage)).toEqual(BLOCK);
    const words = auditBlockField(approved[0].block, "Person Reply");
    const id = auditBlockField(approved[0].block, "Message Id");
    expect(words).toBe("approve them all");
    for (const row of approved.slice(1)) {
      expect(auditBlockField(row.block, "Person Reply"), row.stage ?? "").toBe(words);
      expect(auditBlockField(row.block, "Message Id"), row.stage ?? "").toBe(id);
    }
  });

  // "Approve, but make sure R-01 gets handled": the question showed the first
  // stage's review, so the fix asked is its finding. A stage approved with it
  // leaves its own R-01 (a different finding) open, as a plain approval does,
  // and is never refused midway for an id only the first stage's review carries.
  test.each(["R-01", "functional-spec#R-01"])(
    "3c: --fix-finding %s is the first stage's; every stage approved with it approves and records no fix of its own",
    (selector) => {
      const proj = seedBuiltProject({ checkpoints: "disabled" }, [
        ["functional-design", "alpha"],
        ["nfr-requirements", "alpha"],
      ]);
      logReviewReady(proj, "functional-design", "alpha", "An empty cart is not covered");
      logReviewReady(proj, "nfr-requirements", "alpha", "No rate limit is said");
      openFirstGate(proj);
      personReplies(proj);
      const done = runReport(proj, [
        "--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
        "--fix-finding", selector,
      ]);
      expect(done.kind, JSON.stringify(done).slice(0, 400)).toBe("done");
      const approved = rows(proj, "GATE_APPROVED");
      expect(approved.map((r) => r.stage)).toEqual(BLOCK);
      const recorded = (stage: string) => {
        const block = approved.find((r) => r.stage === stage)?.block ?? "";
        const field = auditBlockField(block, "Review Finding Dispositions");
        const envelope = JSON.parse(field ?? '{"dispositions":[]}') as {
          dispositions: { artifact: string; id: string; status: string }[];
        };
        return envelope.dispositions.map((d) => [d.artifact.split("/").slice(-3).join("/"), d.id, d.status]);
      };
      expect(recorded("functional-design")).toEqual([
        ["alpha/functional-design/functional-spec.md", "R-01", "Fix requested"],
      ]);
      expect(recorded("nfr-requirements")).toEqual([
        ["alpha/nfr-requirements/security-requirements.md", "R-01", "Left open"],
      ]);
    },
  );

  // The one approval records a later stage's open findings too, so the gate's line names them with the first
  // stage's, each by its stage; what the person says about one goes with the approval to the stage it names, so
  // the line offers the same three ways as any gate. With only the first stage's own open, no stage is named. Every
  // Unit is built by then, so the line does not say that the agent may answer a point as it builds.
  test("3d: the gate's line names what a plain Approve leaves open at every listed stage, each labelled by its stage", () => {
    const accepts = (opened: Directive): string[] =>
      ((opened.change_notices ?? []) as string[]).filter((line) => line.startsWith("The review left"));
    const both = seedBuiltProject({ checkpoints: "disabled" }, [
      ["functional-design", "alpha"],
      ["nfr-requirements", "alpha"],
    ]);
    logReviewReady(both, "functional-design", "alpha", "An empty cart is not covered");
    logReviewReady(both, "nfr-requirements", "alpha", "No rate limit is said");
    expect(accepts(openFirstGate(both).opened)).toEqual([
      "The review left 2 points open: Functional Design R-01 (An empty cart is not covered) and NFR " +
        "Requirements R-01 (No rate limit is said). If you just approve, I'll move on with them still open. Or type your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).",
    ]);
    const shared = gateBrief(both);
    expect(shared).not.toContain("The review left");
    expect(shared).toContain("**Stages:** Functional Design, NFR Requirements\n");
    expect(shared).toContain("No rate limit is said");
    expect(shared).not.toContain("**Decision options:**");

    const first = seedBuiltProject({ checkpoints: "disabled" }, [["functional-design", "alpha"]]);
    logReviewReady(first, "functional-design", "alpha", "An empty cart is not covered");
    expect(accepts(openFirstGate(first).opened)).toEqual([
      "The review left one point open: R-01 (An empty cart is not covered). If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).",
    ]);
    expect(gateBrief(first)).not.toContain("The review left");
  });

  // The stage after this one is the next listed stage, which the same Approve covers: what counts is whether
  // anything comes after the last of them.
  test("3e: where the plan ends with the last listed stage, the line says that the work ends, and the one Approve completes it", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled", checkboxes: PLAN_ENDS_WITH_BLOCK }, [["functional-design", "alpha"]]);
    logReviewReady(proj, "functional-design", "alpha", "An empty cart is not covered");
    const { opened } = openFirstGate(proj);
    expect(((opened.change_notices ?? []) as string[]).filter((line) => line.startsWith("The review left"))).toEqual([
      "The review left one point open: R-01 (An empty cart is not covered). If you just approve, the work ends with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).",
    ]);
    expect(rows(proj, "WORKFLOW_COMPLETED")).toHaveLength(0);
    personReplies(proj);
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done).slice(0, 400)).toBe("done");
    expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual(BLOCK);
    expect(rows(proj, "WORKFLOW_COMPLETED")).toHaveLength(1);
  });

  test("4: a change request approves nothing", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    openFirstGate(proj);
    personReplies(proj);
    const reply = runReport(proj, [
      "--stage", "functional-design", "--result", "rejected",
      "--user-input", "Request Changes", "--reason", "name the order entity Purchase",
    ]);
    expect(reply.kind).not.toBe("error");
    expect(rows(proj, "GATE_APPROVED").length).toBe(0);
    expect(rows(proj, "GATE_REJECTED").map((r) => r.stage)).toEqual(["functional-design"]);
    expect(currentStage(proj)).toBe("functional-design");
  });

  test("5: a stage that cannot be approved yet stops there; once fixed, the approval given covers it", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    openFirstGate(proj);
    personReplies(proj);
    const first = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(first.kind).not.toBe("done");
    expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual(["functional-design", "nfr-requirements"]);
    expect(currentStage(proj)).toBe("nfr-design");

    // The agent finishes the missing review. The person is not asked again.
    logReviewReady(proj, "nfr-design", "beta");
    const fixed = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(fixed.kind).toBe("done");
    expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual(BLOCK);
    expect(currentStage(proj)).toBe("build-and-test");
  });

  test("5b: on Kiro IDE the stage fixed after the stop opens its gate, and the one approval given covers it", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    openFirstGate(proj);
    personReplies(proj);
    runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(currentStage(proj)).toBe("nfr-design");
    // The agent finishes the review and runs the report the not-ready step names.
    logReviewReady(proj, "nfr-design", "beta");
    runReport(proj, ["--stage", "nfr-design", "--result", "awaiting-approval"]);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toMatch(/^- \[\?\] nfr-design /m);
    // Its approval report goes through Kiro IDE's tool-call card first.
    cpSync(KIRO_IDE_TREE, join(proj, ".kiro"), { recursive: true });
    const approval = "bun .kiro/tools/aidlc.ts engine orchestrate report --stage nfr-design --result approved --user-input Approve";
    const card = spawnSync(BUN, [join(proj, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), "guard-tool-call"], {
      cwd: proj,
      input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: proj, tool_name: "execute_pwsh", tool_input: { command: approval } }),
      env: { ...engineEnv(), AIDLC_COMPILED_EXECUTABLE: "", CLAUDE_PROJECT_DIR: proj },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(card.status, card.stderr).toBe(0);
    expect(card.stderr).toBe("");
    const fixed = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(fixed.kind, JSON.stringify(fixed)).toBe("done");
    expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual(BLOCK);
  });

  test("8: a reply used by another question, or a question put since, approves nothing from the list", () => {
    // The person's reply answered a different question before the gate opened.
    const before = seedBuiltProject({ checkpoints: "disabled" });
    logQuestion(before, "functional-design", true);
    openFirstGate(before);
    const refused = runReport(before, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(refused.kind).not.toBe("done");
    expect(rows(before, "GATE_APPROVED").length).toBe(0);

    // A question put since the approval ends what the approval covers.
    const since = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    openFirstGate(since);
    personReplies(since);
    runReport(since, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(rows(since, "GATE_APPROVED").map((r) => r.stage)).toEqual(["functional-design", "nfr-requirements"]);
    logReviewReady(since, "nfr-design", "beta");
    logQuestion(since, "nfr-design", false);
    const later = runReport(since, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(later.kind).not.toBe("done");
    expect(rows(since, "GATE_APPROVED").length).toBe(2);
  });

  // The one approval stands on a reply sent after every listed stage's output
  // was last written: a message from earlier in the walk did not see the later
  // stages' work (the gate's rule; t-gate-reply-before-document pins the rest).
  test("8b: a message sent before a listed stage's output was last written does not approve the one gate", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["code-generation", "beta"]]);
    Bun.sleepSync(1100);
    says(proj, "use Purchase for the order entity");
    const early = auditBlockField(rows(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Message Id") as string;
    Bun.sleepSync(1100);
    // Beta's code, the last listed stage, is written after it (the write hook's row), then reviewed.
    const code = join(seededRecordDir(proj), "construction", "beta", "code-generation");
    for (const name of PRODUCES["code-generation"]) recordArtifactWriteViaHook(proj, join(code, artifactFilename(name)));
    logReviewReady(proj, "code-generation", "beta");
    openFirstGate(proj);
    const refused = runReport(proj, [
      "--stage", "functional-design", "--result", "approved", "--user-input", "Approve", "--message", early,
    ]);
    expect(rows(proj, "GATE_APPROVED").length, JSON.stringify(refused)).toBe(0);
    expect(String(refused.message ?? "")).toContain(`their message ${early} came before`);
    says(proj, "approve");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual(BLOCK);
  });

  test("9: autonomous Construction and team-owned Units keep one turn, one gate", () => {
    const autonomous = seedBuiltProject({ checkpoints: "disabled", autonomous: true }, [["functional-design", "alpha"]]);
    logReviewReady(autonomous, "functional-design", "alpha", "An empty cart is not covered");
    const gate = runNext(autonomous);
    expect(gate.approve_together).toBeUndefined();
    const opened = runReport(autonomous, ["--stage", "functional-design", "--result", "awaiting-approval"]);
    // Code Generation's own approval is still to come, but every Unit is built: nothing is built after this one.
    expect(((opened.change_notices ?? []) as string[]).filter((line) => line.startsWith("The review left"))).toEqual([
      "The review left one point open: R-01 (An empty cart is not covered). If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).",
    ]);
    personReplies(autonomous);
    runReport(autonomous, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(rows(autonomous, "GATE_APPROVED").map((r) => r.stage)).toEqual(["functional-design"]);
    expect(currentStage(autonomous)).toBe("nfr-requirements");

    // Team-owned Units answer their own Unit gates; none is ever one question.
    expect(approvesTogetherStages(constructionState({ checkpoints: "disabled", team: true }), "functional-design"))
      .toBeNull();
    expect(approvesTogetherStages(constructionState({ checkpoints: "disabled", autonomous: true }), "functional-design"))
      .toBeNull();
    expect(approvesTogetherStages(constructionState({ checkpoints: "disabled" }), "functional-design")).toEqual(BLOCK);
  });

  test("6: checkpoints on, stage-major and a lone remaining stage keep their own flow", () => {
    const withCheckpoints = seedBuiltProject({ checkpoints: "enabled" });
    expect(runNext(withCheckpoints).approve_together).toBeUndefined();

    const stageMajor = seedBuiltProject({ stageMajor: true });
    expect(runNext(stageMajor).approve_together).toBeUndefined();

    const lone = seedBuiltProject({
      checkpoints: "disabled",
      current: "code-generation",
      checkboxes: `- [x] functional-design ${SEP} EXECUTE
- [x] nfr-requirements ${SEP} EXECUTE
- [x] nfr-design ${SEP} EXECUTE
- [x] infrastructure-design ${SEP} EXECUTE
- [-] code-generation ${SEP} EXECUTE
- [ ] build-and-test ${SEP} EXECUTE`,
    });
    const gate = runNext(lone);
    expect(gate).toMatchObject({ kind: "run-stage", stage: "code-generation", gate: true });
    expect(gate.approve_together).toBeUndefined();
  });

  test("10: the learnings question surfaces every listed stage's notes; other stages are still refused", () => {
    const opts = { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" as const, env: engineEnv() };
    const surface = (proj: string, slug: string) =>
      spawnSync(BUN, [LEARNINGS, "surface", "--slug", slug, "--project-dir", proj], opts);
    // The stage graph surface reads its diary paths from, as a real install compiles it.
    const built = (state: Parameters<typeof constructionState>[0]) => {
      const proj = seedBuiltProject(state);
      const compiled = spawnSync(BUN, [RUNTIME, "--project-dir", proj, "compile"], opts);
      if ((compiled.status ?? -1) !== 0) throw new Error(`compile failed: ${compiled.stdout}${compiled.stderr}`);
      return proj;
    };
    const together = built({ checkpoints: "disabled" });
    for (const slug of BLOCK) {
      const r = surface(together, slug);
      expect(r.status, `${slug}: ${r.stdout}${r.stderr}`).toBe(0);
    }
    const later = surface(together, "build-and-test");
    expect(later.status).not.toBe(0);
    expect(later.stderr).toContain("slug mismatch");

    // With checkpoints on, or stage-major, there is no combined question: a
    // later stage is refused.
    for (const state of [{ checkpoints: "enabled" as const }, { stageMajor: true }]) {
      const refused = surface(built(state), "nfr-requirements");
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("slug mismatch");
    }
  });

  // "skip Functional Design and approve the rest" at the one question: the
  // skip was carried out and the approval dropped, so the other stages were
  // asked about again.
  for (const [said, skipped, rest] of [
    ["skip Functional Design and approve the rest", ["functional-design"], BLOCK.slice(1)],
    ["skip Functional Design and NFR Requirements, approve the rest", ["functional-design", "nfr-requirements"], BLOCK.slice(2)],
  ] as const) {
    test(`11: "${said}" skips ${skipped.length === 1 ? "it" : "them"} and approves the rest together`, () => {
      const proj = seedBuiltProject({ checkpoints: "disabled" });
      openFirstGate(proj);
      says(proj, said);
      const step = runOrchestrateNext(ORCH, proj, ["--skip", skipped.join(",")], { env: chatEnv(proj) }).directive as Directive;
      const message = String(step.message);
      const named = [...message.matchAll(/`(bun [^`]+)`/g)].map((m) => m[1]).filter((c) => !c.includes("--single"));
      const approve = named.find((c) => c.includes("--result approved"));
      expect(approve, message).toBe(
        withCopyLaunchOptions(`bun .claude/tools/aidlc-orchestrate.ts report --stage ${rest[0]} --result approved --user-input Approve`),
      );
      // The agent read their message as also approving the rest: every named command, in order.
      for (const command of named.filter((c) => !c.includes("--add"))) runNamed(proj, command);
      expect(rows(proj, "GATE_APPROVED").map((r) => r.stage)).toEqual([...rest]);
      expect(rows(proj, "STAGE_SKIPPED").map((r) => r.stage)).toContain("functional-design");
      expect(currentStage(proj)).toBe("build-and-test");
    });
  }

  test("11b: \"skip Functional Design\" alone leaves the rest to their question", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    openFirstGate(proj);
    says(proj, "skip Functional Design");
    const step = runOrchestrateNext(ORCH, proj, ["--skip", "functional-design"], { env: chatEnv(proj) }).directive as Directive;
    const skip = /`(bun [^`]+--result skipped[^`]*)`/.exec(String(step.message))?.[1];
    runNamed(proj, String(skip));
    expect(rows(proj, "GATE_APPROVED").length).toBe(0);
    const again = runOrchestrateNext(ORCH, proj, [], { env: chatEnv(proj) }).directive as Directive;
    expect(again.approve_together?.stages?.map((st) => st.slug)).toEqual(BLOCK.slice(1));
  });

  // A change the person asks for at an open gate under Guard Policy off is made
  // directly; before the gate is shown again, `next` hands the gate's report,
  // which says the change (t-gate-shown-again). Here the gate is a per-Unit
  // stage's.
  function guardPolicyOff(proj: string): void {
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8")
      .replace("- **Revision Count**: 0\n", "- **Revision Count**: 0\n- **Guard Policy**: off (set by you)\n"));
  }
  function askedChange(proj: string, stage: string, unit: string): void {
    const doc = join(seededRecordDir(proj), "construction", unit, stage, artifactFilename(REVIEW_ARTIFACTS[stage]));
    appendFileSync(doc, "\nA change the person asked for.\n");
    appendAuditEntry("ARTIFACT_UPDATED", { File: relative(proj, doc).replaceAll("\\", "/"), Stage: stage, Unit: unit }, proj);
  }
  function nextAfterChange(proj: string): Directive {
    const r = runOrchestrateNext(ORCH, proj, [], { env: { ...engineEnv(), AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" } });
    if (r.directive === null) throw new Error(`next did not emit parseable JSON. status=${r.status}\n${r.stdout}\n${r.stderr}`);
    return r.directive as Directive;
  }

  test("12: an asked change at the joint late gate: the gate is shown again as the same one question", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    guardPolicyOff(proj);
    runReport(proj, ["--stage", "functional-design", "--result", "awaiting-approval"]);
    askedChange(proj, "functional-design", "alpha");
    const again = nextAfterChange(proj);
    expect(again).toMatchObject({ kind: "run-stage", stage: "functional-design", gate_only: true });
    expect(again.approve_together?.stages?.map((s) => s.slug)).toEqual(BLOCK);
    expect(again.approve_together?.prompt).toBe(ONE_QUESTION);
  });

  test("12b: an asked change at a lone per-Unit gate: the report comes first, with what the stage produced", () => {
    const proj = seedBuiltProject({
      checkpoints: "disabled",
      current: "code-generation",
      checkboxes: `- [x] functional-design ${SEP} EXECUTE
- [x] nfr-requirements ${SEP} EXECUTE
- [x] nfr-design ${SEP} EXECUTE
- [x] infrastructure-design ${SEP} EXECUTE
- [-] code-generation ${SEP} EXECUTE
- [ ] build-and-test ${SEP} EXECUTE`,
    });
    guardPolicyOff(proj);
    runReport(proj, ["--stage", "code-generation", "--result", "awaiting-approval"]);
    askedChange(proj, "code-generation", "alpha");
    const owed = nextAfterChange(proj);
    expect(owed.kind).toBe("print");
    expect(String(owed.message)).toContain("report --stage code-generation --result awaiting-approval`");
    // A Unit is not reported on its own in a solo walk: the report names none.
    expect(String(owed.message)).not.toContain("--unit");
    expect(String(owed.narration)).toMatch(
      /^Code Generation is ready for your review\. It produced .*, in aidlc\/.*\/construction\/beta\/code-generation\/\.$/,
    );
    const reported = runReport(proj, ["--stage", "code-generation", "--result", "awaiting-approval"]);
    expect(reported.message).toStartWith('Stage "code-generation" is already awaiting approval; gate evidence revalidated.');
    expect(JSON.stringify(reported.change_notices ?? [])).toContain("construction/alpha/code-generation/code-generation-plan.md changed after");
    expect(nextAfterChange(proj)).toMatchObject({ kind: "run-stage", stage: "code-generation", gate_only: true });
  });

  // The re-check report would show the joint gate as its first stage's alone,
  // so a change reported as revised there is sent to the same one question.
  test("12c: a change at the joint late gate reported as revised names the step that shows the same one question", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    guardPolicyOff(proj);
    runReport(proj, ["--stage", "functional-design", "--result", "awaiting-approval"]);
    askedChange(proj, "functional-design", "alpha");
    const revised = runReport(proj, ["--stage", "functional-design", "--result", "revised"]);
    expect(revised.kind).toBe("print");
    expect(String(revised.message)).toContain(" next`");
    expect(String(revised.message)).not.toContain("--result awaiting-approval");
    const again = nextAfterChange(proj);
    expect(again).toMatchObject({ kind: "run-stage", stage: "functional-design", gate_only: true });
    expect(again.approve_together?.stages?.map((s) => s.slug)).toEqual(BLOCK);
    expect(again.approve_together?.prompt).toBe(ONE_QUESTION);
    expect(rows(proj, "GATE_REJECTED")).toHaveLength(0);
  });

  // A review recorded after the one answer, with the given verdict and, when
  // named, one new finding (Major on NOT-READY, Minor on READY, unless `severity` says). `asked` names the
  // person's message that asked for it, so a pass past the stage's budget is theirs.
  function reviewAfter(
    proj: string, stage: string, unit: string, iteration: number, verdict: "READY" | "NOT-READY", finding?: string, prior = "",
    severity: "Minor" | "Major" = verdict === "READY" ? "Minor" : "Major", asked?: string,
  ): void {
    const reviewer = "aidlc-architecture-reviewer-agent";
    const artifact = join(seededRecordDir(proj), "construction", unit, stage, artifactFilename(REVIEW_ARTIFACTS[stage]));
    const args = [LOG, "review", "--stage", stage, "--reviewer", reviewer, "--unit", unit, "--iteration", String(iteration), "--project-dir", proj];
    const opts = { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" as const, env: { ...engineEnv(), AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "1" } };
    const request = spawnSync(BUN, asked === undefined ? args : [...args, "--person-asked", "--message", asked], opts);
    expect(request.status, `${request.stdout}${request.stderr}`).toBe(0);
    const { reviewFile } = JSON.parse(request.stdout.split("\n").find((line) => line.startsWith("{")) ?? "{}") as { reviewFile: string };
    const draft = join(proj, reviewFile);
    mkdirSync(dirname(draft), { recursive: true });
    const row = finding === undefined ? ""
      : `| ${severity} | ${relative(proj, artifact).replaceAll("\\", "/")} > section | ${finding} | Say how |\n`;
    writeFileSync(draft,
      `## Review\n\n**Verdict:** ${verdict}\n**Reviewer:** ${reviewer}\n**Iteration:** ${iteration}\n\n### Findings\n\n` +
        `**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n${prior}\n` +
        `**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n${row}\n### Summary\n\nDone.\n`,
      "utf-8");
    const done = spawnSync(BUN, [...args, "--verdict", verdict], opts);
    expect(done.status, `${done.stdout}${done.stderr}`).toBe(0);
  }
  const approvedStages = (proj: string) => rows(proj, "GATE_APPROVED").map((r) => r.stage);
  const coveredBy = (proj: string, stage: string) =>
    auditBlockField(rows(proj, "GATE_APPROVED").find((r) => r.stage === stage)?.block ?? "", "Approved Together With");
  const openPointNotice = (finding: string, major: boolean) =>
    `The review left one point open: R-01 (${major ? "major: " : ""}${finding}). If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).`;
  // Under strict, at the one late gate, the person asks for a change in NFR Design for beta and to go on; the
  // agent makes it (the review freeze off, or the write past it) and reports their approval; NFR Design stops for
  // its stale review, which the agent then runs.
  function strictChangeAtTheGate(proj: string): void {
    const file = seededStateFile(proj);
    writeFileSync(file, setGuardPolicyLine(readFileSync(file, "utf-8"), "strict (set by you)"));
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Fix the rate limit note in NFR Design for beta, then go on.");
    const asked = auditBlockField(rows(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Message Id") as string;
    Bun.sleepSync(1100);
    const doc = join(seededRecordDir(proj), "construction", "beta", "nfr-design", artifactFilename("security-design"));
    writeFileSync(doc, `${readFileSync(doc, "utf-8")}\n- Rate limit: 100 requests a minute.\n`);
    recordArtifactWriteViaHook(proj, doc, "Edit");
    runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve", "--message", asked]);
    expect(approvedStages(proj)).toEqual(["functional-design", "nfr-requirements"]);
    expect(currentStage(proj)).toBe("nfr-design");
  }
  // The stage's approval with no new reply is refused; next hands its gate as the one question for it and the
  // rest, with the finding named; the person's reply approves them.
  function shownThenApproved(proj: string, finding: string, major = false): void {
    const again = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(approvedStages(proj), JSON.stringify(again)).toEqual(["functional-design", "nfr-requirements"]);
    expect(String(again.message)).toContain("no new human reply has been received for this approval question");
    const gate = runNext(proj);
    expect(gate).toMatchObject({ kind: "run-stage", stage: "nfr-design", gate: true });
    expect(gate.approve_together?.stages?.map((s) => s.slug)).toEqual(["nfr-design", "infrastructure-design", "code-generation"]);
    expect(gate.change_notices as string[]).toContain(openPointNotice(finding, major));
    Bun.sleepSync(1100);
    says(proj, "approve");
    const done = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(coveredBy(proj, "nfr-design")).toBeNull();
    expect(coveredBy(proj, "code-generation")).toBe("nfr-design");
  }
  // The stage's approval with no new reply goes through on the one answer, and so do the rest.
  function coveredByTheAnswer(proj: string): void {
    const done = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(coveredBy(proj, "nfr-design")).toBe("functional-design");
  }
  // A finding they named that no listed stage can take is the agent's to
  // correct: the tool's words and its next step, never an error they read.
  // Report reads the flags before any reply, so the step says no approval.
  const backToTheAgent = (step: Directive, words: string): void => {
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(String(step.message)).toStartWith(words);
    expect(String(step.message)).toEndWith(" Nothing was approved: run this report again with that flag corrected, or without it.");
    expect(String(step.message)).not.toContain("to record their approval");
  };
  // What a stage's approval recorded for each finding, as "<id> <status>".
  const dispositionsOf = (proj: string, stage: string): string[] => {
    const field = auditBlockField(rows(proj, "GATE_APPROVED").find((r) => r.stage === stage)?.block ?? "", "Review Finding Dispositions");
    return field === null
      ? []
      : (JSON.parse(field) as { dispositions: { id: string; status: string }[] }).dispositions.map((d) => `${d.id} ${d.status}`);
  };
  const gateBrief = (proj: string): string => {
    const r = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-review-brief.ts"), "review", "--stage", "functional-design",
      "--why", "first", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: engineEnv(),
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    return r.stdout;
  };
  const RATE_LIMIT_LINE = "The review left one point open: NFR Requirements R-01 (No rate limit is said). " +
    "If you just approve, I'll move on with it still open. Or type your approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't apply (and why).";
  // At the one late question, NFR Requirements for alpha carries a minor point from its own review.
  function laterStagePoint(): string {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-requirements", "alpha"]]);
    logReviewReady(proj, "nfr-requirements", "alpha", "No rate limit is said");
    return proj;
  }

  for (const [verdict, finding] of [
    ["NOT-READY", "The rate limit has no burst rule"],
    ["READY", "The burst rule could name its window"],
  ] as const) {
    test(`13: strict, a change asked at the one late gate and its ${verdict} review with a finding: that stage's gate shows it before its approval`, () => {
      const proj = seedBuiltProject({ checkpoints: "disabled" });
      strictChangeAtTheGate(proj);
      reviewAfter(proj, "nfr-design", "beta", 2, verdict, finding);
      shownThenApproved(proj, finding, verdict === "NOT-READY");
    });
  }

  test("13b: strict, the same with a review that raises nothing: the one answer still covers the stage", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" });
    strictChangeAtTheGate(proj);
    reviewAfter(proj, "nfr-design", "beta", 2, "READY");
    const done = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(coveredBy(proj, "nfr-design")).toBe("functional-design");
  });

  test("13c: strict, a clean review of beta while alpha's earlier finding, shown at the one question, is still open: the one answer covers the stage", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "alpha"]]);
    logReviewReady(proj, "nfr-design", "alpha", "No burst rule is said");
    strictChangeAtTheGate(proj);
    reviewAfter(proj, "nfr-design", "beta", 2, "READY");
    coveredByTheAnswer(proj);
    expect(dispositionsOf(proj, "nfr-design")).toEqual(["R-01 Left open"]);
  });

  // Under which Guard Policy the person meets the one question more: a stage stops for a review it lacks under
  // strict (enterprise's own, and this file's bare state) and under the feature scope's own off alike, so a review
  // done late that raises a finding shows the stage under both; a clean one is covered (case 5).
  for (const policy of ["strict", "off (from scope feature)"] as const) {
    test(`13d: Guard Policy ${policy}: a review done late that raises a finding shows the stage before its approval`, () => {
      const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
      const file = seededStateFile(proj);
      if (policy !== "strict") writeFileSync(file, setGuardPolicyLine(readFileSync(file, "utf-8"), policy));
      expect(resolveGuardPolicy(proj, readFileSync(file, "utf-8")).value).toBe(policy === "strict" ? "strict" : "off");
      openFirstGate(proj);
      Bun.sleepSync(1100);
      says(proj, "approve");
      runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
      expect(approvedStages(proj)).toEqual(["functional-design", "nfr-requirements"]);
      logReviewReady(proj, "nfr-design", "beta", "No burst rule is said");
      shownThenApproved(proj, "No burst rule is said");
    });
  }

  test("13e: a finding in another listed stage's later review does not end this stage's cover", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"], ["infrastructure-design", "beta"]]);
    openFirstGate(proj);
    personReplies(proj);
    runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(currentStage(proj)).toBe("nfr-design");
    logReviewReady(proj, "nfr-design", "beta");
    reviewAfter(proj, "infrastructure-design", "beta", 1, "NOT-READY", "No alarm is said");
    runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(coveredBy(proj, "nfr-design")).toBe("functional-design");
  });

  test("13f: strict, a late review NOT-READY, fixed in the review loop and then clean: the one answer still covers the stage", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "approve");
    runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(approvedStages(proj)).toEqual(["functional-design", "nfr-requirements"]);
    reviewAfter(proj, "nfr-design", "beta", 1, "NOT-READY", "The rate limit has no burst rule");
    const doc = join(seededRecordDir(proj), "construction", "beta", "nfr-design", artifactFilename("security-design"));
    writeFileSync(doc, `${readFileSync(doc, "utf-8")}\n- Bursts: up to 20 at once.\n`);
    recordArtifactWriteViaHook(proj, doc, "Edit");
    reviewAfter(proj, "nfr-design", "beta", 2, "READY", undefined, "| R-01 | Fixed | Major | The burst rule is said |\n");
    const done = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(coveredBy(proj, "nfr-design")).toBe("functional-design");
  });

  test("14: a later listed stage's open finding is in the one question's brief and its line before the answer; a plain answer leaves it open", () => {
    const proj = laterStagePoint();
    const { opened } = openFirstGate(proj);
    expect(opened.change_notices as string[]).toContain(RATE_LIMIT_LINE);
    const shown = gateBrief(proj);
    expect(shown).toContain("**Stages:** Functional Design, NFR Requirements\n");
    expect(shown).toContain("construction/alpha/nfr-requirements/security-requirements.md");
    expect(shown).toContain("No rate limit is said");
    expect(shown).not.toContain("**Decision options:**");
    Bun.sleepSync(1100);
    says(proj, "approve");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(dispositionsOf(proj, "nfr-requirements")).toEqual(["R-01 Left open"]);
  });

  test("14b: a fix asked at the one question for a later listed stage's finding goes with that stage", () => {
    const proj = laterStagePoint();
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Approve, and fix the rate limit point in NFR Requirements.");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "security-requirements.md#R-01"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(dispositionsOf(proj, "nfr-requirements")).toEqual(["R-01 Fix requested"]);
    expect(dispositionsOf(proj, "functional-design")).toEqual([]);
  });

  // "Approve; the rate limit point doesn't apply, the gateway sets it": the one approval takes the rejection to
  // the stage whose point it is, as it takes a fix, and an acceptance the same way.
  test.each([
    { named: ["--reject-finding", "security-requirements.md#R-01=the gateway sets it"], status: "Rejected: the gateway sets it" },
    { named: ["--accept-finding", "security-requirements.md#R-01"], status: "Accepted risk" },
  ])("14b2: $named.0 at the one question for a later listed stage's finding goes with that stage", ({ named, status }) => {
    const proj = laterStagePoint();
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Approve; the rate limit point in NFR Requirements does not apply, the gateway sets it.");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve", ...named]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(dispositionsOf(proj, "nfr-requirements")).toEqual([`R-01 ${status}`]);
    expect(dispositionsOf(proj, "functional-design")).toEqual([]);
  });

  test("14b3: an acceptance at the one question that names no listed finding goes back to the agent before anything is approved", () => {
    const none = laterStagePoint();
    openFirstGate(none);
    Bun.sleepSync(1100);
    says(none, "Approve, and I'm fine with the retry point.");
    const refused = runReport(none, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--accept-finding", "reliability-requirements.md#R-02"]);
    backToTheAgent(
      refused,
      "Cannot accept reliability-requirements.md#R-02: it is not a current review finding for this gate. Current open findings: ",
    );
    expect(approvedStages(none)).toEqual([]);
  });

  test("14b4: a later listed stage's finding named in two flags at the one question goes back to the agent before anything is approved", () => {
    const twice = laterStagePoint();
    openFirstGate(twice);
    Bun.sleepSync(1100);
    says(twice, "Approve; fix the rate limit point, and I'm fine with it too.");
    const refused = runReport(twice, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "security-requirements.md#R-01", "--accept-finding", "security-requirements.md#R-01"]);
    backToTheAgent(refused, "Finding ");
    expect(String(refused.message)).toContain(
      "cannot appear more than once across --fix-finding, --accept-finding, --reject-finding and --reopen-finding. " +
        "Keep only the intended decision.",
    );
    expect(approvedStages(twice)).toEqual([]);
  });

  test("14c: a bare id the first stage carries is its own; a fix that names no listed finding goes back to the agent before anything is approved", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["functional-design", "alpha"], ["nfr-requirements", "alpha"]]);
    logReviewReady(proj, "functional-design", "alpha", "An empty cart is not covered");
    logReviewReady(proj, "nfr-requirements", "alpha", "No rate limit is said");
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Approve, and fix R-01.");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "R-01"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(dispositionsOf(proj, "functional-design")).toEqual(["R-01 Fix requested"]);
    expect(dispositionsOf(proj, "nfr-requirements")).toEqual(["R-01 Left open"]);

    const none = laterStagePoint();
    openFirstGate(none);
    Bun.sleepSync(1100);
    says(none, "Approve, and fix the retry point.");
    const refused = runReport(none, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "reliability-requirements.md#R-02"]);
    backToTheAgent(
      refused,
      "Cannot ask a fix for reliability-requirements.md#R-02: it is not a current review finding for this gate. Current open findings: ",
    );
    expect(String(refused.message)).toContain("construction/alpha/nfr-requirements/security-requirements.md#R-01.");
    expect(approvedStages(none)).toEqual([]);
  });

  test("14d: the run stops before the stage a fix asked at the one question is for; the report after the stop, with the fix, records it there", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"], ["infrastructure-design", "alpha"]]);
    logReviewReady(proj, "infrastructure-design", "alpha", "No alarm is said");
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Approve, and fix the alarm point in Infrastructure Design.");
    const stopped = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "cicd-pipeline.md#R-01"]);
    expect(stopped.kind, JSON.stringify(stopped)).not.toBe("done");
    expect(approvedStages(proj)).toEqual(["functional-design", "nfr-requirements"]);
    expect(currentStage(proj)).toBe("nfr-design");
    logReviewReady(proj, "nfr-design", "beta");
    const done = runReport(proj, ["--stage", "nfr-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "cicd-pipeline.md#R-01"]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(dispositionsOf(proj, "infrastructure-design")).toEqual(["R-01 Fix requested"]);
  });

  test("14e: a fix that names two Units' findings of a later listed stage goes back to the agent before anything is approved; the corrected report records the approval on the same reply", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-requirements", "alpha"], ["nfr-requirements", "beta"]]);
    logReviewReady(proj, "nfr-requirements", "alpha", "No rate limit is said");
    logReviewReady(proj, "nfr-requirements", "beta", "No retry rule is said");
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "Approve, and fix the rate limit point.");
    const stateBefore = readFileSync(seededStateFile(proj), "utf-8");
    const rowsBefore = readAuditShardEvents(proj).length;
    const refused = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "security-requirements.md#R-01"]);
    // Refused before anything is approved: no row, the state as it was.
    expect(readAuditShardEvents(proj).length).toBe(rowsBefore);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(stateBefore);
    backToTheAgent(refused, "Cannot ask a fix for security-requirements.md#R-01: it names 2 current review findings at this gate: ");
    expect(String(refused.message)).toContain("Pass the one that is meant.");
    expect(approvedStages(proj)).toEqual([]);
    const alpha = relative(proj, join(seededRecordDir(proj), "construction", "alpha", "nfr-requirements",
      artifactFilename("security-requirements"))).replaceAll("\\", "/");
    const done = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", `${alpha}#R-01`]);
    expect(done.kind, JSON.stringify(done)).toBe("done");
    expect(approvedStages(proj)).toEqual(BLOCK);
    expect(dispositionsOf(proj, "nfr-requirements").sort()).toEqual(["R-01 Fix requested", "R-01 Left open"]);
  });

  test("14e2: a flag no listed stage can take, reported before the person has replied, goes back to the agent with nothing said of an approval; the report again without it finds the question still open", () => {
    const proj = laterStagePoint();
    openFirstGate(proj);
    const rowsBefore = readAuditShardEvents(proj).length;
    const refused = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve",
      "--fix-finding", "reliability-requirements.md#R-02"]);
    backToTheAgent(
      refused,
      "Cannot ask a fix for reliability-requirements.md#R-02: it is not a current review finding for this gate. Current open findings: ",
    );
    expect(readAuditShardEvents(proj).length).toBe(rowsBefore);
    const again = runReport(proj, ["--stage", "functional-design", "--result", "approved", "--user-input", "Approve"]);
    expect(again.kind, JSON.stringify(again)).toBe("print");
    expect(String(again.message)).toStartWith('The question for "functional-design" is still open.');
    expect(String(again.message)).toContain("no new human reply has been received for this approval question");
    expect(approvedStages(proj)).toEqual([]);
  });

  test("14f: strict, a finding shown at the one question and kept open by the review since: the one answer covers the stage", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    reviewAfter(proj, "nfr-design", "beta", 1, "READY", "No burst rule is said");
    strictChangeAtTheGate(proj);
    reviewAfter(proj, "nfr-design", "beta", 2, "READY", undefined, "| R-01 | Still applies | Minor | Not said yet |\n");
    coveredByTheAnswer(proj);
    expect(dispositionsOf(proj, "nfr-design")).toEqual(["R-01 Left open"]);
  });

  test("14g: strict, that finding raised from Minor to Major by the review since: the stage's gate shows it", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    reviewAfter(proj, "nfr-design", "beta", 1, "READY", "No burst rule is said");
    strictChangeAtTheGate(proj);
    reviewAfter(proj, "nfr-design", "beta", 2, "READY", undefined, "| R-01 | Still applies | Major | Worse than it looked |\n");
    shownThenApproved(proj, "No burst rule is said", true);
  });

  test("14h: strict, a finding shown as Major and kept open as Minor by the review since: the one answer covers the stage", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    reviewAfter(proj, "nfr-design", "beta", 1, "READY", "No burst rule is said", "", "Major");
    strictChangeAtTheGate(proj);
    reviewAfter(proj, "nfr-design", "beta", 2, "READY", undefined, "| R-01 | Still applies | Minor | Smaller than it looked |\n");
    coveredByTheAnswer(proj);
  });

  test("14i: strict, a finding marked fixed before the one question that the review since says applies again: the stage's gate shows it", () => {
    const proj = seedBuiltProject({ checkpoints: "disabled" }, [["nfr-design", "beta"]]);
    reviewAfter(proj, "nfr-design", "beta", 1, "NOT-READY", "No burst rule is said");
    reviewAfter(proj, "nfr-design", "beta", 2, "READY", undefined, "| R-01 | Fixed | Major | The burst rule is said |\n");
    strictChangeAtTheGate(proj);
    const asked = auditBlockField(rows(proj, "HUMAN_TURN").at(-1)?.block ?? "", "Message Id") as string;
    reviewAfter(proj, "nfr-design", "beta", 3, "READY", undefined, "| R-01 | Still applies | Major | The change took it out again |\n",
      "Major", asked);
    shownThenApproved(proj, "No burst rule is said", true);
  });

  test("14j: rejecting a later listed stage's finding on a Request Changes at the one question leaves the question open, the agent told to pass it on the approval", () => {
    const proj = laterStagePoint();
    openFirstGate(proj);
    Bun.sleepSync(1100);
    says(proj, "The rate limit point in NFR Requirements does not apply, the gateway sets it.");
    const reject = (selector: string): Directive => runReport(proj, ["--stage", "functional-design", "--result", "rejected",
      "--user-input", "Request Changes", "--reason", "The rate limit point does not apply", "--reject-finding", `${selector}=the gateway sets it`]);
    const artifact = relative(proj, join(seededRecordDir(proj), "construction", "alpha", "nfr-requirements",
      artifactFilename("security-requirements"))).replaceAll("\\", "/");
    expect(reject("security-requirements.md#R-01")).toMatchObject({
      kind: "print",
      message: 'The question for "functional-design" is still open. Cannot reject security-requirements.md#R-01: it is a ' +
        "finding of NFR Requirements, which this question's one approval decides with the rest. Pass it on the approval " +
        `instead: --reject-finding '${artifact}#R-01=<their reason>' (or --fix-finding or --accept-finding "${artifact}#R-01"). ` +
        "Nothing was recorded. " +
        "Show the question again if it is not on screen, and never answer it for the person.",
    });
    // A selector that names no listed finding keeps the refusal it has everywhere else.
    expect(reject("reliability-requirements.md#R-02").message).toBe(
      'Could not update the approval status for "functional-design": Cannot reject reliability-requirements.md#R-02: ' +
        "it is not a current review finding for this gate. This gate has no current review findings.",
    );
    expect(rows(proj, "GATE_REJECTED")).toEqual([]);
    expect(approvedStages(proj)).toEqual([]);
  });

  test("14k: rejecting an id that names two of the first stage's own findings keeps its refusal, a later stage's same id beside them", () => {
    const twice = seedBuiltProject({ checkpoints: "disabled" },
      [["functional-design", "alpha"], ["functional-design", "beta"], ["nfr-requirements", "alpha"]]);
    logReviewReady(twice, "functional-design", "alpha", "An empty cart is not covered");
    logReviewReady(twice, "functional-design", "beta", "A refund has no limit");
    logReviewReady(twice, "nfr-requirements", "alpha", "No rate limit is said");
    openFirstGate(twice);
    Bun.sleepSync(1100);
    says(twice, "R-01 does not apply.");
    const named = runReport(twice, ["--stage", "functional-design", "--result", "rejected", "--user-input", "Request Changes",
      "--reason", "R-01 does not apply", "--reject-finding", "R-01=it does not apply"]);
    expect(String(named.message)).toContain("Cannot reject R-01: it names 2 current review findings at this gate: ");
    expect(String(named.message)).toContain("Pass the one that is meant.");
  });

  test("7: no shipped prose still describes the late per-stage cascade", () => {
    const files = spawnSync("git", ["ls-files", "core", "harness", "docs", "README.md"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
    }).stdout.split("\n").filter((f) => f.endsWith(".md") || f.endsWith(".ts"));
    const stale = /late (human )?per-stage (gate )?cascade|late stage-gate cascade|gates are UNCHANGED in count/;
    const hits = files.filter((f) => stale.test(readFileSync(join(REPO_ROOT, f), "utf-8")));
    expect(hits).toEqual([]);
  });
});
