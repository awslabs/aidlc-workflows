// covers: subcommand:aidlc-unit:sign-off, function:checkTeamResults
//
// The lead's sign-off of a Unit in two code repositories, after a commit made by hand in one of them: asked once more
// for the Unit, also where the other repository is merged already, and done once both are merged and the new sign-off
// is given. A commit that comes after its repository's merge is no part of what went in. And a code repository that cannot
// be read in the lead's project: their yes and their word that it merged are taken there as the record stands. Last, the
// project's own repository listed by a name: AI-DLC's own files stay left out of it.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGAIN, aliceLooks, asked, byHand, noticesOf, shown } from "../harness/signed-off-unit.ts";
import {
  cleanupTeamBuild, cloneCode, cloneOf, codeGenerated, codeHost, commitOnHost, git, makeHome, mergeOnHost, next, ORCH, planWordAt,
  refundsTaken, run, sharePlan, STATE, takeIn, teamWorkspace, tempDir, UNIT,
} from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

const REVIEWED = { "lib/refund.ts": "export const refund = 1; // reviewed\n" };
const TOOL_FILE = { ".claude/settings.json": "{}\n" };

// refunds built in checkout-api and billing and pushed through AI-DLC, the sign-off switched on and not given yet; with
// `signOff` false it is off.
function pushedInTwo(signOff = true): ReturnType<typeof refundsTaken> {
  const taken = refundsTaken();
  codeGenerated(taken.alice, taken.record);
  const pushed = run(UNIT, ["push"], taken.alice);
  expect(pushed.status, pushed.out).toBe(0);
  if (signOff) expect(run(UNIT, ["lead-sign-off", "on"], taken.home.dir).status).toBe(0);
  return taken;
}

// The same, signed off by the lead before any merge.
function signedOffInTwo(): ReturnType<typeof refundsTaken> {
  const taken = pushedInTwo();
  signs(taken.home.dir);
  return taken;
}

