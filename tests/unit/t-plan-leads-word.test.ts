// covers: subcommand:aidlc-unit:turned-down, subcommand:aidlc-unit:sign-off, subcommand:aidlc-unit:lead-sign-off, subcommand:aidlc-unit:take, subcommand:aidlc-unit:plan-change, function:viewWithWord
//
// The lead's word on a Unit is written on the plan, never in the Unit's
// record, which stays its builder's: the merge the lead's look sees, a
// turn-down, a sign-off and the sign-off setting. A word holds for the take
// and the push it was said of. A team whose own git reads a merge takes the
// Unit waiting on it without waiting for the lead's look. A record repository
// that does not answer keeps only its own Units as last read. A merge written
// on the plan is said to its builder once. A change on the plan this computer
// did not write is asked about before the lead's next word goes on it, and a
// computer with no baseline carries on from the plan as it stands. Not now is
// an answer: the board and status say the change waits, a later chat's board
// offers it once, and an unattended run is not asked. A change on top of one
// the lead said to take out is asked about on its own.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { checkTeamResults, planNotFollowedLine, planShareAgainOffer, sendLeadsApprovedChanges, skeletonCodeInMain, resultFiles, viewWithWord, type UnitClaimView, type UnitWord } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { AIDLC_SRC, seededRecordDir, seededStateFile, writeLearningsSelections } from "../harness/fixtures.ts";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  DEPENDENCIES,
  ENV,
  finishBuild,
  GIT_ENV,
  git,
  HOME_RECORD,
  hook as hookRun,
  inSpace,
  makeHome,
  makePlanHome,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  planRefOf,
  planWordAt,
  recordAt,
  recordHostOf,
  refundsTaken,
  refundsTakenInClone,
  run,
  STATE,
  teamWorkspace,
  stateOf,
  teammateWithLeadsWork,
  tempDir,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// refunds taken by alice in her own workspace, built and pushed to both repos.
function refundsPushed() {
  const taken = refundsTaken();
  codeGenerated(taken.alice, taken.record);
  const pushed = run(UNIT, ["push"], taken.alice);
  expect(pushed.status, pushed.out).toBe(0);
  return taken;
}

// A take's build folder in a space of a workspace.
function buildRecordOf(dir: string, space: string, unit: string): string {
  const intents = join(dir, "aidlc", "spaces", space, "intents");
  return join(intents, readdirSync(intents).find((name) => name.endsWith(`-${unit}`))!);
}

const recordTip = (home: ReturnType<typeof refundsTaken>["home"], unit: string): string =>
  git(recordHostOf(home, unit), ["rev-parse", `refs/aidlc/claims/${home.id8}/${unit}`]);

describe("the lead's word goes on the plan", () => {
  test("the lead's look writes the merge it sees on the plan, and the record stays as its builder wrote it", () => {
    const { home, hosts } = refundsPushed();
    const record = recordTip(home, "refunds");
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    next(home.dir);
    const word = planWordAt(home, "refunds") as { generation: number; done: boolean; verdicts: Array<{ repo: string; merged: boolean }> };
    expect(word).toMatchObject({ generation: 1, done: true });
    expect(word.verdicts.map((verdict) => [verdict.repo, verdict.merged]).sort()).toEqual([["billing", true], ["checkout-api", true]]);
    expect(recordTip(home, "refunds")).toBe(record);
  });

  test("a sign-off is written on the plan, a turn-down after it takes its place, and the team reads the turn-down at its next step", () => {
    const { home, alice } = refundsPushed();
    const record = recordTip(home, "refunds");
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    const plan = JSON.parse(git(Object.values(home.hosts)[0], ["show", `${planRefOf(home.id8)}:plan.json`])) as { settings: Record<string, string> };
    expect(plan.settings["Lead Sign-off"]).toBe("on");
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ generation: 1, signoff: { words: "looks right" } });
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status, down.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ generation: 1, turned_down: { repo: "billing", words: "the totals are wrong" } });
    expect(planWordAt(home, "refunds")!.signoff).toBeUndefined();
    // The words of the sign-off stay in the plan's history.
    const before = JSON.parse(git(Object.values(home.hosts)[0], ["show", `${planRefOf(home.id8)}^:plan.json`])) as { units: Array<{ name: string; word: unknown }> };
    expect(before.units.find((entry) => entry.name === "refunds")!.word).toMatchObject({ signoff: { words: "looks right" } });
    expect(recordTip(home, "refunds")).toBe(record);
    expect(JSON.stringify(next(alice))).toContain('refunds was turned down in billing by the lead: \\"the totals are wrong\\".');
  });

  test("the plan's repository refuses the write: nothing goes on the plan, and the lead hears git's words", () => {
    const { home, hosts } = refundsPushed();
    const tip = git(hosts["checkout-api"], ["rev-parse", planRefOf(home.id8)]);
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status).not.toBe(0);
    expect(String(down.json?.error)).toStartWith("checkout-api did not take the change to the plan (");
    expect(String(down.json?.error)).toContain("plans are read only here");
    expect(String(down.json?.error)).toEndWith("so refunds's turn-down in billing is not written. Say when to try again, or name another repository " +
      "everyone who takes a Unit can read and I will move the plan there.");
    expect(git(hosts["checkout-api"], ["rev-parse", planRefOf(home.id8)])).toBe(tip);
  });

  test("a word whose message is kept: the same command with it comes back, and the line says the words are kept", () => {
    const { home, hosts } = refundsPushed();
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const chat = "t-plan-leads-word-kept";
    const said = hookRun(home.dir, personsChat(chat), { hook_event_name: "UserPromptSubmit", session_id: chat, prompt: "turn refunds down in billing, the totals are wrong" });
    expect(said.status, said.out).toBe(0);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir, personsChat(chat));
    expect(down.status).not.toBe(0);
    expect(String(down.json?.error)).toEndWith("Say when to try again, or name another repository everyone who takes a Unit can read and I will move the plan there; " +
      "I have your words.");
    const again = String(down.json?.again);
    expect(again).toContain("turned-down refunds --repo billing");
    expect(again).toMatch(/--message '?[\w-]+'?$/);
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  });

  test("the sign-off setting the plan does not take is changed here only, and goes with the lead's next write", () => {
    const { home, hosts } = refundsPushed();
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const set = run(UNIT, ["lead-sign-off", "on"], home.dir);
    expect(set.status, set.out).toBe(0);
    expect(String(set.json?.notice)).toStartWith("checkout-api did not take the change to the plan (");
    expect(String(set.json?.notice)).toEndWith(
      "so the sign-off setting is not written. Say when to try again, or name another repository everyone who takes a Unit can read and I will move the plan " +
      "there. The sign-off setting is changed here only; the plan gets it with my next write to it.",
    );
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir).status).toBe(0);
    const plan = JSON.parse(git(hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as { settings: Record<string, string> };
    expect(plan.settings["Lead Sign-off"]).toBe("on");
  });

  // The lead's answer on how the Units are approved goes on the plan as the
  // sign-off setting does, with the same line when the plan does not take it.
  test("the approval setting the plan does not take is changed here only, and goes with the lead's next write", () => {
    const { home, hosts } = refundsPushed();
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const set = run(STATE, ["set-unit-gate-rhythm", "unit-end"], home.dir);
    expect(set.status, set.out).toBe(0);
    expect(String(set.json?.notice)).toStartWith("checkout-api did not take the change to the plan (");
    expect(String(set.json?.notice)).toEndWith(
      "so the approval setting for the Units is not written. Say when to try again, or name another repository everyone who takes a Unit can read " +
      "and I will move the plan there. The approval setting for the Units is changed here only; the plan gets it with my next write to it.",
    );
    const rhythm = (): string => (JSON.parse(git(hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as { settings: Record<string, string> })
      .settings["Unit Gate Rhythm"];
    expect(rhythm()).toBe("per-stage");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir).status).toBe(0);
    expect(rhythm()).toBe("unit-end");
  });
});

