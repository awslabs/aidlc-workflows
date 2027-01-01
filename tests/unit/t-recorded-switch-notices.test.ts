// covers: function:switchesOff, function:switchOffLine, function:switchesOffLines, function:switchOffNotices
// covers: function:recordSwitchChange, function:clearSwitchCommand, function:backOnInstruction, function:backOnInstructions
// covers: hook:aidlc-session-start, function:withAgentNotes
// covers: function:PERSON_CHECK_SWITCHES, function:PERSON_CHECK_SWITCH_LABELS
// covers: function:killSwitchSource, function:isKillSwitchSource
//
// A recorded switch that takes a check away from the person counts the moment
// it is recorded, however it got there: asked for in the chat, typed in a
// terminal, written into the settings file, or recorded before this release.
// The engine never refuses or re-asks it. What the person gets is to hear it,
// in plain words, on the channels every harness shows: which check is off,
// since when, how it was set, and the one phrase that turns it back on. The
// engine's next directive says it once per change; every session start says it
// while it stays off; `config flags --show` and the doctor Flags row always do.
// Whether the command named the message the person asked in decides only the
// words.

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createOrchestrationTestProject,
  REPO_ROOT,
  runOrchestrateNext,
  seedStateFile,
} from "../harness/fixtures.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { flagsDoctorCheck } from "../../dist/claude/.claude/tools/aidlc-config-diagnostics.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { ranFromProject } from "../../dist/claude/.claude/tools/aidlc-locks.ts";
import {
  auditBlockField,
  personsWordsText,
  readAuditShardEvents,
  resolveProjectFlag,
  STOP_HOOK_PROBE_ENV,
  stateFilePath,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  clearSwitchCommand,
  markSwitchOffNoticesSaid,
  type SwitchOff,
  switchesOff,
  switchesOffLines,
  switchOffLine,
  switchOffNotices,
} from "../../dist/claude/.claude/tools/aidlc-recorded-switches.ts";
import {
  invalidateSettingsCache,
  PERSON_CHECK_SWITCH_LABELS,
  PERSON_CHECK_SWITCHES,
  RECORDABLE_PROJECT_BYPASSES,
  settingPurpose,
} from "../../dist/claude/.claude/tools/aidlc-settings.ts";

setDefaultTimeout(120_000);

const BUN = process.execPath;
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const SESSION = "01995000-7a11-7000-8000-0000000051c0";
const NAME = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
const ASKED = "turn the review freeze check off for this project";
const FREEZE = "The review freeze check (it stops edits to work you already approved)";
const OFF = `${FREEZE} is off for this project since `;
const FROM_CHAT = `because you said: "${ASKED}"`;
// A line the engine cannot source never claims where the switch came from.
const NOT_FROM_CHAT = "your chat";
// The way back, in its three forms: the offer AI-DLC makes in a chat, the way
// back stated after the person turned it off themselves, and the command named
// where nobody is listening (`--show`, a doctor fix line).
const OFFER = "Do you want it back on?";
const KEPT = "You can turn it back on any time.";
const UNDO = "To turn it back on: ";

// Nothing in the environment decides these switches here: the settings files
// do. The machine layer is a scratch install root.
let machine = "";
let installRoot = "";
const priorInstallRoot = process.env.AIDLC_INSTALL_ROOT;
beforeAll(() => {
  machine = mkdtempSync(join(tmpdir(), "aidlc-switch-notices-machine-"));
  installRoot = join(machine, "share", "aidlc");
  process.env.AIDLC_INSTALL_ROOT = installRoot;
});
afterAll(() => {
  if (priorInstallRoot === undefined) delete process.env.AIDLC_INSTALL_ROOT;
  else process.env.AIDLC_INSTALL_ROOT = priorInstallRoot;
  rmSync(machine, { recursive: true, force: true });
});

function quietEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_INSTALL_ROOT: installRoot,
    AIDLC_BIN_DIR: join(machine, "bin"),
    AIDLC_UNATTENDED: "0",
    // The engine prints clock times in its own zone. bun test runs in UTC while
    // a child would take the machine's, so it gets this process's zone.
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...extra,
  };
  for (const name of RECORDABLE_PROJECT_BYPASSES) {
    if (!Object.hasOwn(extra, name)) delete env[name];
  }
  for (const key of ["AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE", STOP_HOOK_PROBE_ENV]) {
    if (!Object.hasOwn(extra, key)) delete env[key];
  }
  return env;
}
const NONE: NodeJS.ProcessEnv = {};

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  invalidateSettingsCache();
});

// A workflow in progress, so the human-turn hook records the person's turns.
function project(): string {
  const proj = createOrchestrationTestProject();
  created.push(proj);
  seedStateFile(proj, "state-mid-ideation.md");
  return proj;
}

// The same, with the Claude tree installed, so `config flags --local` has a
// project to record into while the work runs.
function installedProject(): string {
  const proj = project();
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
  return proj;
}

function dispatch(proj: string, args: string[], input?: string, extra: Record<string, string | undefined> = {}) {
  const result = spawnSync(BUN, [DISPATCHER, ...args], {
    cwd: proj,
    ...(input === undefined ? {} : { input }),
    env: quietEnv({ CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, ...extra }),
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function says(proj: string, prompt: string): void {
  const result = dispatch(
    proj,
    ["engine", "hook", "record-human-turn"],
    JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    { AIDLC_SESSION_OVERRIDE: SESSION },
  );
  expect(result.status, result.stderr).toBe(0);
}

// The person's own shell: both ends a terminal, no chat bound to it, and none of
// the marks an agent's host puts on the commands it runs (the runner's own
// environment may carry its host's), as commandAtPersonsTerminal reads it.
function ownTerminal(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { AIDLC_TEST_CONFIG_TTY: "1", TERM_PROGRAM: undefined };
  for (const key of Object.keys(process.env)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) env[key] = undefined;
  }
  return env;
}

function flags(proj: string, ...args: string[]) {
  const result = dispatch(proj, ["config", "flags", "--project-dir", proj, ...args]);
  invalidateSettingsCache();
  return result;
}

// The agent's command from the chat, naming the message the person asked in.
function flagsAsked(proj: string, ...args: string[]) {
  const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const id = turn === undefined ? null : auditBlockField(turn.block, "Message Id");
  expect(id).not.toBeNull();
  const result = dispatch(proj, ["config", "flags", "--project-dir", proj, ...args, "--message", id as string], undefined, {
    AIDLC_SESSION_OVERRIDE: SESSION,
  });
  invalidateSettingsCache();
  return result;
}


function notices(proj: string, extra: Record<string, string | undefined> = {}): string[] {
  const result = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: quietEnv(extra) });
  expect(result.status, result.out).toBe(0);
  expect(result.directive, result.out).not.toBeNull();
  return ((result.directive as { change_notices?: string[] }).change_notices ?? [])
    .filter((line) => line.includes(" is off for this project "));
}

function sessionStart(proj: string): string {
  const result = dispatch(
    proj,
    ["engine", "hook", "session-start"],
    JSON.stringify({ hook_event_name: "SessionStart", session_id: SESSION, source: "startup", cwd: proj }),
  );
  expect(result.status, result.stderr).toBe(0);
  return (JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as { additionalContext?: string })
    .additionalContext ?? "";
}