function signs(dir: string): string {
  const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], dir);
  expect(signed.status, signed.out).toBe(0);
  return String(signed.json?.notice);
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

  // Beside the project's own repository a sign-off leaves out .aidlc-source-paths.json alone, so a tool's folder counts here.
  test("of .claude/settings.json alone is asked about, and that yes holds", () => {
    const { home, alice } = signedOffInTwo();
    byHand(join(alice, "billing"), TOOL_FILE);
    const step = next(home.dir);
    expect(asked(step), shown(step)).toEqual(["unit-signoff",
      `refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). ${AGAIN}`]);
    signs(home.dir);
    const after = next(home.dir);
    expect(after.ask_type, shown(after)).toBeUndefined();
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

test("with the lead's sign-off off, a commit by hand of .claude/settings.json alone in a code repository: nothing is asked, and it is done at the merge", () => {
  const { hosts, home, alice } = pushedInTwo(false);
  byHand(join(alice, "billing"), TOOL_FILE);
  const before = next(home.dir);
  expect(before.ask_type, shown(before)).toBeUndefined();
  expect(planWordAt(home, "refunds")?.done).toBeUndefined();
  for (const host of Object.values(hosts)) mergeOnHost(host, "refunds", "squash");
  const after = next(home.dir);
  expect(after.ask_type, shown(after)).toBeUndefined();
  expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
});

// What the lead brought, or a host that is away: their yes and their word that it merged go on the plan all the same,
// whatever git can say of the branch. Every remote and every clone is a folder the case made.
describe("a code repository AI-DLC cannot read in the lead's project", () => {
  const FIRST = "refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). Sign it off?";
  const SIGNED = "Signed off refunds; it counts as done once every repo it changed has merged.";
  const BY_HAND = { "src/refunds.ts": "export const refunds = 1; // reviewed\n" };
  const twoRemotes = (clone: string): void => {
    const other = tempDir("other-host");
    git(other, ["init", "-q", "--bare", "-b", "main"]);
    git(clone, ["remote", "rename", "origin", "github"]);
    git(clone, ["remote", "add", "gitlab", other]);
  };
  const unread: ReadonlyArray<[string, (clone: string) => void]> = [
    ["with two remotes and none called origin", twoRemotes],
    ["with no clone here", (clone) => renameSync(clone, join(tempDir("no-clone"), "billing"))],
    ["whose clone git does not read", (clone) => {
      renameSync(join(clone, ".git"), join(tempDir("no-git"), "git"));
      writeFileSync(join(clone, ".git"), "gitdir: nowhere\n");
    }],
  ];

  // The other repository's branch has a commit made by hand, so the sign-off is not of the record alone.
  for (const [how, makes] of unread) {
    test(`${how}: the lead's yes is on the plan, and is not asked for again`, () => {
      const { hosts, home } = pushedInTwo();
      commitOnHost(hosts["checkout-api"], "refunds", BY_HAND, "review fix");
      const step = next(home.dir);
      expect(asked(step), shown(step)).toEqual(["unit-signoff", FIRST]);
      makes(join(home.dir, "billing"));
      expect(signs(home.dir)).toBe(SIGNED);
      expect(Object.keys((planWordAt(home, "refunds")?.signoff as { files: Record<string, string> }).files).sort()).toEqual(["billing", "checkout-api"]);
      const after = next(home.dir);
      expect(after.ask_type, shown(after)).not.toBe("unit-signoff");
    });
  }

  test("with two remotes and none called origin: the lead's word that it merged finishes a Unit they signed off", () => {
    const { hosts, home } = signedOffInTwo();
    twoRemotes(join(home.dir, "billing"));
    for (const host of Object.values(hosts)) mergeOnHost(host, "refunds", "squash");
    const said = run(UNIT, ["merged", "refunds", "--repo", "billing", "--person-words", "billing is merged"], home.dir);
    expect(said.status, said.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
  });

  test("with two remotes and none called origin, its merge on the plan already: the lead's step finds the other repository's merge", () => {
    const { hosts, home } = signedOffInTwo();
    mergeOnHost(hosts.billing, "refunds", "squash");
    expect(next(home.dir).ask_type).toBeUndefined();
    twoRemotes(join(home.dir, "billing"));
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    const step = next(home.dir);
    expect(noticesOf(step), shown(step)).not.toContain("could not be checked");
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
  });

  test("with two remotes and none called origin: the lead's step and the board come, and nothing is asked twice", () => {
    const { home } = signedOffInTwo();
    twoRemotes(join(home.dir, "billing"));
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    const board = run(ORCH, ["team-board"], home.dir);
    expect(board.status, board.out).toBe(0);
    expect(board.out).toContain("refunds");
  });

  test("with two remotes and none called origin since the lead's yes to a commit by hand in the other repository: not asked for again", () => {
    const { hosts, home } = pushedInTwo();
    commitOnHost(hosts["checkout-api"], "refunds", BY_HAND, "review fix");
    expect(next(home.dir).ask_type).toBe("unit-signoff");
    signs(home.dir);
    twoRemotes(join(home.dir, "billing"));
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
  });

  // What cannot be read here still has its record, and that says the code changed: it never stands as it was signed off.
  test("with no clone here: other code pushed there through AI-DLC after the sign-off is asked about", () => {
    const { home, alice } = signedOffInTwo();
    renameSync(join(home.dir, "billing"), join(tempDir("no-clone"), "billing"));
    writeFileSync(join(alice, "billing", "lib", "refund.ts"), "export const refund = 2;\n");
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBe("unit-signoff");
    expect(String(step.question)).toContain(AGAIN);
  });

  // The lead's word counts checkout-api, billing's merge is there for anyone to read, and the lead has not looked since.
  test("with two remotes and none called origin in a teammate's workspace: the Unit that waits on it opens for them", () => {
    const { hosts, home } = signedOffInTwo();
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    const said = run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "checkout-api is merged"], home.dir);
    expect(said.status, said.out).toBe(0);
    mergeOnHost(hosts.billing, "refunds", "squash");
    const dan = teamWorkspace(hosts, "dan");
    twoRemotes(join(dan, "checkout-api"));
    const took = run(UNIT, ["take", "reporting", "--plan", home.id8, "--from", hosts["checkout-api"]], dan);
    expect(took.status, took.out).toBe(0);
    expect(planWordAt(home, "refunds")?.done).toBeUndefined();
  });

  for (const moved of [false, true]) {
    const then = moved ? "a commit that reached it before is asked about once, at the next look that reaches it" : "not asked for again";
    test(`whose host is away at the lead's yes: it is on the plan, and ${then}`, () => {
      const { hosts, home } = pushedInTwo();
      expect(next(home.dir).ask_type).toBe("unit-signoff");
      if (moved) commitOnHost(hosts.billing, "refunds", REVIEWED, "review fix");
      renameSync(hosts.billing, `${hosts.billing}-away`);
      expect(signs(home.dir)).toBe(SIGNED);
      renameSync(`${hosts.billing}-away`, hosts.billing);
      if (moved) {
        const step = next(home.dir);
        expect(asked(step), shown(step)).toEqual(["unit-signoff",
          `refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). ${AGAIN}`]);
        signs(home.dir);
      }
      const after = next(home.dir);
      expect(after.ask_type, shown(after)).toBeUndefined();
    });
  }
});

// The project's own repository listed by a name at "." beside billing, as the first repository added to work that kept its
// code in the project leaves it. The Unit's record has it by that name; what a sign-off leaves out there is the same.
describe("a Unit in the project's own repository, listed by a name beside another one", () => {
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    repos: [billing, shop]\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    repos: [billing]\n    depends_on: [refunds]\n```\n";

  // refunds built by alice in her clone of the project and in billing, pushed through AI-DLC and signed off by the lead.
  function signedOffByName(): { home: ReturnType<typeof sharePlan>; billing: string; alice: string } {
    const billing = codeHost("billing");
    const made = makeHome({ repos: { billing }, dependencies: UNITS });
    const registry = join(made.dir, "aidlc", "spaces", "default", "intents", "intents.json");
    const works = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
    works[0].repos = ["billing", "shop"];
    writeFileSync(registry, `${JSON.stringify(works, null, 2)}\n`);
    writeFileSync(join(made.dir, "repos.json"),
      `${JSON.stringify({ repos: [{ name: "billing", url: billing }, { name: "shop", path: ".", url: made.remote }] }, null, 2)}\n`);
    expect(run(STATE, ["set-unit-ownership", "team"], made.dir).status).toBe(0);
    git(made.dir, ["add", "-A"]);
    git(made.dir, ["commit", "-q", "-m", "teams, billing beside the project"]);
    git(made.dir, ["push", "-q", "origin", "main"]);
    const home = sharePlan(made);
    const alice = cloneOf(made.remote, "alice");
    cloneCode(billing, alice, "billing", "alice");
    const took = takeIn("payments", ["refunds", "--plan", home.id8, "--from", Object.values(home.hosts)[0]], alice);
    expect(took.status, took.out).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const stage = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!, "construction", "refunds", "code-generation");
    for (const [path, text] of [
      [join(alice, "billing", "lib", "refund.ts"), "export const refund = 1;\n"],
      [join(alice, "src", "refunds.ts"), "export const refunds = 1;\n"],
      [join(stage, "code-summary.md"), "# Code summary\n\nRefunds.\n"],
      [join(stage, "source-manifest.json"), `${JSON.stringify({
        stage: "code-generation", unit: "refunds", version: 1,
        writes: [{ repo: "billing", path: "lib/refund.ts" }, { repo: "shop", path: "src/refunds.ts" }],
      })}\n`],
    ]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    signs(home.dir);
    const step = next(home.dir);
    expect(step.ask_type, shown(step)).toBeUndefined();
    return { home, billing, alice };
  }

  // What the builder's own git brings: the notes a push leaves uncommitted there, and one file of a tool's folder.
  for (const [what, commits] of [
    ["AI-DLC's own notes", (alice: string) => {
      git(alice, ["add", "--", "aidlc/"]);
      git(alice, ["commit", "-q", "-m", "the notes"]);
      expect(git(alice, ["diff", "--name-only", "HEAD^", "HEAD"]).split("\n").filter((path) => !path.startsWith("aidlc/"))).toEqual([]);
      git(alice, ["push", "-q", "origin", "HEAD:refs/heads/refunds"]);
    }],
    [".claude/settings.json", (alice: string) => byHand(alice, TOOL_FILE)],
  ] as const) {
    test(`a commit of ${what} alone is not asked about, also after a step of the builder, and it is done at the merge`, () => {
      const { home, billing, alice } = signedOffByName();
      commits(alice);
      const step = next(home.dir);
      expect(step.ask_type, shown(step)).toBeUndefined();
      aliceLooks(alice);
      const after = next(home.dir);
      expect(after.ask_type, shown(after)).toBeUndefined();
      for (const host of [billing, home.remote]) mergeOnHost(host, "refunds", "squash");
      const done = next(home.dir);
      expect(done.ask_type, shown(done)).toBeUndefined();
      expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    });
  }
});
