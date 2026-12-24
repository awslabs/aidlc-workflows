// covers: function:fitKeptReplies, function:repliesSinceLastAnswer, function:lastReplyTooLong, function:oversizeDirectiveMessage
//
// A stage whose questions file still has a blank answer is handed back what the
// person replied since it started, with its questions and answers on record
// (t-resume-kept-replies). Nothing limited how much: a long stage's step grew
// past what one instruction can hold, and from then on every `next`, in a new
// chat or after a compaction too, answered only that the step could not be
// sent, a little longer with each message (four reports: Codex, Claude Code
// and Copilot, whose limit is lower). These cases seed such a stage with the
// real prompt hook and run the packaged engine. What has to hold: the step goes
// out; the replies no answer on record came after are the last to go, the
// newest never; a step that fits is not touched; and the size error names the
// person's reply only when that reply is what does not fit.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { writeSessionSelectionNotice } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995000-7a11-7000-8000-00000000c0de";
const LATER = "01995000-7a11-7000-8000-00000000beef";
const STAGE = "feasibility";
const LEFT_OUT = "the oldest are left out here";

type Kept = { questions: string[]; answers: string[]; replies: string[]; note: string };
type Host = { name: string; limit: number; engine: (proj: string) => string };

const COMMON: Host = {
  name: "the common limit",
  limit: 28 * 1024,
  engine: () => join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"),
};
const COPILOT: Host = {
  name: "Copilot's limit",
  limit: 19_000,
  engine: (proj) => {
    cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(proj, ".aidlc"), { recursive: true });
    return join(proj, ".aidlc", "tools", "aidlc-orchestrate.ts");
  },
};

function env(session: string): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_SKIP_ARTIFACT_GUARD: "1",
    AIDLC_UNATTENDED: "0",
    AIDLC_SESSION_OVERRIDE: session,
  };
  delete e.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete e.AIDLC_SESSION_OVERRIDE_SOURCE;
  return e;
}

// What the person types, through the real UserPromptSubmit route every harness uses.
function says(proj: string, prompt: string): string {
  const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...env(SESSION), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
  return prompt;
}

const asked = (proj: string, question: string) =>
  appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: question, Options: "A,B,Other" }, proj);
const recorded = (proj: string, answer: string) =>
  appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: answer }, proj);

// Exactly `chars` characters, with a name first and an end, so half an entry would show.
const words = (name: string, chars: number) =>
  `${`${name}: ${"we keep the monthly report small and send it by mail. ".repeat(Math.ceil(chars / 54))}`.slice(0, chars - 4)} end`;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf-8");