function writeLocal(proj: string, bypasses: string[]): string {
  const path = join(proj, "aidlc.settings.local.json");
  writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses } }, null, 2)}\n`);
  invalidateSettingsCache();
  return path;
}

const recordFile = (proj: string) => join(proj, "aidlc", ".aidlc-engine", "sessions", "recorded-switches.json");

describe("a check switched off for the project is always said, never refused", () => {
  test("asked for in the chat: off at once, and the person hears their own words", () => {
    const proj = installedProject();
    says(proj, ASKED);
    const kept = listMessages(proj).at(-1)?.words ?? null;
    expect(kept && personsWordsText(kept)).toBe(ASKED);

    const recorded = flagsAsked(proj, "--bypass", NAME, "--local", "--yes");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    expect(recorded.stdout).toContain(OFF);
    expect(recorded.stdout).toContain(FROM_CHAT);
    expect(recorded.stdout).toContain(KEPT);
    // Their own act a moment ago: nothing asks them about it again.
    expect(recorded.stdout).not.toContain(OFFER);
    expect(resolveProjectFlag(NAME, NONE, proj)).toBe("1");

    const first = notices(proj);
    expect(first).toHaveLength(1);
    expect(first[0]).toStartWith(OFF);
    expect(first[0]).toContain(FROM_CHAT);
    expect(notices(proj)).toEqual([]);

    // Every chat that starts while it stays off opens with it.
    for (let start = 0; start < 2; start++) {
      const context = sessionStart(proj);
      expect(context).toContain("CHECKS SWITCHED OFF");
      expect(context).toContain(FROM_CHAT);
    }

    // --show and doctor always name it; a warning never fails doctor. Neither has
    // anyone to answer a question, so each names the one command instead.
    const show = flags(proj, "--show");
    expect(show.stdout).toContain(FROM_CHAT);
    expect(show.stdout).toContain(UNDO);
    expect(show.stdout).not.toContain(OFFER);
    const shown = JSON.parse(flags(proj, "--show", "--json").stdout) as { data: { switches: string[] } };
    expect(shown.data.switches).toHaveLength(1);
    expect(shown.data.switches[0]).toContain(FROM_CHAT);
    expect(shown.data.switches[0]).not.toContain("--project-dir");
    // Printed from somewhere else, the way back names the project.
    expect(switchesOffLines(proj, NONE, "command")[0])
      .toContain(`--clear-bypass ${NAME} --yes --project-dir ${proj}`);
    const row = flagsDoctorCheck(proj, ".claude", switchesOffLines(proj, NONE, "command"));
    expect(row).toMatchObject({ pass: false, severity: "warn", label: "Flags: 1 check switched off" });
    expect(row.fix).toContain(FROM_CHAT);
    expect(row.fix).toContain(UNDO);

    // Turning it back on needs nothing, and says so in one line.
    const cleared = flags(proj, "--clear-bypass", NAME, "--local", "--yes");
    expect(cleared.status, cleared.stdout + cleared.stderr).toBe(0);
    expect(cleared.stdout).toContain("The review freeze check is on again for this project.");
    expect(resolveProjectFlag(NAME, NONE, proj)).toBeUndefined();
    expect(notices(proj)).toEqual([]);
    expect(sessionStart(proj)).not.toContain("CHECKS SWITCHED OFF");
    expect(switchesOffLines(proj, NONE)).toEqual([]);
  });

  test("a long message is kept only as far as the line can quote it", () => {
    const proj = installedProject();
    const long = `turn the review freeze check off ${"and keep going ".repeat(40)}`;
    says(proj, long);
    const recorded = flagsAsked(proj, "--bypass", NAME, "--local", "--yes");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    expect(recorded.stdout).toMatch(/because you said: "turn the review freeze check off and keep going [^"]*\.\.\."/);
    const [entry] = JSON.parse(readFileSync(recordFile(proj), "utf-8")).switches as Array<{ words: string }>;
    expect(entry.words.length).toBe(201);
  });

  test("set with nobody in the chat: off at once, and said without claiming where it came from", () => {
    const proj = installedProject();
    const recorded = flags(proj, "--bypass", NAME, "--local", "--yes");
    expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
    expect(recorded.stdout).not.toContain(NOT_FROM_CHAT);
    expect(resolveProjectFlag(NAME, NONE, proj)).toBe("1");
    const said = notices(proj);
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain(NOT_FROM_CHAT);
  });

  test("an unattended run does not turn a check off for the project, and still turns one back on", () => {
    const proj = installedProject();
    says(proj, ASKED);
    const unattended = { AIDLC_UNATTENDED: "1" };
    const refused = dispatch(proj, ["config", "flags", "--project-dir", proj, "--bypass", NAME, "--local", "--yes"], undefined, unattended);
    invalidateSettingsCache();
    expect(refused.status).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain("An unattended run does not turn a check off");
    expect(resolveProjectFlag(NAME, NONE, proj)).toBeUndefined();
    writeLocal(proj, [NAME]);
    const cleared = dispatch(proj, ["config", "flags", "--project-dir", proj, "--clear-bypass", NAME, "--yes"], undefined, unattended);
    invalidateSettingsCache();
    expect(cleared.status, cleared.stdout + cleared.stderr).toBe(0);
    expect(resolveProjectFlag(NAME, NONE, proj)).toBeUndefined();
  });

  test("a line written into the file, or kept from before this release, counts and is said once", () => {
    const proj = project();
    const path = writeLocal(proj, [NAME]);
    const then = new Date();
    then.setHours(9, 5, 0, 0);
    utimesSync(path, then, then);
    invalidateSettingsCache();
    expect(resolveProjectFlag(NAME, NONE, proj)).toBe("1");

    // A read-only probe sees it but leaves it unsaid.
    expect(notices(proj, { [STOP_HOOK_PROBE_ENV]: "1" })).toHaveLength(1);
    expect(existsSync(recordFile(proj))).toBe(false);

    const said = notices(proj);
    expect(said).toEqual([`${OFF}09:05. ${OFFER}`]);
    expect(notices(proj)).toEqual([]);
    expect(sessionStart(proj)).toContain(`${OFF}09:05.`);
  });

  test("turned back on while something else still keeps it off, the command says what does", () => {
    const proj = installedProject();
    expect(flags(proj, "--bypass", NAME, "--local", "--yes").status).toBe(0);
    const underEnv = dispatch(proj, ["config", "flags", "--project-dir", proj, "--clear-bypass", NAME, "--local", "--yes"], undefined, {
      [NAME]: "1",
    });
    invalidateSettingsCache();
    expect(underEnv.status, underEnv.stdout + underEnv.stderr).toBe(0);
    expect(underEnv.stdout).toContain(`${FREEZE} is still off: ${NAME}=1 is set in the environment`);
    expect(underEnv.stdout).not.toContain("is on again");

    // The shared project file still records it: a clear aimed at the local
    // file says so once (config's own line), not twice.
    expect(flags(proj, "--bypass", NAME, "--project", "--yes").status).toBe(0);
    expect(flags(proj, "--bypass", NAME, "--local", "--yes").status).toBe(0);
    const local = flags(proj, "--clear-bypass", NAME, "--local", "--yes");
    expect(local.status, local.stdout + local.stderr).toBe(0);
    expect(local.stdout).toContain(`${FREEZE} is still off: the switch is recorded in aidlc.settings.json.`);
    expect(local.stdout.split(`${FREEZE} is still off`)).toHaveLength(2);
    expect(local.stdout).not.toContain("is on again");
    expect(resolveProjectFlag(NAME, NONE, proj)).toBe("1");

    // The way back the notice names, typed at the person's own terminal, clears
    // every file that records it.
    expect(flags(proj, "--bypass", NAME, "--local", "--yes").status).toBe(0);
    const wayBack = clearSwitchCommand(NAME);
    const back = dispatch(
      proj,
      ["config", "flags", "--project-dir", proj, ...wayBack.slice(wayBack.indexOf(" config flags ") + " config flags ".length).split(" ")],
      undefined,
      ownTerminal(),
    );
    invalidateSettingsCache();
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain("The review freeze check is on again for this project.");
    expect(back.stdout.match(/is on again/g)).toHaveLength(1);
    expect(resolveProjectFlag(NAME, NONE, proj)).toBeUndefined();
  });

  test("config get names a recorded switch by its file, and a clear says when this work still keeps it off", () => {
    const proj = installedProject();
    expect(flags(proj, "--bypass", NAME, "--local", "--yes").status).toBe(0);
    const got = dispatch(proj, ["engine", "config", "get", "guard.review-freeze"]);
    expect(got.stdout.trim(), got.stderr).toBe(`off (${NAME} in aidlc.settings.local.json)`);
    // This piece of work runs with Guard Policy off, which keeps the check off on its own.
    const state = stateFilePath(proj);
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"));
    const cleared = flags(proj, "--clear-bypass", NAME, "--yes");
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stdout).toContain(
      `${FREEZE} switch is cleared for this project, but it stays off for this piece of work: ` +
        "guard policy off (set by you). Do you want it on for this piece of work too?",
    );
    expect(cleared.stdout).not.toContain("is on again");
  });

  test("a recorded plan approval switch is named by its file, and a strict memory lock makes the clear say it is on", () => {
    const proj = installedProject();
    const PLAN = "AIDLC_DISABLE_PLAN_APPROVAL_GUARD";
    expect(flags(proj, "--bypass", PLAN, "--local", "--yes").status).toBe(0);
    const got = dispatch(proj, ["engine", "config", "get", "plan-approval"]);
    expect(got.stdout.trim(), got.stderr).toBe(`off (from ${PLAN} in aidlc.settings.local.json)`);
    // The work says plan approval off, but Guard Policy strict in memory keeps it on.
    const state = stateFilePath(proj);
    writeFileSync(state, `${readFileSync(state, "utf-8").trimEnd()}\n- **Plan Approval**: off (set by you)\n`);
    const memory = join(proj, "aidlc", "spaces", "default", "memory");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "project.md"), "# Project\n\n## Guard Policy\n\nMode: strict\n");
    const cleared = flags(proj, "--clear-bypass", PLAN, "--yes");
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stdout).toContain("The plan approval check is on again for this project.");
    expect(cleared.stdout).not.toContain("stays off for this piece of work");
  });

  test("off, on, and off again by editing the file is two changes, each said once", () => {
    const proj = project();
    writeLocal(proj, [NAME]);
    expect(notices(proj)).toHaveLength(1);
    expect(notices(proj)).toEqual([]);
    writeLocal(proj, []);
    expect(notices(proj)).toEqual([]);
    expect(JSON.parse(readFileSync(recordFile(proj), "utf-8")).switches).toEqual([]);
    writeLocal(proj, [NAME]);
    expect(notices(proj)).toHaveLength(1);
  });

  test("switches that take no decision from the person, and ones the environment decides, stay quiet", () => {
    const proj = project();
    writeLocal(proj, [
      "AIDLC_DISABLE_COLLABORATORS", "AIDLC_DISABLE_LEARNINGS", "AIDLC_DISABLE_SENSORS", "AIDLC_DISABLE_USAGE_TRACKING",
    ]);
    expect(switchesOffLines(proj, NONE)).toEqual([]);
    writeLocal(proj, [NAME]);
    expect(switchesOffLines(proj, { [NAME]: "1" })).toEqual([]);
    expect(switchesOffLines(proj, { [NAME]: "0" })).toEqual([]);
    expect(switchesOffLines(proj, NONE)).toHaveLength(1);
    expect(PERSON_CHECK_SWITCHES).toHaveLength(9);
    // Every check the person reads about says, in a few plain words, what it does
    // for them: a name on its own tells someone who has not met it nothing.
    for (const name of PERSON_CHECK_SWITCHES) {
      expect(settingPurpose(PERSON_CHECK_SWITCH_LABELS[name] ?? name), name).not.toBe("");
    }
    expect(RECORDABLE_PROJECT_BYPASSES.filter((name) => PERSON_CHECK_SWITCH_LABELS[name] === undefined).sort())
      .toEqual([
        "AIDLC_DISABLE_COLLABORATORS", "AIDLC_DISABLE_LEARNINGS", "AIDLC_DISABLE_SENSORS", "AIDLC_DISABLE_USAGE_TRACKING",
      ]);
  });

  test("a damaged record changes only the words, never whether the switch counts", () => {
    const proj = project();
    writeLocal(proj, [NAME]);
    mkdirSync(join(proj, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
    writeFileSync(recordFile(proj), "{ not json");
    expect(resolveProjectFlag(NAME, NONE, proj)).toBe("1");
    expect(switchesOffLines(proj, NONE)[0]).not.toContain(NOT_FROM_CHAT);
    expect(switchOffNotices(proj, NONE)).toHaveLength(1);
    markSwitchOffNoticesSaid(proj, NONE);
    expect(JSON.parse(readFileSync(recordFile(proj), "utf-8")).switches).toHaveLength(1);
    expect(switchOffNotices(proj, NONE)).toEqual([]);
  });

  test("the words: where it applies, the person's own words kept short, and an earlier day", () => {
    const now = new Date(2026, 9, 3, 12, 0, 0);
    const at = (hours: number, day = 3) => new Date(2026, 9, day, hours, 7, 0).toISOString();
    const off = (entry: Partial<NonNullable<SwitchOff["entry"]>>, target: SwitchOff["target"] = "local"): SwitchOff => ({
      name: "AIDLC_DISABLE_PLAN_APPROVAL_GUARD",
      target,
      settingsPath: "/nonexistent",
      entry: { name: "AIDLC_DISABLE_PLAN_APPROVAL_GUARD", target, since: at(10), how: "chat", ...entry },
    });
    const PLAN_APPROVAL = "The plan approval check (it shows you the plan before any code is written)";
    const PLAN_SWITCH = "AIDLC_DISABLE_PLAN_APPROVAL_GUARD";
    expect(switchOffLine(off({ words: 'skip the "plan" stop' }), now)).toBe(
      `${PLAN_APPROVAL} is off for this project since 10:07, because you said: "skip the 'plan' stop". ` +
        OFFER,
    );
    // No words of theirs on record: the line says what is off, since when, and
    // the way back, and claims nothing about where it came from.
    expect(switchOffLine(off({}), now)).toBe(`${PLAN_APPROVAL} is off for this project since 10:07. ${OFFER}`);
    expect(switchOffLine(off({ how: "other", since: at(8, 1) }, "global"), now)).toBe(
      `${PLAN_APPROVAL} is off on this machine since 2026-10-01 08:07. ${OFFER}`,
    );
    // Right after they turned it off, the way back is stated, not put to them as
    // a question about what they just decided; where nobody can answer a
    // question (`--show`, a doctor fix line) the one command is named instead.
    expect(switchOffLine(off({}), now, "statement")).toBe(
      `${PLAN_APPROVAL} is off for this project since 10:07. ${KEPT}`,
    );
    expect(switchOffLine(off({}), now, "command")).toBe(
      `${PLAN_APPROVAL} is off for this project since 10:07. ${UNDO}${clearSwitchCommand(PLAN_SWITCH)}`,
    );
    const long = switchOffLine(off({ words: `${"word ".repeat(80)}\nend` }), now);
    expect(long).toMatch(/because you said: "(?:word ){39}word\.\.\."/);
    expect(clearSwitchCommand(NAME)).toEndWith(`config flags --clear-bypass ${NAME} --yes`);
  });

  test("the shell is in the project when the two folders are one file, whatever their spelling; two folders are two", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-switch-case-"));
    const upper = join(root, "App");
    mkdirSync(upper);
    expect(ranFromProject(upper, upper)).toBe(true);
    // The project reached through a link is the folder the shell is in.
    const linked = join(root, "here");
    symlinkSync(upper, linked, process.platform === "win32" ? "junction" : "dir");
    expect(ranFromProject(upper, linked)).toBe(true);
    // Identity decides, either way, when both sides read: two folders that
    // differ only in letter case on case-sensitive Windows storage are two,
    // where the spelled-out compare would lowercase them into one. Default
    // Windows storage cannot hold such a pair, so the reader is the seam: the
    // same spelling with two identities is two folders, and two spellings
    // with one identity are one, on every platform.
    const lower = join(root, "app");
    let next = 1n;
    const distinct = () => ({ dev: 1n, ino: next++ });
    expect(ranFromProject(upper, upper, distinct)).toBe(false);
    expect(ranFromProject(upper, lower, () => ({ dev: 1n, ino: 7n }))).toBe(true);
    if (!existsSync(lower)) {
      mkdirSync(lower);
      expect(ranFromProject(upper, lower)).toBe(false);
    }
    // A missing identity (a volume that reports none, or a side that cannot be
    // read) leaves it to the spelled-out path.
    expect(ranFromProject(upper, upper, () => ({ dev: 1n, ino: 0n }))).toBe(true);
    expect(ranFromProject(join(root, "gone"), join(root, "gone"))).toBe(true);
    expect(ranFromProject(join(root, "gone"), upper)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("the way back, printed from another folder, names the project so the shell reads it as one path", () => {
    const back = `config flags --clear-bypass ${NAME} --yes`;
    expect(clearSwitchCommand(NAME, process.cwd(), "win32")).toEndWith(back);
    // The project reached through a link is still the folder the shell is in.
    const linked = join(mkdtempSync(join(tmpdir(), "aidlc-switch-link-")), "here");
    symlinkSync(process.cwd(), linked, process.platform === "win32" ? "junction" : "dir");
    expect(clearSwitchCommand(NAME, linked)).toEndWith(back);
    rmSync(dirname(linked), { recursive: true, force: true });
    expect(clearSwitchCommand(NAME, "/work/Jo's app", "linux")).toEndWith(`${back} --project-dir '/work/Jo'"'"'s app'`);
    expect(clearSwitchCommand(NAME, "C:\\Users\\O'Brien\\app", "win32"))
      .toEndWith(`${back} --project-dir 'C:\\Users\\O''Brien\\app'`);
    // cmd.exe, which runs native Windows aidlc, would split or expand these.
    for (const dir of ["C:\\R&D\\app", "C:\\work\\%USERNAME%\\app", "C:\\a^b\\app"]) {
      const shown = clearSwitchCommand(NAME, dir, "win32");
      expect(shown).toEndWith(`${back}, run from the project's folder`);
      expect(shown).not.toContain(dir);
    }
  });
});

