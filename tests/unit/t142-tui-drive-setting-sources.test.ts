// covers: harness-instrument:tui-drive-setting-sources
// covers: harness-instrument:tui-drive-revision-recovery
// covers: harness-instrument:kiro-numbered-prose-answering
//
// Pins the TUI harness' setting-source isolation. Live TUI journeys drive the
// real Claude CLI, but should load only the copied project .claude settings and
// the fixture's own .claude/settings.local.json (where the person's status line
// choice lives, #1407) by default, so developer/user-level hooks cannot
// contaminate deterministic tests.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  readAllAuditShards,
  stateFilePath,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  CUSTOM_SCOPE,
  SNAPSHOT_STAGE_SLUG,
} from "../harness/custom-harness.ts";
import {
  adaptWindowsLaunch,
  caretKeysTo,
  fileSignalMet,
  gridHasOption,
  gridIsApprovalGate,
  gridEndsOnApiError,
  gridShowsAgentWorking,
  gridShowsIdlePrompt,
  handleRevisionRecovery,
  normalizeTuiCommand,
  numberedQuestion,
  parsePortablePath,
  pickRevisionOption,
  pickRevisionTypeSomethingOption,
  resolvePortablePathPattern,
  TurnWatch,
} from "../harness/tui-drive.ts";
import { defaultChoice } from "../harness/sdk-drive.ts";
import {
  cleanupTuiProject,
  cleanupTuiProjectAfterKill,
  compileTuiRuntimeGraph,
  createKiroNumberedProseAnswerState,
  nextKiroNumberedProseAnswer,
  removeTuiProjectTreeWithRetry,
  setupTuiProject,
} from "../harness/tui-fixtures.ts";
import { seededRecordDir } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(import.meta.dir, "..", "..");
const KIRO_PROTOCOL = readFileSync(
  join(
    REPO_ROOT,
    "dist",
    "kiro",
    ".kiro",
    "aidlc-common",
    "protocols",
    "stage-protocol.md",
  ),
  "utf8",
);
const KIRO_SKILL = readFileSync(
  join(REPO_ROOT, "dist", "kiro", ".kiro", "skills", "aidlc", "SKILL.md"),
  "utf8",
);

function env(settingSources?: string): NodeJS.ProcessEnv {
  return settingSources === undefined
    ? {}
    : { AIDLC_TUI_SETTING_SOURCES: settingSources };
}

describe("tui-drive setting-source isolation", () => {
  test("bare claude commands default to project and local settings, never user settings", () => {
    expect(
      normalizeTuiCommand(["claude", "--dangerously-skip-permissions"], env()),
    ).toEqual([
      "claude",
      "--setting-sources",
      "project,local",
      "--dangerously-skip-permissions",
    ]);
  });

  test("absolute claude paths and Windows executables are normalized too", () => {
    expect(
      normalizeTuiCommand(["/opt/homebrew/bin/claude", "--resume"], env()),
    ).toEqual([
      "/opt/homebrew/bin/claude",
      "--setting-sources",
      "project,local",
      "--resume",
    ]);

    expect(
      normalizeTuiCommand(["C:\\Program Files\\nodejs\\claude.exe"], env()),
    ).toEqual([
      "C:\\Program Files\\nodejs\\claude.exe",
      "--setting-sources",
      "project,local",
    ]);
  });

  test("Windows claude.cmd npm shims are normalized too", () => {
    expect(
      normalizeTuiCommand(["claude.cmd", "--dangerously-skip-permissions"], env()),
    ).toEqual([
      "claude.cmd",
      "--setting-sources",
      "project,local",
      "--dangerously-skip-permissions",
    ]);

    expect(
      normalizeTuiCommand(["C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd"], env()),
    ).toEqual([
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
      "--setting-sources",
      "project,local",
    ]);
  });

  test("Windows claude.ps1 npm shims are normalized too", () => {
    expect(
      normalizeTuiCommand(["claude.ps1", "--resume"], env()),
    ).toEqual([
      "claude.ps1",
      "--setting-sources",
      "project,local",
      "--resume",
    ]);

    expect(
      normalizeTuiCommand(["C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.ps1"], env()),
    ).toEqual([
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.ps1",
      "--setting-sources",
      "project,local",
    ]);
  });

  test("explicit setting sources win", () => {
    expect(
      normalizeTuiCommand(
        ["claude", "--setting-sources", "user,project,local", "--resume"],
        env(),
      ),
    ).toEqual(["claude", "--setting-sources", "user,project,local", "--resume"]);

    expect(
      normalizeTuiCommand(["claude", "--setting-sources=user,project,local"], env()),
    ).toEqual(["claude", "--setting-sources=user,project,local"]);
  });

  test("environment override can customize or disable injection", () => {
    expect(
      normalizeTuiCommand(["claude"], env("project,local")),
    ).toEqual(["claude", "--setting-sources", "project,local"]);

    expect(normalizeTuiCommand(["claude"], env("default"))).toEqual(["claude"]);
    expect(normalizeTuiCommand(["claude"], env(""))).toEqual(["claude"]);
  });

  test("non-claude commands are left unchanged", () => {
    expect(
      normalizeTuiCommand(["node", "script.js", "claude"], env()),
    ).toEqual(["node", "script.js", "claude"]);
  });
});

describe("tui-drive structured Windows launch adapter", () => {
  const specialArgs = [
    "",
    "two words",
    'quote"inside',
    "a&b|c<d>e^f%g!h(i)",
    "trailing\\",
  ];

  test("keeps .exe and ordinary binaries on direct structured argv", () => {
    expect(
      adaptWindowsLaunch("C:\\Program Files\\Claude\\claude.exe", specialArgs),
    ).toEqual({
      file: "C:\\Program Files\\Claude\\claude.exe",
      args: specialArgs,
    });
    expect(adaptWindowsLaunch("custom-binary", specialArgs)).toEqual({
      file: "custom-binary",
      args: specialArgs,
    });
  });

  test("routes .ps1 through non-interactive PowerShell -File with argv intact", () => {
    expect(
      adaptWindowsLaunch(
        "C:\\Program Files\\Claude\\claude.ps1",
        specialArgs,
      ),
    ).toEqual({
      file: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        "C:\\Program Files\\Claude\\claude.ps1",
        ...specialArgs,
      ],
    });
  });

  test("routes .cmd and .bat through ComSpec with focused cmd quoting", () => {
    for (const extension of ["cmd", "bat"]) {
      const launch = adaptWindowsLaunch(
        `C:\\Program Files\\Claude\\claude.${extension}`,
        specialArgs,
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      );
      expect(launch).toEqual({
        file: "C:\\Windows\\System32\\cmd.exe",
        args: [
          "/d",
          "/s",
          "/c",
          `"C:\\Program^ Files\\Claude\\claude.${extension} ` +
            `^^^"^^^" ^^^"two^^^ words^^^" ^^^"quote\\^^^"inside^^^" ` +
            `^^^"a^^^&b^^^|c^^^<d^^^>e^^^^f^^^%g^^^!h^^^(i^^^)^^^" ` +
            `^^^"trailing\\\\^^^""`,
        ],
        windowsVerbatimArguments: true,
      });
    }
  });
});

