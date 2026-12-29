// covers: function:openAfterLastReview, function:unitReceiptOnlyStep, subcommand:aidlc-state:unit, subcommand:aidlc-utility:status, audit:UNIT_COMPLETED
//
// Issue #4072: under "Continue automatically", a Unit's design stage whose last
// review came back NOT-READY with a Major finding was completed and the walk
// went on, and nobody was told. The run still goes on, as the person chose:
// nothing stops and nothing is asked. AI-DLC says one line, once, that names
// the stage, the Unit, the points left open and where to read them. It is kept
// for the reply the person reads, one line however many stages finished that
// way, and status lists the points while they are open. Minor points, a review
// that did not finish, a walk that is not autonomous and a team's Unit say
// nothing here.
//
// Mechanism: cli. Every step drives the real aidlc-state.ts, aidlc-log.ts,
// aidlc-orchestrate.ts and aidlc-utility.ts against a seeded Construction
// fixture, in a chat of its own, and the person's words and the lines a hook
// shows go through the shipped hooks.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { seedAnsweredUnitQuestions, seededStateFile } from "../harness/fixtures.ts";
import { ANSWER, atStage, chatEnv, completedAt, completes, CRITICAL, drop, FIRST, HERE, humanTurn, jsonOf, JUMP, kept, keptSince, logged, LOGGED, MAJOR, MINOR, movesOn, next, notices, OTHER, pointRows, proj, project, repair, reviewPass, reviewUnfinished, run, SECOND, SESSION, setting, shellHook, shows, SLUG, spendReviews, STAGES, status, stopHook, TERMINAL, tick, unitVerb, writeUnitArtifacts } from "../harness/review-points-run.ts";
import { noListLine, noListRow, oneLine, severalLine, severalNoListLine, statusRow, type Place } from "../harness/review-points-words.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { findStageBySlug } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { addPendingPersonLines, sessionRecordPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { approvalDispositionField, readReviewArtifactContexts } from "../../dist/claude/.claude/tools/aidlc-review-brief.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
afterEach(drop);

const LINE_MAX_BYTES = 1200;

describe("t-autonomous-review-points-line: the run goes on and the line is kept once", () => {
  test("three Major points at the last pass: the stage completes, the walk moves on, and one line names them", () => {
    project();
    atStage();
    spendReviews([MAJOR], [LOGGED, ANSWER]);
    completes();
    movesOn();
    const line = oneLine(proj, HERE, "3 major points", [
      "R-01 (major: No limit is set on failed sign-ins)",
      "R-02 (major: Card numbers are written to the log)",
      "R-03 (major: No answer time is set for the payment call)",
    ], 2);
    expect(kept(proj)).toEqual([line]);
    // Completed once an attempt, so the line is made once.
    const again = unitVerb(proj, "complete");
    expect(again.rc).not.toBe(0);
    expect(again.out).toContain("already completed");
    expect(kept(proj)).toEqual([line]);
  });

  test("a Critical, a Major and a Minor: counted and marked by severity, the Minor not named", () => {
    project();
    atStage();
    spendReviews([MINOR, CRITICAL], [MAJOR]);
    completes();
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 critical and 1 major points", [
      "R-02 (critical: Refunds can exceed the payment)",
      "R-03 (major: No limit is set on failed sign-ins)",
    ], 2)]);
  });

  test("one point: said as one", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [CRITICAL]);
    completes();
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 critical point", ["R-01 (critical: Refunds can exceed the payment)"], 1)]);
  });

  test("four points or more: their ids and the count, five ids at most", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR, LOGGED, ANSWER, CRITICAL]);
    completes();
    expect(kept(proj)).toEqual([
      oneLine(proj, HERE, "1 critical and 3 major points", ["R-01", "R-02", "R-03", "R-04"], 1),
    ]);
    drop();
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR, LOGGED, ANSWER, MAJOR, LOGGED, ANSWER, MAJOR]);
    completes();
    expect(kept(proj)).toEqual([
      oneLine(proj, HERE, "7 major points", ["R-01", "R-02", "R-03", "R-04", "R-05", "2 more"], 1),
    ]);
  });

  test("the agent changed a document after the last verdict, as the issue's run did: the points are still named", () => {
    project();
    // As in that run, the work's Guard Policy keeps such a change; under strict
    // main hands the stage back for one more review instead.
    setting("Guard Policy", "relaxed (set by you)");
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    repair(proj);
    completes();
    movesOn();
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1)]);
  });

  test("a severity word the engine does not know counts as open, in the reviewer's own word", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [["Blocker", "The rules contradict each other."]]);
    completes();
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 blocker point", ["R-01 (blocker: The rules contradict each other)"], 1)]);
  });

  test("a NOT-READY whose findings are prose, or that lists none: the line says so and names the file", () => {
    for (const body of ["The rules document misses the main rule; this blocks.\n", "No blocking findings.\n"]) {
      project();
      atStage();
      reviewPass(proj, 1, "NOT-READY", [], { body });
      completes();
      movesOn();
      expect(kept(proj)).toEqual([noListLine(proj, HERE, 1)]);
      expect(pointRows(status())).toEqual([noListRow(proj, HERE, 1)]);
      drop();
    }
  });

  test("a last review that did not finish, over a point an earlier one left open: the point is still named", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    repair(proj);
    reviewUnfinished(2);
    completes();
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1)]);
  });
});

