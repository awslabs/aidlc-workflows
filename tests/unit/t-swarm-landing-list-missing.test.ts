// covers: subcommand:aidlc-worktree:merge, audit:CHANGE_ACCEPTED
//
// A teammate carries on Code Generation's Units on their own machine after a
// Unit landed on another one. AI-DLC's own copy of the list of files that
// landing left is not here (it is kept in the folder Git ignores), and their
// project holds a file Git ignores of their own (a .env). A Unit's landing
// there, the next one or the first after Code Generation is sent back (which
// reads that list through the gate's record of the send-back), treats that
// list as it treats the stage-start record that is not here: it carries on
// under every Guard Policy, says the one line once, recorded at the batch
// checkpoint against the landing before, and the batch and the stage complete.
// Code Generation's approval there is in t-swarm-approval-list-missing.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupCheckpointFixtures } from "../harness/swarm-checkpoint.ts";
import {
  completes, converged, kept, keptAfter, land, landed, LINE, ok, priorAggregate, said, sentBackAndRevised, teammate,
} from "../harness/swarm-landing-list.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

describe("a teammate's machine has no copy of the last landing's list of files, and an ignored .env of its own", () => {
  for (const policy of ["strict", "off"]) {
    test(`${policy}: the next Unit lands with one line, and the batch and the stage complete with nothing more said`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      teammate(pd);
      const next = ok(land(pd, "beta"));
      expect(next.err).toContain(`note: ${LINE}`);
      expect(next.err).not.toContain("during the build");
      const runs = [next, ...completes(pd)];
      expect(said(runs)).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], "beta", landed(pd, "alpha"));
    });
  }

  // After the send-back the revised Unit's landing opens from the last landing
  // of the attempt before, read through the gate's record of the send-back.
  for (const policy of ["strict", "off"]) {
    test(`${policy}: after Code Generation is sent back, the revised Unit lands with one line`, () => {
      const pd = converged(policy);
      ok(land(pd, "alpha"));
      ok(land(pd, "beta"));
      sentBackAndRevised(pd);
      teammate(pd);
      const revised = ok(land(pd, "alpha"));
      expect(revised.err).toContain(`note: ${LINE}`);
      expect(revised.err).not.toContain("during the build");
      expect(said([revised])).toBe(1);
      const rows = kept(pd);
      expect(rows).toHaveLength(1);
      keptAfter(rows[0], "alpha", priorAggregate(pd));
    });
  }

  // The person's own pre-commit hook refuses the landing; they fix it and run
  // the same merge again, which finishes the landing it staged.
  test("off: a next landing the person's hook refused finishes with the one line, recorded once", () => {
    const pd = converged("off");
    ok(land(pd, "alpha"));
    teammate(pd);
    const hook = join(pd, ".git", "hooks", "pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'lint: refused by the person' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const refused = land(pd, "beta");
    expect(JSON.parse(refused.out).status, refused.err).toBe("commit-refused");
    rmSync(hook);
    const finished = ok(land(pd, "beta"));
    expect(said([finished])).toBe(1);
    expect(said([refused, finished])).toBe(1);
    const rows = kept(pd);
    expect(rows).toHaveLength(1);
    keptAfter(rows[0], "beta", landed(pd, "alpha"));
  });
});
