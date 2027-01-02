// covers: subcommand:aidlc-source-list:leave-out, subcommand:aidlc-source-list:keep
// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report, subcommand:aidlc-log:answer, subcommand:aidlc-log:review
// covers: subcommand:aidlc-bolt:checkpoint, subcommand:aidlc-testing-posture:begin, function:readPlanApprovalReceipts
//
// A person says in the middle of the work that a folder is not their code, and
// AI-DLC writes it into .aidlc-source-paths.json. What they have approved and
// what was reviewed stays so: nothing of that folder is called a change, and
// nothing is asked again. These pin that at each point a stage passes (the plan
// approved, asked about, built, reviewed, a Unit approved), that a real change
// beside it is still named alone, and what a project too large to be read says.
// t-source-list-writer pins the file itself and the line the person reads.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lib from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { pendingPersonLinesPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import * as swarmSource from "../../dist/claude/.claude/tools/aidlc-swarm-source.ts";
import { resetAidlcEnv, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import {
  approved, approvesPlan, approveUnit, asked, begins, buildUnit, built, cleanUpWorkspaces, events, firstWrite, next,
  nextUnitStep, NOW, ok, personChanges, planFor, planned, POLICIES, type Policy, put, putAll, REGISTRY, report, review, REVIEWER, run,
  type Said, says, source, STAGE, type Started, twoUnits, unitCheckpoint,
} from "../harness/work-under-way.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();
afterEach(cleanUpWorkspaces);

const DATA = { "data/cache/a.bin": "a\n", "data/cache/b.bin": "b\n", "data/notes.md": "theirs\n" };
/** The person says it in the chat, and the agent runs the command with their message. */
function saysAboutFolder(project: string, verb: "leave-out" | "keep", folder: string): string {
  says(NOW, project, verb === "keep" ? `check ${folder} again` : `${folder} is not our code, leave it out`);
  const turn = lib.readAuditShardEvents(project).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const message = lib.auditBlockField(turn?.block ?? "", "Message Id") as string;
  ok(run(NOW, project, "aidlc.ts", ["engine", "source", verb, folder, "--message", message]));
  return message;
}
/** Without the builder's own note of what stood in the project when the work started, which names every file of theirs. */
const withoutStartNote = (text: string): string =>
  text.replaceAll(/These files were in this project before this work started and are the person's: .*?(?: Leave them as they are)/g, "");
/** No file of the folder named, the list not called a change, nothing said to have changed, nothing asked again. */
function undisturbed(text: string): void {
  expect(withoutStartNote(text)).not.toMatch(/data\/cache|aidlc-source-paths|changed since this plan was approved|changed after|Already changed before you approved|no Unit's review covers|Refusing|restart Code Generation/);
}
/** One Approve closes the stage. */
function closesUndisturbed(project: string): void {
  undisturbed(`${next(NOW, project)}${report(project, "--result", "awaiting-approval")}${next(NOW, project)}`);
  says(NOW, project, "Approve");
  undisturbed(report(project, "--result", "approved", "--user-input", "Approve"));
  expect(events(project)).toContain("STAGE_COMPLETED");
}

describe("a folder the person leaves out while the work is open", () => {
  const open: Started = { release: NOW, files: DATA };

  test.each(POLICIES)("Guard Policy %s, the plan approved: it builds with nothing said and nothing asked again", (policy) => {
    const project = approved(policy, open);
    saysAboutFolder(project, "leave-out", "data/cache");
    const said = `${next(NOW, project)}${firstWrite(project)}${begins(NOW, project)}`;
    undisturbed(said);
    expect(said).not.toContain('"ask_type":"plan-approval"');
    expect(events(project).filter((event) => event === "PLAN_APPROVAL_RECORDED")).toHaveLength(1);
  });

  test.each(["off", "strict"] as const)("Guard Policy %s, the plan question on the screen: it stays, and one Approve builds", (policy) => {
    const project = asked(policy, open);
    saysAboutFolder(project, "leave-out", "data/cache");
    const question = next(NOW, project);
    expect(question).toContain("plan-approval");
    undisturbed(question);
    approvesPlan(NOW, project);
    undisturbed(`${next(NOW, project)}${firstWrite(project)}`);
  });

  test("the plan question on the screen: what changed beside the folder is named alone, and the folder left out and taken back at this question is not", () => {
    const project = asked("strict", open);
    put(project, "data/notes.md", "changed by the person\n");
    const named = (): string[] => [...new Set(withoutStartNote(next(NOW, project)).match(/Already changed before you approved[^"\\]*/g) ?? [])];
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(named()).toEqual(["Already changed before you approved: data/notes.md."]);
    saysAboutFolder(project, "keep", "data/cache");
    expect(named()).toEqual(["Already changed before you approved: data/notes.md."]);
  });

  // A review that is still open stays as it was: what it compares is its own rule's, a step of its own.
  test.each(POLICIES)("Guard Policy %s, a review still open, and next runs after the write: the review is asked for once more, and then one Approve closes the stage", (policy) => {
    const project = built(policy, open);
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(next(NOW, project)).toContain("its review has to be asked for again");
    const slot = /have it write (\S+\.review\.md):/.exec(ok(review(NOW, project)))?.[1] as string;
    put(project, slot, `## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    ok(review(NOW, project, "--verdict", "READY"));
    closesUndisturbed(project);
    expect(events(project).filter((event) => event === "PLAN_APPROVAL_RECORDED")).toHaveLength(1);
  });

  test.each(["off", "relaxed"] as const)("Guard Policy %s, a review still open, its verdict recorded first: it is taken, and one line at the gate names the folder", (policy) => {
    const project = built(policy, open);
    saysAboutFolder(project, "leave-out", "data/cache");
    ok(review(NOW, project, "--verdict", "READY"));
    next(NOW, project);
    expect(report(project, "--result", "awaiting-approval")).toMatch(/data\/cache\/a\.bin, data\/cache\/b\.bin changed after the Code Generation review; carrying on\./);
  });

  test("strict, a review still open, its verdict recorded first: it is refused, one more review, and nothing else is asked again", () => {
    const project = built("strict", open);
    saysAboutFolder(project, "leave-out", "data/cache");
    const refused = review(NOW, project, "--verdict", "READY");
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain("Request it again so the reviewer reviews what is there now");
    expect(events(project).filter((event) => event === "PLAN_APPROVAL_RECORDED")).toHaveLength(1);
  });

  test.each(POLICIES)("Guard Policy %s, reviewed: one Approve closes the stage, and no other review is offered", (policy) => {
    const project = built(policy, open);
    ok(review(NOW, project, "--verdict", "READY"));
    saysAboutFolder(project, "leave-out", "data/cache");
    closesUndisturbed(project);
    expect(events(project).filter((event) => event === "REVIEW_REQUESTED")).toHaveLength(1);
  });

  test("strict, reviewed: left out and checked again with nothing changed in it: one Approve closes the stage", () => {
    const project = built("strict", open);
    ok(review(NOW, project, "--verdict", "READY"));
    saysAboutFolder(project, "leave-out", "data/cache");
    saysAboutFolder(project, "keep", "data/cache");
    closesUndisturbed(project);
  });

  test("checked again after its tool wrote in it: that file is named, as it was not what the review saw", () => {
    const project = built("off", open);
    ok(review(NOW, project, "--verdict", "READY"));
    saysAboutFolder(project, "leave-out", "data/cache");
    put(project, "data/cache/a.bin", "made again\n");
    saysAboutFolder(project, "keep", "data/cache");
    next(NOW, project);
    const gate = report(project, "--result", "awaiting-approval");
    expect(gate).toContain("data/cache/a.bin changed after the Code Generation review; carrying on.");
    expect(gate).not.toContain("data/cache/b.bin");
  });

  test.each(["off", "strict"] as const)("Guard Policy %s: a file of the person's own beside it is named alone", (policy) => {
    const project = approved(policy, open);
    saysAboutFolder(project, "leave-out", "data/cache");
    put(project, "data/notes.md", "changed by the person\n");
    const said = withoutStartNote(`${next(NOW, project)}${firstWrite(project)}`);
    expect(said).toContain("1 file changed since this plan was approved: data/notes.md. Building the code now.");
    expect(said).not.toContain("data/cache");
  });

  test("an entry nobody asked for is a change as before: the files are named", () => {
    const project = approved("relaxed", open);
    put(project, REGISTRY, `${JSON.stringify({ version: 1, exclude: ["data/cache"] })}\n`);
    const said = withoutStartNote(`${next(NOW, project)}${firstWrite(project)}`);
    expect(said).toContain("changed since this plan was approved");
    expect(said).toContain("data/cache/a.bin");
  });

  test("one folder asked for and one written by hand beside it: only the second is named", () => {
    const project = approved("relaxed", { ...open, files: { ...DATA, "docs/scans/1.txt": "one\n" } });
    saysAboutFolder(project, "leave-out", "data/cache");
    const list = JSON.parse(readFileSync(join(project, REGISTRY), "utf-8"));
    put(project, REGISTRY, `${JSON.stringify({ ...list, exclude: [...list.exclude, "docs/scans"] })}\n`);
    const said = withoutStartNote(`${next(NOW, project)}${firstWrite(project)}`);
    expect(said).toContain("docs/scans/1.txt");
    expect(said).not.toContain("data/cache");
  });

  /** The rows that say a folder was left out or taken back, by what they hold. */
  const folderRows = (project: string, folder = "data/cache"): Record<string, string | null>[] => lib.readAuditShardEvents(project)
    .filter((row) => row.event !== "HUMAN_TURN" && lib.auditBlockField(row.block, "Changed") === folder)
    .map((row) => Object.fromEntries([["Event", row.event], ...["Stage", "Unit", "Checkpoint", "Recorded", "Current", "Message Id", "Details"]
      .map((field) => [field, lib.auditBlockField(row.block, field)] as const)]));

  test("a plan is approved: one row of today says which folder, in which message, and what the project was before and after", () => {
    const project = approved("strict", open);
    const before = source(project).fingerprint;
    const message = saysAboutFolder(project, "leave-out", "data/cache");
    const after = source(project).fingerprint;
    expect(folderRows(project)).toEqual([{
      Event: "CHANGE_ACCEPTED", Stage: STAGE, Unit: null, Checkpoint: "plan-approval", Recorded: before, Current: after, "Message Id": message,
      Details: expect.stringMatching(/^data\/cache is left out from now on: what changes in it is no longer checked or reviewed\./),
    }]);
    // No approval of anything, and the same yes is not written twice.
    expect(events(project).filter((event) => event.includes("APPROV"))).toEqual(["PLAN_APPROVAL_RECORDED"]);
    ok(run(NOW, project, "aidlc.ts", ["engine", "source", "leave-out", "data/cache", "--message", message]));
    expect(folderRows(project)).toHaveLength(1);
  });

  test("nothing is approved yet: no row, and the list is written all the same", () => {
    const project = asked("strict", open);
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(folderRows(project)).toEqual([]);
    expect(JSON.parse(readFileSync(join(project, REGISTRY), "utf-8")).exclude).toEqual(["data/cache"]);
  });

  test("a review is at the gate: no row at the review, so the brief names no change and no other review is offered", () => {
    const project = built("relaxed", open);
    ok(review(NOW, project, "--verdict", "READY"));
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(folderRows(project).map((row) => row.Checkpoint)).not.toContain("review-receipt");
  });

  test("a row with a message that names something else never counts for an entry written by hand", () => {
    const project = approved("relaxed", open);
    saysAboutFolder(project, "leave-out", "data/notes.md");
    put(project, REGISTRY, `${JSON.stringify({ version: 1, paths: [], exclude: ["data/notes.md", "data/cache"] })}\n`);
    expect(withoutStartNote(`${next(NOW, project)}${firstWrite(project)}`)).toContain("data/cache/a.bin");
  });

  test("a row speaks for the one approval it names, given before it, while the list leaves the folder out", () => {
    const project = approved("relaxed", { ...open, files: { ...DATA, "data/cache2/c.bin": "c\n" } });
    const recorded = source(project).listing;
    saysAboutFolder(project, "leave-out", "data/cache");
    const current = source(project).listing;
    const rows = lib.readAuditShardEvents(project);
    const given = rows.find((row) => row.event === "PLAN_APPROVAL_RECORDED");
    const approval = { checkpoint: "plan-approval", stage: STAGE, unit: null, given } as const;
    const without = (approvalOf: Parameters<typeof swarmSource.leftOutInTheirWords>[1], of = rows): string[] =>
      [...recorded.keys()].filter(swarmSource.leftOutInTheirWords(project, approvalOf, of, recorded, current)).map((key) => key.slice(1)).sort();
    const changed = (from: string | RegExp, to: string): typeof rows =>
      rows.map((row) => row.event === "CHANGE_ACCEPTED" ? { ...row, block: row.block.replace(from, to) } : row);
    expect(without(approval)).toEqual(["data/cache/a.bin", "data/cache/b.bin"]);
    // A folder beside it whose name begins the same, left out by hand: data/cache does not speak for it.
    put(project, REGISTRY, `${JSON.stringify({ version: 1, exclude: ["data/cache", "data/cache2"] })}\n`);
    current.delete("\0data/cache2/c.bin");
    expect(without(approval)).toEqual(["data/cache/a.bin", "data/cache/b.bin"]);
    expect(without({ ...approval, checkpoint: "construction-unit" })).toEqual([]);
    expect(without({ ...approval, stage: "build-and-test" })).toEqual([]);
    expect(without({ ...approval, unit: "alpha" })).toEqual([]);
    // Given again since, over the files as they were then.
    expect(without({ ...approval, given: rows.at(-1) })).toEqual([]);
    // A record cut short, or an approval by "build it anyway", which has a row of another kind: the files are named as any change is.
    expect(without({ ...approval, given: undefined })).toEqual([]);
    expect(without(approval, changed(/\*\*Message Id\*\*: .*\n/, ""))).toEqual([]);
    expect(without(approval, changed("**Changed**: data/cache", "**Changed**: data/cach"))).toEqual([]);
    put(project, REGISTRY, `${JSON.stringify({ version: 1, exclude: ["docs"] })}\n`);
    expect(without(approval)).toEqual([]);
  });

  // Where the plan question or a review stands, the hooks read each command before it runs.
  test.each([["the plan question is on the screen", (): string => asked("strict", open)], ["a review is open", (): string => built("strict", open)]] as const)(
    "%s: the hooks let the command through", (_name, stage) => {
      const project = stage();
      // The hooks trust only the engine installed in the project.
      cpSync(NOW.src, join(project, ".claude"), { recursive: true });
      const command = `bun .claude/tools/aidlc.ts engine source leave-out data/cache --message ${"0".repeat(8)}`;
      ok(run(NOW, project, "aidlc.ts", ["engine", "hook", "guard-tool-call"], {
        hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command },
      }));
    });

  test("one message can approve the plan and leave the folder out", () => {
    const project = asked("strict", open);
    says(NOW, project, "approve, and leave data/cache out, that is not ours");
    const turn = lib.readAuditShardEvents(project).filter((row) => row.event === "HUMAN_TURN").at(-1);
    const message = lib.auditBlockField(turn?.block ?? "", "Message Id") as string;
    ok(run(NOW, project, "aidlc.ts", ["engine", "source", "leave-out", "data/cache", "--message", message]));
    ok(run(NOW, project, "aidlc-log.ts", [
      "answer", "--stage", STAGE, "--checkpoint", "plan-approval", "--details", "Approve Plan", "--message", message, "--project-dir", project,
    ]));
    undisturbed(`${next(NOW, project)}${firstWrite(project)}`);
  });

  test("a Unit approved with no review, strict, whose claim holds the folder: it stays approved, and the next Unit goes on", () => {
    const project = twoUnits(NOW, "strict", "none");
    putAll(project, { "infra/main.txt": "the person's\n", "infra/cache/a.bin": "a\n" });
    buildUnit(NOW, project, "alpha", ["src/alpha.ts", "infra/"], false);
    expect(approveUnit(NOW, project, "alpha")).toEqual([]);
    const message = saysAboutFolder(project, "leave-out", "infra/cache");
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(unitCheckpoint(NOW, project, "alpha", "status").approved).toBe(true);
    expect(folderRows(project, "infra/cache")).toMatchObject([
      { Event: "CHANGE_ACCEPTED", Stage: STAGE, Checkpoint: "construction-unit", Unit: "alpha", "Message Id": message },
    ]);
  });

  test("a reviewed Unit, strict, whose claim does not hold the folder: it stays approved", () => {
    const project = twoUnits(NOW, "strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...DATA });
    buildUnit(NOW, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(NOW, project, "alpha")).toEqual([]);
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
  });

  test("a reviewed Unit, strict, whose claim holds the folder: files its review saw left the count, so it is asked about as before", () => {
    const project = twoUnits(NOW, "strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", "infra/cache/a.bin": "a\n" });
    buildUnit(NOW, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(NOW, project, "alpha")).toEqual([]);
    saysAboutFolder(project, "leave-out", "infra/cache");
    expect(nextUnitStep(project)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
  });
});

describe("a project over the size when the work began", () => {
  const LIMIT = "AIDLC_TEST_SOURCE_MAX_ENTRIES";
  const before = process.env[LIMIT];
  afterEach(() => {
    if (before === undefined) delete process.env[LIMIT];
    else process.env[LIMIT] = before;
  });
  /** The start could not be read: the folder takes the project past the limit. */
  function overTheSize(policy: Policy): string {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`data/cache/${at}.bin`, `${at}\n`]));
    const project = planned(policy, { release: NOW, files });
    // As the creation and the start of the stage record it for a project they could not read.
    const shard = (readdirSync(join(seededRecordDir(project), "audit")) as string[]).map((name) => join(seededRecordDir(project), "audit", name));
    for (const path of shard) {
      writeFileSync(path, readFileSync(path, "utf-8").replace(/(\*\*Source Baseline\*\*: ).*/g, `$1${lib.UNBINDABLE_FINGERPRINT}`));
    }
    expect(shard.some((path) => readFileSync(path, "utf-8").includes(`**Source Baseline**: ${lib.UNBINDABLE_FINGERPRINT}`))).toBe(true);
    process.env[LIMIT] = "40";
    return project;
  }

  /** The step offered to have the plan built anyway, so that a reply from then on can ask for it. */
  const offeredAnyway = (project: string): boolean => existsSync(join(seededRecordDir(project), ".aidlc-engine", "plan-approval-override-offered.json"));

  test("strict: in place of the plan question they are offered to leave the folder out, in words about their project", () => {
    const project = overTheSize("strict");
    const said = run(NOW, project, "aidlc-orchestrate.ts", ["next", "--project-dir", project]).text;
    expect(said).toContain("I can't ask you to approve the plan yet. Your project is set to have its files checked before a build, " +
      "and there are more of them than AI-DLC can check (250,000 files and folders or 4 GB). Most of what it met is in data/cache (");
    expect(said).toContain("If that folder is not your code, I can leave it out; what changes in it is then no longer checked or reviewed. " +
      "If you want the plan built anyway, say so, and it is recorded as your approval with no check of the project's files.");
    expect(offeredAnyway(project)).toBe(true);
    // Work without Units: nothing is started over at the end, so nothing is said of it.
    expect(said).not.toContain("start it over");
    expect(said).not.toMatch(/workspace source cannot be bound|challenge was minted|exclude list|budget-/);
    // The agent's step on a yes comes in a field of its own, with the path in it, and is no part of what they read.
    const { message, offer_note: note } = JSON.parse(said) as { message: string; offer_note: string };
    expect(message).not.toMatch(/`|leave-out|--message/);
    expect(note).toMatch(/^If the person says that the folder is not their code, run `.* engine source leave-out data\/cache --message <id>`, then run next\.$/);
  });

  const WHY = "there are more of them than AI-DLC can check (250,000 files and folders or 4 GB). Most of what it met is in data/cache (";
  const LEAVE = "If that folder is not your code, I can leave it out; what changes in it is then no longer checked or reviewed.";
  const ANYWAY = "If you want the plan built anyway, say so, and it is recorded as your approval with no check of the project's files.";
  const NOBODY = { AIDLC_UNATTENDED: "1" };
  const step = (project: string, env: NodeJS.ProcessEnv = {}): string =>
    run(NOW, project, "aidlc-orchestrate.ts", ["next", "--project-dir", project], undefined, env).text;
  /** The folder took the project past the size since. */
  function grown(project: string, folder = "data/cache/"): string {
    putAll(project, Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`${folder}more-${at}.bin`, `${at}\n`])));
    process.env[LIMIT] = "40";
    return project;
  }

  /** What the project was when the work started, as its record keeps it. */
  function startedFrom(project: string, baseline: string): void {
    const audit = join(seededRecordDir(project), "audit");
    for (const name of readdirSync(audit)) {
      const path = join(audit, name);
      writeFileSync(path, readFileSync(path, "utf-8").replace("**Event**: WORKFLOW_STARTED\n", `**Event**: WORKFLOW_STARTED\n**Source Baseline**: ${baseline}\n`));
    }
    expect(lib.readAllAuditShards(project)).toContain(`**Source Baseline**: ${baseline}`);
  }

  /** The first Unit's steps before the code are done, its plan is written, and the project is past the size. */
  function unitPlanned(policy: Policy, start: "unbindable" | "earlier release", reviews: "advisory" | "none" = "advisory", folder?: string): string {
    const project = twoUnits(NOW, policy, reviews);
    putAll(project, DATA);
    if (start === "unbindable") startedFrom(project, lib.UNBINDABLE_FINGERPRINT);
    buildUnit(NOW, project, "alpha", [], reviews === "advisory", ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"]);
    expect(nextUnitStep(project)).toMatchObject({ kind: "run-stage", stage: STAGE, unit: "alpha" });
    planFor(project, "alpha");
    return grown(project, folder);
  }

  test("strict: a plan they approved before the folder grew: they are not told that it waits to be approved", () => {
    const project = grown(approved("strict", { release: NOW, files: DATA }));
    const said = step(project);
    expect(said).toContain(`I can't check your project's files against the plan you approved: ${WHY}`);
    expect(said).toContain(`). ${LEAVE} If you want it built anyway, say so, and it is built with no check of the project's files.`);
    expect(said).not.toMatch(/approve the plan yet|recorded as your approval/);
  });

  /** Many files side by side, and one folder with under a tenth of them: which of it is not their code only they can say. */
  function sideBySide(policy: Policy): string {
    const beside = (folder: string, count: number): [string, string][] => Array.from({ length: count }, (_, at) => [`${folder}${at}.txt`, `${at}\n`]);
    const project = planned(policy, { release: NOW, files: Object.fromEntries([...beside("notes-", 200), ...beside("scans/", 19)]) });
    process.env[LIMIT] = "210";
    return project;
  }
  const doctorSays = (project: string): string => run(NOW, project, "aidlc-utility.ts", ["doctor", "--verbose", "--project-dir", project]).text;

  test("strict, no folder stands out: they are asked which, the one they name is left out, and the plan is asked about", () => {
    const project = sideBySide("strict");
    const said = step(project);
    expect(said).toContain("I can't ask you to approve the plan yet. Your project is set to have its files checked before a build, and there are more of them than " +
      `AI-DLC can check (250,000 files and folders or 4 GB). If a folder or a file in your project is not your code, tell me which and I'll leave it out. ${ANYWAY}`);
    expect(said).not.toMatch(/workspace source cannot be bound|challenge was minted|exclude list|budget-|aidlc-source-paths/);
    expect(offeredAnyway(project)).toBe(true);
    // The agent's step on their answer comes beside it.
    const { message, offer_note: note } = JSON.parse(said) as { message: string; offer_note: string };
    expect(message).not.toMatch(/`|leave-out/);
    expect(note).toContain(" engine source leave-out <folder or file> --message <id>`, then run next.");
    // The turn ends on it: what to do is theirs to say.
    const stop = run(NOW, project, "aidlc.ts", ["engine", "hook", "continue-workflow"], { hook_event_name: "Stop", stop_hook_active: false });
    expect(stop.text).not.toContain('"decision":"block"');
    expect(doctorSays(project)).toContain("fix: Plan Approval decisions are refused while the source cannot be bound. If a folder or a file in this project is not your code, ask the " +
      "assistant in chat to leave it out. Last resort, only on your own word: ask the assistant in chat to build the plan anyway");
    saysAboutFolder(project, "leave-out", "scans");
    expect(next(NOW, project)).toContain('"ask_type":"plan-approval"');
  });

  const BUILDS_UNCHECKED = "The plan question is asked as usual, and the build starts without a check of the project's files.";
  const PLAN_OFF = "Plan approval is off for this piece of work, so the plan is built as written, without a check of the project's files.";
  test.each<[Policy, "on" | "off", string]>([
    ["relaxed", "on", BUILDS_UNCHECKED], ["off", "on", BUILDS_UNCHECKED], ["strict", "off", PLAN_OFF], ["off", "off", PLAN_OFF],
  ])("no folder stands out, Guard Policy %s, plan approval %s: doctor asks which, the one they name is left out, and the files are checked again", (policy, plan, first) => {
    const project = sideBySide(policy);
    const state = seededStateFile(project);
    writeFileSync(state, readFileSync(state, "utf-8").replace("- **Plan Approval**: on (set by you)", `- **Plan Approval**: ${plan} (set by you)`));
    const before = doctorSays(project);
    expect(before).toContain(`fix: ${first} If a folder or a file in this project is not your code, ask the assistant in chat to leave it out.\n`);
    expect(before).not.toContain("build the plan anyway");
    saysAboutFolder(project, "leave-out", "scans");
    expect(doctorSays(project)).toMatch(/\bok\s+Workspace source boundary binds: [0-9a-f]{12}\b/);
  });

  test("relaxed: as the build starts they are told once, with the offer, and a no is not asked again", () => {
    const project = grown(approved("relaxed", { release: NOW, files: DATA }));
    const begun = JSON.parse(begins(NOW, project)) as { change_notices: string[]; offer_note?: string };
    expect(begun.change_notices.join("\n")).toContain(`Building without a check of the project's files: ${WHY}`);
    expect(begun.change_notices.join("\n")).not.toContain("leave-out");
    expect(begun.offer_note).toMatch(/ engine source leave-out <path> --message <id>`/);
    const [receipt] = lib.readPlanApprovalReceipts(project);
    expect(receipt.receipt).toMatchObject({ status: "generation", certifiedSourceSha256: lib.UNBINDABLE_FINGERPRINT });
    // Another plan of the same work, approved and not built yet.
    const other = { ...receipt.receipt, status: "approved" as const, certifiedSourceSha256: receipt.receipt.plannedSourceSha256 };
    lib.writePlanApprovalReceipt(project, { ...receipt.receipt, targetId: "unit:another" });
    lib.writePlanApprovalReceipt(project, other);
    const again = begins(NOW, project);
    expect(again).toContain("Building without a check of the project's files: they could not all be read (reason: budget-entries; ");
    expect(again).not.toContain("tell me and I'll leave it out");
    expect(JSON.parse(again)).not.toHaveProperty("offer_note");
  });

  // Where hooks run, the build starts by the agent's first write, and what the hook prints there reaches no agent.
  test.each(["relaxed", "off"] as const)("%s: the build starts by the first write: the hook offers nothing, and the chat's next step brings the offer with the agent's step, once", (policy) => {
    const project = grown(approved(policy, { release: NOW, files: DATA }));
    const chat = { AIDLC_SESSION_OVERRIDE: "01995000-7a11-7000-8000-000000000003", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    expect(step(project, chat)).not.toContain("Building without a check");
    expect(firstWrite(project)).toBe("Building without a check of the project's files: there are more of them than AI-DLC can check (250,000 files and folders or 4 GB).\n");
    const then = JSON.parse(step(project, chat)) as { change_notices?: string[]; offer_note?: string };
    expect(then.change_notices).toHaveLength(1);
    expect(then.change_notices?.[0]).toStartWith(`Building without a check of the project's files: ${WHY}`);
    expect(then.change_notices?.[0]).toEndWith("If that folder is not your code, tell me and I'll leave it out, so they can be checked from then on.");
    expect(then.change_notices?.[0]).not.toContain("leave-out");
    expect(then.offer_note).toMatch(/ engine source leave-out <path> --message <id>`/);
    expect(firstWrite(project)).toBe("");
    const later = step(project, chat);
    expect(later).not.toContain("Building without a check");
    expect(JSON.parse(later)).not.toHaveProperty("offer_note");
  });

  /** The build begun by a first write, with the offer waiting for the chat's next step. */
  function offerWaits(): { project: string; chat: NodeJS.ProcessEnv; lines: string } {
    const project = grown(approved("relaxed", { release: NOW, files: DATA }));
    const session = "01995000-7a11-7000-8000-000000000003";
    const chat = { AIDLC_SESSION_OVERRIDE: session, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    step(project, chat);
    firstWrite(project);
    const lines = pendingPersonLinesPath(project, session);
    expect(readFileSync(lines, "utf-8")).toContain("tell me and I'll leave it out");
    return { project, chat, lines };
  }

  test.each(["in the same turn", "after they wrote in between"])("relaxed: the build runs past the 15 minutes a waiting line has, %s: the offer comes with the step after it, once", (turn) => {
    const { project, chat, lines } = offerWaits();
    const kept = JSON.parse(readFileSync(lines, "utf-8")) as { lines: { at: number }[] };
    for (const line of kept.lines) line.at -= 16 * 60 * 1000;
    writeFileSync(lines, JSON.stringify(kept));
    if (turn === "after they wrote in between") says(NOW, project, "how far are you?");
    const then = JSON.parse(step(project, chat)) as { change_notices?: string[]; offer_note?: string };
    expect((then.change_notices ?? []).filter((line) => line.startsWith(`Building without a check of the project's files: ${WHY}`))).toHaveLength(1);
    expect(then.offer_note).toMatch(/ engine source leave-out <path> --message <id>`/);
    expect(step(project, chat)).not.toContain("Building without a check");
  });

  test.each([
    ["the folder it names", "data/cache", false], ["a folder around it", "data", false], ["another one", "docs", true],
  ])("relaxed: they leave out %s before the offer was said", (_which, folder, offered) => {
    const { project, chat } = offerWaits();
    put(project, "docs/scan.txt", "a scan\n");
    says(NOW, project, `${folder} is not our code, leave it out`);
    const turn = lib.readAuditShardEvents(project).filter((row) => row.event === "HUMAN_TURN").at(-1);
    const message = lib.auditBlockField(turn?.block ?? "", "Message Id") as string;
    ok(run(NOW, project, "aidlc.ts", ["engine", "source", "leave-out", folder, "--message", message], undefined, chat));
    expect(step(project, chat).includes("tell me and I'll leave it out")).toBe(offered);
  });

  // Whoever wrote it into the list, and from where: the offer is about the folder, not about this chat.
  test.each<[string, (project: string) => void]>([
    ["another chat leaves it out", (project) => {
      const other = "01995000-7a11-7000-8000-000000000004";
      ok(run(NOW, project, "aidlc.ts", ["engine", "hook", "record-human-turn"],
        { hook_event_name: "UserPromptSubmit", session_id: other, prompt: "data/cache is not our code, leave it out" }));
      const turn = lib.readAuditShardEvents(project).filter((row) => row.event === "HUMAN_TURN").at(-1);
      const message = lib.auditBlockField(turn?.block ?? "", "Message Id") as string;
      expect(ok(run(NOW, project, "aidlc.ts", ["engine", "source", "leave-out", "data/cache", "--message", message], undefined,
        { AIDLC_SESSION_OVERRIDE: other, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" }))).toContain("data/cache is left out from now on");
    }],
    ["they write a folder around it into the list by hand", (project) =>
      writeFileSync(join(project, REGISTRY), '{ "version": 1, "paths": [], "exclude": ["./data/"] }\n')],
  ])("relaxed: %s before the offer was said: the chat where it waits does not say it", (_how, leavesOut) => {
    const { project, chat } = offerWaits();
    leavesOut(project);
    says(NOW, project, "how far are you?");
    const then = step(project, chat);
    expect(then).not.toContain("tell me and I'll leave it out");
    expect(JSON.parse(then)).not.toHaveProperty("offer_note");
  });

  test("strict: doctor and the fingerprint command name the folder and who decides", () => {
    const project = unitPlanned("strict", "earlier release");
    const doctor = run(NOW, project, "aidlc-utility.ts", ["doctor", "--verbose", "--project-dir", project]).text;
    expect(doctor).toContain("Workspace source boundary binds: no (budget-entries at data/cache: more than 40 directory entries)");
    expect(doctor).toContain("fix: Plan Approval decisions are refused while the source cannot be bound. If data/cache is not your code, ask the " +
      "assistant in chat to leave it out. Last resort, only on your own word: ask the assistant in chat to build the plan anyway");
    // The agent's step once they said, after that refusal, that they want it built anyway.
    const note = run(NOW, project, "aidlc-testing-posture.ts", ["fingerprint", "--unit", "alpha", "--project-dir", project]).text;
    expect(note).toContain("a decision on this plan will be refused until the boundary is repaired. If the person says that the folder is not their code, run `");
    expect(note).not.toContain("exclude list");
  });

  // A run nobody attends has nobody to ask, and does not decide by itself what is their code: it stops with one line.
  const ONLY_THEY = "Only the person can say whether that folder is not their code, and nobody attends this run: stop here and name it in your report.";
  /** How often the Stop hook sends such a run back to work before it lets the turn end. */
  function sentBack(project: string): number {
    for (let times = 0; times < 5; times++) {
      const said = run(NOW, project, "aidlc.ts", ["engine", "hook", "continue-workflow"], { hook_event_name: "Stop", stop_hook_active: times > 0 }, NOBODY);
      if (!said.text.includes('"decision":"block"')) return times;
    }
    throw new Error("the turn never ends");
  }

  test("nobody attends, the plan waits for its approval: one line names the step and the folder, and no list is written", () => {
    const waiting = unitPlanned("strict", "unbindable");
    const { kind, message } = JSON.parse(step(waiting, NOBODY));
    expect(kind).toBe("error");
    expect(message).toStartWith(`I can't ask for the approval of the plan for Unit alpha yet, as the project's files cannot all be checked: ${WHY}`);
    expect(message).toEndWith(`). ${ONLY_THEY}`);
    expect(offeredAnyway(waiting)).toBe(false);
    // Doctor is a report and stops nobody: it names the path and whose it is to say, and nothing after that.
    const doctor = run(NOW, waiting, "aidlc-utility.ts", ["doctor", "--verbose", "--project-dir", waiting], undefined, NOBODY).text;
    expect(doctor).toMatch(/fix: Plan Approval decisions are refused while the source cannot be bound\. Only the person can say whether data\/cache is not their code\.\s*\n/);
    expect(doctor).not.toContain("exclude list");
    // A note of a command that decides nothing: the stop is the next command's to say.
    const note = run(NOW, waiting, "aidlc-testing-posture.ts", ["fingerprint", "--unit", "alpha", "--project-dir", waiting], undefined, NOBODY).text;
    expect(note).toContain('a decision on this plan will be refused until the boundary is repaired."}');
    expect(existsSync(join(waiting, REGISTRY))).toBe(false);
    expect(sentBack(waiting)).toBeLessThanOrEqual(2);
  });

  test("nobody attends, a plan approved before the folder grew: it stops there too, where it went on by itself before", () => {
    const project = grown(approved("strict", { release: NOW, files: DATA }));
    const { kind, message } = JSON.parse(step(project, NOBODY));
    expect(kind).toBe("error");
    expect(message).toStartWith(`I can't check the project's files against the plan approved for Code Generation: ${WHY}`);
    expect(message).toEndWith(`). ${ONLY_THEY}`);
    expect(offeredAnyway(project)).toBe(false);
    expect(existsSync(join(project, REGISTRY))).toBe(false);
    expect(sentBack(project)).toBeLessThanOrEqual(2);
  });

  /** Built, and its review recorded; the project is past the size from just before that review, or from just after it. */
  function reviewedPastTheSize(from: "before its review" | "after its review"): string {
    const project = approved("strict", { release: NOW, files: DATA });
    next(NOW, project);
    begins(NOW, project);
    put(project, "src/made.ts", "export const made = 1;\n");
    const dir = join(seededRecordDir(project), "construction", STAGE);
    put(dir, "code-generation-plan.md", readFileSync(join(dir, "code-generation-plan.md"), "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
    put(dir, "code-summary.md", "# Code Summary\n\n- `src/made.ts` written.\n");
    put(dir, "traceability.json", "{}\n");
    if (from === "before its review") grown(project);
    const slot = /have it write (\S+\.review\.md):/.exec(ok(review(NOW, project)))?.[1] as string;
    put(project, slot, `## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    ok(review(NOW, project, "--verdict", "READY"));
    return from === "after its review" ? grown(project) : project;
  }
  // The stage's end reaches the run as the ways on alone, so its reason stands in the one way that is left.
  test.each([["whose review could not read the project", "before its review"], ["with a sound review, the project cannot be read now", "after its review"]] as const)(
    "nobody attends, the end of a stage %s: the run reads why it stops, and is handed no work", (_name, from) => {
    const project = reviewedPastTheSize(from);
    const { kind, remedies, agent_work } = JSON.parse(ok(run(NOW, project, "aidlc-orchestrate.ts",
      ["report", "--stage", STAGE, "--result", "awaiting-approval", "--project-dir", project], undefined, NOBODY)));
    expect({ kind, agent_work }).toEqual({ kind: "ask", agent_work: undefined });
    expect(remedies).toHaveLength(1);
    expect(remedies[0]).toMatchObject({ op: "request-changes", requiresHuman: true });
    // It asks about the path alone: an answer to that sends no stage back.
    expect(remedies[0].action).toBe("Only the person can say whether the path that stops it (doctor names it) is not their code, and nobody attends this run: " +
      "stop here and name the path in your report. Unset AIDLC_UNATTENDED when a person takes over, and end the turn.");
    expect(existsSync(join(project, REGISTRY))).toBe(false);
    expect(sentBack(project)).toBeLessThanOrEqual(2);
    expect(events(project).filter((event) => event === "REVIEW_REQUESTED")).toHaveLength(1);
  });

  test("nobody attends, a change that no Unit covers at the end of a stage: the line names the file, leaves the other two ways, and the run rests", () => {
    const project = twoUnits(NOW, "strict", "advisory");
    putAll(project, DATA);
    startedFrom(project, lib.writeBaselineSourceSnapshot(project, STAGE, source(project).listing));
    put(project, "data/cache/new.bin", "new\n");
    for (const unit of ["alpha", "beta"]) {
      buildUnit(NOW, project, unit, [`src/${unit}.ts`], true);
      approveUnit(NOW, project, unit);
    }
    const { kind, message } = JSON.parse(step(project, NOBODY));
    expect(kind).toBe("error");
    expect(message).toContain("1 change made during Code Generation that no Unit's review covers (data/cache/new.bin). A Unit that made one of them lists the path in " +
      "its source manifest and is reviewed once more; a change nobody meant is undone; for a path that is neither, stop here and name it in your report: whether " +
      "it is not this project's code only the person can say, and nobody attends this run.");
    expect(existsSync(join(project, REGISTRY))).toBe(false);
    expect(sentBack(project)).toBeLessThanOrEqual(2);
  });

  test("nobody attends, a plan approved before, and the files that were added lie flat: it stops there too, writes no list and builds nothing", () => {
    const project = approved("strict", { release: NOW, files: DATA });
    putAll(project, Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`more-${at}.bin`, `${at}\n`])));
    process.env[LIMIT] = "40";
    const { kind, message } = JSON.parse(step(project, NOBODY));
    expect(kind).toBe("error");
    expect(message).toBe("I can't check the project's files against the plan approved for Code Generation: there are more of them than AI-DLC can check " +
      "(250,000 files and folders or 4 GB). Only the person can say what in this project is not their code, and nobody attends this run: stop here and say so in your report.");
    expect(offeredAnyway(project)).toBe(false);
    expect(existsSync(join(project, REGISTRY))).toBe(false);
    expect(sentBack(project)).toBeLessThanOrEqual(2);
    expect(events(project)).not.toContain("PLAN_APPROVAL_OVERRIDDEN");
  });

  test("nobody attends, relaxed: the build starts as before, and says so in the words it had", () => {
    const relaxed = grown(approved("relaxed", { release: NOW, files: DATA }));
    expect(ok(run(NOW, relaxed, "aidlc-testing-posture.ts", ["begin", "--stage-level", "--project-dir", relaxed], undefined, NOBODY)))
      .toContain("Building without a check of the project's files: they could not all be read (reason: budget-entries; ");
  });

  // Units one after the other: the record of where the work started could not be taken either, and the stage's end asks for it.
  describe("a Unit's plan, with what they should know before they decide", () => {
    const FIRST = "One thing first: I couldn't take a snapshot of your project before Code Generation started, so at its end I'll have to ask you to " +
      "restart Code Generation.";
    test("strict: the stage's end will ask them to restart it, and they hear so before they choose", () => {
      const said = step(unitPlanned("strict", "unbindable"));
      expect(said).toContain(`${LEAVE} ${FIRST} ${ANYWAY}`);
    });

    test("strict, no folder stands out: they hear it there too", () => {
      expect(step(unitPlanned("strict", "unbindable", "advisory", ""))).toContain(`tell me which and I'll leave it out. ${FIRST} ${ANYWAY}`);
    });

    test.each([
      ["a start an earlier release recorded, as the end is silent about it", "earlier release", "advisory"],
      ["a work with no reviews, where the end does not ask", "unbindable", "none"],
    ] as const)("strict, %s: nothing is said of a restart", (_name, start, reviews) => {
      const said = step(unitPlanned("strict", start, reviews));
      expect(said).toContain(`${LEAVE} ${ANYWAY}`);
      expect(said).not.toContain("One thing first");
    });

    test("strict, the list of Units cannot be read: nothing is said of a restart, and no other refusal comes", () => {
      const project = unitPlanned("strict", "unbindable");
      expect(swarmSource.restartAheadLine(project, false)).toBe(FIRST);
      put(seededRecordDir(project), "inception/units-generation/unit-of-work-dependency.md", "```yaml\nunits: [\n```\n");
      expect(swarmSource.restartAheadLine(project, false)).toBeNull();
    });

    test("strict, a step for one Unit where the Units are built side by side: whether the end will ask cannot be told, so nothing is said", () => {
      const project = unitPlanned("strict", "unbindable");
      const state = readFileSync(seededStateFile(project), "utf-8");
      writeFileSync(seededStateFile(project), state.replace("- **Construction Iteration**: unit-major\n", "")
        .replace("- **Construction Execution**: serial\n", "- **Construction Execution**: swarm\n"));
      expect(lib.isAutonomousSwarmStage(project, readFileSync(seededStateFile(project), "utf-8"), lib.findStageBySlug(STAGE)!)).toBe(true);
      expect(swarmSource.restartAheadLine(project, false)).toBeNull();
    });

    // The stage's end takes the stage's own review class there, whatever this work set for its reviews, so it asks.
    test("strict, one Unit after the other in a stage that can be built side by side, no reviews for this work: they hear that its end will ask", () => {
      const project = unitPlanned("strict", "unbindable", "none");
      expect(swarmSource.restartAheadLine(project, false)).toBeNull();
      const state = readFileSync(seededStateFile(project), "utf-8");
      expect(state).toContain("- **Construction Iteration**: unit-major\n");
      writeFileSync(seededStateFile(project), state.replace("- **Construction Execution**: serial\n", "- **Construction Execution**: swarm\n"));
      expect(swarmSource.restartAheadLine(project, false)).toBe(FIRST);
      const content = readFileSync(seededStateFile(project), "utf-8");
      expect(swarmSource.stageEndReviews(project, content, lib.findStageBySlug(STAGE)!)).toMatchObject({ autonomousSwarm: true, perUnit: true });
    });

    test("the project is read to its limit once for this line, not twice", () => {
      const project = unitPlanned("strict", "unbindable");
      const trace = join(seededRecordDir(project), "walks.txt");
      process.env.AIDLC_TEST_SOURCE_WALK_TRACE = trace;
      try {
        expect(swarmSource.restartAheadLine(project, false)).toBe(FIRST);
      } finally {
        delete process.env.AIDLC_TEST_SOURCE_WALK_TRACE;
      }
      expect(existsSync(trace)).toBe(false);
    });
  });

  test("strict: once it is left out the plan question comes, it builds, and nobody is told to start the stage over", () => {
    const project = overTheSize("strict");
    next(NOW, project);
    saysAboutFolder(project, "leave-out", "data/cache");
    expect(next(NOW, project)).toContain("plan-approval");
    approvesPlan(NOW, project);
    next(NOW, project);
    begins(NOW, project);
    put(project, "src/made.ts", "export const made = 1;\n");
    const dir = join(seededRecordDir(project), "construction", STAGE);
    put(dir, "code-generation-plan.md", readFileSync(join(dir, "code-generation-plan.md"), "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
    put(dir, "code-summary.md", "# Code Summary\n\n- `src/made.ts` written.\n");
    put(dir, "traceability.json", "{}\n");
    const slot = /have it write (\S+\.review\.md):/.exec(ok(review(NOW, project)))?.[1] as string;
    put(project, slot, `## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    ok(review(NOW, project, "--verdict", "READY"));
    closesUndisturbed(project);
  });

  // Approved while it could be read, then grown past the limit: there is no value of the project just
  // before the yes, so no row can say what moved with it, and the build says it as for any other move.
  test("strict: the plan was approved before the folder grew past the limit: the build says once what moved, and goes on", () => {
    const project = approved("strict", { release: NOW, files: DATA });
    putAll(project, Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`data/cache/more-${at}.bin`, `${at}\n`])));
    process.env[LIMIT] = "40";
    saysAboutFolder(project, "leave-out", "data/cache");
    const said = withoutStartNote(`${next(NOW, project)}${firstWrite(project)}`);
    expect(said).toContain("2 files changed since this plan was approved: data/cache/a.bin, data/cache/b.bin. Building the code now.");
    expect(events(project).filter((event) => event === "PLAN_APPROVAL_RECORDED")).toHaveLength(1);
  });

  // So the words at the plan question bring such a run no stop it did not have.
  test("a run nobody attends cannot approve a plan: what it prompts itself is no reply", () => {
    const project = asked("strict", { release: NOW, files: DATA });
    const nobody = (tool: string, args: string[], input?: unknown): Said => run(NOW, project, tool, args, input, { AIDLC_UNATTENDED: "1" });
    nobody("aidlc.ts", ["engine", "hook", "record-human-turn"], { hook_event_name: "UserPromptSubmit", prompt: "approve" });
    const refused = nobody("aidlc-log.ts", ["answer", "--stage", STAGE, "--checkpoint", "plan-approval", "--details", "Approve Plan", "--project-dir", project]);
    expect(refused.code, refused.text).not.toBe(0);
    expect(refused.text).toContain("The person has not replied to the plan question since it was shown.");
    expect(events(project)).not.toContain("PLAN_APPROVAL_RECORDED");
    expect(next(NOW, project)).toContain("plan-approval");
  });

  test("strict: what the person changes after that yes is still found at the end", () => {
    const project = overTheSize("strict");
    next(NOW, project);
    saysAboutFolder(project, "leave-out", "data/cache");
    next(NOW, project);
    approvesPlan(NOW, project);
    personChanges(project);
    expect(`${next(NOW, project)}${firstWrite(project)}`).toContain("src/base.ts");
  });
});
