// covers: subcommand:aidlc-worktree:merge, audit:CHANGE_ACCEPTED
//
// A teammate approves Code Generation on their own machine, where AI-DLC's own
// copy of the list of files the last landing left is not (it is kept in the
// folder Git ignores), and their project holds a file Git ignores of their own
// (a .env). The approval treats that list as it treats the stage-start record
// that is not here: the stage completes under every Guard Policy, the one line
// is said once, recorded at the batch checkpoint against the last landing, and
// a file Git ignores that moves before the approval does not say it again; back
// on the first machine, which has no copy of the teammate's list, the same. A
// list that is here and does not read back is compared as before at the next
// landing. A Unit's landing there is in t-swarm-landing-list-missing.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { cleanupCheckpointFixtures } from "../harness/swarm-checkpoint.ts";
import {
  completes, converged, firstMachine, kept, keptAfter, land, landed, ok, said, snapshots, teammate,
} from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

describe("a teammate's machine has no copy of the last landing's list of files, and an ignored .env of its own", () => {
  for (const policy of ["strict", "off"]) {
    test(`${policy}: the stage completes on a machine where none of the Units landed, with one line`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      ok(land(pd, "beta"));
      teammate(pd);
      const runs = completes(pd);
      expect(runs.map((run) => run.out).join("\n")).not.toContain("Kept them.");
      expect(said(runs)).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], null, landed(pd, "beta"));
    });
  }

  // The person runs their app between the approval question and the approval,
  // and a file Git ignores changes there.
  test("strict: a file Git ignores that changes before the approval does not say the line again", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    ok(land(pd, "beta"));
    teammate(pd);
    const runs = completes(pd, () => writeFileSync(join(pd, ".env"), "LOCAL_PORT=3001\n"));
    expect(said(runs)).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(1);
    keptAfter(rows[0], null, landed(pd, "beta"));
    expect(auditBlockField(rows[0].block, "Current")).toBe("(not checked)");
  });

  // The first machine reads the teammate's landing as every machine does, and
  // has no copy of the list that landing left either.
  test("strict: back on the first machine after the teammate's landing, the stage completes with one line there", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    const own = teammate(pd);
    expect(said([ok(land(pd, "beta"))])).toBe(1);
    firstMachine(pd, own);
    expect(said(completes(pd))).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(2);
    keptAfter(rows[0], "beta", landed(pd, "alpha"));
    keptAfter(rows[1], null, landed(pd, "beta"));
  });
});

describe("the last landing's list is here and does not read back", () => {
  // Only the list the alpha landing left: the stage-start record still reads.
  function changeList(pd: string): void {
    const listing = auditBlockField(readAuditShardEvents(pd).filter((event) =>
      event.event === "SWARM_SOURCE_MERGED").at(-1)!.block, "Source Listing")!;
    writeFileSync(join(snapshots(pd), `baseline-${listing.slice("sha256:".length, "sha256:".length + 12)}.tsv`), "workspace\nnot the listing it was\n");
    writeFileSync(join(pd, ".env"), "LOCAL_PORT=3000\n");
  }

  test("strict: the next landing stops as before", () => {
    const pd = converged("strict");
    ok(land(pd, "alpha"));
    changeList(pd);
    const refused = land(pd, "beta");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.err.trim().split(/\r?\n/).at(-1)!).error).toBe(
      "[slug=beta] refusing to merge: the main checkout source changed after the previous reviewed-source merge. " +
        "Those are the person's own changes, so they decide: keep them (with their go-ahead, set Guard Policy relaxed " +
        "for this piece of work) or undo them themselves; then run the merge again.",
    );
    expect(kept(pd)).toHaveLength(0);
  });

  test("off: the next landing lands and says the main checkout changed, as before", () => {
    const pd = converged("off");
    ok(land(pd, "alpha"));
    changeList(pd);
    const next = ok(land(pd, "beta"));
    expect(JSON.parse(next.out.trim().split(/\r?\n/).at(-1)!).notices).toEqual([
      "The main checkout changed during the build; kept it and merged unit beta.",
    ]);
    expect(said([next])).toBe(0);
  });
});
