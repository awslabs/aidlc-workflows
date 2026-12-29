// covers: function:leftOpenRows, function:keepLeftOpenLineAtPickUp, function:sumMovedSince, subcommand:aidlc-utility:status
//
// A person says "fix R-02", the agent changes the document and says it is fixed;
// status, and the line in the next new chat, went on naming R-02 with no word of
// the change, since no review had seen it. Both now say that the document was
// changed after that review and that no review has seen it. By the document and
// never by the point: which point an edit was for is not on record. A document
// is named where the write is on record; an edit made in an editor is known by
// the review's own fingerprint and names none. The line as a stage finishes says
// nothing of it (AI-DLC's own line on a kept change does, at its checkpoint).
//
// Mechanism: cli. The set-up of t-autonomous-review-points-line and
// t-review-points-at-pick-up: the real tools, and the shipped hooks for what
// the person types and what the agent writes.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { linkSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDLC_SRC, seedAnsweredUnitQuestions, seededRecordDir } from "../harness/fixtures.ts";
import { atStage, changes, chatEnv, completes, CRITICAL, drop, FIRST, HERE, hook, humanTurn, kept, LOGGED, MAJOR, next, notices, OTHER, proj, project, reviewPass, reviewUnfinished, run, SECOND, SESSION, setting, shellHook, shows, SLUG, status, TERMINAL, tick, unitVerb, writeUnitArtifacts } from "../harness/review-points-run.ts";
import { DOCUMENT_CHANGED, DOCUMENTS_CHANGED, lineSince, noListLine, noListRow, oneLine, type Place, pointRows, rowSince, severalLine, severalNoListLine, statusRow } from "../harness/review-points-words.ts";
import { loadStageGraphAll, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
afterEach(drop);

const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const NFR: Place = { stage: SECOND, unit: FIRST };
const DESIGN: Place = { stage: "nfr-design", unit: FIRST };
const A = SESSION;
const [B, C] = ["1b", "1c"].map((name) => `01995000-7a11-7000-8000-0000000041${name}`);
const inChat = (id: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => chatEnv({ AIDLC_SESSION_OVERRIDE: id, ...more });
const PROSE = "The rules document misses the main rule; this blocks.\n";
// As classic ships it: a change after the last review does not hand the stage back.
const OFF = "off (from scope classic)";

function opens(id: string, more: NodeJS.ProcessEnv = {}): void {
  hook(proj, "session-start", { hook_event_name: "SessionStart", source: "startup" }, inChat(id, more));
  tick();
  humanTurn(proj, "carry on", inChat(id, more));
}
const step = (id: string): string[] => notices(next(proj, inChat(id))).filter((said) => said.startsWith("I finished "));
const picksUp = (id: string): string[] => {
  opens(id);
  return step(id);
};
// A stage finished over what its last review left open, in chat `id`.
function finishes(at: Place, id = A, more: NodeJS.ProcessEnv = {}, noList = false): void {
  atStage(at);
  reviewPass(proj, 1, "NOT-READY", noList ? [] : [at.stage === SECOND ? CRITICAL : MAJOR], { at, ...(noList ? { body: PROSE } : {}) });
  completes(at, inChat(id, more));
}
const COUNT: Record<string, [string, string, string]> = {
  [SLUG]: ["1 major", "1 major point", "R-01 (major: No limit is set on failed sign-ins)"],
  [SECOND]: ["1 critical", "1 critical point", "R-01 (critical: Refunds can exceed the payment)"],
  "nfr-design": ["1 major", "1 major point", "R-01 (major: No limit is set on failed sign-ins)"],
};
const rowOf = (at: Place, review = 1): string => statusRow(proj, at, COUNT[at.stage][0], [COUNT[at.stage][2]], review);
const lineOf = (at: Place, review = 1): string => oneLine(proj, at, COUNT[at.stage][1], [COUNT[at.stage][2]], review);
const counted = (at: Place, changed?: string): Place & { points: string; changed?: string } =>
  ({ ...at, points: `${COUNT[at.stage][0]}: R-01`, ...(changed ? { changed } : {}) });

// Chat A finishes the stages, each line said and answered.
function finished(stages: readonly Place[] = [HERE], noList = false): void {
  project();
  opens(A);
  for (const at of stages) {
    finishes(at, A, {}, noList);
    step(A);
    tick();
    humanTurn(proj, "carry on", inChat(A));
  }
  expect(kept(proj)).toEqual([]);
}

describe("t-review-points-changed-since: the row in status", () => {
  test("the agent changed one document: the row ends with its name, and asking adds no audit row", () => {
    finished();
    expect(pointRows(status())).toEqual([rowOf(HERE)]);
    changes(HERE, ["rules.md"]);
    const before = readAuditShardEvents(proj).length;
    expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "rules.md was")]);
    expect(readAuditShardEvents(proj)).toHaveLength(before);
  });

  test("two documents and three by their names; more than three as its documents", () => {
    finished([HERE, NFR]);
    changes(HERE, ["rules.md", "entities.md"]);
    changes(NFR, ["security-requirements.md", "tech-stack-decisions.md", "performance-requirements.md"]);
    expect(pointRows(status())).toEqual([
      rowSince(rowOf(HERE), "rules.md and entities.md were"),
      rowSince(rowOf(NFR), "security-requirements.md, tech-stack-decisions.md and performance-requirements.md were"),
    ]);
    changes(NFR, ["scalability-requirements.md"]);
    expect(pointRows(status())[1]).toBe(rowSince(rowOf(NFR), "its documents were"));
  });

  test("an edit by hand, with no write on record: its documents, no name guessed from another Unit's", () => {
    finished();
    const other: Place = { stage: SLUG, unit: OTHER };
    writeUnitArtifacts(proj, other);
    changes(other, ["entities.md"]);
    expect(pointRows(status())).toEqual([rowOf(HERE)]);
    changes(HERE, ["rules.md"], true);
    expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "its documents were")]);
  });

  test("a document taken away: its documents, as no write of it is on record", () => {
    finished();
    unlinkSync(join(seededRecordDir(proj), "construction", FIRST, SLUG, "rules.md"));
    expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "its documents were")]);
  });

  test("a stage with one document: its document", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-one-document-"));
    const graph = join(dir, "stage-graph.json");
    writeFileSync(graph, JSON.stringify(loadStageGraphAll().map((stage) =>
      stage.slug === SLUG ? { ...stage, produces: ["rules"], review_artifact: "rules" } : stage)), "utf-8");
    process.env.AIDLC_STAGE_GRAPH = graph;
    try {
      finished();
      changes(HERE, ["rules.md"], true);
      expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "its document was")]);
      finishes(NFR);
      expect(picksUp(B)).toEqual([severalLine([counted(HERE, DOCUMENT_CHANGED), counted(NFR)])]);
    } finally {
      delete process.env.AIDLC_STAGE_GRAPH;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a review that gave no list", () => {
    finished([HERE], true);
    changes(HERE, ["rules.md"]);
    expect(pointRows(status())).toEqual([rowSince(noListRow(proj, HERE, 1), "rules.md was")]);
  });

  test("an edit taken back, or a change of the stage's diary alone: the row says nothing of it", () => {
    finished();
    for (const [path, text] of changes(HERE, ["rules.md"])) writeFileSync(path, text, "utf-8");
    expect(pointRows(status())).toEqual([rowOf(HERE)]);
    writeFileSync(join(seededRecordDir(proj), "construction", FIRST, SLUG, "memory.md"), "# Diary\n\nA line of the stage's own notes.\n", "utf-8");
    expect(pointRows(status())).toEqual([rowOf(HERE)]);
  });

  test("a changed document the engine will not read, linked from elsewhere: no sum can be made, and the row says nothing of a change", () => {
    finished();
    changes(HERE, ["rules.md"]);
    linkSync(join(seededRecordDir(proj), "construction", FIRST, SLUG, "rules.md"), join(proj, "rules-elsewhere.md"));
    expect(pointRows(status())).toEqual([rowOf(HERE)]);
  });

  test("a later review that saw the change ends it, with a point still open", () => {
    finished();
    changes(HERE, ["rules.md"]);
    tick();
    const asked = humanTurn(proj, "then have it reviewed");
    reviewPass(proj, 2, "NOT-READY", [], { prior: [["R-01", "Still applies"]], asked });
    expect(pointRows(status())).toEqual([rowOf(HERE, 2)]);
    changes(HERE, ["entities.md"]);
    expect(pointRows(status())).toEqual([rowSince(rowOf(HERE, 2), "entities.md was")]);
  });

  test("a review that did not finish saw nothing: the change is still said, against the review the row names", () => {
    project();
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    changes(HERE, ["rules.md"]);
    reviewUnfinished(2);
    completes();
    expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "rules.md was")]);
  });

  // Under strict the next step hands the changed stage back for one more review;
  // a stage recorded as finished without it says so like any other.
  for (const policy of [OFF, "relaxed (set by you)", "strict (set by you)"]) {
    test(`Guard Policy ${policy.split(" ")[0]}: a stage finished with a change no review has seen`, () => {
      project();
      setting("Guard Policy", policy);
      atStage();
      reviewPass(proj, 1, "NOT-READY", [MAJOR]);
      changes(HERE, ["rules.md"]);
      expect(unitVerb(proj, "start").rc).toBe(0);
      expect(unitVerb(proj, "complete").rc).toBe(0);
      expect(pointRows(status())).toEqual([rowSince(rowOf(HERE), "rules.md was")]);
    });
  }
});

