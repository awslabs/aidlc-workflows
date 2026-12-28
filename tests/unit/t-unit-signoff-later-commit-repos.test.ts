// covers: subcommand:aidlc-unit:sign-off, function:checkTeamResults
//
// The lead's sign-off of a Unit in two code repositories, after a commit made by hand in one of them: asked once more
// for the Unit, also where the other repository is merged already, and done once both are merged and the new sign-off
// is given. A commit that comes after its repository's merge is no part of what went in.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { AGAIN, asked, shown } from "../harness/signed-off-unit.ts";
import {
  cleanupTeamBuild, codeGenerated, commitOnHost, mergeOnHost, next, planWordAt, refundsTaken, run, tempDir, UNIT,
} from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const REVIEWED = { "lib/refund.ts": "export const refund = 1; // reviewed\n" };

// refunds built in checkout-api and billing, pushed through AI-DLC and signed off by the lead, before any merge.
function signedOffInTwo(): ReturnType<typeof refundsTaken> {
  const taken = refundsTaken();
  codeGenerated(taken.alice, taken.record);
  const pushed = run(UNIT, ["push"], taken.alice);
  expect(pushed.status, pushed.out).toBe(0);
  expect(run(UNIT, ["lead-sign-off", "on"], taken.home.dir).status).toBe(0);
  signs(taken.home.dir);
  return taken;
}

function signs(dir: string): void {
  const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], dir);
  expect(signed.status, signed.out).toBe(0);
}

describe("a commit by hand in one of a Unit's two code repositories after the sign-off", () => {
  test("is asked about; signed off again, the Unit is done once both are merged", () => {
    const { hosts, home } = signedOffInTwo();
    commitOnHost(hosts.billing, "refunds", REVIEWED, "review fix");
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff",
      `refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). ${AGAIN}`]);
    signs(home.dir);
    expect(next(home.dir).ask_type).toBeUndefined();
    for (const host of Object.values(hosts)) mergeOnHost(host, "refunds", "squash");
    const done = next(home.dir);
    expect(done.ask_type, shown(done)).toBeUndefined();
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
  });

  test("is asked about where the other repository's merge is on the plan already", () => {
    const { hosts, home } = signedOffInTwo();
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    expect(next(home.dir).ask_type).toBeUndefined();
    expect(planWordAt(home, "refunds")?.verdicts).toEqual([
      expect.objectContaining({ repo: "checkout-api", merged: true }), expect.objectContaining({ repo: "billing", merged: false }),
    ]);
    commitOnHost(hosts.billing, "refunds", REVIEWED, "review fix");
    mergeOnHost(hosts.billing, "refunds", "merge");
    const step = next(home.dir);
    expect(planWordAt(home, "refunds")?.done, shown(step)).toBeUndefined();
    expect(asked(step), shown(step)).toEqual(["unit-signoff",
      `refunds came back from alice: checkout-api merged, billing merged (2 of 2 merged). ${AGAIN}`]);
  });

  // With no clone of the repository in the lead's project there is no branch to read.
  test("is asked about once the lead's project has a clone of that repository", () => {
    const { hosts, home } = signedOffInTwo();
    const clone = join(home.dir, "billing");
    const away = join(tempDir("no-clone"), "billing");
    renameSync(clone, away);
    commitOnHost(hosts.billing, "refunds", REVIEWED, "review fix");
    const without = next(home.dir);
    expect(without.ask_type, shown(without)).not.toBe("unit-signoff");
    renameSync(away, clone);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff",
      `refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). ${AGAIN}`]);
  });

  test("that comes after that repository's merge is not asked about: what went in is what was signed off", () => {
    const { hosts, home } = signedOffInTwo();
    mergeOnHost(hosts.billing, "refunds", "merge");
    expect(next(home.dir).ask_type).toBeUndefined();
    commitOnHost(hosts.billing, "refunds", REVIEWED, "more work on the same branch");
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
  });
});