describe("t-autonomous-review-points-line: several stages before the person is back are one line", () => {
  const points = (place: Place, count: string) => ({ ...place, points: count });

  test("a second stage of the same Unit while the first line waits: one line that names both", () => {
    project();
    atStage();
    spendReviews([MAJOR], [LOGGED]);
    completes();
    // A row's time is a whole second and a clock's is not, so the line keeps the
    // completion's own time: the first stage is never left out of the next line.
    expect(kept(proj)).toHaveLength(1);
    expect(keptSince(proj)).toBe(completedAt(proj, HERE));
    const second: Place = { stage: SECOND, unit: FIRST };
    atStage(second);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL], { at: second });
    completes(second);
    movesOn("nfr-design");
    expect(keptSince(proj)).toBe(completedAt(proj, HERE));
    expect(kept(proj)).toEqual([severalLine([
      points(HERE, "2 major: R-01 and R-02"), points(second, "1 critical: R-01"),
    ])]);
  });

  test("a stage whose review gave no list stands in the one line as that", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [], { body: "The rules document misses the main rule; this blocks.\n" });
    completes();
    const second: Place = { stage: SECOND, unit: FIRST };
    atStage(second);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL], { at: second });
    completes(second);
    expect(kept(proj)).toEqual([severalLine([{ ...HERE, points: null }, points(second, "1 critical: R-01")])]);
  });

  test("several stages, and no review of theirs gave a list: one line that says so", () => {
    project();
    const second: Place = { stage: SECOND, unit: FIRST };
    for (const at of [HERE, second]) {
      atStage(at);
      reviewPass(proj, 1, "NOT-READY", [], { at, body: "This blocks.\n" });
      completes(at);
    }
    expect(kept(proj)).toEqual([severalNoListLine([HERE, second])]);
  });

  test("a wave: two Units of one stage are one line", () => {
    project("autonomous", "stage-major without skeleton");
    seedAnsweredUnitQuestions(proj, SLUG, [FIRST, OTHER]);
    expect(next(proj).wave).toBeDefined();
    const places = [FIRST, OTHER].map((unit): Place => ({ stage: SLUG, unit }));
    for (const at of places) {
      writeUnitArtifacts(proj, at);
      reviewPass(proj, 1, "NOT-READY", [MAJOR], { at });
    }
    for (const at of places) {
      const done = unitVerb(proj, "complete", at, ["--wave"]);
      expect(done.rc, done.out).toBe(0);
    }
    expect(kept(proj)).toEqual([severalLine(places.map((at) => points(at, "1 major: R-01")))]);
  });

  test("seven stages: six are named and the rest counted, within the size a step can carry", () => {
    const units = Array.from({ length: 7 }, (_, index) => `unit-${index + 1}-${"x".repeat(40)}`);
    project("autonomous", "stage-major without skeleton", units);
    seedAnsweredUnitQuestions(proj, SLUG, units);
    expect(next(proj).wave).toBeDefined();
    const places = units.map((unit): Place => ({ stage: SLUG, unit }));
    for (const at of places) {
      writeUnitArtifacts(proj, at);
      reviewPass(proj, 1, "NOT-READY", [MAJOR, CRITICAL], { at });
    }
    for (const at of places) expect(unitVerb(proj, "complete", at, ["--wave"]).rc).toBe(0);
    const lines = kept(proj);
    expect(lines).toEqual([severalLine(places.slice(0, 6).map((at) => points(at, "1 critical, 1 major: R-01 and R-02")), 1)]);
    expect(Buffer.byteLength(lines[0], "utf-8")).toBeLessThanOrEqual(LINE_MAX_BYTES);
  });
});