describe("t-review-points-changed-since: the line at pick-up", () => {
  test("one stage: the new chat reads it once with the sentence before the way back", () => {
    finished();
    changes(HERE, ["rules.md"]);
    expect(picksUp(B)).toEqual([lineSince(lineOf(HERE), "rules.md was")]);
    expect(picksUp(C)).toEqual([]);
  });

  test("one stage whose review gave no list", () => {
    finished([HERE], true);
    changes(HERE, ["rules.md"], true);
    expect(picksUp(B)).toEqual([lineSince(noListLine(proj, HERE, 1), "its documents were")]);
  });

  test("in Claude Code's terminal the hook shows it, word for word", () => {
    finished();
    changes(HERE, ["rules.md"]);
    opens(B, TERMINAL);
    next(proj, inChat(B, TERMINAL));
    const line = lineSince(lineOf(HERE), "rules.md was");
    expect(kept(proj, B)).toEqual([line]);
    expect(shellHook(proj, { ...TERMINAL, AIDLC_SESSION_OVERRIDE: B })).toBe("");
    expect(hook(proj, "continue-workflow", { hook_event_name: "Stop", stop_hook_active: false }, inChat(B, TERMINAL))).toBe(shows(line));
  });

  test("three stages, two of them changed: a mark on each, and those changes", () => {
    finished([HERE, NFR, DESIGN]);
    changes(HERE, ["rules.md"]);
    changes(DESIGN, ["security-design.md"], true);
    expect(picksUp(B)).toEqual([severalLine([counted(HERE, DOCUMENTS_CHANGED), counted(NFR), counted(DESIGN, DOCUMENTS_CHANGED)])]);
  });

  test("two stages, one of them changed: that change", () => {
    finished([HERE, NFR]);
    changes(NFR, ["security-requirements.md"]);
    expect(picksUp(B)).toEqual([severalLine([counted(HERE), counted(NFR, DOCUMENTS_CHANGED)])]);
  });

  test("a stage with no list beside one with a list carries the mark in its own bracket", () => {
    finished([HERE], true);
    finishes(NFR);
    step(A);
    changes(HERE, ["rules.md"]);
    expect(picksUp(B)).toEqual([severalLine([{ ...HERE, points: null, changed: DOCUMENTS_CHANGED }, counted(NFR)])]);
  });

  test("several stages and no list in any: the mark behind the Unit, and the sentence after the one on the lists", () => {
    finished([HERE, NFR], true);
    changes(HERE, ["rules.md"]);
    expect(picksUp(B)).toEqual([severalNoListLine([{ ...HERE, changed: DOCUMENTS_CHANGED }, NFR])]);
  });

  test("seven stages: a change in the one that is only counted brings no sentence, and status has it", () => {
    const units = Array.from({ length: 7 }, (_, index) => `unit-${index + 1}`);
    project("autonomous", "stage-major without skeleton", units);
    opens(A);
    seedAnsweredUnitQuestions(proj, SLUG, units);
    next(proj, inChat(A));
    const places = units.map((unit): Place => ({ stage: SLUG, unit }));
    for (const at of places) {
      writeUnitArtifacts(proj, at);
      reviewPass(proj, 1, "NOT-READY", [MAJOR], { at });
    }
    for (const at of places) expect(unitVerb(proj, "complete", at, ["--wave"], inChat(A)).rc).toBe(0);
    // This step settles the stage's own gate on its way, so it answers twice.
    expect(run(ORCHESTRATE, ["next"], proj, inChat(A)).rc).toBe(0);
    changes(places[6], ["rules.md"], true);
    expect(picksUp(B)).toEqual([severalLine(places.slice(0, 6).map((at) => counted(at)), 1)]);
    expect(pointRows(status())[6]).toBe(rowSince(rowOf(places[6]), "its documents were"));
  });

  test("a stage that finishes while the line still waits in the new chat: the mark stays on the picked-up stage, and none on the new one", () => {
    finished();
    setting("Guard Policy", OFF);
    changes(HERE, ["rules.md"]);
    opens(B, TERMINAL);
    next(proj, inChat(B, TERMINAL));
    atStage(NFR);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL], { at: NFR });
    changes(NFR, ["security-requirements.md"]);
    completes(NFR, inChat(B, TERMINAL));
    expect(kept(proj, B)).toEqual([severalLine([counted(HERE, DOCUMENTS_CHANGED), counted(NFR)])]);
  });
});

describe("t-review-points-changed-since: the line as a stage finishes stays as it is", () => {
  test("a document changed after the last review, before the stage finished: the line is the one without the change", () => {
    project();
    setting("Guard Policy", OFF);
    opens(A);
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR, LOGGED]);
    changes(HERE, ["rules.md"]);
    completes(HERE, inChat(A));
    const line = oneLine(proj, HERE, "2 major points", [COUNT[SLUG][2], "R-02 (major: Card numbers are written to the log)"], 1);
    expect(kept(proj)).toEqual([line]);
    expect(step(A)).toEqual([line]);
  });

  test("a second stage of the same chat joins it: neither carries a mark", () => {
    project();
    opens(A);
    finishes(HERE);
    changes(HERE, ["rules.md"]);
    finishes(NFR);
    expect(kept(proj)).toEqual([severalLine([counted(HERE), counted(NFR)])]);
  });
});
