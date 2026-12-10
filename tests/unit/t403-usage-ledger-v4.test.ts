// covers: function:stageVisitKey, function:parseStageVisitKey,
// covers: function:stageVisitNumber, function:stageBucketKey,
// covers: function:stageBucketsForSlug, function:addCreditsToAggregate,
// covers: function:loadLedger, function:updateLedger, function:stageUsageAuditFields,
// covers: function:usageStageFor
//
// t403-usage-ledger-v4 - the v4 usage ledger: stage buckets are keyed per visit
// (`<slug>#<n>`, n counted from the active intent's STAGE_STARTED rows), a v3
// ledger migrates in place instead of being reset, credits ride alongside tokens
// and USD without ever reaching the audit rollup fields, and sub-agent activity
// is recorded per stage visit. Every producer books to the stage usageStageFor
// names, the one rule for which stage the usage is for.
//
// Visits are counted in the audit of the record the session's usage is booked
// to, and only when a fold has something new to book: a fold on every tool call
// with no new bytes must not read the audit at all.
//
// Mechanism: in-process imports of the shipped aidlc-usage.ts over a fixture
// project whose audit shards carry hand-written STAGE_STARTED rows; the audit
// read count comes from the module's _auditVisitReadsForTest seam.

import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  _auditVisitReadsForTest,
  addCreditsToAggregate,
  CURRENT_SCHEMA_VERSION,
  foldTranscriptIntoLedger,
  intentUsageKey,
  ledgerPath,
  loadLedger,
  parseStageVisitKey,
  stageBucketKey,
  stageBucketsForSlug,
  stageUsageAuditFields,
  stageVisitKey,
  stageVisitNumber,
  updateLedger,
  usageStageFor,
  type UsageAggregate,
  type UsageRow,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import {
  createIntent,
  stateDigest,
  writeActiveDirectiveMarker,
  writeSessionBinding,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupTestProject,
  createTestProject,
  DEFAULT_RECORD_DIR,
  intentsDirOf,
  seededAuditShard,
  seededStateFile,
} from "../harness/fixtures.ts";

const projects: string[] = [];
function mkProject(): string {
  const pd = createTestProject();
  projects.push(pd);
  // The audit is read for the intent whose state file exists.
  writeFileSync(seededStateFile(pd), "- **Current Stage**: requirements-analysis\n");
  return pd;
}
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

function seedStageStarted(pd: string, slugs: string[], shard = seededAuditShard(pd)): void {
  mkdirSync(dirname(shard), { recursive: true });
  const blocks = slugs.map((slug, i) => [
    "", "## STAGE_STARTED", `**Timestamp**: 2026-11-17T10:0${i}:00Z`, "**Event**: STAGE_STARTED",
    `**Stage**: ${slug}`, "", "---", "",
  ].join("\n"));
  writeFileSync(shard, blocks.join(""), { flag: "a" });
}

function tokens(input: number) {
  return { input, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 };
}

function row(uuid: string, input: number): UsageRow {
  return {
    uuid, msgId: "", timestamp: "t", model: "opus", isSidechain: false,
    sourceKey: "main", agentId: null, agentType: "main", counts: tokens(input), usd: null,
  };
}

// One assistant call; a shared msgId makes several lines one held-back group.
function callLine(uuid: string, input: number, msgId = ""): string {
  const message: Record<string, unknown> = {
    role: "assistant", model: "opus", usage: { input_tokens: input, output_tokens: 0 },
  };
  if (msgId) message.id = msgId;
  return JSON.stringify({ uuid, timestamp: "t", type: "assistant", message });
}

function writeLedger(pd: string, ledger: unknown): void {
  mkdirSync(dirname(ledgerPath(pd)), { recursive: true });
  writeFileSync(ledgerPath(pd), JSON.stringify(ledger));
}

function bucket(input: number) {
  return {
    totals: { tokens: tokens(input), usd: 0, credits: 0 },
    byModel: {}, byAgent: {}, subAgents: {},
  };
}

