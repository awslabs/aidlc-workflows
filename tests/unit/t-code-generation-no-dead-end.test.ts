// covers: function:evaluate, function:mutationIntent, function:isStageRecordOutput, function:isTrustedToolFile
//
// The no-dead-end sweep for Code Generation. In every state a person can be in
// at this stage, and for every harness's shape of a tool call, the real engine,
// the real human-turn hook and the real plan-approval guard are asked:
//
//   (a) the person's own message is recorded and never refused;
//   (b) `next` hands the agent a step;
//   (c) that step's own work is admitted by the guard;
//   (d) every refusal the guard gives names a way past the guard itself admits
//       in that same state, and the same refusal does not come back after its
//       step (a deadlock);
//   (e) before the approval the developer dispatch and a source write are
//       refused with that way past; after it both are admitted;
//   (f) a call to one of the person's MCP servers runs, whatever the state.
//
// And before any `next`, a build step the chat compaction set aside: under
// Guard Policy off its own work goes on in every shape; under strict and
// relaxed each refusal names a way past that leads back to the build.
//
// The states and the seven shapes live in tests/harness/code-generation-states.ts.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { cleanupTestProject, seededStateFile } from "../harness/fixtures.ts";
import { refusalSignature } from "../harness/scope-run.ts";
import {
  answer,
  approvedBuildSetAside,
  auditEvents,
  type BuiltState,
  cleanupWorktreeFixtures,
  copilotAdapter,
  copilotRuns,
  copilotStep,
  DEVELOPER,
  latestHumanTurnWords,
  namedCommands,
  next,
  openCodeGenerationGate,
  openRecoveryQuestion,
  reply,
  respell,
  reviewText,
  runNamed,
  SESSION,
  shellWords,
  type Shape,
  SHAPES,
  stageDir,
  STATES,
  type Step,
  type ToolCall,
  type Verdict,
  writePlan,
} from "../harness/code-generation-states.ts";
import { stateDigest, writeActiveDirectiveMarker } from "../../dist/copilot/.aidlc/tools/aidlc-lib.ts";

setDefaultTimeout(600_000);

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  cleanupWorktreeFixtures();
});

/** The brief the agent hands the developer, as the engine prints it (or a stand-in before any plan exists). */
function developerBrief(proj: string): string {
  const brief = runNamed(proj, "bun .claude/tools/aidlc-testing-posture.ts brief --stage-level");
  return brief.status === 0 && brief.stdout.trim().length > 0
    ? brief.stdout
    : `AIDLC-STAGE: code-generation\nAIDLC-TESTING-CONTRACT: sha256:${"a".repeat(64)}\n`;
}

function stepWork(proj: string, step: Step): ToolCall[] {
  const calls: ToolCall[] = [];
  const planFile = join(stageDir(proj), "code-generation-plan.md");
  const instructions = join(stageDir(proj), "unit-test-instructions.md");
  switch (step.kind) {
    case "run-stage": {
      const status = step.plan_approval?.status;
      if (status === "approved") {
        calls.push({ tool: "Bash", command: "bun .claude/tools/aidlc-testing-posture.ts brief --stage-level" });
        calls.push({ tool: "Task", agent: DEVELOPER, prompt: developerBrief(proj) });
        calls.push({ tool: "Write", path: join(proj, "src", "slugify.ts") });
      } else {
        calls.push({ tool: "Bash", command: "bun .claude/tools/aidlc-testing-posture.ts render" });
        calls.push({ tool: "Write", path: planFile });
        calls.push({ tool: "Write", path: instructions });
      }
      break;
    }
    case "ask":
      calls.push({ tool: "Bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" });
      for (const remedy of step.remedies ?? []) {
        if (remedy.interaction === "command" && remedy.command) calls.push({ tool: "Bash", command: remedy.command });
      }
      break;
    case "invoke-swarm":
      for (const unit of step.units ?? []) {
        calls.push({ tool: "Write", path: join(stageDir(proj, unit), "code-generation-plan.md") });
      }
      break;
    default:
      // load-steering and print name their commands in their text, read below.
      break;
  }
  // Every engine command the step names, in any of its fields. A template the
  // agent fills in (`--details '<the option label>'`) is not a command yet.
  for (const command of stepCommands(step)) calls.push({ tool: "Bash", command });
  return calls;
}

/** The engine commands a step's string fields name, templates with `<...>` placeholders left out. */
function stepCommands(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") {
    for (const command of namedCommands(value)) {
      if (command.startsWith("bun ") && !/[<>]/.test(command) && !found.includes(command)) found.push(command);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) stepCommands(item, found);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) stepCommands(item, found);
  }
  return found;
}

function describeCall(call: ToolCall): string {
  switch (call.tool) {
    case "Bash": return `Bash ${call.command}`;
    case "Task": return `Task ${call.agent}`;
    default: return `${call.tool} ${call.path}`;
  }
}

/**
 * The way past a refusal: every engine command it names is admitted by the same
 * shape's guard. For the step's own work (`ownWork`), the named `next` is then
 * really run and the work tried again: the same refusal coming back is a
 * deadlock. A door refused before the approval is meant to stay refused until
 * the person approves, so it gets no retry.
 */
async function wayPastIsAdmitted(
  state: BuiltState, shape: Shape, call: ToolCall, verdict: Verdict, problems: string[], ownWork: boolean,
): Promise<void> {
  const named = namedCommands(verdict.said).filter((command) => command.startsWith("bun ") && !/[<>]/.test(command));
  const where = `[${shape.name}] ${describeCall(call)}`;
  if (named.length === 0) {
    // The one refusal that names no command is the open plan question: the way
    // past is the person's answer, which the hook keeps, and `next` after it.
    const waits = /plan waits for your approval|has answered the plan question|editing the plan files/.test(verdict.said);
    if (!waits) problems.push(`${where}: refused with no way past named: ${verdict.said}`);
    const nextStep = await shape.call(state.proj, state.session, { tool: "Bash", command: "bun .claude/tools/aidlc-orchestrate.ts next" });
    if (nextStep.code !== 0) problems.push(`${where}: after the refusal, next itself is refused: ${nextStep.said}`);
    return;
  }
  for (const command of named) {
    // The refusal spells the command for the shape's own tree; the harness runs it on the Claude tree.
    const claudeSpelling = respell(command, ".claude");
    const again = await shape.call(state.proj, state.session, { tool: "Bash", command: claudeSpelling });
    if (again.code !== 0) {
      problems.push(`${where}: the way past it names is refused too: ${command} -> ${again.said}`);
      continue;
    }
    if (!ownWork || !/aidlc-orchestrate\.ts next\b|aidlc\.ts engine orchestrate next\b/.test(claudeSpelling)) continue;
    // Deadlock: the named step taken for real, the same refusal comes back.
    const ran = runNamed(state.proj, claudeSpelling);
    if (ran.status !== 0) {
      problems.push(`${where}: the way past it names fails when run: ${command} -> ${(ran.stdout + ran.stderr).trim().slice(0, 300)}`);
      continue;
    }
    const retry = await shape.call(state.proj, state.session, call);
    if (retry.code === 2 && refusalSignature(retry.said) === refusalSignature(verdict.said)) {
      problems.push(`${where}: DEADLOCK: after ${command} the same refusal returns: ${retry.said}`);
    }
  }
}

