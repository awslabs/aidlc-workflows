// covers: function:routeCodeGenerationPlanApproval, function:publishPlanApprovalAsk,
// function:notePlanApprovalAskReply, function:recordPlanApprovalAnswer, function:requestPlanApprovalReviewNow,
// function:codeGenerationPlanReadiness, function:planSummaryLines, function:PLAN_APPROVAL_ASK_TYPE,
// function:planApprovalRuntimeFile, function:readPlanApprovalRuntimeRecord, function:writePlanApprovalRuntimeRecord,
// function:removePlanApprovalRuntimeRecord, function:releaseTakenGuardRecoveryReply, function:runStateContent,
// function:keepPlanApprovalAskOverStateWrite, function:planNote, function:parkedWhereItStands,
// function:openPlanApprovalQuestion
//
// The engine asks for Plan Approval itself. These cases drive the real `next`,
// the real human-turn hook, and the real plan-approval guard over one poc
// workflow at Code Generation, and check what the person sees and what is
// recorded:
//
//   - a ready plan is asked for by the engine (summary, plan path, three
//     choices), and nothing the agent writes can answer it;
//   - the hook keeps the person's reply, from any chat on this work; the agent
//     reads it and records their choice (an exact pick like "1" the hook records
//     itself, and the agent cannot overrule it);
//   - an approval with an instruction edits the plan, which is then shown and
//     asked about once; a question records nothing;
//   - Request Changes carries the person's words to the revision;
//   - edit mode: after "done" the agent records the files as the person left
//     them, or what they wrote in the questions file, and a Testing Contract the
//     edit broke is written back by the engine and then asked about once;
//   - after approval the build runs; code that moved elsewhere gives one line
//     and no new question, even under strict; an edited plan asks again under
//     strict; "review the plan" asks again on request;
//   - a rejected gate sends the plan back with the person's words first, so
//     the question shows the revised plan;
//   - when the stage rules are too big for one message and arrive in parts,
//     one approval still starts the build, and editing, changes, and review
//     (even said while the parts arrive) still ask again; nothing is built or
//     handed to a worker until the build step itself has arrived;
//   - when the chat compacts, a guard-recovery question comes up, the work is
//     paused, or the person asks to build the Units one at a time after the
//     approval, the approved plan is built and not asked
//     about again, and editing, changes, review, a rejected gate, a new
//     attempt, and another Unit still ask; "review the plan first" said then
//     asks again; an answer typed after the chat compacts still counts;
//   - an isolated Code Generation run with the workflow at another stage: its
//     plan step, plan question and revision name that run's own `next`, which
//     brings back that run's step; the workflow's own steps keep the bare `next`.
//   - an isolated Code Generation run in a project with no work: its plan
//     question is asked and answered as inside work, PLAN_APPROVAL_RECORDED
//     lands beside the run's start, and Approve Plan builds and the run
//     finishes; Request Changes, editing the files and "review the plan" go as
//     inside work; the build's developer is pointed at its plan as it starts,
//     as the step's note tells the conductor.
//
// These cases and those in t-plan-approval-ask-surroundings.test.ts share their helpers
// (tests/harness/plan-approval-ask.ts); they are two files so that each runs well
// within CI's per-file time limit.
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  REPO_ROOT,
  cleanupWorktreeFixture,
  createOrchestrationTestProject,
  DEFAULT_RECORD_DIR,
  intentsDirOf,
  removeWorkspaceRecord,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  codeGenerationRecordDir,
  evaluateCodeGenerationApproval,
  renderTestingContract,
  resolveTestingPosture,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  planApprovalReviewRequested,
  publishPlanApprovalAsk,
  routeCodeGenerationPlanApproval,
} from "../../dist/claude/.claude/tools/aidlc-plan-approval-ask.ts";
import {
  activeDirectiveStorageDir,
  mintProtectedQuestion,
  planApprovalRuntimeFile,
  auditBlockField,
  readAuditShardEvents,
  readProtectedResponse,
  stateDigest,
  workspaceSourceListing,
  writeActiveDirectiveMarker,
  personsWordsText,
  writeBaselineSourceSnapshot,
  writeSessionPidEntry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { listMessages, saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { FILE_TOOLS_RULE } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  BUN,
  DISPATCHER,
  STATE,
  SESSION,
  OTHER_SESSION,
  type Emitted,
  created,
  worktreeFixtures,
  project,
  stageDir,
  writePlan,
  next,
  reply,
  turnId,
  answer,
  replyAndRecord,
  lower,
  guardWrite,
  guardBash,
  runInstalled,
  auditText,
  questions,
  askFor,
  withRulesInParts,
  unitProject,
  engineCall,
  nextThroughParts,
  posture,
  guardDispatch,
  generationStarted,
  INTERRUPTIONS,
  interrupt,
  GROUP,
  swarmFixture,
  groupedProject,
  swarmState,
} from "../harness/plan-approval-ask.ts";
import { cleanupTeamBuild } from "../harness/team-build.ts";

setDefaultTimeout(120_000);
afterEach(cleanupTeamBuild);

afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  while (worktreeFixtures.length > 0) cleanupWorktreeFixture(worktreeFixtures.pop()!);
});