// The person heard the check is off "for this project", so "turn it back on for
// this project" built into `--project` (the shared file) found nothing to clear,
// and one chat stopped to ask them again (nightly t-journey-check-off-on.sdk, 4
// of 4 legs). The agent is handed the one command that turns the check back on
// from a chat, beside the line it says, and the line stays as it is.
const BACK_ON = `config flags --clear-bypass ${NAME} --yes`;
const BACK_ON_RUN = /run exactly this command: (.+? config flags --clear-bypass \S+ --yes), and say what it prints in place of that line\./;

describe("turning a check back on from the chat: the agent is handed the command, the person keeps their line", () => {
  test("a new chat: the command follows the lines, and run from the chat it turns the check back on", () => {
    const proj = installedProject();
    says(proj, ASKED);
    expect(flagsAsked(proj, "--bypass", NAME, "--local", "--yes").status).toBe(0);
    const context = sessionStart(proj);
    const block = context.slice(context.indexOf("CHECKS SWITCHED OFF")).split("\n");
    expect(block[0]).toContain('say each "- " line to the user once, word for word');
    // A chat that opens with the request has made the line untrue (live: 3 of
    // 3 read it out after the check was on again, until the header said so).
    expect(block[0]).toContain("unless that reply turns its check back on: then say what the command printed instead.");
    // The lines it says are the "- " lines right under the header; the
    // instruction is the line after them.
    const said = block.slice(1, block.findIndex((line, at) => at > 0 && !line.startsWith("- ")));
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith(`- ${OFF}`);
    expect(said[0]).toContain(FROM_CHAT);
    expect(said[0]).toEndWith(OFFER);
    expect(said[0]).not.toContain("--clear-bypass");
    const instruction = block[1 + said.length];
    expect(instruction, context).toStartWith("If the person wants the review freeze check back on for this project");
    expect(instruction).not.toMatch(/ --(?:project|local|global)\b(?!-dir)/);
    const command = BACK_ON_RUN.exec(instruction)?.[1] ?? "";
    expect(command).toEndWith(BACK_ON);

    const back = flags(proj, ...command.slice(command.indexOf(" config flags ") + " config flags ".length).split(" "));
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout).toContain("The review freeze check is on again for this project.");
    expect(resolveProjectFlag(NAME, NONE, proj)).toBeUndefined();
    expect(sessionStart(proj)).not.toContain("CHECKS SWITCHED OFF");
  });

  test("kept off by the project's shared file: the line offers nothing, so no command is handed", () => {
    const proj = installedProject();
    expect(flags(proj, "--bypass", NAME, "--project", "--yes").status).toBe(0);
    const context = sessionStart(proj);
    expect(context).toContain(OFF);
    expect(context).toContain("Changing that file changes it.");
    expect(context).not.toContain(OFFER);
    expect(context).not.toContain("--clear-bypass");
  });

  test("the engine's next step: the same command rides its note, once, beside the unchanged line", () => {
    const proj = project();
    writeLocal(proj, [NAME]);
    const first = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: quietEnv() });
    expect(first.status, first.out).toBe(0);
    const step = first.directive as { change_notices?: string[]; change_notices_note?: string };
    const line = (step.change_notices ?? []).find((notice) => notice.startsWith(OFF)) ?? "";
    expect(line, first.out).toEndWith(OFFER);
    expect(line).not.toContain("--clear-bypass");
    expect(step.change_notices_note).toStartWith("Say each notice listed beside this note to the person once, as written");
    expect(BACK_ON_RUN.exec(step.change_notices_note ?? "")?.[1]).toEndWith(BACK_ON);

    const second = runOrchestrateNext(ORCHESTRATE, proj, [], { cwd: proj, env: quietEnv() });
    expect(second.status, second.out).toBe(0);
    expect((second.directive as { change_notices_note?: string }).change_notices_note ?? "").not.toContain("--clear-bypass");
  });
});