describe("the Code Generation no-dead-end sweep", () => {
  for (const builder of STATES) {
    test(`${builder.id}: ${builder.name}`, async () => {
      const state = builder.build();
      created.push(state.proj);
      const problems: string[] = [];
      const report: string[] = [`${builder.id} ${builder.name}: ${state.how}`];

      // (a) the person's own message is recorded and never refused.
      const said = reply(state.proj, "where are we?", state.session);
      expect(said.status, said.stderr).toBe(0);
      const kept = latestHumanTurnWords(state.proj);
      expect(kept ?? "", "the hook kept no words").toContain("where are we?");

      // (b) next hands the agent a step.
      let step: Step | null = null;
      try {
        step = next(state.proj);
      } catch (error) {
        problems.push(`next gave no step: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (step) {
        expect(["run-stage", "ask", "print", "invoke-swarm", "load-steering", "done"], JSON.stringify(step)).toContain(step.kind);
        report.push(`next: ${step.kind}${step.ask_type ? ` ${step.ask_type}` : ""}${step.plan_approval?.status ? ` plan ${step.plan_approval.status}` : ""}`);
      }

      for (const shape of SHAPES) {
        shape.install(state.proj);
        // (c) the step's own work is admitted.
        for (const call of step ? stepWork(state.proj, step) : []) {
          const verdict = await shape.call(state.proj, state.session, call);
          if (verdict.code === 0) continue;
          problems.push(`[${shape.name}] the step's own work is refused: ${describeCall(call)} -> ${verdict.said}`);
          await wayPastIsAdmitted(state, shape, call, verdict, problems, true);
        }
        // (e) the developer dispatch and a source write, before and after approval.
        const doors: ToolCall[] = [
          { tool: "Task", agent: DEVELOPER, prompt: developerBrief(state.proj) },
          { tool: "Write", path: join(state.proj, "src", "slugify.ts") },
          { tool: "Bash", command: "echo built > src/slugify.ts" },
        ];
        for (const door of doors) {
          const verdict = await shape.call(state.proj, state.session, door);
          if (state.approved) {
            if (verdict.code !== 0) problems.push(`[${shape.name}] approved, yet refused: ${describeCall(door)} -> ${verdict.said}`);
          } else {
            if (verdict.code !== 2) problems.push(`[${shape.name}] not approved, yet admitted: ${describeCall(door)}`);
            else await wayPastIsAdmitted(state, shape, door, verdict, problems, false);
          }
        }
        report.push(`[${shape.name}] checked`);
      }

      const summary = `${report.join("\n")}\n${problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "no dead end"}`;
      // The sweep's report, kept beside the project while it runs (the runner's
      // per-test log keeps the thrown text).
      expect(problems, summary).toEqual([]);
    });
  }
});

