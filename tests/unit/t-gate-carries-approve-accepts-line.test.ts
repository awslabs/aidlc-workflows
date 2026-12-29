// covers: function:gateOpenPointsLine, function:renderReviewBrief, subcommand:aidlc-orchestrate:report, subcommand:aidlc-orchestrate:next, tool:aidlc-review-brief, audit:GATE_APPROVED
//
// At a reviewed gate with open points, the line that says what a plain Approve does with them, and how to decide
// each one in the same reply, reaches the person in the step that shows the gate, as a line they must hear: the
// reply that opens the gate and `next` showing it again carry it last in their change_notices, under their note.
// The Review brief, which an agent may retell in its own words, does not carry it, so it is said once. A plain
// Approve then leaves each point it named open: the record says "Left open", never that the person accepted a risk.
// The line has three shapes by count (one point, two or three, four or more), marks a Major or Critical point, and
// says "approve or accept as is" where the gate also offers Accept as-is. While Code Generation is still to come it
// says that the agent may choose an answer itself as it builds; where only other stages come, it does not; at the last
// stage of the plan it says that the work ends with them still open, since that Approve completes it. On every
// harness's gate path the step carries the same line and a plain Approve said there records the same. A gate with no
// open point carries no line and records none. A gate opened before an update, whose kept brief still ends with that
// list, is shown again and approved as before; only the digest its approval records follows the brief shown last.
//
// Mechanism: cli, over the answers corpus Requirements Analysis gate, the real human-turn hook of each harness, the
// real report, next and review brief.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { STAGE } from "../harness/aidlc-answers-corpus.ts";
import { env, exec, type Harness, next, ORCHESTRATE, reviewedStage, say } from "../harness/aidlc-input-corpus.ts";
import { AIDLC_SRC, cleanupTestProject, createOrchestrationTestProject, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

// A severity word the engine does not rank ("Medium") is kept as written and gets no mark.
const FINDING = "| Medium | requirements.md | A title of only spaces is not said to be blank | Say that it is refused |";
const LINE =
  "The review left one point open: R-01 (A title of only spaces is not said to be blank). If you just approve, " +
  "I'll move on with it still open; if it comes up while I build, I may choose an answer myself. Or type your " +
  "approval and add what you want for it: that I should fix it, that you're fine living with it, or that it doesn't " +
  "apply (and why).";

const row = (severity: string, text: string): string => `| ${severity} | requirements.md | ${text} | Change it |`;
const THREE = [row("Minor", "The first point"), row("Major", "The second point"), row("Critical", "The third point")];
const LINE_THREE =
  "The review left 3 points open: R-01 (The first point), R-02 (major: The second point) and R-03 (critical: The " +
  "third point). If you just approve, I'll move on with them still open; if one comes up while I build, I may choose " +
  "an answer myself. Or type your approval and add which ones I should fix, which you're fine living with, and which " +
  "don't apply (and why).";
const TWO = [row("Minor", "The first point"), row("Minor", "The second point")];
const LINE_TWO =
  "The review left 2 points open: R-01 (The first point) and R-02 (The second point). If you just approve, I'll " +
  "move on with them still open; if one comes up while I build, I may choose an answer myself. Or type your approval " +
  "and add which ones I should fix, which you're fine living with, and which don't apply (and why).";
const FIVE = [
  row("Critical", "Point one"), row("Major", "Point two"), row("Minor", "Point three"), row("Minor", "Point four"),
  row("Medium", "Point five"),
];
const LINE_FIVE =
  "The review left 5 points open: R-01, R-02, R-03, R-04 and R-05 (1 critical, 1 major, 2 minor, 1 medium), each " +
  "described above. If you just approve, I'll move on with them still open; if one comes up while I build, I may " +
  "choose an answer myself. Or type your approval and add which ones I should fix, which you're fine living with, " +
  "and which don't apply (and why).";
const FOUR_MINOR = [row("Minor", "Point one"), row("Minor", "Point two"), row("Minor", "Point three"), row("Minor", "Point four")];
const LINE_FOUR_MINOR =
  "The review left 4 points open: R-01, R-02, R-03 and R-04 (all minor), each described above. If you just " +
  "approve, I'll move on with them still open; if one comes up while I build, I may choose an answer myself. Or type " +
  "your approval and add which ones I should fix, which you're fine living with, and which don't apply (and why).";
// Where the gate also offers Accept as-is, the line covers it: both record the same.
const LINE_AS_IS = LINE.replace("If you just approve, I'll", "If you just approve or accept as is, I'll");
// Stages still come, but not Code Generation: nothing is built after that Approve.
const LINE_NOTHING_BUILT = LINE.replace("; if it comes up while I build, I may choose an answer myself", "");
// At the last stage of the plan that Approve completes the work: nothing is left to move on to.
const LINE_LAST =
  "The review left one point open: R-01 (A title of only spaces is not said to be blank). If you just approve, the " +
  "work ends with it still open. Or type your approval and add what you want for it: that I should fix it, that " +
  "you're fine living with it, or that it doesn't apply (and why).";
const LINE_TWO_LAST =
  "The review left 2 points open: R-01 (The first point) and R-02 (The second point). If you just approve, the work " +
  "ends with them still open. Or type your approval and add which ones I should fix, which you're fine living with, " +
  "and which don't apply (and why).";

// Every line the gate's step carries that is this line, in any of its shapes.
const isOpenPointsLine = (line: string): boolean => line.startsWith("The review left ");

interface Directive {
  kind?: string;
  gate_only?: boolean;
  change_notices?: string[];
  change_notices_note?: string;
  rules_content?: unknown[];
  rules_held?: unknown;
  revision_cycle?: number;
  accept_as_is?: string;
}

async function run(proj: string, tool: string, args: string[]): Promise<{ status: number; out: string; directive: Directive | null }> {
  const res = await exec([process.execPath, tool, ...args, "--project-dir", proj], { cwd: proj, env: env(proj) });
  let directive: Directive | null = null;
  try {
    directive = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "") as Directive;
  } catch {
    directive = null;
  }
  return { status: res.status, out: `${res.stdout}${res.stderr}`, directive };
}