describe("t403 - stage visit keys", () => {
  test("stageVisitKey round-trips", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(4);
    expect(stageVisitKey("requirements-analysis", 2)).toBe("requirements-analysis#2");
    expect(parseStageVisitKey(stageVisitKey("requirements-analysis", 2)))
      .toEqual({ slug: "requirements-analysis", visit: 2 });
    expect(parseStageVisitKey("x")).toEqual({ slug: "x", visit: 1 });
  });

  test("visit number counts STAGE_STARTED", () => {
    const pd = mkProject();
    seedStageStarted(pd, ["requirements-analysis", "intent-capture", "requirements-analysis"]);
    expect(stageVisitNumber(pd, "requirements-analysis")).toBe(2);
    expect(stageVisitNumber(pd, "intent-capture")).toBe(1);
    expect(stageVisitNumber(pd, "unknown-stage")).toBe(1);
    expect(stageBucketKey(pd, "requirements-analysis")).toBe("requirements-analysis#2");
    expect(stageBucketKey(pd, null)).toBeNull();
  });

  test("fold writes visit keys", () => {
    const pd = mkProject();
    seedStageStarted(pd, ["requirements-analysis"]);
    updateLedger(pd, [row("u1", 100)], "requirements-analysis");
    const workflow = loadLedger(pd).workflows[intentUsageKey(pd)];
    expect(Object.keys(workflow.byStage)).toEqual(["requirements-analysis#1"]);
    expect(workflow.byStage["requirements-analysis#1"].totals.tokens.input).toBe(100);
  });

  test("stageBucketsForSlug returns every visit of one stage in visit order", () => {
    const agg = {
      totals: bucket(0).totals, byModel: {}, byAgent: {},
      byStage: { "x#2": bucket(50), "y#1": bucket(7), "x#1": bucket(100) },
    } as unknown as UsageAggregate;
    expect(stageBucketsForSlug(agg, "x").map((b) => b.totals.tokens.input)).toEqual([100, 50]);
    expect(stageBucketsForSlug(agg, "z")).toEqual([]);
  });
});

describe("t403 - which stage the usage is for", () => {
  test("the active directive's stage first, then Current Stage, else none", () => {
    const pd = mkProject();
    const state = () => readFileSync(seededStateFile(pd), "utf-8");
    expect(usageStageFor(pd, state())).toBe("requirements-analysis");
    // Under unit-major Current Stage stays on the block's first stage while
    // the engine issued a later one for a Unit.
    writeActiveDirectiveMarker(pd, { kind: "error", stage: "code-generation", message: "stand-in", state_sha256: stateDigest(state()) });
    expect(usageStageFor(pd, state())).toBe("code-generation");
    // A marker for another state is out of date and names nothing.
    writeFileSync(seededStateFile(pd), "- **Current Stage**: nfr-design\n");
    expect(usageStageFor(pd, state())).toBe("nfr-design");
    writeFileSync(seededStateFile(pd), "- **Status**: running\n");
    expect(usageStageFor(pd, state())).toBeNull();
  });

  test("every usage producer asks the one rule", () => {
    const src = (path: string) => readFileSync(join(import.meta.dir, "..", "..", "core", path), "utf-8");
    for (const path of ["hooks/aidlc-fold-usage.ts", "hooks/aidlc-continue-workflow.ts", "tools/aidlc-usage-kiro.ts"]) {
      expect(src(path)).toContain("usageStageFor(");
    }
    expect(src("tools/aidlc-usage-kiro.ts")).not.toContain("readActiveDirectiveMarker");
    expect(src("hooks/aidlc-fold-usage.ts")).not.toContain("readActiveDirectiveMarker");
  });
});

