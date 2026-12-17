// covers: function:buildClaimNotes, function:earlyStartBrought
//
// Starting early. A Unit that waits on another can start early on the branches
// that one pushed, said to change before it merges; its team hears once when
// that Unit is done, with the offer to move onto what merged, or turned down.
// At the early start's Code Generation gate, what the Unit it waited on pushed
// is where this Unit's branch started, never its build's change.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fetchRecords,
  finishBuild,
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  DEPENDENCIES,
  ENV,
  git,
  GIT_ENV,
  inSpace,
  mergeOnHost,
  next,
  ORCH,
  planWordAt,
  recordAt,
  refundsTakenInClone,
  run,
  UNIT,
  takeIn,
  planFrom,
} from "../harness/team-build.ts";
import { driveCodeGeneration, type EarlyStart, outsideTheUnits, recordOf, teammateTakes } from "../harness/early-start.ts";
import { notices } from "../harness/shared-input-change.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

// refunds pushed from the payments space; dana's clone with billing and
// checkout-api, ready to take reporting, which waits on refunds and is open.
function refundsPushed(dependencies?: string) {
  const taken = refundsTakenInClone(undefined, dependencies);
  codeGenerated(taken.alice, taken.record);
  expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
  git(taken.home.dir, ["fetch", "-q", "origin"]);
  const dana = cloneOf(taken.home.remote, "dana");
  cloneCode(taken.hosts.billing, dana, "billing", "dana");
  cloneCode(taken.hosts["checkout-api"], dana, "checkout-api", "dana");
  return { ...taken, dana };
}

