// covers: subcommand:aidlc-utility:doctor, function:hookActivation
//
// Doctor must distinguish a truly fresh install from a workflow whose hooks
// have never executed, and must surface Claude Code managed policy that makes
// project hooks impossible to run.

import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { saveMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  REPO_ROOT,
  cleanupTestProject,
  seededRecordDir,
  setupIntegrationProject,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const created: string[] = [];

afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

function freshProject(): string {
  const project = setupIntegrationProject();
  created.push(project);
  mkdirSync(join(project, ".managed-policy"), { recursive: true });
  return project;
}

function runUtility(
  project: string,
  args: string[],
  envOverrides: Record<string, string> = {},
  tool = "aidlc-utility.ts",
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: project,
    AIDLC_HARNESS_DIR: ".claude",
    AIDLC_MANAGED_SETTINGS_PATH: join(
      project,
      ".managed-policy",
      "managed-settings.json",
    ),
    ...envOverrides,
  };
  if (!Object.hasOwn(envOverrides, "AIDLC_HARNESS_NAME")) {
    delete env.AIDLC_HARNESS_NAME;
  }
  return spawnSync(
    process.execPath,
    [
      join(project, ".claude", "tools", tool),
      ...args,
      "--project-dir",
      project,
    ],
    {
      cwd: project,
      encoding: "utf-8",
      env,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    },
  );
}