describe("tui-drive portable until-file paths", () => {
  test("parses POSIX, Git-Bash, drive, UNC, relative, and mixed forms structurally", () => {
    expect(parsePortablePath("/var/tmp/project/signals/*/done.txt")).toEqual({
      kind: "posix-absolute",
      root: "/",
      segments: ["var", "tmp", "project", "signals", "*", "done.txt"],
    });
    expect(
      parsePortablePath(
        "/c/Users/dev/project/signals/*/done.txt",
        "win32",
      ),
    ).toEqual({
      kind: "git-bash-absolute",
      root: "C:\\",
      segments: ["Users", "dev", "project", "signals", "*", "done.txt"],
    });
    expect(parsePortablePath("c:\\Users\\dev\\project\\signals\\*\\done.txt")).toEqual({
      kind: "drive-absolute",
      root: "C:\\",
      segments: ["Users", "dev", "project", "signals", "*", "done.txt"],
    });
    expect(parsePortablePath("\\\\server\\share\\project\\signals/*\\done.txt")).toEqual({
      kind: "unc-absolute",
      root: "\\\\server\\share\\",
      segments: ["project", "signals", "*", "done.txt"],
    });
    expect(parsePortablePath("signals\\*\\done.txt")).toEqual({
      kind: "relative",
      root: "",
      segments: ["signals", "*", "done.txt"],
    });
    expect(parsePortablePath("C:\\Users/dev\\project/signals\\*\\done.txt")).toEqual({
      kind: "drive-absolute",
      root: "C:\\",
      segments: ["Users", "dev", "project", "signals", "*", "done.txt"],
    });
    expect(parsePortablePath("/x/signals/done.txt", "posix")).toEqual({
      kind: "posix-absolute",
      root: "/",
      segments: ["x", "signals", "done.txt"],
    });
    expect(parsePortablePath("//x/share/done.txt", "posix")).toEqual({
      kind: "posix-absolute",
      root: "/",
      segments: ["x", "share", "done.txt"],
    });
  });

  test("resolves each absolute root without flattening it into a relative string", () => {
    expect(
      resolvePortablePathPattern(
        "C:\\repo",
        "signals\\*\\done.txt",
        "win32",
      ),
    ).toEqual({
      kind: "relative",
      root: "C:\\repo",
      segments: ["signals", "*", "done.txt"],
    });
    expect(
      resolvePortablePathPattern(
        "C:\\repo",
        "D:\\data\\signals\\*\\done.txt",
        "win32",
      ),
    ).toEqual({
      kind: "drive-absolute",
      root: "D:\\",
      segments: ["data", "signals", "*", "done.txt"],
    });
    expect(
      resolvePortablePathPattern(
        "C:\\repo",
        "/d/data/signals/*/done.txt",
        "win32",
      ),
    ).toEqual({
      kind: "git-bash-absolute",
      root: "D:\\",
      segments: ["data", "signals", "*", "done.txt"],
    });
    expect(
      resolvePortablePathPattern(
        "C:\\repo",
        "\\\\server\\share\\signals\\*\\done.txt",
        "win32",
      ),
    ).toEqual({
      kind: "unc-absolute",
      root: "\\\\server\\share\\",
      segments: ["signals", "*", "done.txt"],
    });
    expect(
      resolvePortablePathPattern(
        "/project",
        "/x/signals/*/done.txt",
        "posix",
      ),
    ).toEqual({
      kind: "posix-absolute",
      root: "/",
      segments: ["x", "signals", "*", "done.txt"],
    });
  });

  test("matches wildcarded forward, backslash, mixed, and native absolute paths", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-until-file-"));
    const signal = join(root, "signals", "record", "done.txt");
    try {
      mkdirSync(dirname(signal), { recursive: true });
      writeFileSync(signal, "complete\n");

      expect(fileSignalMet(root, "signals/*/done.txt")).toBe(true);
      expect(fileSignalMet(root, "signals\\*\\done.txt")).toBe(true);
      expect(fileSignalMet(root, "signals/*\\done.txt")).toBe(true);
      expect(fileSignalMet(root, join(root, "signals", "*", "done.txt"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe("TUI cleanup hardening", () => {
  test("retries transient workspace cleanup", () => {
    let removeCalls = 0;
    const waits: number[] = [];

    removeTuiProjectTreeWithRetry("C:\\temp\\project", {
      attempts: 4,
      waitMs: 20,
      remove: () => {
        removeCalls++;
        if (removeCalls < 2) {
          const error = new Error("busy") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        }
      },
      sleep: (ms) => waits.push(ms),
    });

    expect(removeCalls).toBe(2);
    expect(waits).toEqual([20]);
  });


  test("a failed kill leaves the workspace intact", () => {
    const project = mkdtempSync(join(tmpdir(), "aidlc-kill-failure-"));
    try {
      expect(() =>
        cleanupTuiProjectAfterKill(project, "failed-session", {
          rc: 9,
          stderr: "verified process survived",
        })
      ).toThrow(
        /kill failed for session 'failed-session' \(rc=9\)[\s\S]*verified process survived/,
      );
      expect(existsSync(project)).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("tui-drive revision recovery detection", () => {
  test("recognizes a numbered Approve / Request Changes approval gate", () => {
    const approvalGate = `
Approve the stage and continue?

❯ 1. Approve
  Accept the artifacts and continue.
  2. Request Changes
  Revise the artifacts before continuing.
  3. Type something.
────────────────────────────────────────────────────────────────
Enter to select · ↑/↓ to navigate · Esc to cancel
`;

    expect(gridIsApprovalGate(approvalGate)).toBe(true);
  });

  test("does not mistake a preparatory Guide / Edit / Chat menu for approval", () => {
    const preparatoryMenu = `
How would you like to continue?

❯ 1. Guide me
  Ask focused questions.
  2. Edit directly
  Open the draft.
  3. Chat about this
────────────────────────────────────────────────────────────────
Enter to select · ↑/↓ to navigate · Esc to cancel
`;

    expect(gridIsApprovalGate(preparatoryMenu)).toBe(false);
  });

  test("does not mistake consolidated summary confirmation for approval", () => {
    const summaryConfirmation = `
Does this all look correct before I generate the artifact?

❯ 1. Looks correct
  Generate the artifact from these answers.
  2. Request changes
  Revise one or more answers before generation.
────────────────────────────────────────────────────────────────
Enter to select · ↑/↓ to navigate · Esc to cancel
`;

    expect(gridIsApprovalGate(summaryConfirmation)).toBe(false);
    expect(gridHasOption(summaryConfirmation, "Looks correct")).toBe(true);
    expect(gridHasOption(summaryConfirmation, "Approve")).toBe(false);
  });

  test("does not treat a pending multi-tab learnings tab as revision feedback", () => {
    const learningsTab = `
←  ☒ RE Gate  ☐ Learnings  ✔ Submit  →

The stage diary surfaced learning candidates. Persist any as a project-level rule?

❯ 1. [ ] None (recommended)
  These are one-off diagnostic findings for this bug.
  2. [ ] localStorage default
  Persist: prefer browser-native localStorage.
  3. [ ] Type something
     Submit
────────────────────────────────────────────────────────────────
Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`;

    expect(pickRevisionOption(learningsTab)).toBeNull();
  });

  test("picks the first real revision directive from the recovery menu", () => {
    const recoveryMenu = `
What would you like to change?

❯ 1. Actually approve & continue
  I didn't mean to request changes.
  2. Narrow root cause to checkbox persistence
  Revise the analysis before advancing.
  3. Type something.
────────────────────────────────────────────────────────────────
Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`;

    expect(pickRevisionOption(recoveryMenu)).toBe(2);
  });

  test("selects the typed-feedback path from a change-type recovery menu", () => {
    const changeTypeMenu = `
What would you like changed in the reverse-engineering artifacts?

❯ 1. Fix a specific artifact
  One or more files has an inaccuracy or omission.
  2. Add detail / depth
  The artifacts are correct but too shallow somewhere.
  3. Redo the stage
  Re-run the scan and synthesis from scratch.
  4. Type something.
────────────────────────────────────────────────────────────────
Enter to select · ↑/↓ to navigate · Esc to cancel
`;

    expect(pickRevisionOption(changeTypeMenu)).toBeNull();
    expect(pickRevisionTypeSomethingOption(changeTypeMenu)).toBe(4);
  });

  test("hands a structured single-select revision question to the answer loop (#1369)", async () => {
    // The live Windows shape: after Request Changes the agent asks a structured
    // question with concrete options, and the echoed choice wraps on physical rows.
    const working = `
  User answered Claude's questions:
    How would you like to proceed? -> Request
     Changes

  Puzzling... (8m 33s)
`;
    const followup = `
  User answered Claude's questions:
    How would you like to proceed? -> Request
     Changes

What should I change about the reverse-engineering knowledge base?

❯ 1. Root-cause analysis
     Refine the checkbox-persistence root-cause finding.
  2. Architecture / diagrams
     Revise architecture.md.
  3. Type something.
  4. Chat about this

Enter to select
`;
    expect(pickRevisionOption(followup)).toBeNull();
    expect(pickRevisionTypeSomethingOption(followup)).toBeNull();

    const frames = [working, followup, followup];
    const sent: string[] = [];
    let captures = 0;
    const backend = {
      capture: async () => frames[Math.min(captures++, frames.length - 1)],
      send: async (_session: string, keys: string) => {
        sent.push(keys);
      },
    };
    const handed = await handleRevisionRecovery(
      backend as unknown as Parameters<typeof handleRevisionRecovery>[0],
      "t142-revision",
      1,
      Date.now() + 60_000,
    );

    expect(handed).toBe(false);
    expect(captures).toBe(3);
    expect(sent).toEqual([]);
  });
});

// Real Claude frames from Full Suite captures, trimmed to the rows that matter.
const PROMPT_ROWS = `
────────────────────────────────────────────────────────────────
❯ 
────────────────────────────────────────────────────────────────
  [AIDLC] todo · INCEPTION [░░░░░░░░░░] 0/2 > Requirements Analysis -- Product Agent | BR:opus[1…
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents
`;
const IDLE = `
● Here's what I'll base the requirements on:
  ⎿  Update(aidlc/spaces/default/intents/260924-todo/inception/requirements-an…/requi
${PROMPT_ROWS}`;
const SPINNER = `
  Running 1 shell command…

✽ Sock-hopping… (10s · ↓ 169 tokens)
${PROMPT_ROWS}`;
const STOP_HOOK = `
· Marinating… (running Stop hook · 7m 15s · ↓ 21.6k tokens)
${PROMPT_ROWS}`;
const BACKGROUND_WAIT = `
✻ Waiting for 1 background agent to finish
${PROMPT_ROWS}`;
// A background wait under the newest message is still live.
const LIVE_BACKGROUND_WAIT = `
⏺ The developer is building the app now. I'll wait for it to complete before continuing.

✻ Waiting for 1 background agent to finish
${PROMPT_ROWS}`;
// Full Suite 36325520739 (t51, macOS): the finished wait stayed in the
// scrollback above newer messages while the turn sat on a dropped response.
const API_ERROR_AFTER_BACKGROUND_WAIT = `
✻ Waiting for 1 background agent to finish

⏺ Agent "Generate React todo app code" finished · 7m 30s

⏺ API Error: Connection lost mid-response. The response above may be incomplete.

✻ Baked for 25m 12s · done 2:59 PM
                                           ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor
${PROMPT_ROWS}`;
const SUBAGENT_ROW = `${PROMPT_ROWS}
  ● main
  ◯ aidlc-developer-agent  Developer code scan                              0s
`;
const MENU = `
What should I change about the reverse-engineering knowledge base?

❯ 1. Root-cause analysis
  2. Type something.

Enter to select
`;

describe("tui-drive picks a menu option by its label, wherever the agent put it", () => {
  const menu = (options: string[]) => `
I asked for a fix earlier:
1. Fix the login
2. Add a test

Approve the stage and continue?

${options.map((label, i) => `${i === 0 ? "❯" : " "} ${i + 1}. ${label}\n  Something about it.`).join("\n")}
  ${options.length + 1}. Type something.
────────────────────────────────────────────────────────────────
Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const requestChanges = (labels: string[]) => labels.find((label) => /\bRequest Changes\b/i.test(label));

  test("the default person approves a gate shown in any order", () => {
    expect(caretKeysTo(menu(["Approve", "Request Changes"]), defaultChoice)).toEqual({ keys: [], label: "Approve" });
    expect(caretKeysTo(menu(["Request Changes", "Approve (Recommended)"]), defaultChoice))
      .toEqual({ keys: ["Down"], label: "Approve (Recommended)" });
    expect(caretKeysTo(menu(["Approve, and add User Stories next", "Request Changes", "Approve"]), defaultChoice))
      .toEqual({ keys: ["Down", "Down"], label: "Approve" });
  });

  test("a first-gate rejection moves to Request Changes wherever it is", () => {
    expect(caretKeysTo(menu(["Approve", "Request Changes"]), requestChanges)).toEqual({ keys: ["Down"], label: "Request Changes" });
    expect(caretKeysTo(menu(["Request Changes", "Approve"]), requestChanges)).toEqual({ keys: [], label: "Request Changes" });
  });

  test("an agent question with no plain choice takes the recommended option, and the caret can move up", () => {
    expect(caretKeysTo(menu(["PostgreSQL", "SQLite (Recommended)"]), defaultChoice)).toEqual({ keys: ["Down"], label: "SQLite (Recommended)" });
    const caretOnSecond = menu(["PostgreSQL (Recommended)", "SQLite"]).replace("❯ 1.", "  1.").replace("  2. SQLite", "❯ 2. SQLite");
    expect(caretKeysTo(caretOnSecond, defaultChoice)).toEqual({ keys: ["Up"], label: "PostgreSQL (Recommended)" });
  });
});

describe("tui-drive turn-end detection (#1369)", () => {
  test("recognizes every captured sign of work in flight", () => {
    for (const grid of [SPINNER, STOP_HOOK, BACKGROUND_WAIT, LIVE_BACKGROUND_WAIT, SUBAGENT_ROW]) {
      expect(gridShowsAgentWorking(grid), grid).toBe(true);
      expect(gridShowsIdlePrompt(grid), grid).toBe(false);
    }
  });

  test("reads an idle prompt as idle despite truncated scrollback", () => {
    expect(gridShowsAgentWorking(IDLE)).toBe(false);
    expect(gridShowsIdlePrompt(IDLE)).toBe(true);
    expect(gridShowsIdlePrompt(MENU)).toBe(false);
    // An unrecognized screen is never idle, so its wait keeps the backstop.
    expect(gridShowsIdlePrompt("booting...\n")).toBe(false);
  });

  test("a finished status row in the scrollback is not work in flight, and a dropped response is recognized", () => {
    expect(gridShowsAgentWorking(API_ERROR_AFTER_BACKGROUND_WAIT)).toBe(false);
    expect(gridShowsIdlePrompt(API_ERROR_AFTER_BACKGROUND_WAIT)).toBe(true);
    expect(gridEndsOnApiError(API_ERROR_AFTER_BACKGROUND_WAIT)).toBe(true);
    for (const grid of [IDLE, LIVE_BACKGROUND_WAIT, SPINNER, MENU]) {
      expect(gridEndsOnApiError(grid), grid).toBe(false);
    }
    const watch = new TurnWatch(1_000);
    expect(watch.observe(LIVE_BACKGROUND_WAIT, 0)).toBe(false);
    expect(watch.observe(API_ERROR_AFTER_BACKGROUND_WAIT, 1_000)).toBe(false);
    expect(watch.observe(API_ERROR_AFTER_BACKGROUND_WAIT, 2_000)).toBe(true);
  });

  test("a turn ends only after work, then an unchanged idle prompt for the settle period", () => {
    const watch = new TurnWatch(1_000);
    expect(watch.observe(IDLE, 0)).toBe(false);
    expect(watch.observe(IDLE, 5_000)).toBe(false); // no work seen: startup, or a turn already over
    expect(watch.observe(SPINNER, 6_000)).toBe(false);
    expect(watch.observe(IDLE, 7_000)).toBe(false);
    expect(watch.observe(IDLE, 7_999)).toBe(false);
    expect(watch.observe(`${IDLE}\n● one more line`, 8_000)).toBe(false); // a repaint restarts the settle
    expect(watch.observe(`${IDLE}\n● one more line`, 8_999)).toBe(false);
    expect(watch.observe(`${IDLE}\n● one more line`, 9_000)).toBe(true);
    expect(watch.observe(BACKGROUND_WAIT, 9_500)).toBe(false);
    expect(watch.observe(IDLE, 10_000)).toBe(false);
    watch.begin();
    expect(watch.observe(IDLE, 20_000)).toBe(false);
  });

  test("revision recovery types free text only at an idle prompt, never while the agent works", async () => {
    const run = async (frames: string[], deadlineMs: number) => {
      const sent: string[] = [];
      let captures = 0;
      const backend = {
        capture: async () => frames[Math.min(captures++, frames.length - 1)],
        send: async (_session: string, keys: string) => {
          sent.push(keys);
        },
      };
      const handed = await handleRevisionRecovery(
        backend as unknown as Parameters<typeof handleRevisionRecovery>[0],
        "t142-free-text",
        1,
        Date.now() + deadlineMs,
        new TurnWatch(0),
      );
      return { handed, sent };
    };
    const busy = await run([SPINNER], 1_000);
    expect(busy.sent).toEqual([]);
    expect(busy.handed).toBe(false);
    const asked = await run([SPINNER, IDLE, IDLE], 60_000);
    expect(asked.handed).toBe(true);
    expect(asked.sent).toHaveLength(2);
    expect(asked.sent[1]).toBe("Enter");
  });
});

// Claude Code's skill asks a question with more choices than its question box
// takes as a numbered list in the agent's own text, and the turn then ends at
// an empty prompt with no menu.
describe("tui-drive reads a question the agent asks as a numbered list", () => {
  const CHARTS = ["Bar chart", "Line chart (Recommended)", "Pie chart", "Table only", "Heat map"];
  const list = (labels: string[]) => labels.map((label, at) => `  ${at + 1}. ${label}`);
  const asked = (question: string, rows: string[], marker = "\u23fa") => `
\u23fa Saved the first answers to the questions file.

${marker} ${question}

${rows.join("\n")}

  Reply with a number (or just tell me).

\u273b Worked for 41s
${PROMPT_ROWS}`;
  const CHART_QUESTION = asked("Which chart should the weekly report open with?", list(CHARTS));
  const ANSWER = { choices: CHARTS, choice: "Line chart (Recommended)", reply: "2" };

  test("reads the choices and the number the menu person takes", () => {
    expect(numberedQuestion(CHART_QUESTION)).toEqual(ANSWER);
    const sections = ["Summary", "Charts", "Raw data", "Comments", "Next steps"];
    expect(numberedQuestion(asked("Which sections should the weekly report include? Pick all that apply.", list(sections))))
      .toEqual({ choices: sections, choice: "Summary", reply: "1" });
    expect(numberedQuestion(asked("Ready to go on to the next stage?", list(["Request Changes", "Approve"]))))
      .toEqual({ choices: ["Request Changes", "Approve"], choice: "Approve", reply: "2" });
  });

  test("reads a Windows repaint and wrapped choices as the same list", () => {
    const rule = "\u2500";
    const repainted = asked(`Which chart should the weekly report open with?${rule.repeat(40)}`, [
      "  1. Bar chart",
      `  2.${rule}Line${rule}chart (Recommended)${rule.repeat(60)}`,
      rule.repeat(120),
      `  3. Pie chart${rule.repeat(30)}`,
      "  4. Table only",
      "  5. Heat map",
    ], "\u25cf");
    expect(numberedQuestion(repainted)).toEqual(ANSWER);
    const wrapped = asked("Which chart should the weekly report open with?", [
      ...list(CHARTS.slice(0, 3)),
      "  4. Table only, with every figure the week recorded, grouped by team and then by day, and a total for",
      "     each team at the foot of its rows",
      "  5. Heat map",
    ]);
    expect(numberedQuestion(wrapped)?.choices).toHaveLength(5);
    expect(numberedQuestion(wrapped)?.reply).toBe("2");
  });

  // Three questions in one message, each with a list of its own: names with
  // gaps, and one question, one last choice and the example reply on two rows.
  // The older message above shows a file with an answer in it.
  const BATCH = `
\u23fa Update(report/questions.md)
  \u23bf  Added 1 line, removed 1 line
      41 -[Answer]:
      41 +[Answer]: 1. Weekly, on Mondays
      42
      43  ## Q8. Who reads it?

\u23fa Three more about the report. Ready?

  Q3. Which parts should it hold? (more than one is fine)
  1. Summary
  2. Charts
  3. Something else

  Q4. Which days should the figures cover, now that the week in
  the office starts on Sunday? (more than one is fine)
  1. Weekdays
  2. Weekend
  3. Public holidays, each with the figures of the day before and
     of the day after beside them

  Q8. Who reads it? (one only)
  1. The team
  2. The whole office (Recommended)

  A short line will do, like Q3: 1,3; Q4:
  2,3; Q8: 1. Or write it as you like.

\u273b Worked for 41s
${PROMPT_ROWS}`;

  test("answers every list of a message, question by question, in one reply", () => {
    expect(numberedQuestion(BATCH)).toEqual({
      choices: ["Summary", "Charts", "Something else", "Weekdays", "Weekend", "Public holidays, each with the figures of the day before and", "The team", "The whole office (Recommended)"],
      choice: "Summary; Weekdays; The whole office (Recommended)",
      reply: "Q3: 1; Q4: 1; Q8: 2",
    });
    const rule = "\u2500";
    const repainted = BATCH.replace("\u23fa Three more", `\u25cf${rule}Three more`)
      .replace("  2. Weekend", `  2.${rule}Weekend${rule.repeat(40)}`)
      .replace("  Q8. Who", `${rule.repeat(80)}\n  Q8.${rule}Who`);
    expect(numberedQuestion(repainted)?.reply).toBe("Q3: 1; Q4: 1; Q8: 2");
    // The example breaks between a name and its number.
    expect(numberedQuestion(BATCH.replace("like Q3: 1,3; Q4:\n  2,3;", "like Q3:\n  1,3; Q4: 2,3;"))?.reply).toBe("Q3: 1; Q4: 1; Q8: 2");
  });

  test("types the reply in the form the message shows, else in a plain one", () => {
    const named = ["  Q1. Which chart?", "  1. Bar", "  2. Line (Recommended)", "  Q2. Which colour?", "  1. Red", "  2. Green"];
    const batch = asked("Two questions about the report:", named);
    expect(numberedQuestion(batch)?.reply).toBe("Q1: 2; Q2: 1");
    const hint = "Reply with each question's number and the number of your choice (for example Q1: 2, Q2: 1), or just tell me.";
    expect(numberedQuestion(batch.replace("Reply with a number (or just tell me).", hint))?.reply).toBe("Q1: 2, Q2: 1");
    // The example's own names need not be the names of these questions.
    const later = batch.replace("Q1. Which", "Q6. Which").replace("Q2. Which", "Q9. Which");
    expect(numberedQuestion(later.replace("Reply with a number (or just tell me).", hint))?.reply).toBe("Q6: 2, Q9: 1");
    const unnamed = asked("Which chart?", ["  1. Bar", "  2. Line (Recommended)", "", "  Which colour?", "  1. Red", "  2. Green"]);
    expect(numberedQuestion(unnamed)?.reply).toBe("question 1: 2; question 2: 1");
  });

  test("leaves alone numbered lines that are not such a question", () => {
    const tail = `\n\u273b Worked for 41s\n${PROMPT_ROWS}`;
    const diff = `
\u23fa Update(report/notes.md)
  \u23bf  Added 1 line, removed 1 line
      11  Which chart should it open with?
      12  1. Bar chart
      13 -2. Line chart
      13 +2. Line chart (Recommended)
      14  3. Pie chart
${tail}`;
    const summary = `\n\u23fa The report now has:\n\n  1. A bar chart\n  2. A table\n  3. A summary\n${tail}`;
    const questionAfter = `\n\u23fa The report now has:\n\n  1. A bar chart\n  2. A table\n\n  Shall I add a heat map too?\n${tail}`;
    // Several lists, one of them with no question of its own: the summary below
    // follows a choice whose second row holds a "?", the one above has none.
    const listBelow = asked("Which chart?", ["  1. Bar", "  2. Line, or would the team rather read a plain", "     table? Say so", "  The report now has:", "  1. A title", "  2. A date"]);
    const listAbove = asked("The report now has:", ["  1. A title", "  2. A date", "", "  Which chart?", "  1. Bar", "  2. Line"]);
    const namedNoQuestion = asked("Ready?", ["  Q1. The charts:", "  1. Bar", "  2. Line", "  Q2. Which colour?", "  1. Red", "  2. Green"]);
    const laterNotFromOne = asked("Two questions:", ["  Q1. Which chart?", "  1. Bar", "  2. Line", "  Q2. Which colour?", "  2. Red", "  3. Green"]);
    const laterSingle = asked("Two questions:", ["  Q1. Which chart?", "  1. Bar", "  2. Line", "  Q2. Which colour?", "  1. Red"]);
    const notFromOne = asked("Which chart should the weekly report open with?", ["  2. Bar chart", "  3. Line chart", "  4. Pie chart"]);
    const single = asked("Which chart should the weekly report open with?", ["  1. Bar chart"]);
    const newer = CHART_QUESTION.replace("\u273b Worked for 41s", "\u23fa Saved your choice to the questions file.\n\n\u273b Worked for 41s");
    // A Windows repaint glued a rule cell into the newest message's marker row,
    // below an older message that asked something.
    const gluedSummary = `\n\u23fa Which chart should the weekly report open with?\n\n\u25cf\u2500The report now has:${"\u2500".repeat(40)}\n\n  1. A bar chart\n  2. A table\n${tail}`;
    for (const grid of [
      diff, summary, questionAfter, notFromOne, single, newer, gluedSummary, listBelow, listAbove, namedNoQuestion, laterNotFromOne, laterSingle,
    ]) {
      expect(gridShowsIdlePrompt(grid), grid).toBe(true);
      expect(numberedQuestion(grid), grid).toBeNull();
    }
    const menu = `${CHART_QUESTION.replace("  1. Bar chart", "\u276f 1. Bar chart")}\nEnter to select \u00b7 \u2191/\u2193 to navigate \u00b7 Esc to cancel\n`;
    const working = CHART_QUESTION.replace("\u273b Worked for 41s", "\u273b Charting\u2026 (3s \u00b7 esc to interrupt)");
    const batchWorking = BATCH.replace("\u273b Worked for 41s", "\u273b Charting\u2026 (3s \u00b7 esc to interrupt)");
    for (const grid of [menu, working, batchWorking]) expect(numberedQuestion(grid), grid).toBeNull();
  });
});

describe("Kiro numbered-prose answer classification", () => {
  test("recognizes observed guide-mode prompt phrasings", () => {
    for (const prompt of [
      "How would you like to answer these?\n1. Guide me\n2. Edit",
      "How would you like to\n  provide your answers?\n1. Guide Me\n2. Edit File",
      "How would you like to proceed?\n1. Guide Me\n2. Edit File",
    ]) {
      expect(
        nextKiroNumberedProseAnswer(
          prompt,
          createKiroNumberedProseAnswerState(),
        ),
      ).toBe("1");
    }
  });

  test("answers guide batches, summary, the learnings question after a correction, and approval in order", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "How would you like to answer these? 1. Guide me 2. Edit 3. Chat",
        state,
      ),
    ).toBe("1");
    expect(
      nextKiroNumberedProseAnswer(
        "Q1. First question\n1. A\nQ2. Second question\n1. A",
        state,
      ),
    ).toBe("Q1: 1, Q2: 1");
    expect(
      nextKiroNumberedProseAnswer(
        "Does this all look correct?\n1. Looks correct\n2. Request changes",
        state,
      ),
    ).toBe("Looks correct");
    expect(
      nextKiroNumberedProseAnswer(
        "You asked me to name files in kebab-case. Keep that for next time?\n" +
          "1. Yes, for this project\n2. Yes, for the team\n3. No",
        state,
      ),
    ).toBe("No");
    expect(
      nextKiroNumberedProseAnswer(
        "How would you like to proceed?\n1. Approve\n2. Request Changes",
        state,
      ),
    ).toBe("Approve");
    expect(state.learningsAnswered).toBe(1);
    expect(state.approvalsAnswered).toBe(1);
  });

  test("declines surfaced candidates without skipping the free-text channel", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "1. Keep c1\n2. Nothing to keep - discard all\nAnything to add for next time?",
        state,
      ),
    ).toBe("Nothing to keep. Nothing to add.");
    expect(state.learningsAnswered).toBe(1);
  });

  test("answers both learnings questions surface prints, the notes one first", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "Which notes from this step should I keep as practices for future work?\n1. Keep none of these\n" +
          "2. Reused the auth module\nAnything to add for next time?\n1. Nothing to add\n2. Add a note",
        state,
      ),
    ).toBe("Nothing to keep. Nothing to add.");
    expect(state.learningsAnswered).toBe(1);
  });

  test("answers an approval with no learning response: the step asks only after a correction", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "How would you like to proceed?\n1. Approve\n2. Request Changes",
        state,
      ),
    ).toBe("Approve");
    expect(state.learningsAnswered).toBe(0);
    expect(state.approvalsAnswered).toBe(1);
  });

  test("ignores retained learning text after that response and answers the current approval", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "Anything to add for next time?\n1. Nothing to add\n2. Add a note",
        state,
      ),
    ).toBe("Nothing to add");
    expect(
      nextKiroNumberedProseAnswer(
        "Anything to add for next time?\n1. Nothing to add\n2. Add a note\n\n" +
          "How would you like to proceed?\n1. Approve\n2. Request Changes",
        state,
      ),
    ).toBe("Approve");
    expect(state.learningsAnswered).toBe(1);
    expect(state.approvalsAnswered).toBe(1);
  });

  test("answers one summary confirmation per checkpoint-bearing stage, not once per journey", () => {
    // Journeys present one consolidated-summary
    // confirmation per stage that ran a Q&A (observed live: reverse-engineering
    // "before I finalize", then requirements-analysis "before I generate the
    // requirements artifact"). The retained viewport still shows the earlier
    // answered prompt, so the classifier keys on the newest prompt's
    // "before I ..." tail: a repaint of the SAME checkpoint is not re-answered,
    // a LATER stage's checkpoint is.
    const state = createKiroNumberedProseAnswerState();
    const reConfirm =
      "Does this all look correct before I finalize?\n1. Looks correct\n2. Request changes";
    expect(nextKiroNumberedProseAnswer(reConfirm, state)).toBe("Looks correct");
    expect(nextKiroNumberedProseAnswer(reConfirm, state)).toBeNull();
    const raConfirm =
      `${reConfirm}\n\n` +
      "Does this all look correct before I generate the requirements artifact?\n" +
      "1. Looks correct\n2. Request changes";
    expect(nextKiroNumberedProseAnswer(raConfirm, state)).toBe("Looks correct");
    expect(nextKiroNumberedProseAnswer(raConfirm, state)).toBeNull();
    expect(state.confirmedSummaries.size).toBe(2);
  });

  test("prefers the latest summary prompt over a retained Q heading in tool output", () => {
    const state = createKiroNumberedProseAnswerState();
    const screen = [
      "Editing intent-capture-questions.md",
      "- ## Scope",
      "+ ## Q8. Scope",
      "",
      "Does this all look correct before I generate the intent artifacts?",
      "1. Looks correct",
      "2. Request changes",
    ].join("\n");
    expect(nextKiroNumberedProseAnswer(screen, state)).toBe("Looks correct");
    expect(state.answeredQuestions.size).toBe(0);
    expect(state.confirmedSummaries.size).toBe(1);
  });

  test("an answered summary retained in a tool diff cannot hide assumption confirmation", () => {
    const state = createKiroNumberedProseAnswerState();
    const summary = "Does this all look correct before I generate the intent artifacts?\n1. Looks correct\n2. Request changes";
    expect(nextKiroNumberedProseAnswer(summary, state)).toBe("Looks correct");
    const screen = [
      "Q8: An earlier question retained above the answered summary",
      summary,
      "95   - Looks correct",
      "96   - Request changes",
      "100+  ## Assumption Confirmation",
      "107+  - A. Accept assumptions",
      "108+  - B. Convert to follow-up questions",
      "How would you like to handle these?",
      "1. Accept assumptions — keep them recorded as assumptions and move on",
      "2. Convert to follow-up questions — ask about them now",
      "3. Other — something else",
    ].join("\n");
    expect(nextKiroNumberedProseAnswer(screen, state)).toBe("Accept assumptions");
    expect(state.answeredQuestions.size).toBe(0);
    expect(nextKiroNumberedProseAnswer(screen, state)).toBeNull();
  });

  test("recognizes Kiro's Question N of M guide rendering", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        "Question 1 of 8\nWhich outcome matters most?\n1. Recommended\n2. Other",
        state,
      ),
    ).toBe("Q1: 1");
    expect(state.answeredQuestions).toEqual(new Set([1]));
  });

  test("recognizes Kiro's Question N dash-rendered batches", () => {
    const state = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        [
          "Question 1 — What problem are we solving?",
          "1. Personal task management",
          "Question 2 — Who is the customer?",
          "1. Just me",
          "Question 3 — What does success look like?",
          "1. It works reliably",
        ].join("\n"),
        state,
      ),
    ).toBe("Q1: 1, Q2: 1, Q3: 1");
    expect(state.answeredQuestions).toEqual(new Set([1, 2, 3]));
  });

  test("reads a question labelled with who would answer it as the same question without the label", () => {
    // Kiro CLI TUI intent-capture screens: the chat puts each question's trade
    // in front of its text (stage-protocol.md, Step 3a of the question flow).
    const batch = [
      "    69   ## Q6. [Product] Decision-making and communication",
      "\u2022 Pick \"Other\" on any question to answer in your own words or talk it through.",
      "",
      "  Q1 [Product owner] \u2014 Business problem. What problem is this todo app solving for the people who will use it?",
      "",
      "  1. Personal task tracking \u2014 individuals keeping their own to-dos organized",
      "  2. Team/shared task coordination",
      "",
      "  Q2 [Product owner] \u2014 Target customer. Who is the customer for this app?",
      "",
      "  1. External end users (public web app)",
      "",
      "  Q3 [Product owner] \u2014 Success definition. What does success look like for this first version?",
      "",
      "  1. It works end to end \u2014 add, complete, and delete todos reliably",
      "",
      "  Q4 [Product owner] \u2014 Initiative trigger. What is driving this work now?",
      "",
      "  1. A personal need for a task tracker",
      "  Reply with each question's number and the number of your choice (for example Q1: 2, Q2: 1), or just tell me.",
    ].join("\n");
    const state = createKiroNumberedProseAnswerState();
    expect(nextKiroNumberedProseAnswer(batch, state)).toBe("Q1: 1, Q2: 1, Q3: 1, Q4: 1");
    expect(nextKiroNumberedProseAnswer(batch, state)).toBeNull();
    expect(state.answeredQuestions).toEqual(new Set([1, 2, 3, 4]));

    for (const [labelled, plain] of [
      [
        "\u2022 Q1 [Product] \u2014 What is the core problem this todo app solves, and for whom?\n" +
          "  1. A personal productivity tool for an individual to track their own tasks\n" +
          "  Q2 [Product] \u2014 Who is the primary user, and what pain are they experiencing today?\n" +
          "  1. Individuals who currently use paper/notes and want something simpler",
        "\u2022 Q1 \u2014 What is the core problem this todo app solves, and for whom?\n" +
          "  1. A personal productivity tool for an individual to track their own tasks\n" +
          "  Q2 \u2014 Who is the primary user, and what pain are they experiencing today?\n" +
          "  1. Individuals who currently use paper/notes and want something simpler",
      ],
      ["Q1 [Product owner] - Which outcome matters most?\n1. A", "Q1 - Which outcome matters most?\n1. A"],
      ["Question 2 [Architect]: Which database?\n1. A", "Question 2: Which database?\n1. A"],
    ]) {
      const answer = nextKiroNumberedProseAnswer(plain, createKiroNumberedProseAnswerState());
      expect(answer).not.toBeNull();
      expect(nextKiroNumberedProseAnswer(labelled, createKiroNumberedProseAnswerState())).toBe(answer);
    }
  });

  test("answers an explicitly restated pending question without repainted options", () => {
    const state = createKiroNumberedProseAnswerState();
    state.answeredQuestions = new Set([2, 3, 4]);
    expect(
      nextKiroNumberedProseAnswer(
        "Saved Q2-Q4. Q1 still pending.\n" +
          "Waiting on your pick for Q1 above, then we'll do the last batch.",
        state,
      ),
    ).toBe("Q1: 1");
    expect(state.answeredQuestions).toEqual(new Set([1, 2, 3, 4]));
  });

  test("recognizes the Q1 of N rendering without treating source diffs as questions", () => {
    const state = createKiroNumberedProseAnswerState();
    const screen = " 54+ ## Q4: historical source\nGuided mode. Here's the first question.\n  Q1 of 4 — What counts as a duplicate?\n1. Prevent double-submit\n2. Block same titles";
    expect(nextKiroNumberedProseAnswer(screen, state)).toBe("Q1: 1");
    expect(nextKiroNumberedProseAnswer(screen, state)).toBeNull();
    expect(state.answeredQuestions.has(4)).toBe(false);
  });

  test("recognizes restated summary and approval choices after an unmatched reply", () => {
    const summaryState = createKiroNumberedProseAnswerState();
    expect(
      nextKiroNumberedProseAnswer(
        'I received "go ahead", but it did not match an offered choice.\n' +
          "Does this all look correct before I generate the artifact?\n" +
          "1. Looks correct\n2. Request changes",
        summaryState,
      ),
    ).toBe("Looks correct");

    const gateState = createKiroNumberedProseAnswerState();
    gateState.learningsAnswered = 1;
    expect(
      nextKiroNumberedProseAnswer(
        'I received "go ahead", but it did not match an offered choice.\n' +
          "How would you like to proceed?\n1. Approve\n2. Request Changes",
        gateState,
      ),
    ).toBe("Approve");
  });

  test("answers an ad-hoc lettered clarification menu once, and a distinct one after it", () => {
    // A live hub that spots a contradiction between two recorded answers may
    // invent a mid-stage lettered menu (observed live: intent-capture Q3-vs-Q5
    // feature-set contradiction). The classifier answers the first option once
    // per distinct menu; a repaint of the SAME menu is not re-answered (null),
    // while a DIFFERENT clarification still gets a response.
    const state = createKiroNumberedProseAnswerState();
    const contradiction =
      "Which is correct for the first version?\n" +
      "- A. Include Add + Toggle complete + Delete (recommended)\n" +
      "- B. Include Add + Toggle complete + Delete + Edit\n" +
      "- D. Truly Add-only for the first version\n" +
      "- X. Other (please specify)";
    expect(nextKiroNumberedProseAnswer(contradiction, state)).toBe("A");
    expect(nextKiroNumberedProseAnswer(contradiction, state)).toBeNull();
    const second =
      "Which persistence approach?\n" +
      "- A. Browser localStorage\n" +
      "- B. A server with accounts";
    expect(nextKiroNumberedProseAnswer(second, state)).toBe("A");
  });

  test("answers the current numbered reconciliation once without repeating the original question", () => {
    const state = createKiroNumberedProseAnswerState();
    for (const id of [1, 2, 3, 4]) state.answeredQuestions.add(id);
    const menu = [
      "Q3: you picked option 1, but that conflicts with your Q1 answer.",
      "Q4 is clear: Vitest + React Testing Library.",
      "On Q3 — two ways to reconcile:",
      "  1. Keep Q1 as-is (only stop accidental double-submits).",
      "  2. Change Q1 to also block same-title duplicates.",
      "Which did you mean — 1 (keep it to accidental double-submits) or 2 (also block same-title items)?",
    ].join("\n");
    expect(nextKiroNumberedProseAnswer(menu, state)).toBe("1");
    expect(nextKiroNumberedProseAnswer(menu, state)).toBeNull();
    const later = `${menu}\nQ5: Which test command should run?\n1. bun test\n2. npm test`;
    expect(nextKiroNumberedProseAnswer(later, state)).toBe("Q5: 1");
    expect(nextKiroNumberedProseAnswer(later, state)).toBeNull();
  });

  test("does not answer an incomplete reconciliation or a retained menu before a newer question", () => {
    const state = createKiroNumberedProseAnswerState();
    for (const id of [3, 5]) state.answeredQuestions.add(id);
    const options = "On Q3 — two ways to reconcile:\n1. Keep the original scope\n2. Broaden it";
    expect(nextKiroNumberedProseAnswer(options, state)).toBeNull();
    const old = `${options}\nWhich did you mean — 1 or 2?\nQ5: A later question already answered`;
    expect(nextKiroNumberedProseAnswer(old, state)).toBeNull();
  });

  test("answers a current unlabelled numbered clarification after a completed question batch", () => {
    const state = createKiroNumberedProseAnswerState();
    for (let id = 1; id <= 8; id++) state.answeredQuestions.add(id);
    const menu = [
      "Q7: 1, Q8: 1",
      "All 8 answered. Now the mandatory contradiction check.",
      "Q1 says personal task tracking; Q2 says external end users.",
      "Which best describes it?",
      "1. A public product where each individual manages their own personal tasks",
      "2. A personal tool primarily for my own use",
      "3. Other — describe what you want instead",
    ].join("\n");
    expect(nextKiroNumberedProseAnswer(menu, state)).toBe("1");
    expect(nextKiroNumberedProseAnswer(menu, state)).toBeNull();
    const later = `${menu}\nQ9: Which runtime?\n1. Browser\n2. Desktop`;
    expect(nextKiroNumberedProseAnswer(later, state)).toBe("Q9: 1");
    expect(nextKiroNumberedProseAnswer(later, state)).toBeNull();
  });

  test("a partial numbered clarification never substitutes for a complete question", () => {
    const state = createKiroNumberedProseAnswerState();
    state.answeredQuestions.add(1);
    expect(nextKiroNumberedProseAnswer("Which best describes it?\n1. Public product", state)).toBeNull();
    expect(nextKiroNumberedProseAnswer("1. Public product\n2. Personal tool", state)).toBeNull();
  });

  test("accepts a surfaced assumption menu once", () => {
    const state = createKiroNumberedProseAnswerState();
    const assumptionConfirmation =
      "Assumption Confirmation:\n" +
      "1. Accept assumptions - keep these open for later stages\n" +
      "2. Convert to follow-up questions - answer these now";
    expect(nextKiroNumberedProseAnswer(assumptionConfirmation, state)).toBe(
      "Accept assumptions",
    );
    expect(
      nextKiroNumberedProseAnswer(assumptionConfirmation, state),
    ).toBeNull();
  });

  test("answers a new learning prompt when an older approval remains visible", () => {
    const state = createKiroNumberedProseAnswerState();
    state.learningsAnswered = 1;
    state.approvalsAnswered = 1;
    expect(
      nextKiroNumberedProseAnswer(
        "How would you like to proceed?\n1. Approve\n2. Request Changes\n\n" +
          "Anything to add for next time?\n1. Nothing to add\n2. Add a note",
        state,
      ),
    ).toBe("Nothing to add");
    expect(state.learningsAnswered).toBe(2);
    expect(state.approvalsAnswered).toBe(1);
  });
});

describe("Kiro checkpoint reply protocol", () => {
  test("shared protocol has the agent read the reply and record the person's choice", () => {
    expect(KIRO_PROTOCOL).toContain("### Reading the person's reply at a checkpoint");
    expect(KIRO_PROTOCOL).toMatch(/you read the person's reply and record the\s+choice they made/);
    expect(KIRO_PROTOCOL).toMatch(/A harness-supplied\s+\*\*Other\*\* escape is an offered UI choice/);
    expect(KIRO_PROTOCOL).toMatch(/Discuss what they\s+want instead/);
    expect(KIRO_PROTOCOL).toMatch(/retype an option/);
    expect(KIRO_PROTOCOL).toMatch(
      /do not call\s+`aidlc-orchestrate\.ts report`/,
    );
    expect(KIRO_PROTOCOL).toMatch(
      /do not treat\s+the checkpoint as resolved/,
    );
    expect(KIRO_PROTOCOL).toMatch(/re-render it with every option it offered/);
  });

  test("runner repeats the rule for both summary confirmation and approval", () => {
    expect(KIRO_SKILL.match(/If the reply is \*\*Other\*\* with no words of their own/g)).toHaveLength(2);
    expect(KIRO_SKILL).toContain("re-present all three visible choices");
    expect(KIRO_SKILL).toContain(
      "every offered semantic choice plus the final numbered Other",
    );
    expect(KIRO_SKILL.match(/never ask them to retype a choice/g)).toHaveLength(2);
  });
});

describe("tui fixture runtime graph", () => {
  test("repairs seeded Claude and Kiro workflows and remains idempotent", () => {
    for (const harness of ["claude", "kiro"] as const) {
      const projectDir = setupTuiProject({
        harness,
        withState: "state-mid-ideation.md",
        withAudit: true,
        runtimeGraph: true,
      });
      try {
        const graphPath = join(
          seededRecordDir(projectDir),
          "runtime-graph.json",
        );
        const firstGraph = readFileSync(graphPath, "utf8");
        const graph = JSON.parse(firstGraph) as {
          stages?: Array<{ stage_slug?: string }>;
        };
        expect(
          graph.stages?.some((stage) => stage.stage_slug === "feasibility"),
        ).toBe(true);

        const firstAudit = readAllAuditShards(projectDir);
        expect(firstAudit.match(/\*\*Event\*\*: WORKFLOW_STARTED/g)).toHaveLength(1);
        expect(firstAudit).toMatch(
          /\*\*Event\*\*: STAGE_STARTED[\s\S]*?\*\*Stage\*\*: feasibility/,
        );

        compileTuiRuntimeGraph(projectDir);
        expect(readFileSync(graphPath, "utf8")).toBe(firstGraph);
        expect(readAllAuditShards(projectDir)).toBe(firstAudit);
      } finally {
        cleanupTuiProject(projectDir);
      }
    }
  });

  test("resolves the active intent created by direct custom-harness creation", () => {
    const projectDir = setupTuiProject({ customHarness: true });
    try {
      const creation = spawnSync(
        process.execPath,
        [
          join(projectDir, ".claude", "tools", "aidlc-utility.ts"),
          "intent-create",
          "--scope",
          CUSTOM_SCOPE,
        ],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          cwd: projectDir,
          encoding: "utf8",
          env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
        },
      );
      expect(creation.status, creation.stderr).toBe(0);

      compileTuiRuntimeGraph(projectDir);
      const graph = JSON.parse(
        readFileSync(
          join(dirname(stateFilePath(projectDir)), "runtime-graph.json"),
          "utf8",
        ),
      ) as { stages?: Array<{ stage_slug?: string }> };
      expect(
        graph.stages?.some(
          (stage) => stage.stage_slug === SNAPSHOT_STAGE_SLUG,
        ),
      ).toBe(true);
    } finally {
      cleanupTuiProject(projectDir);
    }
  });
});