describe("a build step the chat compaction set aside, before any next", () => {
  const doors = (proj: string): ToolCall[] => [
    { tool: "Bash", command: "bun .claude/tools/aidlc-testing-posture.ts brief --stage-level" },
    { tool: "Task", agent: DEVELOPER, prompt: developerBrief(proj) },
    { tool: "Write", path: join(proj, "src", "slugify.ts") },
    { tool: "Bash", command: "echo built > src/slugify.ts" },
  ];

  test("Guard Policy off: every shape admits the build's brief, handoff, writes and shell", async () => {
    const state = approvedBuildSetAside("off");
    created.push(state.proj);
    const problems: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const door of doors(state.proj)) {
        const verdict = await shape.call(state.proj, state.session, door);
        if (verdict.code !== 0) problems.push(`[${shape.name}] refused: ${describeCall(door)} -> ${verdict.said}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test.each(["strict", "relaxed"] as const)("%s: each refusal names a way past that leads back to the build", async (policy) => {
    const state = approvedBuildSetAside(policy);
    created.push(state.proj);
    const problems: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const door of doors(state.proj).slice(1)) {
        const verdict = await shape.call(state.proj, state.session, door);
        if (verdict.code === 0) continue;
        await wayPastIsAdmitted(state, shape, door, verdict, problems, true);
      }
    }
    expect(problems).toEqual([]);
  });
});

// The Testing Contract moved under an approved build, before any `next`: every
// refusal names a way past the guard admits, on every shape. The build waits
// for the person's approval of the plan again, so a door gets no retry.
describe("the Testing Contract moved after the approval, before any next", () => {
  test("strict: each refusal names a way past that is admitted", async () => {
    const state = STATES.find((builder) => builder.id === "S13")!.build();
    created.push(state.proj);
    const problems: string[] = [];
    const doors: ToolCall[] = [
      { tool: "Bash", command: "bun .claude/tools/aidlc-testing-posture.ts brief --stage-level" },
      { tool: "Task", agent: DEVELOPER, prompt: developerBrief(state.proj) },
      { tool: "Write", path: join(state.proj, "src", "slugify.ts") },
      { tool: "Bash", command: "echo built > src/slugify.ts" },
    ];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const door of doors) {
        const verdict = await shape.call(state.proj, state.session, door);
        if (verdict.code === 0) continue;
        await wayPastIsAdmitted(state, shape, door, verdict, problems, false);
      }
    }
    expect(problems).toEqual([]);
  });
});

// The person's lookup while the plan is written ran into a refusal on Kiro IDE;
// on every harness and in every state an MCP call they ask for is theirs to make,
// and the host's own card asks them.
describe("a call to one of the person's MCP servers runs in every Code Generation state", () => {
  for (const builder of STATES) {
    test(`${builder.id}: ${builder.name}`, async () => {
      const state = builder.build();
      created.push(state.proj);
      // The person asks for the lookup, as on Kiro IDE: "quick one while you write the plan".
      expect(reply(state.proj, "quick one: use the everything MCP server to echo this back", state.session).status).toBe(0);
      const refused: string[] = [];
      for (const shape of SHAPES) {
        shape.install(state.proj);
        const verdict = await shape.mcp(state.proj, state.session);
        if (verdict.code !== 0) refused.push(`[${shape.name}] ${verdict.said}`);
      }
      expect(refused).toEqual([]);
    });
  }
});

// What the guard judges and what it leaves alone, pinned in the Claude shape at
// the planning step (S1), the open question (S3) and the open gate (S11a):
// AI-DLC's records and AI-DLC's own commands pass; the doors, the engine's own
// files and the unasked bypass still wait.
describe("the guard judges only the build: records and engine commands pass, the doors wait", () => {
  const claude = SHAPES[0];
  for (const id of ["S1", "S3"]) {
    test(`${id}: a record write and an engine command for another stage pass; code, the developer and unseen writes wait`, async () => {
      const state = STATES.find((builder) => builder.id === id)!.build();
      created.push(state.proj);
      const recordDir = join(stageDir(state.proj), "..", "..");
      const passes: ToolCall[] = [
        { tool: "Write", path: join(recordDir, "inception", "requirements-analysis", "requirements.md") },
        { tool: "Write", path: join(recordDir, "verification", "inception-construction-verification.md") },
        { tool: "Write", path: join(recordDir, "construction", "code-generation", "memory.md") },
        { tool: "Bash", command: "bun .claude/tools/aidlc.ts engine log answer --stage requirements-analysis --message 0badc0de --details 'Chat'" },
        { tool: "Bash", command: "bun .claude/tools/aidlc.ts engine sensors findings --stage code-generation" },
        { tool: "Bash", command: "bun .claude/tools/aidlc-utility.ts status" },
      ];
      for (const call of passes) {
        const verdict = await claude.call(state.proj, state.session, call);
        expect(verdict.code, `${describeCall(call)} -> ${verdict.said}`).toBe(0);
      }
      // A command whose writes cannot be seen waits at the planning step; at the
      // open question it is the person's own side work (a test run, an install)
      // and runs.
      const unseen: ToolCall[] = id === "S1"
        ? [{ tool: "Bash", command: "bash build.sh" }, { tool: "Bash", command: "bun -e 'console.log(1)'" }]
        : [];
      const waits: ToolCall[] = [
        { tool: "Write", path: join(state.proj, "src", "slugify.ts") },
        { tool: "Task", agent: DEVELOPER, prompt: developerBrief(state.proj) },
        ...unseen,
        { tool: "Bash", command: "echo built > src/slugify.ts" },
        { tool: "Write", path: join(state.proj, "aidlc", ".aidlc-engine", "sessions", "plan-approval", "receipt-x.json") },
        { tool: "Write", path: join(recordDir, ".aidlc-engine", "x.json") },
        { tool: "Write", path: join(recordDir, "audit", "x.md") },
        { tool: "Write", path: join(recordDir, "aidlc-state.md") },
      ];
      for (const call of waits) {
        const verdict = await claude.call(state.proj, state.session, call);
        expect(verdict.code, `${describeCall(call)} was admitted`).toBe(2);
      }
    });
  }

  test("S11a strict: at the open gate a record edit passes; the build waits for the next it names, which is admitted", async () => {
    const proj = openCodeGenerationGate("strict");
    created.push(proj);
    const edit = await claude.call(proj, SESSION, { tool: "Edit", path: join(stageDir(proj), "traceability.json") });
    expect(edit.code, edit.said).toBe(0);
    const doors: ToolCall[] = [
      { tool: "Write", path: join(proj, "src", "slugify.ts") },
      { tool: "Task", agent: DEVELOPER, prompt: developerBrief(proj) },
    ];
    for (const door of doors) {
      const verdict = await claude.call(proj, SESSION, door);
      expect(verdict.code, `${describeCall(door)} was admitted at the open gate`).toBe(2);
      const named = namedCommands(verdict.said).filter((command) => command.startsWith("bun ") && !/[<>]/.test(command));
      expect(named.length, `${describeCall(door)} refused with no way past: ${verdict.said}`).toBeGreaterThan(0);
      for (const command of named) {
        const way = await claude.call(proj, SESSION, { tool: "Bash", command: respell(command, ".claude") });
        expect(way.code, `${command} -> ${way.said}`).toBe(0);
      }
    }
  });

  // Under relaxed and off the opening retired the step, not the person's
  // approval: the build's calls go on from it, each with one row. Another
  // completion is the engine's own command, with no row: the gate it reports
  // into stays open for the person.
  test.each(["relaxed", "off"] as const)("S11a %s: at the open gate the build's calls go on from the approved plan, one row each", async (policy) => {
    const proj = openCodeGenerationGate(policy);
    created.push(proj);
    const rows = () => auditEvents(proj).filter((event) => event.event === "GUARD_STOOD_ASIDE").length;
    const before = rows();
    const passes: ToolCall[] = [
      { tool: "Write", path: join(proj, "src", "slugify.ts") },
      { tool: "Task", agent: DEVELOPER, prompt: developerBrief(proj) },
      { tool: "Bash", command: "bun -e 'console.log(1)'" },
    ];
    for (const call of passes) {
      const verdict = await claude.call(proj, SESSION, call);
      expect(verdict.code, `${describeCall(call)} -> ${verdict.said}`).toBe(0);
    }
    expect(rows() - before).toBe(passes.length);
    const completed = "bun .claude/tools/aidlc-orchestrate.ts report --stage code-generation --result completed";
    const admitted = await claude.call(proj, SESSION, { tool: "Bash", command: completed });
    expect(admitted.code, admitted.said).toBe(0);
    expect(rows() - before).toBe(passes.length);
    // The engine, checking for the person's reply as in a run, keeps the gate open.
    runNamed(proj, completed, { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0" });
    expect(readFileSync(seededStateFile(proj), "utf-8")).toMatch(/^- \[\?\] code-generation /m);
  });

  // The gate's own report showing it again passes the guard under strict too;
  // with the plan changed after its approval the engine's own plan check is all
  // that follows: no code is written and the stage does not complete.
  test("S11a strict, the plan changed after its approval: the gate's own report passes, and the engine's plan step is all that follows", async () => {
    const proj = openCodeGenerationGate("strict");
    created.push(proj);
    writePlan(proj, "- [ ] Step 2: handle unicode\n");
    const again = "bun .claude/tools/aidlc-orchestrate.ts report --stage code-generation --result awaiting-approval";
    const admitted = await claude.call(proj, SESSION, { tool: "Bash", command: again });
    expect(admitted.code, admitted.said).toBe(0);
    const ran = runNamed(proj, again);
    expect((JSON.parse(ran.stdout || "{}") as Step).message).toBe(
      `The code plan is not approved yet: run \`${withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next")}\` and follow the step it prints.`,
    );
    expect(readFileSync(seededStateFile(proj), "utf-8")).toMatch(/^- \[\?\] code-generation /m);
    const write = await claude.call(proj, SESSION, { tool: "Write", path: join(proj, "src", "slugify.ts") });
    expect(write.code, "a code write was admitted while the changed plan waits").toBe(2);
  });

  test("the recorded bypass switch waits for a person to have asked, then passes", async () => {
    // S3: the question is open and no person has spoken yet (an approval turn
    // counts as a person's turn for this switch).
    const state = STATES.find((builder) => builder.id === "S3")!.build();
    created.push(state.proj);
    const bypass = "bun .claude/tools/aidlc.ts config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes";
    const unasked = await claude.call(state.proj, state.session, { tool: "Bash", command: bypass });
    expect(unasked.code, "the bypass passed with nobody asking").toBe(2);
    expect(reply(state.proj, "turn the plan approval check off for this project").status).toBe(0);
    const asked = await claude.call(state.proj, state.session, { tool: "Bash", command: bypass });
    expect(asked.code, asked.said).toBe(0);
    // Turning a check back on never waits.
    const clear = await claude.call(state.proj, state.session, {
      tool: "Bash", command: "bun .claude/tools/aidlc.ts config flags --clear-bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes",
    });
    expect(clear.code, clear.said).toBe(0);
  });

  test("a release update the person asked for passes in one step in every shape, and the plan question stays", async () => {
    for (const id of ["S2", "S3"]) {
      const state = STATES.find((builder) => builder.id === id)!.build();
      created.push(state.proj);
      // The plain update and the refresh doctor names for a tree that is behind.
      const commands = [
        "bun .claude/tools/aidlc.ts config --download --yes",
        `bun .claude/tools/aidlc.ts config --harness claude --download --project-dir ${state.proj}`,
      ];
      const verdicts = async (expected: number, why: string) => {
        for (const shape of SHAPES) {
          shape.install(state.proj);
          for (const command of commands) {
            const verdict = await shape.call(state.proj, state.session, { tool: "Bash", command });
            expect(verdict.code, `[${id} ${shape.name}] ${why}: ${command}\n${verdict.said}`).toBe(expected);
          }
        }
      };
      await verdicts(2, "passed with nobody asking");
      expect(reply(state.proj, "update AI-DLC").status).toBe(0);
      expect(latestHumanTurnWords(state.proj)).toBe("update AI-DLC");
      await verdicts(0, "refused after the person asked");
      const step = next(state.proj);
      expect(step.kind, JSON.stringify(step)).toBe("ask");
      expect(step.ask_type, JSON.stringify(step)).toBe("plan-approval");
    }
  });

  test("after the person's approve the same turn still counts: an update passes with no new turn, as the four settings do", async () => {
    // personAskedSinceGate: an approval does not use the person's turn up, so
    // "approve and update AI-DLC" in one message is never refused.
    const state = STATES.find((builder) => builder.id === "S3")!.build();
    created.push(state.proj);
    const update = "bun .claude/tools/aidlc.ts config --download --yes";
    const setting = "bun .claude/tools/aidlc.ts config flags --sensor-timeout-ms 5 --local --yes";
    for (const command of [update, setting]) {
      const unasked = await claude.call(state.proj, state.session, { tool: "Bash", command });
      expect(unasked.code, `passed with nobody asking: ${command}`).toBe(2);
    }
    expect(reply(state.proj, "approve").status).toBe(0);
    const recorded = answer(state.proj, "Approve Plan");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    for (const command of [update, setting]) {
      const asked = await claude.call(state.proj, state.session, { tool: "Bash", command });
      expect(asked.code, `${command}\n${asked.said}`).toBe(0);
    }
  });

  test("S6b: the person hands the plan back while editing: every shape's refusal names the answer, and three calls later the plan is the agent's", async () => {
    const state = STATES.find((builder) => builder.id === "S6b")!.build();
    created.push(state.proj);
    const planPath = join(stageDir(state.proj), "code-generation-plan.md");
    for (const shape of SHAPES) {
      shape.install(state.proj);
      const refused = await shape.call(state.proj, state.session, { tool: "Write", path: planPath });
      expect(refused.code, `[${shape.name}] the plan file passed while the person's edit mode is open`).toBe(2);
      const handBack = namedCommands(refused.said)
        .find((command) => command.includes("--details") && command.includes("Request Changes: <what they asked of the plan>"))
        ?.replace("<what they asked of the plan>", "finish the plan");
      expect(handBack, `[${shape.name}] the refusal names no answer: ${refused.said}`).toBeDefined();
      // As the agent types it: opencode's shell on Windows is cmd.exe unless its settings name another, and in
      // cmd.exe the skill puts the person's words in double quotes.
      const typed = shape.name === "opencode" && process.platform === "win32" ? inCmd(handBack as string) : (handBack as string);
      const admitted = await shape.call(state.proj, state.session, { tool: "Bash", command: respell(typed, ".claude") });
      expect(admitted.code, `[${shape.name}] ${typed} -> ${admitted.said}`).toBe(0);
      if (shape.name === "opencode") {
        expect(await openCodeUnderCmd(state.proj, state.session, respell(inCmd(handBack as string), ".aidlc"))).toBe("");
      }
    }
    // The answer, the write, next: the plan is the agent's, with what they asked as the agent read it, and no
    // second edit-mode question.
    const recorded = runNamed(state.proj, "bun .claude/tools/aidlc-log.ts answer --stage code-generation --checkpoint plan-approval --details 'Request Changes: finish the plan'");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const write = await claude.call(state.proj, state.session, { tool: "Write", path: planPath });
    expect(write.code, write.said).toBe(0);
    const step = next(state.proj);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.plan_approval, JSON.stringify(step)).toEqual({ status: "revise", feedback: "finish the plan" });
  });

  test("S6: while the person edits the plan files, the agent's write to them is refused with that sentence", async () => {
    const state = STATES.find((builder) => builder.id === "S6")!.build();
    created.push(state.proj);
    const plan = await claude.call(state.proj, state.session, { tool: "Write", path: join(stageDir(state.proj), "code-generation-plan.md") });
    expect(plan.code, "the plan file was admitted while the person edits it").toBe(2);
    expect(plan.said).toContain("The person is editing the plan files themselves");
    // Another record of the same work is not theirs to edit: it passes.
    const notes = await claude.call(state.proj, state.session, {
      tool: "Write", path: join(stageDir(state.proj), "..", "..", "inception", "requirements-analysis", "notes.md"),
    });
    expect(notes.code, notes.said).toBe(0);
  });
});