describe("a lead's write puts on the plan only what its step is for", () => {
  test("a Unit added to the lead's Unit plan since the share is not shared by a sign-off", () => {
    const { home } = refundsPushed();
    const dependencies = join(seededRecordDir(home.dir), "inception", "units-generation", "unit-of-work-dependency.md");
    writeFileSync(dependencies, readFileSync(dependencies, "utf-8").replace("```\n", "  - name: audit-log\n    kind: service\n    repos: [billing]\n    depends_on: []\n```\n"));
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    const plan = JSON.parse(git(Object.values(home.hosts)[0], ["show", `${planRefOf(home.id8)}:plan.json`])) as { units: Array<{ name: string }> };
    expect(plan.units.map((unit) => unit.name)).toEqual(["refunds", "checkout-ui", "reporting"]);
    expect(planWordAt(home, "refunds")).toMatchObject({ signoff: { words: "looks right" } });
  });

  test("an approved change whose plan write does not go leaves the lead's copy as it was, with nothing recorded", () => {
    const taken = refundsTaken();
    const requirements = "inception/requirements-analysis/requirements.md";
    writeFileSync(join(taken.record, ...requirements.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice);
    expect(sent.status, sent.out).toBe(0);
    const { home, hosts } = taken;
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    const lead = join(seededRecordDir(home.dir), ...requirements.split("/"));
    const before = readFileSync(lead, "utf-8");
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const approved = run(UNIT, ["amend", "refunds", "--input", requirements, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(approved.status).not.toBe(0);
    expect(approved.out).toContain("plans are read only here");
    expect(readFileSync(lead, "utf-8")).toBe(before);
    expect(readAuditShardEvents(home.dir).some((row) => row.event === "SHARED_INPUT_AMENDED")).toBe(false);
  });
});

describe("a take the lead opened again", () => {
  test("its builder's push keeps their record as theirs: taken, never given back", () => {
    const { home, alice, record } = refundsTaken();
    const released = run(UNIT, ["release", "refunds"], home.dir);
    expect(released.status, released.out).toBe(0);
    expect(released.json?.notice).toBe("Written on the plan: refunds is open again.");
    const open = run(UNIT, ["release", "reporting"], home.dir);
    expect([open.status, open.json?.notice]).toEqual([0, "reporting is not taken, so it is open already."]);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(recordAt(home, "refunds")!.json).toMatchObject({ status: "claimed", taken_by: "alice" });
  });
});

describe("a turn-down at a team's build", () => {
  test("a team whose other record repository does not answer still hears it at its next step", () => {
    const home = makePlanHome();
    const { hosts } = home;
    const alice = teamWorkspace(hosts, "alice", ["checkout-api", "billing"]);
    inSpace(alice, "payments");
    expect(run(UNIT, ["take", "refunds", "--plan", home.id8, "--from", hosts["checkout-api"]], alice).status).toBe(0);
    codeGenerated(alice, buildRecordOf(alice, "payments", "refunds"));
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const bob = teamWorkspace(hosts, "bob", ["checkout-web"]);
    expect(run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", hosts["checkout-api"]], bob).status).toBe(0);
    renameSync(hosts["checkout-web"], `${hosts["checkout-web"]}-gone`);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status, down.out).toBe(0);
    expect(JSON.stringify(next(alice))).toContain('refunds was turned down in billing by the lead: \\"the totals are wrong\\".');
  });

  test("a builder in a clone of the lead's workspace, with the lead's work on disk, hears it at their next step", () => {
    const { home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status, down.out).toBe(0);
    expect(JSON.stringify(next(alice))).toContain('refunds was turned down in billing by the lead: \\"the totals are wrong\\".');
  });

  test("is heard and opens the build once; a push of the same commits is its answer, and it is not said or opened again", () => {
    const { home, alice, record } = refundsPushed();
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status, down.out).toBe(0);
    const line = 'refunds was turned down in billing by the lead: \\"the totals are wrong\\".';
    expect(JSON.stringify(next(alice))).toContain(line);
    // Heard is kept as the engine's own once-mark, no file of another kind.
    const kept = readdirSync(join(record, ".aidlc-engine")).filter((name) => name.includes("turned-down")).sort();
    expect(kept.map((name) => name.replace(/-[0-9A-Za-z]+\.json$/, ""))).toEqual(["unit-turned-down-heard"]);
    // Its stages done again with the same code, and that code pushed again.
    finishBuild(record);
    const again = run(UNIT, ["push"], alice);
    expect(again.status, again.out).toBe(0);
    expect(again.json?.notice).toContain("These are the commits that were turned down in billing, so refunds stays turned down there.");
    for (const chat of ["a-new-chat", "another-chat"]) {
      expect(JSON.stringify(next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: chat }))).not.toContain(line);
      expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toContain("- **Status**: Completed");
    }
  });

  test("a push of the same commits in fewer of its repositories is not said to keep it", () => {
    const { home, alice, record } = refundsPushed();
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir).status).toBe(0);
    next(alice);
    // Code Generation done again, writing the same code in checkout-api only.
    writeFileSync(join(record, "construction", "refunds", "code-generation", "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "refunds", version: 1, writes: [{ repo: "checkout-api", path: "src/refunds.ts" }],
    }, null, 2)}\n`);
    finishBuild(record);
    const again = run(UNIT, ["push"], alice);
    expect(again.status, again.out).toBe(0);
    expect(String(again.json?.notice)).toStartWith("I pushed refunds on its own branch in checkout-api.");
    expect(String(again.json?.notice)).not.toContain("stays turned down");
  });
});

describe("a merge the lead's look writes on the plan", () => {
  test("is said to its builder once, in the chat of their next step, and not again there or in a later chat", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    finishBuild(record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const chat = { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-chat" };
    expect(JSON.stringify(next(alice, chat))).toContain("Your refunds is merged.");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "what next" }, alice);
    expect(JSON.stringify(next(alice, chat))).not.toContain("is merged.");
    expect(JSON.stringify(next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "alice-later" }))).not.toContain("is merged.");
  });
});

describe("a merge the lead counts by word for a Unit whose record has no result", () => {
  test("goes on the plan for each repository the plan names, and the Unit is done once every one is counted", () => {
    const { home } = refundsTaken();
    const first = run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], home.dir);
    expect(first.status, first.out).toBe(0);
    expect(first.json?.notice).toBe("checkout-api counts as merged for refunds, in your words. billing has not merged it yet, so nothing is recorded here.");
    expect(run(UNIT, ["merged", "refunds", "--repo", "ledger", "--person-words", "merged"], home.dir).out).toContain("refunds changed checkout-api and billing, not ledger.");
    const second = run(UNIT, ["merged", "refunds", "--repo", "billing", "--person-words", "merged by hand"], home.dir);
    expect(second.json?.notice, second.out).toBe("refunds is recorded as merged here.");
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "UNIT_MERGED" && row.block.includes("refunds"))).toHaveLength(1);
  });

  // The word alone counts a Unit with no listed repos only in work built in the workspace's own repository.
  test("in work that records repos, a Unit whose plan lists none still has no result to count merged", () => {
    const { home } = refundsTaken(undefined, DEPENDENCIES.replace("    repos: [billing]\n    depends_on: [refunds]", "    depends_on: [refunds]"));
    const said = run(UNIT, ["merged", "reporting", "--repo", "billing", "--person-words", "merged by hand"], home.dir);
    expect(said.status, said.out).not.toBe(0);
    expect(said.out).toContain("reporting has no result to count merged.");
    expect(planWordAt(home, "reporting")).not.toMatchObject({ done: true });
  });

  // With the lead's sign-off on: for a Unit with no result the lead's word is all there is, so it closes the Unit,
  // and the record says nothing of a sign-off they did not give.
  test("with the lead's sign-off on, the word for every repository closes a Unit with no result, and no sign-off is written", () => {
    const { home } = refundsTaken();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    expect(run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], home.dir).status).toBe(0);
    const last = run(UNIT, ["merged", "refunds", "--repo", "billing", "--person-words", "merged by hand"], home.dir);
    expect(last.status, last.out).toBe(0);
    expect(last.json?.notice).toBe("refunds is recorded as merged here.");
    const word = planWordAt(home, "refunds") as Record<string, unknown>;
    expect(word).toMatchObject({ done: true });
    expect(word.signoff).toBeUndefined();
    const rows = readAuditShardEvents(home.dir);
    const merged = rows.filter((row) => row.event === "UNIT_MERGED" && row.block.includes("refunds"));
    expect(merged).toHaveLength(1);
    expect(merged[0].block).toContain("(by your word)");
    expect(rows.filter((row) => row.event === "QUESTION_ANSWERED" && auditBlockField(row.block, "Question Type") === "unit-signoff")).toHaveLength(0);
    const back = run(UNIT, ["release", "refunds"], home.dir);
    expect(back.status, back.out).toBe(0);
    expect(String(back.json?.notice)).toContain("Taken off the plan: refunds is no longer counted merged in checkout-api and billing by your word.");
  });

  // A pull request named as the Unit's build, and no result: the lead's word is all there is there too, so with the
  // sign-off on it closes the Unit, and the record says nothing of a sign-off they did not give.
  test("with the lead's sign-off on and a pull request named as the build but no result, the plain word closes the Unit, and no sign-off is written", () => {
    const home = makePlanHome();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    const named = run(UNIT, ["merged", "checkout-ui", "--repo", "checkout-web", "--pull-request", "7", "--person-words", "pull request 7 is its build"], home.dir);
    expect(named.status, named.out).toBe(0);
    const said = run(UNIT, ["merged", "checkout-ui", "--repo", "checkout-web", "--person-words", "it merged by hand"], home.dir);
    expect(said.status, said.out).toBe(0);
    expect(said.json?.notice).toBe("checkout-ui is recorded as merged here.");
    const word = planWordAt(home, "checkout-ui") as Record<string, unknown>;
    expect(word).toMatchObject({ done: true });
    expect(word.signoff).toBeUndefined();
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "QUESTION_ANSWERED" &&
      auditBlockField(row.block, "Question Type") === "unit-signoff")).toHaveLength(0);
  });

  test("with the lead's sign-off on and two repositories, the same code pushed again keeps the sign-off, and other code in one of them waits for a new one", () => {
    const { home, alice } = refundsPushed();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    expect(run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir).status).toBe(0);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(next(home.dir).ask_type).toBeUndefined();
    writeFileSync(join(alice, "billing", "lib", "refund.ts"), "export const refund = 2;\n");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const again = next(home.dir);
    expect([again.ask_type, again.question]).toEqual(["unit-signoff",
      "refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). refunds has changed since you signed it off, " +
      "so I'm asking again. Sign it off?"]);
  });

  // Beside it, unchanged: a Unit with a pushed result keeps the sign-off the lead asked for.
  test("with the lead's sign-off on and a pushed result, the word for every repository does not close the Unit, and the next step asks the sign-off", () => {
    const { home } = refundsPushed();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    expect(run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], home.dir).status).toBe(0);
    expect(run(UNIT, ["merged", "refunds", "--repo", "billing", "--person-words", "merged by hand"], home.dir).status).toBe(0);
    expect(planWordAt(home, "refunds")).not.toMatchObject({ done: true });
    expect(next(home.dir).ask_type).toBe("unit-signoff");
  });
});

// The lead's other computer: a clone of the lead's workspace as last pushed, the lead's work selected.
function leadsLaptop(home: { dir: string; remote: string }): string {
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "--allow-empty", "-m", "the lead's work"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  const laptop = cloneOf(home.remote, "lead-laptop");
  const picked = run(join(AIDLC_SRC, "tools", "aidlc.ts"), ["engine", "intent", "switch", HOME_RECORD], laptop);
  expect(picked.status, picked.out).toBe(0);
  return laptop;
}

const notices = (step: Record<string, unknown>): string[] => (step.change_notices ?? []) as string[];
const tipOf = (command: string): string => /--tip ([0-9a-f]+)/.exec(command)![1];

// The question's choices and the line while it waits, in their decided words.
const KEEP = "The plan stays as it is, and your next updates go on top.";
const TAKE_OUT = "I'll undo it the next time I update the plan, as a new commit, so it stays in the history.";
const NOT_NOW = "Leave it for now. Your own plan updates wait until you decide.";
const WAITS = "The plan in checkout-api has a change that was not made here. Keep that change or take it out? Your own plan updates wait until you decide.";
const QUESTION = /^The plan of \S+ in checkout-api has a change that was not made here: lead-laptop, \d{1,2} [A-Z][a-z]{2}, "refunds turned down in billing"\. Keep that change\?$/;
const choicesOf = (step: Record<string, unknown>): string[][] =>
  ((step.choices ?? []) as Array<{ label: string; detail?: string }>).map((choice) => [choice.label, choice.detail ?? ""]);
const commandOf = (step: Record<string, unknown>, label: string): string =>
  ((step.choices ?? []) as Array<{ label: string; command?: string }>).find((choice) => choice.label === label)?.command ?? "";
type Offer = { question: string; choices: Array<{ label: string; detail?: string; command?: string }> };
const planOffers = (step: Record<string, unknown>): Offer[] => ((step.offers ?? []) as Offer[]).filter((offer) => offer.question.includes("not made here"));
const lastLine = (step: Record<string, unknown>): string => String(step.narration ?? "").split("\n").at(-1) ?? "";
const planTip = (home: { id8: string; hosts: Record<string, string> }): string => git(home.hosts["checkout-api"], ["rev-parse", planRefOf(home.id8)]);
// The lead's message through Claude Code's prompt hook, and their pick in its question box through the hook after AskUserQuestion.
const says = (dir: string, chat: string, words: string): void => {
  const said = hookRun(dir, personsChat(chat), { hook_event_name: "UserPromptSubmit", session_id: chat, prompt: words });
  expect(said.status, said.out).toBe(0);
};
const picks = (dir: string, chat: string, ask: Record<string, unknown>, label: string): void => {
  const questions = [{
    question: String(ask.question), header: "Plan", multiSelect: false,
    options: ((ask.choices ?? []) as Array<{ label: string; detail?: string }>).map((choice) => ({ label: choice.label, description: choice.detail ?? "" })),
  }];
  const r = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: dir, encoding: "utf-8", env: { ...personsChat(chat), CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir },
    input: JSON.stringify({
      cwd: dir, session_id: chat, hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
      tool_input: { questions }, tool_response: { questions, answers: { [String(ask.question)]: label } },
    }),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
};

describe("a change on the plan this computer did not write", () => {
  // A team's push, the lead's look, and the lead's other computer that turns refunds down.
  function changedOnTheLaptop() {
    const taken = refundsTakenInClone();
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    next(taken.home.dir);
    const laptop = leadsLaptop(taken.home);
    const first = next(laptop);
    expect(notices(first).filter((line) => line.includes("This computer carries on from it.")), JSON.stringify(first)).toEqual([
      expect.stringMatching(/^The plan of \S+ in checkout-api was last changed by lead, \d{1,2} [A-Z][a-z]{2}\. Its commit says ".+"\. This computer carries on from it\.$/),
    ]);
    expect(JSON.stringify(next(laptop))).not.toContain("This computer carries on from it.");
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "from the laptop"], laptop);
    expect(down.status, down.out).toBe(0);
    return { ...taken, laptop };
  }

  // Signed off on the laptop and not kept here yet: the question here is its first, about a result nobody changed.
  test("a sign-off made on the lead's other computer, left with Not now: the sign-off question here says nothing of a change to the result", () => {
    const { home, alice, record } = refundsTakenInClone();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const laptop = leadsLaptop(home);
    next(laptop);
    expect(run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], laptop).status).toBe(0);
    const chat = "t-plan-leads-word-signed-elsewhere";
    says(home.dir, chat, "/aidlc");
    let step = next(home.dir, personsChat(chat));
    const asked = [String(step.ask_type)];
    for (let left = 3; left > 0 && step.ask_type !== "unit-signoff"; left--) {
      picks(home.dir, chat, step, "Not now");
      step = next(home.dir, personsChat(chat));
      asked.push(String(step.ask_type));
    }
    expect(asked, JSON.stringify(step).slice(0, 1500)).toEqual(["lead-plan-change", "unit-signoff"]);
    expect(step.question).toBe("refunds came back from alice: checkout-api not merged yet, billing not merged yet (0 of 2 merged). Sign it off?");
  });

  test("is asked about once at the lead's next step, and Keep it writes the lead's next word on top", () => {
    const { home } = changedOnTheLaptop();
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    expect(String(ask.question)).toMatch(QUESTION);
    const choices = ask.choices as Array<{ label: string; detail: string; command: string }>;
    expect(choices.map((choice) => choice.label)).toEqual(["Keep it", "Take it out", "Not now"]);
    // Until the lead answers, their project reads the lead's word as this computer last had it.
    const board = (): string => run(ORCH, ["team-board"], home.dir).out;
    expect(board()).not.toContain("turned down in billing");
    const kept = run(UNIT, ["plan-change", "keep", "--tip", tipOf(choices[0].command)], home.dir);
    expect(kept.status, kept.out).toBe(0);
    expect(board()).toContain("turned down in billing");
    expect(next(home.dir).ask_type).not.toBe("lead-plan-change");
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ turned_down: { words: "from the laptop" }, signoff: { words: "looks right" } });
  });

  test("a word asked for before the answer puts the question again; Take it out puts the plan back under the word", () => {
    const { home } = changedOnTheLaptop();
    expect(next(home.dir).ask_type).toBe("lead-plan-change");
    const early = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(early.status).not.toBe(0);
    expect(String(early.json?.error)).toMatch(new RegExp(`^Before I write refunds's sign-off: ${QUESTION.source.slice(1)}`));
    // A word the lead asked for is the step here: its two answers, and no Not now.
    expect((early.json?.choices as Array<{ label: string }>).map((choice) => choice.label)).toEqual(["Keep it", "Take it out"]);
    expect(early.json?.ask_type).toBe("lead-plan-change");
    expect(String(early.json?.after_answer)).toContain("sign-off refunds");
    const out = (early.json?.choices as Array<{ label: string; command: string }>).find((choice) => choice.label === "Take it out")!;
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(out.command)], home.dir).status).toBe(0);
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(String(signed.json?.notice)).toEndWith("The plan in checkout-api is back as you last had it. The change by lead-laptop stays in its history.");
    const word = planWordAt(home, "refunds") as Record<string, unknown>;
    expect(word.turned_down).toBeUndefined();
    expect(word.signoff).toMatchObject({ words: "looks right" });
  });

  test("a share over a tip that is not a plan, carrying a change this computer did not write, asks about it first", () => {
    const { home, hosts } = changedOnTheLaptop();
    notAPlanAt(hosts["checkout-api"], home.id8, true);
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status).not.toBe(0);
    expect(String(shared.json?.error)).toMatch(/^The plan of \S+ in checkout-api has a change that was not made here: lead-laptop, /);
    expect(shared.json?.ask_type).toBe("lead-plan-change");
    expect(String(shared.json?.after_answer)).toContain("share --plan");
    const keep = (shared.json?.choices as Array<{ label: string; command: string }>)[0];
    expect(run(UNIT, ["plan-change", "keep", "--tip", tipOf(keep.command)], home.dir).status).toBe(0);
    const again = run(UNIT, ["share", "--plan"], home.dir);
    expect(again.status, again.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ turned_down: { words: "from the laptop" } });
  });

  test("several changes are listed one a line, oldest first, and asked about as one", () => {
    const { home, laptop } = changedOnTheLaptop();
    expect(run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], laptop).status).toBe(0);
    const ask = next(home.dir);
    const lines = String(ask.question).split("\n");
    expect(lines[0]).toMatch(/^The plan of \S+ in checkout-api has 2 changes that were not made here:$/);
    expect(lines[1]).toMatch(/^- lead-laptop, \d{1,2} [A-Z][a-z]{2}, "refunds turned down in billing"$/);
    expect(lines[2]).toMatch(/^- lead-laptop, \d{1,2} [A-Z][a-z]{2}, "checkout-api counted merged for refunds"$/);
    expect(lines.at(-1)).toBe("Keep them?");
    expect((ask.choices as Array<{ label: string }>).map((choice) => choice.label)).toEqual(["Keep them", "Take them out", "Not now"]);
  });

  test("a history put in place of the one this computer wrote is asked about, never carried on from", () => {
    const { home, hosts } = refundsPushed();
    planChangedOnHost(hosts["checkout-api"], home.id8, "refunds signed off", (plan) => {
      plan.units[0].word = { ...plan.units[0].word, signoff: { words: "not the lead's", at: "2026-11-17T09:00:00.000Z" } };
    });
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    expect(String(ask.question)).toMatch(
      /^The plan of \S+ in checkout-api has a change that was not made here: someone, \d{1,2} [A-Z][a-z]{2}, "refunds signed off"\. Keep that change\?$/,
    );
    expect(JSON.stringify(ask)).not.toContain("This computer carries on from it.");
  });

  test("after Take it out, a share leaves none of that change on the plan, and says it is back", () => {
    const { home } = changedOnTheLaptop();
    const dependencies = join(seededRecordDir(home.dir), "inception", "units-generation", "unit-of-work-dependency.md");
    writeFileSync(dependencies, readFileSync(dependencies, "utf-8").replace("```\n", "  - name: audit-log\n    kind: service\n    repos: [billing]\n    depends_on: []\n```\n"));
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.json?.ask_type, shared.out).toBe("lead-plan-change");
    const out = (shared.json?.choices as Array<{ label: string; command: string }>).find((choice) => choice.label === "Take it out")!;
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(out.command)], home.dir).status).toBe(0);
    const again = run(UNIT, ["share", "--plan"], home.dir);
    expect(again.status, again.out).toBe(0);
    expect(String(again.json?.notice)).toContain("The plan in checkout-api is back as you last had it. The change by lead-laptop stays in its history.");
    expect((planWordAt(home, "refunds") as Record<string, unknown>).turned_down).toBeUndefined();
    const plan = JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as { units: Array<{ name: string }> };
    expect(plan.units.map((unit) => unit.name)).toContain("audit-log");
    expect(next(home.dir).ask_type).not.toBe("lead-plan-change");
  });

  test("after Take it out and a word, the Units, repositories, record places and skeleton that change made are as this computer had them", () => {
    const { home, hosts } = refundsPushed();
    const host = hosts["checkout-api"];
    const planNow = (): HandPlan => JSON.parse(git(host, ["show", `${planRefOf(home.id8)}:plan.json`]));
    const before = planNow();
    planChangedOnHost(host, home.id8, "the plan by hand", (plan) => {
      plan.units.push({ name: "audit-log", waits_on: [], repos: ["billing"], record: "billing", word: {} });
      plan.units[2].waits_on = [];
      plan.units[1].record = "billing";
      plan.repos = plan.repos.map((repo) => (repo.name === "billing" ? { ...repo, address: `file://${repo.address}` } : repo));
      plan.skeleton = plan.skeleton === null ? "reporting" : null;
    }, true);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    const out = (ask.choices as Array<{ label: string; command: string }>).find((choice) => choice.label === "Take it out")!;
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(out.command)], home.dir).status).toBe(0);
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(String(signed.json?.notice)).toEndWith("The plan in checkout-api is back as you last had it. The change by someone stays in its history.");
    const after = planNow();
    const shape = (plan: HandPlan) => ({ ...plan, version: 0, units: plan.units.map(({ word: _, ...unit }) => unit) });
    expect(shape(after)).toEqual(shape(before));
    expect(after.units[0].word).toMatchObject({ signoff: { words: "looks right" } });
  });

  test("an approved change the question stops says nothing of its own, and goes on the plan after the answer", () => {
    const { home } = changedOnTheLaptop();
    writeFileSync(join(seededRecordDir(home.dir), "inception", "requirements-analysis", "requirements.md"), "# Requirements\n\nFR1 refunds, in the lead's new words.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    expect(JSON.stringify(ask)).not.toContain("kept changing");
    const keep = (ask.choices as Array<{ label: string; command: string }>)[0];
    expect(run(UNIT, ["plan-change", "keep", "--tip", tipOf(keep.command)], home.dir).status).toBe(0);
    expect(notices(next(home.dir)).join(" ")).toContain("The requirements you changed are on the plan now, for refunds.");
  });

  test("the sign-off setting asked for before the answer puts the question again, and goes on the plan with the answer", () => {
    const { home } = changedOnTheLaptop();
    expect(next(home.dir).ask_type).toBe("lead-plan-change");
    const set = run(UNIT, ["lead-sign-off", "on"], home.dir);
    expect(set.status).not.toBe(0);
    expect(String(set.json?.error)).toStartWith("Before I write the sign-off setting: The plan of ");
    expect(set.json?.ask_type).toBe("lead-plan-change");
    expect(String(set.json?.after_answer)).toContain("lead-sign-off on");
    const keep = (set.json?.choices as Array<{ label: string; command: string }>)[0];
    expect(run(UNIT, ["plan-change", "keep", "--tip", tipOf(keep.command)], home.dir).status).toBe(0);
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    const plan = JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as { settings: Record<string, string> };
    expect(plan.settings["Lead Sign-off"]).toBe("on");
  });

  // Not now, typed in the lead's own words or picked in the question box, is their answer: the question is not put
  // again, the board says it waits, and a later chat's board offers it once.
  for (const how of ["typed", "picked"] as const) {
    test(`Not now ${how}: not asked again, the board and status say it waits, a later chat offers it once with each choice's detail, and nothing goes on the plan until Keep`, () => {
      const { home, alice } = changedOnTheLaptop();
      const chat = `t-plan-change-not-now-${how}`;
      says(home.dir, chat, "/aidlc");
      const ask = next(home.dir, personsChat(chat));
      expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
      expect(String(ask.question)).toMatch(QUESTION);
      expect(choicesOf(ask)).toEqual([["Keep it", KEEP], ["Take it out", TAKE_OUT], ["Not now", NOT_NOW]]);
      const tip = planTip(home);
      if (how === "typed") says(home.dir, chat, "later");
      else picks(home.dir, chat, ask, "Not now");
      for (let step = 1; step <= 2; step++) {
        const board = next(home.dir, personsChat(chat));
        expect([board.kind, lastLine(board), planOffers(board)], JSON.stringify(board)).toEqual(["print", WAITS, []]);
      }
      expect(run(ORCH, ["team-board"], home.dir).out).toContain(WAITS);
      expect(run(UTILITY, ["status"], home.dir, personsChat(chat)).out).toContain(WAITS);
      expect(run(UTILITY, ["status"], alice).out).not.toContain("not made here");
      const later = `${chat}-later`;
      says(home.dir, later, "/aidlc");
      const offered = planOffers(next(home.dir, personsChat(later), [], ORCH, { lookAgain: false }));
      expect(offered.map((offer) => [offer.question, offer.choices.map((choice) => [choice.label, choice.detail])]))
        .toEqual([[String(ask.question), [["Keep it", KEEP], ["Take it out", TAKE_OUT], ["Not now", NOT_NOW]]]]);
      expect(planOffers(next(home.dir, personsChat(later)))).toEqual([]);
      expect(planTip(home)).toBe(tip);
      expect(run(UNIT, ["plan-change", "keep", "--tip", tipOf(offered[0].choices[0].command ?? "")], home.dir).status).toBe(0);
      expect(String(next(home.dir, personsChat(later)).narration)).not.toContain("not made here");
      expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
      const plan = JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as { settings: Record<string, string> };
      expect(plan.settings["Lead Sign-off"]).toBe("on");
      expect(planWordAt(home, "refunds")).toMatchObject({ turned_down: { words: "from the laptop" } });
    });
  }

  // A newer change from the laptop on top of one the lead said to take out, before any word of theirs is written.
  function newerOverTakenOut() {
    const { home, laptop } = changedOnTheLaptop();
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(commandOf(next(home.dir), "Take it out"))], home.dir).status).toBe(0);
    expect(run(UNIT, ["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], laptop).status).toBe(0);
    return { home, newer: next(home.dir) };
  }

  test("Take it out, then a newer change: the newer is asked alone, its Keep says the one taken out stays too, and Take it out of it puts the plan back under both", () => {
    const { home, newer } = newerOverTakenOut();
    expect(String(newer.question), JSON.stringify(newer)).toMatch(
      /^The plan of \S+ in checkout-api has a change that was not made here: lead-laptop, \d{1,2} [A-Z][a-z]{2}, "checkout-api counted merged for refunds"\. Keep that change\?$/,
    );
    expect(choicesOf(newer)[0]).toEqual(["Keep it", `${KEEP} The change you said to take out stays in the plan too.`]);
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(commandOf(newer, "Take it out"))], home.dir).status).toBe(0);
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(String(signed.json?.notice)).toEndWith("The plan in checkout-api is back as you last had it. The 2 changes stay in its history.");
    const word = planWordAt(home, "refunds") as Record<string, unknown>;
    expect([word.turned_down, word.said_merged]).toEqual([undefined, undefined]);
    expect(word.signoff).toMatchObject({ words: "looks right" });
  });

  test("Keep of a newer change over one said to take out keeps both, and the lead's next word goes on top", () => {
    const { home, newer } = newerOverTakenOut();
    expect(run(UNIT, ["plan-change", "keep", "--tip", tipOf(commandOf(newer, "Keep it"))], home.dir).status).toBe(0);
    const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(signed.status, signed.out).toBe(0);
    expect(String(signed.json?.notice)).not.toContain("is back as you last had it");
    expect(planWordAt(home, "refunds")).toMatchObject({
      turned_down: { words: "from the laptop" }, said_merged: [{ repo: "checkout-api" }], signoff: { words: "looks right" },
    });
  });

  test("an unattended run is not asked: its board says it waits, offers it, and its note names both answers until one is given", () => {
    const { home } = changedOnTheLaptop();
    const unattended = { ...ENV, AIDLC_SESSION_OVERRIDE: "t-plan-change-unattended", AIDLC_UNATTENDED: "1" };
    const board = next(home.dir, unattended);
    expect([board.kind, lastLine(board), planOffers(board).length], JSON.stringify(board)).toEqual(["print", WAITS, 1]);
    const tip = planTip(home);
    expect(String(board.board_note)).toContain(`plan-change keep --tip ${tip}\` to keep it or \``);
    expect(String(board.board_note)).toContain(`plan-change take-out --tip ${tip}\` to take it out.`);
    expect(run(UNIT, ["plan-change", "keep", "--tip", tip], home.dir).status).toBe(0);
    expect(String(next(home.dir, unattended).board_note)).not.toContain("plan-change");
  });
});