const report = (proj: string, result: string, extra: string[] = []) =>
  run(proj, ORCHESTRATE, ["report", "--stage", STAGE, "--result", result, ...extra]);

async function brief(proj: string): Promise<string> {
  const shown = await run(proj, join(AIDLC_SRC, "tools", "aidlc-review-brief.ts"), ["review", "--stage", STAGE, "--why", "first"]);
  expect(shown.status, shown.out).toBe(0);
  return shown.out;
}

async function reviewed(findings: readonly string[]): Promise<string> {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  await reviewedStage(proj, findings);
  return proj;
}

// A plan of the person's own: of the stages after this one it runs only `then`; with none, it ends here.
function planGoesOnTo(proj: string, then: readonly string[]): void {
  const state = readFileSync(seededStateFile(proj), "utf-8");
  const planned = state.replace(/^(- \[ \] (\S+) \S+ )(?:EXECUTE|SKIP)\b.*$/gm, (_, box: string, slug: string) =>
    `${box}${then.includes(slug) ? "EXECUTE" : "SKIP"}`);
  expect(planned).not.toBe(state);
  writeFileSync(seededStateFile(proj), planned, "utf-8");
}

const completions = (proj: string): number =>
  readAuditShardEvents(proj).filter((event) => event.event === "WORKFLOW_COMPLETED").length;

// What the gate's one GATE_APPROVED row records, as "<id> <status>".
function recorded(proj: string): string[] {
  const approved = readAuditShardEvents(proj)
    .findLast((event) => event.event === "GATE_APPROVED" && auditBlockField(event.block, "Stage") === STAGE);
  expect(approved).toBeDefined();
  const field = auditBlockField(approved?.block ?? "", "Review Finding Dispositions");
  if (field === null) return [];
  return (JSON.parse(field) as { dispositions: Array<{ id: string; status: string }> }).dispositions
    .map(({ id, status }) => `${id} ${status}`);
}