describe("starting early", () => {
  // The own-rules row's take as a POSIX shell reads its printed words (each
  // single-quoted one is one word), for `unit`, from dana's board in a space of
  // her own: the lead shared practices, so the row is offered.
  function ownRulesRowTake(): { dana: string; take: (unit: string) => ReturnType<typeof run> } {
    const taken = refundsTakenInClone();
    const practices = join(taken.home.dir, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(practices, readFileSync(practices, "utf-8").replace("## Testing Posture\n", "## Testing Posture\nTest first for the refund amount.\n"));
    git(taken.home.dir, ["add", "-A"]);
    git(taken.home.dir, ["commit", "-q", "-m", "the lead's practices"]);
    git(taken.home.dir, ["push", "-q", "origin", "main"]);
    expect(run(UNIT, ["share", "--plan"], taken.home.dir).status).toBe(0);
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    const dana = cloneOf(taken.home.remote, "dana");
    cloneCode(taken.hosts.billing, dana, "billing", "dana");
    inSpace(dana, "data");
    const own = (next(dana).choices as Array<{ label: string; command: string }>)
      .find((choice) => choice.label === "Start one under your team's own rules only");
    expect(own).toBeDefined();
    return {
      dana,
      take: (unit) => run(UNIT, own!.command.replace(/^.*aidlc-unit\.ts /, "").replace("'<the Unit>'", unit)
        .split(" ").filter(Boolean).map((word) => word.replace(/^'(.*)'$/, "$1")), dana),
    };
  }

  // The row prints its take with --early and asks which Unit; named a Unit
  // already theirs and built here, off its branch, it is that Unit's early take
  // again: carried on, and put on its branch.
  test("the own-rules row's take, given a Unit already theirs that they left the branch of, carries it on and puts them on its branch", () => {
    const { dana, take } = ownRulesRowTake();
    expect(take("reporting").status).toBe(0);
    const billing = join(dana, "billing");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
    git(billing, ["switch", "-q", "main"]);
    const again = take("reporting");
    expect(again.status, again.out).toBe(0);
    expect(String(again.json?.notice)).toBe("Carrying on reporting, your build in the data space. You are on branch reporting in billing now.");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
  });

  test("an early start in two repositories kept by a file of theirs in one names that repository there, and switches the other", () => {
    const { dana, home } = refundsPushed(DEPENDENCIES.replace("repos: [billing]\n    depends_on: [refunds]", "repos: [checkout-api, billing]\n    depends_on: [refunds]"));
    const billing = join(dana, "billing");
    writeFileSync(join(billing, ".git", "info", "exclude"), "lib/refund.ts\n", { flag: "a" });
    mkdirSync(join(billing, "lib"), { recursive: true });
    writeFileSync(join(billing, "lib", "refund.ts"), "// dana's own scratch\n");
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const notice = String(took.json?.notice);
    expect(notice).toContain("You are on branch reporting in checkout-api now.");
    expect(notice).toContain("I've kept you on main for now: switching to reporting in billing would overwrite your own file lib/refund.ts. " +
      "Move or rename it, then tell me and I'll switch you.");
    expect(git(billing, ["branch", "--show-current"])).toBe("main");
    expect(readFileSync(join(billing, "lib", "refund.ts"), "utf-8")).toBe("// dana's own scratch\n");
    expect(git(join(dana, "checkout-api"), ["branch", "--show-current"])).toBe("reporting");
  });

  // A live run on Claude Code: a teammate whose Units could only start early
  // picked the own-rules row, then a Unit, and the take refused it as not
  // ready and asked whether to start it early: a third question.
  test("under the team's own rules only, a Unit that can only start early starts early from the one row", () => {
    const taken = refundsTakenInClone();
    const practices = join(taken.home.dir, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(practices, readFileSync(practices, "utf-8").replace("## Testing Posture\n", "## Testing Posture\nTest first for the refund amount.\n"));
    git(taken.home.dir, ["add", "-A"]);
    git(taken.home.dir, ["commit", "-q", "-m", "the lead's practices"]);
    git(taken.home.dir, ["push", "-q", "origin", "main"]);
    // The lead shares the plan again, with the practices in it.
    expect(run(UNIT, ["share", "--plan"], taken.home.dir).status).toBe(0);
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    const dana = cloneOf(taken.home.remote, "dana");
    cloneCode(taken.hosts.billing, dana, "billing", "dana");
    // From a space of their own: a build in the lead's own space follows the lead's rules, with no choice to put.
    inSpace(dana, "data");
    const ask = next(dana);
    const choices = ask.choices as Array<{ label: string; command: string }>;
    const own = choices.find((choice) => choice.label === "Start one under your team's own rules only");
    expect(own, choices.map((choice) => choice.label).join(" | ")).toBeDefined();
    expect(own!.command).toContain(" --early");
    expect(own!.command).not.toContain("--team");
    // As a POSIX shell reads the printed words: each single-quoted one is one word.
    const took = run(UNIT, own!.command.replace(/^.*aidlc-unit\.ts /, "").replace("'<the Unit>'", "reporting")
      .split(" ").filter(Boolean).map((word) => word.replace(/^'(.*)'$/, "$1")), dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("It starts early on the pushed branch of refunds in billing.");
  });

  test("a waiting Unit whose dependency pushed is offered early, and starts on its branch", () => {
    const { dana, hosts, home } = refundsPushed();
    const ask = next(dana);
    const labels = (ask.choices as Array<{ label: string; command: string }>).map((choice) => choice.label);
    // reporting is open: one start, early, for whoever takes it.
    expect(labels.filter((label) => label.startsWith("Start reporting")), JSON.stringify(ask)).toEqual(["Start reporting early"]);
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain(
      "It starts early on the pushed branch of refunds in billing. It may still change before it merges.",
    );
    expect(git(join(dana, "billing"), ["branch", "--show-current"])).toBe("reporting");
    expect(git(join(dana, "billing"), ["rev-parse", "HEAD"])).toBe(git(hosts.billing, ["rev-parse", "refunds"]));
    // The home's board shows it started early.
    expect(String(next(home.dir).narration)).toMatch(/- reporting, data space: building early on refunds since \d{1,2} [A-Z][a-z]{2}, taken by dana/);
  });

  // An early start's branch starts at another team's pushed branch: tracking
  // it, a plain git push before AI-DLC's own (which sets the Unit's upstream)
  // was refused, or with push.default=upstream went onto that team's branch.
  test("an early start's branch tracks nothing: a plain git push never lands on the dependency's branch", () => {
    const { dana, hosts, home } = refundsPushed();
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const billing = join(dana, "billing");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
    const refundsTip = git(hosts.billing, ["rev-parse", "refunds"]);
    writeFileSync(join(billing, "reporting.ts"), "export const reporting = 1;\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "reporting"]);
    // Stock git, then push.default=upstream in this repo's own config.
    spawnSync("git", ["push"], { cwd: billing, env: GIT_ENV });
    git(billing, ["config", "push.default", "upstream"]);
    spawnSync("git", ["push"], { cwd: billing, env: GIT_ENV });
    expect(git(hosts.billing, ["rev-parse", "refunds"])).toBe(refundsTip);
    expect(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: billing, env: GIT_ENV }).status).not.toBe(0);
  });

  // A live run (x2783-s4b, data team, its own uncommitted edit in billing): "Start reporting early for data" put
  // checkout-api, a repo reporting does not list, on a new branch at refunds' head.
  test("an early start touches only the Unit's own repos: a repo the Unit does not list is left as it is", () => {
    const { dana, home } = refundsPushed();
    writeFileSync(join(dana, "billing", "README.md"), "# billing\n\nTheir own note.\n");
    const apiBefore = git(join(dana, "checkout-api"), ["rev-parse", "HEAD"]);
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const notice = String(took.json?.notice);
    expect(notice).toContain("It starts early on the pushed branch of refunds in billing.");
    expect(notice).toContain("Branch reporting in billing starts there; your uncommitted changes kept you on your branch");
    expect(notice).not.toContain("checkout-api");
    expect(git(join(dana, "checkout-api"), ["branch", "--show-current"])).toBe("main");
    expect(git(join(dana, "checkout-api"), ["rev-parse", "HEAD"])).toBe(apiBefore);
    expect(git(join(dana, "checkout-api"), ["branch", "--list", "reporting"])).toBe("");
    const early = (recordAt(home, "reporting")?.json ?? {}) as { early_on?: Array<{ repos: Array<{ repo: string }> }> };
    expect(early.early_on?.flatMap((dep) => dep.repos.map((repo) => repo.repo))).toEqual(["billing"]);
  });

  test("an early start whose dependency changed none of the Unit's repos switches nothing, says so, and a turn-down of it says nothing of a branch", () => {
    const { home, dana } = refundsPushed(DEPENDENCIES.replace("repos: [billing]\n    depends_on: [refunds]", "repos: [ledger]\n    depends_on: [refunds]"));
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain(
      "It starts early, before refunds is done; refunds changed none of reporting's repos, so nothing here was switched.",
    );
    for (const repo of ["billing", "checkout-api"]) expect(git(join(dana, repo), ["branch", "--show-current"]), repo).toBe("main");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "needs the ledger"], home.dir).status).toBe(0);
    fetchRecords(dana);
    expect(JSON.stringify(notices(next(dana)))).not.toContain("started on its branch");
  });

  test("without the dependency pushed, the Unit waits, and the line says when it opens", () => {
    const taken = refundsTakenInClone();
    const dana = cloneOf(taken.home.remote, "dana");
    const early = run(UNIT, ["take", "reporting", ...planFrom(taken.home), "--early"], dana);
    expect(early.status).not.toBe(0);
    expect(early.out).toContain("reporting waits on refunds, which is not done yet. It opens once it is done, or can start early once refunds is pushed.");
  });

  // A live run: data, building early on refunds' branch, heard refunds was
  // merged only after its own push, since its chat stayed in one stage.
  test("the early team's next step hears its dependency's merge in the same stage, with no fetch by hand", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "dana-chat" };
    expect(next(dana, chat).kind).toBe("run-stage");
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const step = next(dana, chat);
    expect(step.ask_type, JSON.stringify(step).slice(0, 400)).toBe("unit-move-onto");
  });

  test("the early team hears once when its dependency is done, with the offer to move onto what merged, and keeps its work", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    fetchRecords(dana);
    const step = next(dana, ENV, [], ORCH, { lookAgain: false });
    expect(step.ask_type, JSON.stringify(step)).toBe("unit-move-onto");
    expect(step.question).toBe("refunds is merged into main. Do you want me to move reporting onto main now? I'd move it now, so " +
      "reporting is built on what is merged instead of refunds's branch.");
    expect(next(dana).kind).toBe("run-stage");
    expect(git(join(dana, "billing"), ["branch", "--show-current"])).toBe("reporting");
  });

  // A tester's run: an early Unit merged itself was still offered the move onto main once its dependency merged.
  test("once the early Unit is done itself, its dependency's merge brings no offer to move it, and a move asked for moves nothing", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    const record = recordOf(dana, "data", "reporting");
    mkdirSync(join(dana, "billing", "lib"), { recursive: true });
    writeFileSync(join(dana, "billing", "lib", "report.ts"), "export const report = 1;\n");
    const stage = join(record, "construction", "reporting", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"),
      `${JSON.stringify({ stage: "code-generation", unit: "reporting", version: 1, writes: [{ repo: "billing", path: "lib/report.ts" }] })}\n`);
    writeFileSync(join(stage, "code-summary.md"), "# Code summary\n\nReporting.\n");
    finishBuild(record);
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "dana-chat" };
    expect(run(UNIT, ["push"], dana, chat).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    mergeOnHost(hosts.billing, "reporting", "squash");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(planWordAt(home, "reporting")).toMatchObject({ done: true });
    fetchRecords(dana);
    const steps = [next(dana, chat), next(dana, chat), next(dana, chat)];
    expect(steps.map((step) => step.ask_type ?? step.kind), JSON.stringify(steps.map((step) => step.question))).not.toContain("unit-move-onto");
    const tip = git(join(dana, "billing"), ["rev-parse", "reporting"]);
    const moved = run(UNIT, ["rebase"], dana, chat);
    expect(moved.status, moved.out).toBe(0);
    expect(moved.json?.moved).toBe(false);
    expect(git(join(dana, "billing"), ["rev-parse", "reporting"])).toBe(tip);
  });

  test("the early team hears once when its dependency is turned down, and nothing else changes", () => {
    const { home, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "needs the ledger"], home.dir).status).toBe(0);
    fetchRecords(dana);
    const step = next(dana);
    expect(notices(step)).toContain(
      "refunds was turned down by the lead; reporting started on its branch. Nothing else changes: wait for it, or rebase when you are ready.",
    );
    expect(step.kind).toBe("run-stage");
  });
});