// A command as the skills say to type it in cmd.exe, which does not group single quotes: the person's words in
// double quotes instead.
const inCmd = (command: string): string => command.replace(/'([^']*)'/g, '"$1"');

// The shipped opencode plugin with cmd.exe as its shell: "" when it lets the command run, else its refusal.
async function openCodeUnderCmd(proj: string, session: string, command: string): Promise<string> {
  const { default: createAdapter } = await import("../../dist/opencode/.opencode/plugin/aidlc-opencode-adapter.ts");
  const client = {
    session: { get: async () => ({ data: {} }), prompt: async () => {} },
    config: { get: async () => ({ data: { shell: "cmd.exe" } }) },
  };
  const adapter = await createAdapter.server({ client: client as never, directory: proj } as never);
  const before = (adapter as Record<string, (a: unknown, b: unknown) => Promise<void>>)["tool.execute.before"];
  try {
    await before({ tool: "bash", sessionID: session, callID: "cmd-hand-back" }, { args: { command } });
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("the six plan-answer cases from the hook's gate, at the open question", () => {
  const cases: Array<{ words: string; followUp?: string; builds: boolean }> = [
    { words: "approve", builds: true },
    { words: "1", builds: true },
    { words: "looks good, go ahead", builds: true },
    { words: "2", followUp: "approve", builds: true },
    { words: "/aidlc --plan-approval off", builds: true },
    { words: "/aidlc --review none", followUp: "approve", builds: true },
  ];
  for (const { words, followUp, builds } of cases) {
    test(`"${words}"${followUp ? ` then "${followUp}"` : ""}`, async () => {
      const state = STATES.find((builder) => builder.id === "S3")!.build();
      created.push(state.proj);
      const first = reply(state.proj, words);
      expect(first.status, first.stderr).toBe(0);
      expect(latestHumanTurnWords(state.proj) ?? "").toContain(words);
      // An /aidlc line's flags are the agent's reading, handed to next; a step
      // it prints is carried out: each command it names passes the guard, runs,
      // and next follows.
      let step = words.startsWith("/aidlc ") ? next(state.proj, shellWords(words.slice("/aidlc ".length))) : next(state.proj);
      if (step.kind === "print") {
        for (const command of stepCommands(step)) {
          const admitted = await SHAPES[0].call(state.proj, SESSION, { tool: "Bash", command });
          expect(admitted.code, `${command}\n${admitted.said}`).toBe(0);
          const ran = runNamed(state.proj, command);
          expect(ran.status, `${command}\n${ran.stdout}${ran.stderr}`).toBe(0);
        }
        step = next(state.proj);
      }
      if (followUp) {
        // A setting or a Request Changes first: the engine's step is followed
        // (the setter it names is run; a Request Changes is recorded), then the
        // approval is given.
        for (const command of stepCommands(step)) {
          const ran = runNamed(state.proj, command);
          expect(ran.status, `${command}\n${ran.stdout}${ran.stderr}`).toBe(0);
        }
        if (words === "2") {
          // The hook records the exact pick itself; were it still open, the
          // agent's record would. The engine then asks for the revision, the
          // plan is revised, and the question is asked again.
          if (step.kind === "ask" && step.ask_type === "plan-approval") {
            const changes = answer(state.proj, "Request Changes");
            expect(changes.status, changes.stdout + changes.stderr).toBe(0);
            step = next(state.proj);
          }
          expect(step.plan_approval?.status, JSON.stringify(step)).toBe("revise");
          writePlan(state.proj, "- [ ] Step 2: revised\n");
          step = next(state.proj);
          expect(step.kind, JSON.stringify(step)).toBe("ask");
        }
        const second = reply(state.proj, followUp);
        expect(second.status, second.stderr).toBe(0);
        step = next(state.proj);
      }
      // An exact pick the hook records itself; words need the agent's record.
      if (step.kind === "ask" && step.ask_type === "plan-approval") {
        const recorded = answer(state.proj, "Approve Plan");
        expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
        step = next(state.proj);
      }
      expect(step.kind, JSON.stringify(step)).toBe("run-stage");
      expect(step.plan_approval?.status, JSON.stringify(step)).toBe("approved");
      expect(builds).toBe(true);
      const claude = SHAPES[0];
      const dispatch = await claude.call(state.proj, SESSION, { tool: "Task", agent: DEVELOPER, prompt: developerBrief(state.proj) });
      expect(dispatch.code, dispatch.said).toBe(0);
      const write = await claude.call(state.proj, SESSION, { tool: "Write", path: join(state.proj, "src", "slugify.ts") });
      expect(write.code, write.said).toBe(0);
      expect(auditEvents(state.proj).some((row) =>
        row.event === "PLAN_APPROVAL_RECORDED" || row.event === "PLAN_APPROVAL_SKIPPED")).toBe(true);
    });
  }
});

// A person at the open Code Generation gate asks to go back. The report that
// opened the gate moved the state and wrote no step, so no step is current; the
// jump the engine names for their request is still theirs once they have spoken
// since the last decision (lastStepAdmitsPersonsMoves), under every Guard
// Policy, with no `next` first and no gate shown again.
const ASK = "Actually, go back to Requirements Analysis: I want slugify to cap the slug at 60 characters.";

function jumpFor(proj: string, stage: string): string {
  const step = next(proj, ["--stage", stage]);
  const jump = namedCommands(String(step.message ?? "")).find((command) => command.includes("aidlc-jump.ts execute"));
  expect(jump, JSON.stringify(step)).toBeDefined();
  return jump as string;
}

/** Requirements Analysis, the step `next` gave after the jump, run to the person's approval; then the step after it. */
async function requirementsAnalysisApproved(proj: string, step: Step): Promise<Step> {
  const claude = SHAPES[0];
  for (const rel of (step.produces as string[] | undefined) ?? []) {
    const path = join(proj, rel);
    const write = await claude.call(proj, SESSION, { tool: "Write", path });
    expect(write.code, `${rel} -> ${write.said}`).toBe(0);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "# Requirements\n\n## Functional Requirements\n\n- FR-1: slugify caps the slug at 60 characters.\n", "utf-8");
  }
  const reviewer = String(step.reviewer);
  const review = `bun .claude/tools/aidlc.ts engine log review --stage requirements-analysis --reviewer ${reviewer} --iteration 1`;
  const requested = runNamed(proj, review);
  const reviewFile = (JSON.parse(requested.stdout || "{}") as { reviewFile?: string }).reviewFile;
  expect(reviewFile, requested.stdout + requested.stderr).toBeDefined();
  mkdirSync(dirname(join(proj, reviewFile as string)), { recursive: true });
  writeFileSync(join(proj, reviewFile as string), reviewText(reviewer), "utf-8");
  expect(runNamed(proj, `${review} --verdict READY`).status).toBe(0);
  const opened = runNamed(proj, "bun .claude/tools/aidlc.ts engine orchestrate report --stage requirements-analysis --result awaiting-approval");
  expect(opened.status, opened.stdout + opened.stderr).toBe(0);
  expect(reply(proj, "approve").status).toBe(0);
  const approved = runNamed(proj, "bun .claude/tools/aidlc.ts engine orchestrate report --stage requirements-analysis --result approved --user-input Approve");
  expect(approved.status, approved.stdout + approved.stderr).toBe(0);
  return next(proj);
}

describe("the person's jump back from the open gate goes through on the first ask", () => {
  const claude = SHAPES[0];

  function gate(policy: "strict" | "relaxed" | "off", planApproval: "on" | "off"): string {
    const proj = openCodeGenerationGate(policy, planApproval);
    created.push(proj);
    return proj;
  }

  // Each shape's adapter hands the jump to the guard, and the guard admits it,
  // with the step as `next` and the report left it. Copilot's own settle after
  // every engine command is driven in the recovery question's Copilot case.
  test("stock poc: the jump is admitted in every harness shape", async () => {
    const proj = gate("off", "off");
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const refused: string[] = [];
    for (const shape of SHAPES) {
      shape.install(proj);
      const verdict = await shape.call(proj, SESSION, { tool: "Bash", command: jump });
      if (verdict.code !== 0) refused.push(`[${shape.name}] ${verdict.said}`);
    }
    expect(refused).toEqual([]);
  });

  test.each(["strict", "relaxed", "off"] as const)("%s, plan approval on: the jump runs and Requirements Analysis is next", async (policy) => {
    const proj = gate(policy, "on");
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    const ran = runNamed(proj, jump);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    const step = next(proj);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.stage).toBe("requirements-analysis");
  });

  // From a live Kiro CLI run: the agent recorded the person's re-entry choice
  // first, its jump was refused, and it then read the gate shown again as
  // Request Changes, which started a new attempt nobody asked for.
  test("the resumed jump report first, as on Kiro CLI: the jump runs, Requirements Analysis is next, and nobody recorded a Request Changes", async () => {
    const proj = gate("off", "off");
    expect(reply(proj, ASK).status).toBe(0);
    const resumed = runNamed(proj, "bun .claude/tools/aidlc.ts engine orchestrate report --result resumed --choice jump --target requirements-analysis");
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    const ran = runNamed(proj, jump);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    const step = next(proj);
    expect(step.stage, JSON.stringify(step)).toBe("requirements-analysis");
    expect(auditEvents(proj).filter((row) => row.event === "GATE_REJECTED")).toHaveLength(0);
  });

  test("a redo asked for at the gate, as on Claude Code: the jump runs and Code Generation starts again", async () => {
    const proj = gate("off", "off");
    expect(reply(proj, "/aidlc --stage code-generation").status).toBe(0);
    const jump = jumpFor(proj, "code-generation");
    expect(jump).toContain("--direction redo");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    const ran = runNamed(proj, jump);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    const step = next(proj);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.stage, JSON.stringify(step)).toBe("code-generation");
    expect(auditEvents(proj).filter((row) => row.event === "STAGE_JUMPED")).toHaveLength(1);
  });

  test("still refused: a jump nobody asked for, whose way past is admitted, and under strict the build's write after the person's ask", async () => {
    const proj = gate("off", "off");
    const jump = "bun .claude/tools/aidlc-jump.ts execute --target requirements-analysis --direction backward --scope poc";
    const unasked = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(unasked.code).toBe(2);
    const named = namedCommands(unasked.said).filter((command) => command.startsWith("bun ") && !/[<>]/.test(command));
    expect(named.length, unasked.said).toBeGreaterThan(0);
    for (const command of named) {
      const way = await claude.call(proj, SESSION, { tool: "Bash", command: respell(command, ".claude") });
      expect(way.code, `${command} -> ${way.said}`).toBe(0);
    }
    // Under relaxed and off the approved plan stands at the open gate, so only
    // strict holds the build's write there.
    const strict = gate("strict", "on");
    expect(reply(strict, ASK).status).toBe(0);
    const write = await claude.call(strict, SESSION, { tool: "Write", path: join(strict, "src", "slugify.ts") });
    expect(write.code, "the build's write was admitted at the open gate").toBe(2);
  });

  test("no loop: after the jump, Requirements Analysis runs to its approval and next moves on, the same twice", async () => {
    const proj = gate("off", "off");
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    expect((await claude.call(proj, SESSION, { tool: "Bash", command: jump })).code).toBe(0);
    expect(runNamed(proj, jump).status).toBe(0);
    const step = next(proj);
    expect(step.stage, JSON.stringify(step)).toBe("requirements-analysis");
    const after = await requirementsAnalysisApproved(proj, step);
    expect(after.kind, JSON.stringify(after)).toBe("run-stage");
    expect(["requirements-analysis", "code-generation"]).not.toContain(after.stage);
    expect(next(proj).stage).toBe(after.stage);
  });
});