async function approve(proj: string, harness: Harness = "claude", choice = "Approve"): Promise<void> {
  expect((await say(proj, choice, harness)).status).toBe(0);
  const approved = await report(proj, "approved", ["--user-input", choice]);
  expect(approved.directive?.kind, approved.out).toBe("done");
}

describe("the gate says what a plain Approve leaves open, and how to decide each point", () => {
  test("one open point: the reply that opens the gate says it last, as a line the person must hear, and a plain Approve leaves it open", async () => {
    const proj = await reviewed([FINDING]);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.kind, opened.out).toBe("print");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE);
    expect(opened.directive?.change_notices_note, opened.out).toStartWith("Say each notice listed beside this note to the person once, as written");
    // The agent shows the brief, then the line; the approval's record names the kept text, which holds both.
    const shown = await brief(proj);
    await approve(proj);
    expect(recorded(proj)).toEqual(["R-01 Left open"]);
    const approved = readAuditShardEvents(proj).findLast((event) => event.event === "GATE_APPROVED");
    const digest = /^sha256:([0-9a-f]{64})$/.exec(auditBlockField(approved?.block ?? "", "Brief Digest") ?? "")?.[1];
    expect(digest, approved?.block).toBeDefined();
    const kept = join(seededRecordDir(proj), ".aidlc-engine", "reviews", STAGE, "stage", "briefs", `${digest}.md`);
    expect(readFileSync(kept, "utf-8")).toBe(`${shown}\n${LINE}\n`);
  });

  test("next showing the open gate again says it again, with the gate's rules as without the line", async () => {
    const proj = await reviewed([FINDING]);
    expect((await report(proj, "awaiting-approval")).directive?.kind).toBe("print");
    const shown = await next(proj, []);
    expect(shown.directive?.gate_only, shown.out).toBe(true);
    const again = shown.directive as Directive | null;
    expect(again?.change_notices, shown.out).toContain(LINE);
    expect(again?.change_notices_note, shown.out).toStartWith("Say each notice listed beside this note to the person once, as written");
    // The step stays the routed one: the person's rules come with it, as at a gate with no line to say.
    expect(again?.rules_content ?? again?.rules_held, shown.out).toBeDefined();
  });

  test("the Review brief does not carry it, so it is said once", async () => {
    const proj = await reviewed([FINDING]);
    expect((await report(proj, "awaiting-approval")).directive?.kind).toBe("print");
    const shown = await brief(proj);
    expect(shown).toContain("| R-01 | Medium |");
    expect(shown).not.toContain("The review left");
    expect(shown).not.toContain("Approve accepts");
    expect(shown).not.toContain("**Decision options:**");
  });

  test("two or three open points: each named with its text, a Major and a Critical marked, all left open by a plain Approve", async () => {
    const three = await reviewed(THREE);
    const opened = await report(three, "awaiting-approval");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE_THREE);
    await approve(three);
    expect(recorded(three)).toEqual(["R-01 Left open", "R-02 Left open", "R-03 Left open"]);

    const two = await reviewed(TWO);
    const shown = await report(two, "awaiting-approval");
    expect(shown.directive?.change_notices?.at(-1), shown.out).toBe(LINE_TWO);
  });

  test("four or more open points: the open ids and the count by severity, a word the engine does not rank counted under its own name", async () => {
    const five = await reviewed(FIVE);
    const opened = await report(five, "awaiting-approval");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE_FIVE);
    await approve(five);
    expect(recorded(five)).toEqual(["R-01 Left open", "R-02 Left open", "R-03 Left open", "R-04 Left open", "R-05 Left open"]);

    const minor = await reviewed(FOUR_MINOR);
    const shown = await report(minor, "awaiting-approval");
    expect(shown.directive?.change_notices?.at(-1), shown.out).toBe(LINE_FOUR_MINOR);
  });

  test("at the third change request, where the gate also offers Accept as-is, the line covers it, and Accept as-is leaves the point open", async () => {
    const proj = await reviewed([FINDING]);
    expect((await report(proj, "awaiting-approval")).directive?.kind).toBe("print");
    let shown: Directive | null = null;
    for (let round = 1; round <= 3; round++) {
      expect((await say(proj, `tighten it, round ${round}`, "claude")).status).toBe(0);
      const rejected = await report(proj, "rejected", ["--user-input", "Request Changes", "--reason", "tighten it"]);
      expect(rejected.status, rejected.out).toBe(0);
      const revised = await report(proj, "revised");
      expect(revised.status, revised.out).toBe(0);
      shown = revised.directive;
    }
    expect([shown?.revision_cycle, shown?.accept_as_is]).toEqual([3, "offered"]);
    expect(shown?.change_notices?.filter(isOpenPointsLine)).toEqual([LINE_AS_IS]);
    await approve(proj, "claude", "Accept as-is");
    expect(recorded(proj)).toEqual(["R-01 Left open"]);
  });

  test("at the last stage of the plan it says that the work ends with the point still open, and a plain Approve completes the work with it left open", async () => {
    const proj = await reviewed([FINDING]);
    planGoesOnTo(proj, []);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE_LAST);
    const shown = await next(proj, []);
    expect((shown.directive as Directive | null)?.change_notices?.filter(isOpenPointsLine), shown.out).toEqual([LINE_LAST]);
    expect(completions(proj)).toBe(0);
    await approve(proj);
    expect(recorded(proj)).toEqual(["R-01 Left open"]);
    expect(completions(proj)).toBe(1);
  });

  test("two points at the last stage, and the same gate once the person's plan builds after it again", async () => {
    const proj = await reviewed(TWO);
    planGoesOnTo(proj, []);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE_TWO_LAST);
    // The line follows the plan as it stands when the gate is shown, not the one it was opened on. Code Generation
    // counts wherever it comes in what is left, not only as the next stage.
    planGoesOnTo(proj, ["user-stories", "code-generation", "build-and-test"]);
    const shown = await next(proj, []);
    expect((shown.directive as Directive | null)?.change_notices?.filter(isOpenPointsLine), shown.out).toEqual([LINE_TWO]);
    await approve(proj);
    expect(completions(proj)).toBe(0);
  });

  test("where stages still come but nothing is built any more, it says only that the work moves on with the point still open", async () => {
    const proj = await reviewed([FINDING]);
    planGoesOnTo(proj, ["user-stories"]);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE_NOTHING_BUILT);
    await approve(proj);
    expect(recorded(proj)).toEqual(["R-01 Left open"]);
    expect(completions(proj)).toBe(0);
  });

  test("a gate with no open point carries no line, and Approve records nothing about points", async () => {
    const proj = await reviewed([]);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.kind, opened.out).toBe("print");
    expect((opened.directive?.change_notices ?? []).filter(isOpenPointsLine), opened.out).toEqual([]);
    expect((opened.directive?.change_notices ?? []).filter((line) => line.startsWith("Approve accepts")), opened.out).toEqual([]);
    expect(await brief(proj)).not.toContain("**Decision options:**");
    await approve(proj);
    expect(recorded(proj)).toEqual([]);
  });
});

