// covers: subcommand:aidlc-swarm:prepare, function:swarmSourceUnchangedInStage, audit:CHANGE_ACCEPTED
//
// Under strict, a teammate carries on a side-by-side build on their own machine,
// where AI-DLC's own ignored copies (the lists of files the stage start, the plan's
// approval and each landing left) are not, often with a file Git ignores of their
// own (a .env). The next batch's prepare reads what the last landing left from the
// commit that landing made, so a plan that was approved is not asked about again
// when nothing of theirs changed, in either order (the plan approved before the
// earlier batch landed, or after); where no record here can tell (the first batch),
// it builds as one checkout does. A change they committed is still asked about, with
// the list here or not, and a list that is here and does not read back still is.
// Code Generation's start says nothing when only files Git ignores moved since the
// approval, and still names what a landing moved since then. Real clones, a send-back
// and the other Guard Policy values are in t-swarm-prepare-list-missing-clone;
// several repositories in t-swarm-prepare-list-missing-repos.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  auditBlockField, readAuditShardEvents, workspaceSourceState,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { swarmSourceUnchangedInStage } from "../../dist/claude/.claude/tools/aidlc-swarm-source.ts";
import { cleanupCheckpointFixtures, fixtureWithSource, prepare, publish, STAGE } from "../harness/swarm-checkpoint.ts";
import {
  elsewhere, landedBatch, ok, personCommits, prepareLater, REFUSED, refusal, snapshots, startRows, teammate, UNITS,
} from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const MOVED_HERE = "Source files changed since this plan was approved. Building later now.";

function since(pd: string) {
  return swarmSourceUnchangedInStage(pd, STAGE, workspaceSourceState(pd)!);
}

function env(pd: string): void {
  writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
}

describe("the later batch's plan was approved before batch 1 landed", () => {
  // The reported run.
  test("a teammate with an ignored .env is not asked again, and hears that batch 1 changed files", () => {
    const pd = landedBatch("strict", "before");
    elsewhere(pd);
    const next = ok(prepareLater(pd));
    expect(next.notices).toEqual([MOVED_HERE]);
    expect(startRows(pd)).toHaveLength(1);
  });

  test("a teammate with no ignored file is not asked again either", () => {
    const pd = landedBatch("strict", "before");
    elsewhere(pd, false);
    expect(ok(prepareLater(pd)).notices).toEqual([MOVED_HERE]);
  });

  // Only the landing's list is not here: the approval's list names the files.
  test("with only the landing's list missing, the start names what moved, the .env among them", () => {
    const pd = landedBatch("strict", "before");
    expect(teammate(pd).size).toBeGreaterThan(0);
    expect(readdirSync(snapshots(pd)).some((name) => name.startsWith("workspace-"))).toBe(true);
    expect(ok(prepareLater(pd)).notices).toEqual([
      "3 files changed since this plan was approved: .env, src/alpha.ts, src/beta.ts. Building later now.",
    ]);
  });
});

// The lines a landing after the approval moved stay said, on both machines.
describe("what a landing moved since the approval is still said", () => {
  test("the first machine, with an ignored .env: the landed files and the .env", () => {
    const pd = landedBatch("strict", "before");
    env(pd);
    expect(ok(prepareLater(pd)).notices).toEqual([
      "3 files changed since this plan was approved: .env, src/alpha.ts, src/beta.ts. Building later now.",
    ]);
  });

  test("the first machine, with no ignored file: the landed files", () => {
    const pd = landedBatch("strict", "before");
    expect(ok(prepareLater(pd)).notices).toEqual([
      "2 files changed since this plan was approved: src/alpha.ts, src/beta.ts. Building later now.",
    ]);
  });

  test("a teammate: that files changed", () => {
    const pd = landedBatch("strict", "before");
    elsewhere(pd);
    const told = since(pd);
    expect(ok(prepareLater(pd)).notices).toEqual([MOVED_HERE]);
    expect(told).toMatchObject({ state: "unchanged" });
  });
});