describe("t-autonomous-review-points-line: how it reaches the person", () => {
  function finished(env = chatEnv()): { line: string; done: Record<string, unknown> } {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    const done = completes(HERE, env);
    return { line: oneLine(proj, HERE, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1), done };
  }

  test("where a step carries it: the next step and the logged question do, it goes once the person wrote, and a later stage starts a new line", () => {
    const { line, done } = finished();
    expect(notices(done)).toEqual([]);
    const step = movesOn();
    expect(notices(step).filter((said) => said === line)).toHaveLength(1);
    expect(String(step.change_notices_note)).toContain("in the last message you write before they reply");
    expect(notices(logged(proj))).toEqual([line]);
    tick();
    humanTurn(proj, "Ten");
    expect(kept(proj)).toEqual([]);
    const second: Place = { stage: SECOND, unit: FIRST };
    const later = next(proj);
    expect(notices(later)).not.toContain(line);
    writeUnitArtifacts(proj, second);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL], { at: second });
    completes(second);
    expect(kept(proj)).toEqual([oneLine(proj, second, "1 critical point", ["R-01 (critical: Refunds can exceed the payment)"], 1)]);
  });

  test("a step with no room left for it: the line waits, whole, and comes with the next one", () => {
    const { line } = finished();
    expect(addPendingPersonLines(proj, SESSION, ["x".repeat(28 * 1024)])).toBe(true);
    expect(notices(movesOn())).toEqual([]);
    expect(kept(proj)).toEqual([line]);
    const path = `${sessionRecordPath(proj, SESSION)}.person-lines`;
    const saved = JSON.parse(readFileSync(path, "utf-8")) as { lines: Array<{ reply?: true }> };
    writeFileSync(path, JSON.stringify({ ...saved, lines: saved.lines.filter((entry) => entry.reply === true) }), "utf-8");
    expect(notices(movesOn()).filter((said) => said === line)).toHaveLength(1);
  });

  test("in Claude Code's terminal the agent is handed nothing of it: the hook after the question shows it once", () => {
    const { line, done } = finished(chatEnv(TERMINAL));
    expect(notices(done)).toEqual([]);
    expect(kept(proj)).toEqual([line]);
    const step = movesOn(SECOND, chatEnv(TERMINAL));
    expect(JSON.stringify(step)).not.toContain("its review left open");
    expect(shellHook(proj)).toBe("");
    expect(notices(logged(proj, chatEnv(TERMINAL)))).toEqual([]);
    expect(shellHook(proj)).toBe(shows(line));
    expect(shellHook(proj)).toBe("");
    expect(stopHook(proj)).toBe("");
  });

  test("in Claude Code's terminal, when the turn ends with no question: the Stop hook shows it once", () => {
    const { line } = finished(chatEnv(TERMINAL));
    expect(stopHook(proj)).toBe(shows(line));
    expect(stopHook(proj)).toBe("");
  });

  test("in a run nobody attends no hook shows it: the step carries it to the last message", () => {
    const nobody = { ...TERMINAL, AIDLC_UNATTENDED: "1" };
    const { line } = finished(chatEnv(nobody));
    expect(notices(movesOn(SECOND, chatEnv(nobody))).filter((said) => said === line)).toHaveLength(1);
    expect(shellHook(proj, nobody)).toBe("");
    expect(stopHook(proj, nobody)).toBe("");
    expect(kept(proj)).toEqual([line]);
  });

  test("with no chat known, the completion itself hands it over", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    expect(unitVerb(proj, "start").rc).toBe(0);
    const nobody = chatEnv();
    for (const name of Object.keys(nobody)) {
      if (name.startsWith("AIDLC_SESSION") || name.startsWith("CLAUDE")) delete nobody[name];
    }
    const done = unitVerb(proj, "complete", HERE, [], nobody);
    expect(done.rc, done.out).toBe(0);
    expect(notices(jsonOf(done.out))).toEqual([
      oneLine(proj, HERE, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1),
    ]);
  });
});

