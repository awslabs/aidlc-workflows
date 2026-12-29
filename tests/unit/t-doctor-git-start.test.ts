// covers: function:gitStartCheck, function:gitOwnProgram
//
// Doctor's git start row: how long this machine takes to start git, judged by
// the fastest of three starts, with a second git timed on Windows only when the
// first is slow and git names a different program of its own. Every case that
// judges a time hands in its own starter, PATH lookup, platform and file checks,
// so no verdict depends on how fast the box running the suite is. One case
// starts doctor to see where the row lands, which holds for a passing and a
// warning row alike, and one, on Windows only, reads this box's real git.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as doctor from "../../core/tools/aidlc-doctor.ts";
import { resolveExecutableOnPath } from "../../core/tools/aidlc-executable-path.ts";
import { createTestProject, cleanupTestProject } from "../harness/fixtures.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

type Try = { ms: number; ok: boolean; timedOut: boolean; out: string };
const answered = (ms: number, out = "git version 2.56.0.windows.3"): Try => ({ ms, ok: true, timedOut: false, out });

// A starter that answers each file's starts from its own list, in order, and
// keeps every call it was asked for.
function starter(times: Record<string, Try[]>) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const left = Object.fromEntries(Object.entries(times).map(([file, tries]) => [file, [...tries]]));
  return {
    calls,
    start(file: string, args: readonly string[]): Try {
      calls.push({ file, args: [...args] });
      const next = left[file]?.shift();
      if (next === undefined) throw new Error(`unexpected start of ${file} ${args.join(" ")}`);
      return next;
    },
  };
}

const LINUX_GIT = "/usr/bin/git";
const WRAPPER = "C:\\Program Files\\Git\\cmd\\git.exe";
const OWN = "C:\\Program Files\\Git\\ucrt64\\libexec\\git-core\\git.exe";
const EXEC_PATH = "C:/Program Files/Git/ucrt64/libexec/git-core";

const SLOW_FIX =
  "AI-DLC starts git many times while it works, and on this machine each start takes this long, so its steps take longer here. " +
  "Doctor only asked git for its version, which reads nothing of your project, so the slowness comes from this machine, not from your project. " +
  "If the machine was busy just now, run doctor again when it is quiet. " +
  "If it still warns, show this line to whoever looks after this machine (your IT support, if you have one).";

const linux = (times: Record<string, Try[]>) => {
  const s = starter(times);
  return { s, options: { platform: "linux" as const, pathValue: "/usr/bin", which: () => LINUX_GIT, start: s.start } };
};

const windows = (
  times: Record<string, Try[]>,
  files: { own?: boolean; sameProgram?: boolean } = {},
) => {
  const s = starter(times);
  return {
    s,
    options: {
      platform: "win32" as const,
      pathValue: "C:\\Program Files\\Git\\cmd",
      which: () => WRAPPER,
      start: s.start,
      isFile: (path: string) => path === OWN && files.own !== false,
      sameProgram: () => files.sameProgram === true,
    },
  };
};