describe("t403 - v3 migration", () => {
  test("v3 ledger migrates without reset", () => {
    const pd = mkProject();
    const v3Bucket = {
      totals: { tokens: tokens(100), usd: 0.5 },
      byModel: { "opus-4-8": { tokens: tokens(100), usd: 0.5 } },
      byAgent: { main: { tokens: tokens(100), usd: 0.5 } },
    };
    writeLedger(pd, {
      schemaVersion: 3,
      cursors: {
        "/t.jsonl": {
          lastUuid: "u", lastTimestamp: "t", byteOffset: 10,
          pending: { byteOffset: 5, messageId: "m", stageSlug: "intent-capture", sessionKey: "s", workflowKey: "w" },
        },
      },
      totals: { tokens: tokens(100), usd: 0.5 },
      byStage: { "intent-capture": v3Bucket },
      byModel: {},
      byAgent: {},
      workflows: {
        w: {
          totals: { tokens: tokens(100), usd: 0.5 },
          byStage: { "intent-capture": v3Bucket },
          byModel: {}, byAgent: {}, sessions: {},
        },
      },
    });
    const ledger = loadLedger(pd);
    expect(ledger.schemaVersion).toBe(4);
    for (const agg of [ledger, ledger.workflows.w]) {
      expect(Object.keys(agg.byStage)).toEqual(["intent-capture#1"]);
      const stage = agg.byStage["intent-capture#1"];
      expect(stage.totals.tokens.input).toBe(100);
      expect(stage.migrated).toBe(true);
      expect(stage.totals.credits).toBe(0);
      expect(stage.byModel["opus-4-8"].credits).toBe(0);
      expect(stage.subAgents).toEqual({});
    }
    expect(ledger.totals.credits).toBe(0);
    expect(ledger.cursors["/t.jsonl"].pending?.stageKey).toBe("intent-capture#1");
  });

  test("a ledger an older release wrote back as v3 keeps its visit keys", () => {
    // A v4 ledger read and written again by a v3 release keeps its `#n` keys
    // under schemaVersion 3, beside the slug keys that release books to.
    const pd = mkProject();
    const v3 = (input: number) => ({
      totals: { tokens: tokens(input), usd: 0 },
      byModel: {},
      byAgent: { main: { tokens: tokens(input), usd: 0 } },
    });
    const byStage = { "intent-capture#1": v3(100), "intent-capture#2": v3(30), "intent-capture": v3(5) };
    writeLedger(pd, {
      schemaVersion: 3,
      cursors: {},
      totals: { tokens: tokens(135), usd: 0 },
      byStage,
      byModel: {},
      byAgent: {},
      workflows: { w: { totals: { tokens: tokens(135), usd: 0 }, byStage, byModel: {}, byAgent: {}, sessions: {} } },
    });
    const ledger = loadLedger(pd);
    for (const agg of [ledger, ledger.workflows.w]) {
      expect(Object.keys(agg.byStage).sort()).toEqual(["intent-capture#1", "intent-capture#2"]);
      expect(agg.byStage["intent-capture#1"].totals.tokens.input).toBe(105);
      expect(agg.byStage["intent-capture#1"].byAgent.main.tokens.input).toBe(105);
      expect(agg.byStage["intent-capture#1"].migrated).toBe(true);
      expect(agg.byStage["intent-capture#2"].totals.tokens.input).toBe(30);
      expect(agg.byStage["intent-capture#2"].migrated).toBeUndefined();
    }
  });

  test("a pre-v3 ledger is still reset", () => {
    const pd = mkProject();
    writeLedger(pd, {
      schemaVersion: 2,
      cursors: {},
      totals: { tokens: tokens(999), usd: 9 },
      byStage: { s: bucket(999) },
      byModel: {}, byAgent: {}, workflows: {},
    });
    const ledger = loadLedger(pd);
    expect(ledger.schemaVersion).toBe(4);
    expect(ledger.totals.tokens.input).toBe(0);
    expect(ledger.byStage).toEqual({});
  });
});

