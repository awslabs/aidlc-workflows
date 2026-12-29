// covers: function:keepLeftOpenLineAtPickUp, function:chatsThatHeard, audit:SESSION_STARTED, audit:HUMAN_TURN
//
// Issue #4072: the line on the points a Unit's last review left open, when
// Construction finished the stage by itself, is said once more when a person
// picks the work up in a new chat while such a point is open, and not again
// after that. A chat is new to a stage when the audit holds its first row after
// the stage's own; that the line was heard is the chat's own `said` record, read
// for every chat of this computer. Used up only once it was shown: a chat closed
// before that leaves it for the next one.
//
// Mechanism: cli. The stage is finished and each chat comes through the real
// tools and the shipped hooks (t-autonomous-review-points-line's set-up).

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seededAuditDir, seededStateFile } from "../harness/fixtures.ts";
import { atStage, chatEnv, completes, CRITICAL, drop, FIRST, HERE, hook, humanTurn, kept, logged, MAJOR, next, notices, pointRows, proj, project, repair, reviewPass, SECOND, SESSION, shellHook, shows, status, TERMINAL, tick } from "../harness/review-points-run.ts";
import { oneLine, type Place, severalLine } from "../harness/review-points-words.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, findStageBySlug, readAuditShardEvents, sessionsDir } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { sessionRecordPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { approvalDispositionField } from "../../dist/claude/.claude/tools/aidlc-review-brief.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
afterEach(drop);

const NFR: Place = { stage: SECOND, unit: FIRST };
const DESIGN: Place = { stage: "nfr-design", unit: FIRST };

// Another chat on the same work; `more` is what its host sets.
const chat = (name: string): string => `01995000-7a11-7000-8000-0000000041${name}`;
const A = SESSION;
const [B, C, D] = ["0b", "0c", "0d"].map(chat);
const inChat = (id: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => chatEnv({ AIDLC_SESSION_OVERRIDE: id, ...more });
const opens = (id: string, source = "startup", more: NodeJS.ProcessEnv = {}): string =>
  hook(proj, "session-start", { hook_event_name: "SessionStart", source }, inChat(id, more));
const writes = (id: string, words = "carry on", more: NodeJS.ProcessEnv = {}): string => {
  tick();
  return humanTurn(proj, words, inChat(id, more));
};
const isLine = (said: string): boolean => said.startsWith("I finished ");
// What the step a chat is given says of it.
const step = (id: string, more: NodeJS.ProcessEnv = {}): string[] => notices(next(proj, inChat(id, more))).filter(isLine);
// A chat comes, the person writes, and the work goes on there.
const picksUp = (id: string, more: NodeJS.ProcessEnv = {}): string[] => {
  opens(id, "startup", more);
  writes(id, "carry on", more);
  return step(id, more);
};
// A stage finished over one point in chat `id`, and the line it makes.
const finishes = (at: Place, id = A, more: NodeJS.ProcessEnv = {}): void => {
  atStage(at);
  reviewPass(proj, 1, "NOT-READY", [at === NFR ? CRITICAL : MAJOR], { at });
  completes(at, inChat(id, more));
};
const lineOf = (at: Place): string => at === NFR
  ? oneLine(proj, at, "1 critical point", ["R-01 (critical: Refunds can exceed the payment)"], 1)
  : oneLine(proj, at, "1 major point", ["R-01 (major: No limit is set on failed sign-ins)"], 1);
const counted = (at: Place): Place & { points: string } => ({ ...at, points: `${at === NFR ? "1 critical" : "1 major"}: R-01` });

// The person's chat A finishes these stages and shows each line.
function finishedAndHeard(...stages: Place[]): void {
  project();
  opens(A);
  writes(A);
  for (const at of stages) {
    finishes(at);
    expect(step(A)).toEqual([lineOf(at)]);
    writes(A);
    expect(kept(proj)).toEqual([]);
  }
}

// The person approves one stage themselves, so nothing of it is open any more.
function settles(at: Place): void {
  const recorded = approvalDispositionField(proj, findStageBySlug(at.stage)!, at.unit, "person", { accept: ["R-01"] });
  appendAuditEntry("GATE_APPROVED", {
    Stage: at.stage, "Gate Stages": at.stage, Unit: at.unit, "User Input": "Approve", "Review Finding Dispositions": recorded!,
  }, proj);
}

describe("t-review-points-at-pick-up: once more in a new chat, and not again", () => {
  test("the first new chat reads it once; its later turns and a second new chat do not", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    writes(B);
    expect(step(B)).toEqual([]);
    expect(picksUp(C)).toEqual([]);
    expect(pointRows(status(inChat(C)))).toHaveLength(1);
  });

  test("the chat that finished the stage: silent, also after a compaction and when it is resumed", () => {
    finishedAndHeard(HERE);
    expect(step(A)).toEqual([]);
    hook(proj, "validate-state", { hook_event_name: "PreCompact", trigger: "auto" });
    opens(A, "compact");
    expect(step(A)).toEqual([]);
    opens(A, "resume");
    writes(A);
    expect(step(A)).toEqual([]);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
  });

  test("a chat cleared by the person is a new chat", () => {
    finishedAndHeard(HERE);
    opens(B, "clear");
    writes(B);
    expect(step(B)).toEqual([lineOf(HERE)]);
  });

  test("several stages: the one line that names them", () => {
    finishedAndHeard(HERE, NFR);
    expect(picksUp(B)).toEqual([severalLine([counted(HERE), counted(NFR)])]);
  });

  test("a stage left open after the first pick-up comes once at the next, alone", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    writes(B);
    finishes(NFR, B);
    expect(step(B)).toEqual([lineOf(NFR)]);
    writes(B);
    expect(step(B)).toEqual([]);
    expect(picksUp(C)).toEqual([lineOf(NFR)]);
    writes(C);
    expect(picksUp(D)).toEqual([]);
  });

  test("a point settled in between is left out, and with all settled nothing is said", () => {
    finishedAndHeard(HERE, NFR);
    settles(HERE);
    expect(picksUp(B)).toEqual([lineOf(NFR)]);
    drop();
    finishedAndHeard(HERE);
    settles(HERE);
    expect(picksUp(B)).toEqual([]);
    expect(kept(proj, B)).toEqual([]);
  });

  test("in Claude Code's terminal the hook shows it once, and the step hands nothing over", () => {
    finishedAndHeard(HERE);
    opens(B, "startup", TERMINAL);
    writes(B, "carry on", TERMINAL);
    expect(JSON.stringify(next(proj, inChat(B, TERMINAL)))).not.toContain("its review left open");
    expect(kept(proj, B)).toEqual([lineOf(HERE)]);
    expect(notices(logged(proj, inChat(B, TERMINAL)))).toEqual([]);
    expect(shellHook(proj, { ...TERMINAL, AIDLC_SESSION_OVERRIDE: B })).toBe(shows(lineOf(HERE)));
    expect(shellHook(proj, { ...TERMINAL, AIDLC_SESSION_OVERRIDE: B })).toBe("");
    writes(B, "Ten", TERMINAL);
    next(proj, inChat(B, TERMINAL));
    expect(kept(proj, B)).toEqual([]);
    expect(picksUp(C)).toEqual([]);
  });
});

