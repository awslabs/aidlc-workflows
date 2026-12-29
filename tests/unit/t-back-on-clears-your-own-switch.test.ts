// covers: function:applyIntentSettings
//
// The person asks in chat to turn a check back on while a settings file keeps
// it off. Their own aidlc.settings.local.json entry is cleared and, when
// nothing else keeps it off, one line says so, so the work goes on with the
// check on and nothing is asked. The project's shared file and the machine's
// are not changed from this request: one line names the file and that
// changing it changes it. Sensors and learnings read the same, instead of a
// line that says on while the file keeps them off.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { listMessages } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { cleanupTestProject, createTestProject, FIXTURES_DIR, REPO_ROOT, runOrchestrateNext, seededStateFile } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SESSION = "01995000-7a11-7000-8000-00000000e5e5";
const PLAN = "the plan approval check (it shows you the plan before any code is written)";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) {
    if (dir.includes("aidlc-test-")) cleanupTestProject(dir);
    else rmSync(dir, { recursive: true, force: true });
  }
});

function workspace(open = true) {
  const proj = createTestProject();
  made.push(proj);
  // The machine's settings live in a home of the test's own, outside the project.
  const home = mkdtempSync(join(tmpdir(), "back-on-clears-home-"));
  made.push(home);
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
  cpSync(join(REPO_ROOT, "dist", "claude", "aidlc"), join(proj, "aidlc"), { recursive: true });
  if (open) writeFileSync(seededStateFile(proj), readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    AIDLC_INSTALL_ROOT: join(home, "machine"),
    AIDLC_BIN_DIR: join(home, "machine", "bin"),
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_SESSION_OVERRIDE: SESSION,
  };
  // No agent host's mark from the shell that runs the suite, and no switch
  // from it either: a variable of the switch's name decides over the files.
  for (const key of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|TERM_PROGRAM$|AIDLC_PROJECT_DIR$)/.test(key)) delete env[key];
    if (/^AIDLC_(DISABLE_PLAN_APPROVAL_GUARD|DISABLE_SUMMARY_CONFIRMATION|DISABLE_REVIEW_FREEZE_HOOK|DISABLE_SENSORS|DISABLE_LEARNINGS|DISABLE_COLLABORATORS|DISABLE_USAGE_TRACKING)$/.test(key)) {
      delete env[key];
    }
  }
  const tool = join(proj, ".claude", "tools", "aidlc.ts");
  const spawn = (args: string[], stdin?: string, extra: Record<string, string | undefined> = {}) =>
    Bun.spawnSync([process.execPath, tool, ...args], {
      cwd: proj,
      env: { ...env, ...extra },
      ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
  const run = (args: string[], extra: Record<string, string | undefined> = {}): string => {
    const r = spawn(args, undefined, extra);
    expect(r.exitCode, `${args.join(" ")}: ${r.stdout}${r.stderr}`).toBe(0);
    return r.stdout.toString().trim();
  };
  // The person types `words` in the chat; the id of the message the hook kept
  // is what a setter names (--message) for what they asked. With work open the
  // turn row names it; with none open there is no row, and it is the one
  // message record the hook added.
  const said = (words: string): string => {
    const turns = () => readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN");
    const rowsBefore = turns().length;
    const before = new Set(listMessages(proj).map((message) => message.id));
    const r = spawn(["engine", "hook", "record-human-turn"], JSON.stringify({
      hook_event_name: "UserPromptSubmit", cwd: proj, session_id: SESSION, prompt: words,
    }));
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const after = turns();
    const added = listMessages(proj).filter((message) => !before.has(message.id)).map((message) => message.id);
    const id = after.length > rowsBefore ? auditBlockField(after.at(-1)!.block, "Message Id") : added.length === 1 ? added[0] : null;
    expect(id).not.toBeNull();
    return id as string;
  };
  const off = (name: string, place: "local" | "project" | "global"): void => {
    const id = said("turn it off");
    run(["config", "flags", "--bypass", name, `--${place}`, "--yes", "--message", id]);
  };
  // The person asks in chat; the agent runs the setter naming their message.
  const backOn = (key: string, words: string, extra: Record<string, string | undefined> = {}): string => {
    const id = said(words);
    return run(["engine", "config", "set", key, "on", "--message", id], extra);
  };
  const file = (place: "local" | "project" | "global"): string =>
    place === "local" ? join(proj, "aidlc.settings.local.json")
      : place === "project" ? join(proj, "aidlc.settings.json")
      : join(home, "machine", "aidlc.settings.json");
  const recorded = (place: "local" | "project" | "global"): string[] =>
    existsSync(file(place))
      ? (JSON.parse(readFileSync(file(place), "utf-8")) as { flags?: { bypasses?: string[] } }).flags?.bypasses ?? []
      : [];
  const stage = (): Record<string, unknown> | null =>
    runOrchestrateNext(join(proj, ".claude", "tools", "aidlc-orchestrate.ts"), proj, [], { cwd: proj, env }).directive;
  const typed = (line: string): string => {
    said(line);
    const step = runOrchestrateNext(join(proj, ".claude", "tools", "aidlc-orchestrate.ts"), proj,
      line.replace(/^\/aidlc\s+/, "").split(" "), { cwd: proj, env });
    const named = /Run `bun (--config=\.claude\/tools\/aidlc-bunfig\.toml --no-env-file) \.claude\/tools\/(aidlc[a-z-]*\.ts) ([^`]+)`/
      .exec(String(step.directive?.message));
    expect(named, step.out.slice(0, 400)).not.toBeNull();
    const r = Bun.spawnSync([process.execPath, ...named![1].split(" "), join(proj, ".claude", "tools", named![2]), ...named![3].split(" ")], {
      cwd: proj, env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.exitCode, `${r.stdout}${r.stderr}`).toBe(0);
    return r.stdout.toString().trim();
  };
  return { proj, run, said, off, backOn, file, recorded, stage, typed };
}

describe("t-back-on-clears-your-own-switch: back on while a settings file keeps it off", () => {
  test("only your own local file keeps it off: that entry is cleared, said in one line, and the work runs with it on", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_USAGE_TRACKING", "local");
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "local");
    const out = w.backOn("plan-approval", "turn plan approval back on");
    expect(out).toBe(
      "The plan approval check (it shows you the plan before any code is written) is back on: " +
        "aidlc.settings.local.json had kept it off for this project, and that entry is cleared.",
    );
    // Only that entry: the file keeps everything else it records.
    expect(w.recorded("local")).toEqual(["AIDLC_DISABLE_USAGE_TRACKING"]);
    expect(w.run(["engine", "config", "get", "plan-approval"])).toStartWith("on");
    const step = w.stage();
    expect(step?.kind).toBe("run-stage");
    expect((step?.ceremony as { plan_approval?: string } | undefined)?.plan_approval).toBe("on");
  });

  test("summary confirmation: the same line, and it is on", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_SUMMARY_CONFIRMATION", "local");
    expect(w.backOn("summary-confirmation", "turn summary confirmation back on")).toBe(
      "The summary confirmation (it reads your words back to you before the work goes on) is back on: " +
        "aidlc.settings.local.json had kept it off for this project, and that entry is cleared.",
    );
    expect(w.recorded("local")).toEqual([]);
    expect(w.run(["engine", "config", "get", "summary-confirmation"])).toStartWith("on");
  });

  test("typed as an /aidlc line: the step's setter clears it the same way", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_REVIEW_FREEZE_HOOK", "local");
    expect(w.typed("/aidlc --guard.review-freeze on")).toBe(
      "The review freeze check (it stops edits to work you already approved) is back on: " +
        "aidlc.settings.local.json had kept it off for this project, and that entry is cleared.",
    );
    expect(w.recorded("local")).toEqual([]);
    expect(w.run(["engine", "config", "get", "guard.review-freeze"])).toStartWith("on");
  });

  test("sensors and learnings: the line says what is true, never on while the file keeps them off", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_SENSORS", "local");
    const sensors = w.backOn("sensors", "turn the sensors back on");
    expect(sensors).not.toContain("Sensors changed");
    expect(sensors).toBe(
      "Sensors are back on: aidlc.settings.local.json had kept them off for this project, and that entry is cleared.",
    );
    expect(w.run(["engine", "config", "get", "sensors"])).toStartWith("on");
    w.off("AIDLC_DISABLE_LEARNINGS", "project");
    const learnings = w.backOn("learnings", "turn learnings back on");
    expect(learnings).toBe(
      "The project's shared settings in aidlc.settings.json keep learnings off for everyone on this project. Changing that file changes it.",
    );
    expect(w.run(["engine", "config", "get", "learnings"])).toStartWith("off");
  });

  test("collaborators: your own entry is cleared, and the team's file is named", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_COLLABORATORS", "local");
    expect(w.backOn("collaborators", "bring the specialists back")).toBe(
      "Collaborators are back on: aidlc.settings.local.json had kept them off for this project, and that entry is cleared.",
    );
    expect(w.recorded("local")).toEqual([]);
    expect(w.run(["engine", "config", "get", "collaborators"])).toStartWith("on");
    w.off("AIDLC_DISABLE_COLLABORATORS", "project");
    expect(w.backOn("collaborators", "bring the specialists back")).toBe(
      "The project's shared settings in aidlc.settings.json keep collaborators off for everyone on this project. Changing that file changes it.",
    );
    expect(w.run(["engine", "config", "get", "collaborators"])).toStartWith("off");
  });

  test("the team's committed file keeps it off: one line names it, nothing is asked, and the file is left as it is", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "project");
    const before = readFileSync(w.file("project"), "utf-8");
    const out = w.backOn("plan-approval", "turn plan approval back on");
    expect(out).toBe(
      `The project's shared settings in aidlc.settings.json keep ${PLAN} off for everyone on this project. Changing that file changes it.`,
    );
    expect(readFileSync(w.file("project"), "utf-8")).toBe(before);
    expect(w.run(["engine", "config", "get", "plan-approval"])).toStartWith("off");
  });

  test("your local file and the shared one both keep it off: yours is cleared, so changing the shared one is the whole way back", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "project");
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "local");
    const shared = readFileSync(w.file("project"), "utf-8");
    const out = w.backOn("plan-approval", "turn plan approval back on");
    expect(out).toBe(
      `The project's shared settings in aidlc.settings.json keep ${PLAN} off for everyone on this project. ` +
        "Changing that file changes it. The entry in aidlc.settings.local.json is cleared too.",
    );
    expect(w.recorded("local")).toEqual([]);
    expect(readFileSync(w.file("project"), "utf-8")).toBe(shared);
  });

  test("the shared file and the machine's both keep it off: the line names both, since changing one leaves it off", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "project");
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "global");
    const shared = readFileSync(w.file("project"), "utf-8");
    const machine = readFileSync(w.file("global"), "utf-8");
    const both =
      `The project's shared settings in aidlc.settings.json and this machine's settings in ${w.file("global")} ` +
      `keep ${PLAN} off. Changing both changes it.`;
    expect(w.backOn("plan-approval", "turn plan approval back on")).toBe(both);
    expect(readFileSync(w.file("project"), "utf-8")).toBe(shared);
    expect(readFileSync(w.file("global"), "utf-8")).toBe(machine);
    // With their own entry on top as well, theirs is cleared and both shared holders are still named.
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "local");
    expect(w.backOn("plan-approval", "turn plan approval back on")).toBe(
      `${both} The entry in aidlc.settings.local.json is cleared too.`,
    );
    expect(w.recorded("local")).toEqual([]);
  });

  test("the machine's file keeps it off: one line names it, and it is never changed from this request", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "global");
    const before = readFileSync(w.file("global"), "utf-8");
    const out = w.backOn("plan-approval", "turn plan approval back on");
    expect(out).toBe(
      `This machine's settings in ${w.file("global")} keep ${PLAN} off for every project here. Changing that file changes it.`,
    );
    expect(out).not.toContain("?");
    expect(readFileSync(w.file("global"), "utf-8")).toBe(before);
  });

  test("the environment keeps it off: the line is as before, and the local file is left as it is", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_SUMMARY_CONFIRMATION", "local");
    const out = w.backOn("summary-confirmation", "turn summary confirmation back on", { AIDLC_DISABLE_SUMMARY_CONFIRMATION: "1" });
    expect(out).toBe(
      "The summary confirmation (it reads your words back to you before the work goes on) is still off: " +
        "AIDLC_DISABLE_SUMMARY_CONFIRMATION=1 is set in the environment this command ran in. " +
        "Start the editor or CLI without it to turn the check back on.",
    );
    expect(w.recorded("local")).toEqual(["AIDLC_DISABLE_SUMMARY_CONFIRMATION"]);
    const sensors = w.backOn("sensors", "turn the sensors back on", { AIDLC_DISABLE_SENSORS: "1" });
    expect(sensors).toBe(
      "Sensors are still off: AIDLC_DISABLE_SENSORS=1 is set in the environment this command ran in. " +
        "Start the editor or CLI without it to turn them back on.",
    );
  });

  test("an on nobody's words stand behind changes no file", () => {
    const w = workspace();
    w.off("AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "local");
    w.said("what is the next stage about?");
    // Words the agent passes itself (--person-words) name no message of theirs.
    const out = w.run(["engine", "config", "set", "plan-approval", "on", "--person-words", "turn plan approval back on"]);
    expect(out).toContain("is still off: aidlc.settings.local.json keeps it off for this project.");
    expect(w.recorded("local")).toEqual(["AIDLC_DISABLE_PLAN_APPROVAL_GUARD"]);
    // Sensors on that path say what is true too.
    w.off("AIDLC_DISABLE_SENSORS", "local");
    w.said("what is the next stage about?");
    const sensors = w.run(["engine", "config", "set", "sensors", "on", "--person-words", "turn the sensors back on"]);
    expect(sensors).toBe(
      "Sensors are still off: aidlc.settings.local.json keeps them off for this project. Do you want it cleared there?",
    );
    expect(w.recorded("local")).toEqual(["AIDLC_DISABLE_PLAN_APPROVAL_GUARD", "AIDLC_DISABLE_SENSORS"]);
  });

  test("at your own terminal: your local file is cleared the same way; the team's file still names its command", () => {
    const w = workspace();
    const terminal = { AIDLC_TEST_CONFIG_TTY: "1", AIDLC_SESSION_OVERRIDE: undefined };
    w.off("AIDLC_DISABLE_REVIEW_FREEZE_HOOK", "local");
    expect(w.run(["engine", "config", "set", "guard.review-freeze", "on"], terminal)).toBe(
      "The review freeze check (it stops edits to work you already approved) is back on: " +
        "aidlc.settings.local.json had kept it off for this project, and that entry is cleared.",
    );
    expect(w.recorded("local")).toEqual([]);
    w.off("AIDLC_DISABLE_REVIEW_FREEZE_HOOK", "project");
    const team = w.run(["engine", "config", "set", "guard.review-freeze", "on"], terminal);
    expect(team).toContain("is still off: aidlc.settings.json keeps it off for this project. To turn it back on: ");
    expect(w.recorded("project")).toEqual(["AIDLC_DISABLE_REVIEW_FREEZE_HOOK"]);
  });
});

