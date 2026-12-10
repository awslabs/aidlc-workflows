// covers: function:writeUsageShare, function:readRunUsage, function:readRunShares, function:usageHarnessLabel, function:mergeAggregates, function:usageShareDir, function:runCostStem
//
// t405-usage-share - each machine mirrors its slice of a run into a committed
// <record>/usage/<clone-id>.json so the run's cost survives a fresh clone.
// A share carries only the aggregate (no sessions, cursors, user, host or
// transcript path), serializes byte-for-byte the same for the same ledger, and
// is never overwritten with smaller numbers. It names the harness that ran
// (its host's label), so the report says what ran, not what is installed. In
// a team Unit's checkout the share is <clone-id>-<unit>.json and holds what
// the clone's other shares do not, so the sum of every share counts each
// usage once.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import {
  intentUsageKey,
  ledgerPath,
  loadLedger,
  updateLedger,
  type UsageAggregate,
  type UsageRow,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import {
  activeSpace,
  createIntent,
  ensureCloneId,
  hooksHealthDir,
  unitScopePath,
  writeSessionBinding,
  writeUnitScopeStamp,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  mergeAggregates,
  readRunShares,
  readRunUsage,
  runCostStem,
  usageHarnessLabel,
  usageShareDir,
  writeUsageShare,
} from "../../dist/claude/.claude/tools/aidlc-usage-share.ts";
import { cleanupTestProject, createTestProject, DEFAULT_RECORD_DIR, intentsDirOf, seededStateFile, setupIntegrationProject } from "../harness/fixtures.ts";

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

function tokens(input: number) {
  return { input, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 };
}
function agg(input: number, usd = 0): UsageAggregate {
  const totals = { tokens: tokens(input), usd, credits: 0 };
  return {
    totals,
    byModel: { opus: totals },
    byAgent: { main: totals },
    byStage: {
      "build#1": { totals, byModel: {}, byAgent: {}, subAgents: { x: { runs: 1, ms: 5 } } },
    },
  };
}
function seed(pd: string, aggregate: UsageAggregate): void {
  const key = intentUsageKey(pd);
  mkdirSync(dirname(ledgerPath(pd)), { recursive: true });
  writeFileSync(ledgerPath(pd), JSON.stringify({
    schemaVersion: 4,
    cursors: { "transcript:/home/someone/x.jsonl": { byteOffset: 1 } },
    ...agg(0),
    workflows: { [key]: { ...aggregate, sessions: { "transcript:/home/someone/x.jsonl": aggregate } } },
  }));
}
function mk(): string {
  const pd = createTestProject();
  projects.push(pd);
  // The active record resolves once its state file exists.
  writeFileSync(seededStateFile(pd), "- **Current Stage**: requirements-analysis\n");
  return pd;
}
function sharePath(pd: string): string {
  return join(usageShareDir(pd) as string, `${ensureCloneId(pd)}.json`);
}
function dropsFile(pd: string): string {
  const dir = hooksHealthDir(pd);
  return join(dir, "usage-share.drops");
}