function output(run: ReturnType<typeof runUtility>): string {
  return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

// The fixture runs the Claude tools tree; giving its shipped harness data a
// Kiro tree's hookActivation block makes the doctor read it as that install.
// The kiro copy tree's own command for the switch to Kiro, which its shipped
// recovery line names.
const KIRO_SWITCH = withCopyLaunchOptions("bun .kiro/tools/aidlc.ts config --harness kiro");

function asShippedKiro(project: string, harness: "kiro" | "kiro-ide"): Record<string, string> {
  const kiro = JSON.parse(readFileSync(
    join(REPO_ROOT, "dist", harness, ".kiro", "tools", "data", "harness.json"),
    "utf-8",
  )) as { hookActivation?: unknown };
  expect(kiro.hookActivation).toBeDefined();
  const path = join(project, ".claude", "tools", "data", "harness.json");
  const shipped = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  writeFileSync(
    path,
    `${JSON.stringify({ ...shipped, hookActivation: kiro.hookActivation }, null, 2)}\n`,
  );
  return { AIDLC_HARNESS_NAME: harness };
}

// The fixture runs Claude's tools tree, whose shipped harness data declares its
// own hook advice; taking it out shows what a harness without any gets.
function withoutHookAdvice(project: string): string {
  const path = join(project, ".claude", "tools", "data", "harness.json");
  const { hookActivation: _shipped, ...rest } = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify(rest, null, 2)}\n`);
  return project;
}

function asKiroIde(project: string): Record<string, string> {
  return asShippedKiro(project, "kiro-ide");
}

const KIRO_IDE_ADVICE = ["Trust Folder & Continue", "Kiro IDE", "Reload Window", "agent picker"];

// The Kiro IDE and Kiro CLI v3 tree's step for hooks that stopped running, in
// the words doctor and the Plan Approval refusal give it. A restarted Kiro CLI
// is a new chat, so its step ends with the entry.
const KIRO_RECOVERY =
  "In Kiro IDE, trust this folder: choose Trust Folder & Continue when Kiro asks whether you trust it, or select Manage on the Restricted Mode banner, then Trust. Then run Developer: Reload Window from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), and say carry on. " +
  "In Kiro CLI, quit Kiro and start `kiro-cli --v3` again in this folder (if Kiro asks whether you trust this workspace and you know what is in this folder, choose 'Trust, continue'), then type /aidlc to carry on. " +
  "If you drive Kiro from an ACP client, the AI-DLC guide for Kiro names what that client must send.";

// A PATH with a supported kiro-cli (a stand-in doctor runs for its version: a
// .cmd on Windows, a shell script elsewhere) or with none, and the shell marks
// that say where doctor runs: Kiro IDE's (TERM_PROGRAM=kiro) or none.
function withKiroCli(project: string, ide: boolean, cli = true): Record<string, string> {
  const bin = join(project, ".managed-policy", "bin");
  mkdirSync(bin, { recursive: true });
  const windows = process.platform === "win32";
  if (cli) {
    writeFileSync(
      join(bin, windows ? "kiro-cli.cmd" : "kiro-cli"),
      windows ? "@echo off\r\necho kiro-cli 3.1.0\r\n" : "#!/bin/sh\nprintf '%s\\n' 'kiro-cli 3.1.0'\n",
      { mode: 0o755 },
    );
  }
  const path = cli ? `${bin}${delimiter}${process.env.PATH ?? ""}` : bin;
  return {
    PATH: path,
    // Windows names the inherited variable Path; both spellings get the same value.
    ...(windows ? { Path: path } : {}),
    TERM_PROGRAM: ide ? "kiro" : "",
    VSCODE_GIT_ASKPASS_NODE: "",
    VSCODE_IPC_HOOK: "",
    VSCODE_PID: "",
  };
}

function writeManagedSettings(
  project: string,
  body: Record<string, unknown>,
  relativePath = "managed-settings.json",
): void {
  const path = join(project, ".managed-policy", relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, "utf-8");
}

function projectWithWorkflowProgress(): string {
  const project = freshProject();
  const birth = runUtility(project, [
    "intent-create",
    "--scope",
    "bugfix",
    "--label",
    "heartbeat probe",
    "--arguments",
    "exercise doctor heartbeat detection",
  ]);
  expect(birth.status, output(birth)).toBe(0);
  return project;
}

function activeHealthDir(project: string): string {
  const intentsDir = join(project, "aidlc", "spaces", "default", "intents");
  const active = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
  return join(intentsDir, active, ".aidlc-engine/hooks-health");
}

function activeAuditDir(project: string): string {
  const intentsDir = join(project, "aidlc", "spaces", "default", "intents");
  const active = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
  return join(intentsDir, active, "audit");
}

// A second clone after a pull: the audit shards travel in git, while the clone
// id and the heartbeats are git-ignored and stay with the clone that ran the work.
function asPulledByAnotherClone(project: string, writerShard: string, ownCloneId: string | null): void {
  const audit = activeAuditDir(project);
  const shards = readdirSync(audit).filter((file) => file.endsWith(".md"));
  expect(shards).toHaveLength(1);
  renameSync(join(audit, shards[0]), join(audit, writerShard));
  const cloneId = join(project, "aidlc", ".aidlc-engine", "clone-id");
  if (ownCloneId === null) rmSync(cloneId, { force: true });
  else writeFileSync(cloneId, ownCloneId, "utf-8");
}

function doctorRow(text: string, label: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.includes(label));
  expect(at, text).toBeGreaterThanOrEqual(0);
  return lines.slice(at, at + 2).join("\n");
}

function writeHeartbeat(project: string, timestamp: string): void {
  const health = activeHealthDir(project);
  mkdirSync(health, { recursive: true });
  writeFileSync(join(health, "write-audit-log.last"), timestamp, "utf-8");
}

function newestStageOrGateTimestamp(project: string): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const event of readAuditShardEvents(project)) {
    if (
      (event.event.startsWith("STAGE_") || event.event.startsWith("GATE_")) &&
      Number.isFinite(Date.parse(event.timestamp))
    ) {
      newest = Math.max(newest, Date.parse(event.timestamp));
    }
  }
  if (!Number.isFinite(newest)) {
    throw new Error("fixture produced no parseable stage/gate audit timestamp");
  }
  return newest;
}

function isoSecond(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

describe("t319 doctor detects hooks blocked before their first heartbeat", () => {
  test("zero heartbeats with no workflow progress keeps the fresh-install advisory", () => {
    const run = runUtility(withoutHookAdvice(freshProject()), ["doctor", "--verbose"]);
    expect(output(run)).toContain(
      "ok    Hook heartbeats: not yet fired (first workflow stage will populate)",
    );
  });

  // Kiro IDE runs no hooks in a folder it has not been allowed to run
  // commands in. Its adapter leaves a heartbeat on every chat message before
  // the first workflow, so none yet gets the trust step, in Kiro's words.
  test("Kiro IDE with no heartbeat warns that the hooks have not run, with the trust step", () => {
    const project = freshProject();
    const kiroIde = { ...asKiroIde(project), ...withKiroCli(project, true) };
    const run = runUtility(project, ["doctor", "--verbose"], kiroIde);
    const text = output(run);
    expect(text).toContain("warn  AIDLC hooks have not run in this project yet");
    expect(text).toContain(
      "fix: This is expected before your first chat message here. If you already sent one, trust this folder in Kiro IDE: choose Trust Folder & Continue when Kiro asks whether you trust it, or select Manage on the Restricted Mode banner, then Trust. Then run Developer: Reload Window from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), send a message and run doctor again.",
    );
    // Installed while Kiro IDE was open: it keeps its old PATH, and only a
    // full restart, not Reload Window, lets its hooks find aidlc (#2396).
    expect(text).toContain(
      "If AI-DLC was installed while Kiro IDE was open, quit Kiro IDE fully and reopen it instead: it keeps the PATH it started with, so its hooks cannot find aidlc, and Reload Window does not change that.",
    );
    expect(text).not.toContain("agent picker");
    expect(text).not.toContain("Hook heartbeats: not yet fired");
  });

  // Outside Kiro IDE, with a supported kiro-cli on the PATH, the same warning
  // leads with Kiro CLI's restart (#3596), Windows included.
  test(
    "Kiro with no heartbeat, run outside Kiro IDE where kiro-cli is found, leads with Kiro CLI's step",
    () => {
      const project = freshProject();
      const run = runUtility(project, ["doctor", "--verbose"], { ...asKiroIde(project), ...withKiroCli(project, false) });
      const text = output(run);
      expect(text).toContain("warn  AIDLC hooks have not run in this project yet");
      expect(text).toContain(
        "fix: This is expected before your first chat message here. If you already sent one in Kiro CLI, quit Kiro and start `kiro-cli --v3` again in this folder (if Kiro asks whether you trust this workspace and you know what is in this folder, choose 'Trust, continue'), then send a message and run doctor again. If you sent it in Kiro IDE, trust this folder there: choose Trust Folder & Continue when Kiro asks whether you trust it,",
      );
      expect(text).toContain("Reload Window does not change that.");
    },
  );

  test("Kiro with no heartbeat, run outside Kiro IDE with no kiro-cli, keeps the Kiro IDE step first", () => {
    const project = freshProject();
    const run = runUtility(project, ["doctor", "--verbose"], { ...asKiroIde(project), ...withKiroCli(project, false, false) });
    const text = output(run);
    expect(text).toContain("warn  AIDLC hooks have not run in this project yet");
    expect(text).toContain(
      "fix: This is expected before your first chat message here. If you already sent one, trust this folder in Kiro IDE:",
    );
    expect(text).not.toContain("If you already sent one in Kiro CLI");
  });

  // Claude Code's human-turn hook leaves a heartbeat on every message, so with
  // none yet doctor says it is expected before the first chat, and the step.
  test("Claude Code with no heartbeat warns that the hooks have not run, with its settings step", () => {
    const text = output(runUtility(freshProject(), ["doctor", "--verbose"]));
    expect(text).toContain("warn  AIDLC hooks have not run in this project yet");
    expect(text).toContain(
      'fix: This is expected before your first Claude Code chat in this folder. If you already started one, set "disableAllHooks": false',
    );
  });

  // Claude Code started in a folder inside the project offers /aidlc there but
  // runs none of the project's hooks, and no setting changes that. Its own
  // record of the chat (sessions/<pid>.json in its config folder) names that
  // folder, so doctor gives the one step that works, before and after progress.
  test("a Claude Code chat started in a folder inside the project gets the step to start it in the project folder", () => {
    const inSrc = (project: string): Record<string, string> => {
      const src = join(project, "src");
      mkdirSync(src, { recursive: true });
      const config = join(project, ".managed-policy", "claude-config");
      mkdirSync(join(config, "sessions"), { recursive: true });
      const session = "22222222-3333-4444-8555-666666666666";
      writeFileSync(
        join(config, "sessions", `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, sessionId: session, cwd: src }),
        "utf-8",
      );
      return { CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: config };
    };
    const step = (project: string) =>
      "Claude Code runs this project's hooks only when it is started in the project folder. Exit Claude Code, " +
      `start it again in ${project}, then type /aidlc.`;

    const fresh = freshProject();
    const before = output(runUtility(fresh, ["doctor", "--verbose"], inSrc(fresh)));
    expect(before).toContain("warn  AIDLC hooks have not run in this project yet");
    expect(before).toContain(`fix: ${step(fresh)}`);
    expect(before).not.toContain("This is expected before your first Claude Code chat");

    const progressed = projectWithWorkflowProgress();
    const after = output(runUtility(progressed, ["doctor", "--verbose"], inSrc(progressed)));
    expect(after).toMatch(/fail {2}Hooks have never executed although this workflow has progressed/);
    expect(after).toContain(step(progressed));
    expect(after).not.toContain('Set "disableAllHooks": false in this project');
  });

  test("Kiro IDE with a chat message's heartbeat reports the hooks as fired", () => {
    const project = freshProject();
    // Where the adapter's prompt heartbeat lands with no intent (t218 pins the write).
    const health = join(project, "aidlc", "spaces", "default", "intents", ".aidlc-engine", "hooks-health");
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "terminal-command.last"), isoSecond(Date.now()), "utf-8");

    const run = runUtility(project, ["doctor", "--verbose"], asKiroIde(project));
    expect(output(run)).toContain("ok    Hooks last fired: terminal-command ");
    expect(output(run)).not.toContain("AIDLC hooks have not run in this project yet");
  });

  test("Kiro IDE after workflow progress fails with the trust step", () => {
    const project = projectWithWorkflowProgress();

    const run = runUtility(project, ["doctor", "--verbose"], asKiroIde(project));
    expect(run.status).toBe(1);
    expect(output(run)).toMatch(
      /fail {2}Hooks have never executed although this workflow has progressed [1-9]\d* stages?/,
    );
    expect(output(run)).toContain(
      "In Kiro IDE, trust this folder: choose Trust Folder & Continue when Kiro asks whether you trust it, or select Manage on the Restricted Mode banner, then Trust. Then run Developer: Reload Window from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), and say carry on.",
    );
    // Trust takes effect after the reload; the agent picker does not stop the hooks.
    expect(output(run)).not.toContain("agent picker");
    expect(output(run)).toContain(KIRO_RECOVERY);
    // What an ACP client must send is in the AI-DLC guide for Kiro, not in this line,
    // and the line says what to do, not how AI-DLC works.
    expect(output(run)).toContain(
      "If you drive Kiro from an ACP client, the AI-DLC guide for Kiro names what that client must send.",
    );
    expect(output(run)).not.toContain("for AI-DLC's hooks to run");
    expect(output(run)).not.toContain("clientCapabilities");
    expect(output(run)).not.toContain("AIDLC hooks have not run in this project yet");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Hooks that fired, then stopped: doctor's row and the Plan Approval refusal
  // give the same step, whose Kiro CLI half ends with the entry.
  test("Kiro with stale heartbeats gives the step that ends Kiro CLI's restart with the entry, in doctor and the Plan Approval refusal", () => {
    const project = projectWithWorkflowProgress();
    writeHeartbeat(project, "2000-01-01T00:00:00Z");
    const env = asKiroIde(project);
    const doctor = output(runUtility(project, ["doctor", "--verbose"], env));
    expect(doctor).toContain("fail  Hooks last fired 2000-01-01T00:00:00Z, but the workflow last advanced ");
    expect(doctor).toContain(KIRO_RECOVERY);
    const refused = runUtility(
      project,
      [
        "decision",
        "--stage",
        "code-generation",
        "--checkpoint",
        "plan-approval",
        "--decision",
        "Approve this exact Code Generation plan?",
        "--options",
        "Approve Plan,Request Changes",
      ],
      env,
      "aidlc-log.ts",
    );
    expect(refused.status).not.toBe(0);
    expect(output(refused)).toContain("hooks are not firing in this session");
    expect(output(refused)).toContain(KIRO_RECOVERY);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Only shipped hookActivation advice with a notRunYet turns "no heartbeat
  // yet" into a warning. These runs take the hook advice out of the fixture's
  // harness data, so every harness name keeps the fresh-install advisory.
  for (const harness of ["claude", "kiro", "codex", "cursor", "opencode", "copilot"]) {
    test(`${harness} before any heartbeat keeps the fresh-install advisory with no Kiro IDE advice`, () => {
      const run = runUtility(withoutHookAdvice(freshProject()), ["doctor", "--verbose"], {
        AIDLC_HARNESS_NAME: harness,
      });
      const text = output(run);
      expect(text).toContain(
        "ok    Hook heartbeats: not yet fired (first workflow stage will populate)",
      );
      expect(text).not.toContain("AIDLC hooks have not run in this project yet");
      for (const advice of KIRO_IDE_ADVICE) expect(text).not.toContain(advice);
    });
  }

  // #1487: the kiro tree's hooks live in the agent JSON, which Kiro CLI's v2
  // engine runs and the v3 engine runs only once Kiro has
  // upgraded it, so the generic "fully restart the harness" advice could never
  // work there. The shipped kiro hookActivation names Kiro's upgrade, the
  // switch to Kiro in the install's own command, v2, and the ACP flag instead.
  test("Kiro CLI after workflow progress names the engine its hooks need", () => {
    const project = projectWithWorkflowProgress();

    const run = runUtility(project, ["doctor", "--verbose"], asShippedKiro(project, "kiro"));
    const text = output(run);
    expect(run.status).toBe(1);
    expect(text).toMatch(/fail {2}Hooks have never executed although this workflow has progressed/);
    expect(text).toContain("In Kiro CLI, type /agent and pick aidlc, then carry on.");
    expect(text).toContain(
      "If aidlc is not in that list, Kiro is on its v3 engine with this project's agent files not upgraded: " +
        "type /upgrade-agent and choose the " +
        "workspace agents, then quit Kiro and start `kiro-cli --v3` again in this folder; or, to switch this " +
        `project to Kiro, quit Kiro, run \`${KIRO_SWITCH}\` in a terminal in this folder and, once it has ` +
        "finished, start `kiro-cli --v3`; or quit Kiro and start it again in this folder with: kiro-cli --v2 " +
        "--agent aidlc (Kiro CLI 2.21.4 or later; for an older one, see the AI-DLC Kiro CLI guide). " +
        "From an ACP client, start `kiro-cli acp --agent-engine v2`; or switch this project to Kiro with " +
        `\`${KIRO_SWITCH}\` in a terminal in this folder and start \`kiro-cli acp --agent-engine v3\` with Kiro's ` +
        "client hooks turned on " +
        "(the AI-DLC guide for Kiro names them).",
    );
    expect(text).not.toContain("{{INVOKE}}");
    // A native install names its own command there.
    const native = JSON.parse(readFileSync(
      join(REPO_ROOT, "dist-release", "kiro", ".kiro", "tools", "data", "harness.json"),
      "utf-8",
    )) as { hookActivation: { recovery: string } };
    expect(native.hookActivation.recovery).toContain("run `aidlc config --harness kiro` in a terminal in this folder");
    expect(text).not.toContain("fully restart the harness");
    for (const advice of KIRO_IDE_ADVICE) expect(text).not.toContain(advice);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A health dir with no heartbeat after a stage started is the same "hooks
  // never ran" state, so it carries the harness's recovery too, not Claude's
  // settings.json.
  test("Kiro CLI with a heartbeat-free health dir after a stage started names the engine", () => {
    const project = projectWithWorkflowProgress();
    const health = activeHealthDir(project);
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "hook-debug.log"), "debug only\n", "utf-8");

    const run = runUtility(project, ["doctor", "--verbose"], asShippedKiro(project, "kiro"));
    const text = output(run);
    expect(run.status).toBe(1);
    expect(text).toContain("fail  Hook heartbeat data");
    expect(text).toContain(
      "health dir exists and the ledger shows STAGE_STARTED, but no hook has ever fired: In Kiro CLI, type /agent and pick aidlc, then carry on.",
    );
    expect(text).not.toContain("verify hooks are registered in settings.json");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro CLI's prompt adapter runs the human-turn hook on every message, which
  // leaves a heartbeat before the first workflow too, so none yet is a warning
  // with the agent and engine steps.
  test("Kiro CLI with no heartbeat before progress warns with its agent and engine steps", () => {
    const project = freshProject();
    const text = output(runUtility(project, ["doctor", "--verbose"], asShippedKiro(project, "kiro")));
    expect(text).toContain("warn  AIDLC hooks have not run in this project yet");
    expect(text).toContain("If you already started one, type /agent and pick aidlc;");
  });

  test("a harness with no hookActivation keeps the generic restart advice after progress", () => {
    const project = withoutHookAdvice(projectWithWorkflowProgress());

    const run = runUtility(project, ["doctor", "--verbose"], { AIDLC_HARNESS_NAME: "cursor" });
    expect(run.status).toBe(1);
    expect(output(run)).toContain(
      "verify this harness's hook registration or trust configuration, then fully restart the harness",
    );
    expect(output(run)).not.toContain("kiro-cli");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("AIDLC_HOOK_DEBUG-only health data does not create a false failure", () => {
    const project = freshProject();
    const health = join(seededRecordDir(project), ".aidlc-engine/hooks-health");
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "hook-debug.log"), "debug only\n", "utf-8");

    const run = runUtility(withoutHookAdvice(project), ["doctor", "--verbose"]);
    expect(output(run)).toContain(
      "ok    Hook heartbeats: not yet fired (first workflow stage will populate)",
    );
  });

  // The step that worked live: one setting in the project's own local file,
  // which works in the same chat. No restart, no /hooks, no switch-off.
  test("zero heartbeats after workflow progress fails with Claude Code's settings step", () => {
    const project = projectWithWorkflowProgress();

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status).toBe(1);
    expect(output(run)).toMatch(
      /fail {2}Hooks have never executed although this workflow has progressed [1-9]\d* stages?/,
    );
    expect(output(run)).toContain(
      'Set "disableAllHooks": false in this project\'s .claude/settings.local.json; it works in the same chat.',
    );
    expect(output(run)).toContain("ask your Claude Code administrator to allow project hooks");
    expect(output(run)).not.toContain("Run /hooks");
    expect(output(run)).not.toContain("AIDLC_SKIP_");
    // Replies not being recorded is a warning the summary counts, with the
    // harness's own step as its fix, not a passing "advisory" row.
    expect(output(run)).toMatch(
      /warn {2}Your replies are not being recorded: [1-9]\d* steps? or approvals? so far and no message of yours on record/,
    );
    expect(output(run)).not.toContain("Human-turn receipts");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A clone that pulled a teammate's record has their audit shard but none of
  // their heartbeats, which says nothing about its own hooks: one warning that
  // names the machine the work ran on, and no hooks step aimed at this one.
  for (const [name, ownCloneId] of [
    ["a clone with its own AI-DLC record", "c10ne0000b0b\nthis-machine\n"],
    ["a clone that has not written any AI-DLC record yet", null],
  ] as const) {
    test(`${name}: a workflow run only in another clone warns and names that machine`, () => {
      const project = projectWithWorkflowProgress();
      asPulledByAnotherClone(project, "teammate-laptop-0a1b2c3d4e5f.md", ownCloneId);

      const run = runUtility(project, ["doctor", "--verbose"]);
      const text = output(run);
      expect(text).not.toContain("Hooks have never executed");
      const row = doctorRow(text, "was run in another clone");
      expect(row).toContain(
        "warn  This workflow was run in another clone (teammate-laptop); this clone has no hook record for it yet",
      );
      expect(row).toContain(
        "fix: nothing to fix in this clone: its hooks record this workflow once you carry on with it here. " +
          "To check the hooks where it ran, run doctor in that clone",
      );
      expect(row).not.toContain("disableAllHooks");
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }

  test("progress in this clone's own shard keeps the error beside a teammate's shard", () => {
    const project = projectWithWorkflowProgress();
    writeFileSync(
      join(activeAuditDir(project), "teammate-laptop-0a1b2c3d4e5f.md"),
      "# AI-DLC Audit Log\n\n## Stage Start\n**Timestamp**: 2026-01-02T03:04:05Z\n" +
        "**Event**: STAGE_STARTED\n**Stage**: requirements-analysis\n**Agent**: orchestrator\n\n---\n",
      "utf-8",
    );

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status).toBe(1);
    expect(output(run)).toMatch(
      /fail {2}Hooks have never executed although this workflow has progressed [1-9]\d* stages?/,
    );
    expect(output(run)).not.toContain("was run in another clone");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A brand-new piece of work: the opening message arrives before the work
  // exists, so the hook saves it in the message store and writes no HUMAN_TURN
  // row, and the initialization stages log their rows in the same turn. That
  // is not "replies not recorded": a stored message of the person's means the
  // hook did record them. With no stored message at all, the warning stands.
  test("a fresh workflow whose opening message is on record is not told its replies are unrecorded", () => {
    const project = projectWithWorkflowProgress();
    writeHeartbeat(project, new Date().toISOString());
    saveMessage(project, {
      session: "fresh-session", at: new Date().toISOString(), source: "prompt",
      text: "/aidlc build a small tool", picker: null, words: "build a small tool", settings: [],
      route: { scope: null, newIntent: false, skip: [], add: [], projectType: null },
    });
    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(output(run)).not.toContain("Your replies are not being recorded");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a workflow with stage rows, no human turn and no stored message still warns", () => {
    const project = projectWithWorkflowProgress();
    writeHeartbeat(project, new Date().toISOString());
    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(output(run)).toMatch(/warn {2}Your replies are not being recorded: [1-9]\d* steps? or approvals? so far/);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A record created before heartbeats moved under .aidlc-engine/ keeps them at
  // the legacy path until the next hook fires. The relocated stores that
  // already shipped (sensors, summary authorization, source review) read the
  // legacy name until the new one exists; heartbeats did not, so doctor read an
  // absent directory as "the hooks never ran" on every upgraded project whose
  // workflow was still in flight.
  test("heartbeats written before the engine-dir move are still read", () => {
    const project = projectWithWorkflowProgress();
    const intentsDir = join(project, "aidlc", "spaces", "default", "intents");
    const active = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
    const legacyHealth = join(intentsDir, active, ".aidlc-hooks-health");
    mkdirSync(legacyHealth, { recursive: true });
    writeFileSync(
      join(legacyHealth, "write-audit-log.last"),
      isoSecond(newestStageOrGateTimestamp(project)),
      "utf-8",
    );

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(output(run)).not.toContain("Hooks have never executed");
    expect(output(run)).toMatch(/ok {4}Hooks last fired: write-audit-log /);

    // The new location wins as soon as it exists: the legacy path is a read
    // fallback, not a merge.
    const currentHealth = activeHealthDir(project);
    mkdirSync(currentHealth, { recursive: true });
    writeFileSync(
      join(currentHealth, "session-start.last"),
      isoSecond(newestStageOrGateTimestamp(project)),
      "utf-8",
    );
    const afterMove = runUtility(project, ["doctor", "--verbose"]);
    expect(output(afterMove)).toMatch(/ok {4}Hooks last fired: session-start /);
    expect(output(afterMove)).not.toMatch(/Hooks last fired:[^\n]*write-audit-log/);
    expect(output(afterMove)).not.toContain("Hooks have never executed");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("allowManagedHooksOnly=true fails with the administrator step and no switch-off", () => {
    const project = freshProject();
    writeManagedSettings(project, { allowManagedHooksOnly: true });

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status).toBe(1);
    expect(output(run)).toContain(
      "fail  Claude managed hook policy: allowManagedHooksOnly=true",
    );
    expect(output(run)).toContain(
      "Your organization's Claude Code settings block this project's hooks. Ask your Claude Code administrator to allow project hooks.",
    );
    expect(output(run)).not.toContain("AIDLC_SKIP_");
  });

  test("managed settings fragments merge alphabetically and a later false clears the finding", () => {
    const project = freshProject();
    writeManagedSettings(
      project,
      { allowManagedHooksOnly: true },
      "managed-settings.d/10-restrict.json",
    );
    writeManagedSettings(
      project,
      { allowManagedHooksOnly: false },
      "managed-settings.d/20-release.json",
    );

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(output(run)).not.toContain("Claude managed hook policy");
  });

  test("managed-settings.d participates in disableAllHooks without changing managed precedence", () => {
    const project = freshProject();
    writeManagedSettings(project, { disableAllHooks: true });
    writeManagedSettings(
      project,
      { disableAllHooks: false, allowManagedHooksOnly: true },
      "managed-settings.d/10-policy.json",
    );

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status).toBe(1);
    expect(output(run)).toContain(
      "ok    Hooks enabled (resolved disableAllHooks is not true)",
    );
    expect(output(run)).toContain(
      "fail  Claude managed hook policy: allowManagedHooksOnly=true",
    );
  });

  test("absent/false policy emits no finding, and a non-Claude harness never probes it", () => {
    const absentProject = freshProject();
    expect(output(runUtility(absentProject, ["doctor", "--verbose"]))).not.toContain(
      "Claude managed hook policy",
    );

    const falseProject = freshProject();
    writeManagedSettings(falseProject, { allowManagedHooksOnly: false });
    expect(output(runUtility(falseProject, ["doctor", "--verbose"]))).not.toContain(
      "Claude managed hook policy",
    );

    const otherHarnessProject = freshProject();
    writeManagedSettings(otherHarnessProject, {
      allowManagedHooksOnly: true,
      disableAllHooks: true,
    });
    const otherHarnessOutput = output(
      runUtility(otherHarnessProject, ["doctor", "--verbose"], {
        AIDLC_HARNESS_NAME: "codex",
      }),
    );
    expect(otherHarnessOutput).not.toContain("Claude managed hook policy");
    expect(otherHarnessOutput).not.toContain("Hooks DISABLED");
    expect(otherHarnessOutput).not.toContain("Hooks enabled");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("stale heartbeats fail when workflow progress is more than five minutes newer", () => {
    const project = projectWithWorkflowProgress();
    const heartbeat = "2000-01-01T00:00:00Z";
    writeHeartbeat(project, heartbeat);

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status).toBe(1);
    expect(output(run)).toContain(`fail  Hooks last fired ${heartbeat}, but the workflow last advanced `);
    expect(output(run)).toContain('Set "disableAllHooks": false in this project\'s .claude/settings.local.json');
    expect(output(run)).not.toContain("AIDLC_SKIP_");
  });

  test("four-minute heartbeat lag stays within the same-turn slack", () => {
    const project = projectWithWorkflowProgress();
    const latestAdvance = newestStageOrGateTimestamp(project);
    const heartbeat = isoSecond(latestAdvance - 4 * 60 * 1000);
    writeHeartbeat(project, heartbeat);

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status, output(run)).toBe(0);
    expect(output(run)).toContain(
      `ok    Hooks last fired: write-audit-log ${heartbeat}`,
    );
  });

  test("unparseable heartbeat content is visible but does not fail doctor", () => {
    const project = projectWithWorkflowProgress();
    writeHeartbeat(project, "not-a-timestamp");

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status, output(run)).toBe(0);
    expect(output(run)).toContain(
      "ok    Hooks last fired: write-audit-log not-a-timestamp",
    );
  });

  test("a fresh heartbeat keeps the existing passing label", () => {
    const project = projectWithWorkflowProgress();
    const latestAdvance = newestStageOrGateTimestamp(project);
    const heartbeat = isoSecond(latestAdvance + 1_000);
    writeHeartbeat(project, heartbeat);

    const run = runUtility(project, ["doctor", "--verbose"]);
    expect(run.status, output(run)).toBe(0);
    expect(output(run)).toContain(
      `ok    Hooks last fired: write-audit-log ${heartbeat}`,
    );
  });
});