// A change on the plan by someone with push access, by hand: plan.json as
// `edit` leaves it, in a commit on the tip (`onTop`), else as a history of its
// own in place of the plan's.
type HandPlan = {
  units: Array<{ name: string; waits_on: string[]; repos: string[]; record: string; word: Record<string, unknown> }>;
  repos: Array<{ name: string; address: string | null }>;
  skeleton: string | null;
};
function planChangedOnHost(host: string, id8: string, what: string, edit: (plan: HandPlan) => void, onTop = false): void {
  const out = (args: string[], input?: string): string => spawnSync("git", args, { cwd: host, encoding: "utf-8", env: SOMEONE, input }).stdout.trim();
  const tip = git(host, ["rev-parse", planRefOf(id8)]);
  const plan = JSON.parse(git(host, ["show", `${tip}:plan.json`])) as HandPlan;
  edit(plan);
  const blob = out(["hash-object", "-w", "--stdin"], `${JSON.stringify(plan, null, 2)}\n`);
  const entries = out(["ls-tree", tip]).split("\n").map((line) => (line.endsWith("\tplan.json") ? `100644 blob ${blob}\tplan.json` : line));
  const tree = out(["mktree"], `${entries.join("\n")}\n`);
  git(host, ["update-ref", planRefOf(id8), out(["commit-tree", tree, ...(onTop ? ["-p", tip] : []), "-m", what])]);
}

