// covers: function:readKiroUsage, function:recordKiroTurnOwner, function:foldKiroSession, function:foldTrackedKiroSessions, function:kiroChatRecordSession, function:kiroAgentKey, function:withLedger, function:sessionUsageOutsideWorkflow
//
// t406-usage-kiro - Kiro writes each turn's credits in its own chat record
// (~/.kiro/sessions/<workspace>/<session>/messages.jsonl). The reader emits a
// turn once its usage_summary line is complete, the fold books it to the stage
// that was current when the turn ended (the owner recorded at Stop), and a
// refold books nothing twice. A chat the ledger already follows is caught up
// without a hook of its own (foldTrackedKiroSessions), for the last turn of a
// chat Kiro stopped mid-turn; a chat written to in the last few minutes is
// left to its own hooks unless it is the calling chat. Kiro's home is the test's own HOME, so the
// session-level calls run in a child process that starts with it.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { intentUsageKey, ledgerPath, loadLedger } from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import { KIRO_CHAT_QUIET_MS, KIRO_OWNERS_KEPT, kiroAgentKey, readKiroUsage } from "../../dist/claude/.claude/tools/aidlc-usage-kiro.ts";
import { hooksHealthDir, writeSessionBinding } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject, seededStateFile } from "../harness/fixtures.ts";

const FIXTURE = resolve(import.meta.dir, "..", "fixtures", "kiro-usage", "messages.jsonl");
const MODULE = resolve(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-usage-kiro.ts");
const SESSION = "kiro-session-1";
const A = "requirements-analysis";
const B = "units-generation";
const C = "code-generation";

const projects: string[] = [];
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});

const fixtureLines = readFileSync(FIXTURE, "utf-8").split("\n").filter(Boolean);
// The first turn whole (rows up to its turn_end) and the second turn's rows.
const rowOf = (type: string, from = 0) => fixtureLines.findIndex((l, i) => i >= from && l.includes(`"type":"${type}"`));
const TURN_1_END = rowOf("turn_end");
const TURN_2_SUMMARY_AT = rowOf("usage_summary", TURN_1_END);
const TURN_1 = fixtureLines.slice(0, TURN_1_END + 1);
const TURN_1_SUMMARY = fixtureLines[rowOf("usage_summary")];
const TURN_2_OPEN = fixtureLines.slice(TURN_1_END + 1, TURN_2_SUMMARY_AT);
const TURN_2_SUMMARY = fixtureLines[TURN_2_SUMMARY_AT];
const TURN_2_END = fixtureLines[TURN_2_SUMMARY_AT + 1];

type Setup = { pd: string; home: string; record: string };

function setup(stage: string, lines: string[] | null = fixtureLines): Setup {
  const pd = createTestProject();
  projects.push(pd);
  setStage(pd, stage);
  const home = join(pd, "home");
  const dir = join(home, ".kiro", "sessions", "workspace-placeholder", SESSION);
  mkdirSync(dir, { recursive: true });
  const record = join(dir, "messages.jsonl");
  if (lines !== null) writeFileSync(record, lines.map((l) => `${l}\n`).join(""));
  return { pd, home, record };
}

function setStage(pd: string, stage: string): void {
  writeFileSync(seededStateFile(pd), `- **Current Stage**: ${stage}\n`);
}

// Runs one session-level call in a child whose HOME is the test's.
function call(s: Setup, fn: "foldKiroSession" | "recordKiroTurnOwner", env: Record<string, string> = {}): unknown {
  const code = `const m = await import(${JSON.stringify(MODULE)});\n` +
    `console.log(JSON.stringify(m.${fn}(${JSON.stringify(s.pd)}, ${JSON.stringify(SESSION)}) ?? null));`;
  const r = spawnSync(process.execPath, ["-e", code], {
    cwd: s.pd,
    encoding: "utf-8",
    env: { ...process.env, HOME: s.home, USERPROFILE: s.home, ...env },
  });
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "null");
}

// The catch-up over every chat the ledger follows, in a child whose HOME is the test's.
function catchUp(s: Setup, env: Record<string, string> = {}, callingSession?: string): number {
  const args = [s.pd, ...(callingSession === undefined ? [] : [callingSession])].map((a) => JSON.stringify(a)).join(", ");
  const code = `const m = await import(${JSON.stringify(MODULE)});\n` +
    `console.log(JSON.stringify(m.foldTrackedKiroSessions(${args})));`;
  const r = spawnSync(process.execPath, ["-e", code], {
    cwd: s.pd,
    encoding: "utf-8",
    env: { ...process.env, HOME: s.home, USERPROFILE: s.home, ...env },
  });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "null");
}