describe("t403 - audit fields and credits", () => {
  function seedVisits(pd: string): void {
    writeLedger(pd, {
      schemaVersion: 4,
      cursors: {},
      totals: bucket(150).totals,
      byStage: {}, byModel: {}, byAgent: {},
      workflows: {
        [intentUsageKey(pd)]: {
          totals: bucket(150).totals,
          byStage: { "x#1": bucket(100), "x#2": bucket(50), "y#1": bucket(7) },
          byModel: {}, byAgent: {}, sessions: {},
        },
      },
    });
  }

  test("audit fields sum visits", () => {
    const pd = mkProject();
    seedVisits(pd);
    expect(stageUsageAuditFields(pd, "x")["Tokens In"]).toBe("150");
    expect(stageUsageAuditFields(pd, "y")["Tokens In"]).toBe("7");
    expect(stageUsageAuditFields(pd, "z")).toEqual({});
  });

  test("credits never in audit fields", () => {
    const pd = mkProject();
    const key = intentUsageKey(pd);
    const ledger = loadLedger(pd);
    ledger.workflows[key] = { totals: bucket(0).totals, byStage: {}, byModel: {}, byAgent: {}, sessions: {} };
    addCreditsToAggregate(ledger.workflows[key], "x#1", "aidlc-product-agent", 3.5, []);
    writeLedger(pd, ledger);
    expect(loadLedger(pd).workflows[key].byStage["x#1"].totals.credits).toBe(3.5);
    const fields = stageUsageAuditFields(pd, "x");
    expect(Object.keys(fields)).not.toContain("Credits");
    expect(Object.keys(fields)).not.toContain("Cost USD");
    // A credits-only stage has no token counts to report, so it adds no fields
    // rather than claiming zero tokens.
    expect(fields).toEqual({});
    // Credits beside real tokens still stay out of every field.
    seedVisits(pd);
    const withTokens = loadLedger(pd);
    addCreditsToAggregate(withTokens.workflows[key], "x#1", "aidlc-product-agent", 3.5, []);
    writeLedger(pd, withTokens);
    const mixed = stageUsageAuditFields(pd, "x");
    expect(mixed["Tokens In"]).toBe("150");
    expect(Object.keys(mixed)).not.toContain("Credits");
    for (const value of Object.values(mixed)) expect(value).not.toContain("3.5");
  });

  test("addCreditsToAggregate books credits and sub-agent activity", () => {
    const agg = {
      totals: bucket(0).totals, byStage: {}, byModel: {}, byAgent: {},
    } as unknown as UsageAggregate;
    addCreditsToAggregate(agg, "x#1", "aidlc-product-agent", 3.5, [
      { name: "reviewer", ms: 1000 },
    ]);
    addCreditsToAggregate(agg, "x#1", "aidlc-product-agent", 1.5, [
      { name: "reviewer", ms: 500 },
      { name: "scout", ms: 20 },
    ]);
    expect(agg.totals.credits).toBe(5);
    expect(agg.byAgent["aidlc-product-agent"].credits).toBe(5);
    const stage = agg.byStage["x#1"];
    expect(stage.totals.credits).toBe(5);
    expect(stage.byAgent["aidlc-product-agent"].credits).toBe(5);
    expect(stage.subAgents).toEqual({
      reviewer: { runs: 2, ms: 1500 },
      scout: { runs: 1, ms: 20 },
    });
    // No stage => the aggregate still carries the credits; no bucket is made.
    addCreditsToAggregate(agg, null, "aidlc-product-agent", 2, []);
    expect(agg.totals.credits).toBe(7);
    expect(Object.keys(agg.byStage)).toEqual(["x#1"]);
  });
});