describe("t405 - usage share", () => {
  test("writes clone share", () => {
    const pd = mk();
    seed(pd, agg(100, 1.5));
    expect(writeUsageShare(pd)).toBe("written");
    const text = readFileSync(sharePath(pd), "utf-8");
    const share = JSON.parse(text);
    expect(share.schemaVersion).toBe(1);
    expect(share.workflowKey).toBe(intentUsageKey(pd));
    expect(share.usage.totals.tokens.input).toBe(100);
    expect(share.usage.sessions).toBeUndefined();
    expect(text).not.toContain(os.userInfo().username);
    expect(text).not.toContain(os.hostname());
    expect(text).not.toContain("transcript:");
    expect(text).not.toContain("cursors");
    expect(loadLedger(pd).workflows[intentUsageKey(pd)]).toBeDefined();
  });

  test("deterministic bytes", () => {
    const pd = mk();
    seed(pd, agg(100));
    expect(writeUsageShare(pd)).toBe("written");
    const first = readFileSync(sharePath(pd));
    expect(writeUsageShare(pd)).toBe("unchanged");
    expect(readFileSync(sharePath(pd)).equals(first)).toBe(true);
    expect(first.toString().endsWith("}\n")).toBe(true);
  });

  test("never lowers an existing share", () => {
    const pd = mk();
    seed(pd, agg(100, 2));
    writeUsageShare(pd);
    const before = readFileSync(sharePath(pd));
    seed(pd, agg(60, 2));
    expect(writeUsageShare(pd)).toBe("kept-larger");
    expect(readFileSync(sharePath(pd)).equals(before)).toBe(true);
    expect(existsSync(dropsFile(pd))).toBe(true);
    // A usd-only drop also counts as smaller.
    seed(pd, agg(100, 1));
    expect(writeUsageShare(pd)).toBe("kept-larger");
    // Larger numbers replace it.
    seed(pd, agg(150, 3));
    expect(writeUsageShare(pd)).toBe("written");
  });

  test("sums all clones", () => {
    const pd = mk();
    const dir = usageShareDir(pd) as string;
    mkdirSync(dir, { recursive: true });
    const key = intentUsageKey(pd);
    const put = (name: string, workflowKey: string, input: number) =>
      writeFileSync(join(dir, name), JSON.stringify({ schemaVersion: 1, workflowKey, usage: agg(input) }));
    put("a.json", key, 100);
    put("b.json", key, 40);
    put("c.json", "other-key", 999);
    writeFileSync(join(dir, "bad.json"), "{nope");
    writeFileSync(join(dir, "old.json"), JSON.stringify({ schemaVersion: 9, workflowKey: key, usage: agg(7) }));
    const sum = readRunUsage(pd);
    expect(sum.totals.tokens.input).toBe(140);
    expect(sum.byStage["build#1"].subAgents.x.runs).toBe(2);
    expect(readdirSync(dir).length).toBe(5);
  });

  test("mergeAggregates keeps migrated", () => {
    const a = agg(1);
    const b = agg(2);
    b.byStage["build#1"].migrated = true;
    expect(mergeAggregates(a, b).byStage["build#1"].migrated).toBe(true);
    expect(mergeAggregates(a, agg(2)).byStage["build#1"].migrated).toBeUndefined();
  });

  test("skips a share with a missing token field or a bucket without byModel", () => {
    const pd = mk();
    const dir = usageShareDir(pd) as string;
    mkdirSync(dir, { recursive: true });
    const key = intentUsageKey(pd);
    const put = (name: string, usage: unknown) =>
      writeFileSync(join(dir, name), JSON.stringify({ schemaVersion: 1, workflowKey: key, usage }));
    put("good.json", agg(10));
    const noField = agg(500);
    delete (noField.totals.tokens as Partial<typeof noField.totals.tokens>).cacheRead;
    put("nofield.json", noField);
    const noByModel = agg(700) as unknown as { byStage: Record<string, Record<string, unknown>> };
    delete noByModel.byStage["build#1"].byModel;
    put("nobymodel.json", noByModel);
    const sum = readRunUsage(pd);
    expect(sum.totals.tokens.input).toBe(10);
    expect(Number.isFinite(sum.totals.usd)).toBe(true);
  });

  test("a session bound to another intent writes and reads that intent's record", () => {
    const pd = mk();
    const session = "s405-bound";
    const other = createIntent(pd, "other-work", "default", "feature");
    const otherDir = join(intentsDirOf(pd), other.dirName);
    writeFileSync(join(otherDir, "aidlc-state.md"), "- **Current Stage**: requirements-analysis\n");
    writeSessionBinding(pd, session, "default", other.dirName, "switch");
    const callRow: UsageRow = {
      uuid: "u1", msgId: "", timestamp: "t", model: "opus", isSidechain: false,
      sourceKey: "main", agentId: null, agentType: "main", counts: tokens(77), usd: null,
    };
    updateLedger(pd, [callRow], null, { sessionId: session });
    expect(writeUsageShare(pd, undefined, session)).toBe("written");
    const files = readdirSync(join(otherDir, "usage"));
    expect(files).toEqual([`${ensureCloneId(pd)}.json`]);
    expect(existsSync(join(intentsDirOf(pd), DEFAULT_RECORD_DIR, "usage"))).toBe(false);
    expect(readRunUsage(pd, session).totals.tokens.input).toBe(77);
    writeSessionBinding(pd, "s405-home", "default", DEFAULT_RECORD_DIR, "switch");
    expect(readRunUsage(pd, "s405-home").totals.tokens.input).toBe(0);
  });

  test("kill switch", () => {
    const pd = mk();
    seed(pd, agg(100));
    process.env.AIDLC_DISABLE_USAGE_TRACKING = "1";
    expect(writeUsageShare(pd)).toBe("skipped");
    expect(existsSync(sharePath(pd))).toBe(false);
  });

  test("skips without an aggregate", () => {
    const pd = mk();
    expect(writeUsageShare(pd)).toBe("skipped");
  });
});

