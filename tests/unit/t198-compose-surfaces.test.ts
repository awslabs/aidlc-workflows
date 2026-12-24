// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-utility:detect
// covers: function:classifyTerminalCommand, function:composerProposalPath, subcommand:aidlc-graph:validate-grid
// covers: function:composedPlanBoxAsked, function:composedPlanBoxInput
//
// t198 - the compose surfaces (adaptive workflows):
//   - `compose` as a LEADING verb reaches the composer-dispatch branch (Branch
//     4c) in BOTH worlds: cold start (front) and with-state (in-flight). A
//     mid-flow bare `compose` must NOT fall through to Branch 10 and advance
//     the current stage.
//   - `--new-scope` and `--report <path>` are parsed flags: --report CONSUMES
//     its value (an unrecognized valued flag would leak the path into
//     flags.intent), and both force the composer dispatch.
//   - compose is NOT in WORKSPACE_VERBS / classifyTerminalCommand: on Kiro the
//     verb-intercept hook classifies every leading terminal verb and runs it
//     off-band as an aidlc-utility subcommand + arms the roll-forward latch. A
//     compose entry there would spawn a nonexistent subcommand and neuter the
//     same-turn creation `next` - so classifyTerminalCommand(["compose", ...])
//     must stay null (the Kiro-adapter regression pin).
//   - `detect --json` is a pure read: prints the workspace scan + the resolved
//     scopesDir/scopeGridPath (so the composer is TOLD where to write) and
//     leaves the project dir untouched.
//   - the composer's grid proposal file is `proposalPath` from detect: inside
//     the project and ignored by every shipped gitignore (Kiro IDE on Windows
//     could not write the OS temp dir the composer used), and `validate-grid`
//     with no --proposal reads it.
//   - on Claude Code the plan question's box names the stages a custom plan
//     skips, from the plan the composer record keeps, for the chat that asked
//     for the plan until it answers (the shipped guard-tool-call row before the
//     box, the human-turn hook after it).
//
// Mechanism: CLI spawn of the shipped dist engine (same convention as t114/
// t179); no LLM, no network - unit tier.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  followProposal,
  intentsDirOf,
  proposalFollowUp,
  removeWorkspaceRecord,
  REPO_ROOT,
  resetAidlcEnv,
  runOrchestrateNext,
  seedAidlcMemory,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";
import { classifyTerminalCommand, composerProposalPath, MESSAGE_FILL, MESSAGE_SLOT, personsWordsText } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { openPlanQuestion } from "../../dist/claude/.claude/tools/aidlc-question-store.ts";
import { DISPATCHER, env, exec, next, say, SECOND_SESSION, SESSION } from "../harness/aidlc-input-corpus.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");

const MID_IDEATION = join(FIXTURES_DIR, "state-mid-ideation.md");

interface RunResult {
  rc: number;
  out: string;
}

function runNext(proj: string, args: string[]): RunResult {
  // The agent's proposal step follows the plan proposal print, as it does live.
  const options = { cwd: proj, env: process.env };
  const res = followProposal(runOrchestrateNext(ORCH, proj, args, options), ORCH, proj, options);
  return { rc: res.status, out: res.out };
}

