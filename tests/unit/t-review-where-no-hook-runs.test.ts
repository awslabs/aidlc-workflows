// covers: subcommand:aidlc-log:review, function:approvedUnitBuildHasNotStarted, function:hookLiveness
//
// A review waits for its Unit's build only where a hook can still record that
// the build started. Where the hooks stopped in the middle of the work the
// review is taken, as in a work no hook ever ran for; a chat whose hooks run
// keeps its wait however old its last beat is when the command runs.
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { cleanupTestProject, resetAidlcEnv, seedBoltDag, seededRecordDir } from "../harness/fixtures.ts";
import {
  artifactFilename, engineTouchMarkerPath, findStageBySlug, hooksHealthDir, writeSessionBinding,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  projects, removeStaged, CG, UNIT, REVIEWER, SESSION, SHIPPED, fixture, tool, says, next, stageDir, writePlan,
  approvePlan, builtAndVerified, redo, planApprovedAgain, reviewWaits, reviewReady, minutesPass, hooksStop, hookBefore,
} from "../harness/unit-reopen.ts";

// The stage's checks run once before its review or gate; the fixture's documents
// are not written for them and they are not the subject here, so they stay off.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

resetAidlcEnv();
afterEach(() => {
  while (projects.length) cleanupTestProject(projects.pop());
});
afterAll(removeStaged);

const OTHER_CHAT = "01995000-7a11-7000-8000-00000000b777";
const NEXT = "aidlc engine orchestrate next";
const REQUEST = `aidlc engine log review --stage ${CG} --reviewer ${REVIEWER} --unit ${UNIT} --iteration 1`;

// The agent's commands in one chat.
function inChat(session: string, run: () => void): void {
  process.env.AIDLC_SESSION_OVERRIDE = session;
  try {
    run();
  } finally {
    delete process.env.AIDLC_SESSION_OVERRIDE;
  }
}

// The person asked for the Unit to be built again; that build is due and has not started.
function buildDue(policy?: string): string {
  const p = fixture(true, CG, policy);
  seedBoltDag(p, [UNIT]);
  builtAndVerified(p);
  redo(p);
  planApprovedAgain(p);
  return p;
}

// The developer wrote the Unit, and no hook was there to record that the build started.
function written(p: string): void {
  for (const name of findStageBySlug(CG)?.produces ?? []) {
    const file = join(stageDir(p), artifactFilename(name));
    if (!existsSync(file)) writeFileSync(file, `# ${UNIT} ${name}\n`);
  }
  writeFileSync(join(stageDir(p), "source-manifest.json"), JSON.stringify({
    stage: CG, unit: UNIT, version: 1, writes: [{ path: `src/${UNIT}.ts` }],
  }));
}