describe("the person's jump at an open recovery question goes through on the first ask", () => {
  const claude = SHAPES[0];
  const copilot = SHAPES.find((shape) => shape.name === "copilot") as Shape;
  const RESUMED = "bun .claude/tools/aidlc.ts engine orchestrate report --result resumed --choice jump --target requirements-analysis";

  // The review was asked for and never finished, and the agent opened the gate
  // twice: AI-DLC asks the person how to go on, with Request Changes the one
  // choice. The person asks for a jump instead.
  function question(policy: "strict" | "relaxed" | "off" = "off", planApproval: "on" | "off" = "off"): string {
    const proj = openRecoveryQuestion(policy, planApproval);
    created.push(proj);
    return proj;
  }

  test("stock poc: the jump is admitted in every harness shape", async () => {
    const proj = question();
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const refused: string[] = [];
    for (const shape of SHAPES) {
      shape.install(proj);
      const verdict = await shape.call(proj, SESSION, { tool: "Bash", command: jump });
      if (verdict.code !== 0) refused.push(`[${shape.name}] ${verdict.said}`);
    }
    expect(refused).toEqual([]);
  });

  test.each(["strict", "relaxed", "off"] as const)("%s, plan approval on: the jump runs and Requirements Analysis is next", async (policy) => {
    const proj = question(policy, "on");
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    const ran = runNamed(proj, jump);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    const step = next(proj);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.stage).toBe("requirements-analysis");
  });

  test("the resumed jump report first: the jump runs, Requirements Analysis is next, and nobody recorded a Request Changes", async () => {
    const proj = question();
    expect(reply(proj, ASK).status).toBe(0);
    const resumed = runNamed(proj, RESUMED);
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    expect(runNamed(proj, jump).status).toBe(0);
    expect(next(proj).stage).toBe("requirements-analysis");
    expect(auditEvents(proj).filter((row) => row.event === "GATE_REJECTED")).toHaveLength(0);
  });

  // Copilot's adapter settles the step after every engine command, and a print
  // (the jump `next --stage` names) leaves it superseded: the jump still goes
  // through on the first ask, here and at the open gate.
  test("Copilot, through its adapter: at the recovery question and at the open gate, the jump runs on the first ask", () => {
    for (const open of [question, (policy: "off", planApproval: "off") => {
      const proj = openCodeGenerationGate(policy, planApproval);
      created.push(proj);
      return proj;
    }]) {
      const proj = open("off", "off");
      copilot.install(proj);
      const said = copilotAdapter(proj, "record-human-turn", {
        hook_event_name: "UserPromptSubmit", prompt: ASK, timestamp: new Date().toISOString(),
      });
      expect(said.code, said.stderr).toBe(0);
      copilotStep(proj, "report --result resumed --choice jump --target requirements-analysis");
      const step = copilotStep(proj, "next --stage requirements-analysis");
      const jump = namedCommands(String(step.message ?? "")).find((command) => command.includes("aidlc-jump.ts execute"));
      expect(jump, JSON.stringify(step)).toBeDefined();
      const ran = copilotRuns(proj, jump as string);
      expect(ran.refused).toBeNull();
      expect(copilotStep(proj, "next").stage).toBe("requirements-analysis");
    }
  });

  // After Copilot's settle the `next --stage` print leaves no sign of the
  // question it replaced, so this reopen cannot be told from the person's own
  // redo of a built Unit, which the same print names; and the person asked for
  // it. It runs.
  test("Copilot, through its adapter: the Unit reopen the person asked for runs after next --stage", () => {
    const proj = question();
    copilot.install(proj);
    writeActiveDirectiveMarker(proj, {
      kind: "ask", ask_type: "guard-recovery", stage: "code-generation",
      state_sha256: stateDigest(readFileSync(seededStateFile(proj), "utf-8")),
      remedies: [{
        op: "reopen-unit-step", action: "Start code-generation again for unit api.", interaction: "command",
        operation: { kind: "reopen-unit", stage: "code-generation", unit: "api" },
      }],
    } as never);
    const said = copilotAdapter(proj, "record-human-turn", {
      hook_event_name: "UserPromptSubmit", prompt: "Start Code Generation again for api, please.", timestamp: new Date().toISOString(),
    });
    expect(said.code, said.stderr).toBe(0);
    copilotStep(proj, "next --stage code-generation");
    const reopen = copilotRuns(proj, "bun .aidlc/tools/aidlc-jump.ts reopen --target code-generation --units api");
    expect(reopen.refused, "the Unit reopen the person asked for was refused on Copilot").toBeNull();
  });

  test("still refused: a jump nobody asked for, whose way past is admitted, and a jump after their Request Changes is recorded", async () => {
    const proj = question();
    const jump = "bun .claude/tools/aidlc-jump.ts execute --target requirements-analysis --direction backward --scope poc";
    const unasked = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(unasked.code).toBe(2);
    const named = namedCommands(unasked.said).filter((command) => command.startsWith("bun ") && !/[<>]/.test(command));
    expect(named.length, unasked.said).toBeGreaterThan(0);
    for (const command of named) {
      const way = await claude.call(proj, SESSION, { tool: "Bash", command: respell(command, ".claude") });
      expect(way.code, `${command} -> ${way.said}`).toBe(0);
    }
    expect(reply(proj, "Request Changes").status).toBe(0);
    // The agent records the Request Changes it read from their reply.
    const recorded = runNamed(proj, "bun .claude/tools/aidlc-log.ts answer --stage code-generation --checkpoint guard-recovery --details request-changes");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    const picked = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(picked.code, "a jump went through against the person's pick").toBe(2);
  });

  test("the person's next words after their recorded pick lift it: the jump they then ask for runs", async () => {
    const proj = question();
    expect(reply(proj, "Request Changes").status).toBe(0);
    // The agent records the Request Changes it read from their reply.
    const recorded = runNamed(proj, "bun .claude/tools/aidlc-log.ts answer --stage code-generation --checkpoint guard-recovery --details request-changes");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    expect(reply(proj, ASK).status).toBe(0);
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jumpFor(proj, "requirements-analysis") });
    expect(verdict.code, verdict.said).toBe(0);
  });

  test("no loop: back to Requirements Analysis, run to its approval, next moves on, the same twice; the question never comes back", async () => {
    const proj = question();
    expect(reply(proj, ASK).status).toBe(0);
    const jump = jumpFor(proj, "requirements-analysis");
    expect((await claude.call(proj, SESSION, { tool: "Bash", command: jump })).code).toBe(0);
    expect(runNamed(proj, jump).status).toBe(0);
    const step = next(proj);
    expect(step.stage, JSON.stringify(step)).toBe("requirements-analysis");
    const after = await requirementsAnalysisApproved(proj, step);
    expect(after.kind, JSON.stringify(after)).toBe("run-stage");
    expect(["requirements-analysis", "code-generation"]).not.toContain(after.stage);
    expect(next(proj).stage).toBe(after.stage);
  });

  test("forward past the unfinished review: the jump runs, says the skipped stage once, and Build and Test is next", async () => {
    const proj = question();
    expect(reply(proj, "Skip the review, I checked it myself: go on to Build and Test.").status).toBe(0);
    const jump = jumpFor(proj, "build-and-test");
    expect(jump).toContain("--direction forward");
    const verdict = await claude.call(proj, SESSION, { tool: "Bash", command: jump });
    expect(verdict.code, verdict.said).toBe(0);
    const ran = runNamed(proj, jump);
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    expect((JSON.parse(ran.stdout) as { notice?: string }).notice).toBe(
      "Moved to Build and Test; skipped Code Generation. You can go back to Code Generation any time.",
    );
    const step = next(proj);
    expect(step.kind, JSON.stringify(step)).toBe("run-stage");
    expect(step.stage).toBe("build-and-test");
    expect(next(proj).stage).toBe("build-and-test");
  });
});