// A commit at the plan's ref that is not a plan, as a push by hand can leave it (on the plan as it was, with `onTop`).
const SOMEONE = { ...GIT_ENV, GIT_AUTHOR_NAME: "someone", GIT_AUTHOR_EMAIL: "someone@example.test", GIT_COMMITTER_NAME: "someone", GIT_COMMITTER_EMAIL: "someone@example.test" };
function notAPlanAt(host: string, id8: string, onTop = false): void {
  const out = (args: string[], input?: string): string => spawnSync("git", args, { cwd: host, encoding: "utf-8", env: SOMEONE, input }).stdout.trim();
  const blob = out(["hash-object", "-w", "--stdin"], "not a plan\n");
  const tree = out(["mktree"], `100644 blob ${blob}\tREADME\n`);
  const parent = onTop ? ["-p", git(host, ["rev-parse", planRefOf(id8)])] : [];
  git(host, ["update-ref", planRefOf(id8), out(["commit-tree", tree, ...parent, "-m", "notes"])]);
}

describe("a moved plan whose note cannot be followed here", () => {
  test("is said in one shape by every caller, each naming what it did not do and its own way on", () => {
    const at = { label: "checkout", repo: "billing", address: "https://lead:tok3n@git.example.invalid/billing.git" };
    expect(planNotFollowedLine({ kind: "unread", ...at, said: "fatal: repository not found." }, "refunds's sign-off is not written", "Say when to try again."))
      .toBe("The plan of checkout moved to billing (https://***@git.example.invalid/billing.git), which could not be read (fatal: repository not found), so refunds's sign-off is not written. Say when to try again.");
    expect(planNotFollowedLine({ kind: "unread", ...at, said: null }, "the plan is not shared", "Say when to try again."))
      .toContain("which could not be read (it did not answer in time), so the plan is not shared.");
    const empty = { kind: "not-followed" as const, ...at, holds: "nothing" as const };
    expect(planNotFollowedLine(empty, "the merge of refunds is not written", planShareAgainOffer(empty, "checkout-api")))
      .toBe("The plan of checkout says it moved, but billing does not hold it, so the merge of refunds is not written. I can share the plan again in billing from your own record here: say if you want that.");
    const other = { ...empty, holds: "other" as const };
    expect(planNotFollowedLine(other, "the plan is not shared", planShareAgainOffer(other, "checkout-api")))
      .toBe("The plan of checkout says it moved, but billing does not hold it, so the plan is not shared. I can share the plan again in checkout-api, over the note that it moved, from your own record here: say if you want that.");
  });
});