describe("t-review-points-at-pick-up: the once is used up when the line was shown", () => {
  // A chat of Claude Code's terminal that keeps it and is closed before a hook shows it.
  function closedBeforeShown(id: string): void {
    opens(id, "startup", TERMINAL);
    writes(id, "carry on", TERMINAL);
    next(proj, inChat(id, TERMINAL));
  }

  test("a new chat closed before it showed the line leaves it for the next one", () => {
    finishedAndHeard(HERE);
    closedBeforeShown(B);
    expect(kept(proj, B)).toEqual([lineOf(HERE)]);
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
    expect(picksUp(D)).toEqual([]);
  });

  test("the chat that finished the stage was closed before it showed the line: the new chat says it", () => {
    project();
    opens(A, "startup", TERMINAL);
    writes(A, "carry on", TERMINAL);
    finishes(HERE, A, TERMINAL);
    expect(kept(proj)).toEqual([lineOf(HERE)]);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
  });

  test("a pick-up chat closed with only its own new stage unsaid: the next one hears of that stage, not of the first again", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    writes(B, "carry on", TERMINAL);
    finishes(NFR, B, TERMINAL);
    expect(kept(proj, B)).toEqual([lineOf(NFR)]);
    expect(picksUp(C)).toEqual([lineOf(NFR)]);
  });

  test("a point settled between two steps of the new chat brings no second, shorter line", () => {
    finishedAndHeard(HERE, NFR);
    expect(picksUp(B)).toEqual([severalLine([counted(HERE), counted(NFR)])]);
    settles(HERE);
    expect(step(B)).toEqual([severalLine([counted(HERE), counted(NFR)])]);
    writes(B);
    expect(step(B)).toEqual([]);
    expect(kept(proj, B)).toEqual([]);
  });

  test("a stage that ends so while the pick-up line still waits: one line, the pick-up's stages and the new one, no other", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    writes(B);
    finishes(NFR, B);
    expect(step(B)).toEqual([lineOf(NFR)]);
    writes(B);
    closedBeforeShown(C);
    expect(kept(proj, C)).toEqual([lineOf(NFR)]);
    finishes(DESIGN, C, TERMINAL);
    expect(kept(proj, C)).toEqual([severalLine([counted(NFR), counted(DESIGN)])]);
    expect(picksUp(D)).toEqual([severalLine([counted(NFR), counted(DESIGN)])]);
  });
});