function longStage(host: Host): { proj: string; next: () => ReturnType<typeof runOrchestrateNext> } {
  resetAidlcEnv();
  const proj = createOrchestrationTestProject();
  const engine = host.engine(proj);
  seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
  appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-architect-agent" }, proj);
  const dir = join(seededRecordDir(proj), "ideation", STAGE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${STAGE}-questions.md`),
    `# Feasibility questions\n${
      Array.from({ length: 14 }, (_, i) =>
        `\n## Question ${i + 1}\nWhat about point ${i + 1}?\n\nA) Yes\nB) No\nX) Other\n\n[Answer]:${i < 12 ? " A" : ""}\n`).join("")
    }`,
  );
  return { proj, next: () => runOrchestrateNext(engine, proj, [], { cwd: proj, env: env(LATER) }) };
}

for (const host of [COMMON, COPILOT]) {
  describe(`a stage with a long question history resumes at ${host.name}`, () => {
    let proj: string;
    let next: ReturnType<typeof longStage>["next"];
    beforeEach(() => {
      ({ proj, next } = longStage(host));
    });
    afterEach(() => cleanupTestProject(proj));

    test("the replies already answered go first, and what came after the last answer reaches the agent", () => {
      const said: string[] = [];
      for (let i = 1; i <= 10; i++) {
        asked(proj, words(`question ${i}`, 300));
        said.push(says(proj, words(`reply ${i}`, 2000)));
        recorded(proj, words(`answer ${i}`, 400));
      }
      const later = [words("the pending answer", 900), "why does it not go on?", "please continue"];
      for (const reply of later) said.push(says(proj, reply));
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
      expect(bytes(step.directive)).toBeLessThanOrEqual(host.limit);
      const kept = step.directive?.kept_replies as Kept;
      expect(kept.replies.length).toBeGreaterThanOrEqual(later.length);
      expect(kept.replies.length).toBeLessThan(said.length);
      expect(kept.replies).toEqual(said.slice(-kept.replies.length));
      expect([kept.questions.length, kept.answers.length]).toEqual([10, 10]);
      expect(kept.note).toContain(LEFT_OUT);
      // Its rules came in parts before it, and asking again gives the same step.
      expect(step.steering.length).toBeGreaterThan(0);
      expect(next().stdout).toBe(step.stdout);
    });

    // Leaving out replies alone would never make this one fit.
    test("questions and answers on record that are too long alone give way to two answers not written yet", () => {
      for (let i = 1; i <= 14; i++) {
        asked(proj, words(`question ${i}`, 900));
        recorded(proj, words(`answer ${i}`, 1200));
      }
      const later = [words("the first pending answer", 600), words("the second pending answer", 600), "please continue"];
      for (const reply of later) says(proj, reply);
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
      expect(bytes(step.directive)).toBeLessThanOrEqual(host.limit);
      const kept = step.directive?.kept_replies as Kept;
      expect(kept.replies).toEqual(later);
      // The questions are in the file whole, so they go before the answers; the newest answers stay.
      expect(kept.questions.length).toBeLessThan(14);
      expect(kept.questions.length === 0 || kept.answers.length === 14).toBe(true);
      expect(kept.answers.at(-1)).toBe(words("answer 14", 1200));
    });
  });
}

describe("a step is only touched when it does not fit, and the size error names what does not", () => {
  let proj: string;
  let next: ReturnType<typeof longStage>["next"];
  const start = (host: Host) => {
    ({ proj, next } = longStage(host));
  };
  afterEach(() => cleanupTestProject(proj));

  test("a step just under its limit keeps every entry and its note; a line said after the fit still goes out with it", () => {
    start(COMMON);
    asked(proj, "How would you like to answer the questions?");
    recorded(proj, "Guide me");
    const said = [says(proj, "1")];
    const { note } = next().directive?.kept_replies as Kept;
    expect(note.endsWith("Never ask them again what they already answered.")).toBe(true);
    // Under the limit by less than the room a cut step gets. The lead's persona and the rules leave the step as it
    // grows, so it is filled to within 500 bytes first; the last reply then fills it to the byte.
    const target = COMMON.limit - 100;
    for (let room = target; room > 0;) {
      const { rules_content: _rules, lead_persona: _persona, ...alone } = next().directive as Record<string, unknown>;
      room = target - bytes(alone) - bytes("") - 1;
      const last = room <= 500;
      said.push(says(proj, words("reply", last ? room : Math.min(7900, room - 300))));
      if (last) room = 0;
    }
    const whole = next().directive;
    expect(bytes(whole)).toBe(target);
    expect(whole?.kept_replies).toEqual({
      questions: ["How would you like to answer the questions?"], answers: ["Guide me"], replies: said, note,
    });

    const line = words("This chat now works on another piece of work", 200);
    writeSessionSelectionNotice(proj, LATER, line);
    const noticed = next();
    expect(noticed.directive?.kind, noticed.out).toBe("run-stage");
    expect(bytes(noticed.directive)).toBeLessThanOrEqual(COMMON.limit);
    expect(noticed.directive?.change_notices).toContain(line);
    const kept = noticed.directive?.kept_replies as Kept;
    expect(kept.replies).toEqual(said.slice(-kept.replies.length));
    expect(kept.note).toBe(`${note} Not all of it fits in this step, so the oldest are left out here; the answers ` +
      "already written are in the questions file, so read it before asking anything.");
  });

  test("one last reply too long by itself is named, with the file to answer in, and a short message goes on", () => {
    start(COPILOT);
    says(proj, "1");
    says(proj, "\u6708".repeat(7000));
    const error = next().directive as { kind: string; message: string };
    expect(error.kind).toBe("error");
    expect(error.message).toContain("GitHub Copilot shows at most 19000 bytes of one command result. " +
      "Your last reply is too long for AI-DLC to pass on in one piece. Send it again as a few shorter messages, or " +
      "fill in every empty [Answer]: line in aidlc/");
    expect(error.message).toContain(`/ideation/${STAGE}/${STAGE}-questions.md, then ask AI-DLC to continue.`);
    expect(error.message).not.toContain("knowledge");
    says(proj, "A, once a month");
    const step = next();
    expect(step.directive?.kind, step.out).toBe("run-stage");
    expect((step.directive?.kept_replies as Kept).replies).toEqual(["A, once a month"]);
  });

  test("a step too long without any reply still names the knowledge files", () => {
    start(COPILOT);
    says(proj, "1");
    const data = join(proj, ".aidlc", "tools", "data", "harness.json");
    writeFileSync(data, JSON.stringify({ ...JSON.parse(readFileSync(data, "utf-8")), directiveMaxBytes: 9000 }));
    const dir = join(proj, ".aidlc", "knowledge", "aidlc-architect-agent");
    for (let i = 0; i < 110; i++) writeFileSync(join(dir, `team-practice-${i}.md`), `# Practice ${i}\n`);
    const error = next().directive as { kind: string; message: string };
    expect(error.kind).toBe("error");
    expect(error.message).toContain("The usual cause is a long list of knowledge files");
    expect(error.message).not.toContain("Your last reply");
  });
});