// The move as the plan writer makes it, made by hand at the hosts: at `to`
// the plan as one commit on the old tip naming `to` as its own, at the old
// place a pointer on top of the old plan, and the moving computer's Home
// Location the new address.
function movedByHand(home: ReturnType<typeof refundsTaken>["home"], to: string): void {
  const lead = { ...GIT_ENV, GIT_AUTHOR_NAME: "lead", GIT_AUTHOR_EMAIL: "lead@example.test", GIT_COMMITTER_NAME: "lead", GIT_COMMITTER_EMAIL: "lead@example.test" };
  const at = (host: string) => (args: string[], input?: string): string =>
    spawnSync("git", args, { cwd: host, encoding: "utf-8", env: lead, input }).stdout.trim();
  const old = at(home.hosts["checkout-api"]);
  const fresh = at(home.hosts[to]);
  const ref = planRefOf(home.id8);
  const tip = old(["rev-parse", ref]);
  fresh(["fetch", "-q", home.hosts["checkout-api"], `${ref}:${ref}`]);
  const plan = JSON.parse(fresh(["show", `${tip}:plan.json`])) as HandPlan & { version: number; plan_repo: unknown; work: { label: string } };
  plan.plan_repo = { name: to, address: home.hosts[to] };
  plan.version += 1;
  const blob = fresh(["hash-object", "-w", "--stdin"], `${JSON.stringify(plan, null, 2)}\n`);
  const entries = fresh(["ls-tree", tip]).split("\n").map((line) => (line.endsWith("\tplan.json") ? `100644 blob ${blob}\tplan.json` : line));
  const moved = fresh(["commit-tree", fresh(["mktree"], `${entries.join("\n")}\n`), "-p", tip, "-m", `aidlc plan ${plan.work.label} ${plan.version}: shared again`]);
  fresh(["update-ref", ref, moved]);
  const pointer = { format: 1, work: plan.work, moved_to: { name: to, address: home.hosts[to] } };
  const note = old(["hash-object", "-w", "--stdin"], `${JSON.stringify(pointer, null, 2)}\n`);
  old(["update-ref", ref, old(["commit-tree", old(["mktree"], `100644 blob ${note}\tplan.json\n`), "-p", tip, "-m", `aidlc plan ${plan.work.label}: moved to ${to}`])]);
  followedTo(home.dir, home.hosts[to]);
}

// A computer of the lead's whose Home Location names `address`, as the
// plan writer's follow leaves it.
function followedTo(dir: string, address: string): void {
  const state = seededStateFile(dir);
  writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \*\*Home Location\*\*: .*$/m, `- **Home Location**: ${address}`));
}

const planAtHost = (host: string, id8: string): HandPlan & { plan_repo: { name: string } } =>
  JSON.parse(git(host, ["show", `${planRefOf(id8)}:plan.json`]));

describe("a plan moved to another repository, at the lead's other computers", () => {
  test("a word asked for at the lead's other computer follows it there, never with the offer to share the plan again", () => {
    const { home, hosts } = refundsPushed();
    const laptop = leadsLaptop(home);
    next(laptop);
    movedByHand(home, "billing");
    const set = run(UNIT, ["lead-sign-off", "on"], laptop);
    expect(set.status, set.out).toBe(0);
    expect(set.out).not.toContain("share the plan again");
    expect(set.out).not.toContain("could not be read");
    expect(planAtHost(hosts.billing, home.id8)).toMatchObject({ plan_repo: { name: "billing" }, settings: { "Lead Sign-off": "on" } });
    expect(JSON.parse(git(hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`]))).toHaveProperty("moved_to");
  });

  test("a co-lead's computer with a merge to write follows it there, and says no offer to share again", () => {
    const { home, hosts } = refundsPushed();
    const colead = leadsLaptop(home);
    // The co-lead has the code repositories, as the lead does, so its look sees their merges.
    for (const name of ["checkout-api", "billing"] as const) cloneCode(hosts[name], colead, name, "co-lead");
    next(colead);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    movedByHand(home, "billing");
    // The look that finds the note follows it; the merge is written at the place it moved to.
    for (const step of [next(colead), next(colead)]) {
      expect(step.ask_type, JSON.stringify(step)).not.toBe("lead-plan-change");
      expect(JSON.stringify(step)).not.toContain("Do you want me to share the plan?");
      expect(JSON.stringify(step)).not.toContain("share the plan again");
      expect(JSON.stringify(step)).not.toContain("could not be written on the plan");
    }
    expect(planAtHost(hosts.billing, home.id8).units.find((unit) => unit.name === "refunds")?.word).toMatchObject({ done: true });
    expect(JSON.parse(git(hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`]))).toHaveProperty("moved_to");
  });

  // The lead's other computer, its baseline read, after a move made on the lead's computer.
  function laptopAfterTheMove() {
    const { home, hosts } = refundsPushed();
    const laptop = leadsLaptop(home);
    next(laptop);
    movedByHand(home, "billing");
    return { home, hosts, laptop };
  }

  test("a word where the place the note names cannot be read says so, names what is not written, and keeps the way on", () => {
    const { hosts, laptop } = laptopAfterTheMove();
    renameSync(hosts.billing, `${hosts.billing}-gone`);
    const released = run(UNIT, ["release", "refunds"], laptop);
    expect(released.status, released.out).not.toBe(0);
    expect(String(released.json?.error)).toMatch(
      /^The plan of \S+ moved to billing \(.+\), which could not be read \(.+\), so refunds's reopening is not written\. Say when to try again\.$/,
    );
  });

  test("a word where the place the note names holds no plan offers to share it again there, then the word", () => {
    const { home, hosts, laptop } = laptopAfterTheMove();
    git(hosts.billing, ["update-ref", "-d", planRefOf(home.id8)]);
    const released = run(UNIT, ["release", "refunds"], laptop);
    expect(released.status, released.out).not.toBe(0);
    expect(String(released.json?.error)).toMatch(
      /^The plan of \S+ says it moved, but billing does not hold it, so refunds's reopening is not written\. I can share the plan again in billing from your own record here: say if you want that\.$/,
    );
    const onYes = String(released.json?.on_yes);
    expect(onYes).toContain("unit share --plan --repo billing");
    expect(onYes.indexOf("release refunds")).toBeGreaterThan(onYes.indexOf("unit share --plan --repo billing"));
  });

  test("a word where the place the note names holds something else offers to share it again over the note, then the word", () => {
    const { home, hosts, laptop } = laptopAfterTheMove();
    notAPlanAt(hosts.billing, home.id8);
    const released = run(UNIT, ["release", "refunds"], laptop);
    expect(released.status, released.out).not.toBe(0);
    expect(String(released.json?.error)).toMatch(
      /^The plan of \S+ says it moved, but billing does not hold it, so refunds's reopening is not written\. I can share the plan again in checkout-api, over the note that it moved, from your own record here: say if you want that\.$/,
    );
    expect(String(released.json?.on_yes)).toContain("unit share --plan --repo checkout-api");
  });

  test("once this computer follows it, the move itself is never asked about: no Keep it or Take it out for it", () => {
    const { home, hosts } = refundsPushed();
    const laptop = leadsLaptop(home);
    next(laptop);
    movedByHand(home, "billing");
    followedTo(laptop, hosts.billing);
    const step = next(laptop);
    expect(step.ask_type, JSON.stringify(step)).not.toBe("lead-plan-change");
    expect(JSON.stringify(step)).not.toContain("Take it out");
  });

  // A word the moving computer wrote before the move, unseen here.
  function changedThenMoved() {
    const { home, hosts } = refundsPushed();
    const laptop = leadsLaptop(home);
    next(laptop);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir).status).toBe(0);
    movedByHand(home, "billing");
    followedTo(laptop, hosts.billing);
    return { home, hosts, laptop, ask: next(laptop) };
  }

  test("a change the moving computer made before the move is asked about alone", () => {
    const { ask } = changedThenMoved();
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    expect(String(ask.question)).toMatch(/has a change that was not made here: lead, \d{1,2} [A-Z][a-z]{2}, "refunds turned down in billing"\. Keep that change\?$/);
  });

  test("Take it out of a change made before the move puts the plan back where it is now, never where it was", () => {
    const { home, hosts, laptop, ask } = changedThenMoved();
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    const out = (ask.choices as Array<{ label: string; command: string }>).find((choice) => choice.label.startsWith("Take"))!;
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(out.command)], laptop).status).toBe(0);
    const set = run(UNIT, ["lead-sign-off", "on"], laptop);
    expect(set.status, set.out).toBe(0);
    const plan = planAtHost(hosts.billing, home.id8);
    expect(plan.plan_repo.name).toBe("billing");
    expect(plan.units.find((unit) => unit.name === "refunds")?.word.turned_down).toBeUndefined();
  });

  test("Take it out, then the plan moved on top of that change: nothing more is asked, and the next word puts it back where the plan is now", () => {
    const { home, hosts } = refundsPushed();
    const laptop = leadsLaptop(home);
    next(laptop);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir).status).toBe(0);
    const ask = next(laptop);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("lead-plan-change");
    expect(run(UNIT, ["plan-change", "take-out", "--tip", tipOf(commandOf(ask, "Take it out"))], laptop).status).toBe(0);
    movedByHand(home, "billing");
    followedTo(laptop, hosts.billing);
    const after = next(laptop);
    expect(after.ask_type, JSON.stringify(after)).not.toBe("lead-plan-change");
    const set = run(UNIT, ["lead-sign-off", "on"], laptop);
    expect(set.status, set.out).toBe(0);
    const plan = planAtHost(hosts.billing, home.id8);
    expect(plan.plan_repo.name).toBe("billing");
    expect(plan.units.find((unit) => unit.name === "refunds")?.word.turned_down).toBeUndefined();
  });
});