describe("t405 - Stop turn-end flush", () => {
  test("leaves a share file and the run report, and keeps the hook's output as it was", () => {
    const pd = setupIntegrationProject({ withState: "state-mid-inception.md", stripEnvScope: true });
    projects.push(pd);
    const transcript = join(pd, "transcript.jsonl");
    const call = {
      uuid: "u1", timestamp: "2026-11-17T10:00:00Z", type: "assistant",
      message: { id: "m1", role: "assistant", model: "claude-opus-4-5", usage: { input_tokens: 123, output_tokens: 4 }, content: [{ type: "text", text: "done" }] },
    };
    writeFileSync(transcript, `${JSON.stringify(call)}\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: pd, AIDLC_PROJECT_DIR: pd, AIDLC_HARNESS_NAME: "claude" };
    delete env.AIDLC_DISABLE_USAGE_TRACKING;
    const result = spawnSync(process.execPath, [join(pd, ".claude", "tools", "aidlc.ts"), "engine", "hook", "continue-workflow"], {
      cwd: pd, encoding: "utf-8", env,
      input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false, session_id: "s405", transcript_path: transcript }),
    });
    expect(result.status, result.stderr).toBe(0);
    const dir = usageShareDir(pd) as string;
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files.length).toBe(1);
    const share = JSON.parse(readFileSync(join(dir, files[0]), "utf-8"));
    expect(share.usage.totals.tokens.input).toBe(123);
    expect(JSON.stringify(share)).not.toContain(transcript);
    // The turn's tokens reach the report too, without a word on the hook's output.
    const report = join(dirname(dir), "run-report.md");
    expect(existsSync(report)).toBe(true);
    expect(readFileSync(report, "utf-8")).toContain("(tokens 123 / 4)");
    const quiet = spawnSync(process.execPath, [join(pd, ".claude", "tools", "aidlc.ts"), "engine", "hook", "continue-workflow"], {
      cwd: pd, encoding: "utf-8", env: { ...env, AIDLC_DISABLE_USAGE_TRACKING: "1" },
      input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false, session_id: "s405", transcript_path: transcript }),
    });
    expect({ status: quiet.status, stdout: quiet.stdout }).toEqual({ status: result.status, stdout: result.stdout });
  });
});

describe("t405 - fold-usage hook write path", () => {
  function foldHook(pd: string, event: string, command: string) {
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: pd, AIDLC_PROJECT_DIR: pd, AIDLC_HARNESS_NAME: "claude" };
    delete env.AIDLC_DISABLE_USAGE_TRACKING;
    const transcript = join(pd, `transcript-${event}.jsonl`);
    const call = {
      uuid: "f1", timestamp: "2026-11-17T10:00:00Z", type: "assistant",
      message: { id: "mf1", role: "assistant", model: "claude-opus-4-5", usage: { input_tokens: 55, output_tokens: 1 }, content: [{ type: "text", text: "x" }] },
    };
    writeFileSync(transcript, `${JSON.stringify(call)}\n`);
    return spawnSync(process.execPath, [join(pd, ".claude", "tools", "aidlc.ts"), "engine", "hook", "fold-usage"], {
      cwd: pd, encoding: "utf-8", env,
      input: JSON.stringify({
        hook_event_name: event, session_id: "s405f", transcript_path: transcript,
        tool_name: "Bash", tool_input: { command },
      }),
    });
  }
  function shareFiles(pd: string): string[] {
    const dir = usageShareDir(pd) as string;
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  test("a lifecycle-boundary PreToolUse leaves a share and prints nothing", () => {
    const pd = setupIntegrationProject({ withState: "state-mid-inception.md", stripEnvScope: true });
    projects.push(pd);
    const result = foldHook(pd, "PreToolUse", "bun .claude/tools/aidlc-orchestrate.ts report --stage x");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(shareFiles(pd).length).toBe(1);
  });

  test("a normal PreToolUse folds but writes no share", () => {
    const pd = setupIntegrationProject({ withState: "state-mid-inception.md", stripEnvScope: true });
    projects.push(pd);
    const result = foldHook(pd, "PreToolUse", "ls");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(Object.keys(loadLedger(pd).workflows).length).toBe(1);
    expect(shareFiles(pd).length).toBe(0);
  });
});

describe("t405 - the harness a share names", () => {
  test("a share names its host's label, and keeps the labels it already named", () => {
    const pd = mk();
    seed(pd, agg(100, 1.5));
    process.env.AIDLC_HARNESS_NAME = "claude";
    expect(usageHarnessLabel(pd)).toBe("Claude Code");
    expect(writeUsageShare(pd)).toBe("written");
    expect(JSON.parse(readFileSync(sharePath(pd), "utf-8")).harnesses).toEqual(["Claude Code"]);
    process.env.AIDLC_HARNESS_NAME = "kiro-ide";
    expect(usageHarnessLabel(pd)).toBe("Kiro");
    expect(writeUsageShare(pd)).toBe("written");
    expect(JSON.parse(readFileSync(sharePath(pd), "utf-8")).harnesses).toEqual(["Claude Code", "Kiro"]);
  });

  // The Kiro CLI (V2) install, with Kiro's home in the project and, when
  // `v3Record`, the chat record Kiro CLI 3.x writes for the session.
  function kiroV2Install(v3Record: boolean): { pd: string; session: string } {
    const pd = mk();
    const session = "kiro-session-405";
    process.env.AIDLC_HARNESS_NAME = "kiro";
    process.env.AIDLC_HARNESS_DIR = ".kiro";
    mkdirSync(join(pd, ".kiro", "agents"), { recursive: true });
    writeFileSync(join(pd, ".kiro", "agents", "aidlc.json"), "{}\n");
    const chat = join(pd, "home", ".kiro", "sessions", "workspace-placeholder", session);
    mkdirSync(chat, { recursive: true });
    if (v3Record) writeFileSync(join(chat, "messages.jsonl"), "");
    return { pd, session };
  }

  // Kiro's home is read through os.homedir(), which a process fixes when it
  // starts, so each call runs in its own process with HOME in the project.
  function inKiroHome(pd: string, call: string, session?: string): unknown {
    const tool = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-usage-share.ts");
    const code = `import * as m from ${JSON.stringify(tool)}; ` +
      `const pd = process.env.T405_PD; const session = process.env.T405_SESSION || undefined; ` +
      `console.log(JSON.stringify(${call}));`;
    const r = spawnSync(process.execPath, ["-e", code], {
      cwd: pd, encoding: "utf-8",
      env: { ...process.env, HOME: join(pd, "home"), USERPROFILE: join(pd, "home"), T405_PD: pd, T405_SESSION: session ?? "" },
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  const labelOf = (pd: string, session?: string) => inKiroHome(pd, "m.usageHarnessLabel(pd, session) ?? null", session);
  const shareOf = (pd: string, session?: string) =>
    inKiroHome(pd, "m.writeUsageShare(pd, undefined, session, { evenIfEmpty: true })", session);

  test("a Kiro CLI (V2) install's chat with no v3 chat record is Kiro CLI's V2 engine", () => {
    const { pd, session } = kiroV2Install(false);
    expect(labelOf(pd, session)).toBe("Kiro CLI (V2)");
    // With no chat to look at there is nothing to say which engine ran.
    expect(labelOf(pd)).toBeNull();
  });

  test("a chat whose Kiro wrote v3 chat records is Kiro, whichever install read them", () => {
    const { pd, session } = kiroV2Install(true);
    expect(labelOf(pd, session)).toBe("Kiro");
  });

  test("a share that named Kiro CLI (V2) before its v3 chat record existed is Kiro once the record is found", () => {
    const { pd, session } = kiroV2Install(false);
    expect(shareOf(pd, session)).toBe("written");
    expect(JSON.parse(readFileSync(sharePath(pd), "utf-8")).harnesses).toEqual(["Kiro CLI (V2)"]);
    writeFileSync(join(pd, "home", ".kiro", "sessions", "workspace-placeholder", session, "messages.jsonl"), "");
    expect(shareOf(pd, session)).toBe("written");
    expect(JSON.parse(readFileSync(sharePath(pd), "utf-8")).harnesses).toEqual(["Kiro"]);
    // An engine command names no chat, so it adds no label of its own.
    expect(shareOf(pd)).toBe("unchanged");
  });

  test("a Kiro chat that recorded nothing still leaves a share naming its harness, when asked to", () => {
    const pd = mk();
    process.env.AIDLC_HARNESS_NAME = "kiro-ide";
    expect(writeUsageShare(pd)).toBe("skipped");
    expect(writeUsageShare(pd, undefined, undefined, { evenIfEmpty: true })).toBe("written");
    const share = JSON.parse(readFileSync(sharePath(pd), "utf-8"));
    expect(share.harnesses).toEqual(["Kiro"]);
    expect(share.usage.totals.credits).toBe(0);
  });

  test("readers take a share without harnesses, and summarize each share", () => {
    const pd = mk();
    const dir = usageShareDir(pd) as string;
    mkdirSync(dir, { recursive: true });
    const key = intentUsageKey(pd);
    const credits = { ...agg(0), totals: { tokens: tokens(0), usd: 0, credits: 4 } };
    writeFileSync(join(dir, "a.json"), JSON.stringify({ schemaVersion: 1, workflowKey: key, usage: agg(10) }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ schemaVersion: 1, workflowKey: key, harnesses: ["Kiro CLI (V2)"], usage: credits }));
    writeFileSync(join(dir, "c.json"), JSON.stringify({ schemaVersion: 1, workflowKey: key, harnesses: "not a list", usage: agg(1) }));
    const { usage, shares } = readRunShares(pd);
    expect(usage.totals.tokens.input).toBe(11);
    expect(shares).toEqual([
      { harnesses: null, credits: 0, tokens: true },
      { harnesses: ["Kiro CLI (V2)"], credits: 4, tokens: false },
      { harnesses: null, credits: 0, tokens: true },
    ]);
  });
});

// A checkout scoped to a claimed team Unit: the claim's stamp, for the
// workflow the state says the team owns Units in.
function inUnit(pd: string, unit: string): void {
  const state = readFileSync(seededStateFile(pd), "utf-8");
  if (!state.includes("Unit Ownership")) appendFileSync(seededStateFile(pd), "- **Unit Ownership**: team\n");
  const key = intentUsageKey(pd);
  expect(key.startsWith("intent:")).toBe(true);
  writeUnitScopeStamp(pd, {
    version: 1,
    space: activeSpace(pd),
    intent_uuid: key.slice("intent:".length),
    intent_id8: key.slice("intent:".length, "intent:".length + 8),
    unit,
    owner: "team-a",
    generation: 1,
    nonce: "n405",
    claim_ref: `refs/heads/aidlc-claim/${unit}`,
    claim_oid: "0".repeat(40),
    claimed_from_oid: "0".repeat(40),
    integration_ref: "refs/heads/main",
    gate_rhythm: "per-stage",
  });
}
function leaveUnit(pd: string): void {
  rmSync(unitScopePath(pd), { force: true });
}
function shareInput(pd: string, stem: string): number {
  return JSON.parse(readFileSync(join(usageShareDir(pd) as string, `${stem}.json`), "utf-8")).usage.totals.tokens.input;
}

describe("t405 - a Unit checkout's share", () => {
  test("is named for the clone and the Unit; outside a Unit the clone's own name stays", () => {
    const pd = mk();
    const clone = ensureCloneId(pd);
    expect(runCostStem(pd)).toBe(clone);
    inUnit(pd, "alpha");
    expect(runCostStem(pd)).toBe(`${clone}-alpha`);
    seed(pd, agg(30));
    expect(writeUsageShare(pd)).toBe("written");
    expect(readdirSync(usageShareDir(pd) as string)).toEqual([`${clone}-alpha.json`]);
    leaveUnit(pd);
    expect(runCostStem(pd)).toBe(clone);
  });

  test("a Unit name is a safe file segment", () => {
    const pd = mk();
    inUnit(pd, "a b/c\\d:e");
    expect(runCostStem(pd)).toBe(`${ensureCloneId(pd)}-a-b-c-d-e`);
  });

  test("each usage is in one share: main-line work, then two Units, then main-line again", () => {
    const pd = mk();
    const clone = ensureCloneId(pd);
    seed(pd, agg(100, 1));
    expect(writeUsageShare(pd)).toBe("written");
    inUnit(pd, "alpha");
    seed(pd, agg(130, 1.5));
    expect(writeUsageShare(pd)).toBe("written");
    expect(shareInput(pd, clone)).toBe(100);
    expect(shareInput(pd, `${clone}-alpha`)).toBe(30);
    const alpha = JSON.parse(readFileSync(join(usageShareDir(pd) as string, `${clone}-alpha.json`), "utf-8"));
    expect(alpha.usage.totals.usd).toBeCloseTo(0.5, 10);
    expect(alpha.usage.byModel.opus.tokens.input).toBe(30);
    expect(alpha.usage.byStage["build#1"].totals.tokens.input).toBe(30);
    // The visit's sub-agent run is the main-line share's: none left for the Unit.
    expect(alpha.usage.byStage["build#1"].subAgents).toEqual({});
    leaveUnit(pd);
    inUnit(pd, "beta");
    seed(pd, agg(150, 1.5));
    expect(writeUsageShare(pd)).toBe("written");
    expect(shareInput(pd, `${clone}-beta`)).toBe(20);
    expect(JSON.parse(readFileSync(join(usageShareDir(pd) as string, `${clone}-beta.json`), "utf-8")).usage.totals.usd).toBe(0);
    leaveUnit(pd);
    seed(pd, agg(170, 1.5));
    expect(writeUsageShare(pd)).toBe("written");
    expect(shareInput(pd, clone)).toBe(120);
    expect(readRunUsage(pd).totals.tokens.input).toBe(170);
    expect(readRunUsage(pd).totals.usd).toBeCloseTo(1.5, 10);
    expect(readRunShares(pd).shares.length).toBe(3);
  });

  test("a Unit's share is never lowered, file by file", () => {
    const pd = mk();
    const clone = ensureCloneId(pd);
    seed(pd, agg(100));
    writeUsageShare(pd);
    inUnit(pd, "alpha");
    seed(pd, agg(130));
    writeUsageShare(pd);
    const before = readFileSync(join(usageShareDir(pd) as string, `${clone}-alpha.json`));
    // A rebuilt, smaller ledger leaves less than the Unit's share already holds.
    seed(pd, agg(120));
    expect(writeUsageShare(pd)).toBe("kept-larger");
    expect(readFileSync(join(usageShareDir(pd) as string, `${clone}-alpha.json`)).equals(before)).toBe(true);
    // Less than the clone's other shares hold is kept-larger too, never negative.
    seed(pd, agg(90));
    expect(writeUsageShare(pd)).toBe("kept-larger");
    expect(shareInput(pd, clone)).toBe(100);
    seed(pd, agg(140));
    expect(writeUsageShare(pd)).toBe("written");
    expect(shareInput(pd, `${clone}-alpha`)).toBe(40);
  });

  test("another clone's shares are never subtracted", () => {
    const pd = mk();
    const dir = usageShareDir(pd) as string;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "otherclone001.json"), JSON.stringify({ schemaVersion: 1, workflowKey: intentUsageKey(pd), usage: agg(50) }));
    writeFileSync(join(dir, "otherclone001-alpha.json"), JSON.stringify({ schemaVersion: 1, workflowKey: intentUsageKey(pd), usage: agg(5) }));
    inUnit(pd, "alpha");
    seed(pd, agg(30));
    expect(writeUsageShare(pd)).toBe("written");
    expect(shareInput(pd, `${ensureCloneId(pd)}-alpha`)).toBe(30);
    expect(readRunUsage(pd).totals.tokens.input).toBe(85);
  });
});