function runUtility(proj: string, args: string[]): RunResult {
  const res = spawnSync(BUN, [UTIL, ...args, "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
  });
  return { rc: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

// The review level a creation step's own command gives the work: its printed
// `intent create`, run with only the label filled in.
function reviewCreatedBy(proj: string, step: Record<string, unknown>): string {
  const create = /`[^`]*? engine intent create ([^`]+)`/.exec(String(step.message))?.[1];
  expect(create, String(step.message)).toBeDefined();
  expect(create).toContain("--review none");
  const args = (create as string).replace("'<2-3 word kebab essence>'", "login-crash").split(" ");
  const made = runUtility(proj, ["intent-create", ...args]);
  expect(made.rc, made.out).toBe(0);
  const intents = intentsDirOf(proj);
  const record = readFileSync(join(intents, "active-intent"), "utf-8").trim();
  return /- \*\*Review Override\*\*: ?(.*)/.exec(readFileSync(join(intents, record, "aidlc-state.md"), "utf-8"))?.[1] ?? "";
}

function directiveOf(out: string): Record<string, unknown> {
  const line = out.split("\n").find((l) => l.trim().startsWith("{"));
  expect(line).toBeDefined();
  return JSON.parse(line as string) as Record<string, unknown>;
}

let proj = "";
beforeAll(() => {
  resetAidlcEnv();
});
afterEach(() => {
  resetAidlcEnv();
  cleanupTestProject(proj);
  proj = "";
});

// ===========================================================================
// The Kiro verb-intercept regression pin. compose must never
// classify as a terminal command - a WORKSPACE_VERBS entry would make the Kiro
// hook run `aidlc-utility.ts compose` off-band and arm the roll-forward latch.
// ===========================================================================
describe("t198 compose is NOT a terminal command (Kiro seam regression)", () => {
  test("classifyTerminalCommand null for compose in every arg shape", () => {
    expect(classifyTerminalCommand(["compose"])).toBeNull();
    expect(classifyTerminalCommand(["compose", "fix", "the", "bug"])).toBeNull();
    expect(classifyTerminalCommand(["compose", "--report", "sonar.json"])).toBeNull();
    expect(classifyTerminalCommand(["--new-scope"])).toBeNull();
    expect(classifyTerminalCommand(["--report", "sonar.json"])).toBeNull();
  });

  test("workspace verbs still classify (the set itself is untouched)", () => {
    expect(classifyTerminalCommand(["space", "teamB"])).toEqual({
      subcommand: "space",
      arg: "teamB",
      source: "workspace-verb",
    });
  });
});

// ===========================================================================
// Cold start (front): compose / --new-scope / --report each reach the
// composer-dispatch print - never the freeform confirm, never a creation.
// ===========================================================================
describe("t198 cold-start compose surfaces -> composer dispatch", () => {
  test("leading compose verb + freeform text -> print naming the composer agent", () => {
    proj = createTestProject();
    const task = "fix the token bug";
    const d = directiveOf(runNext(proj, ["compose", task]).out);
    expect(d.kind).toBe("print");
    expect(String(d.message)).toContain("aidlc-composer-agent");
    // Front mode, not in-flight: no state file exists.
    expect(String(d.message)).not.toContain("RUNNING workflow");
    // Creation carries an approved relaxed plan on an off base; only a lowering reroutes a matched plan.
    expect(String(d.message)).toContain("pass `--guard-policy <value>` for `strict` or `relaxed`, never for `off`");
    expect(String(d.message)).toContain("flips a matched plan's value below its stock default");
    expect(String(d.message)).toContain("a flip above the default keeps the plan matched");
    // Every stage a custom plan skips reaches the offer in the plan check's own
    // line, once; the tables stay on request. The print hands that line on and
    // does not say what the list holds, so an agent is given no recipe to write
    // one for a plan the check gave none.
    const message = String(d.message);
    expect([
      ...(message.split("when the summary carries skipped_note, that line, once").length === 2 ? [] : ["the plan check's skip line, once"]),
      ...(message.includes("Apart from the skipped_note line, keep the composer's stage-decision table")
        ? [] : ["the tables stay on request apart from that line"]),
      ...(message.includes("skipped_inputs") ? ["no recipe for the skip line: the list"] : []),
      ...(message.includes("each a stage this plan skips") ? ["no recipe for the skip line: what it holds"] : []),
    ]).toEqual([]);
  });

  test("--report <path> consumes its value (no leak into the intent text)", () => {
    proj = createTestProject();
    const d = directiveOf(runNext(proj, ["compose", "--report", "sonar.json"]).out);
    expect(d.kind).toBe("print");
    expect(String(d.message)).toContain('scan report at "sonar.json"');
    // The leak shape was intent text "compose sonar.json" - the path
    // must ride the report slot, not the task-text slot.
    expect(String(d.message)).not.toContain('for: "sonar.json"');
    expect(String(d.message)).toContain("nonblank `creationDescription`");
    expect(String(d.message)).toContain("derive it from the report's actual findings");
    expect(String(d.message)).toContain("Never approve a proposal that would continue into a scope-only creation");
  });



  test("flag-like compose task survives approval and creation via its question id", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const task = "--enable SSO for admins";
    const compose = directiveOf(runNext(proj, ["compose", task]).out);
    const id = String(compose.message).match(/--request ([0-9a-f]{8})/)?.[1];
    expect(id).toBeDefined();
    const creation = directiveOf(runNext(proj, ["--scope", "feature", "--request", id!]).out);
    expect(creation.kind).toBe("print");
    const created = runUtility(proj, [
      "intent-create", "--scope", "feature", "--request", id!, "--label", "enable-sso",
    ]);
    expect(created.rc, created.out).toBe(0);
    const intentsDir = join(proj, "aidlc", "spaces", "default", "intents");
    const record = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
    const state = readFileSync(join(intentsDir, record, "aidlc-state.md"), "utf-8");
    expect(state).toContain(`- **Project**: ${task}`);
  });

  test("literal delimiter, --new-scope, and positional-scope tasks preserve flag tokens at creation", () => {
    for (const [args, description] of [
      [["compose", "--", "--scope", "migration"], "--scope migration"],
      [["compose", "--", "--project-dir", "/tmp/not-a-project"], "--project-dir /tmp/not-a-project"],
      // The engine takes no `--enable`, and what the person meant by it is the
      // agent's to read, so the delimiter is what keeps it theirs at creation.
      [["--new-scope", "--", "--enable SSO"], "--enable SSO"],
      [["bugfix", "--", "--enable"], "--enable"],
      // A plan named with the colon mark keeps their words whole; the same words
      // after a bare plan word are ambiguous with their own first word, and go
      // to the agent as a reading step (t-three-ways-to-read-a-line).
      [["bugfix:", "Fix duplicate todo persistence"], "Fix duplicate todo persistence"],
      [["--scope", "feature", "feature", "flags", "for", "billing"], "feature flags for billing"],
      [["bugfix", "Fix", "duplicate", "todo", "--scope", "mvp"], "bugfix Fix duplicate todo"],
    ] as const) {
      proj = createTestProject();
      removeWorkspaceRecord(proj);
      const dispatch = directiveOf(runNext(proj, [...args]).out);
      const id = String(dispatch.message).match(/--request ([0-9a-f]{8})/)?.[1];
      expect(id).toBeDefined();
      const created = runUtility(proj, ["intent-create", "--scope", "bugfix", "--request", id!]);
      expect(created.rc, created.out).toBe(0);
      const intentsDir = join(proj, "aidlc", "spaces", "default", "intents");
      const record = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
      expect(readFileSync(join(intentsDir, record, "aidlc-state.md"), "utf-8")).toContain(`- **Project**: ${description}`);
      cleanupTestProject(proj);
      proj = "";
    }
  });

  test("composer schema requires creationDescription for front/report proposals", () => {
    const composer = readFileSync(
      join(REPO_ROOT, "core", "agents", "aidlc-composer-agent.md"),
      "utf-8",
    );
    expect(composer).toContain('"creationDescription":');
    expect(composer).toContain("creationDescription` is REQUIRED and nonblank");
    expect(composer).toContain("derive a concise description from the report's actual findings");
  });

  test("--new-scope forces synthesis wording and dispatches without the verb", () => {
    proj = createTestProject();
    const d = directiveOf(
      runNext(proj, ["--new-scope", "build a payment reconciliation service"]).out,
    );
    expect(d.kind).toBe("print");
    expect(String(d.message)).toContain("aidlc-composer-agent");
    expect(String(d.message)).toContain("--new-scope");
    expect(String(d.message)).toContain("SYNTHESIZE");
  });

  test("compose + --stage is rejected (plan-shape vs cursor-move confusion)", () => {
    proj = createTestProject();
    const d = directiveOf(runNext(proj, ["compose", "--stage", "feasibility"]).out);
    expect(d.kind).toBe("error");
  });
});

// ===========================================================================
// With-state (in-flight): a bare mid-flow compose reaches the IN-FLIGHT
// composer dispatch - NOT Branch 10 (which would silently advance the current
// stage).
// ===========================================================================
describe("t198 mid-flow compose -> in-flight dispatch, not an advance", () => {
  test.each(["dist", "dist-release"])(
    "%s: the emitted approval command applies the approved stage change",
    (channel) => {
      proj = createTestProject();
      const harnessRoot = join(REPO_ROOT, channel, "claude", ".claude");
      cpSync(harnessRoot, join(proj, ".claude"), { recursive: true });
      seedAidlcMemory(proj);
      seedStateFile(proj, MID_IDEATION);
      const native = channel === "dist-release";
      const binDir = join(proj, "bin");
      const executable = native
        ? join(binDir, process.platform === "win32" ? "aidlc.exe" : "aidlc")
        : BUN;
      if (native) {
        mkdirSync(binDir);
        const built = spawnSync(BUN, [
          "build", "--compile", join(harnessRoot, "tools", "aidlc.ts"),
          "--outfile", executable,
        ], { encoding: "utf-8", timeout: 60_000 });
        expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);
      }
      // The native command and its children must work with no Bun on PATH.
      const env = {
        ...process.env,
        AIDLC_HARNESS_DIR: ".claude",
        ...(native ? { PATH: binDir } : {}),
      };
      const next = spawnSync(executable, [
        ...(native ? [] : [join(proj, ".claude", "tools", "aidlc.ts")]),
        "engine", "orchestrate", "next", "compose", "drop team-formation",
      ], { cwd: proj, env, encoding: "utf-8", timeout: 20_000 });
      expect(next.status, `${next.stdout}\n${next.stderr}`).toBe(0);
      const directive = directiveOf(next.stdout);
      expect(directive.kind).toBe("print");
      const command = /on approve run `([^`]+)`/i.exec(String(directive.message))?.[1];
      expect(command).toBeDefined();
      // Fill only the approved proposal placeholders; execute the launcher
      // and route supplied to the conductor, so an invalid route cannot pass.
      const argv = command!
        .replace(" [--skip <changes.skip>]", " --skip team-formation")
        .replace(" [--add <changes.add>]", "")
        // No settings were approved with this stage change.
        .replace(` [approved setting flags --message '${MESSAGE_SLOT}']`, "")
        .split(/\s+/);
      expect(argv.shift()).toBe(native ? "aidlc" : "bun");
      const before = readFileSync(seededStateFile(proj), "utf-8");
      expect(before).toContain("- [ ] team-formation — EXECUTE");
      const applied = spawnSync(executable, argv, {
        cwd: proj, env, encoding: "utf-8", timeout: 20_000,
      });
      expect(applied.status, `${applied.stdout}\n${applied.stderr}`).toBe(0);
      const after = readFileSync(seededStateFile(proj), "utf-8");
      expect(after).toContain("- [ ] team-formation — SKIP");
      expect(after).toContain("- **Current Stage**: feasibility");
    },
    90_000,
  );

  test.each(["", "drop market-research and team-formation"])(
    "compose over an active workflow commits to the in-flight composer: %s",
    (task) => {
      proj = createTestProject();
      seedAidlcMemory(proj);
      seedStateFile(proj, MID_IDEATION);
      const d = directiveOf(runNext(proj, ["compose", ...(task ? [task] : [])]).out);
      expect(d.kind).toBe("print");
      expect(String(d.message)).toContain("aidlc-composer-agent");
      expect(String(d.message)).toContain("RUNNING workflow");
      expect(String(d.message)).toContain("mode in-flight");
      expect(String(d.message)).toContain("stock-distance rankings are advisory only");
      expect(String(d.message)).toContain("changes.skip and changes.add");
      expect(String(d.message)).toContain("Never write scope registry files");
      expect(String(d.message)).toContain("go through next --skip or --add only BEFORE calling next compose");
      expect(String(d.message)).toContain("Dispatch the composer subagent with this message as its task");
      expect(String(d.message)).toContain("use its validated proposal at the approval gate");
      // A recompose validates strictly, so an unmade input is refused, never a line on the offer.
      expect(String(d.message)).not.toContain("skipped_note");
      expect(String(d.message)).toContain("Keep the composer's stage-decision table");
      // The counterfactual: a guard-less engine routes this to the current
      // run-stage. Pin the absence.
      expect(d.kind).not.toBe("run-stage");
    },
  );

  test("bare next (no compose) still advances - the dispatch branch is inert when unused", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const d = directiveOf(runNext(proj, []).out);
    expect(d.kind).toBe("run-stage");
  });
});

// ===========================================================================
// Branch 8: agent-proposed plan confirmation vs the compose offer.
// ===========================================================================
describe("t198 Branch 8: inference confirm + compose offer", () => {
  test("clear keyword hit (<=5 words) -> one-line confirm naming the MATCHED scope", () => {
    proj = createTestProject();
    const d = directiveOf(runNext(proj, ["fix login bug"]).out);
    expect(d.kind).toBe("ask");
    expect(String(d.question)).toContain('"bugfix"');
    expect(String(d.question)).toContain("tailor one to this task");
  });

  test("rich prose (no clear hit) -> the compose offer, never a silent default", () => {
    proj = createTestProject();
    const d = directiveOf(
      runNext(proj, ["build a distributed cache layer with consistency guarantees"]).out,
    );
    expect(d.kind).toBe("ask");
    expect(String(d.question)).toContain("compose");
    expect(String(d.question)).not.toContain('"feature" workflow');
  });

  test("long affirmative refactor description -> confirm the refactor plan", () => {
    proj = createTestProject();
    const d = directiveOf(
      runNext(proj, ["Please refactor the authentication module without changing its behavior"]).out,
    );
    expect(d.kind).toBe("ask");
    expect(String(d.question)).toContain('I\'d run the "refactor" plan for:');
    expect(String(d.question)).toContain("Do you want me to go ahead with it");
  });

  test("long bug description -> confirm the bugfix plan", () => {
    proj = createTestProject();
    const d = directiveOf(
      runNext(proj, ["Fix a filter bug found while optimising a Power BI report"]).out,
    );
    expect(d.kind).toBe("ask");
    expect(d.ask_type).toBe("scope-confirm");
    expect(d.proposed_scope).toBe("bugfix");
    expect(String(d.question)).toContain('I\'d run the "bugfix" plan for:');
    expect(String(d.question)).toContain("Do you want me to go ahead with it");
    // The answers a host shows as options, worded for the person, in the order the question names them: go ahead,
    // use a different plan, or tailor one. The middle one carries no command (the pick needs the plan named; the
    // step's note has the agent show the plans the step lists and run the one named), so the option the question
    // names is on the menu and the first question stays three choices plus Other.
    expect(d.choices).toEqual([
      { label: 'Go ahead with the "bugfix" plan', command: d.confirm_command },
      { label: "Use a different plan" },
      { label: "Tailor a plan to this task", command: d.compose_command },
    ]);
    expect((d.scope_commands as unknown[]).length).toBeGreaterThan(1);
  });

  test("depth and test strategy typed with the description survive the plan offer", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const ask = directiveOf(runNext(proj, [
      "--depth", "comprehensive", "--test-strategy", "minimal",
      "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain("--depth comprehensive --test-strategy minimal");
    const featureCommand = (ask.scope_commands as Array<{ scope: string; command: string }>)
      .find((entry) => entry.scope === "feature")?.command;
    expect(featureCommand).toContain("--depth comprehensive --test-strategy minimal");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("--depth comprehensive --test-strategy minimal");
  });

  // bugfix asks no learnings question and no summary confirmation. A switch
  // typed with the description is the person's choice: the offer previews it,
  // and "go ahead", another plan, or compose carry it on to the saved work.
  test.each([
    ["--learnings", "on", "Learnings"],
    ["--summary-confirmation", "on", "Summary Confirmation"],
    ["--sensors", "off", "Sensors"],
  ])("%s %s typed with the description survives go ahead into the saved work", (flag, value, field) => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const typed = `${flag} ${value}`;
    const ask = directiveOf(runNext(proj, [flag, value, "Fix the login crash when the session expires"]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    expect(ask.proposed_scope).toBe("bugfix");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain(typed);
    for (const entry of ask.scope_commands as Array<{ scope: string; command: string }>) {
      expect(entry.command, entry.scope).toContain(typed);
    }
    // The compose answer keeps it too, and the composer is told it is the person's.
    const compose = String(ask.compose_command);
    expect(compose).toContain(typed);
    const dispatch = directiveOf(runNext(proj, compose.slice(compose.indexOf(" next ") + 6).split(" ")).out);
    expect(dispatch.kind, String(dispatch.message)).toBe("print");
    expect(String(dispatch.message)).toContain(`This request carries ${typed}: add exactly that to the approval's \`next\` command`);
    expect(String(dispatch.message)).toContain("A switch or review level typed here is the person's choice");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    const message = String(created.message);
    expect(message).toContain("intent create --scope bugfix");
    expect(message).toContain(typed);
    const requestId = /--request (\S+)/.exec(message)?.[1];
    expect(requestId, message).toBeDefined();
    const made = runUtility(proj, ["intent-create", "--scope", "bugfix", "--request", requestId as string, "--label", "login-crash", flag, value]);
    expect(made.rc, made.out).toBe(0);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const record = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const state = readFileSync(join(intents, record, "aidlc-state.md"), "utf-8");
    expect(state).toContain(`- **${field}**: ${value} (set by a command)`);
  });

  // A review level typed with the description is the person's too: each of the
  // plan question's answers carries it on to the saved work, the tailored plan's
  // through the composer, as a switch's goes.
  describe("a review level typed with the description reaches the saved work", () => {
    const answer = (command: string): Record<string, unknown> =>
      directiveOf(runNext(proj, command.slice(command.indexOf(" next ") + 6).split(" ")).out);
    const planQuestion = (): Record<string, unknown> => {
      proj = createTestProject();
      removeWorkspaceRecord(proj);
      const ask = directiveOf(runNext(proj, ["--review", "none", "Fix the login crash when the session expires"]).out);
      expect(ask.ask_type).toBe("scope-confirm");
      expect(ask.proposed_scope).toBe("bugfix");
      return ask;
    };

    test("through go ahead", () => {
      const confirm = String(planQuestion().confirm_command);
      expect(confirm).toContain("--review none");
      const created = answer(confirm);
      expect(String(created.message)).toContain("intent create --scope bugfix");
      expect(reviewCreatedBy(proj, created)).toBe("none");
    });

    test("through a different plan", () => {
      const rows = planQuestion().scope_commands as Array<{ scope: string; command: string }>;
      const feature = rows.find((row) => row.scope === "feature")?.command ?? "";
      expect(feature).toContain("--review none");
      const created = answer(feature);
      expect(String(created.message)).toContain("intent create --scope feature");
      expect(reviewCreatedBy(proj, created)).toBe("none");
    });

    test("through the tailored plan, to the composer and to creation", () => {
      const compose = String(planQuestion().compose_command);
      expect(compose).toContain("--review none");
      const dispatch = answer(compose);
      expect(dispatch.kind, String(dispatch.message)).toBe("print");
      const message = String(dispatch.message);
      expect(message).toContain("This request carries --review none: add exactly that to the approval's `next` command");
      expect(message).toContain("A switch or review level typed here is the person's choice");
      const request = /On approval, run `next --scope <scopeName> --request ([0-9a-f]{8})`/.exec(message)?.[1];
      const carried = /This request carries (.+?): add exactly that/.exec(message)?.[1];
      expect(request, message).toBeDefined();
      // The approval as the step has the agent run it for a bugfix plan.
      const created = directiveOf(runNext(proj, ["--scope", "bugfix", "--request", request as string, ...(carried as string).split(" ")]).out);
      expect(String(created.message)).toContain("intent create --scope bugfix");
      expect(reviewCreatedBy(proj, created)).toBe("none");
    });
  });

  // `/aidlc-init "<description>"` asks for new work with no scope: the person
  // gets the plan offer, never the active intent's scope or the default.
  test("new work with no scope on a fresh workspace -> the plan offer, then a normal start", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const ask = directiveOf(runNext(proj, ["--new-intent", "Fix the login page timeout bug"]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    expect(ask.proposed_scope).toBe("bugfix");
    const confirm = String(ask.confirm_command);
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("then re-run `next` to continue");
  });

  test("new work with no scope beside an active workflow -> the plan offer, levels kept, current work untouched", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, [
      "--new-intent", "--depth", "comprehensive", "Fix the login crash when the session expires",
    ]).out);
    // Not "config set depth": the depth belongs to the new work.
    expect(ask.kind).toBe("ask");
    expect(ask.ask_type).toBe("scope-confirm");
    expect(ask.proposed_scope).toBe("bugfix");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain("--depth comprehensive");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("--depth comprehensive");
    expect(String(created.message)).toContain("to start the new intent");
  });

  test("a review level typed with new work asked for beside an active workflow reaches the saved work", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, [
      "--new-intent", "--review", "none", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain("--review none");
    expect(String(ask.compose_command)).toContain("--review none");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(String(created.message)).toContain("to start the new intent");
    expect(reviewCreatedBy(proj, created)).toBe("none");
  });

  // poc builds its code plans without asking. Typing plan approval back on with
  // the request keeps it on after "go ahead". Only the person's own words turn
  // it off, so the offer never re-issues an off.
  test("--plan-approval on typed with a prototype request survives go ahead into the saved work", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const ask = directiveOf(runNext(proj, ["--plan-approval", "on", "prototype the export pipeline"]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    expect(ask.proposed_scope).toBe("poc");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain("--plan-approval on");
    expect(String(ask.compose_command)).toContain("--plan-approval on");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    const message = String(created.message);
    expect(message).toContain("intent create --scope poc");
    expect(message).toContain("--plan-approval on");
    const requestId = /--request (\S+)/.exec(message)?.[1];
    expect(requestId, message).toBeDefined();
    const made = runUtility(proj, ["intent-create", "--scope", "poc", "--request", requestId as string, "--label", "export-spike", "--plan-approval", "on"]);
    expect(made.rc, made.out).toBe(0);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const record = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    const state = readFileSync(join(intents, record, "aidlc-state.md"), "utf-8");
    expect(state).toContain("- **Plan Approval**: on (set by a command)");
  });

  // The person typed plan approval off with the work they were describing, so
  // it belongs to the work they pick: every answer the offer names carries it,
  // and creation takes it from the command (t-flags-next-does-not-take holds
  // the whole path).
  test("a typed plan approval off rides every answer the offer names", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const ask = directiveOf(runNext(proj, ["--plan-approval", "off", "Fix the login crash when the session expires"]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    expect(String(ask.confirm_command)).toContain("--plan-approval off");
    expect(String(ask.compose_command)).toContain("--plan-approval off");
    for (const entry of ask.scope_commands as Array<{ scope: string; command: string }>) {
      expect(entry.command, entry.scope).toContain("--plan-approval off");
    }
  });

  test("a switch typed with new work beside an active workflow belongs to the new work", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const ask = directiveOf(runNext(proj, [
      "--new-intent", "--learnings", "on", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.kind).toBe("ask");
    expect(ask.ask_type).toBe("scope-confirm");
    const confirm = String(ask.confirm_command);
    expect(confirm).toContain("--learnings on");
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("--learnings on");
    expect(String(created.message)).toContain("to start the new intent");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  });

  test.each([
    ["fresh workspace", false],
    ["beside an active workflow", true],
  ])("typed levels ride the compose answer into the composer dispatch (%s)", (_label, active) => {
    proj = createTestProject();
    if (active) {
      seedAidlcMemory(proj);
      seedStateFile(proj, MID_IDEATION);
    } else {
      removeWorkspaceRecord(proj);
    }
    const ask = directiveOf(runNext(proj, [
      ...(active ? ["--new-intent"] : []),
      "--depth", "comprehensive", "--test-strategy", "minimal",
      "Users get a 500 error when uploading big files to the portal",
    ]).out);
    expect(ask.ask_type).toBe("compose-offer");
    const compose = String(ask.compose_command);
    expect(compose).toContain("--depth comprehensive --test-strategy minimal");
    const dispatch = directiveOf(runNext(proj, compose.slice(compose.indexOf(" next ") + 6).split(" ")).out);
    expect(dispatch.kind).toBe("print");
    expect(String(dispatch.message)).toContain("propose the workflow plan for");
    expect(String(dispatch.message)).toContain(
      "This request carries --depth comprehensive --test-strategy minimal: add exactly that to the approval's `next` command, in place of any creationDepth.",
    );
  });

  // A typed test strategy alone keeps the depth of the plan the person approves.
  test("a typed test strategy alone keeps the composed plan's depth", () => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    const ask = directiveOf(runNext(proj, [
      "--test-strategy", "minimal",
      "Users get a 500 error when uploading big files to the portal",
    ]).out);
    const compose = String(ask.compose_command);
    expect(compose).toContain("--test-strategy minimal");
    expect(compose).not.toContain("--depth");
    const dispatch = directiveOf(runNext(proj, compose.slice(compose.indexOf(" next ") + 6).split(" ")).out);
    const message = String(dispatch.message);
    expect(message).toContain(
      "This request carries --test-strategy minimal: add exactly that to the approval's `next` command, alongside --depth <creationDepth> when the proposal carries one.",
    );
    expect(message).not.toContain("in place of any creationDepth");
  });

  // A fresh clone: two records on disk, none selected (the cursor is per user).
  const seedTwoRecordsNoneSelected = (): void => {
    proj = createTestProject();
    removeWorkspaceRecord(proj);
    for (const scope of ["poc", "feature"]) {
      expect(runUtility(proj, ["intent-create", "--scope", scope]).rc).toBe(0);
    }
    rmSync(join(intentsDirOf(proj), "active-intent"), { force: true });
  };

  // New work the person asked for is started on their answer, not asked about again.
  test("new work with no scope in an unselected workspace -> the offer, then creation, no record pick", () => {
    seedTwoRecordsNoneSelected();
    const ask = directiveOf(runNext(proj, [
      "--new-intent", "--depth", "comprehensive", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("scope-confirm");
    const confirm = String(ask.confirm_command);
    const created = directiveOf(runNext(proj, confirm.slice(confirm.indexOf(" next ") + 6).split(" ")).out);
    expect(created.kind).toBe("print");
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("--depth comprehensive");
  });

  test("plain prose in an unselected workspace still asks which work it is, after the agent has read the words", () => {
    seedTwoRecordsNoneSelected();
    // Words alone where work is here but none is selected first reach the agent
    // (t-carry-on-continues-the-work pins that print); its "new work" reading
    // re-runs `next --request <id>`, which is the offer this case is about.
    const read = directiveOf(runNext(proj, ["Fix the login crash when the session expires"]).out);
    expect(read.kind).toBe("print");
    expect(String(read.message)).toContain("none is selected in this chat");
    const id = /--request ([0-9a-f]{8})/.exec(String(read.message))?.[1];
    expect(id).toBeDefined();
    const ask = directiveOf(runNext(proj, ["--request", id!]).out);
    expect(ask.kind).toBe("ask");
    expect(ask.ask_type).toBe("new-work-routing");
  });

  // Its tailored answer carries the settings typed with the words as its other
  // answers do: run once a listed piece is selected, they are set on that piece
  // before it is reshaped.
  test("a review level typed with the words in an unselected workspace rides the which-work question's tailored answer", () => {
    seedTwoRecordsNoneSelected();
    const ask = directiveOf(runNext(proj, [
      "--depth", "minimal", "--review", "none", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 300)).toBe("new-work-routing");
    const compose = String(ask.compose_command);
    expect(compose).toContain("--depth minimal --review none");
    const listed = ask.available_intents as string[];
    expect(runUtility(proj, ["intent", "switch", listed[0]]).rc).toBe(0);
    const reshaped = directiveOf(runNext(proj, compose.slice(compose.indexOf(" next ") + 6).split(" ")).out);
    expect(String(reshaped.message)).toContain(
      "config set depth minimal --review none` to apply the settings typed with this request to the work being reshaped",
    );
  });

  // Settings typed with a new description beside other work go with the work
  // the person picks on the routing question, and the description is kept.
  const runEmitted = (command: string): Record<string, unknown> =>
    directiveOf(runNext(proj, command.slice(command.indexOf(" next ") + 6).split(" ")).out);
  // No plan was named with the words, so the separate-work answer reaches the
  // plan question (the agent's proposal, through the test's stand-in reading);
  // the settings typed with the request ride that hop onto the creation.
  const createdThrough = (answer: Record<string, unknown>): Record<string, unknown> => {
    expect(answer.ask_type, JSON.stringify(answer).slice(0, 300)).toBe("scope-confirm");
    return runEmitted(String(answer.confirm_command));
  };

  test("a setting typed with a new description beside active work asks first and goes with the answer", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const ask = directiveOf(runNext(proj, [
      "--depth", "minimal", "--learnings", "off", "Fix the login crash when the session expires",
    ]).out);
    // Not "config set": the description is asked about, never dropped.
    expect(ask.ask_type).toBe("new-work-routing");
    expect(ask.new_work_description).toBe("Fix the login crash when the session expires");
    const commands = [
      String(ask.new_intent_command),
      String(ask.continue_command),
      String(ask.compose_command),
      ...(ask.scope_commands as Array<{ command: string }>).map((entry) => entry.command),
    ];
    for (const command of commands) expect(command).toContain("--depth minimal --learnings off");
    const created = createdThrough(runEmitted(String(ask.new_intent_command)));
    expect(created.kind).toBe("print");
    expect(String(created.message)).toContain("intent create --scope bugfix");
    expect(String(created.message)).toContain("--depth minimal --learnings off");
    expect(String(created.message)).toContain("to start the new intent");
    const kept = runEmitted(String(ask.continue_command));
    expect(kept.kind).toBe("print");
    // No line of the person's is on record here, so the step names the message
    // slot for the agent to fill with the id of the message that asked.
    expect(String(kept.message)).toContain(
      `config set depth minimal --learnings off --message '${MESSAGE_SLOT}'\` to update the configuration${MESSAGE_FILL}`,
    );
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
    // A setting typed alone is still for the active work.
    const alone = directiveOf(runNext(proj, ["--learnings", "off"]).out);
    expect(String(alone.message)).toContain(
      `config set learnings off --message '${MESSAGE_SLOT}'\` to update the configuration${MESSAGE_FILL}`,
    );
  });

  test("the reshape answer applies the typed settings to the active work first, then composes", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, [
      "--review", "none", "--learnings", "off", "Drop the documentation stages from the plan",
    ]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    const compose = String(ask.compose_command);
    expect(compose).toContain("--learnings off --review none");
    const first = runEmitted(compose);
    expect(first.kind).toBe("print");
    const message = String(first.message);
    // No line of the person's is on record here, so the step names the message slot.
    expect(message).toContain(
      `config set review none --learnings off --message '${MESSAGE_SLOT}'\` to apply the settings typed with this request to the ` +
        `work being reshaped${MESSAGE_FILL}`,
    );
    const then = /then run `([^`]+)` and follow what it returns/.exec(message)?.[1];
    expect(then, message).toBeDefined();
    expect(then).not.toContain("--learnings");
    const dispatch = runEmitted(then as string);
    expect(String(dispatch.message)).toContain("mode in-flight");
  });

  test("a review level and a raised Guard Policy typed with new work are part of its creation", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, [
      "--review", "none", "--guard-policy", "strict", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    for (const command of [String(ask.new_intent_command), String(ask.continue_command)]) {
      expect(command).toContain("--review none");
      expect(command).toContain("--guard-policy strict");
    }
    const created = createdThrough(runEmitted(String(ask.new_intent_command)));
    const message = String(created.message);
    const create = /Run `([^`]+)` to start the new intent/.exec(message)?.[1] ?? "";
    expect(create).toContain("intent create --scope bugfix");
    expect(create).toContain("--review none");
    expect(create).toContain("--guard-policy strict");
    expect(message).not.toContain("config set");
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const requestId = /--request (\S+)/.exec(create)?.[1] as string;
    const made = runUtility(proj, [
      "intent-create", "--scope", "bugfix", "--request", requestId, "--label", "login-crash",
      "--review", "none", "--guard-policy", "strict",
    ]);
    expect(made.rc, made.out).toBe(0);
    const intents = intentsDirOf(proj);
    const record = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    expect(record).toContain("login-crash");
    const state = readFileSync(join(intents, record, "aidlc-state.md"), "utf-8");
    expect(state).toMatch(/- \*\*Review Override\*\*: none/);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  });

  // The person may answer the question by its number in chat; the agent reads
  // it and runs the option's own command, which keeps the settings typed with
  // the request.
  test("a reply that only names an option keeps the settings typed with the request", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, [
      "--depth", "minimal", "--guard-policy", "relaxed", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    const named = String(directiveOf(runNext(proj, ["1"]).out).message);
    const command = (label: string): string[] =>
      (new RegExp(`"${label}": \`[^\`]*? next ([^\`]+)\``).exec(named)?.[1] ?? "").split(" ");
    const kept = directiveOf(runNext(proj, command("Part of the active work")).out);
    // Guard Policy relaxed lowers checks, so the step asks the setter for its lines alone.
    expect(String(kept.message)).toContain(
      `config set depth minimal --guard-policy relaxed --message '${MESSAGE_SLOT}' --verbatim\` to update the configuration${MESSAGE_FILL}`,
    );
    // The separate-work choice reaches the plan question, then the creation.
    const separate = createdThrough(directiveOf(runNext(proj, command("Separate new piece of work")).out));
    const create = /Run `([^`]+)` to start the new intent/.exec(String(separate.message))?.[1] ?? "";
    expect(create).toContain("intent create --scope bugfix");
    expect(create).toContain("--depth minimal");
    expect(create).not.toContain("--guard-policy");
    expect(String(separate.narration)).toContain("The new work starts at the default Guard Policy");
  });

  test.each([
    ["with a setting", ["--learnings", "off"]],
    ["on its own", []],
  ])("a plan named before a new description beside active work asks first, proposing that plan (%s)", (_label, typed) => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const ask = directiveOf(runNext(proj, [...typed, "bugfix", "Fix the login crash when the session expires"]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    expect(ask.proposed_scope).toBe("bugfix");
    expect(ask.new_work_description).toBe("Fix the login crash when the session expires");
    expect(String(ask.new_intent_command)).toContain(`--scope bugfix --request`);
    if (typed.length > 0) expect(String(ask.new_intent_command)).toContain("--learnings off");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  });

  test("a raw line of loose words after a plan word goes to the agent, with nothing asked of them", () => {
    // A plan's name at the START of their own sentence, with nothing marking which
    // it is, has two readings and only the agent can tell. Named in its own
    // argument with the request in one more (the test above, and what the
    // orchestrator skill asks the agent for) the reading is already made and the
    // plan acts.
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const before = readFileSync(seededStateFile(proj), "utf-8");
    const step = directiveOf(runNext(proj, ["bugfix", "Fix", "the", "login", "crash"]).out);
    expect(step.kind).toBe("print");
    expect(step.narration).toBeUndefined();
    expect(step.ask_type).toBeUndefined();
    expect(String(step.message)).toContain("--scope bugfix");
    expect(String(step.message)).toContain("Fix the login crash");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(before);
  });

  test("a late answer still says where a lowered Guard Policy landed, after other work was selected", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const stateFile = seededStateFile(proj);
    writeFileSync(stateFile, readFileSync(stateFile, "utf-8").replace(
      "- **Change Control**: strict (from scope feature)", "- **Guard Policy**: relaxed (set by you)",
    ));
    const ask = directiveOf(runNext(proj, ["--guard-policy", "relaxed", "Fix the login crash when the session expires"]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    expect(runUtility(proj, ["intent-create", "--scope", "poc", "--label", "spike"]).rc).toBe(0);
    const created = createdThrough(runEmitted(String(ask.new_intent_command)));
    expect(String(created.narration)).toContain(
      "Guard Policy relaxed (AI-DLC carries on with a note when something you approved changes) is on for \"Test widget feature for e-commerce platform\", as you typed it with the request",
    );
  });

  test.each([
    ["is on for the active work", "- **Guard Policy**: relaxed (set by you)",
      "Guard Policy relaxed (AI-DLC carries on with a note when something you approved changes) is on for \"Test widget feature for e-commerce platform\", as you typed it with the " +
        "request; the new work starts at the default. Do you want relaxed for the new work too?"],
    ["did not land", "- **Change Control**: strict (from scope feature)",
      "The new work starts at the default Guard Policy, not relaxed (AI-DLC carries on with a note when something you approved changes) as you typed with the request. " +
        "Do you want relaxed for it?"],
  ])("a lowered Guard Policy typed with new work is never tried on it: the person hears where it %s", (_label, line, note) => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const stateFile = seededStateFile(proj);
    writeFileSync(stateFile, readFileSync(stateFile, "utf-8").replace("- **Change Control**: strict (from scope feature)", line));
    const ask = directiveOf(runNext(proj, [
      "--guard-policy", "relaxed", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    expect(String(ask.new_intent_command)).toContain("--guard-policy relaxed");
    // It lands on the work the person picks: continuing or reshaping the active
    // work applies it there.
    expect(String(ask.continue_command)).toContain("--guard-policy relaxed");
    expect(String(ask.compose_command)).toContain("--guard-policy relaxed");
    const created = createdThrough(runEmitted(String(ask.new_intent_command)));
    expect(String(created.message)).not.toContain("--guard-policy");
    expect(String(created.message)).not.toContain("config set");
    expect(String(created.narration)).toContain(note);
  });

  test("in an unselected workspace the typed settings ride the new-work and reshape answers", () => {
    seedTwoRecordsNoneSelected();
    const ask = directiveOf(runNext(proj, [
      "--scope", "bugfix", "--learnings", "off", "Fix the login crash when the session expires",
    ]).out);
    expect(ask.ask_type).toBe("new-work-routing");
    expect(String(ask.new_intent_command)).toContain("--learnings off");
    const reshape = (ask.reshape_commands as Array<{ selector: string; command: string }>)[0];
    expect(reshape.command).toContain("--learnings off");
    const switched = runEmitted(reshape.command);
    expect(String(switched.message)).toContain(`To reshape ${reshape.selector}, run`);
    const then = /then run `([^`]+)` and follow what it returns/.exec(String(switched.message))?.[1];
    expect(then).toContain("next compose --request");
    expect(then).toContain("--learnings off");
  });

  // Work in progress that is archived or parked never blocks the new work the
  // person asked for, compose answer included.
  test.each([
    ["archived", "- **Status**: Archived"],
    ["parked", "- **Status**: Running\n- **Parked**: yes\n- **Parked At Stage**: feasibility"],
  ])("compose answer for new work beside %s work reaches the composer", (_label, status) => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const stateFile = seededStateFile(proj);
    const before = readFileSync(stateFile, "utf-8").replace("- **Status**: Running", status);
    writeFileSync(stateFile, before);
    const ask = directiveOf(runNext(proj, ["--new-intent", "Users get a 500 error when uploading big files to the portal"]).out);
    expect(ask.ask_type).toBe("compose-offer");
    const compose = String(ask.compose_command);
    const dispatch = directiveOf(runNext(proj, compose.slice(compose.indexOf(" next ") + 6).split(" ")).out);
    expect(dispatch.kind).toBe("print");
    expect(String(dispatch.message)).toContain("propose the workflow plan for");
    expect(readFileSync(stateFile, "utf-8")).toBe(before);
  });

  test("new work with no scope and no keyword -> the compose offer", () => {
    proj = createTestProject();
    seedAidlcMemory(proj);
    seedStateFile(proj, MID_IDEATION);
    const ask = directiveOf(runNext(proj, ["--new-intent", "Users get a 500 error when uploading big files"]).out);
    expect(ask.ask_type).toBe("compose-offer");
    expect(String(ask.question)).toContain("bugfix = ");
  });

  // A negated or incidental plan word ("Do not refactor anything; add a new
  // login screen") is the agent's to read: the engine proposes nothing from the
  // words (t-plan-proposed-by-the-agent), so no case here pins a word's reading.

  test("known-scope positional with a description still creates (Branch 7b)", () => {
    proj = createTestProject();
    // The creation path needs a GENUINELY empty workspace (zero intents), else the
    // engine asks to select the seeded record instead of creating (t118's
    // pattern). Named alone, the plan first asks what the work is for (#2355).
    removeWorkspaceRecord(proj);
    const d = directiveOf(runNext(proj, ["bugfix", "Fix the login crash"]).out);
    expect(d.kind).toBe("print");
    expect(String(d.message)).toContain("intent create --scope bugfix");
  });
});

// ===========================================================================
// detect --json: pure read, prints the scan + the resolved registry paths.
// ===========================================================================
describe("t198 detect --json is a pure read that names the write target", () => {
  test("returns scan fields + scopesDir + scopeGridPath + the 11 stock scopes, writes nothing", () => {
    proj = createTestProject();
    const before = readdirSync(proj).sort().join(",");
    const r = runUtility(proj, ["detect", "--json"]);
    expect(r.rc).toBe(0);
    const payload = JSON.parse(r.out.trim()) as Record<string, unknown>;
    expect(["Greenfield", "Brownfield"]).toContain(String(payload.projectType));
    expect(typeof payload.languages).toBe("string");
    expect(String(payload.scopesDir)).toContain("scopes");
    expect(String(payload.scopeGridPath)).toContain("scope-grid.json");
    expect(payload.scopes as string[]).toContain("bugfix");
    expect((payload.scopes as string[]).length).toBe(11);
    const after = readdirSync(proj).sort().join(",");
    expect(after).toBe(before);
  });
});

// ===========================================================================
// The composer's proposal file (F45): Kiro IDE on Windows could not write the
// OS temp dir the composer used for its grid, and the failed write ended the
// composer's turn. detect now names a file inside the project that git
// ignores, and validate-grid reads it when no --proposal is passed.
// ===========================================================================
describe("t198 the composer's grid proposal lives in the project, not the temp dir", () => {
  const PROPOSAL = "aidlc/spaces/default/intents/.aidlc-engine/composer-proposal.json";

  function runGraph(project: string, args: string[]): RunResult {
    const res = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc-graph.ts"), ...args], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      // Another cwd: the default path must not depend on where the shell is.
      cwd: REPO_ROOT,
      env: { ...process.env, AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project },
    });
    return { rc: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  }

  test("detect --json names a project-relative proposal file every shipped gitignore ignores", () => {
    proj = createTestProject();
    const r = runUtility(proj, ["detect", "--json"]);
    expect(r.rc).toBe(0);
    const payload = JSON.parse(r.out.trim()) as Record<string, unknown>;
    // The space's engine dir, not an intent record: a front composition runs
    // before any intent exists.
    expect(payload.proposalPath).toBe(PROPOSAL);
    for (const harness of HARNESS_MATRIX) {
      const repo = mkdtempSync(join(tmpdir(), `aidlc-t198-ignore-${harness.name}-`));
      try {
        expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status, harness.name).toBe(0);
        writeFileSync(join(repo, ".gitignore"), readFileSync(join(harness.distRoot, ".gitignore")));
        const ignored = spawnSync("git", ["check-ignore", "-q", PROPOSAL], { cwd: repo });
        expect(ignored.status, `${harness.name}: ${PROPOSAL} is ignored`).toBe(0);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  test("validate-grid with no --proposal reads that file and names it when it is missing", () => {
    proj = createTestProject();
    const missing = runGraph(proj, ["validate-grid"]);
    expect(missing.rc).toBe(1);
    expect(missing.out).toContain("composer-proposal.json");
    expect(missing.out).toContain("Write the grid to the proposalPath that `workspace detect --json` prints");

    const grid = JSON.parse(
      readFileSync(join(AIDLC_SRC, "tools", "data", "scope-grid.json"), "utf-8"),
    ) as Record<string, { stages: Record<string, string> }>;
    const target = join(proj, PROPOSAL);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ stages: grid.bugfix.stages }), "utf-8");
    const read = runGraph(proj, ["validate-grid"]);
    expect(read.rc, read.out).toBe(0);
    const body = JSON.parse(read.out) as { valid: boolean; nearest_stock: { scope: string; diff: number }[] };
    expect(body.valid).toBe(true);
    expect(body.nearest_stock.find((s) => s.scope === "bugfix")?.diff).toBe(0);
    expect(body.nearest_stock.find((s) => s.scope === "feature")?.diff).toBeGreaterThan(0);
  });

  test("every shipped composer writes its grid to proposalPath, never a temp file", () => {
    for (const harness of HARNESS_MATRIX) {
      const composer = readFileSync(join(harness.engineRoot, "agents", "aidlc-composer-agent.md"), "utf-8");
      expect(composer, harness.name).toContain("Write your ARS-derived grid to the `proposalPath` Step 1 printed");
      expect(composer, harness.name).toContain("Never use a system temp directory");
      expect(composer, harness.name).not.toContain("temp file");
      expect(composer, harness.name).not.toContain("--proposal <path>");
    }
  });
});