describe("doctor's git start row", () => {
  test("a machine that starts git fast gets one passing row with the fastest time", () => {
    const { s, options } = linux({ [LINUX_GIT]: [answered(1.86), answered(1.12), answered(1.04)] });
    expect(doctor.gitStartCheck(options)).toEqual({
      pass: true,
      label: "Git start time: git starts in 1 ms here (/usr/bin/git, the fastest of 3 tries)",
    });
    expect(s.calls).toEqual(Array.from({ length: 3 }, () => ({ file: LINUX_GIT, args: ["--version"] })));
  });

  test("one slow start among fast ones does not warn", () => {
    const { options } = linux({ [LINUX_GIT]: [answered(450), answered(41.2), answered(40.6)] });
    const row = doctor.gitStartCheck(options);
    expect(row?.pass).toBe(true);
    expect(row?.severity).toBeUndefined();
    expect(row?.label).toBe("Git start time: git starts in 41 ms here (/usr/bin/git, the fastest of 3 tries)");
  });

  test("a machine slow on every start warns once, with the time, and off Windows starts nothing more", () => {
    const { s, options } = linux({ [LINUX_GIT]: [answered(260), answered(215.3), answered(221)] });
    expect(doctor.gitStartCheck(options)).toEqual({
      pass: false,
      severity: "warn",
      label: "Git start time: git takes 215 ms to start on this machine (/usr/bin/git, the fastest of 3 tries), and doctor warns from 100 ms, a tenth of a second",
      fix: SLOW_FIX,
    });
    expect(s.calls).toHaveLength(3);
  });

  test("the printed number decides: 99.6 warns as 100, 99.4 passes as 99, and under half a millisecond says under 1 ms", () => {
    const at = (ms: number) => doctor.gitStartCheck(linux({ [LINUX_GIT]: [answered(ms), answered(ms), answered(ms)] }).options);
    expect(at(99.6)?.severity).toBe("warn");
    expect(at(99.6)?.label).toContain("git takes 100 ms to start");
    expect(at(99.4)?.pass).toBe(true);
    expect(at(99.4)?.label).toContain("git starts in 99 ms here");
    expect(at(0.4)?.label).toBe("Git start time: git starts in under 1 ms here (/usr/bin/git, the fastest of 3 tries)");
  });

  test("on Windows, a second git that is a different program and starts faster is timed and named", () => {
    const { s, options } = windows({
      [WRAPPER]: [answered(260), answered(215), answered(218), answered(214, EXEC_PATH)],
      [OWN]: [answered(140), answered(132.2), answered(135)],
    });
    expect(doctor.gitStartCheck(options)).toEqual({
      pass: false,
      severity: "warn",
      label: `Git start time: git takes 215 ms to start on this machine (${WRAPPER}, the fastest of 3 tries), and doctor warns from 100 ms, a tenth of a second; a second git.exe, ${OWN}, starts in 132 ms (also over 100 ms)`,
      fix: `${SLOW_FIX} Doctor also found a second git.exe, in the folder git says it keeps its own programs in, and it started 83 ms sooner. Doctor only timed it; it has not checked that the second one does everything the first does for you, so pass this on to whoever looks after this machine.`,
    });
    expect(s.calls.map((call) => `${call.file} ${call.args.join(" ")}`)).toEqual([
      `${WRAPPER} --version`, `${WRAPPER} --version`, `${WRAPPER} --version`, `${WRAPPER} --exec-path`,
      `${OWN} --version`, `${OWN} --version`, `${OWN} --version`,
    ]);
  });

  test("on Windows, a second git under 100 ms is named without saying it is also over", () => {
    const { options } = windows({
      [WRAPPER]: [answered(150), answered(120), answered(121), answered(119, EXEC_PATH)],
      [OWN]: [answered(90), answered(80.4), answered(81)],
    });
    const row = doctor.gitStartCheck(options);
    expect(row?.label).toEndWith(`; a second git.exe, ${OWN}, starts in 80 ms`);
    expect(row?.fix).toContain("it started 40 ms sooner");
  });

  test("on Windows, a second git that is a copy of the first is not named, and is not timed", () => {
    const { s, options } = windows(
      { [WRAPPER]: [answered(260), answered(215), answered(218), answered(214, EXEC_PATH)] },
      { sameProgram: true },
    );
    const row = doctor.gitStartCheck(options);
    expect(row?.fix).toBe(SLOW_FIX);
    expect(row?.label).not.toContain("a second git.exe");
    expect(s.calls.filter((call) => call.file === OWN)).toEqual([]);
  });

  test("on Windows, a second git that is not a tenth faster is not named", () => {
    const { options } = windows({
      [WRAPPER]: [answered(260), answered(215), answered(218), answered(214, EXEC_PATH)],
      [OWN]: [answered(220), answered(200), answered(205)],
    });
    const row = doctor.gitStartCheck(options);
    expect(row?.severity).toBe("warn");
    expect(row?.fix).toBe(SLOW_FIX);
    expect(row?.label).not.toContain("a second git.exe");
  });

  test("on Windows, when git names no program of its own, or names the file PATH found, nothing else is started", () => {
    const failing = windows({ [WRAPPER]: [answered(260), answered(215), answered(218), { ms: 210, ok: false, timedOut: false, out: "" }] });
    expect(doctor.gitStartCheck(failing.options)?.fix).toBe(SLOW_FIX);
    const noFile = windows({ [WRAPPER]: [answered(260), answered(215), answered(218), answered(214, EXEC_PATH)] }, { own: false });
    expect(doctor.gitStartCheck(noFile.options)?.fix).toBe(SLOW_FIX);
    const itself = windows({ [WRAPPER]: [answered(260), answered(215), answered(218), answered(214, "C:/Program Files/Git/cmd")] });
    expect(doctor.gitStartCheck({ ...itself.options, isFile: (path: string) => path === WRAPPER })?.fix).toBe(SLOW_FIX);
    for (const { s } of [failing, noFile, itself]) expect(s.calls.filter((call) => call.file === OWN)).toEqual([]);
  });

  test("a git PATH does not find gets no row, and nothing is started", () => {
    const s = starter({});
    expect(doctor.gitStartCheck({ platform: "linux", pathValue: "/nowhere", which: () => null, start: s.start })).toBeNull();
    expect(s.calls).toEqual([]);
  });

  test("a start that fails gets no row", () => {
    const { options } = linux({ [LINUX_GIT]: [{ ms: 3, ok: false, timedOut: false, out: "" }] });
    expect(doctor.gitStartCheck(options)).toBeNull();
  });

  test("a start that does not answer in 5 seconds stops the check, and the row says so", () => {
    const { s, options } = windows({ [WRAPPER]: [{ ms: 5000, ok: false, timedOut: true, out: "" }] });
    expect(doctor.gitStartCheck(options)).toEqual({
      pass: false,
      severity: "warn",
      label: `Git start time: git had not answered after 5 seconds on this machine (${WRAPPER}), so doctor stopped waiting`,
      fix:
        "Doctor only asked git for its version, which reads nothing of your project, so the wait comes from this machine, not from your project. " +
        "AI-DLC starts git many times while it works, so if git is often this slow to answer, its steps wait on it each time. " +
        "Run doctor again when the machine is quiet; if it happens again, show this line to whoever looks after this machine.",
    });
    expect(s.calls).toHaveLength(1);
  });

  test("doctor lists the row under Machine", () => {
    const project = createTestProject();
    try {
      const run = spawnSync(
        process.execPath,
        [join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
        { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), env: { ...process.env, NO_COLOR: "1" } },
      );
      const out = run.stdout ?? "";
      // Doctor may open with a line naming the project folder; the section is
      // read from its own heading to the next one.
      const from = out.indexOf("\nMachine\n");
      const machine = out.slice(from, out.indexOf("\nProject", from + 1));
      expect(machine, out).toMatch(/\n {2}(?:ok {4}|warn {2})Git start time: /);
    } finally {
      cleanupTestProject(project);
    }
  });

  test.skipIf(process.platform !== "win32")("on Windows, git's own program is read from this machine's git, never guessed", () => {
    const found = resolveExecutableOnPath("git", process.env.PATH ?? "", "win32");
    expect(found).not.toBeNull();
    const own = doctor.gitOwnProgram(found!);
    // Either git names a different program of its own, which is a git.exe
    // that exists, or there is none to name.
    if (own !== null) {
      expect(own.toLowerCase().endsWith("\\git.exe")).toBe(true);
      expect(existsSync(own)).toBe(true);
      expect(own.toLowerCase()).not.toBe(found!.toLowerCase());
    }
  });
});