// The directive and session start are the channels each harness shows: the
// engine's own output, and the context its session-start adapter returns.
describe("the line reaches the person on every harness", () => {
  const HARNESSES = [
    { name: "claude", dir: ".claude", adapter: null },
    { name: "copilot", dir: ".aidlc", adapter: "aidlc-copilot-adapter.ts" },
    { name: "kiro", dir: ".kiro", adapter: "aidlc-kiro-adapter.ts" },
    { name: "codex", dir: ".codex", adapter: "aidlc-codex-adapter.ts" },
  ] as const;

  for (const harness of HARNESSES) {
    test(`${harness.name}: the next directive and session start both carry it`, () => {
      const proj = project();
      cpSync(join(REPO_ROOT, "dist", harness.name, harness.dir), join(proj, harness.dir), { recursive: true });
      writeLocal(proj, [NAME]);
      const engine = join(proj, harness.dir, "tools", "aidlc-orchestrate.ts");
      const next = runOrchestrateNext(engine, proj, [], { cwd: proj, env: quietEnv() });
      expect(next.status, next.out).toBe(0);
      const carried = (next.directive as { change_notices?: string[] } | null)?.change_notices ?? [];
      expect(carried.some((line) => line.startsWith(OFF) && !line.includes(NOT_FROM_CHAT)), next.out).toBe(true);

      const payload = JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: SESSION,
        sessionId: SESSION,
        source: "startup",
        cwd: proj,
      });
      const hook = harness.adapter === null
        ? [join(proj, harness.dir, "hooks", "aidlc-session-start.ts")]
        : [join(proj, harness.dir, "hooks", harness.adapter), "session-start"];
      const started = spawnSync(BUN, hook, {
        cwd: proj,
        input: payload,
        env: quietEnv({ CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj }),
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(started.status, started.stderr).toBe(0);
      expect(started.stdout, started.stderr).toContain(OFF);
      expect(started.stdout).not.toContain(NOT_FROM_CHAT);
      // The way back for a yes, spelled for this harness's own tools.
      expect(started.stdout).toContain(`${harness.dir}/tools/aidlc.ts ${BACK_ON}`);
      expect((next.directive as { change_notices_note?: string }).change_notices_note ?? "")
        .toContain(`${harness.dir}/tools/aidlc.ts ${BACK_ON}`);
    });
  }
});

test("the shared list and the labels agree", () => {
  for (const name of PERSON_CHECK_SWITCHES) {
    expect(PERSON_CHECK_SWITCH_LABELS[name], name).toBeString();
  }
  const empty = mkdtempSync(join(tmpdir(), "aidlc-no-settings-"));
  created.push(empty);
  expect(switchesOff(empty, NONE)).toEqual([]);
});