describe("t-autonomous-review-points-line: status lists the points while they are open", () => {
  const TITLE = "R-01 (major: No limit is set on failed sign-ins)";

  // Every file under the project, by size and time: status writes nothing.
  function snapshot(): string[] {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const at = statSync(path);
        if (at.isDirectory()) walk(path);
        else files.push(`${relative(proj, path)} ${at.size} ${at.mtimeMs}`);
      }
    };
    walk(proj);
    return files.sort();
  }

  // The stage completed, its line said and answered.
  function heard(): void {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR, MINOR]);
    completes();
    movesOn();
    tick();
    humanTurn(proj, "carry on");
  }

  test("a row for each stage, with the titles and the file, and nothing written", () => {
    heard();
    const second: Place = { stage: SECOND, unit: FIRST };
    writeUnitArtifacts(proj, second);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL, LOGGED], { at: second });
    completes(second);
    movesOn("nfr-design");
    tick();
    humanTurn(proj, "carry on");
    const before = snapshot();
    expect(pointRows(status())).toEqual([
      statusRow(proj, HERE, "1 major", [TITLE], 1),
      statusRow(proj, second, "1 critical, 1 major", [
        "R-01 (critical: Refunds can exceed the payment)", "R-02 (major: Card numbers are written to the log)",
      ], 1),
    ]);
    expect(snapshot()).toEqual(before);
  });

  test("while this chat's line still waits the rows are whole all the same, and in a new chat they are all there is", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    completes();
    const row = statusRow(proj, HERE, "1 major", [TITLE], 1);
    expect(kept(proj)).toHaveLength(1);
    expect(pointRows(status())).toEqual([row]);
    const other = chatEnv({ AIDLC_SESSION_OVERRIDE: "01995000-7a11-7000-8000-000000004073" });
    expect(notices(next(proj, other)).filter((said) => said.includes("its review left open"))).toEqual([]);
    expect(pointRows(status(other))).toEqual([row]);
    expect(kept(proj)).toHaveLength(1);
  });

  test("the row goes once the person decided the point, or approved that Unit's stage themselves", () => {
    for (const fields of [{ named: { accept: ["R-01"] } }, { named: {} }]) {
      heard();
      expect(pointRows(status())).toHaveLength(1);
      const stage = findStageBySlug(SLUG)!;
      const recorded = approvalDispositionField(proj, stage, FIRST, "person", fields.named);
      expect(recorded).toBeDefined();
      appendAuditEntry("GATE_APPROVED", {
        Stage: SLUG, "Gate Stages": SLUG, Unit: FIRST, "User Input": "Approve", "Review Finding Dispositions": recorded!,
      }, proj);
      expect(pointRows(status())).toEqual([]);
      drop();
    }
  });

  test("the person has the stage done again for that Unit: its row goes, and a second not ready is a new line and a new row", () => {
    heard();
    expect(pointRows(status())).toHaveLength(1);
    humanTurn(proj, "fix R-01");
    const reopened = run(JUMP, ["reopen", "--target", SLUG, "--stages", STAGES.join(","), "--units", FIRST, "--scope", "classic"], proj);
    expect(reopened.rc, reopened.out).toBe(0);
    expect(pointRows(status())).toEqual([]);
    atStage();
    repair(proj);
    reviewPass(proj, 1, "NOT-READY", [LOGGED], { prior: [["R-01", "Fixed"], ["R-02", "Still applies"]] });
    completes();
    const again = "R-03 (major: Card numbers are written to the log)";
    expect(kept(proj)).toEqual([oneLine(proj, HERE, "1 major point", [again], 2)]);
    expect(pointRows(status())).toEqual([statusRow(proj, HERE, "1 major", [again], 2)]);
  });

  test("an approval AI-DLC gave by itself keeps the row, and its record of the points reads as before", () => {
    heard();
    const stage = findStageBySlug(SLUG)!;
    const recorded = approvalDispositionField(proj, stage, FIRST, "nobody");
    expect((JSON.parse(recorded!) as { dispositions: Array<{ id: string; status: string }> }).dispositions
      .map(({ id, status: said }) => [id, said])).toEqual([["R-01", "Approved autonomously"], ["R-02", "Approved autonomously"]]);
    appendAuditEntry("GATE_APPROVED", {
      Stage: SLUG, "Gate Stages": SLUG, Unit: FIRST, Autonomous: "true", "Review Finding Dispositions": recorded!,
    }, proj);
    expect(readReviewArtifactContexts(proj, stage, FIRST).flatMap((context) => context.findings).map(({ status: now }) => now))
      .toEqual(["New", "New"]);
    expect(pointRows(status())).toEqual([statusRow(proj, HERE, "1 major", [TITLE], 1)]);
  });
});