describe("t-review-points-at-pick-up: what stays silent, and where the once has its limits", () => {
  test("a chat open on the work since before the stage ended is not new", () => {
    project();
    opens(B);
    opens(A);
    writes(A);
    finishes(HERE);
    writes(B);
    expect(step(B)).toEqual([]);
    expect(kept(proj, B)).toEqual([]);
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
  });

  test("a run nobody attends says nothing and leaves it for the person's chat", () => {
    finishedAndHeard(HERE);
    const nobody = { AIDLC_UNATTENDED: "1" };
    expect(picksUp(B, nobody)).toEqual([]);
    expect(kept(proj, B)).toEqual([]);
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
  });

  test("a new chat with no step of the work does not use it up", () => {
    finishedAndHeard(HERE);
    opens(B);
    writes(B, "what does the shop sell?");
    status(inChat(B));
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
  });

  test("a chat the record does not name is silent until a row names it; with no chat known nothing is said", () => {
    finishedAndHeard(HERE);
    expect(step(B)).toEqual([]);
    writes(B);
    expect(step(B)).toEqual([lineOf(HERE)]);
    const nobody = chatEnv();
    for (const name of Object.keys(nobody)) {
      if (name.startsWith("AIDLC_SESSION") || name.startsWith("CLAUDE")) delete nobody[name];
    }
    expect(notices(next(proj, nobody)).filter(isLine)).toEqual([]);
  });

  test("a chat the record names late, while the line of its own new stage waits: that line is not lost to the pick-up", () => {
    finishedAndHeard(HERE);
    finishes(NFR, B);
    expect(kept(proj, B)).toEqual([lineOf(NFR)]);
    writes(B);
    expect(step(B)).toEqual([lineOf(NFR)]);
    writes(B);
    // Its first row came after its own stage too, so it reads as new to both.
    expect(step(B)).toEqual([severalLine([counted(HERE), counted(NFR)])]);
    writes(B);
    expect(step(B)).toEqual([]);
  });

  test("two rows of two clones in the same second: no telling which came first, so silent", () => {
    finishedAndHeard(HERE);
    const rows = readAuditShardEvents(proj);
    const done = rows.find((row) => row.event === "UNIT_COMPLETED")!;
    const start = rows.find((row) => row.event === "SESSION_STARTED")!;
    appendFileSync(join(seededAuditDir(proj), "other-clone-0123456789ab.md"), `# AI-DLC Audit Log\n\n---\n\n${
      start.block.trim().replace(start.timestamp, done.timestamp).replace(auditBlockField(start.block, "Session")!, B)}\n\n---\n`);
    expect(readAuditShardEvents(proj)).toHaveLength(rows.length + 1);
    expect(step(B)).toEqual([]);
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
  });

  // The check is asked at every step, so a review is read only where the last
  // verdict that counts for the stage is NOT-READY. A row that answers no request
  // of a review does not count, as for every other reader of the reviews.
  test("which review is read: a stage that ended READY stays out, and a later row that answers no request hides nothing", () => {
    project();
    opens(A);
    writes(A);
    atStage();
    reviewPass(proj, 1, "NOT-READY", [MAJOR]);
    repair(proj);
    reviewPass(proj, 2, "READY", [], { prior: [["R-01", "Fixed"]] });
    completes();
    atStage(NFR);
    reviewPass(proj, 1, "NOT-READY", [CRITICAL], { at: NFR });
    appendAuditEntry("REVIEW_COMPLETED", { Stage: NFR.stage, Unit: NFR.unit, Verdict: "READY" }, proj);
    completes(NFR);
    expect(step(A)).toEqual([lineOf(NFR)]);
    writes(A);
    expect(picksUp(B)).toEqual([lineOf(NFR)]);
    expect(pointRows(status(inChat(B)))).toHaveLength(1);
  });

  test("finished work is not picked up", () => {
    finishedAndHeard(HERE);
    // This chat came while the work still ran, so the record names it.
    opens(B);
    writes(B);
    const path = seededStateFile(proj);
    writeFileSync(path, readFileSync(path, "utf-8").replace("- **Status**: Running", "- **Status**: Completed"));
    expect(step(B)).toEqual([]);
    expect(kept(proj, B)).toEqual([]);
    expect(picksUp(C)).toEqual([]);
  });

  test("another computer, where the audit is and the chats' files are not: once there", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    rmSync(sessionsDir(proj), { recursive: true, force: true });
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
    expect(picksUp(D)).toEqual([]);
  });

  test("the mark of a chat that turned to other work is gone: said once more in the next new chat", () => {
    finishedAndHeard(HERE);
    expect(picksUp(B)).toEqual([lineOf(HERE)]);
    writes(B);
    const path = `${sessionRecordPath(proj, B)}.person-lines`;
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), work: "default/other-work" }));
    expect(picksUp(C)).toEqual([lineOf(HERE)]);
  });

  test("the chat that finished the stage, with no row of its own before it, reads as new once the person writes there", () => {
    project();
    finishes(HERE);
    expect(step(A)).toEqual([lineOf(HERE)]);
    writes(A);
    expect(step(A)).toEqual([lineOf(HERE)]);
    writes(A);
    expect(step(A)).toEqual([]);
    expect(picksUp(B)).toEqual([]);
  });
});