describe("a plan to share again before the lead's word goes on it", () => {
  test("over a tip that is not a plan: the stop names the share, then the word; after the share the word is written with the lead's words", () => {
    const { home, hosts } = refundsPushed();
    notAPlanAt(hosts["checkout-api"], home.id8);
    const down = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(down.status).not.toBe(0);
    expect(down.json?.error).toBe("The plan in checkout-api could not be read: what is there is not a plan this AI-DLC can read. " +
      "I can share the plan again from your own record here, as a new commit over what is there: say if you want that.");
    const onYes = String(down.json?.on_yes);
    expect(onYes.indexOf("unit share --plan")).toBeGreaterThan(-1);
    expect(onYes.indexOf("turned-down refunds --repo billing")).toBeGreaterThan(onYes.indexOf("unit share --plan"));
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    const again = run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "the totals are wrong"], home.dir);
    expect(again.status, again.out).toBe(0);
    expect(planWordAt(home, "refunds")).toMatchObject({ turned_down: { words: "the totals are wrong" } });
  });

  test("a plan gone from its repository: the stop says so with the same way on, and a word that still does not go after the share says why", () => {
    const { home, hosts } = refundsPushed();
    git(hosts["checkout-api"], ["update-ref", "-d", planRefOf(home.id8)]);
    const down = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(down.status).not.toBe(0);
    expect(String(down.json?.error)).toMatch(/^The plan of \S+ is no longer in checkout-api\. I can share it again from your own record here: say if you want that\.$/);
    expect(String(down.json?.on_yes)).toContain("sign-off refunds");
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const still = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
    expect(still.status).not.toBe(0);
    expect(String(still.json?.error)).toEndWith("so refunds's sign-off is not written. Say when to try again, or name another repository everyone " +
      "who takes a Unit can read and I will move the plan there.");
  });

  test("a merge the lead's look sees while the plan is gone from its repository: said once in the chat, with the share as the way on", () => {
    const { home, hosts } = refundsPushed();
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    git(hosts["checkout-api"], ["update-ref", "-d", planRefOf(home.id8)]);
    const chat = { ...ENV, AIDLC_SESSION_OVERRIDE: "lead-chat" };
    const gone = /^The plan of \S+ is no longer in checkout-api\. I can share it again from your own record here: say if you want that\.$/;
    const step = next(home.dir, chat);
    expect(notices(step).filter((line) => gone.test(line)), JSON.stringify(step)).toHaveLength(1);
    expect(JSON.stringify(step)).toContain("unit share --plan");
    expect(notices(next(home.dir, chat)).filter((line) => gone.test(line))).toEqual([]);
  });
});

describe("a practice kept at the lead's project", () => {
  test("that the plan's repository does not take is said once, with the share that carries it", () => {
    const { home, hosts } = refundsPushed();
    const hook = join(hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'plans are read only here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const path = writeLearningsSelections(home.dir, {
      space: "default", intent: HOME_RECORD, stage_slug: "functional-design",
      selections: [{ candidate_id: "c1", type: "learning", scope: "project", heading: "Corrections", text: "Keep refund handlers thin", source: "orchestrator" }],
    });
    const kept = run(join(AIDLC_SRC, "tools", "aidlc-learnings.ts"), ["persist", "--slug", "functional-design", "--selections-json", path], home.dir);
    expect(kept.status, kept.out).toBe(0);
    expect(kept.json?.rule_learned).toBe(1);
    expect(kept.json?.notes).toEqual([
      expect.stringMatching(/^checkout-api did not take the change to the plan \(.*plans are read only here.*\), so the practice you chose is not written\. Say when to try again, or name another repository everyone who takes a Unit can read and I will move the plan there\.$/s),
    ]);
    expect(String(kept.json?.again)).toContain("unit share --plan");
  });
});

describe("the walking skeleton's code", () => {
  test("is in main only once every file it wrote is on main's branch as it is here", () => {
    const home = makeHome({ repos: {} });
    const manifest = join(seededRecordDir(home.dir), "construction", "skeleton", "code-generation", "source-manifest.json");
    mkdirSync(join(manifest, ".."), { recursive: true });
    writeFileSync(manifest, `${JSON.stringify({ stage: "code-generation", unit: "skeleton", version: 1, writes: [{ path: "src/skeleton.ts" }] }, null, 2)}\n`);
    git(home.dir, ["switch", "-q", "-c", "aidlc-plan-skeleton"]);
    mkdirSync(join(home.dir, "src"), { recursive: true });
    writeFileSync(join(home.dir, "src", "skeleton.ts"), "export const skeleton = 1;\n");
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "the skeleton"]);
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton"]);
    expect(seededStateFile(home.dir)).toBeString();
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(false);
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton:main"]);
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(true);
    // Each side is read in one git call for every 8,000 characters of paths: a folder claimed with its slash and a
    // file in it claimed too, names a shell or a pattern would read as more than text, and a second call's paths give
    // the answer they give read one file at a time.
    // The accented name is built from its code points, so this file keeps to keyboard characters.
    const accented = `src/unicod${String.fromCharCode(0xe9)}-na${String.fromCharCode(0xef)}ve.ts`;
    const odd = ["src/with space [id] {brace} #hash +plus 'quote'.ts", accented, "src/-leading-dash.ts"];
    const many = Array.from({ length: 130 }, (_, n) => `lib/batch/a-long-file-name-to-fill-the-command-line-of-the-call-${String(n).padStart(3, "0")}.ts`);
    mkdirSync(join(home.dir, "lib", "batch"), { recursive: true });
    for (const path of [...odd, ...many]) writeFileSync(join(home.dir, path), `export const at = ${JSON.stringify(path)};\n`);
    const writes = [{ path: "src/" }, { path: "src/skeleton.ts" }, ...[...odd, ...many].map((path) => ({ path }))];
    writeFileSync(manifest, `${JSON.stringify({ stage: "code-generation", unit: "skeleton", version: 1, writes }, null, 2)}\n`);
    const commit = (message: string): void => {
      git(home.dir, ["add", "-A"]);
      git(home.dir, ["commit", "-q", "-m", message]);
    };
    commit("more of the skeleton");
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton"]);
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(false);
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton:main"]);
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(true);
    // The folder is compared whole: a file in it that no claim names, committed here and not on main, holds it back.
    writeFileSync(join(home.dir, "src", "unnamed.ts"), "export const unnamed = 1;\n");
    commit("a file in the skeleton's folder");
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(false);
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton:main"]);
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(true);
    // The second call's last file, changed here and not on main, holds it back.
    writeFileSync(join(home.dir, many[many.length - 1]), "export const at = 2;\n");
    commit("the last file changed");
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(false);
    git(home.dir, ["push", "-q", "origin", "aidlc-plan-skeleton:main"]);
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(true);
    // A path the one call does not list (as a name spelled other than the tree spells it, or every path of a call
    // that fails) is read the old way, one git rev-parse each, and answers as it did: a git that reads a name ending
    // in -g and a commit's short id as that commit, where no committed file has the name, finds it, and git ls-tree
    // lists nothing.
    const named = `docs/notes-g${git(home.dir, ["rev-parse", "--short=7", "HEAD"])}`;
    mkdirSync(join(home.dir, "docs"), { recursive: true });
    writeFileSync(join(home.dir, named), "notes\n");
    writeFileSync(manifest, `${JSON.stringify({ stage: "code-generation", unit: "skeleton", version: 1, writes: [...writes, { path: named }] }, null, 2)}\n`);
    const oldRead = (at: string): string => spawnSync("git", ["rev-parse", "--verify", "--quiet", `${at}:${named}`], { cwd: home.dir, encoding: "utf-8", env: GIT_ENV }).stdout.trim();
    expect(skeletonCodeInMain(home.dir, "skeleton")).toBe(oldRead("HEAD") !== "" && oldRead("refs/remotes/origin/main") === oldRead("HEAD"));
  });
});

