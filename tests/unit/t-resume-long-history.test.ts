// covers: function:fitKeptReplies, function:oversizeDirectiveMessage
//
// A stage whose questions file still has a blank answer is handed back what the
// person replied since it started, with its questions and answers on record
// (t-resume-kept-replies). Nothing limited how much: a long stage's step grew
// past what one instruction can hold, and from then on every `next`, a new chat
// and a compacted one included, answered only that the step could not be sent,
// a little longer with each message (four reports: Codex, Claude Code and
// Copilot, whose limit is lower). These cases seed such a stage with the real
// hook and the real log rows, and run the packaged engine at both limits.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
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

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995000-7a11-7000-8000-00000000c0de";
const LATER = "01995000-7a11-7000-8000-00000000beef";
const STAGE = "feasibility";

type Kept = { questions: string[]; answers: string[]; replies: string[]; note: string };
type Host = { name: string; limit: number; engine: (proj: string) => string };

const HOSTS: Host[] = [
  { name: "the common limit", limit: 28 * 1024, engine: () => join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts") },
  {
    name: "Copilot's limit",
    limit: 19_000,
    engine: (proj) => {
      cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(proj, ".aidlc"), { recursive: true });
      return join(proj, ".aidlc", "tools", "aidlc-orchestrate.ts");
    },
  },
];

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
function says(proj: string, prompt: string): void {
  const r = spawnSync(BUN, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...env(SESSION), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
}

const asked = (proj: string, question: string) =>
  appendAuditEntry("DECISION_RECORDED", { Stage: STAGE, Decision: question, Options: "A,B,Other" }, proj);
const recorded = (proj: string, answer: string) =>
  appendAuditEntry("QUESTION_ANSWERED", { Stage: STAGE, Details: answer }, proj);

// Words of about `chars` characters that start with their own name, so a cut one shows.
const words = (name: string, chars: number) =>
  `${name}: ${"we keep the monthly report small and send it by mail. ".repeat(Math.ceil(chars / 54))}`.slice(0, chars - 4) + " end";

const questionsFile = (written: number, total: number) =>
  `# Feasibility questions\n${
    Array.from({ length: total }, (_, i) =>
      `\n## Question ${i + 1}\nWhat about point ${i + 1}?\n\nA) Yes\nB) No\nX) Other\n\n[Answer]:${i < written ? " A" : ""}\n`).join("")
  }`;

for (const host of HOSTS) {
  describe(`a stage with a long question history resumes at ${host.name}`, () => {
    let proj: string;
    let engine: string;
    beforeEach(() => {
      resetAidlcEnv();
      proj = createOrchestrationTestProject();
      engine = host.engine(proj);
      seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
      appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-architect-agent" }, proj);
      const dir = join(seededRecordDir(proj), "ideation", STAGE);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${STAGE}-questions.md`), questionsFile(13, 14));
    });
    afterEach(() => cleanupTestProject(proj));

    const next = () => runOrchestrateNext(engine, proj, [], { cwd: proj, env: env(LATER) });

    // The reported shape: 16 questions, 14 answers and 23 messages, about 37 KB.
    test("the reported history: 13 answers written, the 14th blank, and messages since", () => {
      for (let i = 1; i <= 16; i++) asked(proj, words(`question ${i}`, 300));
      for (let i = 1; i <= 14; i++) recorded(proj, words(`answer ${i}`, 400));
      const said = Array.from({ length: 23 }, (_, i) => words(`reply ${i + 1}`, 1100));
      for (const reply of said) says(proj, reply);
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
      const kept = step.directive?.kept_replies as Kept;
      expect(Buffer.byteLength(step.stdout.trim(), "utf-8")).toBeLessThanOrEqual(host.limit);
      expect(kept.replies.length).toBeGreaterThan(1);
      expect(kept.replies).toEqual(said.slice(-kept.replies.length));
    });

    // Long answers on record: with every reply but the newest left out it still does not fit.
    test("the questions and answers on record alone are over the limit", () => {
      for (let i = 1; i <= 14; i++) {
        asked(proj, words(`question ${i}`, 900));
        recorded(proj, words(`answer ${i}`, 1200));
      }
      says(proj, words("the pending answer", 600));
      says(proj, "please continue");
      const step = next();
      expect(step.directive?.kind, step.out).toBe("run-stage");
    });
  });
}