// The line is the engine's, so every harness's gate step carries the same words; what differs is how the person's
// reply reaches the record (each harness's own prompt hook). Claude Code's terminal draws the line inside its question
// box instead (t-gate-notice-in-box); here the Agent SDK stands for Claude Code. Cursor and opencode have no prompt
// hook in this corpus; their gate step is this same engine step.
const HARNESSES: Harness[] = ["claude", "codex", "kiro", "kiro-ide", "copilot"];

describe("every harness's gate path carries the line, and a plain Approve said there leaves the point open", () => {
  for (const harness of HARNESSES) {
    test(`${harness}: the step that opens the gate carries the line last, and the person's Approve records the point as left open`, async () => {
      const proj = await reviewed([FINDING]);
      const opened = await report(proj, "awaiting-approval");
      expect(opened.directive?.kind, opened.out).toBe("print");
      expect(opened.directive?.change_notices?.at(-1), opened.out).toBe(LINE);
      await approve(proj, harness);
      expect(recorded(proj)).toEqual(["R-01 Left open"]);
    });
  }
});

// A gate opened before an update kept, beside its review, the brief AI-DLC
// printed then, which ended with its own list of the gate's choices; the
// approval names the brief it records by its digest.
const OLDER_LIST = [
  "**Decision options:**",
  "- **Approve** - continue; no findings are open.",
  "- **Request Changes** - return to the listed artifacts so the required actions can be addressed.",
].join("\n");