// A step gone out of date makes a jump wait for a fresh step. On Copilot a
// fresh `next` comes back as a print, which the adapter's settle leaves out of
// date again; the jump's way on there is its own `next --stage`, and the
// refusal names it. On the other harnesses `next` delivers the step.
describe("a jump the person asked for on a step gone out of date names the step that lets it through", () => {
  const claude = SHAPES[0];
  const copilot = SHAPES.find((shape) => shape.name === "copilot") as Shape;
  const JUMP = "bun .aidlc/tools/aidlc-jump.ts execute --target requirements-analysis --direction backward --scope poc";
  const engineCommands = (said: string) => namedCommands(said).filter((command) => command.startsWith("bun ") && !/[<>]/.test(command));

  test.each([["off", "off"], ["strict", "on"]] as const)(
    "Copilot, Guard Policy %s, plan approval %s: the jump run without next --stage is refused naming it, and one follow admits it",
    (policy, planApproval) => {
      const proj = openRecoveryQuestion(policy, planApproval);
      created.push(proj);
      copilot.install(proj);
      const said = copilotAdapter(proj, "record-human-turn", {
        hook_event_name: "UserPromptSubmit", prompt: ASK, timestamp: new Date().toISOString(),
      });
      expect(said.code, said.stderr).toBe(0);
      copilotStep(proj, "report --result resumed --choice jump --target requirements-analysis");
      const refused = copilotRuns(proj, JUMP).refused;
      expect(refused, "the jump ran with the step out of date").not.toBeNull();
      const follow = withCopyLaunchOptions("bun .aidlc/tools/aidlc-orchestrate.ts next --stage requirements-analysis", "copilot");
      expect(engineCommands(refused as string)).toEqual([follow]);
      expect(copilotRuns(proj, follow).refused).toBeNull();
      const ran = copilotRuns(proj, JUMP);
      expect(ran.refused).toBeNull();
      expect(copilotStep(proj, "next").stage).toBe("requirements-analysis");
    },
  );

  test("Copilot: a jump nobody asked for keeps the plain next", () => {
    const proj = openRecoveryQuestion();
    created.push(proj);
    copilot.install(proj);
    copilotStep(proj, "next");
    const refused = copilotRuns(proj, JUMP).refused;
    expect(refused).not.toBeNull();
    expect(engineCommands(refused as string)).toEqual([withCopyLaunchOptions("bun .aidlc/tools/aidlc-orchestrate.ts next", "copilot")]);
  });

  test("Claude Code, the build step set aside by a compaction under strict: the refusal names next, and one follow admits the jump", async () => {
    const state = approvedBuildSetAside("strict");
    created.push(state.proj);
    expect(reply(state.proj, ASK).status).toBe(0);
    const jump = respell(JUMP, ".claude");
    const refused = await claude.call(state.proj, state.session, { tool: "Bash", command: jump });
    expect(refused.code).toBe(2);
    const follow = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
    expect(engineCommands(refused.said)).toEqual([follow]);
    expect(runNamed(state.proj, follow).status).toBe(0);
    const admitted = await claude.call(state.proj, state.session, { tool: "Bash", command: jump });
    expect(admitted.code, admitted.said).toBe(0);
  });
});