// The agent's own way back for this project, and for a check with no key for
// this piece of work: `config flags --clear-bypass <switch> --yes` from the
// chat. It turns the check back on the way the setter does, so the same words
// never change the team's committed file from one path and leave it on another.
describe("t-back-on-clears-your-own-switch: the agent's config flags clear does the same", () => {
  const SWITCH = "AIDLC_DISABLE_PLAN_APPROVAL_GUARD";
  const SHARED = `The project's shared settings in aidlc.settings.json keep ${PLAN} off for everyone on this project. ` +
    "Changing that file changes it.";
  const TERMINAL = { AIDLC_TEST_CONFIG_TTY: "1", AIDLC_SESSION_OVERRIDE: undefined };
  const back = (place?: string): string => `config flags --clear-bypass ${SWITCH}${place ? ` --${place}` : ""} --yes`;
  const teamClone = (open = true) => {
    const w = workspace(open);
    const git = (...args: string[]) => Bun.spawnSync(
      ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: w.proj, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) },
    );
    // The team's settings are in the clone's history, as a teammate committed them.
    const commit = (): void => {
      expect(git("init", "-q").exitCode).toBe(0);
      expect(git("add", "aidlc.settings.json").exitCode).toBe(0);
      expect(git("commit", "-qm", "the team's settings").exitCode).toBe(0);
    };
    const changed = (): string => git("status", "--porcelain", "--", "aidlc.settings.json").stdout.toString().trim();
    const clear = (name: string, ...place: string[]): string => {
      w.said("turn it back on");
      return w.run(["config", "flags", "--clear-bypass", name, ...place, "--yes"]);
    };
    const notice = (): string => {
      const notices = (w.stage()?.change_notices ?? []) as string[];
      const line = notices.find((item) => item.includes("plan approval check"));
      expect(line, JSON.stringify(notices)).toBeDefined();
      return line!;
    };
    return { ...w, commit, changed, clear, notice };
  };

  test("the team's committed file keeps it off: the clear leaves it as it is and says the setter's one line", () => {
    const w = teamClone();
    w.off(SWITCH, "project");
    w.commit();
    expect(w.clear(SWITCH)).toBe(SHARED);
    expect(w.recorded("project")).toEqual([SWITCH]);
    expect(w.changed()).toBe("");
  });

  test("yours and the team's both keep it off: yours is cleared, the team's is named", () => {
    const w = teamClone();
    w.off(SWITCH, "project");
    w.commit();
    w.off(SWITCH, "local");
    expect(w.clear(SWITCH)).toBe(`${SHARED} The entry in aidlc.settings.local.json is cleared too.`);
    expect(w.recorded("local")).toEqual([]);
    expect(w.recorded("project")).toEqual([SWITCH]);
    expect(w.changed()).toBe("");
  });

  test("the machine's file keeps it off: named, and never changed from the chat", () => {
    const w = teamClone();
    w.off(SWITCH, "global");
    const before = readFileSync(w.file("global"), "utf-8");
    expect(w.clear(SWITCH)).toBe(
      `This machine's settings in ${w.file("global")} keep ${PLAN} off for every project here. Changing that file changes it.`,
    );
    expect(readFileSync(w.file("global"), "utf-8")).toBe(before);
  });

  test("a check with no key for this piece of work, with no work open, and sensors read the same", () => {
    const w = teamClone(false);
    w.off("AIDLC_DISABLE_ENSEMBLE_EVIDENCE", "project");
    w.off("AIDLC_DISABLE_SENSORS", "project");
    w.commit();
    expect(w.clear("AIDLC_DISABLE_ENSEMBLE_EVIDENCE")).toBe(
      "The project's shared settings in aidlc.settings.json keep the pipeline handoff check (each agent's handoff is " +
        "recorded before a pipeline stage finishes) off for everyone on this project. Changing that file changes it.",
    );
    expect(w.clear("AIDLC_DISABLE_SENSORS")).toBe(
      "The project's shared settings in aidlc.settings.json keep sensors off for everyone on this project. " +
        "Changing that file changes it.",
    );
    expect(w.recorded("project")).toEqual(["AIDLC_DISABLE_ENSEMBLE_EVIDENCE", "AIDLC_DISABLE_SENSORS"]);
    expect(w.changed()).toBe("");
  });

  test("only your own file keeps it off: cleared, and the person's line says it is on again", () => {
    const w = teamClone();
    w.off(SWITCH, "local");
    const out = w.clear(SWITCH);
    // From a chat the person's line is the whole of it; the file and its undo stay in the JSON result.
    expect(out).toBe("The plan approval check is on again for this project.");
    expect(w.recorded("local")).toEqual([]);
  });

  test("two checks cleared from your file while the team's file keeps one off: that one is still said", () => {
    const w = teamClone();
    const FREEZE = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
    w.off(FREEZE, "project");
    w.commit();
    w.off(SWITCH, "local");
    w.off(FREEZE, "local");
    const out = w.clear(SWITCH, "--clear-bypass", FREEZE, "--local");
    expect(out).toContain("The plan approval check is on again for this project.");
    expect(out).toContain("still off: the switch is recorded in aidlc.settings.json.");
    expect(out).not.toContain(`Cleared ${SWITCH}`);
    expect(w.recorded("local")).toEqual([]);
  });

  test("at your own terminal the clear is as typed: every file that records it", () => {
    const w = teamClone();
    w.off(SWITCH, "project");
    w.commit();
    w.off(SWITCH, "local");
    const out = w.run(["config", "flags", "--clear-bypass", SWITCH, "--yes"], TERMINAL);
    expect(out).toContain(`Cleared ${SWITCH} from aidlc.settings.json.`);
    expect(w.recorded("project")).toEqual([]);
    expect(w.recorded("local")).toEqual([]);
  });

  test("a place they name is done there: the team's file is cleared when they ask for it", () => {
    const w = teamClone();
    w.off(SWITCH, "project");
    w.commit();
    const out = w.clear(SWITCH, "--project");
    expect(out).toContain(`Cleared ${SWITCH} from aidlc.settings.json.`);
    expect(w.recorded("project")).toEqual([]);
    expect(w.changed()).not.toBe("");
  });

  test("the way back --show and doctor print does what it says where they run", () => {
    const w = teamClone();
    w.off(SWITCH, "project");
    const shown = (extra: Record<string, string | undefined> = {}): string[] =>
      (JSON.parse(w.run(["config", "flags", "--show", "--json"], extra)) as { data: { switches: string[] } }).data.switches;
    // From a chat, or an IDE's terminal, the no-layer clear leaves the team's
    // file, so the line names the clear that reaches it.
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toEndWith(`To turn it back on: ${withCopyLaunchOptions(`bun .claude/tools/aidlc.ts ${back("project")}`)}`);
    const doctor = w.run(["doctor", "--json"]);
    expect(doctor).toContain(back("project"));
    expect(doctor).not.toContain(back());
    // Their own entry as well: each file that keeps it off, by its place.
    w.off(SWITCH, "local");
    expect(shown()[0]).toEndWith(
      `To turn it back on: ${withCopyLaunchOptions(`bun .claude/tools/aidlc.ts ${back("local")}`)} and ${withCopyLaunchOptions(`bun .claude/tools/aidlc.ts ${back("project")}`)}`,
    );
    // At their own terminal the no-layer clear clears every file.
    expect(shown(TERMINAL)[0]).toEndWith(`To turn it back on: ${withCopyLaunchOptions(`bun .claude/tools/aidlc.ts ${back()}`)}`);
  });

  test("the next step says what keeps a switch in the team's file on, with no question a yes cannot keep", () => {
    const w = teamClone();
    w.off(SWITCH, "local");
    expect(w.notice()).toEndWith("Do you want it back on?");
    w.clear(SWITCH);
    w.off(SWITCH, "project");
    const team = w.notice();
    expect(team).toEndWith(
      "The project's shared settings in aidlc.settings.json keep it off for everyone on this project. Changing that file changes it.",
    );
    expect(team).not.toContain("?");
    w.off(SWITCH, "local");
    expect(w.notice()).toEndWith(
      "Your aidlc.settings.local.json and the project's shared settings in aidlc.settings.json keep it off. Changing both changes it.",
    );
  });

  test("the next step says the same for a switch the machine's file keeps off, alone or with yours", () => {
    const w = teamClone();
    w.off(SWITCH, "global");
    const machine = w.notice();
    expect(machine).toEndWith(
      `This machine's settings in ${w.file("global")} keep it off for every project here. Changing that file changes it.`,
    );
    expect(machine).not.toContain("?");
    w.off(SWITCH, "local");
    const both = w.notice();
    expect(both).toEndWith(
      `Your aidlc.settings.local.json and this machine's settings in ${w.file("global")} keep it off. Changing both changes it.`,
    );
    expect(both).not.toContain("?");
  });

  test("the undo of a switch recorded in the machine's file names that file, and does what it says", () => {
    const w = teamClone();
    const asked = w.said("turn plan approval off on this machine");
    const out = w.run(["config", "flags", "--bypass", SWITCH, "--global", "--yes", "--message", asked]);
    expect(out).toContain(`. To undo: ${withCopyLaunchOptions(`bun .claude/tools/aidlc.ts ${back("global")}`)}`);
    w.said("undo that");
    w.run(["config", "flags", "--clear-bypass", SWITCH, "--global", "--yes"]);
    expect(w.recorded("global")).toEqual([]);
  });

  test("no instruction sends the agent to a clear that reaches the team's file", () => {
    const onboarding = readFileSync(join(REPO_ROOT, "core", "templates", "onboarding-harness.md"), "utf-8");
    expect(onboarding).not.toContain("everywhere it is recorded");
    expect(onboarding).toContain("To turn it back on, run `{{INVOKE}} config flags --clear-bypass <switch> --yes`");
    const orchestrate = readFileSync(join(REPO_ROOT, "core", "tools", "aidlc-orchestrate.ts"), "utf-8");
    expect(orchestrate).not.toContain("run config flags --clear-bypass AIDLC_DISABLE_<NAME> --yes when the person asks");
  });

  // A clear that reaches the team's file words each switch as the setter does,
  // but no setting of the piece of work changes with it, so a setting the work
  // itself keeps off must not be called back on.
  const SENSORS = "AIDLC_DISABLE_SENSORS";
  const LEARNINGS = "AIDLC_DISABLE_LEARNINGS";
  const SUMMARY = "AIDLC_DISABLE_SUMMARY_CONFIRMATION";
  const SENSORS_SHARED = "The project's shared settings in aidlc.settings.json keep sensors off for everyone on this project. " +
    "Changing that file changes it.";
  const LOCAL_CLEARED = "aidlc.settings.local.json had kept";
  const OFF_FOR_WORK = "off for this piece of work:";
  const editState = (proj: string, edit: (state: string) => string): void => {
    const path = seededStateFile(proj);
    writeFileSync(path, edit(readFileSync(path, "utf-8")));
  };
  const asBugfix = (state: string): string => state.replace("**Scope**: feature", "**Scope**: bugfix");
  const withLine = (line: string) => (state: string): string => `${state.trimEnd()}\n${line}\n`;
  // Sensors off in the team's committed file, `name` in the person's own, on a
  // piece of work whose state is `edit` of the fixture's.
  const withSensorsShared = (name: string, edit: (state: string) => string) => {
    const w = teamClone();
    editState(w.proj, edit);
    w.off(SENSORS, "project");
    w.commit();
    w.off(name, "local");
    return w;
  };
  // Both cleared by one command from the chat; the second line is `name`'s.
  const clearBoth = (w: ReturnType<typeof teamClone>, name: string): string => {
    const [sensors, line, ...rest] = w.clear(SENSORS, "--clear-bypass", name).split("\n");
    expect(sensors).toBe(SENSORS_SHARED);
    expect(rest).toEqual([]);
    expect(w.recorded("local")).toEqual([]);
    expect(w.recorded("project")).toEqual([SENSORS]);
    expect(w.changed()).toBe("");
    return line;
  };
  const get = (w: ReturnType<typeof teamClone>, key: string): string => w.run(["engine", "config", "get", key]);

  test("cleared with a team switch, learnings the scope keeps off are not called back on", () => {
    const w = withSensorsShared(LEARNINGS, asBugfix);
    expect(clearBoth(w, LEARNINGS)).toBe(
      `The learnings switch is cleared for this project, but they stay ${OFF_FOR_WORK} scope bugfix. ` +
        "Do you want them on for this piece of work too?",
    );
    expect(get(w, "learnings")).toStartWith("off");
  });

  test("cleared with a team switch, summary confirmation the scope keeps off is not called back on", () => {
    const w = withSensorsShared(SUMMARY, asBugfix);
    expect(clearBoth(w, SUMMARY)).toBe(
      "The summary confirmation (it reads your words back to you before the work goes on) switch is cleared for this " +
        `project, but it stays ${OFF_FOR_WORK} scope bugfix. Do you want it on for this piece of work too?`,
    );
    expect(get(w, "summary-confirmation")).toStartWith("off");
  });

  test("cleared with a team switch, a check the Guard Policy keeps off is not called back on", () => {
    const freeze = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
    const w = withSensorsShared(freeze, (state) =>
      state.replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"));
    expect(clearBoth(w, freeze)).toBe(
      "The review freeze check (it stops edits to work you already approved) switch is cleared for this project, " +
        `but it stays ${OFF_FOR_WORK} guard policy off (set by you). Do you want it on for this piece of work too?`,
    );
    expect(get(w, "guard.review-freeze")).toStartWith("off");
  });

  test("cleared with a team switch, sensors the person turned off for this work say set by you", () => {
    const w = teamClone();
    editState(w.proj, withLine("- **Sensors**: off (set by you)"));
    w.off(LEARNINGS, "project");
    w.commit();
    w.off(SENSORS, "local");
    const [learnings, line, ...rest] = w.clear(LEARNINGS, "--clear-bypass", SENSORS).split("\n");
    expect(learnings).toBe(
      "The project's shared settings in aidlc.settings.json keep learnings off for everyone on this project. " +
        "Changing that file changes it.",
    );
    expect(rest).toEqual([]);
    expect(w.recorded("local")).toEqual([]);
    expect(w.recorded("project")).toEqual([LEARNINGS]);
    expect(w.changed()).toBe("");
    expect(line).toBe(
      `The sensors switch is cleared for this project, but they stay ${OFF_FOR_WORK} set by you. ` +
        "Do you want them on for this piece of work too?",
    );
    expect(get(w, "sensors")).toStartWith("off");
  });

  test("cleared with a team switch, summary confirmation turned off by a command says set by a command", () => {
    const w = withSensorsShared(SUMMARY, withLine("- **Summary Confirmation**: off (set by a command)"));
    expect(clearBoth(w, SUMMARY)).toBe(
      "The summary confirmation (it reads your words back to you before the work goes on) switch is cleared for this " +
        `project, but it stays ${OFF_FOR_WORK} set by a command. Do you want it on for this piece of work too?`,
    );
    expect(get(w, "summary-confirmation")).toStartWith("off");
  });

  test("cleared with a team switch, a check the person turned off for this work says set by you", () => {
    const freeze = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
    const w = withSensorsShared(freeze, withLine("- **Guards Off**: review-freeze (set by you)"));
    expect(clearBoth(w, freeze)).toBe(
      "The review freeze check (it stops edits to work you already approved) switch is cleared for this project, " +
        `but it stays ${OFF_FOR_WORK} set by you. Do you want it on for this piece of work too?`,
    );
    expect(get(w, "guard.review-freeze")).toStartWith("off");
  });

  test("cleared with a team switch, learnings the work keeps on are back on", () => {
    const w = withSensorsShared(LEARNINGS, (state) => withLine("- **Learnings**: on (set by you)")(asBugfix(state)));
    expect(clearBoth(w, LEARNINGS)).toBe(
      `Learnings are back on: ${LOCAL_CLEARED} them off for this project, and that entry is cleared.`,
    );
    expect(get(w, "learnings")).toStartWith("on");
  });

  test("cleared with a team switch, plan approval a strict memory lock keeps on is back on", () => {
    const w = withSensorsShared(SWITCH, withLine("- **Plan Approval**: off (set by you)"));
    writeFileSync(
      join(w.proj, "aidlc", "spaces", "default", "memory", "project.md"),
      "# Project\n\n## Guard Policy\n\nMode: strict\n",
    );
    expect(clearBoth(w, SWITCH)).toBe(
      "The plan approval check (it shows you the plan before any code is written) is back on: " +
        `${LOCAL_CLEARED} it off for this project, and that entry is cleared.`,
    );
    expect(get(w, "plan-approval")).toStartWith("on");
  });

  // The setter words its line before it saves the new value, so asking the
  // work there would read the old one.
  test("learnings turned on for a bugfix by the setter are back on", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "local");
    expect(w.backOn("learnings", "turn learnings back on")).toBe(
      `Learnings are back on: ${LOCAL_CLEARED} them off for this project, and that entry is cleared.`,
    );
    expect(w.recorded("local")).toEqual([]);
    expect(get(w, "learnings")).toStartWith("on");
  });

  // Cleared on its own, or in the file they name: the receipt with its undo,
  // then what the piece of work still keeps off, and no line saying open work
  // picks up a clear that changes nothing for it.
  const PICKS_UP = "picks this up right away";
  const HELD: readonly [string, string, string, "local" | "project" | "global", (state: string) => string, string][] = [
    ["learnings the scope keeps off", LEARNINGS, "learnings", "local", asBugfix, "scope bugfix"],
    ["learnings the scope keeps off", LEARNINGS, "learnings", "project", asBugfix, "scope bugfix"],
    ["sensors the person turned off for this work", SENSORS, "sensors", "local", withLine("- **Sensors**: off (set by you)"), "set by you"],
    ["sensors the person turned off for this work", SENSORS, "sensors", "project", withLine("- **Sensors**: off (set by you)"), "set by you"],
    ["sensors the person turned off for this work", SENSORS, "sensors", "global", withLine("- **Sensors**: off (set by you)"), "set by you"],
  ];
  for (const [what, name, key, place, edit, source] of HELD) {
    test(`cleared alone from the ${place} file, ${what} are said to stay off`, () => {
      const w = teamClone();
      editState(w.proj, edit);
      w.off(name, place);
      const [receipt, line, ...rest] = w.clear(name, ...(place === "local" ? [] : [`--${place}`])).split("\n");
      expect(receipt).toStartWith(`Cleared ${name} from `);
      expect(receipt).toContain(`config flags --bypass ${name} --${place} --yes`);
      expect(line).toBe(
        `The ${key} switch is cleared ${place === "global" ? "on this machine" : "for this project"}, ` +
          `but they stay ${OFF_FOR_WORK} ${source}. Do you want them on for this piece of work too?`,
      );
      expect(rest).toEqual([]);
      expect(w.recorded(place)).toEqual([]);
      expect(get(w, key)).toStartWith("off");
    });
  }

  test("cleared alone, learnings the work keeps on read as before", () => {
    const w = teamClone();
    w.off(LEARNINGS, "local");
    const [receipt, open, ...rest] = w.clear(LEARNINGS).split("\n");
    expect(receipt).toStartWith(`Cleared ${LEARNINGS} from aidlc.settings.local.json. To undo: `);
    expect(open).toContain(PICKS_UP);
    expect(rest).toEqual([]);
    expect(get(w, "learnings")).toStartWith("on");
  });

  test("cleared from your file while the team's file still records it, learnings are said to be still off once", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "project");
    w.off(LEARNINGS, "local");
    const out = w.clear(LEARNINGS, "--local");
    expect(out).toContain("Learnings are still off: the switch is recorded in aidlc.settings.json. To clear it there: ");
    expect(out.match(/still off/g)).toHaveLength(1);
    expect(out).not.toContain(OFF_FOR_WORK);
    expect(w.recorded("project")).toEqual([LEARNINGS]);
  });

  test("cleared while the environment keeps them off, learnings get the receipt alone", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "local");
    const [receipt, ...rest] = w.run(["config", "flags", "--clear-bypass", LEARNINGS, "--yes"], { [LEARNINGS]: "1" }).split("\n");
    expect(receipt).toStartWith(`Cleared ${LEARNINGS} from aidlc.settings.local.json. To undo: `);
    expect(rest).toEqual([]);
    expect(w.recorded("local")).toEqual([]);
  });

  test("cleared with a switch the work does pick up, the open work line stays", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "local");
    w.off(SENSORS, "local");
    const out = w.clear(LEARNINGS, "--clear-bypass", SENSORS);
    expect(out).toContain(PICKS_UP);
    expect(out).toContain(`The learnings switch is cleared for this project, but they stay ${OFF_FOR_WORK} scope bugfix.`);
    expect(out).not.toContain("The sensors switch");
    expect(get(w, "sensors")).toStartWith("on");
  });

  test("at your own terminal, learnings the scope keeps off are said to stay off with the same question", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "local");
    const [receipt, line, ...rest] = w.run(["config", "flags", "--clear-bypass", LEARNINGS, "--yes"], TERMINAL).split("\n");
    expect(receipt).toStartWith(`Cleared ${LEARNINGS} from aidlc.settings.local.json. To undo: `);
    expect(line).toBe(
      `The learnings switch is cleared for this project, but they stay ${OFF_FOR_WORK} scope bugfix. ` +
        "Do you want them on for this piece of work too?",
    );
    expect(rest).toEqual([]);
  });

  test("cleared with another setting in the same command: the same sentence, and the open work line is about that setting only", () => {
    const w = teamClone();
    editState(w.proj, asBugfix);
    w.off(LEARNINGS, "local");
    const out = w.clear(LEARNINGS, "--swarm", "on", "--local");
    expect(out).toContain("picks this up from the next step");
    expect(out).not.toContain("right away");
    expect(out.split("\n")).toContain(
      `The learnings switch is cleared for this project, but they stay ${OFF_FOR_WORK} scope bugfix. ` +
        "Do you want them on for this piece of work too?",
    );
  });

  test("a check cleared from the team's file while the Guard Policy keeps it off: open work is not said to pick it up", () => {
    const freeze = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
    const w = teamClone();
    editState(w.proj, (state) => state.replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"));
    w.off(freeze, "project");
    const out = w.clear(freeze, "--project");
    expect(out).toContain(`but it stays ${OFF_FOR_WORK} guard policy off (set by you).`);
    expect(out).not.toContain("open workflow");
  });

  test("plan approval cleared from the team's file under a strict memory lock is on again, and open work picks it up", () => {
    const w = teamClone();
    editState(w.proj, withLine("- **Plan Approval**: off (set by you)"));
    w.off(SWITCH, "project");
    writeFileSync(
      join(w.proj, "aidlc", "spaces", "default", "memory", "project.md"),
      "# Project\n\n## Guard Policy\n\nMode: strict\n",
    );
    const out = w.clear(SWITCH, "--project");
    expect(out).toContain("The plan approval check is on again for this project.");
    expect(out).toContain(PICKS_UP);
    expect(get(w, "plan-approval")).toStartWith("on");
  });
});