describe("a team reads a merge with its own git", () => {
  test("the Unit waiting on a merged one opens for a team that has its repositories, before the lead's look", () => {
    const { home, hosts } = refundsPushed();
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    const dan = teamWorkspace(hosts, "dan", ["checkout-api", "billing"]);
    const took = run(UNIT, ["take", "reporting", "--plan", home.id8, "--from", hosts["checkout-api"]], dan);
    expect(took.status, took.out).toBe(0);
    expect(planWordAt(home, "refunds")?.done).toBeUndefined();
  });
});

describe("a record repository that does not answer", () => {
  test("keeps its own Unit's row as last read; the Units whose records answered get their merge written", () => {
    const home = makePlanHome();
    const { hosts } = home;
    const alice = teamWorkspace(hosts, "alice", ["checkout-api", "billing"]);
    inSpace(alice, "payments");
    expect(run(UNIT, ["take", "refunds", "--plan", home.id8, "--from", hosts["checkout-api"]], alice).status).toBe(0);
    codeGenerated(alice, buildRecordOf(alice, "payments", "refunds"));
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const bob = teamWorkspace(hosts, "bob", ["checkout-web"]);
    const took = run(UNIT, ["take", "checkout-ui", "--plan", home.id8, "--from", hosts["checkout-api"]], bob);
    expect(took.status, took.out).toBe(0);
    expect(recordHostOf(home, "checkout-ui")).toBe(hosts["checkout-web"]);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    renameSync(hosts["checkout-web"], `${hosts["checkout-web"]}-gone`);
    // Taken as it is: checkout-web stays away on purpose, and a look once more would miss it the same way.
    next(home.dir, ENV, [], ORCH, { lookAgain: false });
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
  });
});

describe("which take and push a word is for", () => {
  const view = (generation: number, heads: Record<string, string>): UnitClaimView => ({
    unit: "refunds", status: "claimed", owner: "payments", generation, nonce: "n", oid: "o", ref: "r",
    payload: {
      version: 1, status: "claimed", owner: "payments", space: "default", intent_uuid: "u", intent_id8: "i", unit: "refunds",
      generation, nonce: "n", base_oid: "", integration_ref: "", claim_ref: "r", predecessor_oid: null, gate_rhythm: "per-stage",
      result: { by: "alice", outputs: [], repos: Object.entries(heads).map(([repo, head]) => ({ repo, branch: "refunds", base: "b", heads: [head], paths: { [`src/${repo}.ts`]: head } })) },
    },
  });
  const word: UnitWord = {
    generation: 1,
    verdicts: [{ repo: "billing", head: "h1", merged: true }],
    turned_down: { repo: "billing", heads: { billing: "h1" }, words: "no", at: "t" },
    signoff: { words: "ok", at: "t" },
  };

  test("a word holds for its take and push; a new push clears the turn-down, the verdicts and the sign-off", () => {
    const files = resultFiles(view(1, { billing: "h1" }).payload);
    const signed: UnitWord = { ...word, signoff: { words: "ok", at: "t", files } };
    expect(viewWithWord(view(1, { billing: "h1" }), signed).payload).toMatchObject({ turned_down: { words: "no" }, signoff: { words: "ok" } });
    const pushedAgain = viewWithWord(view(1, { billing: "h2" }), signed).payload;
    expect(pushedAgain.turned_down).toBeUndefined();
    expect(pushedAgain.verdicts).toBeUndefined();
    expect(pushedAgain.signoff).toBeUndefined();
  });

  test("a sign-off holds for the same changes in the same repos and for a Unit already done; one with no files, as an earlier release wrote it, holds for the take", () => {
    const both = view(1, { billing: "h1", web: "w1" });
    const signed: UnitWord = { generation: 1, signoff: { words: "ok", at: "t", files: resultFiles(both.payload) } };
    expect(viewWithWord(view(1, { web: "w1", billing: "h1" }), signed).payload.signoff).toBeDefined();
    // A push that only moves the head.
    both.payload.result!.repos[0].heads.push("notes");
    expect(viewWithWord(both, signed).payload.signoff).toBeDefined();
    expect(viewWithWord(view(1, { billing: "h1" }), signed).payload.signoff).toBeUndefined();
    expect(viewWithWord(view(1, { billing: "h1", web: "w1", api: "a1" }), signed).payload.signoff).toBeUndefined();
    expect(viewWithWord(view(1, { billing: "h1" }), { ...signed, done: true }).payload.signoff).toBeDefined();
    expect(viewWithWord(view(1, { billing: "h1" }), word).payload.signoff).toBeDefined();
    expect(viewWithWord(view(1, { billing: "h2" }), word).payload.signoff).toBeDefined();
  });

  test("a new take starts clean, a send-back from Build and Test hides the result, and an open-again reads as given back", () => {
    expect(viewWithWord(view(2, { billing: "h1" }), { ...word, done: true }).payload.signoff).toBeUndefined();
    const sent = viewWithWord(view(1, { billing: "h1" }), { generation: 1, done: true, turned_down: { repo: "", heads: { billing: "h1" }, words: "fails", at: "t", from: "build-and-test" } });
    expect(sent.payload.result).toBeUndefined();
    expect(sent.payload.done).toBeUndefined();
    const opened = viewWithWord(view(1, { billing: "h1" }), { generation: 1, open_again: { at: "t" } });
    expect([opened.status, opened.payload.open_again, opened.payload.status]).toEqual(["released", { at: "t" }, "claimed"]);
  });
});

