// covers: function:writeUsageShare, function:readRunUsage, function:mergeAggregates, function:usageShareDir
//
// t405-usage-share - each machine mirrors its slice of a run into a committed
// <record>/usage/<clone-id>.json so the run's cost survives a fresh clone.
// A share carries only the aggregate (no sessions, cursors, user, host or
// transcript path), serializes byte-for-byte the same for the same ledger, and
// is never overwritten with smaller numbers.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import {
  intentUsageKey,
  ledgerPath,
  loadLedger,
  type UsageAggregate,
} from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import { ensureCloneId, hooksHealthDir } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  mergeAggregates,
  readRunUsage,
  usageShareDir,
  writeUsageShare,
} from "../../dist/claude/.claude/tools/aidlc-usage-share.ts";
import { cleanupTestProject, createTestProject, seededStateFile, setupIntegrationProject } from "../harness/fixtures.ts";

const projects: string[] = [];
const savedKill = process.env.AIDLC_DISABLE_USAGE_TRACKING;
afterEach(() => {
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
  test("leaves a share file and keeps the hook silent", () => {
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
  });
});
