// covers: subcommand:aidlc-unit:claim, subcommand:aidlc-unit:publish, subcommand:aidlc-unit:pin, subcommand:aidlc-worktree:create, function:startClaimLocalRecord, function:appendAuditEntry
//
// A Unit claimed in a worktree the engine makes reaches main through publish
// and pin, so its receipts have to be in the claim's tracked shard, as in a
// clone. A Bolt worktree forked from a claimed checkout has the same metadata
// and a copy of the claim stamp, but its rows reach the checkout through
// audit-merge, so they stay in its local record alone.
//
// Mechanism: cli - the shipped tools against a seeded team project. The
// fixture writes a candidate's receipts straight into the tracked shard, which
// hides where the engine puts them; here they go through the engine's own
// audit append instead.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { auditShardName, worktreePath } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC, fixtureIntentId8, seededAuditDir, seededRecordDir } from "../harness/fixtures.ts";
import { UNIT, cleanupTempDirs, clone, git, makeSeed, prepareCandidate, runMergeTool, tempDirs } from "../harness/team-unit-merge.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTempDirs);

const AUDIT = join(AIDLC_SRC, "tools", "aidlc-audit.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");

type Row = [event: string, fields: Record<string, string>];

function tool(path: string, args: string[], cwd: string): string {
  const result = runMergeTool(path, args, cwd);
  expect(result.status, result.out).toBe(0);
  return result.stdout;
}

function rowsOf(text: string): Row[] {
  return text.split(/\n---\n/).flatMap((block): Row[] => {
    const fields = Object.fromEntries([...block.matchAll(/^\*\*([^*]+)\*\*: (.*)$/gm)].map((m) => [m[1], m[2]]));
    const { Event: event, Timestamp: _, ...rest } = fields;
    return event ? [[event, rest]] : [];
  });
}

function append(checkout: string, rows: Row[]): void {
  const script =
    `const { appendAuditEntry } = await import(${JSON.stringify(AUDIT)});` +
    `for (const [event, fields] of JSON.parse(await Bun.stdin.text())) appendAuditEntry(event, fields, ${JSON.stringify(checkout)});`;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: checkout,
    input: JSON.stringify(rows),
    encoding: "utf-8",
  });
  expect(result.status, result.stderr).toBe(0);
}

const trackedShard = (checkout: string): string => join(seededAuditDir(checkout), auditShardName(checkout));
const localRecord = (checkout: string): string =>
  join(seededRecordDir(checkout), ".aidlc-engine", "audit", auditShardName(checkout));
const eventsIn = (text: string): string[] => rowsOf(text).map(([event]) => event);

function shippedEvents(checkout: string, candidateOid: string, auditShard: string): string[] {
  const path = relative(checkout, join(seededAuditDir(checkout), auditShard)).replaceAll("\\", "/");
  return eventsIn(git(checkout, ["show", `${candidateOid}:${path}`]));
}

// Takes the receipts the fixture wrote into the tracked shard and writes them
// again the way a session does.
function throughTheEngine(checkout: string): void {
  const shard = trackedShard(checkout);
  const rows = rowsOf(readFileSync(shard, "utf-8"));
  expect(rows.length).toBeGreaterThan(0);
  rmSync(shard);
  append(checkout, rows);
}

function mainAndWorktree(remote: boolean): { main: string; checkout: string } {
  const { seed: main } = makeSeed();
  if (!remote) git(main, ["remote", "remove", "origin"]);
  const made = tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], main);
  return { main, checkout: JSON.parse(made).worktree_path as string };
}