describe("the hooks stopped in the middle of the work", () => {
  for (const policy of ["strict (set by you)", SHIPPED]) {
    test(`Guard Policy ${policy.split(" ")[0]}: the review is recorded at the first request after the next step`, () => {
      const p = buildDue(policy);
      hooksStop(p, 10);
      expect(next(p).plan_approval?.status).toBe("approved");
      reviewReady(p, 1);
    });
  }

  test("a first build: the same", () => {
    const p = fixture(true);
    seedBoltDag(p, [UNIT]);
    writePlan(p);
    approvePlan(p);
    hooksStop(p, 10);
    expect(next(p).plan_approval?.status).toBe("approved");
    written(p);
    reviewReady(p, 1);
  });

  test("only the hook of a message still runs: the agent's request is recorded, since no hook records a start", () => {
    const p = buildDue();
    hooksStop(p, 10);
    says(p, "go on");
    next(p);
    reviewReady(p, 1);
  });

  test("a second chat on the same work keeps its hooks' beats fresh: the review waits until that chat has been silent for five minutes", () => {
    const p = buildDue();
    hooksStop(p, 10);
    hookBefore(p, "git status", OTHER_CHAT);
    next(p);
    reviewWaits(p);
    minutesPass(p, 6);
    next(p);
    reviewReady(p, 1);
  });

  test("an engine mark that cannot be read or a beat with no time in it does not show that they stopped; a beat that cannot be read counts as none", () => {
    const p = buildDue();
    hooksStop(p, 10);
    says(p, "go on");
    next(p);
    const mark = engineTouchMarkerPath(p);
    const step = readFileSync(mark, "utf-8");
    writeFileSync(mark, "no date\n");
    reviewWaits(p);
    unlinkSync(mark);
    reviewWaits(p);
    mkdirSync(mark);
    reviewWaits(p);
    rmdirSync(mark);
    writeFileSync(mark, step);
    // The hook ran just now, and then its beat can no longer be read.
    const beat = join(hooksHealthDir(p), "plan-approval-guard.last");
    writeFileSync(beat, step);
    reviewWaits(p);
    // Empty is what a reader finds while the hook of another call writes it.
    for (const written of ["", "no date\n"]) {
      writeFileSync(beat, written);
      reviewWaits(p);
    }
    unlinkSync(beat);
    mkdirSync(beat);
    reviewReady(p, 1);
  });

  test("a minute after the last hook the review still waits, since a hook may only be between two calls", () => {
    const p = buildDue();
    hooksStop(p, 1);
    next(p);
    reviewWaits(p);
  });
});

// Each command runs behind the real hook, with the wait between the two.
describe("a chat whose hooks run keeps its wait", () => {
  test("the permission card at the request was answered after twenty minutes", () => {
    const p = buildDue();
    hookBefore(p, NEXT);
    next(p);
    hookBefore(p, REQUEST);
    minutesPass(p, 20);
    reviewWaits(p);
  });

  test("the permission card at the next step was answered after twenty minutes", () => {
    const p = buildDue();
    hookBefore(p, NEXT);
    minutesPass(p, 20);
    next(p);
    hookBefore(p, REQUEST);
    reviewWaits(p);
  });

  test("a chat that has not joined the work, whose hook leaves no beat there, runs its first step", () => {
    const p = buildDue();
    // This checkout names no current work: only a chat that chose it has joined, as in a clone.
    const record = basename(seededRecordDir(p));
    writeSessionBinding(p, SESSION, "default", record, "cursor");
    unlinkSync(join(dirname(seededRecordDir(p)), "active-intent"));
    inChat(SESSION, () => {
      hookBefore(p, NEXT);
      next(p);
    });
    minutesPass(p, 20);
    const beats = (): string => readdirSync(hooksHealthDir(p, record, "default")).filter((name) => name.endsWith(".last"))
      .map((name) => readFileSync(join(hooksHealthDir(p, record, "default"), name), "utf-8")).join();
    const before = beats();
    hookBefore(p, NEXT, OTHER_CHAT);
    expect(beats()).toBe(before);
    inChat(OTHER_CHAT, () => next(p));
    inChat(SESSION, () => {
      hookBefore(p, REQUEST);
      reviewWaits(p);
    });
  });

  test("the person switches to this work the next day, and the switch leaves its first engine mark", () => {
    const p = buildDue();
    hookBefore(p, NEXT);
    next(p);
    minutesPass(p, 24 * 60);
    // Work from before the mark, or a clone of it, has none until the switch writes one.
    unlinkSync(engineTouchMarkerPath(p));
    const switched = tool(p, "utility", ["intent", basename(seededRecordDir(p))]);
    expect(switched.status, switched.out).toBe(0);
    expect(existsSync(engineTouchMarkerPath(p)), switched.out).toBe(true);
    hookBefore(p, REQUEST);
    reviewWaits(p);
  });

  test("the request comes a day after the step it follows", () => {
    const p = buildDue();
    hookBefore(p, NEXT);
    next(p);
    minutesPass(p, 24 * 60);
    hookBefore(p, REQUEST);
    reviewWaits(p);
  });
});