describe("the lead's words in a checkout that does not lead the work", () => {
  const TEAMMATE = "This checkout did not make this work's plan, so the lead's own questions are not put here.";
  const asked = (name: string, lead = "the lead's word", notDone = "written it"): string =>
    `${name} is ${lead}, and fixture's plan was not made here, so I have not ${notDone}. Do you lead fixture from here?`;
  const tipOf = (plan: { hosts: Record<string, string>; id8: string }): string => git(Object.values(plan.hosts)[0], ["rev-parse", planRefOf(plan.id8)]);
  // The scene, its teammate's view asserted first.
  function scene(options: { signOff?: boolean; merged?: boolean } = {}) {
    const found = teammateWithLeadsWork(options);
    expect(String(next(found.carl).board_note), "carl's clone reads as a teammate's").toStartWith(TEAMMATE);
    return found;
  }
  // The rows a lead's word writes in this clone's own record.
  const leadRows = (dir: string): string[] => readAuditShardEvents(dir).map((row) => row.event)
    .filter((event) => ["LEAD_SIGN_OFF_SET", "QUESTION_ANSWERED", "UNIT_SENT_BACK", "UNITS_ASSIGNED", "UNIT_MERGED"].includes(event));
  // The command an on_yes step runs after the yes, as `run` takes it.
  const wordAgain = (onYes: string, verb: string): string[] => {
    const again = new RegExp(`then \`([^\`]*aidlc-unit\\.ts ${verb}[^\`]*)\``).exec(onYes)?.[1];
    expect(again, onYes).toBeDefined();
    const args = again!.replace(/^bun (?:--config=\S+ --no-env-file )?\S+ /, "").split(" ");
    const at = args.indexOf("--project-dir");
    return at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
  };
  const say = (dir: string, chat: string, words: string): void => {
    Bun.sleepSync(1000 - (Date.now() % 1000) + 20);
    expect(hookRun(dir, personsChat(chat), { hook_event_name: "UserPromptSubmit", session_id: chat, prompt: words }).status).toBe(0);
  };
  const field = (content: string, name: string) => new RegExp(`^- \\*\\*${name}\\*\\*: ?(.*)$`, "m").exec(content)?.[1]?.trim();
  // The id of the latest message the chat's prompt hook kept here.
  const latestMessageOf = (dir: string, chat: string): string => {
    const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === chat);
    return auditBlockField(turn?.block ?? "", "Message Id") ?? "";
  };

  test("each of the lead's words writes nothing there and asks once whether they lead the work, word for word", () => {
    const { plan, carl } = scene();
    const tip = tipOf(plan);
    const record = recordAt(plan, "refunds")?.json;
    const words: Array<[string[], string]> = [
      [["turned-down", "refunds", "--repo", "billing", "--person-words", "the tests fail"], asked("refunds's turn-down in billing")],
      [["merged", "refunds", "--repo", "checkout-api", "--person-words", "merged by hand"], asked("refunds's merge in checkout-api")],
      [["sign-off", "refunds", "--person-words", "looks right"], asked("refunds's sign-off")],
      [["send-back", "refunds", "--person-words", "the totals are wrong"], asked("refunds's send-back")],
      [["release", "refunds"], asked("refunds's reopening")],
      [["lead-sign-off", "on", "--person-words", "sign off every result"], asked("The sign-off setting", "the lead's to change", "changed it")],
      [["share", "--plan"], asked("Sharing the plan", "the lead's to do", "shared it")],
      [["share", "--plan", "--repo", "billing"], asked("The plan's move to billing", "the lead's to do", "moved it")],
      [["share", "--plan", "--off-branch"], asked("Taking the plan off its branch", "the lead's to do", "taken it off")],
    ];
    for (const [args, question] of words) {
      const said = run(UNIT, args, carl);
      expect(said.status, said.out).not.toBe(0);
      expect(said.json?.error, args.join(" ")).toBe(question);
      const onYes = String(said.json?.on_yes);
      expect(onYes).toContain(`"Yes, I lead it from here" (I'll record that, show you where the work stands, then `);
      expect(onYes).toContain(" From then on the lead's questions come here, and everyone reads what is written on the plan from here as the lead's word.)");
      expect(onYes).toContain(` and "No, the lead does" (Nothing is written on the plan, and I won't ask this here again. ${question.split(" is the lead's")[0]} stays with the lead.).`);
    }
    expect(tipOf(plan)).toBe(tip);
    expect(recordAt(plan, "refunds")?.json).toEqual(record);
    expect(field(stateOf(carl), "Lead Sign-off")).toBeUndefined();
    expect(leadRows(carl)).toEqual([]);
  });

  test("an answer on a team's proposed change, and a pull request named as a build, ask the same and write nothing", () => {
    const { plan, alice, carl, hosts } = scene();
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const build = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
    const requirements = "inception/requirements-analysis/requirements.md";
    writeFileSync(join(build, ...requirements.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], alice).status).toBe(0);
    const pr = join(tempDir("partner"), "repo");
    git(tempDir("partner-parent"), ["clone", "-q", hosts["checkout-web"], pr]);
    writeFileSync(join(pr, "ui.ts"), "export const ui = 1;\n");
    git(pr, ["add", "-A"]);
    git(pr, ["-c", "user.name=partner", "-c", "user.email=partner@example.test", "commit", "-q", "-m", "Checkout UI"]);
    git(pr, ["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
    const tip = tipOf(plan);
    const answer = run(UNIT, ["amend", "refunds", "--input", requirements, "--answer", "approve", "--person-words", "yes, partial refunds"], carl);
    expect(answer.json?.error, answer.out).toBe(asked("Your answer on alice's change to the requirements"));
    const named = run(UNIT, ["merged", "checkout-ui", "--repo", "checkout-web", "--pull-request", "7", "--person-words", "that is the build"], carl);
    expect(named.json?.error, named.out).toBe(asked("checkout-ui's pull request in checkout-web"));
    expect(tipOf(plan)).toBe(tip);
  });

  test("yes: their word that they lead is recorded, the look comes, and the word they asked for is written with the words they first gave", () => {
    const { plan, carl } = scene({ signOff: true, merged: true });
    const chat = "carl-yes";
    say(carl, chat, "looks right, sign refunds off");
    const first = run(UNIT, ["sign-off", "refunds"], carl, personsChat(chat));
    expect(first.json?.error, first.out).toBe(asked("refunds's sign-off"));
    const again = wordAgain(String(first.json?.on_yes), "sign-off");
    expect(again).toContain("--message");
    say(carl, chat, "yes, I lead it from here");
    const lifted = run(UNIT, ["lead-here"], carl, personsChat(chat));
    expect(String(lifted.json?.notice), lifted.out).toBe("This checkout carries the work on as yours, the lead's, from here.");
    next(carl, personsChat(chat));
    const signed = run(UNIT, again, carl, personsChat(chat));
    expect(String(signed.json?.notice), signed.out).toStartWith("Signed off refunds; every repo it changed has merged, so it is done.");
    expect(planWordAt(plan, "refunds")).toMatchObject({ signoff: { words: "looks right, sign refunds off" } });
    expect(auditBlockField(readAuditShardEvents(carl).findLast((row) => row.event === "LEAD_HERE_SET")?.block ?? "", "Person Words"))
      .toBe("yes, I lead it from here");
  });

  test("no: it stays with the lead, and a later word says so with the way on, never the question again", () => {
    const { plan, carl } = scene({ signOff: true, merged: true });
    const chat = "carl-no";
    say(carl, chat, "sign refunds off, it looks right");
    expect(run(UNIT, ["sign-off", "refunds"], carl, personsChat(chat)).json?.error).toBe(asked("refunds's sign-off"));
    say(carl, chat, "no, the lead does");
    const no = run(UNIT, ["lead-here", "--off"], carl, personsChat(chat));
    expect(no.json?.notice, no.out).toBe("Nothing is written on the plan. AI-DLC does not tell the lead you asked.");
    expect(no.json?.step).toBe("Tell the person in plain words what it reports, then end your turn.");
    const tip = tipOf(plan);
    for (const [args, name] of [[["sign-off", "refunds"], "refunds's sign-off"], [["lead-sign-off", "off"], "the sign-off setting"]] as const) {
      say(carl, chat, `${args.join(" ")} please`);
      // Turning the sign-off off names the message they asked in, as its step does.
      const asking = args[0] === "lead-sign-off" ? ["--message", latestMessageOf(carl, chat)] : [];
      const later = run(UNIT, [...args, ...asking], carl, personsChat(chat));
      expect(later.json?.error, later.out).toBe(`You said you do not lead fixture from here, so ${name} stays with the lead and nothing is written. ` +
        "If you do lead it from here now, say so.");
      expect(String(later.json?.on_yes)).toStartWith("When they say they lead it from here, run `");
    }
    expect(tipOf(plan)).toBe(tip);
  });

  // Their own typed command is their word for it, also once their yes to
  // leading the work from here came after it. Each command here runs with a
  // home folder the case made.
  test("a typed lead-sign-off off goes after their yes to leading the work from here, by the command put back", () => {
    const { carl } = scene({ signOff: true, merged: true });
    const chat = "carl-typed-off";
    const scratch = tempDir("carl-home");
    const own: NodeJS.ProcessEnv = { ...personsChat(chat), HOME: scratch, USERPROFILE: scratch };
    const types = (words: string): void => {
      Bun.sleepSync(1000 - (Date.now() % 1000) + 20);
      expect(hookRun(carl, own, { hook_event_name: "UserPromptSubmit", session_id: chat, prompt: words }).status).toBe(0);
    };
    types("/aidlc unit lead-sign-off off");
    const first = run(UNIT, ["lead-sign-off", "off"], carl, own);
    expect(first.json?.error, first.out).toBe(asked("The sign-off setting", "the lead's to change", "changed it"));
    const again = wordAgain(String(first.json?.on_yes), "lead-sign-off");
    types("yes, I lead it from here");
    const lifted = run(UNIT, ["lead-here"], carl, own);
    expect(String(lifted.json?.notice), lifted.out).toBe("This checkout carries the work on as yours, the lead's, from here.");
    next(carl, own);
    const off = run(UNIT, again, carl, own);
    expect(off.status, off.out).toBe(0);
    expect(field(stateOf(carl), "Lead Sign-off")).toBe("off");
  });

  test("the writers that carry no word of the person's write nothing there and say nothing", () => {
    const { plan, home, carl } = scene({ merged: true });
    // The lead approved a change to an input after alice's take, and carl pulled it.
    const requirements = join(seededRecordDir(home.dir), "inception", "requirements-analysis", "requirements.md");
    writeFileSync(requirements, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve", "Run floor": "0" }, home.dir);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "requirements approved again"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    git(carl, ["pull", "-q", "--no-rebase", "origin", "main"]);
    const tip = tipOf(plan);
    // The look's count of a merge, and the lead's approved inputs.
    expect(checkTeamResults(carl)).toBeDefined();
    expect(sendLeadsApprovedChanges(carl)).toEqual([]);
    expect(tipOf(plan)).toBe(tip);
    // A practice kept there stays there.
    const path = writeLearningsSelections(carl, {
      space: "default", intent: HOME_RECORD, stage_slug: "functional-design",
      selections: [{ candidate_id: "c1", type: "learning", scope: "project", heading: "Corrections", text: "Keep refund handlers thin", source: "orchestrator" }],
    });
    const kept = run(join(AIDLC_SRC, "tools", "aidlc-learnings.ts"), ["persist", "--slug", "functional-design", "--selections-json", path], carl);
    expect(kept.status, kept.out).toBe(0);
    expect(kept.json?.rule_learned).toBe(1);
    expect(kept.json?.notes ?? []).toEqual([]);
    expect(tipOf(plan)).toBe(tip);
  });

  test("where the checkout leads, every word is written as before: the lead's checkout, its worktree, a seat that said yes, a second computer", () => {
    for (const where of ["main", "worktree", "seat", "laptop"] as const) {
      const { hosts, home, plan } = teammateWithLeadsWork({ signOff: true, merged: true });
      let dir = home.dir;
      if (where !== "main") {
        dir = where === "laptop" ? cloneOf(home.remote, "lead-laptop") : join(tempDir(`lead-${where}`), "worktree");
        if (where !== "laptop") git(home.dir, ["worktree", "add", "-q", "-b", `lead-${where}`, dir, "main"]);
        for (const [name, host] of Object.entries(hosts)) cloneCode(host, dir, name);
        if (where === "laptop") expect(run(UTILITY, ["intent", "switch", HOME_RECORD], dir).status).toBe(0);
        if (where !== "worktree") expect(run(UNIT, ["lead-here", "--person-words", "I lead this work from here"], dir).status).toBe(0);
        next(dir);
      }
      const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], dir);
      expect(signed.status, `${where}: ${signed.out}`).toBe(0);
      expect(planWordAt(plan, "refunds"), where).toMatchObject({ signoff: { words: "looks right" } });
    }
  });

  // The approval setting is the lead's word too: asked once here, and nothing
  // written, neither this clone's copy of the lead's state nor the plan.
  test("the approval setting in a checkout that does not lead the work asks once whether they lead it, and writes nothing", () => {
    const { plan, carl } = scene();
    const tip = tipOf(plan);
    const before = stateOf(carl);
    const said = run(STATE, ["set-unit-gate-rhythm", "unit-end"], carl);
    expect(said.status, said.out).not.toBe(0);
    expect(said.json?.error).toBe(asked("The approval setting for the Units", "the lead's to change", "changed it"));
    const onYes = String(said.json?.on_yes);
    expect(onYes).toContain(" and \"No, the lead does\" (Nothing is written on the plan, and I won't ask this here again. " +
      "The approval setting for the Units stays with the lead.).");
    expect(onYes).toMatch(/then `[^`]*aidlc-state\.ts set-unit-gate-rhythm unit-end` in the same turn/);
    expect(stateOf(carl)).toBe(before);
    expect(tipOf(plan)).toBe(tip);
    expect(readAuditShardEvents(carl).some((row) => row.event === "UNIT_GATE_RHYTHM_SET")).toBe(false);
  });
});