describe("t-team-claim-worktree-evidence: a Unit claimed in an engine worktree publishes its approvals", () => {
  for (const remote of [false, true]) {
    test(`${remote ? "with" : "without"} a remote: the shard publish ships holds each receipt once, and pin takes the candidate`, () => {
      const { main, checkout } = mainAndWorktree(remote);
      const { auditShard, candidateOid } = prepareCandidate("", "alpha", "session2", {
        checkout,
        beforeCommit: throughTheEngine,
      });
      const shipped = shippedEvents(checkout, candidateOid, auditShard);
      expect(shipped).toEqual(eventsIn(readFileSync(localRecord(checkout), "utf-8")));
      expect(shipped.filter((event) => event === "GATE_APPROVED").length).toBe(5);
      const pin = runMergeTool(UNIT, ["pin", "alpha"], main);
      expect(pin.status, pin.out).toBe(0);
      const gate = runMergeTool(UNIT, ["gate", "alpha", "--decision", "approve", "--user-input", "Approve"], main);
      expect(gate.status, gate.out).toBe(0);
    });
  }

  // An earlier AI-DLC left the receipts in the local record alone: all of them
  // where the Unit was finished on it, the first ones where AI-DLC was updated midway.
  for (const midway of [false, true]) {
    test(`a Unit ${midway ? "half" : "wholly"} built by an earlier AI-DLC pins once it is published again, its receipts in order`, () => {
      const { main, checkout } = mainAndWorktree(true);
      const { auditShard } = prepareCandidate("", "alpha", "session2", {
        checkout,
        beforeCommit: (dir) => {
          throughTheEngine(dir);
          const shard = trackedShard(dir);
          const blocks = readFileSync(shard, "utf-8").split("\n---\n");
          if (midway) writeFileSync(shard, blocks.slice(Math.floor(blocks.length / 2)).join("\n---\n"));
          else rmSync(shard);
        },
      });
      expect(runMergeTool(UNIT, ["pin", "alpha"], main).status).not.toBe(0);
      const published = JSON.parse(tool(UNIT, ["publish", "alpha", "--commit"], checkout));
      expect(shippedEvents(checkout, published.candidate_oid, auditShard)).toEqual(
        eventsIn(readFileSync(localRecord(checkout), "utf-8")),
      );
      const pin = runMergeTool(UNIT, ["pin", "alpha"], main);
      expect(pin.status, pin.out).toBe(0);
    });
  }

  test("a Bolt worktree forked from a claimed clone keeps its rows in its local record alone", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "team");
    tool(UNIT, ["claim", "alpha", "--team", "team"], checkout);
    append(checkout, [["DECISION_RECORDED", { Stage: "functional-design", Decision: "before the fork" }]]);
    const bolt = JSON.parse(tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout)).worktree_path as string;
    tool(STATE, ["fork", "--slug", "alpha"], checkout);
    tool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    append(bolt, [["UNIT_COMPLETED", { Stage: "functional-design", Unit: "alpha", "Attempt Generation": "1" }]]);
    expect(eventsIn(readFileSync(localRecord(bolt), "utf-8"))).toContain("UNIT_COMPLETED");
    expect(existsSync(trackedShard(bolt)) && eventsIn(readFileSync(trackedShard(bolt), "utf-8")).includes("UNIT_COMPLETED")).toBe(false);
  });

  // What a side-by-side worker really writes there: the write hook's row for a
  // file of the Unit, which pin takes, and which reaches main through audit-merge.
  test("a worker's rows in a Bolt worktree forked from a claimed clone stay in its log until audit-merge brings them, once", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "team");
    tool(UNIT, ["claim", "alpha", "--team", "team"], checkout);
    append(checkout, [["DECISION_RECORDED", { Stage: "functional-design", Decision: "before the fork" }]]);
    const bolt = JSON.parse(tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout)).worktree_path as string;
    tool(STATE, ["fork", "--slug", "alpha"], checkout);
    tool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    for (const name of ["business-logic-model.md", "business-rules.md"]) {
      const file = join(seededRecordDir(bolt), "construction", "alpha", "functional-design", name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `# ${name}\n\nby the worker\n`);
      const hook = spawnSync(process.execPath, [join(AIDLC_SRC, "hooks", "aidlc-write-audit-log.ts")], {
        cwd: bolt,
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: file } }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: bolt },
        encoding: "utf-8",
      });
      expect(hook.status, `${hook.stdout}${hook.stderr}`).toBe(0);
    }
    const written = (path: string): number =>
      existsSync(path) ? eventsIn(readFileSync(path, "utf-8")).filter((event) => event === "ARTIFACT_CREATED").length : 0;
    expect(written(localRecord(bolt))).toBe(2);
    expect(written(trackedShard(bolt))).toBe(0);
    tool(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(written(trackedShard(bolt))).toBe(0);
    expect(written(trackedShard(checkout))).toBe(2);
    expect(written(localRecord(checkout))).toBe(2);
  });

  // With the code in a repository of its own, the claimed worktree can fork a
  // Bolt of its own name. Its log then holds that fork's row as well, below its
  // own rows; the fork's log opens with it.
  test("a claimed worktree that forks a Bolt of its own name still publishes its approvals, and the fork's rows come back once", () => {
    const { seed: main } = makeSeed();
    const code = mkdtempSync(join(tmpdir(), "aidlc-inc3-code-"));
    tempDirs.push(code);
    git(code, ["init", "-b", "main"]);
    git(code, ["config", "user.name", "code"]);
    git(code, ["config", "user.email", "code@example.test"]);
    writeFileSync(join(code, "a.ts"), "export const a = 1;\n");
    git(code, ["add", "-A"]);
    git(code, ["commit", "-m", "code"]);
    writeFileSync(join(main, "aidlc", "repos.json"), `${JSON.stringify({ repos: [{ name: "platform", path: code }] }, null, 2)}\n`);
    git(main, ["add", "-A"]);
    git(main, ["commit", "-m", "repos"]);
    git(main, ["push", "origin", "main"]);
    const checkout = JSON.parse(tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], main)).worktree_path as string;
    tool(UNIT, ["claim", "alpha", "--team", "team"], checkout);
    tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main", "--repo", "platform"], checkout);
    tool(STATE, ["fork", "--slug", "alpha"], checkout);
    const forked = JSON.parse(tool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout)).worktree_audit as string;
    const bolt = worktreePath(checkout, fixtureIntentId8(checkout), "alpha");
    const file = "aidlc/spaces/default/intents/x/construction/alpha/functional-design/business-logic-model.md";
    const shipped = (): string[] => eventsIn(readFileSync(trackedShard(checkout), "utf-8"));

    append(checkout, [["UNIT_COMPLETED", { Stage: "functional-design", Unit: "alpha", "Attempt Generation": "1" }]]);
    expect(eventsIn(readFileSync(localRecord(checkout), "utf-8"))).toContain("AUDIT_FORKED");
    expect(shipped()).toEqual(["UNIT_COMPLETED"]);

    append(bolt, [["ARTIFACT_CREATED", { Tool: "Write", File: file, Context: "the Bolt's worker" }]]);
    expect(eventsIn(readFileSync(forked, "utf-8"))).toEqual(["AUDIT_FORKED", "ARTIFACT_CREATED"]);
    expect(shipped()).toEqual(["UNIT_COMPLETED"]);

    tool(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(shipped()).toEqual(["UNIT_COMPLETED", "ARTIFACT_CREATED"]);
  });

  // With no local record yet, and with one just made and not filled yet.
  for (const empty of [false, true]) test(`a Bolt worktree forked before its log was kept in the local record copies no row to its tracked shard${empty ? ", its local record just made" : ""}`, () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "team");
    tool(UNIT, ["claim", "alpha", "--team", "team"], checkout);
    append(checkout, [["DECISION_RECORDED", { Stage: "functional-design", Decision: "before the fork" }]]);
    const bolt = JSON.parse(tool(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout)).worktree_path as string;
    tool(STATE, ["fork", "--slug", "alpha"], checkout);
    tool(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    // As that AI-DLC left it: the fork's one row in the tracked shard.
    const tracked = trackedShard(bolt);
    mkdirSync(dirname(tracked), { recursive: true });
    renameSync(localRecord(bolt), tracked);
    if (empty) writeFileSync(localRecord(bolt), "");
    append(bolt, [["UNIT_COMPLETED", { Stage: "functional-design", Unit: "alpha", "Attempt Generation": "1" }]]);
    expect(eventsIn(readFileSync(localRecord(bolt), "utf-8"))).toContain("UNIT_COMPLETED");
    expect(eventsIn(readFileSync(tracked, "utf-8"))).toEqual(["AUDIT_FORKED"]);
  });
});