describe("t403 - which audit numbers the visit, and when", () => {
  test("visits are counted in the session's bound intent, not the default one", () => {
    const pd = mkProject();
    const session = "01995100-0000-7000-8000-000000000403";
    // A second intent becomes the default (active) record; the session stays
    // bound to the fixture's first intent.
    const other = createIntent(pd, "other-work", "default", "feature");
    const otherDir = join(intentsDirOf(pd), other.dirName);
    writeFileSync(join(otherDir, "aidlc-state.md"), "- **Current Stage**: requirements-analysis\n");
    writeSessionBinding(pd, session, "default", DEFAULT_RECORD_DIR, "switch");
    seedStageStarted(pd, ["requirements-analysis", "requirements-analysis"]);
    seedStageStarted(
      pd,
      ["requirements-analysis", "requirements-analysis", "requirements-analysis"],
      join(otherDir, "audit", "other-shard.md"),
    );
    expect(intentUsageKey(pd, session)).not.toBe(`intent:${other.uuid}`);
    expect(stageVisitNumber(pd, "requirements-analysis", session)).toBe(2);
    expect(stageBucketKey(pd, "requirements-analysis", session)).toBe("requirements-analysis#2");
    expect(stageVisitNumber(pd, "requirements-analysis")).toBe(3);
    updateLedger(pd, [row("u1", 100)], "requirements-analysis", { sessionId: session });
    const workflow = loadLedger(pd).workflows[intentUsageKey(pd, session)];
    expect(Object.keys(workflow.byStage)).toEqual(["requirements-analysis#2"]);
  });

  test("a fold reads the audit once when it books, and not at all when it has nothing new", () => {
    const pd = mkProject();
    seedStageStarted(pd, ["requirements-analysis"]);
    const transcript = join(pd, "session.jsonl");
    const line = (uuid: string, input: number) => callLine(uuid, input);
    writeFileSync(transcript, `${line("a", 10)}\n${line("b", 20)}\n`);
    const sub = join(pd, "session", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-x.jsonl"), `${line("c", 5)}\n`);

    let before = _auditVisitReadsForTest();
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "flush-all");
    // Three rows across two files, one audit read.
    expect(_auditVisitReadsForTest() - before).toBe(1);
    const stage = loadLedger(pd).workflows[intentUsageKey(pd)].byStage["requirements-analysis#1"];
    expect(stage.totals.tokens.input).toBe(35);

    before = _auditVisitReadsForTest();
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "flush-all");
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "holdback");
    updateLedger(pd, [], "requirements-analysis");
    expect(_auditVisitReadsForTest() - before).toBe(0);

    // New bytes with no stage book nothing to a stage bucket, so no read either.
    appendFileSync(transcript, `${line("d", 1)}\n`);
    foldTranscriptIntoLedger(pd, transcript, null, "flush-all");
    expect(_auditVisitReadsForTest() - before).toBe(0);
  });

  test("a group held during visit 1 is booked to visit 1 after the stage restarts", () => {
    const pd = mkProject();
    seedStageStarted(pd, ["requirements-analysis"]);
    const transcript = join(pd, "session.jsonl");
    writeFileSync(transcript, `${callLine("a", 40, "m1")}\n`);
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "holdback");
    // The person goes back to the stage before the held call is closed.
    seedStageStarted(pd, ["requirements-analysis"]);
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "flush-all");
    const byStage = loadLedger(pd).workflows[intentUsageKey(pd)].byStage;
    expect(Object.keys(byStage)).toEqual(["requirements-analysis#1"]);
    expect(byStage["requirements-analysis#1"].totals.tokens.input).toBe(40);
  });

  test("a group held with no stage stays out of every stage when it folds", () => {
    const pd = mkProject();
    const transcript = join(pd, "session.jsonl");
    writeFileSync(transcript, `${callLine("a", 40, "m1")}\n`);
    foldTranscriptIntoLedger(pd, transcript, null, "holdback");
    foldTranscriptIntoLedger(pd, transcript, "requirements-analysis", "flush-all");
    const workflow = loadLedger(pd).workflows[intentUsageKey(pd)];
    expect([workflow.totals.tokens.input, Object.keys(workflow.byStage)]).toEqual([40, []]);
  });
});