// ===========================================================================
// Claude Code's plan question box names what a custom plan skips. The plan
// check's line reached the person only when the agent passed it on, and once
// it did not: the person approved, and saved, a plan whose gap nobody named.
// The guard-tool-call row before the box puts that line under the agent's own
// question, from the plan the composer record keeps, in the chat that asked for
// the plan and only until that chat answers; the step still tells the agent to
// say it after the plan line, so it can be read twice and is never missed in
// the box. Nothing reads what the question or its choices say.
// ===========================================================================
describe("t198 the plan question's box on Claude Code names the stages a custom plan skips", () => {
  const TASK = "a made-up tool that sorts recipe cards by season";
  const QUESTION = "How would you like to go on with this plan?";
  const CLI = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const SDK = { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" };
  const SETTINGS = {
    sensors: "on", learnings: "on", summary_confirmation: "off", plan_approval: "on", collaborators: "off", review_cap: "advisory",
  };
  const EXPRESS_SETTINGS = {
    sensors: "off", learnings: "off", summary_confirmation: "off", plan_approval: "off", collaborators: "off", review_cap: "none",
  };
  interface Box { question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }
  const planBox = (question = QUESTION): Box => ({
    question, header: "Plan", multiSelect: false,
    options: [
      { label: "Approve", description: "Set this plan up and start." },
      { label: "Approve and save as scope", description: "Set it up and keep the plan for next time." },
      { label: "Edit the plan", description: "Change the plan first." },
      { label: "Reject", description: "Set nothing up." },
    ],
  });
  const grids = (): Record<string, { stages: Record<string, string> }> =>
    JSON.parse(readFileSync(join(AIDLC_SRC, "tools", "data", "scope-grid.json"), "utf-8")) as Record<string, { stages: Record<string, string> }>;
  const projects: string[] = [];
  afterEach(() => {
    for (const project of projects.splice(0)) cleanupTestProject(project);
  });

  // The guard-tool-call row before Claude Code opens the box: the box it hands Claude Code, or null when it prints nothing.
  async function beforeBox(project: string, box: Box, extra: Record<string, string> = CLI, session = SESSION): Promise<Box | null> {
    const res = await exec([process.execPath, DISPATCHER, "engine", "hook", "guard-tool-call"], {
      cwd: project, env: env(project, { session, env: extra }),
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, cwd: project, tool_name: "AskUserQuestion", tool_input: { questions: [box] } }),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    if (res.stdout.trim() === "") return null;
    const output = JSON.parse(res.stdout) as { hookSpecificOutput: { updatedInput: { questions: Box[] }; permissionDecision?: string } };
    expect(output.hookSpecificOutput.permissionDecision).toBeUndefined();
    return output.hookSpecificOutput.updatedInput.questions[0];
  }

  // Claude Code's PostToolUse for the box as it was shown.
  async function answered(project: string, shown: Box, answer: string, extra: Record<string, string> = CLI): Promise<void> {
    const res = await exec([process.execPath, DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: project, env: env(project, { env: extra }),
      input: JSON.stringify({
        hook_event_name: "PostToolUse", session_id: SESSION, cwd: project, tool_name: "AskUserQuestion",
        tool_input: { questions: [shown] }, tool_response: { questions: [shown], answers: { [shown.question]: answer } },
      }),
    });
    expect(res.status, res.stderr).toBe(0);
  }

  // A project where one chat asked for new work, another chat of it said
  // something before (or, with `secondAsks`, asked for new work of its own
  // first), the composer was sent for the request, and its final plan check
  // passed `stages` in a later second than the request (the box reads a reply to
  // the second). The check's summary comes back with the project.
  async function planKept(
    stages: Record<string, string>,
    proposal: Record<string, unknown>,
    route: string[],
    { secondAsks = false }: { secondAsks?: boolean } = {},
  ): Promise<{ project: string; note?: string }> {
    const project = createTestProject();
    projects.push(project);
    const other = "a made-up list of birthdays to remember";
    expect((await say(project, secondAsks ? `/aidlc compose "${other}"` : "a made-up note in another chat", "claude",
      { session: SECOND_SESSION })).status).toBe(0);
    if (secondAsks) {
      const asked = await next(project, ["compose", other], { session: SECOND_SESSION });
      expect(String(asked.directive?.message), asked.out).toContain("aidlc-composer-agent");
    }
    expect((await say(project, `/aidlc compose "${TASK}"`, "claude")).status).toBe(0);
    let step = await next(project, ["compose", TASK]);
    const follow = proposalFollowUp(step.directive);
    if (follow !== null) step = await next(project, follow);
    expect(String(step.directive?.message), step.out).toContain("aidlc-composer-agent");
    await Bun.sleep(1100);
    const target = composerProposalPath(project);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ stages, ...proposal }), "utf-8");
    const checked = await exec(
      [process.execPath, DISPATCHER, "engine", "graph", "validate-grid", "--project-type", "greenfield", ...route],
      { cwd: project, env: env(project) },
    );
    expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
    return { project, note: (JSON.parse(checked.stdout) as { summary: { skipped_note?: string } }).summary.skipped_note };
  }
  const customPlan = (opts: { secondAsks?: boolean } = {}): Promise<{ project: string; note?: string }> =>
    planKept({ ...grids().express.stages, "functional-design": "EXECUTE" }, { scopeSettings: SETTINGS, depth: "minimal" },
      ["--custom", "--guard-policy", "off"], opts);

  test("the box the asking chat opens before it answers shows the plan check's line under its question, on the terminal and under the SDK", async () => {
    const { project, note } = await customPlan();
    expect(note ?? "").toStartWith("This plan skips ");
    for (const extra of [CLI, SDK]) {
      const shown = await beforeBox(project, planBox(), extra);
      expect(shown, JSON.stringify(extra)).toEqual({ ...planBox(), question: `${QUESTION}\n\n${note}` });
    }
  });

  test("a plan that matches a stock plan gets nothing in its box", async () => {
    const { project, note } = await planKept(grids().express.stages, { scopeSettings: EXPRESS_SETTINGS },
      ["--matched", "express", "--guard-policy", "off"]);
    expect(note).toBeUndefined();
    expect(await beforeBox(project, planBox())).toBeNull();
    expect(await beforeBox(project, planBox(), SDK)).toBeNull();
  });

  test("another chat's box gets nothing, and the asking chat's answer keeps the box as shown and ends the line", async () => {
    const { project, note } = await customPlan({ secondAsks: true });
    // The other chat's own plan question is still open, so only the chat the
    // kept plan's request names keeps the line out of its box.
    expect(openPlanQuestion(project, SECOND_SESSION)).not.toBeNull();
    expect(await beforeBox(project, planBox(), CLI, SECOND_SESSION)).toBeNull();
    const shown = await beforeBox(project, planBox());
    expect(shown?.question).toBe(`${QUESTION}\n\n${note}`);
    await answered(project, shown as Box, "Approve");
    const picked = listMessages(project).filter((message) => message.session === SESSION && message.source === "picker");
    expect(picked.length, JSON.stringify(picked)).toBe(1);
    expect(picked[0].picker?.map((entry) => [entry.question, entry.reply === null ? null : personsWordsText(entry.reply)]))
      .toEqual([[`${QUESTION}\n\n${note}`, "Approve"]]);
    // Answered: a box after it, such as the name to save the plan under, is the agent's own.
    expect(await beforeBox(project, planBox("What should the saved plan be called?"))).toBeNull();
  });

  test("a question with no room left for the line, and another harness, leave the box as written", async () => {
    const { project, note } = await customPlan();
    const long = `${QUESTION} ${"Say which way you would like to go with it. ".repeat(60)}`.slice(0, 1995);
    expect(long.length + 2 + (note ?? "").length).toBeGreaterThan(2000);
    expect(await beforeBox(project, planBox(long))).toBeNull();
    expect(await beforeBox(project, planBox(), { ...CLI, AIDLC_HARNESS_NAME: "codex" })).toBeNull();
  });
});