function keepOlderBrief(proj: string, shown: string): string {
  const older = `${shown.split("\n\n**Decision options:**")[0].trimEnd()}\n\n${OLDER_LIST}\n`;
  const digest = createHash("sha256").update(older).digest("hex");
  const dir = join(seededRecordDir(proj), ".aidlc-engine", "reviews", STAGE, "stage", "briefs");
  writeFileSync(join(dir, `${digest}.md`), older);
  writeFileSync(join(dir, "latest.json"), `${JSON.stringify({ digest, why: "first", at: "2026-01-01T00:00:00Z" })}\n`);
  return digest;
}

function rows(proj: string, event: string): string[] {
  return readAuditShardEvents(proj)
    .filter((entry) => entry.event === event && auditBlockField(entry.block, "Stage") === STAGE)
    .map((entry) => entry.block);
}

function keptBrief(proj: string, digest: string): string {
  return readFileSync(join(seededRecordDir(proj), ".aidlc-engine", "reviews", STAGE, "stage", "briefs", `${digest}.md`), "utf-8");
}

describe("a gate opened before an update is approved after it as before", () => {
  test("shown again, it keeps its question, says nothing changed, and Approve records the brief shown last", async () => {
    const proj = await reviewed([]);
    const opened = await report(proj, "awaiting-approval");
    expect(opened.directive?.kind, opened.out).toBe("print");
    keepOlderBrief(proj, await brief(proj));

    const asked = (opened.directive as { question_id?: string }).question_id;
    expect(asked, opened.out).toBeString();
    const again = await next(proj, []);
    expect(again.directive?.gate_only, again.out).toBe(true);
    expect(again.directive?.question_id, again.out).toBe(asked);
    const said = [...((again.directive?.change_notices as string[] | undefined) ?? []), String(again.directive?.narration ?? "")];
    expect(said.join("\n"), again.out).not.toContain("changed after");
    const shown = await brief(proj);
    await approve(proj);

    expect(rows(proj, "STAGE_AWAITING_APPROVAL")).toHaveLength(1);
    const approved = rows(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    const digest = createHash("sha256").update(shown).digest("hex");
    expect(auditBlockField(approved[0], "Brief Digest")).toBe(`sha256:${digest}`);
    expect(keptBrief(proj, digest)).toBe(shown);
    expect(recorded(proj)).toEqual([]);
  });

  test("approved straight away, it records the brief it kept", async () => {
    const proj = await reviewed([]);
    expect((await report(proj, "awaiting-approval")).directive?.kind).toBe("print");
    const older = keepOlderBrief(proj, await brief(proj));
    await approve(proj);
    const approved = rows(proj, "GATE_APPROVED");
    expect(approved).toHaveLength(1);
    expect(auditBlockField(approved[0], "Brief Digest")).toBe(`sha256:${older}`);
    expect(keptBrief(proj, older)).toEndWith(`${OLDER_LIST}\n`);
    expect(recorded(proj)).toEqual([]);
  });
});