describe("t-autonomous-review-points-line: what says nothing", () => {
  function silent(): void {
    expect(kept(proj)).toEqual([]);
    expect(pointRows(status())).toEqual([]);
  }

  test("a team's Unit: its own gate asks the person and shows them the points", async () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    const { openAfterLastReview } = await import("../../dist/claude/.claude/tools/aidlc-review-brief.ts");
    const stage = findStageBySlug(SLUG)!;
    const solo = readFileSync(seededStateFile(proj), "utf-8");
    expect(openAfterLastReview(proj, solo, stage, FIRST)?.points.map(({ id }) => id)).toEqual(["R-01"]);
    const team = solo.replace("- **Unit Ownership**: solo", "- **Unit Ownership**: team");
    expect(team).not.toBe(solo);
    expect(openAfterLastReview(proj, team, stage, FIRST)).toBeNull();
  });

  test("only a Minor point open", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MINOR]);
    completes();
    movesOn();
    silent();
  });

  test("a last pass that is READY, the one the person asked for past the budget", () => {
    project();
    atStage();
    spendReviews([MAJOR], []);
    tick();
    const again = humanTurn(proj, "One more review pass");
    repair(proj);
    reviewPass(proj, 3, "READY", [], { asked: again, prior: [["R-01", "Fixed"]] });
    completes();
    movesOn();
    silent();
  });

  test("a walk where the person reviews each checkpoint", () => {
    project("gated");
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    completes();
    movesOn();
    silent();
  });

  test("reviews off", () => {
    project();
    setting("Review Override", "none");
    atStage();
    completes();
    movesOn();
    silent();
  });

  test("a review that did not finish, with nothing open from an earlier one: the Unit's checkpoint says that already", () => {
    project();
    atStage();
    reviewUnfinished(1);
    completes();
    movesOn();
    silent();
  });
});