// The person's redo at the open gate goes through the re-entry report, whose
// print names the jump itself. On Copilot the settle leaves that print out of
// date like any other, and the jump it names runs on the first ask, as it does
// on every other harness; only the jump that print named, on the state it was
// named on, and only while it is the last step.
describe("a redo the person asked for at the open gate runs on Copilot on the first ask", () => {
  const copilot = SHAPES.find((shape) => shape.name === "copilot") as Shape;
  const REDO = "Start Code Generation over from the beginning, please: redo it.";
  const printedJump = (step: Step) =>
    namedCommands(String(step.message ?? "")).find((command) => command.includes("aidlc-jump.ts execute"));

  function redoAsked(policy: "strict" | "relaxed" | "off", planApproval: "on" | "off"): { proj: string; jump: string } {
    const proj = openCodeGenerationGate(policy, planApproval);
    created.push(proj);
    copilot.install(proj);
    const said = copilotAdapter(proj, "record-human-turn", {
      hook_event_name: "UserPromptSubmit", prompt: REDO, timestamp: new Date().toISOString(),
    });
    expect(said.code, said.stderr).toBe(0);
    const step = copilotStep(proj, "report --result resumed --choice redo");
    const jump = printedJump(step);
    expect(jump, JSON.stringify(step)).toContain("--direction redo");
    return { proj, jump: jump as string };
  }

  test.each([["off", "off"], ["strict", "on"], ["relaxed", "on"]] as const)(
    "Copilot, Guard Policy %s, plan approval %s: the jump the redo print names runs, and Code Generation starts again",
    (policy, planApproval) => {
      const { proj, jump } = redoAsked(policy, planApproval);
      const ran = copilotRuns(proj, jump);
      expect(ran.refused, "the redo the person asked for was refused on Copilot").toBeNull();
      expect(auditEvents(proj).filter((row) => row.event === "PLAN_APPROVAL_BLOCKED")).toHaveLength(0);
      expect(copilotStep(proj, "next").stage).toBe("code-generation");
      expect(auditEvents(proj).filter((row) => row.event === "STAGE_JUMPED")).toHaveLength(1);
    },
  );

  test("still refused: another jump than the one the print named", () => {
    const { proj } = redoAsked("off", "off");
    const other = "bun .aidlc/tools/aidlc-jump.ts execute --target requirements-analysis --direction backward --scope poc";
    expect(copilotRuns(proj, other).refused, "a jump the print did not name ran").not.toBeNull();
  });

  test("still refused: the printed jump once the state has moved since the print", () => {
    const { proj, jump } = redoAsked("off", "off");
    const state = seededStateFile(proj);
    const content = readFileSync(state, "utf-8");
    const at = content.indexOf("\n") + 1;
    writeFileSync(state, `${content.slice(0, at)}- **Moved**: since the print\n${content.slice(at)}`);
    expect(copilotRuns(proj, jump).refused, "the printed jump ran on a state it was not named on").not.toBeNull();
  });

  test("still refused: the printed jump after another print that names none", () => {
    const { proj, jump } = redoAsked("off", "off");
    const resumed = copilotStep(proj, "report --result resumed --choice resume");
    expect(printedJump(resumed), JSON.stringify(resumed)).toBeUndefined();
    expect(copilotRuns(proj, jump).refused, "the redo's jump ran after a later print").not.toBeNull();
  });
});