describe("the engine asks for Plan Approval", () => {
  // From the person's own terminal no reply can be kept. The refusal names the
  // switch that builds the plan there, except where the team's strict Guard
  // Policy would refuse that switch: then it names that line, and a chat.
  test("at their own terminal the plan question names a step that works, and the team's strict line where it holds", () => {
    const terminal = (proj: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" };
      for (const key of Object.keys(env)) {
        if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) delete env[key];
      }
      env.AIDLC_TEST_CONFIG_TTY = "1";
      env.TERM_PROGRAM = "";
      const result = spawnSync(BUN, [
        join(AIDLC_SRC, "tools", "aidlc-log.ts"), "answer", "--stage", "code-generation", "--checkpoint", "plan-approval",
        "--details", "Approve Plan", "--project-dir", proj,
      ], { cwd: proj, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
      return `${result.stdout ?? ""}${result.stderr ?? ""}`;
    };
    const open = project();
    askFor(open);
    const switchStep = terminal(open);
    expect(switchStep).toContain("AI-DLC cannot see a chat in this terminal");
    expect(switchStep).toContain("config set guard.plan-approval off");

    const locked = project();
    const memory = join(locked, "aidlc", "spaces", "default", "memory", "project.md");
    const content = readFileSync(memory, "utf-8");
    writeFileSync(memory, content.includes("## Guard Policy\n")
      ? content.replace("## Guard Policy\n", "## Guard Policy\n\nMode: strict\n")
      : `${content.trimEnd()}\n\n## Guard Policy\n\nMode: strict\n`);
    askFor(locked);
    const lockStep = terminal(locked);
    expect(lockStep).toContain("AI-DLC cannot see a chat in this terminal");
    expect(lockStep).toContain("Your team set Guard Policy to strict in");
    expect(lockStep).toContain("open this folder in your AI tool and reply to it there");
    expect(lockStep).not.toContain("guard.plan-approval off");
  });

  // The question says what already changed in the workspace since Code
  // Generation started (an agent that ran ahead of the plan, or the person's
  // own edits), so they approve with that in front of them. No refusal, no
  // new question: one line under the summary, in the chat and in the record.
  test("the plan question names source that already changed before approval", () => {
    const proj = project();
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    // Writing the plan changes no source: the summary is the plan's alone.
    const asked = askFor(proj);
    expect(asked.plan_approval.targets?.[0].summary).toEqual([
      "Builds: slugify for titles", "Touches: src/slugify.ts", "Tests: 3 unit tests",
    ]);
    expect(questions(proj)).not.toContain("Already changed before you approved");
    writeFileSync(join(proj, "src", "extra.ts"), "export const extra = 1;\n", "utf-8");
    const one = next(proj);
    expect(one.kind, JSON.stringify(one)).toBe("ask");
    expect(one.plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: src/extra.ts.");
    expect(questions(proj)).toContain("- Already changed before you approved: src/extra.ts.");
    writeFileSync(join(proj, "src", "more.ts"), "export const more = 1;\n", "utf-8");
    expect(next(proj).plan_approval.targets?.[0].summary.at(-1))
      .toBe("Already changed before you approved (2 files): src/extra.ts, src/more.ts.");
  });

  // An AI-DLC update while the plan waits rewrites AI-DLC's own files (Codex's
  // skill under .agents/skills/): nothing ran ahead of the plan, so the
  // question names only the person's source.
  test("the plan question never names AI-DLC's own files an update changed", () => {
    const proj = project();
    const skill = join(proj, ".agents", "skills", "aidlc", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "AI-DLC 1\n", "utf-8");
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    askFor(proj);
    writeFileSync(skill, "AI-DLC 2\n", "utf-8");
    const updated = next(proj);
    expect(updated.kind, JSON.stringify(updated)).toBe("ask");
    expect((updated.plan_approval.targets ?? [])[0].summary.some((line) => line.startsWith("Already changed"))).toBe(false);
    writeFileSync(join(proj, "src", "extra.ts"), "export const extra = 1;\n", "utf-8");
    expect(next(proj).plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: src/extra.ts.");
  });

  // The line measures from the stage's start or from the previous plan approval,
  // whichever is later, and leaves out what the plans approved since then name:
  // an earlier Unit's approved build is not something that ran ahead.
  test("a later Unit's question names nothing from an earlier Unit's approved build, and still names a stray file", () => {
    const proj = unitProject("unit-b", "unit-a");
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, proj);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    writePlan(proj, "", "unit-b");
    writePlan(proj, "", "unit-a");
    const first = next(proj);
    expect(first.kind, JSON.stringify(first)).toBe("ask");
    expect((first.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["unit-b"]);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).kind).toBe("run-stage");
    // unit-b's approved build writes the file its plan names (Touches: src/slugify.ts).
    writeFileSync(join(proj, "src", "slugify.ts"), "export const slugify = (s: string) => s;\n", "utf-8");
    const route = () => routeCodeGenerationPlanApproval(proj, {
      kind: "run-stage", stage: "code-generation", unit: "unit-a",
    } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;
    const quiet = route();
    expect(quiet.kind, JSON.stringify(quiet)).toBe("ask");
    expect((quiet.plan_approval.targets ?? [])[0].summary.some((line) => line.startsWith("Already changed"))).toBe(false);
    writeFileSync(join(proj, "src", "stray.ts"), "export const stray = 1;\n", "utf-8");
    expect(route().plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: src/stray.ts.");
  });

  test("in a unit-major run the first question does not name what changed in earlier stages", () => {
    const proj = unitProject("unit-a");
    const statePath = seededStateFile(proj);
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace("- **Guard Policy**: relaxed (set by you)", "- **Guard Policy**: relaxed (set by you)\n- **Construction Iteration**: unit-major"), "utf-8");
    const atWorkflowStart = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": atWorkflowStart }, proj);
    // A change made during Inception, before Code Generation started.
    writeFileSync(join(proj, "src", "inception.ts"), "export const fromInception = 1;\n", "utf-8");
    const atStageStart = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": atStageStart }, proj);
    writePlan(proj, "", "unit-a");
    const ask = next(proj);
    expect(ask.kind, JSON.stringify(ask)).toBe("ask");
    expect((ask.plan_approval.targets ?? [])[0].summary.some((line) => line.startsWith("Already changed"))).toBe(false);
    writeFileSync(join(proj, "src", "stray.ts"), "export const stray = 1;\n", "utf-8");
    expect(next(proj).plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: src/stray.ts.");
  });

  // A repo that joins the work after Code Generation started (intent add-repo,
  // a clone of a repo repos.json lists) holds the files it was cloned with:
  // they are not something that ran ahead of the plan. A change made in it
  // after it joined still is.
  function seedRepo(dir: string, files: Record<string, string>): void {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body, "utf-8");
    }
    for (const args of [["init", "-q"], ["config", "user.email", "t@test"], ["config", "user.name", "t"], ["add", "-A"], ["commit", "-qm", "seed"]]) {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    }
  }

  // The work's one repo (app-a), and a second one repos.json lists that is not cloned yet.
  function workWithRepos(proj: string): void {
    seedRepo(join(proj, "app-a"), { "app.ts": "export const a = 1;\n" });
    const source = mkdtempSync(join(tmpdir(), "plan-gate-payments-"));
    created.push(source);
    seedRepo(source, { "src/api.ts": "export const api = 1;\n", "README.md": "# payments\n" });
    const bare = `${source}.git`;
    created.push(bare);
    const cloned = spawnSync("git", ["clone", "-q", "--bare", source, bare], { encoding: "utf-8" });
    expect(cloned.status, cloned.stderr).toBe(0);
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({
      org: "acme", repos: [{ name: "app-a" }, { name: "payments", url: bare }],
    }, null, 2)}\n`, "utf-8");
    const registry = join(intentsDirOf(proj), "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["app-a"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`, "utf-8");
  }

  function addRepo(proj: string, name: string): void {
    const r = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "intent", "add-repo", name, "--project-dir", proj], {
      cwd: proj, encoding: "utf-8", env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(existsSync(join(proj, name, "src", "api.ts"))).toBe(true);
  }

  test("a repo cloned for the work before the plan question is not named as already changed", () => {
    const proj = project();
    workWithRepos(proj);
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    addRepo(proj, "payments");
    const asked = askFor(proj);
    expect(asked.plan_approval.targets?.[0].summary).toEqual([
      "Builds: slugify for titles", "Touches: src/slugify.ts", "Tests: 3 unit tests",
    ]);
    expect(questions(proj)).not.toContain("Already changed before you approved");
  });

  test("a file changed in a repo after it joined the work is still named as already changed", () => {
    const proj = project();
    workWithRepos(proj);
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    addRepo(proj, "payments");
    writeFileSync(join(proj, "payments", "src", "api.ts"), "export const api = 2;\n", "utf-8");
    const asked = askFor(proj);
    expect(asked.plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: payments/src/api.ts.");
  });

  test("a folder of a repo that joined the work, left out since, is not named, and a file changed beside it is", () => {
    const proj = project();
    workWithRepos(proj);
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    addRepo(proj, "payments");
    writeFileSync(join(proj, "payments", ".aidlc-source-paths.json"), '{ "version": 1, "exclude": ["src"] }\n', "utf-8");
    askFor(proj);
    expect(questions(proj)).not.toContain("Already changed before you approved");
    writeFileSync(join(proj, "payments", "README.md"), "# changed\n", "utf-8");
    expect(next(proj).plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: payments/README.md.");
  });

  test("a repo cloned between two Units' questions is not named on the later one", () => {
    const proj = unitProject("unit-b", "unit-a");
    workWithRepos(proj);
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, proj);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    writePlan(proj, "", "unit-b");
    writePlan(proj, "", "unit-a");
    const first = next(proj);
    expect(first.kind, JSON.stringify(first)).toBe("ask");
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).kind).toBe("run-stage");
    addRepo(proj, "payments");
    const route = () => routeCodeGenerationPlanApproval(proj, {
      kind: "run-stage", stage: "code-generation", unit: "unit-a",
    } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;
    const quiet = route();
    expect(quiet.kind, JSON.stringify(quiet)).toBe("ask");
    expect((quiet.plan_approval.targets ?? [])[0].summary.filter((line) => line.startsWith("Already changed"))).toEqual([]);
    writeFileSync(join(proj, "payments", "src", "stray.ts"), "export const stray = 1;\n", "utf-8");
    expect(route().plan_approval.targets?.[0].summary.at(-1)).toBe("Already changed before you approved: payments/src/stray.ts.");
  });

  // The source kept at the approval, with the repo cloned since as the clone
  // wrote it (its files and the three workspace files the clone's install writes).
  test("a repo cloned for the work after the plan was approved starts the build with no line", () => {
    const proj = project();
    workWithRepos(proj);
    const baseline = writeBaselineSourceSnapshot(proj, "code-generation", workspaceSourceListing(proj)!);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", "Source Baseline": baseline }, proj);
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).kind).toBe("run-stage");
    addRepo(proj, "payments");
    const begun = posture(proj, "begin", null);
    expect(begun.status, begun.stderr).toBe(0);
    expect(begun.stdout).not.toContain("changed since this plan was approved");
    expect(readAuditShardEvents(proj).filter((row) =>
      row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "plan-approval")).toEqual([]);
  });

  // The status line switch is a display setting (#1407): typed while the plan
  // question is open, the chat route names the config command and ends the
  // turn, the guard lets that command through, and the plan question is still
  // the one waiting afterwards.
  test("/aidlc --statusline off while the plan waits ends the turn, passes the guard, and leaves the plan question open", () => {
    const proj = project();
    // The project's own installed tools, as the copy channel has them.
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    askFor(proj);
    const switched = next(proj, ["--statusline", "off"]);
    expect(switched.kind, JSON.stringify(switched)).toBe("print");
    const command = /^Run `([^`]+)`, print its output verbatim, then stop\./.exec(switched.message ?? "")?.[1];
    expect(command, switched.message).toBe(withCopyLaunchOptions("bun .claude/tools/aidlc.ts config --statusline off --harness claude"));
    expect(switched.message).toContain("do NOT run `next`");
    const guarded = guardBash(proj, command as string);
    expect(guarded.code, guarded.stderr).toBe(0);
    expect(runInstalled(proj, command as string)).toContain("--statusline on brings");
    const still = next(proj);
    expect(still.kind, JSON.stringify(still)).toBe("ask");
    expect(still.ask_type).toBe("plan-approval");
  });

  // `/aidlc --config models` typed while the plan question is open: the chat
  // route ends the turn, the guard lets its read and the change the person
  // picked through, both run, and the plan question is still the one waiting.
  test("/aidlc --config models while the plan waits reads and lands the change, and leaves the plan question open", () => {
    const proj = project();
    // The project's own installed tools, as the copy channel has them.
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    askFor(proj);
    const configure = next(proj, ["--config", "models"]);
    expect(configure.kind, JSON.stringify(configure)).toBe("print");
    expect(configure.message).toContain("do NOT run `next`");
    const show = /Read current state first with `([^`]+)`/.exec(configure.message ?? "")?.[1];
    expect(show, configure.message).toBe(withCopyLaunchOptions("bun .claude/tools/aidlc.ts config models --show --json"));
    const land = withCopyLaunchOptions("bun .claude/tools/aidlc.ts config models --preset thorough --local --yes");
    for (const command of [show as string, land]) {
      const guarded = guardBash(proj, command);
      expect(guarded.code, `${command}\n${guarded.stderr}`).toBe(0);
      runInstalled(proj, command);
    }
    expect(readFileSync(join(proj, "aidlc.settings.local.json"), "utf-8")).toContain('"thorough"');
    const still = next(proj);
    expect(still.kind, JSON.stringify(still)).toBe("ask");
    expect(still.ask_type).toBe("plan-approval");
  });

  test("--status while the code plan question is open says it waits for the person's approval, naming the Unit", () => {
    const statusLine = (proj: string): string => {
      const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "status", "--project-dir", proj], {
        encoding: "utf-8",
        env: { ...process.env, AIDLC_UNATTENDED: "0" },
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      return /^Status:\s+(.*)$/m.exec(result.stdout ?? "")?.[1] ?? "";
    };
    const proj = project();
    next(proj);
    askFor(proj);
    expect(statusLine(proj)).toBe("Awaiting your approval on the code plan");
    // They chose to edit the files themselves: the work waits on their edit.
    replyAndRecord(proj, "/aidlc 3", "I'll edit the files");
    expect(next(proj).plan_approval?.editing).toBe(true);
    expect(statusLine(proj)).toBe("Waiting for you to finish editing the code plan");
    const units = unitProject("unit-b", "unit-a");
    writePlan(units, "", "unit-b");
    writePlan(units, "", "unit-a");
    expect(next(units).ask_type).toBe("plan-approval");
    expect(statusLine(units)).toBe("Awaiting your approval on the code plan for unit-b");
  });

  test("--status for a named piece of work reads that work's code plan question", () => {
    const statusLine = (proj: string, target: string[]): string => {
      const result = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-utility.ts"), "status", ...target, "--project-dir", proj], {
        encoding: "utf-8",
        env: { ...process.env, AIDLC_UNATTENDED: "0" },
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      return /^Status:\s+(.*)$/m.exec(result.stdout ?? "")?.[1] ?? "";
    };
    const proj = project();
    next(proj);
    askFor(proj);
    // Other work here, not selected and with no plan question of its own.
    const other = "fixture-other-0000000000000002";
    const intents = intentsDirOf(proj);
    mkdirSync(join(intents, other), { recursive: true });
    writeFileSync(join(intents, other, "aidlc-state.md"), readFileSync(seededStateFile(proj), "utf-8")
      .replace(/^- \*\*Current Stage\*\*:.*$/m, "- **Current Stage**: requirements-analysis"), "utf-8");
    const registry = JSON.parse(readFileSync(join(intents, "intents.json"), "utf-8"));
    registry.push({ uuid: "00000000-0000-7000-8000-000000000002", slug: "fixture-other", dirName: other, status: "in-flight" });
    writeFileSync(join(intents, "intents.json"), `${JSON.stringify(registry, null, 2)}\n`, "utf-8");
    expect(statusLine(proj, ["--intent", DEFAULT_RECORD_DIR])).toBe("Awaiting your approval on the code plan");
    expect(statusLine(proj, ["--space", "default"])).toBe("Awaiting your approval on the code plan");
    expect(statusLine(proj, ["--intent", other])).not.toContain("code plan");
    replyAndRecord(proj, "/aidlc 3", "I'll edit the files");
    expect(next(proj).plan_approval?.editing).toBe(true);
    expect(statusLine(proj, ["--intent", DEFAULT_RECORD_DIR])).toBe("Waiting for you to finish editing the code plan");
    expect(statusLine(proj, ["--intent", other])).not.toContain("code plan");
  });

  test("a stage without a plan is planned first; a ready plan is asked for with its summary", () => {
    const proj = project();
    const planning = next(proj);
    expect(planning.kind).toBe("run-stage");
    expect(planning.stage).toBe("code-generation");
    expect(planning.plan_approval).toEqual({ status: "plan" });
    // The conductor writes the plan itself: the step says so (a Kiro run read the
    // stage's dispatched mode and handed the plan to the developer, which the
    // guard refused), and the person hears who does what.
    expect(planning.mode).toBe("inline");
    // The record's cursor is past User Stories to Infrastructure Design, never
    // started, so the count leaves them out, as a plan switch's line does.
    expect(planning.narration).toBe("Writing the code plan for Code Generation (stage 11 of 20) first; the developer builds from it.");

    const ask = askFor(proj);
    expect(ask.question).toBe("Approve the code plan?");
    expect(ask.response_route).toBe("next");
    expect(ask.plan_approval.choices).toEqual(["Approve Plan", "Request Changes", "I'll edit the files"]);
    expect(ask.plan_approval.editing).toBe(false);
    const [target] = ask.plan_approval.targets ?? [];
    expect(target.unit).toBeNull();
    expect(target.plan_path).toEndWith("construction/code-generation/code-generation-plan.md");
    expect(target.summary).toEqual(["Builds: slugify for titles", "Touches: src/slugify.ts", "Tests: 3 unit tests"]);
    expect(questions(proj)).toContain("## Plan Approval");
    expect(questions(proj)).toMatch(/^\[Approval Fingerprint\]: sha256:v3:[0-9a-f]{64}$/m);
    expect(questions(proj)).toMatch(/^\[Answer\]:$/m);
    // While the question is open, nothing is built. The plan file is AI-DLC's
    // record: a write to it passes, and a plan changed under the question is
    // asked about again by `next`. The code the plan names waits.
    expect(guardWrite(proj, join(stageDir(proj), "code-generation-plan.md")).code).toBe(0);
    const blocked = guardWrite(proj, join(proj, "src", "slugify.ts"));
    expect(blocked.code).toBe(2);
    // Only the person's sentence: some hosts show a hook's refusal as written.
    // The agent's steps for it live in the skill's refusal clause.
    expect(blocked.stderr.trim()).toBe("Nothing is built or changed while the plan waits for your approval.");
    // A person's answer text for `log answer --details-file` is written in the
    // record's own answer-text folder, so no shell reads it; that alone passes.
    const answerText = join(seededRecordDir(proj), ".aidlc-engine", "answer-text");
    expect(guardWrite(proj, join(answerText, "answer.txt")).code).toBe(0);
    expect(guardWrite(proj, join(seededRecordDir(proj), ".aidlc-engine", "answer.txt")).code).toBe(2);
    // So are a stage's learnings picks for `learnings persist` (#1592): the
    // ritual runs while Code Generation is the current stage, so its file
    // must be writable while the plan waits.
    const learnings = join(seededRecordDir(proj), ".aidlc-engine", "learnings");
    expect(guardWrite(proj, join(learnings, "code-generation-selections.json")).code).toBe(0);
    // A traversal out of it lands on the plan file: AI-DLC's record, which
    // passes on its own (a plan changed under the question is asked about again).
    expect(guardWrite(proj, join(answerText, "..", "..", "construction", "code-generation", "code-generation-plan.md")).code)
      .toBe(0);
    // So does a person's request for `next --request-file`, directly inside the
    // project's request-text folder, the only place the engine reads it.
    const requestText = join(proj, "aidlc", ".aidlc-engine", "request-text");
    expect(guardWrite(proj, join(requestText, "request.txt")).code).toBe(0);
    expect(guardWrite(proj, join(requestText, "nested", "request.txt")).code).toBe(2);
    expect(guardWrite(proj, join(requestText, "..", "aidlc-state.md")).code).toBe(2);
  });

  // Only the build waits for the plan (K6c): a write to a file the waiting plan
  // does not name goes through, whatever its type, under every Guard Policy;
  // the files it names (its summary and its test command) wait. Once the
  // person's approval is on record, a side write made with `next` goes through.
  for (const policy of ["strict", "off"] as const) {
    test(`while the plan waits, a file it does not name can be written and its own files wait (${policy})`, () => {
      const proj = project(policy);
      askFor(proj);
      for (const path of [join(proj, "scratch", "notify.txt"), join(proj, "src", "base.ts"), join(proj, "README.md")]) {
        const result = guardWrite(proj, path);
        expect(result.code, `${path}\n${result.stderr}`).toBe(0);
      }
      expect(guardBash(proj, "echo 'approval needed' >> scratch/notify.txt").code).toBe(0);
      for (const path of [join(proj, "src", "slugify.ts"), join(proj, "src", "slugify.test.ts")]) {
        const blocked = guardWrite(proj, path);
        expect(blocked.code, path).toBe(2);
        expect(blocked.stderr.trim()).toBe("Nothing is built or changed while the plan waits for your approval.");
      }
      // The questions file is AI-DLC's record: an answer written there has no
      // receipt, so the write passes and approves nothing.
      expect(guardWrite(proj, join(stageDir(proj), "code-generation-questions.md")).code).toBe(0);
      expect(guardBash(proj, "echo 'export const s = 1;' > src/slugify.ts").code).toBe(2);
      reply(proj, "approve the plan, and write approval needed to scratch/notify.txt next time");
      expect(answer(proj, "Approve Plan").code).toBe(0);
      const side = guardWrite(proj, join(proj, "scratch", "notify.txt"));
      expect(side.code, side.stderr).toBe(0);
    });
  }

  // In a workspace whose repo folder has a space, the plan's files in that repo
  // are its build as they are in any other repo: they wait, and a file the
  // plan does not name goes through.
  test("while the plan waits, its files in a repo named with a space wait, as in any repo", () => {
    const proj = project("strict");
    const registry = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["api", "my lib"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    for (const repo of ["api", "my lib"]) {
      mkdirSync(join(proj, repo, "src"), { recursive: true });
      writeFileSync(join(proj, repo, "src", "greet.py"), "def greet(name):\n    return name\n");
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]]) {
        expect(spawnSync("git", args, { cwd: join(proj, repo), encoding: "utf-8" }).status).toBe(0);
      }
    }
    writePlan(proj, "- [ ] Step 2: change `my lib/src/greet.py` and api/src/greet.py\n");
    const directive = next(proj);
    expect(directive.ask_type, JSON.stringify(directive)).toBe("plan-approval");
    for (const path of [join(proj, "my lib", "src", "greet.py"), join(proj, "api", "src", "greet.py")]) {
      expect(guardWrite(proj, path).code, path).toBe(2);
    }
    for (const path of [join(proj, "my lib", "notes.md"), join(proj, "api", "notes.md")]) {
      const result = guardWrite(proj, path);
      expect(result.code, `${path}\n${result.stderr}`).toBe(0);
    }
  });

  // A repo whose name ends another's after a space ("lib" beside "my lib") is
  // its own: the plan's "my lib/src/greet.py" names nothing in "lib", so a file
  // there the person asks to change goes through while the plan waits.
  test("while the plan waits, a file in \"lib\" beside \"my lib\" is not the plan's own", () => {
    const proj = project("strict");
    const registry = join(proj, "aidlc", "spaces", "default", "intents", "intents.json");
    const rows = JSON.parse(readFileSync(registry, "utf-8"));
    rows[0].repos = ["lib", "my lib"];
    writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
    for (const repo of ["lib", "my lib"]) {
      mkdirSync(join(proj, repo, "src"), { recursive: true });
      writeFileSync(join(proj, repo, "src", "greet.py"), "def greet(name):\n    return name\n");
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]]) {
        expect(spawnSync("git", args, { cwd: join(proj, repo), encoding: "utf-8" }).status).toBe(0);
      }
    }
    writePlan(proj, "- [ ] Step 2: change `my lib/src/greet.py`\n");
    const directive = next(proj);
    expect(directive.ask_type, JSON.stringify(directive)).toBe("plan-approval");
    expect(guardWrite(proj, join(proj, "my lib", "src", "greet.py")).code).toBe(2);
    const other = guardWrite(proj, join(proj, "lib", "src", "greet.py"));
    expect(other.code, other.stderr).toBe(0);
  });

  // K6c on Kiro IDE: the plan is written and the agent writes the person's
  // standing notify line in the same batch as the `next` that asks the plan
  // question, so the write is judged while the plan step is still current.
  // That window holds only the build too: a file the plan on disk does not
  // name goes through; before any plan is written, only a document does.
  for (const policy of ["strict", "off"] as const) {
    test(`before the plan question is asked, a file the plan does not name can be written (${policy})`, () => {
      const proj = project(policy);
      expect(next(proj).plan_approval.status).toBe("plan");
      expect(guardWrite(proj, join(proj, "scratch", "notify.txt")).code).toBe(0);
      expect(guardWrite(proj, join(proj, "src", "other.ts")).code).toBe(2);
      writePlan(proj);
      for (const path of [join(proj, "scratch", "notify.txt"), join(proj, "src", "base.ts")]) {
        const result = guardWrite(proj, path);
        expect(result.code, `${path}\n${result.stderr}`).toBe(0);
      }
      expect(guardBash(proj, "echo 'approval needed' >> scratch/notify.txt").code).toBe(0);
      for (const path of [join(proj, "src", "slugify.ts"), join(proj, "src", "slugify.test.ts")]) {
        expect(guardWrite(proj, path).code, path).toBe(2);
      }
      expect(guardBash(proj, "echo 'export const s = 1;' > src/slugify.ts").code).toBe(2);
    });
  }

  test("while the question is open, the old conductor commands point back to next, and a record needs their reply", () => {
    const proj = project();
    askFor(proj);
    const run = (tool: string, args: string[]) => spawnSync(BUN, [join(AIDLC_SRC, "tools", tool), ...args, "--project-dir", proj], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const redirect = "Plan Approval is asked by the engine now. Run next";
    const questionsFile = join(stageDir(proj), "code-generation-questions.md");
    const checkpoint = ["--stage", "code-generation", "--checkpoint", "plan-approval", "--stage-level",
      "--session", SESSION, "--questions-file", questionsFile];
    for (const [tool, args] of [
      ["aidlc-testing-posture.ts", ["fingerprint", "--stage-level"]],
      ["aidlc-log.ts", ["decision", ...checkpoint, "--decision", "Approve this plan?", "--options", "Approve Plan,Request Changes"]],
    ] as const) {
      const refused = run(tool, [...args]);
      expect(refused.status, `${tool} ${args[0]}`).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain(redirect);
    }
    // The agent records the person's choice, but only after they replied.
    const early = run("aidlc-log.ts", ["answer", ...checkpoint, "--details", "Approve Plan"]);
    expect(early.status).not.toBe(0);
    expect(early.stdout + early.stderr).toContain("has not replied to the plan question");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    // A break-glass override is the person's own last resort and is not redirected.
    const override = run("aidlc-log.ts", ["answer", ...checkpoint, "--details", "Approve Plan", "--override", "source is unreadable"]);
    expect(override.stdout + override.stderr).not.toContain(redirect);
    const reasonFile = join(stageDir(proj), "override-reason.txt");
    writeFileSync(reasonFile, "source is unreadable\n", "utf-8");
    const overrideFile = run("aidlc-log.ts", ["answer", ...checkpoint, "--details", "Approve Plan", "--override-file", reasonFile]);
    expect(overrideFile.stdout + overrideFile.stderr).not.toContain(redirect);
    expect(next(proj).ask_type).toBe("plan-approval");
  });

  test("the agent records the approval it read from their words, and the next `next` builds", () => {
    const proj = project();
    askFor(proj);
    // The hook names the kept message for the agent and reads nothing into it.
    const said = reply(proj, "yes");
    expect(said).toContain("--message");
    expect(said).not.toMatch(/Approve|yes/);
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(questions(proj)).toMatch(/^\[Answer\]: A\. Approve Plan$/m);
    expect(auditText(proj)).toContain("**Person Reply**: yes");
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const build = next(proj);
    expect(build.kind).toBe("run-stage");
    expect(build.plan_approval).toEqual({ status: "approved" });
    expect(build.mode).toBe("subagent");
    expect(build.narration).toMatch(/^Generating code for \d+ plan steps?\b/);
  });

  // An approval and a request to stop the workflow for now is exactly that:
  // the plan is approved and the workflow parks, with no extra question (#1411).
  test.each([
    "Approve the plan, but let's stop there for today", "Approved. Stop here for today.", "lgtm, done for today",
  ])("%s approves the plan and parks the workflow", (text) => {
    const proj = project();
    askFor(proj);
    reply(proj, text);
    const said = answer(proj, "Approve Plan", ["--park"]);
    expect(said.code, said.message).toBe(0);
    expect(said.message).toContain('Recorded "Approve Plan"');
    expect(said.message).toContain("parked");
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(auditText(proj)).toContain("**Event**: WORKFLOW_PARKED");
    expect(next(proj).kind).toBe("parked");
    const unpark = spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" });
    expect(unpark.status, unpark.stderr).toBe(0);
    const build = next(proj);
    expect(build.kind).toBe("run-stage");
    expect(build.plan_approval).toEqual({ status: "approved" });
  });

  // Under autonomous Construction the person's stop still wins: nothing starts
  // building until they resume (#1411). t121 pins that Stop ends the turn.
  // The person's stop is theirs only while someone is there: an unattended
  // run's answer with --park still approves, and the run keeps moving.
  test("an unattended run's Approve Plan with --park approves but never parks an autonomous run", () => {
    const proj = project();
    const file = seededStateFile(proj);
    writeFileSync(file, readFileSync(file, "utf-8").replace(
      "## Current Status", "## Current Status\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    askFor(proj);
    reply(proj, "approve, and let's stop there for today");
    const result = spawnSync(BUN, [
      join(AIDLC_SRC, "tools", "aidlc-log.ts"), "answer", "--stage", "code-generation", "--checkpoint", "plan-approval",
      "--details", "Approve Plan", "--park", "--project-dir", proj,
    ], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "1" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Recorded \\"Approve Plan\\"');
    expect(result.stdout).toContain("could not be parked");
    expect(readFileSync(file, "utf-8")).not.toContain("- **Parked**:");
  });

  // The approval is recorded before the stop. When the stop cannot be
  // recorded (a state with no Runtime State section, as a live run hit), the
  // person said stop, so nothing more runs until they say to go on.
  test("an approval whose stop cannot be recorded says so and does not send the agent on to the build", () => {
    const proj = project();
    const file = seededStateFile(proj);
    writeFileSync(file, readFileSync(file, "utf-8").replace(/^## Runtime State\n/m, ""), "utf-8");
    askFor(proj);
    reply(proj, "approve the plan, but let's stop there for today");
    const said = answer(proj, "Approve Plan", ["--park", "--session", SESSION]);
    expect(said.code, said.message).toBe(0);
    expect(said.recorded).toBe("approve");
    expect(said.message).toContain("the stop they asked for could not be recorded");
    expect(said.message).toContain("Tell them in one line that the plan is approved");
    expect(said.message).toContain("Do not run next or start any work until they do.");
    expect(said.message).not.toMatch(/(?:^|[.;] )[Rr]un next\./);
    expect(readFileSync(file, "utf-8")).not.toContain("- **Parked**:");
  });

  test("an approval that asks to stop parks an autonomous run too", () => {
    const proj = project();
    const file = seededStateFile(proj);
    writeFileSync(file, readFileSync(file, "utf-8").replace(
      "## Current Status", "## Current Status\n- **Construction Autonomy Mode**: autonomous",
    ), "utf-8");
    askFor(proj);
    reply(proj, "Approve the plan, but let's stop there for today");
    const said = answer(proj, "Approve Plan", ["--park"]);
    expect(said.message).toContain('Recorded "Approve Plan"');
    expect(said.message).toContain("The workflow is parked");
    expect(readFileSync(file, "utf-8")).toMatch(/^- \*\*Parked By\*\*: person$/m);
    expect(next(proj).kind).toBe("parked");
    // Resuming clears the person's park; the CLI still refuses to park the run.
    const unpark = spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" });
    expect(unpark.status, unpark.stderr).toBe(0);
    expect(readFileSync(file, "utf-8")).not.toContain("Parked By");
    const selfPark = spawnSync(BUN, [STATE, "park", "--project-dir", proj], { encoding: "utf-8" });
    expect(selfPark.status).not.toBe(0);
    expect(next(proj).kind).toBe("run-stage");
  });

  // "Approve, but rename slugify to toSlug" is an approval plus an
  // instruction: the agent makes the change in the plan and runs next, which
  // shows them the changed plan and asks once; their answer to it builds.
  test("an approval with an instruction: the plan is edited, then shown and asked about once", () => {
    const proj = project();
    askFor(proj);
    const plan = join(stageDir(proj), "code-generation-plan.md");
    // The plan file is AI-DLC's record: it can be written before they reply (a
    // changed plan is asked about again) and after their reply for what they asked.
    expect(guardWrite(proj, plan).code).toBe(0);
    reply(proj, "approve, but rename slugify to toSlug");
    expect(guardWrite(proj, plan).code).toBe(0);
    expect(guardWrite(proj, join(stageDir(proj), "unit-test-instructions.md")).code).toBe(0);
    // The questions file is AI-DLC's record too: it passes; the code still waits.
    expect(guardWrite(proj, join(stageDir(proj), "code-generation-questions.md")).code).toBe(0);
    expect(guardWrite(proj, join(proj, "src", "slugify.ts")).code).toBe(2);
    writePlan(proj, "- [ ] Step 2: rename slugify to toSlug\n");
    const asked = next(proj);
    expect(asked.ask_type, JSON.stringify(asked)).toBe("plan-approval");
    expect(evaluateCodeGenerationApproval(proj, { unit: null }).ok).toBe(false);
    replyAndRecord(proj, "approve", "Approve Plan");
    expect(evaluateCodeGenerationApproval(proj, { unit: null }).ok).toBe(true);
    expect(auditText(proj)).toContain("**Person Reply**: approve\n");
    expect(auditText(proj)).not.toContain("**Person Reply**: approve, but rename slugify to toSlug");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // Their stop holds though the approval waits for the changed plan, which is
  // asked about when they pick the work up.
  test("an approval with an instruction and a stop: edited and parked, and the changed plan is asked about at the resume", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "approve, but rename slugify to toSlug, and let's stop for today");
    writePlan(proj, "- [ ] Step 2: rename slugify to toSlug\n");
    expect(answer(proj, "Approve Plan", ["--park"]).message).toContain("The workflow is parked");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).kind).toBe("parked");
    const unpark = spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" });
    expect(unpark.status, unpark.stderr).toBe(0);
    expect(next(proj).ask_type).toBe("plan-approval");
    replyAndRecord(proj, "approve", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // #4065: the plan question shown in Portuguese or Japanese is answered by
  // the number or the label as shown; the number names the choice the engine
  // offered there, and the English label still does.
  test.each([
    ["1", "1"], ["1. Aprovar o plano", "1"], ["1。計画を承認", "1。"], ["Approve Plan", "Approve Plan"],
    ["1. Approve Plan", "1. Approve Plan"],
  ])("a reply of %s approves the plan", (words, details) => {
    const proj = project();
    askFor(proj);
    reply(proj, words);
    const recorded = answer(proj, details);
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(auditText(proj)).toContain(`**Person Reply**: ${words}`);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("a change asked for by number in Portuguese reaches the revision with what to change", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "2. Solicitar alterações: renomear slugify para toSlug");
    const recorded = answer(proj, "2: renomear slugify para toSlug");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Request Changes"');
    expect(next(proj).plan_approval).toEqual({ status: "revise", feedback: "renomear slugify para toSlug" });
  });

  // Words after the number other than its English label are not read: "1. Solicitar
  // alterações" (Request Changes) must never record Approve Plan.
  test.each(["4", "2. Approve Plan", "Aprovar o plano", "1. Solicitar alterações", "1. Aprovar o plano", "option 1"])("--details %s records nothing: the agent reads it or asks them", (details) => {
    const proj = project();
    askFor(proj);
    reply(proj, "sim");
    const refused = answer(proj, details);
    expect(refused.code).not.toBe(0);
    expect(refused.message).toContain("does not name a choice");
    expect(refused.message).toContain("never ask them to type the English label");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
  });

  test("a typed pick records nothing at the hook; the agent's record approves, and recording it again is fine", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "1");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(answer(proj, "Approve Plan").message).toContain("already recorded");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // A new chat whose first message is "/aidlc approve the code plan": the words
  // answer the open question the first time. They are not asked about as new
  // work, and the agent's record of the choice is not refused.
  test("a reply typed after /aidlc in a new chat answers the plan question, with no new-work question", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "/aidlc approve the code plan", OTHER_SESSION);
    const read = next(proj, ["approve", "the", "code", "plan"]);
    expect(read.kind, JSON.stringify(read)).toBe("print");
    expect(read.ask_type).toBeUndefined();
    expect(read.message).toContain("--checkpoint plan-approval");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(auditText(proj)).toContain("**Person Reply**: approve the code plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("a pick typed after /aidlc is the agent's to read: next hands it the record step, and its record leads to the build", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "/aidlc 1");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const read = next(proj, ["1"]);
    expect(read.kind, JSON.stringify(read)).toBe("print");
    expect(read.message).toContain("--checkpoint plan-approval");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // The person's latest pick stands: a Request Changes after an exact approval
  // is never reported as recorded while the approval builds.
  test("a later Request Changes after a recorded approval names the step that brings the plan back", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "/aidlc 1", "Approve Plan");
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    reply(proj, "/aidlc Request Changes");
    const read = next(proj, ["Request", "Changes"]);
    expect(read.kind, JSON.stringify(read)).toBe("print");
    expect(read.message).not.toContain("it is recorded");
    expect(read.message).toContain('"Review the plan" brings the question back');
    const reviewed = answer(proj, "Review the plan");
    expect(reviewed.code, reviewed.message).toBe(0);
    const again = next(proj);
    expect(again.kind, JSON.stringify(again)).toBe("ask");
    expect(again.ask_type).toBe("plan-approval");
  });

  // "I'll edit the files" after an answer is their latest word too: the
  // question waits in edit mode, with nothing built, until they say done.
  test("I'll edit the files after a recorded approval opens edit mode before anything is built", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "/aidlc 1", "Approve Plan");
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    reply(proj, "/aidlc 3");
    const read = next(proj, ["3"]);
    expect(read.kind, JSON.stringify(read)).toBe("print");
    expect(read.message).toContain("--checkpoint plan-approval");
    const edit = answer(proj, "I'll edit the files");
    expect(edit.code, edit.message).toBe(0);
    const again = next(proj);
    expect(again.kind, JSON.stringify(again)).toBe("ask");
    expect(again.ask_type).toBe("plan-approval");
    expect(again.plan_approval?.editing).toBe(true);
  });

  test("I'll edit the files with no reply after the recorded answer changes nothing", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "/aidlc 1", "Approve Plan");
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const early = answer(proj, "I'll edit the files");
    expect(early.code).not.toBe(0);
    expect(early.message).toContain("they have not replied since");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("I'll edit the files after Request Changes opens edit mode", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "/aidlc 2", "Request Changes");
    replyAndRecord(proj, "/aidlc 3", "I'll edit the files");
    const again = next(proj);
    expect(again.kind, JSON.stringify(again)).toBe("ask");
    expect(again.plan_approval?.editing).toBe(true);
  });

  // Both halves of one message are done by the agent, which reads the line:
  // the hook keeps it as a reply, the setter lands the switch on this work,
  // and the choice typed after the flag answers the plan question.
  test("a switch typed before a plan choice: the agent lowers this work and records the choice from the one reply", () => {
    const proj = project("strict");
    askFor(proj);
    const before = readFileSync(seededStateFile(proj), "utf-8");
    reply(proj, "/aidlc --guard-policy relaxed Approve Plan");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
    const lowered = lower(proj, "guard-policy", "relaxed");
    expect(lowered.code, lowered.out).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Guard Policy**: relaxed (set by you)");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // "Approve it, and turn the sensors off": the setting rides the answer, or
  // goes first, or follows it while that reply is in hand
  // (t-setting-rides-approval). Once the person has said more, the message that
  // gave the approval stands for no setting (t-setting-spent-message).
  test("an approval and a setting in one reply: riding the answer, the setting is theirs; once they say more, refused", () => {
    const proj = project();
    askFor(proj);
    const words = "approve it, and turn the sensors off";
    reply(proj, words);
    const id = turnId(proj);
    // The approval row lands in a later second than their reply.
    Bun.sleepSync(1100);
    const approved = answer(proj, "Approve Plan", ["--sensors", "off"]);
    expect(approved.code, approved.message).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Sensors**: off (set by you)");
    reply(proj, "thanks");
    const set = spawnSync(BUN, [DISPATCHER, "engine", "config", "set", "sensors", "on", "--message", id, "--project-dir", proj], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(set.status).not.toBe(0);
    expect(`${set.stdout}${set.stderr}`).not.toContain(id);
  });

  // The other order: the setter naming their message runs first, as the plan
  // question's own step says for a setting beside the answer. The setting takes
  // nothing of the reply away, so the approval in it still records.
  test("an approval and a setting in one reply: the setting run first, the approval still records", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "approve it, and turn the sensors off");
    const id = turnId(proj);
    const set = spawnSync(BUN, [DISPATCHER, "engine", "config", "set", "sensors", "off", "--message", id, "--project-dir", proj], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(set.status, `${set.stdout}${set.stderr}`).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Sensors**: off (set by you)");
    const approved = answer(proj, "Approve Plan");
    expect(approved.code, approved.message).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
  });

  test("Guard Policy off typed before a plan choice lands on this work through the setter, which then builds", () => {
    const proj = project("strict");
    askFor(proj);
    reply(proj, "/aidlc --guard-policy off Approve Plan");
    const lowered = lower(proj, "guard-policy", "off");
    expect(lowered.code, lowered.out).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Guard Policy**: off (set by you)");
    expect(answer(proj, "Approve Plan").code).toBe(0);
    const build = next(proj);
    expect(build.kind, JSON.stringify(build)).toBe("run-stage");
  });

  test("a command typed after /aidlc is still no answer to the plan question", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "/aidlc --status");
    const early = answer(proj, "Approve Plan");
    expect(early.code).not.toBe(0);
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    reply(proj, "approve it");
    expect(answer(proj, "Approve Plan").code).toBe(0);
  });

  test("an answer from another chat on the same work counts", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "Approve Plan", "Approve Plan", OTHER_SESSION);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // No host hands the hook dismissal text (measured on Claude Code and Codex,
  // 2026-10-12): a reply that is only "cancel" is the person's word. Kept, the
  // agent reads it and records the choice it read; dropped, the engine said they
  // had not replied and the agent asked the same question again. It names no
  // change, so the revision asks what should change.
  test("a reply that is only 'cancel' is kept, and the agent's reading of it is recorded with their word", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "cancel");
    const recorded = answer(proj, "Request Changes");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Request Changes"');
    expect(auditText(proj)).toContain("**Person Reply**: cancel");
    expect(auditText(proj)).not.toContain("**User Input**: cancel");
    expect(next(proj).plan_approval).toEqual({ status: "revise" });
  });

  test("Request Changes in the person's words reaches the revision, and a revised plan is asked about again", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "rename slugify to toSlug");
    expect(answer(proj, "Request Changes: rename slugify to toSlug").message).toContain('Recorded "Request Changes"');
    const revise = next(proj);
    expect(revise.kind).toBe("run-stage");
    expect(revise.plan_approval).toEqual({ status: "revise", feedback: "rename slugify to toSlug" });
    expect(revise.mode).toBe("inline");
    expect(next(proj).plan_approval.status).toBe("revise");
    writePlan(proj, "- [ ] Step 2: rename slugify to toSlug\n");
    const again = next(proj);
    expect(again.kind).toBe("ask");
    expect(again.plan_approval.note).toBeUndefined();
  });

  // Two live runs typed "/aidlc go back to code generation for a second round:
  // also accept -S ..."; the plan question opened for that message, the change
  // was refused as no reply, and the person was asked to pick Request Changes.
  // Their message record in this chat is the proof, on finished work too,
  // where a prompt leaves no turn row.
  for (const finished of [false, true]) {
    test(`a change asked for in the message the question opened for is its Request Changes${finished ? ", on finished work" : ""}; an approval still needs a reply`, () => {
      const proj = project();
      writePlan(proj);
      const turns = () => auditText(proj).split("**Event**: HUMAN_TURN").length;
      if (finished) {
        // The first round, then the work finished. Message records keep whole
        // seconds: the second round comes in a later one.
        reply(proj, "build the slugify helper");
        Bun.sleepSync(1050 - (Date.now() % 1000));
        const path = seededStateFile(proj);
        writeFileSync(path, readFileSync(path, "utf-8")
          .replace(/^- \[[-R ]\] ([a-z-]+) \u2014 EXECUTE$/gm, "- [x] $1 \u2014 EXECUTE")
          .replace(/^- \*\*Current Stage\*\*:.*$/m, "- **Current Stage**: build-and-test")
          .replace(/^- \*\*Status\*\*:.*$/m, "- **Status**: Completed"));
      }
      const words = "go back to code generation: also accept -S as a short form of --shout";
      const before = turns();
      reply(proj, `/aidlc ${words}`);
      // A prompt on finished work leaves no turn row there.
      expect(turns() - before).toBe(finished ? 0 : 1);
      if (finished) {
        const back = spawnSync(BUN, [
          join(AIDLC_SRC, "tools", "aidlc-jump.ts"), "execute", "--target", "code-generation", "--direction", "backward",
          "--scope", "poc", "--project-dir", proj,
        ], { cwd: proj, env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj }, encoding: "utf-8" });
        expect(back.status, `${back.stdout}${back.stderr}`).toBe(0);
      }
      expect(next(proj).ask_type).toBe("plan-approval");
      // Words typed before the question never approve it.
      expect(answer(proj, "Approve Plan", [], SESSION).message).toContain("has not replied to the plan question");
      // Another chat's message is not this chat's.
      expect(answer(proj, "Request Changes: also accept -S", [], OTHER_SESSION).message)
        .toContain("has not replied to the plan question");
      expect(answer(proj, "Request Changes: also accept -S", [], SESSION).message).toContain('Recorded "Request Changes"');
      const recorded = auditText(proj).split("\n---\n").find((block) => block.includes("**Details**: Request Changes"));
      expect(recorded).toContain("**User Input**: also accept -S");
      expect(recorded).toContain(`**Person Reply**: ${words}`);
      expect(next(proj).plan_approval).toEqual({ status: "revise", feedback: "also accept -S" });
      // The revised plan's question is a later one: it needs a reply of its own.
      writePlan(proj, "- [ ] Step 2: accept -S\n");
      expect(next(proj).ask_type).toBe("plan-approval");
      expect(answer(proj, "Request Changes", [], SESSION).message).toContain("has not replied to the plan question");
      expect(answer(proj, "Approve Plan", [], SESSION).message).toContain("has not replied to the plan question");
      replyAndRecord(proj, "1", "Approve Plan");
      expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    });
  }

  // Two of this chat's messages in the same second cannot be told apart by
  // their records: neither is taken, and the agent names the one it means.
  test("two messages in the opening's second: neither is taken unless the agent names one", () => {
    const proj = project();
    writePlan(proj);
    const words = "/aidlc go back to code generation: also accept -S as a short form of --shout";
    reply(proj, words);
    const opening = listMessages(proj).find((m) => m.session === SESSION && personsWordsText(m.text) === words);
    expect(opening).toBeDefined();
    const { id: _id, ...rest } = opening!;
    saveMessage(proj, { ...rest, picker: null, text: "also make it blue", words: "also make it blue" });
    expect(next(proj).ask_type).toBe("plan-approval");
    expect(answer(proj, "Request Changes", [], SESSION).message).toContain("has not replied to the plan question");
    expect(answer(proj, "Request Changes", ["--message", opening!.id], SESSION).message).toContain('Recorded "Request Changes"');
    expect(auditText(proj)).toContain("**Person Reply**: go back to code generation: also accept -S as a short form of --shout");
  });

  // The agent may word the picker its own way: the pick counts by the choices
  // it offers, not by the question's wording. Several picks, or a picker that
  // offers none of the plan's choices, answer some other question.
  test("a picker the agent worded differently still answers the plan question by its choices", () => {
    const proj = project();
    askFor(proj);
    const pick = (question: string, options: string[], chosen: string, multiSelect = false) => {
      const asked = [{ question, header: "Plan", multiSelect, options: options.map((label) => ({ label, description: "" })) }];
      const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
        cwd: proj,
        input: JSON.stringify({
          hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "AskUserQuestion",
          tool_input: { questions: asked },
          tool_response: { questions: asked, answers: { [question]: chosen } },
        }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(result.status, result.stderr).toBe(0);
    };
    pick("Ready to build?", ["Yes", "No"], "Yes");
    pick("Which of these?", ["Approve Plan", "Request Changes"], "Approve Plan, Request Changes", true);
    // A picker sharing a label with the question, or adding one of its own, is
    // some other question, whichever option the person picked there.
    pick("Rename the module first?", ["Request Changes", "Something else"], "Something else");
    pick("Shall I build this plan?", ["Approve Plan", "Show me the plan first"], "Approve Plan");
    pick("Shall I build this plan?", ["Approve Plan"], "Approve Plan");
    pick("Shall I build this plan?", ["Approve Plan", "Approve Plan", "Request Changes"], "Approve Plan");
    expect(answer(proj, "Approve Plan").message).toContain("has not replied to the plan question");
    pick("Shall I build this plan for slugify?", ["Approve Plan (Recommended)", "Request Changes", "I'll edit the files"],
      "Approve Plan (Recommended)");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // Codex answers through its request_user_input picker, which adds a
  // "(Recommended)" decoration. No session id or recorded challenge is needed.
  test("a Codex picker pick approves the plan, decoration and all", () => {
    const proj = project();
    const ask = askFor(proj);
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    const session = "codex-plan-approval-session";
    writeSessionPidEntry(proj, process.pid, session);
    const result = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: session,
        turn_id: "codex-turn",
        cwd: proj,
        tool_name: "request_user_input",
        tool_input: {
          questions: [{
            id: "plan",
            question: ask.question,
            options: ["Approve Plan (Recommended)", "Request Changes", "I'll edit the files"],
          }],
        },
        tool_response: JSON.stringify({ answers: { plan: { answers: ["Approve Plan (Recommended)"] } } }),
        tool_use_id: "request-codex-turn",
      }),
      env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // A note the person adds in Codex's box comes back as a second entry beside
  // their pick: still one pick, so the plan is approved, not asked again.
  test("a Codex picker pick with the person's note approves the plan", () => {
    const proj = project();
    const ask = askFor(proj);
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    const session = "codex-plan-approval-session-note";
    writeSessionPidEntry(proj, process.pid, session);
    const result = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: session,
        turn_id: "codex-turn-note",
        cwd: proj,
        tool_name: "request_user_input",
        tool_input: {
          questions: [{
            id: "plan",
            question: ask.question,
            options: ["Approve Plan (Recommended)", "Request Changes", "I'll edit the files"],
          }],
        },
        tool_response: JSON.stringify({
          answers: { plan: { answers: ["Approve Plan (Recommended)", "user_note: keep the old helper"] } },
        }),
        tool_use_id: "request-codex-turn-note",
      }),
      env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // In a conversation that is not in English the question is translated, and
  // the choice labels stay exactly as given, so the pick still records.
  test("a Codex picker pick under a translated question approves the plan", () => {
    const proj = project();
    askFor(proj);
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    const session = "codex-plan-approval-session-fr";
    writeSessionPidEntry(proj, process.pid, session);
    const result = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: session,
        turn_id: "codex-turn-fr",
        cwd: proj,
        tool_name: "request_user_input",
        tool_input: {
          questions: [{
            id: "plan",
            question: "El plan esta listo. Quieres aprobarlo?",
            options: ["Approve Plan (Recommended)", "Request Changes", "I'll edit the files"],
          }],
        },
        tool_response: JSON.stringify({ answers: { plan: { answers: ["Approve Plan (Recommended)"] } } }),
        tool_use_id: "request-codex-turn-fr",
      }),
      env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(auditText(proj)).toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // Codex's other box (request_user_input_async) sends the answer back as a
  // new prompt in its own reply envelope, the agent's question beside it
  // (captured live on Codex CLI 0.164.0). The plan question keeps the answer
  // alone, as the words of a reply typed in the chat.
  test("an answer in Codex's async question box answers the plan question in the person's own words", () => {
    const proj = project();
    askFor(proj);
    cpSync(join(REPO_ROOT, "dist", "codex", ".codex"), join(proj, ".codex"), { recursive: true });
    writeSessionPidEntry(proj, process.pid, SESSION);
    const reply = "<send_user_message_question_reply>\n" + JSON.stringify([{
      answer: "Approve Plan",
      question: "Approve the code plan? It builds slugify for titles and adds three unit tests.",
      questionItemId: JSON.stringify(["request_user_input_async", "call_e67db833bc2f5fc8811b5c62c85d35f2", 0]),
    }]) + "\n</send_user_message_question_reply>";
    const result = spawnSync(BUN, [join(proj, ".codex", "hooks", "aidlc-codex-adapter.ts"), "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, turn_id: "codex-async-turn", cwd: proj, prompt: reply }),
      env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: undefined } as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(auditText(proj)).toContain("**Person Reply**: Approve Plan\n");
    expect(auditText(proj)).not.toContain("send_user_message_question_reply");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("a question records nothing; the agent answers it, and their next reply decides", () => {
    const proj = project();
    askFor(proj);
    expect(reply(proj, "what does step 1 do?")).not.toContain("step 1");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(next(proj).ask_type).toBe("plan-approval");
    reply(proj, "ok, go ahead");
    expect(answer(proj, "Approve Plan").code).toBe(0);
    expect(auditText(proj)).toContain("**Person Reply**: what does step 1 do?\\nok, go ahead");
  });

  // A question is the agent's to answer: the words are kept for it, nothing is
  // recorded, and a plain "yes" after it is the agent's to read too.
  test("a question about switching plan approval off, typed or in the picker, records nothing; the agent reads it", () => {
    const proj = project();
    const question = String(askFor(proj).question);
    reply(proj, "skip plan approval?");
    reply(proj, "yes");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    const asked = [{
      question, header: "Plan", multiSelect: false,
      options: [{ label: "Approve Plan (Recommended)", description: "" }, { label: "Request Changes", description: "" }],
    }];
    const picked = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "AskUserQuestion",
        tool_input: { questions: asked },
        tool_response: { questions: asked, answers: { [question]: "skip plan approval?" } },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(picked.status, picked.stderr).toBe(0);
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(auditText(proj)).not.toContain("**Event**: CEREMONY_SET");
    expect(auditText(proj)).not.toContain("**Event**: QUESTION_ANSWERED");
    expect(next(proj).kind).toBe("ask");
  });

  // The person edits the plan files, then hands the plan back in their own words.
  // Their reply is kept; the agent reads which answer it is. The refusal and the
  // edit-mode question name the answer to record, with a place for what they
  // asked of the plan, so nobody goes round: the answer, the write and next,
  // and the plan is the agent's, with what they asked.
  test("edit mode: the person hands the plan back; the refusal names the answer to record, with what they asked of the plan", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    expect(next(proj).plan_approval.editing).toBe(true);
    const planPath = join(stageDir(proj), "code-generation-plan.md");
    // Before they reply, the files are theirs.
    const waiting = guardWrite(proj, planPath);
    expect(waiting.code).toBe(2);
    expect(waiting.stderr).toContain("When they say they are done");
    expect(waiting.stderr).not.toContain("--checkpoint plan-approval");
    reply(proj, "you finish it");
    const handedBack = guardWrite(proj, planPath);
    expect(handedBack.code).toBe(2);
    expect(handedBack.stderr).toContain(
      "answer --stage code-generation --checkpoint plan-approval --details 'Request Changes: <what they asked of the plan>'");
    expect(handedBack.stderr).toContain('--details "Approve Plan"');
    const asked = next(proj);
    expect(asked.plan_approval.editing).toBe(true);
    expect(String(asked.plan_approval.note)).toContain("--details 'Request Changes: <what they asked of the plan>'");
    const recorded = answer(proj, "Request Changes: finish the plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(guardWrite(proj, planPath).code).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "revise", feedback: "finish the plan" });
  });

  test("edit mode: the agent cannot touch the files, and done approves them as the person left them", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    const editing = next(proj);
    expect(editing.kind).toBe("ask");
    expect(editing.plan_approval.editing).toBe(true);
    expect(guardWrite(proj, join(stageDir(proj), "code-generation-plan.md")).code).toBe(2);
    // The person edits in their own editor.
    writePlan(proj, "- [ ] Step 2: handle unicode\n");
    expect(next(proj).plan_approval.editing).toBe(true);
    reply(proj, "done");
    const said = answer(proj, "Approve Plan");
    expect(said.message).toContain('Recorded "Approve Plan"');
    expect(said.message).toContain("changed since it was shown");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("edit mode: what the person wrote in the questions file is read by the agent and recorded", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "3", "I'll edit the files");
    const path = join(stageDir(proj), "code-generation-questions.md");
    writeFileSync(
      path,
      readFileSync(path, "utf-8").replace(/^\[Answer\]:$/m, "### My answer\n\n[Answer]: use a lookup table\n\n[Answer]:"),
      "utf-8",
    );
    reply(proj, "done");
    expect(answer(proj, "Request Changes", ["--reason", "use a lookup table"]).message).toContain('Recorded "Request Changes"');
    expect(next(proj).plan_approval).toEqual({ status: "revise", feedback: "use a lookup table" });
  });

  test("edit mode: a Testing Contract the edit broke is repaired, then asked about once", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    const planPath = join(stageDir(proj), "code-generation-plan.md");
    writeFileSync(planPath, readFileSync(planPath, "utf-8").replace('"version": 1', '"version": 1,,'), "utf-8");
    reply(proj, "done");
    expect(answer(proj, "Approve Plan").message).toContain("broke the Testing Contract block");
    // The engine writes the contract back itself: no repair step for the agent.
    const ask = next(proj);
    expect(ask.kind, JSON.stringify(ask)).toBe("ask");
    expect(ask.question).toBe("I repaired the plan's Testing Contract (the test rules your build follows). Build your edited plan?");
    expect(readFileSync(planPath, "utf-8")).toContain(renderTestingContract(resolveTestingPosture(proj)));
  });

  // The person's stop holds even when the plan they approved needs repair
  // first: the repair waits until they resume (#1411).
  test("edit mode: approve and stop parks even when the Testing Contract needs repair", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    const planPath = join(stageDir(proj), "code-generation-plan.md");
    writeFileSync(planPath, readFileSync(planPath, "utf-8").replace('"version": 1', '"version": 1,,'), "utf-8");
    reply(proj, "done, and let's stop for today");
    const said = answer(proj, "Approve Plan", ["--park"]);
    expect(said.message).toContain("broke the Testing Contract block");
    expect(said.message).toContain("The workflow is parked");
    expect(next(proj).kind).toBe("parked");
    const unpark = spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" });
    expect(unpark.status, unpark.stderr).toBe(0);
    const ask = next(proj);
    expect(ask.kind, JSON.stringify(ask)).toBe("ask");
    expect(ask.question).toBe("I repaired the plan's Testing Contract (the test rules your build follows). Build your edited plan?");
  });

  test("after approval, code that moved elsewhere gives no new question even under strict", () => {
    const proj = project("strict");
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    writeFileSync(join(proj, "src", "other.ts"), "export const other = 1;\n", "utf-8");
    const build = next(proj);
    expect(build.kind).toBe("run-stage");
    expect(build.plan_approval).toEqual({ status: "approved" });
  });

  test("under strict, a plan edited after approval is asked about again", () => {
    const proj = project("strict");
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    writePlan(proj, "- [ ] Step 2: add a fast path\n");
    expect(next(proj).kind).toBe("ask");
  });

  // With Guard Policy off or relaxed a changed file is not a new question: a
  // note added to the answered questions file, or a checkout that rewrote its
  // line endings, keeps the person's approval. Strict still asks.
  test.each(["relaxed", "off"] as const)("under %s, a note or new line endings in the answered questions file keep the approval", (policy) => {
    const proj = project(policy);
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    const path = join(stageDir(proj), "code-generation-questions.md");
    writeFileSync(path, `${readFileSync(path, "utf-8").replace(/\n/g, "\r\n")}\r\nNote: checked with the team.\r\n`, "utf-8");
    const build = next(proj);
    expect(build.kind, JSON.stringify(build)).toBe("run-stage");
    expect(build.plan_approval).toEqual({ status: "approved" });
  });

  test("under strict, a note added to the answered questions file is asked about again", () => {
    const proj = project("strict");
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    const path = join(stageDir(proj), "code-generation-questions.md");
    writeFileSync(path, `${readFileSync(path, "utf-8")}\nNote: checked with the team.\n`, "utf-8");
    expect(next(proj).kind).toBe("ask");
  });

  test("'review the plan' after approval asks again before anything is built", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    reply(proj, "review the plan first");
    expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    const ask = next(proj);
    expect(ask.kind).toBe("ask");
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // From a live VS Code Copilot run: a request to run checks before deciding
  // was taken as Request Changes, and the approval that followed was lost.
  const BEFORE_DECIDING = "before I decide, run the AI-DLC doctor and the version check and show me what they say";
  const APPROVE_AND_STOP = "approve the plan, but let's stop there for today";

  // Agents may leave out the optional third choice: the pick still counts.
  test("a picker offering Approve Plan and Request Changes, without \"I'll edit the files\", answers the plan question", () => {
    const proj = project();
    askFor(proj);
    const question = "Build this plan?";
    const asked = [{ question, header: "Plan", multiSelect: false, options: [{ label: "Approve Plan" }, { label: "Request Changes" }] }];
    const result = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "AskUserQuestion",
        tool_input: { questions: asked }, tool_response: { questions: asked, answers: { [question]: "Approve Plan" } },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // A reply that starts with a path is the person's own words, not a command.
  test("a reply that starts with a slash path is a reply: the agent's Approve Plan records it", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "/src/slugify.ts looks right, approve the plan");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(auditText(proj)).toContain("**Person Reply**: /src/slugify.ts looks right, approve the plan");
  });

  test("a request to run checks before deciding records only the turn and the words; the question stays open", () => {
    const proj = project();
    askFor(proj);
    const turns = (auditText(proj).match(/\*\*Event\*\*: HUMAN_TURN/g) ?? []).length;
    reply(proj, BEFORE_DECIDING);
    expect((auditText(proj).match(/\*\*Event\*\*: HUMAN_TURN/g) ?? []).length).toBe(turns + 1);
    expect(auditText(proj)).not.toContain("**Event**: QUESTION_ANSWERED");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(auditText(proj)).not.toMatch(/\*\*(Details|User Input)\*\*: Request Changes/);
    expect(next(proj).kind).toBe("ask");
  });

  // From a live Codex run: asking to be asked another way was taken as Request
  // Changes, so the next step would have revised the plan with it as feedback.
  test.each([
    "Please ask me that with the question picker instead.",
    "Can you show it to me as a list instead?",
    "Please use the request_user_input question box for that plan question.",
  ])("%s is no answer: the turn and the words are kept, nothing is recorded, and the question stays open", (words) => {
    const proj = project();
    askFor(proj);
    const turns = (auditText(proj).match(/\*\*Event\*\*: HUMAN_TURN/g) ?? []).length;
    reply(proj, words);
    expect((auditText(proj).match(/\*\*Event\*\*: HUMAN_TURN/g) ?? []).length).toBe(turns + 1);
    const dir = dirname(planApprovalRuntimeFile(proj, "ask.json"));
    const kept = readdirSync(dir).filter((name) => name.startsWith("ask-") && name.endsWith(".json"))
      .flatMap((name) => (JSON.parse(readFileSync(join(dir, name), "utf-8")).replies ?? []) as Array<{ text: string }>);
    expect(kept.map((entry) => entry.text)).toContain(words);
    expect(auditText(proj)).not.toContain("**Event**: QUESTION_ANSWERED");
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    expect(auditText(proj)).not.toMatch(/\*\*(Details|User Input)\*\*: Request Changes/);
    expect(next(proj).kind).toBe("ask");
  });

  test("then \"approve the plan, but let's stop there for today\": the agent's Approve Plan with --park approves and parks in one step", () => {
    const proj = project();
    askFor(proj);
    reply(proj, BEFORE_DECIDING);
    reply(proj, APPROVE_AND_STOP);
    const recorded = answer(proj, "Approve Plan", ["--park"]);
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain('Recorded "Approve Plan"');
    expect(recorded.message).toContain("The workflow is parked");
    expect(auditText(proj)).toContain(APPROVE_AND_STOP);
    expect(next(proj).kind).toBe("parked");
    expect(spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" }).status).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("had the agent read the first as Request Changes, the approval after it corrects it directly and parks", () => {
    const proj = project();
    askFor(proj);
    reply(proj, BEFORE_DECIDING);
    expect(answer(proj, "Request Changes").code).toBe(0);
    reply(proj, APPROVE_AND_STOP);
    const corrected = answer(proj, "Approve Plan", ["--park"]);
    expect(corrected.code, corrected.message).toBe(0);
    expect(corrected.message).toContain("correcting the Request Changes recorded before");
    expect(corrected.message).toContain("The workflow is parked");
    expect(auditText(proj)).toContain(`**Person Reply**: ${APPROVE_AND_STOP}`);
    expect(next(proj).kind).toBe("parked");
    expect(spawnSync(BUN, [STATE, "unpark", "--project-dir", proj], { encoding: "utf-8" }).status).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // A misread is cheap: when the person says the Request Changes the agent
  // read was wrong, their next reply is the approval, recorded at once.
  test("a misread Request Changes is corrected in one step: the agent records the approval from their next reply", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "looks good, maybe rename later");
    answer(proj, "Request Changes");
    expect(next(proj).plan_approval.status).toBe("revise");
    expect(answer(proj, "Approve Plan").message).toContain("has not replied since Request Changes was recorded");
    reply(proj, "no, I approved it");
    const corrected = answer(proj, "Approve Plan");
    expect(corrected.code, corrected.message).toBe(0);
    expect(corrected.message).toContain("correcting the Request Changes recorded before");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // The agent's Request Changes stands until the person replies again; then
  // their newer reply decides, as the agent reads it.
  test("a recorded Request Changes is refused as an approval until the person replies again", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "2", "Request Changes");
    expect(next(proj).plan_approval.status).toBe("revise");
    const refused = answer(proj, "Approve Plan");
    expect(refused.code).not.toBe(0);
    reply(proj, "ok, thanks");
    const read = answer(proj, "Approve Plan");
    expect(read.code, read.message).toBe(0);
    expect(read.message).toContain("correcting the Request Changes recorded before");
  });

  test("\"2\" then \"actually, approve it\": the agent records Approve Plan with no second question", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "2", "Request Changes");
    reply(proj, "actually, approve it");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(recorded.message).toContain("correcting the Request Changes recorded before");
    expect(auditText(proj)).toContain("**Person Reply**: actually, approve it");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  test("\"2\" then \"1\": the agent reads each reply, and its Approve Plan on the second is recorded", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "2", "Request Changes");
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // No tool holds the agent to a reading of "2": its Request Changes is
  // recorded, and an approval with no newer reply of theirs is not.
  test("\"2\" read as Request Changes, and no newer reply: an approval record is refused, before and after next", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "2", "Request Changes");
    expect(answer(proj, "Approve Plan").code).not.toBe(0);
    expect(next(proj).plan_approval.status).toBe("revise");
    expect(answer(proj, "Approve Plan").code).not.toBe(0);
    expect(evaluateCodeGenerationApproval(proj, { unit: null }).ok).toBe(false);
  });

  // Under strict, a revised plan is asked about again: the policy's purpose is
  // to ask. Under off and relaxed the person's own change request is not put
  // back to them (t-plan-revised-for-their-request.test.ts).
  test("a rejected gate sends the approved plan back with the person's words, then asks about the revised plan", () => {
    const proj = project("strict");
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    appendAuditEntry("GATE_REJECTED", {
      Stage: "code-generation", "User Input": "Request Changes", Feedback: "log every slug",
    }, proj);
    const revise = next(proj);
    expect(revise.kind).toBe("run-stage");
    expect(revise.plan_approval).toEqual({ status: "revise", feedback: "log every slug" });
    writePlan(proj, "- [ ] Step 2: log every slug\n");
    expect(next(proj).kind).toBe("ask");
  });

  // The same chain under a lowered fence: they asked for the change, so the
  // revised plan builds and the gate after it collects their judgement.
  test("under relaxed, the plan revised for their own change request builds with no second question", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    appendAuditEntry("GATE_REJECTED", {
      Stage: "code-generation", "User Input": "Request Changes", Feedback: "log every slug",
    }, proj);
    expect(next(proj).plan_approval).toEqual({ status: "revise", feedback: "log every slug" });
    writePlan(proj, "- [ ] Step 2: log every slug\n");
    const build = next(proj);
    expect(build.kind, JSON.stringify(build)).toBe("run-stage");
    expect(build.plan_approval?.status).toBe("approved");
  });
});

