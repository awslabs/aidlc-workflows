// covers: function:mutationIntent, function:evaluate, hook:aidlc-plan-approval-guard
//
// While the code plan waits for the person's answer, a refusal says what is so.
// Seen with Claude Code: the person answered "yes, fix them" to AI-DLC's line on
// three review points, a shell line of the agent was refused with "Nothing is
// built or changed while the plan waits for your approval.", so the agent
// changed nothing and told the person it could not.
//
//   - a line the guard cannot read is refused in words that say so and name the
//     way on, never that nothing is changed, and so is AI-DLC's command in a
//     form the guard does not take (`timeout 60 aidlc ...`);
//   - a jump, a switch or a setting nobody asked for keeps the person's sentence, and the
//     developer its own refusal.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject } from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import {
  answer,
  cleanupWorktreeFixtures,
  createCodeGenerationProject,
  DEVELOPER,
  next,
  reply,
  SESSION,
  SHAPES,
  STATES,
  stageDir,
  writePlan,
  type BuiltState,
  type Verdict,
} from "../harness/code-generation-states.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS * 4);

const PLAN_WAITS = "Nothing is built or changed while the plan waits for your approval.";
const OWN_COMMAND = "Run AI-DLC's command exactly as the step gives it, as a command of its own.";
const UNREAD =
  "This shell command could not be read, so AI-DLC cannot tell whether it writes files. " +
  "A read written out, naming each file (for example `cat src/app.ts`), runs while the plan waits.";
const READS =
  "cat nfr-requirements/security-requirements.md; echo =====; cat nfr-requirements/tech-stack-decisions.md; " +
  "echo ====; cat nfr-requirements/traceability.json";

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  cleanupWorktreeFixtures();
});

function build(id: string): BuiltState {
  const state = STATES.find((builder) => builder.id === id)!.build();
  created.push(state.proj);
  mkdirSync(stageDir(state.proj), { recursive: true });
  return state;
}

/** One shell call typed in `cwd`, as Claude Code hands it to the installed hook. */
function typedIn(state: BuiltState, cwd: string, command: string, mark: Record<string, string> = {}): Verdict {
  const result = spawnSync(process.execPath, [join(state.proj, ".claude", "hooks", "aidlc-plan-approval-guard.ts")], {
    cwd: state.proj,
    input: JSON.stringify({
      hook_event_name: "PreToolUse", session_id: state.session, cwd, tool_name: "Bash", tool_input: { command }, ...mark,
    }),
    env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: state.proj, AIDLC_PROJECT_DIR: state.proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { code: result.status ?? -1, said: (result.stderr ?? "").trim() };
}

describe("what the refusal says", () => {
  test("while the plan question is open, a line the guard cannot read is said to be unread, with the way on", async () => {
    const state = build("S3");
    const wrong: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const command of ['cat README.md; aidlc engine status; echo "exit $?"', 'cat README.md; cd "$PROJECT" && aidlc engine status']) {
        const { code, said } = await shape.call(state.proj, state.session, { tool: "Bash", command });
        if (code !== 2 || said !== `${UNREAD} ${OWN_COMMAND}`) wrong.push(`[${shape.name}] ${command} -> ${code} ${said}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  // The whole refusal, so nothing of the fence's own stands in front or behind.
  test.each(["strict", "off"] as const)("Guard Policy %s: the refusal is those words and no others", (policy) => {
    const proj = createCodeGenerationProject(policy);
    created.push(proj);
    next(proj);
    writePlan(proj);
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    const state: BuiltState = { proj, session: SESSION, approved: false, how: `the plan question open, Guard Policy ${policy}` };
    for (const [command, said] of [
      ['aidlc engine status; echo "exit $?"', `${UNREAD} ${OWN_COMMAND}`],
      ["timeout 60 aidlc engine status", OWN_COMMAND],
      ["node .claude/tools/aidlc.ts engine status", OWN_COMMAND],
      ["echo x > src/slugify.ts", PLAN_WAITS],
      ["aidlc jump execute --target requirements-analysis --direction backward", PLAN_WAITS],
    ]) {
      expect(typedIn(state, proj, command), command).toEqual({ code: 2, said });
    }
  });

  // Once they replied, or while they edit the files, what the refusal says of
  // that stands: it names the step that carries it out.
  test("the person's reply to the plan question, and their editing, are said as before", () => {
    const line = 'aidlc engine status; echo "exit $?"';
    for (const [words, choice, said] of [
      ["approve", "Approve Plan", "The person has approved the plan for the zero-Unit stage-level implementation. Run "],
      ["rename slugify to toSlug", "Request Changes", "The person has answered the plan question. Run "],
    ]) {
      const state = build("S3");
      expect(reply(state.proj, words).status).toBe(0);
      expect(answer(state.proj, choice).status).toBe(0);
      const verdict = typedIn(state, state.proj, line);
      expect(verdict.code, choice).toBe(2);
      expect(verdict.said, choice).toStartWith(said);
    }
    for (const [id, said] of [
      ["S6", "The person is editing the plan files themselves: leave those files to them."],
      ["S6b", "The person is editing the plan files themselves and has replied since: "],
    ]) {
      const state = build(id);
      const verdict = typedIn(state, state.proj, line);
      expect(verdict.code, id).toBe(2);
      expect(verdict.said, id).toStartWith(said);
    }
  });

  test("before the plan is written, a line with AI-DLC's command the guard cannot read is said to be unread too", () => {
    const state = build("S1");
    const verdict = typedIn(state, state.proj, 'aidlc engine status; echo "exit $?"');
    expect(verdict.code).toBe(2);
    expect(verdict.said).toStartWith("This shell command could not be read, so AI-DLC cannot tell whether it writes files. ");
    expect(verdict.said).toContain(`runs while the plan waits. ${OWN_COMMAND}`);
    expect(verdict.said).not.toContain("mutation-capable");
  });

  test("while the plan question is open, AI-DLC's command in a form the guard does not take is told to run on its own, not that nothing is changed", () => {
    const state = build("S3");
    for (const command of [
      "timeout 60 aidlc engine status",
      `${READS}; (cd '${state.proj}' && bun .claude/tools/aidlc.ts engine status)`,
    ]) {
      const verdict = typedIn(state, stageDir(state.proj), command);
      expect(verdict, command).toEqual({ code: 2, said: OWN_COMMAND });
    }
  });

  test("a jump, a switch or a setting nobody asked for keeps the person's sentence, whatever stands beside it, and the developer its own refusal", async () => {
    const state = build("S3");
    for (const command of [
      "node --version; aidlc jump execute --target requirements-analysis --direction backward",
      "cat README.md; aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes",
      "npm test; aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes",
      "node --version; aidlc config --download",
    ]) {
      const verdict = typedIn(state, state.proj, command);
      expect(verdict.code, command).toBe(2);
      expect(verdict.said, command).toBe(PLAN_WAITS);
    }
    const sent = await SHAPES[0].call(state.proj, state.session, { tool: "Task", agent: DEVELOPER, prompt: "Build the plan." });
    expect(sent.code).toBe(2);
    expect(sent.said).toContain("Code generation cannot start for the zero-Unit stage-level implementation");
  });
});
