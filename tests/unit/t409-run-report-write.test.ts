// covers: function:preRecordUsage, function:collectRunReportInput, function:writeRunReport, function:writeRunReportSafely, subcommand:aidlc-run-report:generate, subcommand:aidlc-state:advance
//
// t409-run-report-write - the run report writes itself. A stage advance leaves
// <record>/run-report.md current, summed from every clone's committed usage
// share, so a fresh clone with no ledger still reports the run's history. A
// report that cannot be written is a `run-report` drop and never changes the
// advance's exit code, output or state. With usage tracking off the report is
// still written, without cost columns. The usage shares and each clone's own
// report (<record>/run-report/<clone-id>.md, which shows that clone's share
// alone) are committed: no shipped .gitignore ignores them. The whole-run
// run-report.md is local, and every shipped .gitignore ignores it. A clone
// with no usage of its own writes no report of its own, and a failure writing
// one report never stops the other. A chat's first turn runs before the record
// it creates exists, so that usage is booked under the no-record key; the
// report leaves it out of its figures and says how much in one note, only for
// the chat that created this record and only for that chat's own usage.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  activeSpace,
  ensureCloneId,
  getField,
  hooksHealthDir,
  loadStageGraph,
  writeUnitScopeStamp,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { writeUsageShare } from "../../dist/claude/.claude/tools/aidlc-usage-share.ts";