describe("when the stage rules arrive in parts", () => {
  for (const unit of [null, "unit-2"]) {
    test(`one approval, then the rules in parts, then the build (${unit ?? "no Units"})`, () => {
      const proj = withRulesInParts(unit ? unitProject(unit) : project());
      // A step that runs a project command which writes files on its own.
      writePlan(proj, "- [ ] Step 2: run `bun install` to add the slug dependency\n", unit);
      const ask = next(proj);
      expect(ask.kind, JSON.stringify(ask)).toBe("ask");
      expect(ask.ask_type).toBe("plan-approval");
      reply(proj, "yes");
      expect(answer(proj, "Approve Plan").message).toContain('Recorded "Approve Plan"');
      // A fresh `next` partway through (a restart, or the end-of-turn check)
      // starts the rules over; it never brings the question back.
      const first = engineCall(proj, ["next"]);
      expect(first).toMatchObject({ kind: "load-steering", part: 1 });
      expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1, receipt: first.receipt });
      const second = engineCall(proj, ["continue", String(first.receipt)]);
      expect(second, JSON.stringify(second)).toMatchObject({ kind: "load-steering", part: 2 });
      const build = nextThroughParts(proj);
      expect(build.parts).toBeGreaterThan(1);
      expect(build.directive.kind, JSON.stringify(build.directive)).toBe("run-stage");
      expect(build.directive.plan_approval).toEqual({ status: "approved" });
      // The person's answer stays recorded, so the build can start from it.
      expect(questions(proj, unit)).toMatch(/^\[Answer\]: A\. Approve Plan$/m);
      const brief = posture(proj, "brief", unit);
      expect(brief.status, brief.stderr).toBe(0);
      expect(brief.stdout).toContain("## Approved plan");
      expect(brief.stdout).toContain(`## Files and commands\n\n${FILE_TOOLS_RULE}\n`);
      expect(brief.stdout.indexOf("## Files and commands")).toBeLessThan(brief.stdout.indexOf("## Approved plan"));
      // The rule is about the worker writing a file itself: a command the
      // person asks for or the plan names still runs, even a mkdir.
      expect(brief.stdout).toContain("Step 2: run `bun install` to add the slug dependency");
      expect(FILE_TOOLS_RULE).toContain("A command the person asks for, or one the plan names");
      expect(FILE_TOOLS_RULE).toContain("even a `mkdir`), still runs as written");
      expect(auditText(proj).match(/\*\*Event\*\*: PLAN_APPROVAL_RECORDED/g)).toHaveLength(1);
    });
  }

  test("under strict, a plan edited after approval is asked about again", () => {
    const proj = withRulesInParts(project("strict"));
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(nextThroughParts(proj).directive.plan_approval).toEqual({ status: "approved" });
    writePlan(proj, "- [ ] Step 2: add a fast path\n");
    expect(next(proj).kind).toBe("ask");
    expect(questions(proj)).toMatch(/^\[Answer\]:$/m);
  });

  test("Request Changes sends the plan back with the person's words, then asks about the revised plan", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    reply(proj, "rename slugify to toSlug");
    expect(answer(proj, "Request Changes: rename slugify to toSlug").message).toContain('Recorded "Request Changes"');
    const revise = nextThroughParts(proj);
    expect(revise.parts).toBeGreaterThan(1);
    expect(revise.directive.kind, JSON.stringify(revise.directive)).toBe("run-stage");
    expect(revise.directive.plan_approval).toEqual({ status: "revise", feedback: "rename slugify to toSlug" });
    writePlan(proj, "- [ ] Step 2: rename slugify to toSlug\n");
    expect(next(proj).kind).toBe("ask");
  });

  test("'review the plan' after approval asks again, and one approval builds", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(nextThroughParts(proj).directive.plan_approval).toEqual({ status: "approved" });
    reply(proj, "review the plan first");
    expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    expect(next(proj).kind).toBe("ask");
    replyAndRecord(proj, "1", "Approve Plan");
    const build = nextThroughParts(proj);
    expect(build.parts).toBeGreaterThan(1);
    expect(build.directive.plan_approval).toEqual({ status: "approved" });
  });

  test("after Request Changes and \"Review the plan\", Approve Plan waits for a new reply, then records", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "2", "Request Changes");
    reply(proj, "review the plan first");
    expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    const shown = next(proj);
    expect(shown.kind, JSON.stringify(shown)).toBe("ask");
    const early = answer(proj, "Approve Plan");
    expect(early.code, early.message).not.toBe(0);
    expect(auditText(proj)).not.toContain("**Event**: PLAN_APPROVAL_RECORDED");
    reply(proj, "ok, approve it");
    const recorded = answer(proj, "Approve Plan");
    expect(recorded.code, recorded.message).toBe(0);
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
  });

  // A question about the switch is kept whole as the person's words, no tool
  // reads it, so nothing is recorded or applied and the plan question stays open
  // for the agent to answer.
  test("\"skip plan approval?\" records nothing and leaves the plan question open", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "skip plan approval?");
    expect(auditText(proj)).not.toContain("**Event**: QUESTION_ANSWERED");
    expect(auditText(proj)).not.toContain("**Event**: CEREMONY_SET");
    // The plan files are AI-DLC's records and pass; the code waits, and the
    // question is still the step.
    expect(guardWrite(proj, join(stageDir(proj), "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(proj, join(proj, "src", "slugify.ts")).code).toBe(2);
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  test("'review the plan first' said while the rules are arriving asks again before anything is built", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    reply(proj, "review the plan first");
    expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    const ask = next(proj);
    expect(ask.kind, JSON.stringify(ask)).toBe("ask");
    expect(ask.ask_type).toBe("plan-approval");
    replyAndRecord(proj, "1", "Approve Plan");
    expect(nextThroughParts(proj).directive.plan_approval).toEqual({ status: "approved" });
  });

  for (const policy of ["strict", "relaxed", "off"] as const) {
    test(`nothing is built or handed to a worker until the stage's own step arrives (Guard Policy ${policy})`, () => {
      const proj = withRulesInParts(project(policy));
      askFor(proj);
      replyAndRecord(proj, "1", "Approve Plan");
      const first = engineCall(proj, ["next"]);
      expect(first).toMatchObject({ kind: "load-steering", part: 1 });
      // One line, the same everywhere and under every Guard Policy: the rules
      // are still arriving, the command that fetches the next part, and how to
      // start over for whoever does not hold the earlier parts.
      const brief = posture(proj, "brief", null);
      expect(brief.status).not.toBe(0);
      const reason = String((JSON.parse(brief.stderr.trim()) as { error?: string }).error);
      expect(reason).toStartWith("The Code Generation rules are still arriving (part 1 of ");
      expect(reason).toContain(`continue ${first.receipt}\``);
      expect(reason).toMatch(/If you do not have the earlier parts, run `[^`]* next` instead\.$/);
      expect(reason).not.toContain("build step");
      const begin = posture(proj, "begin", null);
      expect(begin.status).not.toBe(0);
      expect((JSON.parse(begin.stderr.trim()) as { error?: string }).error).toBe(reason);
      const dispatch = guardDispatch(proj, "AIDLC-STAGE: code-generation\n");
      expect(dispatch.code).toBe(2);
      expect(dispatch.stderr.trim()).toBe(reason);
      const write = guardWrite(proj, join(proj, "src", "slugify.ts"));
      expect(write.code).toBe(2);
      expect(write.stderr.trim()).toBe(reason);
      expect(generationStarted(proj)).toBe(false);
      expect(nextThroughParts(proj).directive.kind).toBe("run-stage");
      const ready = posture(proj, "brief", null);
      expect(ready.status, ready.stderr).toBe(0);
      const handed = guardDispatch(proj, ready.stdout);
      expect(handed.code, handed.stderr).toBe(0);
      expect(generationStarted(proj)).toBe(true);
    });
  }

  test("a part receipt that is not the engine's own is never put in a command: the line names a fresh `next`", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    const markerPath = join(seededRecordDir(proj), ".aidlc-engine", "active-directive.json");
    const part = JSON.parse(readFileSync(markerPath, "utf-8")) as Record<string, unknown>;
    const forged = "$(touch pwned); `id`";
    writeFileSync(markerPath, `${JSON.stringify({
      ...part,
      continue_token: forged,
      continue_token_sha256: createHash("sha256").update(forged, "utf-8").digest("hex"),
    }, null, 2)}\n`, "utf-8");
    const brief = posture(proj, "brief", null);
    expect(brief.status).not.toBe(0);
    const reason = String((JSON.parse(brief.stderr.trim()) as { error?: string }).error);
    expect(reason).toStartWith("The Code Generation rules are still arriving (part 1 of ");
    expect(reason).toMatch(/Run `[^`]* next` and follow each part until the Code Generation step itself arrives/);
    expect(reason).not.toContain("pwned");
    expect(reason).not.toContain(" continue ");
    const write = guardWrite(proj, join(proj, "src", "slugify.ts"));
    expect(write.code).toBe(2);
    expect(write.stderr.trim()).toBe(reason);
  });

  // Each step that follows a build: the completion gate, a Unit checkpoint, a
  // swarm batch checkpoint, and the settled swarm.
  const BUILT_STEPS = [{ o: true }, { j: "unit" }, { y: { batch: 1, units: ["unit-a"] } }, { z: true }];

  const published = new Map<string, Record<string, unknown>>();

  /**
   * The rules part as the engine first published it, rewritten to deliver
   * `step`; signed as the engine signs it unless `forged`.
   */
  function partFor(proj: string, step: Record<string, unknown>, forged = false, top: Record<string, unknown> = {}): string {
    const markerPath = join(seededRecordDir(proj), ".aidlc-engine", "active-directive.json");
    if (!published.has(proj)) published.set(proj, JSON.parse(readFileSync(markerPath, "utf-8")) as Record<string, unknown>);
    const part = published.get(proj)!;
    const payload = { ...(part.steering_payload as Record<string, unknown>), ...step };
    const key = Buffer.from(readFileSync(join(dirname(markerPath), "steering-token-key"), "utf-8").trim(), "base64url");
    const receipt = createHmac("sha256", key).update(JSON.stringify(payload), "utf-8").digest("base64url").slice(0, 8);
    writeFileSync(markerPath, `${JSON.stringify({
      ...part,
      steering_payload: payload,
      ...(forged ? {} : { steering_payload_receipt: receipt }),
      ...top,
    }, null, 2)}\n`, "utf-8");
    return String(part.intent_uuid ?? "bare-space");
  }

  test("'review the plan first' while a gate's or checkpoint's rules arrive shows the plan now", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    // Not every such step has a person reviewing it (an autonomous checkpoint,
    // the settled swarm), so the plan is shown while the person is asking.
    for (const step of BUILT_STEPS) {
      const intent = partFor(proj, step);
      reply(proj, "review the plan first");
      const said = answer(proj, "Review the plan").message;
      expect(said, JSON.stringify(step)).toContain("show them the plan now");
      expect(said).toContain("y" in step
        ? "construction/unit-a/code-generation/code-generation-plan.md"
        : "construction/code-generation/code-generation-plan.md");
      expect(said).not.toContain("shown for approval before anything else is built");
      expect(said).not.toContain("When it arrives");
      expect(planApprovalReviewRequested(proj, "stage:code-generation", intent)).toBe(false);
    }
  });

  test("a route edited on the marker is not trusted: 'review the plan first' still asks again before anything is built", () => {
    for (const step of BUILT_STEPS) {
      const proj = withRulesInParts(project());
      askFor(proj);
      replyAndRecord(proj, "1", "Approve Plan");
      expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
      // The route now claims a step after the build, but its receipt was minted
      // for the build's own part.
      const intent = partFor(proj, step, true);
      reply(proj, "review the plan first");
      const said = answer(proj, "Review the plan").message;
      expect(said, JSON.stringify(step)).toContain("shown for approval before anything else is built");
      expect(said).not.toContain("show them the plan now");
      expect(said).not.toContain("unit-a");
      expect(planApprovalReviewRequested(proj, "stage:code-generation", intent)).toBe(true);
    }
  });

  test("a signed rules part names its own Unit: a top-level Unit edited beside it changes nothing", () => {
    const proj = withRulesInParts(unitProject("unit-b", "unit-a"));
    writePlan(proj, "", "unit-a");
    writePlan(proj, "", "unit-b");
    expect(next(proj).kind).toBe("ask");
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    // unit-b's build part, its top-level Unit edited to unit-a: the request is
    // still kept for unit-b, whose plan is asked about before it is built.
    const intent = partFor(proj, {}, false, { unit: "unit-a" });
    reply(proj, "review the plan first");
    const before = answer(proj, "Review the plan").message;
    expect(before).toContain("shown for approval before anything else is built");
    expect(before).toContain("unit-b");
    expect(before).not.toContain("unit-a");
    expect(planApprovalReviewRequested(proj, "unit:unit-b", intent)).toBe(true);
    expect(planApprovalReviewRequested(proj, "unit:unit-a", intent)).toBe(false);
    // unit-b's gate part, edited the same way: unit-b's plan is the one shown.
    partFor(proj, { o: true }, false, { unit: "unit-a" });
    reply(proj, "review the plan first");
    const after = answer(proj, "Review the plan").message;
    expect(after).toContain("show them the plan now");
    expect(after).toContain("construction/unit-b/code-generation/code-generation-plan.md");
    expect(after).not.toContain("unit-a");
    expect(planApprovalReviewRequested(proj, "unit:unit-a", intent)).toBe(false);
  });

  test("a rules part for one Unit carries nothing for another Unit, even an approved one, or for the stage", () => {
    const proj = withRulesInParts(unitProject("unit-b", "unit-a"));
    writePlan(proj, "", "unit-a");
    writePlan(proj, "", "unit-b");
    const ask = next(proj);
    expect(ask.kind, JSON.stringify(ask)).toBe("ask");
    expect((ask.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["unit-b"]);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    expect(evaluateCodeGenerationApproval(proj, { unit: "unit-b" }).ok).toBe(true);
    // The same part as it would be published for unit-a (say, sent back at its
    // gate while unit-b's plan stands approved).
    const markerPath = join(seededRecordDir(proj), ".aidlc-engine", "active-directive.json");
    const part = JSON.parse(readFileSync(markerPath, "utf-8")) as Record<string, unknown>;
    expect(part).toMatchObject({ kind: "load-steering", stage: "code-generation", unit: "unit-b" });
    writeFileSync(markerPath, `${JSON.stringify({ ...part, unit: "unit-a" }, null, 2)}\n`, "utf-8");
    const approved = evaluateCodeGenerationApproval(proj, { unit: "unit-b" });
    expect(approved.ok).toBe(false);
    expect(approved.reason).toContain('does not match active directive unit "unit-a"');
    expect(evaluateCodeGenerationApproval(proj, { unit: "unit-a" }).ok).toBe(false);
    const stage = evaluateCodeGenerationApproval(proj, { unit: null });
    expect(stage.ok).toBe(false);
    expect(stage.reason).toBe("Stage-level Code Generation approval requires a zero-Unit run-stage directive");
  });
});

describe("after approval, whatever the engine said last", () => {
  for (const how of INTERRUPTIONS) {
    for (const unit of [null, "unit-2"]) {
      test(`${how}: the approved plan is built, not asked about again (${unit ?? "no Units"})`, () => {
        const proj = unit ? unitProject(unit) : project();
        writePlan(proj, "", unit);
        expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
        replyAndRecord(proj, "1", "Approve Plan");
        interrupt(proj, how);
        const build = next(proj);
        expect(build.kind, JSON.stringify(build)).toBe("run-stage");
        expect(build.plan_approval).toEqual({ status: "approved" });
        expect(questions(proj, unit)).toMatch(/^\[Answer\]: A\. Approve Plan$/m);
        const brief = posture(proj, "brief", unit);
        expect(brief.status, brief.stderr).toBe(0);
        expect(brief.stdout).toContain("## Approved plan");
        expect(auditText(proj).match(/\*\*Event\*\*: PLAN_APPROVAL_RECORDED/g)).toHaveLength(1);
      });
    }
  }

  // The chat can compact while the question waits for the person. The question
  // is still theirs: their answer counts, and nothing the agent writes can
  // answer for them meanwhile.
  test("the chat compacts while the question waits: the person's answer counts", () => {
    const proj = project();
    askFor(proj);
    interrupt(proj, "the chat compacts");
    // The plan file is a record and passes; the code still waits.
    expect(guardWrite(proj, join(stageDir(proj), "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(proj, join(proj, "src", "slugify.ts")).code).toBe(2);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(questions(proj)).toMatch(/^\[Answer\]: A\. Approve Plan$/m);
    const build = next(proj);
    expect(build.kind, JSON.stringify(build)).toBe("run-stage");
    expect(build.plan_approval).toEqual({ status: "approved" });
  });

  test("under strict, a plan edited after approval is asked about again", () => {
    const proj = project("strict");
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    interrupt(proj, "the chat compacts");
    writePlan(proj, "- [ ] Step 2: add a fast path\n");
    expect(next(proj).kind).toBe("ask");
    expect(questions(proj)).toMatch(/^\[Answer\]:$/m);
  });

  // A compaction while the build's rules are arriving: the approval still
  // holds, the rules start again from part 1, and nothing is built or handed
  // to a worker until the build step itself arrives.
  test("the chat compacts while the rules arrive: the approval holds, and the build still waits for them", () => {
    const proj = withRulesInParts(project());
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(engineCall(proj, ["next"])).toMatchObject({ kind: "load-steering", part: 1 });
    interrupt(proj, "the chat compacts");
    const again = engineCall(proj, ["next"]);
    expect(again, JSON.stringify(again)).toMatchObject({ kind: "load-steering", part: 1 });
    for (const verb of ["brief", "begin"] as const) {
      const refused = posture(proj, verb, null);
      expect(refused.status).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain("The Code Generation rules are still arriving");
      expect(refused.stdout + refused.stderr).toContain(`continue ${again.receipt}`);
    }
    expect(generationStarted(proj)).toBe(false);
    expect(nextThroughParts(proj).directive.plan_approval).toEqual({ status: "approved" });
    expect(questions(proj)).toMatch(/^\[Answer\]: A\. Approve Plan$/m);
    const brief = posture(proj, "brief", null);
    expect(brief.status, brief.stderr).toBe(0);
    expect(auditText(proj).match(/\*\*Event\*\*: PLAN_APPROVAL_RECORDED/g)).toHaveLength(1);
  });

  test("Request Changes still sends the unchanged plan back for revision", () => {
    const proj = project();
    askFor(proj);
    reply(proj, "rename slugify to toSlug");
    expect(answer(proj, "Request Changes: rename slugify to toSlug").code).toBe(0);
    interrupt(proj, "the chat compacts");
    const revise = next(proj);
    expect(revise.kind, JSON.stringify(revise)).toBe("run-stage");
    expect(revise.plan_approval).toEqual({ status: "revise", feedback: "rename slugify to toSlug" });
  });

  test("'review the plan' still asks again", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    reply(proj, "review the plan first");
        expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    interrupt(proj, "the work is paused");
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  test("an approval for one Unit is not an approval for another", () => {
    const proj = unitProject("unit-2");
    writePlan(proj, "", "unit-2");
    writePlan(proj, "", "unit-3");
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    replyAndRecord(proj, "1", "Approve Plan");
    interrupt(proj, "the chat compacts");
    const route = (unit: string) => routeCodeGenerationPlanApproval(proj, {
      kind: "run-stage", stage: "code-generation", unit,
    } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;
    expect(route("unit-2").plan_approval).toEqual({ status: "approved" });
    expect(route("unit-3")).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  test("one approval for several Units still builds all of them", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "approve all", "Approve all");
    interrupt(pd, "the chat compacts");
    const routed = routeCodeGenerationPlanApproval(pd, { kind: "invoke-swarm", stage: "code-generation", units: GROUP });
    expect((routed as unknown as Emitted).plan_approval).toEqual({ status: "approved" });
  });

  // "Build them one at a time" after one approval for several Units: the
  // switch's state write retires the step the engine issued, not the person's
  // approval, so each Unit is built from its approved plan.
  test("one approval for several Units, then 'build them one at a time': each Unit is built, not asked about again", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "approve all", "Approve all");
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
    reply(pd, "build them one at a time instead");
    for (const setter of [["set-construction-execution", "serial"], ["set-construction-iteration", "unit-major"]]) {
      const set = spawnSync(BUN, [STATE, ...setter, "--project-dir", pd], {
        cwd: pd,
        env: { ...process.env, CLAUDE_PROJECT_DIR: pd, AIDLC_PROJECT_DIR: pd, AIDLC_UNATTENDED: "0" },
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(set.status, `${set.stdout}${set.stderr}`).toBe(0);
    }
    for (const unit of GROUP) {
      const routed = routeCodeGenerationPlanApproval(pd, {
        kind: "run-stage", stage: "code-generation", unit,
      } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;
      expect(routed.plan_approval, JSON.stringify(routed)).toEqual({ status: "approved" });
    }
  });

  // An out-of-date step of another stage (a second checkout whose last step
  // there came before the plan), or a marker naming another piece of work,
  // gives the step no authority of its own: it is read on this work's own
  // record, and this work's recorded approval holds.
  test("an out-of-date step of another stage or another piece of work is not read for the approval", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "approve all", "Approve all");
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
    const file = join(activeDirectiveStorageDir(pd), "active-directive.json");
    const issued = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    const route = (change: Record<string, unknown>) => {
      writeFileSync(file, JSON.stringify({ ...issued, state_sha256: stateDigest("# an earlier state\n"), ...change }));
      return routeCodeGenerationPlanApproval(pd, {
        kind: "run-stage", stage: "code-generation", unit: "alpha",
      } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;
    };
    expect(route({}).plan_approval).toEqual({ status: "approved" });
    expect(route({ stage: "functional-design" }).plan_approval).toEqual({ status: "approved" });
    expect(route({ intent_uuid: "01995000-7a11-7000-8000-00000000ffff" }).plan_approval).toEqual({ status: "approved" });
  });

  // "Review the plan first" is the person's own request, whatever the engine
  // said last: the plan is shown for approval again before anything is built.
  for (const how of INTERRUPTIONS) {
    for (const unit of [null, "unit-2"]) {
      test(`${how}, then 'review the plan first': the plan is asked about again (${unit ?? "no Units"})`, () => {
        const proj = unit ? unitProject(unit) : project();
        writePlan(proj, "", unit);
        expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
        replyAndRecord(proj, "1", "Approve Plan");
        expect(next(proj).plan_approval).toEqual({ status: "approved" });
        interrupt(proj, how);
        reply(proj, "review the plan first");
        expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
        const ask = next(proj);
        expect(ask, JSON.stringify(ask)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
        expect(questions(proj, unit)).toMatch(/^\[Answer\]:$/m);
        replyAndRecord(proj, "1", "Approve Plan");
        expect(next(proj).plan_approval).toEqual({ status: "approved" });
      });
    }
  }

  test("plan approval off, the work is paused, then 'review the plan first': the plan is asked about before more is built", () => {
    const proj = project("relaxed", "off");
    writePlan(proj);
    expect(next(proj).plan_approval).toMatchObject({ status: "approved", skipped: true });
    interrupt(proj, "the work is paused");
    reply(proj, "review the plan first");
        expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  test("a rejected gate after the chat compacts still sends the plan back with the person's words", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    interrupt(proj, "the chat compacts");
    appendAuditEntry("GATE_REJECTED", {
      Stage: "code-generation", "User Input": "Request Changes", Feedback: "log every slug",
    }, proj);
    const revise = next(proj);
    expect(revise.kind, JSON.stringify(revise)).toBe("run-stage");
    expect(revise.plan_approval).toEqual({ status: "revise", feedback: "log every slug" });
  });

  test("a new attempt at the stage after a pause still asks again", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    interrupt(proj, "the work is paused");
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation" }, proj);
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    expect(questions(proj)).toMatch(/^\[Answer\]:$/m);
  });
});

/** The piece of work the active directive belongs to, as the review request records it. */
function markerIntent(pd: string): string {
  const marker = JSON.parse(readFileSync(join(activeDirectiveStorageDir(pd), "active-directive.json"), "utf-8")) as { intent_uuid?: string };
  return marker.intent_uuid ?? "bare-space";
}

describe("one question for several ready Units", () => {
  test("before the question, the batch's plans can be written in the main workspace, and the code waits", () => {
    const pd = swarmFixture(false);
    writeActiveDirectiveMarker(pd, {
      kind: "invoke-swarm", stage: "code-generation", units: GROUP,
      state_sha256: stateDigest(readFileSync(seededStateFile(pd), "utf-8")),
    });
    expect(swarmState(pd).plan_approval.status).toBe("plan");
    for (const unit of GROUP) {
      const written = guardWrite(pd, join(codeGenerationRecordDir(pd, unit), "code-generation-plan.md"));
      expect(written.code, written.stderr).toBe(0);
    }
    // A later Unit's plan is a record of this work too: it passes.
    expect(guardWrite(pd, join(codeGenerationRecordDir(pd, "later"), "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(pd, join(pd, "src", "alpha.ts")).code).toBe(2);
  });

  // With plan approval off the batch builds at once, so its one line names
  // every plan and asks nothing.
  test("with plan approval off, the batch's line names every plan and says they can be gone over at any time", () => {
    const pd = swarmFixture(true, GROUP, "off");
    const routed = swarmState(pd);
    expect(routed.plan_approval.skipped, JSON.stringify(routed)).toBe(true);
    expect(routed.plan_approval.notice).toContain("Plans written: ");
    expect(routed.plan_approval.notice).toContain("Starting code generation now. You can ask me to go over the plans at any time.");
    expect(routed.plan_approval.notice).not.toContain("?");
  });

  test("shows every Unit's summary, and 'approve all' approves each Unit separately", () => {
    const { pd, ask } = groupedProject();
    expect(ask.question).toBe("Approve these 2 code plans?");
    expect(ask.plan_approval.choices).toEqual(["Approve all", "Request Changes", "I'll edit the files"]);
    expect((ask.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(GROUP);
    expect(ask.plan_approval.targets?.[1].summary).toEqual(["Builds: beta"]);
    replyAndRecord(pd, "approve all", "Approve all");
    for (const unit of GROUP) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(true);
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
  });

  // A reply while the person edits several Units' plans can be about some of
  // them ("alpha is finished; you finish beta"), so no answer for all of them is
  // named: the files stay theirs, and Request Changes or Approve Plan for the
  // Units they name is the agent's to record.
  test("edit mode on a grouped question: a reply names no answer for every Unit, and the files stay the person's", () => {
    const { pd } = groupedProject();
    reply(pd, "I'll edit the files");
    const editing = answer(pd, "I'll edit the files");
    expect(editing.code, editing.message).toBe(0);
    reply(pd, "alpha is finished; you finish beta");
    const plan = join(codeGenerationRecordDir(pd, "beta"), "code-generation-plan.md");
    const refused = guardWrite(pd, plan);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("When they say they are done");
    expect(refused.stderr).not.toContain("--checkpoint plan-approval");
    const asked = swarmState(pd);
    expect(asked.plan_approval.editing).toBe(true);
    expect(String(asked.plan_approval.note)).not.toContain("--checkpoint plan-approval");
    for (const unit of GROUP) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(false);
  });

  test("a change naming one Unit: the agent sends only that Unit back and approves the rest", () => {
    const { pd } = groupedProject();
    reply(pd, "change beta: use a lookup table");
    expect(answer(pd, "Request Changes: use a lookup table", ["--units", "beta"]).message).toContain("for alpha too");
    expect(answer(pd, "Approve Plan", ["--units", "alpha"]).message).toContain('Recorded "Approve Plan" for alpha');
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok).toBe(true);
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
    expect(swarmState(pd).plan_approval).toEqual({
      status: "plan",
      units: [{ unit: "beta", status: "revise", feedback: "use a lookup table" }],
    });
  });

  test("a bare \"2\" for a group is the agent's to read: its Request Changes holds until a later reply", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "2", "Request Changes");
    const refused = answer(pd, "Approve all");
    expect(refused.code).not.toBe(0);
    expect(answer(pd, "I'll edit the files").code).not.toBe(0);
    for (const unit of GROUP) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(false);
    reply(pd, "only beta, use a lookup table; alpha is fine");
    expect(answer(pd, "Request Changes", ["--units", "beta"]).code).toBe(0);
    expect(answer(pd, "Approve Plan", ["--units", "alpha"]).code).toBe(0);
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok).toBe(true);
  });

  // A misread in a group is fixed for the one plan it was about: the other
  // plan's approval stands, and nothing is revised that the person approved.
  test("approve alpha, change beta, then 'beta is fine too': the agent approves beta in one step", () => {
    const { pd } = groupedProject();
    reply(pd, "alpha is good; beta, maybe a lookup table?");
    expect(answer(pd, "Request Changes", ["--units", "beta"]).code).toBe(0);
    expect(answer(pd, "Approve Plan", ["--units", "alpha"]).message).toContain('Recorded "Approve Plan" for alpha');
    expect(answer(pd, "Approve Plan", ["--units", "beta"]).message)
      .toContain("has not replied since Request Changes was recorded");
    reply(pd, "no, beta is fine too");
    const corrected = answer(pd, "Approve Plan", ["--units", "beta"]);
    expect(corrected.code, corrected.message).toBe(0);
    expect(corrected.message).toContain("correcting the Request Changes recorded before");
    expect(auditText(pd)).toContain("**Person Reply**: no, beta is fine too");
    for (const unit of GROUP) expect(evaluateCodeGenerationApproval(pd, { unit }).ok).toBe(true);
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
  });

  // The agent's own Request Changes for a plan is not turned into an approval
  // until the person speaks again, even while the question is still open.
  test("a Request Changes recorded for one plan holds until the person replies after it", () => {
    const { pd } = groupedProject();
    reply(pd, "2");
    reply(pd, "beta");
    expect(answer(pd, "Request Changes", ["--units", "beta"]).code).toBe(0);
    const refused = answer(pd, "Approve Plan", ["--units", "beta"]);
    expect(refused.code).not.toBe(0);
    expect(refused.message).toContain("has not replied since Request Changes was recorded");
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(false);
    reply(pd, "actually, beta is fine as it is");
    expect(answer(pd, "Approve Plan", ["--units", "beta"]).code).toBe(0);
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(true);
  });

  test("the plans' files are records and can be written at any point of the question; the code waits", () => {
    const { pd } = groupedProject();
    const file = (unit: string, name: string) => join(codeGenerationRecordDir(pd, unit), name);
    expect(guardWrite(pd, file("alpha", "code-generation-plan.md")).code).toBe(0);
    reply(pd, "2");
    for (const unit of GROUP) expect(guardWrite(pd, file(unit, "code-generation-plan.md")).code).toBe(0);
    reply(pd, "approve alpha; beta, add a test for an empty list, then approve it");
    for (const unit of GROUP) {
      expect(guardWrite(pd, file(unit, "code-generation-plan.md")).code).toBe(0);
      expect(guardWrite(pd, file(unit, "unit-test-instructions.md")).code).toBe(0);
      // An answer the agent writes into the questions file has no receipt.
      expect(guardWrite(pd, file(unit, "code-generation-questions.md")).code).toBe(0);
    }
    expect(guardWrite(pd, file("later", "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(pd, join(pd, "src", "alpha.ts")).code).toBe(2);
    expect(answer(pd, "Approve Plan", ["--units", "alpha"]).code).toBe(0);
    // After alpha's approval its plan file still passes: a plan changed after
    // the approval fails the fingerprint and is asked about again.
    expect(guardWrite(pd, file("alpha", "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(pd, file("beta", "code-generation-plan.md")).code).toBe(0);
    expect(guardWrite(pd, join(pd, "src", "alpha.ts")).code).toBe(2);
  });

  test("a change naming no Unit: the agent asks which, then records it for the one named", () => {
    const { pd } = groupedProject();
    reply(pd, "change the error handling");
    expect(evaluateCodeGenerationApproval(pd, { unit: "alpha" }).ok).toBe(false);
    reply(pd, "alpha");
    answer(pd, "Request Changes", ["--units", "alpha", "--reason", "change the error handling"]);
    answer(pd, "Approve Plan", ["--units", "beta"]);
    expect(evaluateCodeGenerationApproval(pd, { unit: "beta" }).ok).toBe(true);
    expect(swarmState(pd).plan_approval.units).toEqual([
      { unit: "alpha", status: "revise", feedback: "change the error handling" },
    ]);
  });
});

// "Review the plan" is the person's own request, which the agent reads and
// records. It is never also the answer to another open question, it holds for
// every plan in a group until that plan is answered, and it is recorded for the
// whole group or not at all.
describe("'review the plan' next to other questions and for groups", () => {
  // A guard-recovery question for the stage whose only choice is Request
  // Changes: the hook takes a reply that is not the bare pick as what should
  // change, until the agent reads it as something else.
  function guardRecoveryQuestion(proj: string): void {
    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: "guard-recovery", stage: "code-generation",
      remedies: [{ op: "request-changes", action: 'Ask "What should change?"', interaction: "human-input" }],
      state_sha256: stateDigest(readFileSync(seededStateFile(proj), "utf-8")),
    });
  }
  const marker = (proj: string) =>
    JSON.parse(readFileSync(join(seededRecordDir(proj), ".aidlc-engine", "active-directive.json"), "utf-8"));
  const routeStage = (proj: string) => routeCodeGenerationPlanApproval(proj, {
    kind: "run-stage", stage: "code-generation",
  } as Parameters<typeof routeCodeGenerationPlanApproval>[1]) as unknown as Emitted;

  for (const words of ["review the plan first", "review the plan before building"]) {
    test(`'${words}' during a guard-recovery question: the agent's review request answers nothing else`, () => {
      const proj = project();
      askFor(proj);
      replyAndRecord(proj, "1", "Approve Plan");
      expect(next(proj).plan_approval).toEqual({ status: "approved" });
      guardRecoveryQuestion(proj);
      reply(proj, words);
      const said = answer(proj, "Review the plan").message;
      expect(said).toContain("wants to review the plan");
      // The open recovery question keeps that they replied, and no remedy is picked from their words.
      expect(marker(proj).guard_recovery_response?.selected_op ?? null).toBeNull();
      expect(routeStage(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    });
  }

  test("'review the plan before building' during a protected checkpoint question picks nothing there", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    mintProtectedQuestion(proj, { kind: "verification-command", session: SESSION, target: { commandSha256: "a".repeat(64) } });
    reply(proj, "review the plan before building");
    expect(answer(proj, "Review the plan").message).toContain("wants to review the plan");
    expect(readProtectedResponse(proj, SESSION)?.choice).toBeUndefined();
    expect(routeStage(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  // The engine presents Code Generation's completion gate as its own
  // run-stage; the presentation is the stage's latest lifecycle row.
  test("'review the plan' at the stage's completion gate shows the plan now; during the build it asks again", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    appendAuditEntry("STAGE_AWAITING_APPROVAL", { Stage: "code-generation" }, proj);
    reply(proj, "review the plan");
    const atGate = answer(proj, "Review the plan").message;
    expect(atGate).toContain("show them the plan now");
    expect(atGate).toContain("construction/code-generation/code-generation-plan.md");
    expect(atGate).toContain("carry on with this gate");
    expect(atGate).not.toContain("before anything else is built");
    // Sent back at the gate: the plan is asked about before it is rebuilt.
    appendAuditEntry("STAGE_REVISING", { Stage: "code-generation" }, proj);
    reply(proj, "review the plan");
    expect(answer(proj, "Review the plan").message).toContain("shown for approval before anything else is built");
  });

  test("a reply the agent records as the guard-recovery answer stays that answer when it records no review", () => {
    const proj = project();
    askFor(proj);
    replyAndRecord(proj, "1", "Approve Plan");
    expect(next(proj).plan_approval).toEqual({ status: "approved" });
    guardRecoveryQuestion(proj);
    const words = "Request Changes: review the plan's error handling";
    reply(proj, words);
    const recorded = spawnSync(BUN, [
      join(AIDLC_SRC, "tools", "aidlc-log.ts"), "answer", "--stage", "code-generation", "--checkpoint", "guard-recovery",
      "--details", words, "--project-dir", proj,
    ], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
    expect(marker(proj).guard_recovery_response).toMatchObject({ status: "ready", selected_op: "request-changes" });
    expect(routeStage(proj).plan_approval).toEqual({ status: "approved" });
  });

  for (const group of [GROUP, ["alpha", "beta", "gamma"]]) {
    test(`plan approval off: a review asked for during a pause holds for every plan in a group of ${group.length} until each is answered`, () => {
      const pd = swarmFixture(true, group, "off");
      const state = () => stateDigest(readFileSync(seededStateFile(pd), "utf-8"));
      writeActiveDirectiveMarker(pd, { kind: "parked", stage: "code-generation", state_sha256: state() });
      reply(pd, "review the plan first");
      expect(answer(pd, "Review the plan").message).toContain("wants to review the plan");
      writeActiveDirectiveMarker(pd, { kind: "invoke-swarm", stage: "code-generation", units: group, state_sha256: state() });
      const routed = routeCodeGenerationPlanApproval(pd, { kind: "invoke-swarm", stage: "code-generation", units: group });
      expect((routed as unknown as Emitted).kind).toBe("ask");
      writeActiveDirectiveMarker(pd, {
        kind: "ask", stage: "code-generation", ask_type: "plan-approval", units: group, state_sha256: state(),
      });
      publishPlanApprovalAsk(pd, routed as Parameters<typeof publishPlanApprovalAsk>[1]);
      reply(pd, "change beta: use a lookup table");
      expect(answer(pd, "Request Changes: use a lookup table", ["--units", "beta"]).code).toBe(0);
      expect(answer(pd, "Approve Plan", ["--units", group.filter((unit) => unit !== "beta").join(",")]).code).toBe(0);
      const swarm = (units: string[]) => {
        writeActiveDirectiveMarker(pd, { kind: "invoke-swarm", stage: "code-generation", units, state_sha256: state() });
        return routeCodeGenerationPlanApproval(pd, { kind: "invoke-swarm", stage: "code-generation", units }) as unknown as Emitted;
      };
      expect(swarm(group).plan_approval.units).toEqual([
        { unit: "beta", status: "revise", feedback: "use a lookup table" },
      ]);
      // The revised plan is shown before it is built, though plan approval is off.
      const dir = codeGenerationRecordDir(pd, "beta");
      writeFileSync(join(dir, "code-generation-plan.md"),
        readFileSync(join(dir, "code-generation-plan.md"), "utf-8").replace("- [ ] Implement beta", "- [ ] Implement beta with a lookup table"), "utf-8");
      const revised = swarm(group);
      expect(revised.kind, JSON.stringify(revised)).toBe("ask");
      expect((revised.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["beta"]);
    });
  }

  test("a review for a group is recorded for every plan or for none", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "approve all", "Approve all");
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
    // The second plan's request cannot be written.
    const key = createHash("sha256").update(`${markerIntent(pd)}\nunit:beta`, "utf-8").digest("hex").slice(0, 24);
    const blocked = planApprovalRuntimeFile(pd, `review-request-${key}.json`);
    mkdirSync(join(blocked, "occupied"), { recursive: true });
    reply(pd, "review the plan first");
    expect(answer(pd, "Review the plan").message).toContain("could not be recorded");
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
    rmSync(blocked, { recursive: true, force: true });
    expect(answer(pd, "Review the plan").message).toContain("wants to review the plan for alpha and beta");
    expect(swarmState(pd)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
  });

  test("a review is kept per piece of work, and one kept by an earlier release still counts until answered", () => {
    const { pd } = groupedProject();
    replyAndRecord(pd, "approve all", "Approve all");
    const intent = markerIntent(pd);
    // Another piece of work in this checkout asks to review the same plan.
    const other = "01995000-7a11-7000-8000-0000000000aa";
    const otherKey = createHash("sha256").update(`${other}\nunit:beta`, "utf-8").digest("hex").slice(0, 24);
    writeFileSync(planApprovalRuntimeFile(pd, `review-request-${otherKey}.json`),
      `${JSON.stringify({ version: 1, targetId: "unit:beta", intentId: other, requestedAt: new Date().toISOString() })}\n`, "utf-8");
    expect(planApprovalReviewRequested(pd, "unit:beta", intent)).toBe(false);
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
    // A request an earlier release wrote, keyed by the plan alone.
    const legacyKey = createHash("sha256").update("unit:beta", "utf-8").digest("hex").slice(0, 24);
    const legacy = planApprovalRuntimeFile(pd, `review-request-${legacyKey}.json`);
    writeFileSync(legacy,
      `${JSON.stringify({ version: 1, targetId: "unit:beta", intentId: intent, requestedAt: new Date().toISOString() })}\n`, "utf-8");
    expect(planApprovalReviewRequested(pd, "unit:beta", intent)).toBe(true);
    const asked = swarmState(pd);
    expect(asked, JSON.stringify(asked)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    expect((asked.plan_approval.targets ?? []).map((target) => target.unit)).toEqual(["beta"]);
    writeActiveDirectiveMarker(pd, {
      kind: "ask", stage: "code-generation", ask_type: "plan-approval", units: ["beta"],
      state_sha256: stateDigest(readFileSync(seededStateFile(pd), "utf-8")),
    });
    publishPlanApprovalAsk(pd, asked as unknown as Parameters<typeof publishPlanApprovalAsk>[1]);
    replyAndRecord(pd, "1", "Approve Plan");
    expect(existsSync(legacy)).toBe(false);
    expect(planApprovalReviewRequested(pd, "unit:beta", other)).toBe(true);
    expect(swarmState(pd).plan_approval).toEqual({ status: "approved" });
  });
});

// An isolated Code Generation run (`next --stage code-generation --single`)
// while the workflow sits at another stage: every step of its plan names that
// run's own `next`, since a bare `next` routes the main workflow (a live agent
// that followed the plan step was handed Requirements Analysis).
describe("an isolated Code Generation run's plan steps name that run's own next", () => {
  const SINGLE = ["--stage", "code-generation", "--single"];
  const WORKFLOW_NEXT = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
  const OWN = `${WORKFLOW_NEXT} --stage code-generation --single --scope poc`;
  const planStep = (command: string) =>
    `Write this plan and its test instructions (Code Generation Steps 1 and 2), then run \`${command}\`: ` +
    "AI-DLC asks the person to approve the plan itself, never you.";
  // The project's own copy of the harness, as an installed project has it.
  function isolated(): string {
    const proj = project();
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    const stateFile = seededStateFile(proj);
    writeFileSync(stateFile, readFileSync(stateFile, "utf-8")
      .replace(/^- \*\*Current Stage\*\*:.*$/m, "- **Current Stage**: requirements-analysis"), "utf-8");
    reply(proj, "/aidlc --stage code-generation --single");
    return proj;
  }
  // The command the step names, run as printed.
  const own = (proj: string): Emitted => next(proj, OWN.split(" ").slice(WORKFLOW_NEXT.split(" ").length));

  test("the plan step, the question and the build: each names it, and it brings back that run's step", () => {
    const proj = isolated();
    const state = readFileSync(seededStateFile(proj), "utf-8");
    const planning = next(proj, SINGLE);
    expect(planning, JSON.stringify(planning)).toMatchObject({ kind: "run-stage", stage: "code-generation", plan_approval: { status: "plan", next: OWN } });
    expect(planning.plan_note).toBe(planStep(OWN));
    writePlan(proj);
    const asked = own(proj);
    expect(asked, JSON.stringify(asked)).toMatchObject({ kind: "ask", ask_type: "plan-approval", stage: "code-generation", plan_approval: { next: OWN } });
    expect(String(asked.question_note)).toEndWith(`, then run \`${OWN}\`.`);
    expect(String(asked.question_note)).not.toContain(`\`${WORKFLOW_NEXT}\``);
    replyAndRecord(proj, "approve", "Approve Plan");
    expect(own(proj)).toMatchObject({ kind: "run-stage", stage: "code-generation", plan_approval: { status: "approved" } });
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(state);
  });

  test("Request Changes: the revision names it", () => {
    const proj = isolated();
    next(proj, SINGLE);
    writePlan(proj);
    const asked = own(proj);
    expect(asked.ask_type, JSON.stringify(asked)).toBe("plan-approval");
    replyAndRecord(proj, "rename slugify to toSlug", "Request Changes");
    const revising = own(proj);
    expect(revising, JSON.stringify(revising)).toMatchObject({ kind: "run-stage", stage: "code-generation", plan_approval: { status: "revise", next: OWN } });
    expect(revising.plan_note).toBe(
      `The person asked for changes to this plan: revise the plan and its test instructions from their words, then run \`${OWN}\`.`,
    );
  });

  test("the person edits the files: the reply's step names it", () => {
    const proj = isolated();
    next(proj, SINGLE);
    writePlan(proj);
    expect(own(proj).ask_type).toBe("plan-approval");
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    expect(own(proj).plan_approval.editing).toBe(true);
    reply(proj, "you finish it");
    const editing = own(proj);
    expect(editing, JSON.stringify(editing)).toMatchObject({ kind: "ask", plan_approval: { editing: true, next: OWN } });
    expect(String(editing.plan_approval.note)).toEndWith(`Then run \`${OWN}\`.`);
    expect(String(editing.question_note)).not.toContain(`\`${WORKFLOW_NEXT}\``);
  });

  test("the workflow's own plan steps keep the bare next and carry no command of their own", () => {
    const proj = project();
    const planning = next(proj);
    expect(planning.plan_approval).toEqual({ status: "plan" });
    expect(planning.plan_note).toBe(planStep(WORKFLOW_NEXT));
    writePlan(proj);
    const asked = next(proj);
    expect(asked.ask_type).toBe("plan-approval");
    expect(asked.plan_approval).not.toHaveProperty("next");
    expect(String(asked.question_note)).toContain(`or run \`${WORKFLOW_NEXT}\` when it returns none.`);
    expect(String(asked.question_note)).toEndWith(`, then run \`${WORKFLOW_NEXT}\`.`);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    next(proj);
    reply(proj, "you finish it");
    expect(String(next(proj).plan_approval.note)).toEndWith(". Then run next.");
  });
});

// An isolated Code Generation run in a project with no work: its start is in
// the space's own record, and its plan question is the open step there, bound
// to the empty state its step was issued on, so the person's answer records
// (PLAN_APPROVAL_RECORDED beside the start) and the run builds and finishes as
// it does inside work.
describe("an isolated Code Generation run in a project with no work", () => {
  const SINGLE = ["--stage", "code-generation", "--single", "--scope", "enterprise"];
  const OWN_NEXT = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
  const SPACE_RECORD = ["aidlc", "spaces", "default", "intents"];
  const planDir = (proj: string) => join(proj, ...SPACE_RECORD, "construction", "code-generation");
  // A project with code and no work, the harness installed, and the run started.
  function noWork(start = true): string {
    const proj = createOrchestrationTestProject();
    created.push(proj);
    removeWorkspaceRecord(proj);
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "base.ts"), "export const base = true;\n", "utf-8");
    if (start) {
      reply(proj, "/aidlc --stage code-generation --single");
      expect(next(proj, SINGLE).plan_approval?.status).toBe("plan");
    }
    return proj;
  }
  function writeOwnPlan(proj: string, builds = "slugify for titles"): void {
    mkdirSync(planDir(proj), { recursive: true });
    writeFileSync(
      join(planDir(proj), "code-generation-plan.md"),
      `# Code Generation Plan\n\n## Summary\n\n- Builds: ${builds}\n- Touches: src/slugify.ts\n` +
        "- Tests: 3 unit tests\n\n## Steps\n\n- [ ] Step 1: write slugify\n\n" +
        renderTestingContract(resolveTestingPosture(proj)),
      "utf-8",
    );
    writeFileSync(join(planDir(proj), "unit-test-instructions.md"),
      "# Unit Test Instructions\n\nRun `bun test src/slugify.test.ts`.\n", "utf-8");
  }
  function asked(proj: string): Emitted {
    const directive = next(proj, SINGLE);
    expect(directive, JSON.stringify(directive)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    return directive;
  }
  function events(proj: string): string[] {
    const dir = join(proj, ...SPACE_RECORD, "audit");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((name) => readFileSync(join(dir, name), "utf-8").split("\n---\n"))
      .flatMap((block) => /\*\*Event\*\*: (\S+)/.exec(block)?.[1] ?? []);
  }
  function builds(proj: string): void {
    expect(next(proj, SINGLE)).toMatchObject({ kind: "run-stage", stage: "code-generation", plan_approval: { status: "approved" } });
  }
  function finishes(proj: string): void {
    writeFileSync(join(proj, "src", "slugify.ts"), "export const slugify = (s: string) => s;\n", "utf-8");
    const result = spawnSync(BUN, [
      DISPATCHER, "engine", "orchestrate", "report", "--single", "--stage", "code-generation", "--result", "completed",
      "--project-dir", proj,
    ], {
      cwd: proj,
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect((JSON.parse(result.stdout || "{}") as { kind?: string }).kind, result.stdout).toBe("done");
    expect(events(proj).filter((event) => event === "STAGE_COMPLETED")).toHaveLength(1);
    expect(existsSync(join(proj, ...SPACE_RECORD, "aidlc-state.md"))).toBe(false);
    expect(existsSync(join(proj, ...SPACE_RECORD, "intents.json"))).toBe(false);
  }

  test("Approve Plan is recorded beside the run's start, and the run builds and finishes", () => {
    const proj = noWork();
    writeOwnPlan(proj);
    asked(proj);
    expect(existsSync(join(planDir(proj), "code-generation-questions.md"))).toBe(true);
    replyAndRecord(proj, "approve", "Approve Plan");
    expect(events(proj).filter((event) => event === "PLAN_APPROVAL_RECORDED")).toHaveLength(1);
    builds(proj);
    finishes(proj);
  });

  test("Request Changes: the revision names the run's own next, and the revised plan is asked about once", () => {
    const proj = noWork();
    writeOwnPlan(proj);
    asked(proj);
    replyAndRecord(proj, "rename slugify to toSlug", "Request Changes: rename slugify to toSlug");
    expect(next(proj, SINGLE)).toMatchObject({
      kind: "run-stage",
      plan_approval: { status: "revise", feedback: "rename slugify to toSlug", next: `${OWN_NEXT} ${SINGLE.join(" ")}` },
    });
    writeOwnPlan(proj, "toSlug for titles");
    expect(asked(proj).plan_approval.targets?.[0].summary[0]).toBe("Builds: toSlug for titles");
    replyAndRecord(proj, "ok, approve", "Approve Plan");
    builds(proj);
  });

  test("the person edits the files: after done, their approval builds", () => {
    const proj = noWork();
    writeOwnPlan(proj);
    asked(proj);
    replyAndRecord(proj, "I'll edit the files", "I'll edit the files");
    expect(asked(proj).plan_approval.editing).toBe(true);
    writeFileSync(join(planDir(proj), "unit-test-instructions.md"),
      "# Unit Test Instructions\n\nRun `bun test src`.\n", "utf-8");
    replyAndRecord(proj, "done", "Approve Plan");
    builds(proj);
  });

  test("review the plan first, said after approving: the plan is asked about again", () => {
    const proj = noWork();
    writeOwnPlan(proj);
    asked(proj);
    replyAndRecord(proj, "approve", "Approve Plan");
    reply(proj, "wait, review the plan first");
    const review = answer(proj, "Review the plan");
    expect(review.code, review.message).toBe(0);
    asked(proj);
  });

  test("the build's developer is pointed at its plan as it starts, as the step's note says", () => {
    const proj = noWork();
    writeOwnPlan(proj);
    asked(proj);
    replyAndRecord(proj, "approve", "Approve Plan");
    const build = next(proj, SINGLE);
    expect(build.plan_note).toContain("The developer gets the plan and its test instructions from AI-DLC as it starts");
    const start = spawnSync(BUN, [join(proj, ".claude", "hooks", "aidlc-deliver-stage-rules.ts")], {
      cwd: proj,
      input: JSON.stringify({
        hook_event_name: "SubagentStart", agent_id: "agent-1", agent_type: "aidlc-developer-agent", cwd: proj, session_id: SESSION,
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(start.status, start.stderr).toBe(0);
    const context = String((JSON.parse(start.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? "");
    expect(context).toContain("Read your plan `code-generation-plan.md` and its test instructions `unit-test-instructions.md`, " +
      `in \`${[...SPACE_RECORD, "construction", "code-generation"].join("/")}/\``);
  });

  test("with no run open the plan answer is refused as before and records nothing", () => {
    const proj = noWork(false);
    reply(proj, "approve");
    const refused = answer(proj, "Approve Plan");
    expect(refused.code).not.toBe(0);
    expect(events(proj)).not.toContain("PLAN_APPROVAL_RECORDED");
  });
});