// An early start on a Unit built to its end: what that Unit's pushed branch
// brought is where this Unit's branch started, never a change outside the
// Units, whether the take switched or the person did later, and whatever the
// gate rhythm. Read by content at the head the take recorded, so the build's
// own change to one of those files is said, and so is the person's own
// uncommitted work the take recorded, whatever undoes it.
describe("an early start's Code Generation gate, its dependency built to its end", () => {
  const notes = (build: EarlyStart) => () => writeFileSync(join(build.code, "NOTES.md"), "mine\n");

  test("names only the person's own file, switched at the take or by the person later", () => {
    for (const uncommitted of [false, true]) {
      const build = teammateTakes({ early: true, uncommitted });
      // Switched later: the take kept them on their branch; they switch when ready, carrying their own change.
      if (uncommitted) git(build.code, ["switch", "-q", build.unit]);
      const ran = driveCodeGeneration(build, notes(build));
      expect(ran.refusal, `uncommitted ${uncommitted}`).toBeNull();
      expect(outsideTheUnits(ran), `uncommitted ${uncommitted}`).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
      expect(ran.plans.flat().join(" "), `uncommitted ${uncommitted}`).not.toContain("refunds");
    }
  });

  test("under strict, with nothing of theirs outside the Units, completes at the Unit's end and after every stage", () => {
    for (const rhythm of ["unit-end", "per-stage"] as const) {
      const build = teammateTakes({ early: true, rhythm, policy: "strict", uncommitted: rhythm === "per-stage" });
      if (rhythm === "per-stage") git(build.code, ["switch", "-q", build.unit]);
      const ran = driveCodeGeneration(build);
      expect(ran.refusal, rhythm).toBeNull();
      expect(ran.end?.ask_type, rhythm).toBe("unit-push");
    }
  });

  test("the build's own change to a dependency's file is said, and so is the person's own uncommitted work it undoes", () => {
    const build = teammateTakes({ early: true, uncommitted: true });
    git(build.code, ["switch", "-q", build.unit]);
    const ran = driveCodeGeneration(build, () => {
      notes(build)();
      writeFileSync(join(build.code, "src", "refunds.ts"), "export const built = \"changed by reporting\";\n");
      git(build.code, ["checkout", "--", "PERSONAL.md"]);
      unlinkSync(join(build.code, "SCRATCH.md"));
    });
    expect(outsideTheUnits(ran)).toBe(
      "These files changed outside any unit's work in Code Generation: NOTES.md, PERSONAL.md, SCRATCH.md, src/refunds.ts. Kept them.",
    );
  });

  test("after the move onto what merged, a squash of the dependency, only the person's own file", () => {
    const build = teammateTakes({ early: true });
    mergeOnHost(build.home.remote, "refunds", "squash");
    next(build.home.dir);
    fetchRecords(build.dana);
    const moved = run(UNIT, ["rebase"], build.dana);
    expect(moved.status, moved.out).toBe(0);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", "refs/remotes/origin/refunds", "HEAD"], { cwd: build.dana }).status).not.toBe(0);
    const ran = driveCodeGeneration(build, notes(build));
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
  });

  // A known limit, pinned so a change that closes it turns this case: when the
  // stage's start record comes after the take's switch (Units that start at
  // Functional Design), a file of the person's own made after the take and
  // before Code Generation started, which the build then deletes, reads as
  // absent from the dependency's head too, and is not named.
  test("a file of the person's own made after the take and before Code Generation started, deleted by the build, is not named", () => {
    const build = teammateTakes({ early: true, functionalDesignFirst: true });
    writeFileSync(join(build.code, "DRAFT.md"), "mine, after the take\n");
    const ran = driveCodeGeneration(build, () => {
      notes(build)();
      unlinkSync(join(build.code, "DRAFT.md"));
    });
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
  });

  test("code repositories of their own: the person's own commit the switch left behind is not named", () => {
    const build = teammateTakes({ early: true, repos: true, rhythm: "unit-end" });
    const ran = driveCodeGeneration(build, notes(build));
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: billing/NOTES.md. Kept them.");
  });
});