import {
  intentUsageKey,
  ledgerPath,
  loadLedger,
  preRecordUsage,
  updateLedger,
  writeCurrentTranscriptPath,
  type UsageRow,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import { writeSessionBinding } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { readStageQuestionCounts, readStoryFigures, writeRunReport } from "../../dist/claude/.claude/tools/aidlc-run-report.ts";
import { cleanupTestProject, createTestProject, DEFAULT_RECORD_DIR, REPO_ROOT, seededStateFile } from "../harness/fixtures.ts";

const TOOLS_DIR = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools");
const STAGE = "intent-capture";
const STAGE_NAME = loadStageGraph().find((s) => s.slug === STAGE)!.name;
// The completed stage's By stage row: one visit, approved.
const APPROVED_ROW = `| ${STAGE_NAME} | aidlc-product-agent | 1 | approved |`;
const projects: string[] = [];
const savedKill = process.env.AIDLC_DISABLE_USAGE_TRACKING;
const savedHarness = { name: process.env.AIDLC_HARNESS_NAME, dir: process.env.AIDLC_HARNESS_DIR };
afterEach(() => {
  for (const [key, value] of [["AIDLC_HARNESS_NAME", savedHarness.name], ["AIDLC_HARNESS_DIR", savedHarness.dir]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (projects.length) cleanupTestProject(projects.pop());
  if (savedKill === undefined) delete process.env.AIDLC_DISABLE_USAGE_TRACKING;
  else process.env.AIDLC_DISABLE_USAGE_TRACKING = savedKill;
});

type Run = (tool: string, args: string[]) => ReturnType<typeof spawnSync> & { stdout: string };

function runner(pd: string, extraEnv: Record<string, string> = {}): Run {
  return (tool, args) =>
    spawnSync(process.execPath, [join(TOOLS_DIR, tool), ...args, "--project-dir", pd], {
      cwd: pd,
      encoding: "utf-8",
      // These tests are about the report an advance writes, so the stage's
      // own gates (its questions and summary, its full output set) are off.
      env: {
        ...process.env,
        AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
        AIDLC_SKIP_ARTIFACT_GUARD: "1",
        AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
        ...extraEnv,
      },
    }) as ReturnType<typeof spawnSync> & { stdout: string };
}

function intentsDir(pd: string): string {
  return join(pd, "aidlc", "spaces", "default", "intents");
}

function recordOf(pd: string): string {
  return join(intentsDir(pd), readFileSync(join(intentsDir(pd), "active-intent"), "utf-8").trim());
}

function started(extraEnv: Record<string, string> = {}): { pd: string; run: Run } {
  const pd = createTestProject();
  projects.push(pd);
  const run = runner(pd, extraEnv);
  expect(run("aidlc-utility.ts", ["intent-create", "--scope", "feature"]).status).toBe(0);
  return { pd, run };
}

// Stages with a required review cannot advance until a READY verdict is recorded.
function reviewReady(pd: string, run: Run, stage: string, artifactName: string): void {
  const reviewer = "aidlc-product-lead-agent";
  const args = ["review", "--stage", stage, "--reviewer", reviewer, "--iteration", "1"];
  const dir = join(recordOf(pd), "ideation", stage);
  mkdirSync(dir, { recursive: true });
  const artifact = join(dir, artifactName);
  writeFileSync(artifact, `# ${artifactName}\n`);
  expect(run("aidlc-log.ts", args).status).toBe(0);
  writeFileSync(
    artifact,
    `# ${artifactName}\n\n## Review\n\n**Verdict:** READY\n` +
      `**Reviewer:** ${reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`,
  );
  expect(run("aidlc-log.ts", [...args, "--verdict", "READY"]).status).toBe(0);
}

function advanceFirstStage(pd: string, run: Run) {
  reviewReady(pd, run, STAGE, "intent-statement.md");
  return run("aidlc-state.ts", ["advance", STAGE]);
}

function credits(n: number) {
  const totals = { tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }, usd: 0, credits: n };
  return {
    totals,
    byModel: {},
    byAgent: { "aidlc-product-agent": totals },
    byStage: { [`${STAGE}#1`]: { totals, byModel: {}, byAgent: { "aidlc-product-agent": totals }, subAgents: {} } },
  };
}

// What another clone committed for this run: its share, keyed by the run's
// workflow key.
function otherCloneShare(pd: string, amount: number, harnesses?: string[]): void {
  const dir = join(recordOf(pd), "usage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "otherclone0001.json"),
    `${JSON.stringify({ schemaVersion: 1, workflowKey: intentUsageKey(pd), ...(harnesses ? { harnesses } : {}), usage: credits(amount) }, null, 2)}\n`,
  );
}

function stateField(pd: string, field: string): string | null {
  return getField(readFileSync(join(recordOf(pd), "aidlc-state.md"), "utf-8"), field);
}

describe("t409 - run report write", () => {
  test("advance writes report", () => {
    const { pd, run } = started();
    const r = advanceFirstStage(pd, run);
    expect(r.status).toBe(0);
    // The advance's output stays the one JSON line it always was.
    expect(JSON.parse(r.stdout.trim()).completed).toBe(STAGE);
    const path = join(recordOf(pd), "run-report.md");
    expect(existsSync(path)).toBe(true);
    const report = readFileSync(path, "utf-8");
    expect(report).toContain("# Run report — ");
    expect(report).toContain(APPROVED_ROW);
    expect(report).toContain("Scope: feature");
    expect(report).toContain("Status: running");
    expect(report).not.toContain(pd);
  });

  test("fresh clone keeps history", () => {
    const { pd, run } = started();
    otherCloneShare(pd, 12.5);
    const r = run("aidlc-run-report.ts", ["generate"]);
    expect(r.status).toBe(0);
    const path = join(recordOf(pd), "run-report.md");
    expect(r.stdout.trim()).toBe(path);
    expect(readFileSync(path, "utf-8")).toContain("Cost: 12.5 credits");
    // No local ledger, so this clone has no share of its own to add.
    expect(readdirSync(join(recordOf(pd), "usage"))).toEqual(["otherclone0001.json"]);
  });

  test("the header names the harness the shares recorded, whichever harness writes the report", () => {
    const { pd } = started();
    otherCloneShare(pd, 4, ["Kiro"]);
    const path = join(recordOf(pd), "run-report.md");
    const bytes: string[] = [];
    for (const name of ["claude", "kiro-ide", "kiro"]) {
      rmSync(path, { force: true });
      expect(runner(pd, { AIDLC_HARNESS_NAME: name })("aidlc-run-report.ts", ["generate"]).status).toBe(0);
      bytes.push(readFileSync(path, "utf-8"));
    }
    expect(bytes[0]).toContain("Harness: Kiro ·");
    expect(bytes[0]).not.toContain("Kiro CLI V2");
    expect(new Set(bytes).size).toBe(1);
  });

  test("an unchanged report is not rewritten", () => {
    const { pd } = started();
    otherCloneShare(pd, 3);
    const path = writeRunReport(pd);
    expect(path).toBe(join(recordOf(pd), "run-report.md"));
    const before = statSync(path as string).mtimeMs;
    expect(writeRunReport(pd)).toBeNull();
    expect(statSync(path as string).mtimeMs).toBe(before);
    const cli = runner(pd)("aidlc-run-report.ts", ["generate"]);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toBe("");
  });

  test("report failure never blocks advance", () => {
    const { pd, run } = started();
    mkdirSync(join(recordOf(pd), "run-report.md"));
    const r = advanceFirstStage(pd, run);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim()).completed).toBe(STAGE);
    expect(stateField(pd, "Last Completed Stage")).toBe(STAGE);
    expect(stateField(pd, "Current Stage")).not.toBe(STAGE);
    const drops = join(hooksHealthDir(pd), "run-report.drops");
    expect(existsSync(drops)).toBe(true);
    expect(readFileSync(drops, "utf-8")).not.toBe("");
  });

  test("kill switch keeps output side", () => {
    const { pd, run } = started({ AIDLC_DISABLE_USAGE_TRACKING: "1" });
    otherCloneShare(pd, 12.5);
    expect(advanceFirstStage(pd, run).status).toBe(0);
    const report = readFileSync(join(recordOf(pd), "run-report.md"), "utf-8");
    expect(report).toContain("Cost: no usage recorded");
    expect(report).toContain(APPROVED_ROW);
    for (const column of ["Credits", "USD", "Tokens in/out", "Cost (first visit)"]) {
      expect(report).not.toContain(`| ${column} |`);
    }
    expect(readdirSync(join(recordOf(pd), "usage"))).toEqual(["otherclone0001.json"]);
  });

  test("each host's report and the usage shares are committed; the whole-run report is ignored", () => {
    const harnesses = readdirSync(join(REPO_ROOT, "harness")).filter((h) =>
      existsSync(join(REPO_ROOT, "harness", h, "dot-gitignore"))
    );
    expect(harnesses.length).toBeGreaterThan(0);
    const record = "aidlc/spaces/default/intents/some-work-0a1b2c3d";
    const expected: Record<string, number> = {
      [`${record}/run-report/fixturecloneid01.md`]: 1,
      [`${record}/usage/fixturecloneid01.json`]: 1,
      // git check-ignore exits 0 when the path is ignored, 1 when it is not.
      [`${record}/run-report.md`]: 0,
    };
    for (const h of harnesses) {
      const dir = mkdtempSync(join(tmpdir(), `t409-${h}-`));
      projects.push(dir);
      expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
      writeFileSync(join(dir, ".gitignore"), readFileSync(join(REPO_ROOT, "harness", h, "dot-gitignore")));
      for (const [path, status] of Object.entries(expected)) {
        const r = spawnSync("git", ["check-ignore", "--no-index", "-q", path], { cwd: dir });
        expect({ harness: h, path, status: r.status }).toEqual({ harness: h, path, status });
      }
    }
  });

  test("this clone's own report shows its share alone, and the whole run sums every share", () => {
    const { pd } = started();
    otherCloneShare(pd, 12.5, ["Kiro"]);
    const key = intentUsageKey(pd);
    const own = credits(2);
    mkdirSync(dirname(ledgerPath(pd)), { recursive: true });
    writeFileSync(ledgerPath(pd), JSON.stringify({
      schemaVersion: 4, cursors: {}, ...own, workflows: { [key]: { ...own, sessions: {} } },
    }));
    const r = runner(pd, { AIDLC_HARNESS_NAME: "kiro-ide" })("aidlc-run-report.ts", ["generate"]);
    expect(r.status).toBe(0);
    expect(readFileSync(join(recordOf(pd), "run-report.md"), "utf-8")).toContain("Cost: 14.5 credits");
    const clone = ensureCloneId(pd);
    const mine = readFileSync(join(recordOf(pd), "run-report", `${clone}.md`), "utf-8");
    expect(mine).toContain("· this host's share");
    expect(mine).toContain("Cost: 2.0 credits");
    expect(mine).toContain("Harness: Kiro ·");
    expect(mine).toContain(`| ${STAGE_NAME} | aidlc-product-agent | 1 |`);
    expect(mine).not.toContain("Ratios:");
    expect(readdirSync(join(recordOf(pd), "run-report"))).toEqual([`${clone}.md`]);
  });

  test("a clone with no share of its own writes no report of its own", () => {
    const { pd } = started();
    otherCloneShare(pd, 3);
    expect(runner(pd)("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    expect(existsSync(join(recordOf(pd), "run-report.md"))).toBe(true);
    expect(existsSync(join(recordOf(pd), "run-report"))).toBe(false);
  });

  test("a Kiro CLI (V2) share with nothing booked writes no report of its own; the whole-run report keeps the note", () => {
    const { pd } = started();
    process.env.AIDLC_HARNESS_NAME = "kiro";
    process.env.AIDLC_HARNESS_DIR = ".kiro";
    mkdirSync(join(pd, ".kiro", "agents"), { recursive: true });
    writeFileSync(join(pd, ".kiro", "agents", "aidlc.json"), "{}\n");
    // A chat for which Kiro wrote no v3 chat record is Kiro CLI's V2 engine.
    expect(writeUsageShare(pd, undefined, "t409-chat-with-no-v3-record", { evenIfEmpty: true })).toBe("written");
    writeRunReport(pd);
    expect(existsSync(join(recordOf(pd), "run-report"))).toBe(false);
    expect(readFileSync(join(recordOf(pd), "run-report.md"), "utf-8")).toContain("No credit data for Kiro CLI V2 sessions.");
  });

  test("a whole-run report that cannot be written still leaves this clone's own report", () => {
    const { pd } = started();
    ownLedger(pd, 2);
    mkdirSync(join(recordOf(pd), "run-report.md"));
    expect(() => writeRunReport(pd)).not.toThrow();
    expect(readFileSync(join(recordOf(pd), "run-report", `${ensureCloneId(pd)}.md`), "utf-8")).toContain("Cost: 2.0 credits");
    expect(readFileSync(join(hooksHealthDir(pd), "run-report.drops"), "utf-8")).not.toBe("");
  });

  test("a clone's own report that cannot be written still leaves the whole-run report", () => {
    const { pd } = started();
    ownLedger(pd, 2);
    mkdirSync(join(recordOf(pd), "run-report", `${ensureCloneId(pd)}.md`), { recursive: true });
    expect(writeRunReport(pd)).toBe(join(recordOf(pd), "run-report.md"));
    expect(readFileSync(join(recordOf(pd), "run-report.md"), "utf-8")).toContain("Cost: 2.0 credits");
    expect(readFileSync(join(hooksHealthDir(pd), "run-report.drops"), "utf-8")).not.toBe("");
  });

  test("in a team Unit's checkout this clone's own report is named for the Unit and shows the Unit's share", () => {
    const { pd } = started();
    otherCloneShare(pd, 12.5);
    const statePath = join(recordOf(pd), "aidlc-state.md");
    writeFileSync(statePath, `${readFileSync(statePath, "utf-8")}\n- **Unit Ownership**: team\n`);
    const key = intentUsageKey(pd);
    writeUnitScopeStamp(pd, {
      version: 1, space: activeSpace(pd), intent_uuid: key.slice("intent:".length),
      intent_id8: key.slice("intent:".length, "intent:".length + 8), unit: "alpha", owner: "team-a",
      generation: 1, nonce: "n409", claim_ref: "refs/heads/aidlc-claim/alpha", claim_oid: "0".repeat(40),
      claimed_from_oid: "0".repeat(40), integration_ref: "refs/heads/main", gate_rhythm: "per-stage",
    });
    ownLedger(pd, 2);
    expect(runner(pd)("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    const clone = ensureCloneId(pd);
    expect(readdirSync(join(recordOf(pd), "run-report"))).toEqual([`${clone}-alpha.md`]);
    const mine = readFileSync(join(recordOf(pd), "run-report", `${clone}-alpha.md`), "utf-8");
    expect(mine).toContain("· this host's share of Unit alpha");
    expect(mine).toContain("Cost: 2.0 credits");
    expect(readdirSync(join(recordOf(pd), "usage")).sort()).toEqual([`${clone}-alpha.json`, "otherclone0001.json"]);
    expect(readFileSync(join(recordOf(pd), "run-report.md"), "utf-8")).toContain("Cost: 14.5 credits");
  });
});

// This clone's ledger, holding `amount` credits for the run.
function ownLedger(pd: string, amount: number): void {
  const own = credits(amount);
  mkdirSync(dirname(ledgerPath(pd)), { recursive: true });
  writeFileSync(ledgerPath(pd), JSON.stringify({
    schemaVersion: 4, cursors: {}, ...own, workflows: { [intentUsageKey(pd)]: { ...own, sessions: {} } },
  }));
}

const CHAT = "01995100-0000-7000-8000-000000000409";
const OTHER_CHAT = "01995100-0000-7000-8000-000000000410";
const NO_RECORD = "record:default/legacy";

// A main-thread call of `input` tokens, priced at a dollar per thousand.
function opusRow(uuid: string, input: number): UsageRow {
  return {
    uuid, msgId: "", timestamp: "t", model: "claude-opus-4-8", isSidechain: false, sourceKey: `main-${uuid}`, agentId: null,
    agentType: "main", counts: { input, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }, usd: input / 1000,
  };
}

// The fixture's record, bound to CHAT with `source`; CHAT booked `early` input
// tokens before the record existed and 1000 after.
function chatRun(source: "create" | "switch", early = 400, sessionKey = `session:${CHAT}`): string {
  const pd = createTestProject();
  projects.push(pd);
  writeFileSync(seededStateFile(pd), "- **Current Stage**: intent-capture\n");
  if (early > 0) updateLedger(pd, [opusRow("kickoff", early)], null, { sessionKey, workflowKey: NO_RECORD });
  writeSessionBinding(pd, CHAT, "default", DEFAULT_RECORD_DIR, source);
  updateLedger(pd, [opusRow("work", 1000)], null, { sessionId: CHAT, sessionKey });
  return pd;
}

function reportOf(pd: string): string {
  writeRunReport(pd, CHAT);
  return readFileSync(join(intentsDir(pd), DEFAULT_RECORD_DIR, "run-report.md"), "utf-8");
}

const earlyUsd = (pd: string, sessionKey = `session:${CHAT}`): number =>
  loadLedger(pd).workflows[NO_RECORD].sessions[sessionKey].totals.usd;

describe("t409 - usage from before the record existed", () => {
  test("the chat that created the record has its earlier usage named in one note, not in the figures", () => {
    const pd = chatRun("create");
    const before = earlyUsd(pd);
    expect(before).toBeGreaterThan(0);
    const out = reportOf(pd);
    expect(out).toContain(
      `- $${before.toFixed(2)} of this chat's usage came before the run's record existed and is not in the figures above.`,
    );
    const run = loadLedger(pd).workflows[intentUsageKey(pd, CHAT)];
    expect(out).toContain(`Cost: $${run.totals.usd.toFixed(2)} `);
    // Nothing is moved: the ledger keeps each part where it was booked.
    expect(earlyUsd(pd)).toBe(before);
    expect(preRecordUsage(pd, CHAT)?.usd).toBe(before);
  });

  test("a chat known by its transcript is matched through its own transcript pointer", () => {
    const transcript = `/tmp/projects/x/${CHAT}.jsonl`;
    const pd = chatRun("create", 400, `transcript:${transcript}`);
    expect(preRecordUsage(pd, CHAT)).toBeNull();
    writeCurrentTranscriptPath(pd, CHAT, transcript);
    expect(preRecordUsage(pd, CHAT)?.usd).toBe(earlyUsd(pd, `transcript:${transcript}`));
  });

  test("a chat that joined the record, rather than created it, has no note", () => {
    const pd = chatRun("switch");
    expect(preRecordUsage(pd, CHAT)).toBeNull();
    expect(reportOf(pd)).not.toContain("before the run's record existed");
  });

  test("another chat's usage with no record is never counted", () => {
    const pd = chatRun("create");
    updateLedger(pd, [opusRow("elsewhere", 5000)], null, { sessionKey: `session:${OTHER_CHAT}`, workflowKey: NO_RECORD });
    expect(preRecordUsage(pd, CHAT)?.usd).toBe(earlyUsd(pd));
  });

  test("with no earlier usage, or an unreadable ledger, there is no note", () => {
    const pd = chatRun("create", 0);
    expect(preRecordUsage(pd, CHAT)).toBeNull();
    expect(reportOf(pd)).not.toContain("before the run's record existed");
    writeFileSync(ledgerPath(pd), "{not json");
    expect(preRecordUsage(pd, CHAT)).toBeNull();
  });
});

const CODE_GENERATION = { slug: "code-generation", phase: "construction" };

// A questions file with two questions, one answered.
const TWO_QUESTIONS = "# Questions\n\n## Q1. A?\n\n[Answer]: A\n\n## Q2. B?\n\n[Answer]: \n";

function questionsFile(pd: string, folder: string[], name: string, body = TWO_QUESTIONS): string {
  const dir = join(recordOf(pd), ...folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

describe("t409 - questions files", () => {
  test("reads each stage's questions file into the report", () => {
    const { pd, run } = started();
    questionsFile(pd, ["ideation", STAGE], `${STAGE}-questions.md`);
    expect(run("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    const report = readFileSync(join(recordOf(pd), "run-report.md"), "utf-8");
    expect(report).toContain(", 2 questions");
    expect(report).toContain("| Questions |");
    expect(report).toMatch(new RegExp(`\\| ${STAGE_NAME} \\|.*\\| 2 \\|\\n`));
    expect(report).not.toContain("A?");
  });

  test("sums a stage's questions across Units", () => {
    const { pd } = started();
    for (const unit of ["unit-a", "unit-b"]) {
      questionsFile(pd, ["construction", unit, "code-generation"], "code-generation-questions.md");
    }
    expect(readStageQuestionCounts(recordOf(pd), [CODE_GENERATION])).toEqual({ "code-generation": 4 });
  });

  test("skips files it cannot place or read", () => {
    const { pd } = started();
    const real = questionsFile(pd, ["ideation", "elsewhere"], "not-a-stage-questions.md");
    questionsFile(pd, ["ideation", "feasibility"], "feasibility-questions.md", `${TWO_QUESTIONS}${"x".repeat(2 * 1024 * 1024)}`);
    questionsFile(pd, ["ideation", "scope-definition"], "scope-definition-questions.md", "# Questions\n\nNone.\n");
    if (process.platform !== "win32") {
      mkdirSync(join(recordOf(pd), "ideation", STAGE), { recursive: true });
      symlinkSync(real, join(recordOf(pd), "ideation", STAGE, `${STAGE}-questions.md`));
    }
    const stages = [STAGE, "feasibility", "scope-definition"].map((slug) => ({ slug, phase: "ideation" }));
    expect(readStageQuestionCounts(recordOf(pd), stages)).toEqual({});
  });

  test("a record folder that is missing gives no counts and does not throw", () => {
    const { pd } = started();
    expect(readStageQuestionCounts(join(pd, "nowhere"), [{ slug: STAGE, phase: "ideation" }])).toEqual({});
  });

  test("counts a stage's own file only, not a copy kept elsewhere in the record", () => {
    const { pd } = started();
    questionsFile(pd, ["ideation", STAGE], `${STAGE}-questions.md`);
    for (const folder of [["archive", `2026-12-02-${STAGE}`], [".aidlc-engine"], ["run-report"], ["ideation", "elsewhere"], ["inception", STAGE]]) {
      questionsFile(pd, folder, `${STAGE}-questions.md`);
    }
    questionsFile(pd, ["archive", "unit-a", "code-generation"], "code-generation-questions.md");
    expect(readStageQuestionCounts(recordOf(pd), [{ slug: STAGE, phase: "ideation" }, CODE_GENERATION])).toEqual({ [STAGE]: 2 });
  });

  test("an approval of a Unit's code plan is not a question", () => {
    const { pd } = started();
    const approval = "# Code Generation\n\n## Plan Approval\n\nApprove the plan?\n\n[Answer]: Approve Plan\n";
    questionsFile(pd, ["construction", "unit-a", "code-generation"], "code-generation-questions.md", approval);
    questionsFile(pd, ["construction", "unit-b", "code-generation"], "code-generation-questions.md", `${TWO_QUESTIONS}\n${approval}`);
    expect(readStageQuestionCounts(recordOf(pd), [CODE_GENERATION])).toEqual({ "code-generation": 2 });
  });
});

const STORIES_MD = [
  "# User Stories",
  "",
  "**Granularity:** fine",
  "",
  "## US1.1 Sign in",
  "- AC1.1.1 one",
  "- AC1.1.2 two",
  "- AC1.1.3 three",
  "## US1.2 Sign out",
  "- AC1.2.1 one",
  "## US2.1 Export",
  "",
].join("\n");

function storiesPath(pd: string): string {
  const dir = join(recordOf(pd), "inception", "user-stories");
  mkdirSync(dir, { recursive: true });
  return join(dir, "stories.md");
}

describe("t409 - stories.md", () => {
  test("reads the run's stories into the report", () => {
    const { pd, run } = started();
    writeFileSync(storiesPath(pd), STORIES_MD);
    expect(run("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    const report = readFileSync(join(recordOf(pd), "run-report.md"), "utf-8");
    expect(report).toContain("## User stories");
    expect(report).toContain("| fine | 3 | 2 | 1.3 (0–3) |");
    expect(report).not.toContain("Sign in");
  });

  test("no stories.md gives null and no section", () => {
    const { pd, run } = started();
    expect(readStoryFigures(recordOf(pd))).toBeNull();
    expect(run("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    expect(readFileSync(join(recordOf(pd), "run-report.md"), "utf-8")).not.toContain("## User stories");
  });

  test("a stories.md that cannot be read gives null and the report is still written", () => {
    const { pd, run } = started();
    mkdirSync(storiesPath(pd), { recursive: true });
    expect(readStoryFigures(recordOf(pd))).toBeNull();
    expect(run("aidlc-run-report.ts", ["generate"]).status).toBe(0);
    expect(existsSync(join(recordOf(pd), "run-report.md"))).toBe(true);
  });
});