// Turning a check off from a chat: the person reads the line in their own
// words with its way back; the file, the undo command and the open workflow
// are the record's, kept in the JSON result. At their own terminal they ran
// the command themselves, so it says all of it as before.
describe("t-back-on-clears-your-own-switch: a check turned off from a chat is said in the person's words", () => {
  const SWITCH = "AIDLC_DISABLE_REVIEW_FREEZE_HOOK";
  const FREEZE = "The review freeze check (it stops edits to work you already approved) is off for this project since ";
  const ENGINE = ["To undo:", "Recorded AIDLC_", "open workflow"];
  const bypass = (id: string, ...json: string[]): string[] =>
    ["config", "flags", "--bypass", SWITCH, "--local", "--yes", "--message", id, ...json];

  test("from a chat: the person's line alone, and the receipt stays in the JSON result", () => {
    const w = workspace();
    const out = w.run(bypass(w.said("turn the review freeze off for me")));
    expect(out).toStartWith(FREEZE);
    expect(out).toContain(', because you said: "turn the review freeze off for me". You can turn it back on any time.');
    for (const words of ENGINE) expect(out).not.toContain(words);
    expect(w.recorded("local")).toEqual([SWITCH]);
    w.run(["config", "flags", "--clear-bypass", SWITCH, "--local", "--yes"]);
    const json = JSON.parse(w.run(bypass(w.said("turn it off again"), "--json"))) as { data: { changes: string[] } };
    expect(json.data.changes.join("\n")).toContain(`Recorded ${SWITCH} in aidlc.settings.local.json. To undo: `);
    expect(json.data.changes.join("\n")).toContain("open workflow");
  });

  test("at your own terminal: the receipt, its undo and the open workflow line, as before", () => {
    const w = workspace();
    const out = w.run(bypass(w.said("turn the review freeze off for me")), { AIDLC_TEST_CONFIG_TTY: "1", AIDLC_SESSION_OVERRIDE: undefined });
    expect(out).toContain(FREEZE);
    for (const words of ENGINE) expect(out).toContain(words);
  });
});