describe("the later batch's plan was approved after batch 1 landed", () => {
  test("a teammate with an ignored .env is not asked again, and nothing is said", () => {
    const pd = landedBatch("strict", "after");
    elsewhere(pd);
    expect(ok(prepareLater(pd)).notices).toEqual([]);
    expect(startRows(pd)).toHaveLength(0);
  });

  test("a teammate with no ignored file: nothing is said, as before", () => {
    const pd = landedBatch("strict", "after");
    elsewhere(pd, false);
    expect(ok(prepareLater(pd)).notices).toEqual([]);
  });

  test("the first machine, where only the .env moved since the approval: nothing is said", () => {
    const pd = landedBatch("strict", "after");
    env(pd);
    expect(ok(prepareLater(pd)).notices).toEqual([]);
    expect(startRows(pd)).toHaveLength(0);
  });
});

describe("the first batch, where no record on a teammate's machine can tell what moved", () => {
  test("a teammate with an ignored .env builds as one checkout does, and hears that files changed", () => {
    const pd = fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "\n.env\n"), UNITS, "strict");
    elsewhere(pd);
    const told = since(pd);
    publish(pd, UNITS);
    const first = ok(prepare(pd, UNITS));
    expect(JSON.parse(first.out).change_notices).toEqual([
      "Source files changed since this plan was approved. Building alpha now.",
      "Source files changed since this plan was approved. Building beta now.",
    ]);
    expect(told).toEqual({ state: "cannot-tell" });
  });

  test("a teammate with no ignored file: nothing is said, as before", () => {
    const pd = fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "\n.env\n"), UNITS, "strict");
    elsewhere(pd, false);
    publish(pd, UNITS);
    expect(JSON.parse(ok(prepare(pd, UNITS)).out).change_notices).toBeUndefined();
  });

  test("the first machine, where only the .env moved since the approval: nothing is said", () => {
    const pd = fixtureWithSource((code) => appendFileSync(join(code, ".gitignore"), "\n.env\n"), UNITS, "strict");
    env(pd);
    publish(pd, UNITS);
    expect(JSON.parse(ok(prepare(pd, UNITS)).out).change_notices).toBeUndefined();
    expect(startRows(pd)).toHaveLength(0);
  });
});

describe("a change of the person's own is still asked about", () => {
  test("committed after the last landing, with the lists here: asked, and the compare names it", () => {
    const pd = landedBatch("strict", "before");
    personCommits(pd);
    const refused = prepareLater(pd);
    expect(refused.code).toBe(1);
    expect(refusal(refused)).toBe(REFUSED);
    expect(since(pd)).toEqual({ state: "changed", files: ["src/other.ts"] });
  });

  test("committed after the last landing, on a teammate's machine: asked, and the compare names it", () => {
    const pd = landedBatch("strict", "before");
    elsewhere(pd);
    personCommits(pd);
    const refused = prepareLater(pd);
    expect(refused.code).toBe(1);
    expect(refusal(refused)).toBe(REFUSED);
    expect(since(pd)).toEqual({ state: "changed", files: ["src/other.ts"] });
  });

  // The list the last landing left is here and is not that list: no compare can
  // show the files unchanged.
  test("a list that is here and does not read back: asked, as before", () => {
    const pd = landedBatch("strict", "before");
    const listing = auditBlockField(readAuditShardEvents(pd).filter((event) =>
      event.event === "SWARM_SOURCE_MERGED").at(-1)!.block, "Source Listing")!;
    writeFileSync(join(snapshots(pd), `baseline-${listing.slice("sha256:".length, "sha256:".length + 12)}.tsv`),
      "workspace\nnot the listing it was\n");
    env(pd);
    const refused = prepareLater(pd);
    expect(refused.code).toBe(1);
    expect(refusal(refused)).toBe(REFUSED);
    expect(since(pd)).toEqual({ state: "changed" });
  });
});