// The chat record last written `ms` ago, as a chat Kiro stopped that long ago.
function writtenAgo(s: Setup, ms: number): void {
  const at = (Date.now() - ms) / 1000;
  utimesSync(s.record, at, at);
}

function kiroUsageDrops(pd: string): string {
  const path = join(hooksHealthDir(pd), "kiro-usage.drops");
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

function session(pd: string) {
  return loadLedger(pd).workflows[intentUsageKey(pd)]?.sessions[`kiro:${SESSION}`];
}

describe("t406 - Kiro usage", () => {
  test("reads credits per turn", () => {
    const { turns, nextOffset, lastTurnStarted } = readKiroUsage(FIXTURE, 0);
    expect(turns.map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);
    expect(turns[0].credits).toBeCloseTo(6.04, 10);
    expect(turns[1].credits).toBeCloseTo(4.31, 10);
    expect(turns[0].endedAt).toBe("2026-01-01T10:00:30.000Z");
    expect(turns[0].subAgents).toEqual([{ name: "placeholder-agent-a", ms: 12_500, id: "sub-1" }]);
    expect(turns[1].subAgents).toEqual([{ name: "placeholder-agent-b", ms: 3_250, id: "sub-2" }]);
    expect(nextOffset).toBe(statSync(FIXTURE).size);
    expect(lastTurnStarted).toBe("turn-2");
  });

  test("Kiro's generic wrapper around each delegation is not a sub-agent", () => {
    // Kiro writes a `sub-agent` row (a tool-call id for its session) around the
    // named sub-agent each delegation runs; only the named one is a sub-agent.
    expect(readFileSync(FIXTURE, "utf-8")).toContain('"subAgentName":"sub-agent"');
    const { turns } = readKiroUsage(FIXTURE, 0);
    expect(turns.flatMap((t) => t.subAgents.map((a) => a.name))).not.toContain("sub-agent");
  });

  test("rows with missing or renamed fields are skipped", () => {
    const s = setup(A, [
      "not json",
      JSON.stringify({ id: "x", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ id: "x", timestamp: "2026-01-01T00:00:00.000Z", payload: { type: "usage_summary", turnId: "t-x" } }),
      JSON.stringify({ id: "x", timestamp: "2026-01-01T00:00:00.000Z", payload: { type: "usage_summary", turnId: "t-y", promptTurnSummaries: [{ unit: "token", usage: 9 }, { unit: "credit", usage: "1" }, { unit: "credit", usage: 1.5 }] } }),
    ]);
    const { turns } = readKiroUsage(s.record, 0);
    expect(turns.map((t) => [t.turnId, t.credits])).toEqual([["t-y", 1.5]]);
    expect(readKiroUsage(join(s.home, "absent.jsonl"), 0)).toEqual({
      turns: [],
      nextOffset: 0,
      readTo: 0,
      examinedTo: 0,
      lastTurnStarted: null,
    });
  });

  test("partial last line is held", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    const half = TURN_2_SUMMARY.slice(0, 40);
    appendFileSync(s.record, half);
    const first = readKiroUsage(s.record, 0);
    expect(first.turns.map((t) => t.turnId)).toEqual(["turn-1"]);
    expect(first.nextOffset).toBeLessThanOrEqual(statSync(s.record).size - half.length);
    expect(first.lastTurnStarted).toBe("turn-2");
    appendFileSync(s.record, `${TURN_2_SUMMARY.slice(40)}\n`);
    const second = readKiroUsage(s.record, first.nextOffset);
    expect(second.turns.map((t) => t.turnId)).toEqual(["turn-2"]);
    expect(second.turns[0].credits).toBeCloseTo(4.31, 10);
    // The second turn's sub-agent opened before the first read stopped.
    expect(second.turns[0].subAgents).toEqual([{ name: "placeholder-agent-b", ms: 3_250, id: "sub-2" }]);
  });

  test("refold is idempotent", () => {
    const s = setup(A);
    expect(call(s, "foldKiroSession")).toBeCloseTo(10.35, 10);
    const before = readFileSync(ledgerPath(s.pd), "utf-8");
    expect(call(s, "foldKiroSession")).toBe(0);
    expect(session(s.pd)?.totals.credits).toBeCloseTo(10.35, 10);
    expect(JSON.parse(readFileSync(ledgerPath(s.pd), "utf-8")).workflows).toEqual(JSON.parse(before).workflows);
  });

  test("a summary for another turn while one is open folds once", () => {
    // turn-1's summary arrives after turn-2 has started.
    const turn1Summary = TURN_1_SUMMARY;
    const s = setup(A, [...TURN_1.slice(0, 6), ...TURN_2_OPEN, turn1Summary]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    expect(call(s, "foldKiroSession")).toBe(0);
    expect(session(s.pd)?.totals.credits).toBeCloseTo(6.04, 10);
    // turn-2 still folds whole once its own summary comes.
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    expect(call(s, "foldKiroSession")).toBeCloseTo(4.31, 10);
    expect(call(s, "foldKiroSession")).toBe(0);
    const agg = session(s.pd);
    expect(agg?.totals.credits).toBeCloseTo(10.35, 10);
    expect(agg?.byStage[`${A}#1`]?.subAgents["placeholder-agent-b"]).toEqual({ runs: 1, ms: 3_250 });
  });

  test("a late summary after the next turn's own summary folds once", () => {
    const turn1Summary = TURN_1_SUMMARY;
    const s = setup(A, [...TURN_1.slice(0, 6), ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBe(0);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n${turn1Summary}\n`);
    expect(call(s, "foldKiroSession")).toBeCloseTo(10.35, 10);
    expect(call(s, "foldKiroSession")).toBe(0);
    expect(session(s.pd)?.totals.credits).toBeCloseTo(10.35, 10);
  });

  test("turn charged to stage at stop (turn end)", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n${TURN_2_END}\n`);
    setStage(s.pd, B);
    call(s, "recordKiroTurnOwner");
    setStage(s.pd, A);
    expect(call(s, "foldKiroSession")).toBeCloseTo(4.31, 10);
    const agg = session(s.pd);
    expect(agg?.byStage[`${B}#1`]?.totals.credits).toBeCloseTo(4.31, 10);
    expect(agg?.byStage[`${B}#1`]?.byAgent[kiroAgentKey(B)]?.credits).toBeCloseTo(4.31, 10);
    expect(agg?.byStage[`${B}#1`]?.subAgents).toEqual({ "placeholder-agent-b": { runs: 1, ms: 3_250 } });
    expect(agg?.byStage[`${A}#1`]?.totals.credits).toBeCloseTo(6.04, 10);
    // The owner is used once and then removed.
    const cursor = loadLedger(s.pd).cursors[s.record];
    expect(cursor?.kiroOwners?.["turn-2"]).toBeUndefined();
  });

  test("owner survives late summary", () => {
    const s = setup(B, [...TURN_1, ...TURN_2_OPEN]);
    call(s, "foldKiroSession");
    call(s, "recordKiroTurnOwner");
    expect(loadLedger(s.pd).cursors[s.record]?.kiroOwners?.["turn-2"]).toEqual({
      stageKey: `${B}#1`,
      workflowKey: intentUsageKey(s.pd),
      agentKey: kiroAgentKey(B),
      recordedAt: expect.any(String),
    });
    setStage(s.pd, C);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    expect(call(s, "foldKiroSession")).toBeCloseTo(4.31, 10);
    const agg = session(s.pd);
    expect(agg?.byStage[`${B}#1`]?.totals.credits).toBeCloseTo(6.04 + 4.31, 10);
    expect(agg?.byStage[`${C}#1`]).toBeUndefined();
  });

  test("unowned turn falls back to current stage", () => {
    const s = setup(C);
    const traceDir = join(s.pd, "trace");
    expect(call(s, "foldKiroSession", { AIDLC_HOOK_TRACE_DIR: traceDir })).toBeCloseTo(10.35, 10);
    const agg = session(s.pd);
    expect(agg?.byStage[`${C}#1`]?.totals.credits).toBeCloseTo(10.35, 10);
    expect(agg?.byAgent[kiroAgentKey(C)]?.credits).toBeCloseTo(10.35, 10);
    expect(loadLedger(s.pd).workflows[intentUsageKey(s.pd)]?.totals.credits).toBeCloseTo(10.35, 10);
    const trace = readdirSync(traceDir).map((n) => readFileSync(join(traceDir, n), "utf-8")).join("");
    expect(trace).toContain("kiro-unowned-turn");
  });

  test("a session that left the workflow folds nothing into it", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    writeSessionBinding(s.pd, SESSION, "default", null, "archive");
    call(s, "recordKiroTurnOwner");
    expect(call(s, "foldKiroSession")).toBe(0);
    expect(session(s.pd)).toBeUndefined();
    expect(loadLedger(s.pd).totals.credits).toBe(0);
    const cursor = loadLedger(s.pd).cursors[s.record];
    expect(cursor?.kiroOwners).toBeUndefined();
    // The bytes are passed over, so a later fold does not book them either.
    expect(cursor?.byteOffset).toBeGreaterThan(0);
  });

  test("only the most recent owners are kept", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    call(s, "foldKiroSession");
    const ledger = JSON.parse(readFileSync(ledgerPath(s.pd), "utf-8"));
    const stale: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) {
      stale[`stale-${i}`] = {
        stageKey: null,
        workflowKey: "w",
        agentKey: "conductor",
        recordedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      };
    }
    ledger.cursors[s.record].kiroOwners = stale;
    writeFileSync(ledgerPath(s.pd), JSON.stringify(ledger));
    call(s, "recordKiroTurnOwner");
    const owners = loadLedger(s.pd).cursors[s.record]?.kiroOwners ?? {};
    expect(Object.keys(owners).length).toBe(KIRO_OWNERS_KEPT);
    expect(owners["turn-2"]).toBeDefined();
    expect(owners["stale-10"]).toBeUndefined();
    expect(owners["stale-11"]).toBeDefined();
    expect(owners["stale-59"]).toBeDefined();
  });

  test("no file / kill switch", () => {
    const missing = setup(A, null);
    expect(call(missing, "foldKiroSession")).toBe(0);
    call(missing, "recordKiroTurnOwner");
    expect(existsSync(ledgerPath(missing.pd))).toBe(false);

    const off = setup(A);
    const env = { AIDLC_DISABLE_USAGE_TRACKING: "1" };
    call(off, "recordKiroTurnOwner", env);
    expect(call(off, "foldKiroSession", env)).toBe(0);
    expect(existsSync(ledgerPath(off.pd))).toBe(false);
  });

  test("a tracked chat's last turn, written after its last hook, is caught up once", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    call(s, "recordKiroTurnOwner");
    // Kiro writes the summary, then stops the chat: no hook of it runs again.
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n${TURN_2_END}\n`);
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    setStage(s.pd, B);
    expect(catchUp(s)).toBeCloseTo(4.31, 10);
    expect(catchUp(s)).toBe(0);
    const agg = session(s.pd);
    expect(agg?.totals.credits).toBeCloseTo(10.35, 10);
    // The owner recorded at the chat's last Stop still decides the stage.
    expect(agg?.byStage[`${A}#1`]?.totals.credits).toBeCloseTo(10.35, 10);
    expect(agg?.byStage[`${A}#1`]?.subAgents["placeholder-agent-b"]).toEqual({ runs: 1, ms: 3_250 });
  });

  test("an unowned late turn falls back to the stage current at the catch-up", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    setStage(s.pd, B);
    const traceDir = join(s.pd, "trace");
    expect(catchUp(s, { AIDLC_HOOK_TRACE_DIR: traceDir })).toBeCloseTo(4.31, 10);
    expect(session(s.pd)?.byStage[`${B}#1`]?.totals.credits).toBeCloseTo(4.31, 10);
    const trace = readdirSync(traceDir).map((n) => readFileSync(join(traceDir, n), "utf-8")).join("");
    expect(trace).toContain("kiro-unowned-turn");
  });

  test("a chat written to in the last few minutes is left to its own hooks, and caught up once quiet", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, 0);
    const bytes = readFileSync(ledgerPath(s.pd), "utf-8");
    expect(catchUp(s, {}, "kiro-session-other")).toBe(0);
    expect(catchUp(s)).toBe(0);
    expect(readFileSync(ledgerPath(s.pd), "utf-8")).toBe(bytes);
    writtenAgo(s, KIRO_CHAT_QUIET_MS - 30_000);
    expect(catchUp(s)).toBe(0);
    writtenAgo(s, KIRO_CHAT_QUIET_MS + 30_000);
    expect(catchUp(s, {}, "kiro-session-other")).toBeCloseTo(4.31, 10);
    expect(catchUp(s)).toBe(0);
    expect(session(s.pd)?.totals.credits).toBeCloseTo(10.35, 10);
  });

  test("a record ending in half a line is read once, and not again until it grows", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    // Kiro stopped part way through writing the summary line.
    appendFileSync(s.record, TURN_2_SUMMARY.slice(0, 40));
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    expect(catchUp(s)).toBe(0);
    expect(loadLedger(s.pd).cursors[s.record]?.kiroSeenSize).toBe(statSync(s.record).size);
    const bytes = readFileSync(ledgerPath(s.pd), "utf-8");
    const mtime = statSync(ledgerPath(s.pd)).mtimeMs;
    expect(catchUp(s)).toBe(0);
    expect(readFileSync(ledgerPath(s.pd), "utf-8")).toBe(bytes);
    expect(statSync(ledgerPath(s.pd)).mtimeMs).toBe(mtime);
    appendFileSync(s.record, `${TURN_2_SUMMARY.slice(40)}\n`);
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    expect(catchUp(s)).toBeCloseTo(4.31, 10);
  });

  test("a record whose time is ahead of the clock counts as quiet", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, -60 * 60_000);
    expect(catchUp(s, {}, "kiro-session-other")).toBeCloseTo(4.31, 10);
  });

  test("the calling chat's own record is caught up however recently it was written", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, 0);
    expect(catchUp(s, {}, SESSION)).toBeCloseTo(4.31, 10);
    expect(catchUp(s, {}, SESSION)).toBe(0);
  });

  test("a tracked chat with no new bytes is not read and leaves the ledger as it is", () => {
    const s = setup(A);
    expect(call(s, "foldKiroSession")).toBeCloseTo(10.35, 10);
    const bytes = readFileSync(ledgerPath(s.pd), "utf-8");
    const mtime = statSync(ledgerPath(s.pd)).mtimeMs;
    expect(catchUp(s)).toBe(0);
    expect(readFileSync(ledgerPath(s.pd), "utf-8")).toBe(bytes);
    expect(statSync(ledgerPath(s.pd)).mtimeMs).toBe(mtime);
  });

  test("a tracked chat outside the workflow is not caught up into it", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    writeSessionBinding(s.pd, SESSION, "default", null, "archive");
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    expect(catchUp(s)).toBe(0);
    expect(session(s.pd)?.totals.credits).toBeCloseTo(6.04, 10);
    expect(loadLedger(s.pd).totals.credits).toBeCloseTo(6.04, 10);
  });

  test("a tracked chat record that is gone or unreadable is skipped", () => {
    const gone = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(gone, "foldKiroSession")).toBeCloseTo(6.04, 10);
    rmSync(gone.record);
    expect(catchUp(gone)).toBe(0);
    expect(kiroUsageDrops(gone.pd)).toBe("");

    const unreadable = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(unreadable, "foldKiroSession")).toBeCloseTo(6.04, 10);
    rmSync(unreadable.record);
    // A folder where the record was: it stats, and reads as nothing.
    mkdirSync(join(unreadable.record, "placeholder-a", "placeholder-b"), { recursive: true });
    expect(catchUp(unreadable)).toBe(0);
    expect(loadLedger(unreadable.pd).totals.credits).toBeCloseTo(6.04, 10);
  });

  test("a cursor that is not a Kiro chat record is not read as one", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    const ledger = JSON.parse(readFileSync(ledgerPath(s.pd), "utf-8"));
    const elsewhere = join(s.pd, "elsewhere", SESSION, "messages.jsonl");
    mkdirSync(join(s.pd, "elsewhere", SESSION), { recursive: true });
    writeFileSync(elsewhere, fixtureLines.map((l) => `${l}\n`).join(""));
    ledger.cursors[elsewhere] = { lastUuid: "", lastTimestamp: "", byteOffset: 0 };
    writeFileSync(ledgerPath(s.pd), JSON.stringify(ledger));
    expect(catchUp(s)).toBe(0);
  });

  test("the catch-up is off with usage tracking", () => {
    const s = setup(A, [...TURN_1, ...TURN_2_OPEN]);
    expect(call(s, "foldKiroSession")).toBeCloseTo(6.04, 10);
    appendFileSync(s.record, `${TURN_2_SUMMARY}\n`);
    writtenAgo(s, 2 * KIRO_CHAT_QUIET_MS);
    const bytes = readFileSync(ledgerPath(s.pd), "utf-8");
    expect(catchUp(s, { AIDLC_DISABLE_USAGE_TRACKING: "1" })).toBe(0);
    expect(readFileSync(ledgerPath(s.pd), "utf-8")).toBe(bytes);
  });

  test("kiroAgentKey is the stage lead, else the conductor", () => {
    expect(kiroAgentKey(B)).toBe("aidlc-architect-agent");
    expect(kiroAgentKey(null)).toBe("conductor");
    expect(kiroAgentKey("no-such-stage")).toBe("conductor");
  });
});
